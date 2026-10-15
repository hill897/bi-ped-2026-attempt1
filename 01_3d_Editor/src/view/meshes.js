// Build three.js objects from the resolved assembly. Called after every change:
// the whole content group is thrown away and rebuilt (cheap at prim counts).

import * as THREE from 'three';
import { CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { toWorld } from '../model/resolve.js';
import { unitInfo } from '../model/ops.js';
import { drawSketches, drawHover } from './sketchview.js';

// tropical: lagoon, mango, aquamarine, coral, pineapple, orchid, ocean, hibiscus
export const LINK_COLORS = ['#39bcc4', '#ffa24c', '#58d6b4', '#ff7b6b', '#f5c95e', '#b98ee6', '#5c9dff', '#ef87ab'];
/** The link's own `color:` if it has one (editor-only, the loaders ignore it), else the palette by position. */
export const autoLinkColor = (doc, link) => LINK_COLORS[Math.max(0, Object.keys(doc.links || {}).indexOf(link)) % LINK_COLORS.length];
export const linkColor = (doc, link) => {
  const c = doc.links?.[link]?.color;
  return typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c) ? c : autoLinkColor(doc, link);
};
export const keyOf = (sel) => (sel ? `${sel.type}:${sel.link ?? ''}:${sel.sketch ?? ''}:${sel.name ?? ''}` : '');

const ACCENT = new THREE.Color('#ffa24c');
const GLOW = new THREE.Color('#fff1d6'); // selection glow: reads on every link color, mango ones included

/** Pose {p, R} (or c, R) -> Matrix4 */
export function poseMatrix(p, R) {
  return new THREE.Matrix4().set(
    R[0][0], R[0][1], R[0][2], p[0],
    R[1][0], R[1][1], R[1][2], p[1],
    R[2][0], R[2][1], R[2][2], p[2],
    0, 0, 0, 1,
  );
}

function shapeGeometry(s) {
  const [hx, hy, hz] = s.half || [];
  let g;
  switch (s.kind) {
    case 'box': return new THREE.BoxGeometry(2 * hx, 2 * hy, 2 * hz);
    case 'sphere': return new THREE.SphereGeometry(s.r, 40, 20);
    case 'ellipsoid':
      g = new THREE.SphereGeometry(1, 40, 20);
      g.scale(hx, hy, hz);
      return g;
    case 'cylinder':
      g = new THREE.CylinderGeometry(s.r, s.r, s.length, 40);
      g.rotateX(Math.PI / 2); // three's cylinders run along Y; Newton's along Z
      return g;
    case 'capsule':
      g = new THREE.CapsuleGeometry(s.r, Math.max(s.length - 2 * s.r, 0), 10, 32);
      g.rotateX(Math.PI / 2);
      return g;
    default: return null;
  }
}

function label(text, cls, pos, labels) {
  const div = document.createElement('div');
  div.className = `lbl ${cls}`;
  div.textContent = text;
  const o = new CSS2DObject(div);
  o.position.set(...pos);
  labels.add(o);
}

function disposeAll(group) {
  group.traverse((o) => {
    o.geometry?.dispose();
    if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => m.dispose());
  });
  group.clear();
}

/**
 * Rebuild the view. Returns {pickables, objects}: meshes the raycaster tests, and
 * key -> object for the gizmo / framing.
 */
