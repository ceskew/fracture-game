#!/usr/bin/env node
'use strict';

/**
 * FRACTURE — Zero-Dependency Real-Time Multiplayer, ELO Leaderboard & Chat Server
 * Run: node server.js   (or double-click "Start FRACTURE Server.command")
 * Deploy anywhere Node 18+ runs (Render, Railway, Fly.io, VPS) with PORT env var.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const PORT = Number(process.env.PORT) || 3000;
const DIR = __dirname;
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : DIR;
const HTML_PATH = path.join(DIR, 'FRACTURE.html');
const LB_PATH = path.join(DATA_DIR, 'leaderboard.json');

/* ============================================================================
   1. PERSISTENT ELO LEADERBOARD
   ============================================================================ */
const DEFAULT_LEADERBOARD = [
  { name: 'AI: The Monolith', elo: 1240, wins: 4, losses: 2, style: 'Titan' },
  { name: 'AI: Combined Arms', elo: 1215, wins: 3, losses: 2, style: 'Triad' },
  { name: 'AI: The Hive', elo: 1185, wins: 2, losses: 3, style: 'Swarm' }
];

function loadLeaderboard() {
  try {
    if (fs.existsSync(LB_PATH)) {
      const data = JSON.parse(fs.readFileSync(LB_PATH, 'utf8'));
      if (Array.isArray(data)) return data;
    }
  } catch (err) {
    console.error('Failed to read leaderboard.json:', err.message);
  }
  return DEFAULT_LEADERBOARD.map(r => ({ ...r }));
}

function saveLeaderboard(board) {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(LB_PATH, JSON.stringify(board, null, 2), 'utf8');
  } catch (err) {
    console.error('Failed to write leaderboard.json:', err.message);
  }
}

let leaderboard = loadLeaderboard();

function recordMatchResult(winnerName, loserName, winnerStyle, loserStyle) {
  const findOrCreate = (name, style) => {
    let row = leaderboard.find(r => r.name.toLowerCase() === name.toLowerCase());
    if (!row) {
      row = { name, elo: 1200, wins: 0, losses: 0, style: style || 'Custom' };
      leaderboard.push(row);
    }
    if (style) row.style = style;
    return row;
  };
  const w = findOrCreate(winnerName, winnerStyle);
  const l = findOrCreate(loserName, loserStyle);
  const K = 32;
  const expW = 1 / (1 + Math.pow(10, (l.elo - w.elo) / 400));
  const delta = Math.round(K * (1 - expW));
  w.elo += delta;
  w.wins += 1;
  l.elo = Math.max(800, l.elo - delta);
  l.losses += 1;
  leaderboard.sort((a, b) => b.elo - a.elo);
  saveLeaderboard(leaderboard);
  broadcastAll('leaderboard_update', { board: leaderboard });
  return { delta, board: leaderboard };
}

/* ============================================================================
   1B. ANONYMOUS PLAYER COUNTER (POST /api/ping, public GET /api/stats)
   Counts browsers by a random ID each one makes up. No names, IPs or cookies stored.
   Render's free plan wipes local files whenever the service sleeps, so set
   UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN there to keep the count.
   ============================================================================ */
const RUN_START = Date.parse(process.env.STATS_RUN_START || '2027-01-01T00:00:00-07:00');
const RUN_END = Date.parse(process.env.STATS_RUN_END || '2027-04-01T00:00:00-07:00');
const STATS_PATH = path.join(DATA_DIR, 'stats.json');
const STATS_KEY = 'fracture:players:2027q1';
const REDIS_URL = (process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/$/, '');
const REDIS_TOKEN = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const COUNTED_MODES = new Set(['tutorial', 'ai', 'online']);
const NEW_PLAYERS_PER_IP = 60;

const playerLog = new Map();  // id -> { src, o: first open, a: first finish, av: visit of that finish, m: its mode, r: finished again on a later visit, pvp: finished online }
const storedText = new Map(); // id -> JSON text last written, so unchanged or failed writes are easy to tell apart
const newPerIp = new Map();
let outsideRun = 0;           // pings before/after the run: proves the wiring without touching the score
let statsReady = null;
let lastSave = Promise.resolve();

async function redis(commands) {
  const res = await fetch(`${REDIS_URL}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${REDIS_TOKEN}` },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(5000)
  });
  const out = await res.json();
  const bad = Array.isArray(out) ? out.find(r => r.error) : out;
  if (!res.ok || bad) throw new Error(bad?.error || `HTTP ${res.status}`);
  return out.map(r => r.result);
}

function loadStats() {
  if (!statsReady) {
    statsReady = (async () => {
      if (REDIS_URL && REDIS_TOKEN) {
        // The write proves the token is not read-only before anything relies on it.
        const [, flat] = await redis([['HSET', `${STATS_KEY}:meta`, 'lastBoot', new Date().toISOString()], ['HGETALL', STATS_KEY]]);
        for (let i = 0; i < flat.length; i += 2) storedText.set(flat[i], flat[i + 1]);
      } else if (fs.existsSync(STATS_PATH)) {
        for (const [id, p] of Object.entries(JSON.parse(fs.readFileSync(STATS_PATH, 'utf8')))) storedText.set(id, JSON.stringify(p));
      }
      for (const [id, text] of storedText) playerLog.set(id, JSON.parse(text));
    })().catch(err => {
      statsReady = null; // try again on the next request
      console.error('Player counter storage failed:', err.message);
      throw err;
    });
  }
  return statsReady;
}

// One write at a time: a player's "open" and "done" often land together after a cold start.
function savePlayer(id) {
  lastSave = lastSave.catch(() => {}).then(async () => {
    const text = JSON.stringify(playerLog.get(id));
    if (storedText.get(id) === text) return;
    if (REDIS_URL && REDIS_TOKEN) {
      await redis([['HSET', STATS_KEY, id, text]]);
    } else {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(STATS_PATH, JSON.stringify(Object.fromEntries(playerLog)), 'utf8');
    }
    storedText.set(id, text);
  });
  return lastSave;
}

