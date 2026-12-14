import { createBulletAvoidance } from "./bot-evasion.js";
import { createRicochetPlanner } from "./bot-shooting.js";
import { blastExposed, canLaunchFrag, choosePickup, findFragCover, retreatFrom, shouldDetonateFrag } from "./bot-items.js";
import { DEFAULT_BOT_DIFFICULTY, botSkill } from "./bot-difficulty.js";
import {
  WEAPON_SPEEDS, aimedAt, ammoState, createMotionTracker, findCover, interceptPoint, laserReach, observedControls,
  phantomShots, predictTankPath, shotConfidence, traceShot,
} from "./bot-tactics.js";
import { TANK_MOVE_SPEED, TANK_REVERSE_MULTIPLIER, TANK_ROTATION_SPEED } from "./tank-physics.js";

// Bots obey exactly the same movement limits as human players.
const MOVE_SPEED = TANK_MOVE_SPEED;
const ROTATION_SPEED = TANK_ROTATION_SPEED;
const REVERSE = -TANK_REVERSE_MULTIPLIER;
const BODY_CLEARANCE = 22;
const DIRECTIONS = [
  { x: 1, y: 0, wall: "right", opposite: "left" },
  { x: 0, y: 1, wall: "bottom", opposite: "top" },
  { x: -1, y: 0, wall: "left", opposite: "right" },
  { x: 0, y: -1, wall: "top", opposite: "bottom" },
];

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const angleDifference = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));

export function hasClearPath(from, to, walls, clearance = 0) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  for (const wall of walls) {
    let enter = 0;
    let leave = 1;
    for (const [origin, delta, low, high] of [
      [from.x, dx, wall.x - clearance, wall.x + wall.w + clearance],
      [from.y, dy, wall.y - clearance, wall.y + wall.h + clearance],
    ]) {
      if (Math.abs(delta) < 1e-9) {
        if (origin < low || origin > high) { enter = 2; break; }
      } else {
        const a = (low - origin) / delta;
        const b = (high - origin) / delta;
        enter = Math.max(enter, Math.min(a, b));
        leave = Math.min(leave, Math.max(a, b));
      }
    }
    if (enter <= leave) return false;
  }
  return true;
}

function cellIndex(world, point) {
  const width = world.maze[0].length;
  const x = Math.max(0, Math.min(width - 1, Math.floor(point.x / world.cellSize)));
  const y = Math.max(0, Math.min(world.maze.length - 1, Math.floor(point.y / world.cellSize)));
  return y * width + x;
}

function searchMaze(world, origin) {
  const { maze, cellSize } = world;
  const width = maze[0].length;
  const start = cellIndex(world, origin);
  const parents = new Int32Array(width * maze.length).fill(-1);
  const distances = new Int32Array(parents.length).fill(-1);
  const queue = [start];
  distances[start] = 0;
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    const x = current % width;
    const y = Math.floor(current / width);
    for (const direction of DIRECTIONS) {
      const nx = x + direction.x;
      const ny = y + direction.y;
      const next = ny * width + nx;
      if (nx < 0 || nx >= width || ny < 0 || ny >= maze.length ||
          maze[y][x][direction.wall] || maze[ny][nx][direction.opposite] ||
          distances[next] !== -1) continue;
      parents[next] = current;
      distances[next] = distances[current] + 1;
      queue.push(next);
    }
  }
  return {
    distances,
    pathTo(point) {
      let current = cellIndex(world, point);
      if (distances[current] < 0) return [];
      const path = [];
      while (current !== -1) {
        path.push({
          x: (current % width + 0.5) * cellSize,
          y: (Math.floor(current / width) + 0.5) * cellSize,
        });
        current = parents[current];
      }
      return path.reverse();
    },
  };
}

export function findMazePath(world, from, to) {
  if (!world.maze.length || !world.cellSize) return [];
  return searchMaze(world, from).pathTo(to);
}

