package com.openecu.diag.transport;

import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothSocket;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.UUID;

/**
 * Thread-safe, exception-hardened Bluetooth SPP transport for ELM327 v1.5+ adapters.
 */
public class ElmTransport {
    private static final UUID SPP_UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");

    private final Object ioLock = new Object();
    private volatile BluetoothSocket socket;
    private volatile InputStream in;
    private volatile OutputStream out;
    private volatile String connectedMac = "";
    private volatile boolean connected = false;

    public boolean isConnected() {
        BluetoothSocket s = socket;
        return connected && s != null && s.isConnected();
    }

    public String getConnectedMac() {
        return connectedMac;
    }

    public void connect(BluetoothAdapter adapter, String mac) throws IOException {
        synchronized (ioLock) {
            closeInternal();
            if (adapter == null) throw new IOException("Bluetooth adapter unavailable");
            if (!adapter.isEnabled()) throw new IOException("Bluetooth is turned OFF");
            if (mac == null || mac.trim().isEmpty()) throw new IOException("No ELM327 MAC address selected");

            try {
                if (adapter.isDiscovering()) adapter.cancelDiscovery();
            } catch (SecurityException ignored) {}

            BluetoothDevice dev;
            try {
                dev = adapter.getRemoteDevice(mac.trim().toUpperCase());
            } catch (IllegalArgumentException e) {
                throw new IOException("Invalid Bluetooth MAC: " + mac, e);
            }

            BluetoothSocket s = null;
            IOException firstErr = null;
            try {
                s = dev.createInsecureRfcommSocketToServiceRecord(SPP_UUID);
                s.connect();
            } catch (Throwable e1) {
                firstErr = (e1 instanceof IOException) ? (IOException) e1 : new IOException(e1.getMessage(), e1);
                safeClose(s);
                s = null;
                try {
                    Method m = dev.getClass().getMethod("createRfcommSocket", int.class);
                    s = (BluetoothSocket) m.invoke(dev, 1);
                    if (s == null) throw new IOException("RFCOMM ch1 socket null");
                    s.connect();
                } catch (Throwable e2) {
                    safeClose(s);
                    throw new IOException("Bluetooth connect failed (" + firstErr.getMessage() + " / ch1: " + e2.getMessage() + ")", e2);
                }
            }

            this.socket = s;
            this.in = s.getInputStream();
            this.out = s.getOutputStream();
            this.connectedMac = mac.trim().toUpperCase();
            this.connected = true;
        }
    }

    /**
     * Send an AT or OBD command and read until ELM prompt '>' or timeoutMs.
     * Returns raw string with CR/LF/prompt stripped (spaces optional via stripSpaces).
     */
    public String sendCommand(String cmd, int timeoutMs, boolean stripSpaces) throws IOException {
        synchronized (ioLock) {
            if (!isConnected() || in == null || out == null) {
                throw new IOException("ELM327 not connected");
            }
            try {
                // Drain any stale bytes waiting in RX buffer
                while (in.available() > 0) {
                    int skipped = in.read();
                    if (skipped < 0) break;
                }
                out.write((cmd + "\r").getBytes(StandardCharsets.US_ASCII));
                out.flush();

                StringBuilder sb = new StringBuilder(320);
                long deadline = System.currentTimeMillis() + Math.max(200, timeoutMs);
                byte[] buf = new byte[512];
                while (System.currentTimeMillis() < deadline) {
                    if (Thread.currentThread().isInterrupted()) {
                        throw new IOException("Command interrupted");
                    }
                    int avail = in.available();
                    if (avail > 0) {
                        int n = in.read(buf, 0, Math.min(avail, buf.length));
                        if (n < 0) throw new IOException("Socket closed by peer");
                        if (n > 0) {
                            sb.append(new String(buf, 0, n, StandardCharsets.US_ASCII));
                            if (sb.indexOf(">") >= 0) break;
                        }
                    } else {
                        try {
                            Thread.sleep(5);
                        } catch (InterruptedException ie) {
                            Thread.currentThread().interrupt();
                            throw new IOException("Interrupted waiting for ELM", ie);
                        }
                    }
                }
                String res = sb.toString().replace("\r", "").replace("\n", "").replace(">", "");
                if (stripSpaces) res = res.replace(" ", "");
                return res.trim();
            } catch (IOException e) {
                if (isFatalSocketError(e)) {
                    closeInternal();
                }
                throw e;
            }
        }
    }

    public String sendCommand(String cmd, int timeoutMs) throws IOException {
        return sendCommand(cmd, timeoutMs, true);
    }

    public boolean pingElm() {
        try {
            String rv = sendCommand("ATRV", 1500, true);
            return rv != null && rv.contains("V");
        } catch (Throwable t) {
            return false;
        }
    }

    public String readVoltage() {
        try {
            return sendCommand("ATRV", 1500, true);
        } catch (Throwable t) {
            return "";
        }
    }

    public void protocolCloseAndWait(int silentMs) throws IOException {
        synchronized (ioLock) {
            try {
                sendCommand("ATPC", 1200, true);
            } catch (IOException ignored) {}
            if (silentMs > 0) {
                try {
                    Thread.sleep(silentMs);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    throw new IOException("Interrupted during silent reset pause", ie);
                }
            }
        }
    }

    public void close() {
        synchronized (ioLock) {
            closeInternal();
        }
    }

    private void closeInternal() {
        connected = false;
        safeClose(in);
        safeClose(out);
        safeClose(socket);
        in = null;
        out = null;
        socket = null;
    }

    private static boolean isFatalSocketError(IOException e) {
        String m = e.getMessage();
        if (m == null) return false;
        String lo = m.toLowerCase();
        return lo.contains("broken pipe") || lo.contains("closed") || lo.contains("reset") || lo.contains("not connected");
    }

    private static void safeClose(java.io.Closeable c) {
        if (c != null) {
            try { c.close(); } catch (Throwable ignored) {}
        }
    }
}
