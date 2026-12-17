import * as THREE from 'three';
import { PointerLockControls } from 'three/addons/controls/PointerLockControls.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/* ============================================================================
 *  LAN STRIKE client - Three.js renderer, FPS controls, HUD, networking.
 *  Everything (three.js, socket.io) is served by the local server: 100% offline.
 * ========================================================================== */

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const socket = io({ transports: ['websocket'] });

/* ---------------------------------------------------------------- SETTINGS (saved in this browser) */
const PRESETS = {
  potato: { renderScale: 0.5,  shadows: 0, fancy: false, bloom: false, particles: false, aa: false, texSize: 128, shadowRate: 8, fog: false, outlines: false, effects: false, shaders: 'off',  fxaa: false, ibl: false, animSites: false },
  low:    { renderScale: 0.75, shadows: 0, fancy: false, bloom: false, particles: false, aa: false, texSize: 128, shadowRate: 4, fog: true,  outlines: false, effects: true,  shaders: 'off',  fxaa: false, ibl: false, animSites: false },
  medium: { renderScale: 1.0,  shadows: 1, fancy: false, bloom: false, particles: true,  aa: false, texSize: 256, shadowRate: 2, fog: true,  outlines: true,  effects: true,  shaders: 'off',  fxaa: false, ibl: false, animSites: true },
  high:   { renderScale: 1.0,  shadows: 2, fancy: true,  bloom: false, particles: true,  aa: true,  texSize: 256, shadowRate: 1, fog: true,  outlines: true,  effects: true,  shaders: 'on',   fxaa: false, ibl: true,  animSites: true },
  ultra:  { renderScale: 1.25, shadows: 3, fancy: true,  bloom: true,  particles: true,  aa: true,  texSize: 256, shadowRate: 1, fog: true,  outlines: true,  effects: true,  shaders: 'full', fxaa: true,  ibl: true,  animSites: true },
};
const DEFAULT_BINDS = { forward: 'KeyW', back: 'KeyS', left: 'KeyA', right: 'KeyD', jump: 'Space', crouch: 'ControlLeft', walk: 'ShiftLeft',
  use: 'KeyE', reload: 'KeyR', buy: 'KeyB', scoreboard: 'Tab', primary: 'Digit1', pistol: 'Digit2', knife: 'Digit3', lastWeapon: 'KeyQ',
  dropBomb: 'KeyG', chatAll: 'KeyY', chatTeam: 'KeyU', radio: 'KeyZ', menu: 'KeyM' };
/** Picks a first-run graphics preset from the GPU name, CPU cores and memory. */
function detectPreset() {
  try {
    const cv = document.createElement('canvas');
    const gl = cv.getContext('webgl') || cv.getContext('experimental-webgl');
    if (!gl) return 'potato';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const name = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : '';
    const lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext();
    const cores = navigator.hardwareConcurrency || 4, mem = navigator.deviceMemory || 4;
    if (/swiftshader|llvmpipe|software|basic render/i.test(name)) return 'potato';
    if (/rtx|radeon rx|geforce gtx 1[0-9]{3}|apple m|arc a[5-7]/i.test(name) && cores >= 6) return 'high';
    if (/geforce|nvidia|radeon rx|quadro|apple/i.test(name)) return cores >= 6 ? 'medium' : 'low';
    if (/iris xe|iris plus|uhd 7|arc/i.test(name) && cores >= 8 && mem >= 8) return 'medium';
    return cores <= 4 || mem <= 4 ? 'low' : 'medium';
  } catch (e) { return 'low'; }
}
const DEFAULT_SET = { v: 2, preset: 'medium', ...PRESETS.medium, fpsCap: 0, adaptive: true, meter: 'simple',
  interp: 50, interpAuto: false, sendRate: 60, netRate: 60, fov: 75, sens: 1, volume: 0.8, brightness: 1, hudScale: 1,
  xhColor: '#8dff4a', xhSize: 8, xhThick: 2, xhDot: false, xhDynamic: true, radar: true, radarSize: 170, radarRotate: true,
  killfeed: true, chat: true, hitSound: true, dmgIndicator: true, viewmodel: true, bob: true,
  look: 'natural', sharpen: 0.25, grain: 0.025, vignette: 0.25, chromatic: true, dmgNumbers: true,
  crouchToggle: false, walkToggle: false, wheelSwitch: true, binds: { ...DEFAULT_BINDS } };
const SET = { ...DEFAULT_SET };
let autoPicked = null;
try {
  const saved = JSON.parse(localStorage.getItem('lanstrike.settings') || 'null');
  if (saved) Object.assign(SET, saved);
  if (!saved || saved.v !== 2) { autoPicked = detectPreset(); Object.assign(SET, { v: 2, preset: autoPicked }, PRESETS[autoPicked]); }
} catch (e) { autoPicked = detectPreset(); Object.assign(SET, { preset: autoPicked }, PRESETS[autoPicked]); }
SET.binds = Object.assign({}, DEFAULT_BINDS, SET.binds || {});
if (/[?&]safe\b/.test(String(location.search || ''))) { Object.assign(SET, { preset: 'potato' }, PRESETS.potato); autoPicked = 'potato (safe mode)'; }   // open the page with ?safe to reset graphics
const saveSet = () => { try { localStorage.setItem('lanstrike.settings', JSON.stringify(SET)); } catch (e) { /* ignore */ } };
let composer = null, master = null, autoScale = 1;

let CFG = null, MAP = null, myId = null, myTeam = null;
const S = {
  joined: false, alive: false, hp: 100, armor: 0, helmet: false, money: 0,
  primary: null, pistol: null, active: 2, weapon: 'usp', ammo: {}, reloading: null, hasBomb: false, frozen: true,
  epoch: 0, phase: 'warmup', round: 0, endsAt: 0, scores: { T: 0, CT: 0 }, matchWinner: null,
  bomb: { state: 'none' }, action: null,
};
let clockOffset = 0, clockInit = false;
const serverNow = () => Date.now() + clockOffset;
const rosterById = new Map();
let rosterData = { players: [], counts: { T: 0, CT: 0 }, max: 12 };
let netPing = 0;

/* ---------------------------------------------------------------- THREE.JS */
const renderer = new THREE.WebGLRenderer({ canvas: $('game'), antialias: SET.aa, alpha: false, stencil: false, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.shadowMap.autoUpdate = false;   // shadows refresh at the user's chosen rate
renderer.toneMapping = THREE.NoToneMapping;
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9fc8e8);
scene.fog = new THREE.Fog(0x9fc8e8, 70, 170);
const camera = new THREE.PerspectiveCamera(75, 1, 0.05, 300);
camera.rotation.order = 'YXZ';
scene.add(camera);
const flashLight = new THREE.PointLight(0xffc870, 0, 9);
flashLight.position.set(0.2, -0.1, -0.8);
camera.add(flashLight);
const controls = new PointerLockControls(camera, renderer.domElement);

const hemi = new THREE.HemisphereLight(0xcfe8ff, 0x8a7452, 0.95);
scene.add(hemi);
const sun = new THREE.DirectionalLight(0xfff1d0, 1.1);
sun.position.set(-30, 60, 20);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -62, right: 62, top: 62, bottom: -62, near: 1, far: 160 });
sun.shadow.bias = -0.0004;
scene.add(sun);

function resize() {
  applyPixelRatio();
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();

const matCache = {};
const mat = (c) => matCache[c] || (matCache[c] = new THREE.MeshLambertMaterial({ color: c }));
const geoCache = {};
function boxMesh(w, h, d, color, x = 0, y = 0, z = 0) {
  const k = `${w}|${h}|${d}`;
  const m = new THREE.Mesh(geoCache[k] || (geoCache[k] = new THREE.BoxGeometry(w, h, d)), mat(color));   // geometries are shared
  m.position.set(x, y, z);
  return m;
}
function textSprite(text, color, scale = 1, onTop = false) {
  const c = document.createElement('canvas'); c.width = 512; c.height = 128;
  const g = c.getContext('2d');
  g.font = 'bold 64px Segoe UI, Arial'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.lineWidth = 10; g.strokeStyle = 'rgba(0,0,0,.8)'; g.strokeText(text, 256, 64);
  g.fillStyle = color; g.fillText(text, 256, 64);
  const t = new THREE.CanvasTexture(c);
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: t, transparent: true, depthTest: !onTop, fog: false }));
  s.scale.set(4 * scale, 1 * scale, 1);
  if (onTop) s.renderOrder = 10;
  return s;
}

/* ---------------------------------------------------------------- MAP/COLLISION */
let SOL = [];
/* procedural textures (no image files needed) */
const TEX = {};
let floorRep = null, texSizeBuilt = SET.texSize;
function makeTex(kind) {
  if (TEX[kind]) return TEX[kind];
  const SZ = SET.texSize === 128 ? 128 : 256;
  const c = document.createElement('canvas'); c.width = c.height = SZ;
  const g = c.getContext('2d'); g.scale(SZ / 256, SZ / 256);
  const speck = (n, a, maxS = 3) => {
    for (let i = 0; i < n; i++) {
      g.fillStyle = Math.random() < 0.5 ? `rgba(0,0,0,${a})` : `rgba(255,255,255,${a * 1.2})`;
      const s = 1 + Math.random() * maxS; g.fillRect(Math.random() * 256, Math.random() * 256, s, s);
    }
  };
  switch (kind) {
    case 'plaster':
      g.fillStyle = '#ece4d4'; g.fillRect(0, 0, 256, 256); speck(3500, 0.07);
      g.strokeStyle = 'rgba(0,0,0,0.09)'; g.lineWidth = 2;
      for (let y = 0; y < 256; y += 64) {
        g.beginPath(); g.moveTo(0, y); g.lineTo(256, y); g.stroke();
        for (let x = (y / 64) % 2 ? 0 : 64; x < 256; x += 128) { g.beginPath(); g.moveTo(x, y); g.lineTo(x, y + 64); g.stroke(); }
      }
      break;
    case 'wood':
      g.fillStyle = '#e2c096'; g.fillRect(0, 0, 256, 256);
      for (let i = 0; i < 260; i++) { g.fillStyle = `rgba(70,35,10,${Math.random() * 0.09})`; g.fillRect(Math.random() * 256, 0, 1 + Math.random() * 2, 256); }
      g.strokeStyle = 'rgba(60,30,10,0.5)'; g.lineWidth = 3;
      for (let x = 64; x < 256; x += 64) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, 256); g.stroke(); }
      g.lineWidth = 16; g.strokeRect(8, 8, 240, 240);
      g.lineWidth = 8; g.beginPath(); g.moveTo(16, 16); g.lineTo(240, 240); g.moveTo(240, 16); g.lineTo(16, 240); g.stroke();
      break;
    case 'stone':
      g.fillStyle = '#eadfca'; g.fillRect(0, 0, 256, 256); speck(3000, 0.08);
      g.strokeStyle = 'rgba(0,0,0,0.2)'; g.lineWidth = 3;
      for (let i = 0; i <= 256; i += 64) { g.beginPath(); g.moveTo(i, 0); g.lineTo(i, 256); g.moveTo(0, i); g.lineTo(256, i); g.stroke(); }
      break;
    case 'metal':
      g.fillStyle = '#d4dade'; g.fillRect(0, 0, 256, 256);
      for (let y = 0; y < 256; y += 32) { g.fillStyle = y % 64 ? 'rgba(0,0,0,0.12)' : 'rgba(255,255,255,0.18)'; g.fillRect(0, y, 256, 16); }
      speck(1500, 0.08, 2);
      g.fillStyle = 'rgba(0,0,0,0.35)'; for (let x = 16; x < 256; x += 64) for (let y = 16; y < 256; y += 64) { g.beginPath(); g.arc(x, y, 3, 0, 6.3); g.fill(); }
      break;
    default: // sand
      g.fillStyle = '#f2e6c4'; g.fillRect(0, 0, 256, 256);
      for (let i = 0; i < 160; i++) { g.fillStyle = `rgba(${Math.random() < 0.5 ? '120,90,40' : '255,255,255'},0.05)`; g.beginPath(); g.arc(Math.random() * 256, Math.random() * 256, 8 + Math.random() * 36, 0, 6.3); g.fill(); }
      speck(5000, 0.06);
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = Math.min(SET.fancy ? 8 : 2, renderer.capabilities.getMaxAnisotropy());
  if (kind === 'sand' && floorRep) t.repeat.set(floorRep[0], floorRep[1]);
  TEX[kind] = t;
  return t;
}
const SMAT = {};
function solidMat(color, kind) {
  const key = color + kind + (SET.fancy ? 'f' : 'l');
  if (SMAT[key]) return SMAT[key];
  SMAT[key] = SET.fancy
    ? new THREE.MeshStandardMaterial({ color, map: makeTex(kind), bumpMap: makeTex(kind), bumpScale: 0.8, roughness: 0.95, metalness: kind === 'metal' ? 0.35 : 0, vertexColors: true })
    : new THREE.MeshLambertMaterial({ color, vertexColors: true });
  return SMAT[key];
}
const worldMeshes = [];
let outlineMesh = null;
function refreshWorldMaterials() { for (const e of worldMeshes) e.mesh.material = solidMat(e.color, e.tex); }
function rebuildTextures() {
  for (const k of Object.keys(TEX)) { TEX[k].dispose(); delete TEX[k]; }
  for (const k of Object.keys(SMAT)) { SMAT[k].dispose(); delete SMAT[k]; }
  texSizeBuilt = SET.texSize;
  refreshWorldMaterials();
}
/** Box with tiled UVs, world-space position and baked vertex "ambient occlusion" (darker near the ground). */
function boxGeo(w, h, d, tile, cx, cy, cz) {
  const g = new THREE.BoxGeometry(w, h, d), uv = g.attributes.uv;
  const dims = [[d, h], [d, h], [w, d], [w, d], [w, h], [w, h]];
  for (let f = 0; f < 6; f++) for (let i = 0; i < 4; i++) { const k = f * 4 + i; uv.setXY(k, uv.getX(k) * dims[f][0] / tile, uv.getY(k) * dims[f][1] / tile); }
  g.translate(cx, cy, cz);
  const pos = g.attributes.position, col = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) { const f = 0.68 + 0.32 * Math.min(1, pos.getY(i) / 2.6); col[i * 3] = col[i * 3 + 1] = col[i * 3 + 2] = f; }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

