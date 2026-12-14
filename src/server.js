import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store, normalizeRateConfig, isLocalDeviceIndex } from './store.js';
import { TpLinkCloudClient } from './tplinkClient.js';
import { LocalSwitchManager } from './drivers/index.js';
import { PortScheduler, computeNextRun } from './scheduler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const LEGACY_LOCAL_STORE_PATH = path.resolve(__dirname, '../../tplink-local-port-scheduler/data/store.json');
const ENV_HOST = String(process.env.HOST || '').trim();
const ENV_PORT = process.env.PORT ? Number(process.env.PORT) : null;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const store = new Store();
const client = new TpLinkCloudClient(() => store.getConfig());
const localSwitchManager = new LocalSwitchManager((id) => store.getLocalSwitch(id));
const scheduler = new PortScheduler(store, client, localSwitchManager);
let activeServers = [];
let activeBindPlan = null;
let activeBoundLanIps = [];
let activeBindWarnings = [];
const startupNetSnapshot = (() => {
  const cfg = store.getPublicConfig();
  return {
    port: cfg.port,
    lanAccessEnabled: cfg.lanAccessEnabled,
    disabledLanIps: [...cfg.disabledLanIps],
  };
})();
const activePort = (Number.isInteger(ENV_PORT) && ENV_PORT >= 1 && ENV_PORT <= 65535)
  ? ENV_PORT
  : Number(store.getPublicConfig().port || 3780);

const VIRTUAL_NIC_RE = /vmware|virtual|vbox|vethernet|wsl|hyper-v|docker|loopback|tailscale|zerotier|wireguard|wintun|tap|tun|nordlynx|clash|mihomo|sing-box|radmin|hamachi|bluetooth|蓝牙/i;

