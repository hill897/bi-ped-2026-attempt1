"""
Generic robot simulation: any robot YAML -> Newton (MuJoCo solver) + OpenGL viewer + ZeroMQ.

    <robot>.yaml -> m03_robot_build -> Newton                 ^ commands        | state
                                                              |                 v
                                                  m06_robot_control (via m04_robot_comms)

Each rendered frame (60 / s) the sim:
    1. applies the newest command from the control center (joint targets + optional torque),
    2. steps the physics (SUBSTEPS substeps, one CUDA graph),
    3. publishes the full robot state.
With no controller connected (or none heard from for COMMAND_TIMEOUT s) it holds the `start` pose.

Control: joints with target_ke / target_kd in the YAML have a "magic motor" PD controller running
inside the solver at every substep -- torque = target_ke * (q_target - q) - target_kd * qd + tau_ff.
For pure torque control set target_ke = target_kd = 0 and send tau_ff.

Run (or let m07_robot_launch start this and the control center together):
    python 02_Python_Files/m05_robot_sim.py --yaml <robot>.yaml [--headless]

Viewer controls:
    right-click + drag ... pull a body             left-drag ... orbit       WASD / QE ... fly
    scroll ............... zoom                    space ....... pause / resume
"""
import argparse
import sys
import time
from pathlib import Path

import numpy as np
import warp as wp
import newton
from scipy.spatial.transform import Rotation

sys.path.insert(0, str(Path(__file__).resolve().parent))  # find the m0x modules from any working dir
import m02_run_settings as rs  # noqa: E402
from m03_robot_build import build_robot  # noqa: E402
from m04_robot_comms import SimLink  # noqa: E402


class RobotSim:
    """Model, solver, state buffers and the per-frame physics step."""

    def __init__(self, yaml_path, viewer=None):
        self.model, self.robot = build_robot(yaml_path)
        self.viewer = viewer
        if viewer is not None:
            # before the CUDA graph capture below: the viewer only launches its mouse-picking force
            # kernel once it has a model, and a kernel missing at capture time is never replayed
            viewer.set_model(self.model)
        # use_mujoco_contacts=False -> Newton does collision detection (model.collide)
        self.solver = newton.solvers.SolverMuJoCo(self.model, use_mujoco_contacts=False,
                                                  njmax=rs.NJMAX, nconmax=rs.NCONMAX)
        self.state_0, self.state_1 = self.model.state(), self.model.state()
        self.start = self.model.state()       # spawn state, used by reset()
        self.control = self.model.control()
        self.contacts = self.model.contacts()
        self.sim_dt = 1.0 / rs.FPS / rs.SUBSTEPS

        # Full-length (every dof, incl. the torso's free joint) control arrays, edited on the CPU
        # and copied to the GPU once per frame. Only the actuated entries ever change.
        r = self.robot
        self.target = self.control.joint_target_pos.numpy()
        self.tau = np.zeros(self.model.joint_dof_count, dtype=np.float32)
        self.lower = self.model.joint_limit_lower.numpy()[r.qd_idx]
        self.upper = self.model.joint_limit_upper.numpy()[r.qd_idx]
        self.effort = self.model.joint_effort_limit.numpy()[r.qd_idx]
        self.body_com = self.model.body_com.numpy()
        self.stand_height = float(self.torso_com(self.start.body_q.numpy())[2])
        self.hold_stand_pose()

        # Record the substep loop once as a CUDA graph, then replay it every frame (~7x faster
        # than launching each kernel from Python). The state_0 / state_1 swaps inside are baked
        # into the graph, so an even substep count leaves state_0 holding the newest state.
        self.graph = None
        if wp.get_device().is_cuda:
            assert rs.SUBSTEPS % 2 == 0, "SUBSTEPS must be even for the CUDA graph"
            with wp.ScopedCapture() as capture:
                self.simulate()
            self.graph = capture.graph

    def simulate(self):
        for _ in range(rs.SUBSTEPS):
            self.state_0.clear_forces()
            if self.viewer is not None:
                self.viewer.apply_forces(self.state_0)  # mouse picking
            self.model.collide(self.state_0, self.contacts)
            self.solver.step(self.state_0, self.state_1, self.control, self.contacts, self.sim_dt)
            self.state_0, self.state_1 = self.state_1, self.state_0

    def step(self):
        """Advance one rendered frame (SUBSTEPS physics steps)."""
        self.control.joint_target_pos.assign(self.target)
        self.control.joint_f.assign(self.tau)
        if self.graph is not None:
            wp.capture_launch(self.graph)
        else:
            self.simulate()

    def set_command(self, q_target, tau_ff=None):
        """Joint targets [rad or m] and feedforward torques / forces, joint_names order."""
        self.target[self.robot.qd_idx] = np.clip(q_target, self.lower, self.upper)
        if tau_ff is not None:
            self.tau[self.robot.qd_idx] = np.clip(tau_ff, -self.effort, self.effort)
        else:
            self.tau[:] = 0.0

    def hold_stand_pose(self):
        self.set_command(self.robot.stand_q)

    def reset(self):
        self.state_0.assign(self.start)
        self.state_1.assign(self.start)
        self.hold_stand_pose()

    def torso_com(self, body_q):
        """World position of the torso's center of mass [m]."""
        t = self.robot.torso
        return body_q[t][:3] + Rotation.from_quat(body_q[t][3:]).apply(self.body_com[t])

    def state_msg(self):
        """Full robot state as a JSON-friendly dict (SI units, world frame, quaternions x y z w)."""
        r = self.robot
        q, qd = self.state_0.joint_q.numpy(), self.state_0.joint_qd.numpy()
        body_q, body_qd = self.state_0.body_q.numpy(), self.state_0.body_qd.numpy()
        return {
            "type": "state",
            "robot": r.name,
            "joint_names": r.joint_names,
            "q": q[r.q_idx].tolist(),                       # joint angles [rad] (prismatic: m)
            "qd": qd[r.qd_idx].tolist(),                    # joint velocities [rad/s]
            "q_target": self.target[r.qd_idx].tolist(),     # PD targets in use
            "q_stand": r.stand_q.tolist(),                  # the YAML `start` pose
            "q_lower": self.lower.tolist(),                 # joint limits (+-1e10 = none)
            "q_upper": self.upper.tolist(),
            "stand_height": self.stand_height,              # torso COM height at spawn [m]
            "torso_com": self.torso_com(body_q).tolist(),   # torso center of mass [m]
            "torso_quat": body_q[r.torso][3:].tolist(),     # torso orientation
            "torso_lin_vel": body_qd[r.torso][:3].tolist(),  # torso COM velocity [m/s]
            "torso_ang_vel": body_qd[r.torso][3:].tolist(),  # torso angular velocity [rad/s]
            "body_names": r.body_names,
            "body_q": body_q.tolist(),      # every body frame: [px, py, pz, qx, qy, qz, qw] [m]
            "body_qd": body_qd.tolist(),    # every body: [vx, vy, vz (at COM), wx, wy, wz] [m/s, rad/s]
        }


