import { normalizeRateConfig } from './rateLimits.js';
import { formatPortArrToStr, normalizePortId, normalizePortIds } from './ports.js';

function rateError(message, portId, direction) {
  return Object.assign(new Error(message), { portId, direction });
}

function normalizePair(pair, id) {
  const prefix = id ? `端口 ${id} ` : '';
  const read = (direction, label) => {
    try {
      return normalizeRateConfig(pair?.[direction]);
    } catch (err) {
      throw rateError(`${prefix}${label}限速设置有误，${err.message}`, id, direction);
    }
  };
  const ingress = read('ingress', '入口');
  const egress = read('egress', '出口');
  if (ingress.mode === 'keep' && egress.mode === 'keep') {
    throw rateError(`${prefix}入口限速和出口限速不能同时为“保持不变”`, id, 'ingress');
  }
  return { ingress, egress };
}

// A policy has either one shared pair or a complete port map. Never fill
// holes from another port, or silently discard individual rates on an old PUT.
export function normalizeRateRequest(input, existing) {
  const map = input.portRates === undefined ? existing?.portRates : input.portRates;
  if (map !== undefined && map !== null) {
    if (typeof map !== 'object' || Array.isArray(map)) throw new Error('按端口限速配置必须是对象');
    if (input.ingress !== undefined || input.egress !== undefined) {
      throw new Error('按端口设置和统一设置不能同时使用，请刷新后重新选择限速方式');
    }
    const portRates = {};
    for (const [key, pair] of Object.entries(map)) {
      const id = normalizePortId(key);
      if (portRates[id]) throw new Error(`端口 ${id} 重复设置了限速`);
      portRates[id] = normalizePair(pair, id);
    }
    const ids = Object.keys(portRates);
    const ports = normalizePortIds(input.ports === undefined ? ids : input.ports);
    if (ids.length !== ports.length || ports.some((id) => !portRates[id])) {
      throw new Error('按端口限速配置必须与所选端口一一对应');
    }
    return { ports, portRates };
  }
  const ports = normalizePortIds(input.ports === undefined ? existing?.ports : input.ports);
  const pair = normalizePair({
    ingress: input.ingress === undefined ? existing?.ingress : input.ingress,
    egress: input.egress === undefined ? existing?.egress : input.egress,
  });
  return { ports, ...pair };
}

export function ratesForPort(request, id) {
  return request.portRates ? request.portRates[id] : request;
}

export function checkPortCapacity(id, pair, maxMbps) {
  if (!(maxMbps > 0)) return;
  for (const [direction, label] of [['ingress', '入口'], ['egress', '出口']]) {
    const rate = pair[direction];
    if (rate.mode === 'limit' && rate.mbps > maxMbps) {
      throw rateError(`端口 ${id} ${label}限速 ${rate.mbps} Mbps 超过端口最大速率 ${maxMbps} Mbps`, id, direction);
    }
  }
}

// Group intended rates for display. Hardware batching also considers current
// limits, link settings and PoE, and is done separately by the drivers.
export function groupPortRates(request) {
  const groups = new Map();
  for (const id of request.ports) {
    const { ingress, egress } = ratesForPort(request, id);
    const key = JSON.stringify([ingress?.mode, ingress?.mbps, egress?.mode, egress?.mbps]);
    if (!groups.has(key)) groups.set(key, { ports: [], ingress, egress });
    groups.get(key).ports.push(id);
  }
  return [...groups.values()];
}

export function formatRateSummary(rate) {
  if (!rate || rate.mode === 'keep') return '保持不变';
  if (rate.mode === 'unlimited' || Number(rate.mbps) === 0) return '不限速';
  return `${rate.mbps} Mbps`;
}

export function describePortRates(request, separator = '\n') {
  return groupPortRates(request).map(({ ports, ingress, egress }) =>
    `端口 ${formatPortArrToStr(ports, '、')}　入口 ${formatRateSummary(ingress)} / 出口 ${formatRateSummary(egress)}`
  ).join(separator);
}
