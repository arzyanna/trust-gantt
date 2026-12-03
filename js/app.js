// Main app: state, the task table, and every editing action.

import {
  addDays, diffDays, spanDays, todayISO, isISODate, fmtDate, fmtDateTime,
  escapeHtml, initials, PERSON_COLORS, clamp, uid,
} from './util.js';
import {
  STATUSES, newTask, buildTree, flatten, descendantIds, isDescendant,
  canHaveChildren, filterTasks, orderBetween, siblingsOf, DEFAULT_TASK_DAYS,
  depConflict, earliestStartAfter, dependsOnTransitively, successorsOf,
} from './model.js';
import { LocalStore } from './store.js';
import { firebaseConfig, chartId, useEmulators, emulatorConfig } from './config.js';
import { sampleData } from './sample.js';
import { Timeline, ZOOMS } from './timeline.js';

// ---- Icons ----------------------------------------------------------------

const svg = (d, extra = '') =>
  `<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" ${extra}>${d}</svg>`;
const ICON = {
  chevron: svg('<path d="M6 3.5 10.5 8 6 12.5"/>'),
  plus: svg('<path d="M8 3v10M3 8h10"/>'),
  diamond: svg('<path d="M8 2.5 13.5 8 8 13.5 2.5 8Z"/>'),
  edit: svg('<path d="M10.5 2.5l3 3L6 13H3v-3z"/>'),
  trash: svg('<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/>'),
};

// ---- State ----------------------------------------------------------------

// Set at startup: a LocalStore (local mode) or a FirestoreStore (shared).
let store = null;

const UI_KEY = 'gantt.ui.v1';
const ui = loadUI();

let state = { tasks: new Map(), people: new Map(), meta: {} };
let tree = { roots: [], byId: new Map() };
let visibleRows = [];
let filterInfo = null;
let pendingFocus = null; // { id, field, select, at }

function loadUI() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(UI_KEY) || '{}'); } catch { /* ignore */ }
  return {
    collapsed: new Set(saved.collapsed || []),
    filter: saved.filter || '',
    zoom: ZOOMS[saved.zoom] ? saved.zoom : 'week',
    gridW: Number(saved.gridW) || null,
    selectedId: null,
    detailsOpen: false,
  };
}

function saveUI() {
  localStorage.setItem(UI_KEY, JSON.stringify({
    collapsed: [...ui.collapsed], filter: ui.filter, zoom: ui.zoom, gridW: ui.gridW,
  }));
}

const $ = (sel) => document.querySelector(sel);
const els = {
  rows: $('#rows'),
  empty: $('#empty'),
  filteredEmpty: $('#filtered-empty'),
  title: $('#project-title'),
  filter: $('#person-filter'),
  details: $('#details'),
  popover: $('#popover'),
  peopleDialog: $('#people-dialog'),
  peopleList: $('#people-list'),
  toast: $('#toast'),
  importFile: $('#import-file'),
  chart: $('#chart'),
  gridScroll: $('.grid-scroll'),
  splitter: $('#splitter'),
  tlScroll: $('#tl-scroll'),
};

const timeline = new Timeline({
  scroll: els.tlScroll,
  header: $('#tl-header'),
  body: $('#tl-body'),
  onSelect: (id) => selectRow(id),
  onOpen: (id) => openDetails(id),
  onMoveTask: (id, mode, delta) => moveTaskDates(id, mode, delta),
  canLink: (fromId, toId) => canLink(fromId, toId),
  onLink: (fromId, toId) => link(fromId, toId),
  onLinkClick: (fromId, toId) => {
    const a = state.tasks.get(fromId)?.title || 'Untitled';
    const b = state.tasks.get(toId)?.title || 'Untitled';
    if (confirm(`Remove the dependency "${a}" → "${b}"?`)) unlink(fromId, toId);
  },
});

// ---- Rendering --------------------------------------------------------------

// Replacing a focused input fires blur/change events, which can save and ask
// for another render while one is in progress. Queue it instead of nesting.
let rendering = false;
let renderQueued = false;

function render() {
  if (rendering) {
    renderQueued = true;
    return;
  }
  rendering = true;
  try {
    renderNow();
  } finally {
    rendering = false;
  }
  if (renderQueued) {
    renderQueued = false;
    render();
  }
}

function renderNow() {
  tree = buildTree(state.tasks);

  // Forget collapsed ids for tasks that no longer exist.
  for (const id of ui.collapsed) if (!tree.byId.has(id)) ui.collapsed.delete(id);
  if (ui.selectedId && !tree.byId.has(ui.selectedId)) ui.selectedId = null;
  if (ui.filter && ui.filter !== '__none' && !filterGroup() && !state.people.has(ui.filter)) ui.filter = '';
  if (filterGroup() && !groupNames().includes(filterGroup())) ui.filter = '';

  filterInfo = null;
  if (ui.filter) {
    const group = filterGroup();
    const inGroup = group && new Set([...state.people.values()].filter((p) => personGroup(p) === group).map((p) => p.id));
    const pred = ui.filter === '__none'
      ? (t, n) => !n.children.length && t.assignees.length === 0
      : group
        ? (t) => t.assignees.some((a) => inGroup.has(a))
        : (t) => t.assignees.includes(ui.filter);
    filterInfo = filterTasks(tree.byId, pred);
  }
  visibleRows = flatten(tree.roots, ui.collapsed, filterInfo?.include);

  renderRows();
  els.chart.classList.toggle('no-tasks', state.tasks.size === 0);
  if (state.tasks.size > 0) {
    const rowH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--row-total')) || 37;
    timeline.render({
      tree, rows: visibleRows, people: state.people, selectedId: ui.selectedId, filterInfo, zoom: ui.zoom, rowH,
      colorOf: taskColor,
    });
  }
  document.querySelectorAll('[data-zoom]').forEach((b) => b.classList.toggle('on', b.dataset.zoom === ui.zoom));
  els.empty.hidden = state.tasks.size > 0;
  els.filteredEmpty.hidden = !(state.tasks.size > 0 && visibleRows.length === 0);

  if (document.activeElement !== els.title) els.title.value = state.meta.title || '';
  document.title = `${state.meta.title || 'Untitled project'} · Team Gantt`;

  renderFilterOptions();
  renderDetails();
  if (!els.popover.hidden) renderPopover();
  if (els.peopleDialog.open) renderPeopleList();
}

// Rows are updated in place, cell by cell, so typing in one input is not
// interrupted when other parts of the table change.
const rowCache = new Map(); // id -> { el, cells: string[] }
const CELL_CLASSES = ['c-handle', 'c-title', 'c-assignees', 'c-start', 'c-end', 'c-days num', 'c-progress', 'c-status', 'c-actions'];
let deferredRender = false;

function renderRows() {
  const container = els.rows;
  const focus = captureFocus();
  const seen = new Set();

  visibleRows.forEach((node, i) => {
    const id = node.task.id;
    seen.add(id);
    let entry = rowCache.get(id);
    if (!entry) {
      const el = document.createElement('div');
      el.dataset.id = id;
      el.setAttribute('role', 'row');
      for (const c of CELL_CLASSES) {
        const cell = document.createElement('div');
        cell.className = `cell ${c}`;
        el.appendChild(cell);
      }
      entry = { el, cells: [] };
      rowCache.set(id, entry);
    }

    const cls = rowClass(node);
    if (entry.el.className !== cls) entry.el.className = cls;
    entry.el.setAttribute('aria-level', node.depth + 1);
    if (node.isSummary) entry.el.setAttribute('aria-expanded', String(!ui.collapsed.has(id)));
    else entry.el.removeAttribute('aria-expanded');

    rowCells(node).forEach((html, k) => {
      if (entry.cells[k] === html) return;
      const cell = entry.el.children[k];
      // A date input loses its typing position if replaced, so leave it
      // alone while it has focus and catch up when it loses focus.
      if (focus && cell.contains(focus.el) && focus.el.type === 'date') {
        deferredRender = true;
        return;
      }
      cell.innerHTML = html;
      entry.cells[k] = html;
    });

    if (container.children[i] !== entry.el) container.insertBefore(entry.el, container.children[i] || null);
  });

  for (const [id, entry] of rowCache) {
    if (!seen.has(id)) {
      entry.el.remove();
      rowCache.delete(id);
    }
  }

  restoreFocus(focus);
}

function rowClass(node) {
  const t = node.task;
  const c = ['row'];
  if (node.isSummary) c.push('summary');
  if (t.type === 'milestone') c.push('milestone');
  if (t.id === ui.selectedId) c.push('selected');
  if (filterInfo && !filterInfo.matches.has(t.id)) c.push('context');
  return c.join(' ');
}

function rowCells(node) {
  const t = node.task;
  const id = t.id;
  const isMs = t.type === 'milestone';
  const leaf = !node.isSummary;
  const open = !ui.collapsed.has(id);

  const handle = '<span title="Drag to move or nest" draggable="true" class="drag">⠿</span>';

  const toggle = node.isSummary
    ? `<button class="toggle${open ? ' open' : ''}" data-act="toggle" aria-label="${open ? 'Collapse' : 'Expand'}">${ICON.chevron}</button>`
    : '<span class="toggle-spacer"></span>';
  const kind = node.isSummary ? 'summary' : isMs ? 'milestone' : 'task';
  const kindLabel = node.isSummary ? 'Summary task' : isMs ? 'Milestone' : 'Task';
  const c = taskColor(node);
  const color = c ? ` style="--c:${escapeHtml(c)}"` : '';
  const title = `<div class="title-wrap" style="--depth:${node.depth}">${toggle}`
    + `<span class="type-icon ${kind}"${color} data-act="details" title="${kindLabel}: open details"></span>`
    + `<input class="cell-input title-input" data-field="title" value="${escapeHtml(t.title)}" placeholder="Untitled" aria-label="Title">`
    + '</div>';

  const assignees = `<button class="avatars" data-act="assign" title="Assign people">${avatarsHTML(t.assignees)}</button>`;

  let start;
  let end;
  let days;
  if (node.isSummary) {
    const tip = !node.fixed
      ? 'Calculated from its subtasks. Type a date to set it yourself.'
      : node.outside
        ? 'Set by hand, and some subtasks fall outside these dates.'
        : "Set by hand. To go back to the subtasks' dates, open the details.";
    const cls = `cell-input${node.fixed ? '' : ' auto'}${node.outside ? ' outside' : ''}`;
    const attrs = `class="${cls}" title="${escapeHtml(tip)}"`;
    start = `<input type="date" ${attrs} data-field="start" value="${node.start}" aria-label="Start date" required>`;
    end = `<input type="date" ${attrs} data-field="end" value="${node.end}" min="${node.start}" aria-label="End date" required>`;
    days = `<input type="number" ${attrs} data-field="days" value="${spanDays(node.start, node.end)}" min="1" step="1" aria-label="Length in days">`;
  } else if (isMs) {
    start = `<input type="date" class="cell-input" data-field="start" value="${t.start}" aria-label="Milestone date" required>`;
    end = '<span class="badge">Milestone</span>';
    days = '<span class="calc right">—</span>';
  } else {
    start = `<input type="date" class="cell-input" data-field="start" value="${t.start}" aria-label="Start date" required>`;
    end = `<input type="date" class="cell-input" data-field="end" value="${t.end}" min="${t.start}" aria-label="End date" required>`;
    days = `<input type="number" class="cell-input" data-field="days" value="${spanDays(t.start, t.end)}" min="1" step="1" aria-label="Length in days">`;
  }

  const pct = node.progress;
  const bar = `<div class="pbar${pct >= 100 ? ' done' : ''}"><i style="width:${pct}%"></i></div>`;
  const progress = leaf && !isMs
    ? `<div class="prog">${bar}<input type="number" class="cell-input" data-field="progress" value="${pct}" min="0" max="100" step="5" aria-label="Percent complete"></div>`
    : `<div class="prog">${bar}<span class="calc"${node.isSummary ? ' title="Calculated from subtasks"' : ''}>${pct}%</span></div>`;

  const status = leaf ? statusSelect(t.status) : statusPill(node.status, true);

  const actions = [
    canHaveChildren(t) ? `<button class="icon-btn" data-act="add-sub" title="Add subtask">${ICON.plus}</button>` : '',
    canHaveChildren(t) ? `<button class="icon-btn" data-act="add-ms" title="Add milestone inside">${ICON.diamond}</button>` : '',
    `<button class="icon-btn" data-act="details" title="Edit details">${ICON.edit}</button>`,
    `<button class="icon-btn danger" data-act="delete" title="Delete">${ICON.trash}</button>`,
  ].join('');

  return [handle, title, assignees, start, end, days, progress, status, actions];
}

