import { t } from './t.mjs';

const messages = {
  '末级另加 20 轮风险补训，开发集复核后择优保留。': 'Add 20 risk refinement iterations to the last level and select on the development set. ',
  '双脚承重站稳 200 ms': 'hold stable two-foot support for 200 ms',
  '底座着地承重 ': 'Rest on the load-bearing base for ',
  '重新站起并': 'Stand up and ',
  '单脚承重迈步': 'Step with single-foot support',
  '换脚迈步，身体前进至少 ': 'Alternate feet and advance the body at least ',
  '单脚支撑 ': 'Balance on one foot for ',
  '换另一脚支撑 ': 'Switch to the other foot for ',
  '坐地时底座承重至少 1 N，躯干高度低于 85 mm。': 'While seated, load the base with at least 1 N and keep the torso below 85 mm. ',
  '摆动脚净空至少 3 mm，另一脚脚底承重至少 1 N。': 'Clear the floor by at least 3 mm with at least 1 N on the opposite sole. ',
  '两脚各摆动至少 60 ms 且各前进至少 12 mm，侧偏小于 50 mm。': 'Swing each foot for at least 60 ms and move each forward at least 12 mm, with less than 50 mm lateral drift. ',
  '结束时身体水平位移小于 45 mm。': 'Finish within 45 mm of the starting position horizontally. ',
  '只限定结果，不提供动作轨迹。2048 个并行环境，每级搜索 32 轮。常规、低电压低摩擦各 24 组初态，5 和 2.5 ms 均完成才计一次。每组环境至少 23 对达标，全程无失稳、越限或违规触地。仅限仿真。': 'Outcome only, no reference trajectory. Search 2048 environments for 32 iterations per level. Test 24 initial states per domain at normal and reduced voltage and friction. At least 23 pairs per domain must pass both 5 and 2.5 ms steps. No instability, limit violations or forbidden contacts. Simulation only.',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);
export { t };
