/* ---------- Compose: write and render a score from the analysis and the moods you set ----------
   You say the feeling (sombre, neutral or hopeful, per section). It does the craft: finds the key from the sung
   notes, picks chords that fit each phrase, times changes to phrase starts and held notes, keeps out of the
   voice's way, builds toward the biggest moment it can see coming, and resolves at the end.
   Rendered offline (no latency, and the same result every time), then played in sync with the video. */

// Sound recipes in Synth Conductor 1.0's format: [wave, detune cents, frequency ratio, level, own fade seconds]
// (copied from 1.0's audio.js for the prototype; a shared sounds file is a roadmap item)
const G_SOUNDS={
  strings:{osc:[['sawtooth',-5,1,.4],['sawtooth',5,1,.4],['sawtooth',0,2,.08]],a:.45,d:.6,s:.8,r:1.6,cut:1500},
  glass:{osc:[['sine',0,1,.55],['sine',4,2,.28],['triangle',-4,3,.09],['sine',0,4,.06]],a:.5,d:.8,s:.9,r:1.8,cut:5200},
  pad:{osc:[['sawtooth',-8,1,.5],['sawtooth',8,1,.5],['sine',0,.5,.6]],a:.3,d:.5,s:.75,r:1.4,cut:2200},
  piano:{osc:[['sine',-1.2,1,.42,12],['sine',1.2,1,.36,14],['sine',0,2.002,.26,5],['triangle',0,3.006,.11,2],['sine',0,4.012,.07,.9]],a:.002,d:1.2,s:.35,r:.6,cut:5200,strike:true},
  bass:{osc:[['sine',0,1,.8],['triangle',0,2,.12]],a:.25,d:.5,s:.85,r:1.2,cut:900},
};
// How each mood is played
const MOODS={
  sombre:{label:'Sombre',pad:'strings',padLvl:.16,cut:1300,bassLvl:.32,keys:'toll',verb:.42,
    pref:{vi:1,ii:.85,IV:.8,iii:.5,V:.45,I:.4},home:'vi'},
  neutral:{label:'Neutral',pad:'pad',padLvl:.12,cut:2000,bassLvl:.28,keys:'chord',verb:.34,
    pref:{I:.8,vi:.8,IV:.8,V:.6,ii:.6,iii:.4},home:'I'},
  hopeful:{label:'Hopeful',pad:'glass',padLvl:.15,cut:3600,bassLvl:.26,keys:'arp',verb:.32,
    pref:{I:1,IV:.9,V:.85,vi:.6,ii:.5,iii:.3},home:'I'},
};
// The diatonic chords used, on the major scale of the clip's key (vi is the relative minor's home chord)
const DEG={I:[0,'maj'],ii:[2,'min'],iii:[4,'min'],IV:[5,'maj'],V:[7,'maj'],vi:[9,'min'],
  // Chords from outside the key, for melodies with accidentals: II and III lean into V and vi, iv, ♭VI and ♭VII are
  // borrowed from the minor. They score low on taste, so they're only chosen when the held notes clearly call for them
  II:[2,'maj'],III:[4,'maj'],iv:[5,'min'],bVI:[8,'maj'],bVII:[10,'maj']};
const BORROWED={II:.1,III:.15,iv:.2,bVI:.15,bVII:.2};
const MAJ_PROFILE=[6.35,2.23,3.48,2.33,4.38,4.09,2.52,5.19,2.39,3.66,2.29,2.88];
const PCN=['C','D♭','D','E♭','E','F','F♯','G','A♭','A','B♭','B'];
const SHARPS=['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B'], FLATS=['C','D♭','D','E♭','E','F','G♭','G','A♭','A','B♭','B'];
const spell=(tonic,pc)=>([0,2,4,7,9,11].includes(tonic)?SHARPS:FLATS)[((pc%12)+12)%12];   // sharp keys spell sharps, flat keys flats
const mtof=m=>440*2**((m-69)/12);
const isVoiced=f=>f.st!=null&&f.clarity>VOICED;

/* ---- Tuning: singers without a reference pitch sit between the piano's notes, and drift from phrase to phrase.
   The test takes wandered from 30 cents flat to 50 sharp. So each phrase's tuning is measured from its steady
   held notes (where the voice isn't gliding), and the music is retuned to match it, phrase by phrase ---- */
