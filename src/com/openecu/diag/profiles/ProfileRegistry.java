package com.openecu.diag.profiles;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Central registry of all supported Vehicle / ECU profiles.
 * Register any future vehicle profile here in one line.
 */
public class ProfileRegistry {
    private static final Map<String, VehicleProfile> PROFILES = new LinkedHashMap<>();

    static {
        register(new BoschMe797CheryA21Profile());
        register(new GenericObd2Profile());
        register(new TrwAbsCheryA21Profile());
    }

    public static void register(VehicleProfile p) {
        PROFILES.put(p.getId(), p);
    }

    public static VehicleProfile get(String id) {
        VehicleProfile p = PROFILES.get(id);
        return (p != null) ? p : PROFILES.get(BoschMe797CheryA21Profile.ID);
    }

    public static List<VehicleProfile> all() {
        return new ArrayList<>(PROFILES.values());
    }

    public static JSONArray toJsonArray() {
        JSONArray arr = new JSONArray();
        for (VehicleProfile p : PROFILES.values()) {
            JSONObject j = new JSONObject();
            try {
                j.put("id", p.getId());
                j.put("name", p.getDisplayName());
                j.put("desc", p.getProtocolDescription());
                j.put("module", p.getModuleType());
                j.put("telemetry", p.supportsTelemetry());
                j.put("cylBalance", p.supportsCylinderBalance());
                j.put("dtc", p.supportsDtcRead());
                j.put("ecuInfo", p.supportsEcuInfo());
            } catch (Exception ignored) {}
            arr.put(j);
        }
        return arr;
    }
}
