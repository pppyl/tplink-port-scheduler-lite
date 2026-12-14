import { spawn } from 'node:child_process';
import { createApp } from './app.js';
import { createListenerManager } from './listeners.js';
import { formatEndpoint } from '../public/networkAddresses.js';
import { RESTART_EXIT_CODE } from './serviceControl.js';

const { handleHttpRequest, scheduler, deviceService, network, store } = createApp({
  onRestart: process.connected ? () => shutdown(RESTART_EXIT_CODE) : null,
});
const listeners = createListenerManager(network, store, handleHttpRequest);
let closing = false;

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

listeners.start()
  .then(() => {
    if (closing) return;
    const { activePort, activeBindPlan } = network;
    const bootIfaceNameMap = new Map(network.interfaces.map((i) => [i.address, i.name]));
    const { activeLanIps: boundLanIps, activeLoopbacks, activeBindWarnings: warnings } = network.buildNetworkConfigPayload();
    // Only the process that owns the listening port may migrate the live store.
    if (store.migrationPending) store.save();
    scheduler.start();
    const localUrl = network.url;
    console.log('======================================================');
    console.log('  TP-LINK 交换机统一控制台（商云 + 本地直连）已启动');
    console.log(`  访问地址: ${localUrl}`);
    for (const ip of activeLoopbacks) console.log(`  本机监听: ${formatEndpoint(ip, activePort)}`);
    if (boundLanIps.length > 0) {
      for (const ip of boundLanIps) {
        const nicName = bootIfaceNameMap.get(ip);
        console.log(`  网卡监听: ${formatEndpoint(ip, activePort)}${nicName ? `  [${nicName}]` : ''}`);
      }
    } else if (activeLoopbacks.length && activeBindPlan.mode === 'local_only') {
      console.log('  局域网访问: 已关闭（仅限本机访问）');
    }
    if (activeBindPlan.disabledLanIps.length > 0 && boundLanIps.length > 0) {
      console.log(`  已关闭局域网地址: ${activeBindPlan.disabledLanIps.length} 个（可在网页「系统设置」中调整）`);
    }
    for (const w of warnings) {
      console.warn(`  [警告] ${w}`);
    }
    console.log('  提示: 请保持服务运行。网页保存监听设置后立即生效。');
    console.log('======================================================');
    if (process.env.AUTO_OPEN === '1' && localUrl.startsWith('http://')) {
      openBrowser(localUrl);
    }
  })
  .catch((err) => {
    const { activePort } = network;
    if (err && err.code === 'EADDRINUSE') {
      const url = network.url;
      console.log('======================================================');
      console.log(`  端口 ${activePort} 已被占用（服务可能已经在运行中）`);
      console.log(`  请直接访问: ${url}`);
      console.log('======================================================');
      if (process.env.AUTO_OPEN === '1' && url.startsWith('http://')) {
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

function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  scheduler.stop();
  listeners.close().then(() => deviceService.drain()).then(() => process.exit(code));
  if (!code) setTimeout(() => process.exit(0), 15000).unref();
}

process.on('SIGINT', () => shutdown());
process.on('SIGTERM', () => shutdown());
process.on('disconnect', () => shutdown());
process.on('message', (message) => {
  if (message === 'shutdown') shutdown();
});