function tuningOf(frames,t0,t1){
  let x=0,y=0,n=0;
  for(let i=2;i<frames.length;i++){const f=frames[i],a=frames[i-1],b=frames[i-2];
    if(f.t<t0||f.t>t1||!isVoiced(f)||a.st==null||b.st==null||Math.abs(f.st-a.st)>.25||Math.abs(a.st-b.st)>.25)continue;
    const ang=2*Math.PI*f.st;x+=Math.cos(ang);y+=Math.sin(ang);n++}
  // the average position between semitones, on a circle so +45 and -45 cents don't cancel into nonsense
  return n<6?{cents:0,conf:0}:{cents:Math.round(Math.atan2(y,x)/(2*Math.PI)*100),conf:Math.hypot(x,y)/n};
}
const pcOf=(st,cents)=>((Math.round(st-cents/100)%12)+12)%12;

/* ---- Notes: the sung notes the ear hears, without the slides between them. A note is a stretch of 100 ms or more
   holding within a third of a semitone; its pitch is its median. Slides, scoops and wobbles are left out, so they
   no longer drag the key and chords toward notes that were only passed through ---- */
function notesOf(frames,t0,t1){
  const out=[];let run=[];
  const flush=()=>{if(run.length>=5){const s=run.map(f=>f.st).sort((a,b)=>a-b);out.push({t0:run[0].t,t1:run[run.length-1].t+HOP,st:s[s.length>>1],dur:run.length*HOP})}run=[]};
  for(const f of frames){
    if(f.t<t0||f.t>t1)continue;
    if(!isVoiced(f)){flush();continue}
    if(run.length){const ref=run.map(r=>r.st).sort((a,b)=>a-b)[run.length>>1];if(Math.abs(f.st-ref)>.33)flush()}
    run.push(f);
  }
  flush();return out;
}

/* ---- Key: the major scale (and its relative minor) that best fits every sung note, weighted by length ---- */
function findKey(frames,sections){
  const h=new Array(12).fill(0);
  for(const s of sections){if((s.mode||s.auto)==='ignore')continue;
    for(const nt of notesOf(frames,s.t0,s.t1))h[pcOf(nt.st,s.cents||0)]+=nt.dur}
  const total=h.reduce((a,b)=>a+b,0);
  if(!total)return {tonic:0,conf:0};
  // Mostly: which scale holds the most of the held notes. The classic key profile only breaks near-ties, since on
  // its own it picked G♭ major for a take that leaned hard on E natural
  let best=0,bestR=-2,bestCov=0;
  for(let k=0;k<12;k++){
    const cov=[0,2,4,5,7,9,11].reduce((a,s)=>a+h[(k+s)%12],0)/total;
    const r=corr(h,MAJ_PROFILE.map((_,i)=>MAJ_PROFILE[(i-k+12)%12]));
    const sc=cov+.15*r;if(sc>bestR){bestR=sc;best=k;bestCov=cov}}
  return {tonic:best,conf:bestCov,hist:h};
}
function corr(a,b){const ma=avg(...a),mb=avg(...b);let n=0,da=0,db=0;for(let i=0;i<a.length;i++){n+=(a[i]-ma)*(b[i]-mb);da+=(a[i]-ma)**2;db+=(b[i]-mb)**2}return n/Math.sqrt(da*db||1)}
const chordPcs=(tonic,deg)=>{const [r,q]=DEG[deg];const root=(tonic+r)%12;return [root,(root+(q==='maj'?4:3))%12,(root+7)%12]};
const chordName=(tonic,deg)=>{const [r,q]=DEG[deg];return spell(tonic,tonic+r)+(q==='min'?'m':'')};

