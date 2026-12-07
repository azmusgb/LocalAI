// Local AI interface scripts: one deferred file. Each section is its own scope and keeps the name of the file it
// replaced; they run in the order the separate scripts used to run.

// ==== ui-kit.js ====
(()=>{'use strict';
const STATUS={awaiting_approval:['Ready to review','accent'],ready:['Ready to review','accent'],needs_attention:['Needs a look','attention'],applied:['Done','good'],completed:['Done','good'],answered:['Done','good'],running:['Running','accent'],failed:['Failed','bad'],error:['Failed','bad'],validation_failed:['Needs a look','bad'],patch_failed:['Needs a look','bad'],rejected:['Rejected','neutral'],cancelled:['Cancelled','neutral'],queued:['Queued','neutral'],down:['Down','bad'],healthy:['Healthy','good'],optional_offline:['Offline','neutral']};
const esc=s=>String(s??'').replace(/[&<>"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
function icon(name,cls){return '<svg class="icon'+(cls?' '+esc(cls):'')+'" aria-hidden="true"><use href="#i-'+esc(name)+'"/></svg>'}
function statusBadge(status){const key=String(status??'').trim().toLowerCase();const hit=STATUS[key];if(hit)return{label:hit[0],tone:hit[1]};const raw=String(status??'').trim().replace(/[_-]+/g,' ');return{label:raw?raw.charAt(0).toUpperCase()+raw.slice(1).toLowerCase():'Unknown',tone:'neutral'}}
function badgeHtml(status){const b=statusBadge(status);return '<span class="badge badge--'+b.tone+'">'+esc(b.label)+'</span>'}
window.LocalAIKit=Object.freeze({icon,statusBadge,badgeHtml,esc});
})();

// ==== agent-specialists.js ====
(()=>{'use strict';
let catalog=[],selected='ux_analyst',source=null,currentMission=null,history=[],activeInspectorId='';
const $=id=>document.getElementById(id);
// One shared mission EventSource per tab; agent-world-city.js subscribes to it too.
const missionStream=window.LocalAIMissionStream=(()=>{
 // Open only while Missions is on screen and the tab is visible: nothing else shows live mission state, and a stream
 // held open on every page keeps phones' connections awake and the page from ever going network-idle. Each (re)open
 // calls subscribers' onOpen, so they refetch what happened while it was closed.
 const subs=new Set();let es=null;
 const wanted=()=>document.visibilityState==='visible'&&!!document.querySelector('#agents.active');
 function open(){if(es)return;const s=new EventSource('/api/agents/missions/events');es=s;s.onmessage=e=>{let m;try{m=JSON.parse(e.data)}catch{return}for(const x of[...subs])try{x.onMessage?.(m)}catch{}};s.onopen=()=>{for(const x of[...subs])try{x.onOpen?.()}catch{}};s.onerror=e=>{for(const x of[...subs])try{x.onError?.(e)}catch{}}}
 function close(){if(!es)return;es.close();es=null}
 function sync(){if(subs.size&&wanted())open();else close()}
 function watch(){const v=document.getElementById('agents');if(v)new MutationObserver(sync).observe(v,{attributes:true,attributeFilter:['class']});document.addEventListener('visibilitychange',sync);sync()}
 if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',watch,{once:true});else watch();
 return{subscribe(onMessage,onError,onOpen){const sub={onMessage,onError,onOpen};subs.add(sub);try{sync()}catch(e){subs.delete(sub);throw e}return()=>{subs.delete(sub);sync()}},isOpen:()=>!!es}})();
const esc=LocalAIKit.esc;
async function req(u,o){const r=await fetch(u,o),j=await r.json().catch(()=>({}));if(!r.ok)throw Error(j.error||('HTTP '+r.status));return j}
function notice(kind,text,actions=''){const el=$('agentInlineNotice');if(!el)return;el.dataset.kind=kind||'info';el.innerHTML='<div><strong>'+esc(kind==='error'?'Needs attention':kind==='success'?'Complete':'Status')+'</strong><span>'+esc(text)+'</span></div>'+actions;el.hidden=false}
function clearNotice(){const el=$('agentInlineNotice');if(el)el.hidden=true}
function humanState(s){return ({pending:'Waiting',running:'Running',complete:'Complete',error:'Needs attention',blocked:'Blocked',needs_attention:'Needs attention',awaiting_approval:'Awaiting approval',apply_requested:'Deployment queued',applied:'Applied'})[s]||String(s||'Unknown').replaceAll('_',' ')}
function cards(){const el=$('specialistRegistry');if(!el)return;const list=catalog.filter(a=>!a.infrastructure);if(!list.length){el.innerHTML='<div class="empty">No specialists to run. Missions still pick their own team.</div>';return}if(!list.some(a=>a.id===selected))selected=list[0].id;el.innerHTML=list.map(a=>`<button class="agent-card ${a.id===selected?'active':''}" data-spec="${esc(a.id)}"><span class="agent-card__icon">${esc((a.name||a.id)[0])}</span><span><strong>${esc(a.name)}</strong><small>${esc(a.description)}</small><span class="agent-meta">${(a.capabilities||[]).slice(0,4).map(x=>`<span class="statuschip">${esc(x)}</span>`).join('')}</span></span></button>`).join('');el.querySelectorAll('[data-spec]').forEach(b=>b.onclick=()=>{selected=b.dataset.spec;cards();updateDirectActionLabel()})}
function updateDirectActionLabel(){const a=catalog.find(x=>x.id===selected&&!x.infrastructure);const b=$('specialistRunBtn');if(!b)return;b.textContent='Run '+(a?.name||'specialist');b.disabled=!a}
// The list of workers loads beside the page: only the direct-run cards wait for it.
async function loadCatalog(){const b=$('specialistRunBtn');if(b)b.disabled=true;try{const j=await req('/api/agents/catalog');catalog=Array.isArray(j?.items)?j.items:[];cards();updateDirectActionLabel()}catch(e){catalog=[];const el=$('specialistRegistry');if(el)el.innerHTML='<div class="empty">Couldn’t load the list of workers. Reload the page to try again.</div>';notice('error','Couldn’t load the list of workers: '+e.message)}}
// Workers' model: an installed model every specialist in the mission uses; empty is Automatic.
function workerModel(){if(document.body.classList.contains('diagnostics-off'))return'';return $('agentWorkerModel')?.value||''} // hidden with Advanced: never send an unseen choice
let workerModelsLoaded=false;
async function loadWorkerModels(){const sel=$('agentWorkerModel');if(!sel||workerModelsLoaded)return;try{const items=(await req('/api/agents/models')).items||[];const keep=sel.value;sel.innerHTML='<option value="">Automatic</option>'+items.map(m=>`<option value="${esc(m.name)}">${esc(m.name)}</option>`).join('');sel.value=items.some(m=>m.name===keep)?keep:'';workerModelsLoaded=true}catch{}}
function manualIds(){return $('manualRouteToggle')?.checked?[...document.querySelectorAll('[data-mission-agent]:checked')].map(x=>x.value):undefined}
function renderRoute(r){const el=$('routePreview');if(!el||!r)return;el.innerHTML=`<div class="route-head"><div><strong>${esc(r.mode==='auto'?'Automatic mission plan':'Manual mission plan')}</strong><small>${esc(r.reason||'')}</small></div><span class="statuschip">${r.workers?.length||0} specialists</span></div><div class="route-flow">${(r.workers||[]).map((w,i)=>{const m=w.routingMeta||{};return `<div class="route-step"><span class="route-step__n">${i+1}</span><span><strong>${esc(w.name)}</strong><small>${esc(w.model||'Auto model')}</small><div class="route-scorebar"><i style="width:${Math.max(0,Math.min(100,m.capabilityScore||0))}%"></i></div><small>Capability ${m.capabilityScore??'—'}% · model fit ${m.modelScore??'—'}% · ${esc(m.availability||'available')}</small><small>${esc(w.reason||'')}</small>${w.dependsOn?.length?`<small>After: ${esc(w.dependsOn.join(', '))}</small>`:''}${m.retryPolicy?.fallbackAgentId?`<small>Fallback: ${esc(m.retryPolicy.fallbackAgentId)}</small>`:''}</span></div>`}).join('')}</div>`}
async function preview(){const goal=$('agentGoal')?.value.trim();if(!goal){notice('error','Say what the team should do first.');return}clearNotice();const body={goal};const ids=manualIds();if(ids?.length)body.agentIds=ids;const wm=workerModel();if(wm)body.workerModel=wm;const j=await req('/api/agents/dispatch',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});renderRoute(j.routing);$('routePreviewWrap')?.removeAttribute('hidden');return j.routing}
function planState(plan){return (plan||[]).map((s,i)=>`<div class="timeline-step ${esc(s.state)}"><span class="timeline-dot"></span><span><strong>${esc(s.name)}</strong><small>${humanState(s.state)}</small></span></div>`).join('')}
function renderRun(r){const el=$('specialistExecution');if(!el)return;el.innerHTML=`<div class="detail-head"><div><span class="eyebrow">Direct specialist</span><h3>${esc(r.agentName)}</h3></div><span class="statuschip ${esc(r.status)}">${humanState(r.status)}</span></div><div class="timeline-vertical">${planState(r.plan)}</div><div class="execution-output">${esc(r.answer||r.error||'Waiting for output…')}</div>`;if(r.error)notice('error',r.error)}
// The story: the mission's events in sentences, newest first, a run of events from one worker under that worker.
// During a demo the story is the demo's own (same words), timed from its start ("0:12"), not the real mission's.
function renderTimeline(m){const el=$('agentTimeline'),A=window.LocalAIAgentWords;if(!el||!A)return;const D=window.LocalAIAgentWorld?.demoStory?.();if(D)m=D;const groups=A.groupStory(A.storyEvents(m)),all=m?.workers||[],pic=w=>window.LocalAIAgentWorld?.avatar?.(w)||'',t=at=>{if(D){const s=parseInt(String(at).slice(2))||0;return`<time datetime="${esc(at)}">${Math.floor(s/60)}:${String(s%60).padStart(2,'0')}</time>`}const d=Date.parse(at);return d?`<time datetime="${esc(at)}">${new Date(d).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})}</time>`:''};
 el.innerHTML=groups.length?groups.map(g=>{const w=all.find(x=>(x.id||x.agentId)===g.workerId);return `<li class="aw-story__group" data-tone="${esc(g.items[0].tone)}">${w?`<img class="awc__avatar" src="${pic(w)}" alt="" width="28" height="28">`:'<span class="aw-story__dot" aria-hidden="true"></span>'}<ol>${g.items.map(e=>`<li data-tone="${esc(e.tone)}"><span>${esc(e.text)}</span>${t(e.at)}</li>`).join('')}</ol></li>`}).join(''):'<li class="aw-story__empty">What the team does will be told here.</li>'}
function resultForWorker(id){return demoing()?null:currentMission?.results?.find(r=>r.agentId===id)||null}
function selectWorker(id){activeInspectorId=id;renderInspector();if(phone.matches&&snap==='peek')setSnap('half');window.dispatchEvent(new CustomEvent('localai:agentworld-focus',{detail:{workerId:id}}))}
// The worker card: who they are, what they are doing, what they found so far and, if stuck, why and Try again. Model,
// scores and routing are details under the card.
function renderInspector(){const el=$('agentInspector'),A=window.LocalAIAgentWords,m=window.LocalAIAgentWorld?.demoStory?.()||currentMission;if(!el||!A)return;const w=(m?.workers||[]).find(x=>x.id===activeInspectorId);el.hidden=!w;if(!w){el.innerHTML='';return}
 const r=resultForWorker(w.id),rm=w.routingMeta||{},b=A.stateBadge(w.state),bad=w.state==='error'||w.state==='blocked',out=String(r?.answer||''),src=(r?.evidenceRecords||[]).length||(r?.evidence||[]).length;
 el.innerHTML=`<div class="aw-worker__head"><img class="awc__avatar" src="${window.LocalAIAgentWorld?.avatar?.(w)||''}" alt="" width="48" height="48"><div><h2 id="awWorkerName">${esc(A.workerName(w))}</h2><p>${esc(A.workerRole(w))}</p></div><span class="badge badge--${b.tone}">${esc(b.label)}</span><button type="button" class="aw-worker__close" id="awWorkerClose" aria-label="Close ${esc(A.workerName(w))}">×</button></div>
 <p class="aw-worker__now${bad?' is-bad':''}">${esc(A.workerStep(w,m))}</p>${bad?`<div class="aw-worker__fix"><span>${w.state==='error'?'Trying again runs the mission again from the start.':'It starts when the workers before it finish.'}</span>${w.state==='error'&&!demoing()?'<button type="button" class="btn-primary" id="agentRetryBtn">Try again</button>':''}</div>`:''}
 ${out?`<details class="aw-worker__out"${out.length<600?' open':''}><summary>What ${esc(A.workerName(w))} found${src?` · ${src} source${src===1?'':'s'}`:''}</summary><div class="aw-worker__text">${esc(out)}</div></details>`:''}
 <dl class="aw-worker__dev" data-diagnostic><dt>Model</dt><dd>${esc(w.model||r?.model||'Automatic')}</dd><dt>Skill fit</dt><dd>${rm.capabilityScore??'—'}%</dd><dt>Model fit</dt><dd>${rm.modelScore??'—'}%</dd><dt>Grounding</dt><dd>${rm.groundingRequired===false?'Not required':'Required'}</dd><dt>Fallback</dt><dd>${esc(rm.retryPolicy?.fallbackAgentId||'None')}</dd>${w.reason?`<dt>Assignment rationale</dt><dd>${esc(w.reason)}</dd>`:''}</dl>`;
 $('awWorkerClose').onclick=()=>{activeInspectorId='';renderInspector();refocusCrew(w.id)};const t=$('agentRetryBtn');if(t)t.onclick=retryMission}
function refocusCrew(id){window.LocalAIUI?.refocus?.(id,{within:'#awcRoster',key:'awcRoster',control:':scope'})||document.querySelector(`#awcRoster [data-awc-roster="${CSS.escape(id)}"]`)?.focus()}
function missionSummary(m){const done=(m.workers||[]).filter(w=>w.state==='complete').length,total=(m.workers||[]).length;return {done,total,percent:total?Math.round(done/total*100):0}}
function renderControl(){const el=$('awControlBody');if(!el)return;const demo=window.LocalAIAgentWorld?.demoStory?.(),m=demo||currentMission,C=window.LocalAIMissionControl;if(!C){if(!m)el.innerHTML=`<p class="aw-results__none">${historyState==='down'?'The mission plan couldn’t be loaded.':'Start a mission to see its plan.'}</p>`;return}C.render({el,mission:m,demo:!!demo,historyState,feedSeen,onWorker:selectWorker,onStory:()=>{if(phone.matches)setSnap('full');document.querySelector('.aw-story-box')?.scrollIntoView({block:'start',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'})},onNeeds:target=>{const n=target||$('awNeeds');if(n&&(target||!n.hidden)){if(phone.matches)setSnap('full');n.scrollIntoView({block:'start',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'})}else window.LocalAIUI?.toast?.('No open mission decisions')}})}
function renderMission(m){if(!m)return;currentMission=m;if(m.routing)renderRoute(m.routing);const s=missionSummary(m),A=window.LocalAIAgentWords,st=A?.statusSentence(m),headline=$('agentMissionHeadline'),meta=$('agentMissionMeta'),progress=$('agentMissionProgress');if(headline)headline.textContent=m.goal||'Mission';if(meta)meta.textContent=st?.text||'';if(progress)progress.style.width=s.percent+'%';progress?.parentElement?.setAttribute('aria-valuenow',String(s.percent));renderHead(m);renderTimeline(m);renderInspector();renderControl();renderResults();clearNotice()}
// The faceplate (Pi Hub A7 plan, decision 9): the mission's lamp, readout, goal, readings and actions, from
// LocalAIAgentWords.missionPlate. The phone's peek keeps one action for the state the mission is in: Retry mission
// (stopped), See the answer (done), Watch live (running, camera not following), New mission (none). Running with the
// camera already following needs no loud action: the peek offers a quiet See the crew. [action, label, quiet]
function primaryFor(m){const t=window.LocalAIAgentWords?.statusSentence(m)?.tone||'idle';return t==='attention'?['retry','Retry mission']:t==='done'?['result','See the answer']:t==='working'?(window.LocalAIAgentWorld?.following?.()?['crew','See the crew',true]:['watch','Watch live']):['start','New mission']}
let historyState='loading',feedSeen=false; // feedSeen: the live feed has opened at least once
function renderPlate(m,demo){const A=window.LocalAIAgentWords,plate=$('awPlate');if(!A||!plate)return;
 const loading=!m&&!demo&&historyState==='loading';plate.setAttribute('aria-busy',String(loading));if(loading)return;
 const p=A.missionPlate(m,{demo}),lamp=$('awLamp'),ro=$('awReadout'),cap=$('awTitle'),now=$('awStatus'),dl=$('awReadings');
 if(lamp){lamp.hidden=!p.lamp;if(p.lamp){lamp.className='ui-chip ui-chip--'+p.lamp.tone;lamp.textContent=p.lamp.word}}
 if(ro){ro.hidden=!p.readout;ro.innerHTML=p.readout?esc(p.readout.value)+(p.readout.unit?`<span class="ui-readout__unit">${esc(p.readout.unit)}</span>`:''):''}
 if(cap)cap.textContent=p.caption;
 if(now){now.hidden=!p.note;now.textContent=p.note||''}
 if(dl){dl.hidden=!p.readings.length;dl.innerHTML=p.readings.map(r=>`<div><dt>${esc(r.label)}</dt><dd>${esc(r.value)}</dd></div>`).join('')}
 // Each action has one button: primary first, the rest outlined. Retry waits while it starts.
 const ids={result:'awPrimary',retry:'awRetry',start:'awNew',demo:'awEmptyDemo'},want=new Map(p.actions.map(x=>[x.id,x]));
 const first=p.actions.find(x=>x.primary),head=$('awPrimary');
 for(const [id,el] of Object.entries(ids)){const b=$(el);if(!b||el==='awPrimary')continue;const x=want.get(id);b.hidden=!x||x===first;if(x)b.textContent=x.label}
 if(head){head.hidden=!first;if(first){head.textContent=first.label;head.dataset.action=first.id}}
 for(const id of['awPrimary','awRetry']){const b=$(id);if(b&&(id==='awRetry'||b.dataset.action==='retry'))b.disabled=retrying}}
function renderHead(m){const A=window.LocalAIAgentWords,st=A?.statusSentence(m||null),page=$('agents');if(!st)return;
 // Answer first once the mission is done; until then it follows the story (A7 plan, decision 9). Only while it is on
 // this page: Work's run view borrows some sections.
 const body=$('awSheetBody'),res=body?.querySelector(':scope>.aw-results');if(res){const done=st.tone==='done'&&!window.LocalAIAgentWorld?.demoing?.(),at=done?body.querySelector(':scope>.agent-mission-strip'):body.querySelector(':scope>.aw-all-box');if(at&&(done?at.nextElementSibling!==res:at.previousElementSibling!==res))done?at.after(res):at.before(res)}
 // A demo owns the city, crew and story, so the faceplate says it is one (not the real mission's goal and status); the
 // Demo · Stop chip is its action. Stopping it renders the real mission again.
 const demo=!!window.LocalAIAgentWorld?.demoing?.();renderPlate(m,demo);
 if(demo){page?.setAttribute('data-aw-state','demo');for(const id of['awPeekRetry']){const b=$(id);if(b)b.hidden=true}return}
 page?.setAttribute('data-aw-state',m?st.tone:'idle');
 const [action,label,quiet]=primaryFor(m),peek=$('awPeekAction');
 if(peek){peek.hidden=false;peek.textContent=label;peek.dataset.action=action;peek.classList.toggle('btn-primary',!quiet);peek.classList.toggle('btn-outline',!!quiet);if(action==='retry')peek.disabled=retrying}
 // Partly failed (it finished, but a worker stopped or never started): Retry beside See the answer on the peek. Work's
 // run view borrows only the city, so this never doubles its Retry.
 const partly=m?.status==='complete'&&(m.workers||[]).some(w=>(w.state==='error'||w.state==='blocked')&&!/-followup-\d+$/.test(String(w.id||'')));const pr=$('awPeekRetry');if(pr){pr.hidden=!partly;pr.disabled=retrying}
 document.querySelectorAll('[data-aw-menu="copy"],[data-aw-menu="replay"]').forEach(b=>b.disabled=b.dataset.awMenu==='copy'?!m?.answer:!(m?.timeline||[]).length||m?.status==='running')}
function doPrimary(action){if(action==='retry')return retryMission();else if(action==='result')showResult();else if(action==='demo')window.LocalAIAgentWorld?.demo?.();else if(action==='watch')window.LocalAIAgentWorld?.follow?.(true);else if(action==='crew'){if(phone.matches)setSnap('half');document.querySelector('#awcRoster [data-awc-roster]')?.focus({preventScroll:phone.matches})}else openStart();renderHead(currentMission)}
function showResult(){const r=document.querySelector('#agents .aw-results');if(phone.matches)setSnap('full');r?.scrollIntoView?.({block:'start',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});$('agentResultBody')?.focus({preventScroll:true})}
// ⋯ menu: Start a new mission, Watch the replay, Open in Work, Copy result, All missions.
function setupMenu(){const btn=$('awMoreBtn'),menu=$('awMenu');if(!btn||!menu)return;const items=()=>[...menu.querySelectorAll('[role^=menuitem]:not(:disabled)')].filter(x=>x.offsetParent);
 const outside=e=>{if(!menu.hidden&&!menu.contains(e.target)&&!btn.contains(e.target)&&!e.target.closest?.('#uxHeaderAction'))close(false)};
 const close=(focus=true)=>{if(menu.hidden)return;menu.hidden=true;document.removeEventListener('pointerdown',outside);btn.setAttribute('aria-expanded','false');if(focus)(phone.matches?document.getElementById('uxHeaderAction'):btn)?.focus()};
 const open=()=>{menu.hidden=false;document.addEventListener('pointerdown',outside);btn.setAttribute('aria-expanded','true');items()[0]?.focus()};
 window.LocalAIAgentMenu={toggle:()=>menu.hidden?open():close()};btn.onclick=()=>menu.hidden?open():close();
 menu.addEventListener('keydown',e=>{const l=items(),i=l.indexOf(document.activeElement);if(e.key==='Escape'){e.preventDefault();close()}else if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();l[(i+(e.key==='ArrowDown'?1:-1)+l.length)%l.length]?.focus()}else if(e.key==='Tab')close(false)});
 menu.addEventListener('click',async e=>{const v=e.target.closest('[data-aw-view]');if(v){const k=v.dataset.awView;if(k==='theater'||k==='fit')close(false);window.LocalAIAgentWorld?.view?.(k);return}const b=e.target.closest('[data-aw-menu]');if(!b)return;close(false);const m=currentMission,a=b.dataset.awMenu;
  if(a==='new')doPrimary('start');
  else if(a==='replay'&&m)window.dispatchEvent(new CustomEvent('localai:agentworld-replay-mission',{detail:{mission:m,play:true}}));
  else if(a==='all')window.LocalAIRouter?.go('#work?kind=missions');
  else if(a==='demo')window.LocalAIAgentWorld?.demo?.();
  else if(a==='work'){let id='';try{id=((await req('/api/runs?kind=missions&limit=60')).items||[]).find(x=>(x.meta?.missionId||x.output?.missionId||x.source?.id||x.meta?.sourceId)===m?.id)?.id||''}catch{}if(id&&window.LocalAIRuns)window.LocalAIRuns.show(id);else window.LocalAIRouter?.go('#work?kind=missions')}
  else if(a==='copy'&&m?.answer){try{await navigator.clipboard.writeText(m.answer);window.LocalAIUI?.toast?.('Answer copied')}catch{window.LocalAIUI?.toast?.('Couldn’t copy. Select the answer and copy it instead.')}}});
 window.LocalAIShell?.setAction('agents',{icon:'more',label:'More',onClick:()=>window.LocalAIAgentMenu.toggle()})}
// Retry runs the same goal again as a new mission (POST /api/agents/missions/start, the start sheet's path); Work's
// Retry is the run ledger's /api/runs/retry and stays in Work. The buttons wait while it starts.
let retrying=false;
// It sends what the mission was started with (project, web search, picked workers, worker model), not the start sheet's
// current choices, and leaves the sheet as the owner left it. Nothing is retried during a demo.
const demoing=()=>!!window.LocalAIAgentWorld?.demoing?.();
async function retryMission(){const m=currentMission;if(!m?.goal||retrying||demoing())return;const r=m.routing||{},body={goal:m.goal,projectId:m.projectId||''};if(m.policy?.allowWeb)body.webSearch=true;if(r.mode==='manual'&&r.selectedAgentIds?.length)body.agentIds=r.selectedAgentIds;if(r.workerModel)body.workerModel=r.workerModel;retrying=true;renderHead(m);try{await startMission(body)}finally{retrying=false;renderHead(currentMission)}}
// The result: Summary first (or why there is none), then what each worker found (one fold each), then the sources as
// links. The routing decision is a developer detail.
function renderResults(){const el=$('agentResultBody'),A=window.LocalAIAgentWords,m=currentMission;if(!el||!A)return;if(window.LocalAIAgentWorld?.demoing?.()){el.innerHTML='<p class="aw-results__none">This is a demo — no result is saved.</p>';return}if(!m){el.innerHTML='<p class="aw-results__none">The result will be here when the team finishes.</p>';return}
 const rs=m.results||[],seen=new Set(),src=[];for(const r of rs){for(const e of r.evidenceRecords||[]){const k=e.source||e.url||e.title;if(k&&!seen.has(k)){seen.add(k);src.push({title:e.title||k,url:e.url||e.source||''})}}for(const e of r.evidence||[]){if(e&&!seen.has(e)){seen.add(e);src.push({title:e,url:e})}}}
 const link=e=>/^https?:\/\//i.test(e.url)?`<a href="${esc(e.url)}" target="_blank" rel="noopener">${esc(e.title)}</a>`:`<span>${esc(e.title)}</span>`,pic=r=>window.LocalAIAgentWorld?.avatar?.({id:r.agentId})||'';
 el.innerHTML=`<h3>Summary</h3>${m.answer?`<div class="aw-results__text">${esc(m.answer)}</div>`:`<p class="aw-results__none">${esc(A.summaryWhy(m))}</p>`}
 <h3>What each worker found</h3>${rs.length?rs.map(r=>{const w={id:r.agentId,name:r.agentName},b=A.stateBadge(r.partial?'partial':r.status);return `<details class="aw-results__worker"><summary><img class="awc__avatar" src="${pic(r)}" alt="" width="28" height="28"><span>${esc(A.workerName(w))}</span><span class="badge badge--${b.tone}">${esc(b.label)}</span></summary><div class="aw-results__text">${esc(r.answer||(r.partial&&r.notes?'Partial notes (it stopped before writing up):\n'+r.notes:'')||(r.status==='error'?A.workerStep({id:r.agentId,state:'error',error:r.error,errorCode:r.errorCode},m):'Nothing yet.'))}</div></details>`}).join(''):'<p class="aw-results__none">Nothing yet.</p>'}
 <h3>Sources</h3>${src.length?`<ul class="aw-results__sources">${src.map(e=>`<li>${link(e)}</li>`).join('')}</ul>`:'<p class="aw-results__none">No sources were used.</p>'}
 <details class="aw-results__dev" data-diagnostic><summary>Routing</summary><pre class="agent-result-pre">${m.routing?esc(JSON.stringify(m.routing,null,2)):'No routing recorded.'}</pre></details>`}
// History lives in Work › Missions; this page only needs the missions to pick the one to show.
// A down source is never shown as empty (A7 P8): the notice above the faceplate says which one, in the phrase table's
// words, and the faceplate keeps the mission it last had.
function pageNotice(key,text){const el=$('awNotice');if(!el)return;const all=pageNotice.on||(pageNotice.on=new Map());if(text)all.set(key,text);else all.delete(key);el.textContent=[...all.values()].join(' ');el.hidden=!all.size;paintSources()}
async function loadHistory(){try{const j=await req('/api/agents/missions');history=j.items||j.missions||[];historyState='ok';pageNotice('missions','');if(!currentMission){const m=history.find(m=>m.status==='running')||history[0];if(m)renderMission(m);else{renderHead(null);renderControl()}}else renderHead(currentMission)}
 catch{const first=historyState==='loading';historyState=first?'down':historyState;pageNotice('missions',window.ApplianceNeeds?.PHRASES?.source_down?.replace('{name}','The missions list')+(currentMission?'. Showing the mission as it was last seen.':'. Checking again when the page opens.'));if(first&&!currentMission)renderPlateDown()}
 loadNeedsHere();paintSources()}
function renderPlateDown(){const plate=$('awPlate');if(!plate)return;plate.setAttribute('aria-busy','false');const lamp=$('awLamp'),ro=$('awReadout'),cap=$('awTitle');if(lamp){lamp.hidden=false;lamp.className='ui-chip ui-chip--unknown';lamp.textContent='Unknown'}if(ro){ro.hidden=true;ro.textContent=''}if(cap)cap.textContent='The missions couldn’t be loaded, so this can’t say whether any are running.';for(const id of['awPrimary','awRetry','awEmptyDemo'])$(id)&&($(id).hidden=true);const n=$('awNew');if(n){n.hidden=false;n.textContent='New mission'}renderControl()}
// Needs you here: this page's items from Local AI's Needs you (needs-you.js pick), the missions that stopped and need a
// look. Drawn by the kit like Home's; hidden when none, and when the list can't be read (the notice says so).
async function loadNeedsHere(){const sec=$('awNeeds'),box=$('awNeedsList'),N=window.LocalAINeedsYou,K=window.ApplianceNeeds;if(!sec||!box)return;
 let runs;try{runs=(await req('/api/runs?kind=missions&limit=60')).items||[];pageNotice('runs','')}catch{pageNotice('runs',(K?.PHRASES?.source_down||'{name} isn’t answering').replace('{name}','Work')+', so missions that need you may be missing here.');sec.hidden=true;return}
 const items=N&&K?N.group(N.pick(runs)).map(g=>{const r=g.run,c=r.card||{},n=g.runs.length;return{id:'run:'+r.id,source:'Local AI',tone:r.status==='failed'?'bad':'attention',title:c.title||r.title||'Mission',detail:[n>1?`Stopped ×${n}`:c.badge?.label,c.summary].filter(Boolean).join(' · ')||'Stopped',link:'#run/'+encodeURIComponent(r.id)}}):[];
 sec.hidden=!items.length;box.replaceChildren(...(items.length?[K.renderList(items,{here:new URL(location.href),self:'Local AI'})]:[]))}
// Sources: where this page's facts come from and whether each answered (A7 P1). The city's outside readings (the
// printer, the workshop display) come from Main Street's world feed.
function paintSources(){const el=$('awSources');if(!el)return;const on=pageNotice.on||new Map(),chip=(name,state)=>`<span>${esc(name)}: <span class="ui-chip ui-chip--${state==='ok'?'ok':state==='bad'?'bad':'unknown'}">${state==='ok'?'Answering':state==='bad'?'Not answering':'Not read yet'}</span></span>`;
 const city=window.LocalAIAWLandmarks?.state?.()?'ok':'unknown',seen=s=>historyState==='loading'?'unknown':s;
 el.innerHTML='Sources: '+chip('Missions',seen(on.has('missions')?'bad':'ok'))+chip('Work',on.has('runs')?'bad':seen('ok'))+chip('Live feed',on.has('feed')?'bad':feedSeen?'ok':'unknown')+chip('The city’s readings',city)}

// Start: the plan is checked first (so a bad goal is said in the sheet), then the mission starts; the sheet closes,
// the camera flies to Command Center and the city wakes. A failure stays in the sheet (or a toast, from Try again).
// A start from the sheet ends a demo first, so no real mission starts while the demo is shown.
async function startMission(e){const given=e?.goal?e:null;if(given&&demoing())return;const goal=given?.goal||$('agentGoal')?.value.trim(),open=$('awStart')?.open;if(!goal){notice('error','Say what the team should do first.');$('agentGoal')?.focus();return}window.LocalAIAgentWorld?.live?.();let body=given;if(!body){body={goal,projectId:$('agentProject')?.value||''};const ids=manualIds();if($('agentWebSearch')?.checked)body.webSearch=true;if(ids?.length)body.agentIds=ids;const wm=workerModel();if(wm)body.workerModel=wm}const b=$('missionRunBtn');if(b){b.disabled=true;b.textContent='Starting…'}clearNotice();
 try{if(!given)await preview();const j=await req('/api/agents/missions/start',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});closeStart();if(j.mission){currentMission=null;renderMission(j.mission);window.dispatchEvent(new CustomEvent('localai:agentworld-mission',{detail:{mission:j.mission}}))}window.dispatchEvent(new Event('localai:agentworld-start'));window.LocalAIUI?.toast?.('The team is on it');loadHistory()}
 catch(e){if(open)notice('error','Couldn’t start the mission: '+e.message);else window.LocalAIUI?.toast?.('Couldn’t start the mission: '+e.message)}finally{if(b){b.disabled=false;b.textContent='Start'}}}
