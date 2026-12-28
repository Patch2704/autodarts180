// Faserhof (seit v85): Wo ein Pfeil einschlägt, verschieben sich bis etwa 8 mm rund um die Spitze die Sisalfasern der Scheibe.
// Im feinen Bild sieht man das gegenüber dem Bild davor als feines Muster, auch wenn die Spitze selbst hinter einem steckenden
// Pfeil liegt (dann links und rechts von ihm). Daraus und aus der gelernten Pfeillänge wird das wahrscheinlichste Feld.
// Herleitung und Messwerte: CLAUDE.md, „Faserhof“.
import { applyT } from './align.js';

// Karte entlang der Pfeilachse in Zellen von 1 mm: längs −20 … 70 (0 = sichtbares Ende, + zur Scheibe hin), quer −20 … 20
const A0 = 20, NA = 91, P0 = 20, NP = 41;
// So stark sind die Fasern im Mittel gestört (Hundertstel über dem Grundrauschen), je mm Abstand von der Spitze: Zeilen quer 13 … 0
// (nach beiden Seiten gleich), Spalten längs −13 … 13. Gemessen an 2604 sicheren Pfeilen der Exporte v34–v84.
const RR = 13, SIZE = 2 * RR + 1;
const SHAPE_HALF = [
  [1, 1, 2, 2, 2, 2, 3, 3, 4, 4, 5, 4, 4, 4, 4, 4, 3, 3, 2, 2, 2, 1, 1, 1, 1, 1, 1],
  [1, 2, 2, 2, 2, 3, 4, 4, 5, 5, 6, 6, 5, 5, 5, 5, 4, 3, 3, 2, 2, 1, 1, 1, 1, 1, 1],
  [2, 2, 2, 3, 3, 4, 5, 6, 7, 7, 8, 8, 8, 7, 7, 6, 5, 4, 3, 3, 2, 2, 1, 1, 1, 1, 1],
  [2, 2, 3, 3, 4, 5, 7, 8, 9, 11, 11, 12, 11, 11, 10, 9, 7, 6, 5, 4, 3, 2, 2, 1, 1, 1, 1],
  [2, 3, 3, 4, 6, 8, 10, 12, 14, 15, 16, 17, 17, 16, 14, 12, 10, 8, 6, 5, 4, 3, 2, 2, 1, 1, 1],
  [3, 3, 4, 6, 8, 10, 13, 16, 19, 22, 24, 24, 24, 22, 20, 17, 14, 12, 9, 7, 5, 4, 3, 2, 2, 1, 1],
  [3, 4, 5, 7, 10, 14, 18, 22, 26, 30, 33, 34, 33, 31, 28, 24, 20, 15, 12, 9, 7, 5, 4, 3, 2, 2, 2],
  [4, 5, 6, 9, 13, 17, 22, 28, 33, 38, 42, 44, 43, 41, 36, 31, 26, 20, 15, 11, 8, 6, 5, 3, 3, 2, 2],
  [4, 6, 8, 11, 15, 20, 26, 32, 39, 45, 50, 53, 53, 51, 46, 39, 32, 26, 19, 14, 11, 8, 6, 4, 3, 2, 2],
  [5, 7, 9, 12, 17, 22, 28, 34, 41, 48, 55, 59, 61, 60, 55, 48, 39, 31, 24, 18, 13, 9, 7, 5, 4, 3, 2],
  [6, 8, 10, 13, 18, 23, 28, 33, 40, 48, 57, 64, 68, 68, 63, 55, 45, 36, 28, 21, 15, 11, 8, 5, 4, 3, 2],
  [9, 9, 12, 15, 19, 24, 27, 32, 37, 45, 54, 61, 74, 74, 69, 60, 50, 40, 31, 23, 17, 12, 9, 6, 4, 3, 2],
  [10, 12, 14, 16, 20, 25, 29, 33, 38, 45, 55, 64, 68, 77, 70, 62, 52, 42, 33, 25, 19, 13, 9, 6, 4, 3, 3],
  [10, 12, 15, 18, 22, 25, 29, 33, 37, 45, 56, 66, 70, 67, 70, 62, 53, 43, 34, 26, 19, 14, 9, 6, 4, 3, 3],
];
const FIBRE_SHAPE = Float32Array.from({ length: SIZE * SIZE }, (_, n) => SHAPE_HALF[Math.min((n / SIZE) | 0, SIZE - 1 - ((n / SIZE) | 0))][n % SIZE] / 100);
// Der Hof ist je nach Wurf und Stelle verschieden stark: Stärken gegenüber dem Mittel und ihr Gewicht
const STRENGTH = [[0.35, 0.15], [0.6, 0.25], [1, 0.3], [1.6, 0.2], [2.4, 0.1]];

