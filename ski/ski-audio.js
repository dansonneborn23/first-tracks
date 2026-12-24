// public/ski/ski-audio.js — the ski game's sound. The riding itself is recordings (ski/snd/, all public
// domain or CC0; ski/snd/README.txt says whose): a snowboard sliding and carving, skis on a groomed
// slope, a chairlift's ride and its rattle over a tower, a binding's ratchet, someone skiing past, and
// round it all the wind in the trees and birds, heard when the rider is slow, stopped or on the lift.
// Each recording loops and is mixed by what the riding is doing: how fast, how hard on the edge, which
// way it is leaning (the edge is heard on that side), soft snow or hard. Until the recordings have
// loaded, and for everything else, the sound is synthesised (Web Audio):
// wind that rises with speed, the hiss of an edge, snow chatter under the base, and one-shots
// for a landing, a wipeout and a lift. Around those: the chairlift's motor and the rattle of a chair
// over a tower's wheels, the swish of someone passing, the snowcat's diesel, the waffle iron and the
// counter bell, a tick for points. Starts on the first tap, because browsers require it.
(function () {
  "use strict";
  function create(muted) {
    const a = { ctx: null, muted: !!muted, nodes: null, S: {}, L: {}, birdQ: 0, nextBird: 0, lastPass: 0 };
    const BASE = "ski/snd/", LEVEL = 1.4;      // measured: at 1 the whole mix sat near -24 dB, quiet beside anything else on the device
    const LOOPS = { boardGlide: "board-glide.wav", boardCarve: "board-carve.wav", boardSoft: "board-soft.wav", boardHard: "board-hard.wav", skiGlide: "ski-glide.wav", skiCarve: "ski-carve.wav", chair: "chair-ride.wav", trees: "wind-trees.wav", dawn: "dawn.wav" };
    const SHOTS = { tower: "tower.mp3", strap: "strap.mp3", passby: "passby.mp3", raven: "raven.mp3", robin: "robin.mp3", solitaire: "solitaire.mp3", squirrel: "squirrel.mp3" };
    // the birds: [recording, from, for (seconds), rumble cut below (Hz), level]
    const BIRDS = [["solitaire", 0, 5.2, 1500, 1.5], ["solitaire", 7.5, 4, 1500, 1.5], ["raven", 3.3, 3, 500, 1.2], ["raven", 6.2, 3.2, 500, 1.2], ["robin", 0.3, 3, 1500, 7], ["robin", 7.4, 6.2, 1500, 7], ["robin", 21.5, 5, 1500, 7], ["squirrel", 2, 3.6, 800, 0.8]];
    function load(ctx, master) {
      const get = (k, file, then) => fetch(BASE + file).then(r => r.ok ? r.arrayBuffer() : Promise.reject()).then(ab => new Promise((ok, no) => ctx.decodeAudioData(ab, ok, no))).then(buf => { a.S[k] = buf; if (then) then(buf); }).catch(() => {});
      for (const k in LOOPS) get(k, LOOPS[k], (buf) => {
        const src = ctx.createBufferSource(); src.buffer = buf; src.loop = true; const g = ctx.createGain(); g.gain.value = 0;
        const pan = ctx.createStereoPanner ? ctx.createStereoPanner() : null; src.connect(g); if (pan) { g.connect(pan); pan.connect(master); } else g.connect(master);
        src.start(0, Math.random() * buf.duration); a.L[k] = { src, g, pan };
      });
      for (const k in SHOTS) get(k, SHOTS[k]);
    }
    // one play of part of a recording, faded in and out, placed left or right
    function shot(k, from, dur, gain, pan, cut) {
      const buf = a.S[k]; if (!buf || !a.nodes) return false;
      const ctx = a.ctx, t = ctx.currentTime, src = ctx.createBufferSource(), g = ctx.createGain(); src.buffer = buf; let out = src;
      if (cut) for (let i = 0; i < 2; i++) { const f = ctx.createBiquadFilter(); f.type = "highpass"; f.frequency.value = cut; out.connect(f); out = f; }
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + 0.12); g.gain.setValueAtTime(Math.max(0.0002, gain), t + Math.max(0.13, dur - 0.5)); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      out.connect(g); if (ctx.createStereoPanner && pan) { const p = ctx.createStereoPanner(); p.pan.value = pan; g.connect(p); p.connect(a.nodes.master); } else g.connect(a.nodes.master);
      src.start(t, Math.min(from, Math.max(0, buf.duration - dur))); src.stop(t + dur + 0.05); return true;
    }
    const lv = (k, gain, rate, pan, tc) => { const l = a.L[k]; if (!l) return; const t = a.ctx.currentTime; l.g.gain.setTargetAtTime(gain, t, tc || 0.07); if (rate) l.src.playbackRate.setTargetAtTime(rate, t, 0.15); if (l.pan && pan != null) l.pan.pan.setTargetAtTime(pan, t, 0.08); };
    // a bird now and then, somewhere off to one side, when it is quiet enough to hear one
    function birds() {
      if (!a.nodes || a.ctx.state !== "running" || a.birdQ < 0.2) return;
      const t = a.ctx.currentTime; if (t < a.nextBird) return;
      const b = BIRDS[Math.floor(Math.random() * BIRDS.length)];
      if (shot(b[0], b[1], b[2], b[4] * (0.35 + 0.65 * Math.random()) * a.birdQ, Math.random() * 1.7 - 0.85, b[3])) a.nextBird = t + b[2] * 0.6 + 2.5 + Math.random() * 7; else a.nextBird = t + 1;
    }
    function start() {
      if (a.ctx) { if (a.ctx.state === "suspended") a.ctx.resume(); return; }
      const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
      const ctx = a.ctx = new AC();
      const buf = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate), d = buf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      const master = ctx.createGain(); master.gain.value = a.muted ? 0 : LEVEL;
      const lim = ctx.createDynamicsCompressor(); lim.threshold.value = -10; lim.ratio.value = 6; lim.attack.value = 0.005; lim.release.value = 0.2; master.connect(lim); lim.connect(ctx.destination);
      load(ctx, master); setInterval(birds, 700);
      const voice = (type, freq, q) => {
        const src = ctx.createBufferSource(); src.buffer = buf; src.loop = true;
        const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q;
        const g = ctx.createGain(); g.gain.value = 0;
        src.connect(f); f.connect(g); g.connect(master); src.start(0, Math.random());
        return { f, g };
      };
      // a steady tone through a low-pass, for motors: two oscillators a little apart, so it beats
      const motor = (type, hz, cut) => {
        const f = ctx.createBiquadFilter(); f.type = "lowpass"; f.frequency.value = cut; const g = ctx.createGain(); g.gain.value = 0; f.connect(g); g.connect(master);
        const os = [1, 1.012, 2.02].map((m, i) => { const o = ctx.createOscillator(), og = ctx.createGain(); o.type = type; o.frequency.value = hz * m; og.gain.value = i === 2 ? 0.3 : 0.5; o.connect(og); og.connect(f); o.start(); return o; });
        return { f, g, os, hz };
      };
      a.nodes = { master, buf, wind: voice("bandpass", 500, 0.7), edge: voice("highpass", 3200, 0.5), base: voice("lowpass", 260, 0.4),
        pass: voice("bandpass", 2100, 1.2), sizzle: voice("highpass", 5200, 0.4), room: voice("lowpass", 180, 0.3), cable: voice("bandpass", 330, 2.5),
        lift: motor("triangle", 58, 420), cat: motor("sawtooth", 34, 300) };
    }
    a.start = start;
    // every frame while riding; all zeros when paused or in a menu
    // more: { lean, brake, kit, air } (the page passes it while riding; without it the edge is heard in the middle)
    a.update = function (speed, spray, onSnow, groom, ice, more) {
      if (!a.nodes) return;
      const t = a.ctx.currentTime, n = a.nodes, v = Math.min(1, speed / 32), m = more || {}, lean = m.lean || 0, brake = m.brake || 0, ski = m.kit === "ski", on = onSnow ? 1 : 0;
      const real = !!(a.L.boardGlide && a.L.boardCarve && a.L.skiGlide), k = real ? 0.22 : 1;      // the synthesised snow steps back once the recordings are in
      n.wind.g.gain.setTargetAtTime(0.02 + 0.5 * v * v, t, 0.12); n.wind.f.frequency.setTargetAtTime(380 + 1100 * v, t, 0.2);
      n.edge.g.gain.setTargetAtTime(k * (onSnow ? 0.3 * spray + 0.22 * (ice || 0) * Math.min(1, speed / 12) : 0), t, 0.05); n.edge.f.frequency.setTargetAtTime(2400 + 2600 * groom - 900 * (ice || 0), t, 0.1);   // ice scrapes
      n.base.g.gain.setTargetAtTime(k * (onSnow ? 0.32 * Math.min(1, speed / 14) * (0.6 + 0.4 * groom) : 0), t, 0.08); n.base.f.frequency.setTargetAtTime(160 + 260 * v, t, 0.2);
      // the recordings: the base running over the snow, the edge biting (on the side it is leaning to), soft snow, hard snow
      const run = on * Math.min(1, speed / 9), bite = on * Math.min(1, spray * 1.15 + brake * 0.7 + Math.abs(lean) * 0.25 * Math.min(1, speed / 10)), rate = 0.72 + 0.7 * v;
      const glide = run * (0.3 + 0.7 * groom) * 1.2, carve = bite * 1.35, side = Math.max(-0.7, Math.min(0.7, lean * 0.7));
      lv("boardGlide", ski ? 0 : glide, rate); lv("skiGlide", ski ? glide : 0, rate);
      lv("boardCarve", ski ? 0 : carve, 0.85 + 0.45 * v + 0.12 * Math.abs(lean), side, 0.04); lv("skiCarve", ski ? carve : 0, 0.85 + 0.45 * v + 0.12 * Math.abs(lean), side, 0.04);
      lv("boardSoft", run * (1 - groom) * 0.8, 0.7 + 0.5 * v); lv("boardHard", on * (ice || 0) * Math.min(1, speed / 12) * 0.8, 0.9 + 0.4 * v);
      // and what is round the rider: wind in the trees and the birds, which the rush of going fast drowns
      const still = 1 - Math.min(1, speed / 11); a.birdQ = m.quiet ? 0 : 0.25 + 0.75 * still;
      lv("trees", m.quiet ? 0 : 0.12 + 0.5 * still, 1, null, 0.4); lv("dawn", m.quiet ? 0 : 0.07 + 0.3 * still, 1, null, 0.5);
    };
    a.quiet = function () { if (!a.nodes) return; const t = a.ctx.currentTime; for (const k of ["wind", "edge", "base", "pass", "sizzle", "room", "cable", "lift", "cat"]) a.nodes[k].g.gain.setTargetAtTime(0, t, 0.1); for (const k in a.L) a.L[k].g.gain.setTargetAtTime(0, t, 0.15); a.birdQ = 0; };
    // every frame, whatever the rider is doing; each 0..1 and 0 when it does not apply:
    //   lift: on a chair; station: how near a bullwheel (the motor is there); cat: the snowcat's engine
    //   (0 off, else 0.2 idling to 1 flat out); cabin: at the serving window; pass: someone swishing by
    a.scene = function (s) {
      if (!a.nodes) return;
      const t = a.ctx.currentTime, n = a.nodes, lift = s.lift || 0, st = s.station || 0, cat = s.cat || 0, cabin = s.cabin || 0;
      n.lift.g.gain.setTargetAtTime(lift * (0.035 + 0.16 * st) * (a.L.chair ? 0.6 : 1), t, 0.25);
      lv("chair", lift * 0.85, 1, null, 0.3);                                               // the ride itself: a recording made on a chair
      if ((s.pass || 0) > 0.45 && t - a.lastPass > 2.6 && shot("passby", 0, 3.2, 0.75 * s.pass, Math.random() < 0.5 ? -0.6 : 0.6)) a.lastPass = t;      // somebody really skiing past
      if (cat || cabin) { lv("trees", 0, 1, null, 0.3); lv("dawn", 0, 1, null, 0.3); a.birdQ = cabin ? 0 : a.birdQ; }
      n.cable.g.gain.setTargetAtTime(lift * 0.05, t, 0.3);                                  // the haul rope humming overhead
      n.cat.g.gain.setTargetAtTime(cat ? 0.1 + 0.12 * cat : 0, t, 0.15);
      for (let i = 0; i < 3; i++) n.cat.os[i].frequency.setTargetAtTime(n.cat.hz * [1, 1.012, 2.02][i] * (0.8 + 0.9 * cat), t, 0.2);
      n.sizzle.g.gain.setTargetAtTime(cabin * 0.035, t, 0.4); n.room.g.gain.setTargetAtTime(cabin * 0.12, t, 0.4);
      n.pass.g.gain.setTargetAtTime((s.pass || 0) * (a.S.passby ? 0.07 : 0.22), t, 0.06);
    };
    function burst(freq, dur, gain, type) {
      if (!a.nodes) return;
      const ctx = a.ctx, t = ctx.currentTime, src = ctx.createBufferSource(); src.buffer = a.nodes.buf;
      const f = ctx.createBiquadFilter(); f.type = type || "lowpass"; f.frequency.setValueAtTime(freq, t); f.frequency.exponentialRampToValueAtTime(Math.max(40, freq * 0.25), t + dur);
      const g = ctx.createGain(); g.gain.setValueAtTime(gain, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      src.connect(f); f.connect(g); g.connect(a.nodes.master); src.start(t, Math.random()); src.stop(t + dur + 0.05);
    }
    a.land = (impact) => { burst(500, 0.28, Math.min(0.9, 0.12 * impact), "lowpass"); shot("boardSoft", Math.random() * 8, 0.55, Math.min(1.6, 0.25 * impact), 0); };      // the thump, and the snow giving under it
    // something passed close at speed: a short rush of air that rises and falls, off to one side
    a.whoosh = function (pan, k) {
      if (!a.nodes) return; const ctx = a.ctx, t = ctx.currentTime, src = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain(); src.buffer = a.nodes.buf; f.type = "bandpass"; f.Q.value = 0.9;
      f.frequency.setValueAtTime(500, t); f.frequency.exponentialRampToValueAtTime(1500 + 900 * k, t + 0.09); f.frequency.exponentialRampToValueAtTime(380, t + 0.3);
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.1 + 0.3 * k, t + 0.08); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.32);
      src.connect(f); f.connect(g); if (ctx.createStereoPanner) { const p = ctx.createStereoPanner(); p.pan.value = pan || 0; g.connect(p); p.connect(a.nodes.master); } else g.connect(a.nodes.master); src.start(t, Math.random()); src.stop(t + 0.4);
    };
    a.scrape = (k) => { if (!shot("boardGlide", Math.random() * 8, 0.5, 0.9 * (k || 1), 0)) burst(900, 0.25, 0.12 * (k || 1), "bandpass"); };      // a short slide of the base on snow: a step, a push
    a.pop = () => { burst(1100, 0.1, 0.16, "bandpass"); burst(260, 0.12, 0.22, "lowpass"); };                                                                             // the board leaving the snow
    a.strap = () => { if (!shot("strap", 8.3, 3.4, 0.5, 0)) a.clunk(); };                                                                                                 // a binding's ratchet, strapping in
    a.clunk = () => { burst(240, 0.22, 0.5, "lowpass"); burst(1400, 0.08, 0.12, "bandpass"); };     // a chair taking the weight, a bar coming down
    // a chair going over a tower: its grip rattling across the line of wheels
    a.tower = function () { if (!a.nodes) return; if (shot("tower", 5.2, 6, 0.7, 0)) return; for (let i = 0; i < 6; i++) setTimeout(() => { burst(700 + 90 * i, 0.07, 0.16, "bandpass"); burst(160, 0.09, 0.2, "lowpass"); }, i * 85); };
    const ping = (hz, at, dur, gain, type) => {
      const ctx = a.ctx, t = ctx.currentTime + at, o = ctx.createOscillator(), g = ctx.createGain(); o.type = type || "sine"; o.frequency.value = hz;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(gain, t + 0.008); g.gain.exponentialRampToValueAtTime(0.0001, t + dur); o.connect(g); g.connect(a.nodes.master); o.start(t); o.stop(t + dur + 0.05);
    };
    a.bell = function () { if (!a.nodes) return; ping(2090, 0, 1.3, 0.11); ping(3135, 0, 0.9, 0.05); ping(5230, 0, 0.5, 0.025); };          // the bell on the counter
    a.point = function (mult) { if (!a.nodes) return; const hz = 880 * Math.pow(1.122, Math.min(8, Math.round(((mult || 1) - 1) * 2))); ping(hz, 0, 0.16, 0.05); ping(hz * 1.5, 0.05, 0.2, 0.035); };   // points: higher as the multiplier climbs
    a.lost = function () { if (!a.nodes) return; ping(330, 0, 0.3, 0.07, "triangle"); ping(247, 0.12, 0.4, 0.07, "triangle"); };
    a.crash = () => { burst(900, 0.7, 0.9, "lowpass"); burst(3000, 0.4, 0.35, "bandpass"); };
    a.chime = function () {
      if (!a.nodes) return;
      const ctx = a.ctx, t = ctx.currentTime;
      [660, 880].forEach((hz, i) => { const o = ctx.createOscillator(), g = ctx.createGain(); o.type = "sine"; o.frequency.value = hz; g.gain.setValueAtTime(0.0001, t + i * 0.16); g.gain.exponentialRampToValueAtTime(0.16, t + i * 0.16 + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.16 + 0.7); o.connect(g); g.connect(a.nodes.master); o.start(t + i * 0.16); o.stop(t + i * 0.16 + 0.8); });
    };
    a.setMuted = function (m) { a.muted = m; if (a.nodes) a.nodes.master.gain.setTargetAtTime(m ? 0 : LEVEL, a.ctx.currentTime, 0.05); };
    return a;
  }
  window.SkiAudio = { create };
})();
