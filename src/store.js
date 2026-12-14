import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');
const MAX_LOGS = 500;

function hashWebPassword(password, salt) {
  return crypto.scryptSync(String(password), String(salt), 64).toString('hex');
}

function isValidIpv4(ip) {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) >= 0 && Number(p) <= 255);
}

function normalizeIpList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const ip = String(item || '').trim();
    if (!isValidIpv4(ip) || seen.has(ip)) continue;
    seen.add(ip);
    out.push(ip);
  }
  return out;
}

function createDefaultStore() {
  return {
    config: {
      username: process.env.TPLINK_USERNAME || '',
      password: process.env.TPLINK_PASSWORD || '',
      accountType: '',
      retryCount: 2,
      retryDelaySec: 10,
      port: 3780,
      lanAccessEnabled: true,
      disabledLanIps: [],
    },
    webAuth: {
      enabled: false,
      dismissedSetup: false,
      salt: '',
      passwordHash: '',
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      updatedAt: null,
    },
    devicesCache: {
      updatedAt: null,
      devices: [],
    },
    localSwitches: [],
    portComments: {},
    legacyImportCompleted: false,
    policies: [],
    logs: [],
  };
}

export function isLocalDeviceIndex(deviceIndex) {
  return String(deviceIndex || '').startsWith('local:');
}

export function extractLocalSwitchId(deviceIndex) {
  const s = String(deviceIndex || '');
  return s.startsWith('local:') ? s.slice(6) : '';
}

function normalizeHost(host) {
  let h = String(host || '').trim().replace(/\/+$/, '');
  if (!h) throw new Error('交换机地址不能为空（例如 192.168.100.253 或 https://...）');
  return h;
}

