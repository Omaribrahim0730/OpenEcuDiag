package com.openecu.diag.ui;

import android.app.Activity;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.util.Log;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import com.openecu.diag.profiles.BoschMe797CheryA21Profile;
import com.openecu.diag.profiles.ProfileRegistry;
import com.openecu.diag.service.DiagForegroundService;
import com.openecu.diag.storage.LogRepository;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONObject;

public class MainActivity extends Activity {
    private static final String PREFS = "openecu_prefs";
    private WebView webView;
    private DiagForegroundService service;
    private boolean bound = false;
    private LogRepository fallbackRepo;

    private final ServiceConnection conn = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName name, IBinder binder) {
            service = ((DiagForegroundService.LocalBinder) binder).getService();
            bound = true;
            syncPrefsToService();
        }
        @Override
        public void onServiceDisconnected(ComponentName name) {
            bound = false;
            service = null;
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        fallbackRepo = new LogRepository(this);
        requestRuntimePermissions();

        Intent svcIntent = new Intent(this, DiagForegroundService.class);
        try { startService(svcIntent); } catch (Throwable ignored) {}
        bindService(svcIntent, conn, Context.BIND_AUTO_CREATE);

        webView = new WebView(this);
        webView.setBackgroundColor(0xFF0A0E14);
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setAllowFileAccess(true);
        ws.setBuiltInZoomControls(false);
        webView.setWebViewClient(new WebViewClient());
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage cm) {
                if (cm != null && cm.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                    Log.e("OpenEcuWeb", cm.message() + " @" + cm.lineNumber());
                }
                return super.onConsoleMessage(cm);
            }
        });
        webView.addJavascriptInterface(new Bridge(), "AndroidBridge");
        setContentView(webView);
        webView.loadUrl("file:///android_asset/www/index.html");
    }

    @Override
    public void onBackPressed() {
        if (webView != null) {
            webView.evaluateJavascript("(function(){return window.handleAndroidBack?window.handleAndroidBack():false;})()", val -> {
                if (!"true".equals(val)) {
                    if (bound && service != null) {
                        moveTaskToBack(true);
                    } else {
                        super.onBackPressed();
                    }
                }
            });
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        if (bound) {
            try { unbindService(conn); } catch (Throwable ignored) {}
            bound = false;
        }
        super.onDestroy();
    }

    private void requestRuntimePermissions() {
        if (Build.VERSION.SDK_INT < 23) return;
        List<String> req = new ArrayList<>();
        if (Build.VERSION.SDK_INT >= 31) {
            if (checkSelfPermission("android.permission.BLUETOOTH_CONNECT") != PackageManager.PERMISSION_GRANTED)
                req.add("android.permission.BLUETOOTH_CONNECT");
            if (checkSelfPermission("android.permission.BLUETOOTH_SCAN") != PackageManager.PERMISSION_GRANTED)
                req.add("android.permission.BLUETOOTH_SCAN");
        }
        if (Build.VERSION.SDK_INT >= 33) {
            if (checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED)
                req.add("android.permission.POST_NOTIFICATIONS");
        }
        if (!req.isEmpty()) {
            try { requestPermissions(req.toArray(new String[0]), 101); } catch (Throwable ignored) {}
        }
    }

    private void ensureServiceStartedForeground() {
        try {
            Intent svcIntent = new Intent(MainActivity.this, DiagForegroundService.class);
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(svcIntent);
            else startService(svcIntent);
        } catch (Throwable ignored) {}
    }

    private void syncPrefsToService() {
        if (!bound || service == null) return;
        SharedPreferences sp = getSharedPreferences(PREFS, MODE_PRIVATE);
        service.setConfig(
                sp.getString("mac", "00:1D:A5:08:B7:16"),
                sp.getString("profileId", BoschMe797CheryA21Profile.ID),
                sp.getString("car", "Car A"),
                sp.getString("fuel", "Petrol"),
                sp.getString("note", "")
        );
        service.setAdapterConfig(
                sp.getString("adapterType", "BT_ELM"),
                sp.getString("espHost", "192.168.4.1"),
                sp.getString("espBaudPref", "AUTO"),
                sp.getInt("espLogMaxHz", 20)
        );
        service.setTtsOptions(sp.getBoolean("ttsHud", false), sp.getBoolean("ttsKnock", true));
        service.setMapCalibration(
                sp.getFloat("deadtimeMs", 0.70f),
                sp.getFloat("fullLoadMs", 11.5f),
                sp.getInt("minEctC", 80)
        );
        service.setMapFilters(
                sp.getInt("minN", 5),
                sp.getBoolean("untrimmedInj", true),
                sp.getBoolean("excludeEvap", true),
                sp.getBoolean("steadyOnly", true),
                sp.getBoolean("includeRka", true)
        );
    }

    private LogRepository repo() {
        return (bound && service != null) ? service.getLogRepository() : fallbackRepo;
    }

    public class Bridge {
        @JavascriptInterface
        public String getState() {
            try {
                if (bound && service != null) return service.getSnapshotJson().toString();
                JSONObject j = new JSONObject();
                j.put("mode", "IDLE");
                j.put("status", "Service binding...");
                j.put("logDir", repo().getLogDir().getAbsolutePath());
                return j.toString();
            } catch (Throwable t) {
                return "{\"mode\":\"IDLE\",\"error\":\"" + esc(t.getMessage()) + "\"}";
            }
        }

        @JavascriptInterface
        public String getProfiles() {
            return ProfileRegistry.toJsonArray().toString();
        }

        @JavascriptInterface
        public String getPairedDevices() {
            JSONArray arr = new JSONArray();
            try {
                BluetoothManager bm = (BluetoothManager) getSystemService(Context.BLUETOOTH_SERVICE);
                BluetoothAdapter a = (bm != null) ? bm.getAdapter() : BluetoothAdapter.getDefaultAdapter();
                if (a != null) {
                    Set<BluetoothDevice> devs = a.getBondedDevices();
                    if (devs != null) {
                        for (BluetoothDevice d : devs) {
                            JSONObject o = new JSONObject();
                            o.put("name", d.getName() != null ? d.getName() : "Unknown");
                            o.put("mac", d.getAddress());
                            arr.put(o);
                        }
                    }
                }
            } catch (SecurityException se) {
                try {
                    JSONObject o = new JSONObject();
                    o.put("name", "Grant Bluetooth permission");
                    o.put("mac", "00:1D:A5:08:B7:16");
                    arr.put(o);
                } catch (Exception ignored) {}
            } catch (Throwable ignored) {}
            return arr.toString();
        }

        @JavascriptInterface
        public void saveConfig(String mac, String profileId, String car, String fuel, String note) {
            try {
                SharedPreferences.Editor ed = getSharedPreferences(PREFS, MODE_PRIVATE).edit();
                if (mac != null) ed.putString("mac", mac.trim());
                if (profileId != null) ed.putString("profileId", profileId.trim());
                if (car != null) ed.putString("car", car.trim());
                if (fuel != null) ed.putString("fuel", fuel.trim());
                if (note != null) ed.putString("note", note.trim());
                ed.apply();
                if (bound && service != null) service.setConfig(mac, profileId, car, fuel, note);
            } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public void saveAdapterConfig(String adapterType, String espHost, String espBaudPref, int espLogMaxHz) {
            try {
                String t = (adapterType != null && adapterType.trim().equalsIgnoreCase("ESP_WIFI")) ? "ESP_WIFI" : "BT_ELM";
                String h = (espHost != null && !espHost.trim().isEmpty()) ? espHost.trim() : "192.168.4.1";
                String b = (espBaudPref != null && !espBaudPref.trim().isEmpty()) ? espBaudPref.trim().toUpperCase() : "AUTO";
                int hz = (espLogMaxHz == 10 || espLogMaxHz == 20 || espLogMaxHz == 0) ? espLogMaxHz : 20;
                getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                        .putString("adapterType", t)
                        .putString("espHost", h)
                        .putString("espBaudPref", b)
                        .putInt("espLogMaxHz", hz)
                        .apply();
                if (bound && service != null) service.setAdapterConfig(t, h, b, hz);
            } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public void switchFuel(String fuel) {
            try {
                if (fuel == null || fuel.trim().isEmpty()) return;
                String clean = fuel.trim().equalsIgnoreCase("CNG") ? "CNG" : "Petrol";
                getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("fuel", clean).apply();
                if (bound && service != null) service.switchFuel(clean);
            } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public void setTts(boolean hudSpeak, boolean knockAlert) {
            try {
                getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                        .putBoolean("ttsHud", hudSpeak)
                        .putBoolean("ttsKnock", knockAlert).apply();
                if (bound && service != null) service.setTtsOptions(hudSpeak, knockAlert);
            } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public void setMapCalibration(double deadtimeMs, double fullLoadMs, int minEctC) {
            try {
                if (deadtimeMs < 0.10 || deadtimeMs > 2.50) deadtimeMs = 0.70;
                if (fullLoadMs < 3.0 || fullLoadMs > 30.0) fullLoadMs = 11.5;
                if (minEctC < 0 || minEctC > 115) minEctC = 80;
                getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                        .putFloat("deadtimeMs", (float) deadtimeMs)
                        .putFloat("fullLoadMs", (float) fullLoadMs)
                        .putInt("minEctC", minEctC)
                        .apply();
                if (bound && service != null) service.setMapCalibration(deadtimeMs, fullLoadMs, minEctC);
            } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public void setMapFilters(int minN, boolean untrimmedInj, boolean excludeEvap, boolean steadyOnly, boolean includeRka) {
            try {
                if (minN < 1 || minN > 50) minN = 5;
                getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                        .putInt("minN", minN)
                        .putBoolean("untrimmedInj", untrimmedInj)
                        .putBoolean("excludeEvap", excludeEvap)
                        .putBoolean("steadyOnly", steadyOnly)
                        .putBoolean("includeRka", includeRka)
                        .apply();
                if (bound && service != null) service.setMapFilters(minN, untrimmedInj, excludeEvap, steadyOnly, includeRka);
            } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public void setMode(String modeName) {
            try {
                if (!bound || service == null) return;
                syncPrefsToService();
                DiagForegroundService.Mode m = DiagForegroundService.Mode.valueOf(modeName);
                if (m != DiagForegroundService.Mode.IDLE) {
                    ensureServiceStartedForeground();
                }
                service.startMode(m);
            } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public void resetCylStats() {
            try { if (bound && service != null) service.resetCylinderBalanceStats(); } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public String getBalanceHistory(long afterSeq) {
            try {
                if (bound && service != null) return service.getBalanceHistorySince(afterSeq).toString();
            } catch (Throwable ignored) {}
            return "{\"epoch\":1,\"total\":0,\"latestSeq\":0,\"frames\":[],\"events\":[]}";
        }

        @JavascriptInterface
        public String saveBalanceCsv() {
            try {
                if (bound && service != null) return service.saveBalanceCsv();
            } catch (Throwable t) {
                return "Error: " + t.getMessage();
            }
            return "Error: Service not ready";
        }

        @JavascriptInterface
        public String listBalanceLogs() {
            try {
                return repo().listBalanceLogs().toString();
            } catch (Throwable ignored) {
                return "[]";
            }
        }

        @JavascriptInterface
        public String loadBalanceLog(String filename) {
            try {
                return repo().loadBalanceLog(filename).toString();
            } catch (Throwable t) {
                return "{\"error\":\"" + esc(t.getMessage()) + "\"}";
            }
        }

        @JavascriptInterface
        public boolean deleteBalanceLog(String filename) {
            try {
                return repo().deleteBalanceLog(filename);
            } catch (Throwable ignored) {
                return false;
            }
        }

        @JavascriptInterface
        public String getLiveTelemetry(long afterSeq) {
            try {
                if (bound && service != null) return service.getLiveTelemetrySince(afterSeq).toString();
            } catch (Throwable ignored) {}
            return "{\"epoch\":1,\"total\":0,\"latestSeq\":0,\"frames\":[]}";
        }

        @JavascriptInterface
        public void clearLiveTelemetry() {
            try { if (bound && service != null) service.clearTelemetryHistory(); } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public String loadLogSeries(String filename, int maxPts) {
            try {
                return repo().loadLogFramesCompact(filename, maxPts).toString();
            } catch (Throwable t) {
                return "{\"error\":\"" + esc(t.getMessage()) + "\"}";
            }
        }

        @JavascriptInterface
        public void resetLiveHeatmap() {
            try { if (bound && service != null) service.resetLiveHeatmap(); } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public void readDtcs(String profileId) {
            try {
                if (bound && service != null) {
                    syncPrefsToService();
                    ensureServiceStartedForeground();
                    service.triggerDtcAction(profileId, false);
                }
            } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public void clearDtcs(String profileId) {
            try {
                if (bound && service != null) {
                    syncPrefsToService();
                    ensureServiceStartedForeground();
                    service.triggerDtcAction(profileId, true);
                }
            } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public void readEcuInfo(String profileId) {
            try {
                if (bound && service != null) {
                    syncPrefsToService();
                    ensureServiceStartedForeground();
                    service.triggerReadEcuInfo(profileId);
                }
            } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public void runActuatorTest(String profileId, String actuatorId, String label, int durationSec) {
            try {
                if (bound && service != null) {
                    syncPrefsToService();
                    ensureServiceStartedForeground();
                    service.triggerActuatorTest(profileId, actuatorId, label, durationSec);
                }
            } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public void cancelActuatorTest() {
            try {
                if (bound && service != null) service.cancelActuatorTest();
            } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public String listLogs(String query, String fuelFilter) {
            try { return repo().listLogs(query, fuelFilter).toString(); } catch (Throwable t) { return "[]"; }
        }

        @JavascriptInterface
        public String analyzeLog(String filename) {
            SharedPreferences sp = getSharedPreferences(PREFS, MODE_PRIVATE);
            return analyzeLogWithOpts(
                    filename,
                    sp.getFloat("deadtimeMs", 0.70f),
                    sp.getFloat("fullLoadMs", 11.5f),
                    sp.getInt("minEctC", 80)
            );
        }

        @JavascriptInterface
        public String analyzeLogWithOpts(String filename, double deadtimeMs, double fullLoadMs, int minEctC) {
            return analyzeLogFull(filename, deadtimeMs, fullLoadMs, minEctC, "ALL");
        }

        @JavascriptInterface
        public String analyzeLogFull(String filename, double deadtimeMs, double fullLoadMs, int minEctC, String fuelSubset) {
            SharedPreferences sp = getSharedPreferences(PREFS, MODE_PRIVATE);
            return analyzeLogFiltered(filename, deadtimeMs, fullLoadMs, minEctC, fuelSubset,
                    sp.getBoolean("untrimmedInj", true),
                    sp.getBoolean("excludeEvap", true),
                    sp.getBoolean("steadyOnly", true),
                    sp.getBoolean("includeRka", true));
        }

        @JavascriptInterface
        public String analyzeLogFiltered(String filename, double deadtimeMs, double fullLoadMs, int minEctC,
                                         String fuelSubset, boolean untrimmedInj, boolean excludeEvap,
                                         boolean steadyOnly, boolean includeRka) {
            try {
                return repo().analyzeLog(filename, 500, deadtimeMs, fullLoadMs, minEctC, fuelSubset,
                        untrimmedInj, excludeEvap, steadyOnly, includeRka).toString();
            } catch (Throwable t) {
                return "{\"error\":\"" + esc(t.getMessage()) + "\"}";
            }
        }

        @JavascriptInterface
        public String renameTagLog(String filename, String newName, String car, String fuel, String note) {
            try { return repo().renameAndTagLog(filename, newName, car, fuel, note); } catch (Throwable t) { return "Error: " + t.getMessage(); }
        }

        @JavascriptInterface
        public boolean deleteLog(String filename) {
            try { return repo().deleteLog(filename); } catch (Throwable t) { return false; }
        }

        private String esc(String s) {
            return s == null ? "" : s.replace("\"", "'").replace("\n", " ");
        }
    }
}
