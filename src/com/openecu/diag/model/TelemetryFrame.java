package com.openecu.diag.model;

import org.json.JSONArray;
import org.json.JSONObject;

public class TelemetryFrame {
    public long tsMs;
    public double elapsedSec;
    public String profileId = "";
    public String fuel = "Petrol";
    public String rawHex = "";

    public double rpm;
    public int idleTargetRpm;
    public int mapKpa;
    public double mafKgh;
    public int loadPct;
    public int ectC;
    public int iatC;
    public double battV;
    public int vssKmh;
    public double tpsPct;
    public double appPct;
    public double ignDeg;
    public double[] krDeg = new double[4];
    public double stftPct;
    public double ltftPct;
    public int rka;
    public double o2V;
    public int evapFlow;
    public double injMs;

    /**
     * Bosch ME7.9.7 petrol injector pulsewidth model:
     *   ti = deadtimeMs + (loadPct / 100.0) * fullLoadMs * (1 + (stft + ltft) / 100.0)
     * ME7.9.7 21 01 does not expose raw ti_w, so deadtimeMs (tvub) and fullLoadMs (rkti*100)
     * can be tuned to match Landi Renzo Omegas's physical injector reading.
     */
    public static double estimateInjMs(int loadPct, double stftPct, double ltftPct,
                                       boolean dfco, double deadtimeMs, double fullLoadMs) {
        return estimateInjMs(loadPct, stftPct, ltftPct, dfco, deadtimeMs, fullLoadMs, false);
    }

    public static double estimateInjMs(int loadPct, double stftPct, double ltftPct,
                                       boolean dfco, double deadtimeMs, double fullLoadMs, boolean untrimmed) {
        if (dfco || loadPct <= 0) return 0.0;
        double dead = Math.max(0.10, Math.min(2.50, deadtimeMs));
        double full = Math.max(3.0, Math.min(30.0, fullLoadMs));
        double trimMul = untrimmed ? 1.0 : Math.max(0.65, Math.min(1.40, 1.0 + (stftPct + ltftPct) / 100.0));
        return Math.max(dead, dead + (loadPct / 100.0) * full * trimMul);
    }

    /**
     * Bosch ME7.9.7 additive idle/low-load adaptation (rka) converted to % of current fuel load.
     * Empirically verified on Car A across 21 matched (RPM, Load) cells: 0.0234375% (3/128 %) at 100% Load per count.
     * Negative rka subtracts fuel (forcing STFT higher), so Total Effective Trim = STFT + LTFT + rkaTrimPct.
     */
    public static double rkaTrimPct(int rka, int loadPct) {
        double load = Math.max(10.0, loadPct);
        return (rka * 2.34375) / load;
    }

    public boolean fanOn;
    public boolean inGear;
    public boolean idleSw;
    public boolean dfco;
    public boolean tipIn;
    public boolean closedLoop;
    public boolean wot;

    public int dtcCount;
    public String firstDtc = "0000";
    public int tbaFlags;
    public int faultFlags;
    public int ecuOdoKm;
    public int ecuRunMin;

    public JSONObject toJson() {
        JSONObject j = new JSONObject();
        try {
            j.put("ts", tsMs);
            j.put("t", Math.round(elapsedSec * 100.0) / 100.0);
            j.put("profile", profileId);
            j.put("fuel", fuel);
            j.put("rpm", Math.round(rpm));
            j.put("idleTgt", idleTargetRpm);
            j.put("map", mapKpa);
            j.put("maf", Math.round(mafKgh * 10.0) / 10.0);
            j.put("load", loadPct);
            j.put("ect", ectC);
            j.put("iat", iatC);
            j.put("batt", Math.round(battV * 100.0) / 100.0);
            j.put("vss", vssKmh);
            j.put("tps", Math.round(tpsPct * 10.0) / 10.0);
            j.put("app", Math.round(appPct * 10.0) / 10.0);
            j.put("ign", Math.round(ignDeg * 10.0) / 10.0);
            JSONArray ka = new JSONArray();
            for (int i = 0; i < 4; i++) ka.put(Math.round(krDeg[i] * 100.0) / 100.0);
            j.put("kr", ka);
            j.put("stft", Math.round(stftPct * 10.0) / 10.0);
            j.put("ltft", Math.round(ltftPct * 10.0) / 10.0);
            j.put("rka", rka);
            j.put("o2", Math.round(o2V * 100.0) / 100.0);
            j.put("evap", evapFlow);
            j.put("injMs", Math.round(injMs * 100.0) / 100.0);
            j.put("fan", fanOn);
            j.put("inGear", inGear);
            j.put("idleSw", idleSw);
            j.put("dfco", dfco);
            j.put("tipIn", tipIn);
            j.put("cl", closedLoop);
            j.put("wot", wot);
            j.put("dtcCount", dtcCount);
            j.put("firstDtc", firstDtc);
            j.put("tba", tbaFlags);
            j.put("faultFlags", faultFlags);
            j.put("odo", ecuOdoKm);
            j.put("runMin", ecuRunMin);
        } catch (Exception ignored) {}
        return j;
    }
}
