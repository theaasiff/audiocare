// Universal Web Audio API Earbud & Headphone Diagnostics Suite
// Includes: Stereo L/R, 20Hz–18kHz Sweep + FFT/Wave Viz, Pink Noise Match,
// Bluetooth Latency Tap Test, Bass Rattle, Phase Check, Driver Balance, Mic Loopback & EQ Preview.

let audioCtx = null;
let masterGain = null;
let eqLow = null;
let eqMid = null;
let eqHigh = null;
let analyser = null;
let activeNodes = [];
let activeTimers = [];
let toneOsc = null;
let rafVisualizer = null;
let vizMode = 'wave';
let currentEqPreset = 'flat';
let lastMicBlobUrl = null;

// Latency tap test state
let latencyTimer = null;
let latencyActive = false;
let lastBeatTime = 0;
let latencySamples = [];

// Microphone state
let micStream = null;
let micCtx = null;
let micAnalyser = null;
let micRaf = null;
let micPeakDb = -60;
let mediaRecorder = null;
let micChunks = [];

const EQ_PRESETS = {
  flat:  { low: 0, mid: 0, high: 0 },
  warm:  { low: 4.5, mid: -1, high: -1.5 },
  vocal: { low: -2, mid: 4.5, high: 2 },
  bass:  { low: 7, mid: -0.5, high: 0.5 },
};

function getVolume() {
  const el = document.getElementById('masterVolume');
  return el ? Number(el.value) : 0.22;
}

function ensureAudioContext() {
  if (!audioCtx) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AudioContextClass();

    eqLow = audioCtx.createBiquadFilter();
    eqLow.type = 'lowshelf';
    eqLow.frequency.value = 180;

    eqMid = audioCtx.createBiquadFilter();
    eqMid.type = 'peaking';
    eqMid.frequency.value = 1400;
    eqMid.Q.value = 1.0;

    eqHigh = audioCtx.createBiquadFilter();
    eqHigh.type = 'highshelf';
    eqHigh.frequency.value = 5200;

    masterGain = audioCtx.createGain();
    masterGain.gain.value = getVolume();

    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.78;

    masterGain.connect(eqLow);
    eqLow.connect(eqMid);
    eqMid.connect(eqHigh);
    eqHigh.connect(analyser);
    analyser.connect(audioCtx.destination);
    applyEqPreset(currentEqPreset);
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume();
  }
  masterGain.gain.setTargetAtTime(getVolume(), audioCtx.currentTime, 0.02);
  return audioCtx;
}

function applyEqPreset(name) {
  currentEqPreset = EQ_PRESETS[name] ? name : 'flat';
  const p = EQ_PRESETS[currentEqPreset];
  if (eqLow && eqMid && eqHigh && audioCtx) {
    eqLow.gain.setTargetAtTime(p.low, audioCtx.currentTime, 0.04);
    eqMid.gain.setTargetAtTime(p.mid, audioCtx.currentTime, 0.04);
    eqHigh.gain.setTargetAtTime(p.high, audioCtx.currentTime, 0.04);
  }
}

function highlightPods(side) {
  const left = document.getElementById('podLeft');
  const right = document.getElementById('podRight');
  if (!left || !right) return;
  left.classList.toggle('active', side === 'left' || side === 'both');
  right.classList.toggle('active', side === 'right' || side === 'both');
}

function drawScopeGrid(ctx, w, h) {
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
  ctx.lineWidth = 1;
  for (let y = 1; y < 4; y++) {
    ctx.beginPath();
    ctx.moveTo(0, (h / 4) * y);
    ctx.lineTo(w, (h / 4) * y);
    ctx.stroke();
  }
  for (let x = 1; x < 8; x++) {
    ctx.beginPath();
    ctx.moveTo((w / 8) * x, 0);
    ctx.lineTo((w / 8) * x, h);
    ctx.stroke();
  }
}

