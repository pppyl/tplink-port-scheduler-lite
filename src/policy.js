import { normalizeRateConfig } from '../public/rateLimits.js';

export function isLocalDeviceIndex(deviceIndex) {
  return String(deviceIndex || '').startsWith('local:');
}

export function extractLocalSwitchId(deviceIndex) {
  const s = String(deviceIndex || '');
  return s.startsWith('local:') ? s.slice(6) : '';
}

export function normalizePortIds(rawPorts) {
  if (!Array.isArray(rawPorts) || !rawPorts.length) throw new Error('请至少选择一个目标端口');
  const ids = rawPorts.map((port) => {
    if (!['number', 'string'].includes(typeof port) || !/^\d+$/.test(String(port).trim())
        || !Number.isSafeInteger(Number(port)) || Number(port) < 1) {
      throw new Error('端口号必须为正整数');
    }
    return String(Number(port));
  });
  return [...new Set(ids)].sort((a, b) => Number(a) - Number(b));
}

export function normalizeRateRequest(input, existing) {
  const ports = normalizePortIds(input.ports === undefined ? existing?.ports : input.ports);
  const ingress = normalizeRateConfig(input.ingress === undefined ? existing?.ingress : input.ingress);
  const egress = normalizeRateConfig(input.egress === undefined ? existing?.egress : input.egress);
  if (ingress.mode === 'keep' && egress.mode === 'keep') {
    throw new Error('入口限速和出口限速不能同时为“保持不变”');
  }
  return { ports, ingress, egress };
}

export function normalizePolicyInput(input, existing = null) {
  const name = String(input.name ?? existing?.name ?? '').trim();
  if (!name) throw new Error('策略名称不能为空');

  const deviceIndex = String(input.deviceIndex ?? existing?.deviceIndex ?? '').trim();
  const isLocal = isLocalDeviceIndex(deviceIndex);
  const projectId = isLocal
    ? 'local'
    : String(input.projectId ?? existing?.projectId ?? '').trim();
  const deviceName = String(input.deviceName ?? existing?.deviceName ?? deviceIndex).trim();
  if (!deviceIndex || (!isLocal && !projectId)) {
    throw new Error('请选择目标设备');
  }

  const { ports, ingress, egress } = normalizeRateRequest(input, existing);

  const triggerTime = String(input.triggerTime ?? existing?.triggerTime ?? '').trim();
  if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(triggerTime)) {
    throw new Error('触发时间格式必须为 HH:mm (例如 19:00)');
  }

  const days = input.daysOfWeek === undefined ? existing?.daysOfWeek ?? [0, 1, 2, 3, 4, 5, 6] : input.daysOfWeek;
  if (!Array.isArray(days) || days.length === 0) throw new Error('请至少选择一个生效星期');
  if (days.some((d) => !/^[0-6]$/.test(String(d)) || Array.isArray(d))) {
    throw new Error('星期必须为 0 到 6 的整数');
  }
  const daysOfWeek = [...new Set(days.map(Number))].sort((a, b) => a - b);
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw new Error('策略启用状态必须为布尔值');
  }

  return {
    name,
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing?.enabled ?? true),
    source: isLocal ? 'local' : 'cloud',
    projectId,
    deviceIndex,
    deviceName,
    ports,
    triggerTime,
    daysOfWeek,
    ingress,
    egress,
    note: String(input.note ?? existing?.note ?? '').trim(),
  };
}
