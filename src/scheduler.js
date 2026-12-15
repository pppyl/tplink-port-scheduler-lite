import { setTimeout as sleep } from 'node:timers/promises';
import { describePortRates, formatRateSummary } from '../public/policyRates.js';
import { hasTriggered, policyTimes } from '../public/schedule.js';

export { formatRateSummary };

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function getLocalMinuteInfo(date = new Date()) {
  const year = date.getFullYear();
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hour = pad2(date.getHours());
  const minute = pad2(date.getMinutes());
  const dayOfWeek = date.getDay(); // 0 = Sun, 1 = Mon, ... 6 = Sat
  return {
    minuteKey: `${year}-${month}-${day} ${hour}:${minute}`,
    hhmm: `${hour}:${minute}`,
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
  const times = policyTimes(policy);
  if (!Array.isArray(times)) return null;
  const ordered = [...new Set(times)].filter((t) => typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t)).sort();

  for (let offsetDays = 0; offsetDays <= 7; offsetDays++) {
    if (!policy.daysOfWeek.includes((now.getDay() + offsetDays) % 7)) continue;
    for (const time of ordered) {
      const [hour, minute] = time.split(':').map(Number);
      const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays, hour, minute);
      // In daylight-saving gaps Date can normalize a nonexistent local time.
      if (candidate.getHours() !== hour || candidate.getMinutes() !== minute) continue;
      if (candidate.getTime() + 60000 <= now.getTime()) continue;
      if (hasTriggered(policy, getLocalMinuteInfo(candidate).minuteKey)) continue;
      return candidate.toISOString();
    }
  }
  return null;
}

export function scheduleInfo(policy, now = new Date()) {
  const nextRunAt = computeNextRun(policy, now);
  return {
    triggerTimes: policyTimes(policy),
    nextRunAt,
    nextTriggerTime: nextRunAt ? getLocalMinuteInfo(new Date(nextRunAt)).hhmm : null,
  };
}

export class PortScheduler {
  constructor(store, devices, { delay = sleep } = {}) {
    this.store = store;
    this.devices = devices;
    this.delay = delay;
    this.timer = null;
    this.active = new Map();
  }

  get running() {
    return this.timer !== null;
  }

  start() {
    if (this.running) return;
    const poll = () => {
      try {
        this.tick();
      } catch (err) {
        console.error('[Scheduler] 巡检失败', err.message);
      }
    };
    this.timer = setInterval(poll, 1000);
    poll();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  tick(now = new Date()) {
    const minute = getLocalMinuteInfo(now);
    for (const id of this.store.duePolicyIds(minute)) {
      const p = this.store.getPolicy(id);
      const date = minute.minuteKey.slice(0, 10);
      const today = (p.triggeredKeys ?? [p.lastTriggeredKey]).filter((key) => key?.startsWith(date));
      this.store.patchPolicyRuntime(id, { lastTriggeredKey: minute.minuteKey, triggeredKeys: [...today, minute.minuteKey] });
      this.enqueuePolicyExecution(id, 'schedule', minute.minuteKey).catch((err) => {
        console.error('[Scheduler] 定时任务异常', id, err.message);
      });
    }
  }

  enqueuePolicyExecution(policyId, triggerType = 'schedule', scheduledFor = null) {
    // A later scheduled minute must queue behind a slow earlier one. Manual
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
