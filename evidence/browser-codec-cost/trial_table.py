"""One line a trial cell: what the floor kept beside the candidate, against its own swing before the candidate came.

    python trial_table.py results/admission/own-*.json

The floor's level is its target in percent of its mean over the 2 s before the candidate was added. "swing" is the
same measure taken over each 3 s stretch of the samples before the add, where no candidate was beside it.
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
    before = [r["floor"] for r in rows if r["t"] < added and r.get("floor") and r["floor"].get("fps") is not None]
    base = sum(f["target"] for f in before[-4:]) / 4
    targets = [f["target"] for f in before]
    swing = [round(100 * min(targets[i:i + 6]) / (sum(targets[i - 4:i]) / 4)) for i in range(4, len(targets) - 5)]
    beside = [r["floor"] for r in rows if r["t"] > added and r.get("floor") and (retired is None or r["t"] < retired)]
    kept = [round(100 * f["target"] / base) for f in beside]
    candidate = [r["candidate"] for r in rows if r["t"] > added and r.get("candidate") and (retired is None or r["t"] < retired)]
    promoted = [r["candidate"] for r in rows if retired is not None and r["t"] > retired + 0.3 and r.get("candidate")]
    pairs = sorted({str(r.get("pairChanges")) for r in rows if r["t"] >= added - 1})
    fps = lambda rows: [f["fps"] for f in rows if f.get("fps") is not None]
    print("== %s | %s to %s, %s, bridge %s, grant read %s, ceiling %s" % (
        os.path.basename(path)[:-5].removeprefix("gate-"), d["floor"], d["candidate"], d["workload"], d.get("shape"),
        d.get("granted") and round(d["granted"] / 1000), round(d["cap"] / 1000)))
    print("   floor before: %d kbps, %s p, %s fps; its own swing %s to %s %%" % (
        base, sorted({f["height"] for f in before[-6:]}), fps(before[-6:]), min(swing) if swing else None, max(swing) if swing else None))
    print("   floor beside the candidate: %s %% of that; %s p, %s fps" % (kept[:12], sorted({f["height"] for f in beside}), fps(beside)[:12]))
    print("   candidate on trial: target %s, %s p, %s fps" % (
        sorted({c["target"] for c in candidate})[-1] if candidate else None, sorted({c["height"] for c in candidate if c.get("height")}), fps(candidate)[:12]))
    if promoted:
        print("   promoted: target %s, height %s, fps %s; pair changes %s" % (
            [c["target"] for c in promoted[:8]], [c.get("height") for c in promoted[:8]], fps(promoted)[:8], ",".join(pairs)))
