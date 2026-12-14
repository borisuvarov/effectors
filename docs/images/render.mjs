// Makes the pictures of the README:
//   architecture.gif, from architecture.html: the overview, then one frame for each step of a task;
//   landing.jpg, a screenshot of the landing page at https://effectors.science.
// Needs Google Chrome and ffmpeg. Run from the repository root: node docs/images/render.mjs

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { chromium } from 'playwright-core';

const root = process.cwd();
const here = join(root, 'docs/images');
const types = { '.html': 'text/html', '.woff2': 'font/woff2' };
const STEPS = [0, 1, 2, 3, 4, 5, 6];
const SECONDS = (step) => (step === 0 ? 6 : 4.5);

// Fonts load only over http, so the page is served from the repository root.
const server = createServer((request, response) => {
  const path = normalize(join(root, decodeURIComponent(new URL(request.url, 'http://x').pathname)));
  if (!path.startsWith(root)) return response.writeHead(403).end();
  let body;
  try {
    body = readFileSync(path);
  } catch {
    return response.writeHead(404).end();
  }
  response.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' }).end(body);
}).listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ channel: 'chrome' });
const frames = mkdtempSync(join(tmpdir(), 'effectors-frames-'));
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 690 }, deviceScaleFactor: 2 });
  await page.goto(`${base}/docs/images/architecture.html`);
  await page.evaluate(() => document.fonts.ready);
  const list = [];
  for (const step of STEPS) {
    await page.evaluate((n) => window.showStep(n), step);
    const file = join(frames, `${step}.png`);
    await page.locator('.frame').screenshot({ path: file });
    list.push(`file '${file}'`, `duration ${SECONDS(step)}`);
  }
  // The concat demuxer takes the last frame's duration only if the frame is named again.
  list.push(`file '${join(frames, `${STEPS.at(-1)}.png`)}'`);
  writeFileSync(join(frames, 'list.txt'), `${list.join('\n')}\n`);
  execFileSync('ffmpeg', [
    '-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', join(frames, 'list.txt'),
    '-filter_complex', '[0]split[a][b];[a]palettegen=stats_mode=full:max_colors=128[p];[b][p]paletteuse=dither=none:diff_mode=rectangle',
    '-loop', '0', join(here, 'architecture.gif'),
  ]);

  const landing = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, reducedMotion: 'reduce' });
  await landing.goto('https://effectors.science/');
  await landing.waitForLoadState('networkidle');
  await landing.evaluate(() => document.fonts.ready);
  await landing.screenshot({ path: join(here, 'landing.jpg'), type: 'jpeg', quality: 88 });
} finally {
  await browser.close();
  server.close();
  rmSync(frames, { recursive: true, force: true });
}
