"""
Start the Alex simulation (f01) and the control center (f02) together.

    python f03_launch_Alex.py                 both in THIS terminal, lines tagged [SIM] / [CTRL]
    python f03_launch_Alex.py --split         a new Windows Terminal window, side-by-side panes
    python f03_launch_Alex.py --headless      sim without the viewer window
    python f03_launch_Alex.py --policy hold   control center policy (squat | hold | wiggle)

Use the e01_newton312 python; both children run with the same interpreter as this script:
    C:/Users/casey/miniconda3/envs/e01_newton312/python.exe 03_biped_Alex_Simulation/f03_launch_Alex.py

Ctrl+C (or closing the viewer window) stops both.
"""
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "02_Python_Files"))
from m07_robot_launch import main  # noqa: E402

if __name__ == "__main__":
    main(HERE / "f01_biped_Alex_Simulation.py", HERE / "f02_biped_Alex_Control_Center.py", name="Alex")
