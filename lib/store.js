'use strict';
// File-backed project store. Everything about a project lives in one folder:
//   projects/<id>/project.json   name, created
//   projects/<id>/brief.md       what video we are making
//   projects/<id>/assets/**      source files (drop them here, in Finder or the UI)
//   projects/<id>/drafts/vN.mp4  rendered drafts (+ vN.json metadata, vN.strip.jpg filmstrip)
//   projects/<id>/notes/vN.json  review notes on draft N (+ notes/frames/*.jpg annotated stills)
//   projects/<id>/jobs/NNN/      render requests (job.json + REVIEW.md packet for the agent)
//   projects/<id>/work/          agent scratch space that persists between revisions
//   projects/<id>/aroll/         the A roll pass: edit document, proxies, locked renders (see lib/aroll.js)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(process.env.DAILIES_ROOT || path.join(__dirname, '..', 'projects'));
const RESERVED = new Set(['project.json', 'brief.md', 'assets', 'drafts', 'notes', 'jobs', 'work', 'exports', 'aroll']);
const KINDS = {
  video: ['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', 'mts'],
  image: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'heic', 'tif', 'tiff', 'svg', 'bmp'],
  audio: ['mp3', 'wav', 'm4a', 'aac', 'aif', 'aiff', 'flac', 'ogg'],
};

class UserError extends Error {}
const fail = (msg) => { throw new UserError(msg); };
const now = () => new Date().toISOString();
const readJSON = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
function writeJSON(f, data) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = f + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, f);
}
const kindOf = (name) => {
  const ext = path.extname(name).slice(1).toLowerCase();
  for (const [k, exts] of Object.entries(KINDS)) if (exts.includes(ext)) return k;
  return 'doc';
};
function fmtTime(t) {
  if (t == null) return 'whole video';
  const m = Math.floor(t / 60), s = t - m * 60;
  return `${m}:${s.toFixed(2).padStart(5, '0')}`;
}

// ---------- paths ----------
function projectDir(id) {
  if (typeof id !== 'string' || !id || id.startsWith('.') || /[\/\\\0]/.test(id)) fail('Invalid project id');
  const dir = path.join(ROOT, id);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) fail(`No such project: ${id}`);
  return dir;
}
// Resolve a project-relative path safely (no traversal, no hidden segments).
function resolveIn(id, rel) {
  const parts = String(rel || '').split('/').filter(Boolean);
  if (!parts.length || parts.some((p) => p === '..' || p.startsWith('.') || /[\\\0]/.test(p))) fail('Invalid path');
  return path.join(projectDir(id), ...parts);
}

// ---------- media probing ----------
function probe(file) {
  try {
    const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries',
      'format=duration:stream=codec_type,codec_name,width,height,r_frame_rate,pix_fmt:stream_side_data=rotation',
      '-of', 'json', file], { encoding: 'utf8', timeout: 30000 });
    const info = JSON.parse(out);
    const v = (info.streams || []).find((s) => s.codec_type === 'video');
    const a = (info.streams || []).find((s) => s.codec_type === 'audio');
    const res = { duration: parseFloat(info.format && info.format.duration) || 0 };
    if (v) {
      const [n, d] = String(v.r_frame_rate || '30/1').split('/').map(Number);
      const rot = Math.abs(((v.side_data_list || []).find((x) => x.rotation != null) || {}).rotation || 0);
      const swap = rot === 90 || rot === 270;
      Object.assign(res, {
        width: swap ? v.height : v.width, height: swap ? v.width : v.height,
        fps: d ? +(n / d).toFixed(3) : 30, vcodec: v.codec_name, pix_fmt: v.pix_fmt,
      });
    }
    if (a) res.acodec = a.codec_name;
    return res;
  } catch { return null; }
}

