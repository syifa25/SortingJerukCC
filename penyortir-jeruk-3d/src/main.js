import * as THREE from 'three';
import './style.css';

// ─── Constants ────────────────────────────────────────────────────────────────

const GRADE_LABEL = { unripe: 'Mentah', half_ripe: 'Setengah Matang', ripe: 'Matang' };
const GRADE_COLOR = { unripe: 0x69a95b, half_ripe: 0xe4c94f, ripe: 0xf28a32 };
const GRADE_HEX   = { unripe: '#69a95b', half_ripe: '#e4c94f', ripe: '#f28a32' };
const BIN_Z       = { unripe: -3.6, half_ripe: 0, ripe: 3.6 };

// Sensor line x-position on conveyor
const SENSOR_X = 0.2;

// Conveyor x-range
const BELT_START_X = -6.5;
const BELT_END_X   =  6.5;

// ─── State ────────────────────────────────────────────────────────────────────

let running = false, paused = false, speed = 1, spawnInterval = 1.5;
let lastSpawnTime = 0, totalProcessed = 0, pendingFromImage = null;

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

// ─── Camera orbit state ───────────────────────────────────────────────────────

const orbit = {
  theta: 0.42,   // horizontal angle (radians)
  phi:   0.42,   // vertical angle
  radius: 15,
  target: new THREE.Vector3(1, 0.8, 0),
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
    orbit.radius = Math.max(5, Math.min(28, orbit.radius + e.deltaY * 0.02));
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
      orbit.radius = Math.max(5, Math.min(28, orbit.radius - (dist - lastTouchDist) * 0.05));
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
  if (hue < 0)                    grade = 'ripe';
  else if (hue >= 80 && hue <= 150) grade = 'unripe';
  else if (hue >= 40 && hue < 80)  grade = 'half_ripe';
  else if (hue >= 10 && hue < 40)  grade = 'ripe';
  else                              grade = 'unripe';
  return { grade, hue: Math.round(hue * 10) / 10, r, g, b };
}

async function classifyCloud(r, g, b) {
  const url = workerUrl.replace(/\/$/, '') + '/classify';
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ r, g, b }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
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

async function classifyImageCloud(r, g, b) {
  // Worker /classify-image now accepts {r,g,b} — extraction happens client-side
  const url = workerUrl.replace(/\/$/, '') + '/classify-image';
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ r, g, b }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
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
  // Pick a random grade with equal probability, then sample a realistic RGB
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

function rgbToThreeColor(r, g, b) {
  return new THREE.Color(r / 255, g / 255, b / 255);
}

// ─── Three.js scene ───────────────────────────────────────────────────────────

// Animated scanner uniforms
let scannerGlowMesh = null;
let scannerPulseT = 0;

// Diverter arm — rotates on Y axis to push oranges into the right lane
let diverterArm = null;
let diverterTarget = 0;   // target rotation.z in radians
let diverterCurrent = 0;

function initThree() {
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0e1c17);
  scene.fog = new THREE.FogExp2(0x0e1c17, 0.045);

  const sceneEl = $('scene');
  camera = new THREE.PerspectiveCamera(42, sceneEl.clientWidth / sceneEl.clientHeight, 0.1, 100);
  // Lower, closer, more cinematic — looking across the belt, not down at it
  camera.position.set(2, 5.5, 13);
  camera.lookAt(1, 0.8, 0);

  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(sceneEl.clientWidth, sceneEl.clientHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.4;
  sceneEl.appendChild(renderer.domElement);

  clock = new THREE.Clock();

  // ── Lighting ──
  // Warm key from upper-front-right
  const keyLight = new THREE.DirectionalLight(0xfff4e0, 4.0);
  keyLight.position.set(6, 12, 8);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(2048, 2048);
  keyLight.shadow.camera.near = 1;
  keyLight.shadow.camera.far = 40;
  keyLight.shadow.camera.left = -14;
  keyLight.shadow.camera.right = 14;
  keyLight.shadow.camera.top = 10;
  keyLight.shadow.camera.bottom = -10;
  keyLight.shadow.bias = -0.001;
  scene.add(keyLight);

  // Cool fill from left
  const fillLight = new THREE.DirectionalLight(0x9fd4c8, 1.2);
  fillLight.position.set(-8, 4, 2);
  scene.add(fillLight);

  // Soft ambient
  scene.add(new THREE.HemisphereLight(0xb8d4c0, 0x1a2e22, 1.5));

  // Green rim accent behind belt
  const rimLight = new THREE.PointLight(0x4dff88, 20, 14);
  rimLight.position.set(-8, 3, -3);
  scene.add(rimLight);

  // Orange warm accent near bins
  const binLight = new THREE.PointLight(0xff8c30, 18, 12);
  binLight.position.set(9, 4, 0);
  scene.add(binLight);

  // ── Floor with grid ──
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(60, 60),
    new THREE.MeshStandardMaterial({ color: 0x111e18, roughness: 0.95, metalness: 0.0 })
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -0.52;
  floor.receiveShadow = true;
  scene.add(floor);

  // Grid overlay
  const grid = new THREE.GridHelper(60, 60, 0x1e3028, 0x1a2920);
  grid.position.y = -0.50;
  scene.add(grid);

  buildScene();
  initCameraControls(sceneEl);
  applyOrbit();
  window.addEventListener('resize', onResize);
  animate();
}

