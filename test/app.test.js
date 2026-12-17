import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { Store } from '../src/store.js';
import { createNetwork } from '../src/network.js';
import { LocalSwitchManager } from '../src/drivers/index.js';
import { SlpLocalSwitchClient } from '../src/drivers/slpLocalDriver.js';
import { getLocalSecondInfo } from '../src/scheduler.js';

async function fixture(t, interfaces = [], onRestart = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tplink-api-'));
  const store = new Store(path.join(dir, 'store.json'));
  const driver = new SlpLocalSwitchClient({ host: 'mock.invalid' });
  const writes = [];
  driver.ds = async (body) => {
    if (body.method === 'get' && body.port) return { port: { pl: ['1;1;0;0;0;19000;0;0', '2;1;0;0;0;0;0;0'] } };
    if (body.method === 'get' && body.vlan?.name) return { vlan: { vlan_mode: { mode: '802.1q_vlan' } } };
    if (body.method === 'get' && body.vlan?.table) return { vlan: { q: ['Default;1;3;0'] } };
    writes.push(body);
    return {};
  };
  const client = { listDevices: async () => [], clearSession() {} };
  const localSwitchManager = { getClient: async () => driver, invalidate() {} };
  const network = createNetwork(store, {}, () => interfaces);
  const app = createApp({ store, client, localSwitchManager, network, onRestart, legacyStorePath: path.join(dir, 'old.json') });
  const server = http.createServer(app.handleHttpRequest);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { force: true, recursive: true });
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const api = async (route, method = 'GET', body = undefined, status = 200) => {
    const response = await fetch(url + '/api/' + route, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, route + ': ' + (data.error || response.status));
    return data;
  };
  return { store, writes, url, api, network, scheduler: app.scheduler, devices: app.deviceService };
}

test('HTTP API and scheduler use the same SLP write units with local device data', async (t) => {
  const { api, url, writes, store } = await fixture(t);
  for (const file of ['/', '/app.js', '/rateLimits.js', '/policyRates.js', '/policyDisplay.js', '/ports.js',
    '/rateControls.js', '/display.js', '/speedChart.js', '/networkSettings.js', '/networkAddresses.js', '/serviceRestart.js',
    '/webUnlock.js', '/schedule.js', '/timeEditor.js']) {
    const response = await fetch(url + file);
    assert.equal(response.status, 200);
    await response.text();
  }
  const status = await api('status');
  assert.equal(status.kbpsPerMbps, 1024);
  assert.equal(status.supportsPortRates, true);
  assert.equal(status.supportsTriggerTimes, true);
  assert.equal(status.supportsTriggerSeconds, true);
  assert.equal(status.schedulerRunning, false);
  const { switch: sw } = await api('local-switches', 'POST', {
    host: 'mock.invalid', skipVerify: true, name: 'Test',
  }, 201);
  const device = 'devices/' + encodeURIComponent(sw.deviceIndex);
  await api(device + '/ports/1/comment', 'PUT', { comment: 'desk' });
  const { ports } = await api(device + '/ports');
  assert.equal(ports[0].ingressMbps, 100);
  assert.equal(ports[0].comment, 'desk');
  assert.equal(store.getLocalSwitch(sw.id).portCount, 2);
  const body = { ports: ['1'], ingress: { mode: 'limit', mbps: 100 } };
  await api(device + '/ports/apply', 'POST', body);
  assert.equal(writes[0].port.para.ingress_bandwidth, '19000');
  const { policy } = await api('policies', 'POST', {
    ...body, deviceIndex: sw.deviceIndex, name: 'test', triggerTime: '12:00',
  }, 201);
  await api('policies/' + policy.id, 'PUT', { ingress: { mode: 'limit', mbps: 6 } });
  await api('policies/' + policy.id + '/run', 'POST');
  assert.equal(writes[1].port.para.ingress_bandwidth, '1800');
  assert.equal((await api('logs')).logs.length, 2);
  const { vlan } = await api(device + '/vlan');
  assert.deepEqual(vlan.vlans[0].untaggedPorts, [1, 2]);
  await api(device + '/vlan/pvid', 'PUT', { ports: [1], pvid: 1 });
  assert.equal(writes[2].port.para.ingress_bandwidth, '19000');
  await api('local-switches/' + sw.id, 'DELETE');
  assert.deepEqual(store.getPortComments(sw.deviceIndex), {});
  assert.equal(store.getPolicy(policy.id).enabled, false);
});

