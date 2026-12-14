import { randomUUID } from 'node:crypto';
import { readJsonBody, sendJson } from './http.js';

export const RESTART_EXIT_CODE = 75;

export function createServiceControl(onRestart) {
  const instanceId = randomUUID();
  let restarting = false;

  function status(req, store) {
    const peer = req.socket.remoteAddress;
    const local = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
    // This route runs after the existing web login gate.
    const canRestart = Boolean(onRestart) && (local || store.getWebAuthState().enabled);
    return { instanceId, canRestart, restarting };
  }

  async function route({ req, res, method, pathname }, { store, scheduler, deviceService, network }) {
    if (restarting && method !== 'GET') {
      return sendJson(res, 409, { error: '服务正在重启，请稍后再试' });
    }
    if (pathname !== '/api/service/restart' || method !== 'POST') return;
    if (!status(req, store).canRestart) {
      return sendJson(res, 403, { error: '请从本机控制台或登录后重启服务' });
    }
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '') ||
        req.headers['sec-fetch-site'] === 'cross-site' ||
        (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host)) {
      return sendJson(res, 403, { error: '请在控制台页面中操作' });
    }
    const body = await readJsonBody(req);
    if (body.confirm !== true) return sendJson(res, 400, { error: '请确认重启服务' });
    if (restarting || body.instanceId !== instanceId) {
      return sendJson(res, 409, { error: '服务正在重启或已更新，请刷新页面' });
    }
    if (scheduler.active.size || deviceService.queues.size || network.saving) {
      return sendJson(res, 409, { error: '正在执行设备任务或保存监听设置，请完成后重试' });
    }
    restarting = true;
    // Respond before closing the listener that accepted the request.
    res.once('finish', () => setImmediate(onRestart));
    res.once('close', () => {
      if (!res.writableFinished) restarting = false;
    });
    return sendJson(res, 202, { ok: true, instanceId });
  }

  return { route, status };
}
