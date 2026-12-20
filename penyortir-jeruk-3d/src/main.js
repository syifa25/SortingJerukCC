import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import './style.css';

// ─── Constants ────────────────────────────────────────────────────────────────

const GRADE_LABEL = { unripe: 'Mentah', half_ripe: 'Setengah Matang', ripe: 'Matang' };
const GRADE_COLOR = { unripe: 0x69a95b, half_ripe: 0xe4c94f, ripe: 0xf28a32 };
const GRADE_HEX   = { unripe: '#69a95b', half_ripe: '#e4c94f', ripe: '#f28a32' };
const BIN_Z       = { unripe: -3.6, half_ripe: 0, ripe: 3.6 };

// Belt
const BELT_X0       = -7.0;   // belt start
const BELT_X1       =  3.0;   // belt end / lane start
const BELT_START_X  = -6.5;   // where oranges land from the hopper
const BELT_SPEED    = 3.0;
const LANE_SPEED    = 3.0;
const SENSOR_X      = 0.2;

// Heights
const SURF_Y   = 0.77;                    // top of belt / lanes
const ORANGE_R = 0.36;                    // fruit radius (xz)
const ORANGE_Y = SURF_Y + ORANGE_R * 0.91; // centre height when resting on a surface

// Diverter gate (two side-hinged flaps)
const GATE_X        = 3.15;
const FLAP_LEN      = 1.9;
const FLAP_HINGE_Z  = 1.1;
const FLAP_ANGLE    = 0.66;   // ≈ 38°
const GATE_REQUEST_X = 2.0;   // orange asks for the gate here (once classified)
const HOLD_X         = 2.75;  // orange waits here until gate is ready
const MIN_GAP        = 0.95;  // minimum spacing between oranges on the belt

// Lanes + bins
const LANE_START_X = 5.0;
const LANE_W       = 1.5;
const BIN_CX       = 9.85;
const BIN_FLOOR    = -0.5;
const GRAVITY      = 18;

// ─── State ────────────────────────────────────────────────────────────────────

let running = false, paused = false, speed = 1, spawnInterval = 1.5;
let spawnTimer = 0, totalProcessed = 0, pendingFromImage = null;

const counts = { unripe: 0, half_ripe: 0, ripe: 0 };
const latency = {
  cloud: { samples: [], sum: 0, min: Infinity, max: -Infinity },
  edge:  { samples: [], sum: 0, min: Infinity, max: -Infinity },
};

let classifyMode = 'edge'; // 'cloud' | 'edge'
let workerUrl = localStorage.getItem('workerUrl') || '';

// ─── Three.js globals ─────────────────────────────────────────────────────────

let scene, camera, renderer, clock;
let activeOranges = [];

// Shared resources (created once, never disposed per-orange)
let fruitGeo, stemGeo, leafGeo, ringGeo, stemMat, leafMat, peelBump;

// Scene objects we animate
let scannerGlowMesh = null;
let scannerCurtain  = null;
let scannerPulseT   = 0;
const scanFlash     = { t: 0, color: 0x00ff88 };
const beltMarkers   = [];
const BELT_PERIOD   = 9.6;
const labels        = [];
const lanes         = {};   // grade → { curve, length }
const bins          = {};   // grade → { cx, z, next, items, label }

// Diverter gate
let flapPos = null;  // hinged on +z side, pushes oranges toward -z  (unripe)
let flapNeg = null;  // hinged on -z side, pushes oranges toward +z  (ripe)
let gateOwner = null;

// ─── Camera orbit state ───────────────────────────────────────────────────────

const orbit = {
  theta: 0.3,
  phi:   0.95,
  radius: 18,
  target: new THREE.Vector3(2.6, 0.4, 0),
  dragging: false,
  lastX: 0, lastY: 0,
};

function applyOrbit() {
  const x = orbit.target.x + orbit.radius * Math.sin(orbit.phi) * Math.sin(orbit.theta);
  const y = orbit.target.y + orbit.radius * Math.cos(orbit.phi);
  const z = orbit.target.z + orbit.radius * Math.sin(orbit.phi) * Math.cos(orbit.theta);
  camera.position.set(x, y, z);
  camera.lookAt(orbit.target);
}

function initCameraControls(el) {
  el.addEventListener('mousedown', e => {
    orbit.dragging = true;
    orbit.lastX = e.clientX;
    orbit.lastY = e.clientY;
  });
  window.addEventListener('mouseup',  () => { orbit.dragging = false; });
  window.addEventListener('mousemove', e => {
    if (!orbit.dragging) return;
    const dx = e.clientX - orbit.lastX;
    const dy = e.clientY - orbit.lastY;
    orbit.lastX = e.clientX;
    orbit.lastY = e.clientY;
    orbit.theta -= dx * 0.008;
    orbit.phi    = Math.max(0.12, Math.min(Math.PI / 2 - 0.05, orbit.phi + dy * 0.006));
    applyOrbit();
  });
  el.addEventListener('wheel', e => {
    e.preventDefault();
    orbit.radius = Math.max(5, Math.min(34, orbit.radius + e.deltaY * 0.02));
    applyOrbit();
  }, { passive: false });

  // Touch support
  let lastTouchDist = 0;
  el.addEventListener('touchstart', e => {
    if (e.touches.length === 1) {
      orbit.dragging = true;
      orbit.lastX = e.touches[0].clientX;
      orbit.lastY = e.touches[0].clientY;
    } else if (e.touches.length === 2) {
      orbit.dragging = false;
      lastTouchDist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      );
    }
  });
  el.addEventListener('touchmove', e => {
    e.preventDefault();
    if (e.touches.length === 1 && orbit.dragging) {
      const dx = e.touches[0].clientX - orbit.lastX;
      const dy = e.touches[0].clientY - orbit.lastY;
      orbit.lastX = e.touches[0].clientX;
      orbit.lastY = e.touches[0].clientY;
      orbit.theta -= dx * 0.008;
      orbit.phi    = Math.max(0.12, Math.min(Math.PI / 2 - 0.05, orbit.phi + dy * 0.006));
      applyOrbit();
    } else if (e.touches.length === 2) {
      const dist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      );
      orbit.radius = Math.max(5, Math.min(34, orbit.radius - (dist - lastTouchDist) * 0.05));
      lastTouchDist = dist;
      applyOrbit();
    }
  }, { passive: false });
  el.addEventListener('touchend', () => { orbit.dragging = false; });
}

// ─── DOM helpers ──────────────────────────────────────────────────────────────

const $ = id => document.getElementById(id);
const setText = (id, v) => { const el = $(id); if (el) el.textContent = v; };

// ─── Classification ───────────────────────────────────────────────────────────