/* sky dome, sun, clouds, drifting dust */
let skyGroup = null, cloudGroup = null, dust = null, skyDome = null, skyMatCanvas = null;
const siteMarks = [];
function addSky() {
  skyGroup = new THREE.Group(); scene.add(skyGroup);
  const c = document.createElement('canvas'); c.width = 4; c.height = 256;
  const g = c.getContext('2d'), gr = g.createLinearGradient(0, 0, 0, 256);
  [[0, '#3a78bf'], [0.4, '#8fc0e6'], [0.5, '#d6e6f0'], [0.56, '#e9dcc0'], [1, '#d8c79d']].forEach(([o, col]) => gr.addColorStop(o, col));
  g.fillStyle = gr; g.fillRect(0, 0, 4, 256);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  skyMatCanvas = new THREE.MeshBasicMaterial({ map: t, side: THREE.BackSide, fog: false, depthWrite: false });
  skyDome = new THREE.Mesh(new THREE.SphereGeometry(220, 20, 12), skyMatCanvas);
  skyDome.renderOrder = 100; skyGroup.add(skyDome);      // drawn last: pixels covered by walls are skipped by the depth test

  const radial = (size, stops) => {
    const cv = document.createElement('canvas'); cv.width = cv.height = size; const x = cv.getContext('2d');
    const rg = x.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    stops.forEach(([o, col]) => rg.addColorStop(o, col)); x.fillStyle = rg; x.fillRect(0, 0, size, size);
    const tx = new THREE.CanvasTexture(cv); tx.colorSpace = THREE.SRGBColorSpace; return tx;
  };
  const sunSp = new THREE.Sprite(new THREE.SpriteMaterial({ map: radial(128, [[0, 'rgba(255,255,240,1)'], [0.25, 'rgba(255,240,200,0.9)'], [1, 'rgba(255,220,150,0)']]), blending: THREE.AdditiveBlending, fog: false, depthWrite: false }));
  sunSp.scale.set(70, 70, 1); sunSp.position.copy(sun.position).normalize().multiplyScalar(200); skyGroup.add(sunSp);

  cloudGroup = new THREE.Group(); skyGroup.add(cloudGroup);
  const cloudTex = radial(128, [[0, 'rgba(255,255,255,0.95)'], [0.5, 'rgba(255,255,255,0.5)'], [1, 'rgba(255,255,255,0)']]);
  for (let i = 0; i < 12; i++) {
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: cloudTex, transparent: true, opacity: 0.8, fog: false, depthWrite: false }));
    const a = Math.random() * Math.PI * 2, r = 110 + Math.random() * 70;
    sp.position.set(Math.cos(a) * r, 55 + Math.random() * 45, Math.sin(a) * r);
    sp.scale.set(50 + Math.random() * 50, 14 + Math.random() * 10, 1); cloudGroup.add(sp);
  }
  const N = 220, pos = new Float32Array(N * 3);
  for (let i = 0; i < N * 3; i++) pos[i] = (Math.random() - 0.5) * 36;
  const dg = new THREE.BufferGeometry(); dg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  dust = new THREE.Points(dg, new THREE.PointsMaterial({ color: 0xfff3d0, size: 0.07, transparent: true, opacity: 0.4, depthWrite: false, fog: false }));
  scene.add(dust);
}
function updateAtmosphere(dt) {
  if (!skyGroup) return;
  const tt = performance.now() / 1000;
  if (skyMatShader) skyMatShader.uniforms.uTime.value = tt;
  for (const m of siteMarks) if (m.fx.visible) m.fx.material.uniforms.uTime.value = tt;
  skyGroup.position.copy(camera.position);
  if (SET.particles) { cloudGroup.rotation.y += dt * 0.004; dust.position.copy(camera.position); dust.rotation.y += dt * 0.03; }
}

/* The whole map becomes ~10 merged meshes (one draw call each) instead of 46+ separate boxes. */
function buildWorld() {
  const f = MAP.floor, fw = f.maxX - f.minX, fd = f.maxZ - f.minZ;
  floorRep = [fw / 8, fd / 8];
  const fg = new THREE.PlaneGeometry(fw, fd);
  fg.setAttribute('color', new THREE.BufferAttribute(new Float32Array(fg.attributes.position.count * 3).fill(1), 3));
  const floor = new THREE.Mesh(fg, mat(f.color));
  floor.rotation.x = -Math.PI / 2;
  floor.position.set((f.maxX + f.minX) / 2, 0, (f.maxZ + f.minZ) / 2);
  floor.receiveShadow = true; floor.matrixAutoUpdate = false; floor.updateMatrix();
  scene.add(floor);
  worldMeshes.push({ mesh: floor, color: 0xffffff, tex: 'sand' });

  for (const d of MAP.decals) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(d.x2 - d.x1, d.z2 - d.z1), new THREE.MeshLambertMaterial({ color: d.color, transparent: true, opacity: 0.55 }));
    m.rotation.x = -Math.PI / 2;
    m.position.set((d.x1 + d.x2) / 2, 0.03, (d.z1 + d.z2) / 2);
    m.receiveShadow = true; m.matrixAutoUpdate = false; m.updateMatrix();
    scene.add(m);
  }
  SOL = [];
  const groups = {}, edgeGeos = [];
  for (const s of MAP.solids) {
    SOL.push([s.min[0], s.min[1], s.min[2], s.max[0], s.max[1], s.max[2]]);
    const w = s.max[0] - s.min[0], h = s.max[1] - s.min[1], d = s.max[2] - s.min[2];
    const tex = s.kind === 'crate' ? (s.color === 0x5c6b73 ? 'metal' : 'wood') : (s.kind === 'platform' || s.kind === 'stairs') ? 'stone' : 'plaster';
    const tile = s.kind === 'crate' ? Math.max(w, d, 1.2) : tex === 'stone' ? 2 : 3;
    const geo = boxGeo(w, h, d, tile, (s.max[0] + s.min[0]) / 2, (s.max[1] + s.min[1]) / 2, (s.max[2] + s.min[2]) / 2);
    const key = s.color + '|' + tex;
    (groups[key] || (groups[key] = { color: s.color, tex, geos: [] })).geos.push(geo);
    edgeGeos.push(new THREE.EdgesGeometry(geo));
  }
  for (const gp of Object.values(groups)) {
    const m = new THREE.Mesh(mergeGeometries(gp.geos, false), mat(gp.color));
    m.castShadow = true; m.receiveShadow = true; m.matrixAutoUpdate = false; m.updateMatrix();
    scene.add(m); worldMeshes.push({ mesh: m, color: gp.color, tex: gp.tex });
    gp.geos.forEach((x) => x.dispose());
  }
  outlineMesh = new THREE.LineSegments(mergeGeometries(edgeGeos, false), new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.28 }));
  outlineMesh.matrixAutoUpdate = false; scene.add(outlineMesh);
  edgeGeos.forEach((x) => x.dispose());

  for (const l of MAP.labels) {
    const sp = textSprite(l.text, '#ffffff', 1.6);
    sp.position.set(l.x, 6.5, l.z);
    scene.add(sp);
  }
  for (const [name, s] of Object.entries(MAP.sites)) {
    const ring = new THREE.Mesh(new THREE.RingGeometry(3.2, 3.7, 40), new THREE.MeshBasicMaterial({ color: 0xff4d3d, transparent: true, opacity: 0.7, side: THREE.DoubleSide }));
    ring.rotation.x = -Math.PI / 2; ring.position.set(s.center[0], 0.06, s.center[1]);
    scene.add(ring);
    const fxq = new THREE.Mesh(new THREE.PlaneGeometry(9, 9), new THREE.ShaderMaterial({ uniforms: { uTime: { value: 0 } }, vertexShader: VERT_UV, fragmentShader: SITE_FRAG, transparent: true, depthWrite: false }));
    fxq.rotation.x = -Math.PI / 2; fxq.position.set(s.center[0], 0.07, s.center[1]); fxq.visible = false; scene.add(fxq);
    siteMarks.push({ ring, fx: fxq });
    const t = textSprite(name, '#ff6a5a', 1.2); t.position.set(s.center[0], 1.4, s.center[1]); scene.add(t);
  }
  addSky();
  refreshWorldMaterials();
}

const COL_R = 0.3;
function collides(x, y, z, h) {
  const y0 = y + 0.02, y1 = y + h;
  for (const s of SOL) {
    if (x + COL_R > s[0] && x - COL_R < s[3] && z + COL_R > s[2] && z - COL_R < s[5] && y1 > s[1] && y0 < s[4]) return true;
  }
  return false;
}
function floorY(x, z, maxY) {
  let f = 0;
  for (const s of SOL) {
    if (x + COL_R > s[0] && x - COL_R < s[3] && z + COL_R > s[2] && z - COL_R < s[5] && s[4] <= maxY + 1e-6 && s[4] > f) f = s[4];
  }
  return f;
}
function siteAt(x, z, y) {
  if (y > 2.5) return null;
  for (const [n, s] of Object.entries(MAP.sites)) if (x >= s.min[0] && x <= s.max[0] && z >= s.min[1] && z <= s.max[1]) return n;
  return null;
}

/* ---------------------------------------------------------------- AUDIO (synthesised, no files) */
let actx = null, noiseBuf = null;
function audio() {
  if (!actx) {
    actx = new (window.AudioContext || window.webkitAudioContext)();
    master = actx.createGain(); master.gain.value = SET.volume; master.connect(actx.destination);
    noiseBuf = actx.createBuffer(1, actx.sampleRate, actx.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }
  if (actx.state === 'suspended') actx.resume();
  return actx;
}
function noise(vol, dur, freq, type = 'lowpass') {
  if (!actx || vol < 0.01) return;
  const src = actx.createBufferSource(); src.buffer = noiseBuf;
  const f = actx.createBiquadFilter(); f.type = type; f.frequency.value = freq;
  const g = actx.createGain(); const t = actx.currentTime;
  g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  src.connect(f); f.connect(g); g.connect(master);
  src.start(t, Math.random() * 0.5); src.stop(t + dur + 0.02);
}
function tone(freq, dur, vol, type = 'sine', slideTo = null) {
  if (!actx || vol < 0.01) return;
  const o = actx.createOscillator(); o.type = type; const g = actx.createGain(); const t = actx.currentTime;
  o.frequency.setValueAtTime(freq, t);
  if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t + dur);
  g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  o.connect(g); g.connect(master); o.start(t); o.stop(t + dur + 0.02);
}
const distVol = (x, y, z) => 1 / (1 + 0.07 * Math.hypot(camera.position.x - x, camera.position.y - y, camera.position.z - z));
function sfx(name, pos) {
  if (!actx) return;
  const v = pos ? distVol(pos.x, pos.y, pos.z) : 1;
  switch (name) {
    case 'glock': case 'usp': noise(0.5 * v, 0.12, 3200); tone(160, 0.08, 0.3 * v, 'square', 60); break;
    case 'ak47': noise(0.85 * v, 0.2, 2400); tone(110, 0.12, 0.45 * v, 'sawtooth', 50); break;
    case 'm4a4': noise(0.7 * v, 0.16, 3000); tone(130, 0.1, 0.35 * v, 'sawtooth', 60); break;
    case 'awp': noise(1.0 * v, 0.5, 1500); tone(70, 0.35, 0.7 * v, 'sawtooth', 30); break;
    case 'knife': noise(0.3 * v, 0.1, 6000, 'highpass'); break;
    case 'step': noise(0.18 * v, 0.07, 500); break;
    case 'reload': noise(0.25 * v, 0.05, 4000, 'highpass'); tone(520, 0.05, 0.12 * v, 'square'); break;
    case 'click': tone(900, 0.03, 0.15, 'square'); break;
    case 'hit': tone(1400, 0.06, 0.3, 'triangle'); break;
    case 'kill': tone(900, 0.1, 0.3, 'triangle'); tone(1300, 0.12, 0.3, 'triangle'); break;
    case 'hurt': noise(0.5, 0.12, 700); tone(200, 0.12, 0.3, 'square', 90); break;
    case 'buy': tone(700, 0.08, 0.25, 'triangle'); tone(1000, 0.1, 0.25, 'triangle'); break;
    case 'beep': tone(1750, 0.09, 0.45 * v, 'square'); break;
    case 'explode': noise(1.0, 1.6, 700); tone(60, 1.2, 0.9, 'sawtooth', 25); break;
    case 'plant': tone(600, 0.08, 0.3, 'square'); break;
    default: break;
  }
}

/* ---------------------------------------------------------------- WEAPON MODELS */
function gunModel(key) {
  const g = new THREE.Group();
  const add = (w, h, d, c, x, y, z) => { const m = boxMesh(w, h, d, c, x, y, z); g.add(m); return m; };
  let muzzleZ = -0.3;
  switch (key) {
    case 'glock': case 'usp':
      add(0.045, 0.06, 0.26, key === 'glock' ? 0x2a2a2a : 0x555a60, 0, 0.02, -0.13); add(0.04, 0.11, 0.055, 0x222222, 0, -0.06, -0.01); muzzleZ = -0.28; break;
    case 'ak47':
      add(0.055, 0.08, 0.5, 0x2e2e2e, 0, 0, -0.28); add(0.05, 0.07, 0.22, 0x7a4a22, 0, -0.005, 0.1);
      add(0.06, 0.06, 0.28, 0x8a5a2b, 0, -0.01, -0.62); add(0.035, 0.17, 0.08, 0x3a3a3a, 0, -0.12, -0.3);
      add(0.022, 0.022, 0.25, 0x1a1a1a, 0, 0.01, -0.9); muzzleZ = -1.04; break;
    case 'm4a4':
      add(0.055, 0.085, 0.55, 0x30343a, 0, 0, -0.3); add(0.05, 0.07, 0.2, 0x25282c, 0, -0.01, 0.1);
      add(0.06, 0.06, 0.3, 0x3a3f46, 0, 0, -0.68); add(0.035, 0.16, 0.07, 0x1f2226, 0, -0.12, -0.28);
      add(0.03, 0.04, 0.12, 0x20242a, 0, 0.065, -0.2); add(0.02, 0.02, 0.2, 0x151515, 0, 0.01, -0.93); muzzleZ = -1.04; break;
    case 'awp':
      add(0.06, 0.09, 0.7, 0x4b5b3a, 0, 0, -0.3); add(0.05, 0.08, 0.28, 0x3a4730, 0, -0.01, 0.2);
      add(0.03, 0.03, 0.6, 0x1c1c1c, 0, 0.01, -0.95); add(0.045, 0.045, 0.3, 0x111111, 0, 0.09, -0.3);
      add(0.03, 0.12, 0.06, 0x222222, 0, -0.1, -0.3); muzzleZ = -1.27; break;
    default: // knife
      add(0.014, 0.05, 0.3, 0xc8d0d8, 0, 0, -0.2); add(0.03, 0.035, 0.12, 0x222222, 0, -0.01, 0.02); muzzleZ = -0.35;
  }
  g.userData.muzzle = new THREE.Vector3(0, 0.01, muzzleZ);
  return g;
}

/* viewmodel */
const vm = new THREE.Group();
camera.add(vm);
const vmBase = new THREE.Vector3(0.2, -0.2, -0.42);
vm.position.copy(vmBase);
let vmGun = null, vmFlash = null, flashTime = 0, vmKick = 0, vmSwitch = 0, bobT = 0;
const handMesh = boxMesh(0.07, 0.07, 0.12, 0xe0b48a, 0, -0.03, 0.02);
const armMesh = boxMesh(0.09, 0.09, 0.5, 0x4a5a3a, 0.01, -0.07, 0.3);
function setViewWeapon(key) {
  if (vmGun) vm.remove(vmGun);
  vmGun = gunModel(key);
  vmGun.add(handMesh); vmGun.add(armMesh);
  vmFlash = boxMesh(0.09, 0.09, 0.05, 0xffe9a0, vmGun.userData.muzzle.x, vmGun.userData.muzzle.y, vmGun.userData.muzzle.z);
  vmFlash.material = new THREE.MeshBasicMaterial({ color: 0xffe9a0 });
  vmFlash.visible = false;
  vmGun.add(vmFlash);
  vm.add(vmGun);
  vmSwitch = 1;
}

