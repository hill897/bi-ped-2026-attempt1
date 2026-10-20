"""
Biped walking environment: N copies of the robot in ONE Newton model, all stepped together on the GPU.

    policy actions (N x 10)                                         observations (N x 42)
          |                                                                   ^
          v                                                                   |
    joint targets = stand pose + 0.25 * action  -->  Newton / MuJoCo-Warp  -->  read state
    (PD "magic motors" run inside the physics)       4 substeps x 5 ms           |
                                                                                 v
                                                     rewards, falls, resets, new commands

Every robot lives in its own Newton "world": same model, never touching each other, all
standing at the origin of their world. The viewer spreads the first few worlds out on a grid
purely for display.

The whole loop stays on the GPU. Newton's arrays are wrapped as PyTorch tensors with
wp.to_torch() (no copy -- same memory), so the policy reads joint angles straight out of the
simulator and writes joint targets straight into it.

Same class for training (thousands of robots, random commands / shoves) and for f02_play.py
(one robot, commands from the keyboard): that guarantees the policy sees exactly the
observations it was trained on.

Use:
    env = BipedEnv(cfg, num_envs=4096, viewer=viewer)
    obs = env.reset_all()
    obs, reward, done, time_out = env.step(actions)
"""
import math
import sys
from pathlib import Path

import numpy as np
import torch
import warp as wp
import newton
from scipy.spatial.transform import Rotation

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "02_Python_Files"))  # the YAML -> Newton loader
from m01_assembly_loader import load_assembly  # noqa: E402
from m03_robot_build import lowest_point  # noqa: E402

from m01_train_config import PROJECT_DIR  # noqa: E402


# --- quaternion helpers (Newton stores quaternions as x, y, z, w) ----------------------------
def quat_rotate(q, v):
    """Rotate vectors v (..., 3) by quaternions q (..., 4): body frame -> world frame."""
    xyz, w = q[..., :3], q[..., 3:4]
    t = 2.0 * torch.cross(xyz, v, dim=-1)
    return v + w * t + torch.cross(xyz, t, dim=-1)


def quat_rotate_inv(q, v):
    """Rotate vectors v (..., 3) by the inverse of q: world frame -> body frame."""
    xyz, w = q[..., :3], q[..., 3:4]
    t = 2.0 * torch.cross(xyz, v, dim=-1)
    return v - w * t + torch.cross(xyz, t, dim=-1)


