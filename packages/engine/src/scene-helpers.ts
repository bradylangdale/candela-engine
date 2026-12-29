/**
 * Scene helpers for demos (#204): math, primitive geometry, gradient
 * environment, SH2 probes, offline-bake decode, fixed camera.
 *
 * Moved verbatim from apps/web/shared.js (the JS-twin mirror demos
 * used to import) into the engine, so demos import engine code only.
 * Transpiled with submission.ts to apps/web/engine.js by
 * scripts/build-engine-web.mjs — never hand-edit the JS twin.
 */
// @ts-nocheck — moved verbatim; typed surface is the exported names.
// Shared helpers for the M2 demos (#158): math (mat4, vec), cube/ground
// geometry, gradient environment (equirect/cubemap mip chain, SH2 probes),
// and SSAO kernel. Extracted verbatim from the per-demo copies — behaviour
// unchanged except cubeGeometry's -Y face corner order (a stray y=+h
// vertex in the ssao/combined copies, then a non-perimeter order whose
// second triangle wound +Y — fixed to mirror primitives.ts) and
// sampleSH2 takes a unit vector (probes copy re-normalised redundantly).

/** Per-face debug colours for the unit cube. */
export const FACE_COLORS = {
  "+Z": [1, 0, 0],
  "-Z": [0, 1, 0],
  "+X": [0, 0, 1],
  "-X": [1, 1, 0],
  "+Y": [1, 0, 1],
  "-Y": [0, 1, 1],
};
/** Per-face outward normals for the unit cube. */
export const FACE_NORMALS = {
  "+X": [1, 0, 0],
  "-X": [-1, 0, 0],
  "+Y": [0, 1, 0],
  "-Y": [0, -1, 0],
  "+Z": [0, 0, 1],
  "-Z": [0, 0, -1],
};

/** Vector subtraction. */
export const sub = (a, b) => a.map((v, i) => v - b[i]);

/** Normalise a 3-vector. */
export const norm = (v) => {
  const l = Math.hypot(...v);
  return v.map((x) => x / l);
};

/** Right-handed look-at view matrix. */
export function lookAt(eye, target, up) {
  const f = norm(sub(target, eye));
  const r = norm([
    f[1] * up[2] - f[2] * up[1],
    f[2] * up[0] - f[0] * up[2],
    f[0] * up[1] - f[1] * up[0],
  ]);
  const u = [
    r[1] * f[2] - r[2] * f[1],
    r[2] * f[0] - r[0] * f[2],
    r[0] * f[1] - r[1] * f[0],
  ];
  const m = new Float32Array(16);
  m[0] = r[0];
  m[4] = r[1];
  m[8] = r[2];
  m[1] = u[0];
  m[5] = u[1];
  m[9] = u[2];
  m[2] = -f[0];
  m[6] = -f[1];
  m[10] = -f[2];
  m[12] = -(r[0] * eye[0] + r[1] * eye[1] + r[2] * eye[2]);
  m[13] = -(u[0] * eye[0] + u[1] * eye[1] + u[2] * eye[2]);
  m[14] = f[0] * eye[0] + f[1] * eye[1] + f[2] * eye[2];
  m[15] = 1;
  return m;
}

/** Perspective projection matrix. */
export function perspective(fovY, aspect, near, far) {
  const f = 1 / Math.tan(fovY / 2),
    m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = (far + near) / (near - far);
  m[11] = -1;
  m[14] = (2 * far * near) / (near - far);
  return m;
}

/** Column-major 4x4 matrix multiply. */
export function multiply(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
      o[c * 4 + r] = s;
    }
  return o;
}