async function recordPing({ id, ev, mode, visit, src }, ip) {
  if (!/^[0-9a-f-]{36}$/.test(String(id))) return [400, { error: 'Bad player id' }];
  const now = Date.now();
  if (now < RUN_START || now >= RUN_END) {
    outsideRun += 1;
    return [200, { ok: true, counted: false }];
  }
  try {
    await loadStats();
    let p = playerLog.get(id);
    if (!p) {
      newPerIp.set(ip, (newPerIp.get(ip) || 0) + 1);
      if (newPerIp.get(ip) > NEW_PLAYERS_PER_IP) return [429, { error: 'Too many new players from one address' }];
      p = { src: String(src || 'direct').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24), o: now };
      playerLog.set(id, p);
    }
    if (ev === 'done' && COUNTED_MODES.has(mode)) {
      const v = Number(visit) || 1;
      if (!p.a) Object.assign(p, { a: now, av: v, m: mode });
      else if (v > p.av) p.r = 1;
      if (mode === 'online') p.pvp = 1;
    }
    await savePlayer(id);
    return [200, { ok: true, counted: true }];
  } catch (_) {
    return [503, { retry: true }]; // the browser keeps the ping and sends it again later
  }
}

function statsSummary(storageOk) {
  const out = {
    activated: 0, goal: 250,
    retained: 0, retainedGoal: 60, repeat: 0, pvp: 0,
    opened: playerLog.size,
    bySource: Object.create(null), byMode: Object.create(null), byDay: Object.create(null),
    durable: Boolean(storageOk && REDIS_URL && REDIS_TOKEN), storageOk, outsideRun,
    runStart: new Date(RUN_START).toISOString(), runEnd: new Date(RUN_END).toISOString(), asOf: new Date().toISOString()
  };
  for (const p of playerLog.values()) {
    const s = out.bySource[p.src] || (out.bySource[p.src] = { opened: 0, activated: 0, retained: 0 });
    s.opened += 1;
    if (!p.a) continue;
    out.activated += 1;
    s.activated += 1;
    out.byMode[p.m] = (out.byMode[p.m] || 0) + 1;
    const day = new Date(p.a - 7 * 3600000).toISOString().slice(0, 10); // Phoenix day
    out.byDay[day] = (out.byDay[day] || 0) + 1;
    if (p.r) out.repeat += 1;
    if (p.pvp) out.pvp += 1;
    if (p.r || p.pvp) { out.retained += 1; s.retained += 1; }
  }
  return out;
}

/* ============================================================================
   2. ROOMS, CHAT & SSE CLIENT REGISTRY
   ============================================================================ */
const rooms = new Map(); // code -> { code, poolHP, status, players: {1, 2}, squads: {1, 2}, chat: [], createdAt }
const globalChat = [];   // last 40 lobby chat messages
const clients = new Map(); // clientId -> { res, roomCode, name }
const inviteCooldowns = new Map(); // "fromId->toId" -> timestamp
const matchQueue = []; // [{ clientId, name, joinedAt }]
const QUICK_MATCH_MAPS = ['timberline', 'citadel', 'caldera', 'sanctuary'];

/* Render's free plan forgets everything in memory after 15 quiet minutes, which used to kill invite links before a
   friend opened them. Rooms that still wait for players are therefore kept in the counter's database for a day. */
const ROOMS_KEY = 'fracture:rooms';
const INVITE_LIFETIME = 24 * 3600000;
const MAX_KEPT_ROOMS = 500;
const keptRooms = new Map(); // code -> JSON text last written
let lastRoomSave = Promise.resolve();

function isOpenRoom(room) {
  return Boolean(room) && (room.status === 'waiting' || room.status === 'drafting');
}

// Call after any change to a room. Play never waits for the database, and goes on without it.
function keepRoom(code) {
  if (!REDIS_URL || !REDIS_TOKEN) return;
  const room = rooms.get(code);
  const text = isOpenRoom(room) ? JSON.stringify({ ...room, spectators: undefined, chat: [] }) : undefined;
  if (keptRooms.get(code) === text || (text && !keptRooms.has(code) && keptRooms.size >= MAX_KEPT_ROOMS)) return;
  if (text) keptRooms.set(code, text); else keptRooms.delete(code);
  lastRoomSave = lastRoomSave
    .then(() => redis([text ? ['HSET', ROOMS_KEY, code, text] : ['HDEL', ROOMS_KEY, code]]))
    .catch(err => console.error('Room storage failed:', err.message));
}

async function restoreRooms() {
  const [flat] = await redis([['HGETALL', ROOMS_KEY]]);
  for (let i = 0; i < flat.length; i += 2) {
    const [code, text] = [flat[i], flat[i + 1]];
    const room = JSON.parse(text);
    keptRooms.set(code, text);
    if (Date.now() - room.createdAt < INVITE_LIFETIME) rooms.set(code, { ...room, spectators: new Set() });
    else keepRoom(code);
  }
}

function pruneMatchQueue() {
  let changed = false;
  for (let i = matchQueue.length - 1; i >= 0; i--) {
    const entry = matchQueue[i];
    const c = clients.get(entry.clientId);
    if (!c || c.roomCode) {
      matchQueue.splice(i, 1);
      changed = true;
    }
  }
  return changed;
}

function broadcastQueue() {
  pruneMatchQueue();
  broadcastAll('queue_update', { count: matchQueue.length });
}

function removeFromQueue(clientId) {
  if (!clientId) return false;
  const idx = matchQueue.findIndex(e => e.clientId === clientId);
  if (idx !== -1) {
    matchQueue.splice(idx, 1);
    broadcastQueue();
    return true;
  }
  return false;
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(code) ? generateRoomCode() : code;
}

function sendSSE(res, event, payload) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  } catch (_) {}
}

function broadcastAll(event, payload) {
  for (const c of clients.values()) {
    sendSSE(c.res, event, payload);
  }
}

function sanitizeSnapshotForSpectator(snap) {
  if (!snap) return null;
  const safeTraps = {};
  if (snap.traps) {
    for (const [owner, list] of Object.entries(snap.traps)) {
      safeTraps[owner] = Array.isArray(list) ? list.map(() => ({ id: 'secret', name: 'Secret Trap' })) : [];
    }
  }
  return {
    ...snap,
    hands: {},
    decks: {},
    traps: safeTraps
  };
}

