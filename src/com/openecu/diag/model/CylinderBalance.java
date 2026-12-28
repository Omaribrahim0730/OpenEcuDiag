package com.openecu.diag.model;

import org.json.JSONArray;
import org.json.JSONObject;

public class CylinderBalance {
    public long tsMs;
    public int[] cylUs = new int[4];       // Cyl 1..4 180-deg stroke duration in us
    public double[] devUs = new double[4]; // Deviation from 4-cyl mean (+ = slower/weaker)
    public double meanUs;
    public int approxRpm;
    public int[] counters = new int[4];    // ECU raw misfire counters if supported
    public String rawHex = "";

    public void computeStats() {
        double sum = 0;
        for (int i = 0; i < 4; i++) sum += cylUs[i];
        meanUs = sum / 4.0;
        for (int i = 0; i < 4; i++) devUs[i] = cylUs[i] - meanUs;
        approxRpm = (meanUs > 1000) ? (int) Math.round(30_000_000.0 / meanUs) : 0;
    }

    public JSONObject toJson() {
        JSONObject j = new JSONObject();
        try {
            j.put("ts", tsMs);
            j.put("meanUs", Math.round(meanUs));
            j.put("rpm", approxRpm);
            JSONArray cu = new JSONArray();
            JSONArray du = new JSONArray();
            JSONArray ct = new JSONArray();
            for (int i = 0; i < 4; i++) {
                cu.put(cylUs[i]);
                du.put(Math.round(devUs[i]));
                ct.put(counters[i]);
            }
            j.put("cylUs", cu);
            j.put("devUs", du);
            j.put("counters", ct);
            j.put("raw", rawHex);
        } catch (Exception ignored) {}
        return j;
    }
}