test('multi-time API roundtrip, conflicts, bulk changes and rollback leave device settings untouched', async (t) => {
  const { api, store, writes } = await fixture(t);
  const { deviceIndex } = store.addLocalSwitch({ host: 'mock.invalid' });
  const day = { name: '白天', triggerTime: '00:02', deviceIndex, ports: [1, 2], ingress: { mode: 'limit', mbps: 100 } };
  const peak = { name: '晚高峰', deviceIndex, ports: [1, 2], ingress: { mode: 'unlimited' }, triggerTimes: ['17:30', '12:00', '12:00'] };
  const a = (await api('policies', 'POST', day, 201)).policy;
  const b = (await api('policies', 'POST', peak, 201)).policy;
  assert.deepEqual(a.triggerTimes, ['00:02:00']);
  assert.deepEqual(b.triggerTimes, ['12:00:00', '17:30:00']);
  assert.equal(b.triggerTime, '12:00:00');
  assert.ok(b.triggerTimes.includes(b.nextTriggerTime));
  assert.deepEqual((await api('policies')).policies[1].triggerTimes, b.triggerTimes);
  const path = 'policies/' + a.id;
  await api(path, 'PUT', { triggerTimes: [] }, 400);
  await api(path, 'PUT', { triggerTimes: ['00:02', '17:30'] }, 409);
  await api('policies', 'POST', { ...day, triggerTime: '12:00' }, 409);
  const editA = { id: a.id, revision: 0, triggerTimes: ['00:02:00', '12:00:00'] };
  const editB = { id: b.id, revision: 0, triggerTimes: ['17:30:00'] };
  const save = async (edits, code) => api('policy-times', 'PUT', { edits }, code);
  const original = fs.readFileSync(store.filePath, 'utf8');
  await save([editA], 409);
  await save([editA, { ...editB, revision: 2 }], 409);
  await save([editA, editA], 400);
  await save([editA, { ...editB, triggerTimes: ['1:00'] }], 400);
  assert.equal(fs.readFileSync(store.filePath, 'utf8'), original);
  const persist = store._writeSync.bind(store);
  store._writeSync = () => { throw new Error('disk full'); };
  await save([editA, editB], 500);
  assert.deepEqual(store.getPolicy(b.id).triggerTimes, b.triggerTimes);
  store._writeSync = persist;
  const updated = (await save([editA, editB], 200)).policies;
  assert.deepEqual(updated.map((p) => p.triggerTimes), [editA.triggerTimes, editB.triggerTimes]);
  assert.equal(updated[0].revision, 1);
  assert.equal(updated[1].ingress.mode, 'unlimited');
  assert.deepEqual(new Store(store.filePath).getPolicy(a.id).triggerTimes, editA.triggerTimes);
  const clone = (await api(path + '/clone', 'POST', {}, 201)).policy;
  assert.equal(clone.enabled, false);
  assert.deepEqual(clone.triggerTimes, editA.triggerTimes);
  await api('policies/' + clone.id, 'PUT', { enabled: false, triggerTimes: ['17:30'] });
  await api('policies/' + clone.id + '/toggle', 'PATCH', { enabled: true }, 409);
  assert.equal(store.getPolicy(clone.id).enabled, false);
  assert.equal(writes.length, 0);
});

test('both time editors share second precision, validation and conflict checks', async (t) => {
  const { api, store, writes } = await fixture(t);
  const { deviceIndex } = store.addLocalSwitch({ host: 'mock.invalid' });
  const base = { deviceIndex, name: 'test', ports: [1], ingress: { mode: 'limit', mbps: 60 } };
  const first = (await api('policies', 'POST', { ...base, triggerTimes: ['17:20:15', '17:20:00', '17:20'] }, 201)).policy;
  assert.deepEqual(first.triggerTimes, ['17:20:00', '17:20:15']);
  const other = { ...base, ingress: { mode: 'unlimited' } };
  await api('policies', 'POST', { ...other, triggerTime: '17:20' }, 409);
  await api('policies', 'POST', { ...other, triggerTime: '17:20:16' }, 201);
  const save = (time, code) => api('policy-times', 'PUT',
    { edits: [{ id: first.id, revision: 0, triggerTimes: ['17:20', time] }] }, code);
  await save('17:20:60', 400);
  await save('17:20:16', 409);
  const saved = await save('17:20:17', 200);
  assert.deepEqual(saved.policies[0].triggerTimes, ['17:20:00', '17:20:17']);
  assert.deepEqual(new Store(store.filePath).getPolicy(first.id).triggerTimes, saved.policies[0].triggerTimes);
  assert.equal(writes.length, 0);
});

