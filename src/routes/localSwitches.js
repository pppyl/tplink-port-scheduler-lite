import { sendJson, readJsonBody } from '../http.js';
import fs from 'node:fs';

export async function localSwitches({ req, res, method, pathname }, { store, localSwitchManager, inspectLegacyLocalStore, legacyStorePath }) {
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
      if (!fs.existsSync(legacyStorePath)) {
        return sendJson(res, 404, { error: '未在同级目录找到 tplink-local-port-scheduler/data/store.json' });
      }
      const parsed = JSON.parse(fs.readFileSync(legacyStorePath, 'utf8'));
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
}
