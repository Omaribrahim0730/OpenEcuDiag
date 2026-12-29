#!/usr/bin/env python3
"""
OpenECU Diag — Python Post-Processing Toolkit (Java Logger + Python Analytics)

Reads both crash-safe v2 CSVs (# DATE + HH:mm:ss.SSS,elapsed_s,raw_2101_hex)
and legacy v1 CSVs (ts_ms,elapsed_s,raw_2101_hex) from /storage/emulated/0/Documents/CheryA21_Logs/.

Usage:
  python3 openecu_post.py summary <log.csv>
  python3 openecu_post.py map <log.csv> [--axis inj|map] [--min-ect 80] [--deadtime 0.70] [--full-load 11.5]
  python3 openecu_post.py diff <petrol.csv> <cng.csv> [--axis inj|map] [--min-ect 80] [--min-n 3]
  python3 openecu_post.py export-csv <log.csv> <decoded_out.csv>
"""

import argparse
import csv
import json
import os
import statistics
import sys
from datetime import datetime, timedelta
from typing import Dict, List, Optional, Tuple

RPM_CENTERS = [750, 1000, 1500, 2000, 2500, 3000, 3500, 4000, 4500, 5000, 5500, 6000]
INJ_CENTERS = [2.0, 2.5, 3.0, 3.5, 4.5, 6.0, 8.0, 10.0, 12.0, 14.0]
MAP_CENTERS = [25, 30, 35, 40, 50, 60, 70, 80, 90, 100]

DEFAULT_LOG_DIR = "/storage/emulated/0/Documents/CheryA21_Logs"


def estimate_inj_ms(load_pct: int, stft: float, ltft: float, dfco: bool,
                    deadtime_ms: float = 0.70, full_load_ms: float = 11.5, untrimmed: bool = False) -> float:
    if dfco or load_pct <= 0:
        return 0.0
    trim_mul = 1.0 if untrimmed else max(0.65, min(1.40, 1.0 + (stft + ltft) / 100.0))
    return max(deadtime_ms, deadtime_ms + (load_pct / 100.0) * full_load_ms * trim_mul)


def decode_2101(payload_hex: str, deadtime_ms: float = 0.70, full_load_ms: float = 11.5) -> Optional[Dict]:
    if len(payload_hex) < 212:
        return None
    try:
        b = bytes.fromhex(payload_hex[:238])
    except ValueError:
        return None
    if len(b) < 106:
        return None

    rka = (b[88] << 8) | b[89]
    if rka >= 32768:
        rka -= 65536

    stft = (b[79] - 128) / 1.28
    ltft = (b[85] - 128) / 1.28
    dfco = bool(b[21] & 0x08)
    load_pct = b[91]

    return {
        "dtc_count": b[0],
        "dtc1": f"{b[1]:02X}{b[2]:02X}",
        "fan_on": bool(b[19] & 0x01),
        "in_gear": bool(b[20] & 0x80),
        "idle_sw": bool(b[21] & 0x01),
        "dfco": dfco,
        "tip_in": bool(b[21] & 0x10),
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
        "kr1": b[73] * 0.75,
        "kr2": b[74] * 0.75,
        "kr3": b[75] * 0.75,
        "kr4": b[76] * 0.75,
        "stft": round(stft, 2),
        "o2_v": round(b[81] * 0.02, 2),
        "ltft": round(ltft, 2),
        "rka": rka,
        "load_pct": load_pct,
        "evap_flow": b[94],
        "evap_duty": b[96],
        "odo_km": (b[99] << 16) | (b[100] << 8) | b[101],
        "run_min": (b[103] << 16) | (b[104] << 8) | b[105],
        "inj_ms": round(estimate_inj_ms(load_pct, stft, ltft, dfco, deadtime_ms, full_load_ms, False), 2),
        "base_inj_ms": round(estimate_inj_ms(load_pct, stft, ltft, dfco, deadtime_ms, full_load_ms, True), 2),
    }


