/* ---------- Timeline: load a clip, run the analysis, and draw what it found ----------
   Lanes from the top: sections (by mode), voice loudness with the draggable gate, pitch, face mood, movement. */
const $=id=>document.getElementById(id);
const state={keyPick:'auto',tuneToVoice:true,file:null,audio:null,frames:null,visual:null,gate:-40,sections:[],duration:0,plan:null,music:null,clipMood:'neutral'};
const MODE_COL={acting:'#83b9a9',singing:'#d6ab52',dancing:'#b59ad7'};
const MODE_NAME={acting:'Acting',singing:'Singing',dancing:'Dancing',ignore:'Ignore'};
const video=$('video'), cv=$('tl'), g=cv.getContext('2d');

function setStatus(t){$('status').textContent=t||''}
const fmt=t=>`${Math.floor(t/60)}:${(t%60).toFixed(1).padStart(4,'0')}`;

/* ---- Loading ---- */
const drop=$('drop');
$('file').addEventListener('change',e=>e.target.files[0]&&load(e.target.files[0]));
drop.addEventListener('dragover',e=>{e.preventDefault();drop.classList.add('over')});
drop.addEventListener('dragleave',()=>drop.classList.remove('over'));
drop.addEventListener('drop',e=>{e.preventDefault();drop.classList.remove('over');const f=e.dataTransfer.files[0];f&&load(f)});

async function load(file){
  state.file=file;
  $('stage').hidden=false;drop.classList.add('compact');drop.querySelector('strong').textContent='Choose another clip';$('tlWrap').hidden=false;$('exportBtn').disabled=true;$('scoreBtn').disabled=true;$('wavBtn').disabled=true;$('segList').innerHTML='';clearMusic();
  video.src=URL.createObjectURL(file);
  await new Promise((res,rej)=>{video.onloadedmetadata=res;video.onerror=()=>rej(new Error('video'))}).catch(()=>null);
  if(!video.duration){setStatus('This browser can’t open that video. Try Chrome or Edge, or an .mp4 or .webm file.');return}
  state.duration=video.duration;
  try{
    setStatus('Listening to the voice…');
    state.audio=await decodeAudio(await file.arrayBuffer());
    state.frames=analyseVoice(state.audio);
    state.gate=autoGate(state.frames);
  }catch(e){
    console.warn(e);state.frames=[];setStatus('Couldn’t read the soundtrack; carrying on with the picture only.');
  }
  draw();
  setStatus('Loading the face tracker…');
  video.muted=true;
  state.visual=await analyseVisual(video,p=>{setStatus(`Watching the performance… ${Math.round(p*100)}%`);if(Math.round(p*100)%10===0)draw()});
  video.muted=false;await seek(video,0);
  const notes=[];
  if(!state.visual.hasFace)notes.push('the face tracker couldn’t load, so mood is missing');
  else if(state.visual.faceSeen<.5)notes.push(`a face was found in only ${Math.round(state.visual.faceSeen*100)}% of the clip`);
  setStatus(notes.length?'Done, but '+notes.join('; ')+'.':'');
  resection();
  $('exportBtn').disabled=false;$('scoreBtn').disabled=false;
}

