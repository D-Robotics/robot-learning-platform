import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import { mountOriginmanLiveStudio } from './public/originman-live-studio.mjs';
import { createLocalBoardAgentServer } from './local-board-agent.mjs';

async function waitFor(predicate, timeoutMs = 2000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  assert.ok(predicate(), `condition not met within ${timeoutMs}ms`);
}

test('OriginmanLiveStudio Mode A teleop dock links to mock board, opens FPV camera PiP, sends WASD/gestures, and tests 350ms disconnect stop', async () => {
  const boardServer = createLocalBoardAgentServer();
  await new Promise((resolve) => boardServer.listen(0, '127.0.0.1', resolve));
  const { port } = boardServer.address();
  let platformEnabled = false;
  const boardCalls = [];

  const fetchImpl = async (url, options = {}) => {
    const u = new URL(String(url), 'https://platform.test');
    const method = (options.method || 'GET').toUpperCase();
    if (u.pathname.endsWith('/workshops/originman/simulator-status')) {
      return Response.json({ ok: true, mujocoAvailable: false, controlHz: 50 });
    }
    if (u.pathname.endsWith('/api/sim2real/board-station/devices')) {
      return Response.json({
        ok: true,
        devices: [{ id: 'dev_originman_mock', name: 'OriginMan-Mock-X5', status: 'connected' }],
      });
    }
    if (u.pathname.endsWith('/api/sim2real/board-station/switches') && method === 'PUT') {
      const body = JSON.parse(String(options.body || '{}'));
      if (body.originmanTeleop === true && body.confirm !== true) {
        return Response.json(
          { ok: false, error: 'SIM2REAL_STATION_SWITCH_CONFIRM_REQUIRED' },
          { status: 400 },
        );
      }
      platformEnabled = Boolean(body.originmanTeleop);
      return Response.json({ ok: true, originmanTeleop: platformEnabled });
    }
    if (u.pathname.endsWith('/api/sim2real/board-station/originman-teleop') && method === 'GET') {
      const upstream = await fetch(`http://127.0.0.1:${port}/v1/station/originman/teleop`);
      const data = await upstream.json();
      return Response.json({
        ok: true,
        mock: true,
        device: { id: 'dev_originman_mock', name: 'OriginMan-Mock-X5', status: 'connected' },
        platformEnabled,
        teleop: data.teleop,
        camera: data.camera,
        cameraUrl: '/api/sim2real/board-station/camera.mjpeg?deviceId=dev_originman_mock',
      });
    }
    if (u.pathname.endsWith('/api/sim2real/board-station/originman-teleop') && method === 'POST') {
      const parsed = JSON.parse(String(options.body || '{}'));
      boardCalls.push(parsed);
      if (parsed.operation !== 'status' && parsed.operation !== 'stop' && !platformEnabled) {
        return Response.json(
          { ok: false, error: 'SIM2REAL_STATION_ORIGINMAN_TELEOP_DISABLED' },
          { status: 409 },
        );
      }
      const upstream = await fetch(`http://127.0.0.1:${port}/v1/station/originman/teleop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(parsed),
      });
      return new Response(await upstream.text(), {
        status: upstream.status,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (
      u.pathname.endsWith('/api/sim2real/board-station/originman-teleop/stop') &&
      method === 'POST'
    ) {
      boardCalls.push({ operation: 'emergency-stop' });
      const upstream = await fetch(`http://127.0.0.1:${port}/v1/station/originman/teleop/stop`, {
        method: 'POST',
      });
      return new Response(await upstream.text(), {
        status: upstream.status,
        headers: { 'content-type': 'application/json' },
      });
    }
    return Response.json({ ok: false }, { status: 404 });
  };

  const dom = new JSDOM('<div id="originman-sim-studio"></div>', {
    url: 'https://platform.test/learning/?robot=originman#simulate',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const { document } = window;
  window.OriginmanWebGL = { supported: () => false };

  const studio = mountOriginmanLiveStudio({
    container: document.getElementById('originman-sim-studio'),
    document,
    window,
    fetchImpl,
  });

  try {
    await waitFor(() => studio.teleop.client.getState().reachable === true);

    // Safety gate must be visible initially while platform switch is OFF.
    const confirmBox = document.querySelector('.originman-teleop-confirm input[type="checkbox"]');
    assert.ok(confirmBox, 'safety confirmation checkbox should render');
    const enableSwitchBtn = [...document.querySelectorAll('button')].find((b) =>
      b.textContent.includes('开启平台联动开关'),
    );
    assert.ok(enableSwitchBtn);
    assert.equal(enableSwitchBtn.disabled, true);

    confirmBox.checked = true;
    confirmBox.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(enableSwitchBtn.disabled, false);
    enableSwitchBtn.click();
    await waitFor(
      () => platformEnabled === true && studio.teleop.client.getState().platformEnabled === true,
    );

    // Enable live teleop link -> FPV camera PiP opens automatically.
    const linkBtn = [...document.querySelectorAll('button')].find((b) =>
      b.textContent.includes('开启真机联动'),
    );
    assert.ok(linkBtn);
    await waitFor(() => linkBtn.disabled === false);
    linkBtn.click();
    await waitFor(() => studio.teleop.isLinked() === true);
    assert.equal(studio.teleop.isCameraPipVisible(), true);

    const pipImg = document.querySelector('.originman-cam-pip-img');
    assert.ok(pipImg);
    assert.match(
      pipImg.getAttribute('src') || '',
      /\/api\/sim2real\/board-station\/camera\.mjpeg\?deviceId=dev_originman_mock/,
    );

    // Hold W to drive forward -> sends acquire + drive('walk-forward') + heartbeat.
    const shell = document.querySelector('.originman-sim-shell');
    shell.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'w', bubbles: true }));
    await waitFor(
      () =>
        boardCalls.some((c) => c.operation === 'drive' && c.direction === 'walk-forward') &&
        boardCalls.some((c) => c.operation === 'heartbeat'),
    );

    // Release W -> sends clean stop.
    window.dispatchEvent(new window.KeyboardEvent('keyup', { key: 'w', bubbles: true }));
    await waitFor(() => boardCalls.some((c) => c.operation === 'stop'));

    // Press Q -> dispatches wave-left gesture.
    shell.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'q', bubbles: true }));
    await waitFor(() =>
      boardCalls.some((c) => c.operation === 'gesture' && c.gesture === 'wave-left'),
    );

    // Press Escape -> always triggers emergency stop.
    shell.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitFor(() => boardCalls.some((c) => c.operation === 'emergency-stop'));

    // Simulated disconnect drill -> board 350ms watchdog trips automatically.
    shell.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    await waitFor(() =>
      boardCalls.some((c) => c.operation === 'drive' && c.direction === 'turn-left'),
    );
    studio.teleop.client.setSimulatedDisconnect(true);
    await new Promise((resolve) => setTimeout(resolve, 430));
    const afterProbe = await studio.teleop.client.probe();
    assert.equal(afterProbe.teleop.timeouts, 1);
    assert.equal(afterProbe.teleop.lastStopReason, 'heartbeat-timeout');

    // Hiding PiP clears img src so the MJPEG stream disconnects cleanly.
    studio.teleop.setCameraPipVisible(false);
    assert.equal(pipImg.getAttribute('src'), null);
  } finally {
    studio.dispose();
    dom.window.close();
    await new Promise((resolve) => boardServer.close(resolve));
  }
});

