// node render.js stills 1.5 6 12.9 ...   → out/stills_v2/*.jpg (graphics only, with a circle placeholder)
// node render.js full                     → out/gfx.mp4 (graphics + captions) then out/final.mp4 (with A-roll circle + audio)
// Needs puppeteer-core (npm i puppeteer-core somewhere and point PUPPETEER_CORE at it if it is not resolvable from here)
// and a Chrome/Chromium binary (CHROME_PATH; defaults to Google Chrome on macOS).
const puppeteer = require(process.env.PUPPETEER_CORE || 'puppeteer-core');
const fs = require('fs'), path = require('path'), { spawn, execFileSync } = require('child_process');
const K = parseInt(process.env.SCALE || '1', 10); // SCALE=2 renders 2160x3840
const FPS = 30, CIRCLE = { cx: 540 * K, cy: 1310 * K, r: 250 * K }, OUT = K === 1 ? 'out/final.mp4' : `out/final_${K}x.mp4`;
(async () => {
  const [mode, ...rest] = process.argv.slice(2);
  const dur = require('./out/segments.json').duration;
  fs.writeFileSync('out/data.js', 'window.WORDS=' + fs.readFileSync('out/words.clean.json', 'utf8') + ';window.SEGS=' + fs.readFileSync('out/segments.json', 'utf8'));
  const b = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: 'new', args: ['--hide-scrollbars'], userDataDir: path.join(require('os').tmpdir(), 'dailies-chrome-profile') });
  const p = await b.newPage(); await p.setViewport({ width: 1080, height: 1920, deviceScaleFactor: K });
  p.on('pageerror', (e) => console.error('PAGE', e.message));
  await p.goto('file://' + path.resolve('gfx.html')); await p.evaluate(() => document.fonts.ready);
  if (mode === 'stills') {
    fs.mkdirSync('out/stills_v2', { recursive: true });
    await p.addStyleTag({ content: `body::after{content:"";position:absolute;left:${(CIRCLE.cx - CIRCLE.r) / K}px;top:${(CIRCLE.cy - CIRCLE.r) / K}px;width:${CIRCLE.r * 2 / K}px;height:${CIRCLE.r * 2 / K}px;border-radius:50%;background:#3a403c}` });
    fs.writeFileSync('out/sfx.json', JSON.stringify(await p.evaluate(() => window.SFX())));
    for (const t of rest.map(Number)) { await p.evaluate((x) => window.renderAt(x), t); await p.screenshot({ path: `out/stills_v2/${t.toFixed(2).padStart(6, '0')}.jpg`, type: 'jpeg', quality: 85 }); }
    await b.close(); return;
  }
  const sfx = await p.evaluate(() => window.SFX()); fs.writeFileSync('out/sfx.json', JSON.stringify(sfx));
  const n = Math.round(dur * FPS);
  const ff = spawn('ffmpeg', ['-y', '-v', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-', '-c:v', 'libx264', '-crf', '12', '-preset', 'fast', '-pix_fmt', 'yuv420p', 'out/gfx.mp4'], { stdio: ['pipe', 'inherit', 'inherit'] });
  for (let i = 0; i < n; i++) {
    await p.evaluate((x) => window.renderAt(x), i / FPS);
    const buf = await p.screenshot({ type: 'jpeg', quality: 96, optimizeForSpeed: true });
    if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
    if (i % 300 === 0) console.log(`frame ${i}/${n}`);
  }
  ff.stdin.end(); await new Promise((r) => ff.on('close', r)); await b.close();
  execFileSync('node', ['sfx.js'], { stdio: 'inherit' });
  const d = CIRCLE.r * 2;
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', 'out/gfx.mp4', '-i', 'out/aroll.mp4', '-i', 'out/mix.m4a', '-filter_complex',
    `[1:v]scale=${d}:${d}:flags=lanczos,format=yuva444p,geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='clip((${CIRCLE.r - 0.5}-hypot(X-${CIRCLE.r},Y-${CIRCLE.r}))*255,0,255)'[c];[0:v][c]overlay=${CIRCLE.cx - CIRCLE.r}:${CIRCLE.cy - CIRCLE.r}:format=auto[v]`,
    '-map', '[v]', '-map', '2:a', '-c:v', 'libx264', '-crf', K === 1 ? '17' : '16', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart', '-shortest', OUT], { stdio: 'inherit' });
  console.log('done →', OUT);
})().catch((e) => { console.error(e); process.exit(1); });
