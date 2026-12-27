import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 4173);
const HOST = '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'hoppods-telemetry.json');
const PS_READER = path.join(__dirname, 'scripts', 'read-hoppods.ps1');
const STARTUP_INSTALL = path.join(__dirname, 'scripts', 'Install-Startup.ps1');
const STARTUP_UNINSTALL = path.join(__dirname, 'scripts', 'Uninstall-Startup.ps1');
const TRAY_VBS = path.join(__dirname, 'Launch-Tray.vbs');
const STARTUP_LINK = path.join(
  process.env.APPDATA || '',
  'Microsoft',
  'Windows',
  'Start Menu',
  'Programs',
  'Startup',
  'HopPods Care Tray.lnk'
);

const VALID_DIAG_TESTS = [
  'stereo-lr',
  'frequency-sweep',
  'bass-rattle',
  'phase-check',
  'driver-balance',
  'mic-check',
  'pink-noise',
  'latency-sync',
];

const DEFAULT_STATE = {
  schemaVersion: 2,
  device: {
    name: 'Bluetooth Earbuds',
    macAddress: null,
  },
  settings: {
    pollIntervalSeconds: 20,
    lowBatteryThreshold: 20,
    criticalBatteryThreshold: 10,
    notifyFullCharge: true,
    notifyConnection: true,
    baselineRuntimeHours: 4.5,
  },
  lastTelemetry: null,
  activeSession: null,
  readings: [],
  sessions: [],
  diagnostics: [],
  notes: [],
  alerts: [],
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

let state = loadState();
let inFlightPoll = null;
let pollTimer = null;
const sseClients = new Set();

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadState() {
  ensureDataDir();
  if (!fs.existsSync(DATA_FILE)) {
    return structuredClone(DEFAULT_STATE);
  }
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...structuredClone(DEFAULT_STATE),
      ...parsed,
      schemaVersion: 2,
      settings: {
        ...DEFAULT_STATE.settings,
        ...(parsed.settings || {}),
      },
      device: {
        ...DEFAULT_STATE.device,
        ...(parsed.device || {}),
      },
      activeSession: parsed.activeSession || null,
      readings: Array.isArray(parsed.readings) ? parsed.readings : [],
      sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
      diagnostics: Array.isArray(parsed.diagnostics) ? parsed.diagnostics : [],
      notes: Array.isArray(parsed.notes) ? parsed.notes : [],
      alerts: Array.isArray(parsed.alerts) ? parsed.alerts : [],
    };
  } catch (err) {
    console.error('Failed to read data file, starting fresh:', err.message);
    return structuredClone(DEFAULT_STATE);
  }
}

function saveState() {
  ensureDataDir();
  const tmpFile = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpFile, DATA_FILE);
}

function isStartupEnabled() {
  return Boolean(process.env.APPDATA && fs.existsSync(STARTUP_LINK));
}

function runPowerShell(scriptPath, args = []) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args],
      { timeout: 25000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          return reject(new Error(stderr?.trim() || error.message));
        }
        resolve(stdout.trim());
      }
    );
  });
}

function openWindowsUri(uri) {
  return new Promise((resolve, reject) => {
    const child = spawn('cmd.exe', ['/c', 'start', '', uri], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', reject);
    child.unref();
    resolve();
  });
}

function launchTrayProcess() {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(TRAY_VBS)) {
      return reject(new Error('Launch-Tray.vbs was not found.'));
    }
    const child = spawn('wscript.exe', [TRAY_VBS], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', reject);
    child.unref();
    resolve();
  });
}

