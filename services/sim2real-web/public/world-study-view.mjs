import {validPrimitive, primitivePlan, validDecision,transferRate} from './dino-demand-guard.mjs';
import { t as i18nText } from './i18n/world-study-view.i18n.mjs';

function diagnosis(reason,stage){
  const label={forwardTilt:i18nText('躯干前后倾误差超限'),lean:i18nText('侧倾误差超限'),depth:i18nText('躯干高度误差超限'),ok:i18nText('未发现失败'),gaze:i18nText('视线误差超限'),steps:i18nText('交替落脚不足'),
    distance:i18nText('前进距离未达标'),lateral:i18nText('侧偏超限'),angle:i18nText('转身角度偏差'),
    drift:i18nText('位移超限'),support:i18nText('支撑或姿态未达标'),contact:i18nText('非足部触地'),
    limit:i18nText('关节或力矩越限'),balance:i18nText('身体失稳')}[reason];
  return reason==='ok'?label:(stage||i18nText('全程'))+' · '+label;
}

export function commandStages(motion) {
  if(typeof motion==='string'&&motion.startsWith('U7:N:'))return primitivePlan(motion)?.stages;
  if (typeof motion!=='string' || !/^(?:U1:[CS]|U[2345]:[FJ]|U6:[TSLNRBJXKVA]|U7:[MPFABCJKRVLIDGQE]):/u.test(motion)) return;
  const labels={D:i18nText('双脚站稳'),L:i18nText('抬左脚'),R:i18nText('抬右脚'),A:i18nText('左脚迈步'),B:i18nText('右脚迈步')};
  let landing=0;
  return motion.slice(5).split(';').map(line=>{
    const [mode,n,y,p]=line.split(',');
    if(/^U6:[LNRBJXKVA]:/u.test(motion)){
      if(mode==='Y')return (+y<0?i18nText('向右转身'):i18nText('向左转身'))+' '+Math.abs(y)+'° · '+Number(n)*20+' ms';
      if(mode.startsWith('C'))labels[mode]=i18nText('双脚支撑下沉')+' '+mode.slice(1).split('T')[0]+' mm'+
        (mode.includes('T')?' · '+(mode.includes('T-')?i18nText('向左倾斜'):i18nText('向右倾斜'))+' '+Math.abs(Number(mode.split('H')[0].split('F')[0].split('T')[1]))+'°':'');
      const forward=Number(mode.split('H')[0].split('F')[1]||0);
      if(forward)labels[mode]+=' · '+(forward>0?i18nText('躯干前倾'):i18nText('躯干后仰'))+' '+Math.abs(forward)+'°';
      if(mode.includes('H'))labels[mode]+=' · '+i18nText('保持')+' '+Number(mode.split('H')[1])*20+' ms';
      if(mode.startsWith('W'))labels[mode]=i18nText('前进')+(mode==='W'?' ≥ '+n:' '+mode.slice(1)+' ± 25')+' mm · '+i18nText('交替落脚')+' ≥ '+Math.floor(n/40);
    }
    if(motion.startsWith('U7:')){
      if(mode==='T'){
        const axes={K:i18nText('坐地或起立'),W:i18nText('最少步数'),N:i18nText('轻推'),D:i18nText('下蹲'),R:i18nText('侧倾'),H:i18nText('转头'),P:i18nText('抬头'),V:i18nText('头部侧倾'),F:i18nText('前倾'),G:i18nText('足高差'),B:i18nText('双足固定'),X:'X',Y:'Y',Z:i18nText('转身')};
        return line.split(',').slice(3).map(a=>(a[0]==='K'?(a[1]==='1'?i18nText('坐地承重'):i18nText('站起末段姿态')):axes[a[0]]+' '+a.slice(1,-2)+(a[0]==='N'?' cN':a[0]==='W'?'':'DGXYB'.includes(a[0])?' mm':'°'))+(a[0]==='N'?'':' ×'+a.at(-1))).join(' + ')+' · '+Number(n)*20+' ms · '+i18nText('保持')+' '+Number(y)*20+' ms';
      }
      const t=Number(y),distance=Math.abs(t);
      const labels7={W:(t<0?i18nText('后退'):i18nText('前进'))+' '+distance+' '+i18nText('步'),
        X:(t<0?i18nText('后退'):i18nText('前进'))+' ≥ '+distance+' mm',
        Y:(t<0?i18nText('向右转身'):i18nText('向左转身'))+' '+distance+'°',
        H:(t<0?i18nText('右看'):i18nText('左看'))+' '+distance+'°',
        R:(t<0?i18nText('向右倾斜'):i18nText('向左倾斜'))+' '+distance+'°',
        D:t?i18nText('下蹲')+' '+distance+' mm':i18nText('恢复站立高度'),
        S:labels.D,V:i18nText('视频倾角与足底高度差')+' '+y+'° / '+p+' mm'};
      const simultaneous=mode==='Q'||mode==='L';
      const axis=simultaneous ? labels7[mode==='Q'?'D':'R']+' + '+(Number(p)<0?i18nText('右看'):i18nText('左看'))+' '+Math.abs(Number(p))+'°' : labels7[mode];
      return axis+' · '+Number(n)*20+' ms';
    }
    if(motion.startsWith('U6:') && (mode==='A'||mode==='B')){
      const count=motion.slice(5).startsWith('A')?6:2;
      landing++;
      return i18nText('交替落脚')+' '+landing+' / '+count+
        (landing===count?' · '+(count===6?i18nText('至少六步'):i18nText('恰好两步')):'');
    }
    return [labels[mode],+y?(+y>0?i18nText('左看'):i18nText('右看'))+Math.abs(y)+'°':i18nText('正前'),
      +p?(+p>0?i18nText('抬头'):i18nText('低头'))+Math.abs(p)+'°':i18nText('平视'),Number(n)*20+' ms'].join(' · ');
  });
}

