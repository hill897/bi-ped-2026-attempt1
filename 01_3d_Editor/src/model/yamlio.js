// Load / save the assembly YAML.
// Reading uses the `yaml` package (YAML 1.2 core schema, so `axis: y` stays the string "y").
// Writing is a small purpose-built emitter so the file reads like the hand-written
// ones: block style for sections / links / shapes / joints, flow style for the
// short geometry maps and [x, y, z] lists, and numbers PyYAML (YAML 1.1) reads back
// as numbers (no `1e4`, which PyYAML would read as a string).

import { parse } from 'yaml';

export function loadYaml(text) {
  const doc = parse(text) ?? {};
  if (typeof doc !== 'object' || Array.isArray(doc)) throw new Error('top level of the file must be a map');
  return doc;
}

// --- scalars -------------------------------------------------------------------
const PLAIN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED = /^(true|false|yes|no|on|off|null)$/i;

export function fmtNum(n) {
  if (!Number.isFinite(n)) return n > 0 ? '.inf' : n < 0 ? '-.inf' : '.nan';
  const s = String(n);
  if (!/e/i.test(s)) return s;
  // PyYAML only reads exponents with a dot and a signed exponent: 1.0e+21, 2.5e-07
  const [m, e] = n.toExponential().split('e');
  return `${m.includes('.') ? m : m + '.0'}e${/^[+-]/.test(e) ? e : '+' + e}`;
}

function scalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean') return String(v);
  if (typeof v === 'number') return fmtNum(v);
  const s = String(v);
  return PLAIN.test(s) && !RESERVED.test(s) ? s : JSON.stringify(s);
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isScalar = (v) => v === null || typeof v !== 'object';

function flow(v) {
  if (Array.isArray(v)) return `[${v.map(flow).join(', ')}]`;
  if (isObj(v)) return `{${Object.entries(v).map(([k, x]) => `${scalar(k)}: ${flow(x)}`).join(', ')}}`;
  return scalar(v);
}

// --- key order -------------------------------------------------------------------
const ORDER = {
  top: ['schema_version', 'units', 'defaults', 'materials', 'links', 'joints', 'bands', 'mirrors', 'scene'],
  link: ['source', 'color', 'shapes', 'sketches', 'points', 'check'],
  sketch: ['shape', 'face', 'plane', 'at', 'points', 'lines'],
  shape: ['box', 'sphere', 'cylinder', 'capsule', 'ellipsoid', 'mesh', 'mirror', 'plane', 'rotate', 'material', 'cfg'],
  geom: ['from', 'to', 'min', 'center', 'bottom_center', 'top_center', 'axis', 'length', 'size', 'diameter', 'file', 'file_units'],
  joint: ['type', 'parent', 'child', 'anchor_parent', 'anchor_child', 'axis', 'child_rotate', 'start'],
  band: ['a', 'b', 'rest_length', 'stiffness', 'damping'],
  check: ['bbox', 'ignore', 'tol'],
  ends: ['link', 'point'],
  box2: ['from', 'to'],
  mirror: ['source', 'plane', 'at', 'rename'],
};

function ordered(obj, order) {
  const keys = Object.keys(obj);
  return [...order.filter((k) => keys.includes(k)), ...keys.filter((k) => !order.includes(k))];
}

/** Which key order applies to the map at `path`. */
function orderFor(path) {
  const [s0, , s2, , s4] = path;
  const d = path.length;
  if (d === 0) return ORDER.top;
  if (s0 === 'links') {
    if (d === 2) return ORDER.link;
    if (d === 4 && s2 === 'shapes') return ORDER.shape;
    if (d === 5 && s2 === 'shapes' && s4 !== 'cfg') return ORDER.geom;
    if (d === 3 && s2 === 'check') return ORDER.check;
    if (d === 4 && s2 === 'sketches') return ORDER.sketch;
    if (d === 4 && s2 === 'check') return ORDER.box2;
  }
  if (s0 === 'joints' && d === 2) return ORDER.joint;
  if (s0 === 'bands' && d === 2) return ORDER.band;
  if (s0 === 'bands' && d === 3) return ORDER.ends;
  if (s0 === 'mirrors' && d === 2) return ORDER.mirror;
  return [];
}

