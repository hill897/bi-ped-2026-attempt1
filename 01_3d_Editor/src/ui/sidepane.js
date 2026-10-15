// The column next to the inspector: tabs for References and Joints (preview sliders).

import { el } from './widgets.js';
import { setupRefs } from './refs.js';
import { setupJointsPane } from './joints.js';

const TABS = [['refs', 'References'], ['joints', 'Joints']];

export function setupSidePane(container, hooks) {
  let tab = 'refs';
  try { tab = localStorage.getItem('prim-side-tab') || 'refs'; } catch { /* storage off */ }
  if (!TABS.some(([k]) => k === tab)) tab = 'refs';

  const bodies = Object.fromEntries(TABS.map(([k]) => [k, el('div', { class: 'pane-body' })]));
  const buttons = TABS.map(([k, label]) => el('button', { class: 'pane-tab', 'data-tab': k, onclick: () => show(k) }, label));
  container.append(el('div', { class: 'pane-tabs' }, ...buttons), ...Object.values(bodies));

  function show(k) {
    tab = k;
    try { localStorage.setItem('prim-side-tab', k); } catch { /* storage off */ }
    for (const b of buttons) b.classList.toggle('on', b.dataset.tab === k);
    for (const [kk, body] of Object.entries(bodies)) body.hidden = kk !== k;
  }

  setupRefs(bodies.refs, hooks);
  setupJointsPane(bodies.joints);
  show(tab);
  return { show };
}
