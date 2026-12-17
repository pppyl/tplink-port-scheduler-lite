import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { KBPS_PER_MBPS } from '../public/rateLimits.js';
import { migrateRateUnits } from './rateMigration.js';
import { combinePortRates, normalizePolicyInput } from './policy.js';
import { normalizeIpList } from './ipAddresses.js';
import { hasTriggered, normalizeTimes, policyTimes, scheduleConflict } from '../public/schedule.js';

export { normalizeRateConfig } from '../public/rateLimits.js';
export { isLocalDeviceIndex, extractLocalSwitchId } from './policy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');
const MAX_LOGS = 500;
const WEB_LOGIN_DELAYS_SEC = [10, 20, 30, 60, 120];

function hashWebPassword(password, salt) {
  return crypto.scryptSync(String(password), String(salt), 64).toString('hex');
}

function createDefaultStore() {
  return {
    kbpsPerMbps: KBPS_PER_MBPS,
    config: {
      username: process.env.TPLINK_USERNAME || '',
      password: process.env.TPLINK_PASSWORD || '',
      accountType: '',
      retryCount: 2,
      retryDelaySec: 10,
      port: 3780,
      lanAccessEnabled: true,
      ipv4LanEnabled: true,
      ipv6LanEnabled: false,
      customLanAccess: false,
      lanBindings: null,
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
  constructor(filePath = STORE_PATH) {
    this.filePath = path.resolve(filePath);
    this.migrationPending = false;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.data = this._load();
  }

  _load() {
    if (!fs.existsSync(this.filePath)) {
      const initial = createDefaultStore();
      this._writeSync(initial);
      return initial;
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('配置文件根节点必须是对象');
      }
      for (const field of ['localSwitches', 'policies', 'logs']) {
        if (field in parsed && !Array.isArray(parsed[field])) throw new Error(field + ' 必须为数组');
      }
      if (parsed.devicesCache?.devices !== undefined && !Array.isArray(parsed.devicesCache.devices)) {
        throw new Error('设备缓存格式无效');
      }
      for (const policy of parsed.policies ?? []) {
        if (policy.triggerTimes === undefined) continue;
        policy.triggerTimes = normalizeTimes(policy.triggerTimes);
        policy.triggerTime = policy.triggerTimes[0];
      }
      this.migrationPending = migrateRateUnits(parsed);
      const defaults = createDefaultStore();
      const webAuthMerged = { ...defaults.webAuth, ...(parsed.webAuth || {}) };
      if (!webAuthMerged.sessionSecret) {
        webAuthMerged.sessionSecret = crypto.randomBytes(32).toString('hex');
      }
      const mergedConfig = { ...defaults.config, ...(parsed.config || {}) };
      const parsedPort = Number(mergedConfig.port);
      mergedConfig.port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 3780;
      mergedConfig.lanAccessEnabled = mergedConfig.lanAccessEnabled !== false;
      mergedConfig.ipv4LanEnabled = mergedConfig.ipv4LanEnabled !== false;
      mergedConfig.ipv6LanEnabled = mergedConfig.ipv6LanEnabled === true;
      mergedConfig.disabledLanIps = normalizeIpList(mergedConfig.disabledLanIps);
      const loaded = {
        ...parsed,
        config: mergedConfig,
        webAuth: webAuthMerged,
        devicesCache: { ...defaults.devicesCache, ...(parsed.devicesCache || {}) },
        localSwitches: Array.isArray(parsed.localSwitches) ? parsed.localSwitches : [],
        portComments: parsed.portComments && typeof parsed.portComments === 'object' ? parsed.portComments : {},
        legacyImportCompleted: Boolean(parsed.legacyImportCompleted || (Array.isArray(parsed.localSwitches) && parsed.localSwitches.length > 0)),
        policies: Array.isArray(parsed.policies) ? parsed.policies : [],
        logs: Array.isArray(parsed.logs) ? parsed.logs : [],
      };
      this.committed = JSON.stringify(loaded);
      return loaded;
    } catch (err) {
      throw new Error('读取 ' + this.filePath + ' 失败，已保留原文件。请检查格式或从备份恢复。', { cause: err });
    }
  }

  _writeSync(data) {
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    const text = JSON.stringify(data, null, 2);
    try {
      if (this.migrationPending) {
        const backup = `${this.filePath}.before-1024-${Date.now()}.bak`;
        fs.copyFileSync(this.filePath, backup, fs.constants.COPYFILE_EXCL);
      }
      fs.writeFileSync(tmpPath, text, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, this.filePath);
      this.committed = text;
      this.migrationPending = false;
    } catch (err) {
      try { fs.unlinkSync(tmpPath); } catch { /* No temporary file or still locked. */ }
      throw err;
    }
  }

  save() {
    try {
      this._writeSync(this.data);
    } catch (cause) {
      // Each mutation is synchronous. Restore the last committed state on write failure.
      this.data = JSON.parse(this.committed);
      throw Object.assign(new Error('数据保存失败，请检查磁盘空间和目录权限', { cause }), { statusCode: 500 });
    }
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

  webLoginWaitMs(now = Date.now()) {
    const until = this.data.webAuth.loginCooldown?.until ?? 0;
    return Math.max(0, Math.min(until - now, WEB_LOGIN_DELAYS_SEC.at(-1) * 1000));
  }

  // The console has one shared password. Keep the final check, synchronous
  // verification and cooldown update together, after the request body arrives.
  attemptWebLogin(password, now = Date.now) {
    const remaining = this.webLoginWaitMs(now());
    if (remaining > 0) return { ok: false, blocked: true, retryAfterMs: remaining };

    const previous = this.data.webAuth.loginCooldown;
    if (this.verifyWebPassword(password)) {
      if (previous) {
        delete this.data.webAuth.loginCooldown;
        this.save();
      }
      return { ok: true };
    }

    const failures = Math.min((previous?.failures ?? 0) + 1, WEB_LOGIN_DELAYS_SEC.length);
    const retryAfterMs = WEB_LOGIN_DELAYS_SEC[failures - 1] * 1000;
    const cooldown = { failures, until: now() + retryAfterMs };
    this.data.webAuth.loginCooldown = cooldown;
    try {
      this.save();
    } catch (err) {
      // save() rolls back the store on disk failure. Still enforce the wait
      // in this process and let the next successful save persist it.
      this.data.webAuth.loginCooldown = cooldown;
      console.error('[WebAuth] 登录等待时间暂未写入磁盘', err.message);
    }
    return { ok: false, blocked: false, retryAfterMs };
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
      ipv4LanEnabled: c.ipv4LanEnabled !== false,
      ipv6LanEnabled: c.ipv6LanEnabled === true,
      customLanAccess: c.lanBindings ? c.customLanAccess === true : !c.lanAccessEnabled || !!c.disabledLanIps?.length,
      lanBindings: c.lanBindings ?? null,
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
    for (const field of ['lanAccessEnabled', 'ipv4LanEnabled', 'ipv6LanEnabled', 'customLanAccess']) {
      if (patch[field] === undefined) continue;
      if (typeof patch[field] !== 'boolean') throw new Error('网络监听开关必须为布尔值');
      next[field] = patch[field];
    }
    if (patch.disabledLanIps !== undefined) {
      next.disabledLanIps = normalizeIpList(patch.disabledLanIps, { strict: true });
    }
    if (patch.lanBindings !== undefined) next.lanBindings = patch.lanBindings;
    if (next.username !== this.data.config.username || next.accountType !== this.data.config.accountType) {
      this.data.devicesCache = { updatedAt: null, devices: [] };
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
    const deviceIndex = 'local:' + id;
    delete this.data.portComments[deviceIndex];
    for (const policy of this.data.policies) {
      if (policy.deviceIndex === deviceIndex) {
        policy.enabled = false;
        policy.updatedAt = new Date().toISOString();
      }
    }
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
          return String(a.triggerTime).localeCompare(String(b.triggerTime));
        }
        return (a.createdAt || '').localeCompare(b.createdAt || '');
      });
  }

  // Poll only schedule fields. Device names and display sorting are for API reads.
  duePolicyIds({ secondKey, hhmmss, dayOfWeek }) {
    return this.data.policies
      .filter((p) => p.enabled && policyTimes(p).includes(hhmmss) && !hasTriggered(p, secondKey)
        && Array.isArray(p.daysOfWeek) && p.daysOfWeek.includes(dayOfWeek))
      .map((p) => p.id);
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
    this._checkSchedule(policy);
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

  _updatedPolicy(existing, input) {
    const normalized = normalizePolicyInput(input, existing);
    // Switching modes replaces all rate fields while preserving runtime data.
    const { ingress, egress, portRates, triggerTimes, ...metadata } = existing;
    const updated = {
      ...metadata,
      ...normalized,
      id: existing.id,
      revision: (existing.revision ?? 0) + 1,
      createdAt: existing.createdAt,
      updatedAt: new Date().toISOString(),
    };
    // Already-fired seconds remain consumed even when an earlier time is added.
    return updated;
  }

  _checkSchedule(policy, policies = this.data.policies) {
    const error = scheduleConflict(policy, policies);
    if (error) throw Object.assign(new Error(error), { statusCode: 409 });
  }

  updatePolicy(id, input) {
    const idx = this.data.policies.findIndex((p) => p.id === id);
    if (idx === -1) return null;
    const updated = this._updatedPolicy(this.data.policies[idx], input);
    this._checkSchedule(updated);
    this.data.policies[idx] = updated;
    this.save();
    return updated;
  }

  // Validate the final set first, so moving a time between two rules is atomic.
  updatePolicyTimes(edits) {
    if (!Array.isArray(edits) || !edits.length) throw new Error('请选择要修改的策略');
    const updates = new Map();
    for (const edit of edits) {
      if (!edit?.id || updates.has(edit.id) || !Array.isArray(edit.triggerTimes)) throw new Error('时间调整列表无效');
      const policy = this.getPolicy(edit.id);
      if (!policy || edit.revision !== (policy.revision ?? 0)) {
        throw Object.assign(new Error('策略已变化，请刷新列表后重试'), { statusCode: 409 });
      }
      updates.set(edit.id, this._updatedPolicy(policy, { triggerTimes: edit.triggerTimes }));
    }
    const next = this.data.policies.map((p) => updates.get(p.id) ?? p);
    for (const policy of updates.values()) this._checkSchedule(policy, next);
    this.data.policies = next;
    this.save();
    return [...updates.values()];
  }

  mergePolicies(group) {
    const merged = this._updatedPolicy(group[0], combinePortRates(group));
    // Historical logs still refer to their original IDs. No previous result
    // represents the entire new selection.
    merged.lastRunAt = merged.lastRunStatus = merged.lastRunSummary = null;
    const removed = new Set(group.slice(1).map((p) => p.id));
    this.data.policies = this.data.policies
      .filter((p) => !removed.has(p.id))
      .map((p) => p.id === merged.id ? merged : p);
    this.save();
    return merged;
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
    const current = this.data.policies[idx];
    const updated = {
      ...current, enabled: Boolean(enabled), revision: (current.revision ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    this._checkSchedule(updated);
    this.data.policies[idx] = updated;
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
      enabled: false,
      createdAt: now,
      updatedAt: now,
      lastRunAt: null,
      lastRunStatus: null,
      lastRunSummary: null,
      lastTriggeredKey: null,
      triggeredKeys: [],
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

  get logCount() {
    return this.data.logs.length;
  }

  recordPolicyRun(policyId, patch, entry) {
    const policy = this.data.policies.find((item) => item.id === policyId);
    if (policy) Object.assign(policy, patch);
    return this.addLog(entry);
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