export function buildContent(view, store, ui, hooks = {}) {
  const { doc, resolved: r, selection: sel } = store;
  const { content, labels } = view;
  disposeAll(content);
  labels.clear(); // CSS2DObjects remove their own DOM element when removed
  const pickables = [];
  const objects = new Map();
  const inch = unitInfo(doc).inch;
  const selKey = keyOf(sel);
  const activeLink = sel?.link ?? (sel?.type === 'link' ? sel.name : null);

  for (const [ln, L] of Object.entries(r.links)) {
    const pose = r.poses[ln];
    const group = new THREE.Group();
    group.matrixAutoUpdate = false;
    group.matrix.copy(poseMatrix(pose.p, pose.R));
    content.add(group);
    objects.set(keyOf({ type: 'link', name: ln }), group);
    const color = new THREE.Color(linkColor(doc, ln));
    const linkSelected = sel?.type === 'link' && sel.name === ln;

    for (const [sn, s] of Object.entries(L.shapes)) {
      if (s.error || s.kind === 'mesh') continue;
      const geo = shapeGeometry(s);
      if (!geo) continue;
      const key = keyOf({ type: 'shape', link: ln, name: sn });
      const selected = key === selKey;
      const visualOnly = s.cfg?.has_shape_collision === false;
      const opacity = ui.xray ? 0.3 : visualOnly ? 0.45 : 1;
      const mat = new THREE.MeshStandardMaterial({
        color, roughness: 0.5, metalness: 0,
        transparent: opacity < 1, opacity, depthWrite: opacity === 1,
        emissive: selected ? GLOW : linkSelected ? color : new THREE.Color(0),
        emissiveIntensity: selected ? 0.32 : linkSelected ? 0.22 : 0,
        polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(poseMatrix(s.c, s.R));
      mesh.userData.pick = { type: 'shape', link: ln, name: sn };
      group.add(mesh);
      const edges = new THREE.LineSegments(
        new THREE.EdgesGeometry(geo, 30),
        new THREE.LineBasicMaterial({ color: selected ? ACCENT : color.clone().multiplyScalar(0.5), transparent: true, opacity: ui.xray ? 0.5 : 0.55 }),
      );
      mesh.add(edges);
      pickables.push(mesh);
      objects.set(key, mesh);
    }

    drawSketches({ group, L, ln, doc, store, ui, labels, pose, pickables, objects, keyOf, hooks });
    if (ui.hoverRef?.link === ln) drawHover({ group, L, text: ui.hoverRef.text, inch });

    // link frame + envelope for the active link
    if (activeLink === ln) {
      const ax = new THREE.AxesHelper(inch * 2);
      group.add(ax);
      if (L.check.env) {
        const [lo, hi] = L.check.env;
        const box = new THREE.Box3(new THREE.Vector3(...lo), new THREE.Vector3(...hi));
        group.add(new THREE.Box3Helper(box, L.check.ok === false ? '#ff6f61' : '#5f9a98'));
      }
      if (ui.labels) label(ln, 'joint', pose.p, labels);
    }

    // points
    for (const [pn, p] of Object.entries(L.points)) {
      if (p.error) continue;
      const key = keyOf({ type: 'point', link: ln, name: pn });
      const selected = key === selKey;
      const m = new THREE.Mesh(
        new THREE.SphereGeometry(inch * (selected ? 0.22 : 0.16), 16, 10),
        new THREE.MeshBasicMaterial({ color: selected ? ACCENT : '#fff0b8', depthTest: false, transparent: true }),
      );
      m.renderOrder = 10;
      m.position.set(...p.p);
      m.userData.pick = { type: 'point', link: ln, name: pn };
      group.add(m);
      pickables.push(m);
      objects.set(key, m);
      if (ui.labels) label(pn, '', toWorld(pose, p.p), labels);
    }
  }

  // joints: anchor marker + axis arrow
  for (const [jn, j] of Object.entries(r.joints)) {
    if (j.error || !j.anchor) continue;
    const jd = doc.joints[jn];
    if (jd.type === 'free') continue;
    const key = keyOf({ type: 'joint', name: jn });
    const selected = key === selKey;
    const m = new THREE.Mesh(
      new THREE.OctahedronGeometry(inch * (selected ? 0.32 : 0.24)),
      new THREE.MeshBasicMaterial({ color: selected ? ACCENT : '#ff7b6b', depthTest: false, transparent: true, wireframe: !selected }),
    );
    m.renderOrder = 11;
    m.position.set(...j.anchor);
    m.userData.pick = { type: 'joint', name: jn };
    content.add(m);
    pickables.push(m);
    objects.set(key, m);
    if (j.axis && (jd.type === 'revolute' || jd.type === 'prismatic')) {
      const dir = new THREE.Vector3(...j.axis).normalize();
      const len = inch * 2.5;
      const origin = new THREE.Vector3(...j.anchor).addScaledVector(dir, -len / 2);
      const arrow = new THREE.ArrowHelper(dir, origin, len, selected ? ACCENT : '#ff7b6b', inch * 0.4, inch * 0.25);
      arrow.traverse((o) => { if (o.material) { o.material.depthTest = false; o.material.transparent = true; } o.renderOrder = 11; });
      content.add(arrow);
    }
    if (ui.labels) label(`${jn} (${jd.type})`, 'joint', j.anchor, labels);
  }

  // bands: straight lines, green when stretched (pulling), grey when slack
  for (const [bn, b] of Object.entries(r.bands)) {
    if (b.error) continue;
    const key = keyOf({ type: 'band', name: bn });
    const selected = key === selKey;
    const taut = b.length > b.rest;
    const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(...b.a), new THREE.Vector3(...b.b)]);
    const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: selected ? ACCENT : taut ? '#6ff5cf' : '#7fa6a5', depthTest: false, transparent: true }));
    line.renderOrder = 9;
    line.userData.pick = { type: 'band', name: bn };
    content.add(line);
    pickables.push(line);
    objects.set(key, line);
    if (ui.labels) {
      const mid = b.a.map((x, i) => (x + b.b[i]) / 2);
      label(`${bn}  ${b.length.toFixed(2)} / ${b.rest.toFixed(2)}${taut ? '' : ' slack'}`, 'band', mid, labels);
    }
  }

  if (r.ghost) drawGhosts({ r, sel, content, labels, pickables, objects, inch, ui });
  drawJointFrames({ r, doc, sel, content, labels, inch });

  view.ground.visible = doc.scene?.ground_plane !== false;
  content.updateMatrixWorld(true);
  return { pickables, objects };
}

