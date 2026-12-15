import { normalizeRateRequest, ratesForPort } from '../public/policyRates.js';
import { normalizeTimes, policyTimes } from '../public/schedule.js';

export { normalizePortIds } from '../public/ports.js';
export { normalizeRateRequest };

export function isLocalDeviceIndex(deviceIndex) {
  return String(deviceIndex || '').startsWith('local:');
}

export function extractLocalSwitchId(deviceIndex) {
  const s = String(deviceIndex || '');
  return s.startsWith('local:') ? s.slice(6) : '';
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

  const rates = normalizeRateRequest(input, existing);

  if (existing?.triggerTimes?.length > 1 && input.triggerTimes === undefined && input.triggerTime !== undefined) {
    throw new Error('此策略包含多个时间，请刷新页面或使用 triggerTimes 提交完整时间列表');
  }
  const times = normalizeTimes(input.triggerTimes !== undefined ? input.triggerTimes :
    input.triggerTime !== undefined ? [input.triggerTime] : existing ? policyTimes(existing) : []);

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
    ...rates,
    triggerTime: times[0],
    ...(times.length > 1 ? { triggerTimes: times } : {}),
    daysOfWeek,
    note: String(input.note ?? existing?.note ?? '').trim(),
  };
}

// Only combine equivalent schedules. Moving a write ahead of another rule
// for the same port and minute could change which rate ultimately wins.
export function findMergeGroups(policies) {
  const groups = new Map();
  const owners = new Map();
  const conflicts = new Set();
  for (const p of policies) {
    if (!Array.isArray(p.daysOfWeek) || !p.daysOfWeek.length || !Array.isArray(p.ports) || !p.ports.length) continue;
    const slot = [p.deviceIndex, p.projectId, p.enabled];
    const times = policyTimes(p);
    const days = [...p.daysOfWeek].sort();
    const key = JSON.stringify([...slot, times, days, p.name, p.note || '']);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
    for (const time of times) for (const day of days) {
      for (const id of p.ports) {
        const target = JSON.stringify([...slot, time, day, Number(id)]);
        const owner = owners.get(target);
        if (owner) {
          conflicts.add(owner);
          conflicts.add(key);
        }
        owners.set(target, key);
      }
    }
  }
  const result = new Map();
  for (const [key, group] of groups) {
    if (group.length > 1 && !conflicts.has(key)) result.set(group[0].id, group);
  }
  return result;
}

export function combinePortRates(group) {
  const portRates = {};
  for (const policy of group) {
    const rates = normalizeRateRequest(policy);
    for (const id of rates.ports) {
      if (portRates[id]) throw new Error(`端口 ${id} 在多条策略中重复`);
      const { ingress, egress } = ratesForPort(rates, id);
      portRates[id] = { ingress, egress };
    }
  }
  return { portRates };
}
