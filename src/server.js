import http from 'node:http';
import { spawn } from 'node:child_process';
import { createApp } from './app.js';

const { handleHttpRequest, scheduler, deviceService, network, store } = createApp();
const { activePort, activeBindPlan } = network;
let activeServers = [];

function startListeningOnHost(port, host, extraOpts = {}) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handleHttpRequest);
    const onErr = (err) => {
      srv.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      srv.removeListener('error', onErr);
      resolve(srv);
    };
    srv.once('error', onErr);
    srv.once('listening', onListening);
    srv.listen({ port, host, ...extraOpts });
  });
}

async function startServers(port, plan) {
  const servers = [];
  const boundLanIps = [];
  const warnings = [];

  if (plan.mode === 'all' || plan.mode === 'env_all' || plan.mode === 'env_host' || plan.mode === 'env_local') {
    const primaryHost = plan.bindHosts[0];
    const srv = await startListeningOnHost(port, primaryHost);
    servers.push(srv);
    boundLanIps.push(...plan.exposedLanIps);
    return { servers, boundLanIps, warnings };
  }

  // local_only or selected LAN IPs: always bind 127.0.0.1 first
  const loopbackSrv = await startListeningOnHost(port, '127.0.0.1');
  servers.push(loopbackSrv);

  // Best-effort IPv6 loopback so http://localhost:<port> resolves with zero fallback latency on Windows
  try {
    const loopback6Srv = await startListeningOnHost(port, '::1', { ipv6Only: true });
    servers.push(loopback6Srv);
  } catch {
    // Ignore if IPv6 is disabled or unavailable
  }

  // Bind each explicitly enabled LAN IPv4 address
  for (const ip of plan.exposedLanIps) {
    try {
      const lanSrv = await startListeningOnHost(port, ip);
      servers.push(lanSrv);
      boundLanIps.push(ip);
    } catch (err) {
      warnings.push(`局域网地址 ${ip}:${port} 绑定失败（${err.code || err.message}），已跳过`);
    }
  }

  return { servers, boundLanIps, warnings };
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd.exe', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.on('error', (err) => console.warn('无法自动打开浏览器', err.message));
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.on('error', (err) => console.warn('无法自动打开浏览器', err.message));
      child.unref();
    } else {
      const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child.on('error', (err) => console.warn('无法自动打开浏览器', err.message));
      child.unref();
    }
  } catch {
    // Non-fatal
  }
}

const bootInterfaces = network.interfaces;
const bootIfaceNameMap = new Map(bootInterfaces.map((i) => [i.address, i.name]));


startServers(activePort, activeBindPlan)
  .then(({ servers, boundLanIps, warnings }) => {
    activeServers = servers;
    network.activeBoundLanIps = boundLanIps;
    network.activeBindWarnings = warnings;
    // Only the process that owns the listening port may migrate the live store.
    if (store.migrationPending) store.save();
    scheduler.start();
    const localUrl = network.url;
    console.log('======================================================');
    console.log('  TP-LINK 交换机统一控制台（商云 + 本地直连）已启动');
    console.log(`  本机访问: ${localUrl}`);
    if (boundLanIps.length > 0) {
      for (const ip of boundLanIps) {
        const nicName = bootIfaceNameMap.get(ip);
        console.log(`  局域网访问: http://${ip}:${activePort}${nicName ? `  [${nicName}]` : ''}`);
      }
    } else {
      console.log('  局域网访问: 已关闭（仅限本机访问）');
    }
    if (activeBindPlan.disabledLanIps.length > 0 && boundLanIps.length > 0) {
      console.log(`  已关闭局域网地址: ${activeBindPlan.disabledLanIps.length} 个（可在网页「系统设置」中调整）`);
    }
    for (const w of warnings) {
      console.warn(`  [警告] ${w}`);
    }
    console.log('  提示: 请保持此窗口开启以维持定时限速任务运行');
    console.log('======================================================');
    if (process.env.AUTO_OPEN === '1') {
      openBrowser(localUrl);
    }
  })
  .catch((err) => {
    if (err && err.code === 'EADDRINUSE') {
      const url = network.url;
      console.log('======================================================');
      console.log(`  端口 ${activePort} 已被占用（服务可能已经在运行中）`);
      console.log(`  请直接访问: ${url}`);
      console.log('======================================================');
      if (process.env.AUTO_OPEN === '1') {
        openBrowser(url);
      }
      process.exit(0);
    }
    if (err && err.code === 'EACCES') {
      console.error('======================================================');
      console.error(`  无法监听端口 ${activePort}（权限不足或被 Windows/Hyper-V 保留）`);
      console.error('  解决方法: 可设置环境变量 PORT=3780 临时启动，或在 data\\store.json 中修改 config.port');
      console.error('======================================================');
      process.exit(1);
    }
    console.error('[Server Error]', err);
    process.exit(1);
  });

function shutdown() {
  scheduler.stop();
  if (activeServers.length === 0) {
    process.exit(0);
    return;
  }
  let remaining = activeServers.length;
  const done = () => {
    remaining -= 1;
    if (remaining <= 0) deviceService.drain().then(() => process.exit(0));
  };
  for (const srv of activeServers) {
    try {
      srv.close(done);
    } catch {
      done();
    }
  }
  setTimeout(() => process.exit(0), 15000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
