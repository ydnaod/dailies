'use strict';
const $ = (s) => document.querySelector(s);
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}
const put = (el, ...kids) => el.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));
const COLORS = ['#ff4d5e', '#ffd23f', '#4fd8cb', '#ffffff'];
const S = { auto: { enabled: false, running: null }, styles: [], safe: 'off', projects: [], listening: false, id: null, p: null, version: null, tool: null, color: COLORS[0], compose: null, drawing: null, selected: null, editing: null, editT: null, editText: '', src: null, view: 'review' };
const video = $('#video'), overlay = $('#overlay'), stage = $('#stage'), wrap = $('#stagewrap'), track = $('#track'), noteText = $('#noteText');

// ---------- data ----------
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { 'X-Dailies': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `Request failed (${r.status})`);
  return d;
}
const pUrl = (tail) => `/api/projects/${encodeURIComponent(S.id)}${tail}`;
const fileUrl = (rel) => pUrl(`/file?path=${encodeURIComponent(rel)}`);
const drafts = () => (S.p ? S.p.drafts : []);
const draft = (v = S.version) => drafts().find((d) => d.version === v);
const latest = () => (drafts().length ? drafts()[drafts().length - 1].version : null);
const openJob = () => S.p && S.p.jobs.find((j) => j.status === 'queued' || j.status === 'working');
const editable = () => !!S.version && S.version === latest() && !openJob();
function notes() { // timed notes in order, then whole-video notes
  const all = (S.p && S.version && S.p.notes[S.version]) || [];
  return [...all.filter((n) => n.t != null).sort((a, b) => a.t - b.t), ...all.filter((n) => n.t == null)];
}
function fmt(t) { t = Math.max(0, t || 0); const m = Math.floor(t / 60), s = t - m * 60; return `${m}:${s.toFixed(2).padStart(5, '0')}`; }
function toast(msg, ms = 3500) { const t = $('#toast'); t.innerHTML = ''; t.append(msg); t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), ms); }
const guard = (fn) => (...a) => Promise.resolve().then(() => fn(...a)).catch((e) => toast(e.message));

async function loadState() {
  const d = await api('GET', '/api/state');
  S.projects = d.projects; S.listening = d.listening; if (d.auto) S.auto = d.auto;
  if (!S.styles.length) S.styles = await api('GET', '/api/styles').catch(() => []);
  if (!S.projects.some((p) => p.id === S.id)) {
    let saved = null; try { saved = localStorage.getItem('dailies.project'); } catch {}
    S.id = (S.projects.find((p) => p.id === saved) || S.projects[0] || {}).id || null;
    S.p = null; S.version = null;
  }
  renderTop();
}
async function loadProject() {
  if (!S.id) { S.p = null; return render(); }
  const had = S.p && S.p.id === S.id, before = had ? latest() || 0 : null;
  const p = await api('GET', pUrl(''));
  if (p.id !== S.id) return;
  const sig = JSON.stringify(p);
  if (had && sig === loadProject.sig) return; // nothing changed: leave the DOM alone
  loadProject.sig = sig;
  const wasOpen = had && S.p.aroll && !S.p.aroll.locked;
  S.p = p;
  const arollOpen = !!p.aroll && !p.aroll.locked;
  if (!had) S.view = arollOpen ? 'aroll' : 'review';        // an unfinished A roll pass is where you left off
  else if (wasOpen && p.aroll && p.aroll.locked) S.view = 'review'; // just locked: on to revisions
  const L = latest();
  if (had && L > before) { toast(`v${L} is ready`); setVersion(L); }
  else if (!draft()) setVersion(L);
  render();
}
function setVersion(v) {
  S.version = v; S.compose = null; S.selected = null; S.editing = null; S.editT = null; S.editText = ''; S.drawing = null;
  noteText.value = ''; $('#general').checked = false;
  const d = draft();
  const src = d ? fileUrl(d.file) : null;
  if (src !== S.src) { S.src = src; if (src) video.src = src; else { video.removeAttribute('src'); video.load(); } }
  track.style.backgroundImage = d && d.strip ? `url("${fileUrl(d.strip)}")` : 'none';
}
async function selectProject(id) {
  S.id = id; S.p = null; S.version = null; S.src = null;
  try { localStorage.setItem('dailies.project', id); } catch {}
  renderTop(); await loadProject();
}

