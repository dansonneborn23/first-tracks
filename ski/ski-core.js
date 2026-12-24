// public/ski/ski-core.js — the ski game's world and physics, with no DOM and no three.js, so it
// runs in Node for the unit tests (tools/ski-core.test.cjs) as well as in public/ski.html.
//
// A world is built from one baked resort file (tools/ski-bake.cjs):
//   - a height function over the real elevation grid (bicubic), plus small rollers, powder lumps
//     and moguls, shared by the picture and the physics;
//   - rasters at 4 m: how groomed the snow is, how dense the trees are, where moguls are, and
//     which trail is underfoot;
//   - tree positions from an integer hash that the forest shader repeats exactly (ski-gfx.js);
//   - lifts, trail signs, and the rider's physics and autopilot.
// Coordinates: x east, z south, y up in metres above the file's lowest point (world.hMin).
// See docs/superpowers/specs/2026-12-15-ski-game-design.md.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.SkiCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const G = 9.81;
  const MASK_CELL = 4;          // metres per raster cell
  const TREE_CELL = 6;          // one candidate tree per 6 m square
  const TREE_FILL = 0.82;       // share of forest squares that hold a tree
  const WIDTH = [44, 38, 30, 24];                 // trail width by difficulty, metres
  const DIFF_NAME = ["Green", "Blue", "Black", "Double black"];
  const SURFACE = new Set(["t-bar", "j-bar", "platter", "drag_lift", "rope_tow"]);
  const CHAIR_SPEED = 5;        // metres a second along the cable
  const CABLE_HALF = 2.4;       // the up and down cables sit this far either side of the lift line
  const STATION_H = 3.25, SEAT_DROP = 2.55, SEAT_EYE = 0.82;
  // The unloading deck at a chairlift's top station: a level platform built up under the arriving chairs
  // (so boots meet it as the seat comes in), then a ramp falling away ahead until it meets the hill.
  // DECK: platform height over the station's snow, where the ramp starts, its fall per metre, how far
  // back and ahead it reaches along the line, and its two edges across it.
  const DECK = { h: 0.45, flat: 1.5, fall: 0.16, a0: -9, a1: 12, l0: CABLE_HALF - 1.9, l1: CABLE_HALF + 3.0 }, OFF_S = 3.9, OFF_GLIDE = 3.2;      // OFF_GLIDE: the speed the rider still has at the foot of the ramp, where the run becomes theirs
  function deckY(w, T, x, z) {              // the top of the deck at a point, or the snow where there is none
    const a = (x - T.x) * T.dx + (z - T.z) * T.dz, lat = (x - T.x) * T.dz - (z - T.z) * T.dx, g = w.height(x, z);
    if (a < DECK.a0 || a > DECK.a1 || lat < DECK.l0 || lat > DECK.l1) return g;
    return Math.max(g, T.ground + DECK.h - Math.max(0, a - DECK.flat) * DECK.fall);
  }
  // Riders load just past the bottom bullwheel, under the station roof, where the cable is still at
  // station height and the seat comes by at knee height. (Further out the cable is already climbing.)
  const LOAD_S = 0.8, SIT = 1.6;   // SIT: the seconds a rider takes to go from standing on the board to riding at the chair's speed
  const RIDABLE = new Set(["chair_lift", "gondola", "mixed_lift", "cable_car", "t-bar", "j-bar", "platter", "drag_lift", "rope_tow"]);

  const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
  const lerp = (a, b, t) => a + (b - a) * t;
  const smooth = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  const smoother = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * t * (t * (t * 6 - 15) + 10); };   // no jolt at either end
  const wrapPi = (a) => { a = (a + Math.PI) % (2 * Math.PI); if (a < 0) a += 2 * Math.PI; return a - Math.PI; };

  // The forest shader computes this same hash with uint arithmetic; keep the two in step.
  function hash2(i, j) {
    let h = Math.imul(i, 0x27d4eb2d) ^ Math.imul(j, 0x165667b1);
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
    h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
    return (h ^ (h >>> 15)) >>> 0;
  }
  function vnoise(x, z) {
    const i = Math.floor(x), j = Math.floor(z);
    let u = x - i, v = z - j; u = u * u * (3 - 2 * u); v = v * v * (3 - 2 * v);
    const a = hash2(i, j) / 4294967295, b = hash2(i + 1, j) / 4294967295;
    const c = hash2(i, j + 1) / 4294967295, d = hash2(i + 1, j + 1) / 4294967295;
    return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
  }

  function decodeHeights(b64, n) {
    let bytes;
    if (typeof Buffer !== "undefined") bytes = new Uint8Array(Buffer.from(b64, "base64"));
    else { const s = atob(b64); bytes = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i); }
    const H = new Float32Array(n);
    for (let i = 0; i < n; i++) H[i] = (bytes[2 * i] | (bytes[2 * i + 1] << 8)) / 10;
    return H;
  }

  function distSeg(px, pz, ax, az, bx, bz) {
    const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz;
    const t = l2 > 0 ? clamp(((px - ax) * dx + (pz - az) * dz) / l2, 0, 1) : 0;
    return Math.hypot(px - ax - dx * t, pz - az - dz * t);
  }

  function createWorld(data) {
    const { nx, nz, cell, x0, z0 } = data;
    const H = decodeHeights(data.heights, nx * nz);
    const x1 = x0 + (nx - 1) * cell, z1 = z0 + (nz - 1) * cell;
    const w = { id: data.id, lat0: data.lat0, lon0: data.lon0, name: data.name, region: data.region, source: data.source, nx, nz, cell, x0, z0, x1, z1, hMin: data.hMin, treeline: data.treeline == null ? null : data.treeline - data.hMin, H };
    w.shop = SHOPS[w.id] || SHOP;

    // ---- heights
    const cw = (t, o) => { const t2 = t * t, t3 = t2 * t; o[0] = -0.5 * t3 + t2 - 0.5 * t; o[1] = 1.5 * t3 - 2.5 * t2 + 1; o[2] = -1.5 * t3 + 2 * t2 + 0.5 * t; o[3] = 0.5 * t3 - 0.5 * t2; };
    const wu = [0, 0, 0, 0], wv = [0, 0, 0, 0];
    w.baseH = function (x, z) {            // Catmull-Rom over the elevation grid
      const fx = clamp((x - x0) / cell, 1, nx - 2.001), fz = clamp((z - z0) / cell, 1, nz - 2.001);
      const i = Math.floor(fx), j = Math.floor(fz);
      cw(fx - i, wu); cw(fz - j, wv);
      let s = 0;
      for (let b = 0; b < 4; b++) { const o = (j - 1 + b) * nx + i - 1; s += wv[b] * (wu[0] * H[o] + wu[1] * H[o + 1] + wu[2] * H[o + 2] + wu[3] * H[o + 3]); }
      return s;
    };
    w.farH = function (x, z) {             // exactly what the far mesh's triangles show
      const fx = clamp((x - x0) / cell, 0, nx - 1.001), fz = clamp((z - z0) / cell, 0, nz - 1.001);
      const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j, o = j * nx + i;
      const a = H[o], b = H[o + 1], c = H[o + nx], d = H[o + nx + 1];
      return u + v <= 1 ? a + (b - a) * u + (c - a) * v : d + (c - d) * (1 - u) + (b - d) * (1 - v);
    };

    // ---- trails and lifts
    w.trails = data.trails.map((t, idx) => {
      const pts = Float32Array.from(t.p), n = pts.length / 2;
      const glade = !!t.gl, area = !!t.a;
      const width = glade ? 44 : t.n ? WIDTH[t.d] : Math.min(WIDTH[t.d], 26);
      const cum = new Float32Array(n);
      for (let k = 1; k < n; k++) cum[k] = cum[k - 1] + Math.hypot(pts[2 * k] - pts[2 * k - 2], pts[2 * k + 1] - pts[2 * k - 1]);
      return { idx, name: t.n, diff: t.d, glade, area, mogul: !!t.mg || (t.d === 3 && !glade && !area), width, pts, n, cum, len: cum[n - 1] };
    });
    w.lifts = data.lifts.map((l, idx) => {
      const pts = Float32Array.from(l.p), n = pts.length / 2;
      const bx = pts[0], bz = pts[1], tx = pts[2 * n - 2], tz = pts[2 * n - 1];
      let len = 0; for (let k = 1; k < n; k++) len += Math.hypot(pts[2 * k] - pts[2 * k - 2], pts[2 * k + 1] - pts[2 * k - 1]);
      const by = w.baseH(bx, bz), ty = w.baseH(tx, tz);
      return { idx, name: l.n, type: l.t, pts, n, len, bottom: { x: bx, z: bz, y: by }, top: { x: tx, z: tz, y: ty }, vertical: ty - by, ridable: RIDABLE.has(l.t) && ty - by >= (l.t === "chair_lift" ? 12 : 45) };      // a short chair still counts; a carpet or a beginners' tow does not
    });

    // ---- which trees grow where: bare hardwoods low on the Vermont mountains with spruce and fir
    // above; at Breckenridge bare aspen at the bottom, then lodgepole pine and fir
    {
      const rb = w.lifts.filter(l => l.ridable), yb = rb.length ? Math.min(...rb.map(l => l.bottom.y)) : 0, yt = rb.length ? Math.max(...rb.map(l => l.top.y)) : 600;
      w.forest = w.id === "breckenridge" ? { y0: yb, y1: yb + 260, f0: 0.42, f1: 0, pine: 0.6, bark: 1 } : { y0: yb + 30, y1: yb + 0.6 * (yt - yb), f0: 0.62, f1: 0.03, pine: 0, bark: 0 };
    }
    w.hardAt = (y) => lerp(w.forest.f0, w.forest.f1, smooth(w.forest.y0, w.forest.y1, y));

    // ---- bases: where lift bottoms meet (or, failing that, the lowest lift). Each has a lodge and a
    // waffle cabin on the downhill side, both solid.
    w.props = [];
    {
      const rb = w.lifts.filter(l => l.ridable), used = new Set(), bases = [];
      for (const l of rb) {
        if (used.has(l)) continue;
        const grp = rb.filter(o => !used.has(o) && Math.hypot(o.bottom.x - l.bottom.x, o.bottom.z - l.bottom.z) < 220);
        if (grp.length < 2) continue;
        grp.forEach(o => used.add(o));
        bases.push({ x: grp.reduce((a, o) => a + o.bottom.x, 0) / grp.length, z: grp.reduce((a, o) => a + o.bottom.z, 0) / grp.length });
      }
      if (!bases.length && rb.length) { const l = rb.reduce((a, o) => o.bottom.y < a.bottom.y ? o : a); bases.push({ x: l.bottom.x, z: l.bottom.z }); }
      for (const b of bases) {
        let dx = w.baseH(b.x - 30, b.z) - w.baseH(b.x + 30, b.z), dz = w.baseH(b.x, b.z - 30) - w.baseH(b.x, b.z + 30);   // downhill
        const l = Math.hypot(dx, dz) || 1; dx /= l; dz /= l;
        const yaw = Math.atan2(-dx, -dz);                                               // fronts face up the hill
        w.props.push({ kind: "lodge", x: b.x + dx * 62, z: b.z + dz * 62, r: 13, yaw });
        w.props.push({ kind: "waffle", x: b.x + dx * 40 - dz * 36, z: b.z + dz * 40 + dx * 36, r: 4.6, yaw });
        w.props.push({ kind: "cat", x: b.x + dx * 58 + dz * 30, z: b.z + dz * 58 - dx * 30, r: 4, yaw: yaw + 0.7 });
      }
      // and one parked beside the top of each lift, highest first, to find on the way down: no two within
      // 160 m of each other, and no more than CAT.most on a mountain
      for (const l of rb.slice().sort((a, o) => o.top.y - a.top.y)) {
        const dx = l.top.x - l.bottom.x, dz = l.top.z - l.bottom.z, k = Math.hypot(dx, dz) || 1, x = l.top.x + dz / k * 26 - dx / k * 16, z = l.top.z - dx / k * 26 - dz / k * 16;
        const cats = w.props.filter(p => p.kind === "cat"); if (cats.length >= CAT.most) break;
        if (cats.some(p => Math.hypot(p.x - x, p.z - z) < 160) || w.props.some(p => Math.hypot(p.x - x, p.z - z) < p.r + 8)) continue;
        w.props.push({ kind: "cat", x, z, r: 4, yaw: Math.atan2(dx, dz) + 0.5 });
      }
    }

    // ---- jumps: a terrain park line of kickers and rollers down one trail, and small side hits
    // at the edges of the groomed blues and blacks. u runs downhill from the lip, v across.
    w.jumps = [];
    {
      const tmp = { x: 0, z: 0, dx: 0, dz: 1 };
      const okAt = (tr, s) => {
        if (s < 60 || s > tr.len - 70) return false;
        const a = pointAt(tr, s - 14, {}), b = pointAt(tr, s + 22, {}), c = pointAt(tr, s, tmp);
        const slope = (w.baseH(a.x, a.z) - w.baseH(b.x, b.z)) / 36;
        if (slope < 0.1 || slope > 0.36) return false;
        const d1 = Math.atan2(c.x - a.x, c.z - a.z), d2 = Math.atan2(b.x - c.x, b.z - c.z);
        if (Math.abs(wrapPi(d1 - d2)) > 0.3) return false;
        for (const l of w.lifts) if (Math.hypot(l.bottom.x - c.x, l.bottom.z - c.z) < 90 || Math.hypot(l.top.x - c.x, l.top.z - c.z) < 70) return false;
        for (const p of w.props) if (Math.hypot(p.x - c.x, p.z - c.z) < 60) return false;
        return true;
      };
      const put = (tr, s, side, kind, h, len, wid) => {
        const c = pointAt(tr, s, tmp), o = tr.width * side;
        const j = { kind, x: c.x - c.dz * o, z: c.z + c.dx * o, dx: c.dx, dz: c.dz, h, len, wid, back: kind === "kicker" ? 2.2 + h : len, trail: tr.idx, s, o };
        if (w.jumps.some(q => Math.hypot(q.x - j.x, q.z - j.z) < (kind === "roller" || q.kind === "roller" ? 9 : 26))) return;
        w.jumps.push(j);
      };
      const cand = w.trails.filter(t => !t.area && !t.glade && !t.mogul && t.name);
      let park = cand.find(t => /park|playground/i.test(t.name) && t.len > 250) || null;
      if (!park) {
        let best = 0;
        for (const t of cand) {
          if (t.diff > 1 || t.len < 420) continue;
          let n = 0; for (let s = 70; s < t.len - 70; s += 75) if (okAt(t, s)) n++;
          const sc = n * 10 + t.diff * 6 - Math.abs(t.len - 900) / 200;
          if (n >= 4 && sc > best) { best = sc; park = t; }
        }
      }
      if (park) {
        park.park = true; w.park = park.idx;
        const sizes = [1.0, 1.4, 1.8]; let n = 0;
        for (let s = 70; s < park.len - 70; s += 75) {
          if (!okAt(park, s)) continue;
          const h = sizes[n++ % 3];
          put(park, s, 0.17, "kicker", h, 6 + 3 * h, 8);
          for (let k = 0; k < 3; k++) put(park, s - 18 + k * 13, -0.24, "roller", 0.6, 4.5, 7);
        }
      }
      // side hits down every groomed trail: one about every 130 m where the pitch suits, small on greens,
      // bigger on blues and blacks, each trail keeping to one side so they string into a line
      for (const t of cand) {
        if (t === park || t.diff > 2 || t.len < 260 || w.jumps.length > 420) continue;
        const side = (hash2(t.idx, 9) & 1 ? 1 : -1) * 0.24;
        for (let s = 110 + hash2(t.idx, 5) % 60, n = 0; s < t.len - 90; s += 130) if (okAt(t, s)) { const h = t.diff === 0 ? 0.55 : [0.75, 0.95, 0.75, 1.15][n++ % 4]; put(t, s, side, "kicker", h, 5 + 2 * h, 7); }
      }
      // the line that takes them all: down each trail that has kickers, from a run-in above the first to
      // the landing of the last, easing across to each one. pts: x, z, x, z ... about every 3 m.
      w.jumpLines = [];
      for (const t of w.trails) {
        const js = w.jumps.filter(j => j.trail === t.idx && j.kind === "kicker").sort((a, b) => a.s - b.s); if (!js.length) continue;
        const pts = [], c = {}, s0 = Math.max(8, js[0].s - 70), s1 = Math.min(t.len - 5, js[js.length - 1].s + 28);
        for (let s = s0; s <= s1; s += 3) {
          let k = 0; while (k < js.length - 1 && js[k + 1].s < s) k++;
          const a = js[k], b = js[Math.min(js.length - 1, k + 1)];
          const o = s <= js[0].s ? a.o * smooth(js[0].s - 70, js[0].s - 22, s) : a === b ? a.o : lerp(a.o, b.o, smooth(a.s + 20, b.s - 22, s));
          pointAt(t, s, c); pts.push(c.x - c.dz * o, c.z + c.dx * o);
        }
        w.jumpLines.push({ trail: t.idx, pts: Float32Array.from(pts), jumps: js.length });
      }
      const JG = 32, jw = Math.floor((x1 - x0) / JG) + 1, jh = Math.floor((z1 - z0) / JG) + 1, grid = new Array(jw * jh).fill(null);
      for (const j of w.jumps) {
        const R = Math.max(j.len, j.back) + j.wid;
        for (let b = Math.floor((j.z - R - z0) / JG); b <= Math.floor((j.z + R - z0) / JG); b++) for (let a = Math.floor((j.x - R - x0) / JG); a <= Math.floor((j.x + R - x0) / JG); a++) {
          if (a < 0 || b < 0 || a >= jw || b >= jh) continue;
          (grid[b * jw + a] || (grid[b * jw + a] = [])).push(j);
        }
      }
      w.jumpH = function (x, z) {
        const a = Math.floor((x - x0) / JG), b = Math.floor((z - z0) / JG);
        if (a < 0 || b < 0 || a >= jw || b >= jh) return 0;
        const list = grid[b * jw + a]; if (!list) return 0;
        let h = 0;
        for (const j of list) {
          const px = x - j.x, pz = z - j.z, u = px * j.dx + pz * j.dz, v = Math.abs(px * j.dz - pz * j.dx);
          if (v > j.wid / 2 || u < -j.len || u > j.back) continue;
          const lat = 1 - smooth(j.wid / 2 - 1.6, j.wid / 2, v);
          let pr;
          if (j.kind === "roller") { const c = Math.cos(u / j.len * Math.PI / 2); pr = c * c; }
          else if (u <= 0) pr = Math.pow((u + j.len) / j.len, 1.7);
          else { const q = 1 - u / j.back; pr = q * q; }
          h = Math.max(h, j.h * lat * pr);
        }
        return h;
      };
    }

    // ---- rasters
    const mx = Math.floor((x1 - x0) / MASK_CELL) + 1, mz = Math.floor((z1 - z0) / MASK_CELL) + 1;
    const groom = new Uint8Array(mx * mz), trees = new Uint8Array(mx * mz).fill(255), bump = new Uint8Array(mx * mz), ice = new Uint8Array(mx * mz);
    const T = new Int16Array(mx * mz).fill(-1), best = new Float32Array(mx * mz).fill(-99);
    w.mx = mx; w.mz = mz; w.maskCell = MASK_CELL; w.groom = groom; w.trees = trees; w.bump = bump; w.T = T; w.ice = ice;
    const cellRange = (lo, hi, o, n) => [clamp(Math.floor((lo - o) / MASK_CELL), 0, n - 1), clamp(Math.ceil((hi - o) / MASK_CELL), 0, n - 1)];
    const paint = (c, tr, edge) => {
      if (edge > -2 && edge > best[c]) { best[c] = edge; T[c] = tr.idx; }
      if (!tr.glade) groom[c] = Math.max(groom[c], 255 * smooth(-3, 3, edge));
      const clear = smooth(-4, 1, edge);
      trees[c] = Math.min(trees[c], 255 * (1 - clear * (tr.glade ? 0.78 : 1)));
      if (tr.mogul) bump[c] = Math.max(bump[c], 255 * smooth(0, 6, edge));
    };
    for (const tr of w.trails) {
      const p = tr.pts;
      if (tr.area) {
        let ax = Infinity, bx = -Infinity, az = Infinity, bz = -Infinity;
        for (let k = 0; k < tr.n; k++) { ax = Math.min(ax, p[2 * k]); bx = Math.max(bx, p[2 * k]); az = Math.min(az, p[2 * k + 1]); bz = Math.max(bz, p[2 * k + 1]); }
        const [i0, i1] = cellRange(ax - 8, bx + 8, x0, mx), [j0, j1] = cellRange(az - 8, bz + 8, z0, mz);
        // The distance to the outline is the least over its sides. Start from the side that was nearest to
        // the cell before, and pass over any side whose box is already further off: the same answer, in
        // a fraction of the sums (a big bowl has hundreds of sides and a hundred thousand cells).
        let near = 0;
        for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
          const px = x0 + i * MASK_CELL, pz = z0 + j * MASK_CELL;
          let inside = false, nq = near ? near - 1 : tr.n - 1, d = distSeg(px, pz, p[2 * near], p[2 * near + 1], p[2 * nq], p[2 * nq + 1]);
          for (let k = 0, q = tr.n - 1; k < tr.n; q = k++) {
            const xa = p[2 * k], za = p[2 * k + 1], xb = p[2 * q], zb = p[2 * q + 1];
            if ((za > pz) !== (zb > pz) && px < (xb - xa) * (pz - za) / (zb - za) + xa) inside = !inside;
            const ex = xa < xb ? (px < xa ? xa - px : px > xb ? px - xb : 0) : (px < xb ? xb - px : px > xa ? px - xa : 0);
            if (ex >= d) continue;
            const ez = za < zb ? (pz < za ? za - pz : pz > zb ? pz - zb : 0) : (pz < zb ? zb - pz : pz > za ? pz - za : 0);
            if (ez >= d) continue;
            const dk = distSeg(px, pz, xa, za, xb, zb);
            if (dk < d) { d = dk; near = k; }
          }
          const edge = inside ? d : -d;
          if (edge > -8) paint(j * mx + i, tr, edge);
        }
        continue;
      }
      const half = tr.width / 2, reach = half + 8;
      for (let k = 1; k < tr.n; k++) {
        const ax = p[2 * k - 2], az = p[2 * k - 1], bx = p[2 * k], bz = p[2 * k + 1];
        const [i0, i1] = cellRange(Math.min(ax, bx) - reach, Math.max(ax, bx) + reach, x0, mx);
        const [j0, j1] = cellRange(Math.min(az, bz) - reach, Math.max(az, bz) + reach, z0, mz);
        for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
          const edge = half - distSeg(x0 + i * MASK_CELL, z0 + j * MASK_CELL, ax, az, bx, bz);
          if (edge > -8) paint(j * mx + i, tr, edge);
        }
      }
    }
    for (const l of w.lifts) {             // lift lines are cut through the woods; stations sit in clearings
      const p = l.pts;
      for (let k = 1; k < l.n; k++) {
        const ax = p[2 * k - 2], az = p[2 * k - 1], bx = p[2 * k], bz = p[2 * k + 1];
        const [i0, i1] = cellRange(Math.min(ax, bx) - 12, Math.max(ax, bx) + 12, x0, mx);
        const [j0, j1] = cellRange(Math.min(az, bz) - 12, Math.max(az, bz) + 12, z0, mz);
        for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
          const c = j * mx + i, edge = 7 - distSeg(x0 + i * MASK_CELL, z0 + j * MASK_CELL, ax, az, bx, bz);
          trees[c] = Math.min(trees[c], 255 * (1 - smooth(-3, 1, edge)));
        }
      }
      for (const s of [l.bottom, l.top]) {
        const [i0, i1] = cellRange(s.x - 46, s.x + 46, x0, mx), [j0, j1] = cellRange(s.z - 46, s.z + 46, z0, mz);
        for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
          const c = j * mx + i, edge = 38 - Math.hypot(x0 + i * MASK_CELL - s.x, z0 + j * MASK_CELL - s.z);
          trees[c] = Math.min(trees[c], 255 * (1 - smooth(-6, 2, edge)));
          groom[c] = Math.max(groom[c], 255 * smooth(-6, 6, edge));
        }
      }
    }
    for (const p of w.props) {              // buildings stand in a groomed clearing
      const R = p.r + 22, [i0, i1] = cellRange(p.x - R - 8, p.x + R + 8, x0, mx), [j0, j1] = cellRange(p.z - R - 8, p.z + R + 8, z0, mz);
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const c = j * mx + i, edge = R - Math.hypot(x0 + i * MASK_CELL - p.x, z0 + j * MASK_CELL - p.z);
        trees[c] = Math.min(trees[c], 255 * (1 - smooth(-6, 2, edge))); groom[c] = Math.max(groom[c], 255 * smooth(-6, 6, edge)); bump[c] = Math.min(bump[c], 255 * (1 - smooth(-6, 2, edge)));
      }
    }
    for (let j = 0; j < mz; j++) for (let i = 0; i < mx; i++) {   // natural thinning, the treeline, and scraped ice
      const c = j * mx + i, x = x0 + i * MASK_CELL, z = z0 + j * MASK_CELL;
      if (groom[c] > 225 && T[c] >= 0 && !bump[c]) {              // where the traffic scrapes a groomed blue or black down to ice
        const tr = w.trails[T[c]];
        if (tr.diff >= 1 && !tr.park) ice[c] = 255 * smooth(0.64, 0.8, vnoise(x / 23 + 31.7, z / 23 - 12.3)) * smooth(225, 255, groom[c]);
      }
      if (bump[c]) {                          // smaller bumps where the hill is gentle
        const sl = Math.hypot(w.farH(x + 12, z) - w.farH(x - 12, z), w.farH(x, z + 12) - w.farH(x, z - 12)) / 24;
        bump[c] *= clamp(sl * 3, 0.3, 1);
      }
      if (!trees[c]) continue;
      let f = 0.62 + 0.38 * smooth(0.25, 0.6, vnoise(x / 170, z / 170));
      if (w.treeline != null) f *= 1 - smooth(w.treeline - 90 + 120 * (vnoise(x / 260, z / 260) - 0.5), w.treeline + 50, w.farH(x, z));
      trees[c] *= f;
    }
    const sample = (A, x, z) => {
      const fx = clamp((x - x0) / MASK_CELL, 0, mx - 1.001), fz = clamp((z - z0) / MASK_CELL, 0, mz - 1.001);
      const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j, o = j * mx + i;
      return ((A[o] * (1 - u) + A[o + 1] * u) * (1 - v) + (A[o + mx] * (1 - u) + A[o + mx + 1] * u) * v) / 255;
    };
    w.groomAt = (x, z) => sample(groom, x, z);
    w.treesAt = (x, z) => sample(trees, x, z);
    w.bumpAt = (x, z) => sample(bump, x, z);
    // The snowcat's tiller: the snow within rad of a point becomes groomed corduroy, with no bumps and no
    // ice. w.groomed is the block of raster cells changed since the picture last took them (or null).
    w.groomed = null;
    w.till = function (x, z, rad) {
      const R = rad + MASK_CELL, i0 = clamp(Math.floor((x - R - x0) / MASK_CELL), 0, mx - 1), i1 = clamp(Math.ceil((x + R - x0) / MASK_CELL), 0, mx - 1), j0 = clamp(Math.floor((z - R - z0) / MASK_CELL), 0, mz - 1), j1 = clamp(Math.ceil((z + R - z0) / MASK_CELL), 0, mz - 1);
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const k = 1 - smooth(rad, rad + MASK_CELL, Math.hypot(x0 + i * MASK_CELL - x, z0 + j * MASK_CELL - z)), c = j * mx + i; if (k <= 0) continue;
        groom[c] = Math.max(groom[c], 255 * k); bump[c] = Math.min(bump[c], 255 * (1 - k)); ice[c] = Math.min(ice[c], 255 * (1 - k));
      }
      const d = w.groomed; w.groomed = d ? { i0: Math.min(d.i0, i0), j0: Math.min(d.j0, j0), i1: Math.max(d.i1, i1), j1: Math.max(d.j1, j1) } : { i0, j0, i1, j1 };
    };
    w.iceAt = (x, z) => sample(ice, x, z);
    w.trailAt = (x, z) => T[clamp(Math.round((z - z0) / MASK_CELL), 0, mz - 1) * mx + clamp(Math.round((x - x0) / MASK_CELL), 0, mx - 1)];

    // ---- the surface the rider is on
    w.detail = function (x, z) {
      const g = sample(groom, x, z), b = sample(bump, x, z);
      const powder = (vnoise(x / 11, z / 11) - 0.5) * 0.7 + (vnoise(x / 4.3, z / 4.3) - 0.5) * 0.2;
      const rollers = (vnoise(x / 38, z / 38) - 0.5) * 0.5;
      let d = lerp(powder, rollers, g);
      if (b > 0.01) d += b * 0.5 * Math.sin(x * 0.86 + 4 * vnoise(x / 11, z / 11)) * Math.sin(z * 0.74 + 4 * vnoise(z / 11 + 40, x / 11));
      if (g > 0.04 && g < 0.96) d += 4 * g * (1 - g) * 0.26 * vnoise(x / 2.7, z / 2.7);       // snow pushed to the trail's edge
      return d + w.jumpH(x, z);
    };
    w.height = (x, z) => w.baseH(x, z) + w.detail(x, z);
    w.normal = function (x, z, o) {
      const e = 0.8;
      const dx = (w.height(x + e, z) - w.height(x - e, z)) / (2 * e), dz = (w.height(x, z + e) - w.height(x, z - e)) / (2 * e);
      const l = 1 / Math.hypot(dx, 1, dz);
      o.x = -dx * l; o.y = l; o.z = -dz * l;
      return o;
    };
    w.inBounds = (x, z, m) => x > x0 + m && x < x1 - m && z > z0 + m && z < z1 - m;

    // ---- trees: one candidate per TREE_CELL square, kept when the hash beats the local density
    const treeOut = { x: 0, z: 0, h: 0, s: 0, sp: 0 };
    w.felled = new Set();                   // trees the snowcat has driven over, by cell
    w.treeInCell = function (i, j, o) {
      o = o || treeOut;
      if (w.felled.size && w.felled.has(i * 8192 + j)) return null;
      const h = hash2(i, j);
      const x = (i + 0.2 + 0.6 * ((h & 1023) / 1023)) * TREE_CELL, z = (j + 0.2 + 0.6 * (((h >>> 10) & 1023) / 1023)) * TREE_CELL;
      if (((h >>> 20) & 4095) / 4095 >= sample(trees, x, z) * TREE_FILL) return null;
      const a = h & 1023, b = (h >>> 10) & 1023, s = (a * 7 + b * 3) % 1024 / 1023, gy = w.farH(x, z);
      const sp = (a * 13 + b * 5 + 300) % 1024 / 1023 < w.hardAt(gy) ? 1 : (a * 3 + b * 11 + 77) % 1024 / 1023 < w.forest.pine ? 2 : 0;   // fir, bare hardwood or aspen, pine
      let ht = sp === 1 ? 9 + 8 * s : sp === 2 ? 10 + 9 * s : 8 + 9 * s;
      if (w.treeline != null) ht *= lerp(1, 0.45, smooth(w.treeline - 160, w.treeline, gy));
      o.x = x; o.z = z; o.h = ht; o.s = s; o.sp = sp;
      return o;
    };
    w.treeHit = function (x, z, rad) {
      const ci = Math.floor(x / TREE_CELL), cj = Math.floor(z / TREE_CELL);
      for (let j = cj - 1; j <= cj + 1; j++) for (let i = ci - 1; i <= ci + 1; i++) {
        const t = w.treeInCell(i, j);
        if (t && (t.x - x) * (t.x - x) + (t.z - z) * (t.z - z) < rad * rad) return t;
      }
      return null;
    };

    // ---- lift lines: the cable from station to station over the towers. Chairs go up one side,
    // round the bullwheel and down the other; the picture and the ride both read this.
    w.liftLine = function (l) {
      if (l.line) return l.line;
      const surface = SURFACE.has(l.type), ch = surface ? 5 : 9.4, p = l.pts, pts = [], ss = [];
      if (surface) { const n = Math.max(2, Math.round(l.len / 62) + 1); for (let k = 0; k < n; k++) ss.push(l.len * k / (n - 1)); }
      else { const m = Math.max(2, Math.round((l.len - 28) / 62) + 1); ss.push(0); for (let k = 0; k < m; k++) ss.push(14 + (l.len - 28) * k / (m - 1)); ss.push(l.len); }
      for (let k = 0; k < ss.length; k++) {
        const s = ss[k]; let a = 1, run = 0;
        while (a < l.n - 1 && run + Math.hypot(p[2 * a] - p[2 * a - 2], p[2 * a + 1] - p[2 * a - 1]) < s) { run += Math.hypot(p[2 * a] - p[2 * a - 2], p[2 * a + 1] - p[2 * a - 1]); a++; }
        const sl = Math.hypot(p[2 * a] - p[2 * a - 2], p[2 * a + 1] - p[2 * a - 1]) || 1, f = clamp((s - run) / sl, 0, 1);
        const x = lerp(p[2 * a - 2], p[2 * a], f), z = lerp(p[2 * a - 1], p[2 * a + 1], f), station = !surface && (k === 0 || k === ss.length - 1), ground = w.height(x, z);
        pts.push({ x, z, ground, y: ground + (station ? STATION_H : ch), dx: (p[2 * a] - p[2 * a - 2]) / sl, dz: (p[2 * a + 1] - p[2 * a - 1]) / sl, s, station });
      }
      return l.line = { pts, len: l.len, surface, n: surface ? 0 : Math.max(2, Math.floor(l.len / 30)), loop: 2 * l.len + 2 * Math.PI * CABLE_HALF };
    };

    // ---- things beside the trails. Snow guns and the poles of SLOW banners are solid; lift-line
    // ropes and fences are only drawn. Standing people wait in the lift lines and by the cabin.
    w.furn = []; w.people = []; w.ropes = [];
    {
      const solid = [];
      const c = { x: 0, z: 0, dx: 0, dz: 1 };
      let guns = 0, slows = 0;
      for (const tr of w.trails) {
        if (tr.area || tr.glade || !tr.name) continue;
        if (tr.diff <= 1 && !tr.mogul && tr.len > 300 && guns < 70) {
          for (let s = 60 + hash2(tr.idx, 9) % 90; s < tr.len - 40 && guns < 70; s += 170) {
            pointAt(tr, s, c); const side = hash2(tr.idx, 3) & 1 ? 1 : -1, o = (tr.width / 2 + 1.5) * side, x = c.x - c.dz * o, z = c.z + c.dx * o;
            if (w.trailAt(x, z) >= 0 && w.groomAt(x, z) > 0.6) continue;         // that edge is another trail
            w.furn.push({ kind: "gun", x, z, y: w.height(x, z), yaw: Math.atan2(c.dz * side, c.dx * side) }); solid.push({ x, z, r: 0.45 }); guns++;
          }
        }
        if (tr.diff <= 1 && tr.len > 200 && slows < 24) {                         // SLOW where a green or blue runs out at a lift
          const ex = tr.pts[2 * tr.n - 2], ez = tr.pts[2 * tr.n - 1];
          if (!w.lifts.some(l => l.ridable && Math.hypot(l.bottom.x - ex, l.bottom.z - ez) < 170)) continue;
          pointAt(tr, tr.len - 150, c); const side = hash2(tr.idx, 4) & 1 ? 1 : -1, o = tr.width * 0.2 * side, x = c.x - c.dz * o, z = c.z + c.dx * o;
          if (w.furn.some(f => f.kind === "slow" && Math.hypot(f.x - x, f.z - z) < 70)) continue;
          w.furn.push({ kind: "slow", x, z, y: w.height(x, z), yaw: Math.atan2(c.dx, c.dz) }); slows++;
          for (const e of [-1, 1]) solid.push({ x: x - c.dz * 1.6 * e, z: z + c.dx * 1.6 * e, r: 0.3 });
          for (const e of [-1, 1]) {                                              // orange fence along that edge of the trail
            const fo = (tr.width / 2 - 1) * e, fx = c.x - c.dz * fo, fz = c.z + c.dx * fo;
            w.furn.push({ kind: "fence", x: fx, z: fz, y: w.height(fx, fz), yaw: Math.atan2(c.dx, c.dz) + e * 0.12 });
          }
        }
      }
      for (const l of w.lifts) {
        if (!l.ridable || SURFACE.has(l.type)) continue;
        const L = w.liftLine(l), P = L.pts[0], rx = P.dz, rz = -P.dx;             // the up side is on this hand
        for (const e of [-3.1, -1.5, 1.5]) {                                     // ropes: the rider's lane to the load board, and the waiting line beside it
          const ax = P.x + rx * (CABLE_HALF + e) - P.dx * 13, az = P.z + rz * (CABLE_HALF + e) - P.dz * 13, bx = P.x + rx * (CABLE_HALF + e) + P.dx * 3, bz = P.z + rz * (CABLE_HALF + e) + P.dz * 3;
          w.ropes.push({ ax, az, ay: w.height(ax, az), bx, bz, by: w.height(bx, bz) });
        }
        for (let k = 0; k < 3; k++) {
          const d = 4.6 + k * 2.3, o = CABLE_HALF - 2.3 + (k % 2 ? 0.25 : -0.2), x = P.x + rx * o - P.dx * d, z = P.z + rz * o - P.dz * d, h = hash2(l.idx, k + 20);
          w.people.push({ x, z, y: w.height(x, z), yaw: Math.atan2(P.dx, -P.dz) + ((h & 15) - 7) * 0.03, kit: h & 16 ? 1 : 0, col: (h >>> 5) % 8, lift: l.idx });
        }
        {                                                                        // the lift attendant, on foot beside the load board, a hand out for the chair
          const x = P.x + rx * (CABLE_HALF + 1.8) + P.dx * (LOAD_S + 2.3), z = P.z + rz * (CABLE_HALF + 1.8) + P.dz * (LOAD_S + 2.3), fx = -P.dx * 0.9 - rx * 0.45, fz = -P.dz * 0.9 - rz * 0.45;
          w.people.push({ x, z, y: w.height(x, z), yaw: Math.atan2(fx, -fz), kit: 2, col: 0, lift: l.idx, staff: true });
        }
        {                                                                        // and the one at the top, on the deck by the stop levers, watching the chairs come in
          const T = L.pts[L.pts.length - 1], tx = T.dz, tz = -T.dx, x = T.x + tx * (CABLE_HALF + 2.6) + T.dx * 0.75, z = T.z + tz * (CABLE_HALF + 2.6) + T.dz * 0.75, fx = -T.dx * 0.85 - tx * 0.5, fz = -T.dz * 0.85 - tz * 0.5;
          w.people.push({ x, z, y: deckY(w, T, x, z), yaw: Math.atan2(fx, -fz), kit: 2, col: 3, lift: l.idx, staff: true, top: true });
        }
      }
      for (const p of w.props) if (p.kind === "waffle") {                         // people eating their waffles either side of the window
        const fx = Math.sin(p.yaw), fz = Math.cos(p.yaw), sx = fz, sz = -fx;
        [[-6.2, 4.9, 0.9], [-7.4, 6.2, -1.9], [-7.0, 3.0, 1.5], [5.9, 5.6, -0.9], [7.0, 3.9, -1.7]].forEach(([a, b, turn], k) => {
          const x = p.x + sx * a + fx * b, z = p.z + sz * a + fz * b, h = hash2(p.x | 0, k + 3);
          w.people.push({ x, z, y: w.height(x, z), yaw: Math.atan2(fx, -fz) + Math.PI + turn, kit: 2, col: (h >>> 5) % 8, lift: -1, waffle: h & 1 ? "maple" : "chocolate" });
        });
      }
      const OG = 16, grid = new Map(), key = (i, j) => i * 65536 + j;
      for (const o of solid) for (let j = Math.floor((o.z - 1) / OG); j <= Math.floor((o.z + 1) / OG); j++) for (let i = Math.floor((o.x - 1) / OG); i <= Math.floor((o.x + 1) / OG); i++) { const k = key(i, j); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(o); }
      w.obstHit = function (x, z, rad) {
        const list = grid.get(key(Math.floor(x / OG), Math.floor(z / OG))); if (!list) return null;
        for (const o of list) if ((o.x - x) * (o.x - x) + (o.z - z) * (o.z - z) < (rad + o.r) * (rad + o.r)) return o;
        return null;
      };
    }

    // ---- signs: one at the top of each named trail (not where a trail merely continues)
    w.signs = [];
    for (const tr of w.trails) {
      if (!tr.name) continue;
      const p = tr.pts, tx = p[0], tz = p[1];
      let cont = false;
      for (const o of w.trails) if (o !== tr && o.name === tr.name && !o.area && Math.hypot(o.pts[2 * o.n - 2] - tx, o.pts[2 * o.n - 1] - tz) < 30) cont = true;
      if (cont || w.signs.some(s => s.name === tr.name && Math.hypot(s.tx - tx, s.tz - tz) < 90)) continue;
      let dx, dz;
      if (tr.area) { const n = w.normal(tx, tz, {}); dx = n.x; dz = n.z; } else { const k = Math.min(tr.n - 1, 2); dx = p[2 * k] - tx; dz = p[2 * k + 1] - tz; }
      const l = Math.hypot(dx, dz) || 1; dx /= l; dz /= l;
      const off = tr.area ? 0 : tr.width / 2 - 3;
      const x = tx + dx * 14 - dz * off, z = tz + dz * 14 + dx * off;
      w.signs.push({ name: tr.name, diff: tr.diff, trail: tr.idx, x, z, y: w.height(x, z), tx, tz, dx, dz });
    }

    for (const p of w.props) {
      p.y = w.height(p.x, p.z);
      if (p.kind === "waffle") w.signs.unshift({ name: w.shop.name, kind: "waffle", diff: -1, trail: -1, x: p.x, z: p.z, y: p.y + 1.5, tx: p.x, tz: p.z, dx: 0, dz: 1 });
    }

    // ---- races: every named trail long enough is a timed course, from a start gate just below its top
    // to a finish banner just above its bottom. One of them per mountain is the slalom: pairs of poles to
    // ride between, set to alternate sides down the trail (a miss costs RACE.miss seconds).
    w.races = new Map(); w.slalom = -1;
    {
      let best = -1e9;
      for (const t of w.trails) {
        if (t.area || !t.name || t.len < RACE.min) continue;
        const s0 = RACE.start, s1 = t.len - RACE.end;
        w.races.set(t.idx, { trail: t.idx, s0, s1, a: pointAt(t, s0, {}), b: pointAt(t, s1, {}), half: t.width / 2, gates: [], par: 0 });
        if (t.glade || t.mogul || t.park || t.diff > 2 || t.len < 420) continue;
        const sc = (/race|slalom|nastar|competition/i.test(t.name) ? 100 : 0) + (t.diff === 1 ? 10 : t.diff === 2 ? 4 : 0) - Math.abs(t.len - 650) / 80;
        if (sc > best) { best = sc; w.slalom = t.idx; }
      }
      // two trails that leave from the same spot would share a start banner: the longer keeps it (the slalom always does)
      const keepR = (rc) => rc.trail === w.slalom ? 1e9 : w.trails[rc.trail].len;
      for (const p of Array.from(w.races.values())) for (const q of Array.from(w.races.values())) {
        if (p === q || !w.races.has(p.trail) || !w.races.has(q.trail) || Math.hypot(p.a.x - q.a.x, p.a.z - q.a.z) > 40) continue;
        w.races.delete(keepR(p) < keepR(q) ? p.trail : q.trail);
      }
      if (w.slalom >= 0) {
        const t = w.trails[w.slalom], rc = w.races.get(w.slalom), off = clamp(t.width * 0.19, 3, 5.5), c = {};
        for (let s = rc.s0 + 45, k = 0; s < rc.s1 - 30; s += RACE.gate, k++) {
          pointAt(t, s, c); const o = k & 1 ? off : -off;
          rc.gates.push({ s, x: c.x - c.dz * o, z: c.z + c.dx * o, dx: c.dx, dz: c.dz, red: !(k & 1) });
        }
      }
    }
    if (w.park != null) { const t = w.trails[w.park], x = t.pts[0], z = t.pts[1]; w.signs.push({ name: "Terrain park", kind: "park", diff: -1, trail: t.idx, x, z, y: w.height(x, z) + 1, tx: x, tz: z, dx: 0, dz: 1 }); }

    // ---- facts for the menus
    const ride = w.lifts.filter(l => l.ridable);
    const named = new Map();
    for (const t of w.trails) if (t.name && !named.has(t.name)) named.set(t.name, t.diff);
    const byDiff = [0, 0, 0, 0]; for (const d of named.values()) byDiff[d]++;
    w.stats = {
      trails: named.size, byDiff, lifts: ride.length,
      summit: ride.length ? Math.max(...ride.map(l => l.top.y)) + w.hMin : 0,
      base: ride.length ? Math.min(...ride.map(l => l.bottom.y)) + w.hMin : 0,
    };
    w.stats.vertical = w.stats.summit - w.stats.base;
    return w;
  }

  // Where a rider gets off a lift, and which way they face: toward the nearest trail top, else downhill.
  function dropIn(w, lift) {
    const p = lift.pts, n = lift.n;
    let dx = p[2 * n - 2] - p[2 * n - 4], dz = p[2 * n - 1] - p[2 * n - 3];
    const l = Math.hypot(dx, dz) || 1; dx /= l; dz /= l;
    const x = lift.top.x + dx * 16, z = lift.top.z + dz * 16;
    let bestD = 170, tx = 0, tz = 0, found = false;
    for (const t of w.trails) {
      if (t.area) continue;
      const d = Math.hypot(t.pts[0] - x, t.pts[1] - z);
      if (d < bestD && d > 6) { bestD = d; const k = Math.min(t.n - 1, 1); tx = lerp(t.pts[0], t.pts[2 * k], 0.5); tz = lerp(t.pts[1], t.pts[2 * k + 1], 0.5); found = true; }
    }
    let yaw;
    if (found) yaw = Math.atan2(tx - x, -(tz - z));
    else { const nn = w.normal(x, z, {}); yaw = Math.atan2(nn.x, -nn.z); }
    return { x, z, yaw };
  }

  // ------------------------------------------------------------------ the rider
  const KIT = {
    board: { leanTau: 0.11, aGroom: 15, aPow: 10.5, grip: 0.9, drag: 0.0033, dragTuck: 0.0021, eye: 1.62 },
    ski: { leanTau: 0.085, aGroom: 16.5, aPow: 10, grip: 0.92, drag: 0.0031, dragTuck: 0.0019, eye: 1.68 },
  };
  const CRASH_TIME = 2.6, POP = 3.6;
  // What a waffle does once eaten. Chocolate is speed: less drag and a push. Maple is air: a pop
  // off every lip, a slower fall, and legs that take a harder landing.
  const BOOST = { chocolate: { time: 9, name: "Chocolate rush" }, maple: { time: 14, name: "Maple air" } };
  // The Waffle Hut, in its own axes (+z is the front; y is measured from the ground group, so the
  // floor and the porch deck are at y = floor). eye/look: where a visitor stands and what they face, the
  // serving window, as [x, height above the floor, z]. walk: seconds to walk up. A rider within `near`
  // metres going slower than `slow` is walked up; afterwards they are set down `out` metres in front.
  // Tricks. Once a rider is properly in the air (after `after` seconds and `high` metres up), leaning
  // spins them, braking flips them backwards (inp.up: forwards) and a tuck is a grab. Let go and the
  // body squares itself up to the nearest half spin and whole flip. Landing further out than the
  // tolerances is a wipeout. Rates in radians a second. Only for a rider whose input asks (inp.tricks).
  const TAU = Math.PI * 2, TRICK = { after: 0.22, high: 1.2, spin: 6.6, flip: 6.2, settle: 6.2, spinTol: 1.0, flipTol: 0.95, grab: 0.25, slow: 0.4 };
  // Let go and the rider finishes the turn they are in: on to the next half spin once a fifth of the way
  // there, on round the flip once a third of the way, and otherwise back to where they started.
  const settleTo = (v, unit, dir, commit) => (dir > 0 ? Math.ceil(v / unit - commit) : dir < 0 ? Math.floor(v / unit + commit) : Math.round(v / unit)) * unit;
  // Is this rider far enough into a jump for tricks (and for the page to slow time)?
  const trickAir = (w, r) => !!r.air && !r.crash && r.airT > TRICK.after && (!!r.trick || r.y - w.height(r.x, r.z) > TRICK.high);
  function trickName(t) {
    const flip = t.flips ? (t.flips === 2 ? "Double " : t.flips > 2 ? "Triple " : "") + (t.back ? (t.flips > 1 ? "backflip" : "Backflip") : (t.flips > 1 ? "front flip" : "Front flip")) : "";
    const rot = [flip, t.spin ? String(t.spin) : ""].filter(Boolean).join(" ");
    return rot ? rot + (t.grab ? " with a grab" : "") : "Grab";
  }
  function trickPoints(t) {
    const n = t.spin / 180, m = t.flips;
    return Math.round(((50 * n * n + 150 * n) + (400 * m * m + 400 * m)) * (n && m ? 1.25 : 1) + (t.grab ? 150 + Math.min(450, 200 * t.grab) : 0));
  }
  // The hut is the Waffle Hut everywhere but Mad River Glen, where it is the Snack Shack (a grey shed).
  const SHOPS = { madriver: { name: "Snack Shack", who: "Sam", style: "shack" } }, SHOP = { name: "Waffle Hut", who: "Maddie", style: "log" };
  const CABIN = { floor: 1.0, eye: [0.25, 1.6, 5.3], look: [0.25, 1.53, 1.9], fov: 47, walk: 1.3, r: 4.6, near: 24, slow: 9, out: 9.5 };
  function eatWaffle(r, kind) { if (!BOOST[kind]) return false; r.boost = { kind, t: BOOST[kind].time, max: BOOST[kind].time }; return true; }

  function createRider(w, kit, at) {
    const r = {
      kit: KIT[kit] ? kit : "board", x: at.x, z: at.z, y: 0, vx: 0, vy: 0, vz: 0, yaw: at.yaw || 0,
      lean: 0, air: false, airT: 0, speed: 0, slip: 0, spray: 0, gLat: 0, impact: 0, brake: 0, tuck: 0,
      crash: null, trail: -2, groom: 1, ice: 0, iceScale: 1, bump: 0, landed: null, boost: null, trick: null, groundT: 1, ax: at.x, az: at.z, nx: 0, ny: 1, nz: 0, atLift: -1, atWaffle: false, cabin: null,
      stats: { time: 0, vert: 0, dist: 0, top: 0, falls: 0, airTime: 0, trails: [] },
    };
    r.y = w.height(r.x, r.z);
    return r;
  }

  const N = { x: 0, y: 1, z: 0 };
  function substep(w, r, inp, dt) {
    const P = KIT[r.kit];
    const flick = clamp(inp.lean || 0, -1, 1) - r.lean;      // how far the hand is ahead of the edge: the board is pivoted toward it at once
    r.lean += flick * (1 - Math.exp(-dt / P.leanTau));
    const brake = r.brake = clamp(inp.brake || 0, 0, 1), tuck = r.tuck = inp.tuck ? 1 : 0;
    w.normal(r.x, r.z, N);
    r.nx = N.x; r.ny = N.y; r.nz = N.z;
    let sp = Math.hypot(r.vx, r.vy, r.vz);
    const rush = r.boost && r.boost.kind === "chocolate" ? Math.min(1, r.boost.t) : 0, lift = r.boost && r.boost.kind === "maple" ? Math.min(1, r.boost.t) : 0;
    r.vy -= G * dt * (r.air ? 1 - 0.3 * lift : 1);
    if (!r.air) {
      const g = r.groom = w.groomAt(r.x, r.z), ice = r.ice = w.iceAt(r.x, r.z) * r.iceScale;
      const aMax = lerp(P.aPow, P.aGroom, g) * (tuck ? 0.6 : 1) * (1 - 0.4 * ice);
      const aLat = r.lean * aMax;
      let omega = aLat / Math.max(sp, 5) + flick * 1.7 * (1 - 0.5 * ice) * Math.min(1, sp / 3);
      // a flat board seeks the fall line
      const slope = Math.sqrt(Math.max(0, 1 - N.y * N.y));
      let fx = Math.sin(r.yaw), fz = -Math.cos(r.yaw);
      if (slope > 0.02 && !(brake > 0.5 && sp < 2)) {
        const dx = N.x / slope, dz = N.z / slope;
        let cross = fx * dz - fz * dx; const dot = fx * dx + fz * dz;
        if (dot < 0) cross = cross >= 0 ? 1 : -1;
        omega += cross * Math.min(1, slope * 3) * (sp < 4 ? 1.6 : 0.55) * (1 - Math.min(1, Math.abs(r.lean) * 3));
      }
      r.yaw = wrapPi(r.yaw + omega * dt);
      // the carved share of the turn swings the velocity with the board, losing nothing
      const carve = Math.min(1, P.grip * (1 - 0.4 * ice) * aMax / Math.max(1e-6, Math.abs(aLat)));
      const th = -omega * dt * carve, c = Math.cos(th), s = Math.sin(th);
      const cx = N.y * r.vz - N.z * r.vy, cy = N.z * r.vx - N.x * r.vz, cz = N.x * r.vy - N.y * r.vx;
      r.vx = r.vx * c + cx * s; r.vy = r.vy * c + cy * s; r.vz = r.vz * c + cz * s;
      // board axes on the slope
      fx = Math.sin(r.yaw); fz = -Math.cos(r.yaw);
      let fy = -(N.x * fx + N.z * fz) / N.y;
      const fl = 1 / Math.hypot(fx, fy, fz); fx *= fl; fy *= fl; fz *= fl;
      const rx = fy * N.z - fz * N.y, ry = fz * N.x - fx * N.z, rz = fx * N.y - fy * N.x;
      const vn = r.vx * N.x + r.vy * N.y + r.vz * N.z;
      let vf = r.vx * fx + r.vy * fy + r.vz * fz, vs = r.vx * rx + r.vy * ry + r.vz * rz;
      // an edge set across the hill holds against gravity's sideways pull
      const edge = Math.abs(r.lean), hold = Math.max(0.5 + 0.5 * edge, brake);
      vs += G * ry * hold * dt;                       // cancels that share of gravity along the board's side axis
      const vs2 = vs * Math.exp(-(1.5 + 9 * edge + 6 * brake) * (1 - 0.65 * ice) * dt);
      r.slip = vs2;
      const scrub = Math.abs(vs - vs2) / dt;
      vs = vs2;
      sp = Math.hypot(vf, vs);
      const mu = lerp(0.085, 0.04, g) * (1 - 0.5 * ice);
      const dec = mu * G * N.y + (tuck ? P.dragTuck : P.drag) * (1 - 0.5 * rush) * sp * sp + brake * (4.5 + 0.3 * sp) * (1 - 0.5 * ice);
      if (rush && !brake && sp > 1) vf += 3.2 * rush * dt;
      if (sp > 1e-4) { const k = Math.max(0, sp - dec * dt) / sp; vf *= k; vs *= k; }
      if (!brake && sp < 3.5) vf += (1.4 + 3 * r.bump) * dt;         // skating along a flat, or stepping out of a trough
      if (brake > 0.5 && sp < 1.3) { vf = 0; vs = 0; }
      const vnk = Math.max(vn, -40);
      r.vx = fx * vf + rx * vs + N.x * vnk; r.vy = fy * vf + ry * vs + N.y * vnk; r.vz = fz * vf + rz * vs + N.z * vnk;
      r.gLat = aLat / G;
      const want = clamp(scrub * 0.09 + Math.abs(aLat) * sp * 0.0032 + brake * sp * 0.12, 0, 1) * (0.6 + 0.4 * (1 - g) + 0.0);
      r.spray += (want - r.spray) * Math.min(1, dt * 10);
    } else {
      const d = 0.0012 * sp; r.vx -= r.vx * d * dt; r.vz -= r.vz * d * dt;
      if (inp.tricks && r.airT > TRICK.after && (r.trick || r.y - w.height(r.x, r.z) > TRICK.high)) {
        const k = r.trick || (r.trick = { spin: 0, flip: 0, grab: 0, on: false });
        const si = clamp(inp.lean || 0, -1, 1), fi = clamp((inp.brake || 0) - (inp.up || 0), -1, 1), st = TRICK.settle * dt;
        if (Math.abs(si) > 0.15) { k.spin += si * TRICK.spin * dt; k.on = true; k.sd = Math.sign(si); } else k.spin += clamp(settleTo(k.spin, Math.PI, k.sd || 0, 0.2) - k.spin, -st, st);
        if (Math.abs(fi) > 0.15) { k.flip += fi * TRICK.flip * dt; k.on = true; k.fd = Math.sign(fi); } else k.flip += clamp(settleTo(k.flip, TAU, k.fd || 0, 0.33) - k.flip, -st, st);
        if (inp.tuck) k.grab += dt;
      } else r.yaw = wrapPi(r.yaw + r.lean * 0.5 * dt);
      r.spray *= Math.exp(-dt * 8); r.gLat *= Math.exp(-dt * 6);
    }
    const y0 = r.y;
    r.x += r.vx * dt; r.y += r.vy * dt; r.z += r.vz * dt;
    const h = w.height(r.x, r.z);
    // In the bumps the legs reach down into the troughs: the rider stays on the snow over a crest
    // unless thrown off it hard.
    let reach = 0.03;
    if (!r.air) { r.bump = w.bumpAt(r.x, r.z); if (r.bump > 0.05) reach += 0.5 * r.bump; }
    if (r.popT > 0) { r.popT -= dt; reach = 0; }      // just jumped: the legs are not reaching for the snow
    let grounded = r.y <= h + reach, vn = 0;
    if (grounded) {
      w.normal(r.x, r.z, N);
      vn = r.vx * N.x + r.vy * N.y + r.vz * N.z;
      if (r.y > h + 0.03 && vn > 5.5) grounded = false;                  // bucked
    }
    if (grounded) {
      if (vn < 0) {                                  // meeting the snow: the speed into it is lost
        if (r.air && r.airT > 0.12) r.impact = Math.max(r.impact, -vn);
        const s0 = Math.hypot(r.vx, r.vy, r.vz);
        r.vx -= N.x * vn; r.vy -= N.y * vn; r.vz -= N.z * vn;
        if (!r.air && r.bump > 0.05) {               // knees soak up most of a bump's face
          const s1 = Math.hypot(r.vx, r.vy, r.vz), k = s1 > 1e-3 ? lerp(s1, s0, 0.8 * Math.min(1, r.bump * 2)) / s1 : 1;
          r.vx *= k; r.vy *= k; r.vz *= k;
        }
      } else if (r.y > h + 0.03) {                   // absorbed over a crest: follow the snow, keep the speed
        const s0 = Math.hypot(r.vx, r.vy, r.vz);
        r.vx -= N.x * vn; r.vy -= N.y * vn; r.vz -= N.z * vn;
        const s1 = Math.hypot(r.vx, r.vy, r.vz); if (s1 > 1e-3) { const k = s0 / s1; r.vx *= k; r.vy *= k; r.vz *= k; }
      }
      r.y = h;
      if (r.air && r.airT > 0.45) r.landed = { t: r.airT, d: Math.hypot(r.x - r.ax, r.z - r.az), impact: r.impact };
      if (r.trick) {                                 // how the trick came down
        const k = r.trick, n = Math.round(k.spin / Math.PI), m = Math.round(k.flip / TAU); r.trick = null;
        if (r.landed) {
          if (k.on && (Math.abs(k.spin - n * Math.PI) > TRICK.spinTol || Math.abs(k.flip - m * TAU) > TRICK.flipTol)) r.landed.bail = true;
          else if (n || m || k.grab > TRICK.grab) r.landed.trick = { spin: Math.abs(n) * 180, flips: Math.abs(m), back: m > 0, grab: k.grab > TRICK.grab ? k.grab : 0 };
        }
      }
      r.air = false; r.airT = 0;
      r.groundT += dt;
    } else {
      if (!r.air && lift && r.groundT > 0.5 && r.speed > 4) r.vy += (2.4 + 0.1 * Math.min(20, r.speed)) * lift;      // maple: a pop off the lip
      if (!r.air) { r.ax = r.x; r.az = r.z; r.groundT = 0; } r.air = true; r.airT += dt; if (r.airT > 0.12) r.stats.airTime += dt; }
    r.impact *= Math.exp(-dt * 5);
    r.speed = Math.hypot(r.vx, r.vy, r.vz);
    const st = r.stats;
    st.time += dt; st.dist += Math.hypot(r.vx, r.vz) * dt; if (r.y < y0) st.vert += y0 - r.y;
    if (r.speed > st.top) st.top = r.speed;
  }

  // One frame of riding. Returns "crash" on the step a wipeout starts, "up" when it ends, else null.
  function stepRider(w, r, inp, dt) {
    if (r.crash) {
      r.crash.t += dt; r.vx = r.vy = r.vz = 0; r.speed = 0; r.spray = 0; r.lean *= Math.exp(-dt * 6); r.gLat = 0;
      if (r.crash.t < CRASH_TIME) return null;
      r.crash = null;
      const n = w.normal(r.x, r.z, {});
      if (Math.hypot(n.x, n.z) > 0.03) r.yaw = Math.atan2(n.x, -n.z);
      return "up";
    }
    dt = Math.min(dt, 0.1);
    // A jump off the snow, when the input asks (inp.pop): straight up off the slope, higher out of a tuck.
    if (inp.pop && !r.air && r.groundT > 0.25) {
      const J = POP + 1.4 * (r.tuck || 0) + 0.03 * Math.min(25, r.speed); w.normal(r.x, r.z, N);
      r.vx += N.x * J; r.vy += N.y * J; r.vz += N.z * J; r.y += 0.05; r.popT = 0.2; r.popped = (r.popped || 0) + 1;
    }
    const steps = Math.max(1, Math.ceil(dt * 120)), h = dt / steps;
    for (let i = 0; i < steps; i++) {
      substep(w, r, inp, h);
      const t = r.air && r.y > w.height(r.x, r.z) + 2.5 ? null : w.treeHit(r.x, r.z, 0.62) || w.obstHit(r.x, r.z, 0.5);
      if (t) {
        const dx = r.x - t.x, dz = r.z - t.z, l = Math.hypot(dx, dz) || 1;
        r.x = t.x + dx / l * (1.1 + (t.r || 0)); r.z = t.z + dz / l * (1.1 + (t.r || 0)); r.y = w.height(r.x, r.z);
        if (r.speed > 3.2) { r.crash = { t: 0, speed: r.speed }; r.stats.falls++; r.vx = r.vy = r.vz = 0; r.air = false; return "crash"; }
        r.vx *= 0.3; r.vz *= 0.3;
      }
      if (!w.inBounds(r.x, r.z, 40)) {               // the edge of the map: turn the rider back
        const cx = (w.x0 + w.x1) / 2, cz = (w.z0 + w.z1) / 2;
        r.yaw = Math.atan2(cx - r.x, -(cz - r.z)); r.vx = r.vy = r.vz = 0;
        r.x = clamp(r.x, w.x0 + 41, w.x1 - 41); r.z = clamp(r.z, w.z0 + 41, w.z1 - 41);
      }
    }
    if (r.boost && (r.boost.t -= dt) <= 0) r.boost = null;
    if (r.landed && (r.landed.bail || r.landed.impact > (r.boost && r.boost.kind === "maple" ? 19 : 12.5)) && !r.crash) { r.crash = { t: 0, speed: r.speed }; r.stats.falls++; r.vx = r.vy = r.vz = 0; r.landed = null; return "crash"; }
    const ti = w.trailAt(r.x, r.z);
    if (ti !== r.trail) { r.trail = ti; r.trailT = 0; }
    else if ((r.trailT = (r.trailT || 0) + dt) > 1.2 && ti >= 0) {      // on it long enough to count as ridden
      const name = w.trails[ti].name, tl = r.stats.trails;
      if (name && tl[tl.length - 1] !== name) tl.push(name);
    }
    r.atWaffle = false; r.cabin = null;
    for (const p of w.props) {              // buildings: slide off them, never through
      const dx = r.x - p.x, dz = r.z - p.z, d = Math.hypot(dx, dz) || 1;
      if (p.kind === "waffle" && d < CABIN.near) { r.atWaffle = true; r.cabin = p; }
      if (d < p.r + 0.6) { r.x = p.x + dx / d * (p.r + 0.6); r.z = p.z + dz / d * (p.r + 0.6); r.y = w.height(r.x, r.z); r.vx *= 0.2; r.vy = 0; r.vz *= 0.2; }
    }
    r.atLift = -1;
    for (const l of w.lifts) if (l.ridable && Math.abs(l.bottom.x - r.x) < 30 && Math.hypot(l.bottom.x - r.x, l.bottom.z - r.z) < 30) { r.atLift = l.idx; break; }
    return null;
  }

  // A rider that follows real trails downhill in linked turns, taking a trail that continues
  // where one ends: the menus' backdrop and the tests' driver.
  // ------------------------------------------------------------------ races
  // start / end: how far inside the trail's ends the gate and the banner stand; min: the shortest trail
  // raced; hz: how often the run is written down for its ghost; gate: metres between slalom gates;
  // open: half the gap between a gate's two poles; miss: seconds for a gate missed; away: how far off
  // the trail (for lost seconds) calls the race off.
  const RACE = { start: 30, end: 50, min: 350, hz: 10, gate: 26, open: 3.2, miss: 2, away: 60, lost: 5, cap: 240 };
  function createRace() { return { on: null, prev: new Map() }; }
  // Each frame of riding. Returns null, or what just happened:
  //   { type: "start", trail }             the rider crossed a start gate
  //   { type: "gate", ok, i }               a slalom gate, made or missed
  //   { type: "finish", trail, time, raw, missed, falls, rec }   rec: the run, for a ghost (see ghostAt)
  //   { type: "off", trail }                they left the course
  function stepRace(w, r, st, dt) {
    const on = st.on;
    if (!on) {
      // through a start banner: from above its line to below it, between its two poles
      let ev = null;
      for (const rc of w.races.values()) {
        const ex = r.x - rc.a.x, ez = r.z - rc.a.z;
        if (Math.abs(ex) > 45 || Math.abs(ez) > 45) { st.prev.delete(rc.trail); continue; }
        const al = ex * rc.a.dx + ez * rc.a.dz, lat = Math.abs(-ex * rc.a.dz + ez * rc.a.dx), was = st.prev.get(rc.trail);
        st.prev.set(rc.trail, al);
        if (!ev && !r.crash && was != null && was < 0 && al >= 0 && al < 8 && lat < Math.min(rc.half - 1, 11) + 2) {
          st.on = { trail: rc.trail, t: 0, tick: 0, s: rc.s0, gate: 0, missed: 0, away: 0, best: rc.s0, stall: 0, falls: r.stats.falls, rec: [] };
          ev = { type: "start", trail: rc.trail };
        }
      }
      if (ev) st.prev.clear();
      return ev;
    }
    const rc = w.races.get(on.trail), tr = w.trails[on.trail], n = nearestOn(tr, r.x, r.z);
    on.t += dt; on.tick -= dt;
    if (on.tick <= 0 && on.rec.length < RACE.cap * RACE.hz * 5) { on.tick += 1 / RACE.hz; on.rec.push(Math.round(r.x * 10), Math.round(r.y * 10), Math.round(r.z * 10), Math.round(wrapPi(r.yaw) * 100), Math.round((r.crash ? 9 : r.lean) * 100)); }
    // how far down the course: the nearest point on the trail, unless that is a leap from the last one (a
    // trail that doubles back, or a short cut), which is not believed
    const s = Math.abs(n.s - on.s) < 45 ? (on.s = n.s) : on.s;
    if (s > on.best + 1) { on.best = s; on.stall = 0; } else on.stall += dt;
    on.away = n.d > RACE.away ? on.away + dt : 0;
    if (on.away > RACE.lost || on.stall > 25 || on.t > 900) { st.on = null; return { type: "off", trail: on.trail }; }
    let ev = null;
    while (on.gate < rc.gates.length && s >= rc.gates[on.gate].s && n.d < RACE.away) {
      const g = rc.gates[on.gate], lat = -(r.x - g.x) * g.dz + (r.z - g.z) * g.dx, ok = Math.abs(lat) <= RACE.open;
      if (!ok) on.missed++; ev = { type: "gate", ok, i: on.gate }; on.gate++;
    }
    if (s >= rc.s1 && n.d < rc.half + 12) {
      st.on = null;
      return { type: "finish", trail: on.trail, raw: on.t, missed: on.missed, time: on.t + on.missed * RACE.miss, falls: r.stats.falls - on.falls, rec: on.rec };
    }
    return ev;
  }
  // The time to beat: the autopilot's own run down the course, worked out once per trail (about a
  // twentieth of a second). Gold is a little quicker than that, silver about it, bronze a third slower.
  function racePar(w, ti) {
    const rc = w.races.get(ti); if (!rc) return null;
    if (!rc.par) {
      const tr = w.trails[ti], r = createRider(w, "ski", { x: rc.a.x, z: rc.a.z, yaw: Math.atan2(rc.a.dx, -rc.a.dz) }), ap = { tr: ti };
      r.vx = rc.a.dx * 7; r.vz = rc.a.dz * 7;
      let t = 0, done = false; const cap = (rc.s1 - rc.s0) / 4;
      for (; t < cap && !done; t += 1 / 30) { ap.tr = ti; stepRider(w, r, autopilot(w, r, ap, 1 / 30), 1 / 30); const n = nearestOn(tr, r.x, r.z); if (n.d > RACE.away) break; if (n.s >= rc.s1) done = true; }
      rc.par = (done ? t : (rc.s1 - rc.s0) / 11) * (rc.gates.length ? 1.12 : 1);      // weaving through gates takes longer
    }
    return { par: rc.par, gold: rc.par * 0.9, silver: rc.par * 1.04, bronze: rc.par * 1.3 };
  }
  const raceMedal = (p, time) => !p ? "" : time <= p.gold ? "gold" : time <= p.silver ? "silver" : time <= p.bronze ? "bronze" : "";
  // where a recorded run was at time t: { x, y, z, yaw, lean, down } or null once it has finished
  function ghostAt(rec, t, o) {
    const n = rec.length / 5, f = t * RACE.hz, i = Math.floor(f); if (i < 0 || i >= n - 1) return null;
    const a = i * 5, b = a + 5, u = f - i; o = o || {};
    o.x = lerp(rec[a], rec[b], u) / 10; o.y = lerp(rec[a + 1], rec[b + 1], u) / 10; o.z = lerp(rec[a + 2], rec[b + 2], u) / 10;
    o.yaw = lerpAngle(rec[a + 3] / 100, rec[b + 3] / 100, u); o.down = rec[a + 4] >= 900; o.lean = o.down ? 0 : lerp(rec[a + 4], rec[b + 4] >= 900 ? rec[a + 4] : rec[b + 4], u) / 100;
    return o;
  }
  function nearestOn(tr, x, z) {
    const p = tr.pts; let bs = 0, bd = Infinity;
    for (let k = 1; k < tr.n; k++) {
      const ax = p[2 * k - 2], az = p[2 * k - 1], dx = p[2 * k] - ax, dz = p[2 * k + 1] - az, l2 = dx * dx + dz * dz;
      const t = l2 > 0 ? clamp(((x - ax) * dx + (z - az) * dz) / l2, 0, 1) : 0;
      const d = Math.hypot(x - ax - dx * t, z - az - dz * t);
      if (d < bd) { bd = d; bs = lerp(tr.cum[k - 1], tr.cum[k], t); }
    }
    return { s: bs, d: bd };
  }
  function pointAt(tr, s, o) {
    let k = 1; while (k < tr.n - 1 && tr.cum[k] < s) k++;
    const f = clamp((s - tr.cum[k - 1]) / Math.max(1e-3, tr.cum[k] - tr.cum[k - 1]), 0, 1), p = tr.pts;
    o.x = lerp(p[2 * k - 2], p[2 * k], f); o.z = lerp(p[2 * k - 1], p[2 * k + 1], f);
    const dx = p[2 * k] - p[2 * k - 2], dz = p[2 * k + 1] - p[2 * k - 1], l = Math.hypot(dx, dz) || 1;
    o.dx = dx / l; o.dz = dz / l;
    return o;
  }
  const AP = { x: 0, z: 0 };
  function autopilot(w, r, st, dt) {
    st.t = (st.t || 0) + dt;
    const under = r.trail >= 0 && !w.trails[r.trail].area && r.trail !== st.skip ? w.trails[r.trail] : null;
    let tr = st.tr != null ? w.trails[st.tr] : under;
    let near = tr && nearestOn(tr, r.x, r.z);
    if (tr && under && under !== tr && near.d > tr.width * 0.6) { tr = under; near = nearestOn(tr, r.x, r.z); }
    if (tr && near.s > tr.len - 40) {
      const ex = tr.pts[2 * tr.n - 2], ez = tr.pts[2 * tr.n - 1], ey = w.baseH(ex, ez);
      let best = null, score = 25;
      for (const o of w.trails) {
        if (o === tr || o.area || o.idx === st.skip) continue;
        const q = nearestOn(o, ex, ez);
        if (q.d > 50 || o.len - q.s < 60) continue;
        const sc = ey - w.baseH(o.pts[2 * o.n - 2], o.pts[2 * o.n - 1]) + (hash2(o.idx, st.seed | 0) % 60);
        if (sc > score) { score = sc; best = o; }
      }
      if (best) { tr = best; near = nearestOn(tr, r.x, r.z); }
      else if (near.s > tr.len - 12) { st.skip = tr.idx; tr = null; }
    }
    st.tr = tr ? tr.idx : null;
    if (tr) {
      pointAt(tr, Math.min(tr.len, Math.max(near.s, 0) + 34), AP);
      // it keeps to the side of the trail away from the side hits (the park's line is left to the rider)
      if (tr.hits == null) { const j = tr.park ? null : w.jumps.find(q => q.trail === tr.idx && q.kind === "kicker"); tr.hits = j ? Math.sign(j.o) : 0; }
      if (tr.hits) { const o = -tr.hits * tr.width * 0.17; AP.x -= AP.dz * o; AP.z += AP.dx * o; }
      // st.weave (0..1): it rides long arcs from one side of the trail to the other, never leaving it (the splash's rider)
      if (st.weave) { const o = Math.sin(st.t * 6.2832 / (st.weaveT || 7)) * tr.width * 0.36 * st.weave; AP.x -= AP.dz * o; AP.z += AP.dx * o; }
    }
    else { const n = w.normal(r.x, r.z, {}); const l = Math.hypot(n.x, n.z) || 1; AP.x = r.x + n.x / l * 30; AP.z = r.z + n.z / l * 30; }
    const err = wrapPi(Math.atan2(AP.x - r.x, -(AP.z - r.z)) - r.yaw);
    const cruise = st.cruise || 15;
    const sway = tr && Math.abs(err) < 0.5 ? 0.5 * Math.sin(st.t * 1.15) : 0;
    return { lean: clamp(err * 1.5 + sway, -1, 1), brake: r.speed > cruise ? clamp((r.speed - cruise) / 6, 0, 0.7) : 0, tuck: 0 };
  }

  // ------------------------------------------------------------------ chairlifts
  // Where a chair hangs from the cable, u metres round the loop: up one side, round the top
  // bullwheel, down the other, round the bottom one. rot is the chair's turn about the vertical.
  function chairPose(line, u, o) {
    const L = line.len, R = CABLE_HALF, arc = Math.PI * R;
    u = ((u % line.loop) + line.loop) % line.loop;
    let s, side = 1, phi = -1, top = false;
    if (u < L) s = u;
    else if (u < L + arc) { s = L; phi = (u - L) / R; top = true; }
    else if (u < 2 * L + arc) { s = L - (u - L - arc); side = -1; }
    else { s = 0; phi = (u - 2 * L - arc) / R; }
    const P = line.pts; let a = 1; while (a < P.length - 1 && P[a].s < s) a++;
    const A = P[a - 1], B = P[a], f = clamp((s - A.s) / Math.max(1e-3, B.s - A.s), 0, 1), dx = A.dx, dz = A.dz, psi = Math.atan2(dx, dz);
    let lat, fwd = 0;
    if (phi < 0) { lat = side * R; o.rot = psi + (side > 0 ? Math.PI : 0); }
    else if (top) { lat = R * Math.cos(phi); fwd = R * Math.sin(phi); o.rot = psi + Math.PI - phi; }
    else { lat = -R * Math.cos(phi); fwd = -R * Math.sin(phi); o.rot = psi - phi; }
    o.x = lerp(A.x, B.x, f) + dz * lat + dx * fwd; o.y = lerp(A.y, B.y, f) - Math.sin(f * Math.PI) * 0.5; o.z = lerp(A.z, B.z, f) - dx * lat + dz * fwd;
    o.s = s; o.up = u < L;
    return o;
  }
  const chairU = (line, k, time) => (k / (2 * line.n) * line.loop + time * CHAIR_SPEED) % line.loop;
  const lerpAngle = (a, b, t) => a + wrapPi(b - a) * t;

  // A ride up a chairlift, as the rider sees it: slide to the load board and watch the chair come
  // round, sit, bar down, and ride the whole line to the top station; bar up, stand and slide off to
  // where C.dropIn puts a rider. ride.left is the seconds still to go.
  // `from` is where the rider stands ({x, z, yaw}); without it the ride starts near the top.
  function startLift(w, lift, time, from) {
    const line = w.liftLine(lift), P0 = line.pts[0], n2 = 2 * line.n;
    const ride = { lift: lift.idx, line, t: 0, phase: "ride2", k: 0, bar: 1, seat: 1, blink: 0, done: false, to: 0, t1: 0, left: 0,
      yawUp: Math.atan2(P0.dx, -P0.dz), drop: dropIn(w, lift), cam: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, chair: { x: 0, y: 0, z: 0, rot: 0, s: 0, up: true } };
    if (from) {
      const lp = chairPose(line, LOAD_S, {});
      ride.from = { x: from.x, z: from.z, yaw: from.yaw || 0 }; ride.load = { x: lp.x, z: lp.z };
      ride.walk = clamp(Math.hypot(lp.x - from.x, lp.z - from.z) / 3.2, 1.2, 4.5);
      let best = Infinity;
      for (let k = 0; k < n2; k++) { const ta = ((LOAD_S - chairU(line, k, time) + line.loop) % line.loop) / CHAIR_SPEED; if (ta >= ride.walk + 1.6 && ta < best) { best = ta; ride.k = k; } }
      ride.board = best; ride.phase = "load"; ride.bar = 0; ride.seat = 0;
    } else {
      let best = -1;
      for (let k = 0; k < n2; k++) { const u = chairU(line, k, time); if (u < line.len - 14 && u > best) { best = u; ride.k = k; } }
    }
    stepLift(w, ride, 0, time, 0);
    return ride;
  }
  function stepLift(w, ride, dt, time, look) {
    const line = ride.line, L = line.len, cam = ride.cam, ch = ride.chair;
    ride.t += dt; ride.blink = 0;
    chairPose(line, chairU(line, ride.k, time), ch);
    if (ride.phase === "load") {
      // wait at the gate for the chair ahead to clear, then slide in so as to be on the board 1.3 s before this one
      const t = ride.t, t0 = Math.max(0, ride.board - 1.3 - ride.walk), a = smooth(t0, t0 + ride.walk, t);
      // shuffling up to the board: each push of the foot lifts the view a little (ride.steps counts them, for the sound of it)
      const gone = a * Math.hypot(ride.load.x - ride.from.x, ride.load.z - ride.from.z), moving = Math.min(1, 6 * a * (1 - a));
      ride.steps = Math.floor(gone / 0.8);
      cam.x = lerp(ride.from.x, ride.load.x, a); cam.z = lerp(ride.from.z, ride.load.z, a); cam.y = w.height(cam.x, cam.z) + 1.65 + 0.03 * Math.abs(Math.sin(gone * Math.PI / 0.8)) * moving;
      const yaw = lerpAngle(ride.from.yaw, ride.yawUp, smooth(0, Math.min(1.4, ride.walk), t));
      // a glance over the shoulder for the chair as it comes round the bullwheel, and back in good time
      // On the board the rider turns to watch the chair come round the bullwheel and all the way in, over the same
      // shoulder throughout; the head only comes back to the front as they sit (ride1 does that).
      const back = smooth(ride.board - 3.7, ride.board - 2.4, t), bear = wrapPi(Math.atan2(ch.x - cam.x, -(ch.z - cam.z)) - yaw);
      if (!ride.lookSide && back > 0) ride.lookSide = bear < 0 ? -1 : 1;
      cam.yaw = yaw + (ride.lookSide || 1) * Math.min(1.5, Math.abs(bear)) * back * 0.9; cam.pitch = -0.06 - 0.08 * back;
      ride.left = ride.board - t + (L - LOAD_S) / CHAIR_SPEED;
      // the sit-down starts before the chair arrives (SIT / 2 before), so the seat is met and not snatched
      if (t >= ride.board - SIT / 2) { ride.phase = "ride1"; ride.t1 = 0; ride.sx = cam.x; ride.sy = cam.y; ride.sz = cam.z; ride.syaw = cam.yaw; ride.spitch = cam.pitch; }
      return ride;
    }
    // seated: a little right of the hanger, eyes above the seat
    // The chair hangs from its grip and swings there: forward as it takes the rider's weight, a nudge over each
    // tower's wheels, and then it settles, slowly. ride.sw is the swing in radians (+ is forward); the rider's
    // eyes swing with the seat. ride.jolt is the rattle of the wheels, 1 dying away.
    // (each push is fed in over a third of a second, as a weight settling is, and never as a jerk)
    if (ride.sw == null) { ride.sw = 0; ride.dsw = 0; ride.towS = ch.s; ride.jolt = 0; ride.push = 0; }
    if (ride.phase === "ride1" && !ride.kicked && ride.t1 >= SIT) { ride.kicked = true; ride.push += 0.26; }
    if (ride.phase !== "off") for (const p of line.pts) if (!p.station && ride.towS < p.s && ch.s >= p.s) { ride.push -= 0.07; ride.jolt = 1; }
    ride.towS = ch.s; { const h = Math.min(dt, 0.05), give = Math.sign(ride.push) * Math.min(Math.abs(ride.push), 0.8 * h); ride.push -= give;
      ride.dsw += give + (-ride.sw * 9.5 - ride.dsw * 0.55) * h; ride.sw += ride.dsw * h; ride.jolt *= Math.exp(-h * 5); }
    const c = Math.cos(ch.rot), s = Math.sin(ch.rot), lx = 0.55, cs = Math.cos(ride.sw), sn = Math.sin(ride.sw), oy = SEAT_EYE - SEAT_DROP, lz = oy * sn - 0.02 * cs;
    const ex = ch.x + lx * c + lz * s, ey = ch.y + oy * cs + 0.02 * sn + Math.sin(time * 31) * 0.01 * ride.jolt, ez = ch.z - lx * s + lz * c;
    const sway = Math.sin(time * 0.9) * 0.02;
    if (ride.phase === "off") {
      // Getting off: stand up onto the deck as the chair comes in, carry its speed straight ahead and
      // down the ramp, then swing round to where the run starts, slowing to a stop there. The path is a
      // curve from the chair, through a point 8 m straight on, to the drop-in; "a" runs along it starting
      // at the chair's own speed and ending at rest.
      ride.to += dt; const d = ride.drop, T = line.pts[line.pts.length - 1], s = ride.to / OFF_S, k = CHAIR_SPEED * OFF_S / 16, px = ride.ox + T.dx * 8, pz = ride.oz + T.dz * 8, ke = OFF_GLIDE * OFF_S / (2 * Math.max(4, Math.hypot(d.x - px, d.z - pz)));      // s may pass 1 by a frame: the glide carries on, it does not stop short
      const a = k * s + (3 - 2 * k - ke) * s * s + (k + ke - 2) * s * s * s, b = 1 - a;
      cam.x = b * b * ride.ox + 2 * a * b * px + a * a * d.x; cam.z = b * b * ride.oz + 2 * a * b * pz + a * a * d.z;
      const fy = deckY(w, T, cam.x, cam.z) + 1.65; ride.fy = ride.fy == null ? fy : ride.fy + (fy - ride.fy) * Math.min(1, dt * 9);      // the deck's edge is a step: taken softly
      cam.y = lerp(ride.oy, ride.fy, smooth(0, 0.75, ride.to));
      cam.yaw = lerpAngle(ride.oyaw, d.yaw, smoother(0.3, 1, s)); cam.pitch = lerp(-0.13, -0.19, smooth(0, 0.5, s)) + 0.02 * smooth(0.6, 1, s) - 0.09 * Math.sin(Math.PI * smooth(0, 1.1, ride.to));      // leaning forward to stand up off the seat
      ride.seat = 1 - smooth(0, 0.9, ride.to); ride.bar = 0; ride.left = 0;
      if (ride.to >= OFF_S) ride.done = true;
      return ride;
    }
    // look: a number (-1..1, a glance to one side) or { yaw, pitch } in radians, which may be all the way round
    const lk = look && typeof look === "object" ? look : null;
    cam.x = ex; cam.y = ey; cam.z = ez; cam.yaw = ride.yawUp + (lk ? lk.yaw || 0 : clamp(look || 0, -1, 1) * 1.35) + sway; cam.pitch = -0.13 + (lk ? lk.pitch || 0 : 0) + ride.sw * 0.8;
    if (ride.phase === "ride1") {
      ride.t1 += dt;
      // Sitting down. The rider moves off along the chair's own path, gathering speed evenly from a
      // standstill (SIT / 2 before the chair reaches the board) to the chair's speed (SIT / 2 after), which
      // is exactly where the two meet: the seat comes up from behind and is simply there. Their eyes go
      // from standing over the board to seated beside the hanger over the same time.
      const tau = clamp((ride.t - (ride.board - SIT / 2)) / SIT, 0, 1), a = smoother(0, 1, tau);
      if (tau < 1) {
        const V = chairPose(line, LOAD_S + CHAIR_SPEED * SIT * (tau * tau * tau - tau * tau * tau * tau / 2), ride.meet || (ride.meet = {})), vc = Math.cos(V.rot), vs = Math.sin(V.rot);
        cam.x = V.x + (lx * vc + lz * vs) * a; cam.z = V.z + (-lx * vs + lz * vc) * a;
        cam.y = lerp(ride.sy, V.y - SEAT_DROP + SEAT_EYE, a) - 0.1 * Math.sin(Math.PI * tau);      // the knees bend to meet the seat
      }
      if (tau >= 0.5) ride.sat = true;                                                              // the seat is under the rider now
      cam.yaw = lerpAngle(ride.syaw, cam.yaw, a); cam.pitch = lerp(ride.spitch, cam.pitch, a) + 0.07 * Math.sin(Math.PI * tau);      // and the chair scoops them back a little
      ride.seat = a; ride.bar = smooth(2.2, 3.6, ride.t1);
      if (ride.t1 > 3.8) ride.phase = "ride2";
    }
    ride.left = Math.max(0, L - ch.s) / CHAIR_SPEED;
    if (ch.up) ride.bar = Math.min(ride.bar, 1 - smooth(L - 30, L - 14, ch.s));
    if ((ride.phase === "ride2" || ride.t1 > 2) && (!ch.up || ch.s >= L - 2.5)) { ride.phase = "off"; ride.to = 0; ride.ox = cam.x; ride.oy = cam.y; ride.oz = cam.z; ride.oyaw = cam.yaw; ride.fy = null; }
    return ride;
  }

  // ------------------------------------------------------------------ other people on the hill
  // Skiers and boarders who follow the real trails near the rider in linked turns, each at their own
  // pace. They are steered along the trail's line, not simulated: cheap, and they never get lost.
  function nextTrails(w, tr) {
    if (tr.next) return tr.next;
    const ex = tr.pts[2 * tr.n - 2], ez = tr.pts[2 * tr.n - 1], out = [];
    for (const o of w.trails) {
      if (o === tr || o.area || Math.abs(o.pts[0] - ex) + Math.abs(o.pts[1] - ez) > 4000) continue;
      const q = nearestOn(o, ex, ez);
      if (q.d < 45 && o.len - q.s > 60) out.push({ idx: o.idx, s: q.s });
    }
    return tr.next = out;
  }
  function createCrowd(w, n, seed) {
    const c = { list: [], near: [], scan: 0, seed: seed || 1 };
    for (let i = 0; i < n; i++) c.list.push({ on: false, x: 0, y: 0, z: 0, yaw: 0, lean: 0, tr: 0, s: 0, off: 0, ph: 0, v: 0, v0: 0, amp: 0, lam: 20, kit: 0, col: 0, down: 0, skill: 0.5, id: i });
    return c;
  }
  const CP = { x: 0, z: 0, dx: 0, dz: 1 };
  function stepCrowd(w, c, r, dt) {
    const rnd = () => (c.seed = Math.imul(c.seed ^ (c.seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0, (c.seed >>> 0) / 4294967296);
    c.scan -= dt;
    if (c.scan <= 0) {                      // the trails within reach of the rider
      c.scan = 2; c.near.length = 0;
      for (const t of w.trails) {
        if (t.area || t.len < 120) continue;
        for (let k = 0; k < t.n; k += 2) if (Math.abs(t.pts[2 * k] - r.x) < 560 && Math.abs(t.pts[2 * k + 1] - r.z) < 560) { c.near.push(t); break; }
      }
    }
    const fx = Math.sin(r.yaw), fz = -Math.cos(r.yaw);
    let hit = null;
    for (const p of c.list) {
      if (!p.on) {                          // put this one on a trail nearby, out of the rider's immediate sight
        if (!c.near.length) continue;
        const t = c.near[Math.floor(rnd() * c.near.length)], s = 20 + rnd() * Math.max(1, t.len - 60);
        pointAt(t, s, CP);
        const dx = CP.x - r.x, dz = CP.z - r.z, d = Math.hypot(dx, dz);
        if (d > 600 || d < 70 || (d < 230 && dx * fx + dz * fz > 0)) continue;
        p.on = true; p.tr = t.idx; p.s = s; p.skill = rnd(); p.kit = rnd() < 0.4 ? 1 : 0; p.col = Math.floor(rnd() * 8); p.ph = rnd() * 6.28; p.down = 0;
        p.v0 = 6 + 8.5 * p.skill; p.v = p.v0; p.lam = 16 + 22 * p.skill + (p.kit ? 4 : 0);
      }
      const t = w.trails[p.tr];
      if (p.down > 0) { p.down -= dt; p.lean = 0; if (p.down <= 0) p.v = 2; continue; }
      p.amp = Math.min(t.width * 0.3, 3 + 7 * (1 - 0.5 * p.skill));
      let want = p.v0 * (t.diff >= 2 ? 0.8 : 1);
      const rdx = r.x - p.x, rdz = r.z - p.z, rd = Math.hypot(rdx, rdz), hx = Math.sin(p.yaw), hz = -Math.cos(p.yaw);
      if (rd < 16 && rdx * hx + rdz * hz > 0) want = Math.min(want, Math.max(2, r.speed * 0.85));      // do not run the rider down
      p.v += clamp(want - p.v, -6 * dt, 3 * dt);
      p.s += p.v * dt; p.ph += 6.2832 * p.v / p.lam * dt;
      if (p.s >= t.len - 2) {
        const nx = nextTrails(w, t);
        if (!nx.length) { p.on = false; continue; }
        const q = nx[Math.floor(rnd() * nx.length)]; p.tr = q.idx; p.s = q.s + 2; continue;
      }
      pointAt(t, p.s, CP);
      p.off = p.amp * Math.sin(p.ph);
      p.x = CP.x - CP.dz * p.off; p.z = CP.z + CP.dx * p.off; p.y = w.height(p.x, p.z);
      const lat = p.amp * Math.cos(p.ph) * 6.2832 / p.lam;            // sideways metres per metre down the trail
      p.yaw = Math.atan2(CP.dx - CP.dz * lat, -(CP.dz + CP.dx * lat)); p.lean = clamp(-Math.sin(p.ph) * (0.35 + 0.5 * p.skill), -1, 1);
      if (rd > 740) { p.on = false; continue; }
      if (rd < 1.05 && Math.abs(r.y - p.y) < 1.8 && !r.crash) {
        const rel = Math.hypot(r.vx - hx * p.v, r.vz - hz * p.v);
        if (rel > 3.5) { p.down = 3.2; p.v = 0; hit = p; }
        else { const k = (1.05 - rd) / (rd || 1); r.x += rdx * k; r.z += rdz * k; }
      }
    }
    if (hit && !r.crash) { r.crash = { t: 0, speed: r.speed }; r.stats.falls++; r.vx = r.vy = r.vz = 0; r.air = false; return "crash"; }
    return null;
  }

  // ------------------------------------------------------------------ the snowcat
  // A rider near a parked groomer can leave their skis and drive it. It is a tracked machine: it turns
  // on the spot, climbs anything it is pointed at (slower as it steepens), and stops at trees, buildings
  // and the edge of the map. inp: lean steers, gas is -1..1. Its heading uses the rider's convention
  // (forward is sin yaw, -cos yaw); the parked prop's yaw is the model's, which is the other way round.
  // Driving up is worth points: so much for every CAT.step metres of new height, and more at a lift's top.
  // crush: trees shorter than this (metres) go down under the machine; till / tillBack: half the width of the tiller's strip and how far behind the middle it rides
  const CAT = { near: 45, max: 7.5, rev: 3.2, accel: 2.6, turn: 0.95, r: 4, step: 10, pts: 120, top: 1000, topR: 55, crush: 13.5, till: 2.4, tillBack: 3.4, most: 12 };
  function createCat(w, p) { const y = w.height(p.x, p.z); return { prop: p, x: p.x, z: p.z, y, yaw: -p.yaw, speed: 0, tread: 0, grade: 0, high: y, climbed: 0, tops: new Set(), blocked: false }; }
  function stepCat(w, c, inp, dt, sc) {
    const gas = clamp(inp.gas || 0, -1, 1), fx = Math.sin(c.yaw), fz = -Math.cos(c.yaw);
    c.grade = (w.height(c.x + fx * 2.5, c.z + fz * 2.5) - w.height(c.x - fx * 2.5, c.z - fz * 2.5)) / 5;        // rise over run, the way it faces
    const want = gas > 0 ? gas * CAT.max * clamp(1 - c.grade * 1.1, 0.4, 1.2) : gas * CAT.rev;
    c.speed += clamp(want - c.speed, -CAT.accel * 2 * dt, CAT.accel * dt);
    c.yaw = wrapPi(c.yaw + clamp(inp.lean || 0, -1, 1) * CAT.turn * dt);
    const nx = c.x + Math.sin(c.yaw) * c.speed * dt, nz = c.z - Math.cos(c.yaw) * c.speed * dt;
    // small trees go down under it (and slow it); a big one stops it, as lift towers and fences do
    let tree = w.inBounds(nx, nz, 12) ? w.treeHit(nx, nz, 2.4) : null;
    while (tree && tree.h < CAT.crush) { w.felled.add(Math.floor(tree.x / TREE_CELL) * 8192 + Math.floor(tree.z / TREE_CELL)); c.crushed = (c.crushed || 0) + 1; c.speed *= 0.72; tree = w.treeHit(nx, nz, 2.4); }
    let ok = w.inBounds(nx, nz, 12) && !tree && !w.obstHit(nx, nz, 2.2);
    if (ok) for (const p of w.props) if (p !== c.prop && Math.hypot(nx - p.x, nz - p.z) < p.r + CAT.r && Math.hypot(nx - p.x, nz - p.z) < Math.hypot(c.x - p.x, c.z - p.z)) { ok = false; break; }
    c.blocked = !ok && Math.abs(c.speed) > 0.05;
    if (ok) { c.tread += c.speed * dt; c.x = nx; c.z = nz; } else c.speed = 0;
    if (ok && c.speed > 0.4) w.till(c.x - Math.sin(c.yaw) * CAT.tillBack, c.z + Math.cos(c.yaw) * CAT.tillBack, CAT.till);      // going forward, the tiller grooms what it passes over
    c.y = w.height(c.x, c.z);
    c.prop.x = c.x; c.prop.z = c.z; c.prop.y = c.y; c.prop.yaw = -c.yaw;
    if (c.y > c.high) {
      c.climbed += c.y - c.high; c.high = c.y;
      if (sc) while (c.climbed >= CAT.step) { c.climbed -= CAT.step; award(sc, CAT.pts, "Snowcat climb", { cat: true }); }
    }
    if (sc) { sc.hold = Math.max(sc.hold, 1); for (const l of w.lifts) if (l.ridable && !c.tops.has(l.idx) && Math.hypot(l.top.x - c.x, l.top.z - c.z) < CAT.topR) { c.tops.add(l.idx); award(sc, CAT.top, "Snowcat to the top of " + l.name, { cat: true }); } }
    return c;
  }
  const nearCat = (w, x, z) => { let best = null, bd = CAT.near; for (const p of w.props) if (p.kind === "cat") { const d = Math.hypot(p.x - x, p.z - z); if (d < bd) { bd = d; best = p; } } return best; };

  // ------------------------------------------------------------------ the run's score
  // Points for the things a run is made of: air, speed, linked turns, close calls with trees and other
  // skiers, and trails ridden top to bottom. Each one also raises a multiplier, which falls back to 1
  // after a quiet spell or a wipeout. stepScore leaves what happened in sc.events for the page to show.
  const SCORE = { hold: 8, step: 0.5, max: 5, bands: [[13.41, 30, 150], [17.88, 40, 300], [22.35, 50, 500], [26.82, 60, 800]], trail: [150, 300, 600, 1000], ridden: 0.75, named: 0.6 };
  function createScore() { return { total: 0, mult: 1, best: 1, hold: 0, events: [], band: 0, carves: 0, side: 0, sideT: 0, crashed: false, tree: null, treeCool: 0, near: new Set(), prog: new Map(), done: [], tick: 0 }; }
  function award(sc, pts, label, more) {
    const got = Math.max(10, Math.round(pts * sc.mult / 10) * 10), e = { label, pts: got, mult: sc.mult };
    if (more) Object.assign(e, more);
    sc.total += got; sc.events.push(e); sc.mult = Math.min(SCORE.max, sc.mult + SCORE.step); sc.best = Math.max(sc.best, sc.mult); sc.hold = SCORE.hold;
    return e;
  }
  function stepScore(w, r, sc, dt, crowd) {
    if (r.crash) {
      if (!sc.crashed) { sc.crashed = true; if (sc.mult > 1) sc.events.push({ label: "Combo lost", pts: 0, lost: true }); sc.mult = 1; sc.hold = 0; sc.carves = 0; sc.side = 0; sc.tree = null; sc.near.clear(); }
      return sc;
    }
    sc.crashed = false;
    if (sc.hold > 0 && (sc.hold -= dt) <= 0) sc.mult = 1;
    const ld = r.landed;                    // air, and how it was landed
    if (ld && !ld.scored) { ld.scored = true; if (ld.t >= 0.6) { const clean = ld.impact < 6; award(sc, 250 * ld.t + (clean ? 100 : 0), (ld.t > 2 ? "Huge air" : ld.t > 1.2 ? "Big air" : "Air") + (clean ? ", clean landing" : "")); } if (ld.trick) award(sc, trickPoints(ld.trick), trickName(ld.trick), { trick: true }); }
    while (sc.band < SCORE.bands.length && r.speed >= SCORE.bands[sc.band][0]) { award(sc, SCORE.bands[sc.band][2], SCORE.bands[sc.band][1] + " mph"); sc.band++; }
    sc.sideT += dt;                         // linked turns: edge to edge without a long pause
    if (!r.air && r.speed > 7 && Math.abs(r.lean) > 0.45) {
      const sd = r.lean > 0 ? 1 : -1;
      if (sd !== sc.side) { if (sc.side && sc.sideT < 4) { sc.carves++; if (sc.carves % 4 === 0) award(sc, Math.min(300, 100 + 10 * sc.carves), sc.carves + " linked turns"); } else sc.carves = 0; sc.side = sd; sc.sideT = 0; }
    } else if (sc.sideT > 4) { sc.carves = 0; sc.side = 0; }
    sc.treeCool -= dt;                      // a tree passed within arm's reach, at speed
    if (!sc.tree && !r.air && r.speed > 9) { const t = w.treeHit(r.x, r.z, 2.3); if (t) sc.tree = { x: t.x, z: t.z }; }
    if (sc.tree && Math.hypot(sc.tree.x - r.x, sc.tree.z - r.z) > 3.2) { if (sc.treeCool <= 0 && r.speed > 6) { award(sc, 100, "Tree close call"); sc.treeCool = 1.5; } sc.tree = null; }
    if (crowd) for (let i = 0; i < crowd.list.length; i++) {      // and another skier overtaken closely
      const p = crowd.list[i];
      if (!p.on || p.down > 0) { sc.near.delete(i); continue; }
      const d = Math.hypot(p.x - r.x, p.z - r.z);
      if (d < 2.8 && Math.abs(p.y - r.y) < 2 && r.speed > p.v + 3) sc.near.add(i);
      else if (d > 4.5 && sc.near.has(i)) { sc.near.delete(i); award(sc, 150, "Close pass"); }
    }
    if ((sc.tick -= dt) <= 0) {             // how much of the trail underfoot has been ridden
      sc.tick = 0.2; const ti = r.trail, t = ti >= 0 ? w.trails[ti] : null;
      if (t && !t.area && !r.air) {
        const at = nearestOn(t, r.x, r.z).s; let p = sc.prog.get(ti);
        if (!p) sc.prog.set(ti, p = { s0: at, s1: at, falls: r.stats.falls, done: false });
        p.s0 = Math.min(p.s0, at); p.s1 = Math.max(p.s1, at);
        if (!p.done && p.s1 - p.s0 >= SCORE.ridden * t.len) {
          p.done = true; sc.done.push(ti);
          const clean = r.stats.falls === p.falls;
          if (t.name) award(sc, SCORE.trail[t.diff] * (t.mogul || t.glade || t.park ? 1.5 : 1) * clamp(t.len / 400, 0.25, 1.5) * (clean ? 1 : 0.5), (clean ? "Clean run: " : "") + t.name, { trail: ti });
          else sc.events.push({ trail: ti, pts: 0, quiet: true });
        }
      }
    }
    return sc;
  }
  // The trails to collect: every name, with the pieces the map draws it in. A name counts as ridden
  // once most of its length has been (done: a Set of trail indices).
  function trailList(w) {
    if (w.named) return w.named;
    const m = new Map();
    for (const t of w.trails) if (t.name && !t.area) { let o = m.get(t.name); if (!o) m.set(t.name, o = { name: t.name, len: 0, idx: [], diff: t.diff }); o.len += t.len; o.idx.push(t.idx); }
    return w.named = Array.from(m.values());
  }
  function riddenNames(w, done) {
    return trailList(w).filter(o => { let l = 0; for (const i of o.idx) if (done.has(i)) l += w.trails[i].len; return l >= SCORE.named * o.len; }).map(o => o.name);
  }

  return { OFF_GLIDE, RACE, createRace, stepRace, racePar, raceMedal, ghostAt, DECK, deckY, CAT, createCat, stepCat, nearCat, TRICK, trickAir, trickName, trickPoints, SCORE, createScore, stepScore, trailList, riddenNames, LOAD_S, CABIN, BOOST, eatWaffle, createCrowd, stepCrowd, chairPose, chairU, startLift, stepLift, CHAIR_SPEED, CABLE_HALF, SEAT_DROP, SURFACE, createWorld, createRider, stepRider, autopilot, dropIn, hash2, vnoise, clamp, lerp, smooth, wrapPi, KIT, G, MASK_CELL, TREE_CELL, TREE_FILL, WIDTH, DIFF_NAME, CRASH_TIME };
});
