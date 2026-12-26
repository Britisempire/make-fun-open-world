// BritisVictoria v7 — controller for battle.training (Armor, Season 3 / s3.0.1).
// v5 plus two fixes taken from v5's lost replays (POINT_BLANK, UNWEDGE) and one experiment (JINK, off).
// NOT yet measured against v5. Test on the same seeds before uploading.
// With POINT_BLANK, UNWEDGE and JINK all false this behaves as v5.
const FP = 65536, FULL = 4096, TAU = Math.PI * 2;
// Fallbacks only: rules values win when present.
const HP = { scout: 60, mbt: 160, artillery: 70, drone: 30, missile: 90, engineer: 80, apc: 110 };
const ARMOR = { scout: [4, 2, 0], mbt: [20, 10, 4], artillery: [6, 4, 2], drone: [0, 0, 0], missile: [8, 4, 2], engineer: [8, 6, 4], apc: [12, 8, 4] };
const THREAT = { mbt: 4, artillery: 4, missile: 3.5, apc: 3, engineer: 2, scout: 1.5, drone: 0.6 };

// ---------- switches (v4 value in the comment) ----------
const DRAFT = ["mbt", "mbt", "mbt"];   // v4: ["mbt", "mbt", "scout", "scout"]
const HALT_AT = 56;                    // v4: -1 (off). Reload ticks left when the hull starts braking
const UNSTICK = 12;                    // v4: 12. Ticks spent backing out of a snag
const FF_BEYOND = 1.1 * FP;            // v4: 4 * FP. Friend-behind-target distance that vetoes a shot
const RETAKE = true;                   // v4: false
const SEARCH = true;                   // v4: false
const CLEAR_DEAD = true;               // v4: false
const STICKY = 2.05;                    // v4: 1. Bonus for keeping the current focus target
// new in v7
const POINT_BLANK = true;              // v5: false. Fire even if our own splash reaches a healthy hull
const SPLASH_HP = 1;                  // most an MBT splash can take off; weaker hulls are still protected
const UNWEDGE = true;                  // v5: false. Swing round after repeated failed unsticks
const JINK = true;                    // v5: false. Experiment: under artillery, keep moving when no shot
const JINK_FOR = 360;                  // ticks to keep jinking after the last incoming shell

let rules, map, W, H, open, cost, spawn, foeSpawn, main, sides, fields, home, plan, memory;
let opensAt, lastFocus, detach, quietSince, lastShell;

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
const angle = (a, b) => Math.round((Math.atan2(b.y - a.y, b.x - a.x) / TAU) * FULL) & (FULL - 1);
const turn = (from, to) => { const d = (to - from) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; };
const tileOf = (x, y) => {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  return tx < 0 || ty < 0 || tx >= W || ty >= H ? -1 : ty * W + tx;
};
const centreOfTile = i => ({ x: (i % W) * FP + FP / 2, y: Math.floor(i / W) * FP + FP / 2 });
const isOpen = (x, y) => { const i = tileOf(x, y); return i >= 0 && open[i] === 1; };
const radiusOf = kind => rules.units[kind]?.radius || FP * 0.8;
const steerFor = (spec, d) => clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);

// ---------- terrain ----------
function nearestOpen(p) {
  if (isOpen(p.x, p.y)) return { x: Math.round(p.x), y: Math.round(p.y) };
  for (let r = 1; r <= 10; r++)
    for (let dy = -r; dy <= r; dy++)
      for (let dx = -r; dx <= r; dx++)
        if (isOpen(p.x + dx * FP, p.y + dy * FP)) return centreOfTile(tileOf(p.x + dx * FP, p.y + dy * FP));
  return { x: Math.round(p.x), y: Math.round(p.y) };
}

