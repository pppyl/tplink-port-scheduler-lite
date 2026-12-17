import { escHtml } from './display.js';
import { normalizeTimes, policyTimes, previewDay, sameDevice, scheduleConflict, withSeconds } from './schedule.js';
import { formatRateSummary, ratesForPort } from './policyRates.js';
import { formatPortArrToStr } from './ports.js';

const presets = ['00:00', '07:00', '08:00', '12:00', '13:00', '17:30', '18:00', '19:00', '22:00', '23:00'];
const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const byId = (id) => document.getElementById(id);

export function createTimeEditor(root, { quickRow, onChange, label = '' } = {}) {
  let times = [];
  let editing = null;
  root.innerHTML = `
    <div class="time-chips"></div>
    <div class="time-entry hidden">
      <input type="time" step="1" class="input" aria-label="${escHtml(label)}触发时间（时分秒）" disabled />
      <button type="button" class="btn btn-sm btn-primary" data-confirm-time>添加</button>
      <button type="button" class="btn btn-sm btn-ghost" data-cancel-time>取消</button>
    </div>
    <div class="time-error error-text" role="alert"></div>`;
  const chips = root.querySelector('.time-chips');
  const entry = root.querySelector('.time-entry');
  const input = entry.querySelector('input');
  const confirm = entry.querySelector('[data-confirm-time]');
  const error = root.querySelector('.time-error');
  const shortcuts = quickRow ?? document.createElement('div');
  if (quickRow) input.id = 'pm-time';
  else {
    shortcuts.className = 'quick-chips-row';
    entry.append(shortcuts);
  }
  shortcuts.innerHTML = (quickRow ? '<span class="chip-label">快捷添加</span>' : '') + presets.map((t) =>
    `<button type="button" class="chip" data-time="${t}">${t}</button>`).join('');
  shortcuts.onclick = (event) => {
    const value = event.target.dataset.time;
    if (value) commit(value, quickRow ? null : editing);
  };

  function draw() {
    error.textContent = '';
    chips.innerHTML = times.map((t) => `<span class="time-chip">
      <button type="button" data-edit="${t}" aria-label="修改${escHtml(label)} ${t}">${t}</button>
      <button type="button" data-remove="${t}" aria-label="移除${escHtml(label)} ${t}">×</button>
    </span>`).join('') + '<button type="button" class="time-add">＋ 添加时间</button>';
    shortcuts.querySelectorAll('[data-time]').forEach((button) => {
      button.disabled = times.includes(withSeconds(button.dataset.time));
    });
  }

  function closeEntry() {
    editing = null;
    input.disabled = true;
    input.value = '';
    entry.classList.add('hidden');
    error.textContent = '';
  }

  function showEntry(value = '') {
    editing = value;
    entry.classList.remove('hidden');
    input.disabled = false;
    input.value = value;
    confirm.textContent = value ? '确定' : '添加';
    error.textContent = '';
    input.focus();
  }

  function commit(time, replacing) {
    if (!time) {
      error.textContent = '请输入有效时间';
      input.focus();
      return false;
    }
    time = withSeconds(time);
    if (times.includes(time) && time !== replacing) {
      error.textContent = `${time} 已添加`;
      input.focus();
      return false;
    }
    times = normalizeTimes([...times.filter((t) => t !== replacing), time]);
    closeEntry();
    draw();
    onChange?.();
    return true;
  }

  chips.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    const { edit, remove } = button.dataset;
    if (!remove) return showEntry(edit);
    if (times.length <= 1) {
      error.textContent = '请至少保留一个时间，点击时间即可修改';
      return;
    }
    times = times.filter((time) => time !== remove);
    closeEntry();
    draw();
    onChange?.();
  });
  confirm.onclick = () => commit(input.value, editing);
  entry.querySelector('[data-cancel-time]').onclick = closeEntry;
  input.onkeydown = (event) => {
    if (event.key !== 'Enter' && event.key !== 'Escape') return;
    event.preventDefault();
    if (event.key === 'Enter') commit(input.value, editing);
    else closeEntry();
  };
  return {
    reset(values) {
      times = values.length ? normalizeTimes(values) : [];
      closeEntry();
      draw();
    },
    get times() { return [...times]; },
    read() {
      if (editing !== null && !commit(input.value, editing)) return null;
      if (!times.length) {
        showEntry();
        error.textContent = '请至少添加一个触发时间';
        return null;
      }
      return [...times];
    },
  };
}

function clock(seconds) {
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((v) => String(v).padStart(2, '0')).join(':');
}

