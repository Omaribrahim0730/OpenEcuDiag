package com.openecu.diag.model;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Calibrated Bosch ME7.9.7 21 02 180-deg crankshaft firing segment timing (Cyl 1..4).
 * Includes RPM-normalized deviation % so misfire sensitivity auto-adapts across idle, 2k, and 3k+ RPM.
 */
public class CylinderBalance {
    public long seq;
    public long tsMs;
    public int[] cylUs = new int[4];          // Cyl 1..4 180-deg stroke duration in us
    public double[] devUs = new double[4];    // Deviation from 4-cyl mean in us (+ = slower/weaker)
    public double[] devPct = new double[4];   // RPM-normalized deviation % (+ = slower/weaker)
    public double meanUs;
    public int approxRpm;
    public int[] counters = new int[4];       // ECU raw misfire counters if supported
    public String rawHex = "";

    public void computeStats() {
        double sum = 0;
        for (int i = 0; i < 4; i++) sum += cylUs[i];
        meanUs = sum / 4.0;
        for (int i = 0; i < 4; i++) {
            devUs[i] = cylUs[i] - meanUs;
            devPct[i] = (meanUs > 100.0) ? (devUs[i] * 100.0 / meanUs) : 0.0;
        }
        approxRpm = (meanUs > 1000.0) ? (int) Math.round(30_000_000.0 / meanUs) : 0;
    }

    public JSONObject toJson() {
        JSONObject j = new JSONObject();
        try {
            j.put("seq", seq);
            j.put("ts", tsMs);
            j.put("meanUs", Math.round(meanUs));
            j.put("rpm", approxRpm);
            JSONArray cu = new JSONArray();
            JSONArray du = new JSONArray();
            JSONArray dp = new JSONArray();
            JSONArray ct = new JSONArray();
            for (int i = 0; i < 4; i++) {
                cu.put(cylUs[i]);
                du.put(Math.round(devUs[i]));
                dp.put(Math.round(devPct[i] * 100.0) / 100.0);
                ct.put(counters[i]);
            }
            j.put("cylUs", cu);
            j.put("devUs", du);
            j.put("devPct", dp);
            j.put("counters", ct);
            j.put("raw", rawHex);
        } catch (Exception ignored) {}
        return j;
    }

    /** Compact array for fast incremental oscilloscope streaming: [seq, ts, rpm, meanUs, c1..c4_us, p1..p4_pct] */
    public JSONArray toCompactArray() {
        JSONArray a = new JSONArray();
        try {
            a.put(seq);
            a.put(tsMs);
            a.put(approxRpm);
            a.put(Math.round(meanUs));
            for (int i = 0; i < 4; i++) a.put(cylUs[i]);
            for (int i = 0; i < 4; i++) a.put(Math.round(devPct[i] * 100.0) / 100.0);
        } catch (Exception ignored) {}
        return a;
    }
}
