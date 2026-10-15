"""
Robot YAML checker -- run it on a freshly exported YAML before simulating.

    C:/Users/casey/miniconda3/envs/e01_newton312/python.exe 02_Python_Files/f01_check_robot.py <robot>.yaml
    ... --seconds 8     longer stand test          ... --no-sim     static checks only

Static checks (in the YAML's `start` pose = the stand pose):
    - the file loads (refs, loops, mirrors) and builds a Newton model
    - every motor joint has limits, PD gains and an effort limit; `start` sits inside the limits
    - link masses (tiny links make the solver unhappy)
    - shapes on different links that overlap or nearly touch
    - names a mirror didn't rename (they get a "_copy" suffix)
Stand test: drop the robot in its stand pose with the motors holding `start` and watch it for a
few seconds. If it falls, the report says which of these it looks like:
    - the soles aren't flat in the stand pose (feet rock on an edge)
    - the center of mass isn't over the feet
    - the joints sagged (motors too weak) vs. the robot tipped as one rigid piece (pose problem)

Exit code: 0 = no errors (warnings allowed), 1 = errors -- so it can gate a launch script.
"""
import argparse
import math
import sys
from pathlib import Path

import numpy as np
import warp as wp

wp.config.quiet = True  # no kernel-cache chatter in the report
import newton  # noqa: E402
from scipy.spatial import ConvexHull  # noqa: E402
from scipy.spatial.transform import Rotation  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parent))
import m02_run_settings as rs  # noqa: E402
from m01_assembly_loader import bounds  # noqa: E402

UNLIMITED = 1e9            # Newton stores "no limit" as +-1e10
NO_EFFORT_LIMIT = 1e5      # Newton's default effort limit is 1e6
NEAR_GAP = 0.003           # m, closer than this between links at the stand pose -> warning
FOOT_TOL = 0.002           # m, shapes this close to the lowest point count as feet
TILT_WARN = 1.0            # deg, sole tilt worth mentioning
UPRIGHT_COS = math.cos(math.radians(20))   # torso tilted more than 20 deg = fallen
HEIGHT_KEEP = 0.85         # torso COM below 85% of its stand height = fallen / collapsed


class Report:
    def __init__(self):
        self.errors, self.warnings = 0, 0

    def section(self, title):
        print(f"\n== {title} " + "=" * max(0, 70 - len(title)))

    def ok(self, msg):
        print(f"  ok     {msg}")

    def info(self, msg):
        print(f"         {msg}")

    def warn(self, msg):
        self.warnings += 1
        print(f"  WARN   {msg}")

    def error(self, msg):
        self.errors += 1
        print(f"  ERROR  {msg}")


def fmt_angle(v, revolute):
    return f"{math.degrees(v):7.1f}" if revolute else f"{v:7.3f}"


