"""
Drive one trained robot with the keyboard.

    C:/Users/casey/miniconda3/envs/e01_newton312/python.exe 04_NN_training/f02_play.py
        (newest run's latest.pt)   or   --checkpoint 04_NN_training/runs/<run>/model_03000.pt

    W / S ...... walk forward / backward          Shift ..... hold to run (with W)
    A / D ...... turn left / right                R ......... reset
    Q / E ...... strafe left / right              space ..... pause
    left-drag .. look around the robot            scroll .... zoom      H ... hide panels
    right-drag . shove the robot

The robot is the same BipedEnv the policy trained in (one copy, no random commands or shoves),
so it sees exactly the kind of observations it learned from. The keys just write the command
the policy reads every 20 ms.
"""
import argparse
import sys
import time
from pathlib import Path

import numpy as np
import pyglet
import torch
import warp as wp
import newton

sys.path.insert(0, str(Path(__file__).resolve().parent))
from m01_train_config import Config, RUNS_DIR  # noqa: E402
from m02_biped_env import BipedEnv  # noqa: E402
from m03_ppo import ActorCritic  # noqa: E402

FALLEN_PAUSE = 1.5   # s a fallen robot lies there before it is reset


class FollowViewer(newton.viewer.ViewerGL):
    """Newton's viewer with a camera that follows the robot. (The stock camera flies with
    WASD / QE -- here those keys drive the robot instead.)"""

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.target = np.zeros(3)      # point the camera looks at (the torso)
        self.robot_yaw = 0.0           # deg, which way the robot faces
        self.distance = 2.5            # m
        self.chase = True              # swing around behind the robot as it turns

    def _update_camera(self, dt):
        if self.chase:
            error = (self.robot_yaw - self.camera.yaw + 180.0) % 360.0 - 180.0
            self.camera.yaw += error * min(1.0, 2.0 * dt)
        front = np.array(self.camera.get_front())
        self.camera.pos = type(self.camera.pos)(*(self.target - front * self.distance))

    def on_mouse_scroll(self, x, y, scroll_x, scroll_y):
        if not (self.ui and self.ui.is_capturing()):
            self.distance = float(np.clip(self.distance * 0.9 ** scroll_y, 0.8, 15.0))


def keyboard_command(viewer, cfg):
    """Keys -> (forward speed, left speed, turn rate): the same values the policy practiced."""
    down = viewer.is_key_down
    shift = down(pyglet.window.key.LSHIFT) or down(pyglet.window.key.RSHIFT)
    vx = (cfg.run_speed if shift else cfg.walk_speed) * down("w") - cfg.back_speed * down("s")
    vy = cfg.strafe_speed * (down("q") - down("e"))
    yaw = cfg.turn_rate * (down("a") - down("d"))
    return [float(vx), float(vy), float(yaw)], shift


def newest_checkpoint():
    found = sorted(RUNS_DIR.glob("*/latest.pt"), key=lambda p: p.stat().st_mtime)
    if not found:
        sys.exit(f"[play] no checkpoint in {RUNS_DIR} -- train first (f01_train.py)")
    return found[-1]


