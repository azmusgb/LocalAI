// ==== agent-world-city.js ====
(()=>{'use strict';
const W=1280,H=760,T=32,COLS=Math.floor(W/T),ROWS=Math.floor(H/T);
const $=(s,r=document)=>r.querySelector(s),esc=LocalAIKit.esc;
const clamp=(n,a,b)=>Math.max(a,Math.min(b,n)),key=(x,y)=>x+','+y,now=()=>performance.now();
const missionStream=window.LocalAIMissionStream; // created by agent-specialists.js, earlier in this file

const DISTRICTS={
 command:{name:'Command Center',short:'Command',x:17,y:9,w:6,h:5,accent:'#71b7ff',roof:'#315f94',icon:'⌂',kind:'hq'},
 ux:{name:'UX Lab',short:'UX',x:4,y:4,w:6,h:4,accent:'#59e2ed',roof:'#197d8b',icon:'UX',kind:'lab'},
 docs:{name:'Documentation Studio',short:'Docs',x:29,y:4,w:6,h:4,accent:'#c498ff',roof:'#73509b',icon:'D',kind:'studio'},
 engineering:{name:'Engineering Bay',short:'Build',x:4,y:17,w:7,h:5,accent:'#ffb86a',roof:'#975c24',wall:['#6e4630','#3a2619'],icon:'E',kind:'bay'},
 validation:{name:'Validation Lab',short:'Validate',x:29,y:17,w:6,h:5,accent:'#75dfa2',roof:'#347650',icon:'V',kind:'lab'},
 models:{name:'Model Foundry',short:'Models',x:16,y:19,w:8,h:4,accent:'#ff8494',roof:'#8e3747',icon:'M',kind:'foundry'},
 projects:{name:'Projects Quarter',short:'Projects',x:15,y:2,w:10,h:4,accent:'#8db7ff',roof:'#405f95',icon:'P',kind:'archive'},
 repair:{name:'Repair Bay',short:'Repair',x:32,y:10,w:5,h:4,accent:'#ff7383',roof:'#8c3542',icon:'!',kind:'repair'}
};
const ROLE_ZONE={router:'command',mission_router:'command',ux_analyst:'ux',documentation:'docs',synthesis:'command',coordinator:'command',engineer:'engineering',validator:'validation',reviewer:'command',deployer:'engineering',operator:'validation',code_analyst:'engineering',test_engineer:'validation',research_agent:'projects',security_reviewer:'validation',performance_analyst:'models'};
const ROLE_COLOR={router:'#71b7ff',mission_router:'#71b7ff',ux_analyst:'#59e2ed',documentation:'#c498ff',synthesis:'#a8b5ff',coordinator:'#a8b5ff',engineer:'#ffb86a',validator:'#75dfa2',reviewer:'#c498ff',deployer:'#ffb86a',operator:'#75dfa2',code_analyst:'#ffb86a',test_engineer:'#75dfa2',research_agent:'#8db7ff',security_reviewer:'#ff8494',performance_analyst:'#ff8494'};
// A look per role: the prop they carry and, for the builders, a hard hat. The vest is their district's colour; skin,
// hair, shirt and trousers come from the worker id (lookFor), so a crew never looks like clones.
const ROLE_STYLE={router:{tool:'blueprint',hat:'#eef2f5'},mission_router:{tool:'blueprint',hat:'#eef2f5'},ux_analyst:{tool:'tablet'},documentation:{tool:'clipboard'},synthesis:{tool:'radio'},coordinator:{tool:'radio'},engineer:{tool:'wrench',hat:'#ffc640'},validator:{tool:'magnifier'},reviewer:{tool:'clipboard'},deployer:{tool:'crate',hat:'#ffc640'},operator:{tool:'radio',hat:'#ffc640'},code_analyst:{tool:'laptop'},test_engineer:{tool:'magnifier'},research_agent:{tool:'book'},security_reviewer:{tool:'magnifier'},performance_analyst:{tool:'drive'}};
const DEMO_STAGES=[
 {label:'Team lead planning',detail:'Picking the team',states:{router:'running',ux_analyst:'pending',documentation:'pending',synthesis:'pending'}},
 {label:'UX analysis',detail:'UX Analyst is working in the Interface Lab',states:{router:'complete',ux_analyst:'running',documentation:'pending',synthesis:'pending'}},
 {label:'Documentation',detail:'Findings are handed to Documentation',states:{router:'complete',ux_analyst:'complete',documentation:'running',synthesis:'pending'}},
 {label:'Synthesis',detail:'Coordinator is assembling the final mission result',states:{router:'complete',ux_analyst:'complete',documentation:'complete',synthesis:'running'}},
 {label:'Complete',detail:'Mission results are ready',states:{router:'complete',ux_analyst:'complete',documentation:'complete',synthesis:'complete'}}
];

let root,canvas,ctx,current=null,liveSnapshot=null,sourceType='idle',selected=null,hovered=null,raf=0,last=0;
let roads=new Set(),reach=new Set(),agents=new Map(),artifacts=[],packets=[],pulses=[],traffic=[],sparks=[],dust=[],clouds=[],arcs=[],birds=[],confetti=[];
let view={zoom:1,panX:0,panY:0,targetZoom:1,targetPanX:0,targetPanY:0};
let drag=null,pointers=new Map(),pinch=null,reduced=matchMedia('(prefers-reduced-motion: reduce)').matches;
let display={labels:true,flows:true,night:false,crew:true,follow:true};
let demo={active:false,running:false,paused:false,stage:0,speed:1,lastAdvance:0,scenario:'success',t0:0,log:[]};
const REPLAY_KEY='localai.agentworld.replay.v2';
let replay={frames:[],active:false,index:0,playing:false,lastStep:0,speed:1,sourceMissionId:''};
let celebrationUntil=0,focusId='',notes=[];
// Layers that on-demand modules add (see addLayer), and the modules: /aw/<name>.js, fetched once the city is first on screen.
const layers=[],AW_MODS=['kit','landmarks','mission-control'];let awMods=false;
// Camera: the map box's CSS size, device pixels per CSS pixel (capped at 2), and `base`, the scale at zoom 1, which
// covers the box with the city at any aspect ratio (a phone shows a tall slice, a desktop nearly all of it). Pans are
// CSS pixels; zoom is a multiple of base. The static ground is drawn once into groundCache and copied each frame.
const ZMAX=3;let cam={w:0,h:0,dpr:1,base:1},lastTap=0,groundCache=null,groundKey='';
// Workers are drawn 1.25x on touch screens and narrow windows, where 100% shows them small. Their feet stay put: every
// offset above the feet (sprite, ring, hit area, name tag, bubble) scales with WS.
let WS=1;const WS_Q='(pointer: coarse), (max-width: 720px)';
const sc=z=>cam.base*z;

function zoneForWorker(w){if(['error','blocked'].includes(w.state))return'repair';return ROLE_ZONE[w.id]||ROLE_ZONE[w.agentId]||(/doc/i.test(w.name||'')?'docs':/ux/i.test(w.name||'')?'ux':/model/i.test(w.name||'')?'models':'command')}
function districtCenter(id){const d=DISTRICTS[id]||DISTRICTS.command;return{x:(d.x+d.w/2)*T,y:(d.y+d.h+.8)*T}}
function districtDoor(id){
 const d=DISTRICTS[id]||DISTRICTS.command,cx=(d.x+d.w/2)*T,front=(d.y+d.h)*T;
 return{outside:{x:cx,y:front+T*.48},inside:{x:cx,y:front-T*.42}}
}
function workerTarget(w,zone){
 const d=DISTRICTS[zone]||DISTRICTS.command,workers=(current?.workers||[]).filter(q=>zoneForWorker(q)===zone),id=w.id||w.agentId||w.name,idx=Math.max(0,workers.findIndex(q=>(q.id||q.agentId||q.name)===id));
 const active=w.state==='running'||w.state==='error'||w.state==='blocked';
 if(active){
  const cols=Math.max(2,Math.min(3,Math.floor(d.w/2))),col=idx%cols,row=Math.floor(idx/cols)%2;
  return{x:(d.x+1.35+col*((d.w-2.7)/Math.max(1,cols-1)))*T,y:(d.y+1.65+row*1.15)*T,inside:true}
 }
 const base=districtCenter(zone),slots=[[-42,0],[42,0],[-72,24],[72,24],[0,34],[-34,54],[34,54]],slot=slots[idx%slots.length];
 return{x:base.x+slot[0],y:base.y+slot[1],inside:false}
}
// A worker's walk, in straight legs that follow the tile grid: out of the door and straight down its path to the
// street (streetLeg), along the streets (A* over road tiles), and up the other district's path to its door or to a
// spot on its apron. Inside a building they turn square too: across to the door, then out (and the reverse going in).
// Worked out once when the worker's target changes; update() just walks the points.
// A move within one district (desk to desk, desk to apron, apron to desk) stays off the street.
function routeToTarget(agent,target,zone){
 const from={x:agent.x,y:agent.y},path=[from],door=target.inside?districtDoor(zone):null;let start=from;
 const home=agent.inside?agent.insideZone===zone:agent.zone===zone&&!workerIsMoving(agent);
 if(home&&agent.inside&&door)return squareUp([from,{x:target.x,y:from.y},target]).slice(1);
 if(agent.inside&&agent.insideZone){const exit=districtDoor(agent.insideZone);path.push({x:exit.inside.x,y:from.y},exit.inside,exit.outside);start=exit.outside}
 const end=door?door.outside:target;
 if(home)path.push(agent.inside?{x:start.x,y:end.y}:{x:end.x,y:start.y},end);
 else{const s=streetLeg(start),e=streetLeg(end);path.push(...s,...astar(s.at(-1),e.at(-1)).slice(1,-1),...e.reverse())}
 if(door)path.push(door.inside,{x:door.inside.x,y:target.y},{x:target.x,y:target.y});
 return squareUp(path).slice(1)
}
// Drop repeated points and turn any leg that isn't level or plumb into an L (across, then up or down).
function squareUp(p){
 const out=[];for(const q of p){const l=out.at(-1);if(l&&Math.abs(q.x-l.x)<.5&&Math.abs(q.y-l.y)<.5)continue;if(l&&Math.abs(q.x-l.x)>=.5&&Math.abs(q.y-l.y)>=.5)out.push({x:q.x,y:l.y});out.push({x:q.x,y:q.y})}
 return out
}
function road(x,y){roads.add(key(x,y))}
function buildRoads(){
 roads.clear();
 for(let x=2;x<COLS-2;x++){road(x,13);road(x,14)}
 for(let y=2;y<ROWS-1;y++){road(13,y);road(14,y);road(25,y);road(26,y)}
 for(let x=3;x<37;x++){road(x,9);road(x,23)}
 for(let y=4;y<23;y++){road(3,y);road(36,y)}
 for(let x=14;x<=25;x++){road(x,17);road(x,18)}
 // the street network a path can use: road tiles joined to the centre, not kerbs hugging a building or cut-off stubs
 reach.clear();const q=[[13,13]];while(q.length){const[x,y]=q.pop(),k=key(x,y);if(reach.has(k)||blocked(x,y))continue;reach.add(k);q.push([x+1,y],[x-1,y],[x,y+1],[x,y-1])}
}
function blocked(x,y){
 if(x<1||y<1||x>=COLS-1||y>=ROWS-1||reserved(x,y))return true;
 for(const d of Object.values(DISTRICTS))if(x>=d.x-1&&x<d.x+d.w+1&&y>=d.y-1&&y<d.y+d.h+1)return true;
 return!roads.has(key(x,y))
}
function nearestRoad(pt){let best={x:13,y:13},bd=Infinity;for(const k of reach){const[x,y]=k.split(',').map(Number),px=(x+.5)*T,py=(y+.5)*T,d=(px-pt.x)**2+(py-pt.y)**2;if(d<bd){bd=d;best={x,y}}}return best}
function astar(a,b){
 const start=nearestRoad(a),goal=nearestRoad(b),open=[start],came=new Map(),g=new Map([[key(start.x,start.y),0]]),f=new Map([[key(start.x,start.y),Math.abs(start.x-goal.x)+Math.abs(start.y-goal.y)]]);
 while(open.length){open.sort((u,v)=>(f.get(key(u.x,u.y))??1e9)-(f.get(key(v.x,v.y))??1e9));const cur=open.shift();
  if(cur.x===goal.x&&cur.y===goal.y){const path=[];let p=cur,k=key(p.x,p.y);while(p){path.unshift({x:(p.x+.5)*T,y:(p.y+.5)*T});const prev=came.get(k);p=prev;k=prev?key(prev.x,prev.y):''}return path}
  for(const n of[{x:cur.x+1,y:cur.y},{x:cur.x-1,y:cur.y},{x:cur.x,y:cur.y+1},{x:cur.x,y:cur.y-1}]){if(blocked(n.x,n.y)&&!(n.x===goal.x&&n.y===goal.y))continue;const nk=key(n.x,n.y),tent=(g.get(key(cur.x,cur.y))||0)+1;if(tent<(g.get(nk)??1e9)){came.set(nk,cur);g.set(nk,tent);f.set(nk,tent+Math.abs(n.x-goal.x)+Math.abs(n.y-goal.y));if(!open.some(o=>o.x===n.x&&o.y===n.y))open.push(n)}}}
 return[]
}
function normalizeMission(m){return{type:'mission',id:m.id,status:m.status,goal:m.goal||'Mission',createdAt:m.createdAt,finishedAt:m.finishedAt,updatedAt:m.updatedAt||m.createdAt,workers:(m.workers||[]).map(w=>({...w,id:w.id||w.agentId})),routing:m.routing||null,timeline:m.timeline||[],results:m.results||[],error:m.error||'',raw:m}}
function ensureAgent(w){
 const id=w.id||w.agentId||w.name;if(!id)return;
 let a=agents.get(id),zone=zoneForWorker(w),target=workerTarget(w,zone);
 // The owner's name for the worker ("Team lead", not the server's "Mission Router"): the city's labels use it.
 const nm=window.LocalAIAgentWords?.workerName({...w,id})||w.name||id;
 if(!a){const p=districtCenter('command'),h=hash(id);a={id,name:nm,x:p.x,y:p.y,tx:p.x,ty:p.y,path:[],pathI:0,state:'pending',zone:'command',targetZone:zone,color:ROLE_COLOR[id]||'#8fb5e8',model:w.model||'',dir:h&1?1:-1,style:lookFor(id),activitySeed:h%997/97,inside:false,insideZone:null,targetInside:false,transition:'idle'};agents.set(id,a)}
 const fresh=!a.seen;a.seen=true;const old=a.state;a.name=nm||a.name;a.model=w.model||a.model;a.state=w.state||a.state;a.targetZone=zone;a.color=ROLE_COLOR[id]||a.color;
 if(a.zone!==zone||Math.hypot(a.tx-target.x,a.ty-target.y)>2||a.targetInside!==target.inside){a.tx=target.x;a.ty=target.y;a.targetInside=!!target.inside;a.transition=target.inside?'entering':(a.inside?'exiting':'traveling');a.path=routeToTarget(a,target,zone);a.pathI=0;a.zone=zone}
 if(reduced){a.x=target.x;a.y=target.y;a.path=[];a.inside=!!target.inside;a.insideZone=a.inside?zone:null}
 if(old!==a.state){
  if(!fresh&&sourceType!=='replay'){focusId=id;const t=window.LocalAIAgentWords?.changeSentence(w,current?.raw||current);if(t)note(t,a.state)}
  if(a.state==='running'){spawnPacket('models',zone,a.color,'MODEL');spawnSpark(target.x,target.y,a.color,18)}
  if(a.state==='complete'){
   if(!fresh)a.doneAt=now();spawnArtifact(a);spawnSpark(target.x,target.y,'#75dfa2',26);
   for(const next of current?.workers||[])if((next.dependsOn||[]).includes(id)){spawnPacket(zone,zoneForWorker(next),a.color,'HANDOFF');spawnArc(zone,zoneForWorker(next),a.color)}
  }
  if(['error','blocked'].includes(a.state))spawnSpark(target.x,target.y,'#ff7383',36)
 }
}
function spawnArtifact(a){if(artifacts.some(x=>x.workerId===a.id))return;const p=districtCenter(a.zone),kind=['engineer','code_analyst','deployer'].includes(a.id)?'build':['validator','test_engineer','security_reviewer'].includes(a.id)?'certificate':['documentation','research_agent','ux_analyst'].includes(a.id)?'document':'node';artifacts.push({workerId:a.id,label:a.name,kind,x:p.x+26,y:p.y-14,color:a.color,created:now()})}
function spawnPacket(from,to,color,label='EVIDENCE'){if(reduced)return;const p=flowPath(from,to).p;if(p.length)packets.push({path:p,i:0,x:p[0].x,y:p[0].y,color,label,done:false,created:now()})}
// A hand-off also leaps roof to roof: a glowing arc, then a ring and sparks where it lands.
function spawnArc(from,to,c){const a=DISTRICTS[from],b=DISTRICTS[to];if(reduced||!a||!b||from===to)return;arcs.push({x0:(a.x+a.w/2)*T,y0:a.y*T-6,x1:(b.x+b.w/2)*T,y1:b.y*T-6,c,t:now()})}
function spawnSpark(x,y,color,n=12){if(!reduced)for(let i=0;i<n;i++)sparks.push({x,y,vx:(Math.random()-.5)*80,vy:-20-Math.random()*80,life:.7+Math.random()*.7,color,size:1+Math.random()*2})}
// Notes float over the city's top-left for 4 s, three at most; the story keeps them all.
function note(text,state){notes.unshift({text,state,at:now()});notes=notes.slice(0,3);syncNotes();setTimeout(syncNotes,4100)}
function syncNotes(){const h=$('#awcToasts');if(!h)return;const t=now();notes=notes.filter(n=>t-n.at<4000);h.innerHTML=notes.map(n=>`<li data-state="${esc(n.state)}">${esc(n.text)}</li>`).join('')}
function loadReplay(){try{const saved=JSON.parse(localStorage.getItem(REPLAY_KEY)||'null');if(saved&&Array.isArray(saved.frames)){replay.frames=saved.frames.slice(-120);replay.index=Math.max(0,replay.frames.length-1);replay.speed=saved.speed||1;replay.sourceMissionId=saved.sourceMissionId||''}}catch{}}
function persistReplay(){try{localStorage.setItem(REPLAY_KEY,JSON.stringify({frames:replay.frames.slice(-120),speed:replay.speed,sourceMissionId:replay.sourceMissionId}))}catch{}}
function timelineMission(base,event){
 const m=normalizeMission(base),states=new Map((event.workers||[]).map(w=>[w.id,w]));
 m.status=event.status||m.status;m.updatedAt=event.at||m.updatedAt;m.workers=m.workers.map(w=>({...w,...(states.get(w.id)||{})}));
 return m
}
function primeMissionReplay(m){
 const timeline=m?.timeline||[];if(!timeline.length)return false;
 replay.frames=timeline.map((e,i)=>({at:Date.parse(e.at)||Date.now()+i,reason:e.type||'state',detail:e.detail||'',workerId:e.workerId||'',sig:e.sig||String(i),mission:timelineMission(m,e)})).slice(-120);
 replay.index=Math.max(0,replay.frames.length-1);replay.sourceMissionId=m.id||'';persistReplay();syncReplay();return true
}
function loadMissionReplay(m){if(!m)return;if(!primeMissionReplay(m)){const n=normalizeMission(m);replay.frames=[{at:Date.parse(n.updatedAt)||Date.now(),reason:'snapshot',detail:'Historical mission snapshot',workerId:'',sig:n.id,mission:n}];replay.index=0;replay.sourceMissionId=n.id||'';persistReplay();syncReplay()}}
// A demo is not recorded: the replay and its saved copy stay the real mission's.
function recordReplayFrame(reason){
 if(replay.active||demo.active||!current)return;const sig=(current.workers||[]).map(w=>w.id+':'+w.state).join('|')+'|'+current.status;const last=replay.frames.at(-1);if(last?.sig===sig)return;
 replay.frames.push({at:Date.now(),reason,detail:'',workerId:'',sig,mission:JSON.parse(JSON.stringify(current))});replay.frames=replay.frames.slice(-120);replay.index=replay.frames.length-1;replay.sourceMissionId=current.id||replay.sourceMissionId;persistReplay();syncReplay()
}
// What a replay step marks on the timeline: a hand-off (new workers start), an error (a worker stops or can't start) or
// the finish, compared with the step before. Other steps are plain ticks of the slider.
function replayMarker(f,p){
 const ws=f?.mission?.workers||[],pw=p?.mission?.workers||[],was=id=>pw.find(w=>w.id===id)?.state,A=window.LocalAIAgentWords,nm=w=>A?.workerName?.(w)||w.name||w.id,fresh=s=>ws.filter(w=>w.state===s&&p&&was(w.id)!==s);
 const err=fresh('error'),blk=fresh('blocked');if(err.length)return{kind:'error',text:nm(err[0])+' stopped'};if(blk.length)return{kind:'error',text:nm(blk[0])+' couldn’t start'};
 const all=x=>!!x?.mission?.workers?.length&&x.mission.workers.every(w=>w.state==='complete'),done=x=>x?.reason==='mission-complete'||all(x);if(done(f)&&!done(p)||p&&f?.mission?.status==='complete'&&p.mission?.status!=='complete')return{kind:'done',text:'Mission complete'};
 if(p&&/attention|mission-error/.test(String(f?.reason))&&p.mission?.status!==f?.mission?.status)return{kind:'error',text:'The mission stopped'};
 const go=p?ws.filter(w=>w.state==='running'&&was(w.id)!=='running'&&w.id!=='router'):[];return go.length?{kind:'handoff',text:'Hand-off to '+go.map(nm).join(' and ')}:null
}
const clock=ms=>{const s=Math.max(0,Math.round(ms/1000)),h=Math.floor(s/3600),m=Math.floor(s/60)%60,x=String(s%60).padStart(2,'0');return h?h+':'+String(m).padStart(2,'0')+':'+x:m+':'+x};
// On a phone the timeline sits in the bottom sheet, above the peek; anywhere else (and when Work's run view borrows the
// city) it is the slim bar under the city.
const phoneQ=matchMedia('(max-width:760px)');
function placeScrub(){const s=$('#awcScrub'),slot=$('#awSheetScrub');if(!s||!root)return;const want=phoneQ.matches&&slot&&root.closest('#agents')?slot:root;if(s.parentNode!==want)want===root?root.insertBefore(s,$('#awcLiveBtn')):slot.appendChild(s)}
function syncReplay(){
 if(!root)return;placeScrub();const range=$('#awcReplayRange'),label=$('#awcReplayLabel'),markers=$('#awcReplayMarkers'),play=$('#awcReplayPlay'),scrub=$('#awcScrub'),n=replay.frames.length,frame=replay.frames[replay.index];
 if(scrub){scrub.hidden=!(n>1&&(replay.active||sourceType==='mission'&&current?.status!=='running'));scrub.classList.toggle('is-active',replay.active)}
 const t0=replay.frames[0]?.at||0,total=n?replay.frames[n-1].at-t0:0,pos=n>1&&replay.active?replay.index/(n-1)*100:0,mark=replay.index?replayMarker(frame,replay.frames[replay.index-1]):null;
 const when=f=>f?new Date(f.at).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'}):'',step='Step '+(replay.index+1)+' of '+n;
 if(range){range.max=Math.max(0,n-1);range.value=replay.active?replay.index:0;range.disabled=n<2;range.setAttribute('aria-valuetext',!n?'No replay':replay.active?step+', '+clock(frame.at-t0)+' of '+clock(total)+', '+when(frame)+(mark?', '+mark.text:''):'Not playing: '+n+' steps, '+clock(total)+' long')}
 if(label)label.textContent=n?(replay.active?step+(mark?' · '+mark.text:' · '+when(frame)):n+' steps'):'';
 const at=$('#awcReplayAt'),end=$('#awcReplayEnd'),tr=$('#awcScrubTrack');if(at)at.textContent=clock(n&&replay.active?frame.at-t0:0);if(end)end.textContent=clock(total);tr?.style.setProperty('--p',String(pos));
 if(markers){const sig=n+':'+t0+':'+replay.frames.at(-1)?.at;if(markers.dataset.sig!==sig){markers.dataset.sig=sig;markers.innerHTML=replay.frames.map((f,i)=>{const k=i?replayMarker(f,replay.frames[i-1]):null;return k?`<i class="awc__mark" data-kind="${k.kind}" data-replay-index="${i}" style="left:${n>1?i/(n-1)*100:0}%" title="${esc(k.text)}"></i>`:''}).join('')}markers.querySelectorAll('[data-replay-index]').forEach(m=>m.classList.toggle('is-here',replay.active&&Number(m.dataset.replayIndex)===replay.index))}
 if(play){play.textContent=replay.playing?'❚❚':'▶';play.setAttribute('aria-label',replay.playing?'Pause the replay':'Play the replay')}
 const sp=$('#awcReplaySpeed');if(sp){sp.textContent=replay.speed+'×';sp.setAttribute('aria-label','Replay speed '+replay.speed+'×')}
 const live=$('#awcReplayLive');if(live)live.hidden=!replay.active;const ms=document.querySelector('[data-aw-view="speed"]');if(ms)ms.textContent='Replay speed: '+replay.speed+'×'
}
function sayReplay(t){const s=$('#awcReplayStatus');if(s)s.textContent=t}
function applyReplayFrame(i,preservePlaying=false){
 if(!replay.frames.length)return;const wasPlaying=replay.playing;replay.active=true;replay.playing=preservePlaying&&wasPlaying;replay.index=clamp(Number(i)||0,0,replay.frames.length-1);const frame=replay.frames[replay.index];agents.clear();artifacts=[];packets=[];sparks=[];dust=[];current=JSON.parse(JSON.stringify(frame.mission));sourceType='replay';current.workers.forEach(ensureAgent);selected=frame.workerId?{type:'agent',id:String(frame.workerId).split(',')[0]}:selected;syncHud();syncSelection();syncReplay()
}
function toggleReplay(){if(replay.frames.length<2)return;if(!replay.active||replay.index>=replay.frames.length-1&&!replay.playing)applyReplayFrame(0);replay.playing=!replay.playing;replay.lastStep=now();syncReplay();sayReplay(replay.playing?'Playing the replay':'Paused at step '+(replay.index+1)+' of '+replay.frames.length)}
function cycleReplaySpeed(){replay.speed=replay.speed===1?2:replay.speed===2?4:1;persistReplay();syncReplay();sayReplay('Replay speed '+replay.speed+'×')}
function returnReplayLive(){replay.active=false;replay.playing=false;if(liveSnapshot){agents.clear();current=liveSnapshot;sourceType='mission';current.workers.forEach(ensureAgent)}syncHud();syncSelection();syncReplay()}
function applyMission(m){
 if(!m||demo.active)return;const prev=current,next=normalizeMission(m),wasComplete=prev?.status==='complete';
 if(!prev||prev.id!==next.id){agents.clear();artifacts=[];packets=[];sparks=[];dust=[]}
 current=next;liveSnapshot=next;sourceType='mission';current.workers.forEach(ensureAgent);
 if(next.timeline?.length)primeMissionReplay(next);else recordReplayFrame('mission');
 if(next.status==='complete'&&!wasComplete&&prev?.id===next.id&&!reduced){const p=districtCenter('command');spawnSpark(p.x,p.y,'#75dfa2',54);celebrate()}
 syncHud()
}
function engWorkers(run){const s=run.status||'idle';return[{id:'engineer',name:'Engineer',state:s==='running'?'running':s==='needs_attention'?'error':s==='applied'?'complete':'pending'},{id:'validator',name:'Validator',state:s==='running'?'running':s==='awaiting_approval'?'complete':'pending'},{id:'reviewer',name:'Reviewer',state:s==='awaiting_approval'?'running':['approved','apply_requested','applied'].includes(s)?'complete':'pending'},{id:'deployer',name:'Deployer',state:['approved','apply_requested'].includes(s)?'running':s==='applied'?'complete':'pending'},{id:'operator',name:'Operator',state:s==='applied'?'complete':'pending'}]}
function applyEngineering(run){if(!run||demo.active||(sourceType==='mission'&&current?.status==='running'))return;current={type:'engineering',id:run.id,status:run.status,goal:run.request||'Engineering run',workers:engWorkers(run),raw:run};sourceType='engineering';current.workers.forEach(ensureAgent);syncHud()}
function demoMission(){
 const states=DEMO_STAGES[demo.stage].states,workers=[{id:'router',name:'Team lead',model:'deterministic dispatcher'},{id:'ux_analyst',name:'UX Analyst',model:'qwen3:4b-instruct-32k'},{id:'documentation',name:'Documentation Agent',model:'qwen3:4b-instruct-32k'},{id:'synthesis',name:'Coordinator',model:'qwen3:4b-instruct-32k'}].map(w=>({...w,state:states[w.id]||'pending',dependsOn:w.id==='ux_analyst'?['router']:w.id==='documentation'?['ux_analyst']:w.id==='synthesis'?['documentation']:[]}));
 if(demo.scenario==='failure'&&demo.stage>=2){workers.find(w=>w.id==='documentation').state='error';workers.find(w=>w.id==='synthesis').state='blocked'}
 return{type:'mission',id:'demo-city-mission',status:demo.scenario==='failure'&&demo.stage>=2?'needs_attention':demo.stage===4?'complete':'running',goal:demo.scenario==='failure'?'Demo: recover a failed documentation handoff':'Demo: audit and improve Local AI mobile UX',workers,error:demo.scenario==='failure'&&demo.stage>=2?'Documentation Agent needs attention':''}
}
function applyDemo(){const next=demoMission();if(!demo.active||current?.id!==next.id){agents.clear();artifacts=[];packets=[];sparks=[]}current=next;sourceType='demo';current.workers.forEach(ensureAgent);syncHud();if(next.status==='complete'&&!reduced)celebrate();recordReplayFrame('demo-stage-'+demo.stage);
 // The Story's frames: as a real mission's timeline, at seconds since the demo began (an ISO duration, "PT12S").
 const kind=next.status==='complete'?'mission-complete':next.status==='needs_attention'?'mission-attention':'stage';demo.log.push({at:'PT'+Math.round((now()-demo.t0)/1000)+'S',type:demo.log.some(e=>e.type===kind)?'stage':kind,workers:next.workers});demoSaid(true)}
function startDemo(){document.querySelector('.aw-page')?.classList.add('is-demo');demo.active=true;demo.running=true;demo.paused=false;demo.stage=0;demo.lastAdvance=demo.t0=now();demo.log=[];applyDemo();fitWorld();syncDemoControls()}
const demoSaid=on=>window.dispatchEvent(new CustomEvent('localai:agentworld-demo',{detail:{active:on}}));
function stepDemo(){if(!demo.active)startDemo();else{demo.stage=Math.min(DEMO_STAGES.length-1,demo.stage+1);demo.lastAdvance=now();applyDemo();if(demo.stage===DEMO_STAGES.length-1)demo.running=false}syncDemoControls()}
function returnLive(){const was=demo.active;document.querySelector('.aw-page')?.classList.remove('is-demo');replay.active=false;replay.playing=false;demo.active=false;demo.running=false;demo.paused=false;agents.clear();artifacts=[];packets=[];sparks=[];dust=[];if(liveSnapshot){current=liveSnapshot;sourceType='mission';current.workers.forEach(ensureAgent)}else{current=null;sourceType='idle';idleCrew()}syncHud();syncDemoControls();syncReplay();fitWorld();if(was)demoSaid(false)}
function syncDemoControls(){const l=$('#awcLiveBtn');if(l)l.hidden=!demo.active}
function syncHud(){
 if(!root)return;const workers=current?.workers||[],running=workers.filter(w=>w.state==='running').length,bad=workers.filter(w=>['error','blocked'].includes(w.state)).length;
 root.dataset.source=sourceType;root.dataset.state=bad?'attention':running?'running':current?.status==='complete'?'complete':workers.length?'waiting':'idle';syncRoster();syncReplay();paint()
}
// Crew rows, the accessible equivalent of the city: portrait, name, role in words, state, and what they are doing now.
// The sheet's peek row shows the same crew as small portraits beside the status sentence.
// Crew rows put the lamp on the right (A7 P3), in the kit's chip: Working is live, Done ok, Needs you bad, Waiting unknown.
const CHIP={accent:'live',good:'ok',bad:'bad',neutral:'unknown'};
function syncRoster(){
 const A=window.LocalAIAgentWords,workers=current?.workers||[],m=current?(current.raw||current):null,h=$('#awcRoster');if(!A)return;
 if(h){h.innerHTML=workers.length?workers.map(w=>{const b=A.stateBadge(w.state);return `<div role="listitem"><button type="button" class="awc__rosterItem ui-row ui-row--lamp ${esc(w.state)}" data-awc-roster="${esc(w.id)}"><img class="awc__avatar" src="${avatar(w)}" alt="" width="40" height="40"><span class="awc__rosterText"><strong>${esc(A.workerName(w))}</strong><small>${esc(A.workerRole(w))}</small><span>${esc(A.workerStep(w,m))}</span></span><span class="ui-chip ui-chip--${CHIP[b.tone]||'unknown'}">${esc(b.label)}</span></button></div>`}).join(''):'<div class="awc__empty" role="listitem">No workers yet.</div>';h.querySelectorAll('[data-awc-roster]').forEach(b=>b.onclick=()=>focusWorker(b.dataset.awcRoster))}
 const av=$('#awSheetAvatars');if(av)av.innerHTML=workers.map(w=>`<img class="awc__avatar is-${esc(w.state)}" data-worker="${esc(w.id)}" src="${avatar(w)}" alt="" width="30" height="30">`).join('');
 const st=$('#awSheetStatus');if(st){const t0=A.statusSentence(m),t=t0.tone==='attention'?{...t0,text:t0.text.replace(/^Needs you/,'Needs attention')}:t0,i=t.label?t.text.indexOf(' · '):-1; // the faceplate's lamp word, so the peek and the lamp agree
st.dataset.tone=t.tone;st.innerHTML=i>0?`<b>${esc(t.text.slice(0,i))}</b>${esc(t.text.slice(i))}`:esc(t.text)}
}
// A worker's pixel portrait: head and shoulders from the city's own sprite sheet.
const portraits=new Map();
function avatar(w){
 const s=lookFor(w.id||w.agentId||w.name);if(portraits.has(s.key))return portraits.get(s.key);let url='';
 try{const c=document.createElement('canvas'),g=c.getContext('2d');c.width=c.height=48;g.imageSmoothingEnabled=false;g.drawImage(sheetFor(s),4,0,12,12,0,0,48,48);url=c.toDataURL()}catch{}
 portraits.set(s.key,url);return url
}
let externalFocus=false;
function syncSelection(){
 if(!root)return;const h=$('#awcSelection');h.dataset.empty=String(!selected);if(!selected){h.innerHTML='<span>Select a worker or building</span><small>Inspect district state and focus the camera.</small>';return}
 if(selected.type==='agent'){const a=agents.get(selected.id);if(!a)return;const A=window.LocalAIAgentWords,w=(current?.workers||[]).find(q=>(q.id||q.agentId)===a.id)||a;h.innerHTML=`<strong>${esc(A?A.workerName(w):a.name)}</strong><small>${esc(A?A.stateBadge(a.state).label+' · '+A.workerRole(w):a.state)}</small>`;if(!externalFocus)window.dispatchEvent(new CustomEvent('localai:agentworld-select',{detail:{workerId:a.id}}))}
 else if(selected.l)h.innerHTML=`<strong>${esc(selected.it.label)}</strong><small>${esc(selected.it.detail||'')}</small>`;
 else{const d=DISTRICTS[selected.id],workers=[...agents.values()].filter(a=>a.zone===selected.id);h.innerHTML=`<strong>${esc(d.name)}</strong><small>${workers.length?workers.map(a=>esc(a.name)).join(', '):'No workers in district'}</small>`}
}
// The pan that keeps the city covering the box at zoom z (centred on an axis where the city is the smaller).
function clampPan(z,px,py){const s=sc(z),mx=cam.w-W*s,my=cam.h-H*s;return{x:mx>0?mx/2:clamp(px,mx,0),y:my>0?my/2:clamp(py,my,0)}}
function limitTargetPan(){const p=clampPan(view.targetZoom,view.targetPanX,view.targetPanY);view.targetPanX=p.x;view.targetPanY=p.y}
function fitWorld(){focusPoint(W/2,H/2,1)}
function focusPoint(x,y,z=1.8){view.targetZoom=clamp(z,1,ZMAX);const s=sc(view.targetZoom);view.targetPanX=cam.w/2-x*s;view.targetPanY=cam.h/2-y*s;limitTargetPan();if(reduced){view.zoom=view.targetZoom;view.panX=view.targetPanX;view.panY=view.targetPanY}syncZoomLabel()}
function focusActive(){const a=[...agents.values()].find(x=>x.state==='running')||[...agents.values()][0];if(a){selected={type:'agent',id:a.id};syncSelection();focusPoint(a.x,a.y,2)}}
function userCamera(){if(display.follow)toggleFollow(false)}
function focusWorker(id){const a=agents.get(id);if(a){if(!externalFocus)userCamera();selected={type:'agent',id};syncSelection();focusPoint(a.x,a.y,2)}}
function zoomAt(factor,cx=cam.w/2,cy=cam.h/2){const old=sc(view.targetZoom),nz=clamp(view.targetZoom*factor,1,ZMAX),wx=(cx-view.targetPanX)/old,wy=(cy-view.targetPanY)/old;view.targetZoom=nz;view.targetPanX=cx-wx*sc(nz);view.targetPanY=cy-wy*sc(nz);limitTargetPan();syncZoomLabel()}
function syncZoomLabel(){const l=$('#awcZoomLabel');if(l)l.textContent=Math.round(view.targetZoom*100)+'%'}
function screenPoint(e){const r=canvas.getBoundingClientRect(),px=e.clientX-r.left,py=e.clientY-r.top,s=sc(view.zoom);return{px,py,x:(px-view.panX)/s,y:(py-view.panY)/s}}
// The backing store follows the box: CSS size × device pixels, re-measured whenever the box changes (phone sheet,
// theater, a run view borrowing the city), keeping the same spot in the middle. It paints at once, so the city never
// waits on the animation loop (or on an IntersectionObserver) to appear.
function resize(){
 const wrap=canvas?.parentElement;if(!wrap)return;const w=wrap.clientWidth,h=wrap.clientHeight;if(!w||!h)return;
 // The box can be a fraction of a pixel wide (its column is sized in rem): the backing store follows the canvas's real box, not the rounded one.
 const box=canvas.getBoundingClientRect(),dpr=Math.min(2,devicePixelRatio||1),bw=Math.round((box.width||w)*dpr),bh=Math.round((box.height||h)*dpr);if(w===cam.w&&h===cam.h&&canvas.width===bw&&canvas.height===bh&&WS===(matchMedia(WS_Q).matches?1.25:1))return;
 const first=!cam.w,s=sc(view.targetZoom),cx=first?W/2:(cam.w/2-view.targetPanX)/s,cy=first?H/2:(cam.h/2-view.targetPanY)/s;
 WS=matchMedia(WS_Q).matches?1.25:1;cam={w,h,dpr,base:Math.max(w/W,h/H)};canvas.width=bw;canvas.height=bh;ctx=canvas.getContext('2d');
 focusPoint(cx,cy,view.targetZoom);view.zoom=view.targetZoom;view.panX=view.targetPanX;view.panY=view.targetPanY;
 // The resize cleared the canvas: draw now, not on the running loop’s next frame.
 draw(now())
}
function paint(){if(ctx&&cam.w&&!raf)draw(now())}
function hitAt(x,y){
 for(const a of agents.values())if(Math.hypot(x-a.x,y-a.y+28*(WS-1))<27*WS)return{type:'agent',id:a.id};
 for(const l of layers){let it=null;try{it=l.hit?.(x,y)}catch{}if(it)return{type:'layer',id:it.id,l,it}}
 for(const[id,d]of Object.entries(DISTRICTS))if(x>=d.x*T&&x<=(d.x+d.w)*T&&y>=d.y*T&&y<=(d.y+d.h)*T)return{type:'district',id};
 return null
}
function selectAt(e){const p=screenPoint(e);selected=hitAt(p.x,p.y);syncSelection();if(selected?.l)try{selected.l.open?.(selected.it)}catch{}if(selected?.type==='district'){const d=DISTRICTS[selected.id];focusPoint((d.x+d.w/2)*T,(d.y+d.h/2)*T,1.65)}}
function updateHover(e){
 if(drag||pointers.size>1)return;const p=screenPoint(e),hit=hitAt(p.x,p.y);hovered=hit;const tip=$('#awcTooltip');if(!tip)return;
 if(!hit||hit.type!=='agent'){tip.hidden=true;return}
 const a=agents.get(hit.id),A=window.LocalAIAgentWords;tip.innerHTML='<strong>'+esc(A?A.workerName(a):a.name)+'</strong><span>'+esc(A?A.stateBadge(a.state).label:a.state)+' · '+esc(DISTRICTS[a.zone]?.name||a.zone)+'</span>';tip.hidden=false;
 tip.style.left=clamp(e.offsetX+12,8,canvas.clientWidth-176)+'px';tip.style.top=clamp(e.offsetY-54,8,canvas.clientHeight-54)+'px'
}
function toggleDisplay(k){display[k]=!display[k];document.querySelector('[data-aw-view="'+k+'"]')?.setAttribute('aria-checked',String(display[k]));if(k==='night')root?.classList.toggle('is-night',display.night)}
function toggleFollow(on=!display.follow){display.follow=!!on;$('#awcFollow')?.setAttribute('aria-pressed',String(display.follow));if(display.follow){const a=agents.get(focusId)||[...agents.values()].find(x=>x.state==='running');if(a)focusPoint(a.x,a.y,Math.max(1.7,view.targetZoom))}window.dispatchEvent(new Event('localai:agentworld-follow'))}
// Theater moves the frame to <body>: an ancestor of the Agents page creates a containing block that traps position:fixed.
let theaterHome=null;
function setTheaterHost(on){if(on&&!theaterHome){theaterHome=document.createComment('agent-world');root.before(theaterHome);document.body.appendChild(root)}else if(!on&&theaterHome){theaterHome.replaceWith(root);theaterHome=null}}
function toggleExpanded(){const on=!root.classList.contains('is-expanded');setTheaterHost(on);root.classList.toggle('is-expanded',on);document.body.classList.toggle('awc-stage-expanded',on);const v=document.querySelector('[data-aw-view="theater"]');if(v)v.textContent=on?'Exit full screen':'Full screen';setTimeout(()=>{if(on)focusActive();else fitWorld()},40)}
function exitExpanded(){if(!root?.classList.contains('is-expanded'))return;root.classList.remove('is-expanded');setTheaterHost(false);document.body.classList.remove('awc-stage-expanded');const v=document.querySelector('[data-aw-view="theater"]');if(v)v.textContent='Full screen';fitWorld()}

function mount(){
 const host=$('#agentWorldCityMount');if(!host)return;root=document.createElement('section');root.className='awc awc-v3';root.dataset.state='idle';root.innerHTML=`
 <div class="awc__gameShell">
  <div class="awc__mapWrap">
   <canvas id="awcCanvas" tabindex="0" aria-describedby="awCrewSummary" aria-label="Agent World city map. Drag to move, pinch or scroll to zoom, tap a worker or building. Keys: plus and minus zoom, 0 fits the city, F follows, T full screen. The crew list has the same information."></canvas><i class="awc__sky awc__sky--light" aria-hidden="true"></i><i class="awc__sky" aria-hidden="true"></i><i class="awc__sky awc__sky--rays" aria-hidden="true"></i><i class="awc__sky awc__sky--flash" aria-hidden="true"></i>
   <div class="awc__tooltip" id="awcTooltip" hidden></div>
   <div class="awc__mapHud">
    <div class="awc__selection" id="awcSelection" data-empty="true"><span>Select a worker or building</span><small>Click to inspect</small></div>
    <div class="awc__minimap" id="awcMinimap" aria-hidden="true"></div>
   </div>
   <ul class="awc__toasts" id="awcToasts" aria-hidden="true"></ul>
   <div class="awc__controls" role="toolbar" aria-label="Zoom and follow"><button id="awcZoomOut" type="button" aria-label="Zoom out">−</button><span id="awcZoomLabel" aria-live="polite">100%</span><button id="awcZoomIn" type="button" aria-label="Zoom in">+</button><button id="awcFollow" type="button" aria-pressed="true" title="Keep the camera on the busy worker (F)">Follow</button></div>
  </div>
 </div>
 <div class="awc__scrub" id="awcScrub" role="group" aria-label="Replay" hidden><div class="awc__scrubHead"><span id="awcReplayLabel"></span><button id="awcReplayLive" type="button" hidden>Back to now</button></div><div class="awc__scrubRow"><button id="awcReplayPlay" type="button" aria-label="Play the replay">▶</button><span class="awc__scrubTime" id="awcReplayAt">0:00</span><div class="awc__scrubTrack" id="awcScrubTrack"><i class="awc__scrubBar" aria-hidden="true"><i></i></i><div class="awc__replayMarkers" id="awcReplayMarkers" aria-hidden="true"></div><i class="awc__scrubThumb" aria-hidden="true"></i><input id="awcReplayRange" type="range" min="0" max="0" value="0" disabled aria-label="Replay position"></div><span class="awc__scrubTime" id="awcReplayEnd">0:00</span><button id="awcReplaySpeed" type="button" aria-label="Replay speed 1×">1×</button></div><p class="visually-hidden" id="awcReplayStatus" aria-live="polite"></p></div>
 <button id="awcLiveBtn" class="awc__demoChip" type="button" hidden>Demo · Stop</button>`;
 host.appendChild(root);loadReplay();syncReplay();canvas=$('#awcCanvas');sky=[...root.querySelectorAll('.awc__sky')];ctx=canvas.getContext('2d');
 $('#awcReplayPlay').onclick=toggleReplay;$('#awcReplayLive').onclick=returnReplayLive;$('#awcReplayRange').oninput=e=>applyReplayFrame(e.target.value);$('#awcReplaySpeed').onclick=cycleReplaySpeed;$('#awcFollow').onclick=()=>toggleFollow();$('#awcZoomIn').onclick=()=>{userCamera();zoomAt(1.2)};$('#awcZoomOut').onclick=()=>{userCamera();zoomAt(.84)};$('#awcLiveBtn').onclick=returnLive;
 // Drag anywhere on the track to scrub (touch too); the range under it keeps the keyboard (arrows step, Home and End
 // jump) and tells screen readers the step, the time and what happened there.
 {const tr=$('#awcScrubTrack'),rg=$('#awcReplayRange');let sid=null;const seek=e=>{const r=tr.getBoundingClientRect(),n=replay.frames.length,i=Math.round(clamp((e.clientX-r.left-10)/Math.max(1,r.width-20),0,1)*(n-1));if(i!==replay.index||!replay.active)applyReplayFrame(i)};
  tr.addEventListener('pointerdown',e=>{if(replay.frames.length<2||e.button>0)return;e.preventDefault();sid=e.pointerId;try{tr.setPointerCapture(sid)}catch{}rg.focus({preventScroll:true});seek(e)});
  tr.addEventListener('pointermove',e=>{if(sid===e.pointerId)seek(e)});const up=e=>{if(sid===e.pointerId)sid=null};tr.addEventListener('pointerup',up);tr.addEventListener('pointercancel',up);rg.addEventListener('keydown',e=>{if(!replay.active&&(e.key==='Home'||e.key==='End')&&replay.frames.length>1){e.preventDefault();applyReplayFrame(e.key==='Home'?0:replay.frames.length-1)}})}
 phoneQ.addEventListener?.('change',placeScrub);

 canvas.addEventListener('wheel',e=>{e.preventDefault();userCamera();const p=screenPoint(e);zoomAt(e.deltaY<0?1.12:.89,p.px,p.py)},{passive:false});
 canvas.addEventListener('dblclick',e=>{e.preventDefault();userCamera();fitWorld()});
 canvas.addEventListener('pointerdown',e=>{try{canvas.setPointerCapture(e.pointerId)}catch{}const p=screenPoint(e);pointers.set(e.pointerId,{x:p.px,y:p.py});if(pointers.size===1){drag={id:e.pointerId,startX:p.px,startY:p.py,panX:view.targetPanX,panY:view.targetPanY,moved:false};pinch=null}else if(pointers.size===2){const ps=[...pointers.values()];pinch={distance:Math.max(1,Math.hypot(ps[1].x-ps[0].x,ps[1].y-ps[0].y)),zoom:view.targetZoom,panX:view.targetPanX,panY:view.targetPanY,cx:(ps[0].x+ps[1].x)/2,cy:(ps[0].y+ps[1].y)/2};drag=null}});
 canvas.addEventListener('pointermove',e=>{updateHover(e);if(!pointers.has(e.pointerId))return;const p=screenPoint(e);pointers.set(e.pointerId,{x:p.px,y:p.py});
  if(pointers.size===2&&pinch){userCamera();const ps=[...pointers.values()],dist=Math.max(1,Math.hypot(ps[1].x-ps[0].x,ps[1].y-ps[0].y)),cx=(ps[0].x+ps[1].x)/2,cy=(ps[0].y+ps[1].y)/2,nz=clamp(pinch.zoom*dist/pinch.distance,1,ZMAX),wx=(pinch.cx-pinch.panX)/sc(pinch.zoom),wy=(pinch.cy-pinch.panY)/sc(pinch.zoom);view.targetZoom=nz;view.targetPanX=cx-wx*sc(nz);view.targetPanY=cy-wy*sc(nz);limitTargetPan();syncZoomLabel();return}
  if(!drag||drag.id!==e.pointerId)return;const dx=p.px-drag.startX,dy=p.py-drag.startY;if(Math.abs(dx)+Math.abs(dy)>4){drag.moved=true;userCamera()}view.targetPanX=drag.panX+dx;view.targetPanY=drag.panY+dy;limitTargetPan()});
 // A tap selects; two taps in quick succession fit the city (touch has no double-click).
 canvas.addEventListener('pointerup',e=>{const wasSingle=pointers.size===1,moved=drag?.moved||false;pointers.delete(e.pointerId);if(wasSingle&&!moved){if(e.pointerType==='touch'&&e.timeStamp-lastTap<320){lastTap=0;userCamera();fitWorld()}else{lastTap=e.timeStamp;selectAt(e)}}if(pointers.size===1){const[id,p]=[...pointers.entries()][0];drag={id,startX:p.x,startY:p.y,panX:view.targetPanX,panY:view.targetPanY,moved:true}}else drag=null;if(pointers.size<2)pinch=null});
 canvas.addEventListener('pointercancel',e=>{pointers.delete(e.pointerId);drag=null;if(pointers.size<2)pinch=null});canvas.addEventListener('pointerleave',()=>{const t=$('#awcTooltip');if(t)t.hidden=true});
 canvas.addEventListener('keydown',e=>{if(['+','=','-','0'].includes(e.key))userCamera();if(e.key==='+'||e.key==='=')zoomAt(1.2);if(e.key==='-')zoomAt(.84);if(e.key==='0')fitWorld();if(e.key==='f')toggleFollow();if(e.key==='a')focusActive();if(e.key==='t')toggleExpanded();if(e.key==='Enter'&&hovered){selected=hovered;syncSelection()}});document.addEventListener('keydown',e=>{if(e.key==='Escape')exitExpanded()});
 // The Agents panel answers our select event with a focus event; don't echo it back as another select.
 window.addEventListener('localai:agentworld-focus',e=>{externalFocus=true;try{focusWorker(e.detail?.workerId)}finally{externalFocus=false}});
 if('ResizeObserver' in window)new ResizeObserver(resize).observe($('.awc__mapWrap',root));window.addEventListener('resize',resize);
 window.LocalAIAgentWorld={camera:()=>({zoom:view.targetZoom,panX:view.targetPanX,panY:view.targetPanY,shown:{zoom:view.zoom,panX:view.panX,panY:view.panY},...cam}),avatar,following:()=>display.follow,follow:on=>toggleFollow(on),demo:()=>{startDemo();syncDemoControls()},demoStep:()=>stepDemo(),busy:()=>demo.active||replay.active,demoing:()=>demo.active,demoStory:()=>demo.active?{...demoMission(),timeline:demo.log.slice()}:null,live:()=>{if(demo.active)returnLive()},display:()=>({...display}),view:k=>k==='speed'?cycleReplaySpeed():k==='theater'?toggleExpanded():k==='fit'?(userCamera(),fitWorld()):toggleDisplay(k),walking:()=>[...agents.values()].filter(workerIsMoving).length,names:()=>[...agents.values()].map(a=>a.name),
  addLayer,grid:{w:COLS,h:ROWS,tile:T},
  moments:()=>({flags:[...agents.values()].filter(a=>a.state==='complete').map(a=>a.id),warnings:[...agents.values()].filter(a=>a.state==='error'||a.state==='blocked').map(a=>a.id),fireworks:celebrationUntil>now()})};
 // __awcSim (tests): put a worker somewhere still, or a car somewhere on its street, in world pixels.
 try{if(localStorage.getItem('localai.debug')==='1'){window.__awcLayout=layout;window.__awcSim={sky(u){skyU=u},put(id,x,y){const a=agents.get(id);if(a){a.x=a.tx=x;a.y=a.ty=y;a.path=[];a.pathI=0;a.onSite=false}},car(i,x,y){const c=traffic[i];if(c){c.x=x;c.y=y;c.go=1}},
  // the walk a worker would take to a zone (inside: to a desk; else to a spot on its apron), from where it stands now
  // or, given `from`, from its desk inside that district. Nothing moves.
  route(id,zone,inside,from){let a=agents.get(id);if(!a)return null;if(from){const d=workerTarget({id,state:'running'},from);a={...a,x:d.x,y:d.y,inside:true,insideZone:from}}const t=workerTarget({id,state:inside?'running':'complete'},zone);return{inside:!!(a.inside&&a.insideZone),from:a.inside?a.insideZone:a.zone,door:a.inside&&a.insideZone?districtDoor(a.insideZone):null,points:[{x:a.x,y:a.y},...routeToTarget(a,t,zone)]}}}}}catch{}
 document.body.classList.add('agent-world-city-ready');buildRoads();plantScenery();seedAmbient();syncDemoControls();syncHud();resize();start();bootstrap()
}
const IDLE=[['router','Team lead'],['ux_analyst','UX Analyst'],['documentation','Documentation Agent'],['research_agent','Research Agent'],['engineer','Engineer']];
function idleCrew(){if(current||agents.size)return;for(const[id,name]of IDLE)ensureAgent({id,name,state:'pending'})}
// Zebra crossings (drawn in drawGroundStatic) as world boxes, with the axis of the street they cross: cars on that axis
// slow and stop short of one while a worker is on it or about to step on it, then pull away again.
const CROSSINGS=[13,25].flatMap(cx=>[...[12,15].map(ty=>({x:cx*T,y:ty*T,w:2*T,h:T,axis:'y'})),...[cx-1,cx+2].map(tx=>({x:tx*T,y:13*T,w:T,h:2*T,axis:'x'}))]);
function carGo(c,dt){
 let go=1;const X=c.axis==='x',pos=X?c.x:c.y,lane=X?c.y:c.x,front=pos+c.dir*7;
 for(const z of CROSSINGS){
  if(z.axis!==c.axis)continue;const lo=X?z.x:z.y,hi=lo+(X?z.w:z.h),l0=X?z.y:z.x,l1=l0+(X?z.h:z.w);if(lane<l0||lane>l1)continue;
  const gap=c.dir>0?lo-front:front-hi;if(gap<-2||gap>56)continue;
  if([...agents.values()].some(a=>a.x>z.x-12&&a.x<z.x+z.w+12&&a.y>z.y-12&&a.y<z.y+z.h+12))go=Math.min(go,gap<=6?0:clamp((gap-6)/40,.25,1))
 }
 // brake at once, pull away over about a second
 return go<(c.go??1)?go:Math.min(go,(c.go??1)+dt)
}
function seedAmbient(){traffic=[{x:2*T,y:13.5*T,v:28,axis:'x',dir:1,color:'#6aaeff'},{x:36*T,y:14.5*T,v:23,axis:'x',dir:-1,color:'#ffc56b'},{x:25.5*T,y:3*T,v:20,axis:'y',dir:1,color:'#c18cff'},{x:13.5*T,y:21*T,v:18,axis:'y',dir:-1,color:'#75dfa2'},{x:30*T,y:23.5*T,v:22,axis:'x',dir:-1,color:'#ff8494'},{x:3.5*T,y:8*T,v:17,axis:'y',dir:1,color:'#e9eef3'}];clouds=[{x:160,y:80,s:1.1},{x:880,y:130,s:.8},{x:560,y:40,s:.6}]}
function update(dt,ts){
 if(display.follow&&!drag&&!pointers.size){const f=agents.get(focusId),a=f&&f.state!=='pending'?f:[...agents.values()].find(q=>q.state==='running');if(a){view.targetZoom=Math.max(view.targetZoom,1.7);view.targetPanX=cam.w/2-a.x*sc(view.targetZoom);view.targetPanY=cam.h/2-a.y*sc(view.targetZoom);limitTargetPan();const zl=Math.round(view.targetZoom*100);if(zl!==update.zl){update.zl=zl;syncZoomLabel()}}}
 const k=reduced?1:Math.min(1,dt*4);view.zoom+=(view.targetZoom-view.zoom)*k;view.panX+=(view.targetPanX-view.panX)*k;view.panY+=(view.targetPanY-view.panY)*k;
 // fireworks over whatever part of the city is on screen, two colours a burst
 if(celebrationUntil>ts&&ts-(update.lastBurst||0)>320){update.lastBurst=ts;const v0=viewBox(),cx=v0.x+v0.w*(.12+.76*Math.random()),cy=v0.y+v0.h*(.08+.36*Math.random()),P=['#75dfa2','#71b7ff','#f5c04f','#ff8494','#c498ff','#ffffff'],c=P[Math.floor(Math.random()*6)],c2=P[Math.floor(Math.random()*6)];for(let i=0;i<32;i++){const r=i/32*Math.PI*2+Math.random()*.2,v=(i%2?70:110)+Math.random()*30;sparks.push({x:cx,y:cy,vx:Math.cos(r)*v,vy:Math.sin(r)*v-30,life:1+Math.random()*.6,color:i%2?c2:c,size:i%2?2:3})}}
 for(const f of confetti){f.y+=f.vy*dt;f.x+=Math.sin(ts/300+f.p)*22*dt;f.life-=dt}confetti=confetti.filter(f=>f.life>0);
 // birds cross the sky by day, a flock every half minute or so
 if(!reduced&&!display.night&&ts>(update.nextBirds??4000)){update.nextBirds=ts+24000+Math.random()*14000;birds.push({x:-80,y:140+Math.random()*320,n:4+Math.floor(Math.random()*3)})}
 for(const b of birds){b.x+=44*dt;b.y-=8*dt}birds=birds.filter(b=>b.x<W+120&&!reduced&&!display.night);
 // the spotlight drifts to the busy district (or a selected one); with nothing busy it rests on the middle, softer
 let fz=selected?.type==='district'?selected.id:agents.get(focusId)?.state==='running'?agents.get(focusId).zone:'';if(!fz)for(const a of agents.values())if(a.state==='running'){fz=a.zone;break}const fd=DISTRICTS[fz],e=reduced?1:Math.min(1,dt*1.6);
 spot.x+=((fd?(fd.x+fd.w/2)*T:W/2)-spot.x)*e;spot.y+=((fd?(fd.y+fd.h/2)*T:H*.55)-spot.y)*e;spot.a+=((fd?1:.5)-spot.a)*e;
 for(const a of agents.values()){
  const moving=workerIsMoving(a),running=a.state==='running'&&moving;
  a.motion=running?'running':moving?'walking':a.state==='running'?'working':'idle';
  if(!moving)continue;
  const p=a.path[a.pathI],dx=p.x-a.x,dy=p.y-a.y,d=Math.hypot(dx,dy);
  if(d<3){a.pathI++;if(a.pathI>=a.path.length){a.inside=!!a.targetInside;a.insideZone=a.inside?a.zone:null;a.transition=a.inside?'working':'idle';a.motion=a.state==='running'?'working':'idle';a.arrivedAt=ts;spawnSpark(a.x,a.y,a.inside?'#71b7ff':'#f5c04f',5)}continue}
  a.dir=dx<0?-1:1;
  const base=running?150:64,arrival=a.pathI>=a.path.length-1?clamp(d/42,.45,1):1,speed=base*arrival;
  a.x+=dx/d*speed*dt;a.y+=dy/d*speed*dt;
  spawnRunDust(a,ts,running)
 }
 for(const p of packets){if(p.done||!p.path[p.i])continue;const t=p.path[p.i],dx=t.x-p.x,dy=t.y-p.y,d=Math.hypot(dx,dy);if(d<3){p.i++;if(p.i>=p.path.length){p.done=true;spawnSpark(p.x,p.y,p.color,8);if(p.label==='HANDOFF')pulses.push({x:p.x,y:p.y,t:ts})}continue}p.x+=dx/d*150*dt;p.y+=dy/d*150*dt}packets=packets.filter(p=>!p.done);pulses=pulses.filter(q=>ts-q.t<(q.big?1100:700));
 updateConstruction(dt,ts);updateCrew(dt);
 if(reduced){sparks=[];dust=[];confetti=[];arcs=[]}
 for(const s of sparks){s.x+=s.vx*dt;s.y+=s.vy*dt;s.vy+=90*dt;s.life-=dt}sparks=sparks.filter(s=>s.life>0);for(const d of dust){d.x+=d.vx*dt;d.y+=d.vy*dt;d.r+=dt*5;d.life-=dt}dust=dust.filter(d=>d.life>0);
 for(const c of traffic){c.go=carGo(c,dt);const v=c.v*c.dir*c.go*dt;if(c.axis==='x'){c.x+=v;if(c.x>38*T)c.x=2*T;if(c.x<2*T)c.x=38*T}else{c.y+=v;if(c.y>23*T)c.y=3*T;if(c.y<3*T)c.y=23*T}}
 if(demo.active&&demo.running&&!demo.paused&&!reduced&&ts-demo.lastAdvance>3200/demo.speed){if(demo.stage<DEMO_STAGES.length-1){demo.stage++;applyDemo();recordReplayFrame('demo');demo.lastAdvance=ts}else demo.running=false;syncDemoControls()}
 if(replay.active&&replay.playing&&ts-replay.lastStep>1200/replay.speed){if(replay.index<replay.frames.length-1){replay.index++;const f=replay.frames[replay.index];agents.clear();artifacts=[];packets=[];sparks=[];dust=[];current=JSON.parse(JSON.stringify(f.mission));sourceType='replay';current.workers.forEach(ensureAgent);selected=f.workerId?{type:'agent',id:String(f.workerId).split(',')[0]}:selected;syncHud();syncSelection();replay.lastStep=ts;syncReplay()}else{replay.playing=false;syncReplay();sayReplay('Replay finished')}}
}
function px(x,y,w,h,c){ctx.fillStyle=c;ctx.fillRect(Math.round(x),Math.round(y),Math.round(w),Math.round(h))}
function pathPoly(points,fill){ctx.fillStyle=fill;ctx.beginPath();ctx.moveTo(points[0][0],points[0][1]);for(let i=1;i<points.length;i++)ctx.lineTo(points[i][0],points[i][1]);ctx.closePath();ctx.fill()}
// Text is drawn in device pixels at a whole-pixel size and position (fk = device px per world px this frame), so it
// stays crisp at any zoom and only a handful of font strings are ever parsed.
let fk=1;const fonts={},font=n=>fonts[n]||(fonts[n]='800 '+n+'px ui-monospace,monospace');
function txt(t,x,y,c='#d9e7f4',size=11,align='center'){ctx.save();ctx.setTransform(1,0,0,1,0,0);ctx.fillStyle=c;ctx.font=font(Math.max(1,Math.round(size*fk)));ctx.textAlign=align;ctx.textBaseline='middle';ctx.fillText(t,Math.round(cam.dpr*view.panX+x*fk),Math.round(cam.dpr*view.panY+y*fk));ctx.restore()}
// ---- Layers ---------------------------------------------------------------------------------------------------
// LocalAIAgentWorld.addLayer({reserve,ground,draw,hit,rows,open}) for the on-demand modules: see app/public/aw/kit.js.
const reserved=(x,y)=>layers.some(l=>l.reserve?.some(r=>x>=r.x&&x<r.x+r.w&&y>=r.y&&y<r.y+r.h)),env=()=>({night:display.night,reduced});
function eachLayer(f){for(const l of layers){ctx.save();try{f(l)}catch{}ctx.restore()}}
function layerSig(){let s='';for(const l of layers)if(l.ground)try{s+='|'+l.ground.sig()}catch{}return s}
function reLayer(l){if(l.reserve?.length){buildRoads();plantScenery();flowPaths.clear()}syncLayerRows();paint()}
function addLayer(l){layers.push(l);reLayer(l);return{refresh(){syncLayerRows();paint()},remove(){const i=layers.indexOf(l);if(i>=0){layers.splice(i,1);reLayer(l)}}}}
function loadMods(){if(awMods)return;awMods=true;for(const m of AW_MODS){const s=document.createElement('script');s.src='/aw/'+m+'.js';s.async=false;document.head.append(s)}}
function syncLayerRows(){
 const crew=$('#awcRoster')?.closest('.aw-crew'),rows=[];if(!crew)return;let s=$('#awServices');
 layers.forEach((l,i)=>{let r=[];try{r=l.rows?.()||[]}catch{}for(const it of r)rows.push({l,it,k:i+':'+it.id})});
 if(!s){if(!rows.length)return;s=document.createElement('section');s.className='ui-section aw-crew aw-services';s.id='awServices';s.setAttribute('aria-labelledby','awServicesTitle');s.innerHTML='<h2 id="awServicesTitle">City services</h2><div id="awcLayerRows" class="aw-crew__rows" role="list"></div>';(crew.parentElement?.querySelector(':scope>.aw-story-box')||crew).after(s)}
 const list=$('#awcLayerRows',s),had=document.activeElement?.dataset?.awcLayer;s.hidden=!rows.length;
 // A service row: its name and detail on the left, its state on the right (A7 P3). The state is the layer's own word, with
 // no colour the reading doesn't give.
 list.innerHTML=rows.map(r=>{const d=String(r.it.detail||''),i=d.indexOf(' · '),state=i>0?d.slice(0,i):d,more=i>0?d.slice(i+3):'';return `<div role="listitem"><button type="button" class="awc__rosterItem ui-row ui-row--lamp" data-awc-layer="${esc(r.k)}"><span class="awc__rosterText"><strong>${esc(r.it.label)}</strong>${more?`<span>${esc(more)}</span>`:''}</span><span class="aw-row__state">${esc(state)}</span></button></div>`}).join('');window.dispatchEvent(new Event('localai:agentworld-services'));
 list.querySelectorAll('button').forEach((b,i)=>{b.onclick=()=>{try{rows[i].l.open?.(rows[i].it)}catch{}};if(had&&b.dataset.awcLayer===had)b.focus()})
}
// ---- Ground ----------------------------------------------------------------------------------------------------
// Everything that doesn't move is drawn once into groundCache (per scale and day/night): grass, water, streets with
// sidewalks and zebra crossings, lamp posts (lit at night), benches and planters. Only the trees are drawn each frame,
// one sprite each, so they can sway. Light comes from the top left, so shadows fall down and to the right.
const inDistrict=(x,y,m=0)=>Object.values(DISTRICTS).some(d=>x>=d.x-m&&x<d.x+d.w+m&&y>=d.y-m&&y<d.y+d.h+m);
const wh=(a,b,c=0)=>((a*73856093)^(b*19349663)^(c*83492791))>>>0;
let trees=[],lamps=[];
function plantScenery(){
 trees=[];lamps=[];
 for(let y=3;y<ROWS;y++)for(let x=1;x<COLS-1;x++){
  if(roads.has(key(x,y))||inDistrict(x,y,1)||reserved(x,y))continue;const h=wh(x,y,7)%100,near=[[1,0],[-1,0],[0,1],[0,-1]].some(([a,b])=>roads.has(key(x+a,y+b)));
  if(h<(near?12:46))trees.push([(x+.5)*T+(h%7)*2-6,(y+.5)*T+(h%5)*2-4,h%3,h<20])
 }
 roads.forEach(k=>{const[x,y]=k.split(',').map(Number);if((x+y)%5)return;for(const[a,b]of[[0,-1],[-1,0]])if(!roads.has(key(x+a,y+b))&&!inDistrict(x+a,y+b)&&!reserved(x+a,y+b)){lamps.push(a?[x*T-4,(y+.5)*T]:[(x+.5)*T,y*T-4]);break}})
}
// The ground is cached at 1× or 2× the world's size (2× once the city is drawn bigger than 1.2 device pixels per world
// pixel) and copied each frame: nearest-neighbour when enlarged, so the pixel art stays crisp.
function drawGround(ts){
 const q=sc(view.zoom)*cam.dpr>1.2?2:1,k=q+(display.night?'n':'d')+layerSig();
 if(groundKey!==k){const c=groundCache||document.createElement('canvas'),g=(c.width=W*q,c.height=H*q,c.getContext('2d'));if(g){const prev=ctx;ctx=g;ctx.setTransform(q,0,0,q,0,0);drawGroundStatic();ctx=prev;groundCache=c;groundKey=k}}
 if(groundKey===k){ctx.imageSmoothingEnabled=sc(view.zoom)*cam.dpr<q;ctx.drawImage(groundCache,0,0,W,H);ctx.imageSmoothingEnabled=false}else drawGroundStatic();
 for(const[x,y,s,b]of trees)drawTree(x,y,ts,s,b)
}
function drawGroundStatic(){
 const N=display.night,G=N?['#0b1e1c','#0c221f','#0e2622']:['#2a6340','#2e6c44','#33764a'],tuft=N?'#17382c':'#4a9a5c',fl=['#f2d06b','#f49ab8','#ffb46b','#b9a6ff'];
 // grass: broad soft patches, mown stripes, speckle, tufts and the odd clump of flowers
 for(let y=0;y<H;y+=T)for(let x=0;x<W;x+=T){const n=Math.sin(x*.009+y*.004)+Math.sin(y*.012-x*.003),h=wh(x,y);px(x,y,T,T,G[n<-.5?0:n<.6?1:2]);if((x/T)&1)px(x,y,T,T,N?'rgba(255,255,255,.012)':'rgba(255,250,210,.03)');
  for(let i=0;i<4;i++){const q=wh(x,y,i);px(x+q%30,y+(q>>>5)%30,2,2,i&1?'rgba(0,0,0,.08)':'rgba(255,255,220,.06)')}
  if(h%13===0){px(x+8+h%14,y+10+h%11,2,4,tuft);px(x+11+h%14,y+12+h%11,2,2,tuft)}if(!N&&h%29===0)for(let i=0;i<4;i++)px(x+12+(h>>>i)%7,y+12+(h>>>(i+3))%6,2,2,fl[(h>>>9)%4])}
 // water / edge
 pathPoly([[0,0],[W,0],[W,56],[1010,74],[820,48],[620,65],[420,45],[180,70],[0,52]],N?'#071a27':'#17506a');
 ctx.strokeStyle=N?'#0c3248':'#3a95b8';ctx.lineWidth=3;ctx.beginPath();ctx.moveTo(0,52);ctx.bezierCurveTo(260,78,420,37,640,60);ctx.bezierCurveTo(860,82,1020,45,W,58);ctx.stroke();
 for(let i=0;i<26;i++){const q=wh(i,3,9);px(q%W,6+(q>>>11)%34,8+q%14,1,N?'rgba(160,200,255,.1)':'rgba(220,245,255,.16)')}
 if(N){for(let i=0;i<40;i++){const q=wh(i,8,4);px(q%W,6+(q>>>9)%38,1,1,'rgba(225,236,255,'+(.25+(q>>>3)%5*.1)+')')}for(let i=0;i<9;i++){const w=12+(i*7)%13;px(W*.84-w/2+(i%3-1)*2,8+i*5,w,1.5,'rgba(220,232,255,.3)')}}
 // streets, with a sidewalk and kerb wherever a street meets grass
 const walk=N?'#2a3135':'#8a8778',kerb=N?'#1b2226':'#615f55';
 roads.forEach(k=>{const[x,y]=k.split(',').map(Number);px(x*T,y*T,T,T,N?'#1c2630':'#333e4a');for(let i=0;i<5;i++){const q=wh(x,y,i+3);px(x*T+q%31,y*T+(q>>>5)%31,1,1,i&1?'rgba(0,0,0,.18)':'rgba(255,255,255,.07)')}if(wh(x,y,2)%61===0){px(x*T+10,y*T+12,10,8,'rgba(0,0,0,.28)');px(x*T+11,y*T+13,8,1,'rgba(255,255,255,.08)')}});
 roads.forEach(k=>{const[x,y]=k.split(',').map(Number),X=x*T,Y=y*T;
  if(!roads.has(key(x,y-1))){px(X,Y-6,T,6,walk);px(X,Y-1,T,1,kerb);px(X+15,Y-6,1,5,kerb)}if(!roads.has(key(x,y+1))){px(X,Y+T,T,6,walk);px(X,Y+T,T,1,kerb);px(X+15,Y+T+1,1,5,kerb)}
  if(!roads.has(key(x-1,y))){px(X-6,Y,6,T,walk);px(X-1,Y,1,T,kerb);px(X-6,Y+15,5,1,kerb)}if(!roads.has(key(x+1,y))){px(X+T,Y,6,T,walk);px(X+T,Y,1,T,kerb);px(X+T+1,Y+15,5,1,kerb)}});
 for(let x=0;x<COLS;x++){if(roads.has(key(x,13)))px(x*T+8,13*T+31,16,2,'#d6ab52')}
 for(let y=0;y<ROWS;y++){if(roads.has(key(13,y)))px(13*T+31,y*T+8,2,16,'#d6ab52');if(roads.has(key(25,y)))px(25*T+31,y*T+8,2,16,'#d6ab52')}
 // zebra crossings on every street leading into the big junctions
 const zebra=N?'#59636b':'#c9cec8';
 for(const cx of[13,25]){for(const ty of[12,15])for(let i=0;i<6;i++)px(cx*T+4+i*10,ty*T+6,5,20,zebra);for(const tx of[cx-1,cx+2])for(let i=0;i<6;i++)px(tx*T+6,13*T+4+i*10,20,5,zebra)}
 // plaza
 px(16*T,11*T,9*T,5*T,N?'#3f443f':'#746f59');for(let i=0;i<18;i++)px(16*T+(i%6)*T/1.5+9,11*T+Math.floor(i/6)*T/1.5+10,4,4,N?'#545a54':'#999078');
 for(const[id,d]of Object.entries(DISTRICTS)){drawDistrictScene(id,d,0,true);if(N)spill(id+'g',d,.16,N)}
 // lamp posts: a pool of light under each at night
 for(const[x,y]of lamps){if(N){const g=ctx.createRadialGradient(x,y+2,2,x,y+2,30);g.addColorStop(0,'rgba(255,214,140,.32)');g.addColorStop(1,'rgba(255,214,140,0)');ctx.fillStyle=g;ctx.fillRect(x-30,y-28,60,60)}px(x+1,y-1,4,2,'rgba(0,0,0,.3)');px(x-1,y-20,2,20,'#3a434b');px(x-1,y-20,7,2,'#3a434b');px(x+3,y-19,4,3,N?'#fff1c2':'#c9d2da');if(N){const b=ctx.createRadialGradient(x+5,y-17,0,x+5,y-17,9);b.addColorStop(0,'rgba(255,236,180,.55)');b.addColorStop(1,'rgba(255,236,180,0)');ctx.fillStyle=b;ctx.fillRect(x-4,y-26,18,18)}}
 eachLayer(l=>l.ground?.paint(ctx,env()));
 light()
}
// Trees: three shapes in two sizes, drawn once per shape into a sprite (with the shadow) and swayed a pixel.
const treeSprites=new Map();
function treeSprite(s,b){
 const k=s+'.'+b+display.night;if(treeSprites.has(k))return treeSprites.get(k);const c=document.createElement('canvas'),g=c.getContext('2d'),N=display.night,dk=N?'#123d2a':'#1f6a3a',md=N?'#185034':'#2c8a4c',lt=N?'#1f5d3d':'#4cb466';
 c.width=c.height=64;g.scale(2,2);const o=(cx,cy,r,f)=>{g.fillStyle=f;g.beginPath();g.arc(cx,cy,r,0,7);g.fill()};
 g.fillStyle='rgba(0,0,0,.25)';g.beginPath();g.ellipse(20,27,10,4,0,0,7);g.fill();g.fillStyle='#4d3522';g.fillRect(14,17,4,11);
 if(s===0){o(16,12,10,dk);o(14,10,8,md);o(12,8,4,lt)}
 else if(s===1){for(let i=0;i<3;i++){g.fillStyle=i?md:dk;g.beginPath();g.moveTo(16,1+i*6);g.lineTo(26-i*2,14+i*4);g.lineTo(6+i*2,14+i*4);g.fill()}g.fillStyle=lt;g.fillRect(12,8,3,3)}
 else{o(10,14,7,dk);o(22,14,7,dk);o(16,8,8,md);o(13,6,4,lt);o(8,12,3,lt)}
 const r={c,z:b?1:.72};treeSprites.set(k,r);return r
}
function drawTree(x,y,ts,s=0,b=1){const t=treeSprite(s,b),sz=32*t.z,sway=reduced?0:Math.round(Math.sin(ts/900+x*.05));ctx.drawImage(t.c,Math.round(x-sz/2)+sway,Math.round(y-sz*.8),sz,sz)}
// District aprons: a path to the door, planters either side of it, benches, and each district's yard props. The still
// parts go into the ground cache (still = true); the few lights that pulse are drawn each frame.
function drawDistrictScene(id,d,ts,still){
 const x=d.x*T,y=d.y*T,w=d.w*T,h=d.h*T,pulse=(Math.sin(ts/420)+1)/2,N=display.night;
 if(!still){
  if(id==='validation'){ctx.save();ctx.globalAlpha=.18+.12*pulse;ctx.fillStyle='#75dfa2';ctx.fillRect(x+8,y+18,w-16,4);ctx.restore()}
  else if(id==='repair'){ctx.fillStyle='rgba(255,115,131,'+(.28+.25*pulse)+')';ctx.beginPath();ctx.arc(x+w+16,y+18,8,0,Math.PI*2);ctx.fill()}
  return
 }
 px(x+w*.32,y+h+8,w*.36,14,N?'#2a3337':'#7a786c');px(x+w/2-3,y+h,6,24,N?'#3c4547':'#9a9583');
 for(const s of[-1,1]){const px0=x+w/2+s*16-4;px(px0,y+h+2,8,6,'#5b4632');ctx.fillStyle=N?'#18452f':'#2d7a49';ctx.beginPath();ctx.arc(px0+4,y+h,5,0,7);ctx.fill();px(x+w/2+s*(w*.3)-8,y+h+30,16,3,'#7a5a3a');px(x+w/2+s*(w*.3)-7,y+h+33,2,3,'#4a3828');px(x+w/2+s*(w*.3)+5,y+h+33,2,3,'#4a3828')}
 if(id==='command'){for(const dx of[-34,28]){px(x+w/2+dx,y+h+27,6,18,'#55432d');px(x+w/2+dx-6,y+h+23,18,5,'#6e5a3d')}}
 else if(id==='ux'){px(x-24,y+24,18,54,'#254b55');px(x-21,y+28,12,18,'#59e2ed');px(x-21,y+51,12,18,'#315f69')}
 else if(id==='docs'){for(let i=0;i<4;i++){px(x+w+10,y+18+i*20,22,14,'#493f5a');px(x+w+13,y+21+i*20,4,8,'#c498ff');px(x+w+20,y+21+i*20,3,8,'#8db7ff')}px(x-26,y+h-22,20,14,'#d8dde3');px(x-24,y+h-26,16,4,'#f4f1e6');px(x-23,y+h-16,14,2,'#3a4048')}
 else if(id==='engineering'){px(x-30,y+h-20,26,18,'#5d4a32');px(x-27,y+h-17,20,4,'#ffb86a');for(let i=0;i<3;i++){px(x+18+i*30,y+h+27,22,8,'#54442f');px(x+22+i*30,y+h+20,14,7,'#8c744e')}}
 else if(id==='validation'){for(let i=0;i<3;i++){const gx=x+18+i*38;px(gx,y+h+22,28,4,'#75dfa2');px(gx,y+h+8,3,18,'#486c59');px(gx+25,y+h+8,3,18,'#486c59')}}
 else if(id==='models'){for(let i=0;i<4;i++){const sx=x+12+i*42;px(sx,y+h+20,28,22,'#182838');px(sx+4,y+h+24,20,3,'#ff8494');px(sx+4,y+h+31,20,3,'#71b7ff')}}
 else if(id==='repair'){for(let i=0;i<7;i++)px(x-12+i*16,y+h+20,10,5,i%2?'#1e2024':'#ffb23d');px(x+w+14,y+2,4,16,'#6c3940')}
}
function drawInterior(id,d,ts){
 const workers=[...agents.values()].filter(a=>a.inside&&a.insideZone===id&&!a.onSite),active=workers.length>0;if(!active)return;
 const x=d.x*T,y=d.y*T,w=d.w*T,h=d.h*T,pulse=(Math.sin(ts/220)+1)/2;
 ctx.save();const lvl=buildLevel(id);if(lvl<.995){ctx.beginPath();ctx.rect(x-20,y+h-h*lvl,w+40,h);ctx.clip()}ctx.globalAlpha=.96;px(x+8,y+24,w-16,h-36,display.night?'#0c1720':'#15232b');ctx.globalAlpha=1;
 // floor grid and role stations
 ctx.strokeStyle='rgba(255,255,255,.055)';ctx.lineWidth=1;for(let xx=x+16;xx<x+w-14;xx+=22){ctx.beginPath();ctx.moveTo(xx,y+28);ctx.lineTo(xx,y+h-16);ctx.stroke()}
 for(let yy=y+34;yy<y+h-18;yy+=20){ctx.beginPath();ctx.moveTo(x+12,yy);ctx.lineTo(x+w-12,yy);ctx.stroke()}
 const stations=workers.map(a=>({a,x:a.tx,y:a.ty}));for(const s of stations){px(s.x-15,s.y+12,30,6,'#324150');px(s.x-12,s.y+5,24,8,'#1c2a35');px(s.x-8,s.y+1,16,5,roleStyle(s.a).accent);if(s.a.state==='running'){ctx.strokeStyle=roleStyle(s.a).accent;ctx.globalAlpha=.35+.3*pulse;ctx.strokeRect(s.x-18,s.y-22,36,43);ctx.globalAlpha=1}}
 const door=districtDoor(id);px(door.inside.x-10,door.inside.y-5,20,9,'#09121a');ctx.strokeStyle=d.accent;ctx.strokeRect(door.inside.x-11,door.inside.y-6,22,11);
 ctx.restore()
}

function districtWorkers(id){return current?.workers?.filter(q=>zoneForWorker(q)===id)||[]}
// ---- Construction: buildings rise with their district's progress ---------------------------------------
// Each district with crew has a build level (0 = foundation, 1 = finished). It eases toward the real progress
// and creeps upward while a worker is running, so you can watch floors go up. Districts without crew are
// finished buildings. Failed or blocked districts show damage and a repair crew instead.
const build={};let buildMission='';
function buildState(id){return build[id]||(build[id]={level:.12,topped:0,placed:-1,lastSpark:0})}
function districtFlags(id){const w=districtWorkers(id);return{workers:w,active:w.some(q=>q.state==='running'),bad:w.some(q=>['error','blocked'].includes(q.state)),done:w.length>0&&w.every(q=>q.state==='complete')}}
function buildLevel(id){const f=districtFlags(id);return f.workers.length?buildState(id).level:1}
function updateConstruction(dt,ts){
 const key=current?.id||current?.goal||'';if(key!==buildMission){buildMission=key;for(const k of Object.keys(build))delete build[k]}
 for(const[id,d]of Object.entries(DISTRICTS)){
  const f=districtFlags(id);if(!f.workers.length)continue;const b=buildState(id);
  let target=f.done?1:.12+.83*districtProgress(id);
  if(f.active)target=Math.max(target,Math.min(.95,b.level+.035));
  b.level+=(target-b.level)*Math.min(1,dt*(f.done?1.4:.9));
  const x=d.x*T,y=d.y*T,w=d.w*T,h=d.h*T,top=y+h-h*b.level;
  if(f.active&&b.level<.995&&ts-b.lastSpark>140){b.lastSpark=ts;spawnSpark(x+10+Math.random()*(w-20),top,Math.random()<.5?'#ffd36b':'#ffffff',3)}
  if(f.done&&!b.topped&&b.level>.97){b.topped=ts;spawnSpark(x+w/2,y+4,'#3ed598',18);spawnSpark(x+w/2,y+4,'#ffb224',12)}
  if(!f.done)b.topped=0
 }
}
// Steel frame above the finished floors, plus the glowing line where new floors are being added.
function drawSkeleton(d,x,y,w,h,top,bad,ts){
 const steel=bad?'rgba(160,172,186,.55)':'rgba(255,178,36,.78)',depth=14;
 ctx.save();ctx.strokeStyle=steel;ctx.lineWidth=2;
 for(let xx=x+2;xx<=x+w;xx+=22){ctx.beginPath();ctx.moveTo(xx,top);ctx.lineTo(xx,y+8);ctx.stroke()}
 ctx.beginPath();ctx.moveTo(x+w,top);ctx.lineTo(x+w,y+8);ctx.lineTo(x+w+depth,y);ctx.lineTo(x+w+depth,Math.min(y+h-depth,top-8));ctx.stroke();
 ctx.lineWidth=1.5;for(let yy=top-18;yy>y+4;yy-=18){ctx.beginPath();ctx.moveTo(x,yy);ctx.lineTo(x+w,yy);ctx.lineTo(x+w+depth,yy-8);ctx.stroke()}
 ctx.beginPath();ctx.moveTo(x,y+8);ctx.lineTo(x+w,y+8);ctx.lineTo(x+w+depth,y);ctx.stroke();
 ctx.globalAlpha=.35;for(let xx=x+2;xx<x+w-20;xx+=44){ctx.beginPath();ctx.moveTo(xx,top);ctx.lineTo(xx+22,Math.max(y+8,top-18));ctx.stroke()}
 ctx.restore();
 const glow=.55+.45*Math.sin(ts/180);ctx.save();ctx.shadowColor=bad?'#ff6b6b':'#ffb224';ctx.shadowBlur=10*glow;px(x-2,top-2,w+4,3,bad?'#ff9b9b':'#ffd27a');ctx.restore()
}
// Tower crane that lifts steel beams from the pallet to the top of the frame.
function drawCrane(id,d,x,y,w,h,top,active,bad,ts){
 const mastX=x+w+24,base=y+h+4,jibY=y-38,jibL=x+4,jibR=mastX+30,steel=bad?'#7b5560':'#e3a22a',dark=bad?'#4d2b33':'#7a5414';
 ctx.save();
 // mast lattice
 px(mastX-4,jibY,3,base-jibY,steel);px(mastX+5,jibY,3,base-jibY,steel);ctx.strokeStyle=steel;ctx.lineWidth=1;ctx.beginPath();for(let yy=jibY;yy<base-8;yy+=10){ctx.moveTo(mastX-3,yy);ctx.lineTo(mastX+6,yy+10);ctx.moveTo(mastX+6,yy);ctx.lineTo(mastX-3,yy+10)}ctx.stroke();
 px(mastX-10,base-4,24,6,'#3b4a58');
 // jib, counter-jib, counterweight, cab, tie lines
 px(jibL,jibY-2,jibR-jibL,4,steel);px(mastX+14,jibY-1,18,9,'#55606b');px(mastX-6,jibY+3,14,10,'#203448');px(mastX-4,jibY+5,7,5,bad?'#ff6b6b':'#9fd8ff');
 ctx.strokeStyle=dark;ctx.beginPath();ctx.moveTo(mastX+1,jibY-16);ctx.lineTo(jibL+20,jibY-2);ctx.moveTo(mastX+1,jibY-16);ctx.lineTo(jibR,jibY-2);ctx.stroke();px(mastX,jibY-18,3,16,steel);
 const blink=Math.floor(ts/500)%2===0;px(mastX,jibY-22,3,3,bad?(blink?'#ff6b6b':'#4d1d22'):(blink?'#ff4d4d':'#5a1616'));
 // load cycle
 const pickX=x+w+8,P=4600,t=ts+(id.length*977),cycle=Math.floor(t/P),p=(t%P)/P,b=buildState(id);
 const targetX=x+16+((cycle*37)%Math.max(24,w-40));let tx=pickX,hy=base-10,load=false;
 if(active&&!bad){
  if(p<.2){tx=pickX;hy=jibY+12+(base-10-jibY-12)*(p/.2);load=p>.12}
  else if(p<.45){const k=(p-.2)/.25;tx=pickX+(targetX-pickX)*k;hy=base-10-(base-10-(jibY+16))*Math.min(1,k*1.6);load=true}
  else if(p<.65){const k=(p-.45)/.2;tx=targetX;hy=jibY+16+(top-6-(jibY+16))*k;load=true}
  else{const k=(p-.65)/.35;tx=targetX+(pickX-targetX)*k;hy=top-6-(top-6-(jibY+12))*Math.min(1,k*2);load=false;if(b.placed!==cycle){b.placed=cycle;spawnSpark(targetX,top-4,'#ffd36b',10);for(let i=0;i<5;i++)dust.push({x:targetX+(Math.random()-.5)*20,y:top,vx:(Math.random()-.5)*20,vy:-8,r:2,life:.5})}}
 }else{tx=mastX-26;hy=jibY+18}
 px(tx-5,jibY+1,10,4,'#2a3a49');ctx.strokeStyle='#c8d3dd';ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(tx,jibY+5);ctx.lineTo(tx,hy);ctx.stroke();px(tx-3,hy,6,4,'#f0c24a');
 if(load){px(tx-13,hy+4,26,5,steel);px(tx-13,hy+4,3,5,dark);px(tx+10,hy+4,3,5,dark);ctx.strokeStyle='rgba(200,211,221,.7)';ctx.beginPath();ctx.moveTo(tx,hy+4);ctx.lineTo(tx-10,hy+4);ctx.moveTo(tx,hy+4);ctx.lineTo(tx+10,hy+4);ctx.stroke()}
 ctx.restore()
}
// Pallets, rebar, a cement mixer and a hazard barrier beside a building under construction.
function drawMaterials(x,y,w,h,active,ts){
 const gy=y+h+4;
 for(let r=0;r<3;r++)for(let c=0;c<3-r;c++)px(x+w+4+c*5+r*2,gy-4-r*4,5,4,r%2?'#b4593f':'#c96a4a');px(x+w+2,gy,18,3,'#6b5434');
 for(let i=0;i<4;i++)px(x-34+i*2,gy-2-i,22,2,'#7d8893');
 const mx=x-24,my=gy-16,rot=active?ts/260:0;px(mx-12,my+12,26,4,'#2f3a44');ctx.save();ctx.translate(mx,my+4);ctx.rotate(-.35);ctx.fillStyle='#d9dde2';ctx.beginPath();ctx.ellipse(0,0,11,8,0,0,Math.PI*2);ctx.fill();ctx.strokeStyle='#e3a22a';ctx.lineWidth=2;for(let i=0;i<3;i++){const a=rot+i*2.1;ctx.beginPath();ctx.moveTo(Math.cos(a)*10,Math.sin(a)*6);ctx.lineTo(Math.cos(a+1)*10,Math.sin(a+1)*6);ctx.stroke()}ctx.restore();px(mx-10,my+14,4,4,'#222');px(mx+6,my+14,4,4,'#222');
 for(let i=0;i<w;i+=10)px(x+i,y+h+1,5,3,i%20?'#1b1b1b':'#ffb224');
}
// Damage on a failed district: cracked panels, smoke and sparks from the repair crew.
function drawDamage(x,y,w,h,repairing,ts){
 ctx.save();ctx.strokeStyle='rgba(10,14,20,.85)';ctx.lineWidth=2;
 for(const[cx,cy]of[[.28,.38],[.66,.55],[.45,.78]]){const ox=x+w*cx,oy=y+h*cy;ctx.beginPath();ctx.moveTo(ox-10,oy-6);ctx.lineTo(ox-3,oy);ctx.lineTo(ox-6,oy+5);ctx.lineTo(ox+4,oy+9);ctx.lineTo(ox+10,oy+4);ctx.stroke();px(ox-4,oy-1,7,6,'rgba(255,107,107,.25)')}
 for(let i=0;i<5;i++){const k=((ts/1700)+i/5)%1;ctx.globalAlpha=(1-k)*.35;ctx.fillStyle='#9aa4ae';ctx.beginPath();ctx.arc(x+w*.3+Math.sin(k*6+i)*6,y+14-k*46,4+k*9,0,Math.PI*2);ctx.fill()}
 ctx.restore();
 if(repairing&&Math.random()<.35)spawnSpark(x+w*.66,y+h*.55,Math.random()<.5?'#9fd8ff':'#ffffff',2)
}
// Green pennant on the roof once a district's work is complete.
function drawTopping(x,y,w,ts){const fx=x+w-14,fy=y-14,wave=Math.sin(ts/200)*2;px(fx,fy,2,20,'#cfd8e0');pathPoly([[fx+2,fy],[fx+16,fy+4+wave],[fx+2,fy+9]],'#3ed598')}
// ---- Buildings -------------------------------------------------------------------------------------------------
// Each district has its own silhouette and a prop that says what it does: Command Center's antenna tower and big
// status screen, UX Lab's glass front with wireframes on its screens, Documentation Studio's book-stacked windows,
// Engineering Bay's sawtooth roof and hangar door, Validation Lab's check beacon (green and blinking once it passes),
// Model Foundry's chimney and furnace, Projects Quarter's filing towers, Repair Bay's roller door (up while someone is
// being fixed). Windows light in a slowly changing pattern and glow at night; light spills onto the pavement.
function drawWindows(id,d,x,y,w,h,e,f,wall){
 const N=display.night,rate=f.active?78:f.done?58:42,lit=N?(f.active?'#ffe39a':'#ffc96b'):f.active?'#fff0c4':f.done?'#c9f2d6':'#cfe3ea',off=N?'#101d2a':'#2c4b5e',fr=shade(wall,.55),sill=shade(wall,1.3),books=['#c0563f','#d9b25e','#7aa2d6','#8fc98f'];
 for(let r=0,yy=y+28;yy<y+h-22;yy+=18,r++){if(r)px(x+2,yy-5,w-2,1,shade(wall,.82));for(let c=0,xx=x+14;xx<x+w-16;xx+=22,c++){
  px(xx-1,yy-1,12,10,fr);px(xx-1,yy+9,12,1,sill);
  if(!(wh(c+id.length*7,r,e+(c*r)%4)%100<rate)){px(xx,yy,10,8,off);if(!N){px(xx+6,yy+1,2,2,'rgba(255,255,255,.14)');px(xx+4,yy+3,2,2,'rgba(255,255,255,.08)')}continue}
  if(id==='docs'){px(xx,yy,10,8,N?'#3a2a1a':'#33424e');for(let b=0;b<4;b++)px(xx+1+b*2,yy+2+b%2,2,6-b%2,books[(b+c+r)%4]);continue}
  px(xx,yy,10,8,lit);px(xx,yy+5,10,3,'rgba(120,80,30,.12)');px(xx+4,yy,1,8,'rgba(0,0,0,.12)');if(N){ctx.globalAlpha=.16;px(xx-3,yy-3,16,14,'#ffc861');ctx.globalAlpha=1}
 }}
}
function drawRoofProps(id,d,x,y,w,wall,blink,done,ts){
 const N=display.night,A=ctx.globalAlpha;
 if(id==='command'){px(x+w*.6,y-22,w*.26,26,wall);px(x+w*.6,y-24,w*.26,4,shade(d.roof,1.2));px(x+w*.73,y-46,2,24,'#8fa3b5');px(x+w*.73-4,y-38,10,2,'#8fa3b5');px(x+w*.73-1,y-50,4,4,blink?'#71b7ff':'#23476b')}
 else if(id==='engineering')for(let xx=x+2;xx<x+w-20;xx+=26){pathPoly([[xx,y+4],[xx+24,y+4],[xx+24,y-12]],shade(d.roof,1.15));px(xx+20,y-10,3,13,'#9fd8ff')}
 else if(id==='validation'){px(x+w-20,y-18,3,18,'#486c59');const g=done?(blink?'#75dfa2':'#3c7a58'):'#2c4a3a';ctx.fillStyle=g;ctx.beginPath();ctx.arc(x+w-18,y-24,8,0,7);ctx.fill();px(x+w-23,y-24,3,2,'#0b1a12');px(x+w-20,y-23,2,2,'#0b1a12');px(x+w-18,y-27,2,4,'#0b1a12')}
 else if(id==='models'){px(x+w-48,y-34,12,40,'#4a3838');px(x+w-50,y-36,16,4,'#2a2020');ctx.globalAlpha=A*(reduced?.5:.4+.3*Math.sin(ts/120));px(x+w-46,y-35,8,2,'#ffb36b');ctx.globalAlpha=A;if(!reduced)for(let i=0;i<3;i++){const k=(ts/2400+i/3)%1;ctx.globalAlpha=A*(1-k)*.3;ctx.fillStyle='#9aa4ae';ctx.beginPath();ctx.arc(x+w-42+k*10,y-40-k*40,4+k*8,0,7);ctx.fill()}ctx.globalAlpha=A}
 else if(id==='projects')for(const tx of[x+w-96,x+w-58]){px(tx,y-30,30,36,wall);px(tx,y-33,30,4,d.roof);for(let yy=y-24;yy<y+4;yy+=7){px(tx+4,yy,22,1,shade(d.roof,.8));px(tx+13,yy+2,4,2,d.accent)}}
 else if(id==='docs'){pathPoly([[x+w-70,y+2],[x+w-40,y-18],[x+w-10,y+2]],shade(d.roof,1.15));px(x+w-46,y-8,12,8,N?'#ffd27a':'#cfe0f7')}
}
// The finished building (walls, roof, windows, doors) is painted once per look into a sprite at 2x and copied each
// frame; only what moves (screens, furnace, roller door, roof props, glow) is drawn live. The window pattern changes
// every 9 s (never with reduced motion), and with the district's busy/done state and day or night.
const facades=new Map(),spills=new Map();
// Window light on the pavement: every building's at night is in the ground cache; a busy one adds more each frame.
function spill(id,d,a,N){const x=d.x*T,y=d.y*T,w=d.w*T,h=d.h*T,gk=id+a+N;let g=spills.get(gk);if(!g){g=ctx.createRadialGradient(x+w/2,y+h+4,4,x+w/2,y+h+4,w*.62);g.addColorStop(0,(N?'rgba(255,200,110,':'rgba(255,224,150,')+a+')');g.addColorStop(1,'rgba(255,200,110,0)');spills.set(gk,g)}ctx.fillStyle=g;ctx.fillRect(x-w*.15,y+h-6,w*1.3,w*.5)}
function facade(id,d,f,wall,ts){
 const N=display.night,e=reduced?0:Math.floor(ts/9000),k=e+N+(f.active?'a':f.done?'d':''),o=facades.get(id);if(o?.k===k)return o.c;
 const c=o?.c||document.createElement('canvas'),x=d.x*T,y=d.y*T,w=d.w*T,h=d.h*T,depth=14,prev=ctx;c.width=(w+depth+12)*2;c.height=(h+4)*2;ctx=c.getContext('2d');ctx.setTransform(2,0,0,2,12-2*x,4-2*y);
 pathPoly([[x+w,y+8],[x+w+depth,y],[x+w+depth,y+h-depth],[x+w,y+h]],shade(d.roof,N?.22:.3));
 px(x,y+8,w,h-8,wall);const g=ctx.createLinearGradient(0,y+8,0,y+h);g.addColorStop(0,N?'rgba(140,170,255,.07)':'rgba(255,232,190,.16)');g.addColorStop(.45,'rgba(0,0,0,0)');g.addColorStop(1,'rgba(0,0,0,.32)');ctx.fillStyle=g;ctx.fillRect(x,y+8,w,h-8);
 px(x,y+8,2,h-8,shade(wall,1.36));px(x+w-1,y+8,1,h-8,shade(wall,1.18));px(x,y+h-6,w,6,shade(wall,.68));px(x,y+h-6,w,1,shade(wall,1.12));
 pathPoly([[x,y+8],[x+depth,y],[x+w+depth,y],[x+w,y+8]],d.roof);pathPoly([[x+5,y+7],[x+depth+2,y+2],[x+w+depth-4,y+2],[x+w-3,y+7]],shade(d.roof,.78));px(x,y+7,w,2,shade(d.roof,1.35));px(x,y+9,w,2,'rgba(0,0,0,.22)');px(x+8,y+14,w-16,4,d.accent);px(x+8,y+14,w-16,1,'rgba(255,255,255,.3)');
 if(id==='ux'){px(x+6,y+22,w-12,h-30,N?'#123039':'#2b6f7d');ctx.globalAlpha=N?.05:.12;for(let i=0;i<3;i++)pathPoly([[x+40+i*70,y+22],[x+62+i*70,y+22],[x+22+i*70,y+h-8],[x+i*70,y+h-8]],'#fff');ctx.globalAlpha=1;for(let xx=x+6;xx<x+w-6;xx+=20)px(xx,y+22,2,h-30,'#1a4650');for(let i=0;i<5;i++){const sx=x+14+i*34,s2=y+30+(i%2)*26;px(sx,s2,16,12,'#0c1a22');px(sx+2,s2+2,12,2,d.accent);px(sx+2,s2+6,5,4,'#8fb3bf');px(sx+9,s2+6,5,1,'#8fb3bf');px(sx+9,s2+8,4,1,'#8fb3bf')}}
 else drawWindows(id,d,x,y,w,h,e,f,wall);
 if(id==='engineering'){px(x+w-62,y+h-36,46,36,'#262d34');for(let yy=y+h-34;yy<y+h;yy+=5)px(x+w-60,yy,42,1,'#3a434c');px(x+w-62,y+h-38,46,3,d.accent)}
 if(id!=='repair'){const ax=x+w/2-17;px(x+w/2-22,y+h-37,44,31,id==='ux'?'#1a4650':wall);px(x+w/2-22,y+h-37,44,1,shade(wall,1.25));px(ax,y+h-29,34,6,d.accent);for(let i=0;i<34;i+=8)px(ax+i,y+h-29,4,6,'rgba(255,255,255,.35)');px(ax,y+h-23,34,2,'rgba(0,0,0,.3)');px(x+w/2-10,y+h-22,20,22,shade(wall,.6));px(x+w/2-9,y+h-21,18,21,N?'#2a2414':'#0d1720');px(x+w/2-5,y+h-17,4,4,d.accent);px(x+w/2-12,y+h-1,24,2,shade(wall,1.2))}
 light(x-6,y-2,w+depth+12,h+4);ctx=prev;facades.set(id,{k,c});return c
}
function drawBuilding(id,d,ts){
 const x=d.x*T,y=d.y*T,w=d.w*T,h=d.h*T,depth=14,f=districtFlags(id),{workers,active,bad,done}=f,selectedDistrict=selected?.type==='district'&&selected.id===id,pulse=reduced?.5:(Math.sin(ts/240)+1)/2,N=display.night,blink=reduced||Math.floor(ts/500)%2;
 const level=buildLevel(id),under=level<.995,top=y+h-h*level,sy=Math.max(y,top-8),wall=d.wall?d.wall[N?1:0]:shade(d.roof,N?.3:.42);
 // shadow, cast down and to the right; light from the windows on the pavement at night
 const K=shadowK;pathPoly([[x+w+depth,sy],[x+w+depth+30*K,sy+24*K],[x+w+depth+30*K,y+h+16*K],[x+16*K,y+h+16*K],[x,y+h]],'rgba(0,0,0,.13)');pathPoly([[x+w+depth,sy],[x+w+depth+20*K,sy+16*K],[x+w+depth+20*K,y+h+10*K],[x+10*K,y+h+10*K],[x,y+h]],'rgba(0,0,0,.22)');
 if(active)spill(id,d,N?.18:.2,N);
 ctx.save();
 px(x-4,y+h-6,w+depth+8,8,N?'#2a333b':'#59616a');
 // Only the finished floors are solid; the rest is drawn as a steel frame below.
 ctx.save();if(under){ctx.beginPath();ctx.rect(x-40,top,w+depth+80,h+80);ctx.clip()}
 const sm=ctx.imageSmoothingEnabled;ctx.imageSmoothingEnabled=fk<2;ctx.drawImage(facade(id,d,f,wall,ts),x-6,y-2,w+depth+12,h+4);ctx.imageSmoothingEnabled=sm;
 if(active&&!reduced){ctx.globalCompositeOperation='lighter';ctx.globalAlpha=(N?.1:.05)*(1+pulse);px(x,y+8,w,h-8,d.accent);ctx.globalCompositeOperation='source-over';ctx.globalAlpha=1}
 if(id==='command'){const ws=current?.workers||[],p=ws.length?Math.round(100*ws.filter(q=>q.state==='complete').length/ws.length):0,sx=x+w/2-36;px(sx,y+24,72,28,'#0a141c');px(sx+2,y+26,68,24,'#10202c');txt(ws.length?p+'%':'READY',sx+36,y+35,d.accent,10);px(sx+6,y+45,60,3,'#22384a');px(sx+6,y+45,60*p/100,3,'#75dfa2')}
 else if(id==='models'){const fl=reduced?.8:.65+.35*Math.sin(ts/90)*Math.sin(ts/53);px(x+12,y+h-26,28,16,'#2a1a14');ctx.globalAlpha=fl;px(x+14,y+h-24,24,12,'#ff9a3c');ctx.globalAlpha=1}
 else if(id==='repair'){const up=workers.length?24:0;px(x+w/2-26,y+h-32,52,32,'#141a20');if(up){ctx.globalAlpha=.6;px(x+w/2-24,y+h-10,48,10,'#ffb23d');ctx.globalAlpha=1}for(let yy=y+h-32;yy<y+h-up;yy+=4)px(x+w/2-26,yy,52,3,'#59626c')}
 ctx.restore();
 // what stands on the roof, once it's built; while it's going up, the finished silhouette shows faintly behind the
 // scaffold (a ghost of the walls and roof, its props, and a dashed outline), so the district is recognisable
 if(!under)drawRoofProps(id,d,x,y,w,wall,blink,done,ts);
 else{
  ctx.save();ctx.beginPath();ctx.rect(x-40,y-80,w+depth+80,top-y+80);ctx.clip();ctx.globalAlpha=.22;
  pathPoly([[x+w,y+8],[x+w+depth,y],[x+w+depth,y+h-depth],[x+w,y+h]],shade(d.roof,N?.22:.3));px(x,y+8,w,h-8,wall);pathPoly([[x,y+8],[x+depth,y],[x+w+depth,y],[x+w,y+8]],d.roof);
  ctx.globalAlpha=.4;drawRoofProps(id,d,x,y,w,wall,true,false,ts);
  ctx.globalAlpha=.5;ctx.strokeStyle=d.accent;ctx.lineWidth=1;ctx.setLineDash([3,3]);ctx.beginPath();ctx.moveTo(x,y+h);ctx.lineTo(x,y+8);ctx.lineTo(x+depth,y);ctx.lineTo(x+w+depth,y);ctx.lineTo(x+w+depth,y+h-depth);ctx.moveTo(x,y+8);ctx.lineTo(x+w,y+8);ctx.lineTo(x+w+depth,y);ctx.moveTo(x+w,y+8);ctx.lineTo(x+w,y+h);ctx.stroke();ctx.setLineDash([]);ctx.restore()
 }
 if(under)drawSkeleton(d,x,y,w,h,top,bad,ts);
 // Damage sits on whatever has been built so far.
 if(bad){const by=Math.max(y,top);drawDamage(x,by,w,y+h-by,workers.some(q=>q.state==='running'),ts)}
 if(done&&!under)drawTopping(x,y,w,ts);
 if(active){const o=6+3*pulse,X=x-o,Y=y-o,R=x+w+depth+o,B=y+h+6+o,l=16;ctx.strokeStyle=d.accent;ctx.lineWidth=3;ctx.globalAlpha=.6+.4*pulse;ctx.beginPath();for(const[a,b,dx,dy]of[[X,Y,1,1],[R,Y,-1,1],[X,B,1,-1],[R,B,-1,-1]]){ctx.moveTo(a+dx*l,b);ctx.lineTo(a,b);ctx.lineTo(a,b+dy*l)}ctx.stroke();ctx.globalAlpha=1}
 if(bad){ctx.strokeStyle='#ff7383';ctx.lineWidth=4;ctx.globalAlpha=.6+.4*pulse;ctx.strokeRect(x-5,y-5,w+depth+10,h+11);ctx.globalAlpha=1;px(x+w-16,y+11,10,10,pulse>.5?'#ff7383':'#6f2632')}
 if(selectedDistrict){ctx.strokeStyle='#ffffff';ctx.lineWidth=2;ctx.setLineDash([6,4]);ctx.strokeRect(x-8,y-8,w+depth+16,h+17);ctx.setLineDash([])}
 ctx.restore()
}
function districtProgress(id){
 const w=districtWorkers(id);if(!w.length)return 0;return w.reduce((n,q)=>n+(q.state==='complete'?1:q.state==='running'?.55:q.state==='blocked'?.2:0),0)/w.length
}
function drawWorksite(id,d,ts){
 const workers=districtWorkers(id),active=workers.some(w=>w.state==='running'),bad=workers.some(w=>['error','blocked'].includes(w.state)),progress=districtProgress(id);if(!workers.length)return;
 const x=d.x*T,y=d.y*T,w=d.w*T,h=d.h*T,level=buildLevel(id),under=level<.995,top=y+h-h*level;
 if(under||active||bad){
  for(let i=0;i<3;i++){const cx=x+16+i*18,cy=y+h+12;pathPoly([[cx,cy],[cx+5,cy-10],[cx+10,cy]],bad?'#ff7383':'#f5a623');px(cx+2,cy-5,6,2,'#fff3b0')}
  // scaffolding up to the working height
  ctx.strokeStyle=bad?'rgba(255,115,131,.55)':'rgba(205,215,225,.5)';ctx.lineWidth=1.5;const sTop=Math.min(y+h-8,top-6);
  for(const sx of[x-10,x+w+2]){ctx.strokeRect(sx,sTop,8,y+h-sTop);for(let yy=sTop;yy<y+h-6;yy+=14){ctx.beginPath();ctx.moveTo(sx,yy);ctx.lineTo(sx+8,yy+14);ctx.stroke();px(sx-1,yy,10,2,'#8b6a3c')}}
 }
 if(under)drawMaterials(x,y,w,h,active,ts);
 for(const a of agents.values())if(a.onSite&&a.zone===id&&(a.climbing||a.y<y+h-40))drawLadder(x+8,y+h,Math.max(y+8,top-2));
 if(under||active)drawCrane(id,d,x,y,w,h,top,active,bad,ts);
 px(x,y+h+19,w,5,'rgba(5,10,16,.7)');px(x,y+h+19,w*(under?level:progress||1),5,bad?'#ff7383':level>=.995?'#3ed598':'#ffb224')
}
// ---- Crew at work: running workers leave the interior and work on the site --------------------------
// A running worker whose district is under construction stands on the top finished floor (or at the damage
// when repairing). Their real position moves, so selection and tooltips still follow them.
function siteSpot(a){
 const d=DISTRICTS[a.zone];if(!d)return null;const f=districtFlags(a.zone),lvl=buildLevel(a.zone);if(a.state!=='running'||workerIsMoving(a)||!a.inside)return null;
 if(!(lvl<.995||f.bad))return null;const x=d.x*T,y=d.y*T,w=d.w*T,h=d.h*T,top=y+h-h*lvl;
 // stand clear of the roof sign: the name plate at the left end, the progress pill at the right
 const hi=x+w-30,sx=clamp(a.tx??x+w/2,Math.min(hi,x+tw(d.name,9)+22+FW*WS),hi);
 return f.bad&&lvl>=.995?{x:sx,y:y+h*.55-12}:{x:sx,y:Math.max(y+14,top)-20}
}
function updateCrew(dt){
 for(const a of agents.values()){
  const spot=siteSpot(a);
  if(spot){a.onSite=true;const dy=spot.y-a.y;a.climbing=Math.abs(dy)>3;a.x+=(spot.x-a.x)*Math.min(1,dt*4);a.y+=dy*Math.min(1,dt*(a.climbing?2.2:6))}
  else if(a.onSite&&!workerIsMoving(a)){const home={x:a.tx??a.x,y:a.ty??a.y},dy=home.y-a.y;a.climbing=Math.abs(dy)>3;a.x+=(home.x-a.x)*Math.min(1,dt*4);a.y+=dy*Math.min(1,dt*2.2);if(Math.hypot(home.x-a.x,dy)<1.5){a.onSite=false;a.climbing=false}}
  else if(workerIsMoving(a)){a.onSite=false;a.climbing=false}
 }
}
function drawLadder(x,y1,y2){ctx.save();ctx.strokeStyle='#c9a46a';ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(x-5,y1);ctx.lineTo(x-5,y2);ctx.moveTo(x+5,y1);ctx.lineTo(x+5,y2);for(let yy=y2+3;yy<y1;yy+=6){ctx.moveTo(x-5,yy);ctx.lineTo(x+5,yy)}ctx.stroke();ctx.restore()}
// A working worker gives off a little of their job: sparks from a wrench, paper from a clipboard, light from a screen.
const FX={wrench:'#ffd36b',clipboard:'#f4f1e6',book:'#f4f1e6',blueprint:'#cfe0f7',tablet:'#9ff3fa',laptop:'#9fdcff',magnifier:'#eaffff',radio:'#a8b5ff',drive:'#6ee7a0',crate:'#c5b99a'};
function drawWorkingAction(a,ts){
 if(reduced||a.state!=='running'||workerIsMoving(a)||a.climbing||ts-(a.lastFx||0)<520)return;a.lastFx=ts;const s=roleStyle(a),d=a.dir||1;
 sparks.push({x:a.x+d*16*WS,y:a.y+22-32*WS,vx:d*(4+Math.random()*10),vy:-28-Math.random()*16,life:.55,color:FX[s.tool]||s.accent,size:2})
}
// Cars from above, turned to their street: a sprite per colour and day/night (body, glass, lights; beams at night).
const cars=new Map();
function carSprite(col){
 const N=display.night,k=col+N;let c=cars.get(k);if(c)return c;c=document.createElement('canvas');c.width=104;c.height=48;const g=ctx;ctx=c.getContext('2d');ctx.setTransform(2,0,0,2,24,24);
 if(N){ctx.fillStyle='rgba(255,226,150,.14)';ctx.beginPath();ctx.moveTo(9,-4);ctx.lineTo(40,-11);ctx.lineTo(40,9);ctx.lineTo(9,3);ctx.fill();px(-12,-5,4,9,'rgba(255,60,70,.22)')}
 px(-7,-3,18,10,'rgba(0,0,0,.3)');px(-9,-5,18,10,shade(col,.62));px(-9,-5,18,8,col);px(-9,-5,18,1,shade(col,1.25));px(-4,-4,9,7,shade(col,.82));px(4,-4,3,7,N?'#26364a':'#a9dcff');px(-6,-4,2,7,N?'#1d2a38':'#5d7a92');px(8,-4,1,2,'#fff6d2');px(8,1,1,2,'#fff6d2');px(-9,-4,1,2,'#ff4d5a');px(-9,1,1,2,'#ff4d5a');
 ctx=g;cars.set(k,c);return c
}
function drawTraffic(){for(const c of traffic){ctx.save();ctx.translate(Math.round(c.x),Math.round(c.y));if(c.axis==='y')ctx.rotate(Math.PI/2);if(c.dir<0)ctx.scale(-1,1);ctx.drawImage(carSprite(c.color),-12,-12,52,24);ctx.restore()}}
function dependencyState(from,to){
 if(['error','blocked'].includes(from.state)||['error','blocked'].includes(to.state))return'blocked';
 if(from.state==='complete'&&to.state==='running')return'active';
 if(from.state==='complete')return'ready';
 return'waiting'
}
// A dependency is drawn along the streets between the two districts (the same A* the workers walk), faint, with
// packets riding it while the hand-off is live. Paths are found once per district pair: the roads never change.
const flowPaths=new Map();
function flowPath(a,b){
 const k=a+'>'+b;if(!flowPaths.has(k)){const s=doorLeg(a),e=doorLeg(b),p=[...s,...astar(s.at(-1),e.at(-1)).slice(1,-1),...e.reverse()];let len=0;const seg=p.slice(1).map((q,i)=>{const l=Math.hypot(q.x-p[i].x,q.y-p[i].y);len+=l;return l});flowPaths.set(k,{p,seg,len})}
 return flowPaths.get(k)
}
// From a district's door (districtCenter) straight down its path to the street, then along the kerb to the middle of
// the road tile: two straight legs, never a diagonal. Doors face south; the nearest street tile in the point's column
// (or the one beside it) within three tiles, else the nearest anywhere, joined with an L. When that street is behind
// the door (the districts along the bottom edge, whose street is off the walkable map) the L runs along the front first,
// so it never cuts back through the building. streetLeg does the same from any point (a worker's door step or apron
// spot); a point already on a street tile just steps to its middle.
function doorLeg(id){return streetLeg(districtCenter(id))}
function streetLeg(p){
 const c=Math.floor(p.x/T);let t=null;
 for(let y=Math.floor(p.y/T);y<Math.floor(p.y/T)+3&&!t;y++)for(const x of[c,c-1,c+1])if(reach.has(key(x,y))){t={x,y};break}
 t=t||nearestRoad(p);const e={x:(t.x+.5)*T,y:(t.y+.5)*T},legs=[{x:p.x,y:p.y},e.y<p.y-.5?{x:e.x,y:p.y}:{x:p.x,y:e.y},e];
 return legs.filter((q,i)=>!i||Math.hypot(q.x-legs[i-1].x,q.y-legs[i-1].y)>.5)
}
function along(f,t){let d=t*f.len;for(let i=0;i<f.seg.length;i++){if(d<=f.seg[i]){const a=f.p[i],b=f.p[i+1],k=f.seg[i]?d/f.seg[i]:0;return{x:a.x+(b.x-a.x)*k,y:a.y+(b.y-a.y)*k}}d-=f.seg[i]}return f.p.at(-1)}
function drawFlows(ts){
 if(!display.flows||!current?.workers?.length)return;ctx.save();ctx.lineJoin=ctx.lineCap='round';
 for(const w of current.workers)for(const dep of w.dependsOn||[]){
  const a=current.workers.find(x=>x.id===dep),za=a&&zoneForWorker(a),zb=zoneForWorker(w);if(!a||za===zb)continue;
  const f=flowPath(za,zb),st=dependencyState(a,w),c=st==='blocked'?'255,115,131':st==='active'?'89,226,237':st==='ready'?'117,223,162':'150,170,190';
  const live=st==='active'||st==='ready';if(!f.path){f.path=new Path2D();f.path.moveTo(f.p[0].x,f.p[0].y);for(const q of f.p)f.path.lineTo(q.x,q.y)}
  if(st!=='waiting'){ctx.setLineDash([]);ctx.strokeStyle='rgba('+c+',.12)';ctx.lineWidth=st==='active'?10:7;ctx.stroke(f.path)}
  ctx.strokeStyle='rgba('+c+','+(st==='waiting'?.22:.6)+')';ctx.lineWidth=st==='active'?3:2;ctx.setLineDash(st==='blocked'?[4,6]:live?[10,8]:[2,6]);ctx.lineDashOffset=live&&!reduced?-ts/40:0;ctx.stroke(f.path);
  if(!reduced&&live)for(let i=0,n=st==='active'?3:1;i<n;i++){const q=along(f,(ts/(f.len*12)+i/n)%1);ctx.fillStyle='rgba('+c+',.25)';ctx.beginPath();ctx.arc(q.x,q.y,9,0,7);ctx.fill();px(q.x-4,q.y-4,8,8,'rgba(5,10,16,.85)');px(q.x-3,q.y-3,6,6,'rgb('+c+')');px(q.x-1,q.y-1,2,2,'#fff')}
 }
 ctx.setLineDash([]);ctx.lineDashOffset=0;ctx.restore()
}
function roleStyle(a){return a.style||ROLE_STYLE[a.id]||ROLE_STYLE.synthesis}
function workerIsMoving(a){return !!(a.path?.length&&a.pathI<a.path.length)}
function workerIsRunning(a){return a.state==='running'&&workerIsMoving(a)}
function spawnRunDust(a,ts,run){
 if(reduced||ts-(a.lastDust||0)<(run?85:220))return;a.lastDust=ts;
 for(let i=0;i<(run?2:1);i++)dust.push({x:a.x-a.dir*(7+Math.random()*5),y:a.y+16+Math.random()*3,vx:-a.dir*(10+Math.random()*16),vy:-4-Math.random()*8,r:2+Math.random()*2,life:.42})
}
// ---- Workers: pixel sprites drawn once per look --------------------------------------------------------------
// A worker is FW x FH art pixels, each 2 world px. Its sheet holds every frame facing right (row 0) and left (row 1):
// stand, a 4-frame walk, two work frames, look around, check watch, two waves, thumbs-up, sitting. Each frame is
// one drawImage, so a bigger crew costs no more per worker than before.
const FW=20,FH=28,F={stand:0,walk:1,work:5,look:7,watch:8,wave:9,thumbs:11,sit:12};
const POSES=[{},{legs:[-2,0,2,0],sw:-1},{by:-1,legs:[0,1,0,0]},{legs:[2,0,-2,0],sw:1},{by:-1,legs:[0,0,0,1]},{arm:'work',k:0},{arm:'work',k:1},{eye:'back'},{arm:'watch',eye:'down'},{arm:'wave',k:0,front:1},{arm:'wave',k:1,front:1},{arm:'thumb',front:1},{sit:1}];
const SKIN=['#f2cba8','#e2ad86','#c98d63','#a8714b','#875536','#683f28'],HAIR=['#251a16','#4a2e1f','#7b4a26','#b8843f','#dcc07a','#8d8f99','#a33d2c'],SHIRT=['#e9eef3','#3c4a5d','#90a4b9','#6a4458'],PANTS=['#2e3a52','#4b3e30','#25292f','#59626f'];
const hash=s=>{let h=2166136261;for(const c of String(s))h=Math.imul(h^c.charCodeAt(0),16777619);return h>>>0};
const shade=(c,f)=>'#'+[1,3,5].map(i=>Math.round(clamp(parseInt(c.slice(i,i+2),16)*f,0,255)).toString(16).padStart(2,'0')).join('');
function lookFor(id){
 const k=String(id||'').replace(/-followup-\d+$/,''),r=ROLE_STYLE[k]||ROLE_STYLE.synthesis,h=hash(id),vest=(DISTRICTS[ROLE_ZONE[k]]||DISTRICTS.command).accent;
 return{key:k+'.'+h,tool:r.tool,hat:r.hat,vest,accent:vest,skin:SKIN[h%6],hair:HAIR[(h>>>3)%7],cut:(h>>>6)%4,shirt:SHIRT[(h>>>9)%4],pants:PANTS[(h>>>12)%4]}
}
// Hair (four cuts) or a hard hat striped in the district colour.
function drawWorkerHat(R,s,b,front){
 const H=s.hair;
 if(s.hat){R(7,b,6,1,s.hat);R(6,1+b,8,2,s.hat);R(9,b,2,3,s.vest);R(5,3+b,11,1,shade(s.hat,.75));R(6,4+b,1,1,H);return}
 R(6,2+b,8,2,H);R(7,1+b,6,1,H);R(6,4+b,1,2,H);if(front)R(13,4+b,1,2,H);else R(13,3+b,1,1,H);
 if(s.cut===1)R(5,3+b,2,7,H);else if(s.cut===2)R(3,1+b,3,3,H);else if(s.cut===3){R(5,b,10,3,H);R(5,3+b,1,4,H);R(14,3+b,1,2,H)}
}
// The prop, at the hand (hx,hy): carried at the side, or in use (two frames, k).
function drawWorkerTool(R,s,work,k,hx,hy){
 const t=s.tool,m='#b9c4cd';
 if(t==='tablet'){if(work){R(hx-1,hy-4,4,5,'#1c2733');R(hx,hy-3,2,3,k?'#c8fbff':'#5fdde8')}else{R(hx,hy+1,3,4,'#1c2733');R(hx+1,hy+2,1,2,'#5fdde8')}}
 else if(t==='laptop'){if(work){R(hx-4,hy+1,7,1,'#a3adb8');R(hx+2,hy-4,1,5,'#a3adb8');R(hx+1,hy-3,1,3,k?'#c6ecff':'#6fb8e8')}else R(hx-2,hy+1,6,2,'#a3adb8')}
 else if(t==='clipboard'){if(work){R(hx-1,hy-4,4,5,'#8a5a2b');R(hx,hy-3,2,4,'#f1eee2');R(hx,hy-5,2,1,m);R(hx-2+k,hy-3+k,1,2,'#f2c94c')}else{R(hx,hy+1,3,4,'#8a5a2b');R(hx+1,hy+2,1,2,'#f1eee2')}}
 else if(t==='book'){if(work){R(hx-2,hy-3,6,3,'#f1eee2');R(hx,hy-3,1,3,'#b84a3a');R(hx-2,hy,6,1,'#b84a3a');R(hx+(k?2:-1),hy-2,1,1,'#8a93a0')}else R(hx,hy+1,3,4,'#b84a3a')}
 else if(t==='magnifier'){const x=work?hx+1+k:hx-1,y=work?hy-4:hy+2;R(x+1,y,2,1,m);R(x,y+1,1,2,m);R(x+3,y+1,1,2,m);R(x+1,y+3,2,1,m);R(x+1,y+1,2,2,'#bfeaff');R(work?x-1:x+2,work?y+4:y-1,1,2,'#6b4a2f')}
 else if(t==='radio'){const y=work?hy-3:hy+1;R(hx+1,y,2,4,'#1d242c');R(hx+2,y-3,1,3,'#8797a8');R(hx+1,y+1,1,1,work&&k?'#ff6b6b':'#4ade80')}
 else if(t==='blueprint'){if(work){R(hx-3,hy-4,6,5,'#3d78d6');R(hx-2,hy-3,4,1,'#cfe0f7');R(hx-2,hy-1,3,1,'#cfe0f7');R(hx-2+k*3,hy-2,1,1,'#ffffff')}else{R(hx-2,hy+1,6,2,'#3d78d6');R(hx-2,hy+1,1,2,'#cfe0f7')}}
 else if(t==='wrench'){if(work&&!k){R(hx+1,hy-5,1,5,m);R(hx,hy-6,3,1,m);R(hx,hy-7,1,1,m);R(hx+2,hy-7,1,1,m)}else if(work){R(hx+2,hy,5,1,m);R(hx+6,hy-1,1,3,m);R(hx+7,hy-1,1,1,m);R(hx+7,hy+1,1,1,m)}else{R(hx+1,hy+1,1,5,m);R(hx,hy+5,3,1,m);R(hx,hy+6,1,1,m);R(hx+2,hy+6,1,1,m)}}
 else if(t==='crate'){const y=hy-(work&&k?4:3);R(hx-3,y,6,5,'#9a6b3a');R(hx-3,y+2,6,1,'#6b4626')}
 else if(t==='drive'){if(work){R(hx-1,hy-4,4,4,'#3b4149');R(hx-1,hy-2,4,1,'#252a30');R(hx+2,hy-4,1,1,k?'#4ade80':'#1d5c36')}else R(hx,hy+1,4,3,'#3b4149')}
}
function paintWorker(g,o,p,s){
 const R=(x,y,w,h,c)=>{g.fillStyle=c;g.fillRect(o+x,y,w,h)},b=p.sit?4:p.by||0,[bd,bl,fd,fl]=p.legs||[0,0,0,0],sw=p.sw||0,sk=s.skin,skd=shade(sk,.8),sd=shade(s.shirt,.78),eye='#16181f',boot='#2a211b';
 const leg=(x,dx,l,c)=>{R(x,19+b,3,3-b,c);R(x+dx,22-l,3,3,c);R(x+dx,25-l,4,2,boot)};
 // back arm, legs, body
 R(4,12+b,2,3,sd);R(4-sw,15+b,2,2,sd);R(4-sw,17+b,2,2,skd);
 if(p.sit){R(8,22,8,2,s.pants);R(14,24,3,1,s.pants);R(14,25,4,2,boot)}else{leg(6,bd,bl,shade(s.pants,.75));leg(11,fd,fl,s.pants)}
 R(6,11+b,9,8,s.shirt);R(6,12+b,9,6,s.vest);R(6,12+b,1,6,shade(s.vest,.72));R(6,15+b,9,1,'#f3efc4');R(11,12+b,1,3,s.shirt);R(6,18+b,9,1,'#2b241f');
 // front arm and the prop
 let hx=15+sw,hy=17+b,work=false;
 if(p.arm==='work'){work=true;if(s.tool==='magnifier'){R(15,11+b,2,3,s.shirt);R(16,9+b,2,2,s.shirt);hx=16;hy=7+b}else if(s.tool==='radio'){R(15,11+b,2,3,s.shirt);R(14,10+b,2,1,s.shirt);hx=13;hy=8+b}else{R(15,12+b,2,2,s.shirt);R(16,14+b,1,1,s.shirt);hx=17;hy=14+b}}
 else if(p.arm==='watch'){R(15,12+b,2,3,s.shirt);R(12,15+b,4,1,s.shirt);hx=11;hy=15+b;R(13,15+b,1,1,'#d8dde3')}
 else if(p.arm==='wave'){R(15,10,2,3,s.shirt);R(16+p.k,6,2,4,s.shirt);hx=16+p.k*2;hy=4}
 else if(p.arm==='thumb'){R(15,12,2,2,s.shirt);R(16,9,2,3,s.shirt);hx=16;hy=7;R(17,6,1,1,sk)}
 else{R(15,12+b,2,3,s.shirt);R(15+sw,15+b,2,2,s.shirt)}
 if(!['wave','thumb','watch'].includes(p.arm)&&!p.sit)drawWorkerTool(R,s,work,p.k||0,hx,hy);
 R(hx,hy,2,2,sk);
 // head
 R(7,2+b,6,1,sk);R(6,3+b,8,6,sk);R(7,9+b,6,1,sk);R(9,10+b,3,1,skd);
 if(p.front){R(8,6+b,1,2,eye);R(11,6+b,1,2,eye);R(9,8+b,2,1,skd)}
 else if(p.eye==='back'){R(7,6+b,1,2,eye);R(9,6+b,1,2,eye);R(12,6+b,1,2,skd)}
 else{const e=p.eye==='down'?1:0;R(10,6+b+e,1,2-e,eye);R(12,6+b+e,1,2-e,eye);R(7,6+b,1,2,skd);R(11,8+b,2,1,skd)}
 drawWorkerHat(R,s,b,p.front)
}
const sheets=new Map();
function sheetFor(s){
 let c=sheets.get(s.key);if(c)return c;c=document.createElement('canvas');const n=POSES.length,w=FW*n;c.width=w;c.height=FH*2;const g=c.getContext('2d');
 POSES.forEach((p,f)=>paintWorker(g,f*FW,p,s));
 // a dark 1 px outline so a worker reads on any ground, then a soft shadow behind the feet
 const d=g.getImageData(0,0,w,FH),q=d.data,o=new Uint8ClampedArray(q),r=w*4,on=i=>q[i]>=120;
 for(let i=3;i<q.length;i+=4)if(!on(i)){const x=(i>>2)%w;if((x%FW&&on(i-4))||((x+1)%FW&&on(i+4))||on(i-r)||on(i+r)){o[i-3]=10;o[i-2]=14;o[i-1]=20;o[i]=210}}
 g.putImageData(new ImageData(o,w),0,0);g.globalCompositeOperation='destination-over';g.fillStyle='rgba(0,0,0,.3)';for(let f=0;f<n;f++){g.fillRect(f*FW+4,26,12,2);g.fillRect(f*FW+6,25,8,1)}
 g.globalCompositeOperation='source-over';for(let f=0;f<n;f++){g.save();g.translate(f*FW+FW,0);g.scale(-1,1);g.drawImage(c,f*FW,0,FW,FH,0,FH,FW,FH);g.restore()}
 sheets.set(s.key,c);return c
}
// Which frame, by state: walk while moving (faster when running), the prop's action while working, look around and
// check the watch while waiting, thumbs-up then relax when done, sit on the kerb when stopped, wave when blocked.
// Reduced motion keeps one still frame per state.
// Debug and tests (localStorage localai.debug = 1), in canvas pixels: where each worker is drawn and its frame, the
// district signs, the name tags and bubbles, and the scenery (tree kinds, lamp count).
function layout(){const k=sc(view.zoom)*cam.dpr,box=(x,y,w,h)=>({x:view.panX*cam.dpr+x*k,y:view.panY*cam.dpr+y*k,w:w*k,h:h*k});return{workers:[...agents.values()].map(a=>({id:a.id,state:a.state,frame:a.frame,moving:workerIsMoving(a),vest:roleStyle(a).vest,box:box(Math.round(a.x/2)*2-FW*WS,Math.round(a.y/2)*2+22-FH*2*WS,FW*2*WS,FH*2*WS)})),workerScale:WS,labels:L.signs.map(r=>({...box(r.x,r.y,r.w,r.h),faded:!!r.faded,text:r.text})),bubbles:L.bubbles.map(r=>box(r.x,r.y,r.w,r.h)),trees:trees.map(t=>t[2]+(t[3]?'L':'S')),lamps:lamps.length,
 flows:flowList().map(([a,b])=>({from:a,to:b,points:flowPath(a,b).p.map(q=>({x:q.x,y:q.y}))})),
 cars:traffic.map(c=>({x:c.x,y:c.y,axis:c.axis,dir:c.dir,go:c.go??1})),crossings:CROSSINGS,sky:skyNow(now()),arcs:arcs.length,birds:birds.length,spot:{...spot}}}
function flowList(){const out=[];for(const w of current?.workers||[])for(const dep of w.dependsOn||[]){const a=current.workers.find(x=>x.id===dep),za=a&&zoneForWorker(a),zb=zoneForWorker(w);if(a&&za!==zb)out.push([za,zb])}return out}
function workerFrame(a,ts){
 const t=ts/1000+a.activitySeed,st=a.state;
 if(reduced)return st==='running'?F.work:st==='error'?F.sit:st==='blocked'?F.wave:F.stand;
 if(workerIsMoving(a)||a.climbing)return F.walk+Math.floor(t*(st==='running'?10:6))%4;
 if(st==='running')return F.work+Math.floor(t*4)%2;
 if(st==='error')return F.sit;
 if(st==='blocked')return F.wave+Math.floor(t*3)%2;
 if(st==='complete')return ts-(a.doneAt||-1e4)<1800?F.thumbs:F.stand;
 const c=t/7%1;return c<.62?F.stand:c<.8?F.look:F.watch
}
// The sprite's feet are at y+22 whatever the scale.
function blit(a,f,x,y){ctx.drawImage(sheetFor(roleStyle(a)),f*FW,a.dir<0?FH:0,FW,FH,x-FW*WS,y+22-FH*2*WS,FW*2*WS,FH*2*WS)}
function drawRunningWorkerSprite(a,ts,x,y,f){
 // a worker hurrying to a job: two speed lines behind them
 const d=a.dir||1,k=WS;ctx.globalAlpha=.4;px(x-d*30*k-(d<0?0:8),y-6*k,8,2,roleStyle(a).accent);px(x-d*26*k-(d<0?0:6),y+2,6,2,roleStyle(a).accent);ctx.globalAlpha=1;blit(a,f,x,y)
}
// ---- Signs and bubbles -----------------------------------------------------------------------------------------
// A district's sign sits on its roof edge: the name on a plate, and progress as its own pill at the right end (above
// the name when the roof is too short for both). Signs are laid out before the workers are drawn, so a name tag or
// bubble steps sideways (then up) off any sign or other bubble; signs are drawn last, over the city.
let L={signs:[],bubbles:[]};const widths=new Map();
function tw(t,n){const k=n+t;if(!widths.has(k)){ctx.font=font(n);widths.set(k,Math.ceil(ctx.measureText(t).width))}return widths.get(k)}
function layoutSigns(){
 L={signs:[],bubbles:[]};if(!display.labels)return;
 for(const[id,d]of Object.entries(DISTRICTS)){
  const f=districtFlags(id),lvl=buildLevel(id),x=d.x*T,y=d.y*T,nw=tw(d.name,9)+16,n={x:x+2,y:y-12,w:nw,h:14,text:d.name,c:f.bad?'#ffb0b0':f.active?'#fff':'#c6d4e1',accent:d.accent};L.signs.push(n);
  if(f.workers.length&&!f.done&&(lvl<.995||f.bad)){const t=Math.round(lvl*100)+'%',w=tw(t,8)+14,rx=x+d.w*T+12-w,fits=rx>=n.x+nw+4;L.signs.push({pill:1,x:fits?rx:n.x,y:fits?y-11:y-27,w,h:12,text:t,pct:lvl,bad:f.bad})}
 }
}
// A sign over a worker (one walking along the roof behind it) is see-through for as long as they overlap.
function drawSigns(){
 const ws=[...agents.values()].map(a=>({x:a.x-FW*WS,y:a.y+22-FH*2*WS,w:FW*2*WS,h:FH*2*WS}));
 for(const r of L.signs){
  r.faded=ws.some(b=>b.x<r.x+r.w&&r.x<b.x+b.w&&b.y<r.y+r.h&&r.y<b.y+b.h);ctx.globalAlpha=r.faded?.38:1;
  if(r.pill){ctx.fillStyle='rgba(6,11,17,.9)';ctx.beginPath();ctx.roundRect(r.x,r.y,r.w,r.h,6);ctx.fill();px(r.x+5,r.y+r.h-3,(r.w-10)*r.pct,2,r.bad?'#ff7383':'#ffb224');txt(r.text,r.x+r.w/2,r.y+r.h/2-1,r.bad?'#ffb0b0':'#ffd27a',8)}
  else{px(r.x,r.y+r.h,r.w,2,'rgba(0,0,0,.35)');px(r.x,r.y,r.w,r.h,'rgba(6,11,17,.9)');px(r.x,r.y,3,r.h,r.accent);txt(r.text,r.x+9,r.y+r.h/2,r.c,9,'left')}
 }
 ctx.globalAlpha=1
}
// Finds room for a tag or bubble: where asked if it's clear, else the nearer side of whatever it hits, else a row up.
function place(r){
 const hit=(x,y)=>L.signs.find(o=>x<o.x+o.w+2&&x+r.w+2>o.x&&y<o.y+o.h+2&&y+r.h+2>o.y)||L.bubbles.find(o=>x<o.x+o.w+2&&x+r.w+2>o.x&&y<o.y+o.h+2&&y+r.h+2>o.y);
 for(let up=0;up<4;up++,r.y-=r.h+3){let x=r.x;for(let i=0;i<5;i++){const o=hit(x,r.y);if(!o){r.x=x;L.bubbles.push(r);return r}const lf=o.x-r.w-2,rt=o.x+o.w+2;x=Math.abs(lf-r.x)<=Math.abs(rt-r.x)?lf:rt}}
 return null
}
// One short word or mark: the step's verb while working, ✓ done, … waiting, ! stopped.
const VERB={router:'Planning',mission_router:'Planning',ux_analyst:'Reviewing',documentation:'Writing',code_analyst:'Reading',test_engineer:'Testing',research_agent:'Searching',security_reviewer:'Checking',performance_analyst:'Measuring',synthesis:'Combining',coordinator:'Combining',engineer:'Building',validator:'Testing',reviewer:'Reviewing',deployer:'Shipping',operator:'Watching'};
function drawWorkerBubble(r,t,c,x){ctx.fillStyle='rgba(5,10,16,.9)';ctx.beginPath();ctx.roundRect(r.x,r.y,r.w,r.h,5);ctx.fill();const k=clamp(x,r.x+6,r.x+r.w-6);pathPoly([[k-3,r.y+r.h],[k+3,r.y+r.h],[k,r.y+r.h+3]],'rgba(5,10,16,.9)');txt(t,r.x+r.w/2,r.y+r.h/2,c,8)}
// Name tag ("Team lead", "Code Analyst"): for the selected worker, and on hover.
function drawNameTag(r,t){ctx.fillStyle='rgba(5,10,16,.92)';ctx.beginPath();ctx.roundRect(r.x,r.y,r.w,r.h,4);ctx.fill();txt(t,r.x+r.w/2,r.y+r.h/2,'#eef6ff',8)}
function drawWorkerSprite(a,ts){
 const x=Math.round(a.x/2)*2,y=Math.round(a.y/2)*2,sel=selected?.type==='agent'&&selected.id===a.id,f=a.frame=workerFrame(a,ts),c=roleStyle(a).accent;let top=y+22-59*WS;
 if(sel){ctx.save();ctx.fillStyle='rgba(255,255,255,.14)';ctx.strokeStyle='#fff';ctx.lineWidth=2;ctx.shadowColor=c;ctx.shadowBlur=10;ctx.beginPath();ctx.ellipse(x,y+19,19*WS,7*WS,0,0,Math.PI*2);ctx.fill();ctx.stroke();ctx.restore()}
 if(a.state==='running'&&!workerIsMoving(a)){ctx.globalAlpha=reduced?.3:.22+.12*Math.sin(ts/300+a.activitySeed);ctx.fillStyle=c;ctx.beginPath();ctx.ellipse(x,y+19,16*WS,6*WS,0,0,7);ctx.fill();ctx.globalAlpha=1}
 if(workerIsRunning(a))drawRunningWorkerSprite(a,ts,x,y,f);else blit(a,f,x,y);
 if(display.labels&&(sel||hovered?.type==='agent'&&hovered.id===a.id)){const w=tw(a.name,8)+12,r=place({x:x-w/2,y:top-13,w,h:13});if(r){drawNameTag(r,a.name);top=r.y-3}}
 if(sel||a.state==='running'&&view.zoom>1.4){const s=a.state,t=s==='running'?VERB[a.id.replace(/-followup-\d+$/,'')]||'Working':s==='complete'?'✓':s==='pending'?'…':'!',w=tw(t,8)+12,r=place({x:x-w/2,y:top-13,w,h:13});if(r)drawWorkerBubble(r,t,s==='running'?c:s==='complete'?'#75dfa2':s==='pending'?'#9fb0c0':'#ffb0b0',x)}
 else if(a.state==='running'){ctx.globalAlpha=reduced?1:.6+.4*Math.sin(ts/180);px(x-2,y+22-66*WS,4,4,c);ctx.globalAlpha=1}
}
function drawAgents(ts){
 for(const d of dust){ctx.globalAlpha=clamp(d.life/.42,0,1)*.5;ctx.fillStyle=display.night?'#70808c':'#c5b99a';ctx.beginPath();ctx.arc(d.x,d.y,d.r,0,Math.PI*2);ctx.fill()}ctx.globalAlpha=1;for(const a of agents.values()){drawWorkerSprite(a,ts);drawWorkingAction(a,ts)}
 for(const p of packets){ctx.save();ctx.shadowColor=p.color;ctx.shadowBlur=12;px(p.x-6,p.y-5,12,9,'#182431');px(p.x-5,p.y-4,10,7,p.color);px(p.x-2,p.y-2,4,2,'#fff');ctx.restore()}
 for(const q of pulses){const k=(now()-q.t)/(q.big?1100:700),r=q.big?20+k*300:q.c?8+k*40:6+k*22;if(k<0||k>1)continue;ctx.globalAlpha=1-k;ctx.strokeStyle=q.c||'#75dfa2';ctx.lineWidth=q.big?4:2;ctx.beginPath();ctx.ellipse(q.x,q.y,r,r*.42,0,0,Math.PI*2);ctx.stroke();ctx.globalAlpha=1}
 for(const a of artifacts){
  ctx.save();ctx.shadowColor=a.color;ctx.shadowBlur=8;
  if(a.kind==='build'){px(a.x-10,a.y-8,20,14,'#263746');px(a.x-8,a.y-6,16,10,a.color);px(a.x-5,a.y-3,10,5,'#14202b')}
  else if(a.kind==='certificate'){px(a.x-9,a.y-8,18,15,'#edf6ef');px(a.x-6,a.y-5,12,2,a.color);ctx.fillStyle=a.color;ctx.beginPath();ctx.arc(a.x+4,a.y+2,3,0,Math.PI*2);ctx.fill()}
  else if(a.kind==='node'){ctx.fillStyle=a.color;ctx.beginPath();ctx.arc(a.x,a.y,8,0,Math.PI*2);ctx.fill();px(a.x-2,a.y-2,4,4,'#fff')}
  else{px(a.x-8,a.y-9,16,15,'#eef5ff');px(a.x-6,a.y-6,12,2,a.color);px(a.x-6,a.y-2,9,1,'#8093a5');px(a.x-6,a.y+1,7,1,'#8093a5')}
  ctx.restore()
 }
 for(const s of sparks){ctx.globalAlpha=clamp(s.life,0,1);px(s.x,s.y,s.size,s.size,s.color)}ctx.globalAlpha=1
}
// Clouds and birds fly above the city, so they slide a little against a pan (parallax) and cast a soft shadow.
function parallax(){const v=viewBox();return(W/2-(v.x+v.w/2))*.14}
function drawClouds(ts){if(display.night)return;const p=parallax();ctx.save();for(const[o,a,f]of[[60,.07,'#06121c'],[0,.12,'#e8f6ff']])for(const c of clouds){const x=(c.x+(reduced?0:ts)*.006*c.s)%(W+120)-60+p+o,y=c.y+o*.8;ctx.globalAlpha=a;ctx.fillStyle=f;ctx.beginPath();ctx.arc(x,y,26*c.s,0,7);ctx.arc(x+28*c.s,y+6,20*c.s,0,7);ctx.arc(x-25*c.s,y+8,17*c.s,0,7);ctx.fill()}ctx.restore()}
function drawBirds(ts){const p=parallax()*1.3;for(const b of birds)for(let i=0;i<b.n;i++){const s=i?Math.ceil(i/2)*(i%2?1:-1):0,x=b.x-Math.abs(s)*13+p,y=b.y+s*9+Math.sin(ts/700+i)*2,up=Math.sin(ts/95+i*1.7)>0;px(x+26,y+44,6,2,'rgba(0,0,0,.16)');px(x-1,y,3,2,'#1b232c');if(up){px(x-5,y-2,4,1,'#1b232c');px(x+2,y-2,4,1,'#1b232c');px(x-2,y-1,1,1,'#1b232c');px(x+2,y-1,1,1,'#1b232c')}else{px(x-5,y+1,4,1,'#1b232c');px(x+2,y+1,4,1,'#1b232c')}}}function drawMoments(ts){let i=0;for(const a of agents.values()){if(a.state!=='complete'&&a.state!=='error'&&a.state!=='blocked')continue;const d=DISTRICTS[a.zone];if(!d)continue;
 if(a.state==='complete'){const fx=d.x*T+18+(i++%4)*16,fy=d.y*T-34,wave=reduced?0:Math.sin(ts/220+fx)*2;px(fx,fy,2,22,'#cfd8e0');pathPoly([[fx+2,fy],[fx+14,fy+4+wave],[fx+2,fy+9]],a.color||'#3ed598')}
 else{const x=a.x+16*WS,y=a.y+22-52*WS,bl=reduced||Math.floor(ts/500)%2===0;pathPoly([[x,y-12],[x+11,y+8],[x-11,y+8]],bl?'#ffc640':'#e0a020');txt('!',x,y+2,'#2a1600',11)}}}
// Mission complete: a flash, rings from Command Center, fireworks over the view, confetti, rays and a MISSION COMPLETE
// plate. Never with reduced motion.
function celebrate(){
 const t=now(),d=DISTRICTS.command,v=viewBox(),P=['#75dfa2','#71b7ff','#f5c04f','#ff8494','#c498ff','#ffffff'];celebrationUntil=t+4200;sky[3]?.animate?.([{opacity:.45},{opacity:0}],{duration:800,easing:'ease-out'});
 for(let i=0;i<3;i++)pulses.push({x:(d.x+d.w/2)*T,y:(d.y+d.h/2)*T,t:t+i*220,c:P[i],big:1});
 for(let i=0;i<80;i++)confetti.push({x:v.x+Math.random()*v.w,y:v.y-Math.random()*v.h*.5,vy:45+Math.random()*55,p:Math.random()*7,c:P[i%6],life:4.5})
}
function drawCommandCelebration(ts){
 for(const f of confetti){ctx.globalAlpha=clamp(f.life,0,1);px(f.x,f.y,1+Math.abs(Math.sin(ts/140+f.p))*4,3,f.c)}ctx.globalAlpha=1;
 if(ts>celebrationUntil)return;const d=DISTRICTS.command,x=(d.x+d.w/2)*T,y=d.y*T-10,life=clamp((celebrationUntil-ts)/4200,0,1),A=Math.min(1,life*2);
 ctx.save();ctx.globalAlpha=A*.16;ctx.fillStyle='#ffe7a0';ctx.beginPath();for(let i=0;i<12;i++){const a=ts/2400+i*Math.PI/6;ctx.moveTo(x,y);ctx.arc(x,y,200,a,a+.1)}ctx.fill();ctx.globalAlpha=A;
 for(let i=0;i<24;i++){const a=i/24*Math.PI*2,r=18+(1-life)*130,c=i%3===0?'#75dfa2':i%3===1?'#71b7ff':'#f5c04f';px(x+Math.cos(a)*r,y+Math.sin(a)*r*.55,4,4,c)}
 const t='MISSION COMPLETE',w=tw(t,13)+30,by=y-74;ctx.fillStyle='rgba(6,11,17,.9)';ctx.beginPath();ctx.roundRect(x-w/2,by,w,26,7);ctx.fill();ctx.strokeStyle='#75dfa2';ctx.lineWidth=2;ctx.stroke();px(x-w/2+8,by+21,(w-16)*Math.min(1,(1-life)*3),2,'#75dfa2');txt(t,x,by+12,'#eafff1',13);ctx.restore()
}

function drawMinimap(){
 const el=$('#awcMinimap');if(!el)return;
 const markers=Object.entries(DISTRICTS).map(([id,d])=>`<i style="left:${((d.x+d.w/2)*T/W)*100}%;top:${((d.y+d.h/2)*T/H)*100}%;--c:${d.accent}" title="${esc(d.name)}"></i>`).join('');
 el.innerHTML='<span></span>'+markers;
}
// ---- Sky: the time of day -------------------------------------------------------------------------------------
// By day the light drifts dawn > noon > golden hour > sunset and back, four minutes each way; Night locks it; reduced
// motion holds a still afternoon. A low sun lengthens shadows. The sky is four world-sized layers over the canvas
// (.awc__sky) that follow the camera and are blended by the compositor, so the canvas pays nothing: the light
// (multiplied by day, a plain tint at night, with a spotlight dimming all but the busy district), haze and glow, low-sun
// rays, a mission's flash.
// Keys: light rgb and amount, haze/glow rgb, glow strength, shadow length. Dawn, noon, golden hour, sunset.
const SKY=[[225,190,255,.17,215,170,245,.21,1.9],[255,255,255,0,200,230,255,.03,.8],[255,212,140,.16,255,200,120,.22,1.7],[255,150,120,.22,255,140,110,.28,2.4]];
let skyU=null,skyK=0,skyT=[],sky=[],shadowK=1,spot={x:W/2,y:H/2,a:.5};
function skyNow(ts){if(display.night)return-1;if(skyU!=null)return skyU;if(reduced)return .55;const t=ts/480000+.42;return 1-Math.abs(2*(t%1)-1)}
function viewBox(){const s=sc(view.zoom)||1;return{x:-view.panX/s,y:-view.panY/s,w:cam.w/s,h:cam.h/s}}
function syncSky(ts){
 if(!sky.length)return;const N=display.night,u=skyNow(ts),k=(N?-1:Math.round(u*60))*1e9+Math.round(spot.x/8)*1e6+Math.round(spot.y/8)*1e3+Math.round(spot.a*30);
 if(k!==skyK){skyK=k;let c=[150,170,255,.3,12,22,58,0,1];if(!N){const p=u*3,i=Math.min(2,Math.floor(p)),f=p-i;c=SKY[i].map((v,j)=>v+(SKY[i+1][j]-v)*f)}shadowK=c[8];
  const rgb=(o,a)=>'rgba('+c.slice(o,o+3).map(Math.round)+','+a.toFixed(3)+')',lit='rgb('+[0,1,2].map(i=>Math.round(255+(c[i]-255)*c[3]))+')',[g,h,r]=sky;
  g.style.background='radial-gradient(circle 720px at '+Math.round(spot.x)+'px '+Math.round(spot.y)+'px,rgba(4,8,26,0) '+(N?150:200)+'px,rgba(4,8,26,'+(spot.a*(N?.5:.2)).toFixed(3)+')),'+(N?'rgba(8,14,44,.16)':lit);g.style.mixBlendMode=N?'normal':'';
  h.style.background='radial-gradient(circle '+(N?560:820)+'px at '+(N?W*.84:W*.06)+'px -40px,'+(N?'rgba(170,200,255,.22)':rgb(4,c[7]*.45))+','+rgb(4,0)+'),linear-gradient('+rgb(4,N?.5:.13)+','+rgb(4,N?.2:.035)+' 76px,'+rgb(4,0)+' 300px)';
  r.style.setProperty('--ray',rgb(4,.9));r.style.opacity=N?0:clamp((c[7]-.1)*.7,0,.13)}
 const z=sc(view.zoom);if(!skyT.length||Math.abs(view.panX-skyT[0])>.4||Math.abs(view.panY-skyT[1])>.4||Math.abs(z-skyT[2])>.001){skyT=[view.panX,view.panY,z];const t='translate('+view.panX.toFixed(1)+'px,'+view.panY.toFixed(1)+'px) scale('+z.toFixed(4)+')';for(const e of sky)e.style.transform=t}
}
// Glints sliding on the water by day; at night twinkling stars and fireflies (the still stars and the moon's path on
// the water are in the night ground cache).
function drawAmbient(ts){
 const N=display.night,t=reduced?0:ts;ctx.fillStyle=N?'#e1ecff':'#fff6dc';
 for(let i=0;i<(N?14:20);i++){const q=wh(i,5,11),y=8+(q>>>8)%36,a=.5+.5*Math.sin(t/(300+q%500)+i);
  if(N){ctx.globalAlpha=.2+.8*a;ctx.fillRect(q%W,y,2,1)}else{ctx.globalAlpha=.12+.38*a;ctx.fillRect(Math.round(((q%W)+t*(.004+(q>>>4)%5*.003))%(W+40)-20),y,5+q%12,1)}}
 if(N)for(let i=0;i<trees.length;i+=13){const[x0,y0]=trees[i],a=Math.sin(t/(700+i*13)+i),x=Math.round(x0+Math.sin(t/1900+i)*14),y=Math.round(y0+12+Math.cos(t/2300+i)*9);if(a<.05)continue;ctx.fillStyle='#d8ff7a';ctx.globalAlpha=a*.22;ctx.fillRect(x-3,y-3,6,6);ctx.globalAlpha=a;ctx.fillStyle='#f2ffc0';ctx.fillRect(x-1,y-1,2,2)}
 ctx.globalAlpha=1
}
function drawArcs(ts){
 if(!arcs.length)return;ctx.save();ctx.globalCompositeOperation='lighter';ctx.lineCap='round';
 for(const r of arcs){
  const k=(ts-r.t)/1500,h=clamp(k,0,1),e=1-(1-h)**3,tl=clamp((k-.45)/.9,0,1)**2,mx=(r.x0+r.x1)/2,my=Math.min(r.y0,r.y1)-30-Math.hypot(r.x1-r.x0,r.y1-r.y0)*.2,P=s=>{const u=1-s;return[u*u*r.x0+2*u*s*mx+s*s*r.x1,u*u*r.y0+2*u*s*my+s*s*r.y1]};
  if(e>tl){ctx.beginPath();for(let i=0;i<=24;i++){const[x,y]=P(tl+(e-tl)*i/24);i?ctx.lineTo(x,y):ctx.moveTo(x,y)}ctx.strokeStyle=r.c;ctx.globalAlpha=.28;ctx.lineWidth=10;ctx.stroke();ctx.globalAlpha=.95;ctx.lineWidth=3;ctx.stroke();ctx.strokeStyle='#fff';ctx.globalAlpha=.75;ctx.lineWidth=1;ctx.stroke()}
  if(h<1){const[x,y]=P(e);ctx.globalAlpha=.45;ctx.fillStyle=r.c;ctx.beginPath();ctx.arc(x,y,11,0,7);ctx.fill();ctx.globalAlpha=1;px(x-3,y-3,6,6,'#fff')}
  else if(!r.hit){r.hit=1;pulses.push({x:r.x1,y:r.y1+10,t:ts,c:r.c});spawnSpark(r.x1,r.y1,r.c,24)}
 }
 ctx.restore();arcs=arcs.filter(r=>ts-r.t<2900)
}
function draw(ts){
 if(!ctx||!cam.w)return;const s=sc(view.zoom);fk=s*cam.dpr;ctx.setTransform(cam.dpr,0,0,cam.dpr,0,0);ctx.clearRect(0,0,cam.w,cam.h);ctx.save();ctx.translate(view.panX,view.panY);ctx.scale(s,s);drawGround(ts);ctx.imageSmoothingEnabled=false;drawTraffic();for(const[id,d]of Object.entries(DISTRICTS)){drawDistrictScene(id,d,ts);drawBuilding(id,d,ts);drawInterior(id,d,ts);drawWorksite(id,d,ts)}eachLayer(l=>l.draw?.(ctx,ts,env()));drawAmbient(ts);drawFlows(ts);layoutSigns();drawAgents(ts);drawArcs(ts);drawMoments(ts);drawCommandCelebration(ts);drawBirds(ts);drawClouds(ts);drawSigns();ctx.restore();
 // last: moving the sky dirties style, and a canvas font set after that would recalculate it mid-frame
 syncSky(ts)
}
// Light: warm sun from the top left by day, cool moonlight at night. It is painted into the ground cache and the
// building sprites, never per frame, and not over the workers and signs, so they keep their colours.
function light(x=0,y=0,w=W,h=H){const g=ctx.createLinearGradient(0,0,W,H);if(display.night){g.addColorStop(0,'rgba(40,70,150,.14)');g.addColorStop(1,'rgba(2,6,22,.34)')}else{g.addColorStop(0,'rgba(255,206,130,.22)');g.addColorStop(.55,'rgba(255,190,120,.05)');g.addColorStop(1,'rgba(60,50,120,.12)')}ctx.globalCompositeOperation='source-atop';ctx.fillStyle=g;ctx.fillRect(x,y,w,h);ctx.globalCompositeOperation='source-over'}
// Animate only while the city canvas is on screen and the tab is visible; at most one rAF chain.
let io=null,observed=null,onScreen=!('IntersectionObserver' in window);
function canAnimate(){return !!(canvas&&canvas.isConnected&&onScreen&&!document.hidden)}
function stop(){if(raf){cancelAnimationFrame(raf);raf=0}last=0}
function loop(ts){raf=0;if(!canAnimate()){last=0;return}const dt=last?Math.min(.05,(ts-last)/1000||0):0;last=ts;update(dt,ts);draw(ts);raf=requestAnimationFrame(loop)}
function start(){
 if(canvas&&observed!==canvas&&'IntersectionObserver' in window){io?.disconnect();onScreen=false;observed=canvas;io=new IntersectionObserver(entries=>{onScreen=entries[entries.length-1].isIntersecting;onScreen?start():stop()});io.observe(canvas)}
 if(!raf&&canAnimate()){loadMods();raf=requestAnimationFrame(loop)}
}
document.addEventListener('visibilitychange',()=>document.hidden?stop():start());
async function bootstrap(){try{const r=await fetch('/api/agents/missions'),j=await r.json(),items=j.items||j.missions||[],active=items.find(m=>m.status==='running')||items[0];if(active){applyMission(active);connectSSE();return}}catch{}try{const r=await fetch('/api/engineering/runs'),j=await r.json(),runs=j.items||[],active=runs.find(x=>x.status==='running')||runs[0];if(active)applyEngineering(active)}catch{}idleCrew();connectSSE()}
let unsubscribeSSE=null;
// On every (re)open, catch up on the mission that ran while Missions was off screen.
async function refreshLiveMission(){try{const r=await fetch('/api/agents/missions'),j=await r.json(),items=j.items||j.missions||[],m=items.find(x=>x.status==='running')||items[0];if(m)applyMission(m)}catch{}}
function connectSSE(){if(unsubscribeSSE)return;try{unsubscribeSSE=missionStream.subscribe(m=>{liveSnapshot=normalizeMission(m);applyMission(m)},null,refreshLiveMission)}catch{}}
document.addEventListener('localai:engineering-run',e=>applyEngineering(e.detail?.run||e.detail));window.addEventListener('localai:agentworld-start',()=>{const d=DISTRICTS.command;focusPoint((d.x+d.w/2)*T,(d.y+d.h/2)*T,1.6)});window.addEventListener('localai:agentworld-mission',e=>{if(e.detail?.mission&&!replay.active)applyMission(e.detail.mission)});window.addEventListener('localai:agentworld-replay-mission',e=>{const m=e.detail?.mission;if(m){loadMissionReplay(m);if((m.timeline||[]).length>1){applyReplayFrame(0);if(e.detail.play&&!replay.playing)toggleReplay()}}});
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',()=>{mount();drawMinimap()},{once:true});else{mount();drawMinimap()}
})();
