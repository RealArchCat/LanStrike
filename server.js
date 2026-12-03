'use strict';
/* ============================================================================
 *  LAN STRIKE - authoritative game server
 *  Node.js + Express + Socket.io, 60 Hz tick, zero internet dependencies.
 *
 *  COORDINATES: x = east, y = up, z = south. Camera yaw 0 looks toward -z.
 *    forward = (-sin(yaw)*cos(pitch), sin(pitch), -cos(yaw)*cos(pitch))
 *    T spawn is in the south (z > 0, yaw 0), CT spawn in the north (yaw PI).
 *
 *  CLIENT -> SERVER EVENTS
 *    join        {name, team:'T'|'CT'|'AUTO'}, ack({ok,error,id,name,team,spectating})
 *    move        {e,x,y,z,yaw,pitch,c,g}   e = epoch from last 'spawn'/'correct', c = crouch, g = on ground
 *    shoot       {yaw,pitch,sc}             view angles at fire time (incl. visual recoil), sc = scoped
 *    reload      -
 *    switch      1 | 2 | 3                  primary / pistol / knife
 *    buy         'ak47'|'m4a4'|'awp'|'armor', ack({ok,reason})
 *    use         true | false               E key held / released (plant & defuse)
 *
 *  SERVER -> CLIENT EVENTS
 *    init        {id,config,map,roster,phase,bomb,serverTime}   on connect
 *    roster      {players,counts,max,connected,scores,round}
 *    phase       {phase,round,endsAt,now,scores,roundsToWin,matchWinner}
 *                phase: warmup | countdown | buy | live | roundEnd | matchEnd
 *    spawn       {x,y,z,yaw,epoch,frozen}       teleport yourself (new round / respawn)
 *    correct     {x,y,z,epoch}                  server rejected a move, snap back
 *    self        {alive,team,hp,armor,helmet,money,primary,pistol,active,weapon,ammo,reloading,hasBomb,frozen}
 *    ammo        {key,mag,reserve}              after each shot
 *    snap        {t,p:[{i,x,y,z,r,p,c,a,t,w}]}  60 Hz world state (r=yaw,p=pitch,c=crouch,a=alive,t=0 T/1 CT,w=weapon)
 *    shot        {id,key,from:[x,y,z],to:[x,y,z],hit:'player'|'world'|null}   tracer / sound
 *    hit         {victim,dmg,hs,kill}           to the shooter (hitmarker)
 *    damaged     {dmg,hp,from:{x,z}}            to the victim (damage direction)
 *    kill        {killer,killerName,killerTeam,victim,victimName,victimTeam,weapon,headshot}
 *    reload      {id,key,endsAt}
 *    bomb        {state:'none'|'carried'|'dropped'|'planted'|'defused'|'exploded',carrier,pos,site,plantedAt,explodesAt,now}
 *    action      {id,type:'plant'|'defuse'|'cancel',startedAt,endsAt,site}
 *    roundEnd    {winner,reason,scores,round,winReward,lossReward}
 *    matchEnd    {winner,scores}
 *    announce    {type:'matchStarting'}
 *    pingProbe   (t, ack)                       client must call ack() immediately
 * ========================================================================== */

const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { performance } = require('perf_hooks');
const express = require('express');
const { Server } = require('socket.io');

/* ------------------------------------------------------------------ CONFIG */
const CONFIG = {
  PORT: Number(process.env.PORT) || 3000,
  HOST: '0.0.0.0',
  TICK_RATE: 60,
  SNAPSHOT_EVERY: 1,            // broadcast world state every N ticks (1 = 60 Hz)
  MAX_PLAYERS: 12,
  MAX_PER_TEAM: 6,
  MIN_PER_TEAM_TO_START: Math.max(1, Number(process.env.MIN_PER_TEAM) || 1),
  COUNTDOWN_TIME: 5000,
  BUY_TIME: 10000,
  ROUND_TIME: 105000,
  ROUND_END_TIME: 5000,
  MATCH_END_TIME: 10000,
  WARMUP_RESPAWN: 3000,
  START_MONEY: 800,
  MAX_MONEY: 16000,
  KILL_REWARD: 300,
  WIN_REWARD: 3250,
  LOSS_REWARD: 1400,
  ROUNDS_TO_WIN: Number(process.env.ROUNDS_TO_WIN) || 13,
  PLANT_TIME: 3200,
  DEFUSE_TIME: 5000,
  BOMB_TIME: 40000,
  BOMB_RADIUS: 25,
  BOMB_MAX_DAMAGE: 500,
  PLANT_STILL_SPEED: 0.8,
  DEFUSE_RANGE: 2.2,
  PICKUP_RANGE: 1.6,
  HEADSHOT_MULT: 4,
  HEAD_HEIGHT: 0.28,            // top slice of the hitbox that counts as head
  HITBOX_HALF_WIDTH: 0.33,
  INTERP_DELAY_MS: 50,          // client render delay, used for lag compensation
  MAX_REWIND_MS: 250,
  TEAM_RESTRICT_RIFLES: true,   // AK-47 = T only, M4A4 = CT only (as in CS2)
  MAX_MSGS_PER_SEC: 300,
};

const MOVEMENT = {
  runSpeed: 6.0, walkSpeed: 2.8, crouchSpeed: 2.6,
  jumpVelocity: 7.2, gravity: 22, stepHeight: 0.45,
  radius: 0.3, standHeight: 1.8, crouchHeight: 1.4,
  eyeStand: 1.62, eyeCrouch: 1.2,
};

/* ----------------------------------------------------------------- WEAPONS */
const WEAPONS = {
  glock: { name: 'Glock-18', slot: 'pistol', team: 'T', damage: 30, rpm: 400, mag: 20, reserve: 120, price: 0,
    rangeMod: 0.85, armorPen: 0.47, reloadMs: 2200, auto: false, range: 150,
    spread: 0.40, moveSpread: 3.0, airSpread: 5.0, recoilSpread: 0.30, recoilCap: 8 },
  usp: { name: 'USP-S', slot: 'pistol', team: 'CT', damage: 35, rpm: 350, mag: 12, reserve: 24, price: 0,
    rangeMod: 0.91, armorPen: 0.505, reloadMs: 2200, auto: false, range: 150,
    spread: 0.30, moveSpread: 2.5, airSpread: 5.0, recoilSpread: 0.35, recoilCap: 6 },
  ak47: { name: 'AK-47', slot: 'primary', team: 'T', damage: 36, rpm: 600, mag: 30, reserve: 90, price: 2700,
    rangeMod: 0.98, armorPen: 0.775, reloadMs: 2450, auto: true, range: 200,
    spread: 0.25, moveSpread: 4.5, airSpread: 6.0, recoilSpread: 0.22, recoilCap: 12 },
  m4a4: { name: 'M4A4', slot: 'primary', team: 'CT', damage: 33, rpm: 666, mag: 30, reserve: 90, price: 3100,
    rangeMod: 0.97, armorPen: 0.70, reloadMs: 3070, auto: true, range: 200,
    spread: 0.22, moveSpread: 4.0, airSpread: 6.0, recoilSpread: 0.18, recoilCap: 12 },
  awp: { name: 'AWP', slot: 'primary', team: null, damage: 115, rpm: 41, mag: 5, reserve: 30, price: 4750,
    rangeMod: 0.99, armorPen: 0.975, reloadMs: 3650, auto: false, range: 300, scoped: true,
    spread: 0.05, unscopedSpread: 5.0, moveSpread: 9.0, airSpread: 10.0, recoilSpread: 0, recoilCap: 0 },
  knife: { name: 'Knife', slot: 'knife', team: null, damage: 40, rpm: 120, mag: 0, reserve: 0, price: 0,
    rangeMod: 1, armorPen: 1, reloadMs: 0, auto: false, range: 2.2,
    spread: 0, moveSpread: 0, airSpread: 0, recoilSpread: 0, recoilCap: 0 },
};
const ARMOR_PRICE = 1000;

