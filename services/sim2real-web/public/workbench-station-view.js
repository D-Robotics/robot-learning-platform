/**
 * Workbench Board Station, Motion Canary, Policy Runtime, Device Connections,
 * Motion Switches & Platform Admin Config View extracted from `app.js`.
 *
 * Loaded as a classic defer script after `workbench-promotion-view.js` and before `app.js`.
 */
// ---- station 可视化辅助 -------------------------------------------------
// 指标进度条：按阈值分色（青 → 黄 → 红），值非法时整条隐藏。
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
const STATION_SPARK_POINTS = 60;
const stationSparkSeries = { rx: [], tx: [] };

function stationSetBar(id, ratio, warn, danger, invert = false) {
  const bar = $(id);
  if (!bar) return;
  const value = Number(ratio);
  if (!Number.isFinite(value)) {
    bar.style.width = '0%';
    bar.className = '';
    return;
  }
  const pct = Math.max(0, Math.min(100, value * 100));
  bar.style.width = `${pct}%`;
  const card = bar.closest('.station-metric-card');
  // Most gauges treat higher values as risk (CPU, memory, disk). Battery
  // voltage is the opposite: a lower ratio is the dangerous direction. Keep
  // the direction explicit at the call site so a healthy battery is never
  // painted red while a depleted one looks normal.
  const isDanger = invert ? value <= danger : value >= danger;
  const isWarn = invert ? value <= warn : value >= warn;
  bar.className = isDanger ? 'is-danger' : isWarn ? 'is-warn' : '';
  if (card) card.classList.toggle('is-danger', isDanger);
}

function stationPushSpark(rxBps, txBps) {
  const push = (series, v) => {
    series.push(Number.isFinite(v) ? v : 0);
    if (series.length > STATION_SPARK_POINTS) series.shift();
  };
  push(stationSparkSeries.rx, rxBps);
  push(stationSparkSeries.tx, txBps);
  const line = $('station-network-spark-line');
  if (!line) return;
  const all = stationSparkSeries.rx.concat(stationSparkSeries.tx);
  const max = Math.max(1, ...all);
  const toPoints = (series) =>
    series
      .map((v, i) => {
        const x = (i / Math.max(1, STATION_SPARK_POINTS - 1)) * 100;
        const y = 24 - Math.min(1, v / max) * 20;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
  const rxPoints = toPoints(stationSparkSeries.rx);
  const txPoints = toPoints(stationSparkSeries.tx);
  // rx 折线走主色，tx 用低透明度参考线（points 属性拼两条 polyline）。
  const rxEl = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
  line.setAttribute('points', rxPoints || '0,24 100,24');
  const svg = line.closest('svg');
  if (svg) {
    let txLine = svg.querySelector('.station-spark-tx');
    if (!txLine) {
      txLine = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
      txLine.setAttribute('class', 'station-spark-tx');
      svg.appendChild(txLine);
    }
    txLine.setAttribute('points', txPoints || '0,24 100,24');
  }
}

// Telemetry pure logic (snapshot normalization, IMU parsing, sample import)
// lives in telemetry-core.js; these delegations keep the original call sites
// and the ui-ia spec contract stable.
function stationImuQuaternion(originbot) {
  return SimTelemetryCore.stationImuQuaternion(originbot);
}

function stationTelemetrySnapshot(status) {
  return SimTelemetryCore.stationTelemetrySnapshot(status);
}

function telemetryHasData(snapshot) {
  return SimTelemetryCore.telemetryHasData(snapshot);
}

function stationRenderRobotTelemetry(status) {
  const wrap = $('station-robot-tele');
  if (!wrap) return;
  const originbot = stationTelemetrySnapshot(status);
  const hasData = telemetryHasData(originbot);
  wrap.hidden = !hasData;
  if (!hasData) return;
  const setText = (id, value) => {
    const node = $(id);
    if (node) node.textContent = value;
  };
  const quat = stationImuQuaternion(originbot);
  const z = quat ? quat.z : NaN;
  const w = quat ? quat.w : NaN;
  if (Number.isFinite(z) && Number.isFinite(w)) {
    const yawDeg = (2 * Math.atan2(z, w) * (180 / Math.PI) + 360) % 360;
    setText('station-tele-heading', `${yawDeg.toFixed(1)}°`);
    const needle = $('station-compass-needle');
    if (needle) needle.style.transform = `rotate(${yawDeg.toFixed(2)}deg)`;
    setText('station-tele-heading-sub', uiText('四元数 yaw · {value}° 原始', { value: (Math.atan2(z, w) * (180 / Math.PI)).toFixed(1) }));
  } else {
    setText('station-tele-heading', '--');
  }
  const voltage = Number(originbot.batteryVoltage ?? originbot.battery?.voltage);
  const BATTERY_MIN = 3.3;
  const BATTERY_MAX = 5.4;
  if (Number.isFinite(voltage)) {
    setText('station-tele-battery', `${voltage.toFixed(2)}V`);
    const ratio = Math.max(0, Math.min(1, (voltage - BATTERY_MIN) / (BATTERY_MAX - BATTERY_MIN)));
    const cells = $('station-tele-battery-cells');
    if (cells) {
      const lit = Math.ceil(ratio * cells.children.length);
      [...cells.children].forEach((cell, i) => {
        cell.className = i < lit ? (ratio < 0.2 ? 'is-danger' : i < lit ? 'is-on' : '') : '';
      });
    }
    setText(
      'station-tele-battery-sub',
      ratio < 0.2 ? uiText('低电压 · 建议尽快充电') : uiText('电量估计 {value}%（3.3–5.4V 参考区间）', { value: Math.round(ratio * 100) }),
    );
  } else {
    setText('station-tele-battery', '--');
    setText('station-tele-battery-sub', uiText('无电池遥测'));
  }
  const odom = originbot.odom || {};
  const px = Number(odom.positionX);
  const py = Number(odom.positionY);
  if (Number.isFinite(px) && Number.isFinite(py)) {
    setText('station-tele-odom', `x ${px.toFixed(2)} · y ${py.toFixed(2)} m`);
  } else {
    setText('station-tele-odom', '--');
  }
  const vx = Number(odom.linearX);
  const wz = Number(odom.angularZ);
  if (Number.isFinite(vx) || Number.isFinite(wz)) {
    setText(
      'station-tele-vel',
      `${Number.isFinite(vx) ? vx.toFixed(2) : '--'} m/s · ${Number.isFinite(wz) ? wz.toFixed(2) : '--'} rad/s`,
    );
  } else {
    setText('station-tele-vel', '--');
  }
  const liveBadge = $('station-tele-live');
  if (liveBadge) liveBadge.hidden = false;
}

function stationRenderStatus(status) {
  if (!status || typeof status !== 'object') return;
  const freshness = $('station-freshness');
  if (freshness) {
    freshness.textContent = uiText('最后更新 {value}', { value: new Date().toLocaleTimeString('zh-CN', { hour12: false }) });
    freshness.classList.remove('is-stale');
  }
  const cpu = status.cpu || {};
  const memory = status.memory || {};
  const disk = status.disk || {};
  const network = status.network || {};
  const power = status.power || {};
  const setText = (id, value) => {
    const node = $(id);
    if (node) node.textContent = value;
  };
  if (status.available === false || status.state === 'offline') {
    const reason = String(status.message || status.reason || uiText('实体板卡离线'));
    if (freshness) {
      freshness.textContent = uiText('板卡离线 · {reason}', { reason });
      freshness.classList.add('is-stale');
    }
    ['station-cpu', 'station-cpu-temp', 'station-memory', 'station-memory-sub',
      'station-network', 'station-disk', 'station-disk-sub', 'station-power',
      'station-power-sub', 'station-uptime', 'station-uptime-sub',
      'station-drive-state', 'station-tele-heading', 'station-tele-battery',
      'station-tele-odom', 'station-tele-vel'].forEach((id) => setText(id, uiText('无数据')));
    setText('station-network-sub', uiText('等待板卡接入'));
    setText('station-tele-battery-sub', uiText('无实体板卡遥测'));
    setText('station-tele-heading-sub', uiText('无实体板卡 IMU'));
    stationSetBar('station-cpu-bar', NaN, 0.6, 0.85);
    stationSetBar('station-memory-bar', NaN, 0.7, 0.9);
    stationSetBar('station-disk-bar', NaN, 0.75, 0.9);
    stationSetBar('station-power-bar', NaN, 0.35, 0.2, true);
    stationUpdateFloatStop(null);
    const liveBadge = $('station-live-badge');
    if (liveBadge) {
      liveBadge.hidden = false;
      liveBadge.textContent = 'OFFLINE';
      liveBadge.classList.add('is-stale');
    }
    stationRenderPolicy({ state: 'offline', lastError: reason, available: false });
    return;
  }
  setText('station-cpu', Number.isFinite(cpu.percent) ? `${cpu.percent.toFixed(1)}%` : '--');
  setText(
    'station-cpu-temp',
    Number.isFinite(cpu.temperatureC) ? uiText('温度 {value}°C', { value: cpu.temperatureC.toFixed(1) }) : '--',
  );
  const usedMB = Number(memory.usedMB);
  const totalMB = Number(memory.totalMB);
  setText(
    'station-memory',
    Number.isFinite(usedMB) && totalMB ? `${(usedMB / 1024).toFixed(1)}G` : '--',
  );
  setText(
    'station-memory-sub',
    Number.isFinite(usedMB) && totalMB
      ? `${Math.round((usedMB / totalMB) * 100)}% / ${(totalMB / 1024).toFixed(0)}G`
      : '--',
  );
  setText(
    'station-network',
    `${Number.isFinite(network.rxKbPerSec) ? network.rxKbPerSec : '--'}/${Number.isFinite(network.txKbPerSec) ? network.txKbPerSec : '--'} KB/s`,
  );
  setText('station-network-sub', uiText('以太网'));
  // 可视化层：进度条 + 网络 sparkline（1Hz 流驱动，60 点滚动窗口）。
  stationSetBar('station-cpu-bar', Number(cpu.percent) / 100, 0.6, 0.85);
  stationSetBar(
    'station-memory-bar',
    Number.isFinite(usedMB) && totalMB ? usedMB / totalMB : NaN,
    0.7,
    0.9,
  );
  stationPushSpark(
    Number(network.rxKbPerSec),
    Number(network.txKbPerSec),
  );
  // OriginBot telemetry is reported honestly by the agent: present only when
  // the bringup stack is running, never synthesized here. Text and bar read
  // the same stationPowerView so they can never disagree.
  const powerView = SimTelemetryCore.stationPowerView(status);
  const originbot = powerView.telemetry;
  setText('station-power', powerView.powerText);
  const obQuat = stationImuQuaternion(originbot);
  const imuZ = obQuat ? obQuat.z : NaN;
  const imuW = obQuat ? obQuat.w : NaN;
  setText('station-power-sub', powerView.powerSubText);
  setText(
    'station-uptime',
    Number.isFinite(imuZ) && Number.isFinite(imuW)
      ? uiText('航向 {value}°', { value: (2 * Math.atan2(imuZ, imuW) * (180 / Math.PI)).toFixed(1) })
      : stationFormatUptime(status.uptimeSec),
  );
  setText(
    'station-uptime-sub',
    Number.isFinite(imuZ) && Number.isFinite(imuW)
      ? `${status.profile?.displayName || status.adapterId || uiText('设备')} IMU · ${stationFormatUptime(status.uptimeSec)}`
      : uiText('自 agent 启动'),
  );
  const diskUsedMB = Number(disk.usedMB);
  const diskTotalMB = Number(disk.totalMB);
  setText(
    'station-disk',
    Number.isFinite(diskUsedMB) && diskTotalMB ? `${(diskUsedMB / 1024).toFixed(1)}G / ${(diskTotalMB / 1024).toFixed(0)}G` : '--',
  );
  setText(
    'station-disk-sub',
    Number.isFinite(diskUsedMB) && diskTotalMB
      ? uiText('已用 {value}%', { value: Math.round((diskUsedMB / diskTotalMB) * 100) })
      : '--',
  );
  // Drive canary state comes straight from the agent snapshot (1 Hz stream);
  // absent means the agent predates the drive surface and stays "空闲".
  const drive = status.drive;
  const driveState = $('station-drive-state');
  if (driveState) {
    const feedback = drive?.feedback;
    const feedbackReady = feedback?.fresh === true && Number.isFinite(Number(feedback.linearX));
    const feedbackText = feedbackReady
      ? uiText(' · 实测 {value} m/s · {value2} rad/s', { value: Number(feedback.linearX).toFixed(2), value2: Number(feedback.angularZ || 0).toFixed(2) })
      : feedback?.available === true
        ? uiText(' · 实测遥测陈旧')
        : '';
    if (drive && drive.active) {
      const remaining = Number.isFinite(Number(drive.remainingMs)) ? drive.remainingMs : 0;
      driveState.textContent =
        uiText('运动中 {value} m/s · {value2} rad/s · 剩余 {value3}s{feedbackText}', { value: Number(drive.linear).toFixed(2), value2: Number(drive.angular).toFixed(2), value3: (remaining / 1000).toFixed(1), feedbackText });
    } else {
      const reason = drive && drive.lastStopReason ? String(drive.lastStopReason) : uiText('空闲');
      driveState.textContent = uiText('空闲（{reason}）{feedbackText}', { reason, feedbackText });
    }
  }
  stationUpdateFloatStop(drive);
  // 可视化层：磁盘进度条 + 机体遥测卡（罗盘/电池/odom）。
  stationSetBar(
    'station-disk-bar',
    Number.isFinite(diskUsedMB) && diskTotalMB ? diskUsedMB / diskTotalMB : NaN,
    0.75,
    0.9,
  );
  const powerRatio = powerView.powerRatio;
  stationSetBar('station-power-bar', powerRatio, 0.35, 0.2, true);
  const profileTitle = $('station-robot-tele-title');
  if (profileTitle) {
    const profileName = status.profile?.displayName || status.board?.model || status.adapterId || uiText('当前适配包');
    profileTitle.textContent = uiText('机体遥测 · {profileName}', { profileName });
  }
  const liveBadge = $('station-live-badge');
  if (liveBadge && status.timestamp) {
    const age = Math.max(0, (Date.now() - Date.parse(status.timestamp)) / 1000);
    liveBadge.textContent = age <= 3 ? `LIVE · ${age.toFixed(1)}s` : age <= 10 ? uiText('陈旧 · {value}s', { value: age.toFixed(1) }) : uiText('已断开');
    liveBadge.classList.toggle('is-stale', age > 3);
    liveBadge.title = uiText('最后采样 {value} 秒前', { value: age.toFixed(1) });
  }
  stationRenderRobotTelemetry(status);
  // 策略运行时状态直接来自 agent 1Hz 快照（policy 字段），如实渲染。
  stationRenderPolicy(status.policy);
  const topicList = $('station-topic-list');
  if (topicList) {
    const topics = Array.isArray(status.topics) ? status.topics.slice(0, 12) : [];
    topicList.replaceChildren();
    if (!topics.length) {
      const empty = document.createElement('span');
      empty.className = 'station-topic-empty';
      empty.textContent = uiText('无话题数据');
      topicList.appendChild(empty);
    } else {
      // 话题按角色分色：驱动 / 传感器 / TF·系统，一眼可辨。
      const topicKind = (name) => {
        const n = String(name ?? '');
        if (n === '/cmd_vel') return 'drive';
        if (n === '/imu' || n === '/odom' || n.includes('status')) return 'sensor';
        if (n.startsWith('/tf')) return 'tf';
        return 'sys';
      };
      topics.forEach((topic) => {
        const chip = document.createElement('span');
        chip.className = `station-topic-chip station-topic-${topicKind(topic?.name)}`;
        chip.textContent = `${String(topic?.name ?? '?')} · ${Number.isFinite(Number(topic?.hz)) ? Math.round(Number(topic.hz)) : '?'}Hz`;
        topicList.appendChild(chip);
      });
    }
  }
}

function stationClearStreamReconnect() {
  if (state.station.streamReconnectTimer) {
    clearTimeout(state.station.streamReconnectTimer);
    state.station.streamReconnectTimer = null;
  }
}

function stationScheduleStreamReconnect() {
  // 一次网络抖动或 agent 重启不应让上位机永久显示 "--"：指数退避重连，
  // 上限 30 秒；视图切走（teardown）时清除定时器。
  if (!state.station.ready || state.station.offline || state.station.statusReader) return;
  stationClearStreamReconnect();
  const attempts = Math.min(state.station.streamReconnectAttempts + 1, 5);
  state.station.streamReconnectAttempts = attempts;
  const delayMs = Math.min(1000 * 2 ** (attempts - 1), 30000);
  state.station.streamReconnectTimer = setTimeout(() => {
    state.station.streamReconnectTimer = null;
    stationStartStatusStream();
  }, delayMs);
}

function stationStartStatusStream() {
  if (state.station.statusReader || state.station.streamAbort) return;
  stationClearStreamReconnect();
  const badge = $('station-live-badge');
  const controller = new AbortController();
  const deviceId = String(state.selectedDeviceId || '');
  state.station.streamAbort = controller;
  const current = () => state.station.streamAbort === controller && !controller.signal.aborted
    && deviceId === String(state.selectedDeviceId || '');
  const source = apiPath('/sim2real/board-station/status/stream');
  fetch(source + (deviceId ? '?deviceId=' + encodeURIComponent(deviceId) : ''), {
    credentials: 'same-origin',
    headers: { accept: 'application/x-ndjson' },
    signal: controller.signal,
  })
    .then(async (response) => {
      if (!current()) {
        await response.body?.cancel().catch(() => undefined);
        return;
      }
      if (!response.ok || !response.body) throw new Error('HTTP ' + response.status);
      if (badge) badge.hidden = false;
      // 流真正建立后重置退避计数，短暂中断不会累积到长间隔。
      state.station.streamReconnectAttempts = 0;
      const reader = response.body.getReader();
      state.station.statusReader = reader;
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (!current()) return;
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const newline = buffer.indexOf('\n');
          if (newline < 0) break;
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          try {
            const snapshot = JSON.parse(line);
            if (snapshot?.available === false || snapshot?.state === 'offline') {
              state.station.offline = true;
              state.station.offlineReason = String(snapshot.message || uiText('实体板卡离线'));
            }
            stationRenderStatus(snapshot);
          } catch {
            /* skip malformed heartbeat line */
          }
        }
      }
    })
    .catch(() => {
      if (!current()) return;
      if (badge) badge.hidden = true;
      const freshness = $('station-freshness');
      if (freshness) {
        freshness.textContent = uiText('数据流已断开');
        freshness.classList.add('is-stale');
      }
      stationLog(uiText('状态流已断开或不可用'), 'error');
    })
    .finally(() => {
      if (!current()) return;
      state.station.streamAbort = null;
      state.station.statusReader = null;
      if (badge) badge.hidden = true;
      // 流结束（正常关闭或错误）后自动重连；页面隐藏/视图切走时由
      // teardown 清理定时器，不产生孤儿重连。
      stationScheduleStreamReconnect();
    });
}

