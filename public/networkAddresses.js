// Link-local endpoints include a machine-specific interface index. Present
// them as socket addresses, not as browser URLs with an ambiguous zone.
export function formatEndpoint(address, port) {
  const host = address.includes(':') ? `[${address}]` : address;
  return `${address.includes('%') ? '' : 'http://'}${host}:${port}`;
}

export function lanFamilyEnabled(config, family) {
  return config.lanAccessEnabled !== false &&
    (family === 'IPv6' ? config.ipv6LanEnabled === true : config.ipv4LanEnabled !== false);
}

// Classification of an assigned address, never a claim of inbound reachability.
// Addresses have already been canonicalized by the server.
export function addressScope(ip) {
  if (!ip.includes(':')) return 'ipv4';
  if (/^fe[89ab][0-9a-f]:/i.test(ip)) return 'link';
  if (/^f[cd][0-9a-f]{2}:/i.test(ip)) return 'ula';
  if (!/^[23][0-9a-f]{3}:/i.test(ip)) return 'other';
  const [first, second] = ip.split(':', 2).map((part) => parseInt(part || '0', 16));
  // Exclude special protocol, transition and documentation prefixes.
  if (first === 0x2001 && (second < 0x200 || second === 0xdb8)) return 'other';
  if (first === 0x2002 || first === 0x3ffe || (first === 0x3fff && second < 0x1000)) return 'other';
  return 'global';
}
