"""Print the codec cost cells of one or more result files as a table."""
import io
import json
import sys

rows = []
for name in sys.argv[1:]:
    data = json.load(io.open(name, encoding="utf-8"))
    for cell in data["results"]:
        rows.append((name.split("/")[-1].replace(".json", ""), data["cpus"], cell))

print("| run | cpus | screen | fps | hint | codec | encoder | size | sent fps | kbps | qp | encode ms | usage % | cpu s | sender cores | gpu cores | all cores | decode ms |")
print("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |")
for run, cpus, c in rows:
    cores = c.get("cores") or {}
    if c.get("unsupported") or c.get("failed"):
        print(f"| {run} | {cpus} | {c['workload']} | {c['fps']} | {c['hint']} | {c['codec']} | {'unsupported' if c.get('unsupported') else 'failed ' + str(c.get('failed'))} |" + " |" * 11)
        continue
    if c["codec"] == "none":
        print(f"| {run} | {cpus} | {c['workload']} | {c['fps']} | | none | | | {c['drawnFps']:.1f} drawn | | | | | | {cores.get('sender')} | {cores.get('gpu')} | {cores.get('all')} | |")
        continue
    decode = c.get("decode") or {}
    limited = c.get("limited") or {}
    print(
        f"| {run} | {cpus} | {c['workload']} | {c['fps']} | {c['hint']} | {c['codec']} | {c.get('implementation')} | {c.get('width')}x{c.get('height')} "
        f"| {c['sentFps']:.1f} | {c['kbps']:.0f} | {c['qp']:.0f} | {c['encodeMs']:.2f} | {100 * c['usage']:.0f} | {limited.get('cpu')} "
        f"| {cores.get('sender')} | {cores.get('gpu')} | {cores.get('all')} | {decode.get('ms', 0):.2f} {decode.get('implementation', '')} |"
    )