function startVisualizer() {
  const canvas = document.getElementById('freqCanvas');
  if (!canvas || !analyser) return;
  const ctx = canvas.getContext('2d');
  const timeBuf = new Uint8Array(analyser.frequencyBinCount);
  const freqBuf = new Uint8Array(analyser.frequencyBinCount);

  if (rafVisualizer) cancelAnimationFrame(rafVisualizer);

  const draw = () => {
    rafVisualizer = requestAnimationFrame(draw);
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    drawScopeGrid(ctx, w, h);

    if (vizMode === 'fft') {
      analyser.getByteFrequencyData(freqBuf);
      const bars = 48;
      const step = Math.max(1, Math.floor((freqBuf.length * 0.65) / bars));
      const barW = (w - (bars - 1) * 2) / bars;
      ctx.fillStyle = '#22C55E';
      for (let i = 0; i < bars; i++) {
        const val = freqBuf[i * step] / 255;
        const barH = Math.max(3, val * (h - 10));
        const x = i * (barW + 2);
        const y = h - barH - 3;
        ctx.beginPath();
        ctx.roundRect ? ctx.roundRect(x, y, barW, barH, 2.5) : ctx.rect(x, y, barW, barH);
        ctx.fill();
      }
      return;
    }

    analyser.getByteTimeDomainData(timeBuf);
    ctx.strokeStyle = '#22C55E';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    const slice = w / timeBuf.length;
    let x = 0;
    for (let i = 0; i < timeBuf.length; i++) {
      const v = timeBuf[i] / 128.0;
      const y = (v * h) / 2;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      x += slice;
    }
    ctx.stroke();
  };
  draw();
}

function clearVisualizer() {
  if (rafVisualizer) {
    cancelAnimationFrame(rafVisualizer);
    rafVisualizer = null;
  }
  const canvas = document.getElementById('freqCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  drawScopeGrid(ctx, canvas.width, canvas.height);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(0, canvas.height / 2);
  ctx.lineTo(canvas.width, canvas.height / 2);
  ctx.stroke();
}

function stopLatencyTest() {
  latencyActive = false;
  if (latencyTimer) {
    clearInterval(latencyTimer);
    latencyTimer = null;
  }
  document.getElementById('beatOrb')?.classList.remove('flash');
  const startBtn = document.getElementById('latencyStartBtn');
  const tapBtn = document.getElementById('latencyTapBtn');
  const stopBtn = document.getElementById('latencyStopBtn');
  if (startBtn) startBtn.disabled = false;
  if (tapBtn) tapBtn.disabled = true;
  if (stopBtn) stopBtn.disabled = true;
}

export function isLatencyRunning() {
  return latencyActive;
}

export function triggerLatencyTap() {
  if (!latencyActive || lastBeatTime <= 0) return;
  const offset = performance.now() - lastBeatTime;
  if (offset < 0 || offset > 950) return;
  latencySamples.push(offset);
  if (latencySamples.length > 12) latencySamples.shift();

  const avg = latencySamples.reduce((a, b) => a + b, 0) / latencySamples.length;
  const variance =
    latencySamples.length > 1
      ? Math.sqrt(latencySamples.reduce((a, b) => a + Math.pow(b - avg, 2), 0) / latencySamples.length)
      : 0;

  const avgEl = document.getElementById('latencyAvgLabel');
  const detailEl = document.getElementById('latencyDetailLabel');
  if (avgEl) avgEl.textContent = `${Math.round(avg)} ms`;
  if (detailEl) {
    detailEl.textContent = `${latencySamples.length} tap(s) · Jitter ±${Math.round(variance)} ms (includes human reaction)`;
  }
}

export function stopAllAudio() {
  stopLatencyTest();
  for (const t of activeTimers) clearTimeout(t);
  activeTimers = [];

  for (const node of activeNodes) {
    try {
      if (typeof node.stop === 'function') node.stop();
    } catch { /* already stopped */ }
    try {
      node.disconnect();
    } catch { /* ignore */ }
  }
  activeNodes = [];
  toneOsc = null;

  const toggleToneBtn = document.getElementById('toggleToneBtn');
  if (toggleToneBtn) toggleToneBtn.textContent = 'Play Fixed Tone';

  highlightPods('none');
  clearVisualizer();
}

function playTone({ freq = 440, pan = 0, duration = 1.2, type = 'sine', delay = 0, gainScale = 1, onStart, onEnd }) {
  const ctx = ensureAudioContext();
  const startAt = ctx.currentTime + delay;
  const osc = ctx.createOscillator();
  const env = ctx.createGain();
  const panner = ctx.createStereoPanner();

  osc.type = type;
  osc.frequency.setValueAtTime(freq, startAt);
  panner.pan.setValueAtTime(pan, startAt);

  const peak = Math.min(0.95, Math.max(0.05, gainScale));
  env.gain.setValueAtTime(0.0001, startAt);
  env.gain.exponentialRampToValueAtTime(peak, startAt + 0.025);
  env.gain.setValueAtTime(peak, Math.max(startAt + 0.035, startAt + duration - 0.06));
  env.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);

  osc.connect(env);
  env.connect(panner);
  panner.connect(masterGain);

  osc.start(startAt);
  osc.stop(startAt + duration + 0.02);
  activeNodes.push(osc, env, panner);

  if (onStart) activeTimers.push(setTimeout(onStart, Math.max(0, delay * 1000)));
  if (onEnd) activeTimers.push(setTimeout(onEnd, Math.max(0, (delay + duration) * 1000)));
}

