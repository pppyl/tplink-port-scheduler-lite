import { setTimeout as sleep } from 'node:timers/promises';
import { describePortRates, formatRateSummary } from '../public/policyRates.js';
import { hasTriggered, normalizeTimes, policyTimes } from '../public/schedule.js';

export { formatRateSummary };

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function getLocalSecondInfo(date = new Date()) {
  const year = date.getFullYear();
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hhmmss = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad2).join(':');
  const dayOfWeek = date.getDay(); // 0 = Sun, 1 = Mon, ... 6 = Sat
  return {
    secondKey: `${year}-${month}-${day} ${hhmmss}`,
    hhmmss,
    dayOfWeek,
  };
}

/**
 * Compute next local execution ISO timestamp for a policy.
 */
export function computeNextRun(policy, now = new Date()) {
  if (!policy.enabled || !Array.isArray(policy.daysOfWeek) || policy.daysOfWeek.length === 0) {
    return null;
  }
  let ordered;
  try {
    ordered = normalizeTimes(policyTimes(policy));
  } catch {
    return null;
  }

  for (let offsetDays = 0; offsetDays <= 7; offsetDays++) {
    if (!policy.daysOfWeek.includes((now.getDay() + offsetDays) % 7)) continue;
    for (const time of ordered) {
      const [hour, minute, second] = time.split(':').map(Number);
      const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays, hour, minute, second);
      // In daylight-saving gaps Date can normalize a nonexistent local time.
      if (candidate.getHours() !== hour || candidate.getMinutes() !== minute) continue;
      if (candidate.getTime() + 1000 <= now.getTime()) continue;
      if (hasTriggered(policy, getLocalSecondInfo(candidate).secondKey)) continue;
      return candidate.toISOString();
    }
  }
  return null;
}

export function scheduleInfo(policy, now = new Date()) {
  const nextRunAt = computeNextRun(policy, now);
  const triggerTimes = policyTimes(policy);
  return {
    triggerTime: triggerTimes[0],
    triggerTimes,
    nextRunAt,
    nextTriggerTime: nextRunAt ? getLocalSecondInfo(new Date(nextRunAt)).hhmmss : null,
  };
}

export class PortScheduler {
  constructor(store, devices, { delay = sleep } = {}) {
    this.store = store;
    this.devices = devices;
    this.delay = delay;
    this.timer = null;
    this.lastSecond = null;
    this.active = new Map();
  }

  get running() {
    return this.timer !== null;
  }

  start() {
    if (this.running) return;
    const poll = () => {
      // Re-align to the wall clock instead of accumulating interval drift.
      this.timer = setTimeout(poll, 1000 - Date.now() % 1000);
      try {
        this.tick();
      } catch (err) {
        console.error('[Scheduler] 巡检失败', err.message);
      }
    };
    poll();
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
    this.lastSecond = null;
  }

  tick(now = new Date()) {
    const current = Math.floor(now.getTime() / 1000);
    // Cover short event-loop delays in order. Never replay a long sleep or downtime.
    if (this.lastSecond !== null && current - this.lastSecond <= 5) {
      for (let i = this.lastSecond + 1; i < current; i++) {
        this.runSecond(new Date(i * 1000), true);
      }
    }
    this.lastSecond = current;
    this.runSecond(now);
  }

  runSecond(now, delayed = false) {
    const slot = getLocalSecondInfo(now);
    const { secondKey } = slot;
    for (const id of this.store.duePolicyIds(slot)) {
      const p = this.store.getPolicy(id);
      if (delayed && Date.parse(p.updatedAt) >= now.getTime() + 1000) continue;
      const date = secondKey.slice(0, 10);
      const today = (p.triggeredKeys ?? [p.lastTriggeredKey]).filter((key) => key?.startsWith(date));
      this.store.patchPolicyRuntime(id, { lastTriggeredKey: secondKey, triggeredKeys: [...today, secondKey] });
      this.enqueuePolicyExecution(id, 'schedule', secondKey).catch((err) => {
        console.error('[Scheduler] 定时任务异常', id, err.message);
      });
    }
  }

  enqueuePolicyExecution(policyId, triggerType = 'schedule', scheduledFor = null) {
    // A later scheduled second must queue behind a slow earlier one. Manual
    // double-clicks can still share the existing result.
    if (!scheduledFor && this.active.has(policyId)) return this.active.get(policyId);
    const policy = this.store.getPolicy(policyId);
    if (!policy) return Promise.reject(new Error('策略不存在'));
    const task = this.devices.enqueue(policy.deviceIndex, () => this.execute(policy, triggerType, scheduledFor))
      .finally(() => {
        if (this.active.get(policyId) === task) this.active.delete(policyId);
      });
    this.active.set(policyId, task);
    return task;
  }

  async execute(policy, triggerType, scheduledFor) {
    const scheduled = triggerType === 'schedule';
    const cfg = this.store.getConfig();
    const maxRetries = scheduled ? Math.max(0, Math.min(5, Math.trunc(Number(cfg.retryCount) || 0))) : 0;
    const delayMs = Math.max(2, Math.min(120, Number(cfg.retryDelaySec) || 10)) * 1000;
    const start = Date.now();
    let attempts = 0;
    let error;
    let result;

    // The policy may have changed while another operation was using the device.
    const currentPolicy = () => {
      const current = this.store.getPolicy(policy.id);
      return current && current.revision === policy.revision && current.updatedAt === policy.updatedAt
        && (!scheduled || current.enabled);
    };

    while (attempts <= maxRetries) {
      if (!currentPolicy()) {
        return { ok: false, skipped: true, error: '策略已变更、停用或删除，已取消执行' };
      }
      attempts++;
      try {
        const meta = this.devices.resolveDeviceMeta(policy.deviceIndex, policy.projectId);
        result = await this.devices.applyRateLimits(meta, policy);
        error = null;
        break;
      } catch (err) {
        error = err.message || '未知错误';
        if (attempts <= maxRetries && currentPolicy()) await this.delay(delayMs);
        else break;
      }
    }

    // A failed disk write must never cause the device command to be sent again.
    const status = error ? 'failed' : 'success';
    const summary = error ? '失败: ' + error :
      `成功应用 ${result.appliedCount} 个端口（${describePortRates(policy, '；')}）`;
    const log = this.store.recordPolicyRun(currentPolicy() ? policy.id : null, {
      lastRunAt: new Date().toISOString(), lastRunStatus: status, lastRunSummary: summary,
    }, {
      triggerType, scheduledFor, policyId: policy.id, policyName: policy.name, deviceIndex: policy.deviceIndex,
      deviceName: policy.deviceName, ports: policy.ports,
      ...(policy.portRates ? { portRates: policy.portRates } : { ingress: policy.ingress, egress: policy.egress }),
      status, attempts, durationMs: Date.now() - start, changes: result?.changes ?? [], error,
    });
    return error ? { ok: false, log, error } : { ok: true, log, result };
  }
}
