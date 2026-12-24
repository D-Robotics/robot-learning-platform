/**
 * Robot-agnostic 3D viewer page.
 *
 * Shows the offline render of one robot pack's MuJoCo model: a recorded
 * trajectory replay when the pack ships one, otherwise the model's default
 * pose, labelled as such. The page never builds a file path and never loads a
 * model itself. It sends a robot id (plus an optional trajectory id) and may
 * only display same-origin media whose URL the API returned for that exact
 * robot, under the API prefix this page was served from.
 */
import { t } from './i18n/robot-viewer.i18n.mjs';
const ROBOT_ID = /^[a-z][a-z0-9-]{1,63}$/;
const TRAJECTORY_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SHA256 = /^[a-f0-9]{64}$/;

const FORM_LABELS = {
  wheeled: t('轮式'),
  legged: t('腿式'),
  arm: t('机械臂'),
  humanoid: t('人形'),
  other: t('其他'),
};
const VERIFICATION_LABELS = {
  template: t('模板级'),
  'contract-verified': t('契约验证级'),
  'hardware-verified': t('真机验证级'),
};
const VIEWER_LABELS = {
  'mujoco-mjcf': 'MuJoCo MJCF',
  'upstream-wasm': t('上游 WASM 查看器'),
  'webgl-display': t('浏览器 3D 展示'),
  custom: t('自定义查看器'),
  none: t('未声明'),
};
const MODEL_SOURCE_LABELS = {
  pack: t('随包分发'),
  repo: t('包根目录内'),
  external: t('部署主机绝对路径'),
};
const PROVENANCE_LABELS = {
  template: t('模板数据（未经仿真或实机核对）'),
  synthetic: t('仿真合成数据'),
  real: t('真实数据'),
};
const DEFAULT_NOTICE = t('画面由机型包声明的 MuJoCo 模型离线渲染，不是实机录像。');

function labelled(labels, value) {
  return Object.prototype.hasOwnProperty.call(labels, value) ? labels[value] : t('待核对');
}

/** The robot and trajectory this page was asked to show; null when the link is unusable. */
export function pageRequest(location) {
  const params = new URL(location.href).searchParams;
  const robotId = params.get('robot');
  const trajectoryId = params.get('trajectory');
  if (!ROBOT_ID.test(robotId ?? '')) return null;
  if (trajectoryId !== null && !TRAJECTORY_ID.test(trajectoryId)) return null;
  return { robotId, trajectoryId };
}

/** Same-origin link to this page for one robot (and trajectory). */
export function viewerLink(location, robotId, trajectoryId = null) {
  const url = new URL('./robot-viewer.html', location.href);
  url.searchParams.set('robot', robotId);
  if (trajectoryId) url.searchParams.set('trajectory', trajectoryId);
  return url.pathname + url.search;
}

export function formatSeconds(value) {
  if (!Number.isFinite(value) || value <= 0) return '';
  return t('{value} 秒', { value: value < 10 ? value.toFixed(2) : value.toFixed(1) });
}

export function formatBytes(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return '';
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 1000)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

export function poseLabel(pose) {
  if (!pose || typeof pose !== 'object') return t('待核对');
  if (pose.source === 'keyframe' && pose.name) return t('模型关键帧「{name}」', { name: pose.name });
  if (pose.source === 'keyframe') return t('模型首个关键帧');
  if (pose.source === 'model-default') return t('模型默认姿态（qpos0）');
  if (pose.source === 'trajectory') return t('记录的轨迹');
  return t('待核对');
}

export function cameraLabel(camera) {
  if (!camera || typeof camera !== 'object') return t('待核对');
  if (camera.kind === 'model') return camera.name ? t('模型相机「{name}」', { name: camera.name }) : t('模型相机');
  return camera.trackedBody ? t('自由视角（跟随 {trackedBody}）', { trackedBody: camera.trackedBody }) : t('自由视角');
}