function getLanInterfaces() {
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

function resolveBindPlan(netConfig, interfaces) {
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

function buildNetworkConfigPayload() {
  const pubCfg = store.getPublicConfig();
  const interfaces = getLanInterfaces();
  const ifaceIpSet = new Set(interfaces.map((i) => i.address));
  const savedPlan = resolveBindPlan(pubCfg, interfaces);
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

function inspectLegacyLocalStore() {
  try {
    if (store.isLegacyImportCompleted()) {
      return { available: false, count: 0, unimportedCount: 0 };
    }
    if (!fs.existsSync(LEGACY_LOCAL_STORE_PATH)) return { available: false, count: 0, unimportedCount: 0 };
    const parsed = JSON.parse(fs.readFileSync(LEGACY_LOCAL_STORE_PATH, 'utf8'));
    const switches = Array.isArray(parsed?.switches) ? parsed.switches : [];
    const existing = store.listLocalSwitches();
    let unimported = 0;
    for (const item of switches) {
      if (!item?.host) continue;
      const hostNorm = String(item.host).trim().replace(/\/+$/, '').toLowerCase();
      const macNorm = String(item.mac || '').trim().toUpperCase().replace(/-/g, ':');
      const dup = existing.some((s) => {
        const sHost = String(s.host || '').trim().replace(/\/+$/, '').toLowerCase();
        const sMac = String(s.mac || '').trim().toUpperCase().replace(/-/g, ':');
        return s.id === item.id || sHost === hostNorm || (macNorm && sMac && sMac === macNorm);
      });
      if (!dup) unimported++;
    }
    return { available: switches.length > 0, count: switches.length, unimportedCount: unimported };
  } catch {
    return { available: false, count: 0, unimportedCount: 0 };
  }
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

// ---------- Website Access Password Session Helpers ----------
const WEB_AUTH_COOKIE = 'tplink_web_auth';
const WEB_AUTH_TTL_SEC = 30 * 24 * 3600; // 30 days
const loginAttemptMap = new Map(); // ip -> { fails, lockedUntil }

function getClientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || req.socket?.remoteAddress || 'unknown';
}

function parseCookies(req) {
  const map = new Map();
  const header = String(req.headers.cookie || '');
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      map.set(name, decodeURIComponent(val));
    } catch {
      map.set(name, val);
    }
  }
  return map;
}

function createWebSessionToken(secret) {
  const exp = Date.now() + WEB_AUTH_TTL_SEC * 1000;
  const nonce = crypto.randomBytes(12).toString('hex');
  const payload = `${exp}.${nonce}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifyWebSessionToken(token, secret) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [expStr, nonce, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Date.now()) return false;
  if (!/^[a-f0-9]+$/i.test(nonce) || !/^[a-f0-9]{64}$/i.test(sig)) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${expStr}.${nonce}`).digest('hex');
  const a = Buffer.from(sig, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isRequestHttps(req) {
  return req.socket?.encrypted === true || String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
}

function buildWebAuthCookie(token, req, maxAge = WEB_AUTH_TTL_SEC) {
  const parts = [
    `${WEB_AUTH_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (isRequestHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

function isWebAuthenticated(req) {
  const wa = store.getWebAuthState();
  if (!wa.enabled) return true;
  const cookies = parseCookies(req);
  const token = cookies.get(WEB_AUTH_COOKIE);
  return verifyWebSessionToken(token, store.getWebAuthSecret());
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 1024 * 1024) {
      throw new Error('请求体过大');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('请求体 JSON 格式错误');
  }
}

function serveStatic(req, res, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const fullPath = path.resolve(PUBLIC_DIR, `.${safePath}`);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=60',
  });
  fs.createReadStream(fullPath).pipe(res);
}

async function handleApi(req, res, urlObj) {
  const { pathname, searchParams } = urlObj;
  const method = req.method.toUpperCase();

  // ---------- Public Website Access Auth Routes ----------
  if (method === 'GET' && pathname === '/api/web-auth/status') {
    const wa = store.getWebAuthState();
    const authenticated = isWebAuthenticated(req);
    return sendJson(res, 200, {
      ...wa,
      authenticated,
      locked: wa.enabled && !authenticated,
    });
  }

  if (method === 'POST' && pathname === '/api/web-auth/setup') {
    const wa = store.getWebAuthState();
    if (wa.enabled) {
      return sendJson(res, 403, { error: '网站访问密码已启用，请在登录后前往系统设置修改' });
    }
    const body = await readJsonBody(req);
    if (body.skip === true) {
      const updated = store.dismissWebAuthSetup();
      return sendJson(res, 200, { ok: true, webAuth: { ...updated, authenticated: true, locked: false } });
    }
    const password = String(body.password ?? '');
    const updated = store.setWebPassword(password);
    const token = createWebSessionToken(store.getWebAuthSecret());
    return sendJson(
      res,
      200,
      { ok: true, webAuth: { ...updated, authenticated: true, locked: false } },
      { 'Set-Cookie': buildWebAuthCookie(token, req) }
    );
  }

  if (method === 'POST' && pathname === '/api/web-auth/login') {
    const wa = store.getWebAuthState();
    if (!wa.enabled) {
      return sendJson(res, 200, { ok: true, webAuth: { ...wa, authenticated: true, locked: false } });
    }
    const ip = getClientIp(req);
    const rec = loginAttemptMap.get(ip) || { fails: 0, lockedUntil: 0 };
    if (rec.lockedUntil > Date.now()) {
      const waitSec = Math.ceil((rec.lockedUntil - Date.now()) / 1000);
      return sendJson(res, 429, { error: `密码错误次数过多，请 ${waitSec} 秒后再试` });
    }

    const body = await readJsonBody(req);
    const ok = store.verifyWebPassword(body.password);
    if (!ok) {
      rec.fails += 1;
      if (rec.fails >= 5) {
        rec.lockedUntil = Date.now() + 30 * 1000;
        rec.fails = 0;
      }
      loginAttemptMap.set(ip, rec);
      return sendJson(res, 401, { error: '访问密码错误，请重试' });
    }

    loginAttemptMap.delete(ip);
    const token = createWebSessionToken(store.getWebAuthSecret());
    return sendJson(
      res,
      200,
      { ok: true, webAuth: { ...wa, authenticated: true, locked: false } },
      { 'Set-Cookie': buildWebAuthCookie(token, req) }
    );
  }

  if (method === 'POST' && pathname === '/api/web-auth/logout') {
    return sendJson(
      res,
      200,
      { ok: true },
      { 'Set-Cookie': buildWebAuthCookie('', req, 0) }
    );
  }

  // ---------- Enforce Website Access Password Gate on ALL other /api/* routes ----------
  if (!isWebAuthenticated(req)) {
    return sendJson(res, 401, {
      error: '请先输入网站访问密码',
      requireWebAuth: true,
    });
  }

  // ---------- Authenticated Website Password Management Routes ----------
  if (method === 'PUT' && pathname === '/api/web-auth/password') {
    const wa = store.getWebAuthState();
    if (wa.viaEnv) {
      return sendJson(res, 400, { error: '当前网站密码由环境变量 WEB_PASSWORD 控制，请修改环境变量后重启服务' });
    }
    const body = await readJsonBody(req);
    if (wa.enabled && !store.verifyWebPassword(body.currentPassword)) {
      return sendJson(res, 400, { error: '当前访问密码不正确' });
    }
    const updated = store.setWebPassword(body.newPassword);
    const token = createWebSessionToken(store.getWebAuthSecret());
    return sendJson(
      res,
      200,
      {
        ok: true,
        message: '网站访问密码已保存（其他已登录设备需重新验证）',
        webAuth: { ...updated, authenticated: true, locked: false },
      },
      { 'Set-Cookie': buildWebAuthCookie(token, req) }
    );
  }

  if (method === 'POST' && pathname === '/api/web-auth/disable') {
    const wa = store.getWebAuthState();
    if (wa.viaEnv) {
      return sendJson(res, 400, { error: '当前网站密码由环境变量 WEB_PASSWORD 控制，无法在网页中关闭' });
    }
    const body = await readJsonBody(req);
    if (wa.enabled && !store.verifyWebPassword(body.currentPassword)) {
      return sendJson(res, 400, { error: '当前访问密码不正确' });
    }
    const updated = store.disableWebPassword();
    return sendJson(
      res,
      200,
      {
        ok: true,
        message: '已关闭网站访问密码保护',
        webAuth: { ...updated, authenticated: true, locked: false },
      },
      { 'Set-Cookie': buildWebAuthCookie('', req, 0) }
    );
  }

  if (method === 'POST' && pathname === '/api/web-auth/revoke-all') {
    const wa = store.getWebAuthState();
    if (!wa.enabled) {
      return sendJson(res, 400, { error: '尚未开启网站访问密码' });
    }
    store.rotateWebSessionSecret();
    const token = createWebSessionToken(store.getWebAuthSecret());
    return sendJson(
      res,
      200,
      { ok: true, message: '已使所有其他浏览器的登录状态失效' },
      { 'Set-Cookie': buildWebAuthCookie(token, req) }
    );
  }

  // GET /api/status
  if (method === 'GET' && pathname === '/api/status') {
    const now = new Date();
    const policies = store.listPolicies().map((p) => ({
      ...p,
      nextRunAt: computeNextRun(p, now),
    }));
    const enabledPolicies = policies.filter((p) => p.enabled);
    const upcoming = enabledPolicies
      .filter((p) => p.nextRunAt)
      .sort((a, b) => a.nextRunAt.localeCompare(b.nextRunAt))[0] || null;

    const pubCfg = store.getPublicConfig();
    const cloudCount = store.getDevicesCache().devices.length;
    const localCount = store.listLocalSwitches().length;
    const legacyLocalImport = inspectLegacyLocalStore();
    const netCfg = buildNetworkConfigPayload();
    return sendJson(res, 200, {
      serverTime: now.toISOString(),
      serverLocalTime: now.toLocaleString('zh-CN', { hour12: false }),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      serverPort: activePort,
      savedPort: netCfg.savedPort,
      restartRequired: netCfg.restartRequired,
      portViaEnv: Boolean(ENV_PORT),
      schedulerRunning: scheduler.running,
      configured: pubCfg.configured,
      hasAnyMode: pubCfg.configured || localCount > 0,
      legacyLocalImport,
      session: {
        loggedIn: client.loggedIn,
        lastLoginAt: client.lastLoginAt,
        username: pubCfg.username,
      },
      stats: {
        totalPolicies: policies.length,
        enabledPolicies: enabledPolicies.length,
        cachedDevices: cloudCount + localCount,
        cloudDevices: cloudCount,
        localSwitches: localCount,
        totalLogs: store.data.logs.length,
      },
      nextPolicy: upcoming
        ? {
            id: upcoming.id,
            name: upcoming.name,
            deviceName: upcoming.deviceName,
            ports: upcoming.ports,
            triggerTime: upcoming.triggerTime,
            nextRunAt: upcoming.nextRunAt,
          }
        : null,
    });
  }

  // GET /api/config
  if (method === 'GET' && pathname === '/api/config') {
    return sendJson(res, 200, {
      config: {
        ...store.getPublicConfig(),
        activePort,
        portViaEnv: Boolean(ENV_PORT),
        hostViaEnv: Boolean(ENV_HOST),
      },
      network: buildNetworkConfigPayload(),
    });
  }

  // GET /api/network-config — inspect active & saved port + LAN bind interfaces
  if (method === 'GET' && pathname === '/api/network-config') {
    return sendJson(res, 200, {
      network: buildNetworkConfigPayload(),
    });
  }

  // PUT /api/network-config — persist custom port & LAN access settings (takes effect after restart)
  if (method === 'PUT' && pathname === '/api/network-config') {
    const body = await readJsonBody(req);
    const patch = {};
    if (body.port !== undefined) {
      const nextPort = Number(body.port);
      if (!Number.isInteger(nextPort) || nextPort < 1 || nextPort > 65535) {
        return sendJson(res, 400, { error: '端口号必须为 1 - 65535 之间的整数' });
      }
      patch.port = nextPort;
    }
    if (body.lanAccessEnabled !== undefined) {
      patch.lanAccessEnabled = Boolean(body.lanAccessEnabled);
    }
    if (body.disabledLanIps !== undefined) {
      if (!Array.isArray(body.disabledLanIps)) {
        return sendJson(res, 400, { error: '关闭的局域网 IP 列表格式无效' });
      }
      patch.disabledLanIps = body.disabledLanIps;
    }
    store.updateConfig(patch);
    const network = buildNetworkConfigPayload();
    console.log(
      `[Server] 网络设置已保存（重启后生效）: port=${network.savedPort}, lanAccessEnabled=${network.lanAccessEnabled}, disabledLanIps=[${network.disabledLanIps.join(', ')}]`
    );
    return sendJson(res, 200, {
      ok: true,
      network,
      message: network.restartRequired
        ? '网络设置已保存，请重启服务后生效'
        : '网络设置已保存（与当前运行状态一致）',
    });
  }

  // PUT /api/server-port — backward-compatible endpoint to save custom port (takes effect after restart)
  if (method === 'PUT' && pathname === '/api/server-port') {
    const body = await readJsonBody(req);
    const nextPort = Number(body.port);
    if (!Number.isInteger(nextPort) || nextPort < 1 || nextPort > 65535) {
      return sendJson(res, 400, { error: '端口号必须为 1 - 65535 之间的整数' });
    }
    store.updateConfig({ port: nextPort });
    const network = buildNetworkConfigPayload();
    return sendJson(res, 200, {
      ok: true,
      port: nextPort,
      activePort,
      restartRequired: network.restartRequired,
      network,
      message: nextPort === activePort
        ? `当前已运行在端口 ${activePort}`
        : `服务端口已保存为 ${nextPort}，请重启服务后生效`,
    });
  }

  // PUT /api/config
  if (method === 'PUT' && pathname === '/api/config') {
    const body = await readJsonBody(req);
    const updated = store.updateConfig(body);
    client.clearSession();
    return sendJson(res, 200, { config: updated, message: '配置已保存（下次请求将使用新凭据重新登录）' });
  }

  // POST /api/auth/login — verify credentials against TP-LINK Cloud, persist & sync devices
  if (method === 'POST' && pathname === '/api/auth/login') {
    const body = await readJsonBody(req);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const accountType = body.accountType !== undefined ? body.accountType : '';
    if (!username || !password) {
      return sendJson(res, 400, { error: '请输入 TP-LINK 商用云账号和密码' });
    }

    const loginResult = await client.login({ username, password, accountType });
    const user = await client.getCurrentUser();
    store.updateConfig({ username, password, accountType });

    let devices = [];
    let syncWarning = null;
    try {
      devices = await client.listDevices();
      store.setDevicesCache(devices);
    } catch (err) {
      syncWarning = err.message;
    }

    return sendJson(res, 200, {
      ok: true,
      loginResult,
      user: {
        username: user?.username || username,
        phone: user?.phone || '',
        loginConstraintVo: user?.loginConstraintVo || null,
      },
      devices,
      syncWarning,
    });
  }

  // POST /api/auth/logout — clear session and saved account so user can switch account
  if (method === 'POST' && pathname === '/api/auth/logout') {
    client.clearSession();
    store.clearAccount();
    return sendJson(res, 200, { ok: true, message: '已退出当前账号' });
  }

  // POST /api/auth/test
  if (method === 'POST' && pathname === '/api/auth/test') {
    const body = await readJsonBody(req);
    const current = store.getConfig();
    const testCreds = {
      username: body.username ? String(body.username).trim() : current.username,
      password: body.password ? String(body.password) : current.password,
      accountType: body.accountType !== undefined ? body.accountType : current.accountType,
    };
    const loginResult = await client.login(testCreds);
    const user = await client.getCurrentUser();
    return sendJson(res, 200, {
      ok: true,
      loginResult,
      user: {
        username: user?.username || testCreds.username,
        phone: user?.phone || '',
        loginConstraintVo: user?.loginConstraintVo || null,
      },
    });
  }

  // GET /api/devices (unified: cloud + local switches)
  if (method === 'GET' && pathname === '/api/devices') {
    const refresh = searchParams.get('refresh') === '1' || searchParams.get('refresh') === 'true';
    const pubCfg = store.getPublicConfig();
    let cache = store.getDevicesCache();
    let fromCache = true;
    let cloudSyncError = null;

    if (refresh || (cache.devices.length === 0 && pubCfg.configured)) {
      if (pubCfg.configured) {
        try {
          const cloudList = await client.listDevices();
          cache = store.setDevicesCache(cloudList);
          fromCache = false;
        } catch (err) {
          if (refresh) throw err;
          cloudSyncError = err.message;
        }
      } else if (refresh) {
        return sendJson(res, 400, { error: '尚未登录 TP-LINK 商用云账号，请先在左下角或“系统设置”中登录商云' });
      }
    }

    const cloudDevices = (cache.devices || []).map((d) => ({ ...d, source: 'cloud' }));
    const localSwitches = store.listPublicLocalSwitches();
    return sendJson(res, 200, {
      devices: [...cloudDevices, ...localSwitches],
      cloudDevices,
      localSwitches,
      updatedAt: cache.updatedAt,
      fromCache,
      cloudConfigured: pubCfg.configured,
      cloudSyncError,
      legacyLocalImport: inspectLegacyLocalStore(),
    });
  }

  // ---------- Local Direct Switches CRUD ----------
  if (method === 'GET' && pathname === '/api/local-switches') {
    return sendJson(res, 200, {
      switches: store.listPublicLocalSwitches(),
      legacyLocalImport: inspectLegacyLocalStore(),
    });
  }

  if (method === 'POST' && pathname === '/api/local-switches/test') {
    const body = await readJsonBody(req);
    let password = body.password;
    if (!password && body.id) {
      password = store.getLocalSwitch(body.id)?.password || '';
    }
    const info = await localSwitchManager.testAndInspect({
      host: body.host,
      username: body.username || 'admin',
      password,
      protocol: body.protocol || 'auto',
    });
    return sendJson(res, 200, { ok: true, info });
  }

  if (method === 'POST' && pathname === '/api/local-switches/import-legacy') {
    const body = await readJsonBody(req);
    let rawSwitches = Array.isArray(body.switches) ? body.switches : null;
    if (!rawSwitches) {
      if (!fs.existsSync(LEGACY_LOCAL_STORE_PATH)) {
        return sendJson(res, 404, { error: '未在同级目录找到 tplink-local-port-scheduler/data/store.json' });
      }
      const parsed = JSON.parse(fs.readFileSync(LEGACY_LOCAL_STORE_PATH, 'utf8'));
      rawSwitches = Array.isArray(parsed?.switches) ? parsed.switches : [];
    }
    const result = store.importLocalSwitches(rawSwitches);
    return sendJson(res, 200, {
      ok: true,
      ...result,
      legacyLocalImport: inspectLegacyLocalStore(),
    });
  }

  if (method === 'POST' && pathname === '/api/local-switches') {
    const body = await readJsonBody(req);
    let probed = null;
    if (!body.skipVerify) {
      probed = await localSwitchManager.testAndInspect({
        host: body.host,
        username: body.username || 'admin',
        password: body.password,
        protocol: body.protocol || 'auto',
      });
    }
    const sw = store.addLocalSwitch(body, probed);
    return sendJson(res, 201, { switch: sw, info: probed });
  }

  const localSwMatch = pathname.match(/^\/api\/local-switches\/([^/]+)$/);
  if (localSwMatch) {
    const id = decodeURIComponent(localSwMatch[1]);
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      const existing = store.getLocalSwitch(id);
      if (!existing) return sendJson(res, 404, { error: '本地交换机不存在' });
      let probed = null;
      if (body.verify !== false) {
        probed = await localSwitchManager.testAndInspect({
          host: body.host ?? existing.host,
          username: body.username ?? existing.username,
          password: body.password ? body.password : existing.password,
          protocol: body.protocol ?? existing.protocol,
        });
      }
      localSwitchManager.invalidate(id);
      const updated = store.updateLocalSwitch(id, body, probed);
      return sendJson(res, 200, { switch: updated, info: probed });
    }
    if (method === 'DELETE') {
      localSwitchManager.invalidate(id);
      const ok = store.deleteLocalSwitch(id);
      if (!ok) return sendJson(res, 404, { error: '本地交换机不存在' });
      return sendJson(res, 200, { ok: true });
    }
  }

  // PUT /api/devices/:deviceIndex/name — rename cloud or local device
  const devNameMatch = pathname.match(/^\/api\/devices\/([^/]+)\/name$/);
  if (method === 'PUT' && devNameMatch) {
    const deviceIndex = decodeURIComponent(devNameMatch[1]);
    const body = await readJsonBody(req);
    const deviceName = String(body.deviceName ?? body.name ?? '').trim();
    if (!deviceName) return sendJson(res, 400, { error: '设备名称不能为空' });
    const meta = scheduler.resolveDeviceMeta(deviceIndex, body.projectId || '');
    if (meta.source === 'local') {
      const updated = store.updateLocalSwitch(meta.localId, { name: deviceName });
      return sendJson(res, 200, { ok: true, deviceIndex, deviceName: updated.deviceName });
    }
    await client.modifyDeviceName(meta.projectId, meta.deviceIndex, deviceName);
    store.updateCloudDeviceName(meta.deviceIndex, deviceName);
    return sendJson(res, 200, { ok: true, deviceIndex, deviceName });
  }

  // PUT /api/devices/:deviceIndex/ports/:portId/comment — update port remark (cloud API or local store)
  const portCommentMatch = pathname.match(/^\/api\/devices\/([^/]+)\/ports\/([^/]+)\/comment$/);
  if (method === 'PUT' && portCommentMatch) {
    const deviceIndex = decodeURIComponent(portCommentMatch[1]);
    const portId = decodeURIComponent(portCommentMatch[2]);
    const body = await readJsonBody(req);
    const comment = String(body.comment ?? '').trim();
    if (comment.length > 32) return sendJson(res, 400, { error: '端口备注不能超过 32 个字符' });
    const meta = scheduler.resolveDeviceMeta(deviceIndex, body.projectId || '');
    if (meta.source === 'local') {
      const saved = store.setPortComment(meta.deviceIndex, portId, comment);
      return sendJson(res, 200, { ok: true, deviceIndex, portId, comment: saved });
    }
    await client.setPortComment(
      meta.projectId,
      meta.deviceIndex,
      [portId],
      comment,
      body.connectedDeviceType ?? ''
    );
    return sendJson(res, 200, { ok: true, deviceIndex, portId, comment });
  }

  // GET /api/devices/:deviceIndex/ports/:portId/speed-history
  const speedHistMatch = pathname.match(/^\/api\/devices\/([^/]+)\/ports\/([^/]+)\/speed-history$/);
  if (method === 'GET' && speedHistMatch) {
    const deviceIndex = decodeURIComponent(speedHistMatch[1]);
    const portId = decodeURIComponent(speedHistMatch[2]);
    if (isLocalDeviceIndex(deviceIndex)) {
      return sendJson(res, 400, { error: '本地直连交换机硬件不存储云端历史曲线，仅商云设备支持历史速率曲线' });
    }
    let projectId = searchParams.get('projectId') || '';
    if (!projectId) {
      const cached = store.getDevicesCache().devices.find((d) => d.deviceIndex === deviceIndex);
      projectId = cached?.projectId || '';
    }
    if (!projectId) {
      return sendJson(res, 400, { error: '缺少 projectId 参数，请先同步设备列表' });
    }
    const mode = searchParams.get('mode') || 'day';
    const history = await client.getPortSpeedSequence(projectId, deviceIndex, portId, mode);
    return sendJson(res, 200, {
      deviceIndex,
      projectId,
      ...history,
    });
  }

  // GET /api/devices/:deviceIndex/ports (unified: cloud + local)
  const portsMatch = pathname.match(/^\/api\/devices\/([^/]+)\/ports$/);
  if (method === 'GET' && portsMatch) {
    const deviceIndex = decodeURIComponent(portsMatch[1]);
    const projectId = searchParams.get('projectId') || '';
    const includeLiveStats = searchParams.get('live') !== '0';
    const { meta, ports } = await scheduler.getDevicePorts(deviceIndex, {
      projectId,
      includeLiveStats,
      includeComments: true,
    });
    return sendJson(res, 200, {
      deviceIndex,
      source: meta.source,
      projectId: meta.projectId,
      ports,
      fetchedAt: new Date().toISOString(),
    });
  }

  // POST /api/devices/:deviceIndex/ports/apply (unified: cloud + local)
  const applyMatch = pathname.match(/^\/api\/devices\/([^/]+)\/ports\/apply$/);
  if (method === 'POST' && applyMatch) {
    const deviceIndex = decodeURIComponent(applyMatch[1]);
    const body = await readJsonBody(req);
    const meta = scheduler.resolveDeviceMeta(deviceIndex, body.projectId || '');
    const deviceName = String(body.deviceName || meta.deviceName || deviceIndex).trim();

    const ports = [...new Set((body.ports || []).map((p) => String(p).trim()).filter((p) => /^\d+$/.test(p)))];
    if (ports.length === 0) {
      return sendJson(res, 400, { error: '请至少选择一个目标端口' });
    }

    const ingress = normalizeRateConfig(body.ingress, 'keep');
    const egress = normalizeRateConfig(body.egress, 'keep');
    if (ingress.mode === 'keep' && egress.mode === 'keep') {
      return sendJson(res, 400, { error: '入口限速和出口限速不能同时为“保持不变”' });
    }

    const outcome = await scheduler.executeManualApply({
      projectId: meta.projectId,
      deviceIndex,
      deviceName,
      ports,
      ingress,
      egress,
    });
    return sendJson(res, 200, outcome);
  }

  // ---------- Unified 802.1Q VLAN & PVID Routes (Cloud + Local) ----------
  const vlanBaseMatch = pathname.match(/^\/api\/devices\/([^/]+)\/vlan$/);
  if (vlanBaseMatch) {
    const deviceIndex = decodeURIComponent(vlanBaseMatch[1]);
    if (method === 'GET') {
      const projectId = searchParams.get('projectId') || '';
      const { meta, vlan } = await scheduler.getDeviceVlan(deviceIndex, { projectId });
      return sendJson(res, 200, {
        deviceIndex,
        source: meta.source,
        vlan,
        fetchedAt: new Date().toISOString(),
      });
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      const vid = Number(body.vid);
      const outcome = await scheduler.executeVlanMutation({
        deviceIndex,
        projectId: body.projectId || '',
        actionTitle: `保存 VLAN ${vid}`,
        detailSummary: `VLAN ${vid}${body.name ? ` (${body.name})` : ''} · Untagged: ${(body.untaggedPorts || []).join(',') || '无'} · Tagged: ${(body.taggedPorts || []).join(',') || '无'}`,
        mutateFn: ({ meta, driver, cloudClient }) => {
          const payload = {
            vid,
            name: body.name ?? '',
            untaggedPorts: body.untaggedPorts || [],
            taggedPorts: body.taggedPorts || [],
            setPvidForUntagged: Boolean(body.setPvidForUntagged),
            removeFromVlan1: body.removeFromVlan1 !== false,
          };
          return meta.source === 'local'
            ? driver.upsertVlan(payload)
            : cloudClient.upsertVlan(meta.projectId, meta.deviceIndex, payload);
        },
      });
      return sendJson(res, 200, outcome);
    }
    if (method === 'DELETE') {
      const body = await readJsonBody(req);
      const vids = Array.isArray(body.vids) ? body.vids : [];
      const outcome = await scheduler.executeVlanMutation({
        deviceIndex,
        projectId: body.projectId || '',
        actionTitle: `删除 VLAN (${vids.join(', ')})`,
        detailSummary: `已删除 VLAN: ${vids.join(', ')}`,
        mutateFn: ({ meta, driver, cloudClient }) =>
          meta.source === 'local'
            ? driver.deleteVlans(vids)
            : cloudClient.deleteVlans(meta.projectId, meta.deviceIndex, vids),
      });
      return sendJson(res, 200, outcome);
    }
  }

  const vlanModeMatch = pathname.match(/^\/api\/devices\/([^/]+)\/vlan\/mode$/);
  if (method === 'PUT' && vlanModeMatch) {
    const deviceIndex = decodeURIComponent(vlanModeMatch[1]);
    const body = await readJsonBody(req);
    const enabled = Boolean(body.enabled);
    const outcome = await scheduler.executeVlanMutation({
      deviceIndex,
      projectId: body.projectId || '',
      actionTitle: enabled ? '启用 802.1Q VLAN' : '关闭 802.1Q VLAN',
      detailSummary: enabled ? '切换为 802.1Q VLAN 模式' : '关闭 802.1Q VLAN 模式',
      mutateFn: ({ meta, driver, cloudClient }) =>
        meta.source === 'local'
          ? driver.setVlanEnabled(enabled)
          : cloudClient.setVlanEnabled(meta.projectId, meta.deviceIndex, enabled),
    });
    return sendJson(res, 200, outcome);
  }

  const vlanPvidMatch = pathname.match(/^\/api\/devices\/([^/]+)\/vlan\/pvid$/);
  if (method === 'PUT' && vlanPvidMatch) {
    const deviceIndex = decodeURIComponent(vlanPvidMatch[1]);
    const body = await readJsonBody(req);
    const pvidMap = {};
    if (body.pvids && typeof body.pvids === 'object') {
      Object.assign(pvidMap, body.pvids);
    } else if (Array.isArray(body.ports) && body.pvid) {
      for (const p of body.ports) pvidMap[String(p)] = Number(body.pvid);
    }
    const portKeys = Object.keys(pvidMap);
    const summaryText = portKeys.length > 0
      ? `端口 ${portKeys.join(', ')} → PVID ${[...new Set(Object.values(pvidMap))].join('/')}`
      : '';
    const outcome = await scheduler.executeVlanMutation({
      deviceIndex,
      projectId: body.projectId || '',
      actionTitle: '设置端口 PVID',
      detailSummary: summaryText,
      mutateFn: ({ meta, driver, cloudClient }) =>
        meta.source === 'local'
          ? driver.setPortPvids(pvidMap)
          : cloudClient.setPortPvids(meta.projectId, meta.deviceIndex, pvidMap),
    });
    return sendJson(res, 200, outcome);
  }

  // GET /api/policies
  if (method === 'GET' && pathname === '/api/policies') {
    const now = new Date();
    const policies = store.listPolicies().map((p) => ({
      ...p,
      nextRunAt: computeNextRun(p, now),
    }));
    return sendJson(res, 200, { policies });
  }

  // POST /api/policies
  if (method === 'POST' && pathname === '/api/policies') {
    const body = await readJsonBody(req);
    const policy = store.createPolicy(body);
    return sendJson(res, 201, {
      policy: { ...policy, nextRunAt: computeNextRun(policy) },
    });
  }

  // Policy item routes
  const policyIdMatch = pathname.match(/^\/api\/policies\/([^/]+)$/);
  if (policyIdMatch) {
    const id = decodeURIComponent(policyIdMatch[1]);
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      const updated = store.updatePolicy(id, body);
      if (!updated) return sendJson(res, 404, { error: '策略不存在' });
      return sendJson(res, 200, {
        policy: { ...updated, nextRunAt: computeNextRun(updated) },
      });
    }
    if (method === 'DELETE') {
      const deleted = store.deletePolicy(id);
      if (!deleted) return sendJson(res, 404, { error: '策略不存在' });
      return sendJson(res, 200, { ok: true });
    }
  }

  // PATCH /api/policies/:id/toggle
  const toggleMatch = pathname.match(/^\/api\/policies\/([^/]+)\/toggle$/);
  if (method === 'PATCH' && toggleMatch) {
    const id = decodeURIComponent(toggleMatch[1]);
    const body = await readJsonBody(req);
    const existing = store.getPolicy(id);
    if (!existing) return sendJson(res, 404, { error: '策略不存在' });
    const nextEnabled = body.enabled !== undefined ? Boolean(body.enabled) : !existing.enabled;
    const updated = store.togglePolicy(id, nextEnabled);
    return sendJson(res, 200, {
      policy: { ...updated, nextRunAt: computeNextRun(updated) },
    });
  }

  // POST /api/policies/:id/clone
  const cloneMatch = pathname.match(/^\/api\/policies\/([^/]+)\/clone$/);
  if (method === 'POST' && cloneMatch) {
    const id = decodeURIComponent(cloneMatch[1]);
    const cloned = store.clonePolicy(id);
    if (!cloned) return sendJson(res, 404, { error: '策略不存在' });
    return sendJson(res, 201, {
      policy: { ...cloned, nextRunAt: computeNextRun(cloned) },
    });
  }

  // POST /api/policies/:id/run
  const runMatch = pathname.match(/^\/api\/policies\/([^/]+)\/run$/);
  if (method === 'POST' && runMatch) {
    const id = decodeURIComponent(runMatch[1]);
    const existing = store.getPolicy(id);
    if (!existing) return sendJson(res, 404, { error: '策略不存在' });
    const outcome = await scheduler.enqueuePolicyExecution(id, 'manual_policy');
    return sendJson(res, outcome.ok ? 200 : 500, outcome);
  }

  // GET /api/logs
  if (method === 'GET' && pathname === '/api/logs') {
    const logs = store.listLogs({
      limit: searchParams.get('limit') || 100,
      status: searchParams.get('status') || '',
      deviceIndex: searchParams.get('deviceIndex') || '',
    });
    return sendJson(res, 200, { logs });
  }

  // DELETE /api/logs
  if (method === 'DELETE' && pathname === '/api/logs') {
    store.clearLogs();
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { error: `未知接口: ${method} ${pathname}` });
}

function handleHttpRequest(req, res) {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (urlObj.pathname.startsWith('/api/')) {
    handleApi(req, res, urlObj).catch((err) => {
      console.error(`[API Error] ${req.method} ${urlObj.pathname}:`, err.message);
      if (!res.headersSent) {
        sendJson(res, 400, {
          error: err.message || '请求处理失败',
          log: err.log || undefined,
        });
      }
    });
    return;
  }
  serveStatic(req, res, urlObj.pathname);
}

function startListeningOnHost(port, host, extraOpts = {}) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handleHttpRequest);
    const onErr = (err) => {
      srv.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      srv.removeListener('error', onErr);
      resolve(srv);
    };
    srv.once('error', onErr);
    srv.once('listening', onListening);
    srv.listen({ port, host, ...extraOpts });
  });
}

async function startServers(port, plan) {
  const servers = [];
  const boundLanIps = [];
  const warnings = [];

  if (plan.mode === 'all' || plan.mode === 'env_all' || plan.mode === 'env_host' || plan.mode === 'env_local') {
    const primaryHost = plan.bindHosts[0];
    const srv = await startListeningOnHost(port, primaryHost);
    servers.push(srv);
    boundLanIps.push(...plan.exposedLanIps);
    return { servers, boundLanIps, warnings };
  }

  // local_only or selected LAN IPs: always bind 127.0.0.1 first
  const loopbackSrv = await startListeningOnHost(port, '127.0.0.1');
  servers.push(loopbackSrv);

  // Best-effort IPv6 loopback so http://localhost:<port> resolves with zero fallback latency on Windows
  try {
    const loopback6Srv = await startListeningOnHost(port, '::1', { ipv6Only: true });
    servers.push(loopback6Srv);
  } catch {
    // Ignore if IPv6 is disabled or unavailable
  }

  // Bind each explicitly enabled LAN IPv4 address
  for (const ip of plan.exposedLanIps) {
    try {
      const lanSrv = await startListeningOnHost(port, ip);
      servers.push(lanSrv);
      boundLanIps.push(ip);
    } catch (err) {
      warnings.push(`局域网地址 ${ip}:${port} 绑定失败（${err.code || err.message}），已跳过`);
    }
  }

  return { servers, boundLanIps, warnings };
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd.exe', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    } else {
      const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    }
  } catch {
    // Non-fatal
  }
}

const bootInterfaces = getLanInterfaces();
const bootIfaceNameMap = new Map(bootInterfaces.map((i) => [i.address, i.name]));
activeBindPlan = resolveBindPlan(store.getPublicConfig(), bootInterfaces);

startServers(activePort, activeBindPlan)
  .then(({ servers, boundLanIps, warnings }) => {
    activeServers = servers;
    activeBoundLanIps = boundLanIps;
    activeBindWarnings = warnings;
    scheduler.start();
    const localUrl = `http://localhost:${activePort}`;
    console.log('======================================================');
    console.log('  TP-LINK 交换机统一控制台（商云 + 本地直连）已启动');
    console.log(`  本机访问: ${localUrl}`);
    if (boundLanIps.length > 0) {
      for (const ip of boundLanIps) {
        const nicName = bootIfaceNameMap.get(ip);
        console.log(`  局域网访问: http://${ip}:${activePort}${nicName ? `  [${nicName}]` : ''}`);
      }
    } else {
      console.log('  局域网访问: 已关闭（仅限本机访问）');
    }
    if (activeBindPlan.disabledLanIps.length > 0 && boundLanIps.length > 0) {
      console.log(`  已关闭局域网地址: ${activeBindPlan.disabledLanIps.length} 个（可在网页「系统设置」中调整）`);
    }
    for (const w of warnings) {
      console.warn(`  [警告] ${w}`);
    }
    console.log('  提示: 请保持此窗口开启以维持定时限速任务运行');
    console.log('======================================================');
    if (process.env.AUTO_OPEN === '1') {
      openBrowser(localUrl);
    }
  })
  .catch((err) => {
    if (err && err.code === 'EADDRINUSE') {
      const url = `http://localhost:${activePort}`;
      console.log('======================================================');
      console.log(`  端口 ${activePort} 已被占用（服务可能已经在运行中）`);
      console.log(`  请直接访问: ${url}`);
      console.log('======================================================');
      if (process.env.AUTO_OPEN === '1') {
        openBrowser(url);
      }
      process.exit(0);
    }
    if (err && err.code === 'EACCES') {
      console.error('======================================================');
      console.error(`  无法监听端口 ${activePort}（权限不足或被 Windows/Hyper-V 保留）`);
      console.error('  解决方法: 可设置环境变量 PORT=3780 临时启动，或在 data\\store.json 中修改 config.port');
      console.error('======================================================');
      process.exit(1);
    }
    console.error('[Server Error]', err);
    process.exit(1);
  });

function shutdown() {
  scheduler.stop();
  if (activeServers.length === 0) {
    process.exit(0);
    return;
  }
  let remaining = activeServers.length;
  const done = () => {
    remaining -= 1;
    if (remaining <= 0) process.exit(0);
  };
  for (const srv of activeServers) {
    try {
      srv.close(done);
    } catch {
      done();
    }
  }
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
