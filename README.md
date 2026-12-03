# Team Gantt

A Gantt chart your team can edit together. It is a static site with no build step, meant for GitHub Pages, with Firebase for shared storage (see [FIREBASE_SETUP.md](FIREBASE_SETUP.md)).

## Status

- **Phase 1 (done):** task table with unlimited nested subtasks, tasks vs. milestones, summary tasks that roll up dates and progress, assignees, inline editing, details panel, drag to reorder or nest, keyboard shortcuts, person filter, people manager, and JSON export/import. Data is saved in this browser only (localStorage).
- **Phase 2 (done):** timeline beside the table with Day/Week/Month zoom, a Today button, weekend shading, a today line, task bars with progress, brackets for summary tasks, diamonds for milestones (filled when done), a red outline on blocked tasks, and a resizable divider. Click a bar to select its task, double-click to edit it.
- **Phase 3 (done):** drag bars to move them, drag their ends to change dates, and drag a summary task to move everything inside it. Milestones can be dragged too. Finish-to-start dependencies can be added by dragging from the dot at the end of a bar onto another task, or from the details panel. Arrows turn red and dashed when a task starts before something it depends on is finished. "Move it later" fixes that and also moves the tasks waiting on it, but never moves milestones on its own. Loops and parent/subtask dependencies are blocked, and clicking an arrow removes it.
- **Phase 4 (done):** shared editing through Firebase. Google sign-in, an allowlist of members (admins manage it from the **Members** button), live updates between everyone who has the chart open, a "Saving… / All changes saved / Offline" indicator, and offline editing that syncs later. With no Firebase settings in `js/config.js`, the app runs in local mode as before.
- **Accounts:** people can create their own account (Google, or email and password with a confirmation email) and ask for access. Admins approve or decline requests under **Members**. There's also a password reset.
- Phase 5: polish (undo, CSV/PNG export).

## Run it locally

The app uses JavaScript modules, so it must be served over HTTP. Opening `index.html` directly from disk won't work.

```powershell
python -m http.server 8123
```

Then open <http://localhost:8123>.

## Sharing it with your team

1. Do the Firebase setup in [FIREBASE_SETUP.md](FIREBASE_SETUP.md), including pasting your settings into `js/config.js`.
2. Put this folder in a GitHub repository and turn on **Settings → Pages → Deploy from a branch** (branch `main`, folder `/ (root)`). The site appears at `https://<user or org>.github.io/<repo>/` after a minute or two.
3. Make sure that domain is listed under Firebase **Authentication → Settings → Authorized domains**.
4. Send your teammates the link. They create an account and ask for access, and you approve them under **Members**. You can also add their email addresses there yourself.

**Before each push, run `python tools/stamp.py`.** It updates the version stamps in `index.html`. Browsers keep the site's files for up to 10 minutes, and the stamps make sure nobody ends up with a mix of old and new files after an update.

For a second, separate chart, add `?chart=some-name` to the link. Each name is its own chart, and the same members can open all of them.

## Testing with the Firebase emulators (optional, for development)

`firebase.json` and `firestore.rules` let you run the app against local emulators instead of the real project. You'll need the Firebase CLI (`npm install -g firebase-tools`) and Java. Recent CLI versions need Java 21; with Java 11, use `firebase-tools@13`.

```powershell
firebase emulators:start --project demo-gantt --only auth,firestore
```

Then open <http://localhost:8123/?emulator>.

## Files

| File | What it does |
|---|---|
| `index.html` | Page layout |
| `css/app.css` | Styles |
| `js/app.js` | UI, rendering and all editing actions |
| `js/timeline.js` | Timeline header, grid and bars |
| `js/model.js` | Task tree, summary roll-ups, ordering rules |
| `js/store.js` | Local storage (used when Firebase isn't set up) |
| `js/firebase-store.js` | Firebase sign-in, members, and the shared Firestore store |
| `js/config.js` | Your Firebase settings and which chart to open |
| `firestore.rules` | Access rules (same as in FIREBASE_SETUP.md) |
| `firebase.json` | Emulator settings for local testing |
| `js/sample.js` | Example project |
| `js/util.js` | Date and string helpers |
