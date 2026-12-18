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
 w.send({type:'PICK',hero:'LS'})
 k.send({type:'PICK',hero:'PUDGE'})
 await w.read('ROOM')
 const match=(await w.read('ROOM')).state
 assert.equal(match.turn,'w')
 assert.equal(match.board[7][4].heroKey,'LS')
 assert.equal(match.board[0][4].heroKey,'PUDGE')
 w.send({type:'ACTION',revision:0,payload:{type:'CAST',skill:'INFEST',r:6,c:4}})
 assert.equal((await w.read('ROOM')).state.board[6][4].guest.heroKey,'LS')
 k.send({type:'RESIGN'})
 const player=await w.read('PROFILE')
 assert.equal(player.player.mmr,1025)
 assert.equal(player.history[0].won,true)
 assert.equal((await k.read('PROFILE')).player.mmr,975)
 assert.equal(player.top.length,2)
 w.send({type:"ADD",ref:player.history[0].id})
 assert.equal((await w.read("PROFILE")).friends.length,1)

 // A private cast must not give the opponent an extra frame or a revision gap.
 const mage=await client(3),enemy=await client(4)
 mage.send({type:'CREATE',format:'A'})
 const room=await mage.read('ROOM')
 enemy.send({type:'JOIN',code:room.code})
 await mage.read('ROOM');await enemy.read('ROOM')
 mage.send({type:'PICK',hero:'AM'})
 await mage.read('ROOM');await enemy.read('ROOM')
 enemy.send({type:'PICK',hero:'SF'})
 await mage.read('ROOM');await enemy.read('ROOM')
 mage.send({type:'ACTION',revision:0,payload:{type:'INSTANT',skill:'COUNTER'}})
 const own=(await mage.read('ROOM')).state
 assert.equal(own.board[7][4].ward,80)
 assert.equal(own.board[7][4].mana,140)
 mage.send({type:'ACTION',revision:own.revision,payload:{type:'CAST',skill:'BLINK',r:5,c:4}})
 const visible=(await enemy.read('ROOM')).state
 assert.equal(visible.turn,'b')
 assert.equal(visible.revision,1)
 assert.equal(visible.board[5][4].mana,160)
 assert.equal(visible.board[5][4].ward,undefined)
 assert.equal(visible.board[5][4].counterUsed,undefined)
 assert.doesNotMatch(JSON.stringify(visible),/COUNTER|Counterspell/)
 enemy.send({type:'ACTION',revision:1,payload:{type:'MOVE',r1:1,c1:0,r2:2,c2:0}})
 assert.equal((await enemy.read('ROOM')).state.turn,'w')
})

