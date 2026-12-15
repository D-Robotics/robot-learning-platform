import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PREFLIGHT_DOCTOR_TOOL,
  inspectLocalProxyHealth,
  resolveSmartComputeContext,
  runPreflightDoctor,
} from '../plugins/rdk-robot-learning-platform/scripts/preflight-doctor.mjs';
import { experienceProxy } from '../plugins/rdk-robot-learning-platform/scripts/experience-mcp.mjs';

test('inspectLocalProxyHealth flags unbypassed proxy and approves NO_PROXY match', () => {
  const direct = inspectLocalProxyHealth('https://rdkstudio.d-robotics.cc/robotics-learning', {});
  assert.equal(direct.status, 'pass');
  assert.equal(direct.proxied, false);

  const blocked = inspectLocalProxyHealth('https://rdkstudio.d-robotics.cc/robotics-learning', {
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    NO_PROXY: 'localhost,127.0.0.1',
  });
  assert.equal(blocked.status, 'warn');
  assert.match(blocked.fixAction, /rdkstudio\.d-robotics\.cc/);

  const bypassed = inspectLocalProxyHealth('https://rdkstudio.d-robotics.cc/robotics-learning', {
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    NO_PROXY: 'localhost,.d-robotics.cc',
  });
  assert.equal(bypassed.status, 'pass');
  assert.equal(bypassed.bypassed, true);
});

test('runPreflightDoctor merges server 5-hop diagnostics with local proxy & binding check', async () => {
  let receivedArgs = null;
  const result = await runPreflightDoctor(
    {},
    {
      baseUrl: 'https://rdkstudio.d-robotics.cc/robotics-learning',
      pluginVersion: '0.7.45',
      env: {},
      readActiveCompute: async () => ({
        computeResourceId: 'gpu-5090',
        name: 'Studio 5090',
      }),
      upstream: {
        readPreflightDoctor: async (args) => {
          receivedArgs = args;
          return {
            ok: true,
            checkedAt: '2026-12-03T14:00:00Z',
            overallStatus: 'ready',
            readinessScore: 100,
            contract: { latestVersion: '0.7.45', minSupportedVersion: '0.7.40', compatible: true },
            capabilities: ['preflight-doctor', 'live-sse-sync'],
            hops: [
              {
                id: 'auth-contract',
                label: '账号与插件契约',
                status: 'pass',
                weight: 20,
                detail: '正常',
              },
              {
                id: 'compute-worker',
                label: '默认开发机与算力 Worker',
                status: 'pass',
                weight: 25,
                detail: 'Studio 5090 在线',
              },
            ],
            recommendedContext: { computeResourceId: 'gpu-5090', computeName: 'Studio 5090' },
            nextSteps: [],
          };
        },
      },
    },
  );
  assert.equal(receivedArgs.computeResourceId, 'gpu-5090');
  assert.equal(receivedArgs.pluginVersion, '0.7.45');
  assert.equal(result.ok, true);
  assert.equal(result.overallStatus, 'ready');
  assert.equal(result.readinessScore, 100);
  assert.equal(result.hops[0].id, 'local-client');
  assert.match(result.studentReply, /全部就绪（100\/100）/);
  assert.match(result.studentReply, /Studio 5090/);
});

test('resolveSmartComputeContext prioritizes explicit -> default-binding -> platform-auto-recommend', async () => {
  const explicit = await resolveSmartComputeContext({
    explicitComputeResourceId: 'gpu-explicit',
    readActiveCompute: async () => ({ computeResourceId: 'gpu-bound', name: 'Bound' }),
  });
  assert.equal(explicit.computeResourceId, 'gpu-explicit');
  assert.equal(explicit.source, 'explicit');

  const bound = await resolveSmartComputeContext({
    readActiveCompute: async () => ({ computeResourceId: 'gpu-bound', name: 'Bound 5090' }),
  });
  assert.equal(bound.computeResourceId, 'gpu-bound');
  assert.equal(bound.source, 'default-binding');

  const auto = await resolveSmartComputeContext({
    readActiveCompute: async () => null,
    upstream: {
      recommendComputeResource: async () => ({
        selected: { id: 'gpu-auto', name: 'Auto 5090', gpuName: 'RTX 5090' },
        reason: 'idle GPU',
      }),
    },
  });
  assert.equal(auto.computeResourceId, 'gpu-auto');
  assert.equal(auto.source, 'platform-auto-recommend');
  assert.equal(auto.autoSelected, true);
});

test('rdk_preflight_doctor is exposed in core-only & compact toolsets and callable through experienceProxy', async () => {
  const proxy = experienceProxy(
    {
      request: async (method) => {
        if (method === 'initialize') {
          return { instructions: 'base', serverInfo: { name: 'duck-lab-mcp' } };
        }
        if (method === 'tools/list') {
          return { tools: [] };
        }
        return { content: [{ type: 'text', text: '{}' }] };
      },
      readPreflightDoctor: async () => ({
        ok: true,
        checkedAt: '2026-12-03T14:00:00Z',
        overallStatus: 'degraded',
        readinessScore: 84,
        contract: { latestVersion: '0.7.45', minSupportedVersion: '0.7.40', compatible: true },
        capabilities: ['preflight-doctor', 'live-sse-sync'],
        hops: [
          {
            id: 'board-station',
            label: 'RDK X5 真机通道与板端 Agent',
            status: 'warn',
            weight: 20,
            detail: '暂无活跃板卡隧道',
            fixAction: '连接板卡或导出离线包',
          },
        ],
        recommendedContext: {},
        nextSteps: ['【RDK X5 真机通道与板端 Agent】连接板卡或导出离线包'],
      }),
    },
    {
      baseUrl: 'https://rdkstudio.d-robotics.cc/robotics-learning',
      env: { RDK_MCP_TOOLSETS: 'core-only,compact' },
    },
  );
  const listed = await proxy('tools/list', {});
  assert.ok(listed.tools.some((t) => t.name === PREFLIGHT_DOCTOR_TOOL.name));

  const call = await proxy('tools/call', { name: PREFLIGHT_DOCTOR_TOOL.name, arguments: {} });
  assert.equal(call.isError, undefined);
  assert.equal(call.structuredContent.ok, true);
  assert.equal(call.structuredContent.readinessScore, 84);
  assert.match(call.structuredContent.studentReply, /全链路一键体检结论/);
});
