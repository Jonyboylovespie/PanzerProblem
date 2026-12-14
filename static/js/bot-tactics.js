// Advanced reasoning used by the hard bot: how opponents are moving, who is
// able to fire right now, where their next shot would travel, and whether a
// shot from the current barrel angle is certain to connect.
import { bulletSpawnPosition, stepBullet } from "./bullet-physics.js";
import { MISILE_SPEED } from "./misile.js";
import { TANK_MOVE_SPEED, TANK_REVERSE_MULTIPLIER, TANK_ROTATION_SPEED } from "./tank-physics.js";

export const WEAPON_SPEEDS = { default: 300, frag: 150, laser: 2700, misile: MISILE_SPEED };
// Server-side projectile lifetimes (app.py WEAPONS). A player can only fire a
// weapon again once their previous projectile of that type is gone.
export const WEAPON_LIFETIMES = { default: 10, frag: 10, laser: 0.75, misile: 7 };
// Missiles home after two seconds; shot validation covers the straight flight.
const SHOT_HORIZON = { default: 2, laser: 0.75, misile: 2 };
const TANK_HIT_RADIUS = 15;
const SELF_RADIUS = 19;
const REVERSE_SPEED = TANK_MOVE_SPEED * TANK_REVERSE_MULTIPLIER;
// A moving tank can change its controls at any instant, so it is assumed to
// "react" immediately; one sitting still must first see the shot coming.
const STATIONARY_REACTION = 0.12;
const PREDICTION_STEP = 1 / 60;

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const angleDifference = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));

// ---------------------------------------------------------------- Ammunition

// Projectiles of `name` matching the weapon type they currently have equipped.
// Frag fragments are a different type and never block the shooter.
export function activeProjectile(world, name, weapon) {
  let best = null;
  for (const [id, bullet] of Object.entries(world.bullets)) {
    if (bullet.shooter !== name || (bullet.weapon_type || "default") !== weapon) continue;
    if (!best || (bullet.lifetime ?? 0) < (best.bullet.lifetime ?? 0)) best = { id, bullet };
  }
  return best;
}

// Whether a tank could pull the trigger right now, and if not, how long until
// the projectile blocking it expires (it may also end sooner on a tank hit).
export function ammoState(world, name) {
  const tank = world.tanks[name];
  if (!tank || tank.alive === false) return { armed: false, rearmIn: Infinity, weapon: "default" };
  const weapon = tank.weapon || "default";
  // A frag in flight is a live detonator: its owner can always act.
  if (weapon === "frag") return { armed: true, rearmIn: 0, weapon };
  const active = activeProjectile(world, name, weapon);
  return active
    ? { armed: false, rearmIn: Math.max(0, active.bullet.lifetime ?? WEAPON_LIFETIMES[weapon] ?? 10), weapon }
    : { armed: true, rearmIn: 0, weapon };
}

// ----------------------------------------------------------- Motion tracking

// Tanks move along their heading at one of three speeds and turn at a fixed
// rate, so heading-relative speed and turn rate describe their motion exactly.
export function createMotionTracker({ window: windowMs = 140 } = {}) {
  const history = new Map();
  return {
    reset() { history.clear(); },
    forget(name) { history.delete(name); },
    observe(name, tank, nowMs) {
      let samples = history.get(name);
      const last = samples?.at(-1);
      // Respawns and teleports invalidate the old samples.
      if (!samples || (last && distance(last, tank) > 40)) { samples = []; history.set(name, samples); }
      if (last && last.time === nowMs) return;
      samples.push({ x: tank.x, y: tank.y, angle: tank.angle, time: nowMs });
      while (samples.length > 2 && nowMs - samples[1].time >= windowMs) samples.shift();
    },
    motion(name, tank) {
      const samples = history.get(name);
      if (!samples || samples.length < 2) return { speed: 0, turn: 0, velocity: { x: 0, y: 0 } };
      const first = samples[0], last = samples.at(-1);
      const elapsed = (last.time - first.time) / 1000;
      if (elapsed <= 0) return { speed: 0, turn: 0, velocity: { x: 0, y: 0 } };
      const heading = first.angle + angleDifference(last.angle, first.angle) / 2;
      let speed = ((last.x - first.x) * Math.cos(heading) + (last.y - first.y) * Math.sin(heading)) / elapsed;
      let turn = angleDifference(last.angle, first.angle) / elapsed;
      // Snap to the discrete controls when the measurement is close.
      for (const value of [TANK_MOVE_SPEED, 0, -REVERSE_SPEED]) if (Math.abs(speed - value) < 25) speed = value;
      speed = Math.max(-REVERSE_SPEED, Math.min(TANK_MOVE_SPEED, speed));
      if (Math.abs(turn) < 0.8) turn = 0;
      else if (Math.abs(turn) > TANK_ROTATION_SPEED * 0.6) turn = Math.sign(turn) * TANK_ROTATION_SPEED;
      const angle = tank?.angle ?? last.angle;
      return { speed, turn, velocity: { x: Math.cos(angle) * speed, y: Math.sin(angle) * speed } };
    },
  };
}

