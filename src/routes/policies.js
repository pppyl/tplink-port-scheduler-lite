import { sendJson, readJsonBody } from '../http.js';
import { scheduleInfo, getLocalMinuteInfo } from '../scheduler.js';
import { hasTriggered } from '../../public/schedule.js';
import { findMergeGroups } from '../policy.js';

export async function policies({ req, res, method, pathname, searchParams }, { store, scheduler }) {
  // GET /api/policies
  if (method === 'GET' && pathname === '/api/policies') {
    const now = new Date();
    const list = store.listPolicies();
    const groups = findMergeGroups(list);
    const policies = list.map((p) => ({
      ...p,
      ...scheduleInfo(p, now),
      mergeSources: groups.get(p.id)?.map((item) => ({ id: item.id, revision: item.revision ?? 0 })),
    }));
    return sendJson(res, 200, { policies });
  }

  if (method === 'PUT' && pathname === '/api/policy-times') {
    const { edits } = await readJsonBody(req);
    const updated = store.updatePolicyTimes(edits);
    return sendJson(res, 200, { policies: updated.map((p) => ({ ...p, ...scheduleInfo(p) })) });
  }

  // Recompute the exact group after confirmation. Do not trust a stale preview
  // or accept arbitrary IDs and rates from a client for a destructive operation.
  const mergeMatch = pathname.match(/^\/api\/policies\/([^/]+)\/merge$/);
  if (method === 'POST' && mergeMatch) {
    const { sources } = await readJsonBody(req);
    const id = decodeURIComponent(mergeMatch[1]);
    const group = findMergeGroups(store.listPolicies()).get(id);
    if (!group || !Array.isArray(sources) || sources.length !== group.length ||
        group.some((p, i) => sources[i]?.id !== p.id || sources[i].revision !== (p.revision ?? 0))) {
      return sendJson(res, 409, { error: '策略已变更或不符合合并条件，请刷新列表后重试' });
    }
    const { minuteKey } = getLocalMinuteInfo();
    const triggered = group.filter((p) => hasTriggered(p, minuteKey)).length;
    if (group.some((p) => scheduler.active.has(p.id)) || (triggered && triggered !== group.length)) {
      return sendJson(res, 409, { error: '策略正在执行或本分钟已部分触发，请稍后重试' });
    }
    const policy = store.mergePolicies(group);
    return sendJson(res, 200, { policy: { ...policy, ...scheduleInfo(policy) } });
  }

  // POST /api/policies
  if (method === 'POST' && pathname === '/api/policies') {
    const body = await readJsonBody(req);
    const policy = store.createPolicy(body);
    return sendJson(res, 201, {
      policy: { ...policy, ...scheduleInfo(policy) },
    });
  }

  // Check the revision that the user saw, including on immediate execution.
  // A merge can keep the same ID while substantially changing the target set.
  const item = pathname.match(/^\/api\/policies\/([^/]+)(?:\/(toggle|clone|run))?$/);
  if (item) {
    const id = decodeURIComponent(item[1]);
    const action = item[2];
    const body = await readJsonBody(req);
    const existing = store.getPolicy(id);
    if (!existing) return sendJson(res, 404, { error: '策略不存在' });
    if (body.revision !== undefined && body.revision !== (existing.revision ?? 0)) {
      return sendJson(res, 409, { error: '策略已在其他窗口修改或合并，请刷新列表后重试' });
    }
    if (!action && method === 'DELETE') {
      store.deletePolicy(id);
      return sendJson(res, 200, { ok: true });
    }
    if (action === 'run' && method === 'POST') {
      const outcome = await scheduler.enqueuePolicyExecution(id, 'manual_policy');
      return sendJson(res, outcome.ok ? 200 : outcome.skipped ? 409 : 500, outcome);
    }
    let policy;
    if (!action && method === 'PUT') {
      policy = store.updatePolicy(id, body);
    } else if (action === 'clone' && method === 'POST') {
      policy = store.clonePolicy(id);
    } else if (action === 'toggle' && method === 'PATCH') {
      if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
        return sendJson(res, 400, { error: '策略启用状态必须为布尔值' });
      }
      policy = store.togglePolicy(id, body.enabled ?? !existing.enabled);
    }
    if (policy) {
      return sendJson(res, action === 'clone' ? 201 : 200, {
        policy: { ...policy, ...scheduleInfo(policy) },
      });
    }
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
