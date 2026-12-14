import { escHtml, renderPortRateGrid } from './display.js';
import { formatRateSummary, groupPortRates } from './policyRates.js';

function ratePill(rate, direction) {
  const text = escHtml(formatRateSummary(rate));
  const mode = !rate || rate.mode === 'keep' ? 'keep' :
    rate.mode === 'unlimited' || Number(rate.mbps) === 0 ? 'unlimited' : 'limit';
  return `<span class="pill pill-${mode}" title="${direction} ${text}">${text}</span>`;
}

export function renderPolicyTargets(policy, deviceName = policy.deviceName) {
  return renderPortRateGrid(deviceName, groupPortRates(policy), ratePill);
}
