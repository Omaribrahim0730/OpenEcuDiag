/*
 * OpenECU Diag — All Parameters Explorer & Pro Multi-Channel Graph (Live + Saved Logs)
 * Decodes all 50+ Bosch ME7.9.7 parameters + all undecoded raw bytes b[0..118] on the fly.
 * Supports single-tap graph, multi-select Overlay / Stacked lanes, pinch/drag X-axis,
 * crosshair inspection, # FUEL markers, and auto-cinema full-screen Landscape mode.
 */
(function () {
  'use strict';

  const TRACE_COLORS = ['#60a5fa', '#34c77b', '#e5a93c', '#e05d5d', '#a78bfa', '#38bdf8', '#f472b6', '#fb923c'];

  // Bytes already covered by decoded parameters (remaining bytes 0..118 appear under "Undecoded Bytes")
  const DECODED_BYTE_SET = new Set([
    0,1,2,3,4,5,6, 19,20,21,22,23,26,
    31,32,33,34,35,36,37,38,39,40,41,
    46,47, 52,53,54,55,56,57,58,59,60,61,64,
    66,69,70,71,72,73,74,75,76,
    79,81,82,85,88,89,90,91,94,96,97,
    99,100,101,103,104,105
  ]);

  function getCalOpts() {
    if (typeof window.getMapOpts === 'function') return window.getMapOpts();
    return { dead: 0.70, full: 11.5 };
  }

  function hexToBytes(hex) {
    const n = Math.min(119, hex.length >> 1);
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16) || 0;
    return out;
  }

  function s16(hi, lo) { const v = (hi << 8) | lo; return v >= 32768 ? v - 65536 : v; }
  function s8(v) { return v >= 128 ? v - 256 : v; }

  // Parameter catalog: each extracts value from { b: Uint8Array|null, gen: array|null }
  const PARAMS = [
    // --- Fuel & O2 ---
    { id:'stft',     cat:'Fuel & O2', name:'Short-Term Fuel Trim (STFT)', unit:'%', dec:1,
      get: r => r.b ? (r.b[79] - 128) / 1.28 : r.gen[10] },
    { id:'ltft',     cat:'Fuel & O2', name:'Long-Term Fuel Trim (LTFT)', unit:'%', dec:1,
      get: r => r.b ? (r.b[85] - 128) / 1.28 : r.gen[11] },
    { id:'rka',      cat:'Fuel & O2', name:'Idle Additive Adaptation (rka)', unit:'cnt', dec:0,
      get: r => r.b ? s16(r.b[88], r.b[89]) : r.gen[12] },
    { id:'rka_pct',  cat:'Fuel & O2', name:'Load-Scaled rka Trim', unit:'%', dec:2,
      get: r => { const rka = r.b ? s16(r.b[88], r.b[89]) : r.gen[12]; const ld = Math.max(10, r.b ? r.b[91] : r.gen[7]); return (rka * 2.34375) / ld; } },
    { id:'tot_trim', cat:'Fuel & O2', name:'Total Effective Trim (STFT+LTFT+rka)', unit:'%', dec:1,
      get: r => {
        const st = r.b ? (r.b[79] - 128) / 1.28 : r.gen[10];
        const lt = r.b ? (r.b[85] - 128) / 1.28 : r.gen[11];
        const rka = r.b ? s16(r.b[88], r.b[89]) : r.gen[12];
        const ld = Math.max(10, r.b ? r.b[91] : r.gen[7]);
        return st + lt + (rka * 2.34375) / ld;
      } },
    { id:'o2_1',     cat:'Fuel & O2', name:'Upstream O2 Sensor (B1S1)', unit:'V', dec:2,
      get: r => r.b ? r.b[81] * 0.02 : r.gen[13] },
    { id:'o2_2',     cat:'Fuel & O2', name:'Downstream O2 Sensor (B1S2)', unit:'V', dec:2,
      get: r => r.b ? r.b[82] * 0.02 : 0 },
    { id:'inj_ms',   cat:'Fuel & O2', name:'Est. Petrol Injection Time', unit:'ms', dec:2,
      get: r => {
        const dfco = r.b ? !!(r.b[21] & 8) : false;
        const ld = r.b ? r.b[91] : r.gen[7];
        if (dfco || ld <= 0) return 0;
        const o = getCalOpts();
        const st = r.b ? (r.b[79] - 128) / 1.28 : r.gen[10];
        const lt = r.b ? (r.b[85] - 128) / 1.28 : r.gen[11];
        return Math.max(o.dead, o.dead + (ld / 100) * o.full * (1 + (st + lt) / 100));
      } },
    { id:'evap_flow',cat:'Fuel & O2', name:'EVAP Canister Purge Flow', unit:'', dec:0,
      get: r => r.b ? r.b[94] : r.gen[17] },
    { id:'evap_duty',cat:'Fuel & O2', name:'EVAP Purge Valve Duty', unit:'', dec:0,
      get: r => r.b ? r.b[96] : 0 },
    { id:'evap_conc',cat:'Fuel & O2', name:'EVAP Vapor Fuel Comp (b[97])', unit:'', dec:0,
      get: r => r.b ? s8(r.b[97]) : 0 },

    // --- Air & Load ---
    { id:'rpm',      cat:'Air & Load', name:'Engine Speed (RPM)', unit:'RPM', dec:0,
      get: r => r.b ? ((r.b[32] << 8) | r.b[33]) / 4 : r.gen[4] },
    { id:'idle_tgt', cat:'Air & Load', name:'Target Stationary Idle RPM', unit:'RPM', dec:0,
      get: r => r.b ? r.b[35] * 10 : 750 },
    { id:'roll_tgt', cat:'Air & Load', name:'Active / Rolling Idle Target', unit:'RPM', dec:0,
      get: r => r.b ? r.b[34] * 10 : 750 },
    { id:'map',      cat:'Air & Load', name:'Intake Manifold Pressure (MAP)', unit:'kPa', dec:0,
      get: r => r.b ? r.b[52] : r.gen[5] },
    { id:'maf',      cat:'Air & Load', name:'Calculated Air Mass Flow (MAF)', unit:'kg/h', dec:1,
      get: r => r.b ? ((r.b[46] << 8) | r.b[47]) / 10 : r.gen[6] },
    { id:'load',     cat:'Air & Load', name:'Relative Engine Load (rl)', unit:'%', dec:0,
      get: r => r.b ? r.b[91] : r.gen[7] },
    { id:'trq_64',   cat:'Air & Load', name:'Indicated Torque / Charge (b[64])', unit:'', dec:0,
      get: r => r.b ? r.b[64] : 0 },
    { id:'vss',      cat:'Air & Load', name:'Vehicle Speed (VSS)', unit:'km/h', dec:0,
      get: r => r.b ? r.b[36] : r.gen[16] },
    { id:'accel',    cat:'Air & Load', name:'Vehicle Acceleration (b[37])', unit:'', dec:0,
      get: r => r.b ? s8(r.b[37]) : 0 },

    // --- Ignition & Knock ---
    { id:'ign',      cat:'Ignition & Knock', name:'Ignition Timing Advance', unit:'°', dec:1,
      get: r => r.b ? (r.b[66] - 128) * 0.5 : r.gen[14] },
    { id:'kr1',      cat:'Ignition & Knock', name:'Knock Retard — Cylinder 1', unit:'°', dec:2,
      get: r => r.b ? r.b[73] * 0.75 : r.gen[18] },
    { id:'kr2',      cat:'Ignition & Knock', name:'Knock Retard — Cylinder 2', unit:'°', dec:2,
      get: r => r.b ? r.b[74] * 0.75 : r.gen[19] },
    { id:'kr3',      cat:'Ignition & Knock', name:'Knock Retard — Cylinder 3', unit:'°', dec:2,
      get: r => r.b ? r.b[75] * 0.75 : r.gen[20] },
    { id:'kr4',      cat:'Ignition & Knock', name:'Knock Retard — Cylinder 4', unit:'°', dec:2,
      get: r => r.b ? r.b[76] * 0.75 : r.gen[21] },
    { id:'kn_a',     cat:'Ignition & Knock', name:'Knock Noise Reference A', unit:'', dec:0,
      get: r => r.b ? ((r.b[69] << 8) | r.b[70]) : 0 },
    { id:'kn_b',     cat:'Ignition & Knock', name:'Knock Noise Reference B', unit:'', dec:0,
      get: r => r.b ? ((r.b[71] << 8) | r.b[72]) : 0 },

    // --- Throttle & Pedal ---
    { id:'app',      cat:'Throttle & Pedal', name:'Accelerator Pedal (APP)', unit:'%', dec:1,
      get: r => r.b ? r.b[55] / 2.55 : 0 },
    { id:'app1_v',   cat:'Throttle & Pedal', name:'Pedal Sensor 1 Voltage', unit:'V', dec:2,
      get: r => r.b ? r.b[53] * (5 / 256) : 0 },
    { id:'app2_v',   cat:'Throttle & Pedal', name:'Pedal Sensor 2 Voltage', unit:'V', dec:2,
      get: r => r.b ? r.b[54] * (5 / 256) : 0 },
    { id:'tps',      cat:'Throttle & Pedal', name:'Actual Throttle Position (TPS)', unit:'%', dec:1,
      get: r => r.b ? r.b[59] / 2.55 : r.gen[15] },
    { id:'tps_tgt',  cat:'Throttle & Pedal', name:'Target Throttle Position', unit:'%', dec:1,
      get: r => r.b ? r.b[58] / 2.55 : 0 },
    { id:'tps1_v',   cat:'Throttle & Pedal', name:'Throttle Sensor 1 Voltage', unit:'V', dec:2,
      get: r => r.b ? r.b[56] * (5 / 256) : 0 },
    { id:'tps2_v',   cat:'Throttle & Pedal', name:'Throttle Sensor 2 Voltage', unit:'V', dec:2,
      get: r => r.b ? r.b[57] * (5 / 256) : 0 },
    { id:'etc_pwm',  cat:'Throttle & Pedal', name:'ETC Throttle Actuator PWM', unit:'', dec:0,
      get: r => r.b ? r.b[60] : 0 },
    { id:'tba_flg',  cat:'Throttle & Pedal', name:'ETC / Idle Adaptation Flags', unit:'', dec:0,
      get: r => r.b ? r.b[61] : 0 },

    // --- Temps & System ---
    { id:'ect',      cat:'Temps & System', name:'Engine Coolant Temp (ECT)', unit:'°C', dec:0,
      get: r => r.b ? r.b[39] - 40 : r.gen[8] },
    { id:'ect_v',    cat:'Temps & System', name:'ECT Sensor Raw Voltage', unit:'V', dec:2,
      get: r => r.b ? r.b[38] * (5 / 256) : 0 },
    { id:'iat',      cat:'Temps & System', name:'Intake Air Temp (IAT)', unit:'°C', dec:0,
      get: r => r.b ? r.b[41] - 40 : r.gen[9] },
    { id:'iat_v',    cat:'Temps & System', name:'IAT Sensor Raw Voltage', unit:'V', dec:2,
      get: r => r.b ? r.b[40] * (5 / 256) : 0 },
    { id:'chg_t',    cat:'Temps & System', name:'Modeled Charge Temp (b[90])', unit:'°C', dec:1,
      get: r => r.b ? r.b[90] * 0.75 - 48 : 0 },
    { id:'batt',     cat:'Temps & System', name:'Battery Voltage', unit:'V', dec:2,
      get: r => r.b ? r.b[31] * 0.068 : 0 },
    { id:'odo',      cat:'Temps & System', name:'ECU Internal Odometer', unit:'km', dec:0,
      get: r => r.b ? ((r.b[99] << 16) | (r.b[100] << 8) | r.b[101]) : 0 },
    { id:'run_hrs',  cat:'Temps & System', name:'ECU Engine Run Time', unit:'hrs', dec:1,
      get: r => r.b ? (((r.b[103] << 16) | (r.b[104] << 8) | r.b[105]) / 60) : 0 },
    { id:'dtc_cnt',  cat:'Temps & System', name:'Stored DTC Count', unit:'', dec:0,
      get: r => r.b ? r.b[0] : 0 },

    // --- Status Flags ---
    { id:'f_fan',    cat:'Status Flags', name:'Radiator Cooling Fan', unit:'', dec:0, flag:true,
      get: r => r.b ? (r.b[19] & 1) : (r.gen[23] || 0) },
    { id:'f_gear',   cat:'Status Flags', name:'Clutch Released / In-Gear', unit:'', dec:0, flag:true,
      get: r => r.b ? ((r.b[20] & 0x80) ? 1 : 0) : 0 },
    { id:'f_idle',   cat:'Status Flags', name:'Idle Switch (Closed Throttle)', unit:'', dec:0, flag:true,
      get: r => r.b ? (r.b[21] & 1) : 0 },
    { id:'f_dfco',   cat:'Status Flags', name:'DFCO Overrun Fuel Cut', unit:'', dec:0, flag:true,
      get: r => r.b ? ((r.b[21] & 8) ? 1 : 0) : 0 },
    { id:'f_tipin',  cat:'Status Flags', name:'Tip-In Accel Enrichment', unit:'', dec:0, flag:true,
      get: r => r.b ? ((r.b[21] & 16) ? 1 : 0) : 0 },
    { id:'f_cl',     cat:'Status Flags', name:'Closed-Loop Lambda Control', unit:'', dec:0, flag:true,
      get: r => r.b ? (r.b[22] & 1) : (r.gen[22] || 0) },
    { id:'f_wot',    cat:'Status Flags', name:'WOT Full-Load Enrichment', unit:'', dec:0, flag:true,
      get: r => r.b ? ((r.b[22] & 16) ? 1 : 0) : 0 },
    { id:'f_armd',   cat:'Status Flags', name:'Torque Damping Flags (b[23])', unit:'', dec:0,
      get: r => r.b ? r.b[23] : 0 },
    { id:'f_stop',   cat:'Status Flags', name:'Engine Stopped (KOEO)', unit:'', dec:0, flag:true,
      get: r => r.b ? (r.b[26] & 1) : 0 }
  ];

  // Dynamically generate raw undecoded byte definitions b[0..118]
  const RAW_PARAMS = [];
  for (let i = 0; i < 119; i++) {
    if (DECODED_BYTE_SET.has(i)) continue;
    const idx = i;
    RAW_PARAMS.push({
      id: 'raw_' + idx,
      cat: 'Undecoded Raw Bytes',
      name: 'Raw Byte b[' + idx + ']',
      unit: '',
      dec: 0,
      rawIdx: idx,
      get: r => (r.b && idx < r.b.length) ? r.b[idx] : 0
    });
  }
  const ALL_PARAM_MAP = {};
  PARAMS.forEach(p => { ALL_PARAM_MAP[p.id] = p; });
  RAW_PARAMS.forEach(p => { ALL_PARAM_MAP[p.id] = p; });

  const PRESETS = [
    { name: 'Fuel & O2',      ids: ['stft', 'o2_1', 'evap_flow', 'load'] },
    { name: 'Knock & Pull',   ids: ['rpm', 'map', 'kr3', 'kr4', 'ign'] },
    { name: 'Throttle & Idle',ids: ['rpm', 'tps', 'app', 'map'] },
    { name: 'Cooling',        ids: ['ect', 'iat', 'f_fan', 'rpm'] }
  ];

  // Explorer State
  const st = {
    open: false,
    view: 'LIST',        // 'LIST' | 'GRAPH'
    source: 'LIVE',      // 'LIVE' | 'LOG'
    logName: '',
    rows: [],            // { seq, ts, fuel, b: Uint8Array|null, gen: array|null }
    liveEpoch: 0,
    liveLastSeq: 0,
    selected: new Set(), // checked ids in List view
    plotted: ['stft'],   // active channel ids in Graph view
    graphMode: 'OVERLAY',// 'OVERLAY' | 'STACKED'
    showConstRaw: false,
    paused: false,
    winSec: 60,          // 0 = ALL
    viewEndTs: 0,
    cursorSeq: null,
    geom: { padL: 48, padR: 16, padT: 14, padB: 22, tStart: 0, tEnd: 1 },
    pickerOpen: false,
    lastRenderListMs: 0
  };

  function getBridge() { return window.AndroidBridge; }
  function escH(s) { return String(s || '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c])); }
  function fmtVal(p, v) {
    if (v == null || !isFinite(v)) return '--';
    if (p.flag) return v ? 'ON' : 'OFF';
    const num = Number(v).toFixed(p.dec);
    if (p.rawIdx != null) return `${num} (0x${(v & 0xFF).toString(16).toUpperCase().padStart(2, '0')})`;
    return p.unit ? `${num} ${p.unit}` : num;
  }

  function parseCompactRows(arr, appendLive) {
    for (let i = 0; i < arr.length; i++) {
      const a = arr[i];
      if (appendLive && a[0] <= st.liveLastSeq) continue;
      if (appendLive) st.liveLastSeq = a[0];
      const hex = a[3] || '';
      st.rows.push({
        seq: a[0],
        ts: a[1],
        fuel: a[2] === 1 ? 'CNG' : 'Petrol',
        b: hex.length >= 212 ? hexToBytes(hex) : null,
        gen: hex.length >= 212 ? null : a
      });
    }
    if (appendLive && st.rows.length > 6000) st.rows.splice(0, st.rows.length - 6000);
  }

  function syncLiveData() {
    if (!st.open || st.source !== 'LIVE') return;
    try {
      const B = getBridge();
      const h = JSON.parse(B.getLiveTelemetry(st.liveLastSeq));
      if (h.epoch !== st.liveEpoch) {
        st.liveEpoch = h.epoch;
        st.rows = [];
        st.liveLastSeq = 0;
        const full = JSON.parse(B.getLiveTelemetry(0));
        parseCompactRows(full.frames || [], true);
      } else {
        parseCompactRows(h.frames || [], true);
      }
      updatePeekBanner();
      if (st.view === 'LIST') {
        const now = Date.now();
        if (now - st.lastRenderListMs > 450) { st.lastRenderListMs = now; renderParamValuesOnly(); }
      } else {
        drawGraph();
      }
    } catch (e) {}
  }

  function updatePeekBanner() {
    const el = document.getElementById('pxPeekBar');
    if (!el) return;
    if (st.source !== 'LIVE') { el.style.display = 'none'; return; }
    try {
      const s = JSON.parse(getBridge().getState());
      const active = (s.mode === 'LOGGING' || s.mode === 'LIVE_HUD');
      if (active) {
        el.style.display = 'flex';
        el.innerHTML = `<span style="font-size:11.5px;color:var(--txt2);"><b>${s.mode === 'LOGGING' ? 'Recording CSV' : 'Live Peek (No CSV)'}</b> · ${st.rows.length} frames · ${(s.hz||0).toFixed(1)} Hz</span>` +
          (s.mode === 'LIVE_HUD' ? `<button class="btn sm stop-active" onclick="window.setMode('IDLE')">Stop Peek</button>` : `<span class="pill grn">LOGGING</span>`);
      } else {
        el.style.display = 'flex';
        el.innerHTML = `<span style="font-size:11.5px;color:var(--txt2);">Stopped (${st.rows.length} buffered)</span>` +
          `<div class="row" style="gap:6px;"><button class="btn sm accent-tint" onclick="window.setMode('LIVE_HUD')">Live Peek (No CSV)</button><button class="btn sm start" onclick="window.setMode('LOGGING')">Start Log</button></div>`;
      }
    } catch (e) {}
  }

  function openLive() {
    st.open = true;
    st.source = 'LIVE';
    st.logName = '';
    st.view = 'LIST';
    st.paused = false;
    st.winSec = 60;
    st.cursorSeq = null;
    st.liveEpoch = -1;
    st.liveLastSeq = 0;
    st.rows = [];
    showOverlay();
    syncLiveData();
    renderListFull();
  }

  function openLog(filename) {
    st.open = true;
    st.source = 'LOG';
    st.logName = filename;
    st.view = 'LIST';
    st.paused = true;
    st.winSec = 0; // ALL by default for saved logs
    st.cursorSeq = null;
    st.rows = [];
    showOverlay();
    document.getElementById('pxTitle').textContent = filename;
    document.getElementById('pxListBody').innerHTML = '<div class="sub" style="padding:20px;text-align:center;">Loading 119-byte log frames...</div>';
    setTimeout(() => {
      try {
        const res = JSON.parse(getBridge().loadLogSeries(filename, 3500));
        if (res.error) {
          document.getElementById('pxListBody').innerHTML = `<div class="c-red" style="padding:14px;">${escH(res.error)}</div>`;
          return;
        }
        parseCompactRows(res.frames || [], false);
        if (st.rows.length) st.viewEndTs = st.rows[st.rows.length - 1].ts;
        document.getElementById('pxMeta').textContent = `${st.rows.length} / ${res.total} frames loaded` + (res.step > 1 ? ` (1:${res.step})` : ' (full 1:1)');
        renderListFull();
      } catch (e) {
        document.getElementById('pxListBody').innerHTML = `<div class="c-red" style="padding:14px;">Load error: ${escH(String(e))}</div>`;
      }
    }, 20);
  }

  function showOverlay() {
    const ov = document.getElementById('paramExplorer');
    ov.classList.add('open');
    ov.classList.remove('graph-open');
    document.getElementById('pxListView').style.display = 'block';
    document.getElementById('pxGraphView').style.display = 'none';
    document.getElementById('pxTitle').textContent = (st.source === 'LIVE') ? 'All Parameters (Live)' : st.logName;
    document.getElementById('pxMeta').textContent = (st.source === 'LIVE') ? 'Live 119-byte stream' : 'Saved log';
    updatePeekBanner();
    buildPresetBar();
  }

  function closeExplorer() {
    st.open = false;
    const ov = document.getElementById('paramExplorer');
    ov.classList.remove('open');
    ov.classList.remove('graph-open');
    document.body.classList.remove('cinema-land');
  }

  function backAction() {
    if (!st.open) return false;
    if (st.pickerOpen) { toggleChannelPicker(false); return true; }
    if (st.view === 'GRAPH') {
      st.view = 'LIST';
      document.getElementById('paramExplorer').classList.remove('graph-open');
      document.body.classList.remove('cinema-land');
      document.getElementById('pxGraphView').style.display = 'none';
      document.getElementById('pxListView').style.display = 'block';
      renderListFull();
      return true;
    }
    closeExplorer();
    return true;
  }

  function buildPresetBar() {
    const el = document.getElementById('pxPresets');
    if (!el) return;
    el.innerHTML = PRESETS.map((pr, idx) =>
      `<button class="pill" style="cursor:pointer;" onclick="window.ParamExplorer.openPreset(${idx})">${escH(pr.name)}</button>`
    ).join('');
  }

  function computeRangeStats(p) {
    if (!st.rows.length) return { latest: null, min: null, max: null, varies: false };
    const step = Math.max(1, Math.floor(st.rows.length / 400));
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < st.rows.length; i += step) {
      const v = p.get(st.rows[i]);
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    const last = p.get(st.rows[st.rows.length - 1]);
    if (last < mn) mn = last;
    if (last > mx) mx = last;
    return { latest: last, min: mn, max: mx, varies: (mx - mn) > 1e-6 };
  }

  function renderListFull() {
    const body = document.getElementById('pxListBody');
    if (!body) return;
    const q = (document.getElementById('pxSearch').value || '').trim().toLowerCase();
    const hasRaw = st.rows.length === 0 || st.rows.some(r => r.b != null);

    const groups = {};
    PARAMS.forEach(p => {
      if (q && !(p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q) || p.cat.toLowerCase().includes(q))) return;
      (groups[p.cat] = groups[p.cat] || []).push(p);
    });

    let html = '';
    Object.keys(groups).forEach(cat => {
      html += `<div class="px-cat">${escH(cat)}</div>`;
      groups[cat].forEach(p => {
        const s = computeRangeStats(p);
        const chk = st.selected.has(p.id);
        const rng = (s.min != null && st.rows.length > 1)
          ? `<div class="px-rng">${p.flag ? (s.varies ? 'OFF / ON' : fmtVal(p, s.min)) : (Number(s.min).toFixed(p.dec) + ' .. ' + Number(s.max).toFixed(p.dec))}</div>` : '';
        html += `<div class="px-row ${chk?'sel':''}">
          <div class="px-chk ${chk?'on':''}" onclick="event.stopPropagation();window.ParamExplorer.toggleSel('${p.id}')">${chk?'✓':''}</div>
          <div class="px-main" onclick="window.ParamExplorer.openGraphSingle('${p.id}')">
            <div class="px-name">${escH(p.name)}</div>
            ${rng}
          </div>
          <div id="pxv-${p.id}" class="px-val" onclick="window.ParamExplorer.openGraphSingle('${p.id}')">${fmtVal(p, s.latest)}</div>
        </div>`;
      });
    });

    // Undecoded Raw Bytes at the bottom (active/changing first, constant 00/FF behind toggle)
    if (hasRaw) {
      const activeRaw = [], constRaw = [];
      RAW_PARAMS.forEach(p => {
        if (q && !(p.name.toLowerCase().includes(q) || p.id.includes(q) || ('b[' + p.rawIdx + ']').includes(q))) return;
        const s = computeRangeStats(p);
        if (s.varies || st.rows.length === 0) activeRaw.push([p, s]);
        else constRaw.push([p, s]);
      });
      if (activeRaw.length || constRaw.length) {
        html += `<div class="px-cat" style="display:flex;justify-content:space-between;align-items:center;">
          <span>Undecoded Raw Bytes (${activeRaw.length} active)</span>
          ${constRaw.length ? `<button class="btn sm" style="padding:3px 7px;font-size:10.5px;" onclick="window.ParamExplorer.toggleConstRaw()">${st.showConstRaw ? 'Hide' : 'Show'} ${constRaw.length} constant</button>` : ''}
        </div>`;
        const showList = st.showConstRaw ? activeRaw.concat(constRaw) : activeRaw;
        if (!showList.length) {
          html += `<div class="sub" style="padding:8px 4px;">No varying undecoded bytes in this capture. Tap "Show ${constRaw.length} constant" to inspect all bytes.</div>`;
        }
        showList.forEach(([p, s]) => {
          const chk = st.selected.has(p.id);
          const rng = (s.min != null && st.rows.length > 1) ? `<div class="px-rng">dec ${s.min}..${s.max}</div>` : '';
          html += `<div class="px-row ${chk?'sel':''}">
            <div class="px-chk ${chk?'on':''}" onclick="event.stopPropagation();window.ParamExplorer.toggleSel('${p.id}')">${chk?'✓':''}</div>
            <div class="px-main" onclick="window.ParamExplorer.openGraphSingle('${p.id}')">
              <div class="px-name">${escH(p.name)}</div>
              ${rng}
            </div>
            <div id="pxv-${p.id}" class="px-val" onclick="window.ParamExplorer.openGraphSingle('${p.id}')">${fmtVal(p, s.latest)}</div>
          </div>`;
        });
      }
    }

    body.innerHTML = html || '<div class="sub" style="padding:20px;text-align:center;">No matching parameters.</div>';
    updateSelBar();
  }

  function renderParamValuesOnly() {
    if (!st.rows.length) return;
    const latest = st.rows[st.rows.length - 1];
    const all = PARAMS.concat(RAW_PARAMS);
    for (let i = 0; i < all.length; i++) {
      const p = all[i];
      const el = document.getElementById('pxv-' + p.id);
      if (el) el.textContent = fmtVal(p, p.get(latest));
    }
  }

  function toggleSel(id) {
    if (st.selected.has(id)) st.selected.delete(id);
    else {
      if (st.selected.size >= 6) { alert('Select up to 6 channels at once for best clarity.'); return; }
      st.selected.add(id);
    }
    renderListFull();
  }

  function updateSelBar() {
    const bar = document.getElementById('pxSelBar');
    if (!bar) return;
    if (st.selected.size > 0 && st.view === 'LIST') {
      bar.style.display = 'flex';
      document.getElementById('pxPlotBtn').textContent = `Plot Selected (${st.selected.size})`;
    } else {
      bar.style.display = 'none';
    }
  }

  function openGraph(ids) {
    st.plotted = ids.filter(id => ALL_PARAM_MAP[id]).slice(0, 6);
    if (!st.plotted.length) st.plotted = ['rpm'];
    st.view = 'GRAPH';
    st.cursorSeq = null;
    st.graphMode = (st.plotted.length > 1) ? st.graphMode : 'OVERLAY';
    if (st.source === 'LOG' && st.rows.length) {
      st.paused = true;
      st.winSec = 0;
      st.viewEndTs = st.rows[st.rows.length - 1].ts;
    } else {
      st.paused = false;
      st.winSec = 60;
    }
    document.getElementById('pxListView').style.display = 'none';
    document.getElementById('pxGraphView').style.display = 'flex';
    document.getElementById('paramExplorer').classList.add('graph-open');
    document.body.classList.add('cinema-land');
    document.getElementById('pxCursor').style.display = 'none';
    updateGraphModeBtns();
    updateGraphWinBtns();
    updateGraphPauseUi();
    renderGraphLegend();
    drawGraph();
  }

  function updateGraphModeBtns() {
    document.getElementById('pxModeOvl').className = (st.graphMode === 'OVERLAY' ? 'active' : '');
    document.getElementById('pxModeStk').className = (st.graphMode === 'STACKED' ? 'active' : '');
  }
  function updateGraphWinBtns() {
    const m = { 10:'pxw10', 30:'pxw30', 60:'pxw60', 300:'pxw300', 0:'pxwAll' };
    Object.entries(m).forEach(([v, id]) => {
      const el = document.getElementById(id);
      if (el) el.className = (Number(v) === st.winSec ? 'active' : '');
    });
  }
  function updateGraphPauseUi() {
    const pb = document.getElementById('pxPauseBtn');
    const lb = document.getElementById('pxLiveBtn');
    if (st.source === 'LOG') {
      if (pb) pb.style.display = 'none';
      if (lb) lb.style.display = 'none';
      return;
    }
    if (pb) {
      pb.style.display = 'inline-flex';
      pb.textContent = st.paused ? 'Resume' : 'Pause';
      pb.className = 'btn sm ' + (st.paused ? 'accent-tint' : 'amber');
    }
    if (lb) lb.style.display = st.paused ? 'inline-flex' : 'none';
  }

  function renderGraphLegend(viewRows) {
    const el = document.getElementById('pxGraphLegend');
    if (!el) return;
    const refRow = (st.cursorSeq != null)
      ? st.rows.find(r => r.seq === st.cursorSeq)
      : (st.rows.length ? st.rows[st.rows.length - 1] : null);
    el.innerHTML = st.plotted.map((id, idx) => {
      const p = ALL_PARAM_MAP[id];
      const col = TRACE_COLORS[idx % TRACE_COLORS.length];
      const val = refRow ? fmtVal(p, p.get(refRow)) : '--';
      return `<span class="pill" style="border-color:${col}66;background:${col}18;color:var(--txt);cursor:pointer;" onclick="window.ParamExplorer.removePlotted('${id}')">` +
        `<span style="width:7px;height:7px;border-radius:50%;background:${col};"></span>` +
        `<span>${escH(p.name.split(' (')[0])}</span> <b style="color:${col}">${escH(val)}</b>` +
        (st.plotted.length > 1 ? ' <span style="opacity:.6;">×</span>' : '') + `</span>`;
    }).join('');
  }

  function initGraphGestures() {
    const c = document.getElementById('pxCanvas');
    if (!c) return;
    let dragActive = false, dragMoved = false, dragStartX = 0, dragStartEndTs = 0, dragSpanMs = 60000;
    let pinchDist = 0, pinchWin = 60, pinchFrac = 0.5, pinchTs = 0;

    function getSpanMs() {
      if (st.rows.length < 2) return 60000;
      const tot = Math.max(2000, st.rows[st.rows.length - 1].ts - st.rows[0].ts);
      return st.winSec === 0 ? tot : st.winSec * 1000;
    }
    function clampEnd(endTs, spanMs) {
      if (st.rows.length < 2) return endTs;
      const t0 = st.rows[0].ts, t1 = st.rows[st.rows.length - 1].ts;
      if (t1 - t0 <= spanMs) return t1;
      return Math.max(t0 + spanMs, Math.min(t1, endTs));
    }
    function pickAtX(clientX) {
      if (!st.rows.length) return;
      const rect = c.getBoundingClientRect();
      const px = (clientX - rect.left) * (c.width / Math.max(1, rect.width));
      const g = st.geom;
      const frac = Math.max(0, Math.min(1, (px - g.padL) / Math.max(1, c.width - g.padL - g.padR)));
      const targetTs = g.tStart + frac * (g.tEnd - g.tStart);
      let best = st.rows[0], bestD = Math.abs(st.rows[0].ts - targetTs);
      for (let i = 1; i < st.rows.length; i++) {
        const d = Math.abs(st.rows[i].ts - targetTs);
        if (d < bestD) { bestD = d; best = st.rows[i]; }
      }
      st.cursorSeq = best.seq;
      showCursor(best);
      drawGraph();
    }

    c.addEventListener('touchstart', e => {
      if (st.rows.length < 2) return;
      if (e.touches.length === 1) {
        dragActive = true; dragMoved = false;
        dragStartX = e.touches[0].clientX;
        dragSpanMs = getSpanMs();
        dragStartEndTs = (st.paused || st.source === 'LOG') ? st.viewEndTs : st.rows[st.rows.length - 1].ts;
      } else if (e.touches.length === 2) {
        dragActive = false;
        pinchDist = Math.max(10, Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY));
        const sp = getSpanMs();
        pinchWin = sp / 1000;
        const rect = c.getBoundingClientRect();
        const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2 - rect.left;
        pinchFrac = Math.max(0.05, Math.min(0.95, midX / Math.max(1, rect.width)));
        const end = (st.paused || st.source === 'LOG') ? st.viewEndTs : st.rows[st.rows.length - 1].ts;
        pinchTs = end - (1 - pinchFrac) * sp;
      }
    }, { passive: true });

    c.addEventListener('touchmove', e => {
      if (st.rows.length < 2) return;
      e.preventDefault();
      if (e.touches.length === 1 && dragActive) {
        const dx = e.touches[0].clientX - dragStartX;
        if (Math.abs(dx) > 6) dragMoved = true;
        const rect = c.getBoundingClientRect();
        const dt = -(dx / Math.max(1, rect.width)) * dragSpanMs;
        st.paused = true;
        st.viewEndTs = clampEnd(dragStartEndTs + dt, dragSpanMs);
        updateGraphPauseUi();
        drawGraph();
      } else if (e.touches.length === 2 && pinchDist > 0) {
        const d = Math.max(10, Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY));
        st.winSec = Math.max(5, Math.min(7200, Math.round(pinchWin * (pinchDist / d))));
        const ns = st.winSec * 1000;
        st.paused = true;
        st.viewEndTs = clampEnd(pinchTs + (1 - pinchFrac) * ns, ns);
        updateGraphWinBtns(); updateGraphPauseUi(); drawGraph();
      }
    }, { passive: false });

    c.addEventListener('touchend', e => {
      if (dragActive && !dragMoved && e.changedTouches.length === 1) pickAtX(e.changedTouches[0].clientX);
      dragActive = false; pinchDist = 0;
    });
    c.addEventListener('click', e => pickAtX(e.clientX));
    window.addEventListener('resize', () => { if (st.open && st.view === 'GRAPH') setTimeout(drawGraph, 60); });
  }

  function showCursor(row) {
    const box = document.getElementById('pxCursor');
    const tStr = new Date(row.ts).toTimeString().split(' ')[0] + '.' + String(row.ts % 1000).padStart(3, '0');
    const items = st.plotted.map((id, idx) => {
      const p = ALL_PARAM_MAP[id];
      const col = TRACE_COLORS[idx % TRACE_COLORS.length];
      return `<span style="color:${col}"><b>${escH(p.name.split(' (')[0])}:</b> ${escH(fmtVal(p, p.get(row)))}</span>`;
    }).join(' &nbsp;·&nbsp; ');
    box.style.display = 'block';
    box.innerHTML = `<div class="row-between"><span><b>${tStr}</b> · <span class="${row.fuel==='CNG'?'c-grn':'c-amb'}">${row.fuel}</span></span>` +
      `<span style="cursor:pointer;color:var(--mut);" onclick="window.ParamExplorer.clearCursor()">Close</span></div><div style="margin-top:2px;">${items}</div>`;
    renderGraphLegend();
  }

  function drawGraph() {
    const c = document.getElementById('pxCanvas');
    if (!c) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cw = Math.max(280, Math.round((c.clientWidth || 340) * dpr));
    const ch = Math.max(180, Math.round((c.clientHeight || 260) * dpr));
    if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
    const ctx = c.getContext('2d');
    const W = c.width, H = c.height;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0d1118';
    ctx.fillRect(0, 0, W, H);

    const padL = Math.round(48 * dpr), padR = Math.round(14 * dpr), padT = Math.round(12 * dpr), padB = Math.round(22 * dpr);
    const pW = W - padL - padR, pH = H - padT - padB;
    const fPx = Math.round(10 * dpr);

    if (st.rows.length < 2) {
      ctx.fillStyle = '#64748b'; ctx.font = Math.round(12 * dpr) + 'px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(st.source === 'LIVE' ? 'Waiting for live ECU frames...' : 'Not enough frames in log', W / 2, H / 2);
      return;
    }

    const tMinAll = st.rows[0].ts, tMaxAll = st.rows[st.rows.length - 1].ts;
    const totalSpan = Math.max(1000, tMaxAll - tMinAll);
    const spanMs = (st.winSec === 0) ? totalSpan : (st.winSec * 1000);
    const tEnd = (st.paused || st.source === 'LOG')
      ? Math.min(tMaxAll, Math.max(tMinAll + Math.min(spanMs, totalSpan), st.viewEndTs || tMaxAll))
      : tMaxAll;
    const tStart = Math.max(tMinAll, tEnd - spanMs);
    st.geom = { padL, padR, padT, padB, tStart, tEnd: Math.max(tStart + 500, tEnd) };

    const sl = document.getElementById('pxPanSlider');
    sl.value = (totalSpan <= spanMs) ? 1000 : Math.round(((tEnd - (tMinAll + spanMs)) / (totalSpan - spanMs)) * 1000);
    const fTime = ts => new Date(ts).toTimeString().split(' ')[0];
    document.getElementById('pxRangeTxt').textContent = `${fTime(tStart)}–${fTime(tEnd)}`;

    // Slice visible window
    const view = [];
    for (let i = 0; i < st.rows.length; i++) {
      const r = st.rows[i];
      if (r.ts >= tStart - 1500 && r.ts <= tEnd + 1500) view.push(r);
    }
    if (view.length < 2) return;

    const xOf = ts => padL + ((ts - st.geom.tStart) / (st.geom.tEnd - st.geom.tStart)) * pW;
    const step = Math.max(1, Math.floor(view.length / Math.max(140, pW)));

    // Draw subtle vertical markers where mid-drive fuel switched (Petrol <-> CNG)
    for (let i = 1; i < view.length; i++) {
      if (view[i].fuel !== view[i - 1].fuel) {
        const fx = xOf(view[i].ts);
        ctx.save();
        ctx.strokeStyle = view[i].fuel === 'CNG' ? 'rgba(52,199,123,.55)' : 'rgba(229,169,60,.55)';
        ctx.setLineDash([4, 3]); ctx.lineWidth = Math.max(1, dpr * 0.9);
        ctx.beginPath(); ctx.moveTo(fx, padT); ctx.lineTo(fx, padT + pH); ctx.stroke();
        ctx.fillStyle = view[i].fuel === 'CNG' ? '#34c77b' : '#e5a93c';
        ctx.font = Math.round(9.5 * dpr) + 'px sans-serif'; ctx.textAlign = 'left';
        ctx.fillText(view[i].fuel, fx + 3 * dpr, padT + 10 * dpr);
        ctx.restore();
      }
    }

    const chs = st.plotted.map(id => ALL_PARAM_MAP[id]).filter(Boolean);
    const stacked = (st.graphMode === 'STACKED' && chs.length > 1);

    if (stacked) {
      const laneGap = Math.round(6 * dpr);
      const laneH = (pH - laneGap * (chs.length - 1)) / chs.length;
      chs.forEach((p, idx) => {
        const top = padT + idx * (laneH + laneGap);
        const col = TRACE_COLORS[idx % TRACE_COLORS.length];
        let mn = Infinity, mx = -Infinity;
        for (let i = 0; i < view.length; i += step) {
          const v = p.get(view[i]);
          if (v < mn) mn = v; if (v > mx) mx = v;
        }
        if (p.flag) { mn = -0.1; mx = 1.1; }
        else if (mx - mn < 1e-6) { mn -= 1; mx += 1; }
        else { const pad = (mx - mn) * 0.1; mn -= pad; mx += pad; }

        // Lane background & border
        ctx.fillStyle = '#10151f';
        ctx.fillRect(padL, top, pW, laneH);
        ctx.strokeStyle = '#1c2534'; ctx.lineWidth = 1;
        ctx.strokeRect(padL, top, pW, laneH);

        // Y min/max labels
        ctx.fillStyle = col; ctx.font = Math.round(9.5 * dpr) + 'px sans-serif'; ctx.textAlign = 'right';
        ctx.fillText(p.flag ? 'ON' : mx.toFixed(p.dec), padL - 4 * dpr, top + 9 * dpr);
        ctx.fillStyle = '#64748b';
        ctx.fillText(p.flag ? 'OFF' : mn.toFixed(p.dec), padL - 4 * dpr, top + laneH - 2 * dpr);

        // Lane title watermark
        ctx.fillStyle = col; ctx.textAlign = 'left';
        ctx.fillText(p.name.split(' (')[0] + (p.unit ? ' (' + p.unit + ')' : ''), padL + 5 * dpr, top + 10 * dpr);

        // Trace
        ctx.strokeStyle = col; ctx.lineWidth = 1.8 * dpr * 0.75;
        ctx.beginPath();
        for (let i = 0; i < view.length; i += step) {
          const v = p.get(view[i]);
          const x = xOf(view[i].ts);
          const y = top + (1 - (v - mn) / Math.max(1e-6, mx - mn)) * laneH;
          i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        ctx.stroke();
      });
    } else {
      // OVERLAY mode (real Y-axis if 1 channel; normalized 0..100% per channel if 2+ channels)
      const single = (chs.length === 1);
      const bounds = chs.map(p => {
        let mn = Infinity, mx = -Infinity;
        for (let i = 0; i < view.length; i += step) {
          const v = p.get(view[i]);
          if (v < mn) mn = v; if (v > mx) mx = v;
        }
        if (p.flag) return [-0.1, 1.1];
        if (mx - mn < 1e-6) return [mn - 1, mx + 1];
        const pad = (mx - mn) * 0.1;
        return [mn - pad, mx + pad];
      });

      ctx.lineWidth = 1; ctx.font = fPx + 'px sans-serif';
      for (let g = 0; g <= 4; g++) {
        const frac = g / 4, yy = padT + frac * pH;
        ctx.strokeStyle = '#18202d';
        ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(W - padR, yy); ctx.stroke();
        ctx.fillStyle = '#64748b'; ctx.textAlign = 'right';
        if (single) {
          const yVal = bounds[0][1] - frac * (bounds[0][1] - bounds[0][0]);
          ctx.fillText(chs[0].flag ? (g===0?'ON':(g===4?'OFF':'')) : yVal.toFixed(chs[0].dec), padL - 5 * dpr, yy + 3 * dpr);
        } else {
          ctx.fillText((100 - g * 25) + '%', padL - 5 * dpr, yy + 3 * dpr);
        }
      }

      chs.forEach((p, idx) => {
        const [mn, mx] = bounds[idx];
        ctx.strokeStyle = TRACE_COLORS[idx % TRACE_COLORS.length];
        ctx.lineWidth = (single ? 2.2 : 1.8) * dpr * 0.75;
        ctx.beginPath();
        for (let i = 0; i < view.length; i += step) {
          const v = p.get(view[i]);
          const x = xOf(view[i].ts);
          const y = padT + (1 - (v - mn) / Math.max(1e-6, mx - mn)) * pH;
          i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        ctx.stroke();
      });
    }

    // X-Axis Time Labels
    ctx.fillStyle = '#64748b'; ctx.font = fPx + 'px sans-serif'; ctx.textAlign = 'center';
    for (let t = 0; t <= 4; t++) {
      const ts = st.geom.tStart + (t / 4) * (st.geom.tEnd - st.geom.tStart);
      ctx.fillText(fTime(ts), padL + (t / 4) * pW, H - Math.round(5 * dpr));
    }

    // Crosshair
    if (st.cursorSeq != null) {
      const cf = view.find(r => r.seq === st.cursorSeq);
      if (cf) {
        const cx = xOf(cf.ts);
        ctx.save(); ctx.strokeStyle = '#93c5fd'; ctx.lineWidth = 1.4; ctx.setLineDash([3, 3]);
        ctx.beginPath(); ctx.moveTo(cx, padT); ctx.lineTo(cx, padT + pH); ctx.stroke();
        ctx.restore();
      }
    }
    renderGraphLegend();
  }

  function toggleChannelPicker(force) {
    st.pickerOpen = (force != null) ? force : !st.pickerOpen;
    const modal = document.getElementById('pxChModal');
    if (!modal) return;
    if (!st.pickerOpen) { modal.classList.remove('open'); return; }
    modal.classList.add('open');
    renderChannelPickerList();
  }

  function renderChannelPickerList() {
    const q = (document.getElementById('pxChSearch').value || '').trim().toLowerCase();
    const list = PARAMS.concat(RAW_PARAMS).filter(p => !q || p.name.toLowerCase().includes(q) || p.id.includes(q));
    document.getElementById('pxChList').innerHTML = list.slice(0, 80).map(p => {
      const on = st.plotted.includes(p.id);
      return `<div class="px-row ${on?'sel':''}" onclick="window.ParamExplorer.togglePlotted('${p.id}')">
        <div class="px-chk ${on?'on':''}">${on?'✓':''}</div>
        <div class="px-main"><div class="px-name">${escH(p.name)}</div><div class="px-rng">${escH(p.cat)}</div></div>
      </div>`;
    }).join('');
  }

  window.ParamExplorer = {
    init: initGraphGestures,
    syncLive: syncLiveData,
    openLive: openLive,
    openLog: openLog,
    back: backAction,
    close: closeExplorer,
    isOpen: () => st.open,
    onSearch: () => renderListFull(),
    toggleSel: toggleSel,
    clearSel: () => { st.selected.clear(); renderListFull(); },
    toggleConstRaw: () => { st.showConstRaw = !st.showConstRaw; renderListFull(); },
    openGraphSingle: id => openGraph([id]),
    openGraphSelected: () => openGraph(Array.from(st.selected)),
    openPreset: idx => { if (PRESETS[idx]) openGraph(PRESETS[idx].ids.slice()); },
    setGraphMode: m => { st.graphMode = m; updateGraphModeBtns(); drawGraph(); },
    setWindow: sec => {
      st.winSec = sec;
      if (sec === 0 && st.rows.length) st.viewEndTs = st.rows[st.rows.length - 1].ts;
      updateGraphWinBtns(); drawGraph();
    },
    zoom: f => {
      const cur = st.winSec === 0
        ? (st.rows.length > 1 ? Math.max(10, (st.rows[st.rows.length - 1].ts - st.rows[0].ts) / 1000) : 60)
        : st.winSec;
      st.winSec = Math.max(5, Math.min(7200, Math.round(cur * f)));
      updateGraphWinBtns(); drawGraph();
    },
    togglePause: () => {
      st.paused = !st.paused;
      if (st.paused && st.rows.length) st.viewEndTs = st.rows[st.rows.length - 1].ts;
      updateGraphPauseUi(); drawGraph();
    },
    jumpLive: () => {
      st.paused = false; st.cursorSeq = null;
      document.getElementById('pxCursor').style.display = 'none';
      updateGraphPauseUi(); drawGraph();
    },
    onPanSlider: () => {
      if (st.rows.length < 2) return;
      const v = Number(document.getElementById('pxPanSlider').value) / 1000;
      const t0 = st.rows[0].ts, t1 = st.rows[st.rows.length - 1].ts;
      const sp = st.winSec === 0 ? (t1 - t0) : st.winSec * 1000;
      if (t1 - t0 <= sp) st.viewEndTs = t1;
      else { st.viewEndTs = (t0 + sp) + v * ((t1 - t0) - sp); st.paused = (v < 0.995); }
      updateGraphPauseUi(); drawGraph();
    },
    clearCursor: () => { st.cursorSeq = null; document.getElementById('pxCursor').style.display = 'none'; drawGraph(); },
    toggleChannelPicker: toggleChannelPicker,
    onChSearch: renderChannelPickerList,
    togglePlotted: id => {
      const i = st.plotted.indexOf(id);
      if (i >= 0) { if (st.plotted.length > 1) st.plotted.splice(i, 1); }
      else { if (st.plotted.length >= 6) { alert('Max 6 traces at once.'); return; } st.plotted.push(id); }
      renderChannelPickerList(); drawGraph();
    },
    removePlotted: id => {
      if (st.plotted.length <= 1) return;
      st.plotted = st.plotted.filter(x => x !== id);
      drawGraph();
    }
  };
})();