test('the unlock API issues a countdown, preserves it on refresh and skips verification during the wait', async (t) => {
  const { api, url, store } = await fixture(t);
  store.setWebPassword('test-fixture-only');
  let checks = 0;
  store.verifyWebPassword = () => { checks++; return false; };
  const submit = () => fetch(url + '/api/web-auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'fixture-input' }),
  });
  const status = () => api('web-auth/status');
  assert.equal((await status()).retryAfterMs, 0);
  const failure = await submit();
  assert.equal(failure.status, 401);
  assert.equal(failure.headers.get('Retry-After'), '10');
  assert.equal((await failure.json()).retryAfterMs, 10000);
  const refreshed = await status();
  assert.ok(refreshed.locked && refreshed.retryAfterMs > 0 && refreshed.retryAfterMs <= 10000);
  assert.equal(refreshed.retryAfterSec, Math.ceil(refreshed.retryAfterMs / 1000));
  const blocked = await submit();
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('Set-Cookie'), null);
  const wait = await blocked.json();
  assert.equal(blocked.headers.get('Retry-After'), String(wait.retryAfterSec));
  assert.ok(wait.retryAfterMs > 0 && wait.retryAfterMs <= refreshed.retryAfterMs);
  assert.equal(checks, 1);
  const afterRestart = new Store(store.filePath);
  assert.ok(afterRestart.webLoginWaitMs() > 0);
  assert.equal(afterRestart.data.webAuth.loginCooldown.failures, 1);
});

test('service restart requires explicit confirmation for the current instance and rejects busy or repeated requests', async (t) => {
  let count = 0;
  const { api, scheduler, network, url, devices } = await fixture(t, [], () => { count++; });
  const { service } = await api('config');
  assert.ok(service.canRestart);
  assert.deepEqual((await api('status')).service, service);
  const body = { instanceId: service.instanceId, confirm: true };
  const path = 'service/restart';
  await api(path, 'GET', undefined, 404);
  await api(path, 'POST', { ...body, confirm: false }, 400);
  await api(path, 'POST', { ...body, instanceId: 'previous' }, 409);
  const wrongOrigin = await fetch(url + '/api/' + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Origin: 'https://other.invalid' },
  });
  assert.equal(wrongOrigin.status, 403);
  scheduler.active.set('test', Promise.resolve());
  await api(path, 'POST', body, 409);
  scheduler.active.clear();
  devices.queues.set('cloud', Promise.resolve());
  await api(path, 'POST', body, 409);
  devices.queues.clear();
  network.saving = true;
  await api(path, 'POST', body, 409);
  network.saving = false;
  assert.equal(count, 0);
  const result = await api(path, 'POST', body, 202);
  assert.equal(result.instanceId, body.instanceId);
  await api(path, 'POST', body, 409);
  assert.equal(count, 1);
});

test('restart uses the website access gate and does not run when the app has no process manager', async (t) => {
  const { api, store } = await fixture(t);
  const { service } = await api('config');
  assert.equal(service.canRestart, false);
  const body = { confirm: true, instanceId: service.instanceId };
  await api('service/restart', 'POST', body, 403);
  store.setWebPassword('local-test-only');
  assert.equal((await api('service/restart', 'POST', body, 401)).requireWebAuth, true);
});

test('stale network forms cannot silently discard an IPv6 selection', async (t) => {
  const { api, store } = await fixture(t);
  const before = store.getPublicConfig();
  const result = await api('network-config', 'PUT', {
    port: 4820, lanAccessEnabled: true, disabledLanIps: ['192.0.2.1', 'fe80::1%12'],
  }, 409);
  assert.match(result.error, /刷新/);
  assert.deepEqual(store.getPublicConfig(), before);
});

