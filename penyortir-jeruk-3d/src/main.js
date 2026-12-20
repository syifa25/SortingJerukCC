import * as THREE from 'three';
import './style.css';

const $ = (id) => document.getElementById(id);
const TYPE_ORDER = ['Mentah', 'Setengah Matang', 'Matang'];
const COLOR_ORDER = ['Hijau', 'Kuning', 'Oranye'];
const COLOR_HEX = { Hijau: 0x69a95b, Kuning: 0xe4c94f, Oranye: 0xf28a32 };
const TYPE_HEX = { Mentah: 0x69a95b, 'Setengah Matang': 0xe4c94f, Matang: 0xf28a32 };

let dataset = [], cursor = 0, running = false, paused = false, lastSpawn = 0, speed = 1, interval = 1.5;
let processed = [], activeOranges = [], counts = {};
let scene, camera, renderer, clock, conveyorGroup, beltTexture, machineGroup;
let sceneWidth = 800, sceneHeight = 470;
const sceneEl = $('scene');

function key(type, color) { return `${type}|${color}`; }
function resetCounts() {
  counts = {};
  for (const t of TYPE_ORDER) for (const c of COLOR_ORDER) counts[key(t,c)] = 0;
  updateDashboard();
}
function parseCSV(text) {
  const lines = text.trim().split(/\r?\n/).filter(Boolean);
  const headers = lines.shift().split(',').map(s => s.trim().toLowerCase());
  return lines.map((line, i) => {
    const vals = line.split(',').map(s => s.trim());
    const row = Object.fromEntries(headers.map((h,j) => [h, vals[j] ?? '']));
    const type = normalizeType(row.jenis || row.type || row.kategori);
    const color = normalizeColor(row.warna || row.color);
    const rgb = [Number(row.r || 0), Number(row.g || 0), Number(row.b || 0)];
    return { id: row.id || `J-${String(i+1).padStart(3,'0')}`, type, color, rgb, hex: rgbToHex(rgb), source: row };
  }).filter(x => TYPE_ORDER.includes(x.type) && COLOR_ORDER.includes(x.color));
}
function normalizeType(s) {
  s = String(s || '').toLowerCase();
  if (s.includes('mentah') || s.includes('unripe')) return 'Mentah';
  if (s.includes('setengah') || s.includes('half')) return 'Setengah Matang';
  if (s.includes('matang') || s.includes('ripe')) return 'Matang';
  return '';
}
function normalizeColor(s) {
  s = String(s || '').toLowerCase();
  if (s.includes('hijau') || s.includes('green')) return 'Hijau';
  if (s.includes('kuning') || s.includes('yellow')) return 'Kuning';
  if (s.includes('oranye') || s.includes('orange')) return 'Oranye';
  return '';
}
function rgbToHex([r,g,b]) {
  return (1 << 24) + (Math.max(0,Math.min(255,r)) << 16) + (Math.max(0,Math.min(255,g)) << 8) + Math.max(0,Math.min(255,b));
}
async function loadDataset() {
  try {
    const res = await fetch('/data/oranges.csv');
    if (!res.ok) throw new Error('Dataset tidak ditemukan');
    dataset = parseCSV(await res.text());
    $('dataAvailable').textContent = `${dataset.length} baris`;
    $('datasetName').textContent = 'oranges.csv';
    $('progressText').textContent = `0 / ${dataset.length} data diproses`;
    $('nextOrange').textContent = dataset[0] ? `${dataset[0].type} · ${dataset[0].color}` : '—';
    if (!dataset.length) throw new Error('Dataset kosong atau format kolom tidak sesuai');
  } catch (err) {
    $('systemStatus').textContent = 'DATASET ERROR';
    $('dataAvailable').textContent = '0 baris';
    console.error(err);
  }
}

