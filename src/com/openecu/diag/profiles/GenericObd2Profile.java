package com.openecu.diag.profiles;

import com.openecu.diag.model.CylinderBalance;
import com.openecu.diag.model.DtcEntry;
import com.openecu.diag.model.TelemetryFrame;
import com.openecu.diag.transport.ElmTransport;
import java.io.IOException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Standard SAE J1979 Generic OBD-II profile (ATSP0 auto-protocol).
 * Allows testing any future car (CAN, KWP, ISO9141, J1850) using the same app, logs, and HUD.
 */
public class GenericObd2Profile implements VehicleProfile {
    public static final String ID = "generic_obd2";

    @Override public String getId() { return ID; }
    @Override public String getDisplayName() { return "Generic OBD-II (Any Car)"; }
    @Override public String getProtocolDescription() { return "Auto Protocol (ATSP0) | SAE J1979 Mode 01 / 03 / 04"; }
    @Override public String getModuleType() { return "ENGINE"; }
    @Override public boolean supportsTelemetry() { return true; }
    @Override public boolean supportsCylinderBalance() { return false; }
    @Override public boolean supportsDtcRead() { return true; }
    @Override public boolean supportsDtcClear() { return true; }
    @Override public boolean supportsEcuInfo() { return true; }

    @Override
    public String initSession(ElmTransport elm) throws IOException {
        elm.sendCommand("ATZ", 3500);
        elm.sendCommand("ATE0", 1500);
        elm.sendCommand("ATL0", 1500);
        elm.sendCommand("ATS0", 1500);
        elm.sendCommand("ATH0", 1500);
        elm.sendCommand("ATSP0", 1500);
        elm.sendCommand("ATAT1", 1500);
        String r = elm.sendCommand("0100", 5000);
        if (!r.contains("4100")) {
            throw new IOException("Generic OBD-II init failed (0100 -> " + r + ")");
        }
        return r;
    }

    @Override
    public boolean recoverSession(ElmTransport elm) throws IOException {
        elm.protocolCloseAndWait(2500);
        String r = elm.sendCommand("0100", 5000);
        return r.contains("4100");
    }

    @Override
    public void closeSession(ElmTransport elm) {
        try {
            if (elm.isConnected()) elm.sendCommand("ATPC", 1000);
        } catch (Throwable ignored) {}
    }

    @Override
    public TelemetryFrame pollTelemetry(ElmTransport elm, long sessionStartMs) throws IOException {
        long now = System.currentTimeMillis();
        TelemetryFrame f = new TelemetryFrame();
        f.tsMs = now;
        f.elapsedSec = (now - sessionStartMs) / 1000.0;
        f.profileId = ID;

        int[] rpmB = queryPid(elm, "010C", "410C", 2);
        if (rpmB == null) return null; // Require at least RPM to count as valid frame
        f.rpm = ((rpmB[0] << 8) | rpmB[1]) / 4.0;

        int[] mapB = queryPid(elm, "010B", "410B", 1);
        if (mapB != null) f.mapKpa = mapB[0];

        int[] stftB = queryPid(elm, "0106", "4106", 1);
        if (stftB != null) f.stftPct = (stftB[0] - 128) * 100.0 / 128.0;

        int[] ltftB = queryPid(elm, "0107", "4107", 1);
        if (ltftB != null) f.ltftPct = (ltftB[0] - 128) * 100.0 / 128.0;

        int[] o2B = queryPid(elm, "0114", "4114", 2);
        if (o2B != null) f.o2V = o2B[0] * 0.005;

        int[] ectB = queryPid(elm, "0105", "4105", 1);
        if (ectB != null) f.ectC = ectB[0] - 40;

        int[] iatB = queryPid(elm, "010F", "410F", 1);
        if (iatB != null) f.iatC = iatB[0] - 40;

        int[] ignB = queryPid(elm, "010E", "410E", 1);
        if (ignB != null) f.ignDeg = (ignB[0] / 2.0) - 64.0;

        int[] tpsB = queryPid(elm, "0111", "4111", 1);
        if (tpsB != null) f.tpsPct = tpsB[0] * 100.0 / 255.0;

        int[] vssB = queryPid(elm, "010D", "410D", 1);
        if (vssB != null) f.vssKmh = vssB[0];

        int[] loadB = queryPid(elm, "0104", "4104", 1);
        if (loadB != null) f.loadPct = (int) Math.round(loadB[0] * 100.0 / 255.0);

        f.closedLoop = true;
        return f;
    }

    private int[] queryPid(ElmTransport elm, String req, String marker, int bytes) throws IOException {
        String r = elm.sendCommand(req, 700);
        int idx = r.indexOf(marker);
        if (idx < 0 || r.length() - idx < marker.length() + bytes * 2) return null;
        int[] out = new int[bytes];
        try {
            for (int i = 0; i < bytes; i++) {
                int p = idx + marker.length() + i * 2;
                out[i] = Integer.parseInt(r.substring(p, p + 2), 16);
            }
            return out;
        } catch (NumberFormatException e) {
            return null;
        }
    }

    @Override
    public CylinderBalance pollCylinderBalance(ElmTransport elm) {
        return null;
    }

    @Override
    public List<DtcEntry> readDtcs(ElmTransport elm) throws IOException {
        List<DtcEntry> out = new ArrayList<>();
        String r = elm.sendCommand("03", 2500);
        int idx = r.indexOf("43");
        if (idx < 0) return out;
        String hex = r.substring(idx + 2);
        for (int i = 0; i + 4 <= hex.length(); i += 4) {
            try {
                int hi = Integer.parseInt(hex.substring(i, i + 2), 16);
                int lo = Integer.parseInt(hex.substring(i + 2, i + 4), 16);
                if (hi == 0 && lo == 0) continue;
                String code = BoschMe797CheryA21Profile.decodeObdCode(hi, lo);
                out.add(new DtcEntry(code, "OBD", "Generic OBD-II Fault " + code, "ENGINE"));
            } catch (NumberFormatException ignored) {}
        }
        return out;
    }

    @Override
    public boolean clearDtcs(ElmTransport elm) throws IOException {
        String r = elm.sendCommand("04", 2500);
        return r.contains("44");
    }

    @Override
    public Map<String, String> readEcuInfo(ElmTransport elm) throws IOException {
        Map<String, String> m = new LinkedHashMap<>();
        m.put("Voltage", elm.readVoltage());
        m.put("Protocol", elm.sendCommand("ATDP", 1200, false));
        m.put("Vehicle", "Generic OBD-II");
        return m;
    }
}
