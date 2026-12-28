# Chery A21 — Bosch ME7.9.7 ECU & ELM327 Complete Technical Reference

> **Vehicle:** Chery A21 (Fora / Elara) — Engine **SQR481F** (1.6L DOHC 16V, non-VVT, Speed-Density T-MAP, Electronic Throttle Control, Euro-2/3 single upstream O2)
> **ECU Hardware:** Bosch ME7.9.7 (`0261208885`, ST10F275 MCU)
> **Tested Software Versions:**
> - Car A: `1037383209` (build `2008-06-05`)
> - Car B: `1037400152` (build `2010-10-16`)
> **Verified Adapter:** Genuine / v1.5 ELM327 Bluetooth (`00:1D:A5:08:B7:16`) supporting full `ATAL`, `ATWM`, `ATSP5`, `ATSH`, and CAN flow control (`AT FC`). *(Cheap fake clones fail KWP2000 fast-init / long frames >7 bytes.)*
> **OBD-II Port Pins Populated:** Pin 4 (Chassis GND), Pin 5 (Signal GND), Pin 6 (CAN-H, ABS), Pin 7 (K-Line, Engine ECU), Pin 14 (CAN-L, ABS), Pin 16 (+12V Battery).
> **Dataset Used for Verification:** 32,763 live `21 01` frames (KOEO, cold start, warm idle, WOT to 5,412 RPM, DFCO overrun) + 324 live `21 02` calibration frames + full `1A 80–9F` and `21 00–FF` scans.

---

## 1. How ELM327 Connects to Bosch ME7.9.7 (K-Line / KWP2000)

Bosch ME7.9.7 on Chery A21 communicates on **OBD-II Pin 7 (K-Line)** using **ISO 14230-4 (KWP2000) Fast Initialization** at **10.4 kbps**.

### 1.1 Exact Initialization Sequence
Send these commands in order (terminated with `\r`, waiting for `>` after each):

| Step | Command | Expected Reply | Purpose |
|---:|---|---|---|
| 1 | `ATZ` | `ELM327 v1.5` | Full adapter reset |
| 2 | `ATE0` | `OK` | Echo OFF (faster, cleaner parsing) |
| 3 | `ATL0` | `OK` | Linefeeds OFF |
| 4 | `ATS0` | `OK` | Spaces OFF (optional; shrinks payload for higher Hz) |
| 5 | `ATH0` | `OK` | Headers OFF (`ATH1` shows full `80 F1 11 <len> ... <cs>` framing) |
| 6 | `ATAL` | `OK` | **Allow Long messages (>7 bytes)** — **CRITICAL** for 119-byte `21 01`! |
| 7 | `ATSP5` | `OK` | Force Protocol 5: **ISO 14230-4 KWP (Fast Init, 10.4 kbps)** |
| 8 | `ATSH 81 11 F1` | `OK` | Set KWP header: Format `0x81`, Target ECU `0x11`, Tester `0xF1` |
| 9 | `ATWM 81 11 F1 3E` | `OK` | Set automatic TesterPresent (`0x3E`) wakeup keep-alive every ~3 s |
| 10 | `ATST 64` | `OK` | Set response timeout (`0x64` × 4 ms = 400 ms) |
| 11 | `ATAT1` | `OK` | Adaptive Timing Auto1 (maximizes polling rate to **~2.7–3.0 Hz** on `21 01` and **~4 Hz** on `21 02`) |
| 12 | `10 81` | `BUS INIT: OK` + `50 81` | **StartDiagnosticSession** (Default/Standard session `0x81`) |

### 1.2 Essential Diagnostic Commands (Once Connected)

| Command | Positive Reply | Action |
|---|---|---|
| `21 01` | `61 01` + **119 bytes** | Read complete live engine telemetry block (~2.8 Hz) |
| `21 02` | `61 02` + **12 bytes** | Read live 4-cylinder 180° firing segment times (~4 Hz) |
| `21 03` | `61 03` + **26 bytes** | Read misfire monitoring cycle counter & status block |
| `18 00 FF 00` | `58 <N> <DTC1_hi> <DTC1_lo> <stat1> ...` | Read all stored DTCs (`N` = count; 3 bytes per DTC) |
| `14 FF 00` | `54 FF 00` | Clear all DTCs (resets learned trims/knock cells too!) |
| `1A 94` | `5A 94` + 10 ASCII bytes | Read Bosch Software Number (e.g. `1037383209`) |
| `1A 9F` | `5A 9F` + 10 ASCII bytes | Read Bosch Hardware Number (`0261208885`) |
| `21 A0` | `61 A0` + 3 bytes | Read ECU internal odometer (uint24, km) |
| `21 A1` | `61 A1` + 3 bytes | Read ECU internal engine run time (uint24, minutes) |
| `82` | `C2` | **StopCommunication** — cleanly closes KWP session |

