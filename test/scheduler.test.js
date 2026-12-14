import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { DeviceService } from '../src/deviceService.js';
import { PortScheduler, computeNextRun, getLocalMinuteInfo } from '../src/scheduler.js';
import { findMergeGroups } from '../src/policy.js';

const date = new Date(2026, 11, 14, 17, 30, 15);
const input = {
  name: 'daily', triggerTime: '17:30', daysOfWeek: [1], ports: ['1'],
  ingress: { mode: 'limit', mbps: 100 }, egress: { mode: 'keep' },
  projectId: 'one', deviceIndex: 'cloud-1',
};

function storePath(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tplink-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'store.json');
}

function setup(t, apply, delay = async () => {}) {
  const store = new Store(storePath(t));
  const policy = store.createPolicy(input);
  const devices = new DeviceService(store, { setPortRateLimits: apply });
  const scheduler = new PortScheduler(store, devices, { delay });
  return { store, devices, scheduler, policy };
}

test('legacy rate migration is backed up, idempotent, and preserves historical wire rates', (t) => {
  const file = storePath(t);
  const config = {
    policies: [102.4, 61.44, 6, 512, 0].map((mbps) => ({
      ...input, ingress: { mode: mbps ? 'limit' : 'unlimited', mbps },
    })),
    logs: [{ ingress: { mode: 'limit', mbps: 6 }, changes: [{
      previousIngressMbps: 102.4, targetIngressMbps: 6, targetEgressMbps: 61.44, targetEgressKbps: 61440,
    }] }],
    extraField: 'keep-me',
  };
  const raw = JSON.stringify(config);
  fs.writeFileSync(file, raw);
  const store = new Store(file);
  assert.equal(store.migrationPending, true);
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  assert.deepEqual(store.listPolicies().map((p) => p.ingress.mbps), [100, 60, 6, 500, 0]);
  assert.equal(store.listLogs()[0].ingress.mbps, 5.859375);
  assert.deepEqual(store.listLogs()[0].changes[0], {
    previousIngressMbps: 100, targetIngressMbps: 5.859375, targetEgressMbps: 60, targetEgressKbps: 61440,
  });
  store.save();
  const reloaded = new Store(file);
  assert.equal(reloaded.migrationPending, false);
  assert.equal(reloaded.data.extraField, 'keep-me');
  assert.deepEqual(reloaded.listPolicies(), store.listPolicies());
  reloaded.save();
  const backups = fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith('.bak'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(file), backups[0]), 'utf8'), raw);
});