// ---------- projects ----------
function slugify(name) {
  return name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'project';
}
function createProject(name, brief) {
  name = String(name || '').trim();
  if (!name) fail('Give the project a name');
  fs.mkdirSync(ROOT, { recursive: true });
  let id = slugify(name), n = 2;
  while (fs.existsSync(path.join(ROOT, id))) id = `${slugify(name)}-${n++}`;
  const dir = path.join(ROOT, id);
  for (const d of ['assets', 'drafts', 'notes/frames', 'jobs', 'work']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  writeJSON(path.join(dir, 'project.json'), { name, created: now() });
  fs.writeFileSync(path.join(dir, 'brief.md'), String(brief || '').trim() + '\n');
  return id;
}
function meta(id) {
  const dir = projectDir(id);
  const m = readJSON(path.join(dir, 'project.json'), null) || { name: id, created: fs.statSync(dir).birthtime.toISOString() };
  return { id, ...m };
}
function getBrief(id) { try { return fs.readFileSync(path.join(projectDir(id), 'brief.md'), 'utf8').trim(); } catch { return ''; } }
function setBrief(id, brief) { fs.writeFileSync(path.join(projectDir(id), 'brief.md'), String(brief || '').trim() + '\n'); }

function listAssets(id) {
  const dir = projectDir(id), out = [];
  const walk = (abs, rel, depth) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name.endsWith('.part')) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (depth < 6) walk(path.join(abs, e.name), r, depth + 1); continue; }
      if (!e.isFile()) continue;
      const st = fs.statSync(path.join(abs, e.name));
      out.push({ path: r, name: e.name, size: st.size, mtime: st.mtimeMs, kind: kindOf(e.name) });
    }
  };
  if (fs.existsSync(path.join(dir, 'assets'))) walk(path.join(dir, 'assets'), 'assets', 0);
  // Files dropped loose into the project folder count as assets too.
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.') || RESERVED.has(e.name)) continue;
    if (e.isDirectory()) walk(path.join(dir, e.name), e.name, 1);
    else if (e.isFile()) { const st = fs.statSync(path.join(dir, e.name)); out.push({ path: e.name, name: e.name, size: st.size, mtime: st.mtimeMs, kind: kindOf(e.name) }); }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function listDrafts(id) {
  const dir = path.join(projectDir(id), 'drafts');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /^v\d+\.json$/.test(f)).map((f) => readJSON(path.join(dir, f), null))
    .filter(Boolean).sort((a, b) => a.version - b.version);
}
function listJobs(id) {
  const dir = path.join(projectDir(id), 'jobs');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /^\d+$/.test(f)).sort().map((f) => readJSON(path.join(dir, f, 'job.json'), null)).filter(Boolean);
}
const isOpen = (j) => j.status === 'queued' || j.status === 'working';
const jobFile = (id, jobId) => { if (!/^\d+$/.test(String(jobId))) fail('Invalid job id'); return path.join(projectDir(id), 'jobs', String(jobId), 'job.json'); };
function getJob(id, jobId) { return readJSON(jobFile(id, jobId), null) || fail(`No such job: ${jobId}`); }
function saveJob(id, job) { writeJSON(jobFile(id, job.id), job); }

function notesFile(id, v) { if (!Number.isInteger(v) || v < 1) fail('Invalid draft version'); return path.join(projectDir(id), 'notes', `v${v}.json`); }
function getNotes(id, v) { return readJSON(notesFile(id, v), []); }

