import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { sampleHeight } from './ocean.js';

const Z_STERN = -6.1;
const Z_BOW = 6.7;
const LEN = Z_BOW - Z_STERN;
const MAX_SPEED = 13.6; // m/s (~26,4 nós)

const Y_AXIS = new THREE.Vector3(0, 1, 0);
const clamp = THREE.MathUtils.clamp;
const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const lerp = THREE.MathUtils.lerp;

/* ------------------------------------------------------------------ */
/*  Casco                                                              */
/* ------------------------------------------------------------------ */

function station(t) {
  t = clamp(t, 0, 1);
  let beam;
  if (t < 0.33) {
    beam = 1.6 + 0.24 * Math.sin((t / 0.33) * Math.PI * 0.5);
  } else {
    const u = (t - 0.33) / 0.67;
    beam = 1.84 * Math.pow(Math.max(0, 1 - Math.pow(u, 2.3)), 0.62);
  }
  const deck = 1.0 + 0.1 * t + 0.46 * smoothstep(0.52, 1.0, t) + 0.018 * Math.sin(Math.PI * t);
  const keel = -0.78 + 0.22 * (1 - smoothstep(0.05, 0.6, t)) + 1.45 * Math.pow(t, 5);
  const chine = 0.02 + 0.22 * t + 0.5 * Math.pow(t, 5);
  return { z: Z_STERN + LEN * t, beam, deck, keel, chine, chineW: 0.82 * beam, t };
}

function halfBeamAtZ(z) {
  return station((z - Z_STERN) / LEN).beam;
}

function deckYAtZ(z) {
  return station((z - Z_STERN) / LEN).deck;
}

/** Perfil lateral (lado +X) em uma estação: do quilhe à borda. */
function sideProfile(p) {
  const { beam, deck, keel, chine, chineW } = p;
  const dy = chine - keel;
  return [
    [0, keel],
    [0.4 * chineW, keel + 0.4 * dy],
    [0.8 * chineW, keel + 0.84 * dy],
    [chineW, chine],
    [0.985 * beam, chine + 0.12],
    [beam, deck - 0.18],
    [beam, deck],
  ];
}

