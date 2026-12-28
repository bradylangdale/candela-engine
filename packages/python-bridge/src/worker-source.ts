// M4-1 (#176): the Pyodide worker as a Blob source string.
// ADR-004 / decision #175 option A: module-type Blob worker, Pyodide
// v0.27.4 from the jsDelivr CDN via `indexURL`, id-tagged postMessage
// request/response. The `lumen` module is injected into the Python
// namespace before any user code runs. apps/web/python-bridge.html
// carries a JS twin of this source (static pages have no bundler).

/** Pyodide version pinned for the bridge (decision #175). */
export const PYODIDE_VERSION = "v0.27.4";
/** jsDelivr CDN indexURL for the pinned Pyodide build. */
export const PYODIDE_CDN = `https://cdn.jsdelivr.net/pyodide/${PYODIDE_VERSION}/full`;
/** Name of the Python module injected before user code runs. */
export const PYTHON_MODULE = "lumen";

/**
 * Python prelude injected before user code: a `lumen` module with
 * `scene.spawn("box", ...)` returning an object with a `position`
 * get/set property and a `rotate(axis, angle)` method. State lives in
 * a Python-side registry; the worker extracts it after each request
 * and ships it as Float32Array transferables.
 */
export const LUMEN_PYTHON_PRELUDE = `
import types as _types

class _LumenObject:
    def __init__(self, hid, kind):
        self.id = hid
        self.kind = kind
        self._pos = [0.0, 0.0, 0.0]
        self._rot = [0.0, 0.0, 0.0]
    @property
    def position(self):
        return tuple(self._pos)
    @position.setter
    def position(self, value):
        vals = [float(v) for v in value]
        if len(vals) != 3:
            raise ValueError("position must have exactly 3 components")
        self._pos = vals
    def rotate(self, axis, angle_deg):
        idx = {"x": 0, "y": 1, "z": 2}.get(axis)
        if idx is None:
            raise ValueError("axis must be 'x', 'y', or 'z'")
        self._rot[idx] += float(angle_deg)

class _LumenScene:
    def __init__(self):
        self._objects = {}
        self._next = 0
    def spawn(self, kind, position=None, **_kwargs):
        if kind not in ("box", "sphere", "capsule"):
            raise ValueError("unknown kind: %r" % (kind,))
        self._next += 1
        obj = _LumenObject("obj-%d" % self._next, kind)
        if position is not None:
            obj.position = position
        self._objects[obj.id] = obj
        return obj
    def clear(self):
        """Drop every spawned object (script re-run/reset, #202).
        Ids keep counting up, so a re-spawned object never reuses
        an id a previous run handed out."""
        self._objects.clear()
    def state(self):
        return [{"id": o.id, "kind": o.kind,
                 "position": list(o._pos), "rotation": list(o._rot)}
                for o in self._objects.values()]

def _quat_normalize(q):
    n = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]) ** 0.5
    if n == 0.0:
        raise ValueError("quaternion must be non-zero")
    return [v / n for v in q]

def _quat_mul(a, b):
    """Hamilton product a ⊗ b for [x, y, z, w] quaternions."""
    return [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
            a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
            a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
            a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]]

def _quat_from_euler_degrees(x_deg, y_deg, z_deg):
    """Quaternion from Euler angles in degrees, X→Y→Z order."""
    import math as _math
    hx, hy, hz = (_math.radians(d) / 2.0 for d in (x_deg, y_deg, z_deg))
    qx = [_math.sin(hx), 0.0, 0.0, _math.cos(hx)]
    qy = [0.0, _math.sin(hy), 0.0, _math.cos(hy)]
    qz = [0.0, 0.0, _math.sin(hz), _math.cos(hz)]
    return _quat_mul(_quat_mul(qz, qy), qx)

def _integrate_rotation(quat, angvel, dt):
    """Advance a quaternion by world-frame angular velocity over dt."""
    import math as _math
    mag = (angvel[0] ** 2 + angvel[1] ** 2 + angvel[2] ** 2) ** 0.5
    if mag == 0.0 or dt == 0.0:
        return quat
    half = mag * dt / 2.0
    s = _math.sin(half) / mag
    dq = [angvel[0] * s, angvel[1] * s, angvel[2] * s, _math.cos(half)]
    return _quat_normalize(_quat_mul(dq, quat))

class _LumenBody:
    """Rigid body handle returned by lumen.physics.add_body."""
    def __init__(self, hid, kind, size, position, linvel, fixed,
                 rotation=None, angvel=None):
        self.id = hid
        self.kind = kind
        self.size = list(size)
        self.fixed = fixed
        self._pos = [float(v) for v in position]
        self._vel = [float(v) for v in linvel]
        self._quat = _quat_normalize(
            [float(v) for v in rotation] if rotation is not None
            else [0.0, 0.0, 0.0, 1.0])
        self._angvel = ([float(v) for v in angvel] if angvel is not None
                        else [0.0, 0.0, 0.0])
    @property
    def rotation(self):
        return tuple(self._quat)
    @rotation.setter
    def rotation(self, value):
        vals = [float(v) for v in value]
        if len(vals) != 4:
            raise ValueError("rotation must have exactly 4 components")
        self._quat = _quat_normalize(vals)
    @property
    def angvel(self):
        return tuple(self._angvel)
    @angvel.setter
    def angvel(self, value):
        vals = [float(v) for v in value]
        if len(vals) != 3:
            raise ValueError("angvel must have exactly 3 components")
        self._angvel = vals
    @property
    def position(self):
        return tuple(self._pos)
    @position.setter
    def position(self, value):
        vals = [float(v) for v in value]
        if len(vals) != 3:
            raise ValueError("position must have exactly 3 components")
        self._pos = vals
    @property
    def velocity(self):
        return tuple(self._vel)
    @velocity.setter
    def velocity(self, value):
        vals = [float(v) for v in value]
        if len(vals) != 3:
            raise ValueError("velocity must have exactly 3 components")
        self._vel = vals
    # Alias matching PhysicsWorld.addBody's linvel option name.
    linvel = velocity

def _body_radius(body):
    """Contact radius approximation: sphere -> radius, box -> half
    max extent, capsule -> max(halfHeight, radius). Mirrors the
    PhysicsRegistry approximation on the TS side (plan.ts). Used
    only for pairs with no box; box pairs resolve as AABBs below,
    so a wide fixed floor is a floor, not a giant sphere."""
    s = body.size
    if body.kind == "sphere":
        return float(s[0])
    if body.kind == "capsule":
        return float(max(s[0], s[1]))
    return float(max(s)) / 2.0

def _half_extents(body):
    """AABB half extents per axis for box-pair contact resolution."""
    s = body.size
    if body.kind == "box":
        return [float(s[0]) / 2.0, float(s[1]) / 2.0, float(s[2]) / 2.0]
    if body.kind == "capsule":
        r = float(s[1])
        return [r, float(s[0]) + r, r]
    r = float(s[0])
    return [r, r, r]

class _LumenPhysics:
    """Fixed-step (1/60) body simulation backing lumen.physics.
    Dynamic bodies fall under gravity and integrate velocity; contact
    pairs dispatch CollisionEvent / ContactForceEvent shapes identical
    to packages/physics (type/added/bodyA/bodyB, total/max force)."""
    GRAVITY = (0.0, -9.81, 0.0)
    FIXED_STEP = 1.0 / 60.0
    MAX_STEPS = 5
    def __init__(self):
        self._bodies = {}
        self._next = 0
        self._contacts = set()
        self._collision_handlers = []
        self._force_handlers = []
        self._accumulator = 0.0
        self.step_count = 0
    def add_body(self, kind, size, position=None, linvel=None, fixed=False,
                 rotation=None, angvel=None):
        if kind not in ("box", "sphere", "capsule"):
            raise ValueError("unknown kind: %r" % (kind,))
        size = [float(v) for v in size]
        if not size or any(v <= 0 for v in size):
            raise ValueError("size must contain only positive numbers")
        expected = {"box": 3, "sphere": 1, "capsule": 2}[kind]
        if len(size) != expected:
            raise ValueError("%s size must have %d component(s)" % (kind, expected))
        self._next += 1
        body = _LumenBody("body-%d" % self._next, kind, size,
                          position or (0.0, 0.0, 0.0),
                          linvel or (0.0, 0.0, 0.0), bool(fixed),
                          rotation=rotation, angvel=angvel)
        self._bodies[body.id] = body
        return body
    def get_position(self, body_id):
        return self._bodies[body_id].position
    def get_velocity(self, body_id):
        return self._bodies[body_id].velocity
    def set_velocity(self, body_id, velocity):
        self._bodies[body_id].velocity = velocity
    def get_rotation(self, body_id):
        return self._bodies[body_id].rotation
    def set_rotation(self, body_id, rotation):
        self._bodies[body_id].rotation = rotation
    def get_angvel(self, body_id):
        return self._bodies[body_id].angvel
    def set_angvel(self, body_id, angvel):
        self._bodies[body_id].angvel = angvel
    def rotation_from_euler_degrees(self, x_deg, y_deg, z_deg):
        return tuple(_quat_from_euler_degrees(x_deg, y_deg, z_deg))
    def on_event(self, event, handler):
        if event == "collision":
            self._collision_handlers.append(handler)
        elif event == "contact-force":
            self._force_handlers.append(handler)
        else:
            raise ValueError("unknown physics event: %r" % (event,))
    def clear_handlers(self):
        """Drop all physics event handlers (dev hot reload, #178)."""
        self._collision_handlers.clear()
        self._force_handlers.clear()
    def clear(self):
        """Drop every body and contact (script re-run/reset): the
        next run starts from an empty world, no stacked bodies.
        Ids keep counting up, like scene.clear()."""
        self._bodies.clear()
        self._contacts.clear()
        self._accumulator = 0.0
        self.step_count = 0
    def state(self):
        return [{"id": b.id, "kind": b.kind, "size": list(b.size),
                 "position": list(b._pos), "velocity": list(b._vel),
                 "rotation": list(b._quat), "angvel": list(b._angvel),
                 "fixed": b.fixed} for b in self._bodies.values()]
    def step(self, dt):
        """Advance by dt seconds in whole 1/60 fixed steps (max 5)."""
        if dt < 0:
            raise ValueError("dt must be non-negative")
        self._accumulator += float(dt)
        steps = 0
        while self._accumulator >= self.FIXED_STEP and steps < self.MAX_STEPS:
            self._fixed_step()
            self._accumulator -= self.FIXED_STEP
            steps += 1
            self.step_count += 1
        if steps == self.MAX_STEPS and self._accumulator >= self.FIXED_STEP:
            self._accumulator = 0.0
        return steps
    advance = step
    def _fixed_step(self):
        h = self.FIXED_STEP
        for b in self._bodies.values():
            if b.fixed:
                continue
            b._vel[1] += self.GRAVITY[1] * h
            for i in range(3):
                b._pos[i] += b._vel[i] * h
            b._quat = _integrate_rotation(b._quat, b._angvel, h)
        bodies = list(self._bodies.values())
        for i in range(len(bodies)):
            for j in range(i + 1, len(bodies)):
                self._resolve_pair(bodies[i], bodies[j])
    def _resolve_pair(self, a, b):
        # Contact normal points from b to a; penetration is how far
        # the pair overlaps along it. Box pairs resolve as AABBs
        # (min-overlap axis) so boxes rest flat on a wide floor;
        # other pairs keep the sphere approximation.
        d = [a._pos[i] - b._pos[i] for i in range(3)]
        if a.kind == "box" and b.kind == "box":
            ha, hb = _half_extents(a), _half_extents(b)
            overlap = [ha[i] + hb[i] - abs(d[i]) for i in range(3)]
            if min(overlap) <= 0:
                penetration, normal = 0.0, None
            else:
                axis = overlap.index(min(overlap))
                penetration = overlap[axis]
                normal = [0.0, 0.0, 0.0]
                normal[axis] = 1.0 if d[axis] >= 0 else -1.0
        elif a.kind == "box" or b.kind == "box":
            # Sphere/capsule vs box: closest point on the box to the
            # round body's centre. (Treating the round body as an
            # AABB ejected resting spheres sideways once the x/z
            # overlap became the min axis near a floor edge.)
            box, rnd = (a, b) if a.kind == "box" else (b, a)
            hb = _half_extents(box)
            closest = [max(box._pos[i] - hb[i],
                           min(box._pos[i] + hb[i], rnd._pos[i]))
                       for i in range(3)]
            delta = [rnd._pos[i] - closest[i] for i in range(3)]
            dist = (delta[0] * delta[0] + delta[1] * delta[1]
                    + delta[2] * delta[2]) ** 0.5
            radius = _body_radius(rnd)
            penetration = radius - dist
            if penetration <= 0:
                normal = None
            elif dist > 0:
                # Normal points from b to a (pair convention).
                sign = 1.0 if box is b else -1.0
                normal = [sign * delta[i] / dist for i in range(3)]
            else:
                # Centre inside the box: push out along min axis.
                overlap = [hb[i] + radius - abs(rnd._pos[i] - box._pos[i])
                           for i in range(3)]
                axis = overlap.index(min(overlap))
                penetration = overlap[axis]
                sign = 1.0 if box is b else -1.0
                normal = [0.0, 0.0, 0.0]
                normal[axis] = sign * (1.0 if rnd._pos[axis] >= box._pos[axis] else -1.0)
        else:
            dist = (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]) ** 0.5
            penetration = _body_radius(a) + _body_radius(b) - dist
            if penetration <= 0:
                normal = None
            elif dist > 0:
                normal = [d[i] / dist for i in range(3)]
            else:
                normal = [0.0, 1.0, 0.0]
        pair = (a.id, b.id)
        if normal is not None:
            rel_before = [a._vel[i] - b._vel[i] for i in range(3)]
            # Push the dynamic body out along the normal; kill the
            # approaching velocity component (inelastic contact).
            if not a.fixed and not b.fixed:
                for i in range(3):
                    a._pos[i] += normal[i] * penetration / 2.0
                    b._pos[i] -= normal[i] * penetration / 2.0
            elif not a.fixed:
                for i in range(3):
                    a._pos[i] += normal[i] * penetration
            elif not b.fixed:
                for i in range(3):
                    b._pos[i] -= normal[i] * penetration
            for dyn, sign in ((a, 1.0), (b, -1.0)):
                if dyn.fixed:
                    continue
                vn = sum(dyn._vel[i] * normal[i] for i in range(3))
                if sign * vn < 0:
                    for i in range(3):
                        dyn._vel[i] -= normal[i] * vn
            if pair not in self._contacts:
                self._contacts.add(pair)
                approaching = max(0.0, -sum(rel_before[i] * normal[i] for i in range(3)))
                total = round(approaching * 10.0, 3)
                for h in self._collision_handlers:
                    h({"type": "collision", "added": True, "bodyA": a.id, "bodyB": b.id})
                for h in self._force_handlers:
                    h({"type": "contact-force", "bodyA": a.id, "bodyB": b.id,
                       "totalForceMagnitude": total, "maxForceMagnitude": total})
        elif pair in self._contacts:
            self._contacts.discard(pair)
            for h in self._collision_handlers:
                h({"type": "collision", "added": False, "bodyA": a.id, "bodyB": b.id})

class _LumenInput:
    """Event registry backing lumen.input: on(name, handler), emit."""
    def __init__(self):
        self._handlers = {}
    def on(self, name, handler):
        self._handlers.setdefault(name, []).append(handler)
        return handler
    def emit(self, name, payload=None):
        fired = 0
        for h in self._handlers.get(name, []):
            h(payload)
            fired += 1
        return fired
    fire = emit
    def clear(self):
        """Drop all input handlers (dev hot reload, #178)."""
        self._handlers.clear()

class _LumenLight:
    """Key-light state backing lumen.light (M4-4 light playground).
    Scripts drive intensity/color/position; animate handlers may
    animate the state every tick. state() is the readback shape."""
    def __init__(self):
        self._intensity = 1.0
        self._color = [1.0, 1.0, 1.0]
        self._pos = [0.0, 2.0, 0.0]
    def set_intensity(self, value):
        v = float(value)
        if v < 0.0 or v > 10.0:
            raise ValueError("intensity must be in [0, 10]")
        self._intensity = v
    def set_color(self, rgb):
        vals = [float(v) for v in rgb]
        if len(vals) != 3 or any(v < 0.0 or v > 1.0 for v in vals):
            raise ValueError("color must be 3 components in [0, 1]")
        self._color = vals
    def set_position(self, position):
        vals = [float(v) for v in position]
        if len(vals) != 3:
            raise ValueError("position must have exactly 3 components")
        self._pos = vals
    def state(self):
        return {"intensity": self._intensity, "color": list(self._color),
                "position": list(self._pos)}

_tick_handlers = []
def _register_animate(handler):
    """Register an animate tick handler (called every lumen tick)."""
    _tick_handlers.append(handler)
    return handler
def _run_tick(dt):
    """One frame tick: run animate handlers, then step physics.
    Runs in the worker, so the render thread never blocks. Returns
    tick count and handler+step overhead in ms."""
    import time as _time
    t0 = _time.perf_counter()
    for h in list(_tick_handlers):
        h(float(dt))
    _physics.step(float(dt))
    return {"tickCount": _tick_state["count"] + 1,
            "overheadMs": round((_time.perf_counter() - t0) * 1000.0, 3)}

_tick_state = {"count": 0}
_physics = _LumenPhysics()
def _run_tick_counted(dt):
    result = _run_tick(dt)
    _tick_state["count"] = result["tickCount"]
    return result
def _clear_handlers():
    """Unregister every animate/input/physics handler (dev hot reload,
    #178) so the next load rebinds cleanly with no duplicate handlers."""
    _tick_handlers.clear()
    lumen.input.clear()
    _physics.clear_handlers()

lumen = _types.SimpleNamespace(
    scene=_LumenScene(),
    physics=_physics,
    input=_LumenInput(),
    light=_LumenLight(),
    animate=_register_animate,
    _tick=_run_tick_counted,
    _clear_handlers=_clear_handlers,
)
`;

