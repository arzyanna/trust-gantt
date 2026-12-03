// Storage layer. The app talks only to this interface, so the browser-only
// LocalStore can later be swapped for a Firestore-backed store without
// changing the UI code.
//
// Interface:
//   subscribe(cb) -> unsubscribe   cb({ tasks: Map, people: Map, meta })
//   putTask(task)                  create or replace one task
//   patchTasks([{ id, patch }])    update fields on several tasks at once
//   deleteTasks(ids)
//   putPerson(person) / deletePerson(id)
//   patchMeta(patch)               chart-level fields, e.g. { title }
//   exportData() / importData(data)
//
// Every write is per task or per person, which maps onto one Firestore
// document each, so two people editing different tasks never collide.

import { normalizeTask } from './model.js';

const KEY = 'gantt.data.v1';

export class LocalStore {
  constructor(userName = 'You') {
    this.userName = userName;
    this.listeners = new Set();
    this.load();
    // Another tab of the same browser changed the data: pick it up live.
    window.addEventListener('storage', (e) => {
      if (e.key === KEY) {
        this.load();
        this.emit();
      }
    });
  }

  load() {
    let data = null;
    try {
      data = JSON.parse(localStorage.getItem(KEY) || 'null');
    } catch {
      data = null;
    }
    this.applyData(data || {});
  }

  applyData(data) {
    this.tasks = new Map((data.tasks || []).map((t) => [t.id, normalizeTask(t)]));
    this.people = new Map((data.people || []).map((p) => [p.id, { ...p }]));
    this.meta = { title: 'Untitled project', ...(data.meta || {}) };
  }

  save() {
    localStorage.setItem(KEY, JSON.stringify(this.exportData()));
  }

  emit() {
    const snap = this.snapshot();
    for (const cb of this.listeners) cb(snap);
  }

  commit() {
    this.save();
    this.emit();
  }

  snapshot() {
    return { tasks: this.tasks, people: this.people, meta: this.meta };
  }

  subscribe(cb) {
    this.listeners.add(cb);
    cb(this.snapshot());
    return () => this.listeners.delete(cb);
  }

  /** Same interface as FirestoreStore; local writes are saved instantly. */
  onSyncState(cb) {
    cb({ pending: 0 });
    return () => {};
  }

  stop() {}

  stamp(obj) {
    return { ...obj, updatedAt: Date.now(), updatedBy: this.userName };
  }

  async putTask(task) {
    this.tasks.set(task.id, normalizeTask(this.stamp(task)));
    this.commit();
  }

  async patchTasks(patches) {
    for (const { id, patch } of patches) {
      const cur = this.tasks.get(id);
      if (!cur) continue;
      this.tasks.set(id, normalizeTask(this.stamp({ ...cur, ...patch })));
    }
    this.commit();
  }

  async deleteTasks(ids) {
    const gone = new Set(ids);
    for (const id of ids) this.tasks.delete(id);
    // Drop dependencies on the deleted tasks.
    for (const [tid, t] of this.tasks) {
      if (t.dependsOn.some((d) => gone.has(d))) {
        this.tasks.set(tid, this.stamp({ ...t, dependsOn: t.dependsOn.filter((d) => !gone.has(d)) }));
      }
    }
    this.commit();
  }

  async putPerson(person) {
    this.people.set(person.id, { ...person });
    this.commit();
  }

  async deletePerson(id) {
    this.people.delete(id);
    for (const [tid, t] of this.tasks) {
      if (t.assignees.includes(id)) {
        this.tasks.set(tid, this.stamp({ ...t, assignees: t.assignees.filter((a) => a !== id) }));
      }
    }
    this.commit();
  }

  async patchMeta(patch) {
    this.meta = { ...this.meta, ...patch };
    this.commit();
  }

  exportData() {
    return {
      format: 'team-gantt',
      version: 1,
      exportedAt: new Date().toISOString(),
      meta: this.meta,
      people: [...this.people.values()],
      tasks: [...this.tasks.values()],
    };
  }

  async importData(data) {
    if (!data || !Array.isArray(data.tasks) || !Array.isArray(data.people)) {
      throw new Error('This file is not a Gantt chart export.');
    }
    this.applyData(data);
    this.commit();
  }
}