/* ---- Sections ---- */
function resection(){
  const old=state.sections;
  state.sections=state.frames&&state.frames.length?findSections(state.frames,state.visual,state.gate):[];
  // keep a manual choice when its section survives a gate change
  for(const s of state.sections){const o=old.find(o=>Math.abs(o.t0-s.t0)<.3&&Math.abs(o.t1-s.t1)<.6);s.mode=o?o.mode:null;s.mood=o?o.mood:state.clipMood}
  if(state.plan)clearMusic('The sections changed. Score it again to hear them.');
  renderList();draw();
}
const modeOf=s=>s.mode||s.auto;
function renderList(){
  const ol=$('segList');ol.innerHTML='';
  state.sections.forEach((s,i)=>{
    const li=document.createElement('li');li.dataset.i=i;
    const sel=document.createElement('select');
    for(const m of ['auto','acting','singing','dancing','ignore']){
      const o=document.createElement('option');o.value=m;o.textContent=m==='auto'?`Auto: ${MODE_NAME[s.auto]}`:MODE_NAME[m];
      if((s.mode||'auto')===m)o.selected=true;sel.appendChild(o)}
    sel.addEventListener('click',e=>e.stopPropagation());
    sel.addEventListener('change',()=>{s.mode=sel.value==='auto'?null:sel.value;draw();stale()});
    const mood=document.createElement('select');
    for(const [k,m] of Object.entries(MOODS)){const o=document.createElement('option');o.value=k;o.textContent=m.label;if((s.mood||'neutral')===k)o.selected=true;mood.appendChild(o)}
    mood.addEventListener('click',e=>e.stopPropagation());
    mood.addEventListener('change',()=>{s.mood=mood.value;stale()});
    const sels=document.createElement('div');sels.className='sel';sels.append(sel,mood);
    const sw=document.createElement('i');sw.className='sw '+modeOf(s);sw.style.cssText='display:inline-block;width:10px;height:10px;border-radius:3px';
    const mid=document.createElement('div');
    mid.innerHTML=`<div class="t">${fmt(s.t0)} – ${fmt(s.t1)}</div><div class="why"></div>`;
    mid.querySelector('.why').textContent=s.why;
    li.append(sw,mid,sels);
    li.addEventListener('click',()=>{video.currentTime=s.t0});
    ol.appendChild(li);
  });
  if(!state.sections.length){const li=document.createElement('li');li.textContent='Nothing above the gate yet. Try lowering it.';ol.appendChild(li)}
}