def main():
    parser = argparse.ArgumentParser(description="drive the trained biped with the keyboard")
    parser.add_argument("--checkpoint", default=None, help="model .pt file (default: newest run's latest.pt)")
    args = parser.parse_args()

    wp.config.quiet = True
    path = Path(args.checkpoint) if args.checkpoint else newest_checkpoint()
    ckpt = torch.load(path, map_location="cuda:0", weights_only=True)
    cfg = Config(**ckpt["config"])   # the exact robot / motors / observations it trained with
    print(f"[play] {path} (iteration {ckpt['iteration']})")

    viewer = FollowViewer(vsync=False)
    viewer.renderer.set_title(f"Biped play -- {path.parent.name}/{path.name}")
    env = BipedEnv(cfg, num_envs=1, viewer=viewer, training=False)
    env.auto_reset = False   # let a fall be seen, then reset (below)
    policy = ActorCritic(env.num_obs, env.num_actions, cfg).to(env.device)
    policy.load_state_dict(ckpt["policy"])
    policy.eval()

    viewer.camera.fov = 45.0
    viewer.camera.pitch, viewer.camera.yaw = -15.0, 0.0
    state = {"cmd": [0.0, 0.0, 0.0], "run": False, "falls": 0, "reset": False}

    def panel(imgui):
        imgui.set_next_window_pos(imgui.ImVec2(320, 10), imgui.Cond_.first_use_ever)
        expanded, _ = imgui.begin("Keyboard control", flags=imgui.WindowFlags_.always_auto_resize.value)
        if expanded:
            imgui.text("W/S forward/back   A/D turn   Q/E strafe   Shift run   R reset")
            imgui.separator()
            c, v = state["cmd"], env.vel_heading[0].tolist()
            imgui.text(f"command  forward {c[0]:+5.2f} m/s   left {c[1]:+5.2f} m/s   turn {c[2]:+5.2f} rad/s"
                       + ("   RUN" if state["run"] else ""))
            imgui.text(f"actual   forward {v[0]:+5.2f} m/s   left {v[1]:+5.2f} m/s   "
                       f"turn {float(env.ang_vel_w[0, 2]):+5.2f} rad/s")
            feet = env.foot_contact[0].tolist()
            imgui.text(f"torso height {float(env.torso_com[0, 2]):.3f} m   feet down: "
                       f"L {'X' if feet[0] else '-'}  R {'X' if feet[1] else '-'}   falls {state['falls']}")
            _, viewer.chase = imgui.checkbox("chase camera (stay behind the robot)", viewer.chase)
            imgui.same_line()
            _, env.show_arrows = imgui.checkbox("arrows", env.show_arrows)
            if imgui.button("reset (R)"):
                state["reset"] = True
            if imgui.collapsing_header("motors: angle and torque (bar = % of max torque)"):
                q, tau = np.degrees(env.q[0].tolist()), env.tau[0].tolist()
                for name, motor, angle, t, t_max in zip(env.joint_names, env.motor_names, q, tau, env.max_tau_np):
                    side = "R" if ("Right" in name or name.endswith("_copy")) else "L"
                    imgui.text(f"{side} {motor:12s} {angle:+6.1f} deg")
                    imgui.same_line(220)
                    imgui.progress_bar(abs(t) / t_max, imgui.ImVec2(160, 0), f"{t:+5.2f} N*m")
        imgui.end()

    viewer.register_ui_callback(panel, "free")

    obs = env.reset_all()
    sim_time, fallen_for, r_was_down = 0.0, 0.0, False
    next_frame = time.perf_counter()
    while viewer.is_running():
        state["cmd"], state["run"] = keyboard_command(viewer, cfg)
        r_down = viewer.is_key_down("r")
        if (r_down and not r_was_down) or state["reset"]:
            obs, fallen_for, state["reset"] = env.reset_all(), 0.0, False
        r_was_down = r_down

        if not viewer.is_paused():
            env.commands[0] = torch.tensor(state["cmd"], device=env.device)
            obs = env.observe()                       # include the command just typed
            obs, _, done, _ = env.step(policy.act_inference(obs))
            sim_time += cfg.control_dt
            if bool(done[0]):                         # fell: leave it on the ground a moment
                if fallen_for == 0.0:
                    state["falls"] += 1
                fallen_for += cfg.control_dt
                if fallen_for >= FALLEN_PAUSE:
                    obs, fallen_for = env.reset_all(), 0.0

        viewer.target = env.torso_com[0].cpu().numpy()
        viewer.robot_yaw = float(np.degrees(env.heading[0].item()))
        env.render(sim_time)

        # real time: one control step per 20 ms
        next_frame += cfg.control_dt
        delay = next_frame - time.perf_counter()
        if delay > 0:
            time.sleep(delay)
        elif delay < -0.25:
            next_frame = time.perf_counter()
    viewer.close()


if __name__ == "__main__":
    main()
