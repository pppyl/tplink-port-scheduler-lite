import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { DeviceService } from '../src/deviceService.js';
import { PortScheduler, computeNextRun, getLocalSecondInfo, scheduleInfo } from '../src/scheduler.js';
import { findMergeGroups } from '../src/policy.js';
import { normalizeTimes, policyTimes, previewDay, scheduleConflict } from '../public/schedule.js';

const date = new Date(2026, 11, 14, 17, 30, 0, 315);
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

test('one execution per scheduled second, including after restart', async (t) => {
  let calls = 0;
  const { store, devices, scheduler, policy } = setup(t, async () => {
    calls++;
    return { appliedCount: 1, changes: [] };
  });
  assert.equal(computeNextRun(policy, date), new Date(2026, 11, 14, 17, 30).toISOString());
  scheduler.tick(date);
  scheduler.tick(date);
  await devices.drain();
  assert.equal(store.getPolicy(policy.id).lastTriggeredKey, getLocalSecondInfo(date).secondKey);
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

test('a merged policy already triggered this second is not repeated on restart', async (t) => {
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

test('time lists sort, deduplicate, reject invalid entries, and preserve single-time clients', (t) => {
  for (const bad of [[], null, {}, '12:00', [''], [1200], ['1:00'], ['24:00'], ['12:00', '17:60'],
    ['00:01:60'], ['24:00:00'], ['12:00:0'], ['12:00:00.1'], ['12:03:04:05']]) {
    assert.throws(() => normalizeTimes(bad));
  }
  assert.deepEqual(normalizeTimes(['17:30', '12:00', '12:00']), ['12:00:00', '17:30:00']);
  const { store, policy } = setup(t);
  assert.deepEqual(policyTimes(policy), ['17:30:00']);
  const multi = store.updatePolicy(policy.id, { triggerTimes: ['17:30', '12:00'] });
  assert.equal(multi.triggerTime, '12:00:00');
  assert.deepEqual(store.updatePolicy(policy.id, { name: 'late' }).triggerTimes, ['12:00:00', '17:30:00']);
  assert.throws(() => store.updatePolicy(policy.id, { triggerTime: '12:00' }), /多个时间/);
  assert.deepEqual(policyTimes(store.updatePolicy(policy.id, { triggerTimes: ['18:45'] })), ['18:45:00']);
  assert.equal(store.updatePolicy(policy.id, { triggerTime: '19:00' }).triggerTime, '19:00:00');
});

test('noon and evening run separately, even across restarts, edits and repeated ticks', async (t) => {
  const noon = new Date(2026, 11, 14, 12, 0, 0, 500);
  let calls = 0;
  const { store, policy, scheduler, devices } = setup(t, async () => {
    calls++;
    return { appliedCount: 1, changes: [] };
  });
  const updated = store.updatePolicy(policy.id, { triggerTimes: ['17:30', '12:00', '12:00'] });
  assert.equal(scheduleInfo(updated, noon).nextTriggerTime, '12:00:00');
  scheduler.tick(noon);
  scheduler.tick(noon);
  await devices.drain();
  const loaded = new Store(store.filePath);
  const restarted = new PortScheduler(loaded, devices);
  const edited = loaded.updatePolicy(policy.id, { triggerTimes: ['09:00', '12:00', '17:30'] });
  assert.equal(scheduleInfo(edited, noon).nextTriggerTime, '17:30:00');
  assert.equal(computeNextRun(edited, noon), new Date(2026, 11, 14, 17, 30).toISOString());
  restarted.tick(noon);
  restarted.tick(date);
  restarted.tick(date);
  await devices.drain();
  restarted.tick(noon);
  await devices.drain();
  assert.equal(calls, 2);
  assert.deepEqual(loaded.listLogs().map((log) => log.scheduledFor), ['2026-12-14 17:30:00', '2026-12-14 12:00:00']);
  assert.equal(computeNextRun(loaded.getPolicy(policy.id), date), new Date(2026, 11, 21, 9).toISOString());
});

test('legacy minutes use second zero only and old keys do not block another second', async (t) => {
  const { store, policy, devices } = setup(t, async () => ({ appliedCount: 1 }));
  store.patchPolicyRuntime(policy.id, { triggerTime: '17:30', lastTriggeredKey: '2026-12-14 17:30' });
  const reloaded = new Store(store.filePath);
  const scheduler = new PortScheduler(reloaded, devices);
  scheduler.tick(date);
  await devices.drain();
  assert.equal(reloaded.logCount, 0);
  const updated = reloaded.updatePolicy(policy.id, { triggerTimes: ['17:30', '17:30:15', '17:30:16'] });
  assert.equal(scheduleInfo(updated, date).nextTriggerTime, '17:30:15');
  const at = (s) => new Date(2026, 11, 14, 17, 30, s);
  scheduler.tick(at(14));
  assert.equal(scheduler.active.size, 0);
  scheduler.tick(at(15));
  scheduler.tick(at(15));
  await devices.drain();
  const next = new Store(store.filePath);
  const restart = new PortScheduler(next, devices);
  restart.tick(at(15));
  restart.tick(at(16));
  await devices.drain();
  assert.deepEqual(next.listLogs().map(l => l.scheduledFor), ['2026-12-14 17:30:16', '2026-12-14 17:30:15']);
  assert.equal(computeNextRun({ ...input, enabled: true }, at(1)), new Date(2026, 11, 21, 17, 30).toISOString());
});

test('short polling delays preserve order across midnight, long gaps do not replay old commands', async (t) => {
  const { store, policy, devices, scheduler } = setup(t, async () => ({ appliedCount: 1 }));
  store.updatePolicy(policy.id, { daysOfWeek: [1, 2], triggerTimes: ['23:59:59', '00:00', '00:00:01', '00:00:05'] });
  store.patchPolicyRuntime(policy.id, { updatedAt: new Date(2026, 11, 13).toISOString() });
  scheduler.tick(new Date(2026, 11, 14, 23, 59, 58));
  scheduler.tick(new Date(2026, 11, 15, 0, 0, 1, 123));
  scheduler.tick(new Date(2026, 11, 15, 0, 0, 30));
  await devices.drain();
  assert.deepEqual(store.listLogs().reverse().map(l => l.scheduledFor), [
    '2026-12-14 23:59:59', '2026-12-15 00:00:00', '2026-12-15 00:00:01',
  ]);
});

test('two consecutive seconds queue independently without losing the earlier attempt or retry', async (t) => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const { store, policy, scheduler, devices } = setup(t, async () => {
    calls++;
    if (calls === 1) { await blocked; throw new Error('offline'); }
    return { appliedCount: 1, changes: [] };
  });
  store.updatePolicy(policy.id, { triggerTimes: ['17:30', '17:30:01'] });
  scheduler.tick(date);
  await Promise.resolve();
  scheduler.tick(new Date(date.getTime() + 1000));
  scheduler.tick(new Date(date.getTime() + 1000));
  release();
  await devices.drain();
  assert.equal(calls, 3);
  assert.deepEqual(store.listLogs().map((l) => [l.scheduledFor, l.attempts]),
    [['2026-12-14 17:30:01', 1], ['2026-12-14 17:30:00', 2]]);
  assert.equal(scheduler.active.size, 0);
});

test('conflicts and merge eligibility cover all times, active days, ports and directions', () => {
  const a = { ...input, id: 'a', enabled: true, triggerTime: '12:00', triggerTimes: ['12:00', '17:30'] };
  const b = { ...a, id: 'b', ports: ['2'] };
  assert.deepEqual(findMergeGroups([a,b]).get('a'), [a,b]);
  assert.equal(findMergeGroups([a, { ...b, triggerTimes: ['12:00', '18:00'] }]).size, 0);
  const other = { ...input, id: 'c', name: 'other', enabled: true, ingress: { mode: 'unlimited', mbps: 0 } };
  assert.equal(findMergeGroups([a, b, other]).size, 0);
  assert.match(scheduleConflict(a, [other]), /17:30.*端口 1.*入口.*other/);
  for (const patch of [{ enabled: false }, { ports: ['2'] }, { triggerTime: '16:00' }, { deviceIndex: 'other' },
    { projectId: 'other' }, { daysOfWeek: [0, 2] }, { ingress: input.ingress }, { ingress: { mode: 'keep' } }]) {
    assert.equal(scheduleConflict(a, [{ ...other, ...patch }]), '');
  }
  const egress = { ...a, portRates: { 1: { egress: input.ingress } } };
  assert.match(scheduleConflict(egress, [{ ...other, egress: other.ingress }]), /出口/);
});

test('preview, conflicts and merging distinguish individual seconds', () => {
  const a = { ...input, id: 'a', enabled: true, triggerTime: '00:00', daysOfWeek: [0,1,2,3,4,5,6] };
  const b = { ...a, id: 'b', triggerTime: '00:00:01', ingress: { mode: 'unlimited', mbps: 0 } };
  assert.deepEqual(previewDay([a,b], 1, '1', 'ingress').segments.map(s => [s.start,s.end]), [[0,1],[1,86400]]);
  assert.equal(scheduleConflict(a, [b]), '');
  assert.match(scheduleConflict(a, [{ ...b, triggerTime: '00:00:00' }]), /00:00:00/);
  assert.equal(findMergeGroups([a, { ...b, ports: ['2'] }]).size, 0);
  assert.equal(findMergeGroups([a, { ...b, ports: ['2'], triggerTime: '00:00:00' }]).size, 1);
});

test('daily preview respects keep, previous days, repeated settings and a lunch reset', () => {
  const day = { ...input, enabled: true, triggerTime: '00:02', daysOfWeek: [0,1,2,3,4,5,6] };
  const peak = { ...day, triggerTimes: ['12:00','17:30'], ingress: { mode: 'unlimited', mbps: 0 } };
  const preview = () => previewDay([day, peak], 1, '1', 'ingress');
  assert.deepEqual(preview().segments.map(({start,end,rate}) => [start,end,rate.mbps]),
    [[0,120,0], [120,43200,100], [43200,86400,0]]);
  assert.deepEqual(preview().repeats.map((e) => e.time), ['17:30:00']);
  assert.deepEqual(preview().ranges.map(({ start, end, overnight }) => [start, end, !!overnight]),
    [[120, 43200, false], [43200, 120, true]]);
  day.triggerTimes = ['00:02', '13:00'];
  assert.deepEqual(preview().segments.map(({start,end,rate}) => [start,end,rate.mbps]),
    [[0,120,0], [120,43200,100], [43200,46800,0], [46800,63000,100], [63000,86400,0]]);
  assert.deepEqual(previewDay([day, peak], 1, '1', 'egress').segments, []);
  assert.deepEqual(previewDay([{ ...day, daysOfWeek: [5] }], 0, '1', 'ingress').segments,
    [{ start: 0, end: 86400, rate: day.ingress }]);
});
