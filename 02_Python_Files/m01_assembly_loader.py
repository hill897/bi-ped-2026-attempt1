"""
Assembly loader: schema-v2 YAML (00_Build_Files/*.yaml) -> Newton model.

Same rules as the teeter-totter loader (21_Teeter_Toter_project f01_teeter_totter_sim.py),
plus what the prim editor (01_3d_Editor) adds:
  - ellipsoid shapes:      {ellipsoid: {center, size}}           size = full diameters
  - more refs:             <shape>.x_size / .diameter / .length
  - sketches:              links.<link>.sketches.<name>: points / lines drawn on a shape face
                           (shape + face) or a link plane (plane + at), referenced as
                           <sketch>.u_min ..., <sketch>.<point>.x|y|z|u|v, <sketch>.<line>.length|angle
  - sketch-point datums:   links.<link>.points.<name>: {sketch_point: "<sketch>.<point>"}
  - cross-link refs:       <link>.<shape>.x_max, <link>.<sketch>.<point>.x, ... measured in the
                           ASKING link's frame with the assembly at its rest pose (joint `start`
                           values, free links at their spawn); loops are hard errors
  - box forms:             bottom_center + size, top_center + size (unrotated)
  - mirrors:               mirrors.<name>: {source, plane, at, rename} -- a mirror image of a
                           chain of links, expanded into ordinary links / joints before the build
                           (expand_mirror; same math as the editor's src/model/mirror.js)
  - joint defaults:        defaults.joint: {target_ke: 150, ...} -- add_joint_* args given to every
                           revolute / prismatic joint unless the joint sets its own value
  - passive joint springs: passive_stiffness / passive_damping on a joint (or in defaults.joint) ->
                           MuJoCo's per-dof spring + damper, the spring pulling toward the joint's `start`

Use:
    import newton
    from m01_assembly_loader import load_assembly

    asm = load_assembly(Path(__file__).parent.parent / "00_Build_Files" / "biped.yaml")
    builder = newton.ModelBuilder()
    built = asm.build(builder)        # bodies, shapes, joints, articulations, ground plane
    model = builder.finalize()
    built.body["thigh_l"], built.joint["knee_l"], built.bands   # ids / band specs in SI units

Everything is resolved and checked in the file's units first (inches, degrees); the
conversion to meters happens only when shapes / joints are handed to Newton.
"""
import copy
import math
import re
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import yaml
from scipy.spatial.transform import Rotation

TO_M = {"in": 0.0254, "mm": 0.001, "ft": 0.3048}
TO_N = {"N": 1.0, "lbf": 4.4482216152605}

# --- numbers: 3, "3/4", "12-5/8", "flat_base.x_max - 3/4", "sk.p1.u + 2" -----------------
MIXED = re.compile(r"(?<![\w.])(\d+)-(\d+/\d+)")                                  # "12-5/8" -> "(12+5/8)"
REF = re.compile(r"(?<![\w.])[A-Za-z_]\w*(?:\.[A-Za-z_]\w*){1,3}(?![\w.])")  # "a.x_max", "sk.p1.u", "leg.sk.p1.x"


def num(v, ref=None):
    """Plain number or expression string -> float. `ref(text)` looks up refs."""
    if not isinstance(v, str):
        return float(v)
    s = MIXED.sub(r"(\1+\2)", v)
    if REF.search(s):
        if ref is None:
            raise ValueError(f"refs aren't allowed here: {v!r}")
        s = REF.sub(lambda m: f"({float(ref(m.group(0)))!r})", s)  # float(): numpy 2 reprs as np.float64(...)
    return float(eval(s, {"__builtins__": {}}))


def vec(v, ref=None):
    return np.array([num(x, ref) for x in v])


def axis_vec(a, ref=None):
    """x | -y | [vx, vy, vz]  ->  unit vector"""
    if isinstance(a, str):
        return (-1.0 if a[0] == "-" else 1.0) * np.eye(3)["xyz".index(a[-1])]
    v = vec(a, ref)
    return v / np.linalg.norm(v)


def euler(r, ref=None):
    """[rx, ry, rz] degrees, extrinsic X then Y then Z -> 3x3 rotation matrix."""
    return Rotation.from_euler("xyz", vec(r, ref), degrees=True).as_matrix()


def z_to(a):
    """Rotation taking Newton's cylinder/capsule axis (local Z) onto direction `a`."""
    a = np.asarray(a, float) / np.linalg.norm(a)
    if a @ [0, 0, 1] > 1 - 1e-12:
        return np.eye(3)
    if a @ [0, 0, 1] < -1 + 1e-12:
        return Rotation.from_rotvec([math.pi, 0, 0]).as_matrix()
    return Rotation.align_vectors([a], [[0, 0, 1]])[0].as_matrix()


