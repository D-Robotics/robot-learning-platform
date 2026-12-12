// English messages for `login.html`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    '登录 · RDK Robot Learning Platform': 'Sign in · RDK Robot Learning Platform',
    '切换明暗主题': 'Switch light or dark theme',
    '平台介绍': 'About the platform',
    '仿真、训练到真机部署，{1}一次登录全程打通。': 'From simulation and training to deployment on the real robot,{1}one sign-in covers the whole way.',
    '浏览器 MuJoCo 仿真与轨迹录制，训练记录随账号留存': 'MuJoCo simulation and trajectory recording in the browser; training records stay with your account',
    '多引擎强化学习训练，策略制品签发与受控部署': 'Reinforcement learning with several engines, signed policy artifacts and controlled deployment',
    '真机评测证据全链路可溯，部署有审批与回滚': 'Real-robot evaluation evidence is traceable end to end; deployments are approved and can be rolled back',
    '登录工作台': 'Sign in to the workbench',
    '使用 User Center 账号继续你的机器人学习工作区。': 'Continue to your robot learning workspace with your User Center account.',
    '账号': 'Account',
    '手机号 / 邮箱 / 账号': 'Phone number / email / account',
    '密码': 'Password',
    '请输入密码': 'Enter your password',
    '登 录': 'Sign in',
    '使用邀请码注册账号 →': 'Register with an invite code →',
    '使用邀请码注册': 'Register with an invite code',
    '注册完成后仍从本页登录；项目与数据按账号隔离。': 'After registering, sign in from this page; projects and data are isolated per account.',
    '用户名': 'Username',
    '3–32 位小写字母、数字、_ . -': '3–32 characters: lowercase letters, digits, _ . -',
    '只能包含小写字母、数字、下划线、点和短横线，注册后不可修改。': 'Only lowercase letters, digits, underscores, dots and hyphens; it cannot be changed after registration.',
    '至少 10 位': 'At least 10 characters',
    '至少 10 位，不能与用户名相同，请勿使用常见弱密码。': 'At least 10 characters, different from your username; avoid common weak passwords.',
    '邀请码': 'Invite code',
    '向管理员索取。每个邀请码只能使用一次，并决定账号的角色。': 'Ask an administrator. Each invite code can be used once and decides the account\'s role.',
    '注 册': 'Register',
    '← 返回登录': '← Back to sign-in',
    '使用企业 SSO 授权登录 →': 'Sign in with company SSO →',
    '← 返回工作台（继续游客试玩）': '← Back to the workbench (continue as a guest)',
    '登录视为您已同意平台的使用条款与隐私政策{1}RDK Robot Learning Platform · Robot Learning Workbench': 'By signing in you agree to the platform\'s terms of use and privacy policy.{1}RDK Robot Learning Platform · Robot Learning Workbench',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
