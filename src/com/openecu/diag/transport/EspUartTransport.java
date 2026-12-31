package com.openecu.diag.transport;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.SocketTimeoutException;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;

/**
 * Pure-Java Android ULL-RUDP Wireless UART client for the ESP-01S Bridge (UDP Port 23).
 *
 * Wire-compatible with ESP-01S Bridge v7.1.1:
 *  - 8-byte LE header: magic(0xA5), pktType(u8), seq(u16), ack(u16), prevLen(u8), flags(u8)
 *  - Binds UDP socket directly to Android's TRANSPORT_WIFI Network via ConnectivityManager
 *    so ESP-01S works simultaneously alongside 4G/5G cellular internet with ZERO root required.
 *  - Implements N-1 piggybacked FEC recovery, RX reordering, Fast-ARQ retransmit, and keepalive PING.
 */
public class EspUartTransport {
    public static final int DATA_PORT = 23;

    private static final int ULL_MAGIC    = 0xA5;
    private static final int PKT_SYN      = 0x01;
    private static final int PKT_SYN_ACK  = 0x02;
    private static final int PKT_DATA     = 0x03;
    private static final int PKT_ACK      = 0x04;
    private static final int PKT_PING     = 0x05;
    private static final int PKT_PONG     = 0x06;
    private static final int PKT_UART_SET = 0x07;
    private static final int PKT_UART_ACK = 0x08;
    private static final int PKT_RST      = 0x09;

    private static final int FLAG_NONE    = 0x00;
    private static final int FLAG_NACK    = 0x01;
    private static final int HDR_SIZE     = 8;
    private static final int MAX_REDUNDANT = 128;
    private static final int UART_CTL_PURGE_RX = 0x01;

    private static final long[] ARQ_RTO_MS = { 14, 21, 28, 42, 65, 80 };

    private static class TxEntry {
        final int seq;
        final int pktType;
        final byte[] prevData;
        final byte[] payload;
        long lastSentMs;
        int retries;
        TxEntry(int seq, int pktType, byte[] prevData, byte[] payload, long nowMs) {
            this.seq = seq;
            this.pktType = pktType;
            this.prevData = prevData;
            this.payload = payload;
            this.lastSentMs = nowMs;
            this.retries = 0;
        }
    }

    private final Object udpLock = new Object();
    private final Object rxLock = new Object();
    private final Object uartAckLock = new Object();

    private volatile DatagramSocket socket;
    private volatile InetAddress targetAddr;
    private volatile String connectedHost = "";
    private volatile boolean connected = false;
    private volatile boolean running = false;

    private int txNextSeq = 1;
    private int rxExpectedSeq = 1;
    private byte[] lastSentDataPayload = new byte[0];
    private int lastSentDataSeq = -1;

    private final Map<Integer, TxEntry> txWindow = new HashMap<>();
    private final Map<Integer, byte[]> rxReorder = new HashMap<>();
    private final ByteArrayOutputStream rxStream = new ByteArrayOutputStream(2048);

    private volatile int pendingUartSeq = -1;
    private volatile boolean uartAckReceived = false;
    private volatile long lastRxMs = 0;
    private volatile long lastTxMs = 0;
    private volatile int lastRssiDbm = 0;
    private volatile double avgRttMs = 0.0;
    private volatile long lastPingToken = 0;
    private volatile long lastPingSentNs = 0;

    private Thread rxThread;
    private Thread arqThread;

    public boolean isConnected() {
        return connected && running && socket != null && !socket.isClosed();
    }

    public String getConnectedHost() {
        return connectedHost;
    }

    public int getLastRssiDbm() { return lastRssiDbm; }
    public double getAvgRttMs() { return avgRttMs; }

