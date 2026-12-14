/**
 * TP-LINK Newer Local SLP JSON-RPC Switch Driver
 * Supports newer TP-LINK switches whose local web admin uses /stok=<token>/ds JSON API
 * (e.g. TL-SH1xxx / TL-ST1xxx / TL-SE2xxx / newer TL-SG2xxx local SLP web).
 * Includes full port rate-limit and 802.1Q VLAN / PVID management.
 */
import { SlpOperations } from './slpOperations.js';
import { readSlpPorts } from './slpTables.js';

const SLP_SHORT_KEY = 'RDpbLfCPsJZ7fiv';
const SLP_DICT =
  'yLwVl0zKqws7LgKPRQ84Mdt708T1qQ3Ha7xv3H7NyU84p21BriUWBU43odz3iP4rBL3cD02KZciXTysVXiV8ngg6vL48rPJyAUw0HurW20xqxv9aYb4M9wK1Ae0wlro510qXeU07kV57fQMc8L6aLgMLwygtc0F10a0Dg70TOoouyFhdysuRMO51yY5ZlOZZLEal1h0t9YQW0Ko7oBwmCAHoic4HYbUyVeU3sfQ1xtXcPcf1aT303wAQhv66qzW';

function normalizeBaseUrl(host) {
  let h = String(host || '').trim().replace(/\/+$/, '');
  if (!h) throw new Error('交换机地址不能为空');
  if (!/^https?:\/\//i.test(h)) h = `http://${h}`;
  return h;
}

export function slpEncryptPassword(password, shortKey = SLP_SHORT_KEY, dict = SLP_DICT) {
  const pwd = String(password || '');
  const len = Math.max(shortKey.length, pwd.length);
  const dictLen = dict.length;
  let out = '';
  for (let i = 0; i < len; i++) {
    const a = i < shortKey.length ? shortKey.charCodeAt(i) : 187;
    const b = i < pwd.length ? pwd.charCodeAt(i) : 187;
    out += dict.charAt((a ^ b) % dictLen);
  }
  return out;
}

export class SlpLocalSwitchClient {
  constructor(switchConfig) {
    this.baseUrl = normalizeBaseUrl(switchConfig.host);
    this.username = String(switchConfig.username || 'admin');
    this.password = String(switchConfig.password || '');
    this.stok = null;
  }

  async postJson(path, body, timeoutMs = 12000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          'Origin': this.baseUrl,
          'Referer': `${this.baseUrl}/`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(`SLP 接口返回非 JSON 内容 (HTTP ${res.status})`);
      }
      return { status: res.status, data };
    } catch (err) {
      if (err.name === 'AbortError') throw new Error(`连接本地交换机 ${this.baseUrl} 超时`);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async login() {
    this.stok = null;
    const encrypted = slpEncryptPassword(this.password);
    let { status, data } = await this.postJson('/', {
      method: 'do',
      login: { username: this.username, password: encrypted },
    });

    if (data?.error_code !== 0) {
      const retry = await this.postJson('/', {
        method: 'do',
        login: { password: encrypted },
      });
      status = retry.status;
      data = retry.data;
    }

    if (status !== 200 || data?.error_code !== 0 || !data?.stok) {
      throw new Error(`SLP 本地登录失败 (error_code: ${data?.error_code ?? status})`);
    }
    this.stok = data.stok;
    return true;
  }

  async ds(param) {
    if (!this.stok) await this.login();
    let { status, data } = await this.postJson(`/stok=${encodeURIComponent(this.stok)}/ds`, param);
    if (status === 401 || data?.error_code === -40401) {
      await this.login();
      ({ status, data } = await this.postJson(`/stok=${encodeURIComponent(this.stok)}/ds`, param));
    }
    if (status !== 200 || (typeof data?.error_code === 'number' && data.error_code !== 0)) {
      throw new Error(`SLP 设备返回错误 (error_code: ${data?.error_code ?? status})`);
    }
    return data;
  }

  async getDeviceInfo() {
    const info = await this.ds({ method: 'get', device_info: { name: 'info' } }).catch(() => ({}));
    const d = info?.device_info?.info || {};
    const { ports } = await this.getPorts();
    return {
      protocol: 'slpLocal',
      deviceModel: d.device_model || d.model || 'TP-LINK SLP Switch',
      deviceDescription: d.device_name || d.alias || '',
      mac: d.mac || '',
      ip: this.baseUrl.replace(/^https?:\/\//, '').split(':')[0],
      firmwareVer: d.sw_version || d.firmware_ver || '',
      hardwareVer: d.hw_version || d.hardware_ver || '',
      portCount: ports.length || 24,
    };
  }

  async getPorts() {
    const ports = await readSlpPorts((param) => this.ds(param));
    return { ports: ports.map((p) => ({ ...p, liveUpBps: null, liveDownBps: null, comment: '' })) };
  }

  switchOperations() {
    return new SlpOperations('slpLocal', (param) => this.ds(param), async () => (await this.getPorts()).ports);
  }

  async setPortRateLimits(request) {
    const { appliedCount, changes } = await this.switchOperations().setPortRateLimits(request);
    return { appliedCount, changes };
  }

  getVlanConfig() {
    return this.switchOperations().getVlanConfig();
  }

  setVlanEnabled(enabled) {
    return this.switchOperations().setVlanEnabled(enabled);
  }

  upsertVlan(entry) {
    return this.switchOperations().upsertVlan(entry);
  }

  deleteVlans(vids) {
    return this.switchOperations().deleteVlans(vids);
  }

  setPortPvids(pvidMap) {
    return this.switchOperations().setPortPvids(pvidMap);
  }

  applyVlanSnapshot(snapshot, options) {
    return this.switchOperations().applyVlanSnapshot(snapshot, options);
  }
}