// ---- motion canary (constrained drive) ---------------------------------
// The panel appears only when BOTH switches report enabled: the platform's
// (GET drive -> platformEnabled) and the agent's (drive.enabled). Motion is
// sent one command at a time behind an explicit confirm; 急停 (stop) bypasses
// every gate and is always clickable.

function stationDevicePath(pathname) {
  const deviceId = String(state.selectedDeviceId || '').trim();
  return deviceId ? `${pathname}?deviceId=${encodeURIComponent(deviceId)}` : pathname;
}

async function stationProbeDrive() {
  try {
    const payload = await request(stationDevicePath('/sim2real/board-station/drive'));
    if (payload?.available === false || payload?.state === 'offline') {
      const controls = $('station-drive-controls');
      const note = $('station-drive-note');
      if (controls) controls.hidden = true;
      if (note) note.textContent = uiText('板卡离线：{value}', { value: String(payload.message || uiText('接入实体板卡后才能读取驱动状态。')) });
      return;
    }
    const enabled = payload?.platformEnabled === true && payload?.drive?.enabled === true;
    const policy = payload?.actuatorPolicy || {};
    const maxLinear = Number(policy.maxLinear);
    const maxAngular = Number(policy.maxAngular);
    const watchdogMs = Number(policy.watchdogMs);
    setText('station-control-limits', `${Number.isFinite(maxLinear) ? maxLinear.toFixed(2) : '0.30'} m/s · ${Number.isFinite(maxAngular) ? maxAngular.toFixed(2) : '1.00'} rad/s`);
    setText('station-control-watchdog', uiText('{value} ms 自动停车', { value: Number.isFinite(watchdogMs) ? Math.round(watchdogMs) : 500 }));
    setText('station-control-path', policy.commandTopic ? uiText('策略动作 → {commandTopic}', { commandTopic: policy.commandTopic }) : uiText('策略动作 → /cmd_vel'));
    const controls = $('station-drive-controls');
    const note = $('station-drive-note');
    if (controls) controls.hidden = !enabled;
    if (note) {
      note.textContent = enabled
        ? uiText('受限驱动已开启：速度钳制 0.3 m/s / 1.0 rad/s，单次窗口 ≤ 2s，500ms 无命令底盘自动停车。')
        : payload?.platformEnabled === true
          ? uiText('平台已开启，但板端 agent 未开启 RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE。')
          : uiText('未启用。受限驱动需要平台与板端两个开关同时开启（RDK_SIM2REAL_STATION_DRIVE_ENABLED / RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE）；急停始终可用。');
    }
  } catch {
    // Drive surface absent (older agent) keeps the panel hidden — the
    // read-only contract must render honestly, never fail loudly here.
    const controls = $('station-drive-controls');
    if (controls) controls.hidden = true;
  }
}

function stationReadDriveInputs() {
  const speed = Number($('station-drive-speed')?.value);
  const omega = Number($('station-drive-omega')?.value);
  const duration = Number($('station-drive-duration')?.value);
  return {
    linear: Number.isFinite(speed) ? speed : 0,
    angular: Number.isFinite(omega) ? omega : 0,
    durationSec: Number.isFinite(duration) ? duration : 1,
  };
}

async function stationSendDrive() {
  const { linear, angular, durationSec } = stationReadDriveInputs();
  const acknowledged = await confirmAction({
    title: uiText('确认底盘运动（受控 Canary）'),
    note: uiText(
      '即将让 OriginBot 以 {linear} m/s（转向 {angular} rad/s）运动 {duration} 秒。\n请确认机器人周围无障碍物、桌面/场地已清空。\n急停按钮随时可用；底盘 500ms 看门狗兜底。',
      { linear: linear.toFixed(2), angular: angular.toFixed(2), duration: durationSec.toFixed(1) },
    ),
    approveLabel: uiText('执行运动'),
  });
  if (!acknowledged) return;
  try {
    const payload = await request(stationDevicePath('/sim2real/board-station/drive'), {
      method: 'POST',
      body: JSON.stringify({ linear, angular, durationSec }),
    });
    if (payload?.drive?.active) {
      stationLog(uiText('运动命令已接受：{value} m/s / {value2} rad/s / {value3}s', { value: linear.toFixed(2), value2: angular.toFixed(2), value3: durationSec.toFixed(1) }), 'ok');
    } else {
      stationLog(uiText('板端未进入运动状态（可能已被窗口过期或急停覆盖）'), 'info');
    }
  } catch (error) {
    stationLog(uiText('运动命令被拒绝：{value}', { value: error instanceof Error ? error.message : uiText('未知错误') }), 'error');
  }
}

async function stationEmergencyStop() {
  try {
    await request(stationDevicePath('/sim2real/board-station/drive/stop'), { method: 'POST', body: '{}' });
    stationLog(uiText('急停已下发：零速帧发布，底盘看门狗兜底停车'), 'ok');
    const driveState = $('station-drive-state');
    if (driveState) driveState.textContent = uiText('急停（operator-emergency-stop）');
  } catch (error) {
    stationLog(uiText('急停下发失败（底盘看门狗仍兜底）：{value}', { value: error instanceof Error ? error.message : uiText('未知错误') }), 'error');
  }
}

// 浮动急停：驱动窗口激活时在视口角落常驻一枚红色停止按钮，任何页面可见。
// 只依赖 1Hz 状态流里的 drive.active；流断开时按钮 2s 后自动隐藏，宁可
// 多显示不可在运动中消失。急停端点本身永远可用，与按钮显隐无关。
let stationFloatStopTimer = null;

function stationUpdateFloatStop(drive) {
  const button = $('station-float-stop');
  if (!button) return;
  const active = Boolean(drive && drive.active);
  if (active) {
    button.hidden = false;
    if (stationFloatStopTimer) clearTimeout(stationFloatStopTimer);
    stationFloatStopTimer = setTimeout(() => {
      button.hidden = true;
      stationFloatStopTimer = null;
    }, 2000);
  } else if (stationFloatStopTimer) {
    clearTimeout(stationFloatStopTimer);
    stationFloatStopTimer = null;
    button.hidden = true;
  }
}

function wireStationFloatStop() {
  const button = $('station-float-stop');
  if (!button || button.dataset.wired === '1') return;
  button.dataset.wired = '1';
  button.addEventListener('click', () => {
    void stationEmergencyStop();
  });
}

// ---- policy runtime (trained ONNX → bounded /cmd_vel) ---------------------
// 与运动 Canary 同一条受限通道：速度钳制 / 500ms 底盘看门狗 / 急停常开。
// 面板只在平台策略开关开启时展开控制区；停止（策略归零）永远可点。

async function stationProbePolicy() {
  try {
    const payload = await request(stationDevicePath('/sim2real/board-station/policy'));
    if (payload?.available === false || payload?.state === 'offline') {
      const controls = $('station-policy-controls');
      const note = $('station-policy-note');
      if (controls) controls.hidden = true;
      if (note) note.textContent = uiText('板卡离线：{value}', { value: String(payload.message || uiText('接入实体板卡后才能读取策略运行时。')) });
      return;
    }
    const platform = payload?.platformEnabled === true;
    const drivePlatform = payload?.drivePlatformEnabled === true;
    const agent = payload?.policy;
    const agentPolicy = agent?.enabled === true;
    const agentDrive = agent?.driveEnabled === true;
    const agentReady = agentPolicy && agentDrive;
    const controls = $('station-policy-controls');
    const note = $('station-policy-note');
    if (controls) controls.hidden = !platform;
    if (note) {
      // 逐个开关如实点名，缺哪个说哪个——演示时这就是现场核对清单。
      const missing = [];
      if (!platform) missing.push(uiText('平台 RDK_SIM2REAL_STATION_POLICY_ENABLED'));
      if (!drivePlatform) missing.push(uiText('平台 RDK_SIM2REAL_STATION_DRIVE_ENABLED'));
      if (!agentPolicy) missing.push(uiText('板端 RDK_SIM2REAL_BOARD_AGENT_ENABLE_POLICY'));
      if (!agentDrive) missing.push(uiText('板端 RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE'));
      if (!missing.length) {
        note.textContent =
          uiText('策略运动通道已开启：输出钳制 0.3 m/s / 1.0 rad/s，500ms 无命令底盘自动停车，急停始终可用。');
      } else if (platform) {
        note.textContent = uiText('平台策略开关已开启，尚未开启：{value}。', { value: missing.join('、') });
      } else {
        note.textContent =
          uiText('未启用。策略运动需要四个开关全部开启，尚未开启：{value}；策略停止始终可用。', { value: missing.join('、') });
      }
    }
    if (agent) stationRenderPolicy(agent);
    // 平台策略开关开启时顺带拉一次板端制品列表（staging 面板随 controls 显示）。
    if (platform) void stationRenderPolicyFiles();
  } catch {
    const controls = $('station-policy-controls');
    if (controls) controls.hidden = true;
  }
}

