import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomInt, randomBytes, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import QRCode from 'qrcode';
import {GAMES,start,next,view,current} from './engines.mjs';
import { clientIp, isLocalAddress, makeBudget, safeSend } from './abuse.mjs';

// Abuse limits. Home-network and loopback addresses are exempt from the per-address ones.
const LIMITS={MAX_ROOMS:500,MAX_ROOMS_PER_IP:3,MAX_CONN_PER_IP:20,BAD_LOOKUPS_PER_MIN:30,MAX_BUFFERED_BYTES:1024*1024};
const badLookups=makeBudget(LIMITS.BAD_LOOKUPS_PER_MIN);
const qrBudget=makeBudget(60),qrCache=new Map();
const connCount=new Map();
const sameSecret=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
// A wrong room code or session token uses up part of this address's guessing budget.
const wrongGuess=(ctx,message)=>{if(!ctx.local)badLookups(ctx.ip);return Error(message);};

const PORT=Number(process.env.PORT||3000);
const PUBLIC_ORIGIN=process.env.PUBLIC_ORIGIN?.replace(/\/+$/,'');
const HOST=PUBLIC_ORIGIN||process.env.RENDER_EXTERNAL_URL||(process.env.NODE_ENV==='production'?'https://pocket-gamebox-multiplayer.onrender.com':'http://localhost:'+PORT);
const CODE_CHARS='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const rooms=new Map();
// Production heartbeat is fixed at 25 seconds; the shorter override is only for tests.
const HEARTBEAT_MS=process.env.NODE_ENV==='test'&&Number(process.env.WS_HEARTBEAT_INTERVAL_MS)>0
 ? Number(process.env.WS_HEARTBEAT_INTERVAL_MS) : 25_000;