function updateActiveSession(telemetry, nowIso) {
  const connected = Boolean(telemetry.connected);
  const batt = typeof telemetry.batteryPercent === 'number' ? telemetry.batteryPercent : null;

  if (connected) {
    if (!state.activeSession) {
      state.activeSession = {
        id: `sess-${Date.now()}`,
        startedAt: nowIso,
        lastSeenAt: nowIso,
        startBattery: batt,
        currentBattery: batt,
        minBattery: batt,
        maxBattery: batt,
        readingsCount: 1,
      };
    } else {
      state.activeSession.lastSeenAt = nowIso;
      state.activeSession.readingsCount = (state.activeSession.readingsCount || 0) + 1;
      if (batt !== null) {
        if (state.activeSession.startBattery === null) state.activeSession.startBattery = batt;
        state.activeSession.currentBattery = batt;
        state.activeSession.minBattery =
          state.activeSession.minBattery === null ? batt : Math.min(state.activeSession.minBattery, batt);
        state.activeSession.maxBattery =
          state.activeSession.maxBattery === null ? batt : Math.max(state.activeSession.maxBattery, batt);
      }
    }
  } else if (state.activeSession) {
    const s = state.activeSession;
    const durationMs = Math.max(0, new Date(s.lastSeenAt || nowIso).getTime() - new Date(s.startedAt).getTime());
    const durationMinutes = Math.round(durationMs / 60000);
    const drop =
      s.startBattery !== null && s.currentBattery !== null ? Math.max(0, s.startBattery - s.currentBattery) : 0;
    const durationHours = durationMs / 3600000;
    const drainRate = durationHours >= 0.08 && drop > 0 ? Number((drop / durationHours).toFixed(1)) : null;

    // Keep meaningful sessions (≥ 1 min or ≥ 1% change)
    if (durationMinutes >= 1 || drop > 0) {
      state.sessions.push({
        id: s.id,
        startedAt: s.startedAt,
        endedAt: s.lastSeenAt || nowIso,
        durationMinutes,
        startBattery: s.startBattery,
        endBattery: s.currentBattery,
        drop,
        drainRatePerHour: drainRate,
      });
      state.sessions = state.sessions.slice(-120);
    }
    state.activeSession = null;
  }
}

function computeBatteryHealth(readings, settings) {
  const valid = readings
    .filter((r) => typeof r.batteryPercent === 'number' && r.connected)
    .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

  const baselineHours = Math.max(0.5, Number(settings.baselineRuntimeHours) || 4.5);

  if (valid.length < 2) {
    return {
      status: 'calibrating',
      confidence: 'Collecting initial readings',
      calibrationPercent: 0,
      estimatedHealthPercent: null,
      estimatedRuntimeHours: null,
      baselineRuntimeHours: baselineHours,
      avgDrainRatePerHour: null,
      observedCycles: 0,
      totalDropObserved: 0,
      totalTrackedHours: 0,
      dischargeSegments: 0,
      suddenDrops: [],
      dailyStats: computeDailyStats(readings),
      message: 'Keep your earbuds or headphones connected during normal use. Once at least 20% total discharge is logged, your estimated battery health and runtime will appear here.',
    };
  }

  let totalDrop = 0;
  let totalDischargeMs = 0;
  let totalChargeGain = 0;
  let dischargeSegments = 0;
  const suddenDrops = [];

  for (let i = 1; i < valid.length; i++) {
    const prev = valid[i - 1];
    const curr = valid[i];
    const dtMs = new Date(curr.timestamp).getTime() - new Date(prev.timestamp).getTime();
    const dtHours = dtMs / 3600000;
    const delta = curr.batteryPercent - prev.batteryPercent;

    if (dtMs <= 0 || dtHours > 3) continue;

    if (delta < 0) {
      const drop = Math.abs(delta);
      totalDrop += drop;
      totalDischargeMs += dtMs;
      dischargeSegments++;
      if (drop >= 15 && dtMs <= 12 * 60 * 1000) {
        suddenDrops.push({
          from: prev.batteryPercent,
          to: curr.batteryPercent,
          drop,
          minutes: Math.max(1, Math.round(dtMs / 60000)),
          timestamp: curr.timestamp,
        });
      }
    } else if (delta > 0) {
      totalChargeGain += delta;
    }
  }

  const totalTrackedHours = totalDischargeMs / 3600000;
  const observedCycles = Number((totalChargeGain / 100).toFixed(2));
  const avgDrainRatePerHour =
    totalTrackedHours >= 0.08 && totalDrop > 0 ? Number((totalDrop / totalTrackedHours).toFixed(1)) : null;

  const estimatedRuntimeHours =
    avgDrainRatePerHour && avgDrainRatePerHour > 0 ? Number((100 / avgDrainRatePerHour).toFixed(2)) : null;

  const enoughData = totalDrop >= 20 && totalTrackedHours >= 0.25 && estimatedRuntimeHours !== null;
  const calibrationPercent = Math.min(100, Math.round((totalDrop / 20) * 100));

  let estimatedHealthPercent = null;
  let status = 'calibrating';
  let confidence = 'Early Calibration';
  let message = `Logged ${totalDrop}% discharge so far (${totalTrackedHours.toFixed(1)}h). Need ≥ 20% discharge across active listening to compute a reliable estimate.`;

  if (enoughData) {
    const rawHealth = Math.round((estimatedRuntimeHours / baselineHours) * 100);
    const dropPenalty = Math.min(12, suddenDrops.length * 4);
    estimatedHealthPercent = Math.max(10, Math.min(100, rawHealth - dropPenalty));

    if (totalDrop >= 100 && totalTrackedHours >= 2) {
      confidence = 'High';
    } else if (totalDrop >= 40) {
      confidence = 'Medium';
    } else {
      confidence = 'Early Estimate';
    }

    if (estimatedHealthPercent >= 85) {
      status = 'good';
      message = 'Discharge rate looks healthy compared to your baseline runtime.';
    } else if (estimatedHealthPercent >= 70) {
      status = 'fair';
      message = 'Moderate wear detected. Consider testing runtime at a lower volume to confirm.';
    } else {
      status = 'degraded';
      message = 'Noticeably faster drain than baseline. Battery cell aging or high-volume/HFP usage may be responsible.';
    }

    if (suddenDrops.length > 0) {
      message += ` ${suddenDrops.length} sudden battery drop(s) flagged.`;
    }
  }

  return {
    status,
    confidence,
    calibrationPercent,
    estimatedHealthPercent,
    estimatedRuntimeHours,
    baselineRuntimeHours: baselineHours,
    avgDrainRatePerHour,
    observedCycles,
    totalDropObserved: Math.round(totalDrop),
    totalTrackedHours: Number(totalTrackedHours.toFixed(2)),
    dischargeSegments,
    suddenDrops: suddenDrops.slice(-10).reverse(),
    dailyStats: computeDailyStats(readings),
    message,
  };
}

