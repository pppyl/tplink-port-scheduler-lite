import test from 'node:test';
import assert from 'node:assert/strict';
import { kbpsToMbps, mbpsToKbps, mbpsToKbPerSecond, normalizeRateConfig, RATE_PRESETS } from '../public/rateLimits.js';
import { formatChartVal } from '../public/speedChart.js';
import { formatThroughput } from '../public/display.js';
import { normalizeRateRequest } from '../src/policy.js';
import { describePortRates, groupPortRates } from '../public/policyRates.js';
import { TpLinkCloudClient, decodePortPlTable, mbpsToHexKbps } from '../src/tplinkClient.js';
import { SlpLocalSwitchClient } from '../src/drivers/slpLocalDriver.js';
import { EasySmartSwitchClient } from '../src/drivers/easySmartDriver.js';
import { readSlpTable } from '../src/drivers/slpTables.js';
import { buildSafeVlanCopyPlan, bitmaskToPortList } from '../src/vlanUtils.js';

const limit = (mbps) => ({ mode: 'limit', mbps });
const keep = { mode: 'keep' };
const daytime = {
  4: { ingress: limit(100) }, 6: { ingress: limit(100) }, 10: { ingress: limit(100) },
  12: { ingress: limit(6) }, 2: { ingress: limit(60) },
};

test('a per-port policy has a complete, sorted set of independent rate pairs', () => {
  const policy = normalizeRateRequest({ ports: [12, '02', 10, 6, 4], portRates: daytime });
  assert.deepEqual(policy.ports, ['2', '4', '6', '10', '12']);
  assert.deepEqual(policy.portRates[2].egress, { mode: 'keep', mbps: 0 });
  assert.deepEqual(groupPortRates(policy).map((g) => [g.ports, g.ingress.mbps]), [
    [['2'], 60], [['4', '6', '10'], 100], [['12'], 6],
  ]);
  assert.match(describePortRates(policy), /端口 4、6、10.*入口 100 Mbps.*出口 保持不变/);
  assert.deepEqual(normalizeRateRequest({ portRates: daytime }), policy);
  assert.deepEqual(normalizeRateRequest({}, policy), policy);
  assert.deepEqual(normalizeRateRequest({ portRates: null, ingress: limit(6) }, policy),
    normalizeRateRequest({ ports: policy.ports, ingress: limit(6) }));
  const mixed = normalizeRateRequest({ portRates: { '01': { ingress: limit(0), egress: limit(12.5) } } });
  assert.deepEqual(mixed.portRates[1], { ingress: { mode: 'unlimited', mbps: 0 }, egress: limit(12.5) });
});

test('invalid or ambiguous per-port selections cannot silently change the target set', () => {
  for (const portRates of [[], {}, 'all', 5, false, { 0: daytime[2] }, { 1: null },
    { 1: { ingress: keep, egress: keep } }, { 1: { ingress: limit('') } },
    { 1: { egress: limit(10001) } }, { 2: daytime[2] }, { 1: daytime[2], '01': daytime[4] },
    { 1: daytime[2], 2: daytime[4] }]) {
    assert.throws(() => normalizeRateRequest({ ports: [1], portRates }));
  }
  assert.throws(() => normalizeRateRequest({ portRates: daytime, ingress: limit(20) }), /同时使用/);
  assert.throws(() => normalizeRateRequest({ ingress: limit(20) }, { portRates: daytime }), /同时使用/);
  assert.throws(() => normalizeRateRequest({ portRates: { 10: { egress: limit(-1) } } }), /端口 10 出口/);
});

test('1024-based conversion, form shortcuts, chart and live units agree', () => {
  assert.deepEqual(RATE_PRESETS, [50, 100, 200, 400, 500, 600]);
  assert.equal(mbpsToKbps(100), 102400);
  assert.equal(mbpsToKbps(6), 6144);
  assert.equal(mbpsToHexKbps(100), '19000');
  assert.equal(mbpsToHexKbps(6), '1800');
  assert.equal(mbpsToHexKbps(0), '0');
  assert.equal(formatChartVal(12800, 'Mbps'), '100 Mbps');
  assert.equal(mbpsToKbPerSecond(100), 12800);
  assert.equal(formatThroughput(102400), '100.00 Mbps');
  for (const value of [0, 1, 64, 6000, 6144, 12345, 102400, 10240000]) {
    assert.equal(mbpsToKbps(kbpsToMbps(value)), value);
  }
});

test('empty, negative and sub-Kbps inputs cannot become unlimited', () => {
  for (const value of [null, '', ' ', false, [], NaN, Infinity, -1, 0.0001, 10001]) {
    assert.throws(() => normalizeRateConfig(limit(value)));
  }
  assert.equal(normalizeRateConfig(limit('0')).mode, 'unlimited');
  assert.equal(normalizeRateConfig(keep).mode, 'keep');
  assert.deepEqual(normalizeRateRequest({ ports: ['02', 1, '2'], ingress: limit(100) }).ports, ['1', '2']);
  for (const ports of [[], [0], [-2], ['1', 'bad'], ['0.5'], '1', [true]]) {
    assert.throws(() => normalizeRateRequest({ ports, ingress: limit(100) }));
  }
  assert.throws(() => normalizeRateRequest({ ports: [1], ingress: keep, egress: keep }));
});

