# Neural network design: what it sees, what it decides, how it learns

The walking controller for the Alex biped is one small neural network (the **actor**), trained
with reinforcement learning (PPO) alongside a second network (the **critic**) that is only needed
during training. This document explains the structure and the reasoning behind every choice.
For the control flow around it (motors, timing, the training and play loops) see
`d02_control_system.md`.

---

## 1. In one picture

```
                    every 20 ms, for every robot
  observations (44)                                                        actions (10)
  ---------------------                                                    ---------------
  torso velocity    3 \                                                  / hip yaw    L R
  torso spin        3  |                                                |  hip pitch  L R
  gravity direction 3  |    +-----------+   +-----+   +-----+   +-----+  |  knee       L R
  command           3  |--> | normalize |-->| 256 |-->| 128 |-->| 128 |--> ankle pitch L R
  gait clock        2  |    +-----------+   +-----+   +-----+   +-----+  |  ankle roll  L R
  joint angles     10  |      (running        ELU       ELU       ELU     \
  joint speeds     10  |       mean/std)                                   joint target =
  previous action  10 /                                                    stand pose + 0.25 rad x action

  critic (training only): same inputs -> 256 -> 128 -> 128 -> 1 number: "expected future reward"
```

About 62 000 weights in the actor, 61 000 in the critic. One forward pass for all 4096 robots
takes well under a millisecond on the GPU.

---

## 2. What goes in: 44 observations

| # | input | units | why |
|---:|---|---|---|
| 3 | torso linear velocity, torso frame | m/s | the thing being controlled: compare with the command |
| 3 | torso angular velocity, torso frame | rad/s | spinning / falling over shows up here first |
| 3 | gravity direction, torso frame | unit vector | tilt (pitch and roll) without angle wrap-around problems |
| 3 | command: forward, left, turn | m/s, m/s, rad/s | what is being asked |
| 2 | gait clock: sin, cos of the stride phase | – | when each foot should be down (zeros when told to stand) |
| 10 | joint angles minus stand pose | rad | where the legs are |
| 10 | joint speeds | rad/s | where the legs are going |
| 10 | previous action | – | what it just asked for: the motors are still catching up with it |

**Everything is relative to the robot.** Velocities and gravity are expressed in the torso's
own frame, joint angles relative to the stand pose. The same situation therefore looks the same
to the network wherever the robot is and whichever way it faces, so it learns walking once instead
of once per heading.

**Deliberately left out**, although the simulator knows it (this project allows full state):

- *Position and heading in the world.* Irrelevant for following a velocity command on flat ground,
  and including them would make the network memorize places.
- *Foot contacts and contact forces.* The network infers them from joint angles and speeds. Leaving
  them out keeps the input to things a real robot measures easily (joint encoders + an IMU),
  should the project ever leave simulation. The exception is torso velocity, which a real robot
  has to estimate -- it is in because it makes learning much easier, and the project is sim only.
- *The pose of every link.* Fully determined by the joint angles plus the torso orientation, so it
  would add 70+ redundant numbers.

**Why the previous action.** The PD motors take time to reach a target, so the state alone doesn't
say what the legs are currently being pulled toward. With the last action included, the inputs
contain everything needed to predict the next 20 ms: the problem is *Markov*, and a plain
feed-forward network (no memory) is enough.

**Why a clock.** See section 6 -- without it the robot found ways to move without real steps.

**Normalization.** Inputs differ wildly in scale (gravity components are within ±1, joint speeds
reach ±20 rad/s). A running mean and standard deviation of every input, updated from all the
robots during training, rescales each one to roughly mean 0 / std 1 (clipped at ±5). The
statistics are saved in the checkpoint and frozen at play time.

**Noise.** During training each input gets a little uniform noise (±0.05 m/s on velocities,
±0.01 rad on angles, ±0.5 rad/s on joint speeds, ...). It stops the policy from relying on
unrealistically precise numbers and makes it smoother and more robust.

---

## 3. What comes out: 10 joint targets

```
joint target = stand pose + 0.25 rad × action          (action clipped to ±5)
```

The network outputs one number per joint. That number does **not** become a torque. It becomes
the *target angle* of the joint's PD motor, which then produces the torque inside the physics,
every 5 ms, limited to the motor's maximum (see `d02` section 3).

This answers the question from the project readme -- what should the network output?

