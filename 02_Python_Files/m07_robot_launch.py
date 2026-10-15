"""
Start the simulation (m05) and the control center (m06) together for any robot YAML.

    python 02_Python_Files/m07_robot_launch.py --yaml <robot>.yaml               both in THIS terminal, tagged [SIM] / [CTRL]
    python 02_Python_Files/m07_robot_launch.py --yaml <robot>.yaml --split       new Windows Terminal window, side-by-side panes
    python 02_Python_Files/m07_robot_launch.py --yaml <robot>.yaml --headless    sim without the viewer window
    python 02_Python_Files/m07_robot_launch.py --yaml <robot>.yaml --policy hold control center policy (squat | hold | wiggle)

Use the e01_newton312 python; both children run with the same interpreter as this script:
    C:/Users/casey/miniconda3/envs/e01_newton312/python.exe 02_Python_Files/m07_robot_launch.py --yaml 03_biped_Alex_Simulation/f00_biped_Alex.yaml

Ctrl+C (or closing the viewer window) stops both.
"""
import argparse
import os
import re
import subprocess
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
SIM = HERE / "m05_robot_sim.py"
CTRL = HERE / "m06_robot_control.py"

CYAN, YELLOW, RESET = "\033[96m", "\033[93m", "\033[0m"


def run_shared(sim, ctrl):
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
        p = subprocess.Popen([sys.executable, *cmd], cwd=HERE, env=env,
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


def run_split(sim, ctrl, name):
    """New Windows Terminal window: sim on the left, control center on the right.
    `cmd /k` keeps each pane open after its script ends so you can read any error."""
    py = sys.executable
    subprocess.Popen([
        "wt", "-w", "new",
        "new-tab", "--title", f"{name} SIM", "-d", str(HERE), "cmd", "/k", py, "-u", *sim, ";",
        "split-pane", "-V", "--title", f"{name} CTRL", "-d", str(HERE), "cmd", "/k", py, "-u", *ctrl,
    ])


def main():
    parser = argparse.ArgumentParser(description="launch a robot sim + control center")
    parser.add_argument("--yaml", required=True, help="robot YAML file")
    parser.add_argument("--split", action="store_true", help="Windows Terminal side-by-side panes")
    parser.add_argument("--headless", action="store_true", help="sim without the viewer window")
    parser.add_argument("--policy", default=None, help="control center policy (squat | hold | wiggle)")
    args = parser.parse_args()

    yaml_path = Path(args.yaml).resolve()
    if not yaml_path.is_file():
        sys.exit(f"[launch] no such file: {yaml_path}")
    sim = [str(SIM), "--yaml", str(yaml_path)] + (["--headless"] if args.headless else [])
    ctrl = [str(CTRL)] + (["--policy", args.policy] if args.policy else [])
    if args.split:
        run_split(sim, ctrl, re.sub(r"^f\d+_", "", yaml_path.stem))
    else:
        run_shared(sim, ctrl)


if __name__ == "__main__":
    main()
