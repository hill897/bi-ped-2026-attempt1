// Numbers and expressions, exactly as the Python loader reads them:
//   3   "3/4"   "12-5/8"   "-5/16"   "flat_base.x_max - 3/4"   "(a.x_min + a.x_max) / 2"
// References (the link resolver decides what they mean):
//   <shape>.x_min | x_mid | x_max | x_size     (y, z too)  envelope in the link frame
//   <shape>.diameter | <shape>.length                       sphere / cylinder / capsule
//   <sketch>.u_min | u_mid | u_max (v too)                  edges of the face it is drawn on
//   <sketch>.<point>.x | y | z | u | v                      a sketch point
//   <sketch>.<line>.length | angle                          a sketch line
//   <link>.<any of the above>                               from another link, measured in THIS
//                                                           link's frame at the rest pose
// A small recursive-descent parser -- no eval.

const MIXED = /(?<![\w.])(\d+)-(\d+\/\d+)/g;                                    // "12-5/8" -> "(12+5/8)"
const REF_G = /(?<![\w.])[A-Za-z_]\w*(?:\.[A-Za-z_]\w*){1,3}(?![\w.])/g;        // "a.x_max", "sk.p1.u", "leg.sk.p1.x"
const TOKEN = /\s*(?:(\d+\.?\d*(?:[eE][-+]?\d+)?|\.\d+(?:[eE][-+]?\d+)?)|([A-Za-z_]\w*(?:\.[A-Za-z_]\w*){1,3})(?![\w.])|([A-Za-z_][\w.]*)|([-+*/()]))/y;

function tokenize(s) {
  const out = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < s.length) {
    if (/^\s*$/.test(s.slice(TOKEN.lastIndex))) break;
    const at = TOKEN.lastIndex;
    const m = TOKEN.exec(s);
    if (!m) throw new Error(`can't read "${s.slice(at).trim()}"`);
    if (m[1] !== undefined) out.push({ t: 'num', v: parseFloat(m[1]) });
    else if (m[2] !== undefined) out.push({ t: 'ref', v: m[2] });
    else if (m[3] !== undefined) throw new Error(`unknown name "${m[3]}" (refs look like shape.x_min or sketch.point.u)`);
    else out.push({ t: m[4] });
  }
  return out;
}

/** Plain number or expression string -> number. `ref(text)` looks up refs like "plate.x_max". */
export function evalExpr(v, ref) {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') throw new Error(`expected a number, got ${JSON.stringify(v)}`);
  const toks = tokenize(v.replace(MIXED, '($1+$2)'));
  if (!toks.length) throw new Error('empty value');
  let i = 0;
  const peek = () => toks[i]?.t;

  function expr() {
    let x = term();
    while (peek() === '+' || peek() === '-') x = toks[i++].t === '+' ? x + term() : x - term();
    return x;
  }
  function term() {
    let x = unary();
    while (peek() === '*' || peek() === '/') x = toks[i++].t === '*' ? x * unary() : x / unary();
    return x;
  }
  function unary() {
    if (peek() === '-') { i++; return -unary(); }
    if (peek() === '+') { i++; return unary(); }
    return primary();
  }
  function primary() {
    const tk = toks[i++];
    if (!tk) throw new Error('expression ends early');
    if (tk.t === 'num') return tk.v;
    if (tk.t === 'ref') {
      if (!ref) throw new Error(`refs aren't allowed here (${tk.v})`);
      return ref(tk.v);
    }
    if (tk.t === '(') {
      const x = expr();
      if (toks[i++]?.t !== ')') throw new Error('missing ")"');
      return x;
    }
    throw new Error(`unexpected "${tk.t}"`);
  }

  const x = expr();
  if (i < toks.length) throw new Error(`unexpected "${toks[i].t === 'num' ? toks[i].v : toks[i].t}"`);
  if (!Number.isFinite(x)) throw new Error('result is not a finite number');
  return x;
}

export function evalVec(v, ref) {
  if (!Array.isArray(v) || v.length !== 3) throw new Error(`expected [x, y, z], got ${JSON.stringify(v)}`);
  return v.map((x) => evalExpr(x, ref));
}

/**
 * Refs used by a value: [{parts, shape, item, leaf, text}]. `shape` is the first name (a shape,
 * a sketch, or a link for cross-link refs), `item` the name before the leaf in 3+ part refs.
 */
export function refsOf(v) {
  if (typeof v !== 'string') return [];
  return [...v.matchAll(REF_G)].map((m) => {
    const parts = m[0].split('.');
    return { parts, shape: parts[0], item: parts.length >= 3 ? parts[parts.length - 2] : undefined, leaf: parts[parts.length - 1], text: m[0] };
  });
}

export const hasRef = (v) => refsOf(v).length > 0;

/**
 * Rename inside an expression: every ref that starts with `path` (and goes deeper than it)
 * gets its last path name replaced. renamePath(v, ['leg', 'thigh'], 'femur'):
 *   "leg.thigh.x_max" -> "leg.femur.x_max";   "leg.thigh" (no leaf) and "thigh.x_max" stay.
 */
