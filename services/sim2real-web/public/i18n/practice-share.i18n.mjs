import { t } from './t.mjs';
const messages = {
    "将本次仿真测量摘要或运行 ID（按当前页面）共享给同账号插件 10 分钟，替换上次共享。本地单用户服务的连接者均可读取。继续吗？": "Share this simulation summary or run ID with your account’s plugin for 10 minutes? This replaces the previous share. Anyone connected to a single-user local service can read it.",
    "已撤回共享。": "Sharing revoked.",
    "该共享已过期或被替换。": "Share expired or replaced.",
    "已共享 10 分钟。在插件对话中说「复盘我刚共享的记录」。": "Shared for 10 minutes. Ask the plugin to review the record you just shared.",
    "撤回共享": "Revoke",
    "共享已过期。": "Sharing expired.",
    "无法确认共享状态，请检查登录和连接后重试。": "Sharing status unknown. Check sign-in and connection, then retry.",
};
if (globalThis.SimI18n) globalThis.SimI18n.register('en', messages);
export { t };