// The start sheet: one text box, the team in words as you type, two plain options, and Advanced.
// Closed, focus goes back to whatever opened it, again once the sheet's history.back() has landed.
let teamTimer=0,teamFor='';
function openStart(){const d=$('awStart');if(!d||d.open)return;const o=document.activeElement;clearNotice();
 window.LocalAIUI.showSheet(d,reopened=>{if(reopened)return;const back=()=>{if(o?.isConnected&&document.activeElement!==o)o.focus()};back();window.LocalAIUI.afterSheetPop(()=>{back();requestAnimationFrame(()=>requestAnimationFrame(back))})});
 $('agentGoal')?.focus();renderTeam()}
function closeStart(){const d=$('awStart');if(d?.open)d.close()}
function renderTeam(){const g=$('agentGoal')?.value.trim()||'',el=$('awTeam');
 // A change to Local AI itself offers Claude Code (self-change.js).
 window.LocalAISelfChange?.follow($('awSelfChange'),g,{text:()=>$('agentGoal').value.trim(),from:'agentWorld',anyway:startMission,onHanded:()=>{$('agentGoal').value='';renderTeam();closeStart()}});if(!el)return;clearTimeout(teamTimer);if(!g){el.innerHTML='';teamFor='';return}if(g===teamFor)return;
 teamTimer=setTimeout(async()=>{let r;try{const body={goal:g},ids=manualIds();if(ids?.length)body.agentIds=ids;r=(await req('/api/agents/dispatch',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})).routing}catch{return}if(($('agentGoal')?.value.trim()||'')!==g)return;teamFor=g;renderRoute(r);
  const p=window.LocalAIAgentWords?.teamPreview(r?.workers||[]);if(!p?.text){el.innerHTML='';return}el.innerHTML='<span class="aw-team__label">Who’s on the team</span><span class="aw-team__faces">'+p.workers.map(w=>'<img class="awc__avatar" src="'+(window.LocalAIAgentWorld?.avatar?.(w)||'')+'" alt="" width="32" height="32">').join('')+'</span><p>'+esc(p.text)+'</p>'},450)}
function setupStart(){const d=$('awStart');if(!d)return;$('awStartClose').onclick=closeStart;d.addEventListener('click',e=>{if(e.target===d)closeStart()});$('agentGoal')?.addEventListener('input',renderTeam);
 $('awNew')?.addEventListener('click',openStart);$('awEmptyDemo')?.addEventListener('click',()=>window.LocalAIAgentWorld?.demo?.());window.LocalAIAgentStart={open:openStart}}
async function runSpecialist(){const goal=$('agentGoal')?.value.trim();if(!goal){notice('error','Enter an objective first.');return}const b=$('specialistRunBtn');if(b)b.disabled=true;try{const j=await req('/api/agents/specialist/run',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({agentId:selected,goal,projectId:$('agentProject')?.value||''})});renderRun(j.run)}catch(e){notice('error',e.message)}finally{if(b)b.disabled=false}}
function setupAdvanced(){const toggle=$('agentAdvancedToggle'),panel=$('agentAdvancedPanel');if(toggle&&panel)toggle.onclick=()=>{const open=panel.hidden;panel.hidden=!open;if(open)loadWorkerModels();toggle.setAttribute('aria-expanded',String(open));toggle.textContent=open?'Hide advanced':'Advanced'};$('manualRouteToggle')?.addEventListener('change',e=>{$('manualRouteOptions').hidden=!e.target.checked})}
async function init(){if(!$('specialistRegistry'))return;setupSheet();const historyLoaded=loadHistory();setupAdvanced();setupMenu();setupStart();for(const id of ['awPrimary','awPeekAction'])$(id)?.addEventListener('click',e=>doPrimary(e.currentTarget.dataset.action));for(const id of ['awRetry','awPeekRetry'])$(id)?.addEventListener('click',retryMission);window.addEventListener('localai:agentworld-follow',()=>renderHead(currentMission));window.addEventListener('localai:agentworld-services',paintSources);window.addEventListener('localai:mission-control-ready',renderControl);if(window.LocalAIMissionControl)renderControl();window.addEventListener('localai:agentworld-demo',()=>{renderHead(currentMission);renderTimeline(currentMission);renderControl();renderResults();renderInspector()});$('routePreviewBtn')?.addEventListener('click',()=>preview().catch(e=>notice('error',e.message)));$('specialistRunBtn')?.addEventListener('click',runSpecialist);$('missionRunBtn')?.addEventListener('click',startMission);loadCatalog();await historyLoaded;try{source=source||missionStream.subscribe(m=>{const ix=history.findIndex(x=>x.id===m.id);if(ix>=0)history[ix]=m;else history.unshift(m);if(!currentMission||m.id===currentMission.id)renderMission(m)},()=>pageNotice('feed','The live mission feed isn’t answering. Reconnecting; what is shown may be behind.'),()=>{feedSeen=true;pageNotice('feed','');loadHistory()})}catch{pageNotice('feed','The live mission feed isn’t available here. Missions show as they were when the page loaded.')}}
// ---- Phone: everything but the city is a bottom sheet over it, with three snaps ----
// peek (the status sentence and the crew's portraits), half, full. Drag the top of the sheet, tap the handle to step
// up, Back to lower it (one history entry while it is up). At peek the body is inert, so focus never lands in what is
// off screen. On wider screens the same element is the rail beside the city and none of this applies.
const phone=matchMedia('(max-width:760px)');let snap='peek',releaseSheet=null,dragEnd=-1e9;
function sheetY(s,to){const h=s.clientHeight,peek=s.querySelector('.aw-sheet__top')?.offsetHeight||112;return to==='full'?0:to==='half'?Math.round(h*.45):h-peek}
function setSnap(to,{fromBack=false}={}){
 const s=$('awSheet'),handle=$('awSheetHandle'),body=$('awSheetBody');if(!s)return;snap=to;s.dataset.snap=to;s.classList.remove('is-dragging');
 if(to==='peek')s.style.removeProperty('--aw-y');else s.style.setProperty('--aw-y',sheetY(s,to)+'px');
 const up=to!=='peek'&&phone.matches;handle?.setAttribute('aria-expanded',String(up));handle?.setAttribute('aria-label',up?'Show less':'Show mission details');if(body)body.inert=phone.matches&&!up;
 if(up&&!releaseSheet&&window.LocalAIUI?.sheetHistory)releaseSheet=LocalAIUI.sheetHistory(s,()=>{releaseSheet=null;setSnap('peek',{fromBack:true})});
 if(!up&&releaseSheet){const r=releaseSheet;releaseSheet=null;if(!fromBack)r()}
}
function setupSheet(){
 const s=$('awSheet'),top=s?.querySelector('.aw-sheet__top'),page=$('agents');if(!top)return;let d=null;
 // Capture the pointer only once it moves, so a tap still clicks the handle.
 // The stage sits between the header and the tab bar: measure both (they follow the safe areas).
 const measure=()=>{const strip=document.getElementById('uxPageStrip'),b=Math.max(document.getElementById('uxContextBar')?.getBoundingClientRect().bottom||0,strip&&!strip.hidden&&strip.getBoundingClientRect().height>0?strip.getBoundingClientRect().bottom:0);if(b>0)page.style.setProperty('--aw-top',Math.round(b)+'px');const n=document.getElementById('uxMobileNav')?.getBoundingClientRect();if(n?.height)page.style.setProperty('--aw-bottom',Math.max(0,Math.round(innerHeight-n.top))+'px');if(snap!=='peek')s.style.setProperty('--aw-y',sheetY(s,snap)+'px')};
 $('awSheetHandle').addEventListener('click',()=>{if(performance.now()-dragEnd<300)return;setSnap(snap==='peek'?'half':snap==='half'?'full':'peek')});
 s.querySelector('.aw-sheet__peek').addEventListener('click',e=>{if(performance.now()-dragEnd>=300&&snap==='peek'&&!e.target.closest('.aw-sheet__retry'))setSnap('half')});
 top.addEventListener('pointerdown',e=>{if(!phone.matches||e.button>0||e.target.closest?.('.awc__scrub'))return;d={id:e.pointerId,y:e.clientY,t:e.timeStamp,from:sheetY(s,snap),moved:false}});
 top.addEventListener('pointermove',e=>{if(!d||e.pointerId!==d.id)return;const dy=e.clientY-d.y;if(!d.moved&&Math.abs(dy)<6)return;if(!d.moved)try{top.setPointerCapture(e.pointerId)}catch{}d.moved=true;s.classList.add('is-dragging');s.style.setProperty('--aw-y',Math.max(0,Math.min(sheetY(s,'peek'),d.from+dy))+'px')});
 const end=e=>{if(!d||e.pointerId!==d.id)return;const was=d;d=null;if(!was.moved)return;dragEnd=performance.now();
  // Where the sheet would come to rest at this speed picks the snap.
  const dy=e.clientY-was.y,v=dy/Math.max(1,e.timeStamp-was.t),y=was.from+dy+v*160;
  setSnap(['full','half','peek'].reduce((a,b)=>Math.abs(sheetY(s,b)-y)<Math.abs(sheetY(s,a)-y)?b:a))};
 top.addEventListener('pointerup',end);top.addEventListener('pointercancel',end);
 // Leaving the page or the phone layout lowers the sheet without a history step.
 new MutationObserver(()=>{if(!page.classList.contains('active')&&snap!=='peek'){const r=releaseSheet;releaseSheet=null;setSnap('peek',{fromBack:true});r?.()}else if(page.classList.contains('active')){measure();requestAnimationFrame(measure)}}).observe(page,{attributes:true,attributeFilter:['class']});
 phone.addEventListener?.('change',()=>setSnap('peek'));window.addEventListener('resize',measure);
 // Work's strip is drawn (or shown) after the page opens: follow it and the top bar, so the stage always starts under them.
 // The shell builds both on window load, which can be after this runs and after the page is open: watch for them until both exist.
 if('ResizeObserver' in window){const ro=new ResizeObserver(()=>{if(page.classList.contains('active'))measure()}),seen=new Set();
  const watch=()=>{for(const id of['uxPageStrip','uxContextBar']){const el=document.getElementById(id);if(el&&!seen.has(el)){seen.add(el);ro.observe(el)}}return seen.size===2};
  if(!watch()){const mo=new MutationObserver(()=>{if(watch())mo.disconnect()});mo.observe(document.body,{childList:true,subtree:true})}}
 measure();setSnap('peek')
}
window.addEventListener('localai:agentworld-select',e=>{if(e.detail?.workerId)selectWorker(e.detail.workerId)});
window.LocalAISpecialists={init,preview,renderMission};
// Home starts a mission here: 202 {runId} comes back at once and the run view follows the mission. A failure fails the pending view and throws.
window.LocalAIMissions={async start(goal,{pending,agentIds,projectId,webSearch}={}){let j;try{j=await req('/api/agents/missions/start',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({goal,projectId:projectId||'',agentIds:agentIds?.length?agentIds:undefined,webSearch:webSearch===true||undefined,async:true})});if(!j.runId)throw Error('The mission did not start. Try again.')}catch(e){pending?.fail(e.message||'Something went wrong.');throw e}pending?.resolve(j.runId)},
 // The run view's body shows a mission this way: select it (live while it runs, replayed once it ended), and make Agent World re-measure.
 async show(missionId,{replay=true,alive}={}){let m=null;try{m=(await req('/api/agents/mission?id='+encodeURIComponent(missionId))).mission}catch{}if(!m||(alive&&!alive()))return false;window.LocalAIAgentWorld?.live?.();renderMission(m);if(replay&&m.status!=='running')window.dispatchEvent(new CustomEvent('localai:agentworld-replay-mission',{detail:{mission:m}}));else window.dispatchEvent(new CustomEvent('localai:agentworld-mission',{detail:{mission:m}}));requestAnimationFrame(()=>window.dispatchEvent(new Event('resize')));return true}};
document.addEventListener('DOMContentLoaded',()=>init().catch(e=>notice('error',e.message)));
})();

