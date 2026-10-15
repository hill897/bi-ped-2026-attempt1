# Prim Assembly Editor
#### 10/12/2026

A local-only three.js editor for building robot assemblies out of primitive shapes and saving them as
schema-v2 assembly YAML (see `../00_Build_Files/assembly_template.yaml`). It writes the teeter-totter
format plus a few extensions (ellipsoids, sketches, more refs). The Python loader that reads all of it is
`../02_Python_Files/m01_assembly_loader.py`.

## Run it

Needs Node.js (v22 is installed on this PC). The first time, from this folder:

```
npm install
```

Then, every time:

```
npm run dev
```

That opens http://127.0.0.1:5173 in your browser. The server only listens on this machine. **Open / Save**
work on `.yaml` files in `../00_Build_Files`, and every overwrite keeps the previous version in `.backups/`.
Save never writes over `assembly_template.yaml` (that would strip its comments); it asks for a new name.
**Import…** reads a YAML from anywhere (another project, for example); Save then writes a copy into 00_Build_Files.
Unsaved work is also kept in the browser, and you're offered it back after a crash or a closed tab.

`npm test` runs the model tests: expressions, the resolver against the teeter-totter file, sketches,
dimensions, YAML round trip, and the editing operations. `tests/fixtures/sketch_demo.yaml` uses every
feature, and the editor and the Python loader resolve it to the same numbers.

## How it maps to the YAML

| In the editor | In the file |
|---|---|
| Box / Sphere / Cylinder / Capsule / Ellipsoid buttons | `links.<link>.shapes.<name>` |
| Points (P, or "Add center point") | `links.<link>.points` (`[x, y, z]`, `{center_of: shape}` or `{sketch_point: sk.p}`) |
| Sketches (K, then click a face; or "Sketch on XY" on a link) | `links.<link>.sketches.<name>` |
| Links (+ Link) | `links.<name>`; a new link gets a free joint and a `scene.spawn` |
| Link color (link inspector, **auto** = palette) | `links.<name>.color: "#ff40c0"`, editor-only (loaders ignore it) |
| Joints (Joint, or "Attach to" on a link) | `joints.<name>` with anchors, axis, limits, … |
| Bands (B, then click two points) | `bands.<name>` |
| Check (on a link) | `check.bbox` / `ignore` / `tol`, with a live pass / fail badge |
| Mirrors (**Mirror chain…** on a link, or + mirror) | `mirrors.<name>`: a live grey mirror image of a chain of links |

Everything is in the file's units (inches by default) and degrees, in Newton's Z-up frame. Fields
accept the same values the loader does: `3`, `"3/4"`, `"12-5/8"`, `"flat_base.x_max - 3/4"`.

A box's **Form** picks how it's placed: `from + to` (corners), `min + size`, `center + size`,
`center bottom + size` (`bottom_center`, the middle of its -z face) or `center top + size` (`top_center`).
Only `center + size` boxes rotate. Renaming a shape, sketch or link rewrites every ref to it, including
refs from other links and inside joint anchors and band points.

### References / Joints (the column next to the inspector)
Two tabs. **Joints** has a preview slider (and a number box) for every revolute / prismatic joint, a ↺
per joint and **Reset all**. Previews are view-only; a joint's **Use as start** (inspector) saves one.
Mirror copies are listed under it and follow their source joint.

**References** lists every value a field can refer to, grouped **link ▸ shape / sketch**:
- each shape's `x_min x_mid x_max x_size` (y and z too), plus `diameter` and `length`
- each sketch's face edges (`u_min` … `v_max`), its points (`u v x y z`) and its lines (`length`, `angle`)

To use it:
1. Click into any number field in the inspector.
2. Click a value in the panel. Its ref (`plate.x_max`) goes in at the cursor. A field that holds only a
   number is replaced.
3. Type the rest (`+ 1/2`) and press Enter.

Each shape is a grid: columns x / y / z, rows min / mid / max / size, then diameter / length. **Values** shows the numbers on the chips (off by default; the tooltip always has them). **Collapse all** folds every group.
**Alt+click** inserts the number instead of the ref. On a sketch point, the **xyz** chip fills a whole
[x, y, z] field at once, which puts a shape's center right on that point. Hovering a value highlights
it in the 3-D view. Groups collapse, and the filter box finds things by name (`x_max`, `hole`).
Values from other links are inserted with the link name in front, and they're shown already measured
in the frame of the field you're editing. That's the value the ref will give.

### Joint frames in the view
Select a link (or a joint) to see the joint that places it:
- hollow square = the **parent's origin**, solid square = the **child's (this link's) origin**
- ring = **anchor_parent**, dot = **anchor_child**, each with a dashed line back to its own origin

At the joint's rest pose the anchors meet, so the dot sits in the ring. Markers on the same spot share one
symbol and one label.

### Mirrors (the other leg for free)
Select the first link of a chain (the hip) and click **Mirror chain…**. You get a grey, see-through mirror
image of that link and every link jointed below it, stored as a few lines in the file:

```yaml
mirrors:
  right_leg:
    source: L01_Left_Hip          # this link + everything jointed below it
    plane: y                      # flip y ...
    at: "S00_Main_Torso.y_mid"    # ... about this value, in the parent's (torso's) frame
    rename: {Left: Right, left: right}
```

- It's **live**: edit the left leg and the right one follows. The Python loader builds the copy, so
  nothing is duplicated in the file.
- Names go through the find → replace pairs. A link or joint whose name doesn't change gets `_copy`.
- Joint limits and `start` carry over, and the copy's joint axes are mirrored too. The same joint value moves
  the copy as a mirror image, and previewing a source joint moves its copy.
- Clicking the copy selects the mirror. **Apply** turns it into ordinary links / shapes / joints (plain
  numbers) when you want to edit it on its own. Nothing can refer to a copy until then.

### Cross-link references
`<link>.<ref>` reaches into another link: `pelvis.hip_plate.z_min`, `pelvis.hips.l_hole.x`.
- The value is **measured in the frame of the link you're writing in**, with the assembly at its rest
  pose (joints at `start`, free links at their spawn). So `leg.thigh.center.z =
  "pelvis.hip_plate.z_min - thigh.length / 2"` hangs the thigh right under the plate, wherever the
  two links sit. Moving the preview slider doesn't change it.
- `x_min`, `x_size` and the rest are measured along *your* link's axes. Sizes (`diameter`,
  `length`) and a sketch's `u` / `v` read the same from any link.
