// Bot skill levels. Every level drives with the exact human tank limits from
// tank-physics.js (speed, reverse speed, turn rate, instant acceleration);
// difficulty only changes how well the bot perceives, decides and aims.
export const BOT_DIFFICULTIES = ["easy", "medium", "hard"];
export const DEFAULT_BOT_DIFFICULTY = "medium";

const SKILLS = {
  easy: {
    // Slow to notice things and to react, with sloppy unled aim.
    thinkInterval: 550,
    openingDelay: 1200,
    reactionDelay: 450,
    shotCooldown: 1300,
    aimError: 0.16,
    aimTolerance: 0.16,
    leadFactor: 0.35,
    bankShots: false,
    reposition: false,
    precisionFire: false,
    motionTracking: false,
    phantomThreats: false,
    fireWhileEvading: false,
    maxPickupSteps: 2,
    evasion: { horizon: 0.45, checkInterval: 260, reactToNewShots: false, safetyMargin: 22, headings: 4 },
  },
  medium: {
    // The original bot.
    thinkInterval: 200,
    openingDelay: 200,
    reactionDelay: 0,
    shotCooldown: 420,
    aimError: 0,
    aimTolerance: 0.10,
    leadFactor: 1,
    bankShots: true,
    bankInterval: 250,
    reposition: true,
    precisionFire: false,
    motionTracking: false,
    phantomThreats: false,
    fireWhileEvading: false,
    maxPickupSteps: 4,
    evasion: { horizon: 0.8, checkInterval: 80, reactToNewShots: true, safetyMargin: 32, headings: 8 },
  },
  hard: {
    // Frame-perfect reactions, curved-path target prediction, simulated
    // trigger discipline (fires the instant the barrel lines up any hit,
    // direct or banked), and awareness of every opponent's line of fire.
    thinkInterval: 100,
    openingDelay: 0,
    reactionDelay: 0,
    shotCooldown: 120,
    aimError: 0,
    aimTolerance: 0.10,
    leadFactor: 1,
    bankShots: true,
    bankInterval: 100,
    reposition: true,
    precisionFire: true,
    motionTracking: true,
    phantomThreats: true,
    fireWhileEvading: true,
    // Lasers cannot be dodged: deny them to the opponent by taking them first.
    maxPickupSteps: 8,
    pickupBonus: { laser: 8, misile: 3, frag: 1 },
    fragLookahead: 1.2,
    evasion: { horizon: 1.1, checkInterval: 30, reactToNewShots: true, safetyMargin: 36, headings: 16 },
  },
};

export function normalizeBotDifficulty(value) {
  return BOT_DIFFICULTIES.includes(value) ? value : DEFAULT_BOT_DIFFICULTY;
}

export function botSkill(difficulty) {
  return SKILLS[normalizeBotDifficulty(difficulty)];
}