/**
 * A task's colour: the one picked in its details if there is one, otherwise
 * the colour most of its assigned people have (on a tie, whoever is listed
 * first). Summary tasks keep their own dark style unless a colour is picked.
 */
function taskColor(node) {
  const t = node.task;
  const picked = pickedColor(t);
  if (picked || node.isSummary) return picked;
  const g = mainGroup(t);
  return g ? groupColor(g) : '';
}

/**
 * The colour picked in a task's details: a colour, or "group:Name" to follow
 * that group's colour (if the group still exists).
 */
function pickedColor(t) {
  if (!t.color) return '';
  if (!t.color.startsWith('group:')) return t.color;
  const g = t.color.slice(6);
  return [...state.people.values()].some((p) => personGroup(p) === g) ? groupColor(g) : '';
}

/** The group most of a task's assigned people are in (first listed wins a tie). */
function mainGroup(t) {
  const counts = new Map();
  let best = '';
  let bestN = 0;
  for (const id of t.assignees) {
    const g = personGroup(state.people.get(id) || {});
    if (!g) continue;
    const n = (counts.get(g) || 0) + 1;
    counts.set(g, n);
    if (n > bestN) {
      best = g;
      bestN = n;
    }
  }
  return best;
}

function avatarHTML(p) {
  return `<span class="avatar" style="--c:${escapeHtml(personColor(p))}" title="${escapeHtml(p.name)}">${escapeHtml(initials(p.name))}</span>`;
}

function avatarsHTML(ids) {
  const people = ids.map((id) => state.people.get(id)).filter(Boolean);
  if (!people.length) return '<span class="add-hint">+ assign</span>';
  const shown = people.slice(0, 3).map(avatarHTML).join('');
  const more = people.length > 3
    ? `<span class="avatar more" title="${escapeHtml(people.slice(3).map((p) => p.name).join(', '))}">+${people.length - 3}</span>`
    : '';
  return shown + more;
}

function statusSelect(status) {
  const opts = STATUSES.map((s) => `<option value="${s.id}"${s.id === status ? ' selected' : ''}>${s.label}</option>`).join('');
  return `<select class="status-select s-${status}" data-field="status" aria-label="Status">${opts}</select>`;
}

function statusPill(status, derived = false) {
  const label = STATUSES.find((s) => s.id === status)?.label ?? status;
  return `<span class="status-pill s-${status}${derived ? ' derived' : ''}"${derived ? ' title="Calculated from subtasks"' : ''}>${label}</span>`;
}

// ---- Focus handling ---------------------------------------------------------

function captureFocus() {
  const el = document.activeElement;
  if (!el || !els.rows.contains(el) || !el.dataset.field) return null;
  const row = el.closest('[data-id]');
  let sel = null;
  try { sel = [el.selectionStart, el.selectionEnd]; } catch { /* not supported on this input type */ }
  return { el, id: row?.dataset.id, field: el.dataset.field, value: el.value, dirty: el.dataset.dirty === '1', sel };
}

function restoreFocus(focus) {
  if (pendingFocus) {
    const target = fieldEl(pendingFocus.id, pendingFocus.field);
    if (target) {
      target.focus();
      if (pendingFocus.select && target.select) target.select();
      target.scrollIntoView({ block: 'nearest' });
      pendingFocus = null;
      return;
    }
    // With a shared store the new row can arrive a moment later; keep waiting briefly.
    if (Date.now() - (pendingFocus.at || 0) > 3000) pendingFocus = null;
  }
  if (!focus || document.activeElement === focus.el) return;
  const target = fieldEl(focus.id, focus.field);
  if (!target) return;
  target.focus({ preventScroll: true });
  if (focus.dirty) {
    target.value = focus.value;
    target.dataset.dirty = '1';
  }
  if (focus.sel && focus.sel[0] != null) {
    try { target.setSelectionRange(focus.sel[0], focus.sel[1]); } catch { /* ignore */ }
  }
}

function fieldEl(id, field) {
  return els.rows.querySelector(`[data-id="${CSS.escape(id)}"] [data-field="${field}"]`);
}

function focusTitle(id, select = true) {
  pendingFocus = { id, field: 'title', select, at: Date.now() };
}

// ---- Editing ----------------------------------------------------------------

/** Turn an edit of one field into a patch for the task (or null if nothing changes). */
function patchFor(task, field, raw) {
  switch (field) {
    case 'title': {
      const title = String(raw).trim();
      return title === task.title ? null : { title };
    }
    case 'notes':
      return raw === task.notes ? null : { notes: raw };
    case 'start': {
      if (!isISODate(raw)) return null;
      if (task.type === 'milestone') return { start: raw, end: raw };
      // The end stays put, unless the new start is after it.
      return { start: raw, end: raw > task.end ? raw : task.end };
    }
    case 'end': {
      if (!isISODate(raw)) return null;
      return { end: raw < task.start ? task.start : raw };
    }
    case 'days': {
      const n = Math.round(Number(raw));
      if (!Number.isFinite(n) || n < 1) return null;
      return { end: addDays(task.start, n - 1) };
    }
    case 'progress': {
      const progress = clamp(Math.round(Number(raw) || 0), 0, 100);
      const patch = { progress };
      if (progress === 100) patch.status = 'done';
      else if (task.status === 'done') patch.status = 'in-progress';
      else if (progress > 0 && task.status === 'todo') patch.status = 'in-progress';
      return patch;
    }
    case 'status': {
      const patch = { status: raw };
      if (raw === 'done') patch.progress = 100;
      else if (task.status === 'done' && task.progress === 100) patch.progress = raw === 'todo' ? 0 : 90;
      return patch;
    }
    case 'color':
      return { color: raw };
    case 'type':
      if (raw === task.type) return null;
      return { type: raw, end: raw === 'milestone' ? task.start : addDays(task.start, DEFAULT_TASK_DAYS - 1) };
    default:
      return null;
  }
}

function commitField(id, field, raw) {
  const task = state.tasks.get(id);
  if (!task) return;
  const node = tree.byId.get(id);
  const patch = node?.isSummary && ['start', 'end', 'days'].includes(field)
    ? summaryDatesPatch(node, field, raw)
    : patchFor(task, field, raw);
  if (patch) store.patchTasks([{ id, patch }]);
  else render(); // put the stored value back into the input
}

/** Typing a date on a summary task fixes its dates (the subtasks don't move). */
function summaryDatesPatch(node, field, raw) {
  const p = patchFor({ ...node.task, type: 'task', start: node.start, end: node.end }, field, raw);
  if (!p) return null;
  const start = p.start ?? node.start;
  const end = p.end ?? node.end;
  if (node.fixed && start === node.start && end === node.end) return null;
  return { start, end, fixedDates: true };
}

function toggleAssignee(id, personId) {
  const task = state.tasks.get(id);
  if (!task) return;
  const has = task.assignees.includes(personId);
  const assignees = has ? task.assignees.filter((a) => a !== personId) : [...task.assignees, personId];
  store.patchTasks([{ id, patch: { assignees } }]);
}

/**
 * Where to put a task so it lands at `index` among `siblings` (which must not
 * include the task being moved). Renumbers the siblings if they have run out
 * of room between their order values.
 */
function placement(parentId, siblings, index) {
  const a = siblings[index - 1]?.task.order ?? null;
  const b = siblings[index]?.task.order ?? null;
  if (a != null && b != null && b - a < 1e-6) {
    const patches = siblings.map((s, k) => ({ id: s.task.id, patch: { order: (k + 1 + (k >= index ? 1 : 0)) * 1024 } }));
    return { parentId, order: (index + 1) * 1024, patches };
  }
  return { parentId, order: orderBetween(a, b), patches: [] };
}

function addTask({ type = 'task', parentId = null, index = null, start = null }) {
  const parent = parentId ? tree.byId.get(parentId) : null;
  if (parent && !canHaveChildren(parent.task)) {
    toast("Milestones can't have subtasks.");
    return null;
  }
  const siblings = parent ? parent.children : tree.roots;
  const at = index ?? siblings.length;
  const place = placement(parentId, siblings, at);

  let date = start;
  if (!date && parent) date = type === 'milestone' ? parent.end : parent.start;
  const fields = { type, parentId, order: place.order, start: date || todayISO() };
  // A subtask of a person's task starts out assigned to the same people.
  if (parent && !parent.isSummary) fields.assignees = [...parent.task.assignees];
  const task = newTask(fields);

  if (parent) ui.collapsed.delete(parent.task.id);
  // Keep the new task visible when a person filter is on.
  if (ui.filter && ui.filter !== '__none' && !filterGroup()) task.assignees = [...new Set([...task.assignees, ui.filter])];
  ui.selectedId = task.id;
  saveUI();
  focusTitle(task.id);
  if (place.patches.length) store.patchTasks(place.patches);
  store.putTask(task);
  return task;
}