const PUBLIC_CONFIG = {
  tickRate: CONFIG.TICK_RATE, maxPlayers: CONFIG.MAX_PLAYERS, maxPerTeam: CONFIG.MAX_PER_TEAM,
  movement: MOVEMENT, weapons: WEAPONS, armorPrice: ARMOR_PRICE,
  buyTime: CONFIG.BUY_TIME, roundTime: CONFIG.ROUND_TIME, roundEndTime: CONFIG.ROUND_END_TIME,
  plantTime: CONFIG.PLANT_TIME, defuseTime: CONFIG.DEFUSE_TIME, bombTime: CONFIG.BOMB_TIME,
  startMoney: CONFIG.START_MONEY, maxMoney: CONFIG.MAX_MONEY, killReward: CONFIG.KILL_REWARD,
  winReward: CONFIG.WIN_REWARD, lossReward: CONFIG.LOSS_REWARD, roundsToWin: CONFIG.ROUNDS_TO_WIN,
  headshotMult: CONFIG.HEADSHOT_MULT, interpDelayMs: CONFIG.INTERP_DELAY_MS,
  teamRestrictRifles: CONFIG.TEAM_RESTRICT_RIFLES,
};

/* --------------------------------------------------------------------- MAP
 * Dust2-inspired low-poly layout built only from AABBs. Ramps are staircases
 * (0.4 m steps) so the client's AABB collision + step-up handles them.
 * The server sends this table to clients, so it is the single source of truth.
 *
 *            N (-z)
 *   +--------------------------------------+
 *   |  B SITE   |   CT SPAWN   |   A SITE  |
 *   |           |              |           |
 *   | B TUNNELS |     MID      |  LONG A   |
 *   |   lane    |   corridor   |   lane    |
 *   |           |              |           |
 *   +--------------------------------------+
 *   |              T SPAWN                 |
 *            S (+z)
 * ------------------------------------------------------------------------- */
function buildMap() {
  const solids = [];
  const C = { wall: 0xb89b6a, wallDark: 0x9c8052, outer: 0x8d7650, crate: 0x8a5a2b, crateLight: 0xa9743a,
    metal: 0x5c6b73, platform: 0xc4a874, stairs: 0xd0b27a };
  const box = (x1, z1, x2, z2, h, color, kind = 'wall', y0 = 0) =>
    solids.push({ min: [x1, y0, z1], max: [x2, y0 + h, z2], color, kind });
  const stairs = (x1, z1, x2, z2, dir, steps, stepH, color) => {
    for (let i = 0; i < steps; i++) {
      const h = stepH * (i + 1);
      let a1 = x1, a2 = x2, b1 = z1, b2 = z2;
      if (dir === '+x') { const w = (x2 - x1) / steps; a1 = x1 + w * i; a2 = a1 + w; }
      else if (dir === '-x') { const w = (x2 - x1) / steps; a2 = x2 - w * i; a1 = a2 - w; }
      else if (dir === '+z') { const d = (z2 - z1) / steps; b1 = z1 + d * i; b2 = b1 + d; }
      else { const d = (z2 - z1) / steps; b2 = z2 - d * i; b1 = b2 - d; }
      box(a1, b1, a2, b2, h, color, 'stairs');
    }
  };

  // Outer boundary
  box(-42, -46, 42, -44, 8, C.outer);
  box(-42, 44, 42, 46, 8, C.outer);
  box(-42, -44, -40, 44, 8, C.outer);
  box(40, -44, 42, 44, 8, C.outer);

  // Mid blocks (create B tunnels / Long A lanes and the Mid corridor)
  box(-30, -18, -5, 29, 6, C.wall);
  box(5, -18, 30, 29, 6, C.wall);
  // Mid doors
  box(-5, -12, -1.5, -11, 6, C.wallDark);
  box(1.5, -12, 5, -11, 6, C.wallDark);

  // B site east wall (gaps: z -34..-28 CT->B, z -23..-18 mid->B "B doors")
  box(-18, -44, -17, -34, 6, C.wall);
  box(-18, -28, -17, -23, 6, C.wall);
  // A site west wall (gaps: z -32..-26 CT->A, z -21..-18 mid->A)
  box(17, -44, 18, -32, 6, C.wall);
  box(17, -26, 18, -21, 6, C.wall);

  // CT spawn enclosure (exits: front center, west side, east side)
  box(-9, -44, -8, -38, 6, C.wallDark);
  box(8, -44, 9, -38, 6, C.wallDark);
  box(-8, -34, -3, -33, 6, C.wallDark);
  box(3, -34, 8, -33, 6, C.wallDark);

  // A site: crates + raised platform with stairs
  box(24, -38, 27, -35, 2.4, C.crate, 'crate');
  box(30, -30, 33, -27, 2.4, C.crateLight, 'crate');
  box(24, -30, 26, -28, 1.0, C.crate, 'crate');
  box(34, -44, 40, -36, 1.6, C.platform, 'platform');
  stairs(30, -44, 34, -36, '+x', 4, 0.4, C.stairs);

  // B site: crates + raised platform with stairs
  box(-36, -34, -33, -31, 2.4, C.crate, 'crate');
  box(-28, -32, -25, -29, 2.4, C.crateLight, 'crate');
  box(-24, -38, -21, -35, 1.0, C.crate, 'crate');
  box(-33, -27, -31, -25, 1.0, C.crateLight, 'crate');
  box(-40, -44, -34, -38, 1.6, C.platform, 'platform');
  stairs(-34, -44, -30, -38, '-x', 4, 0.4, C.stairs);

  // Long A lane cover
  box(34, 0, 37, 3, 2.0, C.metal, 'crate');
  box(31, 14, 34, 17, 2.0, C.crate, 'crate');
  box(36, 22, 39, 25, 1.0, C.crateLight, 'crate');
  // B tunnels lane cover
  box(-39, 5, -36, 8, 2.0, C.metal, 'crate');
  box(-34, -8, -31, -5, 2.0, C.crate, 'crate');
  box(-37, 18, -34, 21, 1.0, C.crateLight, 'crate');
  // Mid cover
  box(-3, 6, 0, 9, 1.4, C.crate, 'crate');
  box(1, -8, 4, -5, 2.0, C.crateLight, 'crate');
  // T spawn cover
  box(-20, 34, -17, 37, 1.4, C.crate, 'crate');
  box(17, 36, 20, 39, 1.4, C.crateLight, 'crate');
  box(-2, 32, 2, 34, 1.2, C.metal, 'crate');
  // CT area cover
  box(-14, -26, -11, -23, 1.4, C.crate, 'crate');
  box(11, -28, 14, -25, 1.4, C.crateLight, 'crate');

  const tSpawn = [[-7, 40], [-3.5, 40], [0, 40], [3.5, 40], [7, 40], [0, 37]];
  const ctSpawn = [[-5, -41], [-2.5, -41], [0, -41], [2.5, -41], [5, -41], [0, -38.5]];

  return {
    name: 'de_lan2',
    bounds: { minX: -39.7, maxX: 39.7, minZ: -43.7, maxZ: 43.7 },
    floor: { color: 0xd2bf8a, minX: -42, maxX: 42, minZ: -46, maxZ: 46 },
    solids,
    decals: [
      { x1: -9, z1: 35, x2: 9, z2: 44, color: 0xd98c3f },
      { x1: -8, z1: -44, x2: 8, z2: -34, color: 0x4a78c2 },
      { x1: 22, z1: -40, x2: 36, z2: -24, color: 0xc0504d },
      { x1: -36, z1: -40, x2: -22, z2: -24, color: 0xc0504d },
    ],
    labels: [
      { text: 'T SPAWN', x: 0, z: 42 }, { text: 'CT SPAWN', x: 0, z: -42 }, { text: 'MID', x: 0, z: 5 },
      { text: 'A SITE', x: 29, z: -32 }, { text: 'B SITE', x: -29, z: -32 },
      { text: 'LONG A', x: 35, z: 10 }, { text: 'B TUNNELS', x: -35, z: 10 },
    ],
    spawns: {
      T: tSpawn.map(([x, z]) => ({ x, z, yaw: 0 })),
      CT: ctSpawn.map(([x, z]) => ({ x, z, yaw: Math.PI })),
    },
    sites: {
      A: { min: [22, -40], max: [36, -24], center: [29, -32] },
      B: { min: [-36, -40], max: [-22, -24], center: [-29, -32] },
    },
  };
}
const MAP = buildMap();