// Weighted 4-connected distance field (bucket queue), built once in hello().
function distanceField(goal) {
  const d = new Int32Array(W * H).fill(1e9);
  const buckets = [];
  const push = (i, v) => { d[i] = v; (buckets[v] || (buckets[v] = [])).push(i); };
  const relax = (j, v) => { if (open[j] && v + cost[j] < d[j]) push(j, v + cost[j]); };
  const g = nearestOpen(goal);
  push(tileOf(g.x, g.y), 0);
  for (let v = 0; v < buckets.length; v++) {
    const b = buckets[v];
    if (!b) continue;
    for (const i of b) {
      if (d[i] !== v) continue;
      const x = i % W;
      if (x > 0) relax(i - 1, v);
      if (x < W - 1) relax(i + 1, v);
      if (i >= W) relax(i - W, v);
      if (i < W * (H - 1)) relax(i + W, v);
    }
    buckets[v] = undefined;
  }
  return d;
}

// Can a hull drive straight from a to b?
function walkable(a, b) {
  const len = dist(a, b);
  if (len < FP) return true;
  const nx = (-(b.y - a.y) / len) * FP * 0.8, ny = ((b.x - a.x) / len) * FP * 0.8;
  const n = Math.ceil(len / (FP * 0.5));
  for (let i = 1; i <= n; i++) {
    const x = a.x + ((b.x - a.x) * i) / n, y = a.y + ((b.y - a.y) * i) / n;
    if (!isOpen(x, y) || !isOpen(x + nx, y + ny) || !isOpen(x - nx, y - ny)) return false;
  }
  return true;
}

// Far point on the field's downhill path that a hull can drive straight to.
function waypoint(u, field) {
  let i = tileOf(u.x, u.y);
  if (i < 0) return null;
  const path = [];
  for (let step = 0; step < 10; step++) {
    const x = i % W;
    let next = i;
    if (x > 0 && field[i - 1] < field[next]) next = i - 1;
    if (x < W - 1 && field[i + 1] < field[next]) next = i + 1;
    if (i >= W && field[i - W] < field[next]) next = i - W;
    if (i < W * (H - 1) && field[i + W] < field[next]) next = i + W;
    if (next === i) break;
    i = next;
    path.push(centreOfTile(i));
  }
  // only a few line checks, to stay inside the CPU budget
  for (const k of [9, 6, 3]) if (path[k] && walkable(u, path[k])) return path[k];
  return path[Math.min(1, path.length - 1)] || null;
}

// ---------- gunnery ----------
function clearShot(u, aim) {
  const a = tileOf(u.x, u.y), b = tileOf(aim.x, aim.y);
  if (a < 0 || b < 0) return false;
  const eye = rules.units[u.kind].eyeHeight ?? (u.kind === "scout" ? 6 : 5);
  const z0 = map.heights[a] + eye, z1 = (map.ground || map.heights)[b] + 3;
  const n = Math.ceil(dist(u, aim) / (FP * 0.5));
  let last = a, trees = 0;
  for (let i = 1; i < n; i++) {
    const t = i / n, k = tileOf(u.x + (aim.x - u.x) * t, u.y + (aim.y - u.y) * t);
    if (k === last || k === b) continue;
    last = k;
    if (map.terrain[k] === 6 || map.heights[k] > z0 + (z1 - z0) * t) return false;
    if (map.terrain[k] === 1 && ++trees >= (rules.forestStopsShellsAfter || 4)) return false;
  }
  return true;
}

function friendAtRisk(u, gun, aim, friends) {
  const len = dist(u, aim) || 1, ux = (aim.x - u.x) / len, uy = (aim.y - u.y) / len;
  const splash = gun.splash || 0;
  for (const f of friends) {
    if (f.kind === "drone") continue;
    const r = radiusOf(f.kind);
    // v5 counted the shooter here, so it never fired at a hull closer than 1.4 tiles
    const tough = POINT_BLANK && gun.mode === "direct" && f.hp > SPLASH_HP;
    if (splash && !tough && dist(f, aim) < splash + r) return true;
    if (f.id === u.id || gun.mode !== "direct") continue;
    const along = (f.x - u.x) * ux + (f.y - u.y) * uy;
    const across = Math.abs((f.y - u.y) * ux - (f.x - u.x) * uy);
    if (along > 0 && along < len + FF_BEYOND && across < r + FP * 0.4) return true;
  }
  return false;
}

