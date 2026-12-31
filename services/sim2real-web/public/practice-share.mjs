import { t as i18nText } from './i18n/practice-share.i18n.mjs';

const endpoint = './api/v1/duck/practice-review';
const receipts = new WeakMap();

export async function sharePractice(button, status, data) {
  if (button.disabled) return;
  const revoke = data === null;
  const receipt = receipts.get(status);
  if (revoke && !receipt) return;
  if (
    !revoke &&
    !window.confirm(
      i18nText(
        '将本次仿真测量摘要或运行 ID（按当前页面）共享给同账号插件 10 分钟，替换上次共享。本地单用户服务的连接者均可读取。继续吗？',
      ),
    )
  )
    return;
  button.disabled = true;
  const undo = receipt?.undo ?? document.createElement('button');
  undo.disabled = true;
  try {
    const response = await fetch(
      revoke ? endpoint + '?id=' + encodeURIComponent(receipt.id) : endpoint,
      {
        method: revoke ? 'DELETE' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: revoke ? undefined : JSON.stringify(data),
        signal: AbortSignal.timeout(10000),
      },
    );
    const result = await response.json();
    if (!response.ok || !result.ok || (!revoke && !result.id)) throw Error();
    clearTimeout(receipt?.timer);
    if (revoke) {
      status.textContent = result.removed
        ? i18nText('已撤回共享。')
        : i18nText('该共享已过期或被替换。');
      receipts.delete(status);
      return;
    }
    status.textContent = i18nText('已共享 10 分钟。在插件对话中说「复盘我刚共享的记录」。');
    undo.type = 'button';
    undo.textContent = i18nText('撤回共享');
    undo.className = button.className;
    undo.onclick = () => sharePractice(button, status, null);
    status.append(' ', undo);
    const timer = setTimeout(() => {
      status.textContent = i18nText('共享已过期。');
      receipts.delete(status);
    }, 600000);
    receipts.set(status, { undo, timer, id: result.id });
  } catch {
    status.textContent = i18nText('无法确认共享状态，请检查登录和连接后重试。');
    if (receipt) status.append(' ', undo);
  } finally {
    button.disabled = false;
    undo.disabled = false;
  }
}