/** 1Hz 流渲染：state/model/infer/published/obsSlots 全部如实显示。 */
function stationRenderPolicy(policy) {
  if (!policy || typeof policy !== 'object') return;
  const stateText = String(policy.state ?? 'idle');
  const stateNode = $('station-policy-state');
  if (stateNode) {
    stateNode.textContent = stateText;
    stateNode.dataset.state = stateText;
  }
  const infer = Number(policy.inferMs);
  setText('station-policy-infer', Number.isFinite(infer) && infer > 0 ? `${infer.toFixed(1)} ms` : '-- ms');
  setText('station-policy-published', Number.isFinite(Number(policy.published)) ? String(Math.round(Number(policy.published))) : '0');
  const cmd = Number(policy.command);
  setText('station-policy-command', Number.isFinite(cmd) ? cmd.toFixed(1) : '0.0');
  const feedback = policy.feedback;
  const actualLinear = Number(feedback?.linearX);
  const actualAngular = Number(feedback?.angularZ);
  setText(
    'station-policy-actual',
    feedback?.fresh === true && Number.isFinite(actualLinear)
      ? `${actualLinear.toFixed(2)} m/s · ${Number.isFinite(actualAngular) ? actualAngular.toFixed(2) : '--'} rad/s`
      : feedback?.available === true
        ? uiText('遥测陈旧')
        : '--',
  );
  const model = policy.model;
  const meta = $('station-policy-model-meta');
  if (meta) {
    if (model && typeof model === 'object') {
      const kb = Number(model.bytes);
      const provider = typeof model.provider === 'string' ? model.provider : 'CPU';
      const digest = typeof model.sha256 === 'string' && model.sha256.length >= 12
        ? ` · sha256 ${model.sha256.slice(0, 12)}…`
        : '';
      meta.textContent =
        `${String(model.path ?? '?').split('/').pop()} · ${Number.isFinite(kb) ? `${Math.round(kb / 1024)}KB` : '?'} · ` +
        `${Number(model.inputDim)}→${Number(model.outputDim)} · ${provider}` +
        (Array.isArray(policy.providersAvailable) && policy.providersAvailable.length
          ? uiText('（板端可用：{value}）', { value: policy.providersAvailable.join('、') })
          : '') + digest;
    } else {
      meta.textContent = uiText('未加载模型');
    }
  }
  const sessionNode = $('station-policy-session');
  if (sessionNode) {
    const rawSession = policy.session && typeof policy.session === 'object'
      ? policy.session
      : (policy.sessionId ? {
          id: policy.sessionId,
          startedAt: policy.sessionStartedAt,
          stoppedAt: policy.sessionStoppedAt,
          stopReason: policy.sessionStopReason,
          inferenceCount: policy.inferenceCount,
          lastInferenceAt: policy.lastInferenceAt,
          mock: false,
        } : null);
    const session = rawSession || {};
    const sessionId = typeof session.id === 'string' && session.id ? session.id : '';
    const started = typeof session.startedAt === 'string' ? session.startedAt : '';
    const stopped = typeof session.stoppedAt === 'string' ? session.stoppedAt : '';
    const reason = typeof session.stopReason === 'string' && session.stopReason ? session.stopReason : '—';
    const count = Number(session.inferenceCount);
    const mock = session.mock === true;
    const stateLabel = !sessionId ? uiText('尚未启动策略') : stopped ? uiText('已停止 · {reason}', { reason }) : uiText('运行中 · 未停止');
    const lifecycle = sessionId
      ? uiText('会话 {value}{value2} · {value3}{value4}', { value: sessionId.slice(0, 12), value2: sessionId.length > 12 ? '…' : '', value3: started || uiText('起始时间未知'), value4: stopped ? ` → ${stopped}` : '' })
      : uiText('等待下一次 start；停止和故障证据会保留到下一次会话。');
    const evidence = uiText('{lifecycle} · 推理 {value} 次{value2}', { lifecycle, value: Number.isFinite(count) ? Math.max(0, Math.round(count)) : 0, value2: mock ? ' · mock' : ' · mock:false' });
    setText('station-policy-session-state', stateLabel);
    setText('station-policy-session-meta', evidence);
    sessionNode.dataset.state = !sessionId ? 'waiting' : stopped ? 'stopped' : 'running';
  }
  const layoutNode = $('station-policy-layout');
  if (layoutNode) {
    const layout = typeof policy.observationLayout === 'string' ? policy.observationLayout : null;
    const actionOutput = typeof policy.actionOutput === 'string' ? policy.actionOutput : null;
    const controlHz = Number(policy.controlHz);
    const actionLabel = actionOutput ? uiText(' · 动作单位：{actionOutput}', { actionOutput }) : '';
    const rateLabel = Number.isFinite(controlHz) && controlHz > 0 ? uiText(' · 控制：{controlHz} Hz', { controlHz }) : '';
    layoutNode.textContent = layout
      ? uiText('观测布局：{layout}{value}{actionLabel}{rateLabel}', { layout, value: layout === 'auto' ? uiText('（按维度自动）') : uiText('（adapter 声明）'), actionLabel, rateLabel })
      : uiText('观测布局：--{actionLabel}{rateLabel}', { actionLabel, rateLabel });
  }
  const slots = policy.obsSlots;
  const slotsNode = $('station-policy-obsslots');
  if (slotsNode) {
    // obsSlots 混有字符串条目（槽位说明）与数字条目（契约统计）——只把字符串
    // 说明渲染成真/零行；统计类键（slots_real 等）拼进标题，一行看懂契约。
    const entries = Object.entries(slots ?? {}).filter(
      ([, desc]) => typeof desc === 'string',
    );
    const slotsReal = Number(slots?.slots_real);
    const slotsAdapter = Number(slots?.slots_adapter);
    const contract = typeof slots?.contract === 'string' ? slots.contract : '';
    if (entries.length) {
      slotsNode.replaceChildren();
      const title = document.createElement('div');
      title.className = 'station-policy-obsslots-title';
      title.textContent =
        uiText('观测槽位如实标注{value}', { value: contract ? uiText(' · 契约 {contract}', { contract }) : '' }) +
        (Number.isFinite(slotsReal) && Number.isFinite(slotsAdapter)
          ? uiText(' · 真实槽 {slotsReal} / 适配槽 {slotsAdapter}', { slotsReal, slotsAdapter })
          : uiText('（哪些是真数据，哪些是适配零填充）'));
      slotsNode.appendChild(title);
      entries.forEach(([slot, desc]) => {
        const row = document.createElement('div');
        row.className = 'station-policy-obsslots-row';
        const real = String(desc).startsWith('real');
        const kind = document.createElement('span');
        kind.className = `station-policy-obsslots-kind ${real ? 'is-real' : 'is-zero'}`;
        kind.textContent = real ? uiText('真') : uiText('零');
        const name = document.createElement('span');
        name.className = 'station-policy-obsslots-name';
        name.textContent = slot;
        const descNode = document.createElement('span');
        descNode.className = 'station-policy-obsslots-desc';
        descNode.textContent = String(desc);
        row.append(kind, name, descNode);
        slotsNode.appendChild(row);
      });
      slotsNode.hidden = false;
    } else {
      slotsNode.hidden = true;
    }
  }
  const lastError = policy.lastError;
  const errNode = $('station-policy-lasterr');
  if (errNode) {
    if (lastError) {
      errNode.textContent = uiText('最近故障：{value}', { value: String(lastError) });
      errNode.hidden = false;
    } else {
      errNode.hidden = true;
    }
  }
  stationUpdateFloatStop(policy.state === 'running' ? { active: true } : null);
}

async function stationPolicyStage() {
  const runId = String($('station-policy-stage-run')?.value ?? '').trim();
  if (!/^[\w.-]{1,120}$/.test(runId)) {
    stationLog(uiText('runId 无效：仅接受训练记录的 runId（字母数字与 .-_）'), 'error');
    return;
  }
  const button = $('station-policy-stage-btn');
  if (button) button.disabled = true;
  try {
    const payload = await request(stationDevicePath('/sim2real/board-station/policy/stage'), {
      method: 'POST',
      body: JSON.stringify({ runId }),
    });
    if (payload?.ok) {
      const staged = payload?.staged && typeof payload.staged === 'object' ? payload.staged : payload;
      const stagedFilename =
        typeof staged?.filename === 'string' && staged.filename
          ? staged.filename
          : typeof staged?.file === 'string' && staged.file
            ? staged.file.split('/').pop()
            : typeof staged?.path === 'string' && staged.path
              ? staged.path.split('/').pop()
              : '?';
      const stagedBytes = Number(staged?.bytes ?? payload?.bytes ?? 0);
      const stagedSha = String(staged?.sha256 ?? payload?.sha256 ?? '');
      stationLog(
        uiText('制品已下发：{stagedFilename}（{value}KB，', { stagedFilename, value: Math.round(stagedBytes / 1024) }) +
        uiText('SHA-256 {value}…）——只落盘，未加载未运动', { value: stagedSha.slice(0, 12) }),
        'ok',
      );
      // 下发成功后把文件名填进加载框：staging 与加载仍是两个显式动作，
      // 不代操作员点“加载”。
      const modelName = $('station-policy-model-name');
      if (modelName && stagedFilename && stagedFilename !== '?') modelName.value = stagedFilename;
      void stationRenderPolicyFiles();
    } else {
      stationLog(uiText('下发被拒绝：{value}', { value: payload?.error ?? payload?.reason ?? uiText('未知原因') }), 'error');
    }
  } catch (error) {
    stationLog(uiText('下发失败：{value}', { value: error instanceof Error ? error.message : uiText('未知错误') }), 'error');
  } finally {
    if (button) button.disabled = false;
  }
}

/** 板端 policies/ 目录如实列表（agents 端点 → 平台代理）；失败则隐藏，不伪造。 */
async function stationRenderPolicyFiles() {
  const node = $('station-policy-files');
  if (!node) return;
  try {
    const payload = await request(stationDevicePath('/sim2real/board-station/policy/files'));
    const files = Array.isArray(payload?.files)
      ? payload.files
      : Array.isArray(payload?.policies)
        ? payload.policies
        : null;
    if (!files) {
      node.hidden = true;
      return;
    }
    node.replaceChildren();
    if (!files.length) {
      const empty = document.createElement('div');
      empty.className = 'station-policy-files-empty';
      empty.textContent = uiText('板端 policies/ 目录为空（先下发一个训练产物）');
      node.appendChild(empty);
    } else {
      files.forEach((file) => {
        const row = document.createElement('div');
        row.className = 'station-policy-files-row';
        const name = document.createElement('span');
        name.className = 'station-policy-files-name';
        name.textContent = String(file?.name ?? '?');
        const bytes = document.createElement('span');
        bytes.className = 'station-policy-files-bytes';
        const kb = Number(file?.bytes);
        bytes.textContent = Number.isFinite(kb) && kb > 0 ? `${Math.round(kb / 1024)}KB` : '--';
        row.append(name, bytes);
        node.appendChild(row);
      });
    }
    node.hidden = false;
  } catch {
    node.hidden = true;
  }
}

async function stationPolicyLoad() {
  const name = String($('station-policy-model-name')?.value ?? '').trim();
  if (!/^[\w.-]+\.onnx$/.test(name)) {
    stationLog(uiText('模型名无效：仅接受板端 policies/ 目录内的 .onnx 文件名'), 'error');
    return;
  }
  try {
    const payload = await request(stationDevicePath('/sim2real/board-station/policy/load'), {
      method: 'POST',
      body: JSON.stringify({ path: name }),
    });
    if (payload?.ok) {
      stationLog(uiText('模型已加载：{name}（板端 onnxruntime 会话就绪）', { name }), 'ok');
    } else {
      stationLog(uiText('模型加载失败：{value}', { value: payload?.error ?? payload?.reason ?? uiText('未知原因') }), 'error');
    }
    if (payload?.policy) stationRenderPolicy(payload.policy);
  } catch (error) {
    stationLog(uiText('模型加载失败：{value}', { value: error instanceof Error ? error.message : uiText('未知错误') }), 'error');
  }
}

