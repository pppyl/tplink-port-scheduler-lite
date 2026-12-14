import { sendJson, readJsonBody } from '../http.js';
import { computeNextRun } from '../scheduler.js';
import { KBPS_PER_MBPS } from '../../public/rateLimits.js';

export async function settings({ req, res, method, pathname }, { store, client, scheduler, inspectLegacyLocalStore, network: { activePort, ENV_PORT, ENV_HOST, buildNetworkConfigPayload } }) {
  // GET /api/status
  if (method === 'GET' && pathname === '/api/status') {
    const now = new Date();
    const policies = store.listPolicies().map((p) => ({
      ...p,
      nextRunAt: computeNextRun(p, now),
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
      kbpsPerMbps: KBPS_PER_MBPS,
      supportsPortRates: true,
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
            triggerTime: upcoming.triggerTime,
            nextRunAt: upcoming.nextRunAt,
          }
        : null,
    });
  }

  // GET /api/config
  if (method === 'GET' && pathname === '/api/config') {
    return sendJson(res, 200, {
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

  // PUT /api/network-config — persist custom port & LAN access settings (takes effect after restart)
  if (method === 'PUT' && pathname === '/api/network-config') {
    const body = await readJsonBody(req);
    const patch = {};
    if (body.port !== undefined) {
      const nextPort = Number(body.port);
      if (!Number.isInteger(nextPort) || nextPort < 1 || nextPort > 65535) {
        return sendJson(res, 400, { error: '端口号必须为 1 - 65535 之间的整数' });
      }
      patch.port = nextPort;
    }
    if (body.lanAccessEnabled !== undefined) {
      patch.lanAccessEnabled = Boolean(body.lanAccessEnabled);
    }
    if (body.disabledLanIps !== undefined) {
      if (!Array.isArray(body.disabledLanIps)) {
        return sendJson(res, 400, { error: '关闭的局域网 IP 列表格式无效' });
      }
      patch.disabledLanIps = body.disabledLanIps;
    }
    store.updateConfig(patch);
    const network = buildNetworkConfigPayload();
    console.log(
      `[Server] 网络设置已保存（重启后生效）: port=${network.savedPort}, lanAccessEnabled=${network.lanAccessEnabled}, disabledLanIps=[${network.disabledLanIps.join(', ')}]`
    );
    return sendJson(res, 200, {
      ok: true,
      network,
      message: network.restartRequired
        ? '网络设置已保存，请重启服务后生效'
        : '网络设置已保存（与当前运行状态一致）',
    });
  }

  // PUT /api/server-port — backward-compatible endpoint to save custom port (takes effect after restart)
  if (method === 'PUT' && pathname === '/api/server-port') {
    const body = await readJsonBody(req);
    const nextPort = Number(body.port);
    if (!Number.isInteger(nextPort) || nextPort < 1 || nextPort > 65535) {
      return sendJson(res, 400, { error: '端口号必须为 1 - 65535 之间的整数' });
    }
    store.updateConfig({ port: nextPort });
    const network = buildNetworkConfigPayload();
    return sendJson(res, 200, {
      ok: true,
      port: nextPort,
      activePort,
      restartRequired: network.restartRequired,
      network,
      message: nextPort === activePort
        ? `当前已运行在端口 ${activePort}`
        : `服务端口已保存为 ${nextPort}，请重启服务后生效`,
    });
  }

  // PUT /api/config
  if (method === 'PUT' && pathname === '/api/config') {
    const body = await readJsonBody(req);
    const updated = store.updateConfig(body);
    if (body.username !== undefined || body.password || body.accountType !== undefined) client.clearSession();
    return sendJson(res, 200, { config: updated, message: '配置已保存（下次请求将使用新凭据重新登录）' });
  }
}