/** Interleaved unit-cube geometry with face colours. */
export function cubeGeometry(h) {
  const pos = [],
    nor = [],
    col = [],
    idx = [];
  const faces = [
    [
      "+Z",
      [0, 0, 1],
      [
        [-h, -h, h],
        [h, -h, h],
        [h, h, h],
        [-h, h, h],
      ],
    ],
    [
      "-Z",
      [0, 0, -1],
      [
        [h, -h, -h],
        [-h, -h, -h],
        [-h, h, -h],
        [h, h, -h],
      ],
    ],
    [
      "+X",
      [1, 0, 0],
      [
        [h, -h, h],
        [h, -h, -h],
        [h, h, -h],
        [h, h, h],
      ],
    ],
    [
      "-X",
      [-1, 0, 0],
      [
        [-h, -h, -h],
        [-h, -h, h],
        [-h, h, h],
        [-h, h, -h],
      ],
    ],
    [
      "+Y",
      [0, 1, 0],
      [
        [-h, h, h],
        [h, h, h],
        [h, h, -h],
        [-h, h, -h],
      ],
    ],
    [
      "-Y",
      [0, -1, 0],
      // Perimeter order, CCW from below (mirrors primitives.ts
      // createBoxGeometry). The old order [h,-h,-h],[h,-h,h],
      // [-h,-h,-h],[-h,-h,h] was not perimeter: its second triangle
      // crossed +Y against the stored -Y normal and was backface-
      // culled from below — Brady's missing bottom-face triangle.
      [
        [-h, -h, -h],
        [h, -h, -h],
        [h, -h, h],
        [-h, -h, h],
      ],
    ],
  ];
  for (const [name, n, corners] of faces) {
    const base = pos.length / 3;
    for (const c of corners) {
      pos.push(...c);
      nor.push(...n);
      col.push(...FACE_COLORS[name]);
    }
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const interleaved = new Float32Array((pos.length / 3) * 9);
  for (let v = 0; v < pos.length / 3; v++)
    interleaved.set(
      [
        ...pos.slice(v * 3, v * 3 + 3),
        ...nor.slice(v * 3, v * 3 + 3),
        ...col.slice(v * 3, v * 3 + 3),
      ],
      v * 9,
    );
  return { data: interleaved, indices: new Uint16Array(idx) };
}

/** Interleaved ground-plane geometry. */
export function groundGeometry() {
  const h = 4,
    y = -0.5,
    g = 0.55;
  const corners = [
    [-h, y, -h],
    [-h, y, h],
    [h, y, h],
    [h, y, -h],
  ];
  const pos = [],
    nor = [],
    col = [];
  for (const c of corners) {
    pos.push(...c);
    nor.push(0, 1, 0);
    col.push(g, g, g);
  }
  const interleaved = new Float32Array(4 * 9);
  for (let v = 0; v < 4; v++)
    interleaved.set(
      [
        ...pos.slice(v * 3, v * 3 + 3),
        ...nor.slice(v * 3, v * 3 + 3),
        ...col.slice(v * 3, v * 3 + 3),
      ],
      v * 9,
    );
  return { data: interleaved, indices: new Uint16Array([0, 1, 2, 0, 2, 3]) };
}

/** Gradient environment radiance for a direction. */
export function equirectSample(dir) {
  const t = Math.min(1, Math.max(-1, dir[1])); // +Y up
  const top = [1.0, 0.85, 0.55],
    horizon = [0.3, 0.45, 0.7],
    floor = [0.08, 0.08, 0.12];
  const c =
    t > 0
      ? top.map((v, i) => v * t + horizon[i] * (1 - t))
      : horizon.map((v, i) => v * (1 + t) + floor[i] * -t);
  // Horizontal sun spot toward +X/+Z: sharp in mip 0, averaged away in
  // the rough mips, so glossy and rough frames actually differ.
  const sun = [-0.6, 0.35, -0.7],
    sl = Math.hypot(...sun);
  const spot = Math.max(
    0,
    (dir[0] * sun[0] + dir[1] * sun[1] + dir[2] * sun[2]) / sl,
  );
  return c.map((v, i) => Math.min(2.2, v + spot * spot * [1.8, 1.4, 0.8][i]));
}

/** Cubemap face texel direction. */
export function faceDir(face, u, v) {
  switch (face) {
    case 0:
      return norm([1, -v, u]); // +X: u->+Z, v->+Y (v up in texel space below)
    case 1:
      return norm([-1, -v, -u]); // -X
    case 2:
      return norm([u, 1, v]); // +Y
    case 3:
      return norm([u, -1, -v]); // -Y
    case 4:
      return norm([u, -v, 1]); // +Z
    default:
      return norm([-u, -v, -1]); // -Z
  }
}

/** Box-downsample an RGBA face. */
export function downsample(src, sw, sh, dw, dh) {
  const dst = new Uint8Array(dw * dh * 4);
  const sx = sw / dw,
    sy = sh / dh;
  for (let y = 0; y < dh; y++)
    for (let x = 0; x < dw; x++) {
      let r = 0,
        g = 0,
        b = 0,
        n = 0;
      for (let oy = 0; oy < Math.max(1, Math.round(sy)); oy++)
        for (let ox = 0; ox < Math.max(1, Math.round(sx)); ox++) {
          const px = Math.min(
            sw - 1,
            Math.floor((x + 0.5) * sx + ox - sx / 2 + 0.5),
          );
          const py = Math.min(
            sh - 1,
            Math.floor((y + 0.5) * sy + oy - sy / 2 + 0.5),
          );
          const i = (py * sw + px) * 4;
          r += src[i];
          g += src[i + 1];
          b += src[i + 2];
          n++;
        }
      const d = (y * dw + x) * 4;
      dst[d] = Math.round(r / n);
      dst[d + 1] = Math.round(g / n);
      dst[d + 2] = Math.round(b / n);
      dst[d + 3] = 255;
    }
  return dst;
}

/** Env cubemap mip level sizes. */
export const LEVELS = [64, 32, 16, 8, 4];

/** Build the prefiltered env cubemap mip chain. */
export function buildEnvChain() {
  const facePixels = [];
  for (let face = 0; face < 6; face++) {
    const px = new Uint8Array(64 * 64 * 4);
    for (let y = 0; y < 64; y++)
      for (let x = 0; x < 64; x++) {
        const u = ((x + 0.5) / 64) * 2 - 1,
          v = ((y + 0.5) / 64) * 2 - 1;
        const c = equirectSample(faceDir(face, u, -v));
        const i = (y * 64 + x) * 4;
        px[i] = Math.round(c[0] * 255);
        px[i + 1] = Math.round(c[1] * 255);
        px[i + 2] = Math.round(c[2] * 255);
        px[i + 3] = 255;
      }
    facePixels.push(px);
  }
  const levelPixels = [facePixels];
  for (let lvl = 1; lvl < LEVELS.length; lvl++) {
    const prevSize = LEVELS[lvl - 1],
      size = LEVELS[lvl];
    const level = [];
    for (let face = 0; face < 6; face++)
      level.push(
        downsample(levelPixels[lvl - 1][face], prevSize, prevSize, size, size),
      );
    levelPixels.push(level);
  }
  return levelPixels;
}

/** Gradient environment radiance (probe bake source). */
export function envRadiance(dir) {
  const t = Math.min(1, Math.max(-1, dir[1]));
  const top = [1.0, 0.85, 0.55],
    horizon = [0.3, 0.45, 0.7],
    floor = [0.08, 0.08, 0.12];
  const c =
    t > 0
      ? top.map((v, i) => v * t + horizon[i] * (1 - t))
      : horizon.map((v, i) => v * (1 + t) + floor[i] * -t);
  const sun = [-0.6, 0.35, -0.7],
    sl = Math.hypot(...sun);
  const spot = Math.max(
    0,
    (dir[0] * sun[0] + dir[1] * sun[1] + dir[2] * sun[2]) / sl,
  );
  return c.map((v, i) => Math.min(2.2, v + spot * spot * [1.8, 1.4, 0.8][i]));
}

/** SH2 basis functions for a unit normal. */
export function sh2Basis(n) {
  const [x, y, z] = n;
  return [
    0.28209479,
    0.48860252 * y,
    0.48860252 * z,
    0.48860252 * x,
    1.158825 * (x * x - y * y),
    2.31765 * x * y,
    2.31765 * z * x,
    2.31765 * y * z,
    0.15769568 * (3 * z * z - 1),
  ];
}

/** Fibonacci-sphere sample directions. */
export function fibonacci(count) {
  const out = [],
    golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < count; i++) {
    const y = 1 - (i / (count - 1)) * 2,
      r = Math.sqrt(Math.max(0, 1 - y * y));
    out.push([r * Math.cos(golden * i), y, r * Math.sin(golden * i)]);
  }
  return out;
}

