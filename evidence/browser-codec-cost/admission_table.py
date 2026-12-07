"""One block per admission cell: what the floor kept while the candidate was beside it, and what the candidate did.

    python admission_table.py results/admission/*.json
"""
import io
import json
import os
import sys

for path in sys.argv[1:]:
    d = json.load(io.open(path, encoding="utf-8"))
    rows = d.get("rows")
    if not rows:
        continue
    added, retired = d["added"], d.get("retired")
    before = [r["floor"] for r in rows if r["t"] < added and r.get("floor") and r["floor"].get("fps") is not None][-4:]
    base = sum(f["target"] for f in before) / len(before)
    base_fps = sum(f["fps"] for f in before) / len(before)
    beside = [r for r in rows if r["t"] > added and r.get("floor") and (retired is None or r["t"] < retired)]
    low = min((r["floor"]["target"] for r in beside), default=None)
    low_fps = min((r["floor"]["fps"] for r in beside if r["floor"].get("fps") is not None), default=None)
    back = next((round(r["t"] - added, 1) for r in beside
                 if r["floor"]["target"] >= 0.95 * base and all(q["floor"]["target"] >= 0.95 * base for q in beside if q["t"] >= r["t"])), None)
    after = [r for r in rows if r["t"] >= added and r.get("candidate")]
    cand = [(round(r["t"] - added, 1), r["candidate"].get("target"), r["candidate"].get("fps"), r["candidate"].get("height")) for r in after]
    estimate = [r["available"] for r in rows if r["t"] >= added and r.get("available") is not None]
    changes = sorted({str(r.get("pairChanges")) for r in rows if r["t"] >= added - 1})
    print("== %s | %s to %s, %s, cap %s, retire %s, bridge %s" % (
        os.path.basename(path)[5:-5], d["floor"], d["candidate"], d["workload"], d.get("cap"), d.get("retire"), d.get("shape")))
    print("   floor before: %d kbps at %d fps. Beside the candidate: lowest %s kbps (%s%%), lowest %s fps, at 95%% again from +%s s" % (
        base, base_fps, low, round(100 * low / base) if low is not None else None, low_fps, back))
    print("   estimate after the add: %s to %s kbps; pair changes: %s" % (
        min(estimate) if estimate else None, max(estimate) if estimate else None, ",".join(changes)))
    print("   candidate (s after add, target kbps, fps, height): %s" % cand[:13])