function computeDailyStats(readings) {
  const days = [];
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  for (let i = 6; i >= 0; i--) {
    const d = new Date(today.getTime() - i * 86400000);
    const key = d.toISOString().slice(0, 10);
    days.push({
      dateKey: key,
      label: d.toLocaleDateString(undefined, { weekday: 'short' }),
      drop: 0,
      connectedMinutes: 0,
      readings: 0,
    });
  }

  const byKey = new Map(days.map((d) => [d.dateKey, d]));
  const sorted = [...readings].sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

  for (let i = 0; i < sorted.length; i++) {
    const curr = sorted[i];
    const key = new Date(curr.timestamp).toISOString().slice(0, 10);
    const bucket = byKey.get(key);
    if (bucket) bucket.readings++;

    if (i > 0) {
      const prev = sorted[i - 1];
      const dtMs = new Date(curr.timestamp).getTime() - new Date(prev.timestamp).getTime();
      if (dtMs > 0 && dtMs <= 3 * 3600000 && prev.connected && curr.connected) {
        if (bucket) {
          bucket.connectedMinutes += Math.round(dtMs / 60000);
          if (typeof prev.batteryPercent === 'number' && typeof curr.batteryPercent === 'number') {
            const delta = prev.batteryPercent - curr.batteryPercent;
            if (delta > 0) bucket.drop += delta;
          }
        }
      }
    }
  }

  return days;
}

function computeEarbudHealth(diagnostics) {
  if (!diagnostics.length) {
    return {
      status: 'untested',
      score: null,
      completedCount: 0,
      totalTests: VALID_DIAG_TESTS.length,
      lastTestedAt: null,
      testsPassed: 0,
      testsWarned: 0,
      testsFailed: 0,
      latestByTest: {},
    };
  }

  const latestByTest = {};
  for (const entry of diagnostics) {
    if (!latestByTest[entry.testId] || new Date(entry.timestamp) > new Date(latestByTest[entry.testId].timestamp)) {
      latestByTest[entry.testId] = entry;
    }
  }

  const entries = Object.values(latestByTest);
  let passed = 0;
  let warned = 0;
  let failed = 0;
  let sum = 0;

  for (const e of entries) {
    if (e.result === 'pass') {
      passed++;
      sum += 100;
    } else if (e.result === 'warn') {
      warned++;
      sum += 65;
    } else {
      failed++;
      sum += 25;
    }
  }

  const score = Math.round(sum / entries.length);
  const status = failed > 0 ? 'attention' : warned > 0 ? 'fair' : 'healthy';
  const lastTestedAt = entries
    .map((e) => e.timestamp)
    .sort((a, b) => new Date(b).getTime() - new Date(a).getTime())[0];

  return {
    status,
    score,
    completedCount: entries.length,
    totalTests: VALID_DIAG_TESTS.length,
    lastTestedAt,
    testsPassed: passed,
    testsWarned: warned,
    testsFailed: failed,
    latestByTest,
  };
}

