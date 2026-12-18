import json
import os
import subprocess
import sys
import time

pid, window, seconds, out = sys.argv[1], sys.argv[2], float(sys.argv[3]), sys.argv[4]
cua = os.path.expanduser("~/rexcap/bin/cua")
end = time.time() + seconds
with open(out, "w") as handle:
    while time.time() < end:
        started = time.time()
        reply = subprocess.run([cua, "get_window_state", json.dumps({"pid": int(pid), "window_id": int(window), "include_screenshot": False})], capture_output=True, text=True)
        try:
            state = json.loads(reply.stdout)
        except ValueError:
            continue
        lines = [l.strip() for l in state["tree_markdown"].splitlines()]
        handle.write(json.dumps({"t": started, "lines": lines}, ensure_ascii=False) + "\n")
        handle.flush()