// Simulate a tank's future path under a control model. `controls(time)` returns
// { speed, turn }. Walls stop it exactly like the real collision checks do.
export function predictTankPath(tank, controls, duration, canOccupy) {
  const points = [{ x: tank.x, y: tank.y }];
  const ghost = { ...tank };
  const steps = Math.ceil(duration / PREDICTION_STEP) + 1;
  for (let i = 0; i < steps; i++) {
    const { speed, turn } = controls(i * PREDICTION_STEP);
    if (turn) {
      const turned = { ...ghost, angle: ghost.angle + turn * PREDICTION_STEP };
      if (canOccupy(turned)) ghost.angle = turned.angle;
    }
    if (speed) {
      const moved = { ...ghost, x: ghost.x + Math.cos(ghost.angle) * speed * PREDICTION_STEP,
        y: ghost.y + Math.sin(ghost.angle) * speed * PREDICTION_STEP };
      if (canOccupy(moved)) { ghost.x = moved.x; ghost.y = moved.y; }
    }
    points.push({ x: ghost.x, y: ghost.y });
  }
  return (time) => {
    const index = Math.max(0, Math.min(points.length - 2, Math.floor(time / PREDICTION_STEP)));
    const fraction = Math.max(0, Math.min(1, time / PREDICTION_STEP - index));
    return { x: points[index].x + (points[index + 1].x - points[index].x) * fraction,
      y: points[index].y + (points[index + 1].y - points[index].y) * fraction };
  };
}

// Turning rarely lasts long; assume a turn in progress finishes in 0.3s.
export function observedControls(motion) {
  return (time) => ({ speed: motion.speed, turn: time < 0.3 ? motion.turn : 0 });
}

// Every way the opponent could respond once it notices a shot: stop, or
// drive / reverse after turning for any duration (in 50ms steps), either
// pivoting in place first or turning while already moving.
function evasiveHypotheses(motion, reactAt, horizon) {
  const keep = observedControls(motion);
  const options = [{ speed: 0, turn: 0, turning: 0, pivot: false }];
  for (const speed of [TANK_MOVE_SPEED, -REVERSE_SPEED]) {
    options.push({ speed, turn: 0, turning: 0, pivot: false });
    for (let turning = 0.05; turning < horizon - reactAt + 0.05; turning += 0.05) {
      for (const turn of [-TANK_ROTATION_SPEED, TANK_ROTATION_SPEED]) {
        for (const pivot of [false, true]) options.push({ speed, turn, turning, pivot });
      }
    }
  }
  return options.map(({ speed, turn, turning, pivot }) => (time) => {
    if (time < reactAt) return keep(time);
    const turningNow = time < reactAt + turning;
    return { speed: turningNow && pivot ? 0 : speed, turn: turningNow ? turn : 0 };
  });
}

// Point-of-impact for a curved path: iterate flight time against position.
export function interceptPoint(origin, targetAt, speed, muzzle = 25, maxTime = 2) {
  let time = 0;
  let point = targetAt(0);
  for (let i = 0; i < 6; i++) {
    time = Math.min(maxTime, Math.max(0, distance(origin, point) - muzzle) / speed);
    point = targetAt(time);
  }
  return point;
}

// ------------------------------------------------------------- Shot tracing