function listProjects() {
  if (!fs.existsSync(ROOT)) return [];
  return fs.readdirSync(ROOT, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => {
    const m = meta(e.name), drafts = listDrafts(e.name), jobs = listJobs(e.name);
    return { ...m, drafts: drafts.length, openJob: (jobs.find(isOpen) || null) && jobs.find(isOpen).status };
  }).sort((a, b) => String(b.created).localeCompare(String(a.created)));
}
function getProject(id) {
  const drafts = listDrafts(id), notes = {};
  for (const d of drafts) notes[d.version] = getNotes(id, d.version);
  return { ...meta(id), dir: projectDir(id), brief: getBrief(id), assets: listAssets(id), drafts, notes, jobs: listJobs(id), aroll: arollState(id) };
}
// The A roll pass in brief (lib/aroll.js owns the document itself).
function arollState(id) {
  const doc = readJSON(path.join(projectDir(id), 'aroll', 'aroll.json'), null);
  if (!doc) return null;
  return { status: doc.status, rev: doc.rev, locking: !!doc.locking, locked: doc.locked || null, lockError: doc.lockError || null };
}
// What the agent needs to know about a locked A roll.
function arollSection(id) {
  const a = arollState(id), dir = projectDir(id);
  if (!a || !a.locked) return [];
  return ['## A roll (locked)', '',
    `The reviewer cut and locked the talking themselves: \`${path.join(dir, a.locked.file)}\` (${fmtTime(a.locked.duration)}).`,
    `Cut list — every clip with its source file, source in/out and place in the cut: \`${path.join(dir, a.locked.edl)}\`.`,
    'Build on this cut. Do not re-pick takes, reorder or retime the dialogue unless a note asks for exactly that; the cut list lets you go back to the camera originals at full quality.', ''];
}

// ---------- file and folder references (the @ picker in the notes box) ----------
const expandHome = (p) => (p === '~' || p.startsWith('~/') ? path.join(require('os').homedir(), p.slice(1)) : p);
// One folder's contents for the picker: folders first, hidden files left out.
function browse(p) {
  const dir = path.resolve(expandHome(String(p || '~').trim() || '~'));
  let st; try { st = fs.statSync(dir); } catch { fail(`No such folder: ${dir}`); }
  if (!st.isDirectory()) fail(`Not a folder: ${dir}`);
  let names; try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { fail(`Cannot open ${dir}`); }
  const entries = [];
  for (const e of names) {
    if (e.name.startsWith('.')) continue;
    let isDir = e.isDirectory();
    if (e.isSymbolicLink()) { try { isDir = fs.statSync(path.join(dir, e.name)).isDirectory(); } catch { continue; } }
    else if (!isDir && !e.isFile()) continue;
    entries.push({ name: e.name, dir: isDir, kind: isDir ? 'folder' : kindOf(e.name) });
  }
  entries.sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  return { path: dir, parent: path.dirname(dir) === dir ? null : path.dirname(dir), total: entries.length, entries: entries.slice(0, 2000) };
}
// Paths the reviewer pointed at in their notes (written as `/abs/path` or `~/path`), with what is there right now.
function referencedPaths(texts) {
  const seen = new Map();
  for (const text of texts) for (const m of String(text || '').matchAll(/`((?:~|\/)[^`\n]*)`/g)) {
    const raw = m[1].trim(), abs = path.resolve(expandHome(raw));
    if (seen.has(abs)) continue;
    let what = 'missing — ask which path was meant';
    try {
      const st = fs.statSync(abs);
      if (st.isDirectory()) { const n = fs.readdirSync(abs).filter((x) => !x.startsWith('.')).length; what = `folder, ${n} item${n === 1 ? '' : 's'}`; }
      else what = `${kindOf(abs) === 'doc' ? 'file' : kindOf(abs)}, ${st.size > 1e6 ? (st.size / 1e6).toFixed(1) + ' MB' : Math.ceil(st.size / 1e3) + ' KB'}`;
    } catch {}
    seen.set(abs, what);
  }
  return [...seen].map(([abs, what]) => `- \`${abs}\` — ${what}`);
}

