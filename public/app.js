import { initDiagnostics, isLatencyRunning, runBassQuickTest, runClarityQuickTest, runStereoAutoTest, stopAllAudio, triggerLatencyTap } from './diagnostics.js';

const RING_CIRCUMFERENCE = 2 * Math.PI * 90; // ~565.49
const ALL_TEST_IDS = [
  'stereo-lr',
  'frequency-sweep',
  'pink-noise',
  'latency-sync',
  'bass-rattle',
  'phase-check',
  'driver-balance',
  'mic-check',
];

let latestSnapshot = null;
let overviewRange = '24h';
let batteryRange = '24h';
let toastTimer = null;
let cmdSelectedIndex = 0;

function showToast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function formatRelative(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const diffSec = Math.round((Date.now() - d.getTime()) / 1000);
  if (diffSec < 10) return 'Just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 48) return `${diffHr}h ago`;
  return formatTime(iso);
}

function formatDurationHours(hours) {
  if (hours == null || !Number.isFinite(hours)) return '—';
  const h = Math.floor(hours);
  const m = Math.round((hours - h) * 60);
  if (h === 0) return `${m}m`;
  return `${h}h ${m}m`;
}

function formatStopwatch(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// Draw 48 watch-grade chronograph tick marks around the battery ring
function buildDialTicks() {
  const g = document.getElementById('dialTicks');
  if (!g) return;
  const cx = 120;
  const cy = 120;
  const parts = [];
  for (let i = 0; i < 48; i++) {
    const major = i % 4 === 0;
    const angle = (i / 48) * Math.PI * 2;
    const rOuter = 111;
    const rInner = major ? 102 : 106;
    const x1 = cx + Math.cos(angle) * rInner;
    const y1 = cy + Math.sin(angle) * rInner;
    const x2 = cx + Math.cos(angle) * rOuter;
    const y2 = cy + Math.sin(angle) * rOuter;
    parts.push(`<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" class="${major ? 'major' : ''}" />`);
  }
  g.innerHTML = parts.join('');
}

function updateTabSlider() {
  const slider = document.getElementById('tabSlider');
  const active = document.querySelector('#tabBar .tab.active');
  if (!slider || !active) return;
  slider.style.width = `${active.offsetWidth}px`;
  slider.style.transform = `translateX(${active.offsetLeft - 4}px)`;
}

function switchTab(tabId) {
  document.querySelectorAll('.tab').forEach((t) => {
    const active = t.dataset.tab === tabId;
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabId}`);
  });
  updateTabSlider();
  if (tabId !== 'diagnostics') stopAllAudio();
  if (latestSnapshot) renderCharts(latestSnapshot);
}

function filterByRange(readings, range) {
  const valid = readings.filter((r) => typeof r.batteryPercent === 'number');
  if (range === 'all') return valid;
  const ms = range === '24h' ? 86400000 : range === '7d' ? 7 * 86400000 : 30 * 86400000;
  const cutoff = Date.now() - ms;
  return valid.filter((r) => new Date(r.timestamp).getTime() >= cutoff);
}

function drawBatteryChart(containerId, readings, range) {
  const wrap = document.getElementById(containerId);
  if (!wrap) return;
  const data = filterByRange(readings, range);

  if (data.length === 0) {
    wrap.innerHTML = '<div class="empty-state" style="height:100%;display:grid;place-items:center;">No battery readings recorded in this range yet.</div>';
    return;
  }

  const width = Math.max(360, wrap.clientWidth || 720);
  const height = wrap.clientHeight || 210;
  const padL = 42;
  const padR = 18;
  const padT = 18;
  const padB = 30;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const times = data.map((r) => new Date(r.timestamp).getTime());
  const minT = Math.min(...times);
  const maxT = Math.max(...times);
  const spanT = Math.max(1000, maxT - minT);

  const xOf = (t) => padL + ((t - minT) / spanT) * plotW;
  const yOf = (pct) => padT + ((100 - Math.max(0, Math.min(100, pct))) / 100) * plotH;

  const pts = data.map((r) => ({
    x: data.length === 1 || maxT === minT ? padL + plotW / 2 : xOf(new Date(r.timestamp).getTime()),
    y: yOf(r.batteryPercent),
    raw: r,
  }));

  const gradId = `monoGrad-${containerId}`;
  const linePath = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const areaPath =
    pts.length > 1
      ? `${linePath} L${pts[pts.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)} L${pts[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`
      : '';

  const gridLines = [0, 25, 50, 75, 100]
    .map((pct) => {
      const y = yOf(pct).toFixed(1);
      return `
        <line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="rgba(120,120,128,0.16)" stroke-dasharray="${pct === 0 ? 'none' : '3 4'}" />
        <text x="${padL - 8}" y="${Number(y) + 4}" text-anchor="end" font-size="11" fill="#71717A">${pct}%</text>
      `;
    })
    .join('');

  const xLabels = (() => {
    const startLbl = formatTime(new Date(minT).toISOString());
    const endLbl = formatTime(new Date(maxT).toISOString());
    if (data.length === 1 || maxT === minT) {
      return `<text x="${padL + plotW / 2}" y="${height - 8}" text-anchor="middle" font-size="11" fill="#71717A">${escapeHtml(startLbl)}</text>`;
    }
    return `
      <text x="${padL}" y="${height - 8}" text-anchor="start" font-size="11" fill="#71717A">${escapeHtml(startLbl)}</text>
      <text x="${width - padR}" y="${height - 8}" text-anchor="end" font-size="11" fill="#71717A">${escapeHtml(endLbl)}</text>
    `;
  })();

  const slicePts = pts.slice(-120);
  const dots = slicePts
    .map(
      (p, idx) =>
        `<circle class="chart-dot" data-idx="${idx}" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${pts.length <= 24 ? 3.5 : 2.5}" fill="var(--chart-line)" stroke="var(--surface)" stroke-width="1.5" style="cursor:pointer;" />`
    )
    .join('');

  wrap.innerHTML = `
    <svg class="chart-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">
      <defs>
        <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#16A34A" stop-opacity="0.16" />
          <stop offset="100%" stop-color="#16A34A" stop-opacity="0.01" />
        </linearGradient>
      </defs>
      ${gridLines}
      ${areaPath ? `<path d="${areaPath}" fill="url(#${gradId})" />` : ''}
      ${pts.length > 1 ? `<path d="${linePath}" fill="none" stroke="var(--chart-line)" stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round" />` : ''}
      ${dots}
      ${xLabels}
    </svg>
    <div class="chart-tooltip"></div>
  `;

  const tooltip = wrap.querySelector('.chart-tooltip');
  wrap.querySelectorAll('.chart-dot').forEach((dot) => {
    dot.addEventListener('mouseenter', () => {
      const p = slicePts[Number(dot.dataset.idx)];
      if (!p || !tooltip) return;
      tooltip.textContent = `${p.raw.batteryPercent}% · ${formatTime(p.raw.timestamp)}${p.raw.connected ? '' : ' (Off)'}`;
      tooltip.style.left = `${(p.x / width) * 100}%`;
      tooltip.style.top = `${(p.y / height) * 100}%`;
      tooltip.classList.add('show');
    });
    dot.addEventListener('mouseleave', () => tooltip?.classList.remove('show'));
  });
}

function drawDailyBarsChart(dailyStats) {
  const wrap = document.getElementById('dailyBarsWrap');
  if (!wrap) return;
  const days = Array.isArray(dailyStats) ? dailyStats : [];
  if (!days.length) {
    wrap.innerHTML = '<div class="empty-state" style="height:100%;display:grid;place-items:center;">No daily data yet.</div>';
    return;
  }

  const width = Math.max(320, wrap.clientWidth || 460);
  const height = wrap.clientHeight || 250;
  const padL = 36;
  const padR = 14;
  const padT = 22;
  const padB = 34;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const maxDrop = Math.max(20, ...days.map((d) => d.drop || 0));

  const slotW = plotW / days.length;
  const barW = Math.min(34, slotW * 0.54);

  const grid = [0, 50, 100].map((frac) => {
    const val = Math.round((maxDrop * frac) / 100);
    const y = padT + plotH * (1 - frac / 100);
    return `
      <line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="rgba(120,120,128,0.16)" stroke-dasharray="${frac === 0 ? 'none' : '3 4'}" />
      <text x="${padL - 7}" y="${y + 4}" text-anchor="end" font-size="11" fill="#71717A">${val}%</text>
    `;
  }).join('');

  const bars = days.map((d, i) => {
    const drop = d.drop || 0;
    const h = drop > 0 ? Math.max(6, (drop / maxDrop) * plotH) : 4;
    const x = padL + i * slotW + (slotW - barW) / 2;
    const y = padT + plotH - h;
    const fill = drop > 0 ? 'var(--ok)' : 'var(--border)';
    return `
      <g>
        <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="4" fill="${fill}" />
        ${drop > 0 ? `<text x="${(x + barW / 2).toFixed(1)}" y="${(y - 6).toFixed(1)}" text-anchor="middle" font-size="10.5" font-weight="600" fill="var(--ink)">${drop}%</text>` : ''}
        <text x="${(x + barW / 2).toFixed(1)}" y="${height - 10}" text-anchor="middle" font-size="11" fill="#71717A">${escapeHtml(d.label)}</text>
      </g>
    `;
  }).join('');

  const total7 = days.reduce((s, d) => s + (d.drop || 0), 0);
  const avgEl = document.getElementById('dailyAvgLabel');
  if (avgEl) avgEl.textContent = `${total7}% total (7d)`;

  wrap.innerHTML = `
    <svg class="chart-svg" viewBox="0 0 ${width} ${height}">
      ${grid}
      ${bars}
    </svg>
  `;
}

function renderCharts(snap) {
  drawBatteryChart('overviewChartWrap', snap.readings || [], overviewRange);
  drawBatteryChart('batteryChartWrap', snap.readings || [], batteryRange);
  drawDailyBarsChart(snap.batteryHealth?.dailyStats || []);
}

function updatePlanner() {
  const slider = document.getElementById('chargeTargetSlider');
  const target = Number(slider?.value || 85);
  const curr = typeof latestSnapshot?.telemetry?.batteryPercent === 'number'
    ? latestSnapshot.telemetry.batteryPercent
    : 100;

  const badge = document.getElementById('targetChargeBadge');
  const currEl = document.getElementById('plannerCurrLabel');
  const targetEl = document.getElementById('plannerTargetLabel');
  const resEl = document.getElementById('plannerResult');
  if (badge) badge.textContent = `Target: ${target}%`;
  if (currEl) currEl.textContent = `${curr}%`;
  if (targetEl) targetEl.textContent = `${target}%`;
  if (!resEl) return;

  if (curr >= target) {
    resEl.textContent = `Already at ${curr}% — ready to unplug and listen (no top-up needed for ${target}% target).`;
  } else {
    const delta = target - curr;
    const estMin = Math.max(2, Math.round(delta / 1.5));
    resEl.textContent = `Needs +${delta}% charge (~${estMin} min estimated in charging case at ~1.5%/min).`;
  }
}

function renderProfiles(telemetry) {
  const grid = document.getElementById('profileGrid');
  if (!grid) return;
  const p = telemetry?.profiles;
  if (!p) {
    grid.innerHTML = '<p class="empty-state">Waiting for Bluetooth profile scan…</p>';
    return;
  }

  const chipState = (node) => {
    if (!node || !node.present) return { cls: 'off', lbl: 'Off' };
    if (node.connected) return { cls: 'active', lbl: 'Active' };
    if (!node.status || node.status === 'OK') return { cls: 'standby', lbl: 'Standby' };
    return { cls: 'off', lbl: 'Off' };
  };

  const items = [
    { name: 'Base Bluetooth Link', meta: telemetry?.macAddress || 'RFCOMM / ACL', s: chipState(p.bluetoothBase) },
    { name: 'A2DP Stereo Audio', meta: p.a2dpStereo?.name || 'High-quality playback', s: chipState(p.a2dpStereo) },
    { name: 'Hands-Free AG (Battery)', meta: p.handsFreeAg?.present ? 'Telemetry exposed' : 'Unavailable', s: chipState(p.handsFreeAg) },
    { name: 'HFP Headset Output', meta: p.hfpOutput?.name || 'Call audio', s: chipState(p.hfpOutput) },
    { name: 'HFP Microphone Input', meta: p.hfpMic?.name || 'Voice input', s: chipState(p.hfpMic) },
    { name: 'AVRCP Media Controls', meta: `${p.avrcp?.count || 0} transport(s)`, s: chipState(p.avrcp) },
  ];

  grid.innerHTML = items
    .map(
      (item) => `
      <div class="profile-item">
        <div>
          <div class="profile-name">${escapeHtml(item.name)}</div>
          <div class="profile-meta">${escapeHtml(item.meta)}</div>
        </div>
        <span class="status-chip ${item.s.cls}">${item.s.lbl}</span>
      </div>`
    )
    .join('');
}

function buildTextReport() {
  if (!latestSnapshot) return 'HopPods Care report unavailable yet.';
  const t = latestSnapshot.telemetry || {};
  const bh = latestSnapshot.batteryHealth || {};
  const eh = latestSnapshot.earbudHealth || {};
  const lines = [
    `${t.deviceName || 'Bluetooth Audio Device'} — Health Report (HopPods Care)`,
    `Generated: ${new Date().toLocaleString()}`,
    `MAC Address: ${t.macAddress || latestSnapshot.device?.macAddress || 'N/A'}`,
    `Status: ${t.connected ? 'Connected' : 'Disconnected'}`,
    `Battery Level: ${typeof t.batteryPercent === 'number' ? `${t.batteryPercent}%` : 'Unavailable'}`,
    `Est. Battery Health: ${bh.estimatedHealthPercent !== null ? `${bh.estimatedHealthPercent}% (${bh.confidence})` : `Calibrating (${bh.totalDropObserved || 0}% / 20% drop logged)`}`,
    `Projected Full Runtime: ${bh.estimatedRuntimeHours ? formatDurationHours(bh.estimatedRuntimeHours) : 'Calibrating'}`,
    `Observed Cycles: ${Number(bh.observedCycles || 0).toFixed(2)}`,
    `Diagnostic Score: ${eh.score !== null ? `${eh.score}/100 (${eh.completedCount}/${eh.totalTests} tests)` : 'Not tested yet'}`,
    `Readings Logged: ${latestSnapshot.totalReadings || 0}`,
  ];
  return lines.join('\n');
}

async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(okMsg);
  } catch {
    showToast('Clipboard permission blocked by browser.');
  }
}

async function triggerQuickAction(action) {
  try {
    const res = await apiPost('/api/action', { action });
    showToast(res.message || 'Done.');
  } catch (err) {
    showToast(`Action failed: ${err.message}`);
  }
}

function renderSnapshot(snap) {
  latestSnapshot = snap;
  const t = snap.telemetry || {};
  const bh = snap.batteryHealth || {};
  const eh = snap.earbudHealth || {};
  const settings = snap.settings || {};

  const devName = t.deviceName || snap.device?.name || 'Bluetooth Audio Device';
  const printMeta = document.getElementById('printMetaLine');
  if (printMeta) {
    printMeta.textContent = `Device: ${devName} · MAC: ${t.macAddress || '—'} · Generated ${new Date().toLocaleString()}`;
  }
  const brandDev = document.getElementById('brandDeviceLabel');
  if (brandDev) brandDev.textContent = t.deviceName && t.deviceName !== 'No Bluetooth Audio Device' ? t.deviceName : 'All Bluetooth Audio';

  // Connection pill
  const connPill = document.getElementById('connectionPill');
  const connLabel = document.getElementById('connectionLabel');
  if (connPill && connLabel) {
    if (t.connected) {
      connPill.dataset.state = 'connected';
      connLabel.textContent = 'Connected';
    } else if (t.paired) {
      connPill.dataset.state = 'disconnected';
      connLabel.textContent = 'Disconnected';
    } else {
      connPill.dataset.state = 'disconnected';
      connLabel.textContent = 'No Device Found';
    }
  }

  // Dynamic Device Switcher (shows when multiple Bluetooth audio devices exist)
  const picker = document.getElementById('devicePicker');
  if (picker) {
    const devs = Array.isArray(t.availableDevices) ? t.availableDevices : [];
    if (devs.length > 1) {
      const sig = devs.map((d) => `${d.macAddress || d.name}:${d.connected ? 1 : 0}:${d.batteryPercent ?? ''}`).join('|');
      if (picker.dataset.sig !== sig) {
        picker.dataset.sig = sig;
        picker.innerHTML = devs
          .map(
            (d) =>
              `<option value="${escapeHtml(d.macAddress || '')}" data-name="${escapeHtml(d.name)}">${escapeHtml(d.name)}${typeof d.batteryPercent === 'number' ? ` (${d.batteryPercent}%)` : ''}${d.connected ? ' ●' : ''}</option>`
          )
          .join('');
      }
      picker.value = t.macAddress || '';
      picker.classList.remove('hidden');
    } else {
      picker.classList.add('hidden');
    }
  }

  // Battery Dial
  const batt = typeof t.batteryPercent === 'number' ? t.batteryPercent : null;
  const ring = document.getElementById('batteryRingArc');
  const valEl = document.getElementById('batteryValue');
  const subEl = document.getElementById('batteryStatusText');

  if (valEl) valEl.textContent = batt !== null ? String(batt) : '—';
  if (ring) {
    const pct = batt !== null ? Math.max(0, Math.min(100, batt)) : 0;
    ring.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - pct / 100));
    if (batt === null) ring.setAttribute('stroke', '#C9BFC2');
    else if (batt <= 15) ring.setAttribute('stroke', 'url(#critRingGrad)');
    else if (batt <= 30) ring.setAttribute('stroke', 'url(#amberRingGrad)');
    else ring.setAttribute('stroke', 'url(#accentRingGrad)');
  }
  if (subEl) {
    if (batt === null) subEl.textContent = 'Battery unavailable';
    else if (!t.connected) subEl.textContent = 'Last known level';
    else if (batt === 100) subEl.textContent = 'Fully charged';
    else if (batt <= settings.criticalBatteryThreshold) subEl.textContent = 'Critical — charge now';
    else if (batt <= settings.lowBatteryThreshold) subEl.textContent = 'Low battery';
    else subEl.textContent = 'Healthy charge level';
  }

  const devEl = document.getElementById('deviceName');
  if (devEl) devEl.textContent = devName;
  document.getElementById('deviceMac').textContent = t.macAddress || snap.device?.macAddress || '—';
  document.getElementById('batteryUpdatedAt').textContent = formatTime(t.batteryUpdatedAt);
  document.getElementById('lastPolledAt').textContent = formatRelative(t.polledAt);
  document.getElementById('codBadge').textContent = t.classOfDevice ? `${t.classOfDevice.label} · ${t.classOfDevice.hex}` : '—';
  document.getElementById('liveTicker')?.classList.toggle('paused', !t.connected);

  const estLeft = batt !== null && bh.avgDrainRatePerHour ? formatDurationHours(batt / bh.avgDrainRatePerHour) : 'Calibrating';
  document.getElementById('estTimeLeft').textContent = estLeft;

  // Overview KPIs + progress bars
  const battTag = document.getElementById('battHealthTag');
  const kpiBh = document.getElementById('kpiBattHealth');
  const kpiBhUnit = document.getElementById('kpiBattHealthUnit');
  const kpiBhDesc = document.getElementById('kpiBattHealthDesc');
  const calBar = document.getElementById('kpiCalibrationBar');

  if (bh.estimatedHealthPercent !== null) {
    kpiBh.textContent = String(bh.estimatedHealthPercent);
    kpiBhUnit.textContent = '% est.';
    battTag.textContent = bh.status === 'good' ? 'Good' : bh.status === 'fair' ? 'Fair' : 'Degraded';
    battTag.className = `status-tag ${bh.status === 'good' ? 'ok' : bh.status === 'fair' ? 'warn' : 'bad'}`;
    kpiBhDesc.textContent = `${bh.confidence} confidence · Est. ${formatDurationHours(bh.estimatedRuntimeHours)} full runtime`;
    if (calBar) calBar.style.width = '100%';
  } else {
    kpiBh.textContent = '—';
    kpiBhUnit.textContent = '';
    battTag.textContent = 'Calibrating';
    battTag.className = 'status-tag';
    kpiBhDesc.textContent = `${bh.totalDropObserved || 0}% / 20% discharge logged so far.`;
    if (calBar) calBar.style.width = `${Math.min(100, bh.calibrationPercent || 0)}%`;
  }

  const doneCount = eh.completedCount || 0;
  const totalCount = eh.totalTests || ALL_TEST_IDS.length;
  const diagPct = Math.round((doneCount / totalCount) * 100);

  const tabDiagBadge = document.getElementById('tabDiagBadge');
  if (tabDiagBadge) tabDiagBadge.textContent = `${doneCount}/${totalCount}`;

  const ehTag = document.getElementById('earbudHealthTag');
  const kpiEh = document.getElementById('kpiEarbudHealth');
  const kpiEhUnit = document.getElementById('kpiEarbudHealthUnit');
  const kpiEhDesc = document.getElementById('kpiEarbudHealthDesc');
  const diagBar = document.getElementById('kpiDiagBar');
  if (diagBar) diagBar.style.width = `${diagPct}%`;

  if (eh.score !== null) {
    kpiEh.textContent = String(eh.score);
    kpiEhUnit.textContent = '/100';
    ehTag.textContent = eh.status === 'healthy' ? 'Healthy' : eh.status === 'fair' ? 'Fair' : 'Attention';
    ehTag.className = `status-tag ${eh.status === 'healthy' ? 'ok' : eh.status === 'fair' ? 'warn' : 'bad'}`;
    kpiEhDesc.textContent = `${doneCount}/${totalCount} tests · ${eh.testsPassed} pass, ${eh.testsWarned} warn, ${eh.testsFailed} fail`;
  } else {
    kpiEh.textContent = '—';
    kpiEhUnit.textContent = '';
    ehTag.textContent = 'Not tested';
    ehTag.className = 'status-tag';
    kpiEhDesc.textContent = '8 real Web Audio tests including pink noise, sweep, bass & latency.';
  }

  // Smart care insights
  const insightsGrid = document.getElementById('insightsGrid');
  if (insightsGrid) {
    const tips = snap.careInsights || [];
    insightsGrid.innerHTML = tips
      .map(
        (tip) => `
        <article class="insight-card ${escapeHtml(tip.tone || 'info')}">
          <p class="insight-title">${escapeHtml(tip.title)}</p>
          <p class="insight-detail">${escapeHtml(tip.detail)}</p>
        </article>`
      )
      .join('');
  }

  renderProfiles(t);

  // Alerts feed
  document.getElementById('readingsCountLabel').textContent = `${snap.totalReadings || 0} readings logged`;
  const alertsFeed = document.getElementById('alertsFeed');
  if (alertsFeed) {
    const alerts = snap.alerts || [];
    alertsFeed.innerHTML = alerts.length
      ? alerts.map((a) => `<div class="feed-item"><span><strong>${escapeHtml(a.message)}</strong></span><span class="feed-time">${formatRelative(a.timestamp)}</span></div>`).join('')
      : '<p class="empty-state">No alerts yet. Low-battery, full-charge, and connection events appear here automatically.</p>';
  }

  // Battery Health Tab
  document.getElementById('bhHealth').textContent = bh.estimatedHealthPercent !== null ? `${bh.estimatedHealthPercent}%` : 'Calibrating';
  document.getElementById('bhConfidence').textContent = bh.confidence || 'Collecting data';
  document.getElementById('bhRuntime').textContent = bh.estimatedRuntimeHours ? formatDurationHours(bh.estimatedRuntimeHours) : '—';
  document.getElementById('bhBaselineLabel').textContent = String(bh.baselineRuntimeHours ?? settings.baselineRuntimeHours ?? 4.5);
  document.getElementById('bhDrainRate').textContent = bh.avgDrainRatePerHour ? `${bh.avgDrainRatePerHour}%/h` : '—';
  document.getElementById('bhCycles').textContent = Number(bh.observedCycles || 0).toFixed(2);
  document.getElementById('bhTrackedDrop').textContent = String(bh.totalDropObserved || 0);
  document.getElementById('bhTrackedHrs').textContent = String(bh.totalTrackedHours || 0);
  document.getElementById('bhMessage').textContent = bh.message || '';

  const dropsList = document.getElementById('suddenDropsList');
  if (dropsList) {
    const drops = bh.suddenDrops || [];
    dropsList.innerHTML = drops.length
      ? drops.map((d) => `<div class="feed-item"><span><strong>${d.from}% → ${d.to}%</strong> (−${d.drop}% in ${d.minutes} min)</span><span class="feed-time">${formatTime(d.timestamp)}</span></div>`).join('')
      : '<p class="empty-state">No sudden voltage drops detected in your recorded history.</p>';
  }

  const sessions = snap.sessions || [];
  document.getElementById('sessionsCountLabel').textContent = `${sessions.length} completed`;
  const sessBody = document.getElementById('sessionsTableBody');
  if (sessBody) {
    sessBody.innerHTML = sessions.length
      ? sessions
          .map(
            (s) => `
          <tr>
            <td>${escapeHtml(formatTime(s.startedAt))}</td>
            <td class="mono">${s.durationMinutes}m</td>
            <td class="mono">${s.startBattery ?? '—'}% → ${s.endBattery ?? '—'}%</td>
            <td class="mono">${s.drainRatePerHour != null ? `${s.drainRatePerHour}%/h` : '—'}</td>
          </tr>`
          )
          .join('')
      : '<tr><td colspan="4" class="empty-state">Completed sessions appear automatically when your device disconnects.</td></tr>';
  }

  const notesList = document.getElementById('notesList');
  if (notesList) {
    const notes = snap.notes || [];
    notesList.innerHTML = notes.length
      ? notes.map((n) => `<div class="feed-item"><span><strong>${escapeHtml(n.text)}</strong> ${n.batteryPercent != null ? `<span class="subtle-sm">(${n.batteryPercent}%)</span>` : ''}</span><span class="feed-time">${formatTime(n.timestamp)}</span></div>`).join('')
      : '<p class="empty-state">Log charging events or volume levels to make your health estimate more accurate.</p>';
  }

  const tbody = document.getElementById('readingsTableBody');
  if (tbody) {
    const recent = [...(snap.readings || [])].reverse().slice(0, 25);
    tbody.innerHTML = recent.length
      ? recent
          .map(
            (r) => `
          <tr>
            <td>${escapeHtml(formatTime(r.timestamp))}</td>
            <td><span class="status-chip ${r.connected ? 'pass' : 'fail'}">${r.connected ? 'Connected' : 'Off'}</span></td>
            <td class="mono">${r.batteryPercent != null ? `${r.batteryPercent}%` : '—'}</td>
            <td>${escapeHtml(formatTime(r.batteryUpdatedAt))}</td>
            <td class="mono subtle-sm">${escapeHtml(r.source || 'pnp')}</td>
          </tr>`
          )
          .join('')
      : '<tr><td colspan="5" class="empty-state">No telemetry snapshots recorded yet.</td></tr>';
  }

  // Diagnostics tab summary & checkup progress
  document.getElementById('diagScorePill').textContent = eh.score !== null ? `Score: ${eh.score}/100` : 'Score: —';
  document.getElementById('diagCountsLabel').textContent = `${doneCount}/${totalCount} done · ${eh.testsPassed || 0} passed`;
  document.getElementById('checkupPctLabel').textContent = `${diagPct}%`;
  document.getElementById('checkupProgressBar').style.width = `${diagPct}%`;

  for (const id of ALL_TEST_IDS) {
    const chip = document.getElementById(`chip-${id}`);
    const latest = eh.latestByTest?.[id];
    if (!chip) continue;
    if (!latest) {
      chip.textContent = 'Not run';
      chip.className = 'status-tag';
    } else {
      chip.textContent = latest.result.toUpperCase();
      chip.className = `status-tag ${latest.result}`;
    }
  }

  const diagBody = document.getElementById('diagnosticsTableBody');
  if (diagBody) {
    const diags = snap.diagnostics || [];
    diagBody.innerHTML = diags.length
      ? diags
          .map(
            (d) => `
          <tr>
            <td>${escapeHtml(formatTime(d.timestamp))}</td>
            <td><strong>${escapeHtml(d.testName)}</strong></td>
            <td><span class="status-chip ${d.result}">${escapeHtml(d.result.toUpperCase())}</span></td>
            <td class="subtle-sm">${escapeHtml(d.note || '—')}</td>
          </tr>`
          )
          .join('')
      : '<tr><td colspan="4" class="empty-state">No diagnostic reports saved yet. Run a check above and record the result.</td></tr>';
  }

  // Settings tab
  if (document.activeElement?.closest('#settingsForm') == null) {
    document.getElementById('pollIntervalInput').value = settings.pollIntervalSeconds ?? 20;
    document.getElementById('lowThresholdInput').value = settings.lowBatteryThreshold ?? 20;
    document.getElementById('criticalThresholdInput').value = settings.criticalBatteryThreshold ?? 10;
    document.getElementById('baselineRuntimeInput').value = settings.baselineRuntimeHours ?? 4.5;
    document.getElementById('notifyFullChargeInput').checked = Boolean(settings.notifyFullCharge);
    document.getElementById('notifyConnectionInput').checked = Boolean(settings.notifyConnection);
  }

  const startupTag = document.getElementById('startupStatusTag');
  const startupBtn = document.getElementById('toggleStartupBtn');
  if (startupTag && startupBtn) {
    startupTag.textContent = snap.startupEnabled ? 'Enabled' : 'Disabled';
    startupTag.className = `status-tag ${snap.startupEnabled ? 'ok' : ''}`;
    startupBtn.textContent = snap.startupEnabled ? 'Disable Startup' : 'Enable Startup';
    startupBtn.dataset.enabled = String(Boolean(snap.startupEnabled));
  }

  // Hardware metadata
  const metaGrid = document.getElementById('hardwareMetaGrid');
  if (metaGrid) {
    const meta = [
      ['Device Name', t.deviceName || 'Bluetooth Audio Device'],
      ['Bluetooth Address', t.macAddress || '—'],
      ['Bluetooth Adapter', t.adapter ? `${t.adapter.name} (${t.adapter.status})` : '—'],
      ['Class of Device', t.classOfDevice ? `${t.classOfDevice.label} (${t.classOfDevice.hex})` : '—'],
      ['Bluetooth Driver', t.driverVersion || '—'],
      ['Hands-Free AG Driver', t.hfpAgVersion || '—'],
      ['Container ID', t.containerId || '—'],
      ['Last Arrival', formatTime(t.lastArrivalAt)],
      ['Telemetry Source', t.source || 'windows-pnp-hfp'],
    ];
    metaGrid.innerHTML = meta
      .map(([k, v]) => `<div class="meta-card"><div class="k">${escapeHtml(k)}</div><div class="v">${escapeHtml(v)}</div></div>`)
      .join('');
  }

  updatePlanner();
  renderCharts(snap);
  updateTabSlider();
}

// Command Palette
const COMMANDS = [
  { label: 'Overview', group: 'Pages', run: () => switchTab('overview') },
  { label: 'Battery Health', group: 'Pages', run: () => switchTab('battery') },
  { label: 'Earbud Tests', group: 'Pages', run: () => switchTab('diagnostics') },
  { label: 'Alerts & Tray', group: 'Pages', run: () => switchTab('settings') },
  { label: 'Toggle Light / Dark Mode', group: 'Theme', run: () => document.getElementById('themeToggleBtn')?.click() },
  { label: 'Refresh Battery Now', group: 'Action', run: () => document.getElementById('refreshBtn')?.click() },
  { label: 'Left & Right Sound Check', group: 'Tests', run: () => { switchTab('diagnostics'); runStereoAutoTest(); } },
  { label: 'Frequency Sweep (20Hz–18kHz)', group: 'Tests', run: () => { switchTab('diagnostics'); document.querySelector('[data-test-card="frequency-sweep"]')?.scrollIntoView({ behavior: 'smooth', block: 'center' }); } },
  { label: 'Clarity & Mesh Match (Pink Noise)', group: 'Tests', run: () => { switchTab('diagnostics'); runClarityQuickTest(); } },
  { label: 'Bluetooth Sync Check (Latency)', group: 'Tests', run: () => { switchTab('diagnostics'); document.querySelector('[data-test-card="latency-sync"]')?.scrollIntoView({ behavior: 'smooth', block: 'center' }); } },
  { label: 'Bass & Rattle Check', group: 'Tests', run: () => { switchTab('diagnostics'); runBassQuickTest(); } },
  { label: 'Phase Alignment Check', group: 'Tests', run: () => { switchTab('diagnostics'); document.querySelector('[data-test-card="phase-check"]')?.scrollIntoView({ behavior: 'smooth', block: 'center' }); } },
  { label: 'Volume Balance Check', group: 'Tests', run: () => { switchTab('diagnostics'); document.querySelector('[data-test-card="driver-balance"]')?.scrollIntoView({ behavior: 'smooth', block: 'center' }); } },
  { label: 'Microphone Test', group: 'Tests', run: () => { switchTab('diagnostics'); document.querySelector('[data-test-card="mic-check"]')?.scrollIntoView({ behavior: 'smooth', block: 'center' }); } },
  { label: 'Stop All Sound', group: 'Tests', run: () => { stopAllAudio(); showToast('All sound stopped.'); } },
  { label: 'Open Tray Icon', group: 'Windows', run: () => triggerQuickAction('launch-tray') },
  { label: 'Open Sound Settings', group: 'Windows', run: () => triggerQuickAction('sound-settings') },
  { label: 'Open Bluetooth Settings', group: 'Windows', run: () => triggerQuickAction('bluetooth-settings') },
  { label: 'Copy Health Report', group: 'Share', run: () => copyText(buildTextReport(), 'Health report copied.') },
  { label: 'Print PDF Report', group: 'Share', run: () => window.print() },
  { label: 'Download CSV History', group: 'Export', run: () => { window.location.href = '/api/export?format=csv'; } },
  { label: 'Download JSON Backup', group: 'Export', run: () => { window.location.href = '/api/export?format=json'; } },
];

function renderCmdList(query = '') {
  const list = document.getElementById('cmdList');
  if (!list) return;
  const q = query.trim().toLowerCase();
  const filtered = COMMANDS.filter((c) => !q || c.label.toLowerCase().includes(q) || c.group.toLowerCase().includes(q));
  cmdSelectedIndex = 0;

  if (!filtered.length) {
    list.innerHTML = '<div class="empty-state">No matching features found.</div>';
    return;
  }

  list.innerHTML = filtered
    .map(
      (c, i) => `
      <button class="cmd-item ${i === 0 ? 'selected' : ''}" data-cmd-idx="${i}" type="button">
        <span>${escapeHtml(c.label)}</span>
        <span class="cmd-group">${escapeHtml(c.group)}</span>
      </button>`
    )
    .join('');

  list.querySelectorAll('.cmd-item').forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      closeCmdPalette();
      filtered[idx].run();
    });
  });
}

function openCmdPalette() {
  const bd = document.getElementById('cmdBackdrop');
  const inp = document.getElementById('cmdInput');
  if (!bd || !inp) return;
  bd.classList.remove('hidden');
  inp.value = '';
  renderCmdList('');
  setTimeout(() => inp.focus(), 20);
}

function closeCmdPalette() {
  document.getElementById('cmdBackdrop')?.classList.add('hidden');
}

async function apiPost(path, body = {}) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function wireEvents() {
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  document.querySelectorAll('[data-jump]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.jump));
  });

  document.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => triggerQuickAction(btn.dataset.action));
  });

  document.getElementById('copyMacBtn')?.addEventListener('click', () => {
    const mac = document.getElementById('deviceMac')?.textContent || '';
    if (mac && mac !== '—') copyText(mac, `Copied MAC: ${mac}`);
  });

  ['copyReportBtn', 'copyReportDiagBtn'].forEach((id) => {
    document.getElementById(id)?.addEventListener('click', () => copyText(buildTextReport(), 'Health report copied to clipboard.'));
  });
  ['printReportBtn', 'printReportDiagBtn'].forEach((id) => {
    document.getElementById(id)?.addEventListener('click', () => window.print());
  });

  document.getElementById('chargeTargetSlider')?.addEventListener('input', updatePlanner);

  document.getElementById('devicePicker')?.addEventListener('change', async (e) => {
    const sel = e.currentTarget;
    const opt = sel.options[sel.selectedIndex];
    if (!opt) return;
    try {
      const snap = await apiPost('/api/select-device', {
        name: opt.dataset.name || opt.textContent,
        macAddress: sel.value || '',
      });
      renderSnapshot(snap);
      showToast(`Switched to ${opt.dataset.name || 'device'}.`);
    } catch (err) {
      showToast(`Switch failed: ${err.message}`);
    }
  });

  // Theme toggle (Light / Midnight Sapphire Dark)
  document.getElementById('themeToggleBtn')?.addEventListener('click', () => {
    const html = document.documentElement;
    const next = html.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    html.setAttribute('data-theme', next);
    try { localStorage.setItem('hoppods_theme', next); } catch {}
    showToast(next === 'dark' ? 'Dark mode enabled.' : 'Light mode enabled.');
  });

  // Subtle glass tilt / spotlight tracking across cards
  document.addEventListener('pointermove', (e) => {
    const card = e.target.closest?.('.spotlight-card');
    if (!card) return;
    const rect = card.getBoundingClientRect();
    card.style.setProperty('--mx', `${(e.clientX - rect.left).toFixed(1)}px`);
    card.style.setProperty('--my', `${(e.clientY - rect.top).toFixed(1)}px`);
  });

  // Track scrolled state for floating glass header deck
  window.addEventListener(
    'scroll',
    () => {
      document.querySelector('.nav-deck')?.classList.toggle('scrolled', window.scrollY > 40);
    },
    { passive: true }
  );

  // Overview Instant Quick Check buttons
  document.getElementById('qcStereoBtn')?.addEventListener('click', () => {
    runStereoAutoTest();
    showToast('Playing Left → Right stereo check…');
  });
  document.getElementById('qcBassBtn')?.addEventListener('click', () => {
    runBassQuickTest();
    showToast('Playing gentle bass rattle check…');
  });
  document.getElementById('qcClarityBtn')?.addEventListener('click', () => {
    runClarityQuickTest();
    showToast('Playing pink noise clarity check…');
  });
  document.getElementById('qcMicBtn')?.addEventListener('click', () => {
    switchTab('diagnostics');
    setTimeout(() => document.getElementById('micStartBtn')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 180);
  });

  document.getElementById('refreshBtn')?.addEventListener('click', async () => {
    const icon = document.getElementById('refreshIcon');
    const btn = document.getElementById('refreshBtn');
    icon?.classList.add('spinning');
    if (btn) btn.disabled = true;
    try {
      const snap = await apiPost('/api/refresh');
      renderSnapshot(snap);
      showToast('Telemetry refreshed from Windows Bluetooth.');
    } catch (err) {
      showToast(`Refresh failed: ${err.message}`);
    } finally {
      icon?.classList.remove('spinning');
      if (btn) btn.disabled = false;
    }
  });

  document.querySelectorAll('#overviewRangePills .range-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#overviewRangePills .range-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      overviewRange = btn.dataset.range;
      if (latestSnapshot) drawBatteryChart('overviewChartWrap', latestSnapshot.readings || [], overviewRange);
    });
  });

  document.querySelectorAll('#batteryRangePills .range-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#batteryRangePills .range-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      batteryRange = btn.dataset.range;
      if (latestSnapshot) drawBatteryChart('batteryChartWrap', latestSnapshot.readings || [], batteryRange);
    });
  });

  document.getElementById('noteForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('noteInput');
    const text = input?.value.trim();
    if (!text) return;
    try {
      const res = await apiPost('/api/notes', { text });
      if (input) input.value = '';
      renderSnapshot(res.snapshot);
      showToast('Session marker saved.');
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('settingsForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const feedback = document.getElementById('settingsFeedback');
    try {
      const res = await apiPost('/api/settings', {
        pollIntervalSeconds: Number(document.getElementById('pollIntervalInput').value),
        lowBatteryThreshold: Number(document.getElementById('lowThresholdInput').value),
        criticalBatteryThreshold: Number(document.getElementById('criticalThresholdInput').value),
        baselineRuntimeHours: Number(document.getElementById('baselineRuntimeInput').value),
        notifyFullCharge: document.getElementById('notifyFullChargeInput').checked,
        notifyConnection: document.getElementById('notifyConnectionInput').checked,
      });
      renderSnapshot(res.snapshot);
      if (feedback) {
        feedback.textContent = 'Saved ✓';
        setTimeout(() => { feedback.textContent = ''; }, 2400);
      }
      showToast('Monitoring preferences saved.');
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('toggleStartupBtn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const currentlyEnabled = btn.dataset.enabled === 'true';
    btn.disabled = true;
    try {
      const res = await apiPost('/api/startup', { enabled: !currentlyEnabled });
      showToast(res.startupEnabled ? 'Windows startup tray enabled.' : 'Windows startup tray disabled.');
    } catch (err) {
      showToast(`Startup update failed: ${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('clearReadingsBtn')?.addEventListener('click', async () => {
    if (!confirm('Clear all logged battery readings, sessions, notes, and alerts?')) return;
    try {
      const res = await apiPost('/api/clear-history', { scope: 'readings' });
      renderSnapshot(res.snapshot);
      showToast('Battery history cleared.');
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById('clearDiagBtn')?.addEventListener('click', async () => {
    if (!confirm('Clear all saved earbud diagnostic test results?')) return;
    try {
      const res = await apiPost('/api/clear-history', { scope: 'diagnostics' });
      renderSnapshot(res.snapshot);
      showToast('Diagnostic history cleared.');
    } catch (err) {
      showToast(err.message);
    }
  });

  // Search modal events
  document.getElementById('openCmdBtn')?.addEventListener('click', openCmdPalette);
  document.getElementById('closeSearchBtn')?.addEventListener('click', closeCmdPalette);
  document.getElementById('cmdBackdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'cmdBackdrop') closeCmdPalette();
  });
  document.getElementById('cmdInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeCmdPalette();
    }
  });
  document.getElementById('cmdInput')?.addEventListener('input', (e) => renderCmdList(e.target.value));

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    const inInput = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName || '');
    const cmdOpen = !document.getElementById('cmdBackdrop')?.classList.contains('hidden');

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (cmdOpen) closeCmdPalette();
      else openCmdPalette();
      return;
    }
    if (e.key === 'Escape' && cmdOpen) {
      closeCmdPalette();
      return;
    }
    if (cmdOpen && e.key === 'Enter') {
      const selected = document.querySelector('#cmdList .cmd-item.selected');
      if (selected) {
        e.preventDefault();
        selected.click();
      }
      return;
    }
    if (cmdOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      const items = [...document.querySelectorAll('#cmdList .cmd-item')];
      if (!items.length) return;
      e.preventDefault();
      items[cmdSelectedIndex]?.classList.remove('selected');
      cmdSelectedIndex = (cmdSelectedIndex + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[cmdSelectedIndex]?.classList.add('selected');
      items[cmdSelectedIndex]?.scrollIntoView({ block: 'nearest' });
      return;
    }

    if (inInput || cmdOpen) return;

    if (e.key === '1') switchTab('overview');
    else if (e.key === '2') switchTab('battery');
    else if (e.key === '3') switchTab('diagnostics');
    else if (e.key === '4') switchTab('settings');
    else if (e.key.toLowerCase() === 'r') document.getElementById('refreshBtn')?.click();
    else if (e.code === 'Space') {
      if (isLatencyRunning()) {
        e.preventDefault();
        triggerLatencyTap();
      } else {
        const diagActive = document.getElementById('tab-diagnostics')?.classList.contains('active');
        if (diagActive) {
          e.preventDefault();
          stopAllAudio();
        }
      }
    }
  });

  window.addEventListener('resize', () => {
    updateTabSlider();
    if (latestSnapshot) renderCharts(latestSnapshot);
  });
}

function connectEvents() {
  const es = new EventSource('/api/events');
  es.addEventListener('snapshot', (e) => {
    try {
      renderSnapshot(JSON.parse(e.data));
    } catch { /* ignore */ }
  });
}

// Smooth 1s session stopwatch tick
setInterval(() => {
  const el = document.getElementById('liveSessionTimer');
  if (!el) return;
  const sess = latestSnapshot?.activeSession;
  if (latestSnapshot?.telemetry?.connected && sess?.startedAt) {
    el.textContent = formatStopwatch(Date.now() - new Date(sess.startedAt).getTime());
  } else {
    el.textContent = '00:00:00';
  }
}, 1000);

async function init() {
  buildDialTicks();
  wireEvents();
  requestAnimationFrame(updateTabSlider);
  window.addEventListener('load', updateTabSlider);
  document.fonts?.ready?.then(() => requestAnimationFrame(updateTabSlider));
  initDiagnostics({
    onToast: showToast,
    onRecordResult: async (payload) => {
      try {
        const res = await apiPost('/api/diagnostics', payload);
        renderSnapshot(res.snapshot);
        showToast(`Saved ${payload.testName}: ${payload.result.toUpperCase()}`);
      } catch (err) {
        showToast(`Failed to save result: ${err.message}`);
      }
    },
  });

  try {
    const res = await fetch('/api/status');
    if (res.ok) renderSnapshot(await res.json());
  } catch {
    showToast('Connecting to local server…');
  }

  connectEvents();
}

init();
