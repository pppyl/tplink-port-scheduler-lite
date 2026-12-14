import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

test('the launcher replaces only the service, keeps settings and rejects requests for a previous instance', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switch-restart-'));
  let launcher, closed;
  t.after(async () => {
    if (launcher?.exitCode === null) launcher.kill();
    await closed;
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const root = fileURLToPath(new URL('../', import.meta.url));
  for (const name of ['src', 'public', 'package.json']) {
    fs.cpSync(path.join(root, name), path.join(dir, name), { recursive: true });
  }
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const base = `http://127.0.0.1:${port}/api/`;
  fs.mkdirSync(path.join(dir, 'data'));
  const file = path.join(dir, 'data', 'store.json');
  const original = JSON.stringify({
    kbpsPerMbps: 1024, config: { lanAccessEnabled: false, port }, legacyImportCompleted: true,
    policies: [{ name: 'saved', enabled: false, triggerTime: '00:02', ports: ['2'] }], logs: [],
  });
  fs.writeFileSync(file, original);
  launcher = spawn(process.execPath, ['src/server.js'], {
    cwd: dir, windowsHide: true,
    env: { ...process.env, AUTO_OPEN: '0', PORT: '', HOST: '', WEB_PASSWORD: '', TPLINK_USERNAME: '', TPLINK_PASSWORD: '' },
  });
  closed = once(launcher, 'close');
  let errors = '';
  launcher.stderr.on('data', (chunk) => { errors += chunk; });
  async function ready(previous) {
    for (let i = 0; i < 100 && launcher.exitCode === null; i++) {
      const state = await fetch(base + 'status', { signal: AbortSignal.timeout(1000) })
        .then((res) => res.json()).catch(() => null);
      if (state?.service?.instanceId && state.service.instanceId !== previous && state.schedulerRunning) {
        assert.equal(state.serverPort, port);
        assert.equal(state.stats.totalPolicies, 1);
        return state.service.instanceId;
      }
      await delay(50);
    }
    assert.fail('Service did not become ready. ' + errors);
  }
  const restart = (instanceId) => fetch(base + 'service/restart', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: new URL(base).origin },
    body: JSON.stringify({ confirm: true, instanceId }),
  });
  let id = await ready();
  for (let i = 0; i < 2; i++) {
    const old = id;
    const accepted = await restart(old);
    assert.equal(accepted.status, 202);
    assert.equal((await accepted.json()).instanceId, old);
    id = await ready(old);
    assert.equal((await restart(old)).status, 409);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  }
});