// ---------- notes ----------
const clamp01 = (n) => { if (typeof n !== 'number' || !isFinite(n)) fail('Invalid shape coordinate'); return Math.min(1, Math.max(0, +n.toFixed(4))); };
function cleanShape(s) {
  const color = /^#[0-9a-f]{6}$/i.test(s.color) ? s.color : '#ff4d5e';
  if (s.type === 'rect' || s.type === 'ellipse') return { type: s.type, color, x: clamp01(s.x), y: clamp01(s.y), w: clamp01(s.w), h: clamp01(s.h) };
  if (s.type === 'arrow') return { type: 'arrow', color, x1: clamp01(s.x1), y1: clamp01(s.y1), x2: clamp01(s.x2), y2: clamp01(s.y2) };
  if (s.type === 'pen' && Array.isArray(s.points) && s.points.length > 1 && s.points.length <= 4000) return { type: 'pen', color, points: s.points.map((p) => [clamp01(p[0]), clamp01(p[1])]) };
  fail('Invalid shape');
}
function assertEditable(id, v) {
  const drafts = listDrafts(id);
  if (!drafts.length || drafts[drafts.length - 1].version !== v) fail('Notes can only be changed on the latest draft');
  if (listJobs(id).some(isOpen)) fail('Notes are locked while a render request is open');
}
function addNote(id, v, body) {
  assertEditable(id, v);
  const draft = listDrafts(id).find((d) => d.version === v);
  const text = String(body.text || '').trim();
  const shapes = Array.isArray(body.shapes) ? body.shapes.map(cleanShape) : [];
  if (!text && !shapes.length) fail('Write a comment or draw on the frame');
  if (text.length > 5000) fail('Comment is too long');
  let t = null;
  if (body.t != null) { if (typeof body.t !== 'number' || body.t < 0 || body.t > draft.duration + 0.1) fail('Invalid timestamp'); t = +body.t.toFixed(3); }
  else if (shapes.length) fail('Shapes need a timestamp');
  const note = { id: crypto.randomBytes(3).toString('hex'), t, text, shapes, frame: null, created: now(), job: null };
  if (t != null) saveFrame(id, v, note, body.frame);
  const notes = getNotes(id, v);
  notes.push(note);
  writeJSON(notesFile(id, v), notes);
  return note;
}
// Stores the annotated still the browser captured for a note (a JPEG data URL).
function saveFrame(id, v, note, dataUrl) {
  const m = typeof dataUrl === 'string' && /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) return false;
  note.frame = `notes/frames/v${v}-${note.id}.jpg`;
  const f = path.join(projectDir(id), note.frame);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, Buffer.from(m[1], 'base64'));
  return true;
}
function editNote(id, v, noteId, body) {
  assertEditable(id, v);
  const notes = getNotes(id, v), note = notes.find((n) => n.id === noteId);
  if (!note) fail('No such note');
  if (note.job) fail('That note was already sent');
  if (body.text !== undefined) {
    const text = String(body.text || '').trim();
    if (!text && !note.shapes.length) fail('Comment cannot be empty');
    note.text = text.slice(0, 5000);
  }
  if (body.t !== undefined && body.t !== null) { // move a timed note to another moment
    if (note.t == null) fail('A whole-video note has no timestamp');
    const draft = listDrafts(id).find((d) => d.version === v);
    if (typeof body.t !== 'number' || !isFinite(body.t) || body.t < 0 || body.t > draft.duration + 0.1) fail('Invalid timestamp');
    const t = +body.t.toFixed(3);
    if (t !== note.t) {
      note.t = t;
      // the old still shows the wrong frame now: replace it, or drop it if the browser could not capture one
      if (!saveFrame(id, v, note, body.frame) && note.frame) { fs.rmSync(path.join(projectDir(id), note.frame), { force: true }); note.frame = null; }
    }
  }
  note.edited = now();
  writeJSON(notesFile(id, v), notes);
  return note;
}
function deleteNote(id, v, noteId) {
  assertEditable(id, v);
  const notes = getNotes(id, v), note = notes.find((n) => n.id === noteId);
  if (!note) fail('No such note');
  if (note.job) fail('That note was already sent');
  if (note.frame) fs.rmSync(path.join(projectDir(id), note.frame), { force: true });
  writeJSON(notesFile(id, v), notes.filter((n) => n.id !== noteId));
}