function broadcastRoom(roomCode, event, payload, excludeClientId = null) {
  const room = rooms.get(roomCode);
  for (const [id, c] of clients.entries()) {
    if (c.roomCode === roomCode && id !== excludeClientId) {
      const isSpec = Boolean(room && room.spectators && room.spectators.has(id));
      if (isSpec && event === 'action' && payload) {
        const specPayload = { ...payload };
        if (specPayload.type === 'card' && String(specPayload.cardId || '').startsWith('trap_')) {
          specPayload.cardId = 'trap_secret';
        }
        if (specPayload.snapshot) {
          specPayload.snapshot = sanitizeSnapshotForSpectator(specPayload.snapshot);
        }
        sendSSE(c.res, event, specPayload);
      } else {
        sendSSE(c.res, event, payload);
      }
    }
  }
}

function getRoomPlayerNames(room) {
  const names = {};
  for (let i = 1; i <= (room.maxPlayers || 2); i++) {
    if (room.players[i]) names[i] = room.players[i].name;
  }
  return names;
}

function roomJoinedPayload(room) {
  const playerNames = getRoomPlayerNames(room);
  return {
    code: room.code,
    poolHP: room.poolHP,
    mapId: room.mapId,
    winMode: room.winMode || 'elimination',
    suddenDeath: Boolean(room.suddenDeath),
    maxPlayers: room.maxPlayers || 2,
    playerNames,
    p1Name: playerNames[1] || 'Player 1',
    p2Name: playerNames[2] || 'Player 2',
    readySeats: Object.keys(room.squads).map(Number)
  };
}

function getOnlinePlayersSummary() {
  const list = [];
  for (const [id, c] of clients.entries()) {
    const room = c.roomCode ? rooms.get(c.roomCode) : null;
    const joined = room ? Object.values(room.players).filter(Boolean).length : 0;
    const maxP = room ? (room.maxPlayers || 2) : 2;
    const isSpec = Boolean(room && room.spectators && room.spectators.has(id));
    const status = room
      ? (isSpec ? `Watching ${c.roomCode}` : (room.status === 'waiting' ? `Hosting ${c.roomCode} (${joined}/${maxP})` : `In Match ${c.roomCode}`))
      : 'In Lobby';
    list.push({
      id,
      name: c.name || 'Commander',
      status,
      roomCode: c.roomCode || null,
      joinable: Boolean(room && room.status === 'waiting' && !isSpec),
      watchable: Boolean(room && (room.status === 'battle' || room.status === 'drafting')),
      invitable: !room
    });
  }
  return list;
}

function broadcastPresence() {
  broadcastAll('presence_update', {
    playersOnline: clients.size,
    onlinePlayers: getOnlinePlayersSummary()
  });
}

// A closed tab leaves its room behind. The invite link keeps working, but the lobby must not send anyone into an empty room.
function hasPlayerOnline(room) {
  return Object.values(room.players).some(p => p && clients.get(p.clientId)?.roomCode === room.code);
}

function getOpenRoomsSummary() {
  const list = [];
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    // Expire stale matches after 2 hours, open invites after a day
    if (now - room.createdAt > (isOpenRoom(room) ? INVITE_LIFETIME : 7200000)) {
      rooms.delete(code);
      keepRoom(code);
      continue;
    }
    if (room.status === 'waiting' && hasPlayerOnline(room)) {
      const joinedCount = Object.values(room.players).filter(Boolean).length;
      const firstSeated = room.players[1] || Object.values(room.players).find(Boolean);
      list.push({
        code,
        hostName: firstSeated?.name || 'Host',
        poolHP: room.poolHP,
        winMode: room.winMode || 'elimination',
        suddenDeath: Boolean(room.suddenDeath),
        maxPlayers: room.maxPlayers || 2,
        joinedCount
      });
    }
  }
  return list;
}

function getLiveMatchesSummary() {
  const list = [];
  for (const [code, room] of rooms.entries()) {
    if ((room.status === 'battle' || room.status === 'drafting') && hasPlayerOnline(room)) {
      list.push({
        code,
        status: room.status,
        poolHP: room.poolHP,
        mapId: room.mapId,
        winMode: room.winMode || 'elimination',
        suddenDeath: Boolean(room.suddenDeath),
        maxPlayers: room.maxPlayers || 2,
        playerNames: getRoomPlayerNames(room),
        turn: room.state?.turn || 1,
        spectators: room.spectators ? room.spectators.size : 0
      });
    }
  }
  return list;
}

/* ============================================================================
   3. HTTP REQUEST HELPERS
   ============================================================================ */
// The client builds much of its UI as HTML, so names, chat and match data from players
// are swapped to look-alike characters here, at the one place all of it comes in.
function plainText(value) {
  return typeof value === 'string' ? value.replace(/</g, '‹').replace(/>/g, '›').replace(/"/g, '”') : value;
}

// Slurs and hard swearing in names and chat turn into asterisks. The lists are rot13, so this file doesn't spell them out.
const rot13 = text => text.replace(/[a-z]/g, c => String.fromCharCode((c.charCodeAt(0) - 84) % 26 + 97));
const MASKED_WORDS = new RegExp(`${rot13('avttre|avttn|snttbg|shpx|ovgpu|juber|uvgyre|genaal|chffl')}|(?<![a-z])(?:${rot13('phag|fuvg|fyhg|encvfg|encr|cbea|cravf|crqb|ergneq')}|${rot13('anmv')}s?(?![a-z]))`, 'g');
const LOOKALIKES = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '!': 'i' };

// A name or chat line as other players may see it
function publicText(value, fallback, maxLength) {
  let text = String(value || fallback);
  const plain = text.replace(/[A-Z]/g, c => c.toLowerCase()).replace(/[013457@$!]/g, c => LOOKALIKES[c]);
  for (const hit of plain.matchAll(MASKED_WORDS)) text = text.slice(0, hit.index) + '*'.repeat(hit[0].length) + text.slice(hit.index + hit[0].length);
  return text.trim().slice(0, maxLength) || fallback;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 1e6) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw, (_, value) => plainText(value)) : {});
      } catch (e) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function json(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(JSON.stringify(data));
}

