import { sendJson, readJsonBody } from '../http.js';
import { isLocalDeviceIndex, normalizeRateRequest } from '../policy.js';

export async function devices({ req, res, method, pathname, searchParams }, {
  store, client, deviceService, inspectLegacyLocalStore,
}) {
  // GET /api/devices (unified: cloud + local switches)
  if (method === 'GET' && pathname === '/api/devices') {
    const refresh = searchParams.get('refresh') === '1' || searchParams.get('refresh') === 'true';
    const pubCfg = store.getPublicConfig();
    let cache = store.getDevicesCache();
    let fromCache = true;
    let cloudSyncError = null;

    if (refresh || (cache.devices.length === 0 && pubCfg.configured)) {
      if (pubCfg.configured) {
        try {
          const cloudList = await client.listDevices();
          cache = store.setDevicesCache(cloudList);
          fromCache = false;
        } catch (err) {
          if (refresh) throw err;
          cloudSyncError = err.message;
        }
      } else if (refresh) {
        return sendJson(res, 400, { error: '尚未登录 TP-LINK 商用云账号，请先在左下角或“系统设置”中登录商云' });
      }
    }

    const cloudDevices = (cache.devices || []).map((d) => ({ ...d, source: 'cloud' }));
    const localSwitches = store.listPublicLocalSwitches();
    return sendJson(res, 200, {
      devices: [...cloudDevices, ...localSwitches],
      cloudDevices,
      localSwitches,
      updatedAt: cache.updatedAt,
      fromCache,
      cloudConfigured: pubCfg.configured,
      cloudSyncError,
      legacyLocalImport: inspectLegacyLocalStore(),
    });
  }

  // PUT /api/devices/:deviceIndex/name — rename cloud or local device
  const devNameMatch = pathname.match(/^\/api\/devices\/([^/]+)\/name$/);
  if (method === 'PUT' && devNameMatch) {
    const deviceIndex = decodeURIComponent(devNameMatch[1]);
    const body = await readJsonBody(req);
    const deviceName = String(body.deviceName ?? body.name ?? '').trim();
    if (!deviceName) return sendJson(res, 400, { error: '设备名称不能为空' });
    const meta = deviceService.resolveDeviceMeta(deviceIndex, body.projectId || '');
    if (meta.source === 'local') {
      const updated = store.updateLocalSwitch(meta.localId, { name: deviceName });
      return sendJson(res, 200, { ok: true, deviceIndex, deviceName: updated.deviceName });
    }
    await client.modifyDeviceName(meta.projectId, meta.deviceIndex, deviceName);
    store.updateCloudDeviceName(meta.deviceIndex, deviceName);
    return sendJson(res, 200, { ok: true, deviceIndex, deviceName });
  }

  // PUT /api/devices/:deviceIndex/ports/:portId/comment — update port remark (cloud API or local store)
  const portCommentMatch = pathname.match(/^\/api\/devices\/([^/]+)\/ports\/([^/]+)\/comment$/);
  if (method === 'PUT' && portCommentMatch) {
    const deviceIndex = decodeURIComponent(portCommentMatch[1]);
    const portId = decodeURIComponent(portCommentMatch[2]);
    const body = await readJsonBody(req);
    const comment = String(body.comment ?? '').trim();
    if (comment.length > 32) return sendJson(res, 400, { error: '端口备注不能超过 32 个字符' });
    const meta = deviceService.resolveDeviceMeta(deviceIndex, body.projectId || '');
    if (meta.source === 'local') {
      const saved = store.setPortComment(meta.deviceIndex, portId, comment);
      return sendJson(res, 200, { ok: true, deviceIndex, portId, comment: saved });
    }
    await client.setPortComment(
      meta.projectId,
      meta.deviceIndex,
      [portId],
      comment,
      body.connectedDeviceType ?? ''
    );
    return sendJson(res, 200, { ok: true, deviceIndex, portId, comment });
  }

  // GET /api/devices/:deviceIndex/ports/:portId/speed-history
  const speedHistMatch = pathname.match(/^\/api\/devices\/([^/]+)\/ports\/([^/]+)\/speed-history$/);
  if (method === 'GET' && speedHistMatch) {
    const deviceIndex = decodeURIComponent(speedHistMatch[1]);
    const portId = decodeURIComponent(speedHistMatch[2]);
    if (isLocalDeviceIndex(deviceIndex)) {
      return sendJson(res, 400, { error: '本地直连交换机硬件不存储云端历史曲线，仅商云设备支持历史速率曲线' });
    }
    let projectId = searchParams.get('projectId') || '';
    if (!projectId) {
      const cached = store.getDevicesCache().devices.find((d) => d.deviceIndex === deviceIndex);
      projectId = cached?.projectId || '';
    }
    if (!projectId) {
      return sendJson(res, 400, { error: '缺少 projectId 参数，请先同步设备列表' });
    }
    const mode = searchParams.get('mode') || 'day';
    const history = await client.getPortSpeedSequence(projectId, deviceIndex, portId, mode);
    return sendJson(res, 200, {
      deviceIndex,
      projectId,
      ...history,
    });
  }

  // GET /api/devices/:deviceIndex/ports (unified: cloud + local)
  const portsMatch = pathname.match(/^\/api\/devices\/([^/]+)\/ports$/);
  if (method === 'GET' && portsMatch) {
    const deviceIndex = decodeURIComponent(portsMatch[1]);
    const projectId = searchParams.get('projectId') || '';
    const includeLiveStats = searchParams.get('live') !== '0';
    const { meta, ports } = await deviceService.getDevicePorts(deviceIndex, {
      projectId,
      includeLiveStats,
      includeComments: true,
    });
    return sendJson(res, 200, {
      deviceIndex,
      source: meta.source,
      projectId: meta.projectId,
      ports,
      fetchedAt: new Date().toISOString(),
    });
  }

  // POST /api/devices/:deviceIndex/ports/apply (unified: cloud + local)
  const applyMatch = pathname.match(/^\/api\/devices\/([^/]+)\/ports\/apply$/);
  if (method === 'POST' && applyMatch) {
    const deviceIndex = decodeURIComponent(applyMatch[1]);
    const body = await readJsonBody(req);
    const meta = deviceService.resolveDeviceMeta(deviceIndex, body.projectId || '');
    const deviceName = String(body.deviceName || meta.deviceName || deviceIndex).trim();

    const { ports, ingress, egress } = normalizeRateRequest(body);
    const outcome = await deviceService.executeManualApply({
      projectId: meta.projectId,
      deviceIndex,
      deviceName,
      ports,
      ingress,
      egress,
    });
    return sendJson(res, 200, outcome);
  }
}