/* ---------------------------------------------------------------- REMOTE PLAYERS */
const remotes = new Map();
function makeAvatar(teamCode) {
  const g = new THREE.Group();
  const body = teamCode === 0 ? 0xc98b3c : 0x3d6fb5, dark = teamCode === 0 ? 0x3a2f20 : 0x1f2f4a;
  const add = (w, h, d, c, x, y, z, p = g) => { const m = boxMesh(w, h, d, c, x, y, z); m.castShadow = true; p.add(m); return m; };
  const leg = (x) => { const l = new THREE.Group(); l.position.set(x, 0.85, 0); add(0.2, 0.85, 0.22, 0x2f3640, 0, -0.425, 0, l); add(0.22, 0.12, 0.3, 0x151a20, 0, -0.8, -0.04, l); g.add(l); return l; };
  const legL = leg(-0.12), legR = leg(0.12);
  add(0.52, 0.66, 0.3, body, 0, 1.18, 0);
  add(0.54, 0.16, 0.32, dark, 0, 0.95, 0);
  add(0.26, 0.26, 0.26, 0xe0b48a, 0, 1.65, 0);
  add(0.29, 0.12, 0.29, dark, 0, 1.79, 0);
  add(0.1, 0.1, 0.35, body, -0.3, 1.18, -0.1);
  const pivot = new THREE.Group(); pivot.position.set(0.3, 1.3, 0); g.add(pivot);
  add(0.1, 0.1, 0.35, body, 0, 0, -0.15, pivot);
  const gun = add(0.06, 0.1, 0.4, 0x222222, 0, 0, -0.4, pivot);
  scene.add(g);
  return { g, pivot, gun, legL, legR };
}
function ensureRemote(e) {
  let r = remotes.get(e.i);
  if (!r) {
    const av = makeAvatar(e.t);
    r = { id: e.i, team: e.t, ...av, buf: [], alive: true, w: 'glock', tag: null, tagName: null, lastPos: null, stepDist: 0, crouchS: 1, phase: 0, spd: 0 };
    remotes.set(e.i, r);
  }
  return r;
}
function removeRemote(id) {
  const r = remotes.get(id); if (!r) return;
  scene.remove(r.g);
  if (r.tag) { scene.remove(r.tag); r.tag.material.map.dispose(); r.tag.material.dispose(); }
  remotes.delete(id);
}
const lerpAngle = (a, b, f) => { let d = b - a; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return a + d * f; };

const effInterp = () => Math.max(SET.interp, Math.ceil(1000 / SET.netRate * 1.6));
function updateRemotes(dt) {
  const rt = serverNow() - effInterp();
  const myTeamCode = myTeam === 'T' ? 0 : 1;
  for (const r of remotes.values()) {
    const b = r.buf; if (!b.length) continue;
    let a = b[0], c = b[b.length - 1], f = 0;
    if (rt >= c.t) a = c;
    else if (rt > b[0].t) { for (let i = b.length - 1; i > 0; i--) if (b[i - 1].t <= rt) { a = b[i - 1]; c = b[i]; f = (rt - a.t) / (c.t - a.t || 1); break; } }
    const x = a.x + (c.x - a.x) * f, y = a.y + (c.y - a.y) * f, z = a.z + (c.z - a.z) * f;
    const yaw = lerpAngle(a.r, c.r, f), pitch = a.p + (c.p - a.p) * f;

    let inst = 0;
    if (r.lastPos) {
      const d = Math.hypot(x - r.lastPos.x, z - r.lastPos.z);
      inst = Math.min(9, d / Math.max(dt, 0.001));
      if (r.alive && inst > 4.6 && Math.abs(y - r.lastPos.y) < 0.05) {     // running = audible; walking/crouching = silent
        r.stepDist += d;
        if (r.stepDist > 2.3) { r.stepDist = 0; sfx('step', { x, y, z }); }
      }
      r.lastPos.x = x; r.lastPos.y = y; r.lastPos.z = z;
    } else r.lastPos = { x, y, z };
    r.spd += (inst - r.spd) * Math.min(1, dt * 10);
    r.phase += r.spd * dt * 2.4;
    const sw = r.alive ? Math.sin(r.phase) * clamp(r.spd / 6, 0, 1) * 0.75 : 0;
    r.legL.rotation.x = sw; r.legR.rotation.x = -sw;

    r.g.position.set(x, y, z);
    r.g.rotation.y = yaw;
    r.pivot.rotation.x = pitch;
    const w = CFG.weapons[r.w];
    r.gun.scale.z = w ? (w.slot === 'knife' ? 0.3 : w.slot === 'pistol' ? 0.65 : r.w === 'awp' ? 2.3 : 1.7) : 1;
    r.gun.position.z = -0.15 - 0.2 * r.gun.scale.z;
    r.crouchS += ((c.c ? 0.78 : 1) - r.crouchS) * Math.min(1, dt * 14);
    if (r.alive) { r.g.rotation.z = 0; r.g.scale.y = r.crouchS; }
    else { r.g.rotation.z = Math.PI / 2; r.g.position.y = y + 0.25; r.g.scale.y = 1; }

    const showTag = r.alive && r.team === myTeamCode && rosterById.has(r.id);
    if (showTag) {
      const nm = rosterById.get(r.id).name;
      if (r.tagName !== nm) {
        if (r.tag) { scene.remove(r.tag); r.tag.material.map.dispose(); }
        r.tag = textSprite(nm, r.team === 0 ? '#ffc477' : '#8cbcff', 0.55, true);
        r.tagName = nm; scene.add(r.tag);
      }
      r.tag.visible = true; r.tag.position.set(x, y + 2.2, z);
    } else if (r.tag) r.tag.visible = false;
  }
}

/* ---------------------------------------------------------------- EFFECTS */
const fx = [];
const tracerGeo = new THREE.BoxGeometry(0.02, 0.02, 1);
const puffGeo = new THREE.SphereGeometry(0.1, 6, 6);
const boomGeo = new THREE.SphereGeometry(1, 14, 10);
const fxFree = { tracer: [], puff: [], boom: [] };   // object pools: no per-shot allocations
function fxGet(kind, make) {
  const e = fxFree[kind].pop();
  if (e) { e.m.visible = true; return e; }
  const m = make(); scene.add(m);
  return { m, kind, life: 0, max: 0, size: 1 };
}
function addTracer(from, to) {
  if (!SET.effects) return;
  const e = fxGet('tracer', () => new THREE.Mesh(tracerGeo, new THREE.MeshBasicMaterial({ color: 0xffe08a, transparent: true, opacity: 0.9, fog: false })));
  e.m.position.copy(from).lerp(to, 0.5); e.m.lookAt(to); e.m.scale.set(1, 1, from.distanceTo(to));
  e.life = e.max = 0.07; fx.push(e);
}
function addPuff(p, color, size = 1) {
  if (!SET.effects) return;
  const e = fxGet('puff', () => new THREE.Mesh(puffGeo, new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85 })));
  e.m.material.color.setHex(color); e.m.position.copy(p); e.size = size;
  e.life = e.max = 0.3; fx.push(e);
}
function addExplosion(p) {
  if (!SET.effects) return;
  const e = fxGet('boom', () => new THREE.Mesh(boomGeo, new THREE.MeshBasicMaterial({ color: 0xff9a2e, transparent: true, opacity: 0.9 })));
  e.m.position.set(p.x, p.y + 0.5, p.z); e.life = e.max = 0.9; fx.push(e);
}
function updateFx(dt) {
  for (let i = fx.length - 1; i >= 0; i--) {
    const e = fx[i]; e.life -= dt;
    const k = Math.max(0, e.life / e.max);
    e.m.material.opacity = k * 0.9;
    if (e.kind === 'puff') e.m.scale.setScalar((1.2 - k) * 2 * e.size);
    else if (e.kind === 'boom') e.m.scale.setScalar((1 - k) * 26 + 0.1);
    if (e.life <= 0) { e.m.visible = false; fxFree[e.kind].push(e); fx.splice(i, 1); }
  }
}

/* bomb world object */
const bombMesh = new THREE.Group();
bombMesh.add(boxMesh(0.5, 0.2, 0.32, 0x2a3a2a, 0, 0.1, 0));
const bombLight = boxMesh(0.1, 0.05, 0.1, 0xff2020, 0.15, 0.23, 0);
bombLight.material = new THREE.MeshBasicMaterial({ color: 0xff2020 });
bombMesh.add(bombLight);
bombMesh.visible = false;
scene.add(bombMesh);
let nextBeep = 0;

/* ---------------------------------------------------------------- LOCAL PLAYER */
const me = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, onGround: true, crouch: false, eye: 1.62, scoped: false };
const keys = {};
let mouseDown = false, semiLatch = false, nextFire = 0, recoilVis = 0, recoilDebt = 0, xhGap = 8, sendAcc = 0;
let usingE = false;

function updateLocal(dt) {
  const MV = CFG.movement;
  if (!S.alive) { spectate(); return; }
  const locked = controls.isLocked;
  const want = locked && (SET.crouchToggle ? crouchLatch : (down('crouch') || (SET.binds.crouch === 'ControlLeft' && keys.KeyC)));
  if (want) me.crouch = true;
  else if (me.crouch && !collides(me.x, me.y, me.z, MV.standHeight)) me.crouch = false;
  const h = me.crouch ? MV.crouchHeight : MV.standHeight;

  let fwd = (down('forward') ? 1 : 0) - (down('back') ? 1 : 0), side = (down('right') ? 1 : 0) - (down('left') ? 1 : 0);
  if (S.frozen || !locked) { fwd = 0; side = 0; }
  const yaw = camera.rotation.y, sy = Math.sin(yaw), cy = Math.cos(yaw);
  let wx = -sy * fwd + cy * side, wz = -cy * fwd - sy * side;
  const wl = Math.hypot(wx, wz); if (wl > 0) { wx /= wl; wz /= wl; }
  let speed = MV.runSpeed;
  if (SET.walkToggle ? walkLatch : (down('walk') || (SET.binds.walk === 'ShiftLeft' && keys.ShiftRight))) speed = MV.walkSpeed;
  if (me.crouch) speed = Math.min(speed, MV.crouchSpeed);
  if (me.scoped) speed = Math.min(speed, MV.walkSpeed);
  const accel = (me.onGround ? 55 : 9) * dt;
  me.vx += clamp(wx * speed - me.vx, -accel, accel);
  me.vz += clamp(wz * speed - me.vz, -accel, accel);

  if (down('jump') && me.onGround && !S.frozen && locked) { me.vy = MV.jumpVelocity; me.onGround = false; }

  const tryMove = (nx, nz, axis) => {
    if (!collides(nx, me.y, nz, h)) { me.x = nx; me.z = nz; return; }
    if (me.onGround) {
      const top = floorY(nx, nz, me.y + MV.stepHeight);
      if (top > me.y + 0.001 && !collides(nx, top, nz, h)) { me.x = nx; me.z = nz; me.y = top; return; }
    }
    if (axis === 'x') me.vx = 0; else me.vz = 0;
  };
  tryMove(me.x + me.vx * dt, me.z, 'x');
  tryMove(me.x, me.z + me.vz * dt, 'z');
  const B = MAP.bounds;
  me.x = clamp(me.x, B.minX, B.maxX); me.z = clamp(me.z, B.minZ, B.maxZ);

  if (me.onGround && me.vy <= 0) {                         // stick to stairs when walking down
    const fl = floorY(me.x, me.z, me.y + 0.01);
    if (me.y - fl > 0 && me.y - fl <= MV.stepHeight) me.y = fl;
  }
  me.vy -= MV.gravity * dt;
  if (me.vy > 0) {
    const ny = me.y + me.vy * dt;
    if (collides(me.x, ny, me.z, h)) me.vy = 0; else me.y = ny;
    me.onGround = false;
  } else {
    const ny = me.y + me.vy * dt;
    const fl = floorY(me.x, me.z, me.y + 0.01);
    if (ny <= fl) { me.y = fl; me.vy = 0; me.onGround = true; } else { me.y = ny; me.onGround = false; }
  }
  if (me.y < 0) { me.y = 0; me.vy = 0; me.onGround = true; }

  me.eye += ((me.crouch ? MV.eyeCrouch : MV.eyeStand) - me.eye) * Math.min(1, dt * 14);
  camera.position.set(me.x, me.y + me.eye, me.z);

  // recoil recovery
  const rec = Math.min(recoilDebt, recoilDebt * 7 * dt + 0.002);
  camera.rotation.x -= rec; recoilDebt -= rec;
  recoilVis = Math.max(0, recoilVis - dt * 7);

  sendAcc += dt;
  if (sendAcc >= 1 / SET.sendRate - 0.0005 && !S.frozen) {
    sendAcc = 0;
    socket.volatile.emit('move', { e: S.epoch, x: me.x, y: me.y, z: me.z, yaw: camera.rotation.y, pitch: camera.rotation.x, c: me.crouch ? 1 : 0, g: me.onGround ? 1 : 0 });
  }
}

let specId = null, deadText = '';
function specCandidates() { const mine = myTeam === 'T' ? 0 : 1; return [...remotes.values()].filter((r) => r.alive && r.team === mine); }
function cycleSpec(dir) {
  const c = specCandidates(); if (!c.length) { specId = null; return; }
  let i = c.findIndex((r) => r.id === specId); if (i < 0) i = 0; else i = (i + dir + c.length) % c.length;
  specId = c[i].id;
}
function setDeadText(t) { if (t !== deadText) { deadText = t; $('dead').textContent = t; } }
function spectate() {
  const c = specCandidates(), t = c.find((r) => r.id === specId) || c[0];
  if (t) {
    specId = t.id;
    camera.position.set(t.g.position.x, t.g.position.y + 1.62, t.g.position.z);
    const nm = rosterById.get(t.id);
    setDeadText('SPECTATING: ' + (nm ? nm.name : '') + '   (click / arrow keys to switch)');
    return;
  }
  camera.position.set(me.x, me.y + 1.0, me.z);
  setDeadText('YOU ARE DEAD');
}

/* ---------------------------------------------------------------- SHOOTING */
function tryFire(now) {
  if (!S.alive || S.frozen || !controls.isLocked || S.reloading || !mouseDown) return;
  if (!(S.phase === 'live' || S.phase === 'warmup' || S.phase === 'countdown')) return;
  if (now < nextFire) return;
  const key = S.weapon, W = CFG.weapons[key];
  if (!W || (!W.auto && semiLatch)) return;
  if (key !== 'knife') {
    const a = S.ammo[key];
    if (!a) return;
    if (a.mag <= 0) { sfx('click'); socket.emit('reload'); semiLatch = true; nextFire = now + 300; return; }
    a.mag--;
  }
  semiLatch = true;
  nextFire = now + 60000 / W.rpm;
  socket.emit('shoot', { yaw: camera.rotation.y, pitch: camera.rotation.x, sc: me.scoped });

  // visual + aim recoil
  if (key === 'knife') { vmKick = 1.6; }
  else {
    const kick = key === 'awp' ? 0.045 : 0.006 + recoilVis * 0.0007 + (W.slot === 'pistol' ? 0.004 : 0);
    camera.rotation.x = Math.min(1.5, camera.rotation.x + kick);
    camera.rotation.y += (Math.random() - 0.5) * 0.004 * (1 + recoilVis * 0.3);
    recoilDebt += kick;
    recoilVis = Math.min(W.recoilCap || 1, recoilVis + 1);
    vmKick = 1; flashTime = 0.045;
    sfx(key);
  }
  updateAmmoHud();
}
function setScope(on) {
  const awp = S.weapon === 'awp' && S.alive;
  me.scoped = on && awp;
  camera.fov = me.scoped ? 22 : SET.fov; camera.updateProjectionMatrix();
  controls.pointerSpeed = (me.scoped ? 0.3 : 1) * SET.sens;
  $('scope').classList.toggle('hidden', !me.scoped);
  vm.visible = !me.scoped && S.alive;
}

