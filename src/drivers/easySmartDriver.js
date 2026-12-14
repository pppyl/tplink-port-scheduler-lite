import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import {
  bitmaskToPortList,
  portListToUint32Mask,
  formatPortArrToStr,
  normalizeVlanEntry,
  buildSafeVlanCopyPlan,
} from '../vlanUtils.js';

/**
 * TP-LINK Easy Smart / Smart Switch Local Web Driver
 * Supports classic *Rpm.htm + *.cgi local admin UIs:
 * TL-SG2024D (local mode), TL-SG105E, TL-SG108E, TL-SG1016DE, TL-SG1024DE,
 * TL-SG1210PE, TL-SG1218PE, TL-SG1226PE, TL-SG2008D, etc.
 *
 * Uses node:http with insecureHTTPParser + Connection: close (no keep-alive pooling)
 * because TP-LINK embedded HTTP/1.0 switch servers drop concurrent/keep-alive sockets
 * and emit non-RFC-strict headers that Node 22 undici fetch() rejects.
 */

export function tolerantHttpRequest(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 12000 } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const isHttps = parsed.protocol === 'https:';
    const lib = isHttps ? https : http;

    const bodyBuf = body != null ? Buffer.from(body, 'utf8') : null;
    const reqHeaders = {
      'Host': parsed.host,
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Connection': 'close',
      ...headers,
    };
    if (bodyBuf) {
      reqHeaders['Content-Length'] = String(bodyBuf.length);
    }

    const req = lib.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: reqHeaders,
        agent: false,
        insecureHTTPParser: true,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            setCookies: Array.isArray(res.headers['set-cookie'])
              ? res.headers['set-cookie']
              : res.headers['set-cookie']
              ? [res.headers['set-cookie']]
              : [],
            location: res.headers.location || '',
            buffer: Buffer.concat(chunks),
          });
        });
        res.on('error', (err) => {
          // Some embedded HTTP/1.0 switches send RST immediately after response bytes
          if (chunks.length > 0) {
            resolve({
              status: res.statusCode || 200,
              headers: res.headers,
              setCookies: Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'] : [],
              location: res.headers.location || '',
              buffer: Buffer.concat(chunks),
            });
          } else {
            reject(err);
          }
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`连接超时 (${timeoutMs / 1000}秒)`));
    });
    req.on('error', (err) => reject(err));

    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

const SPD_CFG_MAP = {
  0: 'off',
  1: 'auto',
  2: '10MH',
  3: '10MF',
  4: '100MH',
  5: '100MF',
  6: '1000MF',
};

const SPD_ACT_MAP = {
  0: { status: 'off', speed: 'none', duplex: 'half' },
  1: { status: 'off', speed: 'none', duplex: 'half' },
  2: { status: 'on', speed: '10M', duplex: 'half' },
  3: { status: 'on', speed: '10M', duplex: 'full' },
  4: { status: 'on', speed: '100M', duplex: 'half' },
  5: { status: 'on', speed: '100M', duplex: 'full' },
  6: { status: 'on', speed: '1000M', duplex: 'full' },
};

function normalizeBaseUrl(host) {
  let h = String(host || '').trim().replace(/\/+$/, '');
  if (!h) throw new Error('交换机地址不能为空');
  if (!/^https?:\/\//i.test(h)) {
    h = `http://${h}`;
  }
  return h;
}

function decodeHtmlResponse(buffer, contentType = '') {
  const lower = String(contentType || '').toLowerCase();
  if (lower.includes('gb2312') || lower.includes('gbk') || lower.includes('gb18030')) {
    try {
      return new TextDecoder('gbk').decode(buffer);
    } catch {
      // fall through to utf-8
    }
  }
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  // Some TP-LINK firmwares omit charset header and use gb2312 meta tag
  if (utf8.includes('\uFFFD') && /charset\s*=\s*gb(2312|k|18030)/i.test(utf8)) {
    try {
      return new TextDecoder('gbk').decode(buffer);
    } catch {
      return utf8;
    }
  }
  return utf8;
}

function extractJsNumber(html, varNames) {
  for (const name of varNames) {
    const re = new RegExp(`(?:var\\s+)?${name}\\s*=\\s*(\\d+)`);
    const m = html.match(re);
    if (m) return Number(m[1]);
  }
  return null;
}

function extractJsNumberArray(html, varNames) {
  for (const name of varNames) {
    const re = new RegExp(`(?:var\\s+)?${name}\\s*=\\s*(?:new\\s+Array\\s*\\(|\\[)([\\s\\S]*?)(?:\\)|\\])`);
    const m = html.match(re);
    if (m) {
      const nums = m[1].match(/-?\d+(?:\.\d+)?/g);
      if (nums && nums.length > 0) {
        return nums.map(Number);
      }
    }
  }
  return null;
}

function extractObjectScalar(html, objectName, fieldName) {
  const objRe = new RegExp(`(?:var\\s+)?${objectName}\\s*=\\s*\\{([\\s\\S]*?)\\};`);
  const objMatch = html.match(objRe);
  if (!objMatch) return null;
  const fieldRe = new RegExp(`(?:^|[,{\\s])${fieldName}\\s*:\\s*(0x[0-9a-fA-F]+|-?\\d+(?:\\.\\d+)?)`);
  const fieldMatch = objMatch[1].match(fieldRe);
  if (!fieldMatch) return null;
  return Number(fieldMatch[1]);
}

