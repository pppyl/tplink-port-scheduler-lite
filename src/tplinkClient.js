import crypto from 'node:crypto';
import {
  bitmaskToPortList,
  normalizeVlanEntry,
  buildSafeVlanCopyPlan,
} from './vlanUtils.js';

const BASE_URL = 'https://smbcloud.tp-link.com.cn';
const PASSTHROUGH_PATHS = new Set([
  '/tums/devConfig/v1/passthroughWithTimeout',
  '/tums/devConfig/v1/passthrough',
]);

// Error codes returned by TP-LINK SMB Cloud when session is expired / evicted
const AUTH_ERROR_CODES = new Set([-82402, -80125, -80102, -80103, -80126, 401]);

const SP_MAX_TO_MBPS = {
  '10M': 10,
  '100M': 100,
  '1000M': 1000,
  '2500M': 2500,
  '5000M': 5000,
  '10G': 10000,
};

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
      ingressMbps: Number((ingressKbps / 1000).toFixed(3)),
      egressMbps: Number((egressKbps / 1000).toFixed(3)),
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

/**
 * Collapse sorted port IDs into TP-LINK range format, e.g. [1,2,3,5] -> "1-3,5".
 */
export function formatPortArrToStr(portIds) {
  const nums = [...new Set(portIds.map((p) => Number(p)).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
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

/**
 * Convert Mb/s (0 = unlimited) to lowercase hex Kbps string expected by TP-LINK SLP.
 */
export function mbpsToHexKbps(mbps) {
  if (mbps === null || mbps === undefined || mbps === '' || Number(mbps) <= 0) {
    return '0';
  }
  const kbps = Math.round(Number(mbps) * 1000);
  if (!Number.isFinite(kbps) || kbps <= 0) return '0';
  return kbps.toString(16);
}

/**
 * TP-LINK SMB Cloud API client with cookie jar & automatic re-login.
 */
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
    // 1. Fetch port.pl page by page (10 per page, matching official web UI)
    const firstPage = await this.passthrough(projectId, devId, {
      method: 'get',
      port: { table: 'pl', para: { start: 0, end: 10 } },
    });

    const totalCount = Number(firstPage?.port?.count?.pl || 0);
    const allPlEntries = flattenTableEntries(firstPage?.port?.pl);

    // Fetch remaining pages if there are more ports
    if (totalCount > allPlEntries.length) {
      let pageStart = allPlEntries.length;
      while (pageStart < totalCount) {
        const pageEnd = Math.min(pageStart + 10, totalCount);
        const page = await this.passthrough(projectId, devId, {
          method: 'get',
          port: { table: 'pl', para: { start: pageStart, end: pageEnd } },
        });
        const pageEntries = flattenTableEntries(page?.port?.pl);
        if (pageEntries.length === 0) break;
        allPlEntries.push(...pageEntries);
        pageStart += Math.max(pageEntries.length, 10);
      }
    }

    // Deduplicate by port ID in case start/end is inclusive on some firmware
    const seen = new Set();
    const dedupPl = [];
    for (const entry of allPlEntries) {
      if (typeof entry !== 'string') continue;
      const portId = entry.split(';')[0];
      if (!seen.has(portId)) {
        seen.add(portId);
        dedupPl.push(entry);
      }
    }

    const ports = decodePortPlTable(dedupPl, 2.0);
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
            let start = 0;
            while (start < ports.length) {
              const end = Math.min(start + 10, ports.length);
              const psPage = await this.passthrough(projectId, devId, {
                method: 'get',
                port: { table: 'ps', para: { start, end } },
              });
              const pageMap = decodePortPsTable(psPage?.port?.ps);
              for (const [k, v] of pageMap.entries()) {
                statsMap.set(k, v);
              }
              if (pageMap.size === 0) break;
              start = end;
            }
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

  /**
   * Read-before-write port rate-limiting.
   * Preserves each port's existing enable, sp_dp, and poe config so nothing unrelated is altered.
   *
   * ingressConfig / egressConfig:
   *   { mode: 'limit', mbps: 614.4 } | { mode: 'unlimited' } | { mode: 'keep' }
   */
  async setPortRateLimits({ projectId, devId, portIds, ingressConfig, egressConfig }) {
    const normalizedIds = [...new Set(portIds.map((id) => String(id).trim()).filter(Boolean))];
    if (normalizedIds.length === 0) {
      throw new Error('未指定目标端口');
    }

    // Read current port table first (critical for preserving enable/sp_dp and validating sp_max)
    const currentPorts = await this.getDevicePorts(projectId, devId, {
      includeLiveStats: false,
      includeComments: false,
    });
    const portMap = new Map(currentPorts.map((p) => [p.id, p]));

    const changes = [];
    const groups = new Map();

    for (const portId of normalizedIds) {
      const current = portMap.get(portId);
      if (!current) {
        throw new Error(`设备上未找到端口 ${portId}`);
      }

      let nextIngress = current.ingressMbps;
      if (ingressConfig?.mode === 'unlimited') {
        nextIngress = 0;
      } else if (ingressConfig?.mode === 'limit') {
        const val = Number(ingressConfig.mbps);
        if (!Number.isFinite(val) || val < 0) {
          throw new Error(`端口 ${portId} 入口限速值无效: ${ingressConfig.mbps}`);
        }
        if (val > current.maxMbps) {
          throw new Error(`端口 ${portId} 入口限速 ${val} Mb/s 超过端口最大速率 ${current.maxMbps} Mb/s`);
        }
        nextIngress = Number(val.toFixed(3));
      }

      let nextEgress = current.egressMbps;
      if (egressConfig?.mode === 'unlimited') {
        nextEgress = 0;
      } else if (egressConfig?.mode === 'limit') {
        const val = Number(egressConfig.mbps);
        if (!Number.isFinite(val) || val < 0) {
          throw new Error(`端口 ${portId} 出口限速值无效: ${egressConfig.mbps}`);
        }
        if (val > current.maxMbps) {
          throw new Error(`端口 ${portId} 出口限速 ${val} Mb/s 超过端口最大速率 ${current.maxMbps} Mb/s`);
        }
        nextEgress = Number(val.toFixed(3));
      }

      const para = {
        enable: current.enable,
        sp_dp: current.spDp,
        ingress_bandwidth: mbpsToHexKbps(nextIngress),
        egress_bandwidth: mbpsToHexKbps(nextEgress),
      };

      // Preserve PoE fields only if switch port supports PoE
      if (current.poeState && current.poeState !== 'nonsupport') {
        para.poe_state = current.poeState;
        para.poe_limit = Math.round((current.poeLimit || 0) * 10);
      }

      const groupKey = JSON.stringify(para);
      if (!groups.has(groupKey)) {
        groups.set(groupKey, { para, portIds: [] });
      }
      groups.get(groupKey).portIds.push(portId);

      changes.push({
        portId,
        previousIngressMbps: current.ingressMbps,
        previousEgressMbps: current.egressMbps,
        targetIngressMbps: nextIngress,
        targetEgressMbps: nextEgress,
        ingressHex: para.ingress_bandwidth,
        egressHex: para.egress_bandwidth,
      });
    }

    // Execute batched passthrough writes grouped by identical para
    const responses = [];
    for (const { para, portIds: groupPortIds } of groups.values()) {
      const idStr = formatPortArrToStr(groupPortIds);
      const res = await this.passthrough(projectId, devId, {
        method: 'set',
        port: {
          table: 'pl',
          filter: [{ id: idStr }],
          para,
        },
      });
      responses.push({ ports: idStr, para, response: res });
    }

    return {
      appliedCount: changes.length,
      changes,
      responses,
    };
  }

  // ---------- 802.1Q VLAN & PVID Support (Cloud SLP) ----------

  async getVlanConfig(projectId, devId) {
    const [ports, modeRes] = await Promise.all([
      this.getDevicePorts(projectId, devId, { includeLiveStats: false, includeComments: false }),
      this.passthrough(projectId, devId, {
        method: 'get',
        vlan: { name: 'vlan_mode' },
      }),
    ]);

    const mode = modeRes?.vlan?.vlan_mode?.mode || 'port_vlan';
    const enabled = mode === '802.1q_vlan';
    const portCount = ports.length || 24;
    const pvids = {};
    for (const p of ports) {
      pvids[String(p.portNumber)] = Number(p.pvid || 1) || 1;
    }

    const vlans = [];
    if (enabled) {
      const qRes = await this.passthrough(projectId, devId, {
        method: 'get',
        vlan: { table: 'q', para: { start: 0, end: 100 } },
      });
      const total = Number(qRes?.vlan?.count?.q || 0);
      const entries = flattenTableEntries(qRes?.vlan?.q);

      let cursor = entries.length;
      while (cursor < total) {
        const page = await this.passthrough(projectId, devId, {
          method: 'get',
          vlan: { table: 'q', para: { start: cursor, end: Math.min(cursor + 100, total) } },
        });
        const more = flattenTableEntries(page?.vlan?.q);
        if (more.length === 0) break;
        entries.push(...more);
        cursor += more.length;
      }

      const seen = new Set();
      for (const raw of entries) {
        if (typeof raw !== 'string' || !raw.includes(';')) continue;
        const [vname, vidStr, untagMask, tagMask] = raw.split(';');
        const vid = Number(vidStr);
        if (!Number.isInteger(vid) || seen.has(vid)) continue;
        seen.add(vid);
        const untaggedPorts = bitmaskToPortList(untagMask, portCount);
        const taggedPorts = bitmaskToPortList(tagMask, portCount);
        const memberPorts = [...new Set([...untaggedPorts, ...taggedPorts])].sort((a, b) => a - b);
        vlans.push({
          vid,
          name: vname || (vid === 1 ? 'Default' : ''),
          untaggedPorts,
          taggedPorts,
          memberPorts,
          untaggedStr: formatPortArrToStr(untaggedPorts),
          taggedStr: formatPortArrToStr(taggedPorts),
          memberStr: formatPortArrToStr(memberPorts),
        });
      }
      vlans.sort((a, b) => a.vid - b.vid);
    }

    return {
      protocol: 'cloudSlp',
      mode,
      enabled,
      portCount,
      maxVlans: 32,
      vlans,
      pvids,
    };
  }

  async setVlanEnabled(projectId, devId, enabled) {
    const mode = enabled ? '802.1q_vlan' : 'port_vlan';
    await this.passthrough(projectId, devId, {
      method: 'set',
      vlan: { vlan_mode: { mode } },
    });
    return this.getVlanConfig(projectId, devId);
  }

  async upsertVlan(
    projectId,
    devId,
    { vid, name = '', untaggedPorts = [], taggedPorts = [], setPvidForUntagged = false, removeFromVlan1 = false }
  ) {
    const current = await this.getVlanConfig(projectId, devId);
    if (!current.enabled) {
      throw new Error('请先启用 802.1Q VLAN 后再配置 VLAN 条目');
    }
    const entry = normalizeVlanEntry({ vid, name, untaggedPorts, taggedPorts }, current.portCount);
    if (entry.vid !== 1 && entry.memberPorts.length === 0) {
      throw new Error('请至少选择一个 Untagged 或 Tagged 端口');
    }

    const exists = current.vlans.some((v) => v.vid === entry.vid);
    const body = {
      na: entry.name,
      vid: String(entry.vid),
      up: formatPortArrToStr(entry.untaggedPorts),
      tp: formatPortArrToStr(entry.taggedPorts),
    };

    if (exists) {
      await this.passthrough(projectId, devId, {
        method: 'set',
        vlan: { [`q_${entry.vid}`]: body },
      });
    } else {
      await this.passthrough(projectId, devId, {
        method: 'add',
        vlan: { table: 'q', para: body },
      });
    }

    // Determine which untagged ports need PVID updated (required before removing from VLAN 1 if PVID=1)
    const pvidMap = {};
    if (entry.vid !== 1 && entry.untaggedPorts.length > 0) {
      for (const p of entry.untaggedPorts) {
        const curPvid = Number(current.pvids?.[String(p)] ?? 1);
        if (setPvidForUntagged || (removeFromVlan1 && curPvid === 1)) {
          pvidMap[String(p)] = entry.vid;
        }
      }
    } else if (setPvidForUntagged && entry.untaggedPorts.length > 0) {
      for (const p of entry.untaggedPorts) pvidMap[String(p)] = entry.vid;
    }

    if (Object.keys(pvidMap).length > 0) {
      await this.setPortPvids(projectId, devId, pvidMap);
    }

    // Automatically remove newly assigned untagged ports from default VLAN 1
    if (removeFromVlan1 && entry.vid !== 1 && entry.untaggedPorts.length > 0) {
      const vlan1 = current.vlans.find((v) => v.vid === 1);
      if (vlan1) {
        const removeSet = new Set(entry.untaggedPorts);
        const nextV1Untag = (vlan1.untaggedPorts || []).filter((p) => !removeSet.has(p));
        const nextV1Tag = (vlan1.taggedPorts || []).filter((p) => !removeSet.has(p));
        const changed =
          nextV1Untag.length !== (vlan1.untaggedPorts || []).length ||
          nextV1Tag.length !== (vlan1.taggedPorts || []).length;
        if (changed) {
          await this.passthrough(projectId, devId, {
            method: 'set',
            vlan: {
              q_1: {
                na: vlan1.name || 'Default',
                vid: '1',
                up: formatPortArrToStr(nextV1Untag),
                tp: formatPortArrToStr(nextV1Tag),
              },
            },
          });
        }
      }
    }

    return this.getVlanConfig(projectId, devId);
  }

  async deleteVlans(projectId, devId, vids) {
    const filter = [
      ...new Set(
        (vids || [])
          .map((v) => Number(v))
          .filter((v) => Number.isInteger(v) && v >= 2 && v <= 4094)
      ),
    ].map((v) => ({ vid: String(v) }));
    if (filter.length === 0) {
      throw new Error('请选择要删除的 VLAN（默认 VLAN 1 不能删除）');
    }
    await this.passthrough(projectId, devId, {
      method: 'delete',
      vlan: { table: 'q', filter },
    });
    return this.getVlanConfig(projectId, devId);
  }

  async setPortPvids(projectId, devId, pvidMap) {
    const currentPorts = await this.getDevicePorts(projectId, devId, {
      includeLiveStats: false,
      includeComments: false,
    });
    const portMap = new Map(currentPorts.map((p) => [p.id, p]));
    const groups = new Map();

    for (const [portKey, vidVal] of Object.entries(pvidMap || {})) {
      const portId = String(portKey).trim();
      const current = portMap.get(portId);
      if (!current) continue;
      const vid = Number(vidVal);
      if (!Number.isInteger(vid) || vid < 1 || vid > 4094) {
        throw new Error(`端口 ${portId} 的 PVID 无效: ${vidVal}`);
      }
      const para = {
        enable: current.enable,
        sp_dp: current.spDp,
        ingress_bandwidth: mbpsToHexKbps(current.ingressMbps),
        egress_bandwidth: mbpsToHexKbps(current.egressMbps),
        pvid: String(vid),
      };
      if (current.poeState && current.poeState !== 'nonsupport') {
        para.poe_state = current.poeState;
        para.poe_limit = Math.round((current.poeLimit || 0) * 10);
      }
      const key = JSON.stringify(para);
      if (!groups.has(key)) groups.set(key, { para, portIds: [] });
      groups.get(key).portIds.push(portId);
    }

    for (const { para, portIds } of groups.values()) {
      await this.passthrough(projectId, devId, {
        method: 'set',
        port: {
          table: 'pl',
          filter: [{ id: formatPortArrToStr(portIds) }],
          para,
        },
      });
    }
    return this.getVlanConfig(projectId, devId);
  }

  async applyVlanSnapshot(projectId, devId, snapshot, { overwriteExtra = true } = {}) {
    let current = await this.getVlanConfig(projectId, devId);
    const plan = buildSafeVlanCopyPlan(snapshot, current.portCount);
    const steps = [];

    if (!plan.enabled) {
      if (current.enabled) {
        current = await this.setVlanEnabled(projectId, devId, false);
        steps.push('已关闭 802.1Q VLAN');
      } else {
        steps.push('802.1Q VLAN 已处于关闭状态');
      }
      return { vlan: current, warnings: plan.warnings, steps };
    }

    if (!current.enabled) {
      current = await this.setVlanEnabled(projectId, devId, true);
      steps.push('已开启 802.1Q VLAN');
    }

    for (const v of plan.nonDefaultVlans) {
      await this.upsertVlan(projectId, devId, v);
    }
    if (plan.nonDefaultVlans.length > 0) {
      steps.push(`已写入 ${plan.nonDefaultVlans.length} 个自定义 VLAN`);
    }

    if (Object.keys(plan.pvids).length > 0) {
      await this.setPortPvids(projectId, devId, plan.pvids);
      steps.push(`已同步 ${Object.keys(plan.pvids).length} 个端口的 PVID`);
    }

    if (plan.defaultVlan) {
      await this.upsertVlan(projectId, devId, plan.defaultVlan);
      steps.push('已更新默认 VLAN 1 成员端口');
    }

    if (overwriteExtra) {
      const targetVids = new Set([1, ...plan.nonDefaultVlans.map((v) => v.vid)]);
      const afterState = await this.getVlanConfig(projectId, devId);
      const extraVids = afterState.vlans
        .map((v) => v.vid)
        .filter((vid) => vid !== 1 && !targetVids.has(vid));
      if (extraVids.length > 0) {
        await this.deleteVlans(projectId, devId, extraVids);
        steps.push(`已清理多余 VLAN: ${extraVids.join(', ')}`);
      }
    }

    const finalVlan = await this.getVlanConfig(projectId, devId);
    return { vlan: finalVlan, warnings: plan.warnings, steps };
  }
}