def load_log(path: str, deadtime_ms: float = 0.70, full_load_ms: float = 11.5) -> Tuple[Dict, List[Dict]]:
    """Load either v2 (# DATE + HH:mm:ss.SSS) or legacy v1 (ts_ms) OpenECU Diag log."""
    meta: Dict = {}
    base_date: Optional[str] = None
    cur_fuel = "CNG" if "cng" in os.path.basename(path).lower() else "Petrol"
    frames: List[Dict] = []
    last_ts_ms = -1
    day_offset_ms = 0
    mtime_date = datetime.fromtimestamp(os.path.getmtime(path)).strftime("%Y-%m-%d")

    with open(path, "r", encoding="utf-8", errors="ignore") as f:
        for raw in f:
            line = raw.strip()
            if not line:
                continue
            if line.startswith("# META "):
                try:
                    meta = json.loads(line[7:].strip())
                    if "date" in meta:
                        base_date = str(meta["date"])[:10]
                    if "fuel" in meta:
                        cur_fuel = str(meta["fuel"]).strip()
                except Exception:
                    pass
                continue
            if line.startswith("# DATE "):
                base_date = line[7:].strip()[:10]
                continue
            if line.startswith("# FUEL "):
                fp = line[7:].strip().split()
                if len(fp) >= 2:
                    cur_fuel = fp[1].strip()
                elif len(fp) == 1:
                    cur_fuel = fp[0].strip()
                continue
            if line.startswith("#") or line.startswith("ts_ms") or line.startswith("time,"):
                continue

            parts = line.split(",")
            if len(parts) < 3:
                continue

            t_tok, el_tok, hex_tok = parts[0], parts[1], parts[2]
            try:
                elapsed_s = float(el_tok)
            except ValueError:
                continue

            if ":" in t_tok:
                d_str = base_date or mtime_date
                fmt = "%Y-%m-%d %H:%M:%S.%f" if "." in t_tok else "%Y-%m-%d %H:%M:%S"
                try:
                    dt = datetime.strptime(f"{d_str} {t_tok}", fmt)
                    ts_ms = int(dt.timestamp() * 1000)
                except ValueError:
                    continue
                time_str = t_tok
            else:
                try:
                    ts_ms = int(t_tok)
                except ValueError:
                    continue
                time_str = datetime.fromtimestamp(ts_ms / 1000.0).strftime("%H:%M:%S.%f")[:-3]

            if last_ts_ms > 0 and ts_ms + day_offset_ms < last_ts_ms - 3600_000:
                day_offset_ms += 86400_000
            ts_ms += day_offset_ms
            last_ts_ms = ts_ms

            dec = decode_2101(hex_tok, deadtime_ms, full_load_ms)
            if dec is None:
                continue
            dec["ts_ms"] = ts_ms
            dec["time"] = time_str
            dec["elapsed_s"] = elapsed_s
            dec["fuel"] = cur_fuel
            frames.append(dec)

    return meta, frames


def nearest_idx(val: float, centers: List[float]) -> int:
    return min(range(len(centers)), key=lambda i: abs(val - centers[i]))


def filter_by_fuel(frames: List[Dict], fuel_opt: str) -> List[Dict]:
    f = (fuel_opt or "all").lower()
    if f == "all":
        return frames
    if f == "cng":
        return [x for x in frames if "cng" in x.get("fuel", "").lower()]
    return [x for x in frames if "cng" not in x.get("fuel", "").lower()]


