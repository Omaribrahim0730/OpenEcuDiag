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
 * Chery A21 (Fora / Elara) — Bosch ME7.9.7 (SQR481F 1.6L 16V, K-Line Pin 7, KWP2000 Fast Init).
 * Verified across 32,763 live 21 01 frames + experimentally calibrated 21 02 cylinder balance.
 */
public class BoschMe797CheryA21Profile implements VehicleProfile {
    public static final String ID = "chery_a21_me797";

    private static final Map<String, String> DTC_DICT = new HashMap<>();
    static {
        DTC_DICT.put("P0016", "Crankshaft / Camshaft Position Correlation (normal when CNG variator triggers)");
        DTC_DICT.put("P0105", "MAP / Barometric Pressure Circuit Malfunction");
        DTC_DICT.put("P0106", "MAP Sensor Range / Performance");
        DTC_DICT.put("P0107", "MAP Sensor Circuit Low Input");
        DTC_DICT.put("P0108", "MAP Sensor Circuit High Input");
        DTC_DICT.put("P0112", "Intake Air Temp (IAT) Circuit Low");
        DTC_DICT.put("P0113", "Intake Air Temp (IAT) Circuit High");
        DTC_DICT.put("P0117", "Engine Coolant Temp (ECT) Circuit Low");
        DTC_DICT.put("P0118", "Engine Coolant Temp (ECT) Circuit High");
        DTC_DICT.put("P0122", "TPS1 Circuit Low Input");
        DTC_DICT.put("P0123", "TPS1 Circuit High Input");
        DTC_DICT.put("P0130", "O2 Sensor Bank 1 Sensor 1 Circuit / Activity");
        DTC_DICT.put("P0131", "O2 Sensor B1S1 Low Voltage");
        DTC_DICT.put("P0132", "O2 Sensor B1S1 High Voltage");
        DTC_DICT.put("P0134", "O2 Sensor B1S1 No Activity Detected");
        DTC_DICT.put("P0135", "O2 Sensor B1S1 Heater Circuit Malfunction");
        DTC_DICT.put("P0171", "System Too Lean (Bank 1)");
        DTC_DICT.put("P0172", "System Too Rich (Bank 1)");
        DTC_DICT.put("P0201", "Injector Circuit — Cylinder 1");
        DTC_DICT.put("P0202", "Injector Circuit — Cylinder 2");
        DTC_DICT.put("P0203", "Injector Circuit — Cylinder 3");
        DTC_DICT.put("P0204", "Injector Circuit — Cylinder 4");
        DTC_DICT.put("P0300", "Random / Multiple Cylinder Misfire");
        DTC_DICT.put("P0301", "Cylinder 1 Misfire Detected");
        DTC_DICT.put("P0302", "Cylinder 2 Misfire Detected");
        DTC_DICT.put("P0303", "Cylinder 3 Misfire Detected");
        DTC_DICT.put("P0304", "Cylinder 4 Misfire Detected");
        DTC_DICT.put("P0325", "Knock Sensor 1 Circuit Malfunction");
        DTC_DICT.put("P0327", "Knock Sensor 1 Circuit Low Input");
        DTC_DICT.put("P0328", "Knock Sensor 1 Circuit High Input (7.5° failsafe)");
        DTC_DICT.put("P0335", "Crankshaft Position Sensor (CKP) Circuit");
        DTC_DICT.put("P0340", "Camshaft Position Sensor (CMP) Circuit");
        DTC_DICT.put("P0444", "EVAP Purge Control Valve Circuit Open");
        DTC_DICT.put("P0445", "EVAP Purge Control Valve Circuit Shorted");
        DTC_DICT.put("P0501", "Vehicle Speed Sensor (VSS) Range / Performance");
        DTC_DICT.put("P0560", "System Battery Voltage Malfunction");
        DTC_DICT.put("P1559", "Electronic Throttle Body Adaptation / Lower Stop");
        DTC_DICT.put("P1612", "ECU Software Reset / Immobilizer Comm Error");
    }

