"""
Robot YAML -> Newton model, with nothing robot-specific in the code.

    <robot>.yaml  ->  m01_assembly_loader  ->  newton.Model (+ RobotInfo: joint order, stand pose, ...)

Everything physical comes from the YAML: density (defaults.cfg / materials), joint limits, PD motor
gains (target_ke / target_kd), effort limits, armature and passive springs (per joint or in
defaults.joint). The robot spawns in its `start` pose, lifted so its lowest point sits just above
the ground.

Conventions:
  - the torso is the child of the (single) free joint
  - actuated joints = every revolute / prismatic joint, in YAML order (mirrored copies last).
    That order is the order of every per-joint vector between the sim and the control center.

Use:
    from m03_robot_build import build_robot
    model, robot = build_robot("03_biped_Alex_Simulation/f00_biped_Alex.yaml")
    robot.joint_names, robot.stand_q, robot.qd_idx
"""
import re
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import newton

import m02_run_settings as rs
from m01_assembly_loader import bounds, load_assembly


@dataclass
class RobotInfo:
    name: str                  # YAML file stem without its "f00_" prefix
    asm: object                # the resolved m01_assembly_loader.Assembly
    body_names: list           # Newton body order
    torso: int                 # body index of the free joint's child
    joint_names: list          # actuated joints, in command / state vector order
    q_idx: np.ndarray          # their coord indices (joint_q)
    qd_idx: np.ndarray         # their dof indices (joint_qd, control arrays)
    stand_q: np.ndarray        # `start` angles [rad or m], joint_names order
    body_of_link: dict = field(default_factory=dict)   # link name -> Newton body index


def lowest_point(asm):
    """Lowest z of any shape at the assembly's rest (`start`) pose [m]."""
    z = []
    for name, link in asm.links.items():
        p, R = asm.rest_pose(name)
        for s in link.shapes.values():
            lo, _ = bounds({**s, "c": p + R @ s["c"], "R": R @ s["R"]})
            z.append(lo[2])
    return min(z) * asm.M


def build_robot(yaml_path):
    yaml_path = Path(yaml_path)
    asm = load_assembly(yaml_path)
    free = [n for n, j in asm.joints.items() if j["type"] == "free"]
    assert len(free) == 1, f"a robot needs exactly one free joint (the torso), found {free}"
    joint_names = [n for n, j in asm.joints.items() if j["type"] in ("revolute", "prismatic")]

    builder = newton.ModelBuilder()
    built = asm.build(builder)
    model = builder.finalize()

    # Lift the robot so its lowest point starts just above the ground
    q = model.joint_q.numpy()
    q[model.joint_q_start.numpy()[built.joint[free[0]]] + 2] += rs.SPAWN_CLEARANCE - lowest_point(asm)
    model.joint_q.assign(q)
    newton.eval_fk(model, model.joint_q, model.joint_qd, model)  # body poses to match

    q_starts, qd_starts = model.joint_q_start.numpy(), model.joint_qd_start.numpy()
    q_idx = np.array([q_starts[built.joint[n]] for n in joint_names], dtype=int)
    robot = RobotInfo(
        name=re.sub(r"^f\d+_", "", yaml_path.stem), asm=asm,
        body_names=list(model.body_label),
        torso=built.body[asm.joints[free[0]]["child"]],
        joint_names=joint_names,
        q_idx=q_idx,
        qd_idx=np.array([qd_starts[built.joint[n]] for n in joint_names], dtype=int),
        stand_q=model.joint_q.numpy()[q_idx].copy(),
        body_of_link={k: v for k, v in built.body.items() if k != "world"},
    )
    return model, robot