def is_steady_state(frames: List[Dict], idx: int) -> bool:
    """Tight 4-stage steady-state filter matching OpenECU Diag LogRepository.isSteadyState()."""
    if idx < 4 or idx >= len(frames):
        return False
    f = frames[idx]
    for k in range(idx - 4, idx + 1):
        x = frames[k]
        if (not x["closed_loop"]) or x["dfco"] or x["wot"] or x.get("tip_in", False):
            return False
    win4 = frames[idx - 3:idx + 1]
    if (max(x["load_pct"] for x in win4) - min(x["load_pct"] for x in win4)) > 4:
        return False
    if (max(x["map_kpa"] for x in win4) - min(x["map_kpa"] for x in win4)) > 4:
        return False
    if (max(x["tps_pct"] for x in win4) - min(x["tps_pct"] for x in win4)) > 3.5:
        return False
    dr1 = f["rpm"] - frames[idx - 1]["rpm"]
    dr2 = frames[idx - 1]["rpm"] - frames[idx - 2]["rpm"]
    if abs(dr1) > 260 or abs(dr1 - dr2) > 120:
        return False
    if f["rpm"] > 1100 and (f["tps_pct"] < 2.5 or f["map_kpa"] <= 24):
        return False
    return True


def rka_trim_pct(rka: int, load_pct: int) -> float:
    """Bosch ME7.9.7 load-scaled rka additive trim (%): 0.0234375% (3/128 %) at 100% Load per count."""
    return (rka * 2.34375) / max(10.0, float(load_pct))


def build_grid(frames: List[Dict], axis: str = "inj", min_ect: int = 80, fuel_opt: str = "all",
               untrimmed: bool = True, exclude_evap: bool = True, steady_only: bool = True,
               min_n: int = 5, include_rka: bool = True) -> Tuple[List[List[Tuple[int, Optional[float]]]], int]:
    """
    Build flipped Landi Renzo Omegas median grid:
      Rows (Y) = Inj ms (10) or MAP kPa (10)
      Cols (X) = RPM (12)
    """
    y_centers = INJ_CENTERS if axis == "inj" else MAP_CENTERS
    buckets: List[List[List[float]]] = [[[] for _ in RPM_CENTERS] for _ in y_centers]
    kept = 0
    fopt = (fuel_opt or "all").lower()

    for idx, fr in enumerate(frames):
        if fopt == "cng" and "cng" not in fr.get("fuel", "").lower():
            continue
        if fopt == "petrol" and "cng" in fr.get("fuel", "").lower():
            continue
        if fr["ect_c"] < min_ect or not fr["closed_loop"] or fr["dfco"] or fr["wot"] or fr["rpm"] < 550:
            continue
        if exclude_evap and fr["evap_flow"] > 0:
            continue
        if steady_only and not is_steady_state(frames, idx):
            continue
        kept += 1
        c = nearest_idx(fr["rpm"], RPM_CENTERS)
        y_val = (fr["base_inj_ms"] if untrimmed else fr["inj_ms"]) if axis == "inj" else fr["map_kpa"]
        if (axis == "inj" and y_val < 1.2) or (axis == "map" and y_val < 18):
            continue
        r = nearest_idx(y_val, y_centers)
        rka_adj = rka_trim_pct(fr["rka"], fr["load_pct"]) if include_rka else 0.0
        buckets[r][c].append(fr["stft"] + fr["ltft"] + rka_adj)

    grid = []
    for r in range(len(y_centers)):
        row = []
        for c in range(len(RPM_CENTERS)):
            vals = buckets[r][c]
            n = len(vals)
            row.append((n, round(statistics.median(vals), 1) if n >= min_n else None))
        grid.append(row)
    return grid, kept


def print_grid(grid: List[List[Tuple[int, Optional[float]]]], axis: str = "inj", title: str = ""):
    y_centers = INJ_CENTERS if axis == "inj" else MAP_CENTERS
    corner = "ms\\RPM" if axis == "inj" else "kPa\\RPM"
    if title:
        print(f"\n=== {title} ===")
    hdr = f"{corner:>7} | " + " ".join(f"{r:>6}" for r in RPM_CENTERS)
    print(hdr)
    print("-" * len(hdr))
    for r_idx, y in enumerate(y_centers):
        y_lbl = f"{y:.1f}" if axis == "inj" else f"{int(y)}"
        cells = []
        for n, avg in grid[r_idx]:
            if n == 0 or avg is None:
                cells.append(f"{'--':>6}")
            else:
                cells.append(f"{avg:+5.1f}")
        print(f"{y_lbl:>7} | " + " ".join(f"{c:>6}" for c in cells))