// ---------- jobs ----------
function describeShape(s, W, H) {
  const pct = (n) => `${Math.round(n * 100)}%`, px = (x, y) => `(${Math.round(x * W)}, ${Math.round(y * H)})px`;
  if (s.type === 'rect' || s.type === 'ellipse') {
    return `${s.type === 'rect' ? 'box' : 'circle'} around x ${pct(s.x)}–${pct(s.x + s.w)}, y ${pct(s.y)}–${pct(s.y + s.h)} — ${px(s.x, s.y)} to ${px(s.x + s.w, s.y + s.h)}`;
  }
  if (s.type === 'arrow') return `arrow pointing at x ${pct(s.x2)}, y ${pct(s.y2)} ${px(s.x2, s.y2)}, drawn from x ${pct(s.x1)}, y ${pct(s.y1)}`;
  const xs = s.points.map((p) => p[0]), ys = s.points.map((p) => p[1]);
  return `freehand scribble covering x ${pct(Math.min(...xs))}–${pct(Math.max(...xs))}, y ${pct(Math.min(...ys))}–${pct(Math.max(...ys))}`;
}
function assetInventory(id) {
  const dir = projectDir(id);
  return listAssets(id).map((a) => {
    let extra = '';
    if (a.kind === 'video' || a.kind === 'audio') {
      const p = probe(path.join(dir, a.path));
      if (p) extra = a.kind === 'video' ? ` — ${p.width}x${p.height}, ${p.duration.toFixed(1)}s, ${p.fps}fps${p.acodec ? ', has audio' : ', silent'}` : ` — ${p.duration.toFixed(1)}s`;
    }
    return `- \`${path.join(dir, a.path)}\` (${a.kind}, ${(a.size / 1e6).toFixed(1)} MB)${extra}`;
  }).join('\n') || '_No source files yet._';
}
function reviewPacket(id, job) {
  const m = meta(id), dir = projectDir(id), L = [];
  const cli = `node ${path.join(__dirname, '..', 'cli.js')}`;
  if (job.type === 'initial') {
    L.push(`# First draft request — ${m.name}`, '', `Project folder: \`${dir}\``, '', '## Brief', '', getBrief(id) || '_No brief written._', '', ...styleSection(id), ...arollSection(id), '## Source files', '', assetInventory(id));
  } else if (job.type === 'aroll') {
    const d = listDrafts(id).find((x) => x.version === job.draft);
    const before = listDrafts(id).filter((x) => x.aroll).pop();
    L.push(`# A roll changed — ${m.name}: rebuild v${job.draft} on the new cut`, '', `Project folder: \`${dir}\``,
      `Latest draft: \`${path.join(dir, d.file)}\` (${d.width}x${d.height}, ${d.duration.toFixed(2)}s, ${d.fps}fps)`, '',
      'The reviewer unlocked the A roll, changed the cut and locked it again. Rebuild the latest draft on the new A roll: keep every graphic, caption, sound and note-driven change that still applies, moved to where its line now sits; drop what belonged to lines that are gone.',
      before ? `The cut the earlier drafts were built on: \`${path.join(dir, 'aroll', 'locks', String(before.aroll).padStart(3, '0') + '.json')}\`. Compare it with the new cut list below — clips are matched by source file and source time.` : '', '',
      ...arollSection(id), '## Brief (unchanged context)', '', getBrief(id) || '_No brief written._', '', ...styleSection(id), '## Source files', '', assetInventory(id));
  } else {
    const d = listDrafts(id).find((x) => x.version === job.draft);
    const notes = getNotes(id, job.draft).filter((n) => job.notes.includes(n.id));
    const timed = notes.filter((n) => n.t != null).sort((a, b) => a.t - b.t), general = notes.filter((n) => n.t == null);
    L.push(`# Revision request — ${m.name}: v${job.draft} → v${job.draft + 1}`, '',
      `Project folder: \`${dir}\``,
      `Draft reviewed: \`${path.join(dir, d.file)}\` (${d.width}x${d.height}, ${d.duration.toFixed(2)}s, ${d.fps}fps)`, '',
      `Times are seconds from the start of v${job.draft}. Positions are fractions of the frame from the top-left corner.`,
      'Each timed note has an annotated still: **open it with the Read tool** to see exactly what was marked. The shapes are reviewer markup, never something to render into the video.', '');
    if (general.length) { L.push('## Notes on the whole video', ''); for (const n of general) L.push(`- **[${n.id}]** ${n.text.replace(/\n/g, '\n  ')}`); L.push(''); }
    L.push(`## Timed notes (${timed.length})`, '');
    timed.forEach((n, i) => {
      L.push(`### ${i + 1}. [${n.id}] at ${fmtTime(n.t)} (${n.t.toFixed(3)}s, frame ${Math.round(n.t * d.fps)})`, '');
      L.push(n.text ? n.text.split('\n').map((l) => `> ${l}`).join('\n') : '> _(no text — see the marked region)_', '');
      for (const s of n.shapes) L.push(`- Marked: ${describeShape(s, d.width, d.height)}`);
      if (n.frame) L.push(`- Annotated still: \`${path.join(dir, n.frame)}\``);
      L.push('');
    });
    const refs = referencedPaths(notes.map((n) => n.text));
    if (refs.length) L.push('## Files and folders the notes point at', '', 'The reviewer picked these paths for you to look at or use. Read them before acting on the notes that mention them.', '', ...refs, '');
    L.push('## Brief (unchanged context)', '', getBrief(id) || '_No brief written._', '', ...styleSection(id), ...arollSection(id), '## Source files', '', assetInventory(id));
  }
  L.push('', '## When the new cut is ready', '', '```',
    `${cli} progress ${id} ${job.id} "what you are doing"   # optional, shows live in the UI`,
    `${cli} publish ${id} /abs/path/to/render.mp4 --job ${job.id} --summary "what changed" [--replies replies.json]`,
    `${cli} fail ${id} ${job.id} "why it could not be done"`, '```',
    job.type === 'revision' ? '`replies.json` maps note ids to a one-line answer each, e.g. `{"a1b2c3": "Moved the caption up 80px"}`.' : '');
  return L.join('\n');
}
function submit(id, type) {
  const jobs = listJobs(id), drafts = listDrafts(id);
  if (jobs.some(isOpen)) fail('A render request is already open for this project');
  const job = { id: String(jobs.length + 1).padStart(3, '0'), project: id, type, status: 'queued', created: now(), progress: [] };
  const a = arollState(id);
  if (a && !a.locked) fail(a.status === 'ready' ? 'Lock the A roll first — then the cut moves on to revisions' : 'The A roll pass is still open — lock it or discard it first');
  if (type === 'aroll') {
    if (!drafts.length) fail('There is no draft to rebuild yet');
    job.draft = drafts[drafts.length - 1].version;
  } else if (type === 'initial') {
    if (drafts.length) fail('This project already has a draft — send notes instead');
    if (!getBrief(id) && !listAssets(id).length) fail('Add a brief or some source files first');
  } else if (type === 'revision') {
    if (!drafts.length) fail('There is no draft to revise yet');
    job.draft = drafts[drafts.length - 1].version;
    const notes = getNotes(id, job.draft), fresh = notes.filter((n) => !n.job);
    if (!fresh.length) fail('Add at least one note first');
    job.notes = fresh.map((n) => n.id);
    for (const n of fresh) n.job = job.id;
    writeJSON(notesFile(id, job.draft), notes);
  } else fail('Unknown request type');
  saveJob(id, job);
  fs.writeFileSync(path.join(path.dirname(jobFile(id, job.id)), 'REVIEW.md'), reviewPacket(id, job));
  return job;
}
function releaseNotes(id, job) {
  if (job.type !== 'revision') return;
  const notes = getNotes(id, job.draft);
  for (const n of notes) if (n.job === job.id) n.job = null;
  writeJSON(notesFile(id, job.draft), notes);
}
function cancel(id, jobId) {
  const job = getJob(id, jobId);
  if (!isOpen(job)) fail('That request is already closed');
  Object.assign(job, { status: 'cancelled', finished: now() });
  saveJob(id, job); releaseNotes(id, job);
  return job;
}
function claim(id, jobId, by) {
  const job = getJob(id, jobId);
  if (job.status !== 'queued') fail(`Job ${jobId} is ${job.status}, not queued`);
  Object.assign(job, { status: 'working', claimed: now(), by: by || 'agent' });
  saveJob(id, job);
  return job;
}
function progress(id, jobId, msg) {
  const job = getJob(id, jobId);
  if (!isOpen(job)) fail('That request is already closed');
  if (job.status === 'queued') Object.assign(job, { status: 'working', claimed: now() });
  job.progress.push({ at: now(), msg: String(msg).slice(0, 500) });
  saveJob(id, job);
  return job;
}
function failJob(id, jobId, reason) {
  const job = getJob(id, jobId);
  if (!isOpen(job)) fail('That request is already closed');
  Object.assign(job, { status: 'failed', finished: now(), error: String(reason || 'No reason given').slice(0, 2000) });
  saveJob(id, job); releaseNotes(id, job); // notes become editable again so they can be re-sent
  return job;
}
function nextQueued() {
  for (const p of listProjects()) { const j = listJobs(p.id).find((x) => x.status === 'queued'); if (j) return j; }
  return null;
}
const packetPath = (id, jobId) => path.join(path.dirname(jobFile(id, jobId)), 'REVIEW.md');