function duel(w='LS',b='PUDGE'){
 const g=engine('A',{w,b},'')
 const board=g.state.board
 const play=(payload,legal=true)=>{
   const revision=g.state.revision
   g.play(g.state.turn,{type:'ACTION',revision,payload})
   assert.equal(g.state.revision,revision+Number(legal),JSON.stringify(payload))
 }
 const move=(r1,c1,r2,c2,legal)=>play({type:'MOVE',r1,c1,r2,c2},legal)
 const cast=(skill,r,c,legal)=>play({type:'CAST',skill,r,c},legal)
 const instant=(skill,legal)=>play({type:'INSTANT',skill},legal)
 return {g,board,move,cast,instant}
}
test('Infest follows the host, sacrifices it on exit and penalizes delay',()=>{
 for(const exit of [true,false]){
   const {g,board,move,cast,instant}=duel()
   const hero=board[7][4]
   cast('INFEST',6,1,false)
   cast('INFEST',7,4,false)
   cast('INFEST',6,2)
   assert.equal(hero.mana,130)
   assert.equal(board[7][4],null)
   assert.equal(g.snapshot().state.board[6][2].guest,hero)
   move(1,0,2,0)
   instant('RAGE',false)
   if(exit) instant('EXIT')
   else move(6,2,4,2)
   assert.equal(board[exit?6:4][2],hero)
   assert.equal(hero.hp,exit?660:440)
   assert.equal(g.state.turn,'b')
 }
})
test('Destruction of the host releases the hero',()=>{
 const {board,move,cast}=duel()
 const hero=board[7][4]
 board[5][3]=board[1][3];board[1][3]=null
 cast('INFEST',6,4)
 move(5,3,6,4)
 assert.equal(board[6][4],hero)
 assert.equal(hero.hp,660)
})
test('Rage grants two actions with extra mobility and damage, skips three mana ticks',()=>{
 const {board,move,instant}=duel()
 const hero=board[7][4], enemy=board[0][4]
 board[0][4]=null;board[4][4]=enemy
 instant('RAGE')
 instant('RAGE',false)
 move(7,4,5,4,false)
 board[6][4]=null
 move(7,4,5,4)
 move(1,0,2,0)
 assert.equal(hero.mana,135)
 move(5,4,4,4)
 assert.equal(enemy.hp,445)
 assert.equal(hero.rage,0)
 for(let i=1;i<=3;i++){
   move(1,i,2,i)
   assert.equal(hero.mana,i===3?160:135)
   if(i<3)move(6,i,5,i)
 }
})
test('Hook respects blockers and range, pulls to adjacent diagonal and damages once',()=>{
 const {board,cast}=duel('PUDGE','LS')
 const enemy=board[0][4]
 board[0][4]=null;board[3][0]=enemy
 cast('HOOK',3,0,false)
 board[3][0]=null;board[4][1]=enemy
 cast('HOOK',4,1,false)
 board[6][3]=null
 cast('HOOK',4,1)
 assert.equal(board[6][3],enemy)
 assert.equal(board[4][1],null)
 assert.equal(enemy.hp,580)
 assert.equal(board[7][4].mana,175)
})
test('Rot ticks twice in the area around Pudge and spares allies',()=>{
 const {board,move,instant}=duel('PUDGE','LS')
 const enemy=board[0][4]
 board[0][4]=null;board[6][3]=enemy
 instant('ROT')
 assert.equal(enemy.hp,600)
 assert.equal(board[6][4].hp,100)
 move(1,1,2,1)
 instant('ROT',false)
 move(6,0,5,0)
 assert.equal(enemy.hp,540)
 move(1,2,2,2)
 move(6,1,5,1)
 assert.equal(enemy.hp,540)
})
test('Infest penalty can end the match and cannot be skipped by clock timeout',()=>{
 const {g,board,move,cast}=duel()
 board[7][4].hp=220
 cast('INFEST',6,4)
 move(1,0,2,0)
 g.state.time.w=0
 g.tick()
 assert.equal(g.state.winner,'b')
 assert.equal(board[6][4],null)
})
test('Turbo and ranked bans restrict the new roster',()=>{
 for(const key of ['LS','PUDGE']){
   assert.equal(engine('T',{w:key,b:'SF'},'').state,undefined)
   assert.equal(engine('R',{w:'SF',b:key},key).state,undefined)
 }
})