function addSiblingAfter(id, type = 'task') {
  const node = tree.byId.get(id);
  if (!node) return addTask({ type });
  const sibs = siblingsOf(tree, node);
  return addTask({
    type,
    parentId: node.parent?.task.id ?? null,
    index: sibs.indexOf(node) + 1,
    start: type === 'milestone' ? node.end : node.start,
  });
}

function addChild(id, type = 'task') {
  return addTask({ type, parentId: id });
}

function deleteTask(id) {
  const node = tree.byId.get(id);
  if (!node) return;
  const desc = descendantIds(node);
  const name = node.task.title || 'Untitled';
  const msg = desc.length
    ? `Delete "${name}" and its ${desc.length} subtask${desc.length === 1 ? '' : 's'}?`
    : `Delete "${name}"?`;
  if (!confirm(msg)) return;

  // Move focus to a neighbouring row afterwards.
  const i = visibleRows.indexOf(node);
  const removed = new Set([id, ...desc]);
  const next = visibleRows.slice(i + 1).find((n) => !removed.has(n.task.id)) || visibleRows[i - 1];
  if (ui.selectedId && removed.has(ui.selectedId)) {
    ui.selectedId = next?.task.id ?? null;
  }
  if (next && els.rows.contains(document.activeElement)) focusTitle(next.task.id, false);
  store.deleteTasks([id, ...desc]);
}

function indent(id) {
  const node = tree.byId.get(id);
  if (!node) return;
  const sibs = siblingsOf(tree, node);
  const i = sibs.indexOf(node);
  if (i <= 0) {
    toast('Nothing above to nest under.');
    return;
  }
  const newParent = sibs[i - 1];
  if (!canHaveChildren(newParent.task)) {
    toast("Milestones can't have subtasks.");
    return;
  }
  const place = placement(newParent.task.id, newParent.children, newParent.children.length);
  ui.collapsed.delete(newParent.task.id);
  saveUI();
  store.patchTasks([...place.patches, { id, patch: { parentId: place.parentId, order: place.order } }]);
}

function outdent(id) {
  const node = tree.byId.get(id);
  if (!node?.parent) return;
  const parent = node.parent;
  const psibs = siblingsOf(tree, parent);
  const place = placement(parent.parent?.task.id ?? null, psibs, psibs.indexOf(parent) + 1);
  store.patchTasks([...place.patches, { id, patch: { parentId: place.parentId, order: place.order } }]);
}

function moveBy(id, delta) {
  const node = tree.byId.get(id);
  if (!node) return;
  const sibs = siblingsOf(tree, node);
  const i = sibs.indexOf(node);
  const j = i + delta;
  if (j < 0 || j >= sibs.length) return;
  const others = sibs.filter((s) => s !== node);
  const place = placement(node.parent?.task.id ?? null, others, j);
  store.patchTasks([...place.patches, { id, patch: { order: place.order } }]);
}

function toggleCollapse(id, force) {
  const collapse = force ?? !ui.collapsed.has(id);
  if (collapse) ui.collapsed.add(id);
  else ui.collapsed.delete(id);
  saveUI();
  render();
}

function selectRow(id) {
  if (ui.selectedId === id) return;
  const prev = ui.selectedId && rowCache.get(ui.selectedId);
  if (prev) prev.el.classList.remove('selected');
  ui.selectedId = id;
  const cur = id && rowCache.get(id);
  if (cur) cur.el.classList.add('selected');
  timeline.setSelected(id);
  renderDetails();
}

function openDetails(id) {
  ui.selectedId = id;
  ui.detailsOpen = true;
  render();
  els.details.querySelector('[data-dfield="title"]')?.focus();
}

function closeDetails() {
  ui.detailsOpen = false;
  renderDetails();
}

// ---- Moving dates and dependencies -------------------------------------------

const kindOf = (node) => (node.isSummary ? 'summary' : node.task.type === 'milestone' ? 'milestone' : 'task');

function leafNodes(node) {
  return node.isSummary ? node.children.flatMap(leafNodes) : [node];
}

/** Patches that shift a task (or everything inside a summary task) by some days. */
function shiftPatches(node, delta) {
  const out = [];
  const walk = (n) => {
    // Summary tasks with dates set by hand move along with their subtasks.
    if (!n.isSummary || n.fixed) {
      out.push({ id: n.task.id, patch: { start: addDays(n.start, delta), end: addDays(n.end, delta) } });
    }
    n.children.forEach(walk);
  };
  walk(node);
  return out;
}

/** Called after a bar is dragged on the timeline. */
function moveTaskDates(id, mode, delta) {
  const node = tree.byId.get(id);
  if (!node || !delta) return;
  const t = node.task;
  if (mode === 'move') {
    store.patchTasks(shiftPatches(node, delta));
  } else if (mode === 'start' && !node.isSummary) {
    const start = addDays(t.start, delta);
    store.patchTasks([{ id, patch: { start: start > t.end ? t.end : start } }]);
  } else if (mode === 'end' && !node.isSummary) {
    const end = addDays(t.end, delta);
    store.patchTasks([{ id, patch: { end: end < t.start ? t.start : end } }]);
  }
}

/** Can toId be made to wait for fromId? */
function canLink(fromId, toId) {
  const from = tree.byId.get(fromId);
  const to = tree.byId.get(toId);
  if (!from || !to || fromId === toId) return { ok: false, reason: 'Pick a different task.' };
  if (isDescendant(to, from) || isDescendant(from, to)) {
    return { ok: false, reason: "A task can't depend on its own parent or subtask." };
  }
  if (to.task.dependsOn.includes(fromId)) return { ok: false, reason: 'That dependency already exists.' };
  if (dependsOnTransitively(state.tasks, fromId, toId)) {
    return { ok: false, reason: 'That would make a loop: the tasks would wait for each other.' };
  }
  return { ok: true };
}

function link(fromId, toId) {
  const check = canLink(fromId, toId);
  if (!check.ok) {
    toast(check.reason);
    return;
  }
  const to = state.tasks.get(toId);
  store.patchTasks([{ id: toId, patch: { dependsOn: [...to.dependsOn, fromId] } }]);
  const node = tree.byId.get(toId);
  const from = tree.byId.get(fromId);
  if (node && from && depConflict(from, node)) toast('Added. It currently starts too early, so its arrow is red.');
}

function unlink(fromId, toId) {
  const to = state.tasks.get(toId);
  if (!to) return;
  store.patchTasks([{ id: toId, patch: { dependsOn: to.dependsOn.filter((d) => d !== fromId) } }]);
}

/**
 * Move a task later so it starts after everything it depends on, then do the
 * same for any task waiting on it that now starts too early, and so on down
 * the chain. Saved as one batch.
 */
function fixDependencyDates(id) {
  const tasks = new Map(state.tasks);
  const changed = new Set();
  const heldMilestones = new Set();
  const queue = [id];
  let guard = 0;
  while (queue.length && guard++ < 5000) {
    const cur = queue.shift();
    const t = buildTree(tasks);
    const node = t.byId.get(cur);
    if (!node) continue;
    let earliest = null;
    for (const predId of node.task.dependsOn) {
      const pred = t.byId.get(predId);
      if (!pred) continue;
      const e = earliestStartAfter(pred, node);
      if (!earliest || e > earliest) earliest = e;
    }
    if (!earliest || node.start >= earliest) continue;
    // Milestones are commitments (deadlines, demos): never move one as a
    // side effect. Its arrow turns red instead, so someone can decide.
    if (cur !== id && kindOf(node) === 'milestone') {
      heldMilestones.add(cur);
      continue;
    }
    const delta = diffDays(node.start, earliest);
    for (const leaf of leafNodes(node)) {
      tasks.set(leaf.task.id, { ...leaf.task, start: addDays(leaf.task.start, delta), end: addDays(leaf.task.end, delta) });
      changed.add(leaf.task.id);
    }
    // Anything waiting on this task, its subtasks or the tasks containing it
    // may now start too early.
    const affected = [node, ...leafNodes(node)];
    for (let p = node.parent; p; p = p.parent) affected.push(p);
    for (const n of affected) queue.push(...successorsOf(tasks, n.task.id));
  }
  if (!changed.size) return;
  store.patchTasks([...changed].map((cid) => ({
    id: cid, patch: { start: tasks.get(cid).start, end: tasks.get(cid).end },
  })));
  const moved = changed.size > 1 ? `Moved ${changed.size} tasks later to keep their dependencies in order.` : '';
  const held = heldMilestones.size
    ? ` ${heldMilestones.size === 1 ? 'A milestone was' : `${heldMilestones.size} milestones were`} left in place and now come${heldMilestones.size === 1 ? 's' : ''} too early (red arrow).`
    : '';
  if (moved || held) toast((moved + held).trim());
}

/** Select a task, making sure its row is visible. */
function revealTask(id) {
  const node = tree.byId.get(id);
  if (!node) return;
  for (let p = node.parent; p; p = p.parent) ui.collapsed.delete(p.task.id);
  if (ui.filter && filterInfo && !filterInfo.include.has(id)) ui.filter = '';
  saveUI();
  ui.selectedId = id;
  render();
  rowCache.get(id)?.el.scrollIntoView({ block: 'nearest' });
  timeline.scrollToDate(node.start);
}

// ---- Row events -------------------------------------------------------------

const rowIdOf = (el) => el.closest('[data-id]')?.dataset.id;

els.rows.addEventListener('input', (e) => {
  if (e.target.dataset.field) e.target.dataset.dirty = '1';
});

els.rows.addEventListener('change', (e) => {
  const input = e.target;
  const field = input.dataset.field;
  const id = rowIdOf(input);
  if (!field || !id) return;
  delete input.dataset.dirty;
  commitField(id, field, input.value);
});

els.rows.addEventListener('focusin', (e) => {
  const id = rowIdOf(e.target);
  if (id) selectRow(id);
});

els.rows.addEventListener('focusout', () => {
  if (deferredRender) {
    deferredRender = false;
    setTimeout(render, 0);
  }
});

els.rows.addEventListener('click', (e) => {
  const id = rowIdOf(e.target);
  if (!id) return;
  const actEl = e.target.closest('[data-act]');
  if (!actEl) {
    selectRow(id);
    return;
  }
  switch (actEl.dataset.act) {
    case 'toggle': toggleCollapse(id); break;
    case 'add-sub': addChild(id, 'task'); break;
    case 'add-ms': addChild(id, 'milestone'); break;
    case 'details': openDetails(id); break;
    case 'delete': deleteTask(id); break;
    case 'assign': openPopover(id, actEl); break;
    default: break;
  }
});

els.rows.addEventListener('dblclick', (e) => {
  const id = rowIdOf(e.target);
  if (id && !e.target.closest('input, select, button')) openDetails(id);
});

