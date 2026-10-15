// Mouse interaction in the 3-D view: picking, the move/rotate/size gizmo, and the
// click-click tools (align faces, add point, add band).

import * as THREE from 'three';
import { store, uniqueName, topNames, dependents } from '../model/doc.js';
import { kindOf, toLinkFrame } from '../model/resolve.js';
import {
  translateShape, translatePoint, resizeShape, rotateShape, alignShape, moveSpawn, rotateSpawn, snapTo,
} from '../model/ops.js';
import { formatLen } from '../model/expr.js';
import { mulMV, transpose } from '../model/math3.js';
import { ui, status, tryEdit } from '../ui/uistate.js';
import { poseMatrix, keyOf } from './meshes.js';
import { setupSketchTools, SKETCH_HINTS } from './sketchtools.js';

const HINTS = {
  ...SKETCH_HINTS,
  align1: 'Align: click the face of the selected shape to move  (Shift = its center)   Esc cancels',
  align2: 'Align: click the face to line it up with, on any other shape  (Shift = center)',
  point: 'Add point: click a shape surface  (Shift = point at that shape\'s center)   Esc cancels',
  band1: 'Add band: click the first point (yellow dot)   Esc cancels',
  band2: 'Add band: click the second point',
};

export function setupTools(view, getBuilt) {
  const { renderer, camera, gizmo, proxy } = view;
  const dom = renderer.domElement;
  const ray = new THREE.Raycaster();
  ray.params.Line.threshold = 0.15;
  let down = null;
  let drag = null; // state captured at the start of a gizmo drag
  const sk = setupSketchTools(view);

  // --- picking ---------------------------------------------------------------
  function hitAt(ev) {
    const rect = dom.getBoundingClientRect();
    const ndc = new THREE.Vector2(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    ray.params.Line.threshold = camera.position.distanceTo(view.orbit.target) * 0.01;
    ray.params.Points.threshold = camera.position.distanceTo(view.orbit.target) * 0.012; // sketch points
    const hits = ray.intersectObjects(getBuilt().pickables, false);
    // markers (points, joints) and lines win over the solids they sit on (shapes, mirror copies)
    const solid = (h) => h.object.userData.solid || h.object.userData.pick.type === 'shape';
    const marker = hits.find((h) => !solid(h));
    return marker && (!hits[0] || solid(hits[0])) ? marker : hits[0];
  }

  /** Which face of a shape a hit landed on, as seen in `link`'s frame (default: its own): {axis, face}. */
  function faceOf(hit, shift, link = hit.object.userData.pick.link) {
    const n = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
    const nl = mulMV(transpose(store.resolved.poses[link].R), [n.x, n.y, n.z]);
    const i = [0, 1, 2].reduce((b, k) => (Math.abs(nl[k]) > Math.abs(nl[b]) ? k : b), 0);
    return { axis: 'xyz'[i], face: shift ? 'mid' : nl[i] > 0 ? 'max' : 'min', sign: Math.sign(nl[i]) };
  }

  dom.addEventListener('pointerdown', (ev) => { down = { x: ev.clientX, y: ev.clientY, button: ev.button }; });
  dom.addEventListener('pointerup', (ev) => {
    if (!down || down.button !== 0) return;
    const moved = Math.hypot(ev.clientX - down.x, ev.clientY - down.y) > 4;
    down = null;
    if (moved || gizmo.dragging || gizmo.axis) return;
    onClick(hitAt(ev), ev);
  });

  function onClick(hit, ev) {
    if ((ui.sketch || ui.tool === 'sketchFace') && sk.onClick(ev, hit)) return;
    const pick = hit?.object.userData.pick;
    switch (ui.tool) {
      case 'align1': return alignFirst(hit, pick, ev.shiftKey);
      case 'align2': return alignSecond(hit, pick, ev.shiftKey);
      case 'point': return addPointAt(hit, pick, ev.shiftKey);
      case 'band1':
      case 'band2': return bandPick(pick);
      default: store.select(pick || null);
    }
  }

  // --- align -----------------------------------------------------------------
  function alignFirst(hit, pick, shift) {
    const sel = store.selection;
    if (pick?.type !== 'shape') return status('click a face of a shape', 'err');
    if (sel?.type !== 'shape' || sel.link !== pick.link || sel.name !== pick.name) {
      store.select(pick); // clicking another shape just retargets the tool
    }
    if (kindOf(store.shapeDef(pick.link, pick.name)) === 'mirror') return status('a mirror follows its source -- align the source', 'err');
    ui.set({ tool: 'align2', toolData: { ...pick, ...faceOf(hit, shift) } });
  }

  function alignSecond(hit, pick, shift) {
    const a = ui.toolData;
    if (pick?.type !== 'shape') return status('click a face of a shape', 'err');
    if (pick.link === a.link && pick.name === a.name) return status('pick a different shape', 'err');
    const f = faceOf(hit, shift, a.link); // the target's face, seen in the moving shape's frame
    let face = f.face;
    if (f.axis !== a.axis && !shift) {
      return status(`pick a face square to ${a.axis} (the first face was ${a.axis}_${a.face})`, 'err');
    }
    if (shift) face = 'mid';
    const L = store.resolved.links[a.link];
    const target = pick.link === a.link ? pick.name : `${pick.link}.${pick.name}`; // cross-link ref
    if (pick.link === a.link && dependents(store.doc, a.link, a.name).includes(target)) {
      return status(`"${target}" already depends on "${a.name}" -- that would be circular`, 'err');
    }
    const hadErr = !!L.shapes[a.name].error;
    let ok = tryEdit((doc) => {
      doc.links[a.link].shapes[a.name] = alignShape(doc.links[a.link].shapes[a.name], L.shapes[a.name], a.axis, a.face, target, null, face, L.ref);
    });
    // loops through other links only show up once resolved: if the align broke the shape, undo it
    const err = ok && store.resolved.links[a.link].shapes[a.name].error;
    if (err && !hadErr) { store.undo(); ok = false; status(`can't align to ${target}: it depends on ${a.name} (that would be a loop)`, 'err'); }
    if (ok) status(`${a.name}.${a.axis}_${a.face} -> ${target}.${a.axis}_${face}`, 'ok');
    ui.set({ tool: 'select', toolData: null });
  }

  // --- add point -------------------------------------------------------------
  function addPointAt(hit, pick, shift) {
    if (pick?.type !== 'shape') return status('click on a shape', 'err');
    const { link } = pick;
    const L = store.doc.links[link];
    const taken = Object.keys(L.points || {});
    let i = 1;
    while (taken.includes(`p${i}`)) i++;
    const name = shift ? uniqueName(`${pick.name}_center`, taken) : `p${i}`;
    const local = toLinkFrame(store.resolved.poses[link], [hit.point.x, hit.point.y, hit.point.z]);
    const value = shift ? { center_of: pick.name } : local.map((x) => formatLen(snapTo(x, ui.snap)));
    if (tryEdit((doc) => { doc.links[link].points ||= {}; doc.links[link].points[name] = value; })) {
      store.select({ type: 'point', link, name });
    }
    ui.set({ tool: 'select', toolData: null });
  }

  // --- add band --------------------------------------------------------------
  function bandPick(pick) {
    if (pick?.type !== 'point') return status('click a point (yellow dot) -- add points first with P', 'err');
    if (ui.tool === 'band1') return ui.set({ tool: 'band2', toolData: pick });
    const a = ui.toolData;
    if (a.link === pick.link) return status('both ends are on the same link -- pick a point on another link', 'err');
    const name = uniqueName('band', topNames(store.doc));
    const r = store.resolved;
    const pa = r.links[a.link].points[a.name].p, pb = r.links[pick.link].points[pick.name].p;
    const wa = new THREE.Vector3(...pa).applyMatrix4(poseMatrix(r.poses[a.link].p, r.poses[a.link].R));
    const wb = new THREE.Vector3(...pb).applyMatrix4(poseMatrix(r.poses[pick.link].p, r.poses[pick.link].R));
    if (tryEdit((doc) => {
      doc.units.force ||= doc.units.length === 'in' ? 'lbf' : 'N';
      doc.bands ||= {};
      doc.bands[name] = {
        a: { link: a.link, point: a.name }, b: { link: pick.link, point: pick.name },
        rest_length: formatLen(snapTo(wa.distanceTo(wb), ui.snap)), stiffness: 1,
      };
    })) store.select({ type: 'band', name });
    ui.set({ tool: 'select', toolData: null });
  }

  // --- gizmo -------------------------------------------------------------------
  /** What the gizmo would edit for the current selection, or null. */
  function gizmoTarget() {
    const sel = store.selection, doc = store.doc, r = store.resolved;
    if (!sel) return null;
    if (sel.type === 'shape') {
      const s = r.links[sel.link]?.shapes[sel.name];
      if (!s || s.error || kindOf(doc.links[sel.link].shapes[sel.name]) === 'mirror') return null;
      return { kind: 'shape', pose: r.poses[sel.link], local: s.c };
    }
    if (sel.type === 'point') {
      const p = r.links[sel.link]?.points[sel.name];
      if (!p || p.error || !Array.isArray(doc.links[sel.link].points[sel.name])) return null;
      return { kind: 'point', pose: r.poses[sel.link], local: p.p };
    }
    if (sel.type === 'skpoint') {
      const K = r.links[sel.link]?.sketches[sel.sketch], P = K?.points?.[sel.name];
      if (!P || P.error || !Array.isArray(doc.links[sel.link].sketches[sel.sketch].points[sel.name])) return null;
      // gizmo axes = the sketch's u, v (and its normal, hidden)
      const F = [0, 1, 2].map((i) => [K.U[i], K.V[i], K.N[i]]);
      const R = r.poses[sel.link].R;
      const RF = R.map((row) => [0, 1, 2].map((j) => row[0] * F[0][j] + row[1] * F[1][j] + row[2] * F[2][j]));
      return { kind: 'skpoint', pose: r.poses[sel.link], local: P.p, frame: RF, K };
    }
    if (sel.type === 'link') {
      const free = Object.values(doc.joints || {}).some((j) => j?.child === sel.name && j.type === 'free');
      if (!free) return null;
      return { kind: 'spawn', pose: { p: [0, 0, 0], R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] }, local: r.poses[sel.name].p, rot: r.poses[sel.name].R };
    }
    return null;
  }

  /** Put the proxy on the selection and show / hide the gizmo. */
  function attach() {
    if (gizmo.dragging) return;
    const t = gizmoTarget();
    if (!t || ui.tool !== 'select') { gizmo.detach(); return; }
    const M = poseMatrix(t.pose.p, t.pose.R);
    proxy.position.set(...t.local).applyMatrix4(M);
    proxy.quaternion.setFromRotationMatrix(t.frame ? poseMatrix([0, 0, 0], t.frame) : M);
    proxy.scale.set(1, 1, 1);
    proxy.updateMatrixWorld();
    gizmo.showZ = t.kind !== 'skpoint'; // sketch points stay on their plane
    gizmo.setMode(t.kind === 'shape' ? ui.gizmo : t.kind === 'skpoint' || ui.gizmo === 'scale' ? 'translate' : ui.gizmo);
    gizmo.setSpace('local');
    gizmo.setRotationSnap(ui.rotSnap ? THREE.MathUtils.degToRad(ui.rotSnap) : null);
    gizmo.setTranslationSnap(null); // we snap the delta ourselves
    gizmo.setScaleSnap(null);
    gizmo.attach(proxy);
  }

  gizmo.addEventListener('mouseDown', () => {
    const t = gizmoTarget();
    if (!t) return;
    const sel = store.selection;
    drag = {
      t, sel, id: `drag-${Date.now()}`,
      pos: proxy.position.clone(), quat: proxy.quaternion.clone(),
      def: sel.type === 'shape' ? JSON.parse(JSON.stringify(store.shapeDef(sel.link, sel.name)))
        : sel.type === 'point' ? [...store.doc.links[sel.link].points[sel.name]]
          : sel.type === 'skpoint' ? [...store.doc.links[sel.link].sketches[sel.sketch].points[sel.name]]
            : JSON.parse(JSON.stringify(store.doc.scene?.spawn?.[sel.name] || {})),
      L: sel.link ? store.resolved.links[sel.link] : null, // resolver frozen at drag start: refs evaluate consistently
    };
  });

  gizmo.addEventListener('objectChange', () => {
    if (!drag) return;
    const { t, sel, L } = drag;
    const RT = transpose(t.pose.R);
    const mode = gizmo.getMode();
    try {
      let apply;
      if (mode === 'translate') {
        const dw = proxy.position.clone().sub(drag.pos);
        const d = mulMV(RT, [dw.x, dw.y, dw.z]).map((x) => snapTo(x, ui.snap));
        if (sel.type === 'skpoint') {
          const dl = mulMV(RT, [dw.x, dw.y, dw.z]), K = t.K;
          const duv = [K.U, K.V].map((A) => snapTo(dl[0] * A[0] + dl[1] * A[1] + dl[2] * A[2], ui.snap));
          apply = (doc) => { doc.links[sel.link].sketches[sel.sketch].points[sel.name] = translatePoint(drag.def, duv, L.ref); };
        } else if (sel.type === 'shape') apply = (doc) => { doc.links[sel.link].shapes[sel.name] = translateShape(drag.def, d, L.ref); };
        else if (sel.type === 'point') apply = (doc) => { doc.links[sel.link].points[sel.name] = translatePoint(drag.def, d, L.ref); };
        else apply = (doc) => { doc.scene.spawn ||= {}; doc.scene.spawn[sel.name] = moveSpawn(drag.def, d); };
      } else if (mode === 'rotate') {
        // rotation delta, expressed in the link frame (proxy started aligned with it)
        const dq = drag.quat.clone().invert().multiply(proxy.quaternion);
        const m = new THREE.Matrix4().makeRotationFromQuaternion(dq).elements; // column-major
        const Rd = [[m[0], m[4], m[8]], [m[1], m[5], m[9]], [m[2], m[6], m[10]]];
        if (sel.type === 'shape') apply = (doc) => { doc.links[sel.link].shapes[sel.name] = rotateShape(drag.def, Rd, L.shapes[sel.name]); };
        else if (sel.type === 'link') apply = (doc) => { doc.scene.spawn ||= {}; doc.scene.spawn[sel.name] = rotateSpawn(drag.def, Rd); };
        else return;
      } else if (mode === 'scale' && sel.type === 'shape') {
        const f = [proxy.scale.x, proxy.scale.y, proxy.scale.z];
        apply = (doc) => { doc.links[sel.link].shapes[sel.name] = resizeShape(drag.def, f, L.shapes[sel.name], L.ref, ui.snap); };
      }
      if (apply) store.edit(apply, { merge: drag.id });
    } catch (e) {
      status(e.message, 'err');
    }
  });

  gizmo.addEventListener('mouseUp', () => {
    drag = null;
    store.endMerge();
    setTimeout(attach, 0);
  });

  // --- tool state --------------------------------------------------------------
  function startTool(tool) {
    if (tool === 'sketchFace' || tool.startsWith('sk-')) return sk.startTool(tool);
    if (tool === 'align1') {
      const s = store.selection;
      if (s?.type !== 'shape') return status('select a shape first, then press A', 'err');
    }
    ui.set({ tool, toolData: null });
  }

  ui.subscribe(() => {
    const hint = document.getElementById('hint');
    hint.textContent = HINTS[ui.tool] || '';
    hint.classList.toggle('show', !!HINTS[ui.tool]);
    dom.style.cursor = ui.tool === 'select' ? '' : 'crosshair';
    attach();
  });

  return { attach, startTool, keyOf, sketch: sk };
}
