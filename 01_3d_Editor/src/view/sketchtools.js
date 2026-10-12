// Sketch mode: look straight at a face or link plane, place points and lines on
// it, and pin them down with dimensions. Picking is done in screen space (pixels)
// so small points and thin lines are easy to hit.

import * as THREE from 'three';
import { store } from '../model/doc.js';
import { kindOf } from '../model/resolve.js';
import { formatLen } from '../model/expr.js';
import { snapTo, unitInfo } from '../model/ops.js';
import {
  nextName, linkItemNames, dimToRef, dimToLine, lineToPolar, pointDims, setDim, uvToLink,
} from '../model/sketch.js';
import { mulMV, transpose } from '../model/math3.js';
import { ui, status, tryEdit } from '../ui/uistate.js';
import { el } from '../ui/widgets.js';

export const SKETCH_HINTS = {
  sketchFace: 'New sketch: click a flat face (box face, cylinder end)   Esc cancels',
  'sk-point': 'Point: click to place (snaps to the grid)   Esc stops',
  'sk-line': 'Line: click start, click end (snaps to existing points)   Esc stops',
  'sk-dim1': 'Dimension: click a point (or a line for its length + angle)   Esc stops',
  'sk-dim2': 'Dimension: click what to measure from -- a face edge, center line, another point or a line',
};