function computeCareInsights(telemetry, batteryHealth, earbudHealth, settings) {
  const tips = [];
  const batt = typeof telemetry?.batteryPercent === 'number' ? telemetry.batteryPercent : null;

  if (batt === 100 && telemetry?.connected) {
    tips.push({
      tone: 'info',
      title: 'Fully charged at 100%',
      detail: 'Enjoy your listening session. Avoiding prolonged storage at 100% in high heat helps preserve long-term lithium cell health.',
    });
  } else if (batt !== null && batt <= settings.criticalBatteryThreshold && telemetry?.connected) {
    tips.push({
      tone: 'bad',
      title: `Critical charge (${batt}%)`,
      detail: 'Frequent deep discharges down to 0% accelerate cell wear. Charge your earbuds or headphones soon.',
    });
  } else if (batt !== null && batt <= settings.lowBatteryThreshold && telemetry?.connected) {
    tips.push({
      tone: 'warn',
      title: `Low battery (${batt}%)`,
      detail: 'Good window to top up. Most TWS lithium-ion batteries stay healthiest cycling between 20% and 85%.',
    });
  }

  if (batteryHealth.suddenDrops?.length > 0) {
    tips.push({
      tone: 'warn',
      title: 'Voltage drop anomaly detected',
      detail: `${batteryHealth.suddenDrops.length} sharp drop(s) logged. Watch whether this repeats after a full uninterrupted charge.`,
    });
  }

  if (batteryHealth.status === 'calibrating') {
    const remDrop = Math.max(0, 20 - batteryHealth.totalDropObserved);
    const detail = remDrop > 0
      ? `Log ${remDrop}% more real discharge to unlock estimated battery wear & projected runtime.`
      : `Logged ${batteryHealth.totalDropObserved}% drop so far — keep listening for at least 15 minutes total (${Math.round(batteryHealth.totalTrackedHours * 60)}m so far) to unlock your estimate.`;
    tips.push({
      tone: 'info',
      title: 'Calibration in progress',
      detail,
    });
  } else if (batteryHealth.status === 'degraded') {
    tips.push({
      tone: 'bad',
      title: 'Faster-than-baseline drain',
      detail: `Projected runtime (${batteryHealth.estimatedRuntimeHours}h) is well below your ${batteryHealth.baselineRuntimeHours}h baseline. Lowering volume by 15% typically extends TWS runtime noticeably.`,
    });
  } else if (batteryHealth.status === 'good') {
    tips.push({
      tone: 'ok',
      title: 'Healthy discharge curve',
      detail: `Observed wear matches your baseline well (${batteryHealth.confidence.toLowerCase()} confidence).`,
    });
  }

  if (earbudHealth.testsFailed > 0 || earbudHealth.testsWarned > 0) {
    tips.push({
      tone: earbudHealth.testsFailed > 0 ? 'bad' : 'warn',
      title: 'Acoustic checkup needs attention',
      detail: `${earbudHealth.testsFailed} failed and ${earbudHealth.testsWarned} warned diagnostic(s). Inspect the speaker mesh for dust or wax blockage if L/R sounds uneven.`,
    });
  } else if (earbudHealth.completedCount < 4) {
    tips.push({
      tone: 'info',
      title: 'Run your first full checkup',
      detail: 'Complete stereo isolation, pink noise, and bass rattle checks in Earbud Tests to establish a hardware baseline.',
    });
  }

  return tips.slice(0, 3);
}

