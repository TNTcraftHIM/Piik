"""One block a load cell: the candidate's phases after it became the flow's picture, and its return.

    python load_table.py results/load/*.json

A phase is a run of samples with one encoder, one height and one limitation reason.
"""
import io
import json
import os
import sys

for path in sys.argv[1:]:
    d = json.load(io.open(path, encoding="utf-8"))
    rows = [r for r in d.get("rows", []) if r.get("candidate")]
    if not rows:
        continue
    name = os.path.basename(path)[:-5]
    print("== %s | %s to %s, %s, added %.2f, floor retired %s, returned %s" % (
        name[5:] if name.startswith("gate-") else name, d["floor"], d["candidate"], d["workload"], d["added"], d.get("retired"), d.get("returned")))
    phases = []
    for r in rows:
        c = r["candidate"]
        key = (c.get("encoder"), c.get("height"), c.get("reason"))
        if not phases or phases[-1][0] != key:
            phases.append([key, r["t"], r["t"], []])
        phases[-1][2] = r["t"]
        if c.get("fps") is not None:
            phases[-1][3].append(c["fps"])
    for key, start, end, fps in phases:
        print("   %7.2f to %7.2f s (%5.1f s)  %-28s %5s p  %-9s fps %s" % (
            start, end, end - start, key[0], key[1], key[2],
            "%d to %d, mean %d" % (min(fps), max(fps), sum(fps) / len(fps)) if fps else "-"))
