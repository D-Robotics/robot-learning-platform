import { t } from './i18n/model-hub.i18n.mjs';

const $ = (id) => document.getElementById(id);
const endpoint = './api/v1/duck/model-hub';
const form = $('entry'),
  fields = form.elements,
  dialog = $('detail');
const tabs = ['all', 'mine', 'review'];
const status = {
  pending: t('待审核'),
  published: t('已发布'),
  rejected: t('已退回'),
  withdrawn: t('已撤回'),
};
const samples = [
  ['single-arm-wave', t('单臂挥手')],
  ['squat-rise', t('下蹲起身')],
  ['alternating-knee-lift', t('交替抬膝')],
  ['arms-overhead', t('双臂上举')],
  ['side-tap', t('侧向点步')],
  ['cross-and-open', t('交叉展臂')],
].map(([id, title]) => {
  const root = './originman-dance-references/' + id + '/';
  return {
    id,
    title,
    robot: 'OriginMan',
    task: 'originman-dance',
    author: t('平台示例'),
    sample: true,
    video: root + 'replay.mp4',
    model: root + 'policy.onnx',
    report: root + 'verification.json',
  };
});
let data,
  tab = 'all',
  runId = '',
  previewUrl = '',
  busy = false;
function node(tag, content, css) {
  const el = document.createElement(tag);
  if (content !== undefined) el.textContent = content;
  if (css) el.className = css;
  return el;
}
function button(text, action, css = 'secondary') {
  const el = node('button', text, css);
  el.type = 'button';
  el.onclick = action;
  return el;
}
function line(left, right) {
  const el = node('div', undefined, 'row line');
  el.append(node('span', left), node('b', right));
  return el;
}
function link(text, href, download = false) {
  const el = node('a', text, 'secondary');
  el.href = href;
  if (download) el.download = '';
  else {
    el.target = '_blank';
    el.rel = 'noopener noreferrer';
  }
  return el;
}
function startModal(box, title) {
  const top = node('div', undefined, 'row top');
  const name = node('h2', title);
  if (box === dialog) name.id = 'name';
  const close = button(
    '×',
    () => {
      if (!busy) box.close();
    },
    'close',
  );
  close.setAttribute('aria-label', t('关闭'));
  top.append(name, close);
  box.replaceChildren(top);
  box.showModal();
}
const errorText = () => t('无法连接服务，请检查网络和登录状态后重试。');
async function request(url, body) {
  const headers = data ? { 'X-RDK-Expected-Identity': encodeURIComponent(data.identity) } : {};
  if (body && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET',
    body,
    headers,
    cache: 'no-store',
    signal: AbortSignal.timeout(90000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || result.ok === false) throw Error(result?.message || errorText());
  return result;
}
function fileUrl(item, kind) {
  return endpoint + '/' + item.id + '/files/' + kind;
}

const labels = {
  walk: t('行走与转向'),
  stand: t('站立抗扰'),
  'standup-supine': t('仰卧起身'),
  recover: t('平衡恢复'),
  kick: t('踢球'),
  'single-goal-kick': t('单球门射门'),
  'single-arm-wave': t('单臂挥手'),
  'squat-rise': t('下蹲起身'),
  'alternating-knee-lift': t('交替抬膝'),
  'arms-overhead': t('双臂上举'),
  'side-tap': t('侧向点步'),
  'cross-and-open': t('交叉展臂'),
  'alternating-arms': t('交替摆臂'),
  'weight-shift': t('重心转移'),
  'open-pose': t('展开定格'),
  'side-lean': t('侧倾'),
};
const skillOf = (task) => task.replace(/^(rdkdino-|microduck-|originman-dance:)/, '');
const labelOf = (task) => labels[skillOf(task)] || task;
function ruleText(c) {
  if (c.protocol === 'football-v1')
    return t(
      '单球门射门 · MuJoCo 高层控制器，20 维输入、4 维输出。固定 20 局，进球至少 16 次达标。',
    );
  if (c.robot === 'OriginMan')
    return t('按 95、100、105 BPM 分别执行四拍动作，三档均需完成动作且通过姿态与接触检查。');
  const rules = {
    walk: t('三组直行、两组转向，检查前进距离、方向和跌倒。'),
    stand: t('五组轻推后站稳，最后半秒保持直立，位移小于 10 厘米。'),
    recover: t('五组速度扰动后恢复直立，检查位移和末速度。'),
    kick: t('从五个球位起踢，脚部须触球，球向前移动至少 15 厘米，并保持平衡。'),
    'standup-supine': t('从五种仰卧角度起身，六秒内恢复高度，末段平均倾角小于 20°。'),
  };
  return rules[skillOf(c.task)] + ' ' + t('61 维输入、14 维输出，5 组至少通过 4 组。');
}
function results(info, c, repeated) {
  const cases = repeated ? c.repeated : c.cases;
  const passed = repeated ? cases.filter(Boolean).length : c.passed;
  info.append(line(repeated ? t('首次独立复现') : t('平台评测'), passed + ' / ' + c.episodes));
  if (cases && passed < c.episodes)
    info.append(
      node(
        'p',
        t('未通过的测试组（按顺序）') +
          ' ' +
          cases
            .map((ok, i) => (ok ? '' : i + 1))
            .filter(Boolean)
            .join('、'),
        'note',
      ),
    );
}
const benchmark = $('benchmark');
function configure() {
  const choices = (data.checks || []).filter(
    (c) =>
      !runId ||
      !fields.task.readOnly ||
      c.task === fields.task.value ||
      c.task.split(':')[0] === fields.task.value,
  );
  benchmark.replaceChildren(
    ...choices.map((c) => new Option(c.robot + ' · ' + labelOf(c.task), c.task)),
  );
  benchmark.add(new Option(t('其他任务 · 仅展示回放'), ''));
  const selected = fields.task.value;
  benchmark.value = selected
    ? choices.find((c) => c.task === selected)?.task || ''
    : choices[0]?.task || '';
  benchmark.onchange();
}
function updateProtocol() {
  const check = data.checks?.find((c) => c.task === benchmark.value);
  $('manual-mode').hidden = !check;
  fields.video.required = !check || fields.mode.checked;
  $('protocol').textContent = fields.video.required
    ? t('请上传仿真回放。审核发布后可获 10 分。')
    : ruleText(check) + ' ' + t('回放可选。首次独立复测通过再得 30 分。');
}
benchmark.onchange = () => {
  const check = data.checks?.find((c) => c.task === benchmark.value);
  $('custom-task').hidden = !!check;
  if (check) {
    if (!fields.robot.readOnly) fields.robot.value = check.robot;
    if (!fields.task.readOnly) fields.task.value = check.task.split(':')[0];
  } else if (
    !runId &&
    fields.task.value &&
    data.checks?.some(
      (c) => c.task === fields.task.value || c.task.split(':')[0] === fields.task.value,
    )
  ) {
    fields.task.value = '';
    fields.robot.value = '';
  }
  fields.mode.checked = !check;
  updateProtocol();
};
fields.mode.onchange = updateProtocol;
samples.unshift({
  id: 'dino-demo',
  robot: 'RDKDino',
  task: 'rdkdino-walk',
  title: t('行走与转向'),
  author: 'Hiwonder',
  sample: true,
  video: './model-hub-dino.mp4',
  report: './model-hub-dino.json',
  description: t('RDK Dino 行走策略 · 50 Hz 闭环仿真，回放展示 0.2 m/s 直行。'),
});
function stats(item) {
  if (item.id === 'dino-demo') return t('MuJoCo 仿真 · 5 / 5 组通过');
  if (item.evaluation)
    return (
      labelOf(item.task) +
      ' · ' +
      t('通过 {n} / {total} 组', { n: item.evaluation.passed, total: item.evaluation.episodes })
    );
  if (item.sample) return t('MuJoCo 仿真 · 3 档节拍');
  if (item.goals !== null) return t('平台仿真 · 20 局进球 {goals} 次', { goals: item.goals });
  return item.description;
}
function makeCard(item) {
  const el = button('', () => openDetail(item), 'card');
  const cover = node('span', undefined, 'cover');
  if (item.video) {
    const video = node('video', undefined, item.sample ? 'reference' : '');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.src = item.video + '#t=0.6';
    video.onerror = () => video.replaceWith(node('span', t('回放不可用')));
    cover.append(video);
  } else if (item.evaluation)
    cover.append(node('span', item.evaluation.passed + ' / ' + item.evaluation.episodes, 'score'));
  else if (item.goals !== null) cover.append(node('span', item.goals + ' / 20', 'score'));
  else cover.append(node('span', status[item.status]));
  cover.append(node('span', item.robot, 'tag'));
  if (item.video) cover.append(node('span', t('▶ 回放'), 'play'));
  const copy = node('span', undefined, 'copy');
  const by = node('span', undefined, 'by');
  const badge = item.sample
    ? t('仿真记录')
    : item.status !== 'published'
      ? status[item.status]
      : item.reproduced !== null
        ? t('已复现')
        : item.evaluation || item.goals !== null
          ? t('平台评测')
          : t('作者回放');
  by.append(node('span', item.author), node('b', badge));
  copy.append(node('strong', item.title), node('span', stats(item), 'stats'), by);
  el.append(cover, copy);
  return el;
}
function visible() {
  const items = data?.items || [];
  if (tab === 'mine') return items.filter((i) => i.mine);
  if (tab === 'review') return items.filter((i) => i.canReview);
  return [...items.filter((i) => i.status === 'published'), ...samples];
}
let shown = 12;
function render() {
  const q = $('query').value.trim().toLowerCase(),
    robot = $('robot-filter').value,
    source = $('source-filter').value;
  const items = visible().filter(
    (i) =>
      (!robot || i.robot === robot) &&
      (!source || !!i.sample === (source === 'sample')) &&
      [i.title, i.task, i.author, i.robot].join(' ').toLowerCase().includes(q),
  );
  $('grid').replaceChildren(...items.slice(0, shown).map(makeCard));
  if (!items.length) {
    const empty = node('div', undefined, 'empty');
    if (robot || source || q)
      empty.append(button(t('没有匹配的模型，清除筛选'), () => select(tab)));
    else if (tab === 'mine' && data?.editor) empty.append(button(t('分享第一个模型'), begin));
    else empty.textContent = tab === 'review' ? t('没有待审核的投稿。') : t('还没有分享。');
    $('grid').append(empty);
  }
  $('count').textContent = t('共 {count} 个模型', { count: items.length });
  if (shown < items.length)
    $('count').append(
      ' ',
      button(t('显示更多'), () => {
        shown += 12;
        render();
      }),
    );
}
function select(next, reset = true) {
  tab = next;
  shown = 12;
  for (const key of tabs) $(key).setAttribute('aria-pressed', String(tab === key));
  $('heading').textContent = $(tab).textContent;
  const robot = $('robot-filter'),
    prior = robot.value;
  robot.replaceChildren(new Option(t('全部机型'), ''));
  for (const name of new Set(visible().map((i) => i.robot))) robot.add(new Option(name, name));
  $('source-filter').hidden = tab !== 'all';
  if (reset) {
    $('source-filter').value = '';
    $('query').value = '';
  } else if ([...robot.options].some((o) => o.value === prior)) robot.value = prior;
  render();
}
for (const key of tabs) $(key).onclick = () => select(key);
for (const key of ['query', 'source-filter', 'robot-filter'])
  $(key).oninput = () => {
    shown = 12;
    render();
  };
async function load(message = '', next = tab) {
  $('refresh').disabled = true;
  try {
    const result = await request(endpoint);
    data = result;
    for (const item of data.items)
      if (item.hasVideo && ['pending', 'published'].includes(item.status))
        item.video = fileUrl(item, 'video');
    $('notice').textContent = [
      message,
      !data.shared
        ? t('本地单用户工作区，分享仅在本实例可见，不发放积分。')
        : !data.editor
          ? t('当前为只读模式。')
          : '',
    ]
      .filter(Boolean)
      .join(' ');
    $('rules').hidden = $('points').hidden = !data.shared;
    $('points').textContent = t('{n} 积分', { n: data.balance });
    $('review').hidden = !data.reviewer;
    $('mine').hidden = false;
    $('share').disabled = !data.editor;
    select(next, next !== tab || !!message);
    return true;
  } catch (e) {
    data = null;
    $('mine').hidden = $('review').hidden = $('rules').hidden = $('points').hidden = true;
    $('share').disabled = true;
    $('notice').textContent = [message, e.message || errorText(), t('当前只显示平台示例。')]
      .filter(Boolean)
      .join(' ');
    select('all');
    return false;
  } finally {
    $('refresh').disabled = false;
  }
}
$('refresh').onclick = () => load();
$('points').onclick = $('rules').onclick = () => {
  const box = $('wallet');
  startModal(box, t('贡献积分 · {n}', { n: data.balance }));
  const rewards = { publish: t('审核发布'), reproduce: t('首次独立复现'), withdraw: t('撤回') };
  box.append(
    line(rewards.publish, '+10'),
    line(rewards.reproduce, '+30'),
    node(
      'p',
      t(
        '同一模型只奖励一次。仅支持复测的任务可获额外积分。撤回时扣回已发积分。积分不能兑换或提现。',
      ),
      'note',
    ),
    node('h3', t('积分明细')),
  );
  if (!data.ledger.length) box.append(node('p', t('还没有积分记录。'), 'note'));
  for (const entry of data.ledger)
    box.append(
      line(
        new Date(entry.created).toLocaleDateString() +
          ' · ' +
          entry.title +
          ' · ' +
          rewards[entry.kind],
        (entry.amount > 0 ? '+' : '') + entry.amount,
      ),
    );
};
async function openDetail(item) {
  startModal(dialog, item.title);
  dialog.append(node('p', [item.robot, item.task, item.author].join(' · '), 'note'));
  if (item.video) {
    const player = node('video');
    player.controls = true;
    player.loop = true;
    player.muted = true;
    player.playsInline = true;
    player.src = item.video;
    player.onerror = () => player.replaceWith(node('p', t('回放不可用'), 'receipt'));
    dialog.append(player);
  }
  const info = node('div', undefined, 'receipt'),
    actions = node('div', undefined, 'row actions');
  const result = node('p', undefined, 'note');
  result.id = 'result';
  result.setAttribute('role', 'status');
  dialog.append(node('p', item.description || stats(item), 'note'), info, actions, result);
  if (item.id === 'dino-demo') {
    actions.append(
      link(t('查看原始记录'), item.report),
      link(t('策略来源'), 'https://github.com/Hiwonder/rdkdino_rl'),
    );
    info.append(
      line(t('平台评测'), '5 / 5'),
      node('p', ruleText(item)),
      node('p', 'Hiwonder · RDK Dino · CC BY-NC-SA 4.0', 'note'),
    );
    return;
  }
  if (item.sample) {
    actions.append(link(t('下载 ONNX'), item.model, true), link(t('查看原始记录'), item.report));
    try {
      const report = await request(item.report);
      for (const row of report.evaluations)
        info.append(
          line(
            row.bpm + ' BPM · ' + t('最大倾角 {angle}°', { angle: row.maxTiltDeg.toFixed(1) }),
            row.allSectionsPassed ? t('通过') : t('未通过'),
          ),
        );
      info.append(node('p', 'SHA-256 · ' + report.policySha256, 'note'));
    } catch {
      info.textContent = errorText();
    }
    return;
  }
  if (item.evaluation) {
    const c = item.evaluation;
    info.append(node('p', labelOf(c.task) + ' · ' + ruleText(c)));
    results(info, c, false);
    if (c.repeated) results(info, c, true);
    else if (item.reproduced !== null)
      info.append(line(t('首次独立复现'), item.reproduced + ' / ' + c.episodes));
    if (c.passed < c.minimum)
      info.append(node('p', t('未达到复测奖励门槛，仅可获得审核发布积分。'), 'note'));
  }
  if (item.hasVideo) info.append(node('p', t('作者提供的回放，未经平台自动核对。')));
  info.append(
    node(
      'p',
      (item.fromRun ? t('来自训练记录') : t('文件上传')) +
        ' · ONNX · ' +
        (item.size / 1024 ** 2).toFixed(2) +
        ' MiB',
      'note',
    ),
    node('p', 'SHA-256 · ' + item.sha256, 'note'),
  );
  if (
    item.status === 'rejected' &&
    item.mine &&
    data.editor &&
    !runId &&
    !fields.title.value &&
    !fields.model.files.length
  )
    actions.append(
      button(t('修改后重提'), () => {
        dialog.close();
        clear();
        for (const key of ['title', 'author', 'task', 'robot', 'description'])
          fields[key].value = item[key];

        begin();
        fields.mode.checked = !item.evaluation;
        updateProtocol();
      }),
    );
  if (item.reason)
    info.append(
      node('p', t('退回原因：{reason}。修改后可重新提交。', { reason: item.reason }), 'danger'),
    );
  if (!['published', 'pending'].includes(item.status)) return;
  info.append(node('p', t('仅授权用于学习和仿真。请在隔离环境检查模型，勿直接上板。'), 'note'));
  actions.append(link(t('下载 ONNX'), fileUrl(item, 'model'), true));
  const act = async (action, payload, success) => {
    if (busy) return;
    busy = true;
    result.textContent = t('正在处理，请稍候…');
    actions.inert = true;
    try {
      const receipt = await request(endpoint + '/' + item.id + '/' + action, payload);
      if (dialog.open) dialog.close();
      await load(typeof success === 'function' ? success(receipt) : success);
    } catch (e) {
      result.textContent = e.message || errorText();
      result.className = 'danger';
    } finally {
      busy = false;
      actions.inert = false;
    }
  };
  if (item.status === 'published' && data.editor)
    actions.append(
      button(t('导入我的草稿'), () =>
        act('import', {}, (r) =>
          t('已登记制品，当前状态为 {state}，编号 {id}。', { state: r.status, id: r.artifactId }),
        ),
      ),
    );
  if (data.editor && item.canReproduce)
    actions.append(
      button(
        t('运行仿真复测'),
        () =>
          act('reproduce', {}, (r) =>
            t('复测通过 {n} / {total} 组，作者获得 30 分。', { n: r.passed, total: r.episodes }),
          ),
        'primary',
      ),
    );
  if (item.canReview && data.editor) {
    info.append(
      node(
        'p',
        t('请核实原创授权、模型与效果的一致性及复现步骤。通过后立即公开并奖励作者 10 分。'),
      ),
    );
    actions.append(
      button(t('退回'), () => {
        const reason = prompt(t('请输入退回原因'));
        if (reason?.trim()) act('review', { decision: 'reject', reason }, t('已退回作者。'));
      }),
      button(
        t('审核发布'),
        () => {
          if (confirm(t('确认审核通过并公开？')))
            act('review', { decision: 'approve' }, t('已发布并发放 10 分。'));
        },
        'primary',
      ),
    );
  }
  if (item.mine && data.editor)
    actions.append(
      button(
        t('撤回分享'),
        () => {
          const points = data.ledger
            .filter((r) => r.work === item.id)
            .reduce((n, r) => n + r.amount, 0);
          if (
            confirm(
              t(
                '撤回后将移除文件并扣回 {n} 分，已下载的副本仍会保留。同一模型不能再次投稿。确认撤回？',
                { n: points },
              ),
            )
          )
            act('withdraw', {}, t('已撤回分享。'));
        },
        'danger',
      ),
    );
}
dialog.oncancel = (e) => {
  if (busy) e.preventDefault();
};
dialog.onclose = () => dialog.replaceChildren();
function begin() {
  $('scope').textContent = data.shared
    ? t('审核通过后，所有登录用户都可查看和下载。请使用公开署名。')
    : t('将直接发布到本地工作区，连接此实例的用户都能读取。');
  $('send').textContent = data.shared ? t('提交审核') : t('发布到本地');
  configure();
  $('submit').showModal();
}
$('share').onclick = begin;
function preview(file) {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = file ? URL.createObjectURL(file) : '';
  $('preview').hidden = !file;
  if (file) $('preview').src = previewUrl;
  else $('preview').removeAttribute('src');
}
fields.video.onchange = () => preview(fields.video.files[0]);
function clear() {
  form.reset();
  preview(null);
  runId = '';
  $('run').hidden = true;
  $('file-label').hidden = fields.model.disabled = false;
  fields.video.required = true;
  fields.task.readOnly = fields.robot.readOnly = false;
  $('error').textContent = '';
  $('submit').close();
}
$('cancel').onclick = () => {
  if (confirm(t('清空已填写的内容？'))) clear();
};
$('submit').oncancel = (e) => {
  if (busy) e.preventDefault();
};
$('submit').querySelector('.close').onclick = () => {
  if (!busy) $('submit').close();
};
form.onsubmit = async (e) => {
  e.preventDefault();
  if (busy) return;
  const body = new FormData(form);
  if (runId) body.set('runId', runId);
  if (benchmark.value.startsWith('originman-dance:'))
    body.set('danceAction', benchmark.value.split(':')[1]);
  if (!benchmark.value) body.set('mode', 'manual');
  if (
    fields.video.files[0]?.size > 30 * 1024 ** 2 ||
    fields.model.files[0]?.size > 50 * 1024 ** 2
  ) {
    $('error').textContent = t('文件过大，请检查模型和视频的大小。');
    return;
  }
  busy = true;
  form.inert = true;
  $('error').textContent = t('正在上传并校验文件…');
  try {
    const { item } = await request(endpoint, body);
    clear();
    await load(
      item.status === 'pending'
        ? t('提交成功，审核通过后发放积分。')
        : t('已保存，请查看我的分享。'),
      'mine',
    );
  } catch (e) {
    $('error').textContent = e.message || errorText();
  } finally {
    busy = false;
    form.inert = false;
  }
};
async function fromTraining(id) {
  try {
    const url = './api/v1/duck/runs/' + encodeURIComponent(id);
    const { run } = await request(url);
    if (
      run?.id !== id ||
      run.status !== 'completed' ||
      run.mock !== false ||
      run.artifact?.format?.toLowerCase() !== 'onnx'
    )
      throw Error(t('请选择已完成的真实 ONNX 训练。'));
    runId = id;
    fields.model.disabled = $('file-label').hidden = true;
    fields.title.value = (run.label || run.taskId || '').slice(0, 64);
    fields.robot.value = run.productId || '';
    fields.task.value = run.taskId || '';
    fields.task.readOnly = !!run.taskId;
    fields.robot.readOnly = !!run.productId;

    $('run').hidden = false;
    $('run').textContent =
      t('已关联训练模型，提交时将核对摘要。') + ' SHA-256 · ' + run.artifact.sha256;
    begin();
    if (
      run.links?.danceVideo ||
      run.links?.danceVideoSigned ||
      run.metrics?.originmanDance?.video ||
      run.metrics?.originmanReference?.video
    ) {
      const use = button(t('使用本次仿真回放'), async () => {
        use.disabled = true;
        try {
          const response = await fetch(url + '/dance-video', {
            signal: AbortSignal.timeout(30000),
            headers: { 'X-RDK-Expected-Identity': encodeURIComponent(data.identity) },
          });
          if (!response.ok) throw Error();
          const file = new File([await response.blob()], 'replay.mp4', { type: 'video/mp4' });
          if (id !== runId) return;
          const transfer = new DataTransfer();
          transfer.items.add(file);
          fields.video.files = transfer.files;
          preview(file);
        } catch {
          $('error').textContent = t('回放读取失败，请手动选择视频。');
        } finally {
          use.disabled = false;
        }
      });
      $('run').append(' ', use);
    }
  } catch (e) {
    $('notice').textContent = e.message || errorText();
  }
}
render();
const id = new URLSearchParams(location.search).get('runId');
if ((await load()) && data.editor && id && /^[a-zA-Z0-9_.-]{1,120}$/.test(id))
  await fromTraining(id);
