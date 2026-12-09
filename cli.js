#!/usr/bin/env node
'use strict';
// Agent-side CLI. The UI queues render requests; an agent picks them up here.
const fs = require('fs');
const http = require('http');
const store = require('./lib/store');

const PORT = parseInt(process.env.DAILIES_PORT || '8770', 10);
const USAGE = `dailies — review room for AI-edited video

  dailies serve                              start the UI at http://127.0.0.1:${PORT}
  dailies wait [--timeout SECONDS]           block until a render request arrives, claim it, print its packet
  dailies pending                            list open render requests
  dailies show <project> [job]               print a job's packet again (default: latest job)
  dailies claim <project> <job>              mark a queued job as being worked on
  dailies progress <project> <job> "text"    show a status line in the UI
  dailies publish <project> <video> [--job ID] [--summary "what changed"] [--replies replies.json]
  dailies fail <project> <job> "reason"      close a job that cannot be done (notes become re-sendable)
  dailies export <project> <video> [--name NAME] [--overwrite]
                                             copy a finished video to the project's exports/ and to its export folder
  dailies export-dir <project> [folder]      show or set the folder exports are copied to (must already exist; "" clears)
  dailies new "<name>" [--brief "text"]      create a project folder
  dailies list                               list projects
`;

function request(method, path, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port: PORT, path, method, headers: { 'X-Dailies': '1', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, (res) => {
      let out = ''; res.on('data', (c) => (out += c)); res.on('end', () => { try { resolve(JSON.parse(out)); } catch { reject(new Error('Bad response')); } });
    });
    req.setTimeout(timeoutMs || 10000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
// Tell a running server that files changed so open browsers refresh. Fine if it is not running.
const poke = (project) => request('POST', '/api/poke', { project }).catch(() => {});

function parse(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    else pos.push(argv[i]);
  }
  return { pos, opt };
}
function printPacket(job, packet) {
  console.log(`JOB ${job.id} · project ${job.project} · ${job.type} · ${job.status}`);
  console.log(`Packet: ${packet}\n`);
  console.log(fs.readFileSync(packet, 'utf8'));
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, opt } = parse(rest);
  const need = (n) => { if (pos.length < n) { console.error(USAGE); process.exit(2); } };
  switch (cmd) {
    case 'serve': require('./server').start(); return;
    case 'list': for (const p of store.listProjects()) console.log(`${p.id}\t${p.drafts} draft(s)\t${p.openJob || '-'}\t${p.name}`); return;
    case 'new': { need(1); const id = store.createProject(pos[0], opt.brief === true ? '' : opt.brief); await poke(id); console.log(`${id}\n${store.projectDir(id)}`); return; }
    case 'pending': {
      const open = store.listProjects().flatMap((p) => store.listJobs(p.id).filter(store.isOpen));
      if (!open.length) console.log('No open render requests.');
      for (const j of open) console.log(`${j.project} ${j.id}\t${j.type}\t${j.status}\t${store.packetPath(j.project, j.id)}`);
      return;
    }
    case 'show': { need(1); const jobs = store.listJobs(pos[0]); const job = pos[1] ? store.getJob(pos[0], pos[1]) : jobs[jobs.length - 1]; if (!job) throw new store.UserError('No jobs yet'); printPacket(job, store.packetPath(pos[0], job.id)); return; }
    case 'claim': { need(2); const job = store.claim(pos[0], pos[1], 'agent'); await poke(pos[0]); printPacket(job, store.packetPath(pos[0], job.id)); return; }
    case 'progress': { need(3); store.progress(pos[0], pos[1], pos.slice(2).join(' ')); await poke(pos[0]); return; }
    case 'fail': { need(3); store.failJob(pos[0], pos[1], pos.slice(2).join(' ')); await poke(pos[0]); console.log('Job closed as failed.'); return; }
    case 'publish': {
      need(2);
      const d = store.publish(pos[0], pos[1], { job: opt.job, summary: opt.summary === true ? '' : opt.summary, replies: opt.replies });
      await poke(pos[0]);
      console.log(`Published v${d.version} (${d.width}x${d.height}, ${d.duration.toFixed(2)}s) → ${store.projectDir(pos[0])}/${d.file}`);
      return;
    }
    case 'export-dir': {
      need(1);
      if (pos.length > 1) { store.setExportDir(pos[0], pos[1]); await poke(pos[0]); }
      console.log(store.getProject(pos[0]).exportDir || 'No export folder set — exports stay in the project\'s exports/ folder.');
      return;
    }
    case 'export': {
      need(2);
      const r = store.exportVideo(pos[0], pos[1], { name: opt.name === true ? '' : opt.name, overwrite: !!opt.overwrite });
      await poke(pos[0]);
      console.log('Exported to:\n' + r.targets.join('\n') + (r.exportDir ? '' : '\n(No export folder set for this project: dailies export-dir <project> <folder>)'));
      return;
    }
    case 'wait': {
      const deadline = opt.timeout ? Date.now() + parseFloat(opt.timeout) * 1000 : Infinity;
      for (;;) {
        const left = Math.ceil((deadline - Date.now()) / 1000);
        if (left <= 0) { console.log('No render request arrived before the timeout.'); process.exit(3); }
        let r;
        try { r = await request('GET', `/api/agent/wait?timeout=${Math.min(25, left)}`, null, 70000); }
        catch (e) {
          if (e.code === 'ECONNREFUSED') { console.error(`Dailies server is not running on port ${PORT}. Start it with: node cli.js serve`); process.exit(1); }
          await new Promise((r2) => setTimeout(r2, 2000)); continue;
        }
        if (r.job) { printPacket(r.job, r.packet); return; }
      }
    }
    default: console.log(USAGE); process.exit(cmd ? 2 : 0);
  }
}
main().catch((e) => { console.error(e instanceof store.UserError ? `Error: ${e.message}` : e); process.exit(1); });
