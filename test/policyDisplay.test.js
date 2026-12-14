import test from 'node:test';
import assert from 'node:assert/strict';
import { renderPolicyTargets } from '../public/policyDisplay.js';
import { normalizeRateRequest } from '../public/policyRates.js';

const limit = (mbps) => ({ mode: 'limit', mbps });
const show = (rates) => renderPolicyTargets(normalizeRateRequest(rates), '测试交换机');

test('uniform and per-port policies with identical rates have identical markup', () => {
  const uniform = show({ ports: [1, 2, 3], ingress: limit(100) });
  const perPort = show({ portRates: {
    1: { ingress: limit(100) }, 2: { ingress: limit(100) }, 3: { ingress: limit(100) },
  } });
  assert.equal(uniform, perPort);
  assert.match(uniform, /policy-device">测试交换机<.*<span>入口<\/span><span>出口<\/span>.*端口1.*端口2.*端口3.*100 Mbps.*保持不变/s);
  assert.equal(uniform.match(/policy-rate-group/g).length, 1);
});

test('each set of matching ports shares one row with its ingress then egress values', () => {
  const html = show({ portRates: {
    2: { ingress: limit(60) },
    4: { ingress: limit(100) }, 6: { ingress: limit(100) }, 10: { ingress: limit(100) },
    12: { ingress: limit(6) },
    14: { ingress: limit(100), egress: limit(0) },
    16: { ingress: limit(100), egress: limit(25) },
  } });
  const groups = html.split('policy-rate-group">').slice(1).map((line) => {
    const [ports, rates] = line.split('<div class="policy-rates">');
    assert.doesNotMatch(rates, /端口|pill-port/);
    return [...ports.matchAll(/>端口(\d+)</g)].map((match) => match[1])
      .concat([...rates.matchAll(/>([^<]+)<\/span>/g)].map((match) => match[1]));
  });
  assert.deepEqual(groups, [
    ['2', '60 Mbps', '保持不变'],
    ['4', '6', '10', '100 Mbps', '保持不变'],
    ['12', '6 Mbps', '保持不变'],
    ['14', '100 Mbps', '不限速'],
    ['16', '100 Mbps', '25 Mbps'],
  ]);
});
