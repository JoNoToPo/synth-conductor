/* ---------- Analyse: turn a clip into a timeline of what the performer is doing ----------
   Voice: loudness and pitch every 20 ms from the soundtrack. Face: expression scores from MediaPipe's face tracker,
   about 10 times a second. Movement: how much the picture changes between those samples.
   From those, each stretch above the gate is tagged acting, singing or dancing. Nothing leaves the browser. */
const MP='https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const FACE_MODEL='https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
const HOP=0.02;          // seconds between audio frames
const VOICED=0.7;        // how clean a frame's pitch must be to count as voiced
const FACE_FPS=10;       // face and movement samples per second

/* ---- Voice ---- */
// Mono, and down to ~11 kHz: plenty for a voice's pitch, and 16x less work for the pitch search
async function decodeAudio(buf){
  const ctx=new OfflineAudioContext(1,1,44100);
  const ab=await ctx.decodeAudioData(buf);
  const n=ab.length, ch=ab.numberOfChannels, mono=new Float32Array(n);
  for(let c=0;c<ch;c++){const d=ab.getChannelData(c);for(let i=0;i<n;i++)mono[i]+=d[i]/ch}
  const k=Math.max(1,Math.round(ab.sampleRate/11025)), sr=ab.sampleRate/k, out=new Float32Array(Math.floor(n/k));
  for(let i=0;i<out.length;i++){let s=0;for(let j=0;j<k;j++)s+=mono[i*k+j];out[i]=s/k}
  return {x:out,sr,duration:ab.duration};
}
// YIN pitch: the lag where the signal best matches itself, as long as the match is clean (low aperiodicity)
function yin(x,start,win,sr,minF=55,maxF=1000){
  const maxLag=Math.min(Math.floor(sr/minF),win-1), minLag=Math.max(2,Math.floor(sr/maxF));
  const d=new Float32Array(maxLag+1);
  for(let tau=1;tau<=maxLag;tau++){let s=0;for(let i=0;i<win-maxLag;i++){const v=x[start+i]-x[start+i+tau];s+=v*v}d[tau]=s}
  let run=0, best=-1;
  for(let tau=1;tau<=maxLag;tau++){run+=d[tau];const cm=run?d[tau]*tau/run:1;d[tau]=cm}
  for(let tau=minLag;tau<=maxLag;tau++){if(d[tau]<0.2){while(tau+1<=maxLag&&d[tau+1]<d[tau])tau++;best=tau;break}}
  if(best<0)return {f0:0,clarity:0};
  // parabolic fit between lags for a finer pitch
  const a=d[best-1]??d[best], b=d[best], c=d[best+1]??d[best], den=a-2*b+c, off=den?0.5*(a-c)/den:0;
  return {f0:sr/(best+off),clarity:1-b};
}
function analyseVoice(audio){
  const {x,sr}=audio, hop=Math.round(HOP*sr), win=Math.round(0.045*sr), frames=[];
  for(let s=0;s+win<x.length;s+=hop){
    let e=0;for(let i=0;i<win;i++)e+=x[s+i]*x[s+i];
    const db=10*Math.log10(e/win+1e-10);
    const p=db>-80?yin(x,s,win,sr):{f0:0,clarity:0};   // quiet, breathy singing still has a pitch
    frames.push({t:s/sr,db,f0:p.f0,clarity:p.clarity,st:p.f0?12*Math.log2(p.f0/440)+69:null});
  }
  // Bridge dropouts of up to 60 ms inside a vowel (same pitch either side): a soft or breathy voice loses
  // its pitch for a frame or two, which would otherwise chop one sung note into syllable-sized pieces
  for(let i=1;i<frames.length-1;i++){
    if(frames[i].st!=null||frames[i-1].st==null)continue;
    let j=i;while(j<frames.length&&frames[j].st==null&&j-i<3)j++;
    if(j<frames.length&&frames[j].st!=null&&Math.abs(frames[j].st-frames[i-1].st)<1.5){
      for(let k=i;k<j;k++){const r=(k-i+1)/(j-i+1);frames[k].st=frames[i-1].st+(frames[j].st-frames[i-1].st)*r;
        frames[k].f0=440*2**((frames[k].st-69)/12);frames[k].clarity=Math.min(frames[i-1].clarity,frames[j].clarity);frames[k].bridged=true}
      i=j;
    }
  }
  // Octave slips: a lone frame an octave off its neighbours is folded back
  for(let i=1;i<frames.length-1;i++){const a=frames[i-1].st,b=frames[i].st,c=frames[i+1].st;
    if(a!=null&&b!=null&&c!=null&&Math.abs(a-c)<2&&Math.abs(Math.abs(b-a)-12)<1.5){frames[i].st+=a>b?12:-12;frames[i].f0=440*2**((frames[i].st-69)/12)}}
  return frames;
}
// Starting gate: 12 dB over the quietest tenth of the clip (its room noise)
function autoGate(frames){
  const dbs=frames.map(f=>f.db).sort((a,b)=>a-b);
  const floor=dbs[Math.floor(dbs.length*.1)]??-60, top=dbs[Math.floor(dbs.length*.98)]??-10;
  return Math.min(floor+12,top-6);
}

