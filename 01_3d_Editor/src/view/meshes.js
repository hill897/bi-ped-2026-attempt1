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

  view.ground.visible = doc.scene?.ground_plane !== false;
  content.updateMatrixWorld(true);
  return { pickables, objects };
}