els.rows.addEventListener('keydown', (e) => {
  const input = e.target;
  const field = input.dataset?.field;
  const id = rowIdOf(input);
  if (!id || !field) return;

  const commitNow = () => {
    if (input.dataset.dirty === '1' || field === 'title') {
      delete input.dataset.dirty;
      const task = state.tasks.get(id);
      const patch = task && patchFor(task, field, input.value);
      if (patch) store.patchTasks([{ id, patch }]);
    }
  };

  if (e.key === 'Enter' && field === 'title') {
    e.preventDefault();
    commitNow();
    addSiblingAfter(id, 'task');
  } else if (e.key === 'Enter' && input.tagName === 'INPUT') {
    e.preventDefault();
    commitNow();
    input.blur();
  } else if (e.key === 'Tab' && field === 'title') {
    e.preventDefault();
    commitNow();
    pendingFocus = { id, field: 'title', select: false };
    if (e.shiftKey) outdent(id);
    else indent(id);
    pendingFocus = null;
  } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    commitNow();
    moveBy(id, e.key === 'ArrowUp' ? -1 : 1);
  } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && (field === 'title')) {
    e.preventDefault();
    commitNow();
    const i = visibleRows.findIndex((n) => n.task.id === id);
    const target = visibleRows[i + (e.key === 'ArrowUp' ? -1 : 1)];
    if (target) fieldEl(target.task.id, field)?.focus();
  } else if (e.key === 'Escape' && input.tagName === 'INPUT') {
    const task = state.tasks.get(id);
    if (task && field === 'title') input.value = task.title;
    delete input.dataset.dirty;
    input.blur();
  }
});

// ---- Drag and drop ----------------------------------------------------------

let drag = null; // { id, overEl, zone }

els.rows.addEventListener('dragstart', (e) => {
  if (!e.target.classList?.contains('drag')) return;
  const id = rowIdOf(e.target);
  if (!id) return;
  drag = { id, overEl: null, zone: null };
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', id);
  const rowEl = rowCache.get(id)?.el;
  if (rowEl) {
    e.dataTransfer.setDragImage(rowEl, 20, 18);
    requestAnimationFrame(() => rowEl.classList.add('dragging'));
  }
});

function clearDropMarks() {
  els.rows.querySelectorAll('.drop-before, .drop-after, .drop-inside')
    .forEach((el) => el.classList.remove('drop-before', 'drop-after', 'drop-inside'));
}

function dropZone(e, targetNode, rowEl) {
  const mover = tree.byId.get(drag.id);
  if (!mover || targetNode === mover || isDescendant(targetNode, mover)) return null;
  const r = rowEl.getBoundingClientRect();
  const y = (e.clientY - r.top) / r.height;
  const canNest = canHaveChildren(targetNode.task);
  if (y < 0.28) return 'before';
  if (y > 0.72 || !canNest) return y < 0.5 ? 'before' : 'after';
  return 'inside';
}

els.rows.addEventListener('dragover', (e) => {
  if (!drag) return;
  const rowEl = e.target.closest('[data-id]');
  const target = rowEl && tree.byId.get(rowEl.dataset.id);
  const zone = target ? dropZone(e, target, rowEl) : null;
  if (rowEl !== drag.overEl || zone !== drag.zone) {
    clearDropMarks();
    if (zone) rowEl.classList.add(`drop-${zone}`);
    drag.overEl = rowEl;
    drag.zone = zone;
  }
  if (zone) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  }
});

els.rows.addEventListener('drop', (e) => {
  if (!drag?.zone || !drag.overEl) return;
  e.preventDefault();
  const mover = tree.byId.get(drag.id);
  const target = tree.byId.get(drag.overEl.dataset.id);
  const zone = drag.zone;
  endDrag();
  if (!mover || !target) return;

  let parentNode;
  let siblings;
  let index;
  const showsChildren = target.isSummary && !ui.collapsed.has(target.task.id);
  if (zone === 'inside' || (zone === 'after' && showsChildren)) {
    parentNode = target;
    siblings = target.children.filter((n) => n !== mover);
    index = zone === 'inside' ? siblings.length : 0;
    ui.collapsed.delete(target.task.id);
    saveUI();
  } else {
    parentNode = target.parent;
    siblings = siblingsOf(tree, target).filter((n) => n !== mover);
    index = siblings.indexOf(target) + (zone === 'after' ? 1 : 0);
  }
  const place = placement(parentNode?.task.id ?? null, siblings, index);
  store.patchTasks([...place.patches, { id: mover.task.id, patch: { parentId: place.parentId, order: place.order } }]);
});

function endDrag() {
  clearDropMarks();
  if (drag) rowCache.get(drag.id)?.el.classList.remove('dragging');
  drag = null;
}
els.rows.addEventListener('dragend', endDrag);

// ---- Assignee popover -------------------------------------------------------

function openPopover(id, anchor) {
  const pop = els.popover;
  pop.dataset.id = id;
  renderPopover();
  pop.hidden = false;
  const r = anchor.getBoundingClientRect();
  const pr = pop.getBoundingClientRect();
  const left = Math.min(r.left, window.innerWidth - pr.width - 8);
  const top = r.bottom + 4 + pr.height > window.innerHeight ? r.top - pr.height - 4 : r.bottom + 4;
  pop.style.left = `${Math.max(8, left)}px`;
  pop.style.top = `${Math.max(8, top)}px`;
  pop.querySelector('input')?.focus();
}

function renderPopover() {
  const pop = els.popover;
  const task = state.tasks.get(pop.dataset.id);
  if (!task) {
    closePopover();
    return;
  }
  const people = peopleByGroup();
  const list = people.length
    ? people.map((p, i) => `${groupHeading(people, i, 'pop-group')}<label class="pop-item"><input type="checkbox" data-pperson="${escapeHtml(p.id)}"${task.assignees.includes(p.id) ? ' checked' : ''}>${avatarHTML(p)}<span>${escapeHtml(p.name)}</span></label>`).join('')
    : '<div class="pop-empty">No people yet.</div>';
  pop.innerHTML = `${list}<div class="pop-foot"><button class="link-btn" data-pact="people">Manage people…</button></div>`;
}

function closePopover() {
  els.popover.hidden = true;
  delete els.popover.dataset.id;
}

els.popover.addEventListener('change', (e) => {
  const pid = e.target.dataset.pperson;
  if (pid) toggleAssignee(els.popover.dataset.id, pid);
});
els.popover.addEventListener('click', (e) => {
  if (e.target.closest('[data-pact="people"]')) {
    closePopover();
    openPeople();
  }
});
document.addEventListener('mousedown', (e) => {
  if (els.popover.hidden || !(e.target instanceof Element)) {
    if (!els.popover.hidden) closePopover();
    return;
  }
  if (!els.popover.contains(e.target) && !e.target.closest('[data-act="assign"]')) closePopover();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !els.popover.hidden) closePopover();
});

// ---- Details panel ----------------------------------------------------------

function renderDetails() {
  const panel = els.details;
  const node = ui.detailsOpen && ui.selectedId ? tree.byId.get(ui.selectedId) : null;
  if (!node) {
    panel.hidden = true;
    panel.dataset.key = '';
    return;
  }
  const t = node.task;
  const peopleSig = [...state.people.values()].map((p) => `${p.id}:${p.name}:${personGroup(p)}:${personColor(p)}`).join(',');
  const key = [t.id, t.type, node.isSummary, peopleSig].join('|');
  if (panel.dataset.key !== key) {
    panel.innerHTML = detailsHTML(node);
    panel.dataset.key = key;
  }
  syncDetails(node);
  panel.hidden = false;
}

function detailsHTML(node) {
  const t = node.task;
  const isMs = t.type === 'milestone';
  const kind = node.isSummary ? 'summary' : isMs ? 'milestone' : 'task';
  const kindLabel = node.isSummary ? 'Summary task' : isMs ? 'Milestone' : 'Task';
  const people = peopleByGroup();

  let dates;
  if (node.isSummary) {
    dates = `<div class="field-row">
      <label>Start<input type="date" data-dfield="start" required></label>
      <label>End<input type="date" data-dfield="end" required></label>
      <label>Days<input type="number" data-dfield="days" min="1" step="1"></label>
    </div>
    <small class="dates-note" data-sync="datesnote"></small>`;
  } else if (isMs) {
    dates = '<label class="field"><span>Date</span><input type="date" data-dfield="start" required></label>';
  } else {
    dates = `<div class="field-row">
      <label>Start<input type="date" data-dfield="start" required></label>
      <label>End<input type="date" data-dfield="end" required></label>
      <label>Days<input type="number" data-dfield="days" min="1" step="1"></label>
    </div>`;
  }

  const chips = people.length
    ? `<div class="chips">${people.map((p) => `<label class="chip" data-chip="${escapeHtml(p.id)}"><input type="checkbox" data-dperson="${escapeHtml(p.id)}">${avatarHTML(p)}<span>${escapeHtml(p.name)}</span></label>`).join('')}</div>`
    : '<small>No people yet.</small>';

  const statusField = node.isSummary
    ? '<div class="field"><span>Status</span><div data-sync="status"></div><small>Calculated from its subtasks.</small></div>'
    : `<label class="field"><span>Status</span><select data-dfield="status">${STATUSES.map((s) => `<option value="${s.id}">${s.label}</option>`).join('')}</select></label>`;

  const progressField = node.isSummary || isMs
    ? `<div class="field"><span>Progress</span><div class="prog"><div class="pbar"><i data-sync="pbar"></i></div><span class="calc" data-sync="pct"></span></div>${isMs ? '<small>A milestone is 0% until its status is Done.</small>' : ''}</div>`
    : `<div class="field"><span>Progress</span><div class="range-row"><input type="range" min="0" max="100" step="5" data-dfield="progress"><output data-sync="pct"></output></div></div>`;

  const swatches = ['', ...PERSON_COLORS].map((c) => c
    ? `<button class="swatch" style="--c:${c}" data-dcolor="${c}" title="${c}"></button>`
    : `<button class="swatch none" data-dcolor="" title="${node.isSummary ? 'Default' : "Automatic: the colour of the group most of the assigned people are in"}"></button>`).join('');
  const groups = groupNames();
  const groupSwatches = groups.length
    ? `<div class="swatches group-swatches">${groups.map((g) => `<button class="swatch-group" data-dcolor="group:${escapeHtml(g)}" title="Use the ${escapeHtml(g)} group's colour (follows it if it changes)"><span class="swatch" style="--c:${escapeHtml(groupColor(g))}"></span>${escapeHtml(g)}</button>`).join('')}</div>`
    : '';

  return `
    <div class="details-head">
      <span class="details-kind"><span class="type-icon ${kind}" data-sync="icon"></span>${kindLabel}</span>
      <button class="icon-btn" data-dact="close" aria-label="Close details">✕</button>
    </div>
    <div class="details-crumb" data-sync="crumb"></div>
    <label class="field title-field"><span>Title</span><input data-dfield="title" placeholder="Untitled"></label>
    <div class="field"><span>Type</span>
      <div class="seg">
        <button data-dact="type-task" class="${isMs ? '' : 'on'}">Task</button>
        <button data-dact="type-milestone" class="${isMs ? 'on' : ''}" ${node.isSummary ? 'disabled' : ''}>◆ Milestone</button>
      </div>
      ${node.isSummary ? "<small>A task with subtasks can't be a milestone.</small>" : ''}
    </div>
    ${dates}
    <div class="field"><span>Assigned to</span>${chips}<button class="link-btn" data-dact="people">Manage people…</button></div>
    ${statusField}
    ${progressField}
    <div class="field"><span>Depends on</span>
      <div data-sync="deps"></div>
      <div data-sync="dep-add"></div>
      <small>Finish-to-start: this can only start once these are finished. You can also drag from the dot at the end of a bar on the timeline.</small>
    </div>
    <div class="field"><span>Needed by</span><div data-sync="succs"></div></div>
    <div class="field"><span>Colour</span><div class="swatches">${swatches}</div>${groupSwatches}</div>
    <label class="field"><span>Notes</span><textarea data-dfield="notes" placeholder="Details, links, decisions…"></textarea></label>
    <div class="details-meta" data-sync="meta"></div>
    <div class="details-actions">
      ${canHaveChildren(t) ? '<button class="btn" data-dact="add-sub">+ Subtask</button><button class="btn" data-dact="add-ms">◆ Milestone inside</button>' : ''}
      <button class="btn danger" data-dact="delete">Delete</button>
    </div>`;
}