function extractObjectFieldArray(html, objectName, fieldName) {
  const objRe = new RegExp(`(?:var\\s+)?${objectName}\\s*=\\s*\\{([\\s\\S]*?)\\};`);
  const objMatch = html.match(objRe);
  if (!objMatch) return null;
  const fieldRe = new RegExp(`${fieldName}\\s*:\\s*\\[([\\s\\S]*?)\\]`);
  const fieldMatch = objMatch[1].match(fieldRe);
  if (!fieldMatch) return null;
  const items = [];
  const raw = fieldMatch[1];
  const tokenRe = /"([^"]*)"|'([^']*)'|(0x[0-9a-fA-F]+)|(-?\d+(?:\.\d+)?)/g;
  let tok;
  while ((tok = tokenRe.exec(raw)) !== null) {
    if (tok[1] !== undefined) items.push(tok[1]);
    else if (tok[2] !== undefined) items.push(tok[2]);
    else if (tok[3] !== undefined) items.push(Number(tok[3]));
    else if (tok[4] !== undefined) items.push(Number(tok[4]));
  }
  return items;
}

function extractAttr(tag, attrName) {
  if (!tag) return '';
  const re = new RegExp(`(?:^|\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = tag.match(re);
  if (!m) return '';
  return (m[1] ?? m[2] ?? m[3] ?? '').trim();
}

/**
 * Inspect QosBandWidthControlRpm.htm to detect exact form action, method, submit field name,
 * and port checkbox naming pattern (e.g. sel_1=1 vs portid=1).
 * Handles both quoted (V4.0) and unquoted (V1.0 minified) HTML attributes.
 */
export function parseBandwidthPageMeta(html) {
  const formMatch = html.match(/<form[^>]*name=["']?qos_bandwidth_set["']?[^>]*>/i)
    || html.match(/<form[^>]*action=["']?[^"'>\s]*qos_bandwidth[^"'>\s]*["']?[^>]*>/i);
  const formTag = formMatch ? formMatch[0] : '';

  const actionAttr = extractAttr(formTag, 'action');
  const methodAttr = extractAttr(formTag, 'method');

  const submitMatch = html.match(/<input[^>]*type=["']?submit["']?[^>]*>/i);
  const submitTag = submitMatch ? submitMatch[0] : '';
  const submitNameAttr = extractAttr(submitTag, 'name');
  const submitValAttr = extractAttr(submitTag, 'value');

  // Detect port checkbox pattern from inline JS or static HTML
  let checkboxMode = 'sel_N'; // sel_1=1
  let checkboxName = 'sel_';
  let checkboxValue = '1';

  const portCheckboxMatch = html.match(/<input[^>]*type=["']?checkbox["']?[^>]*id=["']?sel_[^"'>]*["']?[^>]*>/i)
    || html.match(/name=["']?(sel_|portid|chk_port|port_)[+'"\d\w]*["']?[^>]*id=["']?sel_/i)
    || html.match(/id=["']?sel_[^"'>]*["']?[^>]*name=["']?([^"'\s>]+)["']?/i);

  if (portCheckboxMatch) {
    const snippet = portCheckboxMatch[0];
    if (/name\s*=\s*["']?portid["']?/i.test(snippet)) {
      checkboxMode = 'multi_portid';
      checkboxName = 'portid';
    } else if (/name\s*=\s*["']?sel_port["']?/i.test(snippet)) {
      checkboxMode = 'multi_portid';
      checkboxName = 'sel_port';
    } else {
      const namePrefix = snippet.match(/name\s*=\s*["']?([a-zA-Z]+_)/i);
      if (namePrefix) checkboxName = namePrefix[1];
      const valAttr = extractAttr(snippet, 'value');
      if (valAttr && !valAttr.includes('+')) {
        checkboxValue = valAttr;
      }
    }
  }

  // Detect ingress / egress rate input names dynamically (usually igrRate / egrRate)
  const igrMatch = html.match(/<input[^>]*name=["']?([^"'\s>]*igr[^"'\s>]*|[^"'\s>]*ingress[^"'\s>]*)["']?[^>]*>/i);
  const egrMatch = html.match(/<input[^>]*name=["']?([^"'\s>]*egr[^"'\s>]*|[^"'\s>]*egress[^"'\s>]*)["']?[^>]*>/i);

  return {
    action: actionAttr ? actionAttr.replace(/^\//, '') : 'qos_bandwidth_set.cgi',
    method: (methodAttr || 'POST').toUpperCase(),
    submitName: submitNameAttr || 'applay',
    submitValue: submitValAttr || '应用',
    igrField: igrMatch ? igrMatch[1] : 'igrRate',
    egrField: egrMatch ? egrMatch[1] : 'egrRate',
    checkboxMode,
    checkboxName,
    checkboxValue,
  };
}

function buildDigestHeader({ username, password, method, uri, wwwAuthenticate }) {
  const getParam = (key) => {
    const m = wwwAuthenticate.match(new RegExp(`${key}="([^"]+)"`, 'i'))
      || wwwAuthenticate.match(new RegExp(`${key}=([^,\\s]+)`, 'i'));
    return m ? m[1] : '';
  };
  const realm = getParam('realm');
  const nonce = getParam('nonce');
  const qop = getParam('qop');
  const opaque = getParam('opaque');
  const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

  const ha1 = md5(`${username}:${realm}:${password}`);
  const ha2 = md5(`${method}:${uri}`);
  let response;
  let extra = '';
  if (qop && qop.toLowerCase().includes('auth')) {
    const nc = '00000001';
    const cnonce = crypto.randomBytes(8).toString('hex');
    response = md5(`${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`);
    extra = `, qop=auth, nc=${nc}, cnonce="${cnonce}"`;
  } else {
    response = md5(`${ha1}:${nonce}:${ha2}`);
  }
  const opaquePart = opaque ? `, opaque="${opaque}"` : '';
  return `Digest username="${username}", realm="${realm}", nonce="${nonce}", uri="${uri}", response="${response}"${extra}${opaquePart}`;
}