/** Key figures shown under the picture; each one is read from the receipt, never assumed. */
export function viewerFacts(render, trajectory) {
  const facts = [
    [t('分辨率'), `${render.width}×${render.height}`],
    [t('画面帧数'), String(render.frameCount)],
  ];
  if (trajectory && trajectory.stride > 1) {
    facts.push([t('源轨迹帧数'), t('{frames} 帧（每 {stride} 帧取 1 帧）', { frames: trajectory.frames, stride: trajectory.stride })]);
  }
  if (Number.isFinite(render.fps) && render.fps > 0) {
    facts.push([t('帧率'), t('{fps} 帧/秒', { fps: Number(render.fps.toFixed(1)) })]);
  }
  if (Number.isFinite(render.durationSeconds) && render.durationSeconds > 0) {
    facts.push([t('时长'), formatSeconds(render.durationSeconds)]);
  }
  facts.push([t('姿态来源'), poseLabel(render.pose)]);
  facts.push([t('相机'), cameraLabel(render.camera)]);
  facts.push([
    t('渲染耗时'),
    render.cached
      ? t('{value} 秒（复用已有渲染）', { value: (render.wallTimeMs / 1000).toFixed(1) })
      : t('{value} 秒', { value: (render.wallTimeMs / 1000).toFixed(1) }),
  ]);
  return facts;
}

/** Accepts only `/api-prefix/robots/<this robot>/view/<kind>?sha256=<digest>`. */
function mediaPath(raw, apiBase, robotId, kind) {
  if (typeof raw !== 'string' || raw.length > 512 || !raw.startsWith('/')) return null;
  const prefix = `${apiBase.pathname}robots/${robotId}/view/${kind}?sha256=`;
  if (!raw.startsWith(prefix)) return null;
  return SHA256.test(raw.slice(prefix.length)) ? raw : null;
}

function artifact(raw, apiBase, robotId, kind) {
  if (!raw || typeof raw !== 'object') return null;
  const src = mediaPath(raw.url, apiBase, robotId, kind);
  if (!src) return null;
  const digest = src.slice(src.indexOf('?sha256=') + '?sha256='.length);
  if (raw.sha256 !== digest) return null;
  if (!Number.isSafeInteger(raw.sizeBytes) || raw.sizeBytes <= 0) return null;
  return { src, sha256: raw.sha256, sizeBytes: raw.sizeBytes };
}

function trajectoryIdOf(trajectory) {
  return trajectory && typeof trajectory === 'object' && TRAJECTORY_ID.test(trajectory.id ?? '')
    ? trajectory.id
    : null;
}

/**
 * Validates the API view against what this page may show. Throws when the
 * payload names another robot, breaks a promise the picture relies on (a
 * replay without a video) or hands out a media URL outside this robot's view.
 */