// The projectile's path does not depend on where the target goes, so trace it
// once and test any number of target futures against the same segments.
export function traceShot(world, tank, angle, queryWalls, duration = null) {
  const weapon = tank.weapon || "default";
  const speed = WEAPON_SPEEDS[weapon];
  if (!speed || weapon === "frag") return null;
  duration ??= SHOT_HORIZON[weapon];
  const bullet = { ...bulletSpawnPosition({ ...tank, angle }, world.wallRects, queryWalls),
    vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, weapon_type: weapon,
    shooter: "__trace__", age: 0, homing_delay: 2, homing_lifetime: 5, turn_rate: 3.2 };
  // A muzzle pressed into a wall is held back by the server and is unreliable.
  if (distance(bullet, tank) < SELF_RADIUS) return null;
  const dt = Math.min(1 / 60, 5 / speed);
  const segments = [];
  let selfHitAt = Infinity;
  let bounces = 0;
  for (let time = 0; time < duration; time += dt) {
    const from = { x: bullet.x, y: bullet.y };
    const vx = bullet.vx, vy = bullet.vy;
    const next = stepBullet(bullet, dt, world.wallRects, queryWalls);
    if (next.hitWall) break;
    const to = { x: next.nextX, y: next.nextY };
    if (bullet.vx !== vx || bullet.vy !== vy) bounces++;
    segments.push({ from, to, start: time, end: time + dt, bounces });
    // A ricochet returning through the shooter's position before the hit.
    if (selfHitAt === Infinity && segments.length > 3 && sweptMiss(from, to, tank, tank) < SELF_RADIUS) selfHitAt = time;
    bullet.x = to.x; bullet.y = to.y;
  }
  return { segments, selfHitAt, weapon };
}

function sweptMiss(from, to, targetFrom, targetTo) {
  const rx = from.x - targetFrom.x, ry = from.y - targetFrom.y;
  const sx = to.x - targetTo.x - rx, sy = to.y - targetTo.y - ry;
  const t = Math.max(0, Math.min(1, -(rx * sx + ry * sy) / (sx * sx + sy * sy || 1)));
  return Math.hypot(rx + sx * t, ry + sy * t);
}

// First time the traced projectile passes within `radius` of a moving target.
// `delay` is how long after the trigger pull the projectile actually appears
// (network round trip), during which the target keeps moving.
export function hitTime(trace, targetAt, radius = TANK_HIT_RADIUS - 2, delay = 0) {
  if (!trace) return null;
  for (const segment of trace.segments) {
    if (segment.start >= trace.selfHitAt) return null;
    // The game tests each <=5px sub-step's end point (never the spawn point),
    // so a muzzle already past an overlapping tank does not count as a hit.
    if (distance(segment.to, targetAt(segment.end + delay)) < radius) return { time: segment.end, bounces: segment.bounces };
  }
  return null;
}

// Fraction of the opponent's possible reactions that this shot still hits.
// Stops early once the answer relative to `required` is known.
export function shotConfidence(trace, target, motion, canOccupy, { required = 1, delay = 0.05 } = {}) {
  if (!trace) return { confidence: 0, time: null };
  const duration = (trace.segments.at(-1)?.end ?? 0) + delay;
  const likely = hitTime(trace, predictTankPath(target, observedControls(motion), duration, canOccupy), undefined, delay);
  if (!likely) return { confidence: 0, time: null };
  // Before the opponent can react, every reaction is the same path.
  const reactAt = delay + (motion.speed || motion.turn ? 0 : STATIONARY_REACTION);
  if (likely.time + delay <= reactAt) return { confidence: 1, time: likely.time, bounces: likely.bounces };
  const horizon = Math.min(duration, likely.time + delay + 0.1);
  const hypotheses = evasiveHypotheses(motion, reactAt, horizon);
  const allowedMisses = Math.floor((1 - required) * hypotheses.length + 1e-9);
  let hits = 0, misses = 0;
  for (const controls of hypotheses) {
    if (hitTime(trace, predictTankPath(target, controls, horizon, canOccupy), TANK_HIT_RADIUS - 1, delay)) hits++;
    else if (++misses > allowedMisses) break;
  }
  return { confidence: misses > allowedMisses ? hits / hypotheses.length : (hypotheses.length - misses) / hypotheses.length,
    time: likely.time, bounces: likely.bounces };
}

// ------------------------------------------------------------ Lines of fire

