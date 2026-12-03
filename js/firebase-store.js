// Firebase backend: Google sign-in, the member allowlist, and a Firestore
// store with the same interface as LocalStore (see store.js).
//
// Firestore layout:
//   members/{email}                  { role: 'admin' | 'member', name }
//   accessRequests/{email}           { email, name, requestedAt }  (waiting for an admin)
//   charts/{chartId}                 { title }
//   charts/{chartId}/tasks/{taskId}  task fields (see model.js)
//   charts/{chartId}/people/{id}     { name, color }
//
// Only loaded when Firebase is configured, so local mode never downloads it.

import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.6.0/firebase-app.js';
import {
  getAuth, onAuthStateChanged, signInWithPopup, signInWithCredential, GoogleAuthProvider,
  signOut, connectAuthEmulator, createUserWithEmailAndPassword, signInWithEmailAndPassword,
  sendEmailVerification, sendPasswordResetEmail, updateProfile,
} from 'https://www.gstatic.com/firebasejs/12.6.0/firebase-auth.js';
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager, memoryLocalCache,
  connectFirestoreEmulator, doc, collection, onSnapshot, writeBatch, getDoc, setDoc, deleteDoc,
} from 'https://www.gstatic.com/firebasejs/12.6.0/firebase-firestore.js';
import { normalizeTask } from './model.js';

const BATCH_LIMIT = 450; // Firestore allows 500 writes per batch

export class FirebaseSession {
  constructor(config, { useEmulators = false } = {}) {
    this.app = initializeApp(config);
    this.auth = getAuth(this.app);
    let localCache;
    try {
      // Keep a copy in the browser so the chart opens fast and works offline.
      localCache = useEmulators ? memoryLocalCache() : persistentLocalCache({ tabManager: persistentMultipleTabManager() });
    } catch {
      localCache = memoryLocalCache();
    }
    this.db = initializeFirestore(this.app, { localCache });
    if (useEmulators) {
      connectAuthEmulator(this.auth, 'http://127.0.0.1:9099', { disableWarnings: true });
      connectFirestoreEmulator(this.db, '127.0.0.1', 8080);
      // Lets automated tests sign in as anyone. Emulator only.
      window.__testSignIn = (email, name = email.split('@')[0]) => signInWithCredential(
        this.auth,
        GoogleAuthProvider.credential(JSON.stringify({ sub: email, email, email_verified: true, name })),
      );
    }
  }

  onAuth(cb) {
    return onAuthStateChanged(this.auth, cb);
  }

  signIn() {
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    return signInWithPopup(this.auth, provider);
  }

  signOut() {
    return signOut(this.auth);
  }

  // ---- Email and password accounts ----------------------------------------

  async signUpWithEmail(name, email, password) {
    const cred = await createUserWithEmailAndPassword(this.auth, email.trim(), password);
    if (name) await updateProfile(cred.user, { displayName: name.trim() });
    await sendEmailVerification(cred.user);
    return cred.user;
  }

  signInWithEmail(email, password) {
    return signInWithEmailAndPassword(this.auth, email.trim(), password);
  }

  resetPassword(email) {
    return sendPasswordResetEmail(this.auth, email.trim());
  }

  resendVerification() {
    return sendEmailVerification(this.auth.currentUser);
  }

  /** Email/password accounts must confirm their address before they can do anything. */
  needsVerification(user) {
    return !user.emailVerified && user.providerData.some((p) => p.providerId === 'password');
  }

  /** Re-check whether the address has been confirmed; refreshes the sign-in token if so. */
  async refreshVerified() {
    const user = this.auth.currentUser;
    if (!user) return false;
    await user.reload();
    if (user.emailVerified) await user.getIdToken(true);
    return user.emailVerified;
  }

  /**
   * The database checks the sign-in token, not the account. A token issued
   * before the person confirmed their email still says "not confirmed" (for
   * example after they clicked the link and reloaded), so get a new one.
   */
  async ensureFreshToken(user) {
    if (!user?.emailVerified) return;
    const token = await user.getIdTokenResult();
    if (!token.claims.email_verified) await user.getIdToken(true);
  }

  get currentUser() {
    return this.auth.currentUser;
  }

  // ---- Access requests ----------------------------------------------------

  requestRef(email) {
    return doc(this.db, 'accessRequests', email.toLowerCase());
  }

  async hasRequested(user) {
    try {
      return (await getDoc(this.requestRef(user.email))).exists();
    } catch {
      return false;
    }
  }

  async requestAccess(user) {
    const email = user.email.toLowerCase();
    const write = () => setDoc(this.requestRef(email), { email, name: user.displayName || '', requestedAt: Date.now() });
    try {
      await write();
    } catch (err) {
      if (err.code !== 'permission-denied') throw err;
      // Possibly an outdated token: get a fresh one and try once more.
      await user.getIdToken(true);
      await write();
    }
  }