function syncDetails(node) {
  const panel = els.details;
  const t = node.task;
  const set = (sel, value) => {
    const el = panel.querySelector(sel);
    if (el && document.activeElement !== el && el.value !== String(value)) el.value = value;
  };
  set('[data-dfield="title"]', t.title);
  set('[data-dfield="start"]', node.start);
  set('[data-dfield="end"]', node.end);
  const endEl = panel.querySelector('[data-dfield="end"]');
  if (endEl) endEl.min = node.start;
  set('[data-dfield="days"]', spanDays(node.start, node.end));
  panel.querySelectorAll('.field-row input[type="date"], .field-row input[type="number"]').forEach((el) => {
    el.classList.toggle('auto', node.isSummary && !node.fixed);
    el.classList.toggle('outside', node.outside);
  });
  set('[data-dfield="status"]', t.status);
  set('[data-dfield="progress"]', t.progress);
  set('[data-dfield="notes"]', t.notes);

  const text = (sel, html) => {
    const el = panel.querySelector(sel);
    if (el && el.innerHTML !== html) el.innerHTML = html;
  };
  text('[data-sync="dates"]', `${fmtDate(node.start, true)} → ${fmtDate(node.end, true)} · ${spanDays(node.start, node.end)} days`);
  text('[data-sync="datesnote"]', !node.isSummary ? ''
    : !node.fixed
      ? "Calculated from its subtasks. Change a date to set them yourself; the subtasks won't move."
      : `${node.outside ? `<strong class="warn">Some subtasks fall outside these dates</strong> (everything inside runs ${fmtDate(node.spanStart, true)} – ${fmtDate(node.spanEnd, true)}). ` : 'Set by hand. '}`
        + `<button class="link-btn" data-dact="auto-dates">Use the subtasks' dates instead</button>`);
  text('[data-sync="status"]', statusPill(node.status, true));
  text('[data-sync="pct"]', `${node.progress}%`);
  const pbar = panel.querySelector('[data-sync="pbar"]');
  if (pbar) pbar.style.width = `${node.progress}%`;
  const icon = panel.querySelector('[data-sync="icon"]');
  const c = taskColor(node);
  if (icon) icon.style.cssText = c ? `--c:${c}` : '';

  const crumbs = [];
  for (let p = node.parent; p; p = p.parent) crumbs.unshift(escapeHtml(p.task.title || 'Untitled'));
  text('[data-sync="crumb"]', crumbs.length ? `In: ${crumbs.join(' › ')}` : 'Top level');
  text('[data-sync="meta"]', t.updatedAt ? `Last edited ${escapeHtml(fmtDateTime(t.updatedAt))}${t.updatedBy ? ` by ${escapeHtml(t.updatedBy)}` : ''}` : '');

  panel.querySelectorAll('[data-dperson]').forEach((cb) => {
    const on = t.assignees.includes(cb.dataset.dperson);
    cb.checked = on;
    cb.closest('.chip').classList.toggle('on', on);
  });
  panel.querySelectorAll('[data-dcolor]').forEach((b) => b.classList.toggle('on', b.dataset.dcolor === (t.color || '')));
  syncDependencies(node);
}

function depItemHTML(other, bad, act) {
  const o = other.task;
  const isMs = kindOf(other) === 'milestone';
  const when = act === 'unlink-pred'
    ? (isMs ? fmtDate(o.start) : `ends ${fmtDate(other.end)}`)
    : (isMs ? fmtDate(o.start) : `starts ${fmtDate(other.start)}`);
  const c = taskColor(other);
  const color = c ? ` style="--c:${escapeHtml(c)}"` : '';
  return `<li class="dep-item${bad ? ' bad' : ''}"><span class="type-icon ${kindOf(other)}"${color}></span>`
    + `<span class="dep-title" data-dact="goto" data-dep="${escapeHtml(o.id)}" title="Go to this task">${escapeHtml(o.title || 'Untitled')}</span>`
    + `<span class="dep-date">${when}</span>`
    + `<button class="icon-btn danger" data-dact="${act}" data-dep="${escapeHtml(o.id)}" title="Remove this dependency">✕</button></li>`;
}

function syncDependencies(node) {
  const panel = els.details;
  const t = node.task;
  const setHTML = (sel, html) => {
    const el = panel.querySelector(sel);
    if (!el || el.dataset.html === html || el.contains(document.activeElement)) return;
    el.innerHTML = html;
    el.dataset.html = html;
  };

  const preds = t.dependsOn.map((d) => tree.byId.get(d)).filter(Boolean);
  const anyBad = preds.some((p) => depConflict(p, node));
  setHTML('[data-sync="deps"]', (preds.length
    ? `<ul class="dep-list">${preds.map((p) => depItemHTML(p, depConflict(p, node), 'unlink-pred')).join('')}</ul>`
    : '<div class="dep-none">Nothing. It can start any time.</div>')
    + (anyBad ? '<div class="dep-warn" style="margin-top:6px"><span>Starts before a task it depends on is finished.</span><button class="btn" data-dact="fix-deps" title="Also moves tasks that wait on this one, if they would start too early">Move it later</button></div>' : ''));

  const succs = successorsOf(state.tasks, t.id).map((id) => tree.byId.get(id)).filter(Boolean);
  setHTML('[data-sync="succs"]', succs.length
    ? `<ul class="dep-list">${succs.map((sn) => depItemHTML(sn, depConflict(node, sn), 'unlink-succ')).join('')}</ul>`
    : '<div class="dep-none">No tasks are waiting on this one.</div>');

  const options = flatten(tree.roots, new Set())
    .filter((n) => n.task.id !== t.id && canLink(n.task.id, t.id).ok)
    .map((n) => `<option value="${escapeHtml(n.task.id)}">${'\u00a0\u00a0'.repeat(n.depth)}${escapeHtml(n.task.title || 'Untitled')}</option>`);
  setHTML('[data-sync="dep-add"]', options.length
    ? `<select class="dep-add" data-dselect="add-dep" aria-label="Add a task this depends on" style="margin-top:6px"><option value="">+ Add a task this depends on…</option>${options.join('')}</select>`
    : '');
}

els.details.addEventListener('change', (e) => {
  const id = ui.selectedId;
  if (!id) return;
  const el = e.target;
  if (el.dataset.dfield) commitField(id, el.dataset.dfield, el.value);
  else if (el.dataset.dperson) toggleAssignee(id, el.dataset.dperson);
  else if (el.dataset.dselect === 'add-dep' && el.value) {
    const fromId = el.value;
    el.blur();
    link(fromId, id);
  }
});

els.details.addEventListener('input', (e) => {
  if (e.target.dataset.dfield === 'progress') {
    const out = els.details.querySelector('[data-sync="pct"]');
    if (out) out.textContent = `${e.target.value}%`;
  }
});

els.details.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.target.blur();
  if (e.key === 'Escape') closeDetails();
});

els.details.addEventListener('click', (e) => {
  const id = ui.selectedId;
  const color = e.target.closest('[data-dcolor]');
  if (color && id) {
    commitField(id, 'color', color.dataset.dcolor);
    return;
  }
  const actEl = e.target.closest('[data-dact]');
  const act = actEl?.dataset.dact;
  if (!act) return;
  const dep = actEl.dataset.dep;
  switch (act) {
    case 'goto': revealTask(dep); break;
    case 'unlink-pred': unlink(dep, id); break;
    case 'unlink-succ': unlink(id, dep); break;
    case 'fix-deps': fixDependencyDates(id); break;
    case 'close': closeDetails(); break;
    case 'type-task': commitField(id, 'type', 'task'); break;
    case 'auto-dates': store.patchTasks([{ id, patch: { fixedDates: false } }]); break;
    case 'type-milestone': commitField(id, 'type', 'milestone'); break;
    case 'people': openPeople(); break;
    case 'add-sub': addChild(id, 'task'); break;
    case 'add-ms': addChild(id, 'milestone'); break;
    case 'delete': deleteTask(id); break;
    default: break;
  }
});

// ---- Groups -----------------------------------------------------------------
// Each person can have one group (a free-text tag such as "Design"). Lists of
// people are sorted by group, then name; people without a group come last.

function personGroup(p) {
  return (p.group || '').trim();
}