function createPinkNoiseBuffer(ctx, seconds = 2.5) {
  const size = Math.floor(ctx.sampleRate * seconds);
  const buffer = ctx.createBuffer(1, size, ctx.sampleRate);
  const out = buffer.getChannelData(0);
  // Paul Kellet refined pink noise filter
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < size; i++) {
    const white = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.96900 * b2 + white * 0.1538520;
    b3 = 0.86650 * b3 + white * 0.3104856;
    b4 = 0.55000 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.0168980;
    out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
    b6 = white * 0.115926;
  }
  return buffer;
}

function playPinkNoise({ pan = 0, duration = 2.2, delay = 0, onStart, onEnd }) {
  const ctx = ensureAudioContext();
  const startAt = ctx.currentTime + delay;
  const src = ctx.createBufferSource();
  src.buffer = createPinkNoiseBuffer(ctx, Math.max(2, duration));
  src.loop = true;

  const env = ctx.createGain();
  const panner = ctx.createStereoPanner();
  panner.pan.setValueAtTime(pan, startAt);

  env.gain.setValueAtTime(0.0001, startAt);
  env.gain.exponentialRampToValueAtTime(0.95, startAt + 0.08);
  env.gain.setValueAtTime(0.95, Math.max(startAt + 0.12, startAt + duration - 0.1));
  env.gain.exponentialRampToValueAtTime(0.0001, startAt + duration);

  src.connect(env);
  env.connect(panner);
  panner.connect(masterGain);

  src.start(startAt);
  src.stop(startAt + duration + 0.05);
  activeNodes.push(src, env, panner);

  if (onStart) activeTimers.push(setTimeout(onStart, Math.max(0, delay * 1000)));
  if (onEnd) activeTimers.push(setTimeout(onEnd, Math.max(0, (delay + duration) * 1000)));
}

function bandName(freq) {
  if (freq < 60) return 'Sub-Bass';
  if (freq < 250) return 'Bass';
  if (freq < 600) return 'Low-Mid';
  if (freq < 2000) return 'Vocal Midrange';
  if (freq < 6000) return 'Presence / Clarity';
  if (freq < 12000) return 'Treble / Brilliance';
  return 'Upper Air';
}

function updateFreqLabels(freq) {
  const valEl = document.getElementById('freqValueLabel');
  const bandEl = document.getElementById('freqBandLabel');
  if (valEl) valEl.textContent = freq >= 1000 ? `${(freq / 1000).toFixed(freq % 1000 === 0 ? 0 : 2)} kHz` : `${Math.round(freq)} Hz`;
  if (bandEl) bandEl.textContent = `· ${bandName(freq)}`;
}