// ---------- rendering ----------
function render() {
  $('#welcome').hidden = !!S.projects.length;
  $('#app').hidden = !S.p;
  renderTop();
  if (!S.p) return;
  const ar = S.view === 'aroll';
  $('#aroll').hidden = !ar; $('#review').hidden = ar; $('#arollSide').hidden = !ar; $('#notesBody').hidden = ar;
  if (ar) video.pause();
  Aroll.sync();
  renderBin(); renderVersions(); renderStage(); renderTools(); renderNotes(); renderSend(); renderMarkers(); fitStage();
}
function renderTop() {
  const sel = $('#projectSel');
  sel.hidden = !S.projects.length;
  sel.replaceChildren(...S.projects.map((p) => h('option', { value: p.id, selected: p.id === S.id }, p.name)));
  const pill = $('#agent'), job = openJob();
  const starting = S.auto.running && !(job && job.status === 'working');
  pill.className = 'pill' + ((job && job.status === 'working') || starting ? ' busy' : S.listening || S.auto.enabled ? ' on' : '');
  pill.lastElementChild.textContent = job && job.status === 'working' ? 'Claude is working' : starting ? 'Starting Claude…' : S.listening ? 'Claude is listening' : S.auto.enabled ? 'Claude starts when you send notes' : 'No agent listening';
}
function renderBin() {
  const b = $('#brief');
  if (document.activeElement !== b && !renderBin.dirty) b.value = S.p.brief;
  const list = $('#assets');
  list.replaceChildren(...S.p.assets.map((a) => {
    const th = h('div', { class: 'th' }, a.kind === 'video' || a.kind === 'image' ? null : a.kind === 'audio' ? 'audio' : (a.name.split('.').pop() || 'file'));
    if (a.kind === 'video' || a.kind === 'image') {
      const img = new Image();
      img.onload = () => (th.style.backgroundImage = `url("${img.src}")`);
      img.onerror = () => (th.textContent = a.kind);
      img.src = pUrl(`/thumb?path=${encodeURIComponent(a.path)}`);
    }
    return h('li', { title: a.path },
      th, h('div', { class: 'nm' }, a.name, h('span', { class: 'sz' }, ` · ${a.size > 1e6 ? (a.size / 1e6).toFixed(1) + ' MB' : Math.ceil(a.size / 1e3) + ' KB'}`)),
      h('button', { class: 'rm', title: `Remove ${a.name}`, 'aria-label': `Remove ${a.name}`, onclick: guard(async () => { if (confirm(`Remove ${a.name} from this project? The file is deleted from the project folder.`)) { await api('DELETE', pUrl(`/assets?path=${encodeURIComponent(a.path)}`)); loadProject(); } }) }, '×'));
  }));
  if (!S.p.assets.length) list.append(h('li', { class: 'none' }, 'No files yet.'));
  const st = S.styles.find((x) => x.id === S.p.style);
  put($('#styleNow'), st ? [h('b', {}, st.name), h('div', { class: 'swatches' }, st.colors.map((c) => h('i', { style: `background:${c.hex}`, title: `${c.name} ${c.hex}` })))] : h('span', { class: 'none' }, 'No style chosen — Claude will ask or follow the brief'));
  $('#exportDir').textContent = S.p.exportDir ? S.p.exportDir.replace(/^\/Users\/[^/]+/, '~') : 'Not set — exports stay in the project';
  $('#exportDir').title = S.p.exportDir || '';
}
function renderVersions() {
  const ar = S.view === 'aroll', a = S.p.aroll, tab = $('#arollTab');
  tab.hidden = !a && !S.p.assets.some((x) => x.kind === 'video');
  tab.className = (ar ? 'on' : '') + (a && a.locked ? ' locked' : '');
  tab.textContent = a && a.locked ? 'A roll · locked' : a && a.locking ? 'A roll · locking…' : 'A roll';
  tab.onclick = () => Aroll.setView('aroll');
  $('#versions').replaceChildren(...drafts().map((d) => h('button', { class: !ar && d.version === S.version ? 'on' : '', onclick: () => { S.view = 'review'; setVersion(d.version); render(); } }, `v${d.version}`)));
  const d = draft();
  $('#draftMeta').textContent = ar ? (a && a.status === 'ready' && !a.locked ? 'Cut the talking first — lock it to move on to revisions' : '') : d ? `${d.width}×${d.height} · ${fmt(d.duration)} · ${d.fps} fps${d.version !== latest() ? ' · older version, read-only' : ''}` : '';
}
function renderStage() {
  const d = draft(), job = openJob(), empty = $('#empty');
  stage.hidden = !d; empty.hidden = !!d;
  for (const id of ['toolbar', 'transport', 'timeline']) $('#' + id).hidden = !d;
  if (d) return;
  const hasBrief = !!S.p.brief.trim(), hasFiles = S.p.assets.length > 0;
  const last = S.p.jobs[S.p.jobs.length - 1];
  if (job) {
    put(empty, 
      h('h2', {}, job.status === 'working' ? 'Claude is cutting the first draft…' : 'First draft requested'),
      h('p', {}, job.status === 'working' ? 'It will appear here as soon as it is rendered.' : S.listening ? 'Handing it to Claude…' : listenHelp()),
      job.progress.length ? h('div', { class: 'log' }, job.progress.map((p) => h('div', {}, p.msg))) : null,
      job.status === 'queued' ? h('p', {}, h('button', { class: 'ghost', onclick: guard(cancelJob) }, 'Cancel request')) : null);
    return;
  }
  put(empty, 
    h('h2', {}, 'No draft yet'),
    last && last.status === 'failed' ? h('p', { style: 'color:var(--bad)' }, `Claude couldn't make the draft: ${last.error}`) : null,
    h('ol', {},
      h('li', { class: hasFiles ? 'ok' : '' }, hasFiles ? `${S.p.assets.length} file${S.p.assets.length > 1 ? 's' : ''} in the media bin` : 'Drop your footage, images, music and docs into the media bin'),
      h('li', { class: hasBrief ? 'ok' : '' }, hasBrief ? 'Brief written' : 'Describe the video in the brief'),
      h('li', {}, 'Cut your talking takes yourself in an A roll pass, or ask Claude for the whole first cut')),
    h('div', { class: 'row', style: 'justify-content:center' },
      S.p.assets.some((x) => x.kind === 'video') && !(S.p.aroll && S.p.aroll.locked) ? h('button', { class: 'primary', onclick: () => Aroll.setView('aroll') }, 'Start with an A roll pass') : null,
      h('button', { class: S.p.aroll && S.p.aroll.locked ? 'primary' : '', disabled: !hasBrief && !hasFiles, onclick: guard(() => submit('initial')) }, 'Generate first draft')));
}
function listenHelp() {
  if (S.auto.enabled) return h('span', {}, S.auto.running && S.auto.running.project !== S.id ? 'Claude is busy with another project — this one is next in line.' : 'Starting Claude for this request…');
  return h('span', { class: 'warn' }, h('button', { class: 'link', onclick: openAgent }, 'Turn on auto-start'), ' so Claude starts by itself when you send notes. Or: ', 'No Claude session is listening yet. In Claude Code, say ', h('code', {}, 'listen for Dailies notes'), ' and it will pick this up.');
}
function renderTools() {
  const can = editable();
  for (const b of $('#tools').children) { b.classList.toggle('on', can && b.dataset.tool === S.tool); b.disabled = !can; }
  for (const b of $('#colors').children) b.classList.toggle('on', b.dataset.color === S.color);
  overlay.classList.toggle('draw', can && !!S.tool);
  $('#undo').disabled = !(S.compose && S.compose.shapes.length);
  $('#hint').textContent = !can ? (openJob() ? 'Notes are locked while Claude works on the next cut' : S.version !== latest() ? `Switch to v${latest()} to add notes` : '')
    : S.tool ? 'Drag on the frame to mark it' : 'Pick a shape (R O A P) to mark the frame, or press C to comment on this moment';
}
function renderNotes() {
  const can = editable(), list = notes(), d = draft();
  $('#notesTitle').textContent = d ? `Notes on v${d.version}` : 'Notes';
  // What Claude changed to produce this draft
  const ch = $('#changes');
  ch.hidden = !(d && (d.summary || Object.keys(d.replies || {}).length));
  if (!ch.hidden) {
    const prev = (S.p.notes[d.version - 1] || []);
    const items = Object.entries(d.replies || {}).map(([id, txt]) => { const n = prev.find((x) => x.id === id); return h('li', {}, n ? `${n.t == null ? 'Whole video' : fmt(n.t)} — ` : '', h('span', {}, txt)); });
    put(ch, h('b', {}, `What changed in v${d.version}`), d.summary || '', items.length ? h('ul', {}, items) : null);
  }
  // Composer
  const comp = $('#composer');
  comp.hidden = !can;
  comp.classList.toggle('active', !!S.compose);
  const general = $('#general').checked;
  $('#composeTime').hidden = general;
  $('#composeTime').textContent = fmt(S.compose ? S.compose.t : video.currentTime);
  const n = S.compose ? S.compose.shapes.length : 0;
  $('#composeShapes').textContent = general ? 'Applies to the whole video' : n ? `${n} mark${n > 1 ? 's' : ''} on frame` : '';
  $('#cancelNote').hidden = !S.compose && !noteText.value;
  // List
  const box = $('#noteList');
  if (!d) return box.replaceChildren();
  if (!list.length) return box.replaceChildren(h('div', { class: 'none' }, can ? 'No notes yet. Pause where something is off, draw on the frame, and say what you want.' : 'No notes on this version.'));
  box.replaceChildren(...list.map((note, i) => {
    const color = (note.shapes[0] || {}).color || '#c9c9d4';
    const reply = drafts().map((x) => (x.replies || {})[note.id]).find(Boolean);
    const mine = can && !note.job;
    const body = S.editing === note.id ? editForm(note)
      : h('div', { class: 'txt' + (note.text ? '' : ' blank') }, note.text || 'See marked region');
    return h('div', { class: 'note' + (S.selected === note.id ? ' sel' : ''), tabindex: 0, 'data-id': note.id, onclick: () => selectNote(note), onkeydown: (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) selectNote(note); } },
      h('div', { class: 'head' },
        h('span', { class: 'num', style: `background:${color}` }, String(i + 1)),
        h('span', { class: 'chip' }, note.t == null ? 'Whole video' : fmt(note.t)),
        note.shapes.length ? h('span', { class: 'tag' }, `${note.shapes.length} mark${note.shapes.length > 1 ? 's' : ''}`) : null,
        note.job ? h('span', { class: 'tag' }, '· sent') : null,
        mine && S.editing !== note.id ? h('span', { class: 'acts' },
          h('button', { onclick: (e) => { e.stopPropagation(); startEdit(note); } }, 'Edit'),
          h('button', { onclick: guard(async (e) => { e.stopPropagation(); await api('DELETE', pUrl(`/notes/${S.version}/${note.id}`)); if (S.selected === note.id) S.selected = null; loadProject(); }) }, 'Delete')) : null),
      body,
      reply ? h('div', { class: 'reply' }, h('b', {}, 'Claude: '), reply) : null);
  }));
}
// ---------- editing a saved note ----------
// "1:07.5", "67.5" or "0:17" → seconds; null when it is not a time inside this draft
function parseTime(str) {
  const m = /^\s*(?:(\d+):)?(\d+(?:\.\d*)?)\s*$/.exec(str);
  if (!m || (m[1] != null && parseFloat(m[2]) >= 60)) return null;
  const t = parseInt(m[1] || '0', 10) * 60 + parseFloat(m[2]);
  return t <= draft().duration + 0.05 ? t : null;
}
const badTime = () => toast(`Enter a time between 0:00 and ${fmt(draft().duration)}, like 0:17.5`);
function startEdit(note) {
  S.editing = note.id; S.editT = note.t; S.editText = note.text; S.selected = note.id;
  if (note.t != null) { video.pause(); video.currentTime = note.t; }
  renderNotes(); renderMarkers(); drawOverlay(true);
  const ta = $('#editText'); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
}
function stopEdit() { S.editing = null; S.editT = null; S.editText = ''; renderNotes(); drawOverlay(true); }
function setEditTime(t) { // move the note being edited and show that frame
  const d = draft();
  S.editT = Math.min(d.duration, Math.max(0, t));
  video.pause(); video.currentTime = S.editT;
  const inp = $('#editTime'); if (inp) inp.value = fmt(S.editT);
  drawOverlay(true);
}
const saveEdit = guard(async (note) => {
  if (saveEdit.busy) return;
  const body = { text: S.editText };
  if (note.t != null) {
    const typed = parseTime($('#editTime').value);
    if (typed == null) return badTime();
    if (Math.abs(typed - S.editT) > 0.004) setEditTime(typed);
    body.t = S.editT;
    saveEdit.busy = true;
    try { if (Math.abs(S.editT - note.t) > 0.0005) body.frame = await captureFrame(S.editT, note.shapes); } catch {}
  }
  saveEdit.busy = true;
  try { await api('PATCH', pUrl(`/notes/${S.version}/${note.id}`), body); S.editing = null; S.editT = null; S.editText = ''; await loadProject(); renderNotes(); renderMarkers(); drawOverlay(true); }
  finally { saveEdit.busy = false; }
});
function editForm(note) {
  const stop = (e) => e.stopPropagation(); // clicks inside the form must not reach the note card (it would re-render and lose the edit)
  const fps = draft().fps;
  return h('div', { class: 'edit', onclick: stop, onpointerdown: stop, onkeydown: (e) => {
    e.stopPropagation();
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); saveEdit(note); }
    else if (e.key === 'Escape') { e.preventDefault(); stopEdit(); }
  } },
    note.t == null ? null : h('div', { class: 'row timeedit' },
      h('label', { for: 'editTime' }, 'Time'),
      h('input', { id: 'editTime', value: fmt(S.editT), inputmode: 'decimal', autocomplete: 'off', 'aria-label': 'Note timestamp',
        onchange: (e) => { const t = parseTime(e.target.value); if (t == null) badTime(); else setEditTime(t); },
        onkeydown: (e) => { if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); e.target.blur(); } } }),
      h('button', { type: 'button', title: 'One frame earlier', 'aria-label': 'One frame earlier', onclick: () => setEditTime(S.editT - 1 / fps) }, '◂'),
      h('button', { type: 'button', title: 'One frame later', 'aria-label': 'One frame later', onclick: () => setEditTime(S.editT + 1 / fps) }, '▸'),
      h('button', { type: 'button', class: 'link', title: 'Move this note to where the playhead is now', onclick: () => setEditTime(video.currentTime) }, 'Use playhead')),
    h('textarea', { id: 'editText', 'aria-label': 'Note text', oninput: (e) => (S.editText = e.target.value) }, S.editText),
    h('div', { class: 'row' }, h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'ghost', onclick: stopEdit }, 'Cancel'),
      h('button', { type: 'button', class: 'secondary', onclick: () => saveEdit(note) }, 'Save')));
}
function renderSend() {
  const bar = $('#sendbar'), d = draft(), job = openJob();
  bar.hidden = !d;
  if (!d) return;
  const last = S.p.jobs[S.p.jobs.length - 1];
  const fresh = (S.p.notes[latest()] || []).filter((n) => !n.job).length;
  if (job) {
    const msg = job.progress.length ? job.progress[job.progress.length - 1].msg : null;
    put(bar, 
      h('div', { class: 'status' }, h('b', {}, job.status === 'working' ? `Claude is working on v${latest() + 1}` : 'Notes sent — waiting for Claude'), msg ? h('div', {}, msg) : null),
      job.status === 'queued' && !S.listening ? h('div', { class: 'status' }, listenHelp()) : null,
      job.status === 'queued' ? h('button', { class: 'ghost', onclick: guard(cancelJob) }, 'Take notes back') : null);
    return;
  }
  if (S.p.aroll && !S.p.aroll.locked) {
    return put(bar, h('div', { class: 'status' }, h('b', {}, 'The A roll pass is open.'), ' Lock it to send notes again.'), h('button', { class: 'secondary', onclick: () => Aroll.setView('aroll') }, 'Back to the A roll'));
  }
  put(bar, 
    last && last.status === 'failed' ? h('div', { class: 'status bad' }, `Claude couldn't finish the last request: ${last.error}`) : null,
    S.version !== latest() ? h('div', { class: 'status' }, `You are viewing v${S.version}. `, h('button', { class: 'link', onclick: () => { setVersion(latest()); render(); } }, `Go to v${latest()}`)) : null,
    h('button', { class: 'primary', disabled: !fresh || S.version !== latest(), onclick: guard(() => submit('revision')) }, fresh ? `Send ${fresh} note${fresh > 1 ? 's' : ''} to Claude` : 'Send notes to Claude'));
}
function renderMarkers() {
  const d = draft(), box = $('#markers');
  if (!d) return box.replaceChildren();
  const kids = notes().map((n, i) => n.t == null ? null : h('button', {
    class: S.selected === n.id ? 'sel' : '', style: `left:${(n.t / d.duration) * 100}%;background:${(n.shapes[0] || {}).color || '#c9c9d4'}`,
    title: `${fmt(n.t)} — ${n.text || 'marked region'}`, 'aria-label': `Note ${i + 1} at ${fmt(n.t)}`,
    onpointerdown: (e) => e.stopPropagation(), onclick: (e) => { e.stopPropagation(); selectNote(n); },
  }, String(i + 1)));
  if (S.compose) kids.push(h('div', { class: 'pending', style: `left:${(S.compose.t / d.duration) * 100}%` }));
  box.replaceChildren(...kids.filter(Boolean));
}
function selectNote(n) {
  if (S.editing === n.id) return;
  if (S.editing) { S.editing = null; S.editT = null; S.editText = ''; }
  S.selected = n.id;
  if (n.t != null) { video.pause(); video.currentTime = n.t; }
  renderNotes(); renderMarkers(); drawOverlay(true);
}

