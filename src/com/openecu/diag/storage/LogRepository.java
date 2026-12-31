package com.openecu.diag.storage;

import android.content.Context;
import android.os.Environment;
import com.openecu.diag.model.CylinderBalance;
import com.openecu.diag.model.TelemetryFrame;
import com.openecu.diag.profiles.BoschMe797CheryA21Profile;
import com.openecu.diag.profiles.GenericObd2Profile;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.PrintWriter;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Crash-safe diagnostic log storage and analyzer in /storage/emulated/0/Documents/CheryA21_Logs/.
 *
 * Log Format v2 (crash-proof):
 *   # META {"date":"YYYY-MM-DD","startTime":"HH:mm:ss.SSS","car":...,"fuel":...,"profile":...}
 *   # DATE YYYY-MM-DD
 *   time,elapsed_s,raw_2101_hex
 *   20:41:02.318,0.000,00000000...
 *
 * Every line is written atomically as a single byte[] write + flush() + fd.sync() so an abrupt
 * app crash or Android kill never fades, truncates, or leaves corrupted half-lines on disk.
 * Fully backward-compatible with v1 logs (ts_ms,elapsed_s,raw_2101_hex).
 */
public class LogRepository {
    private static final String FOLDER_NAME = "CheryA21_Logs";
    private final Context ctx;
    private volatile File cachedLogDir = null;

    // Flipped Landi Renzo Omegas layout:
    //   X-axis (Columns, 12) = RPM centers
    //   Y-axis (Rows, 10)    = Petrol Inj Time (ms) centers OR MAP (kPa) centers
    public static final double[] RPM_CENTERS = {
        750, 1000, 1500, 2000, 2500, 3000, 3500, 4000, 4500, 5000, 5500, 6000
    };
    public static final double[] INJ_CENTERS = {
        2.0, 2.5, 3.0, 3.5, 4.5, 6.0, 8.0, 10.0, 12.0, 14.0
    };
    public static final double[] MAP_CENTERS = {
        25, 30, 35, 40, 50, 60, 70, 80, 90, 100
    };

    public LogRepository(Context ctx) {
        this.ctx = ctx.getApplicationContext();
    }