function recordReading(telemetry, force = false) {
  const now = telemetry.polledAt || new Date().toISOString();
  const prevTelemetry = state.lastTelemetry;
  state.lastTelemetry = telemetry;

  if (telemetry.macAddress) {
    state.device.macAddress = telemetry.macAddress;
  }

  updateActiveSession(telemetry, now);

  const lastReading = state.readings[state.readings.length - 1];
  const sameConnection = lastReading && lastReading.connected === telemetry.connected;
  const sameBattery = lastReading && lastReading.batteryPercent === telemetry.batteryPercent;
  const elapsedMs = lastReading ? new Date(now).getTime() - new Date(lastReading.timestamp).getTime() : Infinity;

  const shouldAppend =
    force ||
    !lastReading ||
    !sameConnection ||
    !sameBattery ||
    (telemetry.connected && elapsedMs >= 5 * 60 * 1000);

  if (shouldAppend) {
    state.readings.push({
      timestamp: now,
      connected: Boolean(telemetry.connected),
      batteryPercent: typeof telemetry.batteryPercent === 'number' ? telemetry.batteryPercent : null,
      batteryUpdatedAt: telemetry.batteryUpdatedAt || null,
      source: telemetry.source || 'windows-pnp-hfp',
    });
    if (state.readings.length > 2500) {
      state.readings = state.readings.slice(-2500);
    }
  }

  if (prevTelemetry) {
    const devLabel = telemetry.deviceName || state.device.name || 'Bluetooth audio device';
    if (prevTelemetry.connected !== telemetry.connected && state.settings.notifyConnection) {
      pushAlert(
        telemetry.connected ? 'connected' : 'disconnected',
        telemetry.connected
          ? `${devLabel} connected${typeof telemetry.batteryPercent === 'number' ? ` (${telemetry.batteryPercent}%)` : ''}`
          : `${devLabel} disconnected`
      );
    }
    if (
      telemetry.connected &&
      typeof telemetry.batteryPercent === 'number' &&
      typeof prevTelemetry.batteryPercent === 'number'
    ) {
      const low = state.settings.lowBatteryThreshold;
      const crit = state.settings.criticalBatteryThreshold;
      if (prevTelemetry.batteryPercent > crit && telemetry.batteryPercent <= crit) {
        pushAlert('critical', `Critical battery: ${telemetry.batteryPercent}% remaining. Please charge soon.`);
      } else if (prevTelemetry.batteryPercent > low && telemetry.batteryPercent <= low) {
        pushAlert('low', `Low battery: ${telemetry.batteryPercent}% remaining.`);
      } else if (
        state.settings.notifyFullCharge &&
        prevTelemetry.batteryPercent < 100 &&
        telemetry.batteryPercent === 100
      ) {
        pushAlert('full', `${devLabel} reached 100% battery.`);
      }
    }
  }

  saveState();
}

function pushAlert(type, message) {
  state.alerts.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    type,
    message,
    timestamp: new Date().toISOString(),
  });
  state.alerts = state.alerts.slice(0, 50);
}

function buildSnapshot() {
  const batteryHealth = computeBatteryHealth(state.readings, state.settings);
  const earbudHealth = computeEarbudHealth(state.diagnostics);
  const careInsights = computeCareInsights(state.lastTelemetry, batteryHealth, earbudHealth, state.settings);

  return {
    device: state.device,
    telemetry: state.lastTelemetry,
    activeSession: state.activeSession,
    settings: state.settings,
    startupEnabled: isStartupEnabled(),
    batteryHealth,
    earbudHealth,
    careInsights,
    readings: state.readings.slice(-400),
    totalReadings: state.readings.length,
    sessions: state.sessions.slice(-25).reverse(),
    diagnostics: state.diagnostics.slice(-50).reverse(),
    notes: state.notes.slice(-30).reverse(),
    alerts: state.alerts.slice(0, 20),
    serverTime: new Date().toISOString(),
  };
}