/* ---- Face and movement ---- */
let faceTracker=null;
async function loadFace(){
  if(faceTracker)return faceTracker;
  const vision=await import(MP);
  const files=await vision.FilesetResolver.forVisionTasks(MP+'/wasm');
  const opts=d=>({baseOptions:{modelAssetPath:FACE_MODEL,delegate:d},runningMode:'VIDEO',numFaces:1,outputFaceBlendshapes:true});
  try{faceTracker=await vision.FaceLandmarker.createFromOptions(files,opts('GPU'))}
  catch(e){faceTracker=await vision.FaceLandmarker.createFromOptions(files,opts('CPU'))}
  return faceTracker;
}
function seek(video,t){return new Promise(res=>{const done=()=>{video.removeEventListener('seeked',done);res()};video.addEventListener('seeked',done);video.currentTime=t})}
const avg=(...v)=>v.reduce((a,b)=>a+b,0)/v.length;
// How much the performer moves in one sample, about 0 sitting still, 0.3 talking to camera, 1 dancing
const moveScore=v=>Math.min(1,v.motion*20+(v.headMove||0)*3);
// The expression scores that matter for scoring, out of the ~50 the tracker gives
function moodFrom(bs){
  const g=n=>bs[n]??0;
  const smile=avg(g('mouthSmileLeft'),g('mouthSmileRight'));
  const frown=avg(g('mouthFrownLeft'),g('mouthFrownRight'));
  const browDown=avg(g('browDownLeft'),g('browDownRight'));
  const browUp=g('browInnerUp');
  const eyesWide=avg(g('eyeWideLeft'),g('eyeWideRight'));
  const eyesShut=avg(g('eyeBlinkLeft'),g('eyeBlinkRight'));
  const jaw=g('jawOpen');
  return {
    // brighter when smiling, darker when frowning, scowling or pleading (inner brows up)
    valence:Math.max(-1,Math.min(1,smile*1.4-frown*1.2-browDown*.8-browUp*.4)),
    // how big the expression is, whatever its colour
    intensity:Math.min(1,Math.max(jaw*.9,browUp,browDown,eyesWide*1.2,smile*.8,frown)),
    smile,frown,browDown,browUp,eyesWide,eyesShut,jaw
  };
}
async function analyseVisual(video,onProgress){
  const tracker=await loadFace().catch(e=>{console.warn('Face tracker unavailable',e);return null});
  const small=document.createElement('canvas');small.width=64;small.height=36;
  const sg=small.getContext('2d',{willReadFrequently:true});
  const out=[];let prev=null;
  const n=Math.floor(video.duration*FACE_FPS);
  for(let i=0;i<=n;i++){
    const t=Math.min(i/FACE_FPS,video.duration-0.01);
    await seek(video,t);
    // movement: average change of a tiny grey copy of the frame
    sg.drawImage(video,0,0,64,36);
    const px=sg.getImageData(0,0,64,36).data, grey=new Float32Array(64*36);
    for(let j=0;j<grey.length;j++)grey[j]=(px[j*4]+px[j*4+1]+px[j*4+2])/765;
    let motion=0;if(prev){for(let j=0;j<grey.length;j++)motion+=Math.abs(grey[j]-prev[j]);motion/=grey.length}
    prev=grey;
    let face=null, head=null;
    if(tracker){
      const r=tracker.detectForVideo(video,Math.round(t*1000)+1);
      if(r.faceBlendshapes&&r.faceBlendshapes[0]){
        const bs={};for(const c of r.faceBlendshapes[0].categories)bs[c.categoryName]=c.score;
        face=moodFrom(bs);
        const nose=r.faceLandmarks[0][1];head={x:nose.x,y:nose.y};
      }
    }
    out.push({t,motion,face,head});
    onProgress&&onProgress(i/n);
  }
  // head movement joins picture change, so nodding and turning count even on a still background
  for(let i=1;i<out.length;i++){const a=out[i-1].head,b=out[i].head;out[i].headMove=a&&b?Math.hypot(b.x-a.x,b.y-a.y):0}
  return {samples:out,hasFace:!!tracker,faceSeen:out.filter(s=>s.face).length/Math.max(1,out.length)};
}

