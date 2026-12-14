import http from 'node:http';
import { isIPv6, isIP } from 'node:net';
import { formatEndpoint } from '../public/networkAddresses.js';
import { localUrl, prepareNetworkPatch, resolveBindPlan } from './network.js';
import { refreshedBindings } from './ipAddresses.js';

function listen(options, handleHttpRequest) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handleHttpRequest);
    server.once('error', reject);
    server.listen(options, () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

// Reuse unchanged sockets. Stage additions before committing the settings,
// then retire obsolete listeners without interrupting in-flight requests.
export function createListenerManager(network, store, handleHttpRequest, open = listen) {
  let sockets = new Map();
  let queue = Promise.resolve();
  let timer;
  let stopped = false;
  const retiring = new Set();

  function retire(server) {
    if (retiring.has(server)) return;
    retiring.add(server);
    server.close(() => retiring.delete(server));
  }

  async function apply(input) {
    if (stopped) throw new Error('服务正在关闭');
    const current = store.getPublicConfig();
    const interfaces = network.listInterfaces();
    let patch = input ? prepareNetworkPatch(input, current, interfaces) : null;
    if (network.ENV_HOST && patch && Object.keys(patch).some((key) => key !== 'port')) {
      throw new Error('监听地址由 HOST 环境变量指定，请先移除该变量');
    }
    if (network.ENV_PORT && patch?.port !== undefined && patch.port !== current.port) {
      throw new Error('监听端口由 PORT 环境变量指定，请先移除该变量');
    }
    if (!network.ENV_HOST && patch?.lanBindings === undefined) {
      const lanBindings = refreshedBindings(current, interfaces);
      if (lanBindings) patch = { ...patch, lanBindings, customLanAccess: true };
    }
    const config = { ...current, ...patch };
    const plan = resolveBindPlan(config, interfaces, network.ENV_HOST);
    let port = network.ENV_PORT ?? config.port;
    const samePort = port === network.activePort;
    const next = new Map();
    const staged = [];
    const warnings = [];
    try {
      for (const host of plan.bindHosts) {
        if (samePort && sockets.has(host)) {
          next.set(host, sockets.get(host));
          continue;
        }
        try {
          const server = await open({ host, port, ipv6Only: isIPv6(host) }, (req, res) => {
            if (sockets.get(host) !== server) return res.writeHead(503, { Connection: 'close' }).end();
            // A settings PUT can retire its own listener. Flush that response,
            // then close the connection instead of returning it to keep-alive.
            res.once('finish', () => {
              if (sockets.get(host) !== server) req.socket.end();
            });
            return handleHttpRequest(req, res);
          });
          port = server.address().port;
          staged.push(server);
          next.set(host, server);
        } catch (err) {
          const optionalLoopback = host === '::1' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(err.code);
          if (!next.size || (input && !optionalLoopback)) {
            if (!input) throw err;
            const reason = err.code === 'EADDRINUSE' ? '地址或端口已被占用' : err.code || err.message;
            throw new Error(`${formatEndpoint(host, port)} 监听失败，${reason}。原设置已保留。`, { cause: err });
          }
          warnings.push(`${formatEndpoint(host, port)} 监听失败（${err.code || err.message}）`);
        }
      }
      if (stopped) throw new Error('服务正在关闭');
      if (patch) store.updateConfig(patch);
    } catch (error) {
      for (const server of staged) retire(server);
      throw error;
    }

    const previous = sockets;
    sockets = next;
    for (const [host, server] of previous) if (next.get(host) !== server) retire(server);
    network.activePort = port;
    network.activeBindPlan = plan;
    network.interfaces = interfaces;
    network.activeBoundHosts = [...sockets].map(([host, server]) => isIP(host) ? host : server.address().address);
    network.activeBindWarnings = warnings;
    network.url = localUrl(network.ENV_HOST ? plan.bindHosts[0] : '', port);
    network.managed = true;
  }

  function enqueue(input) {
    const operation = queue.then(() => apply(input));
    queue = operation.catch(() => {});
    return operation;
  }

  return {
    async start({ watch = true } = {}) {
      await enqueue();
      network.updateSettings = enqueue;
      if (watch && !network.ENV_HOST) {
        timer = setInterval(() => {
          enqueue().catch((err) => {
            network.activeBindWarnings = [`网卡刷新失败，将自动重试（${err.message}）`];
          });
        }, 5000);
        timer.unref();
      }
    },
    refresh: () => enqueue(),
    async close() {
      stopped = true;
      clearInterval(timer);
      await queue;
      const drain = [...sockets.values(), ...retiring];
      await Promise.all(drain.map((server) => new Promise((resolve) => {
        server.once('close', resolve);
        retire(server);
      })));
      sockets.clear();
      network.activeBoundHosts = [];
      network.managed = false;
    },
  };
}
