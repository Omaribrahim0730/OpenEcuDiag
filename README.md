# OpenECU Diag (Android)

A lightweight, modular, standalone Android diagnostic, logging, and tuning app for **ELM327 v1.5+ Bluetooth** adapters — built around verified reverse-engineered protocols for **Chery A21 (Bosch ME7.9.7 + TRW 46-pin ABS)** and designed with a pluggable `VehicleProfile` architecture so any other vehicle/ECU can be added cleanly.

## Features
- **Bulletproof Background Logger:** True Android `ForegroundService` + `WakeLock` + 25 s stall alerts, saving organized CSV logs to `/storage/emulated/0/Documents/CheryA21_Logs/` with automatic `ATPC + 6.2 s P3max` KWP2000 session recovery after cranking or K-Line glitches.
- **Live Garage HUD:** High-contrast `STFT`, `LTFT`, `rka`, `O2`, `MAP`, `MAF`, `ECT`, `IAT`, `Ign`, `EVAP`, live 4-cylinder knock retard, 40 s scrolling chart, and optional Android Text-to-Speech (TTS) readout / knock alerts.
- **Calibrated Active Cylinder Variation (`21 02`):** Live 4-cylinder 180° firing segment balance meter (`4 µs` resolution, calibrated firing order `1–3–4–2`), dip/misfire counters (`>200 µs` & `>400 µs`), and Petrol vs. CNG baseline snapshot compare.
- **Log Organizer, Interactive Charts & Auto-Analyzer:** Search/filter/tag/rename/delete saved logs, zoomable multi-channel Canvas graphs, idle trim (`EVAP = 0` vs `EVAP > 0`), O2 switching symmetry, knock by RPM band, and high-load pull detection.
- **CNG Map Tuner:** Live `8×7` (`RPM × MAP`) fuel-trim heatmap + Petrol-vs-CNG log diff calculator.
- **Engine ECU & TRW ABS DTC Manager:** Read/clear Engine DTCs (`18 00 FF 00` / `14 FF 00`), ECU ID/Odometer/Engine Hours (`1A 94/9F/99`, `21 A0/A1`), and **TRW 46-pin ABS CAN 500 kbps** (`0x724 → 0x734`, `ATFC SM 1`) multi-frame DTC read & clear with fault descriptions.

## Modular Architecture
```text
src/com/openecu/diag/
├── model/          # TelemetryFrame, CylinderBalance, DtcEntry
├── transport/      # ElmTransport (Bluetooth RFCOMM + timeouts + P3max reset)
├── profiles/       # VehicleProfile interface + ProfileRegistry
│   ├── BoschMe797CheryA21Profile.java   # KWP2000 Fast Init (119B 21 01 + 21 02)
│   ├── GenericObd2Profile.java          # Standard SAE J1979 Mode 01/03/04 (any car)
│   └── TrwAbsCheryA21Profile.java       # CAN 500k ISO-TP (0x724 -> 0x734)
├── storage/        # LogRepository (Documents/CheryA21_Logs + native analyzer)
├── service/        # DiagForegroundService (ForegroundService, WakeLock, TTS)
└── ui/             # MainActivity (WebView + @JavascriptInterface bridge)
assets/www/index.html   # Zero-dependency dark-mode SPA dashboard
```

### Adding Another Car / ECU
1. Create a new class in `src/com/openecu/diag/profiles/` implementing `VehicleProfile`.
2. Register it in `ProfileRegistry.java` (one line).
3. Run `bash build.sh` to compile and sign the APK.

## Building on Android / Linux
Requires `aapt2`, `javac` (JDK 8+), `d8`, `apksigner`, `python3`, and an Android platform jar:
```bash
bash build.sh
```
The signed APK is output to `build/OpenEcuDiag.apk` (keystore `openecu_release.jks` is auto-generated locally and excluded from Git).

## Documentation
See `docs/Chery_A21_Bosch_ME797_ELM327_Reference.md` for the complete verified Bosch ME7.9.7 119-byte `21 01` map, calibrated `21 02` cylinder mapping, and ELM327 KWP2000 / TRW ABS protocol reference.