function mat(color, roughness = 0.65, metalness = 0) {
  return new THREE.MeshStandardMaterial({ color, roughness, metalness });
}

function box(w, h, d, color, x, y, z, parent = scene, metalness = 0, roughness = 0.55) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat(color, roughness, metalness));
  m.position.set(x, y, z);
  m.castShadow = true;
  m.receiveShadow = true;
  parent.add(m);
  return m;
}

function buildScene() {
  // ════════════════════════════════════════════
  //  MAIN CONVEYOR BELT  (x: -6.5 → +3.5, z: 0)
  // ════════════════════════════════════════════
  const BELT_Y = 0.55;
  const BELT_H = 0.30;

  // Structural body
  box(10.2, BELT_H, 2.4, 0x1e2e28, -1.5, BELT_Y, 0, scene, 0.3, 0.6);
  // Dark rubber surface
  box(9.9, 0.07, 2.1, 0x0d1512, -1.5, BELT_Y + BELT_H / 2 + 0.035, 0);
  // Belt lane markings (subtle lighter stripes)
  for (let x = BELT_START_X + 1; x < BELT_END_X - 2; x += 1.8) {
    box(0.04, 0.02, 2.0, 0x2a3e34, x, BELT_Y + BELT_H / 2 + 0.07, 0);
  }

  // Rollers
  for (let x = BELT_START_X + 0.3; x <= 3.2; x += 0.52) {
    const roller = new THREE.Mesh(
      new THREE.CylinderGeometry(0.10, 0.10, 2.22, 14),
      mat(0x5a7068, 0.5, 0.65)
    );
    roller.rotation.x = Math.PI / 2;
    roller.position.set(x, BELT_Y, 0);
    roller.castShadow = true;
    scene.add(roller);
  }

  // Side guard rails (taller, more visible)
  for (const z of [-1.22, 1.22]) {
    box(10.2, 0.45, 0.14, 0x4a6358, -1.5, BELT_Y + 0.22, z, scene, 0.4, 0.5);
  }

  // Support legs
  for (const x of [-5.5, -3.0, -0.5, 2.0]) {
    for (const z of [-0.9, 0.9]) {
      box(0.18, 0.72, 0.18, 0x3a5248, x, BELT_Y - BELT_H / 2 - 0.36, z, scene, 0.5);
    }
  }
  // Leg cross-braces
  for (const x of [-5.5, -3.0, -0.5, 2.0]) {
    box(0.14, 0.10, 2.0, 0x334840, x, BELT_Y - BELT_H / 2 - 0.1, 0, scene, 0.4);
  }

  // ════════════════════════════════════════════
  //  SCANNER ARCH  (at x = SENSOR_X)
  // ════════════════════════════════════════════
  const archH = 1.8, archW = 0.22;
  const archMat = mat(0x6fa898, 0.4, 0.6);

  const leftPost = new THREE.Mesh(new THREE.BoxGeometry(archW, archH, archW), archMat);
  leftPost.position.set(SENSOR_X, BELT_Y + archH / 2, -1.22);
  leftPost.castShadow = true;
  scene.add(leftPost);

  const rightPost = new THREE.Mesh(new THREE.BoxGeometry(archW, archH, archW), archMat);
  rightPost.position.set(SENSOR_X, BELT_Y + archH / 2, 1.22);
  rightPost.castShadow = true;
  scene.add(rightPost);

  const crossbar = new THREE.Mesh(new THREE.BoxGeometry(archW, archW, 2.6), archMat);
  crossbar.position.set(SENSOR_X, BELT_Y + archH + archW / 2, 0);
  crossbar.castShadow = true;
  scene.add(crossbar);

  // Glowing sensor bar underneath crossbar
  const glowMat = new THREE.MeshBasicMaterial({ color: 0x00ff88 });
  scannerGlowMesh = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.06, 2.1), glowMat);
  scannerGlowMesh.position.set(SENSOR_X, BELT_Y + archH - 0.04, 0);
  scene.add(scannerGlowMesh);

  // Sensor point-light for glow effect
  const sensorLight = new THREE.PointLight(0x00ff88, 0, 5);
  sensorLight.position.set(SENSOR_X, BELT_Y + archH, 0);
  scene.add(sensorLight);
  scannerGlowMesh.userData.light = sensorLight;

  // ── Camera-facing labels ──
  addLabel('INPUT', -5.2, BELT_Y + archH + 0.6, 0, 0x7ed4a0, 2.4, 0.5);
  addLabel('RGB SENSOR', SENSOR_X, BELT_Y + archH + 1.0, 0, 0x00ff88, 2.8, 0.5);

  // ════════════════════════════════════════════
  //  SORTING TABLE  (x: 3.5 → 9.5, z: -4 → +4)
  //  One wide platform the belt feeds into
  // ════════════════════════════════════════════
  const TABLE_X = 6.5;
  const TABLE_W = 6.2;
  const TABLE_D = 9.6;
  const TABLE_Y = BELT_Y - 0.08; // slightly lower than belt

  // Table top surface
  box(TABLE_W, 0.22, TABLE_D, 0x1a2d24, TABLE_X, TABLE_Y, 0, scene, 0.3, 0.7);
  // Table edge highlight
  box(TABLE_W, 0.06, TABLE_D + 0.1, 0x3a5c4a, TABLE_X, TABLE_Y + 0.14, 0, scene, 0.2, 0.4);

  // Table legs
  for (const x of [TABLE_X - TABLE_W / 2 + 0.3, TABLE_X + TABLE_W / 2 - 0.3]) {
    for (const z of [-TABLE_D / 2 + 0.4, 0, TABLE_D / 2 - 0.4]) {
      box(0.2, 0.75, 0.2, 0x2e4438, x, TABLE_Y - 0.49, z, scene, 0.5);
    }
  }

  // ── Transition ramp belt → table ──
  box(0.5, 0.18, 2.1, 0x243d2f, 3.6, BELT_Y + 0.03, 0, scene, 0.3, 0.7);

  // ── Lane dividers on the table ──
  // 3 lanes: z ≈ -3.2, 0, +3.2
  for (const z of [-1.6, 1.6]) {
    box(TABLE_W, 0.3, 0.12, 0x2d4a3c, TABLE_X, TABLE_Y + 0.26, z, scene, 0.3, 0.5);
  }

  // ── Grade labels above each lane ──
  addLabel('MENTAH', TABLE_X - 0.5, TABLE_Y + 1.5, BIN_Z.unripe,    0x69a95b, 3.0, 0.55);
  addLabel('½ MATANG', TABLE_X - 0.5, TABLE_Y + 1.5, BIN_Z.half_ripe, 0xe4c94f, 3.2, 0.55);
  addLabel('MATANG',  TABLE_X - 0.5, TABLE_Y + 1.5, BIN_Z.ripe,     0xf28a32, 3.0, 0.55);

  // ── Diverter arm — sits at x=3.0 on the belt, rotates to steer oranges ──
  // Pivot point is at belt centre; arm sweeps on Z axis
  diverterArm = new THREE.Group();
  diverterArm.position.set(3.0, 0.78, 0);
  scene.add(diverterArm);

  // Arm body
  const armMesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.14, 0.18, 2.6),
    mat(0xe4a94f, 0.4, 0.5)
  );
  armMesh.castShadow = true;
  diverterArm.add(armMesh);

  // Pivot knob
  const knob = new THREE.Mesh(
    new THREE.CylinderGeometry(0.14, 0.14, 0.22, 12),
    mat(0x8ba594, 0.3, 0.7)
  );
  knob.rotation.x = Math.PI / 2;
  diverterArm.add(knob);

  // Actuator rod above
  const rod = new THREE.Mesh(
    new THREE.CylinderGeometry(0.04, 0.04, 0.9, 8),
    mat(0x9caea4, 0.3, 0.8)
  );
  rod.position.y = 0.55;
  diverterArm.add(rod);

  // ── Bins ──
  buildBins(TABLE_X, TABLE_Y);
}

