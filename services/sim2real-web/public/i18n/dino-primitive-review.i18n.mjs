import { t } from './t.mjs';

const messages = {
  '补训后保留已有策略，本次重新验收。': 'Retained the existing policy after refinement and re-evaluated it. ',
  '基于已有策略补训，本次重新验收。': 'Trained from an existing policy and re-evaluated the result. ',
  '坐地起身': 'Sit and stand up',
  '单脚换撑': 'Switch support legs',
  '动态迈步': 'Dynamic stepping',
  '训练完成 · 验收通过': 'Training finished · Passed',
  '训练完成 · 验收未通过': 'Training finished · Did not pass',
  '训练完成 · 待核验': 'Training finished · Unverified',
  '已回退到初始站姿。': 'Reverted to the initial standing pose.',
  '仅供仿真。': 'Simulation only.',
  '最近搜索得分': 'Latest search score',
  '没有候选通过选优，已回退到初始站姿。站稳分项通过也不代表学会动作。': 'No candidate qualified. Reverted to standing. A stable finish alone does not establish the target skill.',
  '已上报 {n}/96 轮，每阶段 32 轮。': 'Received {n}/96 iterations, 32 per stage.',
  '三阶段搜索得分，各 32 轮': 'Search scores across three stages of 32 iterations each',
  '阶段 {n}': 'Stage {n}',
  '常规 {normal}/24 · 压力 {stress}/24': 'Normal {normal}/24 · Stress {stress}/24',
  '仿真验收通过': 'Simulation passed',
  '仿真验收未通过': 'Simulation failed',
  '两种环境都达到 23/24，且全程无失稳或违规接触。仅限仿真。':
    'Both domains reached at least 23/24 without instability or disallowed contacts. Simulation only.',
  '有 {count} 次复验发生失稳、越限或违规触地。':
    '{count} trials had instability, a limit violation or disallowed ground contact.',
  '未达标阶段为「{name}」。两种环境各需至少 23/24 组通过。':
    'Below target at “{name}”. Each domain needs at least 23/24 pairs.',
  '同一初态下需在两种步长中完整完成全部阶段。':
    'All stages must pass with both time steps from the same initial condition.',
  '完整动作': 'Full motion',
  '验收口径': 'Acceptance rule',
  '每组用 5 和 2.5 毫秒各复验一次，两次均通过才计入。各阶段独立计数。':
    'A pair requires passes at both 5 and 2.5 ms. Stages are counted independently.',
  '全程安全检查': 'Safety throughout',
  '共 96 次复验，失稳或违规 {n} 次，其中头部触地 {h} 次。':
    '96 trials, {n} unstable or invalid, including {h} head contacts.',
  '压力样本 · 50 帧/秒': 'Stress trial · 50 fps',
  '本次压力样本的三维回放': '3D replay of this stress trial',
  '慢放': 'Slow motion',
  '回放帧': 'Replay frame',
  '切换视角': 'Switch view',
  '正在加载 Dino 三维模型…': 'Loading the Dino model…',
  '躯干高度 {z} mm': 'Trunk height {z} mm',
  ' · 左脚 {l} N · 右脚 {r} N · 底座 {b} N': ' · Left {l} N · Right {r} N · Base {b} N',
  '暂停': 'Pause',
  '三维模型加载失败，仍可拖动查看本次高度与载荷。请启用 WebGL 后刷新。':
    '3D model unavailable. Scrub to inspect height and loads. Enable WebGL and refresh to retry.',
  '轨迹数据已核验': 'Trajectory verified',
  '压力轨迹可回放': 'Stress replay ready',
  '慢放 0.25 倍 · 仿真初态 {seed} · 按本次入选策略的实测姿态重放。单条轨迹仅代表该样本。':
    '0.25× · Simulation seed {seed} · Recorded poses from one trial of the selected policy.',
  '验收记录与本次任务不匹配': 'The evaluation does not match this run.',
  '运行未完成，暂无验收结果': 'Run incomplete. No acceptance result.',
  '本次没有可核验的搜索记录。': 'No verified search history.',
  '没有与本次策略匹配的压力轨迹。': 'No stress trajectory matches this policy.',
  '等待本次搜索报告': 'Awaiting search report',
  '训练进度见上方。搜索结束并核验后显示三个阶段的实际得分。':
    'See progress above. Measured stage scores appear after verification.',
  '独立验收结束后可查看压力样本。':
    'The stress sample will be available after independent verification.',
  '等待独立验收': 'Awaiting independent checks',
  '无可核验轨迹': 'No verified trajectory',
  '训练过程曲线 · 搜索得分': 'Training curve · Search score',
  '轨迹或搜索记录核验失败': 'Trajectory or search record verification failed',
  '历史运行仅保存了验收摘要': 'Only an evaluation summary is available',
  '暂无已核验轨迹': 'No verified trajectory yet',
  '请使用本次训练存档恢复搜索记录。': 'Restore the search history from this training archive.',
  '需要本次模型和原始压力样本才能恢复回放。':
    'Restore the replay using this model and the original stress sample.',
  '正在核验本次轨迹': 'Verifying trajectory',
  '压力样本末帧': 'Last frame of one stress trial',
  '躯干 {z} mm，左脚 {l} N，右脚 {r} N，底座 {b} N。': 'Trunk {z} mm, left {l} N, right {r} N, base {b} N.',
  '站稳条件': 'Standing criteria',
  '最后 200 ms 需躯干高度 ≥104 mm，双脚各承重 ≥0.5 N，底座承重 <0.05 N，并满足姿态和速度限制。':
    'Final 200 ms require a trunk height ≥104 mm, each foot ≥0.5 N, base <0.05 N, and orientation and speed within limits.',
  '开发集诊断': 'Development diagnostics',
  '筛选候选时有 {n} 次达到分项目标但发生违规接触，已淘汰。这些试验不计入上方独立验收。':
    '{n} development trials reached stage targets with prohibited contact. These rejected trials are excluded from independent evaluation.',
  '每阶段 32 轮，评分标准分阶段变化': '32 iterations per stage. Scoring changes by stage.',
  '待核验': 'Pending verification',
  '未验收': 'Not evaluated',
  '模拟数据不参与正式验收': 'Demo data cannot qualify for acceptance.',
  '没有已核验的得分': 'No verified scores',
  '独立验收完成后显示常规与压力结果。':
    'Normal and stress results appear after independent evaluation.',
  '查看验收': 'Evaluation',
  '查看曲线': 'Curve',
  '查看回放': 'Replay',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);
export { t };