let shuttingDown=false;
const code=()=>Array.from({length:4},()=>CODE_CHARS[randomInt(CODE_CHARS.length)]).join('');
const token=()=>randomBytes(32).toString('base64url');
const open=ws=>ws?.readyState===WebSocket.OPEN;
const send=(ws,m)=>{if(open(ws))safeSend(ws,JSON.stringify(m),LIMITS.MAX_BUFFERED_BYTES);};
// Names are cut first, then lose control characters and invisible format characters
// (right-to-left overrides, zero-width spaces), keeping a zero-width joiner inside an emoji.
const HIDDEN=/[\p{Cf}\p{Co}\p{Cn}]/gu;
const stripHidden=s=>s.replace(HIDDEN,(ch,i,all)=>ch==='\u200d'&&/\p{Extended_Pictographic}\uFE0F?$/u.test(all.slice(Math.max(0,i-3),i))&&/^\p{Extended_Pictographic}/u.test(all.slice(i+1,i+3))?ch:'');
const clean=s=>stripHidden(String(s||'').slice(0,64)).replace(/[\x00-\x1f\x7f<>]/g,'').trim().slice(0,22);
const goodCode=s=>typeof s==='string'&&/^[A-HJ-NP-Z2-9]{4}$/.test(s);
const errors=(ws,msg)=>send(ws,{type:'error',message:msg});
const available=new Set(GAMES.map(([id])=>id));
function safePlayers(room){return room.players.map(p=>({id:p.id,name:p.name,connected:open(p.ws)}));}
function snapshot(room,playerId){
 const playing=!!room.state;
 const gameState=playing?view(room.game,room.state,playerId):null;
 return {
  type:'state',code:room.code,game:room.game,phase:room.state?.status||'LOBBY',
  players:safePlayers(room),hostOnline:open(room.host.ws),
  currentPlayerId:room.state?current(room.game,room.state):null,
  state:gameState
 };
}
function broadcast(room){
 room.lastActive=Date.now();
 send(room.host.ws,snapshot(room,null));
 for(const p of room.players)send(p.ws,snapshot(room,p.id));
}
function switchGame(room,game) {
 if(room.state)throw Error('The game has already started. Restart to choose a new game.');
 if(!available.has(game))throw Error('Choose one of the seven games.');
 room.game=game;broadcast(room);
}
function processMessage(ws,ctx,data) {
 if(!data||Array.isArray(data)||typeof data!=='object'||typeof data.type!=='string')return;
 const type=data.type;
 const entered=typeof data.code==='string'?data.code.toUpperCase():'';
 if(type==='host'){
  if(ctx.code)throw Error('Already joined a room.');
  if(!ctx.local){let mine=0;for(const r of rooms.values())if(r.creatorIp===ctx.ip)mine++;
   if(mine>=LIMITS.MAX_ROOMS_PER_IP)throw Error('Too many games are open from this network. Close one and try again.');}
  if(rooms.size>=LIMITS.MAX_ROOMS)throw Error('The server is full right now. Try again in a few minutes.');
  let roomCode=null;for(let i=0;i<50&&!roomCode;i++){const c=code();if(!rooms.has(c))roomCode=c;}
  if(!roomCode)throw Error('The server is full right now. Try again in a few minutes.');
  const host={token:token(),ws};
  const room={code:roomCode,host,players:[],game:'shut-the-box',state:null,lastActive:Date.now(),creatorIp:ctx.local?null:ctx.ip};
  rooms.set(roomCode,room);ctx.code=roomCode;ctx.role='host';
  send(ws,{type:'hosted',code:roomCode,token:host.token});broadcast(room);return;
 }
 if(!ctx.local&&badLookups.blocked(ctx.ip))throw Error('Too many wrong codes. Wait a minute and try again.');
 if(!goodCode(entered)||!rooms.has(entered))throw wrongGuess(ctx,'Room not found. Check the four-letter code.');
 const room=rooms.get(entered);
 if(type==='resumeHost'){
  if(!sameSecret(data.token,room.host.token))throw wrongGuess(ctx,'Host session not recognised.');
  if(open(room.host.ws)&&room.host.ws!==ws)room.host.ws.close(4001,'Host reconnected');
  room.host.ws=ws;ctx.code=entered;ctx.role='host';
  send(ws,{type:'hosted',code:entered,token:room.host.token});broadcast(room);return;
 }
 if(type==='join'||type==='resumePlayer'){
  if(ctx.code&&ctx.code!==entered)throw Error('Already in a different room.');
  let p;
  if(type==='resumePlayer'){
   p=room.players.find(x=>sameSecret(data.token,x.token));
   if(!p)throw wrongGuess(ctx,'Your saved player session is no longer available.');
  }else{
   if(room.state)throw Error('This match has started. Reconnect with your original phone.');
   if(room.players.length>=8){
    // Free the seat of someone who has already left the lobby, so join/leave cycles cannot fill a room for good.
    const gone=room.players.findIndex(x=>!open(x.ws));
    if(gone<0)throw Error('Room full: maximum eight players.');
    room.players.splice(gone,1);
   }
   const name=clean(data.name);
   if(!name)throw Error('Please enter your name.');
   p={id:token(),token:token(),name,ws:null};room.players.push(p);
  }
  if(open(p.ws)&&p.ws!==ws)p.ws.close(4001,'Phone reconnected');
  p.ws=ws;ctx.code=entered;ctx.role='player';ctx.playerId=p.id;
  send(ws,{type:'joined',code:entered,token:p.token,id:p.id});broadcast(room);return;
 }
 if(ctx.code!==entered)throw Error('Join this room first.');
 const isHost=ctx.role==='host'&&room.host.ws===ws;
 const p=room.players.find(p=>p.id===ctx.playerId);
 const isPlayer=ctx.role==='player'&&p?.ws===ws;
 if(!isHost&&!isPlayer)throw Error('Your connection was replaced. Refresh to reconnect.');
 if(type==='chooseGame'){
  if(!isHost)throw Error('Only the host can choose the game.');
  switchGame(room,data.game);return;
 }
 if(type==='returnLobby'){
  if(!isHost)throw Error('Only the host can return to the multiplayer lobby.');
  room.state=null;broadcast(room);return;
 }
 if(type==='start'||type==='rematch'){
  if(!isHost)throw Error('Only the host can start a match.');
  if(type==='start'&&room.state)throw Error('Match already started.');
  if(type==='rematch'&&room.state?.status!=='GAME_OVER')throw Error('Finish the match before a rematch.');
  if(room.players.length<2||room.players.length>8)throw Error('Two to eight players are required.');
  room.state=start(room.game,room.players,room.code);broadcast(room);return;
 }
 if(type==='action'){
  if(!room.state||room.state.status!=='PLAYING')throw Error('This match is not in progress.');
  if(!data.action||typeof data.action!=='object'||Array.isArray(data.action))throw Error('Invalid game action.');
  const actionType=data.action.type;
  // Host can only move a completed transition on (cannot roll / score / bid).
  const transition=room.game==='shut-the-box'?'NEXT_TURN':room.game==='liars-dice'?'NEXT_ROUND':room.game==='brain-raid'?'NEXT_TURN':null;
  if(isHost){
   if(!transition||actionType!==transition)throw Error('Gameplay decisions belong to player phones.');
  }else if(!isPlayer)throw Error('Join on your phone to play.');
  const actorId=room.state.players[room.state.turnIndex]?.id;
  if(!isHost&&actorId!==p.id)throw Error('Wait until it is your turn.');
  room.state=next(room.game,room.state,actorId,data.action);
  broadcast(room);return;
 }
 throw Error('Unsupported request.');
}
const HEADERS={'cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer',
 'content-security-policy':"default-src 'self'; media-src 'self'; img-src 'self' data:; connect-src 'self' ws: wss:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"};
