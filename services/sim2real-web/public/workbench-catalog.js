/**
 * Pure static robot product profiles, simulator control keymaps, and task
 * catalog definitions extracted from `app.js`.
 *
 * Loaded as a classic defer script before `app.js` and exposes frozen data via
 * `globalThis.RDK_WORKBENCH_CATALOG`. Contains zero DOM manipulation.
 */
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
(function attachWorkbenchCatalog(globalObject) {
  const CONTRACT_ID = 'microduck-policy-v1';
  const SIMULATOR_PATH = '/mujoco/microduck/';

  const PRODUCT_PROFILES = Object.freeze({
    microduck: {
      id: 'microduck',
      displayName: 'MicroDuck',
      projectName: 'MicroDuck · X5 Starter',
      kitName: 'RDK X5 Starter Kit',
      contractId: CONTRACT_ID,
      simulatorPath: SIMULATOR_PATH,
    },
    originbot: {
      id: 'originbot',
      displayName: 'OriginBot',
      projectName: 'OriginBot · X5 Mobile',
      kitName: 'RDK X5 + OriginBot',
      contractId: 'originbot-policy-v1',
      simulatorPath: '/originbot-sim/',
    },
    originman: {
      id: 'originman',
      displayName: 'OriginMan',
      projectName: uiText('OriginMan · 人形机器人'),
      kitName: uiText('OriginMan 人形机器人'),
      contractId: 'custom-policy-originman-dance-v2',
      simulatorPath: '',
    },
    'rdk-duck': {
      id: 'rdk-duck',
      displayName: 'RDK Duck',
      projectName: 'RDK Duck · X5 Product',
      kitName: uiText('RDK X5 + 配件套件'),
      contractId: 'rdk-duck-policy-v1',
      simulatorPath: '',
    },
    rdkdino: {
      id: 'rdkdino',
      displayName: 'RDKDino',
      projectName: uiText('RDKDino · 双足恐龙机器人'),
      kitName: uiText('RDKDino 14 舵机双足机器人'),
      contractId: 'rdkdino-policy-v1',
      simulatorPath: '',
    },
    custom: {
      id: 'custom',
      displayName: uiText('通用 RDK 设备'),
      projectName: uiText('通用 RDK 设备 · 自定义契约'),
      kitName: uiText('任意 RDK 板卡 + 差速底盘/自定义执行器'),
      contractId: 'custom-policy-v1',
      simulatorPath: '',
    },
  });

  // Keep the MicroDuck template aligned with the upstream physical-key map and
  // the overlay. These are runtime/UI bindings, not claims that every action
  // has a separate ONNX artifact.
  const MICRODUCK_CONTROLS = Object.freeze([
    { id: 'move', label: uiText('移动'), keys: ['W', 'A', 'S', 'D', '↑', '↓', '←', '→'], description: uiText('W/A/S/D 或方向键：前进、后退、左转、右转。'), source: 'keyboard' },
    { id: 'kick-left', label: uiText('左脚踢球'), keys: ['Q'], description: uiText('触发左脚踢球动作。'), source: 'keyboard' },
    { id: 'kick-right', label: uiText('右脚踢球'), keys: ['E'], description: uiText('触发右脚踢球动作。'), source: 'keyboard' },
    { id: 'alternate-kick', label: uiText('换脚踢球'), keys: ['F'], description: uiText('由仿真引擎自动选择下一只脚。'), source: 'keyboard' },
    { id: 'sit-toggle', label: uiText('坐下 / 站起'), keys: ['R'], description: uiText('切换坐下与站立状态。'), source: 'keyboard' },
    { id: 'ground-pick', label: uiText('拾取'), keys: ['G'], description: uiText('触发喙朝地面的拾取动作。'), source: 'keyboard' },
    { id: 'chase-camera', label: uiText('跟随视角'), keys: ['C'], description: uiText('切换跟随镜头，不是相机硬件控制。'), source: 'keyboard' },
    { id: 'locomotion-mode', label: uiText('移动模式'), keys: ['M'], description: uiText('在双足与滚轮模式之间切换。'), source: 'keyboard' },
    { id: 'quack', label: uiText('叫一声'), keys: ['B'], description: uiText('平台覆盖层快捷键（上游桌面键盘未绑定）；移动端按钮和手柄也可触发。'), source: 'ui' },
    { id: 'reset', label: uiText('重置仿真'), keys: ['Space'], description: uiText('重新开始当前仿真。'), source: 'keyboard' },
    { id: 'spawn-ball', label: uiText('生成球'), description: uiText('通过移动端完整控制面板或仿真 API 触发。'), source: 'ui' },
  ]);

  const ACTION_TASKS = Object.freeze({
    walk: { label: uiText('行走'), hint: uiText('稳定步态与速度控制') },
    turn: { label: uiText('转向'), hint: uiText('左右转向与姿态保持') },
    sit: { label: uiText('坐下 / 站起'), hint: uiText('动作切换与自恢复') },
    recover: { label: uiText('自恢复'), hint: uiText('跌倒检测与起身策略') },
    kick: { label: uiText('踢球'), hint: uiText('目标交互与动作衔接') },
    'balance-basketball': {
      label: uiText('篮球平衡 · 循环策略'),
      hint: uiText('鸭子立于滚球，LSTM 从姿态历史推断球运动'),
      scene: uiText('滚球平衡'),
    },
    'balance-stilts': {
      label: uiText('高跷平衡 · 循环策略'),
      hint: uiText('固定枢轴双杆高跷，质量随高度联动'),
      scene: uiText('双杆高跷'),
    },
    'balance-ball': {
      label: uiText('球面平衡 · 循环策略'),
      hint: uiText('鸭子立于大号稳定球，惯性更大，隐藏球态的时间窗更长'),
      scene: uiText('大稳定球'),
    },
    'balance-ladder': {
      label: uiText('梯面攀爬 · 循环策略'),
      hint: uiText('攀爬段代理：爬升率跟踪，梯档相位不可观测，节奏靠动作历史推断'),
      scene: uiText('垂直梯杆'),
    },
    'swing-pump': {
      label: uiText('摆动旋转 · 循环策略'),
      hint: uiText('荡秋千：按指令方向泵动摆幅，泵动相位需从姿态历史推断'),
      scene: uiText('悬挂秋千'),
    },
    'football-single-goal-kick': {
      label: uiText('足球：单鸭射门'),
      hint: uiText('MuJoCo 单鸭追球并把球踢入球门'),
      scene: uiText('1 鸭 · 单球门'),
    },
    'football-2v2': {
      label: uiText('足球：2v2'),
      hint: uiText('双鸭协作、对手脚本与共享进球奖励'),
      scene: uiText('4 鸭 · 双方各 2 · 双球门'),
    },
    'football-3v3': {
      label: uiText('足球：3v3'),
      hint: uiText('三鸭协作、多智能体比赛与 GPU 并行训练'),
      scene: uiText('6 鸭 · 双方各 3 · 双球门 · GPU 并行'),
    },
    custom: { label: uiText('自定义动作'), hint: uiText('使用自己的策略包') },
    'rdkdino-stand': {
      label: uiText('站起'),
      hint: uiText('从倒地姿态站起并保持平衡（Mjlab-StandUp-Flat-RDK_Dino）'),
    },
    'rdkdino-standup-supine': {
      label: uiText('仰卧爬起'),
      hint: uiText('摔倒后背朝地时自动翻身爬起（Mjlab-StandUp-Supine-Flat-RDK_Dino）'),
    },
    'rdkdino-walk': {
      label: uiText('行走'),
      hint: uiText('速度跟踪步态与转向控制（Mjlab-Velocity-Flat-RDK_Dino）'),
    },
    'rdkdino-kick': {
      label: uiText('踢球'),
      hint: uiText('左脚踢球与动作衔接（Mjlab-BallKick-Left-Flat-RDK_Dino）'),
    },
    'rdkdino-recover': {
      label: uiText('跌倒恢复'),
      hint: uiText('粗糙地形速度跟踪与站起恢复（Mjlab-VelStand-Rough-RDK_Dino）'),
    },
    'goal-navigation': { label: uiText('目标导航'), hint: uiText('基于 odom/IMU 的目标点导航') },
    'visual-twist': { label: uiText('视觉跟随'), hint: uiText('相机观测到线速度/角速度') },
    'data-collection': { label: uiText('数据采集'), hint: uiText('同步记录图像、状态和动作') },
  });

  const ORIGINBOT_TASK_IDS = Object.freeze([
    'goal-navigation',
    'visual-twist',
    'data-collection',
    'custom',
  ]);

  const RDKDINO_TASK_IDS = Object.freeze([
    'rdkdino-stand',
    'rdkdino-standup-supine',
    'rdkdino-walk',
    'rdkdino-kick',
    'rdkdino-recover',
  ]);

  const TASK_OPTION_GROUPS = Object.freeze([
    { label: uiText('基础动作'), ids: ['walk', 'turn', 'sit', 'recover', 'kick'] },
    {
      label: uiText('循环策略 · 引擎侧场景'),
      match: (id) => id.startsWith('balance-') || id.startsWith('swing-'),
    },
    { label: uiText('足球 · 引擎侧场景'), match: (id) => id.startsWith('football-') },
  ]);

  function taskIdsForProduct(productId) {
    if (productId === 'originbot') return ORIGINBOT_TASK_IDS;
    if (productId === 'rdkdino') return RDKDINO_TASK_IDS;
    return Object.keys(ACTION_TASKS).filter(
      (id) => !ORIGINBOT_TASK_IDS.includes(id) && !RDKDINO_TASK_IDS.includes(id),
    );
  }

  function defaultTaskForProduct(productId) {
    if (productId === 'originbot') return 'goal-navigation';
    if (productId === 'rdkdino') return 'rdkdino-walk';
    return 'walk';
  }

  function missingModelCopy(productId) {
    if (productId === 'rdk-duck') return uiText('暂无 RDK Duck 模型 · 请导入 manifest');
    if (productId === 'originbot') return uiText('暂无 OriginBot 模型 · 请导入 manifest');
    if (productId === 'rdkdino') return uiText('暂无 RDKDino 模型 · 可在仿真视图直接发起训练');
    return uiText('暂无模型');
  }

  function taskEngineRequirement(taskId) {
    if (taskId.startsWith('football-')) return 'microduck-football';
    if (taskId.startsWith('balance-') || taskId.startsWith('swing-')) return 'microduck-recurrent';
    return '';
  }

  globalObject.RDK_WORKBENCH_CATALOG = Object.freeze({
    CONTRACT_ID,
    SIMULATOR_PATH,
    PRODUCT_PROFILES,
    MICRODUCK_CONTROLS,
    ACTION_TASKS,
    ORIGINBOT_TASK_IDS,
    RDKDINO_TASK_IDS,
    TASK_OPTION_GROUPS,
    taskEngineRequirement,
    taskIdsForProduct,
    defaultTaskForProduct,
    missingModelCopy,
  });
})(typeof globalThis !== 'undefined' ? globalThis : window);
