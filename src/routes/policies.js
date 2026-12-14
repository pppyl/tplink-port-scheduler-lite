import { sendJson, readJsonBody } from '../http.js';
import { computeNextRun } from '../scheduler.js';

export async function policies({ req, res, method, pathname, searchParams }, { store, scheduler }) {
  // GET /api/policies
  if (method === 'GET' && pathname === '/api/policies') {
    const now = new Date();
    const policies = store.listPolicies().map((p) => ({
      ...p,
      nextRunAt: computeNextRun(p, now),
    }));
    return sendJson(res, 200, { policies });
  }

  // POST /api/policies
  if (method === 'POST' && pathname === '/api/policies') {
    const body = await readJsonBody(req);
    const policy = store.createPolicy(body);
    return sendJson(res, 201, {
      policy: { ...policy, nextRunAt: computeNextRun(policy) },
    });
  }

  // Policy item routes
  const policyIdMatch = pathname.match(/^\/api\/policies\/([^/]+)$/);
  if (policyIdMatch) {
    const id = decodeURIComponent(policyIdMatch[1]);
    if (method === 'PUT') {
      const body = await readJsonBody(req);
      const updated = store.updatePolicy(id, body);
      if (!updated) return sendJson(res, 404, { error: '策略不存在' });
      return sendJson(res, 200, {
        policy: { ...updated, nextRunAt: computeNextRun(updated) },
      });
    }
    if (method === 'DELETE') {
      const deleted = store.deletePolicy(id);
      if (!deleted) return sendJson(res, 404, { error: '策略不存在' });
      return sendJson(res, 200, { ok: true });
    }
  }

  // PATCH /api/policies/:id/toggle
  const toggleMatch = pathname.match(/^\/api\/policies\/([^/]+)\/toggle$/);
  if (method === 'PATCH' && toggleMatch) {
    const id = decodeURIComponent(toggleMatch[1]);
    const body = await readJsonBody(req);
    const existing = store.getPolicy(id);
    if (!existing) return sendJson(res, 404, { error: '策略不存在' });
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      return sendJson(res, 400, { error: '策略启用状态必须为布尔值' });
    }
    const nextEnabled = body.enabled ?? !existing.enabled;
    const updated = store.togglePolicy(id, nextEnabled);
    return sendJson(res, 200, {
      policy: { ...updated, nextRunAt: computeNextRun(updated) },
    });
  }

  // POST /api/policies/:id/clone
  const cloneMatch = pathname.match(/^\/api\/policies\/([^/]+)\/clone$/);
  if (method === 'POST' && cloneMatch) {
    const id = decodeURIComponent(cloneMatch[1]);
    const cloned = store.clonePolicy(id);
    if (!cloned) return sendJson(res, 404, { error: '策略不存在' });
    return sendJson(res, 201, {
      policy: { ...cloned, nextRunAt: computeNextRun(cloned) },
    });
  }

  // POST /api/policies/:id/run
  const runMatch = pathname.match(/^\/api\/policies\/([^/]+)\/run$/);
  if (method === 'POST' && runMatch) {
    const id = decodeURIComponent(runMatch[1]);
    const existing = store.getPolicy(id);
    if (!existing) return sendJson(res, 404, { error: '策略不存在' });
    const outcome = await scheduler.enqueuePolicyExecution(id, 'manual_policy');
    return sendJson(res, outcome.ok ? 200 : outcome.skipped ? 409 : 500, outcome);
  }

  // GET /api/logs
  if (method === 'GET' && pathname === '/api/logs') {
    const logs = store.listLogs({
      limit: searchParams.get('limit') || 100,
      status: searchParams.get('status') || '',
      deviceIndex: searchParams.get('deviceIndex') || '',
    });
    return sendJson(res, 200, { logs });
  }

  // DELETE /api/logs
  if (method === 'DELETE' && pathname === '/api/logs') {
    store.clearLogs();
    return sendJson(res, 200, { ok: true });
  }
}
