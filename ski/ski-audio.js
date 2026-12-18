// public/ski/ski-audio.js — the ski game's sound, all synthesised (Web Audio, no files):
// wind that rises with speed, the hiss of an edge, snow chatter under the base, and one-shots
// for a landing, a wipeout and a lift. Starts on the first tap, because browsers require it.
(function () {
  "use strict";
  function create(muted) {
    const a = { ctx: null, muted: !!muted, nodes: null };
    function start() {
      if (a.ctx) { if (a.ctx.state === "suspended") a.ctx.resume(); return; }
      const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
      const ctx = a.ctx = new AC();
      const buf = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate), d = buf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      const master = ctx.createGain(); master.gain.value = a.muted ? 0 : 1; master.connect(ctx.destination);
      const voice = (type, freq, q) => {
        const src = ctx.createBufferSource(); src.buffer = buf; src.loop = true;
        const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q;
        const g = ctx.createGain(); g.gain.value = 0;
        src.connect(f); f.connect(g); g.connect(master); src.start(0, Math.random());
        return { f, g };
      };
      a.nodes = { master, buf, wind: voice("bandpass", 500, 0.7), edge: voice("highpass", 3200, 0.5), base: voice("lowpass", 260, 0.4) };
    }
    a.start = start;
    // every frame while riding; all zeros when paused or in a menu
    a.update = function (speed, spray, onSnow, groom, ice) {
      if (!a.nodes) return;
      const t = a.ctx.currentTime, n = a.nodes, v = Math.min(1, speed / 32);
      n.wind.g.gain.setTargetAtTime(0.02 + 0.55 * v * v, t, 0.12); n.wind.f.frequency.setTargetAtTime(380 + 1100 * v, t, 0.2);
      n.edge.g.gain.setTargetAtTime(onSnow ? 0.3 * spray + 0.22 * (ice || 0) * Math.min(1, speed / 12) : 0, t, 0.05); n.edge.f.frequency.setTargetAtTime(2400 + 2600 * groom - 900 * (ice || 0), t, 0.1);   // ice scrapes
      n.base.g.gain.setTargetAtTime(onSnow ? 0.32 * Math.min(1, speed / 14) * (0.6 + 0.4 * groom) : 0, t, 0.08); n.base.f.frequency.setTargetAtTime(160 + 260 * v, t, 0.2);
    };
    a.quiet = function () { if (!a.nodes) return; const t = a.ctx.currentTime; for (const k of ["wind", "edge", "base"]) a.nodes[k].g.gain.setTargetAtTime(0, t, 0.1); };
    function burst(freq, dur, gain, type) {
      if (!a.nodes) return;
      const ctx = a.ctx, t = ctx.currentTime, src = ctx.createBufferSource(); src.buffer = a.nodes.buf;
      const f = ctx.createBiquadFilter(); f.type = type || "lowpass"; f.frequency.setValueAtTime(freq, t); f.frequency.exponentialRampToValueAtTime(Math.max(40, freq * 0.25), t + dur);
      const g = ctx.createGain(); g.gain.setValueAtTime(gain, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      src.connect(f); f.connect(g); g.connect(a.nodes.master); src.start(t, Math.random()); src.stop(t + dur + 0.05);
    }
    a.land = (impact) => burst(500, 0.28, Math.min(0.9, 0.12 * impact), "lowpass");
    a.clunk = () => { burst(240, 0.22, 0.5, "lowpass"); burst(1400, 0.08, 0.12, "bandpass"); };     // a chair taking the weight, a bar coming down
    a.crash = () => { burst(900, 0.7, 0.9, "lowpass"); burst(3000, 0.4, 0.35, "bandpass"); };
    a.chime = function () {
      if (!a.nodes) return;
      const ctx = a.ctx, t = ctx.currentTime;
      [660, 880].forEach((hz, i) => { const o = ctx.createOscillator(), g = ctx.createGain(); o.type = "sine"; o.frequency.value = hz; g.gain.setValueAtTime(0.0001, t + i * 0.16); g.gain.exponentialRampToValueAtTime(0.16, t + i * 0.16 + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.16 + 0.7); o.connect(g); g.connect(a.nodes.master); o.start(t + i * 0.16); o.stop(t + i * 0.16 + 0.8); });
    };
    a.setMuted = function (m) { a.muted = m; if (a.nodes) a.nodes.master.gain.setTargetAtTime(m ? 0 : 1, a.ctx.currentTime, 0.05); };
    return a;
  }
  window.SkiAudio = { create };
})();