async function stationPolicyStart() {
  const direction = Number($('station-policy-direction')?.value ?? 0);
  const goalXRaw = String($('station-policy-goal-x')?.value ?? '').trim();
  const goalYRaw = String($('station-policy-goal-y')?.value ?? '').trim();
  const goalX = goalXRaw === '' ? undefined : Number(goalXRaw);
  const goalY = goalYRaw === '' ? undefined : Number(goalYRaw);
  if ((goalX !== undefined && !Number.isFinite(goalX)) || (goalY !== undefined && !Number.isFinite(goalY))) {
    stationLog(uiText('目标点必须是数值（单位：米）'), 'error');
    return;
  }
  const acknowledged = await confirmAction({
    title: uiText('确认策略驱动运动'),
    note: uiText(
      '即将让 OriginBot 由策略网络驱动运动（方向指令 {direction}{goal}）。\n策略输出将被钳制在 0.3 m/s / 1.0 rad/s 内，500ms 无命令底盘自动停车。\n请确认机器人周围无障碍物、场地已清空，急停按钮随时可用。',
      {
        direction: direction.toFixed(1),
        goal:
          goalX !== undefined && goalY !== undefined
            ? uiText('，目标 {value}, {value2} m', { value: goalX.toFixed(2), value2: goalY.toFixed(2) })
            : '',
      },
    ),
    approveLabel: uiText('启动策略'),
  });
  if (!acknowledged) return;
  try {
    const payload = await request(stationDevicePath('/sim2real/board-station/policy/start'), {
      method: 'POST',
      body: JSON.stringify({
        direction,
        ...(goalX === undefined ? {} : { goalX }),
        ...(goalY === undefined ? {} : { goalY }),
      }),
    });
    if (payload?.ok) {
      stationLog(uiText('策略已启动：板端实时推理中（观测→动作→/cmd_vel）'), 'ok');
    } else {
      stationLog(uiText('策略启动被拒绝：{value}', { value: payload?.error ?? payload?.reason ?? uiText('未知原因') }), 'error');
    }
    if (payload?.policy) stationRenderPolicy(payload.policy);
  } catch (error) {
    stationLog(uiText('策略启动被拒绝：{value}', { value: error instanceof Error ? error.message : uiText('未知错误') }), 'error');
  }
}

async function stationPolicyStop() {
  try {
    await request(stationDevicePath('/sim2real/board-station/policy/stop'), { method: 'POST', body: '{}' });
    stationLog(uiText('策略已停止：输出归零，底盘看门狗兜底'), 'ok');
  } catch (error) {
    stationLog(uiText('策略停止失败（底盘看门狗仍兜底）：{value}', { value: error instanceof Error ? error.message : uiText('未知错误') }), 'error');
  }
}

async function stationPolicyReset() {
  try {
    await request(stationDevicePath('/sim2real/board-station/policy/reset'), { method: 'POST', body: '{}' });
    stationLog(uiText('故障已清除，策略运行时回到可用状态'), 'ok');
  } catch (error) {
    stationLog(uiText('故障清除失败：{value}', { value: error instanceof Error ? error.message : uiText('未知错误') }), 'error');
  }
}

function stationSetCamera(enabled, { silent = false } = {}) {
  let img = $('station-camera-img');
  const placeholder = $('station-camera-placeholder');
  const cameraState = $('station-camera-state');
  const toggle = $('station-camera-toggle');
  if (!img) return;
  const previous = state.station.cameraSession;
  state.station.cameraSession = null;
  state.station.cameraOn = false;
  if (previous) {
    clearTimeout(previous.timeout);
    clearTimeout(previous.poll);
    previous.image.removeEventListener('load', previous.onLoad);
    previous.image.removeEventListener('error', previous.onError);
    previous.image.removeAttribute('src');
  }
  img.removeAttribute('src');
  img.hidden = true;
  if (placeholder) {
    placeholder.hidden = false;
    placeholder.textContent = uiText('相机流未启动');
  }
  if (cameraState) cameraState.textContent = uiText('未连接');
  if (toggle) toggle.textContent = uiText('开启相机流');
  if (!enabled) {
    if (!silent) stationLog(uiText('相机流已关闭'));
    return;
  }
  if (!state.station.ready || state.station.offline) {
    if (cameraState) cameraState.textContent = uiText('板端未就绪，未连接相机');
    if (placeholder) placeholder.textContent = uiText('先连接板端 agent，再开启相机流。');
    return;
  }
  // Every connection owns its own image. A queued load/error from an old
  // stream cannot be mistaken for the replacement stream's first frame.
  const replacement = img.cloneNode(false);
  img.replaceWith(replacement);
  img = replacement;
  const session = {
    image: img,
    deviceId: String(state.selectedDeviceId || ''),
    mock: state.station.mock === true,
    timeout: null,
    poll: null,
    confirmed: false,
    onLoad: null,
    onError: null,
  };
  state.station.cameraSession = session;
  state.station.cameraOn = true;
  const current = () => state.station.cameraSession === session
    && String(state.selectedDeviceId || '') === session.deviceId
    && state.station.ready && !state.station.offline;
  const failed = (message) => {
    if (!current()) return;
    stationSetCamera(false, { silent: true });
    if (cameraState) cameraState.textContent = message;
    if (placeholder) placeholder.textContent = message;
    stationLog(message, 'error');
  };
  const firstFrame = () => {
    if (!current() || session.confirmed || img.naturalWidth <= 0 || img.naturalHeight <= 0) return false;
    session.confirmed = true;
    clearTimeout(session.timeout);
    img.hidden = false;
    if (placeholder) placeholder.hidden = true;
    if (cameraState) cameraState.textContent = session.mock
      ? uiText('合成演示流（mock） · 首帧已确认')
      : uiText('已连接（MJPEG） · 首帧已确认');
    if (toggle) toggle.textContent = uiText('关闭相机流');
    stationLog(session.mock ? uiText('参考相机首帧已确认（合成演示，不是真机画面）') : uiText('板载相机首帧已确认'), 'ok');
    return true;
  };
  const poll = () => {
    if (!current()) {
      if (state.station.cameraSession === session) stationSetCamera(false, { silent: true });
      return;
    }
    if (session.confirmed && img.complete && (img.naturalWidth <= 0 || img.naturalHeight <= 0)) {
      failed(uiText('相机流已中断；请重新开启相机流。'));
      return;
    }
    firstFrame();
    session.poll = setTimeout(poll, 250);
  };
  session.onLoad = () => {
    if (!current()) return;
    if (session.confirmed && (img.naturalWidth <= 0 || img.naturalHeight <= 0)) {
      failed(uiText('相机流已中断；请重新开启相机流。'));
      return;
    }
    firstFrame();
  };
  session.onError = () => failed(uiText('相机流不可用或已中断；请检查设备、权限和相机。'));
  img.addEventListener('load', session.onLoad);
  img.addEventListener('error', session.onError);
  img.alt = session.mock ? uiText('合成演示相机画面（不是真机）') : uiText('板载相机实时画面');
  if (cameraState) cameraState.textContent = session.mock ? uiText('参考相机连接中 · 等待首帧（合成演示）') : uiText('相机连接中 · 等待首帧');
  if (placeholder) placeholder.textContent = session.mock ? uiText('等待合成演示首帧，不是真机画面…') : uiText('等待板载相机首帧…');
  if (toggle) toggle.textContent = uiText('取消相机连接');
  session.timeout = setTimeout(() => failed(uiText('相机首帧等待超时（10 秒），未确认连接。')), 10000);
  // Continuous MJPEG does not dispatch load consistently across browsers.
  // Intrinsic dimensions become available after a JPEG frame is decoded;
  // Poll decoded dimensions throughout the session: a cleanly ended MJPEG
  // response may reset them to zero without dispatching an error event.
  session.poll = setTimeout(poll, 250);
  const source = apiPath('/sim2real/board-station/camera.mjpeg');
  img.src = source + (session.deviceId ? '?deviceId=' + encodeURIComponent(session.deviceId) : '');
}

async function stationRunCommand(id) {
  const output = $('station-command-output');
  const buttons = document.querySelectorAll('[data-station-command]');
  buttons.forEach((button) => {
    if (button.dataset.stationCommand === id) button.disabled = true;
  });
  stationLog(uiText('执行只读命令：{id}', { id }));
  try {
    const payload = await request(stationDevicePath('/sim2real/board-station/commands'), {
      method: 'POST',
      body: JSON.stringify({ id }),
    });
    if (output) {
      output.hidden = false;
      output.textContent = String(payload?.output ?? uiText('(空输出)'));
    }
    stationLog(uiText('命令完成：{id}', { id }), 'ok');
  } catch (error) {
    if (output) {
      output.hidden = false;
      output.textContent = error instanceof Error ? error.message : uiText('命令执行失败');
    }
    stationLog(uiText('命令失败：{id}', { id }), 'error');
  } finally {
    buttons.forEach((button) => {
      if (button.dataset.stationCommand === id) button.disabled = false;
    });
  }
}

let stationDiscovery = null;
let stationDiscoveryGeneration = 0;

function renderStationConnectionEntry() {
  const { ready, mock, offlineReason } = state.station;
  const device = selectedDevice();
  const isGuest = state.authRequired === true;
  const summary = isGuest ? uiText('游客模式 · 登录后可发现并连接 RDK 板卡。')
    : ready && !mock && (state.station.device || device) ? uiText('已连接设备。')
    : !stationDiscovery ? uiText('正在查找工作区设备…')
      : stationDiscovery.error ? uiText('暂时无法读取全部设备。请刷新列表或查看连接诊断。')
        : stationDiscovery.repairOnly ? uiText('设备已离线。请选择要恢复的设备，点「重新配对」。')
        : stationDiscovery.count ? uiText('找到 {count} 台设备。', { count: stationDiscovery.count })
          : device ? uiText('当前目标尚未连接。可刷新列表或查看连接诊断。')
            : uiText('尚未连接设备。请选择连接方式。');
  const refresh = $('station-device-refresh');
  if (refresh) refresh.hidden = isGuest;
  const status = $('station-device-manager-note');
  if (status && status.textContent !== summary) status.textContent = summary;
  const boardDiagnostic = isGuest ? '' : String(offlineReason || '').trim();
  const rawDiscoveryDiagnostic = isGuest ? '' : String(stationDiscovery?.error || '').trim();
  const discoveryDiagnostic = rawDiscoveryDiagnostic && rawDiscoveryDiagnostic !== boardDiagnostic
    ? rawDiscoveryDiagnostic
    : '';
  const details = $('station-connection-diagnostics');
  if (details) details.hidden = !boardDiagnostic && !discoveryDiagnostic;
  for (const [id, message] of [['station-board-diagnostic', boardDiagnostic],
    ['station-discovery-diagnostic', discoveryDiagnostic]]) {
    const note = $(id);
    if (note) {
      note.hidden = !message;
      note.textContent = message || '';
    }
  }
  const notice = $('station-notice');
  if (notice) {
    notice.hidden = isGuest || !boardDiagnostic;
    notice.textContent = device
      ? uiText('当前目标无法连接。请回到「设备连接」查看状态和诊断。')
      : uiText('请先在「设备连接」选择或添加设备。');
  }
}

async function stationInit() {
  const honestyNote = $('station-honesty-note');
  const generation = ++state.station.healthGeneration;
  const deviceId = String(state.selectedDeviceId || '');
  const current = () => generation === state.station.healthGeneration
    && deviceId === String(state.selectedDeviceId || '');
  state.station.ready = false;
  state.station.mock = false;
  stationSetCamera(false, { silent: true });
  if (honestyNote) honestyNote.hidden = true;
  // First connection must stay usable before a board exists or its health
  // request finishes. These handlers are idempotent; probes only read state.
  wireDeviceManagerEvents();
  wireStationSwitchEvents();
  if (state.authRequired) {
    state.station.offline = false;
    state.station.offlineReason = '';
    stationDiscovery = { count: 0, error: '' };
    const list = $('station-device-list');
    if (list) {
      list.replaceChildren();
      list.hidden = true;
    }
    const stateLine = $('station-switch-state');
    if (stateLine) stateLine.textContent = uiText('游客模式 · 登录后可查看并切换设备开关（急停始终本地保护）');
    const freshness = $('station-freshness');
    if (freshness) freshness.textContent = uiText('登录后连接设备');
    renderStationConnectionEntry();
    return;
  }
  stationDeviceManagerLoad();
  stationSwitchProbe();
  try {
    const health = await request('/sim2real/board-station/health' + (deviceId ? '?deviceId=' + encodeURIComponent(deviceId) : ''));
    if (!current()) return;
    if (health?.available === false || health?.state === 'offline') {
      state.station.ready = false;
      state.station.offline = true;
      state.station.offlineReason = String(health.message || uiText('当前没有可达的实体板卡'));
      state.station.device = health?.device ?? null;
      const fallbackDevice = selectedDevice();
      const deviceName = $('station-device-name');
      const selectedOption = $('device-select')?.selectedOptions?.[0];
      if (deviceName) {
        deviceName.textContent = health?.device?.name
          ? `${health.device.name}（${health.device.id}）`
          : fallbackDevice?.name || fallbackDevice?.id || selectedOption?.textContent || uiText('（未选择）');
      }
      renderStationConnectionEntry();
      if (honestyNote) honestyNote.hidden = true;
      stationLog(uiText('上位机离线：{offlineReason}', { offlineReason: state.station.offlineReason }), 'info');
      return;
    }
    if (health?.ok !== true || !health.agent) throw new Error(uiText('板端健康响应缺少有效 agent 状态'));
    state.station.ready = true;
    state.station.offline = false;
    state.station.offlineReason = '';
    state.station.mock = health?.agent?.mock === true;
    state.station.device = health?.device ?? null;
    renderStationConnectionEntry();
    if (honestyNote) honestyNote.hidden = health?.agent?.mock !== true;
    const deviceName = $('station-device-name');
    if (deviceName) {
      const selectedOption = $('device-select')?.selectedOptions?.[0];
      deviceName.textContent = health?.device?.name
        ? `${health.device.name}（${health.device.id}）`
        : selectedDevice()?.name || selectedDevice()?.id || selectedOption?.textContent || uiText('（未选择）');
    }
    stationLog(
      health?.agent?.mock === true
        ? uiText('已连接本地参考 BoardAgent（模拟数据）')
        : uiText('已连接板端 agent'),
      'ok',
    );
    stationStartStatusStream();
    // 探测受限驱动双开关状态；面板是否可见由真实状态决定，默认隐藏。
    stationProbeDrive();
    // 同样探测策略运行时开关（独立的面板、独立的第三重开关）。
    stationProbePolicy();
  } catch (error) {
    if (!current()) return;
    state.station.ready = false;
    state.station.mock = false;
    if (honestyNote) honestyNote.hidden = true;
    const fallbackDevice = selectedDevice();
    const deviceName = $('station-device-name');
    const selectedOption = $('device-select')?.selectedOptions?.[0];
    if (deviceName) {
      deviceName.textContent = fallbackDevice?.name || fallbackDevice?.id || selectedOption?.textContent || uiText('（未选择）');
    }
    if (state.authRequired || (error instanceof ApiError && error.status === 401)) {
      state.station.offline = false;
      state.station.offlineReason = '';
      renderStationConnectionEntry();
      return;
    }
    state.station.offline = true;
    state.station.offlineReason = error instanceof Error ? error.message : uiText('板端状态不可用');
    renderStationConnectionEntry();
    stationLog(uiText('上位机初始化失败'), 'error');
  }
}