  watchRequests(cb, onError) {
    return onSnapshot(collection(this.db, 'accessRequests'), (snap) => {
      cb(snap.docs.map((d) => ({ ...d.data(), email: d.id })).sort((a, b) => (a.requestedAt || 0) - (b.requestedAt || 0)));
    }, onError);
  }

  /** Make the requester a member and clear the request, in one step. */
  approveRequest(req, role = 'member') {
    const batch = writeBatch(this.db);
    batch.set(doc(this.db, 'members', req.email), { role, name: req.name || '' }, { merge: true });
    batch.delete(this.requestRef(req.email));
    return batch.commit();
  }

  declineRequest(email) {
    return deleteDoc(this.requestRef(email));
  }

  // ---- Members --------------------------------------------------------------

  /** { member: bool, role } for the signed-in user. Non-members can't read the list at all. */
  async membership(user) {
    const email = (user.email || '').toLowerCase();
    if (!email) return { member: false };
    try {
      const snap = await getDoc(doc(this.db, 'members', email));
      return snap.exists() ? { member: true, role: snap.data().role || 'member' } : { member: false };
    } catch (err) {
      if (err.code === 'permission-denied') return { member: false };
      throw err;
    }
  }

  watchMembers(cb, onError) {
    return onSnapshot(collection(this.db, 'members'), (snap) => {
      cb(snap.docs.map((d) => ({ email: d.id, ...d.data() })).sort((a, b) => a.email.localeCompare(b.email)));
    }, onError);
  }

  setMember(email, data) {
    return setDoc(doc(this.db, 'members', email.trim().toLowerCase()), data, { merge: true });
  }

  removeMember(email) {
    return deleteDoc(doc(this.db, 'members', email));
  }
}

export class FirestoreStore {
  constructor(db, chartId, user, { onError } = {}) {
    this.db = db;
    this.chartRef = doc(db, 'charts', chartId);
    this.tasksCol = collection(this.chartRef, 'tasks');
    this.peopleCol = collection(this.chartRef, 'people');
    this.userName = user.displayName || user.email || 'Someone';
    this.onError = onError || ((err) => console.error(err));
    this.tasks = new Map();
    this.people = new Map();
    this.meta = { title: 'Untitled project' };
    this.listeners = new Set();
    this.syncListeners = new Set();
    this.loaded = { tasks: false, people: false, meta: false };
    this.pending = 0;
    this.unsubs = [];
    this.start();
  }

  // ---- Reading ----------------------------------------------------------

  start() {
    const fail = (err) => this.onError(err);
    this.unsubs.push(onSnapshot(this.tasksCol, (snap) => {
      for (const ch of snap.docChanges()) {
        if (ch.type === 'removed') this.tasks.delete(ch.doc.id);
        else this.tasks.set(ch.doc.id, normalizeTask({ ...ch.doc.data(), id: ch.doc.id }));
      }
      this.loaded.tasks = true;
      this.emit();
    }, fail));
    // Metadata changes too, so we know when the list has come from the server
    // and not just the offline copy (see peopleSynced).
    this.unsubs.push(onSnapshot(this.peopleCol, { includeMetadataChanges: true }, (snap) => {
      for (const ch of snap.docChanges()) {
        if (ch.type === 'removed') this.people.delete(ch.doc.id);
        else this.people.set(ch.doc.id, { ...ch.doc.data(), id: ch.doc.id });
      }
      this.loaded.people = true;
      this.peopleSynced = this.peopleSynced || !snap.metadata.fromCache;
      this.emit();
    }, fail));
    this.unsubs.push(onSnapshot(this.chartRef, (snap) => {
      this.meta = { title: 'Untitled project', ...(snap.data() || {}) };
      this.loaded.meta = true;
      this.emit();
    }, fail));
  }

  stop() {
    this.unsubs.forEach((u) => u());
    this.unsubs = [];
  }

  get ready() {
    return this.loaded.tasks && this.loaded.people && this.loaded.meta;
  }

  snapshot() {
    return { tasks: this.tasks, people: this.people, meta: this.meta };
  }

  emit() {
    if (!this.ready) return;
    const snap = this.snapshot();
    for (const cb of this.listeners) cb(snap);
  }

  subscribe(cb) {
    this.listeners.add(cb);
    if (this.ready) cb(this.snapshot());
    return () => this.listeners.delete(cb);
  }

  /** cb({ pending }) whenever the number of unsaved writes changes. */
  onSyncState(cb) {
    this.syncListeners.add(cb);
    cb({ pending: this.pending });
    return () => this.syncListeners.delete(cb);
  }

  // ---- Writing ----------------------------------------------------------
  // Each write shows up locally at once (Firestore applies it to its local
  // copy and fires the listeners above), then syncs in the background.

  stamp(obj) {
    return { ...obj, updatedAt: Date.now(), updatedBy: this.userName };
  }

