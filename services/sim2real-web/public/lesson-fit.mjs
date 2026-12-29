// Copy only the visible motion. Neither the recorder's mutable rows nor
// simulator session data belong in a browser lesson.
export function recordingClip({rows,joints,kind,stamp,truncated}) {
  const physical=kind==='physics';
  if (!Array.isArray(rows) || rows.length>3000 || truncated || !Number.isSafeInteger(stamp) ||
      !Array.isArray(joints) || joints.length!==14 || new Set(joints).size!==14 ||
      !joints.every(name=>typeof name==='string' && name.length>0) ||
      (!physical && kind!=='kinematic')) throw Error('incomplete');
  if (rows.length<50) throw Error('short');
  let previous;
  const samples=rows.map(({qpos,t,seq,fault},i)=>{
    const last=rows[i-1];
    if (!Number.isFinite(t) || fault || !Array.isArray(qpos) || qpos.length!==21 ||
        !qpos.every(Number.isFinite) || (last && (t<=last.t || t-last.t>.25)) ||
        (physical && (!Number.isInteger(seq) || (last && seq!==last.seq+1)))) throw Error('incomplete');
    const frame=qpos.slice();
    const norm=Math.hypot(...frame.slice(3,7));
    if (Math.abs(norm-1)>.02) throw Error('incomplete');
    // q and -q describe the same rotation. Stay on one branch through turns.
    let dot=0;
    if(previous) for(let j=3;j<7;j++)dot+=frame[j]*previous[j];
    for(let j=3;j<7;j++)frame[j]/=dot<0?-norm:norm;
    return previous=frame;
  });
  if(!samples.some(row=>row.some((v,j)=>j>=7 && Math.abs(v-samples[0][j])>.01))) throw Error('still');
  // Physical samples already follow the simulator clock. Resample the timer-
  // driven demo at 50 Hz so a busy tab doesn't speed up the replay.
  let frames=samples;
  if (!physical) {
    const length=Math.round((rows.at(-1).t-rows[0].t)*50)+1;
    if(length<50)throw Error('short');
    if(length>3000)throw Error('incomplete');
    let k=1;
    frames=Array.from({length},(_,i)=>{
      const time=rows[0].t+i/50;
      while(k<rows.length-1 && rows[k].t<time) k++;
      const ratio=Math.min(1,(time-rows[k-1].t)/(rows[k].t-rows[k-1].t));
      const pose=samples[k].map((v,j)=>samples[k-1][j]*(1-ratio)+v*ratio);
      const norm=Math.hypot(...pose.slice(3,7));
      for(let j=3;j<7;j++)pose[j]/=norm;
      return pose;
    });
  }
  return {id:'walk-recorded',frames,joints:joints.slice(),fps:50,simulationOnly:true,recordId:'tab-'+stamp,kind};
}