function toPublicLocalDevice(sw) {
  const ipHost = String(sw.host || '').replace(/^https?:\/\//i, '').split('/')[0];
  return {
    id: sw.id,
    source: 'local',
    deviceIndex: `local:${sw.id}`,
    deviceName: sw.name || sw.deviceModel || ipHost,
    name: sw.name || sw.deviceModel || ipHost,
    host: sw.host,
    ip: ipHost,
    username: sw.username || 'admin',
    hasPassword: Boolean(sw.password),
    protocol: sw.protocol || 'auto',
    deviceModel: sw.deviceModel || 'TP-LINK 本地交换机',
    mac: sw.mac || '',
    firmwareVer: sw.firmwareVer || '',
    portCount: Number(sw.portCount || 24),
    projectId: 'local',
    projectName: '本地直连',
    online: true,
    createdAt: sw.createdAt,
    updatedAt: sw.updatedAt,
  };
}

export class Store {
  constructor() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    this.data = this._load();
  }

  _load() {
    if (!fs.existsSync(STORE_PATH)) {
      const initial = createDefaultStore();
      this._writeSync(initial);
      return initial;
    }
    try {
      const raw = fs.readFileSync(STORE_PATH, 'utf8');
      const parsed = JSON.parse(raw);
      const defaults = createDefaultStore();
      const webAuthMerged = { ...defaults.webAuth, ...(parsed.webAuth || {}) };
      if (!webAuthMerged.sessionSecret) {
        webAuthMerged.sessionSecret = crypto.randomBytes(32).toString('hex');
      }
      const mergedConfig = { ...defaults.config, ...(parsed.config || {}) };
      const parsedPort = Number(mergedConfig.port);
      mergedConfig.port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 3780;
      mergedConfig.lanAccessEnabled = mergedConfig.lanAccessEnabled !== false;
      mergedConfig.disabledLanIps = normalizeIpList(mergedConfig.disabledLanIps);
      return {
        config: mergedConfig,
        webAuth: webAuthMerged,
        devicesCache: { ...defaults.devicesCache, ...(parsed.devicesCache || {}) },
        localSwitches: Array.isArray(parsed.localSwitches) ? parsed.localSwitches : [],
        portComments: parsed.portComments && typeof parsed.portComments === 'object' ? parsed.portComments : {},
        legacyImportCompleted: Boolean(parsed.legacyImportCompleted || (Array.isArray(parsed.localSwitches) && parsed.localSwitches.length > 0)),
        policies: Array.isArray(parsed.policies) ? parsed.policies : [],
        logs: Array.isArray(parsed.logs) ? parsed.logs : [],
      };
    } catch (err) {
      console.error('[Store] 读取 store.json 失败，使用默认配置:', err.message);
      return createDefaultStore();
    }
  }

  _writeSync(data) {
    const tmpPath = `${STORE_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, STORE_PATH);
  }

  save() {
    this._writeSync(this.data);
  }

  getConfig() {
    return { ...this.data.config };
  }

  // ---------- Website Access Password Auth (password-only, no username) ----------

  getWebAuthState() {
    const envPwd = String(process.env.WEB_PASSWORD || '').trim();
    const wa = this.data.webAuth || {};
    if (!wa.sessionSecret) {
      this.data.webAuth = { ...wa, sessionSecret: crypto.randomBytes(32).toString('hex') };
      this.save();
    }
    const enabled = Boolean(envPwd) || Boolean(wa.enabled && wa.passwordHash && wa.salt);
    return {
      enabled,
      viaEnv: Boolean(envPwd),
      hasPassword: Boolean(envPwd) || Boolean(wa.passwordHash && wa.salt),
      dismissedSetup: Boolean(wa.dismissedSetup),
      needsSetup: !enabled && !wa.dismissedSetup,
      updatedAt: wa.updatedAt || null,
    };
  }

  getWebAuthSecret() {
    if (!this.data.webAuth?.sessionSecret) {
      this.data.webAuth = {
        ...(this.data.webAuth || {}),
        sessionSecret: crypto.randomBytes(32).toString('hex'),
      };
      this.save();
    }
    return this.data.webAuth.sessionSecret;
  }

  verifyWebPassword(candidate) {
    const input = String(candidate ?? '');
    if (!input) return false;
    const envPwd = String(process.env.WEB_PASSWORD || '').trim();
    if (envPwd) {
      const a = Buffer.from(input, 'utf8');
      const b = Buffer.from(envPwd, 'utf8');
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    }
    const wa = this.data.webAuth;
    if (!wa?.enabled || !wa?.passwordHash || !wa?.salt) return false;
    const actualHex = hashWebPassword(input, wa.salt);
    const a = Buffer.from(actualHex, 'hex');
    const b = Buffer.from(wa.passwordHash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  setWebPassword(newPassword) {
    const pwd = String(newPassword ?? '');
    if (pwd.length < 4) {
      throw new Error('网站访问密码长度至少为 4 位');
    }
    if (pwd.length > 128) {
      throw new Error('网站访问密码长度不能超过 128 位');
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = hashWebPassword(pwd, salt);
    this.data.webAuth = {
      enabled: true,
      dismissedSetup: true,
      salt,
      passwordHash,
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      updatedAt: new Date().toISOString(),
    };
    this.save();
    return this.getWebAuthState();
  }

  disableWebPassword() {
    this.data.webAuth = {
      enabled: false,
      dismissedSetup: true,
      salt: '',
      passwordHash: '',
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      updatedAt: new Date().toISOString(),
    };
    this.save();
    return this.getWebAuthState();
  }

  dismissWebAuthSetup() {
    this.data.webAuth = {
      ...(this.data.webAuth || {}),
      dismissedSetup: true,
    };
    this.save();
    return this.getWebAuthState();
  }

  rotateWebSessionSecret() {
    this.data.webAuth = {
      ...(this.data.webAuth || {}),
      sessionSecret: crypto.randomBytes(32).toString('hex'),
    };
    this.save();
    return this.getWebAuthState();
  }

  getPublicConfig() {
    const c = this.data.config;
    return {
      username: c.username || '',
      hasPassword: Boolean(c.password),
      configured: Boolean(c.username && c.password),
      accountType: c.accountType ?? '',
      retryCount: Number(c.retryCount ?? 2),
      retryDelaySec: Number(c.retryDelaySec ?? 10),
      port: Number(c.port || 3780),
      lanAccessEnabled: c.lanAccessEnabled !== false,
      disabledLanIps: normalizeIpList(c.disabledLanIps),
    };
  }

  clearAccount() {
    this.data.config.username = '';
    this.data.config.password = '';
    this.data.config.accountType = '';
    this.data.devicesCache = { updatedAt: null, devices: [] };
    this.save();
    return this.getPublicConfig();
  }

  updateConfig(patch) {
    const next = { ...this.data.config };
    if (typeof patch.username === 'string') next.username = patch.username.trim();
    if (typeof patch.password === 'string' && patch.password.length > 0) {
      next.password = patch.password;
    }
    if (patch.accountType !== undefined) {
      next.accountType = patch.accountType === '' || patch.accountType === null ? '' : Number(patch.accountType);
    }
    if (patch.retryCount !== undefined) {
      next.retryCount = Math.max(0, Math.min(5, Number(patch.retryCount) || 0));
    }
    if (patch.retryDelaySec !== undefined) {
      next.retryDelaySec = Math.max(2, Math.min(120, Number(patch.retryDelaySec) || 10));
    }
    if (patch.port !== undefined) {
      const p = Number(patch.port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        throw new Error('监听端口必须为 1 - 65535 之间的整数');
      }
      next.port = p;
    }
    if (patch.lanAccessEnabled !== undefined) {
      next.lanAccessEnabled = Boolean(patch.lanAccessEnabled);
    }
    if (patch.disabledLanIps !== undefined) {
      if (!Array.isArray(patch.disabledLanIps)) {
        throw new Error('disabledLanIps 必须为 IPv4 地址数组');
      }
      next.disabledLanIps = normalizeIpList(patch.disabledLanIps);
    }
    this.data.config = next;
    this.save();
    return this.getPublicConfig();
  }

  getDevicesCache() {
    return this.data.devicesCache;
  }

  setDevicesCache(devices) {
    this.data.devicesCache = {
      updatedAt: new Date().toISOString(),
      devices,
    };
    const nameMap = new Map(
      (devices || []).map((d) => [String(d.deviceIndex), d.deviceName])
    );
    for (const p of this.data.policies || []) {
      const latestName = nameMap.get(String(p.deviceIndex));
      if (latestName && p.deviceName !== latestName) {
        p.deviceName = latestName;
      }
    }
    this.save();
    return this.data.devicesCache;
  }

  updateCloudDeviceName(deviceIndex, newName) {
    const idx = String(deviceIndex);
    const cleanName = String(newName ?? '').trim();
    if (!cleanName) throw new Error('设备名称不能为空');
    for (const d of this.data.devicesCache?.devices || []) {
      if (String(d.deviceIndex) === idx) {
        d.deviceName = cleanName;
      }
    }
    for (const p of this.data.policies || []) {
      if (String(p.deviceIndex) === idx) {
        p.deviceName = cleanName;
      }
    }
    this.save();
    return cleanName;
  }

  getPortComments(deviceIndex) {
    return { ...(this.data.portComments?.[String(deviceIndex)] || {}) };
  }

  setPortComment(deviceIndex, portId, comment) {
    const key = String(deviceIndex);
    const pid = String(portId);
    const clean = String(comment ?? '').trim();
    if (clean.length > 32) throw new Error('端口备注不能超过 32 个字符');
    if (!this.data.portComments || typeof this.data.portComments !== 'object') {
      this.data.portComments = {};
    }
    if (!this.data.portComments[key]) this.data.portComments[key] = {};
    if (clean) {
      this.data.portComments[key][pid] = clean;
    } else {
      delete this.data.portComments[key][pid];
    }
    this.save();
    return clean;
  }

  // ---------- Local Direct Switches ----------

  listLocalSwitches() {
    return [...(this.data.localSwitches || [])];
  }

  listPublicLocalSwitches() {
    return this.listLocalSwitches().map(toPublicLocalDevice);
  }

  getLocalSwitch(id) {
    return (this.data.localSwitches || []).find((s) => s.id === id) || null;
  }

  addLocalSwitch(input, probed = null) {
    const now = new Date().toISOString();
    const host = normalizeHost(input.host);
    const name = String(input.name || probed?.deviceDescription || probed?.deviceModel || host).trim();
    const sw = {
      id: crypto.randomUUID(),
      name,
      host,
      username: String(input.username || 'admin').trim(),
      password: String(input.password ?? ''),
      protocol: ['auto', 'easySmart', 'slpLocal'].includes(probed?.protocol || input.protocol)
        ? (probed?.protocol || input.protocol)
        : 'auto',
      deviceModel: probed?.deviceModel || input.deviceModel || '',
      mac: probed?.mac || input.mac || '',
      firmwareVer: probed?.firmwareVer || input.firmwareVer || '',
      portCount: Number(probed?.portCount || input.portCount || 24),
      createdAt: now,
      updatedAt: now,
    };
    if (!Array.isArray(this.data.localSwitches)) this.data.localSwitches = [];
    this.data.localSwitches.push(sw);
    this.save();
    return toPublicLocalDevice(sw);
  }

  updateLocalSwitch(id, input, probed = null) {
    const idx = (this.data.localSwitches || []).findIndex((s) => s.id === id);
    if (idx === -1) return null;
    const prev = this.data.localSwitches[idx];
    const next = {
      ...prev,
      name: input.name !== undefined ? String(input.name).trim() || prev.name : prev.name,
      host: input.host !== undefined ? normalizeHost(input.host) : prev.host,
      username: input.username !== undefined ? String(input.username).trim() || 'admin' : prev.username,
      password: typeof input.password === 'string' && input.password.length > 0 ? input.password : prev.password,
      protocol: probed?.protocol || (input.protocol !== undefined ? input.protocol : prev.protocol),
      deviceModel: probed?.deviceModel || input.deviceModel || prev.deviceModel,
      mac: probed?.mac || input.mac || prev.mac,
      firmwareVer: probed?.firmwareVer || input.firmwareVer || prev.firmwareVer,
      portCount: Number(probed?.portCount || input.portCount || prev.portCount || 24),
      updatedAt: new Date().toISOString(),
    };
    this.data.localSwitches[idx] = next;
    // Keep policy device names in sync
    const devIdx = `local:${id}`;
    for (const p of this.data.policies) {
      if (p.deviceIndex === devIdx) p.deviceName = next.name;
    }
    this.save();
    return toPublicLocalDevice(next);
  }

  isLegacyImportCompleted() {
    return Boolean(this.data.legacyImportCompleted || (this.data.localSwitches || []).length > 0);
  }

  deleteLocalSwitch(id) {
    const before = (this.data.localSwitches || []).length;
    this.data.localSwitches = (this.data.localSwitches || []).filter((s) => s.id !== id);
    if (this.data.localSwitches.length === before) return false;
    this.data.legacyImportCompleted = true;
    this.save();
    return true;
  }

  importLocalSwitches(rawList) {
    if (!Array.isArray(rawList)) return { added: 0, skipped: 0, switches: this.listPublicLocalSwitches() };
    if (!Array.isArray(this.data.localSwitches)) this.data.localSwitches = [];
    let added = 0;
    let skipped = 0;
    const now = new Date().toISOString();

    for (const item of rawList) {
      if (!item?.host) continue;
      const hostNorm = String(item.host).trim().replace(/\/+$/, '').toLowerCase();
      const macNorm = String(item.mac || '').trim().toUpperCase().replace(/-/g, ':');
      const exists = this.data.localSwitches.some((s) => {
        const sHost = String(s.host || '').trim().replace(/\/+$/, '').toLowerCase();
        const sMac = String(s.mac || '').trim().toUpperCase().replace(/-/g, ':');
        return s.id === item.id || sHost === hostNorm || (macNorm && sMac && sMac === macNorm);
      });
      if (exists) {
        skipped++;
        continue;
      }
      this.data.localSwitches.push({
        id: item.id || crypto.randomUUID(),
        name: String(item.name || item.deviceModel || item.host).trim(),
        host: String(item.host).trim().replace(/\/+$/, ''),
        username: String(item.username || 'admin').trim(),
        password: String(item.password ?? ''),
        protocol: ['auto', 'easySmart', 'slpLocal'].includes(item.protocol) ? item.protocol : 'auto',
        deviceModel: item.deviceModel || '',
        mac: item.mac || '',
        firmwareVer: item.firmwareVer || '',
        portCount: Number(item.portCount || 24),
        createdAt: item.createdAt || now,
        updatedAt: now,
      });
      added++;
    }
    this.data.legacyImportCompleted = true;
    this.save();
    return { added, skipped, switches: this.listPublicLocalSwitches() };
  }

  listUnifiedDevices() {
    const cloudDevices = (this.data.devicesCache?.devices || []).map((d) => ({
      ...d,
      source: 'cloud',
    }));
    const localDevices = this.listPublicLocalSwitches();
    return [...cloudDevices, ...localDevices];
  }

  _getDeviceNameMap() {
    const map = new Map();
    for (const d of this.data.devicesCache?.devices || []) {
      if (d?.deviceIndex && d?.deviceName) map.set(String(d.deviceIndex), d.deviceName);
    }
    for (const sw of this.data.localSwitches || []) {
      if (sw?.id && sw?.name) map.set(`local:${sw.id}`, sw.name);
    }
    return map;
  }

  listPolicies() {
    const nameMap = this._getDeviceNameMap();
    return [...this.data.policies]
      .map((p) => {
        const liveName = nameMap.get(String(p.deviceIndex));
        return liveName && liveName !== p.deviceName ? { ...p, deviceName: liveName } : p;
      })
      .sort((a, b) => {
        if (a.triggerTime !== b.triggerTime) {
          return a.triggerTime.localeCompare(b.triggerTime);
        }
        return (a.createdAt || '').localeCompare(b.createdAt || '');
      });
  }

  getPolicy(id) {
    const p = this.data.policies.find((x) => x.id === id) || null;
    if (!p) return null;
    const liveName = this._getDeviceNameMap().get(String(p.deviceIndex));
    return liveName && liveName !== p.deviceName ? { ...p, deviceName: liveName } : p;
  }

  createPolicy(input) {
    const now = new Date().toISOString();
    const policy = normalizePolicyInput(input);
    policy.id = crypto.randomUUID();
    policy.createdAt = now;
    policy.updatedAt = now;
    policy.lastRunAt = null;
    policy.lastRunStatus = null;
    policy.lastRunSummary = null;
    policy.lastTriggeredKey = null;

    this.data.policies.push(policy);
    this.save();
    return policy;
  }

  updatePolicy(id, input) {
    const idx = this.data.policies.findIndex((p) => p.id === id);
    if (idx === -1) return null;
    const existing = this.data.policies[idx];
    const normalized = normalizePolicyInput(input, existing);
    const updated = {
      ...existing,
      ...normalized,
      id: existing.id,
      createdAt: existing.createdAt,
      updatedAt: new Date().toISOString(),
    };
    // Reset lastTriggeredKey if triggerTime changed so edited rule can trigger today
    if (updated.triggerTime !== existing.triggerTime) {
      updated.lastTriggeredKey = null;
    }
    this.data.policies[idx] = updated;
    this.save();
    return updated;
  }

  patchPolicyRuntime(id, patch) {
    const idx = this.data.policies.findIndex((p) => p.id === id);
    if (idx === -1) return null;
    this.data.policies[idx] = {
      ...this.data.policies[idx],
      ...patch,
    };
    this.save();
    return this.data.policies[idx];
  }

  togglePolicy(id, enabled) {
    const idx = this.data.policies.findIndex((p) => p.id === id);
    if (idx === -1) return null;
    this.data.policies[idx].enabled = Boolean(enabled);
    this.data.policies[idx].updatedAt = new Date().toISOString();
    this.save();
    return this.data.policies[idx];
  }

  clonePolicy(id) {
    const existing = this.getPolicy(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    const cloned = {
      ...structuredClone(existing),
      id: crypto.randomUUID(),
      name: `${existing.name} (副本)`,
      createdAt: now,
      updatedAt: now,
      lastRunAt: null,
      lastRunStatus: null,
      lastRunSummary: null,
      lastTriggeredKey: null,
    };
    this.data.policies.push(cloned);
    this.save();
    return cloned;
  }

  deletePolicy(id) {
    const before = this.data.policies.length;
    this.data.policies = this.data.policies.filter((p) => p.id !== id);
    if (this.data.policies.length === before) return false;
    this.save();
    return true;
  }

  addLog(entry) {
    const record = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      ...entry,
    };
    this.data.logs.unshift(record);
    if (this.data.logs.length > MAX_LOGS) {
      this.data.logs.length = MAX_LOGS;
    }
    this.save();
    return record;
  }

  listLogs({ limit = 100, status = '', deviceIndex = '' } = {}) {
    let items = this.data.logs;
    if (status) {
      items = items.filter((l) => l.status === status);
    }
    if (deviceIndex) {
      items = items.filter((l) => l.deviceIndex === deviceIndex);
    }
    return items.slice(0, Math.max(1, Math.min(500, Number(limit) || 100)));
  }

  clearLogs() {
    this.data.logs = [];
    this.save();
  }
}

export function normalizeRateConfig(cfg, fallbackMode = 'keep') {
  const mode = ['limit', 'unlimited', 'keep'].includes(cfg?.mode) ? cfg.mode : fallbackMode;
  if (mode === 'unlimited') {
    return { mode: 'unlimited', mbps: 0 };
  }
  if (mode === 'keep') {
    return { mode: 'keep', mbps: 0 };
  }
  const num = Number(cfg?.mbps);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error('限速值必须为大于等于 0 的数字');
  }
  if (num === 0) {
    return { mode: 'unlimited', mbps: 0 };
  }
  if (num > 10000) {
    throw new Error('限速值不能超过 10000 Mb/s');
  }
  return { mode: 'limit', mbps: Number(num.toFixed(3)) };
}

function normalizePolicyInput(input, existing = null) {
  const name = String(input.name ?? existing?.name ?? '').trim();
  if (!name) throw new Error('策略名称不能为空');

  const deviceIndex = String(input.deviceIndex ?? existing?.deviceIndex ?? '').trim();
  const isLocal = isLocalDeviceIndex(deviceIndex);
  const projectId = isLocal
    ? 'local'
    : String(input.projectId ?? existing?.projectId ?? '').trim();
  const deviceName = String(input.deviceName ?? existing?.deviceName ?? deviceIndex).trim();
  if (!deviceIndex || (!isLocal && !projectId)) {
    throw new Error('请选择目标设备');
  }

  const rawPorts = Array.isArray(input.ports) ? input.ports : existing?.ports || [];
  const ports = [...new Set(rawPorts.map((p) => String(p).trim()).filter((p) => /^\d+$/.test(p)))]
    .sort((a, b) => Number(a) - Number(b));
  if (ports.length === 0) {
    throw new Error('请至少选择一个目标端口');
  }

  const triggerTime = String(input.triggerTime ?? existing?.triggerTime ?? '').trim();
  if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(triggerTime)) {
    throw new Error('触发时间格式必须为 HH:mm (例如 19:00)');
  }

  let daysOfWeek = Array.isArray(input.daysOfWeek)
    ? input.daysOfWeek.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    : existing?.daysOfWeek || [0, 1, 2, 3, 4, 5, 6];
  daysOfWeek = [...new Set(daysOfWeek)].sort((a, b) => a - b);
  if (daysOfWeek.length === 0) {
    throw new Error('请至少选择一个生效星期（默认每天）');
  }

  const ingress = normalizeRateConfig(input.ingress ?? existing?.ingress, 'keep');
  const egress = normalizeRateConfig(input.egress ?? existing?.egress, 'keep');
  if (ingress.mode === 'keep' && egress.mode === 'keep') {
    throw new Error('入口限速和出口限速不能同时为“保持不变”');
  }

  return {
    name,
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing?.enabled ?? true),
    source: isLocal ? 'local' : 'cloud',
    projectId,
    deviceIndex,
    deviceName,
    ports,
    triggerTime,
    daysOfWeek,
    ingress,
    egress,
    note: String(input.note ?? existing?.note ?? '').trim(),
  };
}
