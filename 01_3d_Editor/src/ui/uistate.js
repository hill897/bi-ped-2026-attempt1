// View / tool state that is NOT part of the assembly file.

import { store } from '../model/doc.js';
import { unitInfo } from '../model/ops.js';

export const ui = {
  gizmo: 'translate',     // translate | rotate | scale
  tool: 'select',         // select | align1 | align2 | point | band1 | band2
  toolData: null,         // e.g. the first pick of a two-click tool
  snap: unitInfo(store.doc).snap,
  rotSnap: 15,            // degrees, 0 = off
  xray: false,
  labels: true,
  sketch: null,           // {link, name} while a sketch is being edited
  hoverRef: null,         // {link, text} while hovering a References chip (set directly, not via set())
  hideSketches: false,    // only draw the sketch being edited / selected
  showRefs: true,         // References column visible
  listeners: new Set(),

  set(patch) {
    Object.assign(this, patch);
    for (const fn of this.listeners) fn();
  },
  subscribe(fn) { this.listeners.add(fn); },
};

// --- status line ------------------------------------------------------------------
let statusTimer = null;

/** Show a message in the footer; kind = '' | 'err' | 'ok'. */
export function status(msg, kind = '') {
  const el = document.querySelector('#status .msg');
  if (!el) return;
  el.textContent = msg;
  el.className = `msg ${kind}`;
  clearTimeout(statusTimer);
  if (msg) statusTimer = setTimeout(() => { el.textContent = ''; }, kind === 'err' ? 8000 : 4000);
}

/** Run an edit, turning thrown errors into a status message instead of a crash. */
export function tryEdit(fn, opts) {
  try {
    store.edit(fn, opts);
    return true;
  } catch (e) {
    status(e.message, 'err');
    return false;
  }
}
