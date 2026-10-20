# Control system: how a key press becomes a step

This explains the control flow of the walking controller in `04_NN_training`, from the
command at the top down to the torque in each joint, and how the same loop runs both for
4096 robots in training and for the single robot you drive with the keyboard.

Files:

| file | role |
|---|---|
| `m01_train_config.py` | every knob: motors, timing, commands, rewards, learner |
| `m02_biped_env.py` | the robot(s): builds the Newton model, runs physics, computes observations / rewards / resets |
| `m03_ppo.py` | the neural network and the PPO learning algorithm |
| `f01_train.py` | training loop + live viewer |
| `f02_play.py` | keyboard driving of one robot |
| `f03_plot_training.py` | plots a run's `log.csv` |
| `f04_evaluate.py` | report card: every keyboard command on 64 robots, headless |
| `f05_launch_commands.txt` | copy-paste commands for all of the above |
| `runs/<date_time>/` | one folder per training run: `config.json`, `log.csv`, `model_XXXXX.pt`, `latest.pt` |

---

## 1. The layers

```
 LAYER                 RATE      WHAT IT DOES                                   WHERE
 ---------------------------------------------------------------------------------------------------
 command               ~1 Hz     "go forward 0.5 m/s, sideways 0, turn 0"       keys (f02_play) or
                                 (vx, vy, yaw rate) in the robot's own frame    random (m02 sample_commands)
        |
        v
 gait clock            50 Hz     metronome: which foot SHOULD be down now       m02 _advance_gait_clock
        |
        v
 policy (neural net)   50 Hz     44 observations -> 10 joint TARGET angles      m03 ActorCritic.actor
        |
        v
 PD "magic motors"     200 Hz    torque = kp*(target - angle) - kd*speed,       inside MuJoCo (actuators
                                 clipped to the motor's max torque              Newton creates per joint)
        |
        v
 physics               200 Hz    contacts, gravity, joint limits -> motion      Newton + MuJoCo-Warp
        |
        v
 state -> observations 50 Hz     torso velocity / tilt, joint angles, ...       m02 _read_state / observe
        '-------------------------> back to the policy
```

Three nested loops, each faster and dumber than the one above:

1. **Command** (whenever the key changes, or every 4–8 s in training): *what* to do.
2. **Policy** (every 20 ms): *how* to do it. Decides where each joint should be heading next.
3. **PD motor** (every 5 ms, inside the physics): *makes the joint get there*, within the torque it has.

The policy never outputs torques. It outputs joint **targets**; the PD controller turns the
difference between target and actual angle into torque. That split is the most important design
decision in the whole controller (reasoning in `d01_neural_network_design.md`, section 3).

---

## 2. Timing of one control step

```
 t = 0 ms                                                                    t = 20 ms
   |                                                                            |
   | policy reads the state, outputs targets                                    | policy again ...
   v                                                                            v
   [ physics 5 ms ][ physics 5 ms ][ physics 5 ms ][ physics 5 ms ]
     PD torque       PD torque       PD torque       PD torque     <- recomputed every substep from
     contacts        contacts        contacts        contacts         the latest angle / speed
```

- `control_dt = 0.02` (50 Hz): one policy decision.
- `substeps = 4` -> physics `dt = 5 ms` (200 Hz).
- The four substeps are recorded once as a **CUDA graph** and replayed every control step: one
  GPU launch instead of hundreds of small ones. For 4096 robots a whole control step of physics
  takes about 2.5 ms on the RTX 5090.

Where a training iteration's ~0.4 s actually goes (measured, 4096 robots × 24 steps):

| part | time |
|---|---:|
| physics (24 CUDA-graph launches) | ~70 ms |
| PyTorch math in the env: observations, rewards, resets | ~200 ms |
| policy forward passes during the rollout | ~45 ms |
| PPO update | ~110 ms |

The physics is the *cheap* part. The env's math is hundreds of tiny GPU operations per step, and
each costs a few microseconds of Python/launch overhead no matter how small. Writing it as
readable PyTorch was chosen over speed; fusing it into Warp kernels would roughly double the
training rate.

