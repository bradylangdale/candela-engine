/**
 * Shared runtime for the Candela landing embeds (#267).
 *
 * Palette is the approved mockup's pastel poster palette (muted
 * magenta #b83a6e, periwinkle #7d8cff, horizon red #e63a4e, rose
 * #f2a7c3, cream #f3ead8 on true black) — no saturated pink.
 * Every embed gets drag-orbit + wheel/pinch zoom cameras and the
 * real point-light cube shadow map (#250/#288) on its light.
 *
 * The live scenes import the real engine artifacts as siblings of
 * the built homepage: scripts/build-docs.py copies apps/web/engine.js
 * and apps/web/physics.js (plus the Rapier vendor tree physics.js
 * imports) to the site root next to index.html. Nothing here
 * re-implements rendering or physics — createEngineRenderer and
 * PhysicsWorld are the engine's own surfaces, exactly as the demo
 * pages use them.
 */

let enginePromise = null;
let physicsPromise = null;

function siblingUrl(name) {
  // Landing is the site root; resolve against the page URL so the
  // Pages base path (whatever it is) is honoured without hardcoding.
  return new URL(name, window.location.href).href;
}

export function loadEngine() {
  if (!enginePromise) {
    enginePromise = import(/* @vite-ignore */ siblingUrl('engine.js'));
  }
  return enginePromise;
}

export function loadPhysics() {
  if (!physicsPromise) {
    physicsPromise = import(/* @vite-ignore */ siblingUrl('physics.js'));
  }
  return physicsPromise;
}

export const reducedMotion = () =>
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Run `frame(now, dt)` on rAF only while `el` is on screen and the
 * tab is visible; pause offscreen so four live scenes never burn
 * CPU below the fold. Returns a stop function.
 */
export function visibleLoop(el, frame) {
  let raf = 0;
  let visible = false;
  let last = performance.now();
  const tick = (now) => {
    raf = 0;
    if (!visible || document.hidden) return;
    const dt = Math.min(0.1, Math.max(0.001, (now - last) / 1000));
    last = now;
    frame(now, dt);
    raf = requestAnimationFrame(tick);
  };
  const kick = () => {
    if (visible && !document.hidden && !raf) {
      last = performance.now();
      raf = requestAnimationFrame(tick);
    }
  };
  const observer = new IntersectionObserver(
    (entries) => {
      visible = entries.some((e) => e.isIntersecting);
      kick();
    },
    { rootMargin: '80px' },
  );
  observer.observe(el);
  document.addEventListener('visibilitychange', kick);
  return () => {
    observer.disconnect();
    document.removeEventListener('visibilitychange', kick);
    if (raf) cancelAnimationFrame(raf);
  };
}

/** Fire `fn` once when `el` first approaches the viewport. */
export function whenNear(el, fn) {
  const observer = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        observer.disconnect();
        fn();
      }
    },
    { rootMargin: '320px' },
  );
  observer.observe(el);
}

/** Merge a section report into window.__candelaLanding. */
export function publishLanding(section, state) {
  const root = window.__candelaLanding ?? {};
  root[section] = { ...(root[section] ?? {}), ...state };
  window.__candelaLanding = root;
}

/** White-vertex unit cube so mesh colour equals albedo exactly. */
export function albedoCube(engine) {
  const cube = engine.cubeGeometry(0.5);
  for (let v = 0; v < cube.data.length; v += 9) {
    cube.data[v + 6] = 1;
    cube.data[v + 7] = 1;
    cube.data[v + 8] = 1;
  }
  return cube;
}

/** Engine mesh for an axis-aligned box {min, max, albedo, emissive?}. */
export function boxMesh(engine, cube, box) {
  const size = [0, 1, 2].map((i) => box.max[i] - box.min[i]);
  const centre = [0, 1, 2].map((i) => (box.min[i] + box.max[i]) / 2);
  return {
    geometry: cube,
    model: engine.multiply(
      engine.translation(...centre),
      engine.scale(...size),
    ),
    color: box.albedo,
    emissive: box.emissive ?? [0, 0, 0],
  };
}

/** Orbit camera matrices around a target. */
export function orbitCamera(engine, canvas, target, dist, yaw, pitch, fov = 0.92) {
  const eye = [
    target[0] + dist * Math.cos(pitch) * Math.sin(yaw),
    target[1] + dist * Math.sin(pitch),
    target[2] + dist * Math.cos(pitch) * Math.cos(yaw),
  ];
  const vp = engine.multiply(
    engine.perspective(fov, canvas.width / canvas.height, 0.1, 60),
    engine.lookAt(eye, target, [0, 1, 0]),
  );
  return { eye, vp };
}