/** Maps that are always written in block style (one key per line). */
function forceBlock(path) {
  const d = path.length, [s0, , s2] = path;
  if (d <= 1) return true;
  if (d === 2) return ['links', 'joints', 'bands', 'mirrors', 'scene'].includes(s0);
  if (d === 3) return s0 === 'links' && ['shapes', 'points', 'sketches'].includes(s2);
  if (d === 4) return s0 === 'links' && (s2 === 'shapes' || s2 === 'sketches');
  if (d === 5) return s0 === 'links' && s2 === 'sketches';
  return false;
}

/** Blank line between entries of these maps. */
function spaced(path) {
  const d = path.length, [s0, , s2] = path;
  if (d === 1) return ['links', 'joints', 'bands', 'mirrors'].includes(s0);
  if (d === 2) return s0 === 'links';
  if (d === 3) return s0 === 'links' && (s2 === 'shapes' || s2 === 'sketches');
  return false;
}

const WIDTH = 100;

function sortedCopy(v, path) {
  if (Array.isArray(v)) return v.map((x, i) => sortedCopy(x, [...path, i]));
  if (!isObj(v)) return v;
  const out = {};
  for (const k of ordered(v, orderFor(path))) out[k] = sortedCopy(v[k], [...path, k]);
  return out;
}

function block(map, path, indent, lines) {
  const pad = ' '.repeat(indent);
  const keys = Object.keys(map);
  keys.forEach((k, i) => {
    const v = map[k], p = [...path, k], key = scalar(k);
    if (i > 0 && spaced(path)) lines.push('');
    if (isScalar(v)) {
      lines.push(`${pad}${key}: ${scalar(v)}`);
      return;
    }
    const empty = Array.isArray(v) ? v.length === 0 : Object.keys(v).length === 0;
    const f = flow(v);
    if (empty || (!forceBlock(p) && pad.length + key.length + 2 + f.length <= WIDTH)) {
      lines.push(`${pad}${key}: ${f}`);
      return;
    }
    lines.push(`${pad}${key}:`);
    if (Array.isArray(v)) {
      for (const x of v) lines.push(`${pad}  - ${isScalar(x) ? scalar(x) : flow(x)}`);
    } else {
      block(v, p, indent + 2, lines);
    }
  });
}

const BANNER = (title) => [
  '',
  '# -----------------------------------------------------------------------------',
  `# ${title}`,
  '# -----------------------------------------------------------------------------',
];

const SECTION_TITLES = {
  links: 'LINKS',
  joints: 'JOINTS',
  bands: 'BANDS -- tension-only elastic lines between two link points',
  mirrors: 'MIRRORS -- live mirror images of link chains (the loader builds the copies)',
  scene: 'SCENE -- world-frame starting poses (free-joint links only)',
};

/** Assembly doc -> YAML text. */
export function dumpYaml(doc, title = 'Assembly') {
  const d = sortedCopy(doc, []);
  const lines = [
    '# =============================================================================',
    `# ${title} assembly spec`.padEnd(63) + 'schema_version: 2',
    '#',
    '# Written by the prim assembly editor (01_3d_Editor). Conventions: see',
    '# 00_Build_Files/assembly_template.yaml. Comments are not kept when the editor',
    '# saves this file -- keep notes in the `source:` fields instead.',
    '# =============================================================================',
    '',
  ];
  for (const k of Object.keys(d)) {
    if (SECTION_TITLES[k]) lines.push(...BANNER(SECTION_TITLES[k]));
    else if (k !== Object.keys(d)[0]) lines.push('');
    block({ [k]: d[k] }, [], 0, lines);
  }
  return lines.join('\n') + '\n';
}
