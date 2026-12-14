import { kbPerSecondToMbps, mbpsToKbPerSecond } from './rateLimits.js';
import { escHtml } from './display.js';

function convertSpeedUnit(kbpsBytes, unit) {
  const val = Number(kbpsBytes || 0);
  if (unit === 'Mbps') return Number(kbPerSecondToMbps(val).toFixed(2));
  return Number(val.toFixed(1));
}

export function formatChartVal(kbpsBytes, unit) {
  const v = convertSpeedUnit(kbpsBytes, unit);
  const label = unit === 'Mbps' ? 'Mbps' : 'KB/s';
  return `${v.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${label}`;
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

export function renderSpeedChart(containerEl, historyData, unit, limitInfo = null, compact = false) {
  if (!containerEl) return;
  if (!historyData || !Array.isArray(historyData.points) || historyData.points.length === 0) {
    if (!compact) document.getElementById('chart-legend-limit')?.classList.add('hidden');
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
    limitLineVal = unit === 'Mbps' ? limitInfo.ingressMbps : mbpsToKbPerSecond(limitInfo.ingressMbps);
    limitLineLabel = `入口限速 ${limitInfo.ingressMbps} Mbps`;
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
  const mag = Math.pow(10, Math.floor(Math.log10(rawMax / 5)));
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
  const unitTitle = unit === 'Mbps' ? '平均速率 (Mbps)' : '平均速率 (KB/s)';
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