/* ---- Sections and modes ---- */
// Stretches above the gate, joined across short breaths, each with its guess and the reasons for it
function findSections(frames,visual,gate){
  const on=frames.map(f=>f.db>gate);
  const secs=[];let s=-1,lastOn=-1;
  const GAP=Math.round(0.3/HOP), MIN=Math.round(0.25/HOP);
  for(let i=0;i<=on.length;i++){
    if(i<on.length&&on[i]){if(s<0)s=i;lastOn=i}
    else if(s>=0&&(i===on.length||i-lastOn>GAP)){if(lastOn-s>=MIN)secs.push({a:s,b:lastOn});s=-1}
  }
  // quiet stretches with lots of movement are candidates for dancing
  const quiet=[];let qs=0;
  for(const sec of [...secs,{a:frames.length,b:frames.length}]){if(sec.a-qs>Math.round(1.5/HOP))quiet.push({a:qs,b:sec.a-1,quiet:true});qs=sec.b+1}
  const all=[...secs,...quiet].sort((p,q)=>p.a-q.a);
  const out=all.map(sec=>describe(sec,frames,visual,gate)).filter(Boolean);
  // Performers rarely flip between singing and speaking phrase by phrase. When some of the clip is clearly sung,
  // in-between phrases (soft, gliding, half-spoken) and ones too short to judge lean the same way
  const clearlySung=out.some(s=>s.auto==='singing'&&s.sing>0.6);
  for(const s of out)if(s.auto==='acting'&&s.voicedN>=12&&clearlySung&&s.sing>=0.12){
    s.auto='singing';s.why=`between sung and spoken (${Math.round(s.sing*100)}%), so sung like the rest of the clip`}
  for(const s of out)if(s.auto==='acting'&&s.voicedN<12){
    const near=out.filter(o=>o!==s&&o.voicedN>=12).sort((p,q)=>Math.abs(p.t0-s.t0)-Math.abs(q.t0-s.t0))[0];
    if(near){s.auto=near.auto;s.why='too short to tell, so like the phrase next to it'}}
  return out;
}
function describe(sec,frames,visual,gate){
  const t0=frames[sec.a].t, t1=frames[sec.b].t+HOP;
  const vs=visual?visual.samples.filter(v=>v.t>=t0&&v.t<=t1):[];
  const move=vs.length?avg(...vs.map(moveScore)):0;   // ~0 still, ~1 dancing
  const faces=vs.filter(v=>v.face).map(v=>v.face);
  const mood=faces.length?avg(...faces.map(f=>f.valence)):0, intensity=faces.length?avg(...faces.map(f=>f.intensity)):0;
  if(sec.quiet){
    if(move<0.5)return null;   // a performer shifting about in a pause isn't dancing
    return {t0,t1,auto:'dancing',mode:null,move,mood,intensity,sing:0,voiced:0,why:'no voice, lots of movement'};
  }
  const fr=frames.slice(sec.a,sec.b+1), above=fr.filter(f=>f.db>gate);
  const isV=f=>f.st!=null&&f.clarity>VOICED;
  const voicedF=above.filter(isV);
  // Singing keeps the voice going: vowels stretched over long unbroken runs. Speech breaks into
  // syllables of 100 to 200 ms between consonants. So: how much of the voiced time sits in runs of 260 ms or more
  let longRun=0,run=0;
  for(let i=0;i<=fr.length;i++){if(i<fr.length&&isV(fr[i]))run++;else{if(run>=13)longRun+=run;run=0}}
  const sustained=longRun/Math.max(1,voicedF.length);
  // Notes: stretches of 160 ms or more within half a semitone of where they started (allows vibrato and scoops)
  let held=0,start=-1;
  for(let i=0;i<=fr.length;i++){
    const ok=i<fr.length&&isV(fr[i]);
    if(ok&&start>=0&&Math.abs(fr[i].st-fr[start].st)<0.6)continue;
    if(start>=0&&i-start>=8)held+=i-start;
    start=ok?i:-1;
  }
  const heldShare=held/Math.max(1,voicedF.length);
  // Melody range: the clearest difference between singing and talking in the test clips. Talking stayed
  // within 3 to 5 semitones; the same performer singing (soft and sombre, or full and hopeful) spanned 9 to 15.
  // Percentiles, so a stray octave slip doesn't widen it
  const sorted=voicedF.map(f=>f.st).sort((p,q)=>p-q), pc=q=>sorted[Math.floor((sorted.length-1)*q)];
  const range=sorted.length>=12?pc(.95)-pc(.05):0;
  const rangeScore=Math.max(0,Math.min(1,(range-5)/5));   // 5 semitones or less: talking; 10 or more: a melody
  const sing=Math.min(1,0.7*rangeScore+0.3*sustained);
  const auto=move>0.6&&sing<0.3?'dancing':sing>0.45?'singing':'acting';
  const pct=v=>Math.round(v*100)+'%';
  // Energy: how much voice there is and how strongly it comes over the room noise, plus how big the face is.
  // In the test takes this, not the face, told the sombre take (quiet, broken up) from the hopeful one (full, sustained)
  const vfrac=voicedF.length/Math.max(1,fr.length);
  const loud=voicedF.length?avg(...voicedF.map(f=>f.db))-gate:0;
  const energy=Math.min(1,0.45*vfrac+0.35*Math.max(0,Math.min(1,(loud-15)/25))+0.2*intensity);
  const st=Math.round(range);
  const why=auto==='singing'?`melody spans ${st} semitones, long vowels ${pct(sustained)}`
    :auto==='dancing'?'more movement than voice'
    :`speech-like: pitch stays within ${st} semitones`;
  const notes=voicedF.map(f=>f.st);
  return {t0,t1,auto,mode:null,move,mood,intensity,sing,sustained,heldShare,range,energy,loud,vfrac,voicedN:voicedF.length,why,
    pitchLow:notes.length?Math.min(...notes):null,pitchHigh:notes.length?Math.max(...notes):null};
}