/* ---- Drawing ---- */
const L={pad:44,top:6};
function lanes(h){
  const rows=[['sections',.09],['music',.11],['voice',.24],['pitch',.22],['mood',.18],['movement',.16]];
  let y=L.top;const out={};const avail=h-L.top-18;
  for(const [k,f] of rows){out[k]={y,h:avail*f-6};y+=avail*f}
  return out;
}
const DB_MIN=-70, DB_MAX=0;
function draw(){
  const dpr=devicePixelRatio||1, w=cv.clientWidth, h=cv.clientHeight;
  if(cv.width!==w*dpr||cv.height!==h*dpr){cv.width=w*dpr;cv.height=h*dpr}
  g.setTransform(dpr,0,0,dpr,0,0);g.clearRect(0,0,w,h);
  if(!state.duration)return;
  const ln=lanes(h), X=t=>L.pad+(t/state.duration)*(w-L.pad-8);
  g.font='11px "Instrument Sans",system-ui,sans-serif';g.textBaseline='middle';
  for(const [k,r] of Object.entries(ln)){
    g.fillStyle='#2b211b';g.fillRect(L.pad,r.y,w-L.pad-8,r.h);
    g.fillStyle='#a99a8b';g.fillText({sections:'Mode',music:'Music',voice:'Voice',pitch:'Pitch',mood:'Face',movement:'Move'}[k],4,r.y+r.h/2);
  }
  // seconds along the bottom
  g.fillStyle='#a99a8b';g.textBaseline='top';
  const step=state.duration>60?10:state.duration>20?5:1;
  for(let t=0;t<=state.duration;t+=step){g.fillText(t+'s',X(t)-6,h-14)}
  g.textBaseline='middle';

  // sections
  const rs=ln.sections;
  for(const s of state.sections){const m=modeOf(s);if(m==='ignore')continue;
    g.fillStyle=MODE_COL[m];g.globalAlpha=.85;g.fillRect(X(s.t0),rs.y,Math.max(2,X(s.t1)-X(s.t0)),rs.h);g.globalAlpha=1;
    if(X(s.t1)-X(s.t0)>50){g.fillStyle='#16110e';g.fillText(MODE_NAME[m],X(s.t0)+5,rs.y+rs.h/2)}}

  // music: the chords it chose, coloured by mood
  const rmu=ln.music, MOOD_COL={sombre:'#5d6f8a',neutral:'#6e6258',hopeful:'#c9a45c'};
  if(state.plan)for(const wd of state.plan.wins){
    const x0=X(wd.start),x1=X(wd.end);g.fillStyle=MOOD_COL[wd.mood];g.globalAlpha=state.plan.climax===wd?1:.75;
    g.fillRect(x0+1,rmu.y,Math.max(2,x1-x0-2),rmu.h);g.globalAlpha=1;
    if(x1-x0>22){g.fillStyle='#16110e';g.fillText(wd.name+(state.plan.climax===wd?' ▲':''),x0+5,rmu.y+rmu.h/2)}}
  else{g.fillStyle='#5a4a3e';g.fillText(state.sections.length?'Press Score it':'',L.pad+8,rmu.y+rmu.h/2)}

  const fr=state.frames||[];
  // voice loudness + gate
  const rv=ln.voice, Yv=db=>rv.y+rv.h-(Math.max(DB_MIN,Math.min(DB_MAX,db))-DB_MIN)/(DB_MAX-DB_MIN)*rv.h;
  for(const f of fr){const above=f.db>state.gate;g.fillStyle=above?'#f2e9da':'#5a4a3e';
    const x=X(f.t),y=Yv(f.db);g.fillRect(x,y,Math.max(1,X(f.t+HOP)-x),rv.y+rv.h-y)}
  const gy=Yv(state.gate);g.strokeStyle='#d6ab52';g.setLineDash([5,4]);g.lineWidth=1.5;
  g.beginPath();g.moveTo(L.pad,gy);g.lineTo(w-8,gy);g.stroke();g.setLineDash([]);
  g.fillStyle='#d6ab52';g.fillText(`gate ${Math.round(state.gate)} dB`,w-90,gy-8);

  // pitch, as notes: dots between the clip's lowest and highest sung notes
  const rp=ln.pitch, sts=fr.filter(f=>f.st!=null&&f.db>state.gate&&f.clarity>VOICED).map(f=>f.st);
  if(sts.length){
    const lo=Math.floor(Math.min(...sts))-1, hi=Math.ceil(Math.max(...sts))+1, Yp=st=>rp.y+rp.h-(st-lo)/(hi-lo)*rp.h;
    g.strokeStyle='#3d3027';g.lineWidth=1;
    for(let n=Math.ceil(lo/12)*12;n<=hi;n+=12){g.beginPath();g.moveTo(L.pad,Yp(n));g.lineTo(w-8,Yp(n));g.stroke();
      g.fillStyle='#5a4a3e';g.fillText('C'+(n/12-1),L.pad+3,Yp(n)-6)}
    for(const f of fr){if(f.st==null||f.db<=state.gate||f.clarity<=VOICED)continue;
      g.fillStyle='#d6ab52';g.fillRect(X(f.t),Yp(f.st)-1.5,Math.max(2,X(f.t+HOP)-X(f.t)),3)}
  }

  // face mood: brightness line around the middle, expression size as a shaded band
  const rm=ln.mood, vis=state.visual?state.visual.samples:[];
  const mid=rm.y+rm.h/2;g.strokeStyle='#3d3027';g.beginPath();g.moveTo(L.pad,mid);g.lineTo(w-8,mid);g.stroke();
  g.fillStyle='rgba(181,154,215,.25)';
  for(const v of vis){if(!v.face)continue;const hh=v.face.intensity*rm.h/2;g.fillRect(X(v.t),mid-hh,Math.max(2,X(1/FACE_FPS)-X(0)),hh*2)}
  g.strokeStyle='#83b9a9';g.lineWidth=2;g.beginPath();let pen=false;
  const sm=smooth(vis.map(v=>v.face?v.face.valence:null),3);
  vis.forEach((v,i)=>{if(sm[i]==null){pen=false;return}const y=mid-sm[i]*rm.h/2;pen?g.lineTo(X(v.t),y):g.moveTo(X(v.t),y);pen=true});
  g.stroke();
  g.fillStyle='#5a4a3e';g.fillText('bright',w-46,rm.y+7);g.fillText('dark',w-38,rm.y+rm.h-7);

  // movement
  const rmv=ln.movement;g.fillStyle='#b59ad7';
  for(const v of vis){const m=moveScore(v);g.fillRect(X(v.t),rmv.y+rmv.h-m*rmv.h,Math.max(2,X(1/FACE_FPS)-X(0)-1),m*rmv.h)}

  // playhead
  const px=X(video.currentTime||0);g.strokeStyle='#f2e9da';g.lineWidth=1;g.beginPath();g.moveTo(px,L.top);g.lineTo(px,h-18);g.stroke();
}
function smooth(a,r){return a.map((v,i)=>{if(v==null)return null;let s=0,n=0;for(let j=i-r;j<=i+r;j++)if(a[j]!=null){s+=a[j];n++}return s/n})}

