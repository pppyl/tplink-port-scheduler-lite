import { ratesForPort } from './policyRates.js';
import { mbpsToKbps } from './rateLimits.js';

const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;
const DAY_SECONDS = 86400;

// Old policies and native time inputs can omit zero seconds.
export function withSeconds(time) {
  return typeof time === 'string' && time.length === 5 ? time + ':00' : time;
}

export function normalizeTimes(values) {
  if (!Array.isArray(values) || !values.length) throw new Error('请至少添加一个触发时间');
  const times = values.map((value) => {
    if (typeof value !== 'string' || !TIME.test(value.trim())) {
      throw new Error('请使用 24 小时制 HH:mm:ss（例如 17:20:30）');
    }
    return withSeconds(value.trim());
  });
  return [...new Set(times)].sort();
}

// Read pre-upgrade records without rewriting the store on startup.
export function policyTimes(policy) {
  return (policy.triggerTimes ?? [policy.triggerTime]).map(withSeconds);
}

export function hasTriggered(policy, secondKey) {
  const matches = (key) => key === secondKey || (key?.length === 16 && key + ':00' === secondKey);
  return matches(policy.lastTriggeredKey) || Boolean(policy.triggeredKeys?.some(matches));
}

export function sameDevice(a, b) {
  return a.deviceIndex === b.deviceIndex && a.projectId === b.projectId;
}

// Independent directions can safely share a second. Compare actual wire
// targets, not decimal spellings or the settings for other ports.
export function scheduleConflict(policy, policies) {
  if (!policy.enabled) return '';
  const times = new Set(policyTimes(policy));
  const ports = new Set(policy.ports.map(String));
  for (const other of policies) {
    if (!other.enabled || (policy.id && other.id === policy.id) || !sameDevice(policy, other)) continue;
    const day = other.daysOfWeek?.find((d) => policy.daysOfWeek.includes(d));
    if (day === undefined) continue;
    const time = policyTimes(other).find((t) => times.has(t));
    if (!time) continue;
    for (const id of other.ports) {
      if (!ports.has(String(id))) continue;
      const a = ratesForPort(policy, id);
      const b = ratesForPort(other, id);
      for (const [dir, label] of [['ingress', '入口'], ['egress', '出口']]) {
        if (!a?.[dir] || !b?.[dir] || a[dir].mode === 'keep' || b[dir].mode === 'keep') continue;
        if (mbpsToKbps(a[dir].mbps) !== mbpsToKbps(b[dir].mbps)) {
          return `周${'日一二三四五六'[day]} ${time}，端口 ${id} 的${label}限速与「${other.name}」冲突`;
        }
      }
    }
  }
  return '';
}

// Simulate the weekly cycle for one direction. A "keep" instruction does
// not end the previous limit, even if a different policy fires that second.
export function previewDay(policies, day, port, direction) {
  const week = new Map();
  let daily = true;
  for (const p of policies) {
    if (!p.enabled || !p.ports.some((id) => String(id) === String(port))) continue;
    const rate = ratesForPort(p, port)?.[direction];
    if (!rate || rate.mode === 'keep') continue;
    if (p.daysOfWeek.length !== 7) daily = false;
    for (const weekday of p.daysOfWeek) {
      for (const time of policyTimes(p)) {
        const [h, m, s] = time.split(':').map(Number);
        const at = ((weekday - day + 7) % 7) * DAY_SECONDS + h * 3600 + m * 60 + s;
        week.set(at, { at, time, rate });
      }
    }
  }
  const events = [...week.values()].sort((a, b) => a.at - b.at);
  if (!events.length) return { segments: [], ranges: [], repeats: [] };
  const today = events.filter((event) => event.at < DAY_SECONDS);
  let current = events.at(-1).rate;
  let start = 0;
  const segments = [];
  const repeats = [];
  for (const event of today) {
    if (mbpsToKbps(event.rate.mbps) === mbpsToKbps(current.mbps)) {
      repeats.push(event);
      continue;
    }
    if (event.at > start) segments.push({ start, end: event.at, rate: current });
    current = event.rate;
    start = event.at;
  }
  segments.push({ start, end: DAY_SECONDS, rate: current });
  // The bar is always a calendar day. Label a continuous daily period across
  // midnight only when the pattern really repeats the next day.
  const ranges = [...segments];
  if (daily && ranges.length > 1 && mbpsToKbps(ranges[0].rate.mbps) === mbpsToKbps(current.mbps)) {
    const first = ranges.shift();
    ranges[ranges.length - 1] = { ...ranges.at(-1), end: first.end, overnight: true };
  }
  return { segments, ranges, repeats };
}
