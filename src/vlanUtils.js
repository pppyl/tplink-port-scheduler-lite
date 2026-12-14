/**
 * Shared 802.1Q VLAN bitmask, range formatting, validation, and safe apply planning utilities.
 * Used uniformly across TP-LINK Cloud SLP, Local SLP, and Local Easy Smart drivers.
 */

export function formatPortArrToStr(portIds) {
  const nums = [
    ...new Set(
      (portIds || [])
        .map((p) => Number(p))
        .filter((n) => Number.isInteger(n) && n > 0)
    ),
  ].sort((a, b) => a - b);
  if (nums.length === 0) return '';
  const ranges = [];
  let start = nums[0];
  let prev = nums[0];
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] === prev + 1) {
      prev = nums[i];
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = nums[i];
      prev = nums[i];
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  return ranges.join(',');
}

export function parsePortRangeStr(str, maxPort = 64) {
  if (!str) return [];
  const out = new Set();
  const parts = String(str)
    .replace(/，/g, ',')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const part of parts) {
    if (part.includes('-')) {
      const [aStr, bStr] = part.split('-').map((s) => s.trim());
      const a = Number(aStr);
      const b = Number(bStr);
      if (Number.isInteger(a) && Number.isInteger(b) && a >= 1 && b >= a) {
        for (let p = a; p <= Math.min(b, maxPort); p++) out.add(p);
      }
    } else {
      const n = Number(part);
      if (Number.isInteger(n) && n >= 1 && n <= maxPort) out.add(n);
    }
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Decode a decimal or hex port bitmask (bit 0 = port 1) into sorted 1-based port numbers.
 * Uses BigInt so switches with >31 ports (e.g. 48-port) work accurately without 32-bit sign overflow.
 */
export function bitmaskToPortList(maskValue, maxPorts = 64) {
  if (maskValue === null || maskValue === undefined || maskValue === '') return [];
  let mask = 0n;
  try {
    const raw = String(maskValue).trim();
    if (!raw || raw === '0' || raw === '0x0') return [];
    mask = BigInt(raw);
  } catch {
    const num = Number(maskValue);
    if (!Number.isFinite(num) || num <= 0) return [];
    mask = BigInt(Math.trunc(num));
  }
  if (mask <= 0n) return [];
  const ports = [];
  for (let i = 0; i < maxPorts; i++) {
    if ((mask >> BigInt(i)) & 1n) {
      ports.push(i + 1);
    }
  }
  return ports;
}

/**
 * Encode 1-based port numbers into an unsigned 32-bit integer bitmask (for Easy Smart CGI).
 */
export function portListToUint32Mask(portIds) {
  let mask = 0;
  for (const raw of portIds || []) {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1 && n <= 32) {
      mask = (mask | (1 << (n - 1))) >>> 0;
    }
  }
  return mask >>> 0;
}

export function normalizePortNumberList(input, maxPort = 64) {
  if (typeof input === 'string') {
    return parsePortRangeStr(input, maxPort);
  }
  if (!Array.isArray(input)) return [];
  return [
    ...new Set(
      input
        .map((p) => Number(p))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= maxPort)
    ),
  ].sort((a, b) => a - b);
}

export function validateVlanName(name) {
  const trimmed = String(name ?? '').trim();
  if (!trimmed) return '';
  if (!/^[a-zA-Z0-9 _\-\u4e00-\u9fa5]+$/.test(trimmed)) {
    throw new Error('VLAN 名称仅支持中文、英文字母、数字、空格、连字符(-)和下划线(_)');
  }
  let byteLen = 0;
  for (const ch of trimmed) {
    byteLen += ch.charCodeAt(0) <= 128 ? 1 : 3;
  }
  if (byteLen > 12) {
    throw new Error('VLAN 名称过长（最多 12 字节，每个中文占 3 字节）');
  }
  return trimmed;
}

