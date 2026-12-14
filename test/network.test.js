import test from 'node:test';
import assert from 'node:assert/strict';
import { getLanInterfaces, resolveBindPlan, createNetwork } from '../src/network.js';
import { normalizeIpList } from '../src/ipAddresses.js';
import { createListenerManager } from '../src/listeners.js';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import { addressScope, formatEndpoint } from '../public/networkAddresses.js';

const nics = {
  Ethernet: [
    { address: '192.0.2.10', family: 'IPv4', netmask: '255.255.255.0' },
    { address: '2001:DB8:0:0::10', family: 'IPv6', cidr: '2001:db8::10/64', scopeid: 0 },
    { address: 'fe80::1', family: 'IPv6', scopeid: 7 },
  ],
  'VMware 1': [
    { address: '192.0.2.11', family: 'IPv4' },
    { address: 'fe80::1', family: 'IPv6', scopeid: 8 },
    { address: 'fe80::1%8', family: 'IPv6', scopeid: 8 },
  ],
  Loopback: [
    { address: '127.0.0.1', family: 'IPv4', internal: true },
    { address: '::1', family: 'IPv6', internal: true },
  ],
};
const interfaces = getLanInterfaces(nics);
const both = { port: 3780, lanAccessEnabled: true, ipv4LanEnabled: true, ipv6LanEnabled: true, disabledLanIps: [] };
const local = ['127.0.0.1', '::1'];
const networkFor = (config, env = {}, list = () => interfaces) =>
  createNetwork({ getPublicConfig: () => config }, env, list);

test('network discovery keeps both families, interface scope, prefix and virtual status', () => {
  assert.deepEqual(interfaces.map((i) => i.address),
    ['192.0.2.10', '192.0.2.11', '2001:db8::10', 'fe80::1%7', 'fe80::1%8']);
  assert.equal(interfaces[2].family, 'IPv6');
  assert.equal(interfaces[2].prefixLength, '64');
  assert.equal(interfaces[3].linkLocal, true);
  assert.equal(interfaces[4].isVirtual, true);
  assert.deepEqual(normalizeIpList([' 2001:0DB8::10 ', '2001:db8::10', 'fe80::1%7', 'fe80::1%8', 'bad']),
    ['2001:db8::10', 'fe80::1%7', 'fe80::1%8']);
  assert.equal(formatEndpoint('192.0.2.10', 3780), 'http://192.0.2.10:3780');
  assert.equal(formatEndpoint('2001:db8::10', 3780), 'http://[2001:db8::10]:3780');
  assert.equal(formatEndpoint('fe80::1%7', 3780), '[fe80::1%7]:3780');
});

test('LAN master, independent protocol switches and old settings retain local access', () => {
  const plan = (patch) => resolveBindPlan({ ...both, ...patch }, interfaces);
  assert.deepEqual(plan({ lanAccessEnabled: false }).bindHosts, local);
  assert.deepEqual(plan({ ipv4LanEnabled: false, ipv6LanEnabled: false }).bindHosts, local);
  assert.deepEqual(plan({}).bindHosts, [...local, ...interfaces.map((i) => i.address)]);
  assert.deepEqual(plan({ ipv4LanEnabled: false }).bindHosts, [...local, '2001:db8::10', 'fe80::1%7', 'fe80::1%8']);
  assert.deepEqual(plan({ ipv6LanEnabled: false }).bindHosts, [...local, '192.0.2.10', '192.0.2.11']);
  const legacy = resolveBindPlan({ lanAccessEnabled: true }, interfaces);
  assert.deepEqual(legacy.bindHosts, [...local, '192.0.2.10', '192.0.2.11']);
  assert.deepEqual(legacy.exposedLanIps, ['192.0.2.10', '192.0.2.11']);
});

