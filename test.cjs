const test=require('node:test')
const assert=require('node:assert/strict')
const {createHmac}=require('node:crypto')
const {PGlite}=require('@electric-sql/pglite')
const {start,identify}=require('./server.cjs')
const WebSocket=require('ws')
const engine=require('./engine.cjs')
const token='unit-test'
function login(id){
 const values=['auth_date='+Math.floor(Date.now()/1000),'user='+JSON.stringify({id,first_name:'Player '+id})]
 const key=createHmac('sha256','WebAppData').update(token).digest()
 const hash=createHmac('sha256',key).update(values.join('\n')).digest('hex')
 return {type:'LOGIN',init:new URLSearchParams([...values.map(v=>v.split('=')),['hash',hash]]).toString()}
}
test('Telegram signature, turn ownership, invalid move, stale revision and clock',()=>{
 const m=login(1)
 assert.equal(identify(m,token).id,'tg1')
 assert.throws(()=>identify(m,token+'!'))
 const g=engine('R',{w:'INV',b:'SF'},'')
 const move={type:'ACTION',revision:0,payload:{type:'MOVE',r1:6,c1:1,r2:5,c2:1}}
 g.play('b',move)
 g.play('w',{...move,payload:{...move.payload,r2:1}})
 assert.equal(g.state.turn,'w')
 g.play('w',move)
 assert.equal(g.state.turn,'b')
 g.play('b',{...move,payload:{...move.payload,r1:1,r2:2}})
 assert.equal(g.state.turn,'b')
 g.state.time.b=0;g.tick()
 assert.equal(g.state.winner,'w')
})
test('ranked queue, draft, atomic MMR and history',{timeout:20000},async t=>{
 const db=new PGlite()
 const origin='http://localhost'
 const app=await start(db,origin,token)
 await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve))
 const clients=[]
 t.after(async()=>{
   clients.forEach(ws=>ws.terminate())
   await new Promise(resolve=>app.close(resolve))
   await db.close()
 })
 async function client(id){
   const ws=new WebSocket('ws://127.0.0.1:'+app.address().port+'/ws',{origin})
   clients.push(ws)
   const inbox=[]
   ws.on('message',raw=>inbox.push(JSON.parse(raw)))
   const send=m=>ws.send(JSON.stringify(m))
   ws.on('open',()=>send(login(id)))
   const read=async type=>{
     for(let n=0;n<300;n++){
       const i=inbox.findIndex(m=>m.type===type)
       if(i!==-1)return inbox.splice(i,1)[0]
       await new Promise(resolve=>setTimeout(resolve,10))
     }
     throw Error('Missing '+type)
   }
   await read('PROFILE')
   return {send,read}
 }
 const a=await client(1),b=await client(2)
 a.send({type:'QUEUE'});await a.read('WAIT')
 b.send({type:'QUEUE'})
 const [w,k]=(await a.read('ROOM')).side==='w'?[a,b]:[b,a]
 await b.read('ROOM')
 k.send({type:'BAN',key:'INV'})
 assert.equal((await w.read('ROOM')).ban,'INV')
 w.send({type:'PICK',hero:'SF'})
 k.send({type:'PICK',hero:'WK'})
 await w.read('ROOM')
 assert.equal((await w.read('ROOM')).state.turn,'w')
 k.send({type:'RESIGN'})
 const player=await w.read('PROFILE')
 assert.equal(player.player.mmr,1025)
 assert.equal(player.history[0].won,true)
 assert.equal((await k.read('PROFILE')).player.mmr,975)
 assert.equal(player.top.length,2)
 w.send({type:"ADD",ref:player.history[0].id})
 assert.equal((await w.read("PROFILE")).friends.length,1)
})
