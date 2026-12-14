const state = {
  view: 'policies',
  webAuth: null,
  status: null,
  devices: [],
  policies: [],
  logs: [],
  config: null,
  network: null,
  networkDraft: {
    port: 3780,
    lanAccessEnabled: true,
    disabledLanIps: new Set(),
  },
  selectedDeviceIndex: null,
  deviceSourceFilter: 'all',
  deviceTab: 'ports',
  legacyLocalImport: null,
  devicePortsMap: new Map(), // deviceIndex -> ports[]
  deviceVlanMap: new Map(), // deviceIndex -> vlanConfig
  selectedPortsForDevice: new Set(),
  selectedVlansForDelete: new Set(),
  selectedPvidPorts: new Set(),
  vlanModalPortStates: new Map(), // portNumber -> 'none' | 'untag' | 'tag'
  portFilter: 'all',
  modalSelectedPorts: new Set(),
  manualContext: null,
  serverTimeOffsetMs: 0,
  chart: {
    portId: '1',
    mode: 'day',
    unit: 'KBps',
    data: null,
  },
  manualChart: {
    mode: 'day',
    unit: 'KBps',
    data: null,
  },
};

const DAY_LABELS = { 0: '周日', 1: '周一', 2: '周二', 3: '周三', 4: '周四', 5: '周五', 6: '周六' };

// ---------- API Helper ----------
async function api(url, options = {}) {
  const opts = {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  };
  if (opts.body && typeof opts.body !== 'string') {
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && data.requireWebAuth && !url.startsWith('/api/web-auth/')) {
      showWebAuthScreen('unlock');
    }
    throw new Error(data.error || `请求失败 (HTTP ${res.status})`);
  }
  return data;
}

function toast(msg, type = 'info', duration = 3500) {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s';
    setTimeout(() => el.remove(), 260);
  }, duration);
}

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTimeShort(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatNextRun(iso) {
  if (!iso) return '未启用';
  const target = new Date(iso);
  const now = new Date(Date.now() + state.serverTimeOffsetMs);
  const pad = (n) => String(n).padStart(2, '0');
  const sameDay = target.toDateString() === now.toDateString();
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const isTomorrow = target.toDateString() === tomorrow.toDateString();
  const dayPrefix = sameDay ? '今天' : isTomorrow ? '明天' : `${pad(target.getMonth() + 1)}-${pad(target.getDate())}`;
  return `${dayPrefix} ${pad(target.getHours())}:${pad(target.getMinutes())}`;
}

function formatDays(days) {
  if (!Array.isArray(days) || days.length === 7) return '每天';
  const sorted = [...days].sort((a, b) => a - b);
  if (sorted.join(',') === '1,2,3,4,5') return '工作日 (周一至周五)';
  if (sorted.join(',') === '0,6') return '周末 (周六、周日)';
  const order = [1, 2, 3, 4, 5, 6, 0];
  return order.filter((d) => days.includes(d)).map((d) => DAY_LABELS[d]).join('、');
}

function renderRatePill(cfg) {
  if (!cfg || cfg.mode === 'keep') {
    return '<span class="pill pill-keep">保持不变</span>';
  }
  if (cfg.mode === 'unlimited' || Number(cfg.mbps) === 0) {
    return '<span class="pill pill-unlimited">不限速</span>';
  }
  return `<span class="pill pill-limit">${escHtml(cfg.mbps)} Mb/s</span>`;
}

function formatThroughput(kbps) {
  if (kbps === null || kbps === undefined) return '—';
  if (kbps === 0) return '0 Kb/s';
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(2)} Mb/s`;
  return `${kbps} Kb/s`;
}

/**
 * Physical switch front-panel layout: odd ports on top row (1,3,5...), even ports on bottom row (2,4,6...).
 */
function orderPortsPhysical(list) {
  const odds = [];
  const evens = [];
  for (const item of list) {
    const num = Number(typeof item === 'object' ? (item.portNumber ?? item.id) : item);
    if (num % 2 === 1) odds.push(item);
    else evens.push(item);
  }
  return [...odds, ...evens];
}

function showWebAuthScreen(mode = 'unlock') {
  document.getElementById('app-shell').classList.add('hidden');
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('web-auth-screen').classList.remove('hidden');

  const isSetup = mode === 'setup';
  document.getElementById('wa-title').textContent = isSetup ? '设置网站访问密码' : '输入网站访问密码';
  document.getElementById('wa-subtitle').textContent = isSetup
    ? '本网站采用纯密码保护（无需账号），首次进入可立即设置访问密码'
    : 'TP-LINK 交换机统一控制台已开启访问密码保护（无需账号）';

  document.getElementById('wa-unlock-form').classList.toggle('hidden', isSetup);
  document.getElementById('wa-setup-form').classList.toggle('hidden', !isSetup);
  document.getElementById('wa-unlock-error').classList.add('hidden');
  document.getElementById('wa-setup-error').classList.add('hidden');

  if (isSetup) {
    document.getElementById('wa-setup-password').value = '';
    document.getElementById('wa-setup-confirm').value = '';
    setTimeout(() => document.getElementById('wa-setup-password').focus(), 50);
  } else {
    document.getElementById('wa-password').value = '';
    setTimeout(() => document.getElementById('wa-password').focus(), 50);
  }
}

function showLoginScreen() {
  document.getElementById('web-auth-screen').classList.add('hidden');
  document.getElementById('app-shell').classList.add('hidden');
  document.getElementById('login-screen').classList.remove('hidden');
  document.getElementById('login-error').classList.add('hidden');
  document.getElementById('login-password').value = '';
  setTimeout(() => document.getElementById('login-username').focus(), 50);
}

function showAppShell() {
  document.getElementById('web-auth-screen').classList.add('hidden');
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('app-shell').classList.remove('hidden');
}

function updateWebAuthUi() {
  const wa = state.webAuth || {};
  const lockBtn = document.getElementById('btn-web-lock');
  if (lockBtn) lockBtn.classList.toggle('hidden', !wa.enabled);

  const pill = document.getElementById('web-auth-status-pill');
  const curGroup = document.getElementById('was-current-group');
  const newLabel = document.getElementById('was-new-label');
  const saveBtn = document.getElementById('was-save-btn');
  const revokeBtn = document.getElementById('was-revoke-btn');
  const disableBtn = document.getElementById('was-disable-btn');
  const curInput = document.getElementById('was-current-pwd');
  const newInput = document.getElementById('was-new-pwd');
  const cfmInput = document.getElementById('was-confirm-pwd');
  if (!pill) return;

  if (wa.viaEnv) {
    pill.className = 'pill pill-ok';
    pill.textContent = '环境变量已开启';
    curGroup.classList.add('hidden');
    newInput.disabled = true;
    cfmInput.disabled = true;
    saveBtn.disabled = true;
    saveBtn.textContent = '由 WEB_PASSWORD 控制';
    revokeBtn.classList.remove('hidden');
    disableBtn.classList.add('hidden');
  } else if (wa.enabled) {
    pill.className = 'pill pill-ok';
    pill.textContent = '已开启保护';
    curGroup.classList.remove('hidden');
    curInput.disabled = false;
    newInput.disabled = false;
    cfmInput.disabled = false;
    newLabel.textContent = '新访问密码（至少 4 位）';
    saveBtn.disabled = false;
    saveBtn.textContent = '修改访问密码';
    revokeBtn.classList.remove('hidden');
    disableBtn.classList.remove('hidden');
  } else {
    pill.className = 'pill pill-offline';
    pill.textContent = '未开启';
    curGroup.classList.add('hidden');
    newInput.disabled = false;
    cfmInput.disabled = false;
    newLabel.textContent = '设置访问密码（至少 4 位）';
    saveBtn.disabled = false;
    saveBtn.textContent = '开启密码保护';
    revokeBtn.classList.add('hidden');
    disableBtn.classList.add('hidden');
  }
}

async function loadWebAuthStatus() {
  const data = await api('/api/web-auth/status');
  state.webAuth = data;
  updateWebAuthUi();
  return data;
}

function setRefreshStamp(id, mode, label = '') {
  const el = document.getElementById(id);
  if (!el) return;
  if (mode === 'loading') {
    el.className = 'refresh-stamp syncing';
    el.innerHTML = `<span class="spin-dot"></span>${escHtml(label || '正在刷新...')}`;
  } else if (mode === 'done') {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const hhmmss = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    el.className = 'refresh-stamp';
    el.textContent = `${label || '已更新'} ${hhmmss}`;
  } else {
    el.className = 'refresh-stamp';
    el.textContent = label || '';
  }
}

let lastAutoCloudSyncAt = 0;

// ---------- Navigation ----------
function switchView(viewName) {
  state.view = viewName;
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  document.querySelectorAll('.view').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${viewName}`);
  });

  if (viewName === 'policies') {
    loadPolicies();
    return;
  }
  if (viewName === 'logs') {
    loadLogs();
    loadStatus();
    return;
  }
  if (viewName === 'settings') {
    loadConfig();
    loadWebAuthStatus().catch(() => {});
    loadStatus();
    return;
  }
  if (viewName === 'devices') {
    refreshDevicesViewOnEnter();
  }
}

async function refreshDevicesViewOnEnter() {
  const prevSelected = state.selectedDeviceIndex;
  const shouldCloudSync = Boolean(state.status?.configured) && (Date.now() - lastAutoCloudSyncAt > 15000);
  if (shouldCloudSync) lastAutoCloudSyncAt = Date.now();

  await loadDevices(shouldCloudSync, { quiet: true });
  const idx = state.selectedDeviceIndex;
  if (!idx || !prevSelected) return;
  const dev = state.devices.find((d) => d.deviceIndex === idx);
  if (!dev) return;

  if (state.deviceTab === 'vlan') {
    const hasCachedVlan = state.deviceVlanMap.has(idx);
    loadDeviceVlan(idx, hasCachedVlan);
  } else {
    const hasCachedPorts = state.devicePortsMap.has(idx);
    loadDevicePorts(idx, hasCachedPorts);
    if (dev.source !== 'local') {
      if (state.chart.data) {
        requestAnimationFrame(() => rerenderActiveCharts());
      }
      loadPortChart(idx, state.chart.portId || '1', state.chart.mode, Boolean(state.chart.data));
    }
  }
}

// ---------- Live Clock & Status ----------
function tickClock() {
  const now = new Date(Date.now() + state.serverTimeOffsetMs);
  const pad = (n) => String(n).padStart(2, '0');
  document.getElementById('server-clock').textContent =
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  document.getElementById('server-date').textContent =
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${DAY_LABELS[now.getDay()]}`;
}

async function loadStatus() {
  try {
    const data = await api('/api/status');
    state.status = data;
    state.serverTimeOffsetMs = new Date(data.serverTime).getTime() - Date.now();

    document.getElementById('stat-enabled').textContent =
      `${data.stats.enabledPolicies} / ${data.stats.totalPolicies}`;
    document.getElementById('nav-policy-count').textContent = data.stats.totalPolicies;
    document.getElementById('nav-device-count').textContent = data.stats.cachedDevices;
    document.getElementById('stat-devices').textContent = `${data.stats.cachedDevices} 台`;

    if (data.nextPolicy) {
      document.getElementById('stat-next-time').textContent =
        `${formatNextRun(data.nextPolicy.nextRunAt)} · ${data.nextPolicy.name}`;
      document.getElementById('stat-next-detail').textContent =
        `${data.nextPolicy.deviceName} · 端口 ${data.nextPolicy.ports.join(', ')}`;
    } else {
      document.getElementById('stat-next-time').textContent = '暂无待执行策略';
      document.getElementById('stat-next-detail').textContent = '点击右上角“新建定时策略”开始配置';
    }

    const sessionPill = document.getElementById('session-pill');
    const sessionText = document.getElementById('session-text');
    const logoutBtn = document.getElementById('btn-logout-account');
    sessionPill.classList.toggle('online', Boolean(data.session.loggedIn));
    if (data.session.loggedIn) {
      sessionText.textContent = `商云: ${data.session.username}`;
      if (logoutBtn) logoutBtn.textContent = '切换';
    } else if (data.configured) {
      sessionText.textContent = `商云待连: ${data.session.username}`;
      if (logoutBtn) logoutBtn.textContent = '切换';
    } else {
      sessionText.textContent = `本地模式 (商云未登录)`;
      if (logoutBtn) logoutBtn.textContent = '登录';
    }

    state.legacyLocalImport = data.legacyLocalImport || null;
    updateLegacyImportButton();
  } catch (err) {
    console.error('loadStatus failed:', err);
  }
}

function updateLegacyImportButton() {
  const btn = document.getElementById('btn-import-legacy-local');
  if (!btn) return;
  const info = state.legacyLocalImport;
  if (info && info.available && info.unimportedCount > 0) {
    btn.textContent = `导入旧本地版 (${info.unimportedCount}台)`;
    btn.classList.remove('hidden');
  } else {
    btn.classList.add('hidden');
  }
}

// ---------- Devices & Ports ----------
async function loadDevices(forceRefresh = false, { quiet = false } = {}) {
  const btns = [
    document.getElementById('btn-sync-devices-top'),
    document.getElementById('btn-refresh-devices'),
    document.getElementById('pm-refresh-devices'),
  ].filter(Boolean);
  btns.forEach((b) => (b.disabled = true));
  const devRefreshBtn = document.getElementById('btn-refresh-devices');
  if (devRefreshBtn && forceRefresh) devRefreshBtn.textContent = '同步中...';

  try {
    if (forceRefresh && !quiet) toast('正在连接 TP-LINK 商用云同步设备...', 'info', 2500);
    const data = await api(`/api/devices${forceRefresh ? '?refresh=1' : ''}`);
    state.devices = data.devices || [];
    state.legacyLocalImport = data.legacyLocalImport || state.legacyLocalImport;
    updateLegacyImportButton();

    const cloudCnt = state.devices.filter((d) => d.source !== 'local').length;
    const localCnt = state.devices.filter((d) => d.source === 'local').length;
    document.getElementById('stat-devices').textContent = `${state.devices.length} 台`;
    document.getElementById('nav-device-count').textContent = state.devices.length;
    const metaParts = [];
    if (cloudCnt > 0) metaParts.push(`商云 ${cloudCnt} 台`);
    if (localCnt > 0) metaParts.push(`本地 ${localCnt} 台`);
    if (data.updatedAt) metaParts.push(`更新于 ${formatTimeShort(data.updatedAt)}`);
    document.getElementById('stat-devices-meta').textContent = metaParts.join(' · ') || '点击“同步云端设备”或添加本地交换机';

    populateDeviceSelects();
    renderDeviceCards();
    renderPolicies();
    if (forceRefresh && !quiet) {
      toast(`云端同步成功，当前共 ${state.devices.length} 台设备（商云 ${cloudCnt} / 本地 ${localCnt}）`, 'success');
    }

    // Keep selection valid or auto-select first device
    if (state.selectedDeviceIndex && !state.devices.some((d) => d.deviceIndex === state.selectedDeviceIndex)) {
      state.selectedDeviceIndex = null;
      document.getElementById('device-detail-panel').classList.add('hidden');
    }
    if (state.devices.length > 0 && !state.selectedDeviceIndex) {
      selectDevice(state.devices[0].deviceIndex, false);
    }
    loadStatus();
  } catch (err) {
    if (!quiet) toast(`同步设备失败: ${err.message}`, 'error', 5000);
  } finally {
    btns.forEach((b) => (b.disabled = false));
    if (devRefreshBtn) devRefreshBtn.textContent = '同步云端设备';
  }
}

function populateDeviceSelects() {
  const optionsHtml = state.devices
    .map((d) => {
      const tag = d.source === 'local' ? '[本地]' : '[商云]';
      return `<option value="${escHtml(d.deviceIndex)}">${tag} ${escHtml(d.deviceName)} (${escHtml(d.deviceModel || d.ip)})</option>`;
    })
    .join('');

  for (const id of ['policy-filter-device', 'log-filter-device']) {
    const sel = document.getElementById(id);
    const prev = sel.value;
    sel.innerHTML = `<option value="">全部设备</option>${optionsHtml}`;
    sel.value = prev;
  }

  const pmSel = document.getElementById('pm-device');
  const prevPm = pmSel.value;
  pmSel.innerHTML = `<option value="">请选择设备...</option>${optionsHtml}`;
  if (prevPm && state.devices.some((d) => d.deviceIndex === prevPm)) {
    pmSel.value = prevPm;
  } else if (state.devices.length > 0 && !prevPm) {
    pmSel.value = state.devices[0].deviceIndex;
  }
}

function renderDeviceCards() {
  const container = document.getElementById('device-cards');
  const cloudCount = state.devices.filter((d) => d.source !== 'local').length;
  const localCount = state.devices.filter((d) => d.source === 'local').length;

  const filterBar = document.getElementById('device-source-bar');
  if (filterBar) {
    filterBar.classList.toggle('hidden', state.devices.length === 0);
    const dAll = document.getElementById('dsf-all');
    const dCloud = document.getElementById('dsf-cloud');
    const dLocal = document.getElementById('dsf-local');
    if (dAll) dAll.textContent = state.devices.length;
    if (dCloud) dCloud.textContent = cloudCount;
    if (dLocal) dLocal.textContent = localCount;
  }

  if (state.devices.length === 0) {
    container.innerHTML = '<div class="empty-box">暂无交换机，请点击右上角 <strong>“+ 添加本地交换机”</strong> 或 <strong>“同步云端设备”</strong></div>';
    return;
  }

  const visible = state.devices.filter((d) => {
    if (state.deviceSourceFilter === 'cloud') return d.source !== 'local';
    if (state.deviceSourceFilter === 'local') return d.source === 'local';
    return true;
  });

  if (visible.length === 0) {
    container.innerHTML = '<div class="empty-box">当前分类下暂无交换机</div>';
    return;
  }

  container.innerHTML = visible
    .map((d) => {
      const isLocal = d.source === 'local';
      const selected = d.deviceIndex === state.selectedDeviceIndex ? 'selected' : '';
      const sourceBadge = isLocal
        ? '<span class="pill pill-local">本地直连</span>'
        : '<span class="pill pill-cloud">商云</span>';
      const statusBadge = isLocal
        ? `<button type="button" class="card-mini-btn btn-edit-local" data-local-id="${escHtml(d.id)}" title="编辑本地交换机">编辑</button><button type="button" class="card-mini-btn danger btn-del-local" data-local-id="${escHtml(d.id)}" title="删除本地交换机">删除</button>`
        : `<button type="button" class="card-mini-btn btn-rename-device" data-device="${escHtml(d.deviceIndex)}" title="修改商云设备名称">改名</button><span class="pill ${d.online ? 'pill-ok' : 'pill-offline'}">${d.online ? '在线' : '离线'}</span>`;
      const protoText = d.protocol === 'slpLocal' ? 'SLP JSON' : d.protocol === 'easySmart' ? 'Easy Smart' : '自动识别';
      return `
        <div class="device-card ${selected}" data-device="${escHtml(d.deviceIndex)}">
          <div class="device-card-head">
            <div class="device-head-left">
              <div class="device-name">${escHtml(d.deviceName)}</div>
              ${sourceBadge}
            </div>
            <div class="device-head-right">${statusBadge}</div>
          </div>
          <div class="device-meta-grid">
            <div class="device-meta-item"><span class="device-meta-label">型号</span><span class="device-meta-val">${escHtml(d.deviceModel || '—')}</span></div>
            <div class="device-meta-item"><span class="device-meta-label">${isLocal ? '地址' : 'IP'}</span><span class="device-meta-val mono">${escHtml(isLocal ? d.host : (d.ip || '—'))}</span></div>
            <div class="device-meta-item"><span class="device-meta-label">MAC</span><span class="device-meta-val mono">${escHtml(d.mac || '—')}</span></div>
            <div class="device-meta-item"><span class="device-meta-label">${isLocal ? '协议' : '项目'}</span><span class="device-meta-val">${escHtml(isLocal ? `${protoText} · ${d.portCount || 24}口` : (d.projectName || '—'))}</span></div>
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.device-card').forEach((card) => {
    card.addEventListener('click', (ev) => {
      if (ev.target.closest('.card-mini-btn')) return;
      selectDevice(card.dataset.device, true);
    });
  });

  container.querySelectorAll('.btn-rename-device').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const dev = state.devices.find((d) => d.deviceIndex === btn.dataset.device);
      if (dev) promptRenameDevice(dev);
    });
  });

  container.querySelectorAll('.btn-edit-local').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const sw = state.devices.find((d) => d.source === 'local' && d.id === btn.dataset.localId);
      if (sw) openLocalSwitchModal(sw);
    });
  });

  container.querySelectorAll('.btn-del-local').forEach((btn) => {
    btn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      const sw = state.devices.find((d) => d.source === 'local' && d.id === btn.dataset.localId);
      if (!sw || !confirm(`确定删除本地交换机【${sw.deviceName}】吗？`)) return;
      try {
        await api(`/api/local-switches/${encodeURIComponent(sw.id)}`, { method: 'DELETE' });
        toast(`已删除本地交换机 ${sw.deviceName}`, 'success');
        await loadDevices(false);
      } catch (err) {
        toast(`删除失败: ${err.message}`, 'error');
      }
    });
  });
}

