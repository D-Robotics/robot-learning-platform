/* global $, BASE_PATH, openRobotPackTraining, setText, showToast, syncSelect */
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
/**
 * RDKDino 3D display studio (classic script, loaded before `app.js`).
 *
 * A robot pack whose viewer is `webgl-display` renders its upstream display
 * assets in the browser (kinematics JSON + GLB, served same-origin by
 * /v1/duck/robots/:id/display). Sliders and demo motions are built from the
 * served joint list, so another pack with the same contract needs no new code.
 *
 * Kept out of `app.js` (monolith line ratchet) and wired through the DOM: the
 * studio follows `body[data-product]` and the visible view section, and calls
 * the workbench's global helpers (`request`, `setText`, `showToast`,
 * `openRobotPackTraining`) only from event handlers, after `app.js` ran.
 */
(function attachRdkdinoStudio() {
  const { ACTION_TASKS, RDKDINO_TASK_IDS } = globalThis.RDK_WORKBENCH_CATALOG;
  const currentProduct = () => document.body.dataset.product || '';
const RDKDINO_ROBOT_ID = 'rdkdino';
const rdkdinoStudio = {
  loading: null,
  viewer: null,
  manifest: null,
  taskId: 'rdkdino-walk',
  submitting: false,
  jointControls: new Map(),
  webglPromise: null,
};

function ensureRobotDisplayWebGL() {
  if (globalThis.RobotDisplayWebGL) return Promise.resolve(globalThis.RobotDisplayWebGL);
  if (rdkdinoStudio.webglPromise) return rdkdinoStudio.webglPromise;
  rdkdinoStudio.webglPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = './robot-display-webgl.js?v=1';
    script.async = true;
    script.dataset.robotDisplayLoader = '1';
    script.addEventListener('load', () => {
      if (globalThis.RobotDisplayWebGL) resolve(globalThis.RobotDisplayWebGL);
      else reject(new Error(uiText('三维渲染脚本未导出查看器')));
    });
    script.addEventListener('error', () => {
      script.remove();
      rdkdinoStudio.webglPromise = null;
      reject(new Error(uiText('无法加载三维渲染脚本 robot-display-webgl.js')));
    });
    document.head.append(script);
  });
  return rdkdinoStudio.webglPromise;
}

function setRdkdinoStageStatus(text, stateName) {
  const status = $('rdkdino-stage-status');
  if (!status) return;
  status.hidden = !text;
  status.dataset.state = stateName || 'loading';
  setText('rdkdino-stage-status-text', text || '');
}

function setRdkdinoMotionActive(name) {
  document.querySelectorAll('[data-rdkdino-motion]').forEach((button) => {
    button.classList.toggle('is-active', button.dataset.rdkdinoMotion === name);
  });
}

function renderRdkdinoJoints(joints) {
  const list = $('rdkdino-joint-list');
  if (!list) return;
  list.replaceChildren();
  rdkdinoStudio.jointControls.clear();
  const degrees = (radians) => `${Math.round((radians * 180) / Math.PI)}°`;
  for (const joint of joints) {
    const row = document.createElement('label');
    row.className = 'rdkdino-joint';
    const head = document.createElement('span');
    head.className = 'rdkdino-joint-head';
    const name = document.createElement('code');
    name.textContent = joint.name;
    const value = document.createElement('span');
    value.className = 'rdkdino-joint-value';
    value.textContent = degrees(joint.home);
    head.append(name, value);
    const input = document.createElement('input');
    input.type = 'range';
    input.min = String(joint.min);
    input.max = String(joint.max);
    input.step = '0.005';
    input.value = String(joint.home);
    input.dataset.joint = joint.name;
    input.setAttribute('aria-label', joint.name);
    input.addEventListener('input', () => {
      const radians = Number(input.value);
      value.textContent = degrees(radians);
      rdkdinoStudio.viewer?.setJoint(joint.qposAddress, radians);
      setRdkdinoMotionActive('');
      setText('rdkdino-pose-label', uiText('自定义姿态'));
    });
    row.append(head, input);
    list.append(row);
    rdkdinoStudio.jointControls.set(joint.qposAddress, { input, value, degrees });
  }
}

function syncRdkdinoJointInputs(qpos) {
  for (const [address, control] of rdkdinoStudio.jointControls) {
    const value = Number(qpos?.[address]);
    if (!Number.isFinite(value)) continue;
    control.input.value = String(value);
    control.value.textContent = control.degrees(value);
  }
}