// ---- 设备管理（RDK Studio Local Bridge 优先，SSH 仅作独立部署备用） -------
// 共享 Studio 部署通过浏览器已有会话走 Local Bridge；这里的 SSH 记录仅供
// 服务器与板卡确实网络可达的独立部署使用。

function stationDeviceRow(connection) {
  const tunnelActive = connection.tunnelActive === true;
  const verified = tunnelActive && connection.lastCheckOk === true;
  const item = document.createElement('div');
  item.className = 'station-device-item';
  item.dataset.connectionId = connection.id;
  const lastCheck = connection.lastCheckedAt
    ? `${connection.lastCheckOk === true ? '✓' : '✗'} ${connection.lastCheckMessage}`
    : connection.lastCheckMessage || uiText('SSH 隧道尚未测试（实时遥测可独立在线）');
  item.innerHTML = '\n    <div class="station-device-item-main">\n      <span class="station-device-item-title"></span>\n      <span class="station-device-item-meta"></span>\n    </div>\n    <span class="station-device-badge"></span>\n    <div class="station-device-item-actions">\n      <button class="button station-device-connect" type="button"></button>\n      <button class="button button-quiet" type="button" data-action="deploy-agent">' + uiText('装/升 Agent') + '</button>\n      <button class="button button-quiet" type="button" data-action="remove">' + uiText('移除') + '</button>\n    </div>';
  item.querySelector('.station-device-item-title').textContent =
    `${connection.label || connection.id} · ${connection.username}@${connection.host}`;
  item.querySelector('.station-device-item-meta').textContent =
    uiText('SSH {port} · agent 端口 {agentPort} · {lastCheck}', { port: connection.port, agentPort: connection.agentPort, lastCheck });
  const badge = item.querySelector('.station-device-badge');
  // The station telemetry stream and the SSH tunnel are independent paths:
  // a live board status must not be presented as an SSH connection, and an
  // untested SSH tunnel must not contradict a visible LIVE telemetry card.
  badge.textContent = verified ? uiText('SSH 已验证')
    : connection.lastCheckOk === false ? uiText('SSH 检查失败')
    : tunnelActive ? uiText('SSH 待验证') : uiText('SSH 未连接');
  badge.classList.add(verified ? 'live' : 'down');
  const connectBtn = item.querySelector('.station-device-connect');
  connectBtn.textContent = tunnelActive ? uiText('断开') : uiText('连接');
  connectBtn.dataset.action = tunnelActive ? 'disconnect' : 'connect';
  return item;
}

function stationBridgeAuthLabel(device) {
  if (device.probeOk === true || device.authStatus === 'verified') return uiText('SSH 已验证');
  if (device.authStatus === 'failed') {
    return device.authError ? uiText('SSH 认证失败（{authError}）', { authError: device.authError }) : uiText('SSH 认证失败（请填密码重新生成配对脚本）');
  }
  return uiText('等待验证');
}

function isPrivateOrLocalHost(host) {
  const value = String(host || '').trim().toLowerCase();
  if (!value) return false;
  if (value === 'localhost' || value === '127.0.0.1' || value === '::1' || value.endsWith('.local')) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(value)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(value)) return true;
  const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(value);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  return false;
}

function stationBridgeRow(bridge, device) {
  const item = document.createElement('div');
  item.className = 'station-device-item';
  item.dataset.bridgeDeviceId = device.bridgeDeviceId || device.id || '';
  item.dataset.bridgeId = bridge.bridgeId || '';
  item.dataset.bridgeHost = device.host || '';
  item.dataset.bridgeUser = device.username || 'root';
  item.dataset.bridgePort = String(device.port || 22);
  if (device.bridgeSessionStale === true) item.dataset.bridgeSessionStale = '1';
  const registered = (state.overview?.devices || []).find((candidate) => candidate.bridgeDeviceId && candidate.bridgeDeviceId === device.bridgeDeviceId);
  item.innerHTML = '<div class="station-device-item-main"><span class="station-device-item-title"></span><span class="station-device-item-meta"></span></div><span class="station-device-badge live">' + uiText('Bridge 在线') + '</span><div class="station-device-item-actions"><button class="button station-device-connect" type="button" data-action="bridge-connect"></button></div>';
  item.querySelector('.station-device-item-title').textContent = device.name || device.host || uiText('本地板卡');
  const platformTag = device.boardPlatform ? ` · ${device.boardPlatform}` : '';
  item.querySelector('.station-device-item-meta').textContent = `${device.username || 'root'}@${device.host || uiText('本机网络')} · ${device.transport || 'ssh'}${platformTag} · ${stationBridgeAuthLabel(device)}`;
  const badge = item.querySelector('.station-device-badge');
  if (badge && bridge.provider !== 'studio-desktop' && device.authStatus === 'failed') {
    badge.textContent = uiText('SSH 认证失败');
    badge.classList.remove('live');
    badge.classList.add('down');
  }
  const button = item.querySelector('.station-device-connect');
  if (bridge.provider === 'studio-desktop') {
    const live = device.status === 'connected';
    const badge = item.querySelector('.station-device-badge');
    badge.textContent = live ? uiText('Studio 已连接') : uiText('Studio 离线');
    badge.classList.toggle('live', live);
    badge.classList.toggle('down', !live);
    item.querySelector('.station-device-item-meta').textContent = device.transport === 'studio-relay'
      ? uiText('通过本地 Studio 连接 · {value}', { value: live ? uiText('BoardAgent 待预检') : uiText('请在 Studio 恢复连接') })
      : `${device.username}@${device.host} · ${live ? uiText('复用 Studio SSH；BoardAgent 待预检') : uiText('请在 Studio 恢复连接')}`;
    button.dataset.action = 'bridge-select';
    button.dataset.deviceId = device.platformDeviceId || registered?.id || '';
    button.textContent = uiText('设为目标');
    button.disabled = !live || !button.dataset.deviceId;
    return item;
  }
  const registeredId = device.registeredDeviceId || registered?.id;
  if (registeredId) {
    button.textContent = uiText('已接入 · 设为目标');
    button.dataset.action = 'bridge-select';
    button.dataset.deviceId = registeredId;
    const reconnect = document.createElement('button');
    reconnect.className = 'button button-quiet';
    reconnect.type = 'button';
    reconnect.dataset.action = 'bridge-connect';
    reconnect.textContent = uiText('重新接入');
    item.querySelector('.station-device-item-actions').append(reconnect);
  } else {
    button.textContent = uiText('接入平台');
  }
  return item;
}

async function stationDeviceManagerLoad() {
  if (state.authRequired) return;
  const list = $('station-device-list');
  if (!list) return;
  if (state.authRequired) {
    list.replaceChildren();
    list.hidden = true;
    stationDiscovery = { count: 0, error: '' };
    renderStationConnectionEntry();
    return;
  }
  const generation = ++stationDiscoveryGeneration;
  const [devices, bridge] = await Promise.allSettled([
    request('/sim2real/device-connections'),
    request('/sim2real/local-bridge/status'),
  ]);
  if (generation !== stationDiscoveryGeneration) return;
  if (state.authRequired) {
    list.replaceChildren();
    list.hidden = true;
    stationDiscovery = { count: 0, error: '' };
    renderStationConnectionEntry();
    return;
  }
  const payload = devices.status === 'fulfilled' ? devices.value : null;
  const bridgeStatus = bridge.status === 'fulfilled' ? bridge.value : null;
  const connections = Array.isArray(payload?.connections) ? payload.connections : [];
  const errors = [...new Set(
    [devices, bridge]
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason instanceof Error ? result.reason.message : uiText('设备状态不可用'))
      .filter(Boolean),
  )];
  list.replaceChildren();
  const bridges = Array.isArray(bridgeStatus?.bridges) ? bridgeStatus.bridges : [];
  const bridgeDevices = bridges.flatMap((bridge) => bridge.online !== false ? (bridge.devices || []).map((device) => ({ bridge, device })) : []);
  const liveDeviceIds = new Set(bridgeDevices.map(({ device }) => device.bridgeDeviceId || device.id));
  const studioDevices = Array.isArray(payload?.studioDevices) ? payload.studioDevices : [];
  const registeredDevices = studioDevices.filter((device) =>
    device.provider === 'studio-local-bridge' && device.bridgeId !== 'studio-desktop-relay' &&
    !liveDeviceIds.has(device.bridgeDeviceId));
  for (const { bridge, device } of bridgeDevices) list.append(stationBridgeRow(bridge, device));
  for (const device of registeredDevices) {
    const row = stationBridgeRow({ bridgeId: device.bridgeId }, device);
    row.dataset.bridgeOffline = '1';
    const badge = row.querySelector('.station-device-badge');
    badge.textContent = uiText('离线');
    badge.classList.replace('live', 'down');
    row.querySelector('.station-device-item-meta').textContent =
      `${device.username || 'root'}@${device.host || uiText('本机网络')}`;
    const button = row.querySelector('.station-device-connect');
    button.dataset.action = 'bridge-select';
    button.dataset.deviceId = device.id;
    button.textContent = uiText('设为目标');
    button.classList.add('button-quiet');
    row.querySelector('[data-action="bridge-connect"]')?.remove();
    if (device.host) {
      const repair = document.createElement('button');
      repair.className = 'button button-ghost';
      repair.type = 'button';
      repair.dataset.action = 'bridge-repair';
      repair.textContent = uiText('重新配对');
      row.querySelector('.station-device-item-actions').prepend(repair);
    }
    list.append(row);
  }
  if (bridgeStatus?.provider === 'studio-desktop' && bridgeStatus.state !== 'ready') {
    const hint = document.createElement('span');
    hint.className = 'station-topic-empty';
    hint.textContent = bridgeStatus.code === 'STUDIO_DESKTOP_UPGRADE_REQUIRED'
      ? uiText('当前 Studio 尚不支持设备共享，请更新宿主后重试。')
      : bridgeStatus.code === 'STUDIO_DESKTOP_AUTH_REQUIRED' || bridgeStatus.state === 'awaiting-host'
        ? uiText('请在 Studio 启用并重连插件；若宿主未提供设备共享能力，请更新支持该能力的 Studio。')
        : uiText('暂时无法连接 Studio 设备桥，请确认 Studio 正在运行，并检查本机连接后重试。');
    list.append(hint);
  }
  for (const connection of connections) list.append(stationDeviceRow(connection));
  const count = connections.length + bridgeDevices.length + registeredDevices.length;
  list.hidden = !list.childElementCount;
  const repairOnly = count > 0 && registeredDevices.length === count && registeredDevices.every(d => d.host);
  stationDiscovery = { count, repairOnly, error: errors.join(' · ') };
  renderStationConnectionEntry();
  if (bridgeDevices.length) stationLog(uiText('已发现 {bridgeDevicesLength} 台本地 Bridge 设备，可直接连接', { bridgeDevicesLength: bridgeDevices.length }), 'ok');
  stationBridgePollResume();
  // The software workflow remains usable without a board. This manager is
  // only a hardware discovery surface, so an SSH failure must not block the
  // Bridge poll or the simulation/training paths.
  stationSwitchBoardProbe();
}

// The Bridge discovery poll only runs while the station view is visible:
// entering the view (via syncScopedPolls) or the device manager refresh
// re-arms it; leaving the view or hiding the tab clears the timer.
const stationBridgePoll = createScopedPoll({
  name: 'station-bridge',
  views: ['station'],
  nextDelay: 3000,
  tick: stationDeviceManagerLoad,
});

function stationBridgePollResume() {
  if (state.authRequired) {
    stationBridgePoll.leave();
    return;
  }
  stationBridgePoll.rearm();
}

function devicePairingHint(message) {
  const text = String(message || '');
  if (/ECONNREFUSED|连接被拒绝|refused/i.test(text)) {
    return uiText('板卡端口不通：确认板卡已开机联网，且 IP 与 SSH 端口填写正确。');
  }
  if (/ETIMEDOUT|timed? ?out|超时|code=null|signal=/i.test(text)) {
    return uiText('服务器直连超时或被中断：若板卡通过 Type-C（如 192.168.127.10）或局域网接在您本机电脑上，云端服务器无法直接访问该 IP，请改点「生成配对脚本（推荐）」并在本机电脑终端运行 Local Bridge。');
  }
  if (/ENOTFOUND|getaddrinfo|not known|无法解析/i.test(text)) {
    return uiText('主机名无法解析：改用板卡的 IP 地址再试一次。');
  }
  if (/authentication|password|Permission denied|密码|认证/i.test(text)) {
    return uiText('SSH 认证失败：「添加直连设备」仅使用服务端免密 SSH 密钥，不会读取密码框；需要用密码连接本机/内网板卡请点「生成配对脚本（推荐）」。');
  }
  if (/agent/i.test(text)) {
    return uiText('板端 BoardAgent 未就绪：请先在板卡上确认 rdk-board-agent（19100 端口）已启动后再重试。');
  }
  if (/studio|bridge|桥/i.test(text)) {
    return uiText('暂时无法生成配对脚本：请确认已登录 RDK Studio 同账号；独立局域网部署也可改用「添加直连设备」。');
  }
  return uiText('{value}（可重试一次；本机 Type-C / 内网板卡请优先使用「生成配对脚本（推荐）」。）', { value: text || uiText('未知错误') });
}

