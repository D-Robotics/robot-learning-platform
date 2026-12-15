/**
 * Pure telemetry/presentation logic shared by the Sim2Real web UI.
 *
 * This file is a classic script (no import/export) so index.html can load it
 * BEFORE app.js, which boots synchronously at the top level. It also defines
 * itself on globalThis so vitest can execute it as a module side effect and
 * assert behavior directly (services/sim2real-web/telemetry-core.test.ts).
 *
 * Everything here must stay DOM-free and dependency-free: app.js keeps thin
 * delegation wrappers with the same names, so call sites never change.
 */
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
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.SimTelemetryCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : window, function () {
  'use strict';

  function finiteNumber(value) {
    const number = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function booleanValue(value) {
    if (value === true || value === false) return value;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string') return ['1', 'true', 'yes', 'y'].includes(value.toLowerCase());
    return false;
  }

  function formatTelemetrySeconds(value) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric.toFixed(2) + 's' : '—';
  }

  function formatTelemetryRate(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return '—';
    const rounded = Math.round(numeric * 10) / 10;
    return rounded + 'Hz';
  }

  // Retraining advice verdicts are a closed server contract. Map a raw verdict
  // to its presentation surface, and degrade an unknown/missing/non-string
  // value to the neutral "insufficient-evidence" verdict instead of inventing a
  // success state. `recognized` lets the UI state the degradation explicitly.
  // Labels are read through getters: this script loads before the i18n runtime.
  const RETRAINING_VERDICTS = Object.freeze({
    'retrain-recommended': {
      get label() {
        return uiText('建议重训');
      },
      className: 'is-retrain-recommended',
    },
    healthy: {
      get label() {
        return uiText('板端行为健康');
      },
      className: 'is-healthy',
    },
    'insufficient-evidence': {
      get label() {
        return uiText('证据不足（待补）');
      },
      className: 'is-insufficient-evidence',
    },
  });

  function retrainingVerdict(verdict) {
    const raw = typeof verdict === 'string' ? verdict : '';
    if (Object.prototype.hasOwnProperty.call(RETRAINING_VERDICTS, raw)) {
      return { key: raw, recognized: true, ...RETRAINING_VERDICTS[raw] };
    }
    return {
      key: 'insufficient-evidence',
      recognized: false,
      ...RETRAINING_VERDICTS['insufficient-evidence'],
    };
  }

  // A re-training signal may legitimately be incomparable (no reference
  // trajectory, no telemetry window). Report null so the UI can say
  // "不可比/无数据" instead of fabricating 0.000. Numeric strings stay
  // incomparable on purpose: the server contract sends a number or null.
  function formatRetrainingMeasure(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(3) : null;
  }

  // Pre-filled training request for the operator-confirmed retrain action.
  // Pure and deterministic: the caller resolves the model id and supplies the
  // idempotency key, so the body shape is unit testable without a DOM, crypto,
  // or network. The panel POSTs this only after an explicit click plus
  // confirmation — the analysis itself never submits a run.
  function retrainingRequest(input) {
    const record = input?.record || {};
    const suggested = input?.advice?.suggestedTraining;
    const taskId = suggested?.taskId ?? record.taskId;
    return {
      modelId: input?.modelId,
      backend: 'local',
      ...(taskId ? { taskId } : {}),
      idempotencyKey: input?.idempotencyKey,
      training: suggested?.training ?? { profile: 'standard' },
    };
  }

  // Keep browser import capacity aligned with SIM2REAL_CONTRACT_LIMITS on the
  // server. RDK Duck manifests may legitimately declare vectors larger than
  // MicroDuck's 61/14 contract; truncating them here would make valid telemetry
  // impossible to publish.
  const MAX_TELEMETRY_VECTOR_VALUES = 4096;
  const TELEMETRY_CMD_VEL_LIMITS = Object.freeze({ linear: 0.3, angular: 1 });
  const TELEMETRY_ACTION_SCALE_LIMITS = Object.freeze({ linear: 0.3, angular: 1 });
  const TELEMETRY_CONTROL_HZ_LIMITS = Object.freeze({ min: 1, max: 50 });
  const TELEMETRY_CONTROL_PERIOD_LIMITS = Object.freeze({ min: 0.02, max: 1 });
  // Match the server camera geometry/byte bounds. Imported frames remain local
  // previews: retaining pixels never grants the board-agent attestation needed
  // by the telemetry ingest endpoint.
  const TELEMETRY_FRAME_MAX_WIDTH = 1920;
  const TELEMETRY_FRAME_MAX_HEIGHT = 1080;
  const TELEMETRY_FRAME_MAX_BYTES = 4 * 1080 * 1920;
  const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  function boundedTelemetryNumber(value, minimum, maximum, integer) {
    // Imported metadata is normalized to numbers before upload. Reject
    // booleans/empty strings so a malformed unit cannot become zero through
    // Number(false) or Number('').
    if (typeof value === 'boolean' || value == null || value === '') return null;
    const number = finiteNumber(value);
    if (
      number === null ||
      (integer && !Number.isSafeInteger(number)) ||
      number < minimum ||
      number > maximum
    ) {
      return null;
    }
    return number;
  }

  function normalizeTelemetryTwist(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const linear = boundedTelemetryNumber(
      value.linear,
      -TELEMETRY_CMD_VEL_LIMITS.linear,
      TELEMETRY_CMD_VEL_LIMITS.linear,
      false,
    );
    const angular = boundedTelemetryNumber(
      value.angular,
      -TELEMETRY_CMD_VEL_LIMITS.angular,
      TELEMETRY_CMD_VEL_LIMITS.angular,
      false,
    );
    return linear === null || angular === null ? null : { linear, angular };
  }

  function normalizeTelemetryActionScale(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const linear = boundedTelemetryNumber(
      value.linear,
      Number.EPSILON,
      TELEMETRY_ACTION_SCALE_LIMITS.linear,
      false,
    );
    const angular = boundedTelemetryNumber(
      value.angular,
      Number.EPSILON,
      TELEMETRY_ACTION_SCALE_LIMITS.angular,
      false,
    );
    if (linear === null || angular === null) return null;
    if (value.units != null && value.units !== 'm/s,rad/s') return null;
    return {
      linear,
      angular,
      ...(value.units != null ? { units: 'm/s,rad/s' } : {}),
    };
  }

  function normalizeTelemetryCameraFrame(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const { encoding, width, height, channels, data } = value;
    if (!['rgb8', 'bgr8', 'mono8'].includes(encoding)) return null;
    if (!Number.isSafeInteger(width) || width < 1 || width > TELEMETRY_FRAME_MAX_WIDTH) return null;
    if (!Number.isSafeInteger(height) || height < 1 || height > TELEMETRY_FRAME_MAX_HEIGHT) return null;
    if (channels !== (encoding === 'mono8' ? 1 : 3)) return null;
    const expectedBytes = width * height * channels;
    if (expectedBytes > TELEMETRY_FRAME_MAX_BYTES || typeof data !== 'string') return null;
    // Bound before scanning and verify decoded size without allocating another
    // full-sized pixel array. Browser rendering decodes only the selected frame.
    if (!data.length || data.length > Math.ceil(expectedBytes / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
    const paddingAt = data.indexOf('=');
    const encodedLength = paddingAt < 0 ? data.length : paddingAt;
    const padding = data.length - encodedLength;
    const remainder = encodedLength % 4;
    if (remainder === 1 || (padding && (data.length % 4 !== 0 || padding !== (4 - remainder) % 4))) return null;
    if (Math.floor(encodedLength * 6 / 8) !== expectedBytes) return null;
    // Reject non-zero unused bits as well as illegal padding; atob() otherwise
    // accepts multiple different strings for the same bytes.
    const tail = BASE64_ALPHABET.indexOf(data[encodedLength - 1]);
    if ((remainder === 2 && (tail & 15) !== 0) || (remainder === 3 && (tail & 3) !== 0)) return null;
    return { encoding, width, height, channels, data };
  }

  function normalizeTelemetryEvent(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (!['session-started', 'session-stopped'].includes(value.kind)) return null;
    const event = { kind: value.kind };
    for (const [key, limit, pattern] of [
      ['sessionId', 64, /^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$/],
      ['stopReason', 120, null],
      ['adapterId', 80, null],
      ['startedAt', 32, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/],
      ['stoppedAt', 32, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/],
      ['lastInferenceAt', 32, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/],
    ]) {
      if (value[key] == null) continue;
      if (typeof value[key] !== 'string') return null;
      const text = value[key].trim();
      if (text.length > limit || (pattern && !pattern.test(text))) return null;
      if (text) event[key] = text;
    }
    for (const [key, min, max, integer] of [
      ['inferenceCount', 0, 2000000000, true], ['published', 0, 2000000000, true],
      ['durationSec', 0, 86400, false], ['inferMs', 0, 10000, false],
      ['controlHz', 1, 50, true], ['goalX', -1000, 1000, false], ['goalY', -1000, 1000, false],
    ]) {
      if (value[key] == null) continue;
      const number = boundedTelemetryNumber(value[key], min, max, integer);
      if (number === null) return null;
      event[key] = number;
    }
    if (value.mock != null) {
      if (typeof value.mock !== 'boolean') return null;
      event.mock = value.mock;
    }
    if (value.model != null) {
      if (!value.model || typeof value.model !== 'object' || Array.isArray(value.model)) return null;
      const model = {};
      for (const key of ['sha256', 'provider']) {
        if (value.model[key] == null) continue;
        if (typeof value.model[key] !== 'string' || value.model[key].length > 64) return null;
        if (key === 'sha256' && !/^[a-fA-F0-9]{64}$/.test(value.model[key])) return null;
        model[key] = value.model[key];
      }
      for (const [key, min, max] of [['inputDim', 1, 4096], ['outputDim', 1, 4096], ['bytes', 0, 2000000000]]) {
        if (value.model[key] == null) continue;
        const number = boundedTelemetryNumber(value.model[key], min, max, true);
        if (number === null) return null;
        model[key] = number;
      }
      if (Object.keys(model).length) event.model = model;
    }
    return event.sessionId ? event : null;
  }

  function normalizeTelemetrySample(value) {
    if (!value || typeof value !== 'object') return null;
    const raw = value;
    const timestamp = finiteNumber(raw.t ?? raw.time ?? raw.timestamp);
    if (timestamp === null) return null;
    if (raw.event != null) {
      const event = normalizeTelemetryEvent(raw.event);
      // Lifecycle markers carry no camera/control values in the shared
      // contract. Keep the marker for the inspector without inventing a frame.
      return event ? { t: timestamp, event } : null;
    }
    return {
      t: timestamp,
      ...(raw.pairing === 'policy-inference-v1' ? { pairing: raw.pairing } : {}),
      ...(Array.isArray(raw.observation)
        ? { observation: raw.observation.slice(0, MAX_TELEMETRY_VECTOR_VALUES) }
        : {}),
      ...(Array.isArray(raw.action)
        ? { action: raw.action.slice(0, MAX_TELEMETRY_VECTOR_VALUES) }
        : {}),
      ...(finiteNumber(raw.reward) !== null ? { reward: finiteNumber(raw.reward) } : {}),
      ...(raw.done != null ? { done: booleanValue(raw.done) } : {}),
      ...(raw.fall != null ? { fall: booleanValue(raw.fall) } : {}),
      ...(() => {
        const cameraFrame = normalizeTelemetryCameraFrame(raw.cameraFrame);
        return cameraFrame ? { cameraFrame } : {};
      })(),
      ...(() => {
        const cmdVel = normalizeTelemetryTwist(raw.cmd_vel ?? raw.cmdVel);
        return cmdVel ? { cmd_vel: cmdVel } : {};
      })(),
      ...(() => {
        if (typeof raw.actionOutput !== 'string') return {};
        const actionOutput = raw.actionOutput.trim().toLowerCase();
        return actionOutput === 'physical-twist' || actionOutput === 'normalized-twist'
          ? { actionOutput }
          : {};
      })(),
      ...(() => {
        const actionScale = normalizeTelemetryActionScale(raw.actionScale);
        return actionScale ? { actionScale } : {};
      })(),
      ...(() => {
        const controlHz = boundedTelemetryNumber(
          raw.controlHz,
          TELEMETRY_CONTROL_HZ_LIMITS.min,
          TELEMETRY_CONTROL_HZ_LIMITS.max,
          true,
        );
        return controlHz === null ? {} : { controlHz };
      })(),
      ...(() => {
        const controlPeriodSeconds = boundedTelemetryNumber(
          raw.controlPeriodSeconds,
          TELEMETRY_CONTROL_PERIOD_LIMITS.min,
          TELEMETRY_CONTROL_PERIOD_LIMITS.max,
          false,
        );
        return controlPeriodSeconds === null ? {} : { controlPeriodSeconds };
      })(),
    };
  }

  // Keep the browser parser bounded before it calls split()/JSON.parse(). A
  // malformed single line can otherwise allocate several copies of a very
  // large string even when it contains no valid samples. This is a local
  // review limit; the server's per-run ingest quota remains the source of
  // truth for persisted evidence.
  const MAX_TELEMETRY_IMPORT_BYTES = 32 * 1024 * 1024;
  const MAX_TELEMETRY_IMPORT_SAMPLES = 100_000;

  // Count UTF-8 bytes without allocating a second encoded copy of the input.
  // TextEncoder().encode(text) is tempting here, but it doubles peak memory
  // precisely on the hostile input this guard is meant to reject. Lone
  // surrogates follow the browser's UTF-8 replacement semantics (3 bytes),
  // while a valid pair occupies 4 bytes.
  function exceedsUtf8ByteLimit(value, maxBytes) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) return true;
    const text = typeof value === 'string' ? value : String(value ?? '');
    let bytes = 0;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      if (code <= 0x7f) bytes += 1;
      else if (code <= 0x7ff) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          index += 1;
        } else {
          bytes += 3;
        }
      } else {
        bytes += 3;
      }
      if (bytes > maxBytes) return true;
    }
    return false;
  }

  function parseTelemetryText(text) {
    const sourceText = String(text || '');
    if (exceedsUtf8ByteLimit(sourceText, MAX_TELEMETRY_IMPORT_BYTES)) {
      throw new Error(uiText('遥测文件超过 {maxTelemetryImportBytes} 字节上限，请先分段导入', { maxTelemetryImportBytes: MAX_TELEMETRY_IMPORT_BYTES }));
    }
    const lines = sourceText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (!lines.length) throw new Error(uiText('遥测文件为空'));
    const values = [];
    let skipped = 0;
    let header = null;
    const appendValues = (items) => {
      if (values.length + items.length > MAX_TELEMETRY_IMPORT_SAMPLES) {
        throw new Error(uiText('遥测文件超过 {maxTelemetryImportSamples} 帧上限，请先分段导入', { maxTelemetryImportSamples: MAX_TELEMETRY_IMPORT_SAMPLES }));
      }
      values.push(...items);
    };
    for (const line of lines) {
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        skipped += 1;
        continue;
      }
      if (Array.isArray(parsed)) {
        appendValues(parsed);
        continue;
      }
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.samples)) {
        appendValues(parsed.samples);
        header = parsed;
        continue;
      }
      if (parsed?.type === 'header') {
        header = parsed;
        continue;
      }
      appendValues([parsed]);
    }
    const samples = values.map(normalizeTelemetrySample).filter(Boolean);
    if (!samples.length) throw new Error(uiText('没有找到带 t/time 时间戳的有效遥测样本'));
    const controlSamples = samples.filter((sample) => !sample.event);
    const timelineSamples = controlSamples.length ? controlSamples : samples;
    const firstTimestamp = timelineSamples[0].t;
    const lastTimestamp = timelineSamples[timelineSamples.length - 1].t;
    const durationSeconds = Math.max(0, lastTimestamp - firstTimestamp);
    const rewardValues = controlSamples.map((sample) => sample.reward).filter((value) => value != null);
    return {
      fileName: '',
      source: header?.source || 'import',
      contractId: header?.contractId || '',
      samples,
      skipped,
      summary: {
        sampleCount: controlSamples.length,
        eventCount: samples.length - controlSamples.length,
        durationSeconds,
        sampleRateHz:
          durationSeconds > 0 && controlSamples.length > 1 ? Math.round(((controlSamples.length - 1) / durationSeconds) * 10) / 10 : null,
        firstTimestamp,
        lastTimestamp,
        rewardMean: rewardValues.length
          ? Math.round(
              (rewardValues.reduce((sum, value) => sum + value, 0) / rewardValues.length) * 1000,
            ) / 1000
          : null,
        doneCount: controlSamples.filter((sample) => sample.done).length,
        fallCount: controlSamples.filter((sample) => sample.fall).length,
      },
    };
  }

  /**
   * IMU 快照有两种形状：平铺 {x,y,z,w}（旧遥测节点）与嵌套
   * {quaternion:{...}, gyro:{...}}（新版遥测节点）。统一在这里解析，
   * 两条数据路径（罗盘、顶部航向）都用它，避免升级遥测节点后罗盘停转。
   */
  function stationImuQuaternion(originbot) {
    const imu = (originbot && originbot.imu) || {};
    const q = imu.quaternion && typeof imu.quaternion === 'object' ? imu.quaternion : imu;
    const x = Number(q.x);
    const y = Number(q.y);
    const z = Number(q.z);
    const w = Number(q.w);
    if (![x, y, z, w].every(Number.isFinite)) return null;
    if (Math.hypot(x, y, z, w) < 1e-6) return null;
    return { x, y, z, w };
  }

  /**
   * The board agent exposes adapter telemetry under both `originbot`
   * (legacy clients) and `telemetry` (generic clients). Prefer the generic
   * field, skip EMPTY objects instead of trusting their truthiness, and fall
   * back to {} so every caller can branch on content, not shape.
   */
  function stationTelemetrySnapshot(status) {
    for (const candidate of [status?.telemetry, status?.originbot]) {
      if (candidate && typeof candidate === 'object' && Object.keys(candidate).length > 0) {
        return candidate;
      }
    }
    return {};
  }

  function telemetryHasData(snapshot) {
    return Boolean(snapshot) && typeof snapshot === 'object' && Object.keys(snapshot).length > 0;
  }

  /**
   * Power surface view for the host-station metric card: telemetry battery
   * voltage wins, then the generic station power.voltage, then current-only.
   * Text and bar ratio must consume the SAME display voltage — the bar going
   * dark while text shows a voltage is exactly the inconsistency this
   * function exists to prevent.
   */
  function stationPowerView(status) {
    const telemetry = stationTelemetrySnapshot(status);
    const power = status?.power || {};
    const batteryVoltage = Number(telemetry.batteryVoltage ?? telemetry.battery?.voltage);
    const isBattery = Number.isFinite(batteryVoltage);
    const displayVoltage = isBattery ? batteryVoltage : Number(power.voltage);
    const hasVoltage = Number.isFinite(displayVoltage);
    const owner = status?.profile?.displayName || status?.adapterId || uiText('设备');
    let powerSubText;
    if (isBattery) powerSubText = uiText('{owner} 电池', { owner });
    else if (hasVoltage) powerSubText = uiText('{owner} 电源电压', { owner });
    else if (Number.isFinite(power.current)) powerSubText = uiText('电流 {value}A', { value: Number(power.current).toFixed(1) });
    else powerSubText = uiText('无电源监控');
    return {
      telemetry,
      isBattery,
      hasVoltage,
      powerText: hasVoltage ? `${displayVoltage.toFixed(isBattery ? 2 : 1)}V` : '--',
      powerSubText,
      powerRatio: hasVoltage
        ? Math.max(0, Math.min(1, (displayVoltage - 3.3) / (5.4 - 3.3)))
        : NaN,
    };
  }

  /**
   * Simulator integration labels. Browser simulator naming must follow the
   * SELECTED profile, not assume MicroDuck — a custom hardware profile with
   * a browser adapter must never be labelled as the MicroDuck reference.
   */
  function simulatorStatusLabels(profile, browserAvailable) {
    const microduckProduct = profile?.id === 'microduck';
    const originbotProduct = profile?.id === 'originbot';
    const displayName = profile?.displayName;
    return {
      title: browserAvailable ? uiText('浏览器 {displayName}', { displayName }) : uiText('{displayName} 仿真适配器', { displayName }),
      detail: browserAvailable
        ? microduckProduct
          ? uiText('固定官方参考策略')
          : uiText('{displayName} 浏览器仿真适配器', { displayName })
        : microduckProduct
          ? uiText('等待挂载经过审核的静态 bundle')
          : originbotProduct
            ? uiText('OriginBot 使用外部仿真/遥测适配器')
            : uiText('当前产品线等待仿真适配器'),
    };
  }

  // --- Presentation helpers -------------------------------------------------
  // The DOM renderers only ever ask these for strings, so the HTML escaper and
  // the locale date formatter live here where they can be asserted without
  // booting the app.
  function escapeHtml(value) {
    return String(value ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#039;');
  }

  function formatDate(value) {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    return date.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  // Run statuses are a closed server contract: an unknown value degrades to a
  // neutral surface instead of guessing success.
  const RUN_TERMINAL_STATUSES = Object.freeze(['completed', 'failed', 'blocked', 'cancelled']);
  const ACTIVE_RUN_STATUSES = Object.freeze(['queued', 'running']);

  function isTerminalRunStatus(status) {
    return RUN_TERMINAL_STATUSES.includes(String(status || '').toLowerCase());
  }

  function isActiveRunStatus(status) {
    return ACTIVE_RUN_STATUSES.includes(String(status || '').toLowerCase());
  }

  function stateClass(status) {
    const normalized = String(status || '').toLowerCase();
    if (['ready', 'completed', 'success', 'succeeded', 'available', 'online', 'connected', 'healthy'].includes(normalized)) return 'state-success';
    // Active work is its own state: the badge gets a pulsing dot so "running"
    // reads differently from "waiting for input" (both previously partial).
    if (['running', 'queued'].includes(normalized)) return 'state-running';
    if (['blocked', 'pending', 'waiting', 'partial', 'planned', 'mock', 'simulated', 'degraded', 'restricted', 'loading'].includes(normalized)) {
      return 'state-partial';
    }
    if (['failed', 'error', 'offline', 'disconnected', 'incompatible'].includes(normalized)) return 'state-error';
    return 'state-neutral';
  }

  function statusLabel(status) {
    return (
      {
        queued: uiText('排队中'),
        running: uiText('运行中'),
        pending: uiText('待处理'),
        waiting: uiText('等待中'),
        idle: uiText('空闲'),
        completed: uiText('已完成'),
        succeeded: uiText('已成功'),
        success: uiText('成功'),
        ready: uiText('可运行'),
        available: uiText('可用'),
        planned: uiText('已计划'),
        blocked: uiText('已阻断'),
        failed: uiText('失败'),
        cancelled: uiText('已取消'),
        registered: uiText('已登记'),
        demo: uiText('演示样例'),
        mock: uiText('模拟'),
        simulated: uiText('模拟'),
        real: uiText('真实'),
        restricted: uiText('受限'),
        reversible: uiText('可回滚'),
        partial: uiText('部分就绪'),
        connected: uiText('已连接'),
        disconnected: uiText('未连接'),
        offline: uiText('离线'),
        online: uiText('在线'),
        unknown: uiText('未知'),
        compatible: uiText('兼容'),
        incompatible: uiText('不兼容'),
        'requires-conversion': uiText('需要转换'),
        'needs-validation': uiText('待验证'),
        healthy: uiText('健康'),
        degraded: uiText('降级'),
        stopped: uiText('已停止'),
        loading: uiText('加载中'),
        login_required: uiText('需要登录'),
      }[String(status || '').toLowerCase()] || String(status || uiText('未知'))
    );
  }

  // Run metric cards share one numeric vocabulary: a value outside the metric
  // contract reads as an em dash instead of a fabricated 0.
  function metricPercent(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    const percent = value >= 0 && value <= 1 ? value * 100 : value;
    return percent >= 0 && percent <= 100 ? Math.round(percent) : null;
  }

  function formatMetricPercent(value) {
    const percent = metricPercent(value);
    return percent === null ? '—' : percent + '%';
  }

  function formatMetricNumber(value, digits) {
    return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : '—';
  }

  // Evidence provenance. A synthetic fixture and a mock run stay visible for
  // review, but neither may satisfy a real-evaluation predicate.
  function isSyntheticEvidence(evidence, run) {
    return evidence?.source === 'demo-fixture' || run?.evaluation?.replay?.source === 'demo-fixture';
  }

  function hasPersistedEvaluation(run) {
    return Boolean(run?.evaluation?.replay && Number(run.evaluation.replay.sampleCount) > 0);
  }

  // A raw browser import is useful for the local review step, but it is not a
  // release-grade evaluation. Keep this broader predicate for review/navigation
  // so ordinary replay remains visible after refresh; release decisions use the
  // stricter hasReleaseGradeEvidence below. Mock and demo-fixture evidence
  // remain gated.
  function hasRealEvaluation(evidence, run) {
    if (run?.mock === true || isSyntheticEvidence(evidence, run)) return false;
    return Boolean(
      hasPersistedEvaluation(run) ||
        (run?.metrics && typeof run.metrics.successRate === 'number') ||
        (evidence?.publishedRunId === run?.id && evidence?.summary?.sampleCount > 0),
    );
  }

  // A release may advance only on metrics returned by a real worker or on an
  // explicitly attested replay. `source: "board-agent"` is an uploader's claim,
  // so it remains useful for review/replay but cannot prove that an X5 produced
  // the samples. The optional attested flag is intentionally read-only here;
  // trusted adapters may add it without changing the existing API shape.
  function hasReleaseGradeEvidence(evidence, run) {
    if (run?.mock === true || isSyntheticEvidence(evidence, run)) return false;
    const metrics = run?.metrics;
    const workerMetrics = Boolean(
      run &&
        ['local', 'robogo'].includes(String(run.backend || '').toLowerCase()) &&
        metrics?.contractValid === true &&
        typeof metrics.successRate === 'number',
    );
    const replay = run?.evaluation?.replay;
    const attestedReplay = Boolean(replay?.attested === true && Number(replay.sampleCount) > 0);
    return workerMetrics || attestedReplay;
  }

  // Diverging scale for the heatmaps: blue (negative) → canvas-light (zero) →
  // red (positive), so sign and magnitude stay readable on the light theme.
  function telemetryDivergingColor(value) {
    const stops = [
      [-1, 37, 99, 235],
      [-0.25, 189, 214, 252],
      [0, 251, 251, 249],
      [0.25, 252, 216, 200],
      [1, 220, 38, 38],
    ];
    const v = Math.max(-1, Math.min(1, value));
    for (let i = 1; i < stops.length; i++) {
      if (v <= stops[i][0]) {
        const [p0, r0, g0, b0] = stops[i - 1];
        const [p1, r1, g1, b1] = stops[i];
        const f = (v - p0) / (p1 - p0 || 1);
        return (
          'rgb(' +
          Math.round(r0 + (r1 - r0) * f) +
          ', ' +
          Math.round(g0 + (g1 - g0) * f) +
          ', ' +
          Math.round(b0 + (b1 - b0) * f) +
          ')'
        );
      }
    }
    return 'rgb(255, 144, 152)';
  }

  return {
    MAX_TELEMETRY_VECTOR_VALUES,
    MAX_TELEMETRY_IMPORT_BYTES,
    MAX_TELEMETRY_IMPORT_SAMPLES,
    TELEMETRY_FRAME_MAX_WIDTH,
    TELEMETRY_FRAME_MAX_HEIGHT,
    TELEMETRY_FRAME_MAX_BYTES,
    exceedsUtf8ByteLimit,
    finiteNumber,
    booleanValue,
    formatTelemetrySeconds,
    formatTelemetryRate,
    retrainingVerdict,
    formatRetrainingMeasure,
    retrainingRequest,
    normalizeTelemetrySample,
    normalizeTelemetryCameraFrame,
    parseTelemetryText,
    stationImuQuaternion,
    stationTelemetrySnapshot,
    telemetryHasData,
    stationPowerView,
    simulatorStatusLabels,
    escapeHtml,
    formatDate,
    isTerminalRunStatus,
    isActiveRunStatus,
    stateClass,
    statusLabel,
    metricPercent,
    formatMetricPercent,
    formatMetricNumber,
    isSyntheticEvidence,
    hasPersistedEvaluation,
    hasRealEvaluation,
    hasReleaseGradeEvidence,
    telemetryDivergingColor,
  };
});
