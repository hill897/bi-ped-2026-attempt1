"""
Generic control center: works with any robot the sim (m05_robot_sim) is running.

Receives the full robot state every frame, asks a policy what to do, sends back one command:

    state (q, qd, torso pose / velocity, every body) --> policy.act(state) --> q_target [, tau_ff]

The policy outputs JOINT TARGETS for the PD "magic motors" inside the sim (plus an optional
feedforward torque). Everything robot-specific it needs -- joint names and order, stand pose,
limits, stand height -- arrives in the state message, so nothing here depends on the robot.

Run (with the sim already running, or let m07_robot_launch start both):
    python 02_Python_Files/m06_robot_control.py [--policy squat|hold|wiggle] [--no-auto-reset]

The built-in policies prove the plumbing. A new controller (later: the neural network) is another
class here with the same method, added to POLICIES:

    class MyPolicy:
        def act(self, state):            # state: dict, see m04_robot_comms
            return q_target, tau_ff      # lists / arrays in state["joint_names"] order; tau_ff may be None
"""
import argparse
import math
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))  # find the m0x modules from any working dir
import m02_run_settings as rs  # noqa: E402
from m04_robot_comms import ControlLink  # noqa: E402


# --- built-in policies: state dict in -> (q_target, tau_ff or None) out ------------------------
class HoldPolicy:
    """Stand still in the YAML `start` pose."""

    def act(self, state):
        return state["q_stand"], None


class WigglePolicy:
    """Every joint swings a few degrees around the stand pose -- shows commands are getting through."""

    amplitude = math.radians(4)
    period = 2.0   # s

    def act(self, state):
        q = np.array(state["q_stand"]) + self.amplitude * math.sin(2 * math.pi * state["sim_time"] / self.period)
        return np.clip(q, state["q_lower"], state["q_upper"]), None


class SquatPolicy:
    """Slow squat: bend every joint further in the direction it's already bent in the stand pose,
    up to (1 + depth) times its stand angle, and back. With a flat-foot stand pose (for pitch-only
    legs hip + knee + ankle = 0) the scaled pose keeps the feet flat; joints standing at 0 don't move."""

    depth = 2.5    # at the bottom every joint is at 3.5x its stand angle
    period = 3.0   # s per squat

    def act(self, state):
        scale = 1 + 0.5 * self.depth * (1 - math.cos(2 * math.pi * state["sim_time"] / self.period))
        q = scale * np.array(state["q_stand"])
        return np.clip(q, state["q_lower"], state["q_upper"]), None


POLICIES = {"squat": SquatPolicy, "hold": HoldPolicy, "wiggle": WigglePolicy}


def main():
    parser = argparse.ArgumentParser(description="robot control center")
    parser.add_argument("--policy", choices=POLICIES, default="squat")
    parser.add_argument("--no-auto-reset", action="store_true", help="don't reset the sim when the robot falls")
    args = parser.parse_args()

    policy = POLICIES[args.policy]()
    link = ControlLink()
    print(f"[ctrl] policy '{args.policy}', listening for state on {rs.STATE_ADDR}")

    cmd_id = 0
    connected, waiting_msg = False, False
    states_this_second, next_print = 0, time.perf_counter() + 1.0
    reset_sent_at = -1.0
    try:
        while True:
            state = link.recv_state(timeout_ms=1000)
            if state is None:
                if connected or not waiting_msg:
                    print("[ctrl] waiting for the simulation ...")
                connected, waiting_msg = False, True
                continue
            if not connected:
                print(f"[ctrl] receiving state from the simulation ({state['robot']}, "
                      f"{len(state['joint_names'])} joints)")
                states_this_second, next_print = 0, time.perf_counter() + 1.0
                connected = True
            states_this_second += 1

            # fell over? -> start a new episode (once per fall)
            fallen = state["torso_com"][2] < rs.FALLEN_FRACTION * state["stand_height"]
            if not args.no_auto_reset and fallen and state["sim_time"] > 0.5:
                if time.perf_counter() - reset_sent_at > 1.0:
                    print(f"[ctrl] fell at t={state['sim_time']:.2f} s -- resetting")
                    link.send({"type": "reset"})
                    reset_sent_at = time.perf_counter()
                continue

            q_target, tau_ff = policy.act(state)
            cmd = {"type": "command", "id": cmd_id, "q_target": [float(x) for x in q_target]}
            if tau_ff is not None:
                cmd["tau_ff"] = [float(x) for x in tau_ff]
            link.send(cmd)
            cmd_id += 1

            if time.perf_counter() >= next_print:
                next_print += 1.0
                err = np.degrees(np.abs(np.array(state["q_target"]) - np.array(state["q"]))).max()
                in_flight = cmd_id - 1 - state["cmd_id"] if state["cmd_id"] is not None else "-"
                print(f"[ctrl] t={state['sim_time']:7.2f} s  {states_this_second:3d} states/s  "
                      f"torso height {state['torso_com'][2]:5.3f} m  max joint error {err:4.1f} deg  "
                      f"commands in flight {in_flight}")
                states_this_second = 0
    except KeyboardInterrupt:
        pass
    finally:
        link.close()
        print("[ctrl] stopped")


if __name__ == "__main__":
    main()
