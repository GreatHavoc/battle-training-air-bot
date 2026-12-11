// Original Air controller: radar/heat missile pursuit with simple beam evasion.
// Draft: two Lance interceptors (radar) + one Kestrel (heat/dogfight), cost 13.
const FP = 65536, M = 10 / FP;
let rules, heights, cells, cell, heightUnit;
const tracks = new Map();

const sub = (a, b) => [a[0]-b[0], a[1]-b[1], a[2]-b[2]];
const add = (a, b) => [a[0]+b[0], a[1]+b[1], a[2]+b[2]];
const mul = (a, k) => [a[0]*k, a[1]*k, a[2]*k];
const dot = (a, b) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2];
const cross = (a, b) => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
const len = a => Math.hypot(a[0], a[1], a[2]);
const norm = a => { const l = len(a); return l > 1e-9 ? mul(a, 1/l) : [1,0,0]; };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function ground(x, y) {
  const i = clamp(Math.round(x / M / cell), 0, cells-1), j = clamp(Math.round(y / M / cell), 0, cells-1);
  return heights[j*cells+i]*heightUnit*M;
}
function steer(u, dir, maxG) {
  const f = mul(u.fwd, 1/FP), up = mul(u.up, 1/FP), d = norm(dir);
  const c = clamp(dot(d, f), -1, 1), e = sub(d, mul(f, c));
  const level = sub([0,0,1], mul(f, f[2]));
  const L = len(e) > 1e-6 ? add(mul(norm(e), Math.min(maxG, Math.acos(c)*14)), level) : level;
  const right = cross(up, f), want = norm(L);
  const phi = Math.atan2(dot(want, right), dot(want, up));
  return { roll: Math.round(clamp(phi*2.5, -1, 1)*FP), pull: Math.round((Math.abs(phi) < 1.1 ? len(L)*Math.cos(phi) : 0.3)*FP) };
}
function order(u, dir, maxG, throttle, boost, extra) {
  const s = steer(u, dir, maxG);
  return { id: u.id, roll: s.roll, pull: s.pull, throttle: Math.round(throttle), boost: !!boost, ...(extra||{}) };
}

