package com.openecu.diag.model;

import org.json.JSONObject;

public class DtcEntry {
    public final String code;
    public final String statusHex;
    public final String description;
    public final String module;

    public DtcEntry(String code, String statusHex, String description, String module) {
        this.code = code;
        this.statusHex = statusHex;
        this.description = description;
        this.module = module;
    }

    public JSONObject toJson() {
        JSONObject j = new JSONObject();
        try {
            j.put("code", code);
            j.put("status", statusHex);
            j.put("desc", description);
            j.put("module", module);
        } catch (Exception ignored) {}
        return j;
    }
}