/* ---------------------------------------------------------------- HELPERS */
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;
const num = (v, fallback) => (Number.isFinite(+v) ? +v : fallback);
const dist2D = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

function sanitizeName(n) {
  return String(n == null ? '' : n).replace(/[\u0000-\u001f\u007f<>&"'`\\]/g, '').trim().slice(0, 16);
}

/** Slab ray/AABB test. Returns distance t >= 0, or -1 for a miss. */
function rayBox(o, d, min, max, maxT) {
  let t0 = 0, t1 = maxT;
  for (let i = 0; i < 3; i++) {
    const di = d[i], oi = o[i];
    if (Math.abs(di) < 1e-9) { if (oi < min[i] || oi > max[i]) return -1; continue; }
    const inv = 1 / di;
    let ta = (min[i] - oi) * inv, tb = (max[i] - oi) * inv;
    if (ta > tb) { const s = ta; ta = tb; tb = s; }
    if (ta > t0) t0 = ta;
    if (tb < t1) t1 = tb;
    if (t0 > t1) return -1;
  }
  return t0;
}

/** Nearest world hit distance along the ray (maxT when nothing is hit). */
function raycastWorld(o, d, maxT) {
  let best = maxT;
  for (const s of MAP.solids) {
    const t = rayBox(o, d, s.min, s.max, best);
    if (t >= 0 && t < best) best = t;
  }
  return best;
}

/** True when a standing/crouching player at feet position (x,y,z) overlaps geometry. */
function collidesWorld(x, y, z, h) {
  const r = MOVEMENT.radius - 0.05;
  const y0 = y + 0.05, y1 = y + h;
  for (const s of MAP.solids) {
    if (x + r > s.min[0] && x - r < s.max[0] &&
        z + r > s.min[2] && z - r < s.max[2] &&
        y1 > s.min[1] && y0 < s.max[1]) return true;
  }
  return false;
}

function siteAt(pos) {
  if (pos.y > 2.5) return null;
  for (const [name, s] of Object.entries(MAP.sites)) {
    if (pos.x >= s.min[0] && pos.x <= s.max[0] && pos.z >= s.min[1] && pos.z <= s.max[1]) return name;
  }
  return null;
}

/** All IPv4 LAN addresses, best candidate first. */
function getLanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const i of list || []) {
      const fam = typeof i.family === 'string' ? i.family : (i.family === 4 ? 'IPv4' : 'IPv6');
      if (fam !== 'IPv4' || i.internal) continue;
      out.push({
        name, address: i.address,
        virtual: /vmware|virtualbox|vbox|vethernet|docker|wsl|hyper-v|tailscale|zerotier|loopback|^br-|veth/i.test(name),
        isPrivate: /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(i.address),
      });
    }
  }
  out.sort((a, b) => (Number(a.virtual) - Number(b.virtual)) || (Number(b.isPrivate) - Number(a.isPrivate)));
  return out;
}

/* ------------------------------------------------------------------ STATE */
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  transports: ['websocket', 'polling'],
  perMessageDeflate: false,
  maxHttpBufferSize: 1e4,
  pingInterval: 5000,
  pingTimeout: 10000,
  serveClient: true,            // serves /socket.io/socket.io.js straight from node_modules
  cors: { origin: true },
});
const ROOM = 'lan-match';

const players = new Map();      // numeric id -> player
let nextId = 1;
let tickCount = 0;

const freshBomb = () => ({ state: 'none', carrier: null, pos: null, site: null, plantedAt: 0, explodesAt: 0 });
const game = {
  phase: 'warmup', round: 0, endsAt: 0,
  scores: { T: 0, CT: 0 }, matchWinner: null,
  bomb: freshBomb(),
};

