import { sendJson, readJsonBody } from '../http.js';
import { normalizePortIds } from '../policy.js';

function vlanId(value, min = 1) {
  if (!['string', 'number'].includes(typeof value) || !Number.isInteger(Number(value))
      || Number(value) < min || Number(value) > 4094) {
    throw new Error(`VLAN ID 必须为 ${min} 到 4094 之间的整数`);
  }
  return Number(value);
}

function vlanPorts(ports = []) {
  return Array.isArray(ports) && !ports.length ? [] : normalizePortIds(ports).map(Number);
}

export async function vlans({ req, res, method, pathname, searchParams }, { deviceService }) {
  // ---------- Unified 802.1Q VLAN & PVID Routes (Cloud + Local) ----------
  const vlanBaseMatch = pathname.match(/^\/api\/devices\/([^/]+)\/vlan$/);
  if (vlanBaseMatch) {
    const deviceIndex = decodeURIComponent(vlanBaseMatch[1]);
    if (method === 'GET') {
      const projectId = searchParams.get('projectId') || '';
      const { meta, vlan } = await deviceService.getDeviceVlan(deviceIndex, { projectId });
      return sendJson(res, 200, {
        deviceIndex,
        source: meta.source,
        vlan,
        fetchedAt: new Date().toISOString(),
      });
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      const vid = vlanId(body.vid);
      const untaggedPorts = vlanPorts(body.untaggedPorts);
      const taggedPorts = vlanPorts(body.taggedPorts);
      if (untaggedPorts.some((port) => taggedPorts.includes(port))) {
        throw new Error('同一端口不能同时为 Tagged 和 Untagged');
      }
      const outcome = await deviceService.executeVlanMutation({
        deviceIndex,
        projectId: body.projectId || '',
        actionTitle: `保存 VLAN ${vid}`,
        detailSummary: `VLAN ${vid}${body.name ? ` (${body.name})` : ''} · Untagged: ${untaggedPorts.join(',') || '无'} · Tagged: ${taggedPorts.join(',') || '无'}`,
        mutateFn: ({ meta, driver, cloudClient }) => {
          const payload = {
            vid,
            name: body.name ?? '',
            untaggedPorts,
            taggedPorts,
            setPvidForUntagged: Boolean(body.setPvidForUntagged),
            removeFromVlan1: body.removeFromVlan1 !== false,
          };
          return meta.source === 'local'
            ? driver.upsertVlan(payload)
            : cloudClient.upsertVlan(meta.projectId, meta.deviceIndex, payload);
        },
      });
      return sendJson(res, 200, outcome);
    }
    if (method === 'DELETE') {
      const body = await readJsonBody(req);
      if (!Array.isArray(body.vids) || !body.vids.length) throw new Error('请选择要删除的 VLAN');
      const vids = [...new Set(body.vids.map((vid) => vlanId(vid, 2)))];
      const outcome = await deviceService.executeVlanMutation({
        deviceIndex,
        projectId: body.projectId || '',
        actionTitle: `删除 VLAN (${vids.join(', ')})`,
        detailSummary: `已删除 VLAN: ${vids.join(', ')}`,
        mutateFn: ({ meta, driver, cloudClient }) =>
          meta.source === 'local'
            ? driver.deleteVlans(vids)
            : cloudClient.deleteVlans(meta.projectId, meta.deviceIndex, vids),
      });
      return sendJson(res, 200, outcome);
    }
  }

  const vlanModeMatch = pathname.match(/^\/api\/devices\/([^/]+)\/vlan\/mode$/);
  if (method === 'PUT' && vlanModeMatch) {
    const deviceIndex = decodeURIComponent(vlanModeMatch[1]);
    const body = await readJsonBody(req);
    if (typeof body.enabled !== 'boolean') throw new Error('请指定 VLAN 开关状态');
    const enabled = body.enabled;
    const outcome = await deviceService.executeVlanMutation({
      deviceIndex,
      projectId: body.projectId || '',
      actionTitle: enabled ? '启用 802.1Q VLAN' : '关闭 802.1Q VLAN',
      detailSummary: enabled ? '切换为 802.1Q VLAN 模式' : '关闭 802.1Q VLAN 模式',
      mutateFn: ({ meta, driver, cloudClient }) =>
        meta.source === 'local'
          ? driver.setVlanEnabled(enabled)
          : cloudClient.setVlanEnabled(meta.projectId, meta.deviceIndex, enabled),
    });
    return sendJson(res, 200, outcome);
  }

  const vlanPvidMatch = pathname.match(/^\/api\/devices\/([^/]+)\/vlan\/pvid$/);
  if (method === 'PUT' && vlanPvidMatch) {
    const deviceIndex = decodeURIComponent(vlanPvidMatch[1]);
    const body = await readJsonBody(req);
    const pvidMap = {};
    if (body.pvids && typeof body.pvids === 'object' && !Array.isArray(body.pvids)) {
      for (const [port, vid] of Object.entries(body.pvids)) {
        const [id] = normalizePortIds([port]);
        pvidMap[id] = vlanId(vid);
      }
    } else {
      for (const port of normalizePortIds(body.ports)) pvidMap[port] = vlanId(body.pvid);
    }
    const portKeys = Object.keys(pvidMap);
    if (!portKeys.length) throw new Error('请选择目标端口');
    const summaryText = `端口 ${portKeys.join(', ')} → PVID ${[...new Set(Object.values(pvidMap))].join('/')}`;
    const outcome = await deviceService.executeVlanMutation({
      deviceIndex,
      projectId: body.projectId || '',
      actionTitle: '设置端口 PVID',
      detailSummary: summaryText,
      mutateFn: ({ meta, driver, cloudClient }) =>
        meta.source === 'local'
          ? driver.setPortPvids(pvidMap)
          : cloudClient.setPortPvids(meta.projectId, meta.deviceIndex, pvidMap),
    });
    return sendJson(res, 200, outcome);
  }
}
