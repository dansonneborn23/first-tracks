// public/ski/ski-gfx.js — everything the ski game draws (three.js r128, WebGL2).
//
//   const gfx = SkiGfx.create(canvas);          one renderer for the page's life
//   gfx.setWorld(world, { kit, condition });    build a resort (world from SkiCore.createWorld)
//   gfx.frame(rider, dt, time);                 move the camera with the rider and draw
//
// What is here, in order: conditions (sun, sky, fog), shared GLSL, the far terrain and the 2 m
// patch that follows the rider, the snow shader, the forest (instanced firs near, shell slices
// far, both from SkiCore's tree hash), sky, lifts, trail signs, the rider's board/skis and
// gloves, spray and snowfall, the first-person camera, and the post pass (bloom, speed blur,
// sun glare, goggle vignette, tone map).
// See docs/superpowers/specs/2026-12-15-ski-game-design.md.
(function () {
  "use strict";
  const T = THREE, C = SkiCore;
  const PATCH_N = 176, PATCH_CELL = 1, PATCH_HALF = PATCH_N * PATCH_CELL / 2, PATCH_SNAP = 16;
  const CHUNK = 48, TREE_R = 258, TREE_NEAR = 92, MAX_TREES = 9000, MAX_NEAR = 1500, MAX_BARE = 7000, TRACK_N = 2600;    // tracks: 2600 pieces of 0.45 m, over a kilometre of them
  const SHELLS = [1.5, 4.5, 7.5, 10.5, 13.5];
  const DEG = Math.PI / 180;

  // sunOff is the sun's bearing relative to the way the mountain faces, so every resort is lit
  // across its slopes; sky, horizon and fog are radiances on the same scale as the sun.
  const CONDITIONS = {
    bluebird: { label: "Bluebird", sunEl: 27, sunOff: 58, sun: [1.0, 0.94, 0.84], sunI: 3.65, zen: [0.07, 0.31, 1.62], hor: [0.95, 1.5, 2.45], amb: [0.42, 0.62, 1.05], ambI: 0.7, fog: [1.0, 1.5, 2.35], fogDen: 0.00006, exposure: 0.3, cloud: 0.32, flakes: 0.05, glit: 1.0, tint: [1.0, 0.99, 0.97] },
    golden: { label: "Golden hour", sunEl: 9, sunOff: 24, sun: [1.0, 0.6, 0.27], sunI: 4.4, zen: [0.12, 0.3, 1.2], hor: [2.3, 1.25, 0.75], amb: [0.44, 0.48, 0.92], ambI: 0.85, fog: [1.5, 1.0, 0.85], fogDen: 0.00005, exposure: 0.36, cloud: 0.5, flakes: 0.04, glit: 1.6, tint: [1.03, 0.98, 0.94] },
    storm: { label: "Powder day", sunEl: 42, sunOff: 40, sun: [0.9, 0.92, 0.95], sunI: 1.25, zen: [0.62, 0.7, 0.84], hor: [0.92, 1.0, 1.14], amb: [0.8, 0.88, 1.02], ambI: 1.0, fog: [0.95, 1.03, 1.17], fogDen: 0.0011, exposure: 0.44, cloud: 1.0, flakes: 1.0, glit: 0.12, tint: [0.97, 0.99, 1.03] },
  };

  // ------------------------------------------------------------------ shared GLSL
  const GL_COMMON = `
    uniform vec3 uSun; uniform vec3 uSunCol; uniform vec3 uAmb; uniform vec3 uFogCol; uniform float uFogDen;
    uniform vec4 uMaskT; uniform vec4 uShadeT; uniform vec4 uBounds;
    uniform sampler2D uMask; uniform sampler2D uShade; uniform vec4 uForest; uniform float uOv;
    const float PI = 3.14159265;
    float hardAt(float y) { return mix(uForest.z, uForest.w, smoothstep(uForest.x, uForest.y, y)); }   // share of bare hardwood or aspen
    vec2 maskUV(vec2 p) { return (p - uMaskT.xy) * uMaskT.zw + 0.5 * uMaskT.zw * ${C.MASK_CELL.toFixed(1)}; }
    vec2 shadeUV(vec2 p) { return (p - uShadeT.xy) * uShadeT.zw; }
    float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
    float vn(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
      return mix(mix(h21(i), h21(i + vec2(1., 0.)), f.x), mix(h21(i + vec2(0., 1.)), h21(i + 1.), f.x), f.y); }
    vec3 fog(vec3 c, vec3 wp) {
      vec3 d = wp - cameraPosition; float dist = length(d);
      float f = 1. - exp(-dist * uFogDen);
      float e = min(min(wp.x - uBounds.x, uBounds.z - wp.x), min(wp.z - uBounds.y, uBounds.w - wp.z));
      f = max(f, (1. - smoothstep(0., 700., e)) * smoothstep(300., 1800., dist));
      float s = pow(max(dot(d / dist, uSun), 0.), 8.);
      return mix(c, uFogCol + uSunCol * s * 0.1, f);
    }`;
  const GL_TREEHASH = `
    uint hash2(ivec2 p) { uint h = (uint(p.x) * 0x27d4eb2du) ^ (uint(p.y) * 0x165667b1u);
      h = (h ^ (h >> 15)) * 0x2c1b3c6du; h = (h ^ (h >> 12)) * 0x297a2d39u; return h ^ (h >> 15); }`;

  const SNOW_VS = `
    varying vec3 vW; varying vec3 vN;
    void main() { vW = position; vN = normal; gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.); }`;
  const SNOW_FS = GL_COMMON + `
    varying vec3 vW; varying vec3 vN;
    uniform float uFar; uniform vec3 uPatch; uniform float uGlit; uniform vec4 uMe;
    void main() {
      if (uFar > 0.5) { vec2 d = abs(vW.xz - uPatch.xy); if (max(d.x, d.y) < uPatch.z - 3.) discard; }
      vec3 N = normalize(vN);
      vec3 V = cameraPosition - vW; float dist = length(V); V /= dist;
      vec4 m = texture2D(uMask, maskUV(vW.xz));
      float groom = m.r, trees = m.g, ice = m.a, hard = hardAt(vW.y) * (1. - 0.8 * uOv);
      vec3 Nd = N; float lanes = 0., trk = 0., cord = 0.;
      if (dist < 260.) {
        float slopeOk = smoothstep(0.03, 0.12, length(N.xz));
        float fa = mod(atan(N.z, N.x), PI) / (PI / 8.); float b0 = floor(fa), wt = smoothstep(0.38, 0.62, fract(fa));
        vec2 acc = vec2(0.);
        for (int k = 0; k < 2; k++) {               // corduroy along the fall line, in eight blended directions
          float b = (b0 + float(k)) * (PI / 8.); vec2 across = vec2(-sin(b), cos(b));
          float u = dot(vW.xz, across), c = u * 185., wk = k == 0 ? 1. - wt : wt;
          float cw = cos(c) * (1. - smoothstep(0.45, 1.3, fwidth(c))) * wk; acc += across * cw; cord += cw;
          lanes += sin(u * 1.4) * wk;
          if (dist < 70.) {                          // the S-curves other riders have left
            float v = dot(vW.xz, vec2(across.y, -across.x));
            float p1 = u * 0.83 + 2.3 * sin(v * 0.12) + 1.1 * sin(v * 0.043), p2 = u * 0.37 + 1.9 * sin(v * 0.09 + 2.) + 4.;
            trk += ((1. - smoothstep(0.03, 0.13, abs(sin(p1)))) * (1. - smoothstep(0.2, 0.7, fwidth(p1))) + (1. - smoothstep(0.03, 0.1, abs(sin(p2)))) * (1. - smoothstep(0.2, 0.7, fwidth(p2)))) * wk;
          }
        }
        trk *= groom * slopeOk * (1. - smoothstep(35., 70., dist)) * (1. - ice);
        Nd.xz += acc * 0.4 * groom * slopeOk; lanes *= groom * slopeOk; cord *= groom * slopeOk;      // groomed: crisp ridges that catch the light
        float nearF = 1. - smoothstep(40., 120., dist);
        if (nearF > 0. && groom < 0.98) {            // lumps in ungroomed snow
          vec2 q = vW.xz * 1.9; float n0 = vn(q);
          Nd.xz += vec2(n0 - vn(q + vec2(0.4, 0.)), n0 - vn(q + vec2(0., 0.4))) * 0.8 * (1. - groom) * nearF;
          vec2 qp = vW.xz * 0.55; float p0 = vn(qp);                       // and soft pillows a couple of metres across
          Nd.xz += vec2(p0 - vn(qp + vec2(0.5, 0.)), p0 - vn(qp + vec2(0., 0.5))) * 0.7 * (1. - groom) * nearF;
          if (dist < 45.) {                          // the wind's ripples across loose snow
            vec2 wd = vec2(0.82, 0.57); float rp = dot(vW.xz, wd) * 7.5 + 3.5 * vn(vW.xz * 0.55) + 1.5 * vn(vW.xz * 2.3);
            Nd.xz += wd * cos(rp) * 0.22 * (1. - groom) * (1. - smoothstep(18., 45., dist)) * (1. - smoothstep(0.5, 1.4, fwidth(rp)));
          }
        }
        vec2 q2 = vW.xz * 0.37; float m0 = vn(q2);    // nothing is perfectly flat
        Nd.xz += vec2(m0 - vn(q2 + vec2(0.5, 0.)), m0 - vn(q2 + vec2(0., 0.5))) * 0.2 * (1. - smoothstep(120., 260., dist));
        Nd = normalize(Nd);
      }
      float wrap = clamp((dot(Nd, uSun) + 0.16) / 1.16, 0., 1.);
      float sh = texture2D(uShade, shadeUV(vW.xz)).r;
      vec2 so = uSun.xz / max(uSun.y, 0.1);
      float ts = (texture2D(uMask, maskUV(vW.xz + so * 3.)).g + texture2D(uMask, maskUV(vW.xz + so * 7.5)).g + texture2D(uMask, maskUV(vW.xz + so * 12.5)).g) / 3.;
      if (ts > 0.004 && dist < 320.) {               // break the shade into the long shadows of single trees
        vec2 sd = normalize(uSun.xz);
        float streak = smoothstep(0.22, 0.62, vn(vec2(dot(vW.xz, vec2(-sd.y, sd.x)) * 0.3, dot(vW.xz, sd) * 0.045)));
        ts *= mix(1., streak * 1.5, smoothstep(320., 110., dist));
      }
      ts = max(clamp(ts * 1.45, 0., 1.), trees * 0.82) * (1. - 0.45 * hard);
      float lit = sh * (1. - 0.92 * ts);
      if (uMe.w > 0.) {                              // the rider's own long shadow, from their feet away from the sun
        vec2 a = uMe.xy - so * uMe.z, ab = -so * 1.75, pa = vW.xz - a; float h = clamp(dot(pa, ab) / max(dot(ab, ab), 1e-4), 0., 1.);
        float w = 0.2 + 0.14 * h + 0.05 * uMe.z; lit *= 1. - uMe.w * 0.8 * (1. - smoothstep(w * 0.55, w * 1.5, length(pa - ab * h))) / (1. + 0.12 * uMe.z);
      }
      vec3 alb = vec3(0.92, 0.945, 0.98) * (0.93 + 0.07 * vn(vW.xz * 0.06));
      // untouched snow is whiter and softly mottled; groomed snow a shade greyer, with the comb's lines in it
      alb *= (1. + 0.02 * lanes + 0.045 * cord) * mix(1. + 0.07 * (vn(vW.xz * 0.5) - 0.5), 0.945, groom) * (1. - 0.055 * trk);
      alb = mix(alb, vec3(0.6, 0.7, 0.8), ice * 0.5);
      vec3 col = alb * (uSunCol * wrap * lit + uAmb * (0.62 + 0.38 * Nd.y) * (1. - 0.35 * trees));
      float ff = max(smoothstep(500., 1700., dist), uOv) * trees;      // uOv: the overview camera's solid forest
      col = mix(col, (mix(vec3(0.05, 0.085, 0.07), vec3(0.24, 0.2, 0.19), hard) + uOv * vec3(0.012, 0.04, 0.004)) * (uSunCol * wrap * sh * 0.8 + uAmb) + col * mix(0.22, 0.45, hard), ff * mix(0.8, 0.96, uOv));
      if (dist < 240. && lit > 0.02) {
        vec3 H = normalize(V + uSun);
        float sheen = pow(max(dot(Nd, H), 0.), 60.) * 0.3 + pow(max(dot(N, H), 0.), 30.) * ice * 1.6;
        float sc = exp2(floor(log2(max(dist, 0.5) * 0.9)));
        vec2 gp = vW.xz / (0.012 * sc), gi = floor(gp);
        float r1 = h21(gi), r2 = h21(gi + 7.7);
        vec3 gn = normalize(Nd + (vec3(r1, 0.5, r2) - 0.5) * 1.3);
        float g = pow(max(dot(gn, H), 0.), 140.) * step(0.62, h21(gi + 3.1)) * smoothstep(0.34, 0.06, length(fract(gp) - 0.25 - 0.5 * vec2(r2, r1)));
        col += uSunCol * (sheen + g * uGlit * 7. * mix(1.9, 0.7, groom)) * lit * (1. - smoothstep(150., 240., dist));      // powder sparkles more
      }
      col += uAmb * pow(1. - max(dot(Nd, V), 0.), 5.) * 0.3;
      gl_FragColor = vec4(fog(col, vW), 1.);
    }`;

  const SHELL_VS = `
    attribute float aH; varying vec3 vW; varying float vH;
    void main() { vW = position + vec3(0., aH, 0.); vH = aH; gl_Position = projectionMatrix * viewMatrix * vec4(vW, 1.); }`;
  const SHELL_FS = GL_COMMON + GL_TREEHASH + `
    varying vec3 vW; varying float vH;
    uniform vec3 uTreeC; uniform float uTreeline; uniform float uPine; uniform float uBark;
    void main() {
      float cd = distance(vW.xz, uTreeC.xy);
      if (cd < uTreeC.z - 9. || cd > 2300. + uOv * 1e5) discard;
      ivec2 c = ivec2(floor(vW.xz / ${C.TREE_CELL.toFixed(1)}));
      uint h = hash2(c);
      float a = float(h & 1023u) / 1023., b = float((h >> 10) & 1023u) / 1023., e = float((h >> 20) & 4095u) / 4095.;
      vec2 tc = (vec2(c) + 0.2 + 0.6 * vec2(a, b)) * ${C.TREE_CELL.toFixed(1)};
      if (distance(tc, uTreeC.xy) < uTreeC.z) discard;
      if (e >= texture2D(uMask, maskUV(tc)).g * ${C.TREE_FILL.toFixed(2)} * (1. - smoothstep(1500., 2300., cd) * (1. - uOv))) discard;
      int ia = int(h & 1023u), ib = int((h >> 10) & 1023u);
      float s = float((ia * 7 + ib * 3) % 1024) / 1023., gy = vW.y - vH;
      bool bare = float((ia * 13 + ib * 5 + 300) % 1024) / 1023. < hardAt(gy) * (1. - 0.8 * uOv);
      bool pine = !bare && float((ia * 3 + ib * 11 + 77) % 1024) / 1023. < uPine;
      float ht = bare ? 9. + 8. * s : pine ? 10. + 9. * s : 8. + 9. * s;
      ht *= mix(1., 0.45, smoothstep(uTreeline - 160., uTreeline, gy));
      if (vH > ht) discard;
      vec2 d = vW.xz - tc; float r = length(d), R = 0.2 * ht * (1. - vH / ht) + 0.25;
      if (pine) R = vH < 0.3 * ht ? 0.3 : 0.13 * ht * (1. - vH / ht) + 0.2;
      if (bare) R = 0.3 + 0.17 * ht * smoothstep(0.2, 0.55, vH / ht) * (1.05 - vH / ht);
      if (r > R) discard;
      if (bare) {                                    // a haze of grey twigs round a pale trunk
        if (r > 0.3 && vn(vW.xz * 3.4 + vH * 1.7 + s * 30.) < 0.63) discard;
        float shb = texture2D(uShade, shadeUV(vW.xz)).r;
        vec3 cb = mix(vec3(0.075, 0.068, 0.072), vec3(0.5, 0.49, 0.47), step(r, 0.3) * uBark) * (uSunCol * 0.3 * shb + uAmb * 0.8);
        gl_FragColor = vec4(fog(cb, vW), 1.); return;
      }
      vec3 N = normalize(vec3(d / max(r, 0.01) * 0.8, 0.6).xzy);
      float k = vH / ht;
      float snow = smoothstep(0.5, 0.9, vn(vW.xz * 1.3 + s * 9.) * 0.6 + k * 0.4 + (1. - r / R) * 0.2);
      vec3 alb = mix(vec3(0.03, 0.062, 0.04) * (0.7 + 0.6 * s), vec3(0.85, 0.89, 0.95), snow * 0.72);
      float sh = texture2D(uShade, shadeUV(vW.xz)).r;
      float wrap = clamp((dot(N, uSun) + 0.35) / 1.35, 0., 1.);
      vec3 col = alb * (uSunCol * wrap * sh * (0.35 + 0.65 * k) + uAmb * (0.3 + 0.5 * k));
      gl_FragColor = vec4(fog(col, vW), 1.);
    }`;

  const TREE_VS = `
    attribute vec4 aTree; attribute vec2 aux;
    varying vec3 vW; varying vec3 vN; varying vec2 vAux; varying float vS; varying vec3 vL; varying float vSp;
    void main() {
      float sp = floor(aTree.w / 10000.), wv = aTree.w - sp * 10000.;
      float s = fract(wv), ht = floor(wv) * 0.01;
      float ya = s * 61.7, cs = cos(ya), sn = sin(ya);
      vec3 p = position * vec3(0.86 + 0.3 * fract(s * 7.3), 1., 0.86 + 0.3 * fract(s * 7.3));
      if (sp > 1.5) {                                 // a pine: a narrow crown high on a bare trunk
        if (aux.x > -0.5) { p.xz *= 0.62; p.y = 0.36 + 0.64 * p.y; } else { p.y *= 2.2; p.xz *= 0.85; }
      }
      vSp = sp;
      p = vec3(p.x * cs - p.z * sn, p.y, p.x * sn + p.z * cs) * ht;
      p.xz += vec2(fract(s * 13.7) - 0.5, fract(s * 29.3) - 0.5) * 0.05 * p.y;      // no two stand quite straight
      vN = vec3(normal.x * cs - normal.z * sn, normal.y, normal.x * sn + normal.z * cs);
      vL = position; vW = aTree.xyz + p - vec3(0., 0.25, 0.); vAux = aux; vS = s;
      gl_Position = projectionMatrix * viewMatrix * vec4(vW, 1.);
    }`;
  const TREE_FS = GL_COMMON + `
    varying vec3 vW; varying vec3 vN; varying vec2 vAux; varying float vS; varying vec3 vL; varying float vSp;
    uniform float uTreeSnow; uniform float uBark; uniform sampler2D uTwig;
    void main() {
      vec3 N = normalize(vN);
      float sh = texture2D(uShade, shadeUV(vW.xz)).r;
      vec3 col;
      if (vAux.x > 1.5) {                             // the fine twigs of a bare crown
        float th = vAux.y / 0.3 * 1.0472 + 0.3;       // which of the three sheets this is, so its own width can be measured
        float u = (vL.x * cos(th) - vL.z * sin(th)) / 0.8 + 0.5, v = (vL.y - 0.14) / 0.86;
        if (fract(vS * 5.3 + vAux.y) > 0.5) u = 1. - u;
        float a = texture2D(uTwig, vec2((clamp(u, 0.01, 0.99) + step(0.5, fract(vS * 3.7 + vAux.y * 1.9))) * 0.5, v)).r;
        // close up the twigs are cut clean; farther off, where each is finer than a pixel, they thin to a haze
        float far = smoothstep(18., 60., distance(cameraPosition, vW));
        float cut = mix(0.4, 0.07 + 0.5 * fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453), far);
        if (a < cut) discard;
        col = mix(vec3(0.05, 0.043, 0.042), vec3(0.085, 0.076, 0.08), smoothstep(0.35, 0.95, v)) * (uSunCol * 0.55 * sh + uAmb * 0.8);
      } else if (vAux.x < -1.5) {                     // bark: white birch or aspen with dark scars, or grey maple
        float white = max(uBark, step(vS, 0.45));
        float scar = step(0.7, vn(vec2(atan(vL.z, vL.x) * 2.5 + vS * 9., vL.y * 70.)));
        vec3 bark = mix(vec3(0.13, 0.11, 0.1) * (0.8 + 0.4 * vn(vL.xy * 60.)), mix(vec3(0.8, 0.79, 0.74), vec3(0.12, 0.11, 0.1), scar * 0.8), white);
        bark = mix(bark, vec3(0.9, 0.93, 0.97), smoothstep(0.5, 0.9, N.y) * 0.8 * uTreeSnow);
        col = bark * (uSunCol * clamp((dot(N, uSun) + 0.3) / 1.3, 0., 1.) * sh + uAmb * 0.75);
      } else if (vAux.x < -0.5) col = (vSp > 1.5 ? vec3(0.17, 0.12, 0.09) : vec3(0.16, 0.11, 0.08)) * (uSunCol * max(dot(N, uSun), 0.) * sh * 0.7 + uAmb * 0.7);
      else {
        float rad = vAux.x, ang = atan(vL.z, vL.x);
        float bough = vn(vec2(ang * 7. + vS * 40. + vL.y * 9., vL.y * 26.));            // separate boughs around each tier
        if (rad > 0.66 + 0.3 * bough) discard;                                          // ragged tips, gaps between boughs
        float n = vn(vW.xz * 3.1 + vW.y * 2.3), fine = vn(vec2(ang * 40., rad * 14. + vL.y * 60.));
        float snow = smoothstep(0.24, 0.5, rad + (n - 0.5) * 0.45) * (1. - smoothstep(0.5, 0.92, rad / (0.66 + 0.3 * bough))) * smoothstep(0.25, 0.6, n * 0.5 + bough * 0.6);
        snow = clamp(snow * uTreeSnow * (vSp > 1.5 ? 0.9 : 1.5), 0., 1.);
        vec3 green = (vSp > 1.5 ? vec3(0.035, 0.055, 0.022) : vec3(0.02, 0.05, 0.03)) * (0.6 + 0.8 * vS) * (0.5 + 0.9 * fine) * (0.7 + 0.5 * bough);
        vec3 alb = mix(green, vec3(0.87, 0.91, 0.97), snow * 0.9);
        float ao = mix(0.32, 1., smoothstep(0.05, 0.75, rad)) * vAux.y;
        float wrap = clamp((dot(N, uSun) + 0.45) / 1.45, 0., 1.);
        vec3 V = normalize(cameraPosition - vW);
        float back = pow(max(dot(-V, uSun), 0.), 3.) * (1. - snow) * 0.3;
        col = alb * (uSunCol * (wrap * ao + back) * sh + uAmb * (0.25 + 0.6 * ao));
      }
      gl_FragColor = vec4(fog(col, vW), 1.);
    }`;

  const SKY_VS = `varying vec3 vD; void main() { vD = position; vec4 p = projectionMatrix * viewMatrix * vec4(position + cameraPosition, 1.); gl_Position = p.xyww; }`;
  const SKY_FS = `
    varying vec3 vD; uniform vec3 uSun, uSunCol, uZen, uHor, uFogCol; uniform float uCloud, uTime;
    float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
    float vn(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
      return mix(mix(h21(i), h21(i + vec2(1., 0.)), f.x), mix(h21(i + vec2(0., 1.)), h21(i + 1.), f.x), f.y); }
    float fbm(vec2 p) { float a = 0.5, s = 0.; for (int i = 0; i < 5; i++) { s += a * vn(p); p = p * 2.03 + 17.; a *= 0.5; } return s; }
    void main() {
      vec3 d = normalize(vD); float el = d.y;
      vec3 col = mix(uHor, uZen, pow(clamp(el, 0., 1.), 0.42));
      float sd = max(dot(d, uSun), 0.);
      col += uSunCol * (pow(sd, 10.) * 0.12 + pow(sd, 90.) * 0.5);
      if (el > 0.) {
        vec2 p = d.xz / (el + 0.14) * 1.3;
        float n = fbm(p * vec2(0.55, 1.5) + vec2(uTime * 0.004, 0.)) * 0.6 + fbm(p * 3.1) * 0.4;
        float c = smoothstep(1. - uCloud * 0.62, 1.12 - uCloud * 0.5, n) * smoothstep(0.0, 0.2, el);
        col = mix(col, uHor * 0.5 + 0.5 + uSunCol * (0.08 + pow(sd, 6.) * 0.25), c * (0.45 + 0.5 * uCloud));
      }
      col += uSunCol * smoothstep(0.99955, 0.9998, sd) * 12.;
      float az = atan(d.x, d.z);
      float r1 = 0.03 + 0.05 * fbm(vec2(az * 2.2 + 3., 1.)) + 0.012 * vn(vec2(az * 30., 4.));
      float r2 = 0.012 + 0.035 * fbm(vec2(az * 3.6 + 40., 9.)) + 0.008 * vn(vec2(az * 45., 2.));
      vec3 far = mix(uFogCol, uHor * 0.72 + uSunCol * 0.02, 0.45);
      col = mix(col, far, smoothstep(r1 + 0.004, r1 - 0.002, el) * 0.75);
      col = mix(col, mix(uFogCol, vec3(0.26, 0.32, 0.42) * (uHor + 0.4), 0.5), smoothstep(r2 + 0.003, r2 - 0.002, el) * 0.85);
      col = mix(col, uFogCol, smoothstep(0.012, -0.03, el));
      gl_FragColor = vec4(col, 1.);
    }`;

  const POST_VS = `varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0., 1.); }`;
  const BRIGHT_FS = `varying vec2 vUv; uniform sampler2D tMap; uniform vec2 uPx; uniform float uExp;
    void main() { vec3 c = (texture2D(tMap, vUv + uPx * vec2(-1., -1.)).rgb + texture2D(tMap, vUv + uPx * vec2(1., -1.)).rgb + texture2D(tMap, vUv + uPx * vec2(-1., 1.)).rgb + texture2D(tMap, vUv + uPx * vec2(1., 1.)).rgb) * 0.25 * uExp;
      float l = max(c.r, max(c.g, c.b)); gl_FragColor = vec4(min(c * smoothstep(1.05, 2.2, l), vec3(6.)), 1.); }`;
  const BLUR_FS = `varying vec2 vUv; uniform sampler2D tMap; uniform vec2 uDir;
    void main() { vec3 c = texture2D(tMap, vUv).rgb * 0.227;
      c += (texture2D(tMap, vUv + uDir * 1.385).rgb + texture2D(tMap, vUv - uDir * 1.385).rgb) * 0.316;
      c += (texture2D(tMap, vUv + uDir * 3.231).rgb + texture2D(tMap, vUv - uDir * 3.231).rgb) * 0.07; gl_FragColor = vec4(c, 1.); }`;
  const FINAL_FS = `
    varying vec2 vUv; uniform sampler2D tMap, tBloom; uniform float uExp, uBlur, uTime, uFlash, uAspect, uGoggle, uSharp; uniform vec3 uSunS, uSunCol, uTint; uniform vec2 uPx;
    vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0., 1.); }
    float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
    float luma(vec3 c) { c *= uExp; return dot(c / (1. + c), vec3(0.3, 0.59, 0.11)); }
    void main() {
      // FXAA on the scene (it is drawn without multisampling: that is far too slow on the kiosk's GPU)
      vec3 cM = texture2D(tMap, vUv).rgb;
      float lM = luma(cM), lNW = luma(texture2D(tMap, vUv + uPx * vec2(-0.5, -0.5)).rgb), lNE = luma(texture2D(tMap, vUv + uPx * vec2(0.5, -0.5)).rgb);
      float lSW = luma(texture2D(tMap, vUv + uPx * vec2(-0.5, 0.5)).rgb), lSE = luma(texture2D(tMap, vUv + uPx * vec2(0.5, 0.5)).rgb);
      float lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE))), lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));
      vec3 col = cM;
      if (lMax - lMin > max(0.03, lMax * 0.1)) {
        vec2 dir = vec2(-((lNW + lNE) - (lSW + lSE)), (lNW + lSW) - (lNE + lSE));
        float rcp = 1. / (min(abs(dir.x), abs(dir.y)) + max((lNW + lNE + lSW + lSE) * 0.03125, 0.0078));
        dir = clamp(dir * rcp, -8., 8.) * uPx;
        vec3 A = 0.5 * (texture2D(tMap, vUv + dir * (1. / 3. - 0.5)).rgb + texture2D(tMap, vUv + dir * (2. / 3. - 0.5)).rgb);
        vec3 B = A * 0.5 + 0.25 * (texture2D(tMap, vUv - dir * 0.5).rgb + texture2D(tMap, vUv + dir * 0.5).rgb);
        float lB = luma(B); col = (lB < lMin || lB > lMax) ? A : B;
      }
      if (uSharp > 0.) {                  // at the serving window: crisp the picture up a little
        vec3 n = texture2D(tMap, vUv + vec2(uPx.x, 0.)).rgb + texture2D(tMap, vUv - vec2(uPx.x, 0.)).rgb + texture2D(tMap, vUv + vec2(0., uPx.y)).rgb + texture2D(tMap, vUv - vec2(0., uPx.y)).rgb;
        col = max(col + (col - n * 0.25) * uSharp, 0.);
      }
      vec2 c = vUv - vec2(0.5, 0.56); float r2 = dot(c, c);
      if (uBlur > 0.002) {
        float j = h21(vUv * 913. + uTime);
        for (int i = 1; i < 5; i++) col += texture2D(tMap, vUv - c * uBlur * r2 * (float(i) + j) * 0.27).rgb;
        col /= 5.;
      }
      col += texture2D(tBloom, vUv).rgb * 0.55 / max(uExp, 0.01);
      vec2 sv = (vUv - uSunS.xy) * vec2(uAspect, 1.); float sr = length(sv);
      col += uSunCol * uSunS.z * (0.16 / (1. + sr * sr * 60.) + 0.5 * exp(-sr * 22.) + 0.05 * exp(-abs(sv.y) * 60.) / (1. + sv.x * sv.x * 12.)) / max(uExp, 0.01) * 0.5;
      col = aces(col * uExp * uTint);
      float l = dot(col, vec3(0.3, 0.6, 0.1)); col = mix(vec3(l), col, 1.12);
      vec2 g = (vUv - 0.5) * vec2(1., 1.12); g.y -= 0.03;
      float fr = pow(abs(g.x) * 1.8, 5.) + pow(abs(g.y) * 1.74, 4.);
      col *= mix(1., 1. - smoothstep(0.7, 1.9, fr) * 0.85, uGoggle);
      col *= 1. - r2 * 0.28;
      col = mix(col, vec3(0.93, 0.95, 0.98), uFlash);
      col = pow(col, vec3(1. / 2.2)) + (h21(vUv * 733. + fract(uTime) * 7.) - 0.5) / 255.;
      gl_FragColor = vec4(col, 1.);
    }`;

  // aA: how strong the piece is, where across it (-1 to 1), and how far that way looks to the sun
  const TRACK_VS = `attribute vec3 aA; varying vec3 vA; varying vec3 vW; void main() { vA = aA; vW = position; gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.); }`;
  const TRACK_FS = GL_COMMON + `varying vec3 vA; varying vec3 vW; uniform float uTrackK;
    void main() { if (vA.x < 0.01) discard; float sh = texture2D(uShade, shadeUV(vW.xz)).r, d = abs(vA.y);
      float wall = smoothstep(0.3, 0.72, d) * (1. - smoothstep(0.78, 1., d)), face = -sign(vA.y) * vA.z;      // this wall faces the sun, or away
      vec3 c = vec3(0.86, 0.9, 0.96) * uTrackK * (uSunCol * sh * (0.2 + 0.62 * wall * max(face, 0.)) + uAmb * (0.62 - 0.22 * wall * max(-face, 0.)));
      gl_FragColor = vec4(fog(c, vW), vA.x * (1. - smoothstep(0.8, 1., d) * 0.85)); }`;
  const SPRAY_VS = `attribute vec3 aPS; varying vec2 vA; uniform float uScale;
    void main() { vA = aPS.yz; vec4 mv = viewMatrix * vec4(position, 1.); gl_Position = projectionMatrix * mv; gl_PointSize = min(150., aPS.x * uScale / max(0.3, -mv.z)); }`;
  const SPRAY_FS = `varying vec2 vA; uniform vec3 uCol;
    void main() { vec2 d = gl_PointCoord - 0.5; float f = smoothstep(0.5, 0.0, length(d)); float a = f * f * vA.x; if (a < 0.004) discard; gl_FragColor = vec4(uCol * vA.y, a); }`;
  const FLAKE_VS = `attribute float aSeed; uniform float uTime, uScale, uCount; uniform vec3 uBox, uWind; varying float vA;
    void main() {
      vec3 p = position * uBox + uWind * uTime * (0.7 + 0.6 * aSeed);
      p.x += sin(uTime * (0.6 + aSeed) + aSeed * 40.) * 0.35;
      p = mod(p - cameraPosition, uBox) - 0.5 * uBox;
      vec4 mv = viewMatrix * vec4(cameraPosition + p, 1.);
      gl_Position = projectionMatrix * mv;
      float d = max(0.4, -mv.z);
      gl_PointSize = min(40., (0.028 + 0.03 * aSeed) * uScale / d);
      vA = (aSeed < uCount ? 1. : 0.) * smoothstep(0.5 * uBox.x, 0.3 * uBox.x, length(p)) * min(1., gl_PointSize * 0.7);
    }`;
  const FLAKE_FS = `varying float vA; uniform vec3 uCol;
    void main() { if (vA < 0.01) discard; vec2 d = gl_PointCoord - 0.5; gl_FragColor = vec4(uCol, smoothstep(0.5, 0.1, length(d)) * vA); }`;

  // ------------------------------------------------------------------ small geometry helpers
  function merge(parts) {               // [{ geo, aux:[a,b] }] -> one non-indexed geometry with position, normal, aux
    let n = 0; const list = parts.map(p => { const g = p.geo.index ? p.geo.toNonIndexed() : p.geo; n += g.attributes.position.count; return [g, p.aux || [0, 1]]; });
    const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), aux = new Float32Array(n * 2); let o = 0;
    for (const [g, a] of list) {
      pos.set(g.attributes.position.array, o * 3); nor.set(g.attributes.normal.array, o * 3);
      for (let i = 0; i < g.attributes.position.count; i++) { aux[(o + i) * 2] = a[0]; aux[(o + i) * 2 + 1] = a[1]; }
      o += g.attributes.position.count;
    }
    const out = new T.BufferGeometry();
    out.setAttribute("position", new T.BufferAttribute(pos, 3)); out.setAttribute("normal", new T.BufferAttribute(nor, 3)); out.setAttribute("aux", new T.BufferAttribute(aux, 2));
    return out;
  }
  // A unit-height fir: tiers of drooping boughs around a trunk. Each tier is a shallow umbrella with
  // an uneven rim; the shader cuts the gaps between boughs and lays the snow. aux = (0 at the trunk
  // to 1 at the tips, light reaching it). `full` adds a ring inside each tier so the boughs sag.
  function firGeometry(tiers, segs, full) {
    const pos = [], nor = [], aux = []; let seed = 11;
    const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
    const put = (x, y, z, a, hh, R, u, l) => { pos.push(x, y, z); const k = Math.hypot(hh, R); nor.push(Math.cos(a) * hh / k, R / k, Math.sin(a) * hh / k); aux.push(u, l); };
    for (let i = 0; i < tiers; i++) {
      const f = i / tiers, yb = 0.1 + 0.82 * f, ya = Math.min(1, yb + 2.1 * 0.88 / tiers), R = 0.235 * Math.pow(1 - 0.84 * f, 0.9), hh = ya - yb, tw = rnd() * 6.28, lit = 0.62 + 0.38 * f;
      const rr = [], dy = [];
      for (let k = 0; k < segs; k++) { rr.push(R * (0.8 + 0.4 * rnd()) * (k % 2 ? 0.88 : 1.08)); dy.push((0.02 + 0.035 * rnd()) * (1 - 0.5 * f)); }
      for (let k = 0; k < segs; k++) {
        const k1 = (k + 1) % segs, a0 = tw + k / segs * 6.2832, a1 = tw + (k + 1) / segs * 6.2832, am = (a0 + a1) / 2;
        const rim0 = [Math.cos(a0) * rr[k], yb - dy[k], Math.sin(a0) * rr[k]], rim1 = [Math.cos(a1) * rr[k1], yb - dy[k1], Math.sin(a1) * rr[k1]];
        if (!full) { put(...rim0, a0, hh, R, 1, lit); put(0, ya, 0, am, hh, R, 0, lit); put(...rim1, a1, hh, R, 1, lit); continue; }
        const ym = yb + hh * 0.36, m0 = [Math.cos(a0) * rr[k] * 0.52, ym, Math.sin(a0) * rr[k] * 0.52], m1 = [Math.cos(a1) * rr[k1] * 0.52, ym, Math.sin(a1) * rr[k1] * 0.52];
        put(...m0, a0, hh, R * 0.6, 0.52, lit); put(0, ya, 0, am, hh, R * 0.6, 0, lit); put(...m1, a1, hh, R * 0.6, 0.52, lit);
        put(...rim0, a0, hh * 0.7, R, 1, lit); put(...m0, a0, hh * 0.7, R, 0.52, lit); put(...m1, a1, hh * 0.7, R, 0.52, lit);
        put(...rim0, a0, hh * 0.7, R, 1, lit); put(...m1, a1, hh * 0.7, R, 0.52, lit); put(...rim1, a1, hh * 0.7, R, 1, lit);
      }
    }
    const g = new T.BufferGeometry();
    g.setAttribute("position", new T.BufferAttribute(new Float32Array(pos), 3)); g.setAttribute("normal", new T.BufferAttribute(new Float32Array(nor), 3)); g.setAttribute("aux", new T.BufferAttribute(new Float32Array(aux), 2));
    const trunk = new T.CylinderGeometry(0.009, 0.015, 0.3, 5, 1, true); trunk.translate(0, 0.13, 0);
    return mergeKeep(g, trunk);
  }
  function mergeKeep(a, trunk) {        // fir + trunk, keeping the fir's own aux values
    const t = trunk.toNonIndexed(), na = a.attributes.position.count, nt = t.attributes.position.count;
    const pos = new Float32Array((na + nt) * 3), nor = new Float32Array((na + nt) * 3), aux = new Float32Array((na + nt) * 2);
    pos.set(a.attributes.position.array); nor.set(a.attributes.normal.array); aux.set(a.attributes.aux.array);
    pos.set(t.attributes.position.array, na * 3); nor.set(t.attributes.normal.array, na * 3);
    for (let i = 0; i < nt; i++) { aux[(na + i) * 2] = -1; aux[(na + i) * 2 + 1] = 1; }
    const g = new T.InstancedBufferGeometry();
    g.setAttribute("position", new T.BufferAttribute(pos, 3)); g.setAttribute("normal", new T.BufferAttribute(nor, 3)); g.setAttribute("aux", new T.BufferAttribute(aux, 2));
    return g;
  }
  // A unit-height bare hardwood: trunk, forked limbs, and three sheets the shader cuts into twigs.
  function bareGeometry(full) {
    const parts = []; let seed = 5; const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
    const limb = (x, y, z, az, el, len, r0, r1) => {
      const g = new T.CylinderGeometry(r1, r0, len, 4, 1, true); g.translate(0, len / 2, 0);
      g.applyMatrix4(new T.Matrix4().makeRotationFromEuler(new T.Euler(0, az, -(Math.PI / 2 - el), "YZX"))); g.translate(x, y, z);
      parts.push({ geo: g, aux: [-2, 1] });
      const c = Math.cos(el) * len; return [x + Math.cos(az) * c, y + Math.sin(el) * len, z - Math.sin(az) * c];
    };
    parts.push({ geo: new T.CylinderGeometry(0.005, 0.017, 1, 6, 1, true).translate(0, 0.5, 0), aux: [-2, 1] });
    for (let i = 0; i < (full ? 6 : 0); i++) {
      const y = 0.3 + 0.1 * i, az = i * 2.4 + rnd(), len = 0.36 - 0.035 * i, e = limb(0, y, 0, az, 0.75 + 0.2 * rnd(), len, 0.009 - 0.001 * i, 0.003);
      const m = [0, y, 0].map((v, k) => v + (e[k] - v) * 0.55);
      limb(m[0], m[1], m[2], az + 0.8, 1.0, len * 0.55, 0.004, 0.0015); limb(e[0], e[1], e[2], az - 0.7, 1.1, len * 0.5, 0.003, 0.001);
    }
    for (let i = 0; i < 3; i++) { const g = new T.PlaneGeometry(0.8, 0.86); g.translate(0, 0.57, 0); g.rotateY(i * Math.PI / 3 + 0.3); parts.push({ geo: g, aux: [2, i * 0.3] }); }
    const m = merge(parts), g = new T.InstancedBufferGeometry();
    for (const k of ["position", "normal", "aux"]) g.setAttribute(k, m.attributes[k]);
    return g;
  }
  // People: a skier, a boarder, someone on foot and someone sitting on a chair, built from tapered
  // limbs with round joints. Each is three meshes: a jacket and a pair of pants that each take a
  // colour, and the rest (face, helmet, goggles, mitts, boots, skis or board) in vertex colours.
  // They face -z with their feet (or, sitting, their seat) at the origin.
  // The player's own poses, as joints (feet at the origin, facing -z; knee and foot are mirrored left and
  // right; turn swings the whole figure, for a board's side-on stance). base is standing; list is
  // [0] a turn to the left, [1] a turn to the right, [2] a tuck, [3] in the air.
  const skiTurn = (e) => ({ hip: [e * 0.05, 0.79, 0.07], sh: [-e * 0.09, 1.25, -0.23], head: [-e * 0.11, 1.47, -0.33], knee: [0.15, 0.45, -0.27],
    elbow: e > 0 ? [[-0.44, 1.16, -0.2], [0.42, 0.96, -0.32]] : [[-0.42, 0.96, -0.32], [0.44, 1.16, -0.2]], hand: e > 0 ? [[-0.54, 1.14, -0.42], [0.5, 0.76, -0.52]] : [[-0.5, 0.76, -0.52], [0.54, 1.14, -0.42]] });
  const ME_POSE = {
    ski: { base: { hip: [0, 0.86, 0.05], sh: [0, 1.3, -0.2], head: [0, 1.52, -0.29], knee: [0.14, 0.5, -0.22], foot: [0.13, 0.02, 0], elbow: [[-0.36, 1.08, -0.24], [0.36, 1.08, -0.24]], hand: [[-0.42, 0.98, -0.46], [0.42, 0.98, -0.46]] }, list: [
      skiTurn(-1), skiTurn(1),
      { hip: [0, 0.62, 0.16], sh: [0, 0.9, -0.34], head: [0, 1.03, -0.52], knee: [0.14, 0.42, -0.3], elbow: [[-0.2, 0.72, -0.4], [0.2, 0.72, -0.4]], hand: [[-0.1, 0.82, -0.62], [0.1, 0.82, -0.62]] },
      { hip: [0, 0.9, 0.02], sh: [0, 1.32, -0.12], head: [0, 1.54, -0.18], knee: [0.16, 0.56, -0.3], elbow: [[-0.46, 1.2, -0.1], [0.46, 1.2, -0.1]], hand: [[-0.66, 1.34, -0.14], [0.66, 1.34, -0.14]] },
    ] },
    board: { base: { hip: [0, 0.8, 0.03], hipW: 0.12, sh: [0, 1.24, -0.1], head: [0, 1.46, -0.14], knee: [0.3, 0.48, -0.16], foot: [0.27, 0.03, 0], elbow: [[-0.42, 1.06, -0.1], [0.42, 1.06, -0.1]], hand: [[-0.6, 1.0, -0.2], [0.6, 1.0, -0.2]], turn: -1.2 }, list: [
      { hip: [0, 0.66, 0.2], sh: [0, 1.12, 0.0], head: [0, 1.34, -0.06], knee: [0.3, 0.46, -0.06], elbow: [[-0.46, 1.08, -0.22], [0.46, 1.08, -0.22]], hand: [[-0.66, 1.1, -0.42], [0.64, 1.1, -0.42]] },
      { hip: [0, 0.73, -0.06], sh: [0, 1.17, -0.2], head: [0, 1.39, -0.25], knee: [0.3, 0.44, -0.27], elbow: [[-0.45, 1.0, -0.26], [0.45, 1.02, -0.24]], hand: [[-0.64, 0.9, -0.4], [0.62, 0.96, -0.34]] },
      { hip: [0, 0.6, 0.05], sh: [0, 0.98, -0.14], head: [0, 1.18, -0.2], knee: [0.3, 0.4, -0.2], elbow: [[-0.34, 0.8, -0.18], [0.34, 0.8, -0.18]], hand: [[-0.3, 0.66, -0.3], [0.3, 0.66, -0.3]] },
      { hip: [0, 0.84, 0.03], sh: [0, 1.28, -0.08], head: [0, 1.5, -0.12], knee: [0.3, 0.56, -0.2], elbow: [[-0.5, 1.18, -0.06], [0.5, 1.18, -0.06]], hand: [[-0.74, 1.3, -0.1], [0.74, 1.3, -0.1]] },
    ] },
  };
  function figureParts(me) {
    const up = new T.Vector3(0, 1, 0), q = new T.Quaternion(), d = new T.Vector3();
    const SKIN = [0.82, 0.6, 0.47], BLACK = [0.06, 0.065, 0.08], GREY = [0.42, 0.44, 0.48], LENS = [0.95, 0.45, 0.08];
    const build = (pose) => {
      const F = { jacket: [], pants: [], rest: [] };
      const add = (grp, geo, col) => F[grp].push({ geo, col: col || [1, 1, 1] });
      const limb = (grp, a, b, r0, r1, col) => {
        d.set(b[0] - a[0], b[1] - a[1], b[2] - a[2]); const len = d.length(), g = new T.CylinderGeometry(r1, r0, len, me ? 14 : 7, 1); g.translate(0, len / 2, 0);
        g.applyMatrix4(new T.Matrix4().makeRotationFromQuaternion(q.setFromUnitVectors(up, d.normalize()))); g.translate(a[0], a[1], a[2]); add(grp, g, col);
        add(grp, new T.SphereGeometry(r1, me ? 14 : 7, me ? 9 : 5).translate(b[0], b[1], b[2]), col);
      };
      const ball = (grp, p, r, col, sx, sy, sz) => { const g = new T.SphereGeometry(r, me ? 16 : 9, me ? 12 : 7); if (sx) g.scale(sx, sy, sz); g.translate(p[0], p[1], p[2]); add(grp, g, col); };
      const box = (grp, w, h, dd, p, col, rx) => { const g = new T.BoxGeometry(w, h, dd); if (rx) g.rotateX(rx); g.translate(p[0], p[1], p[2]); add(grp, g, col); };
      const P = pose, hip = P.hip, sh = P.sh, hd = P.head, bag = me ? 1 : 0;      // the player's own clothes hang looser
      const CREAM = [0.93, 0.9, 0.8], TEAL = [0.1, 0.42, 0.5], LIP = [0.62, 0.36, 0.33];
      for (const e of [-1, 1]) {
        const k = P.knee, f = P.foot, hw = P.hipW || 0.1;
        limb("pants", [e * hw, hip[1], hip[2]], [e * k[0], k[1], k[2]], 0.095 + 0.022 * bag, 0.075 + 0.026 * bag); limb("pants", [e * k[0], k[1], k[2]], [e * f[0], f[1] + 0.16 - 0.05 * bag, f[2]], 0.075 + 0.026 * bag, 0.065 + 0.045 * bag);
        box("rest", 0.12, 0.17, 0.3, [e * f[0], f[1] + 0.085, f[2] - 0.03], BLACK);
        const el = P.elbow[e < 0 ? 0 : 1], ha = P.hand[e < 0 ? 0 : 1], s0 = [e * 0.21, sh[1] - 0.03, sh[2]];
        limb("jacket", s0, el, 0.065 + 0.016 * bag, 0.055 + 0.014 * bag); limb("jacket", el, ha, 0.055 + 0.014 * bag, 0.047 + 0.012 * bag); ball("rest", ha, 0.058 + 0.008 * bag, BLACK, 1, 1, 1.25);
        if (me) { const c0 = [0, 1, 2].map(i => el[i] + (ha[i] - el[i]) * 0.74), c1 = [0, 1, 2].map(i => el[i] + (ha[i] - el[i]) * 0.9); limb("rest", c0, c1, 0.068, 0.066, CREAM); }      // a cuff on each sleeve
      }
      ball("pants", hip, 0.135, null, 1.3, 0.85, 1.05);
      limb("jacket", [hip[0], hip[1] + 0.03, hip[2]], [sh[0], sh[1] - 0.08, sh[2]], 0.16 + 0.03 * bag, 0.175 + 0.012 * bag);
      if (me) {
        const at = (t) => [hip[0] + (sh[0] - hip[0]) * t, hip[1] + (sh[1] - hip[1]) * t, hip[2] + (sh[2] - hip[2]) * t];
        limb("jacket", [hip[0], hip[1] - 0.13, hip[2]], [hip[0], hip[1] + 0.05, hip[2]], 0.215, 0.192);            // the jacket's hem, hanging below the hips
        limb("rest", at(0.5), at(0.6), 0.196, 0.196, CREAM); limb("rest", at(0.64), at(0.69), 0.195, 0.195, TEAL);      // two bands round the chest
        ball("jacket", [sh[0], sh[1] + 0.0, sh[2] + 0.085], 0.1, null, 1.35, 0.8, 0.85);                         // a hood lying on the back
        limb("rest", [sh[0], sh[1] - 0.01, sh[2]], [hd[0], hd[1] - 0.075, hd[2]], 0.07, 0.064, TEAL);                 // the scarf's wrap round the neck
        ball("rest", [hd[0], hd[1] - 0.028, hd[2] - 0.095], 0.019, SKIN, 0.9, 1.1, 1.1); box("rest", 0.042, 0.009, 0.012, [hd[0], hd[1] - 0.062, hd[2] - 0.088], LIP);      // nose and mouth
        ball("rest", [hd[0], hd[1] + 0.022, hd[2] - 0.072], 0.062, LENS, 1.42, 0.62, 0.62);                       // a rounded goggle lens
        ball("rest", [hd[0], hd[1] + 0.16, hd[2] + 0.03], 0.04, CREAM);                                           // a bobble on top
      } ball("jacket", [sh[0], sh[1] - 0.04, sh[2]], 0.135, null, 1.85, 0.85, 1.1);
      limb("rest", [sh[0], sh[1], sh[2]], [hd[0], hd[1] - 0.1, hd[2]], 0.05, 0.05, SKIN);
      ball("rest", hd, 0.1, SKIN, 0.92, 1.08, 1); ball("rest", [hd[0], hd[1] + 0.035, hd[2] + 0.02], 0.118, P.lid || BLACK, 1, 0.95, 1.08);
      box("rest", 0.165, 0.06, 0.06, [hd[0], hd[1] + 0.025, hd[2] - 0.085], LENS); box("rest", 0.2, 0.035, 0.2, [hd[0], hd[1] + 0.03, hd[2] - 0.01], BLACK);
      if (P.extra) P.extra(box, limb, ball, P);
      if (P.turn) for (const k in F) for (const part of F[k]) part.geo.rotateY(P.turn);
      if (P.after) P.after(box);
      const out = {};
      for (const k in F) {
        let n = 0; const list = F[k].map(part => { const g = part.geo.index ? part.geo.toNonIndexed() : part.geo; n += g.attributes.position.count; return [g, part.col]; });
        const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), col = new Float32Array(n * 3); let o = 0;
        for (const [g, c] of list) { pos.set(g.attributes.position.array, o * 3); nor.set(g.attributes.normal.array, o * 3); for (let i = 0; i < g.attributes.position.count; i++) col.set(c, (o + i) * 3); o += g.attributes.position.count; }
        const geo = new T.BufferGeometry(); geo.setAttribute("position", new T.BufferAttribute(pos, 3)); geo.setAttribute("normal", new T.BufferAttribute(nor, 3)); geo.setAttribute("color", new T.BufferAttribute(col, 3));
        out[k] = geo;
      }
      return out;
    };
    // the player, for the view from behind in the air: the same two riders without skis or board (their own are drawn)
    if (me) {
      // Each is the standing pose plus four more of the same body (same parts, so the same points), kept as
      // morph targets and blended as the rider moves: [0] a turn to the left, [1] a turn to the right,
      // [2] a tuck, [3] in the air. On skis a turn drops the inside hand for the pole plant, lifts the
      // outside one and keeps the shoulders level over bent knees; on a board, which is ridden side on,
      // "left" is the heel side (sitting back, arms out front) and "right" the toe side (knees and hands down).
      const morphs = (base, list) => {
        const g0 = build(base);
        for (const v of list) { const gv = build(Object.assign({}, base, v)); for (const k in g0) { (g0[k].morphAttributes.position || (g0[k].morphAttributes.position = [])).push(gv[k].attributes.position); (g0[k].morphAttributes.normal || (g0[k].morphAttributes.normal = [])).push(gv[k].attributes.normal); } }
        return g0;
      };
      const P = ME_POSE;
      return {
        ski: morphs(Object.assign({}, P.ski.base, { lid: [0.85, 0.85, 0.88], extra: (box, limb, ball, P) => { for (const i of [0, 1]) { const h = P.hand[i], e = i ? 1 : -1; limb("rest", h, [h[0] + e * 0.08, h[1] - 0.48, h[2] + 1.01], 0.012, 0.012, GREY); } } }), P.ski.list),
        board: morphs(Object.assign({}, P.board.base, { lid: [0.85, 0.85, 0.88] }), P.board.list),
      };
    }
    return {
      ski: build({ hip: [0, 0.9, 0.05], sh: [0, 1.37, -0.19], head: [0, 1.6, -0.27], knee: [0.13, 0.5, -0.17], foot: [0.13, 0.02, 0], elbow: [[-0.33, 1.12, -0.26], [0.33, 1.12, -0.26]], hand: [[-0.3, 0.96, -0.5], [0.3, 0.96, -0.5]],
        extra: (box, limb) => { for (const e of [-1, 1]) { box("rest", 0.085, 0.022, 1.66, [e * 0.13, 0.011, -0.12], [0.75, 0.16, 0.12]); limb("rest", [e * 0.3, 0.96, -0.5], [e * 0.36, 0.06, 0.25], 0.012, 0.012, GREY); } } }),
      board: build({ hip: [0, 0.86, 0.03], hipW: 0.12, sh: [0, 1.32, -0.1], head: [0, 1.54, -0.14], knee: [0.26, 0.47, -0.13], foot: [0.27, 0.03, 0], elbow: [[-0.4, 1.12, -0.12], [0.4, 1.12, -0.12]], hand: [[-0.5, 0.98, -0.26], [0.5, 0.98, -0.26]], lid: [0.3, 0.32, 0.36],
        turn: -1.2, after: (box) => box("rest", 0.27, 0.025, 1.5, [0, 0.012, 0], [0.12, 0.5, 0.7]) }),
      foot: build({ hip: [0, 0.93, 0], sh: [0, 1.42, -0.03], head: [0, 1.64, -0.05], knee: [0.11, 0.5, -0.03], foot: [0.11, 0, 0], elbow: [[-0.3, 1.14, 0.0], [0.3, 1.13, -0.13]], hand: [[-0.28, 0.9, -0.04], [0.2, 1.2, -0.34]], lid: [0.55, 0.2, 0.2] }),
      seat: build({ hip: [0, 0.1, 0.06], sh: [0, 0.6, 0.1], head: [0, 0.82, 0.07], knee: [0.12, 0.12, -0.36], foot: [0.12, -0.5, -0.42], elbow: [[-0.3, 0.34, 0.02], [0.3, 0.34, 0.02]], hand: [[-0.16, 0.22, -0.26], [0.16, 0.22, -0.26]],
        extra: (box) => { for (const e of [-1, 1]) box("rest", 0.085, 0.022, 1.5, [e * 0.12, -0.5, -0.6], [0.75, 0.16, 0.12], 0.14); } }),
    };
  }
  const PANTS = [0x1c2330, 0x121316, 0x4a4d52, 0x3c4a2c, 0x5a2327, 0x8a7a5c];
  const JACKETS = [0xd8362b, 0x1f7fd1, 0xe9b521, 0x2fa25b, 0x8a3fc2, 0xe8742a, 0x23b5b0, 0xd9dde3];
  function canvasTex(w, h, draw) {
    const cv = document.createElement("canvas"); cv.width = w; cv.height = h; draw(cv.getContext("2d"), w, h);
    const t = new T.CanvasTexture(cv); t.encoding = T.sRGBEncoding; t.anisotropy = 4; return t;
  }
  // Two bare crowns, drawn white on black: a short trunk forking again and again into fine twigs. The
  // tree shader lays one on each of a hardwood's crossed sheets and cuts it out by its brightness.
  function twigTex() {
    const t = canvasTex(1024, 512, (c) => {
      c.fillStyle = "#000"; c.fillRect(0, 0, 1024, 512); c.strokeStyle = "#fff"; c.lineCap = "round";
      let seed = 11; const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
      const br = (x, y, a, len, w, d) => {
        const x2 = x + Math.sin(a) * len, y2 = y - Math.cos(a) * len;
        c.lineWidth = w; c.beginPath(); c.moveTo(x, y); c.quadraticCurveTo(x + Math.sin(a + 0.25 * (rnd() - 0.5)) * len * 0.5, y - Math.cos(a) * len * 0.5, x2, y2); c.stroke();
        if (d <= 0) return;
        const n = d > 4 ? 3 : 2 + (rnd() < 0.5 ? 1 : 0);
        for (let i = 0; i < n; i++) br(x2, y2, a * 0.8 + ((i + 0.5) / n - 0.5) * 1.5 + (rnd() - 0.5) * 0.5, len * (0.6 + 0.22 * rnd()), Math.max(1.1, w * 0.6), d - 1);
        if (d > 1 && d < 5) br(x + (x2 - x) * 0.55, y + (y2 - y) * 0.55, a + (rnd() < 0.5 ? -1 : 1) * (0.7 + 0.4 * rnd()), len * 0.55, Math.max(1.1, w * 0.45), d - 2);
      };
      for (let v = 0; v < 2; v++) { c.save(); c.beginPath(); c.rect(v * 512 + 4, 0, 504, 512); c.clip(); br(v * 512 + 256, 512, 0, 118, 10, 6); c.restore(); }
    });
    t.encoding = T.LinearEncoding; return t;
  }
  function drawSymbol(g, d, x, y, s) {   // the rating mark: green circle, blue square, black diamond(s)
    const dia = (cx) => { g.beginPath(); g.moveTo(cx, y - s); g.lineTo(cx + s * 0.78, y); g.lineTo(cx, y + s); g.lineTo(cx - s * 0.78, y); g.closePath(); g.fillStyle = "#0b0b0d"; g.fill(); g.lineWidth = s * 0.14; g.strokeStyle = "#fff"; g.stroke(); };
    if (d === 0) { g.beginPath(); g.arc(x, y, s * 0.86, 0, 7); g.fillStyle = "#1fa24a"; g.fill(); g.lineWidth = s * 0.12; g.strokeStyle = "#fff"; g.stroke(); }
    else if (d === 1) { g.fillStyle = "#1d63d8"; g.fillRect(x - s * 0.8, y - s * 0.8, s * 1.6, s * 1.6); g.lineWidth = s * 0.12; g.strokeStyle = "#fff"; g.strokeRect(x - s * 0.8, y - s * 0.8, s * 1.6, s * 1.6); }
    else if (d === 2) dia(x);
    else { dia(x - s * 0.62); dia(x + s * 0.62); }
  }

  // ------------------------------------------------------------------ the renderer
  function create(canvas) {
    const renderer = new T.WebGLRenderer({ canvas, antialias: false, powerPreference: "high-performance", alpha: false });
    if (!renderer.capabilities.isWebGL2) throw new Error("This game needs WebGL 2.");
    renderer.setPixelRatio(1); renderer.autoClear = true; renderer.info.autoReset = false;
    const hdr = !!renderer.extensions.get("EXT_color_buffer_float");
    const scene = new T.Scene();
    const camera = new T.PerspectiveCamera(74, 1.5, 0.12, 24000);
    scene.add(camera);
    const sunLight = new T.DirectionalLight(0xffffff, 3), hemi = new T.HemisphereLight(0xffffff, 0xffffff, 1);
    scene.add(sunLight, sunLight.target, hemi);
    scene.fog = new T.FogExp2(0xffffff, 0.0001);

    // uniforms every world shader shares
    const U = {
      uSun: { value: new T.Vector3(0, 1, 0) }, uSunCol: { value: new T.Vector3(1, 1, 1) }, uAmb: { value: new T.Vector3(0.4, 0.5, 0.7) },
      uFogCol: { value: new T.Vector3(0.7, 0.8, 0.9) }, uFogDen: { value: 0.0001 }, uOv: { value: 0 }, uMe: { value: new T.Vector4() }, uTrackK: { value: 1 }, uMaskT: { value: new T.Vector4() }, uShadeT: { value: new T.Vector4() },
      uBounds: { value: new T.Vector4() }, uMask: { value: null }, uShade: { value: null },
      uPatch: { value: new T.Vector3(0, 0, PATCH_HALF) }, uTreeC: { value: new T.Vector3(1e9, 1e9, TREE_R) }, uTreeline: { value: 1e6 }, uGlit: { value: 1 }, uTime: { value: 0 }, uTreeSnow: { value: 0.7 },
      uForest: { value: new T.Vector4(0, 1, 0, 0) }, uPine: { value: 0 }, uBark: { value: 0 }, uTwig: { value: twigTex() },
    };
    const shader = (vs, fs, extra, opts) => new T.ShaderMaterial(Object.assign({ vertexShader: vs, fragmentShader: fs, uniforms: Object.assign({}, U, extra || {}) }, opts || {}));

    // post
    let W = 2, H = 2, scale = 0.85, rt = null, rtA = null, rtB = null;
    const quad = new T.Mesh(new T.PlaneGeometry(2, 2), null); quad.frustumCulled = false;
    const postScene = new T.Scene(), postCam = new T.OrthographicCamera(-1, 1, 1, -1, 0, 1); postScene.add(quad);
    const postMat = (fs, u) => new T.ShaderMaterial({ vertexShader: POST_VS, fragmentShader: fs, uniforms: u, depthTest: false, depthWrite: false });
    const brightM = postMat(BRIGHT_FS, { tMap: { value: null }, uPx: { value: new T.Vector2() }, uExp: { value: 1 } });
    const blurM = postMat(BLUR_FS, { tMap: { value: null }, uDir: { value: new T.Vector2() } });
    const finalM = postMat(FINAL_FS, { tMap: { value: null }, tBloom: { value: null }, uExp: { value: 0.35 }, uBlur: { value: 0 }, uTime: { value: 0 }, uFlash: { value: 0 }, uAspect: { value: 1.5 }, uGoggle: { value: 1 }, uSharp: { value: 0 }, uSunS: { value: new T.Vector3() }, uSunCol: { value: new T.Vector3() }, uTint: { value: new T.Vector3(1, 1, 1) }, uPx: { value: new T.Vector2() } });
    function targets() {
      for (const r of [rt, rtA, rtB]) if (r) r.dispose();
      const w = Math.max(2, Math.round(W * scale)), h = Math.max(2, Math.round(H * scale));
      const type = hdr ? T.HalfFloatType : T.UnsignedByteType, o = { type, format: T.RGBAFormat, minFilter: T.LinearFilter, magFilter: T.LinearFilter, stencilBuffer: true, depthBuffer: true };
      rt = new T.WebGLRenderTarget(w, h, o); finalM.uniforms.uPx.value.set(1 / w, 1 / h);
      const q = { type, format: T.RGBAFormat, minFilter: T.LinearFilter, magFilter: T.LinearFilter, depthBuffer: false };
      rtA = new T.WebGLRenderTarget(w >> 2, h >> 2, q); rtB = new T.WebGLRenderTarget(w >> 2, h >> 2, q);
    }

    // ---- the first-person kit: board or skis on the snow, gloves on the camera
    const gear = new T.Group(), hands = new T.Group(); scene.add(gear); camera.add(hands);
    const gloveM = new T.MeshStandardMaterial({ color: 0x23272e, roughness: 0.55, metalness: 0.05 });
    const sleeveM = new T.MeshStandardMaterial({ color: 0xc4471c, roughness: 0.85 });
    const poleM = new T.MeshStandardMaterial({ color: 0x9aa3ad, roughness: 0.4, metalness: 0.7 });
    const hand = [-1, 1].map(side => {
      const h = new T.Group();
      const palm = new T.Mesh(new T.SphereGeometry(0.07, 14, 10), gloveM); palm.scale.set(0.95, 0.78, 1.3);
      const thumb = new T.Mesh(new T.SphereGeometry(0.03, 8, 6), gloveM); thumb.position.set(-side * 0.06, 0.012, -0.03); thumb.scale.set(1, 1, 1.5);
      const cuff = new T.Mesh(new T.CylinderGeometry(0.062, 0.078, 0.12, 12), gloveM); cuff.rotation.x = Math.PI / 2; cuff.position.z = 0.12;
      const sleeve = new T.Mesh(new T.CylinderGeometry(0.075, 0.1, 0.7, 12), sleeveM); sleeve.rotation.x = Math.PI / 2; sleeve.position.z = 0.5;
      const pole = new T.Mesh(new T.CylinderGeometry(0.008, 0.007, 1.25, 6), poleM); pole.position.set(0, -0.56, 0.2); pole.rotation.x = -0.33;
      const grip = new T.Mesh(new T.CylinderGeometry(0.016, 0.016, 0.14, 8), gloveM); grip.position.set(0, 0.02, 0); grip.rotation.x = -0.33;
      h.scale.setScalar(0.82); h.add(palm, thumb, cuff, sleeve, pole); grip.visible = false; h.userData = { side, pole, grip }; hands.add(h); return h;
    });
    // ---- the board and the skis: SkiGear's outline, a top sheet painted from the chosen design, a
    // sidewall and a steel edge, and bindings and boots so they read as the rider's own
    const gearKit = {};
    // the base, seen in the air and in a grab: the design's own base colour, with a blaze and chevrons in white
    const baseTex = canvasTex(128, 512, (c) => { c.fillStyle = "#9a9a9a"; c.fillRect(0, 0, 128, 512); c.fillStyle = "#ffffff"; c.beginPath(); c.moveTo(0, 150); c.lineTo(128, 60); c.lineTo(128, 150); c.lineTo(0, 240); c.fill();
      c.strokeStyle = "#ffffff"; c.lineWidth = 14; for (let i = 0; i < 3; i++) { c.beginPath(); c.moveTo(14, 330 + i * 44); c.lineTo(64, 300 + i * 44); c.lineTo(114, 330 + i * 44); c.stroke(); } c.fillStyle = "#3a3a3a"; c.fillRect(0, 0, 6, 512); c.fillRect(122, 0, 6, 512); });
    for (const k of ["board", "ski"]) {
      const S = SkiGear.SHEET[k], cv = document.createElement("canvas"); cv.width = S.w; cv.height = S.h;
      const t = new T.CanvasTexture(cv); t.encoding = T.sRGBEncoding; t.anisotropy = renderer.capabilities.getMaxAnisotropy(); t.flipY = false;
      gearKit[k] = { cv, tex: t, design: null,
        top: new T.MeshStandardMaterial({ map: t, emissiveMap: t, emissive: 0xffffff, emissiveIntensity: 0.12, roughness: 0.38 }),
        base: new T.MeshStandardMaterial({ color: 0x222222, roughness: 0.32, map: baseTex }), side: new T.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5 }),
        accent: new T.MeshStandardMaterial({ color: 0xff9a4d, roughness: 0.42, metalness: 0.15, side: T.DoubleSide }), boot: new T.MeshStandardMaterial({ color: 0x222222, roughness: 0.7 }) };
    }
    const steelM = new T.MeshStandardMaterial({ color: 0xc9ced6, roughness: 0.28, metalness: 0.85 }), rubberM = new T.MeshStandardMaterial({ color: 0x121316, roughness: 0.8 });
    const strapM = new T.MeshStandardMaterial({ color: 0x24272d, roughness: 0.55, metalness: 0.15, side: T.DoubleSide }), pantM = new T.MeshStandardMaterial({ color: 0x2b3442, roughness: 0.9 });
    function deck(kind, len, wid, kickN, kickT, thick, kit) {
      const ski = kind === "ski", NL = ski ? 96 : 84, NW = 4, hw = wid / 2, hl = len / 2, nk = ski ? 0.16 : 0.17, tk = ski ? 0.07 : 0.15, K = kit || gearKit[kind];
      const ts = []; for (let i = 0; i <= NL; i++) { const s = i / NL; ts.push(C.lerp(s, 0.5 - 0.5 * Math.cos(Math.PI * s), 0.6)); }
      const yOf = (t) => kickN * Math.pow(C.clamp(1 - t / nk, 0, 1), 2.2) + kickT * Math.pow(C.clamp((t - (1 - tk)) / tk, 0, 1), 2.2);
      const mk = (pos, uv, idx, mat) => { const g = new T.BufferGeometry(); g.setAttribute("position", new T.BufferAttribute(new Float32Array(pos), 3)); if (uv) g.setAttribute("uv", new T.BufferAttribute(new Float32Array(uv), 2)); g.setIndex(idx); g.computeVertexNormals(); return new T.Mesh(g, mat); };
      const grp = new T.Group();
      { const pos = [], uv = [], idx = [], bpos = [], bidx = [];
        for (let i = 0; i <= NL; i++) for (let j = 0; j <= NW; j++) { const t = ts[i], x = hw * SkiGear.halfWidth(kind, t) * (2 * j / NW - 1), y = yOf(t), z = -hl + t * len; pos.push(x, y, z); bpos.push(x, y - thick, z); uv.push(0.5 + x / wid, t); }
        for (let i = 0; i < NL; i++) for (let j = 0; j < NW; j++) { const a = i * (NW + 1) + j, b = a + NW + 1; idx.push(a, b, a + 1, b, b + 1, a + 1); bidx.push(a, a + 1, b, b, a + 1, b + 1); }
        grp.add(mk(pos, uv, idx, K.top), mk(bpos, uv, bidx, K.base)); }
      for (const [y0, y1, mat, out] of [[0, 0.62, K.side, 0], [0.62, 1, steelM, 0.0015]]) {
        const pos = [], idx = [];
        for (const s of [-1, 1]) { const o = pos.length / 3; for (let i = 0; i <= NL; i++) { const t = ts[i], x = s * (hw * SkiGear.halfWidth(kind, t) + out), y = yOf(t), z = -hl + t * len; pos.push(x, y - thick * y0, z, x, y - thick * y1, z); }
          for (let i = 0; i < NL; i++) { const a = o + i * 2, b = a + 2; if (s > 0) idx.push(a, b, a + 1, b, b + 1, a + 1); else idx.push(a, a + 1, b, b, a + 1, b + 1); } }
        grp.add(mk(pos, null, idx, mat));
      }
      return grp;
    }
    // Fold a group's still meshes into one mesh per material: a cabin is a couple of hundred parts, a
    // binding thirty, and each would otherwise be a draw call.
    const fold = (grp, keep) => {
      grp.updateMatrixWorld(true);
      const fv = new T.Vector3(), inv = new T.Matrix4().copy(grp.matrixWorld).invert(), by = new Map(), m4 = new T.Matrix4(), n3 = new T.Matrix3(), kids = [];
      grp.traverse(o => { if (o.isMesh && !o.userData.live) kids.push(o); });
      for (const o of kids) {
        const geo = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry; m4.multiplyMatrices(inv, o.matrixWorld); n3.getNormalMatrix(m4);
        const P = geo.attributes.position, Nn = geo.attributes.normal, UV = geo.attributes.uv; let b = by.get(o.material); if (!b) by.set(o.material, b = { p: [], n: [], u: [] });
        for (let i = 0; i < P.count; i++) {
          fv.fromBufferAttribute(P, i).applyMatrix4(m4); b.p.push(fv.x, fv.y, fv.z);
          if (Nn) fv.fromBufferAttribute(Nn, i).applyMatrix3(n3).normalize(); else fv.set(0, 1, 0); b.n.push(fv.x, fv.y, fv.z);
          b.u.push(UV ? UV.getX(i) : 0, UV ? UV.getY(i) : 0);
        }
        if (geo !== o.geometry) geo.dispose(); o.parent.remove(o);
      }
      for (const [mat, b] of by) {
        const g2 = new T.BufferGeometry(); if (keep) keep(g2); g2.setAttribute("position", new T.BufferAttribute(new Float32Array(b.p), 3)); g2.setAttribute("normal", new T.BufferAttribute(new Float32Array(b.n), 3)); g2.setAttribute("uv", new T.BufferAttribute(new Float32Array(b.u), 2));
        grp.add(new T.Mesh(g2, mat));
      }
    };
    const part = (grp, geo, mat, x, y, z, rx, ry, rz) => { const m = new T.Mesh(geo, mat); m.position.set(x, y, z); m.rotation.set(rx || 0, ry || 0, rz || 0); grp.add(m); return m; };
    // a snowboard binding with its boot: the foot lies along x (heel at -x), as on a board seen from behind
    function boardBinding(K) {
      const f = new T.Group(), band = (R, tube, arc) => new T.TorusGeometry(R, tube, 6, 14, arc);
      part(f, new T.BoxGeometry(0.3, 0.022, 0.14), strapM, 0, 0.016, 0);                                             // baseplate
      part(f, new T.CylinderGeometry(0.052, 0.052, 0.008, 18), K.accent, 0.01, 0.03, 0);                              // mounting disc
      for (const [dx, dz] of [[0.022, 0.022], [-0.022, 0.022], [0.022, -0.022], [-0.022, -0.022]]) part(f, new T.CylinderGeometry(0.006, 0.006, 0.012, 8), steelM, 0.01 + dx, 0.031, dz);
      part(f, new T.BoxGeometry(0.02, 0.06, 0.15), strapM, -0.152, 0.055, 0);                                        // heel cup
      for (const s of [-1, 1]) part(f, new T.BoxGeometry(0.15, 0.045, 0.012), strapM, -0.08, 0.05, s * 0.074);
      part(f, new T.CylinderGeometry(0.074, 0.084, 0.23, 12, 1, true, Math.PI * 1.08, Math.PI * 0.84), K.accent, -0.055, 0.19, 0, 0, 0, -0.36);   // highback, set well forward (the lean a rider dials in to hold a heel edge)
      part(f, new T.BoxGeometry(0.012, 0.2, 0.05), strapM, -0.136, 0.19, 0, 0, 0, -0.36);                              // highback spine
      part(f, new T.BoxGeometry(0.3, 0.03, 0.112), rubberM, 0.0, 0.043, 0);                                           // boot sole
      part(f, new T.SphereGeometry(0.075, 16, 12), K.boot, 0.015, 0.1, 0).scale.set(1.95, 0.9, 0.76);                  // boot foot
      part(f, new T.SphereGeometry(0.056, 14, 10), rubberM, 0.108, 0.078, 0).scale.set(1.0, 0.82, 0.98);               // toe cap
      part(f, new T.CylinderGeometry(0.06, 0.068, 0.13, 14), K.boot, -0.058, 0.17, 0, 0, 0, -0.32);                    // boot cuff, flexed forward with it
      part(f, new T.BoxGeometry(0.1, 0.012, 0.03), K.accent, 0.03, 0.166, 0, 0, 0, -0.5);                              // tongue
      for (let i = 0; i < 5; i++) part(f, new T.BoxGeometry(0.008, 0.008, 0.062), K.accent, -0.02 + i * 0.024, 0.176 - i * 0.012, 0, 0, 0, -0.5);   // laces
      part(f, new T.CylinderGeometry(0.017, 0.017, 0.012, 12), steelM, -0.082, 0.2, 0.066, Math.PI / 2, 0, 0);          // the dial on the cuff
      const ank = part(f, band(0.082, 0.012, Math.PI), strapM, -0.04, 0.088, 0, 0, Math.PI / 2, 0); ank.scale.set(1, 1, 3.3);     // ankle strap, its pad and its buckle
      part(f, band(0.087, 0.013, Math.PI * 0.5), K.accent, -0.04, 0.088, 0, 0, Math.PI / 2, Math.PI * 0.25).scale.set(1, 1, 2.4);
      part(f, new T.BoxGeometry(0.05, 0.026, 0.016), steelM, -0.04, 0.115, 0.083, 0.5, 0, 0);
      const toe = part(f, band(0.064, 0.01, Math.PI), strapM, 0.098, 0.06, 0, 0, Math.PI / 2, 0); toe.scale.set(1, 1, 2.6);
      part(f, new T.BoxGeometry(0.04, 0.022, 0.014), steelM, 0.098, 0.082, 0.066, 0.5, 0, 0);
      return f;
    }
    // an alpine binding and boot: the foot lies along -z (toe to the ski's tip)
    function skiBinding(K, side) {
      const f = new T.Group();
      part(f, new T.BoxGeometry(0.07, 0.012, 0.56), strapM, 0, 0.01, 0.02);                                          // plate
      part(f, new T.BoxGeometry(0.074, 0.04, 0.085), K.accent, 0, 0.036, -0.2);                                       // toe piece
      part(f, new T.CylinderGeometry(0.037, 0.037, 0.04, 12), strapM, 0, 0.036, -0.245);
      part(f, new T.BoxGeometry(0.078, 0.058, 0.115), K.accent, 0, 0.045, 0.235);                                     // heel piece and its lever
      part(f, new T.BoxGeometry(0.05, 0.018, 0.1), strapM, 0, 0.088, 0.29, -0.5, 0, 0);
      for (const s of [-1, 1]) part(f, new T.BoxGeometry(0.008, 0.012, 0.13), steelM, s * 0.062, 0.03, 0.13, 0.25, 0, 0);   // brake arms
      part(f, new T.BoxGeometry(0.088, 0.03, 0.31), rubberM, 0, 0.031, 0.015);                                        // boot sole
      part(f, new T.SphereGeometry(0.05, 16, 12), K.boot, 0, 0.088, -0.02).scale.set(0.98, 1.0, 2.75);                // shell
      part(f, new T.SphereGeometry(0.046, 12, 10), K.boot, 0, 0.072, -0.118).scale.set(1.0, 0.8, 1.0);
      part(f, new T.CylinderGeometry(0.056, 0.062, 0.21, 14), K.boot, 0, 0.21, 0.045, -0.24, 0, 0);                    // cuff, leaning forward
      part(f, new T.BoxGeometry(0.03, 0.1, 0.012), K.accent, 0, 0.2, -0.012, -0.24, 0, 0);                              // tongue
      for (const [y, z] of [[0.105, -0.075], [0.115, -0.015], [0.19, 0.0], [0.25, 0.012]]) { part(f, new T.BoxGeometry(0.012, 0.014, 0.05), steelM, side * 0.052, y, z, y > 0.15 ? -0.24 : 0, 0, 0); part(f, new T.BoxGeometry(0.06, 0.007, 0.012), strapM, side * 0.022, y + 0.012, z, 0, 0, side * -0.5); }
      part(f, new T.CylinderGeometry(0.06, 0.06, 0.035, 14), K.accent, 0, 0.3, 0.068, -0.24, 0, 0);                    // power strap
      return f;
    }
    // Skis and a board for standing about (the rack by the cabin's window): the same outlines and top
    // sheets as the rider's, in other designs, with plain bindings and no boots. Made once and shared.
    const rackKits = new Map();
    const rackKit = (kind, id) => {
      const key = kind + id; if (rackKits.has(key)) return rackKits.get(key);
      const d = SkiGear.byId(id), t = new T.CanvasTexture(SkiGear.sheet(d.id, kind)); t.encoding = T.sRGBEncoding; t.anisotropy = 8; t.flipY = false;
      const col = (c) => new T.Color(c).convertSRGBToLinear();
      const K = { top: new T.MeshStandardMaterial({ map: t, emissiveMap: t, emissive: 0xffffff, emissiveIntensity: 0.1, roughness: 0.8 }), base: new T.MeshStandardMaterial({ color: col(d.base), roughness: 0.5 }), side: new T.MeshStandardMaterial({ color: col(d.side), roughness: 0.5 }), accent: new T.MeshStandardMaterial({ color: col(d.accent), roughness: 0.45, metalness: 0.15 }) };
      rackKits.set(key, K); return K;
    };
    const rackSki = (id) => {
      const K = rackKit("ski", id), g = deck("ski", 1.68, 0.142, 0.12, 0.03, 0.014, K);
      part(g, new T.BoxGeometry(0.062, 0.012, 0.52), strapM, 0, 0.008, 0.12);                                          // plate
      part(g, new T.BoxGeometry(0.074, 0.042, 0.085), K.accent, 0, 0.033, -0.1); part(g, new T.CylinderGeometry(0.036, 0.036, 0.042, 12), strapM, 0, 0.033, -0.145);   // toe piece
      part(g, new T.BoxGeometry(0.078, 0.06, 0.115), K.accent, 0, 0.04, 0.335); part(g, new T.BoxGeometry(0.05, 0.018, 0.1), strapM, 0, 0.082, 0.39, -0.5, 0, 0);   // heel piece and lever
      for (const e of [-1, 1]) part(g, new T.BoxGeometry(0.008, 0.012, 0.14), steelM, e * 0.066, 0.012, 0.25, -0.2, 0, 0);   // brake arms
      return g;
    };
    const rackBoard = (id) => {
      const K = rackKit("board", id), g = deck("board", 1.6, 0.4, 0.085, 0.07, 0.016, K);
      for (const [z, ry] of [[-0.26, 0.26], [0.27, -0.16]]) {
        const b = new T.Group(); b.position.z = z; b.rotation.y = ry; g.add(b);
        part(b, new T.CylinderGeometry(0.115, 0.115, 0.014, 18), strapM, 0, 0.009, 0); part(b, new T.BoxGeometry(0.3, 0.02, 0.13), strapM, 0, 0.02, 0);     // disc and baseplate
        part(b, new T.BoxGeometry(0.03, 0.2, 0.15), K.accent, -0.15, 0.12, 0, 0, 0, 0.2);                                // highback
        part(b, new T.BoxGeometry(0.05, 0.09, 0.15), strapM, -0.03, 0.065, 0).scale.set(1, 1, 1.05); part(b, new T.BoxGeometry(0.04, 0.06, 0.15), strapM, 0.1, 0.05, 0);   // ankle and toe straps
        part(b, new T.BoxGeometry(0.03, 0.02, 0.02), steelM, -0.03, 0.09, 0.085); part(b, new T.BoxGeometry(0.03, 0.02, 0.02), steelM, 0.1, 0.07, 0.085);    // buckles
      }
      return g;
    };
    const boardMesh = new T.Group();
    boardMesh.add(deck("board", 1.6, 0.4, 0.085, 0.07, 0.016));
    const binds = [];                       // bindings and boots: drawn only when the rider is seen from outside
    // (each deck is folded into one mesh below; its bindings are folded on their own and added after, so they can be hidden)
    const boardBind = new T.Group();
    { const front = boardBinding(gearKit.board); front.rotation.y = 0.26; boardBind.add(front);
      const rear = boardBinding(gearKit.board); rear.position.z = 0.5; rear.rotation.y = -0.16; boardBind.add(rear);
      part(boardMesh, new T.BoxGeometry(0.1, 0.008, 0.1), rubberM, 0.02, 0.006, 0.27);                                // stomp pad
      for (let i = 0; i < 9; i++) part(boardMesh, new T.ConeGeometry(0.008, 0.012, 5), rubberM, 0.02 + (i % 3 - 1) * 0.03, 0.014, 0.27 + (Math.floor(i / 3) - 1) * 0.03); }
    const mkSki = (side) => { const s = new T.Group(); s.add(deck("ski", 1.68, 0.142, 0.12, 0.03, 0.014)); const b = skiBinding(gearKit.ski, side); b.position.z = 0.1; s.userData.bind = b; s.position.x = side * 0.17; return s; };
    const skiL = mkSki(-1), skiR = mkSki(1);
    boardMesh.userData.bind = boardBind;
    for (const o of [boardMesh, skiL, skiR]) { const at = o.position.clone(), b = o.userData.bind; o.position.set(0, 0, 0); fold(o); fold(b); o.add(b); binds.push(b); o.position.copy(at); }
    const boardDeck = new T.Group(); for (const c of boardMesh.children.slice()) if (c !== boardBind) boardDeck.add(c); boardMesh.add(boardDeck);      // from the rider's eyes the deck is set forward, to be seen; from outside it is moved back under the feet
    // snow that has stuck: packed round the bindings and lying on the nose and tail
    { const snowM = new T.MeshStandardMaterial({ color: 0xf4f7fc, roughness: 1 }), lump = (o, x, y, z, sx, sy, sz) => { const m = new T.Mesh(new T.SphereGeometry(1, 8, 6), snowM); m.position.set(x, y, z); m.scale.set(sx, sy, sz); o.add(m); };
      for (const [x, z, sx, sz] of [[-0.06, -0.14, 0.05, 0.035], [0.07, 0.13, 0.045, 0.03], [-0.07, 0.4, 0.04, 0.05], [0.06, 0.62, 0.05, 0.03], [0.0, -0.42, 0.07, 0.05], [-0.04, 0.8, 0.06, 0.045], [0.05, -0.3, 0.03, 0.04]]) lump(boardMesh, x, 0.012, z, sx, 0.012, sz);
      for (const o of [skiL, skiR]) for (const [z, sz] of [[-0.42, 0.06], [0.34, 0.05], [-0.16, 0.03]]) lump(o, 0, 0.012, z, 0.03, 0.01, sz); }
    gear.add(boardMesh, skiL, skiR);
    // ---- the rider's whole figure, shown only when the view pulls out behind them in the air. It turns
    // about its middle (meIn hangs below the pivot), and wears the real board or skis.
    const ghostG = new T.Group(), ghostIn = new T.Group(), ghostKit = {}, GZ = new T.Vector3(0, 0, 1); ghostG.add(ghostIn); ghostG.visible = false; scene.add(ghostG);
    const me = new T.Group(), meIn = new T.Group(), ME_MID = 0.85; meIn.position.y = -ME_MID; me.add(meIn); me.visible = false; scene.add(me);
    const meKit = {};
    const riderJ = { hip: [0, 0, 0], sh: [0, 0, 0], head: [0, 0, 0], knee: [0, 0, 0], foot: [0, 0, 0], elbow: [[0, 0, 0], [0, 0, 0]], hand: [[0, 0, 0], [0, 0, 0]] };
    const rider = typeof SkiRider !== "undefined" ? SkiRider.create(T, "ski/rider/rider.gltf", (R) => { for (const k in meKit) for (const m of meKit[k].children) m.visible = false; R.setColors(jm.color.getHex(), pm.color.getHex(), g.look); }) : null;
    if (rider) meIn.add(rider.group);
    function poseRider(kit) {                      // the same blend of poses the drawn figure makes, handed to the model as joints
      const P = ME_POSE[kit === "ski" ? "ski" : "board"], b = P.base, mix3 = (key, out, i) => { const a = i == null ? b[key] : b[key][i]; for (let c = 0; c < 3; c++) { let v = a[c]; for (let m = 0; m < 4; m++) { const o = P.list[m][key]; if (o) v += mp.v[m] * ((i == null ? o : o[i])[c] - a[c]); } out[c] = v; } };
      for (const key of ["hip", "sh", "head", "knee", "foot"]) mix3(key, riderJ[key]);
      for (const i of [0, 1]) { mix3("elbow", riderJ.elbow[i], i); mix3("hand", riderJ.hand[i], i); }
      rider.pose(riderJ, b.turn || 0, kit);
    }
    // A scarf that streams out behind the figure: a ribbon of a few pieces, laid out afresh each frame from
    // the neck back along the way the air is passing, flapping more toward its end.
    const SCARF_N = 18, SCARF_L = 0.052, FRINGE = 9, SV = (SCARF_N + 1) * 2 + FRINGE * 4, scarfPos = new Float32Array(SV * 3), scarfCol = new Float32Array(SV * 3), scarfUV = new Float32Array(SV * 2), scarfGeo = new T.BufferGeometry(), scarfC = [0.1, 0.42, 0.5, 0.93, 0.93, 0.9];      // scarfC: its two colours (the outfit sets them)
    { const idx = []; for (let i = 0; i < SCARF_N; i++) { const a = i * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
      for (let i = 0; i <= SCARF_N; i++) { scarfUV[i * 4] = 0; scarfUV[i * 4 + 1] = i * 0.5; scarfUV[i * 4 + 2] = 1; scarfUV[i * 4 + 3] = i * 0.5; }
      // the fringe: a row of tassels off the last edge, each a sliver of its own
      for (let k = 0; k < FRINGE; k++) { const a = (SCARF_N + 1) * 2 + k * 4; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); for (let q = 0; q < 4; q++) { scarfUV[(a + q) * 2] = 0.5; scarfUV[(a + q) * 2 + 1] = 0.26; } }
      scarfGeo.setAttribute("position", new T.BufferAttribute(scarfPos, 3).setUsage(T.DynamicDrawUsage)); scarfGeo.setAttribute("color", new T.BufferAttribute(scarfCol, 3).setUsage(T.DynamicDrawUsage)); scarfGeo.setAttribute("uv", new T.BufferAttribute(scarfUV, 2)); scarfGeo.setIndex(idx); }
    // knitting: columns of stitches, each a little V, lighter on its ridge and dark between
    const knitTex = canvasTex(64, 64, (c) => { c.fillStyle = "#8f8f8f"; c.fillRect(0, 0, 64, 64); for (let x = 0; x < 8; x++) { c.fillStyle = "#6a6a6a"; c.fillRect(x * 8, 0, 1.5, 64); for (let y = 0; y < 8; y++) { c.strokeStyle = "#f4f4f4"; c.lineWidth = 2.2; c.lineCap = "round"; c.beginPath(); c.moveTo(x * 8 + 1.8, y * 8 + 1); c.lineTo(x * 8 + 4.6, y * 8 + 6); c.lineTo(x * 8 + 7.2, y * 8 + 1); c.stroke(); } } });
    knitTex.wrapS = knitTex.wrapT = T.RepeatWrapping; knitTex.repeat.set(1.5, 1); knitTex.encoding = T.LinearEncoding;
    const scarf = new T.Mesh(scarfGeo, new T.MeshBasicMaterial({ vertexColors: true, side: T.DoubleSide, map: knitTex })); scarf.frustumCulled = false; scarf.visible = false; scene.add(scarf);
    const scarfV = new T.Vector3(), scN = new Float32Array((SCARF_N + 1) * 3), scO = new Float32Array((SCARF_N + 1) * 3), scT = new T.Vector3(), scW = new T.Vector3(), scU = new T.Vector3(); let scarfT = 0, scarfOn = false;
    // The scarf is a chain: its first link is tied at the neck and each of the others is carried by its own
    // motion, slowed by the air, pulled down a little, shaken more the faster the rider goes, and held to the
    // link before it. So it trails back at speed, swings wide when the rider turns, and hangs when they stop.
    function flyScarf(r, time) {
      scarf.visible = me.visible && !g.visit && !g.cat; U.uMe.value.set(r.x, r.z, Math.max(0, r.y - g.world.height(r.x, r.z)), scarf.visible && !r.lift ? 1 : 0);
      if (!scarf.visible) { scarfOn = false; return; }
      const dt = C.clamp(time - scarfT, 0, 0.05); scarfT = time;
      const hs = Math.hypot(r.vx, r.vz), wk = Math.min(1, hs / 9), bx = hs > 0.5 ? -r.vx / hs : -Math.sin(r.yaw), bz = hs > 0.5 ? -r.vz / hs : Math.cos(r.yaw);
      if (rider && rider.ready && rider.neck(scarfV)) scarfV.y += 0.03; else scarfV.set(0, 0.4, 0).applyQuaternion(me.quaternion).add(me.position);
      scarfV.x += bx * 0.07; scarfV.z += bz * 0.07;
      if (!scarfOn || Math.hypot(scN[0] - scarfV.x, scN[2] - scarfV.z) > 3) { scarfOn = true; for (let i = 0; i <= SCARF_N; i++) { scN[3 * i] = scO[3 * i] = scarfV.x + bx * i * SCARF_L; scN[3 * i + 1] = scO[3 * i + 1] = scarfV.y - i * 0.01; scN[3 * i + 2] = scO[3 * i + 2] = scarfV.z + bz * i * SCARF_L; } }
      scN[0] = scarfV.x; scN[1] = scarfV.y; scN[2] = scarfV.z;
      const keep = Math.exp(-dt * 5.5), fall = 7 * (1 - 0.8 * wk);
      for (let i = 1; i <= SCARF_N; i++) {
        const o = 3 * i, u = i / SCARF_N, sh = wk * u * 26 * dt * dt;
        for (let c = 0; c < 3; c++) { const p = scN[o + c], v = (p - scO[o + c]) * keep; scO[o + c] = p; scN[o + c] = p + v; }
        scN[o + 1] += (-fall + wk * 2.2 * Math.sin(time * 9.3 - i * 0.8)) * dt * dt + sh * Math.sin(time * 15 - i * 1.1) * 0.5;
        scN[o] += -bz * sh * Math.sin(time * 12.1 - i * 0.9 + 1.3); scN[o + 2] += bx * sh * Math.sin(time * 12.1 - i * 0.9 + 1.3);
      }
      for (let pass = 0; pass < 2; pass++) for (let i = 1; i <= SCARF_N; i++) {
        const o = 3 * i, dx = scN[o] - scN[o - 3], dy = scN[o + 1] - scN[o - 2], dz = scN[o + 2] - scN[o - 1], d = Math.hypot(dx, dy, dz) || 1e-6, k = SCARF_L / d;
        scN[o] = scN[o - 3] + dx * k; scN[o + 1] = scN[o - 2] + dy * k; scN[o + 2] = scN[o - 1] + dz * k;
      }
      const k = 0.5 / litExp, su = U.uSun.value, sl = Math.hypot(su.x, su.y, su.z) || 1; scarf.material.color.setRGB(k, k, k);
      for (let i = 0; i <= SCARF_N; i++) {
        const o = 3 * i, a = Math.max(0, i - 1) * 3, b = Math.min(SCARF_N, i + 1) * 3, u = i / SCARF_N;
        scT.set(scN[b] - scN[a], scN[b + 1] - scN[a + 1], scN[b + 2] - scN[a + 2]).normalize(); scW.set(0, 1, 0).addScaledVector(scT, -scT.y); if (scW.lengthSq() < 1e-4) scW.set(1, 0, 0); scW.normalize();
        scW.applyAxisAngle(scT, u * (0.9 * Math.sin(time * 3.1 - i * 0.45) + 0.5 * Math.sin(time * 1.3 + i * 0.3)) * (0.4 + 0.6 * wk));      // it twists along its length
        scU.crossVectors(scT, scW); const lit = 0.5 + 0.5 * Math.abs(scU.x * su.x + scU.y * su.y + scU.z * su.z) / sl, hw = 0.056 * (1 - 0.1 * u) * (i === 0 ? 0.6 : 1), q = i * 6;
        scarfPos[q] = scN[o] + scW.x * hw; scarfPos[q + 1] = scN[o + 1] + scW.y * hw; scarfPos[q + 2] = scN[o + 2] + scW.z * hw; scarfPos[q + 3] = scN[o] - scW.x * hw; scarfPos[q + 4] = scN[o + 1] - scW.y * hw; scarfPos[q + 5] = scN[o + 2] - scW.z * hw;
        const o2 = (i % 6) >= 4 || i >= SCARF_N - 1 ? 3 : 0, cr = scarfC[o2] * lit, cg = scarfC[o2 + 1] * lit, cb = scarfC[o2 + 2] * lit; scarfCol[q] = scarfCol[q + 3] = cr; scarfCol[q + 1] = scarfCol[q + 4] = cg; scarfCol[q + 2] = scarfCol[q + 5] = cb;
        if (i === SCARF_N) for (let f = 0; f < FRINGE; f++) {          // the tassels hang off the end, each swinging a little on its own
          const a = ((SCARF_N + 1) * 2 + f * 4) * 3, at = (f + 0.5) / FRINGE * 2 - 1, wg = Math.sin(time * 9 + f * 1.7) * 0.012 * (0.3 + wk), len = 0.075 + 0.012 * Math.sin(f * 2.3), tw = hw / FRINGE * 0.62;
          const bx2 = scN[o] + scW.x * hw * at, by2 = scN[o + 1] + scW.y * hw * at, bz2 = scN[o + 2] + scW.z * hw * at, ex = scT.x * len + scU.x * wg + scW.x * at * 0.012, ey = scT.y * len + scU.y * wg - 0.02 * (1 - wk), ez = scT.z * len + scU.z * wg + scW.z * at * 0.012;
          scarfPos[a] = bx2 + scW.x * tw; scarfPos[a + 1] = by2 + scW.y * tw; scarfPos[a + 2] = bz2 + scW.z * tw; scarfPos[a + 3] = bx2 - scW.x * tw; scarfPos[a + 4] = by2 - scW.y * tw; scarfPos[a + 5] = bz2 - scW.z * tw;
          scarfPos[a + 6] = bx2 + ex + scW.x * tw * 0.5; scarfPos[a + 7] = by2 + ey + scW.y * tw * 0.5; scarfPos[a + 8] = bz2 + ez + scW.z * tw * 0.5; scarfPos[a + 9] = bx2 + ex - scW.x * tw * 0.5; scarfPos[a + 10] = by2 + ey - scW.y * tw * 0.5; scarfPos[a + 11] = bz2 + ez - scW.z * tw * 0.5;
          for (let v = 0; v < 4; v++) { scarfCol[a + v * 3] = scarfC[3] * lit; scarfCol[a + v * 3 + 1] = scarfC[4] * lit; scarfCol[a + v * 3 + 2] = scarfC[5] * lit; }
        }
      }
      scarfGeo.attributes.position.needsUpdate = true; scarfGeo.attributes.color.needsUpdate = true;
    }
    const jm = new T.MeshLambertMaterial({ color: 0xc4471c, morphTargets: true, morphNormals: true }), pm = new T.MeshLambertMaterial({ color: 0x222a36, morphTargets: true, morphNormals: true });      // the rider's own jacket and pants (setOutfit)
    { const F = figureParts(true), rm = new T.MeshLambertMaterial({ color: 0xffffff, vertexColors: true, morphTargets: true, morphNormals: true });
      for (const k in F) { const grp = new T.Group(); grp.add(new T.Mesh(F[k].jacket, jm), new T.Mesh(F[k].pants, pm), new T.Mesh(F[k].rest, rm)); for (const m of grp.children) m.frustumCulled = false; meIn.add(grp); meKit[k] = grp; }
      // the ghost of a race's best run: the same figure, pale and see-through, on a plain board or skis
      const gm = new T.MeshBasicMaterial({ color: 0xbfe6ff, transparent: true, opacity: 0.42, depthWrite: false });
      for (const k in F) {
        const grp = new T.Group(); grp.add(new T.Mesh(F[k].jacket, gm), new T.Mesh(F[k].pants, gm), new T.Mesh(F[k].rest, gm));
        if (k === "ski") for (const s of [-1, 1]) grp.add(new T.Mesh(new T.BoxGeometry(0.1, 0.02, 1.7).translate(s * 0.14, 0.01, -0.1), gm)); else grp.add(new T.Mesh(new T.BoxGeometry(0.28, 0.025, 1.5).translate(0, 0.012, -0.25), gm));
        for (const m of grp.children) { m.frustumCulled = false; m.renderOrder = 3; } grp.visible = false; ghostIn.add(grp); ghostKit[k] = grp;
      } }
    const meN = new T.Vector3(0, 1, 0), meQ3 = new T.Quaternion(); let sprayAir = false, sprayBurst = 0;
    const meQ = new T.Quaternion(), meQ2 = new T.Quaternion(), AX = new T.Vector3(1, 0, 0);
    // o: { x, y, z, yaw, lean, down, kit } from SkiCore.ghostAt, or null for no ghost
    const setGhost = function (o) {
      ghostG.visible = !!o; if (!o) return;
      ghostKit.ski.visible = o.kit === "ski"; ghostKit.board.visible = o.kit !== "ski";
      ghostG.quaternion.setFromAxisAngle(T.Object3D.DefaultUp, -o.yaw);
      if (o.down) ghostG.quaternion.multiply(meQ2.setFromAxisAngle(AX, -Math.PI / 2)); else if (o.lean) ghostG.quaternion.multiply(meQ2.setFromAxisAngle(GZ, -o.lean * 0.5));
      ghostG.position.set(o.x, o.y + (o.down ? 0.3 : 0.04), o.z);
      if (camera.position.distanceToSquared(ghostG.position) < 12) ghostG.visible = false;      // on top of the rider it would fill the view
    };
    const ghostInfo = () => ({ on: ghostG.visible, at: ghostG.position.toArray() });
    // ---- the rider's own legs, so the boots are worn: a thigh and a shin from the hips under the
    // camera to each boot, with the knee found each frame (two-bone IK, in the gear's own space)
    const legM = new T.MeshStandardMaterial({ color: 0x222a36, roughness: 0.92 });
    const legs = [0, 1].map(() => {
      const tube = (rb, rt) => { const m = new T.Mesh(new T.CylinderGeometry(rt, rb, 1, 14, 1, true), legM); m.frustumCulled = false; gear.add(m); return m; };
      const knee = new T.Mesh(new T.SphereGeometry(0.052, 14, 10), legM), hem = new T.Mesh(new T.CylinderGeometry(0.074, 0.078, 0.06, 14), legM); knee.frustumCulled = hem.frustumCulled = false; gear.add(knee, hem);
      return { shin: tube(0.072, 0.05), thigh: tube(0.051, 0.062), knee, hem };
    });
    const LEG = { thigh: 0.52, shin: 0.495, a: new T.Vector3(), h: new T.Vector3(), k: new T.Vector3(), d: new T.Vector3(), p: new T.Vector3(), up: new T.Vector3(0, 1, 0) };
    const span = (m, a, b) => { LEG.d.subVectors(b, a); const l = LEG.d.length() || 1e-3; m.position.addVectors(a, b).multiplyScalar(0.5); m.quaternion.setFromUnitVectors(LEG.up, LEG.d.multiplyScalar(1 / l)); m.scale.set(1, l, 1); };
    // kit: "ski" or "board"; yaw: the way the body faces; drop: how far the hips sit under the eyes
    function updateLegs(kit, yaw, drop) {
      const ski = kit === "ski", rx = Math.cos(yaw), rz = Math.sin(yaw), fx = Math.sin(yaw), fz = -Math.cos(yaw);
      gear.updateMatrixWorld(true);
      for (let i = 0; i < 2; i++) {
        const lg = legs[i], side = i ? 1 : -1, A = LEG.a, H = LEG.h, K = LEG.k;
        if (ski) { A.set(0, 0.3, 0.17).applyMatrix4((i ? skiR : skiL).matrix); }
        else { A.set(-0.082, 0.25, 0).applyAxisAngle(LEG.up, i ? -0.16 : 0.26); if (i) A.z += 0.5; A.applyMatrix4(boardMesh.matrix); }
        H.set(camera.position.x + rx * side * 0.12 + fx * 0.1, camera.position.y - drop, camera.position.z + rz * side * 0.12 + fz * 0.1); gear.worldToLocal(H);
        // the gear is drawn ahead of the feet and larger than life, so the legs are as long as the gap asks: nearly straight, the knee a little up
        const D = LEG.d.subVectors(H, A), dist = D.length() || 1e-3, l1 = dist * LEG.thigh, l2 = dist * LEG.shin;
        const x = C.clamp((l2 * l2 - l1 * l1 + dist * dist) / (2 * dist), 0, l2), hgt = Math.sqrt(Math.max(0, l2 * l2 - x * x));
        D.multiplyScalar(1 / dist);
        const P = LEG.p.set(ski ? side * 0.15 : 0.45, 1, ski ? -0.55 : -0.25); P.addScaledVector(D, -P.dot(D)).normalize();   // knees bend up and forward (over the toes on a board)
        K.copy(A).addScaledVector(D, x).addScaledVector(P, hgt);
        lg.knee.position.copy(K); lg.hem.position.copy(A); lg.hem.quaternion.setFromUnitVectors(LEG.up, LEG.d.subVectors(K, A).normalize());
        span(lg.shin, A, K); span(lg.thigh, K, H);
      }
    }
    // paint a design (SkiGear) onto the board or the skis, and colour the fittings to match
    const setDesign = function (kind, id) {
      const k = kind === "ski" ? "ski" : "board", K = gearKit[k], d = SkiGear.byId(id);
      if (K.design === d.id) return; K.design = d.id;
      SkiGear.paint(K.cv.getContext("2d"), K.cv.width, K.cv.height, d.id, k); K.tex.needsUpdate = true;
      K.base.color.set(d.base).convertSRGBToLinear().multiplyScalar(1.6).addScalar(0.05); K.side.color.set(d.side).convertSRGBToLinear(); K.accent.color.set(d.accent).convertSRGBToLinear(); K.boot.color.set(d.boot).convertSRGBToLinear();
    };
    setDesign("board", SkiGear.DESIGNS[0].id); setDesign("ski", SkiGear.DESIGNS[0].id);
    // ---- photographs (logs, the server) and the cabin's indoor materials. The indoor ones are unlit and
    // held at one screen brightness whatever the day's exposure, so the room always looks lamp-lit.
    const photo = (name, opt) => { const t = new T.TextureLoader().load("ski/img/" + name); t.encoding = T.sRGBEncoding; t.anisotropy = 4; Object.assign(t, opt || {}); return t; };
    const logTex = photo("logs.jpg", { wrapS: T.MirroredRepeatWrapping }), logEndTex = photo("log-end.jpg"), serverTex = photo("server.png"), serverShackTex = photo("server-shack.png");
    const logM = new T.MeshStandardMaterial({ map: logTex, color: 0xffffff, emissiveMap: logTex, emissive: new T.Color(0.5, 0.36, 0.24), roughness: 0.93, side: T.DoubleSide }), logEndM = new T.MeshStandardMaterial({ map: logEndTex, emissiveMap: logEndTex, emissive: new T.Color(0.4, 0.3, 0.2), roughness: 0.95, side: T.DoubleSide });
    logM.color.setScalar(1.5); logEndM.color.setScalar(1.4);
    const smokeTex = canvasTex(64, 64, (c) => { const gr = c.createRadialGradient(32, 32, 2, 32, 32, 31); gr.addColorStop(0, "rgba(255,255,255,0.9)"); gr.addColorStop(0.5, "rgba(255,255,255,0.35)"); gr.addColorStop(1, "rgba(255,255,255,0)"); c.fillStyle = gr; c.fillRect(0, 0, 64, 64); });
    const lit = [], LIT = 0.62; let litExp = 0.3;
    const relight = (m) => { const u = m.userData, k = u.k * LIT / litExp; m.color.setRGB(u.tint[0] * k, u.tint[1] * k, u.tint[2] * k); };
    const litMat = (opts, k, tint, sprite) => { const m = sprite ? new T.SpriteMaterial(opts) : new T.MeshBasicMaterial(opts); m.userData = { k: k || 1, tint: tint || [1, 1, 1] }; lit.push(m); relight(m); return m; };
    const camT = new T.PerspectiveCamera();
    // a waffle for the right hand, and the chair's safety bar for the lift ride
    const waffleTex = (drizzle) => canvasTex(128, 128, (c) => {
      c.fillStyle = "#d9982f"; c.fillRect(0, 0, 128, 128); c.strokeStyle = "#a9691a"; c.lineWidth = 7;
      for (let i = 0; i <= 4; i++) { c.beginPath(); c.moveTo(i * 32, 0); c.lineTo(i * 32, 128); c.moveTo(0, i * 32); c.lineTo(128, i * 32); c.stroke(); }
      c.strokeStyle = drizzle; c.lineWidth = 9; c.lineCap = "round"; c.beginPath(); for (let i = 0; i < 7; i++) { c.moveTo(-10, 8 + i * 20); c.bezierCurveTo(40, i * 20 - 14, 80, 34 + i * 20, 138, 6 + i * 20); } c.stroke();
    });
    const waffleM = { chocolate: new T.MeshStandardMaterial({ map: waffleTex("#3a1d0c"), roughness: 0.6 }), maple: new T.MeshStandardMaterial({ map: waffleTex("#c9741a"), roughness: 0.35 }) };
    const waffleSide = new T.MeshStandardMaterial({ color: 0xb9781f, roughness: 0.8 });
    const waffle = new T.Mesh(new T.BoxGeometry(0.2, 0.035, 0.2), [waffleSide, waffleSide, waffleM.chocolate, waffleSide, waffleSide, waffleSide]);
    waffle.position.set(-0.03, 0.075, -0.07); waffle.rotation.set(0.5, 0.3, 0); waffle.scale.setScalar(0.8); waffle.visible = false; hand[1].add(waffle);
    // The chair seen close: bent steel tube for the hanger and the bail round the seat, a slatted seat
    // and back with some scoop to them, arm loops at the ends; and the restraint bar, which swings on
    // the bail's top tube and carries the lap bar, two drop posts and the footrest right across.
    // Chair axes: the cable grip is the origin, the seat is SEAT_DROP below it, the riders face -z.
    const chairM = new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.45 });
    const BAR_PIVOT = [0, -1.6, 0.32], BAR_UP = 1.75, STEEL = [0.3, 0.33, 0.37], PAD = [0.035, 0.04, 0.045], SLAT = [0.1, 0.11, 0.12];
    const mergeC = (parts) => {
      let n = 0; const list = parts.map(([geo, col]) => { const q = geo.index ? geo.toNonIndexed() : geo; n += q.attributes.position.count; return [q, col]; });
      const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), colA = new Float32Array(n * 3); let o = 0;
      for (const [q, c] of list) { pos.set(q.attributes.position.array, o * 3); nor.set(q.attributes.normal.array, o * 3); for (let i = 0; i < q.attributes.position.count; i++) colA.set(c, (o + i) * 3); o += q.attributes.position.count; }
      const out = new T.BufferGeometry(); out.setAttribute("position", new T.BufferAttribute(pos, 3)); out.setAttribute("normal", new T.BufferAttribute(nor, 3)); out.setAttribute("color", new T.BufferAttribute(colA, 3)); return out;
    };
    const pipe = (pts, r, segs) => new T.TubeGeometry(new T.CatmullRomCurve3(pts.map(q => new T.Vector3(q[0], q[1], q[2])), false, "centripetal"), segs, r, 6, false);
    const slat = (w, h, d, y, z, rx) => new T.BoxGeometry(w, h, d).rotateX(rx).translate(0, y, z);
    const rod = (r, len, x, y, z) => new T.CylinderGeometry(r, r, len, 8).rotateZ(Math.PI / 2).translate(x, y, z);
    const chairHiGeo = (() => {
      const P = [[pipe([[0, 0, 0], [0, -0.55, 0], [0, -1.05, 0.05], [0, -1.42, 0.24], [0, -1.6, 0.32]], 0.04, 14), STEEL], [new T.BoxGeometry(0.11, 0.17, 0.4).translate(0, 0.03, 0), STEEL], [new T.BoxGeometry(0.16, 0.07, 0.16).translate(0, -0.1, 0), STEEL]];
      const half = [[-1.05, -2.62, -0.24], [-1.05, -2.64, 0.16], [-1.05, -2.52, 0.36], [-1.05, -2.02, 0.41], [-1.05, -1.73, 0.37], [-0.94, -1.6, 0.32]];
      P.push([pipe(half.concat(half.slice().reverse().map(q => [-q[0], q[1], q[2]])), 0.03, 56), STEEL]);
      for (const sx of [-1, 1]) {
        P.push([pipe([[sx * 1.05, -2.27, 0.4], [sx * 1.05, -2.25, -0.08], [sx * 1.05, -2.33, -0.24], [sx * 1.05, -2.6, -0.26]], 0.023, 12), STEEL]);
        P.push([new T.BoxGeometry(0.05, 0.035, 0.34).translate(sx * 1.05, -2.225, 0.12), PAD]);                         // arm pad
        P.push([new T.BoxGeometry(0.04, 0.04, 0.56).translate(sx * 0.55, -2.61, 0.02), STEEL]);                          // rails under the slats
      }
      [[-0.235, -2.59, -0.42], [-0.12, -2.558, -0.1], [0, -2.552, 0], [0.12, -2.548, 0.06], [0.235, -2.525, 0.3]].forEach(([z, y, rx]) => P.push([slat(2.04, 0.032, 0.105, y, z, -rx), SLAT]));
      [[-2.36, 0.335], [-2.2, 0.362], [-2.04, 0.388]].forEach(([y, z]) => P.push([slat(2.04, 0.115, 0.03, y, z, -0.16), SLAT]));
      return mergeC(P);
    })();
    const barGeo = (() => {                 // about its pivot: down the sides, across the laps, and the footrest below
      const half = [[-1.0, 0, 0], [-1.0, -0.1, -0.4], [-1.0, -0.38, -0.73], [-0.9, -0.5, -0.8]];
      const P = [[pipe(half.concat(half.slice().reverse().map(q => [-q[0], q[1], q[2]])), 0.022, 44), STEEL]];
      for (const sx of [-1, 1]) {
        P.push([pipe([[sx * 0.26, -0.5, -0.8], [sx * 0.26, -0.95, -0.9], [sx * 0.26, -1.4, -0.94]], 0.02, 8), STEEL]);
        P.push([rod(0.03, 0.16, sx * 0.26, -0.5, -0.8), PAD]);                                                          // the hand grip on the lap bar
        for (const x of [0.24, 0.78]) P.push([rod(0.034, 0.3, sx * x, -1.4, -0.94), PAD]);                               // rubber treads
        P.push([rod(0.03, 0.03, sx * 1.0, -1.4, -0.94), PAD]);
      }
      P.push([rod(0.02, 2.0, 0, -1.4, -0.94), STEEL]);
      return mergeC(P);
    })();
    const chairBar = new T.Group(), barArm = new T.Mesh(barGeo, chairM); barArm.position.set(0, C.SEAT_DROP + BAR_PIVOT[1], BAR_PIVOT[2]); chairBar.add(barArm); chairBar.visible = false; scene.add(chairBar);
    const CHAIR_HI = 40, CHAIR_NEAR = 95, barL = new T.Matrix4(), barR = new T.Matrix4();

    // ---- spray and snowfall
    const SPRAY = 3200, sp = { pos: new Float32Array(SPRAY * 3), ps: new Float32Array(SPRAY * 3), kind: new Uint8Array(SPRAY), vel: new Float32Array(SPRAY * 3), life: new Float32Array(SPRAY), max: new Float32Array(SPRAY), size: new Float32Array(SPRAY), next: 0, acc: 0 };
    const sprayGeo = new T.BufferGeometry();
    sprayGeo.setAttribute("position", new T.BufferAttribute(sp.pos, 3).setUsage(T.DynamicDrawUsage)); sprayGeo.setAttribute("aPS", new T.BufferAttribute(sp.ps, 3).setUsage(T.DynamicDrawUsage));
    const sprayM = new T.ShaderMaterial({ vertexShader: SPRAY_VS, fragmentShader: SPRAY_FS, uniforms: { uScale: { value: 600 }, uCol: { value: new T.Vector3(1, 1, 1) } }, transparent: true, depthWrite: false });
    const spray = new T.Points(sprayGeo, sprayM); spray.frustumCulled = false; spray.renderOrder = 5; scene.add(spray);
    // Seen from outside, a hard turn throws a sheet of snow off the edge: a ribbon whose foot stays where the
    // edge cut and whose top is flung out and up, falls back, and breaks into holes as it thins.
    const SHEET_N = 72, sheet = { pos: new Float32Array(SHEET_N * 6), a: new Float32Array(SHEET_N * 8), vel: new Float32Array(SHEET_N * 3), life: new Float32Array(SHEET_N), a0: new Float32Array(SHEET_N), head: 0, u: 0, on: false };
    const sheetGeo = new T.BufferGeometry();
    { const idx = []; for (let i = 0; i < SHEET_N; i++) { const a = i * 2, b = ((i + 1) % SHEET_N) * 2; idx.push(a, a + 1, b, a + 1, b + 1, b); }
      for (let i = 0; i < SHEET_N; i++) { sheet.a[i * 8 + 1] = 0; sheet.a[i * 8 + 5] = 1; }
      sheetGeo.setAttribute("position", new T.BufferAttribute(sheet.pos, 3).setUsage(T.DynamicDrawUsage)); sheetGeo.setAttribute("aA", new T.BufferAttribute(sheet.a, 4).setUsage(T.DynamicDrawUsage)); sheetGeo.setIndex(idx); }
    const sheetM = new T.ShaderMaterial({ vertexShader: `attribute vec4 aA; varying vec4 vA; void main() { vA = aA; gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.); }`,
      fragmentShader: GL_COMMON + `varying vec4 vA; uniform vec3 uCol;
        void main() { float v = vA.y, age = vA.z, n = vn(vec2(vA.w * 2.2, v * 4. - age * 3.)) * 0.6 + vn(vec2(vA.w * 6.5, v * 11. - age * 5.)) * 0.4;
          float a = vA.x * (1. - age) * pow(1. - v, 0.7) * smoothstep(0., 0.12, v) * smoothstep(-0.25, 0.3, n - 0.2 - 0.5 * max(v, age));
          if (a < 0.004) discard; gl_FragColor = vec4(uCol * (0.82 + 0.3 * v), min(a, 0.92)); }`,
      uniforms: Object.assign({}, U, { uCol: sprayM.uniforms.uCol }), transparent: true, depthWrite: false, side: T.DoubleSide });
    const sheetMesh = new T.Mesh(sheetGeo, sheetM); sheetMesh.frustumCulled = false; sheetMesh.renderOrder = 5; scene.add(sheetMesh);
    function throwSheet(r, dt) {
      const S = sheet, seen = g.view !== "eye" && !g.menu && !g.visit && !g.cat; sheetMesh.visible = seen; if (!seen || !(dt > 0)) return;
      dt = Math.min(dt, 0.05);
      for (let i = 0; i < SHEET_N; i++) {
        if (S.life[i] <= 0) continue;
        S.life[i] -= dt; const o = i * 6 + 3, d = Math.exp(-dt * 1.7), age = 1 - Math.max(0, S.life[i]) / 0.95;
        S.vel[i * 3] *= d; S.vel[i * 3 + 2] *= d; S.vel[i * 3 + 1] = S.vel[i * 3 + 1] * d - 5.2 * dt;
        S.pos[o] += S.vel[i * 3] * dt; S.pos[o + 1] = Math.max(S.pos[i * 6 + 1] + 0.03, S.pos[o + 1] + S.vel[i * 3 + 1] * dt); S.pos[o + 2] += S.vel[i * 3 + 2] * dt;
        S.a[i * 8] = S.a[i * 8 + 4] = S.life[i] > 0 ? S.a0[i] : 0; S.a[i * 8 + 2] = S.a[i * 8 + 6] = age;
      }
      const amount = r.lift || r.crash || r.air ? 0 : r.spray * Math.min(1, r.speed / 6), live = amount > 0.12;
      if (live || S.on) {
        const i = S.head; S.head = (i + 1) % SHEET_N; S.u += 0.16;
        const fx = Math.sin(r.yaw), fz = -Math.cos(r.yaw), rx = -fz, rz = fx, out = r.brake > 0.3 ? 0 : (r.lean > 0 ? -1 : 1), pow = 0.55 + (1 - r.groom) * 0.9, wide = r.kit === "ski" ? 0.3 : 0.5;
        const bx = r.x + rx * -out * wide * 0.5 - fx * 0.3, bz = r.z + rz * -out * wide * 0.5 - fz * 0.3, by = g.world.height(bx, bz) + 0.02, o = i * 6;
        S.pos[o] = S.pos[o + 3] = bx; S.pos[o + 1] = by; S.pos[o + 4] = by + 0.04; S.pos[o + 2] = S.pos[o + 5] = bz;
        const k = (2.2 + 3.4 * amount) * pow;
        S.vel[i * 3] = r.vx * 0.3 + rx * out * k + fx * r.brake * 3; S.vel[i * 3 + 1] = (2.3 + 2.6 * amount) * pow; S.vel[i * 3 + 2] = r.vz * 0.3 + rz * out * k + fz * r.brake * 3;
        S.life[i] = live ? 0.95 : 0; S.a0[i] = live ? Math.min(1, 0.35 + amount) * Math.min(1, pow) : 0;      // a dead row closes the sheet off
        S.a[i * 8] = S.a[i * 8 + 4] = S.a0[i]; S.a[i * 8 + 2] = S.a[i * 8 + 6] = 0; S.a[i * 8 + 3] = S.a[i * 8 + 7] = S.u;
        const n = S.head * 6; for (let c = 0; c < 6; c++) S.pos[n + c] = S.pos[o + (c % 3)];      // the oldest row folds on to the newest, so nothing stretches round the ring
        S.life[S.head] = 0; S.a[S.head * 8] = S.a[S.head * 8 + 4] = 0;
        S.on = live;
      }
      sheetGeo.attributes.position.needsUpdate = true; sheetGeo.attributes.aA.needsUpdate = true;
    }
    const FLAKES = 6000, fp = new Float32Array(FLAKES * 3), fs = new Float32Array(FLAKES);
    for (let i = 0; i < FLAKES; i++) { fp[3 * i] = Math.random(); fp[3 * i + 1] = Math.random(); fp[3 * i + 2] = Math.random(); fs[i] = i / FLAKES; }
    const flakeGeo = new T.BufferGeometry(); flakeGeo.setAttribute("position", new T.BufferAttribute(fp, 3)); flakeGeo.setAttribute("aSeed", new T.BufferAttribute(fs, 1));
    const flakeM = new T.ShaderMaterial({ vertexShader: FLAKE_VS, fragmentShader: FLAKE_FS, uniforms: { uTime: U.uTime, uScale: { value: 600 }, uCount: { value: 0.1 }, uBox: { value: new T.Vector3(46, 30, 46) }, uWind: { value: new T.Vector3(1.2, -1.6, 0.5) }, uCol: { value: new T.Vector3(1, 1, 1) } }, transparent: true, depthWrite: false });
    const flakes = new T.Points(flakeGeo, flakeM); flakes.frustumCulled = false; flakes.renderOrder = 6; scene.add(flakes);

    // ---- the line the rider leaves in the snow: one ribbon for a board, two for skis
    const trackM = new T.ShaderMaterial({ vertexShader: TRACK_VS, fragmentShader: TRACK_FS, uniforms: U, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4, side: T.DoubleSide });
    const tracks = [0, 1].map(() => {
      const pos = new Float32Array(TRACK_N * 12), al = new Float32Array(TRACK_N * 12), idx = new Uint16Array(TRACK_N * 6);
      for (let i = 0; i < TRACK_N; i++) idx.set([4 * i, 4 * i + 1, 4 * i + 2, 4 * i + 1, 4 * i + 3, 4 * i + 2], 6 * i);
      const geo = new T.BufferGeometry(); geo.setAttribute("position", new T.BufferAttribute(pos, 3).setUsage(T.DynamicDrawUsage)); geo.setAttribute("aA", new T.BufferAttribute(al, 3).setUsage(T.DynamicDrawUsage)); geo.setIndex(new T.BufferAttribute(idx, 1));
      const mesh = new T.Mesh(geo, trackM); mesh.frustumCulled = false; mesh.renderOrder = 0; scene.add(mesh);
      return { pos, al, geo, next: 0, has: false, full: true, lx: 0, ly: 0, lz: 0, rx: 0, ry: 0, rz: 0 };
    });
    let trackX = 1e9, trackZ = 1e9;
    function layTracks(r) {
      const live = !r.lift && !r.crash && !r.air && r.speed > 0.8, d = Math.hypot(r.x - trackX, r.z - trackZ);
      if (!live || d > 3) { tracks[0].has = tracks[1].has = false; trackX = r.x; trackZ = r.z; if (!live) return; }
      if (d < 0.45 && tracks[0].has) return;
      trackX = r.x; trackZ = r.z;
      const hs = Math.hypot(r.vx, r.vz) || 1, tx = r.vx / hs, tz = r.vz / hs, px = -tz, pz = tx, ski = r.kit === "ski";
      const wide = g.view === "aerial" ? 1.5 : g.view === "follow" ? 2 : 1, a = Math.min(0.5, 0.16 + 0.22 * Math.abs(r.lean) + 0.2 * (1 - r.groom)) * Math.min(wide, 1.6), w = g.world, su = U.uSun.value, sun = (px * su.x + pz * su.z) / (Math.hypot(su.x, su.z) || 1);   // from above the line is the point: drawn stronger
      for (let k = 0; k < 2; k++) {
        const t = tracks[k], off = ski ? (k ? 0.17 : -0.17) : 0, hw = (ski ? 0.055 : k ? 0 : 0.11 + 0.06 * Math.abs(Math.sin(r.yaw - Math.atan2(tx, -tz)))) * wide;
        if (!hw) { t.has = false; continue; }
        const lx = r.x + px * (off - hw), lz = r.z + pz * (off - hw), rx = r.x + px * (off + hw), rz = r.z + pz * (off + hw), ly = w.height(lx, lz) + 0.025, ry = w.height(rx, rz) + 0.025;
        if (t.has) {
          const i = t.next; t.next = (i + 1) % TRACK_N;
          t.pos.set([t.lx, t.ly, t.lz, t.rx, t.ry, t.rz, lx, ly, lz, rx, ry, rz], 12 * i); t.al.set([a, -1, sun, a, 1, sun, a, -1, sun, a, 1, sun], 12 * i);
          // only the new piece goes to the card (the whole ribbon after a clear)
          const P = t.geo.attributes.position, A = t.geo.attributes.aA;
          if (t.full) { P.updateRange.offset = A.updateRange.offset = 0; P.updateRange.count = A.updateRange.count = -1; t.full = false; }
          else { P.updateRange.offset = A.updateRange.offset = 12 * i; P.updateRange.count = A.updateRange.count = 12; }
          P.needsUpdate = true; A.needsUpdate = true;
        }
        t.has = true; t.lx = lx; t.ly = ly; t.lz = lz; t.rx = rx; t.ry = ry; t.rz = rz;
      }
    }
    // ---- the snowcat's work: the strip of fresh corduroy its tiller leaves, and the snow raster brought up
    // to date where it has groomed. The strip is rows of three points across (GROOM_N of them, reused in a
    // ring); a row squeezed to one point closes a strip off, so separate passes are not joined.
    const GROOM_N = 1500, GROOM_HALF = C.CAT.till, gr = { head: 0, pen: false, lx: 0, lz: 0, v: 0, pos: new Float32Array(GROOM_N * 9), uv: new Float32Array(GROOM_N * 6) };
    {
      const idx = []; for (let k = 0; k < GROOM_N - 1; k++) for (let e = 0; e < 2; e++) { const a = k * 3 + e, b = a + 3; idx.push(a, b, a + 1, a + 1, b, b + 1); }
      const tex = canvasTex(256, 8, (c) => {
        c.clearRect(0, 0, 256, 8); c.fillStyle = "rgba(150, 175, 210, 0.1)"; c.fillRect(0, 0, 256, 8);          // the pass itself, a shade cooler than the snow round it
        for (let i = 0; i < 18; i++) { const x = 9 + i * 13.4; c.fillStyle = "rgba(38, 62, 108, 0.3)"; c.fillRect(x, 0, 4.5, 8); c.fillStyle = "rgba(255, 255, 255, 0.3)"; c.fillRect(x + 4.5, 0, 3.5, 8); }      // the comb's furrows, drawn bolder than life so they read from the cab
        c.fillStyle = "rgba(38, 62, 108, 0.4)"; c.fillRect(0, 0, 5, 8); c.fillRect(251, 0, 5, 8);          // the ridge each side of the pass
      });
      gr.geo = new T.BufferGeometry(); gr.geo.setAttribute("position", new T.BufferAttribute(gr.pos, 3).setUsage(T.DynamicDrawUsage)); gr.geo.setAttribute("uv", new T.BufferAttribute(gr.uv, 2).setUsage(T.DynamicDrawUsage)); gr.geo.setIndex(idx);
      gr.mesh = new T.Mesh(gr.geo, new T.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, side: T.DoubleSide, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 })); gr.mesh.frustumCulled = false; gr.mesh.renderOrder = 1; scene.add(gr.mesh);
    }
    const groomRow = (k, x, z, rx, rz, half) => { const w = g.world; for (let e = -1; e <= 1; e++) { const o = (k * 3 + e + 1) * 3, px = x + rx * e * half, pz = z + rz * e * half; gr.pos[o] = px; gr.pos[o + 1] = w.height(px, pz) + 0.05; gr.pos[o + 2] = pz; gr.uv[(k * 3 + e + 1) * 2] = 0.5 + 0.5 * e; gr.uv[(k * 3 + e + 1) * 2 + 1] = gr.v; } };
    const groomPoint = (k, x, z) => groomRow(k, x, z, 0, 0, 0);
    function layGroom(k) {                  // k: SkiCore's cat, being driven
      const fx = Math.sin(k.yaw), fz = -Math.cos(k.yaw), x = k.x - fx * C.CAT.tillBack, z = k.z - fz * C.CAT.tillBack;
      if (k.speed <= 0.4) { gr.pen = false; return; }
      if (gr.pen && Math.hypot(x - gr.lx, z - gr.lz) < 0.7) return;
      const next = () => { gr.head = (gr.head + 1) % (GROOM_N - 3); return gr.head; };
      if (!gr.pen) { groomPoint(next(), gr.lx, gr.lz); groomPoint(next(), x, z); gr.pen = true; }      // close the last strip, open this one
      const h = next(); gr.v += 0.25; groomRow(h, x, z, -fz, fx, GROOM_HALF); gr.lx = x; gr.lz = z;
      groomPoint(h + 1, x, z); const o = ((h + 2) * 3 + 1) * 3; groomPoint(h + 2, gr.pos[o], gr.pos[o + 2]);          // nothing stretches on to the oldest rows
      gr.geo.attributes.position.needsUpdate = true; gr.geo.attributes.uv.needsUpdate = true;
    }
    function syncGroom() {                  // the cells SkiCore's tiller changed, into the snow's raster on the card
      const w = g.world, d = w.groomed; if (!d) return; w.groomed = null;
      const mw = d.i1 - d.i0 + 1, mh = d.j1 - d.j0 + 1, sub = new Uint8Array(mw * mh * 4), md = wd.md;
      for (let j = d.j0; j <= d.j1; j++) for (let i = d.i0; i <= d.i1; i++) { const c = j * w.mx + i, o = ((j - d.j0) * mw + i - d.i0) * 4; md[4 * c] = w.groom[c]; md[4 * c + 2] = w.bump[c]; md[4 * c + 3] = w.ice[c]; sub[o] = md[4 * c]; sub[o + 1] = md[4 * c + 1]; sub[o + 2] = md[4 * c + 2]; sub[o + 3] = md[4 * c + 3]; }
      const gl = renderer.getContext(), tex = renderer.properties.get(wd.mask).__webglTexture;
      if (!tex || !renderer.state.bindTexture) { wd.mask.needsUpdate = true; return; }
      renderer.state.bindTexture(gl.TEXTURE_2D, tex); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, d.i0, d.j0, mw, mh, gl.RGBA, gl.UNSIGNED_BYTE, sub);
    }
    const treesChanged = () => { if (wd) wd.tx = 1e9; }, groomInfo = () => ({ head: gr.head, pen: gr.pen });
    function clearTracks() { gr.pos.fill(0); gr.head = 0; gr.pen = false; gr.geo.attributes.position.needsUpdate = true; for (const t of tracks) { t.al.fill(0); t.has = false; t.full = true; t.geo.attributes.aA.updateRange.offset = 0; t.geo.attributes.aA.updateRange.count = -1; t.geo.attributes.aA.needsUpdate = true; } }

    // ---- sky
    const skyM = new T.ShaderMaterial({ vertexShader: SKY_VS, fragmentShader: SKY_FS, uniforms: { uSun: U.uSun, uSunCol: U.uSunCol, uFogCol: U.uFogCol, uZen: { value: new T.Vector3() }, uHor: { value: new T.Vector3() }, uCloud: { value: 0.3 }, uTime: U.uTime }, depthWrite: false, side: T.BackSide });
    const sky = new T.Mesh(new T.SphereGeometry(1, 32, 16), skyM); sky.frustumCulled = false; sky.renderOrder = 4; scene.add(sky);

    const g = {
      renderer, scene, camera, scale: 0.85, autoScale: true, goggles: true, world: null, condition: "bluebird", kit: "board", fps: 60,
      conditions: CONDITIONS,
    };
    let wd = null;                         // everything that belongs to the current world
    const cam = { y: 0, roll: 0, look: new T.Vector3(0, 0, -1), fov: 74, init: false, shake: 0, chase: 0 };
    g.catInfo = () => ({ n: wd ? wd.cats.length : 0, logo: !!(wd && wd.catLogo && wd.catLogo.userData && wd.catLogo.userData.ok), driving: !!g.cat && catCamOn, at: wd && wd.cats[0] ? wd.cats[0].grp.position.toArray() : null });
    g.seatCat = (prop) => { const c = wd && wd.cats.find(o => o.prop === prop); if (c) seatCat(c, prop.x, prop.z, prop.yaw); };
    g.stationInfo = () => ({ unloads: wd ? wd.unloads : 0, deckTris: wd ? wd.deckTris : 0 });
    g.view = "eye"; g.setView = (v) => { g.view = v === "aerial" || v === "follow" ? v : "eye"; av.init = false; U.uTrackK.value = g.view === "aerial" ? 0.8 : g.view === "follow" ? 0.74 : 1; };
    g.meInfo = () => ({ model: !!(rider && rider.ready), on: me.visible, q: me.quaternion.toArray(), gq: gear.quaternion.toArray(), y: me.position.y });
    g.viewInfo = () => ({ view: g.view, on: av.on, me: me.visible, up: camera.position.y - (g.rider ? g.rider.y : 0), hands: hands.visible, tracks: tracks.map(t => t.next), trackN: TRACK_N });
    g.chaseInfo = () => ({ k: cam.chase, me: me.visible, kit: meKit.ski.visible ? "ski" : "board", legs: legs[0].shin.visible, binds: binds[0].visible, pose: mp.v.slice() });
    const tmpE = new T.Euler(), tmpC = new T.Color(), pose = { x: 0, y: 0, z: 0, rot: 0, s: 0, up: true };
    const tmpV = new T.Vector3(), tmpM = new T.Matrix4(), tmpQ = new T.Quaternion(), tmpS = new T.Vector3(1, 1, 1), tmpP = new T.Vector3();
    let frameMs = 16, slowT = 0, fastT = 0;

    g.resize = function (w, h) { W = w; H = h; renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); finalM.uniforms.uAspect.value = w / h; targets(); };

    g.setDesign = setDesign; g.visit = null; g.camera = camera;
    g.design = (kind) => gearKit[kind === "ski" ? "ski" : "board"].design;
    // what a check can ask about the cabins: are they built of logs, is the server's photograph in
    g.cabinInfo = () => ({ shack: !!wd && !!g.world && g.world.shop.style === "shack" && serverShackTex.image && serverShackTex.image.width > 100, logs: !!wd && wd.cabinLogs > 0, server: !!wd && wd.servers.length > 0, photo: !!(serverTex.image && serverTex.image.width > 100 && logTex.image && logTex.image.width > 100) });
    g.setKit = function (kit) { g.kit = kit; boardMesh.visible = kit !== "ski"; skiL.visible = skiR.visible = kit === "ski"; for (const h of hand) h.userData.pole.visible = h.userData.grip.visible = kit === "ski"; };

    g.setCondition = function (name) {
      const c = CONDITIONS[name] || CONDITIONS.bluebird; g.condition = CONDITIONS[name] ? name : "bluebird";
      const el = c.sunEl * DEG, az = (wd ? wd.aspect : 0) + c.sunOff * DEG;
      U.uSun.value.set(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el));
      U.uSunCol.value.set(c.sun[0] * c.sunI, c.sun[1] * c.sunI, c.sun[2] * c.sunI);
      U.uAmb.value.set(c.amb[0] * c.ambI, c.amb[1] * c.ambI, c.amb[2] * c.ambI);
      U.uFogCol.value.set(c.fog[0], c.fog[1], c.fog[2]); U.uFogDen.value = c.fogDen; U.uGlit.value = c.glit; U.uTreeSnow.value = name === "storm" ? 1 : 0.72;
      skyM.uniforms.uZen.value.set(c.zen[0], c.zen[1], c.zen[2]); skyM.uniforms.uHor.value.set(c.hor[0], c.hor[1], c.hor[2]); skyM.uniforms.uCloud.value = c.cloud;
      sunLight.color.setRGB(c.sun[0], c.sun[1], c.sun[2]); sunLight.intensity = c.sunI * 0.9;
      hemi.color.setRGB(c.amb[0], c.amb[1], c.amb[2]); hemi.groundColor.setRGB(c.amb[0] * 0.8 + 0.15, c.amb[1] * 0.8 + 0.15, c.amb[2] * 0.8 + 0.15); hemi.intensity = c.ambI * 1.1;
      scene.fog.color.setRGB(c.fog[0], c.fog[1], c.fog[2]).multiplyScalar(0.6); scene.fog.density = Math.sqrt(c.fogDen / 400);
      litExp = c.exposure; for (const m of lit) relight(m);
      finalM.uniforms.uExp.value = c.exposure; brightM.uniforms.uExp.value = c.exposure; finalM.uniforms.uSunCol.value.set(c.sun[0], c.sun[1], c.sun[2]); finalM.uniforms.uTint.value.set(c.tint[0], c.tint[1], c.tint[2]);
      flakeM.uniforms.uCount.value = c.flakes; flakeGeo.setDrawRange(0, Math.ceil(FLAKES * c.flakes)); flakeM.uniforms.uCol.value.set(c.amb[0] * c.ambI + c.sun[0] * c.sunI * 0.6, c.amb[1] * c.ambI + c.sun[1] * c.sunI * 0.6, c.amb[2] * c.ambI + c.sun[2] * c.sunI * 0.6).multiplyScalar(name === "storm" ? 1.5 : 1);
      flakeM.uniforms.uWind.value.set(name === "storm" ? 3.2 : 0.5, name === "storm" ? -2.4 : -0.5, name === "storm" ? 1.4 : 0.2);
      sprayM.uniforms.uCol.value.set(c.amb[0] * c.ambI + c.sun[0] * c.sunI * 0.55, c.amb[1] * c.ambI + c.sun[1] * c.sunI * 0.55, c.amb[2] * c.ambI + c.sun[2] * c.sunI * 0.55);
      if (wd) bakeShade();
    };

    // Which ground the sun reaches: a ray toward the sun from each node of a half-resolution grid.
    function bakeShade() {
      const w = g.world, st = 2, sx = Math.ceil(w.nx / st), sz = Math.ceil(w.nz / st), d = wd.shadeData, s = U.uSun.value;
      const hl = Math.hypot(s.x, s.z) || 1e-6, dx = s.x / hl, dz = s.z / hl, rise = s.y / hl;
      for (let j = 0; j < sz; j++) for (let i = 0; i < sx; i++) {
        const gi = Math.min(w.nx - 1, i * st), gj = Math.min(w.nz - 1, j * st), h0 = w.H[gj * w.nx + gi] + 1.5;
        let lit = 1;
        for (let t = 2, k = 0; k < 44 && lit > 0; k++, t *= 1.12) {
          const x = gi + dx * t, z = gj + dz * t;
          if (x < 0 || z < 0 || x > w.nx - 1 || z > w.nz - 1) break;
          const over = w.H[Math.round(z) * w.nx + Math.round(x)] - (h0 + rise * t * w.cell);
          if (over > 0) lit = Math.min(lit, 1 - over / (2 + t * w.cell * 0.035));
        }
        d[j * sx + i] = 255 * Math.max(0, lit);
      }
      wd.shadeTex.needsUpdate = true;
    }

    g.setWorld = function (world, opts) {
      if (wd) { for (const o of wd.objects) scene.remove(o); for (const d of wd.dispose) d.dispose(); }
      g.world = world; cam.init = false;
      const objects = [], dispose = [];
      const add = (o) => { scene.add(o); objects.push(o); return o; };
      const keep = (d) => { dispose.push(d); return d; };
      wd = { objects, dispose }; lit.length = 0; g.visit = null;
      let ax = 0, az = 0;                 // which way the mountain faces: the trails' mean run
      for (const t of world.trails) if (!t.area) { ax += t.pts[2 * t.n - 2] - t.pts[0]; az += t.pts[2 * t.n - 1] - t.pts[1]; }
      wd.aspect = Math.atan2(ax, -az);
      const { nx, nz, cell, x0, z0, H } = world;

      // rasters as textures
      const md = new Uint8Array(world.mx * world.mz * 4);
      for (let i = 0, n = world.mx * world.mz; i < n; i++) { md[4 * i] = world.groom[i]; md[4 * i + 1] = world.trees[i]; md[4 * i + 2] = world.bump[i]; md[4 * i + 3] = world.ice[i]; }
      wd.md = md; const mask = wd.mask = keep(new T.DataTexture(md, world.mx, world.mz, T.RGBAFormat)); mask.minFilter = mask.magFilter = T.LinearFilter; mask.needsUpdate = true;
      U.uMask.value = mask; U.uMaskT.value.set(x0, z0, 1 / (world.mx * C.MASK_CELL), 1 / (world.mz * C.MASK_CELL));
      const sx = Math.ceil(nx / 2), sz = Math.ceil(nz / 2);
      wd.shadeData = new Uint8Array(sx * sz);
      wd.shadeTex = keep(new T.DataTexture(wd.shadeData, sx, sz, T.LuminanceFormat)); wd.shadeTex.minFilter = wd.shadeTex.magFilter = T.LinearFilter; wd.shadeTex.unpackAlignment = 1;
      U.uShade.value = wd.shadeTex; U.uShadeT.value.set(x0 - cell, z0 - cell, 1 / (sx * 2 * cell), 1 / (sz * 2 * cell));
      U.uBounds.value.set(world.x0, world.z0, world.x1, world.z1); U.uTreeline.value = world.treeline == null ? 1e6 : world.treeline;
      U.uForest.value.set(world.forest.y0, world.forest.y1, world.forest.f0, world.forest.f1); U.uPine.value = world.forest.pine; U.uBark.value = world.forest.bark;
      clearTracks();

      // far terrain in chunks, and the forest's shell slices over it
      const snowFar = keep(shader(SNOW_VS, SNOW_FS, { uFar: { value: 1 } }, { extensions: { derivatives: true }, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 2 }));
      const shellM = keep(shader(SHELL_VS, SHELL_FS));
      const hn = (i, j) => H[C.clamp(j, 0, nz - 1) * nx + C.clamp(i, 0, nx - 1)];
      for (let cj = 0; cj < nz - 1; cj += CHUNK) for (let ci = 0; ci < nx - 1; ci += CHUNK) {
        const i1 = Math.min(nx - 1, ci + CHUNK), j1 = Math.min(nz - 1, cj + CHUNK), w = i1 - ci + 1, h = j1 - cj + 1;
        const pos = new Float32Array(w * h * 3), nor = new Float32Array(w * h * 3), idx = new Uint16Array((w - 1) * (h - 1) * 6);
        let wooded = 0;
        for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
          const o = (j * w + i) * 3, gi = ci + i, gj = cj + j;
          pos[o] = x0 + gi * cell; pos[o + 1] = H[gj * nx + gi]; pos[o + 2] = z0 + gj * cell;
          const dx = (hn(gi + 1, gj) - hn(gi - 1, gj)) / (2 * cell), dz = (hn(gi, gj + 1) - hn(gi, gj - 1)) / (2 * cell), l = 1 / Math.hypot(dx, 1, dz);
          nor[o] = -dx * l; nor[o + 1] = l; nor[o + 2] = -dz * l;
          if (world.treesAt(pos[o], pos[o + 2]) > 0.03) wooded++;
        }
        let k = 0;
        for (let j = 0; j < h - 1; j++) for (let i = 0; i < w - 1; i++) { const a = j * w + i, b = a + 1, c = a + w, d = c + 1; idx[k++] = a; idx[k++] = c; idx[k++] = b; idx[k++] = b; idx[k++] = c; idx[k++] = d; }
        const geo = keep(new T.BufferGeometry());
        geo.setAttribute("position", new T.BufferAttribute(pos, 3)); geo.setAttribute("normal", new T.BufferAttribute(nor, 3)); geo.setIndex(new T.BufferAttribute(idx, 1));
        add(new T.Mesh(geo, snowFar)).renderOrder = -1;
        if (!wooded) continue;
        const is = [], js = [];
        for (let i = ci; i < i1; i += 2) is.push(i); is.push(i1);
        for (let j = cj; j < j1; j += 2) js.push(j); js.push(j1);
        const sw = is.length, sh = js.length, L = SHELLS.length;
        const sp2 = new Float32Array(sw * sh * L * 3), sa = new Float32Array(sw * sh * L), si = new Uint16Array((sw - 1) * (sh - 1) * 6 * L);
        let q = 0;
        for (let l = 0; l < L; l++) {
          for (let j = 0; j < sh; j++) for (let i = 0; i < sw; i++) { const o = l * sw * sh + j * sw + i; sp2[o * 3] = x0 + is[i] * cell; sp2[o * 3 + 1] = H[js[j] * nx + is[i]]; sp2[o * 3 + 2] = z0 + js[j] * cell; sa[o] = SHELLS[l]; }
          for (let j = 0; j < sh - 1; j++) for (let i = 0; i < sw - 1; i++) { const a = l * sw * sh + j * sw + i, b = a + 1, c = a + sw, d = c + 1; si[q++] = a; si[q++] = c; si[q++] = b; si[q++] = b; si[q++] = c; si[q++] = d; }
        }
        const sg = keep(new T.BufferGeometry());
        sg.setAttribute("position", new T.BufferAttribute(sp2, 3)); sg.setAttribute("aH", new T.BufferAttribute(sa, 1)); sg.setIndex(new T.BufferAttribute(si, 1));
        sg.computeBoundingSphere(); sg.boundingSphere.radius += 20;
        add(new T.Mesh(sg, shellM)).renderOrder = 1;
      }

      // the patch that follows the rider
      const PV = PATCH_N + 1;
      const pp = new Float32Array(PV * PV * 3), pn = new Float32Array(PV * PV * 3), pi = new Uint16Array(PATCH_N * PATCH_N * 6);
      for (let j = 0, k = 0; j < PATCH_N; j++) for (let i = 0; i < PATCH_N; i++) { const a = j * PV + i, b = a + 1, c = a + PV, d = c + 1; pi[k++] = a; pi[k++] = c; pi[k++] = b; pi[k++] = b; pi[k++] = c; pi[k++] = d; }
      const pg = keep(new T.BufferGeometry());
      pg.setAttribute("position", new T.BufferAttribute(pp, 3).setUsage(T.DynamicDrawUsage)); pg.setAttribute("normal", new T.BufferAttribute(pn, 3).setUsage(T.DynamicDrawUsage)); pg.setIndex(new T.BufferAttribute(pi, 1));
      const patch = add(new T.Mesh(pg, keep(shader(SNOW_VS, SNOW_FS, { uFar: { value: 0 } }, { extensions: { derivatives: true } })))); patch.frustumCulled = false; patch.renderOrder = -3;
      wd.patch = { geo: pg, pos: pp, nor: pn, gx: 1e9, gz: 1e9, hc: new Float32Array(PV * PV), ki: new Int32Array(PV * PV).fill(0x7fffffff), kj: new Int32Array(PV * PV), y: new Float32Array((PV + 2) * (PV + 2)) };

      // firs near the rider
      const treeM = keep(shader(TREE_VS, TREE_FS, null, { side: T.DoubleSide }));
      const mk = (geo, max) => { const b = new Float32Array(max * 4), a = new T.InstancedBufferAttribute(b, 4).setUsage(T.DynamicDrawUsage); keep(geo); geo.setAttribute("aTree", a); geo.instanceCount = 0; const m = add(new T.Mesh(geo, treeM)); m.frustumCulled = false; m.renderOrder = -2; return { geo, b, a }; };
      wd.treesHi = mk(firGeometry(8, 11, true), MAX_NEAR); wd.treesLo = mk(firGeometry(6, 8, false), MAX_TREES); wd.treesBare = mk(bareGeometry(false), MAX_BARE); wd.treesBareHi = mk(bareGeometry(true), MAX_NEAR); wd.tx = 1e9; wd.tz = 1e9;

      // lifts: towers, cables, chairs, stations
      const steel = keep(new T.MeshStandardMaterial({ color: 0x4a5058, roughness: 0.55, metalness: 0.6 }));
      const dark = keep(new T.MeshStandardMaterial({ color: 0x23262b, roughness: 0.7, metalness: 0.3 }));
      const wood = keep(new T.MeshStandardMaterial({ color: 0x4a3423, roughness: 0.9 }));
      const towerGeo = keep(merge([{ geo: new T.CylinderGeometry(0.28, 0.42, 10, 8).translate(0, 5, 0) }, { geo: new T.BoxGeometry(5.4, 0.34, 0.34).translate(0, 9.7, 0) }, { geo: new T.BoxGeometry(0.5, 0.5, 1.4).translate(-2.4, 9.4, 0) }, { geo: new T.BoxGeometry(0.5, 0.5, 1.4).translate(2.4, 9.4, 0) }]));
      const chairGeo = keep(merge([{ geo: new T.BoxGeometry(0.07, 2.5, 0.07).translate(0, -1.25, 0) }, { geo: new T.BoxGeometry(2.1, 0.09, 0.5).translate(0, -2.55, 0.05) }, { geo: new T.BoxGeometry(2.1, 0.62, 0.07).translate(0, -2.2, 0.3) }, { geo: new T.BoxGeometry(2.1, 0.05, 0.05).translate(0, -3.0, -0.25) }]));
      const stationGeo = keep(merge([{ geo: new T.BoxGeometry(10.2, 0.35, 7).translate(0, 5.6, -1.5) }, { geo: new T.BoxGeometry(10.6, 0.25, 7.4).translate(0, 5.9, -1.5) }, { geo: new T.CylinderGeometry(2.4, 2.4, 0.16, 24).translate(0, 3.42, 0) }, { geo: new T.CylinderGeometry(0.2, 0.2, 2.1, 8).translate(0, 4.5, 0) },
        { geo: new T.BoxGeometry(0.26, 5.5, 0.26).translate(-4.9, 2.75, -4.7) }, { geo: new T.BoxGeometry(0.26, 5.5, 0.26).translate(4.9, 2.75, -4.7) }, { geo: new T.BoxGeometry(0.26, 5.5, 0.26).translate(-4.9, 2.75, 1.7) }, { geo: new T.BoxGeometry(0.26, 5.5, 0.26).translate(4.9, 2.75, 1.7) }]));
      // The operator's booth at each station (its windows face -x, the lift line), and the loading
      // station's own furniture at the bottom one: a rubber mat to the red load board, a yellow wait line
      // with gate posts, the stop/start pedestal, a snow shovel, and the LOAD HERE sign hung from the roof.
      // Station axes: +z is up the line, +x the side the chairs climb on, y from the snow.
      const stationM = keep(new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.05 }));
      const bx = (w, h, d, x, y, z, col, rz) => { const g = new T.BoxGeometry(w, h, d); if (rz) g.rotateZ(rz); return [g.translate(x, y, z), col]; };
      const cyl = (r, h, x, y, z, col, rz) => { const g = new T.CylinderGeometry(r, r, h, 10); if (rz) g.rotateZ(rz); return [g.translate(x, y, z), col]; };
      const WOODC = [0.3, 0.17, 0.09], TRIMC = [0.86, 0.85, 0.8], GLASSC = [0.07, 0.11, 0.16], SNOWC = [0.92, 0.94, 0.97], REDC = [0.72, 0.07, 0.06], YELC = [0.9, 0.66, 0.06], IRONC = [0.11, 0.115, 0.125], GREYC = [0.4, 0.42, 0.45];
      const boothGeo = keep(mergeC((() => {
        const P = [bx(2.6, 0.24, 3.0, 0, 0.12, 0, IRONC), bx(2.4, 2.1, 2.8, 0, 1.29, 0, WOODC)];
        for (let i = 0; i < 7; i++) P.push(bx(0.02, 2.1, 0.03, -1.205, 1.29, -1.2 + i * 0.4, [0.2, 0.11, 0.06]));              // board seams under the glass
        P.push(bx(0.05, 0.92, 2.3, -1.21, 1.6, 0, GLASSC), bx(0.09, 0.08, 2.46, -1.22, 2.09, 0, TRIMC), bx(0.13, 0.07, 2.5, -1.24, 1.12, 0, TRIMC));   // the long window on the line, its head and sill
        for (const z of [-1.19, -0.4, 0.4, 1.19]) P.push(bx(0.09, 0.94, 0.07, -1.22, 1.6, z, TRIMC));
        for (const e of [-1, 1]) { P.push(bx(1.5, 0.92, 0.05, -0.3, 1.6, e * 1.41, GLASSC), bx(1.66, 0.08, 0.09, -0.3, 2.09, e * 1.42, TRIMC), bx(1.7, 0.07, 0.13, -0.3, 1.12, e * 1.44, TRIMC)); for (const x of [-1.09, -0.3, 0.49]) P.push(bx(0.07, 0.94, 0.09, x, 1.6, e * 1.42, TRIMC)); }
        P.push(bx(0.05, 1.92, 0.86, 1.21, 1.2, 0.45, [0.16, 0.09, 0.05]), bx(0.07, 2.0, 0.07, 1.22, 1.24, -0.02, TRIMC), bx(0.07, 2.0, 0.07, 1.22, 1.24, 0.92, TRIMC), bx(0.07, 0.07, 1.0, 1.22, 2.22, 0.45, TRIMC), cyl(0.03, 0.1, 1.26, 1.2, 0.14, GREYC, Math.PI / 2));   // the door round the back
        P.push(bx(0.05, 0.3, 1.7, -1.23, 2.28, 0, REDC), bx(0.03, 0.05, 1.5, -1.26, 2.28, 0, TRIMC));                            // the lift's name board
        P.push(bx(3.2, 0.14, 3.5, 0, 2.5, 0, IRONC, -0.1), bx(3.1, 0.2, 3.4, 0.02, 2.67, 0, SNOWC, -0.1));                       // lean-to roof under its snow
        P.push(cyl(0.07, 0.8, 0.75, 2.95, -0.85, IRONC), cyl(0.1, 0.06, 0.75, 3.36, -0.85, IRONC), bx(0.16, 0.1, 0.3, -1.32, 2.42, 0, [1.0, 0.82, 0.4]));   // stovepipe; the lamp under the eave
        return P;
      })()));
      const loadGeo = keep(mergeC((() => {
        const X = C.CABLE_HALF, zL = C.LOAD_S, P = [bx(2.8, 0.05, 5.6, X, 0.025, zL - 2.4, [0.1, 0.105, 0.115])];
        for (let i = 0; i < 12; i++) P.push(bx(2.8, 0.012, 0.05, X, 0.056, zL - 5.0 + i * 0.44, [0.05, 0.05, 0.055]));           // the mat's ribs
        P.push(bx(2.8, 0.07, 0.34, X, 0.05, zL, REDC), bx(2.8, 0.065, 0.2, X, 0.045, zL - 4.6, YELC));                           // load board, wait line
        for (const e of [-1, 1]) { P.push(cyl(0.055, 1.2, X + e * 1.47, 0.6, zL - 4.6, YELC), cyl(0.075, 0.1, X + e * 1.47, 1.22, zL - 4.6, REDC), bx(0.05, 0.07, 0.75, X + e * 1.47, 1.0, zL - 4.2, YELC), bx(0.05, 0.07, 0.75, X + e * 1.47, 0.72, zL - 4.2, YELC)); }   // gate posts, the gate swung open
        P.push(cyl(0.06, 1.05, X + 2.1, 0.52, zL - 1.5, GREYC), bx(0.24, 0.36, 0.44, X + 2.08, 1.16, zL - 1.5, [0.78, 0.78, 0.74], 0.25), cyl(0.05, 0.05, X + 1.93, 1.26, zL - 1.62, REDC, Math.PI / 2 - 0.25), cyl(0.04, 0.05, X + 1.93, 1.26, zL - 1.4, [0.1, 0.55, 0.2], Math.PI / 2 - 0.25), bx(0.05, 0.1, 0.3, X + 1.96, 1.08, zL - 1.5, IRONC, 0.25));   // the stop / start pedestal
        P.push(cyl(0.02, 1.35, 5.2, 0.66, 1.95, [0.62, 0.45, 0.24], 0.16), bx(0.27, 0.36, 0.03, 5.3, 0.2, 1.95, GREYC, 0.16));    // a shovel against the roof post
        P.push(bx(2.0, 0.72, 0.06, X, 4.62, 2.1, IRONC), cyl(0.025, 0.7, X - 0.8, 5.3, 2.1, GREYC), cyl(0.025, 0.7, X + 0.8, 5.3, 2.1, GREYC));   // the sign hung from the roof's edge, over the chairs
        return P;
      })()));
      const loadSignGeo = keep(new T.PlaneGeometry(1.9, 0.64).rotateY(Math.PI).translate(C.CABLE_HALF, 4.62, 2.065));
      const loadSignM = keep(new T.MeshLambertMaterial({ map: keep(canvasTex(512, 172, (c) => {
        c.fillStyle = "#b3161a"; c.fillRect(0, 0, 512, 172); c.strokeStyle = "#fff"; c.lineWidth = 8; c.strokeRect(10, 10, 492, 152); c.fillStyle = "#fff"; c.textAlign = "center";
        c.font = "900 74px Arial, Helvetica, sans-serif"; c.fillText("LOAD HERE", 256, 90); c.font = "700 32px Arial, Helvetica, sans-serif"; c.fillText("▼  lower the bar  ▼", 256, 138);
      })) }));
      // The top station's own furniture, on its unloading deck (C.DECK: a platform under the arriving chairs
      // and a ramp falling away ahead): the rubber mat and red unload board, hazard stripes on the ramp's lip,
      // rails down the deck's sides, the attendant's control stand (stop button, phone, and the two tall
      // emergency stop levers beside it), the low stop gate past the ramp for anyone still on the chair, and
      // the UNLOAD HERE sign hung from the roof.
      const unloadGeo = keep(mergeC((() => {
        const X = C.CABLE_HALF, H = C.DECK.h, D = C.DECK, P = [bx(2.8, 0.05, 4.6, X, H + 0.025, -3.1, [0.1, 0.105, 0.115])];
        for (let i = 0; i < 10; i++) P.push(bx(2.8, 0.012, 0.05, X, H + 0.056, -5.2 + i * 0.46, [0.05, 0.05, 0.055]));
        P.push(bx(2.8, 0.07, 0.34, X, H + 0.05, -2.5, REDC));                                                                    // the unload board, where the rider stands up
        for (let i = 0; i < 12; i++) P.push(bx(0.4, 0.05, 0.24, D.l0 + 0.2 + i * 0.4, H + 0.03, D.flat - 0.05, i % 2 ? IRONC : YELC));   // the ramp's lip
        for (const x of [D.l0 + 0.05, D.l1 - 0.05]) {                                                                             // rails down both sides of the approach
          for (const z of [-8.85, -7.4, -5.95]) P.push(cyl(0.04, 1.05, x, H + 0.52, z, YELC));
          P.push(bx(0.06, 0.06, 3.0, x, H + 1.03, -7.4, YELC), bx(0.05, 0.05, 3.0, x, H + 0.58, -7.4, YELC));
        }
        const sx = X + 2.3, sz = -1.7;                                                                                           // the control stand
        P.push(cyl(0.07, 1.0, sx, H + 0.5, sz, GREYC), bx(0.34, 0.06, 0.5, sx, H + 0.03, sz, IRONC), bx(0.26, 0.4, 0.62, sx - 0.02, H + 1.14, sz, [0.78, 0.78, 0.74], 0.28));
        P.push(cyl(0.065, 0.06, sx - 0.17, H + 1.24, sz - 0.16, REDC, Math.PI / 2 - 0.28), cyl(0.035, 0.05, sx - 0.17, H + 1.24, sz + 0.06, [0.1, 0.55, 0.2], Math.PI / 2 - 0.28), cyl(0.035, 0.05, sx - 0.17, H + 1.24, sz + 0.2, YELC, Math.PI / 2 - 0.28));   // stop, start, slow
        P.push(bx(0.1, 0.28, 0.16, sx + 0.02, H + 0.72, sz - 0.14, IRONC), bx(0.05, 0.2, 0.06, sx - 0.05, H + 0.74, sz - 0.14, [0.75, 0.1, 0.08]));   // the phone on the post
        P.push(bx(0.36, 0.1, 0.7, sx, H + 0.05, sz + 1.0, IRONC), bx(0.3, 0.16, 0.6, sx, H + 0.16, sz + 1.0, [0.2, 0.21, 0.23]));    // the levers' quadrant
        for (const [dz, th] of [[-0.17, 0.2], [0.17, -0.12]]) {                                                                  // two emergency stop levers, red grips, one thrown a little
          const h = 1.0, cx = sx - Math.sin(th) * h / 2, cy = H + 0.22 + Math.cos(th) * h / 2;
          P.push(cyl(0.024, h, cx, cy, sz + 1.0 + dz, [0.62, 0.64, 0.67], th), cyl(0.042, 0.24, sx - Math.sin(th) * (h - 0.1), H + 0.22 + Math.cos(th) * (h - 0.1), sz + 1.0 + dz, REDC, th));
          P.push(bx(0.02, 0.34, 0.03, sx - Math.sin(th) * 0.55 - 0.045, H + 0.22 + Math.cos(th) * 0.55, sz + 1.0 + dz, IRONC, th));   // its latch rod
        }
        P.push(cyl(0.03, 1.5, sx + 0.25, H + 0.75, sz + 1.0, GREYC), bx(0.04, 0.3, 0.66, sx + 0.25, H + 1.52, sz + 1.0, IRONC));   // the post their plate hangs on
        P.push(cyl(0.03, 0.34, 0.6, H - 0.02, 2.1, YELC), cyl(0.03, 0.34, 1.75, H - 0.02, 2.1, YELC), bx(1.15, 0.035, 0.035, 1.18, H + 0.1, 2.1, [0.95, 0.42, 0.05]));   // the stop gate, under the chairs as they turn
        P.push(cyl(0.02, 1.35, D.l1 - 0.2, H + 0.66, -4.6, [0.62, 0.45, 0.24], 0.16), bx(0.27, 0.36, 0.03, D.l1 - 0.1, H + 0.2, -4.6, GREYC, 0.16));   // a shovel on the rail
        P.push(bx(2.0, 0.72, 0.06, X, 4.62, -4.7, IRONC), cyl(0.025, 0.7, X - 0.8, 5.3, -4.7, GREYC), cyl(0.025, 0.7, X + 0.8, 5.3, -4.7, GREYC));   // the sign hangs at the roof's near edge, ahead of the bullwheel
        return P;
      })()));
      // one sheet for both signs: UNLOAD HERE over the chairs (top half), the levers' plate (bottom half)
      const [unloadSignGeo, stopPlateGeo] = (() => {
        const X = C.CABLE_HALF, a = new T.PlaneGeometry(1.9, 0.64).rotateY(Math.PI).translate(X, 4.62, -4.735), b = new T.PlaneGeometry(0.62, 0.27).rotateY(-Math.PI / 2).translate(X + 2.3 + 0.228, C.DECK.h + 1.52, -0.7);
        for (const [g, v0] of [[a, 0.5], [b, 0]]) { const uv = g.attributes.uv; for (let i = 0; i < uv.count; i++) uv.setY(i, v0 + uv.getY(i) * 0.5); }
        return [keep(a), keep(b)];
      })();
      const unloadSignM = keep(new T.MeshLambertMaterial({ map: keep(canvasTex(512, 344, (c) => {
        c.fillStyle = "#14532d"; c.fillRect(0, 0, 512, 172); c.strokeStyle = "#fff"; c.lineWidth = 8; c.strokeRect(10, 10, 492, 152); c.fillStyle = "#fff"; c.textAlign = "center";
        c.font = "900 66px Arial, Helvetica, sans-serif"; c.fillText("UNLOAD HERE", 256, 86); c.font = "700 30px Arial, Helvetica, sans-serif"; c.fillText("raise the bar  ·  keep tips up", 256, 136);
        c.fillStyle = "#b3161a"; c.fillRect(0, 172, 512, 172); c.strokeStyle = "#ffd23f"; c.strokeRect(10, 182, 492, 152); c.fillStyle = "#ffd23f";
        c.font = "900 62px Arial, Helvetica, sans-serif"; c.fillText("EMERGENCY", 256, 252); c.fillText("STOP", 256, 316);
      })) }));
      const towers = [], stations = [], cablePts = [], booths = [], loads = [], unloads = [], deckPos = [], deckCol = []; let nChairs = 0;
      // the deck itself is cut to the ground under each station: snow on top, timber cribbing down its sides
      const deckAt = (t) => {
        const D = C.DECK, LAT = [D.l0, (D.l0 + D.l1) / 2, D.l1], at = (a, lat) => { const x = t.x + t.dx * a + t.dz * lat, z = t.z + t.dz * a - t.dx * lat, g = world.height(x, z); return { x, z, g, y: Math.max(g, t.ground + D.h - Math.max(0, a - D.flat) * D.fall) }; };
        const quad = (p, q, r, u, col) => { for (const v of [p, q, r, p, r, u]) { deckPos.push(v[0], v[1], v[2]); deckCol.push(col[0], col[1], col[2]); } };
        for (let a = D.a0; a < D.a1; a++) {
          const A = LAT.map(l => at(a, l)), B = LAT.map(l => at(a + 1, l));
          for (let j = 0; j < 2; j++) if (A[j].y > A[j].g + 0.02 || A[j + 1].y > A[j + 1].g + 0.02 || B[j].y > B[j].g + 0.02 || B[j + 1].y > B[j + 1].g + 0.02)
            quad([A[j].x, A[j].y, A[j].z], [B[j].x, B[j].y, B[j].z], [B[j + 1].x, B[j + 1].y, B[j + 1].z], [A[j + 1].x, A[j + 1].y, A[j + 1].z], a < D.flat ? [0.9, 0.92, 0.95] : [0.94, 0.955, 0.98]);
          for (const j of [0, 2]) if (A[j].y > A[j].g + 0.02 || B[j].y > B[j].g + 0.02)
            quad([A[j].x, A[j].y, A[j].z], [B[j].x, B[j].y, B[j].z], [B[j].x, B[j].g - 0.5, B[j].z], [A[j].x, A[j].g - 0.5, A[j].z], a % 2 ? [0.33, 0.2, 0.11] : [0.27, 0.16, 0.085]);
        }
        const E = LAT.map(l => at(D.a0, l));
        for (let j = 0; j < 2; j++) quad([E[j].x, E[j].y, E[j].z], [E[j + 1].x, E[j + 1].y, E[j + 1].z], [E[j + 1].x, E[j + 1].g - 0.5, E[j + 1].z], [E[j].x, E[j].g - 0.5, E[j].z], [0.3, 0.18, 0.1]);
      };
      wd.liftAnim = [];
      for (const l of world.lifts) {
        if (l.type === "magic_carpet") continue;
        const line = world.liftLine(l), pts = line.pts, R = C.CABLE_HALF;
        for (const t of pts) (t.station ? stations : towers).push({ x: t.x, y: t.ground, z: t.z, yaw: Math.atan2(t.dx, t.dz), sy: t.station ? 1 : (t.y - t.ground) / 9.7 });
        for (const side of [-1, 1]) for (let k = 1; k < pts.length; k++) { const a = pts[k - 1], b = pts[k]; cablePts.push(a.x + a.dz * side * R, a.y, a.z - a.dx * side * R, b.x + b.dz * side * R, b.y, b.z - b.dx * side * R); }
        if (line.surface) continue;
        for (const [t, oz, base] of [[pts[0], -1.6, true], [pts[pts.length - 1], 1.4, false]]) {       // a booth beside each station, and the loading gear at the bottom
          const yaw = Math.atan2(t.dx, t.dz), x = t.x + t.dz * 6.9 + t.dx * oz, z = t.z - t.dx * 6.9 + t.dz * oz;
          booths.push({ x, y: Math.min(world.height(x, z), world.height(x - t.dz * 1.2, z + t.dx * 1.2)) - 0.05, z, yaw });
          if (base && l.ridable) loads.push({ x: t.x, y: t.ground, z: t.z, yaw });
          if (!base && l.ridable) { unloads.push({ x: t.x, y: t.ground, z: t.z, yaw }); deckAt(t); }
        }
        for (const u0 of [line.len, 2 * line.len + Math.PI * R]) for (let k = 0; k < 8; k++) { C.chairPose(line, u0 + k * Math.PI * R / 8 + 1e-3, pose); cablePts.push(pose.x, pose.y, pose.z); C.chairPose(line, u0 + (k + 1) * Math.PI * R / 8 - 1e-3, pose); cablePts.push(pose.x, pose.y, pose.z); }
        const a = pts[0], b = pts[pts.length - 1];
        wd.liftAnim.push({ line, lift: l.idx, first: nChairs, n2: line.n * 2, cx: (a.x + b.x) / 2, cz: (a.z + b.z) / 2, r: l.len / 2 }); nChairs += line.n * 2;
      }
      const chairs = { length: nChairs };
      const inst = (geo, mat, list) => { const m = new T.InstancedMesh(geo, mat, Math.max(1, list.length)); m.count = list.length; list.forEach((t, i) => { tmpQ.setFromAxisAngle(T.Object3D.DefaultUp, t.yaw); tmpS.set(1, t.sy || 1, 1); tmpM.compose(tmpP.set(t.x, t.y, t.z), tmpQ, tmpS); m.setMatrixAt(i, tmpM); }); m.frustumCulled = false; keep(m); return add(m); };
      inst(towerGeo, steel, towers); inst(stationGeo, steel, stations); inst(boothGeo, stationM, booths); inst(loadGeo, stationM, loads); inst(loadSignGeo, loadSignM, loads); inst(unloadGeo, stationM, unloads); inst(unloadSignGeo, unloadSignM, unloads); inst(stopPlateGeo, unloadSignM, unloads);
      if (deckPos.length) {
        const dg = keep(new T.BufferGeometry()); dg.setAttribute("position", new T.Float32BufferAttribute(deckPos, 3)); dg.setAttribute("color", new T.Float32BufferAttribute(deckCol, 3)); dg.computeVertexNormals();
        const dm = new T.Mesh(dg, keep(new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0, side: T.DoubleSide, flatShading: true }))); dm.frustumCulled = false; add(dm);
      }
      wd.unloads = unloads.length; wd.deckTris = deckPos.length / 9;
      wd.chairs = new T.InstancedMesh(chairGeo, dark, Math.max(1, chairs.length)); wd.chairs.count = chairs.length; wd.chairs.frustumCulled = false; wd.chairs.instanceMatrix.setUsage(T.DynamicDrawUsage); add(wd.chairs);
      const cg = keep(new T.BufferGeometry()); cg.setAttribute("position", new T.BufferAttribute(new Float32Array(cablePts), 3));
      add(new T.LineSegments(cg, keep(new T.LineBasicMaterial({ color: 0x1c1e22 })))).frustumCulled = false;
      wd.chairHi = new T.InstancedMesh(chairHiGeo, chairM, CHAIR_HI); wd.barHi = new T.InstancedMesh(barGeo, chairM, CHAIR_HI);
      for (const m of [wd.chairHi, wd.barHi]) { m.count = 0; m.frustumCulled = false; m.instanceMatrix.setUsage(T.DynamicDrawUsage); add(m); }
      moveChairs(0, true);

      // people, in instanced parts
      {
        const F = figureParts(), max = 120, colM = keep(new T.MeshLambertMaterial({ color: 0xffffff })), restM = keep(new T.MeshLambertMaterial({ color: 0xffffff, vertexColors: true }));
        const mk = (geo, mat, n, col) => { const m = new T.InstancedMesh(keep(geo), mat, n); if (col) { m.setColorAt(0, tmpC.setHex(0xffffff)); m.instanceColor.setUsage(T.DynamicDrawUsage); } m.count = 0; m.frustumCulled = false; m.instanceMatrix.setUsage(T.DynamicDrawUsage); keep(m); return add(m); };
        wd.people = { max, waffle: mk(new T.BoxGeometry(0.17, 0.03, 0.17), colM, 24, true) };
        for (const k in F) wd.people[k] = { j: mk(F[k].jacket, colM, max, true), p: mk(F[k].pants, colM, max, true), r: mk(F[k].rest, restM, max), n: 0 };
      }

      // jump lips, snow guns, SLOW banners, fences and lift-line ropes
      {
        const orange = keep(new T.MeshLambertMaterial({ color: 0xf26a1b })), blue = keep(new T.MeshLambertMaterial({ color: 0x1f66d6 })), yellow = keep(new T.MeshStandardMaterial({ color: 0xd8b21c, roughness: 0.6, metalness: 0.3 }));
        const poleGeo = keep(new T.CylinderGeometry(0.035, 0.035, 1, 6).translate(0, 0.5, 0)), poles = [], lips = [], guns = [], slows = [], fences = [], ropePts = [];
        for (const j of world.jumps) {
          if (j.kind !== "kicker") continue;
          const yaw = Math.atan2(j.dx, j.dz);
          lips.push({ x: j.x - j.dx * 0.25, y: world.height(j.x - j.dx * 0.3, j.z - j.dz * 0.3) + 0.02, z: j.z - j.dz * 0.25, yaw, sx: j.wid - 3.4 });
          for (const e of [-1, 1]) { const x = j.x - j.dz * e * (j.wid / 2 - 0.6), z = j.z + j.dx * e * (j.wid / 2 - 0.6); poles.push({ x, y: world.height(x, z), z, yaw: 0, sy: 1.7 }); }
        }
        for (const f of world.furn) {
          if (f.kind === "gun") guns.push(f);
          else if (f.kind === "slow") { slows.push({ x: f.x, y: f.y + 1.35, z: f.z, yaw: f.yaw + Math.PI }); for (const e of [-1, 1]) poles.push({ x: f.x + Math.cos(f.yaw) * 1.6 * e, y: f.y, z: f.z - Math.sin(f.yaw) * 1.6 * e, yaw: 0, sy: 2 }); }
          else if (f.kind === "fence") { fences.push({ x: f.x, y: f.y + 0.62, z: f.z, yaw: f.yaw + Math.PI / 2 }); for (const e of [-1, 0, 1]) poles.push({ x: f.x + Math.sin(f.yaw) * 4.6 * e, y: f.y, z: f.z + Math.cos(f.yaw) * 4.6 * e, yaw: 0, sy: 1.3 }); }
        }
        for (const r of world.ropes) { ropePts.push(r.ax, r.ay + 0.95, r.az, r.bx, r.by + 0.95, r.bz); for (let k = 0; k <= 4; k++) { const x = C.lerp(r.ax, r.bx, k / 4), z = C.lerp(r.az, r.bz, k / 4); poles.push({ x, y: world.height(x, z), z, yaw: 0, sy: 1 }); } }
        const instS = (geo, mat, list) => { const m = new T.InstancedMesh(geo, mat, Math.max(1, list.length)); m.count = list.length; list.forEach((t, i) => { tmpQ.setFromAxisAngle(T.Object3D.DefaultUp, t.yaw); tmpS.set(t.sx || 1, t.sy || 1, t.sz || 1); tmpM.compose(tmpP.set(t.x, t.y, t.z), tmpQ, tmpS); m.setMatrixAt(i, tmpM); }); m.frustumCulled = false; keep(m); return add(m); };
        // the line that takes every jump on a trail: thin pale-blue dashes on the snow, two on and one off
        {
          const P = [], I = []; let n = 0;
          for (const L of world.jumpLines) for (let k = 0, p = L.pts; k + 1 < p.length / 2; k++) {
            if (k % 3 === 2) continue;
            const ax = p[2 * k], az = p[2 * k + 1], bx = p[2 * k + 2], bz = p[2 * k + 3], l = Math.hypot(bx - ax, bz - az) || 1, nx = -(bz - az) / l * 0.14, nz = (bx - ax) / l * 0.14;
            P.push(ax - nx, world.height(ax, az) + 0.05, az - nz, ax + nx, world.height(ax, az) + 0.05, az + nz, bx - nx, world.height(bx, bz) + 0.05, bz - nz, bx + nx, world.height(bx, bz) + 0.05, bz + nz);
            I.push(n, n + 2, n + 1, n + 1, n + 2, n + 3); n += 4;
          }
          if (n) { const jg = keep(new T.BufferGeometry()); jg.setAttribute("position", new T.BufferAttribute(new Float32Array(P), 3)); jg.setIndex(I);
            const jl = add(new T.Mesh(jg, keep(new T.MeshBasicMaterial({ color: 0x3f9bff, transparent: true, opacity: 0.22, depthWrite: false, side: T.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 })))); jl.frustumCulled = false; jl.renderOrder = 1; wd.jumpLine = n / 4; }
        }
        // race courses: a START arch at each timed trail's gate and a chequered FINISH at its end; on the
        // slalom trail, pairs of red and blue poles with a flag each
        const starts = [], finishes = [], strips = [], stripsF = [], redP = [], blueP = [], redF = [], blueF = [];
        for (const rc of world.races.values()) {
          for (const [e, list] of [[rc.a, starts], [rc.b, finishes]]) {
            const half = Math.min(rc.half - 1, 11), yaw = Math.atan2(e.dx, e.dz) + Math.PI, y = Math.max(world.height(e.x - e.dz * half, e.z + e.dx * half), world.height(e.x + e.dz * half, e.z - e.dx * half), world.height(e.x, e.z));
            list.push({ x: e.x, y: y + 3.25, z: e.z, yaw, sx: 7 }); (list === starts ? strips : stripsF).push({ x: e.x, y: y + 3.9, z: e.z, yaw, sx: half * 2 });
            for (const s of [-1, 1]) { const x = e.x - e.dz * half * s, z = e.z + e.dx * half * s, gy = world.height(x, z); poles.push({ x, y: gy, z, yaw: 0, sy: y + 4.0 - gy, sx: 2.4, sz: 2.4 }); }
          }
          for (const q of rc.gates) for (const s of [-1, 1]) {
            const x = q.x - q.dz * C.RACE.open * s, z = q.z + q.dx * C.RACE.open * s, y = world.height(x, z), yaw = Math.atan2(q.dx, q.dz);
            (q.red ? redP : blueP).push({ x, y, z, yaw: 0, sy: 2.1, sx: 1.8, sz: 1.8 }); (q.red ? redF : blueF).push({ x: x - q.dz * 0.48 * -s, y: y + 1.7, z: z + q.dx * 0.48 * -s, yaw });
          }
        }
        const bannerTex = (text, bg, fg, check) => keep(canvasTex(512, 96, (c) => {
          c.fillStyle = bg; c.fillRect(0, 0, 512, 96);
          if (check) for (let i = 0; i < 32; i++) for (let j = 0; j < 6; j++) if ((i + j) & 1) { c.fillStyle = "#111418"; c.fillRect(i * 16, j * 16, 16, 16); }
          c.font = "900 70px 'Segoe UI', system-ui, sans-serif"; c.textAlign = "center"; c.textBaseline = "middle";
          if (check) { c.fillStyle = bg; c.fillRect(100, 8, 312, 80); } c.fillStyle = fg; c.fillText(text, 256, 52);
        }));
        const banner = keep(new T.PlaneGeometry(1, 1.3)), strip = keep(new T.BoxGeometry(1, 0.16, 0.1));
        // unlit, toned down a little, so a banner reads the same from either side and in any light
        instS(banner, keep(new T.MeshBasicMaterial({ map: bannerTex("START", "#16a34a", "#ffffff"), side: T.DoubleSide, color: 0xd0d0d0 })), starts);
        instS(banner, keep(new T.MeshBasicMaterial({ map: bannerTex("FINISH", "#f8fafc", "#111418", true), side: T.DoubleSide, color: 0xd0d0d0 })), finishes);
        instS(strip, keep(new T.MeshBasicMaterial({ color: 0x138a3e })), strips); instS(strip, keep(new T.MeshBasicMaterial({ color: 0x20242b })), stripsF);
        const redM = keep(new T.MeshLambertMaterial({ color: 0xdc2626, side: T.DoubleSide })), blueM = keep(new T.MeshLambertMaterial({ color: 0x2563eb, side: T.DoubleSide })), flag = keep(new T.PlaneGeometry(0.9, 0.62));
        instS(poleGeo, redM, redP); instS(poleGeo, blueM, blueP); instS(flag, redM, redF); instS(flag, blueM, blueF);
        instS(poleGeo, orange, poles); instS(keep(new T.BoxGeometry(1, 0.05, 0.3)), blue, lips);
        instS(keep(merge([{ geo: new T.CylinderGeometry(0.09, 0.12, 6.5, 6).translate(0, 3.25, 0) }, { geo: new T.CylinderGeometry(0.34, 0.26, 1.3, 10).rotateZ(1.2).translate(0.35, 6.6, 0) }, { geo: new T.BoxGeometry(0.5, 0.4, 0.5).translate(0, 0.2, 0) }])), yellow, guns);
        const slowTex = keep(canvasTex(256, 96, (c) => { c.fillStyle = "#f26a1b"; c.fillRect(0, 0, 256, 96); c.fillStyle = "#14161a"; c.font = "900 70px 'Segoe UI', system-ui, sans-serif"; c.textAlign = "center"; c.textBaseline = "middle"; c.fillText("SLOW", 128, 52); }));
        instS(keep(new T.PlaneGeometry(3.2, 1.1)), keep(new T.MeshLambertMaterial({ map: slowTex, side: T.DoubleSide })), slows);
        const netTex = keep(canvasTex(64, 32, (c) => { c.clearRect(0, 0, 64, 32); c.strokeStyle = "#f26a1b"; c.lineWidth = 2.4; for (let i = 0; i <= 8; i++) { c.beginPath(); c.moveTo(i * 8, 0); c.lineTo(i * 8, 32); c.stroke(); } for (let i = 0; i <= 4; i++) { c.beginPath(); c.moveTo(0, i * 8); c.lineTo(64, i * 8); c.stroke(); } })); netTex.wrapS = T.RepeatWrapping; netTex.repeat.set(6, 1);
        instS(keep(new T.PlaneGeometry(9.2, 1.1)), keep(new T.MeshLambertMaterial({ map: netTex, side: T.DoubleSide, alphaTest: 0.4 })), fences);
        const rg = keep(new T.BufferGeometry()); rg.setAttribute("position", new T.BufferAttribute(new Float32Array(ropePts), 3));
        add(new T.LineSegments(rg, keep(new T.LineBasicMaterial({ color: 0xf26a1b })))).frustumCulled = false;
      }

      // base lodges and waffle cabins (SkiCore puts them on the downhill side of each base)
      {
        const M = (color, extra) => keep(new T.MeshStandardMaterial(Object.assign({ color, roughness: 0.9 }, extra || {})));
        const timber = M(0x5b3d27), stone = M(0x676c73), roofM = M(0x2a2d33, { roughness: 0.7 }), snowM = M(0xeef3fa, { roughness: 1 }), glow = M(0x1a1208, { emissive: 0xffb45a, emissiveIntensity: 3.2 });
        const red = M(0xa5241b), white = M(0xf2efe8), dark = M(0x1c1d20);
        const prism = (w, h, d) => { const x = w / 2, z = d / 2, v = [-x, 0, z, x, 0, z, 0, h, z, x, 0, -z, -x, 0, -z, 0, h, -z, -x, 0, z, 0, h, z, 0, h, -z, -x, 0, z, 0, h, -z, -x, 0, -z, x, 0, z, x, 0, -z, 0, h, -z, x, 0, z, 0, h, -z, 0, h, z];
          const g = keep(new T.BufferGeometry()); g.setAttribute("position", new T.BufferAttribute(new Float32Array(v), 3)); g.computeVertexNormals(); return g; };
        const box = (w, h, d) => keep(new T.BoxGeometry(w, h, d));
        const at = (grp, geo, mat, x, y, z, ry) => { const m = new T.Mesh(geo, mat); m.position.set(x, y, z); if (ry) m.rotation.y = ry; grp.add(m); return m; };
        const bake = (grp) => fold(grp, keep);
        // Round logs with the photographed bark: each takes one of the photo's three courses, snow on its top.
        const logPile = () => {
          const P = [], N = [], UV = [], EP = [], EN = [], EUV = [];
          // axis x: the log runs along x at height p, z = q.  axis z: along z at x = p, height q.  axis y: a post at x = p, z = q
          const add = (axis, a0, a1, p, q, r, band, caps) => {
            const SEG = 10, vt = 0.996 - band * 0.331, vb = vt - 0.318, u0 = a0 / 1.9 + band * 0.37 + p * 0.13, u1 = a1 / 1.9 + band * 0.37 + p * 0.13;
            const pt = (a, c, s) => axis === "x" ? [a, p + s * r, q + c * r] : axis === "z" ? [p + c * r, q + s * r, a] : [p + c * r, a, q + s * r];
            const nm = (c, s) => axis === "x" ? [0, s, c] : axis === "z" ? [c, s, 0] : [c, 0, s], vOf = (c, s) => vb + (vt - vb) * ((axis === "y" ? c : s) + 1) / 2;
            for (let k = 0; k < SEG; k++) {
              const t0 = k / SEG * Math.PI * 2, t1 = (k + 1) / SEG * Math.PI * 2, c0 = Math.cos(t0), s0 = Math.sin(t0), c1 = Math.cos(t1), s1 = Math.sin(t1);
              const A = pt(a0, c0, s0), B = pt(a1, c0, s0), D = pt(a1, c1, s1), E = pt(a0, c1, s1), n0 = nm(c0, s0), n1 = nm(c1, s1), v0 = vOf(c0, s0), v1 = vOf(c1, s1);
              P.push(...A, ...B, ...D, ...A, ...D, ...E); N.push(...n0, ...n0, ...n1, ...n0, ...n1, ...n1); UV.push(u0, v0, u1, v0, u1, v1, u0, v0, u1, v1, u0, v1);
              for (const [a, sg, bit] of [[a0, -1, 1], [a1, 1, 2]]) if (caps & bit) {
                const O = pt(a, 0, 0), n = axis === "x" ? [sg, 0, 0] : axis === "z" ? [0, 0, sg] : [0, sg, 0];
                EP.push(...O, ...pt(a, c0, s0), ...pt(a, c1, s1)); EN.push(...n, ...n, ...n); EUV.push(0.5, 0.5, 0.5 + c0 * 0.47, 0.5 + s0 * 0.47, 0.5 + c1 * 0.47, 0.5 + s1 * 0.47);
              }
            }
          };
          const geo = (p, n, uv) => { const g2 = keep(new T.BufferGeometry()); g2.setAttribute("position", new T.BufferAttribute(new Float32Array(p), 3)); g2.setAttribute("normal", new T.BufferAttribute(new Float32Array(n), 3)); g2.setAttribute("uv", new T.BufferAttribute(new Float32Array(uv), 2)); return g2; };
          return { add, into: (grp) => { grp.add(new T.Mesh(geo(P, N, UV), logM), new T.Mesh(geo(EP, EN, EUV), logEndM)); } };
        };
        // The cabin's painted boards: the sign, the menu outside, the room seen through the window.
        const cabinArt = () => {
          const serif = "Georgia, 'Times New Roman', serif", chalk = "#f3efe2";
          const waffleIcon = (c, x, y, s) => { c.fillStyle = "#e0a13a"; c.fillRect(x - s, y - s, 2 * s, 2 * s); c.strokeStyle = "#8a4f14"; c.lineWidth = s * 0.16; for (let i = 0; i <= 3; i++) { c.beginPath(); c.moveTo(x - s + i * s * 2 / 3, y - s); c.lineTo(x - s + i * s * 2 / 3, y + s); c.moveTo(x - s, y - s + i * s * 2 / 3); c.lineTo(x + s, y - s + i * s * 2 / 3); c.stroke(); } };
          const menuBoard = (c, w, h) => {
            c.fillStyle = "#171a18"; c.fillRect(0, 0, w, h); const r = (n) => Math.abs(Math.sin(n * 91.7)) % 1;
            for (let i = 0; i < 260; i++) { c.fillStyle = "rgba(255,255,255," + (0.01 + r(i) * 0.03) + ")"; c.fillRect(r(i + 0.3) * w, r(i + 0.7) * h, 30 + r(i * 3) * 120, 2 + r(i * 7) * 5); }
            const u = w / 384; c.textAlign = "center"; c.fillStyle = chalk;
            c.font = "800 " + 56 * u + "px " + serif; c.fillText("WAFFLES", w / 2, 82 * u); c.font = "italic " + 25 * u + "px " + serif; c.fillText("hot off the iron", w / 2, 120 * u);
            c.fillRect(54 * u, 142 * u, 276 * u, 3 * u);
            c.font = "700 " + 35 * u + "px " + serif; c.fillStyle = "#f6c66a"; c.fillText("Chocolate drizzle", w / 2, 212 * u); c.fillStyle = "#ffb347"; c.fillText("Maple drizzle", w / 2, 330 * u);
            c.font = 25 * u + "px " + serif; c.fillStyle = chalk; c.fillText("a rush of speed", w / 2, 250 * u); c.fillText("big, floaty air", w / 2, 368 * u);
            c.fillRect(54 * u, 402 * u, 276 * u, 3 * u); c.font = "italic " + 27 * u + "px " + serif; c.fillText("Two to go, per run.", w / 2, 452 * u);
            waffleIcon(c, 62 * u, 474 * u, 15 * u); waffleIcon(c, w - 62 * u, 474 * u, 15 * u);
          };
          const sign = keep(canvasTex(1024, 256, (c) => {
            c.fillStyle = "#17382a"; c.fillRect(0, 0, 1024, 256); c.strokeStyle = "#f1dfb4"; c.lineWidth = 10; c.strokeRect(16, 16, 992, 224); c.lineWidth = 3; c.strokeRect(32, 32, 960, 192);
            c.fillStyle = "#0b1f16"; c.font = "800 118px " + serif; c.textAlign = "center"; c.textBaseline = "middle"; c.fillText("WAFFLE CABIN", 516, 140); c.fillStyle = "#f6e7c4"; c.fillText("WAFFLE CABIN", 512, 134);
          }));
          const menu = keep(canvasTex(768, 1024, (c) => menuBoard(c, 768, 1024)));
          const open = keep(canvasTex(256, 128, (c) => { c.fillStyle = "#a5241b"; c.fillRect(0, 0, 256, 128); c.strokeStyle = "#f6e7c4"; c.lineWidth = 6; c.strokeRect(8, 8, 240, 112); c.fillStyle = "#f6e7c4"; c.textAlign = "center"; c.font = "800 62px " + serif; c.fillText("OPEN", 128, 78); c.font = "italic 20px " + serif; c.fillText("hot waffles all day", 128, 106); }));
          const planks = keep(canvasTex(256, 256, (c) => { c.fillStyle = "#6b4a2e"; c.fillRect(0, 0, 256, 256); for (let i = 0; i < 8; i++) { c.fillStyle = i % 2 ? "rgba(0,0,0,0.1)" : "rgba(255,220,170,0.07)"; c.fillRect(i * 32, 0, 32, 256); c.fillStyle = "rgba(0,0,0,0.45)"; c.fillRect(i * 32, 0, 2, 256); } for (let i = 0; i < 90; i++) { c.fillStyle = "rgba(40,22,8,0.16)"; c.fillRect((i * 53) % 256, (i * 97) % 256, 1.5, 30 + (i * 13) % 60); } }));
          planks.wrapS = planks.wrapT = T.RepeatWrapping;
          const pine = keep(canvasTex(256, 256, (c) => { c.fillStyle = "#a87a45"; c.fillRect(0, 0, 256, 256); for (let i = 0; i < 150; i++) { c.fillStyle = i % 3 ? "rgba(70,40,12,0.13)" : "rgba(255,226,170,0.12)"; c.fillRect(0, (i * 97) % 256, 256, 1 + (i * 7) % 3); } for (let i = 0; i < 5; i++) { c.beginPath(); c.ellipse(30 + (i * 67) % 200, 20 + (i * 113) % 220, 9, 4, 0, 0, 7); c.fillStyle = "rgba(70,38,10,0.4)"; c.fill(); } }));
          // the room behind the server: 6.2 m x 3.9 m of warm plank wall, the chalkboard on the left, shelves on the right
          const inside = keep(canvasTex(2048, 1280, (c) => {
            const W = 2048, H = 1280, r = (n) => { const v = Math.sin(n * 127.1) * 43758.5453; return v - Math.floor(v); };
            const g0 = c.createLinearGradient(0, 0, 0, H); g0.addColorStop(0, "#5d3a1c"); g0.addColorStop(0.5, "#8a5a2c"); g0.addColorStop(1, "#4e2f16"); c.fillStyle = g0; c.fillRect(0, 0, W, H);
            for (let x = 0; x < W; x += 96) { c.fillStyle = "rgba(0,0,0,0.38)"; c.fillRect(x, 0, 4, H); c.fillStyle = "rgba(255,214,150," + (0.02 + r(x) * 0.07) + ")"; c.fillRect(x + 4, 0, 92, H); for (let k = 0; k < 5; k++) { c.fillStyle = "rgba(50,26,8,0.2)"; c.fillRect(x + 10 + r(x + k) * 76, r(x * 3 + k) * H, 2, 80 + r(x + k * 7) * 260); } }
            for (const [lx, ly] of [[760, 250], [1560, 250]]) {             // two pendant lamps and their pools of light
              const gl = c.createRadialGradient(lx, ly + 40, 10, lx, ly + 40, 760); gl.addColorStop(0, "rgba(255,206,128,0.85)"); gl.addColorStop(0.25, "rgba(255,180,96,0.36)"); gl.addColorStop(1, "rgba(255,160,80,0)"); c.fillStyle = gl; c.fillRect(0, 0, W, H);
              c.fillStyle = "#1c120a"; c.fillRect(lx - 2, 0, 4, ly - 40); c.beginPath(); c.moveTo(lx - 70, ly + 10); c.lineTo(lx - 26, ly - 44); c.lineTo(lx + 26, ly - 44); c.lineTo(lx + 70, ly + 10); c.closePath(); c.fillStyle = "#23301f"; c.fill();
              c.beginPath(); c.ellipse(lx, ly + 12, 56, 14, 0, 0, 7); c.fillStyle = "#fff3cf"; c.fill();
            }
            // the chalkboard
            c.fillStyle = "#3c2412"; c.fillRect(360, 356, 380, 546); c.save(); c.translate(380, 376); menuBoard(c, 340, 506); c.restore();
            // a string of bulbs across the top, and the corners falling away into shadow
            for (let i = 0; i <= 26; i++) { const x = 40 + i * 76, y = 96 + Math.sin(i / 26 * Math.PI * 5) * 26; const gb = c.createRadialGradient(x, y, 1, x, y, 30); gb.addColorStop(0, "rgba(255,244,200,1)"); gb.addColorStop(0.25, "rgba(255,200,110,0.6)"); gb.addColorStop(1, "rgba(255,170,80,0)"); c.fillStyle = gb; c.fillRect(x - 30, y - 30, 60, 60); }
            const vg = c.createRadialGradient(W / 2, H * 0.45, H * 0.3, W / 2, H * 0.45, W * 0.62); vg.addColorStop(0, "rgba(0,0,0,0)"); vg.addColorStop(1, "rgba(10,5,0,0.62)"); c.fillStyle = vg; c.fillRect(0, 0, W, H);
          }));
          // The shelves on the room's right-hand wall, painted on their own sheet (2.13 m x 1.23 m, about 960 px a
          // metre, clear where the wall shows through): syrup jugs, jars, tins, mugs, plates and a sack of mix,
          // each rounded with its own light and shadow.
          const shelves = keep(canvasTex(2048, 1182, (c) => {
            const hex = (h, k) => { const n = parseInt(h.slice(1), 16), f = (v) => Math.max(0, Math.min(255, Math.round(v * k))); return "rgb(" + f(n >> 16) + "," + f((n >> 8) & 255) + "," + f(n & 255) + ")"; };
            const round = (x, w, col) => { const g = c.createLinearGradient(x, 0, x + w, 0); g.addColorStop(0, hex(col, 0.5)); g.addColorStop(0.16, hex(col, 0.82)); g.addColorStop(0.36, hex(col, 1.22)); g.addColorStop(0.6, hex(col, 0.95)); g.addColorStop(1, hex(col, 0.42)); return g; };
            const cast = (draw) => { c.save(); c.shadowColor = "rgba(12,5,0,0.55)"; c.shadowBlur = 26; c.shadowOffsetX = 16; c.shadowOffsetY = 8; c.fillStyle = "rgba(20,10,2,0.9)"; draw(); c.fill(); c.restore(); };
            const shine = (x, y, w, h, a) => { const g = c.createLinearGradient(x, 0, x + w, 0); g.addColorStop(0, "rgba(255,255,255,0)"); g.addColorStop(0.5, "rgba(255,250,235," + a + ")"); g.addColorStop(1, "rgba(255,255,255,0)"); c.fillStyle = g; c.beginPath(); c.roundRect(x, y, w, h, w / 2); c.fill(); };
            const foot = (x, y, w) => { const g = c.createRadialGradient(x + w / 2, y, 2, x + w / 2, y, w * 0.62); g.addColorStop(0, "rgba(0,0,0,0.5)"); g.addColorStop(1, "rgba(0,0,0,0)"); c.fillStyle = g; c.fillRect(x - w * 0.2, y - 10, w * 1.4, 20); };
            const tag = (x, y, w, h, text, ink, size) => {      // a paper label, its words, and a rule under them
              c.fillStyle = "#f3e9d0"; c.beginPath(); c.roundRect(x, y, w, h, 6); c.fill(); c.strokeStyle = "rgba(90,50,20,0.55)"; c.lineWidth = 2; c.strokeRect(x + 5, y + 5, w - 10, h - 10);
              const g = c.createLinearGradient(x, 0, x + w, 0); g.addColorStop(0, "rgba(0,0,0,0.3)"); g.addColorStop(0.3, "rgba(0,0,0,0)"); g.addColorStop(0.7, "rgba(0,0,0,0)"); g.addColorStop(1, "rgba(0,0,0,0.38)"); c.fillStyle = g; c.fillRect(x, y, w, h);
              c.fillStyle = ink; c.textAlign = "center"; const lines = text.split("|"); c.font = "700 " + size + "px " + serif; lines.forEach((t, i) => c.fillText(t, x + w / 2, y + h / 2 + size * 0.35 + (i - (lines.length - 1) / 2) * size * 1.05, w - 14));
            };
            const jug = (x, y, w, h, col, text) => {             // a syrup jug: shoulders, a short neck, a loop handle, a cap
              const nw = w * 0.36, nh = h * 0.16, body = () => { c.beginPath(); c.moveTo(x, y); c.lineTo(x, y - h * 0.62); c.quadraticCurveTo(x, y - h * 0.84, x + (w - nw) / 2, y - h + nh); c.lineTo(x + (w - nw) / 2, y - h); c.lineTo(x + (w + nw) / 2, y - h); c.lineTo(x + (w + nw) / 2, y - h + nh); c.quadraticCurveTo(x + w, y - h * 0.84, x + w, y - h * 0.62); c.lineTo(x + w, y); c.closePath(); };
              cast(body); foot(x, y, w);
              c.strokeStyle = hex(col, 0.7); c.lineWidth = w * 0.07; c.beginPath(); c.ellipse(x + (w + nw) / 2 + w * 0.13, y - h + nh * 1.15, w * 0.14, nh * 0.62, 0, 0, 7); c.stroke();
              c.fillStyle = round(x, w, col); body(); c.fill();
              const gl = c.createLinearGradient(0, y - h, 0, y); gl.addColorStop(0, "rgba(255,200,120,0.25)"); gl.addColorStop(0.5, "rgba(0,0,0,0)"); gl.addColorStop(1, "rgba(0,0,0,0.35)"); c.fillStyle = gl; body(); c.fill();
              c.fillStyle = round(x + (w - nw) / 2 - 4, nw + 8, "#3a2a1c"); c.beginPath(); c.roundRect(x + (w - nw) / 2 - 4, y - h - 20, nw + 8, 26, 5); c.fill();
              shine(x + w * 0.2, y - h * 0.66, w * 0.09, h * 0.56, 0.5);
              if (text) tag(x + w * 0.12, y - h * 0.5, w * 0.76, h * 0.34, text, "#8a2a12", Math.min(34, w * 0.2));
            };
            const jar = (x, y, w, h, fill, level, bits) => {     // a glass jar with a screw lid, part full
              cast(() => { c.beginPath(); c.roundRect(x, y - h, w, h, 14); }); foot(x, y, w);
              c.fillStyle = "rgba(190,214,220,0.28)"; c.beginPath(); c.roundRect(x, y - h, w, h, [18, 18, 12, 12]); c.fill();
              const top = y - h * level; c.save(); c.beginPath(); c.roundRect(x + 5, y - h + 5, w - 10, h - 9, [14, 14, 9, 9]); c.clip();
              c.fillStyle = round(x, w, fill); c.fillRect(x, top, w, y - top);
              if (bits) for (let i = 0; i < 90; i++) { const bx = x + 8 + ((i * 53) % 97) / 97 * (w - 16), by = top + 6 + ((i * 31) % 89) / 89 * (y - top - 10); c.fillStyle = bits[i % bits.length]; c.beginPath(); c.ellipse(bx, by, w * 0.075, w * 0.06, i, 0, 7); c.fill(); c.strokeStyle = "rgba(0,0,0,0.22)"; c.lineWidth = 1; c.stroke(); }
              c.fillStyle = "rgba(255,255,255,0.16)"; c.beginPath(); c.ellipse(x + w / 2, top, w / 2 - 5, 7, 0, 0, 7); c.fill(); c.restore();
              c.strokeStyle = "rgba(235,245,248,0.7)"; c.lineWidth = 3; c.beginPath(); c.roundRect(x + 1.5, y - h + 1.5, w - 3, h - 3, [18, 18, 12, 12]); c.stroke();
              c.fillStyle = round(x - 4, w + 8, "#b9bec6"); c.beginPath(); c.roundRect(x - 4, y - h - 24, w + 8, 30, 5); c.fill(); c.fillStyle = "rgba(0,0,0,0.25)"; for (let i = 0; i < 3; i++) c.fillRect(x - 4, y - h - 17 + i * 8, w + 8, 2);
              shine(x + w * 0.16, y - h * 0.9, w * 0.1, h * 0.78, 0.62); shine(x + w * 0.78, y - h * 0.8, w * 0.05, h * 0.5, 0.25);
            };
            const tin = (x, y, w, h, col, text) => {              // a canister with a pressed lid and a band
              cast(() => { c.beginPath(); c.roundRect(x, y - h, w, h, 8); }); foot(x, y, w);
              c.fillStyle = round(x, w, col); c.beginPath(); c.roundRect(x, y - h, w, h, [6, 6, 10, 10]); c.fill();
              c.fillStyle = round(x - 3, w + 6, "#d9c9a4"); c.beginPath(); c.roundRect(x - 3, y - h - 6, w + 6, 34, 6); c.fill(); c.fillStyle = "rgba(0,0,0,0.3)"; c.fillRect(x - 3, y - h + 26, w + 6, 3);
              c.fillStyle = "rgba(246,231,196,0.92)"; c.fillRect(x, y - h * 0.62, w, 4); c.fillRect(x, y - h * 0.2, w, 4);
              c.fillStyle = "#f6e7c4"; c.textAlign = "center"; c.font = "800 " + Math.min(40, w * 0.24) + "px " + serif; c.fillText(text, x + w / 2, y - h * 0.36, w - 16);
              const g = c.createLinearGradient(x, 0, x + w, 0); g.addColorStop(0, "rgba(0,0,0,0.3)"); g.addColorStop(0.3, "rgba(0,0,0,0)"); g.addColorStop(1, "rgba(0,0,0,0.4)"); c.fillStyle = g; c.fillRect(x, y - h * 0.62, w, h * 0.46);
              shine(x + w * 0.2, y - h * 0.92, w * 0.08, h * 0.84, 0.35);
            };
            const mug = (x, y, w, h, col, band) => {              // a stoneware mug with its handle and a dark mouth
              cast(() => { c.beginPath(); c.roundRect(x, y - h, w, h, 10); });
              c.strokeStyle = hex(col, 0.72); c.lineWidth = w * 0.11; c.beginPath(); c.ellipse(x + w * 1.02, y - h * 0.5, w * 0.22, h * 0.27, 0, -1.9, 1.9); c.stroke();
              c.fillStyle = round(x, w, col); c.beginPath(); c.roundRect(x, y - h, w, h, [4, 4, 14, 14]); c.fill();
              if (band) { c.fillStyle = round(x, w, band); c.fillRect(x, y - h * 0.5, w, h * 0.17); }
              c.fillStyle = hex(col, 1.15); c.beginPath(); c.ellipse(x + w / 2, y - h, w / 2, 7, 0, 0, 7); c.fill(); c.fillStyle = "rgba(40,22,10,0.85)"; c.beginPath(); c.ellipse(x + w / 2, y - h, w / 2 - 6, 4.5, 0, 0, 7); c.fill();
              shine(x + w * 0.2, y - h * 0.88, w * 0.1, h * 0.76, 0.4);
            };
            const mugs = (x, y, col, band) => { foot(x, y, 104); mug(x, y, 104, 96, col, band); mug(x + 3, y - 102, 98, 92, col, band); };
            const plates = (x, y, w, n) => {                      // a stack of plates, rim over rim
              cast(() => { c.beginPath(); c.roundRect(x, y - n * 11 - 8, w, n * 11 + 8, 8); }); foot(x, y, w);
              for (let i = 0; i < n; i++) { const py = y - 7 - i * 11; c.fillStyle = round(x, w, "#e9e4d8"); c.beginPath(); c.ellipse(x + w / 2, py, w / 2, 9, 0, 0, 7); c.fill(); c.strokeStyle = "rgba(60,40,20,0.4)"; c.lineWidth = 1.5; c.stroke(); }
              c.fillStyle = "rgba(255,255,255,0.5)"; c.beginPath(); c.ellipse(x + w / 2, y - 7 - (n - 1) * 11, w / 2 - 14, 5, 0, 0, 7); c.fill();
            };
            const sack = (x, y, w, h, text) => {                  // a paper sack of mix, its top rolled over
              const shape = () => { c.beginPath(); c.moveTo(x + 4, y); c.lineTo(x, y - h * 0.86); c.lineTo(x + w * 0.08, y - h); c.lineTo(x + w * 0.92, y - h); c.lineTo(x + w, y - h * 0.86); c.lineTo(x + w - 4, y); c.closePath(); };
              cast(shape); foot(x, y, w); c.fillStyle = round(x, w, "#c9a36a"); shape(); c.fill();
              c.fillStyle = hex("#c9a36a", 0.72); c.fillRect(x + w * 0.06, y - h, w * 0.88, h * 0.1); c.strokeStyle = "rgba(70,40,12,0.35)"; c.lineWidth = 2; for (let i = 1; i < 4; i++) { c.beginPath(); c.moveTo(x + w * i / 4, y - h * 0.88); c.lineTo(x + w * i / 4 + (i - 2) * 6, y); c.stroke(); }
              tag(x + w * 0.1, y - h * 0.66, w * 0.8, h * 0.42, text, "#7a2412", Math.min(30, w * 0.17));
            };
            const cups = (x, y, w, n) => {                        // a sleeve of paper cups
              cast(() => { c.beginPath(); c.roundRect(x, y - 60 - n * 13, w, 60 + n * 13, 6); }); foot(x, y, w);
              for (let i = 0; i < n; i++) { const cy = y - i * 13, t = w * 0.1; c.fillStyle = round(x, w, i % 4 === 3 ? "#b3261e" : "#efe9dc"); c.beginPath(); c.moveTo(x + t, cy); c.lineTo(x, cy - 60); c.lineTo(x + w, cy - 60); c.lineTo(x + w - t, cy); c.closePath(); c.fill(); c.fillStyle = "rgba(0,0,0,0.22)"; c.fillRect(x, cy - 60, w, 3); }
            };
            const bottle = (x, y, w, h, col, capCol, text) => {   // a squeeze bottle of sauce with a pointed cap
              cast(() => { c.beginPath(); c.roundRect(x, y - h * 0.8, w, h * 0.8, 12); }); foot(x, y, w);
              c.fillStyle = round(x, w, col); c.beginPath(); c.roundRect(x, y - h * 0.78, w, h * 0.78, [w * 0.4, w * 0.4, 10, 10]); c.fill();
              c.fillStyle = round(x + w * 0.3, w * 0.4, capCol); c.beginPath(); c.moveTo(x + w * 0.3, y - h * 0.76); c.lineTo(x + w * 0.44, y - h); c.lineTo(x + w * 0.56, y - h); c.lineTo(x + w * 0.7, y - h * 0.76); c.closePath(); c.fill();
              tag(x + w * 0.08, y - h * 0.52, w * 0.84, h * 0.3, text, "#3a1d0c", Math.min(24, w * 0.24)); shine(x + w * 0.2, y - h * 0.72, w * 0.1, h * 0.64, 0.45);
            };
            for (const sy of [520, 1087]) {                        // the two boards on iron brackets, and their shadow on the wall
              const gs = c.createLinearGradient(0, sy + 34, 0, sy + 95); gs.addColorStop(0, "rgba(10,4,0,0.62)"); gs.addColorStop(1, "rgba(10,4,0,0)"); c.fillStyle = gs; c.fillRect(30, sy + 34, 1988, 61);
              for (const bx of [150, 1024, 1898]) { c.fillStyle = "#15110d"; c.beginPath(); c.moveTo(bx - 9, sy + 30); c.lineTo(bx + 9, sy + 30); c.lineTo(bx + 9, sy + 92); c.lineTo(bx - 9, sy + 92); c.closePath(); c.fill(); c.strokeStyle = "#15110d"; c.lineWidth = 8; c.beginPath(); c.moveTo(bx + 60, sy + 34); c.quadraticCurveTo(bx + 14, sy + 44, bx, sy + 90); c.stroke(); }
              const gb = c.createLinearGradient(0, sy, 0, sy + 34); gb.addColorStop(0, "#8a5a2e"); gb.addColorStop(0.22, "#6a4020"); gb.addColorStop(1, "#3a2010"); c.fillStyle = gb; c.fillRect(24, sy, 2000, 34);
              c.fillStyle = "rgba(255,220,160,0.35)"; c.fillRect(24, sy, 2000, 3); for (let i = 0; i < 26; i++) { c.fillStyle = "rgba(30,14,4,0.22)"; c.fillRect(30 + ((i * 197) % 1980), sy + 6 + (i * 7) % 22, 60 + (i * 37) % 160, 1.5); }
            }
            let y = 520;                                           // top shelf
            jug(70, y, 190, 330, "#b4611c", "PURE|MAPLE"); jar(300, y, 150, 250, "#3a1d0c", 0.72); tin(490, y, 190, 270, "#a5241b", "COCOA"); mugs(730, y, "#ece6d8", "#b3261e");
            jar(890, y, 160, 280, "#f4efe6", 0.8, ["#fbf7ef", "#f1e6dc", "#fde3e6"]); bottle(1100, y, 110, 300, "#4a2412", "#2a1408", "FUDGE"); jug(1260, y, 150, 250, "#c77a22", "MAPLE"); tin(1460, y, 170, 220, "#1f5a3a", "TEA"); cups(1680, y, 100, 16); jar(1830, y, 150, 210, "#d9a03a", 0.66);
            y = 1087;                                              // bottom shelf
            plates(60, y, 230, 12); jar(340, y, 160, 270, "#2a1508", 0.78, ["#3a1f0e", "#4a2a14", "#241106"]); sack(550, y, 220, 310, "WAFFLE|MIX"); tin(820, y, 180, 250, "#1f4f86", "SUGAR");
            jug(1050, y, 180, 310, "#a9540f", "PURE|MAPLE"); mugs(1280, y, "#2f5a7a", "#f1e9d6"); jar(1440, y, 150, 240, "#f0e9da", 0.7, ["#e23b3b", "#f2b233", "#3f9b57", "#3b7fd9", "#f4f1ea"]); bottle(1640, y, 105, 290, "#b4611c", "#8a2a12", "MAPLE"); tin(1790, y, 190, 280, "#e9dcc0", "FLOUR");
            // the tin of flour's letters want dark ink on its pale side
            c.fillStyle = "#5a3418"; c.textAlign = "center"; c.font = "800 40px " + serif; c.fillText("FLOUR", 1885, y - 280 * 0.36, 174);
          }));
          return { sign, menu, open, planks, pine, inside, shelves };
        };
        const F = C.CABIN.floor;
        let cabinArtOnce = null;               // one set of painted boards for every cabin on the mountain
        const goods = (grp) => {
          const china = M(0xf4f1ea, { roughness: 0.4 }), brass = M(0xc9a24a, { roughness: 0.35, metalness: 0.7 });
          // on the counter: a plate of each waffle, syrup, a tip jar and the bell
          const crust = keep(litMat({ color: 0xffffff }, 0.55, [0.6, 0.31, 0.09])), tops = { maple: keep(litMat({ map: waffleM.maple.map }, 1.0)), chocolate: keep(litMat({ map: waffleM.chocolate.map }, 1.0)) }, wm = (kind) => [crust, crust, tops[kind], crust, crust, crust];
          for (const [x, kind] of [[0.9, "maple"], [-0.94, "chocolate"]]) {
            at(grp, keep(new T.CylinderGeometry(0.15, 0.12, 0.014, 18)), china, x, F + 1.132, 2.62);
            for (let i = 0; i < 3; i++) { const w = new T.Mesh(box(0.17, 0.03, 0.17), wm(kind)); w.position.set(x + (i - 1) * 0.012, F + 1.155 + i * 0.031, 2.62); w.rotation.y = 0.3 + i * 0.5; if (i === 2) { w.rotation.set(1.05, 0, 0.1); w.position.set(x, F + 1.2, 2.76); } w.userData.live = true; grp.add(w); }
          }
          at(grp, keep(new T.CylinderGeometry(0.036, 0.042, 0.15, 10)), M(0x8a3c0c, { roughness: 0.25 }), 0.42, F + 1.2, 2.72); at(grp, keep(new T.CylinderGeometry(0.018, 0.022, 0.05, 8)), red, 0.42, F + 1.3, 2.72);
          at(grp, keep(new T.CylinderGeometry(0.036, 0.042, 0.15, 10)), M(0x2a1408, { roughness: 0.25 }), -0.46, F + 1.2, 2.74); at(grp, keep(new T.CylinderGeometry(0.018, 0.022, 0.05, 8)), white, -0.46, F + 1.3, 2.74);
          at(grp, keep(new T.SphereGeometry(0.045, 12, 8, 0, 6.3, 0, 1.6)), brass, 0.2, F + 1.135, 2.78); at(grp, keep(new T.CylinderGeometry(0.008, 0.008, 0.03, 6)), brass, 0.2, F + 1.19, 2.78);
          at(grp, box(0.13, 0.1, 0.09), M(0x2a2d33, { metalness: 0.5, roughness: 0.4 }), -0.2, F + 1.175, 2.76); at(grp, box(0.11, 0.02, 0.07), white, -0.2, F + 1.232, 2.76);
        };
        const tables = (p, plankM) => {
          // picnic tables out front, each on its own patch of snow
          for (const [lx, lz, ry] of [[-8.4, 4.4, 0.35], [8.2, 5.0, -0.5]]) {
            const cy = Math.cos(p.yaw), sy = Math.sin(p.yaw), wx = p.x + lx * cy + lz * sy, wz = p.z - lx * sy + lz * cy, t = new T.Group(); t.position.set(wx, world.height(wx, wz), wz); t.rotation.y = p.yaw + ry;
            at(t, box(1.9, 0.06, 0.78), plankM, 0, 0.76, 0); at(t, box(1.7, 0.05, 0.5), snowM, -0.06, 0.815, 0.05);
            for (const sz of [-1, 1]) { at(t, box(1.9, 0.05, 0.28), plankM, 0, 0.46, sz * 0.66); for (const sx of [-1, 1]) at(t, box(0.09, 0.95, 0.09), timber, sx * 0.74, 0.4, sz * 0.36).rotation.x = sz * 0.52; }
            for (const sx of [-1, 1]) at(t, box(0.09, 0.07, 1.5), timber, sx * 0.74, 0.42, 0);
            bake(t); add(t);
          }
        };
        // Mad River Glen's Snack Shack, after the real one: a grey clapboard shed with white trim, a lean-to
        // roof with its rafter tails showing, a black sign board over a three-part window, a plain wood
        // counter, a door in the side, and feather banners out front. Same axes and window as the cabin.
        let shackArtOnce = null;
        const shackArt = () => {
          const clap = keep(canvasTex(256, 256, (c) => {
            c.fillStyle = "#737d88"; c.fillRect(0, 0, 256, 256); const bh = 256 / 6;
            for (let i = 0; i < 6; i++) { const y = i * bh, g = c.createLinearGradient(0, y, 0, y + bh); g.addColorStop(0, "rgba(255,255,255,0.12)"); g.addColorStop(0.78, "rgba(0,0,0,0.04)"); g.addColorStop(0.93, "rgba(0,0,0,0.42)"); g.addColorStop(1, "rgba(0,0,0,0.6)"); c.fillStyle = g; c.fillRect(0, y, 256, bh); }
            for (let i = 0; i < 160; i++) { c.fillStyle = i % 3 ? "rgba(20,26,34,0.07)" : "rgba(255,255,255,0.05)"; c.fillRect((i * 71) % 256, (i * 37) % 256, 24 + (i * 13) % 60, 1); }
          }));
          clap.wrapS = clap.wrapT = T.RepeatWrapping; clap.repeat.set(1 / 0.9, 1 / 0.78);
          const sign = keep(canvasTex(1024, 320, (c) => {
            c.fillStyle = "#14161a"; c.fillRect(0, 0, 1024, 320); for (let i = 0; i < 200; i++) { c.fillStyle = "rgba(255,255,255," + (0.01 + ((i * 37) % 7) * 0.004) + ")"; c.fillRect((i * 131) % 1024, (i * 53) % 320, 60 + (i * 17) % 160, 3); }
            c.textAlign = "center"; c.textBaseline = "middle"; c.fillStyle = "#f3efe2"; c.font = "800 150px 'Segoe UI', Arial, sans-serif"; c.fillText("SNACK SHACK", 512, 140);
            c.font = "italic 44px Georgia, serif"; c.fillStyle = "#f6c66a"; c.fillText("waffles, hot off the iron", 512, 262);
          }));
          const banner = keep(canvasTex(128, 512, (c) => {
            c.clearRect(0, 0, 128, 512); c.beginPath(); c.moveTo(8, 508); c.lineTo(8, 78); c.bezierCurveTo(8, 2, 122, 2, 122, 96); c.lineTo(104, 508); c.closePath(); c.fillStyle = "#f6f5f1"; c.fill(); c.lineWidth = 7; c.strokeStyle = "#b3261e"; c.stroke();
            c.fillStyle = "#1f7a45"; c.beginPath(); c.arc(62, 96, 36, 0, 7); c.fill(); c.strokeStyle = "#fff"; c.lineWidth = 4; for (let k = 0; k < 3; k++) { const a = k * Math.PI / 3; c.beginPath(); c.moveTo(62 - Math.cos(a) * 26, 96 - Math.sin(a) * 26); c.lineTo(62 + Math.cos(a) * 26, 96 + Math.sin(a) * 26); c.stroke(); }
            c.save(); c.translate(58, 320); c.rotate(-Math.PI / 2); c.fillStyle = "#b3261e"; c.font = "800 40px 'Segoe UI', Arial, sans-serif"; c.textAlign = "center"; c.textBaseline = "middle"; c.fillText("MAD RIVER GLEN", 0, 0); c.restore();
          }));
          const flag = keep(canvasTex(260, 140, (c) => { for (let i = 0; i < 13; i++) { c.fillStyle = i % 2 ? "#f4f2ee" : "#b22234"; c.fillRect(0, i * 140 / 13, 260, 140 / 13 + 1); } c.fillStyle = "#2b3a78"; c.fillRect(0, 0, 104, 76); c.fillStyle = "#fff"; for (let j = 0; j < 5; j++) for (let i = 0; i < 6; i++) { c.beginPath(); c.arc(10 + i * 17, 9 + j * 15, 2.6, 0, 7); c.fill(); } }));
          return { clap, sign, banner, flag };
        };
        const shack = (grp, p) => {
          const art = cabinArtOnce || (cabinArtOnce = cabinArt()), sa = shackArtOnce || (shackArtOnce = shackArt());
          const X = 2.3, ZF = 2.2, ZB = -1.2, HF = 3.15, HB = 2.45, tan = (HF - HB) / (ZF - ZB), ang = Math.atan(tan), roofY = (z) => F + HB + (z - ZB) * tan + 0.06;
          const side = keep(new T.MeshStandardMaterial({ map: sa.clap, emissiveMap: sa.clap, emissive: new T.Color(0.5, 0.48, 0.45), roughness: 0.9, side: T.DoubleSide })), whiteT = M(0xf3f2ee, { roughness: 0.7, emissive: 0x4a4640 }), pineM = keep(new T.MeshStandardMaterial({ map: art.pine, roughness: 0.8 })), black = M(0x15171a, { roughness: 0.8 });
          const glass = M(0x22333f, { roughness: 0.15, metalness: 0.3, transparent: true, opacity: 0.45 }), pink = M(0xf2a0b4, { roughness: 0.8, emissive: 0x5a2a30 }), pole = M(0xb9bec6, { roughness: 0.4, metalness: 0.6 });
          const wall = (pts, holes) => { const sh = new T.Shape(pts.map(q => new T.Vector2(q[0], q[1]))); for (const h of holes || []) sh.holes.push(new T.Path(h.map(q => new T.Vector2(q[0], q[1])))); return keep(new T.ShapeGeometry(sh)); };
          // the four walls in clapboard: the front with the window cut out of it, the sides sloping back
          at(grp, wall([[-X, F - 0.3], [X, F - 0.3], [X, F + HF], [-X, F + HF]], [[[-1.42, F + 1.1], [-1.42, F + 2.34], [1.42, F + 2.34], [1.42, F + 1.1]]]), side, 0, 0, ZF);
          at(grp, wall([[-X, F - 0.3], [X, F - 0.3], [X, F + HB], [-X, F + HB]]), side, 0, 0, ZB);
          for (const sx of [-1, 1]) at(grp, wall([[ZB, F - 0.3], [ZF, F - 0.3], [ZF, F + HF], [ZB, F + HB]]), side, sx * X, 0, 0, -Math.PI / 2);
          at(grp, box(2 * X, 2.6, ZF - ZB), M(0x4c5258), 0, F - 1.6, (ZF + ZB) / 2);                                      // what it stands on, under the snow
          for (const sx of [-1, 1]) { at(grp, box(0.15, HF + 0.3, 0.15), whiteT, sx * X, F + HF / 2 - 0.15, ZF); at(grp, box(0.15, HB + 0.3, 0.15), whiteT, sx * X, F + HB / 2 - 0.15, ZB); }      // corner boards
          at(grp, box(2 * X + 0.14, 0.26, 0.06), whiteT, 0, F + HF - 0.13, ZF + 0.04);                                    // the white band under the eave
          for (const sx of [-1, 1]) { const m = at(grp, box(0.06, 0.2, (ZF - ZB) / Math.cos(ang)), whiteT, sx * (X + 0.04), F + (HF + HB) / 2 - 0.1, (ZF + ZB) / 2); m.rotation.x = -ang; }
          // the lean-to roof: boards, snow on top, a wood fascia, and the rafter tails under the front overhang
          const z0 = ZB - 0.3, z1 = ZF + 0.65, zc = (z0 + z1) / 2, len = (z1 - z0) / Math.cos(ang);
          at(grp, box(2 * X + 0.9, 0.1, len), pineM, 0, roofY(zc) + 0.05, zc).rotation.x = -ang;
          at(grp, box(2 * X + 1.0, 0.17, len + 0.1), snowM, 0, roofY(zc) + 0.2, zc).rotation.x = -ang;
          at(grp, box(2 * X + 0.9, 0.24, 0.06), pineM, 0, roofY(z1) - 0.02, z1).rotation.x = -ang;
          for (let i = 0; i < 8; i++) at(grp, box(0.07, 0.17, 0.8), pineM, -X - 0.3 + i * (2 * X + 0.6) / 7, roofY(ZF + 0.28) - 0.09, ZF + 0.28).rotation.x = -ang;
          // the window: white frame in three parts, glass either side, the hatch open in the middle
          at(grp, box(2.98, 0.11, 0.16), whiteT, 0, F + 2.36, ZF); at(grp, box(2.98, 0.08, 0.16), whiteT, 0, F + 1.08, ZF);
          for (const x of [-1.44, -0.54, 0.54, 1.44]) at(grp, box(0.1, 1.3, 0.16), whiteT, x, F + 1.72, ZF);
          for (const sx of [-1, 1]) { at(grp, box(0.82, 1.18, 0.02), glass, sx * 0.99, F + 1.72, ZF - 0.03); at(grp, box(0.82, 0.05, 0.05), whiteT, sx * 0.99, F + 1.74, ZF); at(grp, box(0.22, 0.28, 0.012), pink, sx * 0.99, F + 2.04, ZF - 0.005); }
          at(grp, keep(new T.PlaneGeometry(0.5, 0.25)), keep(new T.MeshLambertMaterial({ map: art.open })), 0.99, F + 1.4, ZF + 0.005);
          // the black board over the window, and the chalkboard menu in its wood frame
          at(grp, box(2.16, 0.7, 0.05), black, 0, F + 2.8, ZF + 0.03); at(grp, keep(new T.PlaneGeometry(2.06, 0.64)), keep(new T.MeshLambertMaterial({ map: sa.sign })), 0, F + 2.8, ZF + 0.06);
          at(grp, box(0.7, 0.94, 0.05), pineM, 1.87, F + 1.72, ZF + 0.03); at(grp, keep(new T.PlaneGeometry(0.6, 0.82)), keep(new T.MeshLambertMaterial({ map: art.menu })), 1.87, F + 1.72, ZF + 0.06);
          // the counter shelf, and the door in the side wall
          at(grp, box(3.2, 0.07, 0.76), pineM, 0, F + 1.09, ZF + 0.36); for (const x of [-1.3, 0, 1.3]) at(grp, box(0.07, 0.46, 0.07), pineM, x, F + 0.9, ZF + 0.26).rotation.x = -0.7;
          at(grp, box(0.05, 2.02, 0.92), black, -X - 0.02, F + 1.0, 0.45); for (const dz of [-0.51, 0.51]) at(grp, box(0.08, 2.14, 0.11), whiteT, -X - 0.03, F + 1.06, 0.45 + dz); at(grp, box(0.08, 0.11, 1.13), whiteT, -X - 0.03, F + 2.08, 0.45);
          // inside: the lit room, and the server at the hatch
          at(grp, box(2 * X - 0.1, 0.1, ZF - ZB - 0.1), dark, 0, F + 0.02, (ZF + ZB) / 2);
          at(grp, keep(new T.PlaneGeometry(4.5, 2.9)), keep(litMat({ map: art.inside }, 1.0)), 0, F + 1.5, -0.7);
          at(grp, keep(new T.PlaneGeometry(1.546, 0.893)), keep(litMat({ map: art.shelves, transparent: true, alphaTest: 0.02 }, 1.0)), 0.955, F + 1.652, -0.68);
          const sv = new T.Mesh(keep(new T.PlaneGeometry(0.86, 0.72)), keep(litMat({ map: serverShackTex, transparent: true, alphaTest: 0.03 }, 1.08))); sv.userData.live = true; sv.position.set(-0.05, F + 1.435, 1.82); grp.add(sv);
          wd.servers.push({ mesh: sv, y: F + 1.435, x: p.x, z: p.z });
          goods(grp);
          // out front: two feather banners, the flag at the corner, a bin and a barrel
          const bannerM = keep(new T.MeshLambertMaterial({ map: sa.banner, transparent: true, alphaTest: 0.5, side: T.DoubleSide }));
          for (const [x, z, ry] of [[-3.5, 3.4, 0.5], [3.7, 3.0, -0.4]]) { at(grp, keep(new T.CylinderGeometry(0.02, 0.025, 4.0, 6)), pole, x, F + 1.85, z); const b = at(grp, keep(new T.PlaneGeometry(0.78, 3.1)), bannerM, x + 0.38 * Math.cos(ry), F + 2.3, z - 0.38 * Math.sin(ry), ry); b.userData.live = true; }
          at(grp, keep(new T.CylinderGeometry(0.02, 0.02, 2.3, 6)), pole, -X - 0.25, F + HF + 0.85, ZF + 0.1).rotation.z = 0.22;
          at(grp, keep(new T.PlaneGeometry(1.05, 0.57)), keep(new T.MeshLambertMaterial({ map: sa.flag, side: T.DoubleSide })), -X - 1.02, F + HF + 1.6, ZF + 0.1).userData.live = true;
          at(grp, keep(new T.CylinderGeometry(0.3, 0.25, 0.86, 12)), M(0x6f757c, { roughness: 0.6 }), 3.15, F + 0.3, 3.2); at(grp, keep(new T.CylinderGeometry(0.31, 0.31, 0.98, 12)), M(0x2f6fb5, { roughness: 0.5 }), 3.9, F + 0.36, 3.45);
          tables(p, keep(new T.MeshStandardMaterial({ map: art.planks, roughness: 0.9 })));
        };
        // The snowcat, after the red groomers that work these hills at night: two wide rubber tracks with
        // aluminium cleats running round five road wheels and a drive sprocket, a glazed cab set forward
        // over them, the engine deck behind with its grilles and stack, a twelve-way blade on a push
        // frame in front and the tiller with its finishing comb behind. The mountain's own logo is on
        // the doors and the deck (the image file itself, on a white plate). Front is -z, the snow is y = 0.
        const logoTex = () => {
          const cv = document.createElement("canvas"), A = 2; cv.height = 512; cv.width = Math.round(512 * A); const c = cv.getContext("2d"), W = cv.width; c.fillStyle = "#f7f6f2"; c.fillRect(0, 0, W, 512);
          const t = keep(new T.CanvasTexture(cv)); t.encoding = T.sRGBEncoding; t.anisotropy = 8;
          const im = new Image(); im.onload = () => { const k = Math.min((W - 70) / im.width, 442 / im.height), w = im.width * k, h = im.height * k; c.drawImage(im, W / 2 - w / 2, 256 - h / 2, w, h); t.needsUpdate = true; t.userData = { ok: true }; };
          im.src = "ski/img/logo.svg"; return t;
        };
        const TRACK = { z0: -1.75, z1: 1.75, r: 0.47, w: 1.3, x: 1.52, n: 30 };
        TRACK.len = 2 * (TRACK.z1 - TRACK.z0) + 2 * Math.PI * TRACK.r;
        const trackAt = (u, o) => {            // round the loop: along the snow going back, up over the sprocket, forward along the top, down the front
          const L = TRACK.z1 - TRACK.z0, A = Math.PI * TRACK.r, r = TRACK.r; u = ((u % TRACK.len) + TRACK.len) % TRACK.len;
          if (u < L) { o.z = TRACK.z0 + u; o.y = 0; o.a = 0; }
          else if (u < L + A) { const t = (u - L) / r; o.z = TRACK.z1 + Math.sin(t) * r; o.y = r - Math.cos(t) * r; o.a = t; }
          else if (u < 2 * L + A) { o.z = TRACK.z1 - (u - L - A); o.y = 2 * r; o.a = Math.PI; }
          else { const t = (u - 2 * L - A) / r; o.z = TRACK.z0 - Math.sin(t) * r; o.y = r + Math.cos(t) * r; o.a = Math.PI + t; }
          return o;
        };
        catParts(trackAt, TRACK);
        const snowcat = (grp, p) => {
          const body = M(0xc4161c, { roughness: 0.42, metalness: 0.25, emissive: 0x2a0406 }), bodyDk = M(0x8f0f14, { roughness: 0.5, metalness: 0.2 }), blk = M(0x17191c, { roughness: 0.6, metalness: 0.3 }), frame = M(0x2b2f35, { roughness: 0.55, metalness: 0.5 });
          const alu = M(0xb9bfc7, { roughness: 0.35, metalness: 0.8 }), rubber = M(0x101113, { roughness: 0.95 }), glass = M(0x1b2a36, { roughness: 0.08, metalness: 0.7, emissive: 0x0a141c }), chrome = M(0xdfe3e8, { roughness: 0.2, metalness: 0.9 });
          const lamp = keep(litMat({ color: 0xffffff }, 3.2, [1, 0.95, 0.82])), amber = keep(litMat({ color: 0xffffff }, 4, [1, 0.55, 0.08])), tail = keep(litMat({ color: 0xffffff }, 2.2, [1, 0.1, 0.06]));
          const cyl = (r0, r1, h, n) => keep(new T.CylinderGeometry(r0, r1, h, n || 12));
          const ext = (pts, depth) => { const sh = new T.Shape(pts.map(q => new T.Vector2(q[0], q[1]))); const g = new T.ExtrudeGeometry(sh, { depth, bevelEnabled: false }); g.translate(0, 0, -depth / 2); g.rotateY(-Math.PI / 2); return keep(g); };   // a (z, y) outline, extruded across x
          const part = (geo, mat, x, y, z, rx, ry, rz) => { const m = at(grp, geo, mat, x, y, z); m.rotation.set(rx || 0, ry || 0, rz || 0); return m; };
          // --- the running gear, each side
          const beltTex = keep(canvasTex(64, 256, (c) => { c.fillStyle = "#17181a"; c.fillRect(0, 0, 64, 256); for (let i = 0; i < 5; i++) { c.fillStyle = "#26282b"; c.fillRect(4 + i * 12, 0, 8, 256); } c.fillStyle = "rgba(255,255,255,0.05)"; for (let i = 0; i < 40; i++) c.fillRect((i * 29) % 64, (i * 53) % 256, 2, 5); }));
          beltTex.wrapS = beltTex.wrapT = T.RepeatWrapping; beltTex.repeat.set(1, 8);
          const beltM = keep(new T.MeshStandardMaterial({ map: beltTex, roughness: 0.95, side: T.DoubleSide }));
          const o = {}, N = 72, bp = [], bu = [], bi = [];
          for (let i = 0; i <= N; i++) { trackAt(i / N * TRACK.len, o); bp.push(-TRACK.w / 2, o.y, o.z, TRACK.w / 2, o.y, o.z); bu.push(0, i / N, 1, i / N); if (i < N) { const a = i * 2; bi.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); } }
          const beltG = keep(new T.BufferGeometry()); beltG.setAttribute("position", new T.BufferAttribute(new Float32Array(bp), 3)); beltG.setAttribute("uv", new T.BufferAttribute(new Float32Array(bu), 2)); beltG.setIndex(bi); beltG.computeVertexNormals();
          const cleatG = keep(new T.BoxGeometry(TRACK.w + 0.06, 0.075, 0.05).translate(0, -0.03, 0)), cleats = new T.InstancedMesh(cleatG, alu, TRACK.n * 2); cleats.userData.live = true; cleats.frustumCulled = false; keep(cleats); grp.add(cleats);
          for (const sx of [-1, 1]) {
            const x = sx * TRACK.x; part(beltG, beltM, x, 0.03, 0).userData.live = true;
            for (let i = 0; i < 5; i++) { const z = -1.5 + i * 0.75; part(cyl(0.4, 0.4, 0.34, 18), rubber, x, 0.47, z, 0, 0, Math.PI / 2); part(cyl(0.22, 0.22, 0.36, 12), alu, x, 0.47, z, 0, 0, Math.PI / 2); part(cyl(0.07, 0.07, 0.4, 8), blk, x, 0.47, z, 0, 0, Math.PI / 2);
              for (const ox of [-0.42, 0.42]) { part(cyl(0.4, 0.4, 0.2, 14), rubber, x + ox, 0.47, z, 0, 0, Math.PI / 2); part(cyl(0.2, 0.2, 0.23, 10), alu, x + ox, 0.47, z, 0, 0, Math.PI / 2); part(cyl(0.06, 0.06, 0.26, 6), blk, x + ox, 0.47, z, 0, 0, Math.PI / 2); } }
            part(cyl(0.42, 0.42, 0.5, 16), frame, x, 0.5, 1.95, 0, 0, Math.PI / 2); part(cyl(0.3, 0.3, 0.54, 8), alu, x, 0.5, 1.95, 0, 0, Math.PI / 2);                 // drive sprocket
            part(box(0.16, 0.18, 3.5), frame, x, 0.47, 0.1); part(box(0.16, 0.5, 0.16), frame, x - sx * 0.45, 0.72, -1.0); part(box(0.16, 0.5, 0.16), frame, x - sx * 0.45, 0.72, 1.0);   // the bogie beam and its arms
            part(box(TRACK.w + 0.1, 0.04, 2.1), blk, x, 1.07, 0.85); part(box(0.04, 0.16, 2.1), blk, x + sx * (TRACK.w / 2 + 0.05), 1.0, 0.85);                             // fender over the rear half
            part(box(0.5, 0.05, 0.9), frame, sx * 1.42, 0.98, -1.45); part(box(0.5, 0.05, 0.3), frame, sx * 1.42, 0.72, -1.72);                                              // steps up to the door
          }
          // --- chassis, cab and engine deck
          part(box(1.7, 0.55, 4.5), frame, 0, 0.82, 0.05); part(box(2.2, 0.12, 4.3), blk, 0, 1.08, 0.05);
          part(ext([[-2.25, 1.1], [-2.36, 1.62], [-2.3, 1.84], [0.3, 1.84], [0.3, 1.1]], 2.36), body, 0, 0, 0);                       // cab, below the glass
          part(ext([[-2.27, 1.84], [-1.62, 2.98], [0.12, 2.98], [0.3, 1.84]], 2.26), blk, 0, 0, 0);                                  // the pillars and frames
          part(ext([[-1.78, 2.98], [-1.7, 3.08], [0.2, 3.08], [0.24, 2.98]], 2.4), body, 0, 0, 0);                                    // roof
          { const g = keep(new T.PlaneGeometry(2.08, 1.24)); const m = part(g, glass, 0, 2.4, -1.955); m.rotation.set(-Math.atan2(0.65, 1.14), Math.PI, 0); m.rotation.order = "YXZ"; }   // windscreen
          part(box(0.035, 1.3, 0.05), blk, 0, 2.4, -1.97, Math.atan2(0.65, 1.14));
          for (const sx of [-1, 1]) {
            const side = new T.Shape([[-1.95, 1.9], [-1.5, 2.9], [0.0, 2.9], [0.16, 1.9]].map(q => new T.Vector2(q[0] * -sx, q[1])));
            part(keep(new T.ShapeGeometry(side)), glass, sx * 1.135, 0, 0, 0, sx * Math.PI / 2);
            part(box(0.03, 1.02, 0.07), blk, sx * 1.14, 2.4, -0.82); part(box(0.03, 0.06, 1.9), blk, sx * 1.14, 1.9, -0.9);                                              // the door's post and sill
            part(box(0.03, 0.05, 0.2), chrome, sx * 1.2, 1.72, -0.72);                                                                                                 // door handle
            part(box(0.05, 0.05, 0.5), blk, sx * 1.42, 2.3, -1.95, 0, sx * -0.9); part(box(0.05, 0.42, 0.26), blk, sx * 1.62, 2.3, -2.12); part(box(0.02, 0.36, 0.2), chrome, sx * 1.62, 2.3, -2.09);   // mirror on its arm
            part(box(0.02, 0.62, 0.04), blk, sx * 0.5, 2.3, -2.0, Math.atan2(0.65, 1.14), 0, sx * 0.5);                                                                 // wipers
            for (const lx of [0.42, 0.86]) { part(box(0.3, 0.2, 0.16), blk, sx * lx, 3.2, -1.62); part(box(0.24, 0.14, 0.02), lamp, sx * lx, 3.2, -1.71); }               // work lights on the roof bar
            part(box(0.34, 0.17, 0.06), lamp, sx * 0.82, 1.5, -2.34, -0.2); part(box(0.14, 0.1, 0.05), amber, sx * 1.08, 1.5, -2.31, -0.2);                               // headlights and indicators
            part(box(0.22, 0.14, 0.06), tail, sx * 0.95, 1.75, 2.33); part(box(0.26, 0.18, 0.14), blk, sx * 0.8, 3.16, 0.1); part(box(0.2, 0.12, 0.02), lamp, sx * 0.8, 3.16, 0.18);   // tail lights, rear work lights
          }
          part(keep(new T.PlaneGeometry(2.0, 0.98)), glass, 0, 2.42, 0.225, Math.atan2(0.18, 1.14));                                  // rear window
          part(box(1.9, 0.06, 0.06), blk, 0, 3.12, -1.62); part(cyl(0.085, 0.1, 0.16, 12), amber, 0.0, 3.19, -0.7); part(cyl(0.11, 0.11, 0.04, 12), blk, 0, 3.1, -0.7);     // the light bar, and the beacon
          part(cyl(0.008, 0.012, 1.3, 5), blk, -0.95, 3.7, -0.1);                                                                    // aerial
          part(ext([[0.3, 1.1], [0.3, 2.02], [0.55, 2.12], [2.1, 2.02], [2.3, 1.7], [2.3, 1.1]], 2.36), body, 0, 0, 0);               // engine deck
          part(box(2.1, 0.05, 1.5), bodyDk, 0, 2.1, 1.3, 0.03); for (let i = 0; i < 7; i++) part(box(1.5, 0.03, 0.06), blk, 0, 2.14, 0.75 + i * 0.18);                     // the lid and its louvres
          const grille = keep(canvasTex(128, 64, (c) => { c.fillStyle = "#101214"; c.fillRect(0, 0, 128, 64); for (let i = 0; i < 9; i++) { c.fillStyle = "#2c3036"; c.fillRect(0, i * 7 + 1, 128, 3); } })), grilleM = keep(new T.MeshStandardMaterial({ map: grille, roughness: 0.6, metalness: 0.4 }));
          for (const sx of [-1, 1]) part(keep(new T.PlaneGeometry(0.42, 0.42)), grilleM, sx * 1.185, 1.62, 1.98, 0, sx * Math.PI / 2);
          part(keep(new T.PlaneGeometry(1.5, 0.5)), grilleM, 0, 1.5, 2.305);
          part(cyl(0.065, 0.065, 1.2, 10), chrome, 0.95, 2.6, 0.55); part(cyl(0.085, 0.085, 0.5, 10), blk, 0.95, 2.45, 0.55); part(cyl(0.065, 0.065, 0.22, 10), chrome, 0.95, 3.22, 0.62, 0.7);   // exhaust stack
          // the mountain's logo: on both doors and both sides of the deck
          const logoM = keep(new T.MeshStandardMaterial({ map: logoTex(), roughness: 0.5, emissive: 0x1a1a1a })); wd.catLogo = logoM.map;
          const LA = 2, plate = (maxW, maxH) => { const w = Math.min(maxW, maxH * LA); return keep(new T.PlaneGeometry(w, w / LA)); };
          for (const sx of [-1, 1]) { part(plate(1.0, 0.56), logoM, sx * 1.186, 1.47, -1.05, 0, sx * Math.PI / 2); part(plate(1.35, 0.74), logoM, sx * 1.186, 1.57, 1.02, 0, sx * Math.PI / 2); }
          // --- the blade: curved mouldboard with a steel edge and a toothed top, wings, push frame and rams
          { const bm = M(0xc4161c, { roughness: 0.5, metalness: 0.3, side: T.DoubleSide, emissive: 0x2a0406 }), R = 0.95, zc = -4.25, yc = 0.55, bp = [], bi = [], NB = 10;
            for (let i = 0; i <= NB; i++) { const t = -0.5 + 1.3 * i / NB, z = zc + R * Math.cos(t), y = yc + R * Math.sin(t); bp.push(-2.25, y, z, 2.25, y, z); if (i < NB) { const q = i * 2; bi.push(q, q + 1, q + 2, q + 1, q + 3, q + 2); } }
            const g = keep(new T.BufferGeometry()); g.setAttribute("position", new T.BufferAttribute(new Float32Array(bp), 3)); g.setIndex(bi); g.computeVertexNormals();
            part(g, bm, 0, 0, 0); part(box(4.5, 0.12, 0.04), alu, 0, 0.1, -3.43, -0.5);
            for (let i = 0; i < 22; i++) part(keep(new T.ConeGeometry(0.06, 0.15, 4)), blk, -2.15 + i * 0.2048, 1.3, -3.62, 0.6);
            for (let i = 0; i < 5; i++) part(box(0.06, 1.0, 0.1), bodyDk, -1.8 + i * 0.9, 0.66, -3.27, -0.15);                         // ribs up the back of it
            for (const sx of [-1, 1]) { part(box(0.05, 0.95, 0.6), bm, sx * 2.38, 0.62, -3.72, 0, sx * 0.45); part(box(0.14, 0.14, 1.5), frame, sx * 0.75, 0.58, -2.6, 0.1); part(cyl(0.045, 0.045, 0.9, 8), chrome, sx * 0.75, 0.98, -2.82, 1.15); part(cyl(0.075, 0.075, 0.55, 8), blk, sx * 0.75, 1.14, -2.46, 1.15); }
            part(box(1.9, 0.45, 0.14), frame, 0, 0.6, -3.2); }
          // --- the tiller: its frame, the housing over the cutter shaft, and the comb that lays the corduroy
          for (const sx of [-1, 1]) { part(box(0.14, 0.14, 1.5), frame, sx * 0.7, 0.78, 2.85, -0.2); part(cyl(0.05, 0.05, 0.9, 8), chrome, sx * 0.7, 1.15, 2.75, -1.2); }
          part(box(2.0, 0.16, 0.16), frame, 0, 0.66, 3.5);
          part(keep(new T.CylinderGeometry(0.36, 0.36, 5.0, 14, 1, false, 0, Math.PI).rotateZ(Math.PI / 2).rotateX(Math.PI / 2 + 0.2)), body, 0, 0.3, 3.62); part(box(5.0, 0.05, 0.12), blk, 0, 0.3, 3.28);
          for (const sx of [-1, 1]) part(box(0.05, 0.5, 0.85), bodyDk, sx * 2.52, 0.3, 3.7);
          const comb = keep(canvasTex(256, 64, (c) => { c.fillStyle = "#1b2026"; c.fillRect(0, 0, 256, 64); for (let i = 0; i < 64; i++) { c.fillStyle = i % 2 ? "#0c0e11" : "#2c333c"; c.fillRect(i * 4, 26, 4, 38); } c.fillStyle = "#3a424d"; c.fillRect(0, 22, 256, 3); }));
          part(keep(new T.PlaneGeometry(5.0, 0.95)), keep(new T.MeshStandardMaterial({ map: comb, roughness: 0.8, side: T.DoubleSide })), 0, 0.17, 4.42, -Math.PI / 2 + 0.3);
          const c = { grp, prop: p, cleats, belt: beltTex, tread: 0, drawn: null };
          wd.cats.push(c); layCleats(c);
        };
        // The Waffle Hut: a log cabin on a stone footing with a covered porch across the front and
        // the serving window under it. Local axes: +z is the front, y = F is the floor and the deck.
        const cabin = (grp, p) => {
          const art = cabinArtOnce || (cabinArtOnce = cabinArt()), ice = M(0xd4e9f6, { roughness: 0.12, transparent: true, opacity: 0.8 }), trim = keep(new T.MeshStandardMaterial({ map: art.pine, roughness: 0.8 })), green = M(0x8a1c14, { roughness: 0.8 }), greenLt = M(0xb23a2a, { roughness: 0.8 });
          const plankM = keep(new T.MeshStandardMaterial({ map: art.planks, roughness: 0.9 }));
          const X = 3.2, Z = 2.2, R = 0.2, HC = 0.37, L = logPile();
          for (let i = 0; i < 8; i++) {                                 // the walls: eight courses, corners crossed
            const y = F + R + i * HC, b = i % 3;
            if (i >= 3 && i <= 5) { L.add("x", -X - 0.42, -1.04, y, Z, R, b, 1); L.add("x", 1.04, X + 0.42, y, Z, R, (b + 1) % 3, 2); } else L.add("x", -X - 0.42, X + 0.42, y, Z, R, b, 3);
            L.add("x", -X - 0.42, X + 0.42, y, -Z, R, (b + 2) % 3, 3);
            for (const sx of [-1, 1]) L.add("z", -Z - 0.42, i === 7 ? 4.85 : Z + 0.42, sx * X, y + HC / 2, R, (i + (sx > 0 ? 1 : 2)) % 3, 3);
          }
          const beamY = F + R + 7 * HC + HC / 2 - 0.37;                 // the porch: posts, a tie beam, the ridge
          for (const sx of [-1, 1]) L.add("y", F, beamY - 0.17, sx * 3.0, 4.4, 0.17, sx > 0 ? 0 : 2, 0);
          L.add("x", -3.75, 3.75, beamY, 4.4, 0.18, 1, 3); L.add("z", -2.8, 4.85, 0, F + 4.72, 0.17, 2, 3);
          L.into(grp); wd.cabinLogs = (wd.cabinLogs || 0) + 1;
          const slope = 0.569, ang = Math.atan(slope), ridge = F + 5.0;
          for (const sx of [-1, 1]) {                                   // the roof, deep in snow, with icicles along the eaves
            const cx = sx * 2.0, cy = ridge - slope * 2.0;
            at(grp, box(4.62, 0.12, 7.75), plankM, cx, cy + 0.06, 1.0).rotation.z = -sx * ang;
            at(grp, box(4.78, 0.34, 7.95), snowM, cx + sx * Math.sin(ang) * 0.26, cy + 0.06 + Math.cos(ang) * 0.26, 1.0).rotation.z = -sx * ang;
            at(grp, box(4.3, 0.2, 7.6), snowM, cx - sx * 0.1 + sx * Math.sin(ang) * 0.5, cy + 0.06 + Math.cos(ang) * 0.5, 0.95).rotation.z = -sx * ang;
            for (let i = 0; i < 15; i++) { const h = 0.16 + ((i * 37) % 11) * 0.03, z = -2.6 + i * 0.52 + ((i * 13) % 5) * 0.04; at(grp, keep(new T.ConeGeometry(0.03, h, 5)), ice, sx * 4.02, ridge - slope * 4.02 + 0.05 - h / 2, z).rotation.x = Math.PI; }
            { const w = 0.7, y = 1.68, x = sx * 1.52; at(grp, box(w, 1.12, 0.05), green, x, F + y, 2.43); at(grp, box(w - 0.06, 0.07, 0.03), greenLt, x, F + y + 0.4, 2.47); at(grp, box(w - 0.06, 0.07, 0.03), greenLt, x, F + y - 0.4, 2.47); at(grp, box(0.98, 0.07, 0.03), greenLt, x, F + y, 2.47).rotation.z = sx * 0.86; }
            at(grp, box(0.12, 1.22, 0.5), trim, sx * 1.07, F + 1.69, 2.2);                                               // window jambs
            at(grp, box(0.08, 0.5, 0.08), trim, sx * 1.0, F + 0.88, 2.6).rotation.x = -0.75;                             // counter brackets
            at(grp, box(0.1, 2.6, 2.9), M(0x3a2718), sx * 3.8, F - 1.4, 3.5);                                            // deck skirt
          }
          at(grp, keep(new T.CylinderGeometry(0.3, 0.3, 7.9, 8)), snowM, 0, ridge + 0.3, 1.0).rotation.x = Math.PI / 2;
          at(grp, prism(6.9, 1.96, 0.14), plankM, 0, F + 3.02, 2.2); at(grp, prism(6.9, 1.96, 0.14), plankM, 0, F + 3.02, -2.2);     // gables over the log walls
          at(grp, prism(7.5, 2.2, 0.1), plankM, 0, beamY + 0.12, 4.42);                                                   // and across the porch front, where the sign hangs
          at(grp, keep(new T.PlaneGeometry(3.5, 0.875)), keep(new T.MeshLambertMaterial({ map: art.sign })), 0, beamY + 0.78, 4.5); at(grp, box(3.66, 1.02, 0.06), timber, 0, beamY + 0.78, 4.46);
          at(grp, keep(new T.TorusGeometry(0.24, 0.085, 6, 14)), M(0x1f5a32), 0, beamY + 1.62, 4.52); at(grp, box(0.2, 0.1, 0.06), red, 0, beamY + 1.39, 4.6); at(grp, box(0.07, 0.2, 0.05), red, -0.07, beamY + 1.31, 4.6).rotation.z = -0.3; at(grp, box(0.07, 0.2, 0.05), red, 0.07, beamY + 1.31, 4.6).rotation.z = 0.3;
          at(grp, box(6.9, 3.6, 4.9), stone, 0, F - 1.8, 0);                                                              // footing, deck, steps
          at(grp, box(7.7, 0.16, 2.9), plankM, 0, F - 0.08, 3.5); at(grp, box(7.7, 2.6, 0.1), M(0x3a2718), 0, F - 1.4, 4.93);
          at(grp, box(2.8, 0.5, 0.55), plankM, 0, F - 0.42, 5.2); at(grp, box(2.8, 0.9, 0.55), plankM, 0, F - 0.78, 5.72);
          at(grp, box(1.0, 5.6, 1.0), stone, -2.0, F + 2.7, -1.1); at(grp, box(1.16, 0.24, 1.16), snowM, -2.0, F + 5.6, -1.1);                 // chimney
          at(grp, box(2.38, 0.14, 0.52), trim, 0, F + 2.33, 2.2); at(grp, box(2.6, 0.07, 1.2), trim, 0, F + 1.09, 2.32);                       // window header, and the counter
          at(grp, box(6.2, 0.1, 4.2), dark, 0, F + 0.02, 0);                                                              // floor
          // inside: the lit room, and the server at the window
          at(grp, keep(new T.PlaneGeometry(6.2, 3.9)), keep(litMat({ map: art.inside }, 1.0)), 0, F + 1.95, -0.25);
          at(grp, keep(new T.PlaneGeometry(2.13, 1.23)), keep(litMat({ map: art.shelves, transparent: true, alphaTest: 0.02 }, 1.0)), 1.315, F + 2.155, -0.23);
          const sv = new T.Mesh(keep(new T.PlaneGeometry(0.86, 0.72)), keep(litMat({ map: serverTex, transparent: true, alphaTest: 0.03 }, 1.08))); sv.userData.live = true; sv.position.set(-0.05, F + 1.435, 1.82); grp.add(sv);
          wd.servers.push({ mesh: sv, y: F + 1.435, x: p.x, z: p.z });
          goods(grp);
          // on the wall: the menu to the right of the window, an OPEN sign and a rack of skis to the left
          at(grp, keep(new T.PlaneGeometry(1.06, 1.42)), keep(new T.MeshLambertMaterial({ map: art.menu })), 2.56, F + 1.72, 2.47); at(grp, box(1.2, 1.56, 0.06), timber, 2.56, F + 1.72, 2.43);
          at(grp, keep(new T.PlaneGeometry(0.72, 0.36)), keep(new T.MeshLambertMaterial({ map: art.open })), -2.55, F + 2.35, 2.46); at(grp, box(0.78, 0.42, 0.04), timber, -2.55, F + 2.35, 2.43);
          at(grp, box(1.2, 0.07, 0.1), timber, -2.55, F + 1.25, 2.5);
          {                                    // two pairs of skis and a board leaning on the rail, tails on the deck, top sheets out
            const D = SkiGear.DESIGNS, lean = (o, x, len, tilt, fan, roll) => { o.rotation.set(Math.PI / 2 - tilt, fan, roll); o.position.set(x, F + len / 2 * Math.cos(tilt) + 0.01, 2.56 + len / 2 * Math.sin(tilt) + 0.03); grp.add(o); };
            lean(rackSki(D[1 % D.length].id), -3.06, 1.68, 0.1, 0.02, 0.1); lean(rackSki(D[1 % D.length].id), -2.92, 1.68, 0.115, -0.015, -0.08);
            lean(rackSki(D[4 % D.length].id), -2.7, 1.68, 0.105, 0.025, 0.06); lean(rackSki(D[4 % D.length].id), -2.56, 1.68, 0.1, -0.02, -0.1);
            lean(rackBoard(D[2 % D.length].id), -2.22, 1.6, 0.13, 0.03, 0);
          }
          // strings of bulbs under the porch
          const bulb = keep(new T.SphereGeometry(0.05, 6, 5)), bulbM = keep(litMat({ color: 0xffffff }, 5.5, [1, 0.72, 0.36]));
          for (let i = 0; i <= 14; i++) { const u = i / 14; at(grp, bulb, bulbM, -3.6 + u * 7.2, beamY - 0.28 - Math.sin(u * Math.PI) * 0.22, 4.56); }
          for (let i = 0; i <= 12; i++) { const u = i / 12; at(grp, bulb, bulbM, -1.9 + u * 3.8, F + 2.62 - Math.sin(u * Math.PI) * 0.13, 2.5); }
          for (const sx of [-1, 1]) for (let i = 1; i <= 5; i++) at(grp, bulb, bulbM, sx * 2.92, beamY + 0.1 - Math.sin(i / 6 * Math.PI) * 0.16, 2.45 + i * 0.33);
          // smoke from the chimney
          const puffs = []; for (let i = 0; i < 6; i++) { const s = new T.Sprite(keep(litMat({ map: smokeTex, transparent: true, depthWrite: false, opacity: 0.5 }, 1.2, null, true))); s.userData.live = true; grp.add(s); puffs.push(s); }
          wd.smokes.push({ puffs, x: -2.0, y: F + 5.75, z: -1.1 });
          tables(p, plankM);
        };
        wd.servers = []; wd.smokes = []; wd.cats = [];
        for (const p of world.props) {
          const grp = new T.Group(); grp.position.set(p.x, p.y - 0.4, p.z); grp.rotation.y = p.yaw;
          if (p.kind === "waffle") {            // stand the cabin so its deck is a step above the snow at the front, whatever the slope
            const cy = Math.cos(p.yaw), sy = Math.sin(p.yaw), gh = (lx, lz) => world.height(p.x + lx * cy + lz * sy, p.z - lx * sy + lz * cy);
            p.floorY = Math.max(gh(0, 6.1), gh(-3.6, 5), gh(3.6, 5)) + (world.shop.style === "shack" ? 0.1 : 0.5); grp.position.y = p.floorY - C.CABIN.floor;
          }
          if (p.kind === "lodge") {
            at(grp, box(22.6, 1.8, 12.6), stone, 0, 0.9, 0); at(grp, box(22, 6, 12), timber, 0, 4.6, 0);
            at(grp, prism(25, 5.4, 14), roofM, 0, 7.6, 0); at(grp, prism(25.4, 5.5, 14.4), snowM, 0, 7.95, 0).scale.set(1, 1, 0.98);
            at(grp, box(2.2, 5, 2.2), stone, 7.5, 11, -2); at(grp, box(2.6, 0.4, 2.6), snowM, 7.5, 13.6, -2);
            for (let i = -3; i <= 3; i++) if (i) at(grp, box(2.1, 2.3, 0.2), glow, i * 2.9, 5, 6.02);
            at(grp, box(2.2, 3.2, 0.25), dark, 0, 3.2, 6.02); at(grp, box(9, 0.3, 3), timber, 0, 1.9, 7.4);
          } else if (p.kind === "cat") snowcat(grp, p);
          else (world.shop.style === "shack" ? shack : cabin)(grp, p);
          bake(grp); add(grp);
          if (p.kind === "cat") seatCat(wd.cats[wd.cats.length - 1], p.x, p.z, p.yaw);
        }
      }

      // trail signs: a pool of boards, dressed as the rider comes near
      wd.signs = [];
      const postGeo = keep(new T.CylinderGeometry(0.09, 0.1, 3.3, 6).translate(0, 1.65, 0)), boardGeo = keep(new T.BoxGeometry(3.3, 0.86, 0.09)), faceGeo = keep(new T.PlaneGeometry(3.2, 0.78));
      for (let i = 0; i < 10; i++) {
        const grp = new T.Group(), cv = document.createElement("canvas"); cv.width = 512; cv.height = 128;
        const tex = keep(new T.CanvasTexture(cv)); tex.encoding = T.sRGBEncoding; tex.anisotropy = 8;
        const face = new T.Mesh(faceGeo, keep(new T.MeshLambertMaterial({ map: tex }))); face.position.set(0, 2.75, 0.052);
        const board = new T.Mesh(boardGeo, wood); board.position.y = 2.75;
        const p1 = new T.Mesh(postGeo, wood), p2 = new T.Mesh(postGeo, wood); p1.position.x = -1.3; p2.position.x = 1.3; p1.position.z = p2.position.z = -0.1;
        grp.add(p1, p2, board, face); grp.visible = false; add(grp);
        wd.signs.push({ grp, cv, tex, sign: -1 });
      }
      wd.signT = 0;
      if (opts && opts.kit) g.setKit(opts.kit);
      g.setCondition(opts && opts.condition || g.condition);
    };

    // The snowcat's cleats, set round both tracks at the distance the tracks have run; and the machine
    // itself, sat on the snow at (x, z) and tipped to the slope under it. yaw is the model's (front is -z).
    const LOGO_SVG = new Set(["sugarbush", "breckenridge"]), LOGO_ASPECT = { bolton: 4.89, stowe: 2.05, snowbowl: 1.05, pico: 1.75, cochrans: 2.4, madriver: 1.08, sugarbush: 3.2, breckenridge: 0.98 };
    const catO = {}, catX = new T.Vector3(), catY = new T.Vector3(), catZ = new T.Vector3(), catE = new T.Euler();
    let layCleats = null, seatCat = null;
    const catParts = (trackAt, TRACK) => {
      layCleats = (c) => {
        const gap = TRACK.len / TRACK.n; let i = 0;
        for (const sx of [-1, 1]) for (let k = 0; k < TRACK.n; k++) {
          trackAt(k * gap - c.tread, catO);
          tmpQ.setFromEuler(catE.set(-catO.a, 0, 0)); tmpS.set(1, 1, 1);
          c.cleats.setMatrixAt(i++, tmpM.compose(tmpP.set(sx * TRACK.x, catO.y + 0.03, catO.z), tmpQ, tmpS));
        }
        c.cleats.instanceMatrix.needsUpdate = true; c.belt.offset.y = c.tread / TRACK.len; c.drawn = c.tread;
      };
      seatCat = (c, x, z, yaw) => {
        const w = g.world, sy = Math.sin(yaw), cy = Math.cos(yaw), h = (lx, lz) => w.height(x + lx * cy + lz * sy, z - lx * sy + lz * cy);
        catZ.set(sy * 4, h(0, 2) - h(0, -2), cy * 4).normalize(); catX.set(cy * 3, h(1.5, 0) - h(-1.5, 0), -sy * 3).normalize(); catY.crossVectors(catZ, catX).normalize(); catX.crossVectors(catY, catZ);
        c.grp.quaternion.setFromRotationMatrix(tmpM.makeBasis(catX, catY, catZ));
        c.grp.position.set(x, (h(0, 2) + h(0, -2) + h(1.5, 0) + h(-1.5, 0)) / 4 + 0.02, z);
      };
    };

    // Chairs round every lift near the camera, and the people sitting on the ones going up.
    const swingQ = new T.Quaternion();
    function moveChairs(time, all, mine) {
      const m = wd.chairs, P = wd.people, S = P && P.seat, hi = wd.chairHi, bars = wd.barHi; let dirty = false, ns = 0, nh = 0, nb = 0;
      for (const l of wd.liftAnim) {
        const far = Math.hypot(l.cx - camera.position.x, l.cz - camera.position.z) - l.r;
        if (!all && far > 700) continue;
        dirty = true; tmpS.set(1, 1, 1);
        for (let k = 0; k < l.n2; k++) {
          C.chairPose(l.line, C.chairU(l.line, k, time), pose);
          tmpQ.setFromAxisAngle(T.Object3D.DefaultUp, pose.rot);
          if (mine && mine.sw && mine.lift === l.lift && mine.k === k) tmpQ.multiply(swingQ.setFromAxisAngle(AX, mine.sw));      // the rider's own chair swings from its grip
          tmpM.compose(tmpP.set(pose.x, pose.y, pose.z), tmpQ, tmpS);
          // the nearest few are drawn in full, with the bar down over anyone riding and up on the empties
          if (!all && nh < CHAIR_HI && Math.hypot(pose.x - camera.position.x, pose.z - camera.position.z) < CHAIR_NEAR) {
            hi.setMatrixAt(nh++, tmpM);
            if (!(mine && mine.lift === l.lift && mine.k === k)) {
              const full = pose.up && C.hash2(l.lift, k) % 5 !== 0;
              barL.makeTranslation(BAR_PIVOT[0], BAR_PIVOT[1], BAR_PIVOT[2]).multiply(barR.makeRotationX(full ? 0 : BAR_UP)); bars.setMatrixAt(nb++, barL.premultiply(tmpM));
            }
            tmpS.set(0, 0, 0); m.setMatrixAt(l.first + k, tmpM.compose(tmpP, tmpQ, tmpS)); tmpS.set(1, 1, 1);
          } else m.setMatrixAt(l.first + k, tmpM);
          if (!P || all || far > 420 || !pose.up || (mine && mine.lift === l.lift && mine.k === k)) continue;
          const h = C.hash2(l.lift, k); if (h % 5 === 0 || Math.hypot(pose.x - camera.position.x, pose.z - camera.position.z) > 480) continue;
          const c = Math.cos(pose.rot), s = Math.sin(pose.rot);
          for (let q = 0; q < 1 + (h >>> 4) % 3 && ns < P.max; q++) {
            const lx = [-0.52, 0.5, 0][q], lz = 0.06;
            tmpM.compose(tmpP.set(pose.x + lx * c + lz * s, pose.y - C.SEAT_DROP + 0.05, pose.z - lx * s + lz * c), tmpQ, tmpS);
            const ci = (h >>> (8 + 3 * q)) % 8;
            S.j.setMatrixAt(ns, tmpM); S.p.setMatrixAt(ns, tmpM); S.r.setMatrixAt(ns, tmpM); S.j.setColorAt(ns, tmpC.setHex(JACKETS[ci])); S.p.setColorAt(ns, tmpC.setHex(PANTS[(ci * 3 + q) % 6])); ns++;
          }
        }
      }
      if (dirty) m.instanceMatrix.needsUpdate = true;
      hi.count = nh; bars.count = nb; hi.instanceMatrix.needsUpdate = bars.instanceMatrix.needsUpdate = true;
      if (P && !all) { for (const k of ["j", "p", "r"]) { S[k].count = ns; S[k].instanceMatrix.needsUpdate = true; } if (ns) { S.j.instanceColor.needsUpdate = true; S.p.instanceColor.needsUpdate = true; } }
    }

    // Everyone else on the hill: the crowd from SkiCore (g.crowd) and the people standing about.
    function updatePeople() {
      const P = wd.people, w = g.world, cx = camera.position.x, cz = camera.position.z; let nw = 0;
      P.ski.n = P.board.n = P.foot.n = 0;
      const put = (x, y, z, yaw, lean, kit, col, down, waf, staff) => {
        if (Math.abs(x - cx) > 460 || Math.abs(z - cz) > 460) return;
        const K = kit === 1 ? P.board : kit === 2 ? P.foot : P.ski; if (K.n >= P.max) return;
        tmpQ.setFromEuler(tmpE.set(down ? -1.45 : 0, -yaw, -lean * 0.5, "YXZ")); tmpS.set(1, 1, 1);
        tmpM.compose(tmpP.set(x, y + (down ? 0.25 : 0), z), tmpQ, tmpS);
        const i = K.n++; K.j.setMatrixAt(i, tmpM); K.p.setMatrixAt(i, tmpM); K.r.setMatrixAt(i, tmpM); K.j.setColorAt(i, tmpC.setHex(JACKETS[col % 8])); K.p.setColorAt(i, tmpC.setHex(staff ? 0x121316 : PANTS[(col * 5 + kit) % 6]));
        if (waf && nw < 24) { const s = Math.sin(yaw), c = Math.cos(yaw); tmpM.compose(tmpP.set(x + s * 0.36 + c * 0.2, y + 1.27, z - c * 0.36 + s * 0.2), tmpQ, tmpS); P.waffle.setMatrixAt(nw, tmpM); P.waffle.setColorAt(nw++, tmpC.setHex(waf === "maple" ? 0xd9a03a : 0x7a4a22)); }
      };
      if (g.crowd) for (const p of g.crowd.list) if (p.on) put(p.x, p.y, p.z, p.yaw, p.lean, p.kit, p.col, p.down > 0, null);
      for (const p of w.people) put(p.x, p.y, p.z, p.yaw, 0, p.kit, p.col, false, p.waffle, p.staff);
      for (const K of [P.ski, P.board, P.foot]) { for (const k of ["j", "p", "r"]) { K[k].count = K.n; K[k].instanceMatrix.needsUpdate = true; } K.j.instanceColor.needsUpdate = true; K.p.instanceColor.needsUpdate = true; }
      P.waffle.count = nw; P.waffle.instanceMatrix.needsUpdate = true; P.waffle.instanceColor.needsUpdate = true;
      g.peopleCount = P.ski.n + P.board.n + P.foot.n;
    }

    function updatePatch(cx, cz) {
      const w = g.world, P = wd.patch, PV = PATCH_N + 1;
      const gx = Math.round(cx / PATCH_SNAP) * PATCH_SNAP, gz = Math.round(cz / PATCH_SNAP) * PATCH_SNAP;
      if (gx === P.gx && gz === P.gz) return;
      P.gx = gx; P.gz = gz;
      const i0 = (gx - PATCH_HALF) / PATCH_CELL, j0 = (gz - PATCH_HALF) / PATCH_CELL, Y = P.y, YW = PV + 2;
      for (let j = -1; j <= PV; j++) for (let i = -1; i <= PV; i++) {
        const gi = i0 + i, gj = j0 + j, x = gi * PATCH_CELL, z = gj * PATCH_CELL;
        const d = Math.max(Math.abs(x - gx), Math.abs(z - gz)) / PATCH_HALF, far = w.farH(x, z);
        let y = far;
        if (d < 0.95) {
          const slot = ((gj % PV) + PV) % PV * PV + ((gi % PV) + PV) % PV;
          if (P.ki[slot] !== gi || P.kj[slot] !== gj) { P.ki[slot] = gi; P.kj[slot] = gj; P.hc[slot] = w.height(x, z); }
          y = C.lerp(P.hc[slot], far, C.smooth(0.72, 0.95, d));
        }
        Y[(j + 1) * YW + i + 1] = y;
      }
      for (let j = 0; j < PV; j++) for (let i = 0; i < PV; i++) {
        const o = (j * PV + i) * 3, q = (j + 1) * YW + i + 1;
        P.pos[o] = (i0 + i) * PATCH_CELL; P.pos[o + 1] = Y[q]; P.pos[o + 2] = (j0 + j) * PATCH_CELL;
        const dx = (Y[q + 1] - Y[q - 1]) / (2 * PATCH_CELL), dz = (Y[q + YW] - Y[q - YW]) / (2 * PATCH_CELL), l = 1 / Math.hypot(dx, 1, dz);
        P.nor[o] = -dx * l; P.nor[o + 1] = l; P.nor[o + 2] = -dz * l;
      }
      P.geo.attributes.position.needsUpdate = true; P.geo.attributes.normal.needsUpdate = true;
      U.uPatch.value.set(gx, gz, PATCH_HALF);
    }

    function updateTrees(cx, cz) {
      if (Math.hypot(cx - wd.tx, cz - wd.tz) < 22) return;
      wd.tx = cx; wd.tz = cz;
      const w = g.world, TC = C.TREE_CELL, R = g.treeR || TREE_R, hi = wd.treesHi, lo = wd.treesLo, ba = wd.treesBare, bh = wd.treesBareHi, t = {};
      let nh = 0, nl = 0, nb = 0, nbh = 0;
      const i0 = Math.floor((cx - R) / TC), i1 = Math.floor((cx + R) / TC), j0 = Math.floor((cz - R) / TC), j1 = Math.floor((cz + R) / TC);
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        if (!w.treeInCell(i, j, t)) continue;
        const d = Math.hypot(t.x - cx, t.z - cz);
        if (d >= R) continue;
        const y = w.height(t.x, t.z), pack = t.sp * 10000 + Math.round(t.h * 100) + Math.min(0.99, t.s * 0.99);
        if (t.sp === 1 && d < TREE_NEAR + 22 && nbh < MAX_NEAR) { const o = nbh++ * 4; bh.b[o] = t.x; bh.b[o + 1] = y; bh.b[o + 2] = t.z; bh.b[o + 3] = pack; }
        else if (t.sp === 1) { if (nb < MAX_BARE) { const o = nb++ * 4; ba.b[o] = t.x; ba.b[o + 1] = y; ba.b[o + 2] = t.z; ba.b[o + 3] = pack; } }
        else if (d < TREE_NEAR + 22 && nh < MAX_NEAR) { const o = nh++ * 4; hi.b[o] = t.x; hi.b[o + 1] = y; hi.b[o + 2] = t.z; hi.b[o + 3] = pack; }
        else if (nl < MAX_TREES) { const o = nl++ * 4; lo.b[o] = t.x; lo.b[o + 1] = y; lo.b[o + 2] = t.z; lo.b[o + 3] = pack; }
      }
      hi.geo.instanceCount = nh; lo.geo.instanceCount = nl; ba.geo.instanceCount = nb; bh.geo.instanceCount = nbh; bh.a.needsUpdate = true; hi.a.needsUpdate = true; lo.a.needsUpdate = true; ba.a.needsUpdate = true;
      U.uTreeC.value.set(cx, cz, R);
      g.treeCount = nh + nl + nb + nbh; g.bareCount = nb + nbh;
    }

    function updateSigns() {
      const w = g.world, cx = camera.position.x, cz = camera.position.z;
      const near = [];
      for (let i = 0; i < w.signs.length; i++) { const s = w.signs[i], d = Math.hypot(s.x - cx, s.z - cz); if (d < 520 && !s.kind) near.push([d, i]); }
      near.sort((a, b) => a[0] - b[0]); near.length = Math.min(near.length, wd.signs.length);
      const want = new Set(near.map(n => n[1]));
      for (const slot of wd.signs) if (slot.sign >= 0 && !want.has(slot.sign)) { slot.sign = -1; slot.grp.visible = false; }
      for (const [, i] of near) {
        if (wd.signs.some(s => s.sign === i)) continue;
        const slot = wd.signs.find(s => s.sign < 0); if (!slot) break;
        const s = w.signs[i], c = slot.cv.getContext("2d");
        c.fillStyle = "#33241a"; c.fillRect(0, 0, 512, 128); c.strokeStyle = "#e9e2d2"; c.lineWidth = 5; c.strokeRect(7, 7, 498, 114);
        drawSymbol(c, s.diff, s.diff === 3 ? 76 : 64, 64, 34);
        c.fillStyle = "#f4efe4"; c.textBaseline = "middle"; let px = 58; c.font = "700 " + px + "px 'Segoe UI', system-ui, sans-serif";
        const x0 = s.diff === 3 ? 140 : 116; while (c.measureText(s.name).width > 492 - x0 && px > 22) { px -= 2; c.font = "700 " + px + "px 'Segoe UI', system-ui, sans-serif"; }
        c.fillText(s.name, x0, 66);
        slot.tex.needsUpdate = true; slot.sign = i;
        slot.grp.position.set(s.x, s.y - 0.2, s.z); slot.grp.rotation.y = Math.atan2(-s.dx, -s.dz); slot.grp.visible = true;
      }
    }

    // The snow a carve throws: a sheet of fine crystals off the working edge (a few catch the sun),
    // and slow soft puffs of powder that hang behind it. Braking throws it forward instead.
    function emitSpray(r, dt) {
      const P = sp;
      const puff = r.crash && r.crash.t < 0.75 ? 1 - r.crash.t / 0.75 : 0;               // a fall throws up a cloud
      let amount = r.lift ? 0 : r.crash ? puff : r.spray * Math.min(1, r.speed / 6);
      const outside = g.view !== "eye" || !!g.splash;
      if (outside && !r.lift && !r.crash && !r.air) amount = Math.max(amount, (1 - r.groom) * 0.3 * Math.min(1, r.speed / 8));      // soft snow boils up round the board even running straight
      if (sprayAir && !r.air && !r.lift && !r.crash) sprayBurst = 0.2 * Math.min(1, 0.4 + (r.impact || 0) / 6);                        // and a landing throws it out both sides
      sprayAir = !!r.air; if (sprayBurst > 0) { sprayBurst -= dt; amount = Math.max(amount, 1.5); }
      P.acc += amount * (puff ? 900 : 2600) * (g.view === "follow" ? 1.7 : 1) * dt;      // close behind the rider the thrown snow is half the picture
      const fx = Math.sin(r.yaw), fz = -Math.cos(r.yaw), rx = -fz, rz = fx;
      const out = r.brake > 0.3 || sprayBurst > 0 || r.spray < 0.08 ? 0 : (r.lean > 0 ? -1 : 1), pow = 0.55 + (1 - r.groom) * 0.9, wide = r.kit === "ski" ? 0.3 : 0.5;
      let budget = 140;
      while (P.acc >= 1 && budget-- > 0) {
        P.acc -= 1; const i = P.next; P.next = (P.next + 1) % SPRAY;
        const mist = Math.random() < (puff ? 0.5 : outside ? 0.3 : 0.18), along = puff ? Math.random() * 1.6 - 0.8 : outside ? Math.random() * 1.5 - 0.95 : 0.5 + Math.random() * 2.6, side = -out * wide * 0.5 + (Math.random() - 0.5) * 0.25;
        P.pos[3 * i] = r.x + fx * along + rx * side; P.pos[3 * i + 1] = r.y + 0.03 + Math.random() * 0.06 - along * (r.nx * fx + r.nz * fz) / Math.max(0.3, r.ny); P.pos[3 * i + 2] = r.z + fz * along + rz * side;
        const fan = Math.pow(Math.random(), 0.6), k = (1.2 + 6.5 * fan) * (0.35 + amount) * pow * (mist ? 0.45 : 1), sgn = out || (Math.random() < 0.5 ? -1 : 1);
        P.vel[3 * i] = r.vx * (mist ? 0.55 : 0.86) + rx * sgn * k + (Math.random() - 0.5) * 0.9 + fx * r.brake * 3;
        P.vel[3 * i + 1] = r.vy * 0.5 + (0.5 + 3.4 * fan * (0.4 + amount)) * pow * (mist ? 0.6 : 1);
        P.vel[3 * i + 2] = r.vz * (mist ? 0.55 : 0.86) + rz * sgn * k + (Math.random() - 0.5) * 0.9 + fz * r.brake * 3;
        P.kind[i] = mist ? 1 : Math.random() < 0.07 ? 2 : 0;
        P.max[i] = P.life[i] = mist ? 0.8 + Math.random() * 0.8 : 0.3 + Math.random() * 0.5;
        P.size[i] = mist ? (0.5 + Math.random() * 0.8) * pow * (g.view === "follow" ? 1.5 : 1) : (0.03 + Math.random() * 0.1) * (outside ? 0.6 : 1);
      }
      if (P.acc > 200) P.acc = 200;
      for (let i = 0; i < SPRAY; i++) {
        if (P.life[i] <= 0) { P.ps[3 * i + 1] = 0; continue; }
        P.life[i] -= dt; const mist = P.kind[i] === 1, d = Math.exp(-dt * (mist ? 2.4 : 1.3));
        P.vel[3 * i] *= d; P.vel[3 * i + 2] *= d; P.vel[3 * i + 1] = P.vel[3 * i + 1] * d - (mist ? 1.2 : 6.5) * dt;
        P.pos[3 * i] += P.vel[3 * i] * dt; P.pos[3 * i + 1] += P.vel[3 * i + 1] * dt; P.pos[3 * i + 2] += P.vel[3 * i + 2] * dt;
        const t = Math.max(0, P.life[i] / P.max[i]);
        P.ps[3 * i] = P.size[i] * (mist ? 2.2 - 1.2 * t : 1.5 - 0.5 * t);
        P.ps[3 * i + 1] = mist ? Math.min(t * 2, (1 - t) * 6, 1) * (outside ? 0.2 : 0.3) : Math.min(1, t * 2.5) * 0.7;
        P.ps[3 * i + 2] = P.kind[i] === 2 ? 4 : mist ? 0.9 : 0.95;
      }
      sprayGeo.attributes.position.needsUpdate = true; sprayGeo.attributes.aPS.needsUpdate = true;
    }

    // On the chairlift the camera is the ride's (SkiCore.stepLift): standing at the load board, then
    // sitting on the chair with the board or skis hanging, then sliding off at the top.
    function liftCamera(r, dt, time) {
      const L = r.lift, c = L.cam, ch = L.chair, cp = Math.cos(c.pitch);
      cam.init = false;
      camera.position.set(c.x, c.y, c.z); camera.up.set(0, 1, 0);
      camera.lookAt(tmpV.set(c.x + Math.sin(c.yaw) * cp, c.y + Math.sin(c.pitch), c.z - Math.cos(c.yaw) * cp));
      if (Math.abs(camera.fov - 72) > 0.02) { cam.fov = camera.fov = 72; camera.updateProjectionMatrix(); }
      finalM.uniforms.uFlash.value = L.blink; finalM.uniforms.uBlur.value = 0;
      chairBar.visible = L.phase !== "load" && L.phase !== "off";
      chairBar.quaternion.setFromAxisAngle(T.Object3D.DefaultUp, ch.rot).multiply(swingQ.setFromAxisAngle(AX, L.sw || 0)); chairBar.position.set(0, -C.SEAT_DROP, 0).applyQuaternion(chairBar.quaternion); chairBar.position.x += ch.x; chairBar.position.y += ch.y; chairBar.position.z += ch.z; barArm.rotation.x = (1 - L.bar) * BAR_UP;
      // the board or skis: on the snow while standing, hanging under the seat once sitting
      const fx = Math.sin(L.yawUp), fz = -Math.cos(L.yawUp), seat = L.seat, w = g.world;
      const gx = c.x + fx * (0.75 + 0.2 * seat), gz = c.z + fz * (0.75 + 0.2 * seat), ground = w.height(gx, gz) + 0.06;
      gear.visible = true; hands.visible = true;
      gear.position.set(gx, C.lerp(ground, c.y - 1.32 + Math.sin(time * 1.3) * 0.02, seat), gz);
      tmpV.set(fx, C.lerp(0, 0.12, seat), fz).normalize(); tmpM.lookAt(tmpP.set(0, 0, 0), tmpV, T.Object3D.DefaultUp); gear.quaternion.setFromRotationMatrix(tmpM);
      if (r.kit !== "ski") gear.rotateY(0.27 + 0.5 * seat);
      gear.scale.setScalar(1.15); boardMesh.rotation.z = skiL.rotation.z = skiR.rotation.z = 0; boardMesh.position.y = skiL.position.y = skiR.position.y = 0; skiL.position.z = skiR.position.z = 0; boardMesh.updateMatrix(); skiL.updateMatrix(); skiR.updateMatrix();
      // the hands rest in the lap; they go up to the bar as it is pulled down and as it is pushed up, and out to the sides for balance getting on and off
      const reach = L.phase === "off" || L.phase === "load" ? 0 : Math.min(1, 4 * L.bar * (1 - L.bar) * 1.3), bal = L.phase === "off" ? 1 - seat : L.phase === "ride1" ? 1 - seat : 0;
      for (const h of hand) { const s = h.userData.side; h.position.set(s * (0.34 + 0.12 * bal - 0.06 * reach), -0.47 - 0.05 * seat + 0.36 * reach + 0.05 * bal, -0.5 - 0.1 * reach); h.rotation.set(0.55 - 0.5 * reach, s * -0.35, s * -0.15); }
      updateLegs(r.kit, L.yawUp, C.lerp(0.74, 0.6, seat));
    }

    // At the Waffle Hut the camera walks up to the serving window and stays there (the page sets g.visit).
    function cabinCamera(r, dt, time) {
      const v = g.visit, p = v.prop, cy = Math.cos(p.yaw), sy = Math.sin(p.yaw), by = p.floorY == null ? p.y + 0.6 : p.floorY, e = C.CABIN.eye, l = C.CABIN.look;
      const toWorld = (a, out) => out.set(p.x + a[0] * cy + a[2] * sy, by + a[1], p.z - a[0] * sy + a[2] * cy);
      if (!v.from) { v.from = camera.position.clone(); v.fromQ = camera.quaternion.clone(); v.fov0 = camera.fov; if (visitScale == null) { visitScale = scale; if (scale < 1) { scale = g.scale = 1; targets(); } } }
      const k = C.smooth(0, 1, v.t / C.CABIN.walk);
      toWorld(e, tmpP); tmpP.y += Math.sin(time * 1.1) * 0.006; camT.position.copy(tmpP); camT.up.set(0, 1, 0); camT.lookAt(toWorld(l, tmpV));
      camera.position.lerpVectors(v.from, tmpP, k); camera.position.y += Math.sin(k * Math.PI) * 0.25; camera.quaternion.copy(v.fromQ).slerp(camT.quaternion, k);
      const fov = C.lerp(v.fov0, C.CABIN.fov, k); if (Math.abs(camera.fov - fov) > 0.02) { cam.fov = camera.fov = fov; camera.updateProjectionMatrix(); }
      cam.init = false; chairBar.visible = false; gear.visible = hands.visible = false;
      finalM.uniforms.uFlash.value = 0; finalM.uniforms.uBlur.value = 0; finalM.uniforms.uSharp.value = 0.45 * k;
    }
    let visitScale = null;                // the drawing scale to go back to after a visit (the window is drawn at full size)

    // Driving the snowcat (the page sets g.cat to SkiCore's cat): the machine goes where it is, its tracks
    // run, and the view follows from behind and above.
    const catAt = new T.Vector3(); let catCamOn = false;
    function catCamera(r, dt) {
      const k = g.cat, w = g.world, c = wd.cats.find(o => o.prop === k.prop), fx = Math.sin(k.yaw), fz = -Math.cos(k.yaw);
      if (c) { seatCat(c, k.x, k.z, -k.yaw); c.tread = k.tread; if (Math.abs(c.tread - c.drawn) > 0.004) layCleats(c); }
      layGroom(k); syncGroom();
      const bx = k.x - fx * 12.5, bz = k.z - fz * 12.5, by = Math.max(k.y + 5.4, w.height(bx, bz) + 2.2);
      tmpP.set(bx, by, bz);
      if (!catCamOn) { catCamOn = true; catAt.copy(tmpP); } else catAt.lerp(tmpP, 1 - Math.exp(-dt * 3.2));
      catAt.y = Math.max(catAt.y, w.height(catAt.x, catAt.z) + 1.8);
      camera.position.copy(catAt); camera.up.set(0, 1, 0); camera.lookAt(tmpV.set(k.x + fx * 3.5, k.y + 2.0, k.z + fz * 3.5));
      if (Math.abs(camera.fov - 62) > 0.02) { cam.fov = camera.fov = 62; camera.updateProjectionMatrix(); }
      cam.init = false; cam.chase = 0; chairBar.visible = false; gear.visible = hands.visible = false;
      finalM.uniforms.uFlash.value = 0; finalM.uniforms.uBlur.value = 0;
    }

    // on: the rider's own eyes. From there the board or skis are bare: no legs, bindings or boots (the owner's choice,
    // 2026-12-19; the legs are still built and placed, only never shown). From outside the bindings are on.
    const showLegs = (on) => { for (const l of legs) l.shin.visible = l.thigh.visible = l.knee.visible = l.hem.visible = false; for (const b of binds) b.visible = !on; };
    // In the air the view pulls out behind the rider, so a trick can be seen: k eases 0..1 and back.
    function chaseCamera(r, dt) {
      const w = g.world, high = r.air ? r.y - w.height(r.x, r.z) : 0;
      const want = !g.menu && !r.crash && r.air && r.airT > 0.3 && (high > 1.0 || cam.chase > 0.05 || (r.trick && r.trick.on)) ? 1 : 0;
      cam.chase += (want - cam.chase) * (1 - Math.exp(-dt * (want ? 7 : 10)));
      if (cam.chase < 0.02) { cam.chase = want ? cam.chase : 0; if (!want) return; }
      const k = C.smooth(0, 1, cam.chase), hs = Math.hypot(r.vx, r.vz), dx = hs > 1 ? r.vx / hs : Math.sin(r.yaw), dz = hs > 1 ? r.vz / hs : -Math.cos(r.yaw);
      const bx = r.x - dx * 5.2, bz = r.z - dz * 5.2, by = Math.max(r.y + 2.0, w.height(bx, bz) + 1.3);
      camera.position.lerp(tmpP.set(bx, by, bz), k);
      camT.position.copy(camera.position); camT.up.set(0, 1, 0); camT.lookAt(tmpV.set(r.x + dx * 1.5, r.y + 0.6, r.z + dz * 1.5)); camera.quaternion.slerp(camT.quaternion, k);
      finalM.uniforms.uBlur.value *= 1 - k;
      const out = k > 0.3; me.visible = out; if (!out) return;
      hands.visible = false; showLegs(false); meKit.ski.visible = r.kit === "ski"; meKit.board.visible = r.kit !== "ski";
      // the body: facing the way it flies, flipped about its side-to-side axis, spun about its own height
      const tk = r.trick, spin = tk ? tk.spin : 0, flip = tk ? tk.flip : 0; poseMe(r, dt);
      meQ.setFromAxisAngle(T.Object3D.DefaultUp, -Math.atan2(dx, -dz)); meQ.multiply(meQ2.setFromAxisAngle(AX, flip)); meQ.multiply(meQ2.setFromAxisAngle(T.Object3D.DefaultUp, -spin));
      me.position.set(r.x, r.y + ME_MID + 0.05, r.z); me.quaternion.copy(meQ);
      boardDeck.position.z = 0.25; gear.visible = true; gear.scale.setScalar(1); gear.quaternion.copy(meQ); gear.position.set(0, -ME_MID + 0.02, r.kit === "ski" ? -0.1 : -0.25).applyQuaternion(meQ).add(me.position);
      boardMesh.rotation.z = skiL.rotation.z = skiR.rotation.z = 0; boardMesh.position.y = skiL.position.y = skiR.position.y = 0; skiL.position.z = skiR.position.z = 0;
    }
    // How the figure holds itself, blended from its poses each frame it is in view. Each pose's weight
    // chases what the riding asks for on a spring that overshoots a little, so the arms and body swing into
    // a turn and settle, and are never quite still. The lean of the whole body follows the same way.
    const mp = { v: [0, 0, 0, 0], d: [0, 0, 0, 0], lean: 0, dl: 0, bob: 0, skid: 0 }, rideS = {}, soak = { y: 0, py: 0, v: 0, d: 0, c: 0, on: false };
    function poseMe(r, dt) {
      dt = dt > 0 ? Math.min(dt, 0.05) : 0;
      const t = performance.now() / 1000, lean = r.air || r.crash ? 0 : r.lean, sp = Math.min(1, r.speed / 12), sway = Math.sin(t * 2.1) * 0.08 * sp;
      const want = [C.clamp(-lean * 1.3 + sway, 0, 1), C.clamp(lean * 1.3 - sway, 0, 1), r.air ? 0.25 * (r.tuck || 0) : r.tuck || 0, r.crash ? 0.5 + 0.5 * Math.sin(t * 13) : r.air ? (r.tuck ? 0.25 : 1) : 0.12 * sp * (0.5 + 0.5 * Math.sin(t * 3.3))];
      for (let i = 0; i < 4; i++) { mp.d[i] += ((want[i] - mp.v[i]) * 90 - mp.d[i] * 11) * dt; mp.v[i] = C.clamp(mp.v[i] + mp.d[i] * dt, -0.2, 1.25); }
      mp.dl += ((lean - mp.lean) * 150 - mp.dl * 19) * dt; mp.lean += mp.dl * dt;
      mp.bob = 0.035 * Math.abs(mp.dl) * 0.3 + 0.012 * Math.sin(t * 5.1) * sp;      // sinking through the turn's change, and the snow's chatter
      for (const k of ["ski", "board"]) for (const m of meKit[k].children) if (m.morphTargetInfluences) for (let i = 0; i < 4; i++) m.morphTargetInfluences[i] = mp.v[i];
      meIn.scale.y = 1; meIn.position.y = -ME_MID - Math.min(0.08, mp.bob);
      if (rider && rider.ready) {
        { meIn.position.y = -ME_MID; if (rider.slim) rider.slim(g.stage ? 0.84 : 1); rideS.kit = r.kit; rideS.soak = soak.d; rideS.lean = C.clamp(r.lean - mp.skid * 0.6, -1, 1); rideS.speed = r.speed; rideS.air = r.air; rideS.airT = r.airT; rideS.tuck = r.tuck; rideS.crash = r.crash; rideS.vy = r.vy; rideS.impact = r.impact; rideS.trick = r.trick; rideS.high = r.y - g.world.height(r.x, r.z); rider.ride(rideS, dt); }      // the model holds itself (ski-rider.js)
      }
    }
    // A fall, as the body goes: over forwards once and on to the snow, lying there, then up again.
    // flip is the turn about the side-to-side axis; mid is how high the middle of the body is.
    function crashPose(t) {
      const down = C.smooth(0, 0.9, t), up = C.smooth(C.CRASH_TIME - 0.8, C.CRASH_TIME - 0.1, t);
      return { flip: Math.PI * (2.5 * down - 0.5 * up), mid: C.lerp(C.lerp(ME_MID, 0.24, down), ME_MID, up) + 0.55 * Math.sin(Math.PI * Math.min(1, down * 1.6)) * (1 - down) };
    }
    // A wipeout is watched from outside: the view steps back up the hill and to one side, and the rider's
    // whole figure goes over in the snow and gets up, before the view returns to their eyes.
    function crashCamera(r, dt) {
      const w = g.world, t = r.crash.t, fx = Math.sin(r.yaw), fz = -Math.cos(r.yaw), P = crashPose(t);
      const k = C.smooth(0, 0.3, t) * (1 - C.smooth(C.CRASH_TIME - 0.4, C.CRASH_TIME, t));
      const bx = r.x - fx * 4.4 - fz * 1.9, bz = r.z - fz * 4.4 + fx * 1.9;
      camera.position.lerp(tmpP.set(bx, Math.max(r.y + 1.9, w.height(bx, bz) + 1.2), bz), k);
      camT.position.copy(camera.position); camT.up.set(0, 1, 0); camT.lookAt(tmpV.set(r.x, r.y + 0.55, r.z)); camera.quaternion.slerp(camT.quaternion, k);
      const out = k > 0.2; me.visible = out; gear.visible = out; hands.visible = false; if (!out) return;
      showLegs(false); meKit.ski.visible = r.kit === "ski"; meKit.board.visible = r.kit !== "ski"; poseMe(r, dt);
      meQ.setFromAxisAngle(T.Object3D.DefaultUp, -r.yaw); meQ.multiply(meQ2.setFromAxisAngle(AX, P.flip));
      me.position.set(r.x, r.y + P.mid + 0.05, r.z); me.quaternion.copy(meQ);
      gear.scale.setScalar(1); gear.quaternion.copy(meQ); gear.position.set(0, -ME_MID + 0.02, r.kit === "ski" ? -0.1 : -0.25).applyQuaternion(meQ).add(me.position);
      boardMesh.rotation.z = skiL.rotation.z = skiR.rotation.z = 0; boardMesh.position.y = skiL.position.y = skiR.position.y = 0; skiL.position.z = skiR.position.z = 0;
      boardMesh.updateMatrix(); skiL.updateMatrix(); skiR.updateMatrix();
    }
    // The view from above: the camera rides high behind the rider, looking down the way they are going,
    // and turns slowly, so linked turns swing across the picture and the tracks trail back up the hill.
    // The whole figure is shown, leaning with the turn, low in a tuck, turning over in a fall.
    // The follow view is the same figure filmed from close by: the camera keeps a few metres off, low to
    // the snow, drifts round the rider and out to the outside of each turn, and drops under a jump to
    // look up at it against the sky.
    const av = { dx: 0, dz: -1, p: new T.Vector3(), l: new T.Vector3(), init: false, on: false, up: 15, back: 10, az: 0, t: 0, roll: 0 }, AZ = new T.Vector3(0, 0, 1);
    g.aerialAt = (up, back) => { av.up = up; av.back = back; };      // for close-up test pictures
    function aerialCamera(r, dt) {
      const w = g.world, hs = Math.hypot(r.vx, r.vz), dx = hs > 1.5 ? r.vx / hs : Math.sin(r.yaw), dz = hs > 1.5 ? r.vz / hs : -Math.cos(r.yaw);
      dt = dt > 0 ? Math.min(dt, 0.1) : 0;
      if (!av.init || av.dx !== av.dx || av.p.x !== av.p.x) { av.dx = dx; av.dz = dz; av.init = false; }
      const stage = g.stage, follow = g.view === "follow" || !!g.splash || !!stage, e = 1 - Math.exp(-dt * (follow ? 2.6 : 1.5)); av.dx += (dx - av.dx) * e; av.dz += (dz - av.dz) * e;
      const al = Math.hypot(av.dx, av.dz) || 1, ax = av.dx / al, az = av.dz / al;
      if (stage) {
        // The rider's screen: they stand still on the snow and the camera shows them, from where the chosen view would see
        // them (the front quarter for "follow", over the shoulder and down the hill for "eye", high behind for "aerial").
        av.t += dt; const fx = Math.sin(r.yaw), fz = -Math.cos(r.yaw), v = stage.view, a = 2.5 + Math.sin(av.t * 0.3) * 0.28, bx = -fx * Math.cos(a) + fz * Math.sin(a), bz = -fx * Math.sin(a) - fz * Math.cos(a);
        if (v === "eye") { tmpP.set(r.x - fx * 2.7 - fz * -0.5, r.y + 2.25, r.z - fz * 2.7 + fx * -0.5); tmpV.set(r.x + fx * 7, r.y + 0.3, r.z + fz * 7); }
        else if (v === "aerial") { tmpP.set(r.x - fx * 8.5, r.y + 7.5, r.z - fz * 8.5); tmpV.set(r.x + fx * 3, r.y + 0.4, r.z + fz * 3); }
        else { tmpP.set(r.x + bx * 3.5, r.y + 1.2, r.z + bz * 3.5); tmpV.set(r.x, r.y + 0.92, r.z); }
        tmpP.y = Math.max(tmpP.y, w.height(tmpP.x, tmpP.z) + 0.5);
      } else if (follow) {
        av.t += dt; const turn = r.air || r.crash ? 0 : r.lean, sp = Math.min(1, r.speed / 16);
        const wantAz = C.clamp(Math.sin(av.t * 0.21) * 0.3 + Math.sin(av.t * 0.083 + 1.3) * 0.2 - turn * 0.3, -0.6, 0.6);      // it drifts, but stays behind enough to see the way ahead (on the splash it swings right round the rider)
        av.az += (wantAz - av.az) * (1 - Math.exp(-dt * 1.6));
        const ca = Math.cos(av.az), sa = Math.sin(av.az), bx = ax * ca - az * sa, bz = ax * sa + az * ca, dist = (r.air ? 2.9 : 2.7) + 0.9 * sp + (g.splash ? 0.9 : 0);
        const cx = r.x - bx * dist, cz = r.z - bz * dist, gRaw = w.height(cx, cz); av.gy = av.gy == null || Math.abs(gRaw - av.gy) > 3 ? gRaw : av.gy + soak.v * dt + (gRaw - av.gy - soak.v * dt) * (1 - Math.exp(-dt * 2.2)); const gy = Math.max(av.gy, gRaw - 0.3);      /* the snow under the camera, with its bumps smoothed off: the camera is held above that, so it does not ride them */
        tmpP.set(cx, Math.max(r.air ? Math.min(r.y - 0.4, gy + 1.4) : r.y - soak.c + 0.95 + 0.4 * Math.sin(av.t * 0.17), gy + 0.45), cz); tmpV.set(r.x + ax * 1.6, r.y - soak.c + 0.8, r.z + az * 1.6);
      } else {
        const cx = r.x - ax * av.back, cz = r.z - az * av.back;
        tmpP.set(cx, Math.max(r.y + av.up, w.height(cx, cz) + Math.min(10, av.up)), cz); tmpV.set(r.x + ax * 5, r.y + 0.6, r.z + az * 5);
      }
      if (!av.init || av.p.distanceToSquared(tmpP) > 2500) { av.p.copy(tmpP); av.l.copy(tmpV); av.init = true; }
      if (follow) { const vy = r.air && r.airT > 0.4 ? r.vy : soak.v; av.p.x += r.vx * dt; av.p.y += vy * dt; av.p.z += r.vz * dt; av.l.x += r.vx * dt; av.l.y += vy * dt; av.l.z += r.vz * dt; }      // (down the hill at the hill's own rate: not up and down each bump)      // it travels with the rider, so its easing never leaves it trailing behind
      av.p.lerp(tmpP, 1 - Math.exp(-dt * (follow ? 5.5 : 4))); av.l.lerp(tmpV, 1 - Math.exp(-dt * (follow ? 13 : 9)));
      if (follow) av.p.y = Math.max(av.p.y, w.height(av.p.x, av.p.z) + 0.14);
      camera.position.copy(av.p); camera.up.set(0, 1, 0);
      if (follow) { const sh = 0.014 * C.smooth(13, 34, r.speed) * (r.air ? 0.3 : 1 + 0.8 * (1 - r.groom)) + Math.min(0.05, r.impact * 0.006); camera.position.x += Math.sin(av.t * 37) * sh; camera.position.y += Math.sin(av.t * 53) * sh - Math.min(0.3, r.impact * 0.035); camera.position.z += Math.cos(av.t * 41) * sh; }
      camera.lookAt(av.l); if (stage) camera.translateX(stage.view === "aerial" ? -2.6 : stage.view === "eye" ? -0.7 : -0.95);      // the choices are down the left of that screen: the rider stands to the right of them
      av.roll += ((follow && !r.air && !r.crash ? -r.lean * 0.13 : 0) - av.roll) * (1 - Math.exp(-dt * 3)); if (av.roll !== av.roll) av.roll = 0; if (Math.abs(av.roll) > 1e-4) camera.rotateZ(av.roll);      // it banks with the rider
      const rushK = r.boost && r.boost.kind === "chocolate" ? Math.min(1, r.boost.t) : 0, fovW = follow ? 62 + 17 * C.smooth(6, 32, r.speed) + (r.tuck ? 3 : 0) + 6 * rushK : 54;
      av.fov = av.fov > 0 ? av.fov + (fovW - av.fov) * (1 - Math.exp(-dt * 3)) : fovW; if (Math.abs(camera.fov - av.fov) > 0.02) { camera.fov = av.fov; camera.updateProjectionMatrix(); }
      finalM.uniforms.uBlur.value = follow && !r.crash ? 0.2 * C.smooth(12, 36, r.speed) + 0.1 * rushK : 0; finalM.uniforms.uFlash.value = 0;
      me.visible = true; hands.visible = false; showLegs(false); meKit.ski.visible = r.kit === "ski"; meKit.board.visible = r.kit !== "ski";
      const tk = r.air ? r.trick : null, fall = r.crash ? crashPose(r.crash.t) : null, flip = fall ? fall.flip : tk ? tk.flip : 0; poseMe(r, dt); const lean = r.air || r.crash ? 0 : C.clamp(mp.lean * 1.15 - mp.skid * 0.75, -1.25, 1.25);
      meQ.setFromAxisAngle(T.Object3D.DefaultUp, (r.air ? -Math.atan2(dx, -dz) : -r.yaw) + mp.skid);
      if (flip) meQ.multiply(meQ2.setFromAxisAngle(AX, flip)); if (tk) meQ.multiply(meQ2.setFromAxisAngle(T.Object3D.DefaultUp, -tk.spin));
      if (lean) meQ.multiply(meQ2.setFromAxisAngle(AZ, -lean * 0.5));
      { const flat = r.air || r.crash; tmpV.set(flat ? 0 : r.nx, flat ? 1 : r.ny, flat ? 0 : r.nz); meN.lerp(tmpV, 1 - Math.exp(-dt * (flat ? 3 : 9 - 6.5 * C.smooth(0.03, 0.2, r.bump || 0)))).normalize(); meQ.premultiply(meQ3.setFromUnitVectors(T.Object3D.DefaultUp, meN)); }
      // on the snow it turns about its feet; in the air and in a fall, about its middle
      if (r.air || r.crash) me.position.set(r.x, r.y + (fall ? fall.mid : ME_MID) + 0.05, r.z); else me.position.set(0, ME_MID, 0).applyQuaternion(meQ).add(tmpP.set(r.x, r.y + 0.03 + (r.kit === "ski" ? 0.05 : 0.13) * Math.abs(Math.sin(lean * 0.5)) - (1 - r.groom) * 0.07, r.z));
      me.quaternion.copy(meQ);                                  // the body turns, leans and falls with the board
      boardDeck.position.z = 0.25; gear.visible = true; gear.scale.setScalar(1); gear.quaternion.copy(meQ); gear.position.set(0, -ME_MID + 0.02, r.kit === "ski" ? -0.1 : -0.25).applyQuaternion(meQ).add(me.position);
      boardMesh.rotation.z = skiL.rotation.z = skiR.rotation.z = 0; boardMesh.position.y = skiL.position.y = skiR.position.y = 0; { const lead = rider && rider.ready && r.kit === "ski" ? rider.skiLead || 0 : 0; skiL.position.z = lead; skiR.position.z = -lead; }      // the inside ski leads, under the foot that leads
      boardMesh.updateMatrix(); skiL.updateMatrix(); skiR.updateMatrix();
    }
    function updateCamera(r, dt, time) {
      { const h = Math.min(0.1, dt > 0 ? dt : 0), bk = C.smooth(0.03, 0.2, r.bump || 0); if (!soak.on || Math.abs(r.y - soak.y) > 4 || r.lift) { soak.y = soak.py = r.y; soak.v = 0; soak.on = true; }
        // the smoothed height falls at the hill's own steady rate (so a slope is followed without lagging) and is drawn only slowly to the snow itself (so a bump is not)
        if (h > 0) soak.v += (C.clamp((r.y - soak.py) / h, -25, 25) - soak.v) * (1 - Math.exp(-h * 1.3)); soak.py = r.y;
        const up = r.air && r.airT > 0.4;      // a real jump is followed; the little hops off the tops of bumps are not
        soak.y += soak.v * h; soak.y += (r.y - soak.y) * (1 - Math.exp(-h * (up ? 30 : 6 - 4.6 * bk)));
        const k = up || r.crash || r.lift ? 0 : 0.4 + 0.6 * bk; soak.c = (r.y - soak.y) * k; soak.d = C.clamp(soak.c, -0.34, 0.36); /* soak.d: what the legs take; soak.c: all of it, which the camera leaves out */ if (Math.abs(r.y - soak.y) > 0.8) soak.y = r.y - Math.sign(r.y - soak.y) * 0.8; }
      mp.skid += ((r.air || r.crash || r.lift ? 0 : (r.brake || 0) * 1.15) - mp.skid) * (1 - Math.exp(-Math.min(0.1, dt > 0 ? dt : 0) * 9));      // braking: the board is thrown across the hill, heels in
      me.visible = false; showLegs(true); boardDeck.position.z = 0; meIn.scale.y = 1; meIn.position.y = -ME_MID; av.on = false; g.rider = r;
      if (g.visit || r.lift) cam.chase = 0;
      if (g.visit) return cabinCamera(r, dt, time);
      if (visitScale != null) { if (scale !== visitScale) { scale = g.scale = visitScale; targets(); } visitScale = null; finalM.uniforms.uSharp.value = 0; slowT = fastT = 0; }
      if (r.lift) return liftCamera(r, dt, time);
      if (g.cat) return catCamera(r, dt);
      catCamOn = false;
      chairBar.visible = false;
      const w = g.world, eyeH = C.KIT[r.kit].eye;
      let fx = Math.sin(r.yaw), fz = -Math.cos(r.yaw);
      const hs = Math.hypot(r.vx, r.vz);
      if (hs > 2.5 && !r.crash) { fx = C.lerp(fx, r.vx / hs, 0.55); fz = C.lerp(fz, r.vz / hs, 0.55); const l = Math.hypot(fx, fz) || 1; fx /= l; fz /= l; }
      let fy = -(r.nx * fx + r.nz * fz) / Math.max(0.3, r.ny);
      if (r.air && hs > 2) fy = C.clamp(r.vy / hs, -1, 0.4);
      // the head leads into the turn and tips forward under braking
      tmpV.set(fx - fz * r.lean * 0.1, fy - 0.17 - 0.05 * r.brake, fz + fx * r.lean * 0.1).normalize();
      if (!cam.init) { cam.look.copy(tmpV); cam.y = r.y + eyeH; cam.roll = 0; cam.init = true; }
      cam.look.lerp(tmpV, 1 - Math.exp(-dt * 6.5)).normalize();
      const lean = r.lean, rx = -fz, rz = fx;
      let ty = r.y - soak.c + eyeH * (1 - 0.13 * Math.abs(lean) - 0.09 * r.tuck) - Math.min(0.5, r.impact * 0.05);
      let px = r.x + rx * lean * 0.38, pz = r.z + rz * lean * 0.38, flash = 0, pitch = 0, rollAdd = 0;
      if (r.speed < 1 && !r.crash) ty += Math.sin(time * 1.7) * 0.008;                       // breathing, standing still
      cam.y += (ty - cam.y) * (1 - Math.exp(-dt * (r.crash ? 9 : C.lerp(16, 5.5, Math.min(1, r.bump * 1.5)))));   // in the bumps the legs take it, not the head
      cam.y = Math.max(cam.y, w.height(px, pz) + 0.35);
      const sh = Math.min(1, r.speed / 30) * (r.air ? 0 : 1) * (0.012 + 0.03 * (1 - r.groom)) + Math.min(1, r.speed / 14) * (r.air ? 0 : 1) * 0.02 * r.ice;   // ice chatters
      camera.position.set(px + Math.sin(time * 37) * sh, cam.y + Math.sin(time * 53) * sh, pz + Math.cos(time * 41) * sh);
      camera.up.set(0, 1, 0); camera.lookAt(tmpV.copy(camera.position).add(cam.look));
      cam.roll += (-C.clamp(r.gLat * 0.34, -0.5, 0.5) - cam.roll) * (1 - Math.exp(-dt * 7));
      if (pitch) camera.rotateX(pitch);
      camera.rotateZ(cam.roll + rollAdd);
      const bk = r.boost ? Math.min(1, r.boost.t) : 0, rushK = r.boost && r.boost.kind === "chocolate" ? bk : 0;
      const fov = 73 + 15 * C.smooth(6, 32, r.speed) + (r.tuck ? 3 : 0) + 7 * rushK;
      cam.fov += (fov - cam.fov) * (1 - Math.exp(-dt * 3));
      if (Math.abs(camera.fov - cam.fov) > 0.02) { camera.fov = cam.fov; camera.updateProjectionMatrix(); }
      finalM.uniforms.uFlash.value = flash;
      finalM.uniforms.uBlur.value = r.crash ? 0 : 0.24 * C.smooth(12, 36, r.speed) + 0.12 * rushK;

      // board or skis on the snow ahead of the feet; gloves ride with the body
      gear.visible = !r.crash; hands.visible = !r.crash && !g.menu;
      const bx = Math.sin(r.yaw), bz = -Math.cos(r.yaw), by = -(r.nx * bx + r.nz * bz) / Math.max(0.3, r.ny);
      const ahead = r.kit === "ski" ? 1.42 : 1.52, reach = ahead + 0.8;
      // lie it on the snow under its middle and its tip, so a roll in the ground never swallows the nose
      const midY = r.air ? r.y + by * ahead : w.height(r.x + bx * ahead, r.z + bz * ahead);
      const tipY = r.air ? r.y + by * reach : w.height(r.x + bx * reach, r.z + bz * reach);
      tmpV.set(bx * 0.8, tipY - midY, bz * 0.8).normalize();
      gear.position.set(r.x + bx * ahead, midY + 0.06, r.z + bz * ahead);
      tmpM.lookAt(tmpP.set(0, 0, 0), tmpV, T.Object3D.DefaultUp); gear.quaternion.setFromRotationMatrix(tmpM);
      gear.rotateY((r.kit !== "ski" ? 0.33 : 0) + mp.skid * 0.8);
      gear.scale.setScalar(r.kit === "ski" ? 1.3 : 1.65);          // drawn larger than life: at true size it looks far away from eye height
      boardMesh.rotation.z = skiL.rotation.z = skiR.rotation.z = -lean * 0.5;      // each rolls onto its own edge
      boardMesh.position.y = Math.abs(lean) * 0.07; skiL.position.y = skiR.position.y = Math.abs(lean) * 0.03;
      skiL.position.z = lean * 0.12; skiR.position.z = -lean * 0.12;
      boardMesh.updateMatrix(); skiL.updateMatrix(); skiR.updateMatrix(); updateLegs(r.kit, r.yaw, 0.74);
      const bob = Math.sin(time * 2.2) * 0.008;
      for (const h of hand) {
        const s = h.userData.side, inside = s * lean;          // >0: this hand is on the inside of the turn
        if (g.waffle && s > 0 && r.kit === "ski") { h.position.set(0.2, -0.3 + bob, -0.46); h.rotation.set(0.9, -0.5, -0.2); h.userData.pole.visible = false; }
        else if (r.kit === "ski") {                            // square to the hill, a hand each side
          h.userData.pole.visible = true;
          h.position.set(s * (0.5 + 0.12 * Math.max(0, inside)), -0.5 - 0.2 * Math.max(0, inside) + 0.1 * Math.max(0, -inside) + bob * s - 0.05 * r.tuck, -0.66 - 0.12 * Math.max(0, inside) + 0.06 * r.tuck);
          h.rotation.set(0.25 - 0.3 * Math.max(0, inside), s * -0.5, s * (-0.2 - 0.35 * inside));
        } else if (s < 0) {                                    // snowboard, left foot forward: the leading arm points down the hill
          const heel = Math.max(0, -lean), toe = Math.max(0, lean);
          h.position.set(-0.46 - 0.1 * heel + 0.05 * toe, -0.56 - 0.12 * heel + 0.05 * toe + bob - 0.06 * r.tuck, -0.86 + 0.08 * heel);
          h.rotation.set(0.3 - 0.2 * heel, 0.16, 0.35 + 0.25 * lean);
        } else if (g.waffle) {                                 // holding a waffle up for a bite
          h.position.set(0.2, -0.3 + bob, -0.46); h.rotation.set(0.9, -0.5, -0.2);
        } else {                                               // the trailing arm hangs back by the hip, and drops to the snow on a toe-side carve
          const toe = Math.max(0, lean);
          h.position.set(0.8 - 0.14 * toe, -0.62 - 0.2 * toe + bob - 0.04 * r.tuck, -0.42 - 0.2 * toe);
          h.rotation.set(0.5 - 0.3 * toe, -1.15, -0.5 - 0.3 * toe);
        }
      }
      if (g.stage || g.splash || (g.view !== "eye" && !g.menu)) { av.on = true; cam.chase = 0; aerialCamera(r, dt); }      // the splash is the follow view, flown as a film would fly it
      else { av.init = false; if (r.crash && !g.menu) { cam.chase = 0; crashCamera(r, dt); } else chaseCamera(r, dt); }
    }

    const sunS = new T.Vector3();
    g.frame = function (r, dt, time) {
      if (!wd) return;
      const t0 = performance.now();
      renderer.info.reset();
      U.uTime.value = time; finalM.uniforms.uTime.value = time;
      updateCamera(r, dt, time); flyScarf(r, time);
      // g.overview = { pos: [x, y, z], look: [x, y, z], fov, fog }: a fixed camera looking at the whole mountain,
      // for rendering our own picture of it (tools only; nothing in the game sets it). forest: true draws the whole
      // mountain's woods solid, with no thinning far from the point looked at. The near snow and the
      // near trees are laid around the point looked at, not around the camera.
      const ov = g.overview; U.uOv.value = ov && ov.forest ? 1 : 0;
      if (ov) {
        me.visible = false; camera.position.set(ov.pos[0], ov.pos[1], ov.pos[2]); camera.up.set(0, 1, 0); camera.lookAt(ov.look[0], ov.look[1], ov.look[2]);
        camera.fov = ov.fov || 30; camera.updateProjectionMatrix(); camera.updateMatrixWorld(); if (ov.fog != null) U.uFogDen.value = ov.fog;
      }
      updatePatch(ov ? ov.look[0] : camera.position.x, ov ? ov.look[2] : camera.position.z);
      updateTrees(ov ? ov.look[0] : camera.position.x, ov ? ov.look[2] : camera.position.z);
      wd.signT -= dt; if (wd.signT <= 0) { wd.signT = 0.4; updateSigns(); }
      moveChairs(time, false, r.lift);
      updatePeople();
      for (const s of wd.servers) { s.mesh.position.y = s.y + Math.sin(time * 1.5) * 0.004; s.mesh.rotation.z = Math.sin(time * 0.8) * 0.012; s.mesh.scale.y = 1 + Math.sin(time * 1.5) * 0.004; }
      for (const s of wd.smokes) s.puffs.forEach((q, i) => { const u = (time * 0.11 + i / s.puffs.length) % 1; q.position.set(s.x + u * u * 2.6 + Math.sin(u * 5 + i) * 0.2, s.y + u * 4.2, s.z + u * 0.8); q.scale.setScalar(0.7 + u * 2.6); q.material.opacity = 0.5 * Math.min(1, u * 6) * (1 - u); });
      layTracks(r);
      emitSpray(r, dt); throwSheet(r, dt);
      sunLight.position.copy(camera.position).addScaledVector(U.uSun.value, 100); sunLight.target.position.copy(camera.position);
      // is the sun in view, and not behind the mountain?
      sunS.copy(camera.position).addScaledVector(U.uSun.value, 5000).project(camera);
      let vis = 0;
      camera.getWorldDirection(tmpV);
      if (tmpV.dot(U.uSun.value) > 0 && Math.abs(sunS.x) < 1.25 && Math.abs(sunS.y) < 1.25) {
        vis = 1; const w = g.world, s = U.uSun.value;
        for (let t = 30; t < 1600; t *= 1.35) { const x = camera.position.x + s.x * t, z = camera.position.z + s.z * t; if (w.inBounds(x, z, 0) && w.farH(x, z) > camera.position.y + s.y * t) { vis = 0; break; } }
        vis *= C.smooth(1.25, 0.9, Math.max(Math.abs(sunS.x), Math.abs(sunS.y))) * (g.condition === "storm" ? 0.25 : 1);
      }
      const su = finalM.uniforms.uSunS.value; su.x = sunS.x * 0.5 + 0.5; su.y = sunS.y * 0.5 + 0.5; su.z += (vis - su.z) * Math.min(1, dt * 8);
      finalM.uniforms.uGoggle.value = g.goggles && !g.menu && !av.on ? 1 : 0;
      const ps = rt.height / (2 * Math.tan(camera.fov * DEG / 2)); sprayM.uniforms.uScale.value = ps; flakeM.uniforms.uScale.value = ps;

      renderer.setRenderTarget(rt); renderer.render(scene, camera);
      quad.material = brightM; brightM.uniforms.tMap.value = rt.texture; brightM.uniforms.uPx.value.set(1 / rt.width, 1 / rt.height); renderer.setRenderTarget(rtA); renderer.render(postScene, postCam);
      quad.material = blurM; blurM.uniforms.tMap.value = rtA.texture; blurM.uniforms.uDir.value.set(1 / rtA.width, 0); renderer.setRenderTarget(rtB); renderer.render(postScene, postCam);
      blurM.uniforms.tMap.value = rtB.texture; blurM.uniforms.uDir.value.set(0, 1 / rtA.height); renderer.setRenderTarget(rtA); renderer.render(postScene, postCam);
      quad.material = finalM; finalM.uniforms.tMap.value = rt.texture; finalM.uniforms.tBloom.value = rtA.texture; renderer.setRenderTarget(null); renderer.render(postScene, postCam);

      // hold the frame rate by trading resolution
      frameMs += (Math.min(100, dt * 1000) - frameMs) * 0.05; g.fps = 1000 / frameMs; g.cpuMs = performance.now() - t0;
      if (g.autoScale && (!g.menu || g.splash) && !g.visit) {      /* the splash moves like a ride, so it trades resolution like one */
        if (frameMs > 21) { slowT += dt; fastT = 0; } else if (frameMs < 17.2) { fastT += dt; slowT = 0; } else slowT = fastT = 0;
        if (slowT > 1.5 && scale > 0.55) { scale = Math.max(0.55, scale - 0.1); slowT = 0; targets(); }
        else if (fastT > 8 && scale < 1) { scale = Math.min(1, scale + 0.1); fastT = 0; targets(); }
        g.scale = scale;
      }
    };
    g.setScale = function (s) { scale = g.scale = s; targets(); };
    // put a waffle in the rider's hand ("chocolate" | "maple" | null); size 1 down to 0 as it is eaten
    // the rider's clothes: jacket (and the sleeves seen from their own eyes) and pants (and those legs), as hex colours
    g.setOutfit = (jacket, pants, look) => { if (look) { g.look = look; const c = (h, o) => { scarfC[o] = (h >> 16 & 255) / 255; scarfC[o + 1] = (h >> 8 & 255) / 255; scarfC[o + 2] = (h & 255) / 255; }; c(look.scarf ? look.scarf[0] : pants, 0); c(look.scarf ? look.scarf[1] : look.trim, 3); } if (rider) rider.setColors(jacket, pants, look); jm.color.setHex(jacket); sleeveM.color.setHex(jacket); pm.color.setHex(pants); legM.color.setHex(pants); g.outfit = [jacket, pants]; };
    g.setGhost = setGhost; g.ghostInfo = ghostInfo; g.treesChanged = treesChanged; g.groomInfo = groomInfo;
    g.setWaffle = function (kind, size) { g.waffle = kind || null; waffle.visible = !!kind; if (kind) { waffle.material[2] = waffleM[kind] || waffleM.chocolate; waffle.scale.set(0.8 * (size == null ? 1 : Math.max(0.3, size)), 0.8, 0.8); } };
    g.clearTracks = clearTracks;

    // world point -> CSS pixels; null when behind the camera
    g.project = function (x, y, z, out) {
      tmpV.set(x, y, z).project(camera);
      if (tmpV.z > 1 || tmpV.z < -1) return null;
      out.x = (tmpV.x * 0.5 + 0.5) * W; out.y = (0.5 - tmpV.y * 0.5) * H; return out;
    };
    g.info = () => ({ fps: Math.round(g.fps), scale, hdr, trees: g.treeCount, bare: g.bareCount, people: g.peopleCount, calls: renderer.info.render.calls, tris: renderer.info.render.triangles, cpuMs: g.cpuMs });
    g.setKit("board"); g.U = U;
    return g;
  }

  window.SkiGfx = { create, CONDITIONS, drawSymbol };
})();