/* ---------------------------------------------------------------- HUD */
const hud = {
  banner: $('banner'), bannerT: 0, toastT: 0,
};
function showBanner(main, sub = '', color = '#fff', ms = 3500) {
  hud.banner.querySelector('.main').textContent = main;
  hud.banner.querySelector('.main').style.color = color;
  hud.banner.querySelector('.sub').textContent = sub;
  hud.bannerT = performance.now() + ms;
}
function toast(msg) { $('toast').textContent = msg; hud.toastT = performance.now() + 2200; }
function fmtTime(ms) { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }

function updateAmmoHud() {
  const key = S.weapon, W = CFG && CFG.weapons[key];
  $('weaponName').textContent = W ? W.name.toUpperCase() : '';
  if (!W || key === 'knife') { $('ammoMag').textContent = '--'; $('ammoRes').textContent = ''; return; }
  const a = S.ammo[key] || { mag: 0, reserve: 0 };
  $('ammoMag').textContent = S.reloading ? '...' : a.mag;
  $('ammoRes').textContent = '/ ' + a.reserve;
}
function updateHud() {
  $('money').textContent = '$' + S.money;
  $('hpNum').textContent = Math.max(0, Math.round(S.hp)); $('hpBar').style.width = clamp(S.hp, 0, 100) + '%';
  $('armorNum').textContent = S.armor; $('armorBar').style.width = clamp(S.armor, 0, 100) + '%';
  $('ctScore').textContent = S.scores.CT; $('tScore').textContent = S.scores.T;
  const alive = { T: 0, CT: 0 };
  for (const p of rosterData.players) if (p.alive) alive[p.team]++;
  $('ctAlive').textContent = alive.CT; $('tAlive').textContent = alive.T;
  $('dead').classList.toggle('hidden', S.alive || !S.joined);
  updateAmmoHud();
  buildScoreboard();
}
function updateTimerHud() {
  const now = serverNow();
  const t = $('timer'); let txt = '--:--', red = false, info = '';
  switch (S.phase) {
    case 'warmup': txt = 'WARMUP'; info = 'WAITING FOR PLAYERS'; break;
    case 'countdown': txt = fmtTime(S.endsAt - now); info = 'MATCH STARTING'; break;
    case 'buy': txt = fmtTime(S.endsAt - now); info = `ROUND ${S.round} - BUY TIME`; break;
    case 'live':
      if (S.bomb.state === 'planted') { txt = fmtTime(S.bomb.explodesAt - now); red = true; info = 'BOMB PLANTED'; }
      else { txt = fmtTime(S.endsAt - now); info = `ROUND ${S.round}`; red = S.endsAt - now < 10000; }
      break;
    case 'roundEnd': txt = '0:00'; info = 'ROUND OVER'; break;
    case 'matchEnd': txt = 'FINISH'; info = 'MATCH OVER'; break;
    default: break;
  }
  if (t.textContent !== txt) t.textContent = txt;
  t.classList.toggle('red', red);
  if ($('roundInfo').textContent !== info) $('roundInfo').textContent = info;

  let bi = '';
  if (S.hasBomb && S.alive) bi = 'You carry the C4';
  else if (S.bomb.state === 'dropped') bi = 'C4 dropped';
  else if (S.bomb.state === 'planted') bi = `C4 planted at SITE ${S.bomb.site}`;
  if ($('bombInfo').textContent !== bi) { $('bombInfo').textContent = bi; $('bombInfo').style.color = S.bomb.state === 'planted' ? '#ff5a4d' : '#ffd24a'; }
  const bt = S.phase === 'buy' ? fmtTime(S.endsAt - now) : '';
  if ($('buyTimer').textContent !== bt) $('buyTimer').textContent = bt;
}

function updateHint() {
  let hint = '';
  if (S.alive && S.phase === 'live' && !S.frozen) {
    if (myTeam === 'T' && S.hasBomb && S.bomb.state === 'carried' && siteAt(me.x, me.z, me.y)) hint = 'Hold E to plant the bomb';
    else if (myTeam === 'CT' && S.bomb.state === 'planted' && S.bomb.pos && Math.hypot(me.x - S.bomb.pos.x, me.z - S.bomb.pos.z) <= 2.2) hint = 'Hold E to defuse the bomb';
  }
  if (S.alive && S.phase === 'buy' && !buyOpen) hint = hint || 'Press B to open the buy menu';
  if ($('hint').textContent !== hint) $('hint').textContent = hint;

  const a = S.action;
  if (a) {
    const p = clamp((serverNow() - a.startedAt) / (a.endsAt - a.startedAt), 0, 1);
    $('actionWrap').classList.remove('hidden');
    $('actionLabel').textContent = a.type === 'plant' ? 'PLANTING...' : 'DEFUSING...';
    $('actionBar').style.width = p * 100 + '%';
  } else $('actionWrap').classList.add('hidden');
}

let xhKey = '';
function updateCrosshair(dt) {
  const hide = !S.alive || me.scoped || S.weapon === 'knife';
  const spd = Math.hypot(me.vx, me.vz);
  const dyn = SET.xhDynamic ? 5 + spd * 1.7 + (me.onGround ? 0 : 14) + recoilVis * 2.2 - (me.crouch ? 2 : 0) : 5;
  xhGap += (Math.max(dyn, 3) - xhGap) * Math.min(1, dt * 18);
  const g = Math.round(xhGap * 2) / 2, len = SET.xhSize, th = SET.xhThick;
  const key = `${hide}|${g}|${len}|${th}|${SET.xhDot}`;
  if (key === xhKey) return;                       // only touch the DOM when something changed
  xhKey = key;
  $('xh').style.display = hide ? 'none' : 'block';
  $('xhT').style.cssText = `width:${th}px;height:${len}px;transform:translate(${-th / 2}px,${-g - len}px)`;
  $('xhB').style.cssText = `width:${th}px;height:${len}px;transform:translate(${-th / 2}px,${g}px)`;
  $('xhL').style.cssText = `width:${len}px;height:${th}px;transform:translate(${-g - len}px,${-th / 2}px)`;
  $('xhR').style.cssText = `width:${len}px;height:${th}px;transform:translate(${g}px,${-th / 2}px)`;
  $('xhD').style.cssText = `width:${th + 1}px;height:${th + 1}px;transform:translate(${-(th + 1) / 2}px,${-(th + 1) / 2}px);display:${SET.xhDot ? 'block' : 'none'}`;
}

function addKillFeed(k) {
  if (!SET.killfeed) return;
  const d = document.createElement('div'); d.className = 'kf' + (k.killer === myId || k.victim === myId ? ' me' : '');
  const span = (t, cls) => { const s = document.createElement('span'); s.textContent = t; if (cls) s.className = cls; return s; };
  if (k.killer != null) { d.append(span(k.killerName, k.killerTeam), span('  ')); }
  const W = CFG.weapons[k.weapon];
  d.append(span(k.weapon === 'c4' ? '[C4]' : `[${W ? W.name : k.weapon}]`)); if (k.headshot) d.append(span(' ⌖ HS', ''));
  d.append(span('  '), span(k.victimName, k.victimTeam));
  const feed = $('killfeed'); feed.append(d);
  while (feed.children.length > 6) feed.firstChild.remove();
  setTimeout(() => d.remove(), 7000);
}

function buildScoreboard() {
  if ($('scoreboard').classList.contains('hidden')) return;
  for (const team of ['T', 'CT']) {
    const rows = rosterData.players.filter((p) => p.team === team).sort((a, b) => b.kills - a.kills);
    const tb = $('sb' + team); tb.textContent = '';
    const head = tb.insertRow(); for (const h of ['PLAYER', 'K', 'D', 'DMG', 'PING']) { const th = document.createElement('th'); th.textContent = h; head.append(th); }
    for (const p of rows) {
      const tr = tb.insertRow(); tr.className = (p.alive ? '' : 'dead ') + (p.id === myId ? 'me' : '');
      for (const v of [p.name, p.kills, p.deaths, p.dmg || 0, p.bot ? 'BOT' : p.ping + ' ms']) tr.insertCell().textContent = v;
    }
    $('sb' + team + 's').textContent = S.scores[team];
  }
}

/* buy menu */
let buyOpen = false;
const BUY_ITEMS = [['ak47', 'AK-47'], ['m4a4', 'M4A4'], ['awp', 'AWP'], ['armor', 'Kevlar + Helmet'], ['rebuy', 'Rebuy last round'], ['auto', 'Best affordable']];
let lastBuys = [], thisBuys = [];
function renderBuyMenu() {
  const list = $('buyList'); list.textContent = '';
  const pistol = CFG.weapons[S.pistol || 'usp'];
  const info = document.createElement('div'); info.className = 'foot'; info.textContent = `Default pistol: ${pistol.name} (free)`; list.append(info);
  BUY_ITEMS.forEach(([id, label], i) => {
    const W = CFG.weapons[id];
    const price = id === 'armor' ? CFG.armorPrice : W ? W.price : 0;
    const restricted = W && CFG.teamRestrictRifles && W.team && W.team !== myTeam;
    const d = document.createElement('div');
    d.className = 'buyItem' + (restricted || (price && S.money < price) ? ' off' : '');
    for (const [cls, txt] of [['k', i + 1], ['n', label], ['p', price ? '$' + price : '']]) { const s = document.createElement('span'); s.className = cls; s.textContent = txt; d.append(s); }
    d.addEventListener('click', () => buyItem(id));
    list.append(d);
  });
}
function openBuy(open) {
  buyOpen = open && S.alive && (S.phase === 'buy' || S.phase === 'warmup' || S.phase === 'countdown');
  $('buy').classList.toggle('hidden', !buyOpen);
  if (buyOpen) renderBuyMenu();
}
function autoBuy() {
  const rifle = myTeam === 'T' ? 'ak47' : 'm4a4', rp = CFG.weapons[rifle].price, m = S.money;
  if (m >= rp + CFG.armorPrice) { buyItem(rifle, true); buyItem('armor', true); }
  else if (m >= rp) buyItem(rifle, true);
  else if (m >= CFG.armorPrice) buyItem('armor', true);
  else toast('Not enough money');
}
function buyItem(id, quiet) {
  if (id === 'rebuy') { if (!lastBuys.length) toast('Nothing to rebuy yet'); lastBuys.forEach((x) => buyItem(x, true)); return; }
  if (id === 'auto') { autoBuy(); return; }
  socket.emit('buy', id, (res) => {
    if (res && res.ok) { sfx('buy'); if (!thisBuys.includes(id)) thisBuys.push(id); }
    else if (!quiet) toast(res ? res.reason : 'Purchase failed');
  });
}
const buyItemByIndex = (i) => { const it = BUY_ITEMS[i]; if (it) buyItem(it[0]); };

/* ---------------------------------------------------------------- NETWORK */
socket.on('connect_error', (err) => { $('lobbySub').textContent = 'Cannot join: ' + err.message; });
socket.on('disconnect', () => { $('disc').classList.remove('hidden'); });
socket.on('pingProbe', (t, ack) => { if (typeof ack === 'function') ack(); });

let inited = false;
socket.on('init', (d) => {
  if (inited) { location.reload(); return; }          // reconnected after a drop: reload cleanly instead of duplicating the world
  inited = true;
  CFG = d.config; MAP = d.map; myId = d.id;
  clockOffset = d.serverTime - Date.now(); clockInit = true;
  buildWorld(); buildRadarMap();
  applySettings();
  applyRoster(d.roster);
  applyPhase(d.phase);
  applyBomb(d.bomb);
  $('lobbySub').textContent = 'Pick a nickname and a team to join the match.' + (autoPicked ? `  Graphics auto-set to ${autoPicked.toUpperCase()} for your hardware (change in Settings).` : '');
  for (const id of ['btnT', 'btnCT', 'btnAuto', 'btnBots', 'btnClearBots']) $(id).disabled = false;
  requestAnimationFrame(frame);
});

function applyRoster(r) {
  rosterData = r;
  rosterById.clear();
  for (const p of r.players) rosterById.set(p.id, p);
  for (const id of [...remotes.keys()]) if (!rosterById.has(id)) removeRemote(id);
  for (const team of ['T', 'CT']) {
    const ul = $('list' + team); ul.textContent = '';
    for (const p of r.players.filter((q) => q.team === team)) { const li = document.createElement('li'); li.textContent = p.name + (p.id === myId ? ' (you)' : ''); ul.append(li); }
    $('cnt' + team).textContent = `${r.counts[team]}/${CFG.maxPerTeam}`;
  }
  const mine = rosterById.get(myId);
  if (mine) netPing = mine.ping;
  if (S.joined) updateHud();
}
socket.on('roster', applyRoster);

function applyPhase(p) {
  const prev = S.phase;
  S.phase = p.phase; S.round = p.round; S.endsAt = p.endsAt; S.scores = p.scores; S.matchWinner = p.matchWinner;
  S.roundsToWin = p.roundsToWin;
  if (!clockInit) { clockOffset = p.now - Date.now(); clockInit = true; }
  if (prev !== p.phase) {
    if (p.phase === 'buy') { if (thisBuys.length) lastBuys = thisBuys.slice(); thisBuys = []; showBanner(`ROUND ${p.round}`, 'Buy time - press B', '#fff', 2500); }
    if (p.phase === 'live') { showBanner('GO!', '', '#8dff4a', 1200); openBuy(false); }
    if (p.phase === 'countdown') showBanner('MATCH STARTING', 'Get ready', '#ffd24a', 2500);
    if (p.phase === 'warmup') showBanner('WARMUP', 'Free respawns and unlimited money until both teams have players', '#ffd24a', 3500);
    S.action = null;
  }
  if (S.joined) updateHud();
}
socket.on('phase', applyPhase);

function applyBomb(b) {
  const prev = S.bomb.state;
  S.bomb = b;
  const show = (b.state === 'dropped' || b.state === 'planted') && b.pos;
  bombMesh.visible = !!show;
  if (show) { bombMesh.position.set(b.pos.x, b.pos.y, b.pos.z); }
  if (prev !== b.state) {
    if (b.state === 'planted') { sfx('plant'); showBanner('BOMB PLANTED', `Site ${b.site}`, '#ff5a4d', 3000); nextBeep = 0; }
    if (b.state === 'exploded') { sfx('explode'); if (b.pos) addExplosion(b.pos); }
    if (b.state === 'defused') showBanner('BOMB DEFUSED', '', '#8cbcff', 3000);
    if (b.state === 'dropped' && myTeam === 'T') toast('The bomb has been dropped');
  }
}
socket.on('bomb', applyBomb);