def bounds(s):
    """Axis-aligned envelope (lo, hi) of a resolved shape, in its link frame."""
    c, R, kind = s["c"], s["R"], s["kind"]
    if kind == "mesh":
        p = s["verts"] @ R.T
        return c + p.min(0), c + p.max(0)
    if kind == "box":
        e = abs(R) @ s["half"]
    elif kind == "sphere":
        e = np.full(3, s["r"])
    elif kind == "ellipsoid":
        e = np.sqrt(((R * s["half"]) ** 2).sum(1))
    else:  # cylinder / capsule along the rotated Z axis
        a, h, r = abs(R[:, 2]), s["length"] / 2, s["r"]
        e = a * h + r * np.sqrt(np.clip(1 - a**2, 0, 1)) if kind == "cylinder" else a * (h - r) + r
    return c - e, c + e


# Sketch planes. A face is named by the shape's own axis; u / v run along it so that
# u x v = the outward normal, and on vertical faces v is the shape's +z.
FACE_UV = {
    "+x": ([0, 1, 0], [0, 0, 1]), "-x": ([0, -1, 0], [0, 0, 1]),
    "+y": ([-1, 0, 0], [0, 0, 1]), "-y": ([1, 0, 0], [0, 0, 1]),
    "+z": ([1, 0, 0], [0, 1, 0]), "-z": ([1, 0, 0], [0, -1, 0]),
}
PLANE_UV = {"xy": ([1, 0, 0], [0, 1, 0], 2), "xz": ([1, 0, 0], [0, 0, 1], 1), "yz": ([0, 1, 0], [0, 0, 1], 0)}
BOX_AT = ("min", "center", "bottom_center", "top_center")  # box forms placed by one point + size