const isWarm = () => game.phase === 'warmup' || game.phase === 'countdown';
const teamPlayers = (team) => [...players.values()].filter((p) => p.team === team);
const teamed = () => [...players.values()].filter((p) => p.team);
const teamCount = (team) => teamPlayers(team).length;
const countAlive = (team) => teamPlayers(team).filter((p) => p.alive).length;
const teamsViable = () =>
  teamCount('T') >= CONFIG.MIN_PER_TEAM_TO_START && teamCount('CT') >= CONFIG.MIN_PER_TEAM_TO_START;
const emitAll = (ev, data) => io.to(ROOM).emit(ev, data);

function activeKey(p) {
  if (p.active === 3) return 'knife';
  if (p.active === 1 && p.primary) return p.primary;
  return p.pistol;
}

function newPlayer(socket) {
  return {
    id: nextId++, socket, name: null, team: null,
    alive: false, hp: 100, armor: 0, helmet: false, money: CONFIG.START_MONEY, kills: 0, deaths: 0,
    pos: { x: 0, y: 0, z: 0 }, prev: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, crouch: false, ground: true,
    epoch: 0, frozen: false, speed: 0, vy: 0, budget: 3, lastMoveAt: Date.now(), hist: [],
    primary: null, pistol: null, active: 2, ammo: {}, reloading: null,
    lastShotAt: 0, nextShotAt: 0, recoil: 0,
    hasBomb: false, using: false, action: null, respawnAt: 0, ping: 0, msgs: 0, interp: CONFIG.INTERP_DELAY_MS,
  };
}

const fullAmmo = (key) => ({ mag: WEAPONS[key].mag, reserve: WEAPONS[key].reserve });

function refillAmmo(p) {
  p.ammo = {};
  for (const k of [p.primary, p.pistol]) if (k) p.ammo[k] = fullAmmo(k);
}

function giveDefault(p) {
  p.primary = null;
  p.pistol = p.team === 'T' ? 'glock' : 'usp';
  p.armor = 0; p.helmet = false; p.active = 2; p.reloading = null;
  refillAmmo(p);
}

/* ------------------------------------------------------------- EMITTERS */
function emitSelf(p) {
  p.socket.emit('self', {
    alive: p.alive, team: p.team, hp: p.hp, armor: Math.round(p.armor), helmet: p.helmet, money: p.money,
    primary: p.primary, pistol: p.pistol, active: p.active, weapon: activeKey(p), ammo: p.ammo,
    reloading: p.reloading ? { key: p.reloading.key, endsAt: p.reloading.endsAt } : null,
    hasBomb: p.hasBomb, frozen: p.frozen,
  });
}

function rosterPayload() {
  return {
    players: teamed().map((p) => ({
      id: p.id, name: p.name, team: p.team, alive: p.alive, kills: p.kills, deaths: p.deaths, ping: p.ping,
    })),
    counts: { T: teamCount('T'), CT: teamCount('CT') },
    max: CONFIG.MAX_PLAYERS, connected: players.size,
    scores: game.scores, round: game.round,
  };
}
const emitRoster = () => emitAll('roster', rosterPayload());

function phasePayload() {
  return {
    phase: game.phase, round: game.round, endsAt: game.endsAt, now: Date.now(),
    scores: game.scores, roundsToWin: CONFIG.ROUNDS_TO_WIN, matchWinner: game.matchWinner,
  };
}
function setPhase(phase, duration) {
  game.phase = phase;
  game.endsAt = duration ? Date.now() + duration : 0;
  emitAll('phase', phasePayload());
}

function bombPayload() {
  const b = game.bomb;
  return { state: b.state, carrier: b.carrier, pos: b.pos, site: b.site, plantedAt: b.plantedAt, explodesAt: b.explodesAt, now: Date.now() };
}
const emitBomb = () => emitAll('bomb', bombPayload());

/* ------------------------------------------------------------------ BOMB */
function resetBomb() {
  for (const p of players.values()) { p.hasBomb = false; }
  game.bomb = freshBomb();
}

function assignBomb() {
  resetBomb();
  const ts = teamPlayers('T').filter((p) => p.alive);
  if (ts.length) {
    const c = ts[Math.floor(Math.random() * ts.length)];
    c.hasBomb = true;
    game.bomb.state = 'carried';
    game.bomb.carrier = c.id;
    emitSelf(c);
  }
  emitBomb();
}

function ensureBomb() {
  if (game.phase === 'buy' && game.bomb.state === 'none' && countAlive('T') > 0) assignBomb();
}

function dropBomb(p) {
  if (!p.hasBomb) return;
  p.hasBomb = false;
  if (game.bomb.state === 'carried') {
    game.bomb.state = 'dropped';
    game.bomb.carrier = null;
    game.bomb.pos = { x: p.pos.x, y: p.pos.y, z: p.pos.z };
    emitBomb();
  }
}

function cancelAction(p) {
  if (!p.action) return;
  p.action = null;
  emitAll('action', { id: p.id, type: 'cancel' });
}

function completePlant(p, site, now) {
  const b = game.bomb;
  b.state = 'planted'; b.carrier = null; b.site = site;
  b.pos = { x: p.pos.x, y: p.pos.y, z: p.pos.z };
  b.plantedAt = now; b.explodesAt = now + CONFIG.BOMB_TIME;
  p.hasBomb = false; p.action = null; p.using = false;
  emitAll('action', { id: p.id, type: 'cancel' });
  emitBomb();
  emitSelf(p);
}

function completeDefuse(p) {
  game.bomb.state = 'defused';
  for (const q of players.values()) if (q.action) cancelAction(q);
  emitBomb();
  endRound('CT', 'defused');
}

function explodeBomb() {
  const b = game.bomb;
  b.state = 'exploded';
  emitBomb();
  for (const v of players.values()) {
    if (!v.alive || !v.team) continue;
    const d = Math.hypot(v.pos.x - b.pos.x, v.pos.y - b.pos.y, v.pos.z - b.pos.z);
    if (d >= CONFIG.BOMB_RADIUS) continue;
    const dmg = Math.ceil(CONFIG.BOMB_MAX_DAMAGE * (1 - d / CONFIG.BOMB_RADIUS));
    if (dmg >= v.hp) killPlayer(v, null, 'c4', false, true);
    else { v.hp -= dmg; v.socket.emit('damaged', { dmg, hp: v.hp, from: { x: b.pos.x, z: b.pos.z } }); emitSelf(v); }
  }
  endRound('T', 'exploded');
}

