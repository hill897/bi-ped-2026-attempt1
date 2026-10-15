"""
Sim <-> control center plumbing (ZeroMQ, JSON messages over localhost).

    m05_robot_sim                                     m06_robot_control
    SimLink.send_state()   --- PUB  :5555 --->  SUB   ControlLink.recv_state()
    SimLink.recv_messages() <-- PULL :5556 ---  PUSH  ControlLink.send()

Either side can be started first or restarted: ZeroMQ reconnects on its own. Neither side ever
blocks on the other, so the sim keeps running (holding the stand pose) with no controller.
The control center only ever sees the NEWEST state (CONFLATE), so it can't fall behind.

Messages are plain dicts (sent as JSON):

  state  (sim -> control):  {"type": "state", "step", "sim_time", "paused", "cmd_id", "cmd_age",
                             "controlled", "robot", "joint_names", "q", "qd", "q_target", "q_stand",
                             "q_lower", "q_upper", "stand_height", "torso_com", "torso_quat",
                             "torso_lin_vel", "torso_ang_vel", "body_names", "body_q", "body_qd"}
                            (see m05_robot_sim RobotSim.state_msg for units)
  command (control -> sim): {"type": "command", "id": int, "q_target": [rad] per joint,
                             "tau_ff": [N*m] per joint (optional)}
  reset   (control -> sim): {"type": "reset"}             back to the stand (`start`) pose, sim_time = 0
"""
import zmq

import m02_run_settings as rs


class SimLink:
    """The simulation's end. Binds both sockets (the sim is the fixed point)."""

    def __init__(self):
        ctx = zmq.Context.instance()
        self.pub = ctx.socket(zmq.PUB)
        self.pub.setsockopt(zmq.SNDHWM, 2)      # don't queue up old states for a slow reader
        self.pub.setsockopt(zmq.LINGER, 0)
        self.pub.bind(rs.STATE_ADDR)
        self.pull = ctx.socket(zmq.PULL)
        self.pull.setsockopt(zmq.LINGER, 0)
        self.pull.bind(rs.COMMAND_ADDR)

    def send_state(self, msg):
        try:
            self.pub.send_json(msg, flags=zmq.NOBLOCK)
        except zmq.Again:
            pass  # nobody listening / reader busy: drop it, a newer one comes next frame

    def recv_messages(self):
        """Every message that arrived since the last call, oldest first. Never blocks."""
        out = []
        while True:
            try:
                out.append(self.pull.recv_json(flags=zmq.NOBLOCK))
            except zmq.Again:
                return out

    def close(self):
        self.pub.close()
        self.pull.close()


class ControlLink:
    """The control center's end. Connects to the sim's sockets."""

    def __init__(self):
        ctx = zmq.Context.instance()
        self.sub = ctx.socket(zmq.SUB)
        self.sub.setsockopt(zmq.CONFLATE, 1)    # keep only the newest state
        self.sub.setsockopt(zmq.SUBSCRIBE, b"")
        self.sub.setsockopt(zmq.LINGER, 0)
        self.sub.connect(rs.STATE_ADDR)
        self.push = ctx.socket(zmq.PUSH)
        self.push.setsockopt(zmq.IMMEDIATE, 1)  # don't queue commands while the sim is down
        self.push.setsockopt(zmq.SNDHWM, 2)
        self.push.setsockopt(zmq.LINGER, 0)
        self.push.connect(rs.COMMAND_ADDR)

    def recv_state(self, timeout_ms=1000):
        """Newest state dict, or None if nothing arrived within the timeout."""
        if self.sub.poll(timeout_ms):
            return self.sub.recv_json()
        return None

    def send(self, msg):
        """Send a command / reset dict. Returns False if the sim isn't connected."""
        try:
            self.push.send_json(msg, flags=zmq.NOBLOCK)
            return True
        except zmq.Again:
            return False

    def close(self):
        self.sub.close()
        self.push.close()
