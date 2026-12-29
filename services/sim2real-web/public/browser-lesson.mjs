import { handTrail } from './hand-trail.mjs?v=3';
import { t } from './i18n/browser-lesson.i18n.mjs';
import { fitLesson, recordingClip, lessonVerdict, comparisonAngles } from './lesson-fit.mjs?v=6';

const by = id => document.getElementById(id);
const at = id => by('lesson-' + id);
const panel = by('browser-lesson');
const body = document.body;
const product = () => body.dataset.product;
const view = () => body.dataset.activeView;
const guest = () => body.classList.contains('is-guest');
const supports = () => ['originman','rdkdino'].includes(product());
const key = () => 'rdk.motion-lesson.v1.' + product();
const local = new Map();
let recording;
const recordedId='walk-recorded';
const choices = (clip=recording) => product() === 'rdkdino'
  ? [...(clip ? [[recordedId,t('我的录制 · {seconds} 秒',{seconds:(clip.frames.length/50).toFixed(2)})]] : []),
     ['walk-8',t('慢走 · 指令 8 厘米/秒')],['walk-12',t('行走 · 指令 12 厘米/秒')],['walk-18',t('快走 · 指令 18 厘米/秒')]]
  : [...document.querySelectorAll('[data-dance-studio-motion]')].map(b=>[idFor(b),b.textContent.trim()]);
