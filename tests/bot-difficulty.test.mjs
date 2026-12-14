import assert from "node:assert/strict";
import test from "node:test";
import { BOT_DIFFICULTIES, botSkill, normalizeBotDifficulty } from "../static/js/bot-difficulty.js";
import {
  ammoState, createMotionTracker, laserReach, observedControls, predictTankPath, shotConfidence, traceShot,
} from "../static/js/bot-tactics.js";

globalThis.window = { addEventListener() {} };
const { STATE } = await import("../static/js/state.js");
const { tankCollides } = await import("../static/js/maze.js");
const { attemptMoveAndResolve, attemptRotate } = await import("../static/js/movement.js");
const { createBotController } = await import("../static/js/bot-ai.js");

// Open arena unless `passages` lists the only open connections.
function fixture(width, height, passages = null) {
  const maze = Array.from({ length: height }, () => Array.from({ length: width }, () =>
    ({ top: true, right: true, bottom: true, left: true })));
  const connect = ([ax, ay], [bx, by]) => {
    if (bx > ax) { maze[ay][ax].right = false; maze[by][bx].left = false; }
    if (bx < ax) { maze[ay][ax].left = false; maze[by][bx].right = false; }
    if (by > ay) { maze[ay][ax].bottom = false; maze[by][bx].top = false; }
    if (by < ay) { maze[ay][ax].top = false; maze[by][bx].bottom = false; }
  };
  if (passages) for (let i = 1; i < passages.length; i++) connect(passages[i - 1], passages[i]);
  else for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (x + 1 < width) connect([x, y], [x + 1, y]);
    if (y + 1 < height) connect([x, y], [x, y + 1]);
  }
  const wallRects = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const cell = maze[y][x];
    if (cell.top) wallRects.push({ x: x * 70 - 1.4, y: y * 70 - 2.5, w: 72.8, h: 5 });
    if (cell.bottom) wallRects.push({ x: x * 70 - 1.4, y: (y + 1) * 70 - 2.5, w: 72.8, h: 5 });
    if (cell.left) wallRects.push({ x: x * 70 - 2.5, y: y * 70 - 1.4, w: 5, h: 72.8 });
    if (cell.right) wallRects.push({ x: (x + 1) * 70 - 2.5, y: y * 70 - 1.4, w: 5, h: 72.8 });
  }
  const world = { maze, cellSize: 70, wallRects, tanks: {}, pickups: [], bullets: {} };
  Object.assign(STATE, world, { wallsReady: true });
  return world;
}

const tank = (x, y, angle = 0, weapon = "default") => ({ x, y, angle, weapon, alive: true });
const canOccupy = (value) => !tankCollides(value);
const brain = (difficulty, random) => createBotController({
  move: attemptMoveAndResolve, rotate: attemptRotate, canOccupy, difficulty, random,
});
const still = { speed: 0, turn: 0, velocity: { x: 0, y: 0 } };

test("difficulty names are validated and default to the original medium bot", () => {
  assert.deepEqual(BOT_DIFFICULTIES, ["easy", "medium", "hard"]);
  assert.equal(normalizeBotDifficulty("hard"), "hard");
  assert.equal(normalizeBotDifficulty("impossible"), "medium");
  assert.equal(normalizeBotDifficulty(undefined), "medium");
  assert.equal(botSkill("nonsense"), botSkill("medium"));
  // Reaction speed, aim and foresight strictly improve with difficulty.
  const [easy, medium, hard] = BOT_DIFFICULTIES.map(botSkill);
  assert.ok(easy.thinkInterval > medium.thinkInterval && medium.thinkInterval > hard.thinkInterval);
  assert.ok(easy.aimError > medium.aimError && medium.aimError === hard.aimError);
  assert.ok(easy.evasion.horizon < medium.evasion.horizon && medium.evasion.horizon < hard.evasion.horizon);
});

