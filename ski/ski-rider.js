// Vermont Freshies: the player's own figure, seen in the follow view and from above.
// The body is a rigged model (rider/rider.gltf: Quaternius's Universal Base Characters, CC0; see
// rider/README.txt). This file dresses it for the snow and stands it on the board or skis:
//   - the body's skin is split into head, jacket, trousers, mitts and boots; the clothed parts are
//     smoothed and pushed outward so they read as padded cloth, and each takes a colour;
//   - a hat, goggles and the wrap of a scarf are fixed to the head and neck bones;
//   - ride() is how a snowboarder holds themselves, worked out afresh each frame from the riding: how far
//     over the edge is, how hard the snow pushes back, the air, a grab, a fall. Each part chases what is
//     asked of it on its own spring, so the knees soak up a landing and the arms arrive after the body;
//   - pose() takes the same joints the game already blends for its poses (hips, shoulders, head,
//     knees, feet, elbows, hands, in the figure's own space: feet at the origin, facing -z) and turns
//     them into bone rotations: the spine leans from hips to shoulders, and each arm and leg is
//     solved so the hand or foot lands on its joint with the elbow or knee bent toward its own.
(function (root, factory) { root.SkiRider = factory(); })(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const SCALE = 0.95;                      // the model stands 1.81 m; the rider a little less
  const PUFF = [0, 0.03, 0.022, 0.022, 0.036, 0.032];      // how far each part's cloth stands off the body: skin, jacket, trousers, mitts, boots, the jacket's band
  const FINGERS = ["index", "middle", "ring", "pinky"];

  // The figure is built once for a page and handed to whoever asks next (each mountain loaded builds the
  // scene afresh; the rider is the same rider).
  const made = {};
  function create(T, url, onReady) {
    const have = made[url];
    if (have) { if (have.group.parent) have.group.parent.remove(have.group); if (onReady) { if (have.ready) Promise.resolve().then(() => onReady(have)); else have.waiting.push(onReady); } return have; }
    return made[url] = build1(T, url, onReady);
  }
  function build1(T, url, onReady) {
    const wrap = new T.Group(), inner = new T.Group(); wrap.add(inner); inner.rotation.y = Math.PI; inner.scale.setScalar(SCALE); wrap.visible = false;
    // cloth: lit point by point, so painted folds and seams catch the light, with the sky's light along its edges
    const FL = { uT: { value: 0 }, uFlap: { value: 0 } };      // the time, and how hard the air is working on the cloth
    const cloth = (color, skin) => { const m = new T.MeshPhongMaterial({ color, skinning: !!skin, shininess: 9, specular: 0x161616 });
      m.onBeforeCompile = (sh) => {
        sh.uniforms.uT = FL.uT; sh.uniforms.uFlap = FL.uFlap;
        if (skin) sh.vertexShader = "uniform float uT; uniform float uFlap; varying float vFl;\n" + sh.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>\n vFl = (sin(position.x * 13.0 + position.y * 9.0 + uT * 11.0) * sin(position.y * 11.0 - position.z * 15.0 - uT * 8.0) + 0.5 * sin(position.x * 31.0 + position.y * 23.0 + uT * 19.0)) * uFlap;\n transformed += objectNormal * vFl * 0.014;");
        sh.fragmentShader = (skin ? "varying float vFl;\n" : "") + sh.fragmentShader.replace("#include <aomap_fragment>", "float rimK = pow(1.0 - saturate(dot(normalize(vViewPosition), normal)), 2.6);\n vec3 wn = inverseTransformDirection(normal, viewMatrix);\n reflectedLight.indirectDiffuse *= 0.74 + 0.26 * wn.y;\n reflectedLight.indirectDiffuse += diffuseColor.rgb * rimK * vec3(0.5, 0.58, 0.78);\n" + (skin ? " reflectedLight.directDiffuse *= 1.0 + vFl * 0.22;\n" : "") + "#include <aomap_fragment>"); };
      return m; };
    const mats = {
      jacket: cloth(0xc4471c, true), pants: cloth(0x222a36, true), mitt: cloth(0x15171c, true), boot: cloth(0x1b1d22, true),
      skin: new T.MeshLambertMaterial({ color: 0xffffff, skinning: true }), band: cloth(0xede6cc, true), hem: cloth(0xc4471c), skirt: cloth(0xffffff), leg: cloth(0x222a36), cuff: cloth(0x181d26),
      teal: cloth(0x1a6b80), cream: cloth(0xede6cc), dark: cloth(0x15171c), lens: new T.MeshPhongMaterial({ color: 0xf2731a, shininess: 90, specular: 0xffffff }), pole: new T.MeshLambertMaterial({ color: 0x6b7078 }),
    };
    const R = { group: wrap, ready: false, mats, setColors(j, p, look) { R.cols = [j, p]; mats.leg.color.setHex(p); if (look) R.look = look; if (R.paint) R.paint(j, p, look); else { mats.hem.color.setHex(j); mats.jacket.color.setHex(j); mats.pants.color.setHex(p); } }, pose() {}, ride() {}, neck: () => null, waiting: onReady ? [onReady] : [], info: () => ({ ready: R.ready }) };
    if (!T.GLTFLoader) return R;
    new T.GLTFLoader().load(url, (gltf) => { try { build(gltf); R.ready = true; for (const f of R.waiting.splice(0)) f(R); } catch (e) { console.warn("SkiRider: " + e.message); } }, undefined, () => {});

    const B = {}, rest = {}, W = {};
    const Y = new T.Vector3(0, 1, 0), v1 = new T.Vector3(), v2 = new T.Vector3(), v3 = new T.Vector3(), v4 = new T.Vector3(), q1 = new T.Quaternion(), q2 = new T.Quaternion(), qS = new T.Quaternion(), qN = new T.Quaternion(), qI = new T.Quaternion();
    const poles = [];

    function build(gltf) {
      const scene = gltf.scene; scene.updateMatrixWorld(true);
      let body = null; scene.traverse(o => { if (o.isSkinnedMesh && !body) body = o; });
      if (!body) throw new Error("no skinned mesh");
      for (const b of body.skeleton.bones) {
        B[b.name] = b;
        rest[b.name] = { wq: b.getWorldQuaternion(new T.Quaternion()), wp: b.getWorldPosition(new T.Vector3()), lq: b.quaternion.clone(), lp: b.position.clone(), inv: new T.Matrix4().copy(b.matrixWorld).invert() };
        W[b.name] = { q: new T.Quaternion(), p: new T.Vector3() };
      }
      W.root.q.copy(rest.root.wq); W.root.p.copy(rest.root.wp);
      dress(body);
      for (const s of ["l", "r"]) for (const f of FINGERS) for (const k of ["01", "02", "03"]) { const b = B[f + "_" + k + "_" + s]; if (b) b.rotateX(k === "01" ? 0.42 : 0.5); }      // the mitts hang half open, as a relaxed hand does
      inner.add(scene);
      for (const e of [-1, 1]) { const L = 1.12, m = new T.Mesh(new T.CylinderGeometry(0.011, 0.008, L, 6).translate(0, -L / 2, 0), mats.pole); m.frustumCulled = false; m.userData.dir = new T.Vector3(e * 0.08, -0.48, 1.01).normalize(); wrap.add(m); poles.push(m); }
      wrap.visible = true;
    }

    // ---- the clothes
    function dress(body) {
      const geo = body.geometry, pos = geo.attributes.position, si = geo.attributes.skinIndex, sw = geo.attributes.skinWeight, idx = geo.index.array, n = pos.count, bones = body.skeleton.bones;
      const hem = rest.thigh_l.wp.y - 0.1;
      const cls = new Uint8Array(n), dom = new Int16Array(n);
      for (let i = 0; i < n; i++) {
        let best = 0, bw = -1; for (let k = 0; k < 4; k++) { const w = sw.array[i * 4 + k]; if (w > bw) { bw = w; best = si.array[i * 4 + k]; } }
        const name = bones[best].name, y = pos.getY(i); dom[i] = best;
        cls[i] = /^(Head|neck)/.test(name) ? 0 : /^(hand|index|middle|ring|pinky|thumb)/.test(name) ? 3 : /^(foot|ball)/.test(name) ? 4 : /^(calf|thigh)/.test(name) ? 2 : /^pelvis/.test(name) ? (y > hem ? 1 : 2) : 1;
      }
      // points that share a place are one point of the surface (the model splits them along its texture seams)
      const key = new Map(), wid = new Int32Array(n); let nw = 0;
      for (let i = 0; i < n; i++) { const k = Math.round(pos.getX(i) * 2e4) + "," + Math.round(pos.getY(i) * 2e4) + "," + Math.round(pos.getZ(i) * 2e4); let w = key.get(k); if (w === undefined) { w = nw++; key.set(k, w); } wid[i] = w; }
      const P = new Float32Array(nw * 3), C = new Uint8Array(nw), D = new Int16Array(nw).fill(-1), nb = Array.from({ length: nw }, () => new Set());
      for (let i = 0; i < n; i++) { const w = wid[i]; P[3 * w] = pos.getX(i); P[3 * w + 1] = pos.getY(i); P[3 * w + 2] = pos.getZ(i); C[w] = Math.max(C[w], cls[i]); if (D[w] < 0) D[w] = dom[i]; }
      for (let t = 0; t < idx.length; t += 3) { const a = wid[idx[t]], b = wid[idx[t + 1]], c = wid[idx[t + 2]]; nb[a].add(b).add(c); nb[b].add(a).add(c); nb[c].add(a).add(b); }
      const Q = new Float32Array(nw * 3);
      const smooth = (times) => { for (let it = 0; it < times; it++) {
        for (let w = 0; w < nw; w++) {
          if (C[w] !== 1 && C[w] !== 2 && C[w] !== 5) { Q[3 * w] = P[3 * w]; Q[3 * w + 1] = P[3 * w + 1]; Q[3 * w + 2] = P[3 * w + 2]; continue; }
          let x = 0, y = 0, z = 0, m = 0; for (const o of nb[w]) { x += P[3 * o]; y += P[3 * o + 1]; z += P[3 * o + 2]; m++; }
          Q[3 * w] = P[3 * w] * 0.5 + x / m * 0.5; Q[3 * w + 1] = P[3 * w + 1] * 0.5 + y / m * 0.5; Q[3 * w + 2] = P[3 * w + 2] * 0.5 + z / m * 0.5;
        }
        P.set(Q);
      } };
      smooth(10);                                      // muscle and bone smoothed away under the cloth
      // Loose clothes: the cloth is held off the limb it covers, so sleeves and trouser legs are tubes and
      // not the arm and leg inside them, and the jacket hangs straight from the chest to its hem.
      const TUBE = {}; for (const s of ["l", "r"]) { TUBE["thigh_" + s] = ["calf_" + s, 0.128, 0.116]; TUBE["calf_" + s] = ["foot_" + s, 0.116, 0.124]; TUBE["upperarm_" + s] = ["lowerarm_" + s, 0.092, 0.08]; TUBE["lowerarm_" + s] = ["hand_" + s, 0.08, 0.056]; }
      const chestY = rest.spine_03.wp.y, torso = (w) => C[w] === 1 && /^(spine|pelvis)/.test(bones[D[w]].name);
      const span = (y0, y1) => { let x = 0, a = 1e9, b = -1e9; for (let w = 0; w < nw; w++) if (torso(w) && P[3 * w + 1] > y0 && P[3 * w + 1] < y1) { x = Math.max(x, Math.abs(P[3 * w])); a = Math.min(a, P[3 * w + 2]); b = Math.max(b, P[3 * w + 2]); } return { x, z: (a + b) / 2, d: (b - a) / 2 }; };
      const ch = span(chestY - 0.06, chestY + 0.06), hp = span(hem - 0.02, hem + 0.08);
      const rxAt = (u) => ch.x * (1.2 - 0.2 * u), rzAt = (u) => Math.max(hp.d, ch.d) * 1.3 * (1 - u) + ch.d * 1.04 * u, zcAt = (u) => hp.z + (ch.z - hp.z) * u;
      for (let w = 0; w < nw; w++) {
        const name = bones[D[w]].name, x = P[3 * w], y = P[3 * w + 1], z = P[3 * w + 2];
        if (torso(w)) {
          const u = Math.max(0, Math.min(1, (y - hem) / (chestY - hem))), wt = 1 - Math.max(0, Math.min(1, (y - chestY - 0.02) / 0.1)), dx = x, dz = z - zcAt(u), r = Math.hypot(dx, dz) || 1e-6;
          const c = dx / r, s = dz / r, need = 1 / Math.sqrt(c * c / (rxAt(u) * rxAt(u)) + s * s / (rzAt(u) * rzAt(u)));
          if (r < need) { const k = (r + (need - r) * wt) / r; P[3 * w] = dx * k; P[3 * w + 2] = zcAt(u) + dz * k; }
        } else if ((C[w] === 1 || C[w] === 2) && TUBE[name]) {
          const tb = TUBE[name], a = rest[name].wp, b = rest[tb[0]].wp; v1.copy(b).sub(a); const L = v1.length(); v1.divideScalar(L);
          v2.set(x, y, z).sub(a); const t = Math.max(0, Math.min(1, v2.dot(v1) / L)); v3.copy(a).addScaledVector(v1, t * L); v2.set(x, y, z).sub(v3);
          const lower = /^(calf|lowerarm)/.test(name), gather = lower ? 0.085 * Math.sin(t * 21 + 1) * Math.min(1, t * 2.5) + 0.03 * Math.sin(Math.atan2(v2.x, v2.z) * 3 + t * 9) : 0.035 * Math.sin(t * 13 + 2);
          const r = v2.length() || 1e-6, need = (tb[1] + (tb[2] - tb[1]) * t) * (1 + gather);
          if (r < need) { v2.multiplyScalar(need / r); P[3 * w] = v3.x + v2.x; P[3 * w + 1] = v3.y + v2.y; P[3 * w + 2] = v3.z + v2.z; }
        }
      }
      smooth(2);
      const fix = (mesh, bone) => { mesh.applyMatrix4(rest[bone].inv); mesh.traverse(o => { o.frustumCulled = false; }); B[bone].add(mesh); return mesh; };
      const normals = () => {
        const N = new Float32Array(nw * 3);
        for (let t = 0; t < idx.length; t += 3) {
          const a = wid[idx[t]], b = wid[idx[t + 1]], c = wid[idx[t + 2]];
          v1.set(P[3 * b] - P[3 * a], P[3 * b + 1] - P[3 * a + 1], P[3 * b + 2] - P[3 * a + 2]); v2.set(P[3 * c] - P[3 * a], P[3 * c + 1] - P[3 * a + 1], P[3 * c + 2] - P[3 * a + 2]); v1.cross(v2);
          for (const w of [a, b, c]) { N[3 * w] += v1.x; N[3 * w + 1] += v1.y; N[3 * w + 2] += v1.z; }
        }
        for (let w = 0; w < nw; w++) { const l = Math.hypot(N[3 * w], N[3 * w + 1], N[3 * w + 2]) || 1; N[3 * w] /= l; N[3 * w + 1] /= l; N[3 * w + 2] /= l; }
        return N;
      };
      let N = normals();
      for (let w = 0; w < nw; w++) { const d = PUFF[C[w]]; P[3 * w] += N[3 * w] * d; P[3 * w + 1] += N[3 * w + 1] * d; P[3 * w + 2] += N[3 * w + 2] * d; }
      N = normals();
      const nor = geo.attributes.normal;
      for (let i = 0; i < n; i++) { const w = wid[i]; pos.setXYZ(i, P[3 * w], P[3 * w + 1], P[3 * w + 2]); if (C[w]) nor.setXYZ(i, N[3 * w], N[3 * w + 1], N[3 * w + 2]); }
      pos.needsUpdate = true; nor.needsUpdate = true;
      // The jacket and the trousers each carry a picture and a relief of their own: colour, seams, a zip,
      // pockets, the baffles of a padded jacket, the folds at elbow and knee. Each is laid round the body by
      // angle (the front's middle at one edge of the picture, the back's at the other, the same both sides)
      // and along it: the jacket's body on its picture's left half, its arms on the right.
      const uv = geo.attributes.uv, y0 = hem - 0.1, y1 = rest.neck_01.wp.y + 0.05, ang = (dx, dz) => Math.abs(Math.atan2(dx, dz)) / Math.PI;
      const alongOf = (w, a, b) => { v1.copy(b).sub(a); v2.set(P[3 * w], P[3 * w + 1], P[3 * w + 2]).sub(a); const t = v2.dot(v1) / v1.lengthSq(); v2.addScaledVector(v1, -t); return Math.max(0, Math.min(1, t)); };      // leaves v2 as the way out from the limb
      for (let i = 0; i < n; i++) { const w = wid[i], name = bones[D[w]].name;
        if (C[w] === 2) { const m = /^(thigh|calf)_(l|r)/.exec(name);
          if (!m) { uv.setXY(i, 0.5, 0.2); continue; }
          const t = alongOf(w, rest[name].wp, rest[(m[1] === "thigh" ? "calf_" : "foot_") + m[2]].wp); uv.setXY(i, 0.02 + 0.96 * ang(v2.x, v2.z), m[1] === "thigh" ? t * 0.5 : 0.5 + t * 0.5); continue; }
        if (C[w] !== 1) continue; const arm = /^(upperarm|lowerarm)_(l|r)/.exec(name);
        if (arm) { const lo = arm[1] === "lowerarm", t = alongOf(w, rest[name].wp, rest[(lo ? "hand_" : "lowerarm_") + arm[2]].wp), at = lo ? 0.5 + t * 0.5 : t * 0.5; uv.setXY(i, 0.51 + 0.48 * ang(v2.z, v2.y), 0.95 - 0.9 * at); }
        else { const yn = Math.max(0, Math.min(1, (P[3 * w + 1] - y0) / (y1 - y0))); uv.setXY(i, 0.01 + 0.48 * ang(P[3 * w], P[3 * w + 2] - zcAt(Math.max(0, Math.min(1, (P[3 * w + 1] - hem) / (chestY - hem))))), yn); } }
      uv.needsUpdate = true; R.band = [(chestY - 0.155 - y0) / (y1 - y0), (chestY - 0.085 - y0) / (y1 - y0)];
      const sheetOf = (w, h) => { const cv = document.createElement("canvas"); cv.width = w; cv.height = h; const t = new T.CanvasTexture(cv); t.flipY = false; t.anisotropy = 4; return { cv, t, g: cv.getContext("2d"), w, h }; };
      const JC = sheetOf(512, 512), JB = sheetOf(512, 512), PC = sheetOf(256, 512), PBm = sheetOf(256, 512);
      const css = (hex, k) => { k = k == null ? 1 : k; const c = (sft) => Math.max(0, Math.min(255, Math.round(((hex >> sft) & 255) * k))); return "rgb(" + c(16) + "," + c(8) + "," + c(0) + ")"; };
      let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      const grain = (S2, amt) => { const im = S2.g.getImageData(0, 0, S2.w, S2.h), d = im.data; seed = 7; for (let i = 0; i < d.length; i += 4) { const k = 1 + (rnd() - 0.5) * amt; d[i] *= k; d[i + 1] *= k; d[i + 2] *= k; } S2.g.putImageData(im, 0, 0); };
      // a soft line across a picture: a fold (dark in the picture, a groove in the relief)
      const fold = (S2, x0, x1, y, th, a, bow) => { const g = S2.g; g.save(); g.strokeStyle = "rgba(0,0,0," + a + ")"; g.lineWidth = th; g.lineCap = "round"; g.filter = "blur(" + Math.max(1, th * 0.5) + "px)"; g.beginPath(); g.moveTo(x0, y); g.quadraticCurveTo((x0 + x1) / 2, y + (bow || 0), x1, y); g.stroke(); g.restore(); };
      const FOLDS_J = [], FOLDS_P = []; seed = 11;
      for (let k = 0; k < 7; k++) FOLDS_J.push([20 + rnd() * 60, 150 + rnd() * 90, 512 * (0.2 + 0.035 * k + rnd() * 0.02), 5 + rnd() * 5, (rnd() - 0.5) * 16]);                 // across the waist
      for (let k = 0; k < 7; k++) FOLDS_J.push([262 + rnd() * 60, 420 + rnd() * 80, 512 * (0.95 - 0.9 * (0.42 + 0.03 * k)) + rnd() * 4, 4 + rnd() * 5, (rnd() - 0.5) * 14]);      // round the elbow
      for (let k = 0; k < 8; k++) FOLDS_P.push([10 + rnd() * 80, 150 + rnd() * 100, 512 * (0.4 + 0.025 * k) + rnd() * 5, 4 + rnd() * 6, (rnd() - 0.5) * 18]);                    // round the knee
      for (let k = 0; k < 5; k++) FOLDS_P.push([10 + rnd() * 60, 180 + rnd() * 70, 512 * (0.84 + 0.025 * k) + rnd() * 4, 5 + rnd() * 5, (rnd() - 0.5) * 12]);                     // gathered over the boot
      // long folds, where loose cloth hangs: each a dark line with a light one beside it, running the way the cloth falls
      const DRAPES = []; seed = 23;
      for (let k = 0; k < 7; k++) { const x0 = 30 + rnd() * 190, x1 = x0 + (rnd() - 0.5) * 70; DRAPES.push([x0, 512 * (0.78 - rnd() * 0.2), x1 + (rnd() - 0.5) * 40, 512 * 0.4, x1, 512 * (0.02 + rnd() * 0.1), 7 + rnd() * 8]); }       // down the body
      for (let k = 0; k < 3; k++) { const x0 = 256 + 30 + k * 75 + rnd() * 40; DRAPES.push([x0, 512 * (0.78 - rnd() * 0.2), x0 + (rnd() - 0.5) * 120, 512 * 0.5, x0 + (rnd() - 0.5) * 90, 512 * (0.18 + rnd() * 0.12), 12 + rnd() * 7, 0.5]); }      // down the sleeve
      const drape = (S2, d, a) => { const g = S2.g; a *= d[7] || 1; for (const [off, col, w] of [[0, "rgba(0,0,0," + a + ")", 1], [d[6] * 1.1, "rgba(255,255,255," + a * 0.55 + ")", 0.8]]) { g.save(); g.strokeStyle = col; g.lineWidth = d[6] * w; g.lineCap = "round"; g.filter = "blur(" + Math.round(d[6] * 0.6) + "px)"; g.beginPath(); g.moveTo(d[0] + off, d[1]); g.quadraticCurveTo(d[2] + off, d[3], d[4] + off, d[5]); g.stroke(); g.restore(); } };
      const LOOK0 = { style: "stripe", accent: 0xede6cc, hat: 0x1a6b80, trim: 0xede6cc };
      // look.style: "stripe" a band round the chest and arms; "block" the shoulders and upper arms in the second colour;
      // "anorak" a pullover with a short zip and a pouch pocket; "plain" one colour, its zips picked out
      R.paint = (j, p, look) => { look = R.look = look || R.look || LOOK0; mats.cuff.color.setStyle(css(p, 0.7)); mats.hem.color.setStyle(css(j, 0.8)); mats.teal.color.setHex(look.hat); mats.cream.color.setHex(look.trim);
        let g = JC.g; const A = css(look.accent), st = look.style, bandA = 512 * R.band[0], bandB = 512 * R.band[1], armBandA = 512 * (0.95 - 0.9 * 0.36), armBandB = 512 * (0.95 - 0.9 * 0.27), zipCol = st === "plain" ? A : "#14161a";
        g.fillStyle = css(j); g.fillRect(0, 0, 512, 512);
        if (st === "block") { g.fillStyle = A; g.fillRect(0, 512 * 0.6, 256, 512 * 0.4); g.fillRect(256, 512 * 0.52, 256, 512 * 0.48); g.fillStyle = css(look.accent, 0.6); g.fillRect(0, 512 * 0.6 - 4, 256, 4); g.fillRect(256, 512 * 0.52 - 4, 256, 4); }
        else if (st === "anorak") { g.fillStyle = A; g.fillRect(0, 512 * 0.84, 512, 512 * 0.16); g.fillRect(0, 512 * 0.14, 112, 512 * 0.2); g.fillStyle = css(look.accent, 0.62); g.fillRect(0, 512 * 0.34, 114, 3); g.fillRect(112, 512 * 0.14, 3, 512 * 0.2); }
        else if (st === "stripe") { g.fillStyle = A; g.fillRect(0, bandA, 256, bandB - bandA); g.fillRect(256, armBandA, 256, armBandB - armBandA); g.fillStyle = css(look.hat); g.fillRect(0, bandA - 7, 256, 5); g.fillRect(256, armBandA - 7, 256, 5); }
        g.fillStyle = "rgba(0,0,0,0.13)"; g.fillRect(256 * 0.42, 0, 256 * 0.16, 512 * 0.82); g.fillStyle = "rgba(0,0,0,0.2)"; g.fillRect(256 + 256 * 0.78, 0, 256 * 0.22, 512);      // a panel down each side; under the arm
        g.fillStyle = "rgba(0,0,0,0.28)"; g.fillRect(0, 0, 256, 12); g.fillRect(256, 0, 256, 512 * 0.06);                                                                        // the hem's and the cuffs' binding
        g.fillStyle = zipCol; g.fillRect(0, st === "anorak" ? 512 * 0.56 : 0, 5, 512); g.fillStyle = "rgba(0,0,0,0.3)"; g.fillRect(5, st === "anorak" ? 512 * 0.56 : 0, 14, 512); g.fillStyle = "rgba(255,255,255,0.12)"; g.fillRect(19, st === "anorak" ? 512 * 0.56 : 0, 2, 512);      // the zip under its storm flap
        g.strokeStyle = zipCol; g.lineWidth = 3;
        if (st !== "anorak") { g.beginPath(); g.moveTo(54, 512 * 0.17); g.lineTo(88, 512 * 0.31); g.stroke(); }                              // a hand pocket's zip
        g.beginPath(); g.moveTo(34, 512 * 0.7); g.lineTo(70, 512 * 0.7); g.stroke(); g.beginPath(); g.moveTo(256 + 30, 512 * 0.3); g.lineTo(256 + 62, 512 * 0.3); g.stroke();      // the chest pocket's, and the pass pocket on the sleeve
        { const gr = g.createLinearGradient(0, 0, 256, 0); gr.addColorStop(0, "rgba(255,255,255,0.05)"); gr.addColorStop(0.45, "rgba(0,0,0,0.17)"); gr.addColorStop(0.6, "rgba(0,0,0,0.17)"); gr.addColorStop(1, "rgba(0,0,0,0.05)"); g.fillStyle = gr; g.fillRect(0, 0, 256, 512); }      // the sides of the body fall away from the light
        { const gr = g.createLinearGradient(0, 0, 0, 512); gr.addColorStop(0, "rgba(0,0,0,0.2)"); gr.addColorStop(0.2, "rgba(0,0,0,0)"); gr.addColorStop(1, "rgba(0,0,0,0)"); g.fillStyle = gr; g.fillRect(0, 0, 256, 512); }                                                             // and it darkens into its hem
        for (const d of DRAPES) drape(JC, d, 0.22);
        for (const f of FOLDS_J.slice(7)) fold(JC, f[0], f[1], f[2], f[3], 0.2, f[4]);
        grain(JC, 0.06); JC.t.needsUpdate = true;
        g = PC.g; g.fillStyle = css(p); g.fillRect(0, 0, 256, 512); g.fillStyle = css(j); g.fillRect(0, 0, 256, 512 * 0.15);      // the jacket hangs over the top of each thigh
        g.fillStyle = css(p, 0.8); g.fillRect(0, 512 * 0.41, 256, 512 * 0.17); g.fillRect(256 * 0.8, 512 * 0.15, 256 * 0.2, 512);      // the knee's hard-wearing panel; the back of the leg
        g.fillStyle = css(p, 1.5); g.fillRect(124, 512 * 0.15, 4, 512);                                                              // the side seam
        g.strokeStyle = css(p, 0.55); g.lineWidth = 2.5; g.strokeRect(96, 512 * 0.2, 60, 512 * 0.14); g.beginPath(); g.moveTo(96, 512 * 0.245); g.lineTo(156, 512 * 0.245); g.stroke();      // a pocket on the thigh, and its flap
        g.beginPath(); g.moveTo(0, 512 * 0.41); g.lineTo(256, 512 * 0.41); g.moveTo(0, 512 * 0.58); g.lineTo(256, 512 * 0.58); g.stroke();
        g.fillStyle = css(p, 0.7); g.fillRect(0, 512 * 0.95, 256, 512 * 0.05);
        { const gr = g.createLinearGradient(0, 0, 256, 0); gr.addColorStop(0, "rgba(255,255,255,0.1)"); gr.addColorStop(0.3, "rgba(0,0,0,0)"); gr.addColorStop(0.75, "rgba(0,0,0,0.22)"); gr.addColorStop(1, "rgba(0,0,0,0.3)"); g.fillStyle = gr; g.fillRect(0, 512 * 0.15, 256, 512); }      // a crease of light down the front of the leg, shade behind
        for (const f of FOLDS_P) { fold(PC, f[0], f[1], f[2], f[3], 0.3, f[4]); fold(PC, f[0], f[1], f[2] - f[3] * 1.3, f[3] * 0.7, 0, f[4]); const gg = PC.g; gg.save(); gg.strokeStyle = "rgba(255,255,255,0.1)"; gg.lineWidth = f[3] * 0.8; gg.filter = "blur(3px)"; gg.beginPath(); gg.moveTo(f[0], f[2] - f[3] * 1.4); gg.quadraticCurveTo((f[0] + f[1]) / 2, f[2] - f[3] * 1.4 + f[4], f[1], f[2] - f[3] * 1.4); gg.stroke(); gg.restore(); }
        grain(PC, 0.08); PC.t.needsUpdate = true;
      };
      { let g = JB.g; g.fillStyle = "#808080"; g.fillRect(0, 0, 512, 512);                                    // the reliefs do not change with the colours
        g.fillStyle = "#b0b0b0"; g.fillRect(0, 0, 20, 512); g.fillStyle = "#4a4a4a"; g.fillRect(19, 0, 2, 512);
        for (const d of DRAPES) drape(JB, d, 0.6); for (const f of FOLDS_J.slice(7)) fold(JB, f[0], f[1], f[2], f[3], 0.5, f[4]); JB.t.needsUpdate = true;
        g = PBm.g; g.fillStyle = "#808080"; g.fillRect(0, 0, 256, 512); g.fillStyle = "#565656"; g.fillRect(122, 0, 2, 512); g.fillRect(0, 512 * 0.41, 256, 2); g.fillRect(0, 512 * 0.58, 256, 2); g.strokeStyle = "#565656"; g.lineWidth = 2; g.strokeRect(96, 512 * 0.2, 60, 512 * 0.14);
        for (const f of FOLDS_P) fold(PBm, f[0], f[1], f[2], f[3], 0.55, f[4]); PBm.t.needsUpdate = true; }
      mats.jacket.map = JC.t; mats.jacket.bumpMap = JB.t; mats.jacket.bumpScale = 0.034; mats.pants.map = PC.t; mats.pants.bumpMap = PBm.t; mats.pants.bumpScale = 0.022;
      R.paint(R.cols ? R.cols[0] : 0xc4471c, R.cols ? R.cols[1] : 0x222a36, R.look); mats.jacket.color.setHex(0xffffff); mats.pants.color.setHex(0xffffff);
      for (const s of ["l", "r"]) {                   // the mitts' cuffs, over the ends of the sleeves
        const a = rest["lowerarm_" + s].wp, b = rest["hand_" + s].wp, m = new T.Mesh(new T.CylinderGeometry(0.08, 0.087, 0.085, 16, 1), mats.dark), g = new T.Group();
        v1.copy(b).sub(a).normalize(); m.quaternion.setFromUnitVectors(Y, v1); m.position.copy(b).addScaledVector(v1, -0.012); g.add(m); fix(g, "lowerarm_" + s);
        const k = rest["calf_" + s].wp, f = rest["foot_" + s].wp, c2 = new T.Mesh(new T.CylinderGeometry(0.15, 0.143, 0.1, 18, 1), mats.cuff), g2 = new T.Group();      // and the trouser leg's end, over the boot
        v1.copy(f).sub(k).normalize(); c2.quaternion.setFromUnitVectors(Y, v1); c2.position.copy(f).addScaledVector(v1, -0.03); g2.add(c2); fix(g2, "calf_" + s);
      }
      // one run of triangles for each part, each with its own colour
      const runs = [[], [], [], [], [], []];
      for (let t = 0; t < idx.length; t += 3) { const a = C[wid[idx[t]]], b = C[wid[idx[t + 1]]], c = C[wid[idx[t + 2]]], k = a === b || a === c ? a : b === c ? b : Math.max(a, b, c); runs[k].push(idx[t], idx[t + 1], idx[t + 2]); }
      const out = new (n > 65535 ? Uint32Array : Uint16Array)(idx.length); let o = 0; geo.clearGroups();
      runs.forEach((r, k) => { out.set(r, o); geo.addGroup(o, r.length, k); o += r.length; });
      geo.setIndex(new T.BufferAttribute(out, 1));
      const old = body.material; mats.skin.map = old && old.map || null;
      if (mats.skin.map) mats.skin.map.encoding = T.LinearEncoding;      // the game's colours are plain numbers, shown as they are; so is this
      body.material = [mats.skin, mats.jacket, mats.pants, mats.mitt, mats.boot, mats.band]; body.frustumCulled = false;

      // ---- what is worn on the head and round the neck, measured off the head itself
      let top = -1e9, hw = 0, z0 = 1e9, z1 = -1e9; const neckY = rest.Head.wp.y;
      for (let w = 0; w < nw; w++) if (C[w] === 0 && P[3 * w + 1] > neckY + 0.03) { top = Math.max(top, P[3 * w + 1]); hw = Math.max(hw, Math.abs(P[3 * w])); z0 = Math.min(z0, P[3 * w + 2]); z1 = Math.max(z1, P[3 * w + 2]); }
      const zc = (z0 + z1) / 2 - 0.008, zr = (z1 - z0) / 2, eyeY = top - 0.118, brim = eyeY + 0.04;
      const part = (geom, mat, x, y, z, sx, sy, sz, bone) => { const m = new T.Mesh(geom, mat); m.scale.set(sx, sy, sz); m.position.set(x, y, z); m.updateMatrix(); const g = new T.Group(); g.add(m); return fix(g, bone || "Head"); };
      part(new T.SphereGeometry(1, 24, 12, 0, Math.PI * 2, 0, Math.PI * 0.5), mats.teal, 0, brim, zc, hw * 1.1, top - brim + 0.035, zr * 1.1);          // the hat
      part(new T.CylinderGeometry(1, 1, 1, 24, 1, true), mats.cream, 0, brim + 0.012, zc, hw * 1.13, 0.05, zr * 1.13);                               // its turned-up band
      part(new T.SphereGeometry(1, 12, 9), mats.cream, 0, top + 0.055, zc, 0.042, 0.042, 0.042);                                                        // and bobble
      part(new T.CylinderGeometry(1, 1, 1, 24, 1, true), mats.dark, 0, eyeY, zc, hw * 1.05, 0.03, zr * 1.06);                                         // the goggles' strap
      part(new T.SphereGeometry(1, 18, 10), mats.dark, 0, eyeY, z1 - 0.05, hw * 0.86, 0.046, 0.05);                                                     // their frame
      part(new T.SphereGeometry(1, 18, 10), mats.lens, 0, eyeY, z1 - 0.03, hw * 0.78, 0.036, 0.05);                                                      // and lens
      const nk = rest.neck_01.wp; part(new T.CylinderGeometry(1, 1.12, 1, 18, 1), mats.teal, nk.x, nk.y + 0.045, nk.z + 0.005, 0.082, 0.1, 0.088, "neck_01");      // the scarf, wrapped
      // the jacket's hem: a band round the hips where jacket meets trousers, a little wider at its foot
      let wx = 0, wz0 = 1e9, wz1 = -1e9; for (let w = 0; w < nw; w++) if ((C[w] === 1 || C[w] === 2) && Math.abs(P[3 * w + 1] - hem - 0.03) < 0.07 && Math.abs(P[3 * w]) < 0.34) { wx = Math.max(wx, Math.abs(P[3 * w])); wz0 = Math.min(wz0, P[3 * w + 2]); wz1 = Math.max(wz1, P[3 * w + 2]); }
      { // The jacket below the waist: three rings of cloth hung from the hips. The top ring is fixed; the lower two are
        // laid out afresh every frame (R.hang), blown back by the air, rippling, swung by the body, lifted where the thighs come up.
        const N = 32, K = 4, top = hem + 0.17, bot = hem - 0.09, cz = (wz0 + wz1) / 2, rx = wx + 0.01, rz = (wz1 - wz0) / 2 + 0.01, pos = new Float32Array(N * K * 3), uvs = new Float32Array(N * K * 2), idx = [];
        const uT = Math.max(0, Math.min(1, (top - hem) / (chestY - hem))), tx = rxAt(uT) + PUFF[1] - 0.004, tz = rzAt(uT) + PUFF[1] - 0.004, tc = zcAt(uT), y0 = hem - 0.1, y1 = rest.neck_01.wp.y + 0.05;
        for (let k = 0; k < K; k++) for (let i = 0; i < N; i++) { const th = i / N * Math.PI * 2, a = Math.abs(Math.atan2(Math.cos(th), Math.sin(th))) / Math.PI, v = k / (K - 1); uvs[(k * N + i) * 2] = 0.01 + 0.48 * a; uvs[(k * N + i) * 2 + 1] = Math.max(0.004, (top + (bot - top) * v - y0) / (y1 - y0)); }
        for (let k = 0; k < K - 1; k++) for (let i = 0; i < N; i++) { const a = k * N + i, b = k * N + (i + 1) % N; idx.push(a, a + N, b, b, a + N, b + N); }
        const sg = new T.BufferGeometry(); sg.setAttribute("position", new T.BufferAttribute(pos, 3).setUsage(T.DynamicDrawUsage)); sg.setAttribute("uv", new T.BufferAttribute(uvs, 2)); sg.setIndex(idx);
        mats.skirt.map = mats.jacket.map; mats.skirt.bumpMap = mats.jacket.bumpMap; mats.skirt.bumpScale = mats.jacket.bumpScale; mats.skirt.side = T.DoubleSide;
        const sm = new T.Mesh(sg, mats.skirt), grp = new T.Group(); grp.add(sm); fix(grp, "pelvis");
        // m: wind (x, z, in the body's own axes), flap 0..1, crouch 0..1, swing sideways and fore-aft, time
        R.hang = (m) => { for (let k = 0; k < K; k++) { const v = k / (K - 1), ax = tx + (rx * 1.2 - tx) * v, az = tz + (rz * 1.2 - tz) * v, czk = tc + (cz - tc) * v;
            for (let i = 0; i < N; i++) { const th = i / N * Math.PI * 2, c = Math.cos(th), sn = Math.sin(th), front = Math.max(0, sn), o = (k * N + i) * 3;
              const rip = 1 + v * m.flap * (0.05 * Math.sin(th * 3 + m.t * 9) + 0.03 * Math.sin(th * 5 - m.t * 14)) + v * 0.02 * Math.sin(th * 4 + 1.3);
              pos[o] = c * ax * rip + v * v * (m.wx * 0.09 + m.sx * 0.05);
              pos[o + 1] = top + (bot - top) * v + v * front * m.crouch * 0.13 + v * 0.012 * Math.sin(th * 4 + m.t * 7) * m.flap + v * Math.max(0, m.lift) * 0.05;
              pos[o + 2] = czk + sn * az * rip * (1 + 0.45 * v * front * m.crouch) + v * v * (m.wz * 0.09 + m.sz * 0.05); } }
          sg.attributes.position.needsUpdate = true; sg.computeVertexNormals(); };
        R.hang({ wx: 0, wz: 0, flap: 0, crouch: 0.3, sx: 0, sz: 0, t: 0, lift: 0 }); sm.frustumCulled = false; }
      let bz = 1e9; for (let w = 0; w < nw; w++) if (C[w] === 1 && Math.abs(P[3 * w]) < 0.08 && P[3 * w + 1] > nk.y - 0.1 && P[3 * w + 1] < nk.y) bz = Math.min(bz, P[3 * w + 2]);
      if (bz < 1e8) part(new T.SphereGeometry(1, 16, 10), mats.hem, 0, nk.y - 0.02, bz + 0.03, 0.125, 0.085, 0.07, "spine_03");      // the hood, lying on the back
      R.headTop = top; R.neckY = nk.y;
    }

    // ---- standing it up
    const tgt = (p, out) => out.set(-p[0] / SCALE, p[1] / SCALE, -p[2] / SCALE);      // a joint of the figure, in the skeleton's own space
    function setBone(name, parent, wq) { const b = B[name], w = W[name], pw = W[parent]; w.q.copy(wq); b.quaternion.copy(pw.q).invert().multiply(wq); w.p.copy(rest[name].lp).applyQuaternion(pw.q).add(pw.p); }
    function carry(name, parent) { const w = W[name], pw = W[parent]; w.q.copy(pw.q).multiply(rest[name].lq); w.p.copy(rest[name].lp).applyQuaternion(pw.q).add(pw.p); }      // a bone left as it was made
    const dq = new T.Quaternion(), wq = new T.Quaternion(), mid = new T.Vector3(), end = new T.Vector3(), pole = new T.Vector3();
    // two bones from a (already placed) to the target, bent toward the pole; the third bone keeps the second's turn
    function limb(up, lo, tip, parent, target, poleAt) {
      carryPos(up, parent);
      const a = W[up].p, l1 = rest[lo].lp.length(), l2 = rest[tip].lp.length();
      end.copy(target).sub(a); let d = end.length(); const reach = (l1 + l2) * 0.998; if (d > reach) { end.multiplyScalar(reach / d); d = reach; } if (d < 0.05) { end.set(0, -0.05, 0); d = 0.05; }
      const along = (l1 * l1 - l2 * l2 + d * d) / (2 * d), h = Math.sqrt(Math.max(0, l1 * l1 - along * along));
      v1.copy(end).divideScalar(d); pole.copy(poleAt).sub(a); pole.addScaledVector(v1, -pole.dot(v1)); if (pole.lengthSq() < 1e-6) pole.set(0, 0, 1); pole.normalize();
      mid.copy(v1).multiplyScalar(along).addScaledVector(pole, h);                      // the elbow or knee, from a
      v2.copy(rest[lo].wp).sub(rest[up].wp).normalize(); v3.copy(mid).normalize(); dq.setFromUnitVectors(v2, v3); wq.copy(dq).multiply(rest[up].wq); setBone(up, parent, wq);
      v2.copy(rest[tip].wp).sub(rest[lo].wp).normalize(); v3.copy(end).sub(mid).normalize(); dq.setFromUnitVectors(v2, v3); wq.copy(dq).multiply(rest[lo].wq); setBone(lo, up, wq);
      return dq;
    }
    function carryPos(name, parent) { const pw = W[parent]; W[name].p.copy(rest[name].lp).applyQuaternion(pw.q).add(pw.p); }
    const hipT = new T.Vector3(), shT = new T.Vector3(), hdT = new T.Vector3(), tA = new T.Vector3(), tB = new T.Vector3(), qY = new T.Quaternion(), qX = new T.Quaternion(), XA = new T.Vector3(1, 0, 0), ZA = new T.Vector3(0, 0, 1);
    const FOOT = { l: "foot_l", r: "foot_r" };
    // P: hip, sh, head; knee, foot, elbow, hand as [left, right]; turn swings the whole figure; yawP, yawC and
    // yawH turn the hips, the chest and the head about the body's own height; toe is how far each foot is turned out
    function solve(P) {
      wrap.rotation.y = P.turn || 0;
      tgt(P.hip, hipT); tgt(P.sh, shT); tgt(P.head, hdT);
      v1.copy(shT).sub(hipT).normalize(); qS.setFromUnitVectors(Y, v1); v1.copy(hdT).sub(shT).normalize(); qN.setFromUnitVectors(Y, v1);
      // curl rounds the back: the hips tucked under at its foot, the shoulders carried forward at its top
      const yp = P.yawP || 0, yc = P.yawC || 0, cu = P.curl || 0, tw = (k) => qY.setFromAxisAngle(Y, yp + (yc - yp) * k).multiply(qX.setFromAxisAngle(XA, cu * (k * 2 - 1)));
      // hips: the thighs' middle sits on the figure's hip joint
      q1.copy(qI).slerp(qS, 0.3).multiply(tw(0)).multiply(rest.pelvis.wq); W.pelvis.q.copy(q1);
      v2.copy(rest.thigh_l.lp).add(rest.thigh_r.lp).multiplyScalar(0.5).applyQuaternion(q1); W.pelvis.p.copy(hipT).sub(v2);
      B.pelvis.quaternion.copy(W.root.q).invert().multiply(q1); q2.copy(W.root.q).invert(); B.pelvis.position.copy(W.pelvis.p).sub(W.root.p).applyQuaternion(q2);
      q1.copy(qI).slerp(qS, 0.55).multiply(tw(0.35)).multiply(rest.spine_01.wq); setBone("spine_01", "pelvis", q1);
      q1.copy(qI).slerp(qS, 0.8).multiply(tw(0.7)).multiply(rest.spine_02.wq); setBone("spine_02", "spine_01", q1);
      q1.copy(qS).multiply(tw(1)).multiply(rest.spine_03.wq); setBone("spine_03", "spine_02", q1);
      q1.copy(qS).slerp(qN, 0.5).multiply(tw(1)).multiply(rest.neck_01.wq); setBone("neck_01", "spine_03", q1);
      q2.setFromAxisAngle(XA, P.levX || 0).multiply(qX.setFromAxisAngle(ZA, P.levZ || 0)).multiply(qX.setFromAxisAngle(Y, P.yawH || 0));                // the head looks where the rider is going, not where the chest faces, and stays level while the body tips
      q1.copy(qI).slerp(qN, 0.3).premultiply(q2).multiply(rest.Head.wq); setBone("Head", "neck_01", q1);
      for (const s of ["l", "r"]) {
        const i = s === "l" ? 0 : 1;
        q1.copy(W.spine_03.q).multiply(rest["clavicle_" + s].lq).premultiply(qX.setFromAxisAngle(ZA, (i ? 1 : -1) * (P.drop == null ? 0 : P.drop))); setBone("clavicle_" + s, "spine_03", q1);      // the shoulders hang, they are not held up
        tgt(P.hand[i], tA); tgt(P.elbow[i], tB);
        const d = limb("upperarm_" + s, "lowerarm_" + s, "hand_" + s, "clavicle_" + s, tA, tB); q1.copy(d).multiply(rest["hand_" + s].wq); setBone("hand_" + s, "lowerarm_" + s, q1);
        tgt(P.foot[i], tA); tA.y += rest[FOOT[s]].wp.y + 0.03; tgt(P.knee[i], tB);
        limb("thigh_" + s, "calf_" + s, "foot_" + s, "pelvis", tA, tB);
        q1.setFromAxisAngle(Y, P.toe ? P.toe[i] : 0).multiply(rest["foot_" + s].wq); setBone("foot_" + s, "calf_" + s, q1);
        const p = poles[i]; p.visible = P.kit === "ski"; if (p.visible) { p.position.set(P.hand[i][0], P.hand[i][1], P.hand[i][2]); p.quaternion.setFromUnitVectors(v4.set(0, -1, 0), P.pole ? v3.set(P.pole[i][0], P.pole[i][1], P.pole[i][2]).normalize() : p.userData.dir); }
      }
    }
    // the older way in, still used on skis: joints with the knee and foot given once and mirrored
    const PJ = { hip: null, sh: null, head: null, knee: [[0, 0, 0], [0, 0, 0]], foot: [[0, 0, 0], [0, 0, 0]], elbow: null, hand: null, turn: 0, yawP: 0, yawC: 0, yawH: 0, toe: null, kit: "" };
    R.pose = function (J, turn, kit) {
      if (!R.ready) return;
      PJ.hip = J.hip; PJ.sh = J.sh; PJ.head = J.head; PJ.elbow = J.elbow; PJ.hand = J.hand; PJ.turn = turn || 0; PJ.kit = kit; PJ.yawP = PJ.yawC = 0; PJ.toe = null;
      PJ.yawH = Math.max(-1.05, Math.min(1.05, -(turn || 0) * 0.85));
      for (const i of [0, 1]) { const e = i ? 1 : -1; PJ.knee[i][0] = e * J.knee[0]; PJ.knee[i][1] = J.knee[1]; PJ.knee[i][2] = J.knee[2]; PJ.foot[i][0] = e * J.foot[0]; PJ.foot[i][1] = J.foot[1]; PJ.foot[i][2] = J.foot[2]; }
      solve(PJ);
    };

    // ---- riding a board. The figure stands across the board (its left foot leads; x runs nose (-) to
    // tail (+), z from toes (-) to heels (+)), and everything it does is a matter of degree:
    //   e   the edge, -1 heels .. +1 toes        c   how far it is folded down, 0 standing .. 1 squatting
    //   w   the shoulders' turn into the curve   g   a hand on the board, in the air
    // Each chases what the riding asks for on a spring. The hands have springs of their own and arrive late.
    const cl = (x, a, b) => x < a ? a : x > b ? b : x, lp = (a, b, k) => a + (b - a) * k;
    const S = { e: 0, de: 0, c: 0.4, dc: 0, w: 0, dw: 0, g: 0, a: 0, f: 0, df: 0, air: false, vy: 0, ay: 0, sp: 0, dsp: 0, t: 0, on: false, hand: [[0, 0, 0], [0, 0, 0]], dh: [[0, 0, 0], [0, 0, 0]] };
    const PB = { hip: [0, 0, 0], sh: [0, 0, 0], head: [0, 0, 0], knee: [[0, 0, 0], [0, 0, 0]], foot: [[-0.25, 0.03, 0], [0.25, 0.03, 0]], elbow: [[0, 0, 0], [0, 0, 0]], hand: [[0, 0, 0], [0, 0, 0]], turn: -Math.PI / 2, yawP: 0, yawC: 0, yawH: 0, toe: [0.26, -0.16], kit: "board" };
    const want = [[0, 0, 0], [0, 0, 0]];
    R.state = S; const HG = { wx: 0, wz: 0, flap: 0, crouch: 0, sx: 0, sz: 0, t: 0, lift: 0 };
    // r: lean, speed, air, airT, tuck, crash, vy, impact, high (metres off the snow), trick
    R.ride = function (r, dt) {
      if (!R.ready) return;
      dt = dt > 0 ? Math.min(dt, 0.05) : 0; S.t += dt;
      const t = S.t, air = !!r.air, crash = !!r.crash, sp = Math.min(1, (r.speed || 0) / 12), tuck = r.tuck || 0, lean = air || crash ? 0 : cl(r.lean || 0, -1, 1);
      if (!S.on) { S.on = true; S.e = lean; S.vy = r.vy || 0; S.air = air; S.sp = r.speed || 0; }
      const k1 = (rate) => 1 - Math.exp(-dt * rate);
      // the edge, and the shoulders that lead it
      S.de += ((lean - S.e) * 85 - S.de * 10.5) * dt; S.e = cl(S.e + S.de * dt, -1.2, 1.2);
      const wWant = cl(lean * 0.75 + S.de * 0.16, -1.2, 1.2); S.dw += ((wWant - S.w) * 60 - S.dw * 9) * dt; S.w += S.dw * dt;
      // what the snow does underfoot: a rise is soaked up, a drop reached for
      const ay = dt > 0 ? cl(((r.vy || 0) - S.vy) / dt, -40, 40) : 0; S.vy = r.vy || 0; S.ay += ((air ? 0 : ay) - S.ay) * k1(10);
      const acc = dt > 0 ? cl(((r.speed || 0) - S.sp) / dt, -12, 12) : 0; S.sp = r.speed || 0; S.dsp += (acc - S.dsp) * k1(5);
      if (S.air && !air) S.dc += 2.6 + Math.min(8, r.impact || 0) * 0.45;          // landing: the knees give
      if (!S.air && air) S.dc -= 2.8;                                               // leaving the snow: the legs push off first
      S.air = air;
      const grab = air && !crash && (r.airT || 0) > 0.32 && ((r.high || 0) > 0.9 || (r.trick && r.trick.on)) ? 1 : 0;
      S.g += (grab - S.g) * k1(grab ? 7 : 12); S.a += ((air && !crash ? 1 : 0) - S.a) * k1(9);
      const e = S.e, o = Math.max(0, e), h = Math.max(0, -e), g = S.g;
      FL.uT.value = t; FL.uFlap.value = Math.min(1.3, (r.speed || 0) / 14) * (air ? 1.25 : 1);
      if (R.hang) { const fl = FL.uFlap.value, ski = r.kit === "ski"; HG.wx = ski ? 0 : -fl; HG.wz = ski ? -fl : 0; HG.flap = fl; HG.crouch = cl((S.c - 0.25) * 1.2, 0, 1); HG.sx = ski ? cl(-S.de * 0.5, -1, 1) : 0; HG.sz = ski ? 0 : cl(-S.de * 0.5, -1, 1); HG.t = t; HG.lift = cl(S.dc * 0.6, -1, 1) + (air ? 0.6 : 0); R.hang(HG); }
      const cWant = crash ? 0.6 : air ? 0.5 + 0.55 * g : 0.33 - 0.15 * (1 - Math.min(1, (r.speed || 0) / 3)) - 0.2 * Math.min(1, Math.abs(S.de) * 0.4) * (1 - tuck) + 0.1 * Math.abs(lean) * sp + (r.kit === "ski" ? 0.2 * Math.abs(lean) + 0.12 * tuck : 0.11 * Math.max(0, -lean) - 0.1 * Math.max(0, lean)) + 0.4 * tuck + 0.06 * sp + cl(S.ay * 0.014, -0.16, 0.3) * (1 - Math.min(1, Math.abs(r.soak || 0) * 8)) + 0.03 * Math.sin(t * 5.3) * sp + 0.02 * Math.sin(t * 1.7);
      S.dc += ((cWant - S.c) * 130 - S.dc * 13) * dt; S.c = cl(S.c + S.dc * dt, 0, 1.12);
      const c = S.c, f = cl(-S.dsp * 0.05, -0.5, 0.5) + 0.25 * Math.sin(t * 0.9) * sp * 0.3;      // the weight, toward the nose (+) or tail
      if (r.kit === "ski") return rideSki(r, dt, t, sp, tuck, f, crash, lean);
      // hips, and the line of the back
      const soak = cl(r.soak || 0, -0.34, 0.36);      // the snow under the feet, above (+) or below its own smoothed height: the legs take it up
      const hip = PB.hip; hip[0] = -0.03 - 0.07 * f - 0.12 * cl(S.de * S.e * 1.5, -1, 1) + 0.012 * Math.sin(t * 2.3) * sp; hip[1] = Math.max(0.36, lp(0.9, 0.44, Math.min(1, c)) - Math.max(0, c - 1) * 0.3 - soak); hip[2] = 0.03 + 0.08 * c + 0.08 * h - 0.2 * o;      // heels: the seat goes back a little; toes: the hips press forward over the edge and the legs lengthen
      const pitch = 0.16 + 0.52 * c + 0.26 * h - 0.42 * o + 0.3 * g + 0.2 * tuck, side = 0.05 + 0.12 * f + 0.1 * g;
      const dx = -Math.sin(side), dz = -Math.sin(pitch), dy = Math.sqrt(Math.max(0.05, 1 - dx * dx - dz * dz));
      const sh = PB.sh; sh[0] = hip[0] + dx * 0.47; sh[1] = hip[1] + dy * 0.47; sh[2] = hip[2] + dz * 0.47;
      const hd = PB.head; hd[0] = sh[0] + dx * 0.08; hd[1] = sh[1] + 0.2; hd[2] = sh[2] + dz * 0.07;
      PB.curl = 0.15 + 0.12 * c - 0.16 * o; PB.drop = 0.13; PB.levX = -0.24 * e; PB.levZ = 0;
      PB.yawP = 0.2 - 0.22 * S.w; PB.yawC = 0.48 - 0.5 * S.w + 0.25 * g; PB.yawH = cl(1.22 - 0.3 * e - 0.25 * g, PB.yawC - 0.2, PB.yawC + 1.05);
      // knees: over the toes, further on a toe edge; the back knee tucks in toward the front
      for (const i of [0, 1]) { const ft = PB.foot[i], kn = PB.knee[i]; kn[0] = ft[0] + (i ? -0.07 - 0.05 * c : -0.1) + 0.06 * S.w * (i ? 0.6 : 1); kn[1] = 0.5; kn[2] = -0.5 + 0.1 * o + 0.12 * h; }      // the front knee steers
      // hands: where the riding wants them
      const L = want[0], Rr = want[1], fl = crash ? 1 : 0;
      // arms low and loose: the front hand rides ahead of the front hip, the back one by the back hip; they swing against the turn
      L[0] = sh[0] - 0.4 + 0.05 * o - 0.03 * h; L[1] = sh[1] - 0.36 - 0.1 * o + 0.06 * h + 0.3 * S.a * (1 - g) + 0.3 * g; L[2] = sh[2] - 0.17 - 0.18 * o - 0.03 * h + 0.14 * g - 0.07 * S.w;
      Rr[0] = sh[0] + 0.33 + 0.03 * h; Rr[1] = sh[1] - 0.4 + 0.2 * o + 0.1 * h + 0.32 * S.a * (1 - g); Rr[2] = sh[2] - 0.0 + 0.1 * o - 0.08 * h + 0.07 * S.w;
      if (tuck) { const k = Math.min(1, tuck) * (1 - S.a); L[0] = lp(L[0], sh[0] - 0.2, k); L[1] = lp(L[1], sh[1] - 0.32, k); L[2] = lp(L[2], sh[2] - 0.3, k); Rr[0] = lp(Rr[0], sh[0] + 0.2, k); Rr[1] = lp(Rr[1], sh[1] - 0.32, k); Rr[2] = lp(Rr[2], sh[2] - 0.3, k); }
      if (g > 0.01) { Rr[0] = lp(Rr[0], 0.03, g); Rr[1] = lp(Rr[1], 0.12, g); Rr[2] = lp(Rr[2], -0.17, g); }      // the back hand takes the toe edge between the feet
      for (const i of [0, 1]) {
        const w = want[i], hv = S.hand[i], hd2 = S.dh[i], sw = sp * (1 - g);
        w[0] += 0.035 * Math.sin(t * 2.1 + i * 2.4) * sw; w[1] += 0.04 * Math.sin(t * 2.7 + i * 1.9) * sw - cl(S.ay * 0.006, -0.12, 0.12) - cl(S.dc * 0.05, -0.1, 0.1); w[2] += cl(S.de * 0.05, -0.14, 0.14) + 0.03 * Math.sin(t * 1.9 + i) * sw;
        if (fl) { w[0] += 0.12 * Math.sin(t * 9 + i * 2); w[1] += 0.3 * Math.sin(t * 11 + i * 2.6); w[2] += 0.3 * Math.cos(t * 8 + i); }
        const kk = i === 1 && g > 0.3 ? 160 : 36, dd = i === 1 && g > 0.3 ? 20 : 8.6;
        for (let a = 0; a < 3; a++) { if (hv[a] === 0 && hd2[a] === 0 && S.t <= dt + 1e-9) hv[a] = w[a]; hd2[a] += ((w[a] - hv[a]) * kk - hd2[a] * dd) * dt; hv[a] += hd2[a] * dt; PB.hand[i][a] = hv[a]; }
        const e2 = PB.elbow[i], sx = sh[0] + (i ? 0.19 : -0.19);
        e2[0] = (sx + hv[0]) / 2 + (i ? 0.1 : -0.1); e2[1] = (sh[1] + hv[1]) / 2 - 0.2 + 0.16 * g * i; e2[2] = (sh[2] + hv[2]) / 2 + 0.22;
      }
      solve(PB);
    };
    // ---- on skis. The figure faces down the hill (x to its right); e is the turn, + to the right. The hips
    // go to the inside of a turn and the shoulders stay over the outside ski, facing down the hill; the
    // inside hand drops, and at each change of edge the new inside pole reaches forward and is planted.
    const PS = { hip: [0, 0, 0], sh: [0, 0, 0], head: [0, 0, 0], knee: [[0, 0, 0], [0, 0, 0]], foot: [[-0.16, 0.02, 0], [0.16, 0.02, 0]], elbow: [[0, 0, 0], [0, 0, 0]], hand: [[0, 0, 0], [0, 0, 0]], pole: [[0, -1, 0], [0, -1, 0]], turn: 0, yawP: 0, yawC: 0, yawH: 0, toe: null, kit: "ski" };
    S.side = 0; S.plant = 0; S.plantSide = 0;
    function rideSki(r, dt, t, sp, tuck, f, crash, lean) {
      const e = S.e, c = S.c, g = S.g, ae = Math.abs(e);
      const side = lean > 0.22 ? 1 : lean < -0.22 ? -1 : S.side;
      if (side !== S.side) { if (S.side && !r.air && sp > 0.25 && tuck < 0.3) { S.plant = 1; S.plantSide = side; } S.side = side; }
      S.plant = Math.max(0, S.plant - dt * 2.8); const pk = Math.sin(Math.PI * (1 - S.plant)) * (S.plant > 0 ? 1 : 0);
      const ph = cl(S.de * S.e * 1.5, -1, 1), hip = PS.hip; hip[0] = 0.2 * e + 0.01 * Math.sin(t * 2.3) * sp; hip[1] = Math.max(0.4, lp(0.9, 0.5, Math.min(1, c)) - Math.max(0, c - 1) * 0.3 - cl(r.soak || 0, -0.34, 0.36)); hip[2] = 0.04 + 0.13 * c - 0.05 * f - 0.08 * ph;
      const pitch = 0.26 + 0.5 * c + 0.22 * tuck + 0.12 * g + 0.1 * ph, tip = 0.28 * e;
      const dx = -Math.sin(tip), dz = -Math.sin(pitch), dy = Math.sqrt(Math.max(0.05, 1 - dx * dx - dz * dz));
      const sh = PS.sh; sh[0] = hip[0] + dx * 0.47; sh[1] = hip[1] + dy * 0.47; sh[2] = hip[2] + dz * 0.47;
      const hd = PS.head; hd[0] = sh[0] + dx * 0.04; hd[1] = sh[1] + 0.2; hd[2] = sh[2] + dz * 0.05 + 0.03 * tuck;
      PS.curl = 0.13 + 0.1 * c; PS.drop = 0.12; PS.levX = 0; PS.levZ = -0.24 * e;
      PS.yawP = 0.12 * S.w; PS.yawC = 0.5 * S.w; PS.yawH = 0.16 * S.w;
      // in a turn the inside ski runs ahead of the outside one (R.skiLead says how far, for whoever draws the skis)
      R.skiLead = 0.17 * e * (1 - S.a);
      for (const i of [0, 1]) { const ft = PS.foot[i], kn = PS.knee[i]; ft[2] = (i ? -1 : 1) * R.skiLead; kn[0] = ft[0] + 0.18 * e + (i ? 0.02 : -0.02); kn[1] = 0.5; kn[2] = ft[2] - 0.45 - 0.1 * c; }
      for (const i of [0, 1]) {
        const w = want[i], s = i ? 1 : -1, inn = Math.max(0, s * e), out = Math.max(0, -s * e), hv = S.hand[i], hd2 = S.dh[i], sw = sp * (1 - g), air = S.a * (1 - g), pl = S.plantSide === s ? pk : 0;
        w[0] = sh[0] + s * (0.27 + 0.06 * inn + 0.16 * air); w[1] = sh[1] - 0.35 - 0.1 * inn + 0.04 * out + 0.3 * air - 0.06 * pl; w[2] = sh[2] - 0.3 - 0.12 * out + 0.06 * inn - 0.18 * pl + 0.1 * air;
        if (tuck) { const k = Math.min(1, tuck) * (1 - S.a); w[0] = lp(w[0], sh[0] + s * 0.11, k); w[1] = lp(w[1], sh[1] - 0.12, k); w[2] = lp(w[2], sh[2] - 0.3, k); }
        if (i === 1 && g > 0.01) { w[0] = lp(w[0], 0.3, g); w[1] = lp(w[1], 0.22, g); w[2] = lp(w[2], 0.1, g); }      // a hand to the outside of the boot
        w[0] += 0.03 * Math.sin(t * 2.1 + i * 2.4) * sw; w[1] += 0.035 * Math.sin(t * 2.7 + i * 1.9) * sw - cl(S.ay * 0.006, -0.12, 0.12) - cl(S.dc * 0.05, -0.1, 0.1); w[2] += 0.03 * Math.sin(t * 1.9 + i) * sw;
        if (crash) { w[0] += 0.12 * Math.sin(t * 9 + i * 2); w[1] += 0.3 * Math.sin(t * 11 + i * 2.6); w[2] += 0.3 * Math.cos(t * 8 + i); }
        for (let a = 0; a < 3; a++) { if (hv[a] === 0 && hd2[a] === 0 && S.t <= dt + 1e-9) hv[a] = w[a]; hd2[a] += ((w[a] - hv[a]) * 44 - hd2[a] * 9.5) * dt; hv[a] += hd2[a] * dt; PS.hand[i][a] = hv[a]; }
        const e2 = PS.elbow[i]; e2[0] = (sh[0] + s * 0.19 + hv[0]) / 2 + s * 0.12; e2[1] = (sh[1] + hv[1]) / 2 - 0.2; e2[2] = (sh[2] + hv[2]) / 2 + 0.16;
        const tk = Math.min(1, tuck) * (1 - S.a), pd = PS.pole[i]; pd[0] = s * lp(0.1, 0.02, tk) + s * 0.25 * air; pd[1] = lp(-0.5, -0.14, tk) - 0.6 * pl; pd[2] = lp(1, 1, tk) - 1.25 * pl;
      }
      solve(PS);
    }
    R.settle = function (r, secs) { S.on = false; S.t = 0; for (const i of [0, 1]) for (let a = 0; a < 3; a++) S.hand[i][a] = S.dh[i][a] = 0; S.de = S.dc = S.dw = 0; for (let k = 0, n = Math.round((secs || 2) * 60); k < n; k++) R.ride(r, 1 / 60); };
    let slimK = 1;
    R.slim = function (k) { if (!R.ready || k === slimK) return; slimK = k; for (const s of ["l", "r"]) { B["upperarm_" + s].scale.set(k, 1, k); B["hand_" + s].scale.set(1 / k, 1, 1 / k); B["thigh_" + s].scale.set(k, 1, k); B["foot_" + s].scale.set(1 / k, 1, 1 / k); } };
    const nkV = new T.Vector3();
    R.neck = function (out) { return R.ready ? B.neck_01.getWorldPosition(out || nkV) : null; };
    return R;
  }
  return { create };
});
