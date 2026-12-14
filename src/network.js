import os from 'node:os';
import { isIP } from 'node:net';
import { normalizeIp, normalizeIpList, isLinkLocal, addressChoices, selectBindings } from './ipAddresses.js';
import { formatEndpoint, lanFamilyEnabled } from '../public/networkAddresses.js';

const VIRTUAL_NIC_RE = /vmware|virtual|vbox|vethernet|wsl|hyper-v|docker|loopback|tailscale|zerotier|wireguard|wintun|tap|tun|nordlynx|clash|mihomo|sing-box|radmin|hamachi|bluetooth|蓝牙/i;

const STACKS = [
  { family: 'IPv4', local: '127.0.0.1', any: '0.0.0.0' },
  { family: 'IPv6', local: '::1', any: '::' },
];

export function getLanInterfaces(nets = os.networkInterfaces()) {
  const seen = new Set();
  const list = [];
  for (const [name, entries] of Object.entries(nets)) {
    const isVirtual = VIRTUAL_NIC_RE.test(name) || entries?.some((net) => net.netmask === '255.255.255.255');
    for (const net of entries || []) {
      if (net.internal) continue;
      const address = normalizeIp(net.address, net.scopeid);
      if (!address || seen.has(address) || /^127\./.test(address)
          || STACKS.some(({ any, local }) => address === any || address === local)) continue;
      seen.add(address);
      list.push({
        name, address, isVirtual,
        family: isIP(address) === 6 ? 'IPv6' : 'IPv4',
        linkLocal: isLinkLocal(address),
        prefixLength: net.cidr?.split('/')[1] ?? '',
        netmask: net.netmask || '',
        mac: net.mac || '',
      });
    }
  }
  return list.sort((a, b) => a.family.localeCompare(b.family)
    || Number(a.linkLocal) - Number(b.linkLocal)
    || a.address.localeCompare(b.address, 'en', { numeric: true }));
}

function includesAddress(hosts, ip) {
  return hosts.includes(ip) || hosts.includes(isIP(ip) === 6 ? '::' : '0.0.0.0');
}

function addressesForHosts(hosts, interfaces) {
  return interfaces.map((item) => item.address).filter((ip) => includesAddress(hosts, ip));
}

export function resolveBindPlan(netConfig, interfaces, envHost = '') {
  const allLanIps = interfaces.map((item) => item.address);
  const bindHosts = [];
  let mode;
  if (envHost) {
    const host = normalizeIp(envHost.replace(/^\[(.*)\]$/, '$1')) || envHost;
    bindHosts.push(host);
    if (STACKS.some((s) => host === s.any)) mode = 'env_all';
    else if (host === 'localhost' || STACKS.some((s) => host === s.local)) mode = 'env_local';
    else mode = 'env_host';
  } else {
    // Keep both loopback sockets stable. Explicit sockets allow a live switch
    // between all addresses and a subset without overlapping wildcard binds.
    bindHosts.push(...STACKS.map((s) => s.local));
    const choices = addressChoices(interfaces, netConfig);
    for (const item of choices) {
      if (!item.available || !lanFamilyEnabled(netConfig, item.family)) continue;
      if ((netConfig.lanBindings && !netConfig.customLanAccess) || item.selected) bindHosts.push(item.address);
    }
    mode = bindHosts.length === 2 ? 'local_only' : bindHosts.length === allLanIps.length + 2 ? 'all' : 'selected';
  }
  const exposedLanIps = addressesForHosts(bindHosts, interfaces);
  return {
    mode, bindHosts, exposedLanIps,
    disabledLanIps: allLanIps.filter((ip) => !exposedLanIps.includes(ip)),
  };
}