test('OriginmanLiveStudio zero-CLI setup supports one-click device connect and dual-switch web enable', async () => {
  let connected = false;
  let platformEnabled = false;
  let boardEnabled = false;
  const calls = [];

  const fetchImpl = async (url, options = {}) => {
    const u = new URL(String(url), 'https://platform.test');
    const method = (options.method || 'GET').toUpperCase();
    calls.push(`${method} ${u.pathname}`);
    if (u.pathname.endsWith('/workshops/originman/simulator-status')) {
      return Response.json({ ok: true, mujocoAvailable: false, controlHz: 50 });
    }
    if (u.pathname.endsWith('/api/sim2real/board-station/devices')) {
      return Response.json({
        ok: true,
        devices: connected ? [{ id: 'conn_x5', name: 'OriginMan-X5', status: 'connected' }] : [],
      });
    }
    if (u.pathname.endsWith('/api/sim2real/device-connections') && method === 'GET') {
      return Response.json({
        ok: true,
        connections: [
          {
            id: 'conn_x5',
            label: 'OriginMan-X5',
            host: '192.168.127.10',
            tunnelActive: connected,
          },
        ],
      });
    }
    if (
      u.pathname.endsWith('/api/sim2real/device-connections/conn_x5/connect') &&
      method === 'POST'
    ) {
      connected = true;
      return Response.json({
        ok: true,
        device: { id: 'conn_x5', name: 'OriginMan-X5', status: 'connected' },
      });
    }
    if (u.pathname.endsWith('/api/sim2real/board-station/switches') && method === 'PUT') {
      const body = JSON.parse(String(options.body || '{}'));
      assert.equal(body.confirm, true);
      platformEnabled = Boolean(body.originmanTeleop);
      return Response.json({ ok: true, originmanTeleop: platformEnabled });
    }
    if (u.pathname.endsWith('/api/sim2real/board-station/config') && method === 'POST') {
      const body = JSON.parse(String(options.body || '{}'));
      assert.equal(body.confirm, true);
      boardEnabled = Boolean(body.switches?.RDK_SIM2REAL_BOARD_AGENT_ENABLE_ORIGINMAN_TELEOP);
      return Response.json({ ok: true, restarted: false, message: 'applied' });
    }
    if (u.pathname.endsWith('/api/sim2real/board-station/originman-teleop') && method === 'GET') {
      if (!connected) {
        return Response.json(
          { ok: false, error: 'SIM2REAL_BOARD_AGENT_UNREACHABLE' },
          { status: 503 },
        );
      }
      return Response.json({
        ok: true,
        mock: false,
        device: { id: 'conn_x5', name: 'OriginMan-X5', status: 'connected' },
        platformEnabled,
        teleop: {
          ok: true,
          enabled: boardEnabled,
          dryRun: false,
          backend: 'ros2_cmdvel_action',
          leaseActive: false,
          direction: null,
          activeGesture: null,
          started: 0,
          stopped: 0,
          gesturesExecuted: 0,
          timeouts: 0,
        },
        camera: { devices: ['/dev/video0'], cv2: true },
        cameraUrl: '/api/sim2real/board-station/camera.mjpeg?deviceId=conn_x5',
      });
    }
    return Response.json({ ok: false }, { status: 404 });
  };

  const dom = new JSDOM('<div id="originman-sim-studio"></div>', {
    url: 'https://platform.test/learning/?robot=originman#simulate',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const { document } = window;
  window.OriginmanWebGL = { supported: () => false };

  const studio = mountOriginmanLiveStudio({
    container: document.getElementById('originman-sim-studio'),
    document,
    window,
    fetchImpl,
  });

  try {
    // 1. Offline with saved connection -> one-click connect button is shown.
    const connectBtn = [...document.querySelectorAll('button')].find((b) =>
      b.textContent.includes('一键连接设备'),
    );
    assert.ok(connectBtn);
    await waitFor(() => connectBtn.hidden === false);
    connectBtn.click();
    await waitFor(() => studio.teleop.client.getState().reachable === true);

    // 2. Both platform & board switches are OFF -> combined one-click enable button shown.
    const confirmBox = document.querySelector('.originman-teleop-confirm input[type="checkbox"]');
    confirmBox.checked = true;
    confirmBox.dispatchEvent(new window.Event('change', { bubbles: true }));
    const dualBtn = [...document.querySelectorAll('button')].find((b) =>
      b.textContent.includes('一键开启平台 + 板端开关'),
    );
    assert.ok(dualBtn, 'should display combined dual-switch button when both switches are off');
    dualBtn.click();

    await waitFor(
      () =>
        studio.teleop.client.getState().platformEnabled === true &&
        studio.teleop.client.getState().boardEnabled === true,
    );
    assert.ok(calls.includes('POST /learning/api/sim2real/device-connections/conn_x5/connect'));
    assert.ok(calls.includes('PUT /learning/api/sim2real/board-station/switches'));
    assert.ok(calls.includes('POST /learning/api/sim2real/board-station/config'));

    const linkBtn = [...document.querySelectorAll('button')].find((b) =>
      b.textContent.includes('开启真机联动'),
    );
    assert.equal(linkBtn.disabled, false);
  } finally {
    studio.dispose();
    dom.window.close();
  }
});

test('OriginmanLiveTeleop preserves mounted basePath (/robotics-learning) from meta tag on all API & camera URLs', async () => {
  const seenUrls = [];
  const fetchImpl = async (url) => {
    const raw = String(url);
    seenUrls.push(raw);
    const u = new URL(raw);
    if (u.pathname === '/robotics-learning/api/sim2real/workshops/originman/simulator-status') {
      return Response.json({ ok: true, mujocoAvailable: false, controlHz: 50 });
    }
    if (u.pathname === '/robotics-learning/api/sim2real/board-station/devices') {
      return Response.json({
        ok: true,
        devices: [{ id: 'dev_x5', name: 'OriginMan-X5', status: 'connected' }],
      });
    }
    if (u.pathname === '/robotics-learning/api/sim2real/device-connections') {
      return Response.json({ ok: true, connections: [] });
    }
    if (u.pathname === '/robotics-learning/api/sim2real/board-station/originman-teleop') {
      return Response.json({
        ok: true,
        mock: false,
        device: { id: 'dev_x5', name: 'OriginMan-X5', status: 'connected' },
        platformEnabled: false,
        teleop: {
          ok: true,
          enabled: false,
          dryRun: true,
          backend: 'ros2_cmdvel_action',
          leaseActive: false,
        },
        camera: { devices: ['/dev/video0'], cv2: true },
        cameraUrl: '/api/sim2real/board-station/camera.mjpeg?deviceId=dev_x5',
      });
    }
    return Response.json({ ok: false }, { status: 404 });
  };

  const dom = new JSDOM(
    '<!doctype html><html><head><meta name="rdk-sim2real-base-path" content="/robotics-learning"></head><body><div id="originman-sim-studio"></div></body></html>',
    {
      url: 'https://rdkstudio.d-robotics.cc/robotics-learning/?robot=originman#simulate',
      pretendToBeVisual: true,
    },
  );
  const { window } = dom;
  const { document } = window;
  window.OriginmanWebGL = { supported: () => false };

  const studio = mountOriginmanLiveStudio({
    container: document.getElementById('originman-sim-studio'),
    document,
    window,
    fetchImpl,
  });

  try {
    await waitFor(() => studio.teleop.client.getState().reachable === true);
    assert.ok(seenUrls.length >= 3);
    for (const raw of seenUrls) {
      assert.ok(
        raw.startsWith('https://rdkstudio.d-robotics.cc/robotics-learning/'),
        `expected mounted subpath URL, got ${raw}`,
      );
    }
    assert.ok(
      seenUrls.includes(
        'https://rdkstudio.d-robotics.cc/robotics-learning/api/sim2real/board-station/originman-teleop',
      ),
    );
    assert.ok(
      seenUrls.includes(
        'https://rdkstudio.d-robotics.cc/robotics-learning/api/sim2real/board-station/devices',
      ),
    );
    assert.ok(
      seenUrls.includes(
        'https://rdkstudio.d-robotics.cc/robotics-learning/api/sim2real/device-connections',
      ),
    );
    assert.equal(
      studio.teleop.client.getState().cameraUrl,
      'https://rdkstudio.d-robotics.cc/robotics-learning/api/sim2real/board-station/camera.mjpeg?deviceId=dev_x5',
    );
  } finally {
    studio.dispose();
    dom.window.close();
  }
});

test('OriginmanLiveTeleop renders board env bar with one-click start originman.service and optional cv2 install', async () => {
  let serviceActive = false;
  let cv2Available = false;
  const envPrepareBodies = [];
  const fetchImpl = async (url, options = {}) => {
    const u = new URL(String(url));
    const method = String(options.method || 'GET').toUpperCase();
    if (u.pathname === '/robotics-learning/api/sim2real/workshops/originman/simulator-status') {
      return Response.json({ ok: true, mujocoAvailable: false, controlHz: 50 });
    }
    if (u.pathname === '/robotics-learning/api/sim2real/board-station/devices') {
      return Response.json({
        ok: true,
        devices: [{ id: 'dev_x5', name: 'OriginMan-X5', status: 'connected' }],
      });
    }
    if (u.pathname === '/robotics-learning/api/sim2real/device-connections') {
      return Response.json({ ok: true, connections: [] });
    }
    if (u.pathname === '/robotics-learning/api/sim2real/board-station/originman-teleop') {
      return Response.json({
        ok: true,
        mock: false,
        device: { id: 'dev_x5', name: 'OriginMan-X5', status: 'connected' },
        platformEnabled: true,
        teleop: {
          ok: true,
          enabled: true,
          dryRun: false,
          backend: 'ros2_cmdvel_action',
          leaseActive: false,
        },
        camera: { devices: ['/dev/video0'], cv2: cv2Available },
      });
    }
    if (
      u.pathname === '/robotics-learning/api/sim2real/board-station/originman-env/prepare' &&
      method === 'POST'
    ) {
      const body = JSON.parse(String(options.body || '{}'));
      envPrepareBodies.push(body);
      if (body.startOriginmanService) serviceActive = true;
      if (body.installOpencv) cv2Available = true;
      return Response.json({
        ok: true,
        env: {
          ok: true,
          inferenceMode: 'numpy-mlp-fallback',
          zeroExtraDepsReady: true,
          onnxruntime: null,
          originmanServiceActive: serviceActive,
          cameraDevices: ['/dev/video0'],
          cv2Available,
        },
      });
    }
    if (u.pathname === '/robotics-learning/api/sim2real/board-station/originman-env') {
      return Response.json({
        ok: true,
        inferenceMode: 'numpy-mlp-fallback',
        zeroExtraDepsReady: true,
        onnxruntime: null,
        originmanServiceActive: serviceActive,
        cameraDevices: ['/dev/video0'],
        cv2Available,
      });
    }
    return Response.json({ ok: false }, { status: 404 });
  };

  const dom = new JSDOM(
    '<!doctype html><html><head><meta name="rdk-sim2real-base-path" content="/robotics-learning"></head><body><div id="originman-sim-studio"></div></body></html>',
    {
      url: 'https://rdkstudio.d-robotics.cc/robotics-learning/?robot=originman#simulate',
      pretendToBeVisual: true,
    },
  );
  const { window } = dom;
  const { document } = window;
  window.OriginmanWebGL = { supported: () => false };

  const studio = mountOriginmanLiveStudio({
    container: document.getElementById('originman-sim-studio'),
    document,
    window,
    fetchImpl,
  });

  try {
    const envBar = document.querySelector('.originman-teleop-env');
    assert.ok(envBar);
    await waitFor(() => envBar.hidden === false);
    assert.match(envBar.textContent, /零额外依赖就绪（纯 NumPy 50Hz）/);

    const startSvcBtn = [...envBar.querySelectorAll('button')].find((b) =>
      b.textContent.includes('一键启动 originman.service'),
    );
    assert.ok(startSvcBtn);
    startSvcBtn.click();
    await waitFor(() => envPrepareBodies.length === 1);
    assert.equal(envPrepareBodies[0].startOriginmanService, true);

    const cv2Btn = [...envBar.querySelectorAll('button')].find((b) =>
      b.textContent.includes('安装画中画 (cv2)'),
    );
    assert.ok(cv2Btn);
    cv2Btn.click();
    await waitFor(() => envPrepareBodies.length === 2);
    assert.equal(envPrepareBodies[1].installOpencv, true);
    await waitFor(() => envBar.textContent.includes('遥操环境就绪'));
  } finally {
    studio.dispose();
    dom.window.close();
  }
});
