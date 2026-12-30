package com.openecu.diag.profiles;

import com.openecu.diag.model.CylinderBalance;
import com.openecu.diag.model.DtcEntry;
import com.openecu.diag.model.TelemetryFrame;
import com.openecu.diag.transport.ElmTransport;
import java.io.IOException;
import java.util.List;
import java.util.Map;

/**
 * Modular ECU / Vehicle profile interface.
 * To add a new car or ECU in the future, implement this interface and register it in ProfileRegistry.
 */
public interface VehicleProfile {
    String getId();
    String getDisplayName();
    String getProtocolDescription();
    String getModuleType(); // "ENGINE" or "ABS"

    boolean supportsTelemetry();
    boolean supportsCylinderBalance();
    boolean supportsDtcRead();
    boolean supportsDtcClear();
    boolean supportsEcuInfo();
    default boolean supportsActuatorTests() { return false; }

    /** Initialize ELM327 protocol parameters and open diagnostic session. Returns status/init summary. */
    String initSession(ElmTransport elm) throws IOException;

    /** Recover from ECU session drop (e.g. crank/glitch) without dropping Bluetooth socket. */
    boolean recoverSession(ElmTransport elm) throws IOException;

    /** Cleanly close diagnostic session (e.g. KWP2000 0x82) before switching modules or disconnecting. */
    void closeSession(ElmTransport elm);

    /** Poll one live telemetry frame. Returns null if frame was temporarily invalid/no-data. */
    TelemetryFrame pollTelemetry(ElmTransport elm, long sessionStartMs) throws IOException;

    /** Poll one live per-cylinder firing balance frame (if supported). */
    CylinderBalance pollCylinderBalance(ElmTransport elm) throws IOException;

    /** Read all stored DTCs. */
    List<DtcEntry> readDtcs(ElmTransport elm) throws IOException;

    /** Clear all stored DTCs. Returns true if positive confirmation received. */
    boolean clearDtcs(ElmTransport elm) throws IOException;

    /** Read ECU identification strings (SW, HW, date, car match, odometer, etc.). */
    Map<String, String> readEcuInfo(ElmTransport elm) throws IOException;

    /** Run a KOEO actuator test (e.g. KWP2000 30 xx) for durationSec seconds. Returns status message. */
    default String runActuatorTest(ElmTransport elm, String actuatorId, int durationSec,
                                   java.util.concurrent.atomic.AtomicBoolean cancelFlag) throws IOException {
        throw new IOException("Actuator tests not supported on " + getDisplayName());
    }
}
