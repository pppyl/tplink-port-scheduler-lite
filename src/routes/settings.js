import { sendJson, readJsonBody } from '../http.js';
import { scheduleInfo } from '../scheduler.js';
import { KBPS_PER_MBPS } from '../../public/rateLimits.js';

export async function settings({ req, res, method, pathname }, { store, client, scheduler, service, inspectLegacyLocalStore, network: runtime }) {
  const { activePort, ENV_PORT, ENV_HOST, buildNetworkConfigPayload } = runtime;
  // GET /api/status
  if (method === 'GET' && pathname === '/api/status') {
    const now = new Date();
    const policies = store.listPolicies().map((p) => ({
      ...p,
      ...scheduleInfo(p, now),
    }));
    const enabledPolicies = policies.filter((p) => p.enabled);
    const upcoming = enabledPolicies
      .filter((p) => p.nextRunAt)
      .sort((a, b) => a.nextRunAt.localeCompare(b.nextRunAt))[0] || null;

    const pubCfg = store.getPublicConfig();
    const cloudCount = store.getDevicesCache().devices.length;
    const localCount = store.listLocalSwitches().length;
    const legacyLocalImport = inspectLegacyLocalStore();
    const netCfg = buildNetworkConfigPayload();
    return sendJson(res, 200, {
      serverTime: now.toISOString(),
      service: service.status(req, store),
      kbpsPerMbps: KBPS_PER_MBPS,
      supportsPortRates: true,
      supportsTriggerTimes: true,
      supportsTriggerSeconds: true,
      serverLocalTime: now.toLocaleString('zh-CN', { hour12: false }),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      serverPort: activePort,
      savedPort: netCfg.savedPort,
      restartRequired: netCfg.restartRequired,
      portViaEnv: Boolean(ENV_PORT),
      schedulerRunning: scheduler.running,
      configured: pubCfg.configured,
      hasAnyMode: pubCfg.configured || localCount > 0,
      legacyLocalImport,
      session: {
        loggedIn: client.loggedIn,
        lastLoginAt: client.lastLoginAt,
        username: pubCfg.username,
      },
      stats: {
        totalPolicies: policies.length,
        enabledPolicies: enabledPolicies.length,
        cachedDevices: cloudCount + localCount,
        cloudDevices: cloudCount,
        localSwitches: localCount,
        totalLogs: store.logCount,
      },
      nextPolicy: upcoming
        ? {
            id: upcoming.id,
            name: upcoming.name,
            deviceName: upcoming.deviceName,
            ports: upcoming.ports,
            triggerTime: upcoming.nextTriggerTime,
            triggerTimes: upcoming.triggerTimes,
            nextRunAt: upcoming.nextRunAt,
          }
        : null,
    });
  }

  // GET /api/config
  if (method === 'GET' && pathname === '/api/config') {
    return sendJson(res, 200, {
      service: service.status(req, store),
      config: {
        ...store.getPublicConfig(),
        activePort,
        portViaEnv: Boolean(ENV_PORT),
        hostViaEnv: Boolean(ENV_HOST),
      },
      network: buildNetworkConfigPayload(),
    });
  }

  // GET /api/network-config — inspect active & saved port + LAN bind interfaces
  if (method === 'GET' && pathname === '/api/network-config') {
    return sendJson(res, 200, {
      network: buildNetworkConfigPayload(),
    });
  }

  // The managed server switches listeners before acknowledging the change.
  if (method === 'PUT' && (pathname === '/api/network-config' || pathname === '/api/server-port')) {
    const body = await readJsonBody(req);
    const portOnly = pathname === '/api/server-port';
    if (portOnly && body.port === undefined) throw new Error('缺少监听端口');
    if (runtime.saving || service.status(req, store).restarting) {
      return sendJson(res, 409, { error: '正在保存设置或重启服务，请稍后重试' });
    }
    runtime.saving = true;
    try {
      await runtime.updateSettings(portOnly ? { port: body.port } : body);
    } finally {
      runtime.saving = false;
    }
    const network = buildNetworkConfigPayload();
    return sendJson(res, 200, {
      ok: true,
      port: network.savedPort,
      activePort: network.activePort,
      portChanged: activePort !== network.activePort,
      restartRequired: network.restartRequired,
      network,
      message: network.restartRequired ? '监听设置已保存，重启后生效' : '监听设置已保存并生效',
    });
  }

  // PUT /api/config
  if (method === 'PUT' && pathname === '/api/config') {
    const body = await readJsonBody(req);
    const { username, password, accountType, retryCount, retryDelaySec } = body;
    const updated = store.updateConfig({ username, password, accountType, retryCount, retryDelaySec });
    if (body.username !== undefined || body.password || body.accountType !== undefined) client.clearSession();
    return sendJson(res, 200, { config: updated, message: '配置已保存（下次请求将使用新凭据重新登录）' });
  }
}