test('per-port HTTP policy persists, clones, runs once per minute and switches back to uniform', async (t) => {
  const { store, api, writes, scheduler, devices } = await fixture(t);
  const { deviceIndex } = store.addLocalSwitch({ host: 'mock.invalid' });
  const portRates = {
    1: { ingress: { mode: 'keep' }, egress: { mode: 'limit', mbps: 6 } },
    2: { ingress: { mode: 'limit', mbps: 60 }, egress: { mode: 'unlimited' } },
  };
  const { policy } = await api('policies', 'POST', {
    deviceIndex, name: '白天', ports: [2, 1], triggerTime: '00:02', portRates,
  }, 201);
  assert.deepEqual(policy.ports, ['1', '2']);
  assert.equal('ingress' in policy, false);
  const path = 'policies/' + policy.id;
  await api(path, 'PUT', { name: '白天限速' });
  await api(path, 'PUT', { ports: [1] }, 400);
  await api(path, 'PUT', { ingress: { mode: 'limit', mbps: 100 } }, 400);
  const { policy: copy } = await api(path + '/clone', 'POST', {}, 201);
  assert.deepEqual(copy.portRates, policy.portRates);
  await api('policies/' + copy.id, 'PUT', { enabled: false, portRates: { 1: portRates[2] } });
  assert.deepEqual(new Store(store.filePath).getPolicy(policy.id).portRates, policy.portRates);
  const now = new Date(2026, 11, 14, 0, 2, 0, 200);
  scheduler.tick(now);
  scheduler.tick(now);
  await devices.drain();
  assert.deepEqual(writes.map(({ port }) => [port.filter[0].id, port.para.ingress_bandwidth, port.para.egress_bandwidth]), [
    ['1', '19000', '1800'], ['2', 'f000', '0'],
  ]);
  const logs = (await api('logs')).logs;
  assert.equal(logs.length, 1);
  assert.equal(logs[0].triggerType, 'schedule');
  assert.equal(logs[0].changes.length, 2);
  assert.deepEqual(logs[0].portRates, policy.portRates);
  assert.match(store.getPolicy(policy.id).lastRunSummary, /端口 1.*出口 6 Mbps.*端口 2.*入口 60 Mbps/);
  await api(path + '/run', 'POST');
  assert.equal(writes.length, 4);
  const { policy: uniform } = await api(path, 'PUT', { portRates: null, ingress: { mode: 'limit', mbps: 10 } });
  assert.equal('portRates' in uniform, false);
  assert.equal(uniform.egress.mode, 'keep');
  await api(path + '/run', 'POST');
  assert.equal(writes[4].port.filter[0].id, '1-2');
  assert.deepEqual((await api('logs')).logs[1].portRates, policy.portRates);
  const endpoint = 'devices/' + encodeURIComponent(deviceIndex) + '/ports/apply';
  await api(endpoint, 'POST', { ports: [1], portRates }, 400);
  assert.equal(writes.length, 5);
  const manual = await api(endpoint, 'POST', { portRates });
  assert.equal(manual.result.appliedCount, 2);
  assert.deepEqual(manual.log.portRates, policy.portRates);
});

