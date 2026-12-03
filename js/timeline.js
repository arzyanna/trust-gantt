// The Gantt timeline: a date header and one bar per visible table row.
// Rows line up with the task table, which shares its vertical scroll.

import { addDays, diffDays, parseISO, spanDays, todayISO, fmtDate, escapeHtml } from './util.js';
import { STATUSES, descendantIds, depConflict } from './model.js';

export const ZOOMS = {
  day: { ppd: 32, padStart: 7, padEnd: 28, label: 'Day' },
  week: { ppd: 12, padStart: 14, padEnd: 56, label: 'Week' },
  month: { ppd: 4, padStart: 31, padEnd: 150, label: 'Month' },
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
const BOTTOM_PAD = 40; // matches #rows padding-bottom in the table

const weekday = (iso) => new Date(parseISO(iso)).getUTCDay(); // 0 = Sunday
const mondayOf = (iso) => addDays(iso, -((weekday(iso) + 6) % 7));
const monthStart = (iso) => `${iso.slice(0, 7)}-01`;
const yearStart = (iso) => `${iso.slice(0, 4)}-01-01`;
const nextMonth = (iso) => {
  const [y, m] = iso.split('-').map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
};
const nextYear = (iso) => `${Number(iso.slice(0, 4)) + 1}-01-01`;
const minISO = (a, b) => (a < b ? a : b);
const maxISO = (a, b) => (a > b ? a : b);

const DRAG_THRESHOLD = 4; // px of pointer movement before a press becomes a drag

export class Timeline {
  /**
   * Callbacks:
   *   onSelect(id), onOpen(id)
   *   onMoveTask(id, mode, deltaDays)  mode: 'move' | 'start' | 'end'
   *   canLink(fromId, toId) -> { ok, reason }
   *   onLink(fromId, toId), onLinkClick(fromId, toId)
   */
  constructor({ scroll, header, body, onSelect, onOpen, onMoveTask, canLink, onLink, onLinkClick }) {
    Object.assign(this, { scroll, header, body, onSelect, onOpen, onMoveTask, canLink, onLink, onLinkClick });
    this.range = null;
    this.zoom = null;
    this.initialScrollDone = false;
    this.rows = [];
    this.rowIndex = new Map();
    this.rowH = 37;
    this.interaction = null; // drag or link in progress
    this.pendingRender = null;
    this.suppressClick = false;

    this.tip = document.createElement('div');
    this.tip.className = 'tl-tip';
    this.tip.hidden = true;
    document.body.appendChild(this.tip);

    body.addEventListener('click', (e) => {
      if (this.suppressClick) {
        this.suppressClick = false;
        return;
      }
      const dep = e.target.closest('[data-dep-from]');
      if (dep) {
        this.onLinkClick(dep.dataset.depFrom, dep.dataset.depTo);
        return;
      }
      const id = e.target.closest('[data-id]')?.dataset.id;
      if (id) this.onSelect(id);
    });
    body.addEventListener('dblclick', (e) => {
      const id = e.target.closest('[data-id]')?.dataset.id;
      if (id) this.onOpen(id);
    });
    body.addEventListener('pointerdown', (e) => this.pointerDown(e));
  }

  /** Date range to draw: every task plus today, padded, and at least as wide as the view. */
  computeRange(tree, zoom) {
    const z = ZOOMS[zoom];
    const today = todayISO();
    let min = null;
    let max = null;
    for (const n of tree.roots) {
      min = min ? minISO(min, n.spanStart) : n.spanStart;
      max = max ? maxISO(max, n.spanEnd) : n.spanEnd;
    }
    const first = min ? minISO(min, today) : today;
    const last = max ? maxISO(max, today) : today;

    let start = addDays(first, -z.padStart);
    start = zoom === 'month' ? monthStart(start) : mondayOf(start);
    let end = addDays(last, z.padEnd);
    const minDays = Math.ceil((this.scroll.clientWidth || 800) / z.ppd) + 7;
    if (spanDays(start, end) < minDays) end = addDays(start, minDays - 1);

    const days = spanDays(start, end);
    return { start, end, days, ppd: z.ppd, width: days * z.ppd, taskMin: min, taskMax: max };
  }

  x(date) {
    return diffDays(this.range.start, date) * this.range.ppd;
  }

  render(args) {
    // Don't redraw under a drag; catch up when it ends.
    if (this.interaction) {
      this.pendingRender = args;
      return;
    }
    const { tree, rows, people, selectedId, filterInfo, zoom, rowH, colorOf } = args;
    this.colorOf = colorOf || ((node) => node.task.color);
    this.rows = rows;
    this.rowIndex = new Map(rows.map((n, i) => [n.task.id, i]));
    this.rowH = rowH;
    this.selectedId = selectedId;
    const old = this.range;
    const oldZoom = this.zoom;
    const vw = this.scroll.clientWidth;

    // When zooming, keep the date in the middle of the view in the middle.
    let anchor = null;
    if (old && oldZoom !== zoom) {
      anchor = addDays(old.start, Math.round((this.scroll.scrollLeft + vw / 2) / old.ppd));
    }

    this.range = this.computeRange(tree, zoom);
    this.zoom = zoom;
    const r = this.range;
    const height = rows.length * rowH + BOTTOM_PAD;

    this.header.style.width = `${r.width}px`;
    this.body.style.width = `${r.width}px`;
    this.body.style.height = `${height}px`;
    this.header.innerHTML = this.headerHTML();
    this.body.innerHTML = this.gridHTML()
      + this.milestoneColumnsHTML(tree, rowH)
      + rows.map((node, i) => this.rowHTML(node, i, rowH, people, selectedId, filterInfo)).join('')
      + this.linksSVG(height);

    if (anchor) {
      this.scroll.scrollLeft = this.x(anchor) - vw / 2;
    } else if (old && old.start !== r.start && oldZoom === zoom) {
      // The range grew or shrank at the start: keep the same dates in view.
      this.scroll.scrollLeft += diffDays(r.start, old.start) * r.ppd;
    }

    if (!this.initialScrollDone && rows.length && vw) {
      this.initialScrollDone = true;
      const today = todayISO();
      const inProject = r.taskMin && today >= r.taskMin && today <= r.taskMax;
      this.scrollToDate(inProject ? today : r.taskMin || today, 'auto');
    }
  }

  /** Scroll so the date sits a little in from the left edge. */
  scrollToDate(date, behavior = 'smooth') {
    if (!this.range) return;
    const lead = { day: 3, week: 7, month: 21 }[this.zoom] * this.range.ppd;
    this.scroll.scrollTo({ left: Math.max(0, this.x(date) - lead), behavior });
  }

  // ---- Header -------------------------------------------------------------

  headerHTML() {
    const r = this.range;
    const endExcl = addDays(r.end, 1);
    const today = todayISO();
    const top = [];
    const bottom = [];

    const seg = (from, to, label, cls = '') => {
      const left = this.x(from);
      const width = diffDays(from, minISO(to, endExcl)) * r.ppd;
      return `<div class="tl-cell ${cls}" style="left:${left}px;width:${width}px">${label}</div>`;
    };

    if (this.zoom === 'month') {
      for (let d = r.start; d < endExcl; d = nextYear(yearStart(d))) top.push(seg(d, nextYear(yearStart(d)), `<span class="pin">${d.slice(0, 4)}</span>`));
      for (let d = r.start; d < endExcl; d = nextMonth(d)) bottom.push(seg(d, nextMonth(d), MONTHS[Number(d.slice(5, 7)) - 1]));
    } else {
      for (let d = r.start; d < endExcl; d = nextMonth(monthStart(d))) {
        const m = Number(d.slice(5, 7)) - 1;
        top.push(seg(d, nextMonth(monthStart(d)), `<span class="pin">${MONTHS_LONG[m]} ${d.slice(0, 4)}</span>`));
      }
      if (this.zoom === 'day') {
        for (let d = r.start; d < endExcl; d = addDays(d, 1)) {
          const wd = weekday(d);
          const cls = ['tl-day', wd === 0 || wd === 6 ? 'weekend' : '', d === today ? 'today' : ''].join(' ');
          bottom.push(seg(d, addDays(d, 1), `<small>${WEEKDAYS[wd]}</small>${Number(d.slice(8))}`, cls));
        }
      } else {
        for (let d = r.start; d < endExcl; d = addDays(d, 7)) {
          bottom.push(seg(d, addDays(d, 7), `${MONTHS[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8))}`));
        }
      }
    }

    const todayMark = today >= r.start && today <= r.end
      ? `<div class="tl-today-head" style="left:${this.x(today) + r.ppd / 2}px" title="Today, ${fmtDate(today, true)}"></div>`
      : '';
    return `<div class="tl-tier top">${top.join('')}</div><div class="tl-tier bottom">${bottom.join('')}</div>${todayMark}`;
  }

  // ---- Background grid ----------------------------------------------------

  gridHTML() {
    const r = this.range;
    const endExcl = addDays(r.end, 1);
    const parts = [];
    const line = (d, strong) => parts.push(`<div class="tl-vl${strong ? ' strong' : ''}" style="left:${this.x(d)}px"></div>`);

    if (this.zoom !== 'month') {
      // Weekends
      for (let d = addDays(r.start, 5); d < endExcl; d = addDays(d, 7)) {
        parts.push(`<div class="tl-weekend" style="left:${this.x(d)}px;width:${2 * r.ppd}px"></div>`);
      }
    }
    if (this.zoom === 'day') {
      for (let d = r.start; d < endExcl; d = addDays(d, 1)) line(d, d.endsWith('-01'));
    } else if (this.zoom === 'week') {
      for (let d = r.start; d < endExcl; d = addDays(d, 7)) line(d, false);
      for (let d = nextMonth(monthStart(r.start)); d < endExcl; d = nextMonth(d)) line(d, true);
    } else {
      for (let d = r.start; d < endExcl; d = nextMonth(d)) line(d, d.endsWith('-01-01'));
    }

    const today = todayISO();
    if (today >= r.start && today <= r.end) {
      parts.push(`<div class="tl-today" style="left:${this.x(today) + r.ppd / 2 - 1}px"></div>`);
    }
    return `<div class="tl-grid">${parts.join('')}</div>`;
  }

  /**
   * A faint column on each milestone's date. A top-level milestone's column
   * runs down the whole chart; one inside a group covers only that group's
   * rows (just the group's own row when it is collapsed).
   */
  milestoneColumnsHTML(tree, rowH) {
    const r = this.range;
    const rows = this.rows;
    const parts = [];
    for (const node of tree.byId.values()) {
      if (node.task.type !== 'milestone' || node.isSummary) continue;
      const parent = node.parent;
      let top;
      let bottom;
      if (!parent) {
        if (!this.rowIndex.has(node.task.id)) continue;
        top = 0;
        bottom = rows.length;
      } else {
        const pi = this.rowIndex.get(parent.task.id);
        if (pi === undefined) continue;
        let last = pi;
        while (last + 1 < rows.length && rows[last + 1].depth > parent.depth) last += 1;
        // Shown when the milestone's row is, or when its group is collapsed.
        if (!this.rowIndex.has(node.task.id) && last !== pi) continue;
        top = pi;
        bottom = last + 1;
      }
      const c = this.colorOf(node);
      const title = `${node.task.title || 'Untitled'} · ${fmtDate(node.task.start, true)}`;
      parts.push(`<div class="tl-ms-col${parent ? '' : ' top'}" title="${escapeHtml(title)}" style="${c ? `--c:${escapeHtml(c)};` : ''}`
        + `left:${this.x(node.task.start)}px;width:${Math.max(r.ppd, 2)}px;top:${top * rowH}px;height:${(bottom - top) * rowH}px"></div>`);
    }
    return parts.length ? `<div class="tl-ms-cols">${parts.join('')}</div>` : '';
  }

  // ---- Rows and bars ------------------------------------------------------

  rowHTML(node, i, rowH, people, selectedId, filterInfo) {
    const t = node.task;
    const cls = ['tl-row'];
    if (t.id === selectedId) cls.push('selected');
    if (filterInfo && !filterInfo.matches.has(t.id)) cls.push('context');
    return `<div class="${cls.join(' ')}" data-id="${escapeHtml(t.id)}" style="top:${i * rowH}px;height:${rowH}px">${this.barHTML(node, people)}</div>`;
  }

  barHTML(node, people) {
    const t = node.task;
    const r = this.range;
    const names = t.assignees.map((id) => people.get(id)?.name).filter(Boolean);
    const c = this.colorOf(node);
    const color = c ? `--c:${escapeHtml(c)};` : '';
    const title = escapeHtml(t.title || 'Untitled');
    const who = names.length ? `<span class="who"> · ${escapeHtml(names.join(', '))}</span>` : '';
    const status = STATUSES.find((s) => s.id === node.status)?.label ?? '';

    if (t.type === 'milestone' && !node.isSummary) {
      const cx = this.x(t.start) + r.ppd / 2;
      const tip = `${t.title || 'Untitled'}\nMilestone · ${fmtDate(t.start, true)}\n${status}${names.length ? ` · ${names.join(', ')}` : ''}`;
      return `<div class="tl-ms${node.status === 'done' ? ' done' : ''}" data-drag="move" style="${color}left:${cx}px" title="${escapeHtml(tip)}"></div>`
        + `<span class="tl-link-dot" data-link style="left:${cx + 9}px" title="Drag to a task that can only start after this one"></span>`
        + `<span class="tl-label" style="left:${cx + 20}px">${title} <span class="who">${fmtDate(t.start)}</span>${who}</span>`;
    }

    const left = this.x(node.start);
    const days = spanDays(node.start, node.end);
    const width = Math.max(days * r.ppd, 3);
    const tip = `${t.title || 'Untitled'}\n${fmtDate(node.start, true)} – ${fmtDate(node.end, true)} (${days} day${days === 1 ? '' : 's'})\n${status} · ${node.progress}%${names.length ? ` · ${names.join(', ')}` : ''}`;
    const kind = node.isSummary ? 'summary' : 'task';
    // Leaf tasks get resize handles on both ends (if there's room for them).
    const handles = !node.isSummary && width >= 14
      ? '<span class="tl-h start" data-drag="start"></span><span class="tl-h end" data-drag="end"></span>'
      : '';
    let moveTip = node.isSummary ? '\nDrag to move it with all its subtasks' : '';
    if (node.fixed) moveTip = `\nDates set by hand${node.outside ? '. Some subtasks fall outside them!' : ''}${moveTip}`;
    const extra = node.fixed ? ` fixed${node.outside ? ' outside' : ''}` : '';
    return `<div class="tl-bar ${kind}${extra} s-${node.status}" data-drag="move" style="${color}left:${left}px;width:${width}px" title="${escapeHtml(tip + moveTip)}"><i style="width:${node.progress}%"></i>${handles}</div>`
      + `<span class="tl-link-dot" data-link style="left:${left + width + 3}px" title="Drag to a task that can only start after this one"></span>`
      + `<span class="tl-label${node.isSummary ? ' strong' : ''}" style="left:${left + width + 16}px">${title}${who}</span>`;
  }

  setSelected(id) {
    this.selectedId = id;
    this.body.querySelector('.tl-row.selected')?.classList.remove('selected');
    if (id) this.body.querySelector(`.tl-row[data-id="${CSS.escape(id)}"]`)?.classList.add('selected');
    this.body.querySelectorAll('.tl-dep').forEach((g) => {
      g.classList.toggle('hl', !!id && (g.dataset.depFrom === id || g.dataset.depTo === id));
    });
  }

  // ---- Dependency arrows --------------------------------------------------

  /** Where an arrow leaves a predecessor / enters a successor, in body pixels. */
  outX(node) {
    const isMs = node.task.type === 'milestone' && !node.isSummary;
    return isMs ? this.x(node.task.start) + this.range.ppd / 2 + 8 : this.x(node.end) + this.range.ppd;
  }

  inX(node) {
    const isMs = node.task.type === 'milestone' && !node.isSummary;
    return isMs ? this.x(node.task.start) + this.range.ppd / 2 - 8 : this.x(node.start);
  }

  rowY(i) {
    return i * this.rowH + this.rowH / 2;
  }

  linksSVG(height) {
    const paths = [];
    const gap = 8;
    for (const succ of this.rows) {
      for (const predId of succ.task.dependsOn) {
        const pi = this.rowIndex.get(predId);
        if (pi === undefined) continue; // predecessor hidden (collapsed or filtered out)
        const pred = this.rows[pi];
        const si = this.rowIndex.get(succ.task.id);
        const x1 = this.outX(pred);
        const y1 = this.rowY(pi);
        const x2 = this.inX(succ);
        const y2 = this.rowY(si);
        let d;
        if (x2 - x1 >= gap * 2) {
          d = `M${x1},${y1} H${x1 + gap} V${y2} H${x2}`;
        } else {
          // Not enough room: go around through the gap between rows.
          const yMid = si > pi ? si * this.rowH : (si + 1) * this.rowH;
          d = `M${x1},${y1} H${x1 + gap} V${yMid} H${x2 - gap} V${y2} H${x2}`;
        }
        const bad = depConflict(pred, succ);
        const hl = this.selectedId && (this.selectedId === pred.task.id || this.selectedId === succ.task.id);
        const label = `${pred.task.title || 'Untitled'} → ${succ.task.title || 'Untitled'}${bad ? ' (starts before its predecessor finishes)' : ''}. Click to remove.`;
        paths.push(`<g class="tl-dep${bad ? ' bad' : ''}${hl ? ' hl' : ''}" data-dep-from="${escapeHtml(pred.task.id)}" data-dep-to="${escapeHtml(succ.task.id)}">`
          + `<title>${escapeHtml(label)}</title><path class="hit" d="${d}"/><path class="line" d="${d}"/></g>`);
      }
    }
    return `<svg class="tl-links" width="${this.range.width}" height="${height}">`
      + '<defs><marker id="tl-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0.5 L8,4 L0,7.5 z" fill="context-stroke"/></marker></defs>'
      + `${paths.join('')}<path class="tl-link-temp" d="M0,0"/></svg>`;
  }

  // ---- Dragging bars and drawing links ------------------------------------

  pointerDown(e) {
    if (e.button !== 0 || this.interaction) return;
    const rowEl = e.target.closest('.tl-row');
    if (!rowEl) return;
    const node = this.rows[this.rowIndex.get(rowEl.dataset.id)];
    if (!node) return;
    if (e.target.closest('[data-link]')) {
      e.preventDefault();
      this.startLink(e, node, rowEl);
      return;
    }
    const dragEl = e.target.closest('[data-drag]');
    if (!dragEl) return;
    e.preventDefault();
    this.startDrag(e, node, dragEl.dataset.drag, rowEl);
  }

  rowEl(id) {
    return this.body.querySelector(`.tl-row[data-id="${CSS.escape(id)}"]`);
  }

  /** Track the pointer until it is released; calls onMove(ev) and onEnd(). */
  track(onMove, onEnd) {
    const up = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      this.tip.hidden = true;
      this.interaction = null;
      onEnd();
      // The click that follows a drag must not count as a click.
      setTimeout(() => { this.suppressClick = false; }, 0);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  startDrag(e, node, mode, rowEl) {
    const ppd = this.range.ppd;
    const span = spanDays(node.start, node.end);
    const isMs = node.task.type === 'milestone' && !node.isSummary;
    const bar = rowEl.querySelector('.tl-bar, .tl-ms');
    const origLeft = bar.style.left;
    const origWidth = bar.style.width;
    const left0 = parseFloat(origLeft);
    const width0 = parseFloat(origWidth) || 0;
    // Moving a summary task moves everything inside it.
    const ids = mode === 'move' && node.isSummary ? [node.task.id, ...descendantIds(node)] : [node.task.id];
    const shifted = ids.map((id) => this.rowEl(id)).filter(Boolean)
      .flatMap((r) => [...r.querySelectorAll('.tl-bar, .tl-ms, .tl-label, .tl-link-dot')]);
    const trailing = [...rowEl.querySelectorAll('.tl-label, .tl-link-dot')];
    const it = { kind: 'drag', moved: false, delta: 0 };
    this.interaction = it;
    const x0 = e.clientX;

    const datesFor = (d) => {
      if (mode === 'start') return [addDays(node.start, d), node.end];
      if (mode === 'end') return [node.start, addDays(node.end, d)];
      return [addDays(node.start, d), addDays(node.end, d)];
    };

    const onMove = (ev) => {
      const dx = ev.clientX - x0;
      if (!it.moved && Math.abs(dx) < DRAG_THRESHOLD) return;
      if (!it.moved) {
        it.moved = true;
        this.suppressClick = true;
        document.body.classList.add('tl-dragging', `tl-drag-${mode}`);
        rowEl.classList.add('dragging');
      }
      let d = Math.round(dx / ppd);
      if (mode === 'start') d = Math.min(d, span - 1);
      if (mode === 'end') d = Math.max(d, -(span - 1));
      it.delta = d;
      const px = d * ppd;
      if (mode === 'move') {
        for (const el of shifted) el.style.translate = `${px}px 0`;
      } else if (mode === 'start') {
        bar.style.left = `${left0 + px}px`;
        bar.style.width = `${width0 - px}px`;
      } else {
        bar.style.width = `${width0 + px}px`;
        for (const el of trailing) el.style.translate = `${px}px 0`;
      }
      const [s, en] = datesFor(d);
      const len = spanDays(s, en);
      this.showTip(ev, isMs ? fmtDate(s, true) : `${fmtDate(s)} – ${fmtDate(en, true)} · ${len} day${len === 1 ? '' : 's'}`);
    };

    this.track(onMove, () => {
      document.body.classList.remove('tl-dragging', `tl-drag-${mode}`);
      if (it.moved && it.delta !== 0) {
        this.pendingRender = null;
        this.onMoveTask(node.task.id, mode, it.delta); // saving re-renders everything
        return;
      }
      // Nothing changed: put everything back.
      rowEl.classList.remove('dragging');
      for (const el of [...shifted, ...trailing]) el.style.translate = '';
      bar.style.left = origLeft;
      bar.style.width = origWidth;
      this.flushPending();
    });
  }

  startLink(e, fromNode, rowEl) {
    const temp = this.body.querySelector('.tl-link-temp');
    const fromId = fromNode.task.id;
    const x1 = this.outX(fromNode);
    const y1 = this.rowY(this.rowIndex.get(fromId));
    const it = { kind: 'link', target: null, check: null };
    this.interaction = it;
    this.suppressClick = true;
    rowEl.classList.add('link-source');
    document.body.classList.add('tl-linking');

    const clearTarget = () => {
      this.body.querySelectorAll('.link-target, .link-bad').forEach((el) => el.classList.remove('link-target', 'link-bad'));
    };

    const onMove = (ev) => {
      const b = this.body.getBoundingClientRect();
      temp.setAttribute('d', `M${x1},${y1} L${ev.clientX - b.left},${ev.clientY - b.top}`);
      temp.classList.add('on');
      const under = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.tl-row');
      const toId = under && this.body.contains(under) ? under.dataset.id : null;
      clearTarget();
      it.target = null;
      if (toId && toId !== fromId) {
        it.check = this.canLink(fromId, toId);
        it.target = toId;
        under.classList.add(it.check.ok ? 'link-target' : 'link-bad');
        const toTitle = this.rows[this.rowIndex.get(toId)]?.task.title || 'Untitled';
        this.showTip(ev, it.check.ok ? `“${toTitle}” can only start after “${fromNode.task.title || 'Untitled'}” finishes` : it.check.reason);
      } else {
        this.showTip(ev, 'Drop on the task that has to wait for this one');
      }
    };

    this.track(onMove, () => {
      clearTarget();
      rowEl.classList.remove('link-source');
      document.body.classList.remove('tl-linking');
      temp.classList.remove('on');
      if (it.target && it.check?.ok) {
        this.pendingRender = null;
        this.onLink(fromId, it.target);
      } else {
        this.flushPending();
      }
    });
  }

  flushPending() {
    if (this.pendingRender) {
      const args = this.pendingRender;
      this.pendingRender = null;
      this.render(args);
    }
  }

  showTip(ev, text) {
    this.tip.textContent = text;
    this.tip.hidden = false;
    this.tip.style.left = `${ev.clientX + 14}px`;
    this.tip.style.top = `${ev.clientY + 16}px`;
  }
}