/* ---------------------------------------------------------------- COMBAT */
function killPlayer(v, killer, weaponKey, headshot, skipCheck) {
  if (!v.alive) return;
  v.alive = false; v.hp = 0; v.deaths++; v.using = false; v.reloading = null;
  cancelAction(v);
  dropBomb(v);
  if (killer && killer.id !== v.id) {
    killer.kills++;
    killer.money = Math.min(CONFIG.MAX_MONEY, killer.money + CONFIG.KILL_REWARD);
    emitSelf(killer);
  }
  if (isWarm()) v.respawnAt = Date.now() + CONFIG.WARMUP_RESPAWN;
  emitAll('kill', {
    killer: killer ? killer.id : null, killerName: killer ? killer.name : null, killerTeam: killer ? killer.team : null,
    victim: v.id, victimName: v.name, victimTeam: v.team, weapon: weaponKey, headshot: !!headshot,
  });
  emitSelf(v);
  emitRoster();
  if (!skipCheck) checkRoundEnd(Date.now());
}

/** Position of a player as it was at server time t (lag compensation). */
function posAt(p, t) {
  const h = p.hist;
  if (!h.length) return { x: p.pos.x, y: p.pos.y, z: p.pos.z, c: p.crouch };
  if (t >= h[h.length - 1].t) return h[h.length - 1];
  if (t <= h[0].t) return h[0];
  for (let i = h.length - 1; i > 0; i--) {
    if (h[i - 1].t <= t) {
      const a = h[i - 1], b = h[i], f = (t - a.t) / (b.t - a.t || 1);
      return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f, c: b.c };
    }
  }
  return h[0];
}

function startReload(p, now) {
  const key = activeKey(p), W = WEAPONS[key];
  if (!W || key === 'knife' || p.reloading) return;
  const a = p.ammo[key];
  if (!a || a.mag >= W.mag || a.reserve <= 0) return;
  p.reloading = { key, endsAt: now + W.reloadMs };
  emitAll('reload', { id: p.id, key, endsAt: p.reloading.endsAt });
  emitSelf(p);
}

function handleShoot(p, d) {
  const now = Date.now();
  if (!p.alive || p.frozen || p.reloading) return;
  if (!(game.phase === 'live' || isWarm())) return;
  const key = activeKey(p), W = WEAPONS[key];
  if (!W || now < p.nextShotAt - 10) return;

  if (key !== 'knife') {
    const a = p.ammo[key];
    if (!a) return;
    if (a.mag <= 0) { startReload(p, now); return; }
    a.mag--;
  }

  const interval = 60000 / W.rpm;
  p.nextShotAt = Math.max(now - 16, p.nextShotAt) + interval;
  const idle = now - p.lastShotAt;
  p.recoil = Math.max(0, p.recoil - Math.max(0, idle - interval * 1.5) / 80);
  p.lastShotAt = now;

  // --- accuracy: moving/jumping/spraying widens the cone, standing/crouching tightens it
  const moveF = clamp((p.speed - 2.0) / (MOVEMENT.runSpeed - 2.0), 0, 1);
  const air = !p.ground || Math.abs(p.vy) > 1.5;
  let spreadDeg = W.spread * (p.crouch ? 0.65 : 1) + W.moveSpread * moveF + (air ? W.airSpread : 0)
    + W.recoilSpread * p.recoil * (p.crouch ? 0.7 : 1);
  if (W.scoped && !d.sc) spreadDeg += W.unscopedSpread;
  p.recoil = Math.min(W.recoilCap, p.recoil + 1);

  const yaw = num(d.yaw, p.yaw);
  const pitch = clamp(num(d.pitch, p.pitch), -1.55, 1.55);
  const cp = Math.cos(pitch);
  const f = [-Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp];
  const rt = [Math.cos(yaw), 0, -Math.sin(yaw)];
  const up = [rt[1] * f[2] - rt[2] * f[1], rt[2] * f[0] - rt[0] * f[2], rt[0] * f[1] - rt[1] * f[0]];
  const ang = Math.tan((spreadDeg * Math.PI / 180) * Math.sqrt(Math.random()));
  const th = Math.random() * Math.PI * 2;
  const cx = Math.cos(th) * ang, cy = Math.sin(th) * ang;
  let dir = [f[0] + (rt[0] * cx + up[0] * cy), f[1] + (rt[1] * cx + up[1] * cy), f[2] + (rt[2] * cx + up[2] * cy)];
  const len = Math.hypot(dir[0], dir[1], dir[2]);
  dir = [dir[0] / len, dir[1] / len, dir[2] / len];

  const eye = p.crouch ? MOVEMENT.eyeCrouch : MOVEMENT.eyeStand;
  const o = [p.pos.x, p.pos.y + eye, p.pos.z];

  // --- world first, then enemies rewound to what the shooter was seeing
  const worldT = raycastWorld(o, dir, W.range);
  const viewT = now - clamp(p.ping / 2 + p.interp, 0, CONFIG.MAX_REWIND_MS);
  const hw = CONFIG.HITBOX_HALF_WIDTH;
  let best = null;
  for (const v of players.values()) {
    if (!v.alive || !v.team || v.team === p.team) continue;
    const pos = posAt(v, viewT);
    const top = pos.y + (pos.c ? MOVEMENT.crouchHeight : MOVEMENT.standHeight);
    const t = rayBox(o, dir, [pos.x - hw, pos.y, pos.z - hw], [pos.x + hw, top, pos.z + hw], worldT);
    if (t >= 0 && (!best || t < best.t)) best = { v, t, top, hy: o[1] + dir[1] * t };
  }

  let hitType = worldT < W.range ? 'world' : null;
  let endT = worldT < W.range ? worldT : Math.min(W.range, 120);

  if (best) {
    hitType = 'player'; endT = best.t;
    const v = best.v;
    const hs = key !== 'knife' && best.hy >= best.top - CONFIG.HEAD_HEIGHT;
    let dmg = W.damage * (hs ? CONFIG.HEADSHOT_MULT : 1) * Math.pow(W.rangeMod, best.t / 12.7);
    if (v.armor > 0 && (!hs || v.helmet)) {
      const hpPart = dmg * W.armorPen;
      v.armor = Math.max(0, v.armor - (dmg - hpPart) * 0.5);
      if (v.armor === 0) v.helmet = false;
      dmg = hpPart;
    }
    dmg = Math.max(1, Math.round(dmg));
    v.hp -= dmg;
    const kill = v.hp <= 0;
    p.socket.emit('hit', { victim: v.id, dmg, hs, kill });
    v.socket.emit('damaged', { dmg, hp: Math.max(0, v.hp), from: { x: p.pos.x, z: p.pos.z } });
    if (kill) killPlayer(v, p, key, hs, false); else emitSelf(v);
  }

  if (key !== 'knife') {
    const a = p.ammo[key];
    p.socket.emit('ammo', { key, mag: a.mag, reserve: a.reserve });
    emitAll('shot', {
      id: p.id, key, hit: hitType,
      from: [r2(o[0]), r2(o[1]), r2(o[2])],
      to: [r2(o[0] + dir[0] * endT), r2(o[1] + dir[1] * endT), r2(o[2] + dir[2] * endT)],
    });
  } else {
    emitAll('shot', { id: p.id, key, hit: hitType, from: [r2(o[0]), r2(o[1]), r2(o[2])], to: [r2(o[0] + dir[0] * endT), r2(o[1] + dir[1] * endT), r2(o[2] + dir[2] * endT)] });
  }
}