function rgbToHue(r, g, b) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const delta = max - min;
  if (delta < 0.001) return -1;
  let h;
  if (max === rn)      h = ((gn - bn) / delta) % 6;
  else if (max === gn) h = (bn - rn) / delta + 2;
  else                 h = (rn - gn) / delta + 4;
  h = h * 60;
  if (h < 0) h += 360;
  return h;
}

function classifyLocal(r, g, b) {
  const hue = rgbToHue(r, g, b);
  let grade;
  if (hue < 0)                      grade = 'ripe';
  else if (hue >= 80 && hue <= 150) grade = 'unripe';
  else if (hue >= 40 && hue < 80)   grade = 'half_ripe';
  else if (hue >= 10 && hue < 40)   grade = 'ripe';
  else                              grade = 'unripe';
  return { grade, hue: Math.round(hue * 10) / 10, r, g, b };
}

// POST helper with timeout so a hung worker can never block the belt forever
async function postJson(url, body, timeoutMs = 4000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function classifyCloud(r, g, b) {
  return postJson(workerUrl.replace(/\/$/, '') + '/classify', { r, g, b });
}

async function classifyOrange(r, g, b) {
  const mode = classifyMode;
  const t0 = performance.now();
  let result;

  if (mode === 'cloud' && workerUrl) {
    try {
      result = await classifyCloud(r, g, b);
    } catch (err) {
      console.warn('Cloud classify failed, falling back to edge:', err);
      result = classifyLocal(r, g, b);
      // Don't record latency for failed cloud call
      return { ...result, mode: 'edge_fallback', latencyMs: 0 };
    }
  } else {
    result = classifyLocal(r, g, b);
  }

  const latencyMs = Math.round((performance.now() - t0) * 10) / 10;
  recordLatency(mode === 'cloud' && workerUrl ? 'cloud' : 'edge', latencyMs);
  return { ...result, mode, latencyMs };
}

function classifyImageCloud(r, g, b) {
  // Worker /classify-image accepts {r,g,b} — extraction happens client-side
  return postJson(workerUrl.replace(/\/$/, '') + '/classify-image', { r, g, b });
}

// ─── Latency tracking ─────────────────────────────────────────────────────────

function recordLatency(mode, ms) {
  const s = latency[mode];
  s.samples.push(ms);
  s.sum += ms;
  if (ms < s.min) s.min = ms;
  if (ms > s.max) s.max = ms;
  updateLatencyUI();
}

function updateLatencyUI() {
  for (const mode of ['cloud', 'edge']) {
    const s = latency[mode];
    const n = s.samples.length;
    const pfx = mode === 'cloud' ? 'ltCloud' : 'ltEdge';
    setText(pfx + 'Req', n);
    setText(pfx + 'Avg', n ? (s.sum / n).toFixed(1) + ' ms' : '—');
    setText(pfx + 'Min', n ? s.min.toFixed(1) + ' ms' : '—');
    setText(pfx + 'Max', n ? s.max.toFixed(1) + ' ms' : '—');
  }
  const cloudN = latency.cloud.samples.length;
  const edgeN  = latency.edge.samples.length;
  setText('cloudLatency', cloudN ? (latency.cloud.sum / cloudN).toFixed(1) + ' ms' : '— ms');
  setText('edgeLatency',  edgeN  ? (latency.edge.sum  / edgeN).toFixed(1)  + ' ms' : '— ms');
}

// ─── Random orange generator ───────────────────────────────────────────────────

function randomOrangeRGB() {
  const roll = Math.random();
  if (roll < 0.33) {
    // Unripe – green: hue ~90-140
    const hue = 90 + Math.random() * 50;
    return hsvToRgb(hue, 0.5 + Math.random() * 0.3, 0.45 + Math.random() * 0.25);
  } else if (roll < 0.66) {
    // Half-ripe – yellow: hue ~45-78
    const hue = 45 + Math.random() * 33;
    return hsvToRgb(hue, 0.55 + Math.random() * 0.3, 0.7 + Math.random() * 0.2);
  } else {
    // Ripe – orange: hue ~12-38
    const hue = 12 + Math.random() * 26;
    return hsvToRgb(hue, 0.7 + Math.random() * 0.25, 0.8 + Math.random() * 0.15);
  }
}

function hsvToRgb(h, s, v) {
  const c = v * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = v - c;
  let r = 0, g = 0, b = 0;
  if      (h < 60)  { r = c; g = x; }
  else if (h < 120) { r = x; g = c; }
  else if (h < 180) { g = c; b = x; }
  else if (h < 240) { g = x; b = c; }
  else if (h < 300) { r = x; b = c; }
  else              { r = c; b = x; }
  return {
    r: Math.round((r + m) * 255),
    g: Math.round((g + m) * 255),
    b: Math.round((b + m) * 255),
  };
}

// NOTE: values are sRGB (0-255). Telling three.js so is what stops the fruit
// looking washed-out / cream — `new THREE.Color(r, g, b)` assumes *linear*.
function rgbToThreeColor(r, g, b) {
  return new THREE.Color().setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace);
}

// ─── Three.js scene ───────────────────────────────────────────────────────────

function initThree() {
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0e1c17);
  scene.fog = new THREE.FogExp2(0x0e1c17, 0.028);

  const sceneEl = $('scene');
  camera = new THREE.PerspectiveCamera(40, sceneEl.clientWidth / sceneEl.clientHeight, 0.1, 120);

  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(sceneEl.clientWidth, sceneEl.clientHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;   // was 1.4 — that was blowing the fruit out
  sceneEl.appendChild(renderer.domElement);

  clock = new THREE.Clock();

  // ── Image-based lighting: gives metal + fruit believable reflections ──
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.45;
  pmrem.dispose();

  // ── Lighting ──
  const keyLight = new THREE.DirectionalLight(0xfff1dc, 2.6);
  keyLight.position.set(6, 12, 9);
  keyLight.target.position.set(2.5, 0, 0);
  scene.add(keyLight.target);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(2048, 2048);
  keyLight.shadow.camera.near = 1;
  keyLight.shadow.camera.far = 40;
  keyLight.shadow.camera.left = -16;
  keyLight.shadow.camera.right = 16;
  keyLight.shadow.camera.top = 10;
  keyLight.shadow.camera.bottom = -10;
  keyLight.shadow.bias = -0.0008;
  keyLight.shadow.normalBias = 0.03;
  scene.add(keyLight);

  const fillLight = new THREE.DirectionalLight(0x9fd4c8, 0.7);
  fillLight.position.set(-8, 4, 2);
  scene.add(fillLight);

  scene.add(new THREE.HemisphereLight(0xb8d4c0, 0x1a2e22, 0.45));

  const rimLight = new THREE.PointLight(0x4dff88, 14, 16);
  rimLight.position.set(-8, 3, -3);
  scene.add(rimLight);

  // ── Floor + grid ──
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(80, 80),
    new THREE.MeshStandardMaterial({ color: 0x111e18, roughness: 0.95, metalness: 0.0 })
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -0.52;
  floor.receiveShadow = true;
  scene.add(floor);

  const grid = new THREE.GridHelper(80, 80, 0x1e3028, 0x1a2920);
  grid.position.y = -0.50;
  scene.add(grid);

  initShared();
  buildScene();
  initCameraControls(sceneEl);
  applyOrbit();
  window.addEventListener('resize', onResize);
  animate();
}

