import test from 'node:test';
import assert from 'node:assert/strict';
import { kbpsToMbps, mbpsToKbps, mbpsToKbPerSecond, normalizeRateConfig, RATE_PRESETS } from '../public/rateLimits.js';
import { formatChartVal } from '../public/speedChart.js';
import { formatThroughput } from '../public/display.js';
import { normalizeRateRequest } from '../src/policy.js';
import { TpLinkCloudClient, decodePortPlTable, mbpsToHexKbps } from '../src/tplinkClient.js';
import { SlpLocalSwitchClient } from '../src/drivers/slpLocalDriver.js';
import { EasySmartSwitchClient } from '../src/drivers/easySmartDriver.js';
import { readSlpTable } from '../src/drivers/slpTables.js';
import { buildSafeVlanCopyPlan, bitmaskToPortList } from '../src/vlanUtils.js';

const limit = (mbps) => ({ mode: 'limit', mbps });
const keep = { mode: 'keep' };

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
