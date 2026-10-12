// Drawing sketches (face outline, grid, points, lines, dimensions) and the
// highlight shown while hovering a row in the References panel.

import * as THREE from 'three';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { pointDims, uvToLink } from '../model/sketch.js';
import { showLen } from '../model/expr.js';
import { toWorld } from '../model/resolve.js';
import { unitInfo } from '../model/ops.js';

const ACCENT = '#ffa24c';
const DIM = '#4fd8e0';

function lineObj(pts, color, { dashed = false, onTop = false, opacity = 1 } = {}) {
  const geo = new THREE.BufferGeometry().setFromPoints(pts.map((p) => new THREE.Vector3(...p)));
  const mat = dashed
    ? new THREE.LineDashedMaterial({ color, dashSize: 0.15, gapSize: 0.1, transparent: true, opacity, depthTest: !onTop })
    : new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthTest: !onTop });
  const l = new THREE.Line(geo, mat);
  if (dashed) l.computeLineDistances();
  l.renderOrder = onTop ? 12 : 1;
  return l;
}

function label(text, cls, pos, labels, onClick) {
  const div = document.createElement('div');
  div.className = `lbl ${cls}`;
  div.textContent = text;
  if (onClick) {
    div.style.pointerEvents = 'auto';
    div.style.cursor = 'pointer';
    div.addEventListener('pointerdown', (e) => e.stopPropagation());
    div.addEventListener('click', (e) => { e.stopPropagation(); onClick(div, e); });
  }
  const o = new CSS2DObject(div);
  o.position.set(...pos);
  labels.add(o);
  return div;
}

/**
 * Draw every sketch of one link into its link group. `hooks.editDim(dimInfo, labelEl)`
 * is called when a dimension label is clicked.
 */
