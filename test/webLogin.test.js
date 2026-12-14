import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/store.js';
import { webAuth } from '../src/routes/webAuth.js';

function temporaryStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switch-login-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path.join(dir, 'store.json'));
  store.setWebPassword('fixture-only');
  return store;
}

test('waits 10, 20, 30, 60, 120 seconds, stays capped and resets only after a successful login', (t) => {
  let store = temporaryStore(t);
  let now = Date.now();
  let accepted = false;
  let checks = 0;
  const attempt = () => store.attemptWebLogin('fixture-input', () => now);
  for (const seconds of [10, 20, 30, 60, 120, 120, 120]) {
    store = new Store(store.filePath);
    store.verifyWebPassword = () => { checks++; return accepted; };
    const failure = attempt();
    assert.deepEqual(failure, { ok: false, blocked: false, retryAfterMs: seconds * 1000 });
    const count = checks;
    const snapshot = fs.readFileSync(store.filePath, 'utf8');
    accepted = true;
    now += seconds * 1000 - 1;
    assert.deepEqual(attempt(), { ok: false, blocked: true, retryAfterMs: 1 });
    assert.equal(checks, count);
    assert.equal(fs.readFileSync(store.filePath, 'utf8'), snapshot);
    now++;
    assert.equal(store.webLoginWaitMs(now), 0);
    accepted = false;
  }
  accepted = true;
  assert.equal(attempt().ok, true);
  assert.equal(new Store(store.filePath).data.webAuth.loginCooldown, undefined);
  accepted = false;
  assert.equal(attempt().retryAfterMs, 10000);
  store.setWebPassword('replacement-fixture');
  assert.equal(store.webLoginWaitMs(now), 0);
});

test('overlapping form submissions share one verification and do not advance the timer twice', async (t) => {
  const store = temporaryStore(t);
  let checks = 0;
  store.verifyWebPassword = () => { checks++; return false; };
  let release;
  const ready = new Promise((resolve) => { release = resolve; });
  function submit() {
    const req = {
      async *[Symbol.asyncIterator]() {
        await ready;
        yield Buffer.from('{"password":"fixture-input"}');
      },
    };
    const res = {
      writeHead(status) { this.status = status; },
      end(json) { this.data = JSON.parse(json); },
    };
    return webAuth({ method: 'POST', pathname: '/api/web-auth/login', req, res }, { store }).then(() => res);
  }
  const first = submit();
  const second = submit();
  release();
  const responses = await Promise.all([first, second]);
  assert.deepEqual(responses.map((res) => res.status).sort(), [401, 429]);
  assert.equal(checks, 1);
  assert.equal(store.data.webAuth.loginCooldown.failures, 1);
});
