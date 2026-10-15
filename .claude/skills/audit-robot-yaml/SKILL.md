---
name: audit-robot-yaml
description: Audit a robot assembly YAML exported by the prim editor (01_3d_Editor) before it goes into the Newton build pipeline - run the hard-coded checker, review what it can't judge, report errors and suggestions, and edit the YAML on approval. Use when the user asks to audit, check, review or validate a robot / biped YAML, or has just exported one from the prim editor.
---

# Audit a robot YAML

Workflow this skill serves: **design in the prim editor → export YAML → audit (this skill) → run
the hard-coded pipeline** (`02_Python_Files/m07_robot_launch.py --yaml <robot>.yaml`).
The pipeline has no robot-specific code — every script in `02_Python_Files` takes the YAML as
input, and a robot folder holds nothing but its YAML: everything (geometry, density, joint limits, PD motor
gains, effort limits, armature, passive springs, stand pose = joint `start`) comes from the YAML.
So the audit's job is to make the YAML right, never to patch Python.

Python: `C:/Users/casey/miniconda3/envs/e01_newton312/python.exe` (conda env e01_newton312).

## 1. Run the checker

```
C:/Users/casey/miniconda3/envs/e01_newton312/python.exe 02_Python_Files/f01_check_robot.py <yaml>
```

It loads and builds the model and runs a 5 s stand test (about 10-20 s total, GPU). Exit 1 = errors.
It covers: load / ref errors, missing limits / motors / effort limits, `start` outside limits,
link masses and missing density, overlapping or near-touching links, un-renamed mirror copies
(`_copy`), sole tilt and center of mass vs footprint at the stand pose, and whether the robot
stays up — with a diagnosis (rigid tip = pose / feet problem; sagging joints = weak motors;
no motors at all).

## 2. Review what the checker can't judge

Read the YAML (and `00_Build_Files/assembly_template.yaml` for the schema conventions), then look at:

- **Intent of the limits**: do the ranges match what each joint is for (knee bends one way only,
  ankle roll small, hip yaw modest)? Revolute axes are in the parent frame; a mirrored joint's
  axis is flipped so the same angle gives the mirror-image pose — limits carry over unchanged.
- **Sign conventions**: which way positive moves each joint (forward = the torso arrow decal
  direction if there is one). Flag limits that look inverted.
- **Gains vs mass**: target_ke roughly needs to beat gravity's tipping stiffness
  (total mass × g × COM height, per leg chain in series — a crouched 3-joint leg is ~3× softer
  than one joint). target_kd ≈ 2 % of target_ke is a sane start. effort_limit must exceed the
  holding torque (weight × horizontal lever arm) with margin.
- **Light links**: links of a few grams with no armature can make the solver jittery.
- **Naming**: consistent Left / Right, joint names that say what they move. A mirror `rename`
  only replaces the listed substrings — names without them get `_copy`.
- **Stand pose**: feet flat (for pitch-only legs hip + knee + ankle = 0), center of mass over
  the feet, joints away from their limits.

## 3. Report, then edit only on approval

Report as a short list: **errors** (won't build / can't stand) first, then **suggestions**, each
with the exact YAML change you propose. Wait for the user's go-ahead before editing.

When editing the YAML:
- The editor rewrites the file on every save and drops comments — put no comments in it; notes go
  in a link's `source:` field.
- Keep the editor's layout: key order, block vs. flow style, quoted expressions (`"13-1/2"`,
  `"S01.x_mid"`), and numbers PyYAML reads as numbers (`10000.0`, never `1e4`).
- Shared settings go in `defaults.joint` / `defaults.cfg`; only per-joint differences (limits,
  `start`) go on the joint.
- Prefer editing the mirror source (left side); the copy follows.
- Don't change geometry unless asked — geometry belongs in the editor.

Re-run the checker after editing and show the RESULT line. If it passes, the user can run:

```
C:/Users/casey/miniconda3/envs/e01_newton312/python.exe 02_Python_Files/m07_robot_launch.py --yaml <robot>.yaml
```