export function normalizeVlanEntry(entry, maxPort = 64) {
  const vid = Number(entry?.vid);
  if (!Number.isInteger(vid) || vid < 1 || vid > 4094) {
    throw new Error(`VLAN ID 无效: ${entry?.vid}（范围 1-4094）`);
  }
  const name = validateVlanName(entry?.name ?? entry?.vlanName ?? '');
  const untaggedPorts = normalizePortNumberList(entry?.untaggedPorts ?? entry?.up ?? [], maxPort);
  const untagSet = new Set(untaggedPorts);
  const taggedPorts = normalizePortNumberList(entry?.taggedPorts ?? entry?.tp ?? [], maxPort).filter(
    (p) => !untagSet.has(p)
  );
  const memberPorts = [...new Set([...untaggedPorts, ...taggedPorts])].sort((a, b) => a - b);

  return {
    vid,
    name: vid === 1 && !name ? 'Default' : name,
    untaggedPorts,
    taggedPorts,
    memberPorts,
    untaggedStr: formatPortArrToStr(untaggedPorts),
    taggedStr: formatPortArrToStr(taggedPorts),
    memberStr: formatPortArrToStr(memberPorts),
  };
}

/**
 * Clip and sanitize a source VLAN snapshot so it safely applies to a target switch with `targetPortCount` ports.
 * Ensures:
 *  - Ports > targetPortCount are cleanly dropped.
 *  - Non-1 VLANs with 0 remaining ports after clipping are skipped (and reported in warnings).
 *  - Every port 1..targetPortCount remains a member of at least one VLAN (adding orphaned ports to VLAN 1).
 *  - Every port's target PVID points to a VLAN of which that port is actually a member (falling back to its untagged VLAN or 1).
 */
export function buildSafeVlanCopyPlan(snapshot, targetPortCount) {
  const maxP = Math.max(1, Number(targetPortCount) || 24);
  const warnings = [];
  const enabled = Boolean(snapshot?.enabled);

  if (!enabled) {
    return {
      enabled: false,
      nonDefaultVlans: [],
      defaultVlan: null,
      pvids: {},
      warnings,
    };
  }

  const rawVlans = Array.isArray(snapshot?.vlans) ? snapshot.vlans : [];
  const vlanMap = new Map();

  for (const raw of rawVlans) {
    const vid = Number(raw.vid);
    if (!Number.isInteger(vid) || vid < 1 || vid > 4094) continue;
    const origUntag = normalizePortNumberList(raw.untaggedPorts ?? raw.up ?? [], 128);
    const origTag = normalizePortNumberList(raw.taggedPorts ?? raw.tp ?? [], 128);
    const clippedUntag = origUntag.filter((p) => p <= maxP);
    const clippedTag = origTag.filter((p) => p <= maxP && !clippedUntag.includes(p));

    if (origUntag.some((p) => p > maxP) || origTag.some((p) => p > maxP)) {
      warnings.push(`VLAN ${vid} 中超出目标设备端口数 (${maxP}) 的端口已自动忽略`);
    }
    if (vid !== 1 && clippedUntag.length === 0 && clippedTag.length === 0) {
      warnings.push(`VLAN ${vid} 裁剪后无有效成员端口，已跳过`);
      continue;
    }

    let safeName = '';
    try {
      safeName = validateVlanName(raw.name ?? raw.vlanName ?? '');
    } catch {
      safeName = '';
    }

    vlanMap.set(vid, {
      vid,
      name: vid === 1 && !safeName ? 'Default' : safeName,
      untaggedPorts: clippedUntag,
      taggedPorts: clippedTag,
      memberPorts: [...new Set([...clippedUntag, ...clippedTag])].sort((a, b) => a - b),
    });
  }

  // Ensure VLAN 1 exists in the plan
  if (!vlanMap.has(1)) {
    vlanMap.set(1, {
      vid: 1,
      name: 'Default',
      untaggedPorts: [],
      taggedPorts: [],
      memberPorts: [],
    });
  }

  // Check if any port 1..maxP belongs to zero VLANs; if so, keep it in VLAN 1 untagged
  const coveredPorts = new Set();
  for (const v of vlanMap.values()) {
    for (const p of v.memberPorts) coveredPorts.add(p);
  }
  const vlan1 = vlanMap.get(1);
  for (let p = 1; p <= maxP; p++) {
    if (!coveredPorts.has(p)) {
      vlan1.untaggedPorts.push(p);
      vlan1.memberPorts.push(p);
      coveredPorts.add(p);
    }
  }
  vlan1.untaggedPorts.sort((a, b) => a - b);
  vlan1.memberPorts.sort((a, b) => a - b);

  // Build valid PVID map for ports 1..maxP
  const srcPvids = snapshot?.pvids || {};
  const pvids = {};
  for (let p = 1; p <= maxP; p++) {
    const desired = Number(srcPvids[String(p)] ?? srcPvids[p]);
    if (Number.isInteger(desired) && vlanMap.has(desired) && vlanMap.get(desired).memberPorts.includes(p)) {
      pvids[String(p)] = desired;
      continue;
    }
    // Fallback: first non-1 untagged VLAN containing this port, else first VLAN containing it, else 1
    let fallbackVid = null;
    for (const v of vlanMap.values()) {
      if (v.vid !== 1 && v.untaggedPorts.includes(p)) {
        fallbackVid = v.vid;
        break;
      }
    }
    if (!fallbackVid) {
      for (const v of vlanMap.values()) {
        if (v.memberPorts.includes(p)) {
          fallbackVid = v.vid;
          break;
        }
      }
    }
    pvids[String(p)] = fallbackVid || 1;
  }

  const nonDefaultVlans = [...vlanMap.values()]
    .filter((v) => v.vid !== 1)
    .sort((a, b) => a.vid - b.vid);

  return {
    enabled: true,
    nonDefaultVlans,
    defaultVlan: vlan1,
    pvids,
    warnings,
  };
}

