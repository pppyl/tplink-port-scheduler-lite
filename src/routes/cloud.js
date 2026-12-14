import { sendJson, readJsonBody } from '../http.js';

export async function cloud({ req, res, method, pathname }, { store, client }) {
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
}