function playPhaseTone(outOfPhase) {
  stopAllAudio();
  const ctx = ensureAudioContext();
  const duration = 2.6;
  const now = ctx.currentTime;

  const osc = ctx.createOscillator();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(320, now);

  const osc2 = ctx.createOscillator();
  osc2.type = 'triangle';
  osc2.frequency.setValueAtTime(160, now);

  const envL = ctx.createGain();
  const envR = ctx.createGain();
  const merger = ctx.createChannelMerger(2);

  envL.gain.setValueAtTime(0.0001, now);
  envL.gain.exponentialRampToValueAtTime(0.65, now + 0.05);
  envL.gain.setValueAtTime(0.65, now + duration - 0.12);
  envL.gain.exponentialRampToValueAtTime(0.0001, now + duration);

  const sign = outOfPhase ? -0.65 : 0.65;
  envR.gain.setValueAtTime(0.0001 * (outOfPhase ? -1 : 1), now);
  envR.gain.linearRampToValueAtTime(sign, now + 0.05);
  envR.gain.setValueAtTime(sign, now + duration - 0.12);
  envR.gain.linearRampToValueAtTime(0.0001, now + duration);

  osc.connect(envL);
  osc2.connect(envL);
  osc.connect(envR);
  osc2.connect(envR);

  envL.connect(merger, 0, 0);
  envR.connect(merger, 0, 1);
  merger.connect(masterGain);

  osc.start(now);
  osc2.start(now);
  osc.stop(now + duration + 0.03);
  osc2.stop(now + duration + 0.03);

  activeNodes.push(osc, osc2, envL, envR, merger);
  highlightPods('both');
  startVisualizer();

  activeTimers.push(setTimeout(() => {
    highlightPods('none');
    clearVisualizer();
  }, duration * 1000));
}

async function populateMicDevices() {
  const select = document.getElementById('micSelect');
  if (!select || !navigator.mediaDevices?.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const mics = devices.filter((d) => d.kind === 'audioinput');
    const prev = select.value;
    select.innerHTML = '<option value="">Default Microphone</option>';
    for (const m of mics) {
      const opt = document.createElement('option');
      opt.value = m.deviceId;
      opt.textContent = m.label || `Microphone (${m.deviceId.slice(0, 8)})`;
      if (m.label && /headset|hands-free|earbud|airpod|buds|pods|headphone|bluetooth/i.test(m.label)) {
        opt.textContent = `• ${m.label}`;
      }
      select.appendChild(opt);
    }
    if (prev) select.value = prev;
  } catch { /* ignore */ }
}

function stopMic() {
  if (mediaRecorder && mediaRecorder.state === 'recording') {
    mediaRecorder.stop();
  }
  if (micRaf) {
    cancelAnimationFrame(micRaf);
    micRaf = null;
  }
  if (micStream) {
    micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
  }
  if (micCtx) {
    micCtx.close().catch(() => {});
    micCtx = null;
  }
  micAnalyser = null;
  const fill = document.getElementById('micMeterFill');
  if (fill) fill.style.width = '0%';
  const stopBtn = document.getElementById('micStopBtn');
  if (stopBtn) stopBtn.disabled = true;
}

async function startMicMeter(onToast) {
  stopMic();
  if (!navigator.mediaDevices?.getUserMedia) {
    onToast('Microphone API is unavailable in this browser.');
    return false;
  }
  const select = document.getElementById('micSelect');
  const deviceId = select?.value || undefined;
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: deviceId ? { deviceId: { exact: deviceId } } : true,
    });
    await populateMicDevices();

    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    micCtx = new AudioContextClass();
    const src = micCtx.createMediaStreamSource(micStream);
    micAnalyser = micCtx.createAnalyser();
    micAnalyser.fftSize = 1024;
    src.connect(micAnalyser);

    micPeakDb = -60;
    const data = new Float32Array(micAnalyser.fftSize);
    const fill = document.getElementById('micMeterFill');
    const lvlEl = document.getElementById('micLevelLabel');
    const peakEl = document.getElementById('micPeakLabel');
    const stopBtn = document.getElementById('micStopBtn');
    if (stopBtn) stopBtn.disabled = false;

    const tick = () => {
      if (!micAnalyser) return;
      micRaf = requestAnimationFrame(tick);
      micAnalyser.getFloatTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / data.length);
      const db = rms > 0.00001 ? Math.max(-60, 20 * Math.log10(rms)) : -60;
      if (db > micPeakDb) micPeakDb = db;
      const pct = Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
      if (fill) fill.style.width = `${pct.toFixed(1)}%`;
      if (lvlEl) lvlEl.textContent = `${db.toFixed(1)} dB`;
      if (peakEl) peakEl.textContent = `Peak: ${micPeakDb.toFixed(1)} dB`;
    };
    tick();
    return true;
  } catch (err) {
    onToast(`Could not access microphone: ${err.message}`);
    return false;
  }
}