    @Override public String getId() { return ID; }
    @Override public String getDisplayName() { return "Chery A21 — Bosch ME7.9.7 (K-Line)"; }
    @Override public String getProtocolDescription() { return "KWP2000 Fast Init 10.4k (Pin 7) | 119B 21 01 + Calibrated 21 02"; }
    @Override public String getModuleType() { return "ENGINE"; }
    @Override public boolean supportsTelemetry() { return true; }
    @Override public boolean supportsCylinderBalance() { return true; }
    @Override public boolean supportsDtcRead() { return true; }
    @Override public boolean supportsDtcClear() { return true; }
    @Override public boolean supportsEcuInfo() { return true; }

    private volatile boolean useFastCount2101 = true;
    private volatile boolean useFastCount2102 = true;

    private void configureElm(ElmTransport elm) throws IOException {
        useFastCount2101 = true;
        useFastCount2102 = true;
        elm.sendCommand("ATZ", 3500);
        elm.sendCommand("ATE0", 1500);
        elm.sendCommand("ATL0", 1500);
        elm.sendCommand("ATS0", 1500);
        elm.sendCommand("ATH0", 1500);
        elm.sendCommand("ATAL", 1500);
        elm.sendCommand("ATSP5", 1500);
        elm.sendCommand("ATSH8111F1", 1500);
        elm.sendCommand("ATWM8111F13E", 1500);
        elm.sendCommand("ATST19", 1500);
        elm.sendCommand("ATAT2", 1500);
    }

    @Override
    public String initSession(ElmTransport elm) throws IOException {
        configureElm(elm);
        String sess = elm.sendCommand("1081", 3500);
        if (!sess.contains("5081")) {
            // ME7.9.7 P3max = 5.0s; must hold silent K-Line > 5s after ATPC to reset session cleanly
            elm.protocolCloseAndWait(6200);
            sess = elm.sendCommand("1081", 3500);
        }
        if (!sess.contains("5081")) {
            throw new IOException("ME7.9.7 KWP2000 session init failed: " + sess);
        }
        return sess;
    }

    @Override
    public boolean recoverSession(ElmTransport elm) throws IOException {
        elm.protocolCloseAndWait(6200);
        String re = elm.sendCommand("1081", 3500);
        if (re.contains("5081")) return true;
        if (!elm.pingElm()) return false;
        configureElm(elm);
        elm.protocolCloseAndWait(6200);
        String re2 = elm.sendCommand("1081", 3500);
        return re2.contains("5081");
    }

    @Override
    public void closeSession(ElmTransport elm) {
        try {
            if (elm.isConnected()) {
                elm.sendCommand("82", 1000);
                elm.sendCommand("ATPC", 1000);
            }
        } catch (Throwable ignored) {}
    }

    @Override
    public TelemetryFrame pollTelemetry(ElmTransport elm, long sessionStartMs) throws IOException {
        long now = System.currentTimeMillis();
        String query = useFastCount2101 ? "21011" : "2101";
        String r = elm.sendFastPoll(query, 1500);
        int idx = r.indexOf("6101");
        if (idx < 0 && useFastCount2101 && (r.contains("?") || r.contains("ERROR"))) {
            // Auto-fallback for clones that reject expected-response count digit
            useFastCount2101 = false;
            r = elm.sendCommand("2101", 1500);
            idx = r.indexOf("6101");
        }
        if (idx < 0 || r.length() - idx < 242) return null;
        String payload = r.substring(idx + 4, idx + 4 + 238); // 119 bytes = 238 hex chars
        return decode2101(payload, now, (now - sessionStartMs) / 1000.0);
    }

