#!/usr/bin/env python3
"""Runs on the Mac mini: opens a test build of the Tauri shell on a replay host and samples its process family.

usage: measure.py <Cairn.app> <host-url> <label> <seconds> <interval-seconds>

Prints one JSON object per sample and a last {"summary": ...} line. The shell is the real desktop window
(WKWebView), so WebContent, GPU and Networking CPU and memory are what a user's machine pays.
"""
import json
import os
import plistlib
import subprocess
import sys
import time

app, host_url, label, seconds, interval = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5])
WARMUP_SECONDS = 40
WEBKIT_PID_SPAN = 150


def processes():
    out = subprocess.run(["ps", "-axo", "pid=,command="], capture_output=True, text=True).stdout
    rows = {}
    for line in out.splitlines():
        pid, _, command = line.strip().partition(" ")
        rows[int(pid)] = command
    return rows


def write_host_file(bundle_id):
    directory = os.path.expanduser(f"~/Library/Application Support/{bundle_id}")
    os.makedirs(directory, exist_ok=True)
    host = {"hosts": {"activeId": "perf", "remotes": [{"id": "perf", "name": "Perf", "url": host_url}], "deviceTokens": {}, "envDeviceTokens": {}}}
    with open(os.path.join(directory, "cairn-host.json"), "w") as handle:
        json.dump(host, handle)


def window_on_screen(pid):
    cua = os.path.expanduser("~/rexcap/bin/cua")
    if not os.path.exists(cua):
        return True
    out = subprocess.run([cua, "list_windows", json.dumps({"pid": pid})], capture_output=True, text=True).stdout
    try:
        return any(w.get("layer") == 0 and w.get("is_on_screen") for w in json.loads(out)["windows"])
    except (ValueError, KeyError):
        return False


def cpu_and_rss(pids):
    out = subprocess.run(["ps", "-o", "pid=,cputime=,rss=", "-p", ",".join(map(str, pids))], capture_output=True, text=True).stdout
    table = {}
    for line in out.splitlines():
        pid, cputime, rss = line.split()
        minutes, seconds_part = cputime.split(":")
        table[int(pid)] = (int(minutes) * 60 + float(seconds_part), int(rss) / 1024)
    return table


with open(os.path.join(app, "Contents/Info.plist"), "rb") as handle:
    bundle_id = plistlib.load(handle)["CFBundleIdentifier"]
write_host_file(bundle_id)
before = {pid for pid, command in processes().items() if "com.apple.WebKit" in command}
subprocess.run(["open", "-n", app, "--env", "CAIRN_TAURI_UPDATE_ENDPOINT=http://127.0.0.1:9/none"], check=True)
time.sleep(WARMUP_SECONDS)

now = processes()
shell = [pid for pid, command in now.items() if command.startswith(app + "/Contents/MacOS/")]
if not shell:
    print(json.dumps({"summary": label, "error": "the shell did not start"}))
    sys.exit(1)
names = {shell[0]: "shell"}
for pid, command in now.items():
    if "com.apple.WebKit" in command and pid not in before and 0 < (pid - shell[0]) % 100000 < WEBKIT_PID_SPAN:
        kind = "WebContent" if "WebContent" in command else "GPU" if "GPU" in command else "Networking" if "Networking" in command else "other"
        names[pid] = f"{kind}:{pid}"
visible = window_on_screen(shell[0])
print(json.dumps({"state": label, "procs": names, "windowOnScreen": visible}), flush=True)

pids = list(names)
previous, previous_at = cpu_and_rss(pids), time.time()
samples = []
deadline = time.time() + seconds
while time.time() < deadline:
    time.sleep(interval)
    current, current_at = cpu_and_rss(pids), time.time()
    sample = {"t": round(current_at), "cpu": {}, "rssMb": {}}
    for pid in pids:
        if pid in current and pid in previous:
            sample["cpu"][names[pid]] = round((current[pid][0] - previous[pid][0]) / (current_at - previous_at) * 100, 1)
            sample["rssMb"][names[pid]] = round(current[pid][1])
    sample["cpuTotal"] = round(sum(sample["cpu"].values()), 1)
    sample["rssTotalMb"] = sum(sample["rssMb"].values())
    samples.append(sample)
    print(json.dumps(sample), flush=True)
    previous, previous_at = current, current_at

subprocess.run(["pkill", "-f", app + "/Contents/MacOS/"])
totals = sorted(s["cpuTotal"] for s in samples)
rss = [s["rssTotalMb"] for s in samples]
print(json.dumps({"summary": label, "windowOnScreen": visible, "samples": len(samples), "cpuMedian": totals[len(totals) // 2], "cpuMax": totals[-1], "rssFirstMb": rss[0], "rssLastMb": rss[-1], "rssGrowthMb": rss[-1] - rss[0]}), flush=True)
