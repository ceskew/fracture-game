#!/usr/bin/env node
/*
 * Builds dist/fracture-itch.zip, the version of the game to upload to itch.io.
 * itch.io hosts the page, so AI battles, the daily and the tutorial start instantly.
 * Online play, the leaderboard and invites use the live server.
 *
 *   npm run build:itch
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const BUILD = path.join(DIST, 'itch');
const SERVER = process.env.FRACTURE_SERVER || 'https://fracture-online.onrender.com';

let html = fs.readFileSync(path.join(ROOT, 'FRACTURE.html'), 'utf8');
function swap(from, to) {
  if (html.split(from).length !== 2) throw new Error(`Expected exactly once in FRACTURE.html: ${from}`);
  html = html.replace(from, () => to);
}

// These files only exist on the game server. The inline SVG icon stays.
swap('<link rel="manifest" href="/manifest.webmanifest" />\n', '');
swap('<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />\n', '');
swap('<link rel="icon" type="image/png" sizes="32x32" href="/assets/icons/favicon-32.png" />\n', '');
swap('<script src="https://cdnjs.cloudflare.com/', `<script>window.FRACTURE_API_BASE = ${JSON.stringify(SERVER)}; window.FRACTURE_SRC = 'itch';</script>\n<script src="https://cdnjs.cloudflare.com/`);

fs.rmSync(BUILD, { recursive: true, force: true });
fs.mkdirSync(BUILD, { recursive: true });
fs.writeFileSync(path.join(BUILD, 'index.html'), html);

const portraits = path.join(ROOT, 'assets', 'portraits');
const images = fs.readdirSync(portraits).filter(f => /\.(jpe?g|png|webp)$/i.test(f));
if (images.length) fs.mkdirSync(path.join(BUILD, 'assets', 'portraits'), { recursive: true });
images.forEach(f => fs.copyFileSync(path.join(portraits, f), path.join(BUILD, 'assets', 'portraits', f)));

const zip = path.join(DIST, 'fracture-itch.zip');
fs.rmSync(zip, { force: true });
execFileSync('zip', ['-q', '-r', zip, '.'], { cwd: BUILD });
console.log(`${path.relative(ROOT, zip)}: ${Math.round(fs.statSync(zip).size / 1024)} KB, online play via ${SERVER}`);