function showPairingHint(text) {
  const hint = $('station-device-pairing-hint');
  if (!hint) return;
  hint.textContent = text;
  hint.removeAttribute('hidden');
}

function wireDeviceManagerEvents() {
  if (state.station.deviceManagerWired) return;
  state.station.deviceManagerWired = true;
  $('station-device-refresh')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    setText('station-device-manager-note', uiText('正在刷新设备列表…'));
    try { await stationDeviceManagerLoad(); }
    finally { button.disabled = false; }
  });
  $('station-device-add-btn')?.addEventListener('click', async () => {
    const host = String($('station-device-host')?.value || '').trim();
    const username = String($('station-device-user')?.value || 'root').trim();
    const password = String($('station-device-password')?.value || '');
    const port = Number($('station-device-port')?.value || 22);
    const label = String($('station-device-label')?.value || '').trim();
    const profile = String($('station-device-profile')?.value || 'custom');
    const transport = 'ssh';
    if (!host) {
      showPairingHint(uiText('请填写板卡 IP 或主机名。'));
      $('station-device-host')?.focus();
      return;
    }
    try {
      const created = await request('/sim2real/device-connections', {
        method: 'POST',
        body: JSON.stringify({ host, username, port, label, profile, transport }),
      });
      stationLog(uiText('已添加 SSH 备用设备 {value}，仅在服务器可达板卡时使用', { value: created?.connection?.label || host }), 'ok');
      const localOrPasswordHint = password || isPrivateOrLocalHost(host)
        ? uiText('设备已添加（仅限服务器直连且免密 SSH，不使用密码框）。若 {host} 是插在您本机电脑上的 Type-C / 局域网板卡，云端服务器无法直连，请改点「生成配对脚本（推荐）」在本机电脑终端启动 Local Bridge。', { host })
        : uiText('设备已添加。请在设备列表点击「连接」，验证板卡是否可达。');
      showPairingHint(localOrPasswordHint);
      try {
        localStorage.setItem(
          `rdk-device-profile:${created?.connection?.id || host}`,
          JSON.stringify({ profile, transport }),
        );
      } catch {
        // Preference caching only; a blocked/full localStorage must not fail the add.
      }
      $('station-device-host').value = '';
      await stationDeviceManagerLoad();
    } catch (error) {
      const hint = devicePairingHint(error instanceof Error ? error.message : uiText('未知错误'));
      showPairingHint(uiText('添加设备失败。{hint}', { hint }));
      stationLog(uiText('添加失败：{hint}', { hint }), 'error');
    }
  });
  $('station-device-script-btn')?.addEventListener('click', async () => {
    const host = String($('station-device-host')?.value || '').trim();
    const user = String($('station-device-user')?.value || 'root').trim() || 'root';
    const password = String($('station-device-password')?.value || '');
    const port = Number($('station-device-port')?.value || 22);
    if (!host) {
      showPairingHint(uiText('生成脚本前请填写板卡 IP 或主机名。'));
      $('station-device-host')?.focus();
      return;
    }
    let script;
    try {
      // The Studio host exposes the shared Local Bridge protocol under its
      // mounted API path; the Sim2Real UI owns the flow and never redirects.
      const pairing = await request('/sim2real/local-bridge/pairing-code', { method: 'POST', body: JSON.stringify({ host, sshUser: user, sshPort: port, ...(password ? { sshPassword: password } : {}) }) });
      if (!pairing.command) throw new Error(pairing.message || uiText('无法生成连接命令，请先登录。'));
      script = pairing.oneliner || pairing.command;
    } catch (error) {
      const raw = error instanceof Error ? error.message : uiText('无法生成连接命令，请先登录。');
      showPairingHint(uiText('生成配对脚本失败。 {value}', { value: devicePairingHint(raw) }));
      showToast(raw, 'error');
      return;
    }
    const output = $('station-connect-script');
    const text = $('station-connect-script-text');
    if (text) text.value = script;
    output?.removeAttribute('hidden');
    showPairingHint(uiText('脚本已生成。请粘贴到能访问板卡的本机电脑终端（Mac / Linux / WSL，需 Node.js 22+）运行一次，约 3 秒后设备会变为「Bridge 在线」并与 RDK Studio 网页版联动。'));
    try { await navigator.clipboard?.writeText(script); showToast(uiText('连接脚本已生成并复制。'), 'success'); } catch { showToast(uiText('连接脚本已生成，请手动复制。'), 'normal'); }
  });
  $('station-connect-script-copy')?.addEventListener('click', async () => {
    const text = $('station-connect-script-text');
    if (!text) return;
    try { await navigator.clipboard.writeText(text.value); showToast(uiText('脚本已复制。'), 'success'); } catch { text.select(); document.execCommand('copy'); showToast(uiText('脚本已复制。'), 'success'); }
  });
  $('station-device-list')?.addEventListener('click', async (event) => {
    const button = event.target instanceof Element ? event.target.closest('button') : null;
    if (!button) return;
    const item = button.closest('.station-device-item');
    const connectionId = item?.dataset?.connectionId;
    const action = button.dataset.action;
    if (action === 'bridge-repair') {
      const host = item?.dataset?.bridgeHost || '';
      const user = item?.dataset?.bridgeUser || 'root';
      const port = item?.dataset?.bridgePort || '22';
      const addressDetails = $('station-address-entry');
      if (addressDetails) addressDetails.open = true;
      if ($('station-device-host') && host) $('station-device-host').value = host;
      if ($('station-device-user')) $('station-device-user').value = user;
      if ($('station-device-port')) $('station-device-port').value = port;
      showPairingHint(uiText('已填入 {user}@{value} 和端口 {port}。输入 SSH 密码，生成配对脚本并在本机电脑终端运行。', { value: host || uiText('板卡地址'), user, port }));
      addressDetails?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      $('station-device-password')?.focus();
      return;
    }
    if (action === 'bridge-connect') {
      button.disabled = true;
      button.textContent = uiText('接入中…');
      showToast(uiText('正在把这块板卡接入 Sim2Real，请稍候…'), 'normal');
      try {
        stationLog(uiText('正在把本地 Bridge 设备接入 Sim2Real…'));
        const bridgeDeviceId = item?.dataset?.bridgeDeviceId;
        const bridgeId = item?.dataset?.bridgeId;
        const result = await request(`/sim2real/local-bridge/devices/${encodeURIComponent(bridgeDeviceId)}/connect`, { method: 'POST', body: JSON.stringify({ bridgeId }) });
        const payload = result || {};
        if (!result.ok) throw new Error(payload.message || uiText('Bridge 设备连接失败'));
        if (payload.device?.id) {
          selectStationDevice(payload.device.id);
          saveWorkspaceContext();
        }
        stationLog(uiText('Bridge 设备已连接，目标设备列表已更新。'), 'ok');
        showToast(uiText('设备已接入 Sim2Real，可以进行预检。'), 'success');
        await loadOverview({ quiet: true });
        stationInit();
      } catch (error) {
        const message = error instanceof Error ? error.message : uiText('Bridge 设备连接失败');
        stationLog(message, 'error');
        showPairingHint(message);
        showToast(message, 'error');
      }
      finally { button.disabled = false; await stationDeviceManagerLoad(); }
      return;
    }
    if (action === 'bridge-select') {
      if (item?.dataset?.bridgeSessionStale === '1' && item?.dataset?.bridgeDeviceId) {
        button.disabled = true;
        try {
          const result = await request(`/sim2real/local-bridge/devices/${encodeURIComponent(item.dataset.bridgeDeviceId)}/connect`, {
            method: 'POST',
            body: JSON.stringify({ bridgeId: item.dataset.bridgeId || undefined }),
          });
          if (result?.device?.id) selectStationDevice(result.device.id);
          else selectStationDevice(button.dataset.deviceId || '');
          saveWorkspaceContext();
          await loadOverview({ quiet: true });
          stationInit();
          renderAll();
          showToast(uiText('已同步最新 Bridge 会话并设为目标设备。'), 'success');
        } catch (error) {
          const message = error instanceof Error ? error.message : uiText('同步 Bridge 会话失败');
          stationLog(message, 'error');
          showPairingHint(message);
          showToast(message, 'error');
        } finally {
          button.disabled = false;
          await stationDeviceManagerLoad();
        }
        return;
      }
      selectStationDevice(button.dataset.deviceId || '');
      saveWorkspaceContext();
      renderAll();
      if (item?.dataset?.bridgeOffline === '1') {
        showToast(uiText('已设为目标，但当前 Local Bridge 离线：请点「重新配对」在本机电脑终端启动 Bridge。'), 'normal');
      } else {
        showToast(uiText('已选择目标设备；现在可继续做预检或部署。'), 'success');
      }
      button.disabled = false;
      return;
    }
    if (!connectionId || !action) return;
    button.disabled = true;
    try {
      if (action === 'connect') {
        stationLog(uiText('正在建立 SSH 隧道并探测板端 agent…'));
        const result = await request(`/sim2real/device-connections/${encodeURIComponent(connectionId)}/connect`, {
          method: 'POST',
        });
        const probe = result?.probe;
        stationLog(
          probe?.ok === true
            ? uiText('已连接{value}：{value2}', { value: result?.probe?.agentInfo?.boardModel ? `（${probe.agentInfo.boardModel}）` : '', value2: probe.message || uiText('连接正常') })
            : uiText('连接失败：{value}', { value: probe?.message || uiText('未知错误') }),
          probe?.ok === true ? 'ok' : 'error',
        );
        // 隧道改变 boardAgentUrl 的解析结果：重新初始化上位机全部数据面。
        stationInit();
      } else if (action === 'deploy-agent') {
        const deviceTitle =
          item.querySelector('.station-device-item-title')?.textContent || connectionId;
        const approved = await confirmAction({
          title: uiText('一键安装 / 升级板端 Agent'),
          note: uiText('通过 SSH 为 {deviceTitle} 安装或原子更新 rdk-board-agent（内置免 onnxruntime 纯 NumPy 50Hz 推理引擎，不会覆盖已有的 agent.env 开关），完成后自动重连隧道。', { deviceTitle }),
          approveLabel: uiText('安装 / 升级并重连'),
        });
        if (!approved) {
          button.disabled = false;
          return;
        }
        stationLog(uiText('正在为 {deviceTitle} 一键安装/升级板端 rdk-board-agent…', { deviceTitle }));
        showToast(uiText('正在通过 SSH 安装/升级板端 Agent，请稍候…'), 'normal');
        const result = await request(
          `/sim2real/device-connections/${encodeURIComponent(connectionId)}/deploy-agent`,
          {
            method: 'POST',
            body: JSON.stringify({ confirm: true }),
          },
        );
        stationLog(
          uiText('板端 Agent 已更新并重启（{value}）{value2}', { value: result?.profile || 'default', value2: result?.probe?.ok ? uiText('，隧道已重新验证在线') : '' }),
          'ok',
        );
        showToast(uiText('板端 Agent 已安装/升级并重新连接。'), 'success');
        stationInit();
      } else if (action === 'disconnect') {
        await request(`/sim2real/device-connections/${encodeURIComponent(connectionId)}/disconnect`, {
          method: 'POST',
        });
        stationLog(uiText('隧道已断开，恢复默认 agent 目标'));
        stationInit();
      } else if (action === 'remove') {
        const approved = await confirmAction({
          title: uiText('移除设备'),
          note: uiText('移除设备 {value}？隧道会一并断开。', { value: item.querySelector('.station-device-item-title')?.textContent || connectionId }),
          approveLabel: uiText('移除设备'),
        });
        if (!approved) {
          button.disabled = false;
          return;
        }
        await request(`/sim2real/device-connections/${encodeURIComponent(connectionId)}`, {
          method: 'DELETE',
        });
        stationLog(uiText('设备已移除'));
        stationInit();
      }
    } catch (error) {
      const raw = error instanceof Error ? error.message : uiText('未知错误');
      stationLog(uiText('操作失败：{raw}', { raw }), 'error');
      if (action === 'connect') {
        const hint = devicePairingHint(raw);
        showPairingHint(hint);
        showToast(hint, 'error');
      } else if (action === 'deploy-agent') {
        const oneLine =
          error && typeof error === 'object' && typeof error.payload?.oneLineCommand === 'string'
            ? error.payload.oneLineCommand
            : '';
        const studioDirect =
          error && typeof error === 'object' && error.payload?.studioDirectInstallSupported === true;
        if (oneLine) {
          const output = $('station-connect-script');
          const scriptText = $('station-connect-script-text');
          if (scriptText) scriptText.value = oneLine;
          output?.removeAttribute('hidden');
          showPairingHint(
            studioDirect
              ? uiText('{raw} 推荐直接在 RDK Studio 内连板后说“帮我安装板端 Agent”（自动上传离线安装包并一键启服验活，无需源码仓库）；也可复制下方局域网脚本到本机终端执行。', { raw })
              : uiText('{raw} 已在下方生成同局域网一键安装/升级命令，复制到本机终端运行一次即可完成。', { raw }),
          );
        } else {
          showPairingHint(raw);
        }
        showToast(raw, 'error');
      }
    } finally {
      button.disabled = false;
      await stationDeviceManagerLoad();
    }
  });
}