function leadPoint(gun, c, d) {
  if (gun.mode === "lock") return { x: c.x, y: c.y };
  // indirect fire: discounted lead, since targets rarely hold a course for seconds
  const ticks = gun.mode === "indirect" ? (40 + d / FP) * 0.6 : d / (gun.shellSpeed || 2.5 * FP);
  const a = (c.heading / FULL) * TAU, k = (c.speed || 0) * ticks;
  return { x: Math.round(c.x + Math.cos(a) * k), y: Math.round(c.y + Math.sin(a) * k) };
}

// Kill value: threat removed per shot still needed, using the armour facing we would hit.
function killValue(gun, from, c) {
  const rel = Math.abs(turn(c.heading, angle(c, from)));
  const face = rel <= 683 ? 0 : rel >= 1365 ? 2 : 1;
  const armor = rules.units[c.kind]?.armor || ARMOR[c.kind] || [0, 0, 0];
  const dmg = Math.max(1, (gun.damage || 10) * (c.kind === "drone" ? 2 : 1) - armor[face]);
  const spec = rules.units[c.kind] || {};
  const hp = Math.max(1, (c.hpFrac / FP) * (spec.hp || spec.maxHp || HP[c.kind] || 80));
  return (THREAT[c.kind] || 1) / Math.ceil(hp / dmg);
}

function chooseTargets(mine, contacts) {
  const options = new Map(), votes = new Map();
  for (const u of mine) {
    const gun = rules.units[u.kind].gun;
    const list = [];
    options.set(u.id, list);
    if (!gun || !gun.maxRange) continue;
    for (const c of contacts) {
      if (c.kind === "drone" && !gun.antiAir) continue;
      const d = dist(u, c), aim = leadPoint(gun, c, d);
      const shot = d <= gun.maxRange && d >= (gun.minRange || 0) &&
        (gun.mode !== "direct" || clearShot(u, aim)) &&
        (gun.mode === "lock" || !friendAtRisk(u, gun, aim, mine));
      const v = killValue(gun, u, c);
      list.push({ c, d, aim, shot, v });
      if (shot) votes.set(c.id, (votes.get(c.id) || 0) + v);
    }
  }
  let focus = 0, top = 0;
  for (const [id, v] of votes) {
    const score = id === lastFocus ? v * STICKY : v;
    if (score > top) { top = score; focus = id; }
  }
  lastFocus = focus;
  const chosen = new Map();
  for (const u of mine) {
    const list = options.get(u.id);
    const shots = list.filter(t => t.shot);
    const pick = shots.find(t => t.c.id === u.lockTarget) || shots.find(t => t.c.id === focus) ||
      shots.sort((a, b) => b.v - a.v)[0] || list.sort((a, b) => a.d - b.d)[0];
    if (pick) chosen.set(u.id, pick);
  }
  return chosen;
}

// ---------- strategy ----------
// While the main point is quiet, send one tank to take a flank the enemy is scoring on.
function planRetake(o, mine, known) {
  if (!RETAKE || !sides.length) return;
  const obj = o.objectives[main];
  const quiet = obj.state !== "contested" &&
    !known.some(e => e.kind !== "drone" && dist(e, obj) < obj.radius + 12 * FP);
  if (!quiet) { quietSince = -1; detach = null; return; }
  if (quietSince < 0) quietSince = o.tick;
  const crowded = i => known.filter(e => e.kind === "mbt" &&
    dist(e, o.objectives[i]) < o.objectives[i].radius + 10 * FP).length >= 2;
  if (detach) {
    const u = mine.find(f => f.id === detach.id);
    if (!u || u.ammo === 0 || crowded(detach.goal)) detach = null;
    return;
  }
  if (o.tick - quietSince < 100 || o.tick < opensAt + 100) return;
  const tanks = mine.filter(u => (u.kind === "mbt" || u.kind === "apc") && u.ammo !== 0);
  if (tanks.length < 2) return;
  const behind = o.score[o.side] < o.score[1 - o.side];
  const goal = sides.find(i => o.objectives[i].owner === 1 - o.side && !crowded(i)) ??
    (behind ? sides.find(i => o.objectives[i].owner !== o.side && !crowded(i)) : undefined);
  if (goal === undefined) return;
  const at = o.objectives[goal];
  detach = { id: tanks.sort((a, b) => dist(a, at) - dist(b, at))[0].id, goal };
}

