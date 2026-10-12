# Prim Assembly Editor
#### 10/12/2026

A local-only three.js editor for building robot assemblies out of primitive shapes and saving them as
schema-v2 assembly YAML (see `../00_Build_Files/assembly_template.yaml`), the same format the
teeter-totter loader (`21_Teeter_Toter_project/.../f01_teeter_totter_sim.py`) reads.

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

`npm test` runs the model tests: expressions, the resolver against the teeter-totter file, YAML round
trip, and the editing operations.

## How it maps to the YAML

| In the editor | In the file |
|---|---|
| Box / Sphere / Cylinder / Capsule / Ellipsoid buttons | `links.<link>.shapes.<name>` |
| Points (P, or "Add center point") | `links.<link>.points` (`[x, y, z]` or `{center_of: shape}`) |
| Links (+ Link) | `links.<name>`; a new link gets a free joint and a `scene.spawn` |
| Joints (Joint, or "Attach to" on a link) | `joints.<name>` with anchors, axis, limits, … |
| Bands (B, then click two points) | `bands.<name>` |
| Check (on a link) | `check.bbox` / `ignore` / `tol`, with a live pass / fail badge |

Everything is in the file's units (inches by default) and degrees, in Newton's Z-up frame. Fields
accept the same values the loader does: `3`, `"3/4"`, `"12-5/8"`, `"flat_base.x_max - 3/4"`.

### Constraints = shape refs
- **Align (A):** select a shape, press A, click one of its faces, then click a face on another shape
  in the same link. That face is now flush with the target, written as refs, e.g.
  `from.z = "plate.z_max"`, `to.z = "plate.z_max + 3/4"`. Hold Shift on a click to use the center
  (`_mid`) instead of a face.
- **🔗 menu** under any number: link that coordinate to `<shape>.<axis>_<face>`. The current value is
  kept as an offset.
- **Dragging a referenced axis** keeps the ref and changes the offset:
  `"plate.z_max"` becomes `"plate.z_max + 1-1/2"`.
- Refs only reach shapes in the same link (a schema rule), and cycles are refused.
- A few operations can't keep refs and fall back to plain numbers. The editor says so when it happens:
  - rotating a from/to box (it becomes `center + size` + `rotate`)
  - moving a shape to another link
  - "Freeze to numbers"

### Gizmo
**W** move, **E** rotate, **R** size, in the link's frame, snapping to the Snap step (1/16" by default) and
15° steps. A from/to box grows toward `to`, so its `from` corner (often the referenced one) stays put.
Select a free-joint link to drag its spawn pose. The joint preview slider poses a joint without
saving anything; "Use as start" writes `start`.

### Problems panel
The panel shows the loader's hard errors before the loader sees them: bad refs and cycles, a `check.bbox`
mismatch, spawn on a non-free link, links with no joint path to world, a band without
`units.force`, and so on. Click a row to jump to the culprit.

## Ellipsoid (editor extension to schema v2)

`ellipsoid: {center: [x, y, z], size: [dx, dy, dz]}`. Size is the full diameters along the shape's own
axes, with optional `rotate`. The teeter-totter loader doesn't know it yet. To support it, add these
three pieces to your Python loader (check `add_shape_ellipsoid`'s argument names against your Newton
version):

```python
# Link.make
elif "ellipsoid" in d:
    g = d["ellipsoid"]
    s.update(kind="ellipsoid", c=self.vec(g["center"]), half=self.vec(g["size"]) / 2)

# bounds()
elif kind == "ellipsoid":
    e = np.sqrt(((R * s["half"]) ** 2).sum(1))

# add_shapes()
elif s["kind"] == "ellipsoid":
    a, b, c = s["half"] * M
    builder.add_shape_ellipsoid(**args, a=a, b=b, c=c)
```

## Code map

```
vite.config.js        dev server (127.0.0.1) + the /api file endpoints
src/model/            no three.js in here -- runs under node --test
  expr.js             number / expression parser and the fraction formatter
  resolve.js          port of the Python loader: shapes, points, check, joint poses, bands
  ops.js              move / rotate / resize / align / convert, keeping refs where possible
  yamlio.js           load, and a writer that matches the hand-written style
  doc.js              the store: doc, undo / redo, selection, renames, validation
src/view/             three.js: viewport, meshes, picking + gizmo + click tools
src/ui/               toolbar, tree, inspector, actions (file I/O, add / delete)
tests/                node:test, with a copy of teeter_totter.yaml as the fixture
```

Not supported yet: drawing `mesh:` shapes (they're kept and saved, but not shown), and editing comments
(the editor writes a clean file; keep notes in `source:`).