// ---------- styles ----------
// A style is a saved look + edit recipe in styles/<id>/: style.json, samples/*.jpg, template/ (files to start an edit from).
const STYLES = path.join(__dirname, '..', 'styles');
function listStyles() {
  if (!fs.existsSync(STYLES)) return [];
  return fs.readdirSync(STYLES, { withFileTypes: true }).filter((e) => e.isDirectory() && /^[\w-]+$/.test(e.name)).map((e) => {
    const s = readJSON(path.join(STYLES, e.name, 'style.json'), null);
    if (!s) return null;
    let samples = []; try { samples = fs.readdirSync(path.join(STYLES, e.name, 'samples')).filter((f) => /^[\w.-]+\.(jpg|jpeg|png|webp)$/i.test(f)).sort(); } catch {}
    return { id: e.name, ...s, samples, dir: path.join(STYLES, e.name) };
  }).filter(Boolean);
}
function setStyle(id, styleId) {
  const f = path.join(projectDir(id), 'project.json'), m = readJSON(f, null) || { name: id, created: now() };
  if (!styleId) delete m.style;
  else { if (!listStyles().some((s) => s.id === styleId)) fail(`No such style: ${styleId}`); m.style = styleId; }
  writeJSON(f, m);
  return m.style || null;
}
function styleSection(id) {
  const st = listStyles().find((s) => s.id === meta(id).style);
  if (!st) return [];
  return ['## Style', '', `**${st.name}** — ${st.summary}`, '',
    `Follow \`${path.join(st.dir, 'style.json')}\` (fonts, colours, layout, motion, sound, editing rules) and start from the files in \`${path.join(st.dir, 'template')}\`. Samples: \`${path.join(st.dir, 'samples')}\`.`
      + (fs.existsSync(path.join(st.dir, 'STYLE.md')) ? ` The full spec for this style: \`${path.join(st.dir, 'STYLE.md')}\` — read it first.` : ''), ''];
}