socket.on('self', (s) => {
  const prevWeapon = S.weapon, wasReloading = !!S.reloading, wasAlive = S.alive, prevActive = S.active;
  Object.assign(S, { alive: s.alive, hp: s.hp, armor: s.armor, helmet: s.helmet, money: s.money, primary: s.primary, pistol: s.pistol,
    active: s.active, weapon: s.weapon, ammo: s.ammo, reloading: s.reloading, hasBomb: s.hasBomb, frozen: s.frozen });
  myTeam = s.team || myTeam;
  if (s.active !== prevActive && S.joined) prevSlot = prevActive;
  if (S.weapon !== prevWeapon || !vmGun) { setViewWeapon(S.weapon); setScope(false); }
  if (S.reloading && !wasReloading) sfx('reload');
  if (!S.alive) { setScope(false); vm.visible = false; openBuy(false); if (wasAlive) mouseDown = false; }
  else if (!me.scoped) vm.visible = true;
  if (buyOpen) renderBuyMenu();
  updateHud();
});
socket.on('ammo', (a) => { S.ammo[a.key] = { mag: a.mag, reserve: a.reserve }; updateAmmoHud(); });

socket.on('spawn', (d) => {
  me.x = d.x; me.y = d.y; me.z = d.z; me.vx = me.vy = me.vz = 0; me.onGround = true; me.crouch = false;
  camera.rotation.set(0, d.yaw, 0); recoilDebt = 0; recoilVis = 0;
  S.epoch = d.epoch; S.frozen = d.frozen; S.action = null; usingE = false;
  crouchLatch = false; walkLatch = false; streak = 0; specId = null;
  camera.position.set(me.x, me.y + me.eye, me.z);
});
socket.on('correct', (d) => {
  me.x = d.x; me.y = d.y; me.z = d.z; me.vx = me.vy = me.vz = 0; S.epoch = d.epoch;
});

socket.on('snap', (s) => {
  meterSnap();
  const off = s.t - Date.now();
  if (off > clockOffset) clockOffset = off; else clockOffset += (off - clockOffset) * 0.02;
  for (const e of s.p) {
    if (e.i === myId) continue;
    const r = ensureRemote(e);
    r.team = e.t; r.alive = !!e.a; r.w = e.w;
    r.buf.push({ t: s.t, x: e.x, y: e.y, z: e.z, r: e.r, p: e.p, c: e.c });
    if (r.buf.length > 24) r.buf.shift();
  }
});

socket.on('shot', (s) => {
  const from = new THREE.Vector3(...s.from), to = new THREE.Vector3(...s.to);
  const mine = s.id === myId;
  if (mine && vmGun && vm.visible) { vmFlash.getWorldPosition(from); }
  else if (mine) from.y -= 0.15;
  if (s.key !== 'knife') addTracer(from, to);
  if (s.hit === 'world') addPuff(to, 0xb8b0a0, 1);
  else if (s.hit === 'player') addPuff(to, 0xc01818, 1.3);
  if (!mine) sfx(s.key, { x: from.x, y: from.y, z: from.z });
});
socket.on('reload', (r) => { if (r.id !== myId) { const e = remotes.get(r.id); if (e) sfx('reload', e.g.position); } });
socket.on('hit', (h) => {
  const hm = $('hitmarker'); hm.classList.toggle('kill', h.kill); hm.style.opacity = 1;
  clearTimeout(hm._t); hm._t = setTimeout(() => (hm.style.opacity = 0), 140);
  if (SET.hitSound) sfx(h.kill ? 'kill' : 'hit');
  if (SET.dmgNumbers) popDamage(h);
});
socket.on('damaged', (d) => {
  S.hp = d.hp; updateHud(); sfx('hurt');
  if (SET.dmgIndicator) hitPulse = Math.min(1, 0.45 + d.dmg / 70);
  if (!SET.dmgIndicator) return;
  const v = $('vignette'); v.style.transition = 'none'; v.style.opacity = clamp(0.35 + d.dmg / 80, 0, 1);
  requestAnimationFrame(() => { v.style.transition = 'opacity .6s'; v.style.opacity = 0; });
  const dx = d.from.x - me.x, dz = d.from.z - me.z;
  const rel = Math.atan2(-dx, -dz) - camera.rotation.y;
  const dir = $('dmgdir'); dir.style.transition = 'none'; dir.style.transform = `rotate(${-rel}rad)`; dir.style.opacity = 1;
  requestAnimationFrame(() => { dir.style.transition = 'opacity .8s'; dir.style.opacity = 0; });
});
socket.on('kill', (k) => {
  addKillFeed(k);
  if (k.killer === myId && k.victim !== myId) {
    const now = performance.now(); streak = now - lastKillAt < 5000 ? streak + 1 : 1; lastKillAt = now;
    const label = ['', '', 'DOUBLE KILL', 'TRIPLE KILL', 'QUAD KILL', 'ACE'][Math.min(streak, 5)];
    if (label) showBanner(label, '', '#ffd24a', 1800);
  }
  if (k.victim === myId) { showBanner('YOU DIED', k.killerName ? `Killed by ${k.killerName}` : 'The bomb got you', '#ff5a4d', 2200); }
});
socket.on('action', (a) => {
  if (a.id !== myId) return;
  S.action = a.type === 'cancel' ? null : a;
});
socket.on('roundEnd', (r) => {
  const win = r.winner === 'T' ? 'TERRORISTS WIN' : 'COUNTER-TERRORISTS WIN';
  const why = { elimination: 'All enemies eliminated', time: 'Time ran out', exploded: 'The bomb exploded', defused: 'The bomb was defused' }[r.reason] || '';
  showBanner(win, why + (r.winner === myTeam ? `  (+$${r.winReward})` : `  (+$${r.lossReward})`), r.winner === 'T' ? '#e0a040' : '#5b9bf0', 4500);
  openBuy(false);
});
socket.on('matchEnd', (m) => showBanner(`${m.winner === 'T' ? 'TERRORISTS' : 'COUNTER-TERRORISTS'} WIN THE MATCH`, `${m.scores.CT} - ${m.scores.T}`, '#ffd24a', 8000));
socket.on('announce', () => {});

/* ---------------------------------------------------------------- LOBBY */
function joinTeam(team, after) {
  audio();
  const name = $('nick').value.trim();
  try { localStorage.setItem('lanstrike.nick', name); } catch (e) { /* storage unavailable */ }
  socket.emit('join', { name, team }, (res) => {
    if (!res || !res.ok) { $('lobbyMsg').textContent = res ? res.error : 'Join failed'; return; }
    $('lobbyMsg').textContent = '';
    myTeam = res.team; S.joined = true;
    $('lobby').classList.add('hidden'); $('hud').classList.remove('hidden');
    updateHud();
    $('btnRestart').disabled = false;
    try { if (!localStorage.getItem('lanstrike.help')) { localStorage.setItem('lanstrike.help', '1'); toggleHelp(true); setTimeout(() => toggleHelp(false), 14000); } } catch (e) { /* ignore */ }
    if (after) after();
    try { controls.lock(); } catch (e) { /* needs another click */ }
    setTimeout(() => { if (!controls.isLocked) $('pause').classList.remove('hidden'); }, 150);
  });
}
$('btnT').onclick = () => joinTeam('T');
$('btnCT').onclick = () => joinTeam('CT');
$('btnAuto').onclick = () => joinTeam('AUTO');
$('nick').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinTeam('AUTO'); });
const botFill = () => socket.emit('bots', { action: 'fill', size: Number($('botSize').value), level: $('botLevel').value });
$('btnBots').onclick = () => {
  if (S.joined) { botFill(); $('lobby').classList.add('hidden'); try { controls.lock(); } catch (e) { /* ignore */ } }
  else joinTeam('AUTO', botFill);
};
$('btnClearBots').onclick = () => socket.emit('bots', { action: 'clear' });
try { $('nick').value = localStorage.getItem('lanstrike.nick') || ''; } catch (e) { /* ignore */ }

$('pause').addEventListener('click', () => { audio(); try { controls.lock(); } catch (e) { /* ignore */ } });
controls.addEventListener('lock', () => $('pause').classList.add('hidden'));
controls.addEventListener('unlock', () => {
  mouseDown = false;
  if (S.joined && $('lobby').classList.contains('hidden')) $('pause').classList.remove('hidden');
});
function showLobby() {
  if (!S.joined) return;
  $('lobby').classList.remove('hidden'); $('pause').classList.add('hidden');
  if (document.pointerLockElement) document.exitPointerLock();
}

/* ---------------------------------------------------------------- INPUT */
window.addEventListener('keydown', (e) => {
  if (rebinding) { e.preventDefault(); finishRebind(e.code); return; }
  if (e.target && e.target.tagName === 'INPUT' && e.target.type !== 'range') return;
  if (!$('settings').classList.contains('hidden')) { if (e.code === 'Escape' || e.code === 'F2') openSettings(false); return; }
  if (e.code === 'F2') { e.preventDefault(); openSettings(true); return; }
  if (e.code === 'F3' && CFG) { e.preventDefault(); cycleMeter(); return; }
  if (e.code === 'F1') { e.preventDefault(); toggleHelp(); return; }
  if (!S.joined || !CFG || chatOpen) return;
  if (radioOpen) { e.preventDefault(); handleRadioKey(e.code); return; }
  const B = SET.binds;
  let act = bindOf(e.code);
  if (!act && e.code === 'KeyC' && B.crouch === 'ControlLeft') act = 'crouch';
  if (!act && e.code === 'ShiftRight' && B.walk === 'ShiftLeft') act = 'walk';
  if (act || /^Digit/.test(e.code) || e.code === 'Tab') e.preventDefault();
  if (e.repeat) { keys[e.code] = true; return; }
  keys[e.code] = true;
  if (buyOpen && /^Digit[1-6]$/.test(e.code)) { buyItemByIndex(Number(e.code.slice(5)) - 1); return; }
  if (!S.alive) { if (e.code === 'ArrowRight') cycleSpec(1); else if (e.code === 'ArrowLeft') cycleSpec(-1); }
  switch (act) {
    case 'scoreboard': $('scoreboard').classList.remove('hidden'); buildScoreboard(); break;
    case 'buy': openBuy(!buyOpen); break;
    case 'reload': socket.emit('reload'); break;
    case 'menu': showLobby(); break;
    case 'chatAll': openChat(false); break;
    case 'chatTeam': openChat(true); break;
    case 'radio': if (S.alive) toggleRadio(true); break;
    case 'use': usingE = true; socket.emit('use', true); break;
    case 'primary': socket.emit('switch', 1); break;
    case 'pistol': socket.emit('switch', 2); break;
    case 'knife': socket.emit('switch', 3); break;
    case 'lastWeapon': if (prevSlot !== S.active && (prevSlot !== 1 || S.primary)) socket.emit('switch', prevSlot); break;
    case 'dropBomb': if (S.hasBomb) socket.emit('dropBomb'); break;
    case 'crouch': if (SET.crouchToggle) crouchLatch = !crouchLatch; break;
    case 'walk': if (SET.walkToggle) walkLatch = !walkLatch; break;
    default: break;
  }
});
window.addEventListener('keyup', (e) => {
  keys[e.code] = false;
  const act = bindOf(e.code);
  if (act === 'scoreboard') $('scoreboard').classList.add('hidden');
  if (act === 'use' && usingE) { usingE = false; socket.emit('use', false); }
});

window.addEventListener('blur', () => { for (const k in keys) keys[k] = false; mouseDown = false; if (usingE) { usingE = false; socket.emit('use', false); } });
document.addEventListener('mousedown', (e) => {
  if (!controls.isLocked || chatOpen) return;
  if (!S.alive) { if (e.button === 0) cycleSpec(1); return; }
  if (e.button === 0) { mouseDown = true; }
  else if (e.button === 2) setScope(!me.scoped);
});
document.addEventListener('mouseup', (e) => { if (e.button === 0) { mouseDown = false; semiLatch = false; } });
document.addEventListener('contextmenu', (e) => e.preventDefault());
document.addEventListener('visibilitychange', () => { if (document.hidden) { for (const k of Object.keys(keys)) keys[k] = false; mouseDown = false; } });

/* ---------------------------------------------------------------- RADAR */
let radarMap = null, radarT = 0;
function buildRadarMap() {
  const K = 4, f = MAP.floor, w = f.maxX - f.minX, h = f.maxZ - f.minZ;
  const cv = document.createElement('canvas'); cv.width = w * K; cv.height = h * K;
  const g = cv.getContext('2d');
  g.fillStyle = '#1b2431'; g.fillRect(0, 0, cv.width, cv.height);
  const tint = { 0xc0504d: '#5a2a2a', 0x4a78c2: '#25406b' };
  for (const d of MAP.decals) { g.fillStyle = tint[d.color] || '#6b4a25'; g.fillRect((d.x1 - f.minX) * K, (d.z1 - f.minZ) * K, (d.x2 - d.x1) * K, (d.z2 - d.z1) * K); }
  for (const s of MAP.solids) {
    g.fillStyle = s.max[1] - s.min[1] > 2.5 ? '#8f98a6' : '#5f6977';
    g.fillRect((s.min[0] - f.minX) * K, (s.min[2] - f.minZ) * K, (s.max[0] - s.min[0]) * K, (s.max[2] - s.min[2]) * K);
  }
  g.fillStyle = '#ffffffcc'; g.font = 'bold 30px sans-serif'; g.textAlign = 'center';
  for (const [n, s] of Object.entries(MAP.sites)) g.fillText(n, (s.center[0] - f.minX) * K, (s.center[1] - f.minZ) * K + 10);
  radarMap = cv;
}
/** True when the straight line a->b is not blocked by any map solid. */
function hasLOS(ax, ay, az, bx, by, bz) {
  const dx = bx - ax, dy = by - ay, dz = bz - az, len = Math.hypot(dx, dy, dz);
  if (len < 0.01) return true;
  const o = [ax, ay, az], d = [dx / len, dy / len, dz / len];
  for (const s of SOL) {
    let t0 = 0, t1 = len, hit = true;
    for (let i = 0; i < 3; i++) {
      if (Math.abs(d[i]) < 1e-9) { if (o[i] < s[i] || o[i] > s[i + 3]) { hit = false; break; } continue; }
      let ta = (s[i] - o[i]) / d[i], tb = (s[i + 3] - o[i]) / d[i];
      if (ta > tb) { const q = ta; ta = tb; tb = q; }
      if (ta > t0) t0 = ta; if (tb < t1) t1 = tb;
      if (t0 > t1) { hit = false; break; }
    }
    if (hit) return false;
  }
  return true;
}
function drawRadar(dt) {
  radarT += dt; if (radarT < 1 / 15) return; radarT = 0;
  const cv = $('radar');
  if (!SET.radar || !radarMap) { cv.style.display = 'none'; return; }
  cv.style.display = 'block';
  const size = SET.radarSize; if (cv.width !== size) cv.width = cv.height = size;
  const g = cv.getContext('2d'), R = size / 2, zoom = R / 32, f = MAP.floor, cp = camera.position;
  g.clearRect(0, 0, size, size);
  g.save(); g.beginPath(); g.arc(R, R, R - 1, 0, 6.2832); g.clip();
  g.fillStyle = 'rgba(8,12,18,.8)'; g.fillRect(0, 0, size, size);
  g.translate(R, R); if (SET.radarRotate) g.rotate(camera.rotation.y);
  g.scale(zoom, zoom); g.translate(-cp.x, -cp.z);
  g.drawImage(radarMap, f.minX, f.minZ, f.maxX - f.minX, f.maxZ - f.minZ);
  const dot = (x, z, col, r) => { g.fillStyle = col; g.beginPath(); g.arc(x, z, r / zoom, 0, 6.2832); g.fill(); };
  const b = S.bomb;
  if (b.pos && (b.state === 'dropped' || b.state === 'planted')) dot(b.pos.x, b.pos.z, b.state === 'planted' && Math.floor(performance.now() / 300) % 2 ? '#ffffff' : '#ff3b30', 5);
  const mine = myTeam === 'T' ? 0 : 1;
  for (const r of remotes.values()) {
    if (!r.alive || !r.lastPos) continue;
    const p = r.lastPos;
    if (r.team === mine) dot(p.x, p.z, r.team === 0 ? '#e0a040' : '#5b9bf0', 4);
    else if (hasLOS(cp.x, cp.y, cp.z, p.x, p.y + 1.3, p.z)) dot(p.x, p.z, '#ff4d4d', 4.5);
  }
  g.restore();
  g.save(); g.translate(R, R); if (!SET.radarRotate) g.rotate(camera.rotation.y);
  g.fillStyle = '#ffffff'; g.beginPath(); g.moveTo(0, -7); g.lineTo(5, 6); g.lineTo(0, 3); g.lineTo(-5, 6); g.closePath(); g.fill(); g.restore();
  g.strokeStyle = 'rgba(255,255,255,.35)'; g.lineWidth = 2; g.beginPath(); g.arc(R, R, R - 1, 0, 6.2832); g.stroke();
}