# --- static checks ---------------------------------------------------------------------
def check_joints(rep, model, robot):
    rep.section("Joints (motors)")
    types = model.joint_type.numpy()
    jid = {n: i for i, n in enumerate(model.joint_label)}
    lo, hi = model.joint_limit_lower.numpy(), model.joint_limit_upper.numpy()
    ke, kd = model.joint_target_ke.numpy(), model.joint_target_kd.numpy()
    eff, arm = model.joint_effort_limit.numpy(), model.joint_armature.numpy()
    pk = model.mujoco.dof_passive_stiffness.numpy() if hasattr(model, "mujoco") else np.zeros_like(ke)
    pc = model.mujoco.dof_passive_damping.numpy() if hasattr(model, "mujoco") else np.zeros_like(ke)
    w = max(len(n) for n in robot.joint_names)
    rep.info(f"{'joint':{w}s}  {'start':>7s} {'lower':>7s} {'upper':>7s}  {'ke':>6s} {'kd':>5s} {'effort':>6s} "
             f"{'armat.':>6s} {'p.k':>5s} {'p.c':>5s}   (deg, N*m/rad, N*m*s/rad, N*m, kg*m^2)")
    for n, d, start in zip(robot.joint_names, robot.qd_idx, robot.stand_q):
        rev = types[jid[n]] == int(newton.JointType.REVOLUTE)
        lim = (f"{fmt_angle(lo[d], rev)} {fmt_angle(hi[d], rev)}" if hi[d] < UNLIMITED else f"{'-':>7s} {'-':>7s}")
        e = f"{eff[d]:6.1f}" if eff[d] < NO_EFFORT_LIMIT else f"{'-':>6s}"
        rep.info(f"{n:{w}s}  {fmt_angle(start, rev)} {lim}  {ke[d]:6.1f} {kd[d]:5.2f} {e} {arm[d]:6.4f} {pk[d]:5.2f} {pc[d]:5.2f}")
    joints = list(zip(robot.joint_names, robot.qd_idx, robot.stand_q))
    unlimited = [n for n, d, _ in joints if hi[d] >= UNLIMITED or lo[d] <= -UNLIMITED]
    no_motor = [n for n, d, _ in joints if ke[d] == 0 and kd[d] == 0]
    no_effort = [n for n, d, _ in joints if eff[d] >= NO_EFFORT_LIMIT]
    for n, d, start in joints:
        if n not in unlimited and not lo[d] - 1e-6 <= start <= hi[d] + 1e-6:
            rep.error(f"{n}: start is outside its limits")

    def names(lst):
        return "all joints" if len(lst) == len(joints) else ", ".join(lst)

    if unlimited:
        rep.warn(f"no joint limits ({names(unlimited)}) -- they can spin all the way round; set limit_lower / limit_upper")
    if no_motor:
        rep.warn(f"no PD motor ({names(no_motor)}) -- target_ke / target_kd are 0, so nothing holds the pose; "
                 f"set them per joint or in defaults.joint")
    if no_effort:
        rep.warn(f"no effort_limit ({names(no_effort)}) -- the motor torque is unbounded")
    if not rep.warnings and not rep.errors:
        rep.ok(f"{len(robot.joint_names)} motor joints, all with limits, gains and effort limits")


def check_masses(rep, model, robot):
    rep.section("Mass")
    m = model.body_mass.numpy()
    total = m.sum()
    for name, mi in zip(robot.body_names, m):
        rep.info(f"{name:24s} {mi:7.3f} kg  {100 * mi / total:5.1f} %")
    rep.info(f"{'total':24s} {total:7.3f} kg")
    if total < 1e-6:
        rep.error("the robot has no mass -- set a density in defaults.cfg or a material")
    asm = robot.asm
    has_density = "density" in asm.default_cfg or any("density" in m for m in asm.materials.values()) or any(
        "density" in (s.get("cfg") or {}) for L in asm.spec["links"].values() for s in (L.get("shapes") or {}).values())
    if not has_density:
        rep.warn("no density anywhere -- every shape is Newton's default 1000 kg/m^3 (water); set defaults.cfg.density")
    light = [n for n, mi in zip(robot.body_names, m) if mi < 0.001]
    if light:
        rep.warn(f"links under 1 g (can make the solver jittery; add armature or mass): {light}")
    rep.info(f"torso share {100 * m[robot.torso] / total:.0f} % of the mass")


def signed_gaps(model, state):
    """(shape_a, shape_b, gap [m]) for every candidate contact pair, closest first (negative = overlap)."""
    contacts = model.contacts()
    model.collide(state, contacts)
    n = int(contacts.rigid_contact_count.numpy()[0])
    sb, bq = model.shape_body.numpy(), state.body_q.numpy()

    def world(b, p):
        return p if b < 0 else Rotation.from_quat(bq[b][3:]).apply(p) + bq[b][:3]

    s0, s1 = contacts.rigid_contact_shape0.numpy()[:n], contacts.rigid_contact_shape1.numpy()[:n]
    p0, p1 = contacts.rigid_contact_point0.numpy()[:n], contacts.rigid_contact_point1.numpy()[:n]
    nrm = contacts.rigid_contact_normal.numpy()[:n]
    m0, m1 = contacts.rigid_contact_margin0.numpy()[:n], contacts.rigid_contact_margin1.numpy()[:n]
    best = {}
    for i in range(n):  # the contact normal points from shape 1 toward shape 0
        gap = float(np.dot(nrm[i], world(sb[s0[i]], p0[i]) - world(sb[s1[i]], p1[i])) - (m0[i] + m1[i]))
        key = (int(s0[i]), int(s1[i]))
        best[key] = min(best.get(key, gap), gap)
    return sorted(((a, b, g) for (a, b), g in best.items()), key=lambda x: x[2])


