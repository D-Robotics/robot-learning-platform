import assert from 'node:assert/strict';
import test from 'node:test';

import {
  classifyMcpToolLayer,
  isToolExposed,
  PRODUCT_LAYER_CORE,
  PRODUCT_LAYER_ORIGINMAN,
  resolveToolsets,
} from '../plugins/rdk-robot-learning-platform/scripts/experience-tool-catalog.mjs';
import { runProductLayerAudit } from './verify-product-layers.mjs';

test('product layer audit passes all architecture ratchets and StoragePort guards', async () => {
  const result = await runProductLayerAudit();
  assert.equal(result.ok, true, `Layer audit failed: ${result.failures.join('; ')}`);
});

test('MCP core-only toolset isolates extension:originman while originman flag re-enables them', () => {
  assert.equal(classifyMcpToolLayer('rdk_originman_teleop_status'), PRODUCT_LAYER_ORIGINMAN);
  assert.equal(classifyMcpToolLayer('rdk_training_wait'), PRODUCT_LAYER_CORE);

  const coreOnly = resolveToolsets({ RDK_MCP_TOOLSETS: 'core-only' });
  assert.equal(isToolExposed('rdk_originman_teleop_status', coreOnly), false);
  assert.equal(isToolExposed('rdk_originman_simulator', coreOnly), false);
  assert.equal(isToolExposed('rdk_training_wait', coreOnly), true);
  assert.equal(isToolExposed('rdk_plugin_status', coreOnly), true);

  const withOriginman = resolveToolsets({ RDK_MCP_TOOLSETS: 'core-only,originman' });
  assert.equal(isToolExposed('rdk_originman_teleop_status', withOriginman), true);
});