function initThree() {
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x14221d);
  scene.fog = new THREE.Fog(0x14221d, 15, 32);
  camera = new THREE.PerspectiveCamera(38, sceneWidth/sceneHeight, .1, 100);
  camera.position.set(9, 10, 14);
  camera.lookAt(0, 0, 0);
  renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(sceneEl.clientWidth, sceneEl.clientHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.25;
  sceneEl.appendChild(renderer.domElement);
  clock = new THREE.Clock();

  scene.add(new THREE.HemisphereLight(0xccebd8, 0x25342d, 2.0));
  const keyLight = new THREE.DirectionalLight(0xfff1d8, 3.2);
  keyLight.position.set(4, 10, 7); keyLight.castShadow = true; scene.add(keyLight);
  const rim = new THREE.PointLight(0x9cdb9d, 35, 18); rim.position.set(-7, 5, -4); scene.add(rim);

  const floor = new THREE.Mesh(new THREE.PlaneGeometry(200,200), new THREE.MeshStandardMaterial({color:0x17251f, roughness:.9}));
  floor.rotation.x = -Math.PI/2; floor.position.y = -.5; floor.receiveShadow = true; scene.add(floor);
  buildMachine();
  buildBaskets();
  addLabel('CONVEYOR / INPUT', -5.5, 2.4, 0, 0xb7ed73);
  addLabel('DETEKSI & SORTIR', 0, 2.9, 0, 0xb7ed73);
  addLabel('BASKET HASIL', 5.1, 2.4, 0, 0xb7ed73);
  window.addEventListener('resize', onResize);
  animate();
}
function mat(color, roughness=.65, metalness=0) { return new THREE.MeshStandardMaterial({color, roughness, metalness}); }
function box(w,h,d,color,x,y,z, parent=scene, metalness=0) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w,h,d), mat(color,.55,metalness));
  m.position.set(x,y,z); m.castShadow=true; m.receiveShadow=true; parent.add(m); return m;
}
function buildMachine() {
  machineGroup = new THREE.Group(); scene.add(machineGroup);
  // Main conveyor belt
  box(9.6,.28,2.2,0x26342e,-1.5,.55,0,machineGroup,.25);
  box(9.35,.08,1.95,0x111a16,-1.5,.72,0,machineGroup);
  for (let x=-5.8;x<=2.8;x+=.55) {
    const roller = new THREE.Mesh(new THREE.CylinderGeometry(.09,.09,2.12,12),mat(0x718078,.7,.55));
    roller.rotation.x=Math.PI/2; roller.position.set(x,.56,0); machineGroup.add(roller);
  }
  for (const z of [-1.12,1.12]) box(9.6,.28,.12,0x718b79,-1.5,.82,z,machineGroup,.25);
  // legs
  for (const x of [-5.5,-2.5,.5,2.5]) for (const z of [-.85,.85]) box(.16,.75,.16,0x50665a,x,.08,z,machineGroup,.4);
  // scanner arch
  box(.18,1.55,.18,0x8ba594,-.1,1.65,-.82,machineGroup,.5);
  box(.18,1.55,.18,0x8ba594,-.1,1.65,.82,machineGroup,.5);
  box(.18,.18,1.82,0xb7ed73,-.1,2.42,0,machineGroup,.25);
  const scanner = new THREE.Mesh(new THREE.BoxGeometry(.5,.05,.5),new THREE.MeshBasicMaterial({color:0x8dff8b}));
  scanner.position.set(-.1,2.32,0); machineGroup.add(scanner);
  // diverter paddle
  const paddle = box(.18,.75,1.7,0xe4a94f,1.2,1.12,0,machineGroup,.3);
  paddle.rotation.y=.25;
  // exit lanes to basket rows
  for (let z of [-3.6,0,3.6]) {
    box(2.9,.22,1.5,0x293b32,4.4,.55,z,machineGroup,.2);
    box(2.7,.06,1.3,0x101915,4.4,.69,z,machineGroup);
    for (let x=3.2;x<=5.6;x+=.5) {
      const roller=new THREE.Mesh(new THREE.CylinderGeometry(.07,.07,1.38,10),mat(0x718078,.7,.4));
      roller.rotation.x=Math.PI/2;roller.position.set(x,.55,z);machineGroup.add(roller);
    }
  }
  // guide rails
  for (let z of [-4.38,-2.82,-.78,.78,2.82,4.38]) box(3,.25,.1,0x6d8275,4.4,.78,z,machineGroup,.25);
}
function buildBaskets() {
  const colors = [0x69a95b,0xe4c94f,0xf28a32];
  TYPE_ORDER.forEach((type, ti) => {
    const z = (ti-1)*3.6;
    COLOR_ORDER.forEach((color, ci) => {
      const x = 6.45 + (ci-1)*.85;
      const group = new THREE.Group(); group.position.set(x,.78,z); scene.add(group);
      const basketMat = mat(0x344a3d,.85);
      const w=.78,h=.62,d=.72, wall=.075;
      box(w,h*.12,d,0x6c8a73,0,-h*.44,0,group);
      box(w, h, wall,0x53735c,-w/2+wall/2,0,0,group);
      box(w, h, wall,0x53735c,w/2-wall/2,0,0,group);
      box(w, wall, d,0x53735c,0,0,-d/2+wall/2,group);
      box(w, wall, d,0x53735c,0,0,d/2-wall/2,group);
      const label = new THREE.Mesh(new THREE.BoxGeometry(.55,.07,.06),new THREE.MeshBasicMaterial({color:colors[ci]}));
      label.position.set(0,.19,d/2+.035); group.add(label);
      const marker = new THREE.Mesh(new THREE.CircleGeometry(.12,20),new THREE.MeshBasicMaterial({color:colors[ci]}));
      marker.rotation.x=-Math.PI/2; marker.position.set(0,-h/2+.08,0); group.add(marker);
      group.userData = {type,color};
    });
  });
}
function addLabel(text,x,y,z,color) {
  const canvas=document.createElement('canvas');canvas.width=512;canvas.height=96;
  const ctx=canvas.getContext('2d');ctx.fillStyle='#'+color.toString(16).padStart(6,'0');ctx.font='bold 36px Arial';ctx.textAlign='center';ctx.fillText(text,256,60);
  const tex=new THREE.CanvasTexture(canvas);const mesh=new THREE.Mesh(new THREE.PlaneGeometry(3.2,.6),new THREE.MeshBasicMaterial({map:tex,transparent:true,side:THREE.DoubleSide}));
  mesh.position.set(x,y,z);mesh.rotation.y=-.25;scene.add(mesh);
}
function createOrange(item) {
  const group=new THREE.Group();
  const color = new THREE.Color(item.hex);
  const fruit = new THREE.Mesh(new THREE.SphereGeometry(.36,28,22),new THREE.MeshStandardMaterial({color,roughness:.72}));
  fruit.scale.set(1, .91, 1); fruit.castShadow=true;group.add(fruit);
  const stem = new THREE.Mesh(new THREE.CylinderGeometry(.035,.045,.12,8),mat(0x476c36));
  stem.position.y=.34;stem.rotation.z=.25;group.add(stem);
  const leaf = new THREE.Mesh(new THREE.SphereGeometry(.12,12,8),mat(0x4d8b48));
  leaf.scale.set(1.8,.35,.7);leaf.position.set(.12,.4,0);leaf.rotation.z=-.35;group.add(leaf);
  group.position.set(-5.4,1.15,0);scene.add(group);
  return {group,item,phase:'input',t:0,from:null,to:null,duration:3.4};
}
function beginMove(orange, target, phase, duration) {
  orange.from=orange.group.position.clone();orange.to=new THREE.Vector3(...target);orange.t=0;orange.duration=duration;orange.phase=phase;
}
function updateOrange(o,dt) {
  o.t += dt;
  const p=Math.min(o.t/o.duration,1), eased=p*p*(3-2*p);
  if(o.phase==='input') {
    const x=THREE.MathUtils.lerp(-5.4,-.4,eased);
    o.group.position.set(x,1.15+Math.sin(p*Math.PI)*.1,0);
    o.group.rotation.z += dt*1.8;
    if(p>=1) {
      // route toward type lane and color-specific pocket
      const ti=TYPE_ORDER.indexOf(o.item.type), ci=COLOR_ORDER.indexOf(o.item.color);
      const z=(ti-1)*3.6;
      const x=6.45+(ci-1)*.85;
      beginMove(o,[x,.92,z],'sort',1.8);
    }
  } else if(o.phase==='sort') {
    o.group.position.lerpVectors(o.from,o.to,eased);
    o.group.position.y += Math.sin(p*Math.PI)*1.25;
    o.group.rotation.z += dt*2;
    if(p>=1) {
      scene.remove(o.group);disposeGroup(o.group);
      o.phase='done';
      counts[key(o.item.type,o.item.color)]++;
      processed.push(o.item);
      addActivity(o.item);
      updateDashboard();
    }
  }
}
function disposeGroup(g){g.traverse(o=>{if(o.geometry)o.geometry.dispose();if(o.material){if(Array.isArray(o.material))o.material.forEach(m=>m.dispose());else o.material.dispose();}});}
function spawnOrange() {
  if(cursor>=dataset.length) { running=false;paused=false;updateControls();$('systemStatus').textContent='SELESAI';$('conveyorStatus').textContent='Selesai';return; }
  const item=dataset[cursor++];
  const o=createOrange(item);activeOranges.push(o);
  $('nextOrange').textContent=dataset[cursor] ? `${dataset[cursor].type} · ${dataset[cursor].color}` : 'Data terakhir';
  $('progressText').textContent=`${processed.length} / ${dataset.length} data diproses`;
}
function animate() {
  requestAnimationFrame(animate);
  const dt=Math.min(clock.getDelta(),.05)*speed;
  if(running && !paused && clock.elapsedTime-lastSpawn>=interval/speed && cursor<dataset.length) {
    spawnOrange();lastSpawn=clock.elapsedTime;
  }
  for(const o of activeOranges) updateOrange(o,dt);
  activeOranges=activeOranges.filter(o=>o.phase!=='done');
  // gentle scanner pulse
  renderer.render(scene,camera);
}
function updateDashboard() {
  $('totalCount').textContent=processed.length;
  $('rawCount').textContent=TYPE_ORDER[0] ? TYPE_ORDER.reduce((n,t)=>n+COLOR_ORDER.reduce((m,c)=>m+counts[key(t,c)],0),0) : 0;
  $('halfCount').textContent=COLOR_ORDER.reduce((n,c)=>n+counts[key('Setengah Matang',c)],0);
  $('ripeCount').textContent=COLOR_ORDER.reduce((n,c)=>n+counts[key('Matang',c)],0);
  document.querySelectorAll('[data-count]').forEach(el=>el.textContent=counts[el.dataset.count]||0);
}
function renderBaskets() {
  $('basketGrid').innerHTML=TYPE_ORDER.map(type=>`<div class="basket-card"><div class="basket-title">${type}<small>Wadah jenis ${type.toLowerCase()}</small></div>${COLOR_ORDER.map(color=>`<div class="color-row"><span><i class="color-chip" style="background:#${COLOR_HEX[color].toString(16)}"></i>${color}</span><b data-count="${type}|${color}">0</b></div>`).join('')}</div>`).join('');
}
function addActivity(item) {
  const body=$('activityBody');
  if(processed.length===1)body.innerHTML='';
  const row=document.createElement('tr');
  row.innerHTML=`<td>${escapeHtml(item.id)}</td><td>${escapeHtml(item.type)}</td><td>${escapeHtml(item.color)}</td><td>${item.rgb.join(', ')}</td>`;
  body.prepend(row);
  while(body.children.length>12)body.lastElementChild.remove();
  $('logCount').textContent=`${processed.length} aktivitas`;
  $('progressText').textContent=`${processed.length} / ${dataset.length} data diproses`;
}
function escapeHtml(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function updateControls() {
  $('startBtn').disabled=running&&!paused || cursor>=dataset.length;
  $('pauseBtn').disabled=!running;
  $('pauseBtn').textContent=paused?'▶ Lanjut':'Ⅱ Jeda';
  $('conveyorStatus').textContent=running?(paused?'Dijeda':'Berjalan'):'Berhenti';
  $('systemStatus').textContent=running?(paused?'DIJEDA':'MESIN BERJALAN'):(cursor>=dataset.length&&dataset.length?'SELESAI':'SISTEM SIAP');
}
function onResize(){
  const w=sceneEl.clientWidth,h=sceneEl.clientHeight;
  camera.aspect=w/h;camera.updateProjectionMatrix();renderer.setSize(w,h);
}
$('startBtn').addEventListener('click',()=>{
  if(!dataset.length)return;
  if(cursor>=dataset.length)return;
  running=true;paused=false;lastSpawn=clock.elapsedTime-interval/speed;updateControls();
});
$('pauseBtn').addEventListener('click',()=>{paused=!paused;updateControls();});
$('resetBtn').addEventListener('click',()=>{
  running=false;paused=false;cursor=0;processed=[];activeOranges.forEach(o=>{scene.remove(o.group);disposeGroup(o.group)});activeOranges=[];
  resetCounts();$('activityBody').innerHTML='<tr><td colspan="4" class="empty">Belum ada jeruk yang disortir.</td></tr>';
  $('logCount').textContent='0 aktivitas';$('progressText').textContent=`0 / ${dataset.length} data diproses`;
  $('nextOrange').textContent=dataset[0]?`${dataset[0].type} · ${dataset[0].color}`:'—';updateControls();
});
$('speedRange').addEventListener('input',e=>{speed=Number(e.target.value);$('speedValue').textContent=`${speed.toFixed(1)}×`;});
$('intervalRange').addEventListener('input',e=>{interval=Number(e.target.value);$('intervalValue').textContent=`${interval.toFixed(1)} dtk`;});
renderBaskets();resetCounts();initThree();loadDataset().then(updateControls);