function buildBins(tableX, tableY) {
  const entries = [
    { grade: 'unripe',    color: GRADE_COLOR.unripe,    z: BIN_Z.unripe,    hexStr: '#69a95b' },
    { grade: 'half_ripe', color: GRADE_COLOR.half_ripe, z: BIN_Z.half_ripe, hexStr: '#e4c94f' },
    { grade: 'ripe',      color: GRADE_COLOR.ripe,      z: BIN_Z.ripe,      hexStr: '#f28a32' },
  ];

  for (const { color, z, hexStr } of entries) {
    const g = new THREE.Group();
    // Bins sit at the far end of the table
    g.position.set(tableX + 1.8, tableY + 0.11, z);
    scene.add(g);

    const W = 1.5, H = 0.9, D = 2.8, WALL = 0.09;
    const bodyColor = 0x243830;
    const rimColor  = 0x3a5a48;

    // Bottom
    box(W, 0.10, D, bodyColor, 0, -H / 2 + 0.05, 0, g, 0.3);
    // Back wall
    box(W, H, WALL, rimColor,  0, 0, -D / 2 + WALL / 2, g, 0.3, 0.5);
    // Left wall
    box(WALL, H, D, rimColor, -W / 2 + WALL / 2, 0, 0, g, 0.3, 0.5);
    // Right wall
    box(WALL, H, D, rimColor,  W / 2 - WALL / 2, 0, 0, g, 0.3, 0.5);
    // Front wall (shorter — open top view)
    box(W, H * 0.6, WALL, rimColor, 0, -H * 0.2, D / 2 - WALL / 2, g, 0.3, 0.5);

    // Colored inner floor
    const innerFloor = new THREE.Mesh(
      new THREE.PlaneGeometry(W - WALL * 2 - 0.1, D - WALL * 2 - 0.1),
      new THREE.MeshStandardMaterial({ color, roughness: 0.8, metalness: 0 })
    );
    innerFloor.rotation.x = -Math.PI / 2;
    innerFloor.position.set(0, -H / 2 + 0.11, 0);
    g.add(innerFloor);

    // Color stripe on front exterior
    const stripe = new THREE.Mesh(
      new THREE.BoxGeometry(W, H * 0.18, 0.06),
      new THREE.MeshBasicMaterial({ color })
    );
    stripe.position.set(0, H * 0.1, D / 2 + 0.04);
    g.add(stripe);

    // Emissive glow dot above bin
    const dot = new THREE.Mesh(
      new THREE.SphereGeometry(0.08, 10, 10),
      new THREE.MeshBasicMaterial({ color })
    );
    dot.position.set(0, H / 2 + 0.25, 0);
    g.add(dot);

    // Small point light inside bin matching its color
    const binGlow = new THREE.PointLight(color, 3, 3.5);
    binGlow.position.set(0, 0, 0);
    g.add(binGlow);
  }
}