test('Mana Break requires a lethal adjacent hit and grants permanent growth',()=>{
 for(const [col,atk,mp] of [[-1,30,40],[1,40,60],[2,40,60],[0,55,80],[3,70,100]]){
   const {board,cast}=duel('AM','WK')
   const hero=board[7][4]
   const row=col<0?1:0, c=col<0?0:col
   cast('MANA_BREAK',6,4,false)
   cast('MANA_BREAK',row,c,false)
   board[6][4]=board[row][c];board[row][c]=null
   if(col>=0)cast('MANA_BREAK',6,4,false)
   board[6][4].hp=100
   cast('MANA_BREAK',6,4)
   assert.equal(board[6][4],hero)
   assert.equal(hero.atk,180+atk)
   assert.equal(hero.maxMana,220+mp)
   assert.equal(hero.mana,220-75+mp)
   assert.ok(!hero.cds.MANA_BREAK)
 }
})
test('Blink jumps exactly two cells in eight directions, never onto units or walls',()=>{
 for(const dr of [-2,0,2])for(const dc of [-2,0,2]){
   if(!dr&&!dc)continue
   const {board,cast,g}=duel('AM','SF')
   const hero=board[7][4]
   board[7][4]=null;board[3][4]=hero
   cast('BLINK',4,4,false)
   cast('BLINK',5,5,false)
   const r=3+dr,c=4+dc
   if(board[r][c])cast('BLINK',r,c,false)
   board[r][c]=null
   g.state.iceWalls=[{cells:[{r,c}],turns:3}]
   cast('BLINK',r,c,false)
   g.state.iceWalls=[]
   cast('BLINK',r,c)
   assert.equal(board[r][c],hero)
   assert.equal(hero.mana,160)
   assert.equal(hero.cds.BLINK,4)
   assert.equal(g.state.turn,'b')
 }
})
test('Counterspell reflects to the attacking piece and never costs the turn',()=>{
 const {board,move,instant,g}=duel('AM','SF')
 const hero=board[7][4]
 board[6][3]=board[1][3];board[1][3]=null
 instant('COUNTER')
 instant('COUNTER',false)
 assert.equal(g.state.turn,'w')
 move(6,0,5,0)
 move(6,3,7,4)
 assert.equal(hero.hp,900)
 assert.equal(board[6][3],null)
 instant('RECOVER',false)
})
test('Counterspell reflects spell damage to its caster or heals half of the last hit',()=>{
 for(const shield of [true,false]){
   const {board,move,instant,g,cast}=duel('AM','SF')
   const hero=board[7][4], sf=board[0][4]
   board[0][4]=null;board[5][4]=sf;board[6][4]=null
   instant('RECOVER',false)
   if(shield)instant('COUNTER')
   move(6,0,5,0)
   cast('RAZE',7,4)
   assert.equal(sf.hp,shield?680:1000)
   assert.equal(hero.hp,shield?900:580)
   if(!shield){
     instant('RECOVER')
     assert.equal(hero.hp,740)
     assert.equal(hero.mana,140)
     assert.equal(g.state.turn,'w')
     instant('COUNTER',false)
     instant('RECOVER',false)
   }
 }
})
test('An unused ward expires and the healing window lasts just one turn',()=>{
 const {board,move,instant}=duel('AM','SF')
 board[6][3]=board[1][3];board[1][3]=null
 instant('COUNTER')
 move(6,0,5,0);move(1,0,2,0)
 move(6,1,5,1);move(6,3,7,4)
 assert.equal(board[7][4].hp,700)
 move(6,2,5,2);move(1,2,2,2)
 instant('RECOVER',false)
})

test('Mana Break grants mana but no attack for a summoned Forge Spirit',()=>{
 const {board,move,instant,cast}=duel('AM','INV')
 const hero=board[7][4]
 board[5][4]=board[0][4];board[0][4]=null
 board[5][4].invoked=['FORGE']
 board[6][4]=null;move(6,0,5,0)
 instant('FORGE')
 cast('MANA_BREAK',6,4)
 assert.equal(hero.atk,180)
 assert.equal(hero.mana,185)
 assert.equal(hero.maxMana,260)
})
test('Mana Break caps both mana pools at 500 without limiting attack growth',()=>{
 for(const mp of [490,500]){
   const {board,cast}=duel('AM','SF')
   const hero=board[7][4]
   hero.maxMana=hero.mana=mp
   board[6][4]=board[0][3];board[0][3]=null
   board[6][4].hp=100
   cast('MANA_BREAK',6,4)
   assert.equal(hero.mana,500)
   assert.equal(hero.maxMana,500)
   assert.equal(hero.atk,250)
 }
})
