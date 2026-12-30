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
 const app=await start(db,origin,token,'1')
 await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve))
 const clients=[]
 t.after(async()=>{
   clients.forEach(ws=>ws.terminate())
   await new Promise(resolve=>app.close(resolve))
   await db.close()
 })
 const asset=await fetch('http://127.0.0.1:'+app.address().port+'/assets/invoker.webp')
 assert.equal(asset.headers.get('content-type'),'image/webp')
 assert.equal(Buffer.from(await asset.arrayBuffer()).toString('ascii',8,12),'WEBP')
 async function client(id){
   const ws=new WebSocket('ws://127.0.0.1:'+app.address().port+'/ws',{origin})
   clients.push(ws)
   const inbox=[]
   ws.on('message',raw=>inbox.push(JSON.parse(raw)))
   const send=m=>ws.send(JSON.stringify(m))
   ws.on('open',()=>send(login(id)))
   const read=async (type,code)=>{
     for(let n=0;n<300;n++){
       const i=inbox.findIndex(m=>m.type===type && (!code || m.code===code))
       if(i!==-1)return inbox.splice(i,1)[0]
       await new Promise(resolve=>setTimeout(resolve,10))
     }
     throw Error('Missing '+type)
   }
   const first=await read('PROFILE')
   assert.equal(first.stats,id===1)
   return {send,read}
 }
 const a=await client(1),b=await client(2)
 a.send({type:'QUEUE',seconds:60});await a.read('WAIT')
 b.send({type:'QUEUE',seconds:60})
 const [w,k]=(await a.read('ROOM')).side==='w'?[a,b]:[b,a]
 await b.read('ROOM')
 k.send({type:'BAN',key:'INV'})
 assert.equal((await w.read('ROOM')).ban,'INV')
 w.send({type:'PICK',hero:'LS'})
 assert.match((await w.read('ERROR')).text,/соперник/)
 k.send({type:'PICK',hero:'PUDGE'})
 assert.equal((await w.read('ROOM')).picks.b,'PUDGE')
 k.send({type:'PICK',hero:'SF'})
 assert.match((await k.read('ERROR')).text,/соперник/)
 w.send({type:'PICK',hero:'PUDGE'})
 assert.match((await w.read('ERROR')).text,/занят/)
 w.send({type:'PICK',hero:'LS'})
 const match=(await w.read('ROOM')).state
 assert.equal(match.turn,'w')
 assert.equal(match.time.b,1200000)
 assert.equal(match.board[7][4].heroKey,'LS')
 assert.equal(match.board[0][4].heroKey,'PUDGE')
 w.send({type:'ACTION',revision:0,payload:{type:'CAST',skill:'INFEST',r:6,c:4}})
 const inside=(await w.read('ROOM')).state
 assert.equal(inside.board[6][4].guest.heroKey,'LS')
 assert.equal(inside.turn,'w')
 w.send({type:'ACTION',revision:inside.revision,payload:{type:'MOVE',r1:6,c1:4,r2:4,c2:4}})
 const moved=(await w.read('ROOM')).state
 assert.equal(moved.board[4][4].guest.heroKey,'LS')
 assert.equal(moved.turn,'b')
 // Simulate a slow result write while the winner starts the next room.
 const query=db.query.bind(db)
 const pending=Promise.withResolvers()
 db.query=(sql,...args)=>sql.includes('INSERT INTO games')?pending.promise.then(()=>query(sql,...args)):query(sql,...args)
 k.send({type:'RESIGN'})
 assert.equal((await w.read('ROOM')).state.winner,'w')
 w.send({type:'CREATE',format:'A'})
 w.send({type:'PING'})
 await w.read('PONG')
 pending.resolve()
 const nextRoom=await w.read('ROOM')
 assert.equal(nextRoom.format,'A')
 assert.equal(nextRoom.paired,false)
 w.send({type:'LEAVE'})
 await w.read('CANCEL')
 db.query=query
 const player=await w.read('PROFILE')
 assert.equal(player.player.mmr,1025)
 assert.equal(player.history[0].won,true)
 assert.equal((await k.read('PROFILE')).player.mmr,975)
 assert.equal(player.top.length,2)
 assert.equal(player.leader,true)
 assert.equal(player.top[0].id,undefined)
 w.send({type:"ADD",ref:player.history[0].id})
 const friends=(await w.read("PROFILE")).friends
 assert.equal(friends.length,1)
 w.send({type:'CREATE',format:'T',seconds:25})
 const privateRoom=await w.read('ROOM')
 await new Promise(resolve=>setTimeout(resolve,1050)) // contact rate limit after ADD
 w.send({type:'INVITE',ref:friends[0].ref})
 assert.match((await w.read('ERROR')).text,/Приглашение отправлено/)
 const invite=await k.read('INVITE')
 assert.equal(invite.code,privateRoom.code)
 assert.equal(invite.seconds,25)
 k.send({type:'JOIN',code:invite.code})
 const joined=await k.read('ROOM',invite.code)
 assert.equal(joined.seconds,25)
 assert.equal(joined.rated,false)
 assert.equal(joined.format,'T')
 assert.equal(friends[0].ref,player.history[0].opponent)
 await w.read('ROOM',invite.code)
 k.send({type:'PICK',hero:'SF',frame:true})
 for(const client of [w,k])await client.read('ROOM',invite.code)
 w.send({type:'PICK',hero:'WK',frame:true})
 for(const client of [w,k]){
   const {state}=await client.read('ROOM',invite.code)
   assert.equal(state.board[7][4].champion,true)
   assert.equal(state.board[0][4].champion,undefined)
 }

 // A private cast must not give the opponent an extra frame or a revision gap.
 const mage=await client(3),enemy=await client(4)
 assert.equal(player.stats,w===a)
 assert.ok(['1','2'].includes(player.telegramId))
 {
   const viewer=a
   viewer.send({type:'STATS',mode:'rated'})
   const report=await viewer.read('STATS')
   assert.equal(report.version,'2.5')
   assert.equal(report.labels['2.5'],'2.5 · Wraith King, Spirit Breaker и Rubick')
   assert.deepEqual(report.summary,[{white:'LS',black:'PUDGE',wins:1,total:1}])
   assert.equal(report.list.length,1)
   assert.equal(report.list[0].won,true)
   assert.equal(report.list[0].w,undefined)
   viewer.send({type:'STATS',game:report.list[0].id})
   const {journal}=await viewer.read('STATS')
   assert.deepEqual(journal.moves,[['w','INFEST',6,4],['w','MOVE',6,4,4,4]])
   assert.equal(journal.reason,'quit')
   for(const key of ['AM-2','70e3c2f','WK-1','2.4']){
     await db.query("INSERT INTO games(id,w,b,winner,mode,rated,balance,white_hero,black_hero) SELECT gen_random_uuid(),w,b,winner,mode,rated,$1,'WK','AM' FROM games WHERE id=$2",[key,report.list[0].id])
   }
   for(const [version,label] of [['70e3c2f','2.1 · Lifestealer и Anti-Mage'],['AM-2','2.2 · Anti-Mage'],['WK-1','2.3 · Wraith King'],['2.4','2.4 · Rubick и Spirit Breaker'],['2.5','2.5 · Wraith King, Spirit Breaker и Rubick']]){
     viewer.send({type:'STATS',mode:'rated',version})
     const result=await viewer.read('STATS')
     assert.deepEqual(result.versions,['all','2.5','2.4','WK-1','AM-2','70e3c2f'])
     assert.equal(result.labels[version],label)
     assert.equal(result.version,version)
     assert.ok(result.description)
     assert.equal(result.list.length,1)
     assert.equal(result.summary[0].white,version==='2.5'?'LS':'WK')
   }
   // Start a fresh 15-message window before the next batch of reports.
   await new Promise(resolve=>setTimeout(resolve,1050))
   // Older games predate both balance tags and hero tracking.
   await db.query("INSERT INTO games(id,w,b,winner,mode,rated) SELECT gen_random_uuid(),w,b,b,'T',false FROM games CROSS JOIN generate_series(1,11) WHERE id=$1",[report.list[0].id])
   viewer.send({type:'STATS',version:'all'})
   const all=await viewer.read('STATS')
   assert.equal(all.version,'all')
   assert.equal(all.labels.all,'За всё время')
   assert.equal(all.summary.reduce((n,x)=>n+x.total,0),16)
   assert.deepEqual(all.summary.find(x=>!x.white),{white:null,black:null,total:11,wins:0})
   assert.equal(all.list.length,15)
   assert.equal(all.more,true)
   viewer.send({type:'STATS',version:'all',page:1})
   const next=await viewer.read('STATS')
   assert.equal(next.list.length,1)
   assert.equal(next.more,false)
   assert.ok(!all.list.some(g=>g.id===next.list[0].id))
   for(const [mode,count] of [['rated',5],['friends',11],['T',11],['A',0]]){
     viewer.send({type:'STATS',version:'all',mode})
     const filtered=await viewer.read('STATS')
     assert.equal(filtered.list.length,count)
     assert.equal(filtered.summary.reduce((n,x)=>n+x.total,0),count)
   }
 }
 a.send({type:'STATS',mode:'friends'})
 assert.deepEqual((await a.read('STATS')).summary,[])
 for(const game of [null,player.history[0].id]){
   for(const denied of [b,mage]){
     denied.send({type:'STATS',version:'all',game,stats:true,telegramId:'1'})
     assert.match((await denied.read('ERROR')).text,/Нет доступа/)
   }
 }
 mage.send({type:'CREATE',format:'A',seconds:301})
 assert.match((await mage.read('ERROR')).text,/время/)
 mage.send({type:'CREATE',format:'A',seconds:45})
 const room=await mage.read('ROOM')
 enemy.send({type:'JOIN',code:room.code,seconds:10})
 await mage.read('ROOM');assert.equal((await enemy.read('ROOM')).seconds,45)
 enemy.send({type:'PICK',hero:'HW'})
 await mage.read('ROOM');await enemy.read('ROOM')
 mage.send({type:'PICK',hero:'INV',spells:['SS','METEOR','GW','CS','TORNADO']})
 assert.match((await mage.read('ERROR')).text,/ровно 4/)
 mage.send({type:'PICK',hero:'AM'})
 await mage.read('ROOM');await enemy.read('ROOM')
 mage.send({type:'ACTION',revision:0,payload:{type:'INSTANT',skill:'COUNTER'}})
 const own=(await mage.read('ROOM')).state
 assert.equal(own.time.b,45000)
 assert.equal(own.board[7][4].ward,80)
 assert.equal(own.board[7][4].mana,140)
 const check={type:'PING',code:room.code,side:'b',revision:0,turn:'w',paused:false}
 enemy.send(check)
 assert.deepEqual(await enemy.read('PONG'),{type:'PONG'})
 mage.send({type:'ACTION',revision:own.revision,payload:{type:'CAST',skill:'BLINK',r:5,c:4}})
 const visible=(await enemy.read('ROOM')).state
 assert.equal(visible.turn,'b')
 assert.equal(visible.revision,1)
 // Repair a missed frame and a wrong turn even with an otherwise matching revision.
 for(const ping of [check,{...check,revision:1},{...check,turn:'b',revision:1,force:true}]){
   enemy.send(ping)
   const recovered=await enemy.read('ROOM')
   assert.equal(recovered.side,'b')
   assert.equal(recovered.state.turn,'b')
   assert.equal(recovered.state.revision,1)
   assert.equal(recovered.state.board[5][4].ward,undefined)
 }
 enemy.send({...check,turn:'b',revision:1})
 assert.deepEqual(await enemy.read('PONG'),{type:'PONG'})
 assert.equal(visible.board[5][4].mana,undefined)
 assert.equal(visible.board[5][4].ward,undefined)
 assert.equal(visible.board[5][4].counterUsed,undefined)
 assert.equal(visible.board[5][4].counterCharge,undefined)
 assert.equal(visible.board[5][4].stunGuard,undefined)
 assert.equal(visible.board[5][4].cds.RECOVER,undefined)
 assert.doesNotMatch(JSON.stringify(visible),/COUNTER|Counterspell/)
 enemy.send({type:'ACTION',revision:1,payload:{type:'INSTANT',skill:'AIM'}})
 const aimed=await enemy.read('ROOM')
 const aim=aimed.state
 assert.equal(aimed.voice.event,'aim')
 assert.doesNotMatch(aim.log,/Sharpshooter/)
 assert.equal(aim.turn,'b')
 assert.equal(aim.board[0][4].shot,180)
 assert.equal(aim.board[0][4].mana,200)
 enemy.send({type:'ACTION',revision:aim.revision,payload:{type:'MOVE',r1:1,c1:0,r2:2,c2:0}})
 assert.equal((await enemy.read('ROOM')).state.turn,'w')
 await mage.read('ROOM') // Blink
 const afterMove=await mage.read('ROOM')
 const next=afterMove.state
 assert.equal(next.turn,'w')
 assert.equal(next.revision,3)
 assert.equal(afterMove.voice,undefined)
 assert.equal(next.board[0][4].shot,undefined)
 assert.equal(next.board[0][4].mana,undefined)
 mage.send({type:'ACTION',revision:next.revision,payload:{type:'MOVE',r1:6,c1:0,r2:5,c2:0}})
 assert.equal((await enemy.read('ROOM')).state.board[0][4].shot,230)

 const sb=await client(5),rub=await client(6)
 sb.send({type:'CREATE',format:'A'})
 const code=(await sb.read('ROOM')).code
 rub.send({type:'JOIN',code})
 await sb.read('ROOM');await rub.read('ROOM')
 rub.send({type:'PICK',hero:'RUB'})
 await sb.read('ROOM');await rub.read('ROOM')
 sb.send({type:'PICK',hero:'SB'})
 await sb.read('ROOM');await rub.read('ROOM')
 sb.send({type:'ACTION',revision:0,payload:{type:'CAST',skill:'CHARGE',r:6,c:4}})
 const afterCharge=(await rub.read('ROOM')).state
 assert.equal(afterCharge.canSteal,true)
 assert.equal(afterCharge.lastCast,undefined)
 rub.send({type:'ACTION',revision:afterCharge.revision,payload:{type:'INSTANT',skill:'STEAL'}})
 const copied=(await rub.read('ROOM')).state
 assert.equal(copied.board[0][4].stolen,'CHARGE')
 assert.equal(copied.board[0][4].mana,300)
 assert.equal(copied.turn,'w')

 // An online shop is private, validates all prices and starts both clocks only once.
 const white=await client(31),black=await client(32)
 white.send({type:'CREATE',format:'O',seconds:1200})
 const odCode=(await white.read('ROOM')).code
 black.send({type:'JOIN',code:odCode})
 const pair=async()=>Promise.all([white.read('ROOM',odCode),black.read('ROOM',odCode)])
 await pair()
 black.send({type:'PICK',hero:'WK'})
 await pair()
 white.send({type:'PICK',hero:'INV',spells:['SS','METEOR','TORNADO','GW']})
 const draft=await pair()
 assert.equal(draft[1].shop.spells,undefined)
 assert.equal(draft[0].state,undefined)
 assert.ok(draft[0].shop.remaining>40000)
 white.send({type:'BUY',items:['SCEPTER','WAND'],ready:true})
 assert.match((await white.read('ERROR')).text,/закуп/)
 white.send({type:'BUY',items:['SHARD','WAND'],extra:'CS',ready:true})
 assert.equal((await white.read('ROOM')).shop.ready,true)
 black.send({type:'BUY',items:['MAIL']})
 black.send({type:'BUY',items:['MAIL'],ready:true})
 const [startW,startB]=await pair()
 assert.equal(startW.rated,false)
 assert.equal(startW.state.board[7][4].spells.length,5)
 assert.equal(startB.state.board[7][4].spells,undefined)
 assert.deepEqual(startB.state.board[7][4].items,['SHARD','WAND'])
 assert.ok(startW.state.time.w>1199000)
 white.send({type:'ACTION',revision:0,payload:{type:'ITEM',item:'WAND'}})
 const [used]=await pair()
 assert.equal(used.state.board[7][4].charges.WAND,1)
 assert.equal(used.state.turn,'w')
 black.send({type:'RESIGN'})
 await pair()
 await white.read('PROFILE')
 a.send({type:'STATS',version:'all',mode:'O'})
 const stats=await a.read('STATS')
 assert.equal(stats.list.length,1)
 assert.equal(stats.builds.length,2)
 const build=stats.builds.find(x=>x.hero==='INV')
 assert.deepEqual(build.items,['SHARD','WAND'])
 assert.equal(build.wins,1)
 assert.equal(build.WAND,1)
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
test('Shadow Fiend starts at 280 attack and still gains 25 per soul',()=>{
 const {board,move}=duel('SF','WK')
 const sf=board[7][4], rook=board[0][0]
 board[6][4]=rook;board[0][0]=null
 move(7,4,6,4)
 assert.equal(rook.hp,20)
 assert.equal(sf.atk,280)
 move(1,0,2,0)
 move(7,4,6,4)
 assert.equal(sf.atk,305)
})
test('Requiem recharges on the third own turn and retains both damage tiers',()=>{
 const {board,move,instant}=duel('SF','PUDGE')
 const sf=board[7][4], near=board[0][4], far=board[0][0]
 board[6][4]=near;board[0][4]=null
 board[5][4]=far;board[0][0]=null
 instant('REQUIEM')
 assert.equal(sf.mana,150)
 assert.equal(sf.cds.s2,3)
 assert.equal(near.hp,750)
 assert.equal(near.stunned,1)
 assert.equal(far.hp,220)
 for(let i=0;i<3;i++){
   move(1,i,2,i)
   assert.equal(sf.cds.s2,2-i)
   instant('REQUIEM',i===2)
   if(i<2)move(6,i,5,i)
 }
 assert.equal(near.hp,600)
 assert.equal(far.hp,140)
})
test('Infest follows the host, sacrifices it on exit without allied delay damage',()=>{
 for(const exit of [true,false]){
   const {g,board,move,cast,instant}=duel()
   const hero=board[7][4]
   cast('INFEST',6,1,false)
   cast('INFEST',7,4,false)
   cast('INFEST',6,2)
   assert.equal(hero.mana,155)
   assert.equal(board[7][4],null)
   assert.equal(g.snapshot().state.board[6][2].guest,hero)
   assert.equal(g.state.turn,'w')
   assert.equal(hero.cds.INFEST,4)
   assert.equal(board[6][2].infest,2)
   move(6,2,5,2)
   assert.equal(board[5][2].infest,1)
   assert.equal(g.state.turn,'b')
   move(1,0,2,0)
   instant('RAGE',false)
   if(exit) instant('EXIT')
   else move(5,2,4,2)
   assert.equal(board[exit?5:4][2],hero)
   assert.equal(hero.hp,740)
   assert.equal(g.state.turn,'b')
 }
})
test('Destruction of the host releases the hero',()=>{
 const {board,move,cast}=duel()
 const hero=board[7][4]
 board[5][3]=board[1][3];board[1][3]=null
 cast('INFEST',6,4)
 move(6,0,5,0)
 move(5,3,6,4)
 assert.equal(board[6][4],hero)
 assert.equal(hero.hp,740)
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
test('Rage can attack all 16 reachable outer cells and heals on capture',()=>{
 for(let dr=-2;dr<=2;dr++)for(let dc=-2;dc<=2;dc++){
   if(Math.max(Math.abs(dr),Math.abs(dc))!==2)continue
   const {board,move,instant}=duel()
   const hero=board[7][4], queen=board[0][3]
   hero.hp=400
   board[4][4]=hero;board[7][4]=null
   const r=4+dr,c=4+dc
   board[r][c]=queen;board[0][3]=null
   move(4,4,r,c,false)
   instant('RAGE')
   move(4,4,r,c)
   assert.equal(queen.hp,400-455)
   assert.equal(board[r][c],hero)
   assert.equal(hero.hp,474)
 }
})
test('Black Lifestealer can hit Invoker on F2 from F4 under Rage',()=>{
 const {board,move,instant}=duel('INV','LS')
 const ls=board[0][4], inv=board[7][4]
 board[4][5]=ls;board[0][4]=null
 board[6][5]=inv;board[7][4]=null
 move(6,0,5,0)
 instant('RAGE')
 move(4,5,6,5)
 assert.equal(inv.hp,445)
 assert.equal(board[4][5],ls)
})
test('Rage respects blockers, disarm and expiration',()=>{
 const {board,move,instant}=duel()
 const hero=board[7][4], victim=board[0][4]
 hero.hp=400
 board[5][3]=victim;board[0][4]=null
 board[5][4]=board[1][4];board[1][4]=null
 board[5][2]=board[1][2];board[1][2]=null
 instant('RAGE')
 move(7,4,5,3,false)
 move(7,4,5,4,false)
 move(7,4,5,2,false)
 board[6][3]=null
 hero.disarmed=1
 move(7,4,5,3,false)
 hero.disarmed=0
 move(7,4,5,3)
 assert.equal(hero.hp,400)
 assert.equal(victim.hp,445)
 assert.equal(board[7][4],hero)
 move(1,0,2,0)
 move(6,7,5,7)
 move(1,1,2,1)
 move(7,4,5,3,false)
})
test('Wraith King can revive only three times even after full mana and cooldown reset',()=>{
 const {g,board:b,move}=duel('LS','WK')
 const wk=b[0][4]
 assert.deepEqual([wk.hp,wk.maxHp],[800,800])
 b[6][4]=wk;b[0][4]=null
 wk.turnCount=3
 for(const hp of [300,150,50]){
   wk.hp=1;wk.mana=250;wk.cds.s2=0
   move(7,4,6,4)
   assert.equal(b[6][4],wk)
   assert.deepEqual([wk.hp,wk.mana,wk.cds.s2],[hp,130,5])
   move(1,wk.rebirths,2,wk.rebirths)
 }
 wk.mana=250;wk.cds.s2=0
 move(7,4,6,4)
 assert.equal(g.state.winner,'w')
 assert.equal(wk.rebirths,3)
})
test('Wraith King captures a pawn without healing',()=>{
 const {g,board,move}=duel('WK','LS')
 const king=board[7][4]
 king.hp=350
 board[6][4]=board[1][4];board[1][4]=null
 move(7,4,6,4)
 assert.equal(board[6][4],king)
 assert.equal(king.hp,350)
 assert.doesNotMatch(g.state.log,/вампиризм/i)
})
test('Innate vampirism heals 10% of max HP even without Rage and never overheals',()=>{
 for(const [before,after] of [[350,424],[730,740],[740,740]]){
   const {g,board,move}=duel()
   const hero=board[7][4]
   hero.hp=before
   board[6][4]=board[1][4];board[1][4]=null
   move(7,4,6,4)
   assert.equal(hero.hp,after)
   assert.equal(hero.maxHp,740)
   assert.equal(hero.mana,255)
   if(before===after)assert.doesNotMatch(g.state.log,/Вампиризм/)
   else assert.ok(g.state.log.includes('+'+(after-before)+' HP'))
 }
})
test('Vampirism ignores allied captures and Reincarnation, then heals on a hero kill',()=>{
 const {g,board,move}=duel('LS','WK')
 const hero=board[7][4], king=board[0][4]
 hero.hp=350
 board[5][1]=board[1][1];board[1][1]=null
 move(6,0,5,1)
 assert.equal(hero.hp,350)
 move(1,0,2,0)
 king.turnCount=3;king.hp=100
 board[6][4]=king;board[0][4]=null
 move(7,4,6,4)
 assert.equal(king.hp,300)
 assert.equal(hero.hp,350)
 move(1,2,2,2)
 move(7,4,6,4)
 assert.equal(g.state.winner,'w')
 assert.equal(hero.hp,424)
})
test('Hook respects blockers and range, pulls to adjacent diagonal and damages once',()=>{
 const {board,cast,instant,move}=duel('PUDGE','LS')
 const enemy=board[0][4]
 board[0][4]=null;board[3][0]=enemy
 cast('HOOK',3,0,false)
 board[3][0]=null;board[4][1]=enemy
 cast('HOOK',4,1,false)
 board[6][3]=null
 cast('HOOK',4,1)
 assert.equal(board[6][3],enemy)
 assert.equal(board[4][1],null)
 assert.equal(enemy.hp,660)
 assert.equal(board[7][4].mana,175)
 assert.equal(enemy.stunned,1)
 move(6,3,5,3,false)
 instant('RAGE',false)
 move(1,0,2,0)
 move(6,7,5,7)
 assert.equal(enemy.stunned,0)
 move(6,3,5,3)
})
test('Dismember deals one hit, costs a turn and pulls one enemy within two cells',()=>{
 for(const [r,c,tr,tc] of [[5,4,6,4],[5,6,6,5],[5,3,6,3],[6,4,6,4]]){
   const {g,board,cast,move}=duel('PUDGE','LS')
   const hero=board[7][4], enemy=board[0][4]
   board[0][4]=null;board[tr][tc]=null;board[r][c]=enemy
   cast('DISMEMBER',r,c)
   assert.equal(g.state.turn,'b')
   assert.equal(enemy.hp,490)
   assert.equal(enemy.stunned,0)
   assert.equal(board[tr][tc],enemy)
   if(r!==tr||c!==tc)assert.equal(board[r][c],null)
   assert.equal(hero.mana,125)
   assert.equal(hero.cds.DISMEMBER,5)
   assert.equal(g.takeVoices().w.event,'dismember')
   move(1,0,2,0)
   cast('DISMEMBER',tr,tc,false)
   assert.equal(enemy.hp,490)
 }
})
test('Dismember cannot overwrite a piece or wall, reach hidden targets or revive kills',()=>{
 const {g,board,cast}=duel('PUDGE','LS')
 const hero=board[7][4], enemy=board[0][4], ally=board[6][4]
 cast('DISMEMBER',6,4,false)
 cast('DISMEMBER',5,4,false)
 board[0][4]=null;board[4][4]=enemy
 cast('DISMEMBER',4,4,false)
 board[4][4]=null;board[5][4]=enemy
 cast('DISMEMBER',5,4,false)
 board[6][5]=null
 g.state.iceWalls=[{cells:[{r:6,c:5}],turns:3}]
 cast('DISMEMBER',5,4,false)
 g.state.iceWalls=[]
 enemy.invis=1
 cast('DISMEMBER',5,4,false)
 enemy.invis=0
 hero.mana=124
 cast('DISMEMBER',5,4,false)
 hero.mana=125
 cast('DISMEMBER',5,4)
 assert.equal(board[6][4],ally)
 assert.equal(board[6][5],enemy)
 assert.equal(hero.mana,0)

 const other=duel('PUDGE','WK')
 other.board[5][4]=other.board[1][4];other.board[1][4]=null;other.board[6][4]=null
 other.cast('DISMEMBER',5,4)
 assert.equal(other.board[5][4],null)
 assert.equal(other.board[6][4],null)
})
test('Ranked starts with 20 minutes per side and retains time across turns',()=>{
 const g=engine('R',{w:'PUDGE',b:'WK'},'')
 assert.deepEqual(g.state.time,{w:1200000,b:1200000})
 g.state.time.w=900000
 g.play('w',{type:'ACTION',revision:0,payload:{type:'MOVE',r1:6,c1:0,r2:5,c2:0}})
 assert.equal(g.state.turn,'b')
 assert.equal(g.state.time.b,1200000)
 g.play('b',{type:'ACTION',revision:1,payload:{type:'MOVE',r1:1,c1:0,r2:2,c2:0}})
 assert.equal(g.state.turn,'w')
 assert.ok(g.state.time.w>0 && g.state.time.w<=900000)
 assert.equal(engine('A',{w:'PUDGE',b:'SF'},'').state.time.w,30000)
 assert.equal(engine('T',{w:'SF',b:'WK'},'').state.time.b,15000)
})
test('Both sides have 350 damage rooks with 300 HP',()=>{
 const {board,move}=duel()
 for(const row of [0,7])for(const col of [0,7]){
   assert.equal(board[row][col].atk,350)
   assert.equal(board[row][col].hp,300)
 }
 board[6][0]=null
 const target=board[5][0]=board[0][4];board[0][4]=null
 move(7,0,5,0)
 assert.equal(target.hp,550)
})
test('Rot ticks twice in the area around Pudge and spares allies',()=>{
 const {board,move,instant}=duel('PUDGE','LS')
 const enemy=board[0][4]
 board[0][4]=null;board[6][3]=enemy
 instant('ROT')
 assert.equal(enemy.hp,740)
 assert.equal(board[7][4].mana,160)
 assert.equal(board[7][4].atk,240)
 instant('ROT',false)
 move(6,2,5,2)
 assert.equal(enemy.hp,680)
 assert.equal(board[6][4].hp,100)
 move(1,1,2,1)
 instant('ROT',false)
 move(6,0,5,0)
 assert.equal(enemy.hp,620)
 move(1,2,2,2)
 move(6,1,5,1)
 assert.equal(enemy.hp,620)
})
test('Infest penalty can end the match and cannot be skipped by clock timeout',()=>{
 const {g,board,move,cast}=duel()
 board[6][4]=board[1][4];board[1][4]=null
 board[7][4].hp=247
 cast('INFEST',6,4)
 move(6,0,5,0)
 move(1,0,2,0)
 g.state.time.w=0
 g.tick()
 assert.equal(g.state.winner,'b')
 assert.equal(board[6][4],null)
})
test('Turbo and ranked bans restrict the new roster',()=>{
 const roster=['SF','WK','LS','PUDGE']
 for(const w of roster)for(const b of roster){
   if(w===b)continue
   const {state}=engine('T',{w,b},'')
   assert.equal(state.board[7][4].heroKey,w)
   assert.equal(state.board[0][4].heroKey,b)
   assert.deepEqual(state.time,{w:15000,b:15000})
 }
 for(const key of ['INV','AM','HW']){
   assert.equal(engine('T',{w:key,b:'SF'},'').state,undefined)
 }
 for(const key of ['LS','PUDGE','AM','HW']){
   assert.equal(engine('R',{w:'SF',b:key},key).state,undefined)
 }
})

test('Mana Break requires a lethal adjacent hit and restores current mana only',()=>{
 for(const [col,atk,mp] of [[-1,30,30],[1,40,35],[2,40,35],[0,55,35],[3,70,35]]){
   const {board,cast}=duel('AM','WK')
   const hero=board[7][4]
   const row=col<0?1:0, c=col<0?0:col
   cast('MANA_BREAK',6,4,false)
   cast('MANA_BREAK',row,c,false)
   board[6][4]=board[row][c];board[row][c]=null
   board[6][4].hp=211
   cast('MANA_BREAK',6,4,false)
   board[6][4].hp=210
   cast('MANA_BREAK',6,4)
   assert.equal(board[6][4],hero)
   assert.equal(hero.atk,210+atk)
   assert.equal(hero.maxMana,220)
   assert.equal(hero.mana,220-55+mp)
   assert.equal(hero.cds.MANA_BREAK||0,0)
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
   assert.equal(hero.cds.BLINK,3)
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
 assert.equal(hero.hp,750)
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
   assert.equal(sf.hp,shield?730:1000)
   assert.equal(hero.hp,shield?750:480)
   if(!shield){
     instant('RECOVER')
     assert.equal(hero.hp,615)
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
 assert.equal(board[7][4].hp,550)
 move(6,2,5,2);move(1,2,2,2)
 instant('RECOVER',false)
})

test('Mana Break grants mana but no attack for a summoned Forge Spirit',()=>{
 const {board,move,instant,cast}=duel('AM','INV')
 const hero=board[7][4]
 board[5][4]=board[0][4];board[0][4]=null
 board[5][4].spells=['FORGE','SS','METEOR','GW']
 board[5][4].invoked=['FORGE','SS']
 board[6][4]=null;move(6,0,5,0)
 instant('FORGE')
 cast('MANA_BREAK',6,4)
 assert.equal(hero.atk,210)
 assert.equal(hero.mana,200)
 assert.equal(hero.maxMana,220)
})
test('Mana Break heals once per pair of consecutive own turns, capped at max HP',()=>{
 const {board,cast,move}=duel('AM','SF')
 const hero=board[7][4]
 hero.hp=680
 for(const r of [6,5,4,3]){
   board[r][4]=board[1][r];board[1][r]=null
   cast('MANA_BREAK',r,4)
   assert.equal(hero.hp,({6:680,5:730,4:730,3:750})[r])
   assert.equal(hero.maxMana,220)
   if(r>3)move(1,r-4,2,r-4)
 }
})
test('Intervening own turn breaks the Mana Break pair',()=>{
 const {board,cast,move}=duel('AM','SF')
 const hero=board[7][4]
 hero.hp=600
 for(const r of [6,5]){board[r][4]=board[1][r];board[1][r]=null}
 cast('MANA_BREAK',6,4)
 move(1,0,2,0);move(6,1,5,1);move(1,1,2,1)
 cast('MANA_BREAK',5,4)
 assert.equal(hero.hp,600)
})

test('Scurry extends movement only for two turns and skips three mana ticks',()=>{
 const {board,move,instant}=duel('HW','AM')
 const hero=board[7][4]
 assert.deepEqual([hero.hp,hero.mana,hero.atk],[750,325,180])
 instant('SCURRY')
 instant('SCURRY',false)
 assert.equal(hero.mana,210)
 move(7,4,5,4,false)
 board[6][4]=null
 move(7,4,5,4)
 move(1,0,2,0)
 assert.equal(hero.scurry,1)
 assert.equal(hero.mana,210)
 board[3][4]=board[1][4];board[1][4]=null
 move(5,4,3,4,false)
 board[3][3]=board[1][7];board[1][7]=null
 move(5,4,3,3,false)
 move(5,4,3,5)
 for(let i=1;i<=3;i++){
   move(1,i,2,i)
   assert.equal(hero.scurry,0)
   assert.equal(hero.mana,i===3?240:210)
   move(3,5,5,5,false)
   if(i<3)move(6,i,5,i)
 }
 assert.equal(hero.cds.SCURRY,0)
})
test('Sharpshooter is paid once, has an immediate shot and gains 50 per own turn',()=>{
 for(const wait of [0,2]){
   const {board,move,cast,instant,g}=duel('HW','PUDGE')
   const hero=board[7][4], enemy=board[0][4]
   board[6][4]=board[1][4]=null
   cast('SHOOT',0,4,false)
   instant('AIM')
   assert.equal(hero.mana,200)
   instant('AIM',false)
   for(let i=0;i<wait;i++){
     move(6,i,5,i)
     move(1,i,2,i)
   }
   assert.equal(hero.shot,180+wait*50)
   cast('SHOOT',0,4)
   assert.equal(enemy.hp,900-180-wait*50)
   assert.equal(hero.mana,200+wait*30)
   assert.equal(hero.shot,undefined)
   assert.equal(g.state.turn,'b')
 }
})
test('Sharpshooter respects lines, blockers and walls',()=>{
 for(const [r,c] of [[4,0],[4,7],[0,0],[7,7],[1,7],[7,1],[0,4],[5,4]]){
   const {board,cast,instant,g}=duel('HW','AM')
   const h=board[7][4], enemy=board[0][4]
   board.forEach(row=>row.fill(null))
   board[4][4]=h;board[r][c]=enemy
   instant('AIM')
   cast('SHOOT',4,4,false)
   board[2][3]={type:'P',color:'b',hp:100}
   cast('SHOOT',2,3,false)
   board[2][3]=null
   const adjacent=Math.max(Math.abs(4-r),Math.abs(4-c))===1
   if(!adjacent){
     const i=4+Math.sign(r-4),j=4+Math.sign(c-4)
     g.state.iceWalls=[{cells:[{r:i,c:j}],turns:3}]
     cast('SHOOT',r,c,false)
     g.state.iceWalls=[]
     board[i][j]={type:'P',color:'w'}
     cast('SHOOT',r,c,false)
     board[i][j]=null
   }
   cast('SHOOT',r,c)
   assert.equal(enemy.hp,enemy.maxHp-180)
 }
})
test('Moving, attacking or taking damage interrupts aim',()=>{
 for(const action of ['move','attack','hit']){
   const {board,instant,move,cast}=duel('HW','SF')
   const h=board[7][4]
   instant('AIM')
   board[6][4]=null
   if(action==='move')move(7,4,6,4)
   if(action==='attack'){
     board[6][4]=board[0][3];board[0][3]=null
     move(7,4,6,4)
   }
   if(action==='hit'){
     board[5][4]=board[0][4];board[0][4]=null
     move(6,0,5,0)
     cast('RAZE',7,4)
   }
   assert.equal(h.shot,undefined)
 }
})
test('Cold Snap resets the charge and a stunned turn grants no extra damage',()=>{
 const {board,instant,move,cast}=duel('HW','INV')
 const hero=board[7][4]
 board[0][4].spells=['CS','GW','SS','METEOR']
 board[0][4].invoked=['CS']
 board[3][4]=board[0][4];board[0][4]=null
 board[6][4]=board[1][4]=null
 instant('AIM')
 move(6,0,5,0);move(1,0,2,0)
 assert.equal(hero.shot,230)
 move(6,1,5,1);cast('CS',7,4)
 assert.equal(hero.shot,180)
 cast('SHOOT',0,4,false)
 move(6,2,5,2);move(1,1,2,1)
 cast('SHOOT',3,4)
 assert.equal(board[3][4].hp,720)
})

test('Rot leaves the action for Hook, then damages its new neighbour twice',()=>{
 const {g,board,instant,cast,move}=duel('PUDGE','INV')
 const inv=board[0][4]
 board[0][4]=board[6][4]=null
 board[4][4]=inv
 instant('ROT')
 assert.equal(g.state.turn,'w')
 assert.equal(board[7][4].cds.ROT,3)
 cast('HOOK',4,4)
 assert.equal(board[6][4],inv)
 assert.equal(inv.hp,900-80-60)
 assert.equal(g.state.turn,'b')
 move(1,0,2,0)
 move(6,0,5,0)
 assert.equal(inv.hp,900-80-120)
})
test('Sharpshooter cooldown starts only on firing and expires on the second own turn',()=>{
 const {board,instant,cast,move}=duel('HW','WK')
 const h=board[7][4]
 board[6][4]=board[1][4]=null
 instant('AIM')
 assert.ok(!h.cds.AIM)
 cast('SHOOT',0,4)
 assert.equal(h.cds.AIM,2)
 move(1,0,2,0)
 instant('AIM',false)
 move(6,0,5,0)
 move(1,1,2,1)
 instant('AIM')
 assert.equal(h.shot,180)
})
test('Cold Snap reaches four cells and Tornado has a four-turn cooldown',()=>{
 const {board,cast}=duel('INV','LS')
 const inv=board[7][4]
 inv.invoked=['CS','TORNADO']
 board[2][4]=board[0][4];board[0][4]=null
 cast('CS',2,4,false)
 cast('TORNADO',6,4)
 assert.equal(inv.cds.TORNADO,4)
})
test('Ranked skips a completely stunned side without charging its clock or skipping a playable pawn',()=>{
 for(const pawn of [false,true]){
  const g=engine('R',{w:'WK',b:'LS'},'')
  const s=g.state,b=s.board,king=b[7][4],ls=b[0][4],p=b[1][0]
  b.forEach(row=>row.fill(null))
  b[4][4]=king;b[2][4]=ls
  if(pawn)b[1][0]=p
  g.play('w',{type:'ACTION',revision:0,payload:{type:'CAST',skill:'BLAST',r:2,c:4}})
  assert.equal(s.turn,pawn?'b':'w')
  assert.deepEqual(g.takeVoices().b,pawn?undefined:{side:'b',hero:'ui',event:'blocked'})
  assert.equal(s.time.b,1200000)
  assert.equal(ls.hp,590)
  assert.equal(ls.stunned,1)
  if(pawn)g.play('b',{type:'ACTION',revision:1,payload:{type:'MOVE',r1:1,c1:0,r2:2,c2:0}})
  else assert.match(s.log,/пропускают/)
  g.play('w',{type:'ACTION',revision:s.revision,payload:{type:'MOVE',r1:4,c1:4,r2:4,c2:5}})
  assert.equal(s.turn,'b')
  assert.equal(ls.stunned,0)
 }
})
test('A side with only an ability available still gets its turn',()=>{
 const {g,board,move,instant}=duel('WK','PUDGE')
 const king=board[7][4],pudge=board[0][4]
 board.forEach(row=>row.fill(null))
 board[7][4]=king;board[0][0]=pudge
 for(const [r,c] of [[0,1],[1,0],[1,1]])board[r][c]={type:'P',color:'b',hp:100,stunned:2}
 move(7,4,6,4)
 assert.equal(g.state.turn,'b')
 instant('ROT')
 assert.equal(pudge.rot,1)
 assert.equal(g.state.turn,'w')
})

test('Invoker accepts only four distinct known recipes',()=>{
 const four=['GW','METEOR','CS','FORGE']
 assert.ok(engine.validSpells(four))
 assert.equal(engine.validSpells([...four,'SS']),false)
 for(const bad of [undefined,null,'GW',four.slice(1),[...four.slice(1),'CS'],[...four.slice(1),'__proto__'],[...four,'SS','TORNADO']]){
   assert.equal(engine.validSpells(bad),false)
 }
})
test('Invoker starts with the first two picks, and can only invoke and cast selected spells',()=>{
 const w=['CS','TORNADO','FORGE','ALACRITY'],b=['GW','SS','ICEWALL','METEOR']
 const g=engine('R',{w:'INV',b:'AM'},'',{w})
 const other=engine('R',{w:'AM',b:'INV'},'',{b})
 const white=g.state.board[7][4],black=other.state.board[0][4]
 assert.deepEqual(white.invoked,w.slice(0,2))
 assert.deepEqual(black.invoked,b.slice(0,2))
 const play=(payload,ok=true)=>{
   const revision=g.state.revision
   g.play(g.state.turn,{type:'ACTION',revision,payload})
   assert.equal(g.state.revision,revision+Number(ok))
 }
 for(const orb of 'QWE')play({type:'ORB',orb})
 play({type:'INVOKE'},false)
 for(const orb of 'EEE')play({type:'ORB',orb})
 play({type:'INVOKE'},false)
 assert.deepEqual(white.invoked,w.slice(0,2))
 for(const orb of 'EEQ')play({type:'ORB',orb})
 play({type:'INVOKE'})
 assert.deepEqual(white.invoked,['FORGE','CS'])
 assert.deepEqual(white.spells,w)
 assert.deepEqual(black.spells,b)
 white.invoked=['GW','SS','ICEWALL']
 play({type:'INSTANT',skill:'GW'},false)
 play({type:'CAST',skill:'SS',r:6,c:4},false)
 play({type:'ICEWALL',direction:'up'},false)
 assert.equal(white.mana,350)
})
test('Blink is usable again on the third own turn',()=>{
 const {cast,move}=duel('AM','LS')
 cast('BLINK',5,4)
 for(let i=0;i<3;i++){
  move(1,i,2,i)
  cast('BLINK',7,4,i===2)
  if(i<2)move(6,i,5,i)
 }
})

test('Duplicate heroes are rejected by the engine in every match format',()=>{
 for(const format of ['R','A','T']){
   for(const hero of ['INV','AM','HW','PUDGE','LS','SF','WK']){
     assert.equal(engine(format,{w:hero,b:hero},'').state,undefined)
   }
   assert.equal(engine(format,{w:'WK',b:'SF'},'').state.turn,'w')
 }
})

test('Alacrity grants 20% without ending the turn',()=>{
 const spells=['ALACRITY','SS','GW','CS']
 const g=engine('A',{w:'INV',b:'AM'},'',{w:spells})
 const pawn=g.state.board[6][4], base=pawn.atk
 g.play('w',{type:'ACTION',revision:0,payload:{type:'CAST',skill:'ALACRITY',r:6,c:4}})
 assert.equal(pawn.atk,base+Math.round(base*.2))
 assert.equal(g.state.turn,'w')
 assert.equal(g.state.board[7][4].mana,250)
})

test('Mana Break has no cooldown, remains adjacent and ends each turn',()=>{
 const {board,cast,move,g}=duel('AM','WK')
 for(const r of [6,5]){board[r][4]=board[1][r];board[1][r]=null}
 cast('MANA_BREAK',5,4,false)
 cast('MANA_BREAK',6,4)
 assert.equal(g.state.turn,'b')
 move(1,0,2,0)
 cast('MANA_BREAK',5,4)
 assert.equal(board[5][4].atk,270)
})
test('Enemy Infest cannot attack and uses base attack for the exit even with Rage',()=>{
 for(const hp of [350,351,400]){
   const {board,g,cast,move,instant}=duel()
   const hero=board[7][4],queen=board[0][3]
   board[0][3]=null;board[5][4]=queen;queen.hp=hp
   board[4][4]=board[1][4];board[1][4]=null
   instant('RAGE')
   cast('INFEST',5,4)
   assert.equal(hero.mana,35)
   assert.equal(g.state.turn,'w')
   move(5,4,4,4,false)
   if(hp===350){
     instant('EXIT')
     assert.equal(board[5][4],hero)
   }else{
     instant('EXIT',false)
     cast('EXIT',3,4,false)
     cast('EXIT',6,4,false)
     cast('EXIT',5,6)
     assert.equal(board[5][6],hero)
     assert.equal(queen.color,'b')
     assert.equal(queen.hp,hp-50)
     assert.equal(queen.stunned,1)
     assert.equal(queen.guest,undefined)
     move(5,4,5,5,false)
     move(1,0,2,0);move(6,0,5,0)
     assert.equal(queen.stunned,0)
   }
   assert.equal(g.state.turn,'b')
   assert.equal(hero.hp,740)
 }
})
test('Enemy Infest delayed exit costs 247 HP and restores the surviving queen',()=>{
 const {board,cast,move}=duel()
 const hero=board[7][4],queen=board[0][3]
 board[0][3]=null;board[5][4]=queen
 cast('INFEST',5,4)
 move(5,4,5,5)
 move(1,0,2,0)
 move(6,1,5,1)
 assert.equal(hero.hp,493)
 assert.equal(board[5][5],queen)
 assert.equal(queen.hp,350)
 assert.equal(queen.color,'b')
 assert.ok(board.flat().includes(hero))
})

test('Counterspell charges after six own turns, stays ready, and still has a four-turn cooldown',()=>{
 for(const wait of [4,5,6,7]){
   const {board,move,instant,cast}=duel('AM','WK')
   const hero=board[7][4],king=board[0][4]
   instant('COUNTER')
   for(let i=0;i<wait;i++){
     move(6,i,5,i);move(1,i,2,i)
     if(i<3)instant('COUNTER',false)
   }
   assert.equal(hero.counterCharge,Math.min(wait,6))
   instant('COUNTER')
   assert.equal(hero.counterCharge,0)
   assert.equal(hero.cds.COUNTER,4)
   assert.equal(hero.stunGuard===true,wait>=6)
   board[0][4]=null;board[5][4]=king;board[6][4]=null
   move(6,7,5,7)
   cast('BLAST',7,4)
   assert.equal(hero.hp,750)
   assert.equal(king.hp,650)
   assert.equal(hero.stunned,wait>=6?0:1)
   assert.equal(hero.stunGuard,undefined)
   assert.equal(hero.ward,undefined)
 }
})
test('Charged shield prevents the Hook stun even after reflecting its damage',()=>{
 const {board,instant,move,cast}=duel('AM','PUDGE')
 const hero=board[7][4],pudge=board[0][4]
 board[0][4]=null;board[5][4]=pudge;board[6][4]=null
 hero.counterCharge=6
 instant('COUNTER')
 move(6,0,5,0)
 cast('HOOK',7,4)
 assert.equal(board[6][4],hero)
 assert.equal(hero.stunned,0)
 assert.equal(hero.hp,750)
 assert.equal(pudge.hp,820)
})
test('An unused Counterspell charges equally for both colors and stops Cold Snap',()=>{
 const {board,move,instant,cast}=duel('INV','AM')
 const hero=board[0][4],inv=board[7][4]
 for(let i=0;i<6;i++){
   move(6,i,5,i)
   assert.equal(hero.counterCharge||0,i)
   move(1,i,2,i)
 }
 inv.spells=['SS','GW','CS','TORNADO'];inv.invoked=['CS','SS']
 board[7][4]=null;board[4][4]=inv
 move(6,6,5,6)
 instant('COUNTER')
 move(1,6,2,6)
 cast('CS',0,4)
 assert.equal(hero.stunned,0)
 assert.equal(hero.stunGuard,undefined)
})
test('Recovery consumes the same charge but does not grant stun protection',()=>{
 const {board,instant}=duel('AM','SF')
 const hero=board[7][4]
 hero.hp=500;hero.lastHit=200;hero.counterCharge=6
 instant('RECOVER')
 assert.equal(hero.hp,600)
 assert.equal(hero.stunGuard,undefined)
 assert.equal(hero.counterCharge,0)
 instant('COUNTER',false)
})

test('Blast reaches clear diagonals only up to three cells',()=>{
 for(const [r,c,blocked,hit] of [[1,1,false,true],[6,2,false,true],[3,5,false,true],[7,7,false,true],[2,2,true,false],[0,0,false,false],[2,3,false,false]]){
  const g=engine('R',{w:'WK',b:'LS'},'',{},600)
  const b=g.state.board,king=b[7][4],ls=b[0][4],pawn=b[1][0]
  b.forEach(row=>row.fill(null))
  b[4][4]=king;b[r][c]=ls;b[0][7]=pawn
  if(blocked)b[3][3]=pawn
  g.play('w',{type:'ACTION',revision:0,payload:{type:'CAST',skill:'BLAST',r,c}})
  assert.equal(ls.hp,hit?590:740)
  assert.equal(g.state.time.b,600000)
 }
})

test('Charge stops before first contact on every ray and pushes once',()=>{
 for(let dr=-1;dr<=1;dr++)for(let dc=-1;dc<=1;dc++){
  if(!dr&&!dc)continue
  const {board:b,cast,g}=duel('SB','WK')
  const hero=b[7][4],target=b[0][4],pawn=b[1][0]
  b.forEach(row=>row.fill(null))
  b[3][3]=hero;b[3+2*dr][3+2*dc]=target;b[1][7]=pawn
  cast('CHARGE',3+dr,3+dc)
  assert.equal(b[3+dr][3+dc],hero)
  assert.equal(b[3+3*dr][3+3*dc],target)
  assert.equal(target.stunned,1)
  assert.equal(target.hp,650)
  assert.equal(hero.stunned,0)
  assert.equal(hero.mana,75)
  assert.equal(hero.cds.CHARGE,4)
  assert.equal(g.state.turn,'b')
 }
})
test('Charge stuns the blocker but only damages the first enemy',()=>{
 for(const color of ['b','w']){
   const {board:b,cast}=duel('SB','WK')
   const wk=b[0][4],blocker=b[1][0],side=b[1][1]
   b[0][4]=b[1][0]=b[1][1]=b[6][4]=null
   b[4][4]=wk;b[3][4]=blocker;b[4][3]=side
   blocker.color=color
   cast('CHARGE',4,4)
   assert.equal(b[5][4].heroKey,'SB')
   assert.equal(b[4][4],wk)
   assert.equal(b[3][4],blocker)
   assert.deepEqual([wk.hp,wk.stunned,blocker.hp,blocker.stunned],[650,1,100,color==='b'?1:2])
   assert.deepEqual([side.hp,side.stunned],[100,0])
 }
})
test('Charge into an ally does not affect surrounding pieces',()=>{
 const {board:b,cast,move}=duel('SB','WK')
 const ally=b[6][4],other=b[6][5],enemy=b[1][0]
 b[6][3]=enemy;b[1][0]=null
 cast('CHARGE',5,4,false)
 cast('CHARGE',6,4)
 assert.equal(b[5][4],ally)
 assert.equal(b[6][6].stunned,0)
 assert.equal(b[6][5],other)
 assert.equal(other.stunned,0)
 assert.equal(b[6][3],enemy)
 assert.equal(ally.hp,100)
 assert.equal(b[7][4].stunned,0)
 move(1,7,2,7)
 assert.equal(ally.stunned,0)
 move(5,4,4,4)
 assert.equal(enemy.stunned,0)
})
test('No charge through walls or on empty rays',()=>{
 const {board:b,cast,g}=duel('SB','WK')
 b[6][4]=null
 g.state.iceWalls=[{cells:[{r:4,c:4}],turns:3}]
 cast('CHARGE',6,4,false)
 g.state.iceWalls=[]
 b[1][4]=null;b[0][4]=null
 cast('CHARGE',6,4,false)
 assert.equal(b[7][4].mana,200)
})
test('Bash only targets a visible adjacent enemy and respects walls, occupancy and stun immunity',()=>{
 for(const obstacle of ['wall','piece','guard','none','second']){
  const {board:b,cast,g}=duel('SB','AM')
  const am=b[0][4],hero=b[7][4]
  cast('BASH',6,3,false)
  cast('BASH',0,4,false)
  b[6][3]=am;b[0][4]=null
  am.invis=1
  cast('BASH',6,3,false)
  am.invis=0
  if(obstacle==='wall')g.state.iceWalls=[{cells:[{r:5,c:2}],turns:3}]
  if(obstacle==='piece')b[5][2]=b[1].splice(0,1,null)[0]
  if(obstacle==='guard')am.stunGuard=true
  if(obstacle==='second')b[4][1]=b[1].splice(0,1,null)[0]
  const before=b[5][2]
  cast('BASH',6,3)
  const blocked=['wall','piece'].includes(obstacle)
  assert.equal(am.hp,670)
  assert.equal(b[5][2],blocked?before:obstacle==='second'?am:null)
  if(!blocked && obstacle!=='second')assert.equal(b[4][1],am)
  assert.equal(b[6][3],blocked?am:null)
  assert.equal(am.stunned,obstacle==='guard'?0:1)
  assert.equal(hero.mana,125)
  assert.equal(hero.cds.BASH,2)
 }
})
test('Bash at the edge stuns without removing a piece',()=>{
 const {board:b,cast}=duel('SB','WK')
 const enemy=b[1][0];b[1][0]=null;b[7][5]=enemy
 cast('BASH',7,5)
 assert.equal(b[7][5],enemy)
 assert.equal(enemy.stunned,1)
})

test('Telekinesis uses the Shadowraze pattern at both clicks and only stuns orthogonal neighbours',()=>{
 for(const [a,c] of [[3,4],[5,4],[4,3],[4,5],[3,3],[2,2],[4,6],[2,3],[1,4]]){
  const {g,board:b}=duel('RUB','SB')
  const rub=b[7][4],sb=b[0][4],pawn=b[1][0],ally=b[6][0],diag=b[1][1]
  b.forEach(row=>row.fill(null))
  b[4][4]=rub;b[6][6]=sb;b[3][5]=diag;b[1][7]=pawn;b[5][3]=ally
  const legal=a!==1 && !(a===2 && c===3)
  function lift(r,c,dropR,dropC){
    g.play('w',{type:'ACTION',revision:0,payload:{type:'CAST',skill:'TELE',r,c,dropR,dropC}})
  }
  lift(5,3,3,4);lift(6,6,5,3);lift(6,6,3,5);lift(6,6)
  g.state.iceWalls=[{cells:[{r:5,c:5}],turns:3}]
  lift(6,6,4,5)
  g.state.iceWalls=[]
  b[2][3]=pawn;b[1][7]=null
  lift(2,3,4,5)
  assert.equal(g.state.revision,0)
  b[2][3]=null;b[1][7]=pawn
  const side=b[4][c===3?5:3]={...pawn}
  lift(6,6,a,c)
  assert.equal(g.state.revision,Number(legal))
  if(!legal)continue
  assert.equal(b[a][c],sb)
  assert.deepEqual([sb.hp,sb.stunned],[450,Number(Math.abs(a-4)+Math.abs(c-4)===1)])
  assert.deepEqual([side.hp,side.stunned,diag.hp,diag.stunned,ally.hp,ally.stunned],[100,1,100,0,100,0])
  assert.deepEqual([rub.mana,rub.cds.TELE,g.state.turn],[240,3,'b'])
 }
})
test('Steal spends a turn, keeps the original, pays its full cost and replaces the slot',()=>{
 const {g,board:b,instant,cast,move}=duel('RUB','PUDGE')
 const hero=b[7][4],pudge=b[0][4]
 instant('STEAL',false)
 instant('ROT',false)
 move(6,0,5,0)
 instant('ROT')
 move(1,0,2,0)
 instant('STEAL')
 assert.deepEqual([hero.stolen,hero.mana,g.state.turn],['ROT',300,'b'])
 assert.equal(pudge.cds.ROT,2)
 move(1,1,2,1)
 instant('ROT')
 assert.equal(hero.mana,245)
 assert.equal(hero.rot,2)
 move(6,1,5,1)
 b[1][4]=null;b[2][4]=b[6][2];b[6][2]=null
 cast('HOOK',2,4)
 instant('STEAL')
 assert.equal(hero.stolen,'HOOK')
 move(1,2,2,2)
 instant('ROT',false)
 assert.equal(g.snapshot().state.lastCast,undefined)
})
test('Copied Charge uses 125 MP, stays equipped and respects its own cooldown',()=>{
 const {board:b,cast,instant,move}=duel('SB','RUB')
 cast('CHARGE',6,4)
 instant('STEAL')
 move(6,0,5,0)
 const rub=b[0][4]
 cast('CHARGE',1,4)
 assert.deepEqual([rub.mana,rub.stolen,rub.cds.CHARGE],[210,'CHARGE',4])
 move(6,1,5,1)
 cast('CHARGE',1,4,false)
})
test('Stolen Sharpshooter unlocks the shot, not free repeated shots',()=>{
 const {board:b,instant,move,cast}=duel('HW','RUB')
 instant('AIM')
 move(6,0,5,0)
 instant('STEAL')
 move(6,1,5,1)
 b[1][4]=null
 cast('SHOOT',6,4,false)
 instant('AIM')
 assert.equal(b[0][4].mana,210)
 cast('SHOOT',6,4)
 assert.equal(b[6][4],null)
 assert.equal(b[0][4].cds.AIM,2)
})
test('Spell Steal copies real Invoker casts without requiring Rubick to invoke',()=>{
 const {board:b,instant,move,cast}=duel('INV','RUB')
 cast('SS',4,4)
 instant('STEAL')
 move(6,0,5,0)
 cast('METEOR',1,4,false)
 cast('SS',4,5)
 assert.equal(b[0][4].mana,225)
 assert.equal(b[0][4].cds.SS,3)
})

test('Copied Blast costs 100 and cannot be used as another hero spell',()=>{
 const {board:b,instant,move,cast}=duel('WK','RUB')
 b[6][4]=b[1][0];b[1][0]=null
 cast('BLAST',6,4)
 instant('STEAL')
 move(6,1,5,1)
 b[1][4]=b[6][2];b[6][2]=null
 cast('RAZE',1,4,false)
 cast('BLAST',1,4)
 assert.equal(b[0][4].mana,235)
 assert.equal(b[0][4].cds.s1,3)
})
test('Stolen Infest permits exit and returns Rubick to the board',()=>{
 const {board:b,instant,move,cast}=duel('LS','RUB')
 cast('INFEST',6,4)
 move(6,0,5,0)
 instant('STEAL')
 instant('EXIT')
 cast('INFEST',1,4)
 assert.equal(b[1][4].guest.heroKey,'RUB')
 instant('EXIT')
 assert.equal(b[1][4].heroKey,'RUB')
 assert.equal(b[1][4].mana,235)
})

test('surviving target keeps its square and attack includes the return point',()=>{
 const {board,move,g}=duel('PUDGE','WK')
 const attacker=board[7][4],rook=board[0][0]
 board[6][4]=rook;board[0][0]=null
 move(7,4,6,4)
 const {animation}=g.snapshot()
 assert.equal(animation.skill,'ATTACK')
 assert.deepEqual(animation.from,{r:7,c:4})
 assert.deepEqual(animation.cells,[{r:6,c:4}])
 assert.equal(board[7][4],attacker)
 assert.equal(board[6][4],rook)
 assert.equal(rook.hp,60)
})

function overdrive(w,items,b='WK',other=[]){
 const g=engine('O',{w,b},null,{},null,{w:{items},b:{items:other}})
 const board=g.state.board,white=board[7][4],black=board[0][4]
 const play=(payload,legal=true)=>{
   const revision=g.state.revision
   g.play(g.state.turn,{type:'ACTION',revision,payload})
   assert.equal(g.state.revision,revision+Number(legal),JSON.stringify(payload))
 }
 const item=(item,r,c,legal)=>play({type:'ITEM',item,r,c},legal)
 const cast=(skill,r,c,legal)=>play({type:'CAST',skill,r,c},legal)
 const move=(r1,c1,r2,c2,legal)=>play({type:'MOVE',r1,c1,r2,c2},legal)
 return {g,board,white,black,play,item,cast,move}
}
test('Overdrive budget, slots, unique items and Invoker bonus spell',()=>{
 for(const items of [['SCEPTER','WAND'],['WAND','WAND'],['FAKE'],['TANGO','WAND','GHOST','FORCE'],['SHARD','SCEPTER']])
   assert.equal(engine.validOrder({items},'AM'),false)
 assert.ok(engine.validOrder({items:['SHARD','FORCE']},'AM'))
 const pool=['SS','GW','METEOR','TORNADO']
 for(const extra of ['SS','STEAL',null])assert.equal(engine.validOrder({items:['SHARD'],extra},'INV',pool),false)
 assert.ok(engine.validOrder({items:['SCEPTER'],extra:'CS'},'INV',pool))
})
test('Overdrive uses a persistent clock, item charges and one activation per turn',()=>{
 const {board,white,move,item,g}=overdrive('AM',['TANGO','WAND'])
 assert.equal(white.mana,295)
 assert.equal(g.state.time.w,1200000)
 g.state.time.w=500000
 item('TANGO',6,4,false)
 white.hp-=90
 item('MAIL',0,0,false)
 item('TANGO',6,4)
 assert.equal(board[6][4].hp,20)
 assert.equal(white.hp,white.maxHp-10)
 assert.equal(white.mana,245)
 assert.equal(white.charges.TANGO,2)
 item('WAND',0,0,false)
 move(6,0,5,0);move(1,0,2,0)
 assert.equal(white.cds.TANGO,3)
 assert.equal(white.mana,275)
 assert.ok(g.state.time.w<=500000)
 item('TANGO',6,4,false)
 item('WAND')
 assert.equal(white.hp,white.maxHp)
 assert.equal(white.mana,295)
 g.state.time.w=0
 g.tick()
 assert.equal(g.state.winner,'b')
})
test('Force Staff accepts clear orthogonal pushes and never ends the turn',()=>{
 const {board,g,white,item}=overdrive('AM',['FORCE'])
 const pawn=board[1][4]
 board[1][4]=null;board[6][3]=pawn
 item('FORCE',6,3,false)
 board[6][3]=null;board[5][4]=pawn
 item('FORCE',5,4,false)
 board[6][4]=null
 white.stunned=1
 item('FORCE',5,4,false)
 white.stunned=0
 item('FORCE',5,4)
 assert.equal(board[4][4],pawn)
 assert.equal(g.state.turn,'w')
 assert.equal(white.cds.FORCE,5)
 assert.equal(white.mana,195)
})
test('Orchid permits items and moves but blocks spells for one turn',()=>{
 const {board,black,move,item,cast}=overdrive('AM',['ORCHID'],'WK',['WAND'])
 board[0][4]=null;board[5][4]=black;board[6][4]=null
 item('ORCHID',5,4);move(6,0,5,0)
 cast('BLAST',7,4,false)
 item('WAND');move(1,0,2,0)
 assert.ok(!black.silenced)
})
test('Ghost Scepter blocks attacks and amplifies magic until next turn',()=>{
 const {board,white,black,item,move,cast}=overdrive('AM',['GHOST'])
 board[0][4]=null;board[6][4]=black
 item('GHOST');move(6,0,5,0)
 move(6,4,7,4,false)
 cast('BLAST',7,4)
 assert.equal(white.hp,white.maxHp-188)
 assert.ok(!white.ghost)
})
test('Blade Mail reflects damage once and cannot resurrect a dead attacker',()=>{
 const {board,white,black,item,move}=overdrive('AM',['MAIL'])
 board[0][4]=null;board[6][4]=black
 white.hp=100;black.hp=50
 item('MAIL');move(6,0,5,0)
 move(6,4,7,4)
 assert.equal(board[6][4],null)
 assert.equal(board[7][4],null)
 assert.ok(!board.flat().includes(black))
})
test('Overdrive Scepter includes Shard and upgrades Wraith King lives',()=>{
 const {board,white,black,cast}=overdrive('SF',['SCEPTER'],'WK',['SCEPTER'])
 board[0][4]=null;board[6][4]=black
 black.turnCount=3;black.hp=300
 cast('RAZE',6,4)
 assert.equal(black.hp,400)
 cast('BLAST',7,4)
 assert.equal(white.hp,white.maxHp-225)
})
test('Overdrive Invoker pays the discounted cost even at the exact mana threshold',()=>{
 const {white,cast}=overdrive('INV',['SCEPTER'])
 white.mana=88
 cast('SS',4,4)
 assert.equal(white.mana,0)
})
test('Overdrive Rubick stores two spells and stuns diagonal neighbours',()=>{
 const {board,white,black,cast,g,play}=overdrive('RUB',['SCEPTER'])
 board[0][4]=null;board[6][4]=black
 white.stolen='HOOK'
 g.state.lastCast={b:'BLAST'}
 play({type:'INSTANT',skill:'STEAL'})
 assert.equal(white.previousSpell,'HOOK')
 assert.equal(white.stolen,'BLAST')
 board[6][3]=null
 g.state.turn='w'
 play({type:'CAST',skill:'TELE',r:6,c:4,dropR:6,dropC:3})
 assert.equal(black.stunned,1)
})
test('Overdrive Anti-Mage heals on finish and Blink has a shorter cooldown',()=>{
 const {board,cast,white,move}=overdrive('AM',['SCEPTER'])
 white.hp=500
 board[6][4]=board[1][4];board[1][4]=null
 cast('MANA_BREAK',6,4)
 assert.equal(white.hp,535)
 move(1,0,2,0)
 cast('BLINK',4,4)
 assert.equal(white.cds.BLINK,2)
})
test('Overdrive Pudge hooks at four cells and only heals for damage dealt',()=>{
 const {board,cast,white,black,move}=overdrive('PUDGE',['SCEPTER'])
 white.hp=500
 board[6][4]=null;board[3][4]=black;board[0][4]=null
 cast('HOOK',3,4)
 assert.equal(board[6][4],black)
 move(1,0,2,0)
 black.hp=100
 cast('DISMEMBER',6,4)
 assert.equal(white.hp,550)
})
test('Overdrive Lifestealer damages adjacent enemies on exit',()=>{
 const {board,cast,black,play}=overdrive('LS',['SCEPTER'])
 board[5][4]=black;board[0][4]=null
 play({type:'INSTANT',skill:'RAGE'})
 cast('INFEST',6,4)
 play({type:'INSTANT',skill:'EXIT'})
 assert.equal(black.hp,black.maxHp-100)
})
test('Overdrive Spirit Breaker deals extra collision damage',()=>{
 const {board,cast,black}=overdrive('SB',['SCEPTER'])
 board[6][4]=black;board[0][4]=null
 board[5][4]=board[1][4];board[1][4]=null
 cast('CHARGE',6,4)
 assert.equal(black.hp,black.maxHp-250)
})
test('Overdrive Hoodwink pierces the first enemy for half damage',()=>{
 const {board,cast,black,play}=overdrive('HW',['SCEPTER'])
 board[6][4]=board[1][4];board[1][4]=null
 board[5][4]=black;board[0][4]=null
 play({type:'INSTANT',skill:'AIM'})
 cast('SHOOT',6,4)
 assert.equal(black.hp,black.maxHp-127)
})