export async function applyVlanSnapshot(driver, snapshot, { overwriteExtra = true } = {}) {
  let current = await driver.getVlanConfig();
  const plan = buildSafeVlanCopyPlan(snapshot, current.portCount);
  const steps = [];

  if (!plan.enabled) {
    if (current.enabled) {
      current = await driver.setVlanEnabled(false);
      steps.push('已关闭 802.1Q VLAN');
    } else {
      steps.push('802.1Q VLAN 已处于关闭状态');
    }
    return { vlan: current, warnings: plan.warnings, steps };
  }

  if (!current.enabled) {
    current = await driver.setVlanEnabled(true);
    steps.push('已开启 802.1Q VLAN');
  }

  for (const v of plan.nonDefaultVlans) {
    await driver.upsertVlan(v);
  }
  if (plan.nonDefaultVlans.length > 0) {
    steps.push(`已写入 ${plan.nonDefaultVlans.length} 个自定义 VLAN`);
  }

  if (Object.keys(plan.pvids).length > 0) {
    await driver.setPortPvids(plan.pvids);
    steps.push(`已同步 ${Object.keys(plan.pvids).length} 个端口的 PVID`);
  }

  if (plan.defaultVlan) {
    await driver.upsertVlan(plan.defaultVlan);
    steps.push('已更新默认 VLAN 1 成员端口');
  }

  if (overwriteExtra) {
    const targetVids = new Set([1, ...plan.nonDefaultVlans.map((v) => v.vid)]);
    const afterState = await driver.getVlanConfig();
    const extraVids = afterState.vlans
      .map((v) => v.vid)
      .filter((vid) => vid !== 1 && !targetVids.has(vid));
    if (extraVids.length > 0) {
      await driver.deleteVlans(extraVids);
      steps.push(`已清理多余 VLAN: ${extraVids.join(', ')}`);
    }
  }

  const finalVlan = await driver.getVlanConfig();
  return { vlan: finalVlan, warnings: plan.warnings, steps };
}
