'use strict';
// A roll pass: turns a pile of talking takes into a first cut, and renders the cut when it is locked.
//   projects/<id>/aroll/aroll.json      the edit document (see public/aroll-core.js for its shape)
//   projects/<id>/aroll/src/<key>.*     per-source caches: proxy.mp4 (what the browser plays), peaks.json (waveform),
//                                       analysis.json (speech runs + words)
//   projects/<id>/aroll/locks/NNN.mp4   each locked render, with NNN.json — the cut list in source and output time
// Analysis: energy-based speech detection decides where cuts can go (always in silence); Whisper only labels what was
// said. Phrases with similar words become takes of one section; the cleanest complete take is picked.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const store = require('./store');
const core = require('../public/aroll-core');

const WHISPER_THREADS = 4;
const SR = 16000, HOP = 160, WIN = 320, PEAKS_PER_SEC = 50;
const DEFAULT_PAD = 0.15;
const fail = (msg) => { throw new store.UserError(msg); };
const readJSON = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
function writeJSON(f, data) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, f);
}
const dir = (id) => path.join(store.projectDir(id), 'aroll');
const docFile = (id) => path.join(dir(id), 'aroll.json');
const uid = () => crypto.randomBytes(4).toString('hex');

// Every ffmpeg / Whisper process this module starts goes through here, strictly ONE AT A TIME and at low priority.
// Running several Whisper processes at once has taken the whole Mac down before — do not add parallelism here.
let heavy = Promise.resolve();
function run(cmd, args, opts = {}) {
  const job = heavy.then(() => runProcess(cmd, args, opts));
  heavy = job.catch(() => {});
  return job;
}
function runProcess(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/nice', ['-n', '10', cmd, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (c) => { if (out.length < 5e7) out += c; });
    child.stderr.on('data', (c) => { err = (err + c).slice(-4000); });
    const timer = opts.timeout ? setTimeout(() => child.kill('SIGKILL'), opts.timeout) : null;
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(e.code === 'ENOENT' ? `${cmd} is not installed` : e.message)); });
    child.on('close', (code) => { clearTimeout(timer); if (code === 0) resolve(out); else reject(new Error(`${cmd} failed: ${err.trim().split('\n').slice(-3).join(' ') || `exit ${code}`}`)); });
  });
}

