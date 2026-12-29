// M4-1 (#176): the Pyodide worker as a Blob source string.
// ADR-004 / decision #175 option A: module-type Blob worker, Pyodide
// v0.27.4 from the jsDelivr CDN via `indexURL`, id-tagged postMessage
// request/response. The `candela` module is injected into the Python
// namespace before any user code runs. apps/web/python-bridge.html
// carries a JS twin of this source (static pages have no bundler).

/** Pyodide version pinned for the bridge (decision #175). */
export const PYODIDE_VERSION = "v0.27.4";
/** jsDelivr CDN indexURL for the pinned Pyodide build. */
export const PYODIDE_CDN = `https://cdn.jsdelivr.net/pyodide/${PYODIDE_VERSION}/full`;
/** Name of the Python module injected before user code runs. */
export const PYTHON_MODULE = "candela";

/**
 * Python prelude injected before user code: a `candela` module with
 * scene spawn/move/rotate, light, input, animate, and full Rapier
 * physics (#217) delegating synchronously to the JS backend the
 * worker injects as `_candela_physics_backend` (real PhysicsWorld +
 * Rapier WASM co-located in the worker — no fake Python sim).
 */
export const CANDELA_PYTHON_PRELUDE = `
import types as _types

class _CandelaObject:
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

class _CandelaScene:
    def __init__(self):
        self._objects = {}
        self._next = 0
    def spawn(self, kind, position=None, **_kwargs):
        if kind not in ("box", "sphere", "capsule"):
            raise ValueError("unknown kind: %r" % (kind,))
        self._next += 1
        obj = _CandelaObject("obj-%d" % self._next, kind)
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

import json as _json

def _physics_backend():
    """The real Rapier-backed JS backend injected by the worker
    (#217). No fake Python sim: without the backend, physics calls
    fail loudly instead of silently simulating wrong."""
    backend = globals().get("_candela_physics_backend")
    if backend is None:
        raise RuntimeError(
            "candela.physics backend not injected: the worker must load "
            "physics.js (Rapier) and set _candela_physics_backend")
    return backend

def _pcall(method, *args):
    """Synchronous JSON dispatch into the JS PhysicsWorld backend."""
    raw = _physics_backend().call(method, _json.dumps(list(args)))
    return _json.loads(raw) if raw is not None else None

def _vec3(value, name="value"):
    vals = [float(v) for v in value]
    if len(vals) != 3:
        raise ValueError("%s must have exactly 3 components" % name)
    return vals

def _quat(value):
    vals = [float(v) for v in value]
    if len(vals) != 4:
        raise ValueError("rotation quaternion must be [x, y, z, w]")
    return vals

# snake_case Python option -> camelCase PhysicsWorld option.
_BODY_OPTION_KEYS = {
    "position": "position", "rotation": "rotation",
    "euler_deg": "eulerDeg", "linvel": "linvel", "angvel": "angvel",
    "fixed": "fixed", "body_type": "bodyType",
    "gravity_scale": "gravityScale",
    "linear_damping": "linearDamping",
    "angular_damping": "angularDamping", "ccd": "ccd",
    "can_sleep": "canSleep", "sleeping": "sleeping",
    "lock_translations": "lockTranslations",
    "lock_rotations": "lockRotations",
    "enabled_translations": "enabledTranslations",
    "enabled_rotations": "enabledRotations",
    "dominance_group": "dominanceGroup", "density": "density",
    "mass": "mass", "additional_mass": "additionalMass",
    "friction": "friction", "restitution": "restitution",
    "friction_combine": "frictionCombine",
    "restitution_combine": "restitutionCombine", "sensor": "sensor",
    "collision_groups": "collisionGroups",
    "solver_groups": "solverGroups", "contact_skin": "contactSkin",
    "enabled": "enabled", "points": "points", "vertices": "vertices",
    "indices": "indices", "heights": "heights", "rows": "rows",
    "cols": "cols", "scale": "scale", "a": "a", "b": "b", "c": "c",
    "normal": "normal",
}

def _body_options(kwargs):
    options = {}
    for key, value in kwargs.items():
        camel = _BODY_OPTION_KEYS.get(key)
        if camel is None:
            raise TypeError("unknown add_body option: %r" % (key,))
        if isinstance(value, (list, tuple)):
            value = list(value)
        elif isinstance(value, dict):
            value = dict(value)
        options[camel] = value
    return options

class _CandelaBody:
    """Rigid body handle backed by the real Rapier world (#217).

    position/rotation (quaternion [x,y,z,w])/euler_deg/linvel/angvel
    read and write the live body; forces, impulses, sleep, material
    and locks delegate synchronously to the JS backend."""
    def __init__(self, hid, kind, size):
        self.id = hid
        self.kind = kind
        self.size = list(size)
    def _state(self):
        return _pcall("getBodyState", self.id)
    @property
    def fixed(self):
        return self._state()["fixed"]
    @property
    def body_type(self):
        return self._state()["bodyType"]
    @body_type.setter
    def body_type(self, value):
        _pcall("setBodyType", self.id, str(value))
    @property
    def position(self):
        return tuple(_pcall("getPose", self.id))
    @position.setter
    def position(self, value):
        _pcall("setPosition", self.id, _vec3(value, "position"))
    @property
    def rotation(self):
        """Orientation quaternion [x, y, z, w]."""
        return tuple(_pcall("getRotation", self.id))
    @rotation.setter
    def rotation(self, value):
        _pcall("setRotation", self.id, _quat(value))
    @property
    def euler_deg(self):
        """Orientation as XYZ euler angles in degrees."""
        return tuple(_pcall("getEulerDeg", self.id))
    @euler_deg.setter
    def euler_deg(self, value):
        _pcall("setEulerDeg", self.id, _vec3(value, "euler_deg"))
    def rotate(self, axis, angle_deg):
        """Rotate the body about a world axis ('x'/'y'/'z') by degrees."""
        idx = {"x": 0, "y": 1, "z": 2}.get(axis)
        if idx is None:
            raise ValueError("axis must be 'x', 'y', or 'z'")
        euler = list(self.euler_deg)
        euler[idx] += float(angle_deg)
        self.euler_deg = euler
    @property
    def velocity(self):
        return tuple(_pcall("getVelocity", self.id))
    @velocity.setter
    def velocity(self, value):
        _pcall("setLinvel", self.id, _vec3(value, "velocity"))
    linvel = velocity
    @property
    def angvel(self):
        """Angular velocity (rad/s, world axes)."""
        return tuple(_pcall("getAngvel", self.id))
    @angvel.setter
    def angvel(self, value):
        _pcall("setAngvel", self.id, _vec3(value, "angvel"))
    @property
    def mass(self):
        return _pcall("getMass", self.id)
    @property
    def density(self):
        return _pcall("getDensity", self.id)
    @density.setter
    def density(self, value):
        _pcall("setDensity", self.id, float(value))
    @property
    def gravity_scale(self):
        return self._state()["gravityScale"]
    @gravity_scale.setter
    def gravity_scale(self, value):
        _pcall("setGravityScale", self.id, float(value))
    @property
    def sleeping(self):
        return _pcall("isSleeping", self.id)
    @property
    def center_of_mass(self):
        return tuple(_pcall("getCenterOfMass", self.id))
    @property
    def inertia(self):
        return tuple(_pcall("getInertia", self.id))
    @property
    def friction(self):
        return self._state()["friction"]
    @friction.setter
    def friction(self, value):
        _pcall("setFriction", self.id, float(value))
    @property
    def restitution(self):
        return self._state()["restitution"]
    @restitution.setter
    def restitution(self, value):
        _pcall("setRestitution", self.id, float(value))
    @property
    def sensor(self):
        return self._state()["sensor"]
    @sensor.setter
    def sensor(self, value):
        _pcall("setSensor", self.id, bool(value))
    def set_pose(self, position, rotation=None, euler_deg=None):
        if euler_deg is not None:
            _pcall("setEulerDeg", self.id, _vec3(euler_deg, "euler_deg"))
            _pcall("setPosition", self.id, _vec3(position, "position"))
        elif rotation is not None:
            _pcall("setPose", self.id, _vec3(position, "position"),
                   _quat(rotation))
        else:
            _pcall("setPosition", self.id, _vec3(position, "position"))
    def set_next_kinematic_pose(self, position, rotation=None,
                                euler_deg=None):
        if euler_deg is not None:
            rotation = _pcall("quatFromEulerDeg",
                              _vec3(euler_deg, "euler_deg"))
        _pcall("setNextKinematicPose", self.id,
               _vec3(position, "position"),
               _quat(rotation) if rotation is not None
               else list(self.rotation))
    def add_force(self, force):
        _pcall("addForce", self.id, _vec3(force, "force"))
    def add_torque(self, torque):
        _pcall("addTorque", self.id, _vec3(torque, "torque"))
    def add_force_at_point(self, force, point):
        _pcall("addForceAtPoint", self.id, _vec3(force, "force"),
               _vec3(point, "point"))
    def apply_impulse(self, impulse):
        _pcall("applyImpulse", self.id, _vec3(impulse, "impulse"))
    def apply_angular_impulse(self, impulse):
        _pcall("applyAngularImpulse", self.id,
               _vec3(impulse, "impulse"))
    def apply_impulse_at_point(self, impulse, point):
        _pcall("applyImpulseAtPoint", self.id,
               _vec3(impulse, "impulse"), _vec3(point, "point"))
    def reset_forces(self):
        _pcall("resetForces", self.id)
    def sleep(self):
        _pcall("sleep", self.id)
    def wake_up(self):
        _pcall("wakeUp", self.id)
    def set_ccd(self, enabled):
        _pcall("setCcd", self.id, bool(enabled))
    def set_damping(self, linear=None, angular=None):
        _pcall("setDamping", self.id,
               None if linear is None else float(linear),
               None if angular is None else float(angular))
    def lock_translations(self, locked=True):
        _pcall("lockTranslations", self.id, bool(locked))
    def lock_rotations(self, locked=True):
        _pcall("lockRotations", self.id, bool(locked))
    def set_enabled_translations(self, x, y, z):
        _pcall("setEnabledTranslations", self.id,
               [bool(x), bool(y), bool(z)])
    def set_enabled_rotations(self, x, y, z):
        _pcall("setEnabledRotations", self.id,
               [bool(x), bool(y), bool(z)])
    def set_dominance_group(self, group):
        _pcall("setDominanceGroup", self.id, int(group))
    def set_mass(self, mass):
        _pcall("setMass", self.id, float(mass))
    def set_additional_mass(self, mass):
        _pcall("setAdditionalMass", self.id, float(mass))
    def set_collision_groups(self, memberships, filter):
        _pcall("setCollisionGroups", self.id,
               {"memberships": int(memberships), "filter": int(filter)})
    def set_contact_skin(self, thickness):
        _pcall("setContactSkin", self.id, float(thickness))
    def set_enabled(self, enabled):
        _pcall("setEnabled", self.id, bool(enabled))
    def remove(self):
        _pcall("removeBody", self.id)

class _CandelaJoint:
    """Joint handle returned by candela.physics.add_joint."""
    def __init__(self, hid, kind):
        self.id = hid
        self.kind = kind
    def state(self):
        return _pcall("getJointState", self.id)
    def configure_motor(self, target_pos=None, target_vel=None,
                        stiffness=None, damping=None, max_force=None,
                        model=None):
        options = {}
        if target_pos is not None:
            options["targetPos"] = float(target_pos)
        if target_vel is not None:
            options["targetVel"] = float(target_vel)
        if stiffness is not None:
            options["stiffness"] = float(stiffness)
        if damping is not None:
            options["damping"] = float(damping)
        if max_force is not None:
            options["maxForce"] = float(max_force)
        if model is not None:
            options["model"] = str(model)
        _pcall("configureJointMotor", self.id, options)
    def remove(self):
        _pcall("removeJoint", self.id)

_JOINT_OPTION_KEYS = {
    "axis": "axis", "anchor1": "anchor1", "anchor2": "anchor2",
    "limits": "limits", "contacts_enabled": "contactsEnabled",
    "length": "length", "rest_length": "restLength",
    "stiffness": "stiffness", "damping": "damping",
    "axes_mask": "axesMask", "frame1": "frame1", "frame2": "frame2",
}

class _CandelaPhysics:
    """Full Rapier physics via the worker backend (#217): bodies
    with rotation/orientation, joints, queries, events. Fixed-step
    1/60 accumulator in the JS PhysicsWorld."""
    def __init__(self):
        self._handlers = {"collision": [], "contact-force": [],
                          "sensor": []}
        self.step_count = 0
    @property
    def gravity(self):
        return tuple(_pcall("getGravity"))
    @gravity.setter
    def gravity(self, value):
        _pcall("setGravity", _vec3(value, "gravity"))
    def add_body(self, kind, size=None, **kwargs):
        size = [float(v) for v in (size or [])]
        hid = _pcall("addBody", str(kind), size, _body_options(kwargs))
        return _CandelaBody(hid, str(kind), size)
    def remove_body(self, body):
        _pcall("removeBody", body.id if hasattr(body, "id") else body)
    def get_body(self, body_id):
        state = _pcall("getBodyState", body_id)
        return _CandelaBody(state["id"], state["kind"],
                          state.get("size") or [])
    def add_joint(self, kind, body_a, body_b, multibody=False, **kwargs):
        options = {}
        for key, value in kwargs.items():
            camel = _JOINT_OPTION_KEYS.get(key)
            if camel is None:
                raise TypeError("unknown joint option: %r" % (key,))
            options[camel] = list(value) if isinstance(
                value, (list, tuple)) else value
        method = "addMultibodyJoint" if multibody else "addImpulseJoint"
        hid = _pcall(method,
                     body_a.id if hasattr(body_a, "id") else body_a,
                     body_b.id if hasattr(body_b, "id") else body_b,
                     str(kind), options)
        return _CandelaJoint(hid, str(kind))
    def add_impulse_joint(self, kind, body_a, body_b, **kwargs):
        return self.add_joint(kind, body_a, body_b, **kwargs)
    def add_multibody_joint(self, kind, body_a, body_b, **kwargs):
        return self.add_joint(kind, body_a, body_b, multibody=True,
                              **kwargs)
    def remove_joint(self, joint):
        _pcall("removeJoint",
               joint.id if hasattr(joint, "id") else joint)
    def joints(self):
        return _pcall("listJoints")
    def get_position(self, body_id):
        return tuple(_pcall("getPose", body_id))
    def get_rotation(self, body_id):
        return tuple(_pcall("getRotation", body_id))
    def get_velocity(self, body_id):
        return tuple(_pcall("getVelocity", body_id))
    def set_velocity(self, body_id, velocity):
        _pcall("setLinvel", body_id, _vec3(velocity, "velocity"))
    def raycast(self, origin, direction, max_toi=None):
        """Nearest ray hit dict {bodyId, toi, point, normal} or None."""
        return _pcall("raycastHit", _vec3(origin, "origin"),
                      _vec3(direction, "direction"), max_toi)
    def raycast_all(self, origin, direction, max_toi=None):
        return _pcall("raycastAll", _vec3(origin, "origin"),
                      _vec3(direction, "direction"), max_toi)
    def cast_shape(self, kind, size, position, velocity,
                   rotation=None, max_toi=None):
        return _pcall("castShape", str(kind),
                      [float(v) for v in size],
                      _vec3(position, "position"),
                      _quat(rotation) if rotation else [0, 0, 0, 1],
                      _vec3(velocity, "velocity"), max_toi)
    def project_point(self, point):
        return _pcall("projectPoint", _vec3(point, "point"))
    def intersections_with_shape(self, kind, size, position,
                                 rotation=None):
        return _pcall("intersectionsWithShape", str(kind),
                      [float(v) for v in size],
                      _vec3(position, "position"),
                      _quat(rotation) if rotation else [0, 0, 0, 1])
    def on_event(self, event, handler):
        if event not in self._handlers:
            raise ValueError("unknown physics event: %r" % (event,))
        self._handlers[event].append(handler)
        return handler
    def clear_handlers(self):
        for handlers in self._handlers.values():
            handlers.clear()
    def clear(self):
        """Drop every body/joint (script re-run/reset)."""
        _pcall("clear")
        self.step_count = 0
    def state(self):
        return _pcall("listBodyStates")
    def stats(self):
        return _pcall("getStats")
    def step(self, dt):
        if dt < 0:
            raise ValueError("dt must be non-negative")
        result = _pcall("step", float(dt))
        self.step_count += result["steps"]
        for event in result["events"]:
            for handler in list(self._handlers.get(event["type"], [])):
                handler(event)
        return result["steps"]
    advance = step


class _CandelaInput:
    """Event registry backing candela.input: on(name, handler), emit."""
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

class _CandelaLight:
    """Key-light state backing candela.light (M4-4 light playground).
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
    """Register an animate tick handler (called every candela tick)."""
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
    # Step real physics when the backend is injected (always, in the
    # worker). Without it there is no physics world to step; explicit
    # candela.physics calls still raise rather than fake a sim.
    if globals().get("_candela_physics_backend") is not None:
        _physics.step(float(dt))
    return {"tickCount": _tick_state["count"] + 1,
            "overheadMs": round((_time.perf_counter() - t0) * 1000.0, 3)}

_tick_state = {"count": 0}
_physics = _CandelaPhysics()
def _run_tick_counted(dt):
    result = _run_tick(dt)
    _tick_state["count"] = result["tickCount"]
    return result
def _clear_handlers():
    """Unregister every animate/input/physics handler (dev hot reload,
    #178) so the next load rebinds cleanly with no duplicate handlers."""
    _tick_handlers.clear()
    candela.input.clear()
    _physics.clear_handlers()

candela = _types.ModuleType("candela")
candela.scene = _CandelaScene()
candela.physics = _physics
candela.input = _CandelaInput()
candela.light = _CandelaLight()
candela.animate = _register_animate
candela._tick = _run_tick_counted
candela._clear_handlers = _clear_handlers

# #266 rename shim: 'lumen' stays importable / usable as a global for
# one release after the Candela rename, warning on every attribute
# access. Removal condition: delete this block (and the sys.modules
# entry) in the first release after the rename release ships, once
# in-repo examples/docs use 'candela' (they already do) — no silent
# hard break before then.
import sys as _sys
import warnings as _warnings

class _LumenAliasModule(_types.ModuleType):
    def __getattr__(self, name):
        _warnings.warn(
            "the 'lumen' Python module was renamed to 'candela' "
            "(#266); 'lumen' is a deprecated alias kept for one "
            "release — use 'candela' instead",
            DeprecationWarning, stacklevel=2)
        return getattr(candela, name)

lumen = _LumenAliasModule("lumen")
_sys.modules["candela"] = candela
_sys.modules["lumen"] = lumen
`;

