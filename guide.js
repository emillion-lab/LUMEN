'use strict';
const $=id=>document.getElementById(id);
const store={get(k,d){try{return JSON.parse(localStorage.getItem(k))??d}catch(e){return d}},set(k,v){try{localStorage.setItem(k,JSON.stringify(v))}catch(e){}}};
let lang=store.get('lumen-lang',LANGS.includes(navigator.language.slice(0,2))?navigator.language.slice(0,2):'en');
const t=k=>T[k][LANGS.indexOf(lang)];
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const LIN=Array.from({length:256},(_,v)=>{const s=v/255;return s<=0.04045?s/12.92:Math.pow((s+0.055)/1.055,2.4)});
const video=$('video'),work=document.createElement('canvas'),ctx=work.getContext('2d',{willReadFrequently:true});
let stream=null,track=null,caps={},applied=null,run=0,wanted=false,opening=null,wake=null,prevLuma=null,choice=null;

/* ---------- camera: reopens itself when Android takes it away ---------- */
function openCamera(){
  if(opening)return opening;
  opening=(async()=>{
    closeCamera();
    const id=store.get('lumen-cam',null),base={width:{ideal:1280},height:{ideal:720},frameRate:{ideal:30}};
    try{
      try{stream=await navigator.mediaDevices.getUserMedia({video:{...base,...(id?{deviceId:{exact:id}}:{facingMode:{ideal:'environment'}})}});}
      catch(e){if(!id||e.name==='NotAllowedError')throw e;stream=await navigator.mediaDevices.getUserMedia({video:{...base,facingMode:{ideal:'environment'}}});}
      track=stream.getVideoTracks()[0];track.onended=()=>{if(wanted)setTimeout(openCamera,500)};
      video.srcObject=stream;await video.play();await sleep(800);
      caps=track.getCapabilities?track.getCapabilities():{};
      if(applied)await apply(applied);
      const list=(await navigator.mediaDevices.enumerateDevices()).filter(d=>d.kind==='videoinput');
      $('cams').replaceChildren(...list.map((d,i)=>new Option(d.label||t('cam')+' '+(i+1),d.deviceId,false,d.deviceId===track.getSettings().deviceId)));
      try{wake=await navigator.wakeLock?.request('screen')}catch(e){}
      $('cams').hidden=list.length<2;$('err').hidden=true;return true;
    }catch(e){$('err').hidden=false;$('errText').textContent=t('noCam')+' ('+e.name+')';return false;}
  })().finally(()=>{opening=null});
  return opening;
}
function closeCamera(){if(stream)stream.getTracks().forEach(x=>{x.onended=null;x.stop()});stream=track=null;prevLuma=null;}
document.addEventListener('visibilitychange',()=>{
  if(!wanted)return;
  if(document.hidden)closeCamera();else openCamera();
});
const manual=k=>Array.isArray(caps[k])&&caps[k].includes('manual');
const canLock=()=>manual('exposureMode')&&manual('whiteBalanceMode')&&!!caps.iso&&!!caps.exposureTime;
const clamp=(v,c)=>Math.min(c.max,Math.max(c.min,v));
async function apply(set){
  applied=set;if(!track)return;
  const adv=[];
  if(set&&manual('exposureMode'))adv.push({exposureMode:'manual',...(caps.iso&&{iso:set.iso}),...(caps.exposureTime&&{exposureTime:set.time})});
  if(set&&manual('whiteBalanceMode'))adv.push({whiteBalanceMode:'manual',...(caps.colorTemperature&&{colorTemperature:clamp(5000,caps.colorTemperature)})});
  if(!set)for(const k of['exposureMode','whiteBalanceMode'])if(Array.isArray(caps[k])&&caps[k].includes('continuous'))adv.push({[k]:'continuous'});
  try{await track.applyConstraints({advanced:adv})}catch(e){}
}

