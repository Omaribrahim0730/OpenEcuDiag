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
    private final Object rxLock = new Object();
    private final StringBuilder rxBuf = new StringBuilder(512);
    private volatile BluetoothSocket socket;
    private volatile InputStream in;
    private volatile OutputStream out;
    private volatile Thread rxThread;
    private volatile IOException rxErr;
    private volatile String lastSentCmd = null;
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
            this.rxErr = null;
            this.lastSentCmd = null;
            synchronized (rxLock) {
                rxBuf.setLength(0);
            }
            this.connected = true;
            startRxThread(this.in);
        }
    }

    private void startRxThread(final InputStream stream) {
        Thread t = new Thread(() -> {
            byte[] buf = new byte[512];
            try {
                while (connected && this.in == stream) {
                    int n = stream.read(buf); // Zero-sleep kernel-blocking read!
                    if (n < 0) {
                        synchronized (rxLock) {
                            if (this.in == stream) {
                                rxErr = new IOException("Socket closed by peer");
                                rxLock.notifyAll();
                            }
                        }
                        break;
                    }
                    if (n > 0) {
                        String chunk = new String(buf, 0, n, StandardCharsets.US_ASCII);
                        synchronized (rxLock) {
                            if (this.in == stream) {
                                if (rxBuf.length() > 4096) rxBuf.setLength(0);
                                rxBuf.append(chunk);
                                rxLock.notifyAll();
                            }
                        }
                    }
                }
            } catch (IOException e) {
                synchronized (rxLock) {
                    if (this.in == stream && connected) {
                        rxErr = e;
                        rxLock.notifyAll();
                    }
                }
            }
        }, "OpenEcu-ElmRx");
        t.setDaemon(true);
        t.setPriority(Thread.MAX_PRIORITY - 1);
        this.rxThread = t;
        t.start();
    }

    /**
     * Send an AT or OBD command and wait with zero polling sleep until ELM prompt '>' or timeoutMs.
     * When allowRepeat is true and cmd matches the previous command, sends a single '\r' (ELM repeat).
     */
    public String sendCommand(String cmd, int timeoutMs, boolean stripSpaces, boolean allowRepeat) throws IOException {
        synchronized (ioLock) {
            if (!isConnected() || in == null || out == null) {
                throw new IOException("ELM327 not connected");
            }
            try {
                String wireCmd = (allowRepeat && cmd != null && cmd.equals(lastSentCmd)) ? "" : cmd;
                synchronized (rxLock) {
                    if (rxErr != null) {
                        IOException err = rxErr;
                        if (isFatalSocketError(err)) closeInternal();
                        throw err;
                    }
                    rxBuf.setLength(0);
                }

                out.write((wireCmd + "\r").getBytes(StandardCharsets.US_ASCII));
                out.flush();

                long deadline = System.currentTimeMillis() + Math.max(200, timeoutMs);
                String raw;
                synchronized (rxLock) {
                    while (rxBuf.indexOf(">") < 0) {
                        if (rxErr != null) {
                            IOException err = rxErr;
                            if (isFatalSocketError(err)) closeInternal();
                            throw err;
                        }
                        if (Thread.currentThread().isInterrupted()) {
                            throw new IOException("Command interrupted");
                        }
                        long rem = deadline - System.currentTimeMillis();
                        if (rem <= 0) break;
                        try {
                            rxLock.wait(rem);
                        } catch (InterruptedException ie) {
                            Thread.currentThread().interrupt();
                            throw new IOException("Interrupted waiting for ELM", ie);
                        }
                    }
                    raw = rxBuf.toString();
                    rxBuf.setLength(0);
                }

                boolean gotPrompt = raw.indexOf('>') >= 0;
                if (gotPrompt && cmd != null && !cmd.isEmpty() && !cmd.startsWith("AT")) {
                    lastSentCmd = cmd;
                } else if (!gotPrompt || (cmd != null && cmd.startsWith("AT"))) {
                    lastSentCmd = null;
                }

                String res = raw.replace("\r", "").replace("\n", "").replace(">", "");
                if (stripSpaces) res = res.replace(" ", "");
                return res.trim();
            } catch (IOException e) {
                lastSentCmd = null;
                if (isFatalSocketError(e)) {
                    closeInternal();
                }
                throw e;
            }
        }
    }

    public String sendCommand(String cmd, int timeoutMs, boolean stripSpaces) throws IOException {
        return sendCommand(cmd, timeoutMs, stripSpaces, false);
    }

    public String sendCommand(String cmd, int timeoutMs) throws IOException {
        return sendCommand(cmd, timeoutMs, true, false);
    }

    /** Fast poll helper: uses ELM '\r' repeat when polling the same PID consecutively. */
    public String sendFastPoll(String cmd, int timeoutMs) throws IOException {
        return sendCommand(cmd, timeoutMs, true, true);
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
        lastSentCmd = null;
        safeClose(in);
        safeClose(out);
        safeClose(socket);
        in = null;
        out = null;
        socket = null;
        Thread t = rxThread;
        rxThread = null;
        if (t != null) t.interrupt();
        synchronized (rxLock) {
            rxBuf.setLength(0);
            rxLock.notifyAll();
        }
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