/* ============================================================================
   4. HTTP SERVER & API ROUTES
   ============================================================================ */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  if (req.method === 'HEAD' && pathname !== '/api/stream') req.method = 'GET'; // link checkers and uptime monitors; Node leaves the body out

  // Handle favicon requests cleanly without 404
  if (req.method === 'GET' && pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Serve FRACTURE.html
  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html' || pathname === '/FRACTURE.html')) {
    try {
      const html = fs.readFileSync(HTML_PATH, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Could not read FRACTURE.html: ' + err.message);
    }
    return;
  }

  // Serve PWA Web App Manifest, Service Worker, and root iOS Apple Touch Icons
  if (req.method === 'GET' && (pathname === '/manifest.webmanifest' || pathname === '/manifest.json')) {
    try {
      const mf = fs.readFileSync(path.join(DIR, 'manifest.webmanifest'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(mf);
    } catch (_) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Manifest not found');
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/sw.js') {
    try {
      const sw = fs.readFileSync(path.join(DIR, 'sw.js'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(sw);
    } catch (_) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Service worker not found');
    }
    return;
  }

  if (req.method === 'GET' && /^\/apple-touch-icon(-precomposed|-\d+x\d+)?\.png$/i.test(pathname)) {
    try {
      const iconBuf = fs.readFileSync(path.join(DIR, 'assets', 'icons', 'apple-touch-icon.png'));
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600' });
      res.end(iconBuf);
    } catch (_) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Icon not found');
    }
    return;
  }

  if (req.method === 'GET' && (pathname === '/favicon.ico' || pathname === '/favicon.png')) {
    try {
      const favBuf = fs.readFileSync(path.join(DIR, 'assets', 'icons', 'favicon-32.png'));
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600' });
      res.end(favBuf);
    } catch (_) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Favicon not found');
    }
    return;
  }

  // Serve static artwork, textures, audio & vendor scripts from /assets/*
  if (req.method === 'GET' && pathname.startsWith('/assets/')) {
    const assetsRoot = path.join(DIR, 'assets');
    let relPath = '';
    try {
      relPath = decodeURIComponent(pathname.slice('/assets/'.length));
    } catch (_) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Bad asset path');
      return;
    }
    const resolved = path.resolve(assetsRoot, relPath);
    if (!resolved.startsWith(assetsRoot + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }
    try {
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Asset not found');
        return;
      }
      const ext = path.extname(resolved).toLowerCase();
      const mimeMap = {
        '.png': 'image/png',
        '.webp': 'image/webp',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.svg': 'image/svg+xml',
        '.js': 'application/javascript; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.mp3': 'audio/mpeg',
        '.ogg': 'audio/ogg',
        '.wav': 'audio/wav',
        '.glb': 'model/gltf-binary'
      };
      const data = fs.readFileSync(resolved);
      res.writeHead(200, {
        'Content-Type': mimeMap[ext] || 'application/octet-stream',
        'Cache-Control': 'public, max-age=3600'
      });
      res.end(data);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Could not read asset');
    }
    return;
  }

  // Browsers ask first before the itch.io build may POST JSON here
  if (req.method === 'OPTIONS' && pathname.startsWith('/api/')) {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400'
    });
    res.end();
    return;
  }

  // Which painted portraits exist, so browsers don't request 45 guessed file names on every visit
  if (req.method === 'GET' && pathname === '/api/portraits') {
    let files = [];
    try { files = fs.readdirSync(path.join(DIR, 'assets', 'portraits')); } catch (_) {}
    return json(res, 200, { files });
  }

  // Health check
  if (req.method === 'GET' && pathname === '/api/health') {
    const lip = getLocalIP();
    const lanUrl = lip && lip !== 'localhost' ? `http://${lip}:${PORT}` : null;
    return json(res, 200, { ok: true, playersOnline: clients.size, activeRooms: rooms.size, lanUrl });
  }

  // SSE Real-Time Event Stream
  if (req.method === 'GET' && pathname === '/api/stream') {
    const clientId = url.searchParams.get('clientId') || crypto.randomBytes(8).toString('hex');
    const roomCode = (url.searchParams.get('room') || '').toUpperCase() || null;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*'
    });
    res.write(': connected\n\n');

    const cleanName = publicText(plainText(url.searchParams.get('name')), 'Commander', 18);
    const prevClient = clients.get(clientId);
    if (prevClient && prevClient.roomCode && prevClient.roomCode !== roomCode && rooms.has(prevClient.roomCode)) {
      const oldRoom = rooms.get(prevClient.roomCode);
      if (oldRoom.spectators && oldRoom.spectators.delete(clientId)) {
        broadcastRoom(prevClient.roomCode, 'spectator_update', { count: oldRoom.spectators.size });
      }
    }
    clients.set(clientId, { res, roomCode, name: cleanName });
    pruneMatchQueue();
    const lip = getLocalIP();
    const lanUrl = lip && lip !== 'localhost' ? `http://${lip}:${PORT}` : null;
    sendSSE(res, 'hello', {
      clientId,
      lanUrl,
      playersOnline: clients.size,
      onlinePlayers: getOnlinePlayersSummary(),
      rooms: getOpenRoomsSummary(),
      liveMatches: getLiveMatchesSummary(),
      queueCount: matchQueue.length,
      leaderboard,
      globalChat
    });
    if (roomCode && rooms.has(roomCode)) {
      const rm = rooms.get(roomCode);
      const isSpec = Boolean(rm.spectators && rm.spectators.has(clientId));
      if (rm.status === 'battle' || rm.status === 'finished') {
        sendSSE(res, 'room_sync', {
          code: roomCode,
          seq: rm.seq || 0,
          activePlayer: rm.activePlayer,
          snapshot: isSpec ? sanitizeSnapshotForSpectator(rm.state) : rm.state
        });
      } else if (rm.status === 'drafting' && !isSpec && Object.values(rm.players).some(p => p && p.clientId === clientId)) {
        // Their friend joined while this player's page was in the background, so they missed the announcement
        sendSSE(res, 'room_joined', roomJoinedPayload(rm));
      }
      broadcastAll('rooms_update', { rooms: getOpenRoomsSummary(), liveMatches: getLiveMatchesSummary() });
    }
    broadcastPresence();

    const keepAlive = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (_) {}
    }, 20000);

    req.on('close', () => {
      clearInterval(keepAlive);
      const entry = clients.get(clientId);
      if (entry && entry.res !== res) return;
      clients.delete(clientId);
      removeFromQueue(clientId);
      if (entry && entry.roomCode) {
        const dropRoomCode = entry.roomCode;
        const dropName = entry.name;
        const graceMs = Number(process.env.DISCONNECT_GRACE_MS ?? 400);
        const t = setTimeout(() => {
          const rebound = clients.get(clientId);
          if (rebound && rebound.roomCode === dropRoomCode) return;
          const room = rooms.get(dropRoomCode);
          if (room) {
            if (room.spectators && room.spectators.delete(clientId)) {
              broadcastRoom(dropRoomCode, 'spectator_update', { count: room.spectators.size });
            } else if (Object.values(room.players).some(p => p && p.clientId === clientId)) {
              broadcastRoom(dropRoomCode, 'opponent_left', {
                name: dropName,
                playerNames: getRoomPlayerNames(room),
                readySeats: Object.keys(room.squads).map(Number)
              }, clientId);
            }
            broadcastAll('rooms_update', { rooms: getOpenRoomsSummary(), liveMatches: getLiveMatchesSummary() });
          }
          broadcastPresence();
        }, graceMs);
        if (t && typeof t.unref === 'function') t.unref();
      } else {
        broadcastPresence();
      }
    });
    return;
  }

  try {
    // Anonymous Player Counter API
    if (req.method === 'POST' && pathname === '/api/ping') {
      const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
      const [status, reply] = await recordPing(await readBody(req), ip);
      return json(res, status, reply);
    }
    if (req.method === 'GET' && pathname === '/api/stats') {
      const storageOk = await loadStats().then(() => true, () => false);
      return json(res, 200, statsSummary(storageOk));
    }

    // Live Presence Name Update API
    if (req.method === 'POST' && pathname === '/api/presence') {
      const { clientId, name } = await readBody(req);
      if (clientId && clients.has(clientId)) {
        clients.get(clientId).name = publicText(name, 'Commander', 18);
        broadcastPresence();
      }
      return json(res, 200, { ok: true, onlinePlayers: getOnlinePlayersSummary() });
    }

    // Live Lobby Invite / Challenge API
    if (req.method === 'POST' && pathname === '/api/invite') {
      const { fromClientId, toClientId, roomCode } = await readBody(req);
      const target = toClientId ? clients.get(toClientId) : null;
      if (!target) return json(res, 404, { error: 'That commander is no longer online.' });
      const targetRoom = target.roomCode ? rooms.get(target.roomCode) : null;
      if (targetRoom && (targetRoom.status === 'battle' || targetRoom.status === 'drafting')) {
        return json(res, 409, { error: `${target.name} is already in a match.` });
      }
      const code = String(roomCode || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room || room.status !== 'waiting') {
        return json(res, 404, { error: 'Open waiting room not found.' });
      }
      const cdKey = `${fromClientId}->${toClientId}`;
      const now = Date.now();
      if (now - (inviteCooldowns.get(cdKey) || 0) < 5000) {
        return json(res, 429, { error: 'Invite already sent — wait a few seconds before nudging again.' });
      }
      inviteCooldowns.set(cdKey, now);
      const fromName = (fromClientId && clients.get(fromClientId)?.name) || room.players[1]?.name || 'Commander';
      sendSSE(target.res, 'invite_received', {
        fromClientId,
        fromName,
        roomCode: code,
        poolHP: room.poolHP,
        mapId: room.mapId,
        winMode: room.winMode || 'elimination',
        suddenDeath: Boolean(room.suddenDeath),
        maxPlayers: room.maxPlayers || 2
      });
      return json(res, 200, { ok: true, targetName: target.name, roomCode: code });
    }
    if (req.method === 'POST' && pathname === '/api/invite/decline') {
      const { fromClientId, roomCode, declinerName } = await readBody(req);
      const sender = fromClientId ? clients.get(fromClientId) : null;
      if (sender) {
        sendSSE(sender.res, 'invite_declined', {
          byName: publicText(declinerName, 'Commander', 18),
          roomCode: String(roomCode || '').trim().toUpperCase()
        });
      }
      return json(res, 200, { ok: true });
    }

    // Quick Matchmaking Queue API
    if (req.method === 'POST' && pathname === '/api/matchmake') {
      const { clientId, name } = await readBody(req);
      if (!clientId || !clients.has(clientId)) {
        return json(res, 400, { error: 'Connect to the online server first.' });
      }
      pruneMatchQueue();
      const cleanName = publicText(name || clients.get(clientId)?.name, 'Commander', 18);
      clients.get(clientId).name = cleanName;
      const existingIdx = matchQueue.findIndex(e => e.clientId === clientId);
      if (existingIdx !== -1) {
        matchQueue[existingIdx].name = cleanName;
        return json(res, 200, { queued: true, matched: false, queueCount: matchQueue.length });
      }
      const oppIdx = matchQueue.findIndex(e => e.clientId !== clientId && clients.has(e.clientId) && !clients.get(e.clientId).roomCode);
      if (oppIdx !== -1) {
        const opp = matchQueue.splice(oppIdx, 1)[0];
        const code = generateRoomCode();
        const mapId = QUICK_MATCH_MAPS[Math.floor(Math.random() * QUICK_MATCH_MAPS.length)];
        const room = {
          code,
          poolHP: 100,
          mapId,
          winMode: 'elimination',
          suddenDeath: false,
          maxPlayers: 2,
          status: 'drafting',
          players: {
            1: { name: opp.name, clientId: opp.clientId },
            2: { name: cleanName, clientId }
          },
          squads: {},
          spectators: new Set(),
          seed: null,
          chat: [],
          createdAt: Date.now()
        };
        rooms.set(code, room);
        keepRoom(code);
        if (clients.has(opp.clientId)) clients.get(opp.clientId).roomCode = code;
        if (clients.has(clientId)) clients.get(clientId).roomCode = code;
        const playerNames = getRoomPlayerNames(room);
        const basePayload = {
          code,
          poolHP: 100,
          mapId,
          winMode: 'elimination',
          suddenDeath: false,
          maxPlayers: 2,
          playerNames,
          p1Name: playerNames[1],
          p2Name: playerNames[2],
          readySeats: []
        };
        if (clients.has(opp.clientId)) {
          sendSSE(clients.get(opp.clientId).res, 'match_found', { ...basePayload, playerNum: 1 });
        }
        broadcastQueue();
        broadcastAll('rooms_update', { rooms: getOpenRoomsSummary(), liveMatches: getLiveMatchesSummary() });
        broadcastPresence();
        return json(res, 200, { queued: false, matched: true, playerNum: 2, ...basePayload });
      }
      matchQueue.push({ clientId, name: cleanName, joinedAt: Date.now() });
      broadcastQueue();
      return json(res, 200, { queued: true, matched: false, queueCount: matchQueue.length });
    }
    if (req.method === 'POST' && pathname === '/api/matchmake/cancel') {
      const { clientId } = await readBody(req);
      removeFromQueue(clientId);
      return json(res, 200, { ok: true, queueCount: matchQueue.length });
    }

    // Leaderboard API
    if (req.method === 'GET' && pathname === '/api/leaderboard') {
      return json(res, 200, { board: leaderboard });
    }
    if (req.method === 'POST' && pathname === '/api/leaderboard/match') {
      const { winnerName, loserName, winnerStyle, loserStyle } = await readBody(req);
      if (!winnerName || !loserName) return json(res, 400, { error: 'Missing player names' });
      const result = recordMatchResult(
        String(winnerName).slice(0, 24),
        String(loserName).slice(0, 24),
        String(winnerStyle || 'Custom').slice(0, 16),
        String(loserStyle || 'Custom').slice(0, 16)
      );
      return json(res, 200, result);
    }
    if (req.method === 'POST' && pathname === '/api/leaderboard/reset') {
      const { key } = await readBody(req);
      if (!process.env.ADMIN_KEY || key !== process.env.ADMIN_KEY) return json(res, 403, { error: 'Admin key required' });
      leaderboard = DEFAULT_LEADERBOARD.map(r => ({ ...r }));
      saveLeaderboard(leaderboard);
      broadcastAll('leaderboard_update', { board: leaderboard });
      return json(res, 200, { board: leaderboard });
    }

    // Chat API (Global or Room-scoped)
    if (req.method === 'POST' && pathname === '/api/chat') {
      const { sender, text, roomCode } = await readBody(req);
      const cleanSender = publicText(sender, 'Commander', 36);
      const cleanText = publicText(text, '', 160);
      if (!cleanText) return json(res, 400, { error: 'Empty message' });

      const msg = { sender: cleanSender, text: cleanText, ts: Date.now(), roomCode: roomCode || null };
      if (roomCode && rooms.has(roomCode.toUpperCase())) {
        const code = roomCode.toUpperCase();
        const room = rooms.get(code);
        room.chat.push(msg);
        if (room.chat.length > 60) room.chat.shift();
        broadcastRoom(code, 'chat', msg);
      } else {
        globalChat.push(msg);
        if (globalChat.length > 40) globalChat.shift();
        broadcastAll('chat', msg);
      }
      return json(res, 200, { ok: true, msg });
    }

    // Rooms API
    if (req.method === 'GET' && pathname === '/api/rooms') {
      return json(res, 200, { rooms: getOpenRoomsSummary(), liveMatches: getLiveMatchesSummary() });
    }
    if (req.method === 'POST' && pathname === '/api/rooms') {
      const { hostName, poolHP, mapId, maxPlayers, winMode, suddenDeath, clientId } = await readBody(req);
      const code = generateRoomCode();
      const cleanHost = publicText(hostName, 'Commander', 20);
      const cleanPool = Math.max(40, Math.min(240, Number(poolHP) || 100));
      const cleanMax = Math.max(2, Math.min(4, Number(maxPlayers) || 2));
      const cleanMap = cleanMax > 2 ? 'crossfire' : String(mapId || 'timberline').slice(0, 24);
      const cleanWinMode = winMode === 'conduit' ? 'conduit' : 'elimination';
      const cleanSD = Boolean(suddenDeath);
      const room = {
        code,
        poolHP: cleanPool,
        mapId: cleanMap,
        winMode: cleanWinMode,
        suddenDeath: cleanSD,
        maxPlayers: cleanMax,
        status: 'waiting', // waiting -> drafting -> battle -> finished
        players: { 1: { name: cleanHost, clientId } },
        squads: {},
        spectators: new Set(),
        seed: null,
        chat: [],
        createdAt: Date.now()
      };
      rooms.set(code, room);
      keepRoom(code);
      removeFromQueue(clientId);
      if (clientId && clients.has(clientId)) {
        clients.get(clientId).roomCode = code;
        clients.get(clientId).name = cleanHost;
      }
      broadcastAll('rooms_update', { rooms: getOpenRoomsSummary(), liveMatches: getLiveMatchesSummary() });
      broadcastPresence();
      return json(res, 200, { code, playerNum: 1, poolHP: cleanPool, mapId: cleanMap, winMode: cleanWinMode, suddenDeath: cleanSD, maxPlayers: cleanMax, hostName: cleanHost });
    }

    const roomMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{4})\/(join|squad|action|rematch|spectate|leave)$/);
    if (req.method === 'POST' && roomMatch) {
      const code = roomMatch[1].toUpperCase();
      const actionType = roomMatch[2];
      const room = rooms.get(code);
      if (!room) return json(res, 404, { error: 'Room not found' });
      const body = await readBody(req);

      if (actionType === 'leave') {
        const cid = body.clientId;
        if (room.spectators && cid && room.spectators.delete(cid)) {
          broadcastRoom(code, 'spectator_update', { count: room.spectators.size });
        }
        const maxP = room.maxPlayers || 2;
        let leftSeat = null;
        for (let i = 1; i <= maxP; i++) {
          if (room.players[i] && room.players[i].clientId === cid) {
            leftSeat = i;
            break;
          }
        }
        if (leftSeat) {
          const leftName = room.players[leftSeat].name;
          if (room.status === 'waiting' || room.status === 'drafting') {
            delete room.players[leftSeat];
            delete room.squads[leftSeat];
            room.status = 'waiting';
          }
          broadcastRoom(code, 'opponent_left', {
            name: leftName,
            seat: leftSeat,
            status: room.status,
            playerNames: getRoomPlayerNames(room),
            readySeats: Object.keys(room.squads).map(Number)
          }, cid);
          const remaining = Object.values(room.players).filter(Boolean).length;
          if (remaining === 0) rooms.delete(code);
          keepRoom(code);
        }
        if (cid && clients.has(cid)) {
          clients.get(cid).roomCode = null;
        }
        broadcastAll('rooms_update', { rooms: getOpenRoomsSummary(), liveMatches: getLiveMatchesSummary() });
        broadcastPresence();
        return json(res, 200, { ok: true });
      }

      if (actionType === 'join') {
        const maxP = room.maxPlayers || 2;
        const cleanGuest = publicText(body.playerName, 'Challenger', 20);
        // Reconnect check: match existing reserved seat by clientId or callsign
        let existingSeat = null;
        for (let i = 1; i <= maxP; i++) {
          const p = room.players[i];
          if (p && (p.clientId === body.clientId || p.name.toLowerCase() === cleanGuest.toLowerCase())) {
            existingSeat = i;
            break;
          }
        }
        if (existingSeat) {
          room.players[existingSeat].clientId = body.clientId;
          room.players[existingSeat].name = cleanGuest;
          keepRoom(code);
          if (body.clientId && clients.has(body.clientId)) {
            clients.get(body.clientId).roomCode = code;
            clients.get(body.clientId).name = cleanGuest;
          }
          const joinedCount = Object.values(room.players).filter(Boolean).length;
          const playerNames = getRoomPlayerNames(room);
          broadcastPresence();
          return json(res, 200, {
            code,
            playerNum: existingSeat,
            reconnected: true,
            status: room.status,
            poolHP: room.poolHP,
            mapId: room.mapId,
            winMode: room.winMode || 'elimination',
            suddenDeath: Boolean(room.suddenDeath),
            maxPlayers: maxP,
            joinedCount,
            allJoined: joinedCount >= maxP,
            playerNames,
            p1Name: playerNames[1] || 'Player 1',
            p2Name: playerNames[2] || 'Player 2',
            readySeats: Object.keys(room.squads).map(Number),
            squads: (room.status === 'battle' || room.status === 'finished') ? room.squads : null,
            seed: room.seed ?? null,
            snapshot: room.state || null,
            seq: room.seq || 0,
            chat: room.chat || []
          });
        }

        let seatNum = null;
        for (let i = 1; i <= maxP; i++) {
          if (!room.players[i]) { seatNum = i; break; }
        }
        if (room.status !== 'waiting' || !seatNum) {
          return json(res, 409, { error: 'Room is already full (use Watch to spectate)' });
        }
        room.players[seatNum] = { name: cleanGuest, clientId: body.clientId };
        const joinedCount = Object.values(room.players).filter(Boolean).length;
        const allJoined = joinedCount >= maxP;
        if (allJoined) room.status = 'drafting';
        keepRoom(code);
        removeFromQueue(body.clientId);
        if (body.clientId && clients.has(body.clientId)) {
          clients.get(body.clientId).roomCode = code;
          clients.get(body.clientId).name = cleanGuest;
        }
        const playerNames = getRoomPlayerNames(room);
        broadcastAll('rooms_update', { rooms: getOpenRoomsSummary(), liveMatches: getLiveMatchesSummary() });
        broadcastPresence();
        if (allJoined) {
          broadcastRoom(code, 'room_joined', roomJoinedPayload(room));
        } else {
          broadcastRoom(code, 'room_waiting', {
            code,
            joinedCount,
            maxPlayers: maxP,
            playerNames
          });
        }
        return json(res, 200, {
          code,
          playerNum: seatNum,
          status: room.status,
          poolHP: room.poolHP,
          mapId: room.mapId,
          winMode: room.winMode || 'elimination',
          suddenDeath: Boolean(room.suddenDeath),
          maxPlayers: maxP,
          joinedCount,
          allJoined,
          playerNames,
          p1Name: playerNames[1] || 'Player 1',
          p2Name: playerNames[2] || 'Player 2',
          readySeats: Object.keys(room.squads).map(Number)
        });
      }

      if (actionType === 'spectate') {
        const viewerName = publicText(body.viewerName, 'Spectator', 18);
        if (!room.spectators) room.spectators = new Set();
        if (body.clientId) {
          room.spectators.add(body.clientId);
          if (clients.has(body.clientId)) {
            clients.get(body.clientId).roomCode = code;
            clients.get(body.clientId).name = viewerName;
          }
        }
        broadcastRoom(code, 'spectator_update', { count: room.spectators.size });
        broadcastAll('rooms_update', { rooms: getOpenRoomsSummary(), liveMatches: getLiveMatchesSummary() });
        broadcastPresence();
        const playerNames = getRoomPlayerNames(room);
        return json(res, 200, {
          code,
          status: room.status,
          poolHP: room.poolHP,
          mapId: room.mapId,
          winMode: room.winMode || 'elimination',
          suddenDeath: Boolean(room.suddenDeath),
          maxPlayers: room.maxPlayers || 2,
          playerNames,
          p1Name: playerNames[1] || 'Player 1',
          p2Name: playerNames[2] || 'Player 2',
          squads: (room.status === 'battle' || room.status === 'finished') ? room.squads : null,
          seed: room.seed ?? null,
          snapshot: room.state ? sanitizeSnapshotForSpectator(room.state) : null,
          seq: room.seq || 0,
          spectators: room.spectators.size,
          chat: room.chat || []
        });
      }

      if (actionType === 'squad') {
        const maxP = room.maxPlayers || 2;
        const pNum = Number(body.playerNum);
        if (room.status !== 'drafting' && room.status !== 'waiting') {
          return json(res, 409, { error: 'Squads are already locked for this match' });
        }
        if (pNum < 1 || pNum > maxP || !Array.isArray(body.squad) || body.squad.length < 1 || body.squad.length > 6) {
          return json(res, 400, { error: 'Invalid squad submission (must contain 1 to 6 fighters)' });
        }
        if (!room.players[pNum] || (body.clientId && room.players[pNum].clientId !== body.clientId)) {
          return json(res, 403, { error: 'Seat ownership mismatch for squad submission' });
        }
        const validRoles = new Set(['vanguard', 'striker', 'arcanist', 'catalyst', 'saboteur']);
        for (const u of body.squad) {
          const hp = Number(u && u.maxHP);
          if (!u || !validRoles.has(u.role) || !Number.isFinite(hp) || Math.round(hp) !== hp || hp < 10) {
            return json(res, 400, { error: 'Each fighter must use a valid role and at least 10 integer HP' });
          }
        }
        const total = body.squad.reduce((s, u) => s + Number(u.maxHP || 0), 0);
        if (total !== room.poolHP) {
          return json(res, 400, { error: `Squad HP (${total}) must equal agreed pool (${room.poolHP})` });
        }
        room.squads[pNum] = body.squad.map((u, idx) => ({
          name: publicText(u.name, `UNIT-0${idx + 1}`, 14),
          role: u.role,
          maxHP: Number(u.maxHP)
        }));
        const readySeats = Object.keys(room.squads).map(Number);
        const readyCount = readySeats.length;
        const allReady = readyCount >= maxP;
        broadcastRoom(code, 'squad_ready', { playerNum: pNum, readyCount, readySeats, maxPlayers: maxP });

        if (allReady) {
          room.status = 'battle';
          room.createdAt = Date.now(); // the two hours of a match count from here, however old the invite is
          const seed = 1 + Math.floor(Math.random() * 999999999);
          room.seed = seed;
          room.seq = 0;
          room.activePlayer = (seed % maxP) + 1;
          room.state = null;
          room.winnerRecorded = false;
          const playerNames = getRoomPlayerNames(room);
          broadcastRoom(code, 'battle_start', {
            code,
            poolHP: room.poolHP,
            mapId: room.mapId,
            winMode: room.winMode || 'elimination',
            suddenDeath: Boolean(room.suddenDeath),
            maxPlayers: maxP,
            playerNames,
            p1Name: playerNames[1] || 'Player 1',
            p2Name: playerNames[2] || 'Player 2',
            squads: room.squads,
            seed,
            spectators: room.spectators ? room.spectators.size : 0
          });
          broadcastAll('rooms_update', { rooms: getOpenRoomsSummary(), liveMatches: getLiveMatchesSummary() });
          broadcastPresence();
        }
        keepRoom(code);
        return json(res, 200, { ok: true, bothReady: allReady, readyCount, maxPlayers: maxP });
      }

      if (actionType === 'action') {
        const maxP = room.maxPlayers || 2;
        let senderSeat = null;
        for (let i = 1; i <= maxP; i++) {
          if (room.players[i] && room.players[i].clientId === body.clientId) {
            senderSeat = i;
            break;
          }
        }
        if (!senderSeat) {
          return json(res, 403, { error: 'Spectators cannot submit match actions' });
        }
        if (room.winnerRecorded) {
          return json(res, 409, { error: 'Match already concluded', seq: room.seq });
        }
        if (room.activePlayer && senderSeat !== room.activePlayer) {
          return json(res, 409, { error: 'Not your turn', activePlayer: room.activePlayer, seq: room.seq });
        }
        room.seq = (room.seq || 0) + 1;
        let officialResult = null;
        if (body.snapshot) {
          room.state = body.snapshot;
          if (body.snapshot.activePlayer) room.activePlayer = body.snapshot.activePlayer;
          if (body.snapshot.gameOver && !room.winnerRecorded) {
            room.winnerRecorded = true;
            room.status = 'finished';
            const aliveOwners = [...new Set((body.snapshot.units || []).filter(u => u.alive && u.hp > 0).map(u => u.owner))];
            let winner = aliveOwners.length === 1 ? aliveOwners[0] : null;
            const winReason = body.snapshot.winReason || 'elimination';
            if (!winner && body.snapshot.winnerOwner >= 1 && body.snapshot.winnerOwner <= maxP) {
              winner = body.snapshot.winnerOwner;
            }
            if (!winner) winner = aliveOwners[0] || senderSeat || 1;
            let delta = 0;
            if (maxP === 2) {
              const loser = winner === 1 ? 2 : 1;
              const styleOf = sq => (!sq || sq.length === 1) ? 'Titan' : sq.length === 2 ? 'Twins' : sq.length === 3 ? 'Triad' : sq.length >= 5 ? 'Swarm' : 'Squad';
              const resElo = recordMatchResult(
                room.players[winner]?.name || `Player ${winner}`,
                room.players[loser]?.name || `Player ${loser}`,
                styleOf(room.squads[winner]),
                styleOf(room.squads[loser])
              );
              delta = resElo.delta;
            }
            officialResult = { winner, delta, winReason };
            broadcastAll('rooms_update', { rooms: getOpenRoomsSummary(), liveMatches: getLiveMatchesSummary() });
          }
        }
        const payload = { ...body, seq: room.seq, officialResult };
        broadcastRoom(code, 'action', payload, body.clientId || null);
        return json(res, 200, { ok: true, seq: room.seq, officialResult });
      }

      if (actionType === 'rematch') {
        const maxP = room.maxPlayers || 2;
        let callerSeat = null;
        for (let i = 1; i <= maxP; i++) {
          if (room.players[i] && room.players[i].clientId === body.clientId) {
            callerSeat = i;
            break;
          }
        }
        if (!callerSeat) {
          return json(res, 403, { error: 'Only seated commanders can start a rematch' });
        }
        room.squads = {};
        room.status = 'drafting';
        room.seq = 0;
        room.seed = null;
        room.state = null;
        room.winnerRecorded = false;
        room.activePlayer = null;
        keepRoom(code);
        broadcastRoom(code, 'rematch_start', { code, poolHP: room.poolHP, mapId: room.mapId, winMode: room.winMode || 'elimination', suddenDeath: Boolean(room.suddenDeath), maxPlayers: room.maxPlayers || 2 });
        broadcastAll('rooms_update', { rooms: getOpenRoomsSummary(), liveMatches: getLiveMatchesSummary() });
        return json(res, 200, { ok: true });
      }
    }

    return json(res, 404, { error: 'Not found' });
  } catch (err) {
    return json(res, 400, { error: err.message });
  }
});

function getLocalIP() {
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) return info.address;
    }
  }
  return 'localhost';
}

const start = () => server.listen(PORT, '0.0.0.0', () => {
  const ip = getLocalIP();
  console.log(`\n  FRACTURE Online Server running!`);
  console.log(`  Local:   http://localhost:${PORT}`);
  console.log(`  Network: http://${ip}:${PORT}  (share on Wi-Fi)`);
  console.log(`  Data:    ${LB_PATH}\n`);
});
if (REDIS_URL && REDIS_TOKEN) restoreRooms().catch(err => console.error('Room storage failed:', err.message)).finally(start);
else start();
