import { KBPS_PER_MBPS, kbpsToMbps } from './rateLimits.js';

export function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function formatThroughput(kbps) {
  if (kbps === null || kbps === undefined) return '—';
  if (kbps === 0) return '0 Kbps';
  if (kbps >= KBPS_PER_MBPS) return `${kbpsToMbps(kbps).toFixed(2)} Mbps`;
  return `${kbps} Kbps`;
}

// Group only identical before/after descriptions within one execution.
export function renderLogChanges(changes) {
  const rate = (value) => value > 0 ? `${Number(value)} Mbps` : '不限速';
  const groups = new Map();
  for (const change of changes) {
    const ingress = `入口 ${rate(change.previousIngressMbps)} → <strong>${rate(change.targetIngressMbps)}</strong>`;
    const egress = `出口 ${rate(change.previousEgressMbps)} → <strong>${rate(change.targetEgressMbps)}</strong>`;
    const detail = `${ingress} ｜ ${egress}`;
    if (!groups.has(detail)) groups.set(detail, new Set());
    groups.get(detail).add(String(change.portId));
  }
  return [...groups].map(([detail, ids]) => {
    const ports = [...ids].sort((a, b) => Number(a) - Number(b)).join('、');
    return `<div>端口${escHtml(ports)}：${detail}</div>`;
  }).join('');
}

/**
 * Physical switch front-panel layout: odd ports on top row (1,3,5...), even ports on bottom row (2,4,6...).
 */
export function orderPortsPhysical(list) {
  const odds = [];
  const evens = [];
  for (const item of list) {
    const num = Number(typeof item === 'object' ? (item.portNumber ?? item.id) : item);
    if (num % 2 === 1) odds.push(item);
    else evens.push(item);
  }
  return [...odds, ...evens];
}
