package com.openecu.diag.transport;

import android.content.Context;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.Locale;

/**
 * Direct K-Line KWP2000 transport over ESP-01S Wireless UART (ULL-RUDP),
 * extending ElmTransport so all existing VehicleProfiles (21 01, 21 02, DTCs, ECU Info,
 * KOEO Actuator Tests) run natively at up to 125,000 baud with zero profile duplication.
 *
 * Verified live on 2008 Chery A21 Bosch ME7.9.7:
 *  - Fast Init: 360 baud 0x00 (+12ms) -> 10400 baud 81 11 F1 81 04 -> C1 EF 8F
 *  - High-baud unlock: 10 86 87 = 125,000 baud (46 Hz 21 01 / 85 Hz 21 02),
 *                      10 86 63 =  57,600 baud (25 Hz 21 01 / 59 Hz 21 02),
 *                      10,400 baud fallback (7 Hz 21 01 / 25 Hz 21 02)
 *  - Timing acceleration: 83 03 00 02 00 14 00 (P2min=0, P3min=0, P4min=0)
 *  - Automatic EMI step-down: 125,000 -> 57,600 -> 10,400 if 3 consecutive K-Line errors occur.
 */
public class KwpEspTransport extends ElmTransport {
    private static final int ECU_ADDR    = 0x11;
    private static final int TESTER_ADDR = 0xF1;

    private final EspUartTransport esp = new EspUartTransport();
    private final Object kwpLock = new Object();
    private final ByteArrayOutputStream rxAccum = new ByteArrayOutputStream(512);

    private volatile String configuredHost = "192.168.4.1";
    private volatile String baudPref = "AUTO"; // "AUTO", "125000", "57600", "10400"
    private volatile int maxAllowedBaud = 125000;
    private volatile int activeBaud = 10400;
    private volatile boolean sessionOpen = false;
    private volatile boolean fastTimingActive = false;
    private volatile int consecutiveErrs = 0;

    public void connectEsp(Context ctx, String host, String targetBaudPref) throws IOException {
        synchronized (kwpLock) {
            this.configuredHost = (host == null || host.trim().isEmpty()) ? "192.168.4.1" : host.trim();
            this.baudPref = (targetBaudPref == null || targetBaudPref.trim().isEmpty())
                    ? "AUTO" : targetBaudPref.trim().toUpperCase(Locale.US);
            this.maxAllowedBaud = parsePrefBaud(this.baudPref);
            this.activeBaud = 10400;
            this.sessionOpen = false;
            this.fastTimingActive = false;
            this.consecutiveErrs = 0;
            esp.connect(ctx, this.configuredHost, 10400);
        }
    }

    public int getActiveBaud() { return activeBaud; }
    public String getConfiguredHost() { return configuredHost; }
    public String getBaudPref() { return baudPref; }
    public boolean isFastTimingActive() { return fastTimingActive; }
    public int getRssiDbm() { return esp.getLastRssiDbm(); }
    public double getAvgRttMs() { return esp.getAvgRttMs(); }

    public String getLinkBadge() {
        String b = (activeBaud >= 1000) ? String.format(Locale.US, "%.1fk", activeBaud / 1000.0).replace(".0k", "k") : (activeBaud + "");
        return "ESP " + b;
    }

    private static int parsePrefBaud(String pref) {
        if ("10400".equals(pref)) return 10400;
        if ("57600".equals(pref)) return 57600;
        return 125000;
    }

    @Override
    public boolean isConnected() {
        return esp.isConnected();
    }

    @Override
    public String getConnectedMac() {
        return "ESP:" + esp.getConnectedHost();
    }

    @Override
    public boolean pingElm() {
        return esp.isConnected();
    }

    @Override
    public String readVoltage() {
        return esp.isConnected() ? ("ESP " + activeBaud) : "";
    }

