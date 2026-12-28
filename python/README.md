# OpenECU Diag — Python Post-Processing Suite

Clean **Java + Python** workflow:
- **Java Android App (`com.openecu.diag`)**: Crash-safe raw 119-byte `21 01` logging (`# DATE` + `HH:mm:ss.SSS` + `fsync` per line), live HUD, calibrated `21 02`, inline/auto-resuming DTCs, and quick in-app Omegas map viewing.
- **Python (`openecu_post.py`)**: Zero-dependency post-processing, full 119-byte CSV export, custom ECT/deadtime/full-load filtering, Petrol trim checks, and CNG − Petrol Landi Renzo Omegas K-map diffing.

## Examples

```bash
LOGS="/storage/emulated/0/Documents/CheryA21_Logs"

# 1. Quick diagnostic summary
python3 python/openecu_post.py summary "$LOGS/2026-12-27_CarA_Petrol_Midday43km.csv"

# 2. Single-log Petrol trim map (Landi Renzo Omegas layout: Inj ms rows x RPM cols, ECT >= 80C)
python3 python/openecu_post.py --min-ect 80 --deadtime 0.70 --full-load 11.5 map "$LOGS/2026-12-27_CarA_Petrol_Midday43km.csv" --axis inj

# 3. Single-log MAP x RPM grid (single-number MAP centers)
python3 python/openecu_post.py --min-ect 80 map "$LOGS/2026-12-27_CarA_Petrol_Midday43km.csv" --axis map

# 4. Petrol vs CNG Omegas K-map diff
python3 python/openecu_post.py --min-ect 80 diff "$LOGS/petrol.csv" "$LOGS/cng.csv" --axis inj

# 5. Export decoded human-readable CSV for Excel / matplotlib / pandas
python3 python/openecu_post.py export-csv "$LOGS/2026-12-27_CarA_Petrol_Midday43km.csv" decoded.csv
```