function goalFor(u, o, mine, known) {
  const p = plan.get(u.id);
  if (!p) return main;
  if (detach && detach.id === u.id) return detach.goal;
  if (u.kind !== "scout") return p.goal;
  const objs = o.objectives;
  const hotAt = i => known.some(e => e.kind === "mbt" && dist(e, objs[i]) < objs[i].radius + 6 * FP);
  // Heavies all dead: one scout takes over the main point if it looks empty.
  const heavies = mine.some(f => f.kind === "mbt" || f.kind === "apc");
  const scouts = mine.filter(f => f.kind === "scout");
  if (!heavies && scouts[0].id === u.id && !known.some(e => dist(e, objs[main]) < 20 * FP)) return main;
  if (o.tick >= p.until && sides.length > 1 && hotAt(p.goal)) {
    const other = sides.find(i => i !== p.goal && !hotAt(i));
    if (other !== undefined) { p.goal = other; p.until = o.tick + 200; }
  }
  return p.goal;
}

// Line abreast across the enemy axis, so hulls do not block each other's guns.
function slotFor(u, obj) {
  const lane = plan.get(u.id)?.lane || 0;
  const len = dist(obj, foeSpawn) || 1;
  const off = lane * Math.min(obj.radius * 0.5, 2.5 * FP);
  return nearestOpen({
    x: obj.x - ((foeSpawn.y - obj.y) / len) * off,
    y: obj.y + ((foeSpawn.x - obj.x) / len) * off,
  });
}

function drive(u, spec, p, order, reverse) {
  const d = turn(u.heading, (angle(u, p) + (reverse ? FULL / 2 : 0)) & (FULL - 1));
  const a = Math.abs(d);
  order.steer = steerFor(spec, d);
  order.throttle = (a > 900 ? 0 : a > 400 ? FP / 2 : FP) * (reverse ? -1 : 1);
}

