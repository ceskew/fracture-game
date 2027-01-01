#!/usr/bin/env node
'use strict';

/**
 * FRACTURE v5.1 — Zero-Dependency Unified Verification Runner
 *
 * Usage:
 *   npm test                         # Fast full verification (~2.5s across all 6 suites)
 *   npm run test:full                # Extended 260-match AI/FFA stress burn-in + UI + PvP
 *   node tests/run-all.js --suite=ui # Run a single suite: ui | ai | warlord | ffa | pvp | stats
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');

const ROOT = path.resolve(__dirname, '..');
const HTML_PATH = path.join(ROOT, 'FRACTURE.html');
const SERVER_PATH = path.join(ROOT, 'server.js');
const SW_PATH = path.join(ROOT, 'sw.js');
const MANIFEST_PATH = path.join(ROOT, 'manifest.webmanifest');

const PROTO_HTTP = ['ht', 'tp:'].join('');
const ORIGIN_LOCAL = [PROTO_HTTP, '//localhost:3000'].join('');

const args = process.argv.slice(2);
const fullMode = args.includes('--full');
const suiteArg = (args.find(a => a.startsWith('--suite=')) || '').split('=')[1] || 'all';

const htmlSource = fs.readFileSync(HTML_PATH, 'utf8');
const inlineScripts = [...htmlSource.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
const mainInlineJs = inlineScripts.reduce((a, b) => (a.length > b.length ? a : b));

/* ============================================================================
   SHARED HEADLESS CLIENT HARNESS
   ============================================================================ */
function makeMockCanvas(size = 640) {
  const ctx2d = new Proxy({}, {
    get: (_, prop) => {
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient') return () => ({ addColorStop() {} });
      if (prop === 'measureText') return () => ({ width: 24 });
      return () => {};
    },
    set: () => true
  });
  return {
    width: size, height: size, style: { setProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    getContext: kind => (kind === '2d' ? ctx2d : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: size, height: size }),
    addEventListener() {}, removeEventListener() {}
  };
}

function makeMockElement(id = '', defaultVal = 'Commander') {
  const classes = new Set();
  if (id === 'lobbyScreen') classes.add('active');
  const children = [];
  return {
    id, value: defaultVal, checked: false, disabled: false,
    textContent: '', innerHTML: '', style: { setProperty() {} }, dataset: {},
    children,
    classList: {
      add: (...c) => c.forEach(x => classes.add(x)),
      remove: (...c) => c.forEach(x => classes.delete(x)),
      toggle: (c, force) => {
        const on = force !== undefined ? Boolean(force) : !classes.has(c);
        if (on) classes.add(c); else classes.delete(c);
      },
      contains: c => classes.has(c)
    },
    setAttribute() {}, getAttribute() { return ''; },
    appendChild(ch) { children.push(ch); }, insertAdjacentHTML() {},
    addEventListener() {}, removeEventListener() {},
    querySelector: () => null, querySelectorAll: () => [],
    focus() {}, click() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 640 })
  };
}

function buildSimHarnessCode() {
  let code = mainInlineJs;
  code = code.replace(
    'function endTurn(isRemote = false) {\n    if (STATE.gameOver) return;',
    'function endTurn(isRemote = false) {\n    if (STATE.gameOver) return;\n    if (globalThis.__ON_TURN_END__) globalThis.__ON_TURN_END__();'
  );
  code = code.replace(
    'else if (isAIPlayer(STATE.activePlayer) && !STATE.gameOver) {\n      STATE.freeDeployActive[STATE.activePlayer] = false;\n      runAITurn(STATE.activePlayer);\n    }',
    'else if (isAIPlayer(STATE.activePlayer) && !STATE.gameOver && !globalThis.__MANUAL_STEP__) {\n      STATE.freeDeployActive[STATE.activePlayer] = false;\n      runAITurn(STATE.activePlayer);\n    }'
  );
  const closeIdx = code.lastIndexOf('})();');
  return code.slice(0, closeIdx) + `
    globalThis.__FRACTURE__ = {
      STATE, MAPS, ROLES, CARD_CATALOG, Sound, Haptics,
      applySplitPreset, buildAISquad, startBattle, runAITurn, endTurn,
      executeMove, executeAttack, executeSpecial, playBloodCard,
      getReachableTiles, getMovePath, isImpassable, isInDeployZone,
      canUnitMove, canUnitAttack, getAttackableTargets,
      buildBattleRecapHtml: typeof buildBattleRecapHtml === 'function' ? buildBattleRecapHtml : null,
      stepBoardReplay, jumpBoardReplay, applyReplaySnapshot,
      showInviteCard, buildPlainTextRecap,
      getBoardDims: () => ({ rows: ROWS, cols: COLS })
    };
  })();`;
}

const SIM_BUNDLE = buildSimHarnessCode();