test('public IPv6 is opt-in, scoped to the selected NIC and independent of IPv4', async (t) => {
  const ip = '2409:abcd:1234::20';
  assert.equal(addressScope(ip), 'global');
  for (const other of ['::1', 'fe80::1%2', 'fd00::4', '2001:db8::10', '3fff::5']) {
    assert.notEqual(addressScope(other), 'global');
  }
  let live = getLanInterfaces({ WLAN: [
    { address: ip }, { address: 'fd00::1' }, { address: '192.0.2.7' },
  ] });
  const calls = [];
  const { network, start, manager } = fixture(t, {
    config: { lanAccessEnabled: false, ipv6LanEnabled: false },
    list: () => live, open: (opts) => { calls.push(opts); return mockServer(opts); },
  });
  await start();
  assert.deepEqual(network.activeBoundHosts, local);
  const selected = network.buildNetworkConfigPayload().interfaces.find((item) => item.address === ip);
  await network.updateSettings({
    lanAccessEnabled: true, ipv4LanEnabled: false, ipv6LanEnabled: true,
    customLanAccess: true, selectedLanKeys: [selected.key],
  });
  assert.deepEqual(calls.at(-1), { host: ip, port: 3780, ipv6Only: true });
  assert.deepEqual(network.activeBoundHosts, [...local, ip]);
  live = getLanInterfaces({ WLAN: [{ address: '2409:abcd:1234::21' }], Ethernet: [{ address: ip }] });
  await manager.refresh();
  assert.deepEqual(network.activeBoundHosts, [...local, '2409:abcd:1234::21']);
  await network.updateSettings({ ipv6LanEnabled: false });
  assert.deepEqual(network.activeBoundHosts, local);
});

test('an IPv6 local-only selection cannot migrate to a public address', async (t) => {
  let live = getLanInterfaces({ WLAN: [{ address: 'fd00::1' }] });
  const { network, start, manager } = fixture(t, { list: () => live });
  await start();
  const { key } = network.buildNetworkConfigPayload().interfaces[0];
  await network.updateSettings({ customLanAccess: true, selectedLanKeys: [key] });
  live = getLanInterfaces({ WLAN: [{ address: '2409:abcd:1234::1' }] });
  await manager.refresh();
  assert.deepEqual(network.activeBoundHosts, local);
  assert.equal(network.buildNetworkConfigPayload().interfaces[0].selected, false);
});

test('per-address exclusions never activate a wildcard for that protocol', () => {
  const config = { ...both, disabledLanIps: ['192.0.2.11', 'FE80::1%8', '2001:0db8::10'] };
  const plan = resolveBindPlan(config, interfaces);
  assert.deepEqual(plan.bindHosts, [...local, '192.0.2.10', 'fe80::1%7']);
  assert.deepEqual(plan.exposedLanIps, ['192.0.2.10', 'fe80::1%7']);
  const disconnected = resolveBindPlan({ ...both, disabledLanIps: ['fe80::1%88'] }, interfaces);
  assert.ok(!disconnected.bindHosts.includes('::'));
  assert.ok(!disconnected.bindHosts.includes('0.0.0.0'));
  assert.deepEqual(resolveBindPlan({ ...both, disabledLanIps: interfaces.map((i) => i.address) }, interfaces).bindHosts, local);
});

test('HOST overrides select only the requested IP family and render IPv6 URLs correctly', () => {
  for (const [HOST, expected] of [['0.0.0.0', 2], ['::', 3], ['::1', 0], ['[2001:db8::10]', 1]]) {
    const net = networkFor({ ...both, lanAccessEnabled: false }, { HOST, PORT: '8080' });
    assert.equal(net.activeBindPlan.exposedLanIps.length, expected);
    assert.equal(net.activeBindPlan.bindHosts.length, 1);
    assert.equal(net.buildNetworkConfigPayload().restartRequired, false);
    if (HOST === '::') assert.equal(net.url, 'http://[::1]:8080');
    if (HOST.startsWith('[')) assert.equal(net.url, 'http://[2001:db8::10]:8080');
  }
});

function mockServer({ host, port }) {
  const server = new EventEmitter();
  server.address = () => ({ address: host.split('%')[0], port });
  server.close = (done) => { server.closed = true; server.emit('close'); done(); };
  return server;
}

function fixture(t, options = {}) {
  const config = { ...both, ...options.config };
  const store = {
    getPublicConfig: () => config,
    updateConfig: (patch) => Object.assign(config, patch),
  };
  const network = createNetwork(store, options.env || {}, options.list || (() => interfaces));
  const manager = createListenerManager(network, store, options.handler, options.real ? undefined : options.open || mockServer);
  t.after(() => manager.close());
  return { network, manager, store, config, start: () => manager.start({ watch: false }) };
}