function renderRdkdinoTaskSelect() {
  const select = $('rdkdino-task-select');
  if (!select) return;
  const ids = RDKDINO_TASK_IDS.filter((id) => ACTION_TASKS[id]);
  if (!ids.includes(rdkdinoStudio.taskId)) rdkdinoStudio.taskId = ids[0] || 'rdkdino-walk';
  syncSelect(
    select,
    ids.map((id) => ({ value: id, textContent: ACTION_TASKS[id].label })),
    rdkdinoStudio.taskId,
  );
  const task = ACTION_TASKS[rdkdinoStudio.taskId];
  if (task) setText('rdkdino-task-hint', task.hint);
  const button = $('rdkdino-start-training');
  if (button) {
    button.disabled = rdkdinoStudio.submitting;
    button.textContent = rdkdinoStudio.submitting
      ? uiText('正在提交训练…')
      : uiText('开始训练 →');
  }
}

function teardownRdkdinoViewer() {
  rdkdinoStudio.viewer?.dispose?.();
  rdkdinoStudio.viewer = null;
  rdkdinoStudio.jointControls.clear();
  const list = $('rdkdino-joint-list');
  if (list) list.replaceChildren();
}

function showRdkdinoUnavailable(info, options = {}) {
  const showInstall = options.showInstall !== false;
  setRdkdinoStageStatus(
    options.title || (showInstall ? uiText('展示资产不可用') : uiText('3D 展示加载失败')),
    'unavailable',
  );
  const card = $('rdkdino-unavailable');
  if (card) {
    card.hidden = false;
    const heading = card.querySelector('h3');
    if (heading) {
      heading.textContent =
        options.cardTitle || (showInstall ? uiText('展示资产尚未安装') : uiText('3D 展示加载失败'));
    }
  }
  const hint = $('rdkdino-install-hint');
  if (hint) hint.hidden = !showInstall;
  setText(
    'rdkdino-unavailable-copy',
    [info?.message, info?.nextStep].filter(Boolean).join(' ') || uiText('展示资产暂不可用，请稍后重试。'),
  );
}

async function mountRdkdinoViewer(display) {
  const canvas = $('rdkdino-canvas');
  if (!(canvas instanceof HTMLCanvasElement)) return;
  setRdkdinoStageStatus(uiText('正在加载 3D 渲染引擎…'), 'loading');
  const webgl = await ensureRobotDisplayWebGL();
  if (currentProduct() !== RDKDINO_ROBOT_ID) return;
  const glbUrl = `${BASE_PATH}${display.glb.url}`;
  const viewer = webgl.createViewer({
    canvas,
    kinematics: display.kinematics,
    homeQpos: display.homeQpos || null,
    glbUrl,
    onProgress: ({ ratio, loaded }) => {
      if (Number.isFinite(ratio)) {
        setRdkdinoStageStatus(
          uiText('正在加载模型 {percent}%', { percent: Math.round(ratio * 100) }),
          'loading',
        );
      } else if (loaded) {
        setRdkdinoStageStatus(uiText('正在加载模型…'), 'loading');
      }
    },
    onReady: () => {
      setRdkdinoStageStatus('', 'ready');
      setRdkdinoMotionActive('home');
      setText('rdkdino-pose-label', uiText('HOME 姿态'));
      syncRdkdinoJointInputs(viewer.getQpos());
    },
    onError: (error) => {
      showRdkdinoUnavailable(
        {
          message: uiText('3D 模型加载失败：{message}', {
            message: error?.message || uiText('未知错误'),
          }),
          nextStep: uiText('确认浏览器支持 WebGL，且展示资产完整后重试。'),
        },
        { title: uiText('3D 模型加载失败'), cardTitle: uiText('3D 模型加载失败'), showInstall: false },
      );
    },
    onPose: (qpos) => syncRdkdinoJointInputs(qpos),
  });
  rdkdinoStudio.viewer = viewer;
  renderRdkdinoJoints(viewer.joints);
  viewer.setActive((document.body.dataset.activeView || '') === 'simulate');
  try {
    await viewer.ready;
  } catch {
    // onError already surfaced the failure in the stage panel.
  }
}

async function loadRdkdinoDisplay({ force = false } = {}) {
  if (currentProduct() !== RDKDINO_ROBOT_ID) return;
  if (rdkdinoStudio.viewer && !force) {
    rdkdinoStudio.viewer.setActive((document.body.dataset.activeView || '') === 'simulate');
    rdkdinoStudio.viewer.resize?.();
    return;
  }
  if (rdkdinoStudio.loading) return rdkdinoStudio.loading;
  const task = (async () => {
    if (force) teardownRdkdinoViewer();
    const unavailable = $('rdkdino-unavailable');
    if (unavailable) unavailable.hidden = true;
    setRdkdinoStageStatus(uiText('正在读取展示资产…'), 'loading');
    try {
      const payload = await request(`/v1/duck/robots/${RDKDINO_ROBOT_ID}/display`);
      if (currentProduct() !== RDKDINO_ROBOT_ID) return;
      rdkdinoStudio.manifest = payload;
      if (!payload?.available || !payload.display) {
        showRdkdinoUnavailable(payload?.unavailable);
        return;
      }
      await mountRdkdinoViewer(payload.display);
    } catch (error) {
      if (currentProduct() !== RDKDINO_ROBOT_ID) return;
      showRdkdinoUnavailable(
        {
          message: error instanceof Error ? error.message : uiText('展示资产读取失败'),
          nextStep: uiText('请确认服务在线后重试。'),
        },
        { showInstall: false },
      );
    }
  })();
  rdkdinoStudio.loading = task;
  try {
    await task;
  } finally {
    if (rdkdinoStudio.loading === task) rdkdinoStudio.loading = null;
  }
}

