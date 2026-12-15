// English messages for `login.js`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    '只读': 'Read only',
    '编辑': 'Editor',
    '操作': 'Operator',
    '所有者': 'Owner',
    '管理员': 'Administrator',
    '登 录': 'Sign in',
    '使用账号密码或企业 SSO 登录，继续你的机器人学习工作区。': 'Sign in with an account and password or your company SSO to continue to your robot learning workspace.',
    '注册未完成，请检查填写内容后重试。': 'Registration did not complete. Check what you entered and try again.',
    '注册成功（角色：{roleLabel}）。请使用刚设置的密码登录。': 'Registered with the role {roleLabel}. Sign in with the password you just set.',
    '注册成功。请使用刚设置的密码登录。': 'Registered. Sign in with the password you just set.',
    '注册服务暂时不可用，请稍后重试。': 'The registration service is temporarily unavailable. Try again later.',
    '正在登录…': 'Signing in…',
    '账号或密码不正确，请检查后重试。': 'The account or password is incorrect. Check it and try again.',
    '登录服务暂时不可用，请稍后重试。': 'The sign-in service is temporarily unavailable. Try again later.',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
