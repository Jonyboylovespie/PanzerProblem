// Headless bot-vs-bot duels in generated mazes, using the game's real tank
// collisions, bullet physics and server shooting rules (one live projectile
// per weapon type, 10s default lifetime, 50ms shot latency). A tuning tool,
// not part of the unit test run:
//   node tests/bot-duel.sim.mjs [rounds] [pairing ...]   e.g. 60 hard:medium
// Environment options:
//   PICKUPS=1               spawn laser/frag/missile pickups like the server
//   VERBOSE=1               list every loss of the first-named bot and draws
//   SHOTS=1                 log each hard-bot shot's certainty and outcome
//   SEED=n SIDES=a,b[,c..]  play one round (any number of bots) and print it
//   TRACE=t                 with SEED: log hard-bot state every 3 frames after t seconds
globalThis.window = { addEventListener() {}, dispatchEvent() {} };
globalThis.document = { documentElement: { dataset: {} }, getElementById: () => ({ getContext: () => ({}) }) };
globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });

const { STATE } = await import("../static/js/state.js");
const { tankCollides, rebuildWalls, getWallRectsForBounds } = await import("../static/js/maze.js");
const { initRender } = await import("../static/js/render.js");
const { attemptMoveAndResolve, attemptRotate } = await import("../static/js/movement.js");
const { createBotController } = await import("../static/js/bot-ai.js");
const { bulletSpawnPosition, stepBullet } = await import("../static/js/bullet-physics.js");

const PICKUPS = !!process.env.PICKUPS;
const WEAPONS = {
  default: { speed: 300, lifetime: 10 }, frag: { speed: 150, lifetime: 10 }, laser: { speed: 2700, lifetime: 0.75 },
  misile: { speed: 240, lifetime: 7, homing_delay: 2, homing_lifetime: 5, turn_rate: 3.2, age: 0 },
};
const FPS = 60;
const LATENCY_MS = 50;
const ROUND_SECONDS = 45;

function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Same depth-first backtracker as app.py generate_maze.
function generateMaze(width, height, random) {
  const maze = Array.from({ length: height }, () => Array.from({ length: width }, () =>
    ({ top: true, right: true, bottom: true, left: true })));
  const visited = new Set();
  const dirs = [[1, 0, "right", "left"], [0, 1, "bottom", "top"], [-1, 0, "left", "right"], [0, -1, "top", "bottom"]];
  const stack = [[Math.floor(random() * width), Math.floor(random() * height)]];
  visited.add(stack[0].join());
  while (stack.length) {
    const [x, y] = stack.at(-1);
    const options = dirs.filter(([dx, dy]) => x + dx >= 0 && x + dx < width && y + dy >= 0 && y + dy < height
      && !visited.has(`${x + dx},${y + dy}`));
    if (!options.length) { stack.pop(); continue; }
    const [dx, dy, wall, opposite] = options[Math.floor(random() * options.length)];
    maze[y][x][wall] = false;
    maze[y + dy][x + dx][opposite] = false;
    visited.add(`${x + dx},${y + dy}`);
    stack.push([x + dx, y + dy]);
  }
  return maze;
}

initRender();