test('invalid store is preserved; a failed save rolls back in-memory state', (t) => {
  const file = storePath(t);
  fs.writeFileSync(file, '{corrupt');
  assert.throws(() => new Store(file), /保留原文件/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{corrupt');
  fs.writeFileSync(file, '\uFEFF{"kbpsPerMbps":1024}');
  const store = new Store(file);
  store._writeSync = () => { throw new Error('disk full'); };
  assert.throws(() => store.createPolicy(input), /数据保存失败/);
  assert.equal(store.listPolicies().length, 0);
});

test('one execution per scheduled minute, including after restart', async (t) => {
  let calls = 0;
  const { store, devices, scheduler, policy } = setup(t, async () => {
    calls++;
    return { appliedCount: 1, changes: [] };
  });
  assert.equal(computeNextRun(policy, date), new Date(2026, 11, 14, 17, 30).toISOString());
  scheduler.tick(date);
  scheduler.tick(date);
  await devices.drain();
  assert.equal(store.getPolicy(policy.id).lastTriggeredKey, getLocalMinuteInfo(date).minuteKey);
  assert.equal(computeNextRun(store.getPolicy(policy.id), date), new Date(2026, 11, 21, 17, 30).toISOString());
  const reloaded = new Store(store.filePath);
  new PortScheduler(reloaded, devices).tick(date);
  await devices.drain();
  assert.equal(calls, 1);
  assert.equal(reloaded.listLogs().length, 1);
  assert.equal(reloaded.getPolicy(policy.id).lastRunStatus, 'success');
  assert.equal(computeNextRun({ ...policy, triggerTime: '25:99' }, date), null);
});

test('deleted, disabled and edited jobs are not executed from a stale queue', async (t) => {
  for (const change of ['delete', 'disable', 'edit']) {
    let count = 0;
    const { store, scheduler, policy, devices } = setup(t, () => { count++; });
    scheduler.tick(date);
    if (change === 'delete') store.deletePolicy(policy.id);
    if (change === 'disable') store.togglePolicy(policy.id, false);
    if (change === 'edit') store.updatePolicy(policy.id, { ports: [2] });
    await devices.drain();
    assert.equal(count, 0);
    assert.equal(store.listLogs().length, 0);
  }
});

test('retry count, cancellation during backoff, and failed logging are independent', async (t) => {
  let calls = 0;
  const apply = async () => {
    if (++calls < 3) throw new Error('offline');
    return { appliedCount: 1, changes: [] };
  };
  const { store, scheduler, policy, devices } = setup(t, apply);
  scheduler.tick(date);
  await devices.drain();
  assert.equal(calls, 3);
  assert.equal(store.listLogs()[0].attempts, 3);
  store.recordPolicyRun = () => { throw new Error('disk full'); };
  await assert.rejects(scheduler.enqueuePolicyExecution(policy.id), /disk full/);
  assert.equal(calls, 4);

  calls = 0;
  const second = setup(t, apply, async () => second.store.togglePolicy(second.policy.id, false));
  second.scheduler.tick(date);
  await second.devices.drain();
  assert.equal(calls, 1);
});

test('manual runs work on disabled policies and simultaneous submissions share one result', async (t) => {
  let calls = 0;
  const { scheduler, store, policy } = setup(t, async () => { calls++; throw new Error('offline'); });
  store.togglePolicy(policy.id, false);
  const run = () => scheduler.enqueuePolicyExecution(policy.id, 'manual_policy');
  const [a, b] = await Promise.all([run(), run()]);
  assert.equal(calls, 1);
  assert.equal(a.ok, false);
  assert.equal(a.log.id, b.log.id);
  assert.equal(a.log.attempts, 1);
  assert.equal(store.getPolicy(policy.id).lastRunStatus, 'failed');
});

test('independent switch queues run concurrently and recover from failure', async () => {
  const devices = new DeviceService();
  const events = [];
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const first = devices.enqueue('local:a', async () => { events.push(1); await blocked; throw new Error('offline'); });
  const next = devices.enqueue('local:a', () => events.push(3));
  await devices.enqueue('local:b', () => events.push(2));
  assert.deepEqual(events, [1, 2]);
  release();
  await assert.rejects(first, /offline/);
  await next;
  await devices.drain();
  assert.deepEqual(events, [1, 2, 3]);
  assert.equal(devices.queues.size, 0);
});

test('merge proposals respect timing, identity, notes, enabled state and overlapping rules', () => {
  const a = { ...input, id: 'a', enabled: true, daysOfWeek: [1, 2] };
  const b = { ...a, id: 'b', ports: ['2'], daysOfWeek: [2, 1] };
  assert.deepEqual(findMergeGroups([a, b]).get('a'), [a, b]);
  for (const change of [{ name: 'different' }, { enabled: false }, { projectId: 'other' },
    { deviceIndex: 'cloud-2' }, { note: 'keep separate' }, { triggerTime: '08:00' },
    { daysOfWeek: [1] }, { ports: ['01'] }]) {
    assert.equal(findMergeGroups([a, { ...b, ...change }]).size, 0);
  }
  const other = { ...b, id: 'c', name: 'other', daysOfWeek: [2, 3] };
  assert.equal(findMergeGroups([a, other, b]).size, 0);
  assert.equal(findMergeGroups([a, { ...other, daysOfWeek: [3] }, b]).size, 1);
});

test('a merged policy already triggered this minute is not repeated on restart', async (t) => {
  let calls = 0;
  const { store, policy, devices, scheduler } = setup(t, async () => {
    calls++;
    return { appliedCount: 1, changes: [] };
  });
  store.createPolicy({ ...input, ports: [2], ingress: { mode: 'limit', mbps: 6 } });
  scheduler.tick(date);
  await devices.drain();
  assert.equal(calls, 2);
  store.mergePolicies(findMergeGroups(store.listPolicies()).get(policy.id));
  const reloaded = new Store(store.filePath);
  new PortScheduler(reloaded, devices).tick(date);
  await devices.drain();
  assert.equal(calls, 2);
  assert.equal(reloaded.logCount, 2);
  assert.equal(reloaded.getPolicy(policy.id).portRates[2].ingress.mbps, 6);
});
