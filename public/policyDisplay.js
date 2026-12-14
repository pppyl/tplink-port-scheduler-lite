import { escHtml } from './display.js';
import { formatRateSummary, groupPortRates } from './policyRates.js';

function ratePill(rate, direction) {
  const text = escHtml(formatRateSummary(rate));
  const mode = !rate || rate.mode === 'keep' ? 'keep' :
    rate.mode === 'unlimited' || Number(rate.mbps) === 0 ? 'unlimited' : 'limit';
  return `<span class="pill pill-${mode}" title="${direction} ${text}">${text}</span>`;
}

// Keep each pair on the same grid row as its ports, even when the tags wrap.
export function renderPolicyTargets(policy, deviceName = policy.deviceName) {
  const groups = groupPortRates(policy).map(({ ports, ingress, egress }) => `
    <div class="policy-target-line policy-rate-group">
      <div class="port-tags">${ports.map((id) =>
        `<span class="pill pill-port">端口${escHtml(id)}</span>`
      ).join('')}</div>
      <div class="policy-rates">${ratePill(ingress, '入口')}${ratePill(egress, '出口')}</div>
    </div>`).join('');
  return `<div class="policy-target-line">
    <div class="policy-device">${escHtml(deviceName)}</div>
    <div class="policy-rates rate-head"><span>入口</span><span>出口</span></div>
  </div>${groups}`;
}
