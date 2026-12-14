export function createWebUnlock(api, onUnlocked) {
  const screen = document.getElementById('web-auth-screen');
  const form = document.getElementById('wa-unlock-form');
  const input = document.getElementById('wa-password');
  const toggle = document.getElementById('wa-toggle-pwd');
  const submit = document.getElementById('wa-unlock-btn');
  const error = document.getElementById('wa-unlock-error');
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('console-unlock') : null;
  let deadline = 0;
  let timer;
  let submitting = false;
  let revision = 0;

  const visible = () => !screen.classList.contains('hidden') && !form.classList.contains('hidden');

  function render() {
    clearTimeout(timer);
    const remaining = Math.max(0, deadline - performance.now());
    const seconds = Math.ceil(remaining / 1000);
    input.disabled = toggle.disabled = submit.disabled = submitting || seconds > 0;
    submit.classList.toggle('waiting', seconds > 0);
    if (seconds) {
      submit.textContent = `${seconds} 秒后可重试`;
      // Recompute from a deadline so background tabs never drift.
      timer = setTimeout(render, remaining - (seconds - 1) * 1000 + 1);
      return;
    }
    submit.textContent = submitting ? '验证中…' : '解锁进入控制台';
    if (deadline) {
      deadline = 0;
      error.classList.add('hidden');
      if (visible() && !document.hidden) input.focus();
    }
  }

  function applyWait(ms, wrongPassword = false) {
    if (ms > 0) {
      deadline = performance.now() + ms;
      input.value = '';
      input.type = 'password';
      toggle.textContent = '显示';
      error.textContent = wrongPassword ? '访问密码错误，请稍后重试。' : '登录等待中，请在倒计时结束后重试。';
      error.classList.remove('hidden');
    } else if (deadline) {
      deadline = performance.now();
    }
    render();
  }

  async function sync() {
    if (submitting || document.hidden || !visible()) return;
    const request = ++revision;
    try {
      const status = await api('/api/web-auth/status');
      if (request === revision && visible()) applyWait(status.retryAfterMs);
    } catch {
      // Keep the existing deadline if the service is temporarily unreachable.
    }
  }

  document.addEventListener('visibilitychange', sync);
  window.addEventListener('pageshow', (event) => { if (event.persisted) sync(); });
  channel?.addEventListener('message', sync);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitting || deadline > performance.now()) return;
    revision++;
    submitting = true;
    error.classList.add('hidden');
    render();
    try {
      const data = await api('/api/web-auth/login', {
        method: 'POST', body: { password: input.value },
      });
      input.value = '';
      channel?.postMessage('changed');
      await onUnlocked(data.webAuth);
    } catch (err) {
      if (err.retryAfterMs > 0) {
        applyWait(err.retryAfterMs, err.status === 401);
        channel?.postMessage('changed');
      } else {
        error.textContent = err.message;
        error.classList.remove('hidden');
      }
    } finally {
      submitting = false;
      render();
      if (visible() && !input.disabled) input.select();
    }
  });

  return {
    show(retryAfterMs) {
      revision++;
      input.value = '';
      input.type = 'password';
      toggle.textContent = '显示';
      if (retryAfterMs === undefined) sync();
      else applyWait(retryAfterMs);
      if (!input.disabled) input.focus();
    },
  };
}