// ---- 运动开关（平台侧持久覆盖 + 板端 /v1/config 代理） -------------------

function setSwitchButton(button, enabled) {
  if (!button) return;
  button.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  // 板端按钮保留“驱动/策略”标签；平台按钮显示开关语义。
  if (!button.hasAttribute('data-board-switch')) button.textContent = enabled ? uiText('已开启') : uiText('开启');
}

async function stationSwitchProbe() {
  if (state.authRequired) {
    const stateLine = $('station-switch-state');
    if (stateLine) stateLine.textContent = uiText('游客模式 · 登录后可查看并切换设备开关');
    return;
  }
  try {
    const payload = await request('/sim2real/board-station/switches');
    setSwitchButton($('station-switch-drive'), payload?.drive === true);
    setSwitchButton($('station-switch-policy'), payload?.policy === true);
  } catch (error) {
    const stateLine = $('station-switch-state');
    if (stateLine) {
      stateLine.textContent = state.authRequired || (error instanceof ApiError && error.status === 401)
        ? uiText('游客模式 · 登录后可查看并切换设备开关')
        : uiText('平台开关状态读取失败（不影响急停）');
    }
  }
  // 板端开关行：有活跃隧道才显示。
  stationSwitchBoardProbe();
}

async function stationSwitchBoardProbe() {
  if (state.authRequired) return;
  const row = $('station-switch-board-row');
  if (!row || state.authRequired) return;
  // 找第一个隧道活跃的连接。
  let active;
  try {
    const payload = await request('/sim2real/device-connections');
    active = (payload?.connections || []).find((item) => item.tunnelActive === true) || null;
  } catch {
    active = null;
  }
  if (!active) {
    row.hidden = true;
    setSwitchButton($('station-switch-board-drive'), false);
    setSwitchButton($('station-switch-board-policy'), false);
    return;
  }
  row.hidden = false;
  $('station-switch-board-name')?.setAttribute(
    'data-connection-id',
    String(active.id || ''),
  );
  $('station-switch-board-sub').textContent =
    uiText('{value} · 写板端 env 并重启 agent（约 2 秒生效）', { value: active.label || active.host });
  try {
    const config = await request(`/sim2real/device-connections/${encodeURIComponent(active.id)}/config`);
    const switches = config?.config?.switches || {};
    setSwitchButton(
      $('station-switch-board-drive'),
      switches.RDK_SIM2REAL_BOARD_AGENT_ENABLE_DRIVE === true,
    );
    setSwitchButton(
      $('station-switch-board-policy'),
      switches.RDK_SIM2REAL_BOARD_AGENT_ENABLE_POLICY === true,
    );
  } catch (error) {
    $('station-switch-board-sub').textContent = uiText('板端开关状态不可达：{value}', { value: error instanceof Error ? error.message : uiText('agent 版本过旧（无 /v1/config）') });
  }
}

function wireStationSwitchEvents() {
  if (state.station.switchWired) return;
  state.station.switchWired = true;
  const stateLine = $('station-switch-state');
  const setLine = (text) => { if (stateLine) stateLine.textContent = text; };

  const platformToggle = async (name, next) => {
    if (next) {
      const confirmed = await confirmAction({
        title: uiText('开启平台运动开关'),
        note: uiText('开启平台运动开关前请确认：操作者在机器人旁、场地已清空、急停随时可用。\n（板端开关仍需单独开启才会真正运动）'),
        approveLabel: uiText('开启开关'),
      });
      if (!confirmed) return null;
    }
    await request('/sim2real/board-station/switches', {
      method: 'PUT',
      body: JSON.stringify(next ? { [name]: true, confirm: true } : { [name]: false }),
    });
    setLine(next ? uiText('平台 {name} 开关已开启（持久化保存）', { name }) : uiText('平台 {name} 开关已关闭', { name }));
    stationSwitchProbe();
    stationProbeDrive();
    stationProbePolicy();
    return true;
  };

  $('station-switch-drive')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const next = button.getAttribute('aria-pressed') !== 'true';
    button.disabled = true;
    try { await platformToggle('drive', next); }
    catch (error) { setLine(uiText('切换失败：{value}', { value: error instanceof Error ? error.message : uiText('未知错误') })); }
    finally { button.disabled = false; }
  });
  $('station-switch-policy')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const next = button.getAttribute('aria-pressed') !== 'true';
    button.disabled = true;
    try { await platformToggle('policy', next); }
    catch (error) { setLine(uiText('切换失败：{value}', { value: error instanceof Error ? error.message : uiText('未知错误') })); }
    finally { button.disabled = false; }
  });

  const boardToggle = async (event) => {
    const button = event.currentTarget;
    const flag = button.dataset.boardSwitch;
    const next = button.getAttribute('aria-pressed') !== 'true';
    const connectionId = $('station-switch-board-name')?.getAttribute('data-connection-id');
    if (!connectionId || !flag) return;
    if (next) {
      const confirmed = await confirmAction({
        title: uiText('修改板端运动开关'),
        note: uiText('即将修改板端运动开关并重启板端 agent（约 2 秒，期间遥测短暂中断）。\n请再次确认操作者在场、场地清空。'),
        approveLabel: uiText('写入并重启'),
      });
      if (!confirmed) return;
    }
    button.disabled = true;
    setLine(uiText('正在写入板端配置并重启 agent…'));
    try {
      await request(`/sim2real/device-connections/${encodeURIComponent(connectionId)}/config`, {
        method: 'POST',
        body: JSON.stringify({ switches: { [flag]: next } }),
      });
      // agent 重启需要几秒：延迟后重读真实状态。
      await new Promise((resolve) => setTimeout(resolve, 3000));
      setLine(next ? uiText('板端开关已开启（agent 已重启）') : uiText('板端开关已关闭（agent 已重启）'));
      await stationSwitchBoardProbe();
      stationProbeDrive();
      stationProbePolicy();
      stationInit();
    } catch (error) {
      setLine(uiText('板端开关修改失败：{value}', { value: error instanceof Error ? error.message : uiText('未知错误') }));
      await stationSwitchBoardProbe();
    } finally {
      button.disabled = false;
    }
  };
  $('station-switch-board-drive')?.addEventListener('click', boardToggle);
  $('station-switch-board-policy')?.addEventListener('click', boardToggle);
}

function stationTeardown() {
  state.station.healthGeneration += 1;
  stationStopStatusStream();
  stationClearStreamReconnect();
  state.station.streamReconnectAttempts = 0;
  stationSetCamera(false);
}

function wireStationEvents() {
  syncStationDeviceForm();
  document.querySelectorAll('[data-station-command]').forEach((button) => {
    button.addEventListener('click', () => stationRunCommand(button.dataset.stationCommand));
  });
  $('station-camera-toggle')?.addEventListener('click', () => {
    stationSetCamera(!state.station.cameraOn);
  });
  // 运动滑条的实时读数；急停不设任何前置条件。
  $('station-drive-speed')?.addEventListener('input', (event) => {
    const value = Number(event.target.value);
    setText('station-drive-speed-out', `${value >= 0 ? '+' : ''}${value.toFixed(2)} m/s`);
  });
  $('station-drive-omega')?.addEventListener('input', (event) => {
    setText('station-drive-omega-out', `${Number(event.target.value).toFixed(1)} rad/s`);
  });
  $('station-drive-duration')?.addEventListener('input', (event) => {
    setText('station-drive-duration-out', `${Number(event.target.value).toFixed(1)} s`);
  });
  $('station-drive-go')?.addEventListener('click', () => {
    void stationSendDrive();
  });
  $('station-drive-stop')?.addEventListener('click', () => {
    void stationEmergencyStop();
  });
  // 策略面板：staging（产物→板端 policies/，只落盘不加载）→ 手动加载 → 启动（含确认）
  // /停止/清故障；停止同样无任何前置条件。staging 与加载是两个显式动作。
  $('station-policy-stage-btn')?.addEventListener('click', () => {
    void stationPolicyStage();
  });
  $('station-policy-load')?.addEventListener('click', () => {
    void stationPolicyLoad();
  });
  $('station-policy-start')?.addEventListener('click', () => {
    void stationPolicyStart();
  });
  $('station-policy-stop')?.addEventListener('click', () => {
    void stationPolicyStop();
  });
  $('station-policy-reset')?.addEventListener('click', () => {
    void stationPolicyReset();
  });
  $('station-policy-direction')?.addEventListener('input', (event) => {
    const value = Number(event.target.value);
    setText('station-policy-direction-out', `${value >= 0 ? '+' : ''}${value.toFixed(1)}`);
  });
  wireStationFloatStop();
  // 空格键 = 急停（focus 不在输入控件时）。不限制在 station 页：机器人在动时，
  // 操作者在任何页面（评测页看遥测对照时也一样）都必须能一按就停。
  document.addEventListener('keydown', (event) => {
    const target = event.target;
    const inControl =
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement;
    if (event.code === 'Space' && !inControl) {
      event.preventDefault();
      void stationEmergencyStop();
    }
  });
  $('station-log-clear')?.addEventListener('click', () => {
    state.station.log = [];
    $('station-log-list')?.replaceChildren();
  });
  window.addEventListener('pagehide', stationTeardown);
  document.addEventListener('visibilitychange', () => {
    // 切走标签页时停止流与重连；切回时立即重连，避免后台空转和恢复延迟。
    if (document.visibilityState === 'hidden') {
      stationTeardown();
    } else if (state.station.ready) {
      stationStartStatusStream();
    }
  });
}


// ---- Platform configuration (admin only) ----
// The admin view is hidden until the server confirms the account is listed in
// RDK_SIM2REAL_ADMIN_ACCOUNTS; the probe never touches the auth gate, so a
// visitor in guest mode stays in guest mode.
async function probePlatformAdmin() {
  if (state.platformConfigProbed) return;
  state.platformConfigProbed = true;
  try {
    const response = await fetch(apiPath('/v1/duck/admin/platform-config'), {
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    });
    if (response.status !== 200) {
      setPlatformAdmin(false);
      return;
    }
    setPlatformAdmin(true, await response.json());
  } catch {
    setPlatformAdmin(false);
  }
}

async function loadPlatformConfig() {
  const badge = $('platform-config-state');
  if (badge) {
    badge.textContent = uiText('读取中');
    badge.className = 'state-badge state-neutral';
  }
  try {
    const payload = await request('/v1/duck/admin/platform-config');
    setPlatformAdmin(true, payload);
    renderPlatformConfig();
  } catch (error) {
    if (error instanceof ApiError && error.status === 403) setPlatformAdmin(false);
    else if (badge) {
      badge.textContent = uiText('读取失败');
      badge.className = 'state-badge state-error';
    }
    if (error instanceof ApiError && error.status !== 403) showToast(error.message, 'error');
  }
}

function setPlatformAdmin(admin, config = null) {
  state.platformAdmin = admin;
  if (config) state.platformConfig = config;
  for (const nav of [$('nav-admin'), $('top-menu-admin')]) {
    if (nav) nav.hidden = !admin;
  }
  if (!admin) return;
  if (document.body.dataset.activeView === 'admin') {
    if (config) renderPlatformConfig();
    return;
  }
  // The boot restore ran before this probe resolved and fell back to the
  // overview; honour an #admin deep link once the gate is known.
  if (parseHashLocation().view === 'admin') setView('admin', { updateHash: false, focus: false });
}

function platformConfigField(key) {
  return (state.platformConfig?.fields || []).find((field) => field.key === key) || null;
}

const PLATFORM_CONFIG_SOURCE_LABEL = { override: uiText('后台配置'), env: uiText('服务器环境'), default: uiText('默认值') };

// The admin form is built with DOM nodes (textContent / properties) rather than
// HTML templates: every label, value and option comes from the server registry.
function platformConfigControl(field, id) {
  if (field.kind === 'boolean') {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = field.value === '1';
    return platformConfigControlAttributes(input, field, id);
  }
  if (field.kind === 'choice') {
    const select = document.createElement('select');
    for (const option of field.options || []) {
      const element = document.createElement('option');
      element.value = option.value;
      element.textContent = option.label;
      element.selected = option.value === field.value;
      select.append(element);
    }
    return platformConfigControlAttributes(select, field, id);
  }
  const input = document.createElement('input');
  if (field.kind === 'secret') {
    input.type = 'password';
    input.autocomplete = 'off';
    input.placeholder = field.configured ? uiText('已配置，留空保留') : uiText('未配置');
  } else {
    input.value = field.value;
    if (field.kind === 'integer') input.inputMode = 'numeric';
  }
  return platformConfigControlAttributes(input, field, id);
}

function platformConfigControlAttributes(control, field, id) {
  control.id = id;
  control.dataset.platformKey = field.key;
  return control;
}

function platformConfigFieldElement(field) {
  const id = `platform-config-${field.key}`;
  const wrapper = document.createElement('div');
  wrapper.className = 'platform-config-field';
  const label = document.createElement('label');
  label.className = 'field-label';
  label.htmlFor = id;
  label.textContent =
    field.kind === 'integer' && field.unit ? `${field.label}（${field.unit}）` : field.label;
  const description = document.createElement('p');
  description.className = 'small-note';
  description.textContent = field.description;
  const source = document.createElement('div');
  source.className = 'small-note platform-config-source';
  const sourceText = document.createElement('span');
  const range =
    field.kind === 'integer'
      ? uiText(' · 范围 {value}–{value2}{value3}', { value: Number(field.min), value2: Number(field.max), value3: field.unit ? ` ${field.unit}` : '' })
      : '';
  sourceText.textContent = uiText('来源：{value}{range}', { value: PLATFORM_CONFIG_SOURCE_LABEL[field.source] || field.source, range });
  source.append(sourceText);
  if (field.source === 'override') {
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'button button-quiet button-small platform-config-reset';
    reset.dataset.platformReset = field.key;
    reset.textContent = uiText('恢复默认');
    source.append(reset);
  }
  wrapper.append(label, platformConfigControl(field, id), description, source);
  return wrapper;
}