test('compatible 00:02 policies merge in one save, retain history and reject stale or in-flight proposals', async (t) => {
  const { api, store, scheduler, writes } = await fixture(t);
  const { deviceIndex } = store.addLocalSwitch({ host: 'mock.invalid' });
  for (const [ports, mbps] of [[[4, 6, 10], 100], [[12], 6], [[2], 60]]) {
    store.createPolicy({ name: '白天', deviceIndex, triggerTime: '00:02', ports, ingress: { mode: 'limit', mbps } });
  }
  const [first, second] = (await api('policies')).policies;
  const endpoint = 'policies/' + first.id + '/merge';
  const proposal = { sources: first.mergeSources };
  assert.equal(proposal.sources.length, 3);
  const history = store.addLog({ policyId: second.id, status: 'success' });
  await api(endpoint, 'POST', { sources: proposal.sources.slice(1) }, 409);
  scheduler.active.set(second.id, Promise.resolve());
  await api(endpoint, 'POST', proposal, 409);
  scheduler.active.delete(second.id);
  // Cover a second boundary between the HTTP request and the merge check.
  const triggeredKeys = [0, 1000, 2000].map((delta) => getLocalSecondInfo(new Date(Date.now() + delta)).secondKey);
  store.patchPolicyRuntime(first.id, { triggeredKeys });
  await api(endpoint, 'POST', proposal, 409);
  store.patchPolicyRuntime(first.id, { triggeredKeys: [] });
  store.updatePolicy(second.id, { ingress: { mode: 'limit', mbps: 6 } });
  await api(endpoint, 'POST', proposal, 409);
  const sources = (await api('policies')).policies[0].mergeSources;
  const save = store._writeSync.bind(store);
  store._writeSync = () => { throw new Error('disk full'); };
  await api(endpoint, 'POST', { sources }, 500);
  assert.equal(store.listPolicies().length, 3);
  let saves = 0;
  store._writeSync = (data) => { saves++; save(data); };
  const { policy } = await api(endpoint, 'POST', { sources });
  assert.equal(saves, 1);
  assert.equal(policy.id, first.id);
  assert.equal(policy.lastRunAt, null);
  assert.deepEqual(policy.ports, ['2', '4', '6', '10', '12']);
  assert.deepEqual(policy.ports.map((id) => policy.portRates[id].ingress.mbps), [60, 100, 100, 100, 6]);
  assert.ok(policy.ports.every((id) => policy.portRates[id].egress.mode === 'keep'));
  assert.equal('ingress' in policy, false);
  const reloaded = new Store(store.filePath);
  assert.equal(reloaded.listPolicies().length, 1);
  assert.deepEqual(reloaded.getPolicy(first.id).portRates, policy.portRates);
  assert.deepEqual(reloaded.listLogs(), [history]);
  assert.equal(writes.length, 0);
  await api(endpoint, 'POST', { sources }, 409);
  await api('policies/' + first.id, 'PUT', { revision: 0, portRates: null, ingress: first.ingress, ports: first.ports }, 409);
  for (const [action, method] of [['/toggle', 'PATCH'], ['/clone', 'POST'], ['/run', 'POST'], ['', 'DELETE']]) {
    await api('policies/' + first.id + action, method, { revision: 0 }, 409);
  }
  assert.equal(writes.length, 0);
  assert.deepEqual(store.getPolicy(first.id).portRates, policy.portRates);
  const current = await api('policies/' + first.id + '/toggle', 'PATCH', { revision: policy.revision });
  assert.equal(current.policy.enabled, false);
  await api('policies/' + first.id, 'DELETE', { revision: current.policy.revision });
  assert.equal(store.listPolicies().length, 0);
});

test('invalid writes are rejected before dispatch and malformed JSON gets a useful error', async (t) => {
  const { api, store, writes } = await fixture(t);
  const sw = store.addLocalSwitch({ host: 'mock.invalid' });
  const device = 'devices/' + encodeURIComponent(sw.deviceIndex);
  await api('policies', 'POST', null, 400);
  await api('policies', 'POST', { name: 'test', deviceIndex: sw.deviceIndex, ports: [0] }, 400);
  await api(device + '/ports/apply', 'POST', { ports: [1], ingress: { mode: 'limit', mbps: '' } }, 400);
  await api(device + '/vlan/mode', 'PUT', { enabled: 'false' }, 400);
  await api(device + '/vlan', 'DELETE', { vids: [1, 2] }, 400);
  await api(device + '/vlan/pvid', 'PUT', { pvids: {} }, 400);
  await api(device + '/vlan', 'POST', { vid: 2, taggedPorts: [1], untaggedPorts: [1] }, 400);
  assert.equal(writes.length, 0);
  assert.equal(store.logCount, 0);
  assert.equal((await api('status')).stats.localSwitches, 1);
});

test('settings preserve the bound port until restart and report actual environment overrides', async (t) => {
  const { api, store } = await fixture(t);
  const { network } = await api('network-config', 'PUT', { port: 4820, lanAccessEnabled: false });
  assert.equal(network.activePort, 3780);
  assert.equal(network.savedPort, 4820);
  assert.equal(network.restartRequired, true);
  const runtime = createNetwork(store, { HOST: '::1', PORT: '99999' }, () => []);
  assert.equal(runtime.url, 'http://[::1]:4820');
  assert.equal(runtime.buildNetworkConfigPayload().portViaEnv, false);
});

