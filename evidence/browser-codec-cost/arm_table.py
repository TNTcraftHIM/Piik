"""The return arm beside the stay arm: what the flow's sender encoded over the same closing stretch.

    python arm_table.py <from second> results/load/arm-*.json

A row is one file. The stretch begins at the given second, after any return, and ends with the run. The raw
counters are the report's accumulated seconds under each reason at the stretch's two ends.
"""
import io
import json
import os
import sys

start = float(sys.argv[1])
print("%-34s %-9s %-22s %-12s %-14s %-10s %s" % ("file", "returned", "encoder", "height", "fps", "reasons", "counters over the stretch, s"))
for path in sys.argv[2:]:
    d = json.load(io.open(path, encoding="utf-8"))
    rows = [r["candidate"] | {"t": r["t"]} for r in d.get("rows", []) if r.get("candidate") and r["t"] >= start]
    fps = [r["fps"] for r in rows if r.get("fps") is not None]
    heights = sorted({r["height"] for r in rows if r.get("height")})
    reasons = {}
    for r in rows:
        reasons[r.get("reason")] = reasons.get(r.get("reason"), 0) + 1
    first = next((r["durations"] for r in rows if r.get("durations")), None)
    last = next((r["durations"] for r in reversed(rows) if r.get("durations")), None)
    spent = ", ".join("%s %.1f" % (key, last[key] - first[key]) for key in ("none", "cpu", "bandwidth") if first and last) or "-"
    name = os.path.basename(path)[:-5]
    print("%-34s %-9s %-22s %-12s %-14s %-10s %s" % (
        name[5:] if name.startswith("gate-") else name, d.get("returned") or "stays",
        "/".join(sorted({str(r.get("encoder")) for r in rows})),
        "%s" % (heights[0] if len(heights) == 1 else "%s to %s" % (heights[0], heights[-1])) if heights else "-",
        "%d to %d, mean %.0f" % (min(fps), max(fps), sum(fps) / len(fps)) if fps else "-",
        " ".join("%s:%d" % (key, count) for key, count in sorted(reasons.items(), key=lambda item: str(item[0]))),
        spent))