/** Evaluate SH2 coefficients for a normal. */
export function sampleSH2(coeffs, n) {
  const basis = sh2Basis(n),
    out = [0, 0, 0];
  for (let i = 0; i < 9; i++)
    for (let c = 0; c < 3; c++) out[c] += coeffs[i * 3 + c] * basis[i];
  return out;
}

// ssao.ts reference constants — keep in sync.

/** SSAO kernel size (mirrors ssao.ts). */
export const SSAO_KERNEL_SIZE = 32,
  SSAO_RADIUS = 0.6,
  SSAO_BIAS = 0.002,
  SSAO_INTENSITY = 0.85;

/** Invert a column-major 4x4 matrix. */
export function invert(m) {
  // Gauss-Jordan on the augmented [m | I], column-major storage.
  const a = [];
  for (let r = 0; r < 4; r++) {
    const row = [];
    for (let c = 0; c < 4; c++) row.push(m[c * 4 + r]);
    for (let c = 0; c < 4; c++) row.push(c === r ? 1 : 0);
    a.push(row);
  }
  for (let col = 0, row = 0; col < 4; col++, row++) {
    let sel = row;
    for (let r = row + 1; r < 4; r++)
      if (Math.abs(a[r][col]) > Math.abs(a[sel][col])) sel = r;
    if (!a[sel][col]) return null;
    [a[row], a[sel]] = [a[sel], a[row]];
    const d = a[row][col];
    for (let k = 0; k < 8; k++) a[row][k] /= d;
    for (let r = 0; r < 4; r++) {
      if (r === row) continue;
      const f = a[r][col];
      for (let k = 0; k < 8; k++) a[r][k] -= f * a[row][k];
    }
  }
  const out = new Float32Array(16);
  for (let r = 0; r < 4; r++)
    for (let c = 0; c < 4; c++) out[c * 4 + r] = a[r][c + 4];
  return out;
}