// ==== mobile-overhaul.js ====
(() => {
  'use strict';

  const isPhone = () => window.matchMedia('(max-width: 760px)').matches;
  const TRUTH_REFRESH_MS = 30000;
  const TRUTH_RETRY_MS = 5000;
  let truthRefreshTimer = 0;
  let lastTruthSnapshot = null;
  const esc=LocalAIKit.esc;

  function activateView(view) {
    const target = document.getElementById(view);
    if (!target) return false;
    document.querySelectorAll('.view').forEach((item) => item.classList.toggle('active', item === target));
    document.querySelectorAll('.navbtn[data-view]').forEach((item) => item.classList.toggle('active', item.dataset.view === view));
    window.scrollTo({ top: 0, behavior: 'instant' });
    return true;
  }

  // A page opened by tapping goes through the router, so Back follows it; hidden pages keep their own page.
  const routed = (view) => !!window.LocalAIRouter && window.LocalAIViews?.view(view)?.domain !== 'hidden' && (window.LocalAIRouter.go('#' + view), true);

  function navigate(view) {
    if (!view) return;
    if (view === 'models' && activateView(view)) { window.LocalAIRouter?.go('#models'); return; }
    if (routed(view)) return;
    if (typeof window.showView === 'function') {
      window.showView(view);
      return;
    }
    const button = [...document.querySelectorAll('.navbtn[data-view]')]
      .find((item) => item.dataset.view === view);
    if (button) button.click();
  }



  function installMobileHeader() {
    const main = document.querySelector('main');
    if (!main || main.querySelector('.mobile-header')) return;

    main.id = main.id || 'main-content';

    if (!document.querySelector('.skip-link')) {
      const skip = document.createElement('a');
      skip.className = 'skip-link';
      skip.href = '#main-content';
      skip.textContent = 'Skip to content';
      document.body.prepend(skip);
    }

    const header = document.createElement('div');
    header.className = 'mobile-header';
    header.innerHTML = `
      <div class="mobile-brand" aria-label="Local AI">
        <span class="mobile-brand-mark" aria-hidden="true"></span>
        <span>
          <span class="mobile-brand-name">Local AI</span>
          <span class="mobile-brand-sub">Private AI on your machine</span>
        </span>
      </div>
      <button class="pill mobile-health-button" type="button" aria-label="Open system status">
        <span id="mobileHeaderDot" class="dot"></span>
        <span id="mobileHeaderState">Checking…</span>
      </button>`;

    main.prepend(header);
    header.querySelector('.mobile-health-button')?.addEventListener('click', () => navigate('status'));
  }

  function mirrorHealthState() {
    const sourceDot = document.getElementById('homeDot');
    const sourceState = document.getElementById('homeState');
    const targetDot = document.getElementById('mobileHeaderDot');
    const targetState = document.getElementById('mobileHeaderState');
    if (!sourceDot || !targetDot || !targetState) return;

    targetDot.className = sourceDot.className;
    targetState.textContent = sourceState?.textContent || 'Checking…';
  }

  function improveViewportBehavior() {
    document.querySelectorAll('input, textarea').forEach((input) => {
      input.addEventListener('focus', () => {
        if (!isPhone()) return;
        window.setTimeout(() => input.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }), 80);
      }, { passive: true });
    });

    document.addEventListener('click', (event) => {
      const navButton = event.target.closest?.('.navbtn');
      if (navButton && isPhone()) window.scrollTo({ top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    }, { passive: true });
  }

  function formatBytes(value) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    const amount = bytes / (1024 ** index);
    return `${amount >= 10 || index === 0 ? amount.toFixed(0) : amount.toFixed(1)} ${units[index]}`;
  }


  function ensureAttentionSurface() {
    const existing = document.getElementById('truthAttention');
    if (existing) return existing;

    const home = document.getElementById('home');
    const hero = home?.querySelector('.workspace-hero');
    if (!home) return null;

    const section = document.createElement('section');
    section.id = 'truthAttention';
    section.className = 'card truth-attention';
    section.dataset.state = 'clear';
    section.hidden = true;
    section.setAttribute('aria-labelledby', 'truthAttentionTitle');
    section.innerHTML = `
      <div class="truth-attention-head">
        <div>
          <h2 id="truthAttentionTitle">Attention</h2>
          <p id="truthAttentionSummary">Checking what Local AI can do right now…</p>
        </div>
        <span id="truthAttentionCount" class="pill truth-attention-count" hidden></span>
      </div>
      <div id="truthAttentionList" class="truth-attention-list" aria-live="polite"></div>`;

    // Directly under the command box: the one card on Home that asks something of the user.
    if (hero?.parentNode === home) hero.insertAdjacentElement('afterend', section);
    else home.prepend(section);
    return section;
  }

  // gpu-panel.js is not in the shell: one fetch on first use (this page, or an image refused for the GPU).
  let gpuPanelScript = null;
  function loadGpuPanel() {
    return gpuPanelScript ||= new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = '/gpu-panel.js';
      script.onload = () => resolve(window.LocalAIGpu);
      script.onerror = () => { gpuPanelScript = null; script.remove(); resolve(null); };
      document.head.append(script);
    });
  }

  function ensureModelsSurface() {
    const main = document.querySelector('main');
    if (!main) return null;

    let section = document.getElementById('models');
    if (!section) {
      section = document.createElement('section');
      section.id = 'models';
      section.className = 'view';
      section.innerHTML = `
        <div class="topbar">
          <div>
            <h1>Models</h1>
            <p class="sub">The models on this computer, and which ones are loaded right now.</p>
          </div>
          <button id="modelRuntimeRefresh" class="btn-outline" type="button">Refresh</button>
        </div>
        <div id="modelRuntimeSummary" class="model-runtime-summary" aria-live="polite"></div>
        <section id="gpuPanel" class="ui-section gpu-panel" aria-labelledby="gpuHeading"><h2 id="gpuHeading">GPU now</h2><p class="ui-notice ui-notice--bad" hidden>Couldn’t load this. Open the page again to retry.</p></section>
        <div id="modelRouting" class="card" style="margin-top:12px"><div class="empty-state">Loading cloud model settings…</div></div>
        <div class="card model-download" style="margin-top:12px">
          <div class="section-head"><div><h2>Download a model</h2><p>From the Ollama library, stored on the Windows host. A 4B model is about 2.5 GB.</p></div></div>
          <form id="modelPullForm" class="model-pull-form">
            <input id="modelPullName" list="modelPullSuggestions" placeholder="Model name, for example gemma3:4b" aria-label="Model name" autocomplete="off" autocapitalize="off" spellcheck="false">
            <button class="btn-primary" type="submit">Download</button>
          </form>
          <datalist id="modelPullSuggestions">
            <option value="qwen3:4b-instruct">Fast general model, 2.5 GB</option>
            <option value="qwen3:4b-instruct-32k">The default: same model with a 32k context window</option>
            <option value="gemma3:4b">Google Gemma 3, reads images, 3.3 GB</option>
            <option value="llama3.2:3b">Meta Llama 3.2, 2.0 GB</option>
            <option value="qwen2.5-coder:7b">Code model, 4.7 GB</option>
          </datalist>
          <p id="modelPullError" class="model-pull-error" role="alert" hidden></p>
          <div id="modelPullList" class="model-pull-list" aria-live="polite"></div>
        </div>
        <div class="card" style="margin-top:12px">
          <div class="section-head">
            <div><h2>Installed models</h2><p>Loaded now shows what is in memory. Idle models unload on their own.</p></div>
          </div>
          <div id="modelRuntimeList" class="model-runtime-list"><div class="empty-state">Loading models…</div></div>
          <div id="modelRuntimeNote" class="model-runtime-note">A model doesn’t need to be loaded to be used: Ollama loads it when asked.</div>
        </div>`;
      main.appendChild(section);
      section.querySelector('#modelRuntimeRefresh')?.addEventListener('click', refreshModelsSurface);
      section.querySelector('#modelPullForm')?.addEventListener('submit', (event) => {
        event.preventDefault();
        const input = section.querySelector('#modelPullName');
        startModelPull(input.value).then((ok) => { if (ok) input.value = ''; });
      });
      section.querySelector('#modelPullList')?.addEventListener('click', (event) => {
        const cancel = event.target.closest('[data-pull-cancel]');
        if (cancel) modelPost('/api/models/pull/cancel', { name: cancel.dataset.pullCancel }).finally(pollModelPulls);
      });
      section.querySelector('#modelRuntimeList')?.addEventListener('click', onModelRemoveClick);
      // "GPU now" (gpu-panel.js) is fetched when this page first shows. If it can't be, it says so; the next visit retries.
      const gpuHost = section.querySelector('#gpuPanel');
      const showGpu = () => section.classList.contains('active') && loadGpuPanel().then((gpu) => {
        if (gpu) gpu.mount(gpuHost); else gpuHost.lastElementChild.hidden = false;
      });
      new MutationObserver(showGpu).observe(section, { attributes: true, attributeFilter: ['class'] });
      showGpu();
      pollModelPulls();
    }

    if (!document.querySelector('.navbtn[data-view="models"]')) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'navbtn';
      button.dataset.view = 'models';
      button.textContent = 'Models';
      button.addEventListener('click', () => {
        // Through the router like every other page, so the address, the tab title, Back and focus follow.
        if (window.LocalAIRouter) window.LocalAIRouter.go('#models'); else activateView('models');
        if (lastTruthSnapshot?.models) renderModelsSurface(lastTruthSnapshot.models);
        else refreshModelsSurface();
      });
      const statusButton = document.querySelector('.navbtn[data-view="status"]');
      if (statusButton?.parentElement) statusButton.parentElement.insertBefore(button, statusButton);
      else document.querySelector('nav')?.appendChild(button);
    }

    return section;
  }

  function service(snapshot, name) {
    return (Array.isArray(snapshot?.services) ? snapshot.services : [])
      .find((item) => item?.name === name) || null;
  }

  function healthy(snapshot, name) {
    return service(snapshot, name)?.state === 'HEALTHY';
  }

  function setTruthAvailability(control, available, reason) {
    if (!control) return;
    if (!available) {
      control.disabled = true;
      control.classList.add('truth-disabled');
      control.dataset.truthDisabled = 'true';
      control.setAttribute('aria-disabled', 'true');
      if (reason) control.title = reason;
      return;
    }

    if (control.dataset.truthDisabled === 'true') {
      control.disabled = false;
      control.classList.remove('truth-disabled');
      delete control.dataset.truthDisabled;
      control.removeAttribute('aria-disabled');
      if (control.title?.startsWith('Unavailable:')) control.removeAttribute('title');
    }
  }

  function gateMode(name, available, reason) {
    document.querySelectorAll(`.quick[data-quick="${name}"], .mode[data-mode="${name}"]`)
      .forEach((control) => setTruthAvailability(control, available, `Unavailable: ${reason}`));
  }

  function applyCapabilityGates(snapshot) {
    const intelligenceReady = healthy(snapshot, 'ollama');
    const researchReady = intelligenceReady && healthy(snapshot, 'search');
    const createReady = healthy(snapshot, 'comfy') && snapshot?.images?.available === true;
    const automateReady = healthy(snapshot, 'n8n');

    // The reason is what the owner reads when a send fails (Home shows it under the composer): the service by its Health name, and where to look.
    gateMode('ask', intelligenceReady, 'Chat needs Intelligence running. See Assistant status');
    gateMode('research', researchReady, !intelligenceReady
      ? 'Research needs Intelligence running. See Assistant status'
      : 'Research needs Web research running. See Assistant status');
    gateMode('create', createReady, healthy(snapshot, 'comfy')
      ? 'Images need a picture model installed. See Models'
      : 'Images need Image generation running. See Assistant status');
    gateMode('automate', automateReady, 'Automations need the Automation engine running. See Assistant status');
    gateMode('engineering', intelligenceReady, 'Changes need Intelligence running. See Assistant status');

    const webSearch = document.getElementById('webSearch');
    if (webSearch) setTruthAvailability(webSearch, healthy(snapshot, 'search'), 'Unavailable: Web research is not running. See Assistant status');
  }

  function attentionItems(snapshot) {
    const items = [];
    const services = Array.isArray(snapshot?.services) ? snapshot.services : [];

    services
      .filter((item) => item?.required !== false && item?.state !== 'HEALTHY')
      .forEach((item) => {
        items.push({
          severity: item.state === 'DOWN' ? 'critical' : 'warning',
          title: `${item.label || item.name || 'Core service'} is ${String(item.state || 'unavailable').toLowerCase()}`,
          detail: item.impact || 'Part of Local AI is affected.',
          action: 'Open Assistant status',
          view: 'status',
          service: true   // Home's Get started step 1 covers these (home.js paintNeeds)
        });
      });

    // Watchdog findings (app/watchdog.js): disks, the Mac, the Workshop display and printer.
    (Array.isArray(snapshot?.watch) ? snapshot.watch : []).forEach((item) => {
      items.push({
        severity: item.severity === 'high' ? 'critical' : 'warning',
        title: item.title,
        detail: item.detail,
        action: 'Open Assistant status',
        view: 'status'
      });
    });

    const models = snapshot?.models;
    if (healthy(snapshot, 'ollama') && models?.available === false) {
      items.push({
        severity: 'warning',
        title: 'Model list could not be verified',
        detail: models.runtimeError || 'Ollama is reachable, but the list of installed models is not.',
        action: 'Open Models',
        view: 'models'
      });
    } else if (healthy(snapshot, 'ollama') && models?.available === true && models.default && models.defaultInstalled === false) {
      items.push({
        severity: 'critical',
        title: 'Configured default model is not installed',
        detail: `${models.default} is set as the default but is not installed in Ollama.`,
        action: 'Open Models',
        view: 'models'
      });
    }

    if (healthy(snapshot, 'ollama') && models?.available === true && models.runtimeAvailable === false) {
      items.push({
        severity: 'info',
        title: 'Active model residency is unavailable',
        detail: models.runtimeError || 'Installed models are known, but which ones are loaded could not be read.',
        action: 'Open Models',
        view: 'models'
      });
    }

    if (healthy(snapshot, 'comfy') && snapshot?.images?.available !== true) {
      items.push({
        severity: 'warning',
        title: 'No supported image model discovered',
        detail: 'Create is gated until a compatible local checkpoint is available.',
        action: 'Open Images',
        view: 'create'
      });
    }

    if (snapshot?.powershell?.configured === false) {
      items.push({
        severity: 'info',
        title: 'Host deployment bridge is not configured',
        detail: 'Engineering can plan changes, but host-level apply operations are unavailable.',
        action: 'Open PowerShell',
        view: 'powershell'
      });
    }

    if (Number(snapshot?.engineering?.awaitingApproval || 0) > 0) {
      const count = Number(snapshot.engineering.awaitingApproval);
      items.push({
        severity: 'info',
        title: `${count} engineering ${count === 1 ? 'run is' : 'runs are'} awaiting approval`,
        detail: 'Review the staged change before deployment.',
        action: 'Open approvals',
        view: 'approvals'
      });
    }

    if (Number(snapshot?.changes?.pending || 0) > 0) {
      const count = Number(snapshot.changes.pending);
      items.push({
        severity: 'info',
        title: `${count} change ${count === 1 ? 'request is' : 'requests are'} unfinished`,
        detail: 'Planned, failed or staged changes are waiting to be finished or discarded.',
        action: 'Open In progress',
        view: 'inProgress'
      });
    }

    if (Number(snapshot?.issues?.open || 0) > 0) {
      const count = Number(snapshot.issues.open);
      items.push({
        severity: 'warning',
        title: `${count} autonomous ${count === 1 ? 'issue is' : 'issues are'} open`,
        detail: 'Quality scans have unresolved findings.',
        action: 'Open Signals',
        view: 'signals'
      });
    }

    const rank = { critical: 0, warning: 1, info: 2 };
    return items.sort((a, b) => rank[a.severity] - rank[b.severity]);
  }

  function renderAttention(snapshot, loadError = null) {
    const surface = ensureAttentionSurface();
    const list = document.getElementById('truthAttentionList');
    const summary = document.getElementById('truthAttentionSummary');
    const count = document.getElementById('truthAttentionCount');
    if (!surface || !list || !summary || !count) return;

    list.replaceChildren();

    if (loadError) {
      const since = truthFailedAt ? ` since ${truthFailedAt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : '';
      window.LocalAIHome?.setAttention([{ severity: 'critical', title: 'Status unavailable', detail: `Local AI could not check what is working${since}. It keeps trying.`, action: 'Open Assistant status', view: 'status' }]);
      surface.hidden = false;
      surface.dataset.state = 'attention';
      summary.textContent = 'Local AI could not check what is working right now. Everything else still works.';
      count.hidden = true;   // a pill is a count (E5); the summary says the check failed
      const row = document.createElement('div');
      row.className = 'truth-attention-item';
      row.dataset.severity = 'critical';
      row.innerHTML = '<span class="truth-attention-marker" aria-hidden="true"></span><div class="truth-attention-copy"><strong>Status unavailable</strong><span>Local AI could not check what is working right now. Open Assistant status for details.</span></div>';
      const action = document.createElement('button');
      action.type = 'button';
      action.className = 'btn-outline truth-attention-action';
      action.textContent = 'Open Assistant status';
      action.addEventListener('click', () => navigate('status'));
      row.appendChild(action);
      list.appendChild(row);
      return;
    }

    const items = attentionItems(snapshot);
    window.LocalAIHome?.setAttention(items);   // Home's Needs you lists the critical ones
    // Nothing to do: hide the card. The Healthy pill in the page header already says all is well.
    surface.hidden = !items.length;
    if (!items.length) {
      surface.dataset.state = 'clear';
      summary.textContent = 'Nothing needs you. Everything reports ready.';
      count.hidden = true;
      return;
    }

    surface.dataset.state = 'attention';
    const critical = items.filter((item) => item.severity === 'critical').length;
    const warnings = items.filter((item) => item.severity === 'warning').length;
    summary.textContent = critical
      ? `${critical} critical ${critical === 1 ? 'item requires' : 'items require'} attention.`
      : `${warnings || items.length} ${warnings === 1 ? 'item needs' : 'items need'} review.`;
    count.hidden = false; count.textContent = String(items.length);

    items.slice(0, 6).forEach((item) => {
      const row = document.createElement('div');
      row.className = 'truth-attention-item';
      row.dataset.severity = item.severity;

      const marker = document.createElement('span');
      marker.className = 'truth-attention-marker';
      marker.setAttribute('aria-hidden', 'true');

      const copy = document.createElement('div');
      copy.className = 'truth-attention-copy';
      const title = document.createElement('strong');
      title.textContent = item.title;
      const detail = document.createElement('span');
      detail.textContent = item.detail;
      copy.append(title, detail);

      const action = document.createElement('button');
      action.type = 'button';
      action.className = 'btn-outline truth-attention-action';
      action.textContent = item.action;
      action.addEventListener('click', () => navigate(item.view));

      row.append(marker, copy, action);
      list.appendChild(row);
    });
  }

  function renderModelsSurface(models) {
    ensureModelsSurface();
    const summary = document.getElementById('modelRuntimeSummary');
    const list = document.getElementById('modelRuntimeList');
    const note = document.getElementById('modelRuntimeNote');
    if (!summary || !list || !note) return;

    const installed = Array.isArray(models?.installed) ? models.installed : [];
    const loaded = Array.isArray(models?.loaded) ? models.loaded : [];
    const configured = models?.default || '—';
    const runtimeLabel = models?.runtimeAvailable === false ? 'Unavailable' : 'Live';
    // A list that couldn't be read has no count: "0" would say nothing is installed.
    const count = (n) => (models?.available === false ? 'Unknown' : Number(n));
    // The loaded list is its own read. When it failed the server sends null: "Unknown", never 0 or "not loaded".
    const loadedKnown = models?.runtimeAvailable !== false && models?.loaded !== null && models?.loadedCount !== null;

    summary.innerHTML = `
      <div class="model-runtime-metric"><strong title="${esc(configured)}">${esc(configured)}</strong><span>Configured default</span></div>
      <div class="model-runtime-metric"><strong>${count(models?.installedCount ?? installed.length)}</strong><span>Installed</span></div>
      <div class="model-runtime-metric"><strong>${loadedKnown ? count(models?.loadedCount ?? loaded.length) : 'Unknown'}</strong><span>Loaded now</span></div>
      <div class="model-runtime-metric" data-diagnostic><strong>${runtimeLabel}</strong><span>Loaded list</span></div>`;

    if (models?.available === false) {
      list.innerHTML = `<div class="model-runtime-note model-runtime-error"><strong>Model list unavailable</strong><div style="margin-top:4px">${esc(models.runtimeError || 'Could not read the list of models from Ollama.')}</div></div>`;
      note.textContent = 'Local AI will not guess which models are installed until it can read the list.';
      return;
    }

    if (!installed.length) {
      list.innerHTML = '<div class="empty-state">No models installed yet. Download one above; start with the default, qwen3:4b-instruct-32k.</div>';
    } else {
      list.replaceChildren();
      installed.forEach((item) => {
        const runtime = item.runtime || loaded.find((candidate) => candidate.name === item.name) || null;
        const card = document.createElement('article');
        const isLoaded = loadedKnown && item.loaded != null ? item.loaded === true : null;
        card.className = `model-runtime-card${isLoaded ? ' is-loaded' : ''}`;

        const head = document.createElement('div');
        head.className = 'model-runtime-head';
        const title = document.createElement('div');
        title.className = 'model-runtime-name';
        title.textContent = item.name || 'Unnamed model';
        const badge = document.createElement('span');
        badge.className = 'statuschip';
        badge.textContent = isLoaded ? 'Loaded' : isLoaded === false ? 'Installed' : 'Installed, loaded state unknown';
        head.append(title, badge);

        const meta = document.createElement('div');
        meta.className = 'model-runtime-meta';
        const detail = item.details || {};
        // Quantization, file format and the memory rows are diagnostic (Settings › Show diagnostic details).
        [detail.family, detail.parameterSize, detail.quantizationLevel, detail.format]
          .forEach((value, i) => {
            if (!value) return;
            const chip = document.createElement('span');
            chip.className = 'badge';
            chip.textContent = value;
            if (i > 1) chip.dataset.diagnostic = '';
            meta.appendChild(chip);
          });

        const details = document.createElement('div');
        details.className = 'model-runtime-details';
        const rows = [
          ['Model size', formatBytes(item.sizeBytes)],
          ['VRAM resident', runtime ? formatBytes(runtime.sizeVramBytes) : isLoaded === null ? 'Unknown' : 'Not loaded'],
          ['Context', runtime?.contextLength ? runtime.contextLength.toLocaleString() : '—']
        ];
        rows.forEach(([label, value]) => {
          const cell = document.createElement('div');
          cell.className = 'model-runtime-detail';
          if (label !== 'Model size') cell.dataset.diagnostic = '';
          const key = document.createElement('span');
          key.textContent = label;
          const val = document.createElement('b');
          val.textContent = value;
          cell.append(key, val);
          details.appendChild(cell);
        });

        card.append(head, meta, details);
        // Remove, with an inline confirmation. The model Local AI uses by default can't be removed.
        const actions = document.createElement('div');
        actions.className = 'model-runtime-actions';
        if ((models?.protectedModels || [models?.default]).includes(item.name)) {
          actions.innerHTML = `<span class="meta">${item.name === models?.default ? 'Used by Local AI by default' : 'Used by Local AI (GridCraft)'}</span>`;
        } else {
          actions.innerHTML = `<button type="button" class="btn-outline" data-model-remove="${esc(item.name)}">Remove</button>`;
        }
        card.appendChild(actions);
        list.appendChild(card);
      });
    }

    if (models?.default && models.defaultInstalled === false) {
      note.classList.add('model-runtime-error');
      note.textContent = `Configured default ${models.default} is not installed. Requests that use the default can fail until it is installed or another default is chosen.`;
    } else if (models?.runtimeAvailable === false) {
      note.classList.add('model-runtime-error');
      note.textContent = `The installed models are known, but which ones are loaded is not: ${models.runtimeError || 'Ollama /api/ps unavailable.'}`;
    } else {
      // What is loaded now, and when it unloads, is said once: in "GPU now" above.
      note.classList.remove('model-runtime-error');
      note.textContent = 'Loaded means in memory right now. Installed models stay available when they are not loaded: Ollama loads a model when asked and may unload it after idle time.';
    }
  }

  async function refreshModelsSurface() {
    const refresh = document.getElementById('modelRuntimeRefresh');
    // Busy, not disabled: a disabled button drops keyboard focus.
    if (refresh) {
      refresh.setAttribute('aria-busy', 'true');
      refresh.textContent = 'Refreshing…';
    }
    // One press reads both the model list and the GPU.
    window.LocalAIGpu?.refresh();
    try {
      const response = await fetch('/api/models', { cache: 'no-store', headers: { Accept: 'application/json' } });
      const models = await response.json();
      if (!response.ok && models.available !== false) throw new Error(models.error || `HTTP ${response.status}`);
      renderModelsSurface(models);
      if (lastTruthSnapshot) {
        lastTruthSnapshot = { ...lastTruthSnapshot, models };
        renderAttention(lastTruthSnapshot);
      }
    } catch (error) {
      renderModelsSurface({
        available: false,
        default: lastTruthSnapshot?.models?.default || '—',
        // Nothing was read: null, not an empty list and a zero.
        installed: null,
        loaded: null,
        installedCount: null,
        loadedCount: null,
        runtimeAvailable: false,
        runtimeError: String(error.message || error)
      });
    } finally {
      if (refresh) {
        refresh.removeAttribute('aria-busy');
        refresh.textContent = 'Refresh';
      }
    }
  }

  // ---- Model downloads and removal -------------------------------------------------------------------
  let pullTimer = null;
  let lastPulls = [];
  async function modelPost(url, body) {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    return data;
  }
  function showPullError(message) {
    const el = document.getElementById('modelPullError');
    if (!el) return;
    el.textContent = message || '';
    el.hidden = !message;
  }
  async function startModelPull(name) {
    showPullError('');
    try {
      await modelPost('/api/models/pull', { name: String(name || '').trim() });
      pollModelPulls();
      return true;
    } catch (error) {
      showPullError(error.message);
      return false;
    }
  }
  function pullPercent(p) { return p.total ? Math.min(100, Math.round((p.completed / p.total) * 100)) : 0; }
  function renderModelPulls(items) {
    const list = document.getElementById('modelPullList');
    if (!list) return;
    const visible = items.filter((p) => p.state === 'running' || Date.now() - new Date(p.finishedAt || 0).getTime() < 10 * 60 * 1000);
    list.innerHTML = visible.map((p) => {
      const pct = pullPercent(p);
      const label = p.state === 'running'
        ? (p.total ? `${pct}% · ${formatBytes(p.completed)} of ${formatBytes(p.total)}` : esc(p.status || 'Starting'))
        : p.state === 'done' ? 'Downloaded' : p.state === 'cancelled' ? 'Cancelled' : `Failed: ${esc(p.error || 'unknown error')}`;
      return `<div class="model-pull is-${esc(p.state)}">
        <div class="model-pull-head"><strong>${esc(p.name)}</strong><span>${label}</span>${p.state === 'running' ? `<button type="button" class="btn-outline" data-pull-cancel="${esc(p.name)}">Cancel</button>` : ''}</div>
        <div class="model-pull-bar" role="progressbar" aria-label="${esc(p.name)} download" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${p.state === 'done' ? 100 : pct}"><i style="width:${p.state === 'done' ? 100 : pct}%"></i></div>
        ${p.state === 'running' && p.total ? `<small>${esc(p.status || '')}</small>` : ''}
      </div>`;
    }).join('');
  }
  async function pollModelPulls() {
    clearTimeout(pullTimer);
    let items = [];
    try { items = (await (await fetch('/api/models/pulls', { cache: 'no-store' })).json()).items || []; } catch {}
    const finishedNow = items.some((p) => p.state === 'done' && !lastPulls.some((q) => q.name === p.name && q.state === 'done'));
    lastPulls = items;
    renderModelPulls(items);
    window.dispatchEvent(new CustomEvent('localai:model-pulls', { detail: { items } }));
    if (finishedNow) refreshModelsSurface();
    if (items.some((p) => p.state === 'running')) pullTimer = setTimeout(pollModelPulls, 1500);
  }
  async function onModelRemoveClick(event) {
    const button = event.target.closest('[data-model-remove],[data-model-remove-confirm],[data-model-remove-cancel]');
    if (!button) return;
    const actions = button.closest('.model-runtime-actions');
    if (button.dataset.modelRemove) {
      const name = button.dataset.modelRemove;
      actions.innerHTML = `<span>Remove ${esc(name)} from the Windows host? You can download it again later.</span>
        <button type="button" class="btn-danger" data-model-remove-confirm="${esc(name)}">Remove</button>
        <button type="button" class="btn-outline" data-model-remove-cancel="${esc(name)}">Keep</button>`;
      actions.querySelector('[data-model-remove-cancel]')?.focus();
    } else if (button.dataset.modelRemoveCancel) {
      actions.innerHTML = `<button type="button" class="btn-outline" data-model-remove="${esc(button.dataset.modelRemoveCancel)}">Remove</button>`;
    } else {
      const name = button.dataset.modelRemoveConfirm;
      button.disabled = true;
      button.textContent = 'Removing…';
      try {
        await modelPost('/api/models/delete', { name });
        refreshModelsSurface();
      } catch (error) {
        actions.innerHTML = `<span class="model-pull-error">${esc(error.message)}</span><button type="button" class="btn-outline" data-model-remove="${esc(name)}">Remove</button>`;
      }
    }
  }
  window.LocalAIModels = { startPull: startModelPull, gpu: loadGpuPanel };

  // One failed check is often a blip (a restart on the way, a dropped request): look again shortly before saying so.
  let truthFailures = 0;
  let truthRetry = null;
  let truthFailedAt = null;
  async function refreshTruthLayer() {
    clearTimeout(truthRetry);
    try {
      const response = await fetch('/api/capabilities', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store'
      });
      if (!response.ok) throw new Error(`Status check returned HTTP ${response.status}`);
      const snapshot = await response.json();
      lastTruthSnapshot = snapshot;
      applyCapabilityGates(snapshot);
      renderModelsSurface(snapshot.models || {});
      renderAttention(snapshot);
      truthFailures = 0;
      window.dispatchEvent(new CustomEvent('localai:truth-updated', { detail: snapshot }));
    } catch (error) {
      truthFailures += 1;
      if (truthFailures === 1) {
        truthFailedAt = new Date();
        truthRetry = setTimeout(refreshTruthLayer, TRUTH_RETRY_MS);
        return;
      }
      document.querySelectorAll('[data-truth-disabled="true"]').forEach((control) => {
        setTruthAvailability(control, true, '');
      });
      renderAttention(null, error);
    }
  }

  function installTruthLayer() {
    ensureAttentionSurface();
    ensureModelsSurface();
    refreshTruthLayer();

    if (truthRefreshTimer) window.clearInterval(truthRefreshTimer);
    truthRefreshTimer = window.setInterval(() => {
      if (!document.hidden) refreshTruthLayer();
    }, TRUTH_REFRESH_MS);

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) refreshTruthLayer();
    }, { passive: true });
  }

  function init() {
    installMobileHeader();
    improveViewportBehavior();
    mirrorHealthState();
    installTruthLayer();

    const observer = new MutationObserver(mirrorHealthState);
    const state = document.getElementById('homeState');
    if (state) observer.observe(state, { childList: true, characterData: true, subtree: true });

    window.addEventListener('resize', mirrorHealthState, { passive: true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();

// ==== ux-architecture-v2.js ====
(()=>{'use strict';
// Domains, sections, labels and descriptions come from view-registry.js.
const REG=window.LocalAIViews;
const DOMAINS=REG.DOMAINS.map(d=>({...d,groups:REG.sections(d.id)}));
const q=(s,r=document)=>r.querySelector(s),qa=(s,r=document)=>[...r.querySelectorAll(s)];
let allButtons=new Map();
// Home's Needs-you count for the bell. Heard from the start: the bell is built on load, and on a slow load Home's count
// came first and the bell said "checking" for good (25 Nov). The last count is painted when the bell is built.
// Not read yet: checking, no badge; a failed read: "?". Never "nothing waiting" (A28). detail: {n} or {state}.
const BELL={checking:'Needs you, checking',unavailable:"Needs you, couldn't check"};let bellLast;
const paintBell=d=>{const bell=q('#uxInboxBtn');if(!bell||!d)return;const s=BELL[d.state]?d.state:'ok',n=Math.max(0,Number(d.n)||0);bell.dataset.state=s;bell.dataset.empty=String(s==='checking'||(s==='ok'&&n===0));q('#uxInboxCount').textContent=s==='ok'?String(n):s==='unavailable'?'?':'';bell.setAttribute('aria-label',s!=='ok'?BELL[s]:n?`Needs you, ${n} waiting`:'Needs you, nothing waiting')};
window.addEventListener('localai:needs-count',e=>paintBell(bellLast=e.detail));
// Sprite icons (index.html) for the phone header and tab bar; decorative, every button also has a text label.
const icon=(name,cls)=>window.LocalAIKit?.icon(name,cls)||'';

function viewButton(view){return allButtons.get(view)||q('.navbtn[data-view="'+view+'"]')}
// A page with `lights` (a System tool, In progress, Shipped) is no menu entry of its own; its address still opens it and lights that item.
const listed=view=>!!viewButton(view)&&!REG.view(view)?.lights;
// A domain's groups with the pages a menu may list; a group left empty is dropped.
const listedGroups=d=>d.groups.map(g=>({label:g.label,views:g.views.filter(listed)})).filter(g=>g.views.length);
// A hidden page (chat, images, missions, runs) lights up the page that owns it.
function domainForView(view){const v=REG.view(view);let id=v?.domain;if(id==='hidden')id=v.owner||REG.view(REG.resolve(view))?.domain;return DOMAINS.find(d=>d.id===id)||DOMAINS[0]}
// Tabs share their parent's nav entry and breadcrumb.
function pageForView(view){return REG.page(view)?.id||view}
// The menu entry a view lights: its page, or for a hidden page (Missions, Chat, Images) the page that owns it.
function menuPage(view){return REG.view(view)?.domain==='hidden'?pageForView(REG.resolve(view)):pageForView(view)}
function labelForView(view){return REG.view(view)?.label||viewButton(view)?.textContent?.trim()||view}
function activeView(){return q('.view.active')?.id||q('.navbtn.active')?.dataset.view||'home'}
function activateSyntheticView(view){
 const target=q('#'+view);if(!target)return false;
 qa('.view').forEach(v=>v.classList.toggle('active',v===target));
 qa('.navbtn[data-view]').forEach(b=>b.classList.toggle('active',b.dataset.view===view));
 window.scrollTo({top:0,behavior:'instant'});
 requestAnimationFrame(()=>sync(view));
 return true;
}
function navigate(view){
 if(window.LocalAIRouter&&REG.view(view)?.domain!=='hidden'){window.LocalAIRouter.go('#'+view);requestAnimationFrame(()=>sync(view));return}
 if(typeof window.showView==='function'){window.showView(view);requestAnimationFrame(()=>sync(view));return}
 const b=viewButton(view);if(b){b.click();requestAnimationFrame(()=>sync(view));return}
 if(activateSyntheticView(view))return;
 const target=q('#'+view);if(target){qa('.view').forEach(v=>v.classList.toggle('active',v===target));requestAnimationFrame(()=>sync(view))}
}

// Desktop: the rail of areas; the page strip under the header lists the area's pages (navigation spec N5).
function buildDesktopNav(){
 const aside=q('.app>aside'),nav=q('.app>aside nav');if(!aside||!nav)return;
 const originals=qa('.navbtn[data-view]',nav);allButtons=new Map(originals.map(b=>[b.dataset.view,b]));
 const registry=document.createElement('div');registry.id='uxNavRegistry';registry.hidden=true;originals.forEach(b=>registry.appendChild(b));aside.appendChild(registry);
 const shell=document.createElement('div');shell.className='ux-nav-shell';
 const rail=document.createElement('div');rail.className='ux-primary-rail';rail.setAttribute('role','navigation');rail.setAttribute('aria-label','Primary');
 DOMAINS.forEach(d=>{
   const b=document.createElement('button');b.type='button';b.className='ux-primary-item';b.dataset.domain=d.id;b.title=d.label;b.innerHTML='<span class="ux-primary-symbol" aria-hidden="true">'+(icon(d.icon)||d.symbol)+'</span><span>'+d.label+'</span>';
   b.addEventListener('click',()=>navigate(d.defaultView));
   rail.appendChild(b);
 });
 shell.append(rail);nav.replaceWith(shell);
}
function buildContext(){
 const main=q('main');if(!main||q('#uxContextBar'))return;
 const bar=document.createElement('header');bar.id='uxContextBar';bar.className='ux-context-bar';
 bar.innerHTML='<div class="ux-context-left"><span class="ux-context-brand"><span class="brandmark ux-context-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="M5 12c2.6-5.6 11.4-5.6 14 0-2.6 5.6-11.4 5.6-14 0Z" stroke="#0b0d11" stroke-width="2"/><circle cx="12" cy="12" r="2.2" fill="#0b0d11"/></svg></span><span class="ux-context-brand-names"><strong>Local AI</strong></span></span><button class="ux-breadcrumb-home" type="button" data-ux-go="home">Local AI</button><span class="ux-context-sep">/</span><span class="ux-context-domain" id="uxContextDomain">Home</span><span class="ux-context-sep">/</span><span class="ux-context-view" id="uxContextView">Overview</span></div><div class="ux-context-actions"><button class="ux-context-action icon-btn" type="button" id="uxHeaderAction" hidden></button><button class="ux-context-inbox" type="button" id="uxInboxBtn" data-empty="true" data-state="checking" aria-label="Needs you, checking">'+icon('bell','ux-ico')+'<span>Needs you</span><b id="uxInboxCount"></b></button><button class="ux-context-search" type="button" id="uxCommandBtn" aria-label="Search pages and past work">'+icon('search','ux-ico')+'<span>Search pages and past work</span><kbd>⌘K</kbd></button></div>';
 main.prepend(bar);
 // "← Pi Hub" (the kit's back bar, Pi Hub A22 6.4) is the first thing in the page, with Pi Hub's address in the markup. This keeps it
 // in step with the tool registry, and a visitor who came from a Pi Hub page goes back to that page (the kit's backbar.js).
 const hub=q('#uxPiHubLink');if(hub&&window.LocalAIAskContext){const home=window.LocalAIAskContext.homeUrl(location.hostname);hub.href=window.ApplianceBackbar?window.ApplianceBackbar.target(home,document.referrer):home}
 // Assistant status's "Open in Pi Hub Health": the whole house's Health is Pi Hub's System › Health (D6, §5.6 `status` row).
 // In Pi Hub's shell it is a page there: the shell's own origin, the top window, no ↗ (A7 P2).
 const health=q('#statusHubHealth'),framed=window.LocalAIFramed?.active?.()&&window.LocalAIFramed.origin?.();
 if(health&&framed){health.href=`${framed}/system`;health.target='_top';health.removeAttribute('rel');health.textContent='Pi Hub Health';health.removeAttribute('aria-label')}
 else if(health&&window.LocalAIAskContext)health.href=window.LocalAIAskContext.homeUrl(location.hostname)+'system';
 q('[data-ux-go="home"]')?.addEventListener('click',()=>navigate('home'));
 q('#uxCommandBtn')?.addEventListener('click',()=>{if(window.LocalAICommand)return window.LocalAICommand.open();const cmd=q('#cmdk');if(cmd){cmd.classList.add('show');cmd.setAttribute('aria-hidden','false');q('#cmdkInput')?.focus()}});
 // The bell (navigation update, 2 Nov): one place on every page, its badge the number Home's Needs you shows (home.js
 // sends it from any page); it opens Home at Needs you. The Inbox is history, with no badge of its own.
 const bell=q('#uxInboxBtn');
 paintBell(bellLast);
 bell?.addEventListener('click',()=>{navigate('home');requestAnimationFrame(()=>requestAnimationFrame(()=>{const sec=q('#homeNeedsYou'),h=q('#homeNeedsTitle');if(!sec||sec.hidden||!h)return;h.setAttribute('tabindex','-1');h.scrollIntoView({block:'start',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});h.focus({preventScroll:true})}))});
}
// Agent World's ⋯ menu as an icon in the phone header (its heading is hidden behind the city). It sits beside Search and
// the bell, never in place of them; every other page keeps its action in the page (fixed header slots, navigation spec).
const headerActions=new Map();
function syncHeaderAction(view){const b=q('#uxHeaderAction');if(!b)return;const a=headerActions.get(REG.view(view||activeView())?.id||view||activeView());b.hidden=!a;q('#uxContextBar')?.classList.toggle('ux-context-has-action',!!a);if(!a){b.onclick=null;return}b.innerHTML=icon(a.icon,'ux-ico');b.setAttribute('aria-label',a.label);b.onclick=a.onClick}
window.LocalAIShell={setAction(view,action){headerActions.set(view,action);syncHeaderAction()},clearAction(view){headerActions.delete(view);syncHeaderAction()}};
function buildPageStrip(){
 const bar=q('#uxContextBar');if(!bar||q('#uxPageStrip'))return;
 const strip=document.createElement('nav');strip.id='uxPageStrip';strip.className='ux-page-strip';strip.setAttribute('aria-label','Pages in this section');
 bar.after(strip);
 if(window.ResizeObserver)new ResizeObserver(()=>{document.documentElement.style.setProperty('--shell-bar',bar.offsetHeight+'px')}).observe(bar);
 strip.addEventListener('scroll',()=>fadeStrip(strip),{passive:true});window.addEventListener('resize',()=>fadeStrip(strip),{passive:true});
 strip.addEventListener('click',e=>{const b=e.target.closest('[data-strip-view]');if(b)navigate(b.dataset.stripView)});
}
// One strip for the area, on phones and desktops (navigation spec N5): its pages, and a page's tabs in place of the
// page (Projects › Library, Work › Automations).
function renderPageStrip(d,page,view){
 const strip=q('#uxPageStrip');if(!strip)return;
 const all=listedGroups(d).flatMap(g=>g.views).flatMap(v=>{const t=REG.tabs(v);return t.length?t.map(x=>x.id):[v]});
 const views=all,current=REG.view(view)?.id;
 // A page that names `lights` (Files lights Tools, Shipped lights Changes) lights that item.
 const lit=REG.view(current)?.lights;
 if(lit)page=lit;
 else if(all.includes(current))page=current;
 const key=d.id+'|'+views.join(',');
 const label=v=>REG.view(v)?.tab||REG.view(v)?.short||labelForView(v);
 const buttons=ids=>ids.map(v=>'<button type="button" data-strip-view="'+v+'" title="'+REG.description(v).replace(/"/g,'&quot;')+'">'+label(v)+'</button>').join('');
 if(strip.dataset.key!==key){strip.dataset.key=key;strip.innerHTML=buttons(views)}
 // Every area has its strip, Home too; a hidden page (Missions, Chat) names itself in the top bar.
 strip.hidden=views.length<2||REG.view(view)?.domain==='hidden';
 qa('[data-strip-view]',strip).forEach(b=>{const on=b.dataset.stripView===page;b.classList.toggle('active',on);if(on)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current')});
 revealActive(strip);
 fadeStrip(strip);
}
// An overflowing strip scrolls so the open tab is fully in view and the first tab shown starts at the edge: a label is
// never cut mid-word on the left, and the fade on the right says there are more.
function revealActive(strip){
 if(strip.scrollWidth<=strip.clientWidth){strip.scrollLeft=0;return}
 const bs=qa('[data-strip-view]',strip),i=bs.findIndex(b=>b.classList.contains('active'));if(i<0)return;
 const cs=getComputedStyle(strip),pad=parseFloat(cs.paddingLeft)||0,room=strip.clientWidth-pad-(parseFloat(cs.paddingRight)||0),base=strip.getBoundingClientRect().left-strip.scrollLeft;
 const left=b=>b.getBoundingClientRect().left-base,right=b=>left(b)+b.getBoundingClientRect().width;
 let first=0;while(first<i&&right(bs[i])-left(bs[first])>room)first++;
 strip.scrollLeft=first?left(bs[first])-pad:0;
}
// A strip that overflows fades at the edge that has more tabs (CSS reads data-fade-start / data-fade-end).
function fadeStrip(strip){const max=strip.scrollWidth-strip.clientWidth,x=strip.scrollLeft;strip.dataset.fadeStart=String(x>2);strip.dataset.fadeEnd=String(max-x>2)}
function buildMobile(){
 if(q('#uxMobileNav'))return;
 const nav=document.createElement('div');nav.id='uxMobileNav';nav.className='ux-mobile-nav';nav.setAttribute('role','navigation');nav.setAttribute('aria-label','Primary navigation');
 DOMAINS.forEach(d=>{const b=document.createElement('button');b.type='button';b.dataset.domain=d.id;b.innerHTML='<b>'+icon(d.icon)+'</b><span>'+d.label+'</span>';b.addEventListener('click',()=>navigate(d.defaultView));nav.appendChild(b)});
 document.body.append(nav);
 if(window.ResizeObserver)new ResizeObserver(()=>{const h=nav.offsetHeight,s=document.documentElement.style;if(h)s.setProperty('--shell-nav',h+'px');else s.removeProperty('--shell-nav')}).observe(nav);
}
// Page-open counter (D5): each page change is reported once, after a short pause, never the same page twice in a row.
// Fire-and-forget: a failure is silent and never touches navigation. A tab reports as itself (its registry id).
let openTimer=0,openLast='';
function countOpen(view){
 if(openTimer||!REG.view(view))return;
 openTimer=setTimeout(()=>{
  openTimer=0;const id=REG.view(activeView())?.id;
  if(!id||id===openLast)return;openLast=id;
  try{fetch('/api/nav/open',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({view:id}),keepalive:true}).catch(()=>{})}catch{}
 },1200);
}
function sync(forced){
 const view=REG.view(forced||activeView())?.id||forced||activeView(),d=domainForView(view);document.body.dataset.domain=d.id;document.body.dataset.view=view;
 // A hidden page (Missions, Chat, Images) names itself in the top bar and lights the area that owns it.
 const hidden=REG.view(view)?.domain==='hidden',page=pageForView(view),viewLabel=labelForView(page),navPage=menuPage(view);renderPageStrip(d,navPage,view);q('#uxContextDomain').textContent=d.label;q('#uxContextView').textContent=viewLabel;{const single=listedGroups(d).flatMap(g=>g.views).filter(v=>viewButton(v)).length<2;q('#uxContextBar')?.classList.toggle('ux-context-same',!hidden&&(single||viewLabel===d.label))} // the bar names the area; a hidden page (Missions) names itself
 q('#uxContextBar')?.classList.toggle('ux-context-has-strip',!q('#uxPageStrip')?.hidden);syncHeaderAction(view);
 qa('.ux-primary-item').forEach(b=>{const on=b.dataset.domain===d.id;b.dataset.active=String(on);if(on)b.setAttribute('aria-current','true');else b.removeAttribute('aria-current')});
 qa('#uxMobileNav [data-domain]').forEach(b=>{const on=b.dataset.domain===d.id;b.dataset.active=String(on);if(on)b.setAttribute('aria-current','true');else b.removeAttribute('aria-current')});
 countOpen(view);
}
// Mid-switch no page is active for a moment; syncing then would take it for Home and hide the strip under the focus.
function observeViews(){const views=qa('.view');if(!views.length)return;const mo=new MutationObserver(()=>{if(q('.view.active'))sync()});views.forEach(v=>mo.observe(v,{attributes:true,attributeFilter:['class']}));
 document.addEventListener('click',e=>{const b=e.target.closest?.('.navbtn[data-view]');if(b)requestAnimationFrame(()=>sync(b.dataset.view))})}
// An error box shown for a field marks that field invalid and describes it with the box; hidden again, it lets go.
// The boxes are drawn by their own pages (home.js, Models, improve.js); this follows their `hidden` attribute.
const ERROR_FIELDS={homeComposerError:'commandInput',modelPullError:'modelPullName',improveIdeaError:'improveIdeaText',improveItemError:'improveItemSheet'};
function linkError(box){const field=document.getElementById(ERROR_FIELDS[box.id]);if(!field)return;const ids=(field.getAttribute('aria-describedby')||'').split(' ').filter(x=>x&&x!==box.id),on=!box.hidden;
 if(on)ids.push(box.id);if(ids.length)field.setAttribute('aria-describedby',ids.join(' '));else field.removeAttribute('aria-describedby');
 if(field.tagName!=='DIALOG'){if(on)field.setAttribute('aria-invalid','true');else field.removeAttribute('aria-invalid')}}
function linkErrors(){const sync=()=>Object.keys(ERROR_FIELDS).forEach(id=>{const b=document.getElementById(id);if(b)linkError(b)});sync();
 new MutationObserver(ms=>{for(const m of ms){if(m.type==='attributes'){if(ERROR_FIELDS[m.target.id])linkError(m.target)}else if(m.addedNodes.length){sync();return}}}).observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['hidden']})}
// The sticky header draws a 1px line once the page scrolls (body.ux-scrolled), unless page tabs under it draw their own.
function headerLine(){const strip=q('#uxPageStrip'),tabs=!!strip&&!strip.hidden&&strip.getBoundingClientRect().height>0;document.body.classList.toggle('ux-scrolled',window.scrollY>0&&!tabs)}
// iOS scrolls the page under a dialog even with overflow:hidden. While a modal dialog is open on a touch screen, the
// body is pinned (position:fixed at minus the scroll) and put back where it was on close; a page opened from the
// dialog starts at its top instead.
let pinned=null;
function scrollLock(){
 const open=matchMedia('(pointer:coarse)').matches&&!!document.querySelector('dialog[open]');
 if(open&&!pinned){const y=window.scrollY;pinned={y,view:activeView(),hash:location.hash};Object.assign(document.body.style,{position:'fixed',top:-y+'px',left:'0',right:'0',width:'100%'})}
 else if(!open&&pinned){const p=pinned;pinned=null;for(const k of ['position','top','left','right','width'])document.body.style.removeProperty(k);
  const back=()=>{if(!pinned)window.scrollTo({top:p.view===activeView()&&p.hash===location.hash?p.y:0,behavior:'instant'})};
  back();requestAnimationFrame(()=>requestAnimationFrame(back))} // again after a Back's own scroll restoration, which lands a frame later
}
function watchScroll(){
 let frame=0;window.addEventListener('scroll',()=>{if(!frame)frame=requestAnimationFrame(()=>{frame=0;headerLine()})},{passive:true});
 new MutationObserver(scrollLock).observe(document.body,{attributes:true,attributeFilter:['class']});
 new MutationObserver(scrollLock).observe(document.body,{subtree:true,attributes:true,attributeFilter:['open']});
 headerLine();
}
function init(){document.body.classList.add('ux-v3');linkErrors();buildDesktopNav();buildContext();buildPageStrip();buildMobile();observeViews();sync();watchScroll()}
if(document.readyState==='complete')init();else window.addEventListener('load',init,{once:true});
})();

// Loads a page's script when it first opens (Models › Cloud models, Memory's facts, Research findings); a failed one retries next time.
(function(){const p={},M={models:'/model-routing.js',memory:'/owner-facts.js',research:'/research-page.js'};const L=()=>{for(const id in M){const s=document.getElementById(id);if(p[id]||!s||!s.classList.contains('active'))continue;p[id]=1;const e=document.createElement('script');e.src=M[id];e.onerror=()=>{p[id]=0;const b=s.querySelector('[data-load-failed]');if(b)b.innerHTML='<p class="ui-notice ui-notice--bad" role="alert">Couldn\'t load this. Open the page again to retry.</p>'};document.head.append(e)}};new MutationObserver(L).observe(document.querySelector('main')||document.body,{attributes:true,subtree:true,attributeFilter:['class']});L()})();
// ==== agent-world-watch loader ====
// Loads /agent-world-watch.js on first use (⋯ › Watch mode or ?watch=1); a tap in Agent World preloads it.
(function(){let p;const L=()=>p||(p=new Promise((y,n)=>{const s=document.createElement('script');s.src='/agent-world-watch.js';s.onload=y;s.onerror=()=>{p=null;n()};document.head.append(s)})),W=o=>L().then(()=>window.LocalAIAgentWorldWatch.start(o)).catch(()=>{});
document.getElementById('agents')?.addEventListener('pointerdown',()=>L().catch(()=>{}),{passive:true});document.addEventListener('click',e=>{if(e.target.closest('[data-aw-menu="watch"]'))W()});
if(/[?&]watch=1\b/.test(location.search))setTimeout(()=>W({fullscreen:false}),800)})();

// ==== claude-board.js ====
(() => {
  'use strict';

  // Claude board: live progress of Claude Code sessions plus a ranked, votable board of the findings they report.
  const POLL_MS = 4000;
  const SEVERITIES = ['high', 'medium', 'low'];
  // Lifecycle: you decide (proposed -> approved / later / won't do); Claude moves approved work to in progress and done.
  const STATUS = {
    proposed: { label: 'Needs your decision', short: 'Proposed', step: 0 },
    approved: { label: 'Queued for Claude', short: 'Queued', step: 1 },
    in_progress: { label: 'Claude is working', short: 'Working', step: 2 },
    fixed: { label: 'Done', short: 'Done', step: 3 },
    deferred: { label: 'Later', short: 'Later', step: -1 },
    rejected: { label: "Won't do", short: "Won't do", step: -1 }
  };
  // [status to set, button label, style, past-tense toast]
  const ACTIONS = {
    proposed: [['approved', 'Approve', 'primary', 'Approved'], ['deferred', 'Later', '', 'Moved to later'], ['rejected', "Won't do", 'quiet', "Marked won't do"]],
    approved: [['proposed', 'Undo approval', '', 'Approval undone'], ['deferred', 'Later', 'quiet', 'Moved to later']],
    in_progress: [['approved', 'Pause', '', 'Paused; back in the queue']],
    fixed: [['proposed', 'Reopen', 'quiet', 'Reopened']],
    deferred: [['proposed', 'Reopen', '', 'Reopened'], ['approved', 'Approve', 'primary', 'Approved']],
    rejected: [['proposed', 'Reopen', 'quiet', 'Reopened']]
  };
  const TABS = [['decide', 'Needs your decision', (f) => f.status === 'proposed'], ['queued', 'Queued for Claude', (f) => f.status === 'approved'],
    ['working', 'Claude is working', (f) => f.status === 'in_progress'], ['done', 'Done', (f) => f.status === 'fixed'],
    ['aside', 'Set aside', (f) => f.status === 'deferred' || f.status === 'rejected'], ['all', 'All', () => true]];
  const catLabel = (c) => ({ ux: 'UX', api: 'API', ci: 'CI' })[c] || c;
  const esc=LocalAIKit.esc;
  const view = { data: null, session: '', statusFilter: '', noteId: '', toastTimer: 0, category: '', severity: '', timer: 0, busy: false, openIds: new Set() };
  const $ = (id) => document.getElementById(id);

  function ago(iso) {
    const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
    if (!Number.isFinite(s)) return '';
    if (s < 60) return `${Math.round(s)}s ago`;
    if (s < 3600) return `${Math.round(s / 60)}m ago`;
    if (s < 86400) return `${Math.round(s / 3600)}h ago`;
    return `${Math.round(s / 86400)}d ago`;
  }

  async function api(url, body) {
    const r = await fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { cache: 'no-store' });
    let j = {};
    try { j = await r.json(); } catch {}
    if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { signIn: r.status === 401 && j.signIn === true });
    return j;
  }

  async function load() {
    if (view.busy) return;
    view.busy = true;
    try {
      view.data = await api(`/api/claude/board${view.session ? `?session=${encodeURIComponent(view.session)}` : ''}`);
      $('claudeLive').className = 'claude-live on';
      $('claudeLive').textContent = 'live';
      render();
    } catch (e) {
      // Refused for sign-in, not offline; the pairing card is on this page.
      const S = e.signIn && window.LocalAISignIn;
      $('claudeLive').className = S ? 'claude-live' : 'claude-live off';
      $('claudeLive').textContent = S ? 'not read' : 'offline';
      if (S) $('claudeTimeline').innerHTML = S.state(false);
      $('claudeFindings').innerHTML = `<div class="empty-state">${S ? S.words('see') : `Claude board unavailable: ${esc(e.message)}`}</div>`;
    } finally { view.busy = false; }
  }

  function render() {
    const d = view.data;
    renderSessions(d.sessions);
    renderLive(d.live || []);
    renderProgress(d.summary, d.statuses);
    renderTimeline(d.events);
    renderMatrix(d.summary.byCategory);
    // Don't redraw the list under someone typing a note; the next refresh after they finish catches up.
    if (!(view.noteId && document.activeElement?.closest?.('[data-claude-note-form]'))) renderFindings(d.findings);
  }

  function renderSessions(sessions = []) {
    const sel = $('claudeSession');
    const shown = sessions.filter((s, i) => i < 50 || s.id === view.session);
    const opts = ['<option value="">All sessions</option>', ...shown.map((s) => `<option value="${esc(s.id)}"${s.id === view.session ? ' selected' : ''}>${esc(s.title)} · ${esc(ago(s.updatedAt))}</option>`)];
    const html = opts.join('');
    if (sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; }
  }

  // "Live now": one chip per session the progress feed says is active. Tapping filters the page to it; tapping again clears.
  // Chips are keyed by session id and updated in place, so a poll never replaces the element under a tap or keyboard focus.
  function renderLive(live) {
    const box = $('claudeLiveNow');
    box.hidden = !live.length;
    const ids = live.map((l) => l.id).join('\n');
    if (box.dataset.ids !== ids) {
      box.dataset.ids = ids;
      box.innerHTML = live.map((l) => `<button type="button" class="claude-livechip" data-claude-live="${esc(l.id)}"><i class="dot" aria-hidden="true"></i><span class="claude-livechip-body"><b class="claude-livechip-title"></b><span class="claude-livechip-step"><span class="claude-livechip-state"></span><span class="claude-livechip-text"></span><span class="claude-livechip-ago"></span></span></span></button>`).join('');
    }
    const chips = box.children;
    live.forEach((l, i) => {
      const chip = chips[i], working = l.state === 'working', state = working ? 'working' : 'waiting', when = ago(l.at);
      chip.setAttribute('aria-pressed', String(l.id === view.session));
      chip.setAttribute('aria-label', `${l.title}, ${state}, ${l.lastEvent}, ${when}`);
      chip.querySelector('.dot').className = `dot ${state}`;
      const set = (sel, text) => { const el = chip.querySelector(sel); if (el.textContent !== text) el.textContent = text; };
      set('.claude-livechip-title', l.title);
      set('.claude-livechip-state', working ? 'Working' : 'Waiting');
      set('.claude-livechip-text', l.lastEvent);
      set('.claude-livechip-ago', when);
    });
  }

  function renderProgress(summary, statuses) {
    const total = summary.total || 0;
    const order = ['fixed', 'in_progress', 'approved', 'proposed', 'deferred', 'rejected'];
    const bar = total ? order.map((k) => {
      const n = summary.byStatus[k] || 0;
      return n ? `<span class="seg st-${k}" style="flex:${n}" title="${esc(STATUS[k].label)}: ${n}"></span>` : '';
    }).join('') : '<span class="seg empty-seg" style="flex:1"></span>';
    const fixed = summary.byStatus.fixed || 0;
    $('claudeProgress').innerHTML = `
      <div class="claude-progress-head"><strong>${fixed} of ${total} findings done</strong><span>${summary.byStatus.proposed || 0} need your decision · ${(summary.byStatus.approved || 0) + (summary.byStatus.in_progress || 0)} with Claude</span></div>
      <div class="claude-bar">${bar}</div>
      <div class="claude-legend">${order.map((k) => `<span><i class="dot st-${k}"></i>${esc(STATUS[k].short)} ${summary.byStatus[k] || 0}</span>`).join('')}</div>`;
  }

  function renderTimeline(events) {
    const box = $('claudeTimeline');
    if (!events.length) { box.innerHTML = '<div class="empty-state">No Claude activity reported yet.</div>'; return; }
    box.innerHTML = events.slice(0, 80).map((e) => `
      <div class="claude-event ev-${esc(e.status)} kind-${esc(e.kind)}">
        <i class="dot"></i>
        <div class="claude-event-body">
          <div class="claude-event-title">${e.phase ? `<span class="claude-phase">${esc(e.phase)}</span>` : ''}${esc(e.title)}</div>
          ${e.detail ? `<div class="claude-event-detail">${esc(e.detail)}</div>` : ''}
        </div>
        <span class="claude-event-time" title="${esc(e.at)}">${esc(e.tool || '')} ${esc(ago(e.at))}</span>
      </div>`).join('');
  }

  function renderMatrix(byCategory) {
    const cats = Object.entries(byCategory).sort((a, b) => b[1].open - a[1].open || b[1].total - a[1].total);
    const max = Math.max(1, ...cats.flatMap(([, c]) => SEVERITIES.map((s) => c[s])));
    if (!cats.length) { $('claudeMatrix').innerHTML = '<div class="empty-state">No findings yet.</div>'; return; }
    $('claudeMatrix').innerHTML = `<table class="claude-matrix"><thead><tr><th>Category</th>${SEVERITIES.map((s) => `<th>${s}</th>`).join('')}<th>Open</th></tr></thead><tbody>${cats.map(([cat, c]) => `
      <tr class="${view.category === cat ? 'selected' : ''}">
        <th><button type="button" data-claude-cat="${esc(cat)}">${esc(catLabel(cat))}</button></th>
        ${SEVERITIES.map((s) => `<td><button type="button" class="heat sev-${s}${view.category === cat && view.severity === s ? ' selected' : ''}" style="--heat:${c[s] / max}" data-claude-cat="${esc(cat)}" data-claude-sev="${s}" aria-label="${esc(catLabel(cat))}, ${s}: ${c[s] || 'none'}" ${c[s] ? '' : 'disabled'}>${c[s] || ''}</button></td>`).join('')}
        <td class="open-count">${c.open}</td>
      </tr>`).join('')}</tbody></table>`;
  }

  function visible(findings) {
    const tab = TABS.find(([k]) => k === view.statusFilter) || TABS[0];
    return findings.filter((f) => tab[2](f)
      && (!view.category || f.category === view.category) && (!view.severity || f.severity === view.severity));
  }

  function lifecycle(status) {
    const step = STATUS[status]?.step ?? 0;
    if (step < 0) return `<span class="claude-life aside" aria-hidden="true"><i></i><i></i><i></i><i></i></span>`;
    return `<span class="claude-life" aria-hidden="true">${[0, 1, 2, 3].map((i) => `<i class="${i < step ? 'past' : i === step ? 'now' : ''}"></i>`).join('')}</span>`;
  }

  function renderFindings(findings) {
    if (!view.statusFilter) view.statusFilter = findings.some((f) => f.status === 'proposed') ? 'decide' : 'queued';
    const liveWorking = (view.data?.live || []).filter((l) => l.state === 'working').length;
    $('claudeFilters').innerHTML = TABS.map(([k, label, test]) => {
      const n = findings.filter(test).length;
      const text = k === 'working' && liveWorking ? `${label} · ${liveWorking} live` : label;
      return `<button type="button" class="chip tab${view.statusFilter === k ? ' active' : ''}" data-claude-status="${k}" aria-pressed="${view.statusFilter === k}">${esc(text)} <b>${n}</b></button>`;
    }).join('') + (view.category ? `<button type="button" class="chip clear" data-claude-clear>${esc(view.category)}${view.severity ? ` · ${esc(view.severity)}` : ''} ✕</button>` : '');
    const list = visible(findings);
    const top = Math.max(1, ...findings.map((f) => f.score));
    $('claudeFindingCount').textContent = `${list.length} shown`;
    if (!list.length) {
      const empty = { decide: 'Nothing is waiting for your decision.', queued: 'Nothing is queued. Approve a finding to send it to Claude.', working: 'Claude is not working on anything right now.', done: 'Nothing is done yet.', aside: 'Nothing has been set aside.' }[view.statusFilter] || 'Nothing matches these filters.';
      $('claudeFindings').innerHTML = `<div class="empty-state">${esc(empty)}</div>`;
      return;
    }
    $('claudeFindings').innerHTML = list.map((f) => {
      const st = STATUS[f.status] || STATUS.proposed;
      const actions = (ACTIONS[f.status] || []).map(([to, label, style]) => `<button type="button" class="btn-outline ${style}" data-claude-decision="${to}">${esc(label)}</button>`).join('');
      const note = view.noteId === f.id
        ? `<form class="claude-note-form" data-claude-note-form><textarea rows="2" maxlength="1000" placeholder="Context or instructions for Claude">${esc(f.decisionNote || '')}</textarea><div><button type="submit" class="btn-primary">Save note</button><button type="button" class="btn-outline" data-claude-note-cancel>Cancel</button></div></form>`
        : `<button type="button" class="link" data-claude-note>${f.decisionNote ? 'Edit note' : 'Add a note for Claude'}</button>`;
      return `
      <article class="claude-finding st-${esc(f.status)}" data-id="${esc(f.id)}">
        <div class="claude-rank"><b>#${f.rank}</b><span class="claude-score" title="Priority score: severity + 6 × net votes + decision">${f.score}</span>
          <span class="claude-score-bar"><i style="width:${Math.max(4, Math.round(Math.max(0, f.score) / top * 100))}%"></i></span></div>
        <div class="claude-finding-main">
          <div class="claude-finding-head"><span class="claude-state st-${esc(f.status)}">${f.status === 'in_progress' ? '<i class="spin"></i>' : ''}${esc(st.label)}</span>${lifecycle(f.status)}</div>
          <div class="claude-finding-title">${esc(f.title)}</div>
          <div class="claude-chips">
            <span class="chip sev-${esc(f.severity)}">${esc(f.severity)}</span><span class="chip">${esc(catLabel(f.category))}</span>
            ${f.pr ? `<span class="chip pr">${esc(f.pr)}</span>` : ''}${f.file ? `<span class="chip file">${esc(f.file)}</span>` : ''}
          </div>
          ${f.decisionNote && view.noteId !== f.id ? `<p class="claude-note">“${esc(f.decisionNote)}”</p>` : ''}
          <details${view.openIds.has(f.id) ? ' open' : ''} data-claude-details="${esc(f.id)}"><summary>Details</summary>
            ${f.summary ? `<p>${esc(f.summary)}</p>` : ''}${f.scenario ? `<p><b>Failure scenario</b> ${esc(f.scenario)}</p>` : ''}${f.fix ? `<p><b>Fix</b> ${esc(f.fix)}</p>` : ''}
          </details>
        </div>
        <div class="claude-vote" role="group" aria-label="Priority">
          <button type="button" class="btn-outline" data-claude-vote="1" aria-label="Raise priority" title="Raise priority">▲</button>
          <span title="${f.votes.up} up · ${f.votes.down} down">${f.votes.up - f.votes.down}</span>
          <button type="button" class="btn-outline" data-claude-vote="-1" aria-label="Lower priority" title="Lower priority">▼</button>
        </div>
        <div class="claude-decide">${actions}${note}</div>
      </article>`;
    }).join('');
  }

  // Decisions update the card immediately, then sync; a toast offers Undo for six seconds.
  function toast(message, undo) {
    let el = $('claudeToast');
    // Paused while the pointer or focus is on it (Undo stays reachable); hiding empties it so no invisible Undo stays in the Tab order.
    const hide = () => { clearTimeout(view.toastTimer); el.classList.remove('show'); el.replaceChildren(); };
    const later = () => { clearTimeout(view.toastTimer); view.toastTimer = setTimeout(() => { if (!el.matches(':hover') && !el.contains(document.activeElement)) hide(); }, 6000); };
    if (!el) {
      el = document.createElement('div'); el.id = 'claudeToast'; el.className = 'claude-toast'; el.setAttribute('role', 'status'); document.body.appendChild(el);
      el.addEventListener('mouseenter', () => clearTimeout(view.toastTimer)); el.addEventListener('focusin', () => clearTimeout(view.toastTimer));
      el.addEventListener('mouseleave', () => { if (el.classList.contains('show')) el._later(); });
      el.addEventListener('focusout', (e) => { if (el.classList.contains('show') && !el.contains(e.relatedTarget)) el._later(); });
    }
    el._later = later;
    el.innerHTML = `<span>${esc(message)}</span>${undo ? '<button type="button" class="btn-outline">Undo</button>' : ''}`;
    el.classList.add('show');
    if (undo) el.querySelector('button').onclick = () => { hide(); undo(); };
    later();
  }
  async function decide(id, status, { note, quiet } = {}) {
    const f = view.data?.findings.find((x) => x.id === id);
    if (!f) return;
    const before = { status: f.status, note: f.decisionNote };
    const action = (ACTIONS[f.status] || []).find(([to]) => to === status);
    f.status = status;
    if (note !== undefined) f.decisionNote = note;
    render();
    try {
      await api('/api/claude/findings/decision', { id, status, ...(note !== undefined ? { note } : {}) });
      if (!quiet) toast(`${action ? action[3] : 'Saved'}: ${f.title}`, () => decide(id, before.status, { note: before.note ?? '', quiet: true }));
    } catch (e) {
      f.status = before.status; f.decisionNote = before.note; render();
      toast(`Couldn't save: ${e.message}`);
    }
    load();
  }

  async function act(fn) {
    // app.js is a module, so there is no window.toast: say it in the shared toast, never a blocking alert().
    try { await fn(); await load(); } catch (e) { const m = `Couldn't do that: ${e.message}`; if (window.LocalAIUI?.toast) window.LocalAIUI.toast(m); else toast(m); }
  }

  function bind() {
    $('claudeRefresh').addEventListener('click', load);
    $('claudeSession').addEventListener('change', (e) => { view.session = e.target.value; load(); });
    $('claude').addEventListener('toggle', (e) => {
      const id = e.target.dataset?.claudeDetails;
      if (id) e.target.open ? view.openIds.add(id) : view.openIds.delete(id);
    }, true);
    $('claude').addEventListener('submit', (e) => {
      const form = e.target.closest('[data-claude-note-form]');
      if (!form) return;
      e.preventDefault();
      const id = form.closest('.claude-finding')?.dataset.id, f = view.data?.findings.find((x) => x.id === id);
      view.noteId = '';
      if (f) decide(id, f.status, { note: form.querySelector('textarea').value.trim(), quiet: true }).then(() => toast('Note saved for Claude'));
    });
    $('claude').addEventListener('click', (e) => {
      const t = e.target.closest('button');
      if (!t) return;
      if (t.dataset.claudeLive) {
        view.session = view.session === t.dataset.claudeLive ? '' : t.dataset.claudeLive;
        render();
        $('claudeSession').value = view.session;
        load();
        return;
      }
      if (t.dataset.claudeStatus) { view.statusFilter = t.dataset.claudeStatus; render(); return; }
      if (t.hasAttribute('data-claude-note')) { view.noteId = t.closest('.claude-finding')?.dataset.id || ''; render(); $('claude').querySelector('[data-claude-note-form] textarea')?.focus(); return; }
      if (t.hasAttribute('data-claude-note-cancel')) { view.noteId = ''; render(); return; }
      if (t.hasAttribute('data-claude-clear')) { view.category = ''; view.severity = ''; render(); return; }
      if (t.dataset.claudeCat) {
        const same = view.category === t.dataset.claudeCat && view.severity === (t.dataset.claudeSev || '');
        view.category = same ? '' : t.dataset.claudeCat;
        view.severity = same ? '' : (t.dataset.claudeSev || '');
        render();
        return;
      }
      const id = t.closest('.claude-finding')?.dataset.id;
      if (!id) return;
      if (t.dataset.claudeVote) act(() => api('/api/claude/findings/vote', { id, delta: Number(t.dataset.claudeVote) }));
      if (t.dataset.claudeDecision) decide(id, t.dataset.claudeDecision);
    });
  }

  // Poll only while the view is on screen and the tab is visible.
  function syncPolling() {
    const active = $('claude')?.classList.contains('active') && document.visibilityState === 'visible';
    if (active && !view.timer) { load(); view.timer = setInterval(load, POLL_MS); }
    if (!active && view.timer) { clearInterval(view.timer); view.timer = 0; }
  }

  function init() {
    const section = $('claude');
    if (!section) return;
    bind();
    new MutationObserver(syncPolling).observe(section, { attributes: true, attributeFilter: ['class'] });
    document.addEventListener('visibilitychange', syncPolling);
    syncPolling();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();

// ==== claude-chat.js ====
(() => {
  'use strict';

  // Claude chat: talk to a Claude Code session on the Mac from this page. Everything goes through the appliance relay
  // (/api/claude/chat/); this device proves itself with an HttpOnly cookie it gets by pairing with a code approved on the Mac.
  // Message text is only ever written with textContent, never as HTML.
  const API = '/api/claude/chat/';
  const FAST_MS = 2000, SLOW_MS = 15000, SESSIONS_MS = 10000, PAIR_MS = 2000;
  const INFLIGHT_MS = 10 * 60 * 1000; // a sending/delivered message older than this is left as it is (no reply is coming)
  const STATUS_LABEL = { delivering: 'sending' }; // the relay's "delivering" is transient: the bridge holds it until it acks
  const NOTE = "Web messages reach Claude as messages from another session: it acts within this session's permissions, but won't change its settings or approve prompts because of them.";
  const OFFLINE = 'This session is offline. Start or resume it on your Mac with `claude-chat`.';
  const HTTP_WARNING = 'This page is served over plain HTTP, so the pairing cookie crosses your Wi-Fi unencrypted until HTTPS is set up. Revoke a device if it may be exposed.';
  const UNREACHABLE = "Can't reach Local AI right now (it may be restarting). Trying again…";
  const STORE_KEY = 'localai.claudeChat.session';
  // The pending pairing, so a reload shows the same code instead of asking for another (5 can be pending at once).
  const PAIR_KEY = 'localai.claudeChat.pair';
  const pairStore = {
    get() { try { return sessionStorage.getItem(PAIR_KEY) || ''; } catch { return ''; } },
    set(id) { try { if (id) sessionStorage.setItem(PAIR_KEY, id); else sessionStorage.removeItem(PAIR_KEY); } catch {} }
  };
  const NOT_KEPT = "Your Mac approved the code, but this browser didn't keep the pairing (it may block cookies here). Try again, or use the secure address if it's set up.";
  // Over plain HTTP, the secure address may already work on this device (and may already be paired there). Same probe
  // and per-tab cache as Assistant status › Secure connection: a no-cors fetch succeeds only if this device trusts the certificate.
  const SECURE_URL = `https://${location.hostname}/`;
  async function secureWorks() {
    try { const seen = sessionStorage.getItem('localai.httpsTrusted'); if (seen) return seen === '1'; } catch {}
    let ok; try { await fetch(`${SECURE_URL}healthz`, { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(4000) }); ok = true; } catch { ok = false; }
    try { sessionStorage.setItem('localai.httpsTrusted', ok ? '1' : '0'); } catch {}
    return ok;
  }
  const $ = (id) => document.getElementById(id);
  const st = { mode: 'init', sessions: [], session: '', messages: [], after: 0, sending: false, pair: null, pairError: '', pairTimer: 0, whoFailed: false,
    pollTimer: 0, sessionsAt: 0, polling: false, devices: [], devicesOpen: false, draft: '', built: '', paired: null, who: null };

  const store = {
    get() { try { return localStorage.getItem(STORE_KEY) || ''; } catch { return ''; } },
    set(v) { try { localStorage.setItem(STORE_KEY, v); } catch {} }
  };

  class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
  async function api(route, body) {
    const r = await fetch(API + route, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { cache: 'no-store' });
    let j = {};
    try { j = await r.json(); } catch {}
    if (!r.ok) throw new HttpError(r.status, j.error || `HTTP ${r.status}`);
    return j;
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  const isActive = () => !!document.querySelector('#claude.active');
  const current = () => st.sessions.find((s) => s.sessionId === st.session);
  const when = (ms) => {
    const s = Math.max(0, (Date.now() - Number(ms)) / 1000);
    if (!Number.isFinite(s)) return '';
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)}m ago`;
    if (s < 86400) return `${Math.round(s / 3600)}h ago`;
    return `${Math.round(s / 86400)}d ago`;
  };

  // ---- Pairing ----
  function stopPairTimer() { if (st.pairTimer) { clearInterval(st.pairTimer); st.pairTimer = 0; } }

  async function startPairing() {
    stopPairTimer();
    st.mode = 'pair';
    st.pair = null;
    st.pairError = '';
    render();
    try {
      st.pair = await api('pair-request', { resume: pairStore.get() || undefined });
      pairStore.set(st.pair.id);
      render();
      if (location.protocol === 'http:' && st.secureOk === undefined) { st.secureOk = null; secureWorks().then((ok) => { st.secureOk = ok; if (st.mode === 'pair') render(); }); }
      st.pairTimer = setInterval(checkPair, PAIR_MS);
    } catch (e) {
      if (!e.status || e.status >= 500) { st.mode = 'error'; st.pairError = UNREACHABLE; render(); return; } // schedule() retries
      st.pairError = e.status === 429 ? 'Too many pending pairing requests — try again in a few minutes.' : `Could not start pairing: ${e.message}`;
      render();
    }
  }

  async function checkPair() {
    if (!st.pair || !isActive() || document.visibilityState !== 'visible') return;
    try {
      const r = await api(`pair-status?id=${encodeURIComponent(st.pair.id)}`);
      if (r.status === 'approved') {
        stopPairTimer(); st.pair = null; pairStore.set('');
        await loadSessions(true);
        // Approved, yet the sessions call is still unauthorized: the browser refused the cookie. Say so; don't keep waiting.
        if (st.paired === false && st.mode === 'pair') { st.pairError = NOT_KEPT; render(); }
      }
      else if (r.status === 'expired') { stopPairTimer(); pairStore.set(''); st.pair = { expired: true }; render(); }
    } catch { /* keep waiting; the next tick tries again */ }
  }

  // ---- Sessions and messages ----
  const askWho = () => api('whoami').then((r) => { st.paired = !!r.paired; }, () => { st.whoFailed = true; });
  async function loadSessions(force) {
    // Ask whoami before the first sessions request, so an unpaired device goes straight to pairing without a 401.
    if (!force) {
      if (st.whoFailed) { st.whoFailed = false; st.who = askWho(); }
      await st.who;
      if (st.paired === false) { if (st.mode !== 'pair' && isActive()) startPairing(); return; }
    }
    try {
      const r = await api('sessions');
      st.paired = true;
      st.sessionsAt = Date.now();
      st.sessions = r.items || [];
      if (st.mode !== 'paired') { st.mode = 'paired'; st.messages = []; st.after = 0; }
      if (!st.sessions.some((s) => s.sessionId === st.session)) {
        const saved = store.get();
        st.session = st.sessions.some((s) => s.sessionId === saved) ? saved : (st.sessions.find((s) => s.online) || st.sessions[0] || {}).sessionId || '';
        st.messages = []; st.after = 0;
      }
      render();
      if (force || st.mode === 'paired') poll();
    } catch (e) {
      if (e.status === 401) { st.paired = false; if (st.mode !== 'pair' && isActive()) startPairing(); else if (st.mode === 'paired') st.mode = 'init'; }
      // Not reached, or a server error (a deploy restarts the appliance): say so; schedule() keeps retrying.
      else if (st.mode === 'init' || st.mode === 'error') { st.mode = 'error'; st.pairError = !e.status || e.status >= 500 ? UNREACHABLE : `Chat is unavailable: ${e.message}`; render(); }
    }
  }

  async function poll() {
    if (st.polling || st.mode !== 'paired' || !st.session) return;
    st.polling = true;
    const sid = st.session;
    try {
      // One request. While messages are still in flight, start just before the oldest of them so the reply carries their
      // current statuses (and any deletion shows as a gap) plus everything newer. A message queued on an offline session
      // is skipped here: the 10 s sessions refresh notices when it comes back online. A sending (delivering) or delivered
      // message counts only for 10 minutes after it was sent, so one that never gets a reply cannot keep the window open forever.
      const online = current()?.online;
      const recent = (m) => Date.now() - (m.at || 0) < INFLIGHT_MS;
      const inflight = st.messages.filter((m) => m.source === 'web' && (((m.status === 'delivered' || m.status === 'delivering') && recent(m)) || (m.status === 'queued' && online)));
      const from = inflight.length ? Math.max(0, Math.min(...inflight.map((m) => m.seq)) - 1) : st.after;
      const r = await api(`messages?sessionId=${encodeURIComponent(sid)}&after=${from}`);
      if (sid !== st.session) return;
      const items = r.items || [];
      const known = new Map(st.messages.filter((m) => m.seq <= from || items.some((x) => x.id === m.id)).map((m) => [m.id, m]));
      for (const m of items) known.set(m.id, m);
      st.messages = [...known.values()].sort((a, b) => a.seq - b.seq);
      st.after = st.messages.reduce((n, m) => Math.max(n, m.seq), 0);
      renderLog();
      renderComposer();
    } catch (e) {
      if (e.status === 401) { st.paired = false; startPairing(); }
    } finally { st.polling = false; }
  }

  function schedule() {
    clearTimeout(st.pollTimer);
    const fast = isActive() && document.visibilityState === 'visible';
    st.pollTimer = setTimeout(async () => {
      if (st.mode === 'paired') {
        if (fast && Date.now() - st.sessionsAt >= SESSIONS_MS) await loadSessions(); else await poll();
      } else if ((st.mode === 'init' || st.mode === 'error') && fast) await loadSessions();
      schedule();
    }, fast ? FAST_MS : SLOW_MS);
  }

  async function send() {
    const input = $('claudeChatInput');
    const text = input.value.trim();
    const s = current();
    if (!text || st.sending || !s || !s.online) return;
    st.sending = true;
    renderComposer();
    try {
      const r = await api('send', { sessionId: st.session, text });
      input.value = '';
      st.draft = '';
      if (!st.messages.some((m) => m.id === r.item.id)) { st.messages.push(r.item); st.messages.sort((a, b) => a.seq - b.seq); st.after = Math.max(st.after, r.item.seq); }
      renderLog(true);
    } catch (e) {
      setNote(e.status === 409 ? OFFLINE : `Could not send: ${e.message}`, true);
      if (e.status === 409) loadSessions();
    } finally { st.sending = false; renderComposer(); }
  }

  async function remove(id) {
    const leased = st.messages.find((m) => m.id === id)?.status === 'delivering';
    try {
      await api('messages/delete', { id });
      st.messages = st.messages.filter((m) => m.id !== id);
      renderLog();
    } catch (e) {
      // A message still sending is held by the bridge's lease (up to 60 s); once that runs out it is queued and deletable.
      const busy = leased ? 'Still being delivered — try again in a moment.' : 'That message was already picked up, so it cannot be deleted.';
      setNote(e.status === 409 ? busy : `Could not delete: ${e.message}`, true);
      poll();
    }
  }

  // ---- Devices ----
  async function loadDevices() {
    try { st.devices = (await api('devices')).items || []; } catch (e) { if (e.status === 401) { startPairing(); return; } st.devices = []; }
    renderDevices();
  }
  async function revoke(id) {
    try { await api('devices/revoke', { id }); } catch (e) { setNote(`Could not revoke: ${e.message}`, true); return; }
    const was = st.devices.find((d) => d.id === id);
    if (was?.current) { st.mode = 'pair'; st.paired = false; st.sessions = []; st.session = ''; st.messages = []; st.after = 0; startPairing(); }
    else loadDevices();
  }

  // ---- Rendering ----
  function setNote(text, bad) {
    const n = $('claudeChatNotice');
    if (!n) return;
    n.textContent = text || '';
    n.hidden = !text;
    n.classList.toggle('bad', !!bad);
  }

  function renderPair() {
    const root = $('claudeChat');
    root.replaceChildren();
    root.dataset.mode = 'pair';
    const box = el('div', 'claude-chat-pair');
    box.id = 'claudeChatPair';
    box.append(el('h2', null, 'Chat with Claude Code'), el('p', 'meta', `Pair this browser once: it signs it in to all of ${window.LocalAISignIn?.name() || 'Local AI'}, not only this chat. Approve the code on your Mac.`));
    if (st.pairError) {
      box.append(el('p', 'claude-chat-error', st.pairError));
      const retry = el('button', 'btn-outline', 'Try again'); retry.type = 'button'; retry.dataset.chatAction = 'pair';
      box.append(retry);
    } else if (st.pair?.expired) {
      box.append(el('p', 'claude-chat-error', 'That code expired.'));
      const again = el('button', 'btn-primary', 'Get a new code'); again.type = 'button'; again.dataset.chatAction = 'pair';
      box.append(again);
    } else {
      const code = el('div', 'claude-chat-code', st.pair ? st.pair.code : '…');
      code.id = 'claudeChatCode';
      box.append(el('p', 'meta', 'Your pairing code'), code, el('p', 'meta', 'On your Mac, run:'));
      const cmd = el('div', 'claude-chat-cmd');
      cmd.append(el('code', null, st.pair ? `localai-chat pair ${st.pair.code}` : '…'));
      const copy = el('button', 'btn-outline', 'Copy'); copy.type = 'button'; copy.dataset.chatAction = 'copy';
      cmd.append(copy);
      box.append(cmd, el('p', 'meta claude-chat-wait', st.pair ? 'Waiting for approval… this page switches over by itself.' : 'Requesting a code…'));
    }
    if (location.protocol === 'http:') {
      if (st.secureOk) {
        const go = el('a', 'btn-primary claude-chat-secure', 'Open the secure address');
        go.href = `${SECURE_URL}#claude`;
        box.append(el('p', 'meta', 'This device trusts the secure address. If it was paired there, chat works there right away.'), go);
      }
      box.append(el('p', 'banner banner--attention claude-chat-warning', HTTP_WARNING));
    }
    root.append(box);
    st.built = 'pair';
  }

  function buildPaired() {
    const root = $('claudeChat');
    root.replaceChildren();
    root.dataset.mode = 'paired';
    const head = el('div', 'claude-chat-head');
    head.append(el('h2', null, 'Chat'));
    const sel = el('select'); sel.id = 'claudeChatSession'; sel.setAttribute('aria-label', 'Claude Code session');
    head.append(sel);
    const state = el('span', 'pill'); state.id = 'claudeChatState';
    head.append(state);
    const log = el('div', 'claude-chat-log'); log.id = 'claudeChatLog'; log.setAttribute('aria-live', 'polite');
    const notice = el('div', 'claude-chat-notice'); notice.id = 'claudeChatNotice'; notice.hidden = true; notice.setAttribute('role', 'status');
    const composer = el('div', 'claude-chat-composer');
    const input = el('textarea'); input.id = 'claudeChatInput'; input.rows = 3; input.setAttribute('aria-label', 'Message to Claude');
    input.placeholder = 'Message Claude (Cmd/Ctrl+Enter to send)';
    const sendBtn = el('button', 'btn-primary', 'Send'); sendBtn.id = 'claudeChatSend'; sendBtn.type = 'button';
    composer.append(input, sendBtn);
    const hint = el('p', 'meta claude-chat-hint'); hint.id = 'claudeChatHint';
    const note = el('p', 'meta claude-chat-note', NOTE);
    const dev = el('details', 'claude-chat-devices'); dev.id = 'claudeChatDevices';
    dev.append(el('summary', null, 'Paired devices'), el('div', 'claude-chat-devlist'));
    root.append(head, log, notice, composer, hint, note, dev);
    input.addEventListener('input', () => { st.draft = input.value; renderComposer(); });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); } });
    sendBtn.addEventListener('click', send);
    sel.addEventListener('change', () => {
      st.session = sel.value; store.set(st.session); st.messages = []; st.after = 0; renderLog(true); renderComposer(); poll();
    });
    dev.addEventListener('toggle', () => { st.devicesOpen = dev.open; if (dev.open) loadDevices(); });
    st.built = 'paired';
  }

  function renderSessions() {
    const sel = $('claudeChatSession');
    if (!sel) return;
    const want = st.sessions.map((s) => `${s.sessionId}|${s.title}|${s.online}`).join('\n') + `#${st.session}`;
    if (sel.dataset.sig === want) return;
    sel.dataset.sig = want;
    sel.replaceChildren();
    if (!st.sessions.length) { const o = el('option', null, 'No sessions yet'); o.value = ''; sel.append(o); }
    for (const s of st.sessions) {
      const o = el('option', null, `${s.online ? '● ' : '○ '}${s.title || s.sessionId}${s.cwd ? ' — ' + String(s.cwd).split('/').filter(Boolean).pop() : ''}`);
      o.value = s.sessionId;
      sel.append(o);
    }
    sel.value = st.session;
  }

  function renderMessage(m) {
    const row = el('div', `claude-chat-msg ${m.source === 'reply' ? 'reply' : m.source === 'web' ? 'web' : 'terminal'}`);
    row.dataset.id = m.id;
    const who = m.source === 'reply' ? 'Claude' : m.source === 'web' ? `Web · ${m.deviceName || 'this device'}` : 'Terminal';
    const meta = el('div', 'claude-chat-meta');
    meta.append(el('span', 'claude-chat-who', who), el('span', 'claude-chat-at', m.at ? when(new Date(m.at).getTime()) : ''));
    row.append(meta, el('div', 'claude-chat-text', m.text));
    if (m.truncated) row.append(el('div', 'meta', 'Truncated: the message was longer than 50,000 characters.'));
    if (m.source === 'web') {
      const foot = el('div', 'claude-chat-foot');
      // Queued, or still sending (its bridge may have vanished mid-delivery), on an offline session: it will not arrive
      // until the session is resumed, so offer to delete it rather than let it run unexpectedly later.
      const offline = (m.status === 'queued' || m.status === 'delivering') && current() && !current().online;
      foot.append(el('span', `claude-chat-status ${offline ? 'bad' : m.status}`, offline ? 'not delivered' : STATUS_LABEL[m.status] || m.status));
      if (m.status === 'queued' || offline) {
        const del = el('button', 'btn-outline', 'Delete'); del.type = 'button'; del.dataset.chatAction = 'delete'; del.dataset.id = m.id;
        foot.append(del);
      }
      row.append(foot);
    }
    return row;
  }

  function renderLog(forceBottom) {
    const log = $('claudeChatLog');
    if (!log) return;
    const near = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    const sig = st.messages.map((m) => `${m.id}:${m.status}`).join(',') + `|${current()?.online}`;
    if (log.dataset.sig !== sig) {
      log.dataset.sig = sig;
      log.replaceChildren();
      if (!st.session) log.append(el('div', 'empty', 'No sessions yet. Start one on your Mac with `claude-chat`.'));
      else if (!st.messages.length) log.append(el('div', 'empty', 'No messages yet.'));
      for (const m of st.messages) log.append(renderMessage(m));
    }
    if (forceBottom || near) log.scrollTop = log.scrollHeight;
  }

  function renderComposer() {
    const input = $('claudeChatInput'), btn = $('claudeChatSend');
    if (!input) return;
    const s = current(), online = !!s?.online;
    input.disabled = !online;
    btn.disabled = st.sending || !online || !input.value.trim();
    $('claudeChatHint').textContent = s && !online ? OFFLINE : '';
    $('claudeChatHint').hidden = !(s && !online);
    const state = $('claudeChatState');
    state.textContent = !s ? 'no session' : online ? 'online' : 'offline';
    state.classList.toggle('ok', online);
  }

  function renderDevices() {
    const list = document.querySelector('#claudeChatDevices .claude-chat-devlist');
    if (!list) return;
    list.replaceChildren();
    if (!st.devices.length) list.append(el('div', 'empty', 'No paired devices.'));
    for (const d of st.devices) {
      const row = el('div', 'claude-chat-device');
      const info = el('div');
      info.append(el('strong', null, d.name || 'Unnamed device'), el('span', 'meta', `${d.current ? ' · this device' : ''} · seen ${d.lastSeenAt ? when(d.lastSeenAt) : 'never'}`));
      const b = el('button', 'btn-outline', d.current ? 'Revoke this device' : 'Revoke'); b.type = 'button'; b.dataset.chatAction = 'revoke'; b.dataset.id = d.id;
      row.append(info, b);
      list.append(row);
    }
  }

  function render() {
    if (!$('claudeChat')) return;
    if (st.mode === 'pair' || st.mode === 'error') { renderPair(); return; }
    if (st.mode !== 'paired') return;
    if (st.built !== 'paired') buildPaired();
    renderSessions();
    renderLog();
    renderComposer();
    if ($('claudeChatInput').value !== st.draft) $('claudeChatInput').value = st.draft;
  }

  function init() {
    const root = $('claudeChat');
    if (!root) return;
    root.addEventListener('click', (e) => {
      const b = e.target.closest('[data-chat-action]');
      if (!b) return;
      const a = b.dataset.chatAction;
      if (a === 'pair') { st.mode = 'init'; startPairing(); }
      if (a === 'delete') remove(b.dataset.id);
      if (a === 'revoke') revoke(b.dataset.id);
      if (a === 'copy') {
        const text = root.querySelector('.claude-chat-cmd code')?.textContent || '';
        (navigator.clipboard?.writeText(text) || Promise.reject()).then(() => { b.textContent = 'Copied'; }, () => {
          const r = document.createRange(); r.selectNodeContents(root.querySelector('.claude-chat-cmd code')); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
        });
      }
    });
    const wake = () => { schedule(); if (isActive() && document.visibilityState === 'visible') { if (st.mode === 'init') loadSessions(); else if (st.mode === 'paired') poll(); } };
    new MutationObserver(wake).observe($('claude'), { attributes: true, attributeFilter: ['class'] });
    document.addEventListener('visibilitychange', wake);
    st.who = askWho();
    st.who.then(() => { if (st.paired || isActive()) loadSessions(); });
    schedule();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();

// ==== integration-hub-v2.js (was loaded at runtime) ====
(() => {
  'use strict';

  const q = (selector, root = document) => root.querySelector(selector);
  const qa = (selector, root = document) => [...root.querySelectorAll(selector)];

  const INTEGRATIONS = [
    {
      id: 'n8n', name: 'n8n', tier: 'native', decision: 'Built in', source: 'n8n',
      summary: 'Runs your automations: scheduled tasks, multi-step workflows and connections to other apps.',
      guidance: "After you connect an account or add a public webhook, run n8n's security check (Security audit docs below).",
      actions: [
        { type: 'view', view: 'automations', label: 'Open n8n workflows' },
        { type: 'url', url: 'https://docs.n8n.io/hosting/securing/security-audit/', label: 'Security audit docs' }
      ]
    },
    {
      id: 'comfyui', name: 'ComfyUI', tier: 'native', decision: 'Built in · images', source: 'comfy',
      summary: 'Makes the pictures you ask for, on this computer. Nothing is sent to an outside service.',
      guidance: 'Add-ons for ComfyUI only work from Local AI if they support its API mode; check before installing one.',
      actions: [
        { type: 'view', view: 'create', label: 'Open Images' },
        { type: 'url', url: 'https://docs.comfy.org/custom-nodes/overview', label: 'Custom-node guidance' }
      ]
    },
    {
      id: 'svd', name: 'Stable Video Diffusion', tier: 'extend', decision: 'Not set up',
      summary: 'Would turn a still image into a short video clip. It runs inside ComfyUI once its model is installed.',
      guidance: 'Shows as ready once Local AI finds the model and add-ons it needs in ComfyUI.',
      actions: [{ type: 'view', view: 'create', label: 'Open Images' }]
    },
    {
      id: 'sadtalker', name: 'SadTalker', tier: 'extend', decision: 'Not set up',
      summary: 'Would make a still portrait talk, from a photo and a voice clip. It would run inside ComfyUI.',
      guidance: 'Only worth adding if you need talking portraits; check the add-on is maintained before installing it.',
      actions: [{ type: 'view', view: 'create', label: 'Open Images' }]
    },
    {
      id: 'gridcraft', name: 'GridCraft', tier: 'bridge', decision: 'On the Windows computer', source: 'gridcraft',
      summary: 'Lets Local AI open, check, edit and save spreadsheets on the Windows computer.',
      guidance: 'Works on one request at a time. Nothing leaves your network.',
      actions: [{ type: 'view', view: 'spreadsheets', label: 'Open Spreadsheets' }]
    },
    {
      id: 'artcraft', name: 'ArtCraft', tier: 'bridge', decision: 'On the Windows computer · uses cloud services', source: 'artcraft',
      summary: "An image and video studio. What you type and the pictures you use go to ArtCraft's cloud services and your ArtCraft account, unlike Images, which stays on this computer.",
      guidance: 'Use Images for anything private. What ArtCraft makes is kept in your ArtCraft account, not on this computer.',
      actions: [{ type: 'post', url: '/api/artcraft/open', label: 'Open on the Windows computer', done: 'ArtCraft is opening on the Windows computer', already: "It's already open there" }]
    },
    {
      id: 'workshop', name: 'Workshop display', tier: 'bridge', decision: 'On your network', source: 'workshop',
      summary: 'The touchscreen beside the 3D printer. Its page has the printer controls.',
      guidance: 'Away from home, Tailscale must be on.',
      actions: [{ type: 'portal', label: 'Open Workshop portal' }]
    },
    {
      id: 'penpot', name: 'Penpot', tier: 'bridge', decision: 'Not set up',
      summary: 'A design app Local AI could read and update designs in, if you run your own copy.',
      guidance: 'Its access key is a password: keep it out of screenshots, notes and shared files.',
      actions: [
        { type: 'url', url: 'https://help.penpot.app/technical-guide/getting-started/', label: 'Self-host guide' },
        { type: 'url', url: 'https://help.penpot.app/mcp/', label: 'MCP guide' }
      ]
    },
    {
      id: 'obsidian', name: 'Obsidian', tier: 'bridge', decision: 'Not set up',
      summary: 'Would let Local AI read your Obsidian notes as Sources for a project.',
      guidance: 'It would only read the vault folder you choose, never change it.',
      actions: [{ type: 'view', view: 'projects', label: 'Open Projects' }]
    },
    {
      id: 'huggingface', name: 'Hugging Face', tier: 'bridge', decision: 'For finding models',
      summary: 'Where new AI models come from. You chat in Local AI as usual; Hugging Face is only for finding and downloading models.',
      guidance: 'Before downloading a model, check its licence and that it fits this computer (size and memory).',
      actions: [{ type: 'url', url: 'https://huggingface.co/models', label: 'Browse models' }]
    },
    {
      id: 'photopea', name: 'Photopea', tier: 'utility', decision: 'Outside website',
      summary: 'A free photo editor website, handy for touching up an image you made here.',
      guidance: 'It is a website on the internet: an image you open there leaves your network.',
      actions: [{ type: 'url', url: 'https://www.photopea.com/', label: 'Open Photopea' }]
    },
    {
      id: 'languagetool', name: 'LanguageTool', tier: 'utility', decision: 'Optional',
      summary: 'A grammar and style checker, for when you want a second opinion on writing.',
      guidance: 'If you use it in automations, run your own copy so your text stays private.',
      actions: [{ type: 'url', url: 'https://languagetool.org/', label: 'LanguageTool' }]
    }
  ];

  const ALTERNATIVES = [
    ['Gemini / Nano Banana / ImageFX / Google Flow', 'Cloud images and video', 'Not built in', 'Does what your local models and ComfyUI already do, but in the cloud. Worth adding only if local results fall clearly short.'],
    ['DALL·E 3', 'Cloud images', 'Not built in', 'ComfyUI stays the way pictures are made; a cloud service would only ever be something you switch on yourself.'],
    ['Hugging Chat / Hugging Face Chat', 'Cloud chat', 'Skip', 'Local AI is already your chat. Hugging Face is more useful here as the place models come from.'],
    ['Meta AI / You.com', 'Cloud assistants and search', 'Skip', 'They do what Chat and Research do, and would split your history and send your questions outside.'],
    ['LMArena / Chatbot Arena', 'Model comparison', 'Reference only', 'Handy for comparing models before you download one; Local AI does not need it to work.'],
    ['Coze / Bardeen', 'Cloud automations and agents', 'Skip', 'n8n and Local AI missions already do this, on this computer and under your control.'],
    ['Pixlr X / Lovart', 'Design and photo apps', 'Skip', 'Photopea and Penpot cover photo editing and design with less overlap.'],
    ['Laxis', 'Meeting notes', 'Skip for now', 'Recording meetings is not something Local AI does, and this would send them to the cloud.'],
    ['Google Slides', 'Presentations', 'Later', 'Better that Local AI learns to export slides than ties itself to one office suite.'],
    ['10Web', 'Website builder', 'Skip', 'For a website, the developer pages in Local AI fit better.'],
    ['Icons8', 'Icons and pictures', 'Reference only', 'A good place to find icons and pictures; nothing to connect.']
  ];

  function tierBadge(tier) {
    const labels = { native: 'Built in', extend: 'Add-on', bridge: 'Connects to', utility: 'Outside' };
    return `<span class="ux-int-tier ${tier}">${labels[tier] || tier}</span>`;
  }

  function navigate(view) {
    const button = q(`.navbtn[data-view="${CSS.escape(view)}"]`);
    if (button) {
      button.click();
      return;
    }
    const target = q(`#${CSS.escape(view)}`);
    if (!target) return;
    qa('.view').forEach(item => item.classList.toggle('active', item === target));
  }

  function actionHtml(item, action) {
    if (action.type === 'url') {
      return `<a class="btn-outline ux-int-action" data-external="true" href="${action.url}" target="_blank" rel="noopener noreferrer" aria-label="${action.label} for ${item.name} (opens external site)">${action.label} ↗</a>`;
    }
    // The display's own page, in a new tab; its address arrives with the status (updateWorkshop), so it stays hidden until then.
    if (action.type === 'portal') {
      return `<a class="btn-outline ux-int-action" hidden target="_blank" rel="noopener noreferrer" data-integration-portal="${item.id}" aria-label="${action.label} (opens in a new tab)">${action.label} ↗</a>`;
    }
    if (action.type === 'post') {
      return `<button class="btn-outline ux-int-action" type="button" data-integration-post="${item.id}">${action.label}</button>`;
    }
    if (action.type === 'page') {
      return `<a class="btn-outline ux-int-action" href="${action.url}">${action.label}</a>`;
    }
    return `<button class="btn-outline ux-int-action" type="button" data-integration-view="${action.view}">${action.label}</button>`;
  }

  // Three groups: what works here now, what could be added, and outside websites; only the first has live status.
  const GROUPS = [['Working here', 'On this computer and your network, checked live.'], ['Could add', 'Not set up yet: what each would do.'], ['Outside websites', 'Links out; nothing to connect.']];
  const groupOf = item => item.source ? 0 : ['huggingface', 'photopea', 'languagetool'].includes(item.id) ? 2 : 1;
  function renderCards() {
    const holder = q('#uxIntegrationCardsV2');
    if (!holder) return;
    const card = item => {
      const actions = item.actions.map(action => actionHtml(item, action)).join('');
      const live = item.source ? `<div class="ux-int-livewrap"><span class="ux-int-live" data-integration-source-v2="${item.source}"><span class="dot"></span> Checking</span><span class="ux-int-seen" data-integration-seen="${item.source}"></span></div>` : '';
      const ws = item.id === 'workshop';
      return `<article class="ux-int-card${ws ? ' ux-int-wide' : ''}" data-tier="${item.tier}" aria-labelledby="ux-int-v2-${item.id}">
        <div class="ux-int-card-head"><div><div class="ux-int-name" id="ux-int-v2-${item.id}">${item.name}</div><div class="ux-int-decision" data-integration-decision="${item.id}">${item.decision}</div></div>${tierBadge(item.tier)}</div>
        <p data-integration-summary="${item.id}">${item.summary}</p>
        <div class="ux-int-guidance">${item.guidance}</div>${ws ? `<div class="ux-int-facts" data-workshop-facts hidden></div><div class="ux-int-guidance" data-workshop-printer hidden></div><div class="ux-ws-tools">${CODE_HTML}${PAIR_HTML}</div>` : ''}
        <div class="ux-int-card-foot">${live}<div class="ux-int-actions">${actions}</div></div>
      </article>`;
    };
    // What works here is open; the ideas and the outside websites fold away, with a count.
    holder.innerHTML = GROUPS.map(([title, note], g) => {
      const items = INTEGRATIONS.filter(i => groupOf(i) === g), grid = `<div class="ux-int-grid">${items.map(card).join('')}</div>`;
      return g ? `<details class="ux-int-group compact"><summary><h3>${title}</h3><span class="ux-int-group-note">${note} · ${items.length} ${g === 1 ? 'ideas' : 'sites'}</span></summary>${grid}</details>`
        : `<section class="ux-int-group"><h3>${title}</h3><p class="ux-int-group-note">${note}</p>${grid}</section>`;
    }).join('');
    workshopFacts();
    qa('[data-integration-view]', holder).forEach(button => button.addEventListener('click', () => navigate(button.dataset.integrationView)));
    qa('[data-integration-post]', holder).forEach(button => button.addEventListener('click', () => postAction(button)));
    q('[data-workshop-code-show]', holder)?.addEventListener('click', showCode);
    q('[data-workshop-code-copy]', holder)?.addEventListener('click', copyCode);
    q('[data-workshop-code-hide]', holder)?.addEventListener('click', hideCode);
    q('[data-workshop-pair]', holder)?.addEventListener('click', startPair);
  }

  // Workshop display › Pair display: a 6-digit code for 10 minutes, typed on the display (Local AI tab › Local AI
  // connection). Pairing gives the display a new key; the box says when it is done.
  const PAIR_HTML = `<div class="ux-ws-code"><button class="btn-outline ux-int-action" type="button" data-workshop-pair>Pair display</button>
    <div class="ux-ws-code-box" data-workshop-pair-code hidden><span class="ux-ws-code-label">On the display: Local AI tab › Local AI connection · 10 minutes</span><output class="ux-ws-code-value" data-workshop-pair-value></output></div>
    <p class="ux-ws-code-msg" data-workshop-pair-msg role="status" aria-live="polite"></p></div>`;
  let pairTimer = 0;
  async function startPair() {
    const button = q('[data-workshop-pair]'), msg = q('[data-workshop-pair-msg]'), box = q('[data-workshop-pair-code]'), value = q('[data-workshop-pair-value]');
    const status = () => fetch('/api/display/pair/status', { cache: 'no-store' }).then(r => r.json()).catch(() => ({}));
    const done = text => { clearInterval(pairTimer); box.hidden = true; value.textContent = ''; msg.textContent = text; };
    button.disabled = true;
    done('');
    try {
      const before = (await status()).pairedAt;
      const d = await fetch('/api/display/pair/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(r => r.json());
      if (!/^\d{6}$/.test(d.code || '')) throw new Error(d.error || "Local AI couldn't start pairing.");
      value.textContent = `${d.code.slice(0, 3)} ${d.code.slice(3)}`;
      box.hidden = false;
      pairTimer = setInterval(async () => {
        const st = await status();
        if (st.pairedAt && st.pairedAt !== before) done('Paired. The display is connected.');
        else if (!st.pending) done('The code ran out. Pair again at the display.');
      }, 3000);
    } catch (error) {
      msg.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  }

  // Workshop display › Show sign-in code (the display's code key stays on the appliance). Each tap asks the appliance,
  // which asks the display. The code lives only in this box: never in storage, the address bar or a cache. It hides
  // after 60 s, when the page is hidden, or when Services is left (docs/WORKSHOP-DISPLAY.md).
  const CODE_HTML = `<div class="ux-ws-code" data-workshop-code hidden>
    <p class="ux-ws-code-off" data-workshop-code-off>To show the sign-in code here, add code access in the display's portal (More → Sign-in code access)</p>
    <div data-workshop-code-on><button class="btn-outline ux-int-action" type="button" data-workshop-code-show>Show sign-in code</button>
    <div class="ux-ws-code-box" data-workshop-code-box hidden><span class="ux-ws-code-label">Portal sign-in code · hides in 60 s</span><output class="ux-ws-code-value" data-workshop-code-value></output>
    <div class="ux-int-actions"><button class="btn-outline ux-int-action" type="button" data-workshop-code-copy>Copy</button><a class="btn-outline ux-int-action" target="_blank" rel="noopener noreferrer" data-workshop-code-portal aria-label="Open portal (opens in a new tab)">Open portal ↗</a><button class="btn-outline ux-int-action" type="button" data-workshop-code-hide>Hide</button></div></div>
    <p class="ux-ws-code-msg" data-workshop-code-msg role="status" aria-live="polite"></p></div></div>`;
  let codeTimer = 0;
  function hideCode() {
    clearTimeout(codeTimer);
    const value = q('[data-workshop-code-value]'), box = q('[data-workshop-code-box]'), show = q('[data-workshop-code-show]');
    if (value) { value.textContent = ''; value.removeAttribute('aria-label'); }
    if (box && !box.hidden) { box.hidden = true; if (show) show.hidden = false; }
  }
  async function showCode() {
    const button = q('[data-workshop-code-show]'), msg = q('[data-workshop-code-msg]');
    if (!button || button.disabled) return;
    button.disabled = true;
    button.textContent = 'Getting the code…';
    msg.textContent = '';
    try {
      const r = await fetch('/api/workshop/portal-code', { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || typeof d.code !== 'string') throw new Error(d.error || "Local AI isn't answering.");
      if (document.hidden) return;
      const value = q('[data-workshop-code-value]'), link = q('[data-workshop-code-portal]');
      value.textContent = `${d.code.slice(0, 5)} ${d.code.slice(5)}`;
      value.setAttribute('aria-label', `Sign-in code ${[...d.code].join(' ')}`);
      const url = /^https?:\/\//.test(d.address || '') ? d.address : '';
      if (url) link.href = url; else link.removeAttribute('href');
      link.hidden = !url;
      q('[data-workshop-code-box]').hidden = false;
      button.hidden = true;
      clearTimeout(codeTimer);
      codeTimer = window.setTimeout(hideCode, 60000);
      q('[data-workshop-code-copy]').focus();
    } catch (error) {
      msg.textContent = error.message || String(error);
    } finally {
      button.disabled = false;
      button.textContent = 'Show sign-in code';
    }
  }
  // The clipboard API needs https; on the plain-http address a hidden text box and copy do it.
  async function copyCode() {
    const code = (q('[data-workshop-code-value]')?.textContent || '').replace(/\s/g, '');
    if (!code) return;
    let ok = false;
    try { await navigator.clipboard.writeText(code); ok = true; } catch {
      const t = document.createElement('textarea');
      t.value = code; t.readOnly = true; t.style.cssText = 'position:fixed;top:0;opacity:0';
      document.body.append(t); t.select();
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      t.remove();
    }
    window.LocalAIUI?.toast(ok ? 'Code copied' : "Couldn't copy. Type the code instead.");
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) hideCode(); });

  // An action that asks the appliance to do something (open ArtCraft on the Windows computer), then says what happened.
  async function postAction(button) {
    const action = INTEGRATIONS.find(item => item.id === button.dataset.integrationPost)?.actions.find(a => a.type === 'post');
    if (!action || button.disabled) return;
    const say = text => window.LocalAIUI?.toast(text);
    button.disabled = true;
    try {
      const response = await fetch(action.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(data.error || `HTTP ${response.status}`);
      say(data.alreadyRunning ? action.already : action.done);
      window.setTimeout(loadStatus, 3000);
    } catch (error) {
      say(`That didn't work. ${error.message || error}`);
    } finally {
      button.disabled = false;
    }
  }

  function renderAlternatives() {
    const holder = q('#uxIntegrationAlternativesV2');
    if (!holder) return;
    holder.innerHTML = ALTERNATIVES.map(([name, type, decision, reason]) =>
      `<div class="ux-int-row"><div><strong>${name}</strong><span>${type}</span></div><div class="ux-int-row-decision">${decision}</div><p>${reason}</p></div>`
    ).join('');
  }

  // seen = { at: Date | null, answered: boolean }: when this service was last asked and whether it answered. A service that
  // did not answer says so with the time it was asked, and when it last did answer (this visit only); with no time the
  // data really has, nothing is shown.
  const lastAnswered = {};
  const clock = d => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  function updateSeen(source, seen) {
    const note = q(`[data-integration-seen="${source}"]`);
    if (!note) return;
    const at = seen?.at instanceof Date && !Number.isNaN(seen.at.getTime()) ? seen.at : null;
    if (!at) { note.textContent = ''; note.dataset.tone = ''; return; }
    if (seen.answered) lastAnswered[source] = at;
    note.dataset.tone = seen.answered ? '' : 'attention';
    note.textContent = seen.answered ? `Answered at ${clock(at)}`
      : `No answer at ${clock(at)} · ${lastAnswered[source] ? `last answered ${clock(lastAnswered[source])}` : 'no answer yet this visit'}`;
  }
  function updateService(source, service, seen) {
    updateSeen(source, seen);
    const element = q(`[data-integration-source-v2="${source}"]`);
    if (!element) return;
    const state = service?.state || 'UNKNOWN';
    const optional = service?.displayState === 'OPTIONAL_OFFLINE';
    element.className = `ux-int-live ${String(state).toLowerCase()}`;
    const label = service?.label || (optional ? 'Optional offline' : state === 'HEALTHY' ? 'Healthy' : state === 'DOWN' ? 'Down' : state === 'DEGRADED' ? 'Degraded' : 'Status unavailable');
    element.innerHTML = `<span class="dot ${optional ? '' : state}"></span> `;
    element.append(label); // ArtCraft's and the Workshop display's labels carry text from those devices
  }

  // Workshop display: the appliance reads the display's public health answer and says where its portal is
  // (LOCALAI_WORKSHOP_URL). The portal opens as a top-level page in a new tab, so its http address works from the https
  // app; Local AI never loads the portal itself (docs/WORKSHOP-DISPLAY.md).
  function boardName(board) {
    const text = String(board || '');
    const size = /(\d+(?:\.\d+)?)$/.exec(text)?.[1];
    if (/waveshare/i.test(text)) return size ? `Waveshare ${size}"` : 'Waveshare';
    return text.replace(/[_-]+/g, ' ').trim().slice(0, 40);
  }

  // The sign-in words come from what the display really answered: its health route asked for a sign-in (401), or the
  // read-only status token works (that firmware has the sign-in), or neither. Unknown (offline) keeps what was shown.
  const WORKSHOP_SIGNIN = {
    true: ['On your network · its own sign-in', 'The touchscreen beside the 3D printer. Its page has the printer controls behind its own sign-in: the portal asks for the code shown on the display (System → Local Portal).'],
    false: ['On your network · no sign-in yet', 'The touchscreen beside the 3D printer. Its page has the printer controls and, for now, no sign-in; an update to fix that is coming.']
  };
  const PRINTER_ACCESS = { refused: 'Printer status: the display turned the token down. Create a new one there.', unsupported: 'Printer status: update the display to see it here.', offline: 'Printer status: not answering.', busy: 'Printer status: the display is busy.', stale: 'Printer status: no recent answer.' };
  function workshopPrinter(p) {
    const box = q('[data-workshop-printer]');
    if (!box) return;
    const words = !p ? '' : p.access === 'ok' ? window.LocalAIHome?.printerWords?.(p) || ({ idle: 'Printer · Idle', cancelled: 'Printer · Print stopped', ended: 'Printer · Print ended — check the display' }[p.state] || 'Printer · Status unknown') : PRINTER_ACCESS[p.access] || '';
    box.textContent = words; box.hidden = !words;
    box.dataset.tone = p?.state === 'error' ? 'bad' : p?.state === 'paused' ? 'attention' : '';  // an error mustn't read as a note
  }

  // The display's own report (its heartbeat, in GET /api/watch): version, uptime, Wi-Fi and when it last checked in.
  async function workshopFacts() {
    const d = (await fetch('/api/watch', { cache: 'no-store' }).then(r => r.json()).catch(() => ({}))).display, box = q('[data-workshop-facts]');
    if (!box || !d?.at) return;
    const ago = Math.max(0, Math.round((Date.now() - Date.parse(d.at)) / 60000)), up = d.uptimeS || 0;
    box.textContent = [`Workshop OS ${d.version || '?'}`, `up ${up >= 86400 ? Math.floor(up / 86400) + ' d' : up >= 3600 ? Math.floor(up / 3600) + ' h' : Math.floor(up / 60) + ' min'}`, d.rssi != null && `Wi-Fi ${d.rssi} dBm`, ago ? `checked in ${ago} min ago` : 'checked in just now'].filter(Boolean).join(' · ');
    box.hidden = false;
  }

  function updateWorkshop(status, at) {
    const url = typeof status?.portalUrl === 'string' && /^https?:\/\//.test(status.portalUrl) ? status.portalUrl : '';
    const link = q('[data-integration-portal="workshop"]');
    if (link) {
      if (url) link.href = url; else link.removeAttribute('href');
      link.hidden = !url;
    }
    const words = WORKSHOP_SIGNIN[status?.signIn];
    if (words) {
      const decision = q('[data-integration-decision="workshop"]'), summary = q('[data-integration-summary="workshop"]');
      if (decision) decision.textContent = words[0];
      if (summary) summary.textContent = words[1];
    }
    workshopPrinter(status?.printer);
    const code = q('[data-workshop-code]');
    if (code && status) {
      const on = status.codeAccess === true;
      code.hidden = false;
      q('[data-workshop-code-on]').hidden = !on;
      q('[data-workshop-code-off]').hidden = on;
      if (!on) hideCode();
    }
    const board = boardName(status?.board);
    updateService('workshop', !status ? { state: 'NEUTRAL', label: 'Status unavailable' }
      : !url ? { state: 'NEUTRAL', label: 'Address not set up' }
        : status.online ? { state: 'HEALTHY', label: board ? `Online · ${board}` : status.signIn ? 'Online · sign-in on' : 'Online' }
          : { state: 'NEUTRAL', label: 'Not answering' }, status && !url ? null : { at, answered: status?.online === true });
  }

  // #status?card=workshop, or the old #integrations?card=workshop (a link to the Workshop display's card) brings that card into view.
  function showCard() {
    const id = window.LocalAIRouter?.current().query.get('card');
    const card = id && q(`#ux-int-v2-${CSS.escape(id)}`)?.closest('.ux-int-card');
    if (!card) return;
    card.tabIndex = -1;
    card.scrollIntoView({ block: 'center' });
    card.focus({ preventScroll: true });
  }

  async function loadStatus() {
    if (loadStatus.pending) return loadStatus.pending;
    const task = (async () => {
      const note = q('#uxIntegrationStatusSummaryV2');
      const section = q('#statusConnections');
      if (note) note.textContent = 'Checking connections…';
      section?.setAttribute('aria-busy', 'true');
      try {
        // Each check gives up after 8 s, so one slow bridge (GridCraft on the host) can't leave the page on "Checking…".
        const timed = () => (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined);
        // When each answer (or failure) came back: the time shown on that service's card.
        const at = {};
        const done = key => () => { at[key] = new Date(); };
        const results = await Promise.allSettled([
          fetch('/api/status', { cache: 'no-store', signal: timed() }).finally(done('status')),
          fetch('/api/gridcraft/health', { cache: 'no-store', signal: timed() }).finally(done('gridcraft')),
          fetch('/api/artcraft/status', { cache: 'no-store', signal: timed() }).finally(done('artcraft')),
          fetch('/api/workshop/status', { cache: 'no-store', signal: timed() }).finally(done('workshop'))
        ]);
        updateWorkshop(results[3].status === 'fulfilled' && results[3].value.ok ? await results[3].value.json().catch(() => null) : null, at.workshop);
        const artcraft = results[2].status === 'fulfilled' ? await results[2].value.json().catch(() => null) : null;
        updateService('artcraft', !artcraft?.ok ? { state: 'NEUTRAL', label: 'Windows computer not answering' }
          : artcraft.running ? { state: 'HEALTHY', label: `Open now${artcraft.version ? ` · ${artcraft.version}` : ''}` }
            : artcraft.installed ? { state: 'NEUTRAL', label: `Installed, not open${artcraft.version ? ` · ${artcraft.version}` : ''}` }
              : { state: 'DOWN', label: 'Not installed' }, { at: at.artcraft, answered: artcraft?.ok === true });
        const gridcraft = results[1].status === 'fulfilled' ? await results[1].value.json().catch(() => null) : null;
        updateService('gridcraft', gridcraft?.ok
          ? { state: gridcraft.gridcraftConnected ? 'HEALTHY' : 'DEGRADED' }
          : { state: 'DOWN', displayState: 'OPTIONAL_OFFLINE' }, { at: at.gridcraft, answered: gridcraft?.ok === true });
        let status = null;
        if (results[0].status === 'fulfilled' && results[0].value.ok) status = await results[0].value.json();

        const services = Array.isArray(status?.services) ? status.services : [];
        // n8n and ComfyUI carry the time the appliance itself asked them (checkedAt); a probe that failed to connect
        // still has one. No such time (an older server, or no status at all) shows nothing rather than a guess.
        for (const name of ['n8n', 'comfy']) {
          const service = services.find(x => x.name === name), when = service?.checkedAt ? new Date(service.checkedAt) : status ? null : at.status;
          updateService(name, service, { at: when, answered: service?.statusCode != null });
        }

        // Each card carries its own live line; this one says when they were read, or that none could be.
        if (note) note.textContent = results.some(r => r.status === 'fulfilled' && r.value.ok)
          ? `Checked ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
          : 'Live status is unavailable; what each service is for is unchanged.';
      } catch {
        if (note) note.textContent = 'Could not check the connections. Try Check again.';
      } finally {
        section?.setAttribute('aria-busy', 'false');
      }
    })();
    loadStatus.pending = task;
    try { return await task; }
    finally { loadStatus.pending = null; }
  }

  function mount() {
    const status = q('#status');
    if (!status) return false;
    let section = q('#statusConnections', status);
    if (section?.dataset.integrationV2 === 'true') return true;
    // Connections is part of Status (9 Nov): its cards sit under the Services list, before "Open in Pi Hub Health".
    if (!section) {
      section = document.createElement('section');
      section.id = 'statusConnections';
      section.className = 'ui-section status-connections';
      section.setAttribute('aria-labelledby', 'statusConnectionsTitle');
      (q('#serviceList', status)?.closest('.ui-section') || q('.ui-page__head', status))?.after(section);
    }
    section.dataset.integrationV2 = 'true';
    section.innerHTML = `
      <div class="section-head ux-int-section-head"><div><h2 id="statusConnectionsTitle">What each one does</h2><p class="ui-section__note">What Local AI connects to, how each one is doing, and what each one is for.</p></div></div>
      <p id="uxIntegrationStatusSummaryV2" class="ux-int-checked" role="status" aria-live="polite">Checking connections…</p>
      <div id="uxIntegrationCardsV2" class="ux-int-grid"></div>
      <details class="ux-int-about"><summary>How services are chosen</summary><div class="card ux-int-policy"><div><h2>What gets built in</h2></div><div class="ux-int-policy-grid"><div><strong>1. On this computer first</strong><span>Ollama, n8n and ComfyUI do the work by default, so nothing leaves your network.</span></div><div><strong>2. One service per job</strong><span>No second chat, automation or image service that would split your history in two.</span></div><div><strong>3. A connection has to be worth it</strong><span>Penpot and Obsidian would share real designs and notes with Local AI, not just open another tab.</span></div><div><strong>4. The cloud only when you choose it</strong><span>Accounts and uploads to outside services happen only when you set them up yourself.</span></div></div></div>
      <div class="card ux-int-research"><div><h2>Safeguards</h2></div><div class="ux-int-research-grid"><div><strong>n8n security check</strong><span>Run it after you connect an account, add a community add-on or a public webhook. It checks accounts, data, files and add-ons.</span><a data-external="true" href="https://docs.n8n.io/hosting/securing/security-audit/" target="_blank" rel="noopener noreferrer" aria-label="n8n security check guidance (opens external site)">Official guidance ↗</a></div><div><strong>ComfyUI add-ons</strong><span>Some add-ons only work in ComfyUI's own window, not when Local AI asks for an image. Check before you rely on one.</span><a data-external="true" href="https://docs.comfy.org/custom-nodes/overview" target="_blank" rel="noopener noreferrer" aria-label="ComfyUI add-on guidance (opens external site)">Add-on guidance ↗</a></div><div><strong>Penpot on your own server</strong><span>Penpot can run at home and let Local AI read and update designs. Its access key is a password and never goes into the page.</span><a data-external="true" href="https://help.penpot.app/mcp/" target="_blank" rel="noopener noreferrer" aria-label="Penpot connection guidance (opens external site)">Penpot guide ↗</a></div></div></div>
      <div class="card ux-int-next"><div><h2>Planned next</h2></div><div class="ux-int-next-grid"><div><b>Shipped</b><strong>Live n8n and ComfyUI health</strong><span>This page checks both every time you open it.</span></div><div><b>Next</b><strong>Video and talking portraits</strong><span>Show Stable Video Diffusion and SadTalker as ready once their models are installed in ComfyUI.</span></div><div><b>Next</b><strong>Obsidian notes as Sources</strong><span>Pick a notes folder and add its files to a project's Sources, each with where it came from.</span></div><div><b>Opt-in</b><strong>Penpot connection</strong><span>Connect your own Penpot without its access key ever reaching the browser.</span></div></div></div>
      </details>
      <details class="ux-int-reviewed"><summary>Reviewed alternatives <span>${ALTERNATIVES.length} services kept out on purpose</span></summary><div class="section-head ux-int-section-head"><div><h2>Reviewed, not added</h2><p>Some are useful on their own, but none earns a place inside Local AI today.</p></div></div><div id="uxIntegrationAlternativesV2" class="ux-int-table"></div></details>`;

    renderCards();
    renderAlternatives();
    // Status's one "Check again" reads the cards too.
    q('#statusRetryBtn')?.addEventListener('click', loadStatus);
    loadStatus();
    if (status.classList.contains('active')) window.setTimeout(showCard, 0);

    const observer = new MutationObserver(() => {
      if (status.classList.contains('active')) { window.setTimeout(loadStatus, 75); window.setTimeout(showCard, 0); } else hideCode();
    });
    observer.observe(status, { attributes: true, attributeFilter: ['class'] });
    return true;
  }

  function init() {
    if (mount()) return;
    const observer = new MutationObserver(() => {
      if (mount()) observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();

// ==== execution-runtime.js (was loaded at runtime) ====
(() => {
  'use strict';

  const state = { inerted: [], opener: null, runs: [], selectedId: null, timer: 0, loading: false, drawerSig: '', projects: null, viewError: '', fetched: null, gap: '', pending: null, inApp: false, closing: false };
  const KINDS = { chat: ['Chat', 'compose'], prompt: ['Past work', 'history'], research: ['Research', 'globe'], image: ['Image', 'image'], agent: ['Mission', 'automate'], automation: ['Automation', 'refresh'], engineering: ['Change', 'build'] };
  // Home starts a run by mode name; a run not yet reported is labelled by the kind that mode becomes.
  const MODE_KINDS = { ask: 'chat', create: 'image', mission: 'agent', history: 'prompt' };
  const kindOf = (kind) => MODE_KINDS[kind] || kind;
  const kindLabel = (kind) => (KINDS[kindOf(kind)] || ['Run'])[0];
  const lookup = (id) => state.runs.find((item) => item.id === id) || (state.fetched?.id === id ? state.fetched : null);
  const ACTIVE = new Set(['queued', 'running', 'streaming', 'awaiting_approval']);

  function el(id) { return document.getElementById(id); }
  function active(run) { return ACTIVE.has(run?.status); }
  function safeDate(value) {
    const date = new Date(value || 0);
    return Number.isFinite(date.getTime()) ? date : null;
  }
  function statusLabel(status) {
    return ({ queued: 'Queued', running: 'Running', streaming: 'Streaming', awaiting_approval: 'Awaiting approval', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled' })[status] || status || 'Unknown';
  }
  // A time the run view shows: a missing or invalid one is a dash, never the 1969 epoch.
  function shownDate(value) { return value ? (safeDate(value)?.toLocaleString() || '—') : '—'; }
  function outputText(value) {
    if (value === null || value === undefined || value === '') return '';
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value, null, 2); } catch { return String(value); }
  }
  function drawerSignature(run) {
    return run ? [run.id, run.status, run.updatedAt, run.progress, outputText(run.output).length, run.error || '', run.pinned ? 1 : 0, run.kept ? 1 : 0, run.projectId || '', run.card?.approval?.id || '', Array.isArray(run.events) ? run.events.length : 0].join('|') : '';
  }


  function activateRunsView() {
    const view = el('runs');
    if (!view) return;
    if (window.LocalAIRouter?.open) { window.LocalAIRouter.open('runs'); window.scrollTo({ top: 0, behavior: 'auto' }); return; }   // a person opened it: Back returns
    document.querySelectorAll('.view').forEach((item) => item.classList.toggle('active', item === view));
    document.querySelectorAll('.navbtn[data-view]').forEach((item) => item.classList.toggle('active', item.dataset.view === 'runs'));
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  function ensureSurface() {
    const main = document.querySelector('main');
    if (!main) return;

    if (!el('runs')) {
      const section = document.createElement('section');
      section.id = 'runs';
      section.className = 'view';
      section.innerHTML = `
        <div class="topbar"><div><h1>Runs</h1><p class="sub">Every run: chats, images, missions, automations and changes.</p></div><button id="runsRefresh" type="button" class="btn-outline">Refresh</button></div>
        <div id="runMetrics" class="run-summary-grid"></div>
        <div class="card" style="margin-top:12px"><div class="section-head"><div><h2>All runs</h2><p>Open a run to see what happened, its result, and to cancel or retry it.</p></div></div><div id="runList" class="run-list"><div class="empty-state">Loading runs…</div></div></div>`;
      main.appendChild(section);
      el('runsRefresh')?.addEventListener('click', () => loadRuns(true));
    }

    if (!document.querySelector('.navbtn[data-view="runs"]')) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'navbtn';
      button.dataset.view = 'runs';
      button.textContent = 'Runs';
      button.addEventListener('click', () => { activateRunsView(); loadRuns(true); });
      const activityButton = document.querySelector('.navbtn[data-view="activity"]');
      if (activityButton?.parentElement) activityButton.parentElement.insertBefore(button, activityButton);
      else document.querySelector('nav')?.appendChild(button);
    }

    if (!el('homeRunCenter')) {
      const home = el('home');
      if (home) {
        const panel = document.createElement('section');
        panel.id = 'homeRunCenter';
        panel.className = 'card home-run-center';
        panel.hidden = true;
        panel.innerHTML = '<div class="section-head"><div><h2>Runs</h2><p id="homeRunSummary">Checking what is running…</p></div><button id="homeRunsOpen" type="button" class="btn-outline">View runs</button></div><div id="homeRunList" class="run-list"></div>';
        const attention = el('truthAttention');
        if (attention?.parentNode === home) attention.insertAdjacentElement('afterend', panel);
        else home.prepend(panel);
        el('homeRunsOpen')?.addEventListener('click', () => { activateRunsView(); loadRuns(true); });
      }
    }

    if (!el('runDrawerBackdrop')) {
      const backdrop = document.createElement('div');
      backdrop.id = 'runDrawerBackdrop';
      backdrop.className = 'run-drawer-backdrop';
      backdrop.setAttribute('aria-hidden', 'true');
      backdrop.innerHTML = '<div id="runDrawer" class="run-drawer" role="dialog" aria-modal="true" aria-labelledby="runDrawerTitle"></div><dialog id="runDetailsSheet" class="run-details-sheet" aria-labelledby="runDetailsTitle"></dialog><div id="runLiveRegion" class="run-live-region" aria-live="polite"></div>';
      document.body.appendChild(backdrop);
      backdrop.addEventListener('click', (event) => { if (event.target === backdrop) closeRunView(); });
      const dlg = el('runDetailsSheet');
      dlg.addEventListener('click', (event) => { if (event.target === dlg) dlg.close(); });   // the dimmed area outside the sheet
      document.addEventListener('click', (event) => { if (!event.target.closest?.('.run-menu, #runMoreBtn')) closeMenu(); });
    }
  }

  // Every run is one shared card (components.js); clicking it or its action opens the run view.
  function makeRunRow(run) {
    return window.LocalAIUI.runCard(run, { onOpen: (item) => openRun(item.id) });
  }

  function render() {
    ensureSurface();
    const runs = state.runs;
    const activeRuns = runs.filter(active);
    const failed = runs.filter((run) => run.status === 'failed');
    const completed = runs.filter((run) => run.status === 'completed');
    const awaiting = runs.filter((run) => run.status === 'awaiting_approval');

    const metrics = el('runMetrics');
    if (metrics) {
      metrics.innerHTML = `<div class="run-metric"><b>${activeRuns.length}</b><span>Active</span></div><div class="run-metric"><b>${awaiting.length}</b><span>Awaiting approval</span></div><div class="run-metric"><b>${failed.length}</b><span>Failed in history</span></div><div class="run-metric"><b>${completed.length}</b><span>Completed in history</span></div>`;
    }

    const list = el('runList');
    if (list) {
      list.replaceChildren();
      if (!runs.length) list.innerHTML = '<div class="empty-state">No runs yet.</div>';
      else runs.forEach((run) => list.appendChild(makeRunRow(run)));
    }

    const homeList = el('homeRunList');
    const homeSummary = el('homeRunSummary');
    if (homeList && homeSummary) {
      homeList.replaceChildren();
      // Home shows only live or waiting runs; finished ones are already listed under Recent work and in System › Runs.
      const visible = [...activeRuns, ...awaiting.filter((run) => !activeRuns.includes(run))].slice(0, 4);
      const panel = el('homeRunCenter');
      if (panel) panel.hidden = !visible.length;
      homeSummary.textContent = activeRuns.length
        ? `${activeRuns.length} ${activeRuns.length === 1 ? 'run is' : 'runs are'} active now.`
        : `${awaiting.length} ${awaiting.length === 1 ? 'run is' : 'runs are'} waiting for approval.`;
      visible.forEach((run) => homeList.appendChild(makeRunRow(run)));
    }

    if (state.fetched && state.fetched.id === state.selectedId) {   // a run older than the list: keep it fresh on its own
      if (runs.some((run) => run.id === state.fetched.id)) state.fetched = null;
      else if (active(state.fetched)) fetchRun(state.selectedId, true);
    }
    if (state.selectedId && el('runDrawerBackdrop')?.classList.contains('show') && !state.gap && !state.pending && drawerSignature(lookup(state.selectedId)) !== state.drawerSig) renderDrawer(state.selectedId);
  }

  function iconBtn(name, label, id) {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'icon-btn'; b.setAttribute('aria-label', label); if (id) b.id = id;
    b.innerHTML = window.LocalAIKit?.icon(name) || ''; return b;
  }
  // Header: Back, title, subtitle, and (for a loaded run) Details and More.
  function viewHead(title, sub, run) {
    const head = document.createElement('div'); head.className = 'run-drawer-head';
    const back = iconBtn('chevron-left', 'Back'); back.addEventListener('click', closeRunView);
    const copy = document.createElement('div'); copy.className = 'run-drawer-copy';
    const t = document.createElement('h2'); t.id = 'runDrawerTitle'; t.className = 'run-drawer-title'; t.textContent = title; t.title = title;   // desktops: the full text is on hover
    // Phones clamp it to two lines and have no hover: a tap opens the whole title, a second one folds it. It stays a plain
    // heading (a heading can't also be a button); the clamp is visual, so screen readers always read the whole title.
    if (matchMedia('(max-width:760px)').matches) t.addEventListener('click', () => t.classList.toggle('is-open'));
    const s = document.createElement('div'); s.className = 'run-drawer-sub'; if (typeof sub === 'string') s.textContent = sub; else s.append(...sub);
    copy.append(t, s); head.append(back, copy);
    if (run) {
      // ☆ Keep: Library holds only what you keep (owner decision, 18 Oct). A chat or research run says whether it is kept.
      if (typeof run.kept === 'boolean') head.appendChild(keepButton(run));
      const info = iconBtn('info', 'Details', 'runDetailsBtn'); info.addEventListener('click', openDetails);
      const more = iconBtn('more', 'More', 'runMoreBtn'); more.setAttribute('aria-haspopup', 'menu'); more.setAttribute('aria-expanded', 'false');
      const menu = document.createElement('div'); menu.className = 'run-menu'; menu.setAttribute('role', 'menu'); menu.hidden = true;
      const item = (label, ok, fn) => { const b = document.createElement('button'); b.type = 'button'; b.setAttribute('role', 'menuitem'); b.textContent = label; b.disabled = !ok; b.addEventListener('click', () => { closeMenu(); fn(b); }); return b; };
      menu.append(item('Cancel run', !!run.cancellable && active(run), (b) => cancelRun(run.id, b)), item('Try again', !!run.retryable, (b) => retryRun(run.id, b)));
      more.addEventListener('click', () => { const open = menu.hidden; closeMenu(); if (open) { menu.hidden = false; more.setAttribute('aria-expanded', 'true'); menu.querySelector('button:not(:disabled)')?.focus(); } });
      head.append(info, more, menu);
    }
    return head;
  }
  function closeMenu() { const m = document.querySelector('.run-menu'); if (m && !m.hidden) { m.hidden = true; el('runMoreBtn')?.setAttribute('aria-expanded', 'false'); return true; } return false; }
  function stateBlock(kind, lines) {   // a centred message: Starting…, Loading…, not available
    const box = document.createElement('div'); box.className = 'run-view-state';
    const ico = document.createElement('span'); ico.className = 'run-view-state__icon'; ico.innerHTML = window.LocalAIKit?.icon(kind) || ''; box.appendChild(ico);
    lines.forEach((node) => box.appendChild(node)); return box;
  }
  const textNode = (cls, text) => { const d = document.createElement('div'); d.className = cls; d.textContent = text; return d; };

  function renderDrawer(runId = state.selectedId) {
    const drawer = el('runDrawer');
    if (!drawer) return;
    const run = lookup(runId);
    // A body that can update in place keeps its slot while the same run is re-rendered; scroll and focus stay where they were.
    const kind = run ? (run.card?.kind || run.type) : '', prev = state.body, upd = window.LocalAIUI.runBodyUpdateFor?.(kind);
    const keep = !!(run && prev && prev.runId === run.id && prev.kind === kind && upd && prev.slot.isConnected && drawer.contains(prev.slot));
    const keepTop = drawer.scrollTop, focused = keep && prev.slot.contains(document.activeElement) ? document.activeElement : null;
    const lost = focusSpot();   // the header and sections are rebuilt: remember what had focus so its equivalent gets it back
    if (keep) prev.slot.remove(); else { window.LocalAIRunBodies?.release?.(); state.body = null; }   // a body that borrowed page elements gives them back before the view is rebuilt
    drawer.replaceChildren();
    el('runDetailsSheet').replaceChildren();
    state.drawerSig = drawerSignature(run);
    if (!run) { renderGap(drawer); if (lost) refocus(lost); return; }   // Starting…/Loading… is rebuilt too (the router re-renders it): keep focus in the view
    const card = run.card, kit = window.LocalAIKit;
    // The header names the project only once the run is filed in one (E2): an unfiled run says nothing about it.
    const sub = [kindLabel(card?.kind || run.type)];
    if (run.projectId) {
      const project = document.createElement('span'); project.className = 'run-view-project';
      project.textContent = !state.projects ? 'Filed' : (state.projects.find((p) => p.id === run.projectId)?.name || 'Project removed');
      sub.push(' · ', project);
    }
    const runTitle = run.threadTitle || run.title || 'Untitled run';   // a conversation keeps its first message as its name
    drawer.appendChild(viewHead(runTitle, sub, run));
    document.title = `${runTitle} · Local AI`;   // browser history names the run (E8); showView sets the page's title back

    // Status badge, then a progress bar while the run is live.
    const vh = document.createElement('div'); vh.className = 'run-view-head';
    const badge = card?.badge || kit?.statusBadge(run.status) || { label: statusLabel(run.status), tone: 'neutral' };
    const chip = document.createElement('span'); chip.className = `badge badge--${badge.tone}`; chip.textContent = badge.label;
    vh.appendChild(chip);
    { const route = window.LocalAIRunBodies?.routeText?.(run); if (route) { const s = document.createElement('span'); s.className = 'run-route'; s.textContent = route; vh.appendChild(s); } }
    drawer.appendChild(vh);
    if (active(run)) {
      const pct = Math.max(0, Math.min(100, Number(run.progress) || 0));
      const bar = document.createElement('div'); bar.className = 'run-card__bar run-view-bar'; bar.setAttribute('role', 'progressbar'); bar.setAttribute('aria-label', 'Progress');
      bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', '100'); bar.setAttribute('aria-valuenow', String(pct));
      const fill = document.createElement('span'); fill.style.setProperty('--progress', `${pct}%`); bar.appendChild(fill); drawer.appendChild(bar);
    }
    if (state.viewError) drawer.appendChild(errorBox());
    if (card?.approval) drawer.appendChild(approvalBar(card.approval));

    if (run.summary) appendSection(drawer, 'Summary', run.summary);
    if (run.error) appendSection(drawer, 'Error', run.error);
    // The kind body slot: a body registered for this kind owns it; otherwise the Output block.
    const mount = window.LocalAIUI.runBodyFor(kind);
    if (mount) {
      let slot = null;
      if (keep) { let ok = false; try { ok = upd(run, prev.slot) !== false; } catch {} if (ok) { slot = prev.slot; drawer.appendChild(slot); if (focused?.isConnected) focused.focus({ preventScroll: true }); } else { window.LocalAIRunBodies?.release?.(); state.body = null; } }
      if (!slot) {
        slot = document.createElement('section'); slot.className = 'run-section run-body';
        try { mount(run, slot); } catch (error) { slot.textContent = `This run's details could not be shown: ${error.message}`; }
        drawer.appendChild(slot);
      }
      state.body = { runId: run.id, kind, slot };
    } else {
      const output = outputText(run.output);
      if (output) appendSection(drawer, 'Output', output, true);
    }
    fillDetails(run);
    if (keep) drawer.scrollTop = keepTop;
    if (lost) refocus(lost);
  }
  // Focus that survives a rebuild: describe the focused control inside the run view or its sheet, then find its equivalent (id, label, text) in the new content.
  function focusSpot() {
    const a = document.activeElement, box = a && (a.closest('#runDetailsSheet') || a.closest('#runDrawer'));
    if (!box || a === box) return null;
    return { sheet: box.id === 'runDetailsSheet', id: a.id, label: a.getAttribute('aria-label') || '', text: a.textContent.trim(), tag: a.tagName };
  }
  function refocus(spot) {
    if (document.activeElement?.closest?.('#runDrawer, #runDetailsSheet')) return;
    const box = el(spot.sheet && el('runDetailsSheet').open ? 'runDetailsSheet' : 'runDrawer'), all = [...box.querySelectorAll('button, a[href], input, select, textarea, [tabindex]')];
    const to = (spot.id && all.find((n) => n.id === spot.id)) || (spot.label && all.find((n) => n.getAttribute('aria-label') === spot.label)) || (spot.text && all.find((n) => n.tagName === spot.tag && n.textContent.trim() === spot.text)) || all.find((n) => !n.disabled && !n.hidden) || box;
    if (to === box) box.tabIndex = -1;
    to.focus({ preventScroll: true });
  }
  // The page behind a run view is inert (out of the Tab order and hidden from screen readers) while it is open.
  function setInert(on) {
    if (on) { state.inerted = [...document.body.children].filter((n) => !n.inert && n.id !== 'runDrawerBackdrop' && !/^(SCRIPT|STYLE|LINK|SVG|DIALOG|TEMPLATE)$/i.test(n.tagName) && !n.matches('[aria-live], [role="status"], [role="alert"]')); state.inerted.forEach((n) => { n.inert = true; }); }
    else { (state.inerted || []).forEach((n) => { n.inert = false; }); state.inerted = []; }
  }
  // Tab and Shift+Tab cycle inside the top layer: an ask sheet, else the ⓘ sheet, else the run view.
  function trapTab(event) {
    if (event.key !== 'Tab' || !el('runDrawerBackdrop')?.classList.contains('show')) return;
    const box = document.querySelector('dialog.ask-sheet[open]') || (el('runDetailsSheet')?.open ? el('runDetailsSheet') : el('runDrawer'));
    const items = [...box.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter((n) => !n.disabled && !n.closest('[hidden], [inert]') && n.getClientRects().length);
    const a = document.activeElement;
    if (!items.length) { event.preventDefault(); return; }
    if (!box.contains(a)) { event.preventDefault(); items[event.shiftKey ? items.length - 1 : 0].focus(); }
    else if (event.shiftKey && a === items[0]) { event.preventDefault(); items[items.length - 1].focus(); }
    else if (!event.shiftKey && a === items[items.length - 1]) { event.preventDefault(); items[0].focus(); }
  }
  // Closing returns focus to what opened the run (or that run's row, or the page heading) once the page behind has settled.
  function restoreFocus(opener) {
    const ok = () => document.activeElement && document.activeElement !== document.body && !document.activeElement.closest('#runDrawerBackdrop');
    if (ok()) return;   // page-change code already placed focus
    const shown = (n) => n && n.isConnected && n.getClientRects().length;
    const row = opener.runId && [...document.querySelectorAll('[data-run-id]')].filter((n) => !n.closest('#runDrawerBackdrop') && shown(n)).find((n) => n.dataset.runId === opener.runId);
    const to = shown(opener.el) ? opener.el : row && (row.querySelector('button') || row);
    if (to) { if (!to.matches('button, [href], input, select, textarea, [tabindex]')) to.tabIndex = -1; to.focus(); }
    if (ok()) return;
    const h = [...document.querySelectorAll('h1')].find(shown) || document.querySelector('main, [role="main"]');
    if (h) { h.tabIndex = -1; h.focus(); }
  }
  function errorBox() { const err = document.createElement('div'); err.className = 'run-view-error'; err.setAttribute('role', 'alert'); err.textContent = state.viewError; return err; }

  // Not a loaded run: Starting… (a run being created), Loading…, or why there is nothing to show.
  const pendingText = (p) => `Creating your image… ${Math.floor((Date.now() - p.startedAt) / 1000)} s`;
  function renderGap(drawer) {
    const p = state.pending;
    if (p && !state.gap) {
      drawer.appendChild(viewHead(p.title || 'New run', kindLabel(p.kind)));
      if (p.error) {
        const msg = textNode('status-error', p.error); msg.setAttribute('role', 'alert');
        const btn = (label, fn) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'btn-outline'; b.textContent = label; b.addEventListener('click', fn); return b; };
        // What to do next: send it again, see why the model isn't answering, or leave it.
        const actions = document.createElement('div'); actions.className = 'run-view-state__actions';
        if (typeof p.retry === 'function') actions.appendChild(btn('Try again', () => { const again = p.retry; state.pending = null; Promise.resolve().then(again).catch(() => {}); }));
        if (/\bmodel\b/i.test(p.error)) actions.appendChild(btn('Open Models', () => window.LocalAIRouter?.go('#models')));   // the router closes the run view, as Open Work does
        actions.appendChild(btn('Close', closeRunView));
        drawer.appendChild(stateBlock((KINDS[kindOf(p.kind)] || [0, 'system'])[1], [msg, actions]));
      } else {
        const spin = document.createElement('span'); spin.className = 'run-spinner'; spin.setAttribute('aria-hidden', 'true');
        // An image is drawn before its run is reported, so its wait is shown honestly: a label and the seconds so far.
        const text = textNode('run-view-state__text', p.kind === 'create' ? pendingText(p) : 'Starting…'); text.setAttribute('role', 'status');
        drawer.appendChild(stateBlock((KINDS[kindOf(p.kind)] || [0, 'system'])[1], [spin, text]));
      }
      return;
    }
    drawer.appendChild(viewHead('Run', ''));
    if (state.gap === 'missing') {
      const open = document.createElement('button'); open.type = 'button'; open.className = 'btn-outline'; open.textContent = 'Open Work'; open.addEventListener('click', () => window.LocalAIRouter?.go('#work'));
      drawer.appendChild(stateBlock('work', [textNode('run-view-state__text', 'This run is no longer available'), open]));
    } else if (state.gap === 'error') {
      const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'btn-outline'; retry.textContent = 'Try again'; retry.addEventListener('click', () => routeRun(state.selectedId));
      drawer.appendChild(stateBlock('work', [textNode('run-view-state__text', 'This run could not be loaded.'), retry]));
    } else {
      const spin = document.createElement('span'); spin.className = 'run-spinner'; spin.setAttribute('aria-hidden', 'true');
      const text = textNode('run-view-state__text', 'Loading…'); text.setAttribute('role', 'status');
      drawer.appendChild(stateBlock('work', [spin, text]));
    }
  }

  // The ⓘ sheet: Pin, File…, the details grid and the Timeline.
  function fillDetails(run) {
    const sheet = el('runDetailsSheet'), box = document.createElement('div'); box.className = 'run-details-sheet__body';
    const head = document.createElement('div'); head.className = 'run-details-sheet__head';
    const h = document.createElement('h2'); h.id = 'runDetailsTitle'; h.textContent = 'Details';
    const x = iconBtn('x', 'Close details'); x.addEventListener('click', () => sheet.close());
    head.append(h, x); box.appendChild(head);
    if (state.viewError) box.appendChild(errorBox());
    const acts = document.createElement('div'); acts.className = 'run-view-head';
    if (String(run.id).startsWith('legacy-')) {
      const note = document.createElement('span'); note.className = 'run-view-project'; note.textContent = 'Managed on its own page'; acts.appendChild(note);
    } else {
      const pin = document.createElement('button'); pin.type = 'button'; pin.className = 'btn-outline run-act';
      pin.textContent = run.pinned ? 'Unpin' : 'Pin'; pin.setAttribute('aria-pressed', String(!!run.pinned));
      pin.addEventListener('click', () => updateRun(run, { pinned: !run.pinned }, run.pinned ? 'Run unpinned.' : 'Run pinned.'));
      const file = document.createElement('button'); file.type = 'button'; file.className = 'btn-outline run-act'; file.textContent = 'File…';
      file.addEventListener('click', () => fileRun(run));
      // Delete takes the whole conversation (every turn) out of Work and Library; Undo is in the toast.
      const del = document.createElement('button'); del.type = 'button'; del.className = 'btn-danger run-act'; del.textContent = 'Delete';
      del.addEventListener('click', () => deleteRun(run, del));
      acts.append(pin, file, del);
    }
    box.appendChild(acts);
    const details = document.createElement('div');
    details.className = 'run-detail-grid';
    const values = [
      ['Status', statusLabel(run.status)], ['Progress', `${Math.max(0, Math.min(100, Number(run.progress) || 0))}%`],
      ['Started', shownDate(run.startedAt)], ['Finished', shownDate(run.finishedAt)],
      ['Try', String(run.attempt || 1)], ['Retry of', run.retryOf || '—'], ['Run ID', run.id]
    ];
    values.forEach(([label, value]) => {
      const cell = document.createElement('div'); cell.className = 'run-detail';
      const key = document.createElement('span'); key.textContent = label;
      const text = document.createElement('b'); text.textContent = value;
      cell.append(key, text); details.appendChild(cell);
    });
    box.appendChild(details);

    if (Array.isArray(run.events) && run.events.length) {
      const section = document.createElement('section'); section.className = 'run-section';
      const heading = document.createElement('h3'); heading.textContent = 'Timeline'; section.appendChild(heading);
      const timeline = document.createElement('div'); timeline.className = 'run-timeline';
      run.events.forEach((event) => {
        const row = document.createElement('div'); row.className = 'run-event';
        const marker = document.createElement('span'); marker.className = 'run-event-marker';
        const text = document.createElement('div');
        const detail = document.createElement('div'); detail.className = 'run-event-detail'; detail.textContent = event.detail || statusLabel(event.status);
        const time = document.createElement('div'); time.className = 'run-event-time'; time.textContent = shownDate(event.at);
        text.append(detail, time); row.append(marker, text); timeline.appendChild(row);
      });
      section.appendChild(timeline); box.appendChild(section);
    }
    sheet.appendChild(box);
  }
  function openDetails() {
    const sheet = el('runDetailsSheet'); if (!sheet || sheet.open || !sheet.childElementCount) return;
    const release = window.LocalAIUI.showSheet(sheet, (reopened) => { if (state.detailsRelease === release) state.detailsRelease = null; if (!reopened && state.selectedId) el('runDetailsBtn')?.focus(); });
    state.detailsRelease = release; sheet.querySelector('button')?.focus();
  }

  // Approve and Reject only record a decision, so they are plain confirms (no typed word), whatever the risk.
  function approvalBar(approval) {
    const bar = document.createElement('section'); bar.className = 'run-approval'; bar.setAttribute('aria-label', 'Approval needed');
    const head = document.createElement('div'); head.className = 'run-approval__title'; head.textContent = approval.title || 'Approval needed';
    const tone = { high: 'bad', medium: 'attention' }[approval.risk] || 'neutral';
    const risk = document.createElement('span'); risk.className = `badge badge--${tone}`; risk.textContent = `${approval.risk ? approval.risk[0].toUpperCase() + approval.risk.slice(1) : 'Unknown'} risk`;
    const top = document.createElement('div'); top.className = 'run-view-head'; top.style.marginTop = '0'; top.append(head, risk);
    bar.appendChild(top);
    if (approval.detail) { const d = document.createElement('div'); d.className = 'run-approval__detail'; d.textContent = approval.detail; bar.appendChild(d); }
    const row = document.createElement('div'); row.className = 'run-approval__actions';
    [['Approve', 'approved', 'btn-primary', 'This records your decision.'], ['Reject', 'rejected', 'btn-outline', 'This records your decision. The change stays unapplied.']].forEach(([label, decision, cls, effect]) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = cls; b.textContent = label;
      b.addEventListener('click', async () => {
        const answer = await window.LocalAIUI.ask({ title: `${label} “${approval.title || 'this request'}”?`, effect, confirmLabel: label, tone: 'default' });
        if (!answer.ok) return;
        b.disabled = true;
        try { await post('/api/approvals/decide', { id: approval.id, decision }); el('runLiveRegion').textContent = decision === 'approved' ? 'Approved.' : 'Rejected.'; await loadRuns(true); }
        catch (error) { viewFail(`Could not record the decision: ${error.message}`); b.disabled = false; }
      });
      row.appendChild(b);
    });
    bar.appendChild(row);
    return bar;
  }

  // Errors show in the run view (and are announced); the next successful action or opening a run clears them.
  function viewFail(message) {
    state.viewError = message; el('runLiveRegion').textContent = message;
    if (state.selectedId && lookup(state.selectedId)) renderDrawer(state.selectedId);
  }
  // The projects list is fetched when a run view opens and again before filing, so a filed run shows its project's name.
  async function loadProjects() {
    try { state.projects = (await window.LocalAIUI.fetchJson('/api/projects')).items || []; return true; } catch { return false; }
  }

  // Pin or file a run. The server answers {item}; keep the list's card and show the change right away.
  async function updateRun(run, patch, done) {
    try {
      const { item } = await post('/api/runs/update', { id: run.id, ...patch });
      const i = state.runs.findIndex((r) => r.id === run.id);
      if (i >= 0) state.runs[i] = { ...state.runs[i], ...item, card: state.runs[i].card };
      state.viewError = ''; el('runLiveRegion').textContent = done;
      render(); if (state.selectedId === run.id) renderDrawer(run.id);
    } catch (error) { viewFail(`Could not update the run: ${error.message}`); }
  }

  function keepButton(run) {
    const b = document.createElement('button'); b.type = 'button'; b.id = 'runKeepBtn'; b.className = 'btn-outline run-keep';
    b.textContent = run.kept ? '★ Kept' : '☆ Keep'; b.setAttribute('aria-pressed', String(!!run.kept));
    b.title = run.kept ? 'In your Library. Tap to take it out; it stays in Work.' : 'Keep this conversation in your Library';
    b.addEventListener('click', () => keepRun(run, !run.kept, b));
    return b;
  }
  // Keep or un-keep the run's whole conversation. Un-keep takes it out of Library only; the runs stay in Work.
  async function keepRun(run, kept, button) {
    if (button) button.disabled = true;
    try {
      await post('/api/library/keep', { runId: run.id, kept });
      state.runs = state.runs.map((r) => ((run.threadId && r.threadId === run.threadId) || r.id === run.id ? { ...r, kept } : r));
      if (state.fetched && ((run.threadId && state.fetched.threadId === run.threadId) || state.fetched.id === run.id)) state.fetched = { ...state.fetched, kept };
      state.viewError = ''; el('runLiveRegion').textContent = kept ? 'Kept in your Library.' : "Taken out of Library. It's still in Work.";
      window.dispatchEvent(new CustomEvent('localai:kept', { detail: { runId: run.id, threadId: run.threadId || '', kept } }));
      render(); if (state.selectedId) renderDrawer(state.selectedId);
      window.LocalAIUI?.toast?.(kept ? 'Kept in Library' : "Taken out of Library. It's still in Work.");
    } catch (error) { viewFail(`Could not ${kept ? 'keep' : 'un-keep'} this: ${error.message}`); if (button?.isConnected) button.disabled = false; }
  }

  async function deleteRun(run, button) {
    button.disabled = true;
    const threadId = run.threadId || run.id;
    const out = await window.LocalAIUI.deleteItems([{ kind: 'thread', id: threadId }], { onUndo: () => window.dispatchEvent(new CustomEvent('localai:restored')) });
    if (!out) { if (button.isConnected) button.disabled = false; return; }
    state.runs = state.runs.filter((r) => (r.threadId || r.id) !== threadId);
    el('runDetailsSheet')?.close();
    closeRunView();
    window.dispatchEvent(new CustomEvent('localai:deleted', { detail: { threadId } }));
  }

  async function fileRun(run) {
    if (!(await loadProjects())) { viewFail('Could not load projects.'); return; }
    const options = [{ value: '', label: 'Not filed' }, ...state.projects.map((p) => ({ value: p.id, label: p.name }))];
    const answer = await window.LocalAIUI.ask({ title: 'File this run', effect: 'Filed runs are kept with their project.', confirmLabel: 'File', select: { label: 'Project', options, value: run.projectId || '' } });
    if (!answer.ok) return;
    await updateRun(run, { projectId: answer.value || null }, answer.value ? 'Run filed.' : 'Run unfiled.');
  }

  function appendSection(parent, headingText, content, code = false) {
    const section = document.createElement('section'); section.className = 'run-section';
    const heading = document.createElement('h3'); heading.textContent = headingText;
    const body = document.createElement(code ? 'pre' : 'div');
    if (code) body.className = 'run-output';
    else body.className = headingText === 'Error' ? 'status-error' : 'muted';
    body.textContent = content;
    section.append(heading, body); parent.appendChild(section);
  }

  // Opening a run is routing: #run/<id>. The router calls routeRun(id) (and routeRun(null) when the hash leaves a run).
  // A spreadsheet request is kept, discarded and shown on Spreadsheets, so its row opens that page.
  const ownPage = id => (String(id).startsWith('legacy-gridcraft:') ? 'spreadsheets' : '');
  function openRun(id) {
    if (ownPage(id) && window.LocalAIRouter) { window.LocalAIRouter.go('#' + ownPage(id)); return; }
    state.inApp = true;
    if (window.LocalAIRouter) window.LocalAIRouter.go(`#run/${encodeURIComponent(id)}`); else routeRun(id);
  }
  // Closing goes back when the run view was opened by in-app navigation, else (deep link, reload) to Home.
  function closeRunView() {
    if (state.closing) return;
    if (!window.LocalAIRouter) { hideView(); return; }
    state.closing = true;
    { const r = state.detailsRelease; state.detailsRelease = null; r?.(); }   // a ⓘ sheet that just closed has not reported it yet: pop its entry first
    window.LocalAIUI.dropStaleSheet?.();   // a sheet entry left by a reload or Forward has this run's hash too: step past it first
    window.LocalAIUI.afterSheetPop(() => {   // after a closing details sheet has popped its own entry
      if (!state.closing) return;   // the pop already closed the view
      if (!(state.inApp || history.state?.localaiRun)) { window.LocalAIRouter.go('#home', { replace: true }); return; }
      // Framed by Pi Hub, the run replaced the page's entry (router.js), so Back would leave the Assistant: go to the page before.
      if (window.LocalAIFramed?.active()) { window.LocalAIRouter.go(window.LocalAIRouter.previous?.() || '#home', { replace: true }); return; }
      history.back();
      // Back that lands on this same hash never fires hashchange; never stay stuck: go Home instead.
      clearTimeout(state.closeTimer); state.closeTimer = setTimeout(() => { state.closeTimer = 0; if (state.closing) { state.closing = false; window.LocalAIRouter.go('#home', { replace: true }); } }, 400);
    });
  }
  function showView() {
    const backdrop = el('runDrawerBackdrop');
    if (!backdrop) return;
    const was = backdrop.classList.contains('show');
    if (!was) { const a = document.activeElement; state.opener = a && a !== document.body && !a.closest('#runDrawerBackdrop') ? { el: a, runId: a.closest('[data-run-id]')?.dataset.runId || (state.selectedId !== 'pending' ? state.selectedId : '') } : null; }
    backdrop.classList.add('show'); backdrop.setAttribute('aria-hidden', 'false'); document.body.classList.add('run-view-open');
    if (!was) setInert(true);
    renderDrawer(state.selectedId);
    if (!was) el('runDrawer')?.querySelector('button')?.focus();
  }
  function hideView() {
    window.LocalAIRunBodies?.release?.(); state.body = null;
    const backdrop = el('runDrawerBackdrop'), wasOpen = backdrop?.classList.contains('show'), opener = state.opener || { el: null, runId: state.selectedId };
    if (backdrop) { backdrop.classList.remove('show'); backdrop.setAttribute('aria-hidden', 'true'); }
    const sheet = el('runDetailsSheet'); if (sheet?.open) { state.selectedId = null; sheet.close(); }
    document.body.classList.remove('run-view-open');
    { const page = document.querySelector('main .view.active')?.id; if (page && window.LocalAIViews) document.title = window.LocalAIViews.title(page); }   // the run's title gives way to the page's again
    setInert(false); state.opener = null;
    if (wasOpen) queueMicrotask(() => restoreFocus(opener));
    clearTimeout(state.closeTimer); state.closeTimer = 0;
    Object.assign(state, { selectedId: null, drawerSig: '', fetched: null, gap: '', pending: null, inApp: false, closing: false, viewError: '' });
  }
  // An opened failure leaves Home's Needs you, on every device (app/public/needs-you.js).
  function markSeen(run) { if (run?.status === 'failed' && !run.seenAt) window.LocalAINeedsYou?.markSeen([run.id]); }
  async function fetchRun(id, quiet) {
    try {
      const response = await fetch(`/api/runs?id=${encodeURIComponent(id)}`, { cache: 'no-store', headers: { Accept: 'application/json' } });
      const data = await response.json().catch(() => ({}));
      if (state.selectedId !== id) return;
      if (response.ok && data.item) {
        state.fetched = data.item; state.gap = ''; if (state.pending?.resolved === id) state.pending = null;
        markSeen(data.item);
      }
      else if (quiet) return;
      else { state.gap = response.status === 404 ? 'missing' : 'error'; if (state.pending?.resolved === id) state.pending = null; }
    } catch { if (quiet || state.selectedId !== id) return; state.gap = 'error'; }
    if (el('runDrawerBackdrop')?.classList.contains('show')) {
      renderDrawer(id);
      if (lookup(id)) projectName(id);
    }
  }
  // The projects list is fetched when a run view opens so a filed run shows its project's name; only the name is updated.
  function projectName(id) {
    loadProjects().then((ok) => {
      const run = lookup(id), span = el('runDrawer')?.querySelector('.run-view-project');
      if (ok && run?.projectId && span && state.selectedId === id) span.textContent = state.projects.find((p) => p.id === run.projectId)?.name || 'Project removed';
    });
  }
  // Router handler: show the run named by #run/<id>, or close the view when id is null.
  function routeRun(id) {
    if (id === null || id === undefined) { hideView(); return; }
    if (ownPage(id) && window.LocalAIRouter) { window.LocalAIRouter.go('#' + ownPage(id)); return; }
    state.closing = false;
    if (state.selectedId !== id) { state.viewError = ''; state.gap = ''; state.fetched = null; }
    state.selectedId = id;
    if (state.inApp) { try { history.replaceState({ localaiRun: true }, '', location.href); } catch {} }   // marks this entry as opened in-app, so Back and Forward keep working
    if (id === 'pending') {
      if (state.pending) { showView(); return; }
      state.selectedId = null; window.LocalAIRouter?.go('#home', { replace: true }); return;   // nothing to resume (reload, or Forward after a failed start)
    }
    if (lookup(id)) { if (state.pending?.resolved === id) state.pending = null; markSeen(lookup(id)); showView(); projectName(id); return; }
    state.gap = '';
    showView();
    fetchRun(id, false);
  }
  function openPending({ kind, title, retry } = {}) {
    const token = { kind: String(kind || ''), title: String(title || ''), error: '', resolved: '', startedAt: Date.now(), retry: typeof retry === 'function' ? retry : null };
    state.pending = token;
    if (token.kind === 'create') { const t = setInterval(() => { const n = el('runDrawer')?.querySelector('.run-view-state__text'); if (state.pending !== token || token.resolved || token.error || !n) { if (state.pending !== token || token.resolved || token.error) clearInterval(t); return; } n.textContent = pendingText(token); }, 1000); } state.selectedId = 'pending'; state.gap = ''; state.fetched = null; state.inApp = true; state.closing = false;
    showView();
    if (window.LocalAIRouter) window.LocalAIRouter.go('#run/pending');
    return {
      resolve(runId) { if (state.pending !== token || token.resolved) return; token.resolved = String(runId); window.dispatchEvent(new CustomEvent('localai:run-opened', { detail: { runId: token.resolved, kind: token.kind } })); if (window.LocalAIRouter) window.LocalAIRouter.go(`#run/${encodeURIComponent(runId)}`, { replace: true }); else routeRun(token.resolved); },
      fail(message) { if (state.pending !== token || token.resolved || token.error) return; token.error = String(message || 'Something went wrong.'); el('runLiveRegion').textContent = token.error; renderDrawer('pending'); }
    };
  }

  async function post(path, body) {
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    return data;
  }

  async function cancelRun(runId, button) {
    button.disabled = true; button.textContent = 'Cancelling…';
    try {
      await post('/api/runs/cancel', { id: runId });
      el('runLiveRegion').textContent = 'Run cancelled.';
      await loadRuns(true);
    } catch (error) {
      el('runLiveRegion').textContent = `Cancel failed: ${error.message}`;
      button.disabled = false; button.textContent = 'Cancel run';
    }
  }

  async function retryRun(runId, button) {
    button.disabled = true; button.textContent = 'Trying again…';
    try {
      await post('/api/runs/retry', { id: runId });
      el('runLiveRegion').textContent = 'Started again.';
      closeRunView();
      await loadRuns(true);
    } catch (error) {
      el('runLiveRegion').textContent = `Try again failed: ${error.message}`;
      button.disabled = false; button.textContent = 'Try again';
    }
  }

  function schedule() {
    if (state.timer) window.clearTimeout(state.timer);
    const delay = state.runs.some(active) ? 3000 : 15000;
    state.timer = window.setTimeout(() => { if (!document.hidden) loadRuns(false); else schedule(); }, delay);
  }

  async function loadRuns(force = false) {
    if (state.loading && !force) return;
    state.loading = true;
    try {
      const response = await fetch('/api/runs?limit=120', { cache: 'no-store', headers: { Accept: 'application/json' } });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      state.runs = Array.isArray(data.items) ? data.items : [];
      render();
    } catch (error) {
      const list = el('runList');
      if (list) { list.replaceChildren(); const box = document.createElement('div'); box.className = 'status-error'; box.textContent = `Runs unavailable: ${error.message}`; list.appendChild(box); }
    } finally {
      state.loading = false;
      schedule();
    }
  }

  // Open a run from elsewhere (the Audit log links here). Accepts a ledger id or the id of the work that produced it.
  async function openRunBySource(id) {
    const match = () => state.runs.find((run) => run.id === id || run.source?.id === id || run.meta?.sourceId === id);
    if (!match()) await loadRuns(true);
    const run = match();
    if (run) openRun(run.id);   // on top of the page you are on, so Back and Close return to it
    return Boolean(run);
  }
  // The one way for a page to open a run view: pushes a history entry marked as in-app, so Close and Back return to the page you were on.
  function show(id) { openRun(String(id)); }
  // kindLabel names a run's kind (Chat, Image, Mission…) for other lists that show runs, such as ⌘K's Past work.
  window.LocalAIRuns = { open: openRunBySource, openPending, show, refresh: () => loadRuns(true), kindLabel };

  function init() {
    ensureSurface();
    loadRuns(true);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) loadRuns(true); }, { passive: true });
    // Escape closes the top layer only: a confirm, else the ⓘ sheet (the browser closes it), else the menu, else the run view.
    document.addEventListener('keydown', trapTab, true);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && el('runDrawerBackdrop')?.classList.contains('show') && !document.querySelector('dialog.ask-sheet[open]') && !el('runDetailsSheet')?.open && !closeMenu()) closeRunView();
    });
    window.LocalAIRouter?.onRun(routeRun);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();