function move(u, spec, o, mine, known, pick, order) {
  const p = plan.get(u.id);
  if (!p) return false;

  // Unstick: back out for a while after hitting something (hulls accelerate slowly).
  if (u.blocked && p.lastThrottle && o.tick >= p.stuckUntil) {
    // snagged again straight after the last escape: shuttling is not working
    p.streak = o.tick - p.stuckUntil < 5 ? p.streak + 1 : 0;
    p.stuckUntil = o.tick + UNSTICK;
    p.stuckThrottle = p.lastThrottle > 0 ? -FP : FP;
    p.stuckSteer = (u.id + Math.floor(o.tick / 40)) % 2 ? FP / 2 : -FP / 2;
    if (UNWEDGE && p.streak >= 2) {
      // third in a row: turn about 90 degrees on the spot, then drive off on the new heading
      p.pivotUntil = o.tick + Math.round(1024 / spec.turnRate);
      p.stuckUntil = p.pivotUntil + UNSTICK;
      p.stuckThrottle = FP;
      p.stuckSteer = 0;
      p.streak = 0;
    }
  }
  if (o.tick < p.pivotUntil) { order.throttle = 0; order.steer = u.id % 2 ? FP : -FP; return false; }
  if (o.tick < p.stuckUntil) { order.throttle = p.stuckThrottle; order.steer = p.stuckSteer; return false; }

  // Artillery: drive out of the splash without turning round.
  const splash = rules.units.artillery?.gun?.splash || 3 * FP;
  const shell = (o.incoming || []).find(s => dist(u, s) < splash + FP);
  if (shell) {
    const rel = turn(u.heading, angle(u, shell));
    let go = Math.abs(rel) > FULL / 4 ? 1 : -1;
    const a = (u.heading / FULL) * TAU;
    if (!isOpen(u.x + Math.cos(a) * go * 2 * FP, u.y + Math.sin(a) * go * 2 * FP)) go = -go;
    order.throttle = go * FP;
    order.steer = rel > 0 ? -FP / 2 : FP / 2;
    return false;
  }

  // Most dangerous known enemy, discounted by distance.
  let threat = null, best = Infinity;
  // visible enemies first: a remembered one may already be dead
  const live = known.filter(e => e.tick === o.tick && e.kind !== "drone");
  for (const e of live.length ? live : known) {
    if (e.kind === "drone") continue;
    const s = dist(u, e) / (THREAT[e.kind] || 1);
    if (s < best) { best = s; threat = e; }
  }
  const threatD = threat ? dist(u, threat) : Infinity;
  const nearestD = known.reduce((m, e) => Math.min(m, dist(u, e)), Infinity);

  const goal = goalFor(u, o, mine, known), obj = o.objectives[goal];

  // Resupply: only when a friend can keep the point and nobody is close.
  if (u.ammo >= 0) {
    p.maxAmmo = Math.max(p.maxAmmo, u.ammo);
    const covered = mine.some(f => f.id !== u.id && f.kind !== "drone" && dist(f, obj) < obj.radius);
    if (u.ammo === 0 && covered && nearestD > 18 * FP) p.refill = true;
    if (p.refill && (u.ammo >= Math.min(6, p.maxAmmo) || nearestD < 12 * FP)) p.refill = false;
  }
  if (p.refill) {
    if (dist(u, spawn) > 2 * FP) {
      const w = dist(u, spawn) < 14 * FP && walkable(u, spawn) ? spawn : waypoint(u, home);
      if (w) drive(u, spec, w, order);
    }
    return true;
  }

  const inside = dist(u, obj) < obj.radius - 0.6 * FP;
  const slot = slotFor(u, obj);

  // Brake before the gun is ready: a still hull that is not turning has no dispersion.
  if (u.kind === "mbt" && pick?.shot && pick.d > 10 * FP && u.reload <= HALT_AT && u.ammo !== 0) {
    const covered = mine.some(f => f.id !== u.id && f.kind !== "drone" && dist(f, obj) < obj.radius);
    if (inside || covered || o.tick < opensAt - 60) {
      // turn only if the threat is about to leave the front arc
      if (threat) {
        const d = turn(u.heading, angle(u, threat));
        if (Math.abs(d) > 640) order.steer = steerFor(spec, d);
      }
      return false;
    }
  }

  // Artillery aims where we are: with nothing to shoot, circle inside the point instead of parking.
  if (JINK && u.kind === "mbt" && inside && !pick?.shot && o.tick - lastShell < JINK_FOR) {
    const a = ((angle(obj, u) + 700) / FULL) * TAU;
    const q = nearestOpen({ x: obj.x + Math.cos(a) * obj.radius * 0.6, y: obj.y + Math.sin(a) * obj.radius * 0.6 });
    if (walkable(u, q)) { drive(u, spec, q, order); return false; }
  }

  if (!inside || (dist(u, slot) > 1.5 * FP && nearestD > 30 * FP)) {
    const w = dist(u, slot) < 14 * FP && walkable(u, slot) ? slot : waypoint(u, fields[goal]) || slot;
    // Short hop away from a close threat: reverse so the front armour stays on it.
    const rev = u.kind === "mbt" && threatD < 26 * FP && dist(u, obj) < 14 * FP &&
      Math.abs(turn(angle(u, w), angle(u, threat))) > 1365;
    drive(u, spec, w, order, rev);
    return false;
  }

  // Scouts cannot hurt an MBT through its armour: keep circling inside the point.
  if (u.kind === "scout" && threat && threat.kind === "mbt" && threatD < 30 * FP) {
    const k = Math.floor((o.tick + u.id * 17) / 25);
    const a = (((k * 1500 + u.id * 700) % FULL) / FULL) * TAU;
    const q = { x: obj.x + Math.cos(a) * obj.radius * 0.6, y: obj.y + Math.sin(a) * obj.radius * 0.6 };
    drive(u, spec, walkable(u, q) ? q : slot, order);
    return false;
  }

  // No firing line while someone contests: shuffle toward them without leaving the point.
  if (!pick?.shot && u.kind !== "scout" && dist(u, obj) < obj.radius - 1.5 * FP) {
    const intruder = known.find(e => e.kind !== "drone" && e.tick === o.tick && dist(e, obj) < obj.radius + 4 * FP);
    if (intruder && walkable(u, intruder)) { drive(u, spec, intruder, order); return false; }
  }

  // Contested but nobody visible inside: someone is hiding in the circle, go and look.
  if (SEARCH && !pick?.shot && obj.state === "contested" && !live.some(e => dist(e, obj) < obj.radius)) {
    const a = (((u.id * 1365 + Math.floor(o.tick / 60) * 900) % FULL) / FULL) * TAU;
    const q = nearestOpen({ x: obj.x + Math.cos(a) * obj.radius * 0.6, y: obj.y + Math.sin(a) * obj.radius * 0.6 });
    if (walkable(u, q)) { drive(u, spec, q, order); return false; }
  }

  // Hold: front armour on the threat. The scout's gun rides the hull, so it faces its target.
  const scoutAim = u.kind === "scout" && pick;
  const want = scoutAim ? angle(u, pick.aim) : angle(u, threat || foeSpawn);
  const d = turn(u.heading, want);
  // deadband: a steady hull has zero gun dispersion
  if (Math.abs(d) > (scoutAim ? 60 : 250)) order.steer = steerFor(spec, d);
  return false;
}

