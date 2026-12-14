import { isLocalDeviceIndex, extractLocalSwitchId } from './store.js';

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
  const [hStr, mStr] = String(policy.triggerTime || '').split(':');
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
    if (!policy.daysOfWeek.includes(candidate.getDay())) continue;
    if (offsetDays === 0) {
      const info = getLocalMinuteInfo(candidate);
      if (candidate.getTime() < now.getTime() - 59999) continue;
      if (policy.lastTriggeredKey === info.minuteKey) continue;
      const nowInfo = getLocalMinuteInfo(now);
      if (info.minuteKey < nowInfo.minuteKey) continue;
    }
    return candidate.toISOString();
  }
  return null;
}

export function formatRateSummary(rateCfg) {
  if (!rateCfg || rateCfg.mode === 'keep') return '保持不变';
  if (rateCfg.mode === 'unlimited' || Number(rateCfg.mbps) === 0) return '不限速';
  return `${rateCfg.mbps} Mb/s`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class PortScheduler {
  constructor(store, cloudClient, localSwitchManager) {
    this.store = store;
    this.client = cloudClient;
    this.localManager = localSwitchManager;
    this.timer = null;
    this.running = false;
    this.queue = Promise.resolve();
    this.activePolicyIds = new Set();
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.tick();
    this.timer = setInterval(() => this.tick(), 1000);
    console.log('[Scheduler] 定时端口限速调度器已启动（支持商云 + 本地直连，每秒巡检）');
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.running = false;
  }

  enqueue(fn) {
    const task = this.queue.then(fn);
    this.queue = task.catch(() => {});
    return task;
  }

  resolveDeviceMeta(deviceIndex, projectIdOverride = '') {
    if (isLocalDeviceIndex(deviceIndex)) {
      const localId = extractLocalSwitchId(deviceIndex);
      const sw = this.store.getLocalSwitch(localId);
      if (!sw) throw new Error('本地交换机不存在或已被删除');
      return {
        source: 'local',
        localId,
        deviceIndex,
        projectId: 'local',
        deviceName: sw.name || sw.host,
        switchConfig: sw,
      };
    }
    const cached = this.store.getDevicesCache().devices.find((d) => d.deviceIndex === deviceIndex);
    const projectId = String(projectIdOverride || cached?.projectId || '').trim();
    if (!projectId) {
      throw new Error('缺少商云 projectId 参数，请先同步云端设备');
    }
    return {
      source: 'cloud',
      localId: null,
      deviceIndex,
      projectId,
      deviceName: cached?.deviceName || deviceIndex,
      device: cached || null,
    };
  }

  async _applyRateLimitsOnDevice({ deviceIndex, projectId, ports, ingress, egress }) {
    const meta = this.resolveDeviceMeta(deviceIndex, projectId);
    if (meta.source === 'local') {
      const driver = await this.localManager.getClient(meta.localId);
      return driver.setPortRateLimits({
        portIds: ports,
        ingressConfig: ingress,
        egressConfig: egress,
      });
    }
    return this.client.setPortRateLimits({
      projectId: meta.projectId,
      devId: meta.deviceIndex,
      portIds: ports,
      ingressConfig: ingress,
      egressConfig: egress,
    });
  }

  async getDevicePorts(deviceIndex, { projectId = '', includeLiveStats = true, includeComments = true } = {}) {
    const meta = this.resolveDeviceMeta(deviceIndex, projectId);
    if (meta.source === 'local') {
      const driver = await this.localManager.getClient(meta.localId);
      const { ports } = await driver.getPorts();
      if (ports.length > 0 && meta.switchConfig && Number(meta.switchConfig.portCount) !== ports.length) {
        this.store.updateLocalSwitch(meta.localId, { portCount: ports.length });
      }
      const savedComments = this.store.getPortComments(meta.deviceIndex);
      const enriched = ports.map((p) => ({
        ...p,
        comment: savedComments[p.id] ?? p.comment ?? '',
      }));
      return { meta, ports: enriched };
    }
    const ports = await this.client.getDevicePorts(meta.projectId, meta.deviceIndex, {
      includeLiveStats,
      includeComments,
    });
    return { meta, ports };
  }

  async getDeviceVlan(deviceIndex, { projectId = '' } = {}) {
    const meta = this.resolveDeviceMeta(deviceIndex, projectId);
    if (meta.source === 'local') {
      const driver = await this.localManager.getClient(meta.localId);
      const vlan = await driver.getVlanConfig();
      if (vlan.portCount > 0 && meta.switchConfig && Number(meta.switchConfig.portCount) !== vlan.portCount) {
        this.store.updateLocalSwitch(meta.localId, { portCount: vlan.portCount });
      }
      return { meta, vlan };
    }
    const vlan = await this.client.getVlanConfig(meta.projectId, meta.deviceIndex);
    return { meta, vlan };
  }

  tick() {
    const now = new Date();
    const { minuteKey, hhmm, dayOfWeek } = getLocalMinuteInfo(now);
    const policies = this.store.listPolicies();

    for (const policy of policies) {
      if (!policy.enabled) continue;
      if (policy.triggerTime !== hhmm) continue;
      if (!policy.daysOfWeek.includes(dayOfWeek)) continue;
      if (policy.lastTriggeredKey === minuteKey) continue;
      if (this.activePolicyIds.has(policy.id)) continue;

      this.store.patchPolicyRuntime(policy.id, { lastTriggeredKey: minuteKey });
      this.enqueuePolicyExecution(policy.id, 'schedule');
    }
  }

  enqueuePolicyExecution(policyId, triggerType = 'schedule') {
    this.activePolicyIds.add(policyId);
    const task = this.enqueue(() => this._executePolicy(policyId, triggerType));
    return task.finally(() => {
      this.activePolicyIds.delete(policyId);
    });
  }

  async _executePolicy(policyId, triggerType) {
    const policy = this.store.getPolicy(policyId);
    if (!policy) {
      throw new Error('策略不存在');
    }

    const cfg = this.store.getConfig();
    const maxRetries = triggerType === 'schedule' ? Math.max(0, Number(cfg.retryCount ?? 2)) : 0;
    const retryDelayMs = Math.max(2, Number(cfg.retryDelaySec ?? 10)) * 1000;

    const startTime = Date.now();
    let lastError = null;
    let attempts = 0;

    for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
      attempts = attempt;
      try {
        const result = await this._applyRateLimitsOnDevice({
          deviceIndex: policy.deviceIndex,
          projectId: policy.projectId,
          ports: policy.ports,
          ingress: policy.ingress,
          egress: policy.egress,
        });

        const durationMs = Date.now() - startTime;
        const summary = `成功应用 ${result.appliedCount} 个端口（入口: ${formatRateSummary(policy.ingress)} / 出口: ${formatRateSummary(policy.egress)}）`;

        this.store.patchPolicyRuntime(policy.id, {
          lastRunAt: new Date().toISOString(),
          lastRunStatus: 'success',
          lastRunSummary: summary,
        });

        const log = this.store.addLog({
          triggerType,
          policyId: policy.id,
          policyName: policy.name,
          deviceIndex: policy.deviceIndex,
          deviceName: policy.deviceName,
          ports: policy.ports,
          ingress: policy.ingress,
          egress: policy.egress,
          status: 'success',
          attempts,
          durationMs,
          changes: result.changes,
          error: null,
        });

        console.log(`[Scheduler] [${triggerType}] 策略 "${policy.name}" 执行成功 (${durationMs}ms)`);
        return { ok: true, log, result };
      } catch (err) {
        lastError = err;
        console.error(`[Scheduler] [${triggerType}] 策略 "${policy.name}" 第 ${attempt} 次尝试失败:`, err.message);
        if (attempt <= maxRetries) {
          await sleep(retryDelayMs);
        }
      }
    }

    const durationMs = Date.now() - startTime;
    const errMsg = lastError?.message || '未知错误';

    this.store.patchPolicyRuntime(policy.id, {
      lastRunAt: new Date().toISOString(),
      lastRunStatus: 'failed',
      lastRunSummary: `失败: ${errMsg}`,
    });

    const log = this.store.addLog({
      triggerType,
      policyId: policy.id,
      policyName: policy.name,
      deviceIndex: policy.deviceIndex,
      deviceName: policy.deviceName,
      ports: policy.ports,
      ingress: policy.ingress,
      egress: policy.egress,
      status: 'failed',
      attempts,
      durationMs,
      changes: [],
      error: errMsg,
    });

    return { ok: false, log, error: errMsg };
  }

  executeManualApply({ projectId, deviceIndex, deviceName, ports, ingress, egress }) {
    return this.enqueue(async () => {
      const startTime = Date.now();
      const meta = this.resolveDeviceMeta(deviceIndex, projectId);
      const finalName = deviceName || meta.deviceName;
      try {
        const result = await this._applyRateLimitsOnDevice({
          deviceIndex: meta.deviceIndex,
          projectId: meta.projectId,
          ports,
          ingress,
          egress,
        });
        const durationMs = Date.now() - startTime;
        const log = this.store.addLog({
          triggerType: 'manual_port',
          policyId: null,
          policyName: '手动立即限速',
          deviceIndex: meta.deviceIndex,
          deviceName: finalName,
          ports,
          ingress,
          egress,
          status: 'success',
          attempts: 1,
          durationMs,
          changes: result.changes,
          error: null,
        });
        return { ok: true, log, result };
      } catch (err) {
        const durationMs = Date.now() - startTime;
        const log = this.store.addLog({
          triggerType: 'manual_port',
          policyId: null,
          policyName: '手动立即限速',
          deviceIndex: meta.deviceIndex,
          deviceName: finalName,
          ports,
          ingress,
          egress,
          status: 'failed',
          attempts: 1,
          durationMs,
          changes: [],
          error: err.message,
        });
        throw Object.assign(new Error(err.message), { log });
      }
    });
  }

  executeVlanMutation({ deviceIndex, projectId = '', actionTitle, detailSummary, mutateFn }) {
    return this.enqueue(async () => {
      const startTime = Date.now();
      const meta = this.resolveDeviceMeta(deviceIndex, projectId);
      try {
        const driver = meta.source === 'local'
          ? await this.localManager.getClient(meta.localId)
          : null;
        const vlan = await mutateFn({ meta, driver, cloudClient: this.client });
        const durationMs = Date.now() - startTime;
        const log = this.store.addLog({
          triggerType: 'vlan_config',
          policyId: null,
          policyName: actionTitle || 'VLAN 配置变更',
          deviceIndex: meta.deviceIndex,
          deviceName: meta.deviceName,
          summary: detailSummary || '',
          status: 'success',
          attempts: 1,
          durationMs,
          changes: [],
          error: null,
        });
        return { ok: true, vlan, log };
      } catch (err) {
        const durationMs = Date.now() - startTime;
        const log = this.store.addLog({
          triggerType: 'vlan_config',
          policyId: null,
          policyName: actionTitle || 'VLAN 配置变更',
          deviceIndex: meta.deviceIndex,
          deviceName: meta.deviceName,
          summary: detailSummary || '',
          status: 'failed',
          attempts: 1,
          durationMs,
          changes: [],
          error: err.message,
        });
        throw Object.assign(new Error(err.message), { log });
      }
    });
  }
}