    public File getLogDir() {
        File cached = cachedLogDir;
        if (cached != null && cached.exists() && cached.isDirectory()) return cached;
        synchronized (this) {
            if (cachedLogDir != null && cachedLogDir.exists() && cachedLogDir.isDirectory()) return cachedLogDir;
            File pubDocs = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOCUMENTS);
            File target = new File(pubDocs, FOLDER_NAME);
            if (ensureWritableDir(target)) {
                cachedLogDir = target;
                return target;
            }
            File appDocs = ctx.getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS);
            File fallback = new File(appDocs != null ? appDocs : ctx.getFilesDir(), FOLDER_NAME);
            ensureWritableDir(fallback);
            cachedLogDir = fallback;
            return fallback;
        }
    }

    private boolean ensureWritableDir(File dir) {
        try {
            if (!dir.exists() && !dir.mkdirs()) return false;
            File probe = new File(dir, ".write_test");
            try (FileOutputStream fos = new FileOutputStream(probe)) {
                fos.write(1);
            }
            probe.delete();
            return true;
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * Crash-safe atomic line writer with non-blocking async I/O thread so Android FUSE fsync
     * never stalls the ELM327 polling loop. Writes & flushes every frame immediately and fsyncs
     * every 1s (plus immediately on headers, # FUEL markers, and close()).
     */
    public static class CrashSafeLogWriter {
        private final File file;
        private FileOutputStream fos;
        private final SimpleDateFormat timeFmt = new SimpleDateFormat("HH:mm:ss.SSS", Locale.US);
        private final java.util.concurrent.ExecutorService writerExec =
                java.util.concurrent.Executors.newSingleThreadExecutor(r -> {
                    Thread t = new Thread(r, "OpenEcu-LogWriter");
                    t.setDaemon(true);
                    return t;
                });
        private volatile boolean closed = false;
        private long lastSyncMs = 0;

        public CrashSafeLogWriter(File file) throws IOException {
            this.file = file;
            this.fos = new FileOutputStream(file, true);
            this.lastSyncMs = System.currentTimeMillis();
        }

        public File getFile() { return file; }

        private void writeInternal(String line, boolean forceSync) throws IOException {
            if (fos == null) return;
            byte[] data = (line + "\n").getBytes(StandardCharsets.UTF_8);
            fos.write(data);
            fos.flush();
            long now = System.currentTimeMillis();
            if (forceSync || (now - lastSyncMs >= 1000)) {
                lastSyncMs = now;
                try { fos.getFD().sync(); } catch (Throwable ignored) {}
            }
        }

        public synchronized void writeRawLine(String line) throws IOException {
            if (closed || fos == null) return;
            writeInternal(line, true);
        }

        private String fmtTime(long tsMs) {
            synchronized (timeFmt) {
                return timeFmt.format(new Date(tsMs));
            }
        }

        public void writeFuelMarker(long tsMs, String fuel) throws IOException {
            if (closed || fuel == null) return;
            final String line = "# FUEL " + fmtTime(tsMs) + " " + fuel.trim();
            writerExec.execute(() -> {
                synchronized (CrashSafeLogWriter.this) {
                    if (closed) return;
                    try { writeInternal(line, true); } catch (Throwable ignored) {}
                }
            });
        }

        public void writeFrame(TelemetryFrame f) throws IOException {
            if (closed || f == null) return;
            final String hhmmss = fmtTime(f.tsMs);
            final String line;
            if (f.rawHex != null && f.rawHex.length() >= 212) {
                line = String.format(Locale.US, "%s,%.3f,%s", hhmmss, f.elapsedSec, f.rawHex);
            } else {
                line = String.format(Locale.US,
                        "%s,%.3f,%.1f,%d,%.1f,%d,%d,%d,%.2f,%.2f,%d,%.2f,%.1f,%.1f,%d,%d,%.2f,%.2f,%.2f,%.2f,%d,%d",
                        hhmmss, f.elapsedSec, f.rpm, f.mapKpa, f.mafKgh, f.loadPct, f.ectC, f.iatC,
                        f.stftPct, f.ltftPct, f.rka, f.o2V, f.ignDeg, f.tpsPct, f.vssKmh, f.evapFlow,
                        f.krDeg[0], f.krDeg[1], f.krDeg[2], f.krDeg[3], f.closedLoop ? 1 : 0, f.fanOn ? 1 : 0);
            }
            writerExec.execute(() -> {
                synchronized (CrashSafeLogWriter.this) {
                    if (closed) return;
                    try { writeInternal(line, false); } catch (Throwable ignored) {}
                }
            });
        }

        public void close() {
            if (closed) return;
            writerExec.shutdown();
            try { writerExec.awaitTermination(2500, java.util.concurrent.TimeUnit.MILLISECONDS); }
            catch (InterruptedException ignored) {}
            synchronized (this) {
                closed = true;
                if (fos != null) {
                    try { fos.flush(); } catch (Throwable ignored) {}
                    try { fos.getFD().sync(); } catch (Throwable ignored) {}
                    try { fos.close(); } catch (Throwable ignored) {}
                    fos = null;
                }
            }
        }
    }

    public CrashSafeLogWriter openNewCrashSafeLog(String car, String fuel, String profileId, String note) throws IOException {
        File dir = getLogDir();
        Date now = new Date();
        String stamp = new SimpleDateFormat("yyyy-MM-dd_HH-mm-ss", Locale.US).format(now);
        String dateStr = new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(now);
        String timeStr = new SimpleDateFormat("HH:mm:ss.SSS", Locale.US).format(now);
        String safeCar = sanitize(car == null || car.isEmpty() ? "CarA" : car);
        String safeFuel = sanitize(fuel == null || fuel.isEmpty() ? "Petrol" : fuel);
        File f = new File(dir, stamp + "_" + safeCar + "_" + safeFuel + ".csv");

        CrashSafeLogWriter w = new CrashSafeLogWriter(f);
        try {
            JSONObject meta = new JSONObject();
            meta.put("car", car != null ? car : "Car A");
            meta.put("fuel", fuel != null ? fuel : "Petrol");
            meta.put("profile", profileId != null ? profileId : BoschMe797CheryA21Profile.ID);
            meta.put("note", note != null ? note : "");
            meta.put("date", dateStr);
            meta.put("startTime", timeStr);
            meta.put("createdMs", now.getTime());
            meta.put("format", "v2");
            w.writeRawLine("# META " + meta.toString());
            w.writeRawLine("# DATE " + dateStr);
            w.writeRawLine("# FUEL " + timeStr + " " + (fuel != null && !fuel.isEmpty() ? fuel : "Petrol"));
            if (BoschMe797CheryA21Profile.ID.equals(profileId)) {
                w.writeRawLine("time,elapsed_s,raw_2101_hex");
            } else {
                w.writeRawLine("time,elapsed_s,rpm,map,maf,load,ect,iat,stft,ltft,rka,o2,ign,tps,vss,evap,kr1,kr2,kr3,kr4,cl,fan");
            }
        } catch (Throwable t) {
            w.close();
            throw new IOException("Header write failed: " + t.getMessage(), t);
        }
        return w;
    }

    /**
     * Dedicated directory for 21 02 Cylinder Balance logs: CheryA21_Logs/2102/
     * Automatically migrates any legacy *_2102.csv files from root CheryA21_Logs/ so 2101 and 2102 stay cleanly separated.
     */
    public File getBalanceLogDir() {
        File dir = new File(getLogDir(), "2102");
        ensureWritableDir(dir);
        migrateLegacyBalanceLogs(dir);
        return dir;
    }

    private boolean isBalanceFile(File f, JSONObject meta) {
        if (f == null) return false;
        String lo = f.getName().toLowerCase(Locale.US);
        if (lo.endsWith("_2102.csv") || lo.contains("2102_balance")) return true;
        return meta != null && "2102_balance".equalsIgnoreCase(meta.optString("type", ""));
    }

    private synchronized void migrateLegacyBalanceLogs(File balDir) {
        try {
            File root = getLogDir();
            if (root == null || balDir == null || !balDir.exists()) return;
            File[] files = root.listFiles((d, name) -> name.toLowerCase(Locale.US).endsWith(".csv"));
            if (files == null) return;
            for (File f : files) {
                JSONObject meta = null;
                boolean match = f.getName().toLowerCase(Locale.US).endsWith("_2102.csv");
                if (!match) {
                    meta = readMeta(f);
                    match = isBalanceFile(f, meta);
                }
                if (!match) continue;
                File dst = new File(balDir, f.getName());
                if (dst.exists()) continue;
                if (!f.renameTo(dst)) {
                    // Fallback copy + delete across storage boundaries if needed
                    try (FileInputStream fis = new FileInputStream(f);
                         FileOutputStream fos = new FileOutputStream(dst)) {
                        byte[] buf = new byte[8192];
                        int n;
                        while ((n = fis.read(buf)) > 0) fos.write(buf, 0, n);
                        fos.flush();
                    }
                    if (dst.exists() && dst.length() == f.length()) {
                        f.delete();
                    }
                }
            }
        } catch (Throwable ignored) {}
    }

    /**
     * Export captured 21 02 Cylinder Balance history to a crash-safe CSV in CheryA21_Logs/2102/.
     */
    public String saveBalanceCsv(List<CylinderBalance> frames, String car, String fuel, String note) {
        if (frames == null || frames.isEmpty()) return "Error: No 21 02 frames captured yet";
        try {
            File dir = getBalanceLogDir();
            Date now = new Date();
            String stamp = new SimpleDateFormat("yyyy-MM-dd_HH-mm-ss", Locale.US).format(now);
            String dateStr = new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(now);
            String timeStr = new SimpleDateFormat("HH:mm:ss.SSS", Locale.US).format(now);
            String safeCar = sanitize(car == null || car.isEmpty() ? "CarA" : car);
            String safeFuel = sanitize(fuel == null || fuel.isEmpty() ? "Petrol" : fuel);
            File f = new File(dir, stamp + "_" + safeCar + "_" + safeFuel + "_2102.csv");

            SimpleDateFormat tf = new SimpleDateFormat("HH:mm:ss.SSS", Locale.US);
            long t0 = frames.get(0).tsMs;
            try (FileOutputStream fos = new FileOutputStream(f, false);
                 PrintWriter pw = new PrintWriter(new OutputStreamWriter(fos, StandardCharsets.UTF_8))) {
                JSONObject meta = new JSONObject();
                meta.put("car", car != null ? car : "Car A");
                meta.put("fuel", fuel != null ? fuel : "Petrol");
                meta.put("type", "2102_balance");
                meta.put("note", note != null ? note : "");
                meta.put("date", dateStr);
                meta.put("startTime", timeStr);
                meta.put("frames", frames.size());
                pw.println("# META " + meta.toString());
                pw.println("# DATE " + dateStr);
                pw.println("time,elapsed_s,rpm,mean_us,c1_us,c2_us,c3_us,c4_us,c1_pct,c2_pct,c3_pct,c4_pct,raw_2102_hex");
                for (CylinderBalance cb : frames) {
                    double el = Math.max(0.0, (cb.tsMs - t0) / 1000.0);
                    pw.printf(Locale.US, "%s,%.3f,%d,%d,%d,%d,%d,%d,%.2f,%.2f,%.2f,%.2f,%s%n",
                            tf.format(new Date(cb.tsMs)), el, cb.approxRpm, Math.round(cb.meanUs),
                            cb.cylUs[0], cb.cylUs[1], cb.cylUs[2], cb.cylUs[3],
                            cb.devPct[0], cb.devPct[1], cb.devPct[2], cb.devPct[3],
                            cb.rawHex != null ? cb.rawHex : "");
                }
                pw.flush();
                try { fos.getFD().sync(); } catch (Throwable ignored) {}
            }
            return "OK:2102/" + f.getName();
        } catch (Throwable t) {
            return "Error: " + t.getMessage();
        }
    }

    public JSONArray listBalanceLogs() {
        JSONArray arr = new JSONArray();
        File dir = getBalanceLogDir();
        File[] files = dir.listFiles((d, name) -> name.toLowerCase(Locale.US).endsWith(".csv"));
        if (files == null) return arr;
        Arrays.sort(files, (a, b) -> Long.compare(b.lastModified(), a.lastModified()));
        for (File f : files) {
            try {
                JSONObject meta = readMeta(f);
                JSONObject item = new JSONObject();
                String name = f.getName();
                item.put("name", name);
                item.put("path", f.getAbsolutePath());
                item.put("sizeKb", Math.round((f.length() / 1024.0) * 10.0) / 10.0);
                item.put("modified", f.lastModified());
                item.put("car", meta.optString("car", guessCarFromName(name)));
                item.put("fuel", meta.optString("fuel", guessFuelFromName(name)));
                item.put("date", meta.optString("date", ""));
                item.put("frames", meta.optInt("frames", 0));
                item.put("note", meta.optString("note", ""));
                arr.put(item);
            } catch (Throwable ignored) {}
        }
        return arr;
    }

    public boolean deleteBalanceLog(String filename) {
        if (filename == null || filename.contains("/") || filename.contains("..")) return false;
        File f = new File(getBalanceLogDir(), filename);
        return f.exists() && f.delete();
    }

    /**
     * Load a saved 21 02 Cylinder Balance CSV from CheryA21_Logs/2102/ into oscilloscope frames,
     * summary stats (filtered to running 4-cyl frames so crank spikes don't skew Avg/Peak),
     * and firing-order 1-3-4-2 misfire events.
     */
    public JSONObject loadBalanceLog(String filename) {
        JSONObject out = new JSONObject();
        try {
            if (filename == null || filename.contains("/") || filename.contains("..")) {
                out.put("error", "Invalid filename");
                return out;
            }
            File f = new File(getBalanceLogDir(), filename);
            if (!f.exists()) {
                out.put("error", "21 02 log not found: " + filename);
                return out;
            }
            JSONObject meta = readMeta(f);
            String dateStr = meta.optString("date", "");
            long baseDayMs = 0;
            if (!dateStr.isEmpty()) {
                try {
                    SimpleDateFormat df = new SimpleDateFormat("yyyy-MM-dd", Locale.US);
                    Date d = df.parse(dateStr);
                    if (d != null) baseDayMs = d.getTime();
                } catch (Throwable ignored) {}
            }
            if (baseDayMs == 0) {
                baseDayMs = f.lastModified() - (f.lastModified() % 86400000L);
            }

            final int[] FIRING_FOLLOWER = {2, 0, 3, 1};
            JSONArray framesArr = new JSONArray();
            List<JSONObject> evList = new ArrayList<>();
            long[] lastEvMs = new long[4];
            double[] devSum = new double[4], devMax = new double[4];
            double[] pctSum = new double[4], pctMax = new double[4];
            int[] mild = new int[4], miss = new int[4];
            int statN = 0;
            long seq = 0;
            long dayOffsetMs = 0;
            long prevToddMs = -1;
            CylinderBalance lastValid = null;

            try (BufferedReader br = new BufferedReader(new InputStreamReader(new FileInputStream(f), StandardCharsets.UTF_8))) {
                String line;
                while ((line = br.readLine()) != null) {
                    String s = line.trim();
                    if (s.isEmpty() || s.startsWith("#") || s.startsWith("time,")) continue;
                    String[] p = s.split(",");
                    if (p.length < 12) continue;
                    try {
                        CylinderBalance cb = new CylinderBalance();
                        cb.seq = ++seq;
                        long todMs = parseTimeOfDayMs(p[0].trim());
                        if (todMs >= 0) {
                            if (prevToddMs >= 0 && todMs < prevToddMs - 43200000L) dayOffsetMs += 86400000L;
                            prevToddMs = todMs;
                            cb.tsMs = baseDayMs + dayOffsetMs + todMs;
                        } else {
                            double el = Double.parseDouble(p[1].trim());
                            cb.tsMs = baseDayMs + Math.round(el * 1000.0);
                        }
                        cb.approxRpm = (int) Math.round(Double.parseDouble(p[2].trim()));
                        cb.meanUs = Double.parseDouble(p[3].trim());
                        for (int i = 0; i < 4; i++) {
                            cb.cylUs[i] = (int) Math.round(Double.parseDouble(p[4 + i].trim()));
                            cb.devUs[i] = cb.cylUs[i] - cb.meanUs;
                            cb.devPct[i] = Double.parseDouble(p[8 + i].trim());
                        }
                        if (p.length > 12) cb.rawHex = p[12].trim();

                        // Skip pure KOEO 0-RPM rows before engine starts so graph/stats stay crisp
                        boolean validRunning = (cb.approxRpm >= 450
                                && cb.cylUs[0] > 1000 && cb.cylUs[1] > 1000
                                && cb.cylUs[2] > 1000 && cb.cylUs[3] > 1000);
                        if (!validRunning) continue;

                        // Filter out single initial crank-sync glitch (>40% deviation) from stats/graph skew
                        boolean crankGlitch = false;
                        for (int i = 0; i < 4; i++) {
                            if (Math.abs(cb.devPct[i]) > 40.0) { crankGlitch = true; break; }
                        }
                        if (crankGlitch) continue;

                        framesArr.put(cb.toCompactArray());
                        lastValid = cb;
                        statN++;

                        int worstCyl = -1;
                        double worstPct = 0.0;
                        for (int i = 0; i < 4; i++) {
                            devSum[i] += cb.devUs[i];
                            if (cb.devUs[i] > devMax[i]) devMax[i] = cb.devUs[i];
                            pctSum[i] += cb.devPct[i];
                            if (cb.devPct[i] > pctMax[i]) pctMax[i] = cb.devPct[i];
                            if (cb.devPct[i] > 0.6) mild[i]++;
                            if (cb.devPct[i] > 1.5) miss[i]++;
                            if (cb.devPct[i] > worstPct) { worstPct = cb.devPct[i]; worstCyl = i; }
                        }
                        if (worstCyl >= 0 && worstPct >= 1.2) {
                            if (cb.tsMs - lastEvMs[worstCyl] >= 750) {
                                lastEvMs[worstCyl] = cb.tsMs;
                                int fol = FIRING_FOLLOWER[worstCyl];
                                boolean carryOver = cb.devPct[fol] >= 0.30;
                                JSONObject ev = new JSONObject();
                                ev.put("seq", cb.seq);
                                ev.put("ts", cb.tsMs);
                                ev.put("cyl", worstCyl + 1);
                                ev.put("pct", Math.round(worstPct * 100.0) / 100.0);
                                ev.put("us", Math.round(cb.devUs[worstCyl]));
                                ev.put("rpm", cb.approxRpm);
                                ev.put("severity", worstPct >= 1.5 ? "MISS" : "DIP");
                                ev.put("follower", carryOver ? (fol + 1) : 0);
                                evList.add(ev);
                            }
                        }
                    } catch (Throwable ignored) {}
                }
            }

            JSONObject stats = new JSONObject();
            stats.put("n", statN);
            stats.put("eventCount", evList.size());
            JSONArray avgU = new JSONArray(), mxU = new JSONArray();
            JSONArray avgP = new JSONArray(), mxP = new JSONArray();
            JSONArray mlA = new JSONArray(), msA = new JSONArray();
            for (int i = 0; i < 4; i++) {
                avgU.put(statN > 0 ? Math.round(devSum[i] / statN) : 0);
                mxU.put(Math.round(devMax[i]));
                avgP.put(statN > 0 ? Math.round((pctSum[i] / statN) * 100.0) / 100.0 : 0.0);
                mxP.put(Math.round(pctMax[i] * 100.0) / 100.0);
                mlA.put(mild[i]);
                msA.put(miss[i]);
            }
            stats.put("avgUs", avgU);
            stats.put("maxUs", mxU);
            stats.put("avgPct", avgP);
            stats.put("maxPct", mxP);
            stats.put("mild", mlA);
            stats.put("miss", msA);

            // Sort events strongest-first or newest-first (newest-first matching Live, capped to 80)
            JSONArray evArr = new JSONArray();
            for (int i = evList.size() - 1; i >= Math.max(0, evList.size() - 80); i--) {
                evArr.put(evList.get(i));
            }

            out.put("ok", true);
            out.put("name", filename);
            out.put("meta", meta);
            out.put("total", statN);
            out.put("frames", framesArr);
            out.put("events", evArr);
            out.put("stats", stats);
            if (lastValid != null) out.put("latest", lastValid.toJson());
            return out;
        } catch (Throwable t) {
            try { out.put("error", "Load error: " + t.getMessage()); } catch (Exception ignored) {}
            return out;
        }
    }

    private static long parseTimeOfDayMs(String s) {
        if (s == null || !s.contains(":")) return -1;
        try {
            String[] p = s.split(":");
            if (p.length < 3) return -1;
            int hh = Integer.parseInt(p[0]);
            int mm = Integer.parseInt(p[1]);
            double ss = Double.parseDouble(p[2]);
            return Math.round((hh * 3600.0 + mm * 60.0 + ss) * 1000.0);
        } catch (Throwable t) {
            return -1;
        }
    }

    public JSONArray listLogs(String query, String fuelFilter) {
        JSONArray arr = new JSONArray();
        // Ensure legacy *_2102.csv files are cleanly separated into CheryA21_Logs/2102/
        getBalanceLogDir();
        File dir = getLogDir();
        File[] files = dir.listFiles((d, name) -> name.toLowerCase(Locale.US).endsWith(".csv"));
        if (files == null) return arr;

        Arrays.sort(files, new Comparator<File>() {
            @Override public int compare(File a, File b) {
                return Long.compare(b.lastModified(), a.lastModified());
            }
        });

        String q = (query == null) ? "" : query.trim().toLowerCase(Locale.US);
        String ff = (fuelFilter == null) ? "ALL" : fuelFilter.trim().toUpperCase(Locale.US);

        for (File f : files) {
            try {
                JSONObject meta = readMeta(f);
                if (isBalanceFile(f, meta)) continue; // Keep 21 02 files strictly in Cyl 2102 tab!
                String name = f.getName();
                String car = meta.optString("car", guessCarFromName(name));
                String fuel = meta.optString("fuel", guessFuelFromName(name));
                String note = meta.optString("note", "");
                String profile = meta.optString("profile", BoschMe797CheryA21Profile.ID);

                if (!"ALL".equals(ff) && !fuel.toUpperCase(Locale.US).contains(ff)) continue;
                if (!q.isEmpty()) {
                    String hay = (name + " " + car + " " + fuel + " " + note + " " + profile).toLowerCase(Locale.US);
                    if (!hay.contains(q)) continue;
                }

                JSONObject item = new JSONObject();
                item.put("name", name);
                item.put("path", f.getAbsolutePath());
                item.put("sizeKb", Math.round(f.length() / 102.4) / 10.0);
                item.put("modifiedMs", f.lastModified());
                item.put("car", car);
                item.put("fuel", fuel);
                item.put("note", note);
                item.put("profile", profile);
                arr.put(item);
            } catch (Throwable ignored) {}
        }
        return arr;
    }

    public boolean deleteLog(String filename) {
        File f = safeResolve(filename);
        return f != null && f.exists() && f.delete();
    }

    public String renameAndTagLog(String filename, String newName, String car, String fuel, String note) {
        File f = safeResolve(filename);
        if (f == null || !f.exists()) return "File not found";
        try {
            File target = f;
            if (newName != null && !newName.trim().isEmpty()) {
                String clean = sanitize(newName.trim());
                if (!clean.toLowerCase(Locale.US).endsWith(".csv")) clean += ".csv";
                File cand = new File(getLogDir(), clean);
                if (!cand.equals(f) && !cand.exists()) {
                    if (f.renameTo(cand)) target = cand;
                }
            }
            JSONObject meta = readMeta(target);
            if (car != null && !car.isEmpty()) meta.put("car", car);
            if (fuel != null && !fuel.isEmpty()) meta.put("fuel", fuel);
            if (note != null) meta.put("note", note);
            File tmp = new File(target.getParentFile(), target.getName() + ".tmp");
            try (BufferedReader br = new BufferedReader(new InputStreamReader(new FileInputStream(target), StandardCharsets.UTF_8));
                 FileOutputStream fos = new FileOutputStream(tmp);
                 PrintWriter pw = new PrintWriter(new OutputStreamWriter(fos, StandardCharsets.UTF_8))) {
                pw.println("# META " + meta.toString());
                String line;
                boolean first = true;
                while ((line = br.readLine()) != null) {
                    if (first && line.startsWith("# META ")) {
                        first = false;
                        continue;
                    }
                    first = false;
                    pw.println(line);
                }
                pw.flush();
                try { fos.getFD().sync(); } catch (Throwable ignored) {}
            }
            if (tmp.exists() && tmp.length() > 0) {
                File bak = new File(target.getParentFile(), target.getName() + ".bak");
                if (bak.exists()) bak.delete();
                if (target.renameTo(bak)) {
                    if (tmp.renameTo(target)) {
                        bak.delete();
                        return "OK:" + target.getName();
                    } else {
                        bak.renameTo(target);
                    }
                }
            }
            if (tmp.exists()) tmp.delete();
            return "Failed to save metadata safely";
        } catch (Throwable t) {
            return "Error: " + t.getMessage();
        }
    }

    public static int findNearestRpmBin(double rpm) {
        if (rpm < 550) return -1;
        return findNearestCenter(rpm, RPM_CENTERS);
    }

    public static int findNearestInjBin(double injMs) {
        if (injMs < 1.2) return -1;
        return findNearestCenter(injMs, INJ_CENTERS);
    }

    public static int findNearestMapBin(double mapKpa) {
        if (mapKpa < 18) return -1;
        return findNearestCenter(mapKpa, MAP_CENTERS);
    }

    private static int findNearestCenter(double val, double[] centers) {
        int best = 0;
        double bestDist = Math.abs(val - centers[0]);
        for (int i = 1; i < centers.length; i++) {
            double d = Math.abs(val - centers[i]);
            if (d < bestDist) { bestDist = d; best = i; }
        }
        return best;
    }

    public JSONObject analyzeLog(String filename, int maxChartPts) {
        return analyzeLog(filename, maxChartPts, 0.70, 11.5, 80, "ALL", true, true, true, true);
    }

    public JSONObject analyzeLog(String filename, int maxChartPts, double deadtimeMs, double fullLoadMs, int minEctC) {
        return analyzeLog(filename, maxChartPts, deadtimeMs, fullLoadMs, minEctC, "ALL", true, true, true, true);
    }

    public JSONObject analyzeLog(String filename, int maxChartPts, double deadtimeMs, double fullLoadMs, int minEctC, String fuelSubset) {
        return analyzeLog(filename, maxChartPts, deadtimeMs, fullLoadMs, minEctC, fuelSubset, true, true, true, true);
    }

    public JSONObject analyzeLog(String filename, int maxChartPts, double deadtimeMs, double fullLoadMs,
                                 int minEctC, String fuelSubset, boolean untrimmedInj, boolean excludeEvap, boolean steadyOnly) {
        return analyzeLog(filename, maxChartPts, deadtimeMs, fullLoadMs, minEctC, fuelSubset, untrimmedInj, excludeEvap, steadyOnly, true);
    }

    /**
     * Tight 4-stage steady-state filter over a 5-frame (~1.4s) sliding window:
     *  1. Cooldown: all 5 frames [i-4..i] must be closed-loop, non-DFCO, non-WOT, non-TipIn.
     *  2. Stability: over [i-3..i] (~1.1s), Load span <= 4%, MAP span <= 4 kPa, TPS span <= 3.5%.
     *  3. Smooth RPM: allows smooth pulls (|dRPM| <= 260) while rejecting gear shifts/jerks (|d2RPM| <= 120).
     *  4. Decel rejection: rejects closed-throttle trailing decel above 1100 RPM (TPS < 2.5% or MAP <= 24 kPa).
     */
    public static boolean isSteadyState(List<TelemetryFrame> frames, int idx) {
        if (idx < 4 || idx >= frames.size()) return false;
        TelemetryFrame f = frames.get(idx);
        for (int k = idx - 4; k <= idx; k++) {
            TelemetryFrame x = frames.get(k);
            if (!x.closedLoop || x.dfco || x.wot || x.tipIn) return false;
        }
        int minLoad = 999, maxLoad = -999, minMap = 999, maxMap = -999;
        double minTps = 999, maxTps = -999;
        for (int k = idx - 3; k <= idx; k++) {
            TelemetryFrame x = frames.get(k);
            if (x.loadPct < minLoad) minLoad = x.loadPct;
            if (x.loadPct > maxLoad) maxLoad = x.loadPct;
            if (x.mapKpa < minMap) minMap = x.mapKpa;
            if (x.mapKpa > maxMap) maxMap = x.mapKpa;
            if (x.tpsPct < minTps) minTps = x.tpsPct;
            if (x.tpsPct > maxTps) maxTps = x.tpsPct;
        }
        if (maxLoad - minLoad > 4) return false;
        if (maxMap - minMap > 4) return false;
        if (maxTps - minTps > 3.5) return false;

        double dr1 = f.rpm - frames.get(idx - 1).rpm;
        double dr2 = frames.get(idx - 1).rpm - frames.get(idx - 2).rpm;
        if (Math.abs(dr1) > 260.0 || Math.abs(dr1 - dr2) > 120.0) return false;

        if (f.rpm > 1100.0 && (f.tpsPct < 2.5 || f.mapKpa <= 24)) return false;
        return true;
    }

    /**
     * Full native analysis + downsampled chart data + Flipped Landi Renzo Omegas (10 Inj x 12 RPM)
     * and Single-Center MAP (10 MAP x 12 RPM) median heatmaps with per-cell rka & spread stats.
     */
    @SuppressWarnings("unchecked")
    public JSONObject analyzeLog(String filename, int maxChartPts, double deadtimeMs, double fullLoadMs,
                                 int minEctC, String fuelSubset, boolean untrimmedInj, boolean excludeEvap,
                                 boolean steadyOnly, boolean includeRka) {
        JSONObject res = new JSONObject();
        File f = safeResolve(filename);
        if (f == null || !f.exists()) {
            try { res.put("error", "Log file not found: " + filename); } catch (Exception ignored) {}
            return res;
        }
        try {
            List<TelemetryFrame> frames = parseAllFrames(f);
            JSONObject meta = readMeta(f);
            res.put("name", f.getName());
            res.put("meta", meta);
            res.put("count", frames.size());
            res.put("minEctC", minEctC);
            if (frames.isEmpty()) {
                res.put("error", "Log contains 0 valid telemetry frames");
                return res;
            }

            long t0 = frames.get(0).tsMs;
            long t1 = frames.get(frames.size() - 1).tsMs;
            double durSec = Math.max(0, (t1 - t0) / 1000.0);

            int minEct = 999, maxEct = -999, minIat = 999, maxIat = -999;
            double maxRpm = 0, minBatt = 99, maxBatt = 0;
            int maxMap = 0, maxVss = 0;
            int odoStart = -1, odoEnd = -1;

            List<Double> idleStftEv0 = new ArrayList<>();
            List<Double> idleStftEv1 = new ArrayList<>();
            List<Integer> idleMap = new ArrayList<>();
            List<Double> idleMaf = new ArrayList<>();
            int idleO2Total = 0, idleO2High = 0;
            int minRka = 99999, maxRka = -99999;
            double lastLtft = 0;

            int[] krCount = new int[4];
            double[] krMax = new double[4];
            int[] zoneN = new int[5];
            double[] zoneKr3Max = new double[5];
            double[] zoneKr4Max = new double[5];

            String fSub = (fuelSubset == null || fuelSubset.isEmpty()) ? "ALL" : fuelSubset.trim().toUpperCase(Locale.US);
            int petrolFrames = 0, cngFrames = 0;
            for (TelemetryFrame fr : frames) {
                if (fr.fuel != null && fr.fuel.toUpperCase(Locale.US).contains("CNG")) cngFrames++;
                else petrolFrames++;
            }
            res.put("petrolFrames", petrolFrames);
            res.put("cngFrames", cngFrames);
            res.put("fuelSubset", fSub);

            // Flipped Heatmaps (storing lists per cell for Median, IQR spread, and per-cell rka stats):
            //   mapTrims: [10 MAP rows][12 RPM cols]
            //   injTrims: [10 Inj-ms rows][12 RPM cols] (Landi Renzo Omegas layout)
            List<Double>[][] mapTrims = new ArrayList[MAP_CENTERS.length][RPM_CENTERS.length];
            List<Integer>[][] mapRkas = new ArrayList[MAP_CENTERS.length][RPM_CENTERS.length];
            List<Double>[][] injTrims = new ArrayList[INJ_CENTERS.length][RPM_CENTERS.length];
            List<Integer>[][] injRkas = new ArrayList[INJ_CENTERS.length][RPM_CENTERS.length];
            for (int r = 0; r < MAP_CENTERS.length; r++) {
                for (int c = 0; c < RPM_CENTERS.length; c++) {
                    mapTrims[r][c] = new ArrayList<>();
                    mapRkas[r][c] = new ArrayList<>();
                }
            }
            for (int r = 0; r < INJ_CENTERS.length; r++) {
                for (int c = 0; c < RPM_CENTERS.length; c++) {
                    injTrims[r][c] = new ArrayList<>();
                    injRkas[r][c] = new ArrayList<>();
                }
            }
            int mapFilteredSamples = 0;
            int mapRkaMin = 99999, mapRkaMax = -99999;

            int fanCycles = 0;
            boolean prevFan = false;
            List<Integer> fanOnEct = new ArrayList<>();
            List<Integer> fanOffEct = new ArrayList<>();

            JSONArray pulls = new JSONArray();
            boolean inPull = false;
            int pullStart = 0;
            double pullMaxRpm = 0, pullMaxKr3 = 0, pullMaxKr4 = 0;
            int pullMaxMap = 0, pullIat = 0;

            for (int i = 0; i < frames.size(); i++) {
                TelemetryFrame fr = frames.get(i);
                if (fr.ectC < minEct) minEct = fr.ectC;
                if (fr.ectC > maxEct) maxEct = fr.ectC;
                if (fr.iatC < minIat) minIat = fr.iatC;
                if (fr.iatC > maxIat) maxIat = fr.iatC;
                if (fr.rpm > maxRpm) maxRpm = fr.rpm;
                if (fr.mapKpa > maxMap) maxMap = fr.mapKpa;
                if (fr.vssKmh > maxVss) maxVss = fr.vssKmh;
                if (fr.battV > 5.0) {
                    if (fr.battV < minBatt) minBatt = fr.battV;
                    if (fr.battV > maxBatt) maxBatt = fr.battV;
                }
                if (fr.ecuOdoKm > 0) {
                    if (odoStart < 0) odoStart = fr.ecuOdoKm;
                    odoEnd = fr.ecuOdoKm;
                }
                if (fr.rka < minRka) minRka = fr.rka;
                if (fr.rka > maxRka) maxRka = fr.rka;
                lastLtft = fr.ltftPct;

                if (fr.fanOn && !prevFan) { fanCycles++; fanOnEct.add(fr.ectC); }
                if (!fr.fanOn && prevFan) { fanOffEct.add(fr.ectC); }
                prevFan = fr.fanOn;

                // Warm idle stats
                if (fr.rpm >= 620 && fr.rpm <= 920 && fr.vssKmh == 0 && fr.ectC >= Math.min(75, minEctC) && fr.closedLoop) {
                    idleMap.add(fr.mapKpa);
                    idleMaf.add(fr.mafKgh);
                    if (fr.evapFlow == 0) idleStftEv0.add(fr.stftPct);
                    else idleStftEv1.add(fr.stftPct);
                    idleO2Total++;
                    if (fr.o2V >= 0.45) idleO2High++;
                }

                // Knock
                boolean failsafe = (fr.krDeg[0] >= 7.4 && fr.krDeg[1] >= 7.4 && fr.krDeg[2] >= 7.4 && fr.krDeg[3] >= 7.4);
                if (!failsafe) {
                    for (int k = 0; k < 4; k++) {
                        if (fr.krDeg[k] > 0.01) krCount[k]++;
                        if (fr.krDeg[k] > krMax[k]) krMax[k] = fr.krDeg[k];
                    }
                    if (fr.mapKpa >= 60) {
                        int z = (fr.rpm < 1500) ? 0 : (fr.rpm < 2000) ? 1 : (fr.rpm < 2500) ? 2 : (fr.rpm < 3500) ? 3 : 4;
                        zoneN[z]++;
                        if (fr.krDeg[2] > zoneKr3Max[z]) zoneKr3Max[z] = fr.krDeg[2];
                        if (fr.krDeg[3] > zoneKr4Max[z]) zoneKr4Max[z] = fr.krDeg[3];
                    }
                }

                // Heatmaps (configurable Min ECT, fuelSubset, EVAP=0, Steady-State, Untrimmed/Trimmed Inj)
                boolean fuelOk = "ALL".equals(fSub)
                        || ("CNG".equals(fSub) && fr.fuel != null && fr.fuel.toUpperCase(Locale.US).contains("CNG"))
                        || ("PETROL".equals(fSub) && (fr.fuel == null || !fr.fuel.toUpperCase(Locale.US).contains("CNG")));
                boolean evapOk = !excludeEvap || (fr.evapFlow == 0);
                boolean steadyOk = !steadyOnly || isSteadyState(frames, i);
                if (fuelOk && evapOk && steadyOk && fr.ectC >= minEctC && fr.closedLoop && !fr.dfco && !fr.wot && fr.rpm >= 550) {
                    mapFilteredSamples++;
                    if (fr.rka < mapRkaMin) mapRkaMin = fr.rka;
                    if (fr.rka > mapRkaMax) mapRkaMax = fr.rka;
                    double rkaAdj = includeRka ? TelemetryFrame.rkaTrimPct(fr.rka, fr.loadPct) : 0.0;
                    double totalTrim = fr.stftPct + fr.ltftPct + rkaAdj;
                    int rpmCol = findNearestRpmBin(fr.rpm);
                    int mapRow = findNearestMapBin(fr.mapKpa);
                    if (rpmCol >= 0 && mapRow >= 0) {
                        mapTrims[mapRow][rpmCol].add(totalTrim);
                        mapRkas[mapRow][rpmCol].add(fr.rka);
                    }
                    double inj = TelemetryFrame.estimateInjMs(
                            fr.loadPct, fr.stftPct, fr.ltftPct, fr.dfco, deadtimeMs, fullLoadMs, untrimmedInj);
                    int injRow = findNearestInjBin(inj);
                    if (rpmCol >= 0 && injRow >= 0) {
                        injTrims[injRow][rpmCol].add(totalTrim);
                        injRkas[injRow][rpmCol].add(fr.rka);
                    }
                }

                // Pull detection
                if (fr.mapKpa >= 75 && fr.rpm >= 1400) {
                    if (!inPull) {
                        inPull = true;
                        pullStart = i;
                        pullMaxRpm = fr.rpm;
                        pullMaxMap = fr.mapKpa;
                        pullMaxKr3 = fr.krDeg[2];
                        pullMaxKr4 = fr.krDeg[3];
                        pullIat = fr.iatC;
                    } else {
                        if (fr.rpm > pullMaxRpm) pullMaxRpm = fr.rpm;
                        if (fr.mapKpa > pullMaxMap) pullMaxMap = fr.mapKpa;
                        if (fr.krDeg[2] > pullMaxKr3) pullMaxKr3 = fr.krDeg[2];
                        if (fr.krDeg[3] > pullMaxKr4) pullMaxKr4 = fr.krDeg[3];
                    }
                } else if (inPull) {
                    if (i - pullStart >= 3 && pulls.length() < 30) {
                        JSONObject pj = new JSONObject();
                        pj.put("tSec", Math.round((frames.get(pullStart).tsMs - t0) / 100.0) / 10.0);
                        pj.put("durSec", Math.round((frames.get(i - 1).tsMs - frames.get(pullStart).tsMs) / 100.0) / 10.0);
                        pj.put("maxRpm", Math.round(pullMaxRpm));
                        pj.put("maxMap", pullMaxMap);
                        pj.put("iat", pullIat);
                        pj.put("kr3", pullMaxKr3);
                        pj.put("kr4", pullMaxKr4);
                        pulls.put(pj);
                    }
                    inPull = false;
                }
            }
            if (inPull && frames.size() - pullStart >= 3 && pulls.length() < 30) {
                JSONObject pj = new JSONObject();
                pj.put("tSec", Math.round((frames.get(pullStart).tsMs - t0) / 100.0) / 10.0);
                pj.put("durSec", Math.round((frames.get(frames.size() - 1).tsMs - frames.get(pullStart).tsMs) / 100.0) / 10.0);
                pj.put("maxRpm", Math.round(pullMaxRpm));
                pj.put("maxMap", pullMaxMap);
                pj.put("iat", pullIat);
                pj.put("kr3", pullMaxKr3);
                pj.put("kr4", pullMaxKr4);
                pulls.put(pj);
            }

            JSONObject sum = new JSONObject();
            sum.put("durSec", Math.round(durSec));
            sum.put("minEct", minEct < 900 ? minEct : 0); sum.put("maxEct", maxEct > -900 ? maxEct : 0);
            sum.put("minIat", minIat < 900 ? minIat : 0); sum.put("maxIat", maxIat > -900 ? maxIat : 0);
            sum.put("maxRpm", Math.round(maxRpm));
            sum.put("maxMap", maxMap);
            sum.put("maxVss", maxVss);
            sum.put("minBatt", minBatt < 90 ? Math.round(minBatt * 10.0) / 10.0 : 0);
            sum.put("maxBatt", Math.round(maxBatt * 10.0) / 10.0);
            sum.put("odoKm", (odoStart > 0 && odoEnd >= odoStart) ? (odoEnd - odoStart) : 0);
            sum.put("odoLast", odoEnd > 0 ? odoEnd : 0);
            sum.put("fanCycles", fanCycles);
            sum.put("fanOnEct", medianInt(fanOnEct));
            sum.put("fanOffEct", medianInt(fanOffEct));
            sum.put("idleStftEv0", round1(medianDouble(idleStftEv0)));
            sum.put("idleEv0N", idleStftEv0.size());
            sum.put("idleStftEv1", round1(medianDouble(idleStftEv1)));
            sum.put("idleEv1N", idleStftEv1.size());
            sum.put("idleMap", medianInt(idleMap));
            sum.put("idleMaf", round1(medianDouble(idleMaf)));
            sum.put("idleO2RichPct", idleO2Total > 0 ? Math.round(idleO2High * 1000.0 / idleO2Total) / 10.0 : 0);
            sum.put("ltft", round1(lastLtft));
            sum.put("rkaMin", minRka < 9999 ? minRka : 0);
            sum.put("rkaMax", maxRka > -9999 ? maxRka : 0);
            sum.put("mapFilteredSamples", mapFilteredSamples);

            JSONArray kc = new JSONArray(), km = new JSONArray();
            for (int k = 0; k < 4; k++) { kc.put(krCount[k]); km.put(krMax[k]); }
            sum.put("krCount", kc);
            sum.put("krMax", km);

            JSONArray kz = new JSONArray();
            String[] zLabels = {"<1500", "1500-2000", "2000-2500", "2500-3500", "3500+"};
            for (int z = 0; z < 5; z++) {
                JSONObject zj = new JSONObject();
                zj.put("band", zLabels[z]);
                zj.put("n", zoneN[z]);
                zj.put("kr3", zoneKr3Max[z]);
                zj.put("kr4", zoneKr4Max[z]);
                kz.put(zj);
            }
            sum.put("knockZones", kz);
            res.put("summary", sum);
            res.put("pulls", pulls);
            res.put("mapFilteredSamples", mapFilteredSamples);
            res.put("mapRkaMin", mapRkaMin < 9999 ? mapRkaMin : 0);
            res.put("mapRkaMax", mapRkaMax > -9999 ? mapRkaMax : 0);

            res.put("heatmap", statsGridToJson(mapTrims, mapRkas));
            res.put("omegasHeatmap", statsGridToJson(injTrims, injRkas));

            int step = Math.max(1, frames.size() / Math.max(100, maxChartPts));
            JSONArray pts = new JSONArray();
            for (int i = 0; i < frames.size(); i += step) {
                TelemetryFrame fr = frames.get(i);
                JSONObject p = new JSONObject();
                p.put("t", Math.round((fr.tsMs - t0) / 100.0) / 10.0);
                p.put("rpm", Math.round(fr.rpm));
                p.put("map", fr.mapKpa);
                p.put("stft", round1(fr.stftPct));
                p.put("ltft", round1(fr.ltftPct));
                p.put("o2", Math.round(fr.o2V * 100.0) / 100.0);
                p.put("ect", fr.ectC);
                p.put("iat", fr.iatC);
                p.put("ign", round1(fr.ignDeg));
                p.put("kr3", fr.krDeg[2]);
                p.put("kr4", fr.krDeg[3]);
                p.put("evap", fr.evapFlow);
                p.put("tps", round1(fr.tpsPct));
                pts.put(p);
            }
            res.put("points", pts);
        } catch (Throwable t) {
            try { res.put("error", "Analyze error: " + t.getMessage()); } catch (Exception ignored) {}
        }
        return res;
    }

    /** Compact row for All Parameters + Multi-Channel Graph (lossless 119B raw hex for ME7.9.7, or decoded cols for generic OBD2). */
    public static JSONArray frameToCompactRow(long seq, TelemetryFrame fr) {
        JSONArray a = new JSONArray();
        try {
            int fc = (fr.fuel != null && fr.fuel.toUpperCase(Locale.US).contains("CNG")) ? 1 : 0;
            a.put(seq);
            a.put(fr.tsMs);
            a.put(fc);
            if (fr.rawHex != null && fr.rawHex.length() >= 212) {
                a.put(fr.rawHex);
            } else {
                a.put("");
                a.put(Math.round(fr.rpm * 10.0) / 10.0);
                a.put(fr.mapKpa);
                a.put(Math.round(fr.mafKgh * 10.0) / 10.0);
                a.put(fr.loadPct);
                a.put(fr.ectC);
                a.put(fr.iatC);
                a.put(Math.round(fr.stftPct * 10.0) / 10.0);
                a.put(Math.round(fr.ltftPct * 10.0) / 10.0);
                a.put(fr.rka);
                a.put(Math.round(fr.o2V * 100.0) / 100.0);
                a.put(Math.round(fr.ignDeg * 10.0) / 10.0);
                a.put(Math.round(fr.tpsPct * 10.0) / 10.0);
                a.put(fr.vssKmh);
                a.put(fr.evapFlow);
                a.put(fr.krDeg[0]);
                a.put(fr.krDeg[1]);
                a.put(fr.krDeg[2]);
                a.put(fr.krDeg[3]);
                a.put(fr.closedLoop ? 1 : 0);
                a.put(fr.fanOn ? 1 : 0);
            }
        } catch (Throwable ignored) {}
        return a;
    }

    /** Load compact 119B frames of a saved CSV log for All Parameters + Multi-Channel Graph exploration. */
    public JSONObject loadLogFramesCompact(String filename, int maxPts) {
        JSONObject out = new JSONObject();
        File f = safeResolve(filename);
        if (f == null || !f.exists()) {
            try { out.put("error", "Log file not found: " + filename); } catch (Exception ignored) {}
            return out;
        }
        try {
            List<TelemetryFrame> frames = parseAllFrames(f);
            out.put("name", f.getName());
            out.put("total", frames.size());
            if (frames.isEmpty()) {
                out.put("error", "Log contains 0 valid frames");
                return out;
            }
            int limit = Math.max(200, Math.min(12000, maxPts));
            int step = Math.max(1, (int) Math.ceil(frames.size() / (double) limit));
            JSONArray arr = new JSONArray();
            for (int i = 0; i < frames.size(); i += step) {
                arr.put(frameToCompactRow(i + 1L, frames.get(i)));
            }
            // Ensure very last frame is included
            if ((frames.size() - 1) % step != 0) {
                arr.put(frameToCompactRow(frames.size(), frames.get(frames.size() - 1)));
            }
            out.put("step", step);
            out.put("frames", arr);
        } catch (Throwable t) {
            try { out.put("error", "Load error: " + t.getMessage()); } catch (Exception ignored) {}
        }
        return out;
    }

    public static JSONArray statsGridToJson(List<Double>[][] trimsGrid, List<Integer>[][] rkasGrid) {
        JSONArray rows = new JSONArray();
        try {
            for (int r = 0; r < trimsGrid.length; r++) {
                JSONArray row = new JSONArray();
                for (int c = 0; c < trimsGrid[r].length; c++) {
                    List<Double> ts = trimsGrid[r][c];
                    List<Integer> rs = rkasGrid[r][c];
                    JSONObject cell = new JSONObject();
                    int n = ts.size();
                    cell.put("n", n);
                    if (n > 0) {
                        List<Double> sorted = new ArrayList<>(ts);
                        Collections.sort(sorted);
                        double med = (n % 2 == 1) ? sorted.get(n / 2) : (sorted.get(n / 2 - 1) + sorted.get(n / 2)) / 2.0;
                        double q25 = sorted.get(Math.max(0, (int) Math.floor((n - 1) * 0.25)));
                        double q75 = sorted.get(Math.min(n - 1, (int) Math.ceil((n - 1) * 0.75)));
                        cell.put("avg", round1(med));
                        cell.put("spread", round1((q75 - q25) / 2.0));
                        if (rs != null && !rs.isEmpty()) {
                            List<Integer> sr = new ArrayList<>(rs);
                            Collections.sort(sr);
                            cell.put("rkaMed", sr.get(sr.size() / 2));
                            cell.put("rkaMin", sr.get(0));
                            cell.put("rkaMax", sr.get(sr.size() - 1));
                        }
                    } else {
                        cell.put("avg", JSONObject.NULL);
                    }
                    row.put(cell);
                }
                rows.put(row);
            }
        } catch (Throwable ignored) {}
        return rows;
    }

    public static JSONArray gridToJson(int[][] nGrid, double[][] sumGrid) {
        JSONArray rows = new JSONArray();
        try {
            for (int r = 0; r < nGrid.length; r++) {
                JSONArray row = new JSONArray();
                for (int c = 0; c < nGrid[r].length; c++) {
                    JSONObject cell = new JSONObject();
                    cell.put("n", nGrid[r][c]);
                    cell.put("avg", nGrid[r][c] > 0 ? round1(sumGrid[r][c] / nGrid[r][c]) : JSONObject.NULL);
                    row.put(cell);
                }
                rows.put(row);
            }
        } catch (Throwable ignored) {}
        return rows;
    }

    public List<TelemetryFrame> parseAllFrames(File f) {
        List<TelemetryFrame> out = new ArrayList<>();
        String baseDate = null;
        String currentFuel = guessFuelFromName(f.getName());
        long lastTsMs = -1;
        long dayOffsetMs = 0;
        SimpleDateFormat fullFmt = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.US);

        try (BufferedReader br = new BufferedReader(new InputStreamReader(new FileInputStream(f), StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) {
                line = line.trim();
                if (line.isEmpty()) continue;
                if (line.startsWith("# DATE ")) {
                    baseDate = line.substring(7).trim();
                    continue;
                }
                if (line.startsWith("# FUEL ")) {
                    String[] fp = line.substring(7).trim().split("\\s+");
                    if (fp.length >= 2) currentFuel = fp[1].trim();
                    else if (fp.length == 1 && !fp[0].isEmpty()) currentFuel = fp[0].trim();
                    continue;
                }
                if (line.startsWith("# META ")) {
                    try {
                        JSONObject m = new JSONObject(line.substring(7).trim());
                        if (m.has("date")) baseDate = m.optString("date", baseDate);
                        if (m.has("fuel")) currentFuel = m.optString("fuel", currentFuel);
                    } catch (Throwable ignored) {}
                    continue;
                }
                if (line.startsWith("#") || line.startsWith("ts_ms") || line.startsWith("time,")) continue;

                String[] p = line.split(",");
                if (p.length < 3) continue;

                long ts = parseTimestamp(p[0], baseDate, fullFmt, f.lastModified());
                if (ts < 0) continue;
                if (lastTsMs > 0 && ts + dayOffsetMs < lastTsMs - 3600000L) {
                    dayOffsetMs += 86400000L; // crossed midnight cleanly
                }
                ts += dayOffsetMs;
                lastTsMs = ts;

                double el;
                try { el = Double.parseDouble(p[1]); } catch (Throwable e) { continue; }

                if (p.length == 3 && p[2].length() >= 212) {
                    TelemetryFrame fr = BoschMe797CheryA21Profile.decode2101(p[2], ts, el);
                    if (fr != null) {
                        fr.fuel = currentFuel;
                        out.add(fr);
                    }
                } else if (p.length >= 20) {
                    try {
                        TelemetryFrame fr = new TelemetryFrame();
                        fr.profileId = GenericObd2Profile.ID;
                        fr.fuel = currentFuel;
                        fr.tsMs = ts;
                        fr.elapsedSec = el;
                        fr.rpm = Double.parseDouble(p[2]);
                        fr.mapKpa = Integer.parseInt(p[3]);
                        fr.mafKgh = Double.parseDouble(p[4]);
                        fr.loadPct = Integer.parseInt(p[5]);
                        fr.ectC = Integer.parseInt(p[6]);
                        fr.iatC = Integer.parseInt(p[7]);
                        fr.stftPct = Double.parseDouble(p[8]);
                        fr.ltftPct = Double.parseDouble(p[9]);
                        fr.rka = Integer.parseInt(p[10]);
                        fr.o2V = Double.parseDouble(p[11]);
                        fr.ignDeg = Double.parseDouble(p[12]);
                        fr.tpsPct = Double.parseDouble(p[13]);
                        fr.vssKmh = Integer.parseInt(p[14]);
                        fr.evapFlow = Integer.parseInt(p[15]);
                        fr.krDeg[0] = Double.parseDouble(p[16]);
                        fr.krDeg[1] = Double.parseDouble(p[17]);
                        fr.krDeg[2] = Double.parseDouble(p[18]);
                        fr.krDeg[3] = Double.parseDouble(p[19]);
                        if (p.length > 20) fr.closedLoop = "1".equals(p[20]);
                        if (p.length > 21) fr.fanOn = "1".equals(p[21]);
                        out.add(fr);
                    } catch (Throwable ignored) {}
                }
            }
        } catch (Throwable ignored) {}
        return out;
    }

    private static long parseTimestamp(String token, String baseDate, SimpleDateFormat fullFmt, long fallbackMs) {
        if (token == null || token.isEmpty()) return -1;
        if (token.indexOf(':') > 0) {
            // HH:mm:ss.SSS (or HH:mm:ss)
            try {
                String d = (baseDate != null && baseDate.length() >= 10)
                        ? baseDate.substring(0, 10)
                        : new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date(fallbackMs));
                String t = token.contains(".") ? token : (token + ".000");
                Date parsed = fullFmt.parse(d + " " + t);
                return parsed != null ? parsed.getTime() : -1;
            } catch (Throwable ignored) {
                return -1;
            }
        }
        try {
            return Long.parseLong(token);
        } catch (Throwable ignored) {
            return -1;
        }
    }

    private JSONObject readMeta(File f) {
        try (BufferedReader br = new BufferedReader(new InputStreamReader(new FileInputStream(f), StandardCharsets.UTF_8))) {
            for (int i = 0; i < 4; i++) {
                String line = br.readLine();
                if (line == null) break;
                if (line.startsWith("# META ")) {
                    return new JSONObject(line.substring(7).trim());
                }
            }
        } catch (Throwable ignored) {}
        return new JSONObject();
    }

    private File safeResolve(String filename) {
        if (filename == null || filename.contains("/") || filename.contains("\\") || filename.contains("..")) {
            return null;
        }
        return new File(getLogDir(), filename);
    }

    private static String sanitize(String s) {
        return s.replaceAll("[^a-zA-Z0-9._-]", "_");
    }

    private static String guessFuelFromName(String name) {
        String lo = name.toLowerCase(Locale.US);
        if (lo.contains("_petrol") || lo.contains("-petrol")) return "Petrol";
        if (lo.contains("_cng") || lo.contains("-cng")) return "CNG";
        if (lo.contains("cng") && !lo.contains("petrol")) return "CNG";
        return "Petrol";
    }

    private static String guessCarFromName(String name) {
        String lo = name.toLowerCase(Locale.US);
        if (lo.contains("carb")) return "Car B";
        return "Car A";
    }

    private static double medianDouble(List<Double> list) {
        if (list.isEmpty()) return 0;
        List<Double> c = new ArrayList<>(list);
        Collections.sort(c);
        int m = c.size() / 2;
        return (c.size() % 2 == 1) ? c.get(m) : (c.get(m - 1) + c.get(m)) / 2.0;
    }

    private static int medianInt(List<Integer> list) {
        if (list.isEmpty()) return 0;
        List<Integer> c = new ArrayList<>(list);
        Collections.sort(c);
        return c.get(c.size() / 2);
    }

    private static double round1(double v) {
        return Math.round(v * 10.0) / 10.0;
    }
}