export function predictIntercept(origin, target, velocity, speed, muzzleOffset = 0, maxTime = 1.2) {
  const dx = target.x - origin.x;
  const dy = target.y - origin.y;
  const a = velocity.x ** 2 + velocity.y ** 2 - speed ** 2;
  const b = 2 * (dx * velocity.x + dy * velocity.y - speed * muzzleOffset);
  const c = dx ** 2 + dy ** 2 - muzzleOffset ** 2;
  const discriminant = b ** 2 - 4 * a * c;
  let time = 0;
  if (Math.abs(a) < 1e-9) {
    if (b < 0) time = -c / b;
  } else if (discriminant >= 0) {
    const roots = [(-b - Math.sqrt(discriminant)) / (2 * a),
      (-b + Math.sqrt(discriminant)) / (2 * a)].filter((value) => value > 0);
    if (roots.length) time = Math.min(...roots);
  }
  time = Math.min(time, maxTime);
  return { x: target.x + velocity.x * time, y: target.y + velocity.y * time };
}

// Movement uses the same collision functions as human tanks. Decisions are
// separate from sockets so navigation and combat can be simulated directly.
export function createBotController({ move, rotate, canOccupy, queryWalls,
  difficulty = DEFAULT_BOT_DIFFICULTY, random = Math.random }) {
  const skill = botSkill(difficulty);
  let maze = null;
  let route = [];
  let goalKey = null;
  let targetName = null;
  let nextThinkAt = 0;
  let nextShotAt = 0;
  let nextPickupAt = 0;
  let blockedFor = 0;
  let recoveryUntil = 0;
  let driveSpeed = 0;
  let maneuver = null;
  let nextManeuverAt = 0;
  let maneuverSign = 1;
  let pickupGoal = null;
  let coverGoal = null;
  let tacticalGoal = null;
  let ambushAngle = null;
  let lastWeapon = null;
  let lastFragId = null;
  let lastDangerId = null;
  let nextDetonateAt = 0;
  let visibleSince = null;
  let aimOffset = 0;
  let lastShot = null;
  const observations = new Map();
  const tracker = skill.motionTracking ? createMotionTracker() : null;
  const predictTarget = tracker ? (target, name, duration) =>
    predictTankPath(target, observedControls(tracker.motion(name, target)), duration, canOccupy) : null;
  const ricochets = createRicochetPlanner({ canOccupy, queryWalls, clearPath: clear,
    interval: skill.bankInterval ?? 250, predictTarget });
  const avoidance = createBulletAvoidance({
    canOccupy, queryWalls, moveSpeed: MOVE_SPEED, turnSpeed: ROTATION_SPEED,
    predictDriveSpeed: safeDriveSpeed, reverse: REVERSE, ...skill.evasion,
  });

  function clear(world, from, to, padding = 0) {
    const walls = queryWalls ? queryWalls(
      Math.min(from.x, to.x) - padding, Math.min(from.y, to.y) - padding,
      Math.max(from.x, to.x) + padding, Math.max(from.y, to.y) + padding,
    ) : world.wallRects;
    return hasClearPath(from, to, walls, padding);
  }

  function resampleAim() {
    aimOffset = skill.aimError ? (random() * 2 - 1) * skill.aimError : 0;
  }

  function plan(world, tank, opponents, nowMs, name, fragDanger) {
    const search = searchMaze(world, tank);
    const ownAmmo = ammoState(world, name);
    let best = null;
    for (const [otherName, other] of opponents) {
      const previous = observations.get(otherName);
      const elapsed = previous ? (nowMs - previous.time) / 1000 : 0;
      let velocity = { x: 0, y: 0 };
      if (tracker) velocity = tracker.motion(otherName, other).velocity;
      else if (previous && elapsed > 0 && elapsed < 0.8 && distance(previous, other) < 120) {
        velocity = { x: (other.x - previous.x) / elapsed, y: (other.y - previous.y) / elapsed };
        const speed = Math.hypot(velocity.x, velocity.y);
        if (speed > MOVE_SPEED) { velocity.x *= MOVE_SPEED / speed; velocity.y *= MOVE_SPEED / speed; }
      }
      velocity = { x: velocity.x * skill.leadFactor, y: velocity.y * skill.leadFactor };
      observations.set(otherName, { x: other.x, y: other.y, time: nowMs, velocity });
      const steps = search.distances[cellIndex(world, other)];
      if (steps < 0) continue;
      const visible = clear(world, tank, other, 4);
      // A disarmed opponent is the safest one to press.
      const disarmed = tracker && !ammoState(world, otherName).armed ? 1.5 : 0;
      const score = steps + distance(tank, other) / world.cellSize * 0.25 - (visible ? 3 : 0)
        - (otherName === targetName ? 0.8 : 0) - disarmed;
      if (!best || score < best.score) best = { name: otherName, tank: other, steps, visible, score };
    }
    targetName = best?.name ?? null;
    let goal = best?.tank;
    let key = targetName;
    pickupGoal = choosePickup({ world, tank, name, opponents, target: best?.tank,
      search, cellIndex, searchMaze, clear, previousId: pickupGoal?.id, maxSteps: skill.maxPickupSteps,
      bonus: skill.pickupBonus });
    coverGoal = fragDanger ? findFragCover(world, tank, fragDanger, search, clear,
      { lookahead: skill.fragLookahead ?? 0, queryWalls }) : null;
    // While our only projectile is still bouncing around, stay out of sight
    // of anyone who can shoot back, and pre-aim where the target must appear.
    tacticalGoal = null;
    ambushAngle = null;
    // A loaded laser cannot be dodged, so its holder is never faced in the
    // open: wait out of its sight, pre-aimed at the corner it must round.
    const laserLoaded = (otherName) => {
      const ammo = ammoState(world, otherName);
      return ammo.armed && ammo.weapon === "laser";
    };
    const reloading = !ownAmmo.armed && ownAmmo.rearmIn > 0.6;
    if (skill.phantomThreats && (reloading || opponents.some(([otherName]) => laserLoaded(otherName)))) {
      // Threats: lasers, plus (while reloading) anyone who can shoot now or
      // will re-arm before we do.
      const threats = opponents.filter(([otherName, other]) => {
        const steps = search.distances[cellIndex(world, other)];
        if (steps < 0) return false;
        // Banked lasers travel ~2000px: judge by straight-line distance.
        if (laserLoaded(otherName)) return distance(tank, other) < 900;
        const ammo = ammoState(world, otherName);
        return reloading && steps <= 8 && (ammo.armed || ammo.rearmIn < Math.min(ownAmmo.rearmIn, 2.5));
      }).map(([, other]) => other);
      const lasers = opponents.filter(([otherName, other]) => laserLoaded(otherName) && threats.includes(other))
        .map(([, other]) => laserReach(world, other, queryWalls));
      tacticalGoal = findCover(world, tank, threats, search, clear, lasers.length ? 6 : 4,
        threats.map((other) => searchMaze(world, other)), lasers);
      // Nowhere safe from a laser: fight it rather than wait to be shot.
      if (tacticalGoal?.exposed && lasers.length && !reloading) tacticalGoal = null;
      if (tacticalGoal) tacticalGoal.reloading = reloading;
      if (tacticalGoal && best) {
        const approach = searchMaze(world, tacticalGoal).pathTo(best.tank);
        const corner = approach.find((point) => !clear(world, tacticalGoal, point, 4)) ? approach
          .filter((point) => clear(world, tacticalGoal, point, 4)).at(-1) : best.tank;
        if (corner && distance(corner, tacticalGoal) > 5) ambushAngle = Math.atan2(corner.y - tacticalGoal.y, corner.x - tacticalGoal.x);
      }
    }
    if (pickupGoal) { goal = pickupGoal; key = `pickup:${pickupGoal.id}`; tacticalGoal = null; }
    else if (tacticalGoal) { goal = tacticalGoal; key = "cover"; }
    if (coverGoal) { goal = coverGoal; key = "frag-cover"; pickupGoal = null; tacticalGoal = null; }
    const newGoalKey = goal ? `${key}:${cellIndex(world, goal)}` : null;
    if (goal && (newGoalKey !== goalKey || !route.length)) {
      route = tacticalGoal?.here ? [] : search.pathTo(goal);
      if (pickupGoal && distance(route.at(-1), pickupGoal) > 1) route.push({ x: pickupGoal.x, y: pickupGoal.y });
      // Stay on corridor centers at corners; skip a center only if the entire
      // shortcut has room for the tank, including its barrel during turns.
      if (route.length > 1 && clear(world, tank, route[1], BODY_CLEARANCE)) route.shift();
    } else if (!goal) route = [];
    goalKey = newGoalKey;
    nextThinkAt = nowMs + skill.thinkInterval;
  }

  function reposition(world, tank, target, aimAngle, nowMs) {
    if (nowMs < nextManeuverAt) return maneuver;
    nextManeuverAt = nowMs + 650;
    maneuver = null;
    // The turret follows the body. Use the wait between shots to change
    // position, then return to the original intercept aim when ready to fire.
    const range = distance(tank, target);
    for (const side of [maneuverSign, -maneuverSign]) {
      const angle = aimAngle + side * 1.15;
      const drive = range < 125 ? REVERSE : 1;
      const end = { x: tank.x + Math.cos(angle) * 50 * drive,
        y: tank.y + Math.sin(angle) * 50 * drive };
      if (!clear(world, tank, end, BODY_CLEARANCE) || !canOccupy({ ...end, angle })) continue;
      maneuverSign = side;
      maneuver = { angle, drive };
      break;
    }
    // In a narrow corridor, advance or retreat without turning into its walls.
    if (!maneuver) {
      const drive = range < 145 ? REVERSE : 1;
      const end = { x: tank.x + Math.cos(aimAngle) * 40 * drive,
        y: tank.y + Math.sin(aimAngle) * 40 * drive };
      if (clear(world, tank, end, BODY_CLEARANCE)) maneuver = { angle: aimAngle, drive };
    }
    return maneuver;
  }

  function safeDriveSpeed(tank, desiredAngle, requestedSpeed, deltaSeconds, distanceLimit, currentSpeed = driveSpeed) {
    // Test the curved path, not only the endpoint. Brake ahead of tight corners
    // so there is still room to turn instead of wedging the barrel into a wall.
    const horizon = 0.22;
    const slice = horizon / 8;
    // Like a human pressing a key, the requested speed applies immediately.
    const speed = requestedSpeed;
    for (const multiplier of [1, 0.5, 0.25]) {
      const ghost = { ...tank };
      let remaining = distanceLimit;
      let safe = true;
      for (let i = 0; i < 8; i++) {
        const error = angleDifference(desiredAngle, ghost.angle);
        ghost.angle += Math.sign(error) * Math.min(Math.abs(error), ROTATION_SPEED * slice);
        const travel = Math.sign(speed) * Math.min(Math.abs(speed) * multiplier * slice, remaining);
        remaining -= Math.abs(travel);
        ghost.x += Math.cos(ghost.angle) * travel;
        ghost.y += Math.sin(ghost.angle) * travel;
        if (!canOccupy(ghost)) { safe = false; break; }
      }
      if (safe) return speed * multiplier;
    }
    return 0;
  }

  // Perpendicular to an opponent's line of fire, choosing the side with more
  // room, so that dodging needs no turn: just drive forward or back.
  function sideOn(world, tank, target, aimAngle) {
    let best = null;
    for (const angle of [aimAngle + Math.PI / 2, aimAngle - Math.PI / 2]) {
      if (!canOccupy({ ...tank, angle })) continue;
      let room = 0;
      for (const direction of [1, -1]) {
        for (let reach = 10; reach <= 60; reach += 10) {
          const end = { x: tank.x + Math.cos(angle) * reach * direction, y: tank.y + Math.sin(angle) * reach * direction };
          if (!canOccupy({ ...tank, ...end }) || !clear(world, tank, end, BODY_CLEARANCE)) break;
          room += reach;
        }
      }
      const value = room - Math.abs(angleDifference(angle, tank.angle)) * 20;
      if (!best || value > best.value) best = { angle, value };
    }
    return best?.angle ?? null;
  }

  // Hard bots pull the trigger only when a full simulation of the shot from
  // the barrel's current angle connects with an opponent no matter how that
  // opponent moves. `lastShot` records why, for the duel simulator.
  function precisionShot(world, name, tank, opponents, nowMs) {
    const trace = traceShot(world, tank, tank.angle, queryWalls);
    if (!trace) return false;
    for (const [otherName, other] of opponents) {
      // A miss leaves us disarmed for up to ten seconds, so only a shot the
      // opponent cannot escape is taken -- unless trading fire: an armed
      // opponent aiming at us up close, or a loaded laser in sight, will
      // not miss either, so then the first shot wins.
      const enemyAmmo = ammoState(world, otherName);
      const trading = enemyAmmo.armed && ((distance(tank, other) < 110 && aimedAt(world, other, tank, clear)) ||
        (enemyAmmo.weapon === "laser" && clear(world, tank, other, 4)));
      // A long stand-off at close range would otherwise never be resolved.
      const standoff = otherName === targetName && visibleSince !== null && nowMs - visibleSince > 2500 &&
        distance(tank, other) < 130;
      const required = trading ? 0.5 : standoff ? 0.6 : 1;
      const { confidence, time } = shotConfidence(trace, other, tracker.motion(otherName, other), canOccupy, { required });
      if (confidence && confidence >= required && (!trading || confidence === 1 || time < 0.5)) {
        lastShot = { target: otherName, confidence, required, time, distance: distance(tank, other) };
        return true;
      }
    }
    return false;
  }

  return {
    update(world, name, nowMs, deltaSeconds) {
      deltaSeconds = Math.max(0, Math.min(deltaSeconds, 0.05));
      const tank = world.tanks[name];
      // `mode` and `shot` describe the decision for debugging/simulation.
      const result = { changed: false, shoot: false, pickupId: null, mode: null };
      if (!tank || tank.alive === false || !world.maze.length || !world.cellSize) return result;
      if (maze !== world.maze) {
        maze = world.maze;
        route = [];
        goalKey = targetName = null;
        nextThinkAt = recoveryUntil = blockedFor = 0;
        // Observe motion once before firing, so the opening shot can lead a
        // moving opponent instead of immediately wasting the only projectile.
        nextShotAt = nowMs + skill.openingDelay;
        nextPickupAt = 0;
        pickupGoal = coverGoal = tacticalGoal = ambushAngle = null;
        lastWeapon = lastFragId = lastDangerId = null;
        nextDetonateAt = 0;
        driveSpeed = 0;
        maneuver = null;
        nextManeuverAt = 0;
        visibleSince = null;
        resampleAim();
        maneuverSign = [...name].reduce((sum, character) => sum + character.charCodeAt(0), 0) % 2 ? 1 : -1;
        observations.clear();
        tracker?.reset();
        avoidance.reset();
        ricochets.reset();
      }
      const step = MOVE_SPEED * Math.min(deltaSeconds, 0.05);
      const opponents = Object.entries(world.tanks).filter(([otherName, other]) =>
        otherName !== name && other && other.alive !== false);
      if (tracker) for (const [otherName, other] of opponents) tracker.observe(otherName, other, nowMs);
      const weapon = tank.weapon || "default";
      const ownFrags = Object.entries(world.bullets).find(([, bullet]) => bullet.shooter === name && bullet.weapon_type === "frag");
      const activeFrag = ownFrags?.[1];
      const fragId = ownFrags?.[0] ?? null;
      const enemyFragEntry = Object.entries(world.bullets).filter(([, bullet]) => bullet.shooter !== name &&
        bullet.weapon_type === "frag" && distance(tank, bullet) < 170 && blastExposed(world, bullet, tank, clear))
        .sort((a, b) => distance(tank, a[1]) - distance(tank, b[1]))[0];
      const enemyFrag = enemyFragEntry?.[1];
      const fragDanger = enemyFrag || activeFrag;
      const dangerId = enemyFragEntry?.[0] ?? fragId;
      if (dangerId !== lastDangerId) { nextThinkAt = 0; lastDangerId = dangerId; }
      if (fragId !== lastFragId) { nextDetonateAt = 0; nextThinkAt = 0; lastFragId = fragId; }
      const activeShot = Object.values(world.bullets).some((bullet) =>
        bullet.shooter === name && (bullet.weapon_type || "default") === weapon);
      // Re-plan the moment our own projectile disappears and we are armed again.
      if (tacticalGoal?.reloading && !activeShot) nextThinkAt = 0;
      if (nowMs >= nextThinkAt || weapon !== lastWeapon || (pickupGoal && !world.pickups.some((pickup) => pickup.id === pickupGoal.id)) || (targetName &&
          (!world.tanks[targetName] || world.tanks[targetName].alive === false))) {
        plan(world, tank, opponents, nowMs, name, fragDanger);
        lastWeapon = weapon;
      }
      const target = world.tanks[targetName];
      const visible = target && clear(world, tank, target, 4);
      if (visible && visibleSince === null) { visibleSince = nowMs; resampleAim(); }
      else if (!visible) visibleSince = null;
      const velocity = observations.get(targetName)?.velocity || { x: 0, y: 0 };
      let aim = target;
      if (visible) {
        const speed = WEAPON_SPEEDS[weapon] || 300;
        const maxTime = weapon === "frag" ? 3 : 1.2;
        const prediction = tracker
          ? interceptPoint(tank, predictTarget(target, targetName, maxTime), speed, 25, maxTime)
          : predictIntercept(tank, target, velocity, speed, 25, maxTime);
        if ((tracker || clear(world, target, prediction, 15)) && clear(world, tank, prediction, 4)) aim = prediction;
      }
      while (route.length && distance(tank, route[0]) < 5) route.shift();
      // Look through successive waypoints only when the entire shortcut fits
      // the tank. Open stretches no longer require a stop at every cell center.
      while (route.length > 1 && clear(world, tank, route[1], BODY_CLEARANCE)) route.shift();
      let desiredAngle = tank.angle;
      const aimAngle = visible ? Math.atan2(aim.y - tank.y, aim.x - tank.x) + aimOffset : null;
      let drive = 0;
      let travel = step;
      let distanceLimit = Infinity;
      const bankShot = skill.bankShots && !visible && !activeShot && !pickupGoal && !fragDanger && nowMs >= recoveryUntil
        ? ricochets.update(world, tank, target, targetName, velocity, nowMs) : null;
      let mode = "idle";
      if (nowMs < recoveryUntil) {
        mode = "recover";
        drive = REVERSE;
        const behind = { ...tank, x: tank.x + Math.cos(tank.angle) * step * REVERSE,
          y: tank.y + Math.sin(tank.angle) * step * REVERSE };
        if (!canOccupy(behind)) drive = 0.35;
      } else if (fragDanger && !blastExposed(world, fragDanger, tank, clear)) {
        // Stay behind cover while controlling a grenade; do not walk back out
        // into the fragments just to keep aiming at an opponent.
        mode = "frag-hold";
        drive = 0;
      } else if ((coverGoal || pickupGoal || (tacticalGoal && !tacticalGoal.here)) && route.length) {
        mode = coverGoal ? "frag-cover" : pickupGoal ? "pickup" : "cover";
        const waypoint = route[0];
        desiredAngle = Math.atan2(waypoint.y - tank.y, waypoint.x - tank.x);
        drive = 1;
        if (Math.abs(angleDifference(desiredAngle, tank.angle)) > 2.3) { desiredAngle += Math.PI; drive = REVERSE; }
        distanceLimit = distance(tank, waypoint);
        travel = Math.min(step, distanceLimit / Math.abs(drive));
      } else if (tacticalGoal) {
        // In cover: hold still, pre-aimed at the approach.
        mode = "ambush";
        drive = 0;
        if (ambushAngle !== null) desiredAngle = ambushAngle;
      } else if (fragDanger) {
        const retreat = retreatFrom(world, tank, fragDanger, clear, canOccupy, REVERSE);
        if (retreat) { desiredAngle = retreat.angle; drive = retreat.drive; }
      } else if (bankShot) {
        mode = "bank";
        // Settle briefly to aim the bank, then continue moving once it is in
        // flight. A threatened tank will still override this with an escape.
        desiredAngle = bankShot.angle;
      } else if (visible) {
        mode = "engage";
        desiredAngle = aimAngle;
        const range = distance(tank, target);
        let minimum = weapon === "frag" ? 170 : weapon === "laser" ? 120 : 85;
        let maximum = weapon === "frag" ? 300 : weapon === "laser" ? 360 : weapon === "misile" ? 420 : 190;
        // Hard bots only take shots that cannot be escaped, which needs short
        // range. Against an armed opponent, wait side-on at dodging range for
        // them to waste their shot (or for a sure shot to appear); once they
        // are disarmed for long enough to be reached, close in for the kill.
        const pressing = tracker && !activeShot && weapon !== "frag" && weapon !== "laser";
        let posture = null;
        if (pressing) {
          const targetAmmo = ammoState(world, targetName);
          const reachIn = Math.max(0, range - 70) / MOVE_SPEED + 0.35;
          // An opponent whose barrel points well away from us needs time to
          // turn before it can shoot back: as good as disarmed up close.
          const theirTurn = Math.abs(angleDifference(Math.atan2(tank.y - target.y, tank.x - target.x), target.angle));
          const punish = (!targetAmmo.armed && targetAmmo.rearmIn > reachIn) ||
            (theirTurn > 1.2 && weapon === "default");
          const stalemate = visibleSince !== null && nowMs - visibleSince > 5000;
          if (punish || stalemate) { minimum = punish ? 45 : 60; maximum = punish ? 90 : 120; }
          // Too close to dodge: square up and win the draw instead.
          else if (range < 130) { minimum = 0; maximum = 130; }
          else { minimum = 150; maximum = 280; posture = sideOn(world, tank, target, aimAngle); }
        }
        if (posture && range >= minimum && range <= maximum) {
          desiredAngle = posture;
        } else if (range < minimum) {
          const retreat = weapon === "frag" || posture !== null
            ? retreatFrom(world, tank, target, clear, canOccupy, REVERSE) : null;
          if (retreat) { desiredAngle = retreat.angle; drive = retreat.drive; }
          else drive = REVERSE;
        } else if (range > maximum && clear(world, tank, target, BODY_CLEARANCE)) drive = 1;
        else if (range > maximum && pressing && route.length) {
          const waypoint = route[0];
          desiredAngle = Math.atan2(waypoint.y - tank.y, waypoint.x - tank.x);
          drive = 1;
          distanceLimit = distance(tank, waypoint);
          travel = Math.min(step, distanceLimit);
        }
        if (skill.reposition && activeShot && distance(tank, target) >= 85 && distance(tank, target) <= 250) {
          const movement = reposition(world, tank, target, aimAngle, nowMs);
          if (movement) { desiredAngle = movement.angle; drive = movement.drive; }
        } else { maneuver = null; nextManeuverAt = 0; }
      } else if (route.length) {
        mode = "hunt";
        const waypoint = route[0];
        desiredAngle = Math.atan2(waypoint.y - tank.y, waypoint.x - tank.x);
        drive = 1;
        if (Math.abs(angleDifference(desiredAngle, tank.angle)) > 2.3) {
          desiredAngle += Math.PI;
          drive = REVERSE;
        }
        travel = Math.min(step, distance(tank, waypoint) / Math.abs(drive));
        distanceLimit = distance(tank, waypoint);
      }
      // Hard bots also keep clear of where armed opponents could shoot next,
      // except the one they are actively out-drawing in a duel.
      const dueling = !activeShot && visible && weapon !== "frag";
      const phantoms = skill.phantomThreats ? phantomShots(world, name,
        opponents.filter(([otherName]) => !(dueling && otherName === targetName)), queryWalls,
        skill.evasion.horizon, activeShot && weapon !== "frag") : [];
      result.mode = mode;
      const evasion = avoidance.update(world, tank,
        { angle: desiredAngle, drive, distanceLimit }, driveSpeed, nowMs, phantoms);
      if (evasion) {
        result.mode += "+evade";
        desiredAngle = evasion.angle;
        drive = evasion.drive;
        distanceLimit = Infinity;
        travel = step;
        goalKey = null;
        recoveryUntil = 0;
        maneuver = null;
        nextManeuverAt = 0;
      }
      const error = angleDifference(desiredAngle, tank.angle);
      let blocked = false;
      if (Math.abs(error) > 0.005) {
        const turn = Math.sign(error) * Math.min(Math.abs(error), ROTATION_SPEED * deltaSeconds);
        const rotated = rotate(tank, turn);
        result.changed ||= rotated;
        blocked = !rotated;
      }
      // Steer and drive together. Slow down for a large heading change and let collision forecasts enforce corner space.
      const alignment = Math.max(0, Math.cos(angleDifference(desiredAngle, tank.angle)));
      driveSpeed = safeDriveSpeed(tank, desiredAngle, MOVE_SPEED * drive * alignment ** 2, deltaSeconds, distanceLimit);
      const movement = Math.sign(driveSpeed) * Math.min(Math.abs(driveSpeed) * deltaSeconds,
        drive ? travel * Math.abs(drive) : step);
      if (Math.abs(movement) > 0.001) {
        const moved = move(tank, Math.cos(tank.angle) * movement, Math.sin(tank.angle) * movement);
        result.changed ||= moved;
        blocked ||= !moved;
        if (!moved) driveSpeed = 0;
      }
      // A forecast can stop the tank before an actual collision. Treat a
      // sustained aligned stop as blocked too, so it still gets unstuck.
      blocked ||= !!drive && Math.abs(driveSpeed) < 1 && Math.abs(error) < 0.08;
      blockedFor = blocked ? blockedFor + deltaSeconds : 0;
      if (blockedFor > 0.28) {
        recoveryUntil = nowMs + 250;
        goalKey = null;
        route = [];
        nextThinkAt = blockedFor = 0;
      }
      // Remote detonation is independent of the launch cooldown and body aim.
      if (activeFrag && weapon === "frag" && nowMs >= nextDetonateAt && shouldDetonateFrag(world, tank, activeFrag,
          opponents, observations, clear, canOccupy)) {
        result.shoot = true;
        nextDetonateAt = nowMs + 250;
        nextShotAt = nowMs + skill.shotCooldown;
      }
      const reacted = visibleSince !== null && nowMs - visibleSince >= skill.reactionDelay;
      if (!result.shoot && nowMs >= nextShotAt && nowMs >= recoveryUntil && !activeShot) {
        if (skill.precisionFire && weapon !== "frag") {
          // Any opponent, any line (direct or banked), checked every frame.
          result.shoot = precisionShot(world, name, tank, opponents, nowMs);
          if (result.shoot) result.shot = lastShot;
        } else if (!activeFrag && ((visible && reacted) || bankShot) && (!evasion || skill.fireWhileEvading)
            && distance(tank, target) > 40) {
          const muzzle = { x: tank.x + Math.cos(tank.angle) * 25, y: tank.y + Math.sin(tank.angle) * 25 };
          const shotAngle = visible ? aimAngle : bankShot.angle;
          const shotDistance = visible ? distance(tank, aim) : bankShot.length;
          const tolerance = Math.min(skill.aimTolerance, Math.atan2(10, shotDistance) + (skill.aimTolerance - 0.10));
          if (Math.abs(angleDifference(shotAngle, tank.angle)) < tolerance) {
            // Check the lane the barrel actually points along (easy bots aim off).
            const shotPoint = { x: tank.x + Math.cos(shotAngle) * shotDistance, y: tank.y + Math.sin(shotAngle) * shotDistance };
            result.shoot = visible ? clear(world, tank, muzzle, 4) && clear(world, muzzle, shotPoint, 4)
              : ricochets.canFire(world, tank, target, velocity, targetName);
            if (result.shoot && weapon === "frag" && !canLaunchFrag(world, tank, target, velocity, clear, canOccupy, queryWalls)) {
              result.shoot = false;
              nextShotAt = nowMs + 200;
            }
          }
        }
        if (result.shoot) { nextShotAt = nowMs + skill.shotCooldown; resampleAim(); }
      }
      if (nowMs >= nextPickupAt && weapon === "default" && !activeFrag) {
        const nearby = world.pickups.filter((pickup) => ["laser", "frag", "misile"].includes(pickup.type) &&
          distance(tank, pickup) < 20 && clear(world, tank, pickup));
        result.pickupId = nearby.find((pickup) => pickup.id === pickupGoal?.id)?.id
          ?? nearby.sort((a, b) => (a.type === "laser" ? -1 : 1) - (b.type === "laser" ? -1 : 1))[0]?.id ?? null;
        if (result.pickupId) nextPickupAt = nowMs + 350;
      }
      return result;
    },
  };
}