### 1.3 Critical Recovery Rule (`BUS INIT: ERROR` / Crank Drop)
If communication drops (e.g. engine cranking, key cycle, or K-Line glitch) without sending `82`, Bosch ME7.9.7 keeps its KWP2000 session open until its **`P3max` timeout (5.0 seconds)** expires. Retrying `10 81` every 2–3 seconds keeps resetting the ECU's timer and loops `BUS INIT: ERROR` forever.

**Correct Recovery Procedure:**
1. Send `ATPC` (Protocol Close — stops ELM's automatic `3E` wakeup pings!).
2. Wait **6.2 seconds** with complete silence on the K-Line (`> 5.0 s P3max`).
3. Send `10 81` → ECU immediately responds `BUS INIT: OK` + `50 81`.

### 1.4 Bonus: TRW 46-Pin ABS Connection (CAN 500 kbps, Pins 6 & 14)
For completeness, the ABS module is on the separate high-speed CAN bus:
```text
ATZ
ATE0
ATL0
ATH0
ATSP6
ATSH 724
ATCRA 734
ATST FF
ATFC SH 724
ATFC SD 30 00 00
ATFC SM 1
ATCAF1
ATCFC1
10 81          -> 50 81 (StartDiagnosticSession)
18 00 FF 00    -> 58 <N> <DTCs...> (Read multi-frame ABS DTCs; 70 03 = C3003)
14 FF 00       -> 54 FF 00 (Clear ABS DTCs)
```
*(Note: `ATFC SM 1` with explicit `724` Flow Control is mandatory for multi-frame ABS reads.)*

---

## 2. Complete Inventory of Supported ECU PIDs (`1A 80–9F` & `21 00–FF`)

Every ID from `1A 80–9F` and `21 00–FF` was scanned on Car A (`1037383209`) and Car B (`1037400152`). **No other `21 xx` IDs exist** — all others return KWP Negative Response `7F 21 12` (SubFunctionNotSupported).

### 2.1 ECU Identification PIDs (`1A xx` — mirrored identically at `21 80–9F`)
| PID | Length | Car A Decoded Value | Meaning |
|---|---:|---|---|
| `1A 80` / `21 80` | 127 B | *(concatenation of `90–9F`)* | Complete ECU Identification Block |
| `1A 81` / `21 81` | 45 B | `04 90 6F 62 ...` | Supported ID Directory / Scaling Descriptor Table |
| `1A 90` / `21 90` | 17 B | `FF × 17` | VIN (unprogrammed on 2008 Chery A21) |
| `1A 91` / `21 91` | 11 B | `3605010- CA` | Chery Vehicle / ECU Part Number (`A21-3605010CA`) |
| `1A 92` / `21 92` | 19 B | `0000000000000000000` | System Supplier ECU Hardware Part Number (blank) |
| `1A 94` / `21 94` | 10 B | `1037383209` *(Car B: `1037400152`)* | **Bosch Calibration / Software Number** |
| `1A 95` / `21 95` | 2 B | `09 61` *(Car B: `09 62`)* | Software Revision / Version Byte |
| `1A 96` / `21 96` | 8 B | `07161A2F` | Homologation / Project Calibration Code |
| `1A 97` / `21 97` | 6 B | `00481F` | **Engine Code (`SQR481F` 1.6L 16V)** |
| `1A 98` / `21 98` | 10 B | `FF × 10` | Repair Shop / Tester Code (blank) |
| `1A 99` / `21 99` | 4 B | `20 08 06 05` *(Car B: `20 10 10 16`)* | **Calibration / Programming Date (BCD: YYYY-MM-DD)** |
| `1A 9A` / `21 9A` | 2 B | `F2 14` | Calibration Equipment / Variant ID |
| `1A 9B` / `21 9B` | 8 B | `75090601` *(Car B: `75090602`)* | Calibration File / Dataset ID |
| `1A 9C` / `21 9C` | 10 B | `0602      ` | Calibration Sub-Version |
| `1A 9D` / `21 9D` | 10 B | `0000000000` | Diagnostic / Coding String |
| `1A 9F` / `21 9F` | 10 B | `0261208885` | **Bosch ECU Hardware Number** |

### 2.2 Live Data & Special Local-Identifier PIDs (`21 xx`)
| PID | Length | Meaning |
|---|---:|---|
| **`21 01`** | **119 B** | **Master Live Telemetry Block** (full byte map in Section 3) |
| **`21 02`** | **12 B** | **4-Cylinder 180° Firing Segment Times + Misfire Counters** (Section 4) |
| **`21 03`** | **26 B** | **Misfire Monitoring Cycle Counter + Diagnostic Block** (Section 4) |
| **`21 A0`** | **3 B** | **ECU Internal Odometer** (`uint24`, km; exact copy of `21 01` `b[99..101]`) |
| **`21 A1`** | **3 B** | **ECU Engine Run Time** (`uint24`, minutes; exact copy of `21 01` `b[103..105]`) |
| `21 B1` | 2 B | `FF FF` (unpopulated config / coding word) |
| `21 B3` | 2 B | `FF FF` (unpopulated config / coding word) |
| `21 E0` | 48 B | ECU Factory Serial / Immobilizer Traceability Block (24 B × 2: `Q1R5Z6Z3H0520202` + `12 34 FF FF 00 0A D2 54`) |
| `21 E5` | 11 B | `DB FF×10` (immobilizer / security status block) |
| `21 E9` | 4 B | `20 08 06 05` (mirrors programming date `1A 99`) |

---

## 3. Complete Byte-by-Byte Map of `21 01` (All 119 Bytes)

All offsets `b[0]` through `b[118]` are **0-indexed immediately after the `61 01` response prefix** (i.e., if raw response without headers is `6101<238 hex chars>`, `b[i]` is `hex[4 + 2*i : 6 + 2*i]`). Multi-byte values are **Big-Endian (MSB first)**.

### 3.1 DTC Snapshot & Static Header (`b[0]–b[18]`)
| Byte(s) | Type | Status | Meaning & Formula | Observed Values |
|---|---|---|---|---|
| `b[0]` | `uint8` | **Verified** | Stored DTC count (`0..N`) | `0–4` |
| `b[1..2]` | `uint16` | **Verified** | First stored DTC code (BCD/hex, e.g. `01 30` = `P0130`, `03 28` = `P0328`) | `0000`, `0130`, `0328` |
| `b[3]` | `uint8` | **Verified** | First DTC status byte (`0x08` = stored, `0x48` = active/pending, `0x01`/`0x41` = fault flags) | `00, 01, 08, 41, 48` |
| `b[4..5]` | `uint16` | **Verified** | Second stored DTC code (e.g. `15 59` = `P1559`) | `0000`, `1559` |
| `b[6]` | `uint8` | **Verified** | Second DTC status byte (`0x23` = active/stored) | `00, 23` |
| `b[7..10]` | `4 B` | Constant | Always `FF FF FF FF` (unused DTC/readiness mask) | `FF` |
| `b[11..12]` | `2 B` | Unused | Always `00 00` | `00` |
| `b[13]` | `uint8` | Constant | Always `0xA2` (ECU hardware/config flags) | `A2` |
| `b[14..15]` | `2 B` | Unused | Always `00 00` | `00` |
| `b[16..17]` | `2 B` | Constant | Always `A1 01` (ECU config/variant flags) | `A1 01` |
| `b[18]` | `uint8` | Unused | Always `00` | `00` |

### 3.2 System, Actuator & Operating-Mode Bitfields (`b[19]–b[30]`)
| Byte | Active Bits | Status | Decoded Bit Meanings |
|---|---|---|---|
| **`b[19]`** | `bit0` (`0x01`) | **Verified** | **Radiator Cooling Fan Relay** (`1` = ON at 96°C, `0` = OFF at 93°C) |
| **`b[20]`** | `bit0,2,3,4,6,7` (`bit1` always 1) | **Verified** (`bit7`) | **`bit7` (`0x80`): Clutch / In-Gear Switch** (`1` = clutch released / in gear, `0` = clutch pressed or neutral). Lower bits (`bit0,2,3,4,6`): ignition/starter/fuel-pump/main-relay/engine-running states (`0x42` KOEO, `0x1F` cold idle, `0x5F` warm idle, `0xDF` driving in gear) |
| **`b[21]`** | `bit0,3,4` (`0x19`) | **Verified** | **`bit0` (`0x01`): Idle Switch** (`1` = closed-throttle idle); **`bit3` (`0x08`): DFCO / Overrun Fuel Cut** (`1` = injectors off on decel); **`bit4` (`0x10`): Tip-In / Acceleration Enrichment** (`1` = transient load step) |
| **`b[22]`** | `bit0,2,3,4` (`0x1D`) | **Verified** | **`bit0` (`0x01`): Closed-Loop Lambda Control** (`1` = closed loop, `0` = open loop); **`bit2` (`0x04`): O2 Ready / Heater State**; **`bit3` (`0x08`): Overrun / Decel State**; **`bit4` (`0x10`): WOT / Full-Load Enrichment** |
| **`b[23]`** | `bit0,1,4,5` (`0x33`) | **Verified** | **Torque / Anti-Jerk (`ARMD`) & Load Intervention Flags** (`0x30/0x31/0x32` active during 1st-gear spark-path torque damping and warm running) |
| `b[24]` | `bit0,2` (`0x05`) | Correlated | Fuel / EVAP / Idle control state (`0x01` idle/DFCO, `0x04/0x05` purge/load, `0x00` WOT) |
| `b[25]` | `bit4,6` (`0x50`) | Rare | Rarely toggles `00`/`50` (transient fault/adaptation flag) |
| `b[26]` | `bit0` (`0x01`) | **Verified** | **Engine Stopped / KOEO Flag** (`1` = KOEO / engine off, `0` = engine running) |
| `b[27..30]` | — | Unused | Always `00 00 00 00` |

### 3.3 Core Engine Speed, Voltage, Vehicle Speed & Temperatures (`b[31]–b[45]`)
| Byte(s) | Type | Status | Parameter | Formula & Unit | Observed Range |
|---|---|---|---|---|---|
| **`b[31]`** | `uint8` | **Verified** | **Battery / System Voltage** | `b[31] × 0.068` **V** *(approx. `V = b[31] / 14.7`)* | `137–211` (`9.3V` crank → `14.3V` run) |
| **`b[32..33]`** | `uint16` | **Verified** | **Engine Speed (RPM)** | `word / 4.0` **RPM** | `0–5,412 RPM` |
| **`b[34]`** | `uint8` | **Verified** | **Active / Rolling Idle Target RPM** | `b[34] × 10` **RPM** *(rises to 1,200 RPM rolling dashpot)* | `750–1,370 RPM` |
| **`b[35]`** | `uint8` | **Verified** | **Stationary Target Idle RPM** | `b[35] × 10` **RPM** *(920 cold → 750 warm)* | `750–920 RPM` |
| **`b[36]`** | `uint8` | **Verified** | **Vehicle Speed (VSS)** | `b[36]` **km/h** | `0–103 km/h` |
| `b[37]` | `int8` | Correlated | **Vehicle Acceleration (`dv/dt`)** | Signed `int8` (`+` accel, `−` decel, `0` stopped) | `−7` (DFCO) to `+7` (WOT) |
| **`b[38]`** | `uint8` | **Verified** | **Coolant Temp Sensor Raw ADC (NTC)** | `b[38] × (5.0 / 256)` **V** *(drops as ECT rises)* | `158` cold → `40` hot |
| **`b[39]`** | `uint8` | **Verified** | **Engine Coolant Temperature (ECT)** | `b[39] − 40` **°C** | `30–99 °C` |
| **`b[40]`** | `uint8` | **Verified** | **Intake Air Temp Sensor Raw ADC (NTC)** | `b[40] × (5.0 / 256)` **V** *(drops as IAT rises)* | `144` cold → `46` hot |
| **`b[41]`** | `uint8` | **Verified** | **Intake Air Temperature (IAT)** | `b[41] − 40` **°C** | `17–68 °C` |
| `b[42]` | `uint8` | Correlated | Slow Thermal / Baro State Byte | Only 4 values seen: `55, 58, 61, 64` (`0x37–0x40`) | `55–64` |
| `b[43..44]` | `2 B` | Constant | Always `FF A7` (barometric / fixed reference) | `FF A7` |
| `b[45]` | `uint8` | Correlated | **Engine Thermal / Start-Temp Model** | Tracks ECT (`r=+0.71`) & IAT (`r=+0.69`) in slow steps | `75–172` |

### 3.4 Airflow, Manifold Pressure & Electronic Throttle Control (`b[46]–b[65]`)
| Byte(s) | Type | Status | Parameter | Formula & Unit | Observed Range |
|---|---|---|---|---|---|
| **`b[46..47]`** | `uint16` | **Verified** | **Calculated Air Mass Flow (MAF)** | `word / 10.0` **kg/h** *(Speed-Density calculated from MAP/TPS)* | `0.0` KOEO, `6.8–7.7` warm idle, `275.8` WOT |
| `b[48..50]` | `3 B` | Unused | Always `00 00 00` | `00` |
| `b[51]` | `uint8` | Correlated | **6-Bit Running Counter / Phase (`0–63`)** | Wraps `0..63` while running (`0` when stopped) | `0–63` |
| **`b[52]`** | `uint8` | **Verified** | **Intake Manifold Absolute Pressure (MAP)** | `b[52]` **kPa** | `19–27` DFCO, `29–33` warm idle, `98–102` WOT/KOEO |
| **`b[53]`** | `uint8` | **Verified** | **Accelerator Pedal Sensor 1 (APP1)** | `b[53] × (5.0 / 256)` **V** *(`APP1 ≈ 2 × APP2`)* | `37` (0.72V) → `237` (4.63V) |
| **`b[54]`** | `uint8` | **Verified** | **Accelerator Pedal Sensor 2 (APP2)** | `b[54] × (5.0 / 256)` **V** *(redundancy check)* | `19` (0.37V) → `120` (2.34V) |
| **`b[55]`** | `uint8` | **Verified** | **Accelerator Pedal Position (APP %)** | `b[55] / 2.55` **%** | `0–100%` (`0–255`) |
| **`b[56]`** | `uint8` | **Verified** | **Throttle Position Sensor 1 (TPS1)** | `b[56] × (5.0 / 256)` **V** *(`TPS1 + TPS2 ≈ 256`)* | `25` closed → `219` WOT |
| **`b[57]`** | `uint8` | **Verified** | **Throttle Position Sensor 2 (TPS2)** | `b[57] × (5.0 / 256)` **V** *(inverted redundancy)* | `232` closed → `37` WOT |
| **`b[58]`** | `uint8` | **Verified** | **Commanded / Target Throttle Position** | `b[58] / 2.55` **%** *(raw `3` at warm idle → `255` WOT)* | `1–255` |
| **`b[59]`** | `uint8` | **Verified** | **Actual Throttle Position (TPS)** | `b[59] / 2.55` **%** *(tracks `b[58]` tightly)* | `0–255` |
| `b[60]` | `uint8` | Correlated | **ETC Throttle Actuator Control / PWM** | Correlates with Load (`r=+0.54`) & MAP (`r=+0.40`) | `0–255` |
| `b[61]` | `uint8` | Correlated | **ETC / Idle Adaptation Status Flags** | Discrete states (`0x00, 0x01, 0x03, 0x07, 0x09, 0x0B`) | `00–0B` (`0B` at idle, `00` at WOT) |
| `b[62..63]` | `2 B` | Unused | Always `00 00` | `00` |
| `b[64]` | `uint8` | Correlated | **Indicated Torque / Target Air Charge (`miist`/`rlsol`)** | Strong MAF correlation (`r=+0.86`; `~0.66 × Load`) | `16` warm idle, `72–185` WOT |
| `b[65]` | `uint8` | Constant | Always `FF` | `FF` |

### 3.5 Ignition Timing & Per-Cylinder Knock Control (`b[66]–b[78]`)
| Byte(s) | Type | Status | Parameter | Formula & Unit | Observed Range |
|---|---|---|---|---|---|
| **`b[66]`** | `uint8` | **Verified** | **Ignition Timing Advance (BTDC)** | `(b[66] − 128) × 0.5` **° BTDC** | `−20.5°` (DFCO) to `+45.5°` (cruise); `~6.0°` idle; `18–23°` WOT |
| `b[67..68]` | `2 B` | Unused | Always `00 00` | `00` |
| `b[69..70]` | `uint16` | Correlated | **Knock Control Reference / Noise Level A (`rkrn_w`)** | Scales with RPM (`r=+0.76`) even on DFCO overrun | `31` idle → `800+` at 4,500 RPM |
| `b[71..72]` | `uint16` | Correlated | **Knock Control Reference / Noise Level B (`rkrn_w`)** | Scales strongly with RPM (`r=+0.87`) even on DFCO | `58` idle → `960+` at 4,500 RPM |
| **`b[73]`** | `uint8` | **Verified** | **Knock Retard — Cylinder 1** | `b[73] × 0.75` **° retard** *(10 = `7.50°` failsafe)* | `0.00°` normal (`7.50°` on `P0328` failsafe) |
| **`b[74]`** | `uint8` | **Verified** | **Knock Retard — Cylinder 2** | `b[74] × 0.75` **° retard** | `0.00°` normal |
| **`b[75]`** | `uint8` | **Verified** | **Knock Retard — Cylinder 3** | `b[75] × 0.75` **° retard** *(live + adaptive `wkrma`)* | `0.00–6.00°` (peaks 2,000–3,475 RPM) |
| **`b[76]`** | `uint8` | **Verified** | **Knock Retard — Cylinder 4** | `b[76] × 0.75` **° retard** *(live + adaptive `wkrma`)* | `0.00–5.25°` (low-RPM load/lugging) |
| `b[77..78]` | `2 B` | Unused | Always `00 00` *(Cyl 5–6 slots on 6-cyl ME7)* | `00` |

### 3.6 Fuel Trims, O2 Sensors, Load & EVAP Purge (`b[79]–b[98]`)
| Byte(s) | Type | Status | Parameter | Formula & Unit | Observed Range |
|---|---|---|---|---|---|
| **`b[79]`** | `uint8` | **Verified** | **Short-Term Fuel Trim (STFT / `fr_w`)** | `(b[79] − 128) / 1.28` **%** *(128 = `0.0%`)* | `−18.0%` to `+21.1%` |
| `b[80]` | `uint8` | Unused | Always `00` | `00` |
| **`b[81]`** | `uint8` | **Verified** | **Upstream O2 Sensor (Bank 1 Sensor 1)** | `b[81] × 0.02` **V** *(0.46V = bias; `<0.2V` lean, `>0.7V` rich)* | `0.00–1.00 V` |
| `b[82]` | `uint8` | **Verified** | **Downstream O2 Sensor (B1S2 — unfitted)** | `b[82] × 0.02` **V** *(fixed `0x17` = `0.46V` open bias)* | Constant `0.46 V` |
| `b[83..84]` | `2 B` | Unused | Always `00 00` *(Bank 2 O2 sensors)* | `00` |
| **`b[85]`** | `uint8` | **Verified** | **Long-Term Fuel Trim — Multiplicative (LTFT / `fra`)** | `(b[85] − 128) / 1.28` **%** *(128 = `0.0%`)* | `−2.3%` to `+1.6%` (`125–130`) |
| `b[86]` | `uint8` | Constant | Secondary / Bank 2 LTFT (`fra2`, unused) | Constant `128 (0x80)` = `0.0%` | `128` |
| `b[87]` | `uint8` | Unused | Always `00` | `00` |
| **`b[88..89]`** | `int16` | **Verified** | **Idle Additive Fuel Adaptation (`rka`)** | Signed `int16` *(steps around `0`, e.g. `FF F7` = `−9`, `00 03` = `+3`)* | `−16` to `+3` |
| **`b[90]`** | `uint8` | Correlated | **Modeled Charge / Intake Valve Temp (`tans`/`tkl`)** | `b[90] × 0.75 − 48` **°C** *(blended IAT `r=+0.95` & ECT `r=+0.80`)* | `89–167` (`19–77 °C`) |
| **`b[91]`** | `uint8` | **Verified** | **Relative Engine Load / Air Charge (`rl`)** | `b[91]` **%** *(approx. `0.75–1.14 × MAP`)* | `17%` decel, `19–21%` idle, `98–115%` WOT |
| `b[92..93]` | `2 B` | Correlated | **EVAP / Idle Load Adaptation Term** | `b[92]` signed `−4..0` (`FC..00`); `b[93]` tracks speed/load (`r=+0.56`) | `FC..00`, `00..FF` |
| **`b[94]`** | `uint8` | **Verified** | **EVAP Canister Purge Flow / Command** | `0` = closed, `10–255` = active purge opening | `0–255` (`11–26` at idle, up to `200+` under load) |
| `b[95]` | `uint8` | Correlated | EVAP Canister Vapor Sign Byte (`00` or `FF`) | High byte of signed EVAP fuel enrichment (`b[95], b[97]`) | `00` or `FF` |
| **`b[96]`** | `uint8` | **Verified** | **EVAP Purge Valve Duty Cycle** | Tracks `b[94]` (`r=+0.89`) | `0–36` |
| `b[97]` | `uint8` | Correlated | **EVAP Fuel Concentration / Lambda Comp (`fte`)** | Low byte paired with `b[95]` (`FF F1` = `−15` rich canister vapor) | `00, 02, F1..FD` |
| `b[98]` | `uint8` | Unused | Always `00` | `00` |

### 3.7 ECU Internal Odometer, Engine Hours & Trailing Padding (`b[99]–b[118]`)
| Byte(s) | Type | Status | Parameter | Formula & Unit | Observed Values (Car A) |
|---|---|---|---|---|---|
| **`b[99..101]`** | `uint24` | **Verified** | **ECU Internal Odometer** | `(b[99]<<16) \| (b[100]<<8) \| b[101]` **km** *(tamper-resistant vs dash)* | `03 F6 CB` → `03 F7 14` (`259,787 → 259,860 km`) |
| `b[102]` | `uint8` | Unused | Always `00` | `00` |
| **`b[103..105]`** | `uint24` | **Verified** | **ECU Total Engine Run Time** | `(b[103]<<16) \| (b[104]<<8) \| b[105]` **minutes** *(divide by 60 for hours)* | `0B 03 22` → `0B 03 DE` (`~12,028–12,031 hrs`) |
| `b[106..118]` | `13 B` | Unused | Always `00` *(except rare single-frame K-Line shift glitches)* | `00` |

---

## 4. Per-Cylinder Firing Roughness & Misfire PIDs (`21 02` & `21 03`)

### 4.1 `21 02` (12 Bytes After `61 02`) — Experimentally Calibrated!
Tested live by unplugging Cylinder 1 and Cylinder 2 injectors individually while logging `21 02` at ~4 Hz. Each of the first 4 words is the **exact 180° crankshaft firing-segment duration** in **4 µs ticks** (at 750 RPM, 180° = `40,000 µs` = `10,000` ticks = `0x2710`). A misfiring or weak cylinder takes **longer** (larger number; a dead cylinder spikes **`+250` ticks = `+1.0 ms` slower**).

| Bytes | Type | Calibrated Cylinder (Firing Order `1–3–4–2`) | Formula & Interpretation |
|---|---|---|---|
| **`b[0..1]`** | `uint16` | **Cylinder 2** *(Slot 1)* | `word × 4` **µs** (or `× 0.004` ms) |
| **`b[2..3]`** | `uint16` | **Cylinder 1** *(Slot 2)* | `word × 4` **µs** |
| **`b[4..5]`** | `uint16` | **Cylinder 3** *(Slot 3)* | `word × 4` **µs** |
| **`b[6..7]`** | `uint16` | **Cylinder 4** *(Slot 4)* | `word × 4` **µs** |
| `b[8..11]` | `4 × uint8` | Per-cylinder OBD misfire counters | **Inactive (`00 00 00 00`)** — disabled in Euro-2/3 flash (`1037383209`), even during 10 s dead misfires |

> **How to detect a misfire reliably from `21 02`:** Compute each cylinder's deviation from the 4-cylinder mean: `dev_us = (slot_ticks - mean_4_ticks) × 4`.
> - Normal warm idle variation: within `±150 µs` (`±0.4%`)
> - Mild weak cylinder / slight miss: `+200 to +500 µs`
> - Full dead misfire: **`+800 to +1,500+ µs`** (with a smaller `~+350 µs` carry-over into the next cylinder in firing order `1→3→4→2`).

### 4.2 `21 03` (26 Bytes After `61 03`)
| Bytes | Type | Meaning |
|---|---|---|
| `b[0..1]` | `uint16` | Misfire monitoring cycle / window counter (increments `~1.1/sec` while idling; resets to `00 00` when engine off) |
| `b[2..25]` | `24 B` | Always `00` (OBD misfire history/counters disabled in Euro-2/3 calibration) |

---

## 5. Is There Any Other Data This ECU Can Report That We Haven't Tapped Yet?

Because we exhaustively scanned **all 256 Local Identifiers (`21 00–FF`)** and **all ECU IDs (`1A 80–9F`)**, we have **100% of the live telemetry PIDs** this Bosch ME7.9.7 exposes via ReadDataByLocalIdentifier. There are **no hidden `21 xx` live-sensor pages** left undiscovered.

The only remaining ECU diagnostic services not yet queried are **special / non-telemetry KWP2000 services**:

| Service | Hex | What It Does | Status / Notes |
|---|---|---|---|
| **ReadFreezeFrameData** | `12 <frame> <id>` | Reads the ECU snapshot saved at the exact moment a DTC triggered | Untested (useful if a DTC sets when logger wasn't running) |
| **InputOutputControlByLocalId** | `30 <id> <ctrl>` | **Active actuator tests** (command radiator fan ON, fuel pump ON, EVAP purge valve cycle, individual injector cut-off, MIL lamp) | Untested — requires verified Chery ME7.9.7 local IDs before sending |
| **StartRoutineByLocalId** | `31 <id>` | Service routines (e.g. **Electronic Throttle Body Adaptation / TBA** or learned-value reset without clearing DTCs) | Untested — requires verified routine IDs |
| **ReadMemoryByAddress** | `23 <addr> <len>` | Direct read of internal ST10F275 RAM variables (raw injector pulsewidth `ti_w`, knock sensor voltage, cam edge tooth angle) | Typically requires `27` SecurityAccess seed/key or specific session |
| **Standard OBD-II Modes** | `01, 02, 05, 06, 09` | Generic SAE J1979 OBD-II PIDs (RPM, ECT, MAP, STFT, O2, etc.) | Works, but slower and strictly a **subset** of what `21 01` already gives in one packet |
| **TRW ABS Live Data** | `21 00–FF` on `0x724→0x734` | Live wheel speed sensors (FL/FR/RL/RR), brake switch, ABS voltage | Not yet scanned on the ABS ECU |

---

## 6. Minimal Python Decoder Reference (`21 01` & `21 02`)

```python
def decode_2101(payload_hex: str) -> dict:
    """Decode the 119-byte payload immediately following '6101'."""
    b = bytes.fromhex(payload_hex)
    assert len(b) >= 106
    rka = (b[88] << 8) | b[89]
    if rka >= 32768:
        rka -= 65536
    return {
        "dtc_count": b[0],
        "dtc1": f"{b[1]:02X}{b[2]:02X}",
        "fan_on": bool(b[19] & 0x01),
        "in_gear": bool(b[20] & 0x80),
        "idle_sw": bool(b[21] & 0x01),
        "dfco": bool(b[21] & 0x08),
        "closed_loop": bool(b[22] & 0x01),
        "wot": bool(b[22] & 0x10),
        "batt_v": round(b[31] * 0.068, 2),
        "rpm": ((b[32] << 8) | b[33]) / 4.0,
        "idle_tgt_rpm": b[35] * 10,
        "vss_kmh": b[36],
        "ect_c": b[39] - 40,
        "iat_c": b[41] - 40,
        "maf_kgh": ((b[46] << 8) | b[47]) / 10.0,
        "map_kpa": b[52],
        "app_pct": round(b[55] / 2.55, 1),
        "tps_pct": round(b[59] / 2.55, 1),
        "ign_deg": (b[66] - 128) * 0.5,
        "kr_deg": [b[73] * 0.75, b[74] * 0.75, b[75] * 0.75, b[76] * 0.75],
        "stft_pct": round((b[79] - 128) / 1.28, 2),
        "o2_b1s1_v": round(b[81] * 0.02, 2),
        "ltft_pct": round((b[85] - 128) / 1.28, 2),
        "rka_idle_adapt": rka,
        "load_pct": b[91],
        "evap_flow": b[94],
        "ecu_odo_km": (b[99] << 16) | (b[100] << 8) | b[101],
        "ecu_hours": round(((b[103] << 16) | (b[104] << 8) | b[105]) / 60.0, 1),
    }

def decode_2102(payload_hex: str) -> dict:
    """Decode the 12-byte payload immediately following '6102' (in us)."""
    b = bytes.fromhex(payload_hex)
    s = [((b[2*i] << 8) | b[2*i+1]) * 4 for i in range(4)]
    # Calibrated mapping: Slot 1=Cyl2, Slot 2=Cyl1, Slot 3=Cyl3, Slot 4=Cyl4
    cyl = {1: s[1], 2: s[0], 3: s[2], 4: s[3]}
    avg = sum(cyl.values()) / 4.0
    return {
        "cyl_us": cyl,
        "dev_us": {c: round(v - avg, 1) for c, v in cyl.items()},
    }
```
