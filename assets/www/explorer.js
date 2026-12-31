/*
 * OpenECU Diag — All Parameters Explorer & Pro Multi-Channel Graph (v2.2)
 * - Decodes 54 Bosch ME7.9.7 parameters + all undecoded raw bytes b[0..118]
 * - Crisp visible H+V gridlines, plot-area clipping (zero bleed), gap breaks, stable min/max downsampling (zero X-pan glitch)
 * - Locked nice-number Y-axis scales by default (zero Y-axis jumping on X-pan) + 1-tap Y:Lock / Y:Auto toggle
 * - Dual real color-coded Left/Right Y-axes in Overlay + real multi-tick Y-axes in Stacked lanes
 * - Small acquisition point markers at every ECU sample when zoomed in
 */
(function () {
  'use strict';

  const TRACE_COLORS = ['#60a5fa', '#34c77b', '#e5a93c', '#e05d5d', '#a78bfa', '#38bdf8', '#f472b6', '#fb923c'];

  const DECODED_BYTE_SET = new Set([
    0,1,2,3,4,5,6, 19,20,21,22,23,26,27,
    31,32,33,34,35,36,37,38,39,40,41,42,43,
    46,47,48,50, 52,53,54,55,56,57,58,59,60,61,64,65,
    66,67,69,70,71,72,73,74,75,76,
    79,81,82,85,88,89,90,91,92,93,94,95,96,97,
    99,100,101,103,104,105,106,107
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

  // Nice human-readable axis bounds targeting clean round steps (never dips below 0 for non-negative signals!)
  function niceBounds(mn, mx, isFlag, targetTicks) {
    if (isFlag) return { min: 0, max: 1, ticks: [0, 1], step: 1 };
    if (!isFinite(mn) || !isFinite(mx)) return { min: 0, max: 10, ticks: [0, 2, 4, 6, 8, 10], step: 2 };
    const nonNeg = (mn >= 0);
    if (Math.abs(mx - mn) < 1e-6) {
      if (mn === 0) { mn = 0; mx = 2; }
      else {
        const pad = Math.abs(mn) > 10 ? Math.abs(mn) * 0.1 : 1;
        mn = nonNeg ? Math.max(0, mn - pad) : (mn - pad);
        mx += pad;
      }
    }
    const divs = targetTicks || 7;
    const rawStep = (mx - mn) / divs;
    const pow = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const frac = rawStep / pow;
    const niceFrac = frac <= 1 ? 1 : (frac <= 1.5 ? 1.5 : (frac <= 2 ? 2 : (frac <= 2.5 ? 2.5 : (frac <= 5 ? 5 : 10))));
    const step = niceFrac * pow;
    let nMin = Math.floor(mn / step) * step;
    if (nonNeg && nMin < 0) nMin = 0;
    const nMax = Math.max(nMin + step, Math.ceil(mx / step) * step);
    const ticks = [];
    for (let v = nMin; v <= nMax + step * 0.001 && ticks.length < 16; v += step) {
      ticks.push(Math.round(v * 10000) / 10000);
    }
    return { min: nMin, max: ticks[ticks.length - 1] || nMax, ticks, step };
  }

  function axisTitle(p) {
    const nm = p.short || p.name.split(' (')[0];
    return (p.unit && p.unit !== nm) ? (nm + ' (' + p.unit + ')') : nm;
  }

  const PARAMS = [
    // --- Fuel & O2 ---
    { id:'stft',     cat:'Fuel & O2', grp:'Fuel Trims (%)', name:'Short-Term Fuel Trim (STFT)', short:'STFT', unit:'%', dec:1,
      get: r => r.b ? (r.b[79] - 128) / 1.28 : r.gen[10] },
    { id:'ltft',     cat:'Fuel & O2', grp:'Fuel Trims (%)', name:'Long-Term Fuel Trim (LTFT)', short:'LTFT', unit:'%', dec:1,
      get: r => r.b ? (r.b[85] - 128) / 1.28 : r.gen[11] },
    { id:'rka',      cat:'Fuel & O2', grp:'rka', name:'Idle Additive Adaptation (rka)', short:'rka', unit:'cnt', dec:0,
      get: r => r.b ? s16(r.b[88], r.b[89]) : r.gen[12] },
    { id:'rka_pct',  cat:'Fuel & O2', grp:'Fuel Trims (%)', name:'Load-Scaled rka Trim', short:'rka %', unit:'%', dec:2,
      get: r => { const rka = r.b ? s16(r.b[88], r.b[89]) : r.gen[12]; const ld = Math.max(10, r.b ? r.b[91] : r.gen[7]); return (rka * 2.34375) / ld; } },
    { id:'tot_trim', cat:'Fuel & O2', grp:'Fuel Trims (%)', name:'Total Effective Trim (STFT+LTFT+rka)', short:'Tot Trim', unit:'%', dec:1,
      get: r => {
        const st = r.b ? (r.b[79] - 128) / 1.28 : r.gen[10];
        const lt = r.b ? (r.b[85] - 128) / 1.28 : r.gen[11];
        const rka = r.b ? s16(r.b[88], r.b[89]) : r.gen[12];
        const ld = Math.max(10, r.b ? r.b[91] : r.gen[7]);
        return st + lt + (rka * 2.34375) / ld;
      } },
    { id:'o2_1',     cat:'Fuel & O2', grp:'O2 (V)', name:'Upstream O2 Sensor (B1S1)', short:'O2 B1S1', unit:'V', dec:2,
      get: r => r.b ? r.b[81] * (5 / 255) : r.gen[13] },
    { id:'o2_2',     cat:'Fuel & O2', grp:'O2 (V)', name:'Downstream O2 Sensor (B1S2)', short:'O2 B1S2', unit:'V', dec:2,
      get: r => r.b ? r.b[82] * (5 / 255) : 0 },
    { id:'inj_ms',   cat:'Fuel & O2', grp:'Inj (ms)', name:'Est. Petrol Injection Time (+Deadtime)', short:'Inj Est', unit:'ms', dec:2,
      get: r => {
        const dfco = r.b ? !!(r.b[21] & 8) : false;
        const ld = r.b ? r.b[91] : r.gen[7];
        if (dfco || ld <= 0) return 0;
        const o = getCalOpts();
        const st = r.b ? (r.b[79] - 128) / 1.28 : r.gen[10];
        const lt = r.b ? (r.b[85] - 128) / 1.28 : r.gen[11];
        return Math.max(o.dead, o.dead + (ld / 100) * o.full * (1 + (st + lt) / 100));
      } },
    { id:'ecu_inj',  cat:'Fuel & O2', grp:'Inj (ms)', name:'ECU Base Inj Pulse (b[64], CASCADE)', short:'ECU Inj', unit:'ms', dec:2,
      get: r => r.b ? r.b[64] * 0.10 : 0 },
    { id:'fuel_lh',  cat:'Fuel & O2', grp:'Fuel Flow (L/h)', name:'ECU Fuel Flow (b[67])', short:'Fuel L/h', unit:'L/h', dec:2,
      get: r => r.b ? r.b[67] * 0.55 : 0 },
    { id:'evap_flow',cat:'Fuel & O2', grp:'EVAP', name:'EVAP Canister Purge Flow (b[94])', short:'EVAP', unit:'', dec:0,
      get: r => r.b ? r.b[94] : r.gen[17] },
    { id:'evap_corr',cat:'Fuel & O2', grp:'Fuel Trims (%)', name:'EVAP Purge Fuel Corr (b[95] frkte)', short:'EVAP Corr', unit:'%', dec:2,
      get: r => r.b ? s8(r.b[95]) * 0.75 : 0 },
    { id:'evap_duty',cat:'Fuel & O2', grp:'EVAP Bleed (%)', name:'Canister Bleed Ratio (b[96])', short:'Bleed %', unit:'%', dec:3,
      get: r => r.b ? r.b[96] / 512.0 : 0 },
    { id:'evap_conc',cat:'Fuel & O2', grp:'EVAP Conc', name:'EVAP Vapor Fuel Comp (b[97])', short:'EVAP Conc', unit:'', dec:0,
      get: r => r.b ? s8(r.b[97]) : 0 },

    // --- Air & Load ---
    { id:'rpm',      cat:'Air & Load', grp:'RPM', name:'Engine Speed (RPM)', short:'RPM', unit:'RPM', dec:0,
      get: r => r.b ? ((r.b[32] << 8) | r.b[33]) / 4 : r.gen[4] },
    { id:'idle_tgt', cat:'Air & Load', grp:'RPM', name:'Target Idle RPM (w/ Comp, b[35])', short:'Idle Tgt', unit:'RPM', dec:0,
      get: r => r.b ? r.b[35] * 10 : 750 },
    { id:'roll_tgt', cat:'Air & Load', grp:'RPM', name:'Target Idle RPM (w/o Comp, b[34])', short:'Roll Tgt', unit:'RPM', dec:0,
      get: r => r.b ? r.b[34] * 10 : 750 },
    { id:'map',      cat:'Air & Load', grp:'MAP (kPa)', name:'Intake Manifold Pressure (MAP)', short:'MAP', unit:'kPa', dec:0,
      get: r => r.b ? r.b[52] : r.gen[5] },
    { id:'maf',      cat:'Air & Load', grp:'MAF (kg/h)', name:'Calculated Air Mass Flow (MAF)', short:'MAF', unit:'kg/h', dec:1,
      get: r => r.b ? ((r.b[46] << 8) | r.b[47]) / 10 : r.gen[6] },
    { id:'maf_v',    cat:'Air & Load', grp:'Temp ADC (V)', name:'Air Flow Sensor Voltage (b[48])', short:'MAF V', unit:'V', dec:2,
      get: r => r.b ? r.b[48] * (5 / 256) : 0 },
    { id:'maf_c',    cat:'Air & Load', grp:'MAF (kg/h)', name:'Air Flow Coarse (b[50])', short:'Air Flow', unit:'kg/h', dec:0,
      get: r => r.b ? r.b[50] : 0 },
    { id:'load',     cat:'Air & Load', grp:'Load (%)', name:'Relative Engine Load (rl)', short:'Load', unit:'%', dec:0,
      get: r => r.b ? r.b[91] : r.gen[7] },
    { id:'dmllra',   cat:'Air & Load', grp:'Idle Torque (%)', name:'Idle Torque Self-Learn (b[92] dmllra)', short:'Idl Lrn', unit:'%', dec:2,
      get: r => r.b ? s8(r.b[92]) * (100 / 128) : 0 },
    { id:'dmllr',    cat:'Air & Load', grp:'Idle Torque (%)', name:'ISC Target Correction (b[93] dmllr)', short:'ISC Corr', unit:'%', dec:2,
      get: r => r.b ? s8(r.b[93]) * (100 / 128) : 0 },
    { id:'vss',      cat:'Air & Load', grp:'VSS (km/h)', name:'Vehicle Speed (VSS)', short:'VSS', unit:'km/h', dec:0,
      get: r => r.b ? r.b[36] : r.gen[16] },
    { id:'accel',    cat:'Air & Load', grp:'Accel (m/s²)', name:'Vehicle Acceleration (b[37])', short:'Accel', unit:'m/s²', dec:2,
      get: r => r.b ? s8(r.b[37]) * 0.217 : 0 },

    // --- Ignition & Knock ---
    { id:'ign',      cat:'Ignition & Knock', grp:'IGN (°)', name:'Ignition Timing Advance', short:'IGN', unit:'°', dec:1,
      get: r => r.b ? (r.b[66] - 128) * 0.5 : r.gen[14] },
    { id:'dwell',    cat:'Ignition & Knock', grp:'Dwell (ms)', name:'Ignition Coil Dwell Time (b[65])', short:'Dwell', unit:'ms', dec:2,
      get: r => r.b ? r.b[65] * 0.10 : 0 },
    { id:'kr1',      cat:'Ignition & Knock', grp:'Knock (°)', name:'Knock Retard — Cylinder 1', short:'KR1', unit:'°', dec:2,
      get: r => r.b ? r.b[73] * 0.75 : r.gen[18] },
    { id:'kr2',      cat:'Ignition & Knock', grp:'Knock (°)', name:'Knock Retard — Cylinder 2', short:'KR2', unit:'°', dec:2,
      get: r => r.b ? r.b[74] * 0.75 : r.gen[19] },
    { id:'kr3',      cat:'Ignition & Knock', grp:'Knock (°)', name:'Knock Retard — Cylinder 3', short:'KR3', unit:'°', dec:2,
      get: r => r.b ? r.b[75] * 0.75 : r.gen[20] },
    { id:'kr4',      cat:'Ignition & Knock', grp:'Knock (°)', name:'Knock Retard — Cylinder 4', short:'KR4', unit:'°', dec:2,
      get: r => r.b ? r.b[76] * 0.75 : r.gen[21] },
    { id:'kn_a',     cat:'Ignition & Knock', grp:'Knock Sensor (V)', name:'Knock Sensor 1 Voltage (b[69..70])', short:'KS1 V', unit:'V', dec:2,
      get: r => r.b ? ((r.b[69] << 8) | r.b[70]) * (5 / 256) : 0 },
    { id:'kn_b',     cat:'Ignition & Knock', grp:'Knock Sensor (V)', name:'Knock Sensor 2 Voltage (b[71..72])', short:'KS2 V', unit:'V', dec:2,
      get: r => r.b ? ((r.b[71] << 8) | r.b[72]) * (5 / 256) : 0 },

    // --- Throttle & Pedal ---
    { id:'app',      cat:'Throttle & Pedal', grp:'Throttle / Pedal (%)', name:'Accelerator Pedal (APP)', short:'APP', unit:'%', dec:1,
      get: r => r.b ? r.b[55] * (100 / 256) : 0 },
    { id:'app1_v',   cat:'Throttle & Pedal', grp:'Pedal/TPS (V)', name:'Pedal Sensor 1 Voltage', short:'APP1', unit:'V', dec:2,
      get: r => r.b ? r.b[53] * (5 / 256) : 0 },
    { id:'app2_v',   cat:'Throttle & Pedal', grp:'Pedal/TPS (V)', name:'Pedal Sensor 2 Voltage', short:'APP2', unit:'V', dec:2,
      get: r => r.b ? r.b[54] * (5 / 256) : 0 },
    { id:'tps',      cat:'Throttle & Pedal', grp:'Throttle / Pedal (%)', name:'Actual Throttle Position (TPS)', short:'TPS', unit:'%', dec:1,
      get: r => r.b ? r.b[59] * (100 / 256) : r.gen[15] },
    { id:'tps_tgt',  cat:'Throttle & Pedal', grp:'Throttle / Pedal (%)', name:'Target Throttle Position', short:'TPS Tgt', unit:'%', dec:1,
      get: r => r.b ? r.b[58] * (100 / 256) : 0 },
    { id:'tps1_v',   cat:'Throttle & Pedal', grp:'Pedal/TPS (V)', name:'Throttle Sensor 1 Voltage', short:'TPS1', unit:'V', dec:2,
      get: r => r.b ? r.b[56] * (5 / 256) : 0 },
    { id:'tps2_v',   cat:'Throttle & Pedal', grp:'Pedal/TPS (V)', name:'Throttle Sensor 2 Voltage', short:'TPS2', unit:'V', dec:2,
      get: r => r.b ? r.b[57] * (5 / 256) : 0 },
    { id:'etc_pwm',  cat:'Throttle & Pedal', grp:'ETC PWM (%)', name:'ETC Throttle Motor Signal (b[60])', short:'ETC %', unit:'%', dec:1,
      get: r => r.b ? r.b[60] * (100 / 256) : 0 },
    { id:'tba_flg',  cat:'Throttle & Pedal', grp:'TBA Flg', name:'EGAS / Idle Self-Learned (b[61])', short:'EGAS', unit:'', dec:0,
      get: r => r.b ? r.b[61] : 0 },

    // --- Temps & System ---
    { id:'ect',      cat:'Temps & System', grp:'Temps (°C)', name:'Engine Coolant Temp (ECT)', short:'ECT', unit:'°C', dec:0,
      get: r => r.b ? r.b[39] - 40 : r.gen[8] },
    { id:'ect_v',    cat:'Temps & System', grp:'Temp ADC (V)', name:'ECT Sensor Raw Voltage', short:'ECT V', unit:'V', dec:2,
      get: r => r.b ? r.b[38] * (5 / 256) : 0 },
    { id:'iat',      cat:'Temps & System', grp:'Temps (°C)', name:'Intake Air Temp (IAT)', short:'IAT', unit:'°C', dec:0,
      get: r => r.b ? r.b[41] - 40 : r.gen[9] },
    { id:'iat_v',    cat:'Temps & System', grp:'Temp ADC (V)', name:'IAT Sensor Raw Voltage', short:'IAT V', unit:'V', dec:2,
      get: r => r.b ? r.b[40] * (5 / 256) : 0 },
    { id:'amb_t',    cat:'Temps & System', grp:'Temps (°C)', name:'Ambient Temperature (b[42])', short:'Amb T', unit:'°C', dec:0,
      get: r => r.b ? r.b[42] - 40 : 0 },
    { id:'ac_evap_v',cat:'Temps & System', grp:'Temp ADC (V)', name:'A/C Evap Temp Sensor ADC (b[43])', short:'AC Evap V', unit:'V', dec:2,
      get: r => r.b ? r.b[43] * (5 / 256) : 0 },
    { id:'chg_t',    cat:'Temps & System', grp:'Temps (°C)', name:'Modeled Charge Temp (b[90])', short:'Chg T', unit:'°C', dec:1,
      get: r => r.b ? r.b[90] * 0.75 - 48 : 0 },
    { id:'batt',     cat:'Temps & System', grp:'Batt (V)', name:'Battery Voltage', short:'Batt', unit:'V', dec:2,
      get: r => r.b ? r.b[31] * 0.0701 : 0 },
    { id:'odo',      cat:'Temps & System', grp:'Odo (km)', name:'ECU Internal Odometer', short:'Odo', unit:'km', dec:0,
      get: r => r.b ? ((r.b[99] << 16) | (r.b[100] << 8) | r.b[101]) : 0 },
    { id:'run_hrs',  cat:'Temps & System', grp:'Hours', name:'ECU Engine Run Time', short:'Hours', unit:'hrs', dec:1,
      get: r => r.b ? (((r.b[103] << 16) | (r.b[104] << 8) | r.b[105]) / 60) : 0 },
    { id:'mil_min',  cat:'Temps & System', grp:'MIL Time', name:'Runtime After MIL On (b[106..107])', short:'MIL Min', unit:'min', dec:0,
      get: r => r.b ? ((r.b[106] << 8) | r.b[107]) : 0 },
    { id:'dtc_cnt',  cat:'Temps & System', grp:'DTCs', name:'Stored DTC Count', short:'DTCs', unit:'', dec:0,
      get: r => r.b ? r.b[0] : 0 },

    // --- Status Flags ---
    { id:'f_fan',    cat:'Status Flags', grp:'Flags', name:'Cooling Fan #1 (Low Speed, b[19] bit0)', short:'Fan #1', unit:'', dec:0, flag:true,
      get: r => r.b ? (r.b[19] & 1) : (r.gen[23] || 0) },
    { id:'f_fan2',   cat:'Status Flags', grp:'Flags', name:'Cooling Fan #2 (High Speed, b[19] bit1)', short:'Fan #2', unit:'', dec:0, flag:true,
      get: r => r.b ? ((r.b[19] & 2) ? 1 : 0) : 0 },
    { id:'f_pump',   cat:'Status Flags', grp:'Flags', name:'Fuel Pump Relay (b[20] bit2)', short:'Fuel Pump', unit:'', dec:0, flag:true,
      get: r => r.b ? ((r.b[20] & 4) ? 1 : 0) : 0 },
    { id:'f_ac',     cat:'Status Flags', grp:'Flags', name:'A/C Compressor Clutch (b[27] bit0)', short:'A/C Clutch', unit:'', dec:0, flag:true,
      get: r => r.b ? (r.b[27] & 1) : 0 },
    { id:'f_gear',   cat:'Status Flags', grp:'Flags', name:'Clutch Released / In-Gear', short:'In-Gear', unit:'', dec:0, flag:true,
      get: r => r.b ? ((r.b[20] & 0x80) ? 1 : 0) : 0 },
    { id:'f_idle',   cat:'Status Flags', grp:'Flags', name:'Idle Switch (Closed Throttle)', short:'Idle Sw', unit:'', dec:0, flag:true,
      get: r => r.b ? (r.b[21] & 1) : 0 },
    { id:'f_dfco',   cat:'Status Flags', grp:'Flags', name:'DFCO Overrun Fuel Cut', short:'DFCO', unit:'', dec:0, flag:true,
      get: r => r.b ? ((r.b[21] & 8) ? 1 : 0) : 0 },
    { id:'f_tipin',  cat:'Status Flags', grp:'Flags', name:'Tip-In Accel Enrichment', short:'Tip-In', unit:'', dec:0, flag:true,
      get: r => r.b ? ((r.b[21] & 16) ? 1 : 0) : 0 },
    { id:'f_cl',     cat:'Status Flags', grp:'Flags', name:'Closed-Loop Lambda Control', short:'CL', unit:'', dec:0, flag:true,
      get: r => r.b ? (r.b[22] & 1) : (r.gen[22] || 0) },
    { id:'f_evap_on',cat:'Status Flags', grp:'Flags', name:'EVAP Purge Active Flag (b[22] bit2)', short:'EVAP On', unit:'', dec:0, flag:true,
      get: r => r.b ? ((r.b[22] & 4) ? 1 : 0) : 0 },
    { id:'f_wot',    cat:'Status Flags', grp:'Flags', name:'WOT Full-Load Enrichment', short:'WOT', unit:'', dec:0, flag:true,
      get: r => r.b ? ((r.b[22] & 16) ? 1 : 0) : 0 },
    { id:'f_armd',   cat:'Status Flags', grp:'ARMD', name:'Torque Damping Flags (b[23])', short:'ARMD', unit:'', dec:0,
      get: r => r.b ? r.b[23] : 0 },
    { id:'f_stop',   cat:'Status Flags', grp:'Flags', name:'Engine Stopped (KOEO)', short:'KOEO', unit:'', dec:0, flag:true,
      get: r => r.b ? (r.b[26] & 1) : 0 }
  ];

  const RAW_PARAMS = [];
  for (let i = 0; i < 119; i++) {
    if (DECODED_BYTE_SET.has(i)) continue;
    const idx = i;
    RAW_PARAMS.push({
      id: 'raw_' + idx,
      cat: 'Undecoded Raw Bytes',
      name: 'Raw Byte b[' + idx + ']',
      short: 'b[' + idx + ']',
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
    { name: 'Fuel & O2',       ids: ['stft', 'o2_1', 'evap_flow', 'load'] },
    { name: 'Knock & Pull',    ids: ['rpm', 'map', 'kr1', 'kr2', 'kr3', 'kr4'] },
    { name: 'Throttle & Idle', ids: ['rpm', 'tps', 'app', 'map'] },
    { name: 'Cooling',         ids: ['ect', 'iat', 'f_fan', 'rpm'] }
  ];

  const st = {
    open: false,
    view: 'LIST',
    source: 'LIVE',
    logName: '',
    rows: [],
    globalBounds: {},    // cached niceBounds per param id across entire dataset (prevents Y-axis jumping!)
    yLocked: true,       // true = stable global Y scale; false = auto-fit visible X window
    showDots: true,      // show acquisition dots when sample spacing >= 5px
    liveEpoch: 0,
    liveLastSeq: 0,
    selected: new Set(),
    plotted: ['stft'],
    customLane: {},      // optional manual lane override: paramId -> 1..4 (used in GROUPED hybrid mode)
    graphMode: 'GROUPED',// 'OVERLAY' | 'GROUPED' (Hybrid!) | 'STACKED'
    showConstRaw: false,
    paused: false,
    winSec: 60,
    viewEndTs: 0,
    cursorSeq: null,
    cursorDragging: false,
    geom: { padL: 52, padR: 16, padT: 16, padB: 24, tStart: 0, tEnd: 1 },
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
  function fmtTick(p, v) {
    if (p.flag) return v >= 0.5 ? 'ON' : 'OFF';
    if (Math.abs(v) >= 1000 && p.dec === 0) return (v / 1000).toFixed(v % 1000 === 0 ? 0 : 1) + 'k';
    return Number(v).toFixed(Math.min(2, p.dec));
  }

  function getGlobalRawRange(p) {
    if (st.globalBounds[p.id + '__raw']) return st.globalBounds[p.id + '__raw'];
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < st.rows.length; i++) {
      const v = p.get(st.rows[i]);
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    const r = { min: mn, max: mx };
    st.globalBounds[p.id + '__raw'] = r;
    return r;
  }

  function getGlobalBounds(p) {
    if (st.globalBounds[p.id]) return st.globalBounds[p.id];
    const r = getGlobalRawRange(p);
    const b = niceBounds(r.min, r.max, p.flag);
    st.globalBounds[p.id] = b;
    return b;
  }

  function parseCompactRows(arr, appendLive) {
    let added = false;
    for (let i = 0; i < arr.length; i++) {
      const a = arr[i];
      if (appendLive && a[0] <= st.liveLastSeq) continue;
      if (appendLive) st.liveLastSeq = a[0];
      const hex = a[3] || '';
      const row = {
        seq: a[0],
        ts: a[1],
        fuel: a[2] === 1 ? 'CNG' : 'Petrol',
        b: hex.length >= 212 ? hexToBytes(hex) : null,
        gen: hex.length >= 212 ? null : a
      };
      st.rows.push(row);
      added = true;
      // Only expand globalBounds monotonically in Live mode (never shrinks/jumps while panning!)
      if (appendLive) {
        Object.keys(st.globalBounds).forEach(k => {
          if (k.endsWith('__raw')) {
            const pid = k.slice(0, -5);
            const p = ALL_PARAM_MAP[pid];
            if (!p) return;
            const v = p.get(row);
            const gr = st.globalBounds[k];
            if (v < gr.min) gr.min = v;
            if (v > gr.max) gr.max = v;
            return;
          }
          const p = ALL_PARAM_MAP[k];
          if (!p || p.flag) return;
          const v = p.get(row);
          const gb = st.globalBounds[k];
          if (v < gb.min || v > gb.max) {
            st.globalBounds[k] = niceBounds(Math.min(gb.min, v), Math.max(gb.max, v), false);
          }
        });
      }
    }
    if (appendLive && st.rows.length > 6000) st.rows.splice(0, st.rows.length - 6000);
    return added;
  }

  function syncLiveData() {
    if (!st.open || st.source !== 'LIVE') return;
    try {
      const B = getBridge();
      const h = JSON.parse(B.getLiveTelemetry(st.liveLastSeq));
      if (h.epoch !== st.liveEpoch) {
        st.liveEpoch = h.epoch;
        st.rows = [];
        st.globalBounds = {};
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
      } else if (!st.paused) {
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
      const active = (s.mode === 'LOGGING' || s.mode === 'LIVE_HUD' || s.mode === 'KOEO_READY');
      const actList = Array.isArray(s.activeActuators) ? s.activeActuators : [];
      if (actList.length > 0) {
        const desc = actList.map(a => a.label + ' (' + (a.infinite ? '∞' : (a.remainSec + 's')) + ')').join(' · ');
        el.style.display = 'flex';
        el.innerHTML = `<span style="font-size:11px;color:#34c77b;"><b>${desc}</b> · ${st.rows.length}f</span>` +
          `<button class="btn sm stop-active" style="flex:0 0 auto;" onclick="window.stopActuator()">Stop All</button>`;
      } else if (active) {
        const mLbl = s.mode === 'LOGGING' ? 'Recording CSV' : (s.mode === 'KOEO_READY' ? 'Connected (No Log)' : 'Live Peek (No CSV)');
        el.style.display = 'flex';
        el.innerHTML = `<span style="font-size:11.5px;color:var(--txt2);"><b>${mLbl}</b> · ${st.rows.length} frames · ${(s.hz||0).toFixed(1)} Hz</span>` +
          (s.mode === 'LOGGING' ? `<span class="pill grn">LOGGING</span>` : `<button class="btn sm stop-active" onclick="window.setMode('IDLE')">Disconnect</button>`);
      } else {
        el.style.display = 'flex';
        el.innerHTML = `<span style="font-size:11.5px;color:var(--txt2);">Stopped (${st.rows.length} buffered)</span>` +
          `<div class="row" style="gap:6px;"><button class="btn sm accent-tint" onclick="window.setMode('LIVE_HUD')">Live Peek (No CSV)</button><button class="btn sm start" onclick="window.setMode('LOGGING')">Start Log</button></div>`;
      }
    } catch (e) {}
  }

  function openLive() {
    st.open = true; st.source = 'LIVE'; st.logName = ''; st.view = 'LIST';
    st.paused = false; st.winSec = 60; st.cursorSeq = null;
    st.liveEpoch = -1; st.liveLastSeq = 0; st.rows = []; st.globalBounds = {};
    showOverlay(); syncLiveData(); renderListFull();
  }

  function openLog(filename) {
    st.open = true; st.source = 'LOG'; st.logName = filename; st.view = 'LIST';
    st.paused = true; st.winSec = 0; st.cursorSeq = null; st.rows = []; st.globalBounds = {};
    showOverlay();
    document.getElementById('pxTitle').textContent = filename;
    document.getElementById('pxListBody').innerHTML = '<div class="sub" style="padding:20px;text-align:center;">Loading 119-byte log frames...</div>';
    setTimeout(() => {
      try {
        const res = JSON.parse(getBridge().loadLogSeries(filename, 8000));
        if (res.error) {
          document.getElementById('pxListBody').innerHTML = `<div class="c-red" style="padding:14px;">${escH(res.error)}</div>`;
          return;
        }
        parseCompactRows(res.frames || [], false);
        if (st.rows.length) st.viewEndTs = st.rows[st.rows.length - 1].ts;
        document.getElementById('pxMeta').textContent = `${st.rows.length} / ${res.total} frames` + (res.step > 1 ? ` (1:${res.step})` : ' (full 1:1)');
        renderListFull();
      } catch (e) {
        document.getElementById('pxListBody').innerHTML = `<div class="c-red" style="padding:14px;">Load error: ${escH(String(e))}</div>`;
      }
    }, 20);
  }

  function showOverlay() {
    const ov = document.getElementById('paramExplorer');
    ov.classList.add('open'); ov.classList.remove('graph-open');
    document.getElementById('pxListView').style.display = 'block';
    document.getElementById('pxGraphView').style.display = 'none';
    document.getElementById('pxTitle').textContent = (st.source === 'LIVE') ? 'All Parameters (Live)' : st.logName;
    document.getElementById('pxMeta').textContent = (st.source === 'LIVE') ? 'Live 119-byte stream' : 'Saved log';
    updatePeekBanner(); buildPresetBar();
  }

  function closeExplorer() {
    st.open = false;
    const ov = document.getElementById('paramExplorer');
    ov.classList.remove('open'); ov.classList.remove('graph-open');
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
      if (v < mn) mn = v; if (v > mx) mx = v;
    }
    const last = p.get(st.rows[st.rows.length - 1]);
    if (last < mn) mn = last; if (last > mx) mx = last;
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
            <div class="px-name">${escH(p.name)}</div>${rng}
          </div>
          <div id="pxv-${p.id}" class="px-val" onclick="window.ParamExplorer.openGraphSingle('${p.id}')">${fmtVal(p, s.latest)}</div>
        </div>`;
      });
    });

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
        showList.forEach(([p, s]) => {
          const chk = st.selected.has(p.id);
          const rng = (s.min != null && st.rows.length > 1) ? `<div class="px-rng">dec ${s.min}..${s.max}</div>` : '';
          html += `<div class="px-row ${chk?'sel':''}">
            <div class="px-chk ${chk?'on':''}" onclick="event.stopPropagation();window.ParamExplorer.toggleSel('${p.id}')">${chk?'✓':''}</div>
            <div class="px-main" onclick="window.ParamExplorer.openGraphSingle('${p.id}')">
              <div class="px-name">${escH(p.name)}</div>${rng}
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
      if (st.selected.size >= 8) { alert('Select up to 8 channels at once.'); return; }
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
    st.plotted = ids.filter(id => ALL_PARAM_MAP[id]).slice(0, 8);
    if (!st.plotted.length) st.plotted = ['rpm'];
    st.customLane = {};
    st.view = 'GRAPH';
    st.cursorSeq = null;
    // Smart default: Overlay for 1-2 channels, Hybrid Grouped ('GROUPED') for 3+ channels (e.g. RPM + MAP + KR1-4)!
    st.graphMode = (st.plotted.length <= 2) ? 'OVERLAY' : 'GROUPED';
    if (st.source === 'LOG' && st.rows.length) {
      st.paused = true; st.winSec = 0; st.viewEndTs = st.rows[st.rows.length - 1].ts;
    } else {
      st.paused = false; st.winSec = 60;
    }
    document.getElementById('pxListView').style.display = 'none';
    document.getElementById('pxGraphView').style.display = 'flex';
    document.getElementById('paramExplorer').classList.add('graph-open');
    document.body.classList.add('cinema-land');
    updateGraphModeBtns();
    updateYLockBtn();
    updateGraphWinBtns();
    updateGraphPauseUi();
    renderGraphLegend();
    drawGraph();
  }

  function updateGraphModeBtns() {
    document.getElementById('pxModeOvl').className = (st.graphMode === 'OVERLAY' ? 'active' : '');
    const bg = document.getElementById('pxModeGrp');
    if (bg) bg.className = (st.graphMode === 'GROUPED' ? 'active' : '');
    document.getElementById('pxModeStk').className = (st.graphMode === 'STACKED' ? 'active' : '');
  }
  function updateYLockBtn() {
    const b = document.getElementById('pxYLockBtn');
    if (!b) return;
    b.textContent = st.yLocked ? 'Y:Lock' : 'Y:Auto';
    b.className = 'btn sm ' + (st.yLocked ? 'accent-tint' : '');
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

  // Build lanes for Hybrid GROUPED mode (auto-groups same family like KR1-4, Trims, Temps, or uses manual L1..L4 overrides)
  function buildHybridLanes(chs) {
    const lanes = [];
    const keyMap = {};
    chs.forEach((p, idx) => {
      const col = TRACE_COLORS[idx % TRACE_COLORS.length];
      const manual = st.customLane[p.id];
      const key = manual ? ('Lane ' + manual) : (p.grp || axisTitle(p));
      if (!keyMap[key]) {
        keyMap[key] = { title: key, items: [] };
        lanes.push(keyMap[key]);
      }
      keyMap[key].items.push({ p, col, idx });
    });
    return lanes;
  }

  function renderGraphLegend() {
    const el = document.getElementById('pxGraphLegend');
    if (!el) return;
    const refRow = (st.cursorSeq != null)
      ? st.rows.find(r => r.seq === st.cursorSeq)
      : (st.rows.length ? st.rows[st.rows.length - 1] : null);

    let html = '';
    if (st.cursorSeq != null && refRow) {
      const tStr = new Date(refRow.ts).toTimeString().split(' ')[0];
      html += `<span class="pill on" style="cursor:pointer;" onclick="window.ParamExplorer.clearCursor()"><b>${tStr}</b> · <span class="${refRow.fuel==='CNG'?'c-grn':'c-amb'}">${refRow.fuel}</span> ×</span>`;
    }
    html += st.plotted.map((id, idx) => {
      const p = ALL_PARAM_MAP[id];
      const col = TRACE_COLORS[idx % TRACE_COLORS.length];
      const rawV = refRow ? p.get(refRow) : null;
      const val = (rawV == null) ? '--' : (p.flag ? (rawV ? 'ON' : 'OFF') : (Number(rawV).toFixed(p.dec) + (p.unit && p.unit !== p.short ? p.unit : '')));
      const lTag = (st.graphMode === 'GROUPED' && st.customLane[id]) ? ` <span style="opacity:.65;">L${st.customLane[id]}</span>` : '';
      return `<span class="pill" style="border-color:${col}66;background:${col}18;color:var(--txt);cursor:pointer;" onclick="window.ParamExplorer.removePlotted('${id}')">` +
        `<span style="width:6px;height:6px;border-radius:50%;background:${col};"></span>` +
        `<span>${escH(p.short || p.name.split(' (')[0])}</span> <b style="color:${col}">${escH(val)}</b>${lTag}` +
        (st.plotted.length > 1 ? ' <span style="opacity:.55;">×</span>' : '') + `</span>`;
    }).join('');
    el.innerHTML = html;
  }

  function initGraphGestures() {
    const c = document.getElementById('pxCanvas');
    if (!c) return;
    let dragActive = false, dragMoved = false, cursorScrub = false;
    let dragStartX = 0, dragStartY = 0, dragStartEndTs = 0, dragSpanMs = 60000;
    let longPressTimer = null, lastTouchMs = 0;
    let pinchDist = 0, pinchWin = 60, pinchFrac = 0.5, pinchTs = 0;

    function clearLongPress() {
      if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
    }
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
    function cursorClientX() {
      if (st.cursorSeq == null || !st.rows.length) return null;
      const cf = st.rows.find(r => r.seq === st.cursorSeq);
      if (!cf) return null;
      const g = st.geom;
      const pW = Math.max(1, c.width - g.padL - g.padR);
      const cx = g.padL + ((cf.ts - g.tStart) / Math.max(1, g.tEnd - g.tStart)) * pW;
      if (cx < g.padL || cx > g.padL + pW) return null;
      const rect = c.getBoundingClientRect();
      return rect.left + (cx / Math.max(1, c.width)) * rect.width;
    }
    // O(log N) binary-search cursor pick for butter-smooth 60 FPS scrubbing!
    function pickAtX(clientX) {
      if (!st.rows.length) return;
      const rect = c.getBoundingClientRect();
      const px = (clientX - rect.left) * (c.width / Math.max(1, rect.width));
      const g = st.geom;
      const frac = Math.max(0, Math.min(1, (px - g.padL) / Math.max(1, c.width - g.padL - g.padR)));
      const targetTs = g.tStart + frac * (g.tEnd - g.tStart);
      let idx = lowerBound(st.rows, targetTs);
      if (idx >= st.rows.length) idx = st.rows.length - 1;
      if (idx > 0 && Math.abs(st.rows[idx - 1].ts - targetTs) < Math.abs(st.rows[idx].ts - targetTs)) idx--;
      const best = st.rows[idx];
      if (st.cursorSeq !== best.seq || st.cursorDragging) {
        st.cursorSeq = best.seq;
        showCursor(best);
        drawGraph();
      }
    }

    c.addEventListener('touchstart', e => {
      if (st.rows.length < 2) return;
      clearLongPress();
      if (e.touches.length === 1) {
        dragActive = true; dragMoved = false; cursorScrub = false;
        dragStartX = e.touches[0].clientX;
        dragStartY = e.touches[0].clientY;
        dragSpanMs = getSpanMs();
        dragStartEndTs = (st.paused || st.source === 'LOG') ? st.viewEndTs : st.rows[st.rows.length - 1].ts;

        // Direct grab if touching near the existing inspect crosshair (±26 CSS px)!
        const existingX = cursorClientX();
        if (existingX != null && Math.abs(dragStartX - existingX) <= 26) {
          cursorScrub = true;
          st.cursorDragging = true;
          pickAtX(dragStartX);
        } else {
          // Tap & hold (~300 ms) anywhere enters smooth inspect-line scrub mode!
          longPressTimer = setTimeout(() => {
            if (!dragActive || dragMoved) return;
            cursorScrub = true;
            st.cursorDragging = true;
            if (navigator.vibrate) { try { navigator.vibrate(18); } catch (_) {} }
            pickAtX(dragStartX);
          }, 300);
        }
      } else if (e.touches.length === 2) {
        dragActive = false; cursorScrub = false; st.cursorDragging = false;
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
        const tx = e.touches[0].clientX, ty = e.touches[0].clientY;
        if (cursorScrub) {
          pickAtX(tx);
          return;
        }
        const dx = tx - dragStartX, dy = ty - dragStartY;
        if (Math.abs(dx) > 7 || Math.abs(dy) > 7) {
          dragMoved = true;
          clearLongPress();
        }
        if (dragMoved) {
          const rect = c.getBoundingClientRect();
          const dt = -(dx / Math.max(1, rect.width)) * dragSpanMs;
          st.paused = true;
          st.viewEndTs = clampEnd(dragStartEndTs + dt, dragSpanMs);
          updateGraphPauseUi();
          drawGraph();
        }
      } else if (e.touches.length === 2 && pinchDist > 0) {
        clearLongPress();
        const d = Math.max(10, Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY));
        st.winSec = Math.max(5, Math.min(7200, Math.round(pinchWin * (pinchDist / d))));
        const ns = st.winSec * 1000;
        st.paused = true;
        st.viewEndTs = clampEnd(pinchTs + (1 - pinchFrac) * ns, ns);
        updateGraphWinBtns(); updateGraphPauseUi(); drawGraph();
      }
    }, { passive: false });

    function endTouch(e) {
      clearLongPress();
      lastTouchMs = Date.now();
      const wasScrub = cursorScrub;
      if (dragActive && !dragMoved && !wasScrub && e.changedTouches && e.changedTouches.length === 1) {
        pickAtX(e.changedTouches[0].clientX);
      }
      dragActive = false; cursorScrub = false; pinchDist = 0;
      if (st.cursorDragging) { st.cursorDragging = false; drawGraph(); }
    }
    c.addEventListener('touchend', endTouch);
    c.addEventListener('touchcancel', endTouch);
    c.addEventListener('click', e => { if (Date.now() - lastTouchMs > 400) pickAtX(e.clientX); });
    window.addEventListener('resize', () => { if (st.open && st.view === 'GRAPH') setTimeout(drawGraph, 60); });
  }

  function showCursor(row) {
    renderGraphLegend();
  }

  // Binary search first index with ts >= target
  function lowerBound(rows, targetTs) {
    let lo = 0, hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rows[mid].ts < targetTs) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  // Draw one trace with plot clipping, gap breaking (>5s), zero-jitter min/max bucketing, and acquisition point dots
  function drawTrace(ctx, rows, i0, i1, p, col, xOf, yOf, pW, dpr) {
    const count = i1 - i0;
    if (count < 1) return;
    const avgPxSpacing = pW / Math.max(1, count);

    ctx.strokeStyle = col;
    ctx.lineWidth = Math.max(1.5, 1.7 * dpr * 0.8);
    ctx.beginPath();

    if (count <= pW * 1.4) {
      // Exact 1:1 raw points — ZERO downsampling jitter!
      let prevTs = -1;
      for (let i = i0; i < i1; i++) {
        const r = rows[i];
        const x = xOf(r.ts), y = yOf(p.get(r));
        if (i === i0 || (prevTs > 0 && r.ts - prevTs > 5000)) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
        prevTs = r.ts;
      }
      ctx.stroke();

      // Draw crisp small acquisition points when spacing is clear (>= 5.5 CSS px)
      if (st.showDots && avgPxSpacing >= 5.5 * dpr) {
        const rad = Math.min(3.2 * dpr, Math.max(1.8 * dpr, avgPxSpacing * 0.14));
        ctx.fillStyle = col;
        ctx.strokeStyle = '#0d1118';
        ctx.lineWidth = Math.max(0.8, 0.9 * dpr);
        for (let i = i0; i < i1; i++) {
          const r = rows[i];
          const x = xOf(r.ts), y = yOf(p.get(r));
          ctx.beginPath();
          ctx.arc(x, y, rad, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }
    } else {
      // Pixel-column min/max envelope: rock-steady during X-pan, never drops a spike!
      const buckets = Math.max(120, Math.floor(pW / Math.max(1, dpr * 0.75)));
      const t0 = st.geom.tStart, t1 = st.geom.tEnd;
      const dt = Math.max(1, t1 - t0);
      let started = false, prevB = -2;
      let curB = -1, bFirst = 0, bLast = 0, bMin = 0, bMax = 0, bX = 0;

      function flushBucket() {
        if (curB < 0) return;
        const yF = yOf(bFirst), yMn = yOf(bMin), yMx = yOf(bMax), yL = yOf(bLast);
        if (!started || curB - prevB > 4) ctx.moveTo(bX, yF);
        else ctx.lineTo(bX, yF);
        if (bMax !== bMin) {
          ctx.lineTo(bX, yMn);
          ctx.lineTo(bX, yMx);
        }
        ctx.lineTo(bX, yL);
        started = true; prevB = curB;
      }

      for (let i = i0; i < i1; i++) {
        const r = rows[i];
        const b = Math.floor(((r.ts - t0) / dt) * buckets);
        const v = p.get(r);
        if (b !== curB) {
          flushBucket();
          curB = b; bFirst = v; bLast = v; bMin = v; bMax = v;
          bX = st.geom.padL + ((b + 0.5) / buckets) * pW;
        } else {
          if (v < bMin) bMin = v;
          if (v > bMax) bMax = v;
          bLast = v;
        }
      }
      flushBucket();
      ctx.stroke();
    }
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

    const chs = st.plotted.map(id => ALL_PARAM_MAP[id]).filter(Boolean);
    const multiLane = ((st.graphMode === 'STACKED' || st.graphMode === 'GROUPED') && chs.length > 1);
    const lanes = multiLane
      ? (st.graphMode === 'GROUPED'
          ? buildHybridLanes(chs)
          : chs.map((p, idx) => ({ title: axisTitle(p), items: [{ p, col: TRACE_COLORS[idx % TRACE_COLORS.length], idx }] })))
      : null;
    const useMultiLane = (lanes && lanes.length > 1);
    const dualOverlay = (!useMultiLane && chs.length >= 2);
    // In wide / landscape multi-lane view, mirror Y-axis numbers on the right edge too!
    const mirrorRightY = (useMultiLane && W >= 520 * dpr);

    const padL = Math.round(36 * dpr);
    const padR = Math.round(((dualOverlay || mirrorRightY) ? 36 : 8) * dpr);
    const padT = Math.round(16 * dpr);
    const padB = Math.round(20 * dpr);
    const pW = W - padL - padR, pH = H - padT - padB;
    const fPx = Math.round(9.5 * dpr);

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

    // Binary search visible slice with 1 neighbor on each side for clean edge continuity
    const i0 = Math.max(0, lowerBound(st.rows, tStart) - 1);
    const i1 = Math.min(st.rows.length, lowerBound(st.rows, tEnd) + 2);
    if (i1 - i0 < 2) return;

    const xOf = ts => padL + ((ts - st.geom.tStart) / (st.geom.tEnd - st.geom.tStart)) * pW;

    function boundsFor(p) {
      if (st.yLocked) return getGlobalBounds(p);
      let mn = Infinity, mx = -Infinity;
      for (let i = i0; i < i1; i++) {
        const v = p.get(st.rows[i]);
        if (v < mn) mn = v; if (v > mx) mx = v;
      }
      return niceBounds(mn, mx, p.flag);
    }

    // Helper: draw higher-contrast fine vertical grid (8 major + 8 minor = 16 vertical divisions!)
    function drawVGrid(topY, botY) {
      ctx.save();
      for (let t = 1; t < 16; t++) {
        const gx = padL + (t / 16) * pW;
        const major = (t % 2 === 0);
        ctx.strokeStyle = major ? '#2f4059' : '#1a2538';
        ctx.lineWidth = Math.max(1, dpr * (major ? 0.75 : 0.5));
        ctx.setLineDash(major ? [3 * dpr, 3 * dpr] : []);
        ctx.beginPath(); ctx.moveTo(gx, topY); ctx.lineTo(gx, botY); ctx.stroke();
      }
      ctx.restore();
    }

    // Helper: draw mid-drive # FUEL vertical switch markers clipped to plot area
    function drawFuelMarkers(topY, botY, showText) {
      for (let i = Math.max(1, i0); i < i1; i++) {
        if (st.rows[i].fuel !== st.rows[i - 1].fuel) {
          const fx = xOf(st.rows[i].ts);
          if (fx < padL || fx > padL + pW) continue;
          ctx.save();
          ctx.strokeStyle = st.rows[i].fuel === 'CNG' ? 'rgba(52,199,123,.65)' : 'rgba(229,169,60,.65)';
          ctx.setLineDash([4 * dpr, 3 * dpr]); ctx.lineWidth = Math.max(1, dpr * 0.9);
          ctx.beginPath(); ctx.moveTo(fx, topY); ctx.lineTo(fx, botY); ctx.stroke();
          if (showText) {
            ctx.fillStyle = st.rows[i].fuel === 'CNG' ? '#34c77b' : '#e5a93c';
            ctx.font = Math.round(9.5 * dpr) + 'px sans-serif'; ctx.textAlign = 'left';
            ctx.fillText(st.rows[i].fuel, fx + 3 * dpr, topY + 11 * dpr);
          }
          ctx.restore();
        }
      }
    }

    const inspectLanes = [];

    if (useMultiLane) {
      const laneGap = Math.round(6 * dpr);
      const laneH = (pH - laneGap * (lanes.length - 1)) / lanes.length;

      lanes.forEach((lane, lIdx) => {
        const top = padT + lIdx * (laneH + laneGap);
        const bot = top + laneH;
        const primary = lane.items[0];
        const allFlags = lane.items.every(it => it.p.flag);

        // Compute shared Y bounds directly from RAW min/max across all traces in this lane (no double rounding, no negative dip!)
        let mn = Infinity, mx = -Infinity;
        if (st.yLocked) {
          lane.items.forEach(it => {
            const r = getGlobalRawRange(it.p);
            if (r.min < mn) mn = r.min;
            if (r.max > mx) mx = r.max;
          });
        } else {
          lane.items.forEach(it => {
            for (let i = i0; i < i1; i++) {
              const v = it.p.get(st.rows[i]);
              if (v < mn) mn = v;
              if (v > mx) mx = v;
            }
          });
        }
        const bnd = niceBounds(mn, mx, allFlags, 4);
        const yOf = v => top + (1 - (v - bnd.min) / Math.max(1e-6, bnd.max - bnd.min)) * laneH;
        inspectLanes.push({ top, bot, yOf, items: lane.items });

        // Alternating horizontal zebra bands between major ticks (makes rows effortlessly trackable across wide landscape screens!)
        const lTicks = bnd.ticks;
        ctx.fillStyle = '#0e141f';
        ctx.fillRect(padL, top, pW, laneH);
        if (!allFlags && lTicks.length >= 2) {
          for (let g = 0; g + 1 < lTicks.length; g++) {
            const yHi = yOf(lTicks[g + 1]);
            const yLo = yOf(lTicks[g]);
            ctx.fillStyle = (g % 2 === 1) ? '#152032' : '#0e141f';
            ctx.fillRect(padL, yHi, pW, Math.max(0, yLo - yHi));
          }
        }
        ctx.strokeStyle = '#33455e'; ctx.lineWidth = Math.max(1, dpr * 0.85);
        ctx.strokeRect(padL, top, pW, laneH);

        // High-contrast V grid (16 divisions) + H grid aligned to exact nice ticks + halfway minor subdivisions!
        drawVGrid(top, bot);
        ctx.save();
        for (let g = 0; g < lTicks.length; g++) {
          const tv = lTicks[g];
          const hy = yOf(tv);
          if (g > 0 && g < lTicks.length - 1) {
            const isZero = (!allFlags && Math.abs(tv) < 1e-6);
            ctx.strokeStyle = isZero ? '#5a708f' : '#384c69';
            ctx.lineWidth = Math.max(1, dpr * (isZero ? 0.95 : 0.8));
            ctx.setLineDash(isZero ? [] : [4 * dpr, 3 * dpr]);
            ctx.beginPath(); ctx.moveTo(padL, hy); ctx.lineTo(padL + pW, hy); ctx.stroke();
          }
          // Minor subdivision halfway to next major tick (doubles horizontal grid density!)
          if (!allFlags && g + 1 < lTicks.length) {
            const midY = yOf((tv + lTicks[g + 1]) * 0.5);
            ctx.strokeStyle = '#202e44';
            ctx.lineWidth = Math.max(1, dpr * 0.55);
            ctx.setLineDash([]);
            ctx.beginPath(); ctx.moveTo(padL, midY); ctx.lineTo(padL + pW, midY); ctx.stroke();
          }
        }
        ctx.restore();

        // Zero reference line if 0 is strictly inside range and not already on a tick
        if (!allFlags && bnd.min < 0 && bnd.max > 0 && !lTicks.some(tv => Math.abs(tv) < 1e-6)) {
          const y0 = yOf(0);
          ctx.strokeStyle = '#5a708f'; ctx.lineWidth = Math.max(1, dpr * 0.9);
          ctx.beginPath(); ctx.moveTo(padL, y0); ctx.lineTo(padL + pW, y0); ctx.stroke();
        }

        // Exact Y-axis tick labels (mirrored on RIGHT edge too in wide landscape view!)
        ctx.font = Math.round((laneH < 70 * dpr ? 8.5 : 9) * dpr) + 'px sans-serif';
        const minLabelGap = 13 * dpr;
        let lastLabelY = -9999;
        for (let g = lTicks.length - 1; g >= 0; g--) {
          const tv = lTicks[g];
          const isTop = (g === lTicks.length - 1);
          const isBot = (g === 0);
          const ly = isTop ? (top + 7 * dpr) : (isBot ? (bot - 2 * dpr) : (yOf(tv) + 3 * dpr));
          if (!isTop && !isBot) {
            if (Math.abs(ly - lastLabelY) < minLabelGap) continue;
            if (Math.abs(ly - (bot - 2 * dpr)) < minLabelGap) continue;
          }
          const lbl = fmtTick(primary.p, tv);
          ctx.fillStyle = isTop ? (lane.items.length === 1 ? primary.col : '#dbe4f0') : (isBot ? '#a3b3c9' : '#8a9cb5');
          ctx.textAlign = 'right';
          ctx.fillText(lbl, padL - 4 * dpr, ly);
          if (mirrorRightY) {
            ctx.textAlign = 'left';
            ctx.fillText(lbl, padL + pW + 4 * dpr, ly);
          }
          lastLabelY = ly;
        }

        // Lane header showing title + color-coded member names if grouped (e.g., "Knock (°): KR1 · KR2 · KR3 · KR4")
        ctx.textAlign = 'left';
        ctx.font = '600 ' + Math.round(9 * dpr) + 'px sans-serif';
        if (lane.items.length === 1) {
          ctx.fillStyle = primary.col;
          ctx.fillText(axisTitle(primary.p), padL + 5 * dpr, top + 10 * dpr);
        } else {
          let hx = padL + 5 * dpr;
          ctx.fillStyle = '#94a3b8';
          const prefix = lane.title + ': ';
          ctx.fillText(prefix, hx, top + 10 * dpr);
          hx += ctx.measureText(prefix).width;
          lane.items.forEach((it, k) => {
            ctx.fillStyle = it.col;
            const seg = (k > 0 ? ' · ' : '') + (it.p.short || it.p.id);
            ctx.fillText(seg, hx, top + 10 * dpr);
            hx += ctx.measureText(seg).width;
          });
        }

        // Strict clip to lane box — zero bleed on X-pan!
        ctx.save();
        ctx.beginPath(); ctx.rect(padL, top, pW, laneH); ctx.clip();
        drawFuelMarkers(top, bot, lIdx === 0);
        lane.items.forEach(it => {
          drawTrace(ctx, st.rows, i0, i1, it.p, it.col, xOf, yOf, pW, dpr);
        });
        ctx.restore();
      });
    } else {
      // OVERLAY mode with alternating horizontal zebra bands, crisp high-contrast H+V grid, and real color-coded Left & Right Y-axes!
      const bnds = chs.map(p => boundsFor(p));
      const b0 = bnds[0], p0 = chs[0], col0 = TRACE_COLORS[0];
      const ticks0 = b0.ticks;

      // Alternating horizontal zebra bands
      ctx.fillStyle = '#0e141f';
      ctx.fillRect(padL, padT, pW, pH);
      if (!p0.flag && ticks0.length >= 2) {
        for (let g = 0; g + 1 < ticks0.length; g++) {
          const yHi = padT + (1 - (ticks0[g + 1] - b0.min) / Math.max(1e-6, b0.max - b0.min)) * pH;
          const yLo = padT + (1 - (ticks0[g] - b0.min) / Math.max(1e-6, b0.max - b0.min)) * pH;
          ctx.fillStyle = (g % 2 === 1) ? '#152032' : '#0e141f';
          ctx.fillRect(padL, yHi, pW, Math.max(0, yLo - yHi));
        }
      }
      ctx.strokeStyle = '#33455e'; ctx.lineWidth = Math.max(1, dpr * 0.85);
      ctx.strokeRect(padL, padT, pW, pH);

      // High-contrast H + V Gridlines + Real Y-Axis Ticks
      drawVGrid(padT, padT + pH);
      ctx.font = fPx + 'px sans-serif';

      // Axis unit headers above Left Y (Ch 1) and Right Y (Ch 2)
      ctx.fillStyle = col0; ctx.textAlign = 'left';
      ctx.font = '600 ' + Math.round(9.5 * dpr) + 'px sans-serif';
      ctx.fillText(axisTitle(p0), padL, padT - 4 * dpr);

      if (dualOverlay) {
        const p1 = chs[1], col1 = TRACE_COLORS[1];
        ctx.fillStyle = col1; ctx.textAlign = 'right';
        ctx.fillText(axisTitle(p1), padL + pW, padT - 4 * dpr);
      }

      ctx.font = fPx + 'px sans-serif';
      for (let g = 0; g < ticks0.length; g++) {
        const tv = ticks0[g];
        const yy = padT + (1 - (tv - b0.min) / Math.max(1e-6, b0.max - b0.min)) * pH;
        const isZero = (!p0.flag && Math.abs(tv) < 1e-6);
        ctx.save();
        ctx.strokeStyle = isZero ? '#5a708f' : '#384c69';
        ctx.lineWidth = Math.max(1, dpr * (isZero ? 0.95 : 0.75));
        if (!isZero) ctx.setLineDash([4 * dpr, 3 * dpr]);
        ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + pW, yy); ctx.stroke();
        ctx.restore();

        // Subtle minor horizontal subdivision halfway to next tick!
        if (g + 1 < ticks0.length) {
          const midTv = (tv + ticks0[g + 1]) * 0.5;
          const myy = padT + (1 - (midTv - b0.min) / Math.max(1e-6, b0.max - b0.min)) * pH;
          ctx.strokeStyle = '#202e44';
          ctx.lineWidth = Math.max(1, dpr * 0.55);
          ctx.beginPath(); ctx.moveTo(padL, myy); ctx.lineTo(padL + pW, myy); ctx.stroke();
        }

        // Left Y label (Channel 1 real values!)
        ctx.fillStyle = dualOverlay ? col0 : '#a3b3c9';
        ctx.textAlign = 'right';
        ctx.fillText(fmtTick(p0, tv), padL - 4 * dpr, yy + 3 * dpr);
      }

      // Right Y labels (Channel 2 real values!)
      if (dualOverlay) {
        const b1 = bnds[1], p1 = chs[1], col1 = TRACE_COLORS[1];
        ctx.fillStyle = col1; ctx.textAlign = 'left';
        b1.ticks.forEach(tv => {
          const yy = padT + (1 - (tv - b1.min) / Math.max(1e-6, b1.max - b1.min)) * pH;
          ctx.fillText(fmtTick(p1, tv), padL + pW + 4 * dpr, yy + 3 * dpr);
        });
      }

      // STRICT CLIP to plot box — zero X-pan bleed!
      ctx.save();
      ctx.beginPath(); ctx.rect(padL, padT, pW, pH); ctx.clip();
      drawFuelMarkers(padT, padT + pH, true);
      chs.forEach((p, idx) => {
        const b = bnds[idx];
        const yOf = v => padT + (1 - (v - b.min) / Math.max(1e-6, b.max - b.min)) * pH;
        drawTrace(ctx, st.rows, i0, i1, p, TRACE_COLORS[idx % TRACE_COLORS.length], xOf, yOf, pW, dpr);
      });
      ctx.restore();

      inspectLanes.push({
        top: padT, bot: padT + pH, yOf: null,
        items: chs.map((p, idx) => {
          const b = bnds[idx];
          return { p, col: TRACE_COLORS[idx % TRACE_COLORS.length], yOf: v => padT + (1 - (v - b.min) / Math.max(1e-6, b.max - b.min)) * pH };
        })
      });
    }

    // X-Axis Time Labels (edge-aligned so leftmost/rightmost timestamps never clip!)
    ctx.fillStyle = '#94a3b8'; ctx.font = fPx + 'px sans-serif';
    for (let t = 0; t <= 4; t++) {
      const ts = st.geom.tStart + (t / 4) * (st.geom.tEnd - st.geom.tStart);
      ctx.textAlign = (t === 0 ? 'left' : (t === 4 ? 'right' : 'center'));
      ctx.fillText(fTime(ts), padL + (t / 4) * pW, H - Math.round(5 * dpr));
    }

    // Movable Inspection Crosshair + Intersection Dots + Live Floating Inline Value Callouts!
    if (st.cursorSeq != null) {
      const cf = st.rows.find(r => r.seq === st.cursorSeq);
      if (cf) {
        const cx = xOf(cf.ts);
        if (cx >= padL && cx <= padL + pW) {
          const active = st.cursorDragging;
          ctx.save();
          ctx.strokeStyle = active ? '#60a5fa' : '#93c5fd';
          ctx.lineWidth = Math.max(1.2, (active ? 1.6 : 1.15) * dpr);
          ctx.setLineDash(active ? [] : [3 * dpr, 3 * dpr]);
          ctx.beginPath(); ctx.moveTo(cx, padT); ctx.lineTo(cx, padT + pH); ctx.stroke();
          ctx.restore();

          // Draggable handle pill at top of crosshair ("◀ HH:MM:SS ▶")
          const tLbl = (active ? '◀ ' : '◂ ') + fTime(cf.ts) + (active ? ' ▶' : ' ▸');
          ctx.font = '600 ' + Math.round(8.5 * dpr) + 'px sans-serif';
          const tw = ctx.measureText(tLbl).width + 10 * dpr;
          const th = 13 * dpr;
          const hx = Math.max(padL, Math.min(padL + pW - tw, cx - tw / 2));
          const hy = Math.max(1 * dpr, padT - th + 1 * dpr);
          ctx.fillStyle = active ? '#2563eb' : '#1b2a42';
          ctx.strokeStyle = active ? '#93c5fd' : '#4b6587';
          ctx.lineWidth = Math.max(1, 0.9 * dpr);
          ctx.fillRect(hx, hy, tw, th);
          ctx.strokeRect(hx, hy, tw, th);
          ctx.fillStyle = '#f1f5f9';
          ctx.textAlign = 'center';
          ctx.fillText(tLbl, hx + tw / 2, hy + th - 3.5 * dpr);

          // Highlighted dots on every trace + crisp inline value badge right beside the crosshair!
          const flipLeft = (cx > padL + pW * 0.72);
          ctx.font = '600 ' + Math.round(8.5 * dpr) + 'px sans-serif';
          inspectLanes.forEach(il => {
            const parts = [];
            il.items.forEach(it => {
              const v = it.p.get(cf);
              const fn = it.yOf || il.yOf;
              const py = Math.max(il.top + 2 * dpr, Math.min(il.bot - 2 * dpr, fn(v)));
              // Intersection ring dot
              ctx.beginPath();
              ctx.arc(cx, py, 3.6 * dpr, 0, Math.PI * 2);
              ctx.fillStyle = it.col;
              ctx.fill();
              ctx.strokeStyle = '#0d1118';
              ctx.lineWidth = 1.2 * dpr;
              ctx.stroke();

              const vTxt = it.p.flag ? (v ? 'ON' : 'OFF') : (Number(v).toFixed(it.p.dec) + (it.p.unit && it.p.unit !== it.p.short ? it.p.unit : ''));
              parts.push({ lbl: (il.items.length > 1 ? ((it.p.short || it.p.id) + ' ') : '') + vTxt, col: it.col, py, v });
            });

            // Compact inline floating callout inside each lane (shows active values right next to your finger!)
            if (useMultiLane && parts.length) {
              // If grouped lane has >2 items (like KR1-4), show nonzero ones first or compact single line
              const showParts = (parts.length > 2)
                ? (parts.filter(x => Math.abs(x.v) > 1e-6).length ? parts.filter(x => Math.abs(x.v) > 1e-6) : [parts[0]])
                : parts;
              const lineH = 12 * dpr;
              const boxH = showParts.length * lineH + 4 * dpr;
              let maxW = 0;
              showParts.forEach(sp => { maxW = Math.max(maxW, ctx.measureText(sp.lbl).width); });
              const boxW = maxW + 10 * dpr;
              const bx = flipLeft ? (cx - boxW - 7 * dpr) : (cx + 7 * dpr);
              const anchorY = showParts[0].py;
              const by = Math.max(il.top + 13 * dpr, Math.min(il.bot - boxH - 2 * dpr, anchorY - boxH / 2));

              ctx.fillStyle = 'rgba(13, 17, 24, 0.88)';
              ctx.strokeStyle = active ? '#60a5fa' : '#33455e';
              ctx.lineWidth = Math.max(1, 0.8 * dpr);
              ctx.fillRect(bx, by, boxW, boxH);
              ctx.strokeRect(bx, by, boxW, boxH);
              ctx.textAlign = 'left';
              showParts.forEach((sp, idx) => {
                ctx.fillStyle = sp.col;
                ctx.fillText(sp.lbl, bx + 5 * dpr, by + (idx + 1) * lineH);
              });
            }
          });
        }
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
    const all = PARAMS.concat(RAW_PARAMS).filter(p => !q || p.name.toLowerCase().includes(q) || p.id.includes(q));
    // Pin active channels to the top so Auto / L1..L4 lane assignment is 1 tap away!
    const list = q ? all : all.filter(p => st.plotted.includes(p.id)).concat(all.filter(p => !st.plotted.includes(p.id)));
    const hint = (!q && st.plotted.length)
      ? `<div class="sub" style="padding:2px 2px 6px;font-size:10.5px;">Active channels pinned at top — tap <b>Auto / L1–L4</b> to group traces into shared lanes.</div>` : '';
    document.getElementById('pxChList').innerHTML = hint + list.slice(0, 80).map(p => {
      const on = st.plotted.includes(p.id);
      const lVal = st.customLane[p.id] ? ('L' + st.customLane[p.id]) : 'Auto';
      const lBtn = on
        ? `<span class="px-lane-tag" onclick="event.stopPropagation();window.ParamExplorer.cycleLane('${p.id}')">${lVal}</span>` : '';
      return `<div class="px-row ${on?'sel':''}" onclick="window.ParamExplorer.togglePlotted('${p.id}')">
        <div class="px-chk ${on?'on':''}">${on?'✓':''}</div>
        <div class="px-main"><div class="px-name">${escH(p.name)}</div><div class="px-rng">${escH(p.cat)}${p.grp?' · '+escH(p.grp):''}</div></div>
        ${lBtn}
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
    toggleYLock: () => { st.yLocked = !st.yLocked; updateYLockBtn(); drawGraph(); },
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
      updateGraphPauseUi(); renderGraphLegend(); drawGraph();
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
    clearCursor: () => { st.cursorSeq = null; renderGraphLegend(); drawGraph(); },
    toggleChannelPicker: toggleChannelPicker,
    onChSearch: renderChannelPickerList,
    cycleLane: id => {
      const cur = st.customLane[id] || 0;
      const next = (cur + 1) % 5; // 0=Auto, 1..4=L1..L4
      if (next === 0) delete st.customLane[id];
      else st.customLane[id] = next;
      st.graphMode = 'GROUPED';
      updateGraphModeBtns();
      renderChannelPickerList();
      renderGraphLegend();
      drawGraph();
    },
    togglePlotted: id => {
      const i = st.plotted.indexOf(id);
      if (i >= 0) { if (st.plotted.length > 1) { st.plotted.splice(i, 1); delete st.customLane[id]; } }
      else { if (st.plotted.length >= 8) { alert('Max 8 traces at once.'); return; } st.plotted.push(id); }
      renderChannelPickerList(); drawGraph();
    },
    removePlotted: id => {
      if (st.plotted.length <= 1) return;
      st.plotted = st.plotted.filter(x => x !== id);
      delete st.customLane[id];
      drawGraph();
    }
  };
})();