function broadcastSnapshot() {
  const payload = `event: snapshot\ndata: ${JSON.stringify(buildSnapshot())}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function pollTelemetry(force = false) {
  if (inFlightPoll) return inFlightPoll;
  inFlightPoll = (async () => {
    try {
      const psArgs = [];
      if (state.device?.name && state.device.name !== 'Bluetooth Earbuds' && state.device.name !== 'No Bluetooth Audio Device') {
        psArgs.push('-TargetName', state.device.name);
      }
      if (state.device?.macAddress) {
        psArgs.push('-TargetMac', state.device.macAddress);
      }
      const raw = await runPowerShell(PS_READER, psArgs);
      if (!raw) throw new Error('Empty telemetry response from Windows PnP.');
      const telemetry = JSON.parse(raw);
      if (telemetry.deviceName && telemetry.deviceName !== 'No Bluetooth Audio Device') {
        state.device.name = telemetry.deviceName;
      }
      recordReading(telemetry, force);
      broadcastSnapshot();
      return telemetry;
    } catch (err) {
      console.error('[telemetry] Poll failed:', err.message);
      return state.lastTelemetry;
    } finally {
      inFlightPoll = null;
    }
  })();
  return inFlightPoll;
}

function schedulePolling() {
  if (pollTimer) clearInterval(pollTimer);
  const intervalMs = Math.max(10, Number(state.settings.pollIntervalSeconds) || 20) * 1000;
  pollTimer = setInterval(() => {
    pollTelemetry(false);
  }, intervalMs);
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 512 * 1024) {
        req.destroy();
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, reqPath) {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const fullPath = path.normalize(path.join(PUBLIC_DIR, safePath));
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
  });
  fs.createReadStream(fullPath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathname = url.pathname;

  try {
    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, service: 'hoppods-care', version: 2, port: PORT });
    }

    if (req.method === 'GET' && pathname === '/api/status') {
      return sendJson(res, 200, buildSnapshot());
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(`event: snapshot\ndata: ${JSON.stringify(buildSnapshot())}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/refresh') {
      await pollTelemetry(true);
      return sendJson(res, 200, buildSnapshot());
    }

    if (req.method === 'POST' && pathname === '/api/select-device') {
      const body = await readBody(req);
      const nextName = String(body.name || '').trim().slice(0, 120);
      const nextMac = String(body.macAddress || '').trim().slice(0, 32);
      state.device = {
        name: nextName || 'Bluetooth Earbuds',
        macAddress: nextMac || null,
      };
      state.activeSession = null;
      saveState();
      await pollTelemetry(true);
      return sendJson(res, 200, buildSnapshot());
    }

    if (req.method === 'POST' && pathname === '/api/action') {
      const body = await readBody(req);
      if (body.action === 'launch-tray') {
        await launchTrayProcess();
        pushAlert('info', 'Windows System Tray monitor launched.');
        saveState();
        broadcastSnapshot();
        return sendJson(res, 200, { ok: true, message: 'System Tray notifier launched.' });
      }
      if (body.action === 'sound-settings') {
        await openWindowsUri('ms-settings:sound');
        return sendJson(res, 200, { ok: true, message: 'Opened Windows Sound Settings.' });
      }
      if (body.action === 'bluetooth-settings') {
        await openWindowsUri('ms-settings:bluetooth');
        return sendJson(res, 200, { ok: true, message: 'Opened Windows Bluetooth Settings.' });
      }
      return sendJson(res, 400, { error: 'Unknown quick action.' });
    }

    if (req.method === 'POST' && pathname === '/api/reading') {
      const body = await readBody(req);
      if (body && typeof body === 'object' && 'connected' in body) {
        recordReading(
          {
            ...body,
            polledAt: body.polledAt || new Date().toISOString(),
            source: body.source || 'tray-notifier',
          },
          Boolean(body.force)
        );
        broadcastSnapshot();
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/diagnostics') {
      const body = await readBody(req);
      const validResults = ['pass', 'warn', 'fail'];
      if (!VALID_DIAG_TESTS.includes(body.testId) || !validResults.includes(body.result)) {
        return sendJson(res, 400, { error: 'Invalid diagnostic testId or result.' });
      }
      const entry = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        testId: body.testId,
        testName: String(body.testName || body.testId).slice(0, 80),
        result: body.result,
        note: String(body.note || '').slice(0, 240),
        metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : null,
        timestamp: new Date().toISOString(),
      };
      state.diagnostics.push(entry);
      state.diagnostics = state.diagnostics.slice(-240);
      saveState();
      broadcastSnapshot();
      return sendJson(res, 201, { ok: true, entry, snapshot: buildSnapshot() });
    }

    if (req.method === 'POST' && pathname === '/api/notes') {
      const body = await readBody(req);
      const text = String(body.text || '').trim().slice(0, 240);
      if (!text) {
        return sendJson(res, 400, { error: 'Note text is required.' });
      }
      const entry = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        text,
        batteryPercent: state.lastTelemetry?.batteryPercent ?? null,
        connected: Boolean(state.lastTelemetry?.connected),
        timestamp: new Date().toISOString(),
      };
      state.notes.push(entry);
      state.notes = state.notes.slice(-100);
      saveState();
      broadcastSnapshot();
      return sendJson(res, 201, { ok: true, entry, snapshot: buildSnapshot() });
    }

    if (req.method === 'POST' && pathname === '/api/settings') {
      const body = await readBody(req);
      const next = { ...state.settings };
      if (body.pollIntervalSeconds !== undefined) {
        next.pollIntervalSeconds = Math.max(10, Math.min(300, Number(body.pollIntervalSeconds) || 20));
      }
      if (body.lowBatteryThreshold !== undefined) {
        next.lowBatteryThreshold = Math.max(5, Math.min(50, Number(body.lowBatteryThreshold) || 20));
      }
      if (body.criticalBatteryThreshold !== undefined) {
        next.criticalBatteryThreshold = Math.max(
          5,
          Math.min(next.lowBatteryThreshold - 1, Number(body.criticalBatteryThreshold) || 10)
        );
      }
      if (body.baselineRuntimeHours !== undefined) {
        next.baselineRuntimeHours = Math.max(1, Math.min(20, Number(body.baselineRuntimeHours) || 4.5));
      }
      if (typeof body.notifyFullCharge === 'boolean') next.notifyFullCharge = body.notifyFullCharge;
      if (typeof body.notifyConnection === 'boolean') next.notifyConnection = body.notifyConnection;

      state.settings = next;
      saveState();
      schedulePolling();
      broadcastSnapshot();
      return sendJson(res, 200, { ok: true, snapshot: buildSnapshot() });
    }

    if (req.method === 'POST' && pathname === '/api/startup') {
      const body = await readBody(req);
      const enable = Boolean(body.enabled);
      await runPowerShell(enable ? STARTUP_INSTALL : STARTUP_UNINSTALL);
      broadcastSnapshot();
      return sendJson(res, 200, { ok: true, startupEnabled: isStartupEnabled() });
    }

    if (req.method === 'GET' && pathname === '/api/export') {
      const format = url.searchParams.get('format') || 'json';
      const slug = String(state.device?.name || 'bluetooth-audio')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'bluetooth-audio';
      if (format === 'csv') {
        const header = 'timestamp,connected,batteryPercent,batteryUpdatedAt,source\n';
        const rows = state.readings
          .map((r) => `${r.timestamp},${r.connected},${r.batteryPercent ?? ''},${r.batteryUpdatedAt ?? ''},${r.source ?? ''}`)
          .join('\n');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${slug}-history.csv"`,
        });
        return res.end(header + rows);
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${slug}-history.json"`,
      });
      return res.end(JSON.stringify(state, null, 2));
    }

    if (req.method === 'POST' && pathname === '/api/clear-history') {
      const body = await readBody(req);
      if (body.scope === 'diagnostics') {
        state.diagnostics = [];
      } else if (body.scope === 'readings') {
        state.readings = [];
        state.sessions = [];
        state.activeSession = null;
        state.alerts = [];
        state.notes = [];
      } else if (body.scope === 'alerts') {
        state.alerts = [];
      } else {
        return sendJson(res, 400, { error: 'Invalid clear scope.' });
      }
      saveState();
      broadcastSnapshot();
      return sendJson(res, 200, { ok: true, snapshot: buildSnapshot() });
    }

    if (req.method === 'GET') {
      return serveStatic(res, pathname);
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    console.error('Request error:', err);
    sendJson(res, 500, { error: err.message || 'Internal server error' });
  }
});

setInterval(() => {
  for (const res of sseClients) {
    try {
      res.write(': ping\n\n');
    } catch {
      sseClients.delete(res);
    }
  }
}, 25000);

server.listen(PORT, HOST, async () => {
  console.log(`\n  HopPods Care v2 Dashboard running at http://${HOST}:${PORT}`);
  console.log(`  Data store: ${DATA_FILE}\n`);
  await pollTelemetry(true);
  schedulePolling();
});