test('live settings reuse loopbacks and only bind the chosen adapter and family', async (t) => {
  const opened = [];
  let live = interfaces;
  const { network, manager, start } = fixture(t, {
    config: { lanAccessEnabled: false }, list: () => live,
    open: (opts) => { opened.push(opts); return mockServer(opts); },
  });
  await start();
  const selected = network.buildNetworkConfigPayload().interfaces.find((row) => row.address === '2001:db8::10');
  await network.updateSettings({ lanAccessEnabled: true, customLanAccess: true, selectedLanKeys: [selected.key] });
  assert.deepEqual(network.activeBoundHosts, [...local, '2001:db8::10']);
  assert.deepEqual(opened.map(({ ipv6Only }) => ipv6Only), [false, true, true]);
  // The original address is now on a different adapter. Do not follow it.
  live = getLanInterfaces({
    Ethernet: [...nics.Ethernet.filter((i) => i.family === 'IPv4'), { address: '2001:db8::20' }],
    NewAdapter: [{ address: '2001:db8::10' }, { address: '192.0.2.99' }],
  });
  await manager.refresh();
  assert.deepEqual(network.activeBoundHosts, [...local, '2001:db8::20']);
  assert.equal(network.buildNetworkConfigPayload().restartRequired, false);
  live = [];
  await manager.refresh();
  assert.deepEqual(network.activeBoundHosts, local);
  const missing = network.buildNetworkConfigPayload().interfaces;
  assert.equal(missing.length, 1);
  assert.equal(missing[0].available, false);
  assert.equal(missing[0].currentlyListening, false);
  live = interfaces;
  await manager.refresh();
  assert.deepEqual(network.activeBoundHosts, [...local, '2001:db8::10']);
  assert.equal(opened.length, 5);
  await network.updateSettings({ lanAccessEnabled: false });
  assert.deepEqual(network.activeBoundHosts, local);
});

test('address changes do not enable a second unchecked address on the same card', async (t) => {
  let live = getLanInterfaces({ Ethernet: [{ address: '2001:db8::1' }, { address: '2001:db8::2' }] });
  const { network, manager, start } = fixture(t, { list: () => live });
  await start();
  const keys = network.buildNetworkConfigPayload().interfaces.map((i) => i.key);
  await network.updateSettings({ customLanAccess: true, selectedLanKeys: [keys[1]] });
  live = getLanInterfaces({ Ethernet: [{ address: '2001:db8::1' }] });
  await manager.refresh();
  assert.deepEqual(network.activeBoundHosts, local);
  live.push({ name: 'Ethernet', address: '2001:db8::4', family: 'IPv6' });
  await manager.refresh();
  assert.deepEqual(network.activeBoundHosts, [...local, '2001:db8::4']);
  live.push({ name: 'Ethernet', address: '2001:db8::5', family: 'IPv6' });
  await manager.refresh();
  assert.deepEqual(network.activeBoundHosts, [...local, '2001:db8::4']);
  await assert.rejects(network.updateSettings({ customLanAccess: true, selectedLanKeys: ['invalid'] }), /网卡地址已变化/);
  assert.deepEqual(network.activeBoundHosts, [...local, '2001:db8::4']);
});

test('legacy exclusions become explicit adapter selections; new adapters remain closed', async (t) => {
  let live = interfaces;
  const { network, manager, config, start } = fixture(t, {
    config: { customLanAccess: true, disabledLanIps: ['192.0.2.11'], ipv6LanEnabled: false },
    list: () => live,
  });
  await start();
  assert.deepEqual(network.activeBoundHosts, [...local, '192.0.2.10']);
  assert.equal(config.lanBindings.length, 1);
  live = getLanInterfaces({
    Ethernet: [{ address: '192.0.2.30' }],
    'VMware 1': [{ address: '192.0.2.31' }],
    New: [{ address: '192.0.2.10' }],
  });
  await manager.refresh();
  assert.deepEqual(network.activeBoundHosts, [...local, '192.0.2.30']);
  assert.equal(config.lanBindings[0].address, '192.0.2.30');
  await network.updateSettings({ customLanAccess: false, selectedLanKeys: [] });
  assert.deepEqual(network.activeBoundHosts, [...local, '192.0.2.10', '192.0.2.30', '192.0.2.31']);
});

test('an ambiguous IPv6 replacement stays offline instead of picking an unrelated address', async (t) => {
  let live = getLanInterfaces({ WLAN: [{ address: '2001:db8::1' }] });
  const { network, manager, start } = fixture(t, { list: () => live });
  await start();
  const selectedLanKeys = [network.buildNetworkConfigPayload().interfaces[0].key];
  await network.updateSettings({ customLanAccess: true, selectedLanKeys });
  live = getLanInterfaces({ WLAN: [{ address: '2001:db8::2' }, { address: '2001:db8::3' }] });
  await manager.refresh();
  assert.deepEqual(network.activeBoundHosts, local);
  const missing = network.buildNetworkConfigPayload().interfaces.filter((row) => !row.available);
  assert.equal(missing[0].address, '2001:db8::1');
  assert.equal(missing[0].selected, true);
});

