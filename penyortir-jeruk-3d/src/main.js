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
let activeOranges = []; // { mesh, item, phase, t, duration, from, to, classified }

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

async function classifyImageCloud(base64) {
  const url = workerUrl.replace(/\/$/, '') + '/classify-image';
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image: base64 }),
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

function initThree() {
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x14221d);
  scene.fog = new THREE.Fog(0x14221d, 18, 36);

  const sceneEl = $('scene');
  camera = new THREE.PerspectiveCamera(38, sceneEl.clientWidth / sceneEl.clientHeight, 0.1, 100);
  camera.position.set(9, 10, 14);
  camera.lookAt(0, 0, 0);

  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(sceneEl.clientWidth, sceneEl.clientHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.25;
  sceneEl.appendChild(renderer.domElement);

  clock = new THREE.Clock();

  // Lighting
  scene.add(new THREE.HemisphereLight(0xccebd8, 0x25342d, 2.0));
  const keyLight = new THREE.DirectionalLight(0xfff1d8, 3.2);
  keyLight.position.set(4, 10, 7);
  keyLight.castShadow = true;
  scene.add(keyLight);
  const rim = new THREE.PointLight(0x9cdb9d, 35, 18);
  rim.position.set(-7, 5, -4);
  scene.add(rim);

  // Floor
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(200, 200),
    new THREE.MeshStandardMaterial({ color: 0x17251f, roughness: 0.9 })
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -0.5;
  floor.receiveShadow = true;
  scene.add(floor);

  buildScene();
  window.addEventListener('resize', onResize);
  animate();
}

function mat(color, roughness = 0.65, metalness = 0) {
  return new THREE.MeshStandardMaterial({ color, roughness, metalness });
}

function box(w, h, d, color, x, y, z, parent = scene, metalness = 0) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat(color, 0.55, metalness));
  m.position.set(x, y, z);
  m.castShadow = true;
  m.receiveShadow = true;
  parent.add(m);
  return m;
}

function buildScene() {
  // ── Conveyor belt ──
  const belt = box(14, 0.28, 2.2, 0x26342e, 0, 0.55, 0, scene, 0.25);

  // Belt surface
  box(13.8, 0.08, 1.95, 0x111a16, 0, 0.72, 0);

  // Rollers
  for (let x = BELT_START_X + 0.3; x <= BELT_END_X - 0.3; x += 0.55) {
    const roller = new THREE.Mesh(
      new THREE.CylinderGeometry(0.09, 0.09, 2.12, 12),
      mat(0x718078, 0.7, 0.55)
    );
    roller.rotation.x = Math.PI / 2;
    roller.position.set(x, 0.56, 0);
    scene.add(roller);
  }

  // Side rails
  for (const z of [-1.12, 1.12]) box(14, 0.28, 0.12, 0x718b79, 0, 0.82, z, scene, 0.25);

  // Legs
  for (const x of [-5.5, -2, 1, 4.5]) {
    for (const z of [-0.85, 0.85]) box(0.16, 0.75, 0.16, 0x50665a, x, 0.08, z, scene, 0.4);
  }

  // ── Scanner arch ──
  box(0.18, 1.55, 0.18, 0x8ba594, SENSOR_X, 1.65, -0.82, scene, 0.5);
  box(0.18, 1.55, 0.18, 0x8ba594, SENSOR_X, 1.65,  0.82, scene, 0.5);
  box(0.18, 0.18, 1.82, 0xb7ed73, SENSOR_X, 2.42, 0, scene, 0.25);

  // Scanner glow plate
  const scannerMat = new THREE.MeshBasicMaterial({ color: 0x8dff8b });
  const scannerMesh = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.05, 0.5), scannerMat);
  scannerMesh.position.set(SENSOR_X, 2.32, 0);
  scene.add(scannerMesh);

  // Label: SENSOR
  addLabel('SENSOR / INPUT', -4, 2.6, 0, 0xb7ed73);
  addLabel('DETEKSI RGB', SENSOR_X, 2.8, 0, 0xb7ed73);
  addLabel('BIN OUTPUT', 5.2, 2.6, 0, 0xb7ed73);

  // ── Exit lanes ──
  for (const z of [BIN_Z.unripe, BIN_Z.half_ripe, BIN_Z.ripe]) {
    box(2.9, 0.22, 1.5, 0x293b32, 5, 0.55, z, scene, 0.2);
    box(2.75, 0.06, 1.3, 0x101915, 5, 0.69, z);
    for (let x = 3.6; x <= 6.4; x += 0.5) {
      const roller = new THREE.Mesh(
        new THREE.CylinderGeometry(0.07, 0.07, 1.38, 10),
        mat(0x718078, 0.7, 0.4)
      );
      roller.rotation.x = Math.PI / 2;
      roller.position.set(x, 0.55, z);
      scene.add(roller);
    }
  }

  // Guide dividers
  for (const z of [-5.5, -1.8, 1.8, 5.5]) {
    box(3.2, 0.3, 0.1, 0x6d8275, 5, 0.75, z, scene, 0.25);
  }

  // ── Bins ──
  buildBins();
}