/** Summe im Quadrat ±r um jeden Bildpunkt (außerhalb 0) */
function box(a, w, h, r, out = new Float32Array(w * h)) {
  const tmp = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const o = y * w; let s = 0;
    for (let x = 0; x < Math.min(r, w); x++) s += a[o + x];
    for (let x = 0; x < w; x++) { if (x + r < w) s += a[o + x + r]; if (x > r) s -= a[o + x - r - 1]; tmp[o + x] = s; }
  }
  const c = new Float64Array(w);
  for (let y = 0; y < Math.min(r, h); y++) for (let x = 0, o = y * w; x < w; x++) c[x] += tmp[o + x];
  for (let y = 0; y < h; y++) {
    if (y + r < h) for (let x = 0, o = (y + r) * w; x < w; x++) c[x] += tmp[o + x];
    if (y > r) for (let x = 0, o = (y - r - 1) * w; x < w; x++) c[x] -= tmp[o + x];
    for (let x = 0, o = y * w; x < w; x++) out[o + x] = c[x];
  }
  return out;
}

const median = (l) => { if (!l.length) return NaN; const s = Float64Array.from(l).sort(), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** Lineares Gleichungssystem A x = b (klein, symmetrisch) */
function solve(A, b) {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let i = 0; i < n; i++) {
    let p = i; for (let j = i + 1; j < n; j++) if (Math.abs(M[j][i]) > Math.abs(M[p][i])) p = j;
    if (!(Math.abs(M[p][i]) > 1e-12)) return null;
    [M[i], M[p]] = [M[p], M[i]];
    for (let j = i + 1; j < n; j++) { const f = M[j][i] / M[i][i]; for (let k = i; k <= n; k++) M[j][k] -= f * M[i][k]; }
  }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) { let s = M[i][n]; for (let k = i + 1; k < n; k++) s -= M[i][k] * x[k]; x[i] = s / M[i][i]; }
  return x;
}

/** Helligkeit eines Ausschnitts */
function grey(img, x0, y0, x1, y1) {
  const w = x1 - x0, h = y1 - y0, d = img.canvas.getContext('2d').getImageData(x0, y0, w, h).data, g = new Float32Array(w * h);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
  return { g, w, h, x0, y0 };
}

/** Bild S an den Stellen M·(x, y) lesen (bikubisch: bilinear würde die feinen Fasern je nach Versatz verschieden weichzeichnen) */
function warp(S, M, w, h, out) {
  const { g, w: sw, h: sh } = S, wx = new Float64Array(4), wy = new Float64Array(4);
  const cubic = (t, o) => { const t2 = t * t, t3 = t2 * t; o[0] = -0.5 * t3 + t2 - 0.5 * t; o[1] = 1.5 * t3 - 2.5 * t2 + 1; o[2] = -1.5 * t3 + 2 * t2 + 0.5 * t; o[3] = 0.5 * t3 - 0.5 * t2; };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const X = M[0] * x + M[1] * y + M[2], Y = M[3] * x + M[4] * y + M[5], ix = Math.floor(X), iy = Math.floor(Y);
    if (ix < 1 || iy < 1 || ix + 2 >= sw || iy + 2 >= sh) { out[y * w + x] = 0; continue; }
    cubic(X - ix, wx); cubic(Y - iy, wy);
    let o = (iy - 1) * sw + ix - 1, s = 0;
    for (let j = 0; j < 4; j++, o += sw) s += wy[j] * (wx[0] * g[o] + wx[1] * g[o + 1] + wx[2] * g[o + 2] + wx[3] * g[o + 3]);
    out[y * w + x] = s;
  }
  return out;
}

