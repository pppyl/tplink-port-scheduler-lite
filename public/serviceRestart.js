const returnKey = 'console-restart-instance';

// A 202 only acknowledges the request. Wait for a new instance and its
// scheduler, even if the previous process still responds on a pooled socket.
async function waitForRestart(instanceId) {
  const deadline = Date.now() + 35000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      const response = await fetch('/api/status', { cache: 'no-store', signal: AbortSignal.timeout(2000) });
      if (response.status === 401) {
        location.reload();
        return;
      }
      if (!response.ok) continue;
      const status = await response.json();
      const current = status.service?.instanceId;
      if (current && current !== instanceId && status.schedulerRunning && !status.service.restarting) {
        try { sessionStorage.setItem(returnKey, current); } catch { /* Storage may be disabled. */ }
        location.reload();
        return;
      }
    } catch {
      // Connections can fail briefly while the process releases the port.
    }
  }
  throw new Error('尚未确认服务恢复，请刷新页面检查。若仍无法连接，请在项目目录运行 npm start。');
}

export function createServiceRestart(api, networkSettings) {
  const button = document.getElementById('btn-restart-service');
  const label = button.querySelector('span');
  const result = document.getElementById('service-restart-result');
  const form = document.getElementById('network-config-form');
  let current;
  let pending = false;

  function show(type, message) {
    result.className = `callout ${type}`;
    result.textContent = message;
  }

  function sync(service) {
    current = service;
    button.disabled = pending || !service?.canRestart || service.restarting;
    if (!service) show('warn', '正在运行的服务版本较旧，请先从本机重新启动一次。');
    else if (!service.canRestart) show('warn', '请从本机控制台或登录后重启服务。');
  }

  button.addEventListener('click', async () => {
    if (pending || !current?.canRestart) return;
    if (networkSettings.saving) return show('warn', '正在保存监听设置，请保存完成后再重启。');
    const draft = networkSettings.dirty ? '监听设置有未保存的修改。' : '';
    if (!confirm(`确认重启控制台服务？\n\n交换机继续运行，网页和调度器会短暂断开，恢复后自动刷新。\n${draft}重启只加载已保存的配置，页面上未保存的修改会丢失。`)) return;
    pending = true;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    label.textContent = '重启中…';
    form.inert = true;
    show('info', '正在请求重启服务…');
    try {
      const response = await api('/api/service/restart', {
        method: 'POST', body: { confirm: true, instanceId: current.instanceId },
        signal: AbortSignal.timeout(8000),
      });
      show('info', '正在重启控制台服务，等待调度器恢复…');
      await waitForRestart(response.instanceId);
    } catch (err) {
      show('error', err.message);
      pending = false;
      form.inert = false;
      button.removeAttribute('aria-busy');
      label.textContent = '重启服务';
      button.disabled = false;
    }
  });

  function restored(status) {
    let expected;
    try {
      expected = sessionStorage.getItem(returnKey);
      if (!expected) return false;
      sessionStorage.removeItem(returnKey);
    } catch {
      return false;
    }
    if (expected !== status?.service?.instanceId || !status.schedulerRunning) return false;
    show('success', '控制台服务已重启，调度器运行中。');
    return true;
  }

  return { sync, restored };
}