test('a pinned IPv6 HOST listens only on its own family and cannot be changed through the form', async (t) => {
  const { network, start } = fixture(t, {
    env: { HOST: '::', PORT: '4888' },
    open: (opts) => {
      assert.deepEqual(opts, { host: '::', port: 4888, ipv6Only: true });
      return mockServer(opts);
    },
  });
  await start();
  const status = network.buildNetworkConfigPayload();
  assert.deepEqual(status.activeLoopbacks, ['::1']);
  assert.deepEqual(status.activeLanIps, ['2001:db8::10', 'fe80::1%7', 'fe80::1%8']);
  await assert.rejects(network.updateSettings({ ipv6LanEnabled: false }), /HOST/);
  await assert.rejects(network.updateSettings({ port: 5080 }), /PORT/);
});

test('failed or unavailable sockets are reported, and retries never misreport a listener', async (t) => {
  let unavailable = true;
  const { network, manager, start } = fixture(t, {
    config: { disabledLanIps: ['2001:db8::10'], ipv4LanEnabled: false },
    open: (options) => {
      if (unavailable && options.host === 'fe80::1%8') throw new Error('not available');
      return mockServer(options);
    },
  });
  await start();
  const info = network.buildNetworkConfigPayload();
  assert.deepEqual(info.activeLanIps, ['fe80::1%7']);
  assert.deepEqual(info.activeLoopbacks, local);
  assert.match(info.activeBindWarnings[0], /fe80::1%8/);
  unavailable = false;
  await manager.refresh();
  assert.equal(network.activeBindWarnings.length, 0);
  assert.deepEqual(network.buildNetworkConfigPayload().activeLanIps, ['fe80::1%7', 'fe80::1%8']);
});

test('a failed port change or disk write closes staged sockets and keeps the live configuration', async (t) => {
  const opened = [];
  const { network, store, config, start } = fixture(t, { open: (options) => {
    if (options.host === '::1' && options.port === 9999) throw Object.assign(new Error(), { code: 'EADDRINUSE' });
    const server = mockServer(options);
    opened.push(server);
    return server;
  } });
  await start();
  const count = opened.length;
  await assert.rejects(network.updateSettings({ port: 9999 }), /已被占用/);
  assert.equal(config.port, 3780);
  assert.equal(network.activePort, 3780);
  assert.equal(opened[count].closed, true);
  store.updateConfig = () => { throw new Error('disk full'); };
  await assert.rejects(network.updateSettings({ port: 9998 }), /disk full/);
  assert.equal(network.activePort, 3780);
  assert.ok(opened.slice(0, count).every((s) => !s.closed));
  assert.ok(opened.slice(count).every((s) => s.closed));
});

test('real HTTP sockets switch ports without interrupting the save request; busy port rolls back', async (t) => {
  const blocker = createServer();
  await new Promise((resolve, reject) => blocker.once('error', reject).listen(0, '127.0.0.1', resolve));
  const requested = blocker.address().port;
  t.after(() => { if (blocker.listening) blocker.close(); });
  const { network, start } = fixture(t, {
    config: { port: 0, lanAccessEnabled: false },
    handler: async (req, res) => {
      if (req.url === '/save') await network.updateSettings({ port: requested });
      res.end(req.socket.localAddress);
    },
    real: true,
  });
  await start();
  const oldPort = network.activePort;
  assert.deepEqual(network.buildNetworkConfigPayload().activeLanIps, []);
  await assert.rejects(network.updateSettings({ port: requested }), /已被占用/);
  assert.equal(network.activePort, oldPort);
  assert.equal(await (await fetch(formatEndpoint('127.0.0.1', oldPort))).text(), '127.0.0.1');
  const v6 = network.activeBoundHosts.includes('::1');
  if (v6) assert.equal(await (await fetch(formatEndpoint('::1', oldPort))).text(), '::1');
  else assert.match(network.activeBindWarnings[0], /EAFNOSUPPORT|EADDRNOTAVAIL/);
  await new Promise((resolve) => blocker.close(resolve));
  assert.equal(await (await fetch(formatEndpoint('127.0.0.1', oldPort) + '/save')).text(), '127.0.0.1');
  assert.equal(network.activePort, requested);
  assert.equal(network.buildNetworkConfigPayload().restartRequired, false);
  assert.equal(await (await fetch(formatEndpoint('127.0.0.1', requested))).text(), '127.0.0.1');
  if (v6) assert.equal(await (await fetch(formatEndpoint('::1', requested))).text(), '::1');
  await assert.rejects(fetch(formatEndpoint('127.0.0.1', oldPort)));
});