test('per-family and scoped IPv6 selections survive HTTP saves and a store reload', async (t) => {
  const interfaces = [
    { address: '192.0.2.1', family: 'IPv4' },
    { address: '2001:db8::1', family: 'IPv6' },
    { address: 'fe80::1%7', family: 'IPv6' },
    { address: 'fe80::1%8', family: 'IPv6' },
  ];
  const { api, store } = await fixture(t, interfaces);
  const before = (await api('network-config')).network;
  assert.equal(before.ipv6LanEnabled, false);
  assert.deepEqual(before.savedExposedLanIps, ['192.0.2.1']);
  const { network } = await api('network-config', 'PUT', {
    ipv4LanEnabled: false, ipv6LanEnabled: true, disabledLanIps: ['FE80::1%7', 'fe80::1%7', '2001:DB8::0008'],
  });
  assert.equal(network.restartRequired, true);
  assert.deepEqual(network.savedExposedLanIps, ['2001:db8::1', 'fe80::1%8']);
  assert.deepEqual(network.staleDisabledIps, ['2001:db8::8']);
  const reloaded = new Store(store.filePath);
  const saved = reloaded.getPublicConfig();
  assert.deepEqual(saved.disabledLanIps, ['fe80::1%7', '2001:db8::8']);
  assert.equal(saved.ipv4LanEnabled, false);
  assert.equal(saved.ipv6LanEnabled, true);
  const next = createNetwork(reloaded, {}, () => interfaces);
  assert.deepEqual(next.activeBindPlan.bindHosts, ['127.0.0.1', '::1', '2001:db8::1', 'fe80::1%8']);
  assert.equal(next.buildNetworkConfigPayload().restartRequired, false);
  for (const invalid of [{ disabledLanIps: ['bad'] }, { disabledLanIps: ['::1%7'] },
    { disabledLanIps: [false] }, { ipv4LanEnabled: 'false' }, { ipv6LanEnabled: 1 }, { lanAccessEnabled: null }]) {
    await api('network-config', 'PUT', invalid, 400);
  }
  assert.deepEqual(store.getPublicConfig(), saved);
});

test('custom IPv6 choices persist by adapter, reject unknown selections and do not expand to other cards', async (t) => {
  const interfaces = [
    { name: 'WLAN', address: '2001:db8::11', family: 'IPv6' },
    { name: 'WLAN', address: '2001:db8::12', family: 'IPv6' },
    { name: 'Ethernet', address: '192.0.2.1', family: 'IPv4' },
  ];
  const { api, store } = await fixture(t, interfaces);
  const network = (await api('network-config')).network;
  const body = {
    lanAccessEnabled: true, ipv4LanEnabled: false, ipv6LanEnabled: true, customLanAccess: true,
    selectedLanKeys: [network.interfaces[0].key],
  };
  const saved = (await api('network-config', 'PUT', body)).network;
  assert.deepEqual(saved.savedExposedLanIps, ['2001:db8::11']);
  await api('network-config', 'PUT', { ...body, selectedLanKeys: ['not-a-local-nic'] }, 400);
  await api('network-config', 'PUT', { ...body, disabledLanIps: [] }, 400);
  const runtime = createNetwork(new Store(store.filePath), {}, () => [
    { name: 'WLAN', address: '2001:db8::90', family: 'IPv6' },
    interfaces[1], interfaces[2], { name: 'New', address: '2001:db8::11', family: 'IPv6' },
  ]);
  assert.deepEqual(runtime.activeBindPlan.bindHosts, ['127.0.0.1', '::1', '2001:db8::90']);
});

test('concurrent device lookups share a pending client and retry after construction failure', async () => {
  const manager = new LocalSwitchManager(() => ({ host: 'mock.invalid' }));
  let attempts = 0;
  manager.createClientForConfig = async () => {
    if (++attempts === 1) throw new Error('unavailable');
    return { client: {} };
  };
  await assert.rejects(manager.getClient('a'), /unavailable/);
  const [a, b] = await Promise.all([manager.getClient('a'), manager.getClient('a')]);
  assert.equal(a, b);
  assert.equal(attempts, 2);
});