function addLabel(text, x, y, z, color, planeW = 3.2, planeH = 0.55) {
  const canvas = document.createElement('canvas');
  canvas.width = 512; canvas.height = 96;
  const ctx = canvas.getContext('2d');
  // Subtle background pill
  ctx.fillStyle = 'rgba(0,0,0,0.45)';
  const r = 18;
  ctx.beginPath();
  ctx.moveTo(r, 0); ctx.lineTo(512 - r, 0);
  ctx.quadraticCurveTo(512, 0, 512, r);
  ctx.lineTo(512, 96 - r);
  ctx.quadraticCurveTo(512, 96, 512 - r, 96);
  ctx.lineTo(r, 96);
  ctx.quadraticCurveTo(0, 96, 0, 96 - r);
  ctx.lineTo(0, r);
  ctx.quadraticCurveTo(0, 0, r, 0);
  ctx.closePath();
  ctx.fill();
  // Text
  ctx.fillStyle = '#' + color.toString(16).padStart(6, '0');
  ctx.font = 'bold 38px Arial';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 256, 50);
  const tex = new THREE.CanvasTexture(canvas);
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(planeW, planeH),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true, side: THREE.DoubleSide, depthWrite: false })
  );
  mesh.position.set(x, y, z);
  // Always face camera (billboard) — approximate by zeroing Y rotation
  mesh.rotation.y = 0;
  scene.add(mesh);
  return mesh;
}