/** Hemisphere SSAO kernel oriented to a normal. */
export function ssaoKernel(count, up) {
  const ul = Math.hypot(...up);
  const u = up.map((v) => v / ul);
  const ref = Math.abs(u[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const t = [
    u[1] * ref[2] - u[2] * ref[1],
    u[2] * ref[0] - u[0] * ref[2],
    u[0] * ref[1] - u[1] * ref[0],
  ];
  const tl = Math.hypot(...t);
  const t1 = t.map((v) => v / tl);
  const t2 = [
    u[1] * t1[2] - u[2] * t1[1],
    u[2] * t1[0] - u[0] * t1[2],
    u[0] * t1[1] - u[1] * t1[0],
  ];
  const out = new Float32Array(count * 3);
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < count; i++) {
    const y = 1 - (i + 0.5) / count;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = golden * i;
    const local = [r * Math.cos(theta), y, r * Math.sin(theta)];
    out[i * 3] = t1[0] * local[0] + u[0] * local[1] + t2[0] * local[2];
    out[i * 3 + 1] = t1[1] * local[0] + u[1] * local[1] + t2[1] * local[2];
    out[i * 3 + 2] = t1[2] * local[0] + u[2] * local[1] + t2[2] * local[2];
  }
  return out;
}
// #158 residual dedupe: ortho / half-float / FNV-1a / bake decode /
// fixed camera, previously copy-pasted across the M2 demos.
/** Orthographic projection matrix. */
export function ortho(left, right, bottom, top, near, far) {
  const m = new Float32Array(16);
  m[0] = 2 / (right - left);
  m[5] = 2 / (top - bottom);
  m[10] = -2 / (far - near);
  m[12] = -(right + left) / (right - left);
  m[13] = -(top + bottom) / (top - bottom);
  m[14] = -(far + near) / (far - near);
  m[15] = 1;
  return m;
}
/** Decode an IEEE half float. */
export function fromHalfFloat(half) {
  const sign = half & 0x8000 ? -1 : 1,
    exp = (half >> 10) & 0x1f,
    frac = half & 0x3ff;
  if (exp === 0) return sign * 2 ** -14 * (frac / 1024);
  if (exp === 31) return sign * (frac ? NaN : Infinity);
  return sign * 2 ** (exp - 15) * (1 + frac / 1024);
}
/** FNV-1a 32-bit hash. */
export function fnv1a(bytes) {
  let hash = 0x811c9dc5;
  for (const b of bytes) {
    hash ^= b;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}
// M2-5 (#146): consume the offline bake (apps/web/data/m2-bake.json,
// generated by scripts/gen-m2-bake.mjs) — no runtime solve. Validate
// version/length/checksum/splits loudly, then decode probe 0 (nearest
// to the origin cube) from the binary payload.
/** Fetch and validate the offline light bake. */
export async function loadBake() {
  const data = await (await fetch("data/m2-bake.json")).json();
  const m = data.manifest;
  if (!m) throw new Error("bake: missing bake manifest");
  if (m.version !== 1)
    throw new Error(`bake: unsupported version ${m.version}`);
  const binary = atob(data.payloadBase64);
  const payload = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) payload[i] = binary.charCodeAt(i);
  if (payload.length !== m.payloadBytes)
    throw new Error(
      `bake: payload length ${payload.length} != manifest ${m.payloadBytes}`,
    );
  if (fnv1a(payload) !== m.checksum)
    throw new Error("bake: checksum mismatch (corrupt payload)");
  if (m.probeCount > m.probeCap)
    throw new Error(
      `bake: probe count ${m.probeCount} exceeds cap ${m.probeCap}`,
    );
  if (m.cascadeCount !== m.splits.length - 1)
    throw new Error(
      `bake: cascade count ${m.cascadeCount} != splits-1 (${m.splits.length - 1})`,
    );
  for (let i = 1; i < m.splits.length; i++)
    if (!(m.splits[i] > m.splits[i - 1]))
      throw new Error("bake: splits not strictly increasing");
  const view = new DataView(payload.buffer);
  const coeffs = new Float32Array(27);
  for (let i = 0; i < 27; i++)
    coeffs[i] = fromHalfFloat(view.getUint16(12 + i * 2, true));
  for (let i = 0; i < 27; i++)
    if (!Number.isFinite(coeffs[i]))
      throw new Error(`bake: non-finite coefficient ${i} in probe 0`);
  return { manifest: m, coefficients: coeffs };
}
// Fixed camera: ?face= straight-on (dist 5, up flipped for +-Y), else
// the three-face visual-gate view (azimuth PI/4, polar 1.2, dist 5).
// Returns { eye, view, vp }; callers destructure what they need.
/** Fixed demo camera (face view or three-face view). */
export function fixedCameraMatrices(faceView) {
  let eye: any, up: any;
  if (faceView) {
    const n = FACE_NORMALS[faceView];
    eye = n.map((v) => v * 5);
    up = faceView === "+Y" || faceView === "-Y" ? [0, 0, -1] : [0, 1, 0];
  } else {
    const az = Math.PI / 4,
      polar = 1.2,
      dist = 5;
    eye = [
      dist * Math.sin(polar) * Math.cos(az),
      dist * Math.cos(polar),
      dist * Math.sin(polar) * Math.sin(az),
    ];
    up = [0, 1, 0];
  }
  const view = lookAt(eye, [0, 0, 0], up);
  return {
    eye,
    view,
    vp: multiply(perspective(Math.PI / 3, 1, 0.1, 100), view),
  };
}

/** Bake an SH2 probe from the gradient environment (least squares). */
export function bakeProbe(samples = 256, evals = 128) {
  const dirs = fibonacci(samples),
    ev = fibonacci(evals),
    dOmega = (4 * Math.PI) / samples;
  const target = ev.map((n) => {
    const acc = [0, 0, 0];
    for (const w of dirs) {
      const ndw = n[0] * w[0] + n[1] * w[1] + n[2] * w[2];
      if (ndw <= 0) continue;
      const l = envRadiance(w);
      for (let c = 0; c < 3; c++) acc[c] += l[c] * ndw * dOmega;
    }
    return acc;
  });
  const ata = Array.from({ length: 9 }, () => new Array(9).fill(0));
  const atb = Array.from({ length: 9 }, () => new Array(3).fill(0));
  for (let e = 0; e < ev.length; e++) {
    const basis = sh2Basis(ev[e]);
    for (let i = 0; i < 9; i++) {
      for (let j = 0; j < 9; j++) ata[i][j] += basis[i] * basis[j];
      for (let c = 0; c < 3; c++) atb[i][c] += basis[i] * target[e][c];
    }
  }
  const aug = ata.map((row, i) => [...row, ...atb[i]]);
  for (let col = 0; col < 9; col++) {
    let pivot = col;
    for (let r = col + 1; r < 9; r++)
      if (Math.abs(aug[r][col]) > Math.abs(aug[pivot][col])) pivot = r;
    [aug[col], aug[pivot]] = [aug[pivot], aug[col]];
    for (let r = col + 1; r < 9; r++) {
      const f = aug[r][col] / aug[col][col];
      for (let k = col; k < 12; k++) aug[r][k] -= f * aug[col][k];
    }
  }
  const x = Array.from({ length: 9 }, () => new Array(3).fill(0));
  for (let c = 0; c < 3; c++)
    for (let k = 8; k >= 0; k--) {
      let s = aug[k][9 + c];
      for (let j = k + 1; j < 9; j++) s -= aug[k][j] * x[j][c];
      x[k][c] = s / aug[k][k];
    }
  const coeffs = new Float32Array(27);
  for (let i = 0; i < 9; i++)
    for (let c = 0; c < 3; c++) coeffs[i * 3 + c] = x[i][c];
  return coeffs;
}

/** Column-major translation matrix. */
export function translation(x: any, y: any, z: any) {
  const m = new Float32Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  m[12] = x;
  m[13] = y;
  m[14] = z;
  return m;
}

/** Column-major rotation about Y (radians). */
export function rotationY(angle: any) {
  const c = Math.cos(angle),
    s = Math.sin(angle);
  const m = new Float32Array(16);
  m[0] = c;
  m[2] = -s;
  m[5] = 1;
  m[8] = s;
  m[10] = c;
  m[15] = 1;
  return m;
}

/** Column-major rotation about X (radians). */
export function rotationX(angle: any) {
  const c = Math.cos(angle),
    s = Math.sin(angle);
  const m = new Float32Array(16);
  m[0] = 1;
  m[5] = c;
  m[6] = s;
  m[9] = -s;
  m[10] = c;
  m[15] = 1;
  return m;
}

/** Column-major rotation about Z (radians). */
export function rotationZ(angle: any) {
  const c = Math.cos(angle),
    s = Math.sin(angle);
  const m = new Float32Array(16);
  m[0] = c;
  m[1] = s;
  m[4] = -s;
  m[5] = c;
  m[10] = 1;
  m[15] = 1;
  return m;
}

/** Column-major rotation matrix from quaternion [x, y, z, w] (#217). */
export function rotationFromQuat(q: any) {
  const [x, y, z, w] = q;
  const m = new Float32Array(16);
  m[0] = 1 - 2 * (y * y + z * z);
  m[1] = 2 * (x * y + z * w);
  m[2] = 2 * (x * z - y * w);
  m[4] = 2 * (x * y - z * w);
  m[5] = 1 - 2 * (x * x + z * z);
  m[6] = 2 * (y * z + x * w);
  m[8] = 2 * (x * z + y * w);
  m[9] = 2 * (y * z - x * w);
  m[10] = 1 - 2 * (x * x + y * y);
  m[15] = 1;
  return m;
}

/** Model matrix: translation * quaternion rotation * scale (#217). */
export function modelMatrixQuat(position: any, quat: any, scaleVec: any) {
  const sv = Array.isArray(scaleVec)
    ? scaleVec
    : [scaleVec, scaleVec, scaleVec];
  return multiply(
    translation(position[0], position[1], position[2]),
    multiply(rotationFromQuat(quat), scale(sv[0], sv[1], sv[2])),
  );
}

/** Column-major scale matrix. */
export function scale(x: any, y: any, z: any) {
  const m = new Float32Array(16);
  m[0] = x;
  m[5] = y;
  m[10] = z;
  m[15] = 1;
  return m;
}

/**
 * glTF 2.0 mesh loader (#46, moved from the M1 demo page into the
 * engine #204; mirrors packages/engine/src/gltf.ts scope): fetches
 * a .gltf + buffer (external .bin or base64 data URI), decodes
 * POSITION/NORMAL float32 VEC3 accessors and uint16/uint32 SCALAR
 * indices, reads pbrMetallicRoughness factors. Returns engine
 * geometry (pos/normal/colour interleaved) + bounds + material.
 */
function legacyGltfFail(msg: any) {
  throw new Error(`gltf: ${msg}`);
}
function legacyDecodeBase64Uri(uri: any) {
  const m = /^data:[^,]*;base64,(.*)$/.exec(uri);
  if (!m) legacyGltfFail(`buffer uri is not a base64 data URI: ${uri}`);
  const bin = atob(m[1]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}
async function resolveBuffer(buf: any, gltfUrl: any) {
  if (buf.uri === undefined)
    legacyGltfFail("buffer has no uri (external buffers not supplied)");
  if (buf.uri.startsWith("data:")) return legacyDecodeBase64Uri(buf.uri);
  const res = await fetch(new URL(buf.uri, gltfUrl));
  if (!res.ok) legacyGltfFail(`buffer fetch ${buf.uri}: HTTP ${res.status}`);
  return res.arrayBuffer();
}
function accessorStart(doc: any, buffers: any, idx: any) {
  const acc = doc.accessors?.[idx];
  if (!acc) legacyGltfFail(`accessor ${idx} not found`);
  if (acc.bufferView === undefined)
    legacyGltfFail(`accessor ${idx} has no bufferView`);
  const bv = doc.bufferViews?.[acc.bufferView];
  if (!bv) legacyGltfFail(`bufferView ${acc.bufferView} not found`);
  const buffer = buffers[bv.buffer];
  if (!buffer) legacyGltfFail(`buffer ${bv.buffer} not resolved`);
  return {
    view: new DataView(buffer),
    start: (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0),
    stride: bv.byteStride ?? 0,
    acc,
  };
}
function legacyReadFloatVec3(doc: any, buffers: any, idx: any) {
  const { view, start, stride, acc } = accessorStart(doc, buffers, idx);
  if (acc.componentType !== 5126 || acc.type !== "VEC3")
    legacyGltfFail(
      `accessor ${idx}: expected float32 VEC3, got ${acc.componentType}/${acc.type}`,
    );
  const step = stride > 0 ? stride : 12;
  const out = new Float32Array(acc.count * 3);
  for (let i = 0; i < acc.count; i++) {
    const o = start + i * step;
    if (o + 12 > view.byteLength)
      legacyGltfFail(`accessor ${idx}: out of bounds at vertex ${i}`);
    out[i * 3] = view.getFloat32(o, true);
    out[i * 3 + 1] = view.getFloat32(o + 4, true);
    out[i * 3 + 2] = view.getFloat32(o + 8, true);
  }
  return out;
}
function legacyReadIndices(doc: any, buffers: any, idx: any) {
  const { view, start, acc } = accessorStart(doc, buffers, idx);
  if (acc.type !== "SCALAR")
    legacyGltfFail(`indices accessor ${idx}: expected SCALAR, got ${acc.type}`);
  const out = new Uint32Array(acc.count);
  if (acc.componentType === 5123) {
    for (let i = 0; i < acc.count; i++) {
      if (start + i * 2 + 2 > view.byteLength)
        legacyGltfFail(`indices accessor ${idx}: out of bounds at ${i}`);
      out[i] = view.getUint16(start + i * 2, true);
    }
  } else if (acc.componentType === 5125) {
    for (let i = 0; i < acc.count; i++) {
      if (start + i * 4 + 4 > view.byteLength)
        legacyGltfFail(`indices accessor ${idx}: out of bounds at ${i}`);
      out[i] = view.getUint32(start + i * 4, true);
    }
  } else
    legacyGltfFail(
      `indices accessor ${idx}: unsupported componentType ${acc.componentType}`,
    );
  return out;
}
function parseGltfMesh(doc: any, buffers: any) {
  if (doc.asset?.version !== "2.0")
    legacyGltfFail(`unsupported glTF version ${doc.asset?.version ?? "(missing)"}`);
  const scene = doc.scenes?.[doc.scene ?? 0];
  const roots =
    scene?.nodes ??
    (doc.nodes
      ? doc.nodes
          .map((_, i) => i)
          .filter((i) => doc.nodes[i].mesh !== undefined)
      : []);
  const queue = [...roots],
    seen = new Set();
  let node = null,
    meshIndex = -1;
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    const n = doc.nodes?.[id];
    if (!n) continue;
    if (n.mesh !== undefined) {
      node = n;
      meshIndex = n.mesh;
      break;
    }
    if (n.children) queue.push(...n.children);
  }
  if (!node) legacyGltfFail("no node with a mesh found in the scene");
  const mesh = doc.meshes?.[meshIndex];
  if (!mesh?.primitives?.length)
    legacyGltfFail(`mesh ${meshIndex} has no primitives`);
  const prim = mesh.primitives[0];
  if (prim.attributes.POSITION === undefined)
    legacyGltfFail("primitive has no POSITION attribute");
  const positions = legacyReadFloatVec3(doc, buffers, prim.attributes.POSITION);
  const vertexCount = positions.length / 3;
  let normals: Float32Array;
  if (prim.attributes.NORMAL !== undefined) {
    normals = legacyReadFloatVec3(doc, buffers, prim.attributes.NORMAL);
    if (normals.length !== positions.length)
      legacyGltfFail("NORMAL count does not match POSITION count");
  } else {
    normals = new Float32Array(positions.length); // flat fallback not needed for Suzanne (has NORMAL); zero normals keep stride valid
  }
  let indices: Uint16Array | Uint32Array;
  if (prim.indices !== undefined) {
    indices = legacyReadIndices(doc, buffers, prim.indices);
    if (indices.length % 3 !== 0)
      legacyGltfFail(
        `indexed primitive has ${indices.length} indices (not a multiple of 3)`,
      );
  } else {
    indices = new Uint32Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) indices[i] = i;
  }
  // Engine geometry layout: pos3 + normal3 + colour3 (white;
  // material baseColor multiplies in the shader).
  const interleaved = new Float32Array(vertexCount * 9);
  for (let v = 0; v < vertexCount; v++) {
    interleaved[v * 9] = positions[v * 3];
    interleaved[v * 9 + 1] = positions[v * 3 + 1];
    interleaved[v * 9 + 2] = positions[v * 3 + 2];
    interleaved[v * 9 + 3] = normals[v * 3];
    interleaved[v * 9 + 4] = normals[v * 3 + 1];
    interleaved[v * 9 + 5] = normals[v * 3 + 2];
    interleaved[v * 9 + 6] = 1;
    interleaved[v * 9 + 7] = 1;
    interleaved[v * 9 + 8] = 1;
  }
  const mat =
    prim.material !== undefined ? doc.materials?.[prim.material] : undefined;
  const pbr = mat?.pbrMetallicRoughness ?? {};
  const parsedMaterial = {
    baseColorFactor:
      pbr.baseColorFactor?.length >= 4
        ? pbr.baseColorFactor.slice(0, 4)
        : [1, 1, 1, 1],
    metallicFactor: pbr.metallicFactor ?? 1,
    roughnessFactor: pbr.roughnessFactor ?? 1,
  };
  const bounds = {
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
  };
  for (let v = 0; v < vertexCount; v++)
    for (let c = 0; c < 3; c++) {
      bounds.min[c] = Math.min(bounds.min[c], positions[v * 3 + c]);
      bounds.max[c] = Math.max(bounds.max[c], positions[v * 3 + c]);
    }
  return {
    name: mesh.name ?? node.name ?? `mesh_${meshIndex}`,
    interleaved,
    indices,
    vertexCount,
    triangleCount: indices.length / 3,
    parsedMaterial,
    bounds,
  };
}

/** Load the first mesh from the first glTF URL that fetches ok. */
export async function loadGltfMesh(urls: any): Promise<any> {
  let doc: any,
    gltfUrl: any = null;
  for (const u of urls) {
    try {
      const res = await fetch(u);
      if (res.ok) {
        doc = await res.json();
        gltfUrl = res.url || new URL(u, (globalThis as any).location.href).href;
        break;
      }
    } catch (e) {
      /* try next */
    }
  }
  if (!doc) gltfFail(`glTF fetch failed: ${urls.join(", ")}`);
  const buffers: any[] = [];
  for (const b of doc.buffers ?? [])
    buffers.push(await resolveBuffer(b, gltfUrl));
  const parsed = parseGltfMesh(doc, buffers);
  return {
    ...parsed,
    geometry: { data: parsed.interleaved, indices: parsed.indices },
  };
}
