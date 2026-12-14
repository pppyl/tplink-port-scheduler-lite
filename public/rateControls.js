import { escHtml } from './display.js';
import { normalizeRateConfig, RATE_PRESETS } from './rateLimits.js';
import { checkPortCapacity, groupPortRates, normalizeRateRequest, ratesForPort } from './policyRates.js';

// ---------- Segmented Rate Controls ----------
export function setRateControl(prefix, cfg) {
  const mode = cfg?.mode || 'keep';
  const seg = document.querySelector(`.segmented[data-rate-target="${prefix}"]`);
  seg.querySelectorAll('.seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === mode);
    b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  });
  const wrap = document.getElementById(`${prefix}-wrap`);
  const input = document.getElementById(`${prefix}-val`);
  const presets = document.querySelector(`.quick-chips-row[data-preset-for="${prefix}"]`);

  const showInput = mode === 'limit';
  input.disabled = !showInput;
  input.required = showInput;
  wrap.classList.toggle('hidden', !showInput);
  if (presets) presets.classList.toggle('hidden', !showInput);
  if (showInput && cfg?.mbps !== undefined && cfg?.mbps !== null) {
    input.value = cfg.mbps;
  }
}

function rateDraft(prefix) {
  const seg = document.querySelector(`.segmented[data-rate-target="${prefix}"]`);
  const active = seg.querySelector('.seg-btn.active');
  const mode = active ? active.dataset.mode : 'keep';
  return { mode, mbps: mode === 'limit' ? document.getElementById(`${prefix}-val`).value : '' };
}

export function getRateControl(prefix) {
  return normalizeRateConfig(rateDraft(prefix));
}

export function bindSegmentedControls() {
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
    for (const mbps of RATE_PRESETS) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      chip.dataset.mbps = String(mbps);
      chip.textContent = String(mbps);
      chip.title = `${mbps} Mbps`;
      chip.addEventListener('click', () => setRateControl(target, { mode: 'limit', mbps }));
      row.append(chip);
    }
  });
}

const rateModes = { limit: '指定限速', unlimited: '不限速', keep: '保持不变' };

function rateCell(id, direction, cfg) {
  const label = `端口 ${escHtml(id)} ${direction === 'ingress' ? '入口' : '出口'}`;
  const options = Object.entries(rateModes).map(([mode, text]) =>
    `<option value="${mode}" ${mode === cfg.mode ? 'selected' : ''}>${text}</option>`
  ).join('');
  return `<td>
    <div class="port-rate-field" data-dir="${direction}">
      <select class="input" aria-label="${label}限速方式">${options}</select>
      <input type="number" class="input" min="0" max="10000" step="any" inputmode="decimal"
        aria-label="${label}限速 Mbps" placeholder="Mbps" value="${escHtml(cfg.mbps)}"
        required ${cfg.mode === 'limit' ? '' : 'disabled'} />
    </div>
  </td>`;
}

function uniformDraft() {
  return { ingress: rateDraft('pm-ingress'), egress: rateDraft('pm-egress') };
}