export class EasySmartSwitchClient {
  constructor(switchConfig) {
    this.baseUrl = normalizeBaseUrl(switchConfig.host);
    this.username = String(switchConfig.username || 'admin');
    this.password = String(switchConfig.password || '');
    this.cookies = new Map();
    this.authMode = null; // 'basic' | 'digest' | 'form'
    this.digestChallenge = null;
    this.loggedIn = false;
  }

  getBasicAuthHeader() {
    return `Basic ${Buffer.from(`${this.username}:${this.password}`).toString('base64')}`;
  }

  getCookieHeader() {
    const pairs = [];
    for (const [k, v] of this.cookies.entries()) {
      pairs.push(`${k}=${v}`);
    }
    return pairs.join('; ');
  }

  ingestCookies(setCookies = []) {
    for (const raw of setCookies) {
      const first = String(raw).split(';')[0];
      const idx = first.indexOf('=');
      if (idx <= 0) continue;
      const k = first.slice(0, idx).trim();
      const v = first.slice(idx + 1).trim();
      if (!v || /max-age=0/i.test(raw)) this.cookies.delete(k);
      else this.cookies.set(k, v);
    }
  }

  async request(path, { method = 'GET', body = null, headers = {}, timeoutMs = 12000, skipAuthHeader = false } = {}) {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    const url = `${this.baseUrl}${cleanPath}`;
    const reqHeaders = {
      'Referer': `${this.baseUrl}/`,
      ...headers,
    };
    const cookieStr = this.getCookieHeader();
    if (cookieStr) reqHeaders['Cookie'] = cookieStr;

    if (!skipAuthHeader) {
      if (this.authMode === 'basic') {
        reqHeaders['Authorization'] = this.getBasicAuthHeader();
      } else if (this.authMode === 'cookieBasic') {
        const basicCookie = `Authorization=${encodeURIComponent(this.getBasicAuthHeader())}`;
        reqHeaders['Cookie'] = reqHeaders['Cookie'] ? `${reqHeaders['Cookie']}; ${basicCookie}` : basicCookie;
      } else if (this.authMode === 'digest' && this.digestChallenge) {
        reqHeaders['Authorization'] = buildDigestHeader({
          username: this.username,
          password: this.password,
          method,
          uri: cleanPath,
          wwwAuthenticate: this.digestChallenge,
        });
      }
    }

    try {
      const res = await tolerantHttpRequest(url, {
        method,
        headers: reqHeaders,
        body,
        timeoutMs,
      });
      this.ingestCookies(res.setCookies);
      const text = decodeHtmlResponse(res.buffer, res.headers['content-type'] || '');
      return {
        status: res.status,
        headers: res.headers,
        location: res.location,
        text,
      };
    } catch (err) {
      const detail = err.code ? `${err.code}: ${err.message}` : err.message;
      throw new Error(`无法连接本地交换机 ${this.baseUrl} (${detail})`);
    }
  }