export function viewerViewModel(payload, { robotId, apiBase }) {
  const base = apiBase instanceof URL ? apiBase : new URL(String(apiBase));
  const mismatch = (message) => Object.assign(Error(message), { status: 0 });
  if (!payload || payload.ok !== true || !payload.robot || payload.robot.id !== robotId) {
    throw mismatch(t('机型信息与链接不一致；已停止显示，不自动切换机型。'));
  }
  const robot = {
    id: robotId,
    displayName:
      typeof payload.robot.displayName === 'string' && payload.robot.displayName.trim()
        ? payload.robot.displayName
        : robotId,
    formLabel: labelled(FORM_LABELS, payload.robot.form),
    verificationLabel: labelled(VERIFICATION_LABELS, payload.robot.verificationLevel),
    provenanceLabel: labelled(PROVENANCE_LABELS, payload.robot.provenanceKind),
    viewerLabel: labelled(VIEWER_LABELS, payload.robot.declaredViewer),
    viewerId:
      typeof payload.robot.declaredViewerId === 'string' ? payload.robot.declaredViewerId : '',
  };
  const measured =
    payload.model &&
    typeof payload.model === 'object' &&
    payload.model.measured &&
    typeof payload.model.measured === 'object'
      ? payload.model.measured
      : null;
  const model =
    payload.model && typeof payload.model === 'object' && typeof payload.model.sha256 === 'string'
      ? { sourceLabel: labelled(MODEL_SOURCE_LABELS, payload.model.source), measured }
      : null;
  const trajectories = (Array.isArray(payload.trajectories) ? payload.trajectories : [])
    .map((entry) => (entry && TRAJECTORY_ID.test(entry.id ?? '') ? { id: entry.id } : null))
    .filter(Boolean);
  const notices = (Array.isArray(payload.notices) ? payload.notices : [])
    .filter((text) => typeof text === 'string' && text.trim())
    .slice(0, 12);

  if (!payload.render) {
    const source =
      payload.unavailable && typeof payload.unavailable === 'object' ? payload.unavailable : {};
    const unavailable = {
      code: typeof source.code === 'string' ? source.code : 'ROBOT_VIEWER_RENDER_FAILED',
      message:
        typeof source.message === 'string' && source.message.trim()
          ? source.message
          : t('暂时没有可显示的画面。'),
      nextStep:
        typeof source.nextStep === 'string' && source.nextStep.trim()
          ? source.nextStep
          : t('点「重新读取」重试。'),
      retryable: source.retryable === true,
    };
    return {
      robot,
      model,
      trajectory: null,
      trajectories,
      render: null,
      unavailable,
      notices: notices.length ? notices : [unavailable.message],
      raw: payload,
    };
  }

  const render = payload.render;
  const trajectoryId = trajectoryIdOf(payload.trajectory);
  if ((render.state === 'trajectory') !== Boolean(trajectoryId)) {
    throw mismatch(t('画面与轨迹信息不一致；已停止显示。'));
  }
  const still = artifact(render.still, base, robotId, 'still');
  if (!still) throw mismatch(t('画面地址与本页不一致；已停止显示。'));
  const video = render.video ? artifact(render.video, base, robotId, 'video') : null;
  if (render.state === 'trajectory' && !video) {
    throw mismatch(t('回放缺少视频；已停止显示，不以静帧冒充回放。'));
  }
  if (render.video && !video) throw mismatch(t('视频地址与本页不一致；已停止显示。'));
  const facts = viewerFacts(render, payload.trajectory);
  return {
    robot,
    model,
    trajectory: trajectoryId ? payload.trajectory : null,
    trajectories,
    render: {
      state: render.state,
      label: render.state === 'trajectory' ? t('轨迹回放') : t('默认姿态'),
      still,
      video,
      facts,
    },
    unavailable: null,
    notices: notices.length ? notices : [DEFAULT_NOTICE],
    raw: payload,
  };
}

