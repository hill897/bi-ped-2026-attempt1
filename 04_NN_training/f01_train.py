"""
Train the biped to walk on command -- 4096 robots learning at once, the first 100 drawn live.

    C:/Users/casey/miniconda3/envs/e01_newton312/python.exe 04_NN_training/f01_train.py

    --envs 4096          robots simulated in parallel
    --view 100           robots drawn in the viewer (the rest train unseen)
    --iterations 3000    PPO iterations (each = 24 steps per robot + one network update)
    --headless           no window: fastest
    --resume <run>/latest.pt   continue a run (same folder, log keeps growing)

Each iteration:   rollout (robots act, physics steps)  ->  PPO update  ->  log / checkpoint
Output:           04_NN_training/runs/<date_time>/   config.json, log.csv, model_*.pt, latest.pt

Viewer: space = pause training, right-click + drag = shove a robot, H = hide panels,
        left-drag = orbit, WASD/QE = fly, F = frame everything.
Ctrl+C (or closing the window) saves latest.pt and stops.
"""
import argparse
import csv
import json
import sys
import time
from dataclasses import asdict
from datetime import datetime
from pathlib import Path

import numpy as np
import torch
import warp as wp
import newton

sys.path.insert(0, str(Path(__file__).resolve().parent))
from m01_train_config import Config, RUNS_DIR  # noqa: E402
from m02_biped_env import BipedEnv  # noqa: E402
from m03_ppo import PPO, ActorCritic, RolloutBuffer  # noqa: E402


class TrainPanel:
    """The 'Training' window in the viewer. Reads `self.info` (filled by the loop), sets flags."""

    def __init__(self, env, cfg, max_iteration):
        self.env, self.cfg, self.max_iteration = env, cfg, max_iteration
        self.info = {}
        self.history = {"return": [], "length": [], "track": []}
        self.draw_every_step = True     # off: draw once per iteration and train at full speed
        self.real_time = False          # on: slow the robots down to wall-clock speed
        self.save_now = False

    def __call__(self, imgui):
        i, cfg = self.info, self.cfg
        imgui.set_next_window_pos(imgui.ImVec2(320, 10), imgui.Cond_.first_use_ever)
        expanded, _ = imgui.begin("Training", flags=imgui.WindowFlags_.always_auto_resize.value)
        if expanded:
            imgui.text(f"iteration {i.get('iteration', 0)} / {self.max_iteration}     "
                       f"elapsed {time.strftime('%H:%M:%S', time.gmtime(i.get('elapsed', 0)))}")
            imgui.text(f"{self.env.num_envs} robots ({self.env.view_count} drawn)   "
                       f"{i.get('steps_per_s', 0) / 1e3:.0f}k steps/s")
            imgui.text(f"experience: {i.get('env_steps', 0) / 1e6:.1f} M steps = "
                       f"{i.get('env_steps', 0) * cfg.control_dt / 3600 / 24:.1f} robot-days")
            imgui.separator()
            imgui.text(f"episode return {i.get('return', 0):7.2f}    length {i.get('length_s', 0):5.1f} s"
                       f" / {cfg.episode_length_s:.0f}    falls {100 * i.get('fall_fraction', 0):3.0f} %")
            size = imgui.ImVec2(450, 60)
            for key, label in (("return", "episode return"), ("length", "episode length [s]"),
                               ("track", "velocity tracking (1 = perfect)")):
                if self.history[key]:
                    v = np.array(self.history[key], dtype=np.float32)
                    imgui.plot_lines(f"##{key}", v, overlay_text=f"{label}: {v[-1]:.2f}", graph_size=size)
            if imgui.collapsing_header("reward terms (weighted, per second)"):
                for name, value in i.get("terms", {}).items():
                    imgui.text(f"  {name:16s} {value:+8.4f}")
            imgui.text(f"exploration noise std {i.get('noise_std', 0):.3f}   learning rate {i.get('lr', 0):.1e}")
            imgui.separator()
            _, self.draw_every_step = imgui.checkbox("draw every step (off = full training speed)", self.draw_every_step)
            _, self.real_time = imgui.checkbox("real-time speed", self.real_time)
            _, self.env.show_arrows = imgui.checkbox("arrows: green = command, blue = actual, orange = turn",
                                                     self.env.show_arrows)
            if imgui.button("save checkpoint now"):
                self.save_now = True
            imgui.text("space: pause    right-drag: shove a robot    H: hide panels")
        imgui.end()


