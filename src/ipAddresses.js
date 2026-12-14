import { isIP } from 'node:net';
import { addressScope, lanFamilyEnabled } from '../public/networkAddresses.js';

export const isLinkLocal = (address) => addressScope(address) === 'link';

// Use the same canonical spelling for OS addresses and saved exclusions.
// Numeric zones distinguish identical link-local addresses on different NICs.
export function normalizeIp(raw, scopeid = 0) {
  if (typeof raw !== 'string') return '';
  const ip = raw.trim();
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family !== 6) return '';
  const [literal, zone] = ip.split('%');
  const address = new URL(`http://[${literal}]/`).hostname.slice(1, -1);
  if (!isLinkLocal(address)) return zone ? '' : address;
  const scope = scopeid || zone;
  return scope ? `${address}%${scope}` : address;
}

export function normalizeIpList(list, { strict = false } = {}) {
  if (!Array.isArray(list)) {
    if (strict) throw new Error('关闭的地址必须为 IPv4 或 IPv6 地址数组');
    return [];
  }
  const result = new Set();
  for (const raw of list) {
    const ip = normalizeIp(raw);
    if (!ip && strict) throw new Error('关闭的地址中含有无效的 IPv4 或 IPv6 地址');
    if (ip) result.add(ip);
  }
  return [...result];
}

function adapterId(row) {
  const mac = row.mac?.toLowerCase();
  // Virtual adapters can share hardware addresses. Treat a renamed or
  // replaced adapter as a new choice rather than guessing the user's intent.
  return `${row.name}@${mac || ''}`;
}

// Follow a selected address only on its original adapter, family and scope.
// A second address already on that adapter must not replace an unchecked one.
export function addressChoices(interfaces, config) {
  const rows = interfaces.map((item) => {
    const family = isIP(item.address) === 6 ? 'IPv6' : 'IPv4';
    const adapter = adapterId(item);
    return { ...item, family, adapter, key: `${adapter}/${item.address}`, available: true, selected: false };
  });
  if (!config.lanBindings) {
    const disabled = new Set(normalizeIpList(config.disabledLanIps));
    for (const row of rows) {
      row.selected = lanFamilyEnabled(config, row.family) && !disabled.has(row.address);
    }
    return rows;
  }

  const missing = [];
  for (const saved of config.lanBindings) {
    const exact = rows.find((row) => row.key === saved.key);
    if (exact) exact.selected = true;
    else missing.push(saved);
  }
  for (const saved of missing) {
    const candidates = rows.filter((item) => item.available && !item.selected &&
      item.adapter === saved.adapter && item.family === saved.family &&
      addressScope(item.address) === addressScope(saved.address) && !saved.excluded.includes(item.address));
    const count = missing.filter((item) => item.adapter === saved.adapter &&
      item.family === saved.family && addressScope(item.address) === addressScope(saved.address)).length;
    if (candidates.length && candidates.length <= count) {
      // Keep the ID stable across refreshes, including before the user saves.
      candidates[0].selected = true;
      candidates[0].key = saved.key;
    } else {
      rows.push({ ...saved, selected: true, available: false, linkLocal: isLinkLocal(saved.address) });
    }
  }
  return rows;
}

export function selectBindings(choices, keys, previous = []) {
  if (!Array.isArray(keys)) throw new Error('请选择需要监听的网卡地址');
  const selected = new Set(keys);
  return [...selected].map((key) => {
    const row = choices.find((item) => item.key === key);
    if (!row) throw new Error('网卡地址已变化，请刷新后重新选择');
    if (!row.available) return previous.find((item) => item.key === key);
    const { adapter, name, family, address } = row;
    const siblings = choices.filter((item) => item.available && item.adapter === adapter && item.family === family);
    const excluded = new Set(previous.find((item) => item.key === key)?.excluded || []);
    for (const item of siblings) {
      if (selected.has(item.key)) excluded.delete(item.address);
      else excluded.add(item.address);
    }
    return { key: `${adapter}/${address}`, adapter, name, family, address, excluded: [...excluded] };
  });
}

// On an IP change remember the last unambiguous match. If another address
// later joins that adapter it must not displace the active selection.
export function refreshedBindings(config, interfaces) {
  if (!config.customLanAccess || !config.lanAccessEnabled) return null;
  const rows = addressChoices(interfaces, config);
  if (!config.lanBindings) {
    return selectBindings(rows, rows.filter((row) => row.selected).map((row) => row.key));
  }
  let changed = false;
  const bindings = config.lanBindings.map((saved) => {
    const row = rows.find((item) => item.key === saved.key && item.available);
    if (!row || row.address === saved.address) return saved;
    changed = true;
    return { ...saved, key: `${row.adapter}/${row.address}`, address: row.address };
  });
  return changed ? bindings : null;
}
