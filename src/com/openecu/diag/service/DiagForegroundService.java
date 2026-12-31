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
import com.openecu.diag.transport.KwpEspTransport;
import com.openecu.diag.ui.MainActivity;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Foreground Service managing ELM327 connection, crash-safe continuous logging (atomic + fsync),
 * inline DTC/ABS commands that auto-resume logging seamlessly, calibrated 21 02 balance, and TTS alerts.
 */
public class DiagForegroundService extends Service {
    public static final String CHANNEL_ID = "openecu_diag_channel";
    public static final String ALERT_CHANNEL_ID = "openecu_diag_alerts";
    private static final int NOTIF_ID = 1001;
    private static final int ALERT_NOTIF_ID = 1002;

    public enum Mode { IDLE, KOEO_READY, LIVE_HUD, LOGGING, CYL_BALANCE }

    public class LocalBinder extends Binder {
        public DiagForegroundService getService() { return DiagForegroundService.this; }
    }
    private final IBinder binder = new LocalBinder();

    private final ElmTransport elm = new ElmTransport();
    private final KwpEspTransport kwpEsp = new KwpEspTransport();
    private LogRepository logRepo;
    private PowerManager.WakeLock wakeLock;
    private TextToSpeech tts;
    private volatile boolean ttsReady = false;

    private volatile Mode mode = Mode.IDLE;
    private volatile String activeAdapterType = "BT_ELM"; // "BT_ELM" or "ESP_WIFI"
    private volatile String espHost = "192.168.4.1";
    private volatile String espBaudPref = "AUTO";         // "AUTO", "125000", "57600", "10400"
    private volatile int espLogMaxHz = 20;                // 10, 20, or 0 = Max (~46 Hz)
    private volatile String activeMac = "00:1D:A5:08:B7:16";
    private volatile String activeProfileId = BoschMe797CheryA21Profile.ID;
    private volatile String activeCar = "Car A";
    private volatile String activeFuel = "Petrol";
    private volatile String activeNote = "";
    private volatile String lastFuelSwitchMsg = "";
    private String lastBalTimingHex = "";
    private long lastBalEmitMs = 0;

    private boolean isEspMode() { return "ESP_WIFI".equalsIgnoreCase(activeAdapterType); }
    private ElmTransport activeTransport() { return isEspMode() ? kwpEsp : elm; }

    private volatile String statusText = "Stopped";
    private volatile String lastError = "";
    private volatile double currentHz = 0.0;
    private volatile int sessionSamples = 0;
    private volatile String activeLogName = "";
    private volatile long lastGoodFrameMs = 0;
    private volatile boolean stallAlertSent = false;

    private volatile boolean ttsHudEnabled = false;
    private volatile boolean ttsKnockAlert = true;
    private volatile double deadtimeMs = 0.70;
    private volatile double fullLoadMs = 11.5;
    private volatile int minEctC = 80;
    private volatile int minN = 5;
    private volatile boolean untrimmedInj = true;
    private volatile boolean excludeEvap = true;
    private volatile boolean steadyOnly = true;
    private volatile boolean includeRka = true;
    private volatile long lastTtsHudMs = 0;
    private volatile long lastTtsKnockMs = 0;

    private volatile TelemetryFrame latestFrame = null;
    private volatile CylinderBalance latestBalance = null;

    // Rolling 119B live telemetry history (~35 min @ 2.8 Hz) for All Parameters & Live Multi-Graph
    private static final int MAX_TEL_HISTORY = 6000;
    private final Object telLock = new Object();
    private long telSeq = 0;
    private int telResetEpoch = 1;
    private final ArrayList<Object[]> telHistory = new ArrayList<>(512); // [seq(Long), tsMs(Long), fuelCode(Int), rawHex(String), frame(TelemetryFrame)]

    // Rolling cylinder balance stats + 12,000-frame history (~50 min @ 4Hz) + misfire event log
    private static final int MAX_BAL_HISTORY = 12000;
    private static final int MAX_BAL_EVENTS = 200;
    // Firing order 1-3-4-2 -> follower index of [Cyl1(0), Cyl2(1), Cyl3(2), Cyl4(3)]
    private static final int[] FIRING_FOLLOWER = {2, 0, 3, 1};
    private final Object balLock = new Object();
    private int balFrames = 0;
    private long balSeq = 0;
    private int balResetEpoch = 1;
    private double[] balDevSum = new double[4];
    private double[] balDevMax = new double[4];
    private double[] balPctSum = new double[4];
    private double[] balPctMax = new double[4];
    private int[] balMildCnt = new int[4];  // > 0.6% slow (RPM-adaptive!)
    private int[] balMissCnt = new int[4];  // > 1.5% slow (RPM-adaptive!)
    private long[] lastEventMs = new long[4];
    private final ArrayList<CylinderBalance> balHistory = new ArrayList<>(512);
    private final ArrayList<JSONObject> balEvents = new ArrayList<>(64);

    // Flipped live heatmaps: [10 MAP/Inj rows][12 RPM cols] storing lists for median, spread & per-cell rka
    private final Object hmLock = new Object();
    @SuppressWarnings("unchecked")
    private final List<Double>[][] liveMapTrims = new ArrayList[LogRepository.MAP_CENTERS.length][LogRepository.RPM_CENTERS.length];
    @SuppressWarnings("unchecked")
    private final List<Integer>[][] liveMapRkas = new ArrayList[LogRepository.MAP_CENTERS.length][LogRepository.RPM_CENTERS.length];
    @SuppressWarnings("unchecked")
    private final List<Double>[][] liveInjTrims = new ArrayList[LogRepository.INJ_CENTERS.length][LogRepository.RPM_CENTERS.length];
    @SuppressWarnings("unchecked")
    private final List<Integer>[][] liveInjRkas = new ArrayList[LogRepository.INJ_CENTERS.length][LogRepository.RPM_CENTERS.length];
    private final List<TelemetryFrame> recentFrames = new ArrayList<>(8);
    private int liveHmFilteredSamples = 0;
    private int liveRkaMin = 99999, liveRkaMax = -99999;