function playRound(difficulties, seed) {
  const random = rng(seed);
  const width = Math.floor(10 * random() + 5), height = Math.floor(10 * random() + 5);
  Object.assign(STATE, { maze: generateMaze(width, height, random), cellSize: 70, bullets: {}, pickups: [] });
  rebuildWalls();
  const names = difficulties.map((difficulty, i) => `${difficulty}#${i}`);
  const cells = new Set();
  STATE.tanks = {};
  for (const name of names) {
    let cell;
    do cell = [Math.floor(random() * width), Math.floor(random() * height)]; while (cells.has(cell.join()));
    cells.add(cell.join());
    STATE.tanks[name] = { x: cell[0] * 70 + 35, y: cell[1] * 70 + 35, angle: 0, weapon: "default", alive: true };
  }
  const brains = Object.fromEntries(names.map((name, i) => [name, createBotController({
    move: attemptMoveAndResolve, rotate: attemptRotate, canOccupy: (tank) => !tankCollides(tank),
    queryWalls: getWallRectsForBounds, difficulty: difficulties[i], random: rng(seed * 7 + i),
  })]));
  const pending = [];
  let nextPickupAt = 3000 + random() * 5000;
  const fired = Object.fromEntries(names.map((name) => [name, 0]));
  let nextId = 0;
  for (let frame = 0; frame < ROUND_SECONDS * FPS; frame++) {
    const now = frame * 1000 / FPS;
    // Alternate who acts first so neither side gets a systematic edge.
    const order = frame % 2 ? names : [...names].reverse();
    for (const name of order) {
      const tank = STATE.tanks[name];
      if (!tank.alive) continue;
      const action = brains[name].update(STATE, name, now, 1 / FPS);
      if (process.env.TRACE && name.startsWith("hard") && (frame % 3 === 0 || action.shoot) && now > Number(process.env.TRACE) * 1000) {
        const other = Object.entries(STATE.tanks).find(([n]) => n !== name)[1];
        const bearing = Math.atan2(other.y - tank.y, other.x - tank.x);
        const own = Object.values(STATE.bullets).find((b) => b.shooter === name);
        const theirs = Object.values(STATE.bullets).find((b) => b.shooter !== name);
        const missile = Object.values(STATE.bullets).find((b) => b.weapon_type === "misile");
        if (missile) console.log(`   missile ${missile.x.toFixed(0)},${missile.y.toFixed(0)} age ${(missile.age ?? 0).toFixed(2)} dist ${Math.hypot(missile.x - tank.x, missile.y - tank.y).toFixed(0)} heading ${Math.atan2(missile.vy, missile.vx).toFixed(2)} tankAngle ${tank.angle.toFixed(2)}`);
        console.log(`t=${(now/1000).toFixed(2)} d=${Math.hypot(other.x-tank.x, other.y-tank.y).toFixed(0)} aimErr=${
          Math.atan2(Math.sin(bearing - tank.angle), Math.cos(bearing - tank.angle)).toFixed(2)} enemyAimErr=${
          Math.atan2(Math.sin(bearing + Math.PI - other.angle), Math.cos(bearing + Math.PI - other.angle)).toFixed(2)} own=${
          own ? own.lifetime.toFixed(1) : "-"} theirs=${theirs ? theirs.lifetime.toFixed(1) : "-"} shoot=${action.shoot} pick=${STATE.pickups.map((p) => p.type + "@" + Math.hypot(p.x - tank.x, p.y - tank.y).toFixed(0) + "/" + Math.hypot(p.x - other.x, p.y - other.y).toFixed(0)).join(",")} mode=${action.mode} w=${tank.weapon}/${other.weapon} pos=${tank.x.toFixed(0)},${tank.y.toFixed(0)}`);
      }
      if (action.shoot) pending.push({ at: now + LATENCY_MS, name, pose: { ...tank }, info: action.shot });
      if (action.pickupId && tank.weapon === "default") {
        const pickup = STATE.pickups.find((item) => item.id === action.pickupId);
        if (pickup && Math.hypot(pickup.x - tank.x, pickup.y - tank.y) < 25) {
          tank.weapon = pickup.type;
          if (process.env.TRACE) console.log("PICKUP", name, "took", pickup.type, "at", now / 1000);
          STATE.pickups = STATE.pickups.filter((item) => item !== pickup);
        }
      }
    }
    // The server applies shots after network delay with its one-per-type rule.
    if (PICKUPS && now >= nextPickupAt) {
      nextPickupAt = now + 3000 + random() * 5000;
      if (process.env.TRACE) console.log("PICKUP spawn at", now / 1000);
      STATE.pickups.push({ id: `p${nextId++}`, type: ["frag", "laser", "misile"][Math.floor(random() * 3)],
        x: Math.floor(random() * width) * 70 + 35, y: Math.floor(random() * height) * 70 + 35 });
    }
    // Server shooting rules (app.py on_shoot / detonate_frag).
    while (pending.length && pending[0].at <= now) {
      const { name, pose, info } = pending.shift();
      const tank = STATE.tanks[name];
      if (!tank.alive) continue;
      const weapon = tank.weapon || "default";
      if (weapon === "frag") {
        const fragId = Object.keys(STATE.bullets).find((id) => STATE.bullets[id].shooter === name && STATE.bullets[id].weapon_type === "frag");
        if (fragId) {
          const frag = STATE.bullets[fragId];
          delete STATE.bullets[fragId];
          tank.weapon = "default";
          const count = 15 + Math.floor(random() * 16);
          for (let i = 0; i < count; i++) {
            const angle = random() * Math.PI * 2;
            STATE.bullets[`${fragId}_f_${i}`] = { x: frag.x, y: frag.y, vx: Math.cos(angle) * 300, vy: Math.sin(angle) * 300,
              shooter: name, lifetime: 1.5, weapon_type: "fragment" };
          }
          continue;
        }
      }
      if (Object.values(STATE.bullets).some((bullet) => bullet.shooter === name && (bullet.weapon_type || "default") === weapon)) continue;
      fired[name]++;
      const stats = WEAPONS[weapon];
      STATE.bullets[`b${nextId++}`] = { ...bulletSpawnPosition(pose, STATE.wallRects, getWallRectsForBounds),
        vx: Math.cos(pose.angle) * stats.speed, vy: Math.sin(pose.angle) * stats.speed, ...stats,
        shooter: name, weapon_type: weapon, info };
      if (weapon !== "frag") tank.weapon = "default";
    }
    for (const [id, bullet] of Object.entries(STATE.bullets)) {
      bullet.lifetime -= 1 / FPS;
      if (bullet.info && !bullet.logged && 10 - bullet.lifetime > (bullet.info.time ?? 0) + 0.3) {
        bullet.logged = true;
        if (process.env.SHOTS) console.log("  MISS", JSON.stringify(bullet.info));
      }
      if (bullet.lifetime <= 0) { delete STATE.bullets[id]; continue; }
      const substeps = Math.ceil(Math.hypot(bullet.vx, bullet.vy) / FPS / 5);
      for (let i = 0; i < substeps; i++) {
        const next = stepBullet(bullet, 1 / FPS / substeps, STATE.wallRects, getWallRectsForBounds, null,
          STATE.tanks, STATE.maze, STATE.cellSize);
        if (next.hitWall) { delete STATE.bullets[id]; break; }
        bullet.x = next.nextX; bullet.y = next.nextY;
        const victim = names.find((name) => STATE.tanks[name].alive
          && Math.hypot(STATE.tanks[name].x - bullet.x, STATE.tanks[name].y - bullet.y) <= 15);
        if (victim) {
          STATE.tanks[victim].alive = false;
          // A dead frag owner's grenade detonates where it is (app.py).
          for (const [fragId, frag] of Object.entries(STATE.bullets)) if (frag.shooter === victim && frag.weapon_type === "frag") delete STATE.bullets[fragId];
          if (process.env.SHOTS && bullet.info) console.log(bullet.logged ? "  LATE-HIT" : "  HIT ", JSON.stringify(bullet.info));
          delete STATE.bullets[id];
          const alive = names.filter((name) => STATE.tanks[name].alive);
          if (alive.length <= 1) return { winner: alive[0] ?? null, selfKill: bullet.shooter === victim, time: now / 1000,
            victim, shooter: bullet.shooter, age: 10 - bullet.lifetime, fired, weapon: bullet.weapon_type,
            victimArmed: !Object.values(STATE.bullets).some((other) => other.shooter === victim) };
          break;
        }
      }
    }
  }
  return { winner: null, selfKill: false, time: ROUND_SECONDS, fired };
}

