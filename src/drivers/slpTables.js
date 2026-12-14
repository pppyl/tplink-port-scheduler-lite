import { kbpsToMbps, mbpsToKbps } from '../../public/rateLimits.js';

const SP_MAX_TO_MBPS = {
  '10M': 10,
  '100M': 100,
  '1000M': 1000,
  '2500M': 2500,
  '5000M': 5000,
  '10G': 10000,
};

/**
 * Flatten TP-LINK table array/object (matches Un() in nms.umd.min.js).
 */
function flattenTableEntries(tableData) {
  if (!tableData) return [];
  const isNonEmpty = (v) => v != null && (typeof v !== 'string' || v.trim().length > 0);
  if (Array.isArray(tableData)) {
    return tableData
      .map((item) => {
        if (item && typeof item === 'object') {
          const keys = Object.keys(item);
          return keys.length > 0 ? item[keys[0]] : null;
        }
        return item;
      })
      .filter(isNonEmpty);
  }
  if (typeof tableData === 'object') {
    return Object.values(tableData).filter(isNonEmpty);
  }
  return [];
}

/**
 * Decode port.pl table entries (exact match of Qn() in nms.umd.min.js).
 */
export function decodePortPlTable(plData, plCapabilityVersion = 2.0) {
  const entries = flattenTableEntries(plData);
  const ports = [];

  entries.forEach((raw, idx) => {
    if (typeof raw !== 'string' || !raw.includes(';')) return;
    const s = raw.split(';');
    let bitStr = Number(s[7] || 0).toString(2);
    while (bitStr.length < 19) bitStr = '0' + bitStr;

    let sfpExtraBits = null;
    let poeLimitMax = undefined;
    if (parseFloat(plCapabilityVersion) >= 3 && s[9] !== undefined) {
      sfpExtraBits = parseInt(s[9], 16).toString(2);
      if (sfpExtraBits.length === 1) sfpExtraBits = '0' + sfpExtraBits;
      poeLimitMax = s[10];
    }

    const enable = { '1': 'on', '0': 'off' }[bitStr.slice(0, 1)] || 'on';
    const status = { '10': 'on', '00': 'off', '01': 'off', '11': 'down' }[bitStr.slice(1, 3)] || 'off';
    const loopState = { '1': 'block', '0': 'normal' }[bitStr.slice(2, 3)] || 'normal';
    const poeState = { '11': 'on', '00': 'nonsupport', '10': 'off' }[bitStr.slice(3, 5)] || 'nonsupport';
    const spMax = {
      '001': '10M',
      '010': '100M',
      '011': '1000M',
      '100': '2500M',
      '101': '5000M',
      '110': '10G',
    }[bitStr.slice(5, 8)] || '1000M';
    const speed = {
      '000': 'none',
      '001': '10M',
      '010': '100M',
      '011': '1000M',
      '100': '2500M',
      '101': '5000M',
      '110': '10G',
    }[bitStr.slice(8, 11)] || 'none';
    const duplex = { '1': 'full', '0': 'half' }[bitStr.slice(11, 12)] || 'half';
    const spDp = {
      '0000': 'auto',
      '0001': '10MH',
      '0010': '10MF',
      '0011': '100MH',
      '0100': '100MF',
      '0101': '1000MH',
      '0110': '1000MF',
      '0111': '2500MH',
      '1000': '2500MF',
      '1001': '5000MH',
      '1010': '5000MF',
      '1011': '10GH',
      '1100': '10GF',
    }[bitStr.slice(12, 16)] || 'auto';
    let media = { '00': 'RJ45', '01': 'SFP', '10': 'RJ45', '11': 'SFP' }[bitStr.slice(16, 18)] || 'RJ45';
    if (sfpExtraBits && parseInt(sfpExtraBits, 2) > 2) {
      media = 'SFP+';
    }
    const loopGlobal = { '0': 'off', '1': 'on' }[bitStr.slice(18, 19)] || 'off';

    let tmnDetectState;
    let permanentPoeState;
    let fastPoeState;
    if (s.length >= 9 && s[8] !== '') {
      let w = Number(s[8] || 0).toString(2);
      while (w.length < 6) w = '0' + w;
      tmnDetectState = { '01': 'on', '00': 'off', '10': 'auto' }[w.slice(0, 2)];
      permanentPoeState = { '11': 'on', '10': 'off' }[w.slice(2, 4)];
      fastPoeState = { '11': 'on', '10': 'off' }[w.slice(4, 6)];
    }

    const ingressKbps = parseInt(s[5] || '0', 16) || 0;
    const egressKbps = parseInt(s[6] || '0', 16) || 0;

    ports.push({
      portIndex: idx,
      id: String(s[0]),
      portNumber: Number(s[0]),
      pvid: s[1] || '1',
      lagId: s[2] || '0',
      poeLimit: Number(s[3] || 0) / 10,
      poeActualCons: Number(s[4] || 0) / 10,
      ingressKbps,
      egressKbps,
      ingressMbps: kbpsToMbps(ingressKbps),
      egressMbps: kbpsToMbps(egressKbps),
      enable,
      status,
      loopState,
      poeState,
      spMax,
      maxMbps: SP_MAX_TO_MBPS[spMax] || 1000,
      speed,
      duplex,
      spDp,
      media,
      loopGlobal,
      tmnDetectState,
      permanentPoeState,
      fastPoeState,
      poeLimitMax,
      raw,
    });
  });

  ports.sort((a, b) => a.portNumber - b.portNumber);
  return ports;
}