/* ---- Chord windows: each phrase split into 1.5 to 3 s pieces, cut where a new sung note starts ---- */
function windowsFor(sec,frames,state){
  const mode=sec.mode||sec.auto, L=sec.t1-sec.t0;
  const per=mode==='acting'?4.5:1.7;           // under dialogue, change chords rarely
  const n=Math.max(1,Math.round(L/per));
  const onsets=[];for(let i=1;i<frames.length;i++){const f=frames[i];if(f.t>sec.t0&&f.t<sec.t1&&isVoiced(f)&&!isVoiced(frames[i-1]))onsets.push(f.t)}
  const cuts=[sec.t0];
  for(let k=1;k<n;k++){const ideal=sec.t0+L*k/n;
    const near=onsets.filter(t=>Math.abs(t-ideal)<.5).sort((a,b)=>Math.abs(a-ideal)-Math.abs(b-ideal))[0];
    cuts.push(near??ideal)}
  cuts.push(sec.t1);
  const out=[];for(let k=0;k<n;k++){const w={t0:cuts[k],t1:cuts[k+1],sec,mood:sec.mood||'neutral',mode,pcs:new Array(12).fill(0),top:-99};
    for(const nt of notesOf(frames,w.t0,w.t1))w.pcs[pcOf(nt.st,sec.cents||0)]+=nt.dur*(nt.dur>.3?2:1);
    for(const f of frames)if(f.t>=w.t0&&f.t<w.t1&&isVoiced(f))w.top=Math.max(w.top,f.st+(f.db-sec.loud)/12)
    // Tuning drifts inside a phrase too, so each chord follows the held notes under it when there are enough
    const nts=notesOf(frames,w.t0,w.t1), held=nts.reduce((a,x)=>a+x.dur,0);
    w.cents=sec.cents||0;
    if(held>=.2&&state.tuneToVoice!==false){let x=0,y=0;for(const nt of nts){const g=2*Math.PI*nt.st;x+=Math.cos(g)*nt.dur;y+=Math.sin(g)*nt.dur}
      // kept within half a semitone of the phrase's tuning, so a note sitting right between two keys doesn't flip
      // the whole chord a semitone (+48 and -52 cents are the same place, read from opposite sides)
      const raw=Math.round(Math.atan2(y,x)/(2*Math.PI)*100), base=sec.cents||0;
      // and only nudged (up to 20 cents): retuning the whole band further than that between chords sounds seasick
      w.cents=base+Math.max(-20,Math.min(20,((raw-base+150)%100+100)%100-50));
      for(let i=0;i<12;i++)w.pcs[i]=0;for(const nt of nts)w.pcs[pcOf(nt.st,w.cents)]+=nt.dur*(nt.dur>.3?2:1)}
    // Half-spoken lines (little held pitch among lots of voice) get open fifths: no third to clash with a spoken pitch
    const voicedT=frames.filter(f=>f.t>=w.t0&&f.t<w.t1&&isVoiced(f)).length*HOP;
    w.spoken=w.mode==='acting'||held<Math.max(.15,.3*voicedT);
    out.push(w)}
  return out;
}

/* ---- Choosing chords: best path through the windows (fit to the sung notes + the mood's taste + good motion) ---- */
function chooseChords(wins,tonic){
  const degs=Object.keys(DEG);
  const score=(w,d)=>{const m=MOODS[w.mood];
    const pcs=chordPcs(tonic,d), tot=w.pcs.reduce((a,b)=>a+b,0);
    const fit=w.mode==='singing'&&!w.spoken&&tot?pcs.reduce((a,p)=>a+w.pcs[p],0)/tot:0.5;   // speech pitch isn't a melody
    return 2.2*fit+(m.pref[d]??BORROWED[d]*(m===MOODS.sombre&&d!=='II'&&d!=='III'?2:1)-.1)};
  const move=(a,b)=>{if(a===b)return -.7;const iv=((DEG[b][0]-DEG[a][0])%12+12)%12;return iv===5||iv===7?.3:0};
  // Viterbi
  let best=degs.map(d=>({s:score(wins[0],d),path:[d]}));
  for(let i=1;i<wins.length;i++){
    best=degs.map(d=>{let top=null;for(const p of best){const v=p.s+move(p.path[p.path.length-1],d);if(!top||v>top.v)top={v,p}}
      return {s:top.v+score(wins[i],d),path:[...top.p.path,d]}});
  }
  // the last chord comes home to the mood's home chord, so the clip ends resolved
  const last=wins[wins.length-1], home=MOODS[last.mood].home;
  const end=best.map(b=>({...b,s:b.s+(b.path[b.path.length-1]===home?1.5:0)})).sort((a,b)=>b.s-a.s)[0];
  return end.path;
}

