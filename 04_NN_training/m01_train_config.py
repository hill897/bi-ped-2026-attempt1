"""
Every knob of the walking-policy experiment, in one place.

    f01_train.py  --Config()-->  m02_biped_env (robot, motors, commands, rewards)
                                 m03_ppo       (network, PPO)
    checkpoint.pt <-- asdict(cfg) is saved with the weights, so f02_play.py rebuilds the exact same
                      robot / motors / observation layout the policy was trained with.

The robot's shape, mass, joint limits and stand pose still come from its YAML. What lives here is
what belongs to THIS experiment: the motor strength (PD gains + max torque, overriding the YAML's
defaults.joint values), the control rate, the command ranges, the reward recipe and the learner.

Units: SI (m, s, rad, N*m) unless a name says otherwise.
"""
from dataclasses import dataclass, field
from pathlib import Path

PROJECT_DIR = Path(__file__).resolve().parent.parent   # 23_biped_sim_only_stab1/
RUNS_DIR = Path(__file__).resolve().parent / "runs"     # one sub-folder per training run


@dataclass
class Config:
    # --- robot -------------------------------------------------------------------------------
    robot_yaml: str = "03_biped_Alex_Simulation/f00_biped_Alex.yaml"   # relative to PROJECT_DIR

    # "Magic motor" per joint, matched by joint-name prefix (J01 covers J01_..._copy too).
    # Each is a PD controller running inside the physics at every substep:
    #     torque = clip(kp * (q_target - q) - kd * qd,  -max_torque, +max_torque)
    # Sizing (robot: 6.1 kg, leg 0.47 m, so m*g*L = 28 N*m): a 12 N*m knee is ~0.43 m*g*L, about
    # what a person has. Enough to walk and jog, not enough to brute-force hop around.
    # The feet are 15 cm x 5 cm, so the ankles can't usefully push harder than ~6 N*m (pitch) /
    # ~1.5 N*m (roll) before the foot tips onto an edge. See d02_control_system.md.
    #            prefix: (name,          kp [N*m/rad], kd [N*m*s/rad], max torque [N*m])
    motors: dict = field(default_factory=lambda: {
        "J01": ("hip yaw",      20.0, 0.5,  5.0),
        "J02": ("hip pitch",    50.0, 1.5, 12.0),
        "J03": ("knee",         50.0, 1.5, 12.0),
        "J04": ("ankle pitch",  25.0, 0.6,  6.0),
        "J05": ("ankle roll",   15.0, 0.4,  4.0),
    })
    spawn_clearance: float = 0.015    # m, lowest point above the ground at every reset

    # --- timing ------------------------------------------------------------------------------
    control_dt: float = 0.02          # s, one policy decision every 20 ms (50 Hz)
    substeps: int = 4                 # physics steps per decision -> 5 ms physics step (must be even)
    solver_iterations: int = 10       # MuJoCo constraint solver iterations (speed vs. accuracy)
    contact_time_constant: float = 0.01   # s, how fast MuJoCo's soft contacts push back (its default 0.02
                                          # let landing feet sink ~1.5 cm and creep); >= 2 x physics dt
    nconmax: int = 24                 # max contacts per robot (two flat feet use 8)
    njmax: int = 96                   # max constraint rows per robot

    # --- episodes ----------------------------------------------------------------------------
    episode_length_s: float = 20.0    # time-out (not a failure) after this long
    fall_height: float = 0.65         # fallen if torso COM drops below this fraction of its stand height
    fall_tilt_deg: float = 50.0       # ... or the torso tilts further than this from upright
    reset_joint_noise: float = 0.05   # rad, random offset on every joint at reset

    # --- commands (body-frame velocity the robot is asked to follow) -------------------------
    walk_speed: float = 0.5           # m/s forward   (W)
    run_speed: float = 1.0            # m/s forward   (Shift + W)
    back_speed: float = 0.3           # m/s backward  (S)
    strafe_speed: float = 0.25        # m/s sideways  (Q / E)
    turn_rate: float = 1.0            # rad/s yaw     (A / D)
    command_change_s: tuple = (4.0, 8.0)   # each robot gets a new random command this often
    stand_fraction: float = 0.10      # share of commands that are "stand still"
    keyboard_fraction: float = 0.50   # share that are exact keyboard combos (see m02 sample_commands)

    # --- gait clock: a metronome the policy sees (as sin / cos) and is rewarded for stepping to.
    #     Left foot is "due down" for the first stance_fraction of each stride, the right foot the
    #     same half a stride later. Values blend from walk speed to run speed: overlap at a walk =
    #     both feet down briefly, gap at a run = both feet up briefly (a flight phase). ---------
    gait_period: tuple = (0.5, 0.4)        # s per stride (left step + right step): walking, running
    stance_fraction: tuple = (0.6, 0.4)    # share of the stride each foot is down: walking, running
    swing_height: float = 0.05             # m, how high a swinging foot should lift

    # --- actions -----------------------------------------------------------------------------
    action_scale: float = 0.25        # rad: joint target = stand pose + action_scale * action
    action_clip: float = 5.0          # actions clipped to +-this before scaling (+-72 deg)

    # --- observation noise (uniform +-, in raw units; makes the policy robust, not reliant on
    #     perfect numbers) ---------------------------------------------------------------------
    noise_lin_vel: float = 0.05       # m/s
    noise_ang_vel: float = 0.10       # rad/s
    noise_gravity: float = 0.03       # unit vector components
    noise_joint_pos: float = 0.01     # rad
    noise_joint_vel: float = 0.50     # rad/s

    # --- disturbances: random shoves so the policy learns to recover ------------------------
    push_interval_s: tuple = (5.0, 10.0)
    push_speed: float = 0.3           # m/s, max sideways velocity kick

    # --- rewards -----------------------------------------------------------------------------
    # Each term is computed every step, multiplied by its weight AND by control_dt, so a weight
    # reads as "reward per second". Positive = encourage, negative = discourage.
    # The terms are defined (with formulas) in m02_biped_env.BipedEnv.reward_terms().
    rewards: dict = field(default_factory=lambda: {
        "track_lin_vel":     1.0,     # follow the commanded forward / sideways speed
        "track_yaw_rate":    0.5,     # follow the commanded turn rate
        "gait_contact":      1.0,     # each foot down / up when the gait clock says so
        "swing_height":    -20.0,     # swinging feet lift to swing_height (error in m, squared)
        "vertical_vel":     -1.0,     # don't bounce
        "roll_pitch_rate":  -0.05,    # don't wobble
        "tilt":             -1.0,     # keep the torso level
        "torques":          -5e-4,    # don't waste effort
        "joint_acc":        -2.5e-7,  # smooth joints
        "action_rate":      -0.01,    # smooth decisions
        "feet_slip":        -1.0,     # planted feet don't skate (speed of the contact point, m/s)
        "joint_limits":     -1.0,     # stay off the joint stops
        "hip_yaw_pose":     -0.1,     # don't splay the legs without reason
        "stand_still":      -0.5,     # when told to stand, hold the stand pose
        "fall":           -200.0,     # one-time penalty (x dt = -4) when the robot falls
    })
    tracking_sigma_lin: float = 0.25  # m/s,   speed error that drops track_lin_vel to exp(-1) = 0.37
    tracking_sigma_yaw: float = 0.5   # rad/s, same for track_yaw_rate
    contact_height: float = 0.01      # m, a foot whose lowest corner is below this counts as planted

    # --- network -----------------------------------------------------------------------------
    actor_hidden: tuple = (256, 128, 128)
    critic_hidden: tuple = (256, 128, 128)
    init_noise_std: float = 1.0       # starting exploration noise (in action units)

    # --- PPO ---------------------------------------------------------------------------------
    num_envs: int = 4096              # robots training in parallel
    steps_per_env: int = 24           # rollout length per iteration -> 4096 x 24 = 98k samples
    learning_epochs: int = 5          # passes over each rollout
    mini_batches: int = 4             # per pass
    learning_rate: float = 1e-3       # starting value, then adapted to hit desired_kl
    desired_kl: float = 0.01          # target policy change per update
    gamma: float = 0.99               # discount: rewards ~1/(1-gamma) = 100 steps (2 s) ahead matter
    lam: float = 0.95                 # GAE smoothing
    clip_param: float = 0.2           # PPO trust-region clip
    value_loss_coef: float = 1.0
    entropy_coef: float = 0.01
    max_grad_norm: float = 1.0
    max_iterations: int = 3000
    save_every: int = 100             # iterations between checkpoints