// ---------- shapes ----------
const arrowHead = (x1, y1, x2, y2, size) => { const a = Math.atan2(y2 - y1, x2 - x1); return [[x2, y2], [x2 - size * Math.cos(a - 0.45), y2 - size * Math.sin(a - 0.45)], [x2 - size * Math.cos(a + 0.45), y2 - size * Math.sin(a + 0.45)]]; };
function shapeSVG(s, W, H, sw, label) {
  const f = (n) => n.toFixed(1);
  let geo = '', ax = 0, ay = 0;
  if (s.type === 'rect') { geo = `<rect x="${f(s.x * W)}" y="${f(s.y * H)}" width="${f(s.w * W)}" height="${f(s.h * H)}" rx="2"/>`; ax = s.x * W; ay = s.y * H; }
  else if (s.type === 'ellipse') { geo = `<ellipse cx="${f((s.x + s.w / 2) * W)}" cy="${f((s.y + s.h / 2) * H)}" rx="${f((s.w / 2) * W)}" ry="${f((s.h / 2) * H)}"/>`; ax = s.x * W; ay = (s.y + s.h / 2) * H; }
  else if (s.type === 'arrow') {
    const [x1, y1, x2, y2] = [s.x1 * W, s.y1 * H, s.x2 * W, s.y2 * H], hd = arrowHead(x1, y1, x2, y2, sw * 5);
    geo = `<path d="M${f(x1)} ${f(y1)}L${f(x2)} ${f(y2)}M${f(hd[1][0])} ${f(hd[1][1])}L${f(x2)} ${f(y2)}L${f(hd[2][0])} ${f(hd[2][1])}"/>`; ax = x1; ay = y1;
  } else { geo = `<polyline points="${s.points.map((p) => `${f(p[0] * W)},${f(p[1] * H)}`).join(' ')}"/>`; ax = s.points[0][0] * W; ay = s.points[0][1] * H; }
  let out = `<g fill="none" stroke-linecap="round" stroke-linejoin="round"><g stroke="#000" stroke-opacity=".5" stroke-width="${sw + 2.5}">${geo}</g><g stroke="${s.color}" stroke-width="${sw}">${geo}</g></g>`;
  if (label) out += `<circle cx="${f(ax)}" cy="${f(ay)}" r="9" fill="${s.color}" stroke="#000" stroke-opacity=".5"/><text x="${f(ax)}" y="${f(ay + 3.5)}" text-anchor="middle" font-size="10" font-weight="700" fill="#111" font-family="system-ui">${label}</text>`;
  return out;
}
function paintShapes(ctx, shapes, W, H) {
  const sw = Math.max(3, W / 240);
  for (const pass of [0, 1]) for (const s of shapes) {
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.strokeStyle = pass ? s.color : 'rgba(0,0,0,.55)'; ctx.lineWidth = pass ? sw : sw + 3;
    ctx.beginPath();
    if (s.type === 'rect') ctx.rect(s.x * W, s.y * H, s.w * W, s.h * H);
    else if (s.type === 'ellipse') ctx.ellipse((s.x + s.w / 2) * W, (s.y + s.h / 2) * H, (s.w / 2) * W, (s.h / 2) * H, 0, 0, Math.PI * 2);
    else if (s.type === 'arrow') {
      const [x1, y1, x2, y2] = [s.x1 * W, s.y1 * H, s.x2 * W, s.y2 * H], hd = arrowHead(x1, y1, x2, y2, sw * 5);
      ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.moveTo(hd[1][0], hd[1][1]); ctx.lineTo(x2, y2); ctx.lineTo(hd[2][0], hd[2][1]);
    } else s.points.forEach((p, i) => (i ? ctx.lineTo(p[0] * W, p[1] * H) : ctx.moveTo(p[0] * W, p[1] * H)));
    ctx.stroke();
  }
}
function liveShape(d) { // in-progress drag → shape
  if (d.type === 'pen') return d.points.length > 1 ? d : null;
  if (d.type === 'arrow') return { type: 'arrow', color: d.color, x1: d.x0, y1: d.y0, x2: d.x1, y2: d.y1 };
  return { type: d.type, color: d.color, x: Math.min(d.x0, d.x1), y: Math.min(d.y0, d.y1), w: Math.abs(d.x1 - d.x0), h: Math.abs(d.y1 - d.y0) };
}
let overlayKey = '';
function drawOverlay(force) {
  const W = overlay.clientWidth, H = overlay.clientHeight, t = video.currentTime, list = notes();
  const near = (x) => Math.abs(t - x) <= 0.4;
  const shown = list.map((n, i) => [n, i]).filter(([n]) => n.t != null && n.shapes.length && near(n.id === S.editing ? S.editT : n.t));
  const showCompose = S.compose && near(S.compose.t);
  const key = [W, H, S.editing, shown.map(([n]) => n.id).join(), showCompose ? S.compose.shapes.length : -1, S.drawing ? 'd' : ''].join('|');
  if (!force && !S.drawing && key === overlayKey) return;
  overlayKey = key;
  overlay.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const sw = Math.max(2.5, W / 280);
  let out = '';
  for (const [n, i] of shown) n.shapes.forEach((s, k) => (out += shapeSVG(s, W, H, sw, k === 0 ? i + 1 : null)));
  if (showCompose) for (const s of S.compose.shapes) out += shapeSVG(s, W, H, sw);
  if (S.drawing) { const s = liveShape(S.drawing); if (s) out += shapeSVG(s, W, H, sw); }
  overlay.innerHTML = out;
}
function fitStage() {
  const d = draft(); if (!d) return;
  const k = Math.min((wrap.clientWidth - 28) / d.width, (wrap.clientHeight - 28) / d.height);
  stage.style.width = Math.max(80, Math.floor(d.width * k)) + 'px';
  stage.style.height = Math.max(80, Math.floor(d.height * k)) + 'px';
  drawOverlay(true);
}
new ResizeObserver(fitStage).observe(wrap);

