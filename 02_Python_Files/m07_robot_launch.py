"""
Start a robot's simulation and control center together (used by each robot folder's f03 script).

    f03 ...                     both in THIS terminal, lines tagged [SIM] / [CTRL]
    f03 ... --split             a new Windows Terminal window, side-by-side panes
    f03 ... --headless          sim without the viewer window
    f03 ... --policy hold       control center policy

Both children run with the same python as the f03 script. Ctrl+C (or closing the viewer
window) stops both.
"""
import argparse
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

CYAN, YELLOW, RESET = "\033[96m", "\033[93m", "\033[0m"


def run_shared(sim, ctrl, cwd):
    """Both processes as children of this one; their output merged line by line with a tag."""
    os.system("")  # turns on ANSI colors in older Windows consoles
    env = {**os.environ, "PYTHONUNBUFFERED": "1", "PYTHONIOENCODING": "utf-8"}
    procs = []
    lock = threading.Lock()

    def pump(proc, tag):
        for line in proc.stdout:
            with lock:
                print(f"{tag} {line.rstrip()}", flush=True)

    for cmd, tag in [(sim, f"{CYAN}[SIM] {RESET}"), (ctrl, f"{YELLOW}[CTRL]{RESET}")]:
        p = subprocess.Popen([sys.executable, *cmd], cwd=cwd, env=env,
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                             text=True, encoding="utf-8", errors="replace")
        threading.Thread(target=pump, args=(p, tag), daemon=True).start()
        procs.append(p)

    try:
        while all(p.poll() is None for p in procs):  # until either one exits
            time.sleep(0.2)
    except KeyboardInterrupt:
        pass  # Ctrl+C also reaches the children (same console); give them a moment to exit
    finally:
        deadline = time.time() + 3
        for p in procs:
            try:
                p.wait(timeout=max(0.1, deadline - time.time()))
            except subprocess.TimeoutExpired:
                p.terminate()
        print("[launch] both stopped")


def run_split(sim, ctrl, cwd, name):
    """New Windows Terminal window: sim on the left, control center on the right.
    `cmd /k` keeps each pane open after its script ends so you can read any error."""
    py = sys.executable
    subprocess.Popen([
        "wt", "-w", "new",
        "new-tab", "--title", f"{name} SIM", "-d", str(cwd), "cmd", "/k", py, "-u", *sim, ";",
        "split-pane", "-V", "--title", f"{name} CTRL", "-d", str(cwd), "cmd", "/k", py, "-u", *ctrl,
    ])


def main(sim_script, ctrl_script, name="robot"):
    parser = argparse.ArgumentParser(description=f"launch the {name} sim + control center")
    parser.add_argument("--split", action="store_true", help="Windows Terminal side-by-side panes")
    parser.add_argument("--headless", action="store_true", help="sim without the viewer window")
    parser.add_argument("--policy", default=None, help="control center policy")
    args = parser.parse_args()

    sim = [str(sim_script)] + (["--headless"] if args.headless else [])
    ctrl = [str(ctrl_script)] + (["--policy", args.policy] if args.policy else [])
    cwd = Path(sim_script).resolve().parent
    if args.split:
        run_split(sim, ctrl, cwd, name)
    else:
        run_shared(sim, ctrl, cwd)