# --- links -------------------------------------------------------------------------
class Link:
    """Resolves one link's shapes, sketches and points (file units, link frame).
    Everything is resolved on demand, so a reference can point further down the file."""

    def __init__(self, name, d, yaml_dir, file_unit, asm=None):
        self.name, self.d = name, d
        self.yaml_dir, self.file_unit = yaml_dir, file_unit
        self.asm = asm  # the whole assembly, for refs into other links
        self.shapes, self.sketches, self.sk_items, self.busy = {}, {}, {}, set()
        self.partial = {}  # shape name -> size + orientation, while its position is being worked out
        clash = set(d.get("shapes") or {}) & set(d.get("sketches") or {})
        assert not clash, f"link '{name}': {clash} used as both a shape and a sketch name"

    def resolve_all(self):
        for shape_name in self.d["shapes"]:
            self.shape(shape_name)
        for k, kd in (self.d.get("sketches") or {}).items():
            for p in kd.get("points") or {}:
                self.sketch_point(k, p)
            for ln in kd.get("lines") or {}:
                self.sketch_line(k, ln)
        self.check()

    def num(self, v):
        return num(v, self.ref)

    def vec(self, v):
        return vec(v, self.ref)

    # refs ------------------------------------------------------------------------
    def ref(self, text):
        parts = text.split(".")
        shapes, sketches = self.d.get("shapes") or {}, self.d.get("sketches") or {}
        if parts[0] not in shapes and parts[0] not in sketches and self.asm and parts[0] in self.asm.spec["links"]:
            if parts[0] != self.name:
                return self.asm.cross_ref(self.name, parts[0], parts[1:])
            parts = parts[1:]  # "<this link>.plate.x_max" is just "plate.x_max"
        if len(parts) == 2:
            n, leaf = parts
            if n in shapes:
                return self.shape_ref(n, leaf)
            if n in sketches:
                m = re.fullmatch(r"([uv])_(min|mid|max)", leaf)
                K = self.sketch(n)
                assert m and K["ext"] is not None, f"{self.name}: bad sketch ref {text!r}"
                lo, hi = K["ext"][m[1]]
                return {"min": lo, "mid": (lo + hi) / 2, "max": hi}[m[2]]
            raise KeyError(f"{self.name}: no shape or sketch {n!r} (in {text!r})")
        k, item, leaf = parts
        assert k in sketches, f"{self.name}: no sketch {k!r} (in {text!r})"
        if item in (sketches[k].get("points") or {}):
            u, v, p = self.sketch_point(k, item)
            return {"u": u, "v": v, "x": p[0], "y": p[1], "z": p[2]}[leaf]
        if item in (sketches[k].get("lines") or {}):
            return self.sketch_line(k, item)[leaf]  # length | angle
        raise KeyError(f"{self.name}: no point or line {item!r} in sketch {k!r}")

    def shape_ref(self, n, leaf):
        if n in self.busy:
            # A shape may use its own SIZE while placing itself ("box.z_min - cyl.diameter / 2"):
            # sizes are worked out before position. Its own position is a real loop.
            p = self.partial.get(n)
            m = re.fullmatch(r"([xyz])_size", leaf)
            if p is not None and (m or (leaf == "diameter" and "r" in p) or (leaf == "length" and "length" in p)):
                if not m:
                    return 2 * p["r"] if leaf == "diameter" else p["length"]
                lo, hi = bounds({**p, "c": np.zeros(3)})
                return float(hi["xyz".index(m[1])] - lo["xyz".index(m[1])])
            raise ValueError(f"{self.name}: {n}.{leaf} refers to the shape's own position (or its from/to corners)")
        s = self.shape(n)
        m = re.fullmatch(r"([xyz])_(min|mid|max|size)", leaf)
        if m:
            lo, hi = s["aabb"]
            i = "xyz".index(m[1])
            return float({"min": lo[i], "mid": (lo[i] + hi[i]) / 2, "max": hi[i], "size": hi[i] - lo[i]}[m[2]])
        if leaf == "diameter" and "r" in s:
            return 2 * s["r"]
        if leaf == "length" and "length" in s:
            return s["length"]
        raise KeyError(f"{self.name}: bad shape ref {n}.{leaf}")

    # shapes ------------------------------------------------------------------------
    def shape(self, name):
        if name not in self.shapes:
            assert name not in self.busy, f"{self.name}.{name}: circular reference"
            self.busy.add(name)
            d = self.d["shapes"][name]
            s = self.mirror(d) if "mirror" in d else self.make(d, name)
            s["aabb"] = bounds(s)
            self.shapes[name] = s
            self.busy.discard(name)
            self.partial.pop(name, None)
        return self.shapes[name]

    def make(self, d, name):
        """Two phases: size + orientation first (put in self.partial[name], so the shape's
        own position may use them), then position. from/to forms get their size from
        their position, so they publish nothing early."""
        s = {"R": np.eye(3), "cfg": d.get("cfg", {}), "material": d.get("material")}

        def rotate():
            if "rotate" in d:
                s["R"] = euler(d["rotate"], self.ref) @ s["R"]

        def publish():
            self.partial[name] = s

        if "box" in d:
            g = d["box"]
            s["kind"] = "box"
            if "from" in g:
                a, b = self.vec(g["from"]), self.vec(g["to"])
                s.update(c=(a + b) / 2, half=abs(b - a) / 2)
                rotate()
            else:
                at = [k for k in BOX_AT if k in g]
                assert len(at) == 1 and "size" in g, \
                    f"{name}: box needs exactly one of from+to, min+size, center+size, bottom_center+size, top_center+size"
                assert at[0] == "center" or "rotate" not in d, f"{name}: only center+size boxes can rotate"
                s["half"] = self.vec(g["size"]) / 2
                rotate()
                publish()
                p, hz = self.vec(g[at[0]]), np.array([0.0, 0.0, s["half"][2]])
                s["c"] = {"center": p, "min": p + s["half"],
                          "bottom_center": p + hz,   # center of the -z face
                          "top_center": p - hz}[at[0]]  # center of the +z face
        elif "sphere" in d:
            g = d["sphere"]
            s.update(kind="sphere", r=self.num(g["diameter"]) / 2)
            publish()
            s["c"] = self.vec(g["center"])
        elif "ellipsoid" in d:
            g = d["ellipsoid"]
            s.update(kind="ellipsoid", half=self.vec(g["size"]) / 2)
            rotate()
            publish()
            s["c"] = self.vec(g["center"])
        elif "cylinder" in d or "capsule" in d:
            kind = "cylinder" if "cylinder" in d else "capsule"
            g = d[kind]
            s.update(kind=kind, r=self.num(g["diameter"]) / 2)
            if "from" in g:
                a, b = self.vec(g["from"]), self.vec(g["to"])
                s.update(c=(a + b) / 2, R=z_to(b - a), length=np.linalg.norm(b - a))
                rotate()
            else:
                s.update(R=z_to(axis_vec(g.get("axis", "z"), self.ref)), length=self.num(g["length"]))
                rotate()
                publish()
                s["c"] = self.vec(g["center"])
        elif "mesh" in d:
            import trimesh
            g = d["mesh"]
            m = trimesh.load(self.yaml_dir / g["file"], force="mesh")
            rotate()
            s.update(kind="mesh", c=self.vec(g.get("center", [0, 0, 0])),
                     verts=np.asarray(m.vertices) * TO_M[g["file_units"]] / TO_M[self.file_unit], faces=np.asarray(m.faces))
        else:
            raise ValueError(f"{self.name}: unknown shape type in {d}")
        return s

    def mirror(self, d):
        ((axis, at),) = d["plane"].items()
        i = "xyz".index(axis)
        F = np.eye(3)
        F[i, i] = -1  # reflection across the plane
        s = dict(self.shape(d["mirror"]))
        s["c"] = s["c"].copy()
        s["c"][i] = 2 * self.num(at) - s["c"][i]
        s["R"] = F @ s["R"] @ F
        if s["kind"] == "mesh":
            s["verts"], s["faces"] = s["verts"] @ F, s["faces"][:, ::-1]
        s["cfg"], s["material"] = d.get("cfg", s["cfg"]), d.get("material", s["material"])
        return s

    # sketches ----------------------------------------------------------------------
    def sketch(self, k):
        """Sketch frame in the link frame: origin o, in-plane U / V, face extents."""
        if k not in self.sketches:
            key = "#" + k
            assert key not in self.busy, f"{self.name}: circular reference through sketch {k!r}"
            self.busy.add(key)
            d = self.d["sketches"][k]
            if "shape" in d:
                face = "+" + d["face"] if len(d["face"]) == 1 else d["face"]
                s = self.shape(d["shape"])
                i, sign = "xyz".index(face[1]), (-1.0 if face[0] == "-" else 1.0)
                u, v = (np.array(x, float) for x in FACE_UV[face])
                if s["kind"] == "box":
                    half = s["half"]
                    iu, iv = int(np.flatnonzero(u)[0]), int(np.flatnonzero(v)[0])
                    ext = {"u": (-half[iu], half[iu]), "v": (-half[iv], half[iv])}
                elif s["kind"] == "cylinder" and i == 2:
                    half = np.array([s["r"], s["r"], s["length"] / 2])
                    ext = {"u": (-s["r"], s["r"]), "v": (-s["r"], s["r"])}
                else:
                    raise ValueError(f"{self.name}.{k}: {s['kind']} {d['shape']!r} has no flat {face} face")
                n = np.zeros(3)
                n[i] = sign
                K = dict(o=s["c"] + s["R"] @ (n * half[i]), U=s["R"] @ u, V=s["R"] @ v, ext=ext)
            elif "plane" in d:
                U, V, ax = PLANE_UV[d["plane"]]
                o = np.zeros(3)
                o[ax] = self.num(d.get("at", 0))
                K = dict(o=o, U=np.array(U, float), V=np.array(V, float), ext=None)
            else:
                raise ValueError(f"{self.name}.{k}: a sketch needs shape + face, or plane + at")
            self.sketches[k] = K
            self.busy.discard(key)
        return self.sketches[k]

    def sketch_point(self, k, name):
        """-> (u, v, p) with p in the link frame."""
        key = (k, "p", name)
        if key not in self.sk_items:
            assert key not in self.busy, f"{self.name}: circular reference through {k}.{name}"
            self.busy.add(key)
            K, d = self.sketch(k), self.d["sketches"][k]["points"][name]
            if isinstance(d, list):
                u, v = (self.num(x) for x in d)
            elif "from" in d:  # polar: angle from +u, distance
                au, av, _ = self.sketch_point(k, d["from"])
                ang, r = math.radians(self.num(d.get("angle", 0))), self.num(d.get("dist", 0))
                u, v = au + r * math.cos(ang), av + r * math.sin(ang)
            elif "line" in d:  # along a line, then square off it (+offset = left of the line)
                ln = self.sketch_line(k, d["line"])
                t = np.array([math.cos(math.radians(ln["angle"])), math.sin(math.radians(ln["angle"]))])
                along, off = self.num(d.get("along", 0)), self.num(d.get("offset", 0))
                u, v = ln["a"] + along * t + off * np.array([-t[1], t[0]])
            else:
                raise ValueError(f"{self.name}.{k}.{name}: a sketch point is [u, v], {{from, angle, dist}} or {{line, along, offset}}")
            self.sk_items[key] = (float(u), float(v), K["o"] + u * K["U"] + v * K["V"])
            self.busy.discard(key)
        return self.sk_items[key]

    def sketch_line(self, k, name):
        key = (k, "l", name)
        if key not in self.sk_items:
            d = self.d["sketches"][k]["lines"][name]
            au, av, _ = self.sketch_point(k, d["from"])
            bu, bv, _ = self.sketch_point(k, d["to"])
            self.sk_items[key] = dict(a=np.array([au, av]), b=np.array([bu, bv]), length=math.hypot(bu - au, bv - av),
                                      angle=math.degrees(math.atan2(bv - av, bu - au)))
        return self.sk_items[key]

    # datums ------------------------------------------------------------------------
    def point(self, p):
        """Anchor: a name from `points`, an inline [x, y, z], {center_of: shape} or {sketch_point: "sk.p"}."""
        if isinstance(p, str):
            p = self.d["points"][p]
        if isinstance(p, dict) and "sketch_point" in p:
            k, name = p["sketch_point"].split(".")
            return self.sketch_point(k, name)[2]
        if isinstance(p, dict):
            return self.shape(p["center_of"])["c"]
        return self.vec(p)

    def check(self):
        chk = self.d.get("check")
        if not chk:
            return
        boxes = [s["aabb"] for n, s in self.shapes.items() if n not in chk.get("ignore", [])]
        lo, hi = np.min([b[0] for b in boxes], 0), np.max([b[1] for b in boxes], 0)
        a, b = self.vec(chk["bbox"]["from"]), self.vec(chk["bbox"]["to"])
        want_lo, want_hi = np.minimum(a, b), np.maximum(a, b)
        tol = chk.get("tol", 1e-6)
        if not (np.allclose(lo, want_lo, rtol=0, atol=tol) and np.allclose(hi, want_hi, rtol=0, atol=tol)):
            raise ValueError(f"link '{self.name}': shapes span {lo} .. {hi}, drawing says {want_lo} .. {want_hi}")


