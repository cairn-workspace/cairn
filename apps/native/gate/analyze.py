import json
import re
import statistics
import sys

def fps_rows(path):
    rows = []
    for line in open(path, errors="ignore"):
        if "nsh::fps" not in line:
            continue
        text = line.split("nsh::fps", 1)[1]

        def group(key):
            m = re.search(key + r" ([\d./]+)", text)
            return [float(x) for x in m.group(1).split("/")] if m else None

        mem = re.search(r"mem ([\d.]+) (MB|GB)", text)
        commits = re.search(r"commits (\d+)", text)
        rows.append({
            "frame": group("frame"),
            "js": group("js"),
            "gc": group("gc"),
            "auto": group("auto"),
            "commits": int(commits.group(1)) if commits else 0,
            "memMb": float(mem.group(1)) * (1024 if mem and mem.group(2) == "GB" else 1) if mem else 0.0,
        })
    return rows

def ax_blinks(path):
    samples = [json.loads(line) for line in open(path)] if path else []
    def texts(sample):
        return {re.sub(r"\[\d+\] ", "", l) for l in sample["lines"] if "AXStaticText" in l or "AXTextArea" in l or "AXTextField" in l}
    sets = [texts(s) for s in samples]
    blinks = 0
    for i in range(1, len(sets) - 1):
        if (sets[i - 1] & sets[i + 1]) - sets[i]:
            blinks += 1
    return blinks, len(samples)

def marker(path, key):
    for line in open(path, errors="ignore"):
        m = re.search(key + r"=(\d+)", line)
        if m and "gate-done" in line:
            return int(m.group(1))
    return None

def measure(err_path, ax_path):
    rows = fps_rows(err_path)
    active = [r for r in rows if r["commits"] > 0 and r["frame"]]
    result = {
        "seconds": len(rows),
        "activeSeconds": len(active),
        "frame.mainMaxMs": max((r["frame"][3] for r in active), default=0.0),
        "js.commitMaxMs": max((r["js"][3] for r in active if r["js"]), default=0.0),
        "frame.mainP95Ms": statistics.quantiles([r["frame"][2] for r in active], n=20)[18] if len(active) >= 20 else max((r["frame"][2] for r in active), default=0.0),
        "gc.longestMs": max([r["gc"][1] for r in rows if r["gc"]] + [r["auto"][1] for r in rows if r["auto"]] + [0.0]),
        "memory.mb": max((r["memMb"] for r in rows), default=0.0),
        "flicker.remountTotal": marker(err_path, "remounts"),
    }
    blinks, nsamples = ax_blinks(ax_path)
    result["flicker.blink"] = blinks
    result["axSamples"] = nsamples
    return result

def verdict(result, ceilings):
    failed = []
    for key, ceiling in ceilings.items():
        value = result.get(key)
        if value is None:
            failed.append(f"{key}: no measurement")
        elif value > ceiling:
            failed.append(f"{key}: {value} > {ceiling}")
    if result["activeSeconds"] < 5:
        failed.append(f"activeSeconds: {result['activeSeconds']} < 5 (replay did not run)")
    return failed

if __name__ == "__main__":
    scenario, err_path, ax_path, budgets_path, web_budgets_path, expect = sys.argv[1:7]
    ceilings = json.load(open(budgets_path))["ceilings"]
    web = json.load(open(web_budgets_path))["ceilings"]
    ceilings["flicker.blink"] = web["flicker.blink"]
    result = measure(err_path, ax_path)
    failed = verdict(result, ceilings)
    ok = (not failed) if expect == "pass" else bool(failed)
    print(json.dumps({"scenario": scenario, "expect": expect, "ok": ok, "failed": failed, "result": result}))
    sys.exit(0 if ok else 1)