  isLoginPage(html) {
    if (!html) return false;
    // Never treat an authenticated data page as a login page
    if (/\bbcInfo\b|\binfo_ds\b|\ball_info\b|\bqvlan_ds\b|\bpvid_ds\b|<frameset\b/i.test(html)) {
      return false;
    }
    const logonInfo = extractJsNumberArray(html, ['logonInfo']);
    if (logonInfo && logonInfo[0] === 0) {
      return false;
    }
    return (
      /action=["']?\/?logon\.cgi["']?/i.test(html) ||
      /name=["']?submitForm["']?/i.test(html) ||
      (/id=["']?username["']?/i.test(html) && /id=["']?password["']?/i.test(html))
    );
  }

  async login() {
    this.cookies.clear();
    this.authMode = null;
    this.digestChallenge = null;

    const canReadBandwidthPage = async () => {
      const check = await this.request('/QosBandWidthControlRpm.htm', {
        method: 'GET',
        headers: { 'Referer': `${this.baseUrl}/` },
      });
      return {
        ok: check.status === 200 && !this.isLoginPage(check.text) && /\bbcInfo\b|\bbc_info\b|qos_bandwidth_set/i.test(check.text),
        res: check,
      };
    };

    const tryFormLogin = async () => {
      this.authMode = 'form';
      const attempts = [
        { username: this.username, password: this.password, logon: '登录', referer: `${this.baseUrl}/` },
        { username: this.username, password: this.password, cpassword: '', logon: 'Login', referer: `${this.baseUrl}/Logout.htm` },
      ];

      let lastStatus = null;
      let lastLogonInfo = null;
      let lastWwwAuth = '';

      for (const att of attempts) {
        const form = new URLSearchParams();
        form.set('username', att.username);
        form.set('password', att.password);
        if (att.cpassword !== undefined) form.set('cpassword', att.cpassword);
        form.set('logon', att.logon);

        const res = await this.request('/logon.cgi', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Origin': this.baseUrl,
            'Referer': att.referer,
          },
          body: form.toString(),
        });

        lastStatus = res.status;
        lastWwwAuth = String(res.headers['www-authenticate'] || lastWwwAuth || '');
        const li = extractJsNumberArray(res.text, ['logonInfo']);
        if (li) lastLogonInfo = li;
        if (li && li[0] === 2) {
          throw new Error('交换机提示已有其他管理员登录，请先退出其他浏览器上的交换机后台');
        }

        const verify = await canReadBandwidthPage();
        if (verify.ok) {
          return { ok: true, lastStatus, lastLogonInfo, lastWwwAuth };
        }
      }
      return { ok: false, lastStatus, lastLogonInfo, lastWwwAuth };
    };

    const tryHttpAuth = async (wwwAuthHeader = '') => {
      const modesToTry = /^digest\b/i.test(wwwAuthHeader)
        ? ['digest', 'basic', 'cookieBasic']
        : ['basic', 'cookieBasic', 'digest'];

      for (const mode of modesToTry) {
        if (mode === 'digest' && !wwwAuthHeader) continue;
        this.authMode = mode;
        if (mode === 'digest') this.digestChallenge = wwwAuthHeader;

        // First try bandwidth page directly (some V1 switches accept Basic directly on sub-pages)
        const directCheck = await canReadBandwidthPage();
        if (directCheck.ok) return { ok: true };

        // Then try unlocking root / first and re-checking bandwidth page
        const rootAuth = await this.request('/', { method: 'GET' });
        if (rootAuth.status !== 401) {
          const afterRoot = await canReadBandwidthPage();
          if (afterRoot.ok) return { ok: true };
        }
      }
      return { ok: false };
    };

    // Step 1: Probe root / without auth headers
    const probe = await this.request('/', { method: 'GET', skipAuthHeader: true });
    let wwwAuth = String(probe.headers['www-authenticate'] || '');

    // Case A: Already authenticated (IP session active on LAN or via tunnel host)
    if (probe.status === 200 && !this.isLoginPage(probe.text)) {
      const bwCheck = await canReadBandwidthPage();
      if (bwCheck.ok) {
        this.authMode = 'session';
        this.loggedIn = true;
        return true;
      }
      if (bwCheck.res.headers['www-authenticate']) {
        wwwAuth = String(bwCheck.res.headers['www-authenticate']);
      }
    }

    // Case B: True HTTP Basic / Digest Auth (explicit WWW-Authenticate header, no logon.cgi form)
    const hasLoginForm = this.isLoginPage(probe.text);
    if (probe.status === 401 && wwwAuth && !hasLoginForm) {
      const httpAuthRes = await tryHttpAuth(wwwAuth);
      if (httpAuthRes.ok) {
        this.loggedIn = true;
        return true;
      }
    }

    // Case C: Form login via POST /logon.cgi
    // NOTE: TP-LINK TL-SG2016D/2024D VER 1.0 (1.0.1 Build 20190111) returns HTTP 401 with NO
    // WWW-Authenticate header and embeds the logon.cgi HTML login form in the 401 body!
    const formRes = await tryFormLogin();
    if (formRes.ok) {
      this.loggedIn = true;
      return true;
    }
    if (formRes.lastWwwAuth && !wwwAuth) wwwAuth = formRes.lastWwwAuth;

    // Case D: Final fallback to HTTP Basic/CookieBasic/Digest if form login failed
    const httpAuthFallback = await tryHttpAuth(wwwAuth);
    if (httpAuthFallback.ok) {
      this.loggedIn = true;
      return true;
    }

    const details = [
      `rootHTTP=${probe.status}`,
      formRes.lastStatus != null ? `logonHTTP=${formRes.lastStatus}` : '',
      wwwAuth ? `auth=${wwwAuth}` : '',
      formRes.lastLogonInfo ? `logonInfo=${JSON.stringify(formRes.lastLogonInfo)}` : '',
    ].filter(Boolean).join(', ');
    throw new Error(`交换机登录失败（请核对账号密码，或退出其他浏览器上的交换机后台）[${details}]`);
  }

  async authedRequest(path, options = {}) {
    if (!this.loggedIn) {
      await this.login();
    }
    let res = await this.request(path, options);
    if (res.status === 401 || res.status === 403 || this.isLoginPage(res.text)) {
      await this.login();
      res = await this.request(path, options);
      if (res.status === 401 || res.status === 403 || this.isLoginPage(res.text)) {
        throw new Error('交换机登录会话失效且自动重登失败，请检查账号密码或是否被其他终端占用');
      }
    }
    return res;
  }

  async getDeviceInfo() {
    // Strictly sequential requests: embedded TP-LINK HTTP/1.0 server drops concurrent sockets
    const sysRes = await this.authedRequest('/SystemInfoRpm.htm');
    const rootRes = await this.authedRequest('/');

    const titleMatch = rootRes.text.match(/<title>([^<]+)<\/title>/i);
    const titleModel = titleMatch ? titleMatch[1].trim() : '';

    const descri = extractObjectFieldArray(sysRes.text, 'info_ds', 'descriStr')?.[0] || '';
    const mac = extractObjectFieldArray(sysRes.text, 'info_ds', 'macStr')?.[0] || '';
    const ip = extractObjectFieldArray(sysRes.text, 'info_ds', 'ipStr')?.[0] || '';
    const firmware = extractObjectFieldArray(sysRes.text, 'info_ds', 'firmwareStr')?.[0] || '';
    const hardware = extractObjectFieldArray(sysRes.text, 'info_ds', 'hardwareStr')?.[0] || '';

    // Also fetch port count from QosBandWidthControlRpm.htm
    const bwRes = await this.authedRequest('/QosBandWidthControlRpm.htm');
    const portCount =
      extractJsNumber(bwRes.text, ['portNumber', 'max_port_num', 'port_num']) ||
      Math.floor((extractJsNumberArray(bwRes.text, ['bcInfo'])?.length || 0) / 3) ||
      24;

    return {
      protocol: 'easySmart',
      deviceModel: titleModel || hardware || 'TP-LINK Easy Smart',
      deviceDescription: descri,
      mac,
      ip: ip || this.baseUrl.replace(/^https?:\/\//, '').split(':')[0],
      firmwareVer: firmware,
      hardwareVer: hardware,
      portCount,
    };
  }

  async getPorts() {
    const bwRes = await this.authedRequest('/QosBandWidthControlRpm.htm');
    const bcInfo = extractJsNumberArray(bwRes.text, ['bcInfo', 'bc_info', 'qos_bc_info']);
    const igrArr = extractObjectFieldArray(bwRes.text, 'bc_info', 'igrRate')
      || extractObjectFieldArray(bwRes.text, 'bcInfo', 'igrRate');
    const egrArr = extractObjectFieldArray(bwRes.text, 'bc_info', 'egrRate')
      || extractObjectFieldArray(bwRes.text, 'bcInfo', 'egrRate');

    let portCount = extractJsNumber(bwRes.text, ['portNumber', 'max_port_num', 'port_num']);
    let stride = 3;
    if (bcInfo && bcInfo.length > 0) {
      if (portCount && bcInfo.length === portCount * 2) {
        stride = 2;
      } else if (portCount && bcInfo.length >= portCount * 3) {
        stride = 3;
      } else if (!portCount) {
        portCount = Math.floor(bcInfo.length / 3);
      }
    } else if (igrArr && igrArr.length > 0) {
      portCount = portCount || igrArr.length;
    }

    if ((!bcInfo && !igrArr) || !portCount || portCount <= 0) {
      const vars = [...bwRes.text.matchAll(/\bvar\s+([a-zA-Z0-9_]+)\s*=/g)].map((m) => m[1]).slice(0, 12);
      throw new Error(`未能从 QosBandWidthControlRpm.htm 解析出端口带宽表 (HTTP ${bwRes.status}, 发现变量: ${vars.join(', ') || '无'})`);
    }

    // Fetch PortSettingRpm.htm for link status / configured speed / actual speed
    let stateArr = null;
    let spdCfgArr = null;
    let spdActArr = null;
    let trunkArr = null;
    try {
      const psRes = await this.authedRequest('/PortSettingRpm.htm');
      stateArr = extractObjectFieldArray(psRes.text, 'all_info', 'state');
      spdCfgArr = extractObjectFieldArray(psRes.text, 'all_info', 'spd_cfg');
      spdActArr = extractObjectFieldArray(psRes.text, 'all_info', 'spd_act');
      trunkArr = extractObjectFieldArray(psRes.text, 'all_info', 'trunk_info');
    } catch {
      // Optional; continue with bw info only
    }

    // Also fetch PVIDs best-effort so port table shows VLAN PVID
    let pvidsArr = null;
    try {
      const pvidRes = await this.authedRequest('/Vlan8021QPvidRpm.htm');
      if (pvidRes.status === 200 && /\bpvid_ds\b/.test(pvidRes.text)) {
        pvidsArr = extractObjectFieldArray(pvidRes.text, 'pvid_ds', 'pvids');
      }
    } catch {
      // Optional
    }

    const ports = [];
    for (let i = 0; i < portCount; i++) {
      const portNum = i + 1;
      const ingressKbps = bcInfo ? Number(bcInfo[i * stride] || 0) : Number(igrArr?.[i] || 0);
      const egressKbps = bcInfo ? Number(bcInfo[i * stride + 1] || 0) : Number(egrArr?.[i] || 0);
      const lagId = String((bcInfo && stride >= 3 ? bcInfo[i * stride + 2] : undefined) ?? trunkArr?.[i] ?? 0);

      const enabledNum = stateArr ? Number(stateArr[i]) : 1;
      const enable = enabledNum === 0 ? 'off' : 'on';
      const actCode = spdActArr ? Number(spdActArr[i]) : 0;
      const actInfo = SPD_ACT_MAP[actCode] || { status: 'off', speed: 'none', duplex: 'half' };
      const cfgCode = spdCfgArr ? Number(spdCfgArr[i]) : 1;
      const spDp = SPD_CFG_MAP[cfgCode] || 'auto';

      ports.push({
        portIndex: i,
        id: String(portNum),
        portNumber: portNum,
        pvid: String(pvidsArr?.[i] ?? 1),
        enable,
        status: enable === 'off' ? 'off' : actInfo.status,
        speed: actInfo.speed,
        duplex: actInfo.duplex,
        spDp,
        spMax: '1000M',
        maxMbps: 1000,
        lagId,
        ingressKbps,
        egressKbps,
        ingressMbps: Number((ingressKbps / 1000).toFixed(3)),
        egressMbps: Number((egressKbps / 1000).toFixed(3)),
        liveUpBps: null,
        liveDownBps: null,
        comment: '',
      });
    }

    return {
      ports,
      formMeta: parseBandwidthPageMeta(bwRes.text),
    };
  }

  async _submitBandwidthBatch(formMeta, portIds, ingressKbps, egressKbps) {
    const params = new URLSearchParams();
    for (const pid of portIds) {
      if (formMeta.checkboxMode === 'multi_portid') {
        params.append(formMeta.checkboxName, String(pid));
      } else {
        params.set(`${formMeta.checkboxName}${pid}`, formMeta.checkboxValue);
      }
    }
    params.set(formMeta.igrField || 'igrRate', String(ingressKbps));
    params.set(formMeta.egrField || 'egrRate', String(egressKbps));
    params.set(formMeta.submitName, formMeta.submitValue);

    const referer = `${this.baseUrl}/QosBandWidthControlRpm.htm`;
    if (formMeta.method === 'GET') {
      return this.authedRequest(`/${formMeta.action}?${params.toString()}`, {
        method: 'GET',
        headers: { Referer: referer },
      });
    }

    return this.authedRequest(`/${formMeta.action}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Origin': this.baseUrl,
        'Referer': referer,
      },
      body: params.toString(),
    });
  }

  /**
   * Read-before-write + post-write verification on local switch.
   */
  async setPortRateLimits({ portIds, ingressConfig, egressConfig }) {
    const normalizedIds = [...new Set(portIds.map((p) => String(p).trim()).filter((p) => /^\d+$/.test(p)))]
      .sort((a, b) => Number(a) - Number(b));
    if (normalizedIds.length === 0) {
      throw new Error('未指定目标端口');
    }

    const { ports: currentPorts, formMeta } = await this.getPorts();
    const portMap = new Map(currentPorts.map((p) => [p.id, p]));

    const changes = [];
    const batches = new Map();

    for (const portId of normalizedIds) {
      const current = portMap.get(portId);
      if (!current) throw new Error(`交换机上不存在端口 ${portId}`);

      let nextIngressKbps = current.ingressKbps;
      if (ingressConfig?.mode === 'unlimited') {
        nextIngressKbps = 0;
      } else if (ingressConfig?.mode === 'limit') {
        const mbps = Number(ingressConfig.mbps);
        if (!Number.isFinite(mbps) || mbps < 0 || mbps > 1000) {
          throw new Error(`端口 ${portId} 入口限速值超出范围 (0-1000 Mb/s): ${ingressConfig.mbps}`);
        }
        nextIngressKbps = Math.round(mbps * 1000);
      }

      let nextEgressKbps = current.egressKbps;
      if (egressConfig?.mode === 'unlimited') {
        nextEgressKbps = 0;
      } else if (egressConfig?.mode === 'limit') {
        const mbps = Number(egressConfig.mbps);
        if (!Number.isFinite(mbps) || mbps < 0 || mbps > 1000) {
          throw new Error(`端口 ${portId} 出口限速值超出范围 (0-1000 Mb/s): ${egressConfig.mbps}`);
        }
        nextEgressKbps = Math.round(mbps * 1000);
      }

      const key = `${nextIngressKbps}:${nextEgressKbps}`;
      if (!batches.has(key)) {
        batches.set(key, { ingressKbps: nextIngressKbps, egressKbps: nextEgressKbps, portIds: [] });
      }
      batches.get(key).portIds.push(portId);

      changes.push({
        portId,
        previousIngressMbps: current.ingressMbps,
        previousEgressMbps: current.egressMbps,
        targetIngressMbps: Number((nextIngressKbps / 1000).toFixed(3)),
        targetEgressMbps: Number((nextEgressKbps / 1000).toFixed(3)),
        targetIngressKbps: nextIngressKbps,
        targetEgressKbps: nextEgressKbps,
      });
    }

    const applyAllBatches = async (meta) => {
      for (const batch of batches.values()) {
        const res = await this._submitBandwidthBatch(
          meta,
          batch.portIds,
          batch.ingressKbps,
          batch.egressKbps
        );
        if (res.status >= 400) {
          throw new Error(`下发限速失败 (HTTP ${res.status})`);
        }
      }
    };

    const verifyApplied = async () => {
      const { ports: afterPorts } = await this.getPorts();
      const afterMap = new Map(afterPorts.map((p) => [p.id, p]));
      const mismatches = [];
      for (const ch of changes) {
        const after = afterMap.get(ch.portId);
        if (!after) continue;
        ch.actualIngressMbps = after.ingressMbps;
        ch.actualEgressMbps = after.egressMbps;
        // TP-LINK Easy Smart chips quantize rate limits in 64 Kbps steps
        const inOk = ch.targetIngressKbps === 0
          ? after.ingressKbps === 0
          : Math.abs(after.ingressKbps - ch.targetIngressKbps) <= 64;
        const outOk = ch.targetEgressKbps === 0
          ? after.egressKbps === 0
          : Math.abs(after.egressKbps - ch.targetEgressKbps) <= 64;
        if (!inOk || !outOk) {
          mismatches.push(`端口${ch.portId}(期望 ${ch.targetIngressMbps}/${ch.targetEgressMbps}M, 实际 ${after.ingressMbps}/${after.egressMbps}M)`);
        }
      }
      return mismatches;
    };

    await applyAllBatches(formMeta);
    let mismatches = await verifyApplied();

    // If hardware did not update with primary parsed formMeta, try standard TP-LINK Easy Smart checkbox variants
    if (mismatches.length > 0) {
      const fallbacks = [
        { ...formMeta, checkboxMode: 'sel_N', checkboxName: 'sel_', checkboxValue: 'on' },
        { ...formMeta, checkboxMode: 'multi_portid', checkboxName: 'portid', checkboxValue: '1' },
      ];
      for (const fb of fallbacks) {
        if (
          fb.checkboxMode === formMeta.checkboxMode &&
          fb.checkboxName === formMeta.checkboxName &&
          fb.checkboxValue === formMeta.checkboxValue
        ) {
          continue;
        }
        await applyAllBatches(fb);
        mismatches = await verifyApplied();
        if (mismatches.length === 0) break;
      }
    }

    if (mismatches.length > 0) {
      throw new Error(`交换机未按预期生效（探测表单: ${formMeta.method} ${formMeta.action}, ${formMeta.checkboxName}）：${mismatches.join('；')}`);
    }

    return {
      appliedCount: changes.length,
      changes,
    };
  }

  // ---------- 802.1Q VLAN & PVID Support ----------

  _parseQvlanPage(html) {
    const state = extractObjectScalar(html, 'qvlan_ds', 'state') ?? 0;
    const portCount = extractObjectScalar(html, 'qvlan_ds', 'portNum') || 24;
    const maxVlans = extractObjectScalar(html, 'qvlan_ds', 'maxVids') || 32;
    const vids = extractObjectFieldArray(html, 'qvlan_ds', 'vids') || [];
    const names = extractObjectFieldArray(html, 'qvlan_ds', 'names') || [];
    const tagMbrs = extractObjectFieldArray(html, 'qvlan_ds', 'tagMbrs') || [];
    const untagMbrs = extractObjectFieldArray(html, 'qvlan_ds', 'untagMbrs') || [];
    const tipMatch = html.match(/var\s+tip\s*=\s*["']([^"']*)["']/);
    const tip = tipMatch ? tipMatch[1].trim() : '';

    const vlans = [];
    for (let i = 0; i < vids.length; i++) {
      const vid = Number(vids[i]);
      if (!Number.isInteger(vid) || vid < 1) continue;
      const untaggedPorts = bitmaskToPortList(untagMbrs[i] || 0, portCount);
      const taggedPorts = bitmaskToPortList(tagMbrs[i] || 0, portCount);
      const memberPorts = [...new Set([...untaggedPorts, ...taggedPorts])].sort((a, b) => a - b);
      vlans.push({
        vid,
        name: String(names[i] ?? (vid === 1 ? 'Default' : '')),
        untaggedPorts,
        taggedPorts,
        memberPorts,
        untaggedStr: formatPortArrToStr(untaggedPorts),
        taggedStr: formatPortArrToStr(taggedPorts),
        memberStr: formatPortArrToStr(memberPorts),
      });
    }
    vlans.sort((a, b) => a.vid - b.vid);
    return {
      enabled: state === 1,
      portCount,
      maxVlans,
      vlans,
      tip,
    };
  }

  async getVlanConfig() {
    const qRes = await this.authedRequest('/Vlan8021QRpm.htm');
    if (qRes.status !== 200 || !/\bqvlan_ds\b/.test(qRes.text)) {
      throw new Error(`无法读取交换机 802.1Q VLAN 配置 (HTTP ${qRes.status})`);
    }
    const parsed = this._parseQvlanPage(qRes.text);

    const pvidRes = await this.authedRequest('/Vlan8021QPvidRpm.htm');
    const pvidsArr = extractObjectFieldArray(pvidRes.text, 'pvid_ds', 'pvids') || [];
    const pvids = {};
    for (let i = 0; i < parsed.portCount; i++) {
      pvids[String(i + 1)] = Number(pvidsArr[i] ?? 1) || 1;
    }

    return {
      protocol: 'easySmart',
      mode: parsed.enabled ? '802.1q_vlan' : 'disabled',
      enabled: parsed.enabled,
      portCount: parsed.portCount,
      maxVlans: parsed.maxVlans,
      vlans: parsed.vlans,
      pvids,
    };
  }

  async setVlanEnabled(enabled) {
    const params = new URLSearchParams();
    params.set('qvlan_en', enabled ? '1' : '0');
    params.set('qvlan_mode', '应用');
    const res = await this.authedRequest(`/qvlanSet.cgi?${params.toString()}`, {
      method: 'GET',
      headers: { Referer: `${this.baseUrl}/Vlan8021QRpm.htm` },
    });
    if (res.status >= 400) {
      throw new Error(`切换 802.1Q VLAN 开关失败 (HTTP ${res.status})`);
    }
    const after = await this.getVlanConfig();
    if (after.enabled !== Boolean(enabled)) {
      throw new Error(`交换机未成功${enabled ? '启用' : '禁用'} 802.1Q VLAN`);
    }
    return after;
  }

  async upsertVlan({
    vid,
    name = '',
    untaggedPorts = [],
    taggedPorts = [],
    setPvidForUntagged = false,
    removeFromVlan1 = false,
  }) {
    const current = await this.getVlanConfig();
    if (!current.enabled) {
      throw new Error('请先启用 802.1Q VLAN 后再配置 VLAN 条目');
    }
    const entry = normalizeVlanEntry({ vid, name, untaggedPorts, taggedPorts }, current.portCount);
    if (entry.vid !== 1 && entry.memberPorts.length === 0) {
      throw new Error('请至少选择一个 Untagged 或 Tagged 端口');
    }

    const submitVlanEntry = async (targetEntry) => {
      const untagSet = new Set(targetEntry.untaggedPorts);
      const tagSet = new Set(targetEntry.taggedPorts);
      const params = new URLSearchParams();
      params.set('vid', String(targetEntry.vid));
      params.set('vname', targetEntry.name);
      for (let p = 1; p <= current.portCount; p++) {
        const selVal = untagSet.has(p) ? '0' : tagSet.has(p) ? '1' : '2';
        params.set(`selType_${p}`, selVal);
      }
      params.set('qvlan_add', '添加/编辑');

      const res = await this.authedRequest(`/qvlanSet.cgi?${params.toString()}`, {
        method: 'GET',
        headers: { Referer: `${this.baseUrl}/Vlan8021QRpm.htm` },
      });
      if (res.status >= 400) {
        throw new Error(`保存 VLAN ${targetEntry.vid} 失败 (HTTP ${res.status})`);
      }
      const tipMatch = res.text.match(/var\s+tip\s*=\s*["']([^"']+)["']/);
      if (tipMatch && /失败|错误|非法|已满|不能|存在/.test(tipMatch[1])) {
        throw new Error(`交换机拒绝保存 VLAN ${targetEntry.vid}: ${tipMatch[1]}`);
      }
    };

    await submitVlanEntry(entry);

    // Update PVID first so ports moving out of VLAN 1 no longer have PVID=1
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
      await this.setPortPvids(pvidMap);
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
          await submitVlanEntry({
            vid: 1,
            name: vlan1.name || 'Default',
            untaggedPorts: nextV1Untag,
            taggedPorts: nextV1Tag,
          });
        }
      }
    }

    return this.getVlanConfig();
  }

  async deleteVlans(vids) {
    const cleanVids = [
      ...new Set(
        (vids || [])
          .map((v) => Number(v))
          .filter((v) => Number.isInteger(v) && v >= 2 && v <= 4094)
      ),
    ];
    if (cleanVids.length === 0) {
      throw new Error('请选择要删除的 VLAN（默认 VLAN 1 不能删除）');
    }

    const params = new URLSearchParams();
    for (const v of cleanVids) {
      params.append('selVlans', String(v));
    }
    params.set('qvlan_del', '删除');

    const res = await this.authedRequest(`/qvlanSet.cgi?${params.toString()}`, {
      method: 'GET',
      headers: { Referer: `${this.baseUrl}/Vlan8021QRpm.htm` },
    });
    if (res.status >= 400) {
      throw new Error(`删除 VLAN 失败 (HTTP ${res.status})`);
    }
    return this.getVlanConfig();
  }

  async setPortPvids(pvidMap) {
    const byPvid = new Map();
    for (const [portKey, vidVal] of Object.entries(pvidMap || {})) {
      const p = Number(portKey);
      const vid = Number(vidVal);
      if (!Number.isInteger(p) || p < 1 || p > 32) continue;
      if (!Number.isInteger(vid) || vid < 1 || vid > 4094) {
        throw new Error(`端口 ${p} 的 PVID 无效: ${vidVal}`);
      }
      if (!byPvid.has(vid)) byPvid.set(vid, []);
      byPvid.get(vid).push(p);
    }
    if (byPvid.size === 0) {
      throw new Error('未指定需要修改的端口 PVID');
    }

    for (const [vid, portList] of byPvid.entries()) {
      const pbm = portListToUint32Mask(portList);
      const res = await this.authedRequest(`/vlanPvidSet.cgi?pbm=${pbm}&pvid=${vid}`, {
        method: 'GET',
        headers: { Referer: `${this.baseUrl}/Vlan8021QPvidRpm.htm` },
      });
      if (res.status >= 400) {
        throw new Error(`设置 PVID=${vid} 失败 (HTTP ${res.status})`);
      }
      const tipMatch = res.text.match(/var\s+tip\s*=\s*["']([^"']+)["']/);
      if (tipMatch && /失败|错误|非法|不存在|不能/.test(tipMatch[1])) {
        throw new Error(`交换机拒绝设置 PVID=${vid}: ${tipMatch[1]}`);
      }
    }
    return this.getVlanConfig();
  }

  /**
   * Apply a full normalized VLAN snapshot safely to this Easy Smart switch.
   */
  async applyVlanSnapshot(snapshot, { overwriteExtra = true } = {}) {
    let current = await this.getVlanConfig();
    const plan = buildSafeVlanCopyPlan(snapshot, current.portCount);
    const appliedSteps = [];

    if (!plan.enabled) {
      if (current.enabled) {
        current = await this.setVlanEnabled(false);
        appliedSteps.push('已禁用 802.1Q VLAN');
      } else {
        appliedSteps.push('802.1Q VLAN 已处于禁用状态');
      }
      return { vlan: current, warnings: plan.warnings, steps: appliedSteps };
    }

    // 1. Ensure 802.1Q VLAN is enabled
    if (!current.enabled) {
      current = await this.setVlanEnabled(true);
      appliedSteps.push('已启用 802.1Q VLAN');
    }

    // 2. Upsert all non-1 VLANs first so ports have membership before PVID / VLAN 1 changes
    for (const v of plan.nonDefaultVlans) {
      await this.upsertVlan(v);
    }
    if (plan.nonDefaultVlans.length > 0) {
      appliedSteps.push(`已写入 ${plan.nonDefaultVlans.length} 个自定义 VLAN`);
    }

    // 3. Apply port PVIDs
    if (Object.keys(plan.pvids).length > 0) {
      await this.setPortPvids(plan.pvids);
      appliedSteps.push(`已同步 ${Object.keys(plan.pvids).length} 个端口的 PVID`);
    }

    // 4. Update VLAN 1 (Default) membership
    if (plan.defaultVlan) {
      await this.upsertVlan(plan.defaultVlan);
      appliedSteps.push('已更新默认 VLAN 1 成员端口');
    }

    // 5. Optionally delete extra non-1 VLANs not present in source snapshot
    if (overwriteExtra) {
      const targetVids = new Set([1, ...plan.nonDefaultVlans.map((v) => v.vid)]);
      const afterState = await this.getVlanConfig();
      const extraVids = afterState.vlans
        .map((v) => v.vid)
        .filter((vid) => vid !== 1 && !targetVids.has(vid));
      if (extraVids.length > 0) {
        await this.deleteVlans(extraVids);
        appliedSteps.push(`已清理多余 VLAN: ${extraVids.join(', ')}`);
      }
    }

    const finalVlan = await this.getVlanConfig();
    return { vlan: finalVlan, warnings: plan.warnings, steps: appliedSteps };
  }
}
