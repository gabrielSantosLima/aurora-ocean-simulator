import * as THREE from 'three';

/* ------------------------------------------------------------------ */
/*  Ruído periódico — tudo aqui é gerado no cliente, sem assets        */
/* ------------------------------------------------------------------ */

function mod(n, m) {
  return ((n % m) + m) % m;
}

function hash2(ix, iy, period, seed) {
  ix = mod(ix, period);
  iy = mod(iy, period);
  let h = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

function valueNoise(x, y, period, seed) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi, period, seed);
  const b = hash2(xi + 1, yi, period, seed);
  const c = hash2(xi, yi + 1, period, seed);
  const d = hash2(xi + 1, yi + 1, period, seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

/** FBM periódico: u,v em [0,1), freq inteira => textura tileável. */
function periodicFbm(u, v, freq, octaves, seed, gain = 0.5) {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  let f = freq;
  for (let o = 0; o < octaves; o++) {
    sum += amp * valueNoise(u * f, v * f, f, seed + o * 131);
    norm += amp;
    amp *= gain;
    f *= 2;
  }
  return sum / norm;
}

function smoothstep(a, b, x) {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/* ------------------------------------------------------------------ */
/*  Mapa de normais detalhado (ondulações curtas) + máscara de espuma  */
/* ------------------------------------------------------------------ */

export function createWaterTextures(renderer, size = 512) {
  const height = new Float32Array(size * size);
  const r = new Float32Array(size * size);
  const g = new Float32Array(size * size);
  const b = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = y * size + x;

      // Campo de altura: ondulações suaves + cristas "ridged"
      const base = periodicFbm(u, v, 4, 5, 11, 0.52);
      const ridgedA = 1 - Math.abs(2 * periodicFbm(u, v, 8, 4, 73, 0.55) - 1);
      const ridgedB = 1 - Math.abs(2 * periodicFbm(u, v, 16, 3, 191, 0.5) - 1);
      height[idx] = base * 0.58 + ridgedA * ridgedA * 0.30 + ridgedB * ridgedB * 0.12;

      // Espuma: três escalas de rendado celular
      const n1 = periodicFbm(u, v, 5, 5, 301, 0.55);
      const ridge1 = 1 - Math.abs(2 * n1 - 1);
      const patch1 = periodicFbm(u, v, 3, 3, 431, 0.55);
      r[idx] = smoothstep(0.42, 0.86, Math.pow(ridge1, 1.35) * (0.55 + 0.75 * patch1));

      const n2 = periodicFbm(u, v, 11, 4, 517, 0.55);
      const ridge2 = 1 - Math.abs(2 * n2 - 1);
      const patch2 = periodicFbm(u, v, 5, 3, 607, 0.55);
      g[idx] = smoothstep(0.40, 0.84, Math.pow(ridge2, 1.5) * (0.5 + 0.85 * patch2));

      const n3 = periodicFbm(u, v, 23, 3, 733, 0.6);
      const ridge3 = 1 - Math.abs(2 * n3 - 1);
      b[idx] = smoothstep(0.35, 0.82, ridge3 * (0.55 + 0.65 * patch2));
    }
  }

  // Normais por diferenças centrais (com wrap)
  const normalData = new Uint8Array(size * size * 4);
  const foamData = new Uint8Array(size * size * 4);
  const strength = 18.0;
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const idx = y * size + x;
      const dx = (height[y * size + xp] - height[y * size + xm]) * strength;
      const dy = (height[yp * size + x] - height[ym * size + x]) * strength;
      let nx = -dx;
      let ny = -dy;
      let nz = 1.0;
      const inv = 1 / Math.hypot(nx, ny, nz);
      nx *= inv;
      ny *= inv;
      nz *= inv;
      const o = idx * 4;
      normalData[o] = Math.round((nx * 0.5 + 0.5) * 255);
      normalData[o + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      normalData[o + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      normalData[o + 3] = 255;

      foamData[o] = Math.round(r[idx] * 255);
      foamData[o + 1] = Math.round(g[idx] * 255);
      foamData[o + 2] = Math.round(b[idx] * 255);
      foamData[o + 3] = 255;
    }
  }

  const maxAniso = renderer ? Math.min(8, renderer.capabilities.getMaxAnisotropy()) : 4;

  const normalMap = new THREE.DataTexture(normalData, size, size, THREE.RGBAFormat);
  normalMap.wrapS = normalMap.wrapT = THREE.RepeatWrapping;
  normalMap.magFilter = THREE.LinearFilter;
  normalMap.minFilter = THREE.LinearMipmapLinearFilter;
  normalMap.generateMipmaps = true;
  normalMap.anisotropy = maxAniso;
  normalMap.colorSpace = THREE.NoColorSpace;
  normalMap.needsUpdate = true;

  const foamMap = new THREE.DataTexture(foamData, size, size, THREE.RGBAFormat);
  foamMap.wrapS = foamMap.wrapT = THREE.RepeatWrapping;
  foamMap.magFilter = THREE.LinearFilter;
  foamMap.minFilter = THREE.LinearMipmapLinearFilter;
  foamMap.generateMipmaps = true;
  foamMap.anisotropy = maxAniso;
  foamMap.colorSpace = THREE.NoColorSpace;
  foamMap.needsUpdate = true;

  return { normalMap, foamMap };
}