// ---------- drawing ----------
const pt = (e) => { const r = overlay.getBoundingClientRect(); return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))]; };
function ensureCompose() {
  video.pause();
  const t = video.currentTime;
  if (!S.compose) S.compose = { t, shapes: [] };
  else if (Math.abs(S.compose.t - t) > 0.02) { // moved to a different frame: the note follows, old marks would be on the wrong picture
    if (S.compose.shapes.length) toast(`Note moved to ${fmt(t)} — earlier marks cleared`);
    S.compose = { t, shapes: [] };
  }
}
overlay.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  if (!S.tool || !editable()) return togglePlay();
  e.preventDefault(); overlay.setPointerCapture(e.pointerId);
  $('#general').checked = false;
  ensureCompose();
  const [x, y] = pt(e);
  S.drawing = S.tool === 'pen' ? { type: 'pen', color: S.color, points: [[x, y]] } : { type: S.tool, color: S.color, x0: x, y0: y, x1: x, y1: y };
});
overlay.addEventListener('pointermove', (e) => {
  if (!S.drawing) return;
  const [x, y] = pt(e);
  if (S.drawing.type === 'pen') S.drawing.points.push([x, y]); else { S.drawing.x1 = x; S.drawing.y1 = y; }
  drawOverlay(true);
});
function endDraw(e) {
  if (!S.drawing) return;
  const d = S.drawing, s = liveShape(d), W = overlay.clientWidth, H = overlay.clientHeight;
  S.drawing = null;
  let big = false;
  if (s && s.type === 'pen') { const xs = s.points.map((p) => p[0] * W), ys = s.points.map((p) => p[1] * H); big = Math.max(...xs) - Math.min(...xs) + Math.max(...ys) - Math.min(...ys) > 8; }
  else if (s && s.type === 'arrow') big = Math.hypot((s.x2 - s.x1) * W, (s.y2 - s.y1) * H) > 10;
  else if (s) big = s.w * W > 6 && s.h * H > 6;
  if (big && e.type === 'pointerup') { S.compose.shapes.push(s); noteText.focus(); }
  else if (S.compose && !S.compose.shapes.length && !noteText.value) S.compose = null;
  renderTools(); renderNotes(); renderMarkers(); drawOverlay(true);
}
overlay.addEventListener('pointerup', endDraw);
overlay.addEventListener('pointercancel', endDraw);

