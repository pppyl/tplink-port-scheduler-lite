import { sendJson, readJsonBody } from '../http.js';
import crypto from 'node:crypto';

// ---------- Website Access Password Session Helpers ----------
const WEB_AUTH_COOKIE = 'tplink_web_auth';
const WEB_AUTH_TTL_SEC = 30 * 24 * 3600; // 30 days

function retryInfo(retryAfterMs) {
  return { retryAfterMs, retryAfterSec: Math.ceil(retryAfterMs / 1000) };
}

function sendLoginWait(res, retryAfterMs, blocked) {
  const info = retryInfo(retryAfterMs);
  const reason = blocked ? '登录等待中' : '访问密码错误';
  return sendJson(res, blocked ? 429 : 401, {
    error: `${reason}，请在 ${info.retryAfterSec} 秒后重试`,
    ...info,
  }, { 'Retry-After': String(info.retryAfterSec) });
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

function isWebAuthenticated(req, store) {
  const wa = store.getWebAuthState();
  if (!wa.enabled) return true;
  const cookies = parseCookies(req);
  const token = cookies.get(WEB_AUTH_COOKIE);
  return verifyWebSessionToken(token, store.getWebAuthSecret());
}

export async function webAuth({ req, res, method, pathname }, { store }) {
  // ---------- Public Website Access Auth Routes ----------
  if (method === 'GET' && pathname === '/api/web-auth/status') {
    const wa = store.getWebAuthState();
    const authenticated = isWebAuthenticated(req, store);
    return sendJson(res, 200, {
      ...wa,
      authenticated,
      locked: wa.enabled && !authenticated,
      ...retryInfo(authenticated ? 0 : store.webLoginWaitMs()),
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
    const wait = store.webLoginWaitMs();
    if (wait > 0 && store.getWebAuthState().enabled) return sendLoginWait(res, wait, true);
    const body = await readJsonBody(req);
    const wa = store.getWebAuthState();
    if (!wa.enabled) {
      return sendJson(res, 200, { ok: true, webAuth: { ...wa, authenticated: true, locked: false } });
    }
    const attempt = store.attemptWebLogin(body.password);
    if (!attempt.ok) return sendLoginWait(res, attempt.retryAfterMs, attempt.blocked);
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
  if (!isWebAuthenticated(req, store)) {
    return sendJson(res, 401, {
      error: '请先输入网站访问密码',
      requireWebAuth: true,
      ...retryInfo(store.webLoginWaitMs()),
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
}