/* ---- Gate drag and seeking ---- */
let dragging=false;
function evtPos(e){const r=cv.getBoundingClientRect();return {x:e.clientX-r.left,y:e.clientY-r.top}}
cv.addEventListener('pointerdown',e=>{
  if(!state.duration)return;
  const p=evtPos(e), rv=lanes(cv.clientHeight).voice;
  if(p.y>=rv.y-6&&p.y<=rv.y+rv.h+6){dragging=true;cv.setPointerCapture(e.pointerId);moveGate(p.y);return}
  const w=cv.clientWidth;video.currentTime=Math.max(0,Math.min(state.duration,(p.x-L.pad)/(w-L.pad-8)*state.duration));draw();
});
cv.addEventListener('pointermove',e=>{if(dragging)moveGate(evtPos(e).y)});
cv.addEventListener('pointerup',()=>{if(dragging){dragging=false;resection()}});
function moveGate(y){const rv=lanes(cv.clientHeight).voice;
  state.gate=Math.round(DB_MIN+(rv.y+rv.h-y)/rv.h*(DB_MAX-DB_MIN));state.gate=Math.max(DB_MIN+2,Math.min(DB_MAX-2,state.gate));draw()}

/* ---- Playback follow ---- */
function tick(){
  draw();
  const t=video.currentTime;
  document.querySelectorAll('#segList li').forEach(li=>{const s=state.sections[li.dataset.i];li.classList.toggle('now',!!s&&t>=s.t0&&t<=s.t1)});
  if(!video.paused)requestAnimationFrame(tick);
}
video.addEventListener('play',()=>requestAnimationFrame(tick));
video.addEventListener('seeked',()=>requestAnimationFrame(tick));
addEventListener('resize',draw);

/* ---- Export ---- */
$('exportBtn').addEventListener('click',()=>{
  const data={clip:state.file&&state.file.name,duration:state.duration,gateDb:state.gate,
    sections:state.sections.map(s=>({start:+s.t0.toFixed(2),end:+s.t1.toFixed(2),mode:modeOf(s),auto:s.auto,why:s.why,
      mood:+s.mood.toFixed(2),intensity:+s.intensity.toFixed(2),movement:+s.move.toFixed(2),singing:+s.sing.toFixed(2)})),
    voice:(state.frames||[]).map(f=>[+f.t.toFixed(2),+f.db.toFixed(1),f.st==null?null:+f.st.toFixed(2)]),
    face:(state.visual?state.visual.samples:[]).map(v=>[+v.t.toFixed(2),v.face?+v.face.valence.toFixed(2):null,v.face?+v.face.intensity.toFixed(2):null,+moveScore(v).toFixed(3)])};
  const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(data)],{type:'application/json'}));
  a.download=(state.file?state.file.name.replace(/\.[^.]+$/,''):'clip')+'-analysis.json';a.click();
});