    // Non-blocking multi-actuator state (allows simultaneous Idle RPM + Spark + Fans, even during 21 02 / Logging!)
    private static final class ActiveActuator {
        final String profileId;
        final VehicleProfile.ActuatorSpec spec;
        final long startMs;
        final long endMs;
        ActiveActuator(String profileId, VehicleProfile.ActuatorSpec spec, long startMs, long endMs) {
            this.profileId = profileId;
            this.spec = spec;
            this.startMs = startMs;
            this.endMs = endMs;
        }
    }

    // One-shot command results
    private volatile JSONObject lastDtcResult = new JSONObject();
    private volatile JSONObject lastEcuInfo = new JSONObject();
    private volatile JSONObject lastActuatorResult = new JSONObject();
    private final Object actLock = new Object();
    private final java.util.Map<String, ActiveActuator> activeActuators = new java.util.LinkedHashMap<>();
    private volatile String pendingActuatorId = "";
    private volatile boolean autoKoeoFromActuator = false;
    private volatile boolean commandBusy = false;
    private volatile String commandStatus = "";

    private final BlockingQueue<Runnable> cmdQueue = new LinkedBlockingQueue<>();
    private volatile boolean running = true;
    private Thread workerThread;
    private LogRepository.CrashSafeLogWriter logWriter;
    private long sessionStartMs = 0;
    private String currentConnectedProfileId = "";

    @Override
    public void onCreate() {
        super.onCreate();
        for (int r = 0; r < liveMapTrims.length; r++) {
            for (int c = 0; c < liveMapTrims[r].length; c++) {
                liveMapTrims[r][c] = new ArrayList<>();
                liveMapRkas[r][c] = new ArrayList<>();
            }
        }
        for (int r = 0; r < liveInjTrims.length; r++) {
            for (int c = 0; c < liveInjTrims[r].length; c++) {
                liveInjTrims[r][c] = new ArrayList<>();
                liveInjRkas[r][c] = new ArrayList<>();
            }
        }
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
            if (!currentConnectedProfileId.isEmpty()) {
                releaseAllActuatorsOnTransport(activeTransport(), "stopped", false);
                ProfileRegistry.get(currentConnectedProfileId).closeSession(activeTransport());
            }
        } catch (Throwable ignored) {}
        elm.close();
        kwpEsp.close();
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

    public void setAdapterConfig(String adapterType, String host, String baudPref, int logMaxHz) {
        String cleanType = (adapterType != null && adapterType.trim().equalsIgnoreCase("ESP_WIFI")) ? "ESP_WIFI" : "BT_ELM";
        String cleanHost = (host != null && !host.trim().isEmpty()) ? host.trim() : "192.168.4.1";
        String cleanBaud = (baudPref != null && !baudPref.trim().isEmpty()) ? baudPref.trim().toUpperCase(Locale.US) : "AUTO";
        int cleanHz = (logMaxHz == 10 || logMaxHz == 20 || logMaxHz == 0) ? logMaxHz : 20;
        boolean changed = !cleanType.equals(activeAdapterType)
                || !cleanHost.equals(espHost)
                || !cleanBaud.equals(espBaudPref);
        activeAdapterType = cleanType;
        espHost = cleanHost;
        espBaudPref = cleanBaud;
        espLogMaxHz = cleanHz;
        if (changed && mode == Mode.IDLE) {
            currentConnectedProfileId = "";
            elm.close();
            kwpEsp.close();
        }
    }

    /**
     * Mid-drive Petrol <-> CNG switcher. Immediately writes a crash-safe `# FUEL HH:mm:ss.SSS <fuel>`
     * marker right into the open log file without stopping or interrupting logging.
     */
    public void switchFuel(String newFuel) {
        if (newFuel == null || newFuel.trim().isEmpty()) return;
        final String clean = newFuel.trim().equalsIgnoreCase("CNG") ? "CNG" : "Petrol";
        final boolean changed = !clean.equalsIgnoreCase(activeFuel);
        activeFuel = clean;
        final long now = System.currentTimeMillis();
        final String tStr = new java.text.SimpleDateFormat("HH:mm:ss", Locale.US).format(new java.util.Date(now));

        if (mode == Mode.LOGGING) {
            cmdQueue.offer(() -> {
                try {
                    if (logWriter != null) {
                        logWriter.writeFuelMarker(now, clean);
                        lastFuelSwitchMsg = "Logged # FUEL " + clean + " at " + tStr;
                    } else {
                        lastFuelSwitchMsg = "Active fuel set to " + clean + " (at " + tStr + ")";
                    }
                    if (changed) speak("Switched to " + clean);
                } catch (Throwable t) {
                    lastError = "Fuel marker write error: " + t.getMessage();
                }
            });
        } else {
            lastFuelSwitchMsg = "Selected fuel: " + clean;
        }
    }

    public void setTtsOptions(boolean hudSpeak, boolean knockAlert) {
        this.ttsHudEnabled = hudSpeak;
        this.ttsKnockAlert = knockAlert;
    }

    public void setMapCalibration(double deadMs, double fullMs, int minEct) {
        if (deadMs >= 0.10 && deadMs <= 2.50) this.deadtimeMs = deadMs;
        if (fullMs >= 3.0 && fullMs <= 30.0) this.fullLoadMs = fullMs;
        if (minEct >= 0 && minEct <= 115) this.minEctC = minEct;
    }

    public void setMapFilters(int minNVal, boolean untrimmed, boolean noEvap, boolean steady, boolean incRka) {
        if (minNVal >= 1 && minNVal <= 50) this.minN = minNVal;
        this.untrimmedInj = untrimmed;
        this.excludeEvap = noEvap;
        this.steadyOnly = steady;
        this.includeRka = incRka;
    }