// ─── Orange lifecycle ─────────────────────────────────────────────────────────

// Orange belt height
const BELT_TOP_Y = 1.08;
// Sorting table surface Y
const TABLE_TOP_Y = 0.78;
// Diverter x position on belt
const DIVERTER_X = 3.0;
// Bin landing x (far end of sorting table)
const BIN_X = 8.8;

function spawnOrange(overrideRGB = null) {
  const { r, g, b } = overrideRGB || randomOrangeRGB();
  const color = rgbToThreeColor(r, g, b);

  const group = new THREE.Group();

  const fruit = new THREE.Mesh(
    new THREE.SphereGeometry(0.36, 28, 22),
    new THREE.MeshStandardMaterial({ color, roughness: 0.72 })
  );
  fruit.scale.set(1, 0.91, 1);
  fruit.castShadow = true;
  group.add(fruit);

  const stem = new THREE.Mesh(
    new THREE.CylinderGeometry(0.035, 0.045, 0.12, 8),
    mat(0x476c36)
  );
  stem.position.y = 0.34;
  stem.rotation.z = 0.25;
  group.add(stem);

  const leaf = new THREE.Mesh(
    new THREE.SphereGeometry(0.12, 12, 8),
    mat(0x4d8b48)
  );
  leaf.scale.set(1.8, 0.35, 0.7);
  leaf.position.set(0.12, 0.4, 0);
  leaf.rotation.z = -0.35;
  group.add(leaf);

  group.position.set(BELT_START_X, BELT_TOP_Y, 0);
  scene.add(group);

  activeOranges.push({
    group,
    r, g, b,
    // phases: belt → wait_divert → slide_z → drop → done
    phase: 'belt',
    classified: false,
    classifyPending: false,
    grade: null,
    hue: null,
    latencyMs: null,
    modeUsed: null,
    t: 0,
    from: null,
    to: null,
    duration: 0,
  });
}

function disposeGroup(g) {
  g.traverse(o => {
    if (o.geometry) o.geometry.dispose();
    if (o.material) {
      if (Array.isArray(o.material)) o.material.forEach(m => m.dispose());
      else o.material.dispose();
    }
  });
}

async function triggerClassify(o) {
  if (o.classifyPending || o.classified) return;
  o.classifyPending = true;
  const result = await classifyOrange(o.r, o.g, o.b);
  o.grade          = result.grade;
  o.hue            = result.hue;
  o.latencyMs      = result.latencyMs;
  o.modeUsed       = result.mode;
  o.classified     = true;
  o.classifyPending = false;
}