/* --------------------------------------------------------------- ECONOMY */
function handleBuy(p, item, cb) {
  const reply = typeof cb === 'function' ? cb : () => {};
  if (!p.team || !p.alive) return reply({ ok: false, reason: 'You must be alive to buy' });
  if (!(game.phase === 'buy' || isWarm())) return reply({ ok: false, reason: 'Buy time is over' });

  if (item === 'armor') {
    if (p.armor >= 100 && p.helmet) return reply({ ok: false, reason: 'Already wearing Kevlar + Helmet' });
    if (p.money < ARMOR_PRICE) return reply({ ok: false, reason: 'Not enough money' });
    p.money -= ARMOR_PRICE; p.armor = 100; p.helmet = true;
    emitSelf(p);
    return reply({ ok: true, item });
  }

  const W = WEAPONS[item];
  if (!W || W.slot !== 'primary') return reply({ ok: false, reason: 'Unknown item' });
  if (CONFIG.TEAM_RESTRICT_RIFLES && W.team && W.team !== p.team) return reply({ ok: false, reason: `${W.name} is not available to your team` });
  if (p.primary === item) return reply({ ok: false, reason: 'You already own this weapon' });
  if (p.money < W.price) return reply({ ok: false, reason: 'Not enough money' });

  p.money -= W.price;
  if (p.primary) delete p.ammo[p.primary];
  p.primary = item;
  p.ammo[item] = fullAmmo(item);
  p.active = 1; p.reloading = null; p.nextShotAt = Date.now() + 300;
  emitSelf(p);
  reply({ ok: true, item });
}

/* ------------------------------------------------------------ ROUND FLOW */
function checkRoundEnd(now) {
  if (game.phase !== 'live') return;
  const aT = countAlive('T'), aCT = countAlive('CT');
  if (game.bomb.state === 'planted') {
    if (aCT === 0) endRound('T', 'elimination');
    return;
  }
  if (aT === 0) endRound('CT', 'elimination');
  else if (aCT === 0) endRound('T', 'elimination');
  else if (now >= game.endsAt) endRound('CT', 'time');
}

function endRound(winner, reason) {
  if (game.phase !== 'live') return;
  game.scores[winner]++;
  for (const p of teamed()) {
    p.money = Math.min(CONFIG.MAX_MONEY, p.money + (p.team === winner ? CONFIG.WIN_REWARD : CONFIG.LOSS_REWARD));
    p.using = false; cancelAction(p);
  }
  game.matchWinner = game.scores[winner] >= CONFIG.ROUNDS_TO_WIN ? winner : null;
  setPhase('roundEnd', CONFIG.ROUND_END_TIME);
  emitAll('roundEnd', {
    winner, reason, scores: game.scores, round: game.round,
    winReward: CONFIG.WIN_REWARD, lossReward: CONFIG.LOSS_REWARD,
  });
  for (const p of teamed()) emitSelf(p);
  emitRoster();
}

function spawnPlayer(p) {
  const list = MAP.spawns[p.team];
  const mates = teamPlayers(p.team).sort((a, b) => a.id - b.id);
  const sp = isWarm() ? list[Math.floor(Math.random() * list.length)] : list[Math.max(0, mates.indexOf(p)) % list.length];
  p.pos = { x: sp.x, y: 0, z: sp.z };
  p.prev = { x: sp.x, y: 0, z: sp.z };
  p.yaw = sp.yaw; p.pitch = 0; p.crouch = false; p.ground = true;
  p.hp = 100; p.alive = true; p.reloading = null; p.action = null; p.using = false;
  p.speed = 0; p.vy = 0; p.budget = 3; p.lastMoveAt = Date.now(); p.hist = []; p.recoil = 0; p.nextShotAt = 0;
  p.respawnAt = 0; p.epoch++;
  p.frozen = game.phase === 'buy';
  p.socket.emit('spawn', { x: sp.x, y: 0, z: sp.z, yaw: sp.yaw, epoch: p.epoch, frozen: p.frozen });
  emitSelf(p);
}

function resetMatch() {
  game.scores = { T: 0, CT: 0 }; game.round = 0; game.matchWinner = null;
  for (const p of teamed()) {
    p.kills = 0; p.deaths = 0; p.money = CONFIG.START_MONEY; p.respawnAt = 0;
    giveDefault(p);
  }
}

function startRound() {
  game.round++;
  game.matchWinner = null;
  setPhase('buy', CONFIG.BUY_TIME);
  for (const p of teamed()) {
    if (!p.alive) giveDefault(p);
    p.active = p.primary ? 1 : 2;
    refillAmmo(p);
    spawnPlayer(p);
  }
  assignBomb();
  emitRoster();
}

function goLive() {
  setPhase('live', CONFIG.ROUND_TIME);
  for (const p of teamed()) { p.frozen = false; emitSelf(p); }
}

function toWarmup() {
  resetBomb();
  game.scores = { T: 0, CT: 0 }; game.round = 0; game.matchWinner = null;
  setPhase('warmup');
  for (const p of teamed()) {
    p.kills = 0; p.deaths = 0; p.money = CONFIG.MAX_MONEY;
    giveDefault(p);
    spawnPlayer(p);
  }
  emitBomb();
  emitRoster();
}

function warmRespawns(now) {
  for (const p of players.values()) {
    if (p.team && !p.alive && p.respawnAt && now >= p.respawnAt) {
      p.money = CONFIG.MAX_MONEY;
      giveDefault(p);
      spawnPlayer(p);
      emitRoster();
    }
  }
}

/* ------------------------------------------------------------- TICK LOOP */
function actionTick(p, now) {
  if (!p.alive || !p.using) { if (p.action) cancelAction(p); return; }
  const b = game.bomb;
  const still = p.speed < CONFIG.PLANT_STILL_SPEED && p.ground;
  let want = null, site = null;
  if (still) {
    if (p.team === 'T' && p.hasBomb && b.state === 'carried') { site = siteAt(p.pos); if (site) want = 'plant'; }
    else if (p.team === 'CT' && b.state === 'planted' && dist2D(p.pos, b.pos) <= CONFIG.DEFUSE_RANGE) want = 'defuse';
  }
  if (!want) { if (p.action) cancelAction(p); return; }
  if (p.action && p.action.type !== want) cancelAction(p);
  if (!p.action) {
    const dur = want === 'plant' ? CONFIG.PLANT_TIME : CONFIG.DEFUSE_TIME;
    p.action = { type: want, startedAt: now, endsAt: now + dur, site };
    emitAll('action', { id: p.id, type: want, startedAt: now, endsAt: now + dur, site });
    return;
  }
  if (now >= p.action.endsAt) {
    if (want === 'plant') completePlant(p, site, now); else completeDefuse(p);
  }
}

