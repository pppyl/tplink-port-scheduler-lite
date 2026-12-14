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