function buildBins() {
  const entries = [
    { grade: 'unripe',    color: GRADE_COLOR.unripe,    z: BIN_Z.unripe },
    { grade: 'half_ripe', color: GRADE_COLOR.half_ripe, z: BIN_Z.half_ripe },
    { grade: 'ripe',      color: GRADE_COLOR.ripe,      z: BIN_Z.ripe },
  ];
  for (const { color, z } of entries) {
    const g = new THREE.Group();
    g.position.set(7.1, 0.78, z);
    scene.add(g);
    const w = 1.1, h = 0.7, d = 1.0, wall = 0.08;
    // Floor
    box(w, h * 0.12, d, 0x6c8a73, 0, -h * 0.44, 0, g);
    // Walls
    box(wall, h, d, 0x53735c, -w / 2 + wall / 2, 0, 0, g);
    box(wall, h, d, 0x53735c,  w / 2 - wall / 2, 0, 0, g);
    box(w, wall, d, 0x53735c, 0, 0, -d / 2 + wall / 2, g);
    box(w, wall, d, 0x53735c, 0, 0,  d / 2 - wall / 2, g);
    // Color marker
    const marker = new THREE.Mesh(
      new THREE.CircleGeometry(0.15, 20),
      new THREE.MeshBasicMaterial({ color })
    );
    marker.rotation.x = -Math.PI / 2;
    marker.position.set(0, -h / 2 + 0.08, 0);
    g.add(marker);
    // Front label strip
    const strip = new THREE.Mesh(
      new THREE.BoxGeometry(0.8, 0.07, 0.06),
      new THREE.MeshBasicMaterial({ color })
    );
    strip.position.set(0, 0.22, d / 2 + 0.04);
    g.add(strip);
  }
}

function addLabel(text, x, y, z, color) {
  const canvas = document.createElement('canvas');
  canvas.width = 512; canvas.height = 96;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#' + color.toString(16).padStart(6, '0');
  ctx.font = 'bold 36px Arial';
  ctx.textAlign = 'center';
  ctx.fillText(text, 256, 60);
  const tex = new THREE.CanvasTexture(canvas);
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(3.2, 0.6),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true, side: THREE.DoubleSide })
  );
  mesh.position.set(x, y, z);
  mesh.rotation.y = -0.25;
  scene.add(mesh);
}

