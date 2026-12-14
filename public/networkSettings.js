import { escHtml } from './display.js';
import { addressScope, formatEndpoint } from './networkAddresses.js';

const families = [
  { family: 'IPv4', key: 'ipv4LanEnabled' },
  { family: 'IPv6', key: 'ipv6LanEnabled' },
];

function endpoint(ip, port) {
  const url = escHtml(formatEndpoint(ip, port));
  if (ip.includes('%')) return `<span class="net-address">${url}</span>`;
  return `<a class="net-address" href="${url}/" target="_blank" rel="noopener noreferrer">${url}/</a>`;
}

function addressRow(item, port) {
  const status = !item.available ? '等待网卡恢复' : item.currentlyListening ? '当前监听' : '当前未监听';
  const scope = addressScope(item.address);
  const scopeText = scope === 'global' ? ' · 公网 IPv6' : scope === 'ula' ? ' · 本地 IPv6' : '';
  const address = item.available ? endpoint(item.address, port) : escHtml(formatEndpoint(item.address, port));
  return `<label class="net-address-choice">
    <input type="checkbox" class="lan-nic-toggle" value="${escHtml(item.key)}" aria-label="监听 ${escHtml(item.address)}"
      data-family="${item.family}" ${item.available ? '' : 'data-offline'} />
    <span>${address}
      <small class="${item.currentlyListening ? 'net-listening' : ''}">${escHtml(item.name)}${scopeText} · ${status}</small>
    </span>
  </label>`;
}

function addressList(net) {
  const local = net.activeLoopbacks.map((ip) => endpoint(ip, net.activePort)).join('');
  const columns = families.map(({ family }) => {
    const items = net.interfaces.filter((item) => item.family === family);
    const render = (entries) => entries.map((item) => addressRow(item, net.activePort)).join('');
    const regular = items.filter((item) => !item.linkLocal);
    const scoped = items.filter((item) => item.linkLocal);
    const external = items.filter((item) => item.available && addressScope(item.address) === 'global');
    const hint = family === 'IPv6' ? `<small class="net-public-note">${external.length
      ? `外网访问需放行 IPv6 入站 TCP ${net.activePort}。当前使用 HTTP，公网访问建议通过 HTTPS 反向代理。`
      : '当前没有检测到公网 IPv6 地址。'}</small>` : '';
    const more = !scoped.length ? '' : `<details class="net-scoped" ${scoped.some((item) => item.selected) ? 'open' : ''}>
      <summary>链路本地地址（${scoped.length}）</summary>
      <small>% 后为本机接口编号，地址仅在对应链路内使用。</small>
      ${render(scoped)}</details>`;
    return `<section class="net-column" aria-label="${family} 网卡"><h3>${family}</h3>
      ${regular.length ? render(regular) : '<small>未检测到常规地址</small>'}${hint}${more}</section>`;
  });
  return `<section class="net-column net-loopbacks"><h3>${net.hostViaEnv ? '本机' : '本机 · 始终保留'}</h3>
    ${local || '<small>当前未监听本机回环地址</small>'}</section>${columns.join('')}`;
}

