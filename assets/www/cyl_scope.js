/*
 * OpenECU Diag — Master 21 02 Cylinder Balance & Misfire Scope (v3.0)
 *
 * Physics & Signal Processing:
 *  - Firing order 1-3-4-2 (indices [0, 2, 3, 1])
 *  - Two-Stage Causal Carry-Over Canceller (Net Deficit %):
 *      Stage 1 (Same-frame flywheel inertia): carry_same = 0.48 * max(0, raw[prev])
 *      Stage 2 (ME7 RAM ring-buffer wrap):    carry_wrap = 0.42 * prevFrame.raw[prev]
 *              when prevFrame is within 650ms, prevFrame.raw[prev] > 0.6%, and raw[prev] recovered
 *      net[i] = raw[i] - max(carry_same, carry_wrap)
 *  - Firing-order torque delta (Bosch LU style): dT[i] = (T[i] - T[prev]) / mean * 100%
 *  - Transient RPM guard: |dRPM/dt| > 150 rpm/s shaded & excluded from fault verdict
 *  - Optional 2s Exponential Moving Average (EMA) smoothing (resets cleanly across >2s gaps)
 *
 * Visualization:
 *  - 4-Lane Stacked (default, ordered C1 -> C3 -> C4 -> C2) + Overlay (with tap-to-solo dimming)
 *  - Clean round Y-ticks, two-tone zebra bands, strict plot clipping, mirrored right ticks in landscape
 *  - Movable long-press / direct-grab crosshair synced to a Single-Cycle Colored Firing-Order Strip
 *  - Auto Diagnostic Verdict, Window/Full firing-order bars, RPM-Band & Warmup Matrix, Filterable Root Events
 */