/* ---------------------------------------------------------------- CHAT (Y = all, U = team) */
let chatOpen = false, chatTeam = false;
function openChat(team) {
  if (!SET.chat) return;
  chatOpen = true; chatTeam = team;
  const i = $('chatInput'); i.classList.remove('hidden'); i.placeholder = team ? 'Say to team...' : 'Say to all...'; i.value = ''; i.focus();
  for (const k of Object.keys(keys)) keys[k] = false;
  mouseDown = false;
}
function closeChat(send) {
  const i = $('chatInput');
  if (send && i.value.trim()) socket.emit('chat', { text: i.value, team: chatTeam });
  i.value = ''; i.blur(); i.classList.add('hidden'); chatOpen = false;
}
$('chatInput').addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Enter') closeChat(true); else if (e.key === 'Escape') closeChat(false);
});
socket.on('chat', (m) => {
  if (!SET.chat) return;
  const d = document.createElement('div');
  const n = document.createElement('span'); n.className = m.team; n.textContent = (m.teamOnly ? '[TEAM] ' : '') + (m.alive ? '' : '*DEAD* ') + m.name + ': ';
  const t = document.createElement('span'); t.textContent = m.text;
  d.append(n, t);
  const log = $('chatLog'); log.append(d);
  while (log.children.length > 6) log.firstChild.remove();
  setTimeout(() => d.remove(), 9000);
});

/* ---------------------------------------------------------------- QUALITY-OF-LIFE */
const bindOf = (code) => Object.keys(SET.binds).find((a) => SET.binds[a] === code);
const down = (a) => !!keys[SET.binds[a]];
let crouchLatch = false, walkLatch = false, prevSlot = 2, rebinding = null, radioOpen = false, streak = 0, lastKillAt = 0;

function keyName(code) {
  const map = { ControlLeft: 'L-Ctrl', ControlRight: 'R-Ctrl', ShiftLeft: 'L-Shift', ShiftRight: 'R-Shift', AltLeft: 'L-Alt', AltRight: 'R-Alt', Space: 'Space', Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backslash: '\\' };
  return map[code] || code.replace(/^Key/, '').replace(/^Digit/, '').replace(/^Numpad/, 'Num ').replace(/^Arrow/, '');
}
function startRebind(action, btn) { rebinding = { action, btn }; btn.textContent = 'Press a key...'; }
function finishRebind(code) {
  const r = rebinding; rebinding = null;
  if (!r || code === 'Escape' || /^F\d+$/.test(code)) { renderSettings(); return; }
  const old = SET.binds[r.action];
  for (const a of Object.keys(SET.binds)) if (a !== r.action && SET.binds[a] === code) SET.binds[a] = old;     // swap with whoever had it
  SET.binds[r.action] = code; saveSet(); renderSettings();
}

/* help overlay (F1) */
function toggleHelp(force) {
  const el = $('help'), show = force !== undefined ? force : el.classList.contains('hidden');
  el.classList.toggle('hidden', !show);
  if (!show) return;
  const k = (a) => keyName(SET.binds[a]);
  const rows = [
    ['Move', `${k('forward')} ${k('left')} ${k('back')} ${k('right')}`], ['Jump / Crouch / Walk (quiet)', `${k('jump')} / ${k('crouch')} / ${k('walk')}`],
    ['Fire / Scope (AWP)', 'Left click / Right click'], ['Reload', k('reload')],
    ['Weapons', `${k('primary')} ${k('pistol')} ${k('knife')}  |  last: ${k('lastWeapon')}  |  mouse wheel`],
    ['Buy menu (buy phase)', `${k('buy')}, then 1-6  (5 = rebuy, 6 = best affordable)`], ['Plant / Defuse', `Hold ${k('use')}`], ['Drop the bomb', k('dropBomb')],
    ['Scoreboard', k('scoreboard')], ['Chat all / team / radio', `${k('chatAll')} / ${k('chatTeam')} / ${k('radio')}`],
    ['Team + bots menu', k('menu')], ['Settings / Meter / Help', 'F2 / F3 / F1'],
  ];
  const body = $('helpBody'); body.textContent = '';
  for (const [a, b] of rows) { const d = document.createElement('div'); const x = document.createElement('span'); x.textContent = a; const y = document.createElement('span'); y.textContent = b; d.append(x, y); body.append(d); }
}

/* radio menu */
const RADIO = ['Enemy spotted!', 'Need backup!', 'Going A', 'Going B', 'The bomb is down, cover me', 'Hold this position', 'Fall back', 'Nice shot!'];
function toggleRadio(on) {
  radioOpen = on; $('radio').classList.toggle('hidden', !on);
  if (!on) return;
  const body = $('radioBody'); body.textContent = '';
  RADIO.forEach((t, i) => { const d = document.createElement('div'); d.textContent = `${i + 1}   ${t}`; body.append(d); });
}
function handleRadioKey(code) {
  if (code === 'Escape' || code === SET.binds.radio) { toggleRadio(false); return; }
  const m = /^Digit([1-8])$/.exec(code);
  if (m) { socket.emit('chat', { text: RADIO[Number(m[1]) - 1], team: true }); toggleRadio(false); }
}

/* floating damage numbers */
function popDamage(h) {
  const d = document.createElement('div');
  d.className = 'dn' + (h.hs ? ' hs' : '') + (h.kill ? ' kill' : '');
  d.textContent = (h.hs ? '\u2316 ' : '') + h.dmg;
  d.style.left = 50 + (Math.random() * 6 - 3) + '%'; d.style.top = '45%';
  $('hud').append(d); setTimeout(() => d.remove(), 800);
}

/* mouse wheel weapon switching */
let lastWheel = 0;
document.addEventListener('wheel', (e) => {
  if (!SET.wheelSwitch || !controls.isLocked || !S.alive || chatOpen || buyOpen) return;
  const now = performance.now(); if (now - lastWheel < 120) return; lastWheel = now;
  const slots = [S.primary ? 1 : 0, 2, 3].filter(Boolean), cur = S.active === 1 && !S.primary ? 2 : S.active;
  const i = Math.max(0, slots.indexOf(cur)), dir = e.deltaY > 0 ? 1 : -1;
  socket.emit('switch', slots[(i + dir + slots.length) % slots.length]);
}, { passive: true });

/* restart the whole match (two clicks to confirm) */
let restartArm = 0;
$('btnRestart').onclick = () => {
  const now = Date.now(), b = $('btnRestart');
  if (now - restartArm < 3000) {
    socket.emit('admin', { action: 'restart' }); restartArm = 0; b.textContent = 'RESTART MATCH';
    $('lobby').classList.add('hidden'); try { controls.lock(); } catch (e) { /* ignore */ }
  } else {
    restartArm = now; b.textContent = 'CLICK AGAIN TO CONFIRM';
    setTimeout(() => { if (Date.now() - restartArm >= 3000) b.textContent = 'RESTART MATCH'; }, 3100);
  }
};