// ── Shared geometry / textures for the fruit ──────────────────────────────────

function makePeelTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#8a8a8a';
  ctx.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 2200; i++) {
    const x = Math.random() * 256, y = Math.random() * 256;
    const r = 0.8 + Math.random() * 1.6;
    const v = 60 + Math.floor(Math.random() * 50);
    ctx.fillStyle = `rgb(${v},${v},${v})`;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(3, 2);
  return t;
}

function initShared() {
  fruitGeo = new THREE.SphereGeometry(ORANGE_R, 32, 24);
  stemGeo  = new THREE.CylinderGeometry(0.035, 0.045, 0.12, 8);
  leafGeo  = new THREE.SphereGeometry(0.12, 12, 8);
  ringGeo  = new THREE.TorusGeometry(0.52, 0.024, 8, 56);
  stemMat  = new THREE.MeshStandardMaterial({ color: 0x476c36, roughness: 0.7 });
  leafMat  = new THREE.MeshStandardMaterial({ color: 0x4d8b48, roughness: 0.6 });
  peelBump = makePeelTexture();
}

// ── Builders ──────────────────────────────────────────────────────────────────

const matCache = new Map();
function mat(color, roughness = 0.65, metalness = 0) {
  const k = `${color}|${roughness}|${metalness}`;
  if (!matCache.has(k)) matCache.set(k, new THREE.MeshStandardMaterial({ color, roughness, metalness }));
  return matCache.get(k);
}

function box(w, h, d, color, x, y, z, parent = scene, metalness = 0, roughness = 0.55, cast = true) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat(color, roughness, metalness));
  m.position.set(x, y, z);
  m.castShadow = cast;
  m.receiveShadow = true;
  parent.add(m);
  return m;
}

function drawLabel(canvas, text, color) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height, r = 20;
  const hex = '#' + color.toString(16).padStart(6, '0');
  ctx.clearRect(0, 0, W, H);
  ctx.beginPath();
  ctx.moveTo(r, 2); ctx.lineTo(W - r, 2);
  ctx.quadraticCurveTo(W - 2, 2, W - 2, r);
  ctx.lineTo(W - 2, H - r);
  ctx.quadraticCurveTo(W - 2, H - 2, W - r, H - 2);
  ctx.lineTo(r, H - 2);
  ctx.quadraticCurveTo(2, H - 2, 2, H - r);
  ctx.lineTo(2, r);
  ctx.quadraticCurveTo(2, 2, r, 2);
  ctx.closePath();
  ctx.fillStyle = 'rgba(8,16,13,0.78)';
  ctx.fill();
  ctx.strokeStyle = hex + '99';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.fillStyle = hex;
  ctx.font = 'bold 40px Arial';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, W / 2, H / 2 + 2);
}

// Billboard label. Returns a mesh; call setLabelText(mesh, '...') to change it.
function addLabel(text, x, y, z, color, planeW = 3.2, planeH = 0.6) {
  const canvas = document.createElement('canvas');
  canvas.width = 512; canvas.height = 96;
  drawLabel(canvas, text, color);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(planeW, planeH),
    new THREE.MeshBasicMaterial({
      map: tex, transparent: true, side: THREE.DoubleSide,
      depthWrite: false, toneMapped: false, fog: false,
    })
  );
  mesh.position.set(x, y, z);
  mesh.userData = { canvas, tex, color };
  scene.add(mesh);
  labels.push(mesh);
  return mesh;
}

function setLabelText(mesh, text) {
  drawLabel(mesh.userData.canvas, text, mesh.userData.color);
  mesh.userData.tex.needsUpdate = true;
}

function buildScene() {
  buildBelt();
  buildHopper();
  buildScanner();
  buildApron();
  buildGate();
  for (const grade of ['unripe', 'half_ripe', 'ripe']) buildLane(grade);
  for (const grade of ['unripe', 'half_ripe', 'ripe']) buildBin(grade);
  addLabel('PENGALIH', GATE_X + 1.0, 2.35, 0, 0xe4a94f, 2.2, 0.5);
}

// ── Main belt ─────────────────────────────────────────────────────────────────

function buildBelt() {
  const BELT_Y = 0.55, BELT_H = 0.30;
  const len = BELT_X1 - BELT_X0;
  const cx  = (BELT_X0 + BELT_X1) / 2;

  // Frame + rubber surface (top of rubber = SURF_Y)
  box(len, BELT_H, 2.4, 0x1e2e28, cx, BELT_Y, 0, scene, 0.3, 0.6);
  box(len - 0.1, 0.07, 2.1, 0x0d1512, cx, BELT_Y + BELT_H / 2 + 0.035, 0, scene, 0.1, 0.85);

  // Moving cleats so the belt visibly runs
  for (let i = 0; i < 6; i++) {
    const m = box(0.07, 0.02, 2.0, 0x2f473b, BELT_X0 + 0.4 + i * 1.6, SURF_Y + 0.012, 0, scene, 0, 0.8, false);
    beltMarkers.push(m);
  }

  // Head drum at the feed end
  const drum = new THREE.Mesh(
    new THREE.CylinderGeometry(0.2, 0.2, 2.3, 20),
    mat(0x6d8379, 0.4, 0.7)
  );
  drum.rotation.x = Math.PI / 2;
  drum.position.set(BELT_X0, BELT_Y, 0);
  drum.castShadow = true;
  scene.add(drum);

  // Side rails
  for (const z of [-1.22, 1.22]) {
    box(len, 0.45, 0.14, 0x4a6358, cx, BELT_Y + 0.22, z, scene, 0.4, 0.5);
  }

  // Legs reaching the floor, with foot plates and cross braces
  for (const x of [-6.2, -3.5, -0.8, 1.9]) {
    for (const z of [-0.9, 0.9]) {
      box(0.18, 0.9, 0.18, 0x3a5248, x, -0.05, z, scene, 0.5);
      box(0.36, 0.04, 0.36, 0x2a3d34, x, -0.48, z, scene, 0.4);
    }
    box(0.12, 0.10, 1.8, 0x334840, x, 0.2, 0, scene, 0.4);
  }
}