// ─── Orange lifecycle ─────────────────────────────────────────────────────────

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

  group.position.set(BELT_START_X, 1.15, 0);
  scene.add(group);

  activeOranges.push({
    group,
    r, g, b,
    phase: 'travel',   // travel → classify → sort → done
    classified: false,
    classifyPending: false,
    grade: null,
    hue: null,
    latencyMs: null,
    modeUsed: null,
    t: 0,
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

// Called when orange crosses the sensor line
async function triggerClassify(o) {
  if (o.classifyPending || o.classified) return;
  o.classifyPending = true;

  const result = await classifyOrange(o.r, o.g, o.b);
  o.grade     = result.grade;
  o.hue       = result.hue;
  o.latencyMs = result.latencyMs;
  o.modeUsed  = result.mode;
  o.classified = true;
  o.classifyPending = false;
}

function updateOranges(dt) {
  for (const o of activeOranges) {
    if (o.phase === 'done') continue;

    if (o.phase === 'travel') {
      // Move along belt
      const beltSpeed = 2.8 * speed;
      o.group.position.x += beltSpeed * dt;
      o.group.rotation.z -= dt * 2;

      // Trigger classification as it crosses sensor
      if (!o.classifyPending && !o.classified && o.group.position.x >= SENSOR_X) {
        triggerClassify(o);
      }

      // Once classified and past sensor, start divert arc
      if (o.classified && o.group.position.x >= SENSOR_X + 0.6) {
        const targetZ = BIN_Z[o.grade];
        o.from = o.group.position.clone();
        o.to   = new THREE.Vector3(7.1, 0.92, targetZ);
        o.t    = 0;
        o.duration = 1.4;
        o.phase = 'sort';
        addActivityRow(o);
        updateCounts(o.grade);
      }

      // If still unclassified and ran off belt end, snap classify and divert
      if (!o.classified && o.group.position.x > BELT_END_X - 0.5) {
        const result = classifyLocal(o.r, o.g, o.b);
        o.grade = result.grade;
        o.hue   = result.hue;
        o.latencyMs = 0;
        o.modeUsed  = 'edge_fallback';
        o.classified = true;
      }
    }

    else if (o.phase === 'sort') {
      o.t += dt;
      const p = Math.min(o.t / o.duration, 1);
      const eased = p * p * (3 - 2 * p);
      o.group.position.lerpVectors(o.from, o.to, eased);
      o.group.position.y += Math.sin(p * Math.PI) * 1.3;
      o.group.rotation.z += dt * 2.5;

      if (p >= 1) {
        scene.remove(o.group);
        disposeGroup(o.group);
        o.phase = 'done';
      }
    }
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

  const t0 = performance.now();
  let result;

  try {
    if (classifyMode === 'cloud' && workerUrl) {
      result = await classifyImageCloud(base64);
      const ms = (performance.now() - t0).toFixed(1);
      recordLatency('cloud', Number(ms));
      result.latencyMs = ms;
      result.modeUsed = 'cloud';
    } else {
      // Edge: extract dominant color in browser using canvas
      const { r, g, b } = await extractDominantColorLocal(base64);
      result = classifyLocal(r, g, b);
      const ms = (performance.now() - t0).toFixed(1);
      recordLatency('edge', Number(ms));
      result.latencyMs = ms;
      result.modeUsed = 'edge';
      result.extracted_r = r;
      result.extracted_g = g;
      result.extracted_b = b;
    }
  } catch (err) {
    $('imageGrade').textContent = 'Error';
    $('imageDetails').textContent = err.message;
    return;
  }

  const grade = result.grade;
  const color = GRADE_HEX[grade] || '#fff';
  const r = result.extracted_r ?? result.r;
  const g = result.extracted_g ?? result.g;
  const b = result.extracted_b ?? result.b;

  $('imageSwatch').style.background = `rgb(${r},${g},${b})`;
  $('imageGrade').textContent = GRADE_LABEL[grade] || grade;
  $('imageGrade').style.color = color;
  $('imageDetails').textContent = `RGB: ${r}, ${g}, ${b}  |  Hue: ${result.hue}°`;
  $('imageLatencyInfo').textContent = `${result.modeUsed === 'cloud' ? '☁' : '⚡'} ${result.latencyMs} ms`;

  // Store for spawn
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
