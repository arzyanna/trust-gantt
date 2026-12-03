// Task data model: building the tree from flat records, rolling up summary
// tasks, and the rules for where a task may live.
//
// A task record (what is stored):
// {
//   id, parentId (null = top level), order (number, sort among siblings),
//   title, notes, type: 'task' | 'milestone',
//   start, end            // 'YYYY-MM-DD'; a milestone has end === start
//   assignees: [personId], status, progress (0-100), color (optional),
//   dependsOn: [taskId]   // finish-to-start: this starts after those finish
//   fixedDates (optional) // summary tasks only: use start/end as typed
//   updatedAt, updatedBy
// }
//
// A task with children is a "summary" task: its progress and status are
// calculated from its children. So are its dates, unless fixedDates is set:
// then start/end are a window someone typed in, and subtasks may fall outside it.

import { addDays, parseISO, spanDays, todayISO, uid, isISODate, clamp } from './util.js';

export const STATUSES = [
  { id: 'todo', label: 'To do' },
  { id: 'in-progress', label: 'In progress' },
  { id: 'blocked', label: 'Blocked' },
  { id: 'done', label: 'Done' },
];

export const DEFAULT_TASK_DAYS = 5;

export function newTask(fields = {}) {
  const start = fields.start || todayISO();
  const type = fields.type || 'task';
  const task = {
    id: uid(),
    parentId: null,
    order: 0,
    title: type === 'milestone' ? 'New milestone' : 'New task',
    notes: '',
    type,
    start,
    end: type === 'milestone' ? start : addDays(start, DEFAULT_TASK_DAYS - 1),
    assignees: [],
    status: 'todo',
    progress: 0,
    color: '',
    dependsOn: [],
    ...fields,
  };
  return normalizeTask(task);
}

/** Repair a record so the rest of the app can trust it. */
export function normalizeTask(t) {
  const task = { ...t };
  task.type = task.type === 'milestone' ? 'milestone' : 'task';
  task.title = String(task.title ?? '');
  task.notes = String(task.notes ?? '');
  if (!isISODate(task.start)) task.start = todayISO();
  if (!isISODate(task.end)) task.end = task.start;
  if (task.type === 'milestone') task.end = task.start;
  if (parseISO(task.end) < parseISO(task.start)) task.end = task.start;
  task.assignees = Array.isArray(task.assignees) ? [...new Set(task.assignees)] : [];
  if (!STATUSES.some((s) => s.id === task.status)) task.status = 'todo';
  task.progress = clamp(Math.round(Number(task.progress) || 0), 0, 100);
  task.dependsOn = Array.isArray(task.dependsOn)
    ? [...new Set(task.dependsOn.filter((d) => typeof d === 'string' && d && d !== task.id))]
    : [];
  if (typeof task.order !== 'number' || !isFinite(task.order)) task.order = 0;
  if (task.parentId === undefined || task.parentId === '') task.parentId = null;
  task.fixedDates = task.fixedDates === true;
  return task;
}

// ---- Tree -------------------------------------------------------------------

/**
 * Build the tree from a Map of tasks.
 * Returns { roots, byId } where each node is
 * { task, children, parent, depth, isSummary, start, end, progress, status,
 *   fixed, outside, spanStart, spanEnd }.
 * start/end/progress/status on the node are the *effective* values
 * (rolled up for summary tasks). For a summary task with fixed dates, start/end
 * are the typed window, outside is true when a subtask falls outside it, and
 * spanStart/spanEnd cover both the window and everything inside.
 */