export async function startRobotViewerPage({
  document: doc,
  location,
  fetchImpl = (input, init) => globalThis.fetch(input, init),
} = {}) {
  const $ = (id) => doc.getElementById(id);
  const request = pageRequest(location);
  const apiBase = new URL('./api/v1/duck/', location.href);
  const STEP_IDS = ['viewer-step-pack', 'viewer-step-model', 'viewer-step-replay'];
  let generation = 0;
  let controller = null;
  let mediaLoaded = false;

  const setText = (id, text) => {
    const node = $(id);
    if (node) node.textContent = text;
  };
  const show = (id, visible) => {
    const node = $(id);
    if (node) node.hidden = !visible;
  };
  const setStep = (step) => {
    STEP_IDS.forEach((id, index) => {
      const node = $(id);
      if (!node) return;
      if (index + 1 === step) node.setAttribute('aria-current', 'step');
      else node.removeAttribute('aria-current');
    });
  };
  const setStatus = (status, next) => {
    setText('viewer-status', status);
    setText('viewer-next', next);
  };
  const clearMedia = () => {
    const video = $('viewer-video');
    const image = $('viewer-still');
    if (video) {
      video.removeAttribute('src');
      video.removeAttribute('poster');
      if (mediaLoaded && typeof video.load === 'function') video.load();
    }
    if (image) {
      image.removeAttribute('src');
      image.setAttribute('alt', '');
    }
    mediaLoaded = false;
    show('viewer-video', false);
    show('viewer-still', false);
  };
  const loginHref = () => {
    const login = new URL('./login', location.href);
    if (!request) return login.href;
    const back = new URL('./robot-viewer.html', location.href);
    back.searchParams.set('robot', request.robotId);
    if (request.trajectoryId) back.searchParams.set('trajectory', request.trajectoryId);
    login.searchParams.set('returnTo', back.pathname + back.search);
    return login.href;
  };
  const fail = (error) => {
    clearMedia();
    show('viewer-data', false);
    setText('viewer-error', error.message);
    show('viewer-error', true);
    const recovery = !request
      ? { status: t('链接无效'), next: t('从机型目录重新打开本页。') }
      : ({
          401: { status: t('需要登录'), next: t('用原账号登录，登录后自动返回本页。') },
          403: { status: t('无法查看此机型'), next: t('确认当前账号有权查看机型，或联系管理员。') },
          404: { status: t('找不到机型或轨迹'), next: t('从机型目录重新打开，或改用该机型已有的轨迹。') },
        }[error.status] ?? {
          status: t('结果暂不可读'),
          next: t('点「重新读取」重试；仍失败时查看服务端日志。'),
        });
    setStatus(recovery.status, recovery.next);
    if ($('viewer-login')) $('viewer-login').href = loginHref();
    show('viewer-login', error.status === 401);
    show('viewer-refresh', Boolean(request) && error.status !== 403);
    setStep(1);
    setText('viewer-diagnostics', t('当前未取得可显示的画面。'));
  };
  const renderFacts = (facts) => {
    const list = $('viewer-facts');
    if (!list) return;
    list.replaceChildren(
      ...facts.map(([term, value]) => {
        const item = doc.createElement('div');
        const termNode = doc.createElement('dt');
        const valueNode = doc.createElement('dd');
        termNode.textContent = term;
        valueNode.textContent = value;
        item.append(termNode, valueNode);
        return item;
      }),
    );
  };
  const renderTrajectories = (view) => {
    const list = $('viewer-trajectory-list');
    if (!list) return;
    list.replaceChildren(
      ...view.trajectories.map((entry) => {
        const item = doc.createElement('li');
        const link = doc.createElement('a');
        const current = entry.id === view.trajectory?.id;
        link.href = viewerLink(location, view.robot.id, entry.id);
        link.textContent = current ? t('{id}（当前）', { id: entry.id }) : entry.id;
        if (current) link.setAttribute('aria-current', 'true');
        item.append(link);
        return item;
      }),
    );
    show('viewer-trajectories', view.trajectories.length > 1);
  };
  const apply = (view) => {
    clearMedia();
    show('viewer-error', false);
    show('viewer-login', false);
    show('viewer-data', true);
    setText('viewer-title', view.robot.displayName);
    doc.title = t('{displayName} · 机型 3D 查看 · RDK Robot Learning', { displayName: view.robot.displayName });
    setText('viewer-form', view.robot.formLabel);
    setText('viewer-verification', view.robot.verificationLabel);
    setText('viewer-provenance', view.robot.provenanceLabel);
    setText(
      'viewer-model-source',
      view.model
        ? `${view.model.sourceLabel} · ${view.model.measured ? t('{nq} 个位置量', { nq: view.model.measured.nq }) : t('未编译')}`
        : t('未声明可加载的模型'),
    );
    setText(
      'viewer-declared-viewer',
      view.robot.viewerId
        ? `${view.robot.viewerLabel}（${view.robot.viewerId}）`
        : view.robot.viewerLabel,
    );
    const notices = $('viewer-notices');
    if (notices) {
      // An unavailable picture already states its reason in the empty state; do not say it twice.
      const shown = view.render
        ? view.notices
        : view.notices.filter((text) => text !== view.unavailable.message);
      notices.replaceChildren(
        ...shown.map((text) => {
          const item = doc.createElement('li');
          item.textContent = text;
          return item;
        }),
      );
    }
    renderTrajectories(view);
    if (!view.render) {
      setText('viewer-stage-status', t('暂无画面'));
      setText('viewer-empty', view.unavailable.message);
      show('viewer-empty', true);
      show('viewer-retry', view.unavailable.retryable);
      show('viewer-facts', false);
      setStep(2);
      setStatus(t('机型包已核对，画面暂不可用'), view.unavailable.nextStep);
    } else {
      show('viewer-empty', false);
      show('viewer-retry', false);
      show('viewer-facts', true);
      renderFacts(view.render.facts);
      const subject =
        view.render.state === 'trajectory'
          ? t('{displayName} 仿真轨迹回放（离线渲染，不是实机录像）', { displayName: view.robot.displayName })
          : t('{displayName} 仿真默认姿态（离线渲染，不是实机录像）', { displayName: view.robot.displayName });
      if (view.render.video) {
        const video = $('viewer-video');
        if (video) {
          video.src = view.render.video.src;
          video.poster = view.render.still.src;
          video.setAttribute('aria-label', subject);
        }
        mediaLoaded = true;
        show('viewer-video', true);
        setText('viewer-stage-status', `${view.render.label} · ${view.render.facts[0][1]}`);
        setStatus(t('已显示轨迹回放'), t('使用播放器控制条回放。画面为离线渲染，不是实机录像。'));
      } else {
        const image = $('viewer-still');
        if (image) {
          image.src = view.render.still.src;
          image.alt = subject;
        }
        show('viewer-still', true);
        setText('viewer-stage-status', view.render.label);
        setStatus(
          t('已显示默认姿态'),
          t('这是模型默认姿态，不是回放；要查看运动，需要为该机型提供轨迹。'),
        );
      }
      setStep(3);
    }
    setText('viewer-diagnostics', JSON.stringify(view.raw, null, 2));
  };

  const load = async () => {
    if (!request) {
      fail(Object.assign(Error(t('链接缺少有效的机型标识。')), { status: 0 }));
      return;
    }
    const current = ++generation;
    if (controller) controller.abort();
    controller = new AbortController();
    setStep(1);
    setStatus(t('正在读取机型包…'), t('正在核对该机型的仿真模型与轨迹。'));
    show('viewer-error', false);
    show('viewer-login', false);
    const query = request.trajectoryId
      ? `?trajectory=${encodeURIComponent(request.trajectoryId)}`
      : '';
    let response;
    try {
      response = await fetchImpl(
        new URL(`robots/${encodeURIComponent(request.robotId)}/view${query}`, apiBase),
        {
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
          redirect: 'error',
          signal: controller.signal,
        },
      );
    } catch {
      if (current === generation) {
        fail(Object.assign(Error(t('暂时无法连接学习平台。')), { status: 0 }));
      }
      return;
    }
    if (current !== generation) return;
    const payload = await response.json().catch(() => null);
    if (current !== generation) return;
    if (!response.ok) {
      const serverMessage =
        payload && typeof payload.message === 'string' && payload.message.trim()
          ? payload.message
          : '';
      const message =
        serverMessage ||
        {
          401: t('登录已失效，请用原账号重新登录。'),
          403: t('当前账号没有权限查看此机型。'),
          404: t('机型或轨迹不存在，或机型包未通过校验。'),
        }[response.status] ||
        t('暂时无法读取此机型。');
      fail(Object.assign(Error(message), { status: response.status }));
      return;
    }
    try {
      apply(viewerViewModel(payload, { robotId: request.robotId, apiBase }));
    } catch (error) {
      fail(error);
    }
  };

  const onRefresh = () => {
    void load();
  };
  $('viewer-refresh')?.addEventListener('click', onRefresh);
  $('viewer-retry')?.addEventListener('click', onRefresh);
  void load();
  return {
    load,
    dispose: () => {
      generation += 1;
      controller?.abort();
      $('viewer-refresh')?.removeEventListener('click', onRefresh);
      $('viewer-retry')?.removeEventListener('click', onRefresh);
    },
  };
}

const start = () => {
  void startRobotViewerPage({ document, location: window.location });
};
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
}