function groupNames() {
  const names = new Set([...state.people.values()].map(personGroup).filter(Boolean));
  return [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

function peopleByGroup() {
  const people = [...state.people.values()];
  if (!people.some(personGroup)) return people;
  return people.sort((a, b) => {
    const ga = personGroup(a);
    const gb = personGroup(b);
    if (!ga !== !gb) return ga ? -1 : 1;
    return ga.localeCompare(gb, undefined, { sensitivity: 'base' }) || a.name.localeCompare(b.name);
  });
}

/** A small heading before the first person of each group, when there are groups. */
function groupHeading(people, i, cls) {
  if (!people.some(personGroup)) return '';
  const g = personGroup(people[i]);
  if (i > 0 && personGroup(people[i - 1]) === g) return '';
  return `<div class="${cls}">${escapeHtml(g || 'No group')}</div>`;
}

// Everyone in a group shares the group's colour. Group colours live in the
// chart settings (meta.groupColors); a new group gets a colour no other group
// uses, saved by whoever sees it first. People without a group keep their own.

const groupColorsSaving = new Set();

function groupColor(group) {
  const saved = state.meta.groupColors?.[group];
  if (saved) return saved;
  // Not saved yet: pick the same colour ensureGroupColors is about to save.
  return pickGroupColors()[group] || PERSON_COLORS[0];
}

function personColor(p) {
  const g = personGroup(p);
  return g ? groupColor(g) : p.color || '#98a2b3';
}

/** Colours for groups that don't have one yet, avoiding colours already taken. */
function pickGroupColors() {
  const saved = state.meta.groupColors || {};
  const used = new Set(groupNames().map((g) => saved[g]).filter(Boolean));
  // Also try to stay clear of people who have no group.
  const solo = new Set([...state.people.values()].filter((p) => !personGroup(p)).map((p) => p.color));
  const picks = {};
  for (const g of groupNames()) {
    if (saved[g]) continue;
    const c = PERSON_COLORS.find((x) => !used.has(x) && !solo.has(x))
      || PERSON_COLORS.find((x) => !used.has(x))
      || PERSON_COLORS[Object.keys(saved).length % PERSON_COLORS.length];
    used.add(c);
    picks[g] = c;
  }
  return picks;
}

function setGroupColor(group, color) {
  store.patchMeta({ groupColors: { ...(state.meta.groupColors || {}), [group]: color } });
}

function ensureGroupColors() {
  const picks = Object.entries(pickGroupColors()).filter(([g]) => !groupColorsSaving.has(g));
  if (!picks.length) return;
  for (const [g] of picks) groupColorsSaving.add(g);
  store.patchMeta({ groupColors: { ...(state.meta.groupColors || {}), ...Object.fromEntries(picks) } })
    .finally(() => { for (const [g] of picks) groupColorsSaving.delete(g); });
}

/** "group:Design" when the person filter is set to a whole group. */
function filterGroup() {
  return ui.filter?.startsWith('group:') ? ui.filter.slice(6) : null;
}

// ---- People -----------------------------------------------------------------

function openPeople() {
  renderPeopleList();
  els.peopleDialog.showModal();
  $('#new-person-name').focus();
}

function renderPeopleList() {
  $('#group-options').innerHTML = groupNames().map((g) => `<option value="${escapeHtml(g)}">`).join('');
  const counts = new Map();
  for (const t of state.tasks.values()) for (const a of t.assignees) counts.set(a, (counts.get(a) || 0) + 1);
  const people = peopleByGroup();
  const focused = document.activeElement;
  const focusedId = els.peopleList.contains(focused) ? focused.closest('[data-person]')?.dataset.person : null;
  if (focusedId) return; // don't rebuild under someone typing; it refreshes on the next change
  els.peopleList.innerHTML = people.length
    ? people.map((p) => `
      <div class="person-row" data-person="${escapeHtml(p.id)}">
        <input type="color" value="${escapeHtml(personColor(p))}" data-pfield="color"
          ${personGroup(p) ? `title="Colour of the ${escapeHtml(personGroup(p))} group (changes it for everyone in the group)"` : ''}
          aria-label="${personGroup(p) ? `Colour of the ${escapeHtml(personGroup(p))} group` : `Colour for ${escapeHtml(p.name)}`}">
        <input type="text" value="${escapeHtml(p.name)}" data-pfield="name" aria-label="Name">
        <input type="text" class="group-input" value="${escapeHtml(p.group || '')}" data-pfield="group" list="group-options" placeholder="Group" aria-label="Group for ${escapeHtml(p.name)}">
        ${personTag(p) && `<span class="person-link">${personTag(p)}</span>`}
        <span class="count">${counts.get(p.id) || 0} task${counts.get(p.id) === 1 ? '' : 's'}</span>
        <button class="icon-btn danger" data-pdelete title="Remove ${escapeHtml(p.name)}">${ICON.trash}</button>
      </div>`).join('')
    : '<p class="muted">Nobody added yet.</p>';
}

els.peopleList.addEventListener('change', (e) => {
  const row = e.target.closest('[data-person]');
  const person = row && state.people.get(row.dataset.person);
  if (!person) return;
  const field = e.target.dataset.pfield;
  let value = field === 'name' || field === 'group' ? e.target.value.trim().slice(0, 40) : e.target.value;
  if (field === 'group' && value) {
    // "design" joins an existing "Design" group instead of starting another.
    value = groupNames().find((g) => g.toLowerCase() === value.toLowerCase() && personGroup(person) !== g) || value;
  }
  if (field === 'name' && !value) {
    e.target.value = person.name;
    return;
  }
  e.target.blur();
  if (field === 'color' && personGroup(person)) {
    setGroupColor(personGroup(person), value);
    return;
  }
  store.putPerson({ ...person, [field]: value });
});

els.peopleList.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.target.dataset.pfield === 'name' || e.target.dataset.pfield === 'group')) {
    e.preventDefault();
    e.target.blur();
  }
});

els.peopleList.addEventListener('click', (e) => {
  if (e.target.closest('[data-pclaim]')) {
    claimFromList(state.people.get(e.target.closest('[data-person]').dataset.person));
    return;
  }
  if (!e.target.closest('[data-pdelete]')) return;
  const row = e.target.closest('[data-person]');
  const person = state.people.get(row.dataset.person);
  if (!person) return;
  const n = [...state.tasks.values()].filter((t) => t.assignees.includes(person.id)).length;
  const msg = n
    ? `Remove ${person.name}? They will be unassigned from ${n} task${n === 1 ? '' : 's'}.`
    : `Remove ${person.name}?`;
  if (confirm(msg)) store.deletePerson(person.id);
});

function nextPersonColor() {
  const used = new Set([...state.people.values()].map((p) => p.color));
  return PERSON_COLORS.find((c) => !used.has(c)) || PERSON_COLORS[state.people.size % PERSON_COLORS.length];
}

$('#add-person').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#new-person-name');
  const name = input.value.trim();
  if (!name) return;
  input.value = '';
  store.putPerson({ id: uid(), name, color: nextPersonColor() });
  input.focus();
});

// ---- People linked to sign-in accounts ---------------------------------------
// A person on the list can carry the email of the account that is them. Each
// signed-in member gets one: on their first visit they are linked to a person
// already on the list, or added as a new one. "This is me" moves the link.

const claimDialog = $('#claim-dialog');
let myPersonChecked = false;

function myEmail() {
  return account ? account.user.email.toLowerCase() : null;
}

function myName() {
  return (account.user.displayName || account.user.email.split('@')[0]).trim();
}

function myPerson() {
  const email = myEmail();
  return email ? [...state.people.values()].find((p) => p.email === email) : null;
}

function personTag(p) {
  if (!account || !store.claimPerson) return '';
  if (p.email && p.email === myEmail()) return '<span class="person-tag you">you</span>';
  const linked = p.email ? `<span class="person-tag" title="Signed in as ${escapeHtml(p.email)}">linked</span>` : '';
  return `${linked}<button class="link-btn" data-pclaim title="Link ${escapeHtml(p.name)} to your account">This is me</button>`;
}

function addMyself(name) {
  const email = myEmail();
  // One id per account, so two open tabs can't add the same person twice.
  const id = `acct_${email.replace(/[^\w.@-]/g, '_')}`;
  store.putPerson({ id, name, color: nextPersonColor(), email });
  toast(`You've been added to People as ${name}.`);
}

/** Once per visit, after the people list has loaded from the server. */
function ensureMyPerson() {
  if (myPersonChecked || !account || !store.claimPerson || !store.peopleSynced) return;
  myPersonChecked = true;
  if (myPerson()) return;
  const name = myName();
  const free = [...state.people.values()].filter((p) => !p.email);
  const same = free.find((p) => p.name.trim().toLowerCase() === name.toLowerCase());
  if (same) {
    store.claimPerson(same.id, myEmail());
    toast(`You're linked to ${same.name} in People.`);
  } else if (free.length) {
    openClaimDialog(free, name);
  } else {
    addMyself(name);
  }
}

function openClaimDialog(free, name) {
  $('#claim-list').innerHTML = `
    ${free.map((p) => `
      <button class="claim-option" value="${escapeHtml(p.id)}">
        <span class="avatar" style="--c:${escapeHtml(personColor(p))}">${escapeHtml(initials(p.name))}</span>
        <span>${escapeHtml(p.name)}</span>
      </button>`).join('')}
    <button class="btn primary claim-new" value="new">No, add me as ${escapeHtml(name)}</button>`;
  claimDialog.returnValue = '';
  claimDialog.showModal();
}

claimDialog.addEventListener('close', () => {
  if (myPerson()) return;
  const id = claimDialog.returnValue;
  const person = id && id !== 'new' ? state.people.get(id) : null;
  if (person && !person.email) {
    store.claimPerson(person.id, myEmail());
    toast(`You're linked to ${person.name}.`);
  } else {
    addMyself(myName());
  }
});

function claimFromList(person) {
  if (!person) return;
  const mine = myPerson();
  const notes = [];
  if (person.email) notes.push(`${person.name} is currently linked to ${person.email}. They'll be unlinked.`);
  if (mine) {
    const n = [...state.tasks.values()].filter((t) => t.assignees.includes(mine.id)).length;
    notes.push(`Your current entry, ${mine.name}, will be removed${n ? ` and its ${n} task${n === 1 ? '' : 's'} assigned to ${person.name}` : ''}.`);
  }
  if (notes.length && !confirm(`Link ${person.name} to your account?\n\n${notes.join('\n')}`)) return;
  store.claimPerson(person.id, myEmail(), mine?.id);
  toast(`${person.name} is now you.`);
}

// ---- Toolbar ----------------------------------------------------------------