def main():
    parser = argparse.ArgumentParser(description="robot Newton simulation")
    parser.add_argument("--yaml", required=True, help="robot YAML file")
    parser.add_argument("--headless", action="store_true", help="no viewer window")
    args = parser.parse_args()

    viewer = None
    if not args.headless:
        viewer = newton.viewer.ViewerGL()
    sim = RobotSim(args.yaml, viewer)
    link = SimLink()
    r = sim.robot
    print(f"[sim] {r.name}: {len(r.body_names)} bodies, {len(r.joint_names)} actuated joints, "
          f"{sum(sim.model.body_mass.numpy()):.2f} kg")
    print(f"[sim] state out on {rs.STATE_ADDR}, commands in on {rs.COMMAND_ADDR}")

    frame_dt = 1.0 / rs.FPS
    sim_time, step = 0.0, 0
    cmd_id, last_cmd_wall = -1, None          # newest command applied, wall time it arrived
    controlled = False                        # True while commands keep arriving
    ui = {"reset": False}                     # set by the viewer's reset button

    if viewer is not None:
        h = sim.stand_height
        viewer.set_camera(pos=wp.vec3(0.0, -3.0 * h, h), pitch=-10.0, yaw=90.0)  # meters / degrees, front view
        viewer.camera.fov = 45.0

        def panel(imgui):  # small window just right of the viewer's left panel
            imgui.set_next_window_pos(imgui.ImVec2(320, 10), imgui.Cond_.first_use_ever)
            if imgui.begin(r.name, flags=imgui.WindowFlags_.always_auto_resize.value):
                if imgui.button("reset to stand pose"):
                    ui["reset"] = True
                imgui.text(f"t = {sim_time:6.2f} s")
                imgui.text(f"controller: {'connected' if controlled else 'none (holding stand pose)'}")
                imgui.text("right-click + drag: pull a body")
            imgui.end()

        viewer.register_ui_callback(panel, "free")

    running = viewer.is_running if viewer is not None else (lambda: True)
    paused = viewer.is_paused if viewer is not None else (lambda: False)
    next_frame = time.perf_counter()
    next_print = next_frame
    try:
        while running():
            now = time.perf_counter()

            # 1. commands from the control center
            for msg in link.recv_messages():
                if msg.get("type") == "reset":
                    ui["reset"] = True
                elif msg.get("type") == "command":
                    if len(msg["q_target"]) != len(r.joint_names):
                        print(f"[sim] ignoring command with {len(msg['q_target'])} joints (want {len(r.joint_names)})")
                        continue
                    sim.set_command(msg["q_target"], msg.get("tau_ff"))
                    cmd_id, last_cmd_wall = msg.get("id", cmd_id + 1), now
                    if not controlled:
                        print("[sim] controller connected")
                        controlled = True
            if controlled and now - last_cmd_wall > rs.COMMAND_TIMEOUT:
                print(f"[sim] no command for {rs.COMMAND_TIMEOUT} s -- holding the stand pose")
                controlled = False
                sim.hold_stand_pose()
            if ui["reset"]:
                ui["reset"] = False
                sim.reset()
                sim_time, step = 0.0, 0
                print("[sim] reset")

            # 2. physics
            if not paused():
                sim.step()
                sim_time += frame_dt
                step += 1

            # 3. state out
            msg = sim.state_msg()
            msg.update(step=step, sim_time=sim_time, paused=paused(), controlled=controlled, cmd_id=cmd_id,
                       cmd_age=(now - last_cmd_wall) if last_cmd_wall is not None else None)
            link.send_state(msg)

            if viewer is not None:
                viewer.begin_frame(sim_time)
                viewer.log_state(sim.state_0)
                viewer.end_frame()

            if now >= next_print:
                next_print += 1.0
                print(f"[sim] t={sim_time:7.2f} s  torso height {msg['torso_com'][2]:5.3f} m  "
                      f"{'controlled, cmd ' + str(cmd_id) if controlled else 'no controller'}"
                      f"{'  PAUSED' if paused() else ''}")

            # run in real time: wait for the next frame slot (skip ahead if we fell far behind)
            next_frame += frame_dt
            delay = next_frame - time.perf_counter()
            if delay > 0:
                time.sleep(delay)
            elif delay < -0.25:
                next_frame = time.perf_counter()
    except KeyboardInterrupt:
        pass
    finally:
        link.close()
        if viewer is not None:
            viewer.close()
        print("[sim] stopped")


if __name__ == "__main__":
    main()