| option | verdict |
|---|---|
| **per-step torques** | Works, but the network would have to do the PD controller's job too: hold every joint against gravity and damp every wobble, 50 times a second. Torque policies need higher control rates (200 Hz+), learn slower, and tend to vibrate. |
| **time sequences** ("knee 5 N·m for 3 s") | Open loop: once a sequence is launched the robot can't react to a stumble or a shove until it ends. Walking is a balance problem; it needs feedback every few milliseconds, not every few seconds. |
| **per-step joint targets** (chosen) | The PD motor gives fast, stable, local feedback for free (a joint pushed off target pushes back immediately), and the network only decides *where the legs should be heading*, 50 times a second. This is what most legged-robot RL policies use (ANYmal, Cassie, Unitree's robots, Isaac Lab's examples). Every step is still a fresh decision from fresh measurements, so it is fully closed-loop. |

If you want to dig into this question, the classic comparison is Peng & van de Panne, *"Learning
Locomotion Skills Using DeepRL: Does the Choice of Action Space Matter?"* (2017): PD targets
learned faster and more robustly than torques.

The output is a *Gaussian* during training: the network gives the mean, and a separately learned
standard deviation per joint adds exploration noise. The robot tries slightly different movements
every step; better-than-expected ones become more likely. That std starts at 1.0 (±14° of
wiggle on every joint) and shrinks as the policy gets confident -- it is the "exploration noise
std" in the training panel. At play time the noise is switched off and the mean is used.

**Why 0.25 rad per unit.** A network's outputs are naturally around ±1. Scaled by 0.25 rad that is
±14°, about the range a joint moves in a walking step. Larger scales make initial exploration so
violent the robots fall immediately; smaller ones make big motions (a knee folding up for a fast
swing) need large, rarely-explored outputs. 0.25 is the common legged-robot default and worked
here without tuning.

---

## 4. Architecture

**A multilayer perceptron: 44 → 256 → 128 → 128 → 10, ELU activations.**

- **Why an MLP.** The inputs are a short, fixed-length vector with no spatial or sequence structure
  (no camera image, no height map), and thanks to the previous action and the clock the problem is
  Markov. Convolutional or recurrent layers would add complexity with nothing to exploit.
- **Why this size.** Walking a 10-joint robot on flat ground is a smooth, low-dimensional control
  problem. Published flat-ground policies for full-size humanoids use 128–512 units per layer;
  256-128-128 sits comfortably in that range, and it was never the bottleneck here (all the
  problems along the way were rewards and measurements, section 6). Network size is a cheap
  experiment if you want one: change `actor_hidden` / `critic_hidden` in the config.