  taskRef(id) {
    return doc(this.tasksCol, id);
  }

  personRef(id) {
    return doc(this.peopleCol, id);
  }

  /** ops: [kind, ref, data] with kind 'set' | 'merge' | 'delete'. */
  async write(ops) {
    if (!ops.length) return;
    this.setPending(+1);
    try {
      for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
        const batch = writeBatch(this.db);
        for (const [kind, ref, data] of ops.slice(i, i + BATCH_LIMIT)) {
          if (kind === 'delete') batch.delete(ref);
          else batch.set(ref, stripUndefined(data), kind === 'merge' ? { merge: true } : {});
        }
        await batch.commit();
      }
    } catch (err) {
      this.onError(err);
    } finally {
      this.setPending(-1);
    }
  }

  setPending(d) {
    this.pending += d;
    for (const cb of this.syncListeners) cb({ pending: this.pending });
  }

  putTask(task) {
    const { id, ...data } = normalizeTask(task);
    return this.write([['set', this.taskRef(id), this.stamp(data)]]);
  }

  patchTasks(patches) {
    return this.write(patches
      .filter(({ id }) => this.tasks.has(id))
      .map(({ id, patch }) => {
        const { id: _ignored, ...data } = patch;
        return ['merge', this.taskRef(id), this.stamp(data)];
      }));
  }

  deleteTasks(ids) {
    const gone = new Set(ids);
    const ops = ids.map((id) => ['delete', this.taskRef(id)]);
    for (const [tid, t] of this.tasks) {
      if (!gone.has(tid) && t.dependsOn.some((d) => gone.has(d))) {
        ops.push(['merge', this.taskRef(tid), this.stamp({ dependsOn: t.dependsOn.filter((d) => !gone.has(d)) })]);
      }
    }
    return this.write(ops);
  }

  putPerson(person) {
    const { id, ...data } = person;
    return this.write([['set', this.personRef(id), data]]);
  }

  /**
   * Link a person on the list to a sign-in email. If that account was linked
   * to another person (mergeFromId), that entry is removed and its tasks are
   * assigned to this person instead.
   */
  claimPerson(personId, email, mergeFromId = null) {
    const ops = [['merge', this.personRef(personId), { email }]];
    if (mergeFromId && mergeFromId !== personId) {
      ops.push(['delete', this.personRef(mergeFromId)]);
      for (const [tid, t] of this.tasks) {
        if (t.assignees.includes(mergeFromId)) {
          const assignees = [...new Set(t.assignees.map((a) => (a === mergeFromId ? personId : a)))];
          ops.push(['merge', this.taskRef(tid), this.stamp({ assignees })]);
        }
      }
    }
    return this.write(ops);
  }

  deletePerson(id) {
    const ops = [['delete', this.personRef(id)]];
    for (const [tid, t] of this.tasks) {
      if (t.assignees.includes(id)) {
        ops.push(['merge', this.taskRef(tid), this.stamp({ assignees: t.assignees.filter((a) => a !== id) })]);
      }
    }
    return this.write(ops);
  }

  patchMeta(patch) {
    return this.write([['merge', this.chartRef, patch]]);
  }

  exportData() {
    return {
      format: 'team-gantt',
      version: 1,
      exportedAt: new Date().toISOString(),
      meta: { title: this.meta.title, ...(this.meta.groupColors ? { groupColors: this.meta.groupColors } : {}) },
      people: [...this.people.values()],
      tasks: [...this.tasks.values()],
    };
  }

  /** Replace the whole chart with an export file's contents. */
  importData(data) {
    if (!data || !Array.isArray(data.tasks) || !Array.isArray(data.people)) {
      return Promise.reject(new Error('This file is not a Gantt chart export.'));
    }
    const tasks = data.tasks.filter((t) => t && typeof t.id === 'string').map(normalizeTask);
    const people = data.people.filter((p) => p && typeof p.id === 'string');
    const keepTasks = new Set(tasks.map((t) => t.id));
    const keepPeople = new Set(people.map((p) => p.id));
    const ops = [];
    for (const id of this.tasks.keys()) if (!keepTasks.has(id)) ops.push(['delete', this.taskRef(id)]);
    for (const id of this.people.keys()) if (!keepPeople.has(id)) ops.push(['delete', this.personRef(id)]);
    for (const p of people) {
      const { id, ...rest } = p;
      ops.push(['set', this.personRef(id), rest]);
    }
    for (const t of tasks) {
      const { id, ...rest } = t;
      ops.push(['set', this.taskRef(id), this.stamp(rest)]);
    }
    ops.push(['set', this.chartRef, {
      title: data.meta?.title || 'Untitled project',
      ...(data.meta?.groupColors ? { groupColors: data.meta.groupColors } : {}),
    }]);
    return this.write(ops);
  }
}

function stripUndefined(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out;
}