/**
 * JS physics backend factory source (#217), embedded verbatim into
 * worker twins by the demo generators. Wraps the real PhysicsWorld
 * (Rapier) behind one synchronous JSON dispatch entry the Python
 * prelude calls; events queue during stepping and drain per step.
 */
export const PHYSICS_BACKEND_JS = `
function createPhysicsBackend(PhysicsWorld) {
  const world = new PhysicsWorld();
  const sizes = new Map();
  let events = [];
  world.onCollision((e) => events.push(e));
  world.onContactForce((e) => events.push(e));
  if (world.onSensor) world.onSensor((e) => events.push(e));
  return {
    world,
    call(method, argsJson) {
      const args = JSON.parse(argsJson);
      if (method === 'step') {
        events = [];
        const steps = world.advance(args[0]);
        return JSON.stringify({ steps, events });
      }
      const fn = world[method];
      if (typeof fn !== 'function')
        throw new Error('unknown physics method: ' + method);
      let result = fn.apply(world, args);
      if (method === 'addBody') sizes.set(result, args[1]);
      if (method === 'removeBody') sizes.delete(args[0]);
      if (method === 'clear') sizes.clear();
      // Compat: state snapshots carry size + velocity (= linvel),
      // which pre-#217 scripts/demos read.
      const enrich = (b) => b && typeof b === 'object'
        ? { ...b, size: sizes.get(b.id) || [], velocity: b.linvel }
        : b;
      if (method === 'listBodyStates') result = result.map(enrich);
      if (method === 'getBodyState') result = enrich(result);
      return JSON.stringify(result === undefined ? null : result);
    },
  };
}
`;