# --- the whole assembly ------------------------------------------------------------------
@dataclass
class Built:
    body: dict = field(default_factory=dict)    # link name -> Newton body id (world = -1)
    joint: dict = field(default_factory=dict)   # joint name -> Newton joint id
    bands: list = field(default_factory=list)   # SI band specs, see Assembly.build


class Assembly:
    def __init__(self, spec, yaml_dir):
        assert spec["schema_version"] == 2, "only schema v2 is supported"
        assert "articulations" not in spec, "articulations are derived from the joint graph -- remove that section"
        assert spec["units"]["angle"] == "deg", "angles must be in degrees"
        self.spec = spec
        self.unit = spec["units"]["length"]
        self.M = TO_M[self.unit]  # file length unit -> meters
        self.materials = spec.get("materials") or {}
        self.default_cfg = (spec.get("defaults") or {}).get("cfg") or {}
        self.default_joint = (spec.get("defaults") or {}).get("joint") or {}
        self.joints = spec["joints"]
        self.spawn = (spec.get("scene") or {}).get("spawn") or {}
        for n in self.spawn:
            assert any(j["child"] == n and j["type"] == "free" for j in self.joints.values()), \
                f"scene.spawn['{n}']: only free-joint children get a spawn pose"
        # (a ref's first name is looked up in its own link first, then among the links)
        names = set(spec["links"])
        unjoined = {n for n in names if not any(j["child"] == n for j in self.joints.values())}
        assert not unjoined, f"links with no joint path to world: {unjoined}"
        # links first, then resolve: a ref may reach into any link (lazily; loops are errors)
        self.links = {n: Link(n, d, yaml_dir, self.unit, self) for n, d in spec["links"].items()}
        self.rest, self.busy = {"world": (np.zeros(3), np.eye(3))}, set()
        for L in self.links.values():
            L.resolve_all()
        for n in self.links:
            self.rest_pose(n)

    def anchor(self, link, p):
        if p is None:
            return np.zeros(3)
        return vec(p) if link == "world" else self.links[link].point(p)

    def rest_pose(self, name):
        """Link frame in the world (file units) at the rest pose: joints at `start`, free links at spawn."""
        if name in self.rest:
            return self.rest[name]
        assert name not in self.busy, f"circular reference: the position of link '{name}' depends on itself"
        self.busy.add(name)
        jname, j = next((k, jj) for k, jj in self.joints.items() if jj["child"] == name)
        kind = j["type"]
        start = num(j.get("start", 0))
        assert start == 0 or kind in ("revolute", "prismatic"), f"joint '{jname}': `start` needs a 1-dof joint"
        if kind == "free":
            sp = self.spawn.get(name, {})
            pose = (vec(sp.get("at", [0, 0, 0])), euler(sp.get("rotate", [0, 0, 0])))
        else:  # at joint value 0 the two anchors coincide; `start` moves the child along / about the axis
            p, R = self.rest_pose(j["parent"])
            ap, ac = self.anchor(j["parent"], j.get("anchor_parent")), self.anchor(name, j.get("anchor_child"))
            Rc = euler(j.get("child_rotate", [0, 0, 0]))
            a = axis_vec(j["axis"]) if "axis" in j else np.zeros(3)
            Rj = Rotation.from_rotvec(a * math.radians(start)).as_matrix() if kind == "revolute" else np.eye(3)
            slide = a * start if kind == "prismatic" else np.zeros(3)
            pose = (p + R @ (ap + slide - Rj @ Rc @ ac), R @ Rj @ Rc)
        self.rest[name] = pose
        self.busy.discard(name)
        return pose

    def cross_ref(self, frm, to, parts):
        """'<to>.<parts>' asked from link `frm`, measured in `frm`'s frame at the rest pose."""
        L = self.links[to]
        shapes, sketches = L.d.get("shapes") or {}, L.d.get("sketches") or {}
        n, rest = parts[0], parts[1:]
        (pf, Rf), (pt, Rt) = self.rest_pose(frm), self.rest_pose(to)
        R, p = Rf.T @ Rt, Rf.T @ (pt - pf)  # to's frame -> frm's frame
        if n in shapes:
            m = re.fullmatch(r"([xyz])_(min|mid|max|size)", rest[0]) if len(rest) == 1 else None
            if not m:
                return L.shape_ref(n, rest[0])  # diameter / length read the same from anywhere
            s = L.shape(n)
            lo, hi = bounds({**s, "c": p + R @ s["c"], "R": R @ s["R"]})
            i = "xyz".index(m[1])
            return float({"min": lo[i], "mid": (lo[i] + hi[i]) / 2, "max": hi[i], "size": hi[i] - lo[i]}[m[2]])
        if n in sketches:
            if len(rest) == 2 and rest[1] in ("x", "y", "z") and rest[0] in (sketches[n].get("points") or {}):
                return float((p + R @ L.sketch_point(n, rest[0])[2])["xyz".index(rest[1])])
            return L.ref(".".join(parts))  # u, v, face edges, line length / angle: the sketch's own
        raise KeyError(f"no shape or sketch {n!r} in link {to!r}")

    # --- Newton --------------------------------------------------------------------
    def build(self, builder):
        """Add every link, shape and joint (one articulation per tree rooted at world)
        and the ground plane to `builder`. Returns ids and SI band specs."""
        import warp as wp
        import newton

        M = self.M
        to_wp = lambda p, R: wp.transform(wp.vec3(*(p * M)), wp.quat(*Rotation.from_matrix(R).as_quat()))
        out = Built(body={"world": -1})
        uses_condim = any("condim" in {**self.materials.get(s.get("material"), {}), **(s.get("cfg") or {})}
                          for L in self.spec["links"].values() for s in (L.get("shapes") or {}).values())
        uses_passive = any(k in {**self.default_joint, **j} for j in self.joints.values()
                           for k in ("passive_stiffness", "passive_damping"))
        if uses_condim or uses_passive:
            newton.solvers.SolverMuJoCo.register_custom_attributes(builder)

        def add_shapes(body_id, link):
            for name, s in link.shapes.items():
                cfg = {**self.default_cfg, **self.materials.get(s["material"], {}), **s["cfg"]}
                for k in ("mu_rolling", "mu_torsional"):  # lengths: file units -> meters
                    if k in cfg:
                        cfg[k] = num(cfg[k]) * M
                extra = {"mujoco:condim": cfg.pop("condim")} if "condim" in cfg else None
                args = dict(body=body_id, xform=to_wp(s["c"], s["R"]), cfg=newton.ModelBuilder.ShapeConfig(**cfg),
                            label=f"{link.name}/{name}", custom_attributes=extra)
                if s["kind"] == "box":
                    hx, hy, hz = s["half"] * M
                    builder.add_shape_box(**args, hx=hx, hy=hy, hz=hz)
                elif s["kind"] == "sphere":
                    builder.add_shape_sphere(**args, radius=s["r"] * M)
                elif s["kind"] == "ellipsoid":
                    a, b, c = s["half"] * M
                    builder.add_shape_ellipsoid(**args, a=a, b=b, c=c)
                elif s["kind"] == "cylinder":
                    builder.add_shape_cylinder(**args, radius=s["r"] * M, half_height=s["length"] / 2 * M)
                elif s["kind"] == "capsule":  # Newton's half_height excludes the end caps
                    builder.add_shape_capsule(**args, radius=s["r"] * M, half_height=(s["length"] / 2 - s["r"]) * M)
                elif s["kind"] == "mesh":
                    builder.add_shape_mesh(**args, mesh=newton.Mesh(s["verts"] * M, s["faces"].flatten()))

        def add_subtree(jname):
            j = self.joints[jname]
            parent, child, kind = j["parent"], j["child"], j["type"]
            ap, ac = self.anchor(parent, j.get("anchor_parent")), self.anchor(child, j.get("anchor_child"))
            Rc = euler(j.get("child_rotate", [0, 0, 0]))
            start = num(j.get("start", 0))
            out.body[child] = builder.add_link(xform=to_wp(*self.rest_pose(child)), label=child)
            add_shapes(out.body[child], self.links[child])
            # remaining keys are Newton add_joint_* arguments; limits in deg (revolute) or length (prismatic).
            # defaults.joint fills in whatever a revolute / prismatic joint doesn't set itself.
            kw = {k: v for k, v in j.items()
                  if k not in ("type", "parent", "child", "anchor_parent", "anchor_child", "child_rotate", "start")}
            if kind in ("revolute", "prismatic"):
                kw = {**self.default_joint, **kw}
                if "target_ke" in kw and "target_pos" not in kw:
                    kw["target_pos"] = start  # a PD motor holds the start pose until told otherwise
            for k in ("limit_lower", "limit_upper", "target_pos"):
                if k in kw:
                    kw[k] = math.radians(num(kw[k])) if kind == "revolute" else num(kw[k]) * M
            if kind == "prismatic":  # gains in file units (force per length) -> N/m, N*s/m
                for k in ("target_ke", "target_kd", "limit_ke", "limit_kd", "passive_stiffness", "passive_damping"):
                    if k in kw:
                        kw[k] = num(kw[k]) * TO_N[self.spec["units"]["force"]] / M
            # passive spring / damper (revolute: N*m/rad, N*m*s/rad) -> MuJoCo custom attributes
            passive = {k: num(kw.pop(k)) for k in ("passive_stiffness", "passive_damping") if k in kw}
            if passive:
                kw["custom_attributes"] = {
                    **(kw.get("custom_attributes") or {}),
                    "mujoco:dof_passive_stiffness": passive.get("passive_stiffness", 0.0),
                    "mujoco:dof_passive_damping": passive.get("passive_damping", 0.0),
                    "mujoco:dof_springref": math.radians(start) if kind == "revolute" else start * M,
                }
            if "axis" in kw:  # parent_xform has no rotation, so parent-frame axis == joint-frame axis
                kw["axis"] = wp.vec3(*axis_vec(kw["axis"]))
            jid = getattr(builder, f"add_joint_{kind}")(
                parent=out.body[parent], child=out.body[child], label=jname,
                parent_xform=to_wp(ap, np.eye(3)), child_xform=to_wp(ac, Rc.T), **kw)
            out.joint[jname] = jid
            if start:
                builder.joint_q[builder.joint_q_start[jid]] = math.radians(start) if kind == "revolute" else start * M
            ids = [jid]
            for name, jj in self.joints.items():
                if jj["parent"] == child:
                    ids += add_subtree(name)
            return ids

        for name, j in self.joints.items():
            if j["parent"] == "world":
                builder.add_articulation(add_subtree(name), label=j["child"])

        if (self.spec.get("scene") or {}).get("ground_plane"):
            builder.add_ground_plane()

        # bands: hook points in each body's frame (meters), SI stiffness / damping
        bands = self.spec.get("bands") or {}
        if bands:
            F = TO_N[self.spec["units"]["force"]]
            for name, b in bands.items():
                ends = []
                for e in (b["a"], b["b"]):
                    p = self.anchor(e["link"], e["point"])
                    ends.append((out.body[e["link"]], p * M))
                out.bands.append(dict(name=name, body_a=ends[0][0], point_a=ends[0][1], body_b=ends[1][0], point_b=ends[1][1],
                                      rest_length=num(b["rest_length"]) * M, stiffness=num(b["stiffness"]) * F / M,
                                      damping=num(b.get("damping", 0)) * F / M))
        return out