export function runStereoAutoTest() {
  stopAllAudio();
  startVisualizer();
  playTone({ freq: 440, pan: -1, duration: 0.65, delay: 0, onStart: () => highlightPods('left') });
  playTone({ freq: 554.37, pan: 1, duration: 0.65, delay: 0.8, onStart: () => highlightPods('right') });
  playTone({ freq: 440, pan: -1, duration: 0.65, delay: 1.6, onStart: () => highlightPods('left') });
  playTone({ freq: 659.25, pan: 1, duration: 0.65, delay: 2.4, onStart: () => highlightPods('right') });
  playTone({ freq: 523.25, pan: 0, duration: 0.9, delay: 3.2, onStart: () => highlightPods('both'), onEnd: () => { highlightPods('none'); clearVisualizer(); } });
}

export function runBassQuickTest() {
  stopAllAudio();
  startVisualizer();
  const steps = [38, 52, 68, 82];
  steps.forEach((f, idx) => {
    playTone({ freq: f, duration: 0.5, delay: idx * 0.68, gainScale: 0.84, onStart: () => highlightPods('both') });
  });
  activeTimers.push(setTimeout(() => { highlightPods('none'); clearVisualizer(); }, steps.length * 680 + 200));
}

export function runClarityQuickTest() {
  stopAllAudio();
  startVisualizer();
  playPinkNoise({ pan: -1, duration: 1.3, delay: 0, onStart: () => highlightPods('left') });
  playPinkNoise({ pan: 1, duration: 1.3, delay: 1.45, onStart: () => highlightPods('right') });
  playPinkNoise({ pan: 0, duration: 1.6, delay: 2.9, onStart: () => highlightPods('both'), onEnd: () => { highlightPods('none'); clearVisualizer(); } });
}