// ── Feed hopper ───────────────────────────────────────────────────────────────

function buildHopper() {
  const funnel = new THREE.Mesh(
    new THREE.CylinderGeometry(1.3, 0.65, 1.1, 4, 1, true),
    new THREE.MeshStandardMaterial({
      color: 0x5f8374, roughness: 0.4, metalness: 0.6, side: THREE.DoubleSide,
    })
  );
  funnel.rotation.y = Math.PI / 4;
  funnel.position.set(BELT_START_X, 2.2, 0);
  funnel.castShadow = true;
  scene.add(funnel);

  for (const z of [-1.38, 1.38]) {
    box(0.14, 2.9, 0.14, 0x3a5248, BELT_START_X, 0.95, z, scene, 0.5);   // post
    box(0.12, 0.12, 0.8, 0x3a5248, BELT_START_X, 2.15, z * 0.75, scene, 0.5); // arm
  }
  addLabel('INPUT', BELT_START_X, 3.35, 0, 0x7ed4a0, 2.2, 0.5);
}

// ── Scanner arch ──────────────────────────────────────────────────────────────

function buildScanner() {
  const BELT_Y = 0.55;
  const archH = 1.8, archW = 0.22;
  const archMat = mat(0x6fa898, 0.4, 0.6);

  for (const z of [-1.38, 1.38]) {
    const post = new THREE.Mesh(new THREE.BoxGeometry(archW, archH, archW), archMat);
    post.position.set(SENSOR_X, BELT_Y + archH / 2, z);
    post.castShadow = true;
    scene.add(post);
  }
  const crossbar = new THREE.Mesh(new THREE.BoxGeometry(archW, archW, 3.0), archMat);
  crossbar.position.set(SENSOR_X, BELT_Y + archH + archW / 2, 0);
  crossbar.castShadow = true;
  scene.add(crossbar);

  // Sensor head hanging from the crossbar
  box(0.42, 0.22, 1.0, 0x24362e, SENSOR_X, BELT_Y + archH - 0.08, 0, scene, 0.5, 0.4);

  // Glowing emitter strip
  scannerGlowMesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.08, 0.05, 1.9),
    new THREE.MeshBasicMaterial({ color: 0x00ff88, toneMapped: false })
  );
  scannerGlowMesh.position.set(SENSOR_X, BELT_Y + archH - 0.21, 0);
  scene.add(scannerGlowMesh);

  // Faint scan curtain between the posts
  scannerCurtain = new THREE.Mesh(
    new THREE.PlaneGeometry(2.1, 1.3),
    new THREE.MeshBasicMaterial({
      color: 0x00ff88, transparent: true, opacity: 0.06,
      blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
      depthWrite: false, toneMapped: false,
    })
  );
  scannerCurtain.rotation.y = Math.PI / 2;
  scannerCurtain.position.set(SENSOR_X, SURF_Y + 0.7, 0);
  scene.add(scannerCurtain);

  const sensorLight = new THREE.PointLight(0x00ff88, 0, 5);
  sensorLight.position.set(SENSOR_X, BELT_Y + archH - 0.3, 0);
  scene.add(sensorLight);
  scannerGlowMesh.userData.light = sensorLight;

  addLabel('RGB SENSOR', SENSOR_X, BELT_Y + archH + 0.95, 0, 0x00ff88, 2.8, 0.55);
}

// ── Apron: widens from the belt into the three lanes ──────────────────────────

function buildApron() {
  const shape = new THREE.Shape();
  shape.moveTo(BELT_X1, -1.25);
  shape.lineTo(5.4, -2.5);
  shape.lineTo(5.4,  2.5);
  shape.lineTo(BELT_X1,  1.25);
  shape.closePath();

  const apron = new THREE.Mesh(
    new THREE.ExtrudeGeometry(shape, { depth: 0.14, bevelEnabled: false }),
    mat(0x0d1512, 0.85, 0.1)
  );
  apron.rotation.x = -Math.PI / 2;
  apron.position.y = SURF_Y - 0.14 - 0.004;
  apron.castShadow = true;
  apron.receiveShadow = true;
  scene.add(apron);

  // Slanted edge rails
  const dx = 5.4 - BELT_X1, dz = 1.25;
  const len = Math.hypot(dx, dz);
  for (const s of [-1, 1]) {
    const r = box(len, 0.2, 0.1, 0x4a6358, (BELT_X1 + 5.4) / 2, SURF_Y + 0.1, s * (1.25 + 2.5) / 2, scene, 0.4, 0.5);
    r.rotation.y = Math.atan2(-s * dz, dx);
  }

  // Supports
  for (const [x, z] of [[3.5, -0.95], [3.5, 0.95], [5.0, -1.9], [5.0, 1.9]]) {
    box(0.18, SURF_Y - 0.15 - BIN_FLOOR, 0.18, 0x3a5248, x, (SURF_Y - 0.15 + BIN_FLOOR) / 2, z, scene, 0.5);
  }
}

// ── Diverter gate: two side-hinged flaps ──────────────────────────────────────
// Idle: both lie flush with the sides, oranges go straight (half-ripe).
// To send an orange to -z, the +z flap swings across and deflects it (and vice versa).

function buildFlap(side) {
  const g = new THREE.Group();
  g.position.set(GATE_X, 0, side * FLAP_HINGE_Z);
  scene.add(g);

  // Hinge post
  const post = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.13, 0.78, 18), mat(0x8ba594, 0.3, 0.7));
  post.position.y = SURF_Y + 0.39;
  post.castShadow = true;
  g.add(post);

  // Arm
  box(FLAP_LEN, 0.46, 0.09, 0xe4a94f, FLAP_LEN / 2 - 0.05, ORANGE_Y, 0, g, 0.5, 0.4);
  // Rubber bumper on the face that touches the fruit
  box(FLAP_LEN - 0.25, 0.32, 0.03, 0x24312b, FLAP_LEN / 2 + 0.05, ORANGE_Y, -side * 0.06, g, 0, 0.9, false);

  // Actuator housing + status lamp
  box(0.36, 0.22, 0.36, 0x30463c, 0, SURF_Y + 0.89, 0, g, 0.5, 0.4);
  const lamp = new THREE.Mesh(
    new THREE.SphereGeometry(0.06, 10, 10),
    new THREE.MeshBasicMaterial({ color: 0xffb23f, toneMapped: false })
  );
  lamp.position.y = SURF_Y + 1.06;
  g.add(lamp);

  return { group: g, target: 0 };
}

function buildGate() {
  flapPos = buildFlap(+1);
  flapNeg = buildFlap(-1);
}

const gateReady = () =>
  Math.abs(flapPos.group.rotation.y - flapPos.target) < 0.05 &&
  Math.abs(flapNeg.group.rotation.y - flapNeg.target) < 0.05;

