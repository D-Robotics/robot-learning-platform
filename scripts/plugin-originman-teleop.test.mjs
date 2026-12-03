import assert from 'node:assert/strict';
import test from 'node:test';

import { experienceProxy } from '../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs';

test('plugin MCP exposes OriginMan Mode A teleop tools with confirm gates, bounded drive, and studio links', async () => {
  let platformEnabled = false;
  let boardEnabled = false;
  const actions = [];

  const upstream = {
    async request(method) {
      if (method === 'tools/list') {
        return {
          tools: [
            {
              name: 'rdk_platform_status',
              description: 'status',
              inputSchema: { type: 'object', properties: {} },
              annotations: { readOnlyHint: true, destructiveHint: false },
            },
          ],
        };
      }
      return {};
    },
    async readOriginmanTeleopStatus({ deviceId } = {}) {
      return {
        ok: true,
        reachable: true,
        readyToDrive: platformEnabled && boardEnabled,
        mock: false,
        device: { id: deviceId || 'dev_x5_originman', name: 'OriginMan-X5', status: 'connected' },
        platformEnabled,
        boardEnabled,
        backend: 'ros2_cmdvel_action',
        availableBackends: ['dry_run', 'ros2_cmdvel_action'],
        dryRun: false,
        cameraAvailable: true,
        cameraUrl: '/api/sim2real/board-station/camera.mjpeg?deviceId=dev_x5_originman',
        teleop: { enabled: boardEnabled, backend: 'ros2_cmdvel_action', direction: null },
        devices: [],
        connections: [],
      };
    },
    async configureOriginmanTeleop({ platformEnabled: p, boardEnabled: b, confirm }) {
      if ((p === true || b === true) && confirm !== true) {
        throw new Error('confirm required');
      }
      if (typeof p === 'boolean') platformEnabled = p;
      if (typeof b === 'boolean') boardEnabled = b;
      return {
        ...(await this.readOriginmanTeleopStatus()),
        platformSwitchUpdated: typeof p === 'boolean',
        boardSwitchUpdated: typeof b === 'boolean',
        boardRestarted: typeof b === 'boolean',
      };
    },
    async runOriginmanTeleopAction(input) {
      actions.push(input);
      if (input.action === 'drive') {
        return {
          ok: true,
          action: 'drive',
          direction: input.direction,
          durationMs: input.durationMs ?? 600,
          heartbeats: 5,
        };
      }
      return { ok: true, action: input.action, gesture: input.gesture ?? null };
    },
  };

  const proxy = experienceProxy(upstream, {
    env: { RDK_SIM2REAL_MCP_BASE_URL: 'https://rl.example.test' },
  });

  const listed = await proxy('tools/list', {});
  const toolNames = listed.tools.map((t) => t.name);
  assert.ok(toolNames.includes('rdk_originman_teleop_status'));
  assert.ok(toolNames.includes('rdk_originman_teleop_configure'));
  assert.ok(toolNames.includes('rdk_originman_teleop_action'));

  // 1. Read-only status includes liveStudio link and studioNavigation.
  const statusRes = await proxy('tools/call', {
    name: 'rdk_originman_teleop_status',
    arguments: {},
  });
  const statusPayload = statusRes.structuredContent;
  assert.equal(statusPayload.readyToDrive, false);
  assert.equal(statusPayload.links.liveStudio, 'https://rl.example.test/?robot=originman#simulate');
  assert.equal(
    statusPayload.studioNavigation.arguments.url,
    'https://rl.example.test/?robot=originman#simulate',
  );

  // 2. Enabling switches without confirm=true is rejected.
  const deniedRes = await proxy('tools/call', {
    name: 'rdk_originman_teleop_configure',
    arguments: { platformEnabled: true, boardEnabled: true },
  });
  assert.equal(deniedRes.isError, true);

  // 3. Enabling both switches with confirm=true succeeds in one call.
  const cfgRes = await proxy('tools/call', {
    name: 'rdk_originman_teleop_configure',
    arguments: { platformEnabled: true, boardEnabled: true, confirm: true },
  });
  const cfgPayload = cfgRes.structuredContent;
  assert.equal(cfgPayload.readyToDrive, true);
  assert.equal(cfgPayload.boardRestarted, true);

  // 4. Action tool dispatches bounded drive, gesture, and always-on stop.
  const driveRes = await proxy('tools/call', {
    name: 'rdk_originman_teleop_action',
    arguments: { action: 'drive', direction: 'walk-forward', durationMs: 500 },
  });
  const drivePayload = driveRes.structuredContent;
  assert.equal(drivePayload.ok, true);
  assert.equal(drivePayload.durationMs, 500);

  const gestureRes = await proxy('tools/call', {
    name: 'rdk_originman_teleop_action',
    arguments: { action: 'gesture', gesture: 'wave-right' },
  });
  assert.equal(gestureRes.structuredContent.ok, true);

  const stopRes = await proxy('tools/call', {
    name: 'rdk_originman_teleop_action',
    arguments: { action: 'stop' },
  });
  assert.equal(stopRes.structuredContent.ok, true);
  assert.equal(actions.length, 3);
});