export function initDiagnostics({ onRecordResult, onToast }) {
  clearVisualizer();
  populateMicDevices();

  // Safety volume slider
  const masterVol = document.getElementById('masterVolume');
  const masterVolLabel = document.getElementById('masterVolumeLabel');
  if (masterVol && masterVolLabel) {
    const sync = () => {
      const pct = Math.round((Number(masterVol.value) / 0.65) * 100);
      masterVolLabel.textContent = `${pct}%`;
      if (masterGain && audioCtx) {
        masterGain.gain.setTargetAtTime(Number(masterVol.value), audioCtx.currentTime, 0.02);
      }
    };
    masterVol.addEventListener('input', sync);
    sync();
  }

  // EQ preset buttons
  document.querySelectorAll('.eq-strip .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.eq-strip .seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      applyEqPreset(btn.dataset.eq);
      onToast(`Preset: ${btn.textContent}`);
    });
  });

  // Visualizer mode toggle
  document.querySelectorAll('.viz-toggle .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.viz-toggle .seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      vizMode = btn.dataset.viz === 'fft' ? 'fft' : 'wave';
    });
  });

  document.getElementById('stopAudioBtn')?.addEventListener('click', () => {
    stopAllAudio();
    stopMic();
    onToast('All diagnostic audio stopped.');
  });

  // 1. Stereo L/R
  document.getElementById('playLeftBtn')?.addEventListener('click', () => {
    stopAllAudio();
    startVisualizer();
    playTone({ freq: 523.25, pan: -1, duration: 1.0, onStart: () => highlightPods('left'), onEnd: () => { highlightPods('none'); clearVisualizer(); } });
    playTone({ freq: 659.25, pan: -1, duration: 0.7, delay: 0.25 });
  });
  document.getElementById('playRightBtn')?.addEventListener('click', () => {
    stopAllAudio();
    startVisualizer();
    playTone({ freq: 523.25, pan: 1, duration: 1.0, onStart: () => highlightPods('right'), onEnd: () => { highlightPods('none'); clearVisualizer(); } });
    playTone({ freq: 659.25, pan: 1, duration: 0.7, delay: 0.25 });
  });
  document.getElementById('playCenterBtn')?.addEventListener('click', () => {
    stopAllAudio();
    startVisualizer();
    playTone({ freq: 440, pan: 0, duration: 1.1, onStart: () => highlightPods('both'), onEnd: () => { highlightPods('none'); clearVisualizer(); } });
  });
  document.getElementById('playAltStereoBtn')?.addEventListener('click', runStereoAutoTest);

  // 2. Frequency Sweep
  const freqSlider = document.getElementById('freqSlider');
  freqSlider?.addEventListener('input', () => {
    const f = Number(freqSlider.value);
    updateFreqLabels(f);
    if (toneOsc && audioCtx) toneOsc.frequency.setTargetAtTime(f, audioCtx.currentTime, 0.02);
  });

  document.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const f = Number(btn.dataset.freq);
      if (freqSlider) freqSlider.value = String(f);
      updateFreqLabels(f);
      if (toneOsc && audioCtx) toneOsc.frequency.setTargetAtTime(f, audioCtx.currentTime, 0.02);
    });
  });

  const toggleToneBtn = document.getElementById('toggleToneBtn');
  toggleToneBtn?.addEventListener('click', () => {
    if (toneOsc) {
      stopAllAudio();
      return;
    }
    stopAllAudio();
    const ctx = ensureAudioContext();
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = Number(freqSlider?.value || 1000);
    osc.connect(masterGain);
    osc.start();
    toneOsc = osc;
    activeNodes.push(osc);
    toggleToneBtn.textContent = 'Stop Tone';
    startVisualizer();
    highlightPods('both');
  });

  document.getElementById('runSweepBtn')?.addEventListener('click', () => {
    stopAllAudio();
    const ctx = ensureAudioContext();
    const duration = 10;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(20, now);
    osc.frequency.exponentialRampToValueAtTime(18000, now + duration);
    env.gain.setValueAtTime(0.001, now);
    env.gain.exponentialRampToValueAtTime(0.7, now + 0.15);
    env.gain.setValueAtTime(0.7, now + duration - 0.25);
    env.gain.exponentialRampToValueAtTime(0.001, now + duration);

    osc.connect(env);
    env.connect(masterGain);
    osc.start(now);
    osc.stop(now + duration + 0.05);
    activeNodes.push(osc, env);
    highlightPods('both');
    startVisualizer();

    const started = performance.now();
    const updateSweepUi = () => {
      const elapsed = (performance.now() - started) / 1000;
      if (elapsed >= duration || activeNodes.length === 0) {
        highlightPods('none');
        clearVisualizer();
        return;
      }
      const freq = 20 * Math.pow(18000 / 20, elapsed / duration);
      if (freqSlider) freqSlider.value = String(Math.round(freq));
      updateFreqLabels(freq);
      activeTimers.push(setTimeout(updateSweepUi, 90));
    };
    updateSweepUi();
  });

  // 3. Pink Noise Match
  document.getElementById('pinkLeftBtn')?.addEventListener('click', () => {
    stopAllAudio();
    startVisualizer();
    playPinkNoise({ pan: -1, duration: 2.5, onStart: () => highlightPods('left'), onEnd: () => { highlightPods('none'); clearVisualizer(); } });
  });
  document.getElementById('pinkRightBtn')?.addEventListener('click', () => {
    stopAllAudio();
    startVisualizer();
    playPinkNoise({ pan: 1, duration: 2.5, onStart: () => highlightPods('right'), onEnd: () => { highlightPods('none'); clearVisualizer(); } });
  });
  document.getElementById('pinkStereoBtn')?.addEventListener('click', () => {
    stopAllAudio();
    startVisualizer();
    playPinkNoise({ pan: 0, duration: 2.8, onStart: () => highlightPods('both'), onEnd: () => { highlightPods('none'); clearVisualizer(); } });
  });
  document.getElementById('pinkSwapBtn')?.addEventListener('click', () => {
    stopAllAudio();
    startVisualizer();
    playPinkNoise({ pan: -1, duration: 1.4, delay: 0, onStart: () => highlightPods('left') });
    playPinkNoise({ pan: 1, duration: 1.4, delay: 1.55, onStart: () => highlightPods('right') });
    playPinkNoise({ pan: -1, duration: 1.4, delay: 3.1, onStart: () => highlightPods('left') });
    playPinkNoise({ pan: 1, duration: 1.4, delay: 4.65, onStart: () => highlightPods('right'), onEnd: () => { highlightPods('none'); clearVisualizer(); } });
  });

  // 4. Latency Tap Test
  document.getElementById('latencyStartBtn')?.addEventListener('click', () => {
    stopAllAudio();
    ensureAudioContext();
    latencySamples = [];
    latencyActive = true;
    document.getElementById('latencyStartBtn').disabled = true;
    document.getElementById('latencyTapBtn').disabled = false;
    document.getElementById('latencyStopBtn').disabled = false;
    document.getElementById('latencyAvgLabel').textContent = 'Listening…';
    document.getElementById('latencyDetailLabel').textContent = 'Tap button or press Space on each click';

    const fireBeat = () => {
      if (!latencyActive) return;
      lastBeatTime = performance.now();
      const orb = document.getElementById('beatOrb');
      orb?.classList.add('flash');
      setTimeout(() => orb?.classList.remove('flash'), 140);
      playTone({ freq: 880, pan: 0, duration: 0.08, type: 'triangle', gainScale: 0.85 });
    };
    fireBeat();
    latencyTimer = setInterval(fireBeat, 1100);
  });

  document.getElementById('latencyTapBtn')?.addEventListener('click', triggerLatencyTap);
  document.getElementById('latencyStopBtn')?.addEventListener('click', stopLatencyTest);

  // 5. Bass Rattle
  document.getElementById('bass38Btn')?.addEventListener('click', () => {
    stopAllAudio();
    startVisualizer();
    for (let i = 0; i < 4; i++) {
      playTone({ freq: 38, duration: 0.45, delay: i * 0.65, gainScale: 0.85, onStart: () => highlightPods('both') });
    }
    activeTimers.push(setTimeout(() => { highlightPods('none'); clearVisualizer(); }, 2700));
  });
  document.getElementById('bass60Btn')?.addEventListener('click', () => {
    stopAllAudio();
    startVisualizer();
    for (let i = 0; i < 4; i++) {
      playTone({ freq: 60, duration: 0.42, delay: i * 0.6, gainScale: 0.85, onStart: () => highlightPods('both') });
    }
    activeTimers.push(setTimeout(() => { highlightPods('none'); clearVisualizer(); }, 2500));
  });
  document.getElementById('bassSequenceBtn')?.addEventListener('click', () => {
    stopAllAudio();
    startVisualizer();
    const steps = [35, 45, 55, 65, 75, 85];
    steps.forEach((f, idx) => {
      playTone({ freq: f, duration: 0.55, delay: idx * 0.72, gainScale: 0.82, onStart: () => highlightPods('both') });
    });
    activeTimers.push(setTimeout(() => { highlightPods('none'); clearVisualizer(); }, steps.length * 720 + 200));
  });

  // 6. Phase Check
  document.getElementById('phaseInBtn')?.addEventListener('click', () => playPhaseTone(false));
  document.getElementById('phaseOutBtn')?.addEventListener('click', () => playPhaseTone(true));

  // 7. Driver Balance
  const balanceSlider = document.getElementById('balanceSlider');
  const balanceLabel = document.getElementById('balanceLabel');
  const syncBalance = () => {
    const v = Number(balanceSlider?.value || 0);
    if (!balanceLabel) return;
    if (Math.abs(v) < 0.02) balanceLabel.textContent = 'Center (0)';
    else if (v < 0) balanceLabel.textContent = `Left ${Math.round(Math.abs(v) * 100)}%`;
    else balanceLabel.textContent = `Right ${Math.round(v * 100)}%`;
  };
  balanceSlider?.addEventListener('input', syncBalance);
  document.getElementById('balanceResetBtn')?.addEventListener('click', () => {
    if (balanceSlider) balanceSlider.value = '0';
    syncBalance();
  });
  document.getElementById('balanceTestBtn')?.addEventListener('click', () => {
    stopAllAudio();
    startVisualizer();
    const pan = Number(balanceSlider?.value || 0);
    playTone({ freq: 660, pan, duration: 1.8, onStart: () => highlightPods('both'), onEnd: () => { highlightPods('none'); clearVisualizer(); } });
  });

  // 8. Mic Check
  document.getElementById('micStartBtn')?.addEventListener('click', () => startMicMeter(onToast));
  document.getElementById('micStopBtn')?.addEventListener('click', () => stopMic());
  document.getElementById('micRecordBtn')?.addEventListener('click', async () => {
    const ok = await startMicMeter(onToast);
    if (!ok || !micStream) return;
    try {
      micChunks = [];
      mediaRecorder = new MediaRecorder(micStream);
      mediaRecorder.ondataavailable = (e) => { if (e.data.size > 0) micChunks.push(e.data); };
      mediaRecorder.onstop = () => {
        if (!micChunks.length) return;
        const blob = new Blob(micChunks, { type: mediaRecorder.mimeType || 'audio/webm' });
        const player = document.getElementById('micPlayback');
        if (player) {
          if (lastMicBlobUrl) {
            try { URL.revokeObjectURL(lastMicBlobUrl); } catch { /* ignore */ }
          }
          lastMicBlobUrl = URL.createObjectURL(blob);
          player.src = lastMicBlobUrl;
          player.classList.remove('hidden');
        }
        onToast('5-second mic clip ready for playback.');
      };
      mediaRecorder.start();
      onToast('Recording 5 seconds of microphone audio…');
      setTimeout(() => {
        if (mediaRecorder && mediaRecorder.state === 'recording') stopMic();
      }, 5000);
    } catch (err) {
      onToast(`Recording failed: ${err.message}`);
    }
  });

  const testNames = {
    'stereo-lr': 'Left / Right Stereo Isolation',
    'frequency-sweep': 'Frequency Sweep (20 Hz – 20 kHz)',
    'pink-noise': 'Pink Noise Channel Match',
    'latency-sync': 'Bluetooth Latency Tap Test',
    'bass-rattle': 'Bass Rattle & Driver Buzz',
    'phase-check': 'Phase & Polarity Alignment',
    'driver-balance': 'Driver Volume Balance',
    'mic-check': 'Microphone Clarity & Loopback',
  };

  document.querySelectorAll('[data-record]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const testId = btn.dataset.record;
      const result = btn.dataset.result;
      const extra = {};
      let note = '';
      if (testId === 'driver-balance') {
        extra.balance = Number(balanceSlider?.value || 0);
        if (Math.abs(extra.balance) >= 0.05) {
          note = `Offset: ${extra.balance < 0 ? 'Left' : 'Right'} ${Math.round(Math.abs(extra.balance) * 100)}%`;
        }
      }
      if (testId === 'mic-check' && micPeakDb > -59) {
        extra.peakDb = Number(micPeakDb.toFixed(1));
        note = `Peak ${extra.peakDb} dB`;
      }
      if (testId === 'latency-sync' && latencySamples.length > 0) {
        const avg = Math.round(latencySamples.reduce((a, b) => a + b, 0) / latencySamples.length);
        extra.avgLatencyMs = avg;
        extra.samples = latencySamples.length;
        note = `Avg ${avg} ms (${latencySamples.length} taps)`;
      }
      onRecordResult({
        testId,
        testName: testNames[testId] || testId,
        result,
        note,
        metadata: Object.keys(extra).length ? extra : null,
      });
    });
  });
}