export function drawSketches({ group, L, ln, doc, store, ui, labels, pose, pickables, objects, keyOf, hooks }) {
  const inch = unitInfo(doc).inch;
  const sel = store.selection;
  for (const [kn, K] of Object.entries(L.sketches)) {
    if (K.error) continue;
    const def = doc.links[ln].sketches[kn];
    const active = ui.sketch?.link === ln && ui.sketch.name === kn;
    const selected = sel?.link === ln && (sel.type === 'sketch' ? sel.name === kn : sel.sketch === kn);
    if (!active && !selected && ui.hideSketches) continue;
    const lift = inch * 0.004;
    const at = (u, v) => uvToLink(K, u, v).map((x, i) => x + K.N[i] * lift);
    const color = active ? ACCENT : selected ? '#ffd59a' : '#8fc4c0';
    const onTop = active;

    // face outline (or a dashed frame for a plane sketch)
    let corners, outline;
    if (K.ext) {
      const [u0, u1] = K.ext.u, [v0, v1] = K.ext.v;
      if (K.round) {
        corners = Array.from({ length: 65 }, (_, i) => at(u1 * Math.cos((i / 64) * 2 * Math.PI), u1 * Math.sin((i / 64) * 2 * Math.PI)));
      } else corners = [at(u0, v0), at(u1, v0), at(u1, v1), at(u0, v1), at(u0, v0)];
      outline = lineObj(corners, color, { onTop, opacity: active ? 1 : 0.7 });
      group.add(outline);
      if (active) { // center lines: references too
        group.add(lineObj([at(0, v0), at(0, v1)], '#5f9a98', { dashed: true, onTop, opacity: 0.6 }));
        group.add(lineObj([at(u0, 0), at(u1, 0)], '#5f9a98', { dashed: true, onTop, opacity: 0.6 }));
      }
    } else {
      const s = inch * 6;
      outline = lineObj([at(-s, -s), at(s, -s), at(s, s), at(-s, s), at(-s, -s)], color, { dashed: true, onTop, opacity: 0.7 });
      group.add(outline);
      group.add(lineObj([at(0, 0), at(inch, 0)], '#ff7b6b', { onTop }));
      group.add(lineObj([at(0, 0), at(0, inch)], '#6ff5cf', { onTop }));
    }

    // grid while editing
    if (active) {
      const g = unitInfo(doc).grid;
      const [u0, u1] = K.ext ? K.ext.u : [-inch * 12, inch * 12];
      const [v0, v1] = K.ext ? K.ext.v : [-inch * 12, inch * 12];
      const pts = [];
      for (let u = Math.ceil(u0 / g) * g; u <= u1 + 1e-9; u += g) pts.push(at(u, v0), at(u, v1));
      for (let v = Math.ceil(v0 / g) * g; v <= v1 + 1e-9; v += g) pts.push(at(u0, v), at(u1, v));
      if (pts.length < 4000) {
        const geo = new THREE.BufferGeometry().setFromPoints(pts.map((p) => new THREE.Vector3(...p)));
        const grid = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.08, depthTest: false }));
        grid.renderOrder = 11;
        group.add(grid);
      }
    }
    objects.set(keyOf({ type: 'sketch', link: ln, name: kn }), outline);

    // lines
    for (const [n, l] of Object.entries(K.lines)) {
      if (l.error) continue;
      const key = keyOf({ type: 'skline', link: ln, sketch: kn, name: n });
      const isSel = keyOf(sel) === key;
      const obj = lineObj([at(...l.a), at(...l.b)], isSel ? ACCENT : active ? '#ffffff' : color, { onTop });
      obj.userData.pick = { type: 'skline', link: ln, sketch: kn, name: n };
      group.add(obj);
      pickables.push(obj);
      objects.set(key, obj);
    }

    // points
    for (const [n, P] of Object.entries(K.points)) {
      if (P.error) continue;
      const key = keyOf({ type: 'skpoint', link: ln, sketch: kn, name: n });
      const isSel = keyOf(sel) === key;
      // a fixed-size square on screen, however far away the camera is
      const m = new THREE.Points(
        new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0)]),
        new THREE.PointsMaterial({ color: isSel ? ACCENT : active ? '#ffffff' : color, size: isSel ? 10 : 8, sizeAttenuation: false, depthTest: !onTop, transparent: true }),
      );
      m.position.set(...at(P.u, P.v));
      m.renderOrder = 13;
      m.userData.pick = { type: 'skpoint', link: ln, sketch: kn, name: n };
      group.add(m);
      pickables.push(m);
      objects.set(key, m);
      if (ui.labels && (active || selected)) label(n, '', toWorld(pose, at(P.u, P.v)), labels);
    }

    // dimensions (only on the sketch being edited, or the selected point)
    for (const [n, P] of Object.entries(K.points)) {
      if (P.error) continue;
      const showAll = active;
      const isSel = sel?.type === 'skpoint' && sel.link === ln && sel.sketch === kn && sel.name === n;
      if (!showAll && !isSel) continue;
      const pdef = def.points[n];
      const refPos = (base) => {
        const m = base.match(new RegExp(`^${kn}\\.(\\w+)\\.([uv])$`));
        const Q = m && K.points[m[1]];
        return Q && !Q.error ? [Q.u, Q.v] : null;
      };
      let dims;
      try { dims = pointDims(K, pdef, P, L.ref, refPos); } catch { continue; }
      for (const d of dims) {
        const a = at(...d.from), b = at(...d.to);
        if (d.kind === 'angle') {
          const mid = at(d.from[0] + inch * 0.9 * Math.cos((d.value * Math.PI) / 360), d.from[1] + inch * 0.9 * Math.sin((d.value * Math.PI) / 360));
          label(`∠ ${showLen(d.value)}°`, 'dim', toWorld(pose, mid), labels, (el) => hooks.editDim({ link: ln, sketch: kn, point: n, dim: d }, el));
          continue;
        }
        group.add(lineObj([a, b], DIM, { onTop: true, opacity: 0.9 }));
        if (d.basePt) group.add(lineObj([at(...d.basePt), a], DIM, { dashed: true, onTop: true, opacity: 0.6 }));
        const mid = a.map((x, i) => (x + b[i]) / 2);
        const txt = d.kind === 'u' || d.kind === 'v' ? showLen(Math.abs(d.value)) : showLen(d.value);
        label(txt, 'dim', toWorld(pose, mid), labels, (el) => hooks.editDim({ link: ln, sketch: kn, point: n, dim: d }, el));
      }
    }
    if (ui.labels && !active && !selected) {
      label(`✎ ${kn}`, 'sketch', toWorld(pose, at(K.ext ? K.ext.u[0] : 0, K.ext ? K.ext.v[1] : 0)), labels);
    }
  }
}

