"""
Alex biped -- Newton physics simulation of f00_biped_Alex.yaml.

All the code is generic (02_Python_Files/m05_robot_sim.py); everything about the robot, physics
included, is in the YAML. Check the YAML first with 02_Python_Files/f01_check_robot.py.

Run (or use f03_launch_Alex.py to start this and the control center together):
    C:/Users/casey/miniconda3/envs/e01_newton312/python.exe 03_biped_Alex_Simulation/f01_biped_Alex_Simulation.py [--headless]
"""
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "02_Python_Files"))
from m05_robot_sim import main  # noqa: E402

if __name__ == "__main__":
    main(default_yaml=HERE / "f00_biped_Alex.yaml")