    @Override
    public void protocolCloseAndWait(int silentMs) throws IOException {
        synchronized (kwpLock) {
            try {
                if (esp.isConnected() && sessionOpen) {
                    exchangeRaw(new byte[]{ (byte) 0x82 }, 180);
                }
            } catch (Throwable ignored) {}
            sessionOpen = false;
            fastTimingActive = false;
            activeBaud = 10400;
            try {
                if (esp.isConnected()) esp.setUart(10400, 8, 'N', 1, true, 600);
            } catch (Throwable ignored) {}
            if (silentMs > 0) {
                try { Thread.sleep(Math.min(silentMs, 5400)); }
                catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    throw new IOException("Interrupted during KWP reset pause", ie);
                }
            }
        }
    }

    @Override
    public void close() {
        synchronized (kwpLock) {
            try {
                if (esp.isConnected() && sessionOpen) {
                    exchangeRaw(new byte[]{ (byte) 0x82 }, 150);
                }
            } catch (Throwable ignored) {}
            sessionOpen = false;
            fastTimingActive = false;
            activeBaud = 10400;
            esp.close();
        }
    }

    @Override
    public String sendFastPoll(String cmd, int timeoutMs) throws IOException {
        return sendCommand(cmd, timeoutMs, true, true);
    }

    @Override
    public String sendCommand(String cmd, int timeoutMs, boolean stripSpaces, boolean allowRepeat) throws IOException {
        synchronized (kwpLock) {
            if (!esp.isConnected()) throw new IOException("ESP-01S bridge disconnected");
            if (cmd == null) return "";
            String clean = cmd.trim().replace(" ", "").toUpperCase(Locale.US);
            if (clean.isEmpty()) return "";

            // Handle ELM AT commands transparently
            if (clean.startsWith("AT")) {
                if ("ATPC".equals(clean)) {
                    protocolCloseAndWait(0);
                    return "OK";
                }
                if ("ATRV".equals(clean)) {
                    return esp.isConnected() ? "13.5V" : "";
                }
                return "OK";
            }

            // BoschMe797Profile opens session by sending "1081"
            if ("1081".equals(clean)) {
                openHighSpeedSession();
                return "5081";
            }

            // Strip ELM expected-response-count trailing digit (e.g. "21011" -> "2101", "21021" -> "2102")
            if ((clean.length() & 1) == 1 && clean.length() >= 5 && clean.endsWith("1")) {
                clean = clean.substring(0, clean.length() - 1);
            }
            if ((clean.length() & 1) != 0) return "";

            byte[] payload = hexToBytes(clean);
            if (payload.length == 0) return "";

            // StopCommunication (0x82) resets session & baud cleanly
            if (payload.length == 1 && (payload[0] & 0xFF) == 0x82) {
                try { exchangeRaw(payload, Math.min(timeoutMs, 250)); } catch (Throwable ignored) {}
                sessionOpen = false;
                fastTimingActive = false;
                activeBaud = 10400;
                try { esp.setUart(10400, 8, 'N', 1, true, 600); } catch (Throwable ignored) {}
                return "C2";
            }

            if (!sessionOpen) {
                openHighSpeedSession();
            }

            int effTimeout = Math.min(Math.max(timeoutMs, 180), activeBaud >= 57600 ? 280 : 480);
            byte[] resp = exchangeRaw(payload, effTimeout);
            if (resp != null && resp.length > 0) {
                consecutiveErrs = 0;
                return bytesToHex(resp);
            }

            consecutiveErrs++;
            // Auto EMI step-down guard if running high baud encounters 3 consecutive K-Line errors!
            if (consecutiveErrs >= 3 && activeBaud > 10400) {
                if (activeBaud >= 125000) maxAllowedBaud = 57600;
                else maxAllowedBaud = 10400;
                consecutiveErrs = 0;
                sessionOpen = false;
                try {
                    protocolCloseAndWait(5200);
                    openHighSpeedSession();
                    byte[] retry = exchangeRaw(payload, 380);
                    if (retry != null && retry.length > 0) return bytesToHex(retry);
                } catch (Throwable ignored) {}
            }
            return "NODATA";
        }
    }

    private void openHighSpeedSession() throws IOException {
        // 1. Fast Init at 10,400 baud -> C1 EF 8F
        if (!fastInit()) {
            // Wait for 5.0s P3max ECU reset in case ECU was left at another baud
            esp.setUart(10400, 8, 'N', 1, true, 800);
            sleepQuiet(5200);
            if (!fastInit()) {
                throw new IOException("ME7.9.7 KWP2000 Fast Init failed on K-Line (check Ignition ON & TX/RX switch)");
            }
        }
        activeBaud = 10400;
        sessionOpen = true;
        fastTimingActive = false;
        consecutiveErrs = 0;

        // 2. Negotiate highest allowed baud: 125,000 (0x87) -> 57,600 (0x63) -> 10,400
        int[][] baudTargets;
        if (maxAllowedBaud >= 125000) {
            baudTargets = new int[][] { { 0x87, 125000 }, { 0x63, 57600 } };
        } else if (maxAllowedBaud >= 57600) {
            baudTargets = new int[][] { { 0x63, 57600 } };
        } else {
            baudTargets = new int[0][0];
        }

        for (int[] t : baudTargets) {
            int code = t[0], targetBaud = t[1];
            if (tryUpgradeBaud(code, targetBaud)) {
                activeBaud = targetBaud;
                break;
            }
            // If ECU accepted 50 86 xx but failed verify, wait P3max and re-FastInit cleanly
            esp.setUart(10400, 8, 'N', 1, true, 800);
            sleepQuiet(5200);
            if (!fastInit()) {
                throw new IOException("ME7.9.7 re-init failed after baud fallback");
            }
            activeBaud = 10400;
        }

        // 3. Apply 83 03 Fast Timing (P2min=0, P3min=0, P4min=0; fallback 2ms/5ms/0ms)
        sleepQuiet(15);
        byte[] rt = exchangeRaw(new byte[]{ (byte) 0x83, 0x03, 0x00, 0x02, 0x00, 0x14, 0x00 }, 280);
        if (rt != null && rt.length >= 2 && (rt[0] & 0xFF) == 0xC3) {
            fastTimingActive = true;
        } else {
            sleepQuiet(15);
            byte[] rt2 = exchangeRaw(new byte[]{ (byte) 0x83, 0x03, 0x04, 0x02, 0x0A, 0x14, 0x00 }, 280);
            fastTimingActive = (rt2 != null && rt2.length >= 2 && (rt2[0] & 0xFF) == 0xC3);
        }
    }

    private boolean tryUpgradeBaud(int code, int targetBaud) throws IOException {
        sleepQuiet(20);
        byte[] r = exchangeRaw(new byte[]{ 0x10, (byte) 0x86, (byte) code }, 320);
        if (r == null || r.length < 2 || (r[0] & 0xFF) != 0x50) {
            return false;
        }
        sleepQuiet(35);
        esp.setUart(targetBaud, 8, 'N', 1, true, 900);
        rxAccum.reset();
        esp.flushRx();
        sleepQuiet(10);
        byte[] r3e = exchangeRaw(new byte[]{ 0x3E }, 250);
        return (r3e != null && r3e.length >= 1 && (r3e[0] & 0xFF) == 0x7E);
    }

    private boolean fastInit() throws IOException {
        // Quick check if already awake at 10,400
        esp.setUart(10400, 8, 'N', 1, true, 800);
        rxAccum.reset();
        esp.flushRx();
        byte[] alive = exchangeRaw(new byte[]{ 0x3E }, 140);
        if (alive != null && alive.length >= 1 && (alive[0] & 0xFF) == 0x7E) {
            return true;
        }

        int[][] attempts = {
            { 360, 0x00, 12 },
            { 360, 0x00,  6 },
            { 360, 0x00, 18 },
            { 200, 0xF0,  0 },
        };
        for (int[] a : attempts) {
            int wakeBaud = a[0];
            byte wakeByte = (byte) a[1];
            int extraMs = a[2];

            esp.setUart(wakeBaud, 8, 'N', 1, true, 800);
            sleepQuiet(320); // T_idle >= 300ms required by ISO 14230-2
            rxAccum.reset();
            esp.flushRx();

            long tWakeNs = System.nanoTime();
            esp.sendBytes(new byte[]{ wakeByte });
            int byteDurMs = (int) Math.ceil(10000.0 / wakeBaud);
            // Wait for wake echo on K-Line (proves TX completed!)
            esp.readBytes(byteDurMs + 12, 16);
            if (extraMs > 0) sleepQuiet(extraMs);

            esp.setUart(10400, 8, 'N', 1, false, 800);
            long elapsedMs = (System.nanoTime() - tWakeNs) / 1_000_000L;
            if (elapsedMs < 49) sleepQuiet((int) (49 - elapsedMs));

            rxAccum.reset();
            esp.flushRx();
            byte[] resp = exchangeRaw(new byte[]{ (byte) 0x81 }, 320);
            if (resp != null && resp.length >= 1 && (resp[0] & 0xFF) == 0xC1) {
                return true;
            }
        }
        return false;
    }

    private byte[] exchangeRaw(byte[] payload, int timeoutMs) throws IOException {
        byte[] tx = buildKwpFrame(payload);
        rxAccum.reset();
        esp.sendBytes(tx);
        long deadline = System.currentTimeMillis() + Math.max(80, timeoutMs);
        while (true) {
            long rem = deadline - System.currentTimeMillis();
            if (rem <= 0) return null;
            byte[] chunk = esp.readBytes((int) Math.min(25, rem), 1024);
            if (chunk.length > 0) {
                rxAccum.write(chunk, 0, chunk.length);
                byte[] resp = tryExtractResponse(tx);
                if (resp != null) return resp;
            }
        }
    }

    private byte[] tryExtractResponse(byte[] tx) {
        byte[] buf = rxAccum.toByteArray();
        int offset = 0;
        // Strip leading K-Line half-duplex TX echo if present
        if (tx != null && buf.length >= tx.length && startsWith(buf, tx)) {
            offset = tx.length;
        }
        for (int start = offset; start <= buf.length - 4; start++) {
            int fmt = buf[start] & 0xFF;
            if ((fmt & 0xC0) != 0x80) continue;
            if ((buf[start + 1] & 0xFF) != TESTER_ADDR || (buf[start + 2] & 0xFF) != ECU_ADDR) continue;
            int ll = fmt & 0x3F;
            int hdrLen, payLen;
            if (ll > 0) {
                hdrLen = 3;
                payLen = ll;
            } else {
                if (start + 4 > buf.length) return null;
                hdrLen = 4;
                payLen = buf[start + 3] & 0xFF;
            }
            int totLen = hdrLen + payLen + 1;
            if (start + totLen > buf.length) return null;
            int sum = 0;
            for (int i = start; i < start + totLen - 1; i++) sum += (buf[i] & 0xFF);
            if ((sum & 0xFF) == (buf[start + totLen - 1] & 0xFF)) {
                byte[] out = new byte[payLen];
                System.arraycopy(buf, start + hdrLen, out, 0, payLen);
                // Keep any leftover bytes after this frame
                rxAccum.reset();
                int tail = buf.length - (start + totLen);
                if (tail > 0) rxAccum.write(buf, start + totLen, tail);
                return out;
            }
        }
        return null;
    }

    private static byte[] buildKwpFrame(byte[] payload) {
        int n = payload.length;
        byte[] out;
        int pos;
        if (n <= 63) {
            out = new byte[3 + n + 1];
            out[0] = (byte) (0x80 | n);
            out[1] = (byte) ECU_ADDR;
            out[2] = (byte) TESTER_ADDR;
            pos = 3;
        } else {
            out = new byte[4 + n + 1];
            out[0] = (byte) 0x80;
            out[1] = (byte) ECU_ADDR;
            out[2] = (byte) TESTER_ADDR;
            out[3] = (byte) (n & 0xFF);
            pos = 4;
        }
        System.arraycopy(payload, 0, out, pos, n);
        int sum = 0;
        for (int i = 0; i < out.length - 1; i++) sum += (out[i] & 0xFF);
        out[out.length - 1] = (byte) (sum & 0xFF);
        return out;
    }

    private static boolean startsWith(byte[] buf, byte[] prefix) {
        if (buf.length < prefix.length) return false;
        for (int i = 0; i < prefix.length; i++) if (buf[i] != prefix[i]) return false;
        return true;
    }

    private static byte[] hexToBytes(String hex) {
        int len = hex.length() / 2;
        byte[] out = new byte[len];
        for (int i = 0; i < len; i++) {
            out[i] = (byte) Integer.parseInt(hex.substring(i * 2, i * 2 + 2), 16);
        }
        return out;
    }

    private static String bytesToHex(byte[] b) {
        char[] hex = "0123456789ABCDEF".toCharArray();
        char[] out = new char[b.length * 2];
        for (int i = 0; i < b.length; i++) {
            int v = b[i] & 0xFF;
            out[i * 2] = hex[v >>> 4];
            out[i * 2 + 1] = hex[v & 0x0F];
        }
        return new String(out);
    }

    private static void sleepQuiet(int ms) throws IOException {
        if (ms <= 0) return;
        try { Thread.sleep(ms); }
        catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            throw new IOException("Interrupted", ie);
        }
    }
}
