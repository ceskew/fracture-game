#!/usr/bin/env node
/*
 * Builds the game as a plain web page that starts instantly, even while the game server
 * is asleep. AI battles, the daily and the tutorial run in the page. Online play, the
 * leaderboard and the player counter use the live server.
 *
 *   npm run build:itch   dist/fracture-itch.zip, to upload to itch.io
 *   npm run build:web    dist/web, published on GitHub Pages by .github/workflows/pages.yml
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const target = process.argv[2];
if (target !== 'itch' && target !== 'web') throw new Error('Usage: node tools/build.js itch|web');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const BUILD = path.join(DIST, target);
const LIVE = 'https://fracture-online.onrender.com';
const SERVER = process.env.FRACTURE_SERVER || LIVE;
const PAGE = (process.env.PAGE_URL || '').replace(/\/$/, ''); // address of the web build

let html = fs.readFileSync(path.join(ROOT, 'FRACTURE.html'), 'utf8');
function swap(from, to) {
  if (html.split(from).length !== 2) throw new Error(`Expected exactly once in FRACTURE.html: ${from}`);
  html = html.replace(from, () => to);
}
function copy(from, to = from) {
  fs.mkdirSync(path.dirname(path.join(BUILD, to)), { recursive: true });
  fs.copyFileSync(path.join(ROOT, from), path.join(BUILD, to));
}

fs.rmSync(BUILD, { recursive: true, force: true });
fs.mkdirSync(BUILD, { recursive: true });

let settings = `window.FRACTURE_API_BASE = ${JSON.stringify(SERVER)};`;
swap('<link rel="manifest" href="/manifest.webmanifest" />\n', ''); // the installable app stays on the game server
if (target === 'itch') {
  settings += " window.FRACTURE_SRC = 'itch';";
  swap('<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />\n', ''); // the inline SVG icon stays
  swap('<link rel="icon" type="image/png" sizes="32x32" href="/assets/icons/favicon-32.png" />\n', '');
} else {
  if (!PAGE) throw new Error('Set PAGE_URL to the address the page will have');
  settings += ` window.FRACTURE_PAGE_URL = ${JSON.stringify(PAGE)};`;
  swap('href="/apple-touch-icon.png"', 'href="apple-touch-icon.png"');
  swap('href="/assets/icons/favicon-32.png"', 'href="assets/icons/favicon-32.png"');
  swap(`property="og:url" content="${LIVE}"`, `property="og:url" content="${PAGE}/"`);
  swap(`property="og:image" content="${LIVE}/`, `property="og:image" content="${PAGE}/`);
  copy('assets/icons/apple-touch-icon.png', 'apple-touch-icon.png');
  copy('assets/icons/favicon-32.png');
  copy('assets/og-image.jpg');
}
swap('<script src="https://cdnjs.cloudflare.com/', `<script>${settings}</script>\n<script src="https://cdnjs.cloudflare.com/`);
fs.writeFileSync(path.join(BUILD, 'index.html'), html);

fs.readdirSync(path.join(ROOT, 'assets', 'portraits'))
  .filter(f => /\.(jpe?g|png|webp)$/i.test(f))
  .forEach(f => copy(`assets/portraits/${f}`));

let out = BUILD;
if (target === 'itch') {
  out = path.join(DIST, 'fracture-itch.zip');
  fs.rmSync(out, { force: true });
  execFileSync('zip', ['-q', '-r', out, '.'], { cwd: BUILD });
}
console.log(`${path.relative(ROOT, out)}: ready, online play via ${SERVER}`);
