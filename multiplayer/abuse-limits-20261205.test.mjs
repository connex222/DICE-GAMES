// Abuse limits added in the 5 December 2026 security review.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {WebSocket} from 'ws';
import {clientIp,isLocalAddress,makeBudget,safeSend} from './abuse.mjs';
import {start,next} from './engines.mjs';

const sleep=ms=>new Promise(r=>setTimeout(r,ms));

async function launch(){
 const port=34000+Math.floor(Math.random()*20000);
 const origin='http://127.0.0.1:'+port;
 const child=spawn(process.execPath,['multiplayer/server-v2.mjs'],{
  env:{...process.env,PORT:String(port),NODE_ENV:'test',PUBLIC_ORIGIN:origin,TRUST_PROXY:'1'},
  stdio:['ignore','pipe','pipe']
 });
 let stderr='';child.stderr.on('data',c=>{stderr+=c;});
 for(let i=0;i<80;i++){
  if(child.exitCode!==null)break;
  try{if((await fetch(origin+'/health')).ok)break;}catch{}
  await sleep(100);
 }
 const sockets=[];
 const connect=ip=>new Promise((resolve,reject)=>{
  const ws=new WebSocket(origin.replace('http','ws'),{headers:{Origin:origin,'X-Forwarded-For':ip}});
  sockets.push(ws);ws.inbox=[];
  ws.on('message',raw=>ws.inbox.push(JSON.parse(raw.toString())));
  ws.once('open',()=>resolve(ws));
  ws.once('unexpected-response',(_q,res)=>reject(Object.assign(Error('HTTP '+res.statusCode),{status:res.statusCode})));
  ws.once('error',reject);
 });
 const stop=()=>{for(const w of sockets)w.terminate();if(child.exitCode===null)child.kill('SIGKILL');};
 return {port,origin,child,connect,stop,stderr:()=>stderr};
}

// Sends one message and waits for the first reply whose type is in `want`.
function ask(ws,msg,want){
 const start=ws.inbox.length;
 ws.send(JSON.stringify(msg));
 return new Promise((resolve,reject)=>{
  const deadline=Date.now()+4000;
  (function poll(){
   const hit=ws.inbox.slice(start).find(m=>want.includes(m.type));
   if(hit)return resolve(hit);
   if(Date.now()>deadline)return reject(Error('no reply to '+msg.type));
   setTimeout(poll,10);
  })();
 });
}