const raw = (id) => id + ';1;0;145;0;19000;1770;' + parseInt('1101101101110110000', 2);
test('SLP reads short pages, deduplicates, and fails on incomplete data', async () => {
  const requests = [];
  const rows = await readSlpTable(({ port }) => {
    requests.push(port.para.start);
    const pl = [1, 2, 3, 4, 5].slice(port.para.start, port.para.start + 2).map((id) => ({ data: raw(id) }));
    return { port: { count: { pl: 5 }, pl } };
  }, 'port', 'pl', 10);
  assert.deepEqual(requests, [0, 2, 4]);
  assert.deepEqual(decodePortPlTable(rows).map((p) => p.id), ['1', '2', '3', '4', '5']);
  await assert.rejects(readSlpTable(() => ({ port: { count: { pl: 2 }, pl: [raw(1)] } }), 'port', 'pl', 10), /不完整/);
});

for (const source of ['cloud', 'local']) {
  test(source + ' SLP applies five ports from one snapshot in three batches, validating before write', async () => {
    let reads = 0;
    const writes = [];
    const send = async (request) => {
      if (request.method === 'set') {
        writes.push(request.port);
        return {};
      }
      reads++;
      return { port: { count: { pl: 12 }, pl: Array.from({ length: 12 }, (_, i) => raw(i + 1)) } };
    };
    const client = source === 'cloud' ? new TpLinkCloudClient(() => ({})) : new SlpLocalSwitchClient({ host: 'fake.invalid' });
    if (source === 'cloud') client.passthrough = (_project, _device, body) => send(body);
    else client.ds = send;
    const input = { projectId: 'p', devId: 'd', portIds: Object.keys(daytime), portRates: daytime };
    const { appliedCount, changes } = await client.setPortRateLimits(input);
    assert.equal(reads, 1);
    assert.equal(appliedCount, 5);
    assert.deepEqual(changes.map((c) => c.targetIngressMbps), [60, 100, 100, 100, 6]);
    assert.deepEqual(writes.map((w) => [w.filter[0].id, w.para.ingress_bandwidth, w.para.egress_bandwidth]), [
      ['2', 'f000', '1770'], ['4,6,10', '19000', '1770'], ['12', '1800', '1770'],
    ]);
    assert.ok(writes.every((w) => w.para.poe_limit === 145 && w.para.sp_dp === '1000MF'));
    await assert.rejects(client.setPortRateLimits({ ...input, portRates: {
      ...daytime, 12: { egress: limit(2000) },
    } }), /端口 12 出口.*超过/);
    await assert.rejects(client.setPortRateLimits({ ...input, portIds: [1, 13], portRates: {
      1: daytime[4], 13: daytime[12],
    } }), /不存在端口 13/);
    assert.equal(writes.length, 3);
  });

  test(source + ' SLP batches ports, retains PoE and keeps exact Kbps on rate and PVID writes', async () => {
    const writes = [];
    const send = async (request) => {
      if (request.method === 'set') {
        writes.push(request.port);
        return {};
      }
      if (request.vlan) return { vlan: { vlan_mode: { mode: 'port_vlan' } } };
      return { port: { count: { pl: 2 }, pl: [raw(1), raw(2)] } };
    };
    const cloud = source === 'cloud';
    const client = cloud ? new TpLinkCloudClient(() => ({})) : new SlpLocalSwitchClient({ host: 'fake.invalid' });
    if (cloud) client.passthrough = (_project, _device, body) => send(body);
    else client.ds = send;
    const input = { projectId: 'p', devId: 'd', portIds: ['1', '2'], ingressConfig: limit(6), egressConfig: keep };
    const { changes } = await client.setPortRateLimits(input);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].filter[0].id, '1-2');
    assert.equal(writes[0].para.ingress_bandwidth, '1800');
    assert.equal(writes[0].para.egress_bandwidth, '1770');
    assert.equal(writes[0].para.poe_limit, 145);
    assert.equal(writes[0].para.sp_dp, '1000MF');
    assert.equal(changes[0].previousIngressMbps, 100);
    assert.equal(changes[0].targetIngressMbps, 6);
    const setPvid = (map) => cloud ? client.setPortPvids('p', 'd', map) : client.setPortPvids(map);
    await assert.rejects(setPvid({ 1: 5, 3: 10 }), /不存在端口/);
    await assert.rejects(setPvid({}), /PVID/);
    assert.equal(writes.length, 1);
    await setPvid({ 1: 5 });
    assert.equal(writes[1].para.ingress_bandwidth, '19000');
    assert.equal(writes[1].para.egress_bandwidth, '1770');
    assert.equal(writes[1].para.pvid, '5');
    await assert.rejects(client.setPortRateLimits({ ...input, ingressConfig: limit(2000) }), /超过/);
    assert.equal(writes.length, 2);
  });
}