// ===== Long lists ============================================================
// Long lists show their first items and a "Show N more" button: a few on a phone, three times as many on a
// larger screen. Without it the Files and Library pages ran to tens of thousands of pixels. Lists re-render often (polling), so a MutationObserver
// re-applies the limit; "Show more" is remembered per list until the page reloads.
(() => {
  'use strict';
  const LIMITS = { inboxList: 10, activityList: 15, runList: 10, libraryGrid: 24, knowledgeList: 10, automationList: 10 };
  // Paged lists show one more page per tap instead of everything at once (Library: 24 at a time on a phone, F3).
  const PAGED = new Set(['libraryGrid']);
  const phone = window.matchMedia('(max-width: 760px)');
  const observers = new Map();

  function apply(list) {
    const observer = observers.get(list);
    observer?.disconnect();
    list.querySelector(':scope > .mobile-more')?.remove();
    const items = [...list.children];
    const page = LIMITS[list.id] * (phone.matches ? 1 : 3), paged = PAGED.has(list.id);
    const limit = paged ? page * Math.max(1, Number(list.dataset.pages) || 1) : page;
    // Clipping only one or two items saves nothing; show them.
    const clip = list.dataset.showAll !== 'true' && items.length > limit + 2;
    items.forEach((item, i) => item.classList.toggle('mobile-clipped', clip && i >= limit));
    if (clip) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'btn-outline mobile-more';
      more.textContent = `Show ${paged ? Math.min(page, items.length - limit) : items.length - limit} more`;
      more.addEventListener('click', () => { if (paged) list.dataset.pages = String(limit / page + 1); else list.dataset.showAll = 'true'; apply(list); list.querySelector(':scope > .mobile-more')?.focus(); });
      list.appendChild(more);
    }
    observer?.observe(list, { childList: true });
  }

  function bind() {
    for (const id of Object.keys(LIMITS)) {
      const list = document.getElementById(id);
      if (!list || observers.has(list)) continue;
      observers.set(list, new MutationObserver(() => apply(list)));
      apply(list);
    }
  }

  // Not window 'load': that waits for every image, and a slow image service can hold it back for a long time.
  // The retries pick up lists other scripts create after startup (Runs).
  const start = () => { bind(); setTimeout(bind, 0); setTimeout(bind, 3000); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
  phone.addEventListener('change', () => observers.forEach((_, list) => apply(list)));
})();