    public void connect(Context ctx, String host, int initialBaud) throws IOException {
        close();
        if (host == null || host.trim().isEmpty()) host = "192.168.4.1";
        host = host.trim();

        InetAddress addr = InetAddress.getByName(host);
        DatagramSocket sock = new DatagramSocket();
        try {
            sock.setTrafficClass(0xB8); // DSCP EF (low-latency voice)
        } catch (Throwable ignored) {}
        try {
            sock.setReceiveBufferSize(65536);
            sock.setSendBufferSize(65536);
        } catch (Throwable ignored) {}

        // Bind UDP socket directly to Wi-Fi Network so ESP works even while 4G/5G is default!
        if (ctx != null) {
            bindToWifiNetwork(ctx, sock);
        }

        byte[] cfgPayload = packUartCfg(initialBaud, 8, 'N', 1, true);
        byte[] synPkt = buildPacket(PKT_SYN, 0, 0, FLAG_NONE, null, cfgPayload);
        DatagramPacket txPkt = new DatagramPacket(synPkt, synPkt.length, addr, DATA_PORT);
        byte[] rxBuf = new byte[1024];
        DatagramPacket rxPkt = new DatagramPacket(rxBuf, rxBuf.length);

        boolean gotSynAck = false;
        sock.setSoTimeout(260);
        for (int attempt = 0; attempt < 6 && !gotSynAck; attempt++) {
            sock.send(txPkt);
            long deadline = System.currentTimeMillis() + 260;
            while (System.currentTimeMillis() < deadline) {
                try {
                    sock.receive(rxPkt);
                    if (!addr.equals(rxPkt.getAddress())) continue;
                    int len = rxPkt.getLength();
                    if (len >= HDR_SIZE && (rxBuf[0] & 0xFF) == ULL_MAGIC && (rxBuf[1] & 0xFF) == PKT_SYN_ACK) {
                        gotSynAck = true;
                        break;
                    }
                } catch (SocketTimeoutException ste) {
                    break;
                }
            }
        }

        if (!gotSynAck) {
            try { sock.close(); } catch (Throwable ignored) {}
            throw new IOException("No ESP-01S ULL-RUDP response from " + host + ":" + DATA_PORT
                    + " (connect phone Wi-Fi to ESP-01S_Bridge)");
        }

        synchronized (udpLock) {
            this.socket = sock;
            this.targetAddr = addr;
            this.connectedHost = host;
            this.txNextSeq = 1;
            this.rxExpectedSeq = 1;
            this.lastSentDataPayload = new byte[0];
            this.lastSentDataSeq = -1;
            this.txWindow.clear();
            this.rxReorder.clear();
            this.pendingUartSeq = -1;
            this.uartAckReceived = false;
            long now = System.currentTimeMillis();
            this.lastRxMs = now;
            this.lastTxMs = now;
        }
        synchronized (rxLock) {
            this.rxStream.reset();
        }

        sock.setSoTimeout(250);
        this.running = true;
        this.connected = true;
        startThreads(sock);
    }

    private void bindToWifiNetwork(Context ctx, DatagramSocket sock) {
        try {
            ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return;
            Network[] nets = cm.getAllNetworks();
            if (nets == null) return;
            for (Network n : nets) {
                NetworkCapabilities nc = cm.getNetworkCapabilities(n);
                if (nc != null && nc.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                    n.bindSocket(sock);
                    return;
                }
            }
        } catch (Throwable ignored) {}
    }

    private void startThreads(final DatagramSocket sock) {
        rxThread = new Thread(() -> rxLoop(sock), "OpenEcu-EspRx");
        rxThread.setDaemon(true);
        rxThread.setPriority(Thread.MAX_PRIORITY - 1);
        rxThread.start();

        arqThread = new Thread(() -> arqLoop(sock), "OpenEcu-EspArq");
        arqThread.setDaemon(true);
        arqThread.start();
    }

