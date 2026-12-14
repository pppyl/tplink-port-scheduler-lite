// The switch accepts integer Kbps. Keep the exact ratio until the wire boundary.
export const KBPS_PER_MBPS = 1024;
export const RATE_PRESETS = [50, 100, 200, 400, 500, 600];

export function mbpsToKbps(mbps) {
  return Math.round(Number(mbps) * KBPS_PER_MBPS);
}

export function kbpsToMbps(kbps) {
  return Number(kbps) / KBPS_PER_MBPS;
}

export function kbPerSecondToMbps(value) {
  return kbpsToMbps(Number(value) * 8);
}

export function mbpsToKbPerSecond(value) {
  return Number(value) * KBPS_PER_MBPS / 8;
}

// Shared by the browser forms and the API. Explicit zero means unlimited.
export function normalizeRateConfig(cfg, fallbackMode = 'keep') {
  const mode = cfg === undefined ? fallbackMode : cfg?.mode;
  if (mode === 'keep' || mode === 'unlimited') return { mode, mbps: 0 };
  if (mode !== 'limit') throw new Error('限速模式无效');
  const raw = cfg.mbps;
  if (typeof raw !== 'number' && !(typeof raw === 'string' && raw.trim())) {
    throw new Error('请输入限速数值 (Mbps)');
  }
  const mbps = Number(raw);
  if (!Number.isFinite(mbps) || mbps < 0 || mbps > 10000) {
    throw new Error('限速值必须在 0 到 10000 Mbps 之间');
  }
  if (mbps === 0) return { mode: 'unlimited', mbps: 0 };
  if (mbps < kbpsToMbps(1)) throw new Error('限速值不能小于 1 Kbps');
  return { mode: 'limit', mbps };
}