def cmd_summary(args):
    meta, frames = load_log(args.log, args.deadtime, args.full_load)
    if not frames:
        print("No valid frames found.")
        return
    dur_s = (frames[-1]["ts_ms"] - frames[0]["ts_ms"]) / 1000.0
    idle_ev0 = [f["stft"] for f in frames if 620 <= f["rpm"] <= 920 and f["vss_kmh"] == 0 and f["ect_c"] >= 75 and f["closed_loop"] and f["evap_flow"] == 0]
    idle_ev1 = [f["stft"] for f in frames if 620 <= f["rpm"] <= 920 and f["vss_kmh"] == 0 and f["ect_c"] >= 75 and f["closed_loop"] and f["evap_flow"] > 0]
    print(f"File:     {os.path.basename(args.log)} ({len(frames)} frames, {dur_s/60:.1f} min)")
    if meta:
        print(f"Meta:     {meta}")
    print(f"Time:     {frames[0]['time']} -> {frames[-1]['time']}")
    print(f"ECT / IAT:{min(f['ect_c'] for f in frames)}..{max(f['ect_c'] for f in frames)} C | {min(f['iat_c'] for f in frames)}..{max(f['iat_c'] for f in frames)} C")
    print(f"Max RPM:  {max(f['rpm'] for f in frames):.0f} | Max MAP: {max(f['map_kpa'] for f in frames)} kPa | Max VSS: {max(f['vss_kmh'] for f in frames)} km/h")
    if idle_ev0:
        print(f"Idle STFT (EVAP=0): {statistics.median(idle_ev0):+.1f}% (n={len(idle_ev0)})")
    if idle_ev1:
        print(f"Idle STFT (EVAP>0): {statistics.median(idle_ev1):+.1f}% (n={len(idle_ev1)})")
    print(f"rka:      {min(f['rka'] for f in frames)} .. {max(f['rka'] for f in frames)} | LTFT last: {frames[-1]['ltft']:+.1f}%")
    non_fs = [f for f in frames if not (f["kr1"] >= 7.4 and f["kr2"] >= 7.4 and f["kr3"] >= 7.4 and f["kr4"] >= 7.4)]
    if non_fs:
        print(f"Max Knock C1..C4: {max(f['kr1'] for f in non_fs):.2f} / {max(f['kr2'] for f in non_fs):.2f} / {max(f['kr3'] for f in non_fs):.2f} / {max(f['kr4'] for f in non_fs):.2f} deg")


def cmd_map(args):
    _, frames = load_log(args.log, args.deadtime, args.full_load)
    grid, kept = build_grid(
        frames, args.axis, args.min_ect, args.fuel,
        untrimmed=not args.trimmed, exclude_evap=not args.all_evap,
        steady_only=not args.raw, min_n=args.min_n, include_rka=not args.no_rka
    )
    flags = f"{'Untrim' if not args.trimmed else 'Trim'},{'EVAP=0' if not args.all_evap else 'AllEVAP'},{'Steady' if not args.raw else 'Raw'},{'+rka' if not args.no_rka else 'NoRka'},MinN={args.min_n}"
    print_grid(grid, args.axis, f"{os.path.basename(args.log)} [{args.fuel.upper()}] | {kept}/{len(frames)} frames (ECT>={args.min_ect}C, {flags})")


