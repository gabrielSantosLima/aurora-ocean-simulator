import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { sampleHeight } from './ocean.js';

const Z_STERN = -6.1;
const Z_BOW = 6.7;
const LEN = Z_BOW - Z_STERN;
const MAX_SPEED = 13.6; // m/s (~26.4 knots)

const Y_AXIS = new THREE.Vector3(0, 1, 0);
const clamp = THREE.MathUtils.clamp;
const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const lerp = THREE.MathUtils.lerp;

/* ------------------------------------------------------------------ */
/*  Hull                                                               */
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

/** Side profile (+X side) at a station: from the keel to the sheer. */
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
  // The lower part is hidden behind the stern platform; we clip the
  // polygon at y = 0.2 so a dark wedge does not show under the platform.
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
  const teakMaps = teak.userData || {};
  const mat = new THREE.MeshStandardMaterial({
    map: teak,
    normalMap: teakMaps.normalMap || null,
    roughnessMap: teakMaps.roughnessMap || null,
    normalScale: new THREE.Vector2(0.9, 0.9),
    roughness: 1.0,
    metalness: 0.0,
    envMapIntensity: 0.45,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.name = 'TeakDeck';
  return mesh;
}

/* ------------------------------------------------------------------ */
/*  Helper builders                                                   */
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

function roundedRectPath(w, h, r) {
  const s = roundedRectShape(w, h, r);
  const p = new THREE.Path(s.getPoints(10));
  return p;
}

/** Rectangular frame with a rounded-rectangle hole, used around windows. */
function roundedRectFrameShape(w, h, r, thickness) {
  const outer = roundedRectShape(w + thickness * 2, h + thickness * 2, r + thickness);
  outer.holes.push(roundedRectPath(w, h, r));
  return outer;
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

function canvasTexture(width, height, draw) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  draw(ctx, width, height);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

/* ------------------------------------------------------------------ */
/*  Boat                                                               */
/* ------------------------------------------------------------------ */

/**
 * Collapses static sub-meshes that share a material into one BufferGeometry each.
 * The baked transforms and materials are identical to the originals, so the
 * rendered result does not change, while the yacht drops from ~300 draw calls to
 * ~40 in every pass (main, shadow map, reflection and bokeh depth).
 * Meshes that are animated at runtime are flagged `userData.noMerge` and skipped.
 */
function mergeStaticMeshes(root) {
  root.updateMatrixWorld(true);
  const rootInv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const rel = new THREE.Matrix4();
  const buckets = new Map();

  root.traverse((o) => {
    if (!o.isMesh || o.isInstancedMesh) return;
    if (Array.isArray(o.material) || !o.material || o.material.isShaderMaterial) return;
    for (let p = o.parent; p && p !== root; p = p.parent) if (p.userData.noMerge) return;
    const g = o.geometry;
    if (!g || !g.attributes.position) return;
    if (g.morphAttributes && Object.keys(g.morphAttributes).length) return;
    const attrKey = Object.keys(g.attributes)
      .sort()
      .map((k) => `${k}:${g.attributes[k].itemSize}:${g.attributes[k].normalized ? 1 : 0}`)
      .join(',');
    const key = `${o.material.uuid}|c${o.castShadow ? 1 : 0}|r${o.receiveShadow ? 1 : 0}|o${o.renderOrder}|i${g.index ? 1 : 0}|${attrKey}`;
    let b = buckets.get(key);
    if (!b) {
      b = {
        material: o.material,
        castShadow: o.castShadow,
        receiveShadow: o.receiveShadow,
        renderOrder: o.renderOrder,
        meshes: [],
        geoms: [],
      };
      buckets.set(key, b);
    }
    rel.multiplyMatrices(rootInv, o.matrixWorld);
    const clone = g.clone();
    clone.applyMatrix4(rel);
    if (rel.determinant() < 0) {
      // Mirrored instance: flip the triangle winding so faces still point outward
      if (clone.index) {
        const idx = clone.index.array;
        for (let i = 0; i < idx.length; i += 3) {
          const t = idx[i];
          idx[i] = idx[i + 2];
          idx[i + 2] = t;
        }
        clone.index.needsUpdate = true;
      } else {
        for (const name of Object.keys(clone.attributes)) {
          const a = clone.attributes[name];
          const n = a.itemSize;
          for (let i = 0; i < a.count; i += 3) {
            for (let c = 0; c < n; c++) {
              const o1 = (i + 1) * n + c;
              const o2 = (i + 2) * n + c;
              const t = a.array[o1];
              a.array[o1] = a.array[o2];
              a.array[o2] = t;
            }
          }
        }
      }
    }
    b.meshes.push(o);
    b.geoms.push(clone);
  });

  let mergedCount = 0;
  for (const b of buckets.values()) {
    if (b.geoms.length < 2) {
      for (const g of b.geoms) g.dispose();
      continue;
    }
    const geo = mergeGeometries(b.geoms, false);
    for (const g of b.geoms) g.dispose();
    if (!geo) continue; // incompatible attributes: keep the originals untouched
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, b.material);
    mesh.castShadow = b.castShadow;
    mesh.receiveShadow = b.receiveShadow;
    mesh.renderOrder = b.renderOrder;
    mesh.name = `Merged:${b.material.name || b.material.type}`;
    for (const m of b.meshes) m.parent.remove(m);
    root.add(mesh);
    mergedCount++;
  }
  return mergedCount;
}

export function createBoat({ teak, nameTexture, gelcoat, fabric }) {
  const group = new THREE.Group();
  group.name = 'Aurora';
  group.rotation.order = 'YXZ';

  /* ----------------------------- Materials ----------------------------- */
  const gelN = gelcoat?.normalMap || null;
  const gelR = gelcoat?.roughnessMap || null;
  if (gelN) gelN.repeat.set(2.4, 2.4);
  if (gelR) gelR.repeat.set(1.6, 1.6);
  const fabN = fabric?.normalMap || null;
  const fabR = fabric?.roughnessMap || null;
  if (fabN) fabN.repeat.set(2.2, 2.2);
  if (fabR) fabR.repeat.set(1.5, 1.5);

  const white = new THREE.MeshPhysicalMaterial({
    color: 0xf1eee7,
    roughness: 0.36,
    normalMap: gelN,
    normalScale: new THREE.Vector2(0.18, 0.18),
    roughnessMap: gelR,
    clearcoat: 1.0,
    clearcoatRoughness: 0.07,
    clearcoatNormalMap: gelN,
    clearcoatNormalScale: new THREE.Vector2(0.2, 0.2),
    envMapIntensity: 0.95,
  });
  const whiteTrim = new THREE.MeshPhysicalMaterial({
    color: 0xe9e6df,
    roughness: 0.42,
    normalMap: gelN,
    normalScale: new THREE.Vector2(0.12, 0.12),
    roughnessMap: gelR,
    clearcoat: 0.8,
    clearcoatRoughness: 0.12,
    clearcoatNormalMap: gelN,
    clearcoatNormalScale: new THREE.Vector2(0.16, 0.16),
    envMapIntensity: 0.8,
  });
  const navy = new THREE.MeshPhysicalMaterial({
    color: 0x08192b,
    roughness: 0.34,
    normalMap: gelN,
    normalScale: new THREE.Vector2(0.12, 0.12),
    roughnessMap: gelR,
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
    color: 0x0c1a26,
    roughness: 0.04,
    metalness: 0.55,
    clearcoat: 1.0,
    clearcoatRoughness: 0.03,
    envMapIntensity: 2.0,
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
    roughness: 1.0,
    normalMap: fabN,
    normalScale: new THREE.Vector2(0.5, 0.5),
    roughnessMap: fabR,
    metalness: 0.0,
    sheen: 0.55,
    sheenColor: new THREE.Color(0xfff1dc),
    sheenRoughness: 0.7,
    envMapIntensity: 0.35,
  });
  const cushionNavy = new THREE.MeshPhysicalMaterial({
    color: 0x183951,
    roughness: 1.0,
    normalMap: fabN,
    normalScale: new THREE.Vector2(0.5, 0.5),
    roughnessMap: fabR,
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
  const orange = new THREE.MeshPhysicalMaterial({
    color: 0xff6220,
    roughness: 0.42,
    metalness: 0.0,
    clearcoat: 0.55,
    clearcoatRoughness: 0.25,
    envMapIntensity: 0.6,
  });
  const bronze = new THREE.MeshStandardMaterial({
    color: 0xb48b4c,
    roughness: 0.3,
    metalness: 0.9,
    envMapIntensity: 1.0,
  });
  const strapMat = new THREE.MeshStandardMaterial({
    color: 0x1c2b36,
    roughness: 0.86,
    metalness: 0.0,
  });
  const ropeMat = new THREE.MeshStandardMaterial({
    color: 0xd8c8ad,
    roughness: 0.95,
    metalness: 0.0,
  });
  const emissiveTeal = new THREE.MeshStandardMaterial({
    color: 0x06242a,
    emissive: new THREE.Color(0x49e6f2),
    emissiveIntensity: 2.4,
    roughness: 0.4,
  });
  const screenMat = new THREE.MeshStandardMaterial({
    color: 0x06131f,
    emissive: new THREE.Color(0x2fb9da),
    emissiveIntensity: 1.5,
    roughness: 0.22,
  });
  const screenAmber = new THREE.MeshStandardMaterial({
    color: 0x1d1204,
    emissive: new THREE.Color(0xffb15c),
    emissiveIntensity: 1.5,
    roughness: 0.25,
  });

  // ------------------------------------------------------------------
  //  Small canvas decals: hull name, engine badges and stern ensign
  // ------------------------------------------------------------------
  const sideNameTexture = canvasTexture(512, 128, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#0c1d30';
    ctx.font = '600 88px "Cormorant Garamond", Georgia, serif';
    if ('letterSpacing' in ctx) ctx.letterSpacing = '12px';
    ctx.fillText('AURORA', w / 2 + 6, h / 2 + 4);
  });

  const badgeTexture = canvasTexture(256, 96, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#e8e2d6';
    ctx.font = '700 46px "Manrope", "Segoe UI", sans-serif';
    ctx.fillText('350', w / 2, 40);
    ctx.fillStyle = '#c9a163';
    ctx.font = '700 17px "Manrope", "Segoe UI", sans-serif';
    if ('letterSpacing' in ctx) ctx.letterSpacing = '5px';
    ctx.fillText('AURORA', w / 2 + 2, 76);
  });

  const drawFlag = (ctx, w, h) => {
    ctx.fillStyle = '#0d2238';
    ctx.fillRect(0, 0, w, h);
    // Champagne stripe and emblem
    ctx.strokeStyle = '#c9a163';
    ctx.lineWidth = 10;
    ctx.beginPath();
    ctx.moveTo(0, h * 0.72);
    ctx.bezierCurveTo(w * 0.3, h * 0.56, w * 0.62, h * 0.82, w, h * 0.6);
    ctx.stroke();
    ctx.fillStyle = '#ffb45a';
    ctx.beginPath();
    ctx.arc(w * 0.68, h * 0.32, 20, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#e8e2d6';
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.moveTo(0, h * 0.86);
    ctx.bezierCurveTo(w * 0.3, h * 0.72, w * 0.62, h * 0.94, w, h * 0.78);
    ctx.stroke();
    ctx.fillStyle = '#f2ebdd';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.font = '600 34px "Cormorant Garamond", Georgia, serif';
    if ('letterSpacing' in ctx) ctx.letterSpacing = '4px';
    ctx.fillText('AURORA', 18, h * 0.32);
  };
  const flagTexture = canvasTexture(256, 160, drawFlag);
  // Mirrored copy for the reverse side so the ensign text never reads backwards
  const flagTextureBack = canvasTexture(256, 160, (ctx, w, h) => {
    ctx.translate(w, 0);
    ctx.scale(-1, 1);
    drawFlag(ctx, w, h);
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

  const teakMaps = teak.userData || {};
  const teakMat = new THREE.MeshStandardMaterial({
    map: teak,
    normalMap: teakMaps.normalMap || null,
    roughnessMap: teakMaps.roughnessMap || null,
    normalScale: new THREE.Vector2(0.9, 0.9),
    roughness: 1.0,
    metalness: 0.0,
    envMapIntensity: 0.45,
  });

  /* ------------------------------- Hull ------------------------------- */
  add(buildHullGeometry(white, navy, stripe));
  add(buildTransomGeometry(white), { cast: false });

  // Teak sole
  add(buildDeckGeometry(teak), { cast: false });

  // Hull edge (gunwale) and rub strake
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

  // Hull windows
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

  /* --------------------------- Stern platform --------------------------- */
  rbox(3.02, 0.1, 1.1, teakMat, 0, 0.3, -6.7, { r: 0.07, cast: false });
  rbox(2.75, 0.07, 0.95, dark, 0, 0.24, -6.68, { r: 0.05, cast: false });

  // Stainless steel boarding ladder
  {
    const x0 = -1.02;
    const z0 = -6.98;
    const yBase = 0.35;
    add(cylinderBetween(new THREE.Vector3(x0 - 0.17, yBase, z0), new THREE.Vector3(x0 - 0.17, yBase + 0.46, z0), 0.018, steel, 8));
    add(cylinderBetween(new THREE.Vector3(x0 + 0.17, yBase, z0), new THREE.Vector3(x0 + 0.17, yBase + 0.46, z0), 0.018, steel, 8));
    add(cylinderBetween(new THREE.Vector3(x0 - 0.17, yBase + 0.46, z0), new THREE.Vector3(x0 + 0.17, yBase + 0.46, z0), 0.018, steel, 8));
    add(rbox(0.46, 0.035, 0.16, steel, x0, yBase + 0.015, z0 + 0.03, { r: 0.015, seg: 2 }));
  }

  // Boat name on the stern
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

  /* ------------------------------ Propulsion ------------------------------ */
  for (const side of [-1, 1]) {
    const x = side * 1.24;
    // mount / bracket
    rbox(0.42, 0.46, 0.26, dark, x, 0.72, -6.2, { r: 0.06 });
    // leg
    rbox(0.38, 0.95, 0.44, darkMetal, x, 0.24, -6.62, { r: 0.08, seg: 3 });
    // gearbox
    rbox(0.22, 0.64, 0.46, dark, x, -0.46, -6.66, { r: 0.07, seg: 3 });
    rbox(0.34, 0.035, 0.6, darkMetal, x, -0.25, -6.64, { r: 0.015, seg: 2 });
    rbox(0.05, 0.28, 0.38, dark, x, -0.74, -6.74, { r: 0.02, seg: 2 });

    // cowling
    rbox(0.58, 0.8, 0.86, engineBlack, x, 1.12, -6.62, { r: 0.22, seg: 6 });
    rbox(0.585, 0.06, 0.865, stripe, x, 0.81, -6.62, { r: 0.028, seg: 3 });
    // rear cowling panel
    rbox(0.36, 0.32, 0.035, darkMetal, x, 1.16, -7.055, { r: 0.016, seg: 2 });
    rbox(0.26, 0.035, 0.04, stripe, x, 1.3, -7.06, { r: 0.015, seg: 2 });
    rbox(0.2, 0.04, 0.04, stripe, x, 1.04, -7.06, { r: 0.015, seg: 2 });
  }

  /* ------------------------------ Furnishings ------------------------------ */
  // Stern bench
  const floorStern = deckYAtZ(-5.55) - 0.028;
  rbox(2.14, 0.28, 0.52, whiteTrim, 0, floorStern + 0.14, -5.55, { r: 0.05 });
  rbox(2.18, 0.14, 0.6, cushion, 0, floorStern + 0.35, -5.53, { r: 0.065 });
  rbox(2.18, 0.42, 0.16, cushion, 0, floorStern + 0.66, -5.86, { r: 0.07, rx: -0.12 });
  // Decorative pillows
  rbox(0.42, 0.34, 0.14, cushionNavy, -0.68, floorStern + 0.6, -5.7, { r: 0.065, rx: -0.22, ry: 0.18 });
  rbox(0.42, 0.34, 0.14, cushionNavy, 0.68, floorStern + 0.6, -5.7, { r: 0.065, rx: -0.22, ry: -0.18 });

  // Cockpit side benches
  for (const side of [-1, 1]) {
    const x = side * 1.38;
    rbox(0.46, 0.28, 2.0, whiteTrim, x, 1.115, -4.35, { r: 0.045 });
    rbox(0.47, 0.13, 2.0, cushion, x, 1.312, -4.35, { r: 0.06 });
    rbox(0.15, 0.4, 2.0, cushion, side * 1.585, 1.56, -4.35, { r: 0.065, rz: -side * 0.12 });
  }

  // Teak table
  const pedestal = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.08, 0.56, 16), darkMetal);
  pedestal.position.set(0, 1.25, -4.1);
  add(pedestal);
  rbox(0.98, 0.055, 0.6, teakMat, 0, 1.55, -4.1, { r: 0.05, cast: false });

  // Helm console and dash
  rbox(1.86, 0.5, 0.5, white, 0, 1.5, 1.28, { r: 0.06 });
  rbox(1.76, 0.06, 0.5, dark, 0, 1.765, 1.2, { r: 0.025, rx: -0.18 });
  // Steering wheel
  const wheel = new THREE.Mesh(new THREE.TorusGeometry(0.19, 0.023, 10, 30), dark);
  wheel.position.set(-0.45, 1.93, 1.08);
  wheel.rotation.x = -0.38;
  add(wheel);
  add(cylinderBetween(new THREE.Vector3(-0.45, 1.86, 1.15), new THREE.Vector3(-0.45, 1.79, 1.26), 0.035, darkMetal, 10));

  // Helm seats
  for (const side of [-1, 1]) {
    const x = side * 0.52;
    const base = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, 0.5, 16), darkMetal);
    base.position.set(x, 1.34, -1.15);
    add(base);
    rbox(0.62, 0.14, 0.6, cushion, x, 1.65, -1.15, { r: 0.065 });
    rbox(0.6, 0.58, 0.14, cushion, x, 1.99, -1.46, { r: 0.065, rx: -0.14 });
    rbox(0.66, 0.08, 0.62, whiteTrim, x, 1.565, -1.15, { r: 0.035 });
  }

  // Bow sun pad
  const padZ = 3.65;
  const padY = deckYAtZ(padZ) - 0.028 + 0.085;
  rbox(1.34, 0.13, 1.95, cushion, 0, padY, padZ, { r: 0.065 });
  rbox(0.56, 0.12, 0.5, cushionNavy, 0.24, padY + 0.12, padZ - 0.45, { r: 0.06, ry: 0.14 });
  rbox(1.34, 0.1, 0.9, whiteTrim, 0, padY - 0.1, padZ, { r: 0.035, cast: false });
  // Side bolsters near the bow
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

  /* ------------------------------ Superstructure ------------------------------ */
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

  // Side windows (two panels per side)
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

  // Panoramic windshield (curved across 3 sections)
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

  // Windshield pillars and crossbars
  for (const side of [-1, 1]) {
    add(
      cylinderBetween(new THREE.Vector3(side * 1.045, 2.03, 2.5), new THREE.Vector3(side * 0.955, 2.885, 1.95), 0.043, white, 10)
    );
  }
  add(cylinderBetween(new THREE.Vector3(0, 2.06, 2.61), new THREE.Vector3(0, 2.86, 2.015), 0.027, dark, 8));
  // Curved lower crossbar
  {
    const c = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-1.02, 2.05, 2.5),
      new THREE.Vector3(0, 2.05, 2.615),
      new THREE.Vector3(1.02, 2.05, 2.5),
    ]);
    add(new THREE.Mesh(new THREE.TubeGeometry(c, 24, 0.032, 8, false), white));
  }
  // Upper crossbar
  {
    const c = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.95, 2.865, 1.955),
      new THREE.Vector3(0, 2.865, 2.02),
      new THREE.Vector3(0.95, 2.865, 1.955),
    ]);
    add(new THREE.Mesh(new THREE.TubeGeometry(c, 24, 0.04, 8, false), white));
  }

  // Lower front panel
  rbox(2.06, 1.1, 0.12, white, 0, 1.54, 2.43, { r: 0.05 });
  // Louvered engine-room vent under the windshield (framed and slatted, not a black hole)
  rbox(1.08, 0.26, 0.04, dark, 0, 1.46, 2.5, { r: 0.05, seg: 3, cast: false });
  rbox(1.17, 0.028, 0.06, steel, 0, 1.592, 2.505, { r: 0.012, seg: 2, cast: false });
  rbox(1.17, 0.028, 0.06, steel, 0, 1.328, 2.505, { r: 0.012, seg: 2, cast: false });
  for (const side of [-1, 1]) {
    rbox(0.028, 0.26, 0.06, steel, side * 0.57, 1.46, 2.505, { r: 0.012, seg: 2, cast: false });
  }
  for (const y of [1.392, 1.448, 1.504]) {
    rbox(1.0, 0.018, 0.055, darkMetal, 0, y, 2.526, { r: 0.009, seg: 2, cast: false });
  }

  // Hardtop
  rbox(2.24, 0.13, 4.9, white, 0, 2.955, -0.45, { r: 0.06, seg: 5 });
  rbox(1.86, 0.028, 3.85, dark, 0, 2.878, -0.55, { r: 0.012, cast: false });
  // Cockpit indirect lighting
  rbox(1.3, 0.028, 0.07, emissiveWarm, 0, 2.862, -0.85, { r: 0.012, cast: false, receive: false });
  rbox(0.5, 0.028, 0.07, emissiveWarm, 0, 2.862, -2.2, { r: 0.012, cast: false, receive: false });

  // Rear hardtop pillars
  for (const side of [-1, 1]) {
    rbox(0.1, 1.96, 0.18, white, side * 0.985, 1.93, -2.24, { r: 0.045, rx: -0.05 });
  }

  // Radar arch
  for (const side of [-1, 1]) {
    rbox(0.095, 0.74, 0.32, white, side * 0.72, 3.3, -1.22, { r: 0.045, rx: -0.17, rz: side * 0.05 });
  }
  rbox(1.84, 0.15, 0.36, white, 0, 3.64, -1.33, { r: 0.07, rx: -0.07 });
  rbox(1.5, 0.02, 0.3, stripe, 0, 3.723, -1.34, { r: 0.009, rx: -0.07, cast: false });
  // Radome (dome, trim and cap rotate together)
  const radarDome = new THREE.Group();
  radarDome.position.set(0, 3.95, -1.37);
  group.add(radarDome);
  {
    const radome = new THREE.Mesh(new THREE.SphereGeometry(0.275, 28, 18), white);
    radome.scale.set(1, 0.8, 1);
    radome.castShadow = true;
    radome.receiveShadow = true;
    radarDome.add(radome);
    // Small marker so the rotation is visible
    const marker = new THREE.Mesh(new RoundedBoxGeometry(0.11, 0.045, 0.045, 3, 0.02), dark);
    marker.position.set(0, 0.085, 0.235);
    marker.castShadow = true;
    radarDome.add(marker);
    const base = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.19, 0.12, 24), darkMetal);
    base.position.set(0, 3.77, -1.37);
    add(base);
  }
  // Antennas and masthead light
  add(cylinderBetween(new THREE.Vector3(0.68, 3.72, -1.42), new THREE.Vector3(0.68, 4.78, -1.42), 0.022, steel, 8));
  add(cylinderBetween(new THREE.Vector3(-0.62, 3.72, -1.42), new THREE.Vector3(-0.62, 4.46, -1.42), 0.018, white, 8));
  {
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.042, 12, 10), emissiveWhite);
    lamp.position.set(0.68, 4.8, -1.42);
    group.add(lamp);
  }

  /* ------------------------------ Bow rail ------------------------------ */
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

  // Navigation lights
  {
    const red = new THREE.Mesh(new THREE.SphereGeometry(0.03, 10, 8), emissiveRed);
    red.position.set(0.085, station(0.96).deck + 0.15, 6.45);
    group.add(red);
    const green = new THREE.Mesh(new THREE.SphereGeometry(0.03, 10, 8), emissiveGreen);
    green.position.set(-0.085, station(0.96).deck + 0.15, 6.45);
    group.add(green);
    add(rbox(0.24, 0.035, 0.07, steel, 0, station(0.96).deck + 0.12, 6.44, { r: 0.016, seg: 2 }));

    // Stern light pole
    add(cylinderBetween(new THREE.Vector3(1.42, 1.75, -5.95), new THREE.Vector3(1.42, 2.42, -5.98), 0.017, steel, 8));
    const sternLamp = new THREE.Mesh(new THREE.SphereGeometry(0.04, 12, 10), emissiveWhite);
    sternLamp.position.set(1.42, 2.44, -5.98);
    group.add(sternLamp);
  }

  // Warm cockpit interior light
  const cockpitLight = new THREE.PointLight(0xffb066, 11, 5.5, 1.7);
  cockpitLight.position.set(0, 2.62, -0.75);
  group.add(cockpitLight);

  /* ------------------------------- Realism details ------------------------------- */
  // Extra fittings that give the yacht scale and life: hull graphics, cleats,
  // anchor and windlass, roof rails, sunroof, downlights, wipers, searchlight,
  // horn, life ring, stern ensign, propellers, trim tabs and helm electronics.

  let throttleLever = null;
  const propellers = [];

  const addDecal = (tex, w, h, x, y, z, ry = 0, opts = {}) => {
    const mat = new THREE.MeshStandardMaterial({
      map: tex,
      transparent: true,
      depthWrite: false,
      roughness: 0.5,
      metalness: 0.0,
      envMapIntensity: 0.35,
      opacity: opts.opacity ?? 1,
      side: opts.doubleSide ? THREE.DoubleSide : THREE.FrontSide,
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
    mesh.position.set(x, y, z);
    mesh.rotation.y = ry;
    if (opts.rx) mesh.rotation.x = opts.rx;
    mesh.renderOrder = 2;
    group.add(mesh);
    return mesh;
  };

  function addCleat(x, y, z, ry = 0, s = 1) {
    const g = new THREE.Group();
    const bar = new THREE.Mesh(new RoundedBoxGeometry(0.36 * s, 0.048 * s, 0.075 * s, 3, 0.022 * s), steel);
    bar.position.y = 0.075 * s;
    g.add(bar);
    for (const dx of [-0.11, 0.11]) {
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.035 * s, 0.048 * s, 0.08 * s, 10), steel);
      post.position.set(dx * s, 0.035 * s, 0);
      g.add(post);
    }
    g.position.set(x, y, z);
    g.rotation.y = ry;
    g.traverse((o) => {
      if (o.isMesh) {
        o.castShadow = true;
        o.receiveShadow = true;
      }
    });
    group.add(g);
    return g;
  }

  function addTube(points, radius, material, segments = 40, closed = false) {
    const curve = new THREE.CatmullRomCurve3(points, closed, 'centripetal');
    const mesh = new THREE.Mesh(new THREE.TubeGeometry(curve, segments, radius, 8, closed), material);
    add(mesh, { cast: true, receive: false });
    return mesh;
  }

  // ---- Hull graphics: side name, pinstripe and vents ----
  for (const side of [-1, 1]) {
    {
      // The side name is a strip bent along the hull stations (instead of a flat
      // plane) so the whole word stays on the curved topsides and is never clipped
      // by the hull bulge towards the stern.
      const zc = 2.25;
      const w = 0.95;
      const h = 0.24;
      const y = 0.86;
      const segs = 12;
      const pos = [];
      const uvs = [];
      const idx = [];
      for (let i = 0; i <= segs; i++) {
        const t = i / segs;
        const z = zc - w / 2 + w * t;
        const st = station((z - Z_STERN) / LEN);
        const f = clamp((y - (st.chine + 0.12)) / (st.deck - 0.18 - (st.chine + 0.12)), 0, 1);
        const x = lerp(0.985 * st.beam, st.beam, f) + 0.012;
        pos.push(side * x, y - h / 2, z, side * x, y + h / 2, z);
        const u = side > 0 ? 1 - t : t;
        uvs.push(u, 0, u, 1);
        if (i < segs) {
          const a = i * 2;
          idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
        }
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
      geo.setIndex(idx);
      geo.computeVertexNormals();
      const mat = new THREE.MeshStandardMaterial({
        map: sideNameTexture,
        transparent: true,
        depthWrite: false,
        roughness: 0.5,
        metalness: 0.0,
        envMapIntensity: 0.35,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.renderOrder = 2;
      mesh.userData.noMerge = true;
      group.add(mesh);
    }

    const pinPts = curveSide((t, st) => {
      const y = st.deck - 0.47;
      const f = clamp((y - (st.chine + 0.12)) / (st.deck - 0.18 - (st.chine + 0.12)), 0, 1);
      const x = lerp(0.985 * st.beam, st.beam, f) + 0.007;
      return new THREE.Vector3(side * x, y, st.z);
    });
    add(new THREE.Mesh(new THREE.TubeGeometry(pinPts, 100, 0.011, 6, false), navy), { cast: false });

    // Engine-bay vents sit on the aft quarter, well away from the bow name decal
    for (const z of [-4.86, -4.58, -4.3]) {
      const st = station((z - Z_STERN) / LEN);
      const y = 0.82;
      const f = clamp((y - (st.chine + 0.12)) / (st.deck - 0.18 - (st.chine + 0.12)), 0, 1);
      const x = lerp(0.985 * st.beam, st.beam, f) + 0.012;
      rbox(0.022, 0.052, 0.2, dark, side * x, y, z, { r: 0.022, seg: 2, cast: false });
    }
  }

  // ---- Cleats ----
  for (const side of [-1, 1]) {
    const stBow = station((5.55 - Z_STERN) / LEN);
    addCleat(side * (stBow.beam - 0.26), stBow.deck - 0.025, 5.55, 0, 0.85);

    const zMid = 0.2;
    const stMid = station((zMid - Z_STERN) / LEN);
    addCleat(side * (stMid.beam - 0.2), stMid.deck - 0.012, zMid, 0, 0.95);

    addCleat(side * 1.38, station(0.03).deck - 0.01, -5.82, Math.PI / 2, 0.95);
  }

  // ---- Bow roller, windlass and anchor ----
  {
    const yDeck = deckYAtZ(6.2) - 0.028;
    rbox(0.18, 0.055, 0.72, steel, 0, yDeck + 0.035, 6.42, { r: 0.025, seg: 3 });
    const roller = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.14, 16), dark);
    roller.rotation.z = Math.PI / 2;
    roller.position.set(0, yDeck + 0.09, 6.72);
    add(roller);

    // Windlass body and gypsy
    const wBase = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.13, 0.1, 20), darkMetal);
    wBase.position.set(0, deckYAtZ(5.82) + 0.03, 5.82);
    add(wBase);
    const gypsy = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.085, 0.14, 20), steel);
    gypsy.position.set(0, deckYAtZ(5.82) + 0.15, 5.82);
    add(gypsy);
    const gypsyCap = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.06, 0.05, 16), dark);
    gypsyCap.position.set(0, deckYAtZ(5.82) + 0.245, 5.82);
    add(gypsyCap);

    // Chain running from windlass to the roller
    for (let i = 0; i < 10; i++) {
      const z = 5.96 + i * 0.068;
      const y = yDeck + 0.075 - i * 0.004 + Math.sin(i * 1.7) * 0.012;
      const link = new THREE.Mesh(new RoundedBoxGeometry(0.035, 0.028, 0.055, 2, 0.012), steel);
      link.position.set((i % 2 ? 1 : -1) * 0.016, y, z);
      link.rotation.y = (i % 2) * Math.PI * 0.5;
      add(link, { cast: false, receive: false });
    }

    // Anchor shank and flukes hanging off the bow roller
    const shank = rbox(0.065, 0.05, 0.72, steel, 0, yDeck + 0.03, 6.9, { r: 0.025, seg: 3, rx: 0.28 });
    shank.castShadow = true;
    rbox(0.34, 0.055, 0.3, steel, 0, yDeck - 0.075, 7.2, { r: 0.06, seg: 4, rx: 0.28 });
    for (const side of [-1, 1]) {
      rbox(0.075, 0.3, 0.06, steel, side * 0.17, yDeck - 0.055, 7.12, { r: 0.03, seg: 3, rx: 0.28, rz: side * 0.55 });
    }
  }

  // ---- Foredeck hatch, sun-pad straps and extra cushions ----
  {
    const hz = 5.15;
    const hy = deckYAtZ(hz) - 0.028;
    rbox(0.74, 0.022, 0.62, steel, 0, hy + 0.018, hz, { r: 0.03, seg: 3, cast: false });
    rbox(0.62, 0.028, 0.5, glassDark, 0, hy + 0.03, hz, { r: 0.04, seg: 3, cast: false });
    rbox(0.16, 0.03, 0.03, stripe, 0, hy + 0.047, hz - 0.19, { r: 0.012, seg: 2, cast: false });

    for (const zOff of [-0.28, 0.42]) {
      rbox(1.36, 0.018, 0.05, strapMat, 0, padY + 0.068, padZ + zOff, { r: 0.01, seg: 2, cast: false, receive: false });
    }
    rbox(0.46, 0.12, 0.34, cushionNavy, -0.3, padY + 0.125, padZ + 0.62, { r: 0.06, rx: -0.27, ry: 0.12 });
    rbox(0.4, 0.11, 0.3, cushionNavy, 0.32, padY + 0.12, padZ + 0.64, { r: 0.06, rx: -0.24, ry: -0.1 });
  }

  // ---- Hardtop roof: sunroof, rails, downlights, wipers, searchlight, horns ----
  rbox(1.24, 0.022, 1.34, whiteTrim, 0, 3.024, 0.32, { r: 0.028, seg: 3, cast: false });
  rbox(1.08, 0.032, 1.18, glassDark, 0, 3.038, 0.32, { r: 0.04, seg: 3, cast: false });
  rbox(0.055, 0.02, 1.0, dark, 0, 3.058, 0.32, { r: 0.008, seg: 2, cast: false });

  for (const side of [-1, 1]) {
    addTube(
      [
        new THREE.Vector3(side * 1.05, 3.1, -2.5),
        new THREE.Vector3(side * 1.07, 3.12, -1.35),
        new THREE.Vector3(side * 1.07, 3.12, -0.05),
        new THREE.Vector3(side * 1.035, 3.1, 1.18),
      ],
      0.022,
      steel,
      36
    );
    for (const z of [-2.38, -0.95, 0.5, 1.12]) {
      add(cylinderBetween(new THREE.Vector3(side * 1.05, 3.018, z), new THREE.Vector3(side * 1.05, 3.1, z), 0.017, steel, 8));
    }
  }

  // Recessed LED downlights under the hardtop
  for (const side of [-1, 1]) {
    for (const z of [-0.2, -1.25, -2.2]) {
      const bezel = new THREE.Mesh(new THREE.CylinderGeometry(0.062, 0.062, 0.018, 18), dark);
      bezel.position.set(side * 0.57, 2.853, z);
      add(bezel, { cast: false, receive: false });
      const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.043, 0.043, 0.02, 16), emissiveWarm);
      lens.position.set(side * 0.57, 2.847, z);
      add(lens, { cast: false, receive: false });
    }
  }

  // Windshield wipers: each arm and blade lives in a group pivoting at its base
  const wiperPivots = [];
  function addWiper(px, py, pz, ex, ey, ez, bx1, by1, bz1, bx2, by2, bz2) {
    const g = new THREE.Group();
    g.position.set(px, py, pz);
    const arm = cylinderBetween(new THREE.Vector3(0, 0, 0), new THREE.Vector3(ex - px, ey - py, ez - pz), 0.011, dark, 8);
    arm.castShadow = true;
    g.add(arm);
    const blade = cylinderBetween(
      new THREE.Vector3(bx1 - px, by1 - py, bz1 - pz),
      new THREE.Vector3(bx2 - px, by2 - py, bz2 - pz),
      0.016,
      dark,
      8
    );
    blade.castShadow = true;
    g.add(blade);
    group.add(g);
    wiperPivots.push(g);
  }
  addWiper(-0.52, 2.06, 2.53, -0.26, 2.46, 2.275, -0.03, 2.43, 2.335, -0.47, 2.57, 2.215);
  addWiper(0.42, 2.06, 2.53, 0.56, 2.46, 2.285, 0.76, 2.43, 2.345, 0.36, 2.57, 2.225);

  // Searchlight at the front of the roof
  {
    const base = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.1, 0.06, 20), darkMetal);
    base.position.set(0, 3.05, 1.26);
    add(base);
    add(cylinderBetween(new THREE.Vector3(0, 3.07, 1.26), new THREE.Vector3(0, 3.17, 1.28), 0.036, steel, 10));
    const housing = new THREE.Mesh(new THREE.SphereGeometry(0.135, 20, 14), steel);
    housing.scale.set(1, 1, 1.25);
    housing.position.set(0, 3.26, 1.31);
    add(housing);
    const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.086, 0.086, 0.026, 20), emissiveWhite);
    lens.rotation.x = Math.PI / 2;
    lens.position.set(0, 3.26, 1.482);
    add(lens, { cast: false, receive: false });
  }

  // Twin chrome horns
  for (const side of [-1, 1]) {
    rbox(0.085, 0.055, 0.13, steel, side * 0.34, 3.065, 1.32, { r: 0.022, seg: 3 });
    const horn = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.078, 0.42, 16, 1, true), steel);
    horn.material = steel;
    horn.rotation.x = -Math.PI / 2;
    horn.rotation.z = side * 0.06;
    horn.position.set(side * 0.34, 3.13, 1.5);
    add(horn);
  }

  // Window trims and cabin vents
  for (const side of [-1, 1]) {
    for (const { w, zc } of [
      { w: 1.3, zc: -1.22 },
      { w: 1.3, zc: 0.18 },
    ]) {
      const frameGeo = new THREE.ShapeGeometry(roundedRectFrameShape(w, 0.6, 0.13, 0.034), 10);
      const frame = new THREE.Mesh(frameGeo, stripe);
      frame.rotation.y = (side * Math.PI) / 2;
      frame.position.set(side * 1.054, 2.425, zc);
      frame.castShadow = false;
      group.add(frame);
    }
  }

  // Radar arch refinements: equator trim, top puck and GPS dome
  {
    const trim = new THREE.Mesh(new THREE.TorusGeometry(0.27, 0.012, 8, 40), stripe);
    trim.rotation.x = Math.PI / 2;
    trim.position.set(0, 0, 0);
    trim.castShadow = true;
    radarDome.add(trim);
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.07, 0.035, 18), white);
    cap.position.set(0, 0.228, 0);
    cap.castShadow = true;
    radarDome.add(cap);
    const gpsBase = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.11, 0.055, 18), darkMetal);
    gpsBase.position.set(0.43, 3.75, -1.37);
    add(gpsBase);
    const gpsDome = new THREE.Mesh(new THREE.SphereGeometry(0.09, 18, 12), white);
    gpsDome.scale.set(1, 0.78, 1);
    gpsDome.position.set(0.43, 3.79, -1.37);
    add(gpsDome);
  }

  // Safety equipment and trim: life ring on the rear pillar, grab handles, ensign
  {
    const lr = new THREE.Group();
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.255, 0.066, 12, 36), orange);
    lr.add(ring);
    for (let k = 0; k < 4; k++) {
      const band = new THREE.Mesh(new THREE.TorusGeometry(0.255, 0.07, 10, 10, 0.28), whiteTrim);
      band.rotation.z = k * Math.PI * 0.5 - 0.14 + Math.PI * 0.25;
      lr.add(band);
    }
    lr.position.set(1.04, 2.02, -2.385);
    lr.traverse((o) => {
      if (o.isMesh) {
        o.castShadow = true;
        o.receiveShadow = true;
      }
    });
    group.add(lr);
    // Mounting brackets
    add(rbox(0.05, 0.06, 0.12, steel, 1.0, 2.02, -2.33, { r: 0.02, seg: 2 }));

    for (const side of [-1, 1]) {
      add(cylinderBetween(new THREE.Vector3(side * 0.93, 1.7, -2.17), new THREE.Vector3(side * 0.93, 2.28, -2.17), 0.02, steel, 8));
      add(cylinderBetween(new THREE.Vector3(side * 0.93, 1.76, -2.17), new THREE.Vector3(side * 0.985, 1.76, -2.17), 0.016, steel, 8));
      add(cylinderBetween(new THREE.Vector3(side * 0.93, 2.22, -2.17), new THREE.Vector3(side * 0.985, 2.22, -2.17), 0.016, steel, 8));
    }
  }

  // Flag pole and wind-animated stern ensign
  let flagGeo = null;
  const flagSegX = 9;
  const flagSegY = 5;
  const flagW = 0.72;
  const flagH = 0.42;
  const flagBaseX = -1.32;
  const flagTopY = 2.86;
  const flagZ = -6.01;
  {
    add(cylinderBetween(new THREE.Vector3(-1.32, 1.0, -5.96), new THREE.Vector3(-1.32, 2.9, -6.0), 0.02, steel, 10));
    const finial = new THREE.Mesh(new THREE.SphereGeometry(0.042, 12, 10), stripe);
    finial.position.set(-1.32, 2.93, -6.0);
    add(finial);
    rbox(0.11, 0.1, 0.09, steel, -1.32, 1.12, -5.99, { r: 0.03, seg: 2 });

    flagGeo = new THREE.BufferGeometry();
    const count = (flagSegX + 1) * (flagSegY + 1);
    flagGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3).setUsage(THREE.DynamicDrawUsage));
    flagGeo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
    const fIdx = [];
    const cols = flagSegX + 1;
    for (let j = 0; j < flagSegY; j++) {
      for (let i = 0; i < flagSegX; i++) {
        const tl = j * cols + i;
        const bl = (j + 1) * cols + i;
        const tr = tl + 1;
        const br = bl + 1;
        fIdx.push(tl, bl, tr, tr, bl, br);
      }
    }
    flagGeo.setIndex(fIdx);
    const makeFlagMat = (map, side) =>
      new THREE.MeshStandardMaterial({
        map,
        side,
        roughness: 0.84,
        metalness: 0.0,
        envMapIntensity: 0.35,
      });
    // Two single-sided meshes share the animated geometry: the reverse side uses a
    // mirrored texture so the ensign reads correctly from both sides.
    const flagFront = new THREE.Mesh(flagGeo, makeFlagMat(flagTexture, THREE.FrontSide));
    const flagBack = new THREE.Mesh(flagGeo, makeFlagMat(flagTextureBack, THREE.BackSide));
    for (const mesh of [flagFront, flagBack]) {
      mesh.frustumCulled = false;
      mesh.userData.noMerge = true; // animated cloth geometry
      add(mesh, { cast: true, receive: false });
    }
  }

  function updateFlag(time, speedNorm = 0) {
    if (!flagGeo) return;
    const pos = flagGeo.attributes.position;
    const uv = flagGeo.attributes.uv;
    const t = time * (6.4 + speedNorm * 2.4);
    const amp = 0.07 * (0.75 + speedNorm * 0.75);
    let k = 0;
    for (let j = 0; j <= flagSegY; j++) {
      const v = j / flagSegY;
      for (let i = 0; i <= flagSegX; i++) {
        const u = i / flagSegX;
        const wave = Math.sin(u * 7.2 - t + v * 2.4) * amp * Math.pow(u, 1.25) + Math.sin(u * 12.5 - t * 1.55) * 0.018 * u;
        const lift = Math.cos(u * 5.6 - t * 0.8) * 0.028 * u;
        pos.setXYZ(k, flagBaseX + u * 0.2 + wave, flagTopY - v * flagH + lift, flagZ - u * flagW);
        uv.setXY(k, u, 1 - v);
        k++;
      }
    }
    pos.needsUpdate = true;
    uv.needsUpdate = true;
  }

  // ---- Cockpit life: table setting, helm electronics, headrests, cup holders ----
  {
    const tableTop = 1.5775;
    for (const [px, pz] of [
      [-0.26, -4.24],
      [0.26, -3.96],
    ]) {
      const plate = new THREE.Mesh(new THREE.CylinderGeometry(0.115, 0.095, 0.014, 24), whiteTrim);
      plate.position.set(px, tableTop + 0.007, pz);
      add(plate, { cast: false, receive: false });
      const inner = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.075, 0.006, 24), stripe);
      inner.position.set(px, tableTop + 0.015, pz);
      add(inner, { cast: false, receive: false });
    }
    const bottle = new THREE.Mesh(new THREE.CylinderGeometry(0.042, 0.045, 0.22, 18), glassDark);
    bottle.position.set(0.04, tableTop + 0.11, -4.08);
    add(bottle);
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.03, 0.1, 14), glassDark);
    neck.position.set(0.04, tableTop + 0.27, -4.08);
    add(neck);
    const cork = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.03, 12), stripe);
    cork.position.set(0.04, tableTop + 0.335, -4.08);
    add(cork);
    for (const [gx, gz] of [
      [-0.2, -3.95],
      [0.34, -4.22],
    ]) {
      const glass = new THREE.Mesh(new THREE.CylinderGeometry(0.034, 0.026, 0.11, 16, 1, true), glassClear);
      glass.material = glassClear;
      glass.position.set(gx, tableTop + 0.055, gz);
      add(glass, { cast: false, receive: false });
    }
  }

  // Helm electronics and throttle
  {
    for (const [sx, mat] of [
      [-0.45, screenMat],
      [0.18, screenMat],
    ]) {
      rbox(0.54, 0.03, 0.3, glassDark, sx, 1.805, 1.2, { r: 0.02, seg: 2, rx: -0.18, cast: false });
      rbox(0.44, 0.012, 0.21, mat, sx, 1.827, 1.192, { r: 0.008, seg: 2, rx: -0.18, cast: false, receive: false });
    }
    rbox(0.2, 0.035, 0.17, screenAmber, 0.7, 1.8, 1.2, { r: 0.012, seg: 2, rx: -0.18, cast: false, receive: false });
    rbox(0.2, 0.05, 0.26, steel, 0.55, 1.83, 1.1, { r: 0.028, seg: 2 });
    throttleLever = new THREE.Group();
    throttleLever.position.set(0.55, 1.85, 1.12);
    const tArm = new THREE.Mesh(new THREE.CylinderGeometry(0.017, 0.02, 0.2, 10), darkMetal);
    tArm.position.set(0, 0.1, 0);
    tArm.castShadow = true;
    throttleLever.add(tArm);
    const knob = new THREE.Mesh(new THREE.SphereGeometry(0.046, 12, 10), dark);
    knob.position.set(0, 0.225, 0);
    knob.castShadow = true;
    throttleLever.add(knob);
    group.add(throttleLever);
  }

  for (const side of [-1, 1]) {
    const hx = side * 0.52;
    rbox(0.42, 0.22, 0.13, cushion, hx, 2.36, -1.515, { r: 0.065, rx: -0.14 });
    // Cupholders on the side benches
    const holder = new THREE.Mesh(new THREE.TorusGeometry(0.05, 0.012, 8, 20), steel);
    holder.rotation.x = Math.PI / 2;
    holder.position.set(side * 1.38, 1.39, -5.05);
    add(holder, { cast: false });
  }

  // ---- Engine refinements: two-tone cowls, badges, latches, propellers, trim tabs ----
  for (const side of [-1, 1]) {
    const x = side * 1.24;
    rbox(0.44, 0.05, 0.62, navy, x, 1.535, -6.62, { r: 0.024, seg: 3 });
    rbox(0.26, 0.03, 0.46, engineBlack, x, 1.565, -6.62, { r: 0.018, seg: 2 });

    for (const lx of [-0.2, 0.2]) {
      for (const lz of [-7.035, -6.21]) {
        const latch = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.05, 10), steel);
        latch.rotation.z = Math.PI / 2;
        latch.position.set(x + lx, 1.38, lz);
        add(latch, { cast: false });
      }
    }

    addDecal(badgeTexture, 0.3, 0.112, x, 1.15, -7.079, Math.PI, { doubleSide: false });

    // Bronze three-blade propeller behind the gearcase (rotates with RPM)
    const propGroup = new THREE.Group();
    propGroup.position.set(x, -0.63, -7.0);
    const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.055, 0.16, 16), bronze);
    hub.rotation.x = Math.PI / 2;
    hub.castShadow = true;
    propGroup.add(hub);
    for (let b = 0; b < 3; b++) {
      const a = (b / 3) * Math.PI * 2 + 0.4;
      const blade = new THREE.Mesh(new RoundedBoxGeometry(0.055, 0.22, 0.03, 3, 0.02), bronze);
      blade.position.set(Math.cos(a) * 0.12, Math.sin(a) * 0.12, -0.02);
      blade.rotation.z = a - Math.PI / 2;
      blade.rotation.y = 0.45;
      blade.castShadow = true;
      propGroup.add(blade);
    }
    group.add(propGroup);
    propellers.push({ group: propGroup, dir: side });

    // Stainless trim tab and hydraulic ram
    rbox(0.42, 0.025, 0.56, steel, side * 1.08, -0.03, -6.28, { r: 0.02, seg: 2 });
    add(cylinderBetween(new THREE.Vector3(side * 1.08, 0.26, -6.06), new THREE.Vector3(side * 1.08, 0.02, -6.34), 0.032, darkMetal, 10));

    // Underwater courtesy lights in the transom
    const uwLight = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.028, 16), emissiveTeal);
    uwLight.rotation.x = Math.PI / 2;
    uwLight.position.set(side * 0.6, 0.1, -6.125);
    add(uwLight, { cast: false, receive: false });
  }

  // Glowing courtesy strips on the trailing edge of the swim platform
  for (const side of [-1, 1]) {
    const strip = new THREE.Mesh(new RoundedBoxGeometry(0.42, 0.026, 0.026, 3, 0.012), emissiveTeal);
    strip.position.set(side * 0.92, 0.366, -7.25);
    add(strip, { cast: false, receive: false });
  }

  // Transom shower, shore-power inlet and extra boarding handle
  add(cylinderBetween(new THREE.Vector3(-1.46, 1.08, -6.03), new THREE.Vector3(-1.46, 1.42, -6.03), 0.025, steel, 10));
  {
    const showerHead = new THREE.Mesh(new THREE.SphereGeometry(0.06, 14, 10), steel);
    showerHead.scale.set(1, 1.25, 1);
    showerHead.position.set(-1.46, 1.47, -6.04);
    add(showerHead);
    const inlet = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.03, 20), dark);
    inlet.rotation.x = Math.PI / 2;
    inlet.position.set(0.82, 0.93, -6.12);
    add(inlet, { cast: false });
    const inletCap = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.032, 0.035, 16), stripe);
    inletCap.rotation.x = Math.PI / 2;
    inletCap.position.set(0.82, 0.93, -6.135);
    add(inletCap, { cast: false });
  }

  /* ------------------------------- State ------------------------------- */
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
    plane: 0,
    planeTrim: 0,
    vPlaneTrim: 0,
    prevBowH: 0,
    slam: 0,
    wiper: 0,
  };

  const spring = (x, v, target, k, c, dt) => {
    const a = (target - x) * k - v * c;
    v += a * dt;
    x += v * dt;
    return [x, v];
  };

  // Previous resolved FFT horizontal displacement at the four hull sample points.
  const probeDisp = [[0, 0], [0, 0], [0, 0], [0, 0]];
  // Preallocated scratch buffers: sampleBoat runs every frame and must not allocate
  const hullPts = [[0, 0], [0, 0], [0, 0], [0, 0]];
  const probePts = [[0, 0], [0, 0], [0, 0], [0, 0]];

  function sampleBoat(ocean, time) {
    const c = Math.cos(state.heading);
    const s = Math.sin(state.heading);
    // Hull sample points: bow, stern, port and starboard
    const offs = [0, 4.45, 0, -4.45, 1.36, -0.5, -1.36, -0.5];
    for (let i = 0; i < 4; i++) {
      const lx = offs[i * 2];
      const lz = offs[i * 2 + 1];
      hullPts[i][0] = state.x + lx * c + lz * s;
      hullPts[i][1] = state.z - lx * s + lz * c;
    }
    if (ocean.requestSurfaceProbe) {
      // The hull rides the rendered FFT surface. Horizontal (choppy) displacement
      // moves the vertex at rest position p to p + D(p), so the height drawn above
      // world point x is h(p) with p + D(p) = x. The probe is asynchronous (no
      // pipeline stall), so we correct each hull point with the previous resolved
      // displacement and use the latest height, which lags by about one frame.
      const probe = ocean.getSurfaceSample();
      for (let i = 0; i < 4; i++) {
        probePts[i][0] = hullPts[i][0] - probeDisp[i][0];
        probePts[i][1] = hullPts[i][1] - probeDisp[i][1];
        probeDisp[i][0] = probe[i][1];
        probeDisp[i][1] = probe[i][2];
      }
      ocean.requestSurfaceProbe(probePts);
      return { hBow: probe[0][0], hStern: probe[1][0], hPlus: probe[2][0], hMinus: probe[3][0] };
    }
    const hBow = ocean.sampleHeight(hullPts[0][0], hullPts[0][1], time);
    const hStern = ocean.sampleHeight(hullPts[1][0], hullPts[1][1], time);
    const hPlus = ocean.sampleHeight(hullPts[2][0], hullPts[2][1], time);
    const hMinus = ocean.sampleHeight(hullPts[3][0], hullPts[3][1], time);
    return { hBow, hStern, hPlus, hMinus };
  }

  function targetPose(h) {
    const heave = (h.hBow + h.hStern + h.hPlus + h.hMinus) * 0.25 + 0.015;
    const pitch = -Math.atan2(h.hBow - h.hStern, 8.9) + 0.004;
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

    const plane = smoothstep(3.2, 10.5, Math.abs(state.speed));
    state.plane = plane;
    state.planeTrim = plane * (0.05 + 0.036 * state.throttle);
    state.vPlaneTrim = 0;
    state.slam = 0;
    state.wiper = 0;
    state.prevBowH = 0;
    for (const d of probeDisp) {
      d[0] = 0;
      d[1] = 0;
    }
    if (ocean) {
      const h = sampleBoat(ocean, time);
      const pose = targetPose(h);
      pose.heave += plane * 0.085 + state.throttle * (state.speed / MAX_SPEED) * 0.03;
      state.heave = pose.heave;
      state.pitch = pose.pitch - state.planeTrim;
      state.roll = pose.roll;
      state.vHeave = state.vPitch = state.vRoll = 0;
      state.prevBowH = h.hBow;
    } else {
      state.heave = 0;
      state.pitch = -state.planeTrim;
      state.roll = 0;
      state.vHeave = state.vPitch = state.vRoll = 0;
    }
    wheel.rotation.z = 0;
    if (throttleLever) throttleLever.rotation.x = lerp(-0.38, 0.5, state.throttle);
    for (const w of wiperPivots) w.rotation.z = 0;
    applyPose();
  }

  function update(dt, time, ocean, controls) {
    const throttle = clamp(controls.throttle, 0, 1);
    state.throttle = throttle;
    const targetSpeed = MAX_SPEED * Math.pow(throttle, 1.16);
    const approxPlane = smoothstep(3.2, 10.5, Math.max(0, state.speed));
    // A planing hull accelerates slowly from displacement speed, then picks up quickly on plane
    const tau = targetSpeed > state.speed ? lerp(3.8, 2.25, approxPlane) : lerp(2.5, 1.8, approxPlane);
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

    // Flotation: samples four hull points and solves damped springs
    const h = sampleBoat(ocean, time);
    const tp = targetPose(h);
    const plane = smoothstep(3.2, 10.5, speedAbs);
    state.plane = plane;

    // Dynamic planing trim: the bow lifts progressively once the hull gets on plane
    const trimTarget = plane * (0.05 + 0.036 * throttle);
    [state.planeTrim, state.vPlaneTrim] = spring(state.planeTrim, state.vPlaneTrim, trimTarget, 3.4, 2.6, dt);
    // Planing lift raises the hull slightly out of the water
    tp.heave += plane * 0.085 + throttle * speedNorm * 0.03;

    // Wave slope coupling: climbing a wave slows the boat, descending accelerates it
    const slopeAlong = (h.hBow - h.hStern) / 8.9;
    state.speed -= slopeAlong * 1.8 * speedNorm * dt;
    state.speed = clamp(state.speed, 0, MAX_SPEED * 1.06);

    // Bow slamming: when the sea surface rises under the bow faster than the hull can follow
    const bowRiseRate = (h.hBow - state.prevBowH) / Math.max(dt, 1e-4);
    state.prevBowH = h.hBow;
    const impact = Math.max(0, bowRiseRate - state.vHeave * 0.9 - 0.12) * plane;
    const slamIn = clamp(impact * 0.55, 0, 1.4);
    state.slam += (slamIn - state.slam) * (1 - Math.exp(-dt * 7.5));
    if (impact > 0.2) {
      const hit = Math.min(impact, 1.1);
      state.vHeave += hit * 0.12;
      state.vPitch -= hit * 0.055; // bow kicks up
      state.vRoll += Math.sin(time * 8.3 + state.x * 0.17) * hit * 0.035;
      state.speed -= hit * 0.035;
    }

    const bank = -state.steer * speedNorm * (0.17 + 0.07 * plane);
    // Hull rise/fall varies with the wave angle of attack
    const chopPitch = Math.sin(time * 1.9 + state.x * 0.04) * 0.006 * speedNorm * (0.4 + state.waveScale * 0.25);
    const slamPitch = -state.slam * 0.018;

    [state.heave, state.vHeave] = spring(state.heave, state.vHeave, tp.heave, 13.0, 5.0, dt);
    [state.pitch, state.vPitch] = spring(state.pitch, state.vPitch, tp.pitch + chopPitch - state.planeTrim - slamPitch, 8.5, 3.3, dt);
    [state.roll, state.vRoll] = spring(state.roll, state.vRoll, tp.roll + bank, 4.4, 2.0, dt);

    state.speedKn = state.speed * 1.94384;
    state.rpm = 720 + throttle * 3450 + speedNorm * 900 + Math.sin(time * 23.0) * 22 * throttle;

    // Mechanical animation: helm wheel, throttle lever, wipers, radar and propellers
    wheel.rotation.z = state.steer * 1.6;
    if (throttleLever) throttleLever.rotation.x = lerp(-0.38, 0.5, throttle);
    radarDome.rotation.y = time * 2.1;
    for (const p of propellers) p.group.rotation.z = time * (5 + throttle * 28) * p.dir;
    const wiperOn = controls.wipers ? 1 : 0;
    state.wiper += (wiperOn - state.wiper) * (1 - Math.exp(-dt * 2.5));
    if (state.wiper > 0.003) {
      const sweep = state.wiper * Math.sin(time * 5.2) * 0.48;
      for (const w of wiperPivots) w.rotation.z = sweep;
    } else {
      for (const w of wiperPivots) w.rotation.z = 0;
    }

    // Glowing fittings brighten after dark
    const night = controls.night || 0;
    emissiveWarm.emissiveIntensity = 2.0 + night * 1.3;
    emissiveWhite.emissiveIntensity = 1.9 + night * 1.8;
    emissiveTeal.emissiveIntensity = 2.0 + night * 2.2;
    emissiveRed.emissiveIntensity = 2.2 + night * 1.8;
    emissiveGreen.emissiveIntensity = 2.0 + night * 1.8;
    screenMat.emissiveIntensity = 1.25 + night * 0.35;
    screenAmber.emissiveIntensity = 1.25 + night * 0.35;

    updateFlag(time, speedNorm);
    applyPose();
  }

  /* --------------------------- Static batching --------------------------- */
  // Everything that never moves is merged per material; animated nodes stay separate.
  wheel.userData.noMerge = true;
  if (throttleLever) throttleLever.userData.noMerge = true;
  radarDome.userData.noMerge = true;
  windshield.userData.noMerge = true;
  for (const g of wiperPivots) g.userData.noMerge = true;
  for (const p of propellers) p.group.userData.noMerge = true;
  mergeStaticMeshes(group);

  reset(null);

  /* ------------------------------- Wetness ------------------------------- */
  // Gelcoat, trim, rails and teak turn glossier and deeper while it rains.
  const wetTargets = [white, whiteTrim, navy, stripe, steel, dark, darkMetal, engineBlack, glassDark, teakMat].map((mat) => ({
    mat,
    roughness: mat.roughness,
    clearcoat: mat.clearcoat ?? 0,
    clearcoatRoughness: mat.clearcoatRoughness ?? 0,
    env: mat.envMapIntensity,
    color: mat.color.clone(),
    hasClearcoat: 'clearcoat' in mat,
  }));
  let wetnessApplied = -1;

  /** @param {number} w 0 = dry, 1 = soaked */
  function setWetness(w) {
    const t = clamp(w, 0, 1);
    if (Math.abs(t - wetnessApplied) < 0.004) return;
    wetnessApplied = t;
    for (const e of wetTargets) {
      // Wet surfaces get darker, glossier and richer in reflections
      e.mat.color.copy(e.color).multiplyScalar(1 - 0.14 * t);
      e.mat.roughness = e.roughness * (1 - 0.4 * t);
      e.mat.envMapIntensity = e.env * (1 + 0.3 * t);
      if (e.hasClearcoat) {
        e.mat.clearcoat = Math.min(1, e.clearcoat + 0.16 * t);
        e.mat.clearcoatRoughness = e.clearcoatRoughness * (1 - 0.68 * t);
      }
    }
  }

  return {
    group,
    state,
    windshield,
    cockpitLight,
    update,
    reset,
    setWetness,
    maxSpeed: MAX_SPEED,
  };
}