    public double getDeadtimeMs() { return deadtimeMs; }
    public double getFullLoadMs() { return fullLoadMs; }
    public int getMinEctC() { return minEctC; }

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
                    autoKoeoFromActuator = false;
                    closeLogWriter();
                    if (!currentConnectedProfileId.isEmpty()) {
                        releaseAllActuatorsOnTransport(activeTransport(), "stopped", true);
                        ProfileRegistry.get(currentConnectedProfileId).closeSession(activeTransport());
                        currentConnectedProfileId = "";
                    } else {
                        synchronized (actLock) { activeActuators.clear(); }
                    }
                    elm.close();
                    kwpEsp.close();
                    statusText = "Stopped";
                    currentHz = 0;
                    releaseWakeLock();
                    stopForeground(true);
                    return;
                }
                if (targetMode == Mode.KOEO_READY) {
                    closeLogWriter();
                    autoKoeoFromActuator = false;
                    mode = Mode.KOEO_READY;
                    lastError = "";
                    statusText = "Connecting (no log)...";
                    return;
                }
                // Switching to LOGGING / CYL_BALANCE / LIVE_HUD preserves active actuators!
                autoKoeoFromActuator = false;
                if (targetMode == Mode.LOGGING) {
                    closeLogWriter();
                    activeLogName = "";
                    lastFuelSwitchMsg = "";
                    resetLiveHeatmap();
                    sessionSamples = 0;
                    sessionStartMs = System.currentTimeMillis();
                    stallAlertSent = false;
                } else {
                    if (sessionStartMs == 0) sessionStartMs = System.currentTimeMillis();
                }
                mode = targetMode;
                lastError = "";
                statusText = (targetMode == Mode.LOGGING) ? "Starting log..." : "Starting " + targetMode.name() + "...";
            } catch (Throwable t) {
                lastError = t.getMessage();
                statusText = "Error: " + t.getMessage();
            }
        });
    }

    public void resetCylinderBalanceStats() {
        synchronized (balLock) {
            balFrames = 0;
            balSeq = 0;
            balResetEpoch++;
            balHistory.clear();
            balEvents.clear();
            latestBalance = null;
            for (int i = 0; i < 4; i++) {
                balDevSum[i] = 0;
                balDevMax[i] = 0;
                balPctSum[i] = 0;
                balPctMax[i] = 0;
                balMildCnt[i] = 0;
                balMissCnt[i] = 0;
                lastEventMs[i] = 0;
            }
        }
    }

    public JSONObject getBalanceHistorySince(long afterSeq) {
        JSONObject out = new JSONObject();
        try {
            synchronized (balLock) {
                out.put("epoch", balResetEpoch);
                out.put("total", balHistory.size());
                out.put("latestSeq", balSeq);
                JSONArray arr = new JSONArray();
                int startIdx = 0;
                if (afterSeq > 0 && !balHistory.isEmpty()) {
                    long firstSeq = balHistory.get(0).seq;
                    if (afterSeq >= firstSeq) {
                        startIdx = (int) Math.min(balHistory.size(), (afterSeq - firstSeq) + 1);
                    }
                }
                for (int i = startIdx; i < balHistory.size(); i++) {
                    CylinderBalance cb = balHistory.get(i);
                    if (cb.seq > afterSeq) arr.put(cb.toCompactArray());
                }
                out.put("frames", arr);
                JSONArray evs = new JSONArray();
                for (int i = balEvents.size() - 1; i >= Math.max(0, balEvents.size() - 50); i--) {
                    evs.put(balEvents.get(i));
                }
                out.put("events", evs);
            }
        } catch (Throwable ignored) {}
        return out;
    }

    public String saveBalanceCsv() {
        List<CylinderBalance> copy;
        synchronized (balLock) {
            copy = new ArrayList<>(balHistory);
        }
        return logRepo.saveBalanceCsv(copy, activeCar, activeFuel, activeNote);
    }

    public void clearTelemetryHistory() {
        synchronized (telLock) {
            telSeq = 0;
            telResetEpoch++;
            telHistory.clear();
        }
    }

    public JSONObject getLiveTelemetrySince(long afterSeq) {
        JSONObject out = new JSONObject();
        try {
            synchronized (telLock) {
                out.put("epoch", telResetEpoch);
                out.put("total", telHistory.size());
                out.put("latestSeq", telSeq);
                JSONArray arr = new JSONArray();
                int startIdx = 0;
                if (afterSeq > 0 && !telHistory.isEmpty()) {
                    long firstSeq = (Long) telHistory.get(0)[0];
                    if (afterSeq >= firstSeq) {
                        startIdx = (int) Math.min(telHistory.size(), (afterSeq - firstSeq) + 1);
                    }
                }
                // Cap single batch to 2500 frames (latest) if hydrating huge buffer at once
                if (afterSeq == 0 && telHistory.size() > 2500) {
                    startIdx = telHistory.size() - 2500;
                }
                for (int i = startIdx; i < telHistory.size(); i++) {
                    Object[] row = telHistory.get(i);
                    long sq = (Long) row[0];
                    if (sq <= afterSeq) continue;
                    arr.put(LogRepository.frameToCompactRow(sq, (TelemetryFrame) row[4]));
                }
                out.put("frames", arr);
            }
        } catch (Throwable ignored) {}
        return out;
    }

    public void resetLiveHeatmap() {
        synchronized (hmLock) {
            liveHmFilteredSamples = 0;
            liveRkaMin = 99999;
            liveRkaMax = -99999;
            recentFrames.clear();
            for (int r = 0; r < liveMapTrims.length; r++) {
                for (int c = 0; c < liveMapTrims[r].length; c++) {
                    if (liveMapTrims[r][c] != null) liveMapTrims[r][c].clear();
                    if (liveMapRkas[r][c] != null) liveMapRkas[r][c].clear();
                }
            }
            for (int r = 0; r < liveInjTrims.length; r++) {
                for (int c = 0; c < liveInjTrims[r].length; c++) {
                    if (liveInjTrims[r][c] != null) liveInjTrims[r][c].clear();
                    if (liveInjRkas[r][c] != null) liveInjRkas[r][c].clear();
                }
            }
        }
    }

    /**
     * Runs Engine or ABS DTC Read/Clear cleanly.
     * - If logging Engine & action is Engine DTC: executes inline on the SAME KWP session; logging never stops.
     * - If logging Engine & action is ABS DTC: cleanly pauses Engine session (log file stays open!), switches to CAN ABS,
     *   reads/clears ABS DTCs, closes ABS, and the worker loop automatically reconnects Engine and continues the SAME log file!
     */
    public void triggerDtcAction(final String profileId, final boolean clear) {
        final boolean wasLogging = (mode == Mode.LOGGING);
        final boolean isAbs = TrwAbsCheryA21Profile.ID.equals(profileId);
        ensureForeground((clear ? "Clearing" : "Reading") + (isAbs ? " ABS" : " Engine") + " DTCs...");
        commandBusy = true;
        commandStatus = (wasLogging && isAbs)
                ? "Pausing log for ABS DTCs (will auto-resume)..."
                : ((clear ? "Clearing" : "Reading") + (isAbs ? " ABS" : " Engine") + " DTCs...");

        cmdQueue.offer(() -> {
            JSONObject out = new JSONObject();
            boolean switchedProtocol = false;
            try {
                out.put("profile", profileId);
                out.put("action", clear ? "CLEAR" : "READ");
                out.put("ts", System.currentTimeMillis());
                out.put("resumedLog", mode == Mode.LOGGING);

                VehicleProfile target = ProfileRegistry.get(profileId);
                switchedProtocol = !target.getId().equals(currentConnectedProfileId);
                if (switchedProtocol && mode == Mode.LOGGING) {
                    statusText = "Paused log for " + target.getDisplayName() + "...";
                }
                ensureConnectedForProfile(target);
                ElmTransport tr = activeTransport();

                if (clear) {
                    boolean ok = target.clearDtcs(tr);
                    Thread.sleep(400);
                    List<DtcEntry> after = target.readDtcs(tr);
                    out.put("ok", ok);
                    String baseMsg = ok ? "DTCs cleared (" + after.size() + " remaining)" : "Clear did not confirm";
                    out.put("message", (mode == Mode.LOGGING) ? (baseMsg + " — log continuing") : baseMsg);
                    JSONArray arr = new JSONArray();
                    for (DtcEntry d : after) arr.put(d.toJson());
                    out.put("dtcs", arr);
                } else {
                    List<DtcEntry> dtcs = target.readDtcs(tr);
                    out.put("ok", true);
                    String baseMsg = dtcs.isEmpty() ? "Zero DTCs stored" : dtcs.size() + " DTC(s) found";
                    out.put("message", (mode == Mode.LOGGING) ? (baseMsg + " — log continuing") : baseMsg);
                    JSONArray arr = new JSONArray();
                    for (DtcEntry d : dtcs) arr.put(d.toJson());
                    out.put("dtcs", arr);
                }
            } catch (Throwable t) {
                try {
                    out.put("ok", false);
                    out.put("message", "Error: " + t.getMessage());
                } catch (Exception ignored) {}
                lastError = t.getMessage();
                // Force clean protocol re-init on next loop if something broke
                currentConnectedProfileId = "";
            } finally {
                try {
                    VehicleProfile target = ProfileRegistry.get(profileId);
                    ElmTransport tr = activeTransport();
                    if (isAbs && mode != Mode.IDLE) {
                        // Close CAN ABS cleanly so workerLoop immediately re-inits Engine K-Line and resumes logging
                        target.closeSession(tr);
                        currentConnectedProfileId = "";
                        statusText = "ABS done — resuming Engine log...";
                    } else if (mode == Mode.IDLE) {
                        target.closeSession(tr);
                        currentConnectedProfileId = "";
                        tr.close();
                        statusText = "Stopped";
                        releaseWakeLock();
                        stopForeground(true);
                    }
                } catch (Throwable ignored) {}
                lastDtcResult = out;
                commandStatus = "";
                commandBusy = false;
            }
        });
    }

    public void triggerReadEcuInfo(final String profileId) {
        ensureForeground("Reading ECU Info...");
        commandBusy = true;
        commandStatus = "Reading ECU ID & Odometer...";
        cmdQueue.offer(() -> {
            JSONObject out = new JSONObject();
            try {
                VehicleProfile target = ProfileRegistry.get(profileId);
                ensureConnectedForProfile(target);
                Map<String, String> info = target.readEcuInfo(activeTransport());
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
            } catch (Throwable t) {
                try {
                    out.put("ok", false);
                    out.put("message", "Error: " + t.getMessage());
                } catch (Exception ignored) {}
                currentConnectedProfileId = "";
            } finally {
                try {
                    if (mode == Mode.IDLE) {
                        ElmTransport tr = activeTransport();
                        ProfileRegistry.get(profileId).closeSession(tr);
                        currentConnectedProfileId = "";
                        tr.close();
                        statusText = "Stopped";
                        releaseWakeLock();
                        stopForeground(true);
                    }
                } catch (Throwable ignored) {}
                lastEcuInfo = out;
                commandStatus = "";
                commandBusy = false;
            }
        });
    }

    public void cancelActuatorTest() {
        cmdQueue.offer(() -> {
            int count = releaseAllActuatorsOnTransport(activeTransport(), "stopped", true);
            if (count == 0) {
                JSONObject out = new JSONObject();
                try {
                    out.put("ok", true);
                    out.put("ts", System.currentTimeMillis());
                    out.put("message", "All actuators already off.");
                } catch (Exception ignored) {}
                lastActuatorResult = out;
            }
            maybeIdleAfterActuatorsClear();
        });
    }

    private int releaseAllActuatorsOnTransport(ElmTransport tr, String reason, boolean emitResult) {
        List<ActiveActuator> copy;
        synchronized (actLock) {
            if (activeActuators.isEmpty()) return 0;
            copy = new ArrayList<>(activeActuators.values());
            activeActuators.clear();
        }
        StringBuilder names = new StringBuilder();
        for (ActiveActuator aa : copy) {
            try {
                ProfileRegistry.get(aa.profileId).stopActuator(tr, aa.spec);
            } catch (Throwable ignored) {}
            if (names.length() > 0) names.append(", ");
            names.append(aa.spec.label);
        }
        if (emitResult) {
            JSONObject out = new JSONObject();
            try {
                out.put("ok", true);
                out.put("ts", System.currentTimeMillis());
                out.put("message", names + " " + reason + " · returned to ECU");
            } catch (Exception ignored) {}
            lastActuatorResult = out;
        }
        return copy.size();
    }

    private void checkExpiredActuators(ElmTransport tr) {
        long now = System.currentTimeMillis();
        List<ActiveActuator> expired = null;
        synchronized (actLock) {
            if (activeActuators.isEmpty()) return;
            java.util.Iterator<java.util.Map.Entry<String, ActiveActuator>> it = activeActuators.entrySet().iterator();
            while (it.hasNext()) {
                ActiveActuator aa = it.next().getValue();
                if (now >= aa.endMs) {
                    if (expired == null) expired = new ArrayList<>();
                    expired.add(aa);
                    it.remove();
                }
            }
        }
        if (expired != null && !expired.isEmpty()) {
            StringBuilder names = new StringBuilder();
            for (ActiveActuator aa : expired) {
                try {
                    ProfileRegistry.get(aa.profileId).stopActuator(tr, aa.spec);
                } catch (Throwable ignored) {}
                long sec = Math.max(1, Math.round((now - aa.startMs) / 1000.0));
                if (names.length() > 0) names.append(", ");
                names.append(aa.spec.label).append(" finished (").append(sec).append("s)");
            }
            JSONObject out = new JSONObject();
            try {
                out.put("ok", true);
                out.put("ts", System.currentTimeMillis());
                out.put("message", names + " · returned to ECU");
            } catch (Exception ignored) {}
            lastActuatorResult = out;
            maybeIdleAfterActuatorsClear();
        }
    }

    private void maybeIdleAfterActuatorsClear() {
        boolean empty;
        synchronized (actLock) { empty = activeActuators.isEmpty(); }
        if (empty && autoKoeoFromActuator && mode == Mode.KOEO_READY && cmdQueue.isEmpty()) {
            autoKoeoFromActuator = false;
            mode = Mode.IDLE;
            try {
                if (!currentConnectedProfileId.isEmpty()) {
                    ProfileRegistry.get(currentConnectedProfileId).closeSession(activeTransport());
                    currentConnectedProfileId = "";
                }
                elm.close();
                kwpEsp.close();
            } catch (Throwable ignored) {}
            statusText = "Stopped";
            currentHz = 0;
            releaseWakeLock();
            stopForeground(true);
        }
    }

    public void triggerActuatorTest(final String profileId, final String actuatorId, final String label, final int durationSec) {
        final String baseId = (actuatorId != null && actuatorId.contains(":"))
                ? actuatorId.substring(0, actuatorId.indexOf(':'))
                : actuatorId;
        final String niceName = (label != null && !label.trim().isEmpty()) ? label.trim() : actuatorId;
        final boolean isInf = (durationSec == 0);
        final int safeSec = isInf ? 0 : Math.max(1, Math.min(600, durationSec));

        // Toggle behavior: if THIS actuator is already active, stop ONLY this one (others stay running!)
        boolean alreadyOn;
        synchronized (actLock) {
            alreadyOn = (baseId != null && activeActuators.containsKey(baseId));
        }
        if (alreadyOn) {
            cmdQueue.offer(() -> {
                ActiveActuator removed;
                synchronized (actLock) { removed = activeActuators.remove(baseId); }
                if (removed != null) {
                    try {
                        ProfileRegistry.get(removed.profileId).stopActuator(activeTransport(), removed.spec);
                    } catch (Throwable ignored) {}
                    long sec = Math.max(1, Math.round((System.currentTimeMillis() - removed.startMs) / 1000.0));
                    JSONObject out = new JSONObject();
                    try {
                        out.put("ok", true);
                        out.put("ts", System.currentTimeMillis());
                        out.put("actuator", baseId);
                        out.put("message", removed.spec.label + " stopped (" + sec + "s) · returned to ECU");
                    } catch (Exception ignored) {}
                    lastActuatorResult = out;
                }
                maybeIdleAfterActuatorsClear();
            });
            return;
        }

        final String durLbl = isInf ? "∞" : (safeSec + "s");
        ensureForeground("Actuator: " + niceName + " (" + durLbl + ")...");
        acquireWakeLock();
        pendingActuatorId = (baseId != null) ? baseId : "";
        commandBusy = true;
        commandStatus = "Connecting & activating " + niceName + "...";

        cmdQueue.offer(() -> {
            JSONObject out = new JSONObject();
            try {
                out.put("ts", System.currentTimeMillis());
                out.put("actuator", baseId);
                VehicleProfile target = ProfileRegistry.get(profileId);
                if (!target.supportsActuatorTests()) {
                    throw new java.io.IOException("Actuator tests not supported on " + target.getDisplayName());
                }
                VehicleProfile.ActuatorSpec spec = target.resolveActuator(actuatorId, safeSec);
                ensureConnectedForProfile(target);
                ElmTransport tr = activeTransport();

                // Countdown starts ONLY AFTER ECU confirms positive 70 <lid> reply!
                target.startActuator(tr, spec);
                long now = System.currentTimeMillis();
                ActiveActuator aa = new ActiveActuator(profileId, spec, now, now + spec.holdSec * 1000L);
                synchronized (actLock) {
                    // Remove any prior entry with the same LID
                    activeActuators.values().removeIf(old -> old.spec.lid.equals(spec.lid));
                    activeActuators.put(spec.baseId, aa);
                }
                if (mode == Mode.IDLE) {
                    autoKoeoFromActuator = true;
                    mode = Mode.KOEO_READY;
                    if (sessionStartMs == 0) sessionStartMs = now;
                }
                out.put("ok", true);
                out.put("message", spec.label + spec.extraNote + " active ("
                        + (spec.infinite ? "∞" : (spec.holdSec + "s")) + ") · tap again to stop");
            } catch (Throwable t) {
                String errMsg = t.getMessage() != null ? t.getMessage() : "Actuator test failed";
                TelemetryFrame lf = latestFrame;
                if (errMsg.startsWith("ECU rejected ") && lf != null && (System.currentTimeMillis() - lf.tsMs) < 5000) {
                    errMsg = errMsg + String.format(Locale.US, " [RPM:%d, ECT:%d°C]", Math.round(lf.rpm), lf.ectC);
                }
                try {
                    out.put("ok", false);
                    out.put("message", errMsg);
                } catch (Exception ignored) {}
                // Keep warm ECU session alive if ECU simply rejected with a KWP NRC!
                if (!errMsg.startsWith("ECU rejected ")) {
                    currentConnectedProfileId = "";
                    synchronized (actLock) { activeActuators.clear(); }
                }
            } finally {
                pendingActuatorId = "";
                lastActuatorResult = out;
                commandStatus = "";
                commandBusy = false;
            }
        });
    }

    private void publishLiveFrame(TelemetryFrame fr) {
        if (fr == null) return;
        fr.fuel = activeFuel;
        fr.injMs = TelemetryFrame.estimateInjMs(
                fr.loadPct, fr.stftPct, fr.ltftPct, fr.dfco, deadtimeMs, fullLoadMs);
        latestFrame = fr;
        synchronized (telLock) {
            long sq = ++telSeq;
            if (telHistory.size() >= MAX_TEL_HISTORY) telHistory.remove(0);
            int fc = (fr.fuel != null && fr.fuel.toUpperCase(Locale.US).contains("CNG")) ? 1 : 0;
            telHistory.add(new Object[]{sq, fr.tsMs, fc, fr.rawHex != null ? fr.rawHex : "", fr});
        }
        lastGoodFrameMs = fr.tsMs;
        stallAlertSent = false;
    }

    private void ensureConnectedForProfile(VehicleProfile target) throws Exception {
        if (isEspMode()) {
            if (elm.isConnected()) elm.close();
            if (TrwAbsCheryA21Profile.ID.equals(target.getId())) {
                throw new java.io.IOException("TRW ABS uses CAN 500k — switch adapter to Bluetooth ELM327 for ABS DTCs.");
            }
            if (!kwpEsp.isConnected()
                    || !espHost.equalsIgnoreCase(kwpEsp.getConfiguredHost())
                    || !espBaudPref.equalsIgnoreCase(kwpEsp.getBaudPref())) {
                statusText = "Connecting ESP-01S (" + espHost + ")...";
                kwpEsp.connectEsp(this, espHost, espBaudPref);
                currentConnectedProfileId = "";
            }
            if (!target.getId().equals(currentConnectedProfileId)) {
                statusText = "KWP FastInit (" + espBaudPref + ")...";
                target.initSession(kwpEsp);
                currentConnectedProfileId = target.getId();
                statusText = "Connected " + kwpEsp.getLinkBadge() + (kwpEsp.isFastTimingActive() ? " Fast" : "");
            }
            return;
        }

        if (kwpEsp.isConnected()) kwpEsp.close();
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
                // Prioritize user commands (Start/Stop/DTC/ABS/Info) immediately between frames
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

                ElmTransport tr = activeTransport();
                long loopStartMs = System.currentTimeMillis();

                // Auto-release any expired actuators cleanly without blocking polling!
                checkExpiredActuators(tr);
                if (mode == Mode.IDLE) continue;

                int actCnt;
                synchronized (actLock) { actCnt = activeActuators.size(); }
                String actBadge = (actCnt > 0) ? (" · ACT:" + actCnt) : "";

                if (m == Mode.KOEO_READY) {
                    // Keep ECU session warm with live 21 01 (~2-3 Hz) so Home & All Parameters update live AND actuators fire in <50ms!
                    try {
                        TelemetryFrame fr = prof.pollTelemetry(tr, sessionStartMs);
                        if (fr != null) {
                            publishLiveFrame(fr);
                            consecutiveErr = 0;
                            winCount++;
                            statusText = (isEspMode() ? (kwpEsp.getLinkBadge() + " · ") : "BT · ")
                                    + String.format(Locale.US, "Connected (%d RPM)%s", Math.round(fr.rpm), actBadge);
                        } else {
                            consecutiveErr++;
                        }
                    } catch (Throwable kaErr) {
                        consecutiveErr++;
                    }
                    // Sleep in 50ms slices so incoming actuator button presses in cmdQueue execute immediately!
                    for (int s = 0; s < 6 && mode == Mode.KOEO_READY && cmdQueue.isEmpty() && running; s++) {
                        Thread.sleep(50);
                    }
                } else if (m == Mode.CYL_BALANCE) {
                    if (!prof.supportsCylinderBalance()) {
                        statusText = prof.getDisplayName() + " does not support 21 02 Cylinder Balance";
                        mode = Mode.IDLE;
                        continue;
                    }
                    CylinderBalance cb = prof.pollCylinderBalance(tr);
                    if (cb != null) {
                        lastGoodFrameMs = cb.tsMs;
                        consecutiveErr = 0;

                        // On high-speed ESP-01S (~85 Hz), deduplicate unchanged consecutive strokes so
                        // we capture 100% lossless stroke-by-stroke firing without 4x duplicate bloat!
                        boolean dupStroke = false;
                        if (isEspMode() && cb.rawHex != null && cb.rawHex.length() >= 16) {
                            String tHex = cb.rawHex.substring(0, 16);
                            if (tHex.equals(lastBalTimingHex) && (cb.tsMs - lastBalEmitMs) < 140) {
                                dupStroke = true;
                            } else {
                                lastBalTimingHex = tHex;
                                lastBalEmitMs = cb.tsMs;
                            }
                        }

                        if (!dupStroke) {
                            winCount++;
                            synchronized (balLock) {
                                cb.seq = ++balSeq;
                                latestBalance = cb;
                                balFrames++;
                                if (balHistory.size() >= MAX_BAL_HISTORY) {
                                    balHistory.remove(0);
                                }
                                balHistory.add(cb);

                                int worstCyl = -1;
                                double worstPct = 0.0;
                                for (int i = 0; i < 4; i++) {
                                    balDevSum[i] += cb.devUs[i];
                                    if (cb.devUs[i] > balDevMax[i]) balDevMax[i] = cb.devUs[i];
                                    balPctSum[i] += cb.devPct[i];
                                    if (cb.devPct[i] > balPctMax[i]) balPctMax[i] = cb.devPct[i];
                                    if (cb.devPct[i] > 0.6) balMildCnt[i]++;
                                    if (cb.devPct[i] > 1.5) balMissCnt[i]++;
                                    if (cb.devPct[i] > worstPct) {
                                        worstPct = cb.devPct[i];
                                        worstCyl = i;
                                    }
                                }
                                if (worstCyl >= 0 && worstPct >= 1.2 && cb.approxRpm >= 450) {
                                    if (cb.tsMs - lastEventMs[worstCyl] >= 750) {
                                        lastEventMs[worstCyl] = cb.tsMs;
                                        int fol = FIRING_FOLLOWER[worstCyl];
                                        boolean carryOver = cb.devPct[fol] >= 0.30;
                                        try {
                                            JSONObject ev = new JSONObject();
                                            ev.put("seq", cb.seq);
                                            ev.put("ts", cb.tsMs);
                                            ev.put("cyl", worstCyl + 1);
                                            ev.put("pct", Math.round(worstPct * 100.0) / 100.0);
                                            ev.put("us", Math.round(cb.devUs[worstCyl]));
                                            ev.put("rpm", cb.approxRpm);
                                            ev.put("severity", worstPct >= 1.5 ? "MISS" : "DIP");
                                            ev.put("follower", carryOver ? (fol + 1) : 0);
                                            if (balEvents.size() >= MAX_BAL_EVENTS) balEvents.remove(0);
                                            balEvents.add(ev);
                                        } catch (Throwable ignored) {}
                                    }
                                }
                            }
                        }
                        String linkPrefix = isEspMode() ? (kwpEsp.getLinkBadge() + " · ") : "";
                        statusText = String.format(Locale.US, "%s21 02 Live (%.1f Hz | %d RPM)%s", linkPrefix, currentHz, cb.approxRpm, actBadge);
                    } else {
                        consecutiveErr++;
                    }
                } else {
                    TelemetryFrame fr = prof.pollTelemetry(tr, sessionStartMs);
                    if (fr != null) {
                        fr.fuel = activeFuel;
                        fr.injMs = TelemetryFrame.estimateInjMs(
                                fr.loadPct, fr.stftPct, fr.ltftPct, fr.dfco, deadtimeMs, fullLoadMs);
                        latestFrame = fr;
                        synchronized (telLock) {
                            long sq = ++telSeq;
                            if (telHistory.size() >= MAX_TEL_HISTORY) telHistory.remove(0);
                            int fc = (fr.fuel != null && fr.fuel.toUpperCase(Locale.US).contains("CNG")) ? 1 : 0;
                            telHistory.add(new Object[]{sq, fr.tsMs, fc, fr.rawHex != null ? fr.rawHex : "", fr});
                        }
                        lastGoodFrameMs = fr.tsMs;
                        stallAlertSent = false;
                        consecutiveErr = 0;
                        winCount++;
                        if (m == Mode.LOGGING) {
                            if (logWriter == null) openLogWriter();
                            if (logWriter != null) {
                                try {
                                    logWriter.writeFrame(fr);
                                    sessionSamples++;
                                } catch (Throwable ioErr) {
                                    lastError = "Disk write error: " + ioErr.getMessage();
                                }
                            }
                        }
                        updateLiveHeatmap(fr);
                        handleTts(fr);

                        long now = System.currentTimeMillis();
                        if (now - lastNotifMs > 1500) {
                            lastNotifMs = now;
                            String linkTag = isEspMode() ? (kwpEsp.getLinkBadge() + " ") : "";
                            String label = (m == Mode.LOGGING)
                                    ? String.format(Locale.US, "%sLOG #%d (%.1fHz) | %d RPM | STFT %+.1f%% | ECT %d°C",
                                    linkTag, sessionSamples, currentHz, Math.round(fr.rpm), fr.stftPct, fr.ectC)
                                    : String.format(Locale.US, "%sHUD (%.1fHz) | %d RPM | STFT %+.1f%% | O2 %.2fV",
                                    linkTag, currentHz, Math.round(fr.rpm), fr.stftPct, fr.o2V);
                            statusText = label;
                            updateNotification(label);
                        }

                        // Sensible rate cap on ESP-01S (default 20 Hz = 50ms) so CSVs stay compact & bus has headroom
                        if (isEspMode() && espLogMaxHz > 0) {
                            long minPeriodMs = Math.round(1000.0 / espLogMaxHz);
                            long elapsed = System.currentTimeMillis() - loopStartMs;
                            if (elapsed < minPeriodMs) {
                                Thread.sleep(minPeriodMs - elapsed);
                            }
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
                    // ECU cancels 30 xx overrides on KWP session drop (P3max), so clear local active state cleanly
                    synchronized (actLock) { activeActuators.clear(); }
                    statusText = "ECU drop — 6.2s P3max recovery...";
                    updateNotification("Recovering ECU session (6.2s pause)...");
                    boolean ok = false;
                    try {
                        ok = prof.recoverSession(tr);
                    } catch (Throwable t) {
                        lastError = t.getMessage();
                    }
                    if (ok) {
                        consecutiveErr = 0;
                        statusText = "Recovered ECU session!";
                    } else {
                        currentConnectedProfileId = "";
                        tr.close();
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
                activeTransport().close();
                checkStallAlert();
                try { Thread.sleep(2500); } catch (InterruptedException ie2) { if (!running) break; }
            }
        }
    }

    private void updateLiveHeatmap(TelemetryFrame fr) {
        synchronized (hmLock) {
            recentFrames.add(fr);
            if (recentFrames.size() > 6) recentFrames.remove(0);

            if (fr.ectC < minEctC || !fr.closedLoop || fr.dfco || fr.wot || fr.rpm < 550) return;
            if (excludeEvap && fr.evapFlow > 0) return;
            if (steadyOnly && !LogRepository.isSteadyState(recentFrames, recentFrames.size() - 1)) return;

            int rpmCol = LogRepository.findNearestRpmBin(fr.rpm);
            int mapRow = LogRepository.findNearestMapBin(fr.mapKpa);
            double injVal = TelemetryFrame.estimateInjMs(
                    fr.loadPct, fr.stftPct, fr.ltftPct, fr.dfco, deadtimeMs, fullLoadMs, untrimmedInj);
            int injRow = LogRepository.findNearestInjBin(injVal);
            double rkaAdj = includeRka ? TelemetryFrame.rkaTrimPct(fr.rka, fr.loadPct) : 0.0;
            double trim = fr.stftPct + fr.ltftPct + rkaAdj;

            liveHmFilteredSamples++;
            if (fr.rka < liveRkaMin) liveRkaMin = fr.rka;
            if (fr.rka > liveRkaMax) liveRkaMax = fr.rka;
            if (rpmCol >= 0 && mapRow >= 0 && liveMapTrims[mapRow][rpmCol].size() < 2000) {
                liveMapTrims[mapRow][rpmCol].add(trim);
                liveMapRkas[mapRow][rpmCol].add(fr.rka);
            }
            if (rpmCol >= 0 && injRow >= 0 && liveInjTrims[injRow][rpmCol].size() < 2000) {
                liveInjTrims[injRow][rpmCol].add(trim);
                liveInjRkas[injRow][rpmCol].add(fr.rka);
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
        try {
            logWriter = logRepo.openNewCrashSafeLog(activeCar, activeFuel, activeProfileId, activeNote);
            activeLogName = logWriter.getFile().getName();
        } catch (Throwable t) {
            lastError = "Cannot open log file: " + t.getMessage();
        }
    }

    private void closeLogWriter() {
        LogRepository.CrashSafeLogWriter w = logWriter;
        logWriter = null;
        if (w != null) w.close();
    }

    public JSONObject getSnapshotJson() {
        JSONObject j = new JSONObject();
        try {
            j.put("mode", mode.name());
            j.put("connected", activeTransport().isConnected());
            j.put("adapterType", activeAdapterType);
            j.put("espHost", espHost);
            j.put("espBaudPref", espBaudPref);
            j.put("espLogMaxHz", espLogMaxHz);
            j.put("espActiveBaud", kwpEsp.getActiveBaud());
            j.put("espLinkBadge", isEspMode() ? kwpEsp.getLinkBadge() : "BT ELM");
            j.put("espRssi", kwpEsp.getRssiDbm());
            j.put("espRttMs", Math.round(kwpEsp.getAvgRttMs() * 10.0) / 10.0);
            j.put("mac", activeMac);
            j.put("profileId", activeProfileId);
            j.put("car", activeCar);
            j.put("fuel", activeFuel);
            j.put("fuelSwitchMsg", lastFuelSwitchMsg);
            j.put("note", activeNote);
            j.put("status", statusText);
            j.put("error", lastError);
            j.put("hz", Math.round(currentHz * 10.0) / 10.0);
            j.put("samples", sessionSamples);
            j.put("activeLog", activeLogName);
            j.put("logDir", logRepo.getLogDir().getAbsolutePath());
            j.put("commandBusy", commandBusy);
            j.put("commandStatus", commandStatus);
            j.put("pendingActuatorId", pendingActuatorId);
            JSONArray actArr = new JSONArray();
            String firstId = "";
            boolean firstInf = false;
            long firstRem = 0;
            long nowMs = System.currentTimeMillis();
            synchronized (actLock) {
                for (ActiveActuator aa : activeActuators.values()) {
                    long rSec = Math.max(0, (aa.endMs - nowMs + 500) / 1000L);
                    if (firstId.isEmpty()) {
                        firstId = aa.spec.baseId;
                        firstInf = aa.spec.infinite;
                        firstRem = rSec;
                    }
                    JSONObject ao = new JSONObject();
                    ao.put("id", aa.spec.baseId);
                    ao.put("label", aa.spec.label);
                    ao.put("remainSec", rSec);
                    ao.put("infinite", aa.spec.infinite);
                    actArr.put(ao);
                }
            }
            j.put("actuatorActive", actArr.length() > 0);
            j.put("activeActuators", actArr);
            j.put("activeActuatorId", firstId);
            j.put("actuatorInfinite", firstInf);
            j.put("actuatorRemainSec", firstRem);
            j.put("ttsHud", ttsHudEnabled);
            j.put("ttsKnock", ttsKnockAlert);
            j.put("deadtimeMs", deadtimeMs);
            j.put("fullLoadMs", fullLoadMs);
            j.put("minEctC", minEctC);
            j.put("minN", minN);
            j.put("untrimmedInj", untrimmedInj);
            j.put("excludeEvap", excludeEvap);
            j.put("steadyOnly", steadyOnly);
            j.put("includeRka", includeRka);

            long ageMs = (lastGoodFrameMs > 0) ? Math.max(0, System.currentTimeMillis() - lastGoodFrameMs) : -1;
            j.put("ageSec", ageMs >= 0 ? Math.round(ageMs / 100.0) / 10.0 : -1);

            TelemetryFrame f = latestFrame;
            if (f != null) j.put("frame", f.toJson());

            CylinderBalance cb = latestBalance;
            if (cb != null) j.put("balance", cb.toJson());

            synchronized (balLock) {
                JSONObject bs = new JSONObject();
                bs.put("n", balFrames);
                bs.put("epoch", balResetEpoch);
                bs.put("latestSeq", balSeq);
                bs.put("eventCount", balEvents.size());
                JSONArray avg = new JSONArray(), mx = new JSONArray();
                JSONArray avgP = new JSONArray(), mxP = new JSONArray();
                JSONArray mild = new JSONArray(), miss = new JSONArray();
                for (int i = 0; i < 4; i++) {
                    avg.put(balFrames > 0 ? Math.round(balDevSum[i] / balFrames) : 0);
                    mx.put(Math.round(balDevMax[i]));
                    avgP.put(balFrames > 0 ? Math.round((balPctSum[i] / balFrames) * 100.0) / 100.0 : 0.0);
                    mxP.put(Math.round(balPctMax[i] * 100.0) / 100.0);
                    mild.put(balMildCnt[i]);
                    miss.put(balMissCnt[i]);
                }
                bs.put("avgUs", avg);
                bs.put("maxUs", mx);
                bs.put("avgPct", avgP);
                bs.put("maxPct", mxP);
                bs.put("mild", mild);
                bs.put("miss", miss);
                j.put("balanceStats", bs);
            }

            synchronized (hmLock) {
                j.put("liveHmSamples", liveHmFilteredSamples);
                j.put("liveRkaMin", liveRkaMin < 9999 ? liveRkaMin : 0);
                j.put("liveRkaMax", liveRkaMax > -9999 ? liveRkaMax : 0);
                j.put("liveHeatmap", LogRepository.statsGridToJson(liveMapTrims, liveMapRkas));
                j.put("liveOmegasHeatmap", LogRepository.statsGridToJson(liveInjTrims, liveInjRkas));
            }

            j.put("dtcResult", lastDtcResult);
            j.put("ecuInfo", lastEcuInfo);
            j.put("actuatorResult", lastActuatorResult);
        } catch (Throwable ignored) {}
        return j;
    }

    private void ensureForeground(String text) {
        try {
            Notification n = buildNotification(text);
            if (Build.VERSION.SDK_INT >= 29) {
                try {
                    java.lang.reflect.Method m = Service.class.getMethod("startForeground", int.class, Notification.class, int.class);
                    m.invoke(this, NOTIF_ID, n, 1);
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