// ==== tools-page.js ====
// Card pages (kit 2.26.0, A27): System › Assistant and Developer tools. A card's page starts with "← <its page>". A tool
// card says whether it can be used only where the app knows (n8n from /api/status; PowerShell from address and token).
(()=>{'use strict';
const esc=LocalAIKit.esc;
const why=t=>`<span class="tool-card__why">${esc(t)}</span>`,chip=(tone,w,t)=>`<span class="ui-chip ui-chip--${tone}">${esc(w)}</span>`+(t?why(t):'');
// st: 'loading', null (read failed) or /api/status.
function known(id,st){
 if(id==='powershell'){
  if(!['localhost','127.0.0.1','[::1]'].includes(location.hostname))return chip('unknown','Not on this device','Only on the Windows host itself.');
  let t='';try{t=sessionStorage.getItem('localAiPowerShellUiToken')||''}catch{}
  return t?'':chip('unknown','Locked','Needs the local PowerShell token.');
 }
 if(id!=='automations')return '';
 if(st==='loading')return '<span class="ui-skeleton tool-card__wait" aria-hidden="true"></span>'+why('Checking n8n…');
 const s=Array.isArray(st?.services)?st.services.find(x=>x?.name==='n8n'):null;
 return !s?chip('unknown','Unknown',"Couldn't check n8n."):s.availability==='available'?chip('ok','Running'):chip('bad','Not answering',s.impact);
}
const paint=(host,st)=>host.querySelectorAll('.tool-card__status').forEach(l=>{l.innerHTML=known(l.closest('[data-tool]').dataset.tool,st);l.hidden=!l.innerHTML});
let busy=0;
function refresh(host){if(busy)return;busy=1;paint(host,'loading');fetch('/api/status',{cache:'no-store',signal:AbortSignal.timeout(15e3)}).then(r=>r.ok?r.json():null).catch(()=>null).then(j=>{busy=0;paint(host,j)})}
function card(v){
 return `<li><a class="tool-card ui-card" href="#${esc(v.id)}" data-tool="${esc(v.id)}"><span class="tool-card__icon" aria-hidden="true">${window.LocalAIKit?.icon(v.svg)||''}</span><span class="tool-card__body"><strong>${esc(v.label)}</strong><small>${esc(v.description)}</small><span class="tool-card__status" hidden></span></span></a></li>`;
}
// Models' page is drawn later, so this runs again when main gains a page.
function backLinks(R){
 for(const v of R.VIEWS){
  const pg=v.card&&document.getElementById(v.id);if(!pg||pg.querySelector(':scope>.tool-back'))continue;
  pg.insertAdjacentHTML('afterbegin',`<p class="tool-back"><a href="#${esc(v.card)}"><span aria-hidden="true">←</span> ${esc(R.label(v.card))}</a></p>`);
 }
}
function mount(){
 const R=window.LocalAIViews;if(!R)return;
 for(const host of document.querySelectorAll('[data-cards-of]')){
  if(host.childElementCount)continue;
  host.innerHTML=R.cards(host.dataset.cardsOf).map(card).join('')||'<li class="ui-empty">Nothing here.</li>';
  const pg=host.closest('.view');if(!pg||host.dataset.cardsOf!=='tools')continue;
  const show=()=>pg.classList.contains('active')&&refresh(host);
  new MutationObserver(show).observe(pg,{attributes:true,attributeFilter:['class']});show();
 }
 backLinks(R);
 const main=document.querySelector('main');if(main)new MutationObserver(()=>backLinks(R)).observe(main,{childList:true});
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mount,{once:true});else mount();
})();