- **Why ELU.** Smooth (unlike ReLU's kink at 0), so the joint targets change smoothly as the
  inputs change, and it doesn't "die" like ReLU units can. The standard choice for locomotion
  policies.
- **Why a separate critic.** The critic estimates "how much reward will I collect from here?" It
  only exists to judge the actor's actions during training, and its job is different enough
  (predicting a number vs. choosing movements) that sharing layers tends to make both worse.
  Same inputs, same shape, its own weights. It is saved in the checkpoint but not used in play.
- **No output squashing (tanh).** A tanh would cap actions at ±1 (±14° from the stand pose, too
  little for a stride) and flatten gradients near that cap. Instead the action is simply clipped
  to ±5 and the resulting target to the joint limits.

---

## 5. How it learns: PPO

**Proximal Policy Optimization** -- the standard algorithm for learning locomotion in massively
parallel simulation. One iteration:

```
1. ROLLOUT    all 4096 robots act for 24 steps (0.48 s)          -> 98 304 samples
2. JUDGE      critic predicts the value of every state; GAE turns rewards + predictions into an
              "advantage" per action: how much better it went than expected
3. LEARN      5 passes over the samples, in 4 shuffled mini-batches of 24 576:
                 actor:  make positive-advantage actions more likely, negative ones less --
                         but ignore any change that moves an action's probability more than
                         ±20 % from the policy that collected the data (the "clip")
                 critic: regress toward the observed returns
4. repeat
```

The clip is the "proximal" part: each update can only move the policy a little, so one unlucky
batch can't wreck what was learned. On top of that the learning rate adapts itself: it shrinks
when an update changed the policy too much (KL divergence > 0.02) and grows when it changed too
little (< 0.005).

| setting | value | reasoning |
|---|---|---|
| robots | 4096 | plenty of different situations per update; the 5090 steps them in 2.5 ms |
| steps per robot per iteration | 24 | short rollouts = frequent updates; the critic bridges the rest |
| discount γ | 0.99 | rewards matter ~100 steps (2 s) ahead: a few strides |
| GAE λ | 0.95 | standard bias / variance balance for the advantage |
| clip | 0.2 | standard |
| epochs × mini-batches | 5 × 4 | reuses each sample 5 times without overfitting it |
| learning rate | 1e-3, adaptive to KL 0.01 | fast at first, self-calibrating |
| entropy bonus | 0.01 | gentle push to keep exploring |
| grad-norm clip | 1.0 | protects against rare huge gradients |

**Time-outs aren't failures.** Episodes end after 20 s even if the robot is walking fine. If the
learner treated that as "no more reward from here", it would learn that the last seconds of an
episode don't matter. So at a time-out the reward gets `γ × (critic's value)` added: the future
the robot would have had.

**Random starts.** At launch every robot's episode clock starts at a random point, so they don't
all reset at the same moment (which would make every batch look alike).

---

## 6. Rewards: what "good walking" means, in numbers

Every 20 ms each robot gets a reward: a weighted sum of the terms below, each multiplied by
`control_dt`, so a weight reads as *reward per second*. Perfect behaviour earns about +2.5 per
second; the training panel and `log.csv` show each term's running average.

| term | weight / s | formula (per step) | purpose |
|---|---:|---|---|
| track_lin_vel | +1.0 | exp(−‖v_cmd − v‖² / 0.25²) | follow forward / sideways speed (1.0 = exact, 0.37 at 0.25 m/s off) |
| track_yaw_rate | +0.5 | exp(−(ω_cmd − ω)² / 0.5²) | follow turn rate |
| gait_contact | +1.0 | share of feet whose contact matches the clock | step in rhythm; both feet down when told to stand |
| swing_height | −20 | Σ over swinging feet (height − 5 cm)² | lift the feet |
| vertical_vel | −1.0 | v_z² | no bouncing |
| roll_pitch_rate | −0.05 | ω_x² + ω_y² | no wobbling |
| tilt | −1.0 | gravity_x² + gravity_y² (torso frame) | keep the torso level |
| torques | −5e-4 | Σ τ² | don't waste effort |
| joint_acc | −2.5e-7 | Σ q̈² | smooth joints |
| action_rate | −0.01 | Σ (a − a_prev)² | smooth decisions, no jitter |
| feet_slip | −1.0 | Σ planted feet: distance the contact point moved this step ÷ dt | no skating |
| joint_limits | −1.0 | Σ distance past 90 % of the joint range | stay off the stops |
| hip_yaw_pose | −0.1 | Σ \|hip yaw\| | no splayed legs without reason |
| stand_still | −0.5 | Σ \|q − stand pose\| when told to stand | stand in the stand pose |
| fall | −200 | 1 on the step the robot falls | (× 0.02 = −4) falling is bad -- and ends all future reward |

Tracking terms use `exp(−error²)` rather than `−error²`: always positive, saturating at "perfect",
and with useful slope for small errors. Penalties are deliberately small next to the tracking
reward; they shape *how* it walks, not *whether* it walks.

### What went wrong first -- and why the clock exists

The reward design went through three versions. The first used the standard "feet air time"
reward from Isaac Lab's humanoid tasks instead of a clock (+ while exactly one foot is on the
ground, growing with how long the current step has lasted, capped at 0.3 s). After 500
iterations the episode return looked healthy, but the report card (`f04_evaluate.py`) showed:

| command | what the robots did |
|---|---|
| walk / run | real alternating steps |
| strafe | **standing on one leg for the whole episode and sliding sideways on it** (0 steps/s, the raised foot up for 5.6 s at a time) |
| back | shuffling: both feet down 87 % of the time |
| turn | pivoting on both feet without stepping at all |

Reinforcement learning optimizes exactly what you write, not what you mean. The air-time reward
pays for *single stance*; standing on one leg forever is permanent single stance, so it earned the
maximum every step. And the legs are so light (0.13 kg segments under a 5.5 kg torso) that
dragging and twisting feet costs almost nothing.

**Version 2** replaced it with the **gait clock**: a metronome (sin / cos input) plus a reward for
each foot being down or up when the clock says. Standing on one leg now matches the schedule only
half the time, and shuffling never matches the "up" half. Within 300 iterations every command was
done with real alternating steps, and later the run grew a true flight phase (both feet off the
ground ~16 % of the time), since the running schedule asks for one.

**Version 3** fixed two measurement problems found while checking for foot sliding:

1. **The contact model.** MuJoCo's default soft contact (20 ms time constant) let landing feet sink
   1–1.5 cm into the floor. A 10 ms time constant (the stiffest that's stable with 5 ms physics
   steps) cut that about 4×.
2. **The slip measurement itself.** The slip penalty first used the feet's velocity as reported
   by Newton (`state.body_qd`). Comparing that against the actual change in foot position showed
   the reported velocity of the lower-leg bodies was off by 0.25–0.4 m/s (the torso's was fine) --
   the penalty was punishing a phantom. Slip is now the measured displacement of each planted
   foot's contact point per step. True slip turned out to be only ~0.05 m/s.

Lessons that carry over to any RL project:

- **Write a report card early** (`f04_evaluate.py`): averages like "episode return" said
  everything was fine while the robots were cheating.
- **Rewards that pay for a state** ("one foot up") **get camped on.** Reward a *rhythm* or an
  *event* instead.
- **Check your measurements before blaming the reward.** Verify any quantity a reward depends on
  against something simpler (here: finite differences of positions).

---

## 7. What the robots practice

- **Commands** change every 4–8 s per robot. Half are exact keyboard combinations (walk 0.5,
  run 1.0, back 0.3 m/s; strafe 0.25 m/s; turn 1 rad/s; and their combinations), so the values
  `f02_play.py` sends were practiced many times; 40 % are anywhere in between; 10 % are "stand still".
  Command changes happen mid-stride, so starting, stopping and switching are practiced too.
- **Shoves**: every 5–10 s a random sideways velocity kick of up to 0.3 m/s.
- **Resets** start from the stand pose with ±0.05 rad of noise on every joint and a random
  clock phase.
- **Episodes** end at a fall (torso center of mass below 65 % of its standing height, or tilted
  more than 50°) or after 20 s.

---

## 8. Results

The shipped model (`runs/20261020_103402/latest.pt`): 2000 iterations, **13.5 minutes** on the
RTX 5090, 197 million simulated steps (about 45 robot-days of experience).

| milestone | iteration | wall time |
|---|---:|---:|
| robots stop falling over immediately | ~70 | ~30 s |
| following most commands | ~250 | ~2 min |
| return plateaus (fine-tuning after this) | ~1000 | ~7 min |

Report card (`f04_evaluate.py`, 64 robots per command, 10 s each, no noise or shoves):

| command | asked | got | falls | steps/s | slip | both feet up | avg torque | time at max torque |
|---|---|---|---:|---:|---:|---:|---:|---:|
| stand | 0 | 0 | 0/64 | 0 | 0.00 | 0 % | 6 % | 0 % |
| walk (W) | 0.50 m/s | 0.49 m/s | 0/64 | 4.0 | 0.03 | 0 % | 16 % | 3 % |
| run (Shift+W) | 1.00 m/s | 0.99 m/s | 0/64 | 5.0 | 0.05 | **11 %** (flight) | 16 % | 5 % |
| back (S) | −0.30 m/s | −0.29 m/s | 0/64 | 4.0 | 0.03 | 0 % | 14 % | 1 % |
| strafe L / R (Q / E) | ±0.25 m/s | ±0.21–0.22 m/s | 0/64 | 4.0 | 0.04 | 0 % | 16 % | 1–2 % |
| turn L / R (A / D) | ±1.00 rad/s | ±0.99 rad/s | 0/64 | 4.0 | 0.03 | 0 % | 14 % | 1 % |
| walk + turn | 0.50 m/s + 1 rad/s | 0.49 + 1.01 | 0/64 | 4.0 | 0.03 | 0 % | 17 % | 3 % |

(slip = speed of planted feet in m/s; torque = average |torque| ÷ the motor's max)

Reading it: every command is followed closely with no falls; strafing is the weakest at 85 % of
the asked speed (no hip roll, section 10). The run is a real run -- both feet are off the ground
11 % of the time. The motors average about a sixth of their strength and hit their limit only a
few percent of the time (most often when walking and running forward): the torque limits shape
the motion without being a constant struggle. To make it harder, lower them (section 10).

---

## 9. Tracking training progress

The readme's second question. What this setup does:

| tool | what it shows | when to look |
|---|---|---|
| live viewer (`f01_train.py`) | 100 of the robots, command (green) vs. actual (blue) arrows, history plots of return / episode length / tracking, every reward term | while training: is it learning, and *how* is it moving? |
| console | one line every 10 iterations | headless runs |
| `runs/<run>/log.csv` | every iteration: return, episode length, falls, noise, learning rate, losses, every reward term | after: `f03_plot_training.py` plots it |
| checkpoints | `model_XXXXX.pt` every 100 iterations, `latest.pt` | play or evaluate any stage |
| `f04_evaluate.py` | per-command report card: speed reached, falls, steps/s, slip, motor effort | the honest answer to "does it actually walk?" |

What to watch, in order: **episode length** (does it stop falling? first ~100 iterations),
**tracking** (does it follow commands? 100–300), **noise std** (falling = getting confident; if
it stops falling early the policy may be stuck), then the **report card** for *how* it moves.
How much to write to disk: one CSV row per iteration (~300 bytes) and a 1.5 MB checkpoint every
100 iterations is plenty; the expensive thing to store would be trajectories, which the report
card regenerates on demand instead.

---

## 10. Things to try next

- **Add a hip-roll joint** to the robot. Strafing is its weakest command (it reaches ~85 % of the
  asked speed) because nothing can swing a leg sideways.
- **Harder commands**: raise `run_speed`, widen `strafe_speed` -- watch the report card's
  "at max" column to see when the motors become the limit.
- **Weaker motors**: lower the torque limits in `Config.motors` and see which joint gives out first.
- **Rough ground / stairs**: the next big step. Needs a height-map input (what's ahead of the feet),
  a terrain curriculum, and contact detection from forces instead of foot height.
- **Domain randomization** (friction, masses, motor strength) if the robot ever becomes real.

---

## 11. Robot count: what more robots buys

An iteration's time is mostly fixed overhead (Python launching many small GPU jobs every step),
not GPU work, so extra robots are nearly free: 16 384 robots collect 4× the experience of 4096
for ~1.4× the time per iteration. But PPO only moves the policy a KL-limited amount per update.
Does the extra experience turn into faster learning, or a better walker?

**Experiment.** Same config and seed, only `--envs` changed, each run for at least the reference
run's 13.5 minutes, compared from `log.csv` (10 s rolling average). Plot:
`runs/20261020_141245/robot_count_comparison.png`.

| robots | samples per iteration | s per iteration (quiet PC) | runs |
|---:|---:|---:|---|
| 1024 | 24 576 | 0.33 | `20261020_145509` |
| 4096 | 98 304 | 0.28–0.30 | `20261020_103402` (reference), `20261020_143524`, `20261020_142932` (stopped after 5 min) |
| 16 384 | 393 216 | 0.41 | `20261020_141245` |

**A timing catch.** With 1024 or 4096 robots the GPU is only ~30 % busy; the loop waits on the
CPU, so its speed depends on what else the PC is doing. 4096-robot iterations took 0.28 s
throughout one run, 0.30 s for 1000 iterations and then 0.42 s in another, and 0.41 s throughout
the reference run (the cause wasn't pinned down). 16 384 robots took 0.40–0.42 s in every stretch.
Raw wall-clock curves therefore partly measure the desktop. The table counts iterations, which
are unaffected, and converts them with the quiet-PC speeds above (measured times agreed wherever
a run wasn't slowed).

| milestone (10 s average) | 1024 | 4096 (3 runs) | 16 384 |
|---|---:|---:|---:|
| episodes ≥ 19.5 s (stops falling) | 420 it ≈ 2.3 min | 116–124 it ≈ 0.6 min | 77 it ≈ 0.5 min |
| velocity tracking ≥ 0.80 | 739 ≈ 4.1 min | 306–336 ≈ 1.5 min | 235 ≈ 1.6 min |
| velocity tracking ≥ 0.85 | 1493 ≈ 8.2 min | 649–706 ≈ 3.3 min | 358 ≈ 2.4 min |
| return ≥ 38 | not in 2900 it | 620–652 ≈ 3.1 min | 366 ≈ 2.5 min |
| return ≥ 40 | not in 2900 it | 1688–1869 ≈ 8.5 min (2 runs) | 697 ≈ 4.8 min |

End of training (average of the last 200 iterations):

| | 1024 | 4096 reference | 4096 rerun | 16 384 |
|---|---:|---:|---:|---:|
| iterations | 2900 | 2000 | 2900 | 2000 |
| time at quiet-PC speed | ~16 min | ~10 min (took 13.5) | ~14 min | 13.7 min |
| experience | 71 M steps | 197 M | 285 M | 786 M |
| episode return | 37.5 | 40.0 | 40.7 | 41.5 |
| velocity tracking | 0.854 | 0.873 | 0.881 | 0.890 |
| episodes ending in a fall | 1.7 % | 0.7 % | 0.5 % | 0.3 % |
| exploration noise std | 0.29 | 0.25 | 0.24 | 0.22 |
| learning rate it settled at | 1.2e-4 | 2.8e-4 | 2.6e-4 | 5.8e-4 |

Report card (`f04_evaluate.py`, `latest.pt` of each run; no falls anywhere):

| command | asked | 1024 | 4096 ref. | 4096 rerun | 16 384 |
|---|---|---:|---:|---:|---:|
| walk | 0.50 m/s | 0.47 | 0.49 | 0.49 | 0.48 |
| run | 1.00 m/s | 0.98 | 0.99 | 1.00 | 0.98 |
| run: both feet up | – | **1 %** | 11 % | 10 % | 11 % |
| back | −0.30 m/s | −0.28 | −0.29 | −0.30 | −0.30 |
| strafe L / R | ±0.25 m/s | 0.21 / −0.21 | 0.22 / −0.21 | 0.21 / −0.21 | 0.22 / −0.23 |
| turn L / R | ±1.00 rad/s | 0.99 / −1.00 | 0.99 / −0.99 | 1.01 / −1.01 | 1.00 / −1.01 |
| slip, all commands | m/s | 0.03–0.05 | 0.03–0.05 | 0.02–0.05 | 0.02–0.04 |
| torque walk / run | ÷ max | 19 / 19 % | 16 / 16 % | 16 / 17 % | 18 / 18 % |
| at max torque walk / run | | 4 / 5 % | 3 / 5 % | 2 / 4 % | 6 / 6 % |

Reading it:

- **16 384 robots learn faster, from about the 2-minute mark on.** The early milestones (stop
  falling, tracking 0.80) arrive at the same time as with 4096. Later ones arrive 1.2–1.4×
  sooner (return 38, tracking 0.85) and ~1.8× sooner (return 40), and the 4096 rerun's final
  level (return 40.7) took 6.5 minutes instead of ~12. It needs about half the iterations, which
  outweighs each iteration taking 1.4× as long.
- **Why, despite the KL limit.** The limit caps how far each update moves the policy, not how
  well that move is aimed. 4× the samples per mini-batch gives a less noisy gradient, so less of
  the KL budget is spent on noise. The adaptive learning rate shows it: at the same KL target it
  settled twice as high with 16 384 robots as with 4096, and half as high with 1024. Per *sample*
  more robots are less efficient (bottom-right plot); the extra experience is just cheap here.
- **The final walker is only slightly better.** In training, 16 384 ends about 1 return point
  (2 %) above the 4096 rerun, which had about the same quiet-PC time. Part of that is just less
  exploration noise (std 0.22 vs. 0.24), which training returns include and the report card
  doesn't. On the noise-free report card the 4096 and 16 384 policies are practically equal:
  speeds within 0.01–0.02 m/s, same gait, slightly less slip but slightly more time at max torque.
- **1024 is worse on every count**: 2–3× the iterations per milestone, each no cheaper
  than with 4096, a lower return even after 2900 iterations, and a "run" without a flight phase.
- **How sure is this?** One seed per setting, which is weak evidence. The three 4096 runs (same
  seed, but GPU physics isn't bit-for-bit repeatable) agree within ~10 % on iterations to each
  milestone and within ~0.2 return at equal iterations. The 16 384 and 1024 gaps are well outside
  that spread, so the direction is solid; the factors (1.4×, 1.8×) are rough.

On this GPU, 16 384 robots is the better setting: it reaches the same walker in about half the
time and ends as good or slightly better. When the 4096 loop gets slowed down (as in the
reference run) it costs as much per iteration as 16 384, and the bigger setting wins outright.
(`Config.num_envs` still says 4096.) 32 768 robots (0.60 s per iteration for twice the samples)
is untested.