function setTool(t) { S.tool = S.tool === t ? null : t; renderTools(); }
$('#tools').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setTool(b.dataset.tool); });
$('#colors').replaceChildren(...COLORS.map((c) => h('button', { 'data-color': c, style: `background:${c}`, title: 'Mark colour', 'aria-label': `Colour ${c}`, onclick: () => { S.color = c; renderTools(); } })));
$('#undo').onclick = () => { if (S.compose) { S.compose.shapes.pop(); renderTools(); renderNotes(); drawOverlay(true); } };

// ---------- composing notes ----------
noteText.addEventListener('input', () => { if (!S.compose && !$('#general').checked && noteText.value) { ensureCompose(); renderMarkers(); } renderNotes(); });
$('#general').onchange = () => { if ($('#general').checked && S.compose && S.compose.shapes.length) toast('Whole-video notes have no marks — the marks will be dropped'); renderNotes(); };
$('#composeTime').onclick = () => { if (S.compose) { video.pause(); video.currentTime = S.compose.t; } };
function resetCompose() { S.compose = null; noteText.value = ''; $('#general').checked = false; renderTools(); renderNotes(); renderMarkers(); drawOverlay(true); }
$('#cancelNote').onclick = resetCompose;
async function captureFrame(t, shapes) {
  try {
    if (Math.abs(video.currentTime - t) > 0.01) await new Promise((res) => { video.addEventListener('seeked', res, { once: true }); video.currentTime = t; setTimeout(res, 1500); });
    const d = draft(), k = Math.min(1, 1280 / Math.max(d.width, d.height));
    const cv = document.createElement('canvas'); cv.width = Math.round(d.width * k); cv.height = Math.round(d.height * k);
    const ctx = cv.getContext('2d');
    ctx.drawImage(video, 0, 0, cv.width, cv.height);
    paintShapes(ctx, shapes, cv.width, cv.height);
    return cv.toDataURL('image/jpeg', 0.85);
  } catch { return null; }
}
const saveNote = guard(async () => {
  if (!editable() || saveNote.busy) return;
  const text = noteText.value.trim(), general = $('#general').checked;
  const c = S.compose || { t: video.currentTime, shapes: [] };
  if (!text && (general || !c.shapes.length)) return toast('Write a comment or draw on the frame first');
  saveNote.busy = true;
  try {
    video.pause();
    const body = general ? { t: null, text, shapes: [] } : { t: c.t, text, shapes: c.shapes, frame: await captureFrame(c.t, c.shapes) };
    const n = await api('POST', pUrl(`/notes/${S.version}`), body);
    S.compose = null; noteText.value = ''; $('#general').checked = false; S.selected = n.id;
    await loadProject();
  } finally { saveNote.busy = false; }
});
$('#saveNote').onclick = saveNote;

async function submit(type) {
  if (type === 'revision' && (S.compose || noteText.value.trim()) && !confirm('You have a note you have not added yet. Send without it?')) return;
  const r = await api('POST', pUrl('/submit'), { type });
  S.listening = r.listening; if (r.auto) S.auto = r.auto;
  toast(r.listening ? 'Sent to Claude' : S.auto.enabled ? 'Sent — starting Claude for it' : 'Queued — no Claude session is listening yet', 5000);
  await loadProject();
}
async function cancelJob() { const j = openJob(); if (j) { await api('POST', pUrl(`/jobs/${j.id}/cancel`)); await loadProject(); } }

// ---------- transport & timeline ----------
function togglePlay() { if (!draft()) return; if (video.paused) video.play().catch(() => {}); else video.pause(); }
function step(n) { const d = draft(); if (!d) return; video.pause(); video.currentTime = Math.min(d.duration, Math.max(0, video.currentTime + n)); }
$('#play').onclick = togglePlay;
$('#stepBack').onclick = () => step(-1 / draft().fps);
$('#stepFwd').onclick = () => step(1 / draft().fps);
$('#speed').onchange = (e) => (video.playbackRate = parseFloat(e.target.value));
$('#mute').onclick = () => { video.muted = !video.muted; $('#mute').textContent = video.muted ? 'Muted' : 'Sound on'; };
video.addEventListener('play', () => ($('#play').textContent = '❚❚'));
video.addEventListener('pause', () => ($('#play').textContent = '▶'));
let scrubbing = false;
const scrubTo = (e) => { const d = draft(); if (!d) return; const r = track.getBoundingClientRect(); video.currentTime = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * d.duration; };
track.addEventListener('pointerdown', (e) => { scrubbing = true; track.setPointerCapture(e.pointerId); video.pause(); scrubTo(e); });
track.addEventListener('pointermove', (e) => { if (scrubbing) scrubTo(e); });
track.addEventListener('pointerup', () => (scrubbing = false));
track.addEventListener('pointercancel', () => (scrubbing = false));
(function tick() {
  const d = draft();
  if (d) {
    const t = video.currentTime;
    $('#playhead').style.left = `${Math.min(100, (t / d.duration) * 100)}%`;
    const clock = `${fmt(t)} / ${fmt(d.duration)}`;
    if (tick.clock !== clock) { tick.clock = clock; $('#clock').innerHTML = `<b>${fmt(t)}</b> / ${fmt(d.duration)}`; if (!S.compose) $('#composeTime').textContent = fmt(t); }
    drawOverlay();
  }
  requestAnimationFrame(tick);
})();

