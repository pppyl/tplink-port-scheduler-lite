import { EasySmartSwitchClient, tolerantHttpRequest } from './easySmartDriver.js';
import { SlpLocalSwitchClient } from './slpLocalDriver.js';

function normalizeBaseUrl(host) {
  let h = String(host || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(h)) h = `http://${h}`;
  return h;
}

/**
 * Probe local switch web endpoint to auto-detect TP-LINK Easy Smart (CGI/Rpm) vs SLP JSON.
 */
export async function detectSwitchProtocol(host) {
  const baseUrl = normalizeBaseUrl(host);
  try {
    const res = await tolerantHttpRequest(`${baseUrl}/`, { method: 'GET', timeoutMs: 8000 });
    // V1.0 / V2.0 Easy Smart switches respond with HTTP 401 Basic/Digest Auth right on /
    if (res.status === 401) {
      return 'easySmart';
    }
    const html = res.buffer.toString('utf8');
    if (/logon\.cgi|MainRpm\.htm|QosBandWidthControlRpm|submitForm|Top\.htm/i.test(html)) {
      return 'easySmart';
    }
    // Check if POST / accepts SLP JSON
    const probe = await tolerantHttpRequest(`${baseUrl}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'do', login: {} }),
      timeoutMs: 6000,
    }).catch(() => null);
    if (probe) {
      const txt = probe.buffer.toString('utf8').trim();
      if (txt.startsWith('{') && txt.includes('error_code')) {
        return 'slpLocal';
      }
    }
    return 'easySmart';
  } catch (err) {
    const detail = err.code ? `${err.code}: ${err.message}` : err.message;
    throw new Error(`无法连接 ${baseUrl} (${detail})，请确认电脑与交换机在同一局域网且 IP 正确`);
  }
}

export class LocalSwitchManager {
  constructor(getSwitchFn) {
    this.getSwitch = getSwitchFn;
    this.clients = new Map(); // switchId -> { signature, pending }
  }

  invalidate(switchId) {
    this.clients.delete(switchId);
  }

  async createClientForConfig(sw) {
    let protocol = sw.protocol;
    if (!protocol || protocol === 'auto') {
      protocol = await detectSwitchProtocol(sw.host);
    }
    const client = protocol === 'slpLocal'
      ? new SlpLocalSwitchClient(sw)
      : new EasySmartSwitchClient(sw);
    return { protocol, client };
  }

  async getClient(switchId) {
    const sw = this.getSwitch(switchId);
    if (!sw) throw new Error('交换机不存在或已被删除');
    const sig = JSON.stringify([sw.host, sw.username, sw.password, sw.protocol]);
    const cached = this.clients.get(switchId);
    if (cached && cached.signature === sig) {
      return cached.pending;
    }
    const pending = this.createClientForConfig(sw).then(({ client }) => client);
    this.clients.set(switchId, { signature: sig, pending });
    try {
      return await pending;
    } catch (err) {
      if (this.clients.get(switchId)?.pending === pending) this.clients.delete(switchId);
      throw err;
    }
  }

  async testAndInspect(swConfig) {
    const { protocol, client } = await this.createClientForConfig(swConfig);
    await client.login();
    const info = await client.getDeviceInfo();
    return { ...info, protocol };
  }
}