/* ---- Scoring and playback ---- */
const mctx={ctx:null,src:null,gain:null};
function clearMusic(msg){stopMusic();state.plan=null;state.music=null;$('wavBtn').disabled=true;$('keyInfo').textContent=msg||'';draw()}
function stale(){if(state.plan)$('keyInfo').textContent='Changed since the last score. Press Score it to hear it.'}
(()=>{const sel=$('keyPick');
  for(const q of ['maj','min'])for(let pc=0;pc<12;pc++){const o=document.createElement('option');o.value=pc+':'+q;
    o.textContent=spell(q==='min'?(pc+3)%12:pc,pc)+(q==='min'?' minor':' major');sel.appendChild(o)}
  sel.addEventListener('change',()=>{state.keyPick=sel.value;stale()})})();
$('tuneVoice').addEventListener('change',e=>{state.tuneToVoice=e.target.checked;stale()});
$('clipMood').addEventListener('change',e=>{state.clipMood=e.target.value;for(const s of state.sections)s.mood=state.clipMood;renderList();stale()});
$('scoreBtn').addEventListener('click',async()=>{
  const btn=$('scoreBtn');btn.disabled=true;btn.textContent='Writing…';
  try{
    stopMusic();
    state.plan=composePlan(state);
    if(!state.plan){$('keyInfo').textContent='Nothing to score: no sections above the gate.';return}
    state.music=await renderPlan(state.plan,state);
    const k=state.plan.key;
    const [c0,c1]=state.plan.tuneRange, cs=c=>`${Math.abs(c)} cents ${c<0?'flat':'sharp'}`;
    const tuneTxt=!state.tuneToVoice?' Tuned to standard pitch.':c0===c1?(c0?` Tuned to the voice: ${cs(c0)}.`:''):` Tuned to the voice, phrase by phrase: from ${cs(c0)} to ${cs(c1)}.`;
    $('keyInfo').textContent=`Key: ${state.plan.keyName}${k.picked?' (your pick)':k.conf<.8?` (${Math.round(k.conf*100)}% of the held notes are in it; the singing wanders)`:''}.${tuneTxt} ${state.plan.wins.length} chords`+
      (state.plan.climax?`, building to ${fmt(state.plan.climax.t0)} ▲.`:'.')+' Press play on the video.';
    $('wavBtn').disabled=false;draw();
    if(!video.paused)startMusic();
  }finally{btn.disabled=false;btn.textContent='Score it again'}
});
function startMusic(){
  if(!state.music)return;
  if(!mctx.ctx){mctx.ctx=new AudioContext();mctx.gain=mctx.ctx.createGain();mctx.gain.connect(mctx.ctx.destination)}
  mctx.ctx.resume();stopMusic();
  mctx.gain.gain.value=+$('musicLvl').value;
  const s=mctx.src=mctx.ctx.createBufferSource();s.buffer=state.music;s.connect(mctx.gain);
  s.start(0,Math.min(video.currentTime,state.music.duration-.01));
}
function stopMusic(){if(mctx.src){try{mctx.src.stop()}catch(e){}mctx.src=null}}
video.addEventListener('play',startMusic);
video.addEventListener('pause',stopMusic);
video.addEventListener('seeking',()=>{stopMusic()});
video.addEventListener('seeked',()=>{if(!video.paused)startMusic()});
video.addEventListener('ratechange',()=>{if(mctx.src)mctx.src.playbackRate.value=video.playbackRate});
$('musicLvl').addEventListener('input',e=>{if(mctx.gain)mctx.gain.gain.value=+e.target.value});
$('wavBtn').addEventListener('click',()=>{if(!state.music)return;const a=document.createElement('a');a.href=URL.createObjectURL(toWav(state.music));
  a.download=(state.file?state.file.name.replace(/\.[^.]+$/,''):'clip')+'-score.wav';a.click()});