// --- mirror copies: grey see-through stand-ins, clicking one selects its mirror -------------
const GHOST = new THREE.Color('#9fb3b5');

function drawGhosts({ r, sel, content, labels, pickables, objects, inch, ui }) {
  const g = r.ghost;
  const groups = {}; // mirror -> group of all its links (framing the selection frames the whole copy)
  const groupOf = (mn) => {
    if (!groups[mn]) {
      groups[mn] = new THREE.Group();
      content.add(groups[mn]);
      objects.set(keyOf({ type: 'mirror', name: mn }), groups[mn]);
    }
    return groups[mn];
  };
  for (const [ln, L] of Object.entries(g.links)) {
    const mn = g.of[ln], pose = g.poses[ln];
    const selected = sel?.type === 'mirror' && sel.name === mn;
    const group = new THREE.Group();
    group.matrixAutoUpdate = false;
    group.matrix.copy(poseMatrix(pose.p, pose.R));
    groupOf(mn).add(group);
    for (const s of Object.values(L.shapes)) {
      if (s.error) continue;
      const geo = shapeGeometry(s);
      if (!geo) continue;
      const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({
        color: GHOST, roughness: 0.8, metalness: 0, transparent: true, opacity: selected ? 0.42 : 0.24, depthWrite: false,
        emissive: selected ? GLOW : new THREE.Color(0), emissiveIntensity: selected ? 0.18 : 0,
      }));
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(poseMatrix(s.c, s.R));
      mesh.userData.pick = { type: 'mirror', name: mn };
      mesh.userData.solid = true;
      mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo, 30),
        new THREE.LineBasicMaterial({ color: selected ? ACCENT : GHOST, transparent: true, opacity: selected ? 0.7 : 0.35 })));
      group.add(mesh);
      pickables.push(mesh);
    }
    if (ui.labels && selected) label(ln, 'ghost', pose.p, labels);
  }
  const mirrorOfJoint = {};
  for (const [mn, names] of Object.entries(g.names)) for (const n of Object.values(names.joints)) mirrorOfJoint[n] = mn;
  for (const [jn, j] of Object.entries(g.joints)) {
    if (j?.error || !j.anchor) continue;
    const mn = mirrorOfJoint[jn];
    const m = new THREE.Mesh(new THREE.OctahedronGeometry(inch * 0.2),
      new THREE.MeshBasicMaterial({ color: GHOST, wireframe: true, transparent: true, opacity: 0.6, depthTest: false }));
    m.renderOrder = 11;
    m.position.set(...j.anchor);
    groupOf(mn).add(m);
    if (ui.labels && sel?.type === 'mirror' && sel.name === mn) label(`${jn} (copy of ${g.jointSource[jn]})`, 'ghost', j.anchor, labels);
  }
  for (const b of Object.values(g.bands)) {
    if (b?.error) continue;
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(...b.a), new THREE.Vector3(...b.b)]),
      new THREE.LineBasicMaterial({ color: GHOST, transparent: true, opacity: 0.5, depthTest: false }));
    content.add(line);
  }
}

