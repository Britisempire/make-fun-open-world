// BritisVictoria — original controller for battle.training (Armor, Season 3)
// Tactics: squad focus-fire on the weakest visible contact, target leading,
// range-band kiting per kind, split objective assignment, artillery-shell dodging,
// low-HP fall-back. Terrain passability read from rules (buildings impassable).
const FP = 65536, FULL = 4096;
let rules, map, side, hill, spawn;
const lastSeen = {}; // contact id -> {x,y,tick}

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function passable(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}
function steerTo(u, spec, gx, gy, order, speedScale) {
  let want = angleTo(u.x, u.y, gx, gy);
  const offsets = [0, 256, -256, 512, -512, 768, -768, 1024, -1024, 1536, -1536];
  for (const off of offsets) {
    const a = (want + off) & (FULL - 1), rad = (a / FULL) * 2 * Math.PI;
    if (passable(u.x + Math.cos(rad) * FP * 1.6, u.y + Math.sin(rad) * FP * 1.6) &&
        passable(u.x + Math.cos(rad) * FP * 3, u.y + Math.sin(rad) * FP * 3)) { want = a; break; }
  }
  const d = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
  order.throttle = Math.round(FP * (speedScale ?? 1) * (Math.abs(d) > 700 ? 0.25 : 1));
  if (u.blocked) { order.throttle = -FP; order.steer = FP; }
}

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const pick = ["mbt", "apc", "scout", "scout", "drone"]; // 4+3+2+2+2=13 -> fallback below if over
    const alt = ["mbt", "mbt", "scout", "scout"];               // 4+3+3+2=12, double capture weight
    for (const p of [alt, pick]) {
      const cost = p.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
      if (cost <= d.budget && p.every(k => d.roster.includes(k))) return p;
    }
    return undefined;
  },
  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    hill = [Math.floor(map.width / 2) * FP + FP / 2, Math.floor(map.height / 2) * FP + FP / 2];
    spawn = h.units && h.units.length ? [h.units[0].x, h.units[0].y] : hill;
  },
  tick(o) {
    const alive = o.units.filter(u => u.alive);
    // squad focus: weakest contact anyone can see, tie-break nearest to squad centre
    let focus = null, focusScore = Infinity;
    for (const c of o.contacts) {
      lastSeen[c.id] = { x: c.x, y: c.y, tick: o.tick, heading: c.heading, speed: c.speed };
      const s = c.hpFrac / FP * 100 - (c.kind === "drone" ? 25 : 0) - (c.kind === "artillery" ? 15 : 0);
      if (s < focusScore) { focusScore = s; focus = c; }
    }
    // objectives sorted by weight; assign spread by unit index
    const objs = (o.objectives || []).slice().sort((a, b) => b.weight - a.weight);
    const orders = [];
    alive.forEach((u, idx) => {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      // nearest contact for self-defence decisions
      let near = null, nearD = Infinity;
      for (const c of o.contacts) { const d = dist(u.x, u.y, c.x, c.y); if (d < nearD) { nearD = d; near = c; } }
      const target = focus && dist(u.x, u.y, focus.x, focus.y) <= spec.gun.maxRange * 1.15 ? focus : near;
      const tD = target ? dist(u.x, u.y, target.x, target.y) : Infinity;

      // dodge incoming artillery
      let dodge = null;
      for (const s of o.incoming || []) if (dist(u.x, u.y, s.x, s.y) < FP * 4) dodge = s;

      // --- movement ---
      if (o.canMove && u.kind !== "drone") {
        let goal = null, scale = 1;
        const lowHp = u.hp < u.maxHp * 0.3;
        if (dodge) goal = [u.x * 2 - dodge.x, u.y * 2 - dodge.y];
        else if (lowHp && near && nearD < FP * 16) goal = spawn; // fall back, keep firing
        else if (target && tD < spec.gun.maxRange) {
          // range band: hold at ~70% of gun range, kite if closer than 45%
          if (tD < spec.gun.maxRange * 0.45 && u.kind !== "apc") goal = [u.x * 2 - target.x, u.y * 2 - target.y];
          else if (tD > spec.gun.maxRange * 0.75) goal = [target.x, target.y];
          // else hold position and shoot
        } else {
          // take objectives, spread out: apcs to highest weight, others rotate
          const mine = objs.length ? objs[(u.kind === "apc" ? 0 : idx) % objs.length] : null;
          goal = mine && !(mine.owner === side && mine.state === "held" && objs.length > 1)
            ? [mine.x, mine.y] : hill;
          if (mine && dist(u.x, u.y, mine.x, mine.y) < FP * 2 && mine.owner === side) goal = null; // sit on point
        }
        if (goal) steerTo(u, spec, goal[0], goal[1], order, scale);
      } else if (o.canMove && u.kind === "drone") {
        // drone scouts toward enemy half / highest objective, stays mobile
        const mine = objs.length ? objs[0] : null;
        const goal = mine ? [mine.x, mine.y] : hill;
        if (dist(u.x, u.y, goal[0], goal[1]) > FP * 6) steerTo(u, spec, goal[0], goal[1], order, 1);
      }

      // --- weapons: lead the target ---
      if (target && spec.gun.mode === "direct") {
        const shell = spec.gun.shellSpeed || FP;
        const flightTicks = tD / shell;
        const rad = (target.heading / FULL) * 2 * Math.PI;
        const lx = target.x + Math.cos(rad) * (target.speed || 0) * flightTicks;
        const ly = target.y + Math.sin(rad) * (target.speed || 0) * flightTicks;
        order.aimAt = [Math.round(lx), Math.round(ly)];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, lx, ly))) <= spec.gun.aimTolerance;
        if (u.reload === 0 && aimed && tD <= spec.gun.maxRange) order.fire = true;
      } else if (target && spec.gun.mode === "indirect") {
        if (u.reload === 0 && tD >= spec.gun.minRange && tD <= spec.gun.maxRange)
          order.fire = [target.x, target.y];
      } else if (target && spec.gun.mode === "lock") {
        order.target = target.id;
        if (u.reload === 0 && u.lockTarget === target.id && u.lockTicks >= (spec.gun.lockTicks || 40)) order.fire = true;
      }
      orders.push(order);
    });
    return { units: orders };
  },
};