function shoot(u, spec, pick, refilling, order) {
  const gun = spec.gun;
  if (!gun || !pick) return;
  const { c, d, aim, shot } = pick;
  const ready = shot && u.reload === 0 && u.ammo !== 0 && !(refilling && d > 15 * FP);
  if (gun.mode === "lock") {
    order.target = c.id;
    if (ready && u.lockTarget === c.id && u.lockTicks >= (gun.lockTicks || 40)) order.fire = true;
  } else if (gun.mode === "indirect") {
    if (ready) order.fire = [aim.x, aim.y];
  } else {
    order.aimAt = [aim.x, aim.y];
    const size = (Math.atan2(radiusOf(c.kind) * 0.8, d) / TAU) * FULL;
    const tolerance = Math.min(gun.aimTolerance, Math.max(12, size));
    const moving = Math.abs(u.speed) > FP / 40;
    const lowAmmo = u.ammo > 0 && u.ammo <= 5;
    // skip low-odds shots: long range on the move, or long range at a mover when nearly dry
    const wasteful = (u.kind === "mbt" && moving && d > 18 * FP) ||
      (lowAmmo && d > gun.maxRange * 0.6 && Math.abs(c.speed || 0) > FP / 40);
    if (ready && !wasteful && Math.abs(turn(u.turret, angle(u, aim))) <= tolerance) order.fire = true;
  }
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const total = DRAFT.reduce((s, k) => s + (d.costs[k] ?? 99), 0);
    return total <= d.budget && DRAFT.every(k => d.roster.includes(k)) ? DRAFT : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; W = map.width; H = map.height;
    memory = new Map();
    opensAt = rules.objectives?.centreOpensAt ?? rules.centreOpensAt ?? 0;
    lastFocus = 0; detach = null; quietSince = -1; lastShell = -1e9;
    open = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) open[i] = (rules.terrainSpeed[map.terrain[i]] ?? 0) > 0 ? 1 : 0;
    // slower ground costs more; a margin from walls avoids corner snags
    cost = new Int32Array(W * H);
    for (let i = 0; i < W * H; i++) {
      if (!open[i]) continue;
      const x = i % W, y = (i - x) / W;
      let c = Math.round((10 * rules.terrainSpeed[0]) / rules.terrainSpeed[map.terrain[i]]);
      let wall = false;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx >= 0 && ny >= 0 && nx < W && ny < H && !open[ny * W + nx]) wall = true;
        }
      cost[i] = clamp(c + (wall ? 8 : 0), 1, 100);
    }
    const at = t => ({ x: t[0] * FP + FP / 2, y: t[1] * FP + FP / 2 });
    spawn = at(map.spawns[h.side]);
    foeSpawn = at(map.spawns[1 - h.side]);

    const objs = h.objectives;
    const middle = { x: (W * FP) / 2, y: (H * FP) / 2 };
    const ranked = objs.map((_, i) => i).sort((a, b) =>
      objs[b].weight - objs[a].weight || dist(objs[a], middle) - dist(objs[b], middle));
    main = ranked[0];
    sides = ranked.slice(1).sort((a, b) => dist(spawn, objs[a]) - dist(spawn, objs[b]));
    fields = objs.map(distanceField);
    home = distanceField(spawn);

    // Heavies mass on the richest point; scouts (if drafted) collect the flanks.
    plan = new Map();
    let scouts = 0, heavies = 0;
    for (const u of h.units) {
      const flank = u.kind === "scout" && sides.length > 0;
      const lane = flank || u.kind === "drone" ? 0 : [-1, 1, 0, -2, 2][heavies++ % 5];
      plan.set(u.id, {
        goal: flank ? sides[scouts++ % sides.length] : main, lane,
        until: 0, stuckUntil: 0, stuckThrottle: 0, stuckSteer: 0, lastThrottle: 0, refill: false, maxAmmo: 0,
        streak: 0, pivotUntil: 0,
      });
    }
  },

  tick(o) {
    const mine = o.units.filter(u => u.alive);
    if (o.incoming?.length) lastShell = o.tick;
    for (const c of o.contacts) memory.set(c.id, { x: c.x, y: c.y, kind: c.kind, tick: o.tick });
    // A burning wreck marks a kill: forget the contact last seen there.
    if (CLEAR_DEAD && rules.wreckSmoke)
      for (const s of o.smokes || [])
        if (s.radius === rules.wreckSmoke.radius)
          for (const [id, e] of memory) if (e.tick < o.tick && dist(e, s) < 2 * FP) memory.delete(id);
    for (const [id, e] of memory) if (o.tick - e.tick > 160) memory.delete(id);
    const known = [...memory.values()];
    const targets = chooseTargets(mine, o.contacts);
    planRetake(o, mine, known);

    const units = mine.map(u => {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const pick = targets.get(u.id);
      let refilling = false;
      if (o.canMove) {
        if (u.kind === "drone") {
          // spotter: circle ahead of the main point
          const obj = o.objectives[main], len = dist(obj, foeSpawn) || 1, a = o.tick / 60;
          drive(u, spec, {
            x: obj.x + ((foeSpawn.x - obj.x) / len) * 10 * FP + Math.cos(a) * 6 * FP,
            y: obj.y + ((foeSpawn.y - obj.y) / len) * 10 * FP + Math.sin(a) * 6 * FP,
          }, order);
        } else refilling = move(u, spec, o, mine, known, pick, order);
      }
      shoot(u, spec, pick, refilling, order);
      for (const k of ["steer", "throttle"]) if (order[k] !== undefined) order[k] = Math.round(order[k]);
      const p = plan.get(u.id);
      if (p) p.lastThrottle = order.throttle || 0;
      return order;
    });
    return { units };
  },
};