Why 50 Hz / 5 ms: 50 Hz is the usual legged-robot policy rate (fast enough to react within a
step, slow enough that each decision matters). 5 ms physics was the largest step that stayed
stable with these light legs (tested with random flailing on 4096 robots); a smaller step
costs proportionally more GPU time for no gain.

---

## 3. The motors

Every actuated joint is a "magic motor": a PD controller with no mass and no delay, simulated by
MuJoCo as a position actuator.

```
torque = clip( kp * (q_target - q)  -  kd * q_dot ,   -max_torque, +max_torque )
               \_ spring toward      \_ damper
                  the target
```

`kp` is how stiffly the joint is pulled toward its target, `kd` damps the motion, and
`max_torque` is the motor's strength. The clip is MuJoCo's `actfrcrange` on the joint (Newton
sets it from `joint_effort_limit`), so it limits the **total** motor torque, spring + damper.

### Values (`Config.motors`), per leg

| joint | kp [N·m/rad] | kd [N·m·s/rad] | max torque [N·m] |
|---|---:|---:|---:|
| J01 hip yaw | 20 | 0.5 | 5 |
| J02 hip pitch | 50 | 1.5 | 12 |
| J03 knee | 50 | 1.5 | 12 |
| J04 ankle pitch | 25 | 0.6 | 6 |
| J05 ankle roll | 15 | 0.4 | 4 |

These **replace** the YAML's `defaults.joint` values (kp 150, kd 3, 20 N·m everywhere) for this
experiment only. The YAML still provides the shapes, masses, joint limits, the stand pose and the
passive joint springs.

### Why these torque limits ("not too easy")

The robot is 6.1 kg: a 5.5 kg torso board on two 0.3 kg legs, legs 0.47 m long.

- **Knee / hip pitch, 12 N·m.** Standing on two legs takes about 1 N·m per joint. Standing on one
  leg with the knee bent 30–40° takes about 60 N × 0.2 m × sin(17°) ≈ 4 N·m. Walking and jogging
  peak at 2–3× the static load, so 8–12 N·m. A useful yardstick is torque ÷ (weight × leg
  length): a person's knee is about 0.3–0.4; 12 N·m here is 12 / (6.1 × 9.81 × 0.47) = **0.43**.
  Strong enough to walk and run, too weak to brute-force hops or jerk itself upright from a bad
  stumble -- it has to balance properly.
- **Ankle pitch, 6 N·m.** The foot reaches 9.8 cm ahead of the ankle and 5.4 cm behind it. Standing
  on one foot, more than 60 N × 0.098 m ≈ 6 N·m of push just tips the robot onto its toe, so a
  stronger ankle would be wasted.
- **Ankle roll, 4 N·m.** The foot is only 5 cm wide: beyond ~1.5 N·m the foot rolls onto its edge.
  The extra headroom is for positioning the swinging foot.
- **Hip yaw, 5 N·m.** Turning the torso (0.14 kg·m² around the vertical) at the commanded
  1 rad/s needs well under 1 N·m; the rest is for twisting against foot friction.

`f04_evaluate.py` prints how hard the motors work per command (average |torque| / max, and the
share of time a motor is pinned at its limit) -- the place to check whether the limits are biting.

### Why the gains are much lower than the YAML's

