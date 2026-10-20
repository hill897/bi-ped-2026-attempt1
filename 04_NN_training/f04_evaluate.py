"""
Report card for a trained policy: every keyboard command, tested on 64 robots for 10 s each.

    C:/Users/casey/miniconda3/envs/e01_newton312/python.exe 04_NN_training/f04_evaluate.py
        (newest run's latest.pt)   or   --checkpoint 04_NN_training/runs/<run>/model_02000.pt

Per command it prints the speed actually reached, how many robots fell, and what the gait looks
like: steps per second, how long a foot stays up, how far planted feet slide, how much of the time
both feet are down, and how hard the motors work. No window -- runs headless in a few seconds.
"""
import argparse
import sys
from pathlib import Path

import numpy as np
import torch
import warp as wp

sys.path.insert(0, str(Path(__file__).resolve().parent))
from m01_train_config import Config  # noqa: E402
from m02_biped_env import BipedEnv  # noqa: E402
from m03_ppo import ActorCritic  # noqa: E402
from f02_play import newest_checkpoint  # noqa: E402

ROBOTS_PER_COMMAND = 64
SECONDS = 10.0
SETTLE = 2.0   # s ignored at the start (getting up to speed)


def main():
    parser = argparse.ArgumentParser(description="evaluate a trained biped policy")
    parser.add_argument("--checkpoint", default=None)
    args = parser.parse_args()
    wp.config.quiet = True
    path = Path(args.checkpoint) if args.checkpoint else newest_checkpoint()
    ckpt = torch.load(path, map_location="cuda:0", weights_only=True)
    cfg = Config(**ckpt["config"])
    c = cfg
    commands = {  # name: (forward, left, turn) -- what the keys send in f02_play
        "stand":        (0, 0, 0),
        "walk (W)":     (c.walk_speed, 0, 0),
        "run (Shift+W)": (c.run_speed, 0, 0),
        "back (S)":     (-c.back_speed, 0, 0),
        "strafe L (Q)": (0, c.strafe_speed, 0),
        "strafe R (E)": (0, -c.strafe_speed, 0),
        "turn L (A)":   (0, 0, c.turn_rate),
        "turn R (D)":   (0, 0, -c.turn_rate),
        "walk+turn L":  (c.walk_speed, 0, c.turn_rate),
    }
    n = ROBOTS_PER_COMMAND
    env = BipedEnv(cfg, num_envs=n * len(commands), training=False)
    env.auto_reset = False
    policy = ActorCritic(env.num_obs, env.num_actions, cfg).to(env.device)
    policy.load_state_dict(ckpt["policy"])
    cmd = torch.tensor([v for v in commands.values()], dtype=torch.float32, device=env.device)
    env.commands[:] = cmd.repeat_interleave(n, dim=0)

    obs = env.reset_all()
    steps, settle = round(SECONDS / cfg.control_dt), round(SETTLE / cfg.control_dt)
    fallen = torch.zeros(env.num_envs, dtype=torch.bool, device=env.device)
    sums = {k: torch.zeros(env.num_envs, device=env.device) for k in
            ("vx", "vy", "wz", "touchdowns", "slip", "double", "airborne", "swing_h", "tau", "sat")}
    air_done, air_count = torch.zeros(env.num_envs, device=env.device), torch.zeros(env.num_envs, device=env.device)
    was_down, air_before = env.foot_contact.clone(), env.air_time.clone()
    for t in range(steps):
        obs, _, done, _ = env.step(policy.act_inference(obs))
        fallen |= done
        down = env.foot_contact
        if t >= settle:
            sums["vx"] += env.vel_heading[:, 0]
            sums["vy"] += env.vel_heading[:, 1]
            sums["wz"] += env.ang_vel_w[:, 2]
            landed = down & ~was_down                                  # foot just touched down
            sums["touchdowns"] += landed.sum(1)
            air_done += ((air_before + cfg.control_dt) * landed).sum(1)   # how long it was up before landing
            air_count += landed.sum(1)
            sums["slip"] += env.foot_slip.sum(1) / down.sum(1).clamp(min=1)
            sums["double"] += down.all(1).float()
            sums["airborne"] += (~down).all(1).float()
            sums["swing_h"] += torch.where(down, 0.0, env.foot_height).max(1).values
            sums["tau"] += (env.tau.abs() / env.max_tau).mean(1)
            sums["sat"] += (env.tau.abs() > 0.98 * env.max_tau).float().mean(1)
        was_down, air_before = down.clone(), env.air_time.clone()

    k = steps - settle
    print(f"\n{path}  (iteration {ckpt['iteration']})")
    print(f"{'command':14s} {'asked fwd/left/turn':>20s} {'got fwd/left/turn':>20s} {'falls':>6s} "
          f"{'steps/s':>8s} {'air s':>6s} {'slip':>6s} {'2-feet':>7s} {'0-feet':>7s} {'lift cm':>8s} "
          f"{'torque':>7s} {'at max':>7s}")
    for i, (name, ask) in enumerate(commands.items()):
        ok = ~fallen[i * n:(i + 1) * n]
        if not ok.any():
            print(f"{name:14s} {'':>20s} {'':>20s} {n:4d}/{n}  (all fell)")
            continue
        g = {key: (v[i * n:(i + 1) * n][ok] / k).mean().item() for key, v in sums.items()}
        air = (air_done[i * n:(i + 1) * n][ok].sum() / air_count[i * n:(i + 1) * n][ok].sum().clamp(min=1)).item()
        print(f"{name:14s} {ask[0]:+6.2f} {ask[1]:+6.2f} {ask[2]:+6.2f} {g['vx']:+6.2f} {g['vy']:+6.2f} {g['wz']:+6.2f} "
              f"{int((~ok).sum()):3d}/{n} {g['touchdowns'] / cfg.control_dt:8.2f} {air:6.2f} {g['slip']:6.2f} "
              f"{100 * g['double']:6.0f}% {100 * g['airborne']:6.0f}% {100 * g['swing_h']:8.1f} "
              f"{100 * g['tau']:6.0f}% {100 * g['sat']:6.0f}%")
    print("\n  steps/s: touchdowns per second (both feet)     air s: average time a foot is up per step\n"
          "  slip: speed of planted feet [m/s]   2-feet / 0-feet: share of time both feet down / both up\n"
          "  lift: highest swing foot [cm]       torque: average |torque| / max     at max: share of time saturated")


if __name__ == "__main__":
    main()
