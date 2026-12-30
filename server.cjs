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
 ALTER TABLE games ADD COLUMN IF NOT EXISTS balance text;
 ALTER TABLE games ADD COLUMN IF NOT EXISTS white_hero text;
 ALTER TABLE games ADD COLUMN IF NOT EXISTS black_hero text;
 ALTER TABLE games ADD COLUMN IF NOT EXISTS journal jsonb;
 CREATE INDEX IF NOT EXISTS games_patch ON games(balance,played DESC) WHERE balance IS NOT NULL;
 CREATE TABLE IF NOT EXISTS contacts(owner text REFERENCES players,friend text REFERENCES players,PRIMARY KEY(owner,friend));
 CREATE INDEX IF NOT EXISTS whites ON games(w,played DESC);
 CREATE INDEX IF NOT EXISTS blacks ON games(b,played DESC);
 CREATE TABLE IF NOT EXISTS promo_codes(code_hash text PRIMARY KEY,item text NOT NULL,uses_left int NOT NULL CHECK(uses_left>=0),reusable boolean NOT NULL DEFAULT false);
 ALTER TABLE promo_codes ADD COLUMN IF NOT EXISTS reusable boolean NOT NULL DEFAULT false;
 CREATE TABLE IF NOT EXISTS inventory(owner text REFERENCES players(id),item text NOT NULL,acquired timestamptz DEFAULT now(),PRIMARY KEY(owner,item));
 CREATE TABLE IF NOT EXISTS skin_choices(
   owner text REFERENCES players(id), hero text NOT NULL, item text,
   PRIMARY KEY(owner,hero), FOREIGN KEY(owner,item) REFERENCES inventory(owner,item));`
const skinHeroes={skin_sf_1:'SF',skin_sf_2:'SF',skin_invoker_herobrine:'INV'}
const reactionPins={
 9:'pin_pososisticker',10:'pin_stickeranime',11:'pin_no_no_no',12:'pin_laugh',
 13:'pin_blushing',14:'pin_yui',15:'pin_no_no_no_cry',
 16:'pin_742ypod',17:'pin_dislike',18:'pin_like',19:'pin_patrik_blya',20:'pin_qcoldovod',21:'pin_saturaet',22:'pin_spilysjary',23:'pin_viblyadok'
}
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
// Bump when the combat rules change. Old games have no reliable hero data.
// Newest first. Keep historical database keys stable when changing display names.
const patches=new Map([
 ['2.5',['2.5 · Wraith King, Spirit Breaker и Rubick','У Wraith King 800 HP и три воскрешения. Обновлены рывок и удар Spirit Breaker, а также область Telekinesis.']],
 ['2.4',['2.4 · Rubick и Spirit Breaker','Два новых героя. У Spirit Breaker 600 HP и 200 MP.']],
 ['WK-1',['2.3 · Wraith King','Wraith King больше не лечится при взятии фигуры.']],
 ['AM-2',['2.2 · Anti-Mage','Усиленный Counterspell защищает от оглушения. Два добивания Mana Break подряд восстанавливают здоровье.']],
 ['70e3c2f',['2.1 · Lifestealer и Anti-Mage','Изменён выход из вражеской фигуры при Infest. У Mana Break убрана перезарядка.']]
])
const BALANCE=patches.keys().next().value
function record(r,side,action){
 if(action.type==='ITEM')r.uses[side][action.item]=(r.uses[side][action.item]||0)+1
 if(r.moves.length>=2048){r.truncated=true;return}
 let row
 switch(action.type){
   case 'ITEM':
     row=[action.item]
     if(Number.isInteger(action.r)&&Number.isInteger(action.c))row.push(action.r,action.c)
     break
   case 'MOVE': row=['MOVE',action.r1,action.c1,action.r2,action.c2];break
   case 'CAST': row=[action.skill,action.r,action.c];break
   case 'INSTANT': row=[action.skill];break
   case 'ORB': row=['ORB',action.orb];break
   case 'ICEWALL': row=['ICEWALL',action.direction];break
   default: row=[action.type]
 }
 r.moves.push([side,...row])
}
function tickGame(r){
 const before=r.game.state.revision,side=r.game.state.turn,paused=r.game.state.paused
 const changed=r.game.tick()
 if(changed && !paused && before!==r.game.state.revision && !r.game.state.winner)record(r,side,{type:'TIMEOUT'})
 return changed
}
async function start(db,origin,token,statsIds=process.env.STATS_TELEGRAM_IDS||''){
 const owner=statsIds.trim()
 const canSee=user=>user.verified && /^[1-9][0-9]{0,15}$/.test(owner) && user.id==='tg'+owner
 for(const q of queryText.split(';'))if(q.trim())await db.query(q)
 const promoCodes=[
 ['5829ac0179566f9cc7ac969c7c0687f304cfb239ea52e1f95003d0fc6665ba05','pin_pososisticker'],
 ['db8ff71ee4f63c41c6cd9a0e2491ae86f0fadb6b9fffb575730a3cdfd890ad40','pin_pososisticker'],
 ['b236612c375a3b9c6bd1ddd6bbf88cedd2ea23c2546fd53f107d26379aa0e649','pin_stickeranime'],
 ['3e7a621a6c8f9d1c9d5118d83ca33cb1459c8df03bc4ab5e1573ba50a5434515','pin_stickeranime'],
 ['22575cb1200b1c9e5381376ee4a3e8d39d6c4491bc73c754e0fd8115370fcd37','skin_sf_1'],
 ['f2d2764ed344954b4437bb4d589b78be82527f2eb3957d576c82196e1b67035b','skin_sf_2']
 ]
 for(const [hash,item] of promoCodes)await db.query('INSERT INTO promo_codes(code_hash,item,uses_left) VALUES($1,$2,1) ON CONFLICT(code_hash) DO NOTHING',[hash,item])
 const reusableCodes=[
 ['c8f659f49e68feb1b1bdd67ec5ad01f0f0207ae0fcf316991a3792c13969f42c','pin_742ypod'],
 ['d58f3a16aae1dbe6fd4b22548904100be006681e4d3492f93da49dd8e9e94a93','pin_dislike'],
 ['a1e29c24d97f58aacb4a10aab0c0ec9569e8e3d1e367df6ab05a248d5c0424e0','pin_like'],
 ['efebd68ecf4ae4d65cbe498acc791ff218deb2ac40bf27ccf18361c20616d813','pin_patrik_blya'],
 ['0c99b8a8a2f97dc0062f74002bcead0bde73b4aac39e79c907c3186b8f402b98','pin_qcoldovod'],
 ['4ea524994350d26a2e5ea3ebfc3e66e91e61bc223b3c414a31d5ffccc2359ef3','pin_saturaet'],
 ['1aec4a9f264c5d2ff68c8d7ce81fd8744eb8919b2e01dc6141516f49883a3b88','pin_spilysjary'],
 ['eabfdbfed6650cc33039bc567558b8083139ebee2a1aa813b95d6e582e990b5b','pin_viblyadok'],
 ['9e07fd2fac29bd664fbb3e550128d0871fa26699e1720f1c21c27e81b7f83213','skin_invoker_herobrine'],
 ['038d820577c93db5a01f38caa67b89acff730999a61f87b8c720926782c5a0ed','pin_no_no_no'],
 ['54ad204305c026276d3d6907275cf2d8debd3ea1c0f09c0836b808258ec81e03','pin_laugh'],
 ['93e611a125188a2d1fa100e6def38ff89d1a94a3af1b9623be894cd0708ce2e5','pin_blushing'],
 ['7d54327817690d1cc4d6ce35f629b659a1b167a4fd8260d102f5c099742036b1','pin_yui'],
 ['300879e685c6125f652d60081030d4f7dc4d16906a880cfa7634c4af7040c32d','pin_no_no_no_cry']
 ]
 for(const [hash,item] of reusableCodes)await db.query('INSERT INTO promo_codes(code_hash,item,uses_left,reusable) VALUES($1,$2,1,true) ON CONFLICT(code_hash) DO NOTHING',[hash,item])
 const voicePaths=new Set(JSON.parse(fs.readFileSync('assets/voices.json','utf8')).map(name=>'/assets/voices/'+name))
 const server=createServer((req,res)=>{
   res.setHeader('Referrer-Policy','no-referrer')
   if(req.url==='/health')return db.query('SELECT 1').then(()=>res.end('ok')).catch(()=>{res.writeHead(503);res.end()})
   let path
   try{path=decodeURIComponent(req.url.split('?')[0])}catch{}
   if(path==='/'||path==='/index.html')path='/index.html'
   else if(path==='/assets/voices.json')res.setHeader('Content-Type','application/json')
   else if(voicePaths.has(path)){
     res.setHeader('Content-Type','audio/mpeg')
     res.setHeader('Cache-Control','public, max-age=3600')
   }
   else if(!/^\/(assets\/)?[\w ()-]+\.(png|gif|webp|webm|jpg)$/.test(path)){res.writeHead(404);return res.end()}
   if(path.endsWith('.webp')){
     res.setHeader('Content-Type','image/webp')
     res.setHeader('Cache-Control','public, max-age=86400')
   }
   fs.readFile('.'+path,(err,data)=>{
     if(err){res.writeHead(404);return res.end()}
     if(!res.hasHeader('Content-Type'))res.setHeader('Content-Type',path.endsWith('.html')?'text/html; charset=utf-8':path.endsWith('.gif')?'image/gif':path.endsWith('.webm')?'video/webm':path.endsWith('.jpg')?'image/jpeg':'image/png')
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
 let champion
 async function standings(){
   const top=(await db.query("SELECT id,name,mmr FROM players WHERE id LIKE 'tg%' AND EXISTS(SELECT 1 FROM games WHERE rated AND (w=players.id OR b=players.id)) ORDER BY mmr DESC,id LIMIT 10")).rows
   const next=top[0]?.id
   if(next!==champion){
     champion=next
     for(const [id,client] of online)send(client,{type:'CHAMPION',leader:id===champion})
   }
   return top.map(({name,mmr})=>({name,mmr}))
 }
 async function profile(ws){
   const {id,verified}=ws.user
   const {rows:[player]}=await db.query('SELECT name,mmr FROM players WHERE id=$1',[id])
   ws.rating=player.mmr
   const history=(await db.query(`SELECT games.id,md5($1 || p.id) AS opponent,mode,rated,winner=$1 AS won,played,p.name FROM games
     JOIN players p ON p.id=CASE WHEN w=$1 THEN b ELSE w END
     WHERE w=$1 OR b=$1 ORDER BY played DESC LIMIT 15`,[id])).rows
   const top=await standings()
   const inventory=(await db.query('SELECT item FROM inventory WHERE owner=$1 ORDER BY item',[id])).rows.map(x=>x.item)
   const choices=(await db.query('SELECT hero,item FROM skin_choices WHERE owner=$1',[id])).rows
   const equipped=Object.fromEntries(choices.map(({hero,item})=>[hero,item]))
   // A missing choice preserves the old automatic skin. An explicit NULL means default.
   for(const item of inventory){
     const hero=skinHeroes[item]
     if(hero && !Object.hasOwn(equipped,hero))equipped[hero]=item
   }
   ws.equipped=equipped
   const friends=(await db.query('SELECT p.name,md5(owner || friend) AS ref FROM contacts JOIN players p ON p.id=friend WHERE owner=$1 ORDER BY p.name',[id])).rows
   send(ws,{type:'PROFILE',stats:canSee(ws.user),telegramId:verified?id.slice(2):undefined,player,leader:id===champion,verified,history,top,friends,inventory,equipped})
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
   const winner=r[r.game.state.winner]
   try{
     await db.query(`WITH result AS (
       INSERT INTO games(id,w,b,winner,mode,rated,balance,white_hero,black_hero,journal)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)
       ON CONFLICT DO NOTHING RETURNING *)
       UPDATE players SET mmr=mmr+CASE WHEN players.id=result.winner THEN 25 ELSE -25 END
       FROM result WHERE result.rated AND players.id IN(result.w,result.b)`,
       [r.id,r.w,r.b,winner,r.format,r.rated,BALANCE,r.picks.w,r.picks.b,
         JSON.stringify({moves:r.moves,truncated:r.truncated,reason:r.disconnected?'disconnect':r.game.state.reason||'combat',ban:r.ban,spells:r.loadouts,...(r.orders&&{
           items:{w:r.orders.w.items,b:r.orders.b.items},uses:r.uses,
           seconds:Math.round((Date.now()-r.started)/1000)
         })})])
     if(r.rated)await standings()
     detach(r)
     for(const id of [r.w,r.b])if(online.has(id))profile(online.get(id)).catch(()=>{})
   }catch{console.error('Result write failed, retrying');setTimeout(()=>{r.saving=save(r)},5000)}
 }
 function visibleRevision(r,side){
   return r.game.state.revision-(r.privateActions?.[side]||0)
 }
 function sync(r,only){
   const view=r.game?.snapshot()
   const cues=r.game?.takeVoices()
   for(const side of ['w','b']){
     if(only && only!==side)continue
     const ws=online.get(r[side])
     if(!ws)continue
     const picks=r.picks
     let visible=view
     if(view){
       const board=view.state.board.map(row=>row.map(p=>{
         if(!p)return p
         if(p.color!==side && p.invis>0)return null
         if(p.type==='H' && r.frames[p.color] && r[p.color]===champion)p={...p,champion:true}
         if(p.type==='H' && r.skins[p.color])p={...p,skin:r.skins[p.color]}
         if(p.color===side)return p
         if(p.heroKey==='INV'){
           const {spells,mana,...publicHero}=p
           return publicHero
         }
         if(p.heroKey==='HW'){
           const {shot,mana,...publicHero}=p
           return publicHero
         }
         if(p.heroKey!=='AM' && p.heroKey!=='RUB')return p
         const {shot,ward,counterUsed,counterCharge,stunGuard,lastHit,mana,cds,...publicHero}=p
         const {COUNTER,RECOVER,...publicCooldowns}=cds
         return {...publicHero,cds:publicCooldowns}
       }))
       const hidden=board.some((row,i)=>row.some((p,j)=>!p&&view.state.board[i][j]))
       const revision=visibleRevision(r,side)
       const canSteal=picks[side]==='RUB' && r.game.state.turn===side && !!r.game.state.lastCast?.[side==='w'?'b':'w']
       visible={...view,state:{...view.state,board,revision,hidden,canSteal},animation:hidden || (view.state.turn!==side && ['AIM','COUNTER'].includes(view.animation?.skill))?null:view.animation}
     }
     // Keep cues out of the shared snapshot, including private casts and invisible moves.
     const shop=r.orders&&!r.game?{remaining:Math.max(0,r.deadline-Date.now()),order:r.orders[side],
       ready:r.ready[side],spells:r.loadouts[side]}:undefined
     send(ws,{type:'ROOM',shop,code:r.code,side,seconds:r.seconds,paired:!!r.b,format:r.format,rated:r.rated,ban:r.ban,picks,...visible,
       voice:voicePaths.size ? cues?.[side] : undefined})
   }
   if(r.game?.state.winner&&!r.saving)r.saving=save(r)
 }
 function startOverdrive(r){
   for(const side of ['w','b']){
     const extra=r.orders[side].extra
     if(extra)r.loadouts[side]=[...r.loadouts[side],extra]
   }
   r.started=Date.now()
   r.uses={w:{},b:{}}
   r.game=engine(r.format,r.picks,r.ban,r.loadouts,r.seconds,r.orders)
 }
 function create(w,format,b=null,seconds=null){
   if(seconds!==null && (!Number.isInteger(seconds) || (format==='R'||format==='O'
     ? seconds<60 || seconds>3600 || seconds%60!==0
     : seconds<5 || seconds>300)))return error(online.get(w),'Недопустимое время комнаты')
   let code
   do{code=randomBytes(4).toString('hex').toUpperCase()}while(rooms.has(code))
   const r={moves:[],w,b,seconds,format,code,id:randomUUID(),rated:!!b,ban:null,picks:{},loadouts:{},skins:{},frames:{},deadline:Date.now()+(b?90000:600000)}
   rooms.set(code,r);active.set(w,r)
   if(b)active.set(b,r)
   sync(r)
 }
 // Only return anonymous completed games. No polling or writes during play.
 async function report(ws,m){
   if(!canSee(ws.user))return error(ws,'Нет доступа к статистике.')
   if(ws.reporting)return send(ws,{type:'STATS',busy:true})
   ws.reporting=true
   try{
     if(m.game){
       if(typeof m.game!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(m.game))return error(ws,'Неверная партия.')
       const {rows}=await db.query('SELECT journal FROM games WHERE id=$1 AND balance IS NOT NULL',[m.game])
       return send(ws,{type:'STATS',game:m.game,journal:rows[0]?.journal})
     }
     const mode=['R','A','T','O','rated','friends'].includes(m.mode)?m.mode:null
     const page=Number.isSafeInteger(m.page)&&m.page>=0&&m.page<1000000?m.page:0
     const available=new Set((await db.query('SELECT DISTINCT balance FROM games WHERE balance IS NOT NULL ORDER BY balance')).rows.map(x=>x.balance))
     available.add(BALANCE)
     const versions=[...patches.keys()].filter(key=>available.has(key))
     const archive=[...available].filter(key=>!patches.has(key))
     versions.push(...archive)
     const labels=Object.fromEntries(versions.map(key=>[key,patches.get(key)?.[0] || 'Архив №'+(archive.indexOf(key)+1)]))
     versions.unshift('all')
     labels.all='За всё время'
     const version=versions.includes(m.version)?m.version:BALANCE
     const where="FROM games WHERE ($1='all' OR balance=$1) AND ($2::text IS NULL OR mode=$2 OR ($2='rated' AND rated) OR ($2='friends' AND NOT rated))"
     const summary=page?undefined:(await db.query(`SELECT white_hero AS white,black_hero AS black,
       count(*)::int AS total,count(*) FILTER (WHERE winner=w)::int AS wins
       ${where} GROUP BY white_hero,black_hero`,[version,mode])).rows
     const list=(await db.query(`SELECT id,played,mode,rated,white_hero AS white,black_hero AS black,winner=w AS won
       ${where} ORDER BY played DESC,id LIMIT 16 OFFSET $3`,[version,mode,page*15])).rows
     // Aggregate anonymous builds on the server, without returning complete journals.
     const builds=!page&&mode==='O'?(await db.query(`WITH parties AS (
       SELECT journal, winner=w AS won, white_hero, black_hero ${where}
     ), sides AS (
       SELECT CASE WHEN side='w' THEN white_hero ELSE black_hero END AS hero,
         (side='w')=won AS victory, journal->'items'->side AS items,
         journal->'uses'->side AS uses, (journal->>'seconds')::int AS seconds
       FROM parties CROSS JOIN (VALUES ('w'),('b')) AS colors(side)
       WHERE journal->'items' IS NOT NULL
     )
     SELECT hero,items,count(*)::int AS games,count(*) FILTER(WHERE victory)::int AS wins,
       sum(seconds)::int AS duration,
       sum(coalesce((uses->>'TANGO')::int,0))::int AS "TANGO",
       sum(coalesce((uses->>'WAND')::int,0))::int AS "WAND",
       sum(coalesce((uses->>'FORCE')::int,0))::int AS "FORCE",
       sum(coalesce((uses->>'MAIL')::int,0))::int AS "MAIL",
       sum(coalesce((uses->>'GHOST')::int,0))::int AS "GHOST",
       sum(coalesce((uses->>'ORCHID')::int,0))::int AS "ORCHID"
     FROM sides GROUP BY hero,items`,[version,mode])).rows:undefined
     send(ws,{type:'STATS',builds,versions,labels,version,description:version==='all'?'Все завершённые онлайн-матчи за все версии игры.':patches.get(version)?.[1]||'',summary,page,more:list.length>15,list:list.slice(0,15)})
   }catch{send(ws,{type:'STATS',failed:true})}
   finally{ws.reporting=false}
 }
 async function handle(ws,m){
   const {id,verified}=ws.user
   if(m.type==='STATS')return report(ws,m)
   if(m.type==='PING'){
     // Check only this socket's view. Private casts must not trigger an opponent update.
     const r=active.get(id)
     if(m.code && !r)return send(ws,{type:'PONG',ended:m.code})
     if(m.code && r?.game){
       const side=r.w===id?'w':'b'
       const state=r.game.state
       if(m.force || m.code!==r.code || m.side!==side || m.turn!==state.turn ||
          m.revision!==visibleRevision(r,side) || m.paused!==state.paused || state.winner){
         return sync(r,side)
       }
     }
     return send(ws,{type:'PONG'})
   }
   // A new room request can arrive while the last result is still being committed.
   const previous=active.get(id)
   if(previous?.saving && ['CREATE','JOIN','QUEUE'].includes(m.type)){
     await previous.saving
     if(online.get(id)!==ws)return
     if(active.has(id))return error(ws,'Результат ещё сохраняется. Попробуй снова.')
   }
   if(m.type==='EQUIP_SKIN'){
     const reject=text=>send(ws,{type:'EQUIP_SKIN',ok:false,text})
     if(typeof m.item!=='string'||!Object.hasOwn(skinHeroes,m.item)||typeof m.equip!=='boolean')
       return reject('Выбери скин из инвентаря.')
     const hero=skinHeroes[m.item]
     if(!ws.equipped || ws.savingSkin)return reject('Дождись обновления инвентаря.')
     if(!m.equip && ws.equipped[hero]!==m.item)return reject('Этот скин уже снят.')
     ws.savingSkin=true
     try{
       const {rows}=await db.query(`INSERT INTO skin_choices(owner,hero,item)
         SELECT owner,$2,CASE WHEN $4::boolean THEN item END FROM inventory
         WHERE owner=$1 AND item=$3
         ON CONFLICT(owner,hero) DO UPDATE SET item=excluded.item RETURNING item`,
         [id,hero,m.item,m.equip])
       if(!rows.length)return reject('Этого скина нет в инвентаре.')
       ws.equipped[hero]=rows[0].item
       return send(ws,{type:'EQUIP_SKIN',ok:true,hero,item:rows[0].item})
     }catch{
       return reject('Не удалось сохранить скин. Попробуй ещё раз.')
     }finally{ws.savingSkin=false}
   }
   if(m.type==='REDEEM'){
     if(!verified)return send(ws,{type:'REDEEM',ok:false,text:'Коды доступны только в Telegram.'})
     const code=typeof m.code==='string'?m.code.trim().toUpperCase():''
     if(!/^[A-F0-9]{12}$/.test(code))return send(ws,{type:'REDEEM',ok:false,text:'Проверь формат кода.'})
     const hash=createHash('sha256').update(code).digest('hex')
     const result=await db.query(`WITH candidate AS (
       SELECT item,reusable FROM promo_codes WHERE code_hash=$1 AND (reusable OR uses_left>0)),
       used AS (
         UPDATE promo_codes p SET uses_left=p.uses_left-1 FROM candidate c
         WHERE p.code_hash=$1 AND NOT c.reusable AND p.uses_left>0
         AND NOT EXISTS(SELECT 1 FROM inventory WHERE owner=$2 AND item=p.item)
         RETURNING p.item),
       award AS (
         SELECT item FROM candidate WHERE reusable
         AND NOT EXISTS(SELECT 1 FROM inventory WHERE owner=$2 AND item=candidate.item)
         UNION ALL SELECT item FROM used)
       INSERT INTO inventory(owner,item) SELECT $2,item FROM award
       ON CONFLICT(owner,item) DO NOTHING RETURNING item`,[hash,id])
     if(!result.rows.length){
       const already=await db.query('SELECT 1 FROM inventory WHERE owner=$1 AND item=(SELECT item FROM promo_codes WHERE code_hash=$2)',[id,hash])
       return send(ws,{type:'REDEEM',ok:false,text:already.rows.length?'Этот предмет уже в инвентаре.':'Код недействителен или уже использован.'})
     }
     await profile(ws)
     return send(ws,{type:'REDEEM',ok:true,item:result.rows[0].item,text:result.rows[0].item.startsWith('skin_')?'Скин добавлен в инвентарь!':'Пин добавлен в инвентарь!'})
   }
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
       send(online.get(contact.friend),{type:'INVITE',name:ws.user.name,code:r.code,format:r.format,seconds:r.seconds})
       return error(ws,'Приглашение отправлено')
     }
     return profile(ws)
   }
   if(!r){
     if(m.type==='LEAVE'){queue.delete(id);return send(ws,{type:'CANCEL'})}
     if(queue.has(id))return
     if(m.type==='CREATE'&&['T','A','R','O'].includes(m.format))return create(id,m.format,null,m.seconds)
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
     if(!r.b)return error(ws,'Дождись соперника.')
     if(r.orders){
       if(Date.now()>=r.deadline){startOverdrive(r);return sync(r)}
       if(m.type==='BUY'&&!r.ready[side]){
         if(!engine.validOrder(m,r.picks[side],r.loadouts[side]))return error(ws,'Недопустимый закуп.')
         r.orders[side]={items:m.items,extra:m.extra}
         if(m.ready!==true)return
         r.ready[side]=true
         if(r.ready.w&&r.ready.b){startOverdrive(r);return sync(r)}
       }
       return sync(r,side)
     }
     const valid=k=>['SF','WK','INV','LS','PUDGE','AM','HW','SB','RUB'].includes(k)
     if(r.format==='R'&&r.ban===null){
       if(side==='b'&&m.type==='BAN'&&(m.key===''||valid(m.key)))r.ban=m.key
     }else if(m.type==='PICK'&&valid(m.hero)&&m.hero!==r.ban&&(r.format!=='T'||engine.turboHeroes.includes(m.hero))){
       if(side!==(r.picks.b?'w':'b'))return error(ws,'Сейчас выбирает соперник.')
       if(m.hero===r.picks.b)return error(ws,'Этот герой уже занят чёрными.')
       if(m.hero==='INV'&&!engine.validSpells(m.spells))return error(ws,'Выбери ровно 4 разных заклинания Инвокера.')
       r.loadouts[side]=m.hero==='INV'?m.spells:undefined
       r.picks[side]=m.hero
       if(side==='b')r.deadline=Date.now()+90000
       r.frames[side]=m.frame===true
       r.skins[side]=ws.equipped?.[m.hero]||null
       if(r.picks.w&&r.picks.b){
         if(r.format==='O'){
           r.orders={w:{items:[]},b:{items:[]}}
           r.ready={w:false,b:false}
           r.deadline=Date.now()+engine.shopMs
         }else r.game=engine(r.format,r.picks,r.ban,r.loadouts,r.seconds)
       }
     }
   }else{
     if(m.type==='FACE'){
       if(!Number.isInteger(m.id)||m.id<0||(m.id>=9 && !reactionPins[m.id])||Date.now()<ws.nextFace)return
       ws.nextFace=Date.now()+3000
       const recipient=online.get(side==='w'?r.b:r.w)
       if(m.id<9)return send(recipient,{type:'FACE',id:m.id})
       const item=reactionPins[m.id]
       if(!item)return
       if(!(await db.query('SELECT 1 FROM inventory WHERE owner=$1 AND item=$2',[id,item])).rows.length)return
       return send(recipient,{type:'FACE',id:m.id,item})
     }
     if(!tickGame(r)){
       // Each player sees a revision sequence without the opponent's private casts.
       if(Number.isSafeInteger(m.revision))m.revision+=r.privateActions?.[side]||0
       const before=r.game.state.revision
       r.game.play(side,m)
       if(m.type==='ACTION' && r.game.state.revision!==before)record(r,side,m.payload)
       if(r.game.state.turn===side && !r.game.state.winner && m.type==='ACTION' && m.payload?.type==='INSTANT' && ['COUNTER','AIM'].includes(m.payload.skill)){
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
     if(!r.game){
       if(Date.now()>=r.deadline){
         if(r.orders){startOverdrive(r);sync(r)}
         else cancel(r)
       }
       continue
     }
     if(r.game.state.winner)continue
     const missing=[r.w,r.b].find(id=>!online.has(id))
     if(!missing)r.absent=null
     else if(r.absent!==missing){r.absent=missing;r.until=Date.now()+90000}
     else if(Date.now()>r.until&&!r.game.state.paused){
       r.disconnected=true
       r.game.play(missing===r.w?'w':'b',{type:'RESIGN'});sync(r);continue
     }
     if(tickGame(r))sync(r)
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