async function submitRdkdinoTraining() {
  if (rdkdinoStudio.submitting) return;
  rdkdinoStudio.submitting = true;
  renderRdkdinoTaskSelect();
  setText('rdkdino-training-status', uiText('正在提交训练任务…'));
  try {
    const payload = await request('/v1/duck/runs', {
      method: 'POST',
      body: JSON.stringify({
        robotId: RDKDINO_ROBOT_ID,
        taskId: rdkdinoStudio.taskId,
        requestedVia: 'workbench',
        idempotencyKey: `robot-pack-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`}`,
      }),
    });
    const run = payload?.run || {};
    setText('rdkdino-training-status', uiText('训练已提交 · {value}', { value: run.id || '' }));
    showToast(uiText('已提交 RDKDino 训练任务'), 'success');
    if (run.id) {
      openRobotPackTraining(run).catch((error) => {
        showToast(
          error instanceof Error
            ? uiText('训练已提交，但进度页没有打开：{message}', { message: error.message })
            : uiText('训练已提交，但进度页没有打开'),
          'error',
        );
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : uiText('训练提交失败');
    setText('rdkdino-training-status', message);
    showToast(message, 'error');
  } finally {
    rdkdinoStudio.submitting = false;
    renderRdkdinoTaskSelect();
  }
}

function syncRdkdinoStudio() {
  const view = $('studio-rdkdino-view');
  const isRdkdino = currentProduct() === RDKDINO_ROBOT_ID;
  if (view) view.hidden = !isRdkdino;
  if (!isRdkdino) {
    rdkdinoStudio.viewer?.setActive(false);
    return;
  }
  renderRdkdinoTaskSelect();
  const active = (document.body.dataset.activeView || '') === 'simulate';
  rdkdinoStudio.viewer?.setActive(active);
  if (active) void loadRdkdinoDisplay();
}

function bindRdkdinoStudioEvents() {
  document.querySelectorAll('[data-rdkdino-view]').forEach((button) => {
    button.addEventListener('click', () => {
      const preset = button.dataset.rdkdinoView;
      if (!rdkdinoStudio.viewer || !preset) return;
      if (preset === 'reset') rdkdinoStudio.viewer.resetCamera();
      else rdkdinoStudio.viewer.setView(preset);
      document.querySelectorAll('[data-rdkdino-view]').forEach((item) => {
        item.classList.toggle('is-active', item === button);
      });
    });
  });
  document.querySelectorAll('[data-rdkdino-motion]').forEach((button) => {
    button.addEventListener('click', () => {
      const motion = button.dataset.rdkdinoMotion || 'home';
      setRdkdinoMotionActive(motion);
      if (motion === 'home') {
        rdkdinoStudio.viewer?.setMotion('home');
        setText('rdkdino-pose-label', uiText('HOME 姿态'));
        return;
      }
      rdkdinoStudio.viewer?.setMotion(motion);
      setText('rdkdino-pose-label', button.textContent?.trim() || uiText('示范动作'));
    });
  });
  $('rdkdino-reset-joints')?.addEventListener('click', () => {
    rdkdinoStudio.viewer?.setMotion('home');
    setRdkdinoMotionActive('home');
    setText('rdkdino-pose-label', uiText('HOME 姿态'));
  });
  $('rdkdino-task-select')?.addEventListener('change', (event) => {
    if (RDKDINO_TASK_IDS.includes(event.target.value)) rdkdinoStudio.taskId = event.target.value;
    renderRdkdinoTaskSelect();
  });
  $('rdkdino-start-training')?.addEventListener('click', () => void submitRdkdinoTraining());
  $('rdkdino-retry')?.addEventListener('click', () => void loadRdkdinoDisplay({ force: true }));
}

  // The workbench renders product and view state into the DOM; follow it instead
  // of asking app.js to call back into this module on every render.
  let observer = null;
  let bound = false;
  function followWorkbench() {
    if (!bound) {
      bound = true;
      bindRdkdinoStudioEvents();
    }
    syncRdkdinoStudio();
    if (observer || typeof MutationObserver !== 'function' || !document.body) return;
    observer = new MutationObserver(() => syncRdkdinoStudio());
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-product', 'data-active-view'],
    });
    document.querySelectorAll('[data-view-section]').forEach((section) => {
      observer.observe(section, { attributes: true, attributeFilter: ['hidden'] });
    });
  }
  if (document.readyState === 'complete') followWorkbench();
  else document.addEventListener('DOMContentLoaded', followWorkbench, { once: true });
})();