function respond(res,status,body,contentType='text/plain; charset=utf-8'){
 res.writeHead(status,{...HEADERS,'content-type':contentType});res.end(body);
}
const server=http.createServer((req,res)=>{
 handleHttp(req,res).catch(()=>{if(!res.headersSent)respond(res,400,'Bad request');else res.destroy();});
});
async function handleHttp(req,res){
 let url;
 try{url=new URL(req.url||'/', 'http://localhost');}catch{return respond(res,400,'Bad request');}
 if(url.pathname==='/health')return respond(res,200,
  JSON.stringify({ok:true,rooms:rooms.size,uptime:Math.floor(process.uptime())}),
  'application/json; charset=utf-8');
 if(url.pathname==='/'||url.pathname==='/multiplayer-seven.html'||url.pathname==='/multiplayer.html'){
  try{return respond(res,200,await readFile(new URL('../multiplayer-seven.html',import.meta.url)),'text/html; charset=utf-8');}
  catch(e){return respond(res,500,'The multiplayer interface is unavailable');}
 }
 if(/^\/assets\/audio\/[a-z0-9-]+\.mp3$/.test(url.pathname)){
  try{return respond(res,200,await readFile(new URL('..'+url.pathname,import.meta.url)),'audio/mpeg');}
  catch{return respond(res,404,'Sound unavailable');}
 }
 if(/^\/assets\/aaa-cards\/[a-z0-9-]+\.webp$/.test(url.pathname)){
  try{return respond(res,200,await readFile(new URL('..'+url.pathname,import.meta.url)),'image/webp');}
  catch{return respond(res,404,'Artwork unavailable');}
 }
 if(url.pathname==='/qr'){
  // Any well-formed code gets a QR picture, so this cannot be used to find out which rooms exist.
  const roomCode=url.searchParams.get('code')?.toUpperCase();
  if(!goodCode(roomCode))return respond(res,404,'Room unavailable');
  const ip=clientIp(req);
  if(!qrCache.has(roomCode)&&!isLocalAddress(ip)&&!qrBudget(ip))return respond(res,429,'Too many requests');
  try{
   let svg=qrCache.get(roomCode);
   if(!svg){
    const origin=PUBLIC_ORIGIN||HOST;
    svg=await QRCode.toString(origin+'/multiplayer-seven.html?join='+roomCode,{type:'svg',width:320,margin:2,errorCorrectionLevel:'M'});
    if(qrCache.size>=500)qrCache.delete(qrCache.keys().next().value);
    qrCache.set(roomCode,svg);
   }
   return respond(res,200,svg,'image/svg+xml');
  }catch{return respond(res,500,'QR creation failed');}
 }
 return respond(res,404,'Not found');
}
const wss=new WebSocketServer({server,maxPayload:4096,perMessageDeflate:false,verifyClient:({req})=>{
 const ip=clientIp(req);
 return isLocalAddress(ip)||(connCount.get(ip)||0)<LIMITS.MAX_CONN_PER_IP;
}});
wss.on('connection',(ws,req)=>{
 // Oversized or malformed frames raise 'error'; without a listener that would stop the whole server.
 ws.on('error',()=>ws.terminate());
 if(shuttingDown){ws.close(1012,'Server restarting');return;}
 const ip=clientIp(req),local=isLocalAddress(ip);
 if(!local){
  connCount.set(ip,(connCount.get(ip)||0)+1);
  ws.once('close',()=>{const n=(connCount.get(ip)||1)-1;if(n<=0)connCount.delete(ip);else connCount.set(ip,n);});
 }
 ws.isAlive=true;
 ws.on('pong',()=>{ws.isAlive=true;});
 // Prevent unrelated sites from using the user's logged-in browser as an unsolicited controller.
 const origin=req.headers.origin;
 if(origin && !([PUBLIC_ORIGIN,HOST].filter(Boolean).includes(origin))){ws.close(1008,'Invalid origin');return;}
 const ctx={role:null,code:null,playerId:null,ip,local};
 let recent=0,excess=0;
 ws.on('message',buf=>{
  const at=Date.now();excess=at-recent<160?excess+1:Math.max(0,excess-1);recent=at;
  if(excess>20){ws.close(1008,'Rate limit');return;}
  try{processMessage(ws,ctx,JSON.parse(buf.toString()));}
  catch(e){errors(ws,e.message||'Action rejected');}
 });
 ws.on('close',()=>{
  const room=rooms.get(ctx.code);if(!room)return;
  if(ctx.role==='host'&&room.host.ws===ws)room.host.ws=null;
  const p=room.players.find(p=>p.id===ctx.playerId);if(p?.ws===ws)p.ws=null;
  broadcast(room);
 });
});
const timer=setInterval(()=>{
 const at=Date.now();
 for(const [id,room] of rooms)if(at-room.lastActive>2*60*60*1000){
  send(room.host.ws,{type:'expired'});for(const p of room.players)send(p.ws,{type:'expired'});rooms.delete(id);
 }
 badLookups.sweep(at);qrBudget.sweep(at);
},60000);timer.unref();