/* ---- The plan: chords with times, the climax, and how loud the music sits under the voice ---- */
function composePlan(state){
  const frames=state.frames, secs=state.sections.filter(s=>(s.mode||s.auto)!=='ignore');
  if(!secs.length)return null;
  for(const s of secs){const v=frames.filter(f=>f.t>=s.t0&&f.t<=s.t1&&isVoiced(f));s.loud=v.length?avg(...v.map(f=>f.db)):-40}
  // each phrase's tuning; a phrase too gliding or short to measure borrows from the nearest one that isn't
  const tuneOn=state.tuneToVoice!==false;
  for(const s of secs){const t=tuningOf(frames,s.t0,s.t1);s.cents=t.cents;s.tuneConf=t.conf}
  const sure=secs.filter(s=>s.tuneConf>=.25&&(s.mode||s.auto)==='singing');
  for(const s of secs){
    if(!tuneOn||!sure.length){s.cents=0;continue}
    if(!(s.tuneConf>=.25&&(s.mode||s.auto)==='singing'))s.cents=sure.slice().sort((p,q)=>Math.abs(p.t0-s.t0)-Math.abs(q.t0-s.t0))[0].cents}
  const key=findKey(frames,secs);
  // a key you know (from the sheet music, say) beats a guess; minor keys are stored as their relative major
  if(state.keyPick&&state.keyPick!=='auto'){const [pc,q]=state.keyPick.split(':');key.tonic=q==='min'?(+pc+3)%12:+pc;key.conf=1;key.picked=true}
  const wins=secs.flatMap(s=>windowsFor(s,frames,state));
  const degs=chooseChords(wins,key.tonic);
  wins.forEach((w,i)=>{w.deg=degs[i];w.name=chordName(key.tonic,w.deg)});
  // Each chord sounds until the next one starts: through the pauses, so the music breathes while the performer does
  for(let i=0;i<wins.length;i++){const w=wins[i];w.start=i===0?Math.max(0,w.t0-.8):w.t0-.12;w.end=i<wins.length-1?wins[i+1].t0:state.duration}
  // Look-ahead: the biggest sung moment (high and loud), and a swell that arrives on it
  const sung=wins.filter((w,i)=>i>=2&&w.mode==='singing'&&!w.spoken&&w.top>-99);   // a swell needs room to build
  const climax=sung.length>1?sung.reduce((a,b)=>b.top>a.top?b:a):null;
  // Voice range, so the music keeps out of its way
  const v=frames.filter(isVoiced).map(f=>f.st).sort((a,b)=>a-b);
  const lo=v.length?v[Math.floor(v.length*.05)]:48, hi=v.length?v[Math.floor(v.length*.95)]:60;
  const tunings=secs.map(s=>s.cents);
  return {key,wins,climax,voiceLo:lo,voiceHi:hi,tuneRange:[Math.min(...tunings),Math.max(...tunings)],keyName:`${spell(key.tonic,key.tonic)} major / ${spell(key.tonic,key.tonic+9)} minor`};
}

/* ---- Voicing: chord tones placed above or below the voice ---- */
function voice(pcs,low,high,count){
  const out=[];for(let m=low;m<=high&&out.length<count;m++)if(pcs.includes(((m%12)+12)%12))out.push(m);return out}

/* ---- Rendering ---- */
function impulse(ctx,sec=2.8){const n=Math.floor(ctx.sampleRate*sec),b=ctx.createBuffer(2,n,ctx.sampleRate);
  for(let c=0;c<2;c++){const d=b.getChannelData(c);let seed=c+1;for(let i=0;i<n;i++){seed=(seed*16807)%2147483647;d[i]=((seed/2147483647)*2-1)*Math.pow(1-i/n,3)}}return b}
