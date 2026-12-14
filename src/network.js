import os from 'node:os';
import { isIP } from 'node:net';

const VIRTUAL_NIC_RE = /vmware|virtual|vbox|vethernet|wsl|hyper-v|docker|loopback|tailscale|zerotier|wireguard|wintun|tap|tun|nordlynx|clash|mihomo|sing-box|radmin|hamachi|bluetooth|蓝牙/i;

export function getLanInterfaces() {
  const seen = new Set();
  const list = [];
  const nets = os.networkInterfaces();
  for (const [name, entries] of Object.entries(nets)) {
    for (const net of entries || []) {
      if (net.family === 'IPv4' && !net.internal && !seen.has(net.address)) {
        seen.add(net.address);
        list.push({
          name,
          address: net.address,
          netmask: net.netmask || '',
          mac: net.mac || '',
          isVirtual: VIRTUAL_NIC_RE.test(name) || net.netmask === '255.255.255.255',
        });
      }
    }
  }
  return list;
}

export function resolveBindPlan(netConfig, interfaces, ENV_HOST = '') {
  const allLanIps = interfaces.map((i) => i.address);
  if (ENV_HOST) {
    if (ENV_HOST === '0.0.0.0' || ENV_HOST === '::') {
      return {
        mode: 'env_all',
        bindHosts: [ENV_HOST],
        exposedLanIps: allLanIps,
        disabledLanIps: [],
      };
    }
    if (ENV_HOST === '127.0.0.1' || ENV_HOST === 'localhost' || ENV_HOST === '::1') {
      return {
        mode: 'env_local',
        bindHosts: [ENV_HOST],
        exposedLanIps: [],
        disabledLanIps: allLanIps,
      };
    }
    return {
      mode: 'env_host',
      bindHosts: [ENV_HOST],
      exposedLanIps: [ENV_HOST],
      disabledLanIps: allLanIps.filter((ip) => ip !== ENV_HOST),
    };
  }

  const lanAccessEnabled = netConfig.lanAccessEnabled !== false;
  const disabledSet = new Set(Array.isArray(netConfig.disabledLanIps) ? netConfig.disabledLanIps : []);
  if (!lanAccessEnabled) {
    return {
      mode: 'local_only',
      bindHosts: ['127.0.0.1'],
      exposedLanIps: [],
      disabledLanIps: allLanIps,
    };
  }
  if (disabledSet.size === 0) {
    return {
      mode: 'all',
      bindHosts: ['0.0.0.0'],
      exposedLanIps: allLanIps,
      disabledLanIps: [],
    };
  }
  const enabledLanIps = allLanIps.filter((ip) => !disabledSet.has(ip));
  const disabledLanIps = allLanIps.filter((ip) => disabledSet.has(ip));
  if (enabledLanIps.length === 0) {
    return {
      mode: 'local_only',
      bindHosts: ['127.0.0.1'],
      exposedLanIps: [],
      disabledLanIps: allLanIps,
    };
  }
  return {
    mode: 'selected',
    bindHosts: ['127.0.0.1', ...enabledLanIps],
    exposedLanIps: enabledLanIps,
    disabledLanIps,
  };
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
  const startupNetSnapshot = store.getPublicConfig();
  const activePort = ENV_PORT ?? startupNetSnapshot.port;
  const interfaces = listInterfaces();
  const plan = resolveBindPlan(startupNetSnapshot, interfaces, ENV_HOST);
  const runtime = {
    activeBindPlan: plan, activeBoundLanIps: [], activeBindWarnings: [],
    interfaces, activePort, ENV_HOST, ENV_PORT, buildNetworkConfigPayload,
    url: localUrl(ENV_HOST, activePort),
  };

  function buildNetworkConfigPayload() {
    const { activeBindPlan, activeBoundLanIps, activeBindWarnings } = runtime;
    const pubCfg = store.getPublicConfig();
    const interfaces = listInterfaces();
    const ifaceIpSet = new Set(interfaces.map((i) => i.address));
    const savedPlan = resolveBindPlan(pubCfg, interfaces, ENV_HOST);
    const activeLanSet = new Set(activeBoundLanIps);
    const disabledSet = new Set(pubCfg.disabledLanIps || []);
    const portChanged = !ENV_PORT && pubCfg.port !== activePort;
    const lanChanged = !ENV_HOST && (
      pubCfg.lanAccessEnabled !== startupNetSnapshot.lanAccessEnabled
      || !sameSortedArray(pubCfg.disabledLanIps, startupNetSnapshot.disabledLanIps)
      || (activeBindPlan && (
        savedPlan.mode !== activeBindPlan.mode
        || !sameSortedArray(savedPlan.exposedLanIps, activeBoundLanIps)
      ))
    );
    const restartRequired = Boolean(portChanged || lanChanged);

    return {
      activePort,
      savedPort: pubCfg.port,
      portChanged,
      portViaEnv: Boolean(ENV_PORT),
      hostViaEnv: Boolean(ENV_HOST),
      envHost: ENV_HOST || '',
      activeLanMode: activeBindPlan?.mode || 'all',
      activeLanIps: [...activeBoundLanIps],
      activeBindWarnings: [...activeBindWarnings],
      lanAccessEnabled: pubCfg.lanAccessEnabled,
      disabledLanIps: [...pubCfg.disabledLanIps],
      staleDisabledIps: pubCfg.disabledLanIps.filter((ip) => !ifaceIpSet.has(ip)),
      savedLanMode: savedPlan.mode,
      savedExposedLanIps: savedPlan.exposedLanIps,
      lanChanged,
      restartRequired,
      interfaces: interfaces.map((item) => ({
        ...item,
        savedEnabled: pubCfg.lanAccessEnabled && !disabledSet.has(item.address),
        currentlyListening: activeLanSet.has(item.address),
      })),
    };
  }

  return runtime;
}

function localUrl(host, port) {
  const address = !host || host === '0.0.0.0' || host === '::' ? 'localhost' : host;
  return `http://${isIP(address) === 6 ? '[' + address + ']' : address}:${port}`;
}
