// Example project, dated relative to this week, for trying the app out.

import { addDays, todayISO, parseISO, uid, PERSON_COLORS } from './util.js';
import { newTask } from './model.js';

export function sampleData() {
  // Start on the Monday of the current week.
  const today = todayISO();
  const dow = (new Date(parseISO(today)).getUTCDay() + 6) % 7;
  const d0 = addDays(today, -dow);
  const day = (n) => addDays(d0, n);

  const people = ['Sam', 'Priya', 'Jordan', 'Maria'].map((name, i) => ({
    id: uid(), name, color: PERSON_COLORS[i],
  }));
  const [sam, priya, jordan, maria] = people.map((p) => p.id);

  const tasks = [];
  let order = 0;
  const add = (parent, title, start, end, extra = {}) => {
    const t = newTask({
      title, start: day(start), end: day(end), parentId: parent?.id ?? null, order: (order += 1024), ...extra,
    });
    tasks.push(t);
    return t;
  };
  const ms = (parent, title, at, extra = {}) => add(parent, title, at, at, { type: 'milestone', ...extra });

  const after = (...preds) => ({ dependsOn: preds.map((p) => p.id) });

  const research = add(null, 'Research phase', 0, 14);
  add(research, 'Literature review', 0, 6, { assignees: [sam], status: 'done', progress: 100 });
  const pilot = add(research, 'Pilot interviews', 5, 12, { assignees: [priya, jordan] });
  const recruit = add(pilot, 'Recruit participants', 5, 7, { assignees: [priya], status: 'done', progress: 100 });
  const interviews = add(pilot, 'Run interviews', 8, 12, { assignees: [priya, jordan], status: 'in-progress', progress: 20, ...after(recruit) });
  ms(research, 'Research complete', 14, after(interviews));

  const build = add(null, 'Build prototype', 13, 29);
  const pipeline = add(build, 'Data pipeline', 13, 21, { assignees: [jordan], color: '#0891b2' });
  const vis = add(build, 'Visualization UI', 15, 28, { assignees: [maria] });
  add(vis, 'Layout & interactions', 15, 21, { assignees: [maria] });
  add(vis, 'Rendering performance', 22, 28, { assignees: [maria, sam], ...after(pipeline) });
  const demo = ms(build, 'Prototype demo', 29, after(vis));

  const study = add(null, 'User study', 10, 48);
  const irb = add(study, 'IRB amendment', 10, 20, { assignees: [priya], status: 'blocked', notes: 'Waiting on review board feedback.' });
  const sessions = add(study, 'Study sessions', 30, 40, { assignees: [priya, sam], ...after(irb, demo) });
  const analysis = add(study, 'Analysis', 41, 48, { assignees: [sam, jordan], ...after(sessions) });

  ms(null, 'Paper deadline', 55, { color: '#dc2626', ...after(analysis) });

  return {
    meta: { title: 'Example research project' },
    people,
    tasks,
  };
}