function claimGate(o) {
  gateOwner = o;
  flapPos.target = o.grade === 'unripe' ?  FLAP_ANGLE : 0;
  flapNeg.target = o.grade === 'ripe'   ? -FLAP_ANGLE : 0;
}

function releaseGate() {
  gateOwner = null;
  flapPos.target = 0;
  flapNeg.target = 0;
}

// ── Lanes: smooth curved roller chutes fanning out from the apron ─────────────

const LANE_XS    = [3.0, 3.8, 4.6, 5.4, 6.2, 7.0, 8.9];
const LANE_FRACS = [0,   0,   0.16, 0.44, 0.78, 1,  1];

function buildLane(grade) {
  const L = BIN_Z[grade];
  const curve = new THREE.CatmullRomCurve3(
    LANE_XS.map((x, i) => new THREE.Vector3(x, 0, L * LANE_FRACS[i])),
    false, 'centripetal'
  );
  lanes[grade] = { curve, length: curve.getLength() };

  const N = 44;
  const pts = curve.getSpacedPoints(N);
  const up = new THREE.Vector3(0, 1, 0);
  const one = new THREE.Vector3(1, 1, 1);
  const q = new THREE.Quaternion();
  const m4 = new THREE.Matrix4();
  const surf = [], body = [], rails = [];

  for (let i = 0; i < N; i++) {
    const a = pts[i], b = pts[i + 1];
    const mx = (a.x + b.x) / 2, mz = (a.z + b.z) / 2;
    if (mx < LANE_START_X) continue;
    const dx = b.x - a.x, dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    q.setFromAxisAngle(up, Math.atan2(-dz, dx));
    const nx = -dz / len, nz = dx / len;   // lateral normal in xz

    // rubber surface
    let g = new THREE.BoxGeometry(len + 0.08, 0.14, LANE_W);
    g.applyMatrix4(m4.compose(new THREE.Vector3(mx, SURF_Y - 0.08, mz), q, one));
    surf.push(g);

    // steel body underneath
    g = new THREE.BoxGeometry(len + 0.08, 0.16, LANE_W + 0.22);
    g.applyMatrix4(m4.compose(new THREE.Vector3(mx, SURF_Y - 0.23, mz), q, one));
    body.push(g);

    // side rails
    for (const s of [-1, 1]) {
      const off = s * (LANE_W / 2 + 0.05);
      g = new THREE.BoxGeometry(len + 0.08, 0.26, 0.1);
      g.applyMatrix4(m4.compose(new THREE.Vector3(mx + nx * off, SURF_Y + 0.12, mz + nz * off), q, one));
      rails.push(g);
    }
  }

  const addMerged = (geos, material) => {
    const mesh = new THREE.Mesh(mergeGeometries(geos), material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
    geos.forEach(g => g.dispose());
  };
  addMerged(surf,  mat(0x0d1512, 0.85, 0.1));
  addMerged(body,  mat(0x1e2e28, 0.6, 0.3));
  addMerged(rails, mat(0x4a6358, 0.5, 0.4));

  // Legs
  for (const u of [0.55, 0.9]) {
    const p = curve.getPointAt(u);
    box(0.18, SURF_Y - 0.31 - BIN_FLOOR, 0.18, 0x3a5248, p.x, (SURF_Y - 0.31 + BIN_FLOOR) / 2, p.z, scene, 0.5);
  }
}

// ── Collection bins (open crates that actually fill up) ───────────────────────

const BIN_SLOTS = [
  { x: -0.38, z: -0.8, l: 0 }, { x: 0.38, z: -0.8, l: 0 },
  { x: -0.38, z:  0.0, l: 0 }, { x: 0.38, z:  0.0, l: 0 },
  { x: -0.38, z:  0.8, l: 0 }, { x: 0.38, z:  0.8, l: 0 },
  { x:  0.0,  z: -0.4, l: 1 }, { x: 0.0,  z:  0.4, l: 1 },
];

function binText(grade, n) {
  const name = grade === 'half_ripe' ? '½ MATANG' : GRADE_LABEL[grade].toUpperCase();
  return `${name}  ·  ${n}`;
}

function buildBin(grade) {
  const z = BIN_Z[grade];
  const color = GRADE_COLOR[grade];
  const g = new THREE.Group();
  g.position.set(BIN_CX, 0, z);
  scene.add(g);

  const W = 1.8, D = 2.6, H = 1.1, T = 0.1;
  const crate = 0x2a4036, rim = 0x3f5f4d;
  const midY = BIN_FLOOR + H / 2;

  box(W, T, D, crate, 0, BIN_FLOOR + T / 2, 0, g, 0.3, 0.6);                       // floor
  box(T, H, D, rim, W / 2 - T / 2, midY, 0, g, 0.3, 0.5);                           // back wall
  box(T, H * 0.5, D, rim, -W / 2 + T / 2, BIN_FLOOR + H * 0.25, 0, g, 0.3, 0.5);    // lane-side wall (low)
  box(W, H, T, rim, 0, midY, -D / 2 + T / 2, g, 0.3, 0.5);                          // side walls
  box(W, H, T, rim, 0, midY,  D / 2 - T / 2, g, 0.3, 0.5);

  // Coloured inner floor
  const inner = new THREE.Mesh(
    new THREE.PlaneGeometry(W - 0.2, D - 0.2),
    new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.25, roughness: 0.9 })
  );
  inner.rotation.x = -Math.PI / 2;
  inner.position.set(0, BIN_FLOOR + T + 0.005, 0);
  g.add(inner);

  // Grade stripe on the camera-facing wall
  const stripe = new THREE.Mesh(
    new THREE.BoxGeometry(W * 0.8, 0.16, 0.04),
    new THREE.MeshBasicMaterial({ color })
  );
  stripe.position.set(0, BIN_FLOOR + H * 0.72, D / 2 + 0.02);
  g.add(stripe);

  const glow = new THREE.PointLight(color, 5, 4);
  glow.position.set(0, 0.3, 0);
  g.add(glow);

  const label = addLabel(binText(grade, 0), BIN_CX, 1.85, z, color, 2.9, 0.55);
  bins[grade] = { cx: BIN_CX, z, next: 0, items: [], label };
}

// ─── Orange lifecycle ─────────────────────────────────────────────────────────

const _axis = new THREE.Vector3();
const _q    = new THREE.Quaternion();
const _v    = new THREE.Vector3();

function rollBody(o, dirX, dirZ, dist) {
  // Rolling about (up × direction) by distance / radius
  _axis.set(dirZ, 0, -dirX);
  _q.setFromAxisAngle(_axis, dist / ORANGE_R);
  o.body.quaternion.premultiply(_q);
}