// ---------- exports ----------
// Where finished exports are copied, besides the project's own exports/ folder. Must already exist.
function setExportDir(id, dir) {
  const f = path.join(projectDir(id), 'project.json'), m = readJSON(f, null) || { name: id, created: now() };
  dir = String(dir || '').trim().replace(/^~(?=\/|$)/, require('os').homedir());
  if (!dir) delete m.exportDir;
  else {
    if (!path.isAbsolute(dir)) fail('Use the full path of the folder');
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) fail(`That folder does not exist: ${dir}`);
    m.exportDir = path.resolve(dir);
  }
  writeJSON(f, m);
  return m.exportDir || null;
}
function exportVideo(id, src, opts = {}) {
  const dir = projectDir(id), m = meta(id);
  src = path.resolve(src);
  if (!fs.existsSync(src)) fail(`File not found: ${src}`);
  const base = String(opts.name || path.basename(src, path.extname(src))).replace(/[\/\\:\0]/g, '-').replace(/\.mp4$/i, '');
  if (!base || base.startsWith('.')) fail('Invalid export name');
  const targets = [path.join(dir, 'exports', base + '.mp4')];
  if (m.exportDir) {
    if (!fs.existsSync(m.exportDir)) fail(`The export folder is missing: ${m.exportDir}`);
    const t = path.join(m.exportDir, base + '.mp4');
    if (fs.existsSync(t) && !opts.overwrite) fail(`${t} already exists — pass --overwrite or choose another --name`);
    targets.push(t);
  }
  for (const t of targets) {
    if (path.resolve(t) === src) continue;
    fs.mkdirSync(path.dirname(t), { recursive: true });
    fs.copyFileSync(src, t + '.part'); fs.renameSync(t + '.part', t);
  }
  return { targets, exportDir: m.exportDir || null };
}