def save_checkpoint(path, policy, ppo, cfg, env, iteration):
    torch.save({"policy": policy.state_dict(), "optimizer": ppo.optimizer.state_dict(), "lr": ppo.lr,
                "iteration": iteration, "config": asdict(cfg), "joint_names": env.joint_names,
                "num_obs": env.num_obs, "num_actions": env.num_actions}, path)


def main():
    parser = argparse.ArgumentParser(description="train the biped walking policy")
    parser.add_argument("--envs", type=int, default=None, help="robots in parallel (default: Config.num_envs)")
    parser.add_argument("--view", type=int, default=100, help="robots drawn in the viewer")
    parser.add_argument("--iterations", type=int, default=None, help="default: Config.max_iterations")
    parser.add_argument("--headless", action="store_true", help="no viewer window")
    parser.add_argument("--resume", default=None, help="checkpoint to continue from")
    parser.add_argument("--seed", type=int, default=1)
    args = parser.parse_args()

    torch.manual_seed(args.seed)
    wp.config.quiet = True
    checkpoint = None
    if args.resume:
        checkpoint = torch.load(args.resume, map_location="cuda:0", weights_only=False)
        cfg = Config(**checkpoint["config"])   # same robot / rewards / network as before
        run_dir = Path(args.resume).resolve().parent
    else:
        cfg = Config()
        run_dir = RUNS_DIR / datetime.now().strftime("%Y%m%d_%H%M%S")
    if args.envs:
        cfg.num_envs = args.envs
    if args.iterations:
        cfg.max_iterations = args.iterations
    run_dir.mkdir(parents=True, exist_ok=True)

    viewer = None if args.headless else newton.viewer.ViewerGL(vsync=False)
    env = BipedEnv(cfg, cfg.num_envs, viewer=viewer, view_count=args.view)
    policy = ActorCritic(env.num_obs, env.num_actions, cfg).to(env.device)
    ppo = PPO(policy, cfg)
    buffer = RolloutBuffer(cfg.steps_per_env, cfg.num_envs, env.num_obs, env.num_actions, env.device)
    first = 0
    if checkpoint:
        policy.load_state_dict(checkpoint["policy"])
        ppo.optimizer.load_state_dict(checkpoint["optimizer"])
        ppo.lr, first = checkpoint["lr"], checkpoint["iteration"]
    last = first + cfg.max_iterations if checkpoint else cfg.max_iterations
    (run_dir / "config.json").write_text(json.dumps(asdict(cfg), indent=2))

    print(f"[train] {cfg.num_envs} x {env.robot_mass:.2f} kg robot, {env.num_actions} motors: "
          + ", ".join(f"{n} {m}" for n, m in zip(env.joint_names, env.motor_names)))
    print(f"[train] {env.num_obs} observations -> {env.num_actions} joint targets every {cfg.control_dt * 1000:.0f} ms")
    print(f"[train] writing to {run_dir}")

    panel = None
    if viewer is not None:
        panel = TrainPanel(env, cfg, last)
        viewer.register_ui_callback(panel, "free")
        side = int(np.ceil(np.sqrt(env.view_count))) * 2.0   # grid width [m]
        viewer.set_camera(pos=wp.vec3(0.55 * side + 2, -0.55 * side - 2, 0.35 * side + 1.5), pitch=-25.0, yaw=135.0)

    csv_path = run_dir / "log.csv"
    new_log = not csv_path.exists()
    log_file = open(csv_path, "a", newline="")
    log = csv.writer(log_file)
    if new_log:
        log.writerow(["iteration", "env_steps", "wall_s", "return", "length_s", "fall_fraction", "noise_std", "lr",
                      "value_loss", "surrogate_loss", "kl", "steps_per_s", *env.reward_names])

    obs = env.reset_all()
    sim_time, env_steps, start = 0.0, first * cfg.num_envs * cfg.steps_per_env, time.perf_counter()
    episodes = None
    iteration = first
    try:
        for iteration in range(first + 1, last + 1):
            t0 = time.perf_counter()

            # 1. rollout: every robot acts steps_per_env times
            for step in range(cfg.steps_per_env):
                sample = policy.act(obs)
                obs, reward, done, time_out = env.step(sample["actions"])
                # A time-out isn't a failure: credit the robot with the value of where it got to.
                reward = reward + cfg.gamma * sample["values"] * time_out
                buffer.add(sample, reward, done)
                sim_time += cfg.control_dt

                if viewer is not None and (panel.draw_every_step or step == cfg.steps_per_env - 1):
                    frame_start = time.perf_counter()
                    env.render(sim_time)
                    while viewer.is_paused() and viewer.is_running():
                        env.render(sim_time)
                    if not viewer.is_running():
                        raise KeyboardInterrupt
                    if panel.real_time:
                        time.sleep(max(0.0, cfg.control_dt - (time.perf_counter() - frame_start)))
            buffer.compute_returns(policy.value(obs), cfg.gamma, cfg.lam)

            # 2. learn from it
            stats = ppo.update(buffer)

            # 3. log
            dt = time.perf_counter() - t0
            env_steps += cfg.num_envs * cfg.steps_per_env
            episodes = env.pop_episode_stats() or episodes   # keep the last numbers if no episode ended
            info = dict(iteration=iteration, env_steps=env_steps, elapsed=time.perf_counter() - start,
                        steps_per_s=cfg.num_envs * cfg.steps_per_env / dt, **stats, **(episodes or {}))
            if episodes:
                log.writerow([iteration, env_steps, f"{info['elapsed']:.1f}", f"{episodes['return']:.4f}",
                              f"{episodes['length_s']:.3f}", f"{episodes['fall_fraction']:.4f}",
                              f"{stats['noise_std']:.4f}", f"{stats['lr']:.2e}", f"{stats['value_loss']:.5f}",
                              f"{stats['surrogate_loss']:.5f}", f"{stats['kl']:.5f}", f"{info['steps_per_s']:.0f}",
                              *[f"{episodes['terms'][k]:.5f}" for k in env.reward_names]])
            if panel is not None:
                panel.info = info
                if episodes:
                    track = episodes["terms"]["track_lin_vel"] / (cfg.rewards["track_lin_vel"] or 1)
                    for key, value in (("return", episodes["return"]), ("length", episodes["length_s"]), ("track", track)):
                        panel.history[key] = (panel.history[key] + [value])[-300:]
            if iteration % 10 == 0 or iteration == first + 1:
                e = episodes or {}
                print(f"[train] it {iteration:5d}  return {e.get('return', 0):7.2f}  length {e.get('length_s', 0):5.1f} s  "
                      f"falls {100 * e.get('fall_fraction', 0):3.0f}%  track {e.get('terms', {}).get('track_lin_vel', 0):.3f}  "
                      f"noise {stats['noise_std']:.3f}  lr {stats['lr']:.1e}  {info['steps_per_s'] / 1e3:.0f}k steps/s")
                log_file.flush()

            # 4. checkpoint
            if iteration % cfg.save_every == 0 or (panel is not None and panel.save_now):
                save_checkpoint(run_dir / f"model_{iteration:05d}.pt", policy, ppo, cfg, env, iteration)
                save_checkpoint(run_dir / "latest.pt", policy, ppo, cfg, env, iteration)
                if panel is not None:
                    panel.save_now = False
                print(f"[train] saved model_{iteration:05d}.pt")
    except KeyboardInterrupt:
        print("[train] stopping")
    finally:
        if iteration > first:
            save_checkpoint(run_dir / "latest.pt", policy, ppo, cfg, env, iteration)
            print(f"[train] saved {run_dir / 'latest.pt'} (iteration {iteration})")
        log_file.close()
        if viewer is not None:
            viewer.close()


if __name__ == "__main__":
    main()
