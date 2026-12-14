import { KBPS_PER_MBPS, kbpsToMbps } from '../public/rateLimits.js';

// v1.1 wrote the entered Mbps multiplied by 1000. Reconstruct the original
// integer wire value before interpreting it on the switch's 1024 scale.
const legacyMbps = (value) => kbpsToMbps(Math.round(Number(value) * 1000));

function migrateRate(rate, historical) {
  if (rate?.mode !== 'limit' || !(rate.mbps > 0)) return;
  const converted = legacyMbps(rate.mbps);
  // Preserve explicit whole-number custom limits (6 stays 6), but recognize
  // old presets, including 512 -> 500. Historical values always reflect the wire.
  if (historical || !Number.isInteger(Number(rate.mbps)) || Number.isInteger(converted)) {
    rate.mbps = converted;
  }
}

export function migrateRateUnits(data) {
  if (data.kbpsPerMbps === KBPS_PER_MBPS) return false;
  if (data.kbpsPerMbps !== undefined && data.kbpsPerMbps !== 1000) {
    throw new Error('无法识别限速换算基数');
  }
  for (const policy of data.policies ?? []) {
    migrateRate(policy.ingress, false);
    migrateRate(policy.egress, false);
    if (policy.lastRunStatus === 'success' && typeof policy.lastRunSummary === 'string') {
      policy.lastRunSummary = policy.lastRunSummary.replace(
        /(\d+(?:\.\d+)?) Mb\/s/g, (_, value) => legacyMbps(value) + ' Mbps',
      );
    }
  }
  for (const log of data.logs ?? []) {
    migrateRate(log.ingress, true);
    migrateRate(log.egress, true);
    for (const change of log.changes ?? []) {
      for (const key of Object.keys(change)) {
        if (!/^(previous|target|actual)(Ingress|Egress)Mbps$/.test(key)) continue;
        if (change[key] == null) continue;
        const kbps = change[key.replace(/Mbps$/, 'Kbps')];
        change[key] = kbps != null ? kbpsToMbps(kbps) : legacyMbps(change[key]);
      }
    }
  }
  data.kbpsPerMbps = KBPS_PER_MBPS;
  return true;
}