# --- mirrored chains (`mirrors:`) ----------------------------------------------------------
def mirror_name(m, n, suffix="_copy"):
    """Rename pairs applied in order ({Left: Right}); `suffix` when nothing changed."""
    out = n
    for a, b in (m.get("rename") or {}).items():
        if a:
            out = out.replace(str(a), "" if b is None else str(b))
    return n + suffix if out == n else out


def chain_of(spec, source):
    """The source link and every link jointed below it, parents first."""
    out = [source]
    for ln in out:
        out += [j["child"] for j in spec["joints"].values()
                if j["parent"] == ln and j["type"] != "free" and j["child"] not in out]
    return out


def expand_mirror(spec, asm, name):
    """Mirror `name` as plain links / joints / spawn / bands (numbers, file units), from the
    mirror-free Assembly `asm`. Same math as the editor's src/model/mirror.js: reflect across
    the plane in the source's parent frame; every link frame in the copy is the conjugate of its
    source (p -> G p, R -> F R F), so link-frame coordinates just flip one axis."""
    m = spec["mirrors"][name]
    src = m["source"]
    assert src in spec["links"], f"mirror {name}: source link {src!r} not found"
    i = "xyz".index(m["plane"])
    root_jn, rj = next((n, j) for n, j in spec["joints"].items() if j["child"] == src)
    parent = "world" if rj["type"] == "free" else rj["parent"]
    at = num(m.get("at", 0)) if parent == "world" else asm.links[parent].num(m.get("at", 0))
    F = np.eye(3)
    F[i, i] = -1

    def G(v):  # reflect in the parent's frame
        v = np.array(v, float)
        v[i] = 2 * at - v[i]
        return v

    def angles(R):
        e = Rotation.from_matrix(R).as_euler("xyz", degrees=True)
        return [float(x) for x in e] if np.abs(e).max() > 1e-12 else None

    def point_in(ln, p):
        if ln == "world":
            return vec(p if p is not None else [0, 0, 0])
        return np.zeros(3) if p is None else asm.links[ln].point(p)

    chain = chain_of(spec, src)
    lname = {ln: mirror_name(m, ln) for ln in chain}
    pname = lambda p: mirror_name(m, p, "")  # noqa: E731
    flt = lambda v: [float(x) for x in v]  # noqa: E731
    out = dict(links={}, joints={}, spawn={}, bands={})

    for ln in chain:
        L, d = asm.links[ln], spec["links"][ln]
        shapes = {}
        for sn, s in L.shapes.items():
            assert s["kind"] != "mesh", f"mirror {name}: {ln}.{sn}: mesh shapes can't be mirrored"
            c, R, k = flt(F @ s["c"]), F @ s["R"] @ F, s["kind"]
            if k in ("box", "ellipsoid"):
                sd = {k: {"center": c, "size": flt(2 * s["half"])}}
                if angles(R):
                    sd["rotate"] = angles(R)
            elif k == "sphere":
                sd = {"sphere": {"center": c, "diameter": 2 * s["r"]}}
            else:  # cylinder / capsule: symmetric about their own axis
                sd = {k: {"center": c, "axis": flt(R[:, 2]), "length": s["length"], "diameter": 2 * s["r"]}}
            if s.get("material") is not None:
                sd["material"] = s["material"]
            if s.get("cfg"):
                sd["cfg"] = dict(s["cfg"])
            shapes[pname(sn)] = sd
        points = {pname(p): flt(F @ L.point(p)) for p in (d.get("points") or {})}
        out["links"][lname[ln]] = {"shapes": shapes, "points": points}

    for jn, j in spec["joints"].items():
        if j["child"] not in lname:
            continue
        root = j["child"] == src
        o = {k: v for k, v in j.items() if k not in ("anchor_parent", "anchor_child", "axis", "child_rotate")}
        o["parent"] = j["parent"] if root else lname[j["parent"]]
        o["child"] = lname[j["child"]]
        if j["type"] == "free":
            sp = (spec.get("scene") or {}).get("spawn", {}).get(j["child"], {})
            o_sp = {"at": flt(G(vec(sp.get("at", [0, 0, 0]))))}
            e = angles(F @ euler(sp.get("rotate", [0, 0, 0])) @ F)
            if e:
                o_sp["rotate"] = e
            out["spawn"][o["child"]] = o_sp
        else:
            ap = j.get("anchor_parent")
            if not root and isinstance(ap, str):
                o["anchor_parent"] = pname(ap)
            elif root:
                o["anchor_parent"] = flt(G(point_in(j["parent"], ap)))
            elif ap is not None:
                o["anchor_parent"] = flt(F @ point_in(j["parent"], ap))
            ac = j.get("anchor_child")
            if ac is not None:
                o["anchor_child"] = pname(ac) if isinstance(ac, str) else flt(F @ point_in(j["child"], ac))
            if "axis" in j:
                a = F @ axis_vec(j["axis"])
                o["axis"] = flt(a if j["type"] == "prismatic" else -a)  # revolute: same value = mirror-image motion
            if "child_rotate" in j:
                e = angles(F @ euler(j["child_rotate"]) @ F)
                if e:
                    o["child_rotate"] = e
        out["joints"][mirror_name(m, jn)] = o

    for bn, b in (spec.get("bands") or {}).items():
        if b["a"]["link"] not in lname and b["b"]["link"] not in lname:
            continue

        def end(e):
            if e["link"] in lname:
                p = e["point"]
                return {"link": lname[e["link"]], "point": pname(p) if isinstance(p, str) else flt(F @ point_in(e["link"], p))}
            if e["link"] == parent:
                return {"link": e["link"], "point": flt(G(point_in(e["link"], e["point"])))}
            return None

        a, bb = end(b["a"]), end(b["b"])
        if a and bb:
            out["bands"][mirror_name(m, bn)] = {**b, "a": a, "b": bb}
    return out


def load_assembly(path):
    """Read and fully resolve an assembly YAML (hard-errors on anything the editor would flag).
    Mirrors (`mirrors:`) are expanded into ordinary links / joints first."""
    path = Path(path)
    spec = yaml.safe_load(path.read_text())
    mirrors = spec.pop("mirrors", None) or {}
    if mirrors:
        base = Assembly(copy.deepcopy(spec), path.parent)
        spec["mirrors"] = mirrors
        added = [expand_mirror(spec, base, n) for n in mirrors]
        del spec["mirrors"]
        for ex in added:
            for k in ("links", "joints", "bands"):
                clash = set(ex[k]) & set(spec.get(k) or {})
                assert not clash, f"mirrors: {sorted(clash)} already exist -- change the mirror's rename"
                spec[k] = {**(spec.get(k) or {}), **ex[k]}
            if ex["spawn"]:
                spec.setdefault("scene", {}).setdefault("spawn", {}).update(ex["spawn"])
    return Assembly(spec, path.parent)