- A ref's first name is looked up in its own link first, then among the links. A shape named after a
  *different* link would hide that link, and the Problems panel warns about it.
- Loops are reported, and the editor undoes an Align that would create one. A loop can also run through
  joints: a joint anchor can't depend on the link it positions.
- **Align (A)** works across links too.

### Sketches (Inventor-style)
1. Press **K** (or click **Sketch**) and click a flat face: any box face, or a cylinder end. On a link,
   **Sketch on XY / XZ / YZ** draws on a link plane instead. The view turns to look straight at it.
2. **P** places points; they snap to the grid.
3. **L** draws lines between points. It snaps to existing points and chains until you press Esc.
4. **D** dimensions:
   - Click a point, then what to measure from: a face edge, a center line, another point
     (then choose ↔ / ↕ / both) or a line (along + offset). Type the distance, then press Enter.
   - Click a line instead to dimension its length and angle.
   - Click any blue dimension label to change its value.
5. **Esc** stops the current tool. A second Esc finishes the sketch.

Points and lines are reference geometry: they're saved in the file, but they aren't physics shapes.
Use them through refs, e.g. a cylinder `from: ["top.h1.x", "top.h1.y", "top.h1.z"]`, or through
**Make link point** for joint anchors and band hooks. Dimensions are "driving": each one is
`<reference> + <distance>` on a point's coordinate. There's no constraint solver, so what you see is
exactly what's in the YAML.

### Constraints = shape refs
- **Align (A):** select a shape, press A, click one of its faces, then click a face on another shape
  (in any link). That face is now flush with the target, written as refs, e.g.
  `from.z = "plate.z_max"`, `to.z = "plate.z_max + 3/4"`. Hold Shift on a click to use the center
  (`_mid`) instead of a face.
- **🔗 menu** under any number: link that coordinate to `<shape>.<axis>_<face>`. The current value is
  kept as an offset.
- **Dragging a referenced axis** keeps the ref and changes the offset:
  `"plate.z_max"` becomes `"plate.z_max + 1-1/2"`.
- Refs can reach any link. Put the link name in front: `pelvis.hip_plate.z_min`. See "Cross-link
  references" below. Loops (A needs B needs A) are refused.
- A few operations can't keep refs and fall back to plain numbers. The editor says so when it happens:
  - rotating a from/to box (it becomes `center + size` + `rotate`)
  - moving a shape to another link
  - "Freeze to numbers"

### Gizmo
**W** move, **E** rotate, **R** size, in the link's frame, snapping to the Snap step (1/16" by default) and
15° steps. A from/to box grows toward `to`, so its `from` corner (often the referenced one) stays put.
Select a free-joint link to drag its spawn pose. The joint preview sliders (Joints tab, or a joint's
inspector) pose joints without saving anything; "Use as start" writes `start`.

### Problems panel
The panel shows the loader's hard errors before the loader sees them: bad refs and cycles, a `check.bbox`
mismatch, spawn on a non-free link, links with no joint path to world, a band without
`units.force`, and so on. Click a row to jump to the culprit.

## Loading it in Python

`../02_Python_Files/m01_assembly_loader.py` reads everything the editor writes: schema v2, ellipsoids
(`add_shape_ellipsoid`), the extra refs, sketches, `sketch_point` datums, the extra box forms and
`mirrors` (expanded into ordinary links first). It builds the Newton model:

```python
from m01_assembly_loader import load_assembly
asm = load_assembly("../00_Build_Files/biped.yaml")
built = asm.build(builder)          # built.body / built.joint ids, built.bands in SI units
```

The teeter-totter loader in project 21 doesn't understand the extensions. Use this one for new files.

## Code map

```
vite.config.js        dev server (127.0.0.1) + the /api file endpoints
src/model/            no three.js in here -- runs under node --test
  expr.js             number / expression parser and the fraction formatter
  resolve.js          port of the Python loader: shapes, sketches, points, check, joint poses, bands
  sketch.js           dimension operations (driving dims, no solver)
  ops.js              move / rotate / resize / align / convert, keeping refs where possible
  yamlio.js           load, and a writer that matches the hand-written style
  mirror.js           mirrored chains: expand (live copy) and apply
  doc.js              the store: doc, undo / redo, selection, renames, validation
src/view/             three.js: viewport, meshes, picking + gizmo + click tools,
                      sketchview.js / sketchtools.js for sketch mode
src/ui/               toolbar, tree, inspector, side pane tabs (sidepane.js: refs.js + joints.js),
                      actions (file I/O, add / delete)
tests/                node:test, with a copy of teeter_totter.yaml as the fixture
```

Not supported yet: drawing `mesh:` shapes (they're kept and saved, but not shown), and editing comments
(the editor writes a clean file; keep notes in `source:`).