export function setupSketchTools(view) {
  const { camera, renderer, scene } = view;
  const dom = renderer.domElement;

  // --- geometry helpers --------------------------------------------------------
  const active = () => {
    const s = ui.sketch;
    if (!s) return null;
    const L = store.resolved.links[s.link], K = L?.sketches[s.name];
    if (!K || K.error) return null;
    return { ln: s.link, kn: s.name, L, K, pose: store.resolved.poses[s.link], def: store.doc.links[s.link].sketches[s.name] };
  };

  const toWorldV = (pose, p) => new THREE.Vector3(...mulMV(pose.R, p)).add(new THREE.Vector3(...pose.p));

  /** sketch (u, v) -> client pixel position */
  function screenOf(a, u, v) {
    const w = toWorldV(a.pose, uvToLink(a.K, u, v)).project(camera);
    const r = dom.getBoundingClientRect();
    return [r.left + ((w.x + 1) / 2) * r.width, r.top + ((1 - w.y) / 2) * r.height];
  }

  /** mouse -> (u, v) on the sketch plane, or null */
  function uvAt(ev, a) {
    const r = dom.getBoundingClientRect();
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1), camera);
    const o = toWorldV(a.pose, a.K.o), n = new THREE.Vector3(...mulMV(a.pose.R, a.K.N));
    const hit = ray.ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(n, o), new THREE.Vector3());
    if (!hit) return null;
    const pl = mulMV(transpose(a.pose.R), [hit.x - a.pose.p[0], hit.y - a.pose.p[1], hit.z - a.pose.p[2]]);
    const d = pl.map((x, i) => x - a.K.o[i]);
    return [d[0] * a.K.U[0] + d[1] * a.K.U[1] + d[2] * a.K.U[2], d[0] * a.K.V[0] + d[1] * a.K.V[1] + d[2] * a.K.V[2]];
  }

  const segDist = (p, a, b) => {
    const ab = [b[0] - a[0], b[1] - a[1]], ap = [p[0] - a[0], p[1] - a[1]];
    const t = Math.max(0, Math.min(1, (ap[0] * ab[0] + ap[1] * ab[1]) / (ab[0] ** 2 + ab[1] ** 2 || 1)));
    return Math.hypot(ap[0] - t * ab[0], ap[1] - t * ab[1]);
  };

  /** What's under the mouse in the active sketch: point > line > origin > edge / center line. */
  function pickSketch(ev, a) {
    const m = [ev.clientX, ev.clientY];
    let best = null;
    for (const [n, P] of Object.entries(a.K.points)) {
      if (P.error) continue;
      const d = Math.hypot(...screenOf(a, P.u, P.v).map((x, i) => x - m[i]));
      if (d <= 10 && (!best || d < best.d)) best = { type: 'point', name: n, d };
    }
    if (best) return best;
    for (const [n, l] of Object.entries(a.K.lines)) {
      if (l.error) continue;
      const d = segDist(m, screenOf(a, ...l.a), screenOf(a, ...l.b));
      if (d <= 6 && (!best || d < best.d)) best = { type: 'line', name: n, d };
    }
    if (best) return best;
    if (Math.hypot(...screenOf(a, 0, 0).map((x, i) => x - m[i])) <= 10) return { type: 'origin' };
    // face edges and center lines
    const ext = a.K.ext;
    const [u0, u1] = ext ? ext.u : [-1e3, 1e3], [v0, v1] = ext ? ext.v : [-1e3, 1e3];
    const cands = [];
    if (ext && !a.K.round) {
      cands.push({ axis: 0, text: `${a.kn}.u_min`, val: u0, seg: [[u0, v0], [u0, v1]] });
      cands.push({ axis: 0, text: `${a.kn}.u_max`, val: u1, seg: [[u1, v0], [u1, v1]] });
      cands.push({ axis: 1, text: `${a.kn}.v_min`, val: v0, seg: [[u0, v0], [u1, v0]] });
      cands.push({ axis: 1, text: `${a.kn}.v_max`, val: v1, seg: [[u0, v1], [u1, v1]] });
    }
    // center lines (face) / axes (plane): from the origin, written as a plain number
    cands.push({ axis: 0, text: ext ? `${a.kn}.u_mid` : null, val: 0, seg: [[0, v0], [0, v1]] });
    cands.push({ axis: 1, text: ext ? `${a.kn}.v_mid` : null, val: 0, seg: [[u0, 0], [u1, 0]] });
    for (const c of cands) {
      const d = segDist(m, screenOf(a, ...c.seg[0]), screenOf(a, ...c.seg[1]));
      if (d <= 7 && (!best || d < best.d)) best = { type: 'edge', ...c, d };
    }
    return best;
  }

  const snapUV = (uv) => uv.map((x) => snapTo(x, ui.snap));

  // --- entering / leaving ----------------------------------------------------------
  function enter(link, name) {
    ui.set({ sketch: { link, name }, tool: 'select', toolData: null });
    store.select({ type: 'sketch', link, name });
    const a = active();
    if (!a) { ui.set({ sketch: null }); return status('that sketch is broken -- fix it in the inspector', 'err'); }
    // look straight at the plane, with the sketch's v axis pointing up on screen
    const inch = unitInfo(store.doc).inch;
    const ext = a.K.ext;
    const r = ext ? Math.max(ext.u[1] - ext.u[0], ext.v[1] - ext.v[0]) * 0.75 + inch : inch * 10;
    const o = toWorldV(a.pose, a.K.o);
    const n = new THREE.Vector3(...mulMV(a.pose.R, a.K.N)).normalize();
    const v = new THREE.Vector3(...mulMV(a.pose.R, a.K.V)).normalize();
    const dist = r / Math.sin((camera.fov * Math.PI) / 360);
    const pos = o.clone().addScaledVector(n, dist);
    if (Math.abs(n.z) > 0.99) pos.addScaledVector(v, -Math.sign(n.z) * dist * 1e-3); // keep "up" = +v when looking down / up
    view.orbit.target.copy(o);
    camera.position.copy(pos);
    camera.lookAt(o);
  }

  function exit() {
    closeEditor();
    hidePreview();
    ui.set({ sketch: null, tool: 'select', toolData: null });
  }

  /** New sketch on the face of a shape that was clicked. */
  function createOnFace(hit) {
    const pick = hit?.object.userData.pick;
    if (pick?.type !== 'shape') return status('click a flat face of a shape', 'err');
    const { link, name } = pick;
    const s = store.resolved.links[link].shapes[name];
    if (kindOf(store.shapeDef(link, name)) === 'mesh' || s.error) return status('can\'t sketch on that shape', 'err');
    // face normal in the shape's own frame
    const nw = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
    const nl = mulMV(transpose(store.resolved.poses[link].R), [nw.x, nw.y, nw.z]);
    const ns = mulMV(transpose(s.R), nl);
    const i = [0, 1, 2].reduce((b, k) => (Math.abs(ns[k]) > Math.abs(ns[b]) ? k : b), 0);
    if (Math.abs(ns[i]) < 0.98) return status('that surface is curved -- pick a flat face (box face, cylinder end)', 'err');
    if (!(s.kind === 'box' || (s.kind === 'cylinder' && i === 2))) return status(`${s.kind}s have no flat face there`, 'err');
    const face = `${ns[i] > 0 ? '+' : '-'}${'xyz'[i]}`;
    const kn = nextName('sk', linkItemNames(store.doc.links[link]));
    if (tryEdit((d) => { d.links[link].sketches ||= {}; d.links[link].sketches[kn] = { shape: name, face, points: {}, lines: {} }; })) {
      enter(link, kn);
      status(`Sketch ${kn} on ${name} ${face}. P = point, L = line, D = dimension, Esc = done.`, 'ok');
    }
  }

  function createOnPlane(link, plane) {
    const kn = nextName('sk', linkItemNames(store.doc.links[link]));
    if (tryEdit((d) => { d.links[link].sketches ||= {}; d.links[link].sketches[kn] = { plane, at: 0, points: {}, lines: {} }; })) enter(link, kn);
  }

  // --- editing helpers -----------------------------------------------------------
  const editSketch = (a, fn) => tryEdit((d) => fn(d.links[a.ln].sketches[a.kn]));

  function addPoint(a, uv) {
    const n = nextName('p', Object.keys(a.def.points || {}));
    editSketch(a, (K) => { K.points ||= {}; K.points[n] = uv.map(formatLen); });
    return n;
  }

  /** Point under the mouse, or a new one at the snapped mouse position. */
  function pointAt(ev, a) {
    const p = pickSketch(ev, a);
    if (p?.type === 'point') return p.name;
    const uv = uvAt(ev, a);
    return uv ? addPoint(a, snapUV(uv)) : null;
  }

  // --- the axis chooser for point-to-point / origin dimensions ----------------------
  let popup = null;
  function closePopup() { popup?.remove(); popup = null; }
  function choose(ev, options) {
    closePopup();
    const box = el('div', { class: 'popup' }, ...options.map(([label, fn]) => el('button', { class: 'btn small', onclick: () => { closePopup(); fn(); } }, label)));
    Object.assign(box.style, { left: `${ev.clientX + 8}px`, top: `${ev.clientY + 8}px` });
    document.body.append(box);
    popup = box;
  }

  // --- the inline dimension editor -----------------------------------------------------
  let editor = null;
  function closeEditor() { editor?.remove(); editor = null; }

  /** info = {link, sketch, point, dim}; at = [clientX, clientY] */
  function editDim(info, at) {
    closeEditor();
    const { link, sketch, point, dim } = info;
    const input = el('input', {
      type: 'text', class: 'dim-edit', value: dim.text, 'data-expr': '1', 'data-link': link, 'data-key': 'dim-edit',
      title: 'Enter = apply, Esc = cancel. Click a reference in the References panel to use it.',
    });
    Object.assign(input.style, { left: `${at[0] - 40}px`, top: `${at[1] - 12}px` });
    const original = dim.text;
    let done = false;
    const apply = () => {
      if (done) return;
      done = true;
      const text = input.value.trim();
      closeEditor();
      if (!text || text === original) return;
      tryEdit((d) => {
        const K = d.links[link].sketches[sketch];
        K.points[point] = setDim(K.points[point], dim, text);
      });
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') apply();
      if (e.key === 'Escape') { done = true; closeEditor(); }
    });
    input.addEventListener('blur', () => setTimeout(apply, 0));
    document.body.append(input);
    editor = input;
    input.focus();
    input.select();
  }

  /** Open the editor on the dimension just created for `point` (kind u / v / offset / dist). */
  function editNewDim(a0, point, kind) {
    setTimeout(() => {
      const a = active();
      if (!a) return;
      const P = a.K.points[point];
      if (!P || P.error) return;
      let dims;
      try { dims = pointDims(a.K, a.def.points[point], P, a.L.ref, () => null); } catch { return; }
      const d = dims.find((x) => x.kind === kind) || dims[0];
      if (!d) return;
      const mid = [(d.from[0] + d.to[0]) / 2, (d.from[1] + d.to[1]) / 2];
      editDim({ link: a.ln, sketch: a.kn, point, dim: d }, screenOf(a, ...mid));
    }, 30);
  }

  // --- dimension tool --------------------------------------------------------------------
  function dimFirst(ev, a) {
    const p = pickSketch(ev, a);
    if (p?.type === 'point') return ui.set({ tool: 'sk-dim2', toolData: { point: p.name } });
    if (p?.type === 'line') {
      const l = a.K.lines[p.name], def = a.def.lines[p.name];
      if (editSketch(a, (K) => Object.assign(K, lineToPolar(K, p.name, l)))) {
        status(`${p.name}: length + angle from ${def.from}`, 'ok');
        editNewDim(a, def.to, 'dist');
      }
      return;
    }
    status('click a sketch point, or a line', 'err');
  }

  function dimSecond(ev, a) {
    const P = a.K.points[ui.toolData.point], pn = ui.toolData.point;
    const pdef = a.def.points[pn];
    const t = pickSketch(ev, a);
    const finish = () => ui.set({ tool: 'sk-dim1', toolData: null });
    const setAxis = (axis, baseText, baseVal) => {
      const ok = editSketch(a, (K) => { K.points[pn] = dimToRef(K.points[pn], axis, baseText, baseVal, axis ? P.v : P.u); });
      if (ok) editNewDim(a, pn, axis ? 'v' : 'u');
      return ok;
    };
    if (!t) return status('click a face edge, a center line, a point or a line', 'err');
    if (!Array.isArray(pdef) && t.type !== 'line') { finish(); return status(`${pn} is placed polar / along a line -- switch it to u, v in the inspector first`, 'err'); }
    if (t.type === 'point') {
      if (t.name === pn) return status('pick a different point', 'err');
      const Q = a.K.points[t.name];
      const base = (ax) => `${a.kn}.${t.name}.${ax}`;
      choose(ev, [
        ['↔ horizontal', () => setAxis(0, base('u'), Q.u)],
        ['↕ vertical', () => setAxis(1, base('v'), Q.v)],
        ['both', () => { editSketch(a, (K) => { K.points[pn] = dimToRef(dimToRef(K.points[pn], 0, base('u'), Q.u, P.u), 1, base('v'), Q.v, P.v); }); }],
      ]);
    } else if (t.type === 'origin') {
      choose(ev, [
        ['↔ horizontal', () => setAxis(0, a.K.ext ? `${a.kn}.u_mid` : null, 0)],
        ['↕ vertical', () => setAxis(1, a.K.ext ? `${a.kn}.v_mid` : null, 0)],
      ]);
    } else if (t.type === 'edge') {
      setAxis(t.axis, t.text, t.val);
    } else if (t.type === 'line') {
      const ldef = a.def.lines[t.name];
      if (ldef.from === pn || ldef.to === pn) return status(`${pn} is an end of ${t.name}`, 'err');
      if (editSketch(a, (K) => { K.points[pn] = dimToLine(t.name, a.K.lines[t.name], P.u, P.v); })) editNewDim(a, pn, 'offset');
    }
    finish();
  }

  // --- line rubber band ------------------------------------------------------------------
  let preview = null;
  function hidePreview() { if (preview) preview.visible = false; }
  function showPreview(a, from, to) {
    if (!preview) {
      preview = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineDashedMaterial({ color: '#f0a53a', dashSize: 0.2, gapSize: 0.1, depthTest: false }));
      preview.renderOrder = 15;
      scene.add(preview);
    }
    preview.geometry.setFromPoints([toWorldV(a.pose, uvToLink(a.K, ...from)), toWorldV(a.pose, uvToLink(a.K, ...to))]);
    preview.computeLineDistances();
    preview.visible = true;
  }

  dom.addEventListener('pointermove', (ev) => {
    const a = active();
    if (!a || ui.tool !== 'sk-line' || !ui.toolData?.start) return hidePreview();
    const S = a.K.points[ui.toolData.start];
    const uv = uvAt(ev, a);
    if (S && !S.error && uv) showPreview(a, [S.u, S.v], snapUV(uv));
  });

  // --- clicks ------------------------------------------------------------------------------
  /** Returns true when the click was a sketch-mode click. */
  function onClick(ev, hit) {
    closePopup();
    if (ui.tool === 'sketchFace') {
      createOnFace(hit);
      return true;
    }
    const a = active();
    if (!a) return false;
    switch (ui.tool) {
      case 'sk-point': {
        const uv = uvAt(ev, a);
        if (uv) {
          const n = addPoint(a, snapUV(uv));
          store.select({ type: 'skpoint', link: a.ln, sketch: a.kn, name: n });
        }
        return true;
      }
      case 'sk-line': {
        const pn = pointAt(ev, active());
        if (!pn) return true;
        const start = ui.toolData?.start;
        if (start && start !== pn) {
          const b = active();
          const n = nextName('l', Object.keys(b.def.lines || {}));
          editSketch(b, (K) => { K.lines ||= {}; K.lines[n] = { from: start, to: pn }; });
        }
        ui.set({ toolData: { start: pn } }); // keep chaining from the last point
        return true;
      }
      case 'sk-dim1': dimFirst(ev, a); return true;
      case 'sk-dim2': dimSecond(ev, a); return true;
      default: {
        // select inside the sketch (screen-space, so tiny points are easy to hit)
        const p = pickSketch(ev, a);
        if (p?.type === 'point') store.select({ type: 'skpoint', link: a.ln, sketch: a.kn, name: p.name });
        else if (p?.type === 'line') store.select({ type: 'skline', link: a.ln, sketch: a.kn, name: p.name });
        else if (!hit) store.select({ type: 'sketch', link: a.ln, name: a.kn });
        else return false; // let the normal 3-D pick handle it
        return true;
      }
    }
  }

  function startTool(tool) {
    closePopup();
    if (tool !== 'sketchFace' && !active()) return status('open a sketch first (K, then click a face)', 'err');
    hidePreview();
    ui.set({ tool, toolData: null });
  }

  return { onClick, enter, exit, startTool, createOnPlane, editDim, active, hidePreview, closePopup };
}

