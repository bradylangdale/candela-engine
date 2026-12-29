/**
 * Shared runtime for the Candela landing embeds (#267).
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

/** Drag-to-orbit wiring; returns live {yaw, pitch} state. */
export function dragOrbit(canvas, state, yawLimit = 0.85) {
  let dragging = null;
  canvas.addEventListener('pointerdown', (e) => {
    dragging = { x: e.clientX, y: e.clientY };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    state.yaw = Math.max(
      -yawLimit,
      Math.min(yawLimit, state.yaw - (e.clientX - dragging.x) * 0.005),
    );
    state.pitch = Math.max(
      -0.3,
      Math.min(0.6, state.pitch + (e.clientY - dragging.y) * 0.005),
    );
    dragging = { x: e.clientX, y: e.clientY };
  });
  canvas.addEventListener('pointerup', () => {
    dragging = null;
  });
  return state;
}