// Keep raw strings while editing. A temporarily empty field must survive
// reselecting ports, and only the currently selected rows may be submitted.
export function createPolicyRateEditor() {
  const uniform = document.getElementById('pm-uniform');
  const individual = document.getElementById('pm-individual');
  const rows = document.getElementById('pm-rate-rows');
  const fill = document.getElementById('pm-fill-rates');
  const buttons = document.querySelectorAll('[data-rate-mode]');
  const drafts = new Map();
  let ports = [];
  let portInfo = new Map();

  function draft(id) {
    return drafts.get(id) ?? uniformDraft();
  }

  function render() {
    fill.classList.toggle('hidden', individual.disabled || ports.length < 2);
    if (individual.disabled) return;
    if (ports.length > 1) fill.textContent = `将端口 ${ports[0]} 的设置应用到全部`;
    rows.innerHTML = ports.map((id) => {
      const pair = draft(id);
      const comment = escHtml(portInfo.get(id)?.comment);
      return `<tr data-port="${escHtml(id)}">
        <th scope="row"><span class="pill pill-port">端口 ${escHtml(id)}</span>
          ${comment ? `<span class="port-rate-note" title="${comment}">${comment}</span>` : ''}
        </th>
        ${rateCell(id, 'ingress', pair.ingress)}
        ${rateCell(id, 'egress', pair.egress)}
      </tr>`;
    }).join('') || '<tr><td colspan="3" class="empty-cell">请在上方选择要限速的端口</td></tr>';
  }

  function setMode(perPort) {
    uniform.disabled = perPort;
    individual.disabled = !perPort;
    uniform.classList.toggle('hidden', perPort);
    individual.classList.toggle('hidden', !perPort);
    for (const btn of buttons) {
      btn.setAttribute('aria-pressed', String((btn.dataset.rateMode === 'individual') === perPort));
    }
    render();
  }

  buttons.forEach((btn) => btn.addEventListener('click', () => setMode(btn.dataset.rateMode === 'individual')));
  rows.addEventListener('input', (event) => {
    const field = event.target.closest('.port-rate-field');
    if (!field) return;
    const id = field.closest('tr').dataset.port;
    const mode = field.querySelector('select').value;
    const input = field.querySelector('input');
    input.disabled = mode !== 'limit';
    drafts.set(id, { ...draft(id), [field.dataset.dir]: { mode, mbps: input.value } });
  });
  fill.addEventListener('click', () => {
    const pair = draft(ports[0]);
    if (!confirm(`用端口 ${ports[0]} 的入口和出口设置覆盖其他 ${ports.length - 1} 个已选端口？`)) return;
    for (const id of ports) drafts.set(id, pair);
    render();
  });

  return {
    reset(policy) {
      ports = [];
      drafts.clear();
      const groups = policy ? groupPortRates(policy) : [];
      const common = groups.sort((a, b) => b.ports.length - a.ports.length)[0];
      for (const direction of ['ingress', 'egress']) document.getElementById(`pm-${direction}-val`).value = '';
      setRateControl('pm-ingress', common?.ingress ?? { mode: 'limit', mbps: 600 });
      setRateControl('pm-egress', common?.egress ?? { mode: 'keep' });
      for (const [id, pair] of Object.entries(policy?.portRates ?? {})) {
        drafts.set(id, {
          ingress: { ...pair.ingress, mbps: pair.ingress.mode === 'limit' ? pair.ingress.mbps : '' },
          egress: { ...pair.egress, mbps: pair.egress.mode === 'limit' ? pair.egress.mbps : '' },
        });
      }
      setMode(Boolean(policy?.portRates));
      individual.querySelector('.port-rates-scroll').scrollTop = 0;
    },
    setPorts(ids, info) {
      ports = ids;
      portInfo = info;
      render();
    },
    read(livePorts) {
      const input = individual.disabled ? uniformDraft() :
        { portRates: Object.fromEntries(ports.map((id) => [id, draft(id)])) };
      try {
        const rates = normalizeRateRequest({ ports, ...input });
        for (const id of ports) checkPortCapacity(id, ratesForPort(rates, id), livePorts.get(id)?.maxMbps);
        // An explicit null is required to replace a saved map with a shared rate.
        return { portRates: null, ...rates };
      } catch (err) {
        if (err.direction) {
          const field = individual.disabled ? uniform.querySelector(`[data-rate-target="pm-${err.direction}"]`).parentElement :
            rows.querySelector(`[data-port="${err.portId}"] [data-dir="${err.direction}"]`);
          const target = field.querySelector('input:enabled') ?? field.querySelector('select, .active');
          target.focus();
          target.scrollIntoView({ block: 'center' });
        }
        throw err;
      }
    },
  };
}
