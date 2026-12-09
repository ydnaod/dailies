'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { pipeline } = require('stream/promises');
const store = require('./lib/store');
const aroll = require('./lib/aroll');

const PORT = parseInt(process.env.DAILIES_PORT || '8770', 10);
const HOST = '127.0.0.1';
const PUBLIC = path.join(__dirname, 'public');
const CONFIG = process.env.DAILIES_CONFIG || path.join(__dirname, 'dailies.config.json');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.pdf': 'application/pdf',
};

// ---------- live updates (SSE) and agent presence ----------
const streams = new Set();
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data || {})}\n\n`;
  for (const res of streams) res.write(msg);
}
const waiters = new Set(); // long-polling agents
let lastWaiter = 0;
const agentListening = () => waiters.size > 0 || Date.now() - lastWaiter < 40000;
let lastPresence = null;
function presenceChanged() {
  const v = agentListening();
  if (v !== lastPresence) { lastPresence = v; broadcast('presence', { listening: v, auto: autoState() }); }
}
setInterval(presenceChanged, 5000).unref();

// Hand the oldest queued job to one waiting agent, claiming it so no one else takes it.
function dispatch() {
  while (waiters.size) {
    const job = store.nextQueued();
    if (!job) return;
    const w = waiters.values().next().value;
    waiters.delete(w); clearTimeout(w.timer);
    const claimed = store.claim(job.project, job.id, 'claude-session');
    json(w.res, 200, { job: claimed, packet: store.packetPath(job.project, job.id) });
    lastWaiter = Date.now();
    broadcast('change', { project: job.project });
  }
}

// Auto-start: when notes are sent and no Claude session is listening, the server starts a headless one for the job.
// Switched on from the UI (the agent pill) and remembered in dailies.config.json:
//   { "autoLaunch": true, "command": ["claude", "-p", ...] }   — the request is written to the command's stdin.
// ONE agent at a time, across all projects: each one may run Whisper / ffmpeg / renders, and those must never overlap.
const DEFAULT_AGENT = ['claude', '-p', '--permission-mode', 'acceptEdits', '--allowedTools', 'Bash,Read,Write,Edit,Glob,Grep'];
const readConfig = () => { try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')) || {}; } catch { return {}; } };
let autoAgent = null, autoTimer = null;
const autoState = () => ({ enabled: !!readConfig().autoLaunch, running: autoAgent ? { project: autoAgent.project, job: autoAgent.job, started: autoAgent.started } : null });
function setAutoLaunch(on) {
  const cfg = readConfig(); cfg.autoLaunch = !!on;
  fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 2) + '\n');
  broadcast('presence', { listening: agentListening(), auto: autoState() });
  launchNext();
}
function launchNext() {
  clearTimeout(autoTimer);
  const cfg = readConfig();
  if (autoAgent || !cfg.autoLaunch) return;
  const job = store.nextQueued();
  if (!job) return;
  // A live session takes queued jobs itself (dispatch). Look again shortly in case it has gone away.
  if (agentListening()) { autoTimer = setTimeout(launchNext, 5000); autoTimer.unref(); return; }
  const packet = store.packetPath(job.project, job.id), logPath = path.join(path.dirname(packet), 'agent.log');
  const prompt = `A Dailies render request is waiting. Follow AGENTS.md in this repo. Claim job ${job.id} of project "${job.project}" (node cli.js claim ${job.project} ${job.id}), read ${packet}, make the video, and publish it to that job. `
    + 'Nobody is watching this session: if you need a decision or cannot finish, close the job with node cli.js fail and say what you need. Run heavy work (Whisper, ffmpeg, renders) strictly one at a time.';
  const cmd = Array.isArray(cfg.command) && cfg.command.length ? cfg.command : DEFAULT_AGENT;
  const me = autoAgent = { project: job.project, job: job.id, started: new Date().toISOString() };
  let over = false;
  const done = (why) => {
    if (over) return; over = true;
    if (autoAgent === me) autoAgent = null;
    try { const cur = store.getJob(job.project, job.id); if (store.isOpen(cur)) store.failJob(job.project, job.id, `${why} Its log: ${logPath}`); } catch {}
    broadcast('change', { project: job.project }); broadcast('presence', { listening: agentListening(), auto: autoState() });
    launchNext();
  };
  try {
    const log = fs.openSync(logPath, 'a');
    const child = spawn(cmd[0], cmd.slice(1), { cwd: __dirname, detached: true, stdio: ['pipe', log, log] });
    fs.closeSync(log);
    child.on('error', (e) => done(`Claude could not be started automatically (${e.code === 'ENOENT' ? `${cmd[0]} was not found` : e.message}).`));
    child.on('exit', (code) => done(`Claude was started automatically but stopped before publishing (exit code ${code}). Send the notes again, or start a session and say "listen for Dailies notes".`));
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
    child.unref();
  } catch (e) { done(`Claude could not be started automatically (${e.message}).`); }
  broadcast('presence', { listening: agentListening(), auto: autoState() });
}

aroll.onChange((project) => { broadcast('change', { project }); dispatch(); launchNext(); });

// ---------- helpers ----------
function json(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req, limit = 30 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new store.UserError('Request too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new store.UserError('Invalid JSON')); } });
    req.on('error', reject);
  });
}
function sendFile(req, res, file, cache) {
  let st; try { st = fs.statSync(file); } catch { return json(res, 404, { error: 'Not found' }); }
  if (!st.isFile()) return json(res, 404, { error: 'Not found' });
  const head = { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': cache || 'no-cache', 'X-Content-Type-Options': 'nosniff' };
  let start = 0, end = st.size - 1, code = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = parseInt(m[1], 10); if (m[2]) end = Math.min(end, parseInt(m[2], 10)); } else start = Math.max(0, st.size - parseInt(m[2], 10));
    if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    code = 206; head['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
  }
  head['Content-Length'] = end - start + 1;
  res.writeHead(code, head);
  if (req.method === 'HEAD' || st.size === 0) return res.end();
  fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
}
function thumb(req, res, id, rel) {
  const src = store.resolveIn(id, rel);
  const st = fs.statSync(src);
  const cacheDir = path.join(store.projectDir(id), '.cache');
  const out = path.join(cacheDir, crypto.createHash('sha1').update(`${rel}:${st.size}:${st.mtimeMs}`).digest('hex') + '.jpg');
  if (fs.existsSync(out)) return sendFile(req, res, out, 'max-age=3600');
  fs.mkdirSync(cacheDir, { recursive: true });
  const seek = store.kindOf(src) === 'video' ? ['-ss', '0.5'] : [];
  execFile('ffmpeg', ['-y', '-v', 'error', ...seek, '-i', src, '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '5', out], { timeout: 20000 }, (err) => {
    if (err || !fs.existsSync(out)) return json(res, 404, { error: 'No preview' });
    sendFile(req, res, out, 'max-age=3600');
  });
}
async function upload(req, res, id, rel) {
  const parts = String(rel || '').split('/').filter(Boolean);
  const dest = store.resolveIn(id, ['assets', ...parts].join('/'));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = dest + '.part';
  try { await pipeline(req, fs.createWriteStream(tmp)); fs.renameSync(tmp, dest); }
  catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  broadcast('change', { project: id });
  json(res, 201, { ok: true });
}

// ---------- routes ----------
async function route(req, res) {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const seg = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const M = req.method;
  // Loopback only, and writes must come from our own page or the CLI (blocks drive-by requests from other sites).
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host || '')) return json(res, 403, { error: 'Local access only' });
  if (M !== 'GET' && M !== 'HEAD') {
    const origin = req.headers.origin;
    if (origin && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin)) return json(res, 403, { error: 'Bad origin' });
    if (req.headers['x-dailies'] !== '1') return json(res, 403, { error: 'Missing X-Dailies header' });
  }

  if (seg[0] === 'styles' && seg.length === 4 && seg[2] === 'samples' && (M === 'GET' || M === 'HEAD')) {
    if (!/^[\w-]+$/.test(seg[1]) || !/^[\w.-]+\.(jpg|jpeg|png|webp)$/i.test(seg[3])) return json(res, 404, { error: 'Not found' });
    return sendFile(req, res, path.join(store.STYLES, seg[1], 'samples', seg[3]), 'max-age=300');
  }
  if (seg[0] !== 'api') {
    if (M !== 'GET' && M !== 'HEAD') return json(res, 405, { error: 'Method not allowed' });
    const name = seg.length ? seg.join('/') : 'index.html';
    if (!/^[\w.-]+$/.test(name)) return json(res, 404, { error: 'Not found' });
    return sendFile(req, res, path.join(PUBLIC, name));
  }

  if (M === 'GET' && seg[1] === 'state') return json(res, 200, { projects: store.listProjects(), listening: agentListening(), auto: autoState(), root: store.ROOT });
  if (M === 'PUT' && seg[1] === 'auto-start') { setAutoLaunch(!!(await readBody(req)).enabled); return json(res, 200, autoState()); }
  if (M === 'GET' && seg[1] === 'styles') return json(res, 200, store.listStyles().map(({ dir, ...s }) => s));
  if (M === 'GET' && seg[1] === 'browse') { // the @ picker; needs our header so no other site can list folders
    if (req.headers['x-dailies'] !== '1') return json(res, 403, { error: 'Missing X-Dailies header' });
    return json(res, 200, store.browse(url.searchParams.get('path')));
  }
  if (M === 'GET' && seg[1] === 'events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(': hello\n\n');
    streams.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => { clearInterval(ping); streams.delete(res); });
    return;
  }
  if (M === 'POST' && seg[1] === 'poke') { const b = await readBody(req); broadcast('change', { project: b.project }); dispatch(); launchNext(); return json(res, 200, { ok: true }); }
  if (M === 'GET' && seg[1] === 'agent' && seg[2] === 'wait') {
    const secs = Math.min(55, Math.max(1, parseInt(url.searchParams.get('timeout') || '25', 10)));
    const w = { res, timer: null };
    w.timer = setTimeout(() => { waiters.delete(w); lastWaiter = Date.now(); json(res, 200, { job: null }); }, secs * 1000);
    req.on('close', () => { if (waiters.delete(w)) { clearTimeout(w.timer); lastWaiter = Date.now(); } });
    waiters.add(w); lastWaiter = Date.now();
    presenceChanged(); dispatch();
    return;
  }

  if (seg[1] === 'projects' && seg.length === 2 && M === 'POST') {
    const b = await readBody(req);
    const id = store.createProject(b.name, b.brief);
    if (b.style) store.setStyle(id, b.style);
    broadcast('change', { project: id });
    return json(res, 201, store.getProject(id));
  }
  if (seg[1] === 'projects' && seg[2]) {
    const id = seg[2], rest = seg.slice(3), rel = url.searchParams.get('path');
    store.projectDir(id); // validates
    const changed = () => broadcast('change', { project: id });
    if (!rest.length && M === 'GET') return json(res, 200, store.getProject(id));
    if (rest[0] === 'brief' && M === 'PUT') { store.setBrief(id, (await readBody(req)).brief); changed(); return json(res, 200, { ok: true }); }
    if (rest[0] === 'style' && M === 'PUT') { const st = store.setStyle(id, (await readBody(req)).style); changed(); return json(res, 200, { style: st }); }
    if (rest[0] === 'export-dir' && M === 'PUT') { const dir = store.setExportDir(id, (await readBody(req)).dir); changed(); return json(res, 200, { exportDir: dir }); }
    if (rest[0] === 'file' && (M === 'GET' || M === 'HEAD')) return sendFile(req, res, store.resolveIn(id, rel));
    if (rest[0] === 'thumb' && M === 'GET') return thumb(req, res, id, rel);
    if (rest[0] === 'assets' && M === 'PUT') return upload(req, res, id, rel);
    if (rest[0] === 'assets' && M === 'DELETE') {
      if (!store.listAssets(id).some((a) => a.path === rel)) throw new store.UserError('No such file');
      fs.rmSync(store.resolveIn(id, rel)); changed(); return json(res, 200, { ok: true });
    }
    if (rest[0] === 'reveal' && M === 'POST') {
      const dir = path.join(store.projectDir(id), 'assets'); fs.mkdirSync(dir, { recursive: true });
      execFile('open', [dir], () => {}); return json(res, 200, { ok: true, dir });
    }
    if (rest[0] === 'notes' && rest[1]) {
      const v = parseInt(rest[1], 10);
      if (M === 'POST' && rest.length === 2) { const n = store.addNote(id, v, await readBody(req)); changed(); return json(res, 201, n); }
      if (M === 'PATCH' && rest[2]) { const n = store.editNote(id, v, rest[2], await readBody(req)); changed(); return json(res, 200, n); }
      if (M === 'DELETE' && rest[2]) { store.deleteNote(id, v, rest[2]); changed(); return json(res, 200, { ok: true }); }
    }
    if (rest[0] === 'aroll') {
      if (M === 'GET' && rest.length === 1) return json(res, 200, aroll.load(id));
      if (M === 'PUT' && rest.length === 1) { const doc = aroll.saveEdit(id, await readBody(req)); return json(res, 200, { rev: doc.rev }); }
      if (M === 'POST' && rest[1] === 'start') return json(res, 201, aroll.start(id, await readBody(req)));
      if (M === 'POST' && rest[1] === 'lock') return json(res, 200, aroll.lock(id));
      if (M === 'POST' && rest[1] === 'unlock') return json(res, 200, aroll.unlock(id));
      if (M === 'POST' && rest[1] === 'reset') { aroll.reset(id); return json(res, 200, { ok: true }); }
    }
    if (rest[0] === 'submit' && M === 'POST') {
      const job = store.submit(id, (await readBody(req)).type);
      changed(); dispatch(); launchNext();
      return json(res, 201, { job, listening: agentListening(), auto: autoState() });
    }
    if (rest[0] === 'jobs' && rest[2] === 'cancel' && M === 'POST') { const job = store.cancel(id, rest[1]); changed(); return json(res, 200, job); }
  }
  json(res, 404, { error: 'Not found' });
}

function start() {
  fs.mkdirSync(store.ROOT, { recursive: true });
  const server = http.createServer((req, res) => {
    route(req, res).catch((e) => {
      if (res.headersSent) return res.destroy();
      if (e instanceof store.UserError) return json(res, 400, { error: e.message });
      console.error(e);
      json(res, 500, { error: 'Server error: ' + e.message });
    });
  });
  server.requestTimeout = 0; // uploads of large footage can take a while
  server.on('error', (e) => { console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is in use — is Dailies already running?` : e.message); process.exit(1); });
  server.listen(PORT, HOST, () => { console.log(`Dailies is running at http://${HOST}:${PORT}\nProjects folder: ${store.ROOT}`); launchNext(); });
}

module.exports = { start, PORT, HOST };
if (require.main === module) start();