export function renderTimeline(policies, day, port, direction) {
  const { segments, ranges, repeats } = previewDay(policies, day, port, direction);
  if (!segments.length) return '<div class="muted">没有策略修改此方向，保持设备原值。</div>';
  const bar = segments.map(({ start, end, rate }) =>
    `<span class="slot-${escHtml(rate.mode)}" style="flex:${end - start}"></span>`).join('');
  const labels = ranges.map(({ start, end, rate, overnight }) =>
    `<span class="schedule-period"><i class="slot-${escHtml(rate.mode)}"></i>${clock(start)} – ${overnight ? '次日 ' : ''}${clock(end)} <b>${escHtml(formatRateSummary(rate))}</b></span>`).join('');
  const repeated = repeats.map(({ time, rate }) => `${time} 再次下发「${formatRateSummary(rate)}」`);
  return `<div class="schedule-track" aria-hidden="true">${bar}</div>
    <div class="schedule-ticks muted"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>24:00</span></div>
    <div class="schedule-periods">${labels}</div>
    ${repeated.length ? `<div class="muted schedule-repeats">${escHtml(repeated.join('，'))}</div>` : ''}`;
}

export function createScheduleDialog({ api, toast, reload, formatDays }) {
  const modal = byId('schedule-modal');
  const form = byId('schedule-form');
  const rows = byId('schedule-rows');
  const port = byId('schedule-port');
  const day = byId('schedule-day');
  const direction = byId('schedule-direction');
  const error = byId('schedule-error');
  const save = byId('schedule-save');
  let entries = [];
  const close = () => modal.classList.add('hidden');
  modal.querySelectorAll('[data-close-schedule]').forEach((btn) => { btn.onclick = close; });
  function setError(message) {
    error.textContent = message;
    error.classList.toggle('hidden', !message);
  }

  function preview() {
    const policies = entries.map(({ policy, editor }) => ({ ...policy, triggerTimes: editor.times }));
    const changed = policies.filter((p, i) => p.triggerTimes.join() !== policyTimes(entries[i].policy).join());
    const conflict = changed.map((p) => scheduleConflict(p, policies)).find(Boolean);
    setError(conflict || '');
    byId('schedule-summary').textContent = changed.length ? `将更新 ${changed.length} 条策略` : '仅修改时间，其他设置不变';
    byId('schedule-chart').innerHTML = conflict ? '' : renderTimeline(policies, Number(day.value), port.value, direction.value);
    for (const { policy, rate } of entries) {
      const pair = ratesForPort(policy, port.value);
      const cfg = policy.ports.includes(port.value) && pair?.[direction.value];
      rate.textContent = cfg ? formatRateSummary(cfg) : '未选此端口';
      rate.className = 'pill pill-' + (cfg?.mode || 'keep');
    }
    return changed;
  }
  for (const select of [port, day, direction]) select.onchange = preview;

  form.onsubmit = async (event) => {
    event.preventDefault();
    if (save.disabled || entries.some(({ editor }) => !editor.read())) return;
    const changed = preview();
    if (error.textContent) return;
    if (!changed.length) return close();
    const edits = changed.map(({ id, revision, triggerTimes }) => ({ id, revision: revision ?? 0, triggerTimes }));
    save.disabled = true;
    try {
      await api('/api/policy-times', { method: 'PUT', body: { edits } });
      close();
      toast('触发时间已更新', 'success');
      await reload();
    } catch (err) {
      setError(err.message);
    } finally {
      save.disabled = false;
    }
  };

  return function open(target, all, today) {
    const list = all.filter((p) => sameDevice(p, target));
    byId('schedule-device').textContent = target.deviceName;
    const ids = [...new Set(list.flatMap((p) => p.ports))].sort((a, b) => Number(a) - Number(b));
    port.innerHTML = ids.map((id) => `<option value="${escHtml(id)}">端口 ${escHtml(id)}</option>`).join('');
    port.value = target.ports[0];
    day.innerHTML = [1, 2, 3, 4, 5, 6, 0].map((n) => `<option value="${n}">${weekdays[n]}</option>`).join('');
    day.value = target.daysOfWeek.includes(today) ? today : target.daysOfWeek[0];
    direction.value = ratesForPort(target, port.value)?.ingress?.mode === 'keep' ? 'egress' : 'ingress';
    rows.innerHTML = '<div class="schedule-row schedule-heading"><span>策略 / 端口</span><span>预览端口速率</span><span>触发时间（时:分:秒，可多选）</span></div>';
    entries = list.map((policy) => {
      const row = document.createElement('div');
      row.className = 'schedule-row';
      row.innerHTML = `<div><strong>${escHtml(policy.name)}</strong>${policy.enabled ? '' : '（已暂停）'}
        <div class="muted">${escHtml(formatDays(policy.daysOfWeek))} · 端口 ${formatPortArrToStr(policy.ports, '、')}</div></div>
        <span class="pill"></span><div class="schedule-editor"></div>`;
      rows.append(row);
      const editor = createTimeEditor(row.querySelector('.schedule-editor'), { label: policy.name, onChange: preview });
      editor.reset(policyTimes(policy));
      return { policy, editor, rate: row.querySelector('.pill') };
    });
    preview();
    modal.classList.remove('hidden');
    modal.querySelector('.modal-body').scrollTop = 0;
  };
}