/** Build the worker source: import pyodide + Rapier physics, inject `candela`, serve requests. */
export function buildWorkerSource(
  indexURL: string = PYODIDE_CDN,
  physicsURL = "./physics.js",
): string {
  return `
const CDN = ${JSON.stringify(indexURL)};
const PHYSICS_URL = ${JSON.stringify(physicsURL)};
${PHYSICS_BACKEND_JS}
const t0 = performance.now();
let py = null, loadMs = null, version = null;
const loadedIds = new Set();

function reportState() {
  // Extract scene state as JSON, then ship transforms as typed arrays.
  const raw = py.runPython(
    "import json; json.dumps(candela.scene.state())");
  const objects = JSON.parse(raw);
  const positions = new Float32Array(objects.length * 3);
  const rotations = new Float32Array(objects.length * 3);
  objects.forEach((o, i) => {
    positions[i * 3] = o.position[0]; positions[i * 3 + 1] = o.position[1]; positions[i * 3 + 2] = o.position[2];
    rotations[i * 3] = o.rotation[0]; rotations[i * 3 + 1] = o.rotation[1]; rotations[i * 3 + 2] = o.rotation[2];
  });
  const physicsRaw = py.runPython(
    "import json; json.dumps(candela.physics.state())");
  return { objects, positions, rotations, physics: JSON.parse(physicsRaw) };
}

async function init() {
  const { loadPyodide } = await import(CDN + '/pyodide.mjs');
  py = await loadPyodide({ indexURL: CDN });
  const physics = await import(PHYSICS_URL);
  py.globals.set('_candela_physics_backend',
    createPhysicsBackend(physics.PhysicsWorld));
  loadMs = Math.round(performance.now() - t0);
  version = py.versionString || py.version || '0.27.4';
  py.runPython(${JSON.stringify(CANDELA_PYTHON_PRELUDE)});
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
        "import json; json.dumps(candela._tick(" + JSON.stringify(Number(dt) || 1/60) + "))");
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
        "import json; json.dumps({'handlerCount': candela.input.emit(" +
        JSON.stringify(name) + ", " + JSON.stringify(payload ?? null) + ")})");
      const fired = JSON.parse(String(raw));
      postMessage({ id, ok: true, handlerCount: fired.handlerCount });
      return;
    }
    if (kind === 'clear-handlers') {
      // Dev hot reload (#178): unregister all handlers before the
      // next load rebinds them — no duplicate tick/event handlers.
      await py.runPythonAsync('candela._clear_handlers()');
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
