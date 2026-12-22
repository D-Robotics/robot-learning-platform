// Message lookup keyed by the Chinese source; see i18n.js. Without the
// runtime the source is shown as written, placeholders filled.
function uiText(source, params) {
  const runtime = globalThis.SimI18n;
  if (runtime && typeof runtime.t === 'function') return runtime.t(source, params);
  return params
    ? source.replace(/\{([A-Za-z_]\w*)\}/g, (whole, name) =>
        Object.hasOwn(params, name) ? String(params[name]) : whole,
    )
    : source;
}
  const configured=document.querySelector('meta[name="rdk-sim2real-base-path"]')?.getAttribute('content')||'';
  const pathName=location.pathname;
  const inferred=pathName.endsWith('/originbot-dashboard.html')
    ? pathName.slice(0,-'/originbot-dashboard.html'.length).replace(/\/+$/,'')
    : '';
  const base=(configured&&configured!=='__RDK_SIM2REAL_BASE_PATH__')
    ? configured.replace(/\/+$/,'')
    : (inferred || (pathName.startsWith('/sim2real/')?'/sim2real':''));
  const sim=[],real=[],$=id=>document.getElementById(id); let lastTimestamp=null; let pollTimer=null; let pollBusy=false;
  const number=v=>typeof v==='number'&&Number.isFinite(v)?v:null;
  const val=(v,suffix='')=>number(v)===null?'—':v.toFixed(3)+suffix;
  const token=(name,fallback)=>getComputedStyle(document.documentElement).getPropertyValue(name).trim()||fallback;
  function position(odom={}){const x=number(odom.positionX??odom.x),y=number(odom.positionY??odom.y);return x===null||y===null?null:{x,y};}
  function yaw(imu={}){if(number(imu.yaw)!==null)return imu.yaw;const q=imu.quaternion??imu;if(!['x','y','z','w'].every(k=>number(q[k])!==null))return null;const n=Math.hypot(q.x,q.y,q.z,q.w);if(n<1e-6)return null;const x=q.x/n,y=q.y/n,z=q.z/n,w=q.w/n;return Math.atan2(2*(w*z+x*y),1-2*(y*y+z*z));}
  function rows(entries){const root=$('status');root.replaceChildren();for(const [k,v] of entries){const a=document.createElement('div'),b=document.createElement('div');a.textContent=k;b.textContent=v;b.className='v';root.append(a,b);}}
  function draw(){const c=$('plot'),ctx=c.getContext('2d'),w=c.width,h=c.height,all=sim.concat(real),extent=Math.max(.5,...all.map(p=>Math.abs(p.x)),...all.map(p=>Math.abs(p.y))),scale=(Math.min(w,h)/2-35)/extent;ctx.clearRect(0,0,w,h);ctx.strokeStyle=token('--line-strong','#30363d');ctx.lineWidth=1;for(let i=-4;i<=4;i++){const d=i*extent*scale/4;ctx.beginPath();ctx.moveTo(w/2+d,0);ctx.lineTo(w/2+d,h);ctx.moveTo(0,h/2+d);ctx.lineTo(w,h/2+d);ctx.stroke();}ctx.fillStyle=token('--muted','#64748b');ctx.font='14px system-ui';ctx.fillText(uiText('x / y：米 · 等比例坐标'),12,22);ctx.fillText('±'+extent.toFixed(2)+' m',12,h-14);for(const [points,color] of [[sim,token('--accent','#ea580c')],[real,token('--green','#16a34a')]]){ctx.strokeStyle=color;ctx.fillStyle=color;ctx.lineWidth=3;ctx.beginPath();points.forEach((p,i)=>{const x=w/2+p.x*scale,y=h/2-p.y*scale;i?ctx.lineTo(x,y):ctx.moveTo(x,y);});ctx.stroke();const p=points.at(-1);if(p){ctx.beginPath();ctx.arc(w/2+p.x*scale,h/2-p.y*scale,5,0,2*Math.PI);ctx.fill();}}$('counts').textContent=uiText('仿真 {simLength} 点 · 真机 {realLength} 点', { simLength: sim.length, realLength: real.length });}
  async function get(path){const r=await fetch(base+'/api/sim2real/board-station/'+path,{cache:'no-store',signal:AbortSignal.timeout(4000)});if(!r.ok)throw Error('HTTP '+r.status);const j=await r.json();if(j.ok===false)throw Error(j.error||uiText('数据不可用'));return j;}
  function scheduleTick(){if(pollTimer!==null||document.visibilityState==='hidden')return;pollTimer=setTimeout(()=>{pollTimer=null;void tick();},1000);}
  async function tick(){if(pollBusy||document.visibilityState==='hidden')return;pollBusy=true;try{await Promise.allSettled([get('status').then(j=>{const s=j.status||j,t=s.telemetry&&Object.keys(s.telemetry).length?s.telemetry:s.originbot||{},p=position(t.odom),heading=yaw(t.imu),fresh=Number.isFinite(Date.parse(s.timestamp))&&Math.abs(Date.now()-Date.parse(s.timestamp))<5000;if(p&&fresh&&s.board?.mock===false&&s.timestamp!==lastTimestamp){real.push(p);if(real.length>2000)real.shift();lastTimestamp=s.timestamp;}rows([[uiText('设备'),s.board?.model||'—'],[uiText('数据来源'),s.board?.mock===false?uiText('真实板端'):s.board?.mock===true?'Mock':uiText('未知')],[uiText('电池'),val(t.batteryVoltage??s.power?.voltage,' V')],[uiText('位置'),p?val(p.x)+', '+val(p.y)+' m':'—'],[uiText('航向'),heading===null?'—':(heading*180/Math.PI).toFixed(1)+'°'],[uiText('速度'),val(t.odom?.linearX,' m/s')],[uiText('ROS 话题'),String(s.topics?.length??0)]]);$('connection').textContent=(fresh?uiText('已连接 · '):uiText('数据已过期 · '))+(s.timestamp||uiText('缺少时间戳'));$('connection').className=fresh?'muted':'bad';draw();}).catch(e=>{$('connection').textContent=uiText('状态不可达 · {message}（保留最后一次快照）', { message: e.message });$('connection').className='bad';}),get('policy').then(j=>{const p=j.policy||j;$('policy-state').textContent=uiText('状态：{state} · 已发布 {published} 次', { state: (p.state||uiText('未知')), published: (p.published??0) });$('policy').textContent=JSON.stringify(p,null,2);}).catch(e=>{$('policy-state').textContent=uiText('策略状态不可达 · {message}', { message: e.message });})]);}finally{pollBusy=false;scheduleTick();}}
  document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden'){if(pollTimer!==null){clearTimeout(pollTimer);pollTimer=null;}}else{void tick();}});
  new MutationObserver(()=>draw()).observe(document.documentElement,{attributes:true,attributeFilter:['class']});
  function loadSim(text,name){const lines=text.trim().split(/\r?\n/);if(lines.length>10000)throw Error(uiText('最多导入 10000 行'));const points=[];for(const [i,line] of lines.entries()){if(!line.trim())continue;const row=JSON.parse(line);if(row.source==='board-agent')throw Error(uiText('请选择仿真数据，不能把真机记录标为仿真'));const p=position(row.telemetry?.odom??row.odom);if(!p)throw Error(uiText('第 {line} 行缺少有效 odom 坐标', { line: (i+1) }));points.push(p);}if(!points.length)throw Error(uiText('没有轨迹样本'));sim.splice(0,sim.length,...points);$('sim-note').textContent=uiText('{name} · {count} 个仿真参考点（各自原点，非自动误差评测）', { name, count: points.length });draw();}
  $('sample').addEventListener('click',async()=>{try{const r=await fetch('./demo/originbot-telemetry-sample.jsonl');if(!r.ok)throw Error(uiText('示例不可用'));loadSim(await r.text(),uiText('OriginBot 运动学仿真 · 固定动作示例，非训练策略'));}catch(e){$('sim-note').textContent=e.message;}});$('sim-file').addEventListener('change',async e=>{try{const file=e.target.files[0];if(!file)return;if(file.size>10*1024*1024)throw Error(uiText('文件不能超过 10 MB'));loadSim(await file.text(),file.name);}catch(e){$('sim-note').textContent=uiText('导入失败：{message}', { message: e.message });}});$('clear-real').addEventListener('click',()=>{real.length=0;lastTimestamp=null;draw();});draw();tick();