function agentRows(a,selected) {
  const total=values=>values.reduce((s,v)=>s+v,0);
  const labels={align:i18nText('双步长校准首段'),transfer:i18nText('对照个人经验'),discover:i18nText('学习双向姿态'),calibrate:i18nText('校准关节反馈'),assemble:i18nText('组合共享策略'),adapt:i18nText('策略梯度训练'),repair:i18nText('针对超差阶段补训'),consolidate:i18nText('全程强化巩固'),reuse:i18nText('原策略复测'),expand:i18nText('扩大俯仰范围'),bridge:i18nText('全程衔接补训'),compose:a.donors.length?i18nText('跨任务组合'):i18nText('基础策略搜索'),refine:i18nText('全程补训'),harden:i18nText('原方向困难初态'),reflect:i18nText('镜像困难初态')};
  const final=a.final;
  return [
    [i18nText('自动训练'),i18nText('仅仿真')],
    [i18nText('候选模型数'),String(a.donors.length)],
    ...(a.probes?[[i18nText('额外复测短轨迹（开发集）'),String(a.probes)]]:[]),
    ...(a.basis!==undefined&&a.basis<a.donors.length?[[i18nText('基础模型 / 个人经验'),a.basis+' / '+(a.donors.length-a.basis)]]:[]),
    ...(a.attempts[selected-1].opening?[[i18nText('首段俯仰最大误差（开发集）'),(a.attempts[selected-1].opening/1000).toFixed(3)+'°']]:[]),
    ...(a.span?[[i18nText('原策略俯仰范围'),a.span.join('° – ')+'°']]:[]),
    ...(a.settle?[[i18nText('首段稳定时间'),a.settle*20+' ms']]:[]),
    [i18nText('JEPA 更新次数'),String(a.updates)],
    ...a.attempts.map((r,i)=>[
      (i+1)+' · '+labels[r.kind],
      (i+1===selected?i18nText('选用'):r.kept?i18nText('已替换'):i18nText('已回退'))+' · CPU '+total(r.score.cpu)+'/8 · GPU '+total(r.score.gpu)+'/16384'
    ]),
    [i18nText('独立双步长通过对数'),total(final.cpu)+' / 96'],
    [i18nText('独立 GPU 筛查通过数'),total(final.gpu)+' / 65536'],
    [i18nText('原方向与镜像首个失败段'),final.first.map(n=>n||'—').join(' / ')],
    [i18nText('失稳次数（CPU / GPU）'),total(final.unsafe)+' / '+total(final.falls)],
  ];
}