/**
 * Drag-to-orbit + zoom wiring for every landing canvas; returns
 * live {yaw, pitch, dist} state. Pointer events cover mouse and
 * touch; two-pointer pinch and wheel zoom (wheel only with
 * ctrl/meta or after the canvas has focus, so page scroll is
 * never hijacked on the way past a demo).
 */
export function dragOrbit(canvas, state, yawLimit = 0.85) {
  state.dist = state.dist ?? 1;
  const pointers = new Map();
  let pinchDist = 0;
  canvas.style.touchAction = 'none';
  canvas.style.cursor = 'grab';
  canvas.tabIndex = 0;
  canvas.addEventListener('pointerdown', (e) => {
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    canvas.setPointerCapture(e.pointerId);
    canvas.style.cursor = 'grabbing';
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    if (pointers.size === 2) {
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinchDist > 0) {
        state.dist = Math.max(0.45, Math.min(1.9,
          state.dist * pinchDist / Math.max(1, d)));
      }
      pinchDist = d;
      return;
    }
    state.yaw = Math.max(-yawLimit, Math.min(yawLimit,
      state.yaw - (e.clientX - prev.x) * 0.005));
    state.pitch = Math.max(-0.25, Math.min(0.85,
      state.pitch + (e.clientY - prev.y) * 0.005));
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  });
  const release = (e) => {
    pointers.delete(e.pointerId);
    pinchDist = 0;
    if (!pointers.size) canvas.style.cursor = 'grab';
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey &&
        document.activeElement !== canvas) return;
    e.preventDefault();
    state.dist = Math.max(0.45, Math.min(1.9,
      state.dist * (e.deltaY > 0 ? 1.09 : 0.92)));
  }, { passive: false });
  canvas.addEventListener('keydown', (e) => {
    const step = 0.08;
    if (e.key === 'ArrowLeft') state.yaw -= step;
    else if (e.key === 'ArrowRight') state.yaw += step;
    else if (e.key === 'ArrowUp') state.pitch += step;
    else if (e.key === 'ArrowDown') state.pitch -= step;
    else if (e.key === '+' || e.key === '=') state.dist *= 0.92;
    else if (e.key === '-') state.dist *= 1.09;
    else return;
    state.yaw = Math.max(-yawLimit, Math.min(yawLimit, state.yaw));
    state.pitch = Math.max(-0.25, Math.min(0.85, state.pitch));
    state.dist = Math.max(0.45, Math.min(1.9, state.dist));
    e.preventDefault();
  });
  return state;
}

/** Point-light cube shadow options (#250) sized to a scene. */
export const shadowOpts = (far = 14) => ({
  mapSize: 1024, bias: 0.0015, normalBias: 0.02, near: 0.05, far,
});

/** Red-to-blue poster gradient stops (sRGB-ish albedo values). */
export const GRADIENT_STOPS = [
  [0.90, 0.23, 0.31], [0.72, 0.23, 0.43],
  [0.49, 0.55, 1.0], [0.56, 0.81, 1.0],
];

/** Random colour sampled along the red-to-blue gradient. */
export function randomGradientColor() {
  const t = Math.random() * (GRADIENT_STOPS.length - 1);
  const i = Math.min(GRADIENT_STOPS.length - 2, Math.floor(t));
  const f = t - i;
  return GRADIENT_STOPS[i].map(
    (c, k) => c + (GRADIENT_STOPS[i + 1][k] - c) * f);
}

/** Whitish floor albedo for the physics demos (catches GI bleeding). */
export const FLOOR_ALBEDO = [0.93, 0.92, 0.90];

/**
 * Real-time GI for the open physics demos: probe grid over the
 * whitish floor, capture refreshed (throttled) with the dynamic
 * boxes' AABBs + gradient albedos so colour bleeding tracks the
 * bodies. Same midpoint point light as the hero.
 */
export function makeSceneGI(engine, light) {
  const floor = { min: [-5, -0.7, -5], max: [5, -0.5, 5],
    albedo: FLOOR_ALBEDO };
  const gi = engine.createGIProbeGrid({
    boxes: [floor],
    light,
    origin: [-3, -0.25, -3], spacing: [0.75, 0.75, 0.75],
    dims: [9, 5, 9], bounces: 2, samples: 96, probesPerFrame: 160,
  });
  const grid = gi.grid;
  const submission = {
    origin: grid.origin, spacing: grid.spacing, dims: grid.dims,
    coefficients: grid.coefficients, version: grid.version,
    intensity: 1.3,
  };
  let lastCapture = 0;
  return {
    submission,
    update(now, dt, lightNow, dynamicBoxes) {
      if (now - lastCapture > 700) {
        lastCapture = now;
        gi.refreshCapture([floor, ...dynamicBoxes]);
      }
      gi.setLights([lightNow]);
      gi.update(dt);
      submission.version = grid.version;
    },
  };
}