// Shots each armed opponent could fire immediately along (and slightly
// around) its barrel, for the dodge planner to keep clear of.
export function phantomShots(world, name, opponents, queryWalls, horizon, exposed = false) {
  const shots = [];
  // Without ammunition of our own, their next shot is the whole fight.
  const offsets = exposed ? [0, -0.12, 0.12, -0.3, 0.3] : [0, -0.12, 0.12];
  for (const [otherName, other] of opponents) {
    const { armed, weapon } = ammoState(world, otherName);
    if (!armed || weapon === "frag") continue;
    const speed = WEAPON_SPEEDS[weapon];
    const reach = speed * Math.min(horizon, WEAPON_LIFETIMES[weapon]) + 60;
    if (weapon !== "laser" && distance(world.tanks[name], other) > reach) continue;
    for (const offset of offsets) {
      const angle = other.angle + offset;
      const spawn = bulletSpawnPosition({ ...other, angle }, world.wallRects, queryWalls);
      shots.push({ x: spawn.x, y: spawn.y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
        lifetime: Math.min(horizon, WEAPON_LIFETIMES[weapon]), weapon_type: weapon, shooter: otherName,
        age: 0, homing_delay: 2, homing_lifetime: 5, turn_rate: 3.2,
        phantom: true, weight: (offset ? 0.15 : 0.35) * (exposed ? 2.5 : 1) });
    }
  }
  return shots;
}

// Whether an opponent's barrel currently points along a clear lane at us.
export function aimedAt(world, shooter, victim, clear) {
  const bearing = Math.atan2(victim.y - shooter.y, victim.x - shooter.x);
  const tolerance = Math.atan2(TANK_HIT_RADIUS + 6, Math.max(1, distance(shooter, victim)));
  return Math.abs(angleDifference(shooter.angle, bearing)) < tolerance + 0.05 && clear(world, shooter, victim, 3);
}

// Every maze cell a loaded laser could reach from where its holder stands,
// at any barrel angle and through any number of ricochets in its lifetime.
// Humans see the same path in the in-game laser preview and can bank it.
export function laserReach(world, holder, queryWalls, rays = 120) {
  const width = world.maze[0].length;
  const cells = new Set();
  const speed = WEAPON_SPEEDS.laser;
  const dt = 30 / speed;
  for (let i = 0; i < rays; i++) {
    const angle = (i / rays) * Math.PI * 2;
    const bullet = { ...bulletSpawnPosition({ ...holder, angle }, world.wallRects, queryWalls),
      vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, weapon_type: "laser" };
    for (let time = 0; time < WEAPON_LIFETIMES.laser; time += dt) {
      const next = stepBullet(bullet, dt, world.wallRects, queryWalls);
      if (next.hitWall) break;
      bullet.x = next.nextX; bullet.y = next.nextY;
      cells.add(index(world, bullet, width));
    }
  }
  return (point) => cells.has(index(world, point, width));
}

// A nearby reachable cell out of every armed opponent's sight, as far as
// possible (by maze path) from them. `threatSearches` are maze searches from
// each threat; cells they reach before we do are never chosen.
export function findCover(world, tank, threats, search, clear, maxSteps = 4, threatSearches = [], reachable = []) {
  if (!threats.length) return null;
  const exposed = (point) => reachable.some((reach) => reach(point)) || threats.some((enemy) => [0, 1, 2, 3, 4].some((i) => {
    const probe = i === 4 ? point : { x: point.x + Math.cos(i * Math.PI / 2) * 14,
      y: point.y + Math.sin(i * Math.PI / 2) * 14 };
    return clear(world, enemy, probe, 1);
  }));
  const width = world.maze[0].length;
  const separation = (index) => threatSearches.length
    ? Math.min(...threatSearches.map((other) => other.distances[index] < 0 ? 99 : other.distances[index])) : 3;
  const here = index(world, tank, width);
  // Safe where we stand: out of sight and at least three cells from anyone.
  if (!exposed(tank) && separation(here) >= 3) return { x: tank.x, y: tank.y, here: true };
  let best = null;
  for (let cell = 0; cell < search.distances.length; cell++) {
    const steps = search.distances[cell];
    if (steps < 0 || steps > maxSteps) continue;
    const away = separation(cell);
    if (away <= steps) continue;
    const point = { x: (cell % width + 0.5) * world.cellSize, y: (Math.floor(cell / width) + 0.5) * world.cellSize };
    const visible = exposed(point);
    const score = steps * 0.6 - Math.min(away, 8) * 1.5 + (visible ? 6 : 0);
    if (!best || score < best.score) best = { ...point, score, exposed: visible };
  }
  return best;
}

function index(world, point, width) {
  const x = Math.max(0, Math.min(width - 1, Math.floor(point.x / world.cellSize)));
  const y = Math.max(0, Math.min(world.maze.length - 1, Math.floor(point.y / world.cellSize)));
  return y * width + x;
}
