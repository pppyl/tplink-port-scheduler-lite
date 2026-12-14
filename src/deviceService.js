import { isLocalDeviceIndex, extractLocalSwitchId, normalizeRateRequest } from './policy.js';

export class DeviceService {
  constructor(store, cloudClient, localSwitchManager) {
    this.store = store;
    this.client = cloudClient;
    this.localManager = localSwitchManager;
    this.queues = new Map();
  }

  // A local switch has its own connection. All cloud writes share one cloud client.
  enqueue(deviceIndex, operation) {
    const key = isLocalDeviceIndex(deviceIndex) ? deviceIndex : 'cloud';
    const previous = this.queues.get(key) ?? Promise.resolve();
    const result = previous.then(operation);
    const settled = result.then(cleanup, cleanup);
    const queues = this.queues;
    function cleanup() {
      if (queues.get(key) === settled) queues.delete(key);
    }
    queues.set(key, settled);
    return result;
  }

  async drain() {
    while (this.queues.size) await Promise.all(this.queues.values());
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

  async applyRateLimits(meta, request) {
    const { ports, ingress, egress, portRates } = normalizeRateRequest(request);
    const command = portRates
      ? { portIds: ports, portRates }
      : { portIds: ports, ingressConfig: ingress, egressConfig: egress };
    if (meta.source === 'local') {
      const driver = await this.localManager.getClient(meta.localId);
      return driver.setPortRateLimits(command);
    }
    return this.client.setPortRateLimits({
      projectId: meta.projectId,
      devId: meta.deviceIndex,
      ...command,
    });
  }

  async getDevicePorts(deviceIndex, { projectId = '', includeLiveStats = true, includeComments = true } = {}) {
    const meta = this.resolveDeviceMeta(deviceIndex, projectId);
    if (meta.source === 'local') {
      const driver = await this.localManager.getClient(meta.localId);
      const { ports } = await driver.getPorts();
      if (ports.length > 0 && this.store.getLocalSwitch(meta.localId) === meta.switchConfig && Number(meta.switchConfig.portCount) !== ports.length) {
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
      if (vlan.portCount > 0 && this.store.getLocalSwitch(meta.localId) === meta.switchConfig && Number(meta.switchConfig.portCount) !== vlan.portCount) {
        this.store.updateLocalSwitch(meta.localId, { portCount: vlan.portCount });
      }
      return { meta, vlan };
    }
    const vlan = await this.client.getVlanConfig(meta.projectId, meta.deviceIndex);
    return { meta, vlan };
  }

  executeManualApply(request) {
    const { deviceIndex, projectId, deviceName } = request;
    const rates = normalizeRateRequest(request);
    return this.runMutation(deviceIndex, projectId, {
      triggerType: 'manual_port', policyName: '手动立即限速', deviceName, ...rates,
    }, async (meta) => ({ result: await this.applyRateLimits(meta, rates) }));
  }

  executeVlanMutation({ deviceIndex, projectId, actionTitle, detailSummary, mutateFn }) {
    return this.runMutation(deviceIndex, projectId, {
      triggerType: 'vlan_config', policyName: actionTitle || 'VLAN 配置变更', summary: detailSummary || '',
    }, async (meta) => {
      const driver = meta.source === 'local' ? await this.localManager.getClient(meta.localId) : null;
      return { vlan: await mutateFn({ meta, driver, cloudClient: this.client }) };
    });
  }

  runMutation(deviceIndex, projectId, fields, mutate) {
    return this.enqueue(deviceIndex, async () => {
      const meta = this.resolveDeviceMeta(deviceIndex, projectId);
      const start = Date.now();
      const base = {
        policyId: null, attempts: 1, deviceIndex, ...fields, deviceName: fields.deviceName || meta.deviceName,
      };
      let outcome;
      try {
        outcome = await mutate(meta);
      } catch (err) {
        const log = this.store.addLog({
          ...base, status: 'failed', durationMs: Date.now() - start, changes: [], error: err.message,
        });
        throw Object.assign(new Error(err.message, { cause: err }), { log });
      }
      const log = this.store.addLog({
        ...base, status: 'success', durationMs: Date.now() - start,
        changes: outcome.result?.changes ?? [], error: null,
      });
      return { ok: true, ...outcome, log };
    });
  }
}