function rawGet(port,path){
 return new Promise((resolve,reject)=>{
  const s=net.connect(port,'127.0.0.1',()=>s.write('GET '+path+' HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
  let out='';s.on('data',c=>{out+=c;});s.on('end',()=>resolve(out));s.on('error',reject);
 });
}

test('a malformed request path gets 400 instead of crashing the server',async()=>{
 const app=await launch();
 try{
  assert.match(await rawGet(app.port,'//['),/^HTTP\/1\.1 400/);
  assert.match(await rawGet(app.port,'//[::1'),/^HTTP\/1\.1 400/);
  await sleep(100);
  assert.equal(app.child.exitCode,null,app.stderr());
  assert.equal((await fetch(app.origin+'/health')).status,200);
 }finally{app.stop();}
});

test('one public address can host at most 3 rooms; home networks are not capped',async()=>{
 const app=await launch();
 try{
  for(let i=0;i<3;i++){
   const ws=await app.connect('203.0.113.5');
   assert.equal((await ask(ws,{type:'host'},['hosted','error'])).type,'hosted');
  }
  const extra=await app.connect('203.0.113.5');
  const denied=await ask(extra,{type:'host'},['hosted','error']);
  assert.equal(denied.type,'error');assert.match(denied.message,/Too many games/);
  const other=await app.connect('198.51.100.7');
  assert.equal((await ask(other,{type:'host'},['hosted','error'])).type,'hosted');
  for(let i=0;i<5;i++){
   const home=await app.connect('192.168.1.20');
   assert.equal((await ask(home,{type:'host'},['hosted','error'])).type,'hosted');
  }
 }finally{app.stop();}
});

test('one public address can hold at most 20 WebSocket connections',async()=>{
 const app=await launch();
 try{
  const mine=[];
  for(let i=0;i<20;i++)mine.push(await app.connect('203.0.113.9'));
  await assert.rejects(app.connect('203.0.113.9'),e=>e.status>=400);
  mine.pop().close();await sleep(200);
  await app.connect('203.0.113.9');
  await app.connect('10.0.0.8');
 }finally{app.stop();}
});

test('guessing room codes or host tokens is limited to 30 wrong tries a minute',async()=>{
 const app=await launch();
 try{
  const host=await app.connect('198.51.100.1');
  const {code}=await ask(host,{type:'host'},['hosted']);
  const guesser=await app.connect('203.0.113.44');
  const letters='BCDFGHJKLMNPQRSTVWXZ';
  for(let i=0,sent=0;sent<30;i++){
   const guess='Q'+letters[Math.floor(i/20)%20]+letters[i%20]+'B';
   if(guess===code)continue;
   const r=await ask(guesser,{type:'join',code:guess,name:'X'},['error','joined']);
   assert.match(r.message,/Room not found/);sent++;
   await sleep(170);            // stay under the per-socket message rate limit
  }
  const blocked=await ask(guesser,{type:'join',code,name:'X'},['error','joined']);
  assert.equal(blocked.type,'error');assert.match(blocked.message,/Too many wrong codes/);
  const friend=await app.connect('198.51.100.2');
  assert.equal((await ask(friend,{type:'join',code,name:'Pal'},['error','joined'])).type,'joined');
  // Wrong host tokens count against the same budget.
  const thief=await app.connect('203.0.113.60');
  for(let i=0;i<30;i++){
   const r=await ask(thief,{type:'resumeHost',code,token:'x'.repeat(i+1)},['error','hosted']);
   assert.match(r.message,/not recognised/);await sleep(170);
  }
  assert.match((await ask(thief,{type:'resumeHost',code,token:'y'},['error','hosted'])).message,/Too many wrong codes/);
 }finally{app.stop();}
});

test('players who left the lobby free their seat, so a room cannot be filled with ghosts',async()=>{
 const app=await launch();
 try{
  const host=await app.connect('198.51.100.20');
  const {code}=await ask(host,{type:'host'},['hosted']);
  for(let i=0;i<8;i++){
   const ghost=await app.connect('203.0.113.70');
   assert.equal((await ask(ghost,{type:'join',code,name:'G'+i},['joined','error'])).type,'joined');
   ghost.close();
  }
  await sleep(200);
  const real=await app.connect('198.51.100.21');
  assert.equal((await ask(real,{type:'join',code,name:'Real'},['joined','error'])).type,'joined');
  // When all eight are still connected the room is genuinely full.
  const full=await app.connect('198.51.100.22');
  const {code:c2}=await ask(full,{type:'host'},['hosted']);
  for(let i=0;i<8;i++)await ask(await app.connect('10.1.1.'+i),{type:'join',code:c2,name:'P'+i},['joined']);
  const late=await app.connect('10.1.1.99');
  assert.match((await ask(late,{type:'join',code:c2,name:'Late'},['joined','error'])).message,/Room full/);
 }finally{app.stop();}
});

test('names lose hidden direction-override and zero-width characters but keep emoji joins',async()=>{
 const app=await launch();
 try{
  const host=await app.connect('198.51.100.30');
  const {code}=await ask(host,{type:'host'},['hosted']);
  const p=await app.connect('198.51.100.31');
  await ask(p,{type:'join',code,name:'‮Al​ice'},['joined']);
  const p2=await app.connect('198.51.100.32');
  await ask(p2,{type:'join',code,name:'\u{1F468}‍\u{1F469}'},['joined']);
  await sleep(150);
  const state=[...host.inbox].reverse().find(m=>m.type==='state');
  const names=state.players.map(x=>x.name);
  assert.deepEqual(names,['Alice','\u{1F468}‍\u{1F469}']);
 }finally{app.stop();}
});

test('helpers: trusted-proxy address, local ranges, budgets and send backlog',()=>{
 const req={headers:{'x-forwarded-for':'1.2.3.4, 203.0.113.8'},socket:{remoteAddress:'10.0.0.5'}};
 assert.equal(clientIp(req,{RENDER:'true'}),'203.0.113.8');
 assert.equal(clientIp(req,{}),'10.0.0.5');
 for(const ip of ['127.0.0.1','::1','10.1.2.3','192.168.0.9','172.20.0.1','fd12::1'])assert.ok(isLocalAddress(ip),ip);
 for(const ip of ['203.0.113.8','172.32.0.1','8.8.8.8'])assert.ok(!isLocalAddress(ip),ip);
 const b=makeBudget(2);
 assert.equal(b('k',0),true);assert.equal(b('k',1),true);assert.equal(b('k',2),false);
 assert.equal(b.blocked('k',3),true);assert.equal(b('k',60001),true);
 const s={readyState:1,bufferedAmount:0,send(){},terminate(){this.terminated=true;}};
 assert.equal(safeSend(s,'x',1000),true);
 s.bufferedAmount=5000;assert.equal(safeSend(s,'x',1000),false);assert.equal(s.terminated,true);
});

test('an oversized WebSocket frame closes that socket without an uncaught error',async()=>{
 const app=await launch();
 try{
  const ws=await app.connect('203.0.113.80');
  const closed=new Promise(r=>ws.once('close',r));
  ws.on('error',()=>{});
  ws.send('x'.repeat(5000));
  await closed;await sleep(100);
  assert.equal(app.child.exitCode,null);
  assert.doesNotMatch(app.stderr(),/Uncaught|Unhandled/);
  assert.equal((await fetch(app.origin+'/health')).status,200);
 }finally{app.stop();}
});

test('the QR picture does not reveal whether a room code exists',async()=>{
 const app=await launch();
 try{
  const r=await fetch(app.origin+'/qr?code=QZZZ');
  assert.equal(r.status,200);assert.match(await r.text(),/<svg/);
  assert.equal((await fetch(app.origin+'/qr?code=bad!')).status,404);
 }finally{app.stop();}
});

test('dice positions must be whole numbers, so "__proto__" cannot reach the rules sandbox',()=>{
 const players=[{id:'p0',name:'A'},{id:'p1',name:'B'}];
 for(const [game,type] of [['generala','TOGGLE_HOLD'],['ten-of-a-kind','LOCK']]){
  let s=start(game,players,'ABCD');
  try{s=next(game,s,'p0',{type:'ROLL'});}catch{}
  for(const index of ['__proto__','length',[0],-1,99,1.5])
   assert.throws(()=>next(game,s,'p0',{type,index}),/Choose one of the dice/,game+' '+String(index));
 }
});