if (process.env.SEED) {
  const sides = process.env.SIDES.split(",");
  console.log(playRound(sides, Number(process.env.SEED)));
  process.exit(0);
}
const rounds = Number(process.argv[2]) || 20;
const pairings = process.argv.slice(3).length ? process.argv.slice(3) : ["medium:easy", "hard:medium", "hard:easy", "hard:hard"];
for (const pairing of pairings) {
  const [a, b] = pairing.split(":");
  const tally = { [a]: 0, [b]: 0, draw: 0, selfKills: 0, time: 0, shots: { [a]: 0, [b]: 0 }, kills: { [a]: 0, [b]: 0 },
    deathsArmed: 0 };
  const started = performance.now();
  for (let round = 0; round < rounds; round++) {
    // Swap sides every round so spawn order is not a factor.
    const sides = round % 2 ? [b, a] : [a, b];
    const result = playRound(sides, 1000 + round);
    const winner = result.winner?.split("#")[0];
    if (!winner) tally.draw++;
    else if (a === b) tally[a]++;
    else tally[winner]++;
    if (result.selfKill) tally.selfKills++;
    for (const [name, count] of Object.entries(result.fired)) tally.shots[name.split("#")[0]] += count;
    if (result.shooter && !result.selfKill) tally.kills[result.shooter.split("#")[0]]++;
    if (result.victim?.startsWith(a) && result.victimArmed) tally.deathsArmed++;
    if (process.env.VERBOSE && !result.winner) console.log(`  seed ${1000 + round} sides ${sides}: draw/mutual, fired ${JSON.stringify(result.fired)} selfKill ${result.selfKill} victim ${result.victim}`);
    if (process.env.VERBOSE && result.victim?.startsWith(a)) console.log(`  seed ${1000 + round} sides ${sides}: ${
      result.victim} killed by ${result.shooter} (${result.weapon}) at ${result.time.toFixed(1)}s, bullet age ${result.age.toFixed(2)}s`);
    tally.time += result.time;
  }
  const label = a === b ? `${a} mirror: ${tally[a]} decided` : `${a} ${tally[a]} - ${tally[b]} ${b}`;
  console.log(`  shots ${JSON.stringify(tally.shots)} kills ${JSON.stringify(tally.kills)}; ${a} died armed ${tally.deathsArmed}x`);
  console.log(`${label}, ${tally.draw} draws, ${tally.selfKills} self-kills, avg ${
    (tally.time / rounds).toFixed(1)}s/round, ${((performance.now() - started) / rounds).toFixed(0)}ms CPU/round`);
}
