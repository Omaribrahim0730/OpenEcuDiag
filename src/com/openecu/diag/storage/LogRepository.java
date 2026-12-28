package com.openecu.diag.storage;

import android.content.Context;
import android.os.Environment;
import com.openecu.diag.model.TelemetryFrame;
import com.openecu.diag.profiles.BoschMe797CheryA21Profile;
import com.openecu.diag.profiles.GenericObd2Profile;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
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
 * Manages structured diagnostic logs in /storage/emulated/0/Documents/CheryA21_Logs/
 * (with automatic fallback to app-specific external Documents if scoped storage blocks direct access).
 * Compatible with both OpenECU Diag logs and existing DriveLogger raw 21 01 CSVs.
 */
public class LogRepository {
    private static final String FOLDER_NAME = "CheryA21_Logs";
    private final Context ctx;
    private volatile File cachedLogDir = null;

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

    public File createNewLogFile(String car, String fuel, String profileId, String note) {
        File dir = getLogDir();
        String stamp = new SimpleDateFormat("yyyy-MM-dd_HH-mm-ss", Locale.US).format(new Date());
        String safeCar = sanitize(car == null || car.isEmpty() ? "CarA" : car);
        String safeFuel = sanitize(fuel == null || fuel.isEmpty() ? "Petrol" : fuel);
        File f = new File(dir, stamp + "_" + safeCar + "_" + safeFuel + ".csv");
        try (PrintWriter pw = new PrintWriter(new OutputStreamWriter(new FileOutputStream(f, false), StandardCharsets.UTF_8))) {
            JSONObject meta = new JSONObject();
            meta.put("car", car != null ? car : "Car A");
            meta.put("fuel", fuel != null ? fuel : "Petrol");
            meta.put("profile", profileId != null ? profileId : BoschMe797CheryA21Profile.ID);
            meta.put("note", note != null ? note : "");
            meta.put("createdMs", System.currentTimeMillis());
            pw.println("# META " + meta.toString());
            if (BoschMe797CheryA21Profile.ID.equals(profileId)) {
                pw.println("ts_ms,elapsed_s,raw_2101_hex");
            } else {
                pw.println("ts_ms,elapsed_s,rpm,map,maf,load,ect,iat,stft,ltft,rka,o2,ign,tps,vss,evap,kr1,kr2,kr3,kr4,cl,fan");
            }
        } catch (Throwable ignored) {}
        return f;
    }

    public static void appendFrame(PrintWriter pw, TelemetryFrame f) {
        if (pw == null || f == null) return;
        if (f.rawHex != null && f.rawHex.length() >= 212) {
            pw.printf(Locale.US, "%d,%.3f,%s%n", f.tsMs, f.elapsedSec, f.rawHex);
        } else {
            pw.printf(Locale.US, "%d,%.3f,%.1f,%d,%.1f,%d,%d,%d,%.2f,%.2f,%d,%.2f,%.1f,%.1f,%d,%d,%.2f,%.2f,%.2f,%.2f,%d,%d%n",
                    f.tsMs, f.elapsedSec, f.rpm, f.mapKpa, f.mafKgh, f.loadPct, f.ectC, f.iatC,
                    f.stftPct, f.ltftPct, f.rka, f.o2V, f.ignDeg, f.tpsPct, f.vssKmh, f.evapFlow,
                    f.krDeg[0], f.krDeg[1], f.krDeg[2], f.krDeg[3], f.closedLoop ? 1 : 0, f.fanOn ? 1 : 0);
        }
    }