    public static TelemetryFrame decode2101(String hex, long tsMs, double elapsedSec) {
        if (hex == null || hex.length() < 212) return null;
        int[] b = new int[hex.length() / 2];
        try {
            for (int i = 0; i < b.length; i++) {
                b[i] = Integer.parseInt(hex.substring(i * 2, i * 2 + 2), 16);
            }
        } catch (NumberFormatException e) {
            return null;
        }
        TelemetryFrame f = new TelemetryFrame();
        f.tsMs = tsMs;
        f.elapsedSec = elapsedSec;
        f.profileId = ID;
        f.rawHex = hex;

        f.dtcCount = b[0];
        f.firstDtc = String.format("%02X%02X", b[1], b[2]);
        f.fanOn = (b[19] & 0x01) != 0;
        f.inGear = (b[20] & 0x80) != 0;
        f.idleSw = (b[21] & 0x01) != 0;
        f.dfco = (b[21] & 0x08) != 0;
        f.tipIn = (b[21] & 0x10) != 0;
        f.closedLoop = (b[22] & 0x01) != 0;
        f.wot = (b[22] & 0x10) != 0;
        f.faultFlags = b[25];

        f.battV = b[31] * 0.068;
        f.rpm = ((b[32] << 8) | b[33]) / 4.0;
        f.idleTargetRpm = b[35] * 10;
        f.vssKmh = b[36];
        f.ectC = b[39] - 40;
        f.iatC = b[41] - 40;
        f.mafKgh = ((b[46] << 8) | b[47]) / 10.0;
        f.mapKpa = b[52];
        f.appPct = b[55] / 2.55;
        f.tpsPct = b[59] / 2.55;
        f.tbaFlags = b[61];
        f.ignDeg = (b[66] - 128) * 0.5;
        f.krDeg[0] = b[73] * 0.75;
        f.krDeg[1] = b[74] * 0.75;
        f.krDeg[2] = b[75] * 0.75;
        f.krDeg[3] = b[76] * 0.75;
        f.stftPct = (b[79] - 128) / 1.28;
        f.o2V = b[81] * 0.02;
        f.ltftPct = (b[85] - 128) / 1.28;
        int rka = (b[88] << 8) | b[89];
        f.rka = (rka >= 32768) ? (rka - 65536) : rka;
        f.loadPct = b[91];
        f.evapFlow = b[94];
        f.ecuOdoKm = (b[99] << 16) | (b[100] << 8) | b[101];
        f.ecuRunMin = (b[103] << 16) | (b[104] << 8) | b[105];
        return f;
    }

    @Override
    public CylinderBalance pollCylinderBalance(ElmTransport elm) throws IOException {
        long now = System.currentTimeMillis();
        String query = useFastCount2102 ? "21021" : "2102";
        String r = elm.sendFastPoll(query, 1200);
        int idx = r.indexOf("6102");
        if (idx < 0 && useFastCount2102 && (r.contains("?") || r.contains("ERROR"))) {
            useFastCount2102 = false;
            r = elm.sendCommand("2102", 1200);
            idx = r.indexOf("6102");
        }
        if (idx < 0 || r.length() - idx < 28) return null;
        String payload = r.substring(idx + 4, idx + 28); // 12 bytes
        try {
            int s1 = Integer.parseInt(payload.substring(0, 4), 16) * 4;
            int s2 = Integer.parseInt(payload.substring(4, 8), 16) * 4;
            int s3 = Integer.parseInt(payload.substring(8, 12), 16) * 4;
            int s4 = Integer.parseInt(payload.substring(12, 16), 16) * 4;
            CylinderBalance cb = new CylinderBalance();
            cb.tsMs = now;
            cb.rawHex = payload;
            // Experimentally calibrated mapping (firing order 1-3-4-2):
            // Slot 1 = Cyl 2, Slot 2 = Cyl 1, Slot 3 = Cyl 3, Slot 4 = Cyl 4
            cb.cylUs[0] = s2; // Cyl 1
            cb.cylUs[1] = s1; // Cyl 2
            cb.cylUs[2] = s3; // Cyl 3
            cb.cylUs[3] = s4; // Cyl 4
            for (int i = 0; i < 4; i++) {
                cb.counters[i] = Integer.parseInt(payload.substring(16 + i * 2, 18 + i * 2), 16);
            }
            cb.computeStats();
            return cb;
        } catch (NumberFormatException e) {
            return null;
        }
    }

