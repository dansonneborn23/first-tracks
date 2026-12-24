// Vermont Freshies: the boards and skis a rider can pick. One list of designs, painted the same way for
// the picker on the menu and for the top sheet under the rider's feet (ski-gfx.js).
//
// A design is drawn in "sheet units": the sheet is 100 wide and L long (400 for a board, 1480 for a
// ski), nose at y = 0. So a circle drawn here is a circle on the real thing, and the art that
// matters sits in the nose half, which is the half the rider sees past their front foot.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.SkiGear = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const SHEET = { board: { w: 256, h: 1024, L: 400 }, ski: { w: 128, h: 1024, L: 1480 } };
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

  // Half-width of the outline, 0..1 of the widest point, at t = 0 (nose tip) .. 1 (tail tip).
  function halfWidth(kind, t) {
    const ski = kind === "ski", n = ski ? 0.12 : 0.15, tl = ski ? 0.045 : 0.14, pn = ski ? 2.5 : 2.3, pt = ski ? 2.8 : 2.3;
    const end = (s, p) => Math.pow(Math.max(0, 1 - Math.pow(1 - clamp(s, 0, 1), p)), 1 / p);
    const u = clamp((t - n) / (1 - n - tl), 0, 1);
    const mid = ski ? 1 - 0.12 * u - 0.3 * Math.sin(Math.PI * u) :      // a shaped ski: wide round shovel, narrow waist, flared tail
       1 - 0.085 * Math.sin(Math.PI * u);
    if (t < n) return end(t / n, pn) * mid;
    if (t > 1 - tl) return end((1 - t) / tl, pt) * mid;
    return mid;
  }

  // ---- drawing helpers (c is a 2D context already scaled to sheet units)
  const grad = (c, y0, y1, stops) => { const g = c.createLinearGradient(0, y0, 0, y1); stops.forEach(([o, col]) => g.addColorStop(o, col)); return g; };
  const along = (c, str, x, y, size, col, opt) => {       // text running down the length, read from the rider's right
    c.save(); c.translate(x, y); c.rotate(-Math.PI / 2); c.fillStyle = col; c.font = (opt && opt.font || "800 ") + size + "px 'Segoe UI', Arial, sans-serif"; c.textAlign = (opt && opt.align) || "center"; c.textBaseline = "middle";
    const sp = opt && opt.space || 0;
    if (!sp) c.fillText(str, 0, 0);
    else { let w = 0; for (const ch of str) w += c.measureText(ch).width + sp; let px = c.textAlign === "center" ? -w / 2 : 0; c.textAlign = "left"; for (const ch of str) { c.fillText(ch, px, 0); px += c.measureText(ch).width + sp; } }
    c.restore();
  };
  // a name in the tail band: down the length of a ski, across the width of a board (where it would run off the end)
  const label = (c, kind, str, y, size, col, opt) => {
    if (kind === "ski") return along(c, str, 50, y, size, col, opt);
    const face = (opt && opt.font || "800 "), set = (px) => { c.font = face + px + "px 'Segoe UI', Arial, sans-serif"; };
    c.save(); c.fillStyle = col; c.textAlign = "center"; c.textBaseline = "middle"; let px = size * 1.2; set(px); const w = c.measureText(str).width; if (w > 82) set(px * 82 / w);
    c.fillText(str, 50, y); c.restore();
  };
  const ridge = (c, y, amp, seed, col, L) => {            // a mountain skyline across the sheet, filled to the tail
    const r = rng(seed); c.beginPath(); c.moveTo(-2, L); c.lineTo(-2, y);
    let x = -2; while (x < 102) { const step = 7 + r() * 13, up = r() * amp; c.lineTo(x + step * 0.5, y - up); x += step; c.lineTo(x, y - r() * amp * 0.35); }
    c.lineTo(102, L); c.closePath(); c.fillStyle = col; c.fill();
  };
  const firs = (c, y, n, seed, col, hmin, hmax) => {
    const r = rng(seed); c.fillStyle = col;
    for (let i = 0; i < n; i++) { const x = (i + r()) * 100 / n, h = hmin + r() * (hmax - hmin), w = h * 0.36; c.beginPath(); c.moveTo(x, y - h); c.lineTo(x + w, y + 1); c.lineTo(x - w, y + 1); c.closePath(); c.fill(); }
  };
  const LEAF = [[0, -1], [0.13, -0.7], [0.3, -0.79], [0.23, -0.34], [0.5, -0.57], [0.56, -0.41], [0.87, -0.46], [0.74, -0.15], [0.86, -0.05], [0.45, 0.3], [0.52, 0.5], [0.055, 0.42], [0.055, 0.92]];
  const leaf = (c, x, y, s, col) => { c.beginPath(); LEAF.forEach(([a, b], i) => i ? c.lineTo(x + a * s, y + b * s) : c.moveTo(x + a * s, y + b * s)); for (let i = LEAF.length - 1; i >= 0; i--) c.lineTo(x - LEAF[i][0] * s, y + LEAF[i][1] * s); c.closePath(); c.fillStyle = col; c.fill(); };
  const diamond = (c, x, y, s, fill, line) => { c.beginPath(); c.moveTo(x, y - s); c.lineTo(x + s * 0.72, y); c.lineTo(x, y + s); c.lineTo(x - s * 0.72, y); c.closePath(); c.fillStyle = fill; c.fill(); if (line) { c.lineWidth = s * 0.14; c.strokeStyle = line; c.stroke(); } };

  // ---- the designs
  const DESIGNS = [
    {
      id: "alpenglow", name: "Alpenglow", note: "Last light on the ridge", base: "#f08a3c", side: "#f4efe6", accent: "#ff9a4d", boot: "#2b2440",
      draw(c, L, kind) {
        c.fillStyle = grad(c, 0, L * 0.6, [[0, "#191238"], [0.3, "#4a2470"], [0.58, "#d2477a"], [0.82, "#ff934a"], [1, "#ffd9a0"]]); c.fillRect(0, 0, 100, L);
        const r = rng(7); c.fillStyle = "#fff"; for (let i = 0; i < 60; i++) { c.globalAlpha = 0.35 + r() * 0.6; c.beginPath(); c.arc(r() * 100, r() * L * 0.26, 0.35 + r() * 0.7, 0, 7); c.fill(); } c.globalAlpha = 1;
        const sy = L * 0.47, sg = c.createRadialGradient(50, sy, 4, 50, sy, 46); sg.addColorStop(0, "rgba(255,244,205,0.95)"); sg.addColorStop(0.45, "rgba(255,200,120,0.4)"); sg.addColorStop(1, "rgba(255,170,90,0)"); c.fillStyle = sg; c.fillRect(0, sy - 50, 100, 100);
        c.beginPath(); c.arc(50, sy, 20, 0, 7); c.fillStyle = "#fff3cf"; c.fill();
        ridge(c, L * 0.53, 30, 11, "#8a4484", L); ridge(c, L * 0.58, 22, 23, "#5a2f6e", L); ridge(c, L * 0.635, 15, 37, "#33204f", L);
        firs(c, L * 0.665, 13, 5, "#17102c", 9, 20); c.fillStyle = grad(c, L * 0.66, L, [[0, "#17102c"], [1, "#0c0818"]]); c.fillRect(0, L * 0.665, 100, L);
        along(c, "VT FRESHIES", 50, L * 0.81, 15, "#ffd9a0", { space: 4 });
        c.fillStyle = "#ff934a"; c.fillRect(0, L * 0.925, 100, 2.2); c.fillStyle = "#d2477a"; c.fillRect(0, L * 0.925 + 4.4, 100, 1.2);
      },
    },
    {
      id: "aurora", name: "Northern Lights", note: "Green fire over the firs", base: "#19d9a2", side: "#10151d", accent: "#3df0b0", boot: "#111a26",
      draw(c, L, kind) {
        c.fillStyle = grad(c, 0, L, [[0, "#04070f"], [0.45, "#0a2034"], [0.8, "#06121f"], [1, "#02050a"]]); c.fillRect(0, 0, 100, L);
        const r = rng(3); c.fillStyle = "#fff"; for (let i = 0; i < 150; i++) { c.globalAlpha = 0.25 + r() * 0.7; c.beginPath(); c.arc(r() * 100, r() * L * 0.72, 0.3 + r() * 0.6, 0, 7); c.fill(); } c.globalAlpha = 1;
        c.save(); c.globalCompositeOperation = "lighter"; c.lineCap = "round";
        const bands = [["#19ff9c", 34, 0.9, 0.0], ["#22d3ee", 62, 1.3, 1.7], ["#8b5cf6", 22, 0.7, 3.1], ["#34f5a0", 76, 1.1, 4.4]];
        for (const [col, x0, f, ph] of bands) for (const [wid, al] of [[34, 0.07], [20, 0.12], [9, 0.22], [2.4, 0.5]]) {
          c.beginPath(); for (let y = L * 0.04; y <= L * 0.7; y += 4) { const k = (y - L * 0.04) / (L * 0.66), x = x0 + Math.sin(k * 6.5 * f + ph) * 17 * (0.5 + k) + Math.sin(k * 15 + ph * 2) * 4; y === L * 0.04 ? c.moveTo(x, y) : c.lineTo(x, y); }
          c.strokeStyle = col; c.globalAlpha = al; c.lineWidth = wid; c.stroke();
        }
        c.restore(); c.globalAlpha = 1;
        c.beginPath(); c.arc(74, L * 0.075, 8, 0, 7); c.fillStyle = "#f4f1dc"; c.fill(); c.beginPath(); c.arc(77.5, L * 0.07, 7, 0, 7); c.fillStyle = "#061322"; c.fill();
        firs(c, L * 0.74, 9, 9, "#03070d", 22, 46); firs(c, L * 0.755, 15, 19, "#010306", 12, 26); c.fillStyle = "#010306"; c.fillRect(0, L * 0.75, 100, L);
        label(c, kind, "NORTHERN LIGHTS", L * 0.88, 11, "#3df0b0", { space: 3.5 });
        c.fillStyle = "#3df0b0"; c.fillRect(0, L * 0.955, 100, 1.4);
      },
    },
    {
      id: "maple", name: "Sugar Maple", note: "Vermont veneer, red leaf", base: "#b3261e", side: "#23160c", accent: "#c8322a", boot: "#3a2415",
      draw(c, L, kind) {
        c.fillStyle = grad(c, 0, L, [[0, "#dcae6c"], [0.5, "#cf9c58"], [1, "#d8a868"]]); c.fillRect(0, 0, 100, L);
        const r = rng(21); c.lineCap = "round";
        for (let i = 0; i < 70; i++) { const x0 = r() * 100, wob = 1 + r() * 3, f = 0.01 + r() * 0.02, ph = r() * 6; c.beginPath(); for (let y = -5; y <= L + 5; y += 8) { const x = x0 + Math.sin(y * f + ph) * wob; y === -5 ? c.moveTo(x, y) : c.lineTo(x, y); } c.strokeStyle = r() < 0.3 ? "rgba(255,236,196,0.22)" : "rgba(92,52,18," + (0.08 + r() * 0.2) + ")"; c.lineWidth = 0.3 + r() * 1.1; c.stroke(); }
        for (let i = 0; i < 4; i++) { const x = 12 + r() * 76, y = L * (0.1 + r() * 0.8); for (let k = 5; k > 0; k--) { c.beginPath(); c.ellipse(x, y, k * 1.1, k * 2.6, 0, 0, 7); c.strokeStyle = "rgba(84,46,16,0.3)"; c.lineWidth = 0.5; c.stroke(); } }
        c.fillStyle = "#1f3d2b"; c.fillRect(0, 0, 100, L * 0.075); c.fillRect(0, L * 0.9, 100, L); c.fillStyle = "#f3e6c8"; for (const y of [L * 0.075 + 2.5, L * 0.9 - 4]) c.fillRect(0, y, 100, 1.5);
        c.fillStyle = "#f3e6c8"; c.fillRect(22, L * 0.085, 2, L * 0.8); c.fillStyle = "#b3261e"; c.fillRect(26, L * 0.085, 4.5, L * 0.8); c.fillStyle = "#f3e6c8"; c.fillRect(32.5, L * 0.085, 2, L * 0.8);
        leaf(c, 51, L * 0.285 + 1.5, 39, "rgba(60,30,8,0.3)"); leaf(c, 50, L * 0.285, 39, "#b3261e"); c.fillStyle = "#b3261e"; c.fillRect(48.4, L * 0.285 + 30, 3.2, 12);
        along(c, "VERMONT", 64, L * 0.6, 16, "#4a2a10", { space: 5 }); along(c, "est. 1777", 80, L * 0.6, 7.5, "#6b431c", { font: "italic 600 " });
        label(c, kind, "SUGAR MAPLE", L * 0.95, 8, "#f3e6c8", { space: 2.5 });
      },
    },
    {
      id: "topo", name: "Summit Topo", note: "Contour lines to the peak", base: "#ff6a1f", side: "#f1f5f4", accent: "#ff7a2f", boot: "#0f2e35",
      draw(c, L, kind) {
        c.fillStyle = grad(c, 0, L, [[0, "#0f4750"], [1, "#082329"]]); c.fillRect(0, 0, 100, L);
        const r = rng(13), peaks = []; for (let y = L * 0.16; y < L * 0.98; y += 150) peaks.push([20 + r() * 60, y + r() * 50, r() * 6, r() * 6, 0.12 + r() * 0.1]);
        for (const [px, py, a, b, w] of peaks) for (let k = 1; k <= 15; k++) {
          const R = k * 7.2; c.beginPath(); for (let i = 0; i <= 72; i++) { const th = i / 72 * Math.PI * 2, rr = R * (1 + w * Math.sin(3 * th + a) + 0.08 * Math.sin(5 * th + b) + 0.05 * Math.sin(2 * th + a * b)), x = px + Math.cos(th) * rr, y = py + Math.sin(th) * rr * 1.25; i ? c.lineTo(x, y) : c.moveTo(x, y); }
          c.strokeStyle = k % 5 === 0 ? "rgba(255,255,255,0.75)" : "rgba(214,243,238,0.36)"; c.lineWidth = k % 5 === 0 ? 0.95 : 0.5; c.stroke();
        }
        const [px, py] = peaks[0]; c.beginPath(); c.moveTo(px, py - 5); c.lineTo(px + 4.4, py + 3.4); c.lineTo(px - 4.4, py + 3.4); c.closePath(); c.fillStyle = "#ff6a1f"; c.fill();
        c.fillStyle = "#fff"; c.font = "700 6.5px 'Segoe UI', Arial, sans-serif"; c.textAlign = "left"; c.fillText("3,957 FT", Math.min(60, px + 7), py + 2.5);
        c.save(); c.translate(0, L * 0.64); c.transform(1, -0.34, 0, 1, 0, 0); c.fillStyle = "#ff6a1f"; c.fillRect(-5, 0, 110, 17); c.fillStyle = "#082329"; c.fillRect(-5, 20, 110, 2.2); c.fillStyle = "#082329"; c.font = "800 10px 'Segoe UI', Arial, sans-serif"; c.textAlign = "center"; c.fillText("VT  FRESHIES", 50, 12.3); c.restore();
        c.fillStyle = "#ff6a1f"; c.fillRect(0, 0, 100, L * 0.03);
        diamond(c, 42, L * 0.925, 7.5, "#0b0b0d", "#fff"); diamond(c, 58, L * 0.925, 7.5, "#0b0b0d", "#fff");
      },
    },
    {
      id: "retro", name: "Retro Chevron", note: "Sunset stripes from 1985", base: "#f2b134", side: "#18222e", accent: "#ed7d31", boot: "#18222e",
      draw(c, L, kind) {
        c.fillStyle = "#f3ead7"; c.fillRect(0, 0, 100, L);
        const cols = ["#1b6a7a", "#7b2d5b", "#d7263d", "#ed7d31", "#f2b134"], th = 17;
        const chev = (y, t, col) => { c.beginPath(); c.moveTo(-1, y); c.lineTo(50, y - 34); c.lineTo(101, y); c.lineTo(101, y + t); c.lineTo(50, y - 34 + t); c.lineTo(-1, y + t); c.closePath(); c.fillStyle = col; c.fill(); };
        for (let rep = 0, y0 = L * 0.2; y0 < L * 0.72; rep++, y0 += Math.max(170, L * 0.3)) cols.forEach((col, i) => chev(y0 + i * (th + 3), th, col));
        c.fillStyle = "#18222e"; c.beginPath(); c.moveTo(-1, -1); c.lineTo(101, -1); c.lineTo(101, L * 0.075 + 20); c.lineTo(50, L * 0.075 - 14); c.lineTo(-1, L * 0.075 + 20); c.closePath(); c.fill();
        c.fillRect(0, L * 0.86, 100, L); c.fillStyle = "#f2b134"; c.fillRect(0, L * 0.86 - 5, 100, 2.4); c.fillStyle = "#d7263d"; c.fillRect(0, L * 0.86 - 9.5, 100, 2.4);
        c.beginPath(); c.arc(50, L * 0.125 + 20, 13, 0, 7); c.fillStyle = "#18222e"; c.fill(); c.fillStyle = "#f3ead7"; c.font = "italic 900 13px Georgia, serif"; c.textAlign = "center"; c.textBaseline = "middle"; c.fillText("FT", 49.5, L * 0.125 + 20.6); c.textBaseline = "alphabetic";
        label(c, kind, "VT FRESHIES '85", L * 0.93, 9, "#f3ead7", { space: 2.5, font: "italic 900 " });
        const r = rng(4); c.fillStyle = "rgba(24,34,46,0.05)"; for (let i = 0; i < 500; i++) c.fillRect(r() * 100, r() * L, 0.7, 0.7);
      },
    },
    {
      id: "waffle", name: "Power Waffle", note: "Hot off the iron", base: "#5a2c12", side: "#5a2c12", accent: "#e3a02c", boot: "#4a2713",
      draw(c, L, kind) {
        c.fillStyle = "#e0a13a"; c.fillRect(0, 0, 100, L);
        const cell = 20; for (let y = 0; y < L; y += cell) for (let x = 0; x < 100; x += cell) {
          const g = c.createLinearGradient(x, y, x + cell, y + cell); g.addColorStop(0, "#96581a"); g.addColorStop(0.5, "#b9741f"); g.addColorStop(1, "#cf8c2a"); c.fillStyle = g; c.fillRect(x + 3.2, y + 3.2, cell - 6.4, cell - 6.4);
          c.fillStyle = "rgba(255,226,150,0.5)"; c.fillRect(x + 1, y + 1, cell - 2, 1.2); c.fillRect(x + 1, y + 1, 1.2, cell - 2);
        }
        const r = rng(8), amber = "rgba(190,96,14,0.86)";                // maple running down from the nose
        c.fillStyle = amber; c.beginPath(); c.moveTo(-1, -1); c.lineTo(101, -1); c.lineTo(101, 30);
        for (let x = 100; x >= 0; x -= 12.5) { const d = 34 + r() * 78; c.bezierCurveTo(x - 1, 30, x - 1.5, d, x - 6.2, d); c.bezierCurveTo(x - 11, d, x - 11.5, 30, x - 12.5, 30); }
        c.closePath(); c.fill(); c.strokeStyle = "rgba(255,214,140,0.55)"; c.lineWidth = 1.4; c.beginPath(); c.moveTo(10, 9); c.quadraticCurveTo(50, 4, 88, 10); c.stroke();
        c.lineCap = "round"; c.lineJoin = "round";                       // chocolate, zig-zagged across the middle
        for (const [col, lw, off] of [["rgba(40,18,6,0.35)", 7.5, 1.5], ["#3a1d0c", 6, 0], ["rgba(150,96,60,0.75)", 1.2, -1.3]]) { c.beginPath(); let k = 0; for (let y = L * 0.2; y < L * 0.64; y += 15, k++) { const x = k % 2 ? 91 : 9; k ? c.quadraticCurveTo(x, y - 9 + off, x + (k % 2 ? -7 : 7), y + off) : c.moveTo(14, y + off); c.lineTo(k % 2 ? 16 : 84, y + 11 + off); } c.strokeStyle = col; c.lineWidth = lw; c.stroke(); }
        const by = L * 0.71; c.save(); c.translate(50, by); c.rotate(0.3); c.fillStyle = "rgba(90,50,10,0.3)"; c.fillRect(-13, -11, 30, 28); c.fillStyle = "#ffe9a0"; c.fillRect(-15, -14, 30, 28); c.fillStyle = "#fff6cf"; c.fillRect(-15, -14, 30, 5); c.restore();
        c.fillStyle = "#b3261e"; c.fillRect(0, L * 0.86, 100, L); c.fillStyle = "#f6e7c4"; c.fillRect(0, L * 0.86 + 2.5, 100, 1.3);
        label(c, kind, "POWER WAFFLE", L * 0.93, 10, "#f6e7c4", { space: 2.6, font: "900 " });
      },
    },
  ];
  const byId = (id) => DESIGNS.find(d => d.id === id) || DESIGNS[0];

  // Paint a design onto a canvas context that is w x h pixels (nose at the top).
  function paint(c, w, h, id, kind) {
    const d = byId(id), S = SHEET[kind === "ski" ? "ski" : "board"], L = S.L;
    c.save(); c.setTransform(w / 100, 0, 0, h / L, 0, 0); c.globalAlpha = 1; c.globalCompositeOperation = "source-over";
    d.draw(c, L, kind === "ski" ? "ski" : "board");
    // what every top sheet has: a dark rail round the edge and a soft gloss down one side
    const e = c.createLinearGradient(0, 0, 100, 0); e.addColorStop(0, "rgba(0,0,0,0.42)"); e.addColorStop(0.05, "rgba(0,0,0,0)"); e.addColorStop(0.3, "rgba(255,255,255,0.1)"); e.addColorStop(0.42, "rgba(255,255,255,0)"); e.addColorStop(0.95, "rgba(0,0,0,0)"); e.addColorStop(1, "rgba(0,0,0,0.42)"); c.fillStyle = e; c.fillRect(0, 0, 100, L);
    c.restore();
  }
  const cache = new Map();
  function sheet(id, kind) {                 // a painted canvas for this design, made once
    const k = kind === "ski" ? "ski" : "board", key = id + "/" + k; let cv = cache.get(key);
    if (!cv) { const S = SHEET[k]; cv = document.createElement("canvas"); cv.width = S.w; cv.height = S.h; paint(cv.getContext("2d"), S.w, S.h, id, k); cache.set(key, cv); }
    return cv;
  }
  // Draw the board (or the pair of skis) lying across a canvas, nose to the right, as on a shop wall.
  function thumb(canvas, id, kind, pad) {
    const k = kind === "ski" ? "ski" : "board", c = canvas.getContext("2d"), W = canvas.width, H = canvas.height, p = pad == null ? Math.round(H * 0.1) : pad;
    const src = sheet(id, k), S = SHEET[k], d = byId(id);
    c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, W, H);
    const n = k === "ski" ? 2 : 1, len = W - 2 * p, wid = Math.min((H - 2 * p - (n - 1) * H * 0.12) / n, len * 100 / S.L * (k === "ski" ? 1.35 : 1));
    for (let i = 0; i < n; i++) {
      const cy = H / 2 + (i - (n - 1) / 2) * (wid + H * 0.12);
      const path = () => { c.beginPath(); for (let j = 0; j <= 90; j++) { const t = j / 90, x = p + len * (1 - t), y = cy - wid / 2 * halfWidth(k, t); j ? c.lineTo(x, y) : c.moveTo(x, y); } for (let j = 90; j >= 0; j--) { const t = j / 90; c.lineTo(p + len * (1 - t), cy + wid / 2 * halfWidth(k, t)); } c.closePath(); };
      c.save(); c.shadowColor = "rgba(0,0,0,0.55)"; c.shadowBlur = H * 0.09; c.shadowOffsetY = H * 0.04; path(); c.fillStyle = d.side; c.fill(); c.restore();
      c.save(); path(); c.clip();
      c.translate(p + len, cy - wid / 2); c.rotate(Math.PI / 2);          // sheet x -> down the canvas, sheet y (nose to tail) -> right to left
      c.drawImage(src, 0, 0, wid, len); c.restore();
      c.save(); path(); c.lineWidth = Math.max(1, H * 0.012); c.strokeStyle = "rgba(255,255,255,0.28)"; c.stroke(); c.restore();
    }
  }
  return { DESIGNS, SHEET, byId, halfWidth, paint, sheet, thumb };
});