function spawnOrange(overrideRGB = null) {
  const { r, g, b } = overrideRGB || randomOrangeRGB();

  const group = new THREE.Group();
  const body  = new THREE.Group();
  group.add(body);

  const fruitMat = new THREE.MeshStandardMaterial({
    color: rgbToThreeColor(r, g, b),
    roughness: 0.5,
    metalness: 0,
    bumpMap: peelBump,
    bumpScale: 0.6,
  });
  const fruit = new THREE.Mesh(fruitGeo, fruitMat);
  fruit.scale.set(1, 0.91, 1);
  fruit.castShadow = true;
  body.add(fruit);

  const stem = new THREE.Mesh(stemGeo, stemMat);
  stem.position.y = 0.34;
  stem.rotation.z = 0.25;
  body.add(stem);

  const leaf = new THREE.Mesh(leafGeo, leafMat);
  leaf.scale.set(1.8, 0.35, 0.7);
  leaf.position.set(0.12, 0.4, 0);
  leaf.rotation.z = -0.35;
  body.add(leaf);

  body.rotation.y = Math.random() * Math.PI * 2;

  // Grade ring: appears once the sensor has classified the fruit
  const ring = new THREE.Mesh(
    ringGeo,
    new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9, toneMapped: false })
  );
  ring.rotation.x = Math.PI / 2;
  ring.position.y = -0.1;
  ring.visible = false;
  group.add(ring);

  group.position.set(BELT_START_X, 2.5, 0);   // starts inside the hopper
  scene.add(group);

  activeOranges.push({
    group, body, fruitMat, ring,
    r, g, b,
    // phases: feed → belt → lane → drop → bounce → settled → vanish → done
    phase: 'feed',
    vy: 0, bounced: false,
    classified: false, classifyPending: false,
    grade: null, hue: null, latencyMs: null, modeUsed: null,
    s: 0, t: 0, T: 0, k: 1,
    from: null, to: null,
    disposed: false,
  });
}

function disposeOrange(o) {
  if (o.disposed) return;
  o.disposed = true;
  scene.remove(o.group);
  o.fruitMat.dispose();
  o.ring.material.dispose();
}

async function triggerClassify(o) {
  if (o.classifyPending || o.classified) return;
  o.classifyPending = true;
  const result = await classifyOrange(o.r, o.g, o.b);
  if (o.disposed) return;   // scene was reset while waiting
  o.grade           = result.grade;
  o.hue             = result.hue;
  o.latencyMs       = result.latencyMs;
  o.modeUsed        = result.mode;
  o.classified      = true;
  o.classifyPending = false;

  // Visual feedback: ring in the grade colour + sensor flash
  o.ring.material.color.setHex(GRADE_COLOR[o.grade]);
  o.ring.visible = true;
  scanFlash.t = 0.4;
  scanFlash.color = GRADE_COLOR[o.grade];
}

function clearBin(bin) {
  for (const it of bin.items) { it.phase = 'vanish'; it.t = 0; }
  bin.items.length = 0;
}

function startDrop(o) {
  const bin = bins[o.grade];
  if (bin.next === 0 && bin.items.length) clearBin(bin);   // crate full → empty it
  const slot = BIN_SLOTS[bin.next];
  bin.next = (bin.next + 1) % BIN_SLOTS.length;
  bin.items.push(o);

  o.from = o.group.position.clone();
  o.to = new THREE.Vector3(
    bin.cx + slot.x,
    BIN_FLOOR + 0.1 + ORANGE_R * 0.91 + slot.l * 0.5,
    bin.z + slot.z
  );
  o.T = Math.sqrt(2 * (o.from.y - o.to.y) / GRAVITY);
  // keep some forward momentum from the lane at the start of the fall
  o.k = THREE.MathUtils.clamp(LANE_SPEED * o.T / (o.to.x - o.from.x), 1, 2.2);
  o.t = 0;
  o.phase = 'drop';

  updateCounts(o.grade);
  addActivityRow(o);
}

function updateOranges(dt) {
  const now = clock.elapsedTime;

  // ── Belt traffic, front to back (keeps spacing + one-at-a-time gate) ──
  const onBelt = activeOranges
    .filter(o => o.phase === 'belt')
    .sort((a, b) => b.group.position.x - a.group.position.x);

  let frontX = Infinity;
  for (const o of onBelt) {
    const p = o.group.position;

    if (!o.classified && !o.classifyPending && p.x >= SENSOR_X) triggerClassify(o);
    if (o.classified && !gateOwner && p.x >= GATE_REQUEST_X) claimGate(o);

    let limit = frontX - MIN_GAP;
    // Must hold the gate and see it in position before passing HOLD_X
    if (!(gateOwner === o && gateReady())) limit = Math.min(limit, HOLD_X);

    p.x = Math.max(p.x, Math.min(p.x + BELT_SPEED * dt, limit));
    o.body.rotateY(dt * 0.6);   // fruit is carried, not rolling, on the belt
    frontX = p.x;

    if (p.x >= BELT_X1) {
      o.phase = 'lane';
      o.s = p.x - BELT_X1;
    }
  }

  // ── Everything else ──
  for (const o of activeOranges) {
    const p = o.group.position;

    switch (o.phase) {
      case 'feed': {
        // Drop out of the hopper onto the belt, with a little bounce
        o.vy -= GRAVITY * dt;
        p.y += o.vy * dt;
        o.body.rotateZ(dt * 2.5);
        if (p.y <= ORANGE_Y) {
          p.y = ORANGE_Y;
          if (!o.bounced && Math.abs(o.vy) > 3) { o.vy = -o.vy * 0.22; o.bounced = true; }
          else { o.vy = 0; o.phase = 'belt'; }
        }
        break;
      }

      case 'lane': {
        const lane = lanes[o.grade];
        const px = p.x, pz = p.z;
        o.s += LANE_SPEED * dt;
        const u = Math.min(o.s / lane.length, 1);
        lane.curve.getPointAt(u, _v);
        p.set(_v.x, ORANGE_Y, _v.z);

        const dx = p.x - px, dz = p.z - pz;
        const dist = Math.hypot(dx, dz);
        if (dist > 1e-6) rollBody(o, dx / dist, dz / dist, dist);

        // Once past the flap tips, free the gate for the next fruit
        if (gateOwner === o && p.x > 5.0) releaseGate();

        if (u >= 1) startDrop(o);
        break;
      }

      case 'drop': {
        o.t += dt;
        const u  = Math.min(o.t / o.T, 1);
        const ex = 1 - Math.pow(1 - u, o.k);
        p.x = o.from.x + (o.to.x - o.from.x) * ex;
        p.z = o.from.z + (o.to.z - o.from.z) * u;
        p.y = o.from.y + (o.to.y - o.from.y) * u * u;
        o.body.rotateZ(-dt * 6);
        o.body.rotateX(dt * 2);
        if (u >= 1) {
          o.phase = 'bounce';
          o.t = 0;
          o.ring.visible = false;
        }
        break;
      }

      case 'bounce': {
        o.t += dt;
        const u = Math.min(o.t / 0.22, 1);
        p.y = o.to.y + 0.12 * 4 * u * (1 - u);
        if (u >= 1) { p.y = o.to.y; o.phase = 'settled'; }
        break;
      }

      case 'vanish': {
        o.t += dt;
        const u = Math.min(o.t / 0.3, 1);
        o.group.scale.setScalar(Math.max(1 - u, 0.001));
        if (u >= 1) { disposeOrange(o); o.phase = 'done'; }
        break;
      }
    }

    if (o.ring.visible) o.ring.scale.setScalar(1 + 0.05 * Math.sin(now * 8));
  }

  // ── Flaps ease toward their targets ──
  for (const f of [flapPos, flapNeg]) {
    if (!f) continue;
    f.group.rotation.y += (f.target - f.group.rotation.y) * Math.min(dt * 14, 1);
  }

  activeOranges = activeOranges.filter(o => o.phase !== 'done');
}