// ==== first-run.js ====
// "Get started" on Home for a new install, and the Home location and diagnostic-details settings.
(()=>{'use strict';
const q=(s,r=document)=>r.querySelector(s);
const DONE_KEY='localai.firstRun.done',DIAG_KEY='localai.diagnostics';
const pref={get(k){try{return localStorage.getItem(k)}catch{return null}},set(k,v){try{localStorage.setItem(k,v)}catch{}}};
const esc=LocalAIKit.esc;
async function getJson(url){const r=await fetch(url,{cache:'no-store'});return r.json()}
let config=null;
async function loadConfig(){if(!config)config=await getJson('/api/config').catch(()=>({}));return config}

// Get started: shown until dismissed, and only while something is missing (no model yet, or nothing made yet).
const SAMPLES=[
 {mode:'ask',label:'Ask a question',text:'In three sentences, what can a private AI on my own computer help me with?'},
 {mode:'research',label:'Research the web',text:'What are the most useful free tools for organising family photos?'},
 {mode:'create',label:'Make an image',text:'A lighthouse at dusk, soft watercolor'}
];
function stepHtml(id,title){return `<li data-step="${id}" data-state="checking"><span class="first-run-mark" aria-hidden="true"></span><div><strong>${title}</strong><div class="first-run-detail">Checking…</div></div></li>`}
function setStep(card,id,state,html){const li=q(`[data-step="${id}"]`,card);if(!li)return;li.dataset.state=state;q('.first-run-detail',li).innerHTML=html}
async function checkSteps(card){
 const [status,models]=await Promise.all([getJson('/api/status').catch(()=>null),getJson('/api/models').catch(()=>null)]);
 const coreDown=(status?.services||[]).filter(s=>s.required!==false&&s.state==='DOWN');
 if(!status)setStep(card,'service','todo','Local AI did not answer. Check that Docker Desktop is running on the Windows host, then reload this page.');
 else if(coreDown.length)setStep(card,'service','todo',`Running, but ${esc(coreDown.map(s=>s.label||s.name).join(', '))} ${coreDown.length===1?'is':'are'} not answering. <a href="#" data-goto="status">See Assistant status</a>`);
 else setStep(card,'service','done','Running on this computer. Nothing you type leaves it unless you turn on web research.');
 const model=models?.default||config?.model||'the default model';
 if(models?.defaultInstalled)setStep(card,'model','done',`<code>${esc(model)}</code> is installed and ready.`);
 // No list (the model server is not answering) is not "not installed": a download now could only fail.
 else if(!models||models.available===false)setStep(card,'model','todo',`Can't check <code>${esc(model)}</code> yet: the model server (Ollama) is not answering. Start it on the Windows host, then choose Check again. <button type="button" class="btn-outline" data-first-run-recheck>Check again</button>`);
 else setStep(card,'model','todo',`<code>${esc(model)}</code> isn't installed yet. It's about 2.5 GB. <button type="button" class="btn-primary" data-first-run-download="${esc(model)}">Download it now</button> <button type="button" class="btn-outline" data-first-run-recheck>Check again</button><div class="first-run-progress" aria-live="polite"></div>`);
 return !!models?.defaultInstalled;
}
function runSample(s){
 q(`.mode[data-mode="${s.mode}"]`)?.click();
 const input=q('#commandInput');if(!input)return;input.value=s.text;input.dispatchEvent(new Event('input',{bubbles:true}));
 q('#commandGo')?.click();
 pref.set(DONE_KEY+'.tried','1');
}
async function mountFirstRun(){
 if(pref.get(DONE_KEY)==='1')return;
 const home=q('#home'),hero=q('#homeRecentSection');if(!home||!hero||q('#firstRun'))return;
 const [models,runs]=await Promise.all([getJson('/api/models').catch(()=>null),getJson('/api/runs?limit=1').catch(()=>null)]);
 if(models?.defaultInstalled&&(runs?.items||[]).length)return; // anything in Work: a first task was tried
 await loadConfig();
 const card=document.createElement('section');card.id='firstRun';card.className='first-run card';card.setAttribute('aria-labelledby','firstRunTitle');
 card.innerHTML=`<div class="first-run-head"><div><h2 id="firstRunTitle">Get started</h2><p>Two checks, then try a first task. Everything runs on this computer.</p></div><button type="button" class="icon-btn" data-first-run-dismiss aria-label="Hide Get started">×</button></div>
 <ol class="first-run-steps">${stepHtml('service','Local AI is running')}${stepHtml('model','A language model is installed')}<li data-step="try" data-state="todo"><span class="first-run-mark" aria-hidden="true"></span><div><strong>Try a first task</strong><div class="first-run-detail">Pick one. It runs right here, and the result is in Work. Tap ☆ Keep to keep it in your Library.</div><div class="first-run-samples">${SAMPLES.map((s,i)=>`<button type="button" class="btn-outline" data-sample="${i}"><span>${esc(s.label)}</span><small>${esc(s.text)}</small></button>`).join('')}</div></div></li></ol>
 <div class="first-run-foot"><span class="meta">Settings, Tools and Assistant status are under <a href="#" data-goto="settings">System</a>.</span><button type="button" class="btn-outline" data-first-run-dismiss>I'm set up, hide this</button></div>`;
 hero.before(card) // Get started takes Recent's place while it shows;
 window.dispatchEvent(new CustomEvent('localai:first-run')); // Home may have painted its rows already
 // Step 3 is done when a run really opens (the pending run gets its id), not when a sample is tapped: a send that fails is no first task.
 window.addEventListener('localai:run-opened',()=>{const li=q('[data-step="try"]',card);if(li&&card.isConnected)li.dataset.state='done'});
 window.addEventListener('localai:model-pulls',e=>{
  const step=q('[data-step="model"]',card);if(!step||step.dataset.state==='done')return;
  const p=(e.detail.items||[]).find(x=>x.name===(config?.model||''));const box=q('.first-run-progress',step);if(!p||!box)return;
  const pct=p.total?Math.round(p.completed/p.total*100):0;
  box.innerHTML=p.state==='failed'?`<span class="model-pull-error">Download failed: ${esc(p.error)}</span>`:`<div class="model-pull-bar" role="progressbar" aria-label="Model download" aria-valuenow="${p.state==='done'?100:pct}" aria-valuemin="0" aria-valuemax="100"><i style="width:${p.state==='done'?100:pct}%"></i></div><small>${p.state==='done'?'Downloaded.':esc(p.status||'Starting')+(p.total?` · ${pct}%`:'')}</small>`;
  const btn=q('[data-first-run-download]',step);if(btn){btn.disabled=p.state==='running';btn.textContent=p.state==='running'?'Downloading…':'Download it now'}
  if(p.state==='done')checkSteps(card);
 });
 card.addEventListener('click',e=>{
  const t=e.target.closest('button,a');if(!t)return;
  if(t.matches('[data-first-run-dismiss]')){pref.set(DONE_KEY,'1');card.remove();window.dispatchEvent(new CustomEvent('localai:first-run'))}
  else if(t.matches('[data-first-run-recheck]'))checkSteps(card);
  else if(t.dataset.firstRunDownload){t.disabled=true;t.textContent='Starting…';window.LocalAIModels?.startPull(t.dataset.firstRunDownload).then(ok=>{if(!ok){t.disabled=false;t.textContent='Download it now'}})}
  else if(t.dataset.sample!==undefined)runSample(SAMPLES[Number(t.dataset.sample)]);
  else if(t.dataset.goto){e.preventDefault();window.LocalAIRouter?.open(t.dataset.goto)}
 });
 checkSteps(card);
}
// Home location: where "what's the weather" is answered when Siri sends no location (Shortcuts asks on the phone).
async function mountHomeLocation(){
 const status=q('#settings');if(!status||q('.voice-home-pref',status))return;
 const row=document.createElement('div');row.className='voice-home-pref card';
 row.innerHTML='<span><strong data-voice-home-label>Home location</strong><small data-voice-home-note>Used for spoken weather when your phone does not share where it is.</small></span><button type="button" class="btn-outline">Change…</button>';
 status.appendChild(row);
 const label=q('[data-voice-home-label]',row),note=q('[data-voice-home-note]',row);
 const show=h=>{label.textContent='Home location: '+(h&&h.place?h.place:'Not set')};
 show(await getJson('/api/voice/home').catch(()=>({})));
 q('button',row).addEventListener('click',async()=>{
  const a=await window.LocalAIUI.ask({title:'Home location',effect:'A city, like Phoenix, AZ.',confirmLabel:'Save',input:{label:'City',type:'text'}});
  if(!a.ok||!String(a.value||'').trim())return;
  try{
   const r=await fetch('/api/voice/home',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({place:String(a.value).trim()})});
   const j=await r.json().catch(()=>({}));
   if(!r.ok)throw new Error(j.error||"Couldn't save that.");
   show(j);note.textContent='Used for spoken weather when your phone does not share where it is.';
  }catch(e){note.textContent=e.message}
 });
}
// Show diagnostic details (default on): Models' loaded-list tile, quantization and memory rows; Health's Advanced
// service details; Agent World's Advanced, demo, worker scores and Routing. Off sets body.diagnostics-off,
// which hides everything marked data-diagnostic. Saved per browser.
function applyDiagnostics(on){
 document.body.classList.toggle('diagnostics-off',!on);
 document.querySelectorAll('[data-diagnostics-toggle]').forEach(i=>{i.checked=on});
}
function mountDiagnostics(){
 const settings=q('#settings');if(!settings||q('.diag-pref',settings))return;
 const row=document.createElement('label');row.className='diag-pref card';
 row.innerHTML='<input type="checkbox" data-diagnostics-toggle><span><strong>Show diagnostic details</strong><small>Technical details in Models and Assistant status, and Agent World\'s Advanced options, routing and demo mission.</small></span>';
 settings.appendChild(row);
 const box=q('input',row);box.checked=!document.body.classList.contains('diagnostics-off');
 box.addEventListener('change',()=>{pref.set(DIAG_KEY,box.checked?'1':'0');applyDiagnostics(box.checked)});
}
// Pages you open: the top ten pages of the last 30 days, counted on this appliance only (app/server/nav.js).
function mountPagesOpened(){
 const card=q('#pagesOpenCard'),list=q('#pagesOpenList'),reset=q('#pagesOpenReset'),sec=q('#settings');if(!card||!list||!reset||!sec)return;
 async function load(){
  try{
   const r=await fetch('/api/nav/opens?days=30',{cache:'no-store'}),d=await r.json().catch(()=>null);
   if(!r.ok||!Array.isArray(d))throw new Error((d&&d.error)||'HTTP '+r.status);
   reset.hidden=!d.length;
   list.innerHTML=d.length?d.slice(0,10).map(x=>`<li class="pages-open-row"><span>${esc(x.label)}</span><span class="meta">${x.count}</span></li>`).join(''):'<li class="meta">Nothing counted yet</li>';
  }catch(e){reset.hidden=true;list.innerHTML=`<li class="meta">Couldn't read the counts: ${esc(e.message||e)}</li>`}
 }
 reset.addEventListener('click',async()=>{
  const a=await window.LocalAIUI.ask({title:'Reset the pages you open?',effect:'This forgets every page count. It does not change anything else.',confirmLabel:'Reset',tone:'danger'});
  if(!a.ok)return;
  reset.disabled=true;
  try{const r=await fetch('/api/nav/opens',{method:'DELETE'});if(!r.ok)throw new Error('HTTP '+r.status)}
  catch(e){list.innerHTML=`<li class="meta">Couldn't reset the counts: ${esc(e.message||e)}</li>`;reset.disabled=false;return}
  reset.disabled=false;load();
 });
 let was=false;new MutationObserver(()=>{const now=sec.classList.contains('active');if(now&&!was)load();was=now}).observe(sec,{attributes:true,attributeFilter:['class']});
 if(sec.classList.contains('active')){was=true;load()}
}
function init(){applyDiagnostics(pref.get(DIAG_KEY)!=='0');mountHomeLocation();mountDiagnostics();mountPagesOpened();mountFirstRun()}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init,{once:true});else init();
})();