// A missed pong is detected at the next tick (within 50 seconds). terminate()
// emits the ordinary 'close' event, so seats stay reserved for token-based rejoin.
const heartbeat=setInterval(()=>{
 for(const ws of wss.clients){
  if(ws.readyState!==WebSocket.OPEN)continue;
  if(ws.isAlive===false){ws.terminate();continue;}
  ws.isAlive=false;
  try{ws.ping();}catch{ws.terminate();}
 }
},HEARTBEAT_MS);
heartbeat.unref();
wss.on('close',()=>clearInterval(heartbeat));

function shutdown(){
 if(shuttingDown)return;
 shuttingDown=true;
 console.log('SIGTERM received: closing multiplayer connections for restart');
 clearInterval(heartbeat);
 clearInterval(timer);
 // ws close handshakes may stall on sleeping phones; Render must not hang.
 const deadline=setTimeout(()=>process.exit(0),9_500);
 let httpClosed=false,wsClosed=false;
 const finished=()=>{
  if(httpClosed&&wsClosed){clearTimeout(deadline);process.exit(0);}
 };
 server.close(err=>{
  if(err)console.error('HTTP shutdown error:',err);
  httpClosed=true;finished();
 });
 for(const ws of wss.clients){
  if(ws.readyState===WebSocket.OPEN){
   send(ws,{type:'serverRestarting',message:'Server restarting, reconnecting…'});
   ws.close(1012,'Server restarting');
  }else if(ws.readyState!==WebSocket.CLOSED)ws.terminate();
 }
 wss.close(()=>{wsClosed=true;finished();});
}
process.on('uncaughtException',e=>console.error('Uncaught exception',e));
process.on('unhandledRejection',e=>console.error('Unhandled rejection',e));
process.once('SIGTERM',shutdown);
server.listen(PORT,()=>console.log('Seven-game multiplayer server listening on',PORT));