function renderFilterOptions() {
  const sel = els.filter;
  const people = peopleByGroup();
  const groups = groupNames();
  const opt = (p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`;
  const personOpts = groups.length
    ? [...groups.map((g) => `<optgroup label="${escapeHtml(g)}">${people.filter((p) => personGroup(p) === g).map(opt).join('')}</optgroup>`),
      ...(people.some((p) => !personGroup(p)) ? [`<optgroup label="No group">${people.filter((p) => !personGroup(p)).map(opt).join('')}</optgroup>`] : [])]
    : people.map(opt);
  const html = ['<option value="">Everyone</option>',
    ...(groups.length ? [`<optgroup label="Whole group">${groups.map((g) => `<option value="group:${escapeHtml(g)}">${escapeHtml(g)} (everyone)</option>`).join('')}</optgroup>`] : []),
    ...personOpts,
    '<option value="__none">Unassigned</option>'].join('');
  if (sel.dataset.html !== html) {
    sel.innerHTML = html;
    sel.dataset.html = html;
  }
  sel.value = ui.filter;
}

els.filter.addEventListener('change', () => {
  ui.filter = els.filter.value;
  saveUI();
  render();
});

els.title.addEventListener('change', () => {
  store.patchMeta({ title: els.title.value.trim() || 'Untitled project' });
});
els.title.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') els.title.blur();
});

$('#add-task').addEventListener('click', () => {
  if (ui.selectedId && tree.byId.has(ui.selectedId)) addSiblingAfter(ui.selectedId, 'task');
  else addTask({ type: 'task' });
});
$('#add-milestone').addEventListener('click', () => {
  if (ui.selectedId && tree.byId.has(ui.selectedId)) addSiblingAfter(ui.selectedId, 'milestone');
  else addTask({ type: 'milestone' });
});
$('#expand-all').addEventListener('click', () => {
  ui.collapsed.clear();
  saveUI();
  render();
});
$('#collapse-all').addEventListener('click', () => {
  for (const n of tree.byId.values()) if (n.isSummary) ui.collapsed.add(n.task.id);
  saveUI();
  render();
});
$('#manage-people').addEventListener('click', openPeople);

$('#export-json').addEventListener('click', () => {
  const data = store.exportData();
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  const safe = (state.meta.title || 'gantt').replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'gantt';
  a.href = URL.createObjectURL(blob);
  a.download = `${safe}-${todayISO()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

$('#import-json').addEventListener('click', () => els.importFile.click());
els.importFile.addEventListener('change', async () => {
  const file = els.importFile.files[0];
  els.importFile.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const n = Array.isArray(data.tasks) ? data.tasks.length : 0;
    if (!confirm(`Replace the whole chart with "${file.name}" (${n} tasks)? The current tasks will be lost unless you export them first.`)) return;
    await store.importData(data);
    ui.collapsed.clear();
    ui.selectedId = null;
    saveUI();
    toast(`Imported ${n} tasks.`);
  } catch (err) {
    toast(err.message || 'Could not read that file.');
  }
});

els.empty.addEventListener('click', (e) => {
  const what = e.target.closest('[data-empty]')?.dataset.empty;
  if (what === 'task') addTask({ type: 'task' });
  if (what === 'sample') store.importData(sampleData());
});

// ---- Timeline controls, splitter and scroll syncing -------------------------

document.querySelectorAll('[data-zoom]').forEach((b) => b.addEventListener('click', () => {
  if (ui.zoom === b.dataset.zoom) return;
  ui.zoom = b.dataset.zoom;
  saveUI();
  render();
}));

$('#go-today').addEventListener('click', () => timeline.scrollToDate(todayISO()));

// The timeline owns the vertical scrollbar; the table follows it, and the
// table pushes its position back when it scrolls itself (e.g. to show a
// focused input).
els.tlScroll.addEventListener('scroll', () => {
  if (els.gridScroll.scrollTop !== els.tlScroll.scrollTop) els.gridScroll.scrollTop = els.tlScroll.scrollTop;
});
els.gridScroll.addEventListener('scroll', () => {
  if (els.chart.classList.contains('no-tasks')) return;
  if (els.tlScroll.scrollTop !== els.gridScroll.scrollTop) els.tlScroll.scrollTop = els.gridScroll.scrollTop;
});
els.gridScroll.addEventListener('wheel', (e) => {
  if (els.chart.classList.contains('no-tasks') || e.ctrlKey) return;
  const unit = e.deltaMode === 1 ? 37 : e.deltaMode === 2 ? els.tlScroll.clientHeight : 1;
  if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && !e.shiftKey) {
    e.preventDefault();
    els.tlScroll.scrollTop += e.deltaY * unit;
  }
}, { passive: false });

function setGridWidth(w, save = true) {
  const max = Math.max(260, els.chart.clientWidth - 200);
  ui.gridW = Math.round(clamp(w, 260, max));
  els.chart.style.setProperty('--grid-w', `${ui.gridW}px`);
  if (save) saveUI();
}
if (ui.gridW) setGridWidth(ui.gridW, false);

els.splitter.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  els.splitter.setPointerCapture(e.pointerId);
  els.splitter.classList.add('dragging');
  document.body.classList.add('resizing');
  const left = els.chart.getBoundingClientRect().left;
  const move = (ev) => setGridWidth(ev.clientX - left, false);
  const up = () => {
    els.splitter.removeEventListener('pointermove', move);
    els.splitter.removeEventListener('pointerup', up);
    els.splitter.classList.remove('dragging');
    document.body.classList.remove('resizing');
    saveUI();
    render();
  };
  els.splitter.addEventListener('pointermove', move);
  els.splitter.addEventListener('pointerup', up);
});
els.splitter.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  e.preventDefault();
  const cur = els.chart.querySelector('.grid-pane').getBoundingClientRect().width;
  setGridWidth(cur + (e.key === 'ArrowLeft' ? -40 : 40));
  render();
});

let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(render, 120);
});

// ---- Toast ------------------------------------------------------------------

let toastTimer = null;
function toast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), 2600);
}

// ---- Start --------------------------------------------------------------------

// ---- Startup: local mode or Firebase -----------------------------------------

let session = null;
let account = null; // { user, role } when signed in
let lastPending = 0;
let started = false;
let pendingTimer = null;
const gate = $('#gate');
const gateBody = $('#gate-body');
let gateMode = 'signin'; // 'signin' | 'signup' on the sign-in screen

const AUTH_ERRORS = {
  'auth/invalid-credential': 'Wrong email or password.',
  'auth/wrong-password': 'Wrong email or password.',
  'auth/user-not-found': 'Wrong email or password.',
  'auth/invalid-email': "That doesn't look like an email address.",
  'auth/email-already-in-use': 'There is already an account with this email. Sign in instead, or reset your password.',
  'auth/weak-password': 'Use a password with at least 6 characters.',
  'auth/missing-password': 'Enter a password.',
  'auth/too-many-requests': 'Too many attempts. Wait a few minutes and try again.',
  'auth/network-request-failed': "Couldn't reach the server. Check your internet connection.",
  'auth/operation-not-allowed': "Email and password accounts aren't turned on in Firebase yet (Authentication → Sign-in method → Email/Password).",
  'auth/account-exists-with-different-credential': 'This email already has an account that uses a different sign-in method. Try the other one.',
};

function authMessage(err) {
  if (err?.code === 'auth/unauthorized-domain') {
    return `This site's address isn't allowed to sign in yet. Add ${location.hostname} under Authentication → Settings → Authorized domains in the Firebase console.`;
  }
  return AUTH_ERRORS[err?.code] || err?.message || 'Something went wrong.';
}

function showGate(kind, info = {}) {
  gate.hidden = false;
  gate.dataset.kind = kind;
  const email = escapeHtml(info.email || '');
  const switchAccount = '<button class="link-btn" data-gate="signout">Use a different account</button>';
  if (kind === 'loading') {
    gateBody.innerHTML = `<p class="muted">${escapeHtml(info.text || 'Connecting…')}</p>`;
  } else if (kind === 'signin') {
    const up = gateMode === 'signup';
    gateBody.innerHTML = `
      <div class="gate-tabs" role="tablist">
        <button role="tab" data-gate-mode="signin" class="${up ? '' : 'on'}" aria-selected="${!up}">Sign in</button>
        <button role="tab" data-gate-mode="signup" class="${up ? 'on' : ''}" aria-selected="${up}">Create account</button>
      </div>
      <button class="btn google" data-gate="google">Continue with Google</button>
      <div class="gate-or"><span>or with email</span></div>
      <form class="gate-form" novalidate>
        ${up ? '<input name="name" placeholder="Your name" autocomplete="name" aria-label="Your name">' : ''}
        <input name="email" type="email" placeholder="Email" autocomplete="email" aria-label="Email">
        <input name="password" type="password" placeholder="${up ? 'Choose a password (6+ characters)' : 'Password'}"
          autocomplete="${up ? 'new-password' : 'current-password'}" aria-label="Password">
        <div class="gate-error" role="alert"></div>
        <button class="btn primary big">${up ? 'Create account' : 'Sign in'}</button>
      </form>
      ${up ? '' : '<button class="link-btn" data-gate="forgot">Forgot your password?</button>'}
      <p class="muted small">${up
        ? "After you create an account, an admin approves it before you can open the chart."
        : 'New here? Choose <strong>Create account</strong>, then ask to be let in.'}</p>`;
  } else if (kind === 'verify') {
    gateBody.innerHTML = `
      <p>We sent a confirmation link to <strong>${email}</strong>.</p>
      <p class="muted">Open it, then come back here and press Continue. If it's not in your inbox, check your spam folder.</p>
      <div class="gate-error" role="alert"></div>
      <button class="btn primary big" data-gate="verified">Continue</button>
      <div class="gate-links"><button class="link-btn" data-gate="resend">Send the link again</button>${switchAccount}</div>`;
  } else if (kind === 'request') {
    gateBody.innerHTML = `
      <p>You're signed in as <strong>${email}</strong>, but you don't have access to this chart yet.</p>
      <div class="gate-error" role="alert"></div>
      <button class="btn primary big" data-gate="request">Ask for access</button>
      <p class="muted small">An admin will see your request in their Members list.</p>
      <div class="gate-links">${switchAccount}</div>`;
  } else if (kind === 'pending') {
    gateBody.innerHTML = `
      <p>Your request is waiting for an admin to approve it.</p>
      <p class="muted">Signed in as <strong>${email}</strong>. This page opens the chart by itself once you're approved, or you can check now.</p>
      <button class="btn" data-gate="check">Check again</button>
      <div class="gate-links">${switchAccount}</div>`;
  } else {
    gateBody.innerHTML = `
      <p>Something went wrong.</p>
      <p class="muted">${escapeHtml(info.message || '')}</p>
      <button class="btn" data-gate="reload">Try again</button>`;
  }
  gateBody.querySelector('input')?.focus();
}

function gateError(msg) {
  const el = gateBody.querySelector('.gate-error');
  if (el) el.textContent = msg;
  else showGate('error', { message: msg });
}

async function gateBusy(button, fn) {
  if (button) button.disabled = true;
  try {
    await fn();
  } catch (err) {
    console.error(err);
    gateError(authMessage(err));
  } finally {
    if (button?.isConnected) button.disabled = false;
  }
}