test("ammunition state follows ownership, weapon type and remaining lifetime", () => {
  const world = fixture(3, 3);
  world.tanks = { A: tank(35, 35), B: tank(105, 105, 0, "laser"), C: tank(175, 175, 0, "frag") };
  world.bullets = {
    a: { shooter: "A", weapon_type: "default", lifetime: 6.5, x: 0, y: 0, vx: 1, vy: 0 },
    b: { shooter: "B", weapon_type: "default", lifetime: 9, x: 0, y: 0, vx: 1, vy: 0 },
    c: { shooter: "C", weapon_type: "frag", lifetime: 8, x: 0, y: 0, vx: 1, vy: 0 },
    f: { shooter: "A", weapon_type: "fragment", lifetime: 1, x: 0, y: 0, vx: 1, vy: 0 },
  };
  assert.deepEqual(ammoState(world, "A"), { armed: false, rearmIn: 6.5, weapon: "default" });
  // A different weapon type is a separate slot: a laser can still be fired.
  assert.equal(ammoState(world, "B").armed, true);
  // An airborne grenade's owner can always detonate it.
  assert.equal(ammoState(world, "C").armed, true);
  world.tanks.A.alive = false;
  assert.equal(ammoState(world, "A").armed, false);
});

test("motion tracking recovers heading-relative speed and turning, including reverse", () => {
  const tracker = createMotionTracker();
  const target = tank(100, 100, 0);
  for (let frame = 0; frame <= 12; frame++) {
    target.angle += 4 / 60;
    target.x -= Math.cos(target.angle) * 75 / 60;
    target.y -= Math.sin(target.angle) * 75 / 60;
    tracker.observe("T", target, frame * 1000 / 60);
  }
  const motion = tracker.motion("T", target);
  assert.equal(motion.speed, -75);
  assert.equal(motion.turn, 4);
});

test("shot confidence: a point-blank shot is certain, a long open one can be escaped", () => {
  const world = fixture(9, 5);
  const shooter = tank(105, 175);
  const near = shotConfidence(traceShot(world, shooter, 0, null), tank(175, 175), still, canOccupy);
  assert.equal(near.confidence, 1);
  const far = shotConfidence(traceShot(world, shooter, 0, null), tank(525, 175), still, canOccupy);
  assert.ok(far.confidence > 0 && far.confidence < 1, `confidence ${far.confidence}`);
  const miss = shotConfidence(traceShot(world, shooter, 0.6, null), tank(525, 175), still, canOccupy);
  assert.equal(miss.confidence, 0);
});