export function createNetworkSettings({ api, toast }) {
  const byId = (id) => document.getElementById(id);
  const form = byId('network-config-form');
  const port = byId('cfg-server-port');
  const custom = byId('cfg-custom-lan');
  const grid = byId('lan-interfaces-grid');
  const result = byId('network-config-result');
  const save = byId('btn-save-network-config');
  const refresh = byId('btn-refresh-lan-nics');
  const localOnly = byId('btn-lan-local-only');
  const excludeVirtual = byId('btn-lan-disable-virtual');
  const switches = { IPv4: byId('cfg-ipv4-enabled'), IPv6: byId('cfg-ipv6-enabled') };
  let net;
  let lastList;
  let selected = new Set();
  let dirty = false;
  let saving = false;
  let request = 0;

  function controls() {
    if (!net) return;
    const locked = saving || net.hostViaEnv;
    for (const el of [...Object.values(switches), custom, localOnly, excludeVirtual]) el.disabled = locked;
    port.disabled = saving || net.portViaEnv;
    for (const chip of form.querySelectorAll('[data-port-preset]')) chip.disabled = port.disabled;
    save.disabled = saving || (net.hostViaEnv && net.portViaEnv);
    refresh.disabled = saving;
    for (const input of grid.querySelectorAll('.lan-nic-toggle')) {
      const on = switches[input.dataset.family].checked;
      input.checked = on && (custom.checked ? selected.has(input.value) : !input.hasAttribute('data-offline'));
      input.disabled = locked || !custom.checked || (input.hasAttribute('data-offline') && !input.checked);
    }
    const warnings = [...net.activeBindWarnings];
    const oldSelection = !dirty && !net.hostViaEnv && net.lanAccessEnabled && net.customLanAccess &&
      !net.ipv6LanEnabled && net.disabledLanIps.some((ip) => ip.includes(':')) &&
      net.interfaces.some((i) => i.family === 'IPv6' && i.available && !net.disabledLanIps.includes(i.address));
    if (oldSelection) {
      warnings.push('旧页面的 IPv6 选择未生效。需要对外访问时，请重新勾选下方的 IPv6 地址并保存，无需重启。');
    }
    if (net.hostViaEnv) warnings.push(`HOST=${net.envHost} 已指定监听地址，无法在此修改。`);
    if (net.portViaEnv) warnings.push(`PORT=${net.activePort} 已指定端口，无法在此修改。`);
    if (custom.checked && net.interfaces.some((i) => !i.available && selected.has(i.key))) {
      warnings.push('部分所选地址不可用，网卡恢复后将自动重试。');
    }
    if (!oldSelection && custom.checked && families.some(({ family }) => switches[family].checked &&
        !net.interfaces.some((i) => i.family === family && selected.has(i.key)))) {
      warnings.push('已开启的协议若未勾选地址，只保留本机访问。');
    }
    byId('network-env-warning').textContent = warnings.join(' ');
    byId('network-env-warning').classList.toggle('hidden', !warnings.length);
  }

  function sync(network, preserve = false) {
    if (!network || typeof network.customLanAccess !== 'boolean') {
      result.className = 'callout warn';
      result.textContent = '服务端尚未加载新版监听设置，请重启服务并刷新页面。';
      return;
    }
    if (preserve && dirty && net) {
      // Do not let a draft refer to an IP that has since moved to a different
      // adapter. Only follow a replacement already matched by the service.
      const keys = new Set(network.interfaces.map((i) => i.key));
      for (const key of [...selected]) {
        if (keys.has(key)) continue;
        selected.delete(key);
        const old = net.interfaces.find((item) => item.key === key);
        const matches = old?.selected ? network.interfaces.filter((item) => item.selected &&
          item.adapter === old.adapter && addressScope(item.address) === addressScope(old.address)) : [];
        if (matches.length === 1) selected.add(matches[0].key);
        result.className = 'callout warn';
        result.textContent = '编辑期间网卡地址已变更，请核对勾选项后保存。';
      }
    }
    net = network;
    if (!preserve || !dirty) {
      port.value = net.portViaEnv ? net.activePort : net.savedPort;
      for (const { family, key } of families) switches[family].checked = net.lanAccessEnabled && net[key];
      custom.checked = net.customLanAccess;
      selected = new Set(net.interfaces.filter((item) => item.selected).map((item) => item.key));
      dirty = false;
    }
    const counts = families.map(({ family }) => {
      const n = net.interfaces.filter((item) => item.family === family && item.currentlyListening).length;
      return `${family} 对外监听 ${n} 个地址`;
    });
    byId('lan-access-summary').textContent = counts.join(' · ');
    byId('server-port-pill').textContent = `当前运行端口 ${net.activePort}`;
    byId('network-note').textContent = (net.hostViaEnv ? '' : '本机访问始终保留，保存后立即生效。自定义模式下，已选网卡更换 IP 后自动更新监听，未选网卡不会自动开放。') +
      (net.passwordRequired ? '其他设备访问仍需访问密码。' : '尚未设置网站访问密码。');
    const html = addressList(net);
    if (lastList !== html) {
      const expanded = grid.querySelector('details')?.open;
      grid.innerHTML = html;
      lastList = html;
      if (expanded && grid.querySelector('details')) grid.querySelector('details').open = true;
    }
    controls();
  }

  function edited() {
    dirty = true;
    result.className = 'callout hidden';
    controls();
  }
  form.addEventListener('change', ({ target }) => {
    if (target.classList.contains('lan-nic-toggle')) {
      const family = target.dataset.family;
      if (target.checked) {
        // A direct address selection may enable its protocol, but must not
        // silently re-enable other previously selected addresses.
        if (!switches[family].checked) {
          for (const item of net.interfaces) if (item.family === family) selected.delete(item.key);
          switches[family].checked = true;
        }
        selected.add(target.value);
      } else {
        selected.delete(target.value);
        if (!net.interfaces.some((i) => i.family === family && selected.has(i.key))) switches[family].checked = false;
      }
    } else if (target === custom && custom.checked && !selected.size && !net.customLanAccess) {
      selected = new Set(net.interfaces.filter((i) => i.available && switches[i.family].checked).map((i) => i.key));
    }
    edited();
  });
  port.addEventListener('input', edited);
  form.querySelectorAll('[data-port-preset]').forEach((chip) => {
    chip.addEventListener('click', () => {
      port.value = chip.dataset.portPreset;
      edited();
    });
  });
  excludeVirtual.addEventListener('click', () => {
    if (!custom.checked) selected = new Set(net.interfaces.filter((i) => i.available && switches[i.family].checked).map((i) => i.key));
    for (const item of net.interfaces) if (item.isVirtual) selected.delete(item.key);
    custom.checked = true;
    edited();
  });
  localOnly.addEventListener('click', () => {
    switches.IPv4.checked = switches.IPv6.checked = false;
    custom.checked = true;
    selected.clear();
    edited();
  });

  async function reload(manual) {
    if (saving || form.inert) return;
    const token = ++request;
    try {
      const { network } = await api('/api/network-config');
      if (token !== request) return;
      sync(network, true);
      if (manual) toast('已刷新本机地址', 'success');
    } catch (err) {
      if (manual) toast(err.message, 'error');
    }
  }
  refresh.addEventListener('click', () => reload(true));
  setInterval(() => {
    if (!document.hidden && byId('view-settings').classList.contains('active') && net) reload(false);
  }, 5000);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!net || saving || save.disabled) return;
    const body = {};
    if (!net.portViaEnv && Number(port.value) !== net.savedPort) body.port = Number(port.value);
    if (!net.hostViaEnv) {
      body.ipv4LanEnabled = switches.IPv4.checked;
      body.ipv6LanEnabled = switches.IPv6.checked;
      body.lanAccessEnabled = body.ipv4LanEnabled || body.ipv6LanEnabled;
      body.customLanAccess = custom.checked;
      body.selectedLanKeys = [...selected];
    }
    saving = true;
    request++;
    controls();
    save.textContent = '保存中...';
    try {
      const { network, message, portChanged } = await api('/api/network-config', { method: 'PUT', body });
      sync(network);
      result.className = 'callout success';
      result.textContent = message;
      if (portChanged) {
        const target = new URL(location.href);
        target.port = String(network.activePort);
        const host = target.hostname.replace(/^\[|\]$/g, '');
        if (host === 'localhost' || network.activeLoopbacks.includes(host) || network.activeLanIps.includes(host)) {
          location.replace(target.href);
        } else {
          result.textContent += ' 当前地址已停用，请使用下方正在监听的地址。';
        }
      }
    } catch (err) {
      result.className = 'callout error';
      result.textContent = err.message;
    } finally {
      saving = false;
      save.textContent = '保存监听设置';
      controls();
    }
  });
  return {
    sync,
    get dirty() { return dirty; },
    get saving() { return saving; },
  };
}