(function () {
  'use strict';

  const CYL_COLORS = ['#60a5fa', '#34c77b', '#e05d5d', '#e5a93c'];
  const CYL_NAMES  = ['C1', 'C2', 'C3', 'C4'];
  const RPM_COLOR  = '#a78bfa';
  const FIRE_ORDER = [0, 2, 3, 1]; // C1 -> C3 -> C4 -> C2
  const PREV_CYL   = [1, 3, 0, 2]; // prev(C1)=C2, prev(C2)=C4, prev(C3)=C1, prev(C4)=C3
  const NEXT_CYL   = [2, 0, 3, 1]; // next(C1)=C3, next(C2)=C1, next(C3)=C4, next(C4)=C2

  const ALPHA_SAME = 0.48;
  const BETA_WRAP  = 0.42;
  const TRANS_RPM_S = 150;

  let source = 'LIVE';          // 'LIVE' | 'SAVED'
  let loadedFile = '';
  let loadedMeta = null;
  let pickerOpen = true;

  let hist = [];                // processed frame objects
  let rawEpoch = 0;
  let lastSeq = 0;
  let lastLiveStats = null;
  let modeRunning = false;
  let baselineStats = null;

  // View & display state (Smart defaults: 4-Lane + Net % De-Carried!)
  let layout = 'LANES';         // 'LANES' | 'OVERLAY'
  let plotMode = 'NET';         // 'NET' | 'RAW' | 'DT' | 'MS'
  let smoothOn = false;         // 2s EMA ribbon toggle
  let showRpm = true;
  let soloCyl = -1;             // -1 = all visible, 0..3 = solo highlighted in Overlay
  let traces = [true, true, true, true];

  // Time window & crosshair
  let paused = false;
  let winSec = 30;              // 0 = All
  let viewEndTs = 0;
  let cursorSeq = null;
  let scopeGeom = { padL: 48, padR: 12, padT: 14, padB: 22, tStart: 0, tEnd: 1, W: 340, H: 300, dpr: 1 };

  // Stats scope & event filters
  let statsScope = 'WIN';       // 'WIN' | 'ALL'
  let evCylFilter = -1;         // -1 = All, 0..3 = C1..C4
  let evRootOnly = true;
  let evSort = 'WORST';         // 'WORST' | 'TIME'

  // Cached derived events & window stats
  let allEvents = [];
  let lastViewRange = { start: 0, end: 0 };

  function B() { return window.AndroidBridge; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function fmtSign(v, dec) {
    const d = dec == null ? 1 : dec;
    return (v >= 0 ? '+' : '') + Number(v || 0).toFixed(d);
  }
  function fTime(ts) {
    const d = new Date(ts);
    return d.toTimeString().split(' ')[0];
  }
  function fTimeMs(ts) {
    const d = new Date(ts);
    return d.toTimeString().split(' ')[0] + '.' + String(Math.floor(Math.abs(ts) % 1000)).padStart(3, '0');
  }
  function median(arr) {
    if (!arr || !arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b);
    const m = s.length >> 1;
    return (s.length & 1) ? s[m] : (s[m - 1] + s[m]) * 0.5;
  }

  function niceBounds(mn, mx, targetTicks, symmetricZero) {
    if (!isFinite(mn) || !isFinite(mx)) return { min: -2, max: 4, ticks: [-2, 0, 2, 4], step: 2 };
    if (Math.abs(mx - mn) < 0.05) { mn -= 1; mx += 1; }
    const divs = targetTicks || 4;
    const rawStep = (mx - mn) / divs;
    const pow = Math.pow(10, Math.floor(Math.log10(Math.max(1e-6, rawStep))));
    const frac = rawStep / pow;
    const nf = frac <= 1 ? 1 : (frac <= 1.5 ? 1.5 : (frac <= 2 ? 2 : (frac <= 2.5 ? 2.5 : (frac <= 5 ? 5 : 10))));
    const step = nf * pow;
    let nMin = Math.floor(mn / step) * step;
    let nMax = Math.ceil(mx / step) * step;
    if (symmetricZero) {
      const m = Math.max(Math.abs(nMin), Math.abs(nMax), step);
      nMin = -m; nMax = m;
    }
    const ticks = [];
    for (let v = nMin; v <= nMax + step * 0.001 && ticks.length < 14; v += step) {
      ticks.push(Math.round(v * 1000) / 1000);
    }
    return { min: nMin, max: ticks[ticks.length - 1] || nMax, ticks, step };
  }

  // ==================== SIGNAL PROCESSING ENGINE ====================
  function processAllFrames() {
    const n = hist.length;
    if (!n) { allEvents = []; return; }

    let emaNet = [0, 0, 0, 0], emaRaw = [0, 0, 0, 0], emaDt = [0, 0, 0, 0], emaMs = [0, 0, 0, 0];
    let emaInit = false;

    for (let idx = 0; idx < n; idx++) {
      const f = hist[idx];
      const prev = idx > 0 ? hist[idx - 1] : null;
      const next = idx < n - 1 ? hist[idx + 1] : null;

      // Local RPM rate of change (rpm/s) for transient guard
      let dRpmS = 0;
      if (prev && next) {
        const dt = (next.ts - prev.ts) / 1000.0;
        if (dt > 0.04 && dt < 2.0) dRpmS = (next.rpm - prev.rpm) / dt;
      } else if (prev) {
        const dt = (f.ts - prev.ts) / 1000.0;
        if (dt > 0.04 && dt < 1.5) dRpmS = (f.rpm - prev.rpm) / dt;
      }
      f.dRpmS = dRpmS;
      f.trans = Math.abs(dRpmS) > TRANS_RPM_S;

      const dtPrev = prev ? (f.ts - prev.ts) / 1000.0 : 99;
      const hasAdjPrev = prev && dtPrev > 0.02 && dtPrev < 0.65;
      const meanUs = Math.max(1, f.meanUs);

      const net = [0, 0, 0, 0];
      const carry = [0, 0, 0, 0];
      const carrySrc = [-1, -1, -1, -1];
      const dtPct = [0, 0, 0, 0];

      for (let i = 0; i < 4; i++) {
        const p = PREV_CYL[i];
        const sameC = ALPHA_SAME * Math.max(0, f.pct[p]);
        let wrapC = 0;
        if (hasAdjPrev && prev.pct[p] > 0.6 && f.pct[p] < prev.pct[p] * 0.65) {
          wrapC = BETA_WRAP * prev.pct[p];
        }
        const cEst = Math.max(sameC, wrapC);
        carry[i] = cEst;
        carrySrc[i] = cEst >= 0.35 ? p : -1;
        net[i] = f.pct[i] - cEst;
        dtPct[i] = ((f.us[i] - f.us[p]) / meanUs) * 100.0;
      }
      f.net = net;
      f.carry = carry;
      f.carrySrc = carrySrc;
      f.dt = dtPct;

      // 2.0s Exponential Moving Average (resets across pauses > 2.0s)
      if (!emaInit || dtPrev > 2.0 || dtPrev <= 0) {
        for (let i = 0; i < 4; i++) {
          emaNet[i] = net[i];
          emaRaw[i] = f.pct[i];
          emaDt[i]  = dtPct[i];
          emaMs[i]  = f.us[i] / 1000.0;
        }
        emaInit = true;
      } else {
        const a = 1 - Math.exp(-dtPrev / 2.0);
        for (let i = 0; i < 4; i++) {
          emaNet[i] += a * (net[i] - emaNet[i]);
          emaRaw[i] += a * (f.pct[i] - emaRaw[i]);
          emaDt[i]  += a * (dtPct[i] - emaDt[i]);
          emaMs[i]  += a * ((f.us[i] / 1000.0) - emaMs[i]);
        }
      }
      f.emaNet = emaNet.slice();
      f.emaRaw = emaRaw.slice();
      f.emaDt  = emaDt.slice();
      f.emaMs  = emaMs.slice();
    }

    // Extract deduplicated root-cause & carry-over spike events
    const evs = [];
    const lastEvTs = [0, 0, 0, 0];
    for (let idx = 0; idx < n; idx++) {
      const f = hist[idx];
      if (f.trans) continue;
      // Check root spikes (net >= 1.2%)
      let bestRoot = -1, bestNet = 1.19;
      for (let i = 0; i < 4; i++) {
        if (f.net[i] > bestNet) { bestNet = f.net[i]; bestRoot = i; }
      }
      if (bestRoot >= 0 && (f.ts - lastEvTs[bestRoot] >= 700)) {
        lastEvTs[bestRoot] = f.ts;
        const fol = NEXT_CYL[bestRoot];
        const hasCarry = f.pct[fol] >= 0.45 && f.carry[fol] >= 0.45;
        evs.push({
          seq: f.seq, ts: f.ts, cyl: bestRoot, rpm: f.rpm,
          net: Math.round(f.net[bestRoot] * 100) / 100,
          raw: Math.round(f.pct[bestRoot] * 100) / 100,
          carry: Math.round(f.carry[bestRoot] * 100) / 100,
          isRoot: true,
          severity: f.net[bestRoot] >= 1.5 ? 'MISS' : 'DIP',
          follower: hasCarry ? fol : -1,
          fromCyl: -1
        });
      } else {
        // Also record pure carry-over shadows if user toggles off "Root Only"
        for (let i = 0; i < 4; i++) {
          if (f.pct[i] >= 1.35 && f.net[i] < 1.0 && f.carry[i] >= 0.5 && (f.ts - lastEvTs[i] >= 900)) {
            lastEvTs[i] = f.ts;
            evs.push({
              seq: f.seq, ts: f.ts, cyl: i, rpm: f.rpm,
              net: Math.round(f.net[i] * 100) / 100,
              raw: Math.round(f.pct[i] * 100) / 100,
              carry: Math.round(f.carry[i] * 100) / 100,
              isRoot: false,
              severity: 'CARRY',
              follower: -1,
              fromCyl: PREV_CYL[i]
            });
          }
        }
      }
    }
    allEvents = evs;
  }

  function frameVal(f, cylIdx) {
    if (smoothOn) {
      if (plotMode === 'NET') return f.emaNet[cylIdx];
      if (plotMode === 'RAW') return f.emaRaw[cylIdx];
      if (plotMode === 'DT')  return f.emaDt[cylIdx];
      return f.emaMs[cylIdx];
    }
    if (plotMode === 'NET') return f.net[cylIdx];
    if (plotMode === 'RAW') return f.pct[cylIdx];
    if (plotMode === 'DT')  return f.dt[cylIdx];
    return f.us[cylIdx] / 1000.0;
  }

  function computeRangeStats(frames) {
    const steady = [];
    let transCnt = 0;
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].trans) transCnt++;
      else steady.push(frames[i]);
    }
    const use = steady.length >= 3 ? steady : frames;
    const n = use.length;
    const netArr = [[], [], [], []], rawArr = [[], [], [], []];
    const netMax = [-99, -99, -99, -99], rawMax = [-99, -99, -99, -99];
    const rootDip = [0, 0, 0, 0], rootMiss = [0, 0, 0, 0];
    const rawSpike = [0, 0, 0, 0], carryShadow = [0, 0, 0, 0];
    let rpmSum = 0, meanSum = 0;

    for (let idx = 0; idx < n; idx++) {
      const f = use[idx];
      rpmSum += f.rpm;
      meanSum += f.meanUs;
      for (let i = 0; i < 4; i++) {
        netArr[i].push(f.net[i]);
        rawArr[i].push(f.pct[i]);
        if (f.net[i] > netMax[i]) netMax[i] = f.net[i];
        if (f.pct[i] > rawMax[i]) rawMax[i] = f.pct[i];
        if (f.net[i] >= 0.8) rootDip[i]++;
        if (f.net[i] >= 1.5) rootMiss[i]++;
        if (f.pct[i] >= 1.2) {
          rawSpike[i]++;
          if (f.net[i] < 1.0 && f.carry[i] >= 0.45) carryShadow[i]++;
        }
      }
    }

    const netMed = [0, 1, 2, 3].map(i => median(netArr[i]));
    const rawMed = [0, 1, 2, 3].map(i => median(rawArr[i]));
    return {
      n, total: frames.length, transCnt,
      avgRpm: n ? Math.round(rpmSum / n) : 0,
      avgMeanMs: n ? (meanSum / n) / 1000.0 : 0,
      netMed, rawMed,
      netMax: netMax.map(v => v < -50 ? 0 : v),
      rawMax: rawMax.map(v => v < -50 ? 0 : v),
      rootDip, rootMiss, rawSpike, carryShadow,
      // Baseline compatibility fields
      avgPct: netMed.map(v => Math.round(v * 100) / 100)
    };
  }

  // ==================== UI & CONTROLS ====================
  function updateHeaderCompact() {
    const picker = document.getElementById('cylSavedPicker');
    const bar = document.getElementById('cylCompactBar');
    if (!picker || !bar) return;
    if (source === 'SAVED' && loadedFile && !pickerOpen) {
      picker.style.display = 'none';
      bar.style.display = 'flex';
      const lbl = document.getElementById('cylCompactName');
      const fuel = (loadedMeta && loadedMeta.fuel) ? `[${loadedMeta.fuel}] ` : '';
      if (lbl) lbl.textContent = fuel + loadedFile;
    } else {
      picker.style.display = 'block';
      bar.style.display = 'none';
    }
  }

  function togglePicker(open) {
    pickerOpen = (open == null) ? !pickerOpen : !!open;
    updateHeaderCompact();
  }

  function setSource(src) {
    source = src;
    document.getElementById('cylSrcLive').className = (src === 'LIVE' ? 'active' : '');
    document.getElementById('cylSrcSaved').className = (src === 'SAVED' ? 'active' : '');
    document.getElementById('cylLiveControls').style.display = (src === 'LIVE' ? 'block' : 'none');
    document.getElementById('cylSavedControls').style.display = (src === 'SAVED' ? 'block' : 'none');
    cursorSeq = null;
    hideInspector();
    if (src === 'SAVED') {
      pickerOpen = !loadedFile;
      updateHeaderCompact();
      refreshBalanceLogs(true);
    } else {
      loadedFile = '';
      loadedMeta = null;
      rawEpoch = -1; hist = []; allEvents = []; lastSeq = 0;
      paused = false; winSec = 30;
      updateWinButtons();
      syncLiveHistory();
      renderAll();
    }
  }

  function refreshBalanceLogs(autoLoad) {
    try {
      const list = JSON.parse(B().listBalanceLogs());
      const sel = document.getElementById('selBalLog');
      const prev = sel.value || loadedFile;
      if (!list.length) {
        sel.innerHTML = '<option value="">No saved 21 02 logs in CheryA21_Logs/2102/</option>';
        document.getElementById('cylSavedMeta').textContent = 'Record a 21 02 session and tap Save CSV to analyze it here.';
        pickerOpen = true;
        updateHeaderCompact();
        if (source === 'SAVED') {
          hist = []; allEvents = []; loadedFile = '';
          renderAll();
        }
        return;
      }
      sel.innerHTML = list.map(x =>
        `<option value="${esc(x.name)}">[${esc(x.fuel)}] ${esc(x.name)} (${x.sizeKb} KB)</option>`
      ).join('');
      if (prev && list.some(x => x.name === prev)) sel.value = prev;
      if (autoLoad) loadSelectedBalLog();
    } catch (e) {
      const m = document.getElementById('cylSavedMeta');
      if (m) m.innerHTML = `<span class="c-red">List error: ${esc(String(e))}</span>`;
    }
  }

  function loadSelectedBalLog() {
    const sel = document.getElementById('selBalLog');
    const fn = sel ? sel.value : '';
    if (!fn) return;
    const metaEl = document.getElementById('cylSavedMeta');
    if (metaEl) metaEl.textContent = 'Loading ' + fn + '...';
    setTimeout(() => {
      try {
        const res = JSON.parse(B().loadBalanceLog(fn));
        if (res.error) {
          if (metaEl) metaEl.innerHTML = `<span class="c-red">${esc(res.error)}</span>`;
          return;
        }
        loadedFile = fn;
        loadedMeta = res.meta || null;
        hist = [];
        lastSeq = 0;
        const arr = res.frames || [];
        for (let i = 0; i < arr.length; i++) {
          const a = arr[i];
          hist.push({
            seq: a[0], ts: a[1], rpm: a[2], meanUs: a[3],
            us: [a[4], a[5], a[6], a[7]],
            pct: [a[8], a[9], a[10], a[11]]
          });
        }
        processAllFrames();
        paused = true;
        winSec = 0;
        if (hist.length) viewEndTs = hist[hist.length - 1].ts;
        cursorSeq = null;
        hideInspector();
        pickerOpen = false;
        updateHeaderCompact();
        const rootCnt = allEvents.filter(e => e.isRoot).length;
        if (metaEl) metaEl.textContent = `${hist.length} running frames · ${rootCnt} root spikes`;
        updateWinButtons();
        renderAll();
      } catch (e) {
        if (metaEl) metaEl.innerHTML = `<span class="c-red">Load error: ${esc(String(e))}</span>`;
      }
    }, 15);
  }

  function deleteSelectedBalLog() {
    const fn = document.getElementById('selBalLog').value;
    if (!fn || !confirm('Delete 21 02 log?\n' + fn)) return;
    B().deleteBalanceLog(fn);
    loadedFile = '';
    pickerOpen = true;
    refreshBalanceLogs(true);
  }

  function startLive() {
    if (source !== 'LIVE') setSource('LIVE');
    paused = false;
    cursorSeq = null;
    hideInspector();
    updatePauseUi();
    if (typeof window.setMode === 'function') window.setMode('CYL_BALANCE');
  }

  function resetLive() {
    B().resetCylStats();
    hist = []; allEvents = []; lastSeq = 0; cursorSeq = null; paused = false;
    hideInspector();
    renderAll();
  }

  function saveCsv() {
    try {
      const r = B().saveBalanceCsv();
      if (r.startsWith('OK:')) {
        refreshBalanceLogs(false);
        alert('Saved 21 02 CSV:\nCheryA21_Logs/' + r.substring(3));
      } else alert(r);
    } catch (e) { alert('Save failed: ' + e); }
  }

  function syncLiveHistory() {
    try {
      const h = JSON.parse(B().getBalanceHistory(lastSeq));
      let changed = false;
      if (h.epoch !== rawEpoch) {
        rawEpoch = h.epoch; hist = []; lastSeq = 0;
        const full = JSON.parse(B().getBalanceHistory(0));
        changed = appendFrames(full.frames || []);
      } else {
        changed = appendFrames(h.frames || []);
      }
      if (changed) {
        processAllFrames();
        renderAll();
      }
    } catch (e) {}
  }

  function appendFrames(arr) {
    let added = false;
    for (let i = 0; i < arr.length; i++) {
      const a = arr[i];
      if (a[0] <= lastSeq) continue;
      lastSeq = a[0];
      hist.push({
        seq: a[0], ts: a[1], rpm: a[2], meanUs: a[3],
        us: [a[4], a[5], a[6], a[7]],
        pct: [a[8], a[9], a[10], a[11]]
      });
      added = true;
    }
    if (hist.length > 12000) hist.splice(0, hist.length - 12000);
    return added;
  }

  function onLivePoll(state) {
    modeRunning = (state && state.mode === 'CYL_BALANCE');
    if (source !== 'LIVE') return;
    syncLiveHistory();
    updatePauseUi();
    if (!hist.length) renderAll();
  }

  function setLayout(l) {
    layout = l;
    if (l === 'LANES') soloCyl = -1;
    document.getElementById('clLanes').className = (l === 'LANES' ? 'active' : '');
    document.getElementById('clOvl').className = (l === 'OVERLAY' ? 'active' : '');
    buildLegend();
    drawScope();
  }

  function setPlotMode(m) {
    plotMode = m;
    ['NET', 'RAW', 'DT', 'MS'].forEach(k => {
      const el = document.getElementById('cm' + k);
      if (el) el.className = (k === m ? 'active' : '');
    });
    buildLegend();
    drawScope();
    if (cursorSeq != null) {
      const cf = hist.find(f => f.seq === cursorSeq);
      if (cf) showInspector(cf);
    }
  }

  function toggleSmooth() {
    smoothOn = !smoothOn;
    const b = document.getElementById('btnCylSmooth');
    if (b) {
      b.className = 'btn sm' + (smoothOn ? ' accent-tint' : '');
      b.textContent = smoothOn ? 'Smooth: 2s' : 'Smooth: Off';
    }
    drawScope();
  }

  function toggleTrace(idx) {
    if (idx === 'rpm') {
      showRpm = !showRpm;
    } else if (layout === 'OVERLAY') {
      // Smart Tap-to-Solo in Overlay: tap highlights one cylinder and dims the other 3; tap again restores all!
      soloCyl = (soloCyl === idx) ? -1 : idx;
    } else {
      traces[idx] = !traces[idx];
      if (!traces.some(Boolean)) traces[idx] = true; // keep at least 1 lane visible
    }
    buildLegend();
    drawScope();
  }

  function buildLegend() {
    const el = document.getElementById('cylLegend');
    if (!el) return;
    let html = FIRE_ORDER.map(i => {
      const col = CYL_COLORS[i];
      const active = (layout === 'OVERLAY') ? (soloCyl === -1 || soloCyl === i) : traces[i];
      const isSolo = (layout === 'OVERLAY' && soloCyl === i);
      const dot = `<span style="width:7px;height:7px;border-radius:50%;background:${active ? col : '#475569'};display:inline-block;"></span>`;
      const tag = isSolo ? ' (Solo)' : '';
      return `<button class="pill" style="cursor:pointer;border-color:${active ? col + '77' : 'var(--bdr)'};color:${active ? 'var(--txt)' : 'var(--mut)'};background:${isSolo ? col + '28' : (active ? col + '14' : 'var(--well)')}" onclick="CylScope.toggleTrace(${i})">${dot}${CYL_NAMES[i]}${tag}</button>`;
    }).join('');
    const rDot = `<span style="width:7px;height:7px;border-radius:50%;background:${showRpm ? RPM_COLOR : '#475569'};display:inline-block;"></span>`;
    html += `<button class="pill" style="cursor:pointer;border-color:${showRpm ? RPM_COLOR + '77' : 'var(--bdr)'};color:${showRpm ? 'var(--txt)' : 'var(--mut)'};background:${showRpm ? RPM_COLOR + '14' : 'var(--well)'}" onclick="CylScope.toggleTrace('rpm')">${rDot}RPM</button>`;
    if (layout === 'OVERLAY' && soloCyl >= 0) {
      html += `<button class="pill" style="cursor:pointer;" onclick="CylScope.clearSolo()">Show All</button>`;
    }
    el.innerHTML = html;
  }

  function clearSolo() { soloCyl = -1; buildLegend(); drawScope(); }

  function setWindow(sec) {
    winSec = sec;
    if (sec === 0 && hist.length) viewEndTs = hist[hist.length - 1].ts;
    updateWinButtons();
    drawScope();
    renderBars();
  }

  function zoom(factor) {
    const cur = (winSec === 0)
      ? (hist.length > 1 ? Math.max(10, (hist[hist.length - 1].ts - hist[0].ts) / 1000) : 30)
      : winSec;
    winSec = Math.max(4, Math.min(1800, Math.round(cur * factor)));
    updateWinButtons();
    drawScope();
    renderBars();
  }

  function updateWinButtons() {
    const map = { 10: 'cw10', 30: 'cw30', 60: 'cw60', 300: 'cw300', 0: 'cwAll' };
    Object.entries(map).forEach(([v, id]) => {
      const el = document.getElementById(id);
      if (el) el.className = (Number(v) === winSec ? 'active' : '');
    });
  }

  function togglePause() {
    paused = !paused;
    if (paused && hist.length) viewEndTs = hist[hist.length - 1].ts;
    updatePauseUi();
    drawScope();
  }

  function jumpLive() {
    paused = false; cursorSeq = null;
    hideInspector();
    updatePauseUi();
    drawScope();
    renderBars();
  }

  function onPanSlider() {
    if (hist.length < 2) return;
    const v = Number(document.getElementById('cylPanSlider').value) / 1000.0;
    const tMin = hist[0].ts, tMax = hist[hist.length - 1].ts;
    const spanMs = (winSec === 0) ? (tMax - tMin) : (winSec * 1000);
    if (tMax - tMin <= spanMs) viewEndTs = tMax;
    else { viewEndTs = (tMin + spanMs) + v * ((tMax - tMin) - spanMs); paused = (v < 0.995); }
    updatePauseUi();
    drawScope();
    renderBars();
  }

  function updatePauseUi() {
    const b = document.getElementById('btnCylPause');
    const pill = document.getElementById('cylPausePill');
    const jbtn = document.getElementById('btnCylLiveJump');
    if (b) {
      b.innerHTML = paused
        ? '<svg class="ic" viewBox="0 0 24 24"><polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none"/></svg>Resume'
        : '<svg class="ic" viewBox="0 0 24 24"><rect x="6" y="4" width="4" height="16" fill="currentColor" stroke="none"/><rect x="14" y="4" width="4" height="16" fill="currentColor" stroke="none"/></svg>Pause';
      b.className = 'btn ' + (paused ? 'accent-tint' : 'amber');
    }
    if (jbtn) jbtn.style.display = (source === 'LIVE' && paused) ? 'inline-flex' : 'none';
    if (pill) {
      if (source === 'SAVED') {
        pill.className = 'pill on';
        pill.textContent = hist.length ? `SAVED · ${hist.length}` : 'SAVED';
      } else if (paused) {
        let behind = 0;
        for (let i = hist.length - 1; i >= 0; i--) { if (hist[i].ts > viewEndTs) behind++; else break; }
        pill.className = 'pill amb';
        pill.textContent = behind > 0 ? `PAUSED +${behind}` : 'PAUSED';
      } else if (modeRunning) {
        pill.className = 'pill grn'; pill.textContent = 'LIVE';
      } else {
        pill.className = 'pill'; pill.textContent = hist.length ? `${hist.length} FRAMES` : 'IDLE';
      }
    }
  }

  function setStatsScope(sc) {
    statsScope = sc;
    const w = document.getElementById('csWin'), a = document.getElementById('csAll');
    if (w) w.className = (sc === 'WIN' ? 'active' : '');
    if (a) a.className = (sc === 'ALL' ? 'active' : '');
    renderBars();
  }

  function setEvCyl(c) { evCylFilter = c; renderEvents(); }
  function toggleEvRootOnly() { evRootOnly = !evRootOnly; renderEvents(); }
  function setEvSort(s) { evSort = s; renderEvents(); }

  function saveBaseline() {
    if (!hist.length) { alert('Capture or load a 21 02 session first.'); return; }
    const st = computeRangeStats(getActiveBarsFrames());
    baselineStats = st;
    document.getElementById('cylSnapCard').style.display = 'block';
    renderBaselineCompare(st);
  }
  function clearBaseline() {
    baselineStats = null;
    document.getElementById('cylSnapCard').style.display = 'none';
  }
  function renderBaselineCompare(cur) {
    if (!baselineStats || !cur) return;
    let h = '<table><tr><th>Cyl</th><th>Baseline Net</th><th>Current Net</th><th>Delta</th></tr>';
    for (let k = 0; k < 4; k++) {
      const i = FIRE_ORDER[k];
      const bp = baselineStats.netMed[i] || 0;
      const cp = cur.netMed[i] || 0;
      const dp = Math.round((cp - bp) * 100) / 100;
      h += `<tr><td><b style="color:${CYL_COLORS[i]}">Cyl ${i + 1}</b></td><td>${fmtSign(bp, 2)}%</td><td>${fmtSign(cp, 2)}%</td>` +
        `<td class="${dp > 0.2 ? 'c-red' : (dp < -0.2 ? 'c-grn' : '')}"><b>${fmtSign(dp, 2)}%</b></td></tr>`;
    }
    h += '</table>';
    document.getElementById('cylSnapBody').innerHTML = h;
  }

  // ==================== DIAGNOSTIC VERDICT CARD ====================
  function renderVerdict() {
    const card = document.getElementById('cylVerdictCard');
    const body = document.getElementById('cylVerdictBody');
    if (!card || !body) return;
    if (hist.length < 8) { card.style.display = 'none'; return; }

    const st = computeRangeStats(hist);
    card.style.display = 'block';

    // Rank cylinders by root severity score
    const scores = [0, 1, 2, 3].map(i => ({
      i,
      netMed: st.netMed[i],
      rawMed: st.rawMed[i],
      miss: st.rootMiss[i],
      dip: st.rootDip[i],
      rawSpike: st.rawSpike[i],
      carryShadow: st.carryShadow[i],
      score: st.rootMiss[i] * 2.5 + st.rootDip[i] * 0.4 + Math.max(0, st.netMed[i]) * 45
    })).sort((a, b) => b.score - a.score);

    const top = scores[0];
    const missRate = st.n > 0 ? (top.miss / st.n) * 100 : 0;

    // Identify carry-over shadow cylinders (>= 60% of raw spikes cleared by carry-over)
    const shadows = scores.slice(1).filter(s =>
      s.rawSpike >= 6 && (s.carryShadow / s.rawSpike) >= 0.55 && s.miss < top.miss * 0.45
    );

    // Find worst RPM band + early vs late trend for top cylinder
    const bands = [
      { lbl: 'Idle (<1k)', lo: 0, hi: 1000, vals: [], miss: 0 },
      { lbl: '1–1.8k',     lo: 1000, hi: 1800, vals: [], miss: 0 },
      { lbl: '1.8–2.8k',   lo: 1800, hi: 2800, vals: [], miss: 0 },
      { lbl: '2.8k+',      lo: 2800, hi: 9999, vals: [], miss: 0 }
    ];
    const steady = hist.filter(f => !f.trans);
    const use = steady.length >= 6 ? steady : hist;
    for (let k = 0; k < use.length; k++) {
      const f = use[k];
      for (let b = 0; b < bands.length; b++) {
        if (f.rpm >= bands[b].lo && f.rpm < bands[b].hi) {
          bands[b].vals.push(f.net[top.i]);
          if (f.net[top.i] >= 1.5) bands[b].miss++;
          break;
        }
      }
    }
    const popBands = bands.filter(b => b.vals.length >= 8).map(b => ({
      lbl: b.lbl, med: median(b.vals), rate: (b.miss / b.vals.length) * 100
    })).sort((a, b) => (b.rate * 0.04 + b.med) - (a.rate * 0.04 + a.med));

    const mid = Math.floor(use.length / 2);
    const earlyMed = median(use.slice(0, mid).map(f => f.net[top.i]));
    const lateMed  = median(use.slice(mid).map(f => f.net[top.i]));
    const trendDelta = lateMed - earlyMed;
    let trendTxt = 'Steady across session';
    if (trendDelta <= -0.25) trendTxt = `Improves late (${fmtSign(earlyMed, 2)}% → ${fmtSign(lateMed, 2)}%)`;
    else if (trendDelta >= 0.25) trendTxt = `Worsens late (${fmtSign(earlyMed, 2)}% → ${fmtSign(lateMed, 2)}%)`;

    let borderCol = '#34c77b', badgeCls = 'grn', badgeTxt = 'BALANCED';
    let titleHtml = `All 4 cylinders balanced <span class="sub">(${st.n} steady frames)</span>`;

    if (missRate >= 5 || top.netMed >= 0.65 || top.miss >= 20) {
      borderCol = '#e05d5d'; badgeCls = 'red'; badgeTxt = 'FAULT';
      const isoPct = top.rawSpike > 0 ? Math.round(((top.rawSpike - top.carryShadow) / top.rawSpike) * 100) : 100;
      titleHtml = `<b style="color:${CYL_COLORS[top.i]}">CYL ${top.i + 1}</b> Primary Weak / Misfire · ` +
        `<b>${fmtSign(top.netMed, 2)}%</b> net · <b class="c-red">${top.miss}</b> root misses (${isoPct}% isolated)`;
    } else if (top.netMed >= 0.30 || top.miss >= 5) {
      borderCol = '#e5a93c'; badgeCls = 'amb'; badgeTxt = 'MILD';
      titleHtml = `<b style="color:${CYL_COLORS[top.i]}">CYL ${top.i + 1}</b> Slightly Soft · ` +
        `<b>${fmtSign(top.netMed, 2)}%</b> net · ${top.miss} root spikes`;
    }

    // Check secondary true fault (e.g. dual misfire)
    const second = scores[1];
    let secondLine = '';
    if (second && (second.miss >= Math.max(15, st.n * 0.08) && second.netMed >= 0.45)) {
      secondLine = `<div style="margin-top:3px;"><b style="color:${CYL_COLORS[second.i]}">CYL ${second.i + 1}</b> Secondary Weak · ` +
        `<b>${fmtSign(second.netMed, 2)}%</b> net · ${second.miss} root misses</div>`;
    }

    let shadowLine = '';
    if (shadows.length) {
      shadowLine = shadows.map(s => {
        const pct = Math.round((s.carryShadow / Math.max(1, s.rawSpike)) * 100);
        const src = PREV_CYL[s.i] + 1;
        return `<div class="sub" style="margin-top:3px;">` +
          `<b style="color:${CYL_COLORS[s.i]}">CYL ${s.i + 1}</b> cleared: ` +
          `<b style="color:var(--txt)">${pct}%</b> of raw spikes were flywheel carry-over from <b>C${src}</b></div>`;
      }).join('');
    }

    const rpmTxt = popBands.length ? `Worst in <b>${popBands[0].lbl}</b>` : '';
    const transTxt = st.transCnt > 0 ? ` · ${st.transCnt} transient RPM frames excluded` : '';

    card.style.borderLeft = `3px solid ${borderCol}`;
    body.innerHTML =
      `<div class="row-between" style="margin-bottom:3px;">` +
      `<span class="title" style="font-size:10.5px;">Diagnostic Verdict (De-Carried)</span>` +
      `<span class="pill ${badgeCls}">${badgeTxt}</span></div>` +
      `<div style="font-size:12px;line-height:1.4;">${titleHtml}${secondLine}${shadowLine}` +
      `<div class="sub" style="margin-top:4px;">${rpmTxt}${rpmTxt ? ' · ' : ''}${trendTxt}${transTxt}</div></div>`;
  }

  // ==================== MAIN OSCILLOSCOPE CANVAS ====================
  function getVisibleFrames() {
    if (!hist.length) return { view: [], tStart: 0, tEnd: 1 };
    const tMinAll = hist[0].ts, tMaxAll = hist[hist.length - 1].ts;
    const totalSpan = Math.max(1000, tMaxAll - tMinAll);
    const spanMs = (winSec === 0) ? totalSpan : (winSec * 1000);
    const tEnd = paused ? Math.min(tMaxAll, Math.max(tMinAll + Math.min(spanMs, totalSpan), viewEndTs || tMaxAll)) : tMaxAll;
    const tStart = Math.max(tMinAll, tEnd - spanMs);
    const view = [];
    for (let i = 0; i < hist.length; i++) {
      const f = hist[i];
      if (f.ts >= tStart - 500 && f.ts <= tEnd + 500) view.push(f);
    }
    lastViewRange = { start: tStart, end: Math.max(tStart + 500, tEnd) };
    return { view, tStart, tEnd: lastViewRange.end, tMinAll, tMaxAll, totalSpan, spanMs };
  }

  function getActiveBarsFrames() {
    if (statsScope === 'ALL' || !hist.length) return hist;
    const { view } = getVisibleFrames();
    return view.length >= 2 ? view : hist;
  }

  function drawScope() {
    const c = document.getElementById('cylScope');
    if (!c) return;

    // Responsive height: crisp portrait + expansive landscape
    const isLand = window.innerWidth > window.innerHeight + 60;
    const cssH = isLand
      ? Math.min(390, Math.max(230, window.innerHeight - 165))
      : (layout === 'LANES' ? (showRpm ? 320 : 285) : 235);
    c.style.height = cssH + 'px';

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cw = Math.max(280, Math.round((c.clientWidth || 340) * dpr));
    const ch = Math.max(190, Math.round(cssH * dpr));
    if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
    const ctx = c.getContext('2d');
    const W = c.width, H = c.height;

    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0c111a';
    ctx.fillRect(0, 0, W, H);

    const wide = (c.clientWidth || 340) >= 560;
    const padL = Math.round((plotMode === 'MS' ? 50 : 46) * dpr);
    const padR = (layout === 'OVERLAY' && showRpm) || (layout === 'LANES' && wide)
      ? Math.round(44 * dpr) : Math.round(12 * dpr);
    const padT = Math.round(16 * dpr);
    const padB = Math.round(22 * dpr);
    const pW = W - padL - padR;
    const pH = H - padT - padB;
    const fPx = Math.round(10 * dpr);

    if (hist.length < 2) {
      ctx.strokeStyle = '#161f2e'; ctx.lineWidth = 1;
      for (let g = 1; g < 4; g++) {
        const yy = padT + (g / 4) * pH;
        ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(W - padR, yy); ctx.stroke();
      }
      ctx.fillStyle = '#64748b'; ctx.font = Math.round(12 * dpr) + 'px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(source === 'SAVED' ? 'Select a saved 21 02 log above' : 'Press Start to stream 21 02 waveforms', W / 2, H / 2 - Math.round(8 * dpr));
      ctx.fillStyle = '#475569'; ctx.font = Math.round(10.5 * dpr) + 'px sans-serif';
      ctx.fillText('Drag to pan · Pinch to zoom · Hold to scrub crosshair', W / 2, H / 2 + Math.round(11 * dpr));
      document.getElementById('cylScopeMeta').textContent = '0 frames';
      return;
    }

    const { view, tStart, tEnd, tMinAll, totalSpan, spanMs } = getVisibleFrames();
    scopeGeom = { padL, padR, padT, padB, tStart, tEnd, W, H, dpr };

    const sl = document.getElementById('cylPanSlider');
    if (sl) sl.value = (totalSpan <= spanMs) ? 1000 : Math.round(((tEnd - (tMinAll + spanMs)) / (totalSpan - spanMs)) * 1000);
    const rt = document.getElementById('cylRangeTxt');
    if (rt) rt.textContent = `${fTime(tStart)}–${fTime(tEnd)}`;

    if (view.length < 2) return;

    const xOf = ts => padL + ((ts - tStart) / Math.max(1, tEnd - tStart)) * pW;

    // Shared Y bounds across active cylinder traces (clean round steps!)
    let yMin = Infinity, yMax = -Infinity, rMin = Infinity, rMax = -Infinity;
    for (let i = 0; i < view.length; i++) {
      const f = view[i];
      if (f.rpm < rMin) rMin = f.rpm;
      if (f.rpm > rMax) rMax = f.rpm;
      for (let k = 0; k < 4; k++) {
        if (layout === 'LANES' && !traces[k]) continue;
        const v = frameVal(f, k);
        if (v < yMin) yMin = v;
        if (v > yMax) yMax = v;
      }
    }
    if (!isFinite(yMin)) { yMin = -2; yMax = 3; }
    let yb;
    if (plotMode === 'MS') {
      const pad = Math.max(0.25, (yMax - yMin) * 0.12);
      yb = niceBounds(yMin - pad, yMax + pad, layout === 'LANES' ? 3 : 5, false);
    } else {
      const lo = Math.min(-1.0, yMin - 0.3);
      const hi = Math.max(2.0, yMax + 0.35);
      yb = niceBounds(lo, hi, layout === 'LANES' ? 3 : 5, false);
    }
    const rPad = Math.max(100, (rMax - rMin) * 0.15);
    const rb = niceBounds(Math.max(0, rMin - rPad), rMax + rPad, 3, false);

    const drawDotPts = view.length <= 95;
    const step = Math.max(1, Math.floor(view.length / Math.max(160, pW)));

    // Helper: draw transient RPM vertical shading inside a clipped plot rect
    function drawTransientBands(topY, botY) {
      ctx.fillStyle = 'rgba(229,169,60,0.08)';
      let inT = false, sx = 0;
      for (let i = 0; i < view.length; i++) {
        const f = view[i];
        if (f.trans && !inT) { inT = true; sx = xOf(f.ts); }
        else if (!f.trans && inT) {
          inT = false;
          ctx.fillRect(sx, topY, Math.max(2, xOf(f.ts) - sx), botY - topY);
        }
      }
      if (inT) ctx.fillRect(sx, topY, Math.max(2, xOf(view[view.length - 1].ts) - sx), botY - topY);
    }

    // Helper: format Y tick cleanly
    function fmtY(v) {
      if (plotMode === 'MS') return v.toFixed(Math.abs(yb.step) < 0.5 ? 2 : 1);
      const d = Math.abs(yb.step) < 1 ? 1 : 0;
      return (v > 0 ? '+' : '') + v.toFixed(d) + '%';
    }

    if (layout === 'LANES') {
      // ==================== 4-LANE STACKED (FIRING ORDER 1->3->4->2) ====================
      const activeCyls = FIRE_ORDER.filter(i => traces[i]);
      const gap = Math.round(5 * dpr);
      const rpmH = showRpm ? Math.round(pH * 0.17) : 0;
      const cylTotalH = pH - (showRpm ? (rpmH + gap) : 0) - gap * Math.max(0, activeCyls.length - 1);
      const laneH = Math.max(28 * dpr, cylTotalH / Math.max(1, activeCyls.length));

      // Vertical time gridlines across whole plot
      ctx.strokeStyle = 'rgba(51,65,85,0.42)';
      ctx.lineWidth = Math.max(1, dpr * 0.6);
      ctx.setLineDash([3 * dpr, 4 * dpr]);
      for (let t = 1; t < 4; t++) {
        const gx = padL + (t / 4) * pW;
        ctx.beginPath(); ctx.moveTo(gx, padT); ctx.lineTo(gx, padT + pH); ctx.stroke();
      }
      ctx.setLineDash([]);

      let curY = padT;

      // Optional compact RPM lane on top
      if (showRpm) {
        const yTop = curY, yBot = curY + rpmH;
        const yr = r => yTop + (1 - (r - rb.min) / Math.max(1, rb.max - rb.min)) * (yBot - yTop);
        ctx.fillStyle = '#0e1420';
        ctx.fillRect(padL, yTop, pW, yBot - yTop);
        ctx.strokeStyle = '#1e293b'; ctx.lineWidth = 1;
        ctx.strokeRect(padL, yTop, pW, yBot - yTop);

        ctx.save();
        ctx.beginPath(); ctx.rect(padL, yTop, pW, yBot - yTop); ctx.clip();
        drawTransientBands(yTop, yBot);
        ctx.strokeStyle = RPM_COLOR; ctx.lineWidth = Math.max(1.3, 1.4 * dpr * 0.75);
        ctx.beginPath();
        for (let i = 0; i < view.length; i += step) {
          const x = xOf(view[i].ts), y = yr(view[i].rpm);
          i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();

        // RPM labels outside plot box
        ctx.font = Math.round(9.5 * dpr) + 'px sans-serif';
        ctx.fillStyle = RPM_COLOR; ctx.textAlign = 'right';
        ctx.fillText(Math.round(rb.max) + '', padL - 5 * dpr, yTop + 9 * dpr);
        ctx.fillText(Math.round(rb.min) + '', padL - 5 * dpr, yBot - 2 * dpr);
        ctx.textAlign = 'left';
        ctx.fillStyle = 'rgba(167,139,250,0.85)';
        ctx.fillText('RPM', padL + 5 * dpr, yTop + 10 * dpr);
        if (wide) {
          ctx.fillStyle = RPM_COLOR;
          ctx.fillText(Math.round(rb.max) + '', W - padR + 5 * dpr, yTop + 9 * dpr);
          ctx.fillText(Math.round(rb.min) + '', W - padR + 5 * dpr, yBot - 2 * dpr);
        }
        curY = yBot + gap;
      }

      // Draw each cylinder lane in Firing Order: C1 -> C3 -> C4 -> C2
      for (let li = 0; li < activeCyls.length; li++) {
        const cylIdx = activeCyls[li];
        const col = CYL_COLORS[cylIdx];
        const yTop = curY, yBot = curY + laneH;
        const yOf = v => yTop + (1 - (v - yb.min) / Math.max(1e-6, yb.max - yb.min)) * (yBot - yTop);

        // Two-tone horizontal zebra stripes per tick interval
        for (let ti = 0; ti < yb.ticks.length - 1; ti++) {
          const ya = yOf(yb.ticks[ti + 1]);
          const ybPx = yOf(yb.ticks[ti]);
          ctx.fillStyle = (ti % 2 === 0) ? '#0e141f' : '#141e2e';
          ctx.fillRect(padL, ya, pW, Math.max(1, ybPx - ya));
        }

        // Clipped lane content
        ctx.save();
        ctx.beginPath(); ctx.rect(padL, yTop, pW, yBot - yTop); ctx.clip();
        drawTransientBands(yTop, yBot);

        // Horizontal gridlines
        ctx.lineWidth = Math.max(1, dpr * 0.6);
        for (let ti = 0; ti < yb.ticks.length; ti++) {
          const tv = yb.ticks[ti];
          const yy = yOf(tv);
          ctx.strokeStyle = (tv === 0 && plotMode !== 'MS') ? '#38475e' : 'rgba(51,65,85,0.45)';
          ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + pW, yy); ctx.stroke();
        }

        // +1.5% Misfire threshold line + red fill shading above +1.5%
        if (plotMode !== 'MS') {
          const yMiss = yOf(1.5);
          if (yMiss >= yTop && yMiss <= yBot) {
            ctx.strokeStyle = 'rgba(224,93,93,0.45)';
            ctx.setLineDash([4 * dpr, 3 * dpr]);
            ctx.beginPath(); ctx.moveTo(padL, yMiss); ctx.lineTo(padL + pW, yMiss); ctx.stroke();
            ctx.setLineDash([]);

            // Soft red highlight under spikes above +1.5%
            ctx.fillStyle = 'rgba(224,93,93,0.22)';
            ctx.beginPath();
            let started = false;
            for (let i = 0; i < view.length; i += step) {
              const v = frameVal(view[i], cylIdx);
              const x = xOf(view[i].ts);
              const y = yOf(Math.max(1.5, v));
              if (!started) { ctx.moveTo(x, yMiss); ctx.lineTo(x, y); started = true; }
              else ctx.lineTo(x, y);
            }
            if (started) {
              ctx.lineTo(xOf(view[view.length - 1].ts), yMiss);
              ctx.closePath();
              ctx.fill();
            }
          }
        }

        // Cylinder waveform trace
        ctx.strokeStyle = col;
        ctx.lineWidth = Math.max(1.5, 1.7 * dpr * 0.78);
        ctx.beginPath();
        for (let i = 0; i < view.length; i += step) {
          const x = xOf(view[i].ts), y = yOf(frameVal(view[i], cylIdx));
          i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        ctx.stroke();

        // Acquisition sample dots when zoomed in
        if (drawDotPts) {
          ctx.fillStyle = col;
          const r = Math.max(1.6, 1.9 * dpr * 0.7);
          for (let i = 0; i < view.length; i++) {
            const x = xOf(view[i].ts), y = yOf(frameVal(view[i], cylIdx));
            ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
          }
        }
        ctx.restore();

        // Crisp lane border
        ctx.strokeStyle = '#1e2a3b'; ctx.lineWidth = 1;
        ctx.strokeRect(padL, yTop, pW, yBot - yTop);

        // Y-axis ticks (strictly outside plot rect!)
        ctx.font = Math.round(9.5 * dpr) + 'px sans-serif';
        ctx.fillStyle = '#7c8ba1';
        const showTicks = yb.ticks.length <= 4
          ? yb.ticks
          : [yb.ticks[0], yb.ticks[Math.floor(yb.ticks.length / 2)], yb.ticks[yb.ticks.length - 1]];
        showTicks.forEach(tv => {
          const yy = Math.max(yTop + 8 * dpr, Math.min(yBot - 2 * dpr, yOf(tv) + 3 * dpr));
          ctx.textAlign = 'right';
          ctx.fillText(fmtY(tv), padL - 5 * dpr, yy);
          if (wide) {
            ctx.textAlign = 'left';
            ctx.fillText(fmtY(tv), W - padR + 5 * dpr, yy);
          }
        });

        // Clean lane header badge (inside top-left, never colliding with left ticks)
        const vals = view.map(f => frameVal(f, cylIdx));
        const medV = median(vals);
        const tag = `${CYL_NAMES[cylIdx]}  ${plotMode === 'MS' ? medV.toFixed(2) + 'ms' : fmtSign(medV, 1) + '%'}`;
        ctx.font = '600 ' + Math.round(9.5 * dpr) + 'px sans-serif';
        const tw = ctx.measureText(tag).width + 10 * dpr;
        ctx.fillStyle = 'rgba(11,16,26,0.78)';
        ctx.fillRect(padL + 3 * dpr, yTop + 2 * dpr, tw, 13 * dpr);
        ctx.fillStyle = col;
        ctx.textAlign = 'left';
        ctx.fillText(tag, padL + 8 * dpr, yTop + 11.5 * dpr);

        curY = yBot + gap;
      }
    } else {
      // ==================== OVERLAY MODE (with Tap-to-Solo) ====================
      const yOf = v => padT + (1 - (v - yb.min) / Math.max(1e-6, yb.max - yb.min)) * pH;
      const yrOf = r => padT + (1 - (r - rb.min) / Math.max(1, rb.max - rb.min)) * pH;

      // Zebra bands
      for (let ti = 0; ti < yb.ticks.length - 1; ti++) {
        const ya = yOf(yb.ticks[ti + 1]), ybPx = yOf(yb.ticks[ti]);
        ctx.fillStyle = (ti % 2 === 0) ? '#0e141f' : '#141e2e';
        ctx.fillRect(padL, ya, pW, Math.max(1, ybPx - ya));
      }

      ctx.save();
      ctx.beginPath(); ctx.rect(padL, padT, pW, pH); ctx.clip();
      drawTransientBands(padT, padT + pH);

      // Horizontal & vertical gridlines
      ctx.lineWidth = Math.max(1, dpr * 0.6);
      yb.ticks.forEach(tv => {
        const yy = yOf(tv);
        ctx.strokeStyle = (tv === 0 && plotMode !== 'MS') ? '#3b4a61' : 'rgba(51,65,85,0.45)';
        ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + pW, yy); ctx.stroke();
      });
      ctx.strokeStyle = 'rgba(51,65,85,0.38)';
      ctx.setLineDash([3 * dpr, 4 * dpr]);
      for (let t = 1; t < 4; t++) {
        const gx = padL + (t / 4) * pW;
        ctx.beginPath(); ctx.moveTo(gx, padT); ctx.lineTo(gx, padT + pH); ctx.stroke();
      }
      ctx.setLineDash([]);

      // +1.5% threshold
      if (plotMode !== 'MS') {
        const yMiss = yOf(1.5);
        if (yMiss >= padT && yMiss <= padT + pH) {
          ctx.strokeStyle = 'rgba(224,93,93,0.5)'; ctx.setLineDash([5 * dpr, 4 * dpr]);
          ctx.beginPath(); ctx.moveTo(padL, yMiss); ctx.lineTo(padL + pW, yMiss); ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = 'rgba(224,93,93,0.75)'; ctx.font = Math.round(9 * dpr) + 'px sans-serif';
          ctx.textAlign = 'left'; ctx.fillText('+1.5% miss', padL + 5 * dpr, yMiss - 3 * dpr);
        }
      }

      // RPM trace
      if (showRpm) {
        ctx.save();
        ctx.strokeStyle = RPM_COLOR; ctx.globalAlpha = 0.72;
        ctx.lineWidth = Math.max(1.2, 1.4 * dpr * 0.75);
        ctx.setLineDash([5 * dpr, 4 * dpr]);
        ctx.beginPath();
        for (let i = 0; i < view.length; i += step) {
          const x = xOf(view[i].ts), y = yrOf(view[i].rpm);
          i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      }

      // Draw dimmed traces first, solo trace last on top!
      const drawOrder = (soloCyl >= 0)
        ? [...FIRE_ORDER.filter(i => i !== soloCyl), soloCyl]
        : FIRE_ORDER;
      for (let oi = 0; oi < drawOrder.length; oi++) {
        const k = drawOrder[oi];
        const isDim = (soloCyl >= 0 && soloCyl !== k);
        ctx.save();
        ctx.strokeStyle = CYL_COLORS[k];
        ctx.globalAlpha = isDim ? 0.17 : 1.0;
        ctx.lineWidth = (soloCyl === k ? 2.4 : 1.8) * dpr * 0.75;
        ctx.beginPath();
        for (let i = 0; i < view.length; i += step) {
          const x = xOf(view[i].ts), y = yOf(frameVal(view[i], k));
          i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        ctx.stroke();
        if (drawDotPts && !isDim) {
          ctx.fillStyle = CYL_COLORS[k];
          const r = Math.max(1.6, 1.9 * dpr * 0.7);
          for (let i = 0; i < view.length; i++) {
            const x = xOf(view[i].ts), y = yOf(frameVal(view[i], k));
            ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
          }
        }
        ctx.restore();
      }
      ctx.restore();

      ctx.strokeStyle = '#1e2a3b'; ctx.lineWidth = 1;
      ctx.strokeRect(padL, padT, pW, pH);

      // Left Y ticks + Right RPM ticks (strictly outside plot box!)
      ctx.font = Math.round(9.5 * dpr) + 'px sans-serif';
      yb.ticks.forEach(tv => {
        const yy = Math.max(padT + 8 * dpr, Math.min(padT + pH - 2 * dpr, yOf(tv) + 3 * dpr));
        ctx.fillStyle = '#8b9ab0'; ctx.textAlign = 'right';
        ctx.fillText(fmtY(tv), padL - 5 * dpr, yy);
      });
      if (showRpm) {
        rb.ticks.forEach(rv => {
          const yy = Math.max(padT + 8 * dpr, Math.min(padT + pH - 2 * dpr, yrOf(rv) + 3 * dpr));
          ctx.fillStyle = RPM_COLOR; ctx.textAlign = 'left';
          ctx.fillText(Math.round(rv) + '', W - padR + 5 * dpr, yy);
        });
      }
    }

    // X-axis timestamps (clamped inside left/right edges)
    ctx.fillStyle = '#7c8ba1'; ctx.font = Math.round(9.5 * dpr) + 'px sans-serif';
    for (let t = 0; t <= 4; t++) {
      const ts = tStart + (t / 4) * (tEnd - tStart);
      const x = padL + (t / 4) * pW;
      ctx.textAlign = (t === 0 ? 'left' : (t === 4 ? 'right' : 'center'));
      ctx.fillText(fTime(ts), x, H - Math.round(6 * dpr));
    }

    // Crosshair vertical line + top handle pill
    if (cursorSeq != null) {
      const cf = view.find(f => f.seq === cursorSeq);
      if (cf) {
        const cx = xOf(cf.ts);
        if (cx >= padL && cx <= padL + pW) {
          ctx.save();
          ctx.strokeStyle = '#93c5fd'; ctx.lineWidth = Math.max(1.2, 1.3 * dpr);
          ctx.setLineDash([4 * dpr, 3 * dpr]);
          ctx.beginPath(); ctx.moveTo(cx, padT); ctx.lineTo(cx, padT + pH); ctx.stroke();
          ctx.setLineDash([]);
          const pill = '◂ ' + fTime(cf.ts) + ' ▸';
          ctx.font = '600 ' + Math.round(9.5 * dpr) + 'px sans-serif';
          const pw = ctx.measureText(pill).width + 12 * dpr;
          const px = Math.max(padL, Math.min(padL + pW - pw, cx - pw / 2));
          ctx.fillStyle = '#1d3252';
          ctx.fillRect(px, 1 * dpr, pw, 14 * dpr);
          ctx.strokeStyle = '#60a5fa'; ctx.lineWidth = 1;
          ctx.strokeRect(px, 1 * dpr, pw, 14 * dpr);
          ctx.fillStyle = '#e2e8f0'; ctx.textAlign = 'center';
          ctx.fillText(pill, px + pw / 2, 11 * dpr);
          ctx.restore();
        }
      }
    }

    const last = view[view.length - 1];
    const modeLbl = { NET: 'Net %', RAW: 'Raw %', DT: 'ΔT %', MS: 'ms' }[plotMode] || '';
    document.getElementById('cylScopeMeta').textContent =
      `${last.rpm} RPM · ${(last.meanUs / 1000).toFixed(2)} ms · ${modeLbl}`;
  }

  // ==================== SINGLE-CYCLE COLORED FIRING-ORDER INSPECTOR ====================
  function hideInspector() {
    const box = document.getElementById('cylInspectorBox');
    if (box) box.style.display = 'none';
  }

  function showInspector(cf) {
    const box = document.getElementById('cylInspectorBox');
    if (!box || !cf) return;
    box.style.display = 'block';

    const idx = hist.findIndex(f => f.seq === cf.seq);
    const hdr = document.getElementById('cylInspHdr');
    if (hdr) {
      const trTag = cf.trans ? ' · <span class="c-amb">Transient RPM</span>' : '';
      hdr.innerHTML = `<b>${fTimeMs(cf.ts)}</b> · ${cf.rpm} RPM · Mean ${(cf.meanUs / 1000).toFixed(2)} ms${trTag}`;
    }

    // 4-Box Causal Firing-Order Chain (C1 -> C3 -> C4 -> C2)
    let worstRoot = -1, worstNet = 1.19;
    for (let i = 0; i < 4; i++) {
      if (cf.net[i] > worstNet) { worstNet = cf.net[i]; worstRoot = i; }
    }
    const strip = document.getElementById('cylCycleStrip');
    if (strip) {
      strip.innerHTML = FIRE_ORDER.map((i, pos) => {
        const isRoot = (i === worstRoot) || (cf.net[i] >= 1.5);
        const isCarry = (!isRoot && cf.pct[i] >= 0.8 && cf.carry[i] >= 0.45);
        const bdr = isRoot ? '#e05d5d' : (isCarry ? '#b4832c' : 'var(--bdr)');
        const bg  = isRoot ? 'rgba(224,93,93,0.14)' : (isCarry ? 'rgba(229,169,60,0.09)' : 'var(--well)');
        const badge = isRoot
          ? '<span style="font-size:9px;font-weight:700;color:#f87171;">ROOT</span>'
          : (isCarry ? `<span style="font-size:9px;font-weight:600;color:#e5a93c;">←C${PREV_CYL[i] + 1} CARRY</span>` : '');
        const arrow = pos < 3 ? '<div style="color:#475569;font-size:12px;align-self:center;padding:0 1px;">→</div>' : '';
        return `<div style="flex:1;min-width:0;background:${bg};border:1px solid ${bdr};border-radius:7px;padding:5px 6px;">` +
          `<div class="row-between"><b style="color:${CYL_COLORS[i]};font-size:11px;">C${i + 1}</b>${badge}</div>` +
          `<div style="font-size:12px;font-weight:700;font-variant-numeric:tabular-nums;margin-top:2px;color:${cf.net[i] >= 1.2 ? '#f87171' : 'var(--txt)'}">${fmtSign(cf.net[i], 2)}%</div>` +
          `<div style="font-size:9.5px;color:var(--mut);font-variant-numeric:tabular-nums;">Raw ${fmtSign(cf.pct[i], 1)}%</div>` +
          `<div style="font-size:9.5px;color:var(--mut);font-variant-numeric:tabular-nums;">${(cf.us[i] / 1000).toFixed(2)}ms</div>` +
          `</div>${arrow}`;
      }).join('');
    }

    // Draw the single colored sequential firing-order line (prev -> selected -> next, 12 strokes!)
    drawSingleCycleCanvas(idx);
  }

  function drawSingleCycleCanvas(centerIdx) {
    const c = document.getElementById('cylCycleCanvas');
    if (!c || centerIdx < 0) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cw = Math.max(260, Math.round((c.clientWidth || 320) * dpr));
    const ch = Math.round(86 * dpr);
    if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
    const ctx = c.getContext('2d');
    const W = c.width, H = c.height;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0b1019';
    ctx.fillRect(0, 0, W, H);

    // Gather up to 3 neighboring frames: [prev, selected, next]
    const frames = [];
    if (centerIdx > 0) frames.push({ f: hist[centerIdx - 1], sel: false });
    frames.push({ f: hist[centerIdx], sel: true });
    if (centerIdx < hist.length - 1) frames.push({ f: hist[centerIdx + 1], sel: false });

    const pts = [];
    frames.forEach((item, fi) => {
      FIRE_ORDER.forEach(cylIdx => {
        pts.push({
          cyl: cylIdx,
          val: item.f.pct[cylIdx],
          net: item.f.net[cylIdx],
          sel: item.sel,
          cycleIdx: fi
        });
      });
    });
    if (pts.length < 4) return;

    const padL = Math.round(34 * dpr), padR = Math.round(10 * dpr), padT = Math.round(12 * dpr), padB = Math.round(16 * dpr);
    const pW = W - padL - padR, pH = H - padT - padB;
    let mn = -1.2, mx = 2.0;
    pts.forEach(p => { if (p.val < mn) mn = p.val; if (p.val > mx) mx = p.val; });
    const yb = niceBounds(mn - 0.3, mx + 0.4, 3, false);

    const xOf = k => padL + (k / Math.max(1, pts.length - 1)) * pW;
    const yOf = v => padT + (1 - (v - yb.min) / Math.max(1e-6, yb.max - yb.min)) * pH;

    // Highlight selected 4-stroke cycle band
    const selStart = pts.findIndex(p => p.sel);
    if (selStart >= 0) {
      const x0 = xOf(Math.max(0, selStart - 0.3));
      const x1 = xOf(Math.min(pts.length - 1, selStart + 3.3));
      ctx.fillStyle = 'rgba(96,165,250,0.08)';
      ctx.fillRect(x0, padT, x1 - x0, pH);
    }

    // Zero & +1.5% lines
    const y0 = yOf(0);
    ctx.strokeStyle = '#334155'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(padL, y0); ctx.lineTo(W - padR, y0); ctx.stroke();
    const y15 = yOf(1.5);
    if (y15 >= padT && y15 <= padT + pH) {
      ctx.strokeStyle = 'rgba(224,93,93,0.45)'; ctx.setLineDash([3 * dpr, 3 * dpr]);
      ctx.beginPath(); ctx.moveTo(padL, y15); ctx.lineTo(W - padR, y15); ctx.stroke();
      ctx.setLineDash([]);
    }

    // Y ticks
    ctx.font = Math.round(8.5 * dpr) + 'px sans-serif';
    ctx.fillStyle = '#64748b'; ctx.textAlign = 'right';
    ctx.fillText(fmtSign(yb.max, 0) + '%', padL - 4 * dpr, padT + 7 * dpr);
    ctx.fillText('0%', padL - 4 * dpr, y0 + 3 * dpr);
    ctx.fillText(fmtSign(yb.min, 0) + '%', padL - 4 * dpr, padT + pH);

    // Draw ONE continuous multi-colored firing-order line (every stroke colored by its cylinder!)
    ctx.lineWidth = Math.max(1.8, 2.0 * dpr * 0.8);
    for (let k = 1; k < pts.length; k++) {
      const a = pts[k - 1], b = pts[k];
      ctx.strokeStyle = CYL_COLORS[b.cyl];
      ctx.globalAlpha = (a.sel || b.sel) ? 1.0 : 0.45;
      ctx.beginPath();
      ctx.moveTo(xOf(k - 1), yOf(a.val));
      ctx.lineTo(xOf(k), yOf(b.val));
      ctx.stroke();
    }
    ctx.globalAlpha = 1.0;

    // Cylinder dots & firing labels (1, 3, 4, 2)
    ctx.font = '600 ' + Math.round(8.5 * dpr) + 'px sans-serif';
    ctx.textAlign = 'center';
    for (let k = 0; k < pts.length; k++) {
      const p = pts[k], x = xOf(k), y = yOf(p.val);
      ctx.fillStyle = CYL_COLORS[p.cyl];
      ctx.globalAlpha = p.sel ? 1.0 : 0.5;
      ctx.beginPath(); ctx.arc(x, y, (p.sel ? 3.2 : 2.2) * dpr, 0, Math.PI * 2); ctx.fill();
      ctx.fillText(String(p.cyl + 1), x, H - 3 * dpr);
    }
    ctx.globalAlpha = 1.0;
  }

  // ==================== FIRING-ORDER CYLINDER BARS ====================
  function renderBars() {
    const barsEl = document.getElementById('cylBars');
    const hdrEl = document.getElementById('cylFrames');
    if (!barsEl || !hdrEl) return;

    const frames = getActiveBarsFrames();
    const st = computeRangeStats(frames);
    lastLiveStats = st;

    const scopeLbl = (statsScope === 'WIN' && winSec !== 0) ? 'Window' : 'Full';
    hdrEl.textContent = `${scopeLbl}: ${st.n}f · ${st.avgRpm || '--'} RPM · ${st.avgMeanMs ? st.avgMeanMs.toFixed(2) : '--'} ms`;

    let html = '';
    for (let pos = 0; pos < 4; pos++) {
      const i = FIRE_ORDER[pos];
      const netV = st.netMed[i];
      const rawV = st.rawMed[i];
      const pkV  = st.netMax[i];
      const miss = st.rootMiss[i];
      const carry = st.carryShadow[i];

      const wPct = Math.min(50, Math.abs(netV) / 2.2 * 50);
      const left = netV >= 0 ? 50 : (50 - wPct);
      const rawTick = Math.max(2, Math.min(98, 50 + (rawV / 2.2) * 50));
      const col = (netV >= 1.2 || miss >= Math.max(10, st.n * 0.1)) ? '#e05d5d'
                : (netV >= 0.45 ? '#e5a93c' : CYL_COLORS[i]);

      const carryTag = carry > 0
        ? ` · <span style="color:#94a3b8;">Carry: ${carry}</span>`
        : '';
      const chain = pos < 3 ? `<span style="color:#475569;font-size:10px;margin-left:5px;">→ C${FIRE_ORDER[pos + 1] + 1}</span>` : '';

      html += `<div class="cyl-row">
        <div class="row-between" style="font-size:11.5px;font-variant-numeric:tabular-nums;">
          <span><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${CYL_COLORS[i]};margin-right:5px;"></span><b>CYL ${i + 1}</b>${chain}</span>
          <span><b style="color:${col}">Net ${fmtSign(netV, 2)}%</b> <span class="sub">(raw ${fmtSign(rawV, 2)}%)</span></span>
        </div>
        <div class="cyl-bar-bg">
          <div class="cyl-mid"></div>
          <div class="cyl-fill" style="left:${left}%;width:${Math.max(1.5, wPct)}%;background:${col};"></div>
          ${Math.abs(rawV - netV) >= 0.18 ? `<div style="position:absolute;left:${rawTick}%;top:1px;bottom:1px;width:2px;background:rgba(226,232,240,0.45);" title="Raw"></div>` : ''}
        </div>
        <div class="row-between" style="font-size:10.5px;color:var(--mut);margin-top:2px;">
          <span>Peak Net +${pkV.toFixed(2)}%</span>
          <span>Root Miss: <b class="${miss > 0 ? 'c-red' : ''}">${miss}</b>${carryTag}</span>
        </div>
      </div>`;
    }
    barsEl.innerHTML = html;
    if (baselineStats) renderBaselineCompare(st);
  }

  // ==================== RPM-BAND & WARMUP BREAKDOWN MATRIX ====================
  function renderRpmMatrix() {
    const card = document.getElementById('cylMatrixCard');
    const body = document.getElementById('cylMatrixBody');
    if (!card || !body) return;
    if (hist.length < 15) { card.style.display = 'none'; return; }
    card.style.display = 'block';

    const steady = hist.filter(f => !f.trans);
    const use = steady.length >= 10 ? steady : hist;
    const mid = Math.floor(use.length / 2);

    const bands = [
      { lbl: '<1k',     lo: 0,    hi: 1000 },
      { lbl: '1–1.8k',  lo: 1000, hi: 1800 },
      { lbl: '1.8–2.8k',lo: 1800, hi: 2800 },
      { lbl: '2.8k+',   lo: 2800, hi: 9999 }
    ];
    const activeBands = bands.filter(b => use.some(f => f.rpm >= b.lo && f.rpm < b.hi));

    let h = '<table><tr><th>Cyl</th>' +
      activeBands.map(b => `<th>${b.lbl}</th>`).join('') +
      '<th>Early→Late</th></tr>';

    for (let pos = 0; pos < 4; pos++) {
      const i = FIRE_ORDER[pos];
      h += `<tr><td><b style="color:${CYL_COLORS[i]}">C${i + 1}</b></td>`;
      activeBands.forEach(b => {
        const sub = use.filter(f => f.rpm >= b.lo && f.rpm < b.hi);
        if (sub.length < 4) { h += '<td class="sub">—</td>'; return; }
        const med = median(sub.map(f => f.net[i]));
        const miss = sub.filter(f => f.net[i] >= 1.5).length;
        const rate = miss / sub.length;
        const bg = (med >= 0.7 || rate >= 0.12) ? 'rgba(224,93,93,0.16)'
                 : (med >= 0.35 || rate >= 0.04) ? 'rgba(229,169,60,0.14)' : 'transparent';
        const fg = (med >= 0.7 || rate >= 0.12) ? '#f87171'
                 : (med >= 0.35 || rate >= 0.04) ? '#e5a93c' : '#94a3b8';
        h += `<td style="background:${bg};color:${fg};font-variant-numeric:tabular-nums;"><b>${fmtSign(med, 1)}%</b><br><span style="font-size:9.5px;opacity:0.85;">${miss}m/${sub.length}</span></td>`;
      });
      const eMed = median(use.slice(0, mid).map(f => f.net[i]));
      const lMed = median(use.slice(mid).map(f => f.net[i]));
      const d = lMed - eMed;
      const dCol = d <= -0.2 ? 'c-grn' : (d >= 0.2 ? 'c-red' : 'sub');
      h += `<td class="${dCol}" style="font-variant-numeric:tabular-nums;">${fmtSign(eMed, 1)}→${fmtSign(lMed, 1)}%</td></tr>`;
    }
    h += '</table>';
    body.innerHTML = h;
  }

  // ==================== FILTERABLE ROOT-CAUSE EVENT FEED ====================
  function renderEvents() {
    const cnt = document.getElementById('cylEvCount');
    const el = document.getElementById('cylEventList');
    const bar = document.getElementById('cylEvFilterBar');
    if (!cnt || !el) return;

    if (bar) {
      const chips = [[-1, 'All'], [0, 'C1'], [2, 'C3'], [3, 'C4'], [1, 'C2']].map(([val, lbl]) => {
        const on = (evCylFilter === val);
        const col = val >= 0 ? CYL_COLORS[val] : '#60a5fa';
        return `<button class="pill" style="cursor:pointer;border-color:${on ? col + '88' : 'var(--bdr)'};color:${on ? 'var(--txt)' : 'var(--mut)'};background:${on ? col + '22' : 'var(--well)'}" onclick="CylScope.setEvCyl(${val})">${lbl}</button>`;
      }).join('');
      bar.innerHTML = chips +
        `<button class="pill ${evRootOnly ? 'on' : ''}" style="cursor:pointer;margin-left:auto;" onclick="CylScope.toggleEvRootOnly()">${evRootOnly ? 'Root Only' : 'Incl. Carry'}</button>` +
        `<button class="pill" style="cursor:pointer;" onclick="CylScope.setEvSort('${evSort === 'WORST' ? 'TIME' : 'WORST'}')">Sort: ${evSort === 'WORST' ? 'Worst' : 'Time'}</button>`;
    }

    let list = allEvents.filter(e => (!evRootOnly || e.isRoot) && (evCylFilter < 0 || e.cyl === evCylFilter));
    const totalShown = list.length;
    if (evSort === 'WORST') list = list.slice().sort((a, b) => (b.isRoot ? b.net : b.raw) - (a.isRoot ? a.net : a.raw));
    else list = list.slice().reverse();

    cnt.textContent = String(totalShown);
    cnt.className = 'pill ' + (totalShown > 0 ? 'red' : '');

    if (!list.length) {
      el.innerHTML = '<span class="sub">No matching root spikes detected. Tap any event to jump and open its Firing-Order Cycle Strip.</span>';
      return;
    }

    el.innerHTML = list.slice(0, 20).map(ev => {
      const col = CYL_COLORS[ev.cyl];
      const tag = ev.isRoot
        ? `<b style="color:${col}">CYL ${ev.cyl + 1} ${ev.severity}</b> <b>${fmtSign(ev.net, 2)}%</b> net` +
          (ev.follower >= 0 ? ` <span class="sub">(→C${ev.follower + 1} carry)</span>` : '')
        : `<span style="color:#94a3b8;">CYL ${ev.cyl + 1} CARRY</span> ${fmtSign(ev.raw, 2)}% raw <span class="sub">(from C${ev.fromCyl + 1})</span>`;
      return `<div class="ev-item" onclick="CylScope.jumpToEvent(${ev.seq},${ev.ts})">
        <div>${tag}</div>
        <div class="sub" style="font-variant-numeric:tabular-nums;">${ev.rpm} RPM · ${fTime(ev.ts)}</div>
      </div>`;
    }).join('');
  }

  function jumpToEvent(seq, ts) {
    if (!hist.length) return;
    paused = true;
    winSec = 16;
    const tMin = hist[0].ts, tMax = hist[hist.length - 1].ts;
    viewEndTs = Math.max(tMin + 16000, Math.min(tMax, ts + 8000));
    cursorSeq = seq;
    const found = hist.find(f => f.seq === seq);
    if (found) showInspector(found);
    updateWinButtons();
    updatePauseUi();
    drawScope();
    renderBars();
    const sc = document.getElementById('cylScope');
    if (sc) sc.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function renderAll() {
    updatePauseUi();
    renderVerdict();
    drawScope();
    renderBars();
    renderRpmMatrix();
    renderEvents();
  }

  // ==================== TOUCH & MOVABLE CROSSHAIR INTERACTION ====================
  function initCanvasInteraction() {
    const c = document.getElementById('cylScope');
    if (!c) return;

    let dragActive = false, dragMoved = false, dragStartX = 0, dragStartEndTs = 0, dragSpanMs = 30000;
    let scrubMode = false, holdTimer = null;
    let pinchStartDist = 0, pinchStartWin = 30, pinchAnchorFrac = 0.5, pinchAnchorTs = 0;

    function getSpanMs() {
      if (!hist.length) return 30000;
      const total = Math.max(2000, hist[hist.length - 1].ts - hist[0].ts);
      return (winSec === 0) ? total : (winSec * 1000);
    }
    function clampEndTs(endTs, spanMs) {
      if (!hist.length) return endTs;
      const tMin = hist[0].ts, tMax = hist[hist.length - 1].ts;
      if (tMax - tMin <= spanMs) return tMax;
      return Math.max(tMin + spanMs, Math.min(tMax, endTs));
    }
    function pickAtClientX(clientX) {
      if (!hist.length) return;
      const rect = c.getBoundingClientRect();
      const px = (clientX - rect.left) * (c.width / Math.max(1, rect.width));
      const g = scopeGeom;
      const frac = Math.max(0, Math.min(1, (px - g.padL) / Math.max(1, g.W - g.padL - g.padR)));
      const targetTs = g.tStart + frac * (g.tEnd - g.tStart);
      let best = hist[0], bestD = Math.abs(hist[0].ts - targetTs);
      for (let i = 1; i < hist.length; i++) {
        const d = Math.abs(hist[i].ts - targetTs);
        if (d < bestD) { bestD = d; best = hist[i]; }
      }
      cursorSeq = best.seq;
      showInspector(best);
      drawScope();
    }
    function nearExistingCrosshair(clientX) {
      if (cursorSeq == null) return false;
      const cf = hist.find(f => f.seq === cursorSeq);
      if (!cf) return false;
      const rect = c.getBoundingClientRect();
      const g = scopeGeom;
      const cxCss = ((g.padL + ((cf.ts - g.tStart) / Math.max(1, g.tEnd - g.tStart)) * (g.W - g.padL - g.padR)) / g.W) * rect.width;
      return Math.abs((clientX - rect.left) - cxCss) <= 26;
    }

    c.addEventListener('touchstart', e => {
      if (!hist.length) return;
      clearTimeout(holdTimer);
      if (e.touches.length === 1) {
        const tx = e.touches[0].clientX;
        if (nearExistingCrosshair(tx)) {
          scrubMode = true; dragActive = false;
          pickAtClientX(tx);
          return;
        }
        scrubMode = false;
        dragActive = true; dragMoved = false;
        dragStartX = tx;
        dragSpanMs = getSpanMs();
        dragStartEndTs = paused ? viewEndTs : hist[hist.length - 1].ts;
        holdTimer = setTimeout(() => {
          if (dragActive && !dragMoved) {
            scrubMode = true; dragActive = false;
            pickAtClientX(dragStartX);
          }
        }, 280);
      } else if (e.touches.length === 2) {
        scrubMode = false; dragActive = false;
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        pinchStartDist = Math.max(10, Math.hypot(dx, dy));
        const curSpan = getSpanMs();
        pinchStartWin = curSpan / 1000.0;
        const rect = c.getBoundingClientRect();
        const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2 - rect.left;
        pinchAnchorFrac = Math.max(0.05, Math.min(0.95, midX / Math.max(1, rect.width)));
        const curEnd = paused ? viewEndTs : hist[hist.length - 1].ts;
        pinchAnchorTs = curEnd - (1 - pinchAnchorFrac) * curSpan;
      }
    }, { passive: true });

    c.addEventListener('touchmove', e => {
      if (!hist.length) return;
      if (e.touches.length === 1 && scrubMode) {
        e.preventDefault();
        pickAtClientX(e.touches[0].clientX);
        return;
      }
      if (e.touches.length === 1 && dragActive) {
        const dx = e.touches[0].clientX - dragStartX;
        if (Math.abs(dx) > 7) { dragMoved = true; clearTimeout(holdTimer); }
        if (!dragMoved) return;
        e.preventDefault();
        const rect = c.getBoundingClientRect();
        const dt = -(dx / Math.max(1, rect.width)) * dragSpanMs;
        paused = true;
        viewEndTs = clampEndTs(dragStartEndTs + dt, dragSpanMs);
        updatePauseUi();
        drawScope();
        renderBars();
      } else if (e.touches.length === 2 && pinchStartDist > 0) {
        e.preventDefault();
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.max(10, Math.hypot(dx, dy));
        winSec = Math.max(4, Math.min(1800, Math.round(pinchStartWin * (pinchStartDist / dist))));
        const newSpan = winSec * 1000;
        paused = true;
        viewEndTs = clampEndTs(pinchAnchorTs + (1 - pinchAnchorFrac) * newSpan, newSpan);
        updateWinButtons();
        updatePauseUi();
        drawScope();
        renderBars();
      }
    }, { passive: false });

    c.addEventListener('touchend', e => {
      clearTimeout(holdTimer);
      if (dragActive && !dragMoved && !scrubMode && e.changedTouches.length === 1) {
        pickAtClientX(e.changedTouches[0].clientX);
      }
      dragActive = false; scrubMode = false; pinchStartDist = 0;
    });
    c.addEventListener('click', e => { pickAtClientX(e.clientX); });
    window.addEventListener('resize', () => {
      const pg = document.getElementById('pg-cyl');
      if (pg && pg.classList.contains('active')) {
        drawScope();
        if (cursorSeq != null) {
          const cf = hist.find(f => f.seq === cursorSeq);
          if (cf) showInspector(cf);
        }
      }
    });
  }

  function init() {
    buildLegend();
    initCanvasInteraction();
    updateWinButtons();
    updatePauseUi();
  }

  function onTabActive() {
    if (source === 'LIVE') {
      syncLiveHistory();
      renderAll();
    } else {
      refreshBalanceLogs(!loadedFile);
      drawScope();
    }
  }

  window.CylScope = {
    init, onTabActive, onLivePoll,
    setSource, togglePicker, refreshBalanceLogs, loadSelectedBalLog, deleteSelectedBalLog,
    startLive, resetLive, saveCsv,
    setLayout, setPlotMode, toggleSmooth, toggleTrace, clearSolo,
    setWindow, zoom, togglePause, jumpLive, onPanSlider,
    setStatsScope, setEvCyl, toggleEvRootOnly, setEvSort, jumpToEvent,
    saveBaseline, clearBaseline,
    closeInspector: () => { cursorSeq = null; hideInspector(); drawScope(); }
  };
})();