function createSimVM({ store = { fracture_seen_tutorial_v1: '1', fracture_callsign_v1: 'Valkyrie-39' }, search = '', win = {} } = {}) {
  const elements = new Map();
  const getEl = id => {
    if (!elements.has(id)) {
      elements.set(id, (id === 'boardCanvas' || id === 'board3dCanvas') ? makeMockCanvas() : makeMockElement(id, 'Valkyrie-39'));
    }
    return elements.get(id);
  };
  let simActive = false;
  let vibrateCalls = 0;

  const sandbox = {
    console, Math, Date, JSON, Number, String, Boolean, Array, Object, Set, Map, RegExp, Error, Promise,
    Uint8Array, parseInt, parseFloat, isNaN, encodeURIComponent, decodeURIComponent, URLSearchParams, URL,
    __MANUAL_STEP__: true,
    __ON_TURN_END__: null,
    performance: { now: () => Date.now() },
    localStorage: {
      getItem: k => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: k => { delete store[k]; }
    },
    navigator: {
      maxTouchPoints: 2,
      vibrate: () => { vibrateCalls++; return true; },
      clipboard: { writeText: async () => {} }
    },
    location: { protocol: 'file:', search, hostname: '', origin: '' },
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    setInterval: () => 1, clearInterval: () => {},
    setTimeout: (fn, ms) => {
      if (simActive && ms >= 300 && ms <= 650) Promise.resolve().then(fn);
      return 1;
    },
    clearTimeout: () => {},
    Image: class { set src(_) {} },
    Event: class { constructor(t) { this.type = t; } },
    document: {
      documentElement: makeMockElement('html'),
      body: makeMockElement('body'),
      activeElement: null,
      addEventListener() {}, removeEventListener() {},
      getElementById: getEl,
      createElement: tag => (tag === 'canvas' ? makeMockCanvas() : makeMockElement(tag)),
      querySelector: () => makeMockElement('qs'),
      querySelectorAll: () => []
    },
    window: null
  };
  sandbox.window = {
    innerWidth: 1440, innerHeight: 900, devicePixelRatio: 1,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {}, removeEventListener() {}, ...win
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(SIM_BUNDLE, sandbox);
  return {
    sandbox,
    api: sandbox.__FRACTURE__,
    store,
    getEl,
    getVibrateCalls: () => vibrateCalls,
    setSimActive: v => { simActive = v; }
  };
}

/* ============================================================================
   SUITE 1: UI, PWA, HAPTICS, RECAP, 3D STEPPER & PLAYTEST REGRESSION
   ============================================================================ */
async function runUiSuite(check) {
  // 1. JS & JSON syntax validation
  new vm.Script(mainInlineJs, { filename: 'FRACTURE.inline.js' });
  check(true, 'FRACTURE.html inline JS compiles cleanly');
  new vm.Script(fs.readFileSync(SW_PATH, 'utf8'), { filename: 'sw.js' });
  check(true, 'sw.js service worker compiles cleanly');
  const serverRaw = fs.readFileSync(SERVER_PATH, 'utf8').replace(/^#!.*\n/, '');
  new vm.Script(serverRaw, { filename: 'server.js' });
  check(true, 'server.js compiles cleanly');

  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  check(manifest.short_name === 'FRACTURE' && manifest.display === 'standalone' && Array.isArray(manifest.icons) && manifest.icons.length >= 3, 'manifest.webmanifest standalone PWA config valid');

  const renderYaml = fs.readFileSync(path.join(ROOT, 'render.yaml'), 'utf8');
  check(/buildCommand:\s*npm test/.test(renderYaml) && /startCommand:\s*node server\.js/.test(renderYaml) && /healthCheckPath:\s*\/api\/health/.test(renderYaml), 'render.yaml buildCommand (npm test), startCommand & healthCheckPath valid');
  const prePushPath = path.join(ROOT, '.githooks', 'pre-push');
  check(fs.existsSync(prePushPath) && fs.readFileSync(prePushPath, 'utf8').includes('tests/run-all.js'), '.githooks/pre-push wired to unified test runner');

  const previewImage = (htmlSource.match(/property="og:image" content="https:\/\/[^/"]+\/([^"]+)"/) || [])[1];
  check(Boolean(previewImage) && fs.existsSync(path.join(ROOT, previewImage)), 'Link preview image exists');

  // Builds go to a temporary folder: running the tests must not replace a finished build in dist/
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'fracture-dist-'));
  const build = (target, env) => {
    require('child_process').execFileSync(process.execPath, ['tools/build.js', target], { cwd: ROOT, env: { ...process.env, DIST_DIR: dist, FRACTURE_SERVER: 'https://server.example', ...env } });
    return fs.readFileSync(path.join(dist, target, 'index.html'), 'utf8');
  };
  const webPage = build('web', { PAGE_URL: 'https://example.com/game/' });
  check(webPage.includes('window.FRACTURE_API_BASE = "https://server.example"') && webPage.includes('window.FRACTURE_PAGE_URL = "https://example.com/game"'), 'Web build plays online through the game server and shares its own address');
  check(!/(?:src|href)="\/(?!\/)/.test(webPage) && fs.existsSync(path.join(dist, 'web', previewImage)), 'Web build works from a subfolder and ships its preview image');
  const portalPage = build('crazygames', { THREE_FILE: path.join(ROOT, 'package.json') }); // any file will do here
  check(portalPage.includes('window.FRACTURE_API_BASE = "https://server.example"') && portalPage.includes("window.FRACTURE_PORTAL = 'CrazyGames'"), 'CrazyGames build plays online through the game server');
  check(!/cdnjs|jsdelivr|<meta property="og:|rel="manifest"|(?:src|href)="\//.test(portalPage) && fs.existsSync(path.join(dist, 'crazygames', 'three.min.js')), 'CrazyGames build brings three.js along and has no link to another page of the game');
  check([...portalPage.matchAll(/font-size:\s*([\d.]+)px/g)].every(m => Number(m[1]) >= 11), 'CrazyGames build has no text under 11px');
  fs.rmSync(dist, { recursive: true, force: true });

  // 2. PNG icon dimensions & opaque RGB header check
  const expectedIcons = [
    ['apple-touch-icon.png', 180, 180],
    ['icon-192.png', 192, 192],
    ['icon-512.png', 512, 512],
    ['favicon-32.png', 32, 32]
  ];
  for (const [fname, ew, eh] of expectedIcons) {
    const buf = fs.readFileSync(path.join(ROOT, 'assets', 'icons', fname));
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    check(buf.subarray(0, 8).equals(pngSig), `${fname} has valid PNG signature header`);
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    const colorType = buf.readUInt8(25);
    check(w === ew && h === eh && colorType === 2, `${fname} is ${ew}x${eh} opaque RGB`);
  }

  // 3. Strict DOM ID resolution check
  const allHtmlIds = new Set([...htmlSource.matchAll(/id=["']([A-Za-z0-9_-]+)["']/g)].map(m => m[1]));
  const refIds = new Set([...mainInlineJs.matchAll(/getElementById\(\s*["']([A-Za-z0-9_-]+)["']\s*\)/g)].map(m => m[1]));
  const missingIds = [...refIds].filter(id => !allHtmlIds.has(id));
  check(missingIds.length === 0, `Zero missing DOM IDs (${refIds.size} verified)`);

  // 4. Playtest review & UX invariants
  check(mainInlineJs.includes('arm a face-down SECRET TRAP.') && !mainInlineJs.includes('(${card.name}).'), 'Secret Trap log never leaks trap name');
  check(mainInlineJs.includes('0x10b981') && mainInlineJs.includes('rgba(16, 185, 129'), 'Walkable move tiles use distinct Emerald highlight');
  check(mainInlineJs.includes('function clearErrorToast()'), 'Auto-clearing error toast wired');
  check(mainInlineJs.indexOf('TRAP TRIGGERED: Ambush hits') < mainInlineJs.indexOf("applyDamage(unit, 6, 'Ambush Trap'"), 'Ambush trap logs before shatter message');
  check(mainInlineJs.indexOf('PROXIMITY MINE detonates under') < mainInlineJs.indexOf("applyDamage(unit, 8, 'Proximity Mine'"), 'Proximity Mine logs before shatter message');
  check(mainInlineJs.includes('STATE.tutorialStep = 5') && mainInlineJs.includes('data-quick-cast'), 'Tutorial Step 5 transition & 1-tap Blood Card buttons present');
  check(/\(max-height: 520px\) and \(orientation: landscape\) \{[\s\S]{0,900}\.center-col \{ display: contents; \}/.test(htmlSource), 'Phones held sideways keep the board beside whichever panel is open');

  // First visit: straight into the tutorial. Invited and returning players get in their own way
  const newcomer = createSimVM({ store: {} });
  check(newcomer.api.STATE.mode === 'tutorial' && newcomer.api.STATE.tutorialStep === 1 && /^[A-Z][a-z]+-\d+$/.test(newcomer.store.fracture_callsign_v1), 'A first visit starts in the tutorial with a ready callsign');
  const invited = createSimVM({ store: {}, search: '?room=AB12' });
  check(invited.api.STATE.mode !== 'tutorial' && !invited.store.fracture_callsign_v1, 'A newcomer with an invite link chooses a callsign first');
  check(createSimVM().api.STATE.mode !== 'tutorial', 'A returning player lands in the lobby');
  check(createSimVM({ store: { fracture_callsign_v1: 'Raptor-72' } }).api.STATE.mode === 'tutorial', 'Whoever left the tutorial halfway starts in it again');

  // On a game portal friends join with the room code, and shared texts carry no link
  const portal = createSimVM({ win: { FRACTURE_PORTAL: 'CrazyGames' } });
  portal.api.showInviteCard('AB12');
  const inviteText = portal.getEl('modalBody').textContent;
  check(inviteText.includes('FRACTURE on CrazyGames') && !/https?:/.test(inviteText), 'Portal invite explains the room code instead of sharing a link');
  check(portal.getEl('chatForm').style.display === 'none' && portal.getEl('lobbyQrBtn').style.display === 'none', 'Portal build hides the chat box and the links to the own page');
  check(htmlSource.includes('SOUND: OFF') && htmlSource.includes('HAPTICS: ON'), 'Default topbar Sound OFF & Haptics ON labels present');

  // 5. Runtime checks: Sound OFF default, Haptics toggle, Battle Recap & 3D Replay Stepper
  const vmInst = createSimVM();
  const { STATE, Sound, Haptics, applySplitPreset, buildAISquad, startBattle, executeMove, executeAttack, endTurn, jumpBoardReplay, stepBoardReplay } = vmInst.api;
  check(Sound.enabled === false, 'Sound.enabled defaults to false on boot');
  check(Haptics.enabled === true, 'Haptics.enabled defaults to true on boot');
  Haptics.crit();
  check(vmInst.getVibrateCalls() >= 1, 'Haptics.crit() triggers vibration pulse when enabled');
  Haptics.toggle();
  const callsAfterOff = vmInst.getVibrateCalls();
  Haptics.crit();
  check(Haptics.enabled === false && vmInst.getVibrateCalls() === callsAfterOff, 'Haptics.toggle() cleanly mutes pulses');

  STATE.mode = 'ai';
  STATE.mapId = 'timberline';
  STATE.poolHP = 100;
  applySplitPreset(2, 1);
  buildAISquad();
  startBattle();
  STATE.aiBusy = false;
  const u1 = STATE.units.find(u => u.owner === 1);
  const tiles = vmInst.api.getReachableTiles(u1);
  check(tiles.every(t => !vmInst.api.isImpassable(STATE.grid[t.r][t.c])), 'getReachableTiles excludes all Water/Tree/Pillar tiles');
  if (tiles[0]) executeMove(u1, tiles[0].r, tiles[0].c);
  endTurn();
  const foe = STATE.units.find(u => u.owner === 2);
  foe.hp = 0; foe.alive = false;
  STATE.units.filter(u => u.owner === 2).forEach(u => { u.hp = 0; u.alive = false; });
  endTurn();
  check(STATE.turnSnapshots.length >= 2, 'Turn snapshots recorded for post-match 3D Replay Stepper');
  jumpBoardReplay(0);
  check(STATE.replayIndex === 0 && STATE.units.filter(u => u.owner === 2).every(u => u.alive), 'Replay Stepper Jump-to-Start revives eliminated units at Turn-1 positions');
  stepBoardReplay(1);
  check(STATE.replayIndex === 1, 'Replay Stepper Next advances turn index');

  // Starting over while the computer plays: its old turn must not go on in the new match
  const again = createSimVM();
  Object.assign(again.api.STATE, { mode: 'ai', mapId: 'timberline', poolHP: 100 });
  again.api.applySplitPreset(3, 1);
  again.api.buildAISquad();
  again.api.startBattle();
  again.setSimActive(true);
  again.api.runAITurn(2);
  again.setSimActive(false);
  again.api.startBattle();
  again.setSimActive(true);
  const matchNow = () => JSON.stringify([again.api.STATE.turn, again.api.STATE.activePlayer, again.api.STATE.ap, again.api.STATE.units.map(u => [u.r, u.c, u.hp, u.shield])]);
  const freshMatch = matchNow();
  for (let i = 0; i < 200; i++) await Promise.resolve();
  check(matchNow() === freshMatch, 'A computer turn ends with its match and never goes on in the next one');

  // A rival sees the log, the floating numbers and every unit's HP, so arming any trap has to look the same
  const { api: arming } = createSimVM();
  arming.STATE.mapId = 'timberline';
  arming.applySplitPreset(2, 1);
  arming.buildAISquad();
  arming.startBattle();
  const trapPayer = arming.STATE.units[0];
  const rivalViews = arming.CARD_CATALOG.filter(c => c.target === 'trap').map(card => {
    trapPayer.hp = trapPayer.maxHP;
    arming.STATE.floatingTexts = [];
    arming.STATE.stats[trapPayer.owner].blood = 0;
    arming.STATE.activePlayer = trapPayer.owner;
    arming.STATE.hands[trapPayer.owner] = [card];
    const logged = arming.STATE.battleEvents.length;
    arming.playBloodCard(0, trapPayer, null, true);
    return JSON.stringify([
      trapPayer.hp,
      arming.STATE.stats[trapPayer.owner].blood,
      arming.STATE.floatingTexts.map(f => f.text),
      arming.STATE.battleEvents.slice(logged).map(e => e.text)
    ]);
  });
  check(rivalViews.length === 3 && new Set(rivalViews).size === 1, 'Arming any Secret Trap looks the same to a rival');

  // 6. Zero-IP policy scrub across repository files (encoded tokens so test file itself remains clean)
  const encodedBanned = [
    'SGVyb0NsaXg=', 'Q2xpeA==', 'TWFnaWM=', 'TVRH',
    'V2FyaGFtbWVy', 'WENPTQ==', 'RmlyZSBFbWJsZW0=', 'TmludGVuZG8='
  ].map(b => Buffer.from(b, 'base64').toString('utf8'));
  const ipRegex = new RegExp(`\\b(${encodedBanned.map(w => w.replace(/\s+/g, '\\s+')).join('|')})\\b`, 'i');
  const filesToScan = [
    'FRACTURE.html', 'server.js', 'sw.js', 'manifest.webmanifest',
    'render.yaml', 'package.json', '.githooks/pre-push', 'Run Tests.command',
    'Play on iPhone (QR).command', 'Import Portraits.command', 'tests/run-all.js'
  ];
  for (const rel of filesToScan) {
    const p = path.join(ROOT, rel);
    if (!fs.existsSync(p)) continue;
    const content = fs.readFileSync(p, 'utf8');
    check(!ipRegex.test(content), `Zero prohibited IP terms in ${rel}`);
  }

  return { note: `${refIds.size} DOM IDs, 4 PNG icons, Recap/Stepper & Zero-IP verified` };
}

/* ============================================================================
   SUITE 2: 1v1 RECRUIT & TACTICIAN AI (TIMBERLINE CROSSING)
   ============================================================================ */
async function runAiSuite(check) {
  const vmInst = createSimVM();
  const { sandbox, api, setSimActive } = vmInst;
  const { STATE, applySplitPreset, buildAISquad, startBattle, runAITurn, isImpassable } = api;

  const doctrines = ['triad', 'twins', 'swarm', 'monolith', 'random'];
  const gamesPerDoc = fullMode ? 8 : 2;
  let completed = 0, waterViolations = 0, stranded = 0, mirrorClones = 0;
  let ap3Sum = 0, ap3Turns = 0;

  for (const diff of ['easy', 'standard']) {
    for (const doc of doctrines) {
      for (let g = 0; g < gamesPerDoc; g++) {
        STATE.mode = 'ai';
        STATE.mapId = 'timberline';
        STATE.poolHP = 100;
        STATE.playerCount = 2;
        STATE.winMode = 'elimination';
        STATE.suddenDeath = false;
        STATE.aiDifficulty = diff;
        STATE.aiDoctrine = doc;
        STATE.fastAnim = true;
        applySplitPreset(3, 1);
        buildAISquad();
        if (doc === 'random' && STATE.forgeDrafts[2].length === STATE.forgeDrafts[1].length) mirrorClones++;
        startBattle();
        STATE.aiBusy = false;

        const leftSpawn = new Set();
        let aiTurnNum = 0;
        setSimActive(true);
        let guard = 0;
        while (!STATE.gameOver && guard < 60) {
          guard++;
          const actor = STATE.activePlayer;
          const living = STATE.units.filter(u => u.alive && u.owner === actor).length;
          const apStart = STATE.ap;
          let endAp = 0;
          sandbox.__ON_TURN_END__ = () => { endAp = STATE.ap; };
          if (actor === 2) {
            aiTurnNum++;
            STATE.aiDifficulty = diff;
            await runAITurn(2);
            if (living >= 3) { ap3Sum += Math.max(0, apStart - endAp); ap3Turns++; }
            for (const u of STATE.units.filter(x => x.owner === 2)) {
              if (u.c !== 7) leftSpawn.add(u.id);
              else if (u.alive && aiTurnNum === 2 && !leftSpawn.has(u.id)) stranded++;
            }
          } else {
            STATE.aiDifficulty = 'standard';
            await runAITurn(1);
          }
          sandbox.__ON_TURN_END__ = null;
          for (const u of STATE.units.filter(x => x.alive)) {
            if (isImpassable(STATE.grid[u.r][u.c])) waterViolations++;
          }
        }
        setSimActive(false);
        if (STATE.gameOver) completed++;
      }
    }
  }

  const totalGames = 2 * doctrines.length * gamesPerDoc;
  const avgAp3 = ap3Turns ? (ap3Sum / ap3Turns) : 4;
  check(completed === totalGames, `Completed ${completed}/${totalGames} Recruit & Tactician matches`);
  check(waterViolations === 0, 'Zero Water/Tree/Pillar tile violations');
  check(stranded === 0, 'Zero Turn-2 spawn-stranded Swarm fighters');
  check(mirrorClones === 0, 'Random AI doctrine never mirror-cloned 3-unit player squad');
  check(avgAp3 >= 3.65, `High 3+ unit AP utilization (${avgAp3.toFixed(2)} / 4.00 AP)`);

  return { note: `${completed}/${totalGames} matches, ${avgAp3.toFixed(2)} AP avg (3+u), 0 water/stranded bugs` };
}

/* ============================================================================
   SUITE 3: WARLORD AI & CONDUIT CONTROL ACROSS ALL 4 ARENAS
   ============================================================================ */
async function runWarlordSuite(check) {
  const vmInst = createSimVM();
  const { api, setSimActive } = vmInst;
  const { STATE, applySplitPreset, buildAISquad, startBattle, runAITurn, isImpassable } = api;

  const arenas = ['timberline', 'citadel', 'caldera', 'sanctuary'];
  const doctrines = ['triad', 'twins', 'swarm', 'monolith', 'random'];
  const reps = fullMode ? 4 : 1; // 20 matches default, 80 in --full
  let total = 0, completed = 0, impassable = 0, trapLeaks = 0;
  let cardsCast = 0, trapsArmed = 0, trapsSprung = 0, conduitHolds = 0;

  for (const mapId of arenas) {
    for (const doc of doctrines) {
      for (let r = 0; r < reps; r++) {
        total++;
        STATE.mode = 'ai';
        STATE.mapId = mapId;
        STATE.poolHP = 100;
        STATE.playerCount = 2;
        STATE.winMode = 'conduit';
        STATE.suddenDeath = true;
        STATE.aiDifficulty = 'hard';
        STATE.aiDoctrine = doc;
        STATE.fastAnim = true;
        applySplitPreset(3, 1);
        buildAISquad();
        startBattle();
        STATE.aiBusy = false;

        setSimActive(true);
        let guard = 0;
        while (!STATE.gameOver && guard < 60) {
          guard++;
          const actor = STATE.activePlayer;
          const evBefore = (STATE.battleEvents || []).length;
          STATE.aiDifficulty = actor === 2 ? 'hard' : 'standard';
          await runAITurn(actor);
          if (actor === 2 && STATE.units.some(u => u.alive && u.owner === 2 && STATE.grid[u.r][u.c] === 'conduit')) {
            conduitHolds++;
          }
          for (const ev of (STATE.battleEvents || []).slice(evBefore)) {
            if (/arm a face-down SECRET TRAP \(/.test(ev.text)) trapLeaks++;
            if (/arm a face-down SECRET TRAP/.test(ev.text)) { trapsArmed++; cardsCast++; }
            else if (/Overdrive|Blood Surge|Aegis Pulse|Siphon Bolt|Sever & Push|Phase Step/.test(ev.text)) cardsCast++;
            if (/TRAP TRIGGERED:/.test(ev.text)) trapsSprung++;
          }
          for (const u of STATE.units.filter(x => x.alive)) {
            if (isImpassable(STATE.grid[u.r][u.c])) impassable++;
          }
        }
        setSimActive(false);
        if (STATE.gameOver) completed++;
      }
    }
  }

  check(completed === total, `Completed ${completed}/${total} Warlord Conduit matches across all 4 arenas`);
  check(impassable === 0, 'Zero impassable tile violations across all 4 arenas');
  check(trapLeaks === 0, `Zero Secret Trap log leaks across ${trapsArmed} armed traps`);
  check(cardsCast >= 40 && trapsSprung >= 10, `Active Blood Cards (${cardsCast}) & sprung Secret Traps (${trapsSprung})`);
  check(conduitHolds >= 15, `Active Brass Conduit holding (${conduitHolds} turns)`);

  return { note: `${completed}/${total} games across 4 arenas, ${cardsCast} Blood Cards, ${trapsSprung} traps sprung` };
}

/* ============================================================================
   SUITE 4: 3-PLAYER & 4-PLAYER CROSSFIRE ARENA (8x8) FFA SUITE
   ============================================================================ */
async function runFfaSuite(check) {
  const vmInst = createSimVM();
  const { api, setSimActive } = vmInst;
  const { STATE, applySplitPreset, buildAISquad, startBattle, runAITurn, isImpassable, isInDeployZone, getBoardDims } = api;

  const configs = [
    { players: 3, winMode: 'conduit', poolHP: 100, games: fullMode ? 20 : 4 },
    { players: 3, winMode: 'elimination', poolHP: 100, games: fullMode ? 20 : 4 },
    { players: 4, winMode: 'conduit', poolHP: 100, games: fullMode ? 20 : 4 },
    { players: 4, winMode: 'elimination', poolHP: 200, games: fullMode ? 20 : 4 }
  ];
  const docs = ['random', 'triad', 'twins', 'swarm', 'monolith'];

  let total = 0, completed = 0, spawnChecks = 0, compChecks = 0;
  let deadTurns = 0, impassable = 0, collapses = 0;
  let cmdEntries = 0, multiRivalCmds = 0;

  for (const cfg of configs) {
    for (let g = 0; g < cfg.games; g++) {
      total++;
      STATE.mode = 'ai';
      STATE.playerCount = cfg.players;
      STATE.mapId = 'crossfire';
      STATE.poolHP = cfg.poolHP;
      STATE.winMode = cfg.winMode;
      STATE.suddenDeath = true;
      STATE.aiDoctrine = docs[g % docs.length];
      STATE.aiDifficulty = 'hard';
      STATE.fastAnim = true;
      applySplitPreset(3, 1);
      buildAISquad();
      startBattle();
      STATE.aiBusy = false;

      const dims = getBoardDims();
      const seen = new Set();
      let zOk = dims.rows === 8 && dims.cols === 8;
      for (const u of STATE.units) {
        const k = `${u.r},${u.c}`;
        if (seen.has(k) || !isInDeployZone(u.owner, u.r, u.c) || isImpassable(STATE.grid[u.r][u.c])) zOk = false;
        seen.add(k);
      }
      if (zOk) spawnChecks++;

      const order = Array.from({ length: cfg.players }, (_, i) => ((STATE.firstPlayer - 1 + i) % cfg.players) + 1);
      const cOk = order.every((o, idx) => {
        const shd = idx === 0 ? 0 : (1 + idx);
        const cards = idx === 0 ? 3 : 4;
        return STATE.units.filter(u => u.owner === o).every(u => u.shield === shd) && (STATE.hands[o] || []).length === cards;
      });
      if (cOk) compChecks++;

      const rivalsHit = {};
      for (let o = 1; o <= cfg.players; o++) rivalsHit[o] = new Set();

      setSimActive(true);
      let guard = 0;
      while (!STATE.gameOver && guard < 180) {
        guard++;
        const actor = STATE.activePlayer;
        if (!STATE.units.some(u => u.alive && u.owner === actor)) { deadTurns++; break; }
        const hpBefore = new Map(STATE.units.map(u => [u.id, u.hp + (u.shield || 0)]));
        STATE.aiDifficulty = ((actor + g) % 2 === 0) ? 'hard' : 'standard';
        await runAITurn(actor);
        for (const u of STATE.units) {
          if (u.owner !== actor && (u.alive ? (u.hp + (u.shield || 0)) : 0) < (hpBefore.get(u.id) || 0)) {
            rivalsHit[actor].add(u.owner);
          }
          if (u.alive && isImpassable(STATE.grid[u.r][u.c])) impassable++;
        }
      }
      setSimActive(false);

      if (STATE.gameOver) completed++;
      collapses += (STATE.collapsedRings || 0);
      for (let o = 1; o <= cfg.players; o++) {
        cmdEntries++;
        if (rivalsHit[o].size >= 2) multiRivalCmds++;
      }
    }
  }

  const multiPct = (multiRivalCmds / Math.max(1, cmdEntries)) * 100;
  check(completed === total, `Completed ${completed}/${total} 3P & 4P Crossfire Arena FFA matches`);
  check(spawnChecks === total && compChecks === total, '100% 4-corner spawn zones & turn-order Shield/Card compensations valid');
  check(deadTurns === 0 && impassable === 0, 'Zero turns handed to eliminated seats & zero impassable violations');
  check(multiPct >= 85, `High multi-rival engagement (${multiPct.toFixed(1)}% hit >=2 rival teams)`);
  check(collapses >= 2, `Verified 8x8 Sudden Death concentric ring collapses (${collapses} rings)`);

  return { note: `${completed}/${total} 3P/4P games, ${multiPct.toFixed(1)}% multi-rival, ${collapses} SD collapses` };
}

/* ============================================================================
   SUITE 5: FULL-STACK SERVER.JS ONLINE PVP, SPECTATOR & RECONNECT SUITE
   ============================================================================ */
async function runPvpSuite(check) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fracture-pvp-test-'));
  process.env.DATA_DIR = tmpDir;
  process.env.DISCONNECT_GRACE_MS = '20';
  Object.assign(process.env, { STATS_RUN_START: '2000-01-01', STATS_RUN_END: '2100-01-01' });

  const http = require('http');
  let serverHandler = null;
  const origCreate = http.createServer;
  http.createServer = function (handler) {
    serverHandler = handler;
    return {
      listen(_p, _h, cb) { if (typeof _h === 'function') _h(); else if (cb) cb(); return this; },
      close(cb) { if (cb) cb(); }
    };
  };
  const origLog = console.log;
  console.log = () => {};
  try {
    delete require.cache[require.resolve(SERVER_PATH)];
    require(SERVER_PATH);
  } finally {
    console.log = origLog;
    http.createServer = origCreate;
  }

  const apiReq = (method, urlPath, bodyObj = undefined) => new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method; req.url = urlPath;
    req.headers = { host: 'localhost:3000', 'content-type': 'application/json' };
    req.destroy = () => {};
    let status = 200, headers = {};
    const chunks = [];
    const res = {
      writeHead(c, h = {}) { status = c; headers = { ...headers, ...h }; },
      write(ch) { chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(String(ch))); },
      end(ch) {
        if (ch !== undefined) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(String(ch)));
        const rawBuf = Buffer.concat(chunks);
        const text = rawBuf.toString('utf8');
        let json = null;
        if ((headers['Content-Type'] || '').includes('application/json') && text) {
          try { json = JSON.parse(text); } catch (_) {}
        }
        resolve({ status, headers, text, rawBuf, json });
      }
    };
    Promise.resolve(serverHandler(req, res)).catch(reject);
    setImmediate(() => {
      if (bodyObj !== undefined) req.emit('data', Buffer.from(JSON.stringify(bodyObj), 'utf8'));
      req.emit('end');
    });
  });

  const openSSE = (clientId, name, roomCode = null) => {
    const req = new EventEmitter();
    const q = new URLSearchParams({ clientId, name });
    if (roomCode) q.set('room', roomCode);
    req.method = 'GET'; req.url = `/api/stream?${q.toString()}`;
    req.headers = { host: 'localhost:3000', accept: 'text/event-stream' };
    const events = [];
    const listeners = new Map();
    let buf = '';
    const res = {
      writeHead() {},
      write(chunk) {
        buf += String(chunk);
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, idx); buf = buf.slice(idx + 2);
          if (!frame || frame.startsWith(':')) continue;
          let evName = 'message', dataStr = '';
          for (const ln of frame.split('\n')) {
            if (ln.startsWith('event:')) evName = ln.slice(6).trim();
            else if (ln.startsWith('data:')) dataStr += ln.slice(5).trim();
          }
          let parsed = dataStr;
          try { parsed = JSON.parse(dataStr); } catch (_) {}
          events.push({ event: evName, data: parsed });
          for (const fn of (listeners.get(evName) || [])) fn({ data: JSON.stringify(parsed) });
        }
      },
      end() {}
    };
    serverHandler(req, res);
    return {
      events,
      on(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
      close() { req.emit('close'); }
    };
  };

  const closeIdx = mainInlineJs.lastIndexOf('})();');
  const pvpBundle = mainInlineJs.slice(0, closeIdx) + `
    globalThis.__CLIENT__ = {
      STATE, NetworkAdapter, applySplitPreset, enterQuickMatchedRoom,
      joinOnlineRoom, watchOnlineRoom, executeMove, executeAttack, executeSpecial,
      playBloodCard, endTurn, captureStateSnapshot, getReachableTiles,
      getAttackableTargets, canUnitMove, canUnitAttack, isImpassable, showSquadLocked
    };
  })();`;

  const activeClients = [];
  const spawnClient = callsign => {
    const elements = new Map();
    const getEl = id => {
      if (!elements.has(id)) {
        elements.set(id, (id === 'boardCanvas' || id === 'board3dCanvas') ? makeMockCanvas() : makeMockElement(id, id === 'playerNameInput' ? callsign : ''));
      }
      return elements.get(id);
    };
    const store = { fracture_seen_tutorial_v1: '1', fracture_callsign_v1: callsign };
    const streams = [], sseLog = [], pending = new Set();
    class MockES {
      constructor(urlStr) {
        this.closed = false; this._q = [];
        const u = new URL(urlStr, ORIGIN_LOCAL);
        streams.push(this);
        setImmediate(() => {
          if (this.closed) return;
          const raw = openSSE(u.searchParams.get('clientId'), u.searchParams.get('name') || callsign, u.searchParams.get('room') || null);
          this._raw = raw;
          raw.events.forEach(e => sseLog.push(e));
          const origPush = raw.events.push.bind(raw.events);
          raw.events.push = (...it) => { it.forEach(x => sseLog.push(x)); return origPush(...it); };
          for (const [ev, fn] of this._q) {
            raw.on(ev, fn);
            raw.events.filter(x => x.event === ev).forEach(x => fn({ data: JSON.stringify(x.data) }));
          }
        });
      }
      addEventListener(ev, fn) { if (this._raw) this._raw.on(ev, fn); else this._q.push([ev, fn]); }
      close() { this.closed = true; if (this._raw) this._raw.close(); }
    }
    const sandbox = {
      console, Math, Date, JSON, Number, String, Boolean, Array, Object, Set, Map, RegExp, Error, Promise,
      Uint8Array, parseInt, parseFloat, isNaN, encodeURIComponent, decodeURIComponent, URLSearchParams, URL,
      EventSource: MockES,
      fetch: (u, o = {}) => {
        const p = apiReq(o.method || 'GET', u, o.body ? JSON.parse(o.body) : undefined).then(r => ({ ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.json }));
        pending.add(p); p.finally(() => pending.delete(p)); return p;
      },
      performance: { now: () => Date.now() },
      localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } },
      navigator: { maxTouchPoints: 0, clipboard: { writeText: async () => {} } },
      location: { protocol: PROTO_HTTP, search: '', hostname: 'localhost', origin: ORIGIN_LOCAL },
      requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
      setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 1, clearTimeout: () => {},
      Image: class { set src(_) {} }, Event: class { constructor(t) { this.type = t; } },
      document: { documentElement: makeMockElement('html'), body: makeMockElement('body'), activeElement: null, addEventListener() {}, removeEventListener() {}, getElementById: getEl, createElement: t => (t === 'canvas' ? makeMockCanvas() : makeMockElement(t)), querySelector: () => makeMockElement('qs'), querySelectorAll: () => [] },
      window: { innerWidth: 1440, innerHeight: 900, devicePixelRatio: 1, matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {}, removeEventListener() {} }
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(pvpBundle, sandbox);
    sandbox.__CLIENT__.STATE.fastAnim = true;
    const inst = {
      api: sandbox.__CLIENT__,
      sseLog,
      el: getEl,
      async flush() { for (let i = 0; i < 6; i++) { await new Promise(r => setImmediate(r)); if (pending.size) await Promise.all([...pending]); } },
      close() { streams.forEach(s => s.close()); }
    };
    activeClients.push(inst);
    return inst;
  };

  const sig = S => S.units.map(u => `${u.id}:${u.owner}@(${u.r},${u.c})hp=${u.hp}shd=${u.shield}alive=${u.alive}`).join('|');

  try {
    // 1. Static, PWA & Path Traversal Guard
    check((await apiReq('GET', '/')).status === 200, 'GET / serves FRACTURE.html');
    check((await apiReq('GET', '/manifest.webmanifest')).status === 200, 'GET /manifest.webmanifest returns 200');
    check((await apiReq('HEAD', '/')).status === 200, 'HEAD / answers link checkers and uptime monitors');
    check((await apiReq('GET', '/assets/..%2Fserver.js')).status === 403, 'Path traversal blocked with 403');

    // 1a. Player text cannot carry markup, the shared leaderboard has no public reset, the itch.io build may call the API
    const host = openSSE('host-tab', '<i title="x">Host</i>');
    const tagged = await apiReq('POST', '/api/rooms', { hostName: '<b id="x">Al</b>', clientId: 'host-tab' });
    check(!/[<>"]/.test(tagged.json.hostName) && !JSON.stringify(host.events.map(e => e.data)).includes('<'), 'Player names reach other players without markup');
    const named = async hostName => (await apiReq('POST', '/api/rooms', { hostName, clientId: 'host-tab' })).json.hostName;
    check(await named('5h1t Lord') === '**** Lord' && await named('Therapist Nazir') === 'Therapist Nazir', 'Swearing in names is masked, ordinary names stay');
    check((await apiReq('POST', '/api/leaderboard/reset', {})).status === 403, 'Leaderboard reset needs the admin key');
    const preflight = await apiReq('OPTIONS', '/api/rooms');
    check(preflight.status === 204 && preflight.headers['Access-Control-Allow-Headers'] === 'Content-Type' && tagged.headers['Access-Control-Allow-Origin'] === '*', 'API answers cross-origin browsers');
    check(Array.isArray((await apiReq('GET', '/api/portraits')).json.files), 'GET /api/portraits lists portrait files');

    // 1b. A host whose page slept while the friend joined is told about it on reconnect
    host.close();
    await apiReq('POST', `/api/rooms/${tagged.json.code}/join`, { playerName: 'Bo', clientId: 'friend-tab' });
    const hostBack = openSSE('host-tab', 'Al', tagged.json.code);
    check(hostBack.events.some(e => e.event === 'room_joined' && e.data.p2Name === 'Bo'), 'Returning host learns that the friend joined');
    hostBack.close();
    await apiReq('POST', `/api/rooms/${tagged.json.code}/leave`, { clientId: 'host-tab' });
    await apiReq('POST', `/api/rooms/${tagged.json.code}/leave`, { clientId: 'friend-tab' });

    // 1c. The lobby never sends anyone into a room its host has left, while the invite link keeps working
    const lobby = openSSE('lobby-tab', 'Cy');
    const leaver = openSSE('leaver-tab', 'Di');
    const left = (await apiReq('POST', '/api/rooms', { hostName: 'Di', clientId: 'leaver-tab' })).json.code;
    const isOffered = () => lobby.events.filter(e => e.event === 'rooms_update').pop().data.rooms.some(r => r.code === left);
    const offeredWithHost = isOffered();
    leaver.close();
    await new Promise(r => setTimeout(r, 35));
    check(offeredWithHost && !isOffered(), 'Lobby stops offering a room once its host is gone');
    const leaverBack = openSSE('leaver-tab', 'Di', left);
    check(isOffered(), 'Lobby offers the room again when its host returns');
    leaverBack.close();
    await new Promise(r => setTimeout(r, 35));
    const viaLink = await apiReq('POST', `/api/rooms/${left}/join`, { playerName: 'Ed', clientId: 'ed-tab' });
    const watchable = (await apiReq('GET', '/api/rooms')).json.liveMatches;
    check(viaLink.json.playerNum === 2 && !watchable.some(m => m.code === left), 'Invite link works while the host is away, and the empty match is not offered to watch');
    lobby.close();
    await apiReq('POST', `/api/rooms/${left}/leave`, { clientId: 'leaver-tab' });
    await apiReq('POST', `/api/rooms/${left}/leave`, { clientId: 'ed-tab' });

    // 2. 1v1 Quick Match + Spectator Secret Trap Redaction + ELO
    const p1 = spawnClient('Alpha'), p2 = spawnClient('Bravo'), sp = spawnClient('Caster');
    await Promise.all([p1.flush(), p2.flush(), sp.flush()]);
    await p1.api.NetworkAdapter.findQuickMatch('Alpha');
    const qm = await p2.api.NetworkAdapter.findQuickMatch('Bravo');
    if (qm.matched) p2.api.enterQuickMatchedRoom(qm);
    await Promise.all([p1.flush(), p2.flush()]);
    check(qm.matched && p1.api.STATE.roomCode === qm.code, 'Quick Match paired Alpha & Bravo');

    check((await apiReq('POST', `/api/rooms/${qm.code}/squad`, { playerNum: 1, clientId: p2.api.NetworkAdapter.clientId, squad: [{ name: 'X', role: 'vanguard', maxHP: 100 }] })).status === 403, 'Squad seat-spoof rejected (403)');
    await p1.api.NetworkAdapter.submitSquad(qm.code, 1, [{ name: 'A-1', role: 'striker', maxHP: 100 }]);
    await p2.api.NetworkAdapter.submitSquad(qm.code, 2, [{ name: 'B-1', role: 'vanguard', maxHP: 100 }]);
    await Promise.all([p1.flush(), p2.flush()]);

    await sp.api.watchOnlineRoom(qm.code);
    await Promise.all([p1.flush(), p2.flush(), sp.flush()]);
    check(sp.api.STATE.isSpectator && p1.api.STATE.spectatorCount === 1, 'Spectator stream bound without losing room.spectators membership');

    const map1v1 = { 1: p1, 2: p2 };
    const first = p1.api.STATE.activePlayer;
    const other = first === 1 ? 2 : 1;
    check((await apiReq('POST', `/api/rooms/${qm.code}/action`, { type: 'endTurn', clientId: map1v1[other].api.NetworkAdapter.clientId })).status === 409, 'Out-of-turn action rejected (409)');
    check((await apiReq('POST', `/api/rooms/${qm.code}/action`, { type: 'endTurn', clientId: sp.api.NetworkAdapter.clientId })).status === 403, 'Spectator action rejected (403)');

    map1v1[first].api.STATE.hands[first][0] = { id: 'trap_deflect', name: 'Trap: Deflect', cost: 4, target: 'trap', desc: 'Deflect' };
    map1v1[first].api.playBloodCard(0, map1v1[first].api.STATE.units.find(u => u.owner === first));
    await Promise.all([p1.flush(), p2.flush(), sp.flush()]);
    const spFrames = JSON.stringify(sp.sseLog.filter(e => e.event === 'action'));
    check(!spFrames.includes('trap_deflect') && spFrames.includes('trap_secret'), 'Spectator wire stream redacted trap_deflect -> trap_secret');

    // Finish 1v1 & verify ELO + convergence
    const walkD = (S, api, sr, sc, tr, tc) => {
      if (sr === tr && sc === tc) return 0;
      const rows = S.grid.length, cols = S.grid[0].length, seen = new Set([`${sr},${sc}`]), q = [[sr, sc, 0]];
      while (q.length) {
        const [cr, cc, d] = q.shift();
        for (const [dr, dc] of [[1,0],[-1,0],[0,1],[0,-1]]) {
          const nr = cr + dr, nc = cc + dc, k = `${nr},${nc}`;
          if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
          if (nr === tr && nc === tc) return d + 1;
          if (!seen.has(k) && !api.isImpassable(S.grid[nr][nc])) { seen.add(k); q.push([nr, nc, d + 1]); }
        }
      }
      return 99;
    };
    for (let g = 0; g < 50 && !p1.api.STATE.gameOver; g++) {
      const s = p1.api.STATE.activePlayer, cl = map1v1[s], S = cl.api.STATE;
      const u = S.units.find(x => x.alive && x.owner === s), f = S.units.find(x => x.alive && x.owner !== s);
      if (cl.api.canUnitMove(u)) {
        const ts = cl.api.getReachableTiles(u).sort((a, b) => walkD(S, cl.api, a.r, a.c, f.r, f.c) - walkD(S, cl.api, b.r, b.c, f.r, f.c));
        if (ts[0] && walkD(S, cl.api, ts[0].r, ts[0].c, f.r, f.c) < walkD(S, cl.api, u.r, u.c, f.r, f.c)) {
          cl.api.executeMove(u, ts[0].r, ts[0].c);
          await Promise.all([p1.flush(), p2.flush(), sp.flush()]);
        }
      }
      while (!S.gameOver && cl.api.canUnitAttack(u) && cl.api.getAttackableTargets(u).includes(f)) {
        cl.api.executeAttack(u, f);
        await Promise.all([p1.flush(), p2.flush(), sp.flush()]);
      }
      if (!S.gameOver) { cl.api.endTurn(); await Promise.all([p1.flush(), p2.flush(), sp.flush()]); }
    }
    check(p1.api.STATE.gameOver && sig(p1.api.STATE) === sig(p2.api.STATE) && sig(p1.api.STATE) === sig(sp.api.STATE), '1v1 P1, P2, and Spectator converged on identical end state');
    const lb = (await apiReq('GET', '/api/leaderboard')).json.board;
    check(lb.some(r => r.name === 'Alpha' && r.elo !== 1200), 'Official 1v1 ELO updated on server');
    const counted = (await apiReq('GET', '/api/stats')).json;
    check(counted.opened === 3 && counted.activated === 2 && counted.pvp === 2, 'Both 1v1 players counted once, spectator only as a visit');

    // 3. 4-Player FFA Sudden Death + Hard Disconnect & Fresh-Session Reconnect
    const c4 = { 1: spawnClient('C1'), 2: spawnClient('C2'), 3: spawnClient('C3'), 4: spawnClient('C4') };
    const flush4 = () => Promise.all([c4[1].flush(), c4[2].flush(), c4[3].flush(), c4[4].flush()]);
    await flush4();
    const rm4 = await c4[1].api.NetworkAdapter.createRoom('C1', 100, 'crossfire', 4, 'elimination', true);
    for (let s = 2; s <= 4; s++) await c4[s].api.joinOnlineRoom(rm4.code);
    await flush4();
    for (let s = 1; s <= 4; s++) {
      const sq = [{ name: `U${s}`, role: s === 1 ? 'saboteur' : 'vanguard', maxHP: 100 }];
      c4[s].api.STATE.forgeDrafts[s] = sq;
      await c4[s].api.NetworkAdapter.submitSquad(rm4.code, s, sq);
    }
    await flush4();

    // Advance to Turn 8 Sudden Death Ring 1 collapse, plant a mine, then crash & reconnect Seat 3!
    const uSab = c4[1].api.STATE.units.find(u => u.owner === 1);
    while (!c4[1].api.STATE.gameOver && c4[1].api.STATE.collapsedRings < 1) {
      const cur = c4[1].api.STATE.activePlayer;
      if (cur === 1 && c4[1].api.STATE.mines.length === 0 && c4[1].api.STATE.ap >= 2) {
        c4[1].api.executeSpecial(uSab, { r: 1, c: 2 });
        await flush4();
      }
      c4[cur].api.endTurn();
      await flush4();
    }
    check(c4[1].api.STATE.collapsedRings >= 1 && c4[1].api.STATE.mines.length === 1, '4P match reached Turn-8 Sudden Death Ring 1 collapse with active mine');

    c4[3].close();
    await new Promise(r => setTimeout(r, 35));
    await Promise.all([c4[1].flush(), c4[2].flush(), c4[4].flush()]);
    check(c4[1].sseLog.some(e => e.event === 'opponent_left' && e.data.name === 'C3'), 'Hard disconnect emitted opponent_left');

    const recon = spawnClient('C3');
    await recon.flush();
    await recon.api.joinOnlineRoom(rm4.code);
    c4[3] = recon;
    await flush4();
    check(
      c4[3].api.STATE.localPlayerNum === 3 &&
      c4[3].api.STATE.lastSeq === c4[1].api.STATE.lastSeq &&
      c4[3].api.STATE.mines.length === 1 &&
      JSON.stringify(c4[3].api.STATE.grid) === JSON.stringify(c4[1].api.STATE.grid) &&
      sig(c4[3].api.STATE) === sig(c4[1].api.STATE),
      'Fresh reconnecting client restored Seat 3, seq, mines, unit states & Sudden Death Rift grid'
    );

    // 4. The Forge says when a rival is away, so nobody waits for a closed page without knowing
    const ann = spawnClient('Ann'), ben = spawnClient('Ben');
    await Promise.all([ann.flush(), ben.flush()]);
    const duel = await ann.api.NetworkAdapter.createRoom('Ann', 100, 'timberline');
    await ben.api.joinOnlineRoom(duel.code);
    await Promise.all([ann.flush(), ben.flush()]);
    check(!ben.el('forgeRoomInfo').innerHTML.includes('Away'), 'Rival in the room is not called away');
    ben.api.showSquadLocked();
    const before = ben.el('modalBody').textContent;
    await ann.api.NetworkAdapter.submitSquad(duel.code, 1, [{ name: 'A-1', role: 'striker', maxHP: 100 }]);
    ann.close();
    await new Promise(r => setTimeout(r, 35));
    await ben.flush();
    const after = ben.el('modalBody').textContent;
    check(ben.el('forgeRoomInfo').innerHTML.includes('Away') && !before.includes('away') && after.includes('Ann is away'), 'Rival who closed the page is shown as away, in the waiting dialog too');
    await ben.api.NetworkAdapter.submitSquad(duel.code, 2, [{ name: 'B-1', role: 'vanguard', maxHP: 100 }]);
    await ben.flush();
    ann.api.NetworkAdapter.connectStream(duel.code);
    await Promise.all([ann.flush(), ben.flush()]);
    check(ben.api.STATE.units.length === 2 && sig(ann.api.STATE) === sig(ben.api.STATE) && ann.api.STATE.activePlayer === ben.api.STATE.activePlayer, 'Player whose page slept when the match started lands in it on return');

    return { note: '1v1 Quick Match, Spectator Trap Redaction, ELO & 4P Sudden Death Reconnect verified' };
  } finally {
    activeClients.forEach(c => c.close());
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/* ============================================================================
   SUITE 6: ANONYMOUS PLAYER COUNTER (RUN WINDOW, RETENTION & STORAGE)
   ============================================================================ */
async function runStatsSuite(check) {
  const http = require('http');
  const savedEnv = { ...process.env }, realFetch = globalThis.fetch, realError = console.error;
  const dirs = [];
  const freshDir = () => { dirs.push(fs.mkdtempSync(path.join(os.tmpdir(), 'fracture-stats-test-'))); return dirs[dirs.length - 1]; };

  // Loads a fresh copy of server.js (= a restart) and returns a request function
  const boot = env => {
    Object.assign(process.env, { STATS_RUN_START: '2000-01-01', STATS_RUN_END: '2100-01-01' }, env);
    const realCreate = http.createServer;
    let handler = null;
    http.createServer = h => { handler = h; return { listen() {} }; };
    try {
      delete require.cache[require.resolve(SERVER_PATH)];
      require(SERVER_PATH);
    } finally {
      http.createServer = realCreate;
    }
    return (method, url, body) => new Promise(resolve => {
      const req = Object.assign(new EventEmitter(), { method, url, headers: { host: 'localhost' } });
      const res = {
        writeHead(status, headers) { Object.assign(res, { status, headers }); },
        end(text) { resolve({ status: res.status, headers: res.headers, json: JSON.parse(text) }); }
      };
      handler(req, res);
      setImmediate(() => { if (body) req.emit('data', JSON.stringify(body)); req.emit('end'); });
    });
  };
  const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const ping = (api, n, extra) => api('POST', '/api/ping', { id: id(n), src: 'Reddit_Tactics', ev: 'open', ...extra });
  const stats = async api => (await api('GET', '/api/stats')).json;

  try {
    // 1. Outside the run nothing scores, but the wiring is visible
    let api = boot({ DATA_DIR: freshDir(), STATS_RUN_START: '2099-01-01' });
    await ping(api, 1, { ev: 'done', mode: 'ai', visit: 1 });
    let s = await stats(api);
    check(s.activated === 0 && s.opened === 0 && s.outsideRun === 1, 'Pings outside the run window never score');

    // 2. Activation and retention rules
    const dir = freshDir();
    api = boot({ DATA_DIR: dir });
    const first = await ping(api, 1);
    check(first.status === 200 && first.headers['Access-Control-Allow-Origin'] === '*', 'Ping accepted and readable from the itch.io build');
    check((await stats(api)).activated === 0, 'Opening the page is not an activation');
    await ping(api, 1, { ev: 'done', mode: 'tutorial', visit: 1 });
    await ping(api, 1, { ev: 'done', mode: 'ai', visit: 1 });
    s = await stats(api);
    check(s.activated === 1 && s.retained === 0, 'Finishing twice in one visit is one activation and no repeat');
    await ping(api, 1, { ev: 'done', mode: 'ai', visit: 2 });
    await ping(api, 2, { ev: 'done', mode: 'online', visit: 1, src: 'invite' });
    await ping(api, 3, { ev: 'done', mode: 'hotseat', visit: 1 });
    s = await stats(api);
    check(s.activated === 2 && s.repeat === 1 && s.pvp === 1 && s.retained === 2, 'Later visit and online match both count as retained, hotseat does not count');
    check(s.bySource['reddit-tactics'].opened === 2 && s.bySource['reddit-tactics'].activated === 1 && s.bySource.invite.activated === 1, 'Activations are split by source');
    check((await api('POST', '/api/ping', { id: '../../etc', ev: 'done', mode: 'ai' })).status === 400, 'Malformed player id rejected (400)');
    check((await stats(boot({ DATA_DIR: dir }))).activated === 2 && !s.durable, 'Local file survives a restart but is not reported as durable');

    // 3. Upstash storage: survives a wiped disk, and an outage loses nothing
    const hash = new Map();
    let storeUp = true, lagMs = 0, writes = 0;
    globalThis.fetch = async (url, opts) => {
      if (!storeUp) throw new Error('store down');
      check(url === 'https://store.test/pipeline' && opts.headers.Authorization === 'Bearer t0ken', 'Store called with its URL and token');
      const wait = lagMs;
      lagMs = 0; // only the first call is slow, so an unqueued later write would overtake it
      if (wait) await new Promise(r => setTimeout(r, wait));
      writes += 1;
      const out = JSON.parse(opts.body).map(([cmd, key, field, value]) => {
        if (cmd === 'HGETALL') return { result: [...hash].flatMap(([k, v]) => (k.startsWith(`${key}|`) ? [k.slice(key.length + 1), v] : [])) };
        if (cmd === 'HDEL') hash.delete(`${key}|${field}`);
        else hash.set(`${key}|${field}`, value);
        return { result: 1 };
      });
      return { ok: true, status: 200, json: async () => out };
    };
    console.error = () => {};
    const cloud = { UPSTASH_REDIS_REST_URL: 'https://store.test/', UPSTASH_REDIS_REST_TOKEN: 't0ken' };
    api = boot({ DATA_DIR: freshDir(), ...cloud });
    await stats(api);
    lagMs = 15;
    await Promise.all([ping(api, 1), ping(api, 1, { ev: 'done', mode: 'ai', visit: 1 })]); // both land at once after a cold start
    check((await stats(boot({ DATA_DIR: freshDir(), ...cloud }))).activated === 1, 'A slow first write never overwrites the finish that followed it');
    writes = 0;
    await ping(api, 1);
    check(writes === 0, 'A player whose record did not change is not written again');
    storeUp = false;
    const lost = await ping(api, 2, { ev: 'done', mode: 'ai', visit: 1 });
    check(lost.status === 503 && lost.json.retry === true, 'Storage outage tells the browser to retry');
    const down = await stats(boot({ DATA_DIR: freshDir(), ...cloud }));
    check(down.storageOk === false && down.durable === false, 'Stats admit when storage cannot be read');
    storeUp = true;
    await ping(api, 2, { ev: 'done', mode: 'ai', visit: 1 });
    s = await stats(boot({ DATA_DIR: freshDir(), ...cloud }));
    check(s.durable === true && s.activated === 2, 'Counts survive a wiped disk, including the retried one');

    // 4. An invite link outlives a sleep of the free server, which forgets everything it holds in memory
    const settle = () => new Promise(r => setTimeout(r, 5));
    const restart = async () => { await settle(); const next = boot({ DATA_DIR: freshDir(), ...cloud }); await settle(); return next; };
    const keptRooms = () => [...hash.keys()].filter(k => k.startsWith('fracture:rooms|')).length;
    const squad = [{ name: 'A', role: 'vanguard', maxHP: 100 }];
    api = await restart();
    const { code } = (await api('POST', '/api/rooms', { hostName: 'Dana', clientId: 'dana', poolHP: 100, mapId: 'citadel' })).json;
    api = await restart();
    const sam = (await api('POST', `/api/rooms/${code}/join`, { playerName: 'Sam', clientId: 'sam' })).json;
    check(sam.playerNum === 2 && sam.playerNames?.[1] === 'Dana' && sam.mapId === 'citadel' && sam.allJoined, 'Friend gets into the match although the server slept in between');
    await api('POST', `/api/rooms/${code}/squad`, { playerNum: 2, clientId: 'sam', squad });
    api = await restart();
    const dana = (await api('POST', `/api/rooms/${code}/join`, { playerName: 'Dana', clientId: 'dana' })).json;
    check(dana.playerNum === 1 && dana.status === 'drafting' && String(dana.readySeats) === '2', 'Host returns after another sleep and finds the friend with a locked squad');
    check((await api('POST', `/api/rooms/${code}/squad`, { playerNum: 1, clientId: 'dana', squad })).json.bothReady === true, 'Match starts once the host locks in');
    await settle();
    check(keptRooms() === 0, 'A running match is no longer kept as an open invite');
    const left = (await api('POST', '/api/rooms', { hostName: 'Dana', clientId: 'dana' })).json.code;
    await api('POST', `/api/rooms/${left}/leave`, { clientId: 'dana' });
    await settle();
    check(keptRooms() === 0, 'A room its host has closed on purpose is forgotten');
    const sent = Date.now() - 5 * 3600000;
    hash.set('fracture:rooms|LATE', JSON.stringify({ code: 'LATE', poolHP: 100, maxPlayers: 2, status: 'drafting', players: { 1: { name: 'Dana', clientId: 'dana' }, 2: { name: 'Sam', clientId: 'sam' } }, squads: { 1: squad }, createdAt: sent }));
    api = await restart();
    await api('POST', '/api/rooms/LATE/squad', { playerNum: 2, clientId: 'sam', squad });
    check((await api('POST', '/api/rooms/LATE/join', { playerName: 'Sam', clientId: 'sam' })).json.status === 'battle', 'Match is not thrown away when it starts hours after the invite');
    hash.set('fracture:rooms|OLD2', JSON.stringify({ code: 'OLD2', status: 'waiting', players: { 1: { name: 'Dana', clientId: 'dana' } }, squads: {}, createdAt: Date.now() - 25 * 3600000 }));
    api = await restart();
    await settle();
    check((await api('POST', '/api/rooms/OLD2/join', { playerName: 'Sam', clientId: 'sam' })).status === 404 && keptRooms() === 0, 'Invites end after a day');
    storeUp = false;
    api = await restart();
    check((await api('POST', '/api/rooms', { hostName: 'Dana', clientId: 'dana' })).status === 200, 'Rooms still work while the store is down');

    return { note: 'Run window, activation, repeat/PvP, sources, restart, outage & retry verified' };
  } finally {
    globalThis.fetch = realFetch;
    console.error = realError;
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
    dirs.forEach(d => fs.rmSync(d, { recursive: true, force: true }));
  }
}

/* ============================================================================
   ORCHESTRATOR
   ============================================================================ */
const SUITES = [
  { id: 'ui', label: 'UI, PWA, Haptics, Recap, Stepper & Zero-IP', fn: runUiSuite },
  { id: 'ai', label: '1v1 Recruit & Tactician AI (Timberline)', fn: runAiSuite },
  { id: 'warlord', label: '1v1 Warlord & Conduit Control (4 Arenas)', fn: runWarlordSuite },
  { id: 'ffa', label: '3P & 4P Crossfire Arena (8x8) FFA + SD', fn: runFfaSuite },
  { id: 'pvp', label: 'Online PvP Server, Spectator & Reconnect', fn: runPvpSuite },
  { id: 'stats', label: 'Anonymous Player Counter & Storage', fn: runStatsSuite }
];

async function main() {
  const selected = suiteArg === 'all' ? SUITES : SUITES.filter(s => s.id === suiteArg);
  if (!selected.length) {
    console.error(`Unknown suite "${suiteArg}". Choose: all | ui | ai | warlord | ffa | pvp | stats`);
    process.exit(1);
  }

  console.log(`\n========================================================================`);
  console.log(`  FRACTURE v5.1 — Unified Verification Suite (${fullMode ? 'FULL BURN-IN' : 'STANDARD'})`);
  console.log(`========================================================================`);

  const t0 = Date.now();
  let totalChecks = 0;
  let failed = 0;

  for (const s of selected) {
    let suiteChecks = 0;
    const sStart = Date.now();
    const check = (cond, msg) => {
      suiteChecks++;
      totalChecks++;
      assert(cond, `[${s.id}] ${msg}`);
    };
    try {
      const res = await s.fn(check);
      const ms = Date.now() - sStart;
      console.log(`  [PASS] ${s.label.padEnd(42)} ${String(suiteChecks).padStart(3)} checks  (${ms}ms)`);
      if (res && res.note) console.log(`         └─ ${res.note}`);
    } catch (err) {
      failed++;
      const ms = Date.now() - sStart;
      console.error(`  [FAIL] ${s.label.padEnd(42)} (${ms}ms)\n         └─ ${err.message}`);
    }
  }

  const totalMs = Date.now() - t0;
  console.log(`------------------------------------------------------------------------`);
  if (failed === 0) {
    console.log(`  ALL ${selected.length}/${selected.length} SUITES PASSED · ${totalChecks} assertions verified in ${(totalMs / 1000).toFixed(2)}s\n`);
    process.exit(0);
  } else {
    console.error(`  ${failed} SUITE(S) FAILED out of ${selected.length}\n`);
    process.exit(1);
  }
}

main();