/* ------------------------------------------------------------------ */
/*  Deck de teca procedural                                            */
/* ------------------------------------------------------------------ */

export function createTeakTexture(renderer) {
  const W = 512;
  const H = 1024;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  const planks = 12;
  const pw = W / planks;
  const rnd = mulberry32(7719);

  ctx.fillStyle = '#b58552';
  ctx.fillRect(0, 0, W, H);

  for (let p = 0; p < planks; p++) {
    const x0 = p * pw;
    const tone = (rnd() - 0.5) * 34;
    ctx.fillStyle = `rgb(${181 + tone}, ${131 + tone * 0.82}, ${82 + tone * 0.62})`;
    ctx.fillRect(x0, 0, pw + 1, H);

    // veios da madeira
    for (let s = 0; s < 26; s++) {
      const gx = x0 + 4 + rnd() * (pw - 8);
      const dark = rnd() > 0.45;
      ctx.strokeStyle = dark
        ? `rgba(72, 42, 18, ${0.05 + rnd() * 0.13})`
        : `rgba(255, 226, 176, ${0.04 + rnd() * 0.1})`;
      ctx.lineWidth = 1 + rnd() * 2;
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      let cy = 0;
      let cx = gx;
      while (cy < H) {
        const ny = cy + 40 + rnd() * 70;
        ctx.quadraticCurveTo(cx + (rnd() - 0.5) * 9, (cy + ny) / 2, cx + (rnd() - 0.5) * 5, ny);
        cy = ny;
      }
      ctx.stroke();
    }

    // emendas (butt joints)
    const jointCount = 2;
    for (let j = 0; j < jointCount; j++) {
      const jy = Math.floor((rnd() * H) / 2 + (j * H) / 2) + 20;
      ctx.fillStyle = 'rgba(18, 15, 13, 0.82)';
      ctx.fillRect(x0, jy, pw, 3);
      ctx.fillStyle = 'rgba(255, 235, 200, 0.12)';
      ctx.fillRect(x0, jy + 3, pw, 1);
    }

    // calafeto (sika)
    ctx.fillStyle = '#191715';
    ctx.fillRect(x0 - 2, 0, 4, H);
    ctx.fillStyle = 'rgba(255, 236, 205, 0.12)';
    ctx.fillRect(x0 + 2, 0, 1.2, H);
  }

  // ruído fino de grão
  const img = ctx.getImageData(0, 0, W, H);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const n = (rnd() - 0.5) * 14;
    d[i] = Math.min(255, Math.max(0, d[i] + n));
    d[i + 1] = Math.min(255, Math.max(0, d[i + 1] + n));
    d[i + 2] = Math.min(255, Math.max(0, d[i + 2] + n));
  }
  ctx.putImageData(img, 0, 0);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = renderer ? Math.min(8, renderer.capabilities.getMaxAnisotropy()) : 4;
  tex.needsUpdate = true;
  return tex;
}

/* ------------------------------------------------------------------ */
/*  Decal com o nome do barco                                          */
/* ------------------------------------------------------------------ */

export function createNameTexture() {
  const W = 1024;
  const H = 360;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, W, H);

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  // Nome principal
  ctx.fillStyle = '#0c1d30';
  ctx.font = '600 168px "Cormorant Garamond", Georgia, "Times New Roman", serif';
  if ('letterSpacing' in ctx) ctx.letterSpacing = '26px';
  ctx.fillText('AURORA', W / 2 + 13, 142);

  // Filete dourado
  ctx.fillStyle = '#b58b4d';
  ctx.fillRect(W / 2 - 190, 238, 380, 3);

  // Porto base
  ctx.fillStyle = '#28425a';
  ctx.font = '600 34px "Manrope", "Segoe UI", sans-serif';
  if ('letterSpacing' in ctx) ctx.letterSpacing = '11px';
  ctx.fillText('FLORIANÓPOLIS · BRASIL', W / 2 + 5, 286);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