function pickupTick() {
  const b = game.bomb;
  if (b.state !== 'dropped') return;
  for (const p of players.values()) {
    if (p.team !== 'T' || !p.alive) continue;
    if (dist2D(p.pos, b.pos) <= CONFIG.PICKUP_RANGE && Math.abs(p.pos.y - b.pos.y) < 2) {
      p.hasBomb = true; b.state = 'carried'; b.carrier = p.id; b.pos = null;
      emitBomb(); emitSelf(p);
      return;
    }
  }
}

function tickGame(now) {
  const inMatch = game.phase === 'buy' || game.phase === 'live' || game.phase === 'roundEnd';
  if (inMatch && !teamsViable()) { toWarmup(); return; }

  switch (game.phase) {
    case 'warmup':
      if (teamsViable()) { setPhase('countdown', CONFIG.COUNTDOWN_TIME); emitAll('announce', { type: 'matchStarting' }); }
      warmRespawns(now);
      break;
    case 'countdown':
      if (!teamsViable()) setPhase('warmup');
      else if (now >= game.endsAt) { resetMatch(); startRound(); }
      else warmRespawns(now);
      break;
    case 'buy':
      if (now >= game.endsAt) goLive();
      break;
    case 'live': {
      pickupTick();
      for (const p of players.values()) {
        if (game.phase !== 'live') break;
        if (p.team) actionTick(p, now);
      }
      if (game.phase !== 'live') break;
      if (game.bomb.state === 'planted' && now >= game.bomb.explodesAt) { explodeBomb(); break; }
      checkRoundEnd(now);
      break;
    }
    case 'roundEnd':
      if (now >= game.endsAt) {
        if (game.matchWinner) {
          setPhase('matchEnd', CONFIG.MATCH_END_TIME);
          emitAll('matchEnd', { winner: game.matchWinner, scores: game.scores });
        } else startRound();
      }
      break;
    case 'matchEnd':
      if (now >= game.endsAt) toWarmup();
      break;
    default: break;
  }
}

function broadcastSnapshot(now) {
  const list = [];
  for (const p of teamed()) {
    list.push({
      i: p.id, x: r2(p.pos.x), y: r2(p.pos.y), z: r2(p.pos.z), r: r3(p.yaw), p: r3(p.pitch),
      c: p.crouch ? 1 : 0, a: p.alive ? 1 : 0, t: p.team === 'T' ? 0 : 1, w: activeKey(p),
    });
  }
  if (list.length) emitAll('snap', { t: now, p: list });
}

function tick(now) {
  for (const p of players.values()) {
    if (!p.team || !p.alive) continue;
    const dx = p.pos.x - p.prev.x, dz = p.pos.z - p.prev.z, dy = p.pos.y - p.prev.y;
    p.speed += (Math.hypot(dx, dz) * CONFIG.TICK_RATE - p.speed) * 0.25;
    p.vy += (dy * CONFIG.TICK_RATE - p.vy) * 0.25;
    p.prev.x = p.pos.x; p.prev.y = p.pos.y; p.prev.z = p.pos.z;
    p.hist.push({ t: now, x: p.pos.x, y: p.pos.y, z: p.pos.z, c: p.crouch });
    if (p.hist.length > 40) p.hist.shift();

    if (p.reloading && now >= p.reloading.endsAt) {
      const key = p.reloading.key, W = WEAPONS[key], a = p.ammo[key];
      if (a) { const take = Math.min(W.mag - a.mag, a.reserve); a.mag += take; a.reserve -= take; }
      p.reloading = null;
      emitSelf(p);
    }
  }
  tickGame(now);
  if (tickCount % CONFIG.SNAPSHOT_EVERY === 0) broadcastSnapshot(now);
}

/* ---------------------------------------------------------------- SOCKETS */
io.use((socket, next) => {
  if (players.size >= CONFIG.MAX_PLAYERS) return next(new Error(`Server full (${CONFIG.MAX_PLAYERS}/${CONFIG.MAX_PLAYERS} players)`));
  next();
});