globalThis.controller = {
  draft(h) { return ["lance", "warden", "kestrel"]; },
  hello(h) { rules = h.rules; heights = h.map.heights; cells = h.map.cells; cell = rules.cell; heightUnit = rules.heightUnit; tracks.clear(); },
  tick(o) {
    for (const c of o.contacts) {
      const p = [c.x*M, c.y*M, c.alt*M];
      let v = [0,0,0];
      if (c.vel) v = mul(c.vel, 1/FP);
      else { const prev = tracks.get(c.id); if (prev && o.tick > prev.tick) v = mul(sub(p, prev.p), 20/(o.tick-prev.tick)); }
      tracks.set(c.id, { p, v, tick: o.tick, radar: !!c.radar, kind: c.kind });
    }
    const units = [];
    for (const u of o.units) {
      if (!u.alive) continue;
      const p = [u.x*M, u.y*M, u.alt*M], v = mul(u.vel, 1/FP), f = mul(u.fwd, 1/FP);
      const spec = rules.craft[u.kind];
      let dir = null, extra = {}, maxG = 7, throttle = FP, boost = true;

      // Beam a visible incoming missile; a flare helps against heat seekers.
      let threat = null, td = Infinity;
      for (const t of o.threats) { const d = len(sub([t.x*M,t.y*M,t.alt*M], p)); if (d < td) { td = d; threat = t; } }
      if (threat && td < 4000) {
        const los = norm(sub([threat.x*M,threat.y*M,threat.alt*M], p));
        let side = norm(cross(los, [0,0,1])); if (dot(side, f) < 0) side = mul(side, -1);
        dir = norm(add(side, [0,0, u.alt*M - u.ground*M > 1800 ? -0.3 : 0.12]));
        maxG = 9; throttle = Math.round(0.45*FP); boost = false;
        if (u.flares > 0) extra.flare = true;
      } else {
        // Nearest fresh contact.
        let best = null, bd = Infinity;
        for (const [id, t] of tracks) { if (o.tick - t.tick > 40) continue; const d = len(sub(t.p, p)); if (d < bd) { bd = d; best = {id, ...t}; } }
        if (best) {
          const rel = sub(best.p, p), los = norm(rel);
          const off = Math.acos(clamp(dot(los, f), -1, 1));
          const inFlight = o.missiles.filter(m => m.target === best.id);
          if (u.radar > 0 && best.radar && u.launchReady && inFlight.filter(m=>m.weapon==="radar").length === 0 && bd < spec.radarRange*M*0.7 && bd > 3200 && off < 0.9)
            extra.launch = { weapon: "radar", target: best.id };
          else if (u.heat > 0 && u.launchReady && inFlight.length === 0 && bd < 5600 && bd > 600 && off < 0.45)
            extra.launch = { weapon: "heat", target: best.id };

          if (bd < 1500 && u.ammo > 0) {
            // Lead the target and drop shells by gravity over time-of-flight.
            const muzzle = rules.gun.muzzle / FP;
            let tof = bd / muzzle, aim = rel;
            for (let i = 0; i < 3; i++) { aim = add(add(rel, mul(best.v, tof)), [0,0,0.5*9.81*tof*tof]); tof = len(aim)/muzzle; }
            dir = norm(aim);
            const offAim = Math.acos(clamp(dot(dir, f), -1, 1));
            if (offAim < Math.max(0.02, 18/Math.max(bd,50))) extra.fire = true;
            maxG = 8; boost = len(v) < 150;
          } else {
            const tgo = clamp(bd / Math.max(len(v), 100), 0, 6);
            dir = norm(add(rel, mul(best.v, tgo*0.5)));
            // Keep the target in the radar cone from mid range instead of charging head-on.
            if (u.radar > 0 && bd > 3800 && bd < 7000) {
              const side = norm(cross(los, [0,0,1])); const sgn = u.id % 2 === 0 ? 1 : -1;
              dir = norm(add(mul(los, 0.78), mul(side, 0.62*sgn)));
            }
            maxG = len(v) < 160 ? 4 : 8;
            boost = bd > 2500;
          }
        }
      }
      if (!dir) {
        // No contact: orbit high over our surviving ground targets.
        const own = o.targets.filter(t => t.side === o.side && t.hp > 0);
        let cx = rules.size*M/2, cy = cx;
        if (own.length) { cx = 0; cy = 0; for (const t of own) { cx += t.x*M/own.length; cy += t.y*M/own.length; } }
        const centre = [cx, cy, 5200 + (u.id % 3)*350];
        const to = sub(centre, p), flat = Math.hypot(to[0], to[1]);
        dir = flat > 3000 ? [to[0], to[1], clamp(to[2], -flat*0.25, flat*0.25)] : [-to[1], to[0], clamp(to[2]/2000, -0.2, 0.2)*flat];
        maxG = 4; throttle = FP; boost = false;
      }
      // Terrain avoidance: if the projected path closes on rising ground, bias
      // the heading toward the lower sampled side while climbing; otherwise keep heading.
      {
        const spd = Math.max(len(v), 80);
        const ahead = (yaw, t) => { const vx = v[0]*Math.cos(yaw)-v[1]*Math.sin(yaw), vy = v[0]*Math.sin(yaw)+v[1]*Math.cos(yaw); return p[2] + Math.min(0, v[2])*t - ground(p[0]+vx*t, p[1]+vy*t); };
        let clear = Infinity; for (let t = 0; t <= 8; t++) clear = Math.min(clear, ahead(0, t));
        if (clear < 700) {
          const left = ahead(0.6, 8), right = ahead(-0.6, 8), yaw = left < right ? 0.6 : -0.6;
          const vx = v[0]*Math.cos(yaw)-v[1]*Math.sin(yaw), vy = v[0]*Math.sin(yaw)+v[1]*Math.cos(yaw);
          dir = [vx, vy, Math.max(len(v)*0.55, 70)]; maxG = Math.max(maxG, 7);
        }
      }
      units.push(order(u, dir, maxG, throttle, boost, extra));
    }
    return { tick: o.tick, units };
  }
};
