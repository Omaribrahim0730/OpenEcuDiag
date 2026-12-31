/*
 * OpenECU Diag — 21 02 Cylinder Scope (v3.1 — Zero-Bloat 3-Objective Edition)
 *
 * Designed strictly around 3 diagnostic objectives:
 *  1. Imbalance : Steady torque balance when all 4 run (Exact Zero-Sum Linear Flywheel
 *                 Deconvolution x_i = y_i - 0.45*y_prev(i) + Quiet-Cycle baseline + 2s smooth ribbons)
 *  2. Misfires  : Transient dips/spikes (4-lane positive spike timeline + ALWAYS-VISIBLE
 *                 live/scrubbable 5-cycle Single Colored Firing-Order Line C1->C3->C4->C2
 *                 with ROOT vs CARRY markers and frame-by-frame < > stepping)
 *  3. Raw       : Untouched ECU 21 02 data (Stroke ms or Raw % + RPM + exact us & raw hex)
 */
(function () {
  'use strict';

  const CYL_COLORS = ['#60a5fa', '#34c77b', '#e05d5d', '#e5a93c'];
  const CYL_NAMES  = ['C1', 'C2', 'C3', 'C4'];
  const RPM_COLOR  = '#a78bfa';
  const FIRE_ORDER = [0, 2, 3, 1]; // C1 -> C3 -> C4 -> C2
  const PREV_CYL   = [1, 3, 0, 2]; // prev(C1)=C2, prev(C2)=C4, prev(C3)=C1, prev(C4)=C3
  const NEXT_CYL   = [2, 0, 3, 1]; // next(C1)=C3, next(C2)=C1, next(C3)=C4, next(C4)=C2

  const ALPHA_FLY   = 0.45; // Exact linear flywheel inertia carry-over coefficient
  const TRANS_RPM_S = 150;  // Transient RPM guard threshold (rpm/s)

  // Data state
  let source = 'LIVE';        // 'LIVE' | 'SAVED'
  let loadedFile = '';
  let loadedMeta = null;
  let pickerOpen = true;

  let hist = [];              // Processed frames
  let allEvents = [];
  let rawEpoch = 0;
  let lastSeq = 0;
  let modeRunning = false;
  let baselineStats = null;

  // 3-Objective UI state (zero bloat!)
  let objMode = 'MISFIRES';   // 'IMBALANCE' | 'MISFIRES' | 'RAW'
  let rawUnit = 'MS';         // 'MS' | 'PCT' (only shown inside RAW mode)
  let showRpm = true;
  let soloCyl = -1;           // -1 = all, 0..3 = solo highlighted in Imbalance / Raw

  // Window & Crosshair
  let paused = false;
  let winSec = 30;            // 0 = All
  let viewEndTs = 0;
  let cursorSeq = null;
  let scopeGeom = { padL: 46, padR: 12, padT: 14, padB: 22, tStart: 0, tEnd: 1, W: 340, H: 240, dpr: 1 };

  // Unified Health Card state
  let statsScope = 'WIN';     // 'WIN' | 'ALL'
  let rpmDrawerOpen = false;
  let evDrawerOpen = false;
  let evCylFilter = -1;
  let evRootOnly = true;
  let evSort = 'WORST';       // 'WORST' | 'TIME'

  function B() { return window.AndroidBridge; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function fmtSign(v, dec) {
    const d = dec == null ? 1 : dec;
    return (v >= 0 ? '+' : '') + Number(v || 0).toFixed(d);
  }
  function fTime(ts) { return new Date(ts).toTimeString().split(' ')[0]; }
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

  function niceBounds(mn, mx, targetTicks, nonNeg) {
    if (!isFinite(mn) || !isFinite(mx)) return { min: 0, max: 4, ticks: [0, 1, 2, 3, 4], step: 1 };
    if (Math.abs(mx - mn) < 0.05) { mn = nonNeg ? 0 : mn - 1; mx += 1; }
    const divs = targetTicks || 4;
    const rawStep = (mx - mn) / divs;
    const pow = Math.pow(10, Math.floor(Math.log10(Math.max(1e-6, rawStep))));
    const frac = rawStep / pow;
    const nf = frac <= 1 ? 1 : (frac <= 1.5 ? 1.5 : (frac <= 2 ? 2 : (frac <= 2.5 ? 2.5 : (frac <= 5 ? 5 : 10))));
    const step = nf * pow;
    let nMin = Math.floor(mn / step) * step;
    if (nonNeg && nMin < 0) nMin = 0;
    const nMax = Math.max(nMin + step, Math.ceil(mx / step) * step);
    const ticks = [];
    for (let v = nMin; v <= nMax + step * 0.001 && ticks.length < 14; v += step) {
      ticks.push(Math.round(v * 1000) / 1000);
    }
    return { min: nMin, max: ticks[ticks.length - 1] || nMax, ticks, step };
  }

  // ==================== EXACT ZERO-SUM SIGNAL ENGINE ====================
  function processAllFrames() {
    const n = hist.length;
    if (!n) { allEvents = []; return; }

    // Pass 1: Detect per-frame slot updates (1-2 slots = ESP-01S high-speed stroke-by-stroke; 3-4 = BT ELM)
    // and compute multi-scale RPM rate (~300ms span) + raw transient flags
    const rawTrans = new Uint8Array(n);
    for (let idx = 0; idx < n; idx++) {
      const f = hist[idx];
      const prev = idx > 0 ? hist[idx - 1] : null;

      let mask = 0x0F, chCnt = 4;
      if (prev && (f.ts - prev.ts) < 1000) {
        mask = 0; chCnt = 0;
        for (let i = 0; i < 4; i++) {
          if (f.us[i] !== prev.us[i]) { mask |= (1 << i); chCnt++; }
        }
        if (chCnt === 0) { mask = 0; }
      }
      f.changedMask = mask;
      f.changedCount = chCnt;
      f.isHiSpeed = (chCnt === 1 || chCnt === 2);

      // Multi-scale RPM slope over ~300ms window (works identically at 4 Hz BT and 85 Hz ESP-01S!)
      let l = idx, r = idx;
      while (l > 0 && (f.ts - hist[l].ts) < 150) l--;
      while (r < n - 1 && (hist[r].ts - f.ts) < 150) r++;
      let dRpmS = 0;
      const dtSpan = (hist[r].ts - hist[l].ts) / 1000.0;
      if (dtSpan > 0.04 && dtSpan < 2.5) {
        dRpmS = (hist[r].rpm - hist[l].rpm) / dtSpan;
      }
      // Also check immediate local slope & sudden step jumps (sharp rev onset/cutoff)
      let stepJump = 0;
      if (prev && (f.ts - prev.ts) < 600) {
        stepJump = Math.abs(f.rpm - prev.rpm);
      }
      f.dRpmS = dRpmS;
      if (Math.abs(dRpmS) > TRANS_RPM_S || stepJump > 38) {
        rawTrans[idx] = 1;
      }
    }

    // Pass 2: Pad transient zones by ±260ms so all 4 stale slots in ME7's ring buffer flush cleanly!
    const transPad = new Uint8Array(n);
    for (let idx = 0; idx < n; idx++) {
      if (!rawTrans[idx]) continue;
      const t0 = hist[idx].ts;
      transPad[idx] = 1;
      for (let j = idx - 1; j >= 0 && (t0 - hist[j].ts) <= 260; j--) transPad[j] = 1;
      for (let j = idx + 1; j < n && (hist[j].ts - t0) <= 260; j++) transPad[j] = 1;
    }

    let emaBal = [0, 0, 0, 0], emaInit = false;

    for (let idx = 0; idx < n; idx++) {
      const f = hist[idx];
      const prev = idx > 0 ? hist[idx - 1] : null;
      f.trans = (transPad[idx] === 1);

      const dtPrev = prev ? (f.ts - prev.ts) / 1000.0 : 99;
      const hasAdjPrev = prev && dtPrev > 0.02 && dtPrev < 0.65;

      // 1. Exact Linear Zero-Sum Flywheel Deconvolution: bal[i] = pct[i] - 0.45 * pct[prev(i)]
      //    Guaranteed sum(bal) == 0.00% identically!
      const bal = [0, 0, 0, 0];
      const spike = [0, 0, 0, 0];
      const carryShadow = [false, false, false, false];
      let maxSpk = -99;

      for (let i = 0; i < 4; i++) {
        const p = PREV_CYL[i];
        const b = f.pct[i] - ALPHA_FLY * f.pct[p];
        bal[i] = b;
        // 2. Wrap-guarded transient spike score (catches ME7 ring-buffer wrap carry-over)
        let sp = b;
        if (hasAdjPrev && prev.pct[p] > 0.8 && f.pct[p] < prev.pct[p] * 0.55 && b > 0.8) {
          sp = f.pct[i] - ALPHA_FLY * prev.pct[p];
        }
        spike[i] = sp;
        if (sp > maxSpk) maxSpk = sp;
        carryShadow[i] = (f.pct[i] >= 1.2 && sp < 1.0);
      }

      f.bal = bal;
      f.spike = spike;
      f.carryShadow = carryShadow;
      f.quiet = (!f.trans && maxSpk < 1.2); // All 4 firing cleanly without a misfire spike

      // 3. Smooth 2.0s EMA of zero-sum balance (update each cyl only when it fires on hi-speed ESP-01S!)
      if (!emaInit || dtPrev > 2.0 || dtPrev <= 0) {
        for (let i = 0; i < 4; i++) emaBal[i] = bal[i];
        emaInit = true;
      } else if (!f.trans) {
        const dtEff = f.isHiSpeed ? Math.min(1.0, dtPrev * 4.0) : dtPrev;
        const a = 1 - Math.exp(-dtEff / 2.0);
        for (let i = 0; i < 4; i++) {
          if (!f.isHiSpeed || ((f.changedMask & (1 << i)) !== 0)) {
            emaBal[i] += a * (bal[i] - emaBal[i]);
          }
        }
      }
      f.emaBal = emaBal.slice();
    }

    // Extract deduplicated root-cause & carry-over events
    const evs = [];
    const lastEvTs = [0, 0, 0, 0];
    for (let idx = 0; idx < n; idx++) {
      const f = hist[idx];
      if (f.trans) continue;
      let bestRoot = -1, bestSpk = 1.19;
      for (let i = 0; i < 4; i++) {
        if (f.spike[i] > bestSpk) { bestSpk = f.spike[i]; bestRoot = i; }
      }
      if (bestRoot >= 0 && (f.ts - lastEvTs[bestRoot] >= 700)) {
        lastEvTs[bestRoot] = f.ts;
        const fol = NEXT_CYL[bestRoot];
        const hasCarry = f.pct[fol] >= 0.45 && f.pct[bestRoot] >= 1.0;
        evs.push({
          seq: f.seq, ts: f.ts, cyl: bestRoot, rpm: f.rpm,
          spk: Math.round(f.spike[bestRoot] * 100) / 100,
          raw: Math.round(f.pct[bestRoot] * 100) / 100,
          isRoot: true,
          severity: f.spike[bestRoot] >= 1.5 ? 'MISS' : 'DIP',
          follower: hasCarry ? fol : -1,
          fromCyl: -1
        });
      } else {
        for (let i = 0; i < 4; i++) {
          if (f.carryShadow[i] && (f.ts - lastEvTs[i] >= 900)) {
            lastEvTs[i] = f.ts;
            evs.push({
              seq: f.seq, ts: f.ts, cyl: i, rpm: f.rpm,
              spk: Math.round(f.spike[i] * 100) / 100,
              raw: Math.round(f.pct[i] * 100) / 100,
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

  function computeRangeStats(frames) {
    const steady = [];
    const quiet = [];
    let transCnt = 0;
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      if (f.trans) transCnt++;
      else {
        steady.push(f);
        if (f.quiet) quiet.push(f);
      }
    }
    const useSteady = steady.length >= 3 ? steady : frames;
    // Use Quiet (all-4-firing) frames for Objective 1 balance whenever >= 12 quiet frames exist;
    // otherwise (e.g., continuously dead cylinder) fall back cleanly to all steady frames!
    const usedQuiet = quiet.length >= 12;
    const useBal = usedQuiet ? quiet : useSteady;

    const balArr = [[], [], [], []], rawArr = [[], [], [], []];
    const spkMax = [0, 0, 0, 0];
    const dipCnt = [0, 0, 0, 0], missCnt = [0, 0, 0, 0];
    const rawSpk = [0, 0, 0, 0], carryCnt = [0, 0, 0, 0];
    let rpmSum = 0, meanSum = 0;

    for (let k = 0; k < useBal.length; k++) {
      for (let i = 0; i < 4; i++) {
        balArr[i].push(useBal[k].bal[i]);
        rawArr[i].push(useBal[k].pct[i]);
      }
    }
    for (let k = 0; k < useSteady.length; k++) {
      const f = useSteady[k];
      rpmSum += f.rpm;
      meanSum += f.meanUs;
      for (let i = 0; i < 4; i++) {
        // On high-speed ESP-01S (1-2 slots changing/frame), count each stroke ONLY once when it actually fires!
        const firedHere = (!f.isHiSpeed || ((f.changedMask & (1 << i)) !== 0));
        if (!firedHere) continue;
        if (f.spike[i] > spkMax[i]) spkMax[i] = f.spike[i];
        if (f.spike[i] >= 1.5) missCnt[i]++;
        else if (f.spike[i] >= 0.8) dipCnt[i]++;
        if (f.pct[i] >= 1.2) {
          rawSpk[i]++;
          if (f.carryShadow[i]) carryCnt[i]++;
        }
      }
    }

    // Re-center medians strictly to zero mean (handles tiny odd-sample median drift)
    let balMed = [0, 1, 2, 3].map(i => median(balArr[i]));
    const bMean = (balMed[0] + balMed[1] + balMed[2] + balMed[3]) / 4.0;
    balMed = balMed.map(v => v - bMean);
    const rawMed = [0, 1, 2, 3].map(i => median(rawArr[i]));

    return {
      n: useSteady.length, quietN: quiet.length, usedQuiet, transCnt,
      avgRpm: useSteady.length ? Math.round(rpmSum / useSteady.length) : 0,
      avgMeanMs: useSteady.length ? (meanSum / useSteady.length) / 1000.0 : 0,
      balMed, rawMed, spkMax, dipCnt, missCnt, rawSpk, carryCnt
    };
  }

  // ==================== NAVIGATION & CONTROLS ====================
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
    if (src === 'SAVED') {
      pickerOpen = !loadedFile;
      updateHeaderCompact();
      refreshBalanceLogs(true);
    } else {
      loadedFile = ''; loadedMeta = null;
      rawEpoch = -1; hist = []; allEvents = []; lastSeq = 0;
      paused = false; winSec = 30;
      updateWinButtons();
      syncLiveHistory();
      renderAll();
    }
  }

  function setObjMode(m) {
    objMode = m;
    if (m === 'MISFIRES') soloCyl = -1;
    ['IMBALANCE', 'MISFIRES', 'RAW'].forEach(k => {
      const el = document.getElementById('om' + k);
      if (el) el.className = (k === m ? 'active' : '');
    });
    const rawBar = document.getElementById('cylRawUnitBar');
    if (rawBar) rawBar.style.display = (m === 'RAW' ? 'flex' : 'none');
    const fireWrap = document.getElementById('cylFiringWrap');
    if (fireWrap) fireWrap.style.display = (m === 'MISFIRES' ? 'block' : 'none');
    const rawInsp = document.getElementById('cylRawInspector');
    if (rawInsp) rawInsp.style.display = (m !== 'MISFIRES' && cursorSeq != null) ? 'block' : 'none';
    buildLegend();
    drawScope();
    if (m === 'MISFIRES') renderFiringSection();
    else if (cursorSeq != null) {
      const cf = hist.find(f => f.seq === cursorSeq);
      if (cf) renderRawInspector(cf);
    }
  }

  function setRawUnit(u) {
    rawUnit = u;
    const msB = document.getElementById('ruMS'), pcB = document.getElementById('ruPCT');
    if (msB) msB.className = (u === 'MS' ? 'active' : '');
    if (pcB) pcB.className = (u === 'PCT' ? 'active' : '');
    drawScope();
  }

  function toggleTrace(idx) {
    if (idx === 'rpm') {
      showRpm = !showRpm;
    } else if (objMode !== 'MISFIRES') {
      soloCyl = (soloCyl === idx) ? -1 : idx;
    } else {
      // In Misfires mode, tapping a cylinder pill jumps directly to that cylinder's worst spike!
      const ev = allEvents.filter(e => e.isRoot && e.cyl === idx).sort((a, b) => b.spk - a.spk)[0];
      if (ev) { jumpToEvent(ev.seq, ev.ts); return; }
    }
    buildLegend();
    drawScope();
  }

  function buildLegend() {
    const el = document.getElementById('cylLegend');
    if (!el) return;
    let html = FIRE_ORDER.map(i => {
      const col = CYL_COLORS[i];
      const active = (objMode === 'MISFIRES') ? true : (soloCyl === -1 || soloCyl === i);
      const isSolo = (objMode !== 'MISFIRES' && soloCyl === i);
      const dot = `<span style="width:7px;height:7px;border-radius:50%;background:${active ? col : '#475569'};display:inline-block;"></span>`;
      return `<button class="pill" style="cursor:pointer;border-color:${active ? col + '77' : 'var(--bdr)'};color:${active ? 'var(--txt)' : 'var(--mut)'};background:${isSolo ? col + '28' : (active ? col + '14' : 'var(--well)')}" onclick="CylScope.toggleTrace(${i})">${dot}${CYL_NAMES[i]}${isSolo ? ' · Solo' : ''}</button>`;
    }).join('');
    const rDot = `<span style="width:7px;height:7px;border-radius:50%;background:${showRpm ? RPM_COLOR : '#475569'};display:inline-block;"></span>`;
    html += `<button class="pill" style="cursor:pointer;border-color:${showRpm ? RPM_COLOR + '77' : 'var(--bdr)'};color:${showRpm ? 'var(--txt)' : 'var(--mut)'};background:${showRpm ? RPM_COLOR + '14' : 'var(--well)'}" onclick="CylScope.toggleTrace('rpm')">${rDot}RPM</button>`;
    el.innerHTML = html;
  }

  function refreshBalanceLogs(autoLoad) {
    try {
      const list = JSON.parse(B().listBalanceLogs());
      const sel = document.getElementById('selBalLog');
      const prev = sel.value || loadedFile;
      if (!list.length) {
        sel.innerHTML = '<option value="">No saved 21 02 logs in CheryA21_Logs/2102/</option>';
        document.getElementById('cylSavedMeta').textContent = 'Record a 21 02 session and tap Save CSV to analyze it here.';
        pickerOpen = true; updateHeaderCompact();
        if (source === 'SAVED') { hist = []; allEvents = []; loadedFile = ''; renderAll(); }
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
        if (res.error) { if (metaEl) metaEl.innerHTML = `<span class="c-red">${esc(res.error)}</span>`; return; }
        loadedFile = fn;
        loadedMeta = res.meta || null;
        hist = []; lastSeq = 0;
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
        // Auto-focus the Single Colored Firing Line on the worst root misfire spike so user sees it immediately!
        const topEv = allEvents.filter(e => e.isRoot).sort((a, b) => b.spk - a.spk)[0];
        cursorSeq = topEv ? topEv.seq : (hist.length ? hist[hist.length - 1].seq : null);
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
    loadedFile = ''; pickerOpen = true;
    refreshBalanceLogs(true);
  }

  function startLive() {
    if (source !== 'LIVE') setSource('LIVE');
    paused = false; cursorSeq = null;
    updatePauseUi();
    if (typeof window.setMode === 'function') window.setMode('CYL_BALANCE');
  }
  function resetLive() {
    B().resetCylStats();
    hist = []; allEvents = []; lastSeq = 0; cursorSeq = null; paused = false;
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

  function setWindow(sec) {
    winSec = sec;
    if (sec === 0 && hist.length) viewEndTs = hist[hist.length - 1].ts;
    updateWinButtons();
    drawScope();
    renderHealthCard();
  }
  function zoom(factor) {
    const cur = (winSec === 0)
      ? (hist.length > 1 ? Math.max(10, (hist[hist.length - 1].ts - hist[0].ts) / 1000) : 30)
      : winSec;
    winSec = Math.max(4, Math.min(1800, Math.round(cur * factor)));
    updateWinButtons();
    drawScope();
    renderHealthCard();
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
    updatePauseUi(); drawScope();
  }
  function jumpLive() {
    paused = false; cursorSeq = null;
    updatePauseUi(); drawScope(); renderFiringSection(); renderHealthCard();
  }
  function onPanSlider() {
    if (hist.length < 2) return;
    const v = Number(document.getElementById('cylPanSlider').value) / 1000.0;
    const tMin = hist[0].ts, tMax = hist[hist.length - 1].ts;
    const spanMs = (winSec === 0) ? (tMax - tMin) : (winSec * 1000);
    if (tMax - tMin <= spanMs) viewEndTs = tMax;
    else { viewEndTs = (tMin + spanMs) + v * ((tMax - tMin) - spanMs); paused = (v < 0.995); }
    updatePauseUi(); drawScope(); renderHealthCard();
  }

  function stepCycle(delta) {
    if (!hist.length) return;
    let idx = cursorSeq != null ? hist.findIndex(f => f.seq === cursorSeq) : (hist.length - 1);
    if (idx < 0) idx = hist.length - 1;
    // In high-speed single-stroke mode (ESP-01S), step by 4 stroke-frames = 1 full engine cycle!
    const mult = (hist[idx] && hist[idx].isHiSpeed) ? 4 : 1;
    idx = Math.max(0, Math.min(hist.length - 1, idx + delta * mult));
    cursorSeq = hist[idx].seq;
    // Keep crosshair inside visible window if zoomed
    if (winSec !== 0) {
      const { tStart, tEnd } = getVisibleFrames();
      if (hist[idx].ts < tStart || hist[idx].ts > tEnd) {
        paused = true;
        viewEndTs = Math.min(hist[hist.length - 1].ts, hist[idx].ts + (winSec * 500));
      }
    }
    drawScope();
    renderFiringSection();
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
        pill.className = 'pill'; pill.textContent = hist.length ? `${hist.length}F` : 'IDLE';
      }
    }
  }

  function setStatsScope(sc) {
    statsScope = sc;
    const w = document.getElementById('csWin'), a = document.getElementById('csAll');
    if (w) w.className = (sc === 'WIN' ? 'active' : '');
    if (a) a.className = (sc === 'ALL' ? 'active' : '');
    renderHealthCard();
  }
  function toggleRpmDrawer() {
    rpmDrawerOpen = !rpmDrawerOpen;
    const d = document.getElementById('cylRpmDrawer'), ch = document.getElementById('cylRpmChev');
    if (d) d.style.display = rpmDrawerOpen ? 'block' : 'none';
    if (ch) ch.textContent = rpmDrawerOpen ? 'Hide ▴' : 'Show ▾';
    if (rpmDrawerOpen) renderRpmMatrix();
  }
  function toggleEvDrawer() {
    evDrawerOpen = !evDrawerOpen;
    const d = document.getElementById('cylEvDrawer'), ch = document.getElementById('cylEvChev');
    if (d) d.style.display = evDrawerOpen ? 'block' : 'none';
    if (ch) ch.textContent = evDrawerOpen ? 'Hide ▴' : 'Show ▾';
    if (evDrawerOpen) renderEvents();
  }
  function setEvCyl(c) { evCylFilter = c; renderEvents(); }
  function toggleEvRootOnly() { evRootOnly = !evRootOnly; renderEvents(); }
  function setEvSort(s) { evSort = s; renderEvents(); }

  function saveBaseline() {
    if (!hist.length) { alert('Capture or load a 21 02 session first.'); return; }
    baselineStats = computeRangeStats(getActiveBarsFrames());
    document.getElementById('cylSnapCard').style.display = 'block';
    renderBaselineCompare(baselineStats);
  }
  function clearBaseline() {
    baselineStats = null;
    document.getElementById('cylSnapCard').style.display = 'none';
  }
  function renderBaselineCompare(cur) {
    if (!baselineStats || !cur) return;
    let h = '<table><tr><th>Cyl</th><th>Baseline</th><th>Current</th><th>Delta</th></tr>';
    for (let k = 0; k < 4; k++) {
      const i = FIRE_ORDER[k];
      const bp = baselineStats.balMed[i] || 0;
      const cp = cur.balMed[i] || 0;
      const dp = Math.round((cp - bp) * 100) / 100;
      h += `<tr><td><b style="color:${CYL_COLORS[i]}">C${i + 1}</b></td><td>${fmtSign(bp, 2)}%</td><td>${fmtSign(cp, 2)}%</td>` +
        `<td class="${dp > 0.2 ? 'c-red' : (dp < -0.2 ? 'c-grn' : '')}"><b>${fmtSign(dp, 2)}%</b></td></tr>`;
    }
    h += '</table>';
    document.getElementById('cylSnapBody').innerHTML = h;
  }

  // ==================== VISIBLE WINDOW HELPERS ====================
  function getVisibleFrames() {
    if (!hist.length) return { view: [], tStart: 0, tEnd: 1, tMinAll: 0, tMaxAll: 1, totalSpan: 1000, spanMs: 30000 };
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
    return { view, tStart, tEnd: Math.max(tStart + 500, tEnd), tMinAll, tMaxAll, totalSpan, spanMs };
  }

  function getActiveBarsFrames() {
    if (statsScope === 'ALL' || !hist.length) return hist;
    const { view } = getVisibleFrames();
    return view.length >= 2 ? view : hist;
  }

  // ==================== MAIN SCOPE CANVAS (3 MODES) ====================
  function drawScope() {
    const c = document.getElementById('cylScope');
    if (!c) return;

    const isLand = window.innerWidth > window.innerHeight + 60;
    const cssH = isLand
      ? Math.min(340, Math.max(200, window.innerHeight - 190))
      : (objMode === 'MISFIRES' ? (showRpm ? 225 : 195) : 235);
    c.style.height = cssH + 'px';

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cw = Math.max(280, Math.round((c.clientWidth || 340) * dpr));
    const ch = Math.max(170, Math.round(cssH * dpr));
    if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
    const ctx = c.getContext('2d');
    const W = c.width, H = c.height;

    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0c111a';
    ctx.fillRect(0, 0, W, H);

    const wide = (c.clientWidth || 340) >= 560;
    const padL = Math.round((objMode === 'RAW' && rawUnit === 'MS' ? 50 : 44) * dpr);
    const padR = (objMode !== 'MISFIRES' && showRpm) || (objMode === 'MISFIRES' && wide)
      ? Math.round(44 * dpr) : Math.round(12 * dpr);
    const padT = Math.round(16 * dpr);
    const padB = Math.round(21 * dpr);
    const pW = W - padL - padR;
    const pH = H - padT - padB;

    if (hist.length < 2) {
      ctx.strokeStyle = '#161f2e'; ctx.lineWidth = 1;
      for (let g = 1; g < 4; g++) {
        const yy = padT + (g / 4) * pH;
        ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(W - padR, yy); ctx.stroke();
      }
      ctx.fillStyle = '#64748b'; ctx.font = Math.round(12 * dpr) + 'px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(source === 'SAVED' ? 'Select a saved 21 02 log above' : 'Press Start to stream 21 02 data', W / 2, H / 2 - Math.round(7 * dpr));
      ctx.fillStyle = '#475569'; ctx.font = Math.round(10 * dpr) + 'px sans-serif';
      ctx.fillText('Drag to pan · Pinch to zoom · Tap or hold to scrub', W / 2, H / 2 + Math.round(11 * dpr));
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
    const step = Math.max(1, Math.floor(view.length / Math.max(160, pW)));
    const drawDots = view.length <= 90;

    let rMin = Infinity, rMax = -Infinity;
    for (let i = 0; i < view.length; i++) {
      if (view[i].rpm < rMin) rMin = view[i].rpm;
      if (view[i].rpm > rMax) rMax = view[i].rpm;
    }
    const rPad = Math.max(100, (rMax - rMin) * 0.15);
    const rb = niceBounds(Math.max(0, rMin - rPad), rMax + rPad, 3, true);

    function drawTransientBands(topY, botY) {
      ctx.fillStyle = 'rgba(229,169,60,0.08)';
      let inT = false, sx = 0;
      for (let i = 0; i < view.length; i++) {
        if (view[i].trans && !inT) { inT = true; sx = xOf(view[i].ts); }
        else if (!view[i].trans && inT) {
          inT = false;
          ctx.fillRect(sx, topY, Math.max(2, xOf(view[i].ts) - sx), botY - topY);
        }
      }
      if (inT) ctx.fillRect(sx, topY, Math.max(2, xOf(view[view.length - 1].ts) - sx), botY - topY);
    }

    if (objMode === 'MISFIRES') {
      // ==================== MODE 2: 4-LANE POSITIVE SPIKE TIMELINE ====================
      // Exclude RPM-ramp transient frames from Y-scaling & red bars so revving never fakes misfires!
      let spMax = 2.5;
      for (let i = 0; i < view.length; i++) {
        if (view[i].trans) continue;
        for (let k = 0; k < 4; k++) {
          if (view[i].spike[k] > spMax) spMax = view[i].spike[k];
        }
      }
      const yb = niceBounds(0, spMax + 0.35, 3, true);
      const gap = Math.round(4 * dpr);
      const rpmH = showRpm ? Math.round(pH * 0.19) : 0;
      const laneH = Math.max(24 * dpr, (pH - (showRpm ? (rpmH + gap) : 0) - gap * 3) / 4);

      // Vertical time gridlines
      ctx.strokeStyle = 'rgba(51,65,85,0.4)'; ctx.lineWidth = Math.max(1, dpr * 0.6);
      ctx.setLineDash([3 * dpr, 4 * dpr]);
      for (let t = 1; t < 4; t++) {
        const gx = padL + (t / 4) * pW;
        ctx.beginPath(); ctx.moveTo(gx, padT); ctx.lineTo(gx, padT + pH); ctx.stroke();
      }
      ctx.setLineDash([]);

      let curY = padT;
      if (showRpm) {
        const yTop = curY, yBot = curY + rpmH;
        const yr = r => yTop + (1 - (r - rb.min) / Math.max(1, rb.max - rb.min)) * (yBot - yTop);
        ctx.fillStyle = '#0e1420'; ctx.fillRect(padL, yTop, pW, yBot - yTop);
        ctx.save(); ctx.beginPath(); ctx.rect(padL, yTop, pW, yBot - yTop); ctx.clip();
        drawTransientBands(yTop, yBot);
        ctx.strokeStyle = RPM_COLOR; ctx.lineWidth = Math.max(1.2, 1.3 * dpr * 0.75);
        ctx.beginPath();
        for (let i = 0; i < view.length; i += step) {
          const x = xOf(view[i].ts), y = yr(view[i].rpm);
          i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
        ctx.strokeStyle = '#1e293b'; ctx.lineWidth = 1; ctx.strokeRect(padL, yTop, pW, yBot - yTop);
        ctx.font = Math.round(9 * dpr) + 'px sans-serif';
        ctx.fillStyle = RPM_COLOR; ctx.textAlign = 'right';
        ctx.fillText(Math.round(rb.max) + '', padL - 5 * dpr, yTop + 9 * dpr);
        ctx.fillText(Math.round(rb.min) + '', padL - 5 * dpr, yBot - 2 * dpr);
        ctx.textAlign = 'left'; ctx.fillStyle = 'rgba(167,139,250,0.85)';
        ctx.fillText('RPM', padL + 5 * dpr, yTop + 10 * dpr);
        curY = yBot + gap;
      }

      for (let li = 0; li < 4; li++) {
        const cylIdx = FIRE_ORDER[li];
        const col = CYL_COLORS[cylIdx];
        const yTop = curY, yBot = curY + laneH;
        const yOf = v => yTop + (1 - Math.max(0, v - yb.min) / Math.max(0.5, yb.max - yb.min)) * (yBot - yTop);

        ctx.fillStyle = (li % 2 === 0) ? '#0e141f' : '#121b29';
        ctx.fillRect(padL, yTop, pW, yBot - yTop);

        ctx.save(); ctx.beginPath(); ctx.rect(padL, yTop, pW, yBot - yTop); ctx.clip();
        drawTransientBands(yTop, yBot);

        // +1.5% miss line
        const y15 = yOf(1.5);
        if (y15 >= yTop && y15 <= yBot) {
          ctx.strokeStyle = 'rgba(224,93,93,0.42)'; ctx.setLineDash([4 * dpr, 3 * dpr]);
          ctx.beginPath(); ctx.moveTo(padL, y15); ctx.lineTo(padL + pW, y15); ctx.stroke();
          ctx.setLineDash([]);
        }

        // Clean positive spike bars / needles:
        // - Skip RPM-ramp transients (no fake rev misfires!)
        // - On hi-speed ESP-01S, draw ONLY on the exact frame cylIdx fired (1 crisp needle per real miss!)
        const barW = Math.max(1.5 * dpr, Math.min(4 * dpr, (pW / Math.max(1, view.length / 4)) * 0.65));
        for (let i = 0; i < view.length; i++) {
          const f = view[i];
          if (f.trans) continue;
          if (f.isHiSpeed && ((f.changedMask & (1 << cylIdx)) === 0)) continue;
          const v = f.spike[cylIdx];
          if (v <= 0.25) continue;
          const x = xOf(f.ts), y = yOf(v);
          ctx.fillStyle = (v >= 1.5) ? '#e05d5d' : (v >= 0.8 ? '#e5a93c' : col);
          ctx.globalAlpha = (v >= 1.5) ? 0.92 : (v >= 0.8 ? 0.65 : 0.35);
          ctx.fillRect(x - barW / 2, y, barW, yBot - y);
        }
        ctx.globalAlpha = 1.0;
        ctx.restore();

        ctx.strokeStyle = '#1e2a3b'; ctx.lineWidth = 1; ctx.strokeRect(padL, yTop, pW, yBot - yTop);

        // Y-axis ticks outside plot box
        ctx.font = Math.round(9 * dpr) + 'px sans-serif'; ctx.fillStyle = '#7c8ba1'; ctx.textAlign = 'right';
        ctx.fillText('+' + yb.max.toFixed(0) + '%', padL - 5 * dpr, yTop + 9 * dpr);
        ctx.fillText('0%', padL - 5 * dpr, yBot - 2 * dpr);
        if (wide) {
          ctx.textAlign = 'left';
          ctx.fillText('+' + yb.max.toFixed(0) + '%', W - padR + 5 * dpr, yTop + 9 * dpr);
          ctx.fillText('0%', W - padR + 5 * dpr, yBot - 2 * dpr);
        }

        // Lane badge with deduplicated root miss count in visible window
        let mCnt = 0;
        for (let i = 0; i < view.length; i++) {
          const vf = view[i];
          if (vf.trans) continue;
          if (vf.isHiSpeed && ((vf.changedMask & (1 << cylIdx)) === 0)) continue;
          if (vf.spike[cylIdx] >= 1.5) mCnt++;
        }
        const tag = mCnt > 0 ? `${CYL_NAMES[cylIdx]} · ${mCnt} miss` : CYL_NAMES[cylIdx];
        ctx.font = '600 ' + Math.round(9.5 * dpr) + 'px sans-serif';
        const tw = ctx.measureText(tag).width + 10 * dpr;
        ctx.fillStyle = 'rgba(11,16,26,0.8)';
        ctx.fillRect(padL + 3 * dpr, yTop + 2 * dpr, tw, 13 * dpr);
        ctx.fillStyle = mCnt > 0 ? '#f87171' : col;
        ctx.textAlign = 'left';
        ctx.fillText(tag, padL + 8 * dpr, yTop + 11.5 * dpr);

        curY = yBot + gap;
      }
    } else {
      // ==================== MODE 1 (IMBALANCE RIBBONS) & MODE 3 (RAW) ====================
      const isRawMs = (objMode === 'RAW' && rawUnit === 'MS');
      const getVal = (f, k) => {
        if (objMode === 'IMBALANCE') return f.emaBal[k];
        return isRawMs ? (f.us[k] / 1000.0) : f.pct[k];
      };

      let yMin = Infinity, yMax = -Infinity;
      for (let i = 0; i < view.length; i++) {
        for (let k = 0; k < 4; k++) {
          const v = getVal(view[i], k);
          if (v < yMin) yMin = v;
          if (v > yMax) yMax = v;
        }
      }
      if (!isFinite(yMin)) { yMin = -1; yMax = 1; }
      const yb = isRawMs
        ? niceBounds(yMin - 0.3, yMax + 0.3, 5, false)
        : niceBounds(Math.min(-1.0, yMin - 0.25), Math.max(1.2, yMax + 0.3), 5, false);

      const yOf = v => padT + (1 - (v - yb.min) / Math.max(1e-6, yb.max - yb.min)) * pH;
      const yrOf = r => padT + (1 - (r - rb.min) / Math.max(1, rb.max - rb.min)) * pH;

      // Zebra horizontal stripes
      for (let ti = 0; ti < yb.ticks.length - 1; ti++) {
        const ya = yOf(yb.ticks[ti + 1]), ybPx = yOf(yb.ticks[ti]);
        ctx.fillStyle = (ti % 2 === 0) ? '#0e141f' : '#141e2e';
        ctx.fillRect(padL, ya, pW, Math.max(1, ybPx - ya));
      }

      ctx.save(); ctx.beginPath(); ctx.rect(padL, padT, pW, pH); ctx.clip();
      if (objMode === 'IMBALANCE') drawTransientBands(padT, padT + pH);

      // Gridlines
      ctx.lineWidth = Math.max(1, dpr * 0.6);
      yb.ticks.forEach(tv => {
        const yy = yOf(tv);
        ctx.strokeStyle = (!isRawMs && tv === 0) ? '#475569' : 'rgba(51,65,85,0.45)';
        ctx.lineWidth = (!isRawMs && tv === 0) ? 1.4 : Math.max(1, dpr * 0.6);
        ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + pW, yy); ctx.stroke();
      });
      ctx.strokeStyle = 'rgba(51,65,85,0.38)'; ctx.lineWidth = Math.max(1, dpr * 0.6);
      ctx.setLineDash([3 * dpr, 4 * dpr]);
      for (let t = 1; t < 4; t++) {
        const gx = padL + (t / 4) * pW;
        ctx.beginPath(); ctx.moveTo(gx, padT); ctx.lineTo(gx, padT + pH); ctx.stroke();
      }
      ctx.setLineDash([]);

      // RPM trace
      if (showRpm) {
        ctx.save();
        ctx.strokeStyle = RPM_COLOR; ctx.globalAlpha = 0.65;
        ctx.lineWidth = Math.max(1.2, 1.3 * dpr * 0.75);
        ctx.setLineDash([5 * dpr, 4 * dpr]);
        ctx.beginPath();
        for (let i = 0; i < view.length; i += step) {
          const x = xOf(view[i].ts), y = yrOf(view[i].rpm);
          i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      }

      // Draw cylinder traces (on RAW + hi-speed ESP-01S, plot ONLY frames where cylinder k actually fired!)
      const drawOrder = (soloCyl >= 0) ? [...FIRE_ORDER.filter(i => i !== soloCyl), soloCyl] : FIRE_ORDER;
      for (let oi = 0; oi < drawOrder.length; oi++) {
        const k = drawOrder[oi];
        const isDim = (soloCyl >= 0 && soloCyl !== k);
        ctx.save();
        ctx.strokeStyle = CYL_COLORS[k];
        ctx.globalAlpha = isDim ? 0.16 : 1.0;
        ctx.lineWidth = (objMode === 'IMBALANCE' ? 2.2 : (soloCyl === k ? 2.3 : 1.7)) * dpr * 0.78;
        ctx.beginPath();
        if (objMode === 'RAW') {
          const fired = [];
          for (let i = 0; i < view.length; i++) {
            const f = view[i];
            if (!f.isHiSpeed || ((f.changedMask & (1 << k)) !== 0)) fired.push(f);
          }
          const fStep = Math.max(1, Math.floor(fired.length / 900));
          for (let j = 0; j < fired.length; j += fStep) {
            const x = xOf(fired[j].ts), y = yOf(getVal(fired[j], k));
            j === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
          }
          ctx.stroke();
          if (fired.length <= 160 && !isDim) {
            ctx.fillStyle = CYL_COLORS[k];
            const r = Math.max(1.5, 1.8 * dpr * 0.7);
            for (let j = 0; j < fired.length; j++) {
              const x = xOf(fired[j].ts), y = yOf(getVal(fired[j], k));
              ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
            }
          }
        } else {
          for (let i = 0; i < view.length; i += step) {
            const x = xOf(view[i].ts), y = yOf(getVal(view[i], k));
            i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
          }
          ctx.stroke();
        }
        ctx.restore();
      }
      ctx.restore();

      ctx.strokeStyle = '#1e2a3b'; ctx.lineWidth = 1; ctx.strokeRect(padL, padT, pW, pH);

      // Left Y ticks + Right RPM ticks (strictly outside plot box)
      ctx.font = Math.round(9.5 * dpr) + 'px sans-serif';
      yb.ticks.forEach(tv => {
        const yy = Math.max(padT + 8 * dpr, Math.min(padT + pH - 2 * dpr, yOf(tv) + 3 * dpr));
        ctx.fillStyle = '#8b9ab0'; ctx.textAlign = 'right';
        const lbl = isRawMs ? tv.toFixed(Math.abs(yb.step) < 0.5 ? 2 : 1)
                            : ((tv > 0 ? '+' : '') + tv.toFixed(Math.abs(yb.step) < 1 ? 1 : 0) + '%');
        ctx.fillText(lbl, padL - 5 * dpr, yy);
      });
      if (showRpm) {
        rb.ticks.forEach(rv => {
          const yy = Math.max(padT + 8 * dpr, Math.min(padT + pH - 2 * dpr, yrOf(rv) + 3 * dpr));
          ctx.fillStyle = RPM_COLOR; ctx.textAlign = 'left';
          ctx.fillText(Math.round(rv) + '', W - padR + 5 * dpr, yy);
        });
      }
    }

    // X-axis timestamps
    ctx.fillStyle = '#7c8ba1'; ctx.font = Math.round(9.5 * dpr) + 'px sans-serif';
    for (let t = 0; t <= 4; t++) {
      const ts = tStart + (t / 4) * (tEnd - tStart);
      const x = padL + (t / 4) * pW;
      ctx.textAlign = (t === 0 ? 'left' : (t === 4 ? 'right' : 'center'));
      ctx.fillText(fTime(ts), x, H - Math.round(5 * dpr));
    }

    // Crosshair line + floating pill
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
          ctx.fillStyle = '#1d3252'; ctx.fillRect(px, 1 * dpr, pw, 14 * dpr);
          ctx.strokeStyle = '#60a5fa'; ctx.lineWidth = 1; ctx.strokeRect(px, 1 * dpr, pw, 14 * dpr);
          ctx.fillStyle = '#e2e8f0'; ctx.textAlign = 'center';
          ctx.fillText(pill, px + pw / 2, 11 * dpr);
          ctx.restore();
        }
      }
    }

    const last = view[view.length - 1];
    document.getElementById('cylScopeMeta').textContent =
      `${last.rpm} RPM · ${(last.meanUs / 1000).toFixed(2)} ms`;
  }

  // ==================== HERO SINGLE COLORED FIRING-ORDER LINE (5 CYCLES!) ====================
  function renderFiringSection() {
    const wrap = document.getElementById('cylFiringWrap');
    if (!wrap) return;
    if (objMode !== 'MISFIRES') { wrap.style.display = 'none'; return; }
    wrap.style.display = 'block';

    const hdr = document.getElementById('cylFireHdr');
    const strip = document.getElementById('cylCycleStrip');
    const c = document.getElementById('cylFiringLine');
    if (!hist.length) {
      if (hdr) hdr.textContent = 'Single Colored Firing Line (1 → 3 → 4 → 2)';
      if (strip) strip.innerHTML = '';
      if (c) { const ctx = c.getContext('2d'); ctx.clearRect(0, 0, c.width, c.height); }
      return;
    }

    // Center on crosshair if active, otherwise latest live frame
    let centerIdx = (cursorSeq != null) ? hist.findIndex(f => f.seq === cursorSeq) : (hist.length - 1);
    if (centerIdx < 0) centerIdx = hist.length - 1;
    const cf = hist[centerIdx];

    if (hdr) {
      const tr = cf.trans ? ' · <span class="c-amb">RPM Ramp</span>' : '';
      hdr.innerHTML = `<b>${fTimeMs(cf.ts)}</b> · ${cf.rpm} RPM${tr}`;
    }

    // Detect if local stream is high-speed single-stroke (ESP-01S) vs multi-cycle (BT ELM ~4 Hz)
    let hiCnt = 0;
    for (let j = Math.max(0, centerIdx - 3); j <= Math.min(hist.length - 1, centerIdx + 3); j++) {
      if (hist[j].isHiSpeed) hiCnt++;
    }
    const pts = [];
    if (hiCnt >= 2) {
      // HIGH-SPEED MODE (ESP-01S): Extract 20 TRUE consecutive physical strokes (ZERO ring-buffer duplicates!)
      const rawStrokes = [];
      const fLo = Math.max(0, centerIdx - 14);
      const fHi = Math.min(hist.length - 1, centerIdx + 14);
      let selAnchor = -1;
      for (let fi = fLo; fi <= fHi; fi++) {
        const f = hist[fi];
        // Emit only cylinder(s) that actually fired on this frame (in firing order)
        const emitMask = (f.changedMask && f.changedCount > 0 && f.changedCount <= 2) ? f.changedMask : 0x0F;
        FIRE_ORDER.forEach(cylIdx => {
          if ((emitMask & (1 << cylIdx)) !== 0) {
            if (fi === centerIdx && selAnchor < 0) selAnchor = rawStrokes.length;
            rawStrokes.push({ cyl: cylIdx, us: f.us[cylIdx], trans: f.trans, spk: f.spike[cylIdx] });
          }
        });
      }
      if (selAnchor < 0) selAnchor = rawStrokes.length - 1;
      // Slice 20 strokes centered on selAnchor (so selected 4-stroke cycle sits cleanly in the middle!)
      let s0 = Math.max(0, Math.min(Math.max(0, rawStrokes.length - 20), selAnchor - 9));
      let s1 = Math.min(rawStrokes.length, s0 + 20);
      for (let k = s0; k < s1; k++) {
        const st = rawStrokes[k];
        // Local 8-stroke median baseline cancels slow RPM drift cleanly!
        const bLo = Math.max(0, k - 4), bHi = Math.min(rawStrokes.length, k + 4);
        const winUs = [];
        for (let b = bLo; b < bHi; b++) winUs.push(rawStrokes[b].us);
        const locMed = median(winUs) || st.us;
        const devPct = ((st.us - locMed) / locMed) * 100.0;
        const prevSt = k > 0 ? rawStrokes[k - 1] : null;
        const jumpPct = prevSt ? ((st.us - prevSt.us) / prevSt.us) * 100.0 : devPct;
        const isSel = (k >= selAnchor - 2 && k <= selAnchor + 1);
        pts.push({
          cyl: st.cyl,
          raw: devPct,
          spk: jumpPct,
          isRoot: (!st.trans && jumpPct >= 1.8 && devPct >= 1.2),
          sel: isSel
        });
      }
    } else {
      // LOW-SPEED MODE (BT ELM327 ~4 Hz): 5 consecutive frames = 5 cycles (20 strokes)
      const startIdx = Math.max(0, Math.min(hist.length - 1, centerIdx - 2));
      const endIdx = Math.min(hist.length - 1, startIdx + 4);
      for (let fi = startIdx; fi <= endIdx; fi++) {
        const f = hist[fi];
        const isSel = (fi === centerIdx);
        FIRE_ORDER.forEach(cylIdx => {
          pts.push({
            cyl: cylIdx,
            raw: f.pct[cylIdx],
            spk: f.spike[cylIdx],
            isRoot: (!f.trans && f.spike[cylIdx] >= 1.5),
            sel: isSel
          });
        });
      }
    }

    // Draw the continuous multi-colored firing-order line!
    if (c && pts.length >= 4) {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const cw = Math.max(260, Math.round((c.clientWidth || 320) * dpr));
      const ch = Math.round(118 * dpr);
      if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
      const ctx = c.getContext('2d');
      const W = c.width, H = c.height;
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = '#0b1019';
      ctx.fillRect(0, 0, W, H);

      const padL = Math.round(36 * dpr), padR = Math.round(10 * dpr), padT = Math.round(16 * dpr), padB = Math.round(17 * dpr);
      const pW = W - padL - padR, pH = H - padT - padB;
      let mn = -1.5, mx = 2.2;
      pts.forEach(p => { if (p.raw < mn) mn = p.raw; if (p.raw > mx) mx = p.raw; });
      const yb = niceBounds(mn - 0.3, mx + 0.45, 3, false);

      const xOf = k => padL + (k / Math.max(1, pts.length - 1)) * pW;
      const yOf = v => padT + (1 - (v - yb.min) / Math.max(1e-6, yb.max - yb.min)) * pH;

      // Subtle zebra stripes
      for (let ti = 0; ti < yb.ticks.length - 1; ti++) {
        ctx.fillStyle = (ti % 2 === 0) ? '#0d131d' : '#121b2a';
        const ya = yOf(yb.ticks[ti + 1]), ybPx = yOf(yb.ticks[ti]);
        ctx.fillRect(padL, ya, pW, Math.max(1, ybPx - ya));
      }

      // Highlight selected center cycle band
      const selStart = pts.findIndex(p => p.sel);
      if (selStart >= 0) {
        const x0 = xOf(Math.max(0, selStart - 0.35));
        const x1 = xOf(Math.min(pts.length - 1, selStart + 3.35));
        ctx.fillStyle = 'rgba(96,165,250,0.10)';
        ctx.fillRect(x0, padT, x1 - x0, pH);
        ctx.strokeStyle = 'rgba(96,165,250,0.28)'; ctx.lineWidth = 1;
        ctx.strokeRect(x0, padT, x1 - x0, pH);
      }

      // Zero & +1.5% threshold
      const y0 = yOf(0);
      ctx.strokeStyle = '#3b4a61'; ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(padL, y0); ctx.lineTo(W - padR, y0); ctx.stroke();
      const y15 = yOf(1.5);
      if (y15 >= padT && y15 <= padT + pH) {
        ctx.strokeStyle = 'rgba(224,93,93,0.45)'; ctx.setLineDash([4 * dpr, 3 * dpr]);
        ctx.beginPath(); ctx.moveTo(padL, y15); ctx.lineTo(W - padR, y15); ctx.stroke();
        ctx.setLineDash([]);
      }

      // Y ticks
      ctx.font = Math.round(9 * dpr) + 'px sans-serif'; ctx.fillStyle = '#7c8ba1'; ctx.textAlign = 'right';
      ctx.fillText(fmtSign(yb.max, 0) + '%', padL - 5 * dpr, padT + 7 * dpr);
      ctx.fillText('0%', padL - 5 * dpr, y0 + 3 * dpr);
      ctx.fillText(fmtSign(yb.min, 0) + '%', padL - 5 * dpr, padT + pH);

      // ONE continuous colored firing-order line (each stroke colored by its cylinder!)
      for (let k = 1; k < pts.length; k++) {
        const a = pts[k - 1], b = pts[k];
        ctx.strokeStyle = CYL_COLORS[b.cyl];
        ctx.globalAlpha = (a.sel || b.sel) ? 1.0 : 0.58;
        ctx.lineWidth = ((a.sel || b.sel) ? 2.4 : 1.7) * dpr * 0.82;
        ctx.beginPath();
        ctx.moveTo(xOf(k - 1), yOf(a.raw));
        ctx.lineTo(xOf(k), yOf(b.raw));
        ctx.stroke();
      }
      ctx.globalAlpha = 1.0;

      // Cylinder dots, ROOT halos, and bottom 1-3-4-2 labels
      ctx.font = '600 ' + Math.round(8.5 * dpr) + 'px sans-serif';
      ctx.textAlign = 'center';
      for (let k = 0; k < pts.length; k++) {
        const p = pts[k], x = xOf(k), y = yOf(p.raw);
        if (p.isRoot) {
          ctx.strokeStyle = '#f87171'; ctx.lineWidth = 1.5 * dpr;
          ctx.beginPath(); ctx.arc(x, y, 5.2 * dpr, 0, Math.PI * 2); ctx.stroke();
          if (p.sel) {
            ctx.fillStyle = '#f87171';
            ctx.fillText('ROOT', x, Math.max(padT + 8 * dpr, y - 7 * dpr));
          }
        }
        ctx.fillStyle = CYL_COLORS[p.cyl];
        ctx.globalAlpha = p.sel ? 1.0 : 0.65;
        ctx.beginPath(); ctx.arc(x, y, (p.sel ? 3.2 : 2.2) * dpr, 0, Math.PI * 2); ctx.fill();
        ctx.fillText(String(p.cyl + 1), x, H - 3 * dpr);
      }
      ctx.globalAlpha = 1.0;
    }

    // Compact 4-box firing chain for the selected cycle
    if (strip) {
      let worstRoot = -1, worstSpk = 1.19;
      for (let i = 0; i < 4; i++) {
        if (!cf.trans && cf.spike[i] > worstSpk) { worstSpk = cf.spike[i]; worstRoot = i; }
      }
      strip.innerHTML = FIRE_ORDER.map((i, pos) => {
        const isRoot = (i === worstRoot) || (!cf.trans && cf.spike[i] >= 1.5);
        const isCarry = (!isRoot && cf.carryShadow[i]);
        const bdr = isRoot ? '#e05d5d' : (isCarry ? '#b4832c' : 'var(--bdr)');
        const bg  = isRoot ? 'rgba(224,93,93,0.14)' : (isCarry ? 'rgba(229,169,60,0.08)' : 'var(--well)');
        const badge = isRoot
          ? '<span style="font-size:9px;font-weight:700;color:#f87171;">ROOT</span>'
          : (isCarry ? `<span style="font-size:9px;color:#e5a93c;">←C${PREV_CYL[i] + 1}</span>` : '');
        const arrow = pos < 3 ? '<div style="color:#475569;font-size:11px;align-self:center;">→</div>' : '';
        return `<div style="flex:1;min-width:0;background:${bg};border:1px solid ${bdr};border-radius:7px;padding:4px 5px;">` +
          `<div class="row-between"><b style="color:${CYL_COLORS[i]};font-size:11px;">C${i + 1}</b>${badge}</div>` +
          `<div style="font-size:11.5px;font-weight:700;font-variant-numeric:tabular-nums;color:${isRoot ? '#f87171' : 'var(--txt)'}">${fmtSign(cf.bal[i], 1)}%</div>` +
          `<div style="font-size:9.5px;color:var(--mut);font-variant-numeric:tabular-nums;">${(cf.us[i] / 1000).toFixed(2)}ms</div>` +
          `</div>${arrow}`;
      }).join('');
    }
  }

  // Raw / Imbalance tap readout box (exact us & raw values when tapping in Imbalance or Raw)
  function renderRawInspector(cf) {
    const box = document.getElementById('cylRawInspector');
    if (!box) return;
    if (!cf || objMode === 'MISFIRES') { box.style.display = 'none'; return; }
    box.style.display = 'block';
    const parts = FIRE_ORDER.map(i =>
      `<span style="color:${CYL_COLORS[i]}"><b>C${i + 1}:</b> ${(cf.us[i] / 1000).toFixed(2)}ms (${cf.us[i]}µs · raw ${fmtSign(cf.pct[i], 1)}% · bal ${fmtSign(cf.bal[i], 1)}%)</span>`
    );
    box.innerHTML = `<div class="row-between"><b>${fTimeMs(cf.ts)} · ${cf.rpm} RPM · Mean ${(cf.meanUs / 1000).toFixed(2)} ms</b>` +
      `<span style="cursor:pointer;color:var(--mut);" onclick="CylScope.closeInspector()">Close</span></div>` +
      `<div style="margin-top:3px;display:grid;grid-template-columns:1fr;gap:2px;font-size:10.5px;font-variant-numeric:tabular-nums;">${parts.join('')}</div>`;
  }

  // ==================== UNIFIED CYLINDER HEALTH CARD ====================
  function renderHealthCard() {
    const verdEl = document.getElementById('cylVerdictInline');
    const barsEl = document.getElementById('cylBars');
    const hdrEl  = document.getElementById('cylFrames');
    const evBadge = document.getElementById('cylEvDrawerCnt');
    if (!barsEl || !hdrEl) return;

    const rootEvTotal = allEvents.filter(e => e.isRoot).length;
    if (evBadge) evBadge.textContent = String(rootEvTotal);

    if (!hist.length) {
      if (verdEl) verdEl.style.display = 'none';
      hdrEl.textContent = 'Window: 0f · -- RPM';
      barsEl.innerHTML = '<div class="sub">No 21 02 frames yet.</div>';
      return;
    }

    const fullSt = computeRangeStats(hist);
    const viewSt = computeRangeStats(getActiveBarsFrames());

    // 1. Compact 1-Line Verdict (computed over full session)
    if (verdEl && hist.length >= 6) {
      verdEl.style.display = 'block';
      const ranked = [0, 1, 2, 3].map(i => ({
        i, bal: fullSt.balMed[i], miss: fullSt.missCnt[i], dip: fullSt.dipCnt[i],
        rawSpk: fullSt.rawSpk[i], carry: fullSt.carryCnt[i],
        score: fullSt.missCnt[i] * 2.5 + fullSt.dipCnt[i] * 0.4 + Math.max(0, fullSt.balMed[i]) * 60
      })).sort((a, b) => b.score - a.score);
      const top = ranked[0];
      const shadows = ranked.slice(1).filter(s => s.rawSpk >= 6 && (s.carry / s.rawSpk) >= 0.5 && s.miss < top.miss * 0.45);
      const missRate = fullSt.n ? (top.miss / fullSt.n) * 100 : 0;

      let bdr = '#34c77b', tag = 'BALANCED', tagCls = 'grn';
      let line = `All 4 cylinders balanced (${fullSt.n} steady frames)`;
      if (missRate >= 5 || top.miss >= 20 || top.bal >= 0.6) {
        bdr = '#e05d5d'; tag = 'FAULT'; tagCls = 'red';
        line = `<b style="color:${CYL_COLORS[top.i]}">CYL ${top.i + 1}</b> · ` +
          `<b>${fmtSign(top.bal, 2)}%</b> ${fullSt.usedQuiet ? 'quiet balance' : 'balance'} · ` +
          `<b class="c-red">${top.miss}</b> root misses`;
      } else if (top.bal >= 0.30 || top.miss >= 5) {
        bdr = '#e5a93c'; tag = 'SOFT'; tagCls = 'amb';
        line = `<b style="color:${CYL_COLORS[top.i]}">CYL ${top.i + 1}</b> slightly soft · ` +
          `<b>${fmtSign(top.bal, 2)}%</b> balance · ${top.miss} misses`;
      }
      const shTxt = shadows.length
        ? `<div class="sub" style="margin-top:2px;">` + shadows.map(s =>
            `<b style="color:${CYL_COLORS[s.i]}">C${s.i + 1}</b> cleared (${Math.round((s.carry / s.rawSpk) * 100)}% carry-over from C${PREV_CYL[s.i] + 1})`
          ).join(' · ') + `</div>`
        : '';
      verdEl.style.borderLeft = `3px solid ${bdr}`;
      verdEl.innerHTML = `<div class="row-between" style="gap:6px;"><span style="font-size:12px;">${line}</span><span class="pill ${tagCls}">${tag}</span></div>${shTxt}`;
    }

    // 2. Firing-Order Balance Bars (True Zero-Sum Quiet Baseline + Transient Counts)
    const scopeLbl = (statsScope === 'WIN' && winSec !== 0) ? 'Window' : 'Full';
    const baseLbl = viewSt.usedQuiet ? `Quiet ${viewSt.quietN}/${viewSt.n}f` : `${viewSt.n}f`;
    hdrEl.textContent = `${scopeLbl}: ${baseLbl} · ${viewSt.avgRpm || '--'} RPM`;

    let html = '';
    for (let pos = 0; pos < 4; pos++) {
      const i = FIRE_ORDER[pos];
      const bv = viewSt.balMed[i];
      const miss = viewSt.missCnt[i];
      const dip = viewSt.dipCnt[i];
      const carry = viewSt.carryCnt[i];

      // Zero-sum scale: ±1.5% fills half-bar cleanly so small steady imbalances (+0.4%) are clearly visible!
      const wPct = Math.min(50, Math.abs(bv) / 1.5 * 50);
      const left = bv >= 0 ? 50 : (50 - wPct);
      const col = (bv >= 0.45 || miss >= Math.max(10, viewSt.n * 0.1)) ? '#e05d5d'
                : (bv >= 0.25 ? '#e5a93c' : CYL_COLORS[i]);
      const chain = pos < 3 ? `<span style="color:#475569;font-size:10px;margin-left:4px;">→C${FIRE_ORDER[pos + 1] + 1}</span>` : '';
      const cTag = carry > 0 ? ` · <span style="color:#64748b;">Carry ${carry}</span>` : '';

      html += `<div class="cyl-row">
        <div class="row-between" style="font-size:11.5px;font-variant-numeric:tabular-nums;">
          <span><span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${CYL_COLORS[i]};margin-right:5px;"></span><b>CYL ${i + 1}</b>${chain}</span>
          <span><b style="color:${col}">${fmtSign(bv, 2)}%</b> <span class="sub">bal</span></span>
        </div>
        <div class="cyl-bar-bg">
          <div class="cyl-mid"></div>
          <div class="cyl-fill" style="left:${left}%;width:${Math.max(1.5, wPct)}%;background:${col};"></div>
        </div>
        <div class="row-between" style="font-size:10.5px;color:var(--mut);margin-top:2px;">
          <span>Dip: <b>${dip}</b> · Peak +${viewSt.spkMax[i].toFixed(1)}%</span>
          <span>Root Miss: <b class="${miss > 0 ? 'c-red' : ''}">${miss}</b>${cTag}</span>
        </div>
      </div>`;
    }
    barsEl.innerHTML = html;
    if (baselineStats) renderBaselineCompare(viewSt);
    if (rpmDrawerOpen) renderRpmMatrix();
    if (evDrawerOpen) renderEvents();
  }

  // ==================== COLLAPSIBLE RPM & WARMUP MATRIX ====================
  function renderRpmMatrix() {
    const body = document.getElementById('cylMatrixBody');
    if (!body || hist.length < 12) return;
    const steady = hist.filter(f => !f.trans);
    const use = steady.length >= 10 ? steady : hist;
    const mid = Math.floor(use.length / 2);

    const bands = [
      { lbl: '<1k',     lo: 0,    hi: 1000 },
      { lbl: '1–1.8k',  lo: 1000, hi: 1800 },
      { lbl: '1.8–2.8k',lo: 1800, hi: 2800 },
      { lbl: '2.8k+',   lo: 2800, hi: 9999 }
    ].filter(b => use.some(f => f.rpm >= b.lo && f.rpm < b.hi));

    let h = '<table><tr><th>Cyl</th>' + bands.map(b => `<th>${b.lbl}</th>`).join('') + '<th>Early→Late</th></tr>';
    for (let pos = 0; pos < 4; pos++) {
      const i = FIRE_ORDER[pos];
      h += `<tr><td><b style="color:${CYL_COLORS[i]}">C${i + 1}</b></td>`;
      bands.forEach(b => {
        const sub = use.filter(f => f.rpm >= b.lo && f.rpm < b.hi);
        if (sub.length < 4) { h += '<td class="sub">—</td>'; return; }
        const med = median(sub.map(f => f.bal[i]));
        const miss = sub.filter(f => f.spike[i] >= 1.5).length;
        const rate = miss / sub.length;
        const bg = (med >= 0.6 || rate >= 0.12) ? 'rgba(224,93,93,0.16)'
                 : (med >= 0.3 || rate >= 0.04) ? 'rgba(229,169,60,0.14)' : 'transparent';
        const fg = (med >= 0.6 || rate >= 0.12) ? '#f87171'
                 : (med >= 0.3 || rate >= 0.04) ? '#e5a93c' : '#94a3b8';
        h += `<td style="background:${bg};color:${fg};font-variant-numeric:tabular-nums;"><b>${fmtSign(med, 1)}%</b><br><span style="font-size:9.5px;opacity:0.85;">${miss}m/${sub.length}</span></td>`;
      });
      const eMed = median(use.slice(0, mid).map(f => f.bal[i]));
      const lMed = median(use.slice(mid).map(f => f.bal[i]));
      // Fixed: moving CLOSER to 0% is green (more balanced), moving FURTHER from 0% is red!
      const absDelta = Math.abs(lMed) - Math.abs(eMed);
      const dCol = absDelta <= -0.15 ? 'c-grn' : (absDelta >= 0.15 ? 'c-red' : 'sub');
      h += `<td class="${dCol}" style="font-variant-numeric:tabular-nums;">${fmtSign(eMed, 1)}→${fmtSign(lMed, 1)}%</td></tr>`;
    }
    h += '</table>';
    body.innerHTML = h;
  }

  // ==================== COLLAPSIBLE MISFIRE EVENTS ====================
  function renderEvents() {
    const el = document.getElementById('cylEventList');
    const bar = document.getElementById('cylEvFilterBar');
    if (!el) return;

    if (bar) {
      const chips = [[-1, 'All'], [0, 'C1'], [2, 'C3'], [3, 'C4'], [1, 'C2']].map(([val, lbl]) => {
        const on = (evCylFilter === val);
        const col = val >= 0 ? CYL_COLORS[val] : '#60a5fa';
        return `<button class="pill" style="cursor:pointer;border-color:${on ? col + '88' : 'var(--bdr)'};color:${on ? 'var(--txt)' : 'var(--mut)'};background:${on ? col + '22' : 'var(--well)'}" onclick="CylScope.setEvCyl(${val})">${lbl}</button>`;
      }).join('');
      bar.innerHTML = chips +
        `<button class="pill ${evRootOnly ? 'on' : ''}" style="cursor:pointer;margin-left:auto;" onclick="CylScope.toggleEvRootOnly()">${evRootOnly ? 'Root Only' : 'Incl. Carry'}</button>` +
        `<button class="pill" style="cursor:pointer;" onclick="CylScope.setEvSort('${evSort === 'WORST' ? 'TIME' : 'WORST'}')">${evSort === 'WORST' ? 'Worst' : 'Time'}</button>`;
    }

    let list = allEvents.filter(e => (!evRootOnly || e.isRoot) && (evCylFilter < 0 || e.cyl === evCylFilter));
    if (evSort === 'WORST') list = list.slice().sort((a, b) => (b.isRoot ? b.spk : b.raw) - (a.isRoot ? a.spk : a.raw));
    else list = list.slice().reverse();

    if (!list.length) {
      el.innerHTML = '<div class="sub">No matching spikes.</div>';
      return;
    }

    el.innerHTML = list.slice(0, 18).map(ev => {
      const col = CYL_COLORS[ev.cyl];
      const tag = ev.isRoot
        ? `<b style="color:${col}">C${ev.cyl + 1} ${ev.severity}</b> <b>${fmtSign(ev.spk, 2)}%</b>` +
          (ev.follower >= 0 ? ` <span class="sub">(→C${ev.follower + 1} carry)</span>` : '')
        : `<span style="color:#94a3b8;">C${ev.cyl + 1} CARRY</span> ${fmtSign(ev.raw, 2)}% raw <span class="sub">(from C${ev.fromCyl + 1})</span>`;
      return `<div class="ev-item" onclick="CylScope.jumpToEvent(${ev.seq},${ev.ts})">
        <div>${tag}</div>
        <div class="sub" style="font-variant-numeric:tabular-nums;">${ev.rpm} RPM · ${fTime(ev.ts)}</div>
      </div>`;
    }).join('');
  }

  function jumpToEvent(seq, ts) {
    if (!hist.length) return;
    if (objMode !== 'MISFIRES') setObjMode('MISFIRES');
    paused = true;
    winSec = 16;
    const tMin = hist[0].ts, tMax = hist[hist.length - 1].ts;
    viewEndTs = Math.max(tMin + 16000, Math.min(tMax, ts + 8000));
    cursorSeq = seq;
    updateWinButtons();
    updatePauseUi();
    drawScope();
    renderFiringSection();
    renderHealthCard();
    const sc = document.getElementById('cylScope');
    if (sc) sc.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function renderAll() {
    updatePauseUi();
    drawScope();
    renderFiringSection();
    if (objMode !== 'MISFIRES' && cursorSeq != null) {
      const cf = hist.find(f => f.seq === cursorSeq);
      if (cf) renderRawInspector(cf);
    }
    renderHealthCard();
  }

  // ==================== TOUCH & MOVABLE CROSSHAIR ====================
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
      drawScope();
      if (objMode === 'MISFIRES') renderFiringSection();
      else renderRawInspector(best);
    }
    function nearCrosshair(clientX) {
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
        if (nearCrosshair(tx)) { scrubMode = true; dragActive = false; pickAtClientX(tx); return; }
        scrubMode = false; dragActive = true; dragMoved = false;
        dragStartX = tx; dragSpanMs = getSpanMs();
        dragStartEndTs = paused ? viewEndTs : hist[hist.length - 1].ts;
        holdTimer = setTimeout(() => {
          if (dragActive && !dragMoved) { scrubMode = true; dragActive = false; pickAtClientX(dragStartX); }
        }, 260);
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
      if (e.touches.length === 1 && scrubMode) { e.preventDefault(); pickAtClientX(e.touches[0].clientX); return; }
      if (e.touches.length === 1 && dragActive) {
        const dx = e.touches[0].clientX - dragStartX;
        if (Math.abs(dx) > 7) { dragMoved = true; clearTimeout(holdTimer); }
        if (!dragMoved) return;
        e.preventDefault();
        const rect = c.getBoundingClientRect();
        const dt = -(dx / Math.max(1, rect.width)) * dragSpanMs;
        paused = true;
        viewEndTs = clampEndTs(dragStartEndTs + dt, dragSpanMs);
        updatePauseUi(); drawScope(); renderHealthCard();
      } else if (e.touches.length === 2 && pinchStartDist > 0) {
        e.preventDefault();
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.max(10, Math.hypot(dx, dy));
        winSec = Math.max(4, Math.min(1800, Math.round(pinchStartWin * (pinchStartDist / dist))));
        const newSpan = winSec * 1000;
        paused = true;
        viewEndTs = clampEndTs(pinchAnchorTs + (1 - pinchAnchorFrac) * newSpan, newSpan);
        updateWinButtons(); updatePauseUi(); drawScope(); renderHealthCard();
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
        if (objMode === 'MISFIRES') renderFiringSection();
      }
    });
  }

  function init() {
    buildLegend();
    initCanvasInteraction();
    updateWinButtons();
    updatePauseUi();
    setObjMode('MISFIRES');
  }

  function onTabActive() {
    if (source === 'LIVE') { syncLiveHistory(); renderAll(); }
    else { refreshBalanceLogs(!loadedFile); drawScope(); renderFiringSection(); }
  }

  window.CylScope = {
    init, onTabActive, onLivePoll,
    setSource, togglePicker, refreshBalanceLogs, loadSelectedBalLog, deleteSelectedBalLog,
    startLive, resetLive, saveCsv,
    setObjMode, setRawUnit, toggleTrace,
    setWindow, zoom, togglePause, jumpLive, onPanSlider, stepCycle,
    setStatsScope, toggleRpmDrawer, toggleEvDrawer, setEvCyl, toggleEvRootOnly, setEvSort, jumpToEvent,
    saveBaseline, clearBaseline,
    closeInspector: () => {
      cursorSeq = null;
      const b = document.getElementById('cylRawInspector');
      if (b) b.style.display = 'none';
      drawScope();
    }
  };
})();
