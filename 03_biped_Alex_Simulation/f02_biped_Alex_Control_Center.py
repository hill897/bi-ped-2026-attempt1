"""
Alex biped -- control center.

The plumbing is generic (02_Python_Files/m06_robot_control.py: hold / wiggle policies, auto-reset
on falls). This file is where Alex's own controllers go -- the squat demo below now, the neural
network later. A policy gets the full state dict (see m04_robot_comms) and returns joint targets
in state["joint_names"] order (+ optional feedforward torques).

Run (or use f03_launch_Alex.py to start this and the sim together):
    C:/Users/casey/miniconda3/envs/e01_newton312/python.exe 03_biped_Alex_Simulation/f02_biped_Alex_Control_Center.py
    ... --policy squat         slow up / down squat (default)
    ... --policy hold          stand still
    ... --policy wiggle        every joint swings a few degrees
    ... --no-auto-reset        don't reset the sim when the robot falls
"""
import math
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "02_Python_Files"))
from m06_robot_control import main  # noqa: E402

LEGS = [  # (hip pitch, knee, ankle pitch) joint names per leg, from f00_biped_Alex.yaml
    ("J02_Left_Femur_to_Hip", "J03_Left_Shin_joint", "J04_Ankle1"),
    ("J02_Right_Femur_to_Hip", "J03_Right_Shin_joint", "J04_Ankle1_copy"),
]


class SquatPolicy:
    """Bend the knees and come back up, feet kept flat (hip + knee + ankle change sums to 0)."""

    depth = math.radians(50)   # extra knee bend at the bottom
    period = 3.0               # s per squat

    def act(self, state):
        bend = 0.5 * self.depth * (1 - math.cos(2 * math.pi * state["sim_time"] / self.period))
        q = np.array(state["q_stand"])
        j = {name: i for i, name in enumerate(state["joint_names"])}
        for hip, knee, ankle in LEGS:
            q[j[hip]] -= bend / 2
            q[j[knee]] += bend
            q[j[ankle]] -= bend / 2
        return q, None


if __name__ == "__main__":
    main(extra_policies={"squat": SquatPolicy}, default_policy="squat")