// Local trajectory imitation, never a control policy. Predict joint pose from
// phase using a normalized Gaussian basis and full-batch gradient descent.
// Every fifth sample is reserved before computing the baseline or any update.
export function fitLesson(clip, saved) {
  const { frames, joints, fps, id } = clip;
  const recorded = id === 'walk-recorded';
  const dino = recorded || /^walk-(8|12|18)$/.test(id);
  const first = dino ? 7 : 0;
  const width = dino ? 21 : 20;
  if (fps !== 50 || !Array.isArray(joints) || joints.length !== width-first ||
      !Array.isArray(frames) || frames.length < 50 || frames.length > (recorded ? 3000 : 300) ||
      !frames.every(row => Array.isArray(row) && row.length === width && row.every(Number.isFinite))) {
    throw Error('bad lesson');
  }
  const training = [], test = [];
  frames.forEach((row,i) => (i%5 === 2 ? test : training).push(i));
  const means = frames[0].map((_,j)=>training.reduce((a,i)=>a+frames[i][j],0)/training.length);
  const count = Math.ceil(frames.length/3);
  // Keep only nearby kernels. At this bandwidth weights beyond six
  // centres are far below the original 1e-9 evaluation threshold.
  const columns = new Float64Array(count);
  const basis = frames.map((_,i)=>{
    const x = i*(count-1)/(frames.length-1);
    const row=[];
    let sum=0;
    for(let k=Math.max(0,Math.ceil(x-6));k<=Math.min(count-1,x+6);k++) {
      const b=Math.exp(-0.5*((x-k)/0.84)**2);
      sum+=b;
      row.push([k,b]);
    }
    return row.map(([k,b])=>[k,b/sum]).filter(([,b])=>b>=1e-9);
  });
  for (const i of training) for(const [k,b] of basis[i])columns[k]+=b;
  const weights = Array.from({length:count},()=>new Float64Array(width));
  if (saved) {
    if (!Array.isArray(saved) || saved.length !== count || !saved.every(row=>
      Array.isArray(row) && row.length === width && row.every(x=>Number.isFinite(x)&&Math.abs(x)<50))) throw Error('bad weights');
    saved.forEach((row,k)=>weights[k].set(row));
  }
  const residual = new Float64Array(width);
  function predict(i, fitting=false) {
    const out = means.slice();
    for(const [k,b] of basis[i]) {
      for(let j=0;j<width;j++) out[j]+=b*weights[k][j];
    }
    if (dino && !(recorded && fitting)) {
      const norm = Math.hypot(...out.slice(3,7));
      if (norm<0.01 && recorded) {
        out.splice(3,4,...frames[0].slice(3,7));
        return out;
      }
      if (norm<0.01) throw Error('bad orientation');
      for(let j=3;j<7;j++) out[j]/=norm;
    }
    return out;
  }
  function step() {
    const update = weights.map(()=>new Float64Array(width));
    for(const i of training) {
      const pred=predict(i,true);
      for(let j=0;j<width;j++) residual[j]=frames[i][j]-pred[j];
      for(const [k,b] of basis[i]) {
        for(let j=0;j<width;j++) update[k][j]+=b*residual[j];
      }
    }
    weights.forEach((row,k)=>{for(let j=0;j<width;j++) row[j]+=0.75*update[k][j]/columns[k];});
  }
  function trainingError() {
    let sum=0;
    for (const i of training) {
      const pred=predict(i);
      for(let j=first;j<width;j++)sum+=Math.abs(frames[i][j]-pred[j]);
    }
    return sum*180/Math.PI/(training.length*joints.length);
  }
  function evaluate() {
    let sum=0, baseline=0, peak=-1, moment, joint, outside=0;
    for (const i of test) {
      let framePeak=0;
      const pred=predict(i);
      for(let j=first;j<width;j++) {
        const err=Math.abs(frames[i][j]-pred[j]);
        sum+=err;
        baseline+=Math.abs(frames[i][j]-means[j]);
        framePeak=Math.max(framePeak,err);
        if (err>peak) {peak=err;moment=i;joint=j-first;}
      }
      // Count a frame once even when several joints miss together.
      if (framePeak*180/Math.PI>2) outside++;
    }
    const scale=180/Math.PI/(test.length*joints.length);
    return {before:baseline*scale,after:sum*scale,peak:peak*180/Math.PI,moment,joint,
      trained:training.length,held:test.length,outside};
  }
  return {predict,step,trainingError,evaluate,save:()=>weights.map(row=>Array.from(row))};
}

// This is guidance for imitating a clip, never a physics or deployment gate.
// Use unrounded held-out errors, not the on-screen comparison of rounded angles.
export function lessonVerdict({before, after, peak, held}) {
  if (!Number.isInteger(held) || held < 1 ||
      ![before, after, peak].every(x => Number.isFinite(x) && x >= 0)) return 'unknown';
  if (after === before && peak <= 2) return 'unchanged';
  if (after >= before) return 'miss';
  return peak <= 2 ? 'close' : 'partial';
}

// Compare the displayed pair as the user would. Show extra precision only
// when rounding both angles would put a miss on the passing side of 2°.
export function comparisonAngles(actual, reference, peak) {
  for (const digits of [2,3,4]) {
    const mine=actual.toFixed(digits);
    const target=reference.toFixed(digits);
    const delta=Math.abs(Number(mine)-Number(target)).toFixed(digits);
    if ((Number(delta)>2)===(peak>2)) return {mine,target,delta};
  }
  return {mine:actual.toFixed(4),target:reference.toFixed(4),delta:peak>2?'> 2':'≤ 2'};
}
