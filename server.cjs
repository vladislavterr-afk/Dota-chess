'use strict'
const {createServer}=require('node:http')
const {randomBytes,randomInt,createHash,createHmac,timingSafeEqual,randomUUID}=require('node:crypto')
const {WebSocketServer}=require('ws')
const engine=require('./engine.cjs')
const fs=require('node:fs')
const queryText=`CREATE TABLE IF NOT EXISTS players(
 id text PRIMARY KEY, name text NOT NULL, mmr int NOT NULL DEFAULT 1000);
 CREATE TABLE IF NOT EXISTS games(
 id uuid PRIMARY KEY, w text REFERENCES players,b text REFERENCES players,
 winner text NOT NULL, mode text NOT NULL,rated boolean NOT NULL, played timestamptz DEFAULT now());
 CREATE TABLE IF NOT EXISTS contacts(owner text REFERENCES players,friend text REFERENCES players,PRIMARY KEY(owner,friend));
 CREATE INDEX IF NOT EXISTS whites ON games(w,played DESC);
 CREATE INDEX IF NOT EXISTS blacks ON games(b,played DESC);`
function identify(m,token){
 if(!m.init||!token){
   if(typeof m.key!=='string'||!/^([a-f0-9]{64})$/.test(m.key))throw Error()
   const id=createHash('sha256').update(m.key).digest('hex')
   return {id,name:'Гость '+id.slice(0,6),verified:false}
 }
 if(!token||typeof m.init!=='string')throw Error()
 const p=new URLSearchParams(m.init), hash=p.get('hash')
 p.delete('hash')
 if(new Set(p.keys()).size!==p.size||!hash||!/^[a-f0-9]{64}$/.test(hash))throw Error()
 const key=createHmac('sha256','WebAppData').update(token).digest()
 const check=[...p].map(([k,v])=>k+'='+v).sort().join('\n')
 const mac=createHmac('sha256',key).update(check).digest()
 const age=Date.now()/1000-Number(p.get('auth_date'))
 if(!timingSafeEqual(mac,Buffer.from(hash,'hex'))||!(age>=-30&&age<86400))throw Error()
 const user=JSON.parse(p.get('user'))
 if(!Number.isSafeInteger(user.id))throw Error()
 return {id:'tg'+user.id,name:String(user.first_name||'Игрок').slice(0,32),verified:true}
}
async function start(db,origin,token){
 for(const q of queryText.split(';'))if(q.trim())await db.query(q)
 const server=createServer((req,res)=>{
   res.setHeader('Referrer-Policy','no-referrer')
   if(req.url==='/health')return db.query('SELECT 1').then(()=>res.end('ok')).catch(()=>{res.writeHead(503);res.end()})
   let path
   try{path=decodeURIComponent(req.url.split('?')[0])}catch{}
   if(path==='/'||path==='/index.html')path='/index.html'
   else if(!/^\/(assets\/)?[\w ()-]+\.(png|gif)$/.test(path)){res.writeHead(404);return res.end()}
   fs.readFile('.'+path,(err,data)=>{
     if(err){res.writeHead(404);return res.end()}
     res.setHeader('Content-Type',path.endsWith('.html')?'text/html; charset=utf-8':path.endsWith('.gif')?'image/gif':'image/png')
     res.end(data)
   })
 })
 const sockets=new WebSocketServer({server,path:'/ws',maxPayload:8192,
   verifyClient:info=>info.origin===origin||info.origin==='https://vladislavterr-afk.github.io'})
 const online=new Map(), rooms=new Map(), active=new Map(), queue=new Set()
 const send=(ws,obj)=>{
   if(ws?.readyState!==1)return
   if(ws.bufferedAmount>131072)return ws.terminate()
   ws.send(JSON.stringify(obj))
 }
 const error=(ws,text)=>send(ws,{type:'ERROR',text})
 async function profile(ws){
   const {id,verified}=ws.user
   const {rows:[player]}=await db.query('SELECT name,mmr FROM players WHERE id=$1',[id])
   ws.rating=player.mmr
   const history=(await db.query(`SELECT games.id,mode,rated,winner=$1 AS won,played,p.name FROM games
     JOIN players p ON p.id=CASE WHEN w=$1 THEN b ELSE w END
     WHERE w=$1 OR b=$1 ORDER BY played DESC LIMIT 15`,[id])).rows
   const top=(await db.query("SELECT name,mmr FROM players WHERE id LIKE 'tg%' AND EXISTS(SELECT 1 FROM games WHERE rated AND (w=players.id OR b=players.id)) ORDER BY mmr DESC LIMIT 10")).rows
   const friends=(await db.query('SELECT p.name,md5(owner || friend) AS ref FROM contacts JOIN players p ON p.id=friend WHERE owner=$1 ORDER BY p.name',[id])).rows
   send(ws,{type:'PROFILE',player,verified,history,top,friends})
 }
 function detach(r){
   rooms.delete(r.code)
   for(const id of [r.w,r.b])if(id)active.delete(id)
 }
 function cancel(r){
   detach(r)
   for(const id of [r.w,r.b])send(online.get(id),{type:'CANCEL'})
 }
 async function save(r){
   if(r.saving)return
   r.saving=true
   const winner=r[r.game.state.winner]
   try{
     await db.query(`WITH result AS (
       INSERT INTO games(id,w,b,winner,mode,rated) VALUES($1,$2,$3,$4,$5,$6)
       ON CONFLICT DO NOTHING RETURNING *)
       UPDATE players SET mmr=mmr+CASE WHEN players.id=result.winner THEN 25 ELSE -25 END
       FROM result WHERE result.rated AND players.id IN(result.w,result.b)`,
       [r.id,r.w,r.b,winner,r.format,r.rated])
     detach(r)
     for(const id of [r.w,r.b])if(online.has(id))profile(online.get(id)).catch(()=>{})
   }catch{console.error('Result write failed, retrying');setTimeout(()=>save(r),5000)}
   finally{r.saving=false}
 }
 function sync(r,only){
   const view=r.game?.snapshot()
   for(const side of ['w','b']){
     if(only && only!==side)continue
     const ws=online.get(r[side])
     if(!ws)continue
     const picks=r.game?r.picks:{[side]:r.picks[side]}
     let visible=view
     if(view){
       const board=view.state.board.map(row=>row.map(p=>{
         if(!p || p.color===side)return p
         if(p.invis>0)return null
         if(p.heroKey!=='AM')return p
         const {ward,counterUsed,lastHit,...publicHero}=p
         if(ward)publicHero.mana+=ward
         return publicHero
       }))
       const hidden=board.some((row,i)=>row.some((p,j)=>!p&&view.state.board[i][j]))
       const revision=view.state.revision-(r.privateActions?.[side]||0)
       visible={...view,state:{...view.state,board,revision,hidden},animation:hidden?null:view.animation}
     }
     send(ws,{type:'ROOM',code:r.code,side,paired:!!r.b,format:r.format,rated:r.rated,ban:r.ban,picks,...visible})
   }
   if(r.game?.state.winner)save(r)
 }
 function create(w,format,b=null){
   let code
   do{code=randomBytes(4).toString('hex').toUpperCase()}while(rooms.has(code))
   const r={w,b,format,code,id:randomUUID(),rated:!!b,ban:null,picks:{},deadline:Date.now()+(b?90000:600000)}
   rooms.set(code,r);active.set(w,r)
   if(b)active.set(b,r)
   sync(r)
 }
 async function handle(ws,m){
   const {id,verified}=ws.user
   const r=active.get(id)
   if(['ADD','REMOVE','INVITE'].includes(m.type)){
     if(Date.now()<ws.contactLimit)return
     ws.contactLimit=Date.now()+1000
     if(m.type==='ADD'&&typeof m.ref==='string'&&/^[0-9a-f-]{36}$/.test(m.ref)){
       await db.query(`INSERT INTO contacts SELECT $1,CASE WHEN w=$1 THEN b ELSE w END FROM games
        WHERE id::text=$2 AND $1 IN(w,b) AND (SELECT count(*) FROM contacts WHERE owner=$1)<50 ON CONFLICT DO NOTHING`,[id,m.ref])
     }else if(m.type==='REMOVE'){
       await db.query('DELETE FROM contacts WHERE owner=$1 AND md5(owner || friend)=$2',[id,m.ref])
     }else if(m.type==='INVITE'&&r&&!r.b){
       const {rows:[contact]}=await db.query('SELECT friend FROM contacts WHERE owner=$1 AND md5(owner || friend)=$2',[id,m.ref])
       if(!contact||!online.has(contact.friend)||active.has(contact.friend)||queue.has(contact.friend))return error(ws,'Друг занят или не в сети')
       send(online.get(contact.friend),{type:'INVITE',name:ws.user.name,code:r.code})
       return error(ws,'Приглашение отправлено')
     }
     return profile(ws)
   }
   if(!r){
     if(m.type==='LEAVE'){queue.delete(id);return send(ws,{type:'CANCEL'})}
     if(queue.has(id))return
     if(m.type==='CREATE'&&['T','A','R'].includes(m.format))return create(id,m.format)
     if(m.type==='JOIN'){
       const room=rooms.get(m.code)
       if(!room||room.b||room.w===id)return error(ws,'Комната занята или код неверный')
       room.b=id;active.set(id,room);room.deadline=Date.now()+90000
       return sync(room)
     }
     if(m.type==='QUEUE'){
       if(!verified)return error(ws,'Для рейтинга открой игру через Telegram')
       const other=[...queue].filter(k=>online.has(k)).sort((a,b)=>
         Math.abs(online.get(a).rating-ws.rating)-Math.abs(online.get(b).rating-ws.rating))[0]
       if(!other){queue.add(id);return send(ws,{type:'WAIT'})}
       queue.delete(other)
       return randomInt(2)?create(id,'R',other):create(other,'R',id)
     }
     return
   }
   const side=r.w===id?'w':'b'
   if(!r.game){
     if(m.type==='LEAVE')return cancel(r)
     const valid=k=>['SF','WK','INV','LS','PUDGE','AM','HW'].includes(k)
     if(r.format==='R'&&r.ban===null){
       if(side==='b'&&m.type==='BAN'&&(m.key===''||valid(m.key)))r.ban=m.key
     }else if(m.type==='PICK'&&valid(m.hero)&&m.hero!==r.ban&&(r.format!=='T'||['SF','WK'].includes(m.hero))){
       r.picks[side]=m.hero
       if(r.picks.w&&r.picks.b)r.game=engine(r.format,r.picks,r.ban)
     }
   }else{
     if(m.type==='FACE'){
       if(!Number.isInteger(m.id)||m.id<0||m.id>8||Date.now()<ws.nextFace)return
       ws.nextFace=Date.now()+3000
       return send(online.get(side==='w'?r.b:r.w),{type:'FACE',id:m.id})
     }
     if(!r.game.tick()){
       // Each player sees a revision sequence without the opponent's private casts.
       if(Number.isSafeInteger(m.revision))m.revision+=r.privateActions?.[side]||0
       const before=r.game.state.revision
       r.game.play(side,m)
       if(m.type==='ACTION' && m.payload?.type==='INSTANT' && m.payload.skill==='COUNTER'){
         if(r.game.state.revision!==before){
           r.privateActions??={w:0,b:0}
           r.privateActions[side==='w'?'b':'w']++
         }
         return sync(r,side)
       }
     }
   }
   sync(r)
 }
 sockets.on('connection',ws=>{
   let count=0,windowStart=Date.now(),auth=false
   ws.alive=true;ws.nextFace=0
   ws.on('pong',()=>ws.alive=true)
   ws.on('error',()=>ws.terminate())
   const timer=setTimeout(()=>{if(!ws.user)ws.terminate()},10000)
   ws.on('close',()=>{
     clearTimeout(timer)
     const id=ws.user?.id
     if(online.get(id)===ws){online.delete(id);queue.delete(id)}
   })
   ws.on('message',async raw=>{
     if(Date.now()-windowStart>1000){windowStart=Date.now();count=0}
     if(++count>15)return ws.close(1008)
     try{
       const m=JSON.parse(raw)
       if(!ws.user){
         if(auth||m.type!=='LOGIN')return ws.close(1008)
         auth=true
         const u=identify(m,token)
         const {rows:[row]}=await db.query('INSERT INTO players(id,name) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET name=excluded.name RETURNING mmr',[u.id,u.name])
         if(ws.readyState!==1)return
         ws.rating=row.mmr;ws.user=u
         online.get(u.id)?.close(4001)
         online.set(u.id,ws)
         await profile(ws)
         if(active.has(u.id))sync(active.get(u.id))
         return
       }
       if(online.get(ws.user.id)===ws)await handle(ws,m)
     }catch{ws.close(4003)}
   })
 })
 const heartbeat=setInterval(()=>{
   for(const ws of sockets.clients){
     if(!ws.alive)ws.terminate()
     else {ws.alive=false;ws.ping()}
   }
 },20000)
 const clock=setInterval(()=>{
   for(const r of rooms.values()){
     if(!r.game){if(Date.now()>r.deadline)cancel(r);continue}
     if(r.game.state.winner)continue
     const missing=[r.w,r.b].find(id=>!online.has(id))
     if(!missing)r.absent=null
     else if(r.absent!==missing){r.absent=missing;r.until=Date.now()+90000}
     else if(Date.now()>r.until&&!r.game.state.paused){
       r.game.play(missing===r.w?'w':'b',{type:'RESIGN'});sync(r);continue
     }
     if(r.game.tick())sync(r)
   }
 },200)
 server.on('close',()=>{clearInterval(clock);clearInterval(heartbeat)})
 return server
}
module.exports={start,identify}
if(require.main===module){
 const db=new (require('pg').Pool)()
 db.on('error',()=>console.error('Database connection lost'))
 start(db,process.env.ORIGIN,process.env.BOT_TOKEN).then(s=>s.listen(3000))
}