/* ---------- analysis ---------- */
function grab(){
  if(!track||!video.videoWidth)return null;
  const w=work.width=160,h=work.height=Math.round(160*video.videoHeight/video.videoWidth);
  ctx.drawImage(video,0,0,w,h);
  const d=ctx.getImageData(0,0,w,h).data,rows=new Float64Array(h),cols=new Float64Array(w),luma=new Float32Array(w*h);
  let r=0,g=0,b=0,y=0,y2=0,clip=0,n=0,diff=0;
  for(let j=0;j<h;j++)for(let i=0;i<w;i++){
    const p=j*w+i,k=p*4,R=d[k],G=d[k+1],B=d[k+2],Y=0.2126*R+0.7152*G+0.0722*B,l=0.2126*LIN[R]+0.7152*LIN[G]+0.0722*LIN[B];
    luma[p]=Y;rows[j]+=l/w;cols[i]+=l/h;
    if(prevLuma&&prevLuma.length===w*h)diff+=Math.abs(Y-prevLuma[p]);
    if(i>=w*0.3&&i<w*0.7&&j>=h*0.3&&j<h*0.7){r+=LIN[R];g+=LIN[G];b+=LIN[B];y+=Y;y2+=Y*Y;n++;if(R>=250||G>=250||B>=250)clip++;}
  }
  prevLuma=luma;
  const s=r+g+b||1,mean=y/n;
  return{r:r/s,g:g/s,b:b/s,y:mean,clip:clip/n,spread:Math.sqrt(Math.max(0,y2/n-mean*mean))/(mean||1),diff:diff/(w*h),rows,cols};
}
function modulation(list){
  const n=list[0].length,base=new Float64Array(n);
  list.forEach(p=>p.forEach((v,i)=>base[i]+=v/list.length));
  const per=list.map(p=>{
    const q=Array.from(p,(v,i)=>v/(base[i]||1e-6)),mean=q.reduce((a,b)=>a+b,0)/n;
    const s=q.map(v=>v/(mean||1)).sort((a,b)=>a-b);
    return(s[Math.floor(n*0.95)]-s[Math.floor(n*0.05)])/2;
  }).sort((a,b)=>a-b);
  return per[Math.floor(per.length/2)];
}
async function collect(me,count){
  const out=[];
  while(out.length<count&&me===run){const f=grab();if(f)out.push(f);bar(out.length/count);await sleep(70);}
  return out;
}
const avg=(a,k)=>a.reduce((s,x)=>s+x[k],0)/(a.length||1);
/* Sets ISO/shutter until the square is mid-grey. base is the shutter in 100 µs units. */
async function expose(me,base,fixedTime){
  if(!canLock())return;
  const s=track.getSettings();
  let iso=clamp(applied?.iso||s.iso||200,caps.iso),time=clamp(base,caps.exposureTime);
  for(let i=0;i<10&&me===run;i++){
    await apply({iso,time});await sleep(700);
    const f=grab();if(!f)continue;
    bar((i+1)/10);
    if(f.y>=110&&f.y<=150&&f.clip<0.005)break;
    let ratio=Math.min(4,Math.max(0.25,LIN[130]/Math.max(LIN[Math.round(f.y)],0.002)));
    if(f.clip>0.02)ratio=Math.min(ratio,0.5);
    const want=iso*time*ratio;
    const ni=clamp(Math.round(want/base),caps.iso);
    let nt=base;
    if(!fixedTime){
      if(want/ni<base*0.9)nt=clamp(Math.round(want/ni),caps.exposureTime);
      else if(want/ni>base*1.5)nt=clamp(base*2,caps.exposureTime);
    }
    nt=clamp(nt,caps.exposureTime);
    if(ni===iso&&nt===time)break;
    iso=ni;time=nt;
  }
}

/* ---------- screens ---------- */
function show(id){
  document.querySelectorAll('section').forEach(s=>s.hidden=s.id!==id);
  $('cameraBox').hidden=id!=='live';window.scrollTo(0,0);
}
function step(title,sub){$('stepTitle').textContent=t(title);$('stepSub').textContent=sub?t(sub):'';$('checks').replaceChildren();$('action').hidden=true;bar(0);}
function bar(v){$('bar').style.width=Math.round(v*100)+'%';}
function action(key){choice=null;$('action').textContent=t(key);$('action').hidden=false;}
function home(){run++;wanted=false;applied=null;closeCamera();try{wake?.release()}catch(e){}show('home');renderList('homeList');}

