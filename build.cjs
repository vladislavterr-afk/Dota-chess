// Compile the same combat functions used by the local game into a per-room module.
const fs = require('node:fs')
// Only files matching the voice naming convention go into the playback catalogue.
const voiceDir='assets/voices'
const lines=fs.existsSync(voiceDir) ? fs.readdirSync(voiceDir,{withFileTypes:true})
  .filter(entry=>entry.isFile() && /^(inv|sf|wk|ls|pudge|am|hw|sb|rub|ui)-[a-z0-9_]+-\d+\.mp3$/.test(entry.name))
  .map(entry=>entry.name).sort() : []
fs.writeFileSync('assets/voices.json',JSON.stringify(lines)+'\n')
const html = fs.readFileSync('index.html','utf8')
function section(start,end) {
  const i=html.indexOf(start), j=html.indexOf(end,i+1)
  if(i<0||j<0) throw Error('Missing game section '+start)
  return html.slice(i,j)
}
const rules=[
 section('function createPiece','function syncState'),
 section('function getHero','function activeControlSide'),
 section('function isWallAt','function renderAll'),
 section('function getForgeSpawnCell','function setIceWallDirection'),
 section('function pushCell','// Режимы используют'),
 section('function allowed','function draft'),
 section('const budget=','function quitGame'),
 section('function durationOK','function validBreak'),
 section('function resumeMatch','function matchUI')
].join('\n')
fs.writeFileSync('engine.cjs',`"use strict";
${section('const FILES =','let mode =')}
module.exports=function game(format,picks,ban,loadouts={},roomSeconds=null,orders={}){
 let state, tickStart, pauseUntil=0, selected, castSkill, actionLock, animation
 const mode='server'
 const noop=()=>{}, syncState=noop, renderAll=noop, showGameScreen=noop,
       renderSocial=noop, sendNetMsg=noop, updateClock=()=>false
 function triggerBoardAnimation(a){animation=a}
 let cues={}
 function triggerVoice(cue){if(cue)cues[cue.side]=cue}
 ${rules}
 initMatch()
 function tick(){
   if(state.winner)return false
   if(state.paused){
     if(Date.now()<pauseUntil)return false
     resumeMatch()
   }else if(left(state.turn)<=0){
     if(matchClock(format))finish(state.turn,'clock')
     else {state.log='Время вышло. Пропуск хода.';endTurn()}
     state.revision++
   }else return false
   return true
 }
 return {
   get state(){return state},
   tick,
   play(side,m){
     if(state.winner)return
     if(m.type==='RESIGN')finish(side,'quit')
     else if(m.revision!==state.revision)return
     else if(m.type==='BREAK')return hostBreak(side,m)
     else if(m.type!=='ACTION'||side!==state.turn||state.paused||
       !validateAction(m.payload)||!handleRemoteAction(m.payload))return
     state.revision++
   },
   takeVoices(){
     const pending=cues
     cues={}
     return state.winner?{}:pending
   },
   snapshot(){
     const time={w:left('w'),b:left('b')}
     const {lastCast,...publicState}=state
     const view={state:{...publicState,time,sunstrikes:[]},pauseMs:Math.max(0,pauseUntil-Date.now()),animation}
     animation=null
     return view
   }
 }
}
module.exports.validOrder=validOrder
module.exports.shopMs=SHOP_MS
module.exports.validSpells=validSpells
module.exports.turboHeroes=TURBO_HEROES
`)