def check_clearance(rep, model, robot):
    rep.section("Clearance between links (stand pose)")
    labels, sb = model.shape_label, model.shape_body.numpy()
    found = False
    for a, b, gap in signed_gaps(model, model.state()):
        if sb[a] < 0 or sb[b] < 0:
            continue  # ground
        if gap < -0.0005:
            rep.error(f"{labels[a]} and {labels[b]} overlap by {-gap * 1000:.1f} mm -- they'll push apart at spawn")
            found = True
        elif gap < NEAR_GAP:
            rep.warn(f"{labels[a]} and {labels[b]} are only {gap * 1000:.1f} mm apart (they'll collide when moving)")
            found = True
    if not found:
        rep.ok(f"no shapes on different links within {NEAR_GAP * 1000:.0f} mm of each other")


def check_names(rep, robot):
    rep.section("Names")
    copies = [n for n in list(robot.asm.links) + list(robot.asm.joints) if n.endswith("_copy")]
    if copies:
        rep.warn(f"mirrored names the mirror's `rename` didn't change: {copies} -- add a rename pair "
                 f"(e.g. {{Ankle1: Ankle1_R}}) or rename the source so it contains 'Left'")
    else:
        rep.ok("every mirrored link / joint got a proper name")


# --- stand pose geometry -----------------------------------------------------------------
def feet(robot):
    """Links whose lowest shape is within FOOT_TOL of the robot's lowest point, at the stand pose.
    -> {link: [(shape name, world center, world rotation, resolved shape), ...]}"""
    asm = robot.asm
    rows = []
    for name, link in asm.links.items():
        p, R = asm.rest_pose(name)
        for sn, s in link.shapes.items():
            c, Rw = p + R @ s["c"], R @ s["R"]
            rows.append((name, sn, c, Rw, s, bounds({**s, "c": c, "R": Rw})[0][2]))
    zmin = min(r[5] for r in rows)
    out = {}
    for name, sn, c, Rw, s, z in rows:
        if (z - zmin) * asm.M < FOOT_TOL:
            out.setdefault(name, []).append((sn, c, Rw, s))
    return out


def sole_tilt_deg(Rw):
    """Angle between world up and the box axis closest to it."""
    return math.degrees(math.acos(min(1.0, np.abs(Rw[2, :]).max())))


def box_bottom_corners(c, Rw, s):
    """World corners of the box face that points most downward."""
    i = int(np.argmax(np.abs(Rw[2, :])))
    sign = -np.sign(Rw[2, i])  # local direction that points down
    corners = []
    for a in (-1, 1):
        for b in (-1, 1):
            v = np.zeros(3)
            v[i] = sign * s["half"][i]
            j, k = [x for x in range(3) if x != i]
            v[j], v[k] = a * s["half"][j], b * s["half"][k]
            corners.append(c + Rw @ v)
    return corners


def robot_com(model, state):
    bq, m, com = state.body_q.numpy(), model.body_mass.numpy(), model.body_com.numpy()
    pts = np.array([Rotation.from_quat(b[3:]).apply(c) + b[:3] for b, c in zip(bq, com)])
    return (pts * m[:, None]).sum(0) / m.sum()


def check_stand_geometry(rep, model, robot):
    rep.section("Stand pose: feet and balance")
    M = robot.asm.M
    fs = feet(robot)
    rep.info(f"links touching the ground: {list(fs)}")
    footprint = []
    for link, shapes in fs.items():
        for sn, c, Rw, s in shapes:
            if s["kind"] != "box":
                rep.info(f"{link}/{sn}: {s['kind']} sole, tilt not checked")
                continue
            tilt = sole_tilt_deg(Rw)
            msg = f"{link}/{sn}: sole tilted {tilt:.1f} deg from flat"
            (rep.warn if tilt > TILT_WARN else rep.ok)(msg + (" -- it will rock on an edge; adjust the leg `start` "
                                                              "angles so the sole is level" if tilt > TILT_WARN else ""))
            footprint += [p * M for p in box_bottom_corners(c, Rw, s)]
    if len(footprint) >= 3:
        com = robot_com(model, model.state())
        hull = ConvexHull(np.array(footprint)[:, :2])
        margin = -np.max(hull.equations @ np.array([com[0], com[1], 1.0]))  # >0 inside, distance to the edge
        if margin > 0:
            rep.ok(f"center of mass is over the feet, {margin * 1000:.0f} mm inside the footprint edge")
        else:
            rep.error(f"center of mass is {-margin * 1000:.0f} mm OUTSIDE the footprint -- it can't stand like this")
        return margin
    rep.info("not enough box soles to work out a footprint")
    return None


