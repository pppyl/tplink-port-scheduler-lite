import test from 'node:test';
import assert from 'node:assert/strict';
import { groupLogChanges, renderLogChanges } from '../public/display.js';

const change = (portId, overrides = {}) => ({
  portId, previousIngressMbps: 0, targetIngressMbps: 100,
  previousEgressMbps: 0, targetEgressMbps: 0, ...overrides,
});

test('one row for identical changes, with distinct port tags in numeric order', () => {
  const changes = [10, '2', 4, 6, 8, 2].map((id) => change(id));
  const original = structuredClone(changes);
  const html = renderLogChanges(changes);
  assert.equal(html.match(/policy-rate-group/g).length, 1);
  assert.deepEqual([...html.matchAll(/pill-port">端口(\d+)</g)].map((m) => m[1]), ['2', '4', '6', '8', '10']);
  assert.match(html, /pill-unlimited">不限速<.*log-arrow">→<.*pill-limit">100 Mbps<.*pill-unlimited">不限速</);
  assert.deepEqual(changes, original);
});

test('differences in any of the four rates stay separate, including historical decimals', () => {
  const changes = [
    change(1), change(2, { previousIngressMbps: 5.859375 }), change(3, { targetIngressMbps: 6 }),
    change(4, { previousEgressMbps: 60 }), change(5, { targetEgressMbps: 60 }), change(6),
  ];
  assert.deepEqual(groupLogChanges(changes).map((g) => g.ports), [['1', '6'], ['2'], ['3'], ['4'], ['5']]);
  const html = renderLogChanges(changes);
  assert.equal(html.match(/policy-rate-group/g).length, 5);
  assert.ok(html.includes('pill-limit">5.859375 Mbps<'));
  assert.ok(html.includes('pill-limit">6 Mbps<'));
  assert.ok(html.includes('出口 60 Mbps → 不限速'));
  assert.ok(html.includes('出口 不限速 → 60 Mbps'));
  assert.equal(groupLogChanges([change(6)]).length, 1);
});

test('mixed policy highlights only the actual transition and preserves the previous readings', () => {
  const ids = [2, 4, 6, 10, 12];
  const changes = ids.map((id) => {
    const targetIngressMbps = id === 2 ? 60 : id === 12 ? 6 : 100;
    return change(id, { targetIngressMbps, previousIngressMbps: id === 12 ? 5.875 : targetIngressMbps });
  });
  const html = renderLogChanges(changes, {
    deviceName: 'A & B',
    portRates: Object.fromEntries(ids.map((id) => [id, { egress: { mode: 'keep' } }])),
  });
  assert.match(html, /A &amp; B.*<span>入口<\/span><span>出口<\/span>/s);
  assert.equal(html.match(/policy-rate-group/g).length, 3);
  assert.equal(html.match(/pill-keep">保持不变</g).length, 3);
  assert.equal(html.match(/class="log-arrow"/g).length, 1);
  assert.match(html, /pill-limit">5.875 Mbps<.*pill-limit">6 Mbps</);
  assert.match(html, /title="入口 60 Mbps → 60 Mbps"/);
  assert.match(html, /title="出口 不限速 → 不限速"/);
});

test('both sides use the same rate badges for ingress and egress changes', () => {
  const html = renderLogChanges([change(2, { previousEgressMbps: 100, targetEgressMbps: 0 })]);
  const pills = [...html.matchAll(/class="pill pill-(limit|unlimited|keep)">([^<]+)</g)];
  assert.deepEqual(pills.map(([, mode, text]) => [mode, text]), [
    ['unlimited', '不限速'], ['limit', '100 Mbps'],
    ['limit', '100 Mbps'], ['unlimited', '不限速'],
  ]);
  assert.equal(html.match(/class="log-arrow"/g).length, 2);
});

test('an explicitly unlimited rate is distinct from a kept one with the same readings', () => {
  const html = renderLogChanges([change(1), change(2)], {
    portRates: { 1: { egress: { mode: 'keep' } }, 2: { egress: { mode: 'unlimited' } } },
  });
  assert.equal(html.match(/policy-rate-group/g).length, 2);
  assert.ok(html.includes('pill-keep">保持不变<'));
  assert.ok(html.includes('pill-unlimited">不限速<'));
});
