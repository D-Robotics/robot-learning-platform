import { t } from './t.mjs';
const messages = {
  '● 开始录制 (R)': '● Record (R)',
  '■ 停止录制 (R)': '■ Stop recording (R)',
  '通用 RDK 设备': 'Generic RDK device',
  '录制中': 'Recording',
  '请先登录工作台，再重新连接 OriginBot。': 'Sign in to the workbench, then reconnect OriginBot.',
  '正在加载模型和行走策略，首次打开可能需要一分钟。':
    'Loading the model and walking policy. The first load may take a minute.',
  '正在准备仿真…': 'Preparing simulator…',
  '连接失败，请重试或检查仿真服务。': 'Could not connect. Retry or check the simulator service.',
  '通用设备 · 差速底盘练习': 'Generic device · Differential drive',
  'Cannon · 刚体仿真': 'Cannon · Rigid body simulation',
  'MuJoCo · 手动操控': 'MuJoCo · Manual control',
  'MuJoCo · 目标导航': 'MuJoCo · Goal navigation',
  'MuJoCo · 双足操控': 'MuJoCo · Biped control',
  '请在场景内启动仿真': 'Start the simulator in the scene',
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);
export { t };