class BipedEnv:
    def __init__(self, cfg, num_envs, viewer=None, view_count=100, training=True, device="cuda:0"):
        """training=False (f02_play): no random commands, shoves, observation noise or time-outs."""
        self.cfg, self.num_envs, self.viewer, self.training = cfg, num_envs, viewer, training
        self.auto_reset = True     # reset fallen / timed-out robots inside step()
        self.dt = cfg.control_dt
        assert cfg.substeps % 2 == 0, "substeps must be even (state buffers swap inside the CUDA graph)"
        assert wp.get_device(device).is_cuda, "this environment needs a CUDA GPU"

        self._build_model()
        if viewer is not None:   # before the graph capture, or mouse shoves wouldn't be recorded into it
            self._setup_viewer(view_count)
        self.solver = newton.solvers.SolverMuJoCo(
            self.model, use_mujoco_contacts=True,   # MuJoCo's own collision: 8 contacts per robot, fast
            iterations=cfg.solver_iterations, ls_iterations=10,
            nconmax=cfg.nconmax, njmax=cfg.njmax)
        self.state_0, self.state_1 = self.model.state(), self.model.state()
        self.control = self.model.control()
        newton.eval_fk(self.model, self.model.joint_q, self.model.joint_qd, self.state_0)
        self.sim_dt = cfg.control_dt / cfg.substeps

        # Record the substep loop once as a CUDA graph, replay it every control step.
        with wp.ScopedCapture() as capture:
            self._simulate()
        self.graph = capture.graph

        # Run PyTorch on Warp's CUDA stream: every torch op and every physics launch then
        # executes in the order we issue them -- no explicit synchronization needed.
        torch.cuda.set_stream(wp.stream_to_torch(wp.get_stream(device)))
        self.device = torch.device(device)

        self._make_tensors()

    # =============================================================================================
    # building
    # =============================================================================================
    def _build_model(self):
        cfg = self.cfg
        asm = load_assembly(PROJECT_DIR / cfg.robot_yaml)
        asm.spec.setdefault("scene", {})["ground_plane"] = False  # one shared ground instead of one per robot
        robot = newton.ModelBuilder()
        built = asm.build(robot)

        free = [n for n, j in asm.joints.items() if j["type"] == "free"]
        assert len(free) == 1, f"a robot needs exactly one free joint (the torso), found {free}"
        self.joint_names = [n for n, j in asm.joints.items() if j["type"] in ("revolute", "prismatic")]
        jids = [built.joint[n] for n in self.joint_names]
        self.q_idx = [robot.joint_q_start[j] for j in jids]     # actuated coords within one robot
        self.qd_idx = [robot.joint_qd_start[j] for j in jids]   # actuated dofs within one robot
        self.root_qd = robot.joint_qd_start[built.joint[free[0]]]
        self.torso = built.body[asm.joints[free[0]]["child"]]

        # lift the robot so its lowest point starts just above the ground
        robot.joint_q[robot.joint_q_start[built.joint[free[0]]] + 2] += cfg.spawn_clearance - lowest_point(asm)

        # motors: this experiment's PD gains and torque limits replace the YAML's
        self.motor_names, kp, kd, max_tau = [], [], [], []
        for name, dof in zip(self.joint_names, self.qd_idx):
            prefix = next((p for p in cfg.motors if name.startswith(p)), None)
            assert prefix is not None, f"joint {name} has no entry in Config.motors"
            label, p_gain, d_gain, tau = cfg.motors[prefix]
            robot.joint_target_ke[dof], robot.joint_target_kd[dof], robot.joint_effort_limit[dof] = p_gain, d_gain, tau
            self.motor_names.append(label)
            kp.append(p_gain), kd.append(d_gain), max_tau.append(tau)
        self.kp_np, self.kd_np, self.max_tau_np = np.array(kp), np.array(kd), np.array(max_tau)

        # feet = the two bodies at the ends of the kinematic tree (no joint hangs from them), left first
        parents = set(robot.joint_parent)
        feet = [b for b in range(robot.body_count) if b not in parents]
        assert len(feet) == 2, f"expected a biped with two feet (leaf bodies), found {len(feet)}"
        self.feet = sorted(feet, key=lambda b: -robot.body_q[b][1])
        # contact check points: the corners of every box shape on each foot (in the foot's frame)
        corners = []
        for b in self.feet:
            pts = []
            for s in range(robot.shape_count):
                if robot.shape_body[s] == b and robot.shape_type[s] == newton.GeoType.BOX:
                    xf, half = np.array(robot.shape_transform[s]), np.array(robot.shape_scale[s])
                    for sign in np.array(np.meshgrid([-1, 1], [-1, 1], [-1, 1])).T.reshape(-1, 3):
                        pts.append(xf[:3] + Rotation.from_quat(xf[3:]).apply(sign * half))
            assert pts, f"foot body {robot.body_label[b]} has no box shape to detect ground contact with"
            corners.append(pts)
        self.foot_corners_np = np.array(corners, dtype=np.float32)   # (2 feet, K corners, 3)

        self.torso_com_np = np.array(robot.body_com[self.torso], dtype=np.float32)
        self.default_q_np = np.array([robot.joint_q[i] for i in self.q_idx], dtype=np.float32)
        self.lower_np = np.array([robot.joint_limit_lower[i] for i in self.qd_idx], dtype=np.float32)
        self.upper_np = np.array([robot.joint_limit_upper[i] for i in self.qd_idx], dtype=np.float32)
        self.body_names = list(robot.body_label)

        # Contact stiffness. Newton hands MuJoCo time constant = 2 / kd and damping ratio =
        # kd / 2 / sqrt(ke); this kd / ke pair gives the configured time constant, critically damped.
        kd = 2.0 / cfg.contact_time_constant
        contact = dict(ke=(kd / 2) ** 2, kd=kd)
        robot.shape_material_ke = [contact["ke"]] * robot.shape_count
        robot.shape_material_kd = [contact["kd"]] * robot.shape_count

        # N copies, each in its own world, plus one ground plane shared by all of them
        scene = newton.ModelBuilder()
        newton.solvers.SolverMuJoCo.register_custom_attributes(scene)   # passive joint springs from the YAML
        scene.replicate(robot, self.num_envs)
        scene.add_ground_plane(cfg=newton.ModelBuilder.ShapeConfig(**contact))
        self.model = scene.finalize()
        self.robot_mass = float(sum(robot.body_mass))

    def _make_tensors(self):
        cfg, N, dev = self.cfg, self.num_envs, self.device
        f32 = dict(device=dev, dtype=torch.float32)

        # Live views into the simulator's memory, one row per robot
        self.jq = wp.to_torch(self.state_0.joint_q).view(N, -1)         # joint coords (root pose + angles)
        self.jqd = wp.to_torch(self.state_0.joint_qd).view(N, -1)       # joint velocities
        self.bq = wp.to_torch(self.state_0.body_q).view(N, -1, 7)       # body poses: x y z qx qy qz qw
        self.bqd = wp.to_torch(self.state_0.body_qd).view(N, -1, 6)     # body velocities: v (at COM), w
                                                                        # (only the torso's is used, see _measure_slip)
        self.target = wp.to_torch(self.control.joint_target_pos).view(N, -1)  # PD motor targets
        self.init_jq = wp.to_torch(self.model.joint_q).view(N, -1)[0].clone()  # the stand pose

        self.q_idx_t = torch.tensor(self.q_idx, device=dev)
        self.qd_idx_t = torch.tensor(self.qd_idx, device=dev)
        self.default_q = torch.tensor(self.default_q_np, **f32)
        self.lower = torch.tensor(self.lower_np, **f32)
        self.upper = torch.tensor(self.upper_np, **f32)
        mid, half = (self.lower + self.upper) / 2, (self.upper - self.lower) / 2
        self.soft_lower, self.soft_upper = mid - 0.9 * half, mid + 0.9 * half   # joint_limits reward starts here
        self.kp, self.kd = torch.tensor(self.kp_np, **f32), torch.tensor(self.kd_np, **f32)
        self.max_tau = torch.tensor(self.max_tau_np, **f32)
        self.hip_yaw = torch.tensor([m == "hip yaw" for m in self.motor_names], device=dev)
        self.torso_com_local = torch.tensor(self.torso_com_np, **f32)
        self.foot_corners = torch.tensor(self.foot_corners_np, **f32)
        self.foot_slip = torch.zeros(N, 2, **f32)             # per foot: contact-point sliding speed [m/s]
        self.gravity_dir = torch.tensor([0.0, 0.0, -1.0], **f32)
        self.x_axis = torch.tensor([1.0, 0.0, 0.0], **f32)

        self.num_actions = len(self.joint_names)
        self.num_obs = 14 + 3 * self.num_actions
        self.max_episode_steps = round(cfg.episode_length_s / self.dt) if self.training else 2**62

        A = self.num_actions
        self.commands = torch.zeros(N, 3, **f32)              # vx [m/s], vy [m/s], yaw rate [rad/s]
        self.actions = torch.zeros(N, A, **f32)
        self.last_actions = torch.zeros(N, A, **f32)
        self.last_qd = torch.zeros(N, A, **f32)
        self.tau = torch.zeros(N, A, **f32)                   # estimated motor torques (for rewards / display)
        self.episode_step = torch.zeros(N, dtype=torch.long, device=dev)   # time-out clock (random start)
        self.steps_alive = torch.zeros(N, dtype=torch.long, device=dev)    # steps since the last reset (stats)
        self.command_timer = torch.zeros(N, **f32)
        self.push_timer = torch.zeros(N, **f32)
        self.air_time = torch.zeros(N, 2, **f32)              # per foot: seconds since it left the ground
        self.gait_phase = torch.zeros(N, **f32)               # 0..1 through the current stride
        self.foot_due_down = torch.ones(N, 2, dtype=torch.bool, device=dev)   # what the gait clock wants

        self.reward_names = list(cfg.rewards)
        self.reward_scale = torch.tensor([cfg.rewards[k] * self.dt for k in self.reward_names], **f32)
        self.episode_sums = torch.zeros(N, len(self.reward_names), **f32)
        self._clear_episode_stats()

        noise = [cfg.noise_lin_vel] * 3 + [cfg.noise_ang_vel] * 3 + [cfg.noise_gravity] * 3 + [0.0] * 5 \
            + [cfg.noise_joint_pos] * A + [cfg.noise_joint_vel] * A + [0.0] * A
        self.obs_noise = torch.tensor(noise, **f32)

        # bool mask handed to Newton's forward kinematics after a reset
        self.reset_mask = torch.zeros(N, dtype=torch.bool, device=dev)
        self.reset_mask_wp = wp.from_torch(self.reset_mask, dtype=wp.bool)

        self.stand_height = None   # torso COM height in the stand pose, measured on the first reset

    # =============================================================================================
    # physics
    # =============================================================================================
    def _simulate(self):
        """One control step = cfg.substeps physics steps (recorded into the CUDA graph)."""
        for _ in range(self.cfg.substeps):
            self.state_0.clear_forces()
            if self.viewer is not None:
                self.viewer.apply_forces(self.state_0)   # right-click drag shoves a robot
            self.solver.step(self.state_0, self.state_1, self.control, None, self.sim_dt)
            self.state_0, self.state_1 = self.state_1, self.state_0

    # =============================================================================================
    # the RL interface
    # =============================================================================================
    def reset_all(self):
        """Reset every robot. During training the episode clocks start at random points so the
        robots don't all time out together. Returns the first observations."""
        self.reset_mask[:] = True
        self._reset(self.reset_mask)
        if self.training:
            self.episode_step[:] = torch.randint_like(self.episode_step, self.max_episode_steps)
        self._read_state()
        if self.stand_height is None:
            self.stand_height = float(self.torso_com[0, 2])
        return self.observe()

    def step(self, actions):
        """Apply one batch of actions, advance 20 ms, and return
        (observations, rewards, done, time_out). Robots that are done are reset already (if
        auto_reset) -- their observation is the first one of their next episode."""
        cfg = self.cfg
        self.actions = actions.clamp(-cfg.action_clip, cfg.action_clip)
        q_target = (self.default_q + cfg.action_scale * self.actions).clamp(self.lower, self.upper)
        self.target[:, self.qd_idx_t] = q_target
        if self.training:
            self._push_robots()
        prev_corners, prev_contact = self.foot_corners_w, self.foot_contact

        wp.capture_launch(self.graph)   # the physics: substeps x MuJoCo step, all robots at once

        self.episode_step += 1
        self.steps_alive += 1
        self._read_state()
        self._measure_slip(prev_corners, prev_contact)
        self.tau = (self.kp * (q_target - self.q) - self.kd * self.qd).clamp(-self.max_tau, self.max_tau)
        self.air_time = torch.where(self.foot_contact, 0.0, self.air_time + self.dt)
        self._advance_gait_clock()

        fell = self.fallen()
        time_out = self.episode_step >= self.max_episode_steps
        done = fell | time_out

        every_term = self.reward_terms(fell)
        terms = torch.stack([every_term[k] for k in self.reward_names], dim=1) * self.reward_scale
        reward = terms.sum(1)
        self.episode_sums += terms
        self.last_actions[:] = self.actions
        self.last_qd[:] = self.qd

        if self.training:   # new random command when a robot's command timer runs out
            self.command_timer -= self.dt
            change = self.command_timer <= 0
            self.commands[:] = torch.where(change[:, None], self.sample_commands(), self.commands)
            self.command_timer[:] = torch.where(change, self._random_interval(cfg.command_change_s), self.command_timer)

        self._record_episode_stats(done, fell)
        if self.auto_reset:
            self.reset_mask[:] = done
            self._reset(self.reset_mask)
            self._read_state()
        return self.observe(), reward, done, time_out

    def observe(self):
        """What the policy sees: 44 numbers per robot, all relative to the robot itself."""
        angle = 2 * math.pi * self.gait_phase
        clock = torch.stack([torch.sin(angle), torch.cos(angle)], dim=1) * self.moving()[:, None]
        obs = torch.cat([
            self.lin_vel_b,                 # 3  torso velocity, torso frame [m/s]
            self.ang_vel_b,                 # 3  torso spin, torso frame [rad/s]
            self.gravity_b,                 # 3  "which way is down", torso frame (= tilt)
            self.commands,                  # 3  what we're asked to do: vx, vy, yaw rate
            clock,                          # 2  gait clock (zeros when told to stand)
            self.q - self.default_q,        # 10 joint angles relative to the stand pose [rad]
            self.qd,                        # 10 joint speeds [rad/s]
            self.actions,                   # 10 the previous decision
        ], dim=1)
        if self.training:
            obs = obs + self.obs_noise * (2 * torch.rand_like(obs) - 1)
        return obs

    def fallen(self):
        too_low = self.torso_com[:, 2] < self.cfg.fall_height * self.stand_height
        too_tilted = self.gravity_b[:, 2] > -math.cos(math.radians(self.cfg.fall_tilt_deg))
        return too_low | too_tilted

    # =============================================================================================
    # rewards -- each term is a number per robot; f01_train shows their running averages
    # =============================================================================================
    def reward_terms(self, fell):
        cfg, cmd = self.cfg, self.commands
        moving = self.moving()
        lin_err = ((cmd[:, :2] - self.vel_heading) ** 2).sum(1)
        yaw_err = (cmd[:, 2] - self.ang_vel_w[:, 2]) ** 2
        swinging = ~self.foot_due_down

        return {
            "track_lin_vel": torch.exp(-lin_err / cfg.tracking_sigma_lin ** 2),
            "track_yaw_rate": torch.exp(-yaw_err / cfg.tracking_sigma_yaw ** 2),
            "gait_contact": (self.foot_contact == self.foot_due_down).float().mean(1),
            "swing_height": ((self.foot_height - cfg.swing_height) ** 2 * swinging).sum(1),
            "vertical_vel": self.lin_vel_w[:, 2] ** 2,
            "roll_pitch_rate": (self.ang_vel_b[:, :2] ** 2).sum(1),
            "tilt": (self.gravity_b[:, :2] ** 2).sum(1),
            "torques": (self.tau ** 2).sum(1),
            "joint_acc": (((self.qd - self.last_qd) / self.dt) ** 2).sum(1),
            "action_rate": ((self.actions - self.last_actions) ** 2).sum(1),
            "feet_slip": self.foot_slip.sum(1),
            "joint_limits": ((self.soft_lower - self.q).clamp(min=0) + (self.q - self.soft_upper).clamp(min=0)).sum(1),
            "hip_yaw_pose": ((self.q - self.default_q).abs() * self.hip_yaw).sum(1),
            "stand_still": (self.q - self.default_q).abs().sum(1) * ~moving,
            "fall": fell.float(),
        }

    # =============================================================================================
    # gait clock
    # =============================================================================================
    def moving(self):
        """Robots that are asked to move or turn (the rest are asked to stand still)."""
        return (self.commands[:, :2].norm(dim=1) > 0.05) | (self.commands[:, 2].abs() > 0.05)

    def _advance_gait_clock(self):
        """Tick the metronome and work out which feet should be down right now. Stride time
        and stance share blend from their walking to their running values with forward speed."""
        cfg = self.cfg
        blend = ((self.commands[:, 0] - cfg.walk_speed) / (cfg.run_speed - cfg.walk_speed)).clamp(0, 1)
        period = cfg.gait_period[0] + (cfg.gait_period[1] - cfg.gait_period[0]) * blend
        stance = cfg.stance_fraction[0] + (cfg.stance_fraction[1] - cfg.stance_fraction[0]) * blend
        self.gait_phase = (self.gait_phase + self.dt / period) % 1.0
        leg_phase = torch.stack([self.gait_phase, (self.gait_phase + 0.5) % 1.0], dim=1)   # right foot half a stride later
        self.foot_due_down = (leg_phase < stance[:, None]) | ~self.moving()[:, None]       # standing: both down

    # =============================================================================================
    # commands, shoves, resets
    # =============================================================================================
    def sample_commands(self):
        """A new random command for every robot (the caller decides which ones take it).
        Half are exact keyboard combos (the values f02_play sends: walk / run / back, strafe, turn),
        the rest are anywhere in between, and some are "stand still"."""
        cfg, N, dev = self.cfg, self.num_envs, self.device

        def pick(values):
            return torch.tensor(values, device=dev)[torch.randint(len(values), (N,), device=dev)]

        def uniform(lo, hi):
            return lo + (hi - lo) * torch.rand(N, device=dev)

        keyboard = torch.stack([pick([0.0, cfg.walk_speed, cfg.run_speed, -cfg.back_speed]),
                                pick([0.0, 0.0, cfg.strafe_speed, -cfg.strafe_speed]),
                                pick([0.0, 0.0, cfg.turn_rate, -cfg.turn_rate])], dim=1)
        anywhere = torch.stack([uniform(-cfg.back_speed, cfg.run_speed),
                                uniform(-cfg.strafe_speed, cfg.strafe_speed),
                                uniform(-cfg.turn_rate, cfg.turn_rate)], dim=1)
        r = torch.rand(N, 1, device=dev)
        cmd = torch.where(r < cfg.keyboard_fraction, keyboard, anywhere)
        cmd = torch.where(r > 1 - cfg.stand_fraction, 0.0, cmd)
        cmd[:, :2] *= cmd[:, :2].norm(dim=1, keepdim=True) > 0.1   # tiny commands -> exactly "stand"
        cmd[:, 2] *= cmd[:, 2].abs() > 0.1
        return cmd

    def _random_interval(self, lo_hi):
        lo, hi = lo_hi
        return lo + (hi - lo) * torch.rand(self.num_envs, device=self.device)

    def _push_robots(self):
        """Every few seconds each robot gets a random sideways velocity kick."""
        self.push_timer -= self.dt
        due = self.push_timer <= 0
        kick = self.cfg.push_speed * (2 * torch.rand(self.num_envs, 2, device=self.device) - 1)
        self.jqd[:, self.root_qd:self.root_qd + 2] += kick * due[:, None]
        self.push_timer[:] = torch.where(due, self._random_interval(self.cfg.push_interval_s), self.push_timer)

    def _reset(self, mask):
        """Put the robots in `mask` back in the stand pose (+ a little noise), new command."""
        cfg, m = self.cfg, mask[:, None]
        q = self.init_jq.expand(self.num_envs, -1).clone()
        noise = cfg.reset_joint_noise * (2 * torch.rand(self.num_envs, self.num_actions, device=self.device) - 1)
        q[:, self.q_idx_t] = (q[:, self.q_idx_t] + noise).clamp(self.lower, self.upper)
        self.jq[:] = torch.where(m, q, self.jq)
        self.jqd[:] = torch.where(m, 0.0, self.jqd)
        self.target[:, self.qd_idx_t] = torch.where(m, self.default_q, self.target[:, self.qd_idx_t])
        # body poses / velocities to match the new joint values (only for the reset robots)
        newton.eval_fk(self.model, self.state_0.joint_q, self.state_0.joint_qd, self.state_0, mask=self.reset_mask_wp)

        for buf in (self.actions, self.last_actions, self.last_qd, self.air_time, self.episode_sums):
            buf[:] = torch.where(mask.view(-1, *[1] * (buf.dim() - 1)), 0.0, buf)
        self.episode_step[:] = torch.where(mask, 0, self.episode_step)
        self.steps_alive[:] = torch.where(mask, 0, self.steps_alive)
        self.gait_phase[:] = torch.where(mask, torch.rand_like(self.gait_phase), self.gait_phase)
        if self.training:
            self.commands[:] = torch.where(m, self.sample_commands(), self.commands)
            self.command_timer[:] = torch.where(mask, self._random_interval(cfg.command_change_s), self.command_timer)
            self.push_timer[:] = torch.where(mask, self._random_interval(cfg.push_interval_s), self.push_timer)

    # =============================================================================================
    # state -> handy quantities (all (N, ...) tensors)
    # =============================================================================================
    def _read_state(self):
        N, T = self.num_envs, self.torso
        quat = self.bq[:, T, 3:7]
        self.torso_quat = quat
        self.torso_com = self.bq[:, T, :3] + quat_rotate(quat, self.torso_com_local.expand(N, 3))
        self.lin_vel_w = self.bqd[:, T, :3]                       # torso COM velocity, world frame
        self.ang_vel_w = self.bqd[:, T, 3:6]
        self.lin_vel_b = quat_rotate_inv(quat, self.lin_vel_w)    # ... in the torso's own frame
        self.ang_vel_b = quat_rotate_inv(quat, self.ang_vel_w)
        self.gravity_b = quat_rotate_inv(quat, self.gravity_dir.expand(N, 3))
        fwd = quat_rotate(quat, self.x_axis.expand(N, 3))
        self.heading = torch.atan2(fwd[:, 1], fwd[:, 0])          # which way the robot faces (yaw)
        c, s = torch.cos(self.heading), torch.sin(self.heading)
        vx, vy = self.lin_vel_w[:, 0], self.lin_vel_w[:, 1]
        self.vel_heading = torch.stack([c * vx + s * vy, -s * vx + c * vy], dim=1)  # forward / left speed

        self.q = self.jq[:, self.q_idx_t]
        self.qd = self.jqd[:, self.qd_idx_t]

        # feet: lowest corner height decides "planted"; flat ground keeps this simple and exact enough
        fq = self.bq[:, self.feet]                                           # (N, 2, 7)
        K = self.foot_corners.shape[1]
        corners = fq[:, :, None, :3] + quat_rotate(fq[:, :, None, 3:7].expand(N, 2, K, 4),
                                                    self.foot_corners.expand(N, 2, K, 3))
        self.foot_height, self.foot_lowest = corners[..., 2].min(dim=2)      # (N, 2)
        self.foot_contact = self.foot_height < self.cfg.contact_height
        self.foot_corners_w = corners                                        # (N, 2, K, 3) world frame

    def _measure_slip(self, prev_corners, prev_contact):
        """How fast each planted foot's contact point (its lowest corner) moved during the last
        step [m/s], from the actual change in position. A foot rolling heel-to-toe keeps its contact
        point still, so only real sliding counts. Feet that just landed or lifted off count as 0.
        (Measured by finite difference on purpose: the per-body velocities from Newton's
        forward kinematics did not match the lower legs' actual motion in testing.)"""
        N = self.num_envs
        idx = self.foot_lowest[..., None, None].expand(N, 2, 1, 3)
        moved = (self.foot_corners_w.gather(2, idx) - prev_corners.gather(2, idx)).squeeze(2)[..., :2]
        self.foot_slip = moved.norm(dim=-1) / self.dt * (self.foot_contact & prev_contact)

    # =============================================================================================
    # episode statistics (summed on the GPU, read once per training iteration)
    # =============================================================================================
    def _clear_episode_stats(self):
        z = dict(device=self.device, dtype=torch.float32)
        self.stat_count, self.stat_return = torch.zeros((), **z), torch.zeros((), **z)
        self.stat_length, self.stat_falls = torch.zeros((), **z), torch.zeros((), **z)
        self.stat_terms = torch.zeros(len(self.reward_names), **z)

    def _record_episode_stats(self, done, fell):
        d = done.float()
        length = self.steps_alive * self.dt
        self.stat_count += d.sum()
        self.stat_return += (self.episode_sums.sum(1) * d).sum()
        self.stat_length += (length * d).sum()
        self.stat_falls += fell.float().sum()
        self.stat_terms += (self.episode_sums / length.clamp(min=self.dt)[:, None] * d[:, None]).sum(0)

    def pop_episode_stats(self):
        """Averages over the episodes that ended since the last call (None if none did)."""
        n = float(self.stat_count)
        out = None
        if n > 0:
            out = {"episodes": int(n), "return": float(self.stat_return) / n, "length_s": float(self.stat_length) / n,
                   "fall_fraction": float(self.stat_falls) / n,
                   "terms": dict(zip(self.reward_names, (self.stat_terms / n).tolist()))}   # per second
        self._clear_episode_stats()
        return out

    # =============================================================================================
    # viewer
    # =============================================================================================
    def _setup_viewer(self, view_count, spacing=2.0):
        self.view_count = min(view_count, self.num_envs)
        self.show_arrows = True
        self.viewer.set_model(self.model, max_worlds=self.view_count)
        self.viewer.set_world_offsets((spacing, spacing, 0.0) if self.view_count > 1 else (0.0, 0.0, 0.0))
        self.view_offsets = wp.to_torch(self.viewer.world_offsets)   # (view_count, 3), display only

    def render(self, sim_time):
        v = self.viewer
        v.begin_frame(sim_time)
        v.log_state(self.state_0)
        self._log_arrows()
        v.end_frame()

    def _log_arrows(self):
        """Above each drawn robot: green = commanded velocity, blue = actual velocity,
        orange = commanded turn (points to the side it should turn toward)."""
        k = self.view_count
        names = ("cmd_arrows", "vel_arrows", "turn_arrows")
        if not self.show_arrows:
            for n in names:
                self.viewer.log_lines(n, None, None, None)
            return
        base = self.torso_com[:k] + self.view_offsets + torch.tensor([0.0, 0.0, 0.12], device=self.device)
        c, s = torch.cos(self.heading[:k]), torch.sin(self.heading[:k])
        z = torch.zeros_like(c)
        cx, cy, wz = self.commands[:k, 0], self.commands[:k, 1], self.commands[:k, 2]
        cmd = torch.stack([c * cx - s * cy, s * cx + c * cy, z], dim=1)
        vel = torch.stack([self.lin_vel_w[:k, 0], self.lin_vel_w[:k, 1], z], dim=1)
        fwd, left = torch.stack([c, s, z], dim=1), torch.stack([-s, c, z], dim=1)
        turn_base = base + 0.15 * fwd
        for name, a, b, color in ((names[0], base, base + cmd, (0.1, 0.9, 0.2)),
                                  (names[1], base, base + vel, (0.2, 0.5, 1.0)),
                                  (names[2], turn_base, turn_base + 0.3 * wz[:, None] * left, (1.0, 0.55, 0.0))):
            self.viewer.log_lines(name, wp.from_torch(a.contiguous(), dtype=wp.vec3),
                                  wp.from_torch(b.contiguous(), dtype=wp.vec3), color, width=0.015)