function playNote(ctx,dest,def,midi,t,dur,vel,cut,cents=0){
  const f=ctx.createBiquadFilter();f.type='lowpass';f.frequency.value=cut??def.cut;f.Q.value=.5;f.connect(dest);
  const env=ctx.createGain();env.connect(f);const peak=vel,sus=vel*def.s,off=t+dur;
  env.gain.setValueAtTime(0,t);env.gain.linearRampToValueAtTime(peak,t+def.a);
  env.gain.setTargetAtTime(sus,t+def.a,def.d/3);env.gain.setValueAtTime(sus,Math.max(off,t+def.a+.01));
  env.gain.setTargetAtTime(0,Math.max(off,t+def.a+.01),def.r/4);
  for(const [type,det,ratio,lvl,fade] of def.osc){
    const o=ctx.createOscillator();o.type=type;o.frequency.value=mtof(midi)*ratio;o.detune.value=det+cents;
    const g=ctx.createGain();g.gain.value=lvl;
    if(fade){g.gain.setValueAtTime(lvl,t);g.gain.setTargetAtTime(lvl*.05,t,fade/3)}
    o.connect(g);g.connect(env);o.start(t);o.stop(off+def.r*2+.1);
  }
}
async function renderPlan(plan,state){
  const sr=44100, len=Math.ceil((state.duration+.05)*sr), ctx=new OfflineAudioContext(2,len,sr);
  const bus=ctx.createGain(), duck=ctx.createGain(), master=ctx.createGain(), verb=ctx.createConvolver(), wet=ctx.createGain(), comp=ctx.createDynamicsCompressor();
  verb.buffer=impulse(ctx);bus.connect(duck);duck.connect(comp);duck.connect(verb);verb.connect(wet);wet.connect(comp);comp.connect(master);master.connect(ctx.destination);
  master.gain.value=.9;wet.gain.value=MOODS[plan.wins[0].mood].verb;
  const {key,wins,climax}=plan, T=key.tonic;
  // Above a low voice (most male singing), the chords sit just over it; above a high one, they tuck underneath
  const above=plan.voiceHi<60;
  const padLow=above?Math.max(52,Math.round(plan.voiceHi)+1):48, padHigh=above?padLow+14:Math.min(Math.round(plan.voiceLo)-1,67);
  const bassTop=Math.min(Math.round(plan.voiceLo)-5,43);
  wins.forEach((w,i)=>{
    const m=MOODS[w.mood], pcs=chordPcs(T,w.deg), dur=Math.max(.3,w.end-w.start), c=w.cents||0;
    let lvl=m.padLvl*(w.mode==='acting'?.8:1);
    // the swell: the chord before the climax grows into it, the climax itself opens up an octave higher
    if(climax&&wins[i+1]===climax)lvl*=1.25;
    const notes=w.spoken?voice([pcs[0],pcs[2]],padLow,padHigh,3):voice(pcs,padLow,padHigh,4);
    if(climax===w)notes.push(notes[notes.length-1]+12);
    for(const n of notes)playNote(ctx,bus,G_SOUNDS[m.pad],n,w.start,dur,lvl*(climax===w?1.3:1),m.cut*(climax===w?1.4:1),c);
    // bass: the root, under the voice
    let root=(T+DEG[w.deg][0])%12, b=bassTop;while(((b%12)+12)%12!==root)b--;
    playNote(ctx,bus,G_SOUNDS.bass,b,w.start,dur,m.bassLvl,undefined,c);
    // keys: a low toll on each change (sombre), a soft chord (neutral), or a rising arpeggio across the window (hopeful)
    if(m.keys==='toll')playNote(ctx,bus,G_SOUNDS.piano,b+12,w.t0,1.5,.18,2200,c);
    else if(w.spoken)playNote(ctx,bus,G_SOUNDS.piano,b+12,w.t0,1.5,.12,2200,c);
    else if(m.keys==='chord')for(const n of voice(pcs,padLow+12,padLow+26,3))playNote(ctx,bus,G_SOUNDS.piano,n,w.t0,1.2,.08,undefined,c);
    else if(w.mode!=='acting'){
      const arp=voice(pcs,padLow+7,padLow+31,8), steps=Math.max(4,Math.round((w.end-w.t0)/.32));
      for(let k=0;k<steps;k++){const t=w.t0+k*(w.end-w.t0)/steps;if(t>=state.duration-.2)break;playNote(ctx,bus,G_SOUNDS.piano,arp[k%arp.length],t,.6,.07*(1-.4*k/steps),4200,c)}
    }
  });
  // Under dialogue the music dips while the voice is going and comes back up in the pauses
  duck.gain.setValueAtTime(1,0);let last=1;
  for(const f of state.frames){const sec=wins.find(w=>f.t>=w.t0&&f.t<w.t1);
    const target=sec&&sec.mode==='acting'&&f.db>state.gate?.45:1;
    if(target!==last){duck.gain.setTargetAtTime(target,f.t,target<last?.05:.35);last=target}}
  // a fade at the very end so it never cuts off
  master.gain.setValueAtTime(.9,Math.max(0,state.duration-1.2));master.gain.linearRampToValueAtTime(0,state.duration);
  return ctx.startRendering();
}

/* ---- WAV, for taking the music into an editor ---- */
function toWav(buf){
  const ch=buf.numberOfChannels,n=buf.length,b=new ArrayBuffer(44+n*ch*2),v=new DataView(b);
  const s=(o,t)=>{for(let i=0;i<t.length;i++)v.setUint8(o+i,t.charCodeAt(i))};
  s(0,'RIFF');v.setUint32(4,36+n*ch*2,true);s(8,'WAVE');s(12,'fmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,ch,true);
  v.setUint32(24,buf.sampleRate,true);v.setUint32(28,buf.sampleRate*ch*2,true);v.setUint16(32,ch*2,true);v.setUint16(34,16,true);s(36,'data');v.setUint32(40,n*ch*2,true);
  const data=[...Array(ch)].map((_,c)=>buf.getChannelData(c));let o=44;
  for(let i=0;i<n;i++)for(let c=0;c<ch;c++){const x=Math.max(-1,Math.min(1,data[c][i]));v.setInt16(o,x<0?x*0x8000:x*0x7fff,true);o+=2}
  return new Blob([b],{type:'audio/wav'});
}