export function buildTree(tasks) {
  const byId = new Map();
  for (const task of tasks.values()) {
    byId.set(task.id, { task, children: [], parent: null, depth: 0 });
  }

  const roots = [];
  for (const node of byId.values()) {
    const parent = node.task.parentId ? byId.get(node.task.parentId) : null;
    // Missing parents, milestone parents and cycles all fall back to the top level.
    if (parent && parent.task.type !== 'milestone' && !createsCycle(byId, node.task.id, parent.task.id)) {
      node.parent = parent;
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const byOrder = (a, b) => a.task.order - b.task.order || a.task.title.localeCompare(b.task.title);
  const visit = (nodes, depth) => {
    nodes.sort(byOrder);
    for (const n of nodes) {
      n.depth = depth;
      visit(n.children, depth + 1);
      rollUp(n);
    }
  };
  visit(roots, 0);
  return { roots, byId };
}

function createsCycle(byId, childId, parentId) {
  const seen = new Set();
  let cur = parentId;
  while (cur) {
    if (cur === childId) return true;
    if (seen.has(cur)) return true;
    seen.add(cur);
    cur = byId.get(cur)?.task.parentId ?? null;
  }
  return false;
}

function rollUp(node) {
  const t = node.task;
  node.isSummary = node.children.length > 0;
  node.fixed = false;
  node.outside = false;
  if (!node.isSummary) {
    node.start = t.start;
    node.end = t.end;
    node.spanStart = t.start;
    node.spanEnd = t.end;
    node.progress = t.type === 'milestone' ? (t.status === 'done' ? 100 : 0) : t.progress;
    node.status = t.status;
    return;
  }

  const kids = node.children;
  const kidStart = kids.reduce((m, k) => (k.spanStart < m ? k.spanStart : m), kids[0].spanStart);
  const kidEnd = kids.reduce((m, k) => (k.spanEnd > m ? k.spanEnd : m), kids[0].spanEnd);
  if (t.fixedDates) {
    node.fixed = true;
    node.start = t.start;
    node.end = t.end;
    node.outside = kidStart < t.start || kidEnd > t.end;
  } else {
    node.start = kidStart;
    node.end = kidEnd;
  }
  node.spanStart = kidStart < node.start ? kidStart : node.start;
  node.spanEnd = kidEnd > node.end ? kidEnd : node.end;

  // Progress: average of children weighted by their length in days.
  // Milestones don't add weight unless the children are all milestones.
  let total = 0;
  let done = 0;
  for (const k of kids) {
    const w = k.task.type === 'milestone' && !k.isSummary ? 0 : spanDays(k.start, k.end);
    total += w;
    done += w * k.progress;
  }
  if (total === 0) {
    total = kids.length;
    done = kids.reduce((s, k) => s + k.progress, 0);
  }
  node.progress = Math.round(done / total);

  const st = kids.map((k) => k.status);
  if (st.every((s) => s === 'done')) node.status = 'done';
  else if (st.includes('blocked')) node.status = 'blocked';
  else if (st.some((s) => s !== 'todo') || node.progress > 0) node.status = 'in-progress';
  else node.status = 'todo';
}

/** Rows to show, depth-first, skipping the children of collapsed tasks. */
export function flatten(roots, collapsed, include = null) {
  const out = [];
  const walk = (nodes) => {
    for (const n of nodes) {
      if (include && !include.has(n.task.id)) continue;
      out.push(n);
      if (!collapsed.has(n.task.id)) walk(n.children);
    }
  };
  walk(roots);
  return out;
}

export function descendantIds(node) {
  const ids = [];
  const walk = (n) => {
    for (const c of n.children) {
      ids.push(c.task.id);
      walk(c);
    }
  };
  walk(node);
  return ids;
}

export function isDescendant(node, maybeAncestor) {
  for (let p = node.parent; p; p = p.parent) if (p === maybeAncestor) return true;
  return false;
}

export function canHaveChildren(task) {
  return task.type !== 'milestone';
}

/**
 * Tasks for which pred(task) is true, plus their ancestors (so the matching
 * tasks still appear in context). Returns { include, matches }.
 */
export function filterTasks(byId, pred) {
  const matches = new Set();
  const include = new Set();
  for (const node of byId.values()) {
    if (pred(node.task, node)) {
      matches.add(node.task.id);
      for (let n = node; n; n = n.parent) include.add(n.task.id);
    }
  }
  return { include, matches };
}

// ---- Dependencies -----------------------------------------------------------

const isMilestoneNode = (n) => n.task.type === 'milestone' && !n.isSummary;

/**
 * True when the successor starts too early for a finish-to-start dependency.
 * A milestone is a point in time, so work can start on a milestone's date and
 * a milestone can fall on its predecessor's last day.
 */
export function depConflict(pred, succ) {
  if (succ.start < pred.end) return true;
  if (succ.start === pred.end) return !isMilestoneNode(pred) && !isMilestoneNode(succ);
  return false;
}

/** Earliest start the successor may have, given one predecessor. */
export function earliestStartAfter(pred, succ) {
  return isMilestoneNode(pred) || isMilestoneNode(succ) ? pred.end : addDays(pred.end, 1);
}

/** Does task a depend on task b, directly or through other tasks? */
export function dependsOnTransitively(tasks, aId, bId) {
  const seen = new Set();
  const stack = [aId];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const d of tasks.get(id)?.dependsOn || []) {
      if (d === bId) return true;
      stack.push(d);
    }
  }
  return false;
}

/** Ids of tasks that depend on the given task. */
export function successorsOf(tasks, id) {
  return [...tasks.values()].filter((t) => t.dependsOn.includes(id)).map((t) => t.id);
}

// ---- Ordering ---------------------------------------------------------------

/** An order value that sorts between a and b (either may be null). */
export function orderBetween(a, b) {
  if (a == null && b == null) return 1024;
  if (a == null) return b - 1024;
  if (b == null) return a + 1024;
  return (a + b) / 2;
}

/** Order value for the end of a sibling list. */
export function orderAtEnd(siblings) {
  return siblings.length ? siblings[siblings.length - 1].task.order + 1024 : 1024;
}

export function siblingsOf(tree, node) {
  return node.parent ? node.parent.children : tree.roots;
}
