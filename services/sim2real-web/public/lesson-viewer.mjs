// Render learned frames directly. Neither viewer creates a simulator session.
import { waveProfile, kneeGuide } from './hand-trail.mjs?v=3';
import { loadBundledOriginmanStlScene } from './originman-creative-decks.mjs';
import { ORIGINMAN_JOINT_ORDER, computeOriginmanFK, fkToMujocoBodies } from './originman-kinematics.mjs';

const scripts = new Map();
function load(name, file) {
  if (window[name]) return Promise.resolve(window[name]);
  if (!scripts.has(name)) scripts.set(name, new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = new URL(file, import.meta.url).href;
    script.onload = () => resolve(window[name]);
    script.onerror = reject;
    document.head.append(script);
  }).catch(error => { scripts.delete(name); throw error; }));
  return scripts.get(name);
}

export async function viewer(canvas, clip, signal, lost, progress, angle) {
  function bind(stage,draw) {
    draw.view=name=>{
      if (stage.setView)stage.setView(name);
      else stage.setCamera({azimuth:({front:0,quarter:35,side:90,back:180,top:0})[name],elevation:name==='top'?-84:-12,distance:1.04,immediate:true});
    };
    draw.jointPoint=name=>stage.jointScreenPoint?.(name);
    return draw;
  }
  if (clip.id==='primitive' || clip.id==='kick' || clip.id.startsWith('walk-')) {
    const url = new URL('./api/v1/duck/robots/rdkdino/display', document.baseURI);
    const [lib,data] = await Promise.all([load('RobotDisplayWebGL','robot-display-webgl.js?v=7'),
      fetch(url,{signal}).then(r=>r.json())]);
    signal.throwIfAborted();
    const {kinematics,homeQpos}=data.display;
    const full=url.href+'/glb';
    const glbUrl=lib.displayUrl && !document.getElementById('rdkdino-high-resolution')?.checked?await lib.displayUrl(data.display,full):full;
    signal.throwIfAborted();
    let route, previous = -1;
    const stage=lib.createViewer({canvas,pitch:clip.pitch,kinematics,homeQpos,glbUrl,onError:lost,onProgress:progress,showTrail:()=>Boolean(route)});
    signal.addEventListener('abort',()=>stage.dispose(),{once:true});
    await stage.ready;
    signal.throwIfAborted();
    stage.setView(document.querySelector('[data-rdkdino-view].is-active')?.dataset.rdkdinoView||'quarter');
    // Floor marks are attached to the simulated ground. Rebuild the visited
    // part from sampled poses on seeks. Never draw a shortcut across a loop.
    return bind(stage,(pose, path, index, ball)=>{
      if (clip.pitch) stage.showScan(pose,index<=clip.pitch.aim);
      stage.setReferenceBall?.(ball);
      if(route!==path || index<previous) {
        stage.resetTrail();
        route=path;
        previous=-1;
      }
      if(route && index>previous+1) {
        for(const i of route.marks) {
          if(i>=index)break;
          if(i>previous)stage.setQpos(route.frames[i]);
        }
      }
      previous=index;
      stage.setQpos(pose);
    });
  }
  const [lib,data] = await Promise.all([load('OriginmanWebGL','originman-webgl.js'),loadBundledOriginmanStlScene(window)]);
  signal.throwIfAborted();
  const order=ORIGINMAN_JOINT_ORDER.map(j=>clip.joints.indexOf(j));
  if (order.includes(-1) || !data?.scene) throw Error('bad scene');
  let legs;
  const stage=lib.create(canvas,data.scene,()=>{},lost,()=>legs?.paint());
  signal.addEventListener('abort',()=>stage.dispose(),{once:true});
  stage.setCamera({azimuth:angle,elevation:-12,distance:1.04,immediate:true});
  const render=bind(stage,pose=>{
    const fk=computeOriginmanFK(order.map(j=>pose[j]+clip.stance[j]),{absoluteJoints:true});
    const sample={time:0,bodies:fkToMujocoBodies(fk,[0,0,0]),force:[0,0,0]};
    stage.showFrame(sample,sample,0);
    return sample;
  });
  render.profile=signal=>waveProfile(canvas,lib,data.scene,signal);
  render.refreshLegs=()=>legs?.paint();
  render.legFocus=(enabled,scope,visible)=>{
    // Keep the floor still for the shallow squat. The same stage is reused
    // when changing lessons, so restore follow for every other motion.
    stage.setFollow?.(!enabled);
    if(!enabled)return;
    stage.setCamera({targetZ:0.19,immediate:true});
    legs=kneeGuide(canvas,stage,scope,visible);
    scope.addEventListener('abort',()=>{legs=undefined;},{once:true});
  };
  return render;
}