/** Highlight what a reference points at, e.g. the x_max face of a shape. */
export function drawHover({ group, L, text, inch }) {
  if (!text) return;
  const parts = text.split('.');
  const mat = new THREE.MeshBasicMaterial({ color: ACCENT, transparent: true, opacity: 0.35, depthTest: false, side: THREE.DoubleSide });
  if (parts.length === 2 && L.shapes[parts[0]] && !L.shapes[parts[0]].error) {
    const s = L.shapes[parts[0]];
    const [lo, hi] = s.aabb;
    const m = parts[1].match(/^([xyz])_(min|mid|max)$/);
    if (m) {
      const i = 'xyz'.indexOf(m[1]);
      const val = { min: lo[i], mid: (lo[i] + hi[i]) / 2, max: hi[i] }[m[2]];
      const [j, k] = [0, 1, 2].filter((x) => x !== i);
      const pad = inch * 0.3;
      const c = [0, 0, 0];
      c[i] = val; c[j] = (lo[j] + hi[j]) / 2; c[k] = (lo[k] + hi[k]) / 2;
      const size = [0, 0, 0];
      size[j] = hi[j] - lo[j] + 2 * pad; size[k] = hi[k] - lo[k] + 2 * pad; size[i] = inch * 0.01;
      const quad = new THREE.Mesh(new THREE.BoxGeometry(...size), mat);
      quad.position.set(...c);
      quad.renderOrder = 14;
      group.add(quad);
      return;
    }
    const box = new THREE.Box3(new THREE.Vector3(...lo), new THREE.Vector3(...hi));
    const h = new THREE.Box3Helper(box, ACCENT);
    h.material.depthTest = false;
    h.renderOrder = 14;
    group.add(h);
    return;
  }
  const K = L.sketches[parts[0]];
  if (!K || K.error) return;
  const at = (u, v) => new THREE.Vector3(...uvToLink(K, u, v));
  const edge = parts.length === 2 && parts[1].match(/^([uv])_(min|mid|max)$/);
  if (edge) {
    if (!K.ext) return;
    const m = edge;
    const [lo, hi] = K.ext[m[1]];
    const val = { min: lo, mid: (lo + hi) / 2, max: hi }[m[2]];
    const [o0, o1] = K.ext[m[1] === 'u' ? 'v' : 'u'];
    const pts = m[1] === 'u' ? [at(val, o0), at(val, o1)] : [at(o0, val), at(o1, val)];
    const l = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: ACCENT, depthTest: false }));
    l.renderOrder = 14;
    group.add(l);
    return;
  }
  {
    const P = K.points[parts[1]], Ln = K.lines[parts[1]]; // "sk.p1.x", or "sk.p1" for the xyz chip
    if (P && !P.error) {
      const ring = new THREE.Mesh(new THREE.SphereGeometry(inch * 0.3, 16, 10), mat);
      ring.position.copy(at(P.u, P.v));
      ring.renderOrder = 14;
      group.add(ring);
    } else if (Ln && !Ln.error) {
      const l = new THREE.Line(new THREE.BufferGeometry().setFromPoints([at(...Ln.a), at(...Ln.b)]), new THREE.LineBasicMaterial({ color: ACCENT, depthTest: false }));
      l.renderOrder = 14;
      group.add(l);
    }
  }
}