# --- stand test ------------------------------------------------------------------------
def stand_test(rep, yaml_path, seconds):
    from m05_robot_sim import RobotSim  # imported here so --no-sim skips the solver setup
    rep.section(f"Stand test ({seconds:.0f} s, motors holding the stand pose)")
    sim = RobotSim(yaml_path)
    r = sim.robot
    h0 = sim.stand_height
    worst_err_at_tip = None
    t_fail, why = None, ""
    max_err = 0.0
    for frame in range(int(seconds * rs.FPS)):
        sim.step()
        bq = sim.state_0.body_q.numpy()
        up = Rotation.from_quat(bq[r.torso][3:]).apply([0, 0, 1])[2]
        h = sim.torso_com(bq)[2]
        err = np.degrees(np.abs(sim.state_0.joint_q.numpy()[r.q_idx] - r.stand_q)).max()
        max_err = max(max_err, err)
        if worst_err_at_tip is None and up < math.cos(math.radians(15)):
            worst_err_at_tip = max_err
        if t_fail is None and (up < UPRIGHT_COS or h < HEIGHT_KEEP * h0):
            t_fail = (frame + 1) / rs.FPS
            why = (f"torso tilted {math.degrees(math.acos(max(-1, min(1, up)))):.0f} deg" if up < UPRIGHT_COS
                   else f"torso dropped to {100 * h / h0:.0f} % of its stand height")
    if t_fail is None:
        rep.ok(f"stayed up for {seconds:.0f} s (max joint deviation {max_err:.1f} deg)")
        return
    rep.error(f"fell after {t_fail:.2f} s ({why})")
    if not sim.model.joint_target_ke.numpy()[r.qd_idx].any():
        rep.info("  there are no PD motors (target_ke = 0), so the legs fold under gravity --")
        rep.info("  set target_ke / target_kd / effort_limit in defaults.joint")
    elif worst_err_at_tip is not None and worst_err_at_tip < 3.0:
        rep.info(f"  joints held within {worst_err_at_tip:.1f} deg while it tipped: it fell over as one rigid piece,")
        rep.info("  so this is the POSE or the FEET (see the sole tilt / footprint above), not motor strength")
    else:
        rep.info(f"  joints sagged up to {max_err:.1f} deg: the motors are too weak for this pose --")
        rep.info("  raise target_ke (and effort_limit) in defaults.joint, or stand with straighter legs")


def main():
    parser = argparse.ArgumentParser(description="check a robot YAML before simulating it")
    parser.add_argument("yaml")
    parser.add_argument("--seconds", type=float, default=5.0, help="stand test length")
    parser.add_argument("--no-sim", action="store_true", help="skip the stand test")
    args = parser.parse_args()

    rep = Report()
    rep.section(f"Load {Path(args.yaml).name}")
    try:
        from m03_robot_build import build_robot
        model, robot = build_robot(args.yaml)
    except Exception as e:  # noqa: BLE001 -- any loader error is a finding
        rep.error(f"{type(e).__name__}: {e}")
        print(f"\nRESULT: {rep.errors} error(s) -- the YAML doesn't build")
        sys.exit(1)
    rep.ok(f"{len(robot.body_names)} links, {len(robot.joint_names)} motor joints, torso '{robot.body_names[robot.torso]}'")

    check_joints(rep, model, robot)
    check_masses(rep, model, robot)
    check_clearance(rep, model, robot)
    check_names(rep, robot)
    check_stand_geometry(rep, model, robot)
    if not args.no_sim:
        stand_test(rep, args.yaml, args.seconds)

    print(f"\nRESULT: {rep.errors} error(s), {rep.warnings} warning(s)")
    sys.exit(1 if rep.errors else 0)


if __name__ == "__main__":
    main()