io.on('connection', (socket) => {
  const p = newPlayer(socket);
  players.set(p.id, p);
  socket.join(ROOM);

  socket.use((packet, next) => {
    p.msgs++;
    if (p.msgs > CONFIG.MAX_MSGS_PER_SEC) return;   // flood protection: silently drop
    next();
  });

  socket.emit('init', {
    id: p.id, config: PUBLIC_CONFIG, map: MAP, roster: rosterPayload(),
    phase: phasePayload(), bomb: bombPayload(), serverTime: Date.now(),
  });
  emitRoster();
  console.log(`[+] connection #${p.id} (${socket.handshake.address}) - ${players.size}/${CONFIG.MAX_PLAYERS}`);

  /* ---- lobby / team selection ---- */
  socket.on('join', (d, cb) => {
    const reply = typeof cb === 'function' ? cb : () => {};
    d = d && typeof d === 'object' ? d : {};
    let want = d.team === 'T' || d.team === 'CT' ? d.team : null;
    if (!want) want = teamCount('T') <= teamCount('CT') ? 'T' : 'CT';
    const changing = p.team !== want;

    if (changing && teamCount(want) >= CONFIG.MAX_PER_TEAM) {
      return reply({ ok: false, error: `${want} team is full (${CONFIG.MAX_PER_TEAM}/${CONFIG.MAX_PER_TEAM})` });
    }
    if (p.team && changing && p.alive && game.phase === 'live') {
      return reply({ ok: false, error: 'Cannot switch teams while alive in a live round' });
    }

    let name = sanitizeName(d.name) || `Player${p.id}`;
    const taken = (n) => [...players.values()].some((q) => q !== p && q.name === n);
    if (taken(name)) { let i = 2; while (taken(`${name.slice(0, 13)}(${i})`)) i++; name = `${name.slice(0, 13)}(${i})`; }
    p.name = name;

    if (changing) {
      const first = !p.team;
      if (p.hasBomb) dropBomb(p);
      cancelAction(p);
      p.team = want;
      if (first) { p.kills = 0; p.deaths = 0; p.money = isWarm() ? CONFIG.MAX_MONEY : CONFIG.START_MONEY; }
      giveDefault(p);
      if (isWarm() || game.phase === 'buy') { spawnPlayer(p); ensureBomb(); }
      else { p.alive = false; p.hp = 0; emitSelf(p); }
    }
    emitRoster();
    console.log(`[join] ${p.name} -> ${p.team}  (T:${teamCount('T')} CT:${teamCount('CT')})`);
    reply({ ok: true, id: p.id, name: p.name, team: p.team, spectating: !p.alive });
  });

  /* ---- movement (client-predicted, server-validated) ---- */
  socket.on('move', (d) => {
    if (!p.team || !p.alive || p.frozen || !d || d.e !== p.epoch) return;
    const x = +d.x, y = +d.y, z = +d.z;
    if (!Number.isFinite(x + y + z)) return;
    const now = Date.now();
    const dt = Math.min(0.25, (now - p.lastMoveAt) / 1000);
    p.lastMoveAt = now;
    p.budget = Math.min(3, p.budget + dt * MOVEMENT.runSpeed * 1.35);

    const crouch = !!d.c;
    const h = crouch ? MOVEMENT.crouchHeight : MOVEMENT.standHeight;
    const dist = Math.hypot(x - p.pos.x, z - p.pos.z);
    const B = MAP.bounds;
    const bad = dist > p.budget || x < B.minX || x > B.maxX || z < B.minZ || z > B.maxZ ||
      y < -0.2 || y > 14 || (y - p.pos.y) > (8.5 * dt + 0.7) || collidesWorld(x, y, z, h);
    if (bad) {
      p.epoch++; p.budget = 3;
      socket.emit('correct', { x: p.pos.x, y: p.pos.y, z: p.pos.z, epoch: p.epoch });
      return;
    }
    p.budget -= dist;
    p.pos.x = x; p.pos.y = y; p.pos.z = z;
    p.yaw = num(d.yaw, p.yaw);
    p.pitch = clamp(num(d.pitch, p.pitch), -1.55, 1.55);
    p.crouch = crouch;
    p.ground = !!d.g;
  });

  /* ---- combat ---- */
  socket.on('shoot', (d) => handleShoot(p, d && typeof d === 'object' ? d : {}));

  socket.on('reload', () => {
    if (p.alive && !p.frozen) startReload(p, Date.now());
  });

  socket.on('switch', (slot) => {
    slot = Number(slot);
    if (!p.alive || ![1, 2, 3].includes(slot) || p.active === slot) return;
    if (slot === 1 && !p.primary) return;
    p.active = slot; p.reloading = null; p.nextShotAt = Date.now() + 250;
    emitSelf(p);
  });

  socket.on('buy', (item, cb) => handleBuy(p, item, cb));

  socket.on('use', (down) => {
    p.using = down === true || (down && down.down === true);
    if (!p.using) cancelAction(p);
  });

  /* ---- client-side ping meter + interpolation setting (used for lag compensation) ---- */
  socket.on('pingCheck', (cb) => { if (typeof cb === 'function') cb(); });
  socket.on('settings', (d) => { if (d && Number.isFinite(+d.interp)) p.interp = clamp(+d.interp, 20, 150); });

  /* ---- disconnect ---- */
  socket.on('disconnect', () => {
    if (p.hasBomb) dropBomb(p);
    cancelAction(p);
    players.delete(p.id);
    console.log(`[-] ${p.name || '#' + p.id} left - ${players.size}/${CONFIG.MAX_PLAYERS}`);
    emitRoster();
    if (p.team) { ensureBomb(); checkRoundEnd(Date.now()); }
  });
});

/* once per second: flood counters, ping probes, roster refresh */
setInterval(() => {
  const t = Date.now();
  for (const p of players.values()) {
    p.msgs = 0;
    if (p.team) {
      p.socket.timeout(900).emit('pingProbe', t, (err) => { if (!err) p.ping = Math.min(999, Date.now() - t); });
    }
  }
  if (players.size) emitRoster();
}, 1000);

/* ---------------------------------------------------------- HTTP / STATIC */
app.disable('x-powered-by');

let threeDir = path.join(__dirname, 'node_modules', 'three');
try { threeDir = path.dirname(require.resolve('three/package.json')); } catch (e) { /* fall back to default */ }
const publicDir = path.join(__dirname, 'public');

app.use('/vendor/three', express.static(threeDir, { maxAge: '1d' }));   // build/three.module.js, examples/jsm/...
app.use(express.static(publicDir, { maxAge: 0 }));

app.get('/api/status', (req, res) => {
  res.json({ players: players.size, max: CONFIG.MAX_PLAYERS, phase: game.phase, round: game.round, scores: game.scores });
});

app.get('/', (req, res) => {
  res.status(200).type('text/plain').send(
    'LAN Strike server is running, but public/index.html was not found.\nAdd the client files (Step 2) to the public/ folder.'
  );
});

/* ------------------------------------------------------------------ START */
server.on('connection', (s) => s.setNoDelay(true));   // disable Nagle for low latency

function printBanner() {
  const addrs = getLanAddresses();
  const line = '='.repeat(64);
  console.log('\n' + line);
  console.log('  LAN STRIKE server online  (60 Hz tick, max 12 players)');
  console.log(line);
  if (addrs.length) {
    console.log('  Tell the other players to open this in their browser:\n');
    addrs.forEach((a, i) => {
      const tag = i === 0 ? '   <-- share this one' : (a.virtual ? '   (virtual adapter)' : '');
      console.log(`     http://${a.address}:${CONFIG.PORT}   [${a.name}]${tag}`);
    });
  } else {
    console.log('  No LAN IPv4 address found - connect to Wi-Fi/Ethernet or start a hotspot.');
  }
  console.log(`\n     http://localhost:${CONFIG.PORT}   (this machine)`);
  console.log(line + '\n');
  if (!fs.existsSync(path.join(threeDir, 'build', 'three.module.js'))) {
    console.warn('  [!] three.js not found in node_modules - run "npm install" first.\n');
  }
  if (!fs.existsSync(path.join(publicDir, 'index.html'))) {
    console.warn('  [!] public/index.html missing - the client files (Step 2) are not installed yet.\n');
  }
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') console.error(`Port ${CONFIG.PORT} is already in use. Set another with PORT=3001 node server.js`);
  else console.error(err);
  process.exit(1);
});

server.listen(CONFIG.PORT, CONFIG.HOST, () => {
  printBanner();
  const TICK_MS = 1000 / CONFIG.TICK_RATE;
  let nextTick = performance.now();
  (function loop() {
    const t = performance.now();
    if (t - nextTick > 250) nextTick = t;           // never spiral after a stall
    while (t >= nextTick) {
      try { tick(Date.now()); } catch (err) { console.error('tick error:', err); }
      tickCount++;
      nextTick += TICK_MS;
    }
    setTimeout(loop, Math.max(1, Math.floor(nextTick - performance.now())));
  })();
});

process.on('SIGINT', () => { console.log('\nShutting down...'); io.close(); server.close(); process.exit(0); });