function switchDeviceTab(tabName) {
  state.deviceTab = tabName;
  document.querySelectorAll('#device-subtabs .subtab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.devTab === tabName);
  });
  document.querySelectorAll('.dev-tab-pane').forEach((pane) => {
    pane.classList.toggle('active', pane.id === `dev-tab-${tabName}`);
  });
  const idx = state.selectedDeviceIndex;
  if (!idx) return;
  const dev = state.devices.find((d) => d.deviceIndex === idx);

  if (tabName === 'vlan') {
    const hasCached = state.deviceVlanMap.has(idx);
    if (hasCached) renderDeviceVlan(idx);
    loadDeviceVlan(idx, hasCached);
  } else if (tabName === 'ports') {
    const hasCached = state.devicePortsMap.has(idx);
    loadDevicePorts(idx, hasCached);
    if (dev && dev.source !== 'local') {
      if (state.chart.data) {
        requestAnimationFrame(() => rerenderActiveCharts());
      }
      loadPortChart(idx, state.chart.portId || '1', state.chart.mode, Boolean(state.chart.data));
    }
  }
}

async function selectDevice(deviceIndex, fetchNow = true) {
  state.selectedDeviceIndex = deviceIndex;
  state.selectedPortsForDevice.clear();
  state.selectedVlansForDelete.clear();
  state.selectedPvidPorts.clear();
  renderDeviceCards();

  const dev = state.devices.find((d) => d.deviceIndex === deviceIndex);
  if (!dev) return;

  const isLocal = dev.source === 'local';
  document.getElementById('device-detail-panel').classList.remove('hidden');
  document.getElementById('selected-device-title').textContent = `${dev.deviceName}${dev.deviceModel ? ` (${dev.deviceModel})` : ''}`;
  document.getElementById('selected-device-meta').textContent = isLocal
    ? `本地直连 · 地址: ${dev.host} · MAC: ${dev.mac || '—'} · 固件: ${dev.firmwareVer || '—'}`
    : `商云设备 · IP: ${dev.ip || '—'} · MAC: ${dev.mac || '—'} · 固件: ${dev.firmwareVer || '—'}`;

  // Show rate-history chart only for cloud devices (local switches do not store cloud history)
  const chartCard = document.getElementById('port-chart-card');
  if (chartCard) {
    chartCard.classList.toggle('hidden', isLocal);
  }

  if (fetchNow || !state.devicePortsMap.has(deviceIndex)) {
    await loadDevicePorts(deviceIndex);
  } else {
    renderDevicePorts(deviceIndex);
  }

  if (!isLocal) {
    loadPortChart(deviceIndex, state.chart.portId || '1', state.chart.mode);
  }

  if (state.deviceTab === 'vlan') {
    await loadDeviceVlan(deviceIndex);
  }
}

async function loadDevicePorts(deviceIndex, silent = false) {
  const dev = state.devices.find((d) => d.deviceIndex === deviceIndex);
  if (!dev) return;

  const tbody = document.getElementById('ports-tbody');
  const grid = document.getElementById('switch-panel-grid');
  if (state.selectedDeviceIndex === deviceIndex) {
    setRefreshStamp('ports-refresh-stamp', 'loading', '正在刷新端口...');
  }
  if (!silent) {
    tbody.innerHTML = '<tr><td colspan="9" class="empty-cell">正在从交换机读取端口实时配置...</td></tr>';
    grid.innerHTML = '<div style="grid-column:1/-1;color:#94a3b8;text-align:center;padding:18px;">正在读取端口状态...</div>';
  }

  try {
    const qs = dev.source === 'local' ? '' : `?projectId=${encodeURIComponent(dev.projectId || '')}`;
    const data = await api(`/api/devices/${encodeURIComponent(deviceIndex)}/ports${qs}`);
    state.devicePortsMap.set(deviceIndex, data.ports || []);
    if (state.selectedDeviceIndex === deviceIndex) {
      renderDevicePorts(deviceIndex);
      setRefreshStamp('ports-refresh-stamp', 'done', '已刷新');
    }
    return data.ports || [];
  } catch (err) {
    if (state.selectedDeviceIndex === deviceIndex) {
      setRefreshStamp('ports-refresh-stamp', 'idle', '');
    }
    if (!silent) {
      tbody.innerHTML = `<tr><td colspan="9" class="empty-cell error-text">读取端口失败: ${escHtml(err.message)}</td></tr>`;
      grid.innerHTML = '';
      toast(`读取端口失败: ${err.message}`, 'error', 5000);
    }
    return [];
  }
}

function renderDevicePorts(deviceIndex) {
  const ports = state.devicePortsMap.get(deviceIndex) || [];
  const grid = document.getElementById('switch-panel-grid');
  const tbody = document.getElementById('ports-tbody');

  // Populate port selector dropdown for the rate curve chart
  const chartSel = document.getElementById('chart-port-select');
  if (chartSel && ports.length > 0) {
    const prevVal = state.chart.portId || '1';
    chartSel.innerHTML = ports
      .map((p) => `<option value="${escHtml(p.id)}">端口 ${escHtml(p.id)}${p.comment ? ' · ' + escHtml(p.comment) : ''}${p.status === 'on' ? ' (' + escHtml(p.speed) + ')' : ''}</option>`)
      .join('');
    if (ports.some((p) => p.id === prevVal)) chartSel.value = prevVal;
    else {
      state.chart.portId = ports[0].id;
      chartSel.value = ports[0].id;
    }
    updateChartLimitBadge(deviceIndex, chartSel.value);
  }

  // Summary chips in switch chassis header
  const upCount = ports.filter((p) => p.enable !== 'off' && p.status === 'on').length;
  const limitedCount = ports.filter((p) => p.ingressMbps > 0 || p.egressMbps > 0).length;
  const offCount = ports.filter((p) => p.enable === 'off').length;
  const summaryEl = document.getElementById('chassis-port-summary');
  if (summaryEl) {
    summaryEl.innerHTML = ports.length > 0
      ? `
        <span class="chassis-stat-chip is-up">已连接 ${upCount}/${ports.length}</span>
        <span class="chassis-stat-chip is-limited">已限速 ${limitedCount}</span>
        ${offCount > 0 ? `<span class="chassis-stat-chip">已关闭 ${offCount}</span>` : ''}
      `
      : '';
  }

  // Update port table filter counts
  const cntAll = document.getElementById('pf-count-all');
  const cntUp = document.getElementById('pf-count-up');
  const cntLim = document.getElementById('pf-count-limited');
  if (cntAll) cntAll.textContent = ports.length;
  if (cntUp) cntUp.textContent = upCount;
  if (cntLim) cntLim.textContent = limitedCount;

  // Arrange like a real switch: odd ports on top row (1,3,5..23), even ports on bottom row (2,4,6..24)
  const cols = Math.max(1, Math.ceil(ports.length / 2));
  grid.style.gridTemplateColumns = `repeat(${cols}, minmax(76px, 1fr))`;
  const physicalPorts = orderPortsPhysical(ports);

  grid.innerHTML = physicalPorts
    .map((p) => {
      const isSelected = state.selectedPortsForDevice.has(p.id);
      const isLimited = p.ingressMbps > 0 || p.egressMbps > 0;
      const isOff = p.enable === 'off';
      const isUp = !isOff && p.status === 'on';
      const ledClass = isOff ? 'led-off' : isUp ? 'led-up' : 'led-down';
      const stateClasses = [
        isSelected ? 'selected' : '',
        isOff ? 'is-off' : isUp ? 'is-up' : 'is-idle',
        isLimited ? 'is-limited' : '',
      ].filter(Boolean).join(' ');

      let limitSummary = '不限速';
      if (p.ingressMbps > 0 && p.egressMbps > 0) {
        limitSummary = `↓${p.ingressMbps} ↑${p.egressMbps}`;
      } else if (p.ingressMbps > 0) {
        limitSummary = `入 ${p.ingressMbps}M`;
      } else if (p.egressMbps > 0) {
        limitSummary = `出 ${p.egressMbps}M`;
      }

      const tip = `端口 ${p.id}${p.comment ? ' (' + p.comment + ')' : ''}\n状态: ${isOff ? '已关闭' : isUp ? p.speed : '未连接'}\n入口限速: ${p.ingressMbps > 0 ? p.ingressMbps + ' Mb/s' : '不限速'}\n出口限速: ${p.egressMbps > 0 ? p.egressMbps + ' Mb/s' : '不限速'}`;

      return `
        <div class="port-tile ${stateClasses}" data-port="${escHtml(p.id)}" title="${escHtml(tip)}">
          <div class="port-tile-top">
            <i class="led ${ledClass}"></i>
            <span>${escHtml(p.id)}</span>
            ${isLimited ? '<i class="led led-limited"></i>' : ''}
          </div>
          <div class="port-tile-sub">${isUp ? escHtml(p.speed) : (isOff ? '已关闭' : '空闲')}</div>
          <div class="port-tile-limit">${escHtml(limitSummary)}</div>
        </div>
      `;
    })
    .join('');

  grid.querySelectorAll('.port-tile').forEach((tile) => {
    tile.addEventListener('click', () => {
      const pid = tile.dataset.port;
      if (state.selectedPortsForDevice.has(pid)) {
        state.selectedPortsForDevice.delete(pid);
      } else {
        state.selectedPortsForDevice.add(pid);
      }
      renderDevicePorts(deviceIndex);
    });
  });

  // Apply filter & search for Ports Table
  const searchKw = (document.getElementById('port-table-search')?.value || '').trim().toLowerCase();
  const filteredPorts = ports.filter((p) => {
    if (state.portFilter === 'up' && !(p.enable !== 'off' && p.status === 'on')) return false;
    if (state.portFilter === 'limited' && !(p.ingressMbps > 0 || p.egressMbps > 0)) return false;
    if (searchKw) {
      const hay = `端口${p.id} ${p.id} ${p.comment || ''} ${p.speed || ''}`.toLowerCase();
      if (!hay.includes(searchKw)) return false;
    }
    return true;
  });

  const dev = state.devices.find((d) => d.deviceIndex === deviceIndex);
  const isLocal = dev?.source === 'local';

  if (filteredPorts.length === 0) {
    tbody.innerHTML = '<tr><td colspan="9" class="empty-cell">当前筛选条件下没有匹配的端口</td></tr>';
  } else {
    tbody.innerHTML = filteredPorts
      .map((p) => {
        const isChecked = state.selectedPortsForDevice.has(p.id);
        const isCharted = !isLocal && String(state.chart.portId) === String(p.id);
        const checked = isChecked ? 'checked' : '';
        const rowClass = [
          isChecked ? 'row-selected' : '',
          isCharted ? 'row-chart-active' : '',
        ].filter(Boolean).join(' ');

        const statusHtml =
          p.enable === 'off'
            ? '<span class="pill pill-err">已关闭</span>'
            : p.status === 'on'
            ? `<span class="pill pill-ok">${escHtml(p.speed)} ${p.duplex === 'full' ? '全双工' : '半双工'}</span>`
            : '<span class="pill pill-offline">未连接</span>';
        const pvidHtml = `<span class="pill pill-pvid">${escHtml(p.pvid || '1')}</span>`;
        const inPill = p.ingressMbps > 0
          ? `<span class="pill pill-limit">${escHtml(p.ingressMbps)} Mb/s</span>`
          : '<span class="pill pill-unlimited">不限速</span>';
        const outPill = p.egressMbps > 0
          ? `<span class="pill pill-limit">${escHtml(p.egressMbps)} Mb/s</span>`
          : '<span class="pill pill-unlimited">不限速</span>';

        const upZero = !p.liveUpBps || Number(p.liveUpBps) === 0;
        const downZero = !p.liveDownBps || Number(p.liveDownBps) === 0;
        const throughputHtml = p.liveUpBps === null && p.liveDownBps === null
          ? '<span class="muted">—</span>'
          : `<div class="throughput-cell">
              <span class="tp-line ${upZero ? 'is-zero' : ''}"><span class="tp-arrow-up">↑</span>${formatThroughput(p.liveUpBps)}</span>
              <span class="tp-line ${downZero ? 'is-zero' : ''}"><span class="tp-arrow-down">↓</span>${formatThroughput(p.liveDownBps)}</span>
            </div>`;
        const chartBtnHtml = isLocal
          ? ''
          : `<button class="btn btn-soft btn-xs btn-port-chart ${isCharted ? 'active' : ''}" data-port="${escHtml(p.id)}">${isCharted ? '曲线中' : '曲线'}</button>`;

        return `
          <tr class="${rowClass}">
            <td><input type="checkbox" class="port-row-check" data-port="${escHtml(p.id)}" ${checked} /></td>
            <td><strong>端口 ${escHtml(p.id)}</strong></td>
            <td class="port-comment-td" data-port="${escHtml(p.id)}">
              <div class="port-comment-cell" data-port="${escHtml(p.id)}" title="点击修改端口备注">
                <span class="port-comment-text ${p.comment ? '' : 'empty'}">${p.comment ? escHtml(p.comment) : '—'}</span>
                <span class="port-comment-edit-hint">编辑</span>
              </div>
            </td>
            <td>${statusHtml}</td>
            <td>${pvidHtml}</td>
            <td>${inPill}</td>
            <td>${outPill}</td>
            <td>${throughputHtml}</td>
            <td>
              <div class="row-actions">
                ${chartBtnHtml}
                <button class="btn btn-secondary btn-xs btn-port-manual" data-port="${escHtml(p.id)}">改限速</button>
                <button class="btn btn-primary btn-xs btn-port-schedule" data-port="${escHtml(p.id)}">加定时</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  tbody.querySelectorAll('.port-row-check').forEach((chk) => {
    chk.addEventListener('change', () => {
      const pid = chk.dataset.port;
      if (chk.checked) state.selectedPortsForDevice.add(pid);
      else state.selectedPortsForDevice.delete(pid);
      renderDevicePorts(deviceIndex);
    });
  });

  tbody.querySelectorAll('.port-comment-cell').forEach((cell) => {
    cell.addEventListener('click', () => startInlinePortCommentEdit(deviceIndex, cell.dataset.port));
  });

  tbody.querySelectorAll('.btn-port-chart').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.chart.portId = btn.dataset.port;
      const sel = document.getElementById('chart-port-select');
      if (sel) sel.value = btn.dataset.port;
      updateChartLimitBadge(deviceIndex, btn.dataset.port);
      renderDevicePorts(deviceIndex);
      loadPortChart(deviceIndex, btn.dataset.port, state.chart.mode);
      document.getElementById('port-chart-card')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  });

  tbody.querySelectorAll('.btn-port-manual').forEach((btn) => {
    btn.addEventListener('click', () => openManualModal(deviceIndex, [btn.dataset.port]));
  });

  tbody.querySelectorAll('.btn-port-schedule').forEach((btn) => {
    btn.addEventListener('click', () => {
      openPolicyModal(null, { deviceIndex, ports: [btn.dataset.port] });
    });
  });

  // Update batch bar
  const selectedArr = [...state.selectedPortsForDevice].sort((a, b) => Number(a) - Number(b));
  document.getElementById('selected-ports-count').textContent = selectedArr.length;
  document.getElementById('selected-ports-preview').textContent =
    selectedArr.length > 0 ? `（端口 ${selectedArr.join(', ')}）` : '';
  document.getElementById('btn-manual-limit-selected').disabled = selectedArr.length === 0;
  document.getElementById('btn-schedule-selected').disabled = selectedArr.length === 0;
  document.getElementById('ports-check-all').checked = ports.length > 0 && selectedArr.length === ports.length;
}

async function promptRenameDevice(dev) {
  const nextName = prompt(`请输入设备【${dev.deviceName}】的新名称（1-40字符）：`, dev.deviceName || '');
  if (nextName === null) return;
  const trimmed = nextName.trim();
  if (!trimmed) return toast('设备名称不能为空', 'error');
  if (trimmed === dev.deviceName) return;
  try {
    await api(`/api/devices/${encodeURIComponent(dev.deviceIndex)}/name`, {
      method: 'PUT',
      body: { deviceName: trimmed, projectId: dev.projectId || '' },
    });
    dev.deviceName = trimmed;
    renderDeviceCards();
    populateDeviceSelects();
    renderPolicies();
    if (state.selectedDeviceIndex === dev.deviceIndex) {
      document.getElementById('selected-device-title').textContent =
        `${dev.deviceName}${dev.deviceModel ? ` (${dev.deviceModel})` : ''}`;
    }
    toast(`设备名称已更新为【${trimmed}】`, 'success');
  } catch (err) {
    toast(`修改设备名称失败: ${err.message}`, 'error', 5000);
  }
}

function startInlinePortCommentEdit(deviceIndex, portId) {
  const dev = state.devices.find((d) => d.deviceIndex === deviceIndex);
  const ports = state.devicePortsMap.get(deviceIndex) || [];
  const portObj = ports.find((p) => String(p.id) === String(portId));
  const td = document.querySelector(`#ports-tbody td.port-comment-td[data-port="${CSS.escape(String(portId))}"]`);
  if (!dev || !portObj || !td) return;

  const origVal = portObj.comment || '';
  td.innerHTML = `
    <div class="port-comment-editor">
      <input type="text" class="input pce-input" maxlength="32" value="${escHtml(origVal)}" placeholder="输入端口备注（留空清空）" />
      <button type="button" class="btn btn-primary btn-xs pce-save">保存</button>
      <button type="button" class="btn btn-ghost btn-xs pce-cancel">取消</button>
    </div>
  `;
  const input = td.querySelector('.pce-input');
  const saveBtn = td.querySelector('.pce-save');
  const cancelBtn = td.querySelector('.pce-cancel');
  input.focus();
  input.select();

  const cancel = () => renderDevicePorts(deviceIndex);
  const save = async () => {
    const nextComment = input.value.trim();
    if (nextComment === origVal) return cancel();
    saveBtn.disabled = true;
    saveBtn.textContent = '...';
    try {
      const res = await api(`/api/devices/${encodeURIComponent(deviceIndex)}/ports/${encodeURIComponent(portId)}/comment`, {
        method: 'PUT',
        body: {
          comment: nextComment,
          projectId: dev.projectId || '',
          connectedDeviceType: portObj.connectedDeviceType ?? '',
        },
      });
      portObj.comment = res.comment ?? nextComment;
      renderDevicePorts(deviceIndex);
      toast(`端口 ${portId} 备注已保存`, 'success');
    } catch (err) {
      saveBtn.disabled = false;
      saveBtn.textContent = '保存';
      toast(`保存备注失败: ${err.message}`, 'error', 5000);
    }
  };

  saveBtn.addEventListener('click', save);
  cancelBtn.addEventListener('click', cancel);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      save();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
    }
  });
}