const idFor = button => {
  const id = button?.dataset.danceStudioMotion;
  return id === 'alternating-arms' ? 'example-arms-preset' : id;
};
function lastLesson() {
  if (local.has(key())) return local.get(key());
  try {
    const data = JSON.parse(sessionStorage.getItem(key()));
    if (data?.weights && product()==='rdkdino' && data.id===recordedId) {
      if(data.recording?.recordId!==data.digest || !Array.isArray(data.recording?.frames))return;
      fitLesson(data.recording,data.weights);
      recording??=data.recording;
    }
    if (data?.weights && choices().some(([id])=>id===data.id)) {
      local.set(key(),data);
      return data;
    }
  } catch { /* tab storage is optional */ }
}
function motionCue(id) {
  if(id==='single-arm-wave')return t('橙点跟着左手腕。正式训练中叫「单臂挥手」。');
  if(id==='squat-rise')return t('这段是浅蹲。看橙线随膝盖弯曲、伸直。');
  return '';
}
function selectedLesson() {
  if(product()==='rdkdino') {
    const last=lastLesson();
    return recording ? recordedId : last && last.id!==recordedId ? last.id : 'walk-12';
  }
  return idFor(document.querySelector('[data-dance-studio-motion].is-active'));
}
document.addEventListener('rdk:practice-recording',({detail})=>{
  const note=by('practice-record-note');
  note.hidden=true;
  note.textContent='';
  const saved=product()==='rdkdino'?lastLesson():undefined;
  recording=undefined;
  if (detail?.clear && saved?.recording?.recordId==='tab-'+detail.clear) {
    local.delete(key());
    try {sessionStorage.removeItem(key());}catch{ /* no storage */ }
  }
  if(detail?.rows) {
    try {
      recording=recordingClip(detail);
    } catch(error) {
      note.textContent=error.message==='short' ? t('想跟练？请录满 1 秒。')
        : error.message==='still' ? t('没有明显动作，试试边走边录。') : t('录制不完整，请重新录一段再跟练。');
      note.hidden=false;
    }
  }
  sync();
});
function bodyPart(joint) {
  const side = /^(l_|left_)/.test(joint) ? 0 : /^(r_|right_)/.test(joint) ? 1 : -1;
  if (side<0) return t('头部');
  if (/knee/.test(joint)) return [t('左膝'),t('右膝')][side];
  if (/ank/.test(joint)) return [t('左脚'),t('右脚')][side];
  if (/hip/.test(joint)) return [t('左髋'),t('右髋')][side];
  if (/sho/.test(joint)) return [t('左肩'),t('右肩')][side];
  if (/_el/.test(joint)) return [t('左肘'),t('右肘')][side];
  return [t('左手'),t('右手')][side];
}
let session, display, angle=35;
function release() {
  display?.controller.abort();
  display?.peerCanvas?.remove();
  at('peer-label').hidden=at('peer-pin').hidden=true;
  display=null;
}
function pin(s) {
  if (!active(s))return;
  const locate=(tag,render,left,width)=>{
    const point=render?.jointPoint(s.joint);
    const pin=at(tag);
    pin.hidden=!point || !at('loading').hidden || ((s.hands || s.id==='squat-rise') && !s.atPeak);
    if(point) {
      pin.style.left=(left+(1+point.x)*width/2)+'%';
      pin.style.top=((1-point.y)*50)+'%';
    }
  };
  locate('pin',s.render,0,s.both?50:100);
  if(s.both)locate('peer-pin',display.peer,50,50);
  s.tracker=requestAnimationFrame(()=>pin(s));
}
const reviewing = () => session?.page==='evaluate';
const active = s => session===s && !s.controller.signal.aborted;
function pause() {
  if (session) {
    cancelAnimationFrame(session.timer);
    session.timer = 0;
  }
  at('play').textContent = t('播放');
}
function draw(index) {
  const s=session;
  if (!s?.clip) return;
  s.frame = Math.max(0,Math.min(s.clip.frames.length-1,index));
  at('seek').value = s.frame;
  if (s.path) {
    const place=(id,[x,y])=>{
      at(id).setAttribute('cx',x);
      at(id).setAttribute('cy',y);
    };
    place('dot',s.path[s.frame]);
    if(s.both) {
      place('guide-dot',s.routes.demo.path[s.frame]);
      if(!s.recorded) {
        const mm=s.routes.gaps[s.frame]*1000;
        at('interval').textContent=mm>0 && mm<0.01
          ?t('此刻不到 0.01 毫米')
          :t('此刻相距 {mm} 毫米',{mm:mm.toFixed(2)});
      }
    }
    place('overlay-dot',s.routes.mine.path[s.frame]);
  }
  const atPeak=s.frame===s.mark && !s.timer;
  at('marker').hidden=!atPeak;
  if(s.atPeak!==atPeak && s.compareLabel) {
    at('go').textContent=atPeak?t('继续慢放'):s.compareLabel;
    if(s.motionHint) {
      at('info').textContent=atPeak?s.motionHint.peak:s.motionHint.play;
      if(atPeak && s.motionHint.jump)at('info').append(document.createElement('br'),s.motionHint.jump);
    }
    at('status').textContent=atPeak?(s.recorded?t('放大对照，白线是录制，橙线是本次。'):t('放大对照，白线是示范，橙线是本次。')):s.reviewNote;
  }
  if(s.poseValues && (s.atPeak!==atPeak || s.wasBoth!==s.both)) {
    s.wasBoth=s.both;
    at('mine').textContent=t('本次训练')+(atPeak && !s.both?' '+s.poseValues.mine:'');
    if(s.both) {
      at('source').textContent=t('本次训练')+(atPeak?' '+s.poseValues.mine:'');
      at('peer-label').textContent=s.target+(atPeak?' '+s.poseValues.target:'');
    }
    at('target').textContent=s.target+(atPeak && !s.both?' '+s.poseValues.target:'');
  }
  if (s.reviewNote) s.atPeak=atPeak;
  if (s.id==='squat-rise' && atPeak) {
    s.render?.refreshLegs?.();
    display.peer?.refreshLegs?.();
  }
  const seconds = i => (i/s.clip.fps).toFixed(2);
  const end=s.clip.frames.length;
  at('clock').textContent = seconds(s.frame===end-1?end:s.frame)+' / '+seconds(end)+' s';
  const path=s.reference?s.routes?.demo:s.routes?.mine;
  const other=s.routes?.demo;
  const sample=s.render?.(path?.frames[s.frame] ?? (s.reference ? s.clip.frames[s.frame] : s.model.predict(s.frame)),path,s.frame);
  if (s.both) display.peer(s.clip.frames[s.frame],other,s.frame);
  if(path) {
    const distance=(label,route)=>{
      if(atPeak)delete at(label).dataset.distance;
      else at(label).dataset.distance=route.distance[s.frame]+' cm';
    };
    distance('source',path);
    if(s.both)distance('peer-label',other);
  }
  if (s.hands) {
    // Only a continuous playback has a trail. A paused peak shows the
    // measured shoulder difference instead of a second moving marker.
    const time=s.frame/s.clip.fps;
    s.profile?.update(profileLabel(s),sample);
    s.hands[0].sample(time,Boolean(s.timer));
    s.hands[1]?.sample(time,Boolean(s.timer && s.both));
  }
  if (!s.timer) at('play').textContent = s.frame===s.clip.frames.length-1 ? t('重播') : t('播放');
}
function play() {
  const s=session;
  if (!s?.render) return;
  if (s.timer) return pause();
  const total=s.clip.frames.length;
  const start=s.frame===total-1 ? 0 : s.frame;
  const time=performance.now();
  const speed=Number(at('speed').value);
  function tick(now) {
    if (!active(s)) return;
    const frame=start+Math.floor((now-time)*speed*s.clip.fps/1000);
    if (frame>=total) {
      pause();
      draw(total-1);
      if (!at('loop').parentNode.hidden && at('loop').checked) play();
      return;
    }
    if (frame!==s.frame) draw(frame);
    s.timer=requestAnimationFrame(tick);
  }
  s.timer=requestAnimationFrame(tick);
  at('play').textContent=t('暂停');
  draw(start);
}
function source(reference,both=false) {
  const split=Boolean(both && display?.peer);
  session.hands?.forEach(trail=>trail.reset());
  session.reference=reference;
  session.both=split;
  session.wasBoth=undefined;
  if(session.id==='squat-rise')display.peer?.refreshLegs?.();
  at('canvas').parentNode.classList.toggle('lesson-split',split);
  if(display?.peerCanvas)display.peerCanvas.hidden=!split;
  at('peer-label').hidden=at('peer-pin').hidden=!split;
  at('both').setAttribute('aria-pressed',String(split));
  if(split) {
    at('peer-label').textContent=session.target;
    session.render.view(display.view);
    display.peer.view(display.view);
  }
  at('source').textContent=reference?session.target:t('本次训练');
  at('mine').setAttribute('aria-pressed',String(!reference && !split));
  at('target').setAttribute('aria-pressed',String(reference));
  if (session.routes) showRoute(session);
  draw(session.frame);
}
function close(keepStage=false) {
  pause();
  cancelAnimationFrame(session?.tracker);
  at('pin').hidden=at('peer-label').hidden=at('peer-pin').hidden=true;
  at('canvas').parentNode.classList.remove('lesson-split');
  if(display?.peerCanvas)display.peerCanvas.hidden=true;
  if(!keepStage || !display?.render)release();
  session?.controller.abort();
  session=null;
  panel.hidden=true;
  delete body.dataset.lesson;
}
function action(label,fn,secondary,other) {
  at('go').textContent=label;
  at('go').onclick=fn;
  at('go').disabled=!fn;
  at('next').hidden=!other;
  at('next').textContent=secondary || '';
  at('next').onclick=other || null;
}
// Project both paths at a common scale, including bends and backward
// travel. A recording may start anywhere on the floor.
function prepareRoutes(s,mine,demo) {
  const frames=s.clip.frames.map((_,i)=>s.model.predict(i));
  const points=mine.concat(demo);
  const xmin=Math.min(...points.map(p=>p[0]));
  const xmax=Math.max(...points.map(p=>p[0]));
  const dy=Math.max(...points.map(p=>Math.abs(p[1])));
  const scale=Math.min(262/Math.max(0.05,xmax-xmin),20/dy);
  // Forward distance uses the same transform as the two paths. A free
  // recording can turn or reverse, so it has no straight-ahead scale.
  const ruler=at('ruler').querySelector('svg');
  ruler.replaceChildren();
  if(!s.recorded) {
    // The side ticks are two centimetres apart at the same scale as both tracks.
    const ticks=['M 270 24 h 10'];
    for(let cm=2;cm*scale/100<=22;cm+=2) {
      const d=cm*scale/100;
      ticks.push('M 274 '+(24-d)+' h 6','M 274 '+(24+d)+' h 6');
    }
    for(const mark of at('route').querySelectorAll('.lesson-side-ticks'))mark.setAttribute('d',ticks.join(' '));
    for(let cm=0;cm<=xmax*100;cm+=10) {
      const x=8+(cm/100-xmin)*scale;
      const tick=document.createElementNS(ruler.namespaceURI,'line');
      tick.setAttribute('x1',x);
      tick.setAttribute('x2',x);
      tick.setAttribute('y1',2);
      tick.setAttribute('y2',9);
      const label=document.createElementNS(ruler.namespaceURI,'text');
      label.setAttribute('x',x);
      label.setAttribute('y',30);
      label.setAttribute('text-anchor','middle');
      label.textContent=String(cm);
      ruler.append(tick,label);
    }
  }
  const describe=(rows,poses)=>{
    const marks=[0];
    for(let i=1;i<poses.length;i++) {
      const last=poses[marks.at(-1)];
      if(Math.hypot(poses[i][0]-last[0],poses[i][1]-last[1])>=0.025)marks.push(i);
    }
    return {
      frames:poses,marks,
      peak:Math.max(...rows.map(p=>Math.abs(p[1]))),
      path:rows.map(([x,y])=>[8+(x-xmin)*scale,24-y*scale]),
      // Whole centimetres can turn a sub-millimetre difference into 4 vs 5 cm.
      distance:rows.map(([x,y])=>(Math.hypot(x,y)*100).toFixed(2)),
    };
  };
  // Compare simultaneous positions in metres, independent of screen scale.
  // Both tracks share an origin, bounds and clock, even for a perfect match.
  const gaps=mine.map(([x,y],i)=>Math.hypot(x-demo[i][0],y-demo[i][1]));
  s.routes={gaps,gap:Math.max(...gaps),mine:describe(mine,frames),demo:describe(demo,s.clip.frames)};
  const pointsFor=route=>route.path.map(row=>row.join(',')).join(' ');
  at('guide').setAttribute('points',pointsFor(s.routes.demo));
  at('overlay-guide').setAttribute('points',pointsFor(s.routes.demo));
  at('overlay-line').setAttribute('points',pointsFor(s.routes.mine));
  at('overlay-key').textContent=s.recorded?t('橙线是模型预测，蓝线是原录制。'):t('橙线为本次，蓝线为示范，虚线指向正前方。');
  at('overlay-axis').style.display=at('axis').style.display=at('guide-axis').style.display=s.recorded?'none':'';
  at('distance').hidden=at('average').hidden=Boolean(s.recorded);
  at('paths').textContent=s.recorded?t('对照录制路线'):t('查看路线与速度');
  at('route').open=Boolean(s.recorded);
  at('route-data').hidden=at('route').hidden=false;
  showRoute(s);
  draw(s.frame);
}
function showRoute(s) {
  const {mine,demo,gap}=s.routes;
  const route=s.reference?demo:mine;
  s.path=route.path;
  at('other').hidden=!s.both;
  at('interval').hidden=at('split').hidden=at('lateral').hidden=at('ruler').hidden=!s.both || s.recorded;
  at('route').classList.toggle('lesson-reference',Boolean(s.reference));
  const reference=s.recorded?t('录制'):t('示范');
  at('guide-label').textContent=reference;
  at('path-key').textContent=s.reference?reference:s.recorded?t('模型预测'):t('本次');
  if(s.recorded) {
    at('scale').textContent=t('两边终点相距 {cm} 厘米',{cm:s.endGap});
  } else if(s.both) {
    at('split').textContent=gap<0.002?t('路线几乎重合，分行显示'):t('两条路线分行显示');
    at('scale').textContent=gap<0.00001?t('最远不到 0.01 毫米')
      :gap<0.01?t('最远相距 {gap} 毫米',{gap:(gap*1000).toFixed(2)})
      :t('最远相距 {gap} 厘米',{gap:(gap*100).toFixed(2)});
  } else {
    at('scale').textContent=t('离直线最远 {cm} 厘米 · 虚线为正前方',{cm:(100*route.peak).toFixed(1)});
  }
  at('line').setAttribute('points',at(s.reference?'overlay-guide':'overlay-line').getAttribute('points'));
}
function summary(s) {
  const m=s.model.evaluate(), pos=(m.moment/s.clip.fps).toFixed(2);
  const joint=bodyPart(s.clip.joints[m.joint]);
  const degree=x=>x<0.001 ? '<0.001°' : x.toFixed(3)+'°';
  at('metrics').textContent=t('训练 {train} 帧，另用 {test} 帧评测。先让每个关节停在训练时的平均角度，再和模仿动作相比。平均偏差从 {base} 变为 {now}。',{train:m.trained,test:m.held,base:degree(m.before),now:degree(m.after)});
  const verdict=lessonVerdict(m);
  const closeMatch=verdict==='close' || verdict==='unchanged';
  const retry=s.recorded && !closeMatch;
  const localized=retry && verdict==='partial' && m.outside*2<m.held;
  at('name').textContent=verdict==='close' ? t('动作很像，不用重练')
    : verdict==='unchanged' ? t('差别很小，不用重练')
    : verdict==='unknown' ? t('这次还无法判断')
    : localized ? t('大部分跟上了，先别重录')
    : verdict==='partial' ? (retry?t('多处没跟上，建议分段练'):t('大部分跟上了，局部还要改'))
    : t('动作没跟上，建议换段素材');
  const focus={time:pos,part:joint};
  at('info').textContent=verdict==='unknown' ? t('没有足够的评测画面。换一段完整动作再试。')
    : closeMatch ? t('{part}的差别最大，也只差一点。',{part:joint})
    : localized ? t('{held} 个评测画面里，有 {count} 个画面的关节偏差超过 2°。看第 {time} 秒的{part}，想改进可单独录这一步。',{...focus,held:m.held,count:m.outside})
    : retry ? t('第 {time} 秒，{part}偏差最大。把长动作拆开，每次只录一种动作，至少录 1 秒。',focus)
    : t('第 {time} 秒，{part}偏差最大。换个更简单的动作练习。',focus);
  // Use the same rounded joint angles in the comparison and its caption.
  const axis=m.joint+(s.robot==='rdkdino'?7:0);
  const degrees=x=>(x+(s.clip.stance?.[axis]||0))*180/Math.PI;
  const {mine,target,delta}=comparisonAngles(
    degrees(s.model.predict(m.moment)[axis]),degrees(s.clip.frames[m.moment][axis]),m.peak);
  if(closeMatch && s.id==='squat-rise') {
    const play=t('屈膝再起身，{part}最多只差 {delta}°。',{part:joint,delta});
    at('info').textContent=play;
    if(['l_knee','r_knee'].includes(s.clip.joints[m.joint])) {
      const knee=s.clip.frames.map(row=>row[axis]);
      const deepest=knee.indexOf(Math.max(...knee));
      if(deepest!==m.moment) {
        const bend=(deepest/s.clip.fps).toFixed(2);
        const jump=document.createElement('button');
        jump.type='button';
        jump.textContent=t('看 {bend} 秒的最深屈膝',{bend});
        jump.onclick=()=>{
          pause();
          draw(deepest);
          at('seek').focus({preventScroll:true});
          if(matchMedia('(max-width: 1080px)').matches)at('canvas').parentNode.scrollIntoView({block:'start'});
        };
        s.motionHint={play,jump,peak:t('{time} 秒时{part}差别最大，只差 {delta}°。',{...focus,delta})};
      }
    }
  }
  if(closeMatch && s.id==='single-arm-wave') {
    s.motionHint={
      play:t('摆臂时，{part}最多只差 {delta}°。',{part:joint,delta}),
      peak:t('看圆圈里的{part}。最大差 {delta}°，在第 {time} 秒。',{...focus,delta}),
    };
    at('info').textContent=s.motionHint.play;
  }
  if(closeMatch && m.held>0 && Number(delta)<=2) {
    const summary=at('details').querySelector('summary');
    summary.textContent+=' · '+t('未练过的 {count} 个画面全部达标，最大差 {delta}°（标准 2°）',{count:m.held,delta});
  }
  const measured=Number(delta)||m.peak;
  const factor=measured>0 ? Math.min(2000,Math.max(1,Math.floor(18/measured))) : 1;
  at('vector').setAttribute('transform','rotate('+((mine-target)*factor)+' 58 53)');
  at('magnification').textContent=t('图示放大 {factor} 倍',{factor});
  s.joint=s.clip.joints[m.joint];
  const visible=s.render.jointPoint(s.joint);
  if (visible) pin(s);
  s.reviewNote=s.id==='squat-rise'?t('浏览器只比动作。脚跟抬起能否站稳，需在正式训练后另测。'):t('只比较动作，未测试能否站稳。');
  at('status').textContent=s.reviewNote;
  const rows=[
    [t('学习 / 评测'),t('{train} 帧 / {held} 帧',{train:m.trained,held:m.held})],
    [t('固定不动时的平均差'),degree(m.before)],
    [t('模仿后的平均差'),degree(m.after)],
    [t('{part}最大偏差',{part:joint}),delta+'°'],
  ];
  at('facts').replaceChildren(...rows.map(([label,value])=>{
    const row=document.createElement('p'), result=document.createElement('strong');
    result.textContent=value;
    row.append(label,result);
    return row;
  }));
  at('facts').hidden=false;
  at('limits').textContent=retry
    ? t('只要有一个关节相差超过 2°，这个画面就算偏差较大。原样重练结果相同，录制挑战另行计分。')
    : t('平均偏差变小、最大偏差不超过 2°，就可以换个动作。相同素材重练，结果不变。');
  at('metrics').textContent+=' '+t('练习结束时，学过的帧平均差 {training}。',{training:degree(s.model.trainingError())});
  if(s.recorded) {
    const end=s.clip.frames.length-1, pose=s.model.predict(end), ref=s.clip.frames[end];
    const cm=Math.hypot(pose[0]-ref[0],pose[1]-ref[1])*100;
    s.endGap=cm<0.01?t('不到 0.01'):cm.toFixed(2);
    at('metrics').textContent+=' '+t('与录制终点相距 {cm} 厘米。',{cm:s.endGap});
    const first=s.clip.frames[0];
    const local=row=>[row[0]-first[0], row[1]-first[1]];
    prepareRoutes(s,s.clip.frames.map((_,i)=>local(s.model.predict(i))),s.clip.frames.map(local));
  }else if(s.robot==='rdkdino') {
    const start=s.model.predict(0);
    const end=s.model.predict(s.clip.frames.length-1);
    const cm=(end[0]-start[0])*100;
    const lateral=100*Math.abs(end[1]-start[1]);
    const offset=lateral<0.1?t('不到 0.1'):lateral.toFixed(1);
    const mean=(cm*s.clip.fps/s.clip.frames.length).toFixed(1);
    const distance=t('前进 {cm} 厘米，终点偏离直线 {offset} 厘米。',{cm:cm.toFixed(1),offset});
    const goal=Number(s.id.slice(5));
    const ref=s.clip.frames;
    const demo=((ref.at(-1)[0]-ref[0][0])*100*s.clip.fps/ref.length).toFixed(1);
    const speedNote=t('含起步均速 · 本次 {speed}，示范 {demo} 厘米/秒。',{speed:mean,demo})+' '+
      (Number(mean)<goal?t('低于指令 {goal}，重练同一档不会提速。',{goal}):t('已达到指令速度 {goal}。',{goal}));
    at('metrics').textContent+='\n'+distance+' '+speedNote;
    at('average').textContent=mean===demo
      ? t('含起步均速 {speed} 厘米/秒，和示范相同。',{speed:mean})
      : t('含起步均速 · 本次 {speed}，示范 {demo} 厘米/秒。',{speed:mean,demo});
    const points=s.clip.frames.map((_,i)=>{
      const pose=s.model.predict(i);
      return [pose[0]-start[0],pose[1]-start[1]];
    });
    const largest=Math.max(...points.map(([,y])=>Math.abs(y)));
    const demoPeak=Math.max(...ref.map(row=>Math.abs(row[1]-ref[0][1])));
    const gap=Math.max(...points.map(([,y],i)=>Math.abs(y-(ref[i][1]-ref[0][1]))));
    const comparison=t('偏离直线最远 · 本次 {actual}，示范 {demo} 厘米。',{actual:(100*largest).toFixed(1),demo:(100*demoPeak).toFixed(1)});
    const demoCm=100*(ref.at(-1)[0]-ref[0][0]);
    if(closeMatch && gap<0.001 && largest>=0.001 && Math.abs(cm-demoCm)<0.1) {
      const route=t('前进 {cm} 厘米，内置示范 {demo} 厘米。',{cm:cm.toFixed(2),demo:demoCm.toFixed(2)});
      const pace=mean===demo
        ? t('指令 {goal} 厘米/秒，含起步均速都是 {speed} 厘米/秒。',{goal,speed:mean})
        : t('指令每秒 {goal} 厘米。含起步均速为每秒 {speed} 厘米，示范为 {demo} 厘米。',{goal,speed:mean,demo});
      at('pace').replaceChildren(route,document.createElement('br'),pace);
    }
    at('metrics').textContent+='\n'+comparison+' '+t('同一时刻的横向位置最多相差 {gap} 毫米。',{gap:(gap*1000).toFixed(2)});
    const demoPoints=ref.map(row=>[row[0]-ref[0][0],row[1]-ref[0][1]]);
    prepareRoutes(s,points,demoPoints);
    const between=(s.routes.gap*1000).toFixed(2);
    if(closeMatch && s.routes.gap>=0.00001 && s.routes.gap<0.002) {
      at('info').textContent=t('路线几乎重合，最远只差 {mm} 毫米。',{mm:between});
    }
    at('distance').textContent=t('距示范最远　{mm} 毫米',{mm:between})+'\n'+
      t('距直线最远　{cm} 厘米',{cm:(largest*100).toFixed(1)});
    at('metrics').textContent+='\n'+t('两条路线比例相同，比较同一时刻的位置。虚线为正前方。目标速度是给示范的指令，平均速度按前进距离除以整段时长计算。');
  }
  if(s.id==='arms-overhead')at('metrics').textContent+=' '+t('该示范双臂向后抬，原视频与正式任务名称为“双臂上举”。');
  at('difference').textContent=t('{part}实差 {delta}°',{part:joint,delta});
  s.poseValues={mine:mine+'°',target:target+'°'};
  at('metrics').textContent+='\n'+t('练习固定 48 轮，便于比较。练习平均差只看学过的帧，评测平均差和最大差只看留出的帧。');
  at('metrics').textContent+='\n'+(s.recorded
    ? t('差别最大时，{part}本次 {mine}，录制 {target}。',{part:joint,...s.poseValues})
    : t('差别最大时，{part}本次 {mine}，示范 {target}。',{part:joint,...s.poseValues}));
  s.compareLabel=t('看{part}差别',{part:joint});
  at('metrics').textContent+='\n'+t('{part}最大差 {delta}°，在 {time} 秒。',{time:pos,part:joint,delta});
  const options=choices(s.recorded?s.clip:recording).filter(([id])=>id!==recordedId);
  const index=options.findIndex(([id])=>id===s.id);
  const [nextId,nextName]=options[(index+1)%options.length];
  const nextLabel=localized?t('回仿真单独录这一步'):retry?t('回仿真重新录制'):t('试试{motion}',{motion:nextName.split(' · ')[0]});
  at('repeat').hidden=false;
  at('repeat').onclick=()=>open('train',s.id,s.recorded?{recording:s.clip}:undefined);
  const showPeak=()=>{
    pause();
    draw(s.mark);
  };
  s.mark=m.moment;
  const peak=at('peak');
  const position=m.moment/(s.clip.frames.length-1);
  peak.style.left='calc('+position*100+'% + '+(8-16*position)+'px)';
  peak.title=t('跳到 {time} 秒，查看{part}角度对比图',{time:pos,part:joint});
  peak.setAttribute('aria-label',peak.title);
  peak.hidden=false;
  peak.onclick=showPeak;
  action(s.compareLabel,()=>{
    if(matchMedia('(max-width: 1080px)').matches) at('canvas').parentNode.scrollIntoView({block:'start'});
    at('speed').value='0.5';
    if (s.atPeak) return play();
    showPeak();
  },nextLabel,()=>{
    if(!retry) return open('train',nextId);
    close();
    history.replaceState({...history.state,lesson:null},'');
    by('rdkdino-record-tools').open=false;
    by('rdkdino-drill').open=false;
    window.setView('simulate');
    requestAnimationFrame(()=>{
      const record=by('rdkdino-record-toggle');
      record.scrollIntoView({block:'nearest'});
      record.focus({preventScroll:true});
    });
  });
  at('compare').hidden=false;
  at('details').open=false;
}
function train(s) {
  if(!active(s) || !s.model || s.running) return;
  s.running=true;
  pause();
  at('loop').parentNode.hidden=true;
  const fit=s.model=fitLesson(s.clip);
  draw(0);
  source(false);
  at('source').textContent=t('正在学习');
  at('name').textContent=t('正在模仿动作');
  at('info').textContent='';
  at('play').disabled=at('seek').disabled=true;
  at('metrics').textContent='';
  // The native progress element reports the current round. Keep the
  // changing visual caption out of the live region until the result.
  at('status').setAttribute('aria-live','off');
  at('progress').value=0;
  at('progress').hidden=false;
  at('motion').disabled=true;
  at('last').hidden=true;
  at('status').textContent=s.recorded?t('仅在当前标签页练习。'):t('正在学习示范动作…');
  action(t('取消训练'),()=>open('train',s.id,s.recorded?{recording:s.clip}:undefined));
  // Train along one playback of the demonstration. The speed control adjusts
  // the preview and the update schedule together. Never score held-out frames here.
  const reduced=matchMedia('(prefers-reduced-motion: reduce)').matches;
  const duration=1000*s.clip.frames.length/s.clip.fps;
  const initial=fit.trainingError();
  const from=initial.toFixed(2);
  // This is a change in mean training error, never a test score. Avoid
  // displaying 100% for a nonzero residual or dividing by zero.
  const progressText=error=>{
    if(initial<=0 || error>=initial)return '';
    const reduction=100*(initial-error)/initial;
    if(reduction<0.05)return '';
    const percent=Math.min(error>0?99.9:100,reduction).toFixed(1);
    return t('相比固定姿势，练习画面的平均偏差减少了 {percent}%。',{percent});
  };
  at('reduction').hidden=false;
  at('reduction').textContent='';
  let n=0,elapsed=0,previous=performance.now();
  const step=now=>{
    if(!active(s))return;
    elapsed+=Math.max(0,Math.min(now-previous,150))*Number(at('speed').value);
    previous=now;
    const position=Math.min(1,elapsed/duration);
    const rounds=reduced?48:Math.floor(position*48);
    if(rounds>n) {
      while(n<rounds) {fit.step();n++;}
      at('progress').value=n;
      const current=fit.trainingError();
      const to=current.toFixed(2);
      at('info').textContent=progressText(current);
      const phase=initial>0 && current<initial/100?t('正在微调动作'):t('正在模仿动作');
      if(at('name').textContent!==phase)at('name').textContent=phase;
      at('reduction').textContent=t('已练过的画面，平均偏差 {from}° → {to}°',{from,to});
      at('status').textContent=t('已练习 {n} / 48 轮',{n});
    }
    if(!reduced)draw(Math.floor(position*(s.clip.frames.length-1)));
    if(n<48) {requestAnimationFrame(step);return;}
    const finalError=fit.trainingError().toFixed(2);
    at('reduction').textContent=t('已练过的画面，平均偏差 {from}° → {to}°',{from,to:finalError});
    const weights=fit.save();
    const result={id:s.id,weights,stamp:Date.now(),digest:s.digest};
    if(s.recorded) result.recording=s.clip;
    local.set(key(),result);
    let stored=true;
    try{sessionStorage.setItem(key(),JSON.stringify(result));}catch{
      stored=false;
      try{sessionStorage.removeItem(key());}catch{ /* storage unavailable */ }
    }
    s.running=false;
    at('loop').parentNode.hidden=s.robot!=='originman';
    at('progress').hidden=true;
    at('motion').disabled=false;
    at('status').removeAttribute('aria-live');
    at('status').textContent=stored?t('本次结果保留在当前标签页。'):t('训练完成。浏览器无法保存，请在刷新前查看。');
    const metrics=fit.evaluate();
    at('play').disabled=at('seek').disabled=false;
    at('name').textContent=t('已完成 48 轮练习');
    at('info').textContent=[progressText(fit.trainingError()),
      t('接下来，用留出的 {count} 个画面评测。',{count:metrics.held})].filter(Boolean).join(' ');
    at('metrics').textContent=t('训练 {train} 帧，另用 {test} 帧评测。',{train:metrics.trained,test:metrics.held});
    at('source').textContent=t('本次训练');
    draw(0);
    if(!matchMedia('(prefers-reduced-motion: reduce)').matches)play();
    action(t('查看评测与回放'),()=>open('evaluate',s.id,result),t('重练同一段（结果不变）'),()=>train(s));
    at('go').focus({preventScroll:true});
    sync();
  };
  requestAnimationFrame(step);
}
async function open(page,id,result) {
  if(!supports())return;
  if(page==='evaluate' && !result) result=lastLesson();
  if(page==='evaluate' && !result) page='train';
  const clipChoice=id===recordedId && result?.recording || recording;
  const options=choices(clipChoice);
  if(id===recordedId && !clipChoice) {
    history.replaceState({...history.state,lesson:null},'');
    window.setView('simulate');
    by('practice-record-note').textContent=t('刷新前的录制已失效，请重新录制。');
    by('practice-record-note').hidden=false;
    return;
  }
  if(!options.some(([k])=>k===id))id=options[0][0];
  close(display?.robot===product());
  window.setView(page);
  const s=session={controller:new AbortController(),robot:product(),id,page,frame:0,reference:true};
  s.recorded=id===recordedId;
  s.target=s.recorded?t('我的录制'):t('示范动作');
  const review=reviewing();
  const dino=s.robot==='rdkdino';
  body.dataset.lesson=page;
  history.replaceState({...history.state,lesson:{robot:s.robot,id,page}},'');
  panel.hidden=false;
  if(matchMedia('(max-width: 1080px)').matches) requestAnimationFrame(()=>{
    if(active(s))at('canvas').parentNode.scrollIntoView({block:'start'});
  });
  at('title').textContent=review?t('评测与回放'):t('训练');
  at('title').focus({preventScroll:true});
  const name=options.find(([k])=>k===id)[1];
  at('name').textContent=review?name:s.recorded?t('学习我的录制'):dino?t('学习行走示范'):t('学习动作');
  at('info').textContent=review?'':s.recorded?t('只在当前标签页练习，不提交到正式训练。'):dino?t('模仿示范的步伐和路线。'):motionCue(id)||t('让机器人模仿这个动作。无需登录或训练机。');
  at('motion').replaceChildren(...options.map(([k,text])=>new Option(text,k,false,k===id)));
  at('label').textContent=dino&&!clipChoice?t('选择速度'):t('选择动作');
  at('motion').disabled=false;
  at('label').hidden=at('motion').hidden=review;
  at('repeat').hidden=true;
  at('repeat').onclick=null;
  at('facts').hidden=true;
  at('method').open=false;
  at('details').querySelector('summary').textContent=review && dino && !s.recorded
    ?t('速度与评测详情'):review?t('查看评测详情'):t('查看练习详情');
  delete at('source').dataset.distance;
  delete at('peer-label').dataset.distance;
  const repeatPreview=review || !dino;
  at('loop').parentNode.hidden=!repeatPreview;
  at('loop').checked=repeatPreview && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  at('speed').value=review?'0.5':'1';
  at('details').open=false;
  at('mine').textContent=t('本次训练');
  at('target').textContent=s.target;
  at('reduction').hidden=at('compare').hidden=at('progress').hidden=true;
  at('last').hidden=review || !lastLesson();
  at('credit').hidden=!dino;
  at('formal').textContent=review?t('正式评测记录'):s.recorded?t('正式训练（使用内置任务）'):t('切换到正式训练');
  at('status').removeAttribute('aria-live');
  at('status').textContent=at('clock').textContent=at('metrics').textContent='';
  at('limits').textContent=at('pace').textContent='';
  at('route-data').hidden=at('route').hidden=at('marker').hidden=at('peak').hidden=true;
  at('peak').onclick=null;
  at('both').hidden=true;
  at('oblique').hidden=true;
  at('view').disabled=true;
  at('loading').hidden=false;
  at('loading').textContent=t('正在准备动作…');
  at('source').textContent=review?t('本次训练'):s.target;
  at('play').disabled=at('seek').disabled=true;
  action(t('正在读取…'));
  if (!display) {
    const canvas=at('canvas').cloneNode(false);
    at('canvas').replaceWith(canvas);
    display={canvas,controller:new AbortController(),robot:s.robot};
  }
  const screen=display;
  screen.canvas.style.visibility='hidden';
  const signal=s.controller.signal;
  const fail=()=>{
    if(!active(s))return;
    release();
    pause();
    at('loading').hidden=false;
    at('loading').textContent=t('三维画面加载失败，请检查网络或浏览器的图形加速。');
    at('play').disabled=at('seek').disabled=true;
    action(t('重新加载'),()=>open(page,id,result));
  };
  try{
    let clip=clipChoice;
    if(!s.recorded) {
      const response=await fetch(new URL('./lessons/'+id+'.json',import.meta.url),{signal});
      if(!response.ok)throw Error('missing');
      clip=await response.json();
    }
    if(!active(s))return;
    s.digest=s.recorded?clip.recordId:clip.policySha256||clip.trajectorySha256;
    if(clip.id!==id || !s.digest || review && (result.id!==id || result.digest!==s.digest))throw Error('stale');
    s.model=fitLesson(clip,review ? result.weights : undefined);
    s.clip=clip;
    if (!review && dino && !s.recorded) {
      const mean=((clip.frames.at(-1)[0]-clip.frames[0][0])*100*clip.fps/clip.frames.length).toFixed(1);
      at('info').textContent=t('模仿内置示范。指令每秒 {goal} 厘米，算上起步，示范平均每秒 {speed} 厘米。',{speed:mean,goal:Number(s.id.slice(5))});
    }
    at('seek').max=clip.frames.length-1;
  }catch{
    if(!active(s))return;
    at('loading').textContent=review?t('练习记录与示范不匹配，请重新训练。'):t('示范加载失败，请检查网络。');
    action(review?t('再练同一段'):t('重试'),()=>open('train',id));
    return;
  }
  try{
    screen.fail=fail;
    if (!screen.render) {
      const {viewer}=await import('./lesson-viewer.mjs?v=7');
      if(!active(s))return;
      const progress=({ratio})=>{
        if(active(s)&&Number.isFinite(ratio))at('loading').textContent=t('正在加载模型 {percent}%',{percent:Math.round(ratio*100)});
      };
      screen.render=await viewer(screen.canvas,s.clip,screen.controller.signal,()=>screen.fail(),progress,angle);
    }
    if(!active(s) || screen!==display)return;
    s.render=screen.render;
    screen.canvas.style.visibility='';
    at('loading').hidden=true;
    if(!screen.view) {
      const name=dino?document.querySelector('[data-rdkdino-view].is-active')?.dataset.rdkdinoView:angle===0?'front':angle===90?'side':'quarter';
      screen.view=name && name!=='reset'?name:'quarter';
    }
    at('view').value=screen.view;
    updateWaveView();
    if (review && !screen.peer) {
      // Both panes use the same camera, timeline and clip. Only their poses differ.
      const peerCanvas=screen.peerCanvas=screen.canvas.cloneNode(false);
      peerCanvas.id='lesson-peer';
      peerCanvas.hidden=true;
      peerCanvas.setAttribute('aria-label',s.target);
      screen.canvas.after(peerCanvas);
      try {
        const {viewer}=await import('./lesson-viewer.mjs?v=7');
        const drop=()=>{
          if(display!==screen)return;
          screen.peer=null;
          peerCanvas.remove();
          at('both').hidden=true;
          if(session?.both)source(false);
        };
        const peer=await viewer(peerCanvas,s.clip,screen.controller.signal,drop,()=>{},angle);
        if(screen!==display)return;
        if(peerCanvas.isConnected)screen.peer=peer;
      }catch{
        peerCanvas.remove();
      }
      if(!active(s))return;
    }
    at('view').disabled=at('play').disabled=at('seek').disabled=false;
    screen.peerCanvas?.setAttribute('aria-label',s.target);
    screen.peer?.view(screen.view);
    at('both').hidden=!review || !screen.peer;
    screen.render.legFocus?.(id==='squat-rise',signal,()=>!s.atPeak);
    if(review)screen.peer?.legFocus?.(id==='squat-rise',signal,()=>s.both && !s.atPeak);
    if(id==='single-arm-wave') {
      s.profile=screen.render.profile(signal);
      s.hands=[handTrail(screen.canvas,screen.render,signal)];
      if(review && screen.peer) s.hands.push(handTrail(screen.peerCanvas,screen.peer,signal));
    }
    source(!review,review);
    if (review){
      summary(s);
      at('title').textContent=t('评测与回放')+' · '+(dino?name.split(' · ')[0]:name);
    }else action(t('开始训练'),()=>train(s));
    if(!matchMedia('(prefers-reduced-motion: reduce)').matches) play();
  }catch{fail();}
}
function syncMotionCue() {
  const hint=by('dance-review-hint');
  if(hint.hidden)return;
  const cue=by('studio-dance-3d').hidden?'':motionCue(selectedLesson());
  const text=cue || t('练完到「评测」看并排回放。');
  if(hint.textContent!==text)hint.textContent=text;
}
const motionObserver=new MutationObserver(syncMotionCue);
motionObserver.observe(by('studio-dance-3d'),{attributes:true,attributeFilter:['hidden']});
for(const option of document.querySelectorAll('[data-dance-studio-motion]')) {
  motionObserver.observe(option,{attributes:true,attributeFilter:['class']});
}
function sync() {
  if(session && (session.robot!==product() || session.page!==view()))close();
  const enabled=supports();
  const compact=guest() && enabled;
  const setup=by('dance-training-options');
  if (setup.dataset.compact!==String(compact)) {
    setup.dataset.compact=String(compact);
    setup.open=!compact;
    const note=by('reference-classroom-availability');
    if(compact) setup.querySelector('summary').after(note);
    else setup.parentElement.before(note);
    for(const el of [by('practice-dance'),by('practice-walk')]){
      el.classList.toggle('button-primary',compact);
      el.classList.toggle('button-ghost',!compact);
    }
    by('rdkdino-configure').classList.toggle('button-primary',!compact);
    by('rdkdino-configure').classList.toggle('button-ghost',compact);
  }
  const saved=enabled && lastLesson();
  by('practice-open').hidden=!enabled;
  by('practice-review').hidden=!saved;
  by('practice-guest').hidden=!enabled || !['train','evaluate'].includes(view());
  const promote=!by('practice-guest').hidden;
  by('studio-guest-login-btn').classList.toggle('button-primary',!promote);
  by('studio-guest-login-btn').classList.toggle('button-ghost',promote);
  by('practice-guest').textContent=saved && view()==='evaluate'?t('查看练习回放'):t('先在浏览器练习');
  by('practice-walk').hidden=product()!=='rdkdino';
  if(product()==='rdkdino') {
    const primary=compact || Boolean(recording);
    by('practice-walk').classList.toggle('button-primary',primary);
    by('practice-walk').classList.toggle('button-ghost',!primary);
    by('rdkdino-configure').classList.toggle('button-primary',!primary);
    by('rdkdino-configure').classList.toggle('button-ghost',primary);
    by('practice-walk').textContent=recording?t('练习我的录制'):t('练内置行走示范 · 浏览器练习');
    by('practice-walk-hint').textContent=recording?t('也可以在下一步换成示范。'):t('默认练内置示范。想练自己的走法，先录制。');
  }
  by('practice-dance').hidden=product()!=='originman';
  by('dance-review-hint').hidden=!compact || product()!=='originman';
  syncMotionCue();
}
for(const id of ['practice-open','practice-dance','desk-live-practice','practice-walk','practice-guest','practice-review','lesson-last']){
  by(id).onclick=()=>{
    const saved=lastLesson();
    const check=saved && (id==='lesson-last'||id==='practice-review'||id==='practice-guest'&&view()==='evaluate');
    const preset=by('reference-motion-preset')?.value;
    const selected=id==='practice-open' && choices().some(([k])=>k===preset) ? preset : selectedLesson();
    open(check?'evaluate':'train',check?saved.id:selected);
  };
}
at('formal').onclick=()=>{
  const {page,robot,id}=session;
  close();
  history.replaceState({...history.state,lesson:null},'');
  if(page==='evaluate')return window.setView('evaluate');
  if(robot==='originman'){
    const b=[...document.querySelectorAll('[data-dance-studio-motion]')].find(item=>idFor(item)===id);
    b?.click();
    document.querySelector('[data-studio-dance-train="quick"]').click();
  }else{
    by('rdkdino-configure').click();
    document.querySelector('[data-dino-task="rdkdino-walk"]')?.click();
  }
};
function profileLabel(s) {
  if(s.atPeak || display.view!=='front')return '';
  return s.both?t('本次侧面'):t('左臂侧面');
}
function updateWaveView() {
  const view=at('view').value;
  const wave=session?.id==='single-arm-wave' && view!=='quarter';
  const legs=['alternating-knee-lift','side-tap','squat-rise','weight-shift'].includes(session?.id) && view==='side';
  at('oblique').hidden=!wave && !legs;
  at('oblique').textContent=legs?t('斜看双腿'):t('斜看摆臂');
}
at('oblique').onclick=()=>{
  at('view').value='quarter';
  at('view').dispatchEvent(new Event('change'));
  at('view').focus({preventScroll:true});
};
at('view').onchange=()=>{
  if(!session?.render)return;
  session.hands?.forEach(trail=>trail.reset());
  display.view=at('view').value;
  updateWaveView();
  session.render.view(display.view);
  display.peer?.view(display.view);
  session.profile?.show(profileLabel(session));
};
at('details').addEventListener('toggle',()=>{
  if (!session || !matchMedia('(min-width: 1081px)').matches) return;
  if (at('details').open) {
    session.beforeDetails=window.scrollY;
    at('details').scrollIntoView({block:'nearest',behavior:'instant'});
  } else if (session.beforeDetails!==undefined) {
    window.scrollTo({top:session.beforeDetails,behavior:'instant'});
    delete session.beforeDetails;
  }
});
at('motion').onchange=()=>open('train',at('motion').value);
at('play').onclick=play;
at('seek').oninput=()=>{pause();draw(+at('seek').value);};
at('speed').onchange=()=>{if(session.timer){pause();play();}};
function compareSource(reference,both=false) {
  // Change only what's shown. Keep a playing clock running or an inspected frame still.
  source(reference,both);
  if (matchMedia('(max-width: 1080px)').matches) at('canvas').parentNode.scrollIntoView({block:'start'});
}
at('both').onclick=()=>compareSource(false,true);
at('mine').onclick=()=>compareSource(false);
at('target').onclick=()=>compareSource(true);
document.addEventListener('visibilitychange',()=>{if(document.hidden)pause();});
document.addEventListener('click',event=>{
  const camera=event.target.closest('[data-view-angle]');
  if(camera?.closest('#studio-dance-3d')) angle=Number(camera.dataset.viewAngle);
  const button=event.target.closest('.studio-topnav [data-view-target]');
  if(!supports()||!button)return;
  const target=button.dataset.viewTarget;
  if(button.dataset.flowChild) return;
  if(target!=='train'&&target!=='evaluate')return;
  if(!guest()&&!session)return;
  const saved=lastLesson();
  if(target==='evaluate'&&!saved)return;
  event.preventDefault();
  event.stopPropagation();
  if (session?.page===target) return;
  open(target,target==='train'?selectedLesson():saved.id);
},true);
function restore() {
  const step=history.state?.lesson;
  if (!step || step.robot!==product() || step.page!==view())return;
  const last=lastLesson();
  if (step.page==='train'||(last && last.id===step.id))open(step.page,step.id,last);
}
window.addEventListener('popstate',()=>queueMicrotask(restore));
window.addEventListener('pageshow',event=>{if(!event.persisted&&!session)restore();});
new MutationObserver(sync).observe(body,{attributes:true,attributeFilter:['data-product','data-active-view','class']});
sync();