/**
 * Karte der gestörten Fasern entlang der Pfeilachse.
 * cur/ref: feine Bilder { canvas, w, h } (jetzt, davor); w, h: Größe des groben Bilds; T: grob jetzt → grob davor;
 * tip, u: sichtbares Ende (grobe Pixel) und Richtung zur Scheibe; mm: grobe Pixel je mm; occ: Maske der steckenden Pfeile;
 * start/prev/now: grobe Bilder vor dem ersten Pfeil der Aufnahme, vor diesem Pfeil und jetzt; own: Bildpunkte der neuen Pfeile (Listen).
 * Hat ein feines Bild area { x, y, w, h }, zählt nur dieser Ausschnitt (Abspieltest: mehr hat der Export nicht gespeichert).
 * Liefert je Zelle Störung (sum), Bildpunkte (n), Helligkeit (light) und wie viele Bildpunkte frei und unverändert sind (free).
 */
export function fibreMap({ cur, ref, w, h, T, tip, u, mm, occ, start, prev, now, own = [] }) {
  const k = cur.w / w, s = mm * k, v = { x: -u.y, y: u.x }, tx = (tip.x + 0.5) * k - 0.5, ty = (tip.y + 0.5) * k - 0.5;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const a of [-23, 73]) for (const p of [-23, 23]) { const x = tx + (u.x * a + v.x * p) * s, y = ty + (u.y * a + v.y * p) * s; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const real = (i) => (i.area ? [i.area.x, i.area.y, i.area.x + i.area.w, i.area.y + i.area.h] : [0, 0, i.w, i.h]), [cx0, cy0, cx1, cy1] = real(cur), [sx0, sy0, sx1, sy1] = real(ref);
  x0 = Math.max(cx0, Math.floor(x0)); y0 = Math.max(cy0, Math.floor(y0)); x1 = Math.min(cx1, Math.ceil(x1)); y1 = Math.min(cy1, Math.ceil(y1));
  const W = x1 - x0, H = y1 - y0, n = W * H;
  if (W < 60 || H < 60) return null;
  // Startlage: Ausrichtung der Erkennung, im Ausschnitt örtlich linear. M: Ausschnitt jetzt → Ausschnitt davor
  const toRef = (x, y) => { const q = applyT(T, (x + x0 + 0.5) / k - 0.5, (y + y0 + 0.5) / k - 0.5); return [(q.x + 0.5) * k - 0.5, (q.y + 0.5) * k - 0.5]; };
  const cx = W / 2, cy = H / 2, o = toRef(cx, cy), ox = toRef(cx + 50, cy), oy = toRef(cx, cy + 50);
  const rx0 = Math.max(sx0, Math.floor(o[0] - cx) - 14), ry0 = Math.max(sy0, Math.floor(o[1] - cy) - 14), rx1 = Math.min(sx1, rx0 + W + 28), ry1 = Math.min(sy1, ry0 + H + 28);
  if (rx1 - rx0 < 60 || ry1 - ry0 < 60) return null;
  const M = [(ox[0] - o[0]) / 50, (oy[0] - o[0]) / 50, 0, (ox[1] - o[1]) / 50, (oy[1] - o[1]) / 50, 0];
  M[2] = o[0] - rx0 - M[0] * cx - M[1] * cy; M[5] = o[1] - ry0 - M[3] * cx - M[4] * cy;
  const C = grey(cur, x0, y0, x1, y1).g, S = grey(ref, rx0, ry0, rx1, ry1);

  // Frei: weder ein steckender noch ein neuer Pfeil (grobe Masken, je 1–2 Pixel breiter) noch der Rand des Ausschnitts
  const gx0 = Math.max(0, Math.floor(x0 / k) - 3), gy0 = Math.max(0, Math.floor(y0 / k) - 3), gx1 = Math.min(w, Math.ceil(x1 / k) + 3), gy1 = Math.min(h, Math.ceil(y1 / k) + 3), gw = gx1 - gx0, gh = gy1 - gy0;
  // gone: Hier war ein Pfeil zu sehen, jetzt wieder die leere Scheibe (herausgefallen oder gezogen) – er verdeckt nichts mehr.
  // Echter Fall o34qn/3 (Export v42): S12 im selben Bild weg, der S5 dahinter wurde sonst nach dessen Loch zum S12
  // Nur ganze Flächen (3 × 3): Der Rand eines angestoßenen Pfeils ist höchstens 2 Pixel breit, ein Barrel rund 6
  const old = new Float32Array(gw * gh), mine = new Float32Array(gw * gh), gone = new Float32Array(gw * gh);
  const other = (a, b, q) => Math.max(Math.abs(a[q] - b[q]), Math.abs(a[q + 1] - b[q + 1]), Math.abs(a[q + 2] - b[q + 2])) > 22;
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    const p = (y + gy0) * w + x + gx0, was = !!(start && prev) && other(prev, start, p * 4);
    if ((occ && occ[p]) || was) old[y * gw + x] = 1;
    if (was && now && !other(now, start, p * 4)) gone[y * gw + x] = 1;
  }
  for (const l of own) for (const p of l || []) { const x = (p % w) - gx0, y = ((p / w) | 0) - gy0; if (x >= 0 && y >= 0 && x < gw && y < gh) mine[y * gw + x] = 1; }
  const oldB = box(old, gw, gh, 2), mineB = box(mine, gw, gh, 1), goneB = box(box(gone, gw, gh, 1).map((x) => (x > 8.5 ? 1 : 0)), gw, gh, 3), good = new Float32Array(n), inner = new Uint8Array(n), empty = new Uint8Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const gx = Math.min(w - 1, Math.floor((x + x0 + 0.5) / k)), gy = Math.min(h - 1, Math.floor((y + y0 + 0.5) / k)), q = (gy - gy0) * gw + gx - gx0, i = y * W + x;
    if (oldB[q] < 0.5 && mineB[q] < 0.5) good[i] = 1;
    if (goneB[q] > 0.5 && !other(now, start, (gy * w + gx) * 4)) empty[i] = 1;
    if (x >= 6 && y >= 6 && x < W - 6 && y < H - 6) inner[i] = 1;
  }

  // Auf Bruchteile eines Pixels ausrichten (erst verschieben, dann auch Drehung, Maßstab und Scherung) – ohne das sähe jede Kante gestört aus
  const R = new Float32Array(n); let gain = 1;
  for (let it = 0; it < 7; it++) {
    warp(S, M, W, H, R);
    let a = 0, b = 0, m = 0; for (let i = 0; i < n; i++) if (good[i]) { a += C[i]; b += R[i]; m++; }
    if (m < 2000) return null;
    gain = a / m / Math.max(1, b / m);
    const N = it > 1 ? 6 : 2, A = Array.from({ length: N }, () => new Float64Array(N)), B = new Float64Array(N), J = new Float64Array(6);
    for (let y = 7; y < H - 6; y += 2) for (let x = 6; x < W - 6; x++) {
      const i = y * W + x; if (!good[i]) continue;
      const e = C[i] - R[i] * gain; if (!(Math.abs(e) < 14)) continue;
      J[0] = ((R[i + 1] - R[i - 1]) / 2) * gain; J[1] = ((R[i + W] - R[i - W]) / 2) * gain;
      if (N > 2) { const U = (x - cx) / 200, V = (y - cy) / 200; J[2] = J[0] * U; J[3] = J[0] * V; J[4] = J[1] * U; J[5] = J[1] * V; }
      for (let p = 0; p < N; p++) { const j = J[p]; B[p] += j * e; for (let q = p; q < N; q++) A[p][q] += j * J[q]; }
    }
    let tr = 0; for (let p = 0; p < N; p++) { tr += A[p][p]; for (let q = 0; q < p; q++) A[p][q] = A[q][p]; }
    for (let p = 0; p < N; p++) A[p][p] += (1e-3 * tr) / N;
    const d = solve(A.map((r) => [...r]), [...B]);
    if (!d) return null;
    M[2] += d[0]; M[5] += d[1];
    if (N > 2) {
      M[0] += d[2] / 200; M[1] += d[3] / 200; M[3] += d[4] / 200; M[4] += d[5] / 200;
      M[2] -= (d[2] * cx + d[3] * cy) / 200; M[5] -= (d[4] * cx + d[5] * cy) / 200;
    }
    if (it > 2 && Math.max(...d.map(Math.abs)) < 0.01) break;
  }
  warp(S, M, W, H, R);

  // Alles deutlich Veränderte gehört zu einem Pfeil oder Schatten, nicht zu den Fasern
  const t1 = new Float32Array(n), t2 = new Float32Array(n), t3 = new Float32Array(n), den = new Float32Array(n), num = new Float32Array(n);
  const mean = (src, r, out) => { for (let i = 0; i < n; i++) t1[i] = src[i] * good[i]; box(t1, W, H, r, num); box(good, W, H, r, den); for (let i = 0; i < n; i++) out[i] = num[i] / Math.max(den[i], 1e-3); return out; };
  const e = new Float32Array(n);
  for (let i = 0; i < n; i++) e[i] = C[i] - R[i] * gain;
  mean(e, 5, t2);
  for (let i = 0; i < n; i++) t3[i] = Math.abs(t2[i]) > 7 ? 1 : 0;
  box(t3, W, H, 7, t2);
  for (let i = 0; i < n; i++) if (t2[i] > 1.6) good[i] = 0;
  // Helligkeit örtlich angleichen, langsam Veränderliches abziehen: übrig bleibt das feine Muster
  mean(C, 14, t2); mean(R, 14, t3);
  for (let i = 0; i < n; i++) e[i] = C[i] - (R[i] * (t2[i] + 4)) / (t3[i] + 4);
  mean(e, 6, t2);
  for (let i = 0; i < n; i++) e[i] = Math.abs(e[i] - t2[i]);
  const grad = (a, out) => { for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y * W + x, xa = x > 0 ? 1 : 0, xb = x < W - 1 ? 1 : 0, ya = y > 0 ? W : 0, yb = y < H - 1 ? W : 0; out[i] = Math.hypot((a[i + xb] - a[i - xa]) / (xa + xb), (a[i + yb] - a[i - ya]) / ((ya + yb) / W)); } return out; };
  const light = mean(R, 1, new Float32Array(n)), edge = mean(grad(R, t2), 1, new Float32Array(n));
  // Drähte und Feldkanten zählen nicht: Dort wird schon ein Rest von Bruchteilen eines Pixels hell
  mean(R, 2, t2); grad(t2, t3);
  for (let i = 0; i < n; i++) t3[i] = t3[i] > 13 ? 1 : 0;
  box(t3, W, H, 2, t2);
  // Übliches Rauschen je Helligkeit und Struktur des Untergrunds
  const cls = new Uint8Array(n), list = Array.from({ length: 48 }, () => []);
  for (let i = 0; i < n; i++) {
    if (!good[i] || !inner[i]) { cls[i] = 255; continue; }
    const g = edge[i], q = Math.max(0, Math.min(7, Math.trunc(light[i] / 32))) * 6 + (g < 3 ? 0 : g < 6 ? 1 : g < 10 ? 2 : g < 16 ? 3 : g < 26 ? 4 : 5);
    cls[i] = q; if (t2[i] <= 0.5) list[q].push(e[i]);
  }
  // Sind überhaupt Fasern zu sehen? Feines Muster des Untergrunds (tex) und Bildrauschen (noise), beides Mediane in Helligkeitsstufen
  mean(R, 6, t3);
  const tl = [], nl = []; for (let i = 0; i < n; i += 3) if (cls[i] !== 255 && t2[i] <= 0.5) { tl.push(Math.abs(R[i] - t3[i])); nl.push(e[i]); }
  const sig = list.map((l) => (l.length > 200 ? Math.max(0.5, median(l) * 1.3) : NaN)), top = Math.max(3, ...sig.filter((q) => q > 0));
  const Z = { sum: new Float64Array(NA * NP), n: new Float64Array(NA * NP), light: new Float64Array(NA * NP), free: new Float64Array(NA * NP) };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x; if (cls[i] === 255 && !empty[i]) continue;
    const X = (x + x0 - tx) / s, Y = (y + y0 - ty) / s, a = Math.round(X * u.x + Y * u.y) + A0, p = Math.round(X * v.x + Y * v.y) + P0;
    if (a < 0 || p < 0 || a >= NA || p >= NP) continue;
    const c = p * NA + a; Z.free[c]++;
    if (cls[i] === 255 || t2[i] > 0.5) continue;
    Z.n[c]++; Z.sum[c] += Math.min(4, e[i] / (sig[cls[i]] || top)); Z.light[c] += light[i];
  }
  for (let c = 0; c < NA * NP; c++) Z.light[c] /= Math.max(1, Z.n[c]);
  Z.tex = median(tl); Z.noise = median(nl);
  return Z;
}

