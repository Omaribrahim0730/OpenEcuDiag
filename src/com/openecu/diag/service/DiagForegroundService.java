package com.openecu.diag.service;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Binder;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.speech.tts.TextToSpeech;
import com.openecu.diag.model.CylinderBalance;
import com.openecu.diag.model.DtcEntry;
import com.openecu.diag.model.TelemetryFrame;
import com.openecu.diag.profiles.BoschMe797CheryA21Profile;
import com.openecu.diag.profiles.ProfileRegistry;
import com.openecu.diag.profiles.TrwAbsCheryA21Profile;
import com.openecu.diag.profiles.VehicleProfile;
import com.openecu.diag.storage.LogRepository;
import com.openecu.diag.transport.ElmTransport;
import com.openecu.diag.ui.MainActivity;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStreamWriter;
import java.io.PrintWriter;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Foreground Service managing ELM327 connection, continuous logging with WakeLock & stall alerts,
 * live HUD telemetry, calibrated 21 02 cylinder balance, DTC/ABS commands, and TTS voice coach.
 */
public class DiagForegroundService extends Service {
    public static final String CHANNEL_ID = "openecu_diag_channel";
    public static final String ALERT_CHANNEL_ID = "openecu_diag_alerts";
    private static final int NOTIF_ID = 1001;
    private static final int ALERT_NOTIF_ID = 1002;

    public enum Mode { IDLE, LIVE_HUD, LOGGING, CYL_BALANCE }

    public class LocalBinder extends Binder {
        public DiagForegroundService getService() { return DiagForegroundService.this; }
    }
    private final IBinder binder = new LocalBinder();

    private final ElmTransport elm = new ElmTransport();
    private LogRepository logRepo;
    private PowerManager.WakeLock wakeLock;
    private TextToSpeech tts;
    private volatile boolean ttsReady = false;

    private volatile Mode mode = Mode.IDLE;
    private volatile String activeMac = "00:1D:A5:08:B7:16";
    private volatile String activeProfileId = BoschMe797CheryA21Profile.ID;
    private volatile String activeCar = "Car A";
    private volatile String activeFuel = "Petrol";
    private volatile String activeNote = "";

    private volatile String statusText = "Disconnected";
    private volatile String lastError = "";
    private volatile double currentHz = 0.0;
    private volatile int sessionSamples = 0;
    private volatile String activeLogName = "";
    private volatile long lastGoodFrameMs = 0;
    private volatile boolean stallAlertSent = false;

    private volatile boolean ttsHudEnabled = false;
    private volatile boolean ttsKnockAlert = true;
    private volatile double idleInjMs = 3.0;
    private volatile long lastTtsHudMs = 0;
    private volatile long lastTtsKnockMs = 0;

    private volatile TelemetryFrame latestFrame = null;
    private volatile CylinderBalance latestBalance = null;

    // Rolling cylinder balance stats
    private final Object balLock = new Object();
    private int balFrames = 0;
    private double[] balDevSum = new double[4];
    private double[] balDevMax = new double[4];
    private int[] balSpikes200 = new int[4];
    private int[] balSpikes400 = new int[4];

    // Live RPMxMAP & Landi Renzo Omegas (RPMxInjMs) coverage for active session
    private final Object hmLock = new Object();
    private final int[][] liveHmN = new int[8][7];
    private final double[][] liveHmSum = new double[8][7];
    private final int[][] liveOmN = new int[12][10];
    private final double[][] liveOmSum = new double[12][10];

    // One-shot command results
    private volatile JSONObject lastDtcResult = new JSONObject();
    private volatile JSONObject lastEcuInfo = new JSONObject();
    private volatile boolean commandBusy = false;

    private final BlockingQueue<Runnable> cmdQueue = new LinkedBlockingQueue<>();
    private volatile boolean running = true;
    private Thread workerThread;
    private PrintWriter logWriter;
    private long sessionStartMs = 0;
    private String currentConnectedProfileId = "";