// ─── Counts + dashboard ───────────────────────────────────────────────────────

function updateCounts(grade) {
  counts[grade]++;
  totalProcessed++;
  setText('totalCount',  totalProcessed);
  setText('unripeCount', counts.unripe);
  setText('halfCount',   counts.half_ripe);
  setText('ripeCount',   counts.ripe);
  setText('binUnripe',   counts.unripe);
  setText('binHalf',     counts.half_ripe);
  setText('binRipe',     counts.ripe);
  setText('progressText', `${totalProcessed} buah diproses`);
  if (bins[grade]) setLabelText(bins[grade].label, binText(grade, counts[grade]));
}

let activitySeq = 0;
function addActivityRow(o) {
  activitySeq++;
  const body = $('activityBody');
  if (activitySeq === 1) body.innerHTML = '';

  const gradeLabel = GRADE_LABEL[o.grade] || o.grade;
  const color = GRADE_HEX[o.grade] || '#fff';
  const latStr = o.latencyMs != null ? o.latencyMs.toFixed(1) + ' ms' : '—';
  const modeIcon = (o.modeUsed === 'cloud') ? '☁' : '⚡';

  const row = document.createElement('tr');
  row.innerHTML =
    `<td>${activitySeq}</td>` +
    `<td style="font-family:'DM Mono',monospace">${o.r},${o.g},${o.b}</td>` +
    `<td>${o.hue != null ? o.hue + '°' : '—'}</td>` +
    `<td><span class="grade-pill" style="background:${color}22;color:${color};border:1px solid ${color}66">${gradeLabel}</span></td>` +
    `<td>${modeIcon} ${latStr}</td>`;
  body.prepend(row);
  while (body.children.length > 14) body.lastElementChild.remove();
  setText('logCount', `${activitySeq} aktivitas`);
}

// ─── Animate loop ─────────────────────────────────────────────────────────────

function animate() {
  requestAnimationFrame(animate);
  const rawDt = Math.min(clock.getDelta(), 0.05);
  const active = running && !paused;
  const dt = active ? rawDt * speed : 0;   // simulation time (frozen while paused)

  // Auto-spawn (real-time timer, so pausing never causes a burst)
  if (active) {
    spawnTimer += rawDt;
    if (spawnTimer >= spawnInterval / speed) {
      spawnTimer = 0;
      if (pendingFromImage) {
        spawnOrange(pendingFromImage);
        pendingFromImage = null;
      } else {
        spawnOrange();
      }
    }
  }

  // Belt cleats
  for (const m of beltMarkers) {
    m.position.x += BELT_SPEED * dt;
    if (m.position.x > BELT_X1 - 0.1) m.position.x -= BELT_PERIOD;
  }

  // Scanner glow
  if (scannerGlowMesh) {
    scannerPulseT += rawDt * 2.5;
    const pulse = 0.55 + 0.45 * Math.sin(scannerPulseT);
    const nearSensor = activeOranges.some(
      o => o.phase === 'belt' && Math.abs(o.group.position.x - SENSOR_X) < 0.9
    );

    let col, curtainOpacity, lightI;
    if (scanFlash.t > 0) {
      scanFlash.t -= rawDt;
      col = scanFlash.color; curtainOpacity = 0.4; lightI = 9;
    } else if (nearSensor) {
      col = 0x00ffaa; curtainOpacity = 0.25; lightI = 6;
    } else {
      col = pulse > 0.7 ? 0x00ff88 : 0x007744;
      curtainOpacity = 0.04 + 0.04 * pulse; lightI = pulse;
    }
    scannerGlowMesh.material.color.setHex(col);
    scannerCurtain.material.color.setHex(col);
    scannerCurtain.material.opacity = curtainOpacity;
    scannerGlowMesh.userData.light.color.setHex(col);
    scannerGlowMesh.userData.light.intensity = lightI;
  }

  updateOranges(dt);

  // Billboard labels
  for (const l of labels) l.quaternion.copy(camera.quaternion);

  renderer.render(scene, camera);
}

function onResize() {
  const el = $('scene');
  camera.aspect = el.clientWidth / el.clientHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(el.clientWidth, el.clientHeight);
}

// ─── UI controls ──────────────────────────────────────────────────────────────

function updateControls() {
  $('startBtn').disabled  = running && !paused;
  $('pauseBtn').disabled  = !running;
  $('pauseBtn').textContent = paused ? '▶ Lanjut' : 'Ⅱ Jeda';
  setText('conveyorStatus', running ? (paused ? 'Dijeda' : 'Berjalan') : 'Berhenti');
  setText('systemStatus',   running ? (paused ? 'DIJEDA' : 'MESIN BERJALAN') : 'SISTEM SIAP');
  setText('currentMode',    classifyMode === 'cloud' ? '☁ Cloud' : '⚡ Edge');
}

// Mode toggle
function setMode(mode) {
  classifyMode = mode;
  const cloud = $('modeCloud'), edge = $('modeEdge'), slider = $('modeSlider');
  if (mode === 'cloud') {
    cloud.classList.add('active');
    edge.classList.remove('active');
    slider.style.transform = 'translateX(0)';
  } else {
    edge.classList.add('active');
    cloud.classList.remove('active');
    slider.style.transform = 'translateX(100%)';
  }
  updateControls();
}

$('modeToggle').addEventListener('click', () => {
  setMode(classifyMode === 'cloud' ? 'edge' : 'cloud');
});