// ---------- media bin ----------
let briefTimer;
$('#brief').addEventListener('input', () => {
  renderBin.dirty = true; $('#briefState').textContent = 'saving…';
  clearTimeout(briefTimer);
  briefTimer = setTimeout(guard(async () => { const v = $('#brief').value; await api('PUT', pUrl('/brief'), { brief: v }); S.p.brief = v; renderBin.dirty = false; $('#briefState').textContent = 'saved'; renderStage(); }), 500);
});
$('#reveal').onclick = guard(() => api('POST', pUrl('/reveal')));
$('#exportChange').onclick = guard(async () => {
  const dir = prompt('Folder that finished exports are copied to (full path; it must already exist). Leave empty to clear.', S.p.exportDir || '');
  if (dir === null) return;
  await api('PUT', pUrl('/export-dir'), { dir }); await loadProject(); renderBin();
});
const drop = $('#drop'), pick = $('#filePick');
drop.onclick = () => pick.click();
drop.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick.click(); } };
pick.onchange = () => { uploadAll([...pick.files].map((f) => ({ file: f, rel: f.name }))); pick.value = ''; };
async function entriesOf(items) {
  const out = [];
  const walk = async (entry, prefix) => {
    if (entry.name.startsWith('.')) return;
    if (entry.isFile) out.push({ file: await new Promise((res, rej) => entry.file(res, rej)), rel: prefix + entry.name });
    else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) { const batch = await new Promise((res, rej) => reader.readEntries(res, rej)); if (!batch.length) break; for (const e of batch) await walk(e, `${prefix}${entry.name}/`); }
    }
  };
  const entries = [...items].map((i) => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null)).filter(Boolean);
  for (const e of entries) await walk(e, '');
  return out;
}
let uploading = false;
async function uploadAll(list) {
  if (uploading) return toast('An upload is already running');
  if (!list.length || !S.id) return;
  uploading = true; const id = S.id; let done = 0; const failed = [];
  for (const { file, rel } of list) {
    try {
      await new Promise((res, rej) => {
        const x = new XMLHttpRequest();
        x.open('PUT', `/api/projects/${encodeURIComponent(id)}/assets?path=${encodeURIComponent(rel)}`);
        x.setRequestHeader('X-Dailies', '1');
        x.upload.onprogress = (e) => { if (e.lengthComputable) $('#dropHint').textContent = `Copying ${done + 1}/${list.length}: ${file.name} ${Math.round((e.loaded / e.total) * 100)}%`; };
        x.onload = () => (x.status === 201 ? res() : rej(new Error(x.status)));
        x.onerror = () => rej(new Error('network'));
        x.send(file);
      });
      done++;
    } catch { failed.push(file.name); }
  }
  uploading = false; $('#dropHint').textContent = 'or click to choose';
  toast(failed.length ? `Added ${done} file(s). Could not add: ${failed.join(', ')}` : `Added ${done} file${done > 1 ? 's' : ''}`);
  loadProject();
}
window.addEventListener('dragover', (e) => { if (S.p && e.dataTransfer.types.includes('Files')) { e.preventDefault(); drop.classList.add('over'); } });
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) drop.classList.remove('over'); });
window.addEventListener('drop', guard(async (e) => {
  if (!S.p || !e.dataTransfer.types.includes('Files')) return;
  e.preventDefault(); drop.classList.remove('over');
  uploadAll(await entriesOf(e.dataTransfer.items));
}));

// ---------- dead zones (where the apps cover the video) ----------
// Fractions of a 9:16 frame. Approximate creator-guide values, not official specs — tune them here.
const SAFE = {
  instagram: { label: 'Instagram Reels', top: 0.115, bottom: 0.22, left: 0.03, right: 0.155 },
  tiktok: { label: 'TikTok', top: 0.085, bottom: 0.25, left: 0.055, right: 0.13 },
};
function renderSafe() {
  const z = SAFE[S.safe], box = $('#safe'), btn = $('#safeBtn');
  btn.textContent = `Dead zones: ${z ? z.label : 'off'}`; btn.classList.toggle('on', !!z);
  box.hidden = !z;
  if (!z) return;
  const pc = (n) => (n * 100).toFixed(2) + '%';
  const zone = (css) => h('div', { class: 'z', style: css });
  const dots = [0, 1, 2, 3, 4].map((i) => h('div', { class: 'dot', style: `right:${pc(z.right / 2 - 0.037)};bottom:${pc(z.bottom + 0.02 + i * 0.062)}` }));
  put(box,
    zone(`left:0;right:0;top:0;height:${pc(z.top)}`),
    zone(`left:0;right:0;bottom:0;height:${pc(z.bottom)}`),
    zone(`right:0;width:${pc(z.right)};top:${pc(0.45)};bottom:${pc(z.bottom)}`),
    zone(`left:0;width:${pc(z.left)};top:${pc(z.top)};bottom:${pc(z.bottom)}`),
    dots,
    h('div', { class: 'dot', style: `left:4%;bottom:${pc(z.bottom - 0.065)};width:6%` }),
    h('div', { class: 'bar', style: `left:12%;width:26%;bottom:${pc(z.bottom - 0.05)}` }),
    h('div', { class: 'bar', style: `left:4%;width:62%;bottom:${pc(z.bottom - 0.095)}` }),
    h('div', { class: 'bar', style: `left:4%;width:44%;bottom:${pc(z.bottom - 0.125)}` }),
    h('div', { class: 'ui tag' }, `${z.label} · hatched = covered by the app`));
}
$('#safeBtn').onclick = () => { const order = ['off', 'instagram', 'tiktok']; S.safe = order[(order.indexOf(S.safe) + 1) % 3]; try { localStorage.setItem('dailies.safe', S.safe); } catch {} renderSafe(); };
try { const v = localStorage.getItem('dailies.safe'); if (SAFE[v]) S.safe = v; } catch {}
renderSafe();

// ---------- styles ----------
const sdlg = $('#styleDialog');
function renderStyleDialog(sel) {
  const st = S.styles.find((x) => x.id === sel) || S.styles[0];
  if (!st) return put($('#styleBody'), h('div', { class: 'detail' }, h('h2', {}, 'No styles saved yet'), h('p', { class: 'lead' }, 'Ask Claude to save a finished video as a style.'), h('button', { onclick: () => sdlg.close() }, 'Close')));
  const ul = (items) => h('ul', {}, (items || []).map((x) => h('li', {}, x)));
  const fam = st.fonts[0] ? st.fonts[0].family : 'inherit';
  put($('#styleBody'),
    h('div', { class: 'list' }, S.styles.map((x) => h('button', { class: x.id === st.id ? 'on' : '', onclick: () => renderStyleDialog(x.id) }, x.name, h('small', {}, x.id === S.p.style ? 'current style' : x.firstUsed || '')))),
    h('div', { class: 'detail' },
      h('h2', {}, st.name), h('p', { class: 'lead' }, st.summary),
      h('div', { class: 'gallery' }, st.samples.map((f, i) => h('img', { src: `/styles/${st.id}/samples/${f}`, alt: `${st.name} sample ${i + 1}`, loading: 'lazy', onclick: (e) => e.target.classList.toggle('big') }))),
      h('h4', {}, 'Use it for'), h('p', { style: 'margin:0;font-size:12.5px;color:#cfcfd6' }, st.useFor),
      h('h4', {}, 'Colours'), h('div', { class: 'pal' }, st.colors.map((c) => h('div', {}, h('i', { style: `background:${c.hex}` }), c.name, h('br'), c.hex))),
      h('h4', {}, 'Type'),
      h('div', { class: 'specimen', style: `font-family:"${fam}",system-ui,sans-serif` }, h('b', {}, 'Does exercise make colds ', h('span', { style: `font-size:inherit;font-weight:inherit;color:${(st.colors.find((c) => /accent/i.test(c.name)) || {}).hex || '#fff'}` }, 'last longer?')), h('span', { style: 'color:#8a918c' }, 'A FITNESS COACH CHECKS THE RESEARCH · '), h('span', {}, 'captions look like this')),
      ul(st.fonts.map((f) => `${f.role}: ${f.family} — ${f.weights}${f.note ? `. ${f.note}` : ''}`)),
      h('div', { class: 'cols' },
        h('div', {}, h('h4', {}, 'Layout'), ul(st.layout)), h('div', {}, h('h4', {}, 'Motion'), ul(st.motion)),
        h('div', {}, h('h4', {}, 'Editing rules'), ul(st.editing)), h('div', {}, h('h4', {}, 'Sound'), ul(st.sound), h('h4', {}, 'Format'), ul([`${st.format.width}×${st.format.height}, ${st.format.fps} fps`, `Export: ${st.format.export}`]))),
      h('div', { class: 'foot' }, h('span', { class: 'spacer' }),
        S.p.style ? h('button', { class: 'ghost', onclick: guard(() => chooseStyle(null)) }, 'Use no style') : null,
        h('button', { class: 'ghost', onclick: () => sdlg.close() }, 'Cancel'),
        h('button', { class: 'primary', disabled: st.id === S.p.style, onclick: guard(() => chooseStyle(st.id)) }, st.id === S.p.style ? 'This is the current style' : 'Use this style'))));
}
async function chooseStyle(id) { await api('PUT', pUrl('/style'), { style: id }); sdlg.close(); await loadProject(); renderBin(); toast(id ? 'Style set for this project' : 'Style cleared'); }
$('#styleChoose').onclick = () => { renderStyleDialog(S.p.style); sdlg.showModal(); };
sdlg.addEventListener('click', (e) => { if (e.target === sdlg) sdlg.close(); });