// --- the selected link's joint: both link origins and both anchors -----------------------
/**
 * Selecting a link (or a joint) shows the joint that places it: the parent's origin (hollow
 * square), the child's origin (solid square), anchor_parent (ring) and anchor_child (dot),
 * with a dashed "lever arm" from each origin to its anchor. At the joint's zero / start the
 * two anchors meet, so the dot sits inside the ring.
 */
function drawJointFrames({ r, doc, sel, content, labels, inch }) {
  let jn = null;
  if (sel?.type === 'joint') jn = sel.name;
  else if (sel?.type === 'link') jn = Object.keys(doc.joints || {}).find((n) => doc.joints[n]?.child === sel.name);
  const jd = jn && doc.joints[jn], j = jn && r.joints[jn];
  if (!jd || !j || j.error) return;
  const free = jd.type === 'free';
  const parent = free ? 'world' : jd.parent, child = jd.child;
  const Pp = r.poses[parent], Pc = r.poses[child];
  if (!Pp || !Pc) return;
  const pc = parent === 'world' ? '#e8f4f2' : linkColor(doc, parent), cc = linkColor(doc, child);

  // markers that land on the same spot (an anchor at a link origin, the two anchors at rest)
  // share one stacked symbol and one label, so nothing is drawn on top of anything else
  const spots = [];
  const marker = (cls, color, pos, text, sub) => {
    let s = spots.find((x) => Math.hypot(x.pos[0] - pos[0], x.pos[1] - pos[1], x.pos[2] - pos[2]) < inch * 1e-3);
    if (!s) spots.push((s = { pos, items: [] }));
    s.items.push({ cls, color, text, sub });
  };
  const flush = () => {
    for (const s of spots) {
      const div = document.createElement('div');
      div.className = 'jm-g';
      const lbl = document.createElement('span');
      for (const it of s.items) {
        const glyph = document.createElement('i');
        glyph.className = `jm ${it.cls}`;
        glyph.style.setProperty('--c', it.color);
        div.append(glyph);
        const ln = document.createElement('b');
        ln.style.setProperty('--c', it.color);
        ln.textContent = it.text;
        if (it.sub) { const sm = document.createElement('small'); sm.textContent = ` ${it.sub}`; ln.append(sm); }
        lbl.append(ln);
      }
      div.append(lbl);
      const o = new CSS2DObject(div);
      o.position.set(...s.pos);
      labels.add(o);
    }
  };
  const lever = (a, b, color) => {
    if (Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 1e-9) return;
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(...a), new THREE.Vector3(...b)]),
      new THREE.LineDashedMaterial({ color, dashSize: inch * 0.35, gapSize: inch * 0.2, depthTest: false, transparent: true }));
    line.computeLineDistances();
    line.renderOrder = 12;
    content.add(line);
  };
  const axes = (P) => {
    const ax = new THREE.AxesHelper(inch * 2);
    ax.matrixAutoUpdate = false;
    ax.matrix.copy(poseMatrix(P.p, P.R));
    ax.material.depthTest = false;
    ax.renderOrder = 12;
    content.add(ax);
  };

  axes(Pp);
  if (sel.type === 'joint') axes(Pc); // a selected link draws its own axes already
  marker('po', pc, Pp.p, 'parent origin', parent);
  marker('co', cc, Pc.p, 'child origin', child);
  if (!free) { // a free link is placed by scene.spawn, not by anchors
    const ap = j.anchor, ac = j.anchorChild || j.anchor;
    lever(Pp.p, ap, pc);
    lever(Pc.p, ac, cc);
    marker('ap', pc, ap, 'anchor_parent');
    marker('ac', cc, ac, 'anchor_child');
  }
  flush();
}