/**
 * Decode port.ps live traffic stats.
 * Entry format: "1,hex_up,hex_down" (in bytes/s or KB/s depending on firmware).
 */
export function decodePortPsTable(psData) {
  const entries = flattenTableEntries(psData);
  const map = new Map();
  for (const raw of entries) {
    if (typeof raw !== 'string' || !raw.includes(',')) continue;
    const [portId, upHex, downHex] = raw.split(',');
    map.set(String(portId), {
      upBps: parseInt(upHex || '0', 16) || 0,
      downBps: parseInt(downHex || '0', 16) || 0,
    });
  }
  return map;
}


export function mbpsToHexKbps(mbps) {
  const kbps = mbpsToKbps(mbps);
  return Number.isFinite(kbps) && kbps > 0 ? kbps.toString(16) : '0';
}

// Firmware may return fewer rows than requested, even in the middle of the table.
export async function readSlpTable(send, section, table, pageSize, countHint = 0) {
  const rows = [];
  let total = countHint;
  const seen = new Set();
  do {
    const start = rows.length;
    const end = total ? Math.min(start + pageSize, total) : start + pageSize;
    const page = await send({ method: 'get', [section]: { table, para: { start, end } } });
    const result = page?.[section];
    if (!start) {
      total = Number(result?.count?.[table] ?? countHint);
      if (!Number.isSafeInteger(total) || total < 0 || total > 4096) {
        throw new Error(`设备返回的 ${table} 表长度无效`);
      }
    }
    const entries = flattenTableEntries(result?.[table]);
    for (const entry of entries) {
      if (typeof entry !== 'string') continue;
      const id = table === 'q' ? entry.split(';')[1] : entry.split(/[;,]/, 1)[0];
      if (!id || seen.has(id)) continue;
      seen.add(id);
      rows.push(entry);
    }
    if (rows.length === start) {
      if (table !== 'ps' && start < total) {
        throw new Error(`设备返回的 ${table} 表不完整（已读取 ${start}/${total}）`);
      }
      break;
    }
  } while (rows.length < total);
  return rows;
}

export async function readSlpPorts(send) {
  const entries = await readSlpTable(send, 'port', 'pl', 10);
  const ports = decodePortPlTable(entries);
  if (!ports.length || ports.length !== entries.length) throw new Error('未读到完整的端口配置');
  return ports;
}