export function prepareNetworkPatch(body, config, interfaces) {
  const patch = {};
  if (body.port !== undefined) {
    const port = Number(body.port);
    if (!['number', 'string'].includes(typeof body.port) || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('端口号必须为 1 - 65535 之间的整数');
    }
    patch.port = port;
  }
  for (const field of ['lanAccessEnabled', 'ipv4LanEnabled', 'ipv6LanEnabled', 'customLanAccess']) {
    if (body[field] === undefined) continue;
    if (typeof body[field] !== 'boolean') throw new Error('网络监听开关必须为布尔值');
    patch[field] = body[field];
  }
  if (body.selectedLanKeys !== undefined) {
    if (body.disabledLanIps !== undefined) throw new Error('不能同时指定启用和禁用的地址列表');
    if (patch.customLanAccess === undefined) throw new Error('请选择监听地址模式');
    const choices = addressChoices(interfaces, config);
    patch.lanBindings = selectBindings(choices, body.selectedLanKeys, config.lanBindings || []);
    patch.disabledLanIps = [];
  } else if (body.disabledLanIps !== undefined) {
    // Compatibility with the old IP exclusion form.
    patch.disabledLanIps = normalizeIpList(body.disabledLanIps, { strict: true });
    // A cached IPv4-only page also lists IPv6 now, but cannot convey the
    // protocol switch. Never acknowledge an ambiguous selection as applied.
    if (body.lanAccessEnabled === true && body.ipv6LanEnabled === undefined &&
        patch.disabledLanIps.some((ip) => isIP(ip) === 6)) {
      throw Object.assign(new Error('当前是旧版设置页，请按 Ctrl+F5 刷新后重新勾选地址并保存。'), { statusCode: 409 });
    }
    patch.lanBindings = null;
  } else if (patch.customLanAccess !== undefined) {
    throw new Error('缺少所选网卡地址');
  }
  return patch;
}

function sameSortedArray(a, b) {
  const sa = [...new Set(a || [])].sort();
  const sb = [...new Set(b || [])].sort();
  if (sa.length !== sb.length) return false;
  return sa.every((v, i) => v === sb[i]);
}

export function createNetwork(store, env = process.env, listInterfaces = getLanInterfaces) {
  const ENV_HOST = String(env.HOST || '').trim();
  const port = Number(env.PORT);
  const ENV_PORT = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  const initial = store.getPublicConfig();
  const activePort = ENV_PORT ?? initial.port;
  const interfaces = listInterfaces();
  const plan = resolveBindPlan(initial, interfaces, ENV_HOST);
  const runtime = {
    activeBindPlan: plan, activeBoundHosts: [], activeBindWarnings: [],
    interfaces, listInterfaces, activePort, ENV_HOST, ENV_PORT, buildNetworkConfigPayload,
    updateSettings: (input) => store.updateConfig(prepareNetworkPatch(input, store.getPublicConfig(), listInterfaces())),
    managed: false,
    url: localUrl(ENV_HOST ? plan.bindHosts[0] : '', activePort),
  };

  function buildNetworkConfigPayload() {
    const { activeBindPlan, activeBoundHosts, activeBindWarnings, activePort } = runtime;
    const pubCfg = store.getPublicConfig();
    const interfaces = listInterfaces();
    const ifaceIpSet = new Set(interfaces.map((i) => i.address));
    const savedPlan = resolveBindPlan(pubCfg, interfaces, ENV_HOST);
    const activeLanIps = addressesForHosts(activeBoundHosts, interfaces);
    const activeLoopbacks = STACKS.map((s) => s.local).filter((ip) => includesAddress(activeBoundHosts, ip));
    const portChanged = !ENV_PORT && pubCfg.port !== activePort;
    const lanChanged = !ENV_HOST && !sameSortedArray(savedPlan.bindHosts, activeBindPlan.bindHosts);
    const restartRequired = !runtime.managed && Boolean(portChanged || lanChanged);

    return {
      activePort,
      managed: runtime.managed,
      passwordRequired: store.getWebAuthState?.().enabled ?? false,
      savedPort: pubCfg.port,
      portChanged,
      portViaEnv: Boolean(ENV_PORT),
      hostViaEnv: Boolean(ENV_HOST),
      envHost: ENV_HOST || '',
      activeLanMode: activeBindPlan?.mode || 'all',
      activeLanIps,
      activeLoopbacks,
      activeBoundHosts: [...activeBoundHosts],
      activeBindWarnings: [...activeBindWarnings],
      lanAccessEnabled: pubCfg.lanAccessEnabled,
      ipv4LanEnabled: pubCfg.ipv4LanEnabled,
      ipv6LanEnabled: pubCfg.ipv6LanEnabled,
      customLanAccess: pubCfg.customLanAccess,
      disabledLanIps: [...pubCfg.disabledLanIps],
      staleDisabledIps: pubCfg.disabledLanIps.filter((ip) => !ifaceIpSet.has(ip)),
      savedLanMode: savedPlan.mode,
      savedExposedLanIps: savedPlan.exposedLanIps,
      lanChanged,
      restartRequired,
      interfaces: addressChoices(interfaces, pubCfg).map((item) => ({
        ...item,
        savedEnabled: item.available && savedPlan.exposedLanIps.includes(item.address),
        currentlyListening: item.available && activeLanIps.includes(item.address),
      })),
    };
  }

  return runtime;
}

export function localUrl(host, port) {
  const address = STACKS.find((s) => host === s.any)?.local || host || 'localhost';
  return formatEndpoint(address, port);
}