export function renamePath(v, path, to) {
  if (typeof v !== 'string') return v;
  return v.replace(REF_G, (m) => {
    const parts = m.split('.');
    if (parts.length <= path.length || path.some((p, i) => parts[i] !== p)) return m;
    parts[path.length - 1] = to;
    return parts.join('.');
  });
}

/** Rename shape / sketch (or link) `from` -> `to` where it is the first name of a ref. */
export const renameRef = (v, from, to) => renamePath(v, [from], to);

/** Rename a sketch's point / line `from` -> `to` inside an expression ("sk.p1.u" -> "sk.hole.u"). */
export const renameSketchItem = (v, sketch, from, to) => renamePath(v, [sketch, from], to);

// --- writing numbers back -----------------------------------------------------

function gcd(a, b) { return b ? gcd(b, a % b) : a; }

/**
 * Number -> what a human would type off a drawing: 3, "3/4", "12-5/8", "-5/16".
 * Exact 64ths become fractions; anything else a plain decimal (never an exponent).
 */
export function formatLen(v) {
  const r = Math.round(v * 64);
  if (Math.abs(v * 64 - r) < 1e-6) {
    if (r % 64 === 0) return r / 64;
    const sign = r < 0 ? '-' : '';
    const a = Math.abs(r);
    const whole = Math.floor(a / 64);
    let num = a % 64, den = 64;
    const g = gcd(num, den);
    num /= g; den /= g;
    return whole ? `${sign}${whole}-${num}/${den}` : `${sign}${num}/${den}`;
  }
  return Number(v.toFixed(6));
}

/** Angles: plain degrees, rounded to 1/1000. */
export const formatAngle = (v) => Number((Math.abs(v) < 5e-4 ? 0 : v).toFixed(3));

const TRAILING = /\s*([+-])\s*(\d+-\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?|\.\d+)\s*$/;

/** `base + off` as text: "plate.z_max + 1-1/2", "plate.z_max - 3/4", or just base. */
export function exprPlus(base, off) {
  if (Math.abs(off) < 1e-9) return base;
  const lit = formatLen(Math.abs(off));
  return `${base} ${off < 0 ? '-' : '+'} ${lit}`;
}

/**
 * Split a value into what it is measured from and by how much:
 *   "sk.u_min + 2"  -> {base: "sk.u_min", off: 2}       3/4 -> {base: null, off: 0.75}
 *   "sk.p1.u"       -> {base: "sk.p1.u", off: 0}        "(a.x_max + b.x_min) / 2" -> {base: <it>, off: 0}
 * `ref` (optional) is used to make sure the trailing literal really is a top-level term.
 */
export function splitOffset(v, ref) {
  if (typeof v === 'number') return { base: null, off: v };
  if (!hasRef(v)) return { base: null, off: evalExpr(v) };
  const m = v.match(TRAILING);
  if (m) {
    const base = v.slice(0, m.index).trim(), off = (m[1] === '-' ? -1 : 1) * evalExpr(m[2]);
    if (hasRef(base)) {
      try {
        if (!ref || Math.abs(evalExpr(base, ref) + off - evalExpr(v, ref)) < 1e-9) return { base, off };
      } catch { /* not a clean split */ }
    }
  }
  return { base: v.trim(), off: 0 };
}

/**
 * Add `d` to a value, keeping any shape refs:
 *   16, d=1/2                     -> "16-1/2"
 *   "plate.z_max", d=1-1/2        -> "plate.z_max + 1-1/2"
 *   "plate.z_max - 3/4", d=1/4    -> "plate.z_max - 1/2"
 */
export function addOffset(v, d, ref) {
  if (Math.abs(d) < 1e-9) return v;
  if (!hasRef(v)) return formatLen(evalExpr(v, ref) + d);
  const m = v.match(TRAILING);
  if (m) {
    const base = v.slice(0, m.index);
    // Only fold into the trailing literal when it is a top-level term of the expression.
    const off = (m[1] === '-' ? -1 : 1) * evalExpr(m[2]);
    const folded = exprPlus(base, off + d);
    try {
      if (Math.abs(evalExpr(folded, ref) - (evalExpr(v, ref) + d)) < 1e-6) return folded;
    } catch { /* fall through and append */ }
  }
  return exprPlus(v, d);
}

/** Text typed in an input -> YAML value: plain numbers stay numbers, everything else a string. */
export function parseField(text) {
  const s = String(text).trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

/** YAML value -> text for an input box. */
export const fieldText = (v) => (v === undefined || v === null ? '' : String(v));

/** Pretty display of a resolved number, e.g. 12.625 -> 12-5/8 */
export function showLen(v) {
  const f = formatLen(v);
  return typeof f === 'number' ? String(Number(f.toFixed(4))) : f;
}