export function supportRows(run, config) {
  const phases=commandStages(config.motionGoal);
  if (run.taskId==='rdkdino-motion-discovery' && phases) {
    if(run.status!=='completed')return [];
    const m=run.metrics, u=m?.universalStudy;
    const research=config.motionGoal.startsWith('U7:');
    const primitive=config.motionGoal.startsWith('U7:N:');
    const lite=config.motionGoal.startsWith('U6:L:');
    const transfer=/^U6:[KVA]:/u.test(config.motionGoal);
    const demand=/^U6:[NRBJXKVA]:/u.test(config.motionGoal);
    const ppo=!demand && config.motionGoal.startsWith('U6:');
    const decision=u?.decision;
    const contacts=/^U7:[KRVLIDGQE]:/u.test(config.motionGoal);
    const demo=config.motionGoal.startsWith('U7:E:');
    const rise=demo||config.motionGoal.startsWith('U7:Q:');
    const sole=rise||config.motionGoal.startsWith('U7:G:');
    const shooting=sole||config.motionGoal.startsWith('U7:D:');
    const isolated=shooting||config.motionGoal.startsWith('U7:I:');
    const clearance=isolated||config.motionGoal.startsWith('U7:L:');
    const reverse=clearance||config.motionGoal.startsWith('U7:V:');
    const braking=reverse||config.motionGoal.startsWith('U7:R:');
    const lesson=u?.research?.contacts?.curriculum;
    const count=(x,max)=>Number.isInteger(x)&&x>=0&&x<=max;
    const c=u?.research?.contacts;
    if(run.mock!==false||run.artifact?.deployable!==false||!u||
       (primitive&&(!validPrimitive(u)||m.syntheticData||m.cuda!==true||m.measurementStage!=='host-onnx'||u.goal!==config.motionGoal||config.algorithm!=='auto'||
        config.motionWorldModel!==false||u.seed!==config.seed||m.iterations!==32||config.numEnvs!==2048||
        config.maxIterations!==32||m.trainingDevice!=='cuda'||m.successRate!==Math.min(...u.both)/24))||
       (transfer && (!count(u.heads,u.unstable)||u.goal!==config.motionGoal||config.motionWorldModel!==('KA'.includes(config.motionGoal[3]))))||
       (braking && (!lesson || Object.keys(lesson).sort().join(',')!==(isolated?'before,frontier,guidance,held,isolation,phase,retreats,sha256,updates':clearance?'before,frontier,guidance,held,phase,retreats,sha256,updates':reverse?'before,frontier,held,phase,retreats,sha256,updates':'before,held,phase,sha256,updates') ||
        (isolated && (!lesson.isolation||Object.keys(lesson.isolation).sort().join(',')!=='anchor,frozenTicks,rollback,trials'||
          typeof lesson.isolation.anchor!=='string'||!/^[a-f0-9]{64}$/u.test(lesson.isolation.anchor)||
          lesson.isolation.trials!==50||!count(lesson.isolation.frozenTicks,480)||lesson.isolation.frozenTicks<42||
          lesson.isolation.rollback!==(u.selected===0)||lesson.isolation.rollback!==(u.sha256===lesson.isolation.anchor))) ||
        ((clearance||isolated) && (!lesson.guidance||Object.keys(lesson.guidance).sort().join(',')!=='clips,linked,plans,sha256,verified'||
          lesson.guidance.plans!==64||!count(lesson.guidance.verified,64)||!count(lesson.guidance.linked,lesson.guidance.verified)||
          !count(lesson.guidance.clips,8)||typeof lesson.guidance.sha256!=='string'||!/^[a-f0-9]{64}$/u.test(lesson.guidance.sha256))) ||
        (reverse && (!count(lesson.frontier,4)||!count(lesson.retreats,8)||(!lesson.held && lesson.frontier!==0))) ||
        typeof lesson.sha256!=='string'||!/^[a-f0-9]{64}$/u.test(lesson.sha256)||lesson.updates!==32||
        !count(lesson.held,12)||!count(lesson.before,128)||
        lesson.phase!==(c?.composed?'chain':c?.seated?'rise':'entry')))||
       (contacts && (!c||c.tested!==64||!Number.isInteger(c.seated)||!Number.isInteger(c.composed)||
         c.seated>c.tested||c.composed<0||c.composed>c.seated||!/^[a-f0-9]{64}$/u.test(c.sha256)))||
       (/^U7:[JKRVLIDGQE]:/u.test(config.motionGoal) && (u.research?.dynamics?.screened!==3712||u.research?.dynamics?.updates!==576||!/^([a-f0-9]{64})$/u.test(u.research?.dynamics?.sha256)))||
       (demand && (u.version!==6||config.maxIterations!==32||u.envs!==4096||m.iterations!==u.rounds||
         !validDecision(u,config.motionGoal.slice(5).split(';').reduce((n,line)=>n+Number(line.split(',')[1]),0))||
         (transfer ? (u.passed!==(transferRate(u)===1)||m.successRate!==transferRate(u)) : u.passed!==(u.unstable===0&&Math.min(...u.both)>=23))))||
       (ppo && (u.version!==6||u.selected!==160||!u.planner||(lite && (u.planner.enabled!==false||u.planner.plans!==0||u.planner.changes!==0))||!Array.isArray(u.both)||u.both.length!==2||
        u.passed!==(u.unstable===0&&Math.min(...u.both)>=23)))||(research && (u.version!==7||!u.research||u.research.initial?.length!==2||u.both?.length!==2||
       u.passed!==(u.unstable===0&&Math.min(...u.both)>=23)))||(!research&&!demand&&u.version>=4&&u.selected===0&&u.passed)||m.evaluationEpisodes!==(transfer?192:96)||
       (/^U[345]:/u.test(config.motionGoal) && (u.version!==Number(config.motionGoal[1]) || !u.agent || !!u.agent.world!==/^U[345]:J:/u.test(config.motionGoal)))||u.goal!==config.motionGoal||u.seed!==config.seed||(!demand&&u.rounds!==config.maxIterations)||u.envs!==config.numEnvs||
       u.sha256!==run.artifact.sha256||u.gpuSteps!==m.trainingSteps*4||u.stages?.length!==phases.length)
      return [[i18nText('完整动作验收'),i18nText('独立复核证据不足')]];
    return [
      [i18nText('完整动作验收'),u.passed?i18nText('已通过仿真验收'):i18nText('未达标')],
      [i18nText('跨任务迁移'),u.prior?(config.motionGoal.startsWith('U7:A:')?i18nText('共享运动先验'):(ppo||research||demand)?i18nText('官方行走教师迁移'):i18nText('共享运动小脑')):research&&!primitive?i18nText('本体几何初始化'):i18nText('从零训练')],
      ...(demo ? [
        [i18nText('双向轨迹搜索'),i18nText('从坐地和站立两端求解，用完整动力学复核')],
        [i18nText('示范可用范围'),lesson.guidance.linked?i18nText('坐地与起身连续通过'):lesson.guidance.verified?i18nText('仅坐地，尚未验证起身'):i18nText('暂无可行示范')],
      ]:rise ? [
        [i18nText('起身规划'),i18nText('从站姿反推坐姿，正向验证整套动作')],
        [i18nText('伸腿控制'),i18nText('根据脚底受力区域和未来 100 ms 重心变化调整')],
      ]:[]),
      ...(sole ? [
        [i18nText('双脚底与底部同时承重'),i18nText('末段至少 80%，每只脚底至少 0.2 N')],
        [i18nText('允许开始行走'),i18nText('双脚承重、重心居中并连续站稳 80 ms')],
      ]:[]),
      ...(shooting ? [
        [i18nText('坐起轨迹求解'),i18nText('仿真关节与驱动力约束，真机待验')],
        ...(!sole ? [[i18nText('坐下与起身连续通过'),lesson.guidance.linked+' / '+lesson.guidance.plans]] : []),
      ]:[]),
      ...(isolated ? [
        [i18nText('接触校准'),i18nText('常规与压力仿真参数对齐')],
        [i18nText('独立起身练习'),String(lesson.isolation.trials)],
        [i18nText('后续技能保护'),lesson.isolation.rollback?i18nText('已回退，未学会整套动作'):i18nText('冻结后续控制指令')],
      ]:[]),
      ...(clearance ? [
        [i18nText('轨迹规划双域坐地'),lesson.guidance.verified+' / '+lesson.guidance.plans],
        [i18nText('模仿学习有效片段'),String(lesson.guidance.clips)],
        [i18nText('坐起衔接通过'),lesson.guidance.verified?lesson.guidance.linked+' / '+lesson.guidance.verified:i18nText('尚无双域坐地轨迹')],
      ]:[]),
      ...(reverse ? [
        [i18nText('逆向课程通过级数'),lesson.frontier+' / 4'],
        [i18nText('可行性回退次数'),String(lesson.retreats)]
      ]:[]),
      ...(braking ? [
        [i18nText('当前训练阶段'),lesson.phase==='entry'?i18nText('从站姿坐下'):lesson.phase==='rise'?i18nText('从坐姿起身'):i18nText('整套动作衔接')],
        [i18nText('静态保持练习达标'),lesson.held+' / 12'],
        ...(!shooting ? [[i18nText('承重前触发制动'),lesson.before+' / 128']] : [])
      ]:[]),
      ...(contacts ? [[i18nText('双域坐地候选'),c.seated+' / '+c.tested],[i18nText('双域连续坐起候选'),c.composed+' / '+c.tested]]:[]),
      ...(/^U7:[JKRVLIDGQE]:/u.test(config.motionGoal) ? [[i18nText('JEPA 替换候选'),u.research.dynamics.changed+' / '+u.research.dynamics.screened]]:[]),
      ...(primitive ? [
        [i18nText('接触动作探索'),i18nText('从站姿探索 14 个关节，三级各 32 轮')],
        ...(config.motionGoal.endsWith(',R') ? [[i18nText('风险补训'),u.selected===52?i18nText('补训 20 轮后选用新策略'):i18nText('补训 20 轮后保留原策略')]] : []),
        [i18nText('入选策略'),u.selected?i18nText('搜索后的策略'):i18nText('回退到初始站姿，未学会目标')],
        [i18nText('验收条件'),i18nText('每种环境至少 23 对双步长均完成，全程无失稳或违规触地')],
        [i18nText('分项计数'),i18nText('各项独立计数，仅站稳不代表完成整套动作')],
      ] : research ? [
        [i18nText('初始策略开发集（每域 3 对）'),u.research.initial.join(' / ')],
        [i18nText('入选策略'),u.selected?i18nText('搜索后的策略'):i18nText('保留初始策略')],
        [i18nText('独立候选数'),String(u.research.candidates)],
        [i18nText('加权更新轮数'),String(u.research.weighted)],
        [i18nText('停滞恢复轮数'),String(u.research.restarts)],
      ] : []),
      ...(decision?.autonomy ? agentRows(decision.autonomy,u.selected) : demand ? [
        [i18nText('按需训练'),!u.rounds?i18nText('复用原策略，未训练'):u.selected?i18nText('训练后采用新策略'):i18nText('训练后保留原策略')],
        [decision.cycles?.[0]?.screen?i18nText('初测通过（常规 / 压力，各 2 次）'):i18nText('初测通过（常规 / 压力，各 8 次）'),decision.initial.both.join(' / ')],
        ...(decision.latent?[
          ...(decision.latent.pitchRange?[[
            i18nText('同一策略的训练角度'),
            i18nText('躯干后仰')+' '+(-decision.latent.pitchRange[0])+'° / '+i18nText('躯干前倾')+' '+decision.latent.pitchRange[1]+'°'
          ]]:[]),
          [i18nText('已融合技能'),String(decision.latent.skills)],
          [i18nText('JEPA 更新次数'),String(decision.latent.updates)],
          [i18nText('GPU 筛查通过（常规 / 压力，各 2048 次）'),decision.latent.accepted.join(' / ')],
          ...(transfer?[
            [i18nText('镜像双步长通过（常规 / 压力，各 24 对）'),decision.latent.mirror.both.join(' / ')],
            [i18nText('镜像 GPU 通过（常规 / 压力，各 2048 次）'),decision.latent.mirror.accepted.join(' / ')],
            [i18nText('镜像失稳次数'),String(decision.latent.mirror.unsafe)],
            [i18nText('镜像诊断'),diagnosis(decision.latent.mirror.reason,decision.latent.mirror.stage)],
            [i18nText('双向验收要求'),i18nText('原动作、镜像及 GPU 筛查需全部通过')]
          ]:[]),
          [i18nText('筛查 / 并行复核总用时'),decision.latent.gpuMs+' / '+decision.latent.elapsedMs+' ms']
        ]:[]),
        ...(decision.search?[[i18nText('技能检索'),decision.search.used?i18nText('已复测并复用'):decision.search.matched?i18nText('复测未改善'):i18nText('无兼容模型')]]:[]),
        [i18nText('初测诊断'),diagnosis(decision.initial.reason,decision.initial.stage)],
        ...(decision.candidate?[[decision.cycles?.[0]?.screen?i18nText('候选通过（常规 / 压力，各 2 次）'):i18nText('候选通过（常规 / 压力，各 8 次）'),decision.candidate.both.join(' / ')]]:[]),
        ...(decision.cycles?.flatMap((c,i)=>[
          [i18nText('训练轮次 / 目标段'),(i+1)*(decision.latent?16:8)+' / '+c.stage],
          ...(decision.latent?[
            [i18nText('侧倾 / 高度校正量'),c.weights[0].toFixed(2)+'° / '+c.weights[1].toFixed(2)+' mm'],
            ...(c.screen?[
              [i18nText('躯干前倾校正量'),c.weights[2].toFixed(2)+'°'],
              [i18nText('GPU 初筛最低通过数'),Math.min(...c.screen)+' / 2048']
            ]:[]),
            [i18nText('开发集诊断'),diagnosis(c.score.reason,c.score.stage)]
          ]:[
          [decision.search?i18nText('高度 / 视线 / 支撑 / 平衡 / 步态权重'):i18nText('俯仰 / 左右奖励权重'),c.weights.join(' / ')],
          [decision.search?i18nText('开发集最大下沉误差'):i18nText('开发集最大视线误差'),c.worst.toFixed(2)+(decision.search?' mm · ':'° · ')+diagnosis(c.score.reason,c.score.stage)]
          ])
        ])??[]),
        ...(decision.cycles && u.selected ? [[i18nText('入选轮次'),String(u.selected)]] : []),
        [transfer?i18nText('原动作双步长诊断'):i18nText('独立验收诊断'),diagnosis(decision.finalReason,decision.finalStage)]
      ] : lite ? [[i18nText('PPO 运动小脑'),i18nText('轻量策略，仿真推理不加载规划器')]] : ppo ? [
        [i18nText('PPO 运动小脑'),u.planner.enabled?i18nText('JEPA 三步规划'):i18nText('预测未通过校验，使用原指令')],
        [i18nText('规划次数 / 调整次数'),u.planner.plans+' / '+u.planner.changes],
      ] : []),
      ...((u.version>=2 && u.version<=5) && u.agent ? [
        [u.version===5?i18nText('换撑训练'):u.version===4?i18nText('循环步态训练'):u.version===3?i18nText('连续闭环控制'):i18nText('接触技能训练'),u.agent.world ? (u.version===5?i18nText('JEPA 恢复预测'):u.version===4?i18nText('JEPA 风险预筛'):u.version===3?i18nText('JEPA 长时风险预测'):i18nText('动作条件 JEPA')) : i18nText('关闭预测对照')],
        ...(u.version>=4 && u.selected===0 ? [[i18nText('入选策略'),i18nText('保留中立站姿，未学会目标')]] : []),
        [i18nText('预测筛选轮数'),String(u.agent.screened)],
        [i18nText('停滞恢复轮数'),String(u.agent.recoveries)],
      ] : []),
      [demand?i18nText('实际训练轮数'):primitive?i18nText('末级入选轮次'):i18nText('入选轮次'),String(demand?u.rounds:u.selected)],
      [primitive?i18nText('完整动作（常规 / 压力，各 24 对）'):i18nText('完整动作（常规 / 压力，各 24 次）'),u.both.join(' / ')],
      [i18nText('验收失稳次数'),String(u.unstable)],
      [i18nText('头部触地次数'),String(u.heads)],
      ...phases.flatMap((phase,i)=>{
        const label=primitive && i===phases.length-1 ? i18nText('结束时双脚承重站稳 200 ms') : phase;
        const pairs=[[(i+1)+' · '+label,u.stages[i].join(' / ')]];
        const shift=u.agent?.shifts?.[i];
        if(shift)pairs.push([(i+1)+' · '+i18nText('重心转移并保持稳定'),shift.join(' / ')]);
        return pairs;
      }),
    ];
  }
  if (run.taskId==='rdkdino-motion-discovery' && /^E[12]:/u.test(config.motionGoal)) {
    const m=run.metrics, e=m?.effectStudy;
    if(run.status!=='completed')return [];
    if(run.mock!==false||run.artifact?.deployable!==false||!e||m.evaluationEpisodes!==96||
       e.goal!==config.motionGoal||e.seed!==config.seed||e.decisions?.length!==config.maxIterations||
       e.sha256!==run.artifact.sha256||e.gpuSteps!==m.trainingSteps*4)
      return [[i18nText('效果学习验收'),i18nText('独立复核证据不足')]];
    return [
      [i18nText('效果学习验收'),e.passed?i18nText('已通过仿真验收'):i18nText('未达标')],
      [i18nText('自动生成的约束数'),String(e.rules)],
      [i18nText('选用策略'),e.selected===0?i18nText('运动基础模型'):i18nText('强化学习策略')],
      [i18nText('未训练（常规 / 压力）'),e.baseline.join(' / ')],
      [e.version===4?i18nText('初始化（常规 / 压力）'):i18nText('基础模型（常规 / 压力）'),e.source.join(' / ')],
      ...(e.version===4 ? [
        [i18nText('连续阶段数'),String(e.goal.slice(5).split(';').length)],
        [i18nText('跨任务迁移'),e.goal.startsWith('E2:C:')?i18nText('从零训练'):e.inherited?i18nText('用于初始化的阶段数')+' '+e.inherited:e.predictive?.gain?i18nText('仅共享反馈'):e.decisions?.[0]==='screen'?i18nText('筛选后从零训练'):i18nText('没有匹配经验')],
        ...(e.predictive ? [
          [i18nText('JEPA 预选后复测'),e.predictive.tested+' / '+e.predictive.candidates],
          [i18nText('历史动作初始权重'),Math.round(100*e.predictive.weight)+'%'],
          [i18nText('共享反馈初始权重'),(100*e.predictive.gain).toFixed(1)+'%'],
          [i18nText('配对仿真回报差'),e.predictive.observed.toFixed(3)],
        ] : []),
        [i18nText('自主纠错轮数'),'24'],
      ] : []),
      ...(e.version>=3 ? [
        [i18nText('安全复核（每组 32 次）'),e.guardBoth.join(' / ')],
        [i18nText('复核失稳次数'),String(e.guardUnsafe)],
        [i18nText('验收失稳次数'),String(e.unstable)],
      ] : []),
      ...(e.version>=2 ? [
        [e.version===4 ? i18nText('纠错候选数') : e.version===3 ? i18nText('时序候选数') : i18nText('完整物理仿真优化轮数'),String(e.refinements)],
        [i18nText('优化前（常规 / 压力）'),e.before.join(' / ')],
        [i18nText('采用优化结果'),e.refined ? i18nText('已采用') : i18nText('保留原策略')],
      ] : []),
      [i18nText('双步长均成功（每组 24 次）'),e.both.join(' / ')],
      [i18nText('两种步长结果不一致'),e.changed.join(' / ')],
      [i18nText('头部触地次数'),String(e.heads)],
      [i18nText('GPU 物理仿真步数'),String(e.gpuSteps)],
    ];
  }
  const measuredSupport =
    run.taskId === 'rdkdino-adaptive-motion' &&
    run.mock === false &&
    run.status === 'completed' &&
    run.metrics?.adaptiveStudy?.goal === config.motionGoal &&
    config.motionGoal &&
    run.artifact?.deployable === false &&
    run.metrics.adaptiveStudy?.gpuSteps ===
      config.numEnvs * config.maxIterations * (Number(config.motionGoal[2]) * 50 + 80) * 4 &&
    run.metrics.evaluationEpisodes === (run.metrics.adaptiveStudy.joint.length ? 192 : 96) &&
    run.metrics.adaptiveStudy.sha256 === run.artifact.sha256
      ? run.metrics.adaptiveStudy
      : null;
  const world =
    measuredSupport &&
    config.motionDynamics &&
    run.metrics.worldStudy?.mode === config.motionDynamics &&
    run.metrics.worldStudy.sha256 === measuredSupport.sha256 &&
    run.metrics.worldStudy.curve.at(-1)?.iteration === config.maxIterations
      ? run.metrics.worldStudy
      : null;
  const support = config.motionDynamics && !world ? null : measuredSupport;
  return support
    ? [
        [
          i18nText('单脚组合仿真验收'),
          (world?.passed ?? support.passed) ? i18nText('已通过四组仿真验收') : i18nText('未达标'),
        ],
        ...(world
          ? [
              [
                i18nText('训练方式'),
                {
                  baseline: i18nText('固定 CEM 基线'),
                  state: i18nText('普通状态预测'),
                  jepa: i18nText('JEPA 表征预测'),
                  plan: i18nText('JEPA 预测规划'),
                reference: i18nText('校准物理基线'),
                cerebellum: i18nText('时序运动小脑'),
                frozen: i18nText('小脑 + 固定 JEPA'),
                continual: i18nText('小脑 + 持续学习 JEPA'),
                freeDirect: i18nText('全身自主搜索'),
                freeExplore: i18nText('全身搜索与停滞恢复'),
                freeTransfer: i18nText('运动小脑预训练与迁移'),
                freeAgent: i18nText('预训练与自主恢复'),
                loopControl: i18nText('同步物理对照'),
                loopPredict: i18nText('预测式重心补偿'),
                loopPolicy: i18nText('重心补偿 + 闭环策略梯度'),
                loopHip: i18nText('跨环境训练 + 分阶段髋部补偿'),
                loopRobust: i18nText('跨环境闭环强化学习'),
                guarded: i18nText('迁移对照与自动回退'),
                feedback: i18nText('真机反馈校准与 JEPA 增量训练'),
                }[world.mode],
              ],
              ...(world.edge ? [
                [i18nText('板端目标'), i18nText('RDK X5 · CPU 推理 · 50 Hz · 尚未上板验证')],
                ...(!world.free ? [[i18nText('仿真学习轨迹'), String(world.edge.episodes)],
                [i18nText('世界模型版本数'), String(world.edge.versions.length)]]:[]),
              ] : []),
              ...(world.free ? [
                [i18nText('选用策略'),world.free.origin==='frozen' && world.selectedIteration===1?i18nText('保留冻结小脑'):world.selectedIteration<=world.free.pretrainRounds?i18nText('保留预训练检查点'):i18nText('选用目标任务策略')],
                [i18nText('小脑来源'),world.free.origin==='online'?i18nText('本轮预训练'):world.free.origin==='frozen'?i18nText('复用已核验权重'):i18nText('未预训练')],
                [i18nText('预训练轮数'),String(world.free.pretrainRounds)],
                [i18nText('几何探索 / 稳定调整 / 转头调整'),['geometry','stabilize','track'].map(k=>world.free.decisions.filter(x=>x===k).length).join(' / ')],
              ]:[]),
              ...(world.loop ? [
                [i18nText('物理配置'),i18nText('实验仿真 · 电机周期 5 毫秒')],
                ...(world.loop.lookaheadMs ? [
                  [i18nText('预测时长（毫秒）'),String(world.loop.lookaheadMs)],
                  [i18nText('选用策略'),world.loop.selected?i18nText('重心补偿策略'):i18nText('保留前半程策略')],
                  [i18nText('策略梯度 / 环境随机化轮数'),world.loop.gradientRounds+' / '+world.loop.randomizedRounds],
                ]:[]),
              ]:[]),
              ...(world.guard ? [
                [i18nText('迁移决策'),world.guard.selected==='cold'?i18nText('保留冷启动'):i18nText('选用迁移策略')],
                ...(world.guard.selected==='cold'?[[i18nText('回退原因'),{
                  uncertain:i18nText('独立复核证据不足'),regression:i18nText('单项退步'),disagreement:i18nText('步长分歧增加'),
                  'no-gain':i18nText('开发集未见收益'),'head-contact':i18nText('出现头部接触')
                }[world.guard.reason]]]:[]),
                [i18nText('开发集冷启动 / 迁移（每组 4 次）'),world.guard.cold.both.join(' · ')+' / '+world.guard.warm.both.join(' · ')],
                ...(world.guard.confirmation ? [
                  [i18nText('物理配置'), world.guard.confirmation.profile==='historical'?i18nText('原始仿真'):i18nText('实验仿真 · 电机周期 5 毫秒')],
                  [i18nText('独立复核（迁移胜 / 负 / 平）'), [world.guard.confirmation.wins,world.guard.confirmation.losses,world.guard.confirmation.n-world.guard.confirmation.wins-world.guard.confirmation.losses].join(' / ')],
                ] : []),
                [i18nText('真机反馈'),world.feedback?(world.feedback.accepted?i18nText('已采用反馈更新'):i18nText('保留原预测器')):i18nText('未用于训练')],
                ...(world.feedback?[[i18nText('反馈训练 / 验证轨迹'),world.feedback.train+' / '+world.feedback.validation],
                  ...(world.feedback.calibrated?[[i18nText('关节响应延迟（毫秒）'),String(world.feedback.lagMs)]]:[])]:[])
              ]:[]),
              [i18nText('选用轮次'), String(world.selectedIteration)],
              [
                i18nText('配对顺序'),
                support.joint.length
                  ? i18nText('单脚常规、单脚压力、组合常规、组合压力')
                  : i18nText('单脚常规、单脚压力'),
              ],
              [i18nText('两种步长均成功（每组 24 次）'), world.both.join(' / ')],
              [i18nText('两种步长结果不一致'), world.changed.join(' / ')],
              [i18nText('复评轮次'), world.curve.map((c) => c.iteration).join(' / ')],
              [
                i18nText('各轮最弱组通过数（每组 4 次）'),
                world.curve.map((c) => Math.min(...c.both)).join(' / '),
              ],
            ]
          : [
              [i18nText('优胜算法'), support.selected.toUpperCase()],
              [
                i18nText('追加训练'),
                support.refined ? i18nText('采用追加训练结果') : i18nText('保留首轮策略'),
              ],
            ]),
        [
          i18nText('验收顺序'),
          i18nText('5 ms 常规与扰动、2.5 ms 常规与扰动。每组 24 次，四组均至少通过 23 次。'),
        ],
        [i18nText('连续单脚支撑'), support.support.join(' / ')],
        ...(support.joint.length
          ? [
              [i18nText('按顺序准确转头'), support.tracked.join(' / ')],
              [i18nText('两项同时达标'), support.joint.join(' / ')],
            ]
          : []),
        [i18nText('头部触地次数'), String(support.heads)],
        [i18nText('GPU 物理仿真步数'), String(support.gpuSteps)],
      ]
    : [];
}
