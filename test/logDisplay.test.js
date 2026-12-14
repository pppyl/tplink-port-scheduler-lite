import test from 'node:test';
import assert from 'node:assert/strict';
import { renderLogChanges } from '../public/display.js';

const change = (portId, overrides = {}) => ({
  portId, previousIngressMbps: 0, targetIngressMbps: 100,
  previousEgressMbps: 0, targetEgressMbps: 0, ...overrides,
});

test('identical changes share one line with numeric port order and a single port prefix', () => {
  const changes = [10, '2', 4, 6, 8, 2].map((id) => change(id));
  const original = structuredClone(changes);
  assert.equal(renderLogChanges(changes),
    '<div>端口2、4、6、8、10：入口 不限速 → <strong>100 Mbps</strong> ｜ 出口 不限速 → <strong>不限速</strong></div>');
  assert.deepEqual(changes, original);
});

test('differences in any of the four rates stay separate, including historical decimals', () => {
  const html = renderLogChanges([
    change(1), change(2, { previousIngressMbps: 5.859375 }), change(3, { targetIngressMbps: 6 }),
    change(4, { previousEgressMbps: 60 }), change(5, { targetEgressMbps: 60 }), change(6),
  ]);
  assert.equal(html.match(/<div>/g).length, 5);
  assert.ok(html.includes('端口1、6：入口 不限速'));
  assert.ok(html.includes('端口2：入口 5.859375 Mbps'));
  assert.ok(html.includes('端口3：入口 不限速 → <strong>6 Mbps</strong>'));
  assert.ok(html.includes('出口 60 Mbps → <strong>不限速</strong>'));
  assert.ok(html.includes('出口 不限速 → <strong>60 Mbps</strong>'));
  assert.match(renderLogChanges([change(6)]), /^<div>端口6：/);
});