// ---------- publishing a draft ----------
function publish(id, src, opts = {}) {
  const dir = projectDir(id);
  src = path.resolve(src);
  if (!fs.existsSync(src)) fail(`File not found: ${src}`);
  const info = probe(src);
  if (!info || !info.width || !(info.duration > 0)) fail('That file is not a readable video');
  let job = null;
  if (opts.job) { job = getJob(id, opts.job); if (!isOpen(job)) fail(`Job ${opts.job} is already ${job.status}`); }
  let replies = {};
  if (opts.replies) { replies = readJSON(path.resolve(opts.replies), null); if (!replies || typeof replies !== 'object') fail('--replies must be a JSON object of noteId → text'); }

  const drafts = listDrafts(id), version = drafts.length ? drafts[drafts.length - 1].version + 1 : 1;
  const out = path.join(dir, 'drafts', `v${version}.mp4`), tmp = out + '.part.mp4';
  fs.mkdirSync(path.dirname(out), { recursive: true });
  // Browsers need H.264/yuv420p + AAC with the index up front. Remux when already compliant, re-encode otherwise.
  const ok = /\.(mp4|m4v|mov)$/i.test(src) && info.vcodec === 'h264' && info.pix_fmt === 'yuv420p' && (!info.acodec || info.acodec === 'aac');
  const args = ok ? ['-c', 'copy'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:a', 'aac', '-b:a', '192k'];
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', src, ...args, '-movflags', '+faststart', tmp], { stdio: ['ignore', 'ignore', 'inherit'], timeout: 30 * 60000 });
  fs.renameSync(tmp, out);
  const final = probe(out);
  // Filmstrip for the timeline: 20 evenly spaced frames in one row.
  const N = 20, strip = path.join(dir, 'drafts', `v${version}.strip.jpg`);
  try {
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', out, '-vf', `fps=${(N / final.duration).toFixed(5)},scale=-2:80,tile=${N}x1`, '-frames:v', '1', '-q:v', '4', strip], { stdio: 'ignore', timeout: 120000 });
  } catch { /* the timeline works without it */ }
  const draft = {
    version, file: `drafts/v${version}.mp4`, strip: fs.existsSync(strip) ? `drafts/v${version}.strip.jpg` : null,
    duration: final.duration, width: final.width, height: final.height, fps: final.fps, hasAudio: !!final.acodec,
    created: now(), job: job ? job.id : null, summary: String(opts.summary || '').trim(), replies,
  };
  if (opts.aroll) draft.aroll = opts.aroll; // this draft is the locked A roll itself, nothing built on it yet
  writeJSON(path.join(dir, 'drafts', `v${version}.json`), draft);
  if (job) { Object.assign(job, { status: 'done', finished: now(), result: version }); saveJob(id, job); }
  return draft;
}

module.exports = {
  ROOT, UserError, fmtTime, kindOf, probe, projectDir, resolveIn,
  createProject, listProjects, getProject, arollState, browse, referencedPaths, setBrief, listAssets, listDrafts, listJobs, getJob, getNotes,
  addNote, editNote, deleteNote, setExportDir, exportVideo, listStyles, setStyle, STYLES, submit, cancel, claim, progress, failJob, nextQueued, packetPath, publish, isOpen,
};
