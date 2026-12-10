"""Diff two synthetic_intrinsics.py JSON outputs (native vs Pyodide)."""
import json, sys

a, b = (json.load(open(p)) for p in sys.argv[1:3])

def walk(x, y, path=""):
    if isinstance(x, dict):
        for k in x:
            if k in ("timings", "load_timings_ms", "platform") or k not in y:
                continue
            yield from walk(x[k], y[k], f"{path}.{k}")
    elif isinstance(x, list):
        for i, (u, v) in enumerate(zip(x, y)):
            yield from walk(u, v, f"{path}[{i}]")
    elif isinstance(x, float):
        yield path, x, y, abs(x - y), abs(x - y) / max(abs(x), 1e-300)
    elif x != y:
        print(f"DIFF {path}: {x!r} vs {y!r}")

rows = list(walk(a, b))
worst = sorted(rows, key=lambda r: -r[4])[:8]
print(f"compared {len(rows)} floats; max abs diff {max(r[3] for r in rows):.3e}; max rel diff {max(r[4] for r in rows):.3e}")
for p, x, y, d, r in worst:
    print(f"  {p:45s} {x: .10g} {y: .10g} abs {d:.2e} rel {r:.2e}")
print("timings A:", {k: round(v, 2) for k, v in a["timings"].items()})
print("timings B:", {k: round(v, 2) for k, v in b["timings"].items()})