    public JSONArray listLogs(String query, String fuelFilter) {
        JSONArray arr = new JSONArray();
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
            // Rewrite only the # META header line cleanly using a temp file
            JSONObject meta = readMeta(target);
            if (car != null && !car.isEmpty()) meta.put("car", car);
            if (fuel != null && !fuel.isEmpty()) meta.put("fuel", fuel);
            if (note != null) meta.put("note", note);
            File tmp = new File(target.getParentFile(), target.getName() + ".tmp");
            try (BufferedReader br = new BufferedReader(new InputStreamReader(new FileInputStream(target), StandardCharsets.UTF_8));
                 PrintWriter pw = new PrintWriter(new OutputStreamWriter(new FileOutputStream(tmp), StandardCharsets.UTF_8))) {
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

    // Landi Renzo Omegas breakpoints: 12 RPM rows x 10 Inj-ms columns
    public static final double[] OMEGAS_RPM_CENTERS = {750, 1000, 1500, 2000, 2500, 3000, 3500, 4000, 4500, 5000, 5500, 6000};
    public static final double[] OMEGAS_INJ_EDGES   = {1.5, 2.25, 2.75, 3.25, 4.0, 5.25, 7.0, 9.0, 11.0, 13.0, 25.0};

    public static int findNearestRpmBin(double rpm) {
        if (rpm < 550) return -1;
        int best = 0;
        double bestDist = Math.abs(rpm - OMEGAS_RPM_CENTERS[0]);
        for (int i = 1; i < OMEGAS_RPM_CENTERS.length; i++) {
            double d = Math.abs(rpm - OMEGAS_RPM_CENTERS[i]);
            if (d < bestDist) { bestDist = d; best = i; }
        }
        return best;
    }

    public static int findInjBin(double injMs) {
        for (int i = 0; i < OMEGAS_INJ_EDGES.length - 1; i++) {
            if (injMs >= OMEGAS_INJ_EDGES[i] && injMs < OMEGAS_INJ_EDGES[i + 1]) return i;
        }
        return (injMs >= OMEGAS_INJ_EDGES[OMEGAS_INJ_EDGES.length - 1]) ? (OMEGAS_INJ_EDGES.length - 2) : -1;
    }

    /**
     * Full native analysis + downsampled chart data + Landi Renzo Omegas (RPM x Inj ms) & (RPM x MAP) heatmaps.
     */
    public JSONObject analyzeLog(String filename, int maxChartPts) {
        return analyzeLog(filename, maxChartPts, 3.0);
    }

    public JSONObject analyzeLog(String filename, int maxChartPts, double idleInjMs) {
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
            // Knock by RPM zone: <1500, 1500-2000, 2000-2500, 2500-3500, >=3500
            int[] zoneN = new int[5];
            double[] zoneKr3Max = new double[5];
            double[] zoneKr4Max = new double[5];

            // RPM x MAP heatmap (8 RPM x 7 MAP)
            // RPM edges: 700, 1200, 1700, 2200, 2700, 3200, 3800, 4500, 6000
            // MAP edges: 20, 35, 45, 55, 65, 75, 85, 105
            int[] rpmEdges = {650, 1100, 1600, 2100, 2600, 3200, 3800, 4500, 6500};
            int[] mapEdges = {20, 35, 45, 55, 65, 75, 85, 106};
            int[][] hmN = new int[8][7];
            double[][] hmSum = new double[8][7];

            // Landi Renzo Omegas heatmap: 12 RPM x 10 Inj-ms
            int[][] omN = new int[12][10];
            double[][] omSum = new double[12][10];

            int fanCycles = 0;
            boolean prevFan = false;
            List<Integer> fanOnEct = new ArrayList<>();
            List<Integer> fanOffEct = new ArrayList<>();

            // High-load pulls (MAP >= 75)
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
                if (fr.rpm >= 620 && fr.rpm <= 920 && fr.vssKmh == 0 && fr.ectC >= 75 && fr.closedLoop) {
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

                // Heatmaps (warm closed-loop, not DFCO)
                if (fr.ectC >= 70 && fr.closedLoop && !fr.dfco && fr.rpm >= 600) {
                    int ri = findBin(fr.rpm, rpmEdges);
                    int mi = findBin(fr.mapKpa, mapEdges);
                    if (ri >= 0 && mi >= 0) {
                        hmN[ri][mi]++;
                        hmSum[ri][mi] += (fr.stftPct + fr.ltftPct);
                    }
                    double inj = TelemetryFrame.estimateInjMs(fr.loadPct, fr.stftPct, fr.ltftPct, fr.dfco, idleInjMs);
                    int ori = findNearestRpmBin(fr.rpm);
                    int oii = findInjBin(inj);
                    if (ori >= 0 && oii >= 0) {
                        omN[ori][oii]++;
                        omSum[ori][oii] += (fr.stftPct + fr.ltftPct);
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
            // Flush any pull still active at EOF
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

            // Heatmap JSON
            JSONArray hmRows = new JSONArray();
            for (int r = 0; r < 8; r++) {
                JSONArray row = new JSONArray();
                for (int c = 0; c < 7; c++) {
                    JSONObject cell = new JSONObject();
                    cell.put("n", hmN[r][c]);
                    cell.put("avg", hmN[r][c] > 0 ? round1(hmSum[r][c] / hmN[r][c]) : JSONObject.NULL);
                    row.put(cell);
                }
                hmRows.put(row);
            }
            res.put("heatmap", hmRows);

            // Landi Renzo Omegas (12 RPM x 10 Inj-ms) Heatmap JSON
            JSONArray omRows = new JSONArray();
            for (int r = 0; r < 12; r++) {
                JSONArray row = new JSONArray();
                for (int c = 0; c < 10; c++) {
                    JSONObject cell = new JSONObject();
                    cell.put("n", omN[r][c]);
                    cell.put("avg", omN[r][c] > 0 ? round1(omSum[r][c] / omN[r][c]) : JSONObject.NULL);
                    row.put(cell);
                }
                omRows.put(row);
            }
            res.put("omegasHeatmap", omRows);

            // Downsampled chart points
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

    public List<TelemetryFrame> parseAllFrames(File f) {
        List<TelemetryFrame> out = new ArrayList<>();
        try (BufferedReader br = new BufferedReader(new InputStreamReader(new FileInputStream(f), StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) {
                line = line.trim();
                if (line.isEmpty() || line.startsWith("#") || line.startsWith("ts_ms")) continue;
                String[] p = line.split(",");
                if (p.length == 3 && p[2].length() >= 212) {
                    try {
                        long ts = Long.parseLong(p[0]);
                        double el = Double.parseDouble(p[1]);
                        TelemetryFrame fr = BoschMe797CheryA21Profile.decode2101(p[2], ts, el);
                        if (fr != null) out.add(fr);
                    } catch (Throwable ignored) {}
                } else if (p.length >= 20) {
                    try {
                        TelemetryFrame fr = new TelemetryFrame();
                        fr.profileId = GenericObd2Profile.ID;
                        fr.tsMs = Long.parseLong(p[0]);
                        fr.elapsedSec = Double.parseDouble(p[1]);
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
        if (lo.contains("cng")) return "CNG";
        if (lo.contains("petrol")) return "Petrol";
        return "Petrol";
    }

    private static String guessCarFromName(String name) {
        String lo = name.toLowerCase(Locale.US);
        if (lo.contains("carb")) return "Car B";
        return "Car A";
    }

    private static int findBin(double v, int[] edges) {
        for (int i = 0; i < edges.length - 1; i++) {
            if (v >= edges[i] && v < edges[i + 1]) return i;
        }
        return -1;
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
