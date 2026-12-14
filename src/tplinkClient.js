import crypto from 'node:crypto';
import { SlpOperations } from './drivers/slpOperations.js';
import { readSlpPorts, readSlpTable, decodePortPsTable } from './drivers/slpTables.js';

export { decodePortPlTable, decodePortPsTable, mbpsToHexKbps } from './drivers/slpTables.js';
export { formatPortArrToStr } from './vlanUtils.js';

const BASE_URL = 'https://smbcloud.tp-link.com.cn';
const PASSTHROUGH_PATHS = new Set([
  '/tums/devConfig/v1/passthroughWithTimeout',
  '/tums/devConfig/v1/passthrough',
]);

// Error codes returned by TP-LINK SMB Cloud when session is expired / evicted
const AUTH_ERROR_CODES = new Set([-82402, -80125, -80102, -80103, -80126, 401]);

/**
 * Recursively encodeURIComponent all string values (matches tumsAxios pt() transform).
 */
export function encodePassthroughStrings(value) {
  if (typeof value === 'string') {
    return encodeURIComponent(value);
  }
  if (Array.isArray(value)) {
    return value.map(encodePassthroughStrings);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = encodePassthroughStrings(v);
    }
    return out;
  }
  return value;
}

/**
 * Recursively decodeURIComponent all string values (matches tumsAxios mt() transform).
 */
export function decodePassthroughStrings(value) {
  if (typeof value === 'string') {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  if (Array.isArray(value)) {
    return value.map(decodePassthroughStrings);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = decodePassthroughStrings(v);
    }
    return out;
  }
  return value;
}

export class TpLinkCloudClient {
  constructor(getCredentialsFn) {
    this.getCredentials = getCredentialsFn;
    this.cookies = new Map();
    this.terminalUUID = `WindowsChrome131-${crypto.randomUUID()}`;
    this.loggedIn = false;
    this.lastLoginAt = null;
    this.lastUser = null;
    this.loginPromise = null;
  }

  clearSession() {
    this.cookies.clear();
    this.loggedIn = false;
    this.lastUser = null;
  }

  getCookieHeader() {
    const pairs = [];
    for (const [name, value] of this.cookies.entries()) {
      pairs.push(`${name}=${value}`);
    }
    return pairs.join('; ');
  }