gate.addEventListener('click', (e) => {
  const modeBtn = e.target.closest('[data-gate-mode]');
  if (modeBtn) {
    const email = gateBody.querySelector('[name=email]')?.value || '';
    gateMode = modeBtn.dataset.gateMode;
    showGate('signin');
    const input = gateBody.querySelector('[name=email]');
    if (input) input.value = email;
    return;
  }
  const btn = e.target.closest('[data-gate]');
  const act = btn?.dataset.gate;
  const user = session?.currentUser;
  if (act === 'google') {
    gateBusy(btn, () => session.signIn().catch((err) => {
      if (['auth/popup-closed-by-user', 'auth/cancelled-popup-request'].includes(err.code)) return;
      throw err;
    }));
  } else if (act === 'forgot') {
    const email = gateBody.querySelector('[name=email]')?.value.trim();
    if (!email) {
      gateError('Type your email address above first, then click "Forgot your password?" again.');
      return;
    }
    gateBusy(btn, async () => {
      await session.resetPassword(email);
      gateError('');
      toast(`If there's an account for ${email}, a password reset link is on its way.`);
    });
  } else if (act === 'verified') {
    gateBusy(btn, async () => {
      if (await session.refreshVerified()) await enterWith(session.currentUser);
      else gateError("It isn't confirmed yet. Click the link in the email first, then press Continue.");
    });
  } else if (act === 'resend') {
    gateBusy(btn, async () => {
      await session.resendVerification();
      toast('Sent. Check your inbox (and spam folder).');
    });
  } else if (act === 'request') {
    gateBusy(btn, async () => {
      try {
        await session.requestAccess(user);
      } catch (err) {
        if (err.code === 'permission-denied') {
          throw new Error("The database refused the request. Sign out and back in, then try again. If it keeps happening, the chart's admin should check that the Firestore rules published in the Firebase console include the accessRequests section from firestore.rules.");
        }
        throw err;
      }
      showGate('pending', { email: user.email });
      watchForApproval(user);
    });
  } else if (act === 'check') {
    gateBusy(btn, async () => {
      const m = await session.membership(user);
      if (m.member) await enterWith(user);
      else toast('Not approved yet.');
    });
  } else if (act === 'signout') {
    session.signOut().then(() => location.reload());
  } else if (act === 'reload') {
    location.reload();
  }
});

gate.addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.target;
  const name = form.elements.name?.value.trim() || '';
  const email = form.elements.email.value.trim();
  const password = form.elements.password.value;
  if (gateMode === 'signup' && !name) {
    gateError('Enter your name so admins know who is asking.');
    return;
  }
  if (!email || !password) {
    gateError('Enter your email and password.');
    return;
  }
  const button = form.querySelector('button');
  // onAuth (in boot) takes over once the account exists or is signed in.
  gateBusy(button, () => (gateMode === 'signup'
    ? session.signUpWithEmail(name, email, password)
    : session.signInWithEmail(email, password)));
});

function watchForApproval(user) {
  clearInterval(pendingTimer);
  pendingTimer = setInterval(async () => {
    try {
      const m = await session.membership(user);
      if (m.member) {
        clearInterval(pendingTimer);
        await enterWith(user);
      }
    } catch { /* try again next time */ }
  }, 20000);
}

function useStore(s) {
  store = s;
  store.subscribe((snap) => {
    state = snap;
    gate.hidden = true;
    render();
    ensureMyPerson();
    ensureGroupColors();
  });
  store.onSyncState(({ pending }) => {
    lastPending = pending;
    renderSyncStatus();
  });
}

function renderSyncStatus() {
  const el = $('#sync-status');
  if (!account) {
    el.textContent = '';
    return;
  }
  const offline = !navigator.onLine;
  el.textContent = offline ? 'Offline · changes will sync when you reconnect' : lastPending ? 'Saving…' : 'All changes saved';
  el.className = `sync-status${offline ? ' offline' : lastPending ? ' saving' : ''}`;
}
window.addEventListener('online', renderSyncStatus);
window.addEventListener('offline', renderSyncStatus);

function renderAccount() {
  const { user, role } = account;
  const name = user.displayName || user.email;
  $('#account').hidden = false;
  $('#account-avatar').textContent = initials(name);
  $('#account-avatar').title = `${name} (${user.email})`;
  $('#account-name').textContent = name;
  $('#account-role').textContent = role === 'admin' ? 'Admin' : 'Member';
  $('#manage-members').hidden = role !== 'admin';
}

function storeError(err) {
  console.error(err);
  if (err.code === 'permission-denied') {
    store?.stop();
    showGate('request', { email: account?.user.email });
    return;
  }
  toast(`Couldn't save: ${err.message}`);
}

$('#sign-out').addEventListener('click', () => {
  session?.signOut().then(() => location.reload());
});

/** Decide what a signed-in person sees: confirm email, ask for access, wait, or the chart. */
async function enterWith(user) {
  if (started) return;
  if (session.needsVerification(user)) {
    showGate('verify', { email: user.email });
    return;
  }
  showGate('loading', { text: 'Checking access…' });
  let m;
  try {
    await session.ensureFreshToken(user);
    m = await session.membership(user);
  } catch (err) {
    showGate('error', { message: err.message });
    return;
  }
  if (!m.member) {
    if (await session.hasRequested(user)) {
      showGate('pending', { email: user.email });
      watchForApproval(user);
    } else {
      showGate('request', { email: user.email });
    }
    return;
  }
  clearInterval(pendingTimer);
  started = true;
  account = { user, role: m.role };
  renderAccount();
  renderSyncStatus();
  showGate('loading', { text: 'Loading chart…' });
  useStore(new FirestoreStoreClass(session.db, chartId, user, { onError: storeError }));
  if (m.role === 'admin') watchAccessRequests();
}

let FirestoreStoreClass = null;

async function boot() {
  const config = useEmulators ? emulatorConfig : firebaseConfig;
  if (!config) {
    $('#local-badge').hidden = false;
    useStore(new LocalStore('You'));
    return;
  }
  showGate('loading');
  try {
    const mod = await import('./firebase-store.js');
    FirestoreStoreClass = mod.FirestoreStore;
    session = new mod.FirebaseSession(config, { useEmulators });
  } catch (err) {
    console.error(err);
    showGate('error', { message: `Couldn't connect to Firebase (${err.message}). Check your internet connection and the settings in js/config.js.` });
    return;
  }
  session.onAuth((user) => {
    if (!user) {
      if (started) location.reload();
      else showGate('signin');
      return;
    }
    enterWith(user);
  });
}

// ---- Members (who can sign in) --------------------------------------------------

const membersDialog = $('#members-dialog');
let membersUnsub = null;
let members = [];

$('#manage-members').addEventListener('click', () => {
  members = [];
  renderMembers();
  membersDialog.showModal();
  membersUnsub = session.watchMembers((list) => {
    members = list;
    renderMembers();
  }, (err) => toast(err.message));
});
membersDialog.addEventListener('close', () => {
  membersUnsub?.();
  membersUnsub = null;
});

// Access requests (admins only): shown at the top of Members, with a count
// on the Members button so they get noticed.
let accessRequests = [];
let requestsSeen = null;

function watchAccessRequests() {
  session.watchRequests((list) => {
    const fresh = requestsSeen ? list.filter((r) => !requestsSeen.has(r.email)) : [];
    requestsSeen = new Set(list.map((r) => r.email));
    accessRequests = list;
    const btn = $('#manage-members');
    btn.textContent = list.length ? `Members · ${list.length} waiting` : 'Members';
    btn.classList.toggle('attention', list.length > 0);
    if (fresh.length) toast(`${fresh[0].name || fresh[0].email} asked for access. Open Members to approve.`);
    if (membersDialog.open) renderRequests();
  }, (err) => console.error(err));
}

function renderRequests() {
  const box = $('#requests-list');
  box.hidden = accessRequests.length === 0;
  box.innerHTML = accessRequests.length
    ? `<h3>Waiting for approval</h3>${accessRequests.map((r) => `
      <div class="person-row request-row" data-request="${escapeHtml(r.email)}">
        <span class="member-email" title="${escapeHtml(r.email)}">${r.name ? `<strong>${escapeHtml(r.name)}</strong> · ` : ''}${escapeHtml(r.email)}</span>
        <button class="btn primary" data-rapprove>Approve</button>
        <button class="btn ghost" data-rdecline>Decline</button>
      </div>`).join('')}`
    : '';
}

$('#requests-list').addEventListener('click', (e) => {
  const row = e.target.closest('[data-request]');
  if (!row) return;
  const req = accessRequests.find((r) => r.email === row.dataset.request);
  if (!req) return;
  if (e.target.closest('[data-rapprove]')) {
    session.approveRequest(req)
      .then(() => toast(`${req.name || req.email} can now open the chart.`))
      .catch((err) => toast(err.message));
  } else if (e.target.closest('[data-rdecline]')) {
    if (confirm(`Decline the request from ${req.email}?`)) session.declineRequest(req.email).catch((err) => toast(err.message));
  }
});

function renderMembers() {
  renderRequests();
  const me = (account?.user.email || '').toLowerCase();
  $('#members-list').innerHTML = members.length
    ? members.map((m) => `
      <div class="person-row member-row" data-member="${escapeHtml(m.email)}">
        <span class="member-email" title="${escapeHtml(m.email)}">${m.name ? `<strong>${escapeHtml(m.name)}</strong> · ` : ''}${escapeHtml(m.email)}${m.email === me ? ' <span class="muted">(you)</span>' : ''}</span>
        <select data-mrole aria-label="Role for ${escapeHtml(m.email)}">
          <option value="member"${m.role !== 'admin' ? ' selected' : ''}>Member</option>
          <option value="admin"${m.role === 'admin' ? ' selected' : ''}>Admin</option>
        </select>
        <button class="icon-btn danger" data-mremove title="Remove ${escapeHtml(m.email)}"${m.email === me ? ' disabled' : ''}>${ICON.trash}</button>
      </div>`).join('')
    : '<p class="muted">Loading…</p>';
}

$('#members-list').addEventListener('change', (e) => {
  if (!e.target.matches('[data-mrole]')) return;
  const email = e.target.closest('[data-member]').dataset.member;
  const me = (account?.user.email || '').toLowerCase();
  if (email === me && e.target.value !== 'admin'
      && !confirm("You'll no longer be able to manage members. Continue?")) {
    e.target.value = 'admin';
    return;
  }
  session.setMember(email, { role: e.target.value }).catch((err) => toast(err.message));
});

$('#members-list').addEventListener('click', (e) => {
  if (!e.target.closest('[data-mremove]')) return;
  const email = e.target.closest('[data-member]').dataset.member;
  if (confirm(`Remove ${email}? They won't be able to open or edit this chart any more.`)) {
    session.removeMember(email).catch((err) => toast(err.message));
  }
});

$('#add-member').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('#new-member-email');
  const email = input.value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    toast('Enter a full email address.');
    return;
  }
  if (members.some((m) => m.email === email)) {
    toast('That person is already a member.');
    return;
  }
  session.setMember(email, { role: $('#new-member-role').value })
    .then(() => toast(`Added ${email}. They can now sign in.`))
    .catch((err) => toast(err.message));
  input.value = '';
});

boot();