    public boolean setUart(int baud, int bits, char parity, int stops, boolean purge, int waitAckMs) throws IOException {
        if (!isConnected()) throw new IOException("ESP-01S bridge not connected");
        byte[] payload = packUartCfg(baud, bits, parity, stops, purge);
        int seq;
        synchronized (uartAckLock) {
            uartAckReceived = false;
        }
        synchronized (udpLock) {
            seq = txNextSeq;
            txNextSeq = (txNextSeq + 1) & 0xFFFF;
            pendingUartSeq = seq;
            TxEntry e = new TxEntry(seq, PKT_UART_SET, null, payload, System.currentTimeMillis());
            txWindow.put(seq, e);
            sendRawLocked(PKT_UART_SET, seq, FLAG_NONE, null, payload);
        }
        if (purge) flushRx();

        long deadline = System.currentTimeMillis() + Math.max(100, waitAckMs);
        synchronized (uartAckLock) {
            while (!uartAckReceived && isConnected()) {
                long rem = deadline - System.currentTimeMillis();
                if (rem <= 0) break;
                try { uartAckLock.wait(rem); }
                catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    throw new IOException("Interrupted waiting for UART_ACK", ie);
                }
            }
            return uartAckReceived;
        }
    }

    public void sendBytes(byte[] data) throws IOException {
        if (!isConnected()) throw new IOException("ESP-01S bridge not connected");
        if (data == null || data.length == 0) return;
        synchronized (udpLock) {
            int seq = txNextSeq;
            txNextSeq = (txNextSeq + 1) & 0xFFFF;
            int prevSeq = (seq - 1) & 0xFFFF;
            byte[] prevData = (lastSentDataSeq == prevSeq && lastSentDataPayload.length > 0
                    && lastSentDataPayload.length <= MAX_REDUNDANT) ? lastSentDataPayload : null;
            TxEntry e = new TxEntry(seq, PKT_DATA, prevData, data, System.currentTimeMillis());
            txWindow.put(seq, e);
            lastSentDataSeq = seq;
            lastSentDataPayload = data;
            sendRawLocked(PKT_DATA, seq, FLAG_NONE, prevData, data);
        }
    }

    public byte[] readBytes(int timeoutMs, int maxBytes) throws IOException {
        long deadline = System.currentTimeMillis() + Math.max(1, timeoutMs);
        synchronized (rxLock) {
            while (rxStream.size() == 0 && isConnected()) {
                long rem = deadline - System.currentTimeMillis();
                if (rem <= 0) break;
                try { rxLock.wait(rem); }
                catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    throw new IOException("Interrupted reading ESP RX", ie);
                }
            }
            int avail = rxStream.size();
            if (avail == 0) return new byte[0];
            byte[] all = rxStream.toByteArray();
            if (avail <= maxBytes) {
                rxStream.reset();
                return all;
            }
            byte[] out = new byte[maxBytes];
            System.arraycopy(all, 0, out, 0, maxBytes);
            rxStream.reset();
            rxStream.write(all, maxBytes, avail - maxBytes);
            return out;
        }
    }

    public void flushRx() {
        synchronized (rxLock) {
            rxStream.reset();
        }
    }

    private void rxLoop(DatagramSocket sock) {
        byte[] buf = new byte[2048];
        DatagramPacket pkt = new DatagramPacket(buf, buf.length);
        while (running && socket == sock && !sock.isClosed()) {
            try {
                sock.receive(pkt);
                if (!targetAddr.equals(pkt.getAddress())) continue;
                int len = pkt.getLength();
                if (len < HDR_SIZE) continue;
                if ((buf[0] & 0xFF) != ULL_MAGIC) continue;

                int pktType = buf[1] & 0xFF;
                int seq     = (buf[2] & 0xFF) | ((buf[3] & 0xFF) << 8);
                int ack     = (buf[4] & 0xFF) | ((buf[5] & 0xFF) << 8);
                int prevLen = buf[6] & 0xFF;
                int flags   = buf[7] & 0xFF;

                lastRxMs = System.currentTimeMillis();

                if (pktType == PKT_RST) {
                    connected = false;
                    notifyAllWaiters();
                    break;
                }

                processIncomingAck(ack, flags);

                int bodyLen = len - HDR_SIZE;
                if (prevLen > bodyLen) continue;

                if (pktType == PKT_UART_ACK) {
                    synchronized (udpLock) {
                        if (pendingUartSeq >= 0 && seqDiff(ack, pendingUartSeq) >= 0) {
                            pendingUartSeq = -1;
                            synchronized (uartAckLock) {
                                uartAckReceived = true;
                                uartAckLock.notifyAll();
                            }
                        }
                    }
                    continue;
                }

                if (pktType == PKT_PONG) {
                    int off = HDR_SIZE + prevLen;
                    int curLen = bodyLen - prevLen;
                    if (curLen >= 4) {
                        long tok = (buf[off] & 0xFFL) | ((buf[off + 1] & 0xFFL) << 8)
                                | ((buf[off + 2] & 0xFFL) << 16) | ((buf[off + 3] & 0xFFL) << 24);
                        if (tok == lastPingToken && lastPingSentNs > 0) {
                            double rtt = (System.nanoTime() - lastPingSentNs) / 1_000_000.0;
                            avgRttMs = (avgRttMs == 0.0) ? rtt : (avgRttMs * 0.8 + rtt * 0.2);
                        }
                    }
                    if (curLen >= 10) {
                        int rssi = buf[off + 8]; // signed i8
                        if (rssi >= -120 && rssi <= -5) lastRssiDbm = rssi;
                    }
                    continue;
                }

                if (pktType == PKT_DATA) {
                    int prevSeq = (seq - 1) & 0xFFFF;
                    int curLen = bodyLen - prevLen;
                    ByteArrayOutputStream delivered = null;
                    boolean needNack = false;

                    synchronized (udpLock) {
                        if (prevLen > 0 && seqDiff(prevSeq, rxExpectedSeq) >= 0 && !rxReorder.containsKey(prevSeq)) {
                            byte[] prevBytes = new byte[prevLen];
                            System.arraycopy(buf, HDR_SIZE, prevBytes, 0, prevLen);
                            rxReorder.put(prevSeq, prevBytes);
                        }
                        if (seqDiff(seq, rxExpectedSeq) >= 0 && !rxReorder.containsKey(seq)) {
                            byte[] curBytes = new byte[curLen];
                            if (curLen > 0) System.arraycopy(buf, HDR_SIZE + prevLen, curBytes, 0, curLen);
                            rxReorder.put(seq, curBytes);
                        }
                        while (rxReorder.containsKey(rxExpectedSeq)) {
                            byte[] chunk = rxReorder.remove(rxExpectedSeq);
                            rxExpectedSeq = (rxExpectedSeq + 1) & 0xFFFF;
                            if (chunk != null && chunk.length > 0) {
                                if (delivered == null) delivered = new ByteArrayOutputStream(chunk.length);
                                delivered.write(chunk, 0, chunk.length);
                            }
                        }
                        needNack = !rxReorder.isEmpty();
                        sendRawLocked(PKT_ACK, 0, needNack ? FLAG_NACK : FLAG_NONE, null, null);
                    }

                    if (delivered != null && delivered.size() > 0) {
                        byte[] bytes = delivered.toByteArray();
                        synchronized (rxLock) {
                            if (rxStream.size() > 16384) rxStream.reset();
                            rxStream.write(bytes, 0, bytes.length);
                            rxLock.notifyAll();
                        }
                    }
                }
            } catch (SocketTimeoutException ignored) {
                // Normal poll wakeup
            } catch (Throwable t) {
                if (running) {
                    connected = false;
                    notifyAllWaiters();
                }
                break;
            }
        }
    }

    private void processIncomingAck(int ack, int flags) {
        synchronized (udpLock) {
            Iterator<Map.Entry<Integer, TxEntry>> it = txWindow.entrySet().iterator();
            while (it.hasNext()) {
                Map.Entry<Integer, TxEntry> en = it.next();
                if (seqDiff(ack, en.getKey()) >= 0) {
                    if (en.getValue().pktType == PKT_UART_SET && en.getKey() == pendingUartSeq) {
                        pendingUartSeq = -1;
                        synchronized (uartAckLock) {
                            uartAckReceived = true;
                            uartAckLock.notifyAll();
                        }
                    }
                    it.remove();
                }
            }
            if ((flags & FLAG_NACK) != 0) {
                int missing = (ack + 1) & 0xFFFF;
                TxEntry e = txWindow.get(missing);
                if (e != null) {
                    e.retries++;
                    e.lastSentMs = System.currentTimeMillis();
                    int f = ((Math.min(7, e.retries)) << 4);
                    try { sendRawLocked(e.pktType, e.seq, f, e.prevData, e.payload); } catch (Throwable ignored) {}
                }
            }
        }
    }

    private void arqLoop(DatagramSocket sock) {
        while (running && socket == sock && !sock.isClosed()) {
            try {
                Thread.sleep(10);
                long now = System.currentTimeMillis();
                if (now - lastRxMs > 4500) {
                    connected = false;
                    notifyAllWaiters();
                    break;
                }
                synchronized (udpLock) {
                    for (TxEntry e : txWindow.values()) {
                        long rto = ARQ_RTO_MS[Math.min(e.retries, ARQ_RTO_MS.length - 1)];
                        if (now - e.lastSentMs >= rto) {
                            e.retries++;
                            e.lastSentMs = now;
                            int f = ((Math.min(7, e.retries)) << 4);
                            try { sendRawLocked(e.pktType, e.seq, f, e.prevData, e.payload); } catch (Throwable ignored) {}
                        }
                    }
                    if (now - lastTxMs >= 140) {
                        long tok = (System.nanoTime() / 1000L) & 0xFFFFFFFFL;
                        lastPingToken = tok;
                        lastPingSentNs = System.nanoTime();
                        byte[] p = new byte[] {
                            (byte) (tok & 0xFF), (byte) ((tok >> 8) & 0xFF),
                            (byte) ((tok >> 16) & 0xFF), (byte) ((tok >> 24) & 0xFF)
                        };
                        try { sendRawLocked(PKT_PING, 0, FLAG_NONE, null, p); } catch (Throwable ignored) {}
                    }
                }
            } catch (InterruptedException ie) {
                break;
            } catch (Throwable ignored) {}
        }
    }

    private void sendRawLocked(int pktType, int seq, int flags, byte[] prevData, byte[] payload) throws IOException {
        DatagramSocket s = socket;
        InetAddress addr = targetAddr;
        if (s == null || addr == null || s.isClosed()) throw new IOException("ESP UDP socket closed");
        int ack = (rxExpectedSeq - 1) & 0xFFFF;
        byte[] pkt = buildPacket(pktType, seq, ack, flags, prevData, payload);
        s.send(new DatagramPacket(pkt, pkt.length, addr, DATA_PORT));
        lastTxMs = System.currentTimeMillis();
    }

    private static byte[] buildPacket(int pktType, int seq, int ack, int flags, byte[] prevData, byte[] payload) {
        int pLen = (prevData != null) ? prevData.length : 0;
        int dLen = (payload != null) ? payload.length : 0;
        byte[] out = new byte[HDR_SIZE + pLen + dLen];
        out[0] = (byte) ULL_MAGIC;
        out[1] = (byte) (pktType & 0xFF);
        out[2] = (byte) (seq & 0xFF);
        out[3] = (byte) ((seq >> 8) & 0xFF);
        out[4] = (byte) (ack & 0xFF);
        out[5] = (byte) ((ack >> 8) & 0xFF);
        out[6] = (byte) (pLen & 0xFF);
        out[7] = (byte) (flags & 0xFF);
        if (pLen > 0) System.arraycopy(prevData, 0, out, HDR_SIZE, pLen);
        if (dLen > 0) System.arraycopy(payload, 0, out, HDR_SIZE + pLen, dLen);
        return out;
    }

    private static byte[] packUartCfg(int baud, int bits, char parity, int stops, boolean purge) {
        byte[] b = new byte[8];
        b[0] = (byte) (baud & 0xFF);
        b[1] = (byte) ((baud >> 8) & 0xFF);
        b[2] = (byte) ((baud >> 16) & 0xFF);
        b[3] = (byte) ((baud >> 24) & 0xFF);
        b[4] = (byte) (bits & 0xFF);
        b[5] = (byte) (parity & 0xFF);
        b[6] = (byte) (stops & 0xFF);
        b[7] = (byte) (purge ? UART_CTL_PURGE_RX : 0);
        return b;
    }

    private static int seqDiff(int a, int b) {
        int d = (a - b) & 0xFFFF;
        return (d >= 0x8000) ? (d - 0x10000) : d;
    }

    private void notifyAllWaiters() {
        synchronized (rxLock) { rxLock.notifyAll(); }
        synchronized (uartAckLock) { uartAckLock.notifyAll(); }
    }

    public void close() {
        running = false;
        connected = false;
        DatagramSocket s = socket;
        if (s != null && !s.isClosed()) {
            try {
                synchronized (udpLock) {
                    sendRawLocked(PKT_RST, 0, FLAG_NONE, null, null);
                }
            } catch (Throwable ignored) {}
            try { s.close(); } catch (Throwable ignored) {}
        }
        socket = null;
        notifyAllWaiters();
        if (rxThread != null) { rxThread.interrupt(); rxThread = null; }
        if (arqThread != null) { arqThread.interrupt(); arqThread = null; }
    }
}
