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

export function renderPortTags(ports) {
  return `<div class="port-tags">${ports.map((id) =>
    `<span class="pill pill-port">端口${escHtml(id)}</span>`
  ).join('')}</div>`;
}

// Keep each pair on the same grid row as its ports, even when the tags wrap.
export function renderPortRateGrid(deviceName, groups, renderRate) {
  const rows = groups.map(({ ports, ingress, egress }) => `
    <div class="policy-target-line policy-rate-group">
      ${renderPortTags(ports)}
      <div class="policy-rates">${renderRate(ingress, '入口')}${renderRate(egress, '出口')}</div>
    </div>`).join('');
  return `<div class="policy-target-line">
    <div class="policy-device">${escHtml(deviceName)}</div>
    <div class="policy-rates rate-head"><span>入口</span><span>出口</span></div>
  </div>${rows}`;
}

function logRate(before, after, setting) {
  const previous = before == null ? null : Number(before);
  const target = after == null ? null : Number(after);
  return { previous, target, keep: setting?.mode === 'keep' && previous === target };
}

// Keep different starting rates separate even when their targets are equal.
export function groupLogChanges(changes, log = {}) {
  const groups = new Map();
  for (const change of changes) {
    const id = String(change.portId);
    const pair = log.portRates?.[id] ?? log;
    const ingress = logRate(change.previousIngressMbps, change.targetIngressMbps, pair.ingress);
    const egress = logRate(change.previousEgressMbps, change.targetEgressMbps, pair.egress);
    const key = JSON.stringify([ingress, egress]);
    if (!groups.has(key)) groups.set(key, { ports: new Set(), ingress, egress });
    groups.get(key).ports.add(id);
  }
  return [...groups.values()].map(({ ports, ...rates }) => ({
    ports: [...ports].sort((a, b) => Number(a) - Number(b)), ...rates,
  }));
}

function logRateText(value) {
  return value == null ? '—' : value === 0 ? '不限速' : `${value} Mbps`;
}

function logRatePill(value, keep = false) {
  const mode = keep || value == null ? 'keep' : value === 0 ? 'unlimited' : 'limit';
  return `<span class="pill pill-${mode}">${keep ? '保持不变' : logRateText(value)}</span>`;
}

function renderLogRate({ previous, target, keep }, direction) {
  const title = `${direction} ${logRateText(previous)} → ${logRateText(target)}`;
  const to = logRatePill(target, keep);
  const content = previous === target ? to :
    `${logRatePill(previous)}<span class="log-target"><span class="log-arrow">→</span>${to}</span>`;
  return `<div class="log-rate" title="${title}" aria-label="${title}" role="group">${content}</div>`;
}

export function renderLogChanges(changes, log = {}) {
  return renderPortRateGrid(log.deviceName || log.deviceIndex, groupLogChanges(changes, log), renderLogRate);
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