With kp = 150 the motor saturates at 20 / 150 = 7.6° of error: the joint is basically a
position servo and the policy's targets are followed almost exactly. Lower gains (kp × 0.25 rad ≈
max torque) make the joints compliant: a foot landing a bit early gives way instead of
bouncing, and the policy controls *effort* as much as position. The damping is set for roughly
critical damping of a swinging leg (`kd ≈ 1.4 √(kp · I)`, I = the leg's inertia about the joint).

### What the policy's action means

```
q_target = stand_pose + 0.25 rad × action          (action clipped to ±5 -> ±72°)
q_target = clip(q_target, joint lower limit, joint upper limit)
```

`action = 0` means "go to the stand pose". The 0.25 scale makes the network's natural output range
(roughly ±1) cover ±14°, and its starting exploration noise (std 1.0) a ±14° wiggle: big enough to
discover stepping, small enough not to throw itself over on every try.

---

## 4. One `env.step()` in detail

`m02_biped_env.BipedEnv.step(actions)` -- the same code for 4096 robots or for 1:

```
 1. actions -> clip -> q_target = stand + 0.25*action -> clip to joint limits
 2. write q_target into Newton's control.joint_target_pos   (GPU memory, read by the motors)
 3. training only: random shove (velocity kick) for robots whose push timer ran out
 4. wp.capture_launch(graph)   -> 4 physics substeps, PD motors inside
 5. _read_state():  torso pose / velocities (world, torso frame, heading frame), joint angles /
                    speeds, foot heights from the corners of the foot boxes -> "foot planted?",
                    how far each planted foot slid
 6. tick the gait clock -> which feet should be down
 7. fallen?  (torso COM below 65 % of its stand height, or tilted more than 50°)
    timed out? (20 s, training only)
 8. reward terms -> weighted sum (see d01, section 6)
 9. training only: new random command for robots whose command timer ran out
10. reset robots that fell or timed out: stand pose + small joint noise, new command,
    new random clock phase; forward kinematics so their body poses match
11. observe(): build the 44-number observation for every robot
```

Everything here is batched PyTorch on the GPU; there is no per-robot Python loop anywhere.

### Zero-copy GPU data flow

Newton keeps the simulation state in Warp arrays on the GPU. `wp.to_torch()` wraps those arrays
as PyTorch tensors **without copying**:

```python
self.jq     = wp.to_torch(state.joint_q).view(N, -1)          # every robot's joint coordinates
self.target = wp.to_torch(control.joint_target_pos).view(N, -1)
```

Reading `self.jq` reads the simulator; writing `self.target[...] = q_target` sets the motor
targets. To keep the order of operations right, PyTorch is switched onto Warp's CUDA stream
(`torch.cuda.set_stream(...)`), so a torch write always lands before the physics launch that
reads it, without explicit synchronization. Data only comes back to the CPU once per training
iteration (episode statistics) or per frame (the viewer).

### Frames of reference

- **World**: z up, the robot spawns facing +x. Each robot lives in its own Newton *world*
  (same model, no interaction); all of them stand at the same origin. The viewer only draws them
  spread out on a 2 m grid.
- **Torso frame**: attached to the torso. Observations use it ("I am tilting forward",
  "I am moving to my left") so the policy doesn't care where it is or which way it faces.
- **Heading frame**: the world frame turned to the robot's yaw, but kept level. Commands are in
  this frame (forward = where the robot faces, ignoring tilt), so the speed being tracked is
  `vel_heading`.

### Foot contact

The ground is flat, so a foot is "planted" when the lowest of its eight box corners is below 1 cm.
That feeds the gait reward and the slip penalty. (On rough ground you would read contact forces
from the solver instead.)

Foot slip is measured as how far that lowest corner moved during the step, for feet planted at
both the start and end of it. It is deliberately a finite difference of positions: in testing,
the per-body velocities Newton reports (`state.body_qd`) matched the actual motion for the torso
but not for the lower-leg bodies, so the code only uses `body_qd` for the torso.

---

## 5. Training vs. play: same loop, different driver

```
                 f01_train.py                                f02_play.py
 robots          4096 (100 drawn)                            1
 command         random, changes every 4-8 s per robot       WASD / QE / Shift, every frame
 action          sampled: mean + noise (exploration)         mean only (deterministic)
 shoves          every 5-10 s, up to 0.3 m/s                 none (right-drag to shove by hand)
 obs noise       yes                                         no
 time-out        20 s                                        never
 after a fall    instant reset                               lies there 1.5 s, then reset
 network         learns after every 24 steps                 frozen
 pace            as fast as the GPU goes (or real time)      real time, 50 Hz
```

Because the play script builds the very same `BipedEnv` (with `training=False`), the observations
it feeds the network are computed by exactly the code the network was trained on. The
checkpoint carries the full `Config`, so even if you change `m01_train_config.py` later, an old
checkpoint still plays with the motors, gait clock and observation layout it learned with.

### The training loop (`f01_train.py`)

```
obs = env.reset_all()
repeat for each iteration:
    repeat 24 times:                                  # rollout
        action, log_prob, value = policy.act(obs)    #   sample from the network
        obs, reward, done, time_out = env.step(action)
        reward += 0.99 * value * time_out            #   a time-out isn't a failure
        buffer.add(...)
        draw the viewer (every step, or once per iteration)
    advantages = GAE(buffer, value of the final obs)
    PPO update (5 epochs x 4 mini-batches)            # learn
    log.csv / console / viewer panel
    every 100 iterations: model_XXXXX.pt + latest.pt
```

### The play loop (`f02_play.py`)

```
every 20 ms:
    keys -> command (W/S forward/back, Q/E strafe, A/D turn, Shift = run speed)
    env.commands[0] = command
    obs = env.observe()                  # includes the command just typed
    action = policy.act_inference(obs)   # network mean, no noise
    env.step(action)
    camera follows the torso (chase mode: swings behind the robot as it turns)
```

The keys send exactly the values the robots practiced in training: half of all training
commands are drawn from the keyboard's combinations (`sample_commands`), the rest are anywhere in
between.

| key | command |
|---|---|
| W | forward `walk_speed` (0.5 m/s) |
| Shift + W | forward `run_speed` (1.0 m/s) |
| S | backward `back_speed` (0.3 m/s) |
| Q / E | strafe left / right `strafe_speed` (0.25 m/s) |
| A / D | turn left / right `turn_rate` (1.0 rad/s) |
| none | stand still |

Keys combine: W + A walks a curve.

---

## 6. The gait clock

A metronome running at one stride per 0.5 s (walking) down to 0.4 s (running). The policy sees it
as `sin` / `cos` of the phase, and is rewarded when each foot's contact matches the schedule:

```
                  # = foot due down     . = foot due up      (one character = 5 % of a stride)

phase             0         0.5        1.0
                  |         |          |
walking           ############........         left:  down for the first 60 % of the stride
(60 % stance)     ##........##########         right: the same pattern, half a stride later
                  ^^        ^^                 both down: 0-0.1 and 0.5-0.6 (double support)

running           ########............         left:  down for 40 %
(40 % stance)     ..........########..         right: half a stride later
                          ^^        ^^         both up: 0.4-0.5 and 0.9-1.0 (flight phase)
```

In between walking and running speed the stride time and stance share blend linearly.

When the command is "stand still" the clock input is zeroed and both feet are scheduled down.

Without the clock the policy found cheaper ways to score: shuffling and pivoting with both feet
down and, for strafing, standing on one leg and sliding sideways on it. See `d01` section 6.

---

## 7. Robot-specific notes

- **No hip roll joint.** Each leg has hip yaw, hip pitch, knee, ankle pitch, ankle roll. Without
  hip roll the robot can't swing a leg out to the side, so sideways balance and strafing rely
  on ankle roll (tilting the whole robot over the standing foot) and on hip yaw with a bent knee.
  Strafing is the hardest command for this body; if it stays weak, a hip-roll joint in the
  next robot iteration would help more than any reward tuning.
- **Heavy torso, light legs.** 90 % of the mass is the torso, 0.6 m above the ground. Good for
  balance in the "inverted pendulum" sense (slow to fall), but the legs are so light that the
  motors can whip them around almost for free -- which is why the joint-acceleration and
  action-rate penalties matter.
- **Spawn height.** The robot resets 1.5 cm above the ground (`spawn_clearance`) so random joint
  noise never starts a foot inside the floor.