// Worker URL
if (workerUrl) {
  $('workerUrlInput').value = workerUrl;
  setText('workerUrl', workerUrl);
}

$('saveUrlBtn').addEventListener('click', async () => {
  const val = $('workerUrlInput').value.trim();
  if (!val) return;
  workerUrl = val.replace(/\/$/, '');
  localStorage.setItem('workerUrl', workerUrl);
  setText('workerUrl', workerUrl);
  setText('urlStatus', 'Testing…');

  try {
    const r = await fetch(workerUrl + '/health');
    const data = await r.json();
    setText('urlStatus', data.ok ? '✓ OK' : '✗ Error');
  } catch {
    setText('urlStatus', '✗ Unreachable');
  }
});

// Start / Pause / Reset
$('startBtn').addEventListener('click', () => {
  running = true; paused = false;
  spawnTimer = spawnInterval / speed;   // spawn the first fruit immediately
  updateControls();
});

$('pauseBtn').addEventListener('click', () => {
  paused = !paused;
  updateControls();
});

$('resetBtn').addEventListener('click', () => {
  running = false; paused = false;
  for (const o of activeOranges) disposeOrange(o);
  activeOranges = [];
  releaseGate();
  flapPos.group.rotation.y = 0;
  flapNeg.group.rotation.y = 0;
  pendingFromImage = null;

  counts.unripe = 0; counts.half_ripe = 0; counts.ripe = 0;
  totalProcessed = 0; activitySeq = 0;
  for (const grade of Object.keys(bins)) {
    bins[grade].next = 0;
    bins[grade].items.length = 0;
    setLabelText(bins[grade].label, binText(grade, 0));
  }
  for (const mode of ['cloud', 'edge']) {
    latency[mode] = { samples: [], sum: 0, min: Infinity, max: -Infinity };
  }
  setText('totalCount', 0); setText('unripeCount', 0); setText('halfCount', 0); setText('ripeCount', 0);
  setText('binUnripe', 0); setText('binHalf', 0); setText('binRipe', 0);
  setText('progressText', '0 buah diproses');
  $('activityBody').innerHTML = '<tr><td colspan="5" class="empty">Belum ada jeruk yang disortir.</td></tr>';
  setText('logCount', '0 aktivitas');
  updateLatencyUI();
  updateControls();
});

$('speedRange').addEventListener('input', e => {
  speed = Number(e.target.value);
  setText('speedValue', speed.toFixed(1) + '×');
});

$('intervalRange').addEventListener('input', e => {
  spawnInterval = Number(e.target.value);
  setText('intervalValue', spawnInterval.toFixed(1) + ' dtk');
});

// ─── Image pipeline ───────────────────────────────────────────────────────────

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = e => resolve(e.target.result); // data URL
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function handleImageFile(file) {
  if (!file || !file.type.startsWith('image/')) return;

  const base64 = await readFileAsBase64(file);
  $('imagePreview').src = base64;
  $('imageResult').classList.remove('hidden');
  $('imageGrade').textContent = '…';
  $('imageDetails').textContent = 'Menganalisis…';
  $('imageLatencyInfo').textContent = '';

  // Always extract color locally first (works without a deployed worker)
  let extracted;
  try {
    extracted = await extractDominantColorLocal(base64);
  } catch (err) {
    $('imageGrade').textContent = 'Error';
    $('imageDetails').textContent = 'Gagal membaca gambar: ' + err.message;
    return;
  }

  const { r, g, b } = extracted;
  const t0 = performance.now();
  let result;

  try {
    if (classifyMode === 'cloud' && workerUrl) {
      // Send pre-extracted RGB to worker
      result = await classifyImageCloud(r, g, b);
      const ms = +(performance.now() - t0).toFixed(1);
      recordLatency('cloud', ms);
      result.latencyMs = ms;
      result.modeUsed = 'cloud';
    } else {
      result = classifyLocal(r, g, b);
      const ms = +(performance.now() - t0).toFixed(1);
      recordLatency('edge', ms);
      result.latencyMs = ms;
      result.modeUsed = 'edge';
    }
  } catch (err) {
    $('imageGrade').textContent = 'Error';
    $('imageDetails').textContent = err.message;
    return;
  }

  const grade = result.grade;
  const color = GRADE_HEX[grade] || '#fff';

  $('imageSwatch').style.background = `rgb(${r},${g},${b})`;
  $('imageGrade').textContent = GRADE_LABEL[grade] || grade;
  $('imageGrade').style.color = color;
  $('imageDetails').textContent = `RGB: ${r}, ${g}, ${b}  |  Hue: ${result.hue}°`;
  $('imageLatencyInfo').textContent = `${result.modeUsed === 'cloud' ? '☁' : '⚡'} ${result.latencyMs} ms`;

  $('spawnFromImage').onclick = () => {
    pendingFromImage = { r, g, b };
    if (!running) {
      running = true; paused = false;
      spawnTimer = spawnInterval / speed;
      updateControls();
    }
  };
}

async function extractDominantColorLocal(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const W = img.width, H = img.height;
      const canvas = document.createElement('canvas');
      canvas.width = W; canvas.height = H;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const x0 = Math.floor(W * 0.2), y0 = Math.floor(H * 0.2);
      const cW = Math.floor(W * 0.6), cH = Math.floor(H * 0.6);
      const data = ctx.getImageData(x0, y0, cW, cH).data;
      let sumR = 0, sumG = 0, sumB = 0, count = 0;
      for (let i = 0; i < data.length; i += 16) {
        const r = data[i], g = data[i+1], b = data[i+2];
        const brightness = (r + g + b) / 3;
        if (brightness > 240 || brightness < 20) continue;
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        if (max - min < 25) continue;
        sumR += r; sumG += g; sumB += b; count++;
      }
      if (count === 0) {
        // fallback
        for (let i = 0; i < data.length; i += 4) { sumR += data[i]; sumG += data[i+1]; sumB += data[i+2]; count++; }
      }
      resolve({ r: Math.round(sumR/count), g: Math.round(sumG/count), b: Math.round(sumB/count) });
    };
    img.onerror = reject;
    img.src = dataUrl;
  });
}

$('imageFileInput').addEventListener('change', e => {
  if (e.target.files[0]) handleImageFile(e.target.files[0]);
});

// Drag & drop
const dropZone = $('imageDropZone');
dropZone.addEventListener('dragover', e => { e.preventDefault(); dropZone.classList.add('dragover'); });
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
dropZone.addEventListener('drop', e => {
  e.preventDefault();
  dropZone.classList.remove('dragover');
  const file = e.dataTransfer.files[0];
  if (file) handleImageFile(file);
});

// ─── Boot ─────────────────────────────────────────────────────────────────────

setMode('edge');
initThree();
updateControls();