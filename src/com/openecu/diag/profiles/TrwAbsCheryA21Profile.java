package com.openecu.diag.profiles;

import com.openecu.diag.model.CylinderBalance;
import com.openecu.diag.model.DtcEntry;
import com.openecu.diag.model.TelemetryFrame;
import com.openecu.diag.transport.ElmTransport;
import java.io.IOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Chery A21 — TRW 46-Pin AMP ABS Module (CAN 500 kbps, Pins 6 & 14, TX 0x724 -> RX 0x734).
 * Uses verified explicit ISO-TP Flow Control (ATFC SM 1) for multi-frame DTC reads.
 */
public class TrwAbsCheryA21Profile implements VehicleProfile {
    public static final String ID = "chery_a21_trw_abs";

    private static final Map<String, String> ABS_DTC_DICT = new HashMap<>();
    static {
        ABS_DTC_DICT.put("C3000", "WSS Open Front Left");
        ABS_DTC_DICT.put("C3001", "WSS Open Front Right");
        ABS_DTC_DICT.put("C3002", "WSS Open Rear Left");
        ABS_DTC_DICT.put("C3003", "WSS Open Rear Right");
        ABS_DTC_DICT.put("C3004", "WSS Short to GND/Bat Front Left");
        ABS_DTC_DICT.put("C3005", "WSS Short to GND/Bat Front Right");
        ABS_DTC_DICT.put("C3006", "WSS Short to GND/Bat Rear Left");
        ABS_DTC_DICT.put("C3007", "WSS Short to GND/Bat Rear Right");
        ABS_DTC_DICT.put("C3008", "WSS Air Gap / Signal Erratic Front Left");
        ABS_DTC_DICT.put("C3009", "WSS Air Gap / Signal Erratic Front Right");
        ABS_DTC_DICT.put("C300A", "WSS Air Gap / Signal Erratic Rear Left");
        ABS_DTC_DICT.put("C300B", "WSS Air Gap / Signal Erratic Rear Right");
        ABS_DTC_DICT.put("C3010", "Wheel Speed Plausibility Fault");
        ABS_DTC_DICT.put("C3020", "Battery Voltage Too Low");
        ABS_DTC_DICT.put("C3021", "Battery Voltage Too High");
        ABS_DTC_DICT.put("C3030", "ABS Pump Motor Circuit Fault");
        ABS_DTC_DICT.put("C3031", "Valve Relay Circuit Fault");
        ABS_DTC_DICT.put("C3040", "Internal ECU Hardware Fault");
    }

    @Override public String getId() { return ID; }
    @Override public String getDisplayName() { return "Chery A21 — TRW 46-Pin ABS (CAN)"; }
    @Override public String getProtocolDescription() { return "CAN 11-bit 500k (Pins 6/14) | TX 0x724 RX 0x734 | ISO-TP KWP"; }
    @Override public String getModuleType() { return "ABS"; }
    @Override public boolean supportsTelemetry() { return false; }
    @Override public boolean supportsCylinderBalance() { return false; }
    @Override public boolean supportsDtcRead() { return true; }
    @Override public boolean supportsDtcClear() { return true; }
    @Override public boolean supportsEcuInfo() { return false; }

    @Override
    public String initSession(ElmTransport elm) throws IOException {
        elm.sendCommand("ATZ", 3500);
        elm.sendCommand("ATE0", 1500);
        elm.sendCommand("ATL0", 1500);
        elm.sendCommand("ATS0", 1500);
        elm.sendCommand("ATH0", 1500);
        elm.sendCommand("ATSP6", 1500);
        elm.sendCommand("ATSH724", 1500);
        elm.sendCommand("ATCRA734", 1500);
        elm.sendCommand("ATSTFF", 1500);
        elm.sendCommand("ATFCSH724", 1500);
        elm.sendCommand("ATFCSD300000", 1500);
        elm.sendCommand("ATFCSM1", 1500);
        elm.sendCommand("ATCAF1", 1500);
        elm.sendCommand("ATCFC1", 1500);
        String sess = elm.sendCommand("1081", 3000);
        if (!sess.contains("5081")) {
            throw new IOException("TRW ABS session init failed: " + sess);
        }
        return sess;
    }

    @Override
    public boolean recoverSession(ElmTransport elm) throws IOException {
        String sess = elm.sendCommand("1081", 3000);
        return sess.contains("5081");
    }

    @Override
    public void closeSession(ElmTransport elm) {
        try {
            if (elm.isConnected()) {
                elm.sendCommand("ATPC", 1000);
            }
        } catch (Throwable ignored) {}
    }

    @Override public TelemetryFrame pollTelemetry(ElmTransport elm, long sessionStartMs) { return null; }
    @Override public CylinderBalance pollCylinderBalance(ElmTransport elm) { return null; }

    @Override
    public List<DtcEntry> readDtcs(ElmTransport elm) throws IOException {
        List<DtcEntry> out = new ArrayList<>();
        String raw = elm.sendCommand("1800FF00", 3500, false);
        // Reassemble multi-frame ISO-TP response (e.g. "014\r0:58067003...\r1:...")
        String cleaned = stripIsoTpPrefixes(raw);
        int idx = cleaned.indexOf("58");
        if (idx < 0 || cleaned.length() - idx < 4) return out;
        try {
            int count = Integer.parseInt(cleaned.substring(idx + 2, idx + 4), 16);
            int pos = idx + 4;
            for (int i = 0; i < count && pos + 6 <= cleaned.length(); i++) {
                int hi = Integer.parseInt(cleaned.substring(pos, pos + 2), 16);
                int lo = Integer.parseInt(cleaned.substring(pos + 2, pos + 4), 16);
                String st = cleaned.substring(pos + 4, pos + 6);
                String code = BoschMe797CheryA21Profile.decodeObdCode(hi, lo);
                String desc = ABS_DTC_DICT.containsKey(code) ? ABS_DTC_DICT.get(code) : "TRW ABS Fault " + code + " (raw " + cleaned.substring(pos, pos + 4) + ")";
                out.add(new DtcEntry(code, "0x" + st, desc, "ABS"));
                pos += 6;
            }
        } catch (NumberFormatException ignored) {}
        return out;
    }

    private static String stripIsoTpPrefixes(String raw) {
        if (raw == null) return "";
        StringBuilder sb = new StringBuilder();
        String s = raw.replace(" ", "")
                .replace("BUSINIT:OK", "")
                .replace("BUSINIT:ERROR", "")
                .replace("SEARCHING...", "");
        // Handle multi-line ISO-TP indices "0:..." "1:..."
        if (s.contains(":")) {
            int p = 0;
            while (p < s.length()) {
                int colon = s.indexOf(':', p);
                if (colon < 0) {
                    sb.append(s.substring(p));
                    break;
                }
                int nextColon = s.indexOf(':', colon + 1);
                if (nextColon < 0) {
                    sb.append(s.substring(colon + 1));
                    break;
                } else {
                    // Leave 1 char before nextColon (the frame index digit)
                    sb.append(s.substring(colon + 1, Math.max(colon + 1, nextColon - 1)));
                    p = nextColon - 1;
                }
            }
            return sb.toString();
        }
        return s;
    }

    @Override
    public boolean clearDtcs(ElmTransport elm) throws IOException {
        String r = elm.sendCommand("14FF00", 3000);
        return r.contains("54FF00") || r.contains("54");
    }

    @Override
    public Map<String, String> readEcuInfo(ElmTransport elm) {
        Map<String, String> m = new LinkedHashMap<>();
        m.put("Module", "TRW 46-Pin ABS (0x724 -> 0x734)");
        m.put("Voltage", elm.readVoltage());
        return m;
    }
}