test("walls that limit an opponent's escape make the same shot more certain", () => {
  const shot = (world) => shotConfidence(traceShot(world, tank(35, 35), 0, null),
    tank(245, 35, Math.PI / 2), still, canOccupy).confidence;
  const corridor = shot(fixture(6, 1, [[0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [5, 0]]));
  const open = shot(fixture(6, 3));
  assert.ok(corridor > open, `corridor ${corridor} vs open ${open}`);
});

test("a shot that spawns past an overlapping tank is not counted as an immediate hit", () => {
  const world = fixture(5, 5);
  const shooter = tank(175, 175);
  // The game only tests sub-step end points, never the spawn point itself.
  const trace = traceShot(world, shooter, 0, null, 0.1);
  assert.equal(shotConfidence(trace, tank(188, 175), still, canOccupy).confidence, 0);
  assert.equal(shotConfidence(trace, tank(240, 175), still, canOccupy).confidence, 1);
});

test("predicted tank paths stop at walls exactly like real movement", () => {
  const world = fixture(3, 1, [[0, 0], [1, 0], [2, 0]]);
  const at = predictTankPath(tank(105, 35, Math.PI / 2), observedControls({ speed: 150, turn: 0 }), 1, canOccupy);
  assert.ok(Math.abs(at(1).y - 35) < 25, "a tank driving into a wall must stop at it");
  assert.equal(at(1).x, 105);
});

test("laser reach covers banked lanes but not sealed-off cells", () => {
  // An L-shaped passage plus a sealed cell at the end of the top row.
  const world = fixture(4, 2, [[0, 0], [1, 0], [2, 0], [2, 1]]);
  const reach = laserReach(world, tank(35, 35), null);
  assert.equal(reach({ x: 175, y: 35 }), true);
  assert.equal(reach({ x: 175, y: 105 }), true, "the corner cell is reachable by a ricochet");
  assert.equal(reach({ x: 245, y: 35 }), false, "a walled-off cell is never reachable");
});

function firstShot(difficulty, world, seconds = 4) {
  const controller = brain(difficulty, () => 0.5);
  for (let frame = 0; frame < seconds * 60; frame++) {
    const action = controller.update(world, "Bot", frame * 1000 / 60, 1 / 60);
    assert.equal(tankCollides(world.tanks.Bot), false);
    if (action.shoot) return frame / 60;
  }
  return null;
}

test("reaction time to a visible stationary target scales with difficulty", () => {
  const times = {};
  for (const difficulty of BOT_DIFFICULTIES) {
    const world = fixture(5, 3);
    world.tanks = { Bot: tank(105, 105, Math.PI / 2), Enemy: tank(210, 105, Math.PI / 2) };
    times[difficulty] = firstShot(difficulty, world);
    assert.notEqual(times[difficulty], null, `${difficulty} never fired`);
  }
  assert.ok(times.easy > times.medium && times.easy > times.hard, JSON.stringify(times));
  assert.ok(times.hard < 0.6, JSON.stringify(times));
});

test("easy bots still fire when their deliberate aim error grazes a corner", () => {
  const world = fixture(7, 3);
  world.tanks = { Bot: tank(35, 105), Enemy: tank(420, 140, Math.PI / 2) };
  assert.notEqual(firstShot("easy", world, 6), null);
});

test("hard bots hold fire on an escapable long shot and close in instead", () => {
  const world = fixture(9, 3);
  world.tanks = { Bot: tank(35, 105), Enemy: tank(560, 105, Math.PI / 2) };
  const controller = brain("hard");
  const start = world.tanks.Bot.x;
  let fired = false;
  for (let frame = 0; frame < 30; frame++) {
    fired ||= controller.update(world, "Bot", frame * 1000 / 60, 1 / 60).shoot;
  }
  assert.equal(fired, false, "a 500px shot can be dodged and would waste the only bullet");
  for (let frame = 30; frame < 240 && !fired; frame++) {
    fired = controller.update(world, "Bot", frame * 1000 / 60, 1 / 60).shoot;
  }
  assert.ok(world.tanks.Bot.x - start > 100, "the hard bot should advance to a sure-hit range");
  assert.ok(fired, "and then take the shot");
});

test("hard bots press a disarmed opponent and hide while they are the disarmed one", () => {
  // Opponent's only shell still has 8s to live: close in.
  let world = fixture(9, 3);
  world.tanks = { Bot: tank(35, 105), Enemy: tank(455, 105, Math.PI / 2) };
  world.bullets = { spent: { shooter: "Enemy", weapon_type: "default", lifetime: 8, x: 600, y: 600, vx: 0, vy: 0 } };
  let controller = brain("hard");
  for (let frame = 0; frame < 90; frame++) controller.update(world, "Bot", frame * 1000 / 60, 1 / 60);
  assert.ok(world.tanks.Bot.x > 150, `bot only reached x=${world.tanks.Bot.x}`);

  // Now the bot's own shell is the spent one and the armed enemy is in view:
  // it must break line of sight rather than wait in the open.
  world = fixture(4, 3, [[0, 0], [1, 0], [2, 0], [3, 0], [3, 1], [3, 2]]);
  world.tanks = { Bot: tank(175, 35), Enemy: tank(35, 35) };
  world.bullets = { spent: { shooter: "Bot", weapon_type: "default", lifetime: 8, x: 600, y: 600, vx: 0, vy: 0 } };
  controller = brain("hard");
  let hidden = false;
  for (let frame = 0; frame < 180 && !hidden; frame++) {
    controller.update(world, "Bot", frame * 1000 / 60, 1 / 60);
    hidden = world.tanks.Bot.y > 80;
  }
  assert.ok(hidden, "the disarmed bot should duck around the corner");
});