// ---------- Policies ----------
async function loadPolicies() {
  setRefreshStamp('policies-refresh-stamp', 'loading', '刷新中...');
  try {
    const data = await api('/api/policies');
    state.policies = data.policies || [];
    renderPolicies();
    loadStatus();
    setRefreshStamp('policies-refresh-stamp', 'done', '已刷新');
  } catch (err) {
    setRefreshStamp('policies-refresh-stamp', 'idle', '');
    toast(`加载策略失败: ${err.message}`, 'error');
  }
}

function renderPolicies() {
  const tbody = document.getElementById('policies-tbody');
  const devFilter = document.getElementById('policy-filter-device').value;
  const keyword = document.getElementById('policy-search').value.trim().toLowerCase();

  const deviceNameMap = new Map(state.devices.map((d) => [d.deviceIndex, d.deviceName]));

  const list = state.policies.filter((p) => {
    if (devFilter && p.deviceIndex !== devFilter) return false;
    if (keyword) {
      const displayName = deviceNameMap.get(p.deviceIndex) || p.deviceName;
      const hay = `${p.name} ${displayName} ${p.ports.join(',')} ${p.triggerTime} ${p.note || ''}`.toLowerCase();
      if (!hay.includes(keyword)) return false;
    }
    return true;
  });

  if (list.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="7" class="empty-cell">
          ${state.policies.length === 0
            ? '还没有创建定时限速策略。点击右上角 <strong>“+ 新建定时策略”</strong> 添加第一条规则（例如每天 19:00 将端口1限速为 614.4 Mb/s）。'
            : '没有匹配筛选条件的策略。'}
        </td>
      </tr>
    `;
    return;
  }

  tbody.innerHTML = list
    .map((p) => {
      const portBadges = p.ports
        .map((pid) => `<span class="pill pill-port">端口${escHtml(pid)}</span>`)
        .join('');
      const lastStatusHtml = p.lastRunAt
        ? `<div class="${p.lastRunStatus === 'success' ? '' : 'error-text'}" style="font-size:12px;">${p.lastRunStatus === 'success' ? '✓' : '✕'} ${formatTimeShort(p.lastRunAt)}</div>`
        : '<div class="muted">尚未执行过</div>';
      const nextHtml = `<div class="muted">下次: ${escHtml(formatNextRun(p.nextRunAt))}</div>`;

      const liveDeviceName = deviceNameMap.get(p.deviceIndex) || p.deviceName;
      return `
        <tr>
          <td>
            <div class="time-badge">${escHtml(p.triggerTime)}</div>
            <div class="days-sub">${escHtml(formatDays(p.daysOfWeek))}</div>
          </td>
          <td>
            <div style="font-weight:600;">${escHtml(p.name)}</div>
            ${p.note ? `<div class="muted">${escHtml(p.note)}</div>` : ''}
          </td>
          <td>
            <div style="font-weight:500;">${escHtml(liveDeviceName)}</div>
            <div class="port-tags">${portBadges}</div>
          </td>
          <td>
            <div class="rate-pair">
              <div class="rate-line"><span class="rate-dir">入口</span>${renderRatePill(p.ingress)}</div>
              <div class="rate-line"><span class="rate-dir">出口</span>${renderRatePill(p.egress)}</div>
            </div>
          </td>
          <td>
            ${lastStatusHtml}
            ${nextHtml}
          </td>
          <td>
            <label class="switch" title="${p.enabled ? '点击停用' : '点击启用'}">
              <input type="checkbox" class="policy-toggle" data-id="${escHtml(p.id)}" ${p.enabled ? 'checked' : ''} />
              <span class="slider"></span>
            </label>
          </td>
          <td>
            <div class="row-actions">
              <button class="btn btn-secondary btn-xs btn-policy-run" data-id="${escHtml(p.id)}">立即执行</button>
              <button class="btn btn-ghost btn-xs btn-policy-clone" data-id="${escHtml(p.id)}" title="复制一条策略方便配置第二时间点">复制</button>
              <button class="btn btn-ghost btn-xs btn-policy-edit" data-id="${escHtml(p.id)}">编辑</button>
              <button class="btn btn-ghost btn-xs btn-policy-del" style="color:var(--danger);" data-id="${escHtml(p.id)}">删除</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  tbody.querySelectorAll('.policy-toggle').forEach((el) => {
    el.addEventListener('change', async () => {
      try {
        await api(`/api/policies/${encodeURIComponent(el.dataset.id)}/toggle`, {
          method: 'PATCH',
          body: { enabled: el.checked },
        });
        toast(el.checked ? '策略已启用' : '策略已暂停', 'success');
        loadPolicies();
      } catch (err) {
        el.checked = !el.checked;
        toast(err.message, 'error');
      }
    });
  });

  tbody.querySelectorAll('.btn-policy-run').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const p = state.policies.find((x) => x.id === btn.dataset.id);
      if (!p) return;
      if (!confirm(`确定立即对设备【${p.deviceName}】的端口 ${p.ports.join(', ')} 执行策略“${p.name}”吗？`)) return;
      btn.disabled = true;
      btn.textContent = '执行中...';
      try {
        await api(`/api/policies/${encodeURIComponent(p.id)}/run`, { method: 'POST' });
        toast(`策略“${p.name}”已成功下发到交换机`, 'success');
        loadPolicies();
      } catch (err) {
        toast(`执行失败: ${err.message}`, 'error', 5000);
        loadPolicies();
      } finally {
        btn.disabled = false;
        btn.textContent = '立即执行';
      }
    });
  });

  tbody.querySelectorAll('.btn-policy-clone').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const data = await api(`/api/policies/${encodeURIComponent(btn.dataset.id)}/clone`, { method: 'POST' });
        toast('已复制策略，请修改时间或限速值', 'success');
        await loadPolicies();
        openPolicyModal(data.policy);
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  tbody.querySelectorAll('.btn-policy-edit').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = state.policies.find((x) => x.id === btn.dataset.id);
      if (p) openPolicyModal(p);
    });
  });

  tbody.querySelectorAll('.btn-policy-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const p = state.policies.find((x) => x.id === btn.dataset.id);
      if (!p || !confirm(`确定删除策略“${p.name}”吗？`)) return;
      try {
        await api(`/api/policies/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
        toast('策略已删除', 'success');
        loadPolicies();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
}

// ---------- Segmented Rate Controls ----------
function setRateControl(prefix, cfg) {
  const mode = cfg?.mode || 'keep';
  const seg = document.querySelector(`.segmented[data-rate-target="${prefix}"]`);
  seg.querySelectorAll('.seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === mode);
  });
  const wrap = document.getElementById(`${prefix}-wrap`);
  const input = document.getElementById(`${prefix}-val`);
  const presets = document.querySelector(`.quick-chips-row[data-preset-for="${prefix}"]`);

  const showInput = mode === 'limit';
  wrap.classList.toggle('hidden', !showInput);
  if (presets) presets.classList.toggle('hidden', !showInput);
  if (showInput && cfg?.mbps !== undefined && cfg?.mbps !== null) {
    input.value = cfg.mbps;
  }
}

function getRateControl(prefix) {
  const seg = document.querySelector(`.segmented[data-rate-target="${prefix}"]`);
  const active = seg.querySelector('.seg-btn.active');
  const mode = active ? active.dataset.mode : 'keep';
  if (mode === 'keep') return { mode: 'keep', mbps: 0 };
  if (mode === 'unlimited') return { mode: 'unlimited', mbps: 0 };
  const val = Number(document.getElementById(`${prefix}-val`).value);
  if (!Number.isFinite(val) || val < 0) {
    throw new Error('请输入有效的限速数值 (Mb/s)');
  }
  return val === 0 ? { mode: 'unlimited', mbps: 0 } : { mode: 'limit', mbps: val };
}

function bindSegmentedControls() {
  document.querySelectorAll('.segmented').forEach((seg) => {
    const target = seg.dataset.rateTarget;
    seg.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const inputVal = document.getElementById(`${target}-val`).value || '100';
        setRateControl(target, { mode: btn.dataset.mode, mbps: inputVal });
      });
    });
  });

  document.querySelectorAll('.quick-chips-row[data-preset-for]').forEach((row) => {
    const target = row.dataset.presetFor;
    row.querySelectorAll('.chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        setRateControl(target, { mode: 'limit', mbps: chip.dataset.mbps });
      });
    });
  });
}

// ---------- Policy Modal ----------
function renderModalPortGrid() {
  const devId = document.getElementById('pm-device').value;
  const cachedPorts = state.devicePortsMap.get(devId) || [];
  const portCount = cachedPorts.length > 0 ? cachedPorts.length : 24;
  const portById = new Map(cachedPorts.map((p) => [p.id, p]));

  const grid = document.getElementById('pm-port-grid');
  const cols = Math.max(1, Math.ceil(portCount / 2));
  grid.style.gridTemplateColumns = `repeat(${cols}, minmax(42px, 1fr))`;

  const nums = [];
  for (let i = 1; i <= portCount; i++) nums.push(i);
  const physicalNums = orderPortsPhysical(nums);

  const items = [];
  for (const i of physicalNums) {
    const pid = String(i);
    const info = portById.get(pid);
    const selected = state.modalSelectedPorts.has(pid) ? 'selected' : '';
    const up = info?.status === 'on' ? 'up' : '';
    const tip = info
      ? `端口 ${pid}${info.comment ? ' (' + info.comment + ')' : ''} | 当前入口: ${info.ingressMbps > 0 ? info.ingressMbps + 'M' : '不限速'} | 出口: ${info.egressMbps > 0 ? info.egressMbps + 'M' : '不限速'}`
      : `端口 ${pid}`;
    items.push(`
      <button type="button" class="port-pick-btn ${selected} ${up}" data-port="${pid}" title="${escHtml(tip)}">
        <span>${pid}</span>
        <span class="port-pick-dot"></span>
      </button>
    `);
  }
  grid.innerHTML = items.join('');

  grid.querySelectorAll('.port-pick-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pid = btn.dataset.port;
      if (state.modalSelectedPorts.has(pid)) state.modalSelectedPorts.delete(pid);
      else state.modalSelectedPorts.add(pid);
      renderModalPortGrid();
    });
  });

  const sorted = [...state.modalSelectedPorts].sort((a, b) => Number(a) - Number(b));
  document.getElementById('pm-ports-summary').textContent =
    sorted.length > 0 ? `已选: 端口 ${sorted.join(', ')}` : '未选择';
}

async function openPolicyModal(policy = null, prefill = null) {
  if (state.devices.length === 0) {
    await loadDevices(false);
  }
  populateDeviceSelects();

  const modal = document.getElementById('policy-modal');
  document.getElementById('policy-modal-title').textContent = policy ? '编辑定时限速策略' : '新建定时限速策略';
  document.getElementById('pm-id').value = policy?.id || '';
  document.getElementById('pm-name').value = policy?.name || '';
  document.getElementById('pm-time').value = policy?.triggerTime || '19:00';
  document.getElementById('pm-note').value = policy?.note || '';
  document.getElementById('pm-enabled').checked = policy ? Boolean(policy.enabled) : true;

  const targetDev = policy?.deviceIndex || prefill?.deviceIndex || state.devices[0]?.deviceIndex || '';
  document.getElementById('pm-device').value = targetDev;

  const days = policy?.daysOfWeek || [0, 1, 2, 3, 4, 5, 6];
  document.querySelectorAll('#pm-days input[type="checkbox"]').forEach((chk) => {
    chk.checked = days.includes(Number(chk.value));
  });

  state.modalSelectedPorts = new Set((policy?.ports || prefill?.ports || ['1']).map(String));
  renderModalPortGrid();

  setRateControl('pm-ingress', policy?.ingress || { mode: 'limit', mbps: 614.4 });
  setRateControl('pm-egress', policy?.egress || { mode: 'keep', mbps: 0 });

  modal.classList.remove('hidden');
}

function closePolicyModal() {
  document.getElementById('policy-modal').classList.add('hidden');
}

async function handlePolicySubmit(e) {
  e.preventDefault();
  const id = document.getElementById('pm-id').value;
  const deviceIndex = document.getElementById('pm-device').value;
  const dev = state.devices.find((d) => d.deviceIndex === deviceIndex);
  if (!dev) {
    toast('请先选择目标交换机设备', 'error');
    return;
  }

  const ports = [...state.modalSelectedPorts].sort((a, b) => Number(a) - Number(b));
  if (ports.length === 0) {
    toast('请至少选择一个目标端口', 'error');
    return;
  }

  const daysOfWeek = [...document.querySelectorAll('#pm-days input[type="checkbox"]:checked')]
    .map((c) => Number(c.value));
  if (daysOfWeek.length === 0) {
    toast('请至少选择一个生效星期', 'error');
    return;
  }

  let ingress, egress;
  try {
    ingress = getRateControl('pm-ingress');
    egress = getRateControl('pm-egress');
  } catch (err) {
    toast(err.message, 'error');
    return;
  }

  if (ingress.mode === 'keep' && egress.mode === 'keep') {
    toast('入口限速和出口限速不能同时为“保持不变”', 'error');
    return;
  }

  const payload = {
    name: document.getElementById('pm-name').value.trim(),
    triggerTime: document.getElementById('pm-time').value,
    daysOfWeek,
    projectId: dev.projectId,
    deviceIndex: dev.deviceIndex,
    deviceName: dev.deviceName,
    ports,
    ingress,
    egress,
    note: document.getElementById('pm-note').value.trim(),
    enabled: document.getElementById('pm-enabled').checked,
  };

  const btn = document.getElementById('pm-submit-btn');
  btn.disabled = true;
  try {
    if (id) {
      await api(`/api/policies/${encodeURIComponent(id)}`, { method: 'PUT', body: payload });
      toast('策略已更新', 'success');
    } else {
      await api('/api/policies', { method: 'POST', body: payload });
      toast('定时策略已创建', 'success');
    }
    closePolicyModal();
    loadPolicies();
  } catch (err) {
    toast(err.message, 'error', 5000);
  } finally {
    btn.disabled = false;
  }
}

// ---------- Manual Immediate Modal ----------
function openManualModal(deviceIndex, ports) {
  const dev = state.devices.find((d) => d.deviceIndex === deviceIndex);
  if (!dev) return;
  const sortedPorts = [...ports].sort((a, b) => Number(a) - Number(b));
  state.manualContext = { dev, ports: sortedPorts };

  document.getElementById('manual-target-info').innerHTML =
    `目标设备：<strong>${escHtml(dev.deviceName)}</strong> &nbsp;|&nbsp; 目标端口：<strong>端口 ${escHtml(sortedPorts.join(', '))}</strong>`;

  // Pre-fill current port value if single port
  const cached = state.devicePortsMap.get(deviceIndex) || [];
  const firstPort = cached.find((p) => p.id === sortedPorts[0]);
  const modalChartBox = document.getElementById('manual-chart-box');
  if (firstPort && sortedPorts.length === 1) {
    setRateControl('mm-ingress', firstPort.ingressMbps > 0 ? { mode: 'limit', mbps: firstPort.ingressMbps } : { mode: 'unlimited', mbps: 0 });
    setRateControl('mm-egress', firstPort.egressMbps > 0 ? { mode: 'limit', mbps: firstPort.egressMbps } : { mode: 'keep', mbps: 0 });
    if (dev.source !== 'local') {
      modalChartBox.classList.remove('hidden');
      loadManualPortChart(deviceIndex, sortedPorts[0], state.manualChart.mode);
    } else {
      modalChartBox.classList.add('hidden');
    }
  } else {
    setRateControl('mm-ingress', { mode: 'limit', mbps: 100 });
    setRateControl('mm-egress', { mode: 'keep', mbps: 0 });
    modalChartBox.classList.add('hidden');
  }

  document.getElementById('manual-modal').classList.remove('hidden');
}

// ---------- Port Rate History Curve (SVG Smooth Spline Chart) ----------
function convertSpeedUnit(kbpsBytes, unit) {
  const val = Number(kbpsBytes || 0);
  if (unit === 'Mbps') return Number(((val * 8) / 1000).toFixed(2));
  return Number(val.toFixed(1));
}

function formatChartVal(kbpsBytes, unit) {
  const v = convertSpeedUnit(kbpsBytes, unit);
  const label = unit === 'Mbps' ? 'Mb/s' : 'KB/s';
  return `${v.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${label}`;
}

function updateChartLimitBadge(deviceIndex, portId) {
  const badge = document.getElementById('chart-limit-badge');
  if (!badge) return;
  const ports = state.devicePortsMap.get(deviceIndex) || [];
  const p = ports.find((x) => x.id === String(portId));
  if (!p) {
    badge.textContent = '';
    return;
  }
  const inTxt = p.ingressMbps > 0 ? `${p.ingressMbps} Mb/s` : '不限速';
  const outTxt = p.egressMbps > 0 ? `${p.egressMbps} Mb/s` : '不限速';
  badge.textContent = `当前入口限速: ${inTxt} · 出口限速: ${outTxt}`;
}

function buildSmoothSvgPath(pts) {
  if (!pts.length) return '';
  if (pts.length === 1) return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  // Monotone-clamped cubic Bezier to keep curves smooth without dipping below baseline
  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const dx = (p2.x - p1.x) / 3;
    let m1 = (p2.y - p0.y) / (p2.x - p0.x || 1);
    let m2 = (p3.y - p1.y) / (p3.x - p1.x || 1);
    const secant = (p2.y - p1.y) / (p2.x - p1.x || 1);
    if (secant === 0) { m1 = 0; m2 = 0; }
    else {
      if (m1 * secant < 0) m1 = 0;
      if (m2 * secant < 0) m2 = 0;
      const maxSlope = 2.5 * Math.abs(secant);
      m1 = Math.max(-maxSlope, Math.min(maxSlope, m1));
      m2 = Math.max(-maxSlope, Math.min(maxSlope, m2));
    }
    const c1x = p1.x + dx;
    const c1y = p1.y + m1 * dx;
    const c2x = p2.x - dx;
    const c2y = p2.y - m2 * dx;
    d += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

function formatAxisLabel(ts, mode) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (mode === 'week') return `${d.getMonth() + 1}-${d.getDate()} ${hm}`;
  return hm;
}

function formatFullTs(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderSpeedChart(containerEl, historyData, unit, limitInfo = null, compact = false) {
  if (!containerEl) return;
  if (!historyData || !Array.isArray(historyData.points) || historyData.points.length === 0) {
    containerEl.innerHTML = '<div class="chart-empty">当前时间范围内暂无流量统计数据</div>';
    return;
  }

  const { mode, startTs, endTs, points } = historyData;
  const measuredW = Math.round(containerEl.clientWidth || containerEl.parentElement?.clientWidth || 0);
  const W = Math.max(compact ? 480 : 620, measuredW || (compact ? 640 : 1080));
  const H = compact ? 215 : 280;
  const padL = 70;
  const padR = 24;
  const padT = 34;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const series = points.map((p) => ({
    ts: p.ts,
    upKBps: p.upKBps,
    downKBps: p.downKBps,
    up: convertSpeedUnit(p.upKBps, unit),
    down: convertSpeedUnit(p.downKBps, unit),
  }));

  const minX = Math.min(startTs, series[0].ts);
  const maxX = Math.max(endTs, series[series.length - 1].ts);
  const spanX = Math.max(1, maxX - minX);

  let maxVal = 0;
  for (const s of series) {
    if (s.up > maxVal) maxVal = s.up;
    if (s.down > maxVal) maxVal = s.down;
  }

  // Optional active ingress rate-limit reference line (converted to current unit)
  let limitLineVal = null;
  let limitLineLabel = '';
  if (limitInfo && limitInfo.ingressMbps > 0) {
    limitLineVal = unit === 'Mbps' ? limitInfo.ingressMbps : (limitInfo.ingressMbps * 1000) / 8;
    limitLineLabel = `入口限速 ${limitInfo.ingressMbps} Mb/s`;
  }

  // Update legend limit indicator on main chart
  if (!compact) {
    const legendLimitEl = document.getElementById('chart-legend-limit');
    if (legendLimitEl) {
      legendLimitEl.classList.toggle('hidden', !(limitInfo && limitInfo.ingressMbps > 0));
    }
  }

  // Nice rounded Y ceiling
  const rawMax = Math.max(maxVal * 1.15, 10);
  const mag = Math.pow(10, Math.floor(Math.log10(rawMax)));
  const niceStep = [1, 2, 2.5, 5, 10].find((f) => f * mag >= rawMax / 5) * mag;
  const yMax = Math.max(niceStep * 5, 5);

  const xOf = (ts) => padL + ((ts - minX) / spanX) * plotW;
  const yOf = (v) => padT + plotH - (Math.min(Math.max(v, 0), yMax) / yMax) * plotH;

  const upPts = series.map((s) => ({ x: xOf(s.ts), y: yOf(s.up) }));
  const downPts = series.map((s) => ({ x: xOf(s.ts), y: yOf(s.down) }));
  const upPath = buildSmoothSvgPath(upPts);
  const downPath = buildSmoothSvgPath(downPts);
  const baseY = padT + plotH;
  const upArea = upPath ? `${upPath} L ${upPts[upPts.length - 1].x.toFixed(1)} ${baseY} L ${upPts[0].x.toFixed(1)} ${baseY} Z` : '';
  const downArea = downPath ? `${downPath} L ${downPts[downPts.length - 1].x.toFixed(1)} ${baseY} L ${downPts[0].x.toFixed(1)} ${baseY} Z` : '';

  // Day boundary shaded bands with collision-free date labels (legend is rendered in HTML bar above)
  let dayBandsSvg = '';
  const firstDayEnd = new Date(minX);
  firstDayEnd.setHours(24, 0, 0, 0);
  const boundaryTs = firstDayEnd.getTime();
  const fmtDateCN = (ts) => {
    const d = new Date(ts);
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  };
  const unitTitle = unit === 'Mbps' ? '平均速率 (Mb/s)' : '平均速率 (KB/s)';
  const unitTitleRight = padL + 112;

  if (boundaryTs > minX && boundaryTs < maxX && mode !== 'week') {
    const bx = xOf(boundaryTs);
    const leftBandW = bx - padL;
    const rightBandW = padL + plotW - bx;
    dayBandsSvg += `<rect x="${bx.toFixed(1)}" y="${padT}" width="${rightBandW.toFixed(1)}" height="${plotH}" fill="#f1f5f9" opacity="0.7" />`;
    dayBandsSvg += `<line x1="${bx.toFixed(1)}" y1="${padT}" x2="${bx.toFixed(1)}" y2="${baseY}" stroke="#cbd5e1" stroke-dasharray="3 3" />`;

    const leftCenter = (padL + bx) / 2;
    if (leftBandW >= 110 && leftCenter - 48 > unitTitleRight) {
      dayBandsSvg += `<text x="${leftCenter.toFixed(1)}" y="${padT - 10}" text-anchor="middle" fill="#64748b" font-size="11.5" font-weight="500">${fmtDateCN(minX)}</text>`;
    } else if (bx - unitTitleRight >= 100) {
      dayBandsSvg += `<text x="${((unitTitleRight + bx) / 2).toFixed(1)}" y="${padT - 10}" text-anchor="middle" fill="#64748b" font-size="11.5" font-weight="500">${fmtDateCN(minX)}</text>`;
    }

    const rightCenter = (bx + padL + plotW) / 2;
    if (rightBandW >= 105) {
      dayBandsSvg += `<text x="${rightCenter.toFixed(1)}" y="${padT - 10}" text-anchor="middle" fill="#64748b" font-size="11.5" font-weight="500">${fmtDateCN(maxX)}</text>`;
    } else if (rightBandW >= 78) {
      dayBandsSvg += `<text x="${(padL + plotW - 2).toFixed(1)}" y="${padT - 10}" text-anchor="end" fill="#64748b" font-size="11.5" font-weight="500">${fmtDateCN(maxX)}</text>`;
    }
  } else {
    const rangeLabel = `${fmtDateCN(minX)}${mode === 'week' ? ' ~ ' + fmtDateCN(maxX) : ''}`;
    dayBandsSvg += `<text x="${(padL + plotW).toFixed(1)}" y="${padT - 10}" text-anchor="end" fill="#64748b" font-size="11.5" font-weight="500">${rangeLabel}</text>`;
  }

  // Y grid & labels
  let yGridSvg = '';
  for (let i = 0; i <= 5; i++) {
    const v = niceStep * i;
    const y = yOf(v);
    yGridSvg += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${padL + plotW}" y2="${y.toFixed(1)}" stroke="${i === 0 ? '#cbd5e1' : '#e2e8f0'}" stroke-width="1" />`;
    yGridSvg += `<text x="${padL - 10}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#64748b" font-size="11.5">${v.toLocaleString('en-US', { maximumFractionDigits: 1 })}</text>`;
  }

  // X ticks
  const tickCount = mode === 'week' ? 7 : Math.min(8, Math.max(5, Math.floor(plotW / 130)));
  let xTicksSvg = '';
  for (let i = 0; i <= tickCount; i++) {
    const ts = minX + (spanX * i) / tickCount;
    const x = xOf(ts);
    xTicksSvg += `<text x="${x.toFixed(1)}" y="${H - 10}" text-anchor="${i === 0 ? 'start' : i === tickCount ? 'end' : 'middle'}" fill="#64748b" font-size="11.5">${formatAxisLabel(ts, mode)}</text>`;
  }

  // Optional rate-limit dashed reference line with crisp pill label (only if within visible range)
  let limitLineSvg = '';
  if (limitLineVal !== null && limitLineVal <= yMax) {
    const ly = yOf(limitLineVal);
    const placeBelow = ly < padT + 26;
    const pillH = 20;
    const pillW = Math.max(108, limitLineLabel.length * 7.6 + 18);
    const pillX = padL + plotW - pillW - 4;
    const pillY = placeBelow ? ly + 5 : ly - pillH - 4;
    const textY = pillY + 13.5;
    limitLineSvg = `
      <line x1="${padL}" y1="${ly.toFixed(1)}" x2="${padL + plotW}" y2="${ly.toFixed(1)}" stroke="#f59e0b" stroke-width="1.4" stroke-dasharray="6 4" />
      <rect x="${pillX.toFixed(1)}" y="${pillY.toFixed(1)}" width="${pillW.toFixed(1)}" height="${pillH}" rx="4" fill="#fffbeb" fill-opacity="0.94" stroke="#fde68a" stroke-width="1" />
      <text x="${(pillX + pillW / 2).toFixed(1)}" y="${textY.toFixed(1)}" text-anchor="middle" fill="#b45309" font-size="11" font-weight="600">${escHtml(limitLineLabel)}</text>
    `;
  }

  const gradId = `cg_${Math.random().toString(36).slice(2, 8)}`;

  containerEl.innerHTML = `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}">
      <defs>
        <linearGradient id="${gradId}_down" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#10b981" stop-opacity="0.22" />
          <stop offset="100%" stop-color="#10b981" stop-opacity="0.01" />
        </linearGradient>
        <linearGradient id="${gradId}_up" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#0ea5e9" stop-opacity="0.20" />
          <stop offset="100%" stop-color="#0ea5e9" stop-opacity="0.01" />
        </linearGradient>
      </defs>
      ${dayBandsSvg}
      ${yGridSvg}
      <text x="${padL}" y="${padT - 10}" fill="#64748b" font-size="11.5" font-weight="500">${unitTitle}</text>
      <path d="${downArea}" fill="url(#${gradId}_down)" />
      <path d="${upArea}" fill="url(#${gradId}_up)" />
      <path d="${downPath}" fill="none" stroke="#10b981" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" />
      <path d="${upPath}" fill="none" stroke="#0ea5e9" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" />
      ${limitLineSvg}
      ${xTicksSvg}
      <line class="hover-line hidden" x1="0" y1="${padT}" x2="0" y2="${baseY}" stroke="#64748b" stroke-width="1" stroke-dasharray="3 3" />
      <circle class="hover-dot-down hidden" cx="0" cy="0" r="4.5" fill="#10b981" stroke="#fff" stroke-width="2" />
      <circle class="hover-dot-up hidden" cx="0" cy="0" r="4.5" fill="#0ea5e9" stroke="#fff" stroke-width="2" />
      <rect class="hover-overlay" x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="transparent" style="cursor:crosshair;" />
    </svg>
    <div class="chart-tooltip hidden"></div>
  `;

  // Interactive hover crosshair & tooltip
  const svg = containerEl.querySelector('.chart-svg');
  const overlay = containerEl.querySelector('.hover-overlay');
  const hoverLine = containerEl.querySelector('.hover-line');
  const dotUp = containerEl.querySelector('.hover-dot-up');
  const dotDown = containerEl.querySelector('.hover-dot-down');
  const tooltip = containerEl.querySelector('.chart-tooltip');

  overlay.addEventListener('mousemove', (ev) => {
    const rect = svg.getBoundingClientRect();
    const relX = ((ev.clientX - rect.left) / rect.width) * W;
    const hoverTs = minX + ((relX - padL) / plotW) * spanX;

    // Nearest point lookup
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < series.length; i++) {
      const dist = Math.abs(series[i].ts - hoverTs);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    const pt = series[bestIdx];
    const px = upPts[bestIdx].x;
    hoverLine.setAttribute('x1', px.toFixed(1));
    hoverLine.setAttribute('x2', px.toFixed(1));
    hoverLine.classList.remove('hidden');

    dotUp.setAttribute('cx', px.toFixed(1));
    dotUp.setAttribute('cy', upPts[bestIdx].y.toFixed(1));
    dotUp.classList.remove('hidden');

    dotDown.setAttribute('cx', px.toFixed(1));
    dotDown.setAttribute('cy', downPts[bestIdx].y.toFixed(1));
    dotDown.classList.remove('hidden');

    tooltip.innerHTML = `
      <div class="chart-tooltip-time">${formatFullTs(pt.ts)}</div>
      <div class="chart-tooltip-row"><span style="color:#38bdf8;">● 上行速率</span><strong>${formatChartVal(pt.upKBps, unit)}</strong></div>
      <div class="chart-tooltip-row"><span style="color:#34d399;">● 下行速率</span><strong>${formatChartVal(pt.downKBps, unit)}</strong></div>
    `;
    tooltip.classList.remove('hidden');

    const tipW = tooltip.offsetWidth || 175;
    const cursorX = ev.clientX - rect.left;
    const cursorY = ev.clientY - rect.top;
    const left = cursorX + 16 + tipW > rect.width ? Math.max(8, cursorX - tipW - 14) : cursorX + 16;
    const top = Math.max(8, Math.min(rect.height - 86, cursorY - 24));
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  });

  overlay.addEventListener('mouseleave', () => {
    hoverLine.classList.add('hidden');
    dotUp.classList.add('hidden');
    dotDown.classList.add('hidden');
    tooltip.classList.add('hidden');
  });
}

function rerenderActiveCharts() {
  if (state.chart.data && state.selectedDeviceIndex) {
    const portInfo = (state.devicePortsMap.get(state.selectedDeviceIndex) || []).find(
      (p) => p.id === String(state.chart.portId)
    );
    renderSpeedChart(
      document.getElementById('port-chart-container'),
      state.chart.data,
      state.chart.unit,
      portInfo,
      false
    );
  }
  const manualModal = document.getElementById('manual-modal');
  if (
    manualModal &&
    !manualModal.classList.contains('hidden') &&
    state.manualChart.data &&
    state.manualContext &&
    state.manualContext.ports.length === 1
  ) {
    const portInfo = (state.devicePortsMap.get(state.manualContext.dev.deviceIndex) || []).find(
      (p) => p.id === String(state.manualContext.ports[0])
    );
    renderSpeedChart(
      document.getElementById('manual-chart-container'),
      state.manualChart.data,
      state.manualChart.unit,
      portInfo,
      true
    );
  }
}

function updateMainChartMetrics() {
  const s = state.chart.data?.summary;
  const u = state.chart.unit;
  document.getElementById('cm-peak-down').textContent = s ? formatChartVal(s.peakDownKBps, u) : '—';
  document.getElementById('cm-peak-up').textContent = s ? formatChartVal(s.peakUpKBps, u) : '—';
  document.getElementById('cm-avg-down').textContent = s ? formatChartVal(s.avgDownKBps, u) : '—';
  document.getElementById('cm-avg-up').textContent = s ? formatChartVal(s.avgUpKBps, u) : '—';
}

async function loadPortChart(deviceIndex, portId, mode, silent = false) {
  const dev = state.devices.find((d) => d.deviceIndex === deviceIndex);
  if (!dev) return;
  const container = document.getElementById('port-chart-container');
  if (!silent) {
    container.innerHTML = '<div class="chart-empty">正在从 TP-LINK 商云加载端口速率曲线...</div>';
  }
  try {
    const data = await api(`/api/devices/${encodeURIComponent(deviceIndex)}/ports/${encodeURIComponent(portId)}/speed-history?projectId=${encodeURIComponent(dev.projectId)}&mode=${encodeURIComponent(mode)}`);
    if (state.selectedDeviceIndex !== deviceIndex || String(state.chart.portId) !== String(portId) || state.chart.mode !== mode) {
      return;
    }
    state.chart.data = data;
    updateMainChartMetrics();
    const portInfo = (state.devicePortsMap.get(deviceIndex) || []).find((p) => p.id === String(portId));
    renderSpeedChart(container, data, state.chart.unit, portInfo, false);
  } catch (err) {
    if (!silent) {
      state.chart.data = null;
      updateMainChartMetrics();
      container.innerHTML = `<div class="chart-empty error-text">加载速率曲线失败: ${escHtml(err.message)}</div>`;
    }
  }
}

async function loadManualPortChart(deviceIndex, portId, mode) {
  const dev = state.devices.find((d) => d.deviceIndex === deviceIndex);
  if (!dev) return;
  const container = document.getElementById('manual-chart-container');
  container.innerHTML = '<div class="chart-empty">正在加载端口速率曲线...</div>';
  try {
    const data = await api(`/api/devices/${encodeURIComponent(deviceIndex)}/ports/${encodeURIComponent(portId)}/speed-history?projectId=${encodeURIComponent(dev.projectId)}&mode=${encodeURIComponent(mode)}`);
    state.manualChart.data = data;
    const portInfo = (state.devicePortsMap.get(deviceIndex) || []).find((p) => p.id === String(portId));
    renderSpeedChart(container, data, state.manualChart.unit, portInfo, true);
  } catch (err) {
    state.manualChart.data = null;
    container.innerHTML = `<div class="chart-empty error-text">加载曲线失败: ${escHtml(err.message)}</div>`;
  }
}

function closeManualModal() {
  document.getElementById('manual-modal').classList.add('hidden');
  state.manualContext = null;
}

async function handleManualSubmit(e) {
  e.preventDefault();
  if (!state.manualContext) return;

  let ingress, egress;
  try {
    ingress = getRateControl('mm-ingress');
    egress = getRateControl('mm-egress');
  } catch (err) {
    toast(err.message, 'error');
    return;
  }

  if (ingress.mode === 'keep' && egress.mode === 'keep') {
    toast('入口限速和出口限速不能同时为“保持不变”', 'error');
    return;
  }

  const { dev, ports } = state.manualContext;
  const btn = document.getElementById('mm-submit-btn');
  btn.disabled = true;
  btn.textContent = '下发中...';
  try {
    await api(`/api/devices/${encodeURIComponent(dev.deviceIndex)}/ports/apply`, {
      method: 'POST',
      body: {
        projectId: dev.projectId,
        deviceName: dev.deviceName,
        ports,
        ingress,
        egress,
      },
    });
    toast(`已成功下发限速到 ${dev.deviceName} 端口 ${ports.join(', ')}`, 'success');
    closeManualModal();
    await loadDevicePorts(dev.deviceIndex);
  } catch (err) {
    toast(`下发失败: ${err.message}`, 'error', 5000);
  } finally {
    btn.disabled = false;
    btn.textContent = '立即下发';
  }
}

// ---------- Logs ----------
async function loadLogs() {
  const status = document.getElementById('log-filter-status').value;
  const deviceIndex = document.getElementById('log-filter-device').value;
  const qs = new URLSearchParams({ limit: '150' });
  if (status) qs.set('status', status);
  if (deviceIndex) qs.set('deviceIndex', deviceIndex);

  setRefreshStamp('logs-refresh-stamp', 'loading', '刷新中...');
  try {
    const data = await api(`/api/logs?${qs.toString()}`);
    state.logs = data.logs || [];
    renderLogs();
    setRefreshStamp('logs-refresh-stamp', 'done', '已刷新');
  } catch (err) {
    setRefreshStamp('logs-refresh-stamp', 'idle', '');
    toast(`加载日志失败: ${err.message}`, 'error');
  }
}

function renderLogs() {
  const tbody = document.getElementById('logs-tbody');
  if (state.logs.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">暂无执行日志</td></tr>';
    return;
  }

  const triggerLabels = {
    schedule: '定时触发',
    manual_policy: '手动策略',
    manual_port: '手动端口',
    vlan_config: 'VLAN配置',
    config_copy: '配置复制',
  };

  tbody.innerHTML = state.logs
    .map((l) => {
      let detailHtml = '';
      if (l.status === 'success' && Array.isArray(l.changes) && l.changes.length > 0) {
        const prefix = l.summary ? `<div style="font-weight:500;margin-bottom:3px;">${escHtml(l.summary)}</div>` : '';
        detailHtml = `${prefix}<div class="change-list">${l.changes
          .map((c) => {
            const fmt = (v) => (v > 0 ? `${v}M` : '不限速');
            return `<div>端口${escHtml(c.portId)}: 入口 ${fmt(c.previousIngressMbps)} → <strong>${fmt(c.targetIngressMbps)}</strong> ｜ 出口 ${fmt(c.previousEgressMbps)} → <strong>${fmt(c.targetEgressMbps)}</strong></div>`;
          })
          .join('')}</div>`;
      } else if (l.status === 'success' && l.summary) {
        detailHtml = `<div style="font-size:12.5px;">${escHtml(l.summary)}</div>`;
      } else if (l.error) {
        detailHtml = `<div class="error-text">${escHtml(l.error)}</div>`;
      } else {
        detailHtml = `<span class="muted">端口 ${(l.ports || []).join(', ')}</span>`;
      }

      return `
        <tr>
          <td style="font-variant-numeric:tabular-nums;">${formatTimeShort(l.timestamp)}</td>
          <td><span class="pill pill-keep">${escHtml(triggerLabels[l.triggerType] || l.triggerType)}</span></td>
          <td>
            <div style="font-weight:600;">${escHtml(l.policyName || '手动限速')}</div>
            <div class="muted">${escHtml(l.deviceName || l.deviceIndex)}</div>
          </td>
          <td>${detailHtml}</td>
          <td class="muted">${l.durationMs != null ? `${l.durationMs}ms` : '—'}${l.attempts > 1 ? ` (${l.attempts}次)` : ''}</td>
          <td><span class="pill ${l.status === 'success' ? 'pill-ok' : 'pill-err'}">${l.status === 'success' ? '成功' : '失败'}</span></td>
        </tr>
      `;
    })
    .join('');
}

// ---------- Settings ----------
function syncNetworkDraftFromServer(network) {
  if (!network) return;
  state.network = network;
  state.networkDraft = {
    port: Number(network.savedPort || network.activePort || 3780),
    lanAccessEnabled: network.lanAccessEnabled !== false,
    disabledLanIps: new Set(Array.isArray(network.disabledLanIps) ? network.disabledLanIps : []),
  };
  const portInput = document.getElementById('cfg-server-port');
  if (portInput) portInput.value = state.networkDraft.port;
  const lanMaster = document.getElementById('cfg-lan-enabled');
  if (lanMaster) lanMaster.checked = state.networkDraft.lanAccessEnabled;
  renderNetworkSettings();
}

function getPreviewPort() {
  const raw = Number(document.getElementById('cfg-server-port')?.value);
  if (Number.isInteger(raw) && raw >= 1 && raw <= 65535) return raw;
  return state.networkDraft.port || state.network?.savedPort || 3780;
}

function renderNetworkSettings() {
  const net = state.network;
  if (!net) return;

  const previewPort = getPreviewPort();
  const portPill = document.getElementById('server-port-pill');
  const restartPill = document.getElementById('network-restart-pill');
  const envWarn = document.getElementById('network-env-warning');
  const localPreview = document.getElementById('net-local-url-preview');
  const lanMaster = document.getElementById('cfg-lan-enabled');
  const lanSummary = document.getElementById('lan-access-summary');
  const grid = document.getElementById('lan-interfaces-grid');
  const staleBar = document.getElementById('lan-stale-bar');
  const staleText = document.getElementById('lan-stale-text');
  const resultBox = document.getElementById('network-config-result');

  if (portPill) {
    portPill.textContent = net.portViaEnv
      ? `当前运行端口: ${net.activePort} (环境变量)`
      : `当前运行端口: ${net.activePort}`;
  }

  if (restartPill) {
    restartPill.classList.toggle('hidden', !net.restartRequired);
    if (net.restartRequired) {
      const parts = [];
      if (net.portChanged) parts.push(`端口 ${net.activePort} → ${net.savedPort}`);
      if (net.lanChanged) parts.push('局域网监听已变更');
      restartPill.textContent = `待重启生效（${parts.join('，')}）`;
    }
  }

  if (envWarn) {
    const warnings = [];
    if (net.portViaEnv) warnings.push(`检测到环境变量 PORT=${net.activePort}，启动时会优先使用环境变量端口。`);
    if (net.hostViaEnv) warnings.push(`检测到环境变量 HOST=${net.envHost}，启动时会优先使用环境变量监听地址。`);
    if (warnings.length > 0) {
      envWarn.textContent = warnings.join(' ');
      envWarn.classList.remove('hidden');
    } else {
      envWarn.classList.add('hidden');
    }
  }

  if (localPreview) {
    localPreview.textContent = `本机地址：http://localhost:${previewPort}`;
  }

  const lanEnabled = state.networkDraft.lanAccessEnabled;
  if (lanMaster) lanMaster.checked = lanEnabled;

  const interfaces = Array.isArray(net.interfaces) ? net.interfaces : [];
  const disabledSet = state.networkDraft.disabledLanIps;
  const enabledCount = lanEnabled
    ? interfaces.filter((item) => !disabledSet.has(item.address)).length
    : 0;

  if (lanSummary) {
    if (!lanEnabled || enabledCount === 0) {
      lanSummary.textContent = '重启后将仅监听本机 127.0.0.1（关闭所有局域网访问）';
    } else if (enabledCount === interfaces.length && disabledSet.size === 0) {
      lanSummary.textContent = `允许全部局域网地址访问（共检测到 ${interfaces.length} 个 IPv4 地址）`;
    } else {
      lanSummary.textContent = `重启后仅监听已开启的 ${enabledCount} / ${interfaces.length} 个局域网地址，关闭的地址将彻底拒绝连接`;
    }
  }

  if (grid) {
    grid.classList.toggle('lan-disabled', !lanEnabled);
    if (interfaces.length === 0) {
      grid.innerHTML = '<div class="muted" style="grid-column:1/-1;padding:8px 0;">未检测到非回环 IPv4 局域网网卡。</div>';
    } else {
      grid.innerHTML = interfaces
        .map((item) => {
          const itemEnabled = lanEnabled && !disabledSet.has(item.address);
          const willChange = itemEnabled !== item.currentlyListening || previewPort !== net.activePort;
          const liveTag = item.currentlyListening
            ? '<span class="lan-nic-tag live">当前监听中</span>'
            : '<span class="lan-nic-tag off">当前未监听</span>';
          const virtualTag = item.isVirtual
            ? '<span class="lan-nic-tag virtual">虚拟网卡</span>'
            : '';
          const pendingTag = (itemEnabled !== item.currentlyListening)
            ? `<span class="lan-nic-tag pending">${itemEnabled ? '重启后开启' : '重启后关闭'}</span>`
            : '';

          return `
            <div class="lan-nic-item ${itemEnabled ? 'enabled' : 'disabled'}" data-nic-ip="${escHtml(item.address)}">
              <div class="lan-nic-info">
                <div class="lan-nic-url">http://${escHtml(item.address)}:${escHtml(previewPort)}</div>
                <div class="lan-nic-name" title="${escHtml(item.name)}">${escHtml(item.name)}</div>
                <div class="lan-nic-meta">
                  ${item.netmask ? `<span>${escHtml(item.netmask)}</span>` : ''}
                  ${virtualTag}
                  ${liveTag}
                  ${pendingTag}
                </div>
              </div>
              <label class="switch" title="${itemEnabled ? '点击关闭此局域网地址' : '点击开启此局域网地址'}">
                <input type="checkbox" class="lan-nic-toggle" data-ip="${escHtml(item.address)}" ${itemEnabled ? 'checked' : ''} ${!lanEnabled ? 'disabled' : ''} />
                <span class="slider"></span>
              </label>
            </div>
          `;
        })
        .join('');

      grid.querySelectorAll('.lan-nic-toggle').forEach((chk) => {
        chk.addEventListener('change', () => {
          const ip = chk.dataset.ip;
          if (!ip) return;
          if (chk.checked) {
            state.networkDraft.disabledLanIps.delete(ip);
          } else {
            state.networkDraft.disabledLanIps.add(ip);
          }
          renderNetworkSettings();
        });
      });
    }
  }

  // Show stale disabled IPs not currently present on this host
  const ifaceIpSet = new Set(interfaces.map((i) => i.address));
  const draftStaleIps = [...disabledSet].filter((ip) => !ifaceIpSet.has(ip));
  if (staleBar && staleText) {
    if (draftStaleIps.length > 0) {
      staleText.textContent = `另有 ${draftStaleIps.length} 个已禁用但当前未检测到的历史 IP：${draftStaleIps.join('、')}`;
      staleBar.classList.remove('hidden');
    } else {
      staleBar.classList.add('hidden');
    }
  }

  // Persistent banner when saved config differs from currently running server
  if (resultBox && net.restartRequired && resultBox.classList.contains('hidden')) {
    const savedLanText = net.savedExposedLanIps.length > 0
      ? `局域网开放 ${net.savedExposedLanIps.length} 个地址（${net.savedExposedLanIps.join('、')}）`
      : '仅限本机 localhost 访问（已关闭全部局域网访问）';
    resultBox.className = 'callout warn';
    resultBox.innerHTML = `已有待生效的网络配置：重启后监听端口 <strong>${escHtml(net.savedPort)}</strong>，${escHtml(savedLanText)}。请关闭当前命令行窗口后重新运行 <code>start.bat</code> 使配置生效。`;
  }
}

async function refreshNetworkConfig(showToast = false) {
  try {
    const data = await api('/api/network-config');
    syncNetworkDraftFromServer(data.network);
    if (showToast) {
      toast(`已刷新本机网卡列表（共 ${(data.network?.interfaces || []).length} 个局域网地址）`, 'success');
    }
  } catch (err) {
    toast(`读取网络配置失败: ${err.message}`, 'error');
  }
}

async function loadConfig() {
  try {
    const data = await api('/api/config');
    state.config = data.config;
    document.getElementById('cfg-username').value = data.config.username || '';
    document.getElementById('cfg-password').value = '';
    document.getElementById('cfg-password-hint').textContent = data.config.hasPassword
      ? '（已保存密码，留空表示不修改）'
      : '（尚未设置密码）';
    document.getElementById('cfg-account-type').value = data.config.accountType === '' ? '' : String(data.config.accountType);
    document.getElementById('cfg-retry-count').value = data.config.retryCount ?? 2;
    document.getElementById('cfg-retry-delay').value = data.config.retryDelaySec ?? 10;

    if (data.network) {
      const box = document.getElementById('network-config-result');
      if (box && !data.network.restartRequired) box.className = 'callout hidden';
      syncNetworkDraftFromServer(data.network);
    } else {
      await refreshNetworkConfig(false);
    }
  } catch (err) {
    toast(`读取配置失败: ${err.message}`, 'error');
  }
}

async function handleNetworkConfigSubmit(e) {
  e.preventDefault();
  const input = document.getElementById('cfg-server-port');
  const btn = document.getElementById('btn-save-network-config');
  const box = document.getElementById('network-config-result');
  const nextPort = Number(input.value);
  box.className = 'callout hidden';
  if (!Number.isInteger(nextPort) || nextPort < 1 || nextPort > 65535) {
    box.className = 'callout error';
    box.textContent = '请输入 1 - 65535 之间的有效端口号';
    return;
  }

  const lanAccessEnabled = state.networkDraft.lanAccessEnabled;
  const disabledLanIps = [...state.networkDraft.disabledLanIps];

  btn.disabled = true;
  btn.textContent = '保存中...';
  try {
    const res = await api('/api/network-config', {
      method: 'PUT',
      body: {
        port: nextPort,
        lanAccessEnabled,
        disabledLanIps,
      },
    });
    const net = res.network;
    syncNetworkDraftFromServer(net);
    const savedLanSummary = net.savedExposedLanIps.length > 0
      ? `局域网将仅开放：${net.savedExposedLanIps.map((ip) => `http://${ip}:${net.savedPort}`).join('、')}`
      : '局域网访问已全部关闭（仅限本机 http://localhost:' + net.savedPort + '）';

    if (net.restartRequired) {
      box.className = 'callout success';
      box.innerHTML = `<strong>配置已保存，重启服务后生效。</strong><br/>重启后端口：<strong>${escHtml(net.savedPort)}</strong> ｜ ${escHtml(savedLanSummary)}。<br/>请关闭当前命令行黑框，重新双击运行 <code>start.bat</code> 启动新配置。`;
      toast('网络设置已保存，重启服务后生效', 'success', 4500);
    } else {
      box.className = 'callout info';
      box.textContent = res.message || '网络设置已保存（与当前运行状态一致，无需重启）';
      toast('网络设置已保存', 'info');
    }
  } catch (err) {
    box.className = 'callout error';
    box.textContent = err.message;
    toast(`保存网络设置失败: ${err.message}`, 'error', 5000);
  } finally {
    btn.disabled = false;
    btn.textContent = '保存设置（重启后生效）';
  }
}

async function handleSettingsSubmit(e) {
  e.preventDefault();
  try {
    const payload = {
      username: document.getElementById('cfg-username').value.trim(),
      password: document.getElementById('cfg-password').value,
      accountType: document.getElementById('cfg-account-type').value,
      retryCount: Number(document.getElementById('cfg-retry-count').value),
      retryDelaySec: Number(document.getElementById('cfg-retry-delay').value),
    };
    const data = await api('/api/config', { method: 'PUT', body: payload });
    toast(data.message || '配置已保存', 'success');
    loadConfig();
    loadStatus();
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function handleTestAuth() {
  const btn = document.getElementById('btn-test-auth');
  const box = document.getElementById('auth-test-result');
  btn.disabled = true;
  btn.textContent = '连接测试中...';
  box.className = 'callout hidden';
  try {
    const payload = {
      username: document.getElementById('cfg-username').value.trim(),
      password: document.getElementById('cfg-password').value || undefined,
      accountType: document.getElementById('cfg-account-type').value,
    };
    const data = await api('/api/auth/test', { method: 'POST', body: payload });
    box.className = 'callout success';
    box.textContent = `登录成功！当前账号：${data.user?.username || payload.username}（Web 最大并发会话数：${data.user?.loginConstraintVo?.web ?? 1}）`;
    loadStatus();
  } catch (err) {
    box.className = 'callout error';
    box.textContent = `登录失败：${err.message}`;
  } finally {
    btn.disabled = false;
    btn.textContent = '测试登录连接';
  }
}

// ---------- Event Bindings & Init ----------
function bindEvents() {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  bindSegmentedControls();

  // Top buttons
  document.getElementById('btn-new-policy').addEventListener('click', () => openPolicyModal());
  document.getElementById('btn-sync-devices-top').addEventListener('click', () => loadDevices(true));
  document.getElementById('btn-refresh-devices').addEventListener('click', () => loadDevices(true));
  document.getElementById('btn-refresh-policies').addEventListener('click', loadPolicies);
  document.getElementById('policy-filter-device').addEventListener('change', renderPolicies);
  document.getElementById('policy-search').addEventListener('input', renderPolicies);

  // Device detail actions
  document.getElementById('btn-rename-selected-device')?.addEventListener('click', () => {
    const dev = state.devices.find((d) => d.deviceIndex === state.selectedDeviceIndex);
    if (dev) promptRenameDevice(dev);
  });
  document.getElementById('btn-reload-ports').addEventListener('click', () => {
    if (state.selectedDeviceIndex) {
      const dev = state.devices.find((d) => d.deviceIndex === state.selectedDeviceIndex);
      loadDevicePorts(state.selectedDeviceIndex);
      if (dev && dev.source !== 'local') {
        loadPortChart(state.selectedDeviceIndex, state.chart.portId || '1', state.chart.mode);
      }
    }
  });

  // Device source filter & sub-tabs
  document.querySelectorAll('#device-source-filter .chart-seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#device-source-filter .chart-seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.deviceSourceFilter = btn.dataset.source || 'all';
      renderDeviceCards();
    });
  });

  document.querySelectorAll('#device-subtabs .subtab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchDeviceTab(btn.dataset.devTab));
  });

  // VLAN tab controls
  document.getElementById('btn-reload-vlan').addEventListener('click', () => {
    if (state.selectedDeviceIndex) loadDeviceVlan(state.selectedDeviceIndex);
  });
  document.getElementById('btn-apply-vlan-mode').addEventListener('click', handleApplyVlanMode);
  document.getElementById('btn-add-vlan').addEventListener('click', () => openVlanModal(null));
  document.getElementById('btn-del-selected-vlans').addEventListener('click', handleDeleteSelectedVlans);
  document.getElementById('vlan-check-all').addEventListener('change', (e) => {
    const vlanCfg = state.deviceVlanMap.get(state.selectedDeviceIndex);
    state.selectedVlansForDelete.clear();
    if (e.target.checked && vlanCfg?.vlans) {
      vlanCfg.vlans.filter((v) => v.vid !== 1).forEach((v) => state.selectedVlansForDelete.add(v.vid));
    }
    renderDeviceVlan(state.selectedDeviceIndex);
  });
  document.getElementById('btn-clear-pvid-sel').addEventListener('click', () => {
    state.selectedPvidPorts.clear();
    if (state.selectedDeviceIndex) renderDeviceVlan(state.selectedDeviceIndex);
  });
  document.getElementById('btn-apply-pvid').addEventListener('click', handleApplyPvidBatch);

  // VLAN Modal events
  document.getElementById('vlan-modal-close').addEventListener('click', closeVlanModal);
  document.getElementById('vlan-modal-cancel').addEventListener('click', closeVlanModal);
  document.getElementById('vlan-form').addEventListener('submit', handleVlanSubmit);
  document.getElementById('vm-all-untag').addEventListener('click', () => setAllVlanModalPorts('untag'));
  document.getElementById('vm-all-tag').addEventListener('click', () => setAllVlanModalPorts('tag'));
  document.getElementById('vm-all-none').addEventListener('click', () => setAllVlanModalPorts('none'));

  // Local Switch Modal & Legacy Import events
  document.getElementById('btn-add-local-switch').addEventListener('click', () => openLocalSwitchModal(null));
  document.getElementById('btn-import-legacy-local').addEventListener('click', handleImportLegacyLocal);
  document.getElementById('local-sw-modal-close').addEventListener('click', closeLocalSwitchModal);
  document.getElementById('local-sw-modal-cancel').addEventListener('click', closeLocalSwitchModal);
  document.getElementById('btn-test-local-sw').addEventListener('click', handleTestLocalSwitch);
  document.getElementById('local-sw-form').addEventListener('submit', handleLocalSwitchSubmit);

  // Main rate curve controls
  document.getElementById('chart-port-select').addEventListener('change', (e) => {
    state.chart.portId = e.target.value;
    if (state.selectedDeviceIndex) {
      updateChartLimitBadge(state.selectedDeviceIndex, state.chart.portId);
      renderDevicePorts(state.selectedDeviceIndex);
      loadPortChart(state.selectedDeviceIndex, state.chart.portId, state.chart.mode);
    }
  });

  // Port table filter & search controls
  document.querySelectorAll('#port-filter-group .chart-seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#port-filter-group .chart-seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.portFilter = btn.dataset.filter || 'all';
      if (state.selectedDeviceIndex) renderDevicePorts(state.selectedDeviceIndex);
    });
  });
  document.getElementById('port-table-search')?.addEventListener('input', () => {
    if (state.selectedDeviceIndex) renderDevicePorts(state.selectedDeviceIndex);
  });

  // Re-render SVG charts cleanly at 1:1 ratio on window resize
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => rerenderActiveCharts(), 140);
  });
  document.getElementById('btn-reload-chart').addEventListener('click', () => {
    if (state.selectedDeviceIndex) {
      loadPortChart(state.selectedDeviceIndex, state.chart.portId || '1', state.chart.mode);
    }
  });
  document.querySelectorAll('#chart-mode-group .chart-seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#chart-mode-group .chart-seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.chart.mode = btn.dataset.mode;
      if (state.selectedDeviceIndex) {
        loadPortChart(state.selectedDeviceIndex, state.chart.portId || '1', state.chart.mode);
      }
    });
  });
  document.querySelectorAll('#chart-unit-group .chart-seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#chart-unit-group .chart-seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.chart.unit = btn.dataset.unit;
      updateMainChartMetrics();
      if (state.chart.data && state.selectedDeviceIndex) {
        const portInfo = (state.devicePortsMap.get(state.selectedDeviceIndex) || []).find((p) => p.id === String(state.chart.portId));
        renderSpeedChart(document.getElementById('port-chart-container'), state.chart.data, state.chart.unit, portInfo, false);
      }
    });
  });

  // Manual modal rate curve controls
  document.querySelectorAll('#mm-chart-mode-group .chart-seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#mm-chart-mode-group .chart-seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.manualChart.mode = btn.dataset.mode;
      if (state.manualContext && state.manualContext.ports.length === 1) {
        loadManualPortChart(state.manualContext.dev.deviceIndex, state.manualContext.ports[0], state.manualChart.mode);
      }
    });
  });
  document.querySelectorAll('#mm-chart-unit-group .chart-seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#mm-chart-unit-group .chart-seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.manualChart.unit = btn.dataset.unit;
      if (state.manualChart.data && state.manualContext && state.manualContext.ports.length === 1) {
        const portInfo = (state.devicePortsMap.get(state.manualContext.dev.deviceIndex) || []).find((p) => p.id === String(state.manualContext.ports[0]));
        renderSpeedChart(document.getElementById('manual-chart-container'), state.manualChart.data, state.manualChart.unit, portInfo, true);
      }
    });
  });
  document.getElementById('btn-clear-port-selection').addEventListener('click', () => {
    state.selectedPortsForDevice.clear();
    if (state.selectedDeviceIndex) renderDevicePorts(state.selectedDeviceIndex);
  });
  document.getElementById('ports-check-all').addEventListener('change', (e) => {
    if (!state.selectedDeviceIndex) return;
    const ports = state.devicePortsMap.get(state.selectedDeviceIndex) || [];
    state.selectedPortsForDevice.clear();
    if (e.target.checked) ports.forEach((p) => state.selectedPortsForDevice.add(p.id));
    renderDevicePorts(state.selectedDeviceIndex);
  });
  document.getElementById('btn-manual-limit-selected').addEventListener('click', () => {
    if (!state.selectedDeviceIndex || state.selectedPortsForDevice.size === 0) return;
    openManualModal(state.selectedDeviceIndex, [...state.selectedPortsForDevice]);
  });
  document.getElementById('btn-schedule-selected').addEventListener('click', () => {
    if (!state.selectedDeviceIndex || state.selectedPortsForDevice.size === 0) return;
    openPolicyModal(null, {
      deviceIndex: state.selectedDeviceIndex,
      ports: [...state.selectedPortsForDevice],
    });
  });

  // Policy modal events
  document.getElementById('policy-modal-close').addEventListener('click', closePolicyModal);
  document.getElementById('policy-modal-cancel').addEventListener('click', closePolicyModal);
  document.getElementById('policy-form').addEventListener('submit', handlePolicySubmit);
  document.getElementById('pm-device').addEventListener('change', renderModalPortGrid);
  document.getElementById('pm-refresh-devices').addEventListener('click', () => loadDevices(true));
  document.getElementById('pm-load-device-ports').addEventListener('click', async () => {
    const devId = document.getElementById('pm-device').value;
    if (!devId) return toast('请先选择设备', 'error');
    toast('正在读取设备实时端口...', 'info', 2000);
    await loadDevicePorts(devId, true);
    renderModalPortGrid();
    toast('端口状态已更新（绿点表示已连接）', 'success');
  });
  document.getElementById('pm-select-all-ports').addEventListener('click', () => {
    const devId = document.getElementById('pm-device').value;
    const count = (state.devicePortsMap.get(devId) || []).length || 24;
    for (let i = 1; i <= count; i++) state.modalSelectedPorts.add(String(i));
    renderModalPortGrid();
  });
  document.getElementById('pm-clear-ports').addEventListener('click', () => {
    state.modalSelectedPorts.clear();
    renderModalPortGrid();
  });

  // Quick time chips
  document.querySelectorAll('.chip[data-time]').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.getElementById('pm-time').value = chip.dataset.time;
    });
  });

  // Days presets
  document.querySelectorAll('[data-days-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.daysPreset;
      const set = preset === 'all' ? [0, 1, 2, 3, 4, 5, 6] : preset === 'weekday' ? [1, 2, 3, 4, 5] : [0, 6];
      document.querySelectorAll('#pm-days input[type="checkbox"]').forEach((c) => {
        c.checked = set.includes(Number(c.value));
      });
    });
  });

  // Manual modal events
  document.getElementById('manual-modal-close').addEventListener('click', closeManualModal);
  document.getElementById('manual-modal-cancel').addEventListener('click', closeManualModal);
  document.getElementById('manual-form').addEventListener('submit', handleManualSubmit);

  // Logs events
  document.getElementById('btn-refresh-logs').addEventListener('click', loadLogs);
  document.getElementById('log-filter-status').addEventListener('change', loadLogs);
  document.getElementById('log-filter-device').addEventListener('change', loadLogs);
  document.getElementById('btn-clear-logs').addEventListener('click', async () => {
    if (!confirm('确定清空所有执行日志吗？')) return;
    await api('/api/logs', { method: 'DELETE' });
    toast('日志已清空', 'success');
    loadLogs();
  });

  // Settings events
  document.getElementById('settings-form').addEventListener('submit', handleSettingsSubmit);
  document.getElementById('btn-test-auth').addEventListener('click', handleTestAuth);
  document.getElementById('network-config-form').addEventListener('submit', handleNetworkConfigSubmit);
  document.getElementById('cfg-server-port').addEventListener('input', () => {
    const val = Number(document.getElementById('cfg-server-port').value);
    if (Number.isInteger(val) && val >= 1 && val <= 65535) {
      state.networkDraft.port = val;
    }
    renderNetworkSettings();
  });
  document.querySelectorAll('[data-port-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = Number(btn.dataset.portPreset);
      document.getElementById('cfg-server-port').value = p;
      state.networkDraft.port = p;
      renderNetworkSettings();
    });
  });
  document.getElementById('cfg-lan-enabled').addEventListener('change', (e) => {
    state.networkDraft.lanAccessEnabled = e.target.checked;
    renderNetworkSettings();
  });
  document.getElementById('btn-lan-enable-all').addEventListener('click', () => {
    state.networkDraft.lanAccessEnabled = true;
    state.networkDraft.disabledLanIps.clear();
    renderNetworkSettings();
  });
  document.getElementById('btn-lan-disable-virtual').addEventListener('click', () => {
    state.networkDraft.lanAccessEnabled = true;
    const interfaces = state.network?.interfaces || [];
    for (const item of interfaces) {
      if (item.isVirtual) {
        state.networkDraft.disabledLanIps.add(item.address);
      } else {
        state.networkDraft.disabledLanIps.delete(item.address);
      }
    }
    renderNetworkSettings();
  });
  document.getElementById('btn-lan-local-only').addEventListener('click', () => {
    state.networkDraft.lanAccessEnabled = false;
    renderNetworkSettings();
  });
  document.getElementById('btn-refresh-lan-nics').addEventListener('click', () => {
    refreshNetworkConfig(true);
  });
  document.getElementById('btn-clear-stale-ips').addEventListener('click', () => {
    const ifaceIpSet = new Set((state.network?.interfaces || []).map((i) => i.address));
    for (const ip of [...state.networkDraft.disabledLanIps]) {
      if (!ifaceIpSet.has(ip)) state.networkDraft.disabledLanIps.delete(ip);
    }
    renderNetworkSettings();
  });

  // Website Access Password events (Password-only gate + Settings card)
  document.getElementById('wa-toggle-pwd').addEventListener('click', () => {
    const input = document.getElementById('wa-password');
    const btn = document.getElementById('wa-toggle-pwd');
    const isPwd = input.type === 'password';
    input.type = isPwd ? 'text' : 'password';
    btn.textContent = isPwd ? '隐藏' : '显示';
  });
  document.getElementById('wa-setup-toggle-pwd').addEventListener('click', () => {
    const input = document.getElementById('wa-setup-password');
    const btn = document.getElementById('wa-setup-toggle-pwd');
    const isPwd = input.type === 'password';
    input.type = isPwd ? 'text' : 'password';
    btn.textContent = isPwd ? '隐藏' : '显示';
  });

  document.getElementById('wa-unlock-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('wa-unlock-btn');
    const errBox = document.getElementById('wa-unlock-error');
    const password = document.getElementById('wa-password').value;
    errBox.classList.add('hidden');
    btn.disabled = true;
    btn.textContent = '验证中...';
    try {
      const res = await api('/api/web-auth/login', {
        method: 'POST',
        body: { password },
      });
      state.webAuth = res.webAuth;
      updateWebAuthUi();
      await bootstrapAfterWebAuth();
      toast('已解锁进入控制台', 'success');
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove('hidden');
      document.getElementById('wa-password').select();
    } finally {
      btn.disabled = false;
      btn.textContent = '解锁进入控制台';
    }
  });

  document.getElementById('wa-setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('wa-setup-btn');
    const errBox = document.getElementById('wa-setup-error');
    const password = document.getElementById('wa-setup-password').value;
    const confirmPwd = document.getElementById('wa-setup-confirm').value;
    errBox.classList.add('hidden');
    if (password.length < 4) {
      errBox.textContent = '访问密码长度至少为 4 位';
      errBox.classList.remove('hidden');
      return;
    }
    if (password !== confirmPwd) {
      errBox.textContent = '两次输入的密码不一致';
      errBox.classList.remove('hidden');
      return;
    }
    btn.disabled = true;
    btn.textContent = '保存中...';
    try {
      const res = await api('/api/web-auth/setup', {
        method: 'POST',
        body: { password },
      });
      state.webAuth = res.webAuth;
      updateWebAuthUi();
      await bootstrapAfterWebAuth();
      toast('网站访问密码已开启并登录', 'success');
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = '保存密码并进入';
    }
  });

  document.getElementById('wa-skip-setup-btn').addEventListener('click', async () => {
    try {
      const res = await api('/api/web-auth/setup', { method: 'POST', body: { skip: true } });
      state.webAuth = res.webAuth;
      updateWebAuthUi();
      await bootstrapAfterWebAuth();
      toast('已跳过密码设置，随时可在“系统设置”中开启', 'info', 4000);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('btn-web-lock').addEventListener('click', async () => {
    try {
      await api('/api/web-auth/logout', { method: 'POST' });
    } catch {
      // ignore
    }
    if (state.webAuth) {
      state.webAuth.authenticated = false;
      state.webAuth.locked = true;
    }
    showWebAuthScreen('unlock');
    toast('已锁定网站控制台', 'info');
  });

  document.getElementById('web-auth-settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const box = document.getElementById('was-result');
    const curPwd = document.getElementById('was-current-pwd').value;
    const newPwd = document.getElementById('was-new-pwd').value;
    const cfmPwd = document.getElementById('was-confirm-pwd').value;
    box.className = 'callout hidden';
    if (state.webAuth?.enabled && !curPwd) {
      box.className = 'callout error';
      box.textContent = '修改密码时请输入当前访问密码';
      return;
    }
    if (newPwd.length < 4) {
      box.className = 'callout error';
      box.textContent = '新访问密码长度至少为 4 位';
      return;
    }
    if (newPwd !== cfmPwd) {
      box.className = 'callout error';
      box.textContent = '两次输入的新密码不一致';
      return;
    }
    const btn = document.getElementById('was-save-btn');
    btn.disabled = true;
    try {
      const res = await api('/api/web-auth/password', {
        method: 'PUT',
        body: { currentPassword: curPwd, newPassword: newPwd },
      });
      state.webAuth = res.webAuth;
      updateWebAuthUi();
      document.getElementById('was-current-pwd').value = '';
      document.getElementById('was-new-pwd').value = '';
      document.getElementById('was-confirm-pwd').value = '';
      box.className = 'callout success';
      box.textContent = res.message || '网站访问密码已保存';
      toast('网站访问密码已更新', 'success');
    } catch (err) {
      box.className = 'callout error';
      box.textContent = err.message;
    } finally {
      btn.disabled = false;
      updateWebAuthUi();
    }
  });

  document.getElementById('was-disable-btn').addEventListener('click', async () => {
    const curPwd = document.getElementById('was-current-pwd').value;
    const box = document.getElementById('was-result');
    box.className = 'callout hidden';
    if (!curPwd) {
      box.className = 'callout error';
      box.textContent = '关闭密码保护前，请先在上方输入“当前访问密码”';
      document.getElementById('was-current-pwd').focus();
      return;
    }
    if (!confirm('确定关闭网站访问密码保护吗？关闭后任何可访问此端口的人都可直接操作控制台。')) return;
    try {
      const res = await api('/api/web-auth/disable', {
        method: 'POST',
        body: { currentPassword: curPwd },
      });
      state.webAuth = res.webAuth;
      updateWebAuthUi();
      document.getElementById('was-current-pwd').value = '';
      document.getElementById('was-new-pwd').value = '';
      document.getElementById('was-confirm-pwd').value = '';
      box.className = 'callout success';
      box.textContent = res.message || '已关闭网站密码保护';
      toast('已关闭网站密码保护', 'info');
    } catch (err) {
      box.className = 'callout error';
      box.textContent = err.message;
    }
  });

  document.getElementById('was-revoke-btn').addEventListener('click', async () => {
    if (!confirm('确定使所有其他已登录浏览器立即下线吗？（当前浏览器会保持登录）')) return;
    const box = document.getElementById('was-result');
    box.className = 'callout hidden';
    try {
      const res = await api('/api/web-auth/revoke-all', { method: 'POST', body: {} });
      box.className = 'callout success';
      box.textContent = res.message || '已踢出其他浏览器会话';
      toast('其他浏览器需重新输入密码', 'success');
    } catch (err) {
      box.className = 'callout error';
      box.textContent = err.message;
    }
  });

  // First-entry login screen & logout
  document.getElementById('login-toggle-pwd').addEventListener('click', () => {
    const input = document.getElementById('login-password');
    const btn = document.getElementById('login-toggle-pwd');
    const isPwd = input.type === 'password';
    input.type = isPwd ? 'text' : 'password';
    btn.textContent = isPwd ? '隐藏' : '显示';
  });

  document.getElementById('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('login-submit-btn');
    const errBox = document.getElementById('login-error');
    const username = document.getElementById('login-username').value.trim();
    const password = document.getElementById('login-password').value;
    const accountType = document.getElementById('login-account-type').value;

    errBox.classList.add('hidden');
    btn.disabled = true;
    btn.textContent = '正在登录并同步设备...';

    try {
      const res = await api('/api/auth/login', {
        method: 'POST',
        body: { username, password, accountType },
      });
      state.selectedDeviceIndex = null;
      state.devicePortsMap.clear();
      state.deviceVlanMap.clear();
      showAppShell();
      await loadStatus();
      await loadDevices(false);
      await loadPolicies();
      toast(`登录成功！已同步 ${(res.devices || []).length} 台商云设备`, 'success');
      if (res.syncWarning) {
        toast(`设备同步提示: ${res.syncWarning}`, 'info', 5000);
      }
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = '登录并同步交换机';
    }
  });

  document.getElementById('btn-enter-local-only').addEventListener('click', async () => {
    showAppShell();
    await loadStatus();
    await loadDevices(false);
    await loadPolicies();
    switchView('devices');
    toast('已进入本地直连模式，可添加本地交换机或随时在左下角登录商云', 'info', 4000);
  });

  document.getElementById('btn-logout-account').addEventListener('click', async () => {
    if (!state.status?.configured) {
      showLoginScreen();
      return;
    }
    if (!confirm('确定退出当前 TP-LINK 商云账号并返回登录界面吗？（本地交换机与定时策略会保留）')) return;
    try {
      await api('/api/auth/logout', { method: 'POST' });
      state.selectedDeviceIndex = null;
      state.devicePortsMap.clear();
      state.deviceVlanMap.clear();
      showLoginScreen();
      toast('已退出当前商云账号', 'info');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

// ---------- 802.1Q VLAN & PVID Management ----------
async function loadDeviceVlan(deviceIndex, silent = false) {
  const dev = state.devices.find((d) => d.deviceIndex === deviceIndex);
  if (!dev) return null;
  const tbody = document.getElementById('vlan-tbody');
  const pvidGrid = document.getElementById('vlan-pvid-grid');
  if (state.selectedDeviceIndex === deviceIndex) {
    setRefreshStamp('vlan-refresh-stamp', 'loading', '正在刷新 VLAN...');
  }
  if (!silent) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">正在从交换机读取 802.1Q VLAN 配置...</td></tr>';
    pvidGrid.innerHTML = '<div style="grid-column:1/-1;color:#94a3b8;text-align:center;padding:18px;">正在读取端口 PVID...</div>';
  }
  try {
    const qs = dev.source === 'local' ? '' : `?projectId=${encodeURIComponent(dev.projectId || '')}`;
    const data = await api(`/api/devices/${encodeURIComponent(deviceIndex)}/vlan${qs}`);
    state.deviceVlanMap.set(deviceIndex, data.vlan);
    if (state.selectedDeviceIndex === deviceIndex) {
      renderDeviceVlan(deviceIndex);
      setRefreshStamp('vlan-refresh-stamp', 'done', '已刷新');
    }
    return data.vlan;
  } catch (err) {
    if (state.selectedDeviceIndex === deviceIndex) {
      setRefreshStamp('vlan-refresh-stamp', 'idle', '');
    }
    if (!silent) {
      tbody.innerHTML = `<tr><td colspan="7" class="empty-cell error-text">读取 VLAN 配置失败: ${escHtml(err.message)}</td></tr>`;
      pvidGrid.innerHTML = '';
      toast(`读取 VLAN 失败: ${err.message}`, 'error', 5000);
    }
    return null;
  }
}

function renderDeviceVlan(deviceIndex) {
  const vlanCfg = state.deviceVlanMap.get(deviceIndex);
  const pill = document.getElementById('vlan-state-pill');
  const toggle = document.getElementById('vlan-enable-toggle');
  const tbody = document.getElementById('vlan-tbody');
  const pvidGrid = document.getElementById('vlan-pvid-grid');
  const pvidSel = document.getElementById('pvid-target-select');

  if (!vlanCfg) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">暂无 VLAN 数据，请点击“刷新 VLAN”</td></tr>';
    return;
  }

  toggle.checked = Boolean(vlanCfg.enabled);
  pill.className = `pill ${vlanCfg.enabled ? 'pill-ok' : 'pill-offline'}`;
  pill.textContent = vlanCfg.enabled ? '已开启 802.1Q' : `未开启 (${vlanCfg.mode || 'disabled'})`;

  const vlans = vlanCfg.vlans || [];
  const portCount = Number(vlanCfg.portCount || 24);

  if (!vlanCfg.enabled) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">当前设备未启用 802.1Q VLAN。打开上方开关并点击 <strong>“应用开关”</strong> 即可开始配置。</td></tr>';
  } else if (vlans.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">暂无 VLAN 条目，请点击右上角 <strong>“+ 新增 VLAN”</strong></td></tr>';
  } else {
    tbody.innerHTML = vlans
      .map((v) => {
        const isDefault = v.vid === 1;
        const checked = state.selectedVlansForDelete.has(v.vid) ? 'checked' : '';
        return `
          <tr>
            <td><input type="checkbox" class="vlan-row-check" data-vid="${v.vid}" ${checked} ${isDefault ? 'disabled title="默认 VLAN 1 不可删除"' : ''} /></td>
            <td><strong>VLAN ${escHtml(v.vid)}</strong>${isDefault ? ' <span class="pill pill-keep" style="font-size:11px;">默认</span>' : ''}</td>
            <td>${v.name ? escHtml(v.name) : '<span class="muted">—</span>'}</td>
            <td>${v.untaggedStr ? `<span class="pill pill-untag">${escHtml(v.untaggedStr)}</span>` : '<span class="muted">—</span>'}</td>
            <td>${v.taggedStr ? `<span class="pill pill-tag">${escHtml(v.taggedStr)}</span>` : '<span class="muted">—</span>'}</td>
            <td style="font-variant-numeric:tabular-nums;">${v.memberPorts?.length || 0} 口</td>
            <td>
              <div class="row-actions">
                <button type="button" class="btn btn-secondary btn-xs btn-vlan-edit" data-vid="${v.vid}">编辑</button>
                ${isDefault ? '' : `<button type="button" class="btn btn-ghost btn-xs btn-vlan-del" style="color:var(--danger);" data-vid="${v.vid}">删除</button>`}
              </div>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  tbody.querySelectorAll('.vlan-row-check').forEach((chk) => {
    chk.addEventListener('change', () => {
      const vid = Number(chk.dataset.vid);
      if (chk.checked) state.selectedVlansForDelete.add(vid);
      else state.selectedVlansForDelete.delete(vid);
      renderDeviceVlan(deviceIndex);
    });
  });

  tbody.querySelectorAll('.btn-vlan-edit').forEach((btn) => {
    btn.addEventListener('click', () => {
      const v = vlans.find((x) => x.vid === Number(btn.dataset.vid));
      if (v) openVlanModal(v);
    });
  });

  tbody.querySelectorAll('.btn-vlan-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const vid = Number(btn.dataset.vid);
      if (!confirm(`确定删除 VLAN ${vid} 吗？`)) return;
      await executeDeleteVlans([vid]);
    });
  });

  const deletableCount = vlans.filter((v) => v.vid !== 1).length;
  document.getElementById('vlan-check-all').checked = deletableCount > 0 && state.selectedVlansForDelete.size === deletableCount;
  document.getElementById('btn-del-selected-vlans').disabled = state.selectedVlansForDelete.size === 0;
  document.getElementById('btn-add-vlan').disabled = !vlanCfg.enabled;

  // Render PVID 2-row physical port grid
  const portMembershipMap = new Map();
  for (let p = 1; p <= portCount; p++) portMembershipMap.set(p, []);
  for (const v of vlans) {
    for (const p of v.untaggedPorts || []) portMembershipMap.get(p)?.push(`${v.vid}U`);
    for (const p of v.taggedPorts || []) portMembershipMap.get(p)?.push(`${v.vid}T`);
  }

  const cols = Math.max(1, Math.ceil(portCount / 2));
  pvidGrid.style.gridTemplateColumns = `repeat(${cols}, minmax(76px, 1fr))`;
  const nums = [];
  for (let i = 1; i <= portCount; i++) nums.push(i);
  const physicalNums = orderPortsPhysical(nums);

  pvidGrid.innerHTML = physicalNums
    .map((p) => {
      const pid = String(p);
      const pvid = Number(vlanCfg.pvids?.[pid] ?? 1) || 1;
      const isSelected = state.selectedPvidPorts.has(pid);
      const mbrs = portMembershipMap.get(p) || [];
      const mbrText = mbrs.length > 0 ? mbrs.join(' ') : 'VLAN 1';
      const tip = `端口 ${p}\n当前 PVID: ${pvid}\n所属 VLAN: ${mbrText}`;
      return `
        <div class="pvid-tile ${isSelected ? 'selected' : ''} ${pvid !== 1 ? 'is-custom-pvid' : ''}" data-port="${pid}" title="${escHtml(tip)}">
          <div class="pvid-tile-num">端口 ${p}</div>
          <div class="pvid-tile-badge">PVID ${pvid}</div>
          <div class="pvid-tile-sub">${escHtml(mbrText)}</div>
        </div>
      `;
    })
    .join('');

  pvidGrid.querySelectorAll('.pvid-tile').forEach((tile) => {
    tile.addEventListener('click', () => {
      const pid = tile.dataset.port;
      if (state.selectedPvidPorts.has(pid)) state.selectedPvidPorts.delete(pid);
      else state.selectedPvidPorts.add(pid);
      renderDeviceVlan(deviceIndex);
    });
  });

  // Populate target PVID select from existing VLANs
  const prevPvidVal = pvidSel.value;
  pvidSel.innerHTML = `<option value="">选择目标 PVID...</option>${vlans
    .map((v) => `<option value="${v.vid}">VLAN ${v.vid}${v.name ? ' · ' + escHtml(v.name) : ''}</option>`)
    .join('')}`;
  if (prevPvidVal && vlans.some((v) => String(v.vid) === prevPvidVal)) {
    pvidSel.value = prevPvidVal;
  }

  const selPvidArr = [...state.selectedPvidPorts].sort((a, b) => Number(a) - Number(b));
  document.getElementById('pvid-selected-count').textContent = selPvidArr.length;
  document.getElementById('pvid-selected-preview').textContent = selPvidArr.length > 0 ? `（端口 ${selPvidArr.join(', ')}）` : '';
  document.getElementById('btn-apply-pvid').disabled = !vlanCfg.enabled || selPvidArr.length === 0;
}

async function handleApplyVlanMode() {
  if (!state.selectedDeviceIndex) return;
  const dev = state.devices.find((d) => d.deviceIndex === state.selectedDeviceIndex);
  const enabled = document.getElementById('vlan-enable-toggle').checked;
  const msg = enabled
    ? '确定启用 802.1Q VLAN 模式吗？（启用后端口 VLAN / MTU VLAN 将自动关闭）'
    : '确定关闭 802.1Q VLAN 模式吗？（关闭后当前 802.1Q VLAN 配置可能会丢失并恢复默认 PVID=1）';
  if (!confirm(msg)) {
    renderDeviceVlan(state.selectedDeviceIndex);
    return;
  }

  const btn = document.getElementById('btn-apply-vlan-mode');
  btn.disabled = true;
  btn.textContent = '应用中...';
  try {
    const res = await api(`/api/devices/${encodeURIComponent(state.selectedDeviceIndex)}/vlan/mode`, {
      method: 'PUT',
      body: { enabled, projectId: dev?.projectId || '' },
    });
    state.deviceVlanMap.set(state.selectedDeviceIndex, res.vlan);
    renderDeviceVlan(state.selectedDeviceIndex);
    toast(enabled ? '已启用 802.1Q VLAN' : '已关闭 802.1Q VLAN', 'success');
  } catch (err) {
    toast(`切换 VLAN 开关失败: ${err.message}`, 'error', 5000);
    renderDeviceVlan(state.selectedDeviceIndex);
  } finally {
    btn.disabled = false;
    btn.textContent = '应用开关';
  }
}

async function executeDeleteVlans(vids) {
  if (!state.selectedDeviceIndex) return;
  const dev = state.devices.find((d) => d.deviceIndex === state.selectedDeviceIndex);
  try {
    const res = await api(`/api/devices/${encodeURIComponent(state.selectedDeviceIndex)}/vlan`, {
      method: 'DELETE',
      body: { vids, projectId: dev?.projectId || '' },
    });
    state.selectedVlansForDelete.clear();
    state.deviceVlanMap.set(state.selectedDeviceIndex, res.vlan);
    renderDeviceVlan(state.selectedDeviceIndex);
    toast(`已删除 VLAN: ${vids.join(', ')}`, 'success');
  } catch (err) {
    toast(`删除 VLAN 失败: ${err.message}`, 'error', 5000);
  }
}

async function handleDeleteSelectedVlans() {
  const vids = [...state.selectedVlansForDelete].sort((a, b) => a - b);
  if (vids.length === 0) return;
  if (!confirm(`确定删除选中的 ${vids.length} 个 VLAN（${vids.join(', ')}）吗？`)) return;
  await executeDeleteVlans(vids);
}

async function handleApplyPvidBatch() {
  if (!state.selectedDeviceIndex) return;
  const ports = [...state.selectedPvidPorts].sort((a, b) => Number(a) - Number(b));
  const pvid = Number(document.getElementById('pvid-target-select').value);
  if (ports.length === 0) return toast('请先点击选择至少一个端口', 'error');
  if (!Number.isInteger(pvid) || pvid < 1) return toast('请先选择目标 PVID', 'error');

  const dev = state.devices.find((d) => d.deviceIndex === state.selectedDeviceIndex);
  const btn = document.getElementById('btn-apply-pvid');
  btn.disabled = true;
  btn.textContent = '下发中...';
  try {
    const res = await api(`/api/devices/${encodeURIComponent(state.selectedDeviceIndex)}/vlan/pvid`, {
      method: 'PUT',
      body: { ports, pvid, projectId: dev?.projectId || '' },
    });
    state.selectedPvidPorts.clear();
    state.deviceVlanMap.set(state.selectedDeviceIndex, res.vlan);
    renderDeviceVlan(state.selectedDeviceIndex);
    loadDevicePorts(state.selectedDeviceIndex, true);
    toast(`已将端口 ${ports.join(', ')} 的 PVID 设置为 ${pvid}`, 'success');
  } catch (err) {
    toast(`设置 PVID 失败: ${err.message}`, 'error', 5000);
  } finally {
    btn.disabled = false;
    btn.textContent = '应用 PVID';
  }
}

// ---------- VLAN Add/Edit Modal ----------
function openVlanModal(vlanEntry = null) {
  const vlanCfg = state.deviceVlanMap.get(state.selectedDeviceIndex);
  const portCount = Number(vlanCfg?.portCount || (state.devicePortsMap.get(state.selectedDeviceIndex) || []).length || 24);
  const isEdit = Boolean(vlanEntry);

  document.getElementById('vlan-modal-title').textContent = isEdit ? `编辑 VLAN ${vlanEntry.vid}` : '新增 802.1Q VLAN';
  document.getElementById('vm-is-edit').value = isEdit ? '1' : '0';
  const vidInput = document.getElementById('vm-vid');
  vidInput.value = isEdit ? vlanEntry.vid : '';
  vidInput.disabled = isEdit;
  document.getElementById('vm-name').value = isEdit ? (vlanEntry.name || '') : '';
  const isVlan1 = isEdit && vlanEntry.vid === 1;
  document.getElementById('vm-auto-pvid').checked = !isVlan1;
  document.getElementById('vm-auto-pvid-row').classList.toggle('hidden', isVlan1);
  document.getElementById('vm-remove-vlan1').checked = !isVlan1;
  document.getElementById('vm-remove-vlan1-row').classList.toggle('hidden', isVlan1);

  state.vlanModalPortStates.clear();
  const untagSet = new Set(vlanEntry?.untaggedPorts || []);
  const tagSet = new Set(vlanEntry?.taggedPorts || []);
  for (let p = 1; p <= portCount; p++) {
    state.vlanModalPortStates.set(p, untagSet.has(p) ? 'untag' : tagSet.has(p) ? 'tag' : 'none');
  }
  renderVlanModalPortMatrix(portCount);
  document.getElementById('vlan-modal').classList.remove('hidden');
}

function closeVlanModal() {
  document.getElementById('vlan-modal').classList.add('hidden');
}

function setAllVlanModalPorts(targetState) {
  for (const p of state.vlanModalPortStates.keys()) {
    state.vlanModalPortStates.set(p, targetState);
  }
  renderVlanModalPortMatrix(state.vlanModalPortStates.size);
}

function renderVlanModalPortMatrix(portCount) {
  const grid = document.getElementById('vm-port-matrix');
  const cols = Math.max(1, Math.ceil(portCount / 2));
  grid.style.gridTemplateColumns = `repeat(${cols}, minmax(48px, 1fr))`;

  const nums = [];
  for (let i = 1; i <= portCount; i++) nums.push(i);
  const physical = orderPortsPhysical(nums);

  const labelMap = { none: '非成员', untag: 'Untag', tag: 'Tag' };
  const nextMap = { none: 'untag', untag: 'tag', tag: 'none' };

  let untagCnt = 0;
  let tagCnt = 0;
  for (const s of state.vlanModalPortStates.values()) {
    if (s === 'untag') untagCnt++;
    if (s === 'tag') tagCnt++;
  }
  document.getElementById('vm-port-summary').textContent = `Untagged ${untagCnt} 口 · Tagged ${tagCnt} 口`;

  grid.innerHTML = physical
    .map((p) => {
      const st = state.vlanModalPortStates.get(p) || 'none';
      return `
        <button type="button" class="vpm-btn st-${st}" data-port="${p}">
          <span class="vpm-num">${p}</span>
          <span class="vpm-tag">${labelMap[st]}</span>
        </button>
      `;
    })
    .join('');

  grid.querySelectorAll('.vpm-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = Number(btn.dataset.port);
      const cur = state.vlanModalPortStates.get(p) || 'none';
      state.vlanModalPortStates.set(p, nextMap[cur]);
      renderVlanModalPortMatrix(portCount);
    });
  });
}

async function handleVlanSubmit(e) {
  e.preventDefault();
  if (!state.selectedDeviceIndex) return;
  const dev = state.devices.find((d) => d.deviceIndex === state.selectedDeviceIndex);
  const vid = Number(document.getElementById('vm-vid').value);
  const name = document.getElementById('vm-name').value.trim();
  const setPvidForUntagged = vid !== 1 && document.getElementById('vm-auto-pvid').checked;
  const removeFromVlan1 = vid !== 1 && document.getElementById('vm-remove-vlan1').checked;

  const untaggedPorts = [];
  const taggedPorts = [];
  for (const [p, st] of state.vlanModalPortStates.entries()) {
    if (st === 'untag') untaggedPorts.push(p);
    else if (st === 'tag') taggedPorts.push(p);
  }
  if (vid !== 1 && untaggedPorts.length === 0 && taggedPorts.length === 0) {
    return toast('请至少选择一个 Untagged 或 Tagged 端口', 'error');
  }

  const btn = document.getElementById('vm-submit-btn');
  btn.disabled = true;
  btn.textContent = '下发中...';
  try {
    const res = await api(`/api/devices/${encodeURIComponent(state.selectedDeviceIndex)}/vlan`, {
      method: 'POST',
      body: {
        projectId: dev?.projectId || '',
        vid,
        name,
        untaggedPorts,
        taggedPorts,
        setPvidForUntagged,
        removeFromVlan1,
      },
    });
    state.deviceVlanMap.set(state.selectedDeviceIndex, res.vlan);
    closeVlanModal();
    renderDeviceVlan(state.selectedDeviceIndex);
    loadDevicePorts(state.selectedDeviceIndex, true);
    toast(`VLAN ${vid} 已保存并生效`, 'success');
  } catch (err) {
    toast(`保存 VLAN 失败: ${err.message}`, 'error', 5000);
  } finally {
    btn.disabled = false;
    btn.textContent = '保存 VLAN';
  }
}

// ---------- Local Direct Switch Modal & Legacy Import ----------
function openLocalSwitchModal(sw = null) {
  const isEdit = Boolean(sw);
  document.getElementById('local-sw-modal-title').textContent = isEdit ? `编辑本地交换机 · ${sw.deviceName}` : '添加本地直连交换机';
  document.getElementById('lsw-id').value = sw?.id || '';
  document.getElementById('lsw-name').value = sw?.deviceName || '';
  document.getElementById('lsw-host').value = sw?.host || '';
  document.getElementById('lsw-username').value = sw?.username || 'admin';
  document.getElementById('lsw-password').value = '';
  document.getElementById('lsw-pwd-hint').textContent = isEdit ? '（留空保持原密码不变）' : '';
  document.getElementById('lsw-protocol').value = sw?.protocol || 'auto';
  document.getElementById('lsw-test-result').className = 'callout hidden';
  document.getElementById('local-switch-modal').classList.remove('hidden');
}

function closeLocalSwitchModal() {
  document.getElementById('local-switch-modal').classList.add('hidden');
}

async function handleTestLocalSwitch() {
  const btn = document.getElementById('btn-test-local-sw');
  const box = document.getElementById('lsw-test-result');
  btn.disabled = true;
  btn.textContent = '探测中...';
  box.className = 'callout hidden';
  try {
    const res = await api('/api/local-switches/test', {
      method: 'POST',
      body: {
        id: document.getElementById('lsw-id').value || undefined,
        host: document.getElementById('lsw-host').value.trim(),
        username: document.getElementById('lsw-username').value.trim(),
        password: document.getElementById('lsw-password').value,
        protocol: document.getElementById('lsw-protocol').value,
      },
    });
    const info = res.info || {};
    box.className = 'callout success';
    box.textContent = `连接成功！识别型号：${info.deviceModel || '未知'} · 协议：${info.protocol} · 端口数：${info.portCount || 24} · MAC：${info.mac || '—'}`;
    if (!document.getElementById('lsw-name').value.trim() && (info.deviceDescription || info.deviceModel)) {
      document.getElementById('lsw-name').value = info.deviceDescription || info.deviceModel;
    }
  } catch (err) {
    box.className = 'callout error';
    box.textContent = `连接失败：${err.message}`;
  } finally {
    btn.disabled = false;
    btn.textContent = '测试连接';
  }
}

async function handleLocalSwitchSubmit(e) {
  e.preventDefault();
  const id = document.getElementById('lsw-id').value;
  const payload = {
    name: document.getElementById('lsw-name').value.trim(),
    host: document.getElementById('lsw-host').value.trim(),
    username: document.getElementById('lsw-username').value.trim(),
    password: document.getElementById('lsw-password').value,
    protocol: document.getElementById('lsw-protocol').value,
  };
  const btn = document.getElementById('lsw-submit-btn');
  const box = document.getElementById('lsw-test-result');
  btn.disabled = true;
  btn.textContent = '验证并保存...';
  box.className = 'callout hidden';
  try {
    let saved;
    if (id) {
      const res = await api(`/api/local-switches/${encodeURIComponent(id)}`, { method: 'PUT', body: payload });
      saved = res.switch;
      toast(`本地交换机【${saved.deviceName}】已更新`, 'success');
    } else {
      const res = await api('/api/local-switches', { method: 'POST', body: payload });
      saved = res.switch;
      toast(`已添加本地交换机【${saved.deviceName}】`, 'success');
    }
    closeLocalSwitchModal();
    await loadDevices(false);
    if (saved?.deviceIndex) {
      selectDevice(saved.deviceIndex, true);
    }
  } catch (err) {
    box.className = 'callout error';
    box.textContent = `保存失败：${err.message}`;
  } finally {
    btn.disabled = false;
    btn.textContent = '保存交换机';
  }
}

async function handleImportLegacyLocal() {
  const btn = document.getElementById('btn-import-legacy-local');
  btn.disabled = true;
  try {
    const res = await api('/api/local-switches/import-legacy', { method: 'POST', body: {} });
    state.legacyLocalImport = res.legacyLocalImport;
    updateLegacyImportButton();
    toast(`导入完成：新增 ${res.added} 台本地交换机${res.skipped ? `（跳过重复 ${res.skipped} 台）` : ''}`, 'success', 4000);
    await loadDevices(false);
  } catch (err) {
    toast(`导入失败: ${err.message}`, 'error', 5000);
  } finally {
    btn.disabled = false;
  }
}

async function bootstrapAfterWebAuth() {
  await loadStatus();
  if (!state.status?.hasAnyMode) {
    showLoginScreen();
    return;
  }
  showAppShell();
  await loadDevices(false);
  await loadPolicies();
}

async function init() {
  bindEvents();
  tickClock();
  setInterval(tickClock, 1000);
  setInterval(() => {
    if (!document.getElementById('web-auth-screen').classList.contains('hidden')) return;
    loadStatus();
  }, 15000);

  const wa = await loadWebAuthStatus();
  if (wa.locked) {
    showWebAuthScreen('unlock');
    return;
  }
  if (wa.needsSetup) {
    showWebAuthScreen('setup');
    return;
  }

  await bootstrapAfterWebAuth();
}

init();
