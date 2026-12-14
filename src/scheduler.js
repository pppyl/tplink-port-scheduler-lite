import { setTimeout as sleep } from 'node:timers/promises';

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
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(policy.triggerTime)) return null;
  const [hStr, mStr] = policy.triggerTime.split(':');
  const targetH = Number(hStr);
  const targetM = Number(mStr);
  if (!Number.isInteger(targetH) || !Number.isInteger(targetM)) return null;

  for (let offsetDays = 0; offsetDays <= 7; offsetDays++) {
    const candidate = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + offsetDays,
      targetH,
      targetM,
      0,
      0
    );
    // In daylight-saving gaps Date can normalize a nonexistent local time.
    if (candidate.getHours() !== targetH || candidate.getMinutes() !== targetM) continue;
    if (!policy.daysOfWeek.includes(candidate.getDay())) continue;
    if (candidate.getTime() + 60000 <= now.getTime()) continue;
    if (policy.lastTriggeredKey === getLocalMinuteInfo(candidate).minuteKey) continue;
    return candidate.toISOString();
  }
  return null;
}

export function formatRateSummary(rateCfg) {
  if (!rateCfg || rateCfg.mode === 'keep') return '保持不变';
  if (rateCfg.mode === 'unlimited' || Number(rateCfg.mbps) === 0) return '不限速';
  return `${rateCfg.mbps} Mbps`;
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
      if (this.active.has(id)) continue;
      this.store.patchPolicyRuntime(id, { lastTriggeredKey: minute.minuteKey });
      this.enqueuePolicyExecution(id).catch((err) => {
        console.error('[Scheduler] 定时任务异常', id, err.message);
      });
    }
  }

  enqueuePolicyExecution(policyId, triggerType = 'schedule') {
    if (this.active.has(policyId)) return this.active.get(policyId);
    const policy = this.store.getPolicy(policyId);
    if (!policy) return Promise.reject(new Error('策略不存在'));
    const task = this.devices.enqueue(policy.deviceIndex, () => this.execute(policy, triggerType))
      .finally(() => this.active.delete(policyId));
    this.active.set(policyId, task);
    return task;
  }

  async execute(policy, triggerType) {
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
        && (!scheduled || (current.enabled && current.lastTriggeredKey === policy.lastTriggeredKey));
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
      `成功应用 ${result.appliedCount} 个端口（入口: ${formatRateSummary(policy.ingress)} / 出口: ${formatRateSummary(policy.egress)}）`;
    const log = this.store.recordPolicyRun(currentPolicy() ? policy.id : null, {
      lastRunAt: new Date().toISOString(), lastRunStatus: status, lastRunSummary: summary,
    }, {
      triggerType, policyId: policy.id, policyName: policy.name, deviceIndex: policy.deviceIndex,
      deviceName: policy.deviceName, ports: policy.ports, ingress: policy.ingress, egress: policy.egress,
      status, attempts, durationMs: Date.now() - start, changes: result?.changes ?? [], error,
    });
    return error ? { ok: false, log, error } : { ok: true, log, result };
  }
}