// ---------- projects ----------
const dlg = $('#newDialog');
const openNew = () => {
  $('#newName').value = ''; $('#newBrief').value = '';
  put($('#newStyle'), h('option', { value: '' }, 'No style yet'), S.styles.map((s) => h('option', { value: s.id }, s.name)));
  dlg.showModal();
};
$('#newProject').onclick = openNew; $('#welcomeNew').onclick = openNew;
$('#newCancel').onclick = () => dlg.close();
$('#newForm').addEventListener('submit', guard(async (e) => {
  e.preventDefault();
  const p = await api('POST', '/api/projects', { name: $('#newName').value, brief: $('#newBrief').value, style: $('#newStyle').value });
  dlg.close(); await loadState(); await selectProject(p.id);
}));
$('#projectSel').onchange = guard((e) => selectProject(e.target.value));
const adlg = $('#agentDialog');
function renderAgent() {
  const job = openJob(), run = S.auto.running;
  $('#autoStart').checked = S.auto.enabled;
  $('#agentNow').textContent = job && job.status === 'working' ? 'Claude has picked up your request and is working on the next cut.'
    : run ? `Claude was started automatically for ${run.project === S.id ? 'this project' : (S.projects.find((p) => p.id === run.project) || {}).name || run.project} and is getting going.`
    : S.listening ? 'A Claude session is connected. Notes you send are picked up immediately.'
    : S.auto.enabled ? 'Nothing is running. Claude will start by itself the moment you send notes or ask for a draft.'
    : 'No Claude session is listening. Requests wait until you turn on auto-start, or start a session and say "listen for Dailies notes".';
}
function openAgent() { renderAgent(); if (!adlg.open) adlg.showModal(); }
$('#agent').onclick = openAgent;
$('#agentClose').onclick = () => adlg.close();
adlg.addEventListener('click', (e) => { if (e.target === adlg) adlg.close(); });
$('#autoStart').onchange = guard(async (e) => {
  try { S.auto = await api('PUT', '/api/auto-start', { enabled: e.target.checked }); } finally { renderAgent(); renderTop(); if (S.p) { renderStage(); renderSend(); } }
});

// ---------- keyboard ----------
window.addEventListener('keydown', (e) => {
  const typing = /^(TEXTAREA|INPUT|SELECT)$/.test(e.target.tagName);
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && e.target === noteText) { e.preventDefault(); return saveNote(); }
  if (e.key === 'Escape') { if (dlg.open || adlg.open) return; if (S.tool) setTool(S.tool); else if (S.compose || noteText.value) resetCompose(); if (typing) e.target.blur(); return; }
  if (S.view === 'aroll') { if (!typing && !dlg.open && !sdlg.open && !adlg.open) Aroll.key(e); return; }
  if (typing || dlg.open || sdlg.open || adlg.open || !draft() || e.altKey) return;
  if ((e.metaKey || e.ctrlKey) && e.key === 'z') { e.preventDefault(); return $('#undo').click(); }
  if (e.metaKey || e.ctrlKey) return;
  const k = e.key.toLowerCase();
  if (k === ' ') { if (e.target.tagName === 'BUTTON') return; e.preventDefault(); togglePlay(); }
  else if (k === 'arrowleft') { e.preventDefault(); step(e.shiftKey ? -1 : -1 / draft().fps); }
  else if (k === 'arrowright') { e.preventDefault(); step(e.shiftKey ? 1 : 1 / draft().fps); }
  else if (k === 'm') $('#mute').click();
  else if (k === 'z') $('#safeBtn').click();
  else if (editable() && { r: 'rect', o: 'ellipse', a: 'arrow', p: 'pen' }[k]) setTool({ r: 'rect', o: 'ellipse', a: 'arrow', p: 'pen' }[k]);
  else if (editable() && k === 'c') { e.preventDefault(); video.pause(); noteText.focus(); }
});

// ---------- live updates ----------
let reloadTimer;
const reload = () => { clearTimeout(reloadTimer); reloadTimer = setTimeout(guard(async () => { await loadState(); await loadProject(); }), 120); };
function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('change', reload);
  es.addEventListener('presence', (e) => { const d = JSON.parse(e.data); S.listening = d.listening; if (d.auto) S.auto = d.auto; if (adlg.open) renderAgent(); renderTop(); if (S.p) { renderStage(); renderSend(); } });
  es.onerror = () => { es.close(); setTimeout(connect, 2000); };
}
window.addEventListener('focus', reload);
guard(async () => { await loadState(); await loadProject(); connect(); })();