// ---------- speech detection ----------
function energyDb(pcm) {
  const n = Math.max(0, Math.floor((pcm.length - WIN) / HOP) + 1), db = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0, o = i * HOP; j < WIN; j++) { const v = pcm[o + j] / 32768; s += v * v; }
    db[i] = 10 * Math.log10(s / WIN + 1e-10);
  }
  return db;
}
// Runs of sound, [[start, end]] in seconds. The threshold sits a little above the room noise of this recording.
function detectRuns(db) {
  const n = db.length;
  if (!n) return [];
  const sorted = Float32Array.from(db).sort(), q = (p) => sorted[Math.min(n - 1, Math.floor(p * n))];
  const peak = q(0.99), floor = Math.min(q(0.1), peak - 25);
  if (peak < -55) return []; // nothing but silence
  const on = floor + Math.max(7, (peak - floor) * 0.3), off = on - 3;
  const runs = []; let start = -1;
  for (let i = 0; i <= n; i++) {
    const v = i < n ? db[i] : -200;
    if (start < 0 && v >= on) start = i;
    else if (start >= 0 && v < off) { runs.push([(start * HOP) / SR, ((i - 1) * HOP + WIN) / SR]); start = -1; }
  }
  const merged = [];
  for (const r of runs) { const last = merged[merged.length - 1]; if (last && r[0] - last[1] < 0.12) last[1] = r[1]; else merged.push(r); }
  return merged.filter((r) => r[1] - r[0] >= 0.06).map(([a, b]) => [core.r3(a), core.r3(b)]);
}
function peaksOf(pcm) {
  const step = SR / PEAKS_PER_SEC, n = Math.ceil(pcm.length / step), out = new Array(n);
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let j = i * step, e = Math.min(pcm.length, j + step); j < e; j++) { const v = pcm[j] < 0 ? -pcm[j] : pcm[j]; if (v > m) m = v; }
    out[i] = Math.min(255, Math.round(Math.sqrt(m / 32768) * 255)); // sqrt: quiet speech stays visible
  }
  return out;
}
function wavOf(pcm) {
  const head = Buffer.alloc(44), bytes = pcm.length * 2;
  head.write('RIFF', 0); head.writeUInt32LE(36 + bytes, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(SR, 24); head.writeUInt32LE(SR * 2, 28);
  head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(bytes, 40);
  return Buffer.concat([head, Buffer.from(pcm.buffer, pcm.byteOffset, bytes)]);
}

// ---------- transcription ----------
function whisperModel() {
  const cfg = readJSON(path.join(__dirname, '..', 'dailies.config.json'), {});
  const named = process.env.DAILIES_WHISPER_MODEL || cfg.whisperModel;
  if (named) { if (!fs.existsSync(named)) fail(`Whisper model not found: ${named}`); return named; }
  const home = os.homedir();
  const dirs = [path.join(__dirname, '..', 'models'), path.join(home, '.cache/hyperframes/whisper/models'), path.join(home, '.cache/whisper.cpp'), path.join(home, '.cache/whisper'),
    '/opt/homebrew/share/whisper-cpp', '/usr/local/share/whisper-cpp'];
  // Bigger English models keep more of the stumbles ("I don't, I think you…"), which is what take scoring needs.
  for (const m of ['medium.en', 'large-v3-turbo', 'small.en', 'medium', 'small', 'base.en', 'base', 'tiny.en', 'tiny']) {
    for (const d of dirs) { const f = path.join(d, `ggml-${m}.bin`); if (fs.existsSync(f)) return f; }
  }
  fail('No Whisper model found. Put a ggml-*.bin model in ~/.cache/whisper.cpp or set DAILIES_WHISPER_MODEL.');
}
// Windows to transcribe: speech only, split at pauses. Whisper works in 30 second windows, so each chunk is at most one
// window: dead air is skipped and timing stays tight.
function chunksOf(runs, duration) {
  const out = []; let cur = null;
  runs.forEach((r, i) => {
    if (!cur) cur = [r[0], r[1]]; else cur[1] = r[1];
    const next = runs[i + 1], gap = next ? next[0] - r[1] : Infinity, len = cur[1] - cur[0];
    if (gap === Infinity || gap >= 3 || (len >= 16 && gap >= 0.3) || (len >= 6 && next[1] - cur[0] > 28)) { out.push(cur); cur = null; }
  });
  return out.map(([a, b]) => [Math.max(0, a - 0.25), Math.min(duration, Math.max(b + 0.25, a + 1.2))]);
}
const NOISE = /^[\[(*♪].*[\])*♪]$|^♪+$/;
// Whisper tokens → words with their end time (DTW alignment when the build has it: far tighter than the default).
function wordsOfTokens(json, offset) {
  const words = [];
  let prevEnd = 0, bracket = false;
  for (const seg of json.transcription || []) {
    for (const tk of seg.tokens || []) {
      const text = tk.text || '';
      if (/^\[_/.test(text) || !text.trim()) continue;
      // "[BLANK_AUDIO]", "[coughs]" and friends arrive as several tokens: drop everything inside the brackets
      if (bracket || /^\s*\[/.test(text)) { bracket = !/\]/.test(text); continue; }
      const end = tk.t_dtw >= 0 ? tk.t_dtw / 100 : tk.offsets.to / 1000;
      const last = words[words.length - 1];
      if (!/[a-z0-9]/i.test(text)) { if (last) last.w += text.trim(); prevEnd = Math.max(prevEnd, end); continue; } // punctuation
      if (/^\s/.test(text) || !last) words.push({ w: text.trim(), t0: prevEnd, t1: end });
      else { last.w += text.trim(); last.t1 = Math.max(last.t1, end); }
      prevEnd = Math.max(prevEnd, end);
    }
  }
  return words.filter((w) => !NOISE.test(w.w)).map((w) => ({ w: w.w, t0: core.r3(offset + Math.min(w.t0, w.t1)), t1: core.r3(offset + w.t1) }));
}
const DTW = new Set(['tiny', 'tiny.en', 'base', 'base.en', 'small', 'small.en', 'medium', 'medium.en', 'large.v1', 'large.v2', 'large.v3', 'large.v3.turbo']);
// One Whisper process per source: the model is loaded once and the chunks go through it one after another.
async function transcribe(pcm, runs, duration, tmp, onProgress) {
  const model = whisperModel(), chunks = chunksOf(runs, duration);
  const preset = path.basename(model).replace(/^ggml-|\.bin$/g, '').replace(/-/g, '.');
  const files = [];
  chunks.forEach(([a, b], k) => {
    const base = path.join(tmp, `chunk${k}`);
    let slice = pcm.subarray(Math.floor(a * SR), Math.floor(b * SR));
    if (slice.length < SR * 1.2) { const padded = new Int16Array(Math.ceil(SR * 1.2)); padded.set(slice); slice = padded; }
    fs.writeFileSync(`${base}.wav`, wavOf(slice));
    files.push('-f', `${base}.wav`, '-of', base);
  });
  const watch = setInterval(() => { let done = 0; while (done < chunks.length && fs.existsSync(path.join(tmp, `chunk${done}.json`))) done++; onProgress(done / chunks.length); }, 1000);
  try {
    // The prompt nudges Whisper to write hesitations down instead of tidying them away.
    await run(process.env.DAILIES_WHISPER_BIN || 'whisper-cli', ['-m', model, ...files, '-ojf', '-np', '-t', String(WHISPER_THREADS), '-mc', '0', '-l', 'en',
      ...(DTW.has(preset) ? ['-nfa', '-dtw', preset] : []),
      '--prompt', 'Umm, so, like, uh... I, I mean, okay. So the- so the thing is, um, yeah.'], { timeout: 6 * 3600000 });
  } finally { clearInterval(watch); }
  const words = chunks.flatMap(([a], k) => {
    const json = readJSON(path.join(tmp, `chunk${k}.json`), null);
    if (!json) throw new Error(`Whisper wrote nothing for part ${k + 1} of ${chunks.length}`);
    return wordsOfTokens(json, a);
  });
  return { words, model: path.basename(model) };
}

// ---------- takes ----------
const FILLERS = new Set(['um', 'umm', 'uh', 'uhh', 'uhm', 'er', 'erm', 'ah', 'hmm', 'hm', 'mm', 'mhm']);
const STOP = new Set(('a an the and or but so if then of to in on at for with from by as is are was were be been am do does did have has had i you he she it we they me my your our their this that these those ' +
  'there here not no just very really can could will would should going go get got im youre were its thats dont what when where which who how than too also about up out all some any more like because into over know yeah okay ok well right').split(' '));
const EXPAND = { gonna: ['going', 'to'], wanna: ['want', 'to'], gotta: ['got', 'to'], cause: ['because'], kinda: ['kind', 'of'] };
function tokensOf(words) {
  const out = [];
  for (const w of words) for (const part of w.w.toLowerCase().replace(/[’']/g, '').split(/[^a-z0-9]+/).filter(Boolean)) {
    if (FILLERS.has(part)) continue;
    for (const t of EXPAND[part] || [part]) out.push(t);
  }
  return out;
}
const weight = (t) => (STOP.has(t) ? 0.25 : 1);
const weightOf = (tokens) => tokens.reduce((s, t) => s + weight(t), 0);
// Best local alignment of two token lists: how much they share, and where the shared stretch starts in each.
function align(a, b) {
  const m = b.length + 1;
  let prev = new Float32Array(m), cur = new Float32Array(m), prevS = new Int32Array(m), curS = new Int32Array(m);
  let best = 0, ai = 0, bi = 0;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = 0;
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1];
      const d = prev[j - 1] + (same ? weight(a[i - 1]) : -0.6), u = prev[j] - 0.4, l = cur[j - 1] - 0.4;
      let v = d, s = prev[j - 1] > 0 ? prevS[j - 1] : (i - 1) * m + (j - 1);
      if (u > v) { v = u; s = prevS[j]; }
      if (l > v) { v = l; s = curS[j - 1]; }
      if (v <= 0) { v = 0; s = 0; }
      cur[j] = v; curS[j] = s;
      if (v > best) { best = v; ai = Math.floor(s / m); bi = s % m; }
    }
    [prev, cur] = [cur, prev]; [prevS, curS] = [curS, prevS];
  }
  return { score: best, ai, bi };
}
// Are these two phrases takes of the same line?
function sameLine(a, b) {
  const wa = weightOf(a), wb = weightOf(b), lo = Math.min(wa, wb), hi = Math.max(wa, wb);
  if (lo < 0.5) return 0;
  const { score, ai, bi } = align(a, b);
  if (score < Math.min(1.5, lo)) return 0;
  const cover = score / lo;
  if (score / hi >= 0.5 && cover >= 0.6) return cover;            // much the same sentence
  if (ai <= 2 && bi <= 2 && cover >= 0.7) return cover * 0.95;    // one is a restart of the other: same opening words
  if (ai <= 2 && bi <= 2 && score >= 3) return 0.65;               // both open with the same substantial phrase: another go at the line
  if (cover >= 0.85 && lo >= 2) return cover * 0.9;               // one sits wholly inside the other
  return 0;
}
function statsOf(take) {
  const raw = take.words.map((w) => w.w.toLowerCase());
  const plain = raw.map((w) => w.replace(/[^a-z0-9']/g, '')).filter(Boolean);
  let fillers = 0, repeats = 0, cutoff = 0, pauses = 0;
  for (const w of plain) if (FILLERS.has(w)) fillers++;
  const said = plain.filter((w) => !FILLERS.has(w));
  for (let i = 1; i < said.length; i++) {
    if (said[i] === said[i - 1]) repeats++;
    else if (i >= 3 && said[i] === said[i - 2] && said[i - 1] === said[i - 3]) repeats++;
  }
  raw.forEach((w, i) => { if (/(-|—|–|\.\.\.|…)$/.test(w) && (i < raw.length - 1 || /(-|—|–)$/.test(w))) cutoff++; });
  for (let i = 1; i < take.speech.length; i++) if (take.speech[i][0] - take.speech[i - 1][1] >= 0.7) pauses++;
  return { fillers, repeats, cutoff, pauses, partial: false, words: said.length };
}
const penalty = (s) => (s.partial ? 1000 : 0) + s.cutoff * 3 + s.fillers * 2 + s.repeats * 2 + s.pauses;

// Speech runs + words of one source → takes (phrases), in filmed order.
function takesOf(srcId, runs, words, duration) {
  // A word belongs to the run it ends in; the order of words never goes backwards through the runs. A word the
  // aligner gave no time of its own (it shares its end with the word before) goes with the word after it.
  const bucket = runs.map(() => []); let floor = 0, held = [];
  for (const w of words) {
    if (/^\[?[A-Z_]{4,}\]$/.test(w.w)) continue; // a sound label that slipped through

    if (w.t1 - w.t0 < 0.03) { held.push(w); continue; }
    const at = w.t1 - 0.05;
    let k = -1, nearD = 0.5;
    for (let j = floor; j < runs.length; j++) {
      const [a, b] = runs[j];
      if (a > at + 0.5) break;
      const d = at < a - 0.05 ? a - at : at > b + 0.1 ? at - b : 0;
      if (d < nearD) { nearD = d; k = j; }
    }
    if (k < 0) { held = []; continue; } // words where there is no sound are Whisper inventing things
    bucket[k].push(...held, w); held = []; floor = k;
  }
  if (held.length && bucket[floor].length) bucket[floor].push(...held);
  // A run without words right next to spoken runs is still speech (a clipped consonant, a breathy ending).
  const spoken = runs.map((r, k) => bucket[k].length > 0);
  const speechy = runs.map((r, k) => spoken[k]
    || (k > 0 && spoken[k - 1] && r[0] - runs[k - 1][1] < 0.2) || (k < runs.length - 1 && spoken[k + 1] && runs[k + 1][0] - r[1] < 0.2));
  const groups = []; let cur = null, lastSpeech = -1;
  runs.forEach((r, k) => {
    if (!speechy[k]) return;
    const gap = lastSpeech >= 0 ? r[0] - runs[lastSpeech][1] : Infinity;
    const prevWords = cur ? cur.flatMap((x) => bucket[x]) : [];
    const ended = prevWords.length && /[.?!]["')\]]*$/.test(prevWords[prevWords.length - 1].w);
    if (!cur || gap >= 1.5 || (gap >= 0.15 && ended)) { cur = []; groups.push(cur); }
    cur.push(k); lastSpeech = k;
  });
  // Very long phrases are split at their widest pause so a section stays one thought.
  const split = (g) => {
    if (runs[g[g.length - 1]][1] - runs[g[0]][0] <= 14 || g.length < 2) return [g];
    let at = -1, widest = 0.3;
    for (let i = 1; i < g.length; i++) { const gap = runs[g[i]][0] - runs[g[i - 1]][1]; if (gap > widest) { widest = gap; at = i; } }
    return at < 0 ? [g] : [...split(g.slice(0, at)), ...split(g.slice(at))];
  };
  return groups.flatMap(split).map((g) => {
    const speech = g.map((k) => runs[k].slice()), ws = g.flatMap((k) => bucket[k]);
    const first = g[0], last = g[g.length - 1];
    const take = {
      id: uid(), src: srcId, a: speech[0][0], b: speech[speech.length - 1][1], speech,
      lim: [first > 0 ? runs[first - 1][1] : 0, last < runs.length - 1 ? runs[last + 1][0] : duration],
      words: ws, text: ws.map((w) => w.w).join(' '), manual: false,
    };
    take.stats = statsOf(take);
    return take;
  }).filter((t) => t.words.length);
}

// Takes (in filmed order) → sections, each with its pick.
function sectionsOf(takes) {
  const sections = [], toks = new Map();
  takes.forEach((t, i) => { t.n = i; toks.set(t.id, tokensOf(t.words)); });
  for (const t of takes) {
    const mine = toks.get(t.id);
    let best = null, bestSim = 0;
    for (const s of sections) for (const o of s.takes) {
      const sim = sameLine(mine, toks.get(o.id));
      if (sim > bestSim) { bestSim = sim; best = s; }
    }
    if (best) best.takes.push(t); else sections.push({ id: uid(), takes: [t], pick: null, deleted: false });
  }
  for (const s of sections) {
    const full = Math.max(...s.takes.map((t) => weightOf(toks.get(t.id))));
    for (const t of s.takes) t.stats.partial = s.takes.length > 1 && weightOf(toks.get(t.id)) < full * 0.7;
    let pick = s.takes[0];
    for (const t of s.takes) if (penalty(t.stats) <= penalty(pick.stats)) pick = t; // ties go to the later take
    s.pick = pick.id;
    // A lone "Okay." or "So—" is almost never part of the video: leave it out, restorable.
    if (pick.stats.words <= 2) s.deleted = true;
  }
  return sections;
}

// ---------- the document ----------
const running = new Set();
let notify = () => {};
function onChange(fn) { notify = fn; }
function load(id) {
  const doc = readJSON(docFile(id), null);
  if (!doc) return { status: 'none' };
  if ((doc.status === 'analyzing' || doc.locking) && !running.has(id)) { // the server was restarted mid-job
    if (doc.locking) delete doc.locking; else { doc.status = 'failed'; doc.error = 'The analysis was interrupted. Start it again.'; }
    save(id, doc);
  }
  return doc;
}
function save(id, doc) { doc.rev = (doc.rev || 0) + 1; writeJSON(docFile(id), doc); notify(id); return doc; }
function summary(id) {
  const doc = readJSON(docFile(id), null);
  if (!doc) return null;
  return { status: doc.status, rev: doc.rev, locked: doc.locked ? { n: doc.locked.n, draft: doc.locked.draft, at: doc.locked.at } : null, locking: !!doc.locking };
}

async function probeSource(file) {
  const out = JSON.parse(await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:format_tags=creation_time:stream=codec_type', '-of', 'json', file], { timeout: 30000 }));
  const p = store.probe(file);
  if (!p || !p.width) fail(`${path.basename(file)} is not a readable video`);
  if (!(out.streams || []).some((s) => s.codec_type === 'audio')) fail(`${path.basename(file)} has no audio — the A roll pass cuts on what is said`);
  const made = Date.parse(((out.format || {}).tags || {}).creation_time || '') || fs.statSync(file).mtimeMs;
  return { ...p, made };
}
async function analyzeSource(id, rel, onProgress) {
  const file = store.resolveIn(id, rel), st = fs.statSync(file);
  const key = crypto.createHash('sha1').update(`${rel}:${st.size}:${st.mtimeMs}`).digest('hex').slice(0, 12);
  const base = path.join(dir(id), 'src', key), relBase = `aroll/src/${key}`;
  fs.mkdirSync(path.dirname(base), { recursive: true });
  const info = await probeSource(file);
  const fps = Math.round(info.fps) || 30;
  const src = { id: key, path: rel, name: path.basename(rel), duration: info.duration, fps, width: info.width, height: info.height, made: info.made, proxy: `${relBase}.proxy.mp4`, peaks: `${relBase}.peaks.json` };
  let analysis = readJSON(`${base}.analysis.json`, null);
  if (!analysis || !fs.existsSync(`${base}.peaks.json`)) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dailies-aroll-'));
    try {
      await run('ffmpeg', ['-y', '-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', String(SR), '-f', 's16le', path.join(tmp, 'a.pcm')], { timeout: 3600000 });
      const buf = fs.readFileSync(path.join(tmp, 'a.pcm'));
      const pcm = new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length - (buf.length % 2)));
      writeJSON(`${base}.peaks.json`, { perSec: PEAKS_PER_SEC, peaks: peaksOf(pcm) });
      const runs = detectRuns(energyDb(pcm));
      const { words, model } = runs.length ? await transcribe(pcm, runs, info.duration, tmp, (f) => onProgress(f * 0.8, 'Listening to')) : { words: [], model: '' };
      analysis = { runs, words, model };
      writeJSON(`${base}.analysis.json`, analysis);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
  // The proxy is small, constant frame rate, and has a keyframe every half second so the browser can jump around
  // instantly. It is made after the listening is done, never alongside it.
  if (!fs.existsSync(`${base}.proxy.mp4`)) {
    onProgress(0.8, 'Making a preview of');
    await run('ffmpeg', ['-y', '-v', 'error', '-i', file, '-map', '0:v:0', '-map', '0:a:0',
      '-vf', `fps=${fps},scale='if(gt(iw,ih),-2,540)':'if(gt(iw,ih),540,-2)',format=yuv420p`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '25', '-g', String(Math.round(fps / 2)),
      '-threads', '6', '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+faststart', `${base}.proxy.part.mp4`], { timeout: 4 * 3600000 });
    fs.renameSync(`${base}.proxy.part.mp4`, `${base}.proxy.mp4`);
  }
  onProgress(1, 'Listening to');
  return { src, analysis };
}

// Analysis and lock renders are heavy: one at a time across every project.
function busyCheck() {
  if (running.size) fail('Another A roll job is still running — wait for it to finish');
}
function start(id, opts = {}) {
  const cur = load(id);
  if (running.has(id)) fail('The A roll analysis is already running');
  busyCheck();
  if (cur.locked) fail('A roll is locked — unlock it first');
  const videos = store.listAssets(id).filter((a) => a.kind === 'video').map((a) => a.path);
  const sources = (Array.isArray(opts.sources) && opts.sources.length ? opts.sources : videos).filter((p) => videos.includes(p));
  if (!sources.length) fail('Pick at least one video with your takes in it');
  whisperModel(); // fail now, not three minutes in
  const pad = clampPad(opts.pad == null ? DEFAULT_PAD : opts.pad);
  const doc = { v: 1, status: 'analyzing', rev: cur.rev || 0, pad, requested: sources, progress: { msg: 'Starting…', pct: 0 }, sources: [], sections: [], order: [], locked: null, lockCount: cur.lockCount || 0 };
  save(id, doc);
  running.add(id);
  analyze(id, doc).catch((e) => {
    if (!(e instanceof store.UserError)) console.error(e);
    save(id, { ...doc, status: 'failed', error: e.message });
  }).finally(() => { running.delete(id); notify(id); });
  return doc;
}
async function analyze(id, doc) {
  const results = [], n = doc.requested.length;
  let last = 0;
  for (let i = 0; i < n; i++) {
    const rel = doc.requested[i], name = path.basename(rel);
    let said = '';
    const say = (f, verb) => {
      const msg = `${verb} ${name}${n > 1 ? ` (${i + 1} of ${n})` : ''}`;
      if (Date.now() - last < 700 && f < 1 && msg === said) return;
      last = Date.now(); said = msg; doc.progress = { msg, pct: (i + f) / n * 0.97 }; save(id, doc);
    };
    say(0, 'Listening to');
    results.push(await analyzeSource(id, rel, say));
  }
  results.sort((a, b) => a.src.made - b.src.made || a.src.name.localeCompare(b.src.name));
  doc.progress = { msg: 'Grouping takes into sections', pct: 0.97 }; save(id, doc);
  const takes = results.flatMap(({ src, analysis }) => takesOf(src.id, analysis.runs, analysis.words, src.duration));
  if (!takes.length) fail('No speech was found in those files');
  doc.sources = results.map((r) => r.src);
  doc.sections = sectionsOf(takes);
  doc.order = doc.sections.map((s) => s.id); // sections are created in the order their first take was filmed
  core.applyPad(doc, doc.pad);
  doc.status = 'ready'; delete doc.progress; delete doc.error;
  doc.raw = doc.sources.reduce((s, x) => s + x.duration, 0);
  save(id, doc);
}
const clampPad = (p) => { p = Number(p); if (!isFinite(p)) fail('Invalid padding'); return Math.min(0.5, Math.max(0, Math.round(p * 100) / 100)); };

// The browser sends back the whole edit; everything that describes the footage itself is taken from our copy.
function saveEdit(id, body) {
  const doc = load(id);
  if (doc.status !== 'ready') fail('There is no A roll cut to edit yet');
  if (doc.locked || doc.locking) fail('A roll is locked — unlock it to make changes');
  if (body.rev !== doc.rev) fail('The A roll changed somewhere else — reloading');
  const srcs = new Map(doc.sources.map((s) => [s.id, s])), known = new Map();
  for (const s of doc.sections) for (const t of s.takes) known.set(t.id, t);
  if (!Array.isArray(body.sections) || !Array.isArray(body.order)) fail('Invalid A roll edit');
  const seen = new Set();
  const sections = body.sections.map((s) => {
    if (typeof s.id !== 'string' || !/^[\w-]{1,24}$/.test(s.id) || !Array.isArray(s.takes) || !s.takes.length) fail('Invalid section');
    const takes = s.takes.map((bt) => {
      const t = known.get(bt && bt.id);
      if (!t || seen.has(t.id)) fail('Invalid take');
      seen.add(t.id);
      const dur = srcs.get(t.src).duration;
      if (!Array.isArray(bt.keep) || bt.keep.length > 500) fail('Invalid trim');
      let at = 0;
      const keep = bt.keep.map((r) => {
        if (!Array.isArray(r) || typeof r[0] !== 'number' || typeof r[1] !== 'number' || !(r[0] >= at - 1e-6) || !(r[1] > r[0]) || r[1] > dur + 0.05) fail('Invalid trim');
        at = r[1];
        return [core.r3(Math.max(0, r[0])), core.r3(Math.min(dur, r[1]))];
      });
      return { ...t, keep, manual: !!bt.manual };
    });
    if (!takes.some((t) => t.id === s.pick)) fail('Invalid pick');
    return { id: s.id, takes, pick: s.pick, deleted: !!s.deleted };
  });
  if (seen.size !== known.size) fail('Invalid A roll edit: takes are missing');
  const ids = new Set(sections.map((s) => s.id));
  if (ids.size !== sections.length || body.order.length !== ids.size || !body.order.every((x) => ids.has(x)) || new Set(body.order).size !== ids.size) fail('Invalid section order');
  doc.sections = sections; doc.order = body.order.slice(); doc.pad = clampPad(body.pad);
  return save(id, doc);
}
function reset(id) {
  const doc = load(id);
  if (running.has(id)) fail('Wait for the analysis to finish');
  if (doc.locked) fail('A roll is locked — unlock it first');
  fs.rmSync(docFile(id), { force: true });
  notify(id);
}

// ---------- locking ----------
// The cut, snapped to whole frames of the output, in source and output time.
function cutList(id, doc) {
  const srcs = new Map(doc.sources.map((s) => [s.id, s])), first = srcs.get(core.pieces(doc).list[0].src);
  const fps = first.fps, out = []; let frame = 0;
  for (const p of core.pieces(doc).list) {
    const s = srcs.get(p.src), a = Math.round(p.a * fps) / fps, frames = Math.round((p.b - a) * fps);
    if (frames < 1) continue;
    const sec = core.section(doc, p.sec), take = core.picked(sec), prev = out[out.length - 1];
    // A split with nothing removed between its halves is one clip: no fade, no re-encode seam.
    if (prev && prev.source === s.path && Math.abs(prev.out - a) < 0.5 / fps) { prev.frames += frames; prev.out = core.r3(prev.in + prev.frames / fps); frame += frames; continue; }
    out.push({ file: store.resolveIn(id, s.path), source: s.path, in: core.r3(a), out: core.r3(a + frames / fps), frames, start: core.r3(frame / fps), section: p.sec, text: p.idx === 0 ? core.keptText(take) : undefined });
    frame += frames;
  }
  return { fps, width: first.width - (first.width % 2), height: first.height - (first.height % 2), duration: core.r3(frame / fps), clips: out };
}
async function render(id, doc, n, onProgress) {
  const cut = cutList(id, doc), locks = path.join(dir(id), 'locks'), tmp = path.join(locks, `.tmp-${n}`);
  fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp, { recursive: true });
  try {
    let done = 0;
    const { fps, width: W, height: H } = cut;
    for (let i = 0; i < cut.clips.length; i++) {
      const c = cut.clips[i];
      const d = c.frames / fps, fade = Math.min(0.012, d / 4);
      await run('ffmpeg', ['-y', '-v', 'error', '-ss', c.in.toFixed(4), '-i', c.file, '-map', '0:v:0', '-map', '0:a:0', '-frames:v', String(c.frames),
        '-vf', `fps=${fps},scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p`,
        // tiny fades stop the clicks a hard cut in room tone makes
        '-af', `aresample=48000,apad,atrim=0:${d.toFixed(5)},afade=t=in:d=${fade.toFixed(4)},afade=t=out:st=${(d - fade).toFixed(5)}:d=${fade.toFixed(4)}`,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-threads', '8', '-c:a', 'pcm_s16le', '-ac', '2', path.join(tmp, `${String(i).padStart(4, '0')}.mkv`)], { timeout: 3600000 });
      onProgress(++done / cut.clips.length);
    }
    fs.writeFileSync(path.join(tmp, 'list.txt'), cut.clips.map((c, i) => `file '${String(i).padStart(4, '0')}.mkv'\nduration ${(c.frames / fps).toFixed(6)}`).join('\n'));
    const out = path.join(locks, `${n}.mp4`);
    await run('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(tmp, 'list.txt'), '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', '-movflags', '+faststart', path.join(tmp, 'out.mp4')], { timeout: 3600000 });
    fs.renameSync(path.join(tmp, 'out.mp4'), out);
    writeJSON(path.join(locks, `${n}.json`), cut);
    return { cut, out };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
// Render the cut and hand it to the revision pass: as a new draft, or — when Claude has already built on an earlier
// lock — as a request to rebuild the latest draft on the new cut.
function lock(id) {
  const doc = load(id);
  if (doc.status !== 'ready') fail('There is no A roll cut to lock yet');
  if (doc.locked) fail('A roll is already locked');
  if (running.has(id)) fail('A roll is already being locked');
  busyCheck();
  if (store.listJobs(id).some(store.isOpen)) fail('Wait for the open render request to finish first');
  if (!core.pieces(doc).list.length) fail('The cut is empty');
  const n = String((doc.lockCount || 0) + 1).padStart(3, '0');
  doc.locking = { pct: 0 }; save(id, doc);
  running.add(id);
  let last = 0;
  render(id, doc, n, (f) => { if (Date.now() - last > 700) { last = Date.now(); doc.locking = { pct: f }; save(id, doc); } }).then(({ cut, out }) => finish(cut, out)).catch((e) => {
    console.error(e);
    delete doc.locking; doc.lockError = e.message; save(id, doc);
  }).finally(() => { running.delete(id); notify(id); });
  function finish(cut, out) {
    const drafts = store.listDrafts(id), latest = drafts[drafts.length - 1];
    const rel = `aroll/locks/${n}`;
    doc.lockCount = +n; delete doc.locking;
    doc.locked = { n: +n, file: `${rel}.mp4`, edl: `${rel}.json`, at: new Date().toISOString(), duration: cut.duration, draft: null, job: null };
    writeJSON(docFile(id), doc); // submit() and the packet read the lock from disk
    if (latest && !latest.aroll) doc.locked.job = store.submit(id, 'aroll').id;
    else doc.locked.draft = store.publish(id, out, { aroll: +n, summary: `A roll locked: ${cut.clips.length} clips, ${core.fmt(cut.duration)}. Add notes for anything else you want — graphics, captions, music, pacing.` }).version;
    save(id, doc);
  }
  return doc;
}
function unlock(id) {
  const doc = load(id);
  if (!doc.locked) fail('A roll is not locked');
  if (store.listJobs(id).some(store.isOpen)) fail('Claude is working on a request — wait for it to finish, or take the notes back, before unlocking');
  doc.locked = null; delete doc.lockError;
  return save(id, doc);
}

module.exports = { load, summary, start, saveEdit, reset, lock, unlock, onChange, cutList,
  // exported for tests
  detectRuns, energyDb, takesOf, sectionsOf, sameLine, tokensOf, statsOf, wordsOfTokens, chunksOf };