// ==== secure-connection.js ====
// Health page: whether this page is on HTTPS, whether this device trusts Local AI's certificate authority, and
// how to set that up. HTTPS is served by Caddy on ports 443/80 (deploy/Install-LocalAI-HTTPS.ps1).
(()=>{'use strict';
const q=(s,r=document)=>r.querySelector(s);
const esc=LocalAIKit.esc;
const root=window,host=location.hostname,isLocal=/^(localhost|127\.0\.0\.1|::1|\[::1\])$/.test(host);
const httpsUrl=`https://${host}/`,caUrl=`http://${host}/localai-ca.crt`;
// A no-cors request succeeds only if TLS succeeds, i.e. this device trusts the certificate. An untrusted certificate
// is logged by the browser as a console error that a page can't suppress, so probe only when Health is opened, and
// remember the answer for this tab's session.
const TRUST_KEY='localai.httpsTrusted';
async function trusted(){
 try{const seen=sessionStorage.getItem(TRUST_KEY);if(seen)return seen==='1'}catch{}
 let ok;try{await fetch(`${httpsUrl}healthz`,{mode:'no-cors',cache:'no-store',signal:AbortSignal.timeout(4000)});ok=true}catch{ok=false}
 try{sessionStorage.setItem(TRUST_KEY,ok?'1':'0')}catch{}
 return ok;
}
const STEPS=[
 ['Mac','Open the downloaded file. Keychain Access opens: add it to System, double-click “Caddy Local Authority”, open Trust and choose Always Trust.'],
 ['iPhone or iPad','Open the download link in Safari and allow it. Then Settings › General › VPN &amp; Device Management › install the profile, and Settings › General › About › Certificate Trust Settings › turn it on.'],
 ['Android','Settings › Security › Encryption &amp; credentials › Install a certificate › CA certificate, then pick the downloaded file.'],
 ['Windows','Double-click the file › Install Certificate › Local Machine › Trusted Root Certification Authorities. (The Local AI computer itself is already set up.)']
];
// The device's own steps come first; the others stay for setting up a different device from here.
function platform(){const ua=navigator.userAgent||'';if(/iPhone|iPad|iPod/.test(ua)||(/Macintosh/.test(ua)&&navigator.maxTouchPoints>1))return 'iPhone or iPad';if(/Android/.test(ua))return 'Android';if(/Macintosh/.test(ua))return 'Mac';if(/Windows/.test(ua))return 'Windows';return ''}
function stepsHtml(){const mine=platform(),order=[...STEPS].sort((a,b)=>(b[0]===mine)-(a[0]===mine));return order.map(([d,t])=>`<dt>${d}${d===mine?' <span class="badge badge--good">This device</span>':''}</dt><dd>${t}</dd>`).join('')}
// Home shows a "use the secure address" item on plain HTTP until this device opts out here.
const NUDGE_KEY='localai.secureNudge.off';
const nudgeOff=()=>{try{return localStorage.getItem(NUDGE_KEY)==='1'}catch{return false}};
// A phone can't easily type an address: from a computer, show scannable codes for the certificate and the secure page.
// Only where a camera-holding device would be pointed at this screen (a mouse or trackpad), and only when this page
// was opened by the computer's network address, which is the one a phone can reach.
// remote: this computer's Tailscale name, when set up (deploy/Install-LocalAI-HTTPS.ps1), for use away from home.
// addresses: every HTTPS address it answers on ({label,url}: Home Wi-Fi, Anywhere (Tailscale)).
async function access(){try{const r=await fetch('/api/access',{cache:'no-store'});const j=r.ok?await r.json():{};return {remote:String(j.remoteName||''),addresses:Array.isArray(j.addresses)?j.addresses:[]}}catch{return {remote:'',addresses:[]}}}
// Both addresses, with the one that works everywhere called out: a Home Screen icon keeps the address it was added from.
function addressesHtml(list){
 const rows=list.map(a=>{let u;try{u=new URL(String(a.url))}catch{return ''}return `<dt>${esc(a.label)}${u.origin===location.origin?' <span class="badge badge--good">This page</span>':''}</dt><dd><a href="${esc(u.origin+'/')}">${esc(u.origin)}</a></dd>`}).join('');
 if(!rows)return '';
 const away=list.some(a=>/tailscale/i.test(String(a.label||'')));
 return `<div class="secure-addresses"><dl>${rows}</dl>${away?'<p class="meta">Add to Home Screen from the Tailscale address to use Local AI anywhere. It works at home too, with Tailscale turned on on the phone.</p>':''}</div>`;
}
function phoneHtml(remote){
 if(!(matchMedia('(pointer: fine)').matches&&root.LocalAIQR))return '';
 const qr=(url,label)=>{try{return root.LocalAIQR.svg(url,label)}catch{return ''}};
 const away=remote?`<li class="secure-phone__away"><p><b>Away from home.</b> With the Tailscale app installed and signed in on the phone, scan to open <b>${esc(`https://${remote}/`)}</b>. It uses the same certificate, so do steps 1 and 2 first.</p>${qr(`https://${remote}/`,'QR code: open Local AI away from home')}</li>`:'';
 if(isLocal)return `<details class="secure-phone"><summary>Set up a phone or tablet</summary><p class="meta">Open this page using the computer's network address (for example <b>https://&lt;its IP address&gt;</b>) and the codes to scan appear here.</p>${away?`<ol class="secure-phone__steps">${away}</ol>`:''}</details>`;
 return `<details class="secure-phone"><summary>Set up a phone or tablet</summary><ol class="secure-phone__steps">
 <li><p><b>1.</b> Scan with the phone's camera to download the certificate.</p>${qr(caUrl,'QR code: download the certificate')}</li>
 <li><p><b>2.</b> Trust it on the phone (see <b>iPhone or iPad</b> or <b>Android</b> under Set up HTTPS on this device).</p></li>
 <li><p><b>3.</b> Scan to open <b>${esc(httpsUrl)}</b>, then add it to the Home Screen from there.</p>${qr(httpsUrl,'QR code: open Local AI securely')}</li>${away}</ol></details>`;
}
async function render(card){
 const secure=location.protocol==='https:',{remote,addresses}=await access();
 let state,detail;
 // Without an answer from Local AI nothing here can be confirmed (the page may be a saved copy): say so, neutrally.
 const reach=root.LocalAIConnection?.reachable;
 if(reach&&!(await reach())){card.dataset.state='unknown';card.innerHTML=`<div class="secure-head"><span class="secure-dot" aria-hidden="true"></span><div><h2>Secure connection</h2><p>Can't check: Local AI isn't reachable.</p></div></div>`;delete card.dataset.rendered;return}
 if(secure){state='good';detail='This page is on a secure connection.'}
 else if(isLocal){state='good';detail='You are on the Local AI computer itself, which browsers already treat as secure.'}
 else{const ok=await trusted();state=ok?'ready':'todo';detail=ok?`This device already trusts Local AI's certificate. Switch to <a href="${esc(httpsUrl)}">${esc(httpsUrl)}</a>.`:'This page uses plain HTTP, so other devices on the network could read what you send, and some features (copy to clipboard, installing as an app, signing PowerShell jobs) are unavailable.'}
 card.dataset.state=state;
 card.innerHTML=`<div class="secure-head"><span class="secure-dot" aria-hidden="true"></span><div><h2>Secure connection</h2><p>${detail}</p></div></div>${addressesHtml(addresses)}
 ${state==='todo'?`<details class="secure-setup"><summary>Set up HTTPS on this device</summary><ol class="secure-steps"><li><a class="btn-primary" href="${esc(caUrl)}" download>Download the certificate</a> <span class="meta">Local AI's own certificate authority. Its private key never leaves the Local AI computer, which uses it only to sign Local AI's certificate.</span></li><li>Trust it on this device:<dl>${stepsHtml()}</dl></li><li>Open <a href="${esc(httpsUrl)}">${esc(httpsUrl)}</a>. To use the name <b>localai.home.arpa</b>, add it for ${esc(host)} in your router's DNS settings.</li></ol>${nudgeOff()?'':'<button type="button" class="btn-outline secure-nudge-off">Don\'t remind me on Home</button>'}</details>`:''}${phoneHtml(remote)}`;
 card.querySelector('.secure-nudge-off')?.addEventListener('click',e=>{try{localStorage.setItem(NUDGE_KEY,'1')}catch{}e.currentTarget.replaceWith(Object.assign(document.createElement('p'),{className:'meta',textContent:'Home won\'t remind you on this device.'}))});
 focusSetup(card);
}
// Arriving from Home's reminder (#status?secure=1): open the setup and bring it into view.
function focusSetup(card){
 if(new URLSearchParams(location.hash.split('?')[1]||'').get('secure')!=='1')return;
 const d=card.querySelector('.secure-setup')||card.querySelector('.secure-phone');if(!d)return;
 d.open=true;card.scrollIntoView({block:'start',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});
}
// Below the service list: what's running comes first; this is setup advice.
function mount(){const status=q('#status');if(!status)return;let card=q('.secure-card',status);if(!card){card=document.createElement('section');card.className='ui-section secure-card';const services=q('#serviceList',status)?.closest('.ui-section');(services||q('.ui-page__head',status))?.after(card)}if(card.dataset.rendered){focusSetup(card);return}card.dataset.rendered='1';render(card)}
// Render (and so probe) only once Health is on screen.
function watch(){const status=q('#status');if(!status)return;const go=()=>{if(status.classList.contains('active'))mount()};go();new MutationObserver(go).observe(status,{attributes:true,attributeFilter:['class']})}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',()=>setTimeout(watch,0),{once:true});else setTimeout(watch,0);
})();