def cmd_diff(args):
    same = os.path.abspath(args.petrol) == os.path.abspath(args.cng)
    _, pf = load_log(args.petrol, args.deadtime, args.full_load)
    _, cf = load_log(args.cng, args.deadtime, args.full_load)
    pg, pk = build_grid(pf, args.axis, args.min_ect, "petrol" if same else "all",
                        untrimmed=not args.trimmed, exclude_evap=not args.all_evap,
                        steady_only=not args.raw, min_n=args.min_n, include_rka=not args.no_rka)
    cg, ck = build_grid(cf, args.axis, args.min_ect, "cng" if same else "all",
                        untrimmed=not args.trimmed, exclude_evap=not args.all_evap,
                        steady_only=not args.raw, min_n=args.min_n, include_rka=not args.no_rka)
    diff = []
    for r in range(len(pg)):
        row = []
        for c in range(len(pg[r])):
            pn, pa = pg[r][c]
            cn, ca = cg[r][c]
            if pn >= args.min_n and cn >= args.min_n and pa is not None and ca is not None:
                row.append((min(pn, cn), round(ca - pa, 1)))
            else:
                row.append((0, None))
        diff.append(row)
    print_grid(diff, args.axis, f"CNG - Petrol Diff (ECT >= {args.min_ect}C, Petrol {pk}f vs CNG {ck}f)")


def cmd_export_csv(args):
    _, frames = load_log(args.log, args.deadtime, args.full_load)
    if not frames:
        print("No valid frames to export.")
        return
    cols = ["time", "elapsed_s", "fuel", "rpm", "map_kpa", "maf_kgh", "load_pct", "inj_ms",
            "ect_c", "iat_c", "stft", "ltft", "rka", "o2_v", "ign_deg",
            "kr1", "kr2", "kr3", "kr4", "tps_pct", "app_pct", "vss_kmh",
            "evap_flow", "fan_on", "in_gear", "dfco", "closed_loop", "batt_v", "odo_km"]
    with open(args.out, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=cols, extrasaction="ignore")
        w.writeheader()
        w.writerows(frames)
    print(f"Exported {len(frames)} decoded rows -> {args.out}")


def main():
    p = argparse.ArgumentParser(description="OpenECU Diag — Python Post-Processing Toolkit")
    p.add_argument("--min-ect", type=int, default=80, help="Exclude frames with ECT < min-ect (default 80)")
    p.add_argument("--min-n", type=int, default=5, help="Minimum samples per cell (default 5)")
    p.add_argument("--deadtime", type=float, default=0.70, help="Injector deadtime ms (default 0.70)")
    p.add_argument("--full-load", type=float, default=11.5, help="100%% load fuel pulsewidth ms (default 11.5)")
    p.add_argument("--trimmed", action="store_true", help="Bin by trimmed injMs instead of untrimmed base injMs")
    p.add_argument("--all-evap", action="store_true", help="Include EVAP-active frames (default excludes EVAP>0)")
    p.add_argument("--raw", action="store_true", help="Disable steady-state filter")
    p.add_argument("--no-rka", action="store_true", help="Exclude load-scaled rka from total trim")
    sub = p.add_subparsers(dest="cmd", required=True)

    s1 = sub.add_parser("summary", help="Print diagnostic summary of a log")
    s1.add_argument("log")
    s1.set_defaults(func=cmd_summary)

    s2 = sub.add_parser("map", help="Print single-log Omegas (Inj x RPM) or MAP x RPM trim grid")
    s2.add_argument("log")
    s2.add_argument("--axis", choices=["inj", "map"], default="inj")
    s2.add_argument("--fuel", choices=["all", "petrol", "cng"], default="all")
    s2.set_defaults(func=cmd_map)

    s3 = sub.add_parser("diff", help="Compare Petrol vs CNG logs (CNG - Petrol Omegas correction)")
    s3.add_argument("petrol")
    s3.add_argument("cng")
    s3.add_argument("--axis", choices=["inj", "map"], default="inj")
    s3.set_defaults(func=cmd_diff)

    s4 = sub.add_parser("export-csv", help="Decode raw 119B 21 01 log into full human-readable CSV")
    s4.add_argument("log")
    s4.add_argument("out")
    s4.set_defaults(func=cmd_export_csv)

    args = p.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