/* ---------------------------------------------------------------- GRAPHICS / PERFORMANCE */
function applyPixelRatio() {
  const pr = clamp(SET.renderScale * autoScale, 0.4, 2.5);
  renderer.setPixelRatio(pr);
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  if (composer) { composer.setPixelRatio(pr); composer.setSize(window.innerWidth, window.innerHeight); }
}
function forceMaterialUpdate() {
  scene.traverse((o) => { const m = o.material; if (m) (Array.isArray(m) ? m : [m]).forEach((x) => { x.needsUpdate = true; }); });
}
/* ---------------------------------------------------------------- SHADERS (custom GLSL) */
const LOOKS = {
  natural:   { sat: 1.05, con: 1.04, tint: [1.0, 1.0, 1.0] },
  vivid:     { sat: 1.30, con: 1.10, tint: [1.02, 1.0, 0.98] },
  cinematic: { sat: 1.08, con: 1.12, tint: [1.05, 1.0, 0.93] },
  tactical:  { sat: 0.85, con: 1.15, tint: [0.98, 1.0, 1.03] },
  warm:      { sat: 1.12, con: 1.05, tint: [1.08, 1.0, 0.88] },
};
const VERT_UV = `varying vec2 vUv;
void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;

/* Final screen pass: FXAA, sharpen, colour grade, vignette, grain, plus gameplay-driven damage / low-health effects. */
const FINAL_FRAG = `
uniform sampler2D tDiffuse;
uniform vec2 uRes;
uniform float uTime, uFxaa, uSharp, uGrain, uVig, uSat, uContrast, uHit, uHurt, uCA;
uniform vec3 uTint;
varying vec2 vUv;
float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
vec3 fxaa(vec2 uv) {
  vec2 px = 1.0 / uRes;
  vec3 cNW = texture2D(tDiffuse, uv + vec2(-1.0, -1.0) * px).rgb;
  vec3 cNE = texture2D(tDiffuse, uv + vec2( 1.0, -1.0) * px).rgb;
  vec3 cSW = texture2D(tDiffuse, uv + vec2(-1.0,  1.0) * px).rgb;
  vec3 cSE = texture2D(tDiffuse, uv + vec2( 1.0,  1.0) * px).rgb;
  vec3 cM  = texture2D(tDiffuse, uv).rgb;
  float lNW = luma(cNW), lNE = luma(cNE), lSW = luma(cSW), lSE = luma(cSE), lM = luma(cM);
  float lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE)));
  float lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));
  vec2 dir = vec2(-((lNW + lNE) - (lSW + lSE)), (lNW + lSW) - (lNE + lSE));
  float dirReduce = max((lNW + lNE + lSW + lSE) * 0.03125, 0.0078125);
  float rcpDirMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + dirReduce);
  dir = clamp(dir * rcpDirMin, vec2(-8.0), vec2(8.0)) * px;
  vec3 rgbA = 0.5 * (texture2D(tDiffuse, uv + dir * (1.0 / 3.0 - 0.5)).rgb + texture2D(tDiffuse, uv + dir * (2.0 / 3.0 - 0.5)).rgb);
  vec3 rgbB = rgbA * 0.5 + 0.25 * (texture2D(tDiffuse, uv + dir * -0.5).rgb + texture2D(tDiffuse, uv + dir * 0.5).rgb);
  float lB = luma(rgbB);
  return (lB < lMin || lB > lMax) ? rgbA : rgbB;
}
void main() {
  vec2 uv = vUv;
  vec2 c = uv - 0.5;
  vec3 col = (uFxaa > 0.5) ? fxaa(uv) : texture2D(tDiffuse, uv).rgb;
  float ca = uCA * (uHit * 0.012 + 0.0006) * length(c) * 2.0;
  if (ca > 0.0) { col.r = texture2D(tDiffuse, uv + c * ca).r; col.b = texture2D(tDiffuse, uv - c * ca).b; }
  if (uSharp > 0.001) {
    vec2 px = 1.0 / uRes;
    vec3 n = texture2D(tDiffuse, uv + vec2(0.0, px.y)).rgb + texture2D(tDiffuse, uv - vec2(0.0, px.y)).rgb
           + texture2D(tDiffuse, uv + vec2(px.x, 0.0)).rgb + texture2D(tDiffuse, uv - vec2(px.x, 0.0)).rgb;
    col += (col * 4.0 - n) * uSharp * 0.25;
  }
  float l = luma(col);
  col = mix(vec3(l), col, uSat * (1.0 - uHurt * 0.55));
  col = (col - 0.5) * uContrast + 0.5;
  col *= uTint;
  float vg = 1.0 - smoothstep(0.30, 0.95, length(c) * 1.35);
  col *= mix(1.0, vg, clamp(uVig + uHurt * (0.35 + 0.25 * sin(uTime * 7.0)), 0.0, 1.0));
  col += vec3(0.30, 0.0, 0.0) * uHit * (0.25 + length(c));
  float g = fract(sin(dot(uv * uRes + fract(uTime) * 61.0, vec2(12.9898, 78.233))) * 43758.5453);
  col += (g - 0.5) * uGrain;
  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;
const makeFinalShader = () => ({
  uniforms: {
    tDiffuse: { value: null }, uRes: { value: new THREE.Vector2(1, 1) }, uTime: { value: 0 }, uFxaa: { value: 0 }, uSharp: { value: 0 },
    uGrain: { value: 0 }, uVig: { value: 0 }, uSat: { value: 1 }, uContrast: { value: 1 }, uTint: { value: new THREE.Vector3(1, 1, 1) },
    uHit: { value: 0 }, uHurt: { value: 0 }, uCA: { value: 0 },
  },
  vertexShader: VERT_UV, fragmentShader: FINAL_FRAG,
});

/* Procedural sky: gradient, sun glow and soft drifting fbm clouds. Drawn last, so covered pixels are skipped by the depth test. */
const SKY_VERT = `varying vec3 vDir;
void main() { vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const SKY_FRAG = `
varying vec3 vDir;
uniform float uTime;
uniform vec3 uSun;
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float fbm(vec2 p) { float v = 0.0, a = 0.5; for (int i = 0; i < 4; i++) { v += a * noise(p); p *= 2.02; a *= 0.5; } return v; }
void main() {
  vec3 d = normalize(vDir);
  float h = d.y;
  vec3 top = vec3(0.20, 0.46, 0.80), mid = vec3(0.56, 0.76, 0.92), hor = vec3(0.86, 0.90, 0.92);
  vec3 col = mix(hor, mid, smoothstep(0.0, 0.25, h));
  col = mix(col, top, smoothstep(0.2, 0.8, h));
  col = mix(col, vec3(0.85, 0.78, 0.62), smoothstep(0.0, 0.2, -h));
  float sd = max(dot(d, normalize(uSun)), 0.0);
  col += vec3(1.0, 0.9, 0.7) * pow(sd, 220.0) * 1.6 + vec3(1.0, 0.8, 0.5) * pow(sd, 8.0) * 0.25;
  if (h > 0.02) {
    vec2 uv = d.xz / (h + 0.15) * 1.2 + vec2(uTime * 0.012, 0.0);
    float cl = smoothstep(0.5, 0.85, fbm(uv * 1.5));
    col = mix(col, vec3(1.0), cl * 0.85 * smoothstep(0.02, 0.25, h));
  }
  gl_FragColor = vec4(pow(col, vec3(2.2)), 1.0);
}`;
/* Animated bombsite marker: soft glow, ring and an outward-moving wave. */
const SITE_FRAG = `
varying vec2 vUv;
uniform float uTime;
void main() {
  float r = length(vUv - 0.5) * 2.0;
  float ring = smoothstep(0.70, 0.74, r) * (1.0 - smoothstep(0.84, 0.88, r));
  float wave = 0.5 + 0.5 * sin(r * 26.0 - uTime * 3.0);
  float glow = (1.0 - smoothstep(0.0, 0.85, r)) * 0.13;
  float a = ring * (0.55 + 0.45 * wave) + glow;
  gl_FragColor = vec4(1.0, 0.30, 0.22, clamp(a, 0.0, 1.0));
}`;
let skyMatShader = null;
function getSkyShader() {
  if (!skyMatShader) skyMatShader = new THREE.ShaderMaterial({ uniforms: { uTime: { value: 0 }, uSun: { value: sun.position.clone().normalize() } }, vertexShader: SKY_VERT, fragmentShader: SKY_FRAG, side: THREE.BackSide, depthWrite: false, fog: false });
  return skyMatShader;
}
function refreshSky() { if (skyDome) skyDome.material = SET.shaders === 'full' && composer ? getSkyShader() : skyMatCanvas; }
function updateSiteMarks() { for (const m of siteMarks) { m.ring.visible = !SET.animSites; m.fx.visible = !!SET.animSites; } }

/* Post-processing chain: scene -> [bloom] -> tone mapping + sRGB -> [final shader pass] */
let postLoading = false, postSig = '', finalPass = null, hitPulse = 0;
const _v2 = new THREE.Vector2();
const postSigNow = () => `${SET.shaders}|${SET.bloom}|${SET.aa && SET.shaders !== 'full'}`;
async function setupPost() {
  if (SET.shaders === 'off' && !SET.bloom) { composer = null; finalPass = null; postSig = ''; refreshSky(); return; }
  if (postLoading || (composer && postSig === postSigNow())) return;
  postLoading = true;
  const sig = postSigNow();
  try {
    const [{ EffectComposer }, { RenderPass }, { UnrealBloomPass }, { OutputPass }, { ShaderPass }] = await Promise.all([
      import('three/addons/postprocessing/EffectComposer.js'), import('three/addons/postprocessing/RenderPass.js'),
      import('three/addons/postprocessing/UnrealBloomPass.js'), import('three/addons/postprocessing/OutputPass.js'),
      import('three/addons/postprocessing/ShaderPass.js')]);
    const w = window.innerWidth, h = window.innerHeight;
    const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, samples: SET.aa && SET.shaders !== 'full' ? 4 : 0 });
    const c = new EffectComposer(renderer, rt);
    c.addPass(new RenderPass(scene, camera));
    if (SET.bloom) c.addPass(new UnrealBloomPass(new THREE.Vector2(w, h), 0.3, 0.5, 0.88));
    c.addPass(new OutputPass());
    let fp = null;
    if (SET.shaders !== 'off') { fp = new ShaderPass(makeFinalShader()); c.addPass(fp); }
    c.setPixelRatio(renderer.getPixelRatio()); c.setSize(w, h);
    const old = composer;
    composer = c; finalPass = fp; postSig = sig;
    if (old && old.dispose) old.dispose();
    applyPostUniforms(); refreshSky();
  } catch (err) {
    console.warn('Post-processing unavailable:', err);
    composer = null; finalPass = null; SET.bloom = false; SET.shaders = 'off'; saveSet(); refreshSky();
  }
  postLoading = false;
  if (SET.shaders === 'off' && !SET.bloom) { composer = null; finalPass = null; postSig = ''; refreshSky(); }
  else if (postSig !== postSigNow()) setupPost();            // settings changed while loading
}
function applyPostUniforms() {
  if (!finalPass) return;
  const u = finalPass.uniforms, L = LOOKS[SET.look] || LOOKS.natural;
  u.uFxaa.value = SET.fxaa ? 1 : 0; u.uSharp.value = SET.sharpen; u.uGrain.value = SET.grain; u.uVig.value = SET.vignette;
  u.uSat.value = L.sat; u.uContrast.value = L.con; u.uTint.value.set(L.tint[0], L.tint[1], L.tint[2]);
  u.uCA.value = SET.chromatic ? 1 : 0;
}
function updatePost(dt, t) {
  hitPulse = Math.max(0, hitPulse - dt * 2.2);
  if (!finalPass) return;
  const u = finalPass.uniforms;
  renderer.getDrawingBufferSize(_v2); u.uRes.value.copy(_v2);
  u.uTime.value = t; u.uHit.value = hitPulse;
  u.uHurt.value = S.alive && S.joined ? clamp((35 - S.hp) / 35, 0, 1) : 0;
}

/* Image-based lighting (PBR reflections / ambient) from a procedural room environment, generated once. */
let envTex = null, envBusy = false;
async function setupEnv() {
  if (!(SET.ibl && SET.fancy)) { if (scene.environment) { scene.environment = null; forceMaterialUpdate(); } return; }
  if (envTex) { if (scene.environment !== envTex) { scene.environment = envTex; forceMaterialUpdate(); } return; }
  if (envBusy) return;
  envBusy = true;
  try {
    const { RoomEnvironment } = await import('three/addons/environments/RoomEnvironment.js');
    const pm = new THREE.PMREMGenerator(renderer);
    envTex = pm.fromScene(new RoomEnvironment(), 0.04).texture; pm.dispose();
    scene.environmentIntensity = 0.35;
    if (SET.ibl && SET.fancy) { scene.environment = envTex; forceMaterialUpdate(); }
  } catch (err) { console.warn('Environment lighting unavailable:', err); SET.ibl = false; }
  envBusy = false;
}

let lastGfxKey = '';
function sendNetSettings() { socket.emit('settings', { interp: effInterp(), rate: SET.netRate }); }
function applySettings() {
  applyPixelRatio();
  const sh = SET.shadows | 0;
  renderer.shadowMap.enabled = sh > 0; sun.castShadow = sh > 0;
  if (sh > 0) {
    const size = [0, 1024, 2048, 4096][sh];
    renderer.shadowMap.type = sh === 1 ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap;
    if (sun.shadow.mapSize.x !== size) { sun.shadow.mapSize.set(size, size); if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; } }
  }
  renderer.shadowMap.needsUpdate = true;
  renderer.toneMapping = SET.fancy ? THREE.ACESFilmicToneMapping : THREE.NoToneMapping;
  renderer.toneMappingExposure = 1.15;
  if (SET.texSize !== texSizeBuilt) rebuildTextures();
  refreshWorldMaterials();
  const key = `${sh}|${SET.fancy}`;
  if (key !== lastGfxKey) { lastGfxKey = key; forceMaterialUpdate(); }
  setupPost(); setupEnv(); applyPostUniforms(); refreshSky(); updateSiteMarks();
  if (cloudGroup) { cloudGroup.visible = SET.particles; dust.visible = SET.particles; }
  if (outlineMesh) outlineMesh.visible = SET.outlines;
  scene.fog.near = SET.fog ? 70 : 9999; scene.fog.far = SET.fog ? 170 : 10000;
  hemi.intensity = 0.95 * SET.brightness; sun.intensity = 1.1 * SET.brightness;
  camera.fov = me.scoped ? 22 : SET.fov; camera.updateProjectionMatrix();
  controls.pointerSpeed = (me.scoped ? 0.3 : 1) * SET.sens;
  if (master) master.gain.value = SET.volume;
  const root = document.documentElement.style;
  root.setProperty('--xh', SET.xhColor); root.setProperty('--hs', SET.hudScale);
  $('meter').classList.toggle('hidden', SET.meter === 'off');
  $('meterDetail').classList.toggle('hidden', SET.meter !== 'detailed');
  $('killfeed').style.display = SET.killfeed ? '' : 'none';
  $('chat').style.display = SET.chat ? '' : 'none';
  xhKey = '';
  sendNetSettings();
  saveSet();
}

/* adaptive resolution: lowers render scale automatically when FPS drops */
let lowCount = 0, highCount = 0, veryLow = 0;
function downgradePreset() {
  const order = ['ultra', 'high', 'medium', 'low', 'potato'], i = order.indexOf(SET.preset);
  const next = i >= 0 ? order[i + 1] : 'low';
  if (!next) return;
  Object.assign(SET, { preset: next }, PRESETS[next]); autoScale = 1;
  applySettings(); toast(`Low FPS: switched to ${next.toUpperCase()} graphics`);
}
function adaptiveTick() {
  if (!SET.adaptive || !S.joined) { lowCount = highCount = veryLow = 0; return; }
  const target = Math.min(SET.fpsCap || 60, 60);
  if (meter.fps < target * 0.75) {
    highCount = 0;
    if (++lowCount >= 3 && autoScale > 0.5) { autoScale = Math.max(0.5, autoScale - 0.1); applyPixelRatio(); lowCount = 0; }
  } else if (meter.fps >= target * 0.97 && autoScale < 1) {
    lowCount = 0;
    if (++highCount >= 16) { autoScale = Math.min(1, autoScale + 0.05); applyPixelRatio(); highCount = 0; }
  } else { lowCount = highCount = 0; }
  if (autoScale <= 0.5 && meter.fps < 22) { if (++veryLow >= 10) { veryLow = 0; downgradePreset(); } } else veryLow = 0;
}

/* ---------------------------------------------------------------- FPS / PING METER */
const meter = { fps: 0, low: 0, acc: 0, cnt: 0, times: [], fpsHist: [], pingHist: [], rtt: 0, avg: 0, jitter: 0, last: null,
  snaps: 0, snapRate: 0, lastSnap: 0, stalls: 0, tick: 0 };
function meterSnap() {
  const n = performance.now();
  if (meter.lastSnap && n - meter.lastSnap > 70) meter.stalls++;
  meter.lastSnap = n; meter.snaps++;
}
setInterval(() => { meter.snapRate = meter.snaps; meter.snaps = 0; }, 1000);
setInterval(() => { meter.stalls = 0; }, 30000);
setInterval(() => {
  if (!socket.connected) return;
  const t0 = performance.now();
  socket.emit('pingCheck', () => {
    const r = performance.now() - t0;
    meter.rtt = r; meter.avg = meter.avg ? meter.avg * 0.8 + r * 0.2 : r;
    if (meter.last !== null) meter.jitter = meter.jitter * 0.8 + Math.abs(r - meter.last) * 0.2;
    meter.last = r;
    meter.pingHist.push(r); if (meter.pingHist.length > 75) meter.pingHist.shift();
  });
  if (SET.interpAuto && ++meter.tick % 10 === 0) {
    const target = clamp(Math.round(33 + meter.jitter * 3 + meter.avg * 0.1 + meter.stalls * 2), 30, 120);
    if (Math.abs(target - SET.interp) >= 5) { SET.interp = target; sendNetSettings(); saveSet(); }
  }
}, 500);

function meterFrame(dt) {
  meter.acc += dt; meter.cnt++;
  meter.times.push(dt); if (meter.times.length > 240) meter.times.shift();
  if (meter.acc < 0.5) return;
  meter.fps = Math.round(meter.cnt / meter.acc);
  const sorted = [...meter.times].sort((a, b) => b - a);
  meter.low = Math.round(1 / (sorted[Math.floor(sorted.length * 0.01)] || dt));
  meter.fpsHist.push(meter.fps); if (meter.fpsHist.length > 75) meter.fpsHist.shift();
  meter.acc = 0; meter.cnt = 0;
  adaptiveTick(); drawMeter();
}
function drawGraph(id, data, max, colorFn, label) {
  const cv = $(id), g = cv.getContext('2d'), w = cv.width, h = cv.height, n = 75, bw = w / n;
  g.clearRect(0, 0, w, h);
  data.forEach((v, i) => { const bh = Math.max(1, Math.min(h - 12, (v / max) * (h - 12))); g.fillStyle = colorFn(v); g.fillRect((n - data.length + i) * bw, h - bh, bw - 0.5, bh); });
  g.fillStyle = '#fff'; g.font = '10px sans-serif'; g.fillText(label, 4, 10);
}
const pingColor = (v) => (v < 40 ? '#6dff8a' : v < 80 ? '#ffd24a' : '#ff6a5a');
const fpsColor = (v) => (v >= 55 ? '#6dff8a' : v >= 30 ? '#ffd24a' : '#ff6a5a');
function drawMeter() {
  if (SET.meter === 'off') return;
  const ping = Math.round(meter.rtt || netPing);
  $('mPing').textContent = `PING ${ping} ms`; $('mPing').style.color = pingColor(ping);
  $('mFps').textContent = `${meter.fps} FPS`; $('mFps').style.color = fpsColor(meter.fps);
  if (SET.meter !== 'detailed') return;
  drawGraph('gFps', meter.fpsHist, Math.max(60, ...meter.fpsHist), fpsColor, 'FPS');
  drawGraph('gPing', meter.pingHist, Math.max(100, ...meter.pingHist), pingColor, 'PING (ms)');
  const q = meter.avg < 40 && meter.jitter < 8 && meter.stalls < 3 ? 'Excellent' : meter.avg < 80 && meter.jitter < 20 && meter.stalls < 10 ? 'Good' : meter.avg < 150 ? 'Fair' : 'Poor';
  $('meterStats').textContent =
    `Network: ${q}   ping avg ${Math.round(meter.avg)} ms   jitter ${meter.jitter.toFixed(1)} ms\n` +
    `FPS ${meter.fps}  (1% low ${meter.low})   frame ${(1000 / Math.max(1, meter.fps)).toFixed(1)} ms\n` +
    `Server updates ${meter.snapRate}/s   stalls(30s) ${meter.stalls}\n` +
    `Render ${Math.round(SET.renderScale * autoScale * 100)}%   interp ${SET.interp} ms`;
}
function cycleMeter() {
  SET.meter = { off: 'simple', simple: 'detailed', detailed: 'off' }[SET.meter] || 'simple';
  applySettings(); drawMeter();
}

/* ---------------------------------------------------------------- SETTINGS MENU */
const pct = (v) => Math.round(v * 100) + '%';
const SCHEMA = {
  Graphics: [
    { k: 'preset', type: 'select', label: 'Quality preset', opts: [['potato', 'Potato (weakest PCs)'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['ultra', 'Ultra'], ['custom', 'Custom']], hint: 'Auto-picked on first run from your GPU. Choose Potato or Low if the game stutters.' },
    { k: 'renderScale', type: 'range', label: 'Render resolution', min: 0.5, max: 1.5, step: 0.05, fmt: pct, gfx: true, hint: 'Biggest FPS lever. Under 100% is blurrier but faster, over 100% is sharper.' },
    { k: 'shadows', type: 'select', num: true, label: 'Shadows', opts: [[0, 'Off'], [1, 'Low'], [2, 'Medium'], [3, 'High']], gfx: true },
    { k: 'shadowRate', type: 'select', num: true, label: 'Shadow update rate', opts: [[1, 'Every frame'], [2, 'Every 2nd frame'], [4, 'Every 4th frame'], [8, 'Every 8th frame']], gfx: true, hint: 'Lower rates are much cheaper; shadows of moving players update less often.' },
    { k: 'fancy', type: 'check', label: 'Textures and realistic lighting', gfx: true },
    { k: 'ibl', type: 'check', label: 'Environment lighting (PBR reflections)', gfx: true, hint: 'Needs "Textures and realistic lighting".' },
    { k: 'texSize', type: 'select', num: true, label: 'Texture quality', opts: [[128, 'Low (128 px)'], [256, 'High (256 px)']], gfx: true },
    { k: 'shaders', type: 'select', label: 'Shaders', opts: [['off', 'Off (fastest)'], ['on', 'On: grading, vignette, damage effects'], ['full', 'Full: + procedural sky, animated markers']], gfx: true, hint: 'Custom GLSL post-processing. Costs one extra full-screen pass; turn off on weak GPUs.' },
    { k: 'look', type: 'select', label: 'Color look', opts: [['natural', 'Natural'], ['vivid', 'Vivid'], ['cinematic', 'Cinematic'], ['tactical', 'Tactical (muted, high contrast)'], ['warm', 'Warm desert']], hint: 'Needs Shaders On or Full.' },
    { k: 'fxaa', type: 'check', label: 'FXAA anti-aliasing (shader)', gfx: true, hint: 'Cheaper than MSAA. Needs Shaders On or Full.' },
    { k: 'sharpen', type: 'range', label: 'Sharpen', min: 0, max: 1, step: 0.05, fmt: pct },
    { k: 'grain', type: 'range', label: 'Film grain', min: 0, max: 0.08, step: 0.005, fmt: (v) => Math.round(v * 1000) / 10 + '%' },
    { k: 'vignette', type: 'range', label: 'Vignette', min: 0, max: 1, step: 0.05, fmt: pct },
    { k: 'chromatic', type: 'check', label: 'Chromatic aberration on hit' },
    { k: 'animSites', type: 'check', label: 'Animated bombsite markers', gfx: true },
    { k: 'bloom', type: 'check', label: 'Bloom (glow on flashes and sun)', gfx: true },
    { k: 'particles', type: 'check', label: 'Clouds and floating dust', gfx: true },
    { k: 'fog', type: 'check', label: 'Distance fog', gfx: true },
    { k: 'outlines', type: 'check', label: 'Edge outlines on walls', gfx: true },
    { k: 'effects', type: 'check', label: 'Tracers, impacts and explosions', gfx: true },
    { k: 'aa', type: 'check', label: 'MSAA anti-aliasing (smooth edges)', gfx: true, hint: 'Reload the page after changing this one.' },
    { k: 'brightness', type: 'range', label: 'Brightness', min: 0.7, max: 1.5, step: 0.05, fmt: pct },
    { k: 'fov', type: 'range', label: 'Field of view', min: 60, max: 110, step: 1, fmt: (v) => v + '\u00b0' },
  ],
  Performance: [
    { k: 'fpsCap', type: 'select', num: true, label: 'FPS limit', opts: [[0, 'Unlimited'], [30, '30'], [60, '60'], [75, '75'], [90, '90'], [120, '120'], [144, '144'], [165, '165'], [240, '240']], hint: 'Browsers sync to your monitor refresh rate. A lower cap saves heat and battery.' },
    { k: 'adaptive', type: 'check', label: 'Adaptive resolution', hint: 'Lowers resolution automatically when FPS drops and restores it when it recovers. If FPS stays very low it also steps the preset down.' },
    { k: 'meter', type: 'select', label: 'FPS / ping meter', opts: [['off', 'Off'], ['simple', 'Simple'], ['detailed', 'Detailed with graphs']], hint: 'Press F3 in game to cycle meter modes.' },
  ],
  Interface: [
    { k: 'hudScale', type: 'range', label: 'HUD size', min: 0.7, max: 1.4, step: 0.05, fmt: pct },
    { k: 'radar', type: 'check', label: 'Radar' },
    { k: 'radarSize', type: 'range', label: 'Radar size', min: 100, max: 260, step: 10, fmt: (v) => v + ' px' },
    { k: 'radarRotate', type: 'check', label: 'Radar rotates with you' },
    { k: 'killfeed', type: 'check', label: 'Kill feed' },
    { k: 'chat', type: 'check', label: 'Chat' },
    { k: 'dmgIndicator', type: 'check', label: 'Damage flash and direction' },
    { k: 'dmgNumbers', type: 'check', label: 'Floating damage numbers' },
    { k: 'xhColor', type: 'select', label: 'Crosshair color', opts: [['#8dff4a', 'Green'], ['#ffffff', 'White'], ['#00e5ff', 'Cyan'], ['#ff4d4d', 'Red'], ['#ffe14a', 'Yellow']] },
    { k: 'xhSize', type: 'range', label: 'Crosshair length', min: 3, max: 20, step: 1, fmt: (v) => v + ' px' },
    { k: 'xhThick', type: 'range', label: 'Crosshair thickness', min: 1, max: 4, step: 1, fmt: (v) => v + ' px' },
    { k: 'xhDot', type: 'check', label: 'Center dot' },
    { k: 'xhDynamic', type: 'check', label: 'Crosshair expands when moving or firing' },
  ],
  Controls: [
    { k: 'forward', type: 'bind', label: 'Move forward' }, { k: 'back', type: 'bind', label: 'Move back' },
    { k: 'left', type: 'bind', label: 'Move left' }, { k: 'right', type: 'bind', label: 'Move right' },
    { k: 'jump', type: 'bind', label: 'Jump' }, { k: 'crouch', type: 'bind', label: 'Crouch' }, { k: 'walk', type: 'bind', label: 'Walk (quiet, accurate)' },
    { k: 'use', type: 'bind', label: 'Use: plant / defuse' }, { k: 'reload', type: 'bind', label: 'Reload' }, { k: 'buy', type: 'bind', label: 'Buy menu' },
    { k: 'primary', type: 'bind', label: 'Primary weapon' }, { k: 'pistol', type: 'bind', label: 'Pistol' }, { k: 'knife', type: 'bind', label: 'Knife' },
    { k: 'lastWeapon', type: 'bind', label: 'Last weapon' }, { k: 'dropBomb', type: 'bind', label: 'Drop bomb' },
    { k: 'scoreboard', type: 'bind', label: 'Scoreboard' }, { k: 'chatAll', type: 'bind', label: 'Chat (all)' }, { k: 'chatTeam', type: 'bind', label: 'Chat (team)' },
    { k: 'radio', type: 'bind', label: 'Radio menu' }, { k: 'menu', type: 'bind', label: 'Team / bots menu', hint: 'Click a key, then press the new key. Esc cancels. Keys already in use are swapped.' },
    { k: 'crouchToggle', type: 'check', label: 'Toggle crouch (instead of hold)' },
    { k: 'walkToggle', type: 'check', label: 'Toggle walk (instead of hold)' },
    { k: 'wheelSwitch', type: 'check', label: 'Mouse wheel switches weapons' },
    { k: 'resetBinds', type: 'button', label: 'Default keys', text: 'Reset', run: () => { SET.binds = { ...DEFAULT_BINDS }; saveSet(); } },
  ],
  Network: [
    { k: 'interpAuto', type: 'check', label: 'Auto smoothing', hint: 'Picks the smoothing delay from your measured jitter.' },
    { k: 'interp', type: 'range', label: 'Smoothing delay', min: 20, max: 150, step: 5, fmt: (v) => v + ' ms', hint: 'Lower = more responsive, may look jittery on bad Wi-Fi. Higher = smoother on high ping. Hit registration adapts to it.' },
    { k: 'sendRate', type: 'select', num: true, label: 'Movement send rate', opts: [[60, '60 per second'], [30, '30 per second'], [20, '20 per second']], hint: 'Lower values use less upload bandwidth.' },
    { k: 'netRate', type: 'select', num: true, label: 'Server update rate (download)', opts: [[60, '60 per second'], [30, '30 per second'], [20, '20 per second']], hint: 'Lower values cut CPU and bandwidth on weak PCs or slow Wi-Fi. Smoothing delay rises automatically to compensate.' },
  ],
  Game: [
    { k: 'sens', type: 'range', label: 'Mouse sensitivity', min: 0.2, max: 3, step: 0.05, fmt: (v) => v.toFixed(2) + 'x' },
    { k: 'volume', type: 'range', label: 'Volume', min: 0, max: 1, step: 0.05, fmt: pct },
    { k: 'hitSound', type: 'check', label: 'Hit sound' },
    { k: 'viewmodel', type: 'check', label: 'Show weapon model' },
    { k: 'bob', type: 'check', label: 'Weapon bobbing' },
  ],
};
let setTab = 'Graphics';
function changeSetting(f, v) {
  SET[f.k] = v;
  if (f.k === 'preset' && v !== 'custom') { Object.assign(SET, PRESETS[v]); autoScale = 1; }
  else if (f.gfx) SET.preset = 'custom';
  if (f.k === 'renderScale') autoScale = 1;
  if (f.k === 'aa') toast('Reload the page to apply anti-aliasing');
  applySettings();
}
function renderSettings() {
  const tabs = $('setTabs'); tabs.textContent = '';
  for (const name of Object.keys(SCHEMA)) {
    const b = document.createElement('button'); b.textContent = name; b.className = 'tab' + (name === setTab ? ' on' : '');
    b.onclick = () => { setTab = name; renderSettings(); }; tabs.append(b);
  }
  const body = $('setBody'); body.textContent = '';
  for (const f of SCHEMA[setTab]) {
    const row = document.createElement('div'); row.className = 'row';
    const lab = document.createElement('label'); lab.textContent = f.label; row.append(lab);
    if (f.type === 'select') {
      const c = document.createElement('select');
      for (const [v, t] of f.opts) { const o = document.createElement('option'); o.value = v; o.textContent = t; c.append(o); }
      c.value = String(SET[f.k]);
      c.onchange = () => { changeSetting(f, f.num ? Number(c.value) : c.value); renderSettings(); };
      row.append(c);
    } else if (f.type === 'check') {
      const c = document.createElement('input'); c.type = 'checkbox'; c.checked = !!SET[f.k];
      c.onchange = () => { changeSetting(f, c.checked); renderSettings(); };
      row.append(c);
    } else if (f.type === 'bind') {
      const c = document.createElement('button'); c.className = 'bindBtn'; c.textContent = keyName(SET.binds[f.k]);
      c.onclick = () => startRebind(f.k, c);
      row.append(c);
    } else if (f.type === 'button') {
      const c = document.createElement('button'); c.className = 'bindBtn'; c.textContent = f.text;
      c.onclick = () => { f.run(); renderSettings(); };
      row.append(c);
    } else {
      const c = document.createElement('input'); c.type = 'range'; c.min = f.min; c.max = f.max; c.step = f.step; c.value = SET[f.k];
      const val = document.createElement('span'); val.className = 'val'; val.textContent = f.fmt(SET[f.k]);
      c.disabled = f.k === 'interp' && SET.interpAuto;
      c.oninput = () => { val.textContent = f.fmt(Number(c.value)); changeSetting(f, Number(c.value)); };
      c.onchange = () => renderSettings();
      row.append(c, val);
    }
    body.append(row);
    if (f.hint) { const h = document.createElement('div'); h.className = 'hint'; h.textContent = f.hint; body.append(h); }
  }
}
function openSettings(on) {
  $('settings').classList.toggle('hidden', !on);
  if (on) { if (document.pointerLockElement) document.exitPointerLock(); renderSettings(); }
  else if (S.joined && $('lobby').classList.contains('hidden') && !controls.isLocked) $('pause').classList.remove('hidden');
}
$('lobbySettings').onclick = () => openSettings(true);
$('pauseSettings').addEventListener('click', (e) => { e.stopPropagation(); openSettings(true); });
$('setClose').onclick = () => openSettings(false);
$('setReset').onclick = () => { Object.assign(SET, DEFAULT_SET); autoScale = 1; applySettings(); renderSettings(); };

/* ---------------------------------------------------------------- MAIN LOOP */
let last = performance.now(), lastRender = 0, frameNo = 0;
function frame(t) {
  requestAnimationFrame(frame);
  if (SET.fpsCap && t - lastRender < 1000 / SET.fpsCap - 1.5) return;
  lastRender = t;
  const dt = Math.min(0.05, (t - last) / 1000); last = t;
  meterFrame(dt);

  if (S.joined) {
    updateLocal(dt);
    tryFire(performance.now());
    if (me.scoped && (S.weapon !== 'awp' || !S.alive)) setScope(false);
  }
  updateRemotes(dt);
  updateFx(dt);
  updateAtmosphere(dt);
  updatePost(dt, performance.now() / 1000);
  if (SET.shadows > 0 && ++frameNo % SET.shadowRate === 0) renderer.shadowMap.needsUpdate = true;
  vm.visible = SET.viewmodel && S.alive && !me.scoped && S.joined;

  // viewmodel animation
  if (vmGun) {
    const spd = Math.hypot(me.vx, me.vz) * (me.onGround ? 1 : 0.2) * (SET.bob ? 1 : 0);
    bobT += dt * (4 + spd * 1.6);
    vmKick = Math.max(0, vmKick - dt * 9); vmSwitch = Math.max(0, vmSwitch - dt * 4.5);
    let rp = 0;
    if (S.reloading) { const W = CFG.weapons[S.reloading.key]; rp = clamp(1 - (S.reloading.endsAt - serverNow()) / W.reloadMs, 0, 1); }
    const dip = Math.sin(rp * Math.PI);
    vm.position.set(vmBase.x + Math.sin(bobT) * 0.004 * spd * 0.3, vmBase.y + Math.abs(Math.cos(bobT)) * 0.004 * spd * 0.3 - vmSwitch * 0.3 - dip * 0.12, vmBase.z + vmKick * 0.05);
    vm.rotation.set(vmKick * 0.08 - dip * 0.9, S.weapon === 'knife' ? -vmKick * 0.5 : 0, S.weapon === 'knife' ? vmKick * 0.3 : 0);
    if (flashTime > 0) { flashTime -= dt; vmFlash.visible = true; vmFlash.scale.setScalar(0.7 + Math.random() * 0.8); } else vmFlash.visible = false;
    flashLight.intensity = flashTime > 0 && SET.fancy ? 5 : 0;
  }

  // planted bomb beeping
  if (S.bomb.state === 'planted' && S.bomb.pos) {
    const rem = S.bomb.explodesAt - serverNow();
    bombLight.visible = (Math.floor(performance.now() / 150) % 2) === 0;
    if (performance.now() > nextBeep && rem > 0) {
      sfx('beep', S.bomb.pos);
      nextBeep = performance.now() + 120 + 880 * clamp(rem / CFG.bombTime, 0, 1);
    }
  } else bombLight.visible = true;

  if (S.joined) {
    updateTimerHud(); updateHint(); updateCrosshair(dt); drawRadar(dt);
    if (S.phase !== 'buy' && S.phase !== 'warmup' && S.phase !== 'countdown' && buyOpen) openBuy(false);
    if (hud.bannerT && performance.now() > hud.bannerT) { hud.bannerT = 0; hud.banner.querySelector('.main').textContent = ''; hud.banner.querySelector('.sub').textContent = ''; }
    if (hud.toastT && performance.now() > hud.toastT) { hud.toastT = 0; $('toast').textContent = ''; }
  }
  if (composer) composer.render(dt); else renderer.render(scene, camera);
}