// ==== whats-new.js ====
// Shipped › What's new: the running version and the merged changes in each recent release (from /api/releases),
// plus a one-time notice after an update. The deploy records release notes (deploy/Deployment-LocalAI.ps1).
(()=>{'use strict';
const q=(s,r=document)=>r.querySelector(s);
const esc=LocalAIKit.esc;
const SEEN_KEY='localai.seenVersion';
const pref={get(){try{return localStorage.getItem(SEEN_KEY)}catch{return null}},set(v){try{localStorage.setItem(SEEN_KEY,v)}catch{}}};
const when=iso=>{const d=new Date(iso);return Number.isNaN(d.getTime())?'':d.toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})};
let data=null;
async function load(){try{const r=await fetch('/api/releases',{cache:'no-store'});if(r.ok)data=await r.json()}catch{}return data}
function render(card){
 if(!data){card.hidden=true;return}
 const {current,history,repoUrl}=data,list=(history||[]).slice(0,8);
 const note=n=>`<li>${esc(n.title)}${n.pr?` <a href="${esc(repoUrl)}/pull/${n.pr}" target="_blank" rel="noopener">#${n.pr}</a>`:''}</li>`;
 card.innerHTML=`<div class="section-head"><div><h2>What's new</h2><p>Version <b>${esc(current.version)}</b>${current.deployedAt?` · updated ${esc(when(current.deployedAt))}`:''}${current.commit?` · <code>${esc(current.commit.slice(0,10))}</code>`:''}</p></div></div>
 ${list.length?`<div class="whatsnew-list">${list.map((r,i)=>`<details class="whatsnew-release"${i===0?' open':''}><summary><b>${esc(r.version)}</b><span>${esc(when(r.deployedAt))} · ${r.notes?.length||0} change${r.notes?.length===1?'':'s'}</span></summary>${r.notes?.length?`<ul>${r.notes.map(note).join('')}</ul>`:'<p class="meta">No change list was recorded for this release.</p>'}</details>`).join('')}</div>`:'<p class="meta">Release notes appear here after the next update.</p>'}`;
}
function mount(){const shipped=q('#shipped');if(!shipped||q('.whatsnew-card',shipped))return;const card=document.createElement('section');card.className='card whatsnew-card';card.id='whatsNew';
 // Shipped lists what changed: each release's notes first, then the changes that came through Improve.
 q('.topbar',shipped)?.after(card);render(card)}
// After an update, say so once, and let the notice open What's new.
function announce(){
 const v=data?.current?.version,seen=pref.get();if(!v)return;pref.set(v);
 if(!seen||seen===v)return;
 // Not timed: it stays until the owner opens What's new or dismisses it, and hiding it empties it (no invisible Tab stop).
 const box=document.createElement('span');box.className='whatsnew-toast__body';
 box.innerHTML=`<span>Updated to ${esc(v)}.</span> <button type="button" class="whatsnew-open">See what's new</button><button type="button" class="whatsnew-dismiss" aria-label="Dismiss">×</button>`;
 const UI=window.LocalAIUI,t=UI?.toast?UI.toast(box,{ms:0}):null;if(!t)return;t.classList.add('whatsnew-toast');
 box.querySelector('.whatsnew-open').onclick=()=>{UI.hideToast();window.LocalAIRouter?.open('shipped');setTimeout(()=>q('#whatsNew')?.scrollIntoView({block:'start'}),100)};
 box.querySelector('.whatsnew-dismiss').onclick=()=>UI.hideToast();
}
async function start(){await load();mount();announce()}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',()=>setTimeout(start,50),{once:true});else setTimeout(start,50);
})();

// ==== notifications.js ====
// Settings › Notifications: turns phone notifications on for this device and sets what it gets (Web Push;
// app/push.js sends, app/notify.js decides). On iPhone, Apple allows push only from the Home Screen app, over HTTPS
// with the Local AI certificate trusted.
(()=>{'use strict';
const q=(s,r=document)=>r.querySelector(s);
const esc=LocalAIKit.esc;
const isIOS=/iPhone|iPad|iPod/.test(navigator.userAgent)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);
const standalone=()=>navigator.standalone===true||matchMedia('(display-mode: standalone)').matches;
const supported=()=>'serviceWorker' in navigator&&'PushManager' in window&&'Notification' in window;
const deviceName=()=>/iPad/.test(navigator.userAgent)?'iPad':isIOS?'iPhone':/Android/.test(navigator.userAgent)?'Android phone':'This browser';
const keyBytes=b64=>Uint8Array.from(atob(b64.replace(/-/g,'+').replace(/_/g,'/')+'==='.slice((b64.length+3)%4)),c=>c.charCodeAt(0));
const KINDS=[['needs-you','Needs you','Approvals, and Claude findings waiting for your decision'],['failed','Failed','Runs, automatic updates and backups that failed'],['service','Down and recovered','A core service down for 2 minutes, and back again'],['finished','Finished','Runs of 30 seconds or more, when Local AI isn\'t open'],['answer','Answers','A spoken question that took too long, answered here instead']];
const when=iso=>iso?new Date(iso).toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}):'never';
async function post(path,body){const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||`HTTP ${r.status}`);return j}
// navigator.serviceWorker.ready never settles if the worker failed to register, so give it 5 s.
const workerReady=()=>Promise.race([navigator.serviceWorker.ready,new Promise((_,no)=>setTimeout(()=>no(new Error('worker')),5000))]);
async function subscription(){if(!supported())return null;const reg=await workerReady();return reg.pushManager.getSubscription()}
const say=(card,html)=>{q('.notify-body',card).innerHTML=html};
const status=(card,text)=>{q('.notify-status',card).textContent=text};

function settingsHtml(me,devices){
 const kinds=KINDS.map(([id,label,hint])=>`<label class="notify-kind"><input type="checkbox" data-notify-kind="${id}"${me.kinds.includes(id)?' checked':''}><span><b>${label}</b><small>${hint}</small></span></label>`).join('');
 const list=devices.map(d=>`<li data-device="${esc(d.id)}"><span><b>${esc(d.name)}</b>${d.id===me.id?' (this device)':''}<small>Last delivered ${esc(when(d.lastOkAt))}${d.lastError?` · last error: ${esc(d.lastError)}`:''}</small></span><span class="notify-device-actions"><button type="button" class="btn-outline" data-notify-rename="${esc(d.id)}">Rename</button><button type="button" class="btn-outline" data-notify-remove="${esc(d.id)}">Remove</button></span></li>`).join('');
 return `<p>Notifications are on for this device.</p>
 <div class="notify-actions"><button type="button" class="btn-outline" data-notify-test>Send a test</button><button type="button" class="btn-outline" data-notify-off>Turn off on this device</button></div>
 <fieldset class="notify-group"><legend>What notifies this device</legend>${kinds}</fieldset>
 <fieldset class="notify-group"><legend>Quiet hours</legend><label class="notify-kind"><input type="checkbox" data-notify-quiet-on${me.quiet.on?' checked':''}><span><b>Only failures and outages</b><small>Everything else waits in the Inbox.</small></span></label>
 <div class="notify-times"><label>From <input type="time" data-notify-quiet-start value="${esc(me.quiet.start)}"></label><label>to <input type="time" data-notify-quiet-end value="${esc(me.quiet.end)}"></label></div></fieldset>
 <fieldset class="notify-group"><legend>Your devices</legend><ul class="notify-devices">${list}</ul></fieldset>`;
}

let me=null;
async function render(card){
 me=null;
 if(!isSecureContext){say(card,`<p>Notifications need the secure address. Open <a href="https://${location.hostname}/">https://${location.hostname}/</a> (set up the certificate under Secure connection first).</p>`);return}
 if(isIOS&&!standalone()){say(card,'<p><b>Add Local AI to your Home Screen.</b> In Safari tap Share › Add to Home Screen, then open Local AI from its new icon and come back here. iPhone and iPad show notifications only for Home Screen apps.</p>');return}
 if(!supported()){say(card,'<p>This browser can\'t receive notifications.</p>');return}
 let sub;
 try{sub=await subscription()}catch{say(card,'<p><b>Local AI\'s background service didn\'t start</b>, so this device can\'t receive notifications yet. Reload Local AI and try again.</p>');return}
 const {devices=[]}=await fetch('/api/push/devices',{cache:'no-store'}).then(r=>r.json()).catch(()=>({}));
 me=sub&&devices.find(d=>d.endpoint===sub.endpoint);
 if(sub&&!me){say(card,'<p><b>Notifications stopped on this device.</b> Local AI no longer has this device on its list, for example after it was removed.</p><button type="button" class="btn-primary" data-notify-allow>Turn them on again</button>');return}
 if(!sub){say(card,'<p>Get a notification when Local AI needs you, something fails or goes down, or a long run finishes.</p><button type="button" class="btn-primary" data-notify-allow>Allow notifications</button>');return}
 say(card,settingsHtml(me,devices));
}
async function allow(card){
 const perm=await Notification.requestPermission();
 if(perm!=='granted'){status(card,'Notifications are blocked. Allow them for Local AI in the phone or browser notification settings, then try again.');return}
 const reg=await workerReady();
 const old=await reg.pushManager.getSubscription();if(old)await old.unsubscribe().catch(()=>{});
 const {publicKey}=await (await fetch('/api/push/key',{cache:'no-store'})).json();
 const sub=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:keyBytes(publicKey)});
 await post('/api/push/subscribe',{subscription:sub.toJSON(),name:deviceName()});
 await render(card);
}
async function save(card,patch){if(!me)return;const {device}=await post('/api/push/devices/update',{id:me.id,...patch});me=device;status(card,'Saved.')}
function mount(){
 const host=q('#settings');if(!host||q('.notify-card',host))return;
 const card=document.createElement('section');card.className='card notify-card';card.id='notifications';
 card.innerHTML='<h2>Notifications</h2><div class="notify-body"></div><p class="notify-status meta" role="status"></p>';
 // First on Settings: how Local AI reaches you.
 q('.topbar',host)?.after(card);
 card.addEventListener('click',async e=>{
  const rename=e.target.closest('[data-notify-rename]');
  if(rename){const li=rename.closest('li'),b=q('b',li);li.querySelector('.notify-device-actions').innerHTML=`<input class="notify-rename" maxlength="40" value="${esc(b.textContent)}" aria-label="Device name"><button type="button" class="btn-primary" data-notify-rename-save="${esc(rename.dataset.notifyRename)}">Save</button>`;q('.notify-rename',li).focus();return}
  const btn=e.target.closest('[data-notify-allow],[data-notify-test],[data-notify-off],[data-notify-remove],[data-notify-rename-save]');if(!btn)return;
  btn.disabled=true;status(card,'');
  try{
   if(btn.matches('[data-notify-allow]'))await allow(card);
   else if(btn.matches('[data-notify-test]')){
    const r=await post('/api/push/test',me?{id:me.id}:{});
    status(card,r.sent?'Sent. It should arrive in a few seconds.'
     :r.failed?`The push service refused it (${r.error}). Try again in a minute; if it keeps happening, turn notifications off and on again.`
     :r.removed?'This device is no longer subscribed. Turn notifications on again.'
     :'No device is set up for notifications yet.');
    await render(card);
   }
   else if(btn.matches('[data-notify-off]')){const sub=await subscription();if(sub){await post('/api/push/unsubscribe',{endpoint:sub.endpoint});await sub.unsubscribe().catch(()=>{})}await render(card)}
   else if(btn.matches('[data-notify-rename-save]')){await post('/api/push/devices/update',{id:btn.dataset.notifyRenameSave,name:q('.notify-rename',btn.closest('li')).value});await render(card)}
   else{await post('/api/push/devices/remove',{id:btn.dataset.notifyRemove});await render(card)}
  }catch(err){status(card,`That didn't work: ${err.message}`)}
  finally{if(btn.isConnected)btn.disabled=false}
 });
 card.addEventListener('change',e=>{
  const t=e.target;if(!me)return;
  const done=p=>p.catch(err=>status(card,`That didn't work: ${err.message}`));
  if(t.matches('[data-notify-kind]'))done(save(card,{kinds:[...card.querySelectorAll('[data-notify-kind]:checked')].map(x=>x.dataset.notifyKind)}));
  if(t.matches('[data-notify-quiet-on],[data-notify-quiet-start],[data-notify-quiet-end]'))done(save(card,{quiet:{on:q('[data-notify-quiet-on]',card).checked,start:q('[data-notify-quiet-start]',card).value,end:q('[data-notify-quiet-end]',card).value}}));
 });
 render(card);
}
// While Local AI is on screen, tell the appliance, so "finished" notifications don't buzz about what you're watching.
function heartbeat(){if(document.visibilityState==='visible')fetch('/api/push/presence',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'}).catch(()=>{})}
setInterval(heartbeat,30000);document.addEventListener('visibilitychange',heartbeat);heartbeat();
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',()=>setTimeout(mount,0),{once:true});else setTimeout(mount,0);
})();