async function aim(me){
  step('aim');action('anyway');
  await apply(null);
  let good=0;
  while(me===run&&!choice){
    const f=grab();
    if(f){
      const fill=f.spread<0.14&&Math.max(f.r,f.g,f.b)<0.6,still=f.diff<4,light=f.y>45;
      $('checks').replaceChildren(...[[fill,'cFill'],[still,'cStill'],[light,'cLight']].map(([ok,k])=>{
        const li=document.createElement('li');li.textContent=(ok?'✅ ':'⬜ ')+t(k);return li;}));
      good=fill&&still&&light?good+1:0;bar(Math.min(1,good/15));
      if(good>=15)break;
    }
    await sleep(100);
  }
}
/* Waits for the brightness to fall (lamp off) or come back (lamp on). */
async function waitFor(me,test){
  let hits=0;
  while(me===run&&!choice){
    const f=grab();hits=f&&test(f)?hits+1:0;
    if(hits>=4)return true;
    await sleep(120);
  }
  return false;
}
async function measure(){
  const me=++run;wanted=true;applied=null;show('live');step('aim');
  if(!await openCamera()||me!==run)return;
  await aim(me);if(me!==run)return;
  step('cal');await expose(me,100,false);if(me!==run)return;
  step('measure');const colour=await collect(me,40);if(me!==run)return;
  const res={b:avg(colour,'b'),br:avg(colour,'b')/(avg(colour,'r')||1e-6),y:avg(colour,'y'),clip:avg(colour,'clip'),locked:canLock(),amb:null,fl:null};
  if(canLock()){
    const onY=LIN[Math.round(res.y)];
    step('off','offSub');action('skip');
    if(await waitFor(me,f=>LIN[Math.round(f.y)]<onY*0.6)){
      await sleep(900);const dark=await collect(me,10);
      res.amb=Math.min(1,LIN[Math.round(avg(dark,'y'))]/onY);
      step('on');action('skip');await waitFor(me,f=>LIN[Math.round(f.y)]>onY*0.7);
    }
    if(me!==run)return;await sleep(1500);
  }
  step('cal','flickSub');await expose(me,10,true);if(me!==run)return;
  step('flick','flickSub');await sleep(600);
  const frames=await collect(me,60);if(me!==run)return;
  if(canLock()&&avg(frames,'y')>25)res.fl=Math.max(modulation(frames.map(f=>f.rows)),modulation(frames.map(f=>f.cols)));
  wanted=false;closeCamera();result=res;renderResult();show('result');
}

/* ---------- results ---------- */
let result=null,records=store.get('lumen-guide',[]);
const pct=v=>(v*100).toFixed(1)+'%';
const flText=v=>v===null?'—':t(v<0.02?'fl0':v<0.08?'fl1':'fl2')+' ('+pct(v)+')';
function renderResult(){
  const r=result,rows=[['blue',pct(r.b)],['br',r.br.toFixed(2)],['fl',flText(r.fl)],['amb',r.amb===null?'—':pct(r.amb)]];
  $('values').replaceChildren(...rows.map(([k,v])=>{const d=document.createElement('div'),a=document.createElement('span'),b=document.createElement('b');a.textContent=t(k);b.textContent=v;d.append(a,b);return d;}));
  const warns=[];
  if(!r.locked)warns.push('wBad');
  if(r.clip>0.02)warns.push('wClip');
  if(r.y<70)warns.push('wDark');
  if(r.amb>0.15)warns.push('wAmb');
  $('warns').textContent=warns.map(t).join(' ');
  $('save').disabled=false;renderList('resultList');
}
function renderList(id){
  const box=$(id);box.replaceChildren();if(!records.length)return;
  const h=document.createElement('h2');h.textContent=t('cmp');
  const sorted=[...records].sort((a,b)=>a.b-b.b),table=document.createElement('table');
  [[t('name'),t('blue'),'×',t('fl')],...sorted.map(r=>[r.name+(r.locked&&!(r.clip>0.02)&&!(r.amb>0.15)?'':' ⚠️'),pct(r.b),(r.b/sorted[0].b).toFixed(2),flText(r.fl)])].forEach((row,i)=>{
    const tr=table.insertRow();row.forEach(v=>{const c=document.createElement(i?'td':'th');c.textContent=v;tr.append(c);});
  });
  const clear=document.createElement('button');clear.textContent=t('clear');
  clear.onclick=()=>{records=[];store.set('lumen-guide',records);renderList(id);};
  box.append(h,table,clear);
}
function translate(){
  document.documentElement.lang=lang;
  document.querySelectorAll('[data-t]').forEach(e=>e.textContent=t(e.dataset.t));
  $('name').placeholder=t('name');renderList('homeList');if(result)renderResult();
}
$('lang').value=lang;
$('lang').onchange=e=>{lang=e.target.value;store.set('lumen-lang',lang);translate();};
$('start').onclick=()=>show('prepare');
$('ready').onclick=measure;$('next').onclick=measure;$('retry').onclick=measure;
$('action').onclick=()=>{choice=true;$('action').hidden=true;};
$('cams').onchange=async e=>{store.set('lumen-cam',e.target.value);measure();};
document.querySelectorAll('.home').forEach(b=>b.onclick=home);
$('save').onclick=()=>{
  records.push({name:$('name').value.trim()||'#'+(records.length+1),...result});store.set('lumen-guide',records);
  $('save').disabled=true;$('name').value='';renderList('resultList');
};
translate();show('home');