test('Easy Smart groups by resolved rates, retains each original value and verifies all ports once', async () => {
  const client = new EasySmartSwitchClient({ host: 'fake.invalid' });
  let reads = 0;
  const writes = [];
  const ports = [1, 2, 3, 4].map((id) => ({
    id: String(id), ingressKbps: 12345, egressKbps: id === 2 ? 6001 : 6000, maxMbps: 100,
  }));
  client.getPorts = async () => {
    reads++;
    return { ports: ports.map((p) => ({
      ...p, ingressMbps: kbpsToMbps(p.ingressKbps), egressMbps: kbpsToMbps(p.egressKbps),
    })), formMeta: {} };
  };
  client._submitBandwidthBatch = async (_meta, ids, ingressKbps, egressKbps) => {
    writes.push([ids, ingressKbps, egressKbps]);
    for (const id of ids) Object.assign(ports[id - 1], { ingressKbps, egressKbps });
    return { status: 200 };
  };
  const portRates = { 1: daytime[12], 2: daytime[12], 3: daytime[12], 4: { ingress: keep, egress: limit(0) } };
  const { changes } = await client.setPortRateLimits({ portIds: [1, 2, 3, 4], portRates });
  assert.equal(reads, 2);
  assert.deepEqual(writes, [[['1', '3'], 6144, 6000], [['2'], 6144, 6001], [['4'], 12345, 0]]);
  assert.equal(changes[3].actualIngressMbps, kbpsToMbps(12345));
  assert.equal(changes[3].actualEgressMbps, 0);
  await assert.rejects(client.setPortRateLimits({ portRates: { ...portRates, 4: { ingress: limit(101) } } }), /端口 4 入口.*超过/);
  assert.equal(writes.length, 3);
});

test('failed writes identify submitted, failing and unsent ports on both transports', async () => {
  const slp = new SlpLocalSwitchClient({ host: 'fake.invalid' });
  const easy = new EasySmartSwitchClient({ host: 'fake.invalid' });
  for (const client of [slp, easy]) {
    let sends = 0;
    const send = async () => {
      if (++sends === 2) throw new Error('offline');
      return { status: 200 };
    };
    client.ds = send;
    client._submitBandwidthBatch = send;
    client.getPorts = async () => ({ ports: Object.keys(daytime).map((id) => ({ id, egressKbps: 0 })) });
    await assert.rejects(client.setPortRateLimits({ portRates: daytime }),
      /第 2\/3 批端口 4、6、10.*offline.*已提交端口 2.*尚未提交端口 12/);
    assert.equal(sends, 2);
  }
});

test('Easy Smart CGI receives decimal Kbps and verifies the readback', async () => {
  const client = new EasySmartSwitchClient({ host: 'fake.invalid' });
  let ingress = 6144;
  client.authedRequest = async (path, options) => {
    if (path === '/QosBandWidthControlRpm.htm') {
      return { status: 200, text: 'var portNumber=1;var bcInfo=[' + ingress + ',6000,0];' };
    }
    if (path.endsWith('.htm')) return { status: 200, text: '' };
    const form = new URLSearchParams(options.body ?? path.split('?')[1]);
    assert.equal(form.get('igrRate'), '102400');
    assert.equal(form.get('egrRate'), '6000');
    ingress = Number(form.get('igrRate'));
    return { status: 200, text: '' };
  };
  const { changes } = await client.setPortRateLimits({ portIds: [1], ingressConfig: limit(100), egressConfig: keep });
  assert.equal(changes[0].previousIngressMbps, 6);
  assert.equal(changes[0].actualIngressMbps, 100);
  assert.equal(changes[0].targetEgressKbps, 6000);
});

test('Easy Smart never accepts a missing port or zero as a successful positive limit', async () => {
  for (const missing of [true, false]) {
    const client = new EasySmartSwitchClient({ host: 'fake.invalid' });
    let written = false;
    client.getPorts = async () => ({
      ports: written && missing ? [] : [{ id: '1', ingressKbps: 0, egressKbps: 0 }],
      formMeta: {},
    });
    client._submitBandwidthBatch = async () => { written = true; return { status: 200 }; };
    await assert.rejects(client.setPortRateLimits({ portIds: [1], ingressConfig: limit(0.0625) }), /回读|未按预期/);
  }
});

test('VLAN copy retains a valid PVID for every target port, including high port numbers', () => {
  assert.deepEqual(bitmaskToPortList('0x800000000001', 48), [1, 48]);
  const plan = buildSafeVlanCopyPlan({
    enabled: true, vlans: [{ vid: 3, untaggedPorts: [1, 8] }], pvids: { 1: 3, 2: 5 },
  }, 2);
  assert.deepEqual(plan.defaultVlan.untaggedPorts, [2]);
  assert.deepEqual(plan.pvids, { 1: 3, 2: 1 });
  assert.equal(plan.warnings.length, 1);
});
