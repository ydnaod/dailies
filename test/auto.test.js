'use strict';
// Auto-start: with the switch on, sending a request starts an agent for it — one at a time — and a run that ends
// without publishing hands the notes back. Uses a stand-in agent, not Claude.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const { spawn, execFileSync } = require('child_process');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dailies-auto-')), PORT = '8793', root = path.join(__dirname, '..');
const env = { ...process.env, DAILIES_ROOT: path.join(tmp, 'projects'), DAILIES_PORT: PORT, DAILIES_CONFIG: path.join(tmp, 'config.json') };
const clip = path.join(tmp, 'clip.mp4'), runs = path.join(tmp, 'runs.log');
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=10:duration=1', '-pix_fmt', 'yuv420p', clip]);
// The stand-in: reads the request from stdin like Claude would, claims the job, then publishes — or gives up, for "quitter".
fs.writeFileSync(path.join(tmp, 'agent.js'), `
const fs = require('fs'), { execFileSync } = require('child_process');
let prompt = ''; process.stdin.on('data', (c) => (prompt += c)).on('end', () => {
  const [, job, project] = /Claim job (\\d+) of project "([^"]+)"/.exec(prompt);
  fs.appendFileSync(${JSON.stringify(runs)}, 'start ' + project + '\\n');
  const cli = (...a) => execFileSync('node', [${JSON.stringify(path.join(root, 'cli.js'))}, ...a], { stdio: 'ignore' });
  cli('claim', project, job);
  setTimeout(() => {
    if (!project.startsWith('quitter')) cli('publish', project, ${JSON.stringify(clip)}, '--job', job, '--summary', 'auto');
    fs.appendFileSync(${JSON.stringify(runs)}, 'end ' + project + '\\n');
  }, 700);
});`);
fs.writeFileSync(env.DAILIES_CONFIG, JSON.stringify({ command: ['node', path.join(tmp, 'agent.js')] }));
const server = spawn('node', [path.join(root, 'cli.js'), 'serve'], { env, stdio: 'ignore' });
const api = async (method, url, body) => (await fetch(`http://127.0.0.1:${PORT}${url}`, { method, headers: { 'X-Dailies': '1', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
const until = async (fn, what, ms = 15000) => { for (const t0 = Date.now(); Date.now() - t0 < ms;) { try { const v = await fn(); if (v) return v; } catch {} await new Promise((r) => setTimeout(r, 150)); } throw new Error(`timed out waiting for ${what}`); };
const project = async (name) => { const p = await api('POST', '/api/projects', { name, brief: 'test' }); return p.id; };
(async () => {
  await until(() => api('GET', '/api/state'), 'the server');
  assert.strictEqual((await api('GET', '/api/state')).auto.enabled, false, 'auto-start is off until switched on');
  const a = await project('alpha');
  await api('POST', `/api/projects/${a}/submit`, { type: 'initial' });
  await new Promise((r) => setTimeout(r, 1200));
  assert.ok(!fs.existsSync(runs), 'nothing starts while the switch is off');
  assert.strictEqual((await api('PUT', '/api/auto-start', { enabled: true })).enabled, true); // picks up what was already waiting
  await until(async () => (await api('GET', `/api/projects/${a}`)).drafts.length === 1, 'the waiting request to be picked up');
  // two more at once: strictly one after the other, and the one that quits gives the request back
  const b = await project('quitter'), c = await project('gamma');
  await api('POST', `/api/projects/${b}/submit`, { type: 'initial' }); await api('POST', `/api/projects/${c}/submit`, { type: 'initial' });
  await until(async () => (await api('GET', `/api/projects/${c}`)).drafts.length === 1, 'the second queued request');
  const failed = (await api('GET', `/api/projects/${b}`)).jobs[0];
  assert.strictEqual(failed.status, 'failed'); assert.match(failed.error, /stopped before publishing/);
  const log = fs.readFileSync(runs, 'utf8').trim().split('\n');
  assert.strictEqual(log.length, 6);
  log.forEach((l, i) => assert.ok(l.startsWith(i % 2 ? 'end' : 'start'), `agents overlapped: ${log.join(', ')}`));
  assert.strictEqual((await api('GET', '/api/state')).auto.running, null);
  console.log('ok — auto-start passed');
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => { server.kill(); fs.rmSync(tmp, { recursive: true, force: true }); });