    @Override
    public List<DtcEntry> readDtcs(ElmTransport elm) throws IOException {
        List<DtcEntry> out = new ArrayList<>();
        String r = elm.sendCommand("1800FF00", 2500);
        int idx = r.indexOf("58");
        if (idx < 0 || r.length() - idx < 4) return out;
        try {
            int count = Integer.parseInt(r.substring(idx + 2, idx + 4), 16);
            int pos = idx + 4;
            for (int i = 0; i < count && pos + 6 <= r.length(); i++) {
                int hi = Integer.parseInt(r.substring(pos, pos + 2), 16);
                int lo = Integer.parseInt(r.substring(pos + 2, pos + 4), 16);
                String status = r.substring(pos + 4, pos + 6);
                String code = decodeObdCode(hi, lo);
                String desc = DTC_DICT.containsKey(code) ? DTC_DICT.get(code) : "Bosch ME7.9.7 Fault " + code;
                out.add(new DtcEntry(code, "0x" + status, desc, "ENGINE"));
                pos += 6;
            }
        } catch (NumberFormatException ignored) {}
        return out;
    }

    @Override
    public boolean clearDtcs(ElmTransport elm) throws IOException {
        String r = elm.sendCommand("14FF00", 2500);
        return r.contains("54FF00") || r.contains("54");
    }

    @Override
    public Map<String, String> readEcuInfo(ElmTransport elm) throws IOException {
        Map<String, String> info = new LinkedHashMap<>();
        info.put("Voltage", elm.readVoltage());
        String sw = extractAscii(elm.sendCommand("1A94", 1800), "5A94");
        String hw = extractAscii(elm.sendCommand("1A9F", 1800), "5A9F");
        String eng = extractAscii(elm.sendCommand("1A97", 1800), "5A97");
        String dateHex = extractHex(elm.sendCommand("1A99", 1800), "5A99", 8);
        String odoHex = extractHex(elm.sendCommand("21A0", 1800), "61A0", 6);
        String runHex = extractHex(elm.sendCommand("21A1", 1800), "61A1", 6);

        info.put("Software", sw);
        info.put("Hardware", hw);
        info.put("Engine", eng);
        if (dateHex.length() == 8) {
            info.put("CalDate", dateHex.substring(0, 4) + "-" + dateHex.substring(4, 6) + "-" + dateHex.substring(6, 8));
        }
        if ("1037383209".equals(sw)) info.put("Vehicle", "Car A (2008 Chery A21)");
        else if ("1037400152".equals(sw)) info.put("Vehicle", "Car B (2010 Chery A21)");
        else info.put("Vehicle", "Chery A21 ME7.9.7");

        if (odoHex.length() == 6) {
            try {
                int km = Integer.parseInt(odoHex, 16);
                info.put("EcuOdometer", km + " km");
            } catch (NumberFormatException ignored) {}
        }
        if (runHex.length() == 6) {
            try {
                int mins = Integer.parseInt(runHex, 16);
                info.put("EngineHours", String.format("%.1f hrs (%d min)", mins / 60.0, mins));
            } catch (NumberFormatException ignored) {}
        }
        return info;
    }

    public static String decodeObdCode(int hi, int lo) {
        char[] prefix = {'P', 'C', 'B', 'U'};
        char p = prefix[(hi >> 6) & 0x03];
        int d1 = (hi >> 4) & 0x03;
        int d2 = hi & 0x0F;
        return String.format("%c%d%X%02X", p, d1, d2, lo);
    }

    private static String extractHex(String resp, String marker, int len) {
        int idx = resp.indexOf(marker);
        if (idx < 0) return "";
        String sub = resp.substring(idx + marker.length());
        return sub.length() >= len ? sub.substring(0, len) : sub;
    }

    private static String extractAscii(String resp, String marker) {
        int idx = resp.indexOf(marker);
        if (idx < 0) return "";
        String hex = resp.substring(idx + marker.length());
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i + 2 <= hex.length(); i += 2) {
            try {
                int c = Integer.parseInt(hex.substring(i, i + 2), 16);
                if (c >= 32 && c < 127) sb.append((char) c);
            } catch (NumberFormatException ignored) {}
        }
        return sb.toString().trim();
    }
}