/**
 * Welches Feld? Z: Karte; oldTips: Spitzen anderer Pfeile [längs, quer] in mm (auch dort können Fasern gestört sein);
 * label(a, p): Feld an der Stelle; share(a): Pfeillänge bis dorthin gegenüber der gelernten oder null.
 * Liefert { label, p, a, q (wahrscheinlichste Stelle in diesem Feld, mm), at (wahrscheinlichste Stelle überhaupt), gain (Stärke),
 * seen (Anteil des Hofs, der zu sehen ist), open (so viele mm des Wegs dorthin sind frei zu sehen) } oder null.
 */
export function fibreField(Z, { oldTips = [], label, share = null }) {
  const cells = NA * NP, dist = new Float64Array(cells).fill(99), ok = new Uint8Array(cells), E = new Float64Array(cells), s2 = new Float64Array(cells), val = new Float64Array(cells);
  let top = 0; for (const t of FIBRE_SHAPE) top = Math.max(top, t);
  for (let c = 0; c < cells; c++) {
    const a = (c % NA) - A0, p = ((c / NA) | 0) - P0;
    for (const [x, y] of oldTips) dist[c] = Math.min(dist[c], Math.hypot(a - x, p - y));
    ok[c] = Z.n[c] >= 6 ? 1 : 0; val[c] = Z.sum[c] / Math.max(1, Z.n[c]);
  }
  // Grundrauschen aus der Umgebung, möglichst je Helligkeit des Felds; Stellen am Weg der Spitze und an alten Spitzen zählen nicht
  const ring = (c) => { const a = (c % NA) - A0, p = ((c / NA) | 0) - P0; return !(Math.abs(p) < 12 && a > -10 && a < 62) && dist[c] >= 10; };
  const mad = (l, b) => 1.483 * median(l.map((x) => Math.abs(x - b)));
  let far = [], all = [];
  for (let c = 0; c < cells; c++) if (ok[c]) { all.push(val[c]); if (ring(c)) far.push(val[c]); }
  if (all.length < 150) return null;
  if (far.length < 150) far = all;
  const b0 = median(far), n0 = Math.max(0.08, mad(far, b0)), cl = (c) => { const l = Z.light[c]; return l < 45 ? 0 : l < 75 ? 1 : l < 130 ? 2 : l < 190 ? 3 : 4; };
  const base = [0, 1, 2, 3, 4].map((q) => {
    const l = []; for (let c = 0; c < cells; c++) if (ok[c] && cl(c) === q && ring(c)) l.push(val[c]);
    if (l.length < 60) return [b0, n0];
    const b = median(l), m = l.reduce((x, y) => x + y, 0) / l.length, sd = Math.sqrt(l.reduce((x, y) => x + (y - m) ** 2, 0) / l.length);
    return [b, Math.max(0.1, 0.5 * sd + 0.5 * mad(l, b))];
  });
  const near = (d) => (d >= 12 ? 0 : d >= 9 ? (0.15 * (12 - d)) / 3 : d >= 6 ? 0.15 + (0.35 * (9 - d)) / 3 : d >= 3 ? 0.5 + (0.5 * (6 - d)) / 3 : 1 + (0.2 * (3 - d)) / 3);
  for (let c = 0; c < cells; c++) { const [b, sn] = base[cl(c)]; E[c] = val[c] - b; s2[c] = sn * sn + (0.8 * near(dist[c]) * top) ** 2; }
  // Weg vom sichtbaren Ende bis zur Stelle: Wo nichts verdeckt und nichts verändert ist, müsste der Pfeil zu sehen sein
  const open = new Float64Array(NA);
  for (let a = A0 + 2, sum = 0; a < NA; a++) { open[a] = sum; for (const p of [-1, 0, 1]) sum += Z.free[(p + P0) * NA + a] >= 6 ? 1 / 3 : 0; }

  // Jede Stelle: Wie viel besser erklärt ein Hof an ihr die Karte als gar keiner?
  const at = []; let shapeSum = 0; for (const t of FIBRE_SHAPE) shapeSum += t * t;
  for (let q = -5; q <= 5; q++) for (let a = -6; a <= 62; a++) {
    const g = STRENGTH.map(() => 0); let seen = 0;
    for (let j = 0; j < SIZE; j++) {
      const y = q - RR + j + P0; if (y < 0 || y >= NP) continue;
      for (let i = 0; i < SIZE; i++) {
        const x = a - RR + i + A0; if (x < 0 || x >= NA) continue;
        const c = y * NA + x; if (!ok[c]) continue;
        const t = FIBRE_SHAPE[j * SIZE + i], z = s2[c], d = E[c];
        seen += t * t;
        for (let m = 0; m < STRENGTH.length; m++) {
          const ht = STRENGTH[m][0] * t, r = 1 + (0.49 * ht * ht) / z;
          // Einfluss einer einzelnen Zelle begrenzt: eine helle Kante darf nicht allein entscheiden
          g[m] += Math.max(-3, Math.min(3, -0.5 * Math.log(r) - (0.5 * (d - ht) ** 2) / (z * r) + (0.5 * d * d) / z));
        }
      }
    }
    // Nachbarzellen sind nicht unabhängig, deshalb zählt jede nur zu einem Fünftel
    const l = g.map((x) => 0.2 * x), m = Math.max(...l), gain = m + Math.log(l.reduce((sum, x, i) => sum + STRENGTH[i][1] * Math.exp(x - m), 0));
    let lp = gain - 0.5 * (q / 2) ** 2 - 0.8 * Math.max(0, open[Math.max(0, a + A0)] - 2);
    const f = share ? share(a) : null;
    if (f != null) lp -= 0.5 * Math.min(4, Math.abs(f - 1) / 0.12) ** 2;
    at.push({ a, q, lp, gain, seen: seen / shapeSum });
  }
  const best = at.reduce((x, y) => (y.lp > x.lp ? y : x)), sum = new Map(); let tot = 0;
  for (const e of at) { const p = Math.exp(e.lp - best.lp); tot += p; e.label = label(e.a, e.q); const s = sum.get(e.label) || { p: 0, e: null }; s.p += p; if (!s.e || e.lp > s.e.lp) s.e = e; sum.set(e.label, s); }
  const [name, hit] = [...sum].sort((x, y) => y[1].p - x[1].p)[0];
  return { label: name, p: hit.p / tot, a: hit.e.a, q: hit.e.q, at: best.a, gain: best.gain, seen: hit.e.seen, open: open[Math.max(0, hit.e.a + A0)] };
}