function renderPlatformConfigGroup(group, fields) {
  const panel = document.createElement('section');
  panel.className = 'sim-context-panel';
  const heading = document.createElement('h3');
  heading.className = 'field-label';
  heading.id = `platform-config-group-${group.id}`;
  heading.textContent = group.label;
  panel.setAttribute('aria-labelledby', heading.id);
  const description = document.createElement('p');
  description.className = 'small-note';
  description.textContent = group.description;
  const grid = document.createElement('div');
  grid.className = 'platform-config-grid';
  grid.append(...fields.map(platformConfigFieldElement));
  panel.append(heading, description, grid);
  return panel;
}

function platformConfigReadOnlyGroupElement(group) {
  const wrapper = document.createElement('div');
  wrapper.className = 'platform-config-readonly-group';
  const heading = document.createElement('h3');
  heading.className = 'field-label';
  heading.textContent = group.category;
  const list = document.createElement('dl');
  list.className = 'platform-config-readonly';
  for (const item of group.items) {
    const term = document.createElement('dt');
    term.textContent = item.label;
    const detail = document.createElement('dd');
    detail.textContent = item.secret
      ? item.configured
        ? uiText('已配置（不回显）')
        : uiText('未配置')
      : item.value || '—';
    if (item.note) {
      const note = document.createElement('span');
      note.className = 'small-note';
      note.textContent = item.note;
      detail.append(note);
    }
    list.append(term, detail);
  }
  wrapper.append(heading, list);
  return wrapper;
}

function platformConfigAuditElement(entry) {
  const item = document.createElement('li');
  const time = document.createElement('strong');
  time.textContent = formatDate(entry.at);
  item.append(time, ` · ${entry.by}`);
  if (entry.changes.length) {
    const list = document.createElement('ul');
    for (const change of entry.changes) {
      const field = platformConfigField(change.key);
      const line = document.createElement('li');
      line.textContent = `${field ? field.label : change.key}${
        field ? `（${change.key}）` : ''
      }：${change.before} → ${change.after}`;
      list.append(line);
    }
    item.append(list);
  }
  return item;
}

function renderPlatformConfig() {
  const config = state.platformConfig;
  if (!config) return;
  const badge = $('platform-config-state');
  if (badge) {
    const overrides = config.fields.filter((field) => field.source === 'override').length;
    badge.textContent = overrides ? uiText('已加载 · 后台覆盖 {overrides} 项', { overrides }) : uiText('已加载');
    badge.className = 'state-badge state-ok';
  }
  const groups = $('platform-config-groups');
  if (groups) {
    groups.innerHTML = '';
    for (const group of config.groups || []) {
      const fields = config.fields.filter(
        (field) => field.group === group.id && field.kind !== 'pool',
      );
      if (fields.length) groups.append(renderPlatformConfigGroup(group, fields));
    }
  }
  renderPlatformConfigPool(config.pool || []);
  const legacy = $('platform-config-legacy');
  if (legacy) {
    const name = platformConfigField('RDK_SIM2REAL_SHARED_GPU_NAME');
    const url = platformConfigField('RDK_SIM2REAL_SHARED_GPU_URL');
    const token = platformConfigField('RDK_SIM2REAL_SHARED_GPU_TOKEN');
    legacy.innerHTML =
      `<div><label class="field-label" for="platform-config-legacy-name">${escapeHtml(name?.label || uiText('名称'))}</label>` +
      `<input id="platform-config-legacy-name" value="${escapeHtml(config.legacySharedGpu.name)}" /></div>` +
      `<div><label class="field-label" for="platform-config-legacy-url">${escapeHtml(url?.label || uiText('地址'))}</label>` +
      `<input id="platform-config-legacy-url" value="${escapeHtml(config.legacySharedGpu.url)}" /></div>` +
      `<div><label class="field-label" for="platform-config-legacy-token">${escapeHtml(token?.label || uiText('令牌'))}</label>` +
      `<input id="platform-config-legacy-token" type="password" autocomplete="off" placeholder="${
        config.legacySharedGpu.tokenConfigured ? uiText('已配置，留空保留') : uiText('未配置')
      }" /></div>`;
  }
  const readOnly = $('platform-config-readonly');
  if (readOnly) {
    const categories = [];
    for (const item of config.readOnly) {
      let group = categories.find((entry) => entry.category === item.category);
      if (!group) categories.push((group = { category: item.category, items: [] }));
      group.items.push(item);
    }
    readOnly.replaceChildren(...categories.map(platformConfigReadOnlyGroupElement));
  }
  const audit = $('platform-config-audit');
  if (audit) {
    if (!config.audit.length) {
      const empty = document.createElement('li');
      empty.className = 'small-note';
      empty.textContent = uiText('还没有变更记录。');
      audit.replaceChildren(empty);
    } else audit.replaceChildren(...config.audit.map(platformConfigAuditElement));
  }
}

function renderPlatformConfigPool(pool) {
  const container = $('platform-config-pool');
  if (!container) return;
  container.innerHTML = '';
  if (!pool.length) {
    const empty = document.createElement('p');
    empty.className = 'platform-config-pool-empty small-note';
    empty.textContent = uiText('还没有共享 GPU。添加后，所有账号都会在「执行资源」里看到它们。');
    container.append(empty);
    return;
  }
  pool.forEach((entry, index) => {
    const row = document.createElement('div');
    row.className = 'platform-config-pool-row';
    row.dataset.platformPoolIndex = String(index);
    row.innerHTML =
      `<div><label class="field-label" for="platform-config-pool-name-${Number(index)}">${uiText('名称')}</label>` +
      `<input id="platform-config-pool-name-${Number(index)}" data-platform-pool="name" value="${escapeHtml(entry.name)}" /></div>` +
      `<div><label class="field-label" for="platform-config-pool-url-${Number(index)}">${uiText('Worker 地址')}</label>` +
      `<input id="platform-config-pool-url-${Number(index)}" data-platform-pool="runnerUrl" value="${escapeHtml(entry.runnerUrl)}" /></div>` +
      `<div><label class="field-label" for="platform-config-pool-token-${Number(index)}">${uiText('令牌')}</label>` +
      `<input id="platform-config-pool-token-${Number(index)}" data-platform-pool="runnerToken" type="password" autocomplete="off" placeholder="${
        entry.tokenConfigured ? uiText('已配置，留空保留') : uiText('必填')
      }" /></div>` +
      `<button class="button button-quiet button-small" type="button" data-platform-pool-remove="${Number(index)}">${uiText('移除')}</button>`;
    container.append(row);
  });
}

function collectPlatformConfigValues() {
  const values = {};
  document.querySelectorAll('[data-platform-key]').forEach((input) => {
    const key = input.dataset.platformKey;
    // A pending reset drops the override on the server instead of resubmitting the default text.
    if (input.dataset.platformReset !== undefined) {
      values[key] = null;
      return;
    }
    const field = platformConfigField(key);
    if (!field) return;
    // Only edited fields become overrides; untouched inputs keep their env/default source.
    if (field.kind === 'boolean') {
      if (input.checked !== (field.value === '1')) values[key] = input.checked;
    } else if (field.kind === 'secret') {
      const token = input.value.trim();
      if (token) values[key] = token;
    } else if (field.kind === 'integer') {
      const number = Number(input.value);
      if (input.value.trim() === '' || number !== Number(field.value)) values[key] = number;
    } else if (input.value.trim() !== field.value) values[key] = input.value.trim();
  });
  const pool = [];
  document.querySelectorAll('[data-platform-pool-index]').forEach((row) => {
    const read = (name) => row.querySelector(`[data-platform-pool="${name}"]`)?.value.trim() || '';
    pool.push({ name: read('name'), runnerUrl: read('runnerUrl'), runnerToken: read('runnerToken') });
  });
  const loadedPool = state.platformConfig?.pool || [];
  const poolUnchanged =
    pool.length === loadedPool.length &&
    pool.every(
      (entry, index) =>
        entry.name === loadedPool[index].name &&
        entry.runnerUrl === loadedPool[index].runnerUrl &&
        !entry.runnerToken,
    );
  if (!poolUnchanged) values.RDK_SIM2REAL_SHARED_GPU_POOL_JSON = pool;
  const legacy = state.platformConfig?.legacySharedGpu || { name: '', url: '' };
  const legacyName = $('platform-config-legacy-name')?.value.trim() || '';
  const legacyUrl = $('platform-config-legacy-url')?.value.trim() || '';
  if (legacyName !== legacy.name) values.RDK_SIM2REAL_SHARED_GPU_NAME = legacyName;
  if (legacyUrl !== legacy.url) values.RDK_SIM2REAL_SHARED_GPU_URL = legacyUrl;
  const token = $('platform-config-legacy-token')?.value.trim() || '';
  if (token) values.RDK_SIM2REAL_SHARED_GPU_TOKEN = token;
  return values;
}

function showPlatformConfigErrors(details) {
  const list = $('platform-config-errors');
  if (!list) return;
  list.innerHTML = (details || []).map((detail) => `<li>${escapeHtml(detail.message)}</li>`).join('');
  list.hidden = !details || !details.length;
}

async function savePlatformConfig() {
  const message = $('platform-config-message');
  const button = $('platform-config-save');
  showPlatformConfigErrors([]);
  const values = collectPlatformConfigValues();
  const changedKeys = Object.keys(values);
  if (!changedKeys.length) {
    if (message) message.textContent = uiText('没有需要保存的变更。');
    return;
  }
  if ($('confirm-action-dialog')) {
    const approved = await confirmAction({
      title: uiText('确认保存平台配置并立即生效'),
      note: uiText('即将对全站所有账号立即生效以下 {count} 项配置变更：\n{keys}', {
        count: changedKeys.length,
        keys: changedKeys.join('\n'),
      }),
      approveLabel: uiText('确认保存并生效'),
    });
    if (!approved) return;
  }
  if (message) message.textContent = uiText('正在保存…');
  if (button) button.disabled = true;
  try {
    const payload = await request('/v1/duck/admin/platform-config', {
      method: 'PUT',
      body: JSON.stringify({ values }),
    });
    setPlatformAdmin(true, payload);
    renderPlatformConfig();
    const changed = payload.changed !== false;
    if (message) message.textContent = changed ? uiText('已保存并生效。') : uiText('没有需要保存的变更。');
    if (changed) showToast(uiText('平台配置已保存并生效'), 'success');
  } catch (error) {
    const details = error instanceof ApiError && error.payload && Array.isArray(error.payload.details) ? error.payload.details : [];
    showPlatformConfigErrors(details);
    if (message) message.textContent = error instanceof Error ? error.message : uiText('保存失败');
    showToast(error instanceof Error ? error.message : uiText('保存失败'), 'error');
  } finally {
    if (button) button.disabled = false;
  }
}

function wirePlatformConfigEvents() {
  const form = $('platform-config-form');
  form?.addEventListener('submit', (event) => {
    event.preventDefault();
    void savePlatformConfig();
  });
  form?.addEventListener('input', (event) => {
    // Any manual edit cancels a pending reset for that field.
    if (event.target instanceof Element && event.target.matches('[data-platform-key]'))
      delete event.target.dataset.platformReset;
    const badge = $('platform-config-state');
    if (badge && Object.keys(collectPlatformConfigValues()).length > 0) {
      badge.textContent = uiText('有未保存变更');
      badge.className = 'state-badge state-warn';
    }
  });
  form?.addEventListener('click', (event) => {
    const reset =
      event.target instanceof Element ? event.target.closest('[data-platform-reset]') : null;
    if (!reset) return;
    const field = platformConfigField(reset.dataset.platformReset);
    const input = form?.querySelector(`[data-platform-key="${reset.dataset.platformReset}"]`);
    if (!field || !input) return;
    if (input.type === 'checkbox') input.checked = field.default === '1';
    else input.value = field.default;
    input.dataset.platformReset = '1';
    reset.hidden = true;
  });
  $('platform-config-reload')?.addEventListener('click', () => void loadPlatformConfig());
  $('platform-config-pool-add')?.addEventListener('click', () => {
    const pool = [...(state.platformConfig?.pool || []), { name: '', runnerUrl: '', tokenConfigured: false }];
    renderPlatformConfigPool(pool);
  });
  $('platform-config-pool')?.addEventListener('click', (event) => {
    const remove = event.target.closest('[data-platform-pool-remove]');
    if (!remove) return;
    const pool = [...(state.platformConfig?.pool || [])];
    const current = document.querySelectorAll('[data-platform-pool-index]');
    // Edits made before removing a row must survive; rebuild the pool from the DOM first.
    const edited = [];
    current.forEach((row) => {
      const read = (name) => row.querySelector(`[data-platform-pool="${name}"]`)?.value.trim() || '';
      edited.push({ name: read('name'), runnerUrl: read('runnerUrl'), runnerToken: '' });
    });
    const merged = edited.map((entry, index) => ({
      name: entry.name,
      runnerUrl: entry.runnerUrl,
      tokenConfigured: Boolean(pool[index]?.tokenConfigured),
    }));
    merged.splice(Number(remove.dataset.platformPoolRemove), 1);
    renderPlatformConfigPool(merged);
  });
}