/** Build the worker source: import pyodide, inject `lumen`, serve requests. */
export function buildWorkerSource(indexURL: string = PYODIDE_CDN): string {
  return `
const CDN = ${JSON.stringify(indexURL)};
const t0 = performance.now();
let py = null, loadMs = null, version = null;
const loadedIds = new Set();

function reportState() {
  // Extract scene state as JSON, then ship transforms as typed arrays.
  const raw = py.runPython(
    "import json; json.dumps(lumen.scene.state())");
  const objects = JSON.parse(raw);
  const positions = new Float32Array(objects.length * 3);
  const rotations = new Float32Array(objects.length * 3);
  objects.forEach((o, i) => {
    positions[i * 3] = o.position[0]; positions[i * 3 + 1] = o.position[1]; positions[i * 3 + 2] = o.position[2];
    rotations[i * 3] = o.rotation[0]; rotations[i * 3 + 1] = o.rotation[1]; rotations[i * 3 + 2] = o.rotation[2];
  });
  const physicsRaw = py.runPython(
    "import json; json.dumps(lumen.physics.state())");
  return { objects, positions, rotations, physics: JSON.parse(physicsRaw) };
}

async function init() {
  const { loadPyodide } = await import(CDN + '/pyodide.mjs');
  py = await loadPyodide({ indexURL: CDN });
  loadMs = Math.round(performance.now() - t0);
  version = py.versionString || py.version || '0.27.4';
  py.runPython(${JSON.stringify(LUMEN_PYTHON_PRELUDE)});
  ready = true;
  for (const e of queue) void handle(e);
  queue.length = 0;
}

init().catch(e => postMessage({ id: 0, ok: false, loadMs: Math.round(performance.now() - t0), error: String(e && e.message || e) }));
let ready = false;
const queue = [];
onmessage = (e) => { if (!ready) { queue.push(e); return; } void handle(e); };
async function handle(e) {
  const { id, kind, source, loadId, dt, name, payload } = e.data || {};
  if (!py) {
    postMessage({ id, ok: false, error: 'pyodide not ready' });
    return;
  }
  try {
    if (kind === 'ping') {
      postMessage({ id, ok: true, loadMs, version });
      return;
    }
    if (kind === 'load') {
      // Load hook runs exactly once per loadId.
      if (loadId && loadedIds.has(loadId)) {
        postMessage({ id, ok: true, loadHookCount: 1, skipped: true });
        return;
      }
      await py.runPythonAsync(source);
      if (loadId) loadedIds.add(loadId);
      const state = reportState();
      postMessage(
        { id, ok: true, loadHookCount: 1, state: state.objects,
          physics: state.physics,
          positions: state.positions, rotations: state.rotations },
        [state.positions.buffer, state.rotations.buffer]);
      return;
    }
    if (kind === 'run') {
      const value = await py.runPythonAsync(source);
      const state = reportState();
      postMessage(
        { id, ok: true, result: value === undefined ? null : String(value),
          state: state.objects, physics: state.physics,
          positions: state.positions, rotations: state.rotations },
        [state.positions.buffer, state.rotations.buffer]);
      return;
    }
    if (kind === 'tick') {
      // One frame: animate handlers run, physics steps fixed-step,
      // all inside the worker so the render thread never blocks.
      const raw = await py.runPythonAsync(
        "import json; json.dumps(lumen._tick(" + JSON.stringify(Number(dt) || 1/60) + "))");
      const tick = JSON.parse(String(raw));
      const state = reportState();
      postMessage(
        { id, ok: true, tickCount: tick.tickCount, overheadMs: tick.overheadMs,
          physics: state.physics,
          positions: state.positions, rotations: state.rotations },
        [state.positions.buffer, state.rotations.buffer]);
      return;
    }
    if (kind === 'event') {
      const raw = await py.runPythonAsync(
        "import json; json.dumps({'handlerCount': lumen.input.emit(" +
        JSON.stringify(name) + ", " + JSON.stringify(payload ?? null) + ")})");
      const fired = JSON.parse(String(raw));
      postMessage({ id, ok: true, handlerCount: fired.handlerCount });
      return;
    }
    if (kind === 'clear-handlers') {
      // Dev hot reload (#178): unregister all handlers before the
      // next load rebinds them — no duplicate tick/event handlers.
      await py.runPythonAsync('lumen._clear_handlers()');
      postMessage({ id, ok: true });
      return;
    }
    postMessage({ id, ok: false, error: 'unknown kind: ' + kind });
  } catch (err) {
    // Script errors surface as bridge errors, not a hung worker.
    postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
}
`;
}