function updateOranges(dt) {
  for (const o of activeOranges) {
    if (o.phase === 'done') continue;

    // ── PHASE 1: travel along belt ──────────────────────
    if (o.phase === 'belt') {
      const beltSpeed = 2.8 * speed;
      o.group.position.x += beltSpeed * dt;
      o.group.rotation.z -= dt * 2.2;

      // Fire classify when it hits the sensor
      if (!o.classifyPending && !o.classified && o.group.position.x >= SENSOR_X) {
        triggerClassify(o);
      }

      // Reached the diverter — wait here until classified
      if (o.group.position.x >= DIVERTER_X) {
        o.group.position.x = DIVERTER_X;
        if (o.classified) {
          // Kick the diverter arm to the right angle
          const targetZ = BIN_Z[o.grade];
          // Map BIN_Z → arm rotation: -3.6 → +0.55, 0 → 0, +3.6 → -0.55 rad
          diverterTarget = -targetZ * 0.15;
          o.phase = 'wait_divert';
          o.t = 0;
        } else if (!o.classifyPending) {
          // Snap fallback
          const result = classifyLocal(o.r, o.g, o.b);
          o.grade = result.grade; o.hue = result.hue;
          o.latencyMs = 0; o.modeUsed = 'edge_fallback';
          o.classified = true;
        }
      }
    }

    // ── PHASE 2: wait for diverter arm to rotate ────────
    else if (o.phase === 'wait_divert') {
      o.t += dt;
      // Allow ~0.25 s for arm to swing, then start sliding
      if (o.t >= 0.25) {
        const targetZ = BIN_Z[o.grade];
        o.from = o.group.position.clone();
        // Slide across table surface to in front of the right bin
        o.to   = new THREE.Vector3(BIN_X - 1.0, TABLE_TOP_Y, targetZ);
        o.t    = 0;
        o.duration = 0.9;
        o.phase = 'slide';
        addActivityRow(o);
        updateCounts(o.grade);
      }
    }

    // ── PHASE 3: slide across sorting table on table surface ──
    else if (o.phase === 'slide') {
      o.t += dt;
      const p = Math.min(o.t / o.duration, 1);
      const eased = p * p * (3 - 2 * p);
      o.group.position.lerpVectors(o.from, o.to, eased);
      // Roll: rotate on z as it moves in z, x axis as it moves in x
      o.group.rotation.z -= dt * 3.5 * Math.sign(o.to.z - o.from.z || 1);
      o.group.rotation.y += dt * 1.5;

      if (p >= 1) {
        // Start drop into bin
        o.from = o.group.position.clone();
        o.to   = new THREE.Vector3(BIN_X + 0.2, TABLE_TOP_Y - 0.55, BIN_Z[o.grade]);
        o.t    = 0;
        o.duration = 0.45;
        o.phase = 'drop';
      }
    }

    // ── PHASE 4: drop into bin ──────────────────────────
    else if (o.phase === 'drop') {
      o.t += dt;
      const p = Math.min(o.t / o.duration, 1);
      // Accelerate downward (ease-in)
      const eased = p * p;
      o.group.position.lerpVectors(o.from, o.to, eased);
      o.group.rotation.x += dt * 4;

      if (p >= 1) {
        scene.remove(o.group);
        disposeGroup(o.group);
        o.phase = 'done';
      }
    }
  }

  // Animate diverter arm smoothly
  if (diverterArm) {
    diverterCurrent += (diverterTarget - diverterCurrent) * Math.min(dt * 8, 1);
    diverterArm.rotation.y = diverterCurrent;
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
  const dt = Math.min(clock.getDelta(), 0.05) * speed;

  // Auto-spawn
  if (running && !paused) {
    const elapsed = clock.elapsedTime;
    if (elapsed - lastSpawnTime >= spawnInterval / speed) {
      if (pendingFromImage) {
        spawnOrange(pendingFromImage);
        pendingFromImage = null;
      } else {
        spawnOrange();
      }
      lastSpawnTime = elapsed;
    }
  }

  // Scanner glow pulse
  if (scannerGlowMesh) {
    scannerPulseT += dt * 2.5;
    const pulse = 0.55 + 0.45 * Math.sin(scannerPulseT);
    // Check if any orange is near the sensor
    const nearSensor = activeOranges.some(
      o => o.phase === 'travel' && Math.abs(o.group.position.x - SENSOR_X) < 1.2
    );
    const intensity = nearSensor ? 1.0 : pulse * 0.5;
    scannerGlowMesh.material.color.setHex(
      nearSensor ? 0x00ffaa : (pulse > 0.7 ? 0x00ff88 : 0x007744)
    );
    if (scannerGlowMesh.userData.light) {
      scannerGlowMesh.userData.light.intensity = nearSensor ? 8 : intensity * 2;
    }
  }

  updateOranges(dt);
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
  lastSpawnTime = clock.elapsedTime - spawnInterval / speed;
  updateControls();
});

$('pauseBtn').addEventListener('click', () => {
  paused = !paused;
  updateControls();
});

$('resetBtn').addEventListener('click', () => {
  running = false; paused = false;
  for (const o of activeOranges) { scene.remove(o.group); disposeGroup(o.group); }
  activeOranges = [];
  counts.unripe = 0; counts.half_ripe = 0; counts.ripe = 0;
  totalProcessed = 0; activitySeq = 0;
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
    if (!running) { running = true; paused = false; lastSpawnTime = clock.elapsedTime - spawnInterval / speed; updateControls(); }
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