function buildHullGeometry(whiteMat, navyMat, stripeMat) {
  const N = 64;
  const K = 13;
  const positions = new Float32Array((N + 1) * K * 3);
  const uvs = new Float32Array((N + 1) * K * 2);
  const white = [];
  const navy = [];
  const stripe = [];
  const bandMat = [0, 0, 2, 1, 1, 1, 1, 1, 1, 2, 0, 0];

  let vp = 0;
  let vuv = 0;
  for (let i = 0; i <= N; i++) {
    const t = Math.pow(i / N, 0.96);
    const st = station(t);
    const prof = sideProfile(st);
    const ring = [];
    for (let k = 6; k >= 1; k--) ring.push([-prof[k][0], prof[k][1]]);
    ring.push([prof[0][0], prof[0][1]]);
    for (let k = 1; k <= 6; k++) ring.push([prof[k][0], prof[k][1]]);
    for (let k = 0; k < K; k++) {
      positions[vp++] = ring[k][0];
      positions[vp++] = ring[k][1];
      positions[vp++] = st.z;
      uvs[vuv++] = k / (K - 1);
      uvs[vuv++] = t * 10;
    }
  }

  for (let i = 0; i < N; i++) {
    for (let k = 0; k < K - 1; k++) {
      const a = i * K + k;
      const b = (i + 1) * K + k;
      const c = a + 1;
      const d = b + 1;
      const target = bandMat[k] === 0 ? white : bandMat[k] === 2 ? stripe : navy;
      target.push(a, c, b, b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  const all = [...white, ...navy, ...stripe];
  geo.setIndex(all);
  geo.addGroup(0, white.length, 0);
  geo.addGroup(white.length, navy.length, 1);
  geo.addGroup(white.length + navy.length, stripe.length, 2);
  geo.computeVertexNormals();

  const mesh = new THREE.Mesh(geo, [whiteMat, navyMat, stripeMat]);
  mesh.name = 'Hull';
  return mesh;
}

function buildTransomGeometry(material) {
  const p = station(0);
  const prof = sideProfile(p);
  const shape = new THREE.Shape();
  // A parte inferior fica escondida atrás da plataforma de popa; cortamos o
  // polígono em y = 0,2 para não aparecer uma cunha escura sob a plataforma.
  const yClip = 0.2;
  const y = (v) => Math.max(v, yClip);
  const half = [
    [-prof[6][0], y(prof[6][1])],
    [-prof[5][0], y(prof[5][1])],
    [-prof[4][0], y(prof[4][1])],
    [-prof[3][0], y(prof[3][1])],
    [-prof[2][0], y(prof[2][1])],
  ];
  shape.moveTo(half[0][0], half[0][1]);
  for (let i = 1; i < half.length; i++) shape.lineTo(half[i][0], half[i][1]);
  shape.lineTo(0, yClip);
  for (let i = half.length - 1; i >= 0; i--) shape.lineTo(-half[i][0], half[i][1]);
  shape.closePath();
  const geo = new THREE.ShapeGeometry(shape);
  const mesh = new THREE.Mesh(geo, material);
  mesh.rotation.y = Math.PI;
  mesh.position.z = Z_STERN - 0.004;
  mesh.name = 'Transom';
  return mesh;
}

function buildDeckGeometry(teak) {
  const N = 56;
  const cols = 9;
  const positions = new Float32Array((N + 1) * cols * 3);
  const uvs = new Float32Array((N + 1) * cols * 2);
  const indices = [];
  let vp = 0;
  let vuv = 0;
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const st = station(t);
    const hw = Math.max(0, st.beam - 0.15);
    for (let k = 0; k < cols; k++) {
      const f = k / (cols - 1);
      const x = -hw + f * 2 * hw;
      const camber = hw > 0.01 ? 0.032 * (1 - Math.pow((x / hw) * (x / hw), 1)) : 0;
      positions[vp++] = x;
      positions[vp++] = st.deck - 0.028 + camber;
      positions[vp++] = st.z;
      uvs[vuv++] = f * 1.12;
      uvs[vuv++] = st.z / 2.3;
    }
  }
  for (let i = 0; i < N; i++) {
    for (let k = 0; k < cols - 1; k++) {
      const a = i * cols + k;
      const b = (i + 1) * cols + k;
      const c = a + 1;
      const d = b + 1;
      indices.push(a, b, c, b, d, c);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  const mat = new THREE.MeshStandardMaterial({
    map: teak,
    roughness: 0.7,
    metalness: 0.0,
    envMapIntensity: 0.35,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.name = 'TeakDeck';
  return mesh;
}

/* ------------------------------------------------------------------ */
/*  Construtores auxiliares                                            */
/* ------------------------------------------------------------------ */

function roundedRectShape(w, h, r) {
  const s = new THREE.Shape();
  const x = -w / 2;
  const y = -h / 2;
  s.moveTo(x + r, y);
  s.lineTo(x + w - r, y);
  s.quadraticCurveTo(x + w, y, x + w, y + r);
  s.lineTo(x + w, y + h - r);
  s.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  s.lineTo(x + r, y + h);
  s.quadraticCurveTo(x, y + h, x, y + h - r);
  s.lineTo(x, y + r);
  s.quadraticCurveTo(x, y, x + r, y);
  return s;
}

function cylinderBetween(a, b, radius, material, radialSegments = 10) {
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = dir.length();
  const geo = new THREE.CylinderGeometry(radius, radius, len, radialSegments, 1, false);
  const mesh = new THREE.Mesh(geo, material);
  mesh.position.copy(a).addScaledVector(dir, 0.5);
  mesh.quaternion.setFromUnitVectors(Y_AXIS, dir.normalize());
  return mesh;
}

/* ------------------------------------------------------------------ */
/*  Barco                                                              */
/* ------------------------------------------------------------------ */

export function createBoat({ teak, nameTexture }) {
  const group = new THREE.Group();
  group.name = 'Aurora';
  group.rotation.order = 'YXZ';

  /* ----------------------------- Materiais ----------------------------- */
  const white = new THREE.MeshPhysicalMaterial({
    color: 0xf1eee7,
    roughness: 0.22,
    metalness: 0.0,
    clearcoat: 1.0,
    clearcoatRoughness: 0.07,
    envMapIntensity: 0.95,
  });
  const whiteTrim = new THREE.MeshPhysicalMaterial({
    color: 0xe9e6df,
    roughness: 0.3,
    metalness: 0.0,
    clearcoat: 0.8,
    clearcoatRoughness: 0.12,
    envMapIntensity: 0.8,
  });
  const navy = new THREE.MeshPhysicalMaterial({
    color: 0x08192b,
    roughness: 0.26,
    metalness: 0.08,
    clearcoat: 0.95,
    clearcoatRoughness: 0.1,
    envMapIntensity: 0.95,
  });
  const stripe = new THREE.MeshPhysicalMaterial({
    color: 0xc29a5e,
    roughness: 0.24,
    metalness: 0.85,
    clearcoat: 0.6,
    envMapIntensity: 1.15,
  });
  const steel = new THREE.MeshStandardMaterial({
    color: 0xd8dde2,
    roughness: 0.17,
    metalness: 1.0,
    envMapIntensity: 1.3,
  });
  const dark = new THREE.MeshStandardMaterial({
    color: 0x1b222a,
    roughness: 0.4,
    metalness: 0.45,
    envMapIntensity: 0.95,
  });
  const darkMetal = new THREE.MeshStandardMaterial({
    color: 0x3a444f,
    roughness: 0.26,
    metalness: 0.8,
    envMapIntensity: 1.15,
  });
  const engineBlack = new THREE.MeshPhysicalMaterial({
    color: 0x0b0e12,
    roughness: 0.22,
    metalness: 0.3,
    clearcoat: 1.0,
    clearcoatRoughness: 0.05,
    envMapIntensity: 1.05,
  });
  const glassDark = new THREE.MeshPhysicalMaterial({
    color: 0x08121b,
    roughness: 0.04,
    metalness: 0.55,
    clearcoat: 1.0,
    clearcoatRoughness: 0.03,
    envMapIntensity: 1.7,
  });
  const glassClear = new THREE.MeshPhysicalMaterial({
    color: 0x162531,
    roughness: 0.04,
    metalness: 0.35,
    clearcoat: 1.0,
    clearcoatRoughness: 0.03,
    envMapIntensity: 1.6,
    transparent: true,
    opacity: 0.7,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const cushion = new THREE.MeshPhysicalMaterial({
    color: 0xd7c4a8,
    roughness: 0.92,
    metalness: 0.0,
    sheen: 0.55,
    sheenColor: new THREE.Color(0xfff1dc),
    sheenRoughness: 0.7,
    envMapIntensity: 0.35,
  });
  const cushionNavy = new THREE.MeshPhysicalMaterial({
    color: 0x183951,
    roughness: 0.9,
    metalness: 0.0,
    sheen: 0.5,
    sheenColor: new THREE.Color(0x7fb6d8),
    sheenRoughness: 0.6,
    envMapIntensity: 0.35,
  });
  const emissiveWarm = new THREE.MeshStandardMaterial({
    color: 0x2a1a0c,
    emissive: new THREE.Color(0xffb266),
    emissiveIntensity: 2.4,
    roughness: 0.5,
  });
  const emissiveWhite = new THREE.MeshStandardMaterial({
    color: 0x333333,
    emissive: new THREE.Color(0xfff2dd),
    emissiveIntensity: 2.2,
  });
  const emissiveRed = new THREE.MeshStandardMaterial({
    color: 0x330000,
    emissive: new THREE.Color(0xff2b1e),
    emissiveIntensity: 2.4,
  });
  const emissiveGreen = new THREE.MeshStandardMaterial({
    color: 0x002a0d,
    emissive: new THREE.Color(0x28ff6b),
    emissiveIntensity: 2.2,
  });

  const add = (mesh, opts = {}) => {
    mesh.castShadow = opts.cast !== false;
    mesh.receiveShadow = opts.receive !== false;
    group.add(mesh);
    return mesh;
  };

  function rbox(w, h, d, mat, x, y, z, opts = {}) {
    const radius = Math.min(opts.r ?? 0.06, Math.min(w, h, d) * 0.47);
    const geo = new RoundedBoxGeometry(w, h, d, opts.seg ?? 4, radius);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, y, z);
    if (opts.rx) mesh.rotation.x = opts.rx;
    if (opts.ry) mesh.rotation.y = opts.ry;
    if (opts.rz) mesh.rotation.z = opts.rz;
    add(mesh, opts);
    return mesh;
  }

  /* ------------------------------- Casco ------------------------------- */
  add(buildHullGeometry(white, navy, stripe));
  add(buildTransomGeometry(white), { cast: false });

  // Sola de teca
  add(buildDeckGeometry(teak), { cast: false });

  // Borda do casco (gunwale) e friso rub
  const curveSide = (fn, n = 40) => {
    const pts = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      pts.push(fn(t, station(t)));
    }
    return new THREE.CatmullRomCurve3(pts, false, 'centripetal');
  };

  for (const side of [-1, 1]) {
    const capPts = curveSide((t, st) => new THREE.Vector3(side * st.beam, st.deck + 0.01, st.z));
    const cap = new THREE.Mesh(new THREE.TubeGeometry(capPts, 110, 0.052, 8, false), white);
    add(cap);

    const rubPts = curveSide((t, st) => new THREE.Vector3(side * (st.beam + 0.012), st.deck - 0.215, st.z));
    const rub = new THREE.Mesh(new THREE.TubeGeometry(rubPts, 110, 0.032, 7, false), dark);
    add(rub, { cast: false });

    const linePts = curveSide((t, st) => {
      const y = st.deck - 0.36;
      const f = clamp((y - (st.chine + 0.12)) / (st.deck - 0.18 - (st.chine + 0.12)), 0, 1);
      const x = lerp(0.985 * st.beam, st.beam, f) + 0.006;
      return new THREE.Vector3(side * x, y, st.z);
    });
    const accent = new THREE.Mesh(new THREE.TubeGeometry(linePts, 100, 0.013, 6, false), stripe);
    add(accent, { cast: false });
  }

  // Janelas de casco
  for (const [zc, len] of [
    [0.28, 1.2],
    [1.5, 0.78],
  ]) {
    const t = (zc - Z_STERN) / LEN;
    const st = station(t);
    const y = 0.63;
    const f = clamp((y - (st.chine + 0.12)) / (st.deck - 0.18 - (st.chine + 0.12)), 0, 1);
    const x = lerp(0.985 * st.beam, st.beam, f) + 0.006;
    for (const side of [-1, 1]) {
      rbox(0.03, 0.235, len, glassDark, side * x, y, zc, { r: 0.11, seg: 3, cast: false });
    }
  }

  /* --------------------------- Plataforma de popa --------------------------- */
  rbox(3.02, 0.1, 1.1, teak, 0, 0.3, -6.7, { r: 0.07, cast: false });
  rbox(2.75, 0.07, 0.95, dark, 0, 0.24, -6.68, { r: 0.05, cast: false });

  // Escada de embarque em inox
  {
    const x0 = -1.02;
    const z0 = -6.98;
    const yBase = 0.35;
    add(cylinderBetween(new THREE.Vector3(x0 - 0.17, yBase, z0), new THREE.Vector3(x0 - 0.17, yBase + 0.46, z0), 0.018, steel, 8));
    add(cylinderBetween(new THREE.Vector3(x0 + 0.17, yBase, z0), new THREE.Vector3(x0 + 0.17, yBase + 0.46, z0), 0.018, steel, 8));
    add(cylinderBetween(new THREE.Vector3(x0 - 0.17, yBase + 0.46, z0), new THREE.Vector3(x0 + 0.17, yBase + 0.46, z0), 0.018, steel, 8));
    add(rbox(0.46, 0.035, 0.16, steel, x0, yBase + 0.015, z0 + 0.03, { r: 0.015, seg: 2 }));
  }

  // Nome do barco na popa
  const nameMat = new THREE.MeshBasicMaterial({
    map: nameTexture,
    transparent: true,
    depthWrite: false,
    toneMapped: true,
  });
  const nameDecal = new THREE.Mesh(new THREE.PlaneGeometry(1.18, 0.415), nameMat);
  nameDecal.position.set(0, 0.64, Z_STERN - 0.012);
  nameDecal.rotation.y = Math.PI;
  group.add(nameDecal);

  /* ------------------------------ Motorização ------------------------------ */
  for (const side of [-1, 1]) {
    const x = side * 1.24;
    // suporte / bracket
    rbox(0.42, 0.46, 0.26, dark, x, 0.72, -6.2, { r: 0.06 });
    // coluna
    rbox(0.38, 0.95, 0.44, darkMetal, x, 0.24, -6.62, { r: 0.08, seg: 3 });
    // caixa de engrenagens
    rbox(0.22, 0.64, 0.46, dark, x, -0.46, -6.66, { r: 0.07, seg: 3 });
    rbox(0.34, 0.035, 0.6, darkMetal, x, -0.25, -6.64, { r: 0.015, seg: 2 });
    rbox(0.05, 0.28, 0.38, dark, x, -0.74, -6.74, { r: 0.02, seg: 2 });

    // capô
    rbox(0.58, 0.8, 0.86, engineBlack, x, 1.12, -6.62, { r: 0.22, seg: 6 });
    rbox(0.585, 0.06, 0.865, stripe, x, 0.81, -6.62, { r: 0.028, seg: 3 });
    // painel traseiro do capô
    rbox(0.36, 0.32, 0.035, darkMetal, x, 1.16, -7.055, { r: 0.016, seg: 2 });
    rbox(0.26, 0.035, 0.04, stripe, x, 1.3, -7.06, { r: 0.015, seg: 2 });
    rbox(0.2, 0.04, 0.04, stripe, x, 1.04, -7.06, { r: 0.015, seg: 2 });
  }

  /* ------------------------------ Mobiliário ------------------------------ */
  // Banco de popa
  const floorStern = deckYAtZ(-5.55) - 0.028;
  rbox(2.14, 0.28, 0.52, whiteTrim, 0, floorStern + 0.14, -5.55, { r: 0.05 });
  rbox(2.18, 0.14, 0.6, cushion, 0, floorStern + 0.35, -5.53, { r: 0.065 });
  rbox(2.18, 0.42, 0.16, cushion, 0, floorStern + 0.66, -5.86, { r: 0.07, rx: -0.12 });
  // Almofadas decorativas
  rbox(0.42, 0.34, 0.14, cushionNavy, -0.68, floorStern + 0.6, -5.7, { r: 0.065, rx: -0.22, ry: 0.18 });
  rbox(0.42, 0.34, 0.14, cushionNavy, 0.68, floorStern + 0.6, -5.7, { r: 0.065, rx: -0.22, ry: -0.18 });

  // Bancos laterais do cockpit
  for (const side of [-1, 1]) {
    const x = side * 1.38;
    rbox(0.46, 0.28, 2.0, whiteTrim, x, 1.115, -4.35, { r: 0.045 });
    rbox(0.47, 0.13, 2.0, cushion, x, 1.312, -4.35, { r: 0.06 });
    rbox(0.15, 0.4, 2.0, cushion, side * 1.585, 1.56, -4.35, { r: 0.065, rz: -side * 0.12 });
  }

  // Mesa de teca
  const pedestal = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.08, 0.56, 16), darkMetal);
  pedestal.position.set(0, 1.25, -4.1);
  add(pedestal);
  rbox(0.98, 0.055, 0.6, teak, 0, 1.55, -4.1, { r: 0.05, cast: false });

  // Console e painel de comando
  rbox(1.86, 0.5, 0.5, white, 0, 1.5, 1.28, { r: 0.06 });
  rbox(1.76, 0.06, 0.5, dark, 0, 1.765, 1.2, { r: 0.025, rx: -0.18 });
  // Volante
  const wheel = new THREE.Mesh(new THREE.TorusGeometry(0.19, 0.023, 10, 30), dark);
  wheel.position.set(-0.45, 1.93, 1.08);
  wheel.rotation.x = -0.38;
  add(wheel);
  add(cylinderBetween(new THREE.Vector3(-0.45, 1.86, 1.15), new THREE.Vector3(-0.45, 1.79, 1.26), 0.035, darkMetal, 10));

  // Bancos do timoneiro
  for (const side of [-1, 1]) {
    const x = side * 0.52;
    const base = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, 0.5, 16), darkMetal);
    base.position.set(x, 1.34, -1.15);
    add(base);
    rbox(0.62, 0.14, 0.6, cushion, x, 1.65, -1.15, { r: 0.065 });
    rbox(0.6, 0.58, 0.14, cushion, x, 1.99, -1.46, { r: 0.065, rx: -0.14 });
    rbox(0.66, 0.08, 0.62, whiteTrim, x, 1.565, -1.15, { r: 0.035 });
  }

  // Solário de proa
  const padZ = 3.65;
  const padY = deckYAtZ(padZ) - 0.028 + 0.085;
  rbox(1.34, 0.13, 1.95, cushion, 0, padY, padZ, { r: 0.065 });
  rbox(0.56, 0.12, 0.5, cushionNavy, 0.24, padY + 0.12, padZ - 0.45, { r: 0.06, ry: 0.14 });
  rbox(1.34, 0.1, 0.9, whiteTrim, 0, padY - 0.1, padZ, { r: 0.035, cast: false });
  // Encostos laterais próximos à proa
  for (const side of [-1, 1]) {
    const z = 4.15;
    const zz = (z - Z_STERN) / LEN;
    const bonus = station(zz).beam;
    rbox(0.26, 0.28, 1.25, cushion, side * (bonus - 0.42), deckYAtZ(z) + 0.11, z, {
      r: 0.07,
      rz: side * 0.12,
      rx: -0.06,
    });
  }

  /* ------------------------------ Superestrutura ------------------------------ */
  const wallBottom = 1.0;
  const wallTop = 2.88;
  const zWallRear = -2.35;
  const zWallFrontBottom = 2.55;
  const zWallFrontTop = 1.95;

  const wallShape = new THREE.Shape();
  wallShape.moveTo(zWallRear, wallBottom);
  wallShape.lineTo(zWallFrontBottom, wallBottom);
  wallShape.lineTo(zWallFrontTop + 0.05, wallTop);
  wallShape.lineTo(zWallRear, wallTop);
  wallShape.closePath();
  const wallGeo = new THREE.ExtrudeGeometry(wallShape, { depth: 0.085, bevelEnabled: false, steps: 1, curveSegments: 1 });
  for (const side of [-1, 1]) {
    const wall = new THREE.Mesh(wallGeo, white);
    wall.rotation.y = -Math.PI / 2;
    wall.position.x = side === 1 ? 1.05 : -0.965;
    add(wall);
  }

  // Janelas laterais (dois paneis por lado)
  const paneGeoCache = [];
  for (const [zc, w] of [
    [-1.22, 1.3],
    [0.18, 1.3],
  ]) {
    const geo = new THREE.ShapeGeometry(roundedRectShape(w, 0.6, 0.13), 10);
    paneGeoCache.push({ geo, zc });
  }
  for (const side of [-1, 1]) {
    for (const { geo, zc } of paneGeoCache) {
      const pane = new THREE.Mesh(geo, glassDark);
      pane.rotation.y = (side * Math.PI) / 2;
      pane.position.set(side * 1.058, 2.425, zc);
      pane.castShadow = false;
      group.add(pane);
    }
  }

  // Para-brisa panorâmico (curvado em 3 colunas)
  const wsGeo = new THREE.BufferGeometry();
  wsGeo.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(
      [
        -1.02, 2.055, 2.5, 0, 2.055, 2.61, 1.02, 2.055, 2.5,
        -0.95, 2.86, 1.955, 0, 2.86, 2.015, 0.95, 2.86, 1.955,
      ],
      3
    )
  );
  wsGeo.setIndex([0, 1, 3, 1, 4, 3, 1, 2, 4, 2, 5, 4]);
  wsGeo.computeVertexNormals();
  const windshield = new THREE.Mesh(wsGeo, glassClear);
  windshield.name = 'Windshield';
  windshield.castShadow = false;
  windshield.renderOrder = 3;
  group.add(windshield);

  // Colunas e travessas do para-brisa
  for (const side of [-1, 1]) {
    add(
      cylinderBetween(new THREE.Vector3(side * 1.045, 2.03, 2.5), new THREE.Vector3(side * 0.955, 2.885, 1.95), 0.043, white, 10)
    );
  }
  add(cylinderBetween(new THREE.Vector3(0, 2.06, 2.61), new THREE.Vector3(0, 2.86, 2.015), 0.027, dark, 8));
  // Travessa inferior curva
  {
    const c = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-1.02, 2.05, 2.5),
      new THREE.Vector3(0, 2.05, 2.615),
      new THREE.Vector3(1.02, 2.05, 2.5),
    ]);
    add(new THREE.Mesh(new THREE.TubeGeometry(c, 24, 0.032, 8, false), white));
  }
  // Travessa superior
  {
    const c = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.95, 2.865, 1.955),
      new THREE.Vector3(0, 2.865, 2.02),
      new THREE.Vector3(0.95, 2.865, 1.955),
    ]);
    add(new THREE.Mesh(new THREE.TubeGeometry(c, 24, 0.04, 8, false), white));
  }

  // Painel frontal inferior
  rbox(2.06, 1.1, 0.12, white, 0, 1.54, 2.43, { r: 0.05 });
  // Entrada de ar / grade escura
  rbox(1.1, 0.2, 0.035, dark, 0, 1.46, 2.497, { r: 0.04, cast: false });

  // Teto rígido
  rbox(2.24, 0.13, 4.9, white, 0, 2.955, -0.45, { r: 0.06, seg: 5 });
  rbox(1.86, 0.028, 3.85, dark, 0, 2.878, -0.55, { r: 0.012, cast: false });
  // Iluminação indireta do cockpit
  rbox(1.3, 0.028, 0.07, emissiveWarm, 0, 2.862, -0.85, { r: 0.012, cast: false, receive: false });
  rbox(0.5, 0.028, 0.07, emissiveWarm, 0, 2.862, -2.2, { r: 0.012, cast: false, receive: false });

  // Pilares traseiros do hardtop
  for (const side of [-1, 1]) {
    rbox(0.1, 1.96, 0.18, white, side * 0.985, 1.93, -2.24, { r: 0.045, rx: -0.05 });
  }

  // Arco de radar
  for (const side of [-1, 1]) {
    rbox(0.095, 0.74, 0.32, white, side * 0.72, 3.3, -1.22, { r: 0.045, rx: -0.17, rz: side * 0.05 });
  }
  rbox(1.84, 0.15, 0.36, white, 0, 3.64, -1.33, { r: 0.07, rx: -0.07 });
  rbox(1.5, 0.02, 0.3, stripe, 0, 3.723, -1.34, { r: 0.009, rx: -0.07, cast: false });
  // Radome
  {
    const radome = new THREE.Mesh(new THREE.SphereGeometry(0.275, 28, 18), white);
    radome.scale.set(1, 0.8, 1);
    radome.position.set(0, 3.95, -1.37);
    add(radome);
    const base = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.19, 0.12, 24), darkMetal);
    base.position.set(0, 3.77, -1.37);
    add(base);
  }
  // Antenas e luz de topo
  add(cylinderBetween(new THREE.Vector3(0.68, 3.72, -1.42), new THREE.Vector3(0.68, 4.78, -1.42), 0.022, steel, 8));
  add(cylinderBetween(new THREE.Vector3(-0.62, 3.72, -1.42), new THREE.Vector3(-0.62, 4.46, -1.42), 0.018, white, 8));
  {
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.042, 12, 10), emissiveWhite);
    lamp.position.set(0.68, 4.8, -1.42);
    group.add(lamp);
  }

  /* ------------------------------ Guarda-mancebo ------------------------------ */
  const railZ = [2.35, 3.15, 3.95, 4.7, 5.35, 5.9, 6.3, 6.56];
  for (const side of [-1, 1]) {
    const pts = railZ.map((z) => {
      const t = (z - Z_STERN) / LEN;
      const st = station(t);
      const off = Math.max(st.beam - 0.24, 0.035);
      return new THREE.Vector3(side * off, st.deck + 0.54, z);
    });
    pts.push(new THREE.Vector3(0, station(1).deck + 0.58, Z_BOW - 0.02));
    const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal');
    add(new THREE.Mesh(new THREE.TubeGeometry(curve, 64, 0.02, 8, false), steel));

    for (const z of [2.45, 3.3, 4.2, 5.05, 5.75, 6.25]) {
      const t = (z - Z_STERN) / LEN;
      const st = station(t);
      const off = Math.max(st.beam - 0.24, 0.035);
      const yTop = st.deck + 0.535;
      add(
        cylinderBetween(
          new THREE.Vector3(side * off, st.deck - 0.02, z),
          new THREE.Vector3(side * off, yTop, z),
          0.017,
          steel,
          8
        )
      );
    }
  }

  // Luzes de navegação
  {
    const red = new THREE.Mesh(new THREE.SphereGeometry(0.03, 10, 8), emissiveRed);
    red.position.set(0.085, station(0.96).deck + 0.15, 6.45);
    group.add(red);
    const green = new THREE.Mesh(new THREE.SphereGeometry(0.03, 10, 8), emissiveGreen);
    green.position.set(-0.085, station(0.96).deck + 0.15, 6.45);
    group.add(green);
    add(rbox(0.24, 0.035, 0.07, steel, 0, station(0.96).deck + 0.12, 6.44, { r: 0.016, seg: 2 }));

    // Haste de luz de popa
    add(cylinderBetween(new THREE.Vector3(1.42, 1.75, -5.95), new THREE.Vector3(1.42, 2.42, -5.98), 0.017, steel, 8));
    const sternLamp = new THREE.Mesh(new THREE.SphereGeometry(0.04, 12, 10), emissiveWhite);
    sternLamp.position.set(1.42, 2.44, -5.98);
    group.add(sternLamp);
  }

  // Luz interna aquecida do cockpit
  const cockpitLight = new THREE.PointLight(0xffb066, 11, 5.5, 1.7);
  cockpitLight.position.set(0, 2.62, -0.75);
  group.add(cockpitLight);

  /* ------------------------------- Estado ------------------------------- */
  const state = {
    x: 0,
    z: 0,
    heading: 0,
    speed: 8.2,
    throttle: 0.5,
    steer: 0,
    heave: 0,
    vHeave: 0,
    pitch: 0,
    vPitch: 0,
    roll: 0,
    vRoll: 0,
    rpm: 1700,
    fx: 0,
    fz: 1,
    speedKn: 16,
    waveScale: 1,
  };

  const spring = (x, v, target, k, c, dt) => {
    const a = (target - x) * k - v * c;
    v += a * dt;
    x += v * dt;
    return [x, v];
  };

  function sampleBoat(ocean, time) {
    const c = Math.cos(state.heading);
    const s = Math.sin(state.heading);
    const at = (lx, lz) => [state.x + lx * c + lz * s, state.z - lx * s + lz * c];
    const [bx, bz] = at(0, 4.45);
    const [sx, sz] = at(0, -4.45);
    const [px, pz] = at(1.36, -0.5);
    const [mx, mz] = at(-1.36, -0.5);
    const hBow = ocean.sampleHeight(bx, bz, time);
    const hStern = ocean.sampleHeight(sx, sz, time);
    const hPlus = ocean.sampleHeight(px, pz, time);
    const hMinus = ocean.sampleHeight(mx, mz, time);
    return { hBow, hStern, hPlus, hMinus };
  }

  function targetPose(h, speedNorm) {
    const heave = (h.hBow + h.hStern + h.hPlus + h.hMinus) * 0.25 + 0.015;
    const pitch = -Math.atan2(h.hBow - h.hStern, 8.9) + 0.004 - speedNorm * 0.022;
    const roll = Math.atan2(h.hPlus - h.hMinus, 2.72) * 0.88;
    return { heave, pitch, roll };
  }

  function applyPose() {
    group.position.set(state.x, state.heave, state.z);
    group.rotation.set(state.pitch, state.heading, state.roll);
  }

  function reset(ocean, time, opts = {}) {
    state.x = opts.x ?? 0;
    state.z = opts.z ?? 0;
    state.heading = opts.heading ?? 0;
    state.speed = opts.speed ?? 8.2;
    state.throttle = opts.throttle ?? 0.5;
    state.steer = 0;
    state.fx = Math.sin(state.heading);
    state.fz = Math.cos(state.heading);
    state.speedKn = state.speed * 1.94384;
    state.rpm = 720 + state.throttle * 3450 + (state.speed / MAX_SPEED) * 900;

    if (ocean) {
      const h = sampleBoat(ocean, time);
      const pose = targetPose(h, state.speed / MAX_SPEED);
      state.heave = pose.heave;
      state.pitch = pose.pitch;
      state.roll = pose.roll - 0.0;
      state.vHeave = state.vPitch = state.vRoll = 0;
    }
    applyPose();
  }

  function update(dt, time, ocean, controls) {
    const throttle = clamp(controls.throttle, 0, 1);
    state.throttle = throttle;
    const targetSpeed = MAX_SPEED * Math.pow(throttle, 1.16);
    const tau = targetSpeed > state.speed ? 3.1 : 2.1;
    state.speed += (targetSpeed - state.speed) * (1 - Math.exp(-dt / tau));

    const steerTarget = clamp(controls.steer, -1, 1);
    state.steer += (steerTarget - state.steer) * (1 - Math.exp(-dt * 3.8));

    const speedAbs = Math.max(0, state.speed);
    const speedNorm = clamp(speedAbs / MAX_SPEED, 0, 1);
    const turnGain = 0.11 + 0.37 * smoothstep(1.2, 8.5, speedAbs);
    const yawRate = state.steer * turnGain * (1 - 0.16 * speedNorm);
    state.heading += yawRate * dt;

    state.fx = Math.sin(state.heading);
    state.fz = Math.cos(state.heading);
    state.x += state.fx * state.speed * dt;
    state.z += state.fz * state.speed * dt;

    // Flutuação: amostra quatro pontos do casco e resolve molas amortecidas
    const h = sampleBoat(ocean, time);
    const tp = targetPose(h, speedNorm);
    const bank = -state.steer * speedNorm * 0.17;
    // Subida/descida do casco varia com o ângulo de ataque das ondas
    const chopPitch = Math.sin(time * 1.9 + state.x * 0.04) * 0.006 * speedNorm * (0.4 + state.waveScale * 0.25);

    [state.heave, state.vHeave] = spring(state.heave, state.vHeave, tp.heave, 13.0, 5.0, dt);
    [state.pitch, state.vPitch] = spring(state.pitch, state.vPitch, tp.pitch + chopPitch, 8.5, 3.3, dt);
    [state.roll, state.vRoll] = spring(state.roll, state.vRoll, tp.roll + bank, 4.4, 2.0, dt);

    state.speedKn = speedAbs * 1.94384;
    state.rpm = 720 + throttle * 3450 + speedNorm * 900 + Math.sin(time * 23.0) * 22 * throttle;

    applyPose();
  }

  reset(null);

  return {
    group,
    state,
    windshield,
    cockpitLight,
    update,
    reset,
    maxSpeed: MAX_SPEED,
  };
}