  ingestSetCookies(response) {
    const setCookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [];
    for (const raw of setCookies) {
      const firstPart = raw.split(';')[0];
      const eqIdx = firstPart.indexOf('=');
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const val = firstPart.slice(eqIdx + 1).trim();
      if (val === '' || /max-age=0/i.test(raw)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, val);
      }
    }
  }

  async rawPost(path, body = {}, options = {}) {
    const isPassthrough = PASSTHROUGH_PATHS.has(path);
    const payload = isPassthrough
      ? encodePassthroughStrings({ timeout: 10000, ...body })
      : body;

    const headers = {
      'Content-Type': 'application/json;charset=UTF-8',
      'type': 'web',
      'Accept': 'application/json, text/plain, */*',
      'Origin': BASE_URL,
      'Referer': `${BASE_URL}/index.html`,
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    };
    if (options.sessionUpdate === false) {
      headers['sessionUpdate'] = 'false';
    }
    const cookieHeader = this.getCookieHeader();
    if (cookieHeader) {
      headers['Cookie'] = cookieHeader;
    }

    const controller = new AbortController();
    const timeoutMs = options.timeoutMs || 20000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(`${BASE_URL}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      this.ingestSetCookies(res);

      const text = await res.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(`HTTP ${res.status} 非 JSON 响应: ${text.slice(0, 200)}`);
      }

      if (isPassthrough) {
        data = decodePassthroughStrings(data);
      }

      return { httpStatus: res.status, data };
    } finally {
      clearTimeout(timer);
    }
  }

  async login(overrideCreds = null) {
    // Coalesce concurrent login calls
    if (this.loginPromise && !overrideCreds) {
      return this.loginPromise;
    }

    const doLogin = async () => {
      const creds = overrideCreds || this.getCredentials();
      if (!creds?.username || !creds?.password) {
        throw new Error('请先在“系统设置”中配置 TP-LINK 商用云账号和密码');
      }

      this.clearSession();
      const body = {
        terminalUUID: this.terminalUUID,
        username: creds.username,
        password: creds.password,
      };
      if (creds.accountType !== undefined && creds.accountType !== null && creds.accountType !== '') {
        body.accountType = Number(creds.accountType);
      }

      const { httpStatus, data } = await this.rawPost('/tums/account/v1/login', body);
      if (httpStatus !== 200 || data.error_code !== 0) {
        const code = data?.error_code;
        if (code === -80130 || code === -80129) {
          throw new Error(`TP-LINK 登录需要图形验证码 (error_code: ${code})，请稍后重试或检查账号`);
        }
        if (code === -80168) {
          throw new Error(`TP-LINK 登录触发短信二次验证 (error_code: ${code})`);
        }
        if (code === -80158) {
          // Retry automatically with accountType: 0 (TP-LINK ID) if not specified
          if (body.accountType === undefined) {
            return this.login({ ...creds, accountType: 0 });
          }
          throw new Error(`存在同名账号，请在设置中选择账号类型 (error_code: ${code})`);
        }
        throw new Error(`TP-LINK 登录失败 (HTTP ${httpStatus}, error_code: ${code}): ${data?.msg || data?.message || JSON.stringify(data)}`);
      }

      this.loggedIn = true;
      this.lastLoginAt = new Date().toISOString();
      return data.result || {};
    };

    if (overrideCreds) {
      return doLogin();
    }

    this.loginPromise = doLogin().finally(() => {
      this.loginPromise = null;
    });
    return this.loginPromise;
  }

  async apiPost(path, body = {}, options = {}) {
    if (!this.loggedIn) {
      await this.login();
    }

    let { httpStatus, data } = await this.rawPost(path, body, options);

    // Handle expired or evicted session (clientLimit: 1) transparently
    if (httpStatus === 401 || httpStatus === 403 || AUTH_ERROR_CODES.has(data?.error_code)) {
      await this.login();
      ({ httpStatus, data } = await this.rawPost(path, body, options));
    }

    if (httpStatus !== 200) {
      throw new Error(`接口 ${path} 返回 HTTP ${httpStatus}`);
    }

    if (data?.error_code !== 0) {
      throw new Error(`TP-LINK 接口 ${path} 错误 (${data?.error_code}): ${data?.msg || data?.message || JSON.stringify(data)}`);
    }

    return data;
  }

  async getCurrentUser() {
    const res = await this.apiPost('/tums/account/v2/getCurrentUser', {});
    this.lastUser = res.result || null;
    return this.lastUser;
  }

  async modifyDeviceName(projectId, devId, deviceName) {
    const cleanName = String(deviceName ?? '').trim();
    if (!cleanName) throw new Error('设备名称不能为空');
    if (cleanName.length > 40) throw new Error('设备名称不能超过 40 个字符');
    await this.apiPost('/tums/deviceManager/v2/modifyDeviceName', {
      projectId: String(projectId),
      deviceIndex: String(devId),
      deviceName: cleanName,
    });
    return { deviceIndex: String(devId), deviceName: cleanName };
  }

  async setPortComment(projectId, devId, portIds, portComment, connectedDeviceType = '') {
    const list = (Array.isArray(portIds) ? portIds : [portIds])
      .map((p) => String(p).trim())
      .filter(Boolean);
    if (list.length === 0) throw new Error('未指定目标端口');
    const cleanComment = String(portComment ?? '').trim();
    if (cleanComment.length > 32) throw new Error('端口备注不能超过 32 个字符');
    await this.apiPost('/tums/devConfig/v1/batchSetPortInfo', {
      projectId: String(projectId),
      deviceIndex: String(devId),
      portIdList: list,
      portComment: cleanComment,
      connectedDeviceType: connectedDeviceType ?? '',
    });
    return { portIds: list, portComment: cleanComment };
  }

  async listDevices() {
    const entRes = await this.apiPost('/tums/resource/v2/getEnterpriseList', {});
    const enterprises = entRes.result?.list || entRes.result || [];
    const allDevices = [];

    for (const ent of Array.isArray(enterprises) ? enterprises : []) {
      const enterpriseId = ent.enterpriseId || ent.id;
      if (!enterpriseId) continue;

      const projRes = await this.apiPost('/tums/resource/v3/getAllProjectInfo', {
        start: 0,
        limit: 100,
        filterAnd: { enterpriseId: String(enterpriseId) },
      });
      const projects = projRes.result?.list || [];

      for (const proj of projects) {
        const projectId = String(proj.projectId);
        const projectName = proj.projectName || '';

        const devRes = await this.apiPost('/tums/deviceManager/v2/getDeviceList', {
          start: 0,
          limit: 200,
          filterAnd: { projectId },
          filterOr: { macLike: '', deviceNameLike: '' },
        });
        const list = devRes.result?.list || [];

        for (const d of list) {
          allDevices.push({
            deviceIndex: String(d.deviceIndex),
            deviceName: d.deviceName || d.deviceModel || String(d.deviceIndex),
            deviceModel: d.deviceModel || '',
            deviceType: d.deviceType || '',
            deviceStatus: d.deviceStatus, // 1 = online
            online: d.deviceStatus === 1,
            ip: d.ip || '',
            mac: d.mac || '',
            firmwareVer: d.firmwareVer || '',
            hardwareVer: d.hardwareVer || '',
            projectId,
            projectName,
            regionId: d.regionId ? String(d.regionId) : '',
            enterpriseId: String(enterpriseId),
            enterpriseName: ent.enterpriseName || '',
            supportSlp: Boolean(d.extend?.supportSlp),
          });
        }
      }
    }

    return allDevices;
  }

  async passthrough(projectId, devId, param, timeout = 10000) {
    const res = await this.apiPost(
      '/tums/devConfig/v1/passthroughWithTimeout',
      {
        projectId: String(projectId),
        devId: String(devId),
        timeout,
        param,
      },
      { timeoutMs: Math.max(20000, timeout + 8000) }
    );

    const responseData = res.result?.responseData ?? res.result ?? {};
    if (responseData && typeof responseData.error_code === 'number' && responseData.error_code !== 0) {
      throw new Error(`设备透传返回错误 (error_code: ${responseData.error_code}): ${JSON.stringify(responseData)}`);
    }
    return responseData;
  }

  /**
   * Fetch all ports (pl table + optional ps live speed + port comments) for a switch.
   */
  async getDevicePorts(projectId, devId, { includeLiveStats = true, includeComments = true } = {}) {
    const send = (param) => this.passthrough(projectId, devId, param);
    const ports = await readSlpPorts(send);
    const portIds = ports.map((p) => p.id);

    // 2 & 3. Fetch port comments (cloud DB) in parallel with live stats port.ps (switch passthrough)
    const commentMap = new Map();
    const statsMap = new Map();

    const commentsTask = (includeComments && portIds.length > 0)
      ? this.apiPost('/tums/devConfig/v2/getPortInfoList', {
          projectId: String(projectId),
          deviceIndex: String(devId),
          portIdList: portIds,
        })
          .then((infoRes) => {
            const infoList = infoRes.result?.list || infoRes.result || [];
            if (Array.isArray(infoList)) {
              for (const item of infoList) {
                commentMap.set(String(item.portId), {
                  comment: item.portComment || '',
                  connectedDeviceType: item.connectedDeviceType ?? '',
                });
              }
            }
          })
          .catch(() => {})
      : Promise.resolve();

    const statsTask = (includeLiveStats && ports.length > 0)
      ? (async () => {
          try {
            const rows = await readSlpTable(send, 'port', 'ps', 10, ports.length);
            for (const [id, stats] of decodePortPsTable(rows)) statsMap.set(id, stats);
          } catch {
            // Non-fatal: live stats optional
          }
        })()
      : Promise.resolve();

    await Promise.all([commentsTask, statsTask]);

    return ports.map((p) => ({
      ...p,
      comment: commentMap.get(p.id)?.comment || '',
      connectedDeviceType: commentMap.get(p.id)?.connectedDeviceType ?? '',
      liveUpBps: statsMap.get(p.id)?.upBps ?? null,
      liveDownBps: statsMap.get(p.id)?.downBps ?? null,
    }));
  }

  /**
   * Fetch historical port uplink/downlink speed curve from TP-LINK Cloud stats API.
   * mode: 'hour' (1h) | 'halfday' (12h) | 'day' (24h) | 'week' (7d)
   * Raw upSpeed / downSpeed values are in KB/s.
   */
  async getPortSpeedSequence(projectId, devId, portId, mode = 'day') {
    const validModes = new Set(['hour', 'halfday', 'day', 'week']);
    const safeMode = validModes.has(mode) ? mode : 'day';
    const res = await this.apiPost('/tums/stats/v1/getDeviceInterfaceSpeedSequence', {
      projectId: String(projectId),
      devId: String(devId),
      mode: safeMode,
      ifName: String(portId),
    });

    const result = res.result || {};
    const toMs = (v) => {
      const n = Number(v || 0);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return n < 1e12 ? n * 1000 : n;
    };

    const durationMsMap = {
      hour: 60 * 60 * 1000,
      halfday: 12 * 60 * 60 * 1000,
      day: 24 * 60 * 60 * 1000,
      week: 7 * 24 * 60 * 60 * 1000,
    };

    const endTs = toMs(result.endTs) || Date.now();
    const startTs = endTs - durationMsMap[safeMode];
    const rawSeq = Array.isArray(result.sequences) ? result.sequences : [];

    const points = rawSeq
      .map((item) => ({
        ts: toMs(item.ts),
        upKBps: Number(item.upSpeed ?? 0),
        downKBps: Number(item.downSpeed ?? 0),
      }))
      .filter((p) => p.ts > 0)
      .sort((a, b) => a.ts - b.ts);

    let peakUpKBps = 0;
    let peakDownKBps = 0;
    let sumUp = 0;
    let sumDown = 0;
    for (const p of points) {
      if (p.upKBps > peakUpKBps) peakUpKBps = p.upKBps;
      if (p.downKBps > peakDownKBps) peakDownKBps = p.downKBps;
      sumUp += p.upKBps;
      sumDown += p.downKBps;
    }

    return {
      mode: safeMode,
      portId: String(portId),
      startTs,
      endTs,
      points,
      summary: {
        count: points.length,
        peakUpKBps: Number(peakUpKBps.toFixed(2)),
        peakDownKBps: Number(peakDownKBps.toFixed(2)),
        avgUpKBps: points.length ? Number((sumUp / points.length).toFixed(2)) : 0,
        avgDownKBps: points.length ? Number((sumDown / points.length).toFixed(2)) : 0,
      },
    };
  }

  switchOperations(projectId, devId) {
    return new SlpOperations(
      'cloudSlp',
      (param) => this.passthrough(projectId, devId, param),
      () => this.getDevicePorts(projectId, devId, { includeLiveStats: false, includeComments: false }),
    );
  }

  setPortRateLimits({ projectId, devId, ...request }) {
    return this.switchOperations(projectId, devId).setPortRateLimits(request);
  }

  getVlanConfig(projectId, devId) {
    return this.switchOperations(projectId, devId).getVlanConfig();
  }

  setVlanEnabled(projectId, devId, enabled) {
    return this.switchOperations(projectId, devId).setVlanEnabled(enabled);
  }

  upsertVlan(projectId, devId, entry) {
    return this.switchOperations(projectId, devId).upsertVlan(entry);
  }

  deleteVlans(projectId, devId, vids) {
    return this.switchOperations(projectId, devId).deleteVlans(vids);
  }

  setPortPvids(projectId, devId, pvidMap) {
    return this.switchOperations(projectId, devId).setPortPvids(pvidMap);
  }

  applyVlanSnapshot(projectId, devId, snapshot, options) {
    return this.switchOperations(projectId, devId).applyVlanSnapshot(snapshot, options);
  }
}
