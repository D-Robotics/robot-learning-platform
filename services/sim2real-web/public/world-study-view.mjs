import { t as i18nText } from './i18n/world-study-view.i18n.mjs';

export function commandStages(motion) {
  if (typeof motion!=='string' || !/^(?:U1:[CS]|U[234]:[FJ]):/u.test(motion)) return;
  const labels={D:i18nText('双脚站稳'),L:i18nText('抬左脚'),R:i18nText('抬右脚'),A:i18nText('左脚迈步'),B:i18nText('右脚迈步')};
  return motion.slice(5).split(';').map(line=>{
    const [mode,n,y,p]=line.split(',');
    return [labels[mode],+y?(+y>0?i18nText('左看'):i18nText('右看'))+Math.abs(y)+'°':i18nText('正前'),
      +p?(+p>0?i18nText('抬头'):i18nText('低头'))+Math.abs(p)+'°':i18nText('平视'),Number(n)*20+' ms'].join(' · ');
  });
}

export function supportRows(run, config) {
  const phases=commandStages(config.motionGoal);
  if (run.taskId==='rdkdino-motion-discovery' && phases) {
    if(run.status!=='completed')return [];
    const m=run.metrics, u=m?.universalStudy;
    if(run.mock!==false||run.artifact?.deployable!==false||!u||(u.version===4&&u.selected===0&&u.passed)||m.evaluationEpisodes!==96||
       (/^U[34]:/u.test(config.motionGoal) && (u.version!==Number(config.motionGoal[1]) || !u.agent || !!u.agent.world!==/^U[34]:J:/u.test(config.motionGoal)))||u.goal!==config.motionGoal||u.seed!==config.seed||u.rounds!==config.maxIterations||u.envs!==config.numEnvs||
       u.sha256!==run.artifact.sha256||u.gpuSteps!==m.trainingSteps*4||u.stages?.length!==phases.length)
      return [[i18nText('完整动作验收'),i18nText('独立复核证据不足')]];
    return [
      [i18nText('完整动作验收'),u.passed?i18nText('已通过仿真验收'):i18nText('未达标')],
      [i18nText('跨任务迁移'),u.prior?i18nText('共享运动小脑'):i18nText('从零训练')],
      ...((u.version>=2 && u.version<=4) && u.agent ? [
        [u.version===4?i18nText('循环步态训练'):u.version===3?i18nText('连续闭环控制'):i18nText('接触技能训练'),u.agent.world ? (u.version===4?i18nText('JEPA 风险预筛'):u.version===3?i18nText('JEPA 长时风险预测'):i18nText('动作条件 JEPA')) : i18nText('关闭预测对照')],
        ...(u.version===4 && u.selected===0 ? [[i18nText('入选策略'),i18nText('保留中立站姿，未学会目标')]] : []),
        [i18nText('预测筛选轮数'),String(u.agent.screened)],
        [i18nText('停滞恢复轮数'),String(u.agent.recoveries)],
      ] : []),
      [i18nText('入选轮次'),String(u.selected)],
      [i18nText('完整动作（常规 / 压力，各 24 次）'),u.both.join(' / ')],
      [i18nText('验收失稳次数'),String(u.unstable)],
      [i18nText('头部触地次数'),String(u.heads)],
      ...phases.flatMap((phase,i)=>{
        const pairs=[[(i+1)+' · '+phase,u.stages[i].join(' / ')]];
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