    @Override
    public void onCreate() {
        super.onCreate();
        logRepo = new LogRepository(this);
        createNotificationChannels();
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "OpenEcuDiag::ElmWakeLock");
                wakeLock.setReferenceCounted(false);
            }
        } catch (Throwable ignored) {}

        try {
            tts = new TextToSpeech(this, status -> {
                if (status == TextToSpeech.SUCCESS) {
                    try { tts.setLanguage(Locale.US); } catch (Throwable ignored) {}
                    ttsReady = true;
                }
            });
        } catch (Throwable ignored) {}

        workerThread = new Thread(this::workerLoop, "OpenEcuWorker");
        workerThread.start();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        ensureForeground("OpenECU Diag ready");
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return binder;
    }

    @Override
    public void onDestroy() {
        running = false;
        mode = Mode.IDLE;
        if (workerThread != null) workerThread.interrupt();
        closeLogWriter();
        try {
            VehicleProfile p = ProfileRegistry.get(currentConnectedProfileId);
            if (p != null) p.closeSession(elm);
        } catch (Throwable ignored) {}
        elm.close();
        releaseWakeLock();
        if (tts != null) {
            try { tts.stop(); tts.shutdown(); } catch (Throwable ignored) {}
        }
        super.onDestroy();
    }

    public LogRepository getLogRepository() { return logRepo; }

    public void setConfig(String mac, String profileId, String car, String fuel, String note) {
        if (mac != null && !mac.trim().isEmpty()) activeMac = mac.trim().toUpperCase(Locale.US);
        if (profileId != null && !profileId.trim().isEmpty()) activeProfileId = profileId.trim();
        if (car != null && !car.trim().isEmpty()) activeCar = car.trim();
        if (fuel != null && !fuel.trim().isEmpty()) activeFuel = fuel.trim();
        if (note != null) activeNote = note.trim();
    }

    public void setTtsOptions(boolean hudSpeak, boolean knockAlert) {
        this.ttsHudEnabled = hudSpeak;
        this.ttsKnockAlert = knockAlert;
    }

    public void setIdleInjMs(double ms) {
        if (ms >= 1.5 && ms <= 6.0) this.idleInjMs = ms;
    }

    public double getIdleInjMs() { return idleInjMs; }

    public void startMode(Mode targetMode) {
        if (targetMode != Mode.IDLE) {
            ensureForeground("Connecting to " + activeMac + "...");
            acquireWakeLock();
        }
        cmdQueue.offer(() -> {
            try {
                if (mode == Mode.LOGGING && targetMode != Mode.LOGGING) {
                    closeLogWriter();
                }
                if (targetMode == Mode.IDLE) {
                    mode = Mode.IDLE;
                    closeLogWriter();
                    if (!currentConnectedProfileId.isEmpty()) {
                        ProfileRegistry.get(currentConnectedProfileId).closeSession(elm);
                        currentConnectedProfileId = "";
                    }
                    elm.close();
                    statusText = "Disconnected";
                    currentHz = 0;
                    releaseWakeLock();
                    stopForeground(true);
                    return;
                }
                if (targetMode == Mode.CYL_BALANCE) {
                    resetCylinderBalanceStats();
                }
                if (targetMode == Mode.LOGGING) {
                    closeLogWriter();
                    activeLogName = "";
                    resetLiveHeatmap();
                    sessionSamples = 0;
                    sessionStartMs = System.currentTimeMillis();
                    stallAlertSent = false;
                } else {
                    if (sessionStartMs == 0) sessionStartMs = System.currentTimeMillis();
                }
                mode = targetMode;
                lastError = "";
                statusText = "Starting " + targetMode.name() + "...";
            } catch (Throwable t) {
                lastError = t.getMessage();
                statusText = "Error: " + t.getMessage();
            }
        });
    }

    public void resetCylinderBalanceStats() {
        synchronized (balLock) {
            balFrames = 0;
            for (int i = 0; i < 4; i++) {
                balDevSum[i] = 0;
                balDevMax[i] = 0;
                balSpikes200[i] = 0;
                balSpikes400[i] = 0;
            }
        }
    }

    public void resetLiveHeatmap() {
        synchronized (hmLock) {
            for (int r = 0; r < 8; r++) {
                for (int c = 0; c < 7; c++) {
                    liveHmN[r][c] = 0;
                    liveHmSum[r][c] = 0;
                }
            }
            for (int r = 0; r < 12; r++) {
                for (int c = 0; c < 10; c++) {
                    liveOmN[r][c] = 0;
                    liveOmSum[r][c] = 0;
                }
            }
        }
    }

    public void triggerDtcAction(final String profileId, final boolean clear) {
        ensureForeground((clear ? "Clearing" : "Reading") + " DTCs...");
        commandBusy = true;
        cmdQueue.offer(() -> {
            JSONObject out = new JSONObject();
            try {
                out.put("profile", profileId);
                out.put("action", clear ? "CLEAR" : "READ");
                out.put("ts", System.currentTimeMillis());

                VehicleProfile target = ProfileRegistry.get(profileId);
                ensureConnectedForProfile(target);

                if (clear) {
                    boolean ok = target.clearDtcs(elm);
                    Thread.sleep(400);
                    List<DtcEntry> after = target.readDtcs(elm);
                    out.put("ok", ok);
                    out.put("message", ok ? "DTCs cleared (" + after.size() + " remaining)" : "Clear did not confirm");
                    JSONArray arr = new JSONArray();
                    for (DtcEntry d : after) arr.put(d.toJson());
                    out.put("dtcs", arr);
                } else {
                    List<DtcEntry> dtcs = target.readDtcs(elm);
                    out.put("ok", true);
                    out.put("message", dtcs.isEmpty() ? "Zero DTCs stored" : dtcs.size() + " DTC(s) found");
                    JSONArray arr = new JSONArray();
                    for (DtcEntry d : dtcs) arr.put(d.toJson());
                    out.put("dtcs", arr);
                }
                // If we switched to ABS temporarily and main mode is Engine logging/HUD, close ABS cleanly so next loop re-inits Engine
                if (TrwAbsCheryA21Profile.ID.equals(profileId) && mode != Mode.IDLE) {
                    target.closeSession(elm);
                    currentConnectedProfileId = "";
                } else if (mode == Mode.IDLE) {
                    target.closeSession(elm);
                    currentConnectedProfileId = "";
                    elm.close();
                }
            } catch (Throwable t) {
                try {
                    out.put("ok", false);
                    out.put("message", "Error: " + t.getMessage());
                } catch (Exception ignored) {}
                lastError = t.getMessage();
            } finally {
                lastDtcResult = out;
                commandBusy = false;
            }
        });
    }

    public void triggerReadEcuInfo(final String profileId) {
        ensureForeground("Reading ECU Info...");
        commandBusy = true;
        cmdQueue.offer(() -> {
            JSONObject out = new JSONObject();
            try {
                VehicleProfile target = ProfileRegistry.get(profileId);
                ensureConnectedForProfile(target);
                Map<String, String> info = target.readEcuInfo(elm);
                out.put("ok", true);
                out.put("ts", System.currentTimeMillis());
                JSONObject data = new JSONObject();
                for (Map.Entry<String, String> e : info.entrySet()) {
                    data.put(e.getKey(), e.getValue());
                }
                out.put("info", data);
                if (info.containsKey("Vehicle")) {
                    String v = info.get("Vehicle");
                    if (v != null && v.contains("Car A")) activeCar = "Car A";
                    else if (v != null && v.contains("Car B")) activeCar = "Car B";
                }
                if (mode == Mode.IDLE) {
                    target.closeSession(elm);
                    currentConnectedProfileId = "";
                    elm.close();
                }
            } catch (Throwable t) {
                try {
                    out.put("ok", false);
                    out.put("message", "Error: " + t.getMessage());
                } catch (Exception ignored) {}
            } finally {
                lastEcuInfo = out;
                commandBusy = false;
            }
        });
    }

    private void ensureConnectedForProfile(VehicleProfile target) throws Exception {
        BluetoothManager bm = (BluetoothManager) getSystemService(Context.BLUETOOTH_SERVICE);
        BluetoothAdapter adapter = (bm != null) ? bm.getAdapter() : BluetoothAdapter.getDefaultAdapter();
        if (!elm.isConnected() || !activeMac.equalsIgnoreCase(elm.getConnectedMac())) {
            statusText = "Connecting BT to " + activeMac + "...";
            elm.connect(adapter, activeMac);
            currentConnectedProfileId = "";
        }
        if (!target.getId().equals(currentConnectedProfileId)) {
            if (!currentConnectedProfileId.isEmpty()) {
                ProfileRegistry.get(currentConnectedProfileId).closeSession(elm);
            }
            statusText = "Initializing " + target.getDisplayName() + "...";
            target.initSession(elm);
            currentConnectedProfileId = target.getId();
        }
    }

    private void workerLoop() {
        int consecutiveErr = 0;
        long winStart = System.currentTimeMillis();
        int winCount = 0;
        long lastNotifMs = 0;

        while (running) {
            try {
                // Always prioritize user commands immediately
                Runnable cmd;
                while ((cmd = cmdQueue.poll()) != null) {
                    try { cmd.run(); } catch (Throwable t) { lastError = t.getMessage(); }
                }

                Mode m = mode;
                if (m == Mode.IDLE) {
                    Thread.sleep(150);
                    continue;
                }

                VehicleProfile prof = ProfileRegistry.get(activeProfileId);
                try {
                    ensureConnectedForProfile(prof);
                } catch (Throwable connErr) {
                    lastError = connErr.getMessage();
                    statusText = "Reconnecting: " + shortMsg(connErr.getMessage());
                    updateNotification("Reconnecting... " + shortMsg(connErr.getMessage()));
                    checkStallAlert();
                    Thread.sleep(3000);
                    continue;
                }

                if (m == Mode.CYL_BALANCE) {
                    if (!prof.supportsCylinderBalance()) {
                        statusText = prof.getDisplayName() + " does not support 21 02 Cylinder Balance";
                        mode = Mode.IDLE;
                        continue;
                    }
                    CylinderBalance cb = prof.pollCylinderBalance(elm);
                    if (cb != null) {
                        latestBalance = cb;
                        lastGoodFrameMs = cb.tsMs;
                        consecutiveErr = 0;
                        winCount++;
                        synchronized (balLock) {
                            balFrames++;
                            for (int i = 0; i < 4; i++) {
                                balDevSum[i] += cb.devUs[i];
                                if (cb.devUs[i] > balDevMax[i]) balDevMax[i] = cb.devUs[i];
                                if (cb.devUs[i] > 200) balSpikes200[i]++;
                                if (cb.devUs[i] > 400) balSpikes400[i]++;
                            }
                        }
                        statusText = String.format(Locale.US, "21 02 Live (%.1f Hz | %d RPM)", currentHz, cb.approxRpm);
                    } else {
                        consecutiveErr++;
                    }
                } else {
                    TelemetryFrame fr = prof.pollTelemetry(elm, sessionStartMs);
                    if (fr != null) {
                        fr.injMs = TelemetryFrame.estimateInjMs(fr.loadPct, fr.stftPct, fr.ltftPct, fr.dfco, idleInjMs);
                        latestFrame = fr;
                        lastGoodFrameMs = fr.tsMs;
                        stallAlertSent = false;
                        consecutiveErr = 0;
                        winCount++;
                        if (m == Mode.LOGGING) {
                            if (logWriter == null) openLogWriter();
                            if (logWriter != null) {
                                LogRepository.appendFrame(logWriter, fr);
                                sessionSamples++;
                            }
                        }
                        updateLiveHeatmap(fr);
                        handleTts(fr);

                        long now = System.currentTimeMillis();
                        if (now - lastNotifMs > 1500) {
                            lastNotifMs = now;
                            String label = (m == Mode.LOGGING)
                                    ? String.format(Locale.US, "LOG #%d (%.1fHz) | %d RPM | STFT %+.1f%% | ECT %d°C",
                                    sessionSamples, currentHz, Math.round(fr.rpm), fr.stftPct, fr.ectC)
                                    : String.format(Locale.US, "HUD (%.1fHz) | %d RPM | STFT %+.1f%% | O2 %.2fV",
                                    currentHz, Math.round(fr.rpm), fr.stftPct, fr.o2V);
                            statusText = label;
                            updateNotification(label);
                        }
                    } else {
                        consecutiveErr++;
                    }
                }

                long now = System.currentTimeMillis();
                if (now - winStart >= 2000) {
                    currentHz = (winCount * 1000.0) / Math.max(1, now - winStart);
                    winStart = now;
                    winCount = 0;
                }

                if (consecutiveErr >= 4) {
                    statusText = "ECU drop — 6.2s P3max recovery...";
                    updateNotification("Recovering ECU session (6.2s pause)...");
                    boolean ok = false;
                    try {
                        ok = prof.recoverSession(elm);
                    } catch (Throwable t) {
                        lastError = t.getMessage();
                    }
                    if (ok) {
                        consecutiveErr = 0;
                        statusText = "Recovered ECU session!";
                    } else {
                        currentConnectedProfileId = "";
                        elm.close();
                        consecutiveErr = 0;
                        checkStallAlert();
                        Thread.sleep(2000);
                    }
                }
            } catch (InterruptedException ie) {
                if (!running) break;
            } catch (Throwable t) {
                lastError = t.getMessage();
                statusText = "Link error: " + shortMsg(t.getMessage());
                currentConnectedProfileId = "";
                elm.close();
                checkStallAlert();
                try { Thread.sleep(2500); } catch (InterruptedException ie2) { if (!running) break; }
            }
        }
    }

    private void updateLiveHeatmap(TelemetryFrame fr) {
        if (fr.ectC < 70 || !fr.closedLoop || fr.dfco || fr.rpm < 600) return;
        int[] rpmEdges = {650, 1100, 1600, 2100, 2600, 3200, 3800, 4500, 6500};
        int[] mapEdges = {20, 35, 45, 55, 65, 75, 85, 106};
        int ri = -1, mi = -1;
        for (int i = 0; i < 8; i++) if (fr.rpm >= rpmEdges[i] && fr.rpm < rpmEdges[i + 1]) { ri = i; break; }
        for (int i = 0; i < 7; i++) if (fr.mapKpa >= mapEdges[i] && fr.mapKpa < mapEdges[i + 1]) { mi = i; break; }
        int ori = LogRepository.findNearestRpmBin(fr.rpm);
        int oii = LogRepository.findInjBin(fr.injMs);
        synchronized (hmLock) {
            if (ri >= 0 && mi >= 0) {
                liveHmN[ri][mi]++;
                liveHmSum[ri][mi] += (fr.stftPct + fr.ltftPct);
            }
            if (ori >= 0 && oii >= 0) {
                liveOmN[ori][oii]++;
                liveOmSum[ori][oii] += (fr.stftPct + fr.ltftPct);
            }
        }
    }

    private void handleTts(TelemetryFrame fr) {
        if (!ttsReady || tts == null) return;
        long now = System.currentTimeMillis();
        if (ttsKnockAlert && now - lastTtsKnockMs > 8000) {
            double maxK = 0;
            int maxC = -1;
            for (int i = 0; i < 4; i++) {
                if (fr.krDeg[i] > maxK && fr.krDeg[i] < 7.4) { maxK = fr.krDeg[i]; maxC = i + 1; }
            }
            if (maxK >= 3.0 && maxC > 0) {
                lastTtsKnockMs = now;
                speak(String.format(Locale.US, "Cylinder %d knock %.1f degrees", maxC, maxK));
                return;
            }
        }
        if (ttsHudEnabled && now - lastTtsHudMs > 4500) {
            lastTtsHudMs = now;
            String state = fr.o2V < 0.25 ? "lean" : (fr.o2V > 0.60 ? "rich" : "mid");
            speak(String.format(Locale.US, "Trim %+.0f percent, O2 %.2f %s", fr.stftPct, fr.o2V, state));
        }
    }

    public void speak(String text) {
        if (ttsReady && tts != null && text != null) {
            try { tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "ecu_tts"); } catch (Throwable ignored) {}
        }
    }

    private void checkStallAlert() {
        if (mode == Mode.LOGGING && lastGoodFrameMs > 0 && !stallAlertSent) {
            if (System.currentTimeMillis() - lastGoodFrameMs >= 25000) {
                stallAlertSent = true;
                postAlert("OBD Logger Stalled", "No new ECU frames for 25s — reconnecting...");
                speak("Warning, OBD logger stalled, reconnecting");
            }
        }
    }

    private void openLogWriter() {
        closeLogWriter();
        File f = logRepo.createNewLogFile(activeCar, activeFuel, activeProfileId, activeNote);
        activeLogName = f.getName();
        try {
            logWriter = new PrintWriter(new OutputStreamWriter(new FileOutputStream(f, true), StandardCharsets.UTF_8), true);
        } catch (Throwable t) {
            lastError = "Cannot open log file: " + t.getMessage();
        }
    }

    private void closeLogWriter() {
        PrintWriter pw = logWriter;
        logWriter = null;
        if (pw != null) {
            try { pw.flush(); pw.close(); } catch (Throwable ignored) {}
        }
    }

    public JSONObject getSnapshotJson() {
        JSONObject j = new JSONObject();
        try {
            j.put("mode", mode.name());
            j.put("connected", elm.isConnected());
            j.put("mac", activeMac);
            j.put("profileId", activeProfileId);
            j.put("car", activeCar);
            j.put("fuel", activeFuel);
            j.put("note", activeNote);
            j.put("status", statusText);
            j.put("error", lastError);
            j.put("hz", Math.round(currentHz * 10.0) / 10.0);
            j.put("samples", sessionSamples);
            j.put("activeLog", activeLogName);
            j.put("logDir", logRepo.getLogDir().getAbsolutePath());
            j.put("commandBusy", commandBusy);
            j.put("ttsHud", ttsHudEnabled);
            j.put("ttsKnock", ttsKnockAlert);
            j.put("idleInjMs", idleInjMs);

            long ageMs = (lastGoodFrameMs > 0) ? Math.max(0, System.currentTimeMillis() - lastGoodFrameMs) : -1;
            j.put("ageSec", ageMs >= 0 ? Math.round(ageMs / 100.0) / 10.0 : -1);

            TelemetryFrame f = latestFrame;
            if (f != null) j.put("frame", f.toJson());

            CylinderBalance cb = latestBalance;
            if (cb != null) j.put("balance", cb.toJson());

            synchronized (balLock) {
                JSONObject bs = new JSONObject();
                bs.put("n", balFrames);
                JSONArray avg = new JSONArray(), mx = new JSONArray(), s2 = new JSONArray(), s4 = new JSONArray();
                for (int i = 0; i < 4; i++) {
                    avg.put(balFrames > 0 ? Math.round(balDevSum[i] / balFrames) : 0);
                    mx.put(Math.round(balDevMax[i]));
                    s2.put(balSpikes200[i]);
                    s4.put(balSpikes400[i]);
                }
                bs.put("avgUs", avg);
                bs.put("maxUs", mx);
                bs.put("gt200", s2);
                bs.put("gt400", s4);
                j.put("balanceStats", bs);
            }

            synchronized (hmLock) {
                JSONArray hm = new JSONArray();
                for (int r = 0; r < 8; r++) {
                    JSONArray row = new JSONArray();
                    for (int c = 0; c < 7; c++) {
                        JSONObject cell = new JSONObject();
                        cell.put("n", liveHmN[r][c]);
                        cell.put("avg", liveHmN[r][c] > 0 ? Math.round((liveHmSum[r][c] / liveHmN[r][c]) * 10.0) / 10.0 : JSONObject.NULL);
                        row.put(cell);
                    }
                    hm.put(row);
                }
                j.put("liveHeatmap", hm);

                JSONArray om = new JSONArray();
                for (int r = 0; r < 12; r++) {
                    JSONArray row = new JSONArray();
                    for (int c = 0; c < 10; c++) {
                        JSONObject cell = new JSONObject();
                        cell.put("n", liveOmN[r][c]);
                        cell.put("avg", liveOmN[r][c] > 0 ? Math.round((liveOmSum[r][c] / liveOmN[r][c]) * 10.0) / 10.0 : JSONObject.NULL);
                        row.put(cell);
                    }
                    om.put(row);
                }
                j.put("liveOmegasHeatmap", om);
            }

            j.put("dtcResult", lastDtcResult);
            j.put("ecuInfo", lastEcuInfo);
        } catch (Throwable ignored) {}
        return j;
    }

    private void ensureForeground(String text) {
        try {
            Notification n = buildNotification(text);
            if (Build.VERSION.SDK_INT >= 29) {
                try {
                    java.lang.reflect.Method m = Service.class.getMethod("startForeground", int.class, Notification.class, int.class);
                    m.invoke(this, NOTIF_ID, n, 1); // FOREGROUND_SERVICE_TYPE_DATA_SYNC = 1
                } catch (Throwable e) {
                    startForeground(NOTIF_ID, n);
                }
            } else {
                startForeground(NOTIF_ID, n);
            }
        } catch (Throwable ignored) {}
    }

    private void updateNotification(String text) {
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(NOTIF_ID, buildNotification(text));
        } catch (Throwable ignored) {}
    }

    private void postAlert(String title, String body) {
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            Notification.Builder b = (Build.VERSION.SDK_INT >= 26)
                    ? new Notification.Builder(this, ALERT_CHANNEL_ID)
                    : new Notification.Builder(this);
            b.setContentTitle(title).setContentText(body)
             .setSmallIcon(android.R.drawable.stat_sys_warning)
             .setAutoCancel(true);
            nm.notify(ALERT_NOTIF_ID, b.build());
        } catch (Throwable ignored) {}
    }

    private Notification buildNotification(String text) {
        Intent i = new Intent(this, MainActivity.class);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
        PendingIntent pi = PendingIntent.getActivity(this, 0, i, flags);
        Notification.Builder b = (Build.VERSION.SDK_INT >= 26)
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        b.setContentTitle("OpenECU Diag")
         .setContentText(text)
         .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
         .setOngoing(true)
         .setContentIntent(pi);
        return b.build();
    }

    private void createNotificationChannels() {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "ECU Live Logger", NotificationManager.IMPORTANCE_LOW);
                NotificationChannel al = new NotificationChannel(ALERT_CHANNEL_ID, "ECU Stall Alerts", NotificationManager.IMPORTANCE_HIGH);
                nm.createNotificationChannel(ch);
                nm.createNotificationChannel(al);
            }
        }
    }

    private void acquireWakeLock() {
        try {
            if (wakeLock != null && !wakeLock.isHeld()) wakeLock.acquire(4 * 60 * 60 * 1000L);
        } catch (Throwable ignored) {}
    }

    private void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Throwable ignored) {}
    }

    private static String shortMsg(String s) {
        if (s == null) return "unknown";
        return s.length() > 48 ? s.substring(0, 48) : s;
    }
}
