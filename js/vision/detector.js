// Dartpfeil-Erkennung per Bildvergleich (klassische Bildverarbeitung, läuft komplett lokal).
// Ablauf: Bewegung abwarten → ruhiges Bild mit Referenz vergleichen → Veränderungsregion
// segmentieren → Pfeilachse per Hauptkomponentenanalyse → Spitze am schmalen Ende →
// Homographie auf Scheibenebene → Segment. Unsichere Ergebnisse werden als solche gemeldet.
import { applyH, invertH } from './homography.js';
import { estimateTransform, warpRef, applyT, luminance, IDENTITY } from './align.js';
import { fineTip, wireChange } from './finetip.js';
import { scoreAt, R } from '../core/board.js';
import { DETECTOR, DECISION } from './config.js';
import { TIP_CROP, cropFrame, fromCell, toCell, sampleFromImage, widthBehind } from './tipcrop.js';
import { tipFromLogits } from './tipnet.js';
import { fibreMap, fibreField } from './fibre.js';

// Schwellwerte: js/vision/config.js
const DEFAULTS = DETECTOR;
const { wireNear: WIRE_NEAR, wireDirect: WIRE_DIRECT, fieldWeight: FIELD_W } = DECISION;

// Grund: Das sichtbare Ende eines neuen Pfeils liegt an einem steckenden (hiddenLenCount, tipAlong, fibreCount)
const AT_OTHER = /an einem anderen Pfeil|von anderem Pfeil verdeckt|grenzt an anderen Pfeil|hinter einem anderen Pfeil/;
const MAX_SHIFT = 3; // maximal ausgeglichene Bildverschiebung (px) durch Wackeln des Stativs

/**
 * Kameramodell aus der Kalibrierung (Lochkamera, quadratische Pixel, Bildmitte bekannt).
 * Pfeile stecken ungefähr senkrecht in der Scheibe; mit dem Modell lässt sich vorhersagen,
 * in welche Richtung ein Pfeil im Bild von seiner Spitze aus „herausragt“.
 * Hpx: Board(mm) → Pixel; cx, cy: Mitte des Vollbilds (px); size: größere Vollbild-Seite (px).
 */
export function estimateCamera(Hpx, cx, cy, size) {
  const [a, b, c, d, e, f, g, h, i] = [Hpx[0] - cx * Hpx[6], Hpx[1] - cx * Hpx[7], Hpx[2] - cx * Hpx[8],
    Hpx[3] - cy * Hpx[6], Hpx[4] - cy * Hpx[7], Hpx[5] - cy * Hpx[8], Hpx[6], Hpx[7], Hpx[8]];
  // Bedingungen r1 ⟂ r2 und |r1| = |r2| → 1/f² (kleinste Quadrate)
  const eqs = [[a * b + d * e, g * h], [a * a + d * d - b * b - e * e, g * g - h * h]];
  let num = 0, den = 0;
  for (const [p, q] of eqs) { num += p * q; den += p * p; }
  const fallback = 0.85 * size; // typische Handy-Hauptkamera
  const persp = (Math.hypot(g, h) * 225) / Math.abs(i); // relative Perspektivwirkung über den Scheibenradius
  let focal = fallback;
  const wq = den > 0 ? -num / den : -1;
  if (wq > 0) {
    const est = 1 / Math.sqrt(wq);
    // nur übernehmen, wenn die Perspektive deutlich genug ist (sonst ist f kaum bestimmbar)
    if (persp > 0.08 && est > fallback * 0.35 && est < fallback * 4) focal = est;
  }
  const m1 = [a / focal, d / focal, g], m2 = [b / focal, e / focal, h], m3 = [c / focal, f / focal, i];
  let lam = 2 / (Math.hypot(...m1) + Math.hypot(...m2));
  if (m3[2] * lam < 0) lam = -lam;
  const r1 = m1.map((v) => v * lam), r2 = m2.map((v) => v * lam), t = m3.map((v) => v * lam);
  let r3 = [r1[1] * r2[2] - r1[2] * r2[1], r1[2] * r2[0] - r1[0] * r2[2], r1[0] * r2[1] - r1[1] * r2[0]];
  const n3 = Math.hypot(...r3); r3 = r3.map((v) => v / n3);
  // Normale zur Kamera hin ausrichten (Kamera im Ursprung)
  if (r3[0] * t[0] + r3[1] * t[1] + r3[2] * t[2] > 0) r3 = r3.map((v) => -v);
  const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const ray = (px, py) => [(px - cx) / focal, (py - cy) / focal, 1];
  return {
    focal, persp,
    /** Bildpunkt (px) eines Punkts L mm vor der Scheibe über dem Board-Punkt (bx, by) */
    point(bx, by, L = 0) {
      const X = [0, 1, 2].map((k) => r1[k] * bx + r2[k] * by + t[k] + r3[k] * L);
      return { x: (focal * X[0]) / X[2] + cx, y: (focal * X[1]) / X[2] + cy };
    },
    /**
     * Wie schräg müsste ein Pfeil stecken, dessen Spitze im Bild bei tipPx (auf der Scheibe) und
     * dessen hinteres Ende bei farPx liegt? Länge 100–175 mm, hinteres Ende vor der Scheibe.
     * Liefert die kleinste nötige Neigung gegen die Senkrechte (Grad) oder Infinity (unmöglich).
     */
    impliedTilt(tipPx, farPx, Lmin = 100) {
      const qt = ray(tipPx.x, tipPx.y), qf = ray(farPx.x, farPx.y);
      const den = dot3(r3, qt);
      if (Math.abs(den) < 1e-9) return Infinity;
      const s = dot3(r3, t) / den;
      if (!(s > 0)) return Infinity;
      const T = qt.map((v) => v * s);
      const qq = dot3(qf, qf), qT = dot3(qf, T), TT = dot3(T, T);
      let best = Infinity;
      for (let L = Lmin; L <= 175; L += 5) {
        const disc = qT * qT - qq * (TT - L * L);
        if (disc < 0) continue;
        for (const sg of [-1, 1]) {
          const u = (qT + sg * Math.sqrt(disc)) / qq;
          if (!(u > 0)) continue;
          const h = dot3(r3, [u * qf[0] - T[0], u * qf[1] - T[1], u * qf[2] - T[2]]);
          if (h <= 0) continue;
          const tilt = (Math.acos(Math.min(1, h / L)) * 180) / Math.PI;
          if (tilt < best) best = tilt;
        }
      }
      return best;
    },
  };
}

/**
 * Bildpunkte, die den Raum aller möglichen Pfeile umschließen: Scheibe (r ≤ 180 mm) und dieselbe
 * Fläche 150 mm davor, auch mit typisch schräg steckenden Pfeilen. Projektion eines konvexen
 * Körpers = konvexe Hülle dieser Punkte.
 */
function dartVolumePoints(cam) {
  const pts = [];
  // Pfeile bis ca. 40° in jede Richtung geneigt (150 mm lang → 96 mm seitlich, 115 mm vor der Scheibe)
  const tilts = [[0, 0, 0], [0, 0, 150]];
  for (let k = 0; k < 8; k++) tilts.push([96 * Math.cos((k * Math.PI) / 4), 96 * Math.sin((k * Math.PI) / 4), 115]);
  for (const [ox, oy, oz] of tilts) {
    for (let k = 0; k < 24; k++) {
      const t = (k * 15 * Math.PI) / 180;
      const p = cam.point(180 * Math.cos(t) + ox, 180 * Math.sin(t) + oy, oz);
      if (Number.isFinite(p.x) && Number.isFinite(p.y)) pts.push(p);
    }
  }
  return pts;
}

function convexHull(pts) {
  const p = pts.slice().sort((a, b) => a.x - b.x || a.y - b.y);
  if (p.length < 3) return p;
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [], upper = [];
  for (const q of p) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop(); lower.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop(); upper.push(q); }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

function inConvex(hull, x, y) {
  if (hull.length < 3) return false;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    if ((b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x) < 0) return false;
  }
  return true;
}

/**
 * Bildausschnitt (normiert) für die Pfeilerkennung: Scheibe mit Rand plus der Bereich, in den
 * Pfeile herausragen können. H: Board → Vollbild normiert; fullW/fullH: Vollbildgröße (px).
 */
export function dartCrop(H, fullW, fullH) {
  const Hpx = [H[0] * fullW, H[1] * fullW, H[2] * fullW, H[3] * fullH, H[4] * fullH, H[5] * fullH, H[6], H[7], H[8]];
  const cam = estimateCamera(Hpx, fullW / 2, fullH / 2, Math.max(fullW, fullH));
  const pts = dartVolumePoints(cam).map((p) => ({ x: p.x / fullW, y: p.y / fullH }));
  for (let k = 0; k < 48; k++) {
    const t = (k * 7.5 * Math.PI) / 180;
    pts.push(applyH(H, 290 * Math.cos(t), 290 * Math.sin(t)));
  }
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const p of pts) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
  }
  x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(1, x1); y1 = Math.min(1, y1);
  if (!(x1 > x0 && y1 > y0)) return { x: 0, y: 0, w: 1, h: 1 };
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Längliche Form? Wurzel des Verhältnisses der Hauptachsen (Pixelindizes, Bildbreite w) */
function elongation(pixels, w) {
  let mx = 0, my = 0;
  for (const p of pixels) { mx += p % w; my += (p / w) | 0; }
  mx /= pixels.length; my /= pixels.length;
  let cxx = 0, cxy = 0, cyy = 0;
  for (const p of pixels) { const dx = (p % w) - mx, dy = ((p / w) | 0) - my; cxx += dx * dx; cxy += dx * dy; cyy += dy * dy; }
  const tr = cxx + cyy, det = cxx * cyy - cxy * cxy, disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
  return Math.sqrt((tr / 2 + disc) / Math.max(1e-6, tr / 2 - disc));
}

/**
 * Dominante Gerade (Hough): Richtung in 2°-Schritten, Abstand in 2-px-Klassen; die Gerade mit
 * den meisten Pixeln im ±4-px-Band. Liefert die Pixel in diesem Band. Mit `dir` (Einheitsvektor) nur
 * Geraden, deren Richtung dazu passt (Skalarprodukt ab `minDot`, seit v71).
 */
function dominantLine(pixels, w, minExtent = 0, dir = null, minDot = 0) {
  const step = Math.max(1, Math.floor(pixels.length / 3000));
  const cands = [];
  for (let a = 0; a < 180; a += 2) {
    const t = (a * Math.PI) / 180, nx = -Math.sin(t), ny = Math.cos(t);
    if (dir && Math.abs(ny * dir.x - nx * dir.y) < minDot) continue;
    const bins = new Map();
    for (let k = 0; k < pixels.length; k += step) {
      const p = pixels[k], d = Math.round(((p % w) * nx + ((p / w) | 0) * ny) / 2);
      bins.set(d, (bins.get(d) || 0) + 1);
    }
    for (const [d, c] of bins) {
      const s = c + (bins.get(d - 1) || 0) + (bins.get(d + 1) || 0) + 0.5 * ((bins.get(d - 2) || 0) + (bins.get(d + 2) || 0));
      cands.push({ s, nx, ny, off: d * 2 });
    }
  }
  cands.sort((a, b) => b.s - a.s);
  // Die Pfeilachse ist lang; kurze Geraden (z. B. die Kante eines Flight-Flügels) verwerfen
  for (const c of cands.slice(0, 200)) {
    const inliers = [], along = [];
    for (const p of pixels) {
      const x = p % w, y = (p / w) | 0;
      if (Math.abs(x * c.nx + y * c.ny - c.off) <= 4) { inliers.push(p); along.push(x * c.ny - y * c.nx); }
    }
    if (inliers.length < 10) continue;
    along.sort((a, b) => a - b);
    const extent = along[Math.floor(along.length * 0.97)] - along[Math.floor(along.length * 0.03)];
    if (extent >= minExtent) return { inliers, nx: c.nx, ny: c.ny, extent };
  }
  return null;
}

/**
 * Stelle nur abgedunkelt (Schatten), nicht umgefärbt? a = aktuell, b = Referenz; über ein Kreuz aus
 * 9 Pixeln gemittelt, damit Bildrauschen die Farbanteile nicht verfälscht. Liefert 0 (kein Schatten), 1 (Farbe gleich)
 * oder 2 (Raumlicht-Schatten, siehe warmShadowAt).
 */
function isShadowAt(a, b, i, s) {
  // zuerst der Pixel selbst (schützt die dünne Spitze, deren Umgebung nur Schatten ist) …
  const pa = a[i] + a[i + 1] + a[i + 2], pb = b[i] + b[i + 1] + b[i + 2];
  if (pb < 180 || pa < 0.5 * pb || pa > 0.98 * pb) return false;
  const pt = 0.018 + 1 / pb * 3;
  if (Math.abs(a[i] / pa - b[i] / pb) > pt || Math.abs(a[i + 1] / pa - b[i + 1] / pb) > pt) return warmShadowAt(a, b, i, s, pa, pb) ? 2 : 0;
  // … dann die Umgebung, mit enger Grenze
  let ar = 0, ag = 0, ab = 0, br = 0, bg = 0, bb = 0;
  for (let k = 0; k < 9; k++) {
    const j = i + SH_X[k] * 4 + SH_Y[k] * s;
    ar += a[j]; ag += a[j + 1]; ab += a[j + 2]; br += b[j]; bg += b[j + 1]; bb += b[j + 2];
  }
  const la = ar + ag + ab, lb = br + bg + bb;
  if (lb < 9 * 75 || la < 9 * 20) return false; // auf sehr dunklem Grund nicht unterscheidbar
  const k = la / lb;
  if (k < 0.5 || k > 0.97) return false;
  // Farbanteile bleiben im Schatten fast gleich. Gemessen: graues Barrel vor weißem Feld weicht um
  // 0,026–0,035 ab (echte Aufnahme)
  const tol = 0.008 + 0.6 / (lb / 9);
  if (Math.abs(ar / la - br / lb) < tol && Math.abs(ag / la - bg / lb) < tol) return 1;
  return warmShadowAt(a, b, i, s, pa, pb) ? 2 : 0;
}

/** Farbanteil-Vektor (Abweichung vom Grau) */
const chroma = (r, g, bl) => { const t = r + g + bl || 1; return [r / t - 1 / 3, g / t - 1 / 3, bl / t - 1 / 3]; };
/**
 * Schatten bei Raumlicht (ohne LED-Ring, echte Aufnahmen v28): nur 3–25 % dunkler, und der Farbton bleibt oder wird
 * kräftiger (wärmer). Ein graues, silbernes oder schwarzes Barrel macht die Farbe dagegen neutral. Nur auf
 * deutlich farbigem Grund (Creme bei warmem Licht, Rot, Grün) – auf fast neutralem Weiß gilt die strenge Prüfung oben.
 */
function warmShadowAt(a, b, i, s, pa, pb) {
  if (pa < 0.72 * pb) return false;
  const test = (ar, ag, ab, br, bg, bb) => {
    const ca = chroma(ar, ag, ab), cb = chroma(br, bg, bb), nb2 = cb[0] * cb[0] + cb[1] * cb[1] + cb[2] * cb[2];
    if (nb2 < 0.03 * 0.03) return false;
    const lam = (ca[0] * cb[0] + ca[1] * cb[1] + ca[2] * cb[2]) / nb2;
    // echte Schatten machen die Farbe kräftiger (λ meist 1,0–1,4); der dünne Rand eines dunklen Pfeils über
    // einem farbigen Feld dunkelt ebenfalls ab, macht die Farbe aber eher blasser (λ < 1)
    if (lam < 1.02 || lam > 1.8) return false;
    // Farbton bleibt: Anteil quer zur bisherigen Farbe klein
    const qx = ca[0] - lam * cb[0], qy = ca[1] - lam * cb[1], qz = ca[2] - lam * cb[2];
    return qx * qx + qy * qy + qz * qz < 0.3 * 0.3 * nb2;
  };
  if (!test(a[i], a[i + 1], a[i + 2], b[i], b[i + 1], b[i + 2])) return false;
  let ar = 0, ag = 0, ab = 0, br = 0, bg = 0, bb = 0;
  for (let k = 0; k < 9; k++) {
    const j = i + SH_X[k] * 4 + SH_Y[k] * s;
    ar += a[j]; ag += a[j + 1]; ab += a[j + 2]; br += b[j]; bg += b[j + 1]; bb += b[j + 2];
  }
  const k = (ar + ag + ab) / (br + bg + bb);
  return k >= 0.72 && k <= 0.98 && test(ar, ag, ab, br, bg, bb);
}
/**
 * Leichte Glättung (3×3-Binomial) vor dem Vergleich: Rauschen, Faserstruktur und Schärfeschwankungen
 * haben wechselnde Vorzeichen und mitteln sich weg, ein Pfeil (mehrere Pixel breit) bleibt.
 */
const softCache = new WeakMap(), rawOf = new WeakMap(); // rawOf: geglättet → Original
export function softImage(src, w, h) {
  let out = softCache.get(src);
  if (out) return out;
  out = blurOnce(src, w, h);
  softCache.set(src, out);
  softCache.set(out, out);
  rawOf.set(out, src);
  return out;
}
function blurOnce(src, w, h) {
  const out = new Uint8ClampedArray(src);
  const W = w * 4, row = new Uint16Array(W * 3); // drei waagerecht geglättete Zeilen
  const hpass = (y, o) => {
    const b = y * W;
    for (let i = 4; i < W - 4; i++) row[o + i] = src[b + i - 4] + 2 * src[b + i] + src[b + i + 4];
  };
  hpass(0, 0); hpass(1, W);
  for (let y = 1; y < h - 1; y++) {
    const o0 = ((y - 1) % 3) * W, o1 = (y % 3) * W, o2 = ((y + 1) % 3) * W, b = y * W;
    hpass(y + 1, o2);
    for (let i = 4; i < W - 4; i += 4) {
      out[b + i] = (row[o0 + i] + 2 * row[o1 + i] + row[o2 + i]) / 16;
      out[b + i + 1] = (row[o0 + i + 1] + 2 * row[o1 + i + 1] + row[o2 + i + 1]) / 16;
      out[b + i + 2] = (row[o0 + i + 2] + 2 * row[o1 + i + 2] + row[o2 + i + 2]) / 16;
    }
  }
  return out;
}

/**
 * Abweichung vom Wertebereich der Referenz in ±tol px Umgebung: Kanten, die um Bruchteile eines Pixels
 * verrutscht sind, zählen nicht; ein Pfeil vor gleichmäßigem Grund zählt voll. s = Bytes je Bildzeile.
 */
function tolDev(a, ref, i, s, tol) {
  const v = ref[i], x = a[i];
  let m = v;
  if (x > v) {
    if (ref[i - 4] > m) m = ref[i - 4]; if (ref[i + 4] > m) m = ref[i + 4];
    if (ref[i - s] > m) m = ref[i - s]; if (ref[i + s] > m) m = ref[i + s];
    const d = x - v - (m - v) * tol;
    return d > 0 ? d : 0;
  }
  if (ref[i - 4] < m) m = ref[i - 4]; if (ref[i + 4] < m) m = ref[i + 4];
  if (ref[i - s] < m) m = ref[i - s]; if (ref[i + s] < m) m = ref[i + s];
  const d = v - x - (v - m) * tol;
  return d > 0 ? d : 0;
}
/**
 * Wo liegen die Drahtringe wirklich? Nennmaße gelten für die Drahtinnenkante, jede Scheibe und jede Linse weicht etwas
 * ab (gemessen: Triple 98,2–107,3 mm statt 99–107). Der helle Draht zwischen dunklen Flächen ist im Bild der leeren
 * Scheibe als Grat zu sehen; seine Lage wird über alle dunklen Felder gemittelt. Liefert je Ring [Nennmaß, a, b, c]:
 * Abweichung a + b·cos + c·sin der Richtung (mm); ohne klaren Grat 0.
 */
export function measureRings(data, w, h, Hpx) {
  const lum = (x, y) => {
    x -= 0.5; y -= 0.5;
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    if (x0 < 0 || y0 < 0 || x0 + 1 >= w || y0 + 1 >= h) return null;
    const Y = (xx, yy) => { const i = (yy * w + xx) * 4; return 0.3 * data[i] + 0.59 * data[i + 1] + 0.11 * data[i + 2]; };
    return (Y(x0, y0) * (1 - fx) + Y(x0 + 1, y0) * fx) * (1 - fy) + (Y(x0, y0 + 1) * (1 - fx) + Y(x0 + 1, y0 + 1) * fx) * fy;
  };
  const N = 33, dr = (j) => -4 + j * 0.25;
  /** Gratlage (mm) eines gemittelten Profils oder null */
  const ridge = (prof) => {
    let m = -1;
    for (let j = 4; j < N - 4; j++) if (prof[j] > prof[j - 1] && prof[j] >= prof[j + 1]) {
      let lo = Infinity, hi = Infinity;
      for (let i = j - 1; i >= Math.max(0, j - 12); i--) { if (prof[i] > prof[j]) break; lo = Math.min(lo, prof[i]); }
      for (let i = j + 1; i <= Math.min(N - 1, j + 12); i++) { if (prof[i] > prof[j]) break; hi = Math.min(hi, prof[i]); }
      const prom = prof[j] - Math.max(lo, hi);
      if (prom >= 6 && (m < 0 || prom > ridge.prom)) { m = j; ridge.prom = prom; }
    }
    if (m < 0) return null;
    const thr = prof[m] - ridge.prom / 2;
    let s = 0, sw = 0;
    for (const st of [-1, 1]) for (let i = st < 0 ? m : m + 1; i >= 0 && i < N && prof[i] > thr; i += st) { const v = prof[i] - thr; s += v * dr(i); sw += v; }
    return sw ? s / sw : null;
  };
  const out = [];
  for (const R0 of [R.DBULL, R.SBULL, R.TRIPLE_IN, R.TRIPLE_OUT, R.DOUBLE_IN, R.DOUBLE_OUT]) {
    const small = R0 < 20, sectors = [];
    for (let k = 0; k < 10; k++) {
      const prof = new Float64Array(N), cnt = new Float64Array(N);
      for (let a = small ? -18 : -6; a <= (small ? 18 : 6); a += 1.5) {
        const t = ((90 - k * 36 + a) * Math.PI) / 180, ct = Math.cos(t), st = Math.sin(t);
        for (let j = 0; j < N; j++) { const r = R0 + dr(j), p = applyH(Hpx, r * ct, r * st), v = lum(p.x, p.y); if (v !== null) { prof[j] += v; cnt[j]++; } }
      }
      if (cnt.some((c) => c < 5)) continue;
      sectors.push({ t: ((90 - k * 36) * Math.PI) / 180, prof: prof.map((v, j) => v / cnt[j]) });
    }
    if (sectors.length < 6) { out.push([R0, 0, 0, 0]); continue; }
    const mean = new Float64Array(N); for (const s of sectors) for (let j = 0; j < N; j++) mean[j] += s.prof[j] / sectors.length;
    const a0 = ridge(mean);
    if (a0 === null || Math.abs(a0) > (small ? 1.3 : 3)) { out.push([R0, 0, 0, 0]); continue; }
    // die hellere Seite zieht den Grat bis ca. 0,25 mm zu sich
    const shift = Math.sign(a0) * Math.max(0, Math.abs(a0) - 0.25);
    out.push([R0, shift, 0, 0]);
    if (small) continue;
    // Richtungsabhängig (Linse, Drähte stehen vor der Scheibe): Ausgleich über die Felder mit klarem Grat
    let pts = sectors.map((s) => ({ t: s.t, v: ridge(s.prof) })).filter((p) => p.v !== null && Math.abs(p.v - a0) < 1.6);
    if (pts.length < 7) continue;
    let b = 0, c = 0, sum = 0;
    for (const p of pts) sum += p.v;
    const m = sum / pts.length;
    for (const p of pts) { b += (2 / pts.length) * (p.v - m) * Math.cos(p.t); c += (2 / pts.length) * (p.v - m) * Math.sin(p.t); }
    const l = Math.hypot(b, c), lim = l > 0.4 ? Math.min(1, l - 0.4) / l : 0; // kleine Schwankungen sind Messfehler
    out[out.length - 1] = [R0, shift, b * lim, c * lim];
  }
  return out;
}

/**
 * Scheibenpunkt so verschieben, dass die gemessenen Drahtringe auf ihren Nennmaßen liegen. Ringe aus `measureRingEdges`
 * haben als fünften Eintrag die Abweichung je Feld; welches Feld gilt, sagen die gemessenen Drähte zwischen den Feldern.
 */
export function ringAdjust(rings, x, y, wires = null) {
  const r = Math.hypot(x, y);
  if (!rings || !(r > 1e-6) || !Number.isFinite(r)) return { x, y };
  const c = x / r, s = y / r, w = wireAdjust(wires, x, y), f = Math.floor((((Math.atan2(w.x, w.y) * 180) / Math.PI + 369) % 360) / 18) % 20;
  let pn = 0, pm = 0;
  for (const [n, a, b, d, rest] of rings) {
    const m = n + a + b * c + d * s + (rest ? rest[f] : 0); // gemessene Lage
    if (r <= m && m > pm) { const q = pn + ((r - pm) * (n - pn)) / (m - pm); return { x: c * q, y: s * q }; }
    pn = n; pm = m;
  }
  const q = r + pn - pm;
  return { x: c * q, y: s * q };
}

/**
 * Wo liegen die Ringdrähte von Triple und Doppel wirklich, je Feld (seit v62)? `measureRings` sucht den hellen Grat im
 * Mittel über die ganze Scheibe und verfehlt seitliche Verschiebungen bis 1,5 mm (Exporte v45–v59), außerdem liegt jedes
 * Feld für sich anders: An der Scheibe des Nutzers sitzt der innere Draht der D20 in jeder Kalibrierung 0,7 mm weiter
 * innen als der Kreis. Gemessen wird die Farbkante (Rot minus Grün) quer zum Ring in der Mitte jedes Felds: Rot und Grün
 * heben sich bei jedem Licht von Schwarz, Weiß und Draht ab. Der Draht liegt außerhalb der Farbe, seine Mitte also um
 * die halbe Drahtdicke dahinter. Die Dicke wird mitgemessen (von dunklen Feldern her zeigt der Helligkeitssprung den
 * Beginn des Drahts): an der Scheibe des Nutzers 0,95 mm im Auswertebild, 0,75 mm im feinen Bild, die Unschärfe macht
 * ihn also rund 0,2 mm dicker.
 * toImg: Scheibe (mm) → Bildpunkt. Liefert je Ring [Nennmaß, a, b, c, rest] wie `measureRings` (Lage = Nennmaß + a +
 * b·cos + c·sin + rest[Feld]; Feld 0 = 20, im Uhrzeigersinn) oder null, wenn die Farbkante nicht klar ist.
 */
export function measureRingEdges(data, w, h, toImg) {
  const N = 41, at = (j) => -5 + j * 0.25, med = (l) => { l.sort((a, b) => a - b); return l[l.length >> 1]; };
  const C = [0, 0]; // Rot minus Grün, Helligkeit
  const look = (x, y) => {
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    if (!(x0 >= 0 && y0 >= 0 && x0 + 1 < w && y0 + 1 < h)) return false;
    const i = (y0 * w + x0) * 4, j = i + w * 4, mix = (f) => (f(i) * (1 - fx) + f(i + 4) * fx) * (1 - fy) + (f(j) * (1 - fx) + f(j + 4) * fx) * fy;
    C[0] = mix((q) => data[q] - data[q + 1]); C[1] = mix((q) => (data[q] + data[q + 1] + data[q + 2]) / 3);
    return true;
  };
  /** Wo steigt ein Profil vom Feld zur Farbe auf die Hälfte (mm)? up: nur, wenn die Farbe heller ist als das Feld */
  const edge = (prof, min, up = false) => {
    const L = med(prof.slice(0, 10)), Q = med(prof.slice(26));
    if (Math.abs(Q - L) < min || (up && Q < L)) return null;
    for (let j = 4; j < N - 5; j++) {
      const a = (prof[j] - L) / (Q - L), b = (prof[j + 1] - L) / (Q - L);
      if (a < 0.5 && b >= 0.5) return at(j) + (0.25 * (0.5 - a)) / (b - a);
    }
    return null;
  };
  const thick = [], all = [R.TRIPLE_IN, R.TRIPLE_OUT, R.DOUBLE_IN, R.DOUBLE_OUT].map((R0, n) => {
    const side = n % 2 ? -1 : 1, obs = []; // Farbe außerhalb (innerer Draht) bzw. innerhalb (äußerer)
    for (let k = 0; k < 20; k++) {
      const col = [], lum = [];
      for (let j = 0; j < N; j++) {
        const c = [], l = [];
        for (let g = -6; g <= 6; g += 1.5) { const t = ((18 * k + g) * Math.PI) / 180, r = R0 + side * at(j), p = toImg(r * Math.sin(t), r * Math.cos(t)); if (look(p.x, p.y)) { c.push(C[0]); l.push(C[1]); } }
        if (c.length < 7) break;
        col.push(med(c)); lum.push(med(l));
      }
      if (col.length < N) continue;
      const e = edge(col, 30), b = edge(lum, 15, true), t = (18 * k * Math.PI) / 180;
      if (e === null) continue;
      obs.push({ k, v: [1, Math.sin(t), Math.cos(t)], t: side * e });
      if (b !== null) thick.push(e - b);
    }
    return { R0, side, obs };
  });
  const half = thick.length < 12 ? 0.35 : Math.max(0.25, Math.min(0.7, med(thick) / 2 - 0.1)); // Farbkante → Drahtmitte
  return all.map(({ R0, side, obs }) => {
    let use = obs, f = null;
    for (const lim of [1.5, 1, 1]) {
      if (use.length < 14 || !(f = leastSquares(use, 3))) return null;
      use = obs.filter((o) => Math.abs(dot(o.v, f) - o.t) < lim);
    }
    if (use.length < 14 || !(f = leastSquares(use, 3))) return null;
    const rms = Math.sqrt(use.reduce((q, o) => q + (dot(o.v, f) - o.t) ** 2, 0) / use.length);
    if (rms > 0.5 || Math.hypot(f[1], f[2]) > 4) return null;
    const rest = new Array(20).fill(0);
    for (const o of use) rest[o.k] = o.t - dot(o.v, f);
    return [R0, f[0] - side * half, f[1], f[2], rest];
  });
}

/**
 * Wo liegen die Drähte zwischen den Feldern wirklich (seit v61)? `measureRings` gleicht nur nach innen und außen aus. An
 * den echten Exporten v34–v59 lagen die Drähte je Kalibrierung bis 1,6 mm seitlich verschoben und bis 0,7 mm je 100 mm
 * verdreht, von Aufnahme zu Aufnahme auf wenige Hundertstel gleich. Gemessen wird quer zu allen 20 Drähten, innen
 * (45–94 mm) und außen (113–158 mm), wo Weiß in Schwarz übergeht; der helle Draht selbst verschiebt diesen Übergang zur
 * schwarzen Seite (rund 0,4 mm), das steckt als eigenes Glied in der Ausgleichung.
 * toImg: Scheibe (mm) → Bildpunkt. Liefert { rot, dx, dy } (Drehung in mm je 100 mm Radius, Verschiebung nach rechts und
 * oben in mm, dazu n Stellen und rms) oder null, wenn die Messung nicht zusammenpasst.
 */
export function measureWires(data, w, h, toImg) {
  const lum = (x, y) => {
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    if (!(x0 >= 0 && y0 >= 0 && x0 + 1 < w && y0 + 1 < h)) return NaN;
    const i = (y0 * w + x0) * 4, j = i + w * 4, Y = (k) => (data[k] + data[k + 1] + data[k + 2]) / 3;
    return (Y(i) * (1 - fx) + Y(i + 4) * fx) * (1 - fy) + (Y(j) * (1 - fx) + Y(j + 4) * fx) * fy;
  };
  const N = 49, at = (j) => -6 + j * 0.25, med = (l) => { l.sort((a, b) => a - b); return l[l.length >> 1]; };
  const obs = [];
  for (const [r0, r1] of [[45, 94], [113, 158]]) for (let k = 0; k < 20; k++) {
    const a = ((9 + 18 * k) * Math.PI) / 180, sa = Math.sin(a), ca = Math.cos(a), prof = [];
    for (let j = 0; j < N; j++) {
      const l = [];
      for (let r = r0; r <= r1; r += 2) { const p = toImg(r * sa + at(j) * ca, r * ca - at(j) * sa), v = lum(p.x, p.y); if (v === v) l.push(v); }
      if (l.length < 15) break;
      prof.push(med(l));
    }
    if (prof.length < N) continue;
    const L = med(prof.slice(0, 12)), S = med(prof.slice(N - 12)); // beide Felder neben dem Draht
    if (Math.abs(S - L) < 25) continue;
    const m = prof.map((v) => (v - L) / (S - L));
    for (let j = 8; j < N - 9; j++) if (m[j] < 0.5 && m[j + 1] >= 0.5) {
      const r = (r0 + r1) / 200;
      obs.push({ v: [r, ca, -sa, k % 2 ? -1 : 1], t: at(j) + (0.25 * (0.5 - m[j])) / (m[j + 1] - m[j]) });
      break;
    }
  }
  let use = obs, f = null;
  for (const lim of [1.2, 0.8, 0.5]) {
    if (use.length < 24) return null;
    f = leastSquares(use, 4);
    if (!f) return null;
    use = obs.filter((o) => Math.abs(dot(o.v, f) - o.t) < lim);
  }
  if (use.length < 24 || !(f = leastSquares(use, 4))) return null;
  const rms = Math.sqrt(use.reduce((q, o) => q + (dot(o.v, f) - o.t) ** 2, 0) / use.length);
  return rms <= 0.35 ? { rot: f[0], dx: f[1], dy: f[2], n: use.length, rms } : null;
}
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const round3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : v);
/** Ausgleichung mit n Unbekannten (Normalgleichungen, Gauß mit Zeilentausch) */
function leastSquares(obs, n) {
  const M = Array.from({ length: n }, () => new Array(n + 1).fill(0));
  for (const { v, t } of obs) for (let i = 0; i < n; i++) { for (let j = 0; j < n; j++) M[i][j] += v[i] * v[j]; M[i][n] += v[i] * t; }
  for (let i = 0; i < n; i++) {
    let b = i; for (let k = i + 1; k < n; k++) if (Math.abs(M[k][i]) > Math.abs(M[b][i])) b = k;
    if (Math.abs(M[b][i]) < 1e-9) return null;
    [M[i], M[b]] = [M[b], M[i]];
    for (let k = 0; k < n; k++) if (k !== i) { const q = M[k][i] / M[i][i]; for (let j = i; j <= n; j++) M[k][j] -= q * M[i][j]; }
  }
  return M.map((r, i) => r[n] / r[i]);
}

/** Scheibenpunkt so drehen, dass die gemessenen Drähte zwischen den Feldern auf ihren Nennwinkeln liegen */
export function wireAdjust(wires, x, y) {
  const r = Math.hypot(x, y);
  if (!wires || !(r > 1e-6) || !Number.isFinite(r)) return { x, y };
  // Im Bull gibt es keine Felder: nach innen auslaufen lassen, sonst dreht eine kleine Verschiebung beliebig weit
  const t = (wires.rot * r) / 100 + (wires.dx * y) / r - (wires.dy * x) / r, d = t / Math.max(r, 16), c = Math.cos(d), s = Math.sin(d);
  return { x: x * c - y * s, y: y * c + x * s };
}
const SH_X = [0, -1, 1, 0, 0, -1, 1, -1, 1], SH_Y = [0, 0, 0, -1, 1, -1, -1, 1, 1];

/** Zwei Bilder (fast) Punkt für Punkt gleich? Stichprobe über das ganze Bild */
function samePixels(a, b) {
  if (!b || a.length !== b.length) return false;
  for (let i = 1; i < a.length; i += 4004) if (a[i] !== b[i]) return false;
  return true;
}

export class DartDetector {
  constructor(opts = {}) {
    this.opts = { ...DEFAULTS, ...opts };
    this.H = null;
    this.reset();
  }

  /**
   * H: Board(mm) → Bild normiert; w/h: Verarbeitungsauflösung.
   * view (optional, bei Bildausschnitt): { cx, cy, size } = Mitte und größere Seite des
   * Vollbilds in Pixeln dieses Ausschnitts – für das Kameramodell (Pfeilrichtung).
   */
  setCalibration(H, w, h, view = null) {
    this.w = w; this.h = h;
    this.Hpx = [H[0] * w, H[1] * w, H[2] * w, H[3] * h, H[4] * h, H[5] * h, H[6], H[7], H[8]];
    this.Hinv = invertH(this.Hpx);
    const v = view || { cx: w / 2, cy: h / 2, size: Math.max(w, h) };
    this.cam = estimateCamera(this.Hpx, v.cx, v.cy, v.size);
    // Region of Interest: Scheibe + Rand für herausragende Pfeile (bis 300 mm vom Zentrum).
    // Randabstand M, damit Vergleiche mit verschobenem Referenzbild (Wackeln) im Bild bleiben.
    const M = MAX_SHIFT + 1;
    const roi = [];
    // dazu der Bereich, in den Pfeile aus der Scheibe herausragen (bei seitlicher Kamera über den Rand)
    const hull = convexHull(dartVolumePoints(this.cam));
    for (let y = M; y < h - M; y++) for (let x = M; x < w - M; x++) {
      const b = applyH(this.Hinv, x, y);
      if ((Number.isFinite(b.x) && b.x * b.x + b.y * b.y <= 300 * 300) || inConvex(hull, x, y)) roi.push(y * w + x);
    }
    this.roi = Int32Array.from(roi);
    // Ausrichtung nur an der Scheibenebene (LED-Arme, Wand und Pfeile liegen in anderer Entfernung)
    this.planeIdx = Int32Array.from(roi.filter((p) => { const b = applyH(this.Hinv, p % w, (p / w) | 0); return Number.isFinite(b.x) && b.x * b.x + b.y * b.y <= 224 * 224; }));
    this.inside = new Uint8Array(w * h);
    // onBoard: Scheibe mit Rand (bis 230 mm); sie verschiebt sich nie gegen die Referenz und erklärt in movedObject nichts
    this.onBoard = new Uint8Array(w * h);
    // insideNear (seit v69): Scheibe ohne äußeren Rand (bis rimEmptyMm), für Flecken bei leerer Scheibe und verdrehtem Ring
    const rimR = this.opts.rimEmptyMm || 0;
    this.insideNear = rimR ? new Uint8Array(w * h) : null;
    this.boardMid = applyH(this.Hpx, 0, 0); // Bull im Bild, für die Viertel um die Scheibe (rimMode)
    for (const p of roi) {
      const b = applyH(this.Hinv, p % w, (p / w) | 0);
      if (!Number.isFinite(b.x)) continue;
      const r2 = b.x * b.x + b.y * b.y;
      if (r2 <= 222 * 222) this.inside[p] = 1;
      if (r2 <= 230 * 230) this.onBoard[p] = 1;
      if (rimR && r2 <= rimR * rimR) this.insideNear[p] = 1;
    }
    // Bewegungskontrolle nur auf der Scheibe selbst (Personen, Monitore daneben stören nicht)
    this.boardIdx = Int32Array.from(roi.filter((p, k) => { if (k % 3) return false; const b = applyH(this.Hinv, p % w, (p / w) | 0); return Number.isFinite(b.x) && b.x * b.x + b.y * b.y <= 230 * 230; }));
    // seit v66: Zellen für die Dichte einer Bewegung (Wackeln verteilt sich, ein Pfeil oder eine Hand nicht)
    { const C = this.opts.shakeCell || 16, cw = Math.ceil(w / C), cellOf = new Int32Array(this.boardIdx.length), n = new Int32Array(cw * Math.ceil(h / C));
      for (let k = 0; k < cellOf.length; k++) { const p = this.boardIdx[k], c = ((((p / w) | 0) / C) | 0) * cw + (((p % w) / C) | 0); cellOf[k] = c; n[c]++; }
      this.cellOf = cellOf; this.cellN = n; this.cellHit = new Int32Array(n.length); }
    { const q0 = applyH(this.Hpx, 0, 0), qx = applyH(this.Hpx, 10, 0), qy = applyH(this.Hpx, 0, 10); this.pxPerMm = Math.max(Math.hypot(qx.x - q0.x, qx.y - q0.y), Math.hypot(qy.x - q0.x, qy.y - q0.y)) / 10; }
    this.lastEval = null; this.calibRef = null; this.T0 = null; this.Tcur = null; this.dirPrior = null; this.tipRho = null; this.rings = null; this.ringUse = null; this.wires = null;
    this.diff = new Uint8Array(w * h);
    this.mask = new Uint8Array(w * h);
    this.reset();
  }

  /**
   * Kalibrierung minimal nachführen, ohne neu anzufangen (gleicher Bildausschnitt, leere Scheibe im Bild):
   * gelernte Pfeilrichtung, Entnahmezähler und Auswertefläche bleiben erhalten.
   */
  updateCalibration(H, img, view = null) {
    const { w, h } = this;
    this.Hpx = [H[0] * w, H[1] * w, H[2] * w, H[3] * h, H[4] * h, H[5] * h, H[6], H[7], H[8]];
    this.Hinv = invertH(this.Hpx);
    const v = view || { cx: w / 2, cy: h / 2, size: Math.max(w, h) };
    this.cam = estimateCamera(this.Hpx, v.cx, v.cy, v.size);
    this.calibRef = null; this.T0 = null; this.Tcur = null; this.rings = null; this.ringUse = null; this.wires = null;
    const round = this.round;
    this.rebase(img);
    this.round = round;
  }

  /** Wie weit ist die Scheibe im Bild seit der Kalibrierung gewandert (px am Scheibenrand)? */
  drift() {
    if (!this.T0) return 0;
    const R = 170 * this.pxPerMm;
    return Math.hypot(this.T0.tx, this.T0.ty) + Math.hypot(this.T0.a, this.T0.b) * R;
  }

  /**
   * Lage der Scheibe für den Export (seit v56): Verschiebung des Leerbilds gegenüber der Kalibrierung (T0) und die
   * gemessenen Drahtringe. Der Abspieltest beginnt jede Aufnahme mit dem Startbild als Kalibrierungsbild und kann ein
   * Verrutschen (Stativ angestoßen) sonst nicht nachstellen.
   */
  pose() {
    const T = this.T0;
    return {
      T0: T ? { a: T.a, b: T.b, tx: T.tx, ty: T.ty, cx: T.cx, cy: T.cy, ...(T.s ? { s: [T.s[0], T.s[1]] } : {}), ...(T.g ? { g: [T.g[0], T.g[1]] } : {}) } : null,
      rings: this.rings ? this.rings.map((q) => [...q]) : null,
      wires: this.wires ? { ...this.wires } : null, // Drähte zwischen den Feldern (seit v61)
      // Ringdrähte je Feld, wie die Erkennung sie benutzt (seit v65; Format wie measureRingEdges, auf 0,001 mm gerundet)
      ringUse: this.ringUse ? this.ringUse.map((q) => q.map((v) => (Array.isArray(v) ? v.map(round3) : round3(v)))) : null,
      drift: Math.round(this.drift() * 100) / 100,
    };
  }

  /** Gespeicherte Lage übernehmen (Abspieltest, nach rebase des Startbilds; gilt bis zum nächsten Leerbild) */
  setPose(p) {
    if (!p) return;
    if (p.T0) this.T0 = { ...p.T0, ...(p.T0.s ? { s: [...p.T0.s] } : {}), ...(p.T0.g ? { g: [...p.T0.g] } : {}) };
    if (p.rings) this.rings = p.rings.map((q) => [...q]);
    // Exporte bis v60 enthalten die Drahtlage nicht: mit der übernommenen Lage am Startbild nachmessen
    this.wires = null; this.ringUse = null;
    if (this.emptyRef) this.findWires(this.emptyRef);
  }

  reset() {
    this.ref = null; this.emptyRef = null; this.prev = null; this.refFine = null; this.emptyFine = null; this.lastFineBefore = null;
    this.stable = 0; this.hadMotion = false; this.softAt = 0; this.softFrom = 0; this.softLast = -1; this.stayImg = null; this.stayAt = 0; this.stayFrom = 0; // seit v72/v73
    this.roundDarts = 0;
    this.dartsOnBoard = 0; this.awaitingTakeout = false;
    this.checkNow = false; this.bigMotion = false; this.calm = 0; this.goneFrames = 0; this.needClear = 0; this.round = this.round || 0; // round zählt die Entnahmen (läuft weiter)
    this.regions = []; this.largeChangeCount = 0; this.clearOcc();
    this.clearPull(); this.oldRefs = null; this.waitRef = null; this.waitRaw = null;
    this.lastRefBefore = null;
    this.calmBefore = null; this.evalCtx = null; this.runMax = 0; this.throwRun = false; this.noiseHist = []; this.softSeen = false; // seit v67 (recolor), softSeen seit v76
    // seit v68: Entnahmen seit einem ungeprüften Leerbild, Bild vor dem ersten Pfeil der Aufnahme, übrig gebliebene Flecken
    // (dieser und der letzten Entnahme), gewünschtes neues Leerbild („Pfeile entfernt“)
    this.emptyVisits = 0; this.visitStart = null; this.leftSel = null; this.leftPrev = null; this.rebaseWant = null;
    this.status = 'init';
  }

  /** Pixel bereits steckender Pfeile (für die Erkennung verdeckter Spitzen) */
  clearOcc() { if (this.occ) this.occ.fill(0); this.lastPixels = null; this.segs = []; this.dartPx = []; this.dartMem = []; }

  /** „Kein Pfeil“: die zuletzt gemeldete (oder die passende) Erkennung wieder vergessen */
  forget(ev) {
    let k = this.segs.findIndex((s) => ev && ev.tipPx && Math.hypot(s.tip.x - ev.tipPx.x, s.tip.y - ev.tipPx.y) < 2);
    if (k < 0) k = this.segs.length - 1;
    this.dropDart(k);
  }

  /**
   * „Dart löschen“ im Spiel (seit v52): den Pfeil mit dieser Kennung (det.id) vergessen. Sonst bliebe z. B. ein gelöschtes
   * Phantom in der Erkennung, und die Entnahme käme nie, weil es nicht herausgezogen werden kann. false: nicht (mehr) bekannt.
   */
  forgetId(id) {
    const k = this.dartMem.findIndex((m) => m.id === id);
    if (k < 0) return false;
    this.dropDart(k);
    return true;
  }

  dropDart(k) {
    if (k >= 0) {
      this.markOcc(this.dartPx[k], -1);
      // regions läuft nach einer Nachwertung nicht immer gleich (dort nur die neu gefundenen), dann nicht anfassen
      if (this.regions.length === this.dartMem.length) this.regions.splice(k, 1);
      for (const l of [this.segs, this.dartPx, this.dartMem]) l.splice(k, 1);
    }
    this.dartsOnBoard = Math.max(0, this.dartsOnBoard - 1);
    this.roundDarts = Math.max(0, (this.roundDarts || 0) - 1);
    // Das Leerbild bleibt: Es kann ein echter Pfeil sein, den der Nutzer lieber von Hand einträgt
    if (!this.dartsOnBoard) this.clearOcc();
  }

  /** Liegt ein bereits steckender Pfeil in der Nähe (±2 px) dieses Bildpunkts? */
  isOcc(p) {
    if (!this.occ) return false;
    const x0 = Math.round(p.x), y0 = Math.round(p.y);
    for (let y = y0 - 2; y <= y0 + 2; y++) for (let x = x0 - 2; x <= x0 + 2; x++) {
      if (x >= 0 && y >= 0 && x < this.w && y < this.h && this.occ[y * this.w + x]) return true;
    }
    return false;
  }

  markOcc(list, delta = 1) {
    if (!list || !this.w) return;
    if (!this.occ || this.occ.length !== this.w * this.h) this.occ = new Uint8Array(this.w * this.h);
    const { occ } = this;
    for (const p of list) { const v = occ[p] + delta; occ[p] = v < 0 ? 0 : v > 255 ? 255 : v; }
    if (delta > 0) this.lastPixels = list;
  }

  /** Aktuelles Bild wird neue Referenz (z. B. "Pfeile entfernt" manuell bestätigt) */
  rebase(img) {
    const raw = img.data.slice(), c = softImage(raw, this.w, this.h);
    this.takeFine();
    this.setEmpty(c);
    this.ref = c; this.refRaw = raw; this.prev = raw; this.refFine = this.curFine;
    this.round = (this.round || 0) + 1; this.bigMotion = false;
    this.dartsOnBoard = 0; this.awaitingTakeout = false; this.regions = []; this.stable = 0; this.clearOcc(); this.needClear = 0;
    this.clearPull();
    this.roundDarts = 0;
    this.lastRefBefore = null;
    this.throwRun = false; this.calmBefore = null; this.softSeen = false;
    // seit v68: ungeprüftes Leerbild (es kann ein Pfeil darin stecken)
    this.emptyVisits = 0; this.visitStart = null; this.leftSel = null; this.leftPrev = null; this.rebaseWant = null;
    this.status = 'bereit';
  }

  /**
   * „Pfeile entfernt“ bzw. „Referenz neu“ (seit v68): neues Leerbild erst aus einem ruhigen Bild. Das Antippen wackelt das
   * Handy; bis v67 kam das Bild aus diesem Moment (Export v67, s5vbb: 3 px verschoben, danach Phantom Miss 5 %). Bis dahin
   * wertet die Erkennung nichts aus. false: sofort übernehmen (rebaseCalm 0, wie bis v67), das macht der Aufrufer.
   */
  rebaseSoon() {
    this.note('Knopf: neues Leerbild');
    if (!(this.opts.rebaseCalm > 0)) return false;
    this.rebaseWant = { at: Date.now(), calm: 0 };
    this.dartsOnBoard = 0; this.awaitingTakeout = false; this.regions = []; this.clearOcc(); this.status = 'bereit';
    return true;
  }

  /** Neues Bild der leeren Scheibe. Merkt sich, wie weit es gegenüber der Kalibrierung verrutscht ist. */
  setEmpty(c) {
    if (!this.calibRef) { this.calibRef = c; this.T0 = { ...IDENTITY, cx: this.w / 2, cy: this.h / 2 }; } else {
      let T = estimateTransform(c, this.calibRef, this.w, this.h, this.planeIdx, this.T0);
      // Ein großer Sprung (Stativ angestoßen; echter Export v52: 7 px) braucht mehrere Durchläufe. Der erste bleibt auf
      // halbem Weg stehen und gleicht den Rest mit falschem Maßstab aus (4 statt 7 px, ein Pfeil 4 mm daneben gewertet:
      // T20 statt S20). Hat sich die Lage deutlich bewegt, vom Ergebnis aus weiterrechnen, bis sie steht (seit v55).
      const R = 170 * this.pxPerMm, moved = (p, q) => Math.hypot(p.tx - q.tx, p.ty - q.ty) + Math.hypot(p.a - q.a, p.b - q.b) * R;
      if (T.ok && this.T0 && moved(T, this.T0) > 1) {
        for (let k = 0; k < (this.opts.trackRepeat || 0); k++) {
          const T2 = estimateTransform(c, this.calibRef, this.w, this.h, this.planeIdx, T);
          if (!T2.ok) break;
          const d = moved(T2, T);
          T = T2;
          if (d < 0.2) break;
        }
      }
      if (T.ok) this.T0 = T;
    }
    this.emptyRef = c; this.emptyFine = this.curFine; this.oldRefs = null; this.waitRef = null; this.waitRaw = null;
    this.leftSel = null; this.leftPrev = null; // seit v68: ganz neues Leerbild, alte übrig gebliebene Flecken gelten nicht mehr
    // Drahtringe nachmessen (nur solange das Bild noch genau auf der Kalibrierung liegt)
    if (!this.rings || this.drift() < 0.7) {
      const rings = measureRings(rawOf.get(c) || c, this.w, this.h, this.Hpx), found = (l) => l.filter((q) => q[1] !== 0).length;
      if (!this.rings || found(rings) >= found(this.rings)) this.rings = rings;
    }
    this.findWires(c);
  }

  /**
   * Drähte zwischen den Feldern (seit v61) und Ringdrähte je Feld (seit v62) im Leerbild messen, Verrutschen eingerechnet.
   * Ohne klares Ergebnis gilt die letzte Messung, bei den Ringen davor die von `measureRings`.
   */
  findWires(c) {
    const T = this.T0, H = this.Hpx, raw = rawOf.get(c) || c;
    const toImg = (x, y) => {
      const p = applyH(H, x, y), px = p.x - 0.5, py = p.y - 0.5;
      if (!T) return { x: px, y: py };
      let u = px, v = py; // Kalibrierung → Leerbild: Umkehrung von T0
      for (let i = 0; i < 4; i++) { const g = applyT(T, u, v); u += px - g.x; v += py - g.y; }
      return { x: u, y: v };
    };
    const q = this.opts.wireFit > 0 ? measureWires(raw, this.w, this.h, toImg) : null;
    if (q || !(this.opts.wireFit > 0)) this.wires = q;
    const e = this.opts.ringFit > 0 ? measureRingEdges(raw, this.w, this.h, toImg) : [], last = this.ringUse;
    this.ringUse = (this.rings || [R.DBULL, R.SBULL, R.TRIPLE_IN, R.TRIPLE_OUT, R.DOUBLE_IN, R.DOUBLE_OUT].map((n) => [n, 0, 0, 0]))
      .map((r, i) => e[i - 2] || (e.length && last && last[i][4] ? last[i] : r));
  }

  /** Feines Bild zum aktuellen Bild holen (volle Kameraauflösung; nur gezeichnet, gelesen wird später ein kleiner Ausschnitt) */
  takeFine() {
    this.curFine = null;
    if (!this.fineGrab) return;
    try { this.curFine = this.fineGrab([this.refFine, this.emptyFine].filter(Boolean)); } catch { this.curFine = null; }
  }

  /** Referenz passend zum aktuellen Bild ausrichten: { img, T } */
  alignTo(data, ref) {
    const s = this.estimateShift(data, ref);
    const T = estimateTransform(data, ref, this.w, this.h, this.planeIdx, { tx: s.dx, ty: s.dy });
    if (!T.ok) return { img: ref, T: { ...IDENTITY, cx: this.w / 2, cy: this.h / 2 }, ok: false };
    return { img: warpRef(data, ref, T, this.w, this.h, this.roi), T, ok: true };
  }

  /** Aufnahme fertig: Pfeile müssen heraus. Ist die Scheibe schon leer, erledigt sich das bei der nächsten Auswertung. */
  awaitTakeout() { this.note('Aufnahme fertig'); this.awaitingTakeout = true; this.status = 'warte auf Entfernen'; this.checkNow = true; this.bigMotion = false; }

  /**
   * Ein Dart dieser Runde wurde von Hand eingetragen (seit v54). Er zählt zu den Darts der Runde: Nach dem Ziehen eines
   * anderen Pfeils sucht checkReveal nur noch so viele verdeckte Pfeile, wie zu 3 fehlen (bis v53 konnte der von Hand
   * eingetragene Pfeil dort ein zweites Mal gefunden werden).
   */
  noteManual() { this.note('Dart von Hand'); this.roundDarts = Math.min(3, (this.roundDarts || 0) + 1); }

  /** Aufnahme wieder offen (Rückgängig usw.): nicht länger auf das Entfernen warten */
  cancelWait() {
    if (!this.awaitingTakeout) return;
    this.note('Aufnahme wieder offen');
    this.awaitingTakeout = false; this.status = 'bereit'; this.checkNow = true;
  }

  /**
   * Ablauf mitschreiben (seit v63): Zustände, Auswertungen und Pausen mit Uhrzeit, nur Text, keine Bilder. Kommt in den
   * Export der Aufnahmen (takeTrace). Anlass: In 6 von rund 420 Aufnahmen (v42–v59) steckten im ersten ausgewerteten Bild schon
   * zwei neue Pfeile, 4–9 s später als üblich; aus den Einzelbildern war nicht zu klären, was die Auswertung aufhielt.
   * Gleiche Einträge hintereinander werden gezählt: [Zeit, Text, Anzahl, Zeit des letzten].
   */
  note(text) {
    const t = Date.now(), L = this.trace || (this.trace = []), l = L[L.length - 1];
    if (l && l[1] === text) { l[2]++; l[3] = t; return; }
    L.push([t, text, 1, t]);
    if (L.length > 200) L.splice(0, L.length - 200);
  }
  /** Mitgeschriebenen Ablauf abholen und leeren */
  takeTrace() { const t = this.trace || []; this.trace = []; return t; }

  /** Verarbeitet ein Frame (ImageData in Verarbeitungsauflösung). Liefert Ereignisse. */
  process(img) {
    const now = performance.now();
    if (this.lastProc && now - this.lastProc > 800) this.note(`${((now - this.lastProc) / 1000).toFixed(1)} s kein Bild`);
    this.lastProc = now; this.lastMotion = 0; this.lastShake = false; this.frozen = false;
    const ev = this.processFrame(img), m = this.motionRun || (this.motionRun = { n: 0, max: 0, still: 0 });
    // dieselben Bildpunkte wie davor: Die Kamera liefert kein neues Bild (echtes Rauschen gleicht sich nie ganz)
    if (this.frozen) m.still++; else { if (m.still >= 3) this.note(`Standbild, ${m.still} gleiche Bilder`); m.still = 0; }
    // seit v66: nur verteiltes Wackeln getrennt mitschreiben (zählt nicht als Bewegung)
    if (this.lastShake) { m.w = (m.w || 0) + 1; m.wmax = Math.max(m.wmax || 0, this.lastMotion); } else if (m.w) { this.note(`Wackeln, ${m.w} Bilder, bis ${(100 * m.wmax).toFixed(1)} %`); m.w = 0; m.wmax = 0; }
    if (this.lastMotion > this.opts.motionFraction && !this.lastShake) { m.n++; m.max = Math.max(m.max, this.lastMotion); } else if (m.n) { this.note(`Bewegung, ${m.n} Bilder, bis ${(100 * m.max).toFixed(1)} %`); m.n = 0; m.max = 0; }
    for (const e of ev) this.note(`→ ${e.type}${e.early ? ' (früh)' : ''}${e.hit ? ` ${e.hit.label} ${Math.round(e.conf * 100)} %` : ''}`);
    if (this.status !== this.notedStatus && this.status !== 'Bewegung') { this.notedStatus = this.status; this.note(this.status); }
    return ev;
  }

  /** Seit v73: leiser Einschlag gemerkt, das Bild danach noch nicht lange genug ruhig (bei Dauerwackeln nur kurz) */
  get softPending() { const n = this.softAt - this.stable; return this.softAt > 0 && n > 0 && n <= this.opts.stableFrames && this.stable - this.softFrom < this.opts.calmEvery; }

  /**
   * Ruhige Bilder in Folge für den Takt der Kameraschleife (seit v73): 0 nach einem leisen Einschlag und während eine Veränderung
   * noch einmal geprüft wird, damit der Pfeil im vollen Takt ausgewertet wird. Bei Dauerwackeln nicht (Ruhetakt wie bisher)
   */
  get restFrames() {
    const o = this.opts;
    if (!o.softHit) return this.stable;
    const wackelt = this.softLast >= 0 && this.stable >= this.softLast && this.stable - this.softLast <= o.stableFrames && this.stable - this.softFrom >= o.calmEvery;
    return this.softPending || (this.stayImg && !wackelt && this.stable - this.stayFrom < o.calmEvery) ? 0 : this.stable;
  }

  processFrame(img) {
    if (!this.roi || img.width !== this.w || img.height !== this.h) return [];
    const data = img.data;
    if (!this.ref) { this.rebase(img); return [{ type: 'ready' }]; }

    let motion = this.motionFraction(data, this.prev);
    if (motion > this.opts.motionFraction) {
      // wackelt nur das Stativ? Dann passt das Bild nach einer kleinen Verschiebung wieder
      const s = this.quickShift(data, this.prev);
      if (s) motion = this.motionFraction(data, this.prev, s.dy * this.w + s.dx);
    }
    // seit v66 (Export v65): Wackelt die Kamera (Stativ, Bewegungsunschärfe), verändern sich einzelne Bildpunkte verteilt über
    // die ganze Scheibe; ein Pfeil oder eine Hand verändert einen zusammenhängenden Fleck. Nur verteilte Veränderung zählt als
    // ruhig: Sonst wertete die Erkennung bei Dauerwackeln erst nach 9–15 s aus, mit mehreren neuen Pfeilen auf einmal
    const so = this.opts, shake = !!so.shakeDense && motion > so.motionFraction && motion < so.shakeMax && this.motionDense <= so.shakeDense;
    const before = this.prev;
    this.prev = data.slice();
    this.prevFrame = before;
    this.lastMotion = motion; this.lastShake = shake; this.frozen = samePixels(data, before);
    // seit v68: „Pfeile entfernt“ gedrückt – auf ein ruhiges Bild warten, nichts auswerten
    if (this.rebaseWant) {
      const rw = this.rebaseWant;
      rw.calm = motion <= so.motionFraction ? rw.calm + 1 : 0;
      if (rw.calm < so.rebaseCalm && Date.now() - rw.at < so.rebaseWaitMs) return [];
      this.rebase(img);
      this.note(rw.calm >= so.rebaseCalm ? 'neues Leerbild (Knopf, ruhiges Bild)' : 'neues Leerbild (Knopf, nicht ruhig geworden)');
      return [];
    }
    // seit v67: Bewegung in Läufen; ein Lauf bis recolorThrowMax kann ein Wurf sein (für recolor)
    if (motion > so.motionFraction && !shake) this.runMax = Math.max(this.runMax || 0, motion);
    else if (this.runMax) { if (this.runMax <= so.recolorThrowMax) this.throwRun = true; this.runMax = 0; }
    if (motion > 0.02) {
      this.bigMotion = true; // Hand oder Person vor der Scheibe
      this.handSinceDart = true; // seit v70, für hiddenLeft: Ein angestoßener Pfeil kommt von einem Wurf, nie von einer Hand
      this.bigRun = (this.bigRun || 0) + 1;
      // seit v53: Besuch an der Scheibe verfolgen (Bild davor, Zahl der Bilder) für Pfeile, die schon im Leerbild steckten
      const o = this.opts;
      if (!this.pullPre || (this.pullT ? this.pullAge > o.pulledWindow : this.sinceBig > o.pulledWindow)) { this.pullPre = this.ref; this.pullT = null; this.pullFrames = 0; this.pullTook = false; }
      // Bild vor dem Besuch mit allen bekannten Pfeilen: Wird die Entnahme zu früh erkannt (erst ein Teil gezogen), gälte ein
      // noch steckender Pfeil sonst als verändert und würde übernommen (Messreihe 3401, enge Gruppe)
      else if (this.dartsOnBoard > 0 || this.awaitingTakeout) this.pullPre = this.ref;
      // nur Bilder dieses Besuchs zählen (seit der letzten Ruhe): Der Einschlag eines Pfeils, der einen steckenden anstößt,
      // kann wie eine Entnahme aussehen; mit alten Bildern früherer Besuche würde der neue Pfeil dann übernommen (Reihe 3501)
      if (this.calmSeen) { this.pullFrames = 0; this.calmSeen = false; }
      this.pullFrames++;
      // ruhiges Bild nach dem Besuch schon gemerkt: nur eine Hand (mehrere Bilder in Folge) verwirft es, nicht das kurze
      // Wackeln beim Einschlag eines neuen Pfeils (sonst wäre der neue Pfeil im neu gemerkten Bild und würde übernommen)
      if (this.pullT && this.bigRun >= o.pulledHandRun) this.pullT = null;
      this.sinceBig = 0;
    } else {
      this.sinceBig = (this.sinceBig || 0) + 1;
      if (motion <= this.opts.motionFraction || shake) this.bigRun = 0;
    }
    if (this.pullT) this.pullAge++;
    // Nach dem Herausziehen nicht warten, bis das Stativ ganz ruhig steht: schon nach zwei halbwegs ruhigen
    // Bildern prüfen, ob die Pfeile weg sind
    if (this.bigMotion && this.emptyRef && (this.awaitingTakeout || this.dartsOnBoard > 0)) {
      this.calm = motion < 0.012 ? this.calm + 1 : 0;
      if (this.calm >= 2 && (this.calm - 2) % 4 === 0) {
        const raw = data.slice(), soft = softImage(raw, this.w, this.h), E = this.alignTo(soft, this.emptyRef);
        const took = this.checkTakeout(soft, raw, E, true);
        if (took) { this.calm = 0; this.stable = 0; this.hadMotion = true; this.lastEval = null; this.throwRun = false; return [took.event]; }
      }
      // … oder schon, während die Hand noch zurückgeht: an allen Pfeilstellen ist wieder die leere Scheibe zu sehen
      // (seit v68 nicht bei einer Aufnahme mit weniger als 3 Darts: Dort könnte ein bisher nicht gesehener Pfeil frei
      // werden, das zeigt erst ein ruhiges Bild, siehe hiddenLeft)
      if (this.calm < 2 && this.dartMem.length && !this.revealLeftDue() && this.vanishedNow(data)) {
        if (++this.goneFrames >= 1) {
          const soft = softImage(data.slice(), this.w, this.h), E = this.alignTo(soft, this.emptyRef);
          if (E.ok && this.matchShare(soft, E.img) > 0.7 && this.allGone(soft, E, 0.85)) {
            this.pullTook = true; this.pullT = null; // seit v53, für absorbPulled: ruhiges Bild nach der Entnahme neu merken
            this.keepBeforePull(); this.keepOld(); this.backToEmpty(); this.dartsOnBoard = 0; this.awaitingTakeout = false; this.regions = []; this.clearOcc();
            this.roundDarts = 0; this.emptyVisits++; this.visitStart = null;
            this.lastRefBefore = null; this.status = 'bereit'; this.round++; this.bigMotion = false;
            this.calm = 0; this.goneFrames = 0; this.stable = 0; this.hadMotion = true; this.lastEval = null;
            this.needClear = 2; // die Hand kann noch im Bild sein: neue Pfeile erst nach Bestätigung durch ein zweites Bild
            this.throwRun = false;
            return [{ type: 'takeout', round: this.round, early: true }];
          }
          this.goneFrames = -2;
        }
      } else this.goneFrames = 0;
    } else { this.calm = 0; this.goneFrames = 0; }
    if (motion > this.opts.motionFraction && !shake) {
      this.stable = 0; this.hadMotion = true; this.softAt = 0; this.softLast = -1;
      if (this.status !== 'warte auf Entfernen') this.status = 'Bewegung';
      return [];
    }
    this.stable++;
    // seit v73: leiser Einschlag (Pfeil am Rand, unter der Bewegungsschwelle, oder wie Wackeln) – gemerkt, bis das Bild danach
    // stableFrames Bilder lang ruhig war. softFrom: Beginn der Unruhe; sie endet erst, wenn es so lange ruhig ist, nicht schon mit
    // einer Auswertung (sonst käme die regelmäßige Prüfung bei Dauerwackeln nur halb so oft)
    if (so.softHit && motion >= so.softHit) {
      if (this.softLast < 0 || this.softLast > this.stable || this.stable - this.softLast > so.stableFrames) this.softFrom = this.stable;
      this.softLast = this.stable; this.softAt = this.stable + so.stableFrames;
      // seit v76: Das kann ein Wurf sein. Das ruhige Bild davor (calmBefore) bleibt ab hier stehen, sonst enthielte es den Pfeil
      if (so.recolorDartConf > 0) this.softSeen = true;
    }
    // seit v67: letztes ruhiges Bild seit der letzten Auswertung, vor jeder Bewegung (für recolor; aus Bildern vor diesem)
    const calmUse = this.calmBefore;
    if (!this.hadMotion && !this.checkNow && !this.softSeen) this.calmBefore = { img: this.prev, round: this.round, darts: this.dartsOnBoard };
    if (this.stable < this.opts.stableFrames) return [];
    this.calmSeen = true; // seit v53: Besuch an der Scheibe zu Ende (die nächste große Bewegung beginnt einen neuen)
    // seit v53: erstes ruhiges Bild nach einem Besuch an der Scheibe (keine Pfeile bekannt) merken, unabhängig davon, was die
    // Auswertung findet: Ein danach geworfener Pfeil ist darin nicht zu sehen (absorbPulled übernimmt ihn dann nicht)
    if (this.pullPre && !this.pullT && !this.dartsOnBoard && !this.awaitingTakeout && this.sinceBig <= this.opts.pulledWindow) { this.pullT = softImage(data.slice(), this.w, this.h); this.pullAge = 0; }
    // seit v77: Die Kamera hat sich nach dem Ziehen beruhigt? Dann das Leerbild erneuern, solange die Scheibe leer ist
    if (!this.hadMotion && !this.checkNow && this.stable % so.calmEvery === 0 && this.freshenEmpty(data, motion)) return [{ type: 'empty-fresh' }];
    // nach Bewegung sofort auswerten, sonst nur, wenn sich seit der letzten Auswertung etwas geändert hat und bleibt
    if (!this.hadMotion && !this.checkNow) {
      const every = this.stable % so.calmEvery === 0, soft = this.softAt > 0 && this.stable === this.softAt;
      const look = so.softHit > 0 && so.lookEvery > 0 && !!this.lastEval && this.stable % so.lookEvery === 0;
      if (soft) this.softAt = 0;
      // kurz nach einem leisen Einschlag nicht nachsehen: Der Pfeil kann noch schwingen (seit v73)
      else if (this.softPending || (!every && !look && this.stable !== this.stayAt)) return [];
      // beim Warten auf das Entfernen auch ohne neue Bewegung nachsehen (alle paar Sekunden)
      if (this.awaitingTakeout && this.stable % 24 === 0) this.lastEval = null;
      if (this.lastEval) {
        const m = this.motionFraction(data, this.lastEval);
        if (m < 0.0003) { if (so.softHit) this.stayImg = null; if (!this.softPending) this.softSeen = false; return []; } // nichts Neues
        const shaky = !!so.shakeDense && m < so.shakeMax && this.motionDense <= so.shakeDense; // seit v66: nur verteilt (Wackeln)
        if (shaky && !so.shakeStay) return [];
        // Wackeln vergeht, ein Pfeil bleibt (seit v72, denn ein dünner Pfeil kann genauso aussehen): nach stableFrames Bildern noch
        // einmal nachsehen und auswerten, wenn sich das Bild bis dahin nicht mehr verändert hat. Seit v73 gilt das für jede
        // Veränderung, die ohne Einschlag auffällt, sonst wird ein Pfeil im Flug ausgewertet. Nur eine dichte Veränderung, die
        // schon beim vorigen Nachsehen da war, zählt alle calmEvery Bilder auch dann, wenn das Bild nie ruhig wird (Pfeil beim
        // Wackeln). Nach einem leisen Einschlag war es schon so lange ruhig
        if (!soft && (shaky || so.softHit)) {
          const last = this.stayImg, due = !!last && this.stable >= this.stayAt;
          if (!(due && this.motionFraction(data, last) <= so.shakeStay) && !(last && every && !shaky)) {
            if (!last || due) { if (!last) this.stayFrom = this.stable; this.stayImg = data.slice(); this.stayAt = this.stable + so.stableFrames; }
            return [];
          }
        }
        if (shaky) this.note('Veränderung bleibt, kein Wackeln');
        if (so.softHit) this.note(soft ? 'leiser Einschlag' : 'Veränderung ohne Einschlag');
      }
    }
    this.hadMotion = false; this.checkNow = false; this.stayImg = null; this.stayAt = 0; this.softAt = 0;
    this.lastEval = data.slice();
    // für recolor: seit der letzten Auswertung geworfen? letztes ruhiges Bild davor (ohne diese Angaben: wie nach einem Wurf)
    this.evalCtx = { throwRun: this.throwRun, calm: calmUse, soft: this.softSeen };
    const ev = this.evaluate(data);
    this.evalCtx = null; this.throwRun = false; this.calmBefore = null; this.softSeen = false;
    if (!ev.length) this.note('ausgewertet: nichts Neues');
    return ev;
  }

  /**
   * Anteil bewegter Bildpunkte auf der Scheibe. Ein leicht wackelndes Stativ verschiebt nur Kanten:
   * Werte, die in der direkten Nachbarschaft des Vorbilds vorkommen, zählen nicht als Bewegung.
   */
  motionFraction(a, b, off = 0) {
    const { boardIdx, w, cellOf, cellHit } = this;
    const s = w * 4;
    let changed = 0;
    if (cellHit) cellHit.fill(0);
    for (let k = 0; k < boardIdx.length; k++) {
      const i = boardIdx[k] * 4, j = i + off * 4;
      if (Math.abs(a[i] - b[j]) + Math.abs(a[i + 1] - b[j + 1]) + Math.abs(a[i + 2] - b[j + 2]) < 84) continue;
      let inside = true;
      for (let c = 0; c < 3 && inside; c++) {
        const v = a[i + c];
        let lo = 255, hi = 0;
        for (let dy = -s; dy <= s; dy += s) for (let dx = -4; dx <= 4; dx += 4) { const q = b[j + c + dx + dy]; if (q < lo) lo = q; if (q > hi) hi = q; }
        if (v < lo - 14 || v > hi + 14) inside = false;
      }
      if (!inside) { changed++; if (cellHit) cellHit[cellOf[k]]++; }
    }
    // seit v66: Anteil der Scheibe in dichten Zellen (zusammenhängende Veränderung), für die Unterscheidung von Wackeln
    this.motionDense = 0;
    if (cellHit && changed) {
      const { cellN } = this, q = this.opts.shakeCellShare || 0.3;
      let dense = 0;
      for (let c = 0; c < cellHit.length; c++) { const v = cellHit[c]; if (v >= 4 && v >= q * cellN[c]) dense += v; }
      this.motionDense = dense / boardIdx.length;
    }
    return boardIdx.length ? changed / boardIdx.length : 0;
  }

  /** Schnelle Schätzung einer Verschiebung bis ±3 px zwischen zwei aufeinanderfolgenden Bildern (Grünkanal) */
  quickShift(a, b) {
    const { boardIdx, w } = this;
    const step = Math.max(1, Math.floor(boardIdx.length / 1500));
    let best = null, sad0 = 0;
    for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
      const o = (dy * w + dx) * 4;
      let sad = 0;
      for (let k = 0; k < boardIdx.length; k += step) { const i = boardIdx[k] * 4 + 1; sad += Math.min(60, Math.abs(a[i] - b[i + o])); }
      if (!dx && !dy) sad0 = sad;
      if (!best || sad < best.sad) best = { dx, dy, sad };
    }
    return (best.dx || best.dy) && best.sad < 0.8 * sad0 ? best : null;
  }

  /** Wertet den zuletzt erkannten Pfeil im aktuellen Bild erneut aus (Referenz = Bild davor) */
  redetectLast(img) {
    if (!img || !this.lastRefBefore || (this.awaitingTakeout && this.dartsOnBoard === 0)) return null;
    const data = softImage(img.data, this.w, this.h);
    const A = this.alignTo(data, this.lastRefBefore);
    this.setFrameTransform(data);
    this.pair = { cur: data, ref: this.lastRefBefore, T: A.T, raw: null };
    const count = this.buildMask(data, A.img);
    if (count < this.opts.minDartFraction * this.roi.length) return null;
    const own = this.regions.pop();
    const ownSeg = this.segs.pop();
    const ownPx = this.lastPixels;
    this.markOcc(ownPx, -1); // eigener Pfeil verdeckt sich nicht selbst
    const det = this.analyse(1)[0] || null;
    if (ownPx) { this.markOcc(ownPx, 1); }
    if (own) this.regions.push(own);
    if (ownSeg) this.segs.push(det ? { tip: det.tipPx, far: det.far, conf: det.conf } : ownSeg);
    if (det) delete det.pixelList;
    return det;
  }

  /**
   * Schätzt eine kleine globale Verschiebung (Wackeln) zwischen Bild a und Referenz b (ganze Pixel,
   * Startwert für die Feinausrichtung): a[p] ≈ b[p + (dx, dy)].
   */
  estimateShift(a, b) {
    const { roi, w } = this;
    const step = Math.max(1, Math.floor(roi.length / 5000));
    const la = luminance(a), lb = luminance(b);
    let bestSad = Infinity, sad0 = 0, bdx = 0, bdy = 0;
    for (let dy = -MAX_SHIFT; dy <= MAX_SHIFT; dy++) {
      for (let dx = -MAX_SHIFT; dx <= MAX_SHIFT; dx++) {
        const o = dy * w + dx;
        let sad = 0;
        for (let k = 0; k < roi.length; k += step) sad += Math.min(40, Math.abs(la[roi[k]] - lb[roi[k] + o]));
        if (!dx && !dy) sad0 = sad;
        if (sad < bestSad) { bestSad = sad; bdx = dx; bdy = dy; }
      }
    }
    if (bestSad > sad0 * 0.95) return { dx: 0, dy: 0 };
    return { dx: bdx, dy: bdy };
  }

  /** Sieht das Bild wie die leere Scheibe aus? (für „Referenz neu“) */
  seemsEmpty(img) {
    if (!this.emptyRef || !img || img.width !== this.w || img.height !== this.h) return true;
    const data = softImage(img.data.slice(), this.w, this.h), E = this.alignTo(data, this.emptyRef);
    const M = this.matchSharpness(data, E.img);
    this.buildMask(M.a, M.b);
    return this.looksEmpty();
  }

  /** Scheibe leer und frei (keine Pfeile, niemand davor)? Für Kamerakontrolle und Nachführung. */
  isClear(img) {
    if (!this.emptyRef || this.dartsOnBoard > 0 || this.awaitingTakeout || this.status !== 'bereit') return false;
    if (!img || img.width !== this.w || img.height !== this.h) return false;
    const data = softImage(img.data, this.w, this.h);
    if (this.motionFraction(data, this.emptyRef) > 0.004) return false; // schnelle Vorprüfung
    const E = this.alignTo(data, this.emptyRef);
    const M = this.matchSharpness(data, E.img);
    this.buildMask(M.a, M.b);
    return this.looksEmpty();
  }

  /** Keine zusammenhängende Veränderung in Pfeilgröße (nach buildMask) */
  looksEmpty() {
    const minPx = this.opts.minDartFraction * this.roi.length;
    // reine Lichtänderungen (seit v60) sind kein Pfeil: der größte Fleck, der keine ist, entscheidet
    const big = this.components().find((c) => c.px.length < 0.45 * minPx || !this.lightOnlyPart(c.px));
    return !big || big.px.length < 0.45 * minPx;
  }

  /** Lage des aktuellen Bilds gegenüber der Kalibrierung (für die Umrechnung auf die Scheibe) */
  setFrameTransform(data, E = null) {
    const e = E || this.alignTo(data, this.emptyRef);
    this.Tcur = e.ok ? e.T : null;
  }

  /** Bildpunkt im aktuellen Bild → Bildpunkt zum Zeitpunkt der Kalibrierung */
  toCalib(x, y) {
    let p = { x, y };
    if (this.Tcur) p = applyT(this.Tcur, p.x, p.y);
    if (this.T0) p = applyT(this.T0, p.x, p.y);
    return p;
  }

  /**
   * Sind alle Pfeile heraus? fast = schon während die Kamera noch leicht nachschwingt (dann strenger).
   * Liefert { event, done } oder null; done = die Scheibe ist leer, nichts weiter auszuwerten.
   */
  checkTakeout(data, raw, E, fast = false) {
    if (!(this.dartsOnBoard > 0 || this.awaitingTakeout)) return null;
    // Sehen die Stellen aller bekannten Pfeile wieder aus wie vor ihrem Treffer? (unabhängig davon, ob sich
    // Schärfe oder Licht seit dem Bild der leeren Scheibe geändert haben)
    let gone = this.allGone(data, E);
    const maybe = gone || this.vanished(data, E.img);
    let frac = 0;
    if (maybe) { const m = this.matchSharpness(data, E.img); frac = this.buildMask(m.a, m.b, null) / this.roi.length; }
    const empty = maybe && this.looksEmpty();
    // Bild passt insgesamt nicht (verwackelt, Hand im Bild): dann gilt auch „weg“ nicht
    if (fast && frac > 0.04) gone = false;
    // keine bekannten Pfeile (von Hand eingetragen) und es war jemand an der Scheibe: als Entnahme werten
    const manual = !fast && this.awaitingTakeout && !this.dartMem.length && this.bigMotion && frac < 0.02;
    if (!empty && !gone && !manual) return null;
    // seit v68: Aufnahme mit weniger als 3 Darts, alle bekannten Pfeile weg, aber es steckt noch etwas: erst in einem ruhigen
    // Bild nachsehen, ob ein bisher nicht gesehener Pfeil frei geworden ist (hiddenLeft). Liefert dann { events }.
    if (!empty && !manual && this.revealLeftDue()) {
      if (fast) return null;
      const late = this.hiddenLeft(data, raw, E);
      if (late) return { events: late };
    }
    const done = empty || manual;
    this.keepBeforePull();
    if (done) { this.takeFine(); this.setEmpty(data); this.ref = data; this.refRaw = raw; this.refFine = this.curFine; this.clearPull(); } else { this.pullTook = true; this.pullT = null; this.keepOld(); this.backToEmpty(); }
    this.roundDarts = 0; this.emptyVisits++; this.visitStart = null;
    this.dartsOnBoard = 0; this.awaitingTakeout = false; this.regions = []; this.clearOcc();
    this.lastRefBefore = null;
    this.status = 'bereit';
    this.round++; this.bigMotion = false;
    return { event: { type: 'takeout', round: this.round }, done };
  }

  /** Übliches Rauschen der Kamera (seit v67): Median der letzten Auswertungen, null solange es weniger als zwei gibt. */
  camNoise() {
    const h = this.noiseHist || [];
    if (h.length < 2) return null;
    const s = [...h].sort((a, b) => a - b);
    return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  }

  /** Rauschpegel dieser Auswertung merken: gegen ein Pfeilbild immer, gegen das Leerbild nur unter recolorNoise. */
  pushNoise(refEmpty) {
    const n = this.evalNoise, lim = this.opts.recolorNoise || Infinity;
    if (!Number.isFinite(n) || (refEmpty && !(n < lim))) return;
    (this.noiseHist || (this.noiseHist = [])).push(n);
    if (this.noiseHist.length > 5) this.noiseHist.shift();
  }

  /**
   * Neues Leerbild nach einer Farbänderung der Kamera (seit v67). Wurde seit der letzten Auswertung nicht geworfen (keine
   * Bewegung in Wurfgröße: nur Hand, Person, Kamera oder gar keine), ist dieses Bild das neue Leerbild ('leer'). Sonst das letzte
   * ruhige Bild vor dem Wurf, wenn es schon die neue Farbe hat ('davor'; ohne feines Bild, das gibt es dazu nicht). Sonst null
   * bzw. 'zurueck' (nichts übernommen, aber die Maske verglich das Bild davor).
   * Nur wenn das Bild gegen das Leerbild mindestens recolorNoise und recolorRatio-mal so stark rauscht wie sonst (camNoise).
   * Angaben aus der Bildschleife (evalCtx); wird evaluate direkt aufgerufen (Prüfseiten, Abspieltest ohne Ablauf), gilt
   * „geworfen, kein ruhiges Bild davor“, also wie bis v66.
   */
  recolor(data, raw) {
    const n = this.noiseFine, o = this.opts, ctx = this.evalCtx || { throwRun: true, calm: null };
    const leer = () => {
      this.takeFine(); this.setEmpty(data); this.ref = data; this.refRaw = raw; this.refFine = this.curFine;
      this.status = 'bereit'; this.needClear = 0; // wie „nichts Neues“: Scheibe frei, neue Pfeile sofort zählen
      this.note(`Kamerabild verändert (Rauschen ${n.toFixed(2)}), neues Leerbild`);
      return 'leer';
    };
    // Ohne Bewegung in Wurfgröße (seit v76): Steckt trotzdem ein Pfeil im Bild (Einschlag unter der Bewegungsschwelle), darf es
    // nicht das Leerbild werden. Ein leiser Einschlag gilt als Wurf, wenn das Bild davor schon die neue Farbe hat
    const still = !ctx.throwRun, dartHere = () => o.recolorDartConf > 0 && this.analyse(1).some((d) => d.conf >= o.recolorDartConf);
    if (still && !ctx.soft) return dartHere() ? null : leer();
    const c = ctx.calm;
    if (!c || c.round !== this.round || c.darts !== 0) return still && !dartHere() ? leer() : null;
    const cs = softImage(c.img, this.w, this.h), A = this.alignTo(data, cs), M = this.matchSharpness(data, A.img);
    this.buildMask(M.a, M.b, null);
    const n2 = this.noiseFine;
    if (!(n2 < Math.min(o.recolorNoise, 0.5 * n))) {
      if (!still) return 'zurueck'; // Maske neu bilden (sie gilt jetzt für das Bild davor)
      return 'pruefen'; // leiser Einschlag, aber das Bild davor hat die alte Farbe: Maske neu bilden, dann nach einem Pfeil sehen
    }
    this.curFine = null; this.setEmpty(cs); this.ref = cs; this.refRaw = c.img; this.refFine = null;
    this.note(`Kamerabild verändert (Rauschen ${n.toFixed(2)}, vor dem Wurf ${n2.toFixed(2)}), Leerbild von davor`);
    return 'davor';
  }

  /**
   * Farbversatz eines Bildes gegen das Leerbild (seit v77): größte mittlere Abweichung eines Farbkanals auf dunklen, hellen, roten
   * und grünen Feldern, in Stufen 0–255. Gemittelt über einige Tausend Bildpunkte, das Bildrauschen fällt damit heraus.
   */
  emptyShift(data) {
    const E = rawOf.get(this.emptyRef) || this.emptyRef, { roi } = this, sum = new Float64Array(16);
    for (let k = 0; k < roi.length; k += 7) {
      const p = roi[k] * 4, r = E[p], g = E[p + 1], b = E[p + 2], dr = data[p] - r, dg = data[p + 1] - g, db = data[p + 2] - b;
      if (Math.abs(dr) > 40 || Math.abs(dg) > 40 || Math.abs(db) > 40) continue; // Kante, Pfeil oder Hand
      const c = r - g > 70 ? 0 : g - r > 70 ? 1 : Math.max(r, g, b) < 90 ? 2 : Math.min(r, g, b) > 150 ? 3 : -1;
      if (c < 0) continue;
      sum[c * 4] += dr; sum[c * 4 + 1] += dg; sum[c * 4 + 2] += db; sum[c * 4 + 3]++;
    }
    let max = 0;
    for (let c = 0; c < 4; c++) if (sum[c * 4 + 3] >= 100) for (let k = 0; k < 3; k++) max = Math.max(max, Math.abs(sum[c * 4 + k]) / sum[c * 4 + 3]);
    return max;
  }

  /**
   * Leerbild erneuern, wenn sich nur die Farben der Kamera beruhigt haben (seit v77). Nur bei leerer, ruhiger Scheibe ohne jede
   * Bewegung seit der letzten Auswertung, und nur, wenn gegen das alte Leerbild nichts Neues zu sehen ist; sonst bleibt alles, wie
   * es war, und die normale Auswertung entscheidet. Liefert true, wenn erneuert wurde.
   */
  freshenEmpty(data, motion) {
    const o = this.opts;
    if (!(o.emptyFresh > 0) || !this.emptyRef || this.ref !== this.emptyRef || this.dartsOnBoard || this.roundDarts || this.awaitingTakeout) return false;
    if (!this.lastEval || this.throwRun || this.softSeen || this.softPending || this.stayImg || this.needClear || motion >= (o.softHit || 0.0003)) return false;
    if (!this.fresh || this.fresh.round !== this.round) this.fresh = { round: this.round, n: 0 };
    if (this.fresh.n >= o.emptyFreshMax) return false;
    const d = this.emptyShift(data);
    if (d < o.emptyFresh) return false;
    // Hat sich seit der letzten Auswertung etwas deutlich verändert (Pfeil, auch leise eingeschlagen), entscheidet die Auswertung.
    // Eine Kamera, die sich beruhigt, verändert jeden Bildpunkt nur um wenige Stufen und zählt hier nicht.
    if (this.motionFraction(data, this.lastEval) >= 0.0003) return false;
    const raw = data.slice(), soft = softImage(raw, this.w, this.h), E = this.alignTo(soft, this.emptyRef);
    if (!E.ok) return false;
    this.setFrameTransform(soft, E);
    this.pair = { cur: soft, ref: this.emptyRef, T: E.T, raw: null };
    const M = this.matchSharpness(soft, E.img);
    if (M.changed) this.pair.raw = { cur: M.a, ref: M.b };
    const frac = this.buildMask(M.a, M.b, null) / this.roi.length;
    if (frac > o.maxDartFraction) return false;
    // Weicht die Farbe stark ab, bleiben Reste an den Kanten (wie bei recolor): Dann entscheidet, ob darin ein Pfeil zu erkennen ist
    if (frac >= o.minDartFraction && !this.looksEmpty() && (!(o.recolorNoise > 0) || this.noiseFine < o.recolorNoise || this.analyse(1).some((x) => x.conf >= o.recolorDartConf))) return false;
    this.fresh.n++;
    this.takeFine(); this.setEmpty(soft); this.ref = soft; this.refRaw = raw; this.refFine = this.curFine;
    this.lastEval = data.slice(); this.calmBefore = null;
    this.note(`Kamera ruhig (Farbversatz ${d.toFixed(1)}), Leerbild erneuert`);
    return true;
  }

  /**
   * Nach einer Entnahme wieder gegen das Leerbild vergleichen. refRaw (ungeglättet) gehört dazu: Bis v62 blieb dort das
   * letzte Bild mit den alten Pfeilen stehen. Für die Erkennung ohne Folgen, aber der Export bekam es als Startbild, wenn bis
   * zum nächsten Pfeil keine Auswertung mehr dazwischenkam (6 von rund 420 Aufnahmen), und der Abspieltest rechnete damit.
   */
  backToEmpty() { this.ref = this.emptyRef; this.refRaw = rawOf.get(this.emptyRef) || this.emptyRef; this.refFine = this.emptyFine; }

  /**
   * Bilder mit den alten Pfeilen merken (für leftOver): letzter Stand vor dem Ziehen und letztes ruhiges Bild beim Warten
   * darauf. Seit v68 (ghostGuard) auch das Bild vor dem ersten Pfeil der Aufnahme: Die beiden anderen können die Stelle
   * verdecken (Export v67, 6pqs3 → obiv6). Übrig gebliebene Flecken der letzten Entnahme werden zu leftPrev.
   */
  keepOld() {
    const g = this.opts.ghostGuard;
    this.oldRefs = this.opts.leftOver ? [this.waitRef, this.ref, g ? this.visitStart : null].filter((x) => x && x !== this.emptyRef) : null;
    this.waitRef = null; this.waitRaw = null;
    this.leftPrev = g ? this.leftSel : null; this.leftSel = null;
  }

  /** Jetzt hiddenLeft versuchen statt die Entnahme gleich zu werten? (seit v68) */
  revealLeftDue() {
    return !!(this.opts.revealLeft && !this.awaitingTakeout && this.dartMem.length && (this.roundDarts || 0) < 3 && this.emptyVisits >= 1 && this.visitStart);
  }

  /**
   * Pfeil wird beim Ziehen frei (seit v68). Echter Fall (Export v67, 95okd → nxnwn): T5 und S20 erkannt, der dritte Pfeil
   * (in der 1, am Draht zur 20) wurde nie ausgewertet, im Ablauf steht nach Dart 2 nichts bis zum Ziehen. Der Nutzer zog die
   * zwei vorderen, damit er gesehen wird. Bis v67 galt das als Entnahme: Der dritte zählte als Abpraller (0) und kam 0,6 s
   * später über absorbPulled ins Leerbild. Als er gezogen war, blieb dort ein Geist, der Minuten später die Entnahme
   * blockierte. Jetzt: Sind alle bekannten Pfeile gezogen, die Aufnahme hat weniger als 3 Darts, und es steckt noch ein klar
   * pfeilförmiger Fleck (wie checkReveal bei ganz verdeckten Pfeilen), der vor dem ersten Pfeil der Aufnahme nicht da war,
   * zählt er als fehlender Dart dieser Aufnahme. Liefert die Ereignisse oder null (dann gilt die Entnahme wie bisher).
   * Aufrufer prüft revealLeftDue (nicht nach dem ersten Besuch seit einem ungeprüften Leerbild: Dort sähe ein gezogener
   * Pfeil aus dem Leerbild genauso aus, das übernimmt absorbPulled).
   */
  hiddenLeft(data, raw, E) {
    if (!E.ok) return null;
    const VS = this.alignTo(data, this.visitStart);
    if (!VS.ok) return null;
    const M = this.matchSharpness(data, E.img);
    const count = this.buildMask(M.a, M.b, null), roiN = this.roi.length;
    if (count < this.opts.minDartFraction * roiN || count > this.opts.maxDartFraction * roiN) return null;
    const saved = { occ: this.occ && this.occ.slice(), segs: this.segs, dartPx: this.dartPx, dartMem: this.dartMem, regions: this.regions, n: this.dartsOnBoard, lastPixels: this.lastPixels, pair: this.pair };
    this.occ = this.occ && new Uint8Array(this.occ.length); this.segs = []; this.dartPx = []; this.dartMem = []; this.dartsOnBoard = 0; this.regions = [];
    this.setFrameTransform(data, E);
    this.pair = { cur: data, ref: this.emptyRef, T: E.T, raw: M.changed ? { cur: M.a, ref: M.b } : null };
    const missing = 3 - (this.roundDarts || 0);
    let dets;
    this.revealing = true;
    try { dets = this.analyse(missing); } finally { this.revealing = false; }
    // seit v70: Liegt die Spitze eines gefundenen Pfeils an der eines gerade „weg“ gemeldeten Pfeils dieser Aufnahme, ist es
    // derselbe Pfeil, nur angestoßen (Export v69, x4sl2: Ein Abpraller stieß den T20 an, die Spitze blieb, der Flight stand
    // danach flacher, seine alte Stelle sah wieder leer aus). Dann ist nichts gezogen: Erinnerung erneuern, keine Entnahme.
    // Nur, wenn seit dem letzten gezählten Pfeil keine Hand vor der Scheibe war (x4sl2: Bewegung bis 1,5 %): Nach echtem Ziehen
    // (ipwdn: bis 29,7 %) kann ein frei gewordener Pfeil dicht neben einem gezogenen stecken, der zählt wie bisher.
    const kPx = this.handSinceDart ? 0 : (this.opts.knockTipMm || 0) * (this.pxPerMm || 0), knocked = new Map();
    if (kPx) for (const det of dets) {
      // nur, was klar wie ein Pfeil aussieht und stillsteht (sonst bliebe z. B. ein Rest nach dem Ziehen als „Pfeil“ stecken)
      if (det.conf < 0.3 || det.axis.elong < 2.5 || (this.prevFrame && !this.settled(det.pixelList))) continue;
      let best = -1, bd = kPx;
      saved.segs.forEach((s, k) => {
        if (!s || !s.tip || !saved.dartMem[k] || [...knocked.values()].includes(k)) return;
        const d = Math.hypot(det.tipPx.x - s.tip.x, det.tipPx.y - s.tip.y);
        if (d <= bd) { bd = d; best = k; }
      });
      if (best >= 0) knocked.set(det, best);
    }
    // klar ein Pfeil, steht still (keine Hand mehr) und war vor dem ersten Pfeil der Aufnahme nicht da
    const fresh = dets.filter((d) => !knocked.has(d) && d.conf >= 0.3 && d.axis.elong >= 2.5 && (!this.prevFrame || this.settled(d.pixelList)) &&
      this.differShare(data, VS.img, d.pixelList) >= this.opts.pulledChanged).slice(0, missing);
    if (!fresh.length && !knocked.size) {
      Object.assign(this, { occ: saved.occ, segs: saved.segs, dartPx: saved.dartPx, dartMem: saved.dartMem, regions: saved.regions, dartsOnBoard: saved.n, lastPixels: saved.lastPixels, pair: saved.pair });
      return null;
    }
    if (knocked.size) {
      // die bekannten Pfeile bleiben, die angestoßenen so, wie sie jetzt stecken (gegen die leere Scheibe gemerkt)
      Object.assign(this, { occ: saved.occ, segs: saved.segs.slice(), dartPx: saved.dartPx.slice(), dartMem: saved.dartMem.slice(), regions: saved.regions, lastPixels: saved.lastPixels });
      for (const [det, k] of knocked) {
        const m = saved.dartMem[k];
        this.markOcc(this.dartPx[k], -1); this.markOcc(det.pixelList);
        this.segs[k] = { tip: det.tipPx, far: det.far, conf: det.conf }; this.dartPx[k] = det.pixelList;
        if (this.regions.length === this.dartMem.length) { this.regions = this.regions.slice(); this.regions[k] = det.bbox; }
        this.dartMem[k] = Object.assign(this.remember(det.pixelList, m.conf, E.T), { id: m.id, open: m.open, model: m.model, moved: true });
      }
      this.note(`Pfeil angestoßen, nicht gezogen (${knocked.size})`);
    }
    // feines Bild und Spitzenmodell wie bei einem neuen Pfeil, gegen die leere Scheibe
    this.takeFine();
    const rf = this.refFine; this.refFine = this.emptyFine;
    for (const det of fresh) { this.refineFine(det); this.tipNetCheck(det, { newDart: true }); this.wireFree(det); }
    this.refFine = rf;
    const events = [];
    for (const det of fresh) {
      const id = this.dartId = (this.dartId || 0) + 1;
      this.regions.push(det.bbox); this.segs.push({ tip: det.tipPx, far: det.far, conf: det.conf }); this.dartPx.push(det.pixelList);
      this.dartMem.push(Object.assign(this.remember(det.pixelList, det.conf, E.T), { id, model: !!(det.model && det.model.used) }));
      this.markOcc(det.pixelList);
      this.roundDarts = (this.roundDarts || 0) + 1;
      const { pixelList, ...rest } = det;
      // neben einem angestoßenen Pfeil (seit v70): ein gewöhnlicher neuer Pfeil dieser Aufnahme, nichts wurde gezogen
      if (!knocked.size) rest.reasons = ['erst nach dem Ziehen der anderen Pfeile frei', ...rest.reasons];
      events.push({ type: 'dart', ...rest, id, late: !knocked.size, noise: this.noiseFine });
      this.handSinceDart = false;
    }
    this.dartsOnBoard = this.dartMem.length;
    // Bild vor dem letzten Pfeil: für frei gewordene die leere Scheibe; nur angestoßen (seit v70): bleibt, wie es war
    if (fresh.length) { this.lastRefBefore = this.emptyRef; this.lastRawBefore = rawOf.get(this.emptyRef) || this.emptyRef; this.lastFineBefore = this.emptyFine; }
    this.ref = data; this.refRaw = raw; this.refFine = this.curFine;
    this.bigMotion = false; this.status = 'bereit';
    return events;
  }

  /**
   * Letztes ruhiges Bild mit den Pfeilen vor der Entnahme (für den Export, seit v65): beim Warten aufs Ziehen das letzte
   * Wartebild, sonst die Referenz (enthält auch, was als „Veränderung ohne Pfeil“ übernommen wurde). Ungeglättet; null, wenn
   * die Referenz schon das Leerbild ist. Die Erkennung selbst braucht es nicht.
   */
  keepBeforePull() {
    const raw = this.waitRef && this.waitRaw ? this.waitRaw : this.ref && this.ref !== this.emptyRef ? this.refRaw || this.ref : null;
    this.lastBeforePull = raw ? { data: raw, at: Date.now() } : null;
  }

  /** Pfeil als „offen“ markieren: unsicher, wird nachgewertet, sobald ihn verdeckende Pfeile gezogen sind */
  setOpen(id, open = true) {
    const m = this.dartMem.find((q) => q.id === id);
    if (m) m.open = open;
  }

  /** Je bekanntem Pfeil: Anteil seiner Stellen, an denen wieder das Bild von vor ihm zu sehen ist (null = nicht messbar) */
  goneShares(data, E) {
    return this.dartMem.map((m) => {
      const mid = m.px[m.px.length >> 1], cx = mid % this.w, cy = (mid / this.w) | 0, p0 = applyT(m.T, cx, cy), p1 = applyT(E.T, cx, cy);
      const off = (Math.round(p0.y - p1.y) * this.w + Math.round(p0.x - p1.x)) * 4;
      let back = 0, all = 0;
      for (let k = 0; k < m.px.length; k += 2) {
        const i = m.px[k] * 4 + off;
        if (i < 0 || i + 2 >= data.length) continue;
        let db = 0, da = 0, d = 0, de = 0;
        for (let c = 0; c < 3; c++) { const v = data[i + c], b = m.before[k * 3 + c], a = m.after[k * 3 + c]; db += Math.abs(v - b); da += Math.abs(v - a); d += Math.abs(a - b); de += Math.abs(v - E.img[i + c]); }
        if (d < 45) continue;
        all += d; if (Math.min(db, de) < 0.6 * da) back += d;
      }
      return all < 400 ? null : back / all;
    });
  }

  /**
   * Nachwertung: Ein Teil der Pfeile ist gezogen, ein offener (unsicherer) Pfeil steckt noch. Die verbliebenen Pfeile
   * werden gegen das Bild der leeren Scheibe neu ausgewertet – nichts verdeckt sie mehr. Liefert „reveal“-Ereignisse
   * für die offenen Pfeile (gleiche Kennung) oder null.
   */
  checkReveal(data, raw, E) {
    if (!E.ok || !this.dartMem.length) return null;
    const sh = this.goneShares(data, E);
    // (in einer engen Gruppe verrutschen die anderen Pfeile beim Ziehen etwas: gezogene Pfeile 0,6–0,9, verbliebene bis 0,4)
    const isGone = (i) => sh[i] != null && sh[i] > 0.6;
    const goneMem = this.dartMem.filter((m, i) => isGone(i));
    const keep = this.dartMem.filter((m, i) => !isGone(i));
    // nur wenn ein Teil gezogen ist und noch etwas steckt (alles weg: das ist die Entnahme)
    if (!goneMem.length || !keep.length) return null;
    // ist seit dem letzten Stand etwas Neues dazugekommen (ein geworfener Pfeil), geht es den normalen Weg: gezählt werden
    // nur Veränderungen, die nicht wieder wie die leere Scheibe aussehen
    // (beim Warten auf das Ziehen kommt nichts Neues dazu: dort ist ein frei gewordenes Stück eines verdeckten Pfeils gemeint)
    if (!this.awaitingTakeout && this.ref && this.ref !== this.emptyRef) {
      const A = this.alignTo(data, this.ref), M2 = this.matchSharpness(data, A.img);
      if (this.buildMask(M2.a, M2.b, E.img) > 0.5 * this.opts.minDartFraction * this.roi.length && !this.looksEmpty()) return null;
    }
    // ruhiges, freies Bild (keine Hand mehr davor): nur die verbliebenen Pfeile weichen von der leeren Scheibe ab
    const M = this.matchSharpness(data, E.img);
    const count = this.buildMask(M.a, M.b, null);
    if (count / this.roi.length > this.opts.maxDartFraction) return null;
    const saved = { occ: this.occ && this.occ.slice(), segs: this.segs, dartPx: this.dartPx, dartMem: this.dartMem, regions: this.regions, n: this.dartsOnBoard, lastPixels: this.lastPixels };
    this.occ = this.occ && new Uint8Array(this.occ.length); this.segs = []; this.dartPx = []; this.dartMem = []; this.dartsOnBoard = 0;
    this.setFrameTransform(data, E);
    this.pair = { cur: data, ref: this.emptyRef, T: E.T, raw: M.changed ? { cur: M.a, ref: M.b } : null };
    // bisher nicht erkannte Pfeile dieser Runde (ganz verdeckt) können jetzt frei sein
    const missing = Math.max(0, 3 - (this.roundDarts || 0));
    this.revealing = true;
    let dets;
    try { dets = this.analyse(Math.max(1, keep.length + missing)); } finally { this.revealing = false; }
    const restore = () => { this.occ = saved.occ; this.segs = saved.segs; this.dartPx = saved.dartPx; this.dartMem = saved.dartMem; this.regions = saved.regions; this.dartsOnBoard = saved.n; this.lastPixels = saved.lastPixels; };
    // Zuordnung: welcher neu gefundene Pfeil liegt auf den Stellen welches bekannten Pfeils?
    const overlap = (det, m) => { const s = new Set(det.pixelList); let n = 0; for (const p of m.px) if (s.has(p)) n++; return n / m.px.length; };
    const pairs = [];
    for (const det of dets) for (const m of keep) { const o = overlap(det, m); if (o > 0.15) pairs.push({ det, m, o }); }
    pairs.sort((a, b) => b.o - a.o);
    const used = new Set(), owner = new Map(), ov = new Map();
    for (const p of pairs) if (!used.has(p.det) && ![...owner.values()].includes(p.m)) { used.add(p.det); owner.set(p.det, p.m); ov.set(p.det, p.o); }
    // nicht zugeordnet: ein bisher ganz verdeckter Pfeil – nur wenn er klar wie ein Pfeil aussieht und nicht an der Stelle
    // eines gerade gezogenen Pfeils liegt
    const fresh = missing ? dets.filter((det) => !owner.has(det) && det.conf >= 0.3 && det.axis.elong >= 2.5 && !goneMem.some((m) => overlap(det, m) > 0.1)).slice(0, missing) : [];
    // beim Ziehen angestoßen und verrutscht: liegt noch teilweise auf seiner alten Stelle → bleibt derselbe Pfeil
    for (const det of dets) {
      if (owner.has(det) || fresh.includes(det)) continue;
      let best = null, bo = 0.1;
      for (const m of goneMem) { const o = overlap(det, m); if (o > bo && ![...owner.values()].includes(m)) { bo = o; best = m; } }
      if (best) { owner.set(det, best); ov.set(det, bo); best.moved = true; }
    }
    if (!owner.size && !fresh.length) { restore(); return null; }
    // feines Bild: gegen das feine Bild der leeren Scheibe nachmessen
    this.takeFine();
    const rf = this.refFine; this.refFine = this.emptyFine;
    // Spitzenmodell beim Ziehen nur für offene und neu gefundene Pfeile und für solche, deren Feld beim Wurf vom Modell
    // kam (andere gezählte werden nur bei sehr klarer freier Sicht korrigiert); dasselbe Ergebnis wird je Pfeil und Lage
    // gemerkt (die Nachwertung läuft in jedem ruhigen Bild)
    for (const det of dets) if (owner.has(det) || fresh.includes(det)) {
      this.refineFine(det);
      const m = owner.get(det);
      if (!m || m.open || m.model) this.tipNetCheck(det, { memo: m ? m.id : null });
      this.wireFree(det);
    }
    this.refFine = rf;
    // frei ist ein Pfeil erst, wenn er keinen anderen verbliebenen mehr berührt (sonst können sie sich noch verdecken
    // oder beim Auswerten vermischen): dann höchstens als Vorschlag, gewertet wird beim nächsten Ziehen
    for (const det of dets) {
      if (!owner.has(det) && !fresh.includes(det)) continue;
      const others = new Uint8Array(this.w * this.h);
      for (const d2 of dets) if (d2 !== det) for (const p of d2.pixelList) others[p] = 1;
      for (const m of keep) if (owner.get(det) !== m && ![...owner.values()].includes(m)) for (const p of m.px) others[p] = 1;
      let touch = false;
      for (const p of det.pixelList) { for (let o = -3; o <= 3 && !touch; o++) for (let q = -3; q <= 3 && !touch; q++) if (others[p + o * this.w + q]) touch = true; if (touch) break; }
      if (touch) { det.conf = Math.min(det.conf, 0.55); det.reasons.push('steht noch an einem anderen Pfeil'); }
      if (this.hiddenBehind(det.tipPx, det.axis.dir.x, det.axis.dir.y, det.axis.length, det.hit.label, others)) { det.conf = Math.min(det.conf, 0.5); det.reasons.push('Spitze evtl. hinter einem anderen Pfeil, dort anderes Feld'); }
    }
    // neuer Stand: nur noch die verbliebenen Pfeile, so wie sie jetzt (frei) zu sehen sind
    const events = [];
    this.regions = [];
    for (const det of dets) {
      const m = owner.get(det), isNew = fresh.includes(det);
      if (!m && !isNew) continue;
      const id = m ? m.id : (this.dartId = (this.dartId || 0) + 1);
      this.regions.push(det.bbox); this.segs.push({ tip: det.tipPx, far: det.far, conf: det.conf }); this.dartPx.push(det.pixelList);
      this.dartMem.push(Object.assign(this.remember(det.pixelList, m ? Math.max(det.conf, m.conf) : det.conf, E.T), { id, open: m ? m.open : false, model: m ? !!m.model : !!(det.model && det.model.used) }));
      this.markOcc(det.pixelList);
      const { pixelList, ...rest } = det;
      if (m) events.push({ type: 'reveal', ...rest, id, wasOpen: !!m.open, overlap: ov.get(det), moved: !!m.moved });
      else { this.roundDarts = (this.roundDarts || 0) + 1; rest.reasons = ['erst nach dem Ziehen eines anderen Pfeils frei', ...rest.reasons]; events.push({ type: 'dart', ...rest, id, late: true }); }
    }
    // nicht wiedergefundene, aber noch steckende Pfeile behalten ihre alte Erinnerung (für die Entnahme)
    for (const m of keep) if (![...owner.values()].includes(m)) { this.dartMem.push(m); const k = saved.dartMem.indexOf(m); if (k >= 0) { this.dartPx.push(saved.dartPx[k]); this.segs.push(saved.segs[k]); this.markOcc(saved.dartPx[k]); } }
    this.dartsOnBoard = this.dartMem.length;
    this.lastRefBefore = this.emptyRef; this.lastRawBefore = rawOf.get(this.emptyRef) || this.emptyRef; this.lastFineBefore = this.emptyFine;
    this.ref = data; this.refRaw = raw; this.refFine = this.curFine;
    return events.length ? events : null;
  }

  /**
   * „Neu erkennen“ auf Wunsch: einen noch steckenden Pfeil (Kennung id) jetzt gegen das Bild der leeren Scheibe neu
   * auswerten – z. B. nachdem der Pfeil davor gezogen wurde. Ändert nichts am gespeicherten Stand. Liefert die neue
   * Erkennung (wie ein „reveal“-Ereignis) oder null, wenn der Pfeil nicht (mehr) zu finden ist.
   */
  recapture(img, id) {
    if (!this.emptyRef || !img || img.width !== this.w || img.height !== this.h) return null;
    const m = this.dartMem.find((q) => q.id === id);
    if (!m) return null;
    const raw = img.data.slice(), data = softImage(raw, this.w, this.h), E = this.alignTo(data, this.emptyRef);
    if (!E.ok) return null;
    const M = this.matchSharpness(data, E.img);
    if (this.buildMask(M.a, M.b, null) / this.roi.length > this.opts.maxDartFraction) return null;
    const saved = { occ: this.occ && this.occ.slice(), segs: this.segs, dartPx: this.dartPx, dartMem: this.dartMem, regions: this.regions, n: this.dartsOnBoard, lastPixels: this.lastPixels, pair: this.pair, Tcur: this.Tcur, refFine: this.refFine };
    this.occ = this.occ && new Uint8Array(this.occ.length); this.segs = []; this.dartPx = []; this.dartMem = []; this.dartsOnBoard = 0;
    this.setFrameTransform(data, E);
    this.pair = { cur: data, ref: this.emptyRef, T: E.T, raw: M.changed ? { cur: M.a, ref: M.b } : null };
    let out = null;
    try {
      this.revealing = true;
      const dets = this.analyse(Math.max(1, saved.dartMem.length));
      this.revealing = false;
      const overlap = (det, q) => { const s = new Set(det.pixelList); let k = 0; for (const p of q.px) if (s.has(p)) k++; return k / q.px.length; };
      let best = null, bo = 0.15;
      for (const det of dets) { const o = overlap(det, m); if (o > bo) { bo = o; best = det; } }
      if (best) {
        this.takeFine(); this.refFine = this.emptyFine; this.refineFine(best); this.tipNetCheck(best); this.wireFree(best);
        const others = new Uint8Array(this.w * this.h);
        for (const d2 of dets) if (d2 !== best) for (const p of d2.pixelList) others[p] = 1;
        let touch = false;
        for (const p of best.pixelList) { for (let o = -3; o <= 3 && !touch; o++) for (let q = -3; q <= 3 && !touch; q++) if (others[p + o * this.w + q]) touch = true; if (touch) break; }
        if (touch) { best.conf = Math.min(best.conf, 0.55); best.reasons.push('steht noch an einem anderen Pfeil'); }
        if (this.hiddenBehind(best.tipPx, best.axis.dir.x, best.axis.dir.y, best.axis.length, best.hit.label, others)) { best.conf = Math.min(best.conf, 0.5); best.reasons.push('Spitze evtl. hinter einem anderen Pfeil, dort anderes Feld'); }
        const { pixelList, ...rest } = best;
        out = { type: 'reveal', ...rest, id, overlap: bo, recaptured: true };
      }
    } finally {
      this.revealing = false;
      Object.assign(this, { occ: saved.occ, segs: saved.segs, dartPx: saved.dartPx, dartMem: saved.dartMem, regions: saved.regions, dartsOnBoard: saved.n, lastPixels: saved.lastPixels, pair: saved.pair, Tcur: saved.Tcur, refFine: saved.refFine });
    }
    return out;
  }

  /**
   * Wahrscheinliche Felder um eine erkannte Spitze (für die Rückfrage: Auswahl statt Tastenfeld). Längs der Achse eher
   * weiter vorne (die Spitze ist oft länger als gesehen), quer ±1,5 mm. Ist die Spitze verdeckt oder nur teilweise zu
   * sehen, kann sie deutlich weiter vorne stecken (bis 24 mm); ist die Pfeilrichtung unsicher, auch am anderen Ende.
   * Liefert [{ label, p }], wahrscheinlichstes zuerst.
   */
  alternatives(ev, n = 3) {
    if (!ev || !ev.tipPx || !ev.axis || !ev.axis.dir) return [];
    const s = this.pxPerMm, fx = ev.axis.dir.x, fy = ev.axis.dir.y, w = new Map(), rs = (ev.reasons || []).join('|');
    const hidden = /anderen Pfeil|verdeckt|teilweise sichtbar|kurzes Stück|Pfeilgruppe|kaum vom Untergrund/.test(rs);
    let tot = 0;
    const sample = (x, y, wt) => { const q = this.boardAt({ x, y }); if (!Number.isFinite(q.x)) return 0; const L = scoreAt(q.x, q.y).label; w.set(L, (w.get(L) || 0) + wt); return wt; };
    for (let a = -3; a <= (hidden ? 24 : 8); a += 1) for (let p = -3; p <= 3; p += 1) {
      const sa = a < 0 ? 1.5 : hidden ? 9 : 4;
      tot += sample(ev.tipPx.x + (fx * a - fy * p) * s, ev.tipPx.y + (fy * a + fx * p) * s, Math.exp(-(a * a) / (2 * sa * sa)) * Math.exp(-(p * p) / (2 * 2.25)));
    }
    // Verdeckte Spitze: dort, wo sie nach der gelernten Pfeillänge stecken müsste (seit v41; echte Aufnahmen v40: hinter
    // dem Flight eines vorderen Pfeils 10–32 mm weiter, bis 24 mm reichte nicht)
    const est = hidden ? this.hiddenTipEstimate(ev) : null;
    if (est) {
      const share = this.opts.lenButtonShare * tot, sig = this.opts.lenButtonSigmaMm, m = new Map();
      let sub = 0;
      for (let a = Math.max(0, est.mm - 2 * sig); a <= est.mm + 2 * sig; a += 1) for (let p = -3; p <= 3; p += 1) {
        const q = this.boardAt({ x: ev.tipPx.x + (fx * a - fy * p) * s, y: ev.tipPx.y + (fy * a + fx * p) * s });
        if (!Number.isFinite(q.x)) continue;
        const L = scoreAt(q.x, q.y).label, wt = Math.exp(-((a - est.mm) ** 2) / (2 * sig * sig)) * Math.exp(-(p * p) / (2 * 2.25));
        m.set(L, (m.get(L) || 0) + wt); sub += wt;
      }
      if (sub > 0) for (const [L, v] of m) { w.set(L, (w.get(L) || 0) + (share * v) / sub); tot += (share * v) / sub; }
    }
    // Spitze und Flight evtl. vertauscht: dann steckt der Pfeil am anderen Ende (dort liegt es auf der Scheibe)
    if (ev.far && /Richtung|Flight|Form widerspricht|breiteren Ende|wenig länglich/.test(rs)) {
      const share = 0.2 * tot;
      let sub = 0; const m = new Map();
      for (let a = -2; a <= 2; a++) for (let p = -2; p <= 2; p++) {
        const q = this.boardAt({ x: ev.far.x + (fx * a - fy * p) * s, y: ev.far.y + (fy * a + fx * p) * s });
        if (!Number.isFinite(q.x)) continue;
        const L = scoreAt(q.x, q.y).label, wt = Math.exp(-(a * a + p * p) / 4.5);
        m.set(L, (m.get(L) || 0) + wt); sub += wt;
      }
      if (sub > 0) for (const [L, v] of m) { w.set(L, (w.get(L) || 0) + (share * v) / sub); tot += (share * v) / sub; }
    }
    const list = [...w.entries()].map(([label, v]) => ({ label, p: v / tot })).filter((e) => e.p >= 0.04).sort((x, y) => y.p - x.p);
    // Spitzenmodell und Erkennung uneins: das jeweils andere Feld kommt als Knopf direkt nach dem Vorschlag
    const extra = (ev.extraAlt || []).filter((l) => l !== ev.hit?.label).map((label) => ({ label, p: 1 }));
    return [...extra, ...list.filter((e) => !extra.some((x) => x.label === e.label))].slice(0, n);
  }

  /**
   * Verdeckte Spitze (seit v57): Ist ein neuer Pfeil sehr unsicher (bis hiddenLenMaxConf), weil sein sichtbares Ende an
   * einem anderen Pfeil liegt, zählt still das Feld dort, wo die Spitze nach der gelernten Pfeillänge steckt – sofern es
   * um die Schätzung eindeutig ist (hiddenLenShare). Das sichtbare Ende zeigte in den echten Fällen fast immer das Feld
   * des vorderen Pfeils oder daneben. Die Sicherheit bleibt niedrig, das Feld am sichtbaren Ende kommt als Knopf; beim
   * Ziehen des vorderen Pfeils wird wie bisher nachgewertet.
   */
  hiddenLenCount(det) {
    const o = this.opts;
    if (det.along && det.along.found) return; // Spitze ist zu sehen (tipAlong, seit v83)
    if (!(o.hiddenLenMaxConf > 0) || det.conf > o.hiddenLenMaxConf || det.hit.bounce || (det.model && det.model.used) || !det.axis || !det.axis.dir) return;
    if (!AT_OTHER.test((det.reasons || []).join('|'))) return;
    const est = this.hiddenTipEstimate(det);
    if (!est || est.mm < (o.hiddenLenMinMm ?? 0)) return;
    const s = this.pxPerMm, fx = det.axis.dir.x, fy = det.axis.dir.y, sig = o.lenButtonSigmaMm, m = new Map();
    let sub = 0;
    for (let a = Math.max(0, est.mm - 2 * sig); a <= est.mm + 2 * sig; a += 1) for (let p = -3; p <= 3; p += 1) {
      const q = this.boardAt({ x: det.tipPx.x + (fx * a - fy * p) * s, y: det.tipPx.y + (fy * a + fx * p) * s });
      if (!Number.isFinite(q.x)) continue;
      const L = scoreAt(q.x, q.y).label, wt = Math.exp(-((a - est.mm) ** 2) / (2 * sig * sig)) * Math.exp(-(p * p) / (2 * 2.25));
      m.set(L, (m.get(L) || 0) + wt); sub += wt;
    }
    if (!(sub > 0)) return;
    const [top, v] = [...m].sort((x, y) => y[1] - x[1])[0];
    if (top === det.hit.label || v / sub < o.hiddenLenShare) return;
    const b = this.boardAt(est.px);
    if (!Number.isFinite(b.x) || scoreAt(b.x, b.y).label !== top) return;
    const hit = scoreAt(b.x, b.y);
    det.extraAlt = [det.hit.label];
    det.detector = det.detector || { tipPx: det.tipPx, board: det.board, label: det.hit.label, conf: det.conf };
    det.tipPx = { x: est.px.x, y: est.px.y }; det.tip = { x: (est.px.x + 0.5) / this.w, y: (est.px.y + 0.5) / this.h };
    det.board = { x: b.x, y: b.y };
    det.hit = { seg: hit.seg, mult: hit.mult, score: hit.score, label: hit.label, wireDist: hit.wireDist, r: hit.r };
    det.hiddenLen = { mm: est.mm, share: v / sub };
    det.reasons.push(`Spitze verdeckt: Feld nach der gelernten Pfeillänge (${Math.round(est.mm)} mm weiter)`);
  }

  /**
   * Faserhof (seit v85, fibre.js): Endet ein unsicherer neuer Pfeil (bis fibreMaxConf) an einem anderen, ist seine Spitze
   * meist verdeckt. Rund um den Einschlag sind aber die Fasern der Scheibe verschoben, und das ist links und rechts des
   * vorderen Pfeils zu sehen. Zusammen mit der gelernten Pfeillänge ergibt das je Feld eine Wahrscheinlichkeit; ab
   * fibreMinP zählt das Feld. Nie auf Miss: Neben der Scheibe gibt es keine Fasern, ein fehlender Hof sagt dort nichts.
   * Die Sicherheit bleibt niedrig, das bisherige Feld kommt als Knopf. dets: alle neuen Pfeile dieses Bilds.
   * Seit v86 zählt fibreBackMm ab dem erkannten Ende, wenn das Spitzenmodell die Spitze darüber hinaus gesetzt hat: Dazwischen
   * ist sie verdeckt und kann dort stecken (echter Export v85, spfij/2: Erkennung S1, Modell 9 mm weiter S20, Fasern S1).
   * Liefert true, wenn das Feld damit feststeht: geändert oder (seit v88, fibreKeepGain) am sichtbaren Ende bestätigt.
   */
  fibreCount(det, dets = []) {
    const o = this.opts, cur = this.curFine, ref = this.refFine;
    if (!(o.fibreMaxConf > 0) || det.conf > o.fibreMaxConf || !cur || !ref || cur === ref || ref.w !== cur.w || ref.h !== cur.h || !(cur.w / this.w > 1.15)) return false;
    if ((det.along && det.along.found) || !det.far || !det.axis || !det.axis.dir || !this.pair || !this.pair.T || !AT_OTHER.test((det.reasons || []).join('|'))) return false;
    const now = () => (typeof performance !== 'undefined' ? performance.now() : 0), t0 = now(), mm = this.pxPerMm, u = det.axis.dir, tip = det.tipPx, raw = (i) => (i ? rawOf.get(i) || i : null);
    const others = dets.filter((d) => d !== det), Z = fibreMap({ cur, ref, w: this.w, h: this.h, T: this.pair.T, tip, u, mm, occ: this.occ, start: this.dartsOnBoard > 0 ? raw(this.visitStart) : null, prev: this.refRaw, now: raw(this.pair.cur), own: dets.map((d) => d.pixelList) });
    if (!Z) return false;
    const at = (a, q) => ({ x: tip.x + (u.x * a - u.y * q) * mm, y: tip.y + (u.y * a + u.x * q) * mm });
    const oldTips = [...(this.segs || []).map((g) => g.tip), ...others.map((d) => d.tipPx)].map((p) => [((p.x - tip.x) * u.x + (p.y - tip.y) * u.y) / mm, ((p.y - tip.y) * u.x - (p.x - tip.x) * u.y) / mm]);
    // Pfeillänge bis zur Stelle a gegenüber der gelernten
    const L = this.lenPrior, share = L && L.list.length >= o.fibreLenDarts ? (a) => { const p = at(a, 0), e = this.expectedDir(p.x, p.y); return e ? Math.hypot(p.x - det.far.x, p.y - det.far.y) / e.len / (L.v / 100) : null; } : null;
    const field = (a, q) => { const b = this.boardAt(at(a, q)); return Number.isFinite(b.x) ? scoreAt(b.x, b.y).label : '-'; };
    const r = fibreField(Z, { oldTips, label: field, share });
    if (!r) return false;
    // Erkanntes Ende, von der gezählten Spitze aus (mm, negativ: dahinter; 0, wenn das Modell sie nicht darüber hinaus gesetzt hat)
    const seen = o.fibreFromEnd && det.detector ? det.detector.tipPx : tip, end = Math.min(0, ((seen.x - tip.x) * u.x + (seen.y - tip.y) * u.y) / mm);
    det.fibre = { label: r.label, p: r.p, mm: r.a, at: r.at, end, gain: r.gain, seen: r.seen, open: r.open, tex: Z.tex, noise: Z.noise, ms: now() - t0, used: false };
    // Ohne sichtbare Fasern (unscharf, verrauscht, glatter Grund) entschiede allein die Pfeillänge, und die rät zu oft falsch
    if (!(Z.tex >= o.fibreTex * Z.noise)) return false;
    if (r.p < o.fibreMinP || r.label === 'Miss' || r.label === '-' || r.at < end + o.fibreBackMm || r.open > o.fibreOpenMm) return false;
    // Bleibt es beim Feld am sichtbaren Ende, entscheidet wie bis v84 die gelernte Pfeillänge (hiddenLenCount), außer der Hof ist
    // deutlich und liegt davor: Dann hat ihn dieser Pfeil gemacht, und das Feld steht fest (seit v88)
    if (r.label === det.hit.label) return (det.fibre.kept = o.fibreKeepGain > 0 && r.at >= 0 && r.gain >= o.fibreKeepGain);
    const px = at(r.a, r.q), b = this.boardAt(px), hit = scoreAt(b.x, b.y);
    det.extraAlt = [det.hit.label];
    det.detector = det.detector || { tipPx: det.tipPx, board: det.board, label: det.hit.label, conf: det.conf };
    det.tipPx = px; det.tip = { x: (px.x + 0.5) / this.w, y: (px.y + 0.5) / this.h }; det.board = { x: b.x, y: b.y };
    det.hit = { seg: hit.seg, mult: hit.mult, score: hit.score, label: hit.label, wireDist: hit.wireDist, r: hit.r };
    det.fibre.used = true;
    det.reasons.push(`Spitze verdeckt: Feld nach den verschobenen Fasern der Scheibe (${Math.abs(Math.round(r.a))} mm ${r.a < 0 ? 'dahinter' : 'weiter'})`);
    return true;
  }

  /** Bild der leeren Scheibe (Original) zum Merken über einen Neustart der Kamera hinweg */
  emptySnapshot() {
    if (!this.emptyRef || this.dartsOnBoard > 0) return null;
    const r = rawOf.get(this.emptyRef) || this.emptyRef;
    return { data: r.slice(), w: this.w, h: this.h };
  }

  /**
   * Start, während schon Pfeile stecken (vor „bereit“ geworfen): Passt ein gemerktes Bild der leeren Scheibe und weicht
   * das jetzige nur in Pfeilgröße davon ab, wird es Referenz – die steckenden Pfeile werden dann gleich erkannt.
   */
  adoptEmpty(snap) {
    if (!snap || snap.w !== this.w || snap.h !== this.h || !this.ref) return false;
    const old = softImage(snap.data.slice(), this.w, this.h), cur = this.ref;
    const E = this.alignTo(cur, old);
    if (!E.ok) return false;
    const M = this.matchSharpness(cur, E.img);
    const frac = this.buildMask(M.a, M.b, null) / this.roi.length;
    if (frac < this.opts.minDartFraction || frac > 0.6 * this.opts.maxDartFraction || this.looksEmpty()) return false;
    // ein wenig Licht- oder Schärfeunterschied darf es geben, aber keine großflächige Veränderung
    if (this.matchShare(cur, E.img) < 0.9) return false;
    this.setEmpty(old); this.ref = old; this.refRaw = rawOf.get(old) || old; this.refFine = null; this.emptyFine = null;
    this.clearPull(); this.emptyVisits = 0; // seit v68: ungeprüftes Leerbild
    this.checkNow = true; this.hadMotion = true; this.lastEval = null;
    return true;
  }

  evaluate(frame) {
    const raw = frame.slice(), data = softImage(raw, this.w, this.h);
    const roiN = this.roi.length;
    const events = [];
    const E = this.alignTo(data, this.emptyRef);
    // Pfeile entfernt?
    const took = this.checkTakeout(data, raw, E);
    if (took) {
      // seit v68: kein Entnahme, sondern ein beim Ziehen frei gewordener Pfeil (hiddenLeft)
      if (took.events) return took.events;
      // Nicht im selben Bild weitersuchen: Vielleicht ist noch die Hand zu sehen. Steckt schon ein neuer Pfeil,
      // findet ihn die nächste Auswertung.
      if (!took.done) { this.lastEval = null; this.stable = 0; this.checkNow = true; }
      return [took.event];
    }
    // teilweise gezogen: die verbliebenen Pfeile frei nachwerten (verdeckte Spitzen, ganz verdeckte Pfeile)
    // (nur wenn jemand an der Scheibe war: Beim Werfen stößt ein neuer Pfeil manchmal einen alten an)
    if (this.dartMem.length >= 2 && this.bigMotion) { const rv = this.checkReveal(data, raw, E); if (rv) { this.bigMotion = false; return rv; } }
    if (this.awaitingTakeout) { this.status = 'warte auf Entfernen'; this.waitRef = data; this.waitRaw = raw; return [{ type: 'waiting-takeout' }]; }

    // Ein nicht erkannter Pfeil (von Hand eingetragen) ist wieder weg: Das ist kein neuer Pfeil
    if (!this.dartsOnBoard && !events.length && this.ref !== this.emptyRef) {
      const m = this.matchSharpness(data, E.img);
      this.buildMask(m.a, m.b, null);
      if (this.looksEmpty()) { this.takeFine(); this.setEmpty(data); this.ref = data; this.refRaw = raw; this.refFine = this.curFine; this.status = 'bereit'; return events; }
    }
    // Referenz auf Bruchteile eines Pixels ausrichten (Stativ wackelt, Scheibe verrutscht minimal)
    const A = this.ref === this.emptyRef ? E : this.alignTo(data, this.ref);
    this.setFrameTransform(data, E);
    this.lastShift = A.T;
    this.pair = { cur: data, ref: this.ref, T: A.T, raw: null };
    let M = this.matchSharpness(data, A.img);
    if (M.changed) this.pair.raw = { cur: M.a, ref: M.b };
    // Stellen, die wieder wie das Leerbild aussehen, sind nichts Neues: bei steckenden Pfeilen (einer wurde angestoßen) und
    // seit v63 auch, wenn nur die Referenz einen alten Pfeil enthält (leftOver), der jetzt gezogen ist
    const vac = (img) => (this.dartsOnBoard > 0 || (this.opts.leftOver && this.ref !== this.emptyRef) ? img : null);
    let count = this.buildMask(M.a, M.b, vac(E.img));
    let frac = count / roiN;
    this.evalNoise = this.noiseFine; // Rauschpegel dieser Auswertung (für den Export, seit v65)
    // seit v67: übliches Rauschen der Kamera aus den Auswertungen davor (für recolor), dann diese dazunehmen
    const camNoise = this.evalCtx && this.evalCtx.camNoise != null ? this.evalCtx.camNoise : this.camNoise();
    this.pushNoise(this.ref === this.emptyRef);
    // Maske nach einer Änderung an Referenz oder Leerbild neu bilden
    const remask = () => {
      const E2 = this.alignTo(data, this.emptyRef), A2 = this.ref === this.emptyRef ? E2 : this.alignTo(data, this.ref);
      this.pair = { cur: data, ref: this.ref, T: A2.T, raw: null };
      M = this.matchSharpness(data, A2.img);
      if (M.changed) this.pair.raw = { cur: M.a, ref: M.b };
      count = this.buildMask(M.a, M.b, vac(E2.img));
      frac = count / roiN;
      this.evalNoise = this.noiseFine;
    };
    // Kamera hat Farbe oder Kontrast geändert (seit v67, Export v66): Ohne steckende Pfeile weicht dann die ganze Scheibe vom
    // alten Leerbild ab, und jede Auswertung fände Reste an allen Kanten (dort zweimal D18 4 % am Ende eines Drahts)
    if (this.ref === this.emptyRef && !this.dartsOnBoard && frac >= this.opts.minDartFraction && frac <= this.opts.maxDartFraction && this.opts.recolorNoise && this.noiseFine >= this.opts.recolorNoise && camNoise > 0 && this.noiseFine >= this.opts.recolorRatio * camNoise) {
      let rc = this.recolor(data, raw);
      if (rc === 'pruefen') { remask(); this.evalCtx = { ...this.evalCtx, soft: false }; rc = this.recolor(data, raw); }
      if (rc === 'leer') return [...events, { type: 'recolor', noise: this.evalNoise }];
      if (rc === 'davor') { remask(); events.push({ type: 'recolor', before: true }); } else if (rc === 'zurueck') remask();
    }
    // Große Veränderung nur neben der Scheibe (Ring verstellt, seit v52): Umgebung übernehmen, Scheibe weiter auswerten
    if (frac > this.opts.maxDartFraction && this.absorbSurroundings(data, raw)) { remask(); events.push({ type: 'surroundings' }); }
    // Veränderung nur neben der Scheibe, nichts auf ihr (seit v59): übernehmen statt als Miss zählen
    if (frac >= this.opts.minDartFraction && frac <= this.opts.maxDartFraction && this.absorbOutsideOnly(data, raw)) { remask(); events.push({ type: 'surroundings', small: true }); }
    // Nach der Entnahme steckt noch ein Pfeil, der schon davor zu sehen war (seit v63): kein neuer Pfeil und nie Teil des Leerbilds
    if (frac >= this.opts.minDartFraction && frac <= this.opts.maxDartFraction && this.leftOver(data, raw)) { remask(); events.push({ type: 'left-over' }); }
    // Pfeil, der schon im Leerbild steckte, ist beim Ziehen mit herausgekommen (seit v53): kein neuer Pfeil
    let pulled = false;
    if (frac >= this.opts.minDartFraction && frac <= this.opts.maxDartFraction && this.pullCheckDue() && this.absorbPulled(data, raw)) {
      remask(); pulled = true; events.push({ type: 'pulled-old' });
    }
    if (frac < this.opts.minDartFraction || this.looksEmpty()) {
      this.status = 'bereit'; this.needClear = 0;
      // minimale Drift (Licht, leichtes Verrutschen) in die Referenz übernehmen
      const wasEmptyRef = this.ref === this.emptyRef; // sonst kann ein nicht erkannter Pfeil im Bild sein
      this.takeFine();
      this.ref = data; this.refRaw = raw; this.refFine = this.curFine;
      // nach dem Übernehmen gezogener alter Pfeile ist die Scheibe sicher leer: ganz neues Leerbild (auch das feine)
      if (!this.dartsOnBoard && (wasEmptyRef || pulled)) this.setEmpty(data);
      return events;
    }
    if (frac > this.opts.maxDartFraction) {
      this.largeChangeCount++;
      this.status = 'große Veränderung';
      if (this.largeChangeCount >= 3) {
        // dauerhafte Veränderung ohne Pfeil (Licht, verschobene Kamera) → neue Referenz
        this.largeChangeCount = 0;
        this.takeFine();
        this.ref = data; this.refRaw = raw; this.refFine = this.curFine;
        if (this.dartsOnBoard === 0) this.setEmpty(data);
        return [...events, { type: 'lighting' }];
      }
      return [...events, { type: 'large-change', fraction: frac }];
    }
    this.largeChangeCount = 0;
    const dets = this.analyse(Math.max(1, 3 - this.dartsOnBoard));
    // Steckt es wirklich? Ein Pfeil im Flug (oder eine Hand) ist im Bild davor noch nicht an derselben Stelle.
    if (dets.length && this.prevFrame && (this.movingCount || 0) < 3 && !dets.every((d) => this.settled(d.pixelList))) {
      this.movingCount = (this.movingCount || 0) + 1;
      this.status = 'Bewegung'; this.stable = 0; this.checkNow = true; this.lastEval = null;
      return [...events, { type: 'moving' }];
    }
    if (dets.length && this.needClear > 0) {
      this.needClear--;
      this.status = 'bereit'; this.stable = 0; this.checkNow = true; this.lastEval = null;
      return [...events, { type: 'moving' }];
    }
    this.movingCount = 0;
    this.takeFine();
    for (const det of dets) { this.refineFine(det); this.tipNetCheck(det, { newDart: true }); this.wireFree(det, true); this.tipAlong(det, dets); if (!this.fibreCount(det, dets)) this.hiddenLenCount(det); }
    this.lastRefBefore = this.ref; this.lastRawBefore = this.refRaw; this.lastFineBefore = this.refFine;
    this.ref = data; this.refRaw = raw; this.refFine = this.curFine;
    this.status = 'bereit';
    if (!dets.length) {
      // seit v65 mit Anteil der veränderten Bildpunkte und Rauschpegel (für den Export)
      return [...events, { type: 'unclear', fraction: frac, noise: this.evalNoise }];
    }
    // seit v68: Bild vor dem ersten Pfeil der Aufnahme (für hiddenLeft und leftOver)
    if (!this.visitStart) this.visitStart = this.lastRefBefore;
    for (const det of dets) {
      if (this.dartsOnBoard >= 3) { det.conf = Math.min(det.conf, 0.4); det.reasons.push('mehr als drei Pfeile'); }
      this.dartsOnBoard++;
      this.roundDarts = (this.roundDarts || 0) + 1;
      this.regions.push(det.bbox);
      this.segs.push({ tip: det.tipPx, far: det.far, conf: det.conf });
      this.dartPx.push(det.pixelList);
      det.id = this.dartId = (this.dartId || 0) + 1;
      // model: Feld kam vom Spitzenmodell → beim Ziehen rechnet das Modell wieder mit (sonst dreht die freie Sicht ohne
      // Modell die Korrektur womöglich zurück)
      this.dartMem.push(Object.assign(this.remember(det.pixelList, det.conf, E.T), { id: det.id, model: !!((det.model && det.model.used) || (det.along && det.along.found)) }));
      this.markOcc(det.pixelList);
      this.learnDirection(det);
      delete det.pixelList;
      events.push({ type: 'dart', ...det, noise: this.evalNoise });
      this.handSinceDart = false;
    }
    return events;
  }

  /** Bildpunkt (grobe px) → Scheibe (mm), Verrutschen, Drahtringe und Drähte zwischen den Feldern eingerechnet */
  boardAt(p) {
    const c = this.toCalib(p.x, p.y), q = applyH(this.Hinv, c.x + 0.5, c.y + 0.5), r = ringAdjust(this.ringUse || this.rings, q.x, q.y, this.wires);
    return wireAdjust(this.wires, r.x, r.y);
  }

  /**
   * Draht zwischen Pfeil und gemeldeter Spitze frei (seit v61)? Steckt die Spitze jenseits eines Drahts, verdeckt der Pfeil
   * ihn auf dem Weg dorthin. Die gemeldete Spitze liegt oft 1–3 mm vor dem sichtbaren Ende; ist der Draht dazwischen
   * unverändert, steckt der Pfeil davor. An den Exporten v34–v59 (150 Pfeile nahe an einem Draht, Feld am feinen Bild
   * bestimmt): frei höchstens 21 Stufen, verdeckt mindestens 74. Braucht das feine Bild von jetzt und davor. occ: Bild
   * davor enthält schon Pfeile; deckt einer davon den Draht ab, ist er nicht zu sehen und sagt nichts (Export v57, m5uj2).
   */
  wireFree(det, occ = false) {
    const cur = this.curFine, ref = this.refFine, o = this.opts;
    if (!(o.wireFreeShare > 0) || !cur || !ref || cur === ref || ref.w !== cur.w || ref.h !== cur.h || !det.far || det.hit.bounce || !this.refImg) return;
    const k = cur.w / this.w, L = Math.hypot(det.tipPx.x - det.far.x, det.tipPx.y - det.far.y);
    if (!(k > 1.15) || !(L > 1)) return;
    const ux = (det.far.x - det.tipPx.x) / L, uy = (det.far.y - det.tipPx.y) / L, seg = (b) => Math.floor((((Math.atan2(b.x, b.y) * 180) / Math.PI + 369) % 360) / 18);
    const b0 = det.board, r0 = Math.hypot(b0.x, b0.y);
    if (!(r0 > R.SBULL + 1 && r0 < R.DOUBLE_OUT + 1)) return;
    // Kreuzung der Achse mit dem nächsten Draht zwischen zwei Feldern, von der Spitze zurück zum Pfeil
    const s0 = seg(b0), step = 0.1 * this.pxPerMm;
    let X = null, bx = null;
    for (let i = 1; i < 200; i++) {
      const p = { x: det.tipPx.x + ux * step * i, y: det.tipPx.y + uy * step * i }, b = this.boardAt(p);
      if (!Number.isFinite(b.x) || Math.hypot(b.x - b0.x, b.y - b0.y) > o.wireFreeMm || Math.hypot(b.x, b.y) < R.SBULL + 1) return;
      if (seg(b) !== s0) { X = p; bx = b; break; }
    }
    if (!X || (occ && this.isOcc(X))) return;
    // Umgebung der Kreuzung: Scheibe (mm) → Bild, örtlich linear
    const px = this.boardAt({ x: X.x + 1, y: X.y }), py = this.boardAt({ x: X.x, y: X.y + 1 });
    const a = px.x - bx.x, c = px.y - bx.y, b = py.x - bx.x, d = py.y - bx.y, det2 = a * d - b * c;
    if (!(Math.abs(det2) > 1e-6)) return;
    const wa = ((Math.round((((Math.atan2(bx.x, bx.y) * 180) / Math.PI + 360) % 360 - 9) / 18) * 18 + 9) * Math.PI) / 180, sa = Math.sin(wa), ca = Math.cos(wa);
    const rad = bx.x * sa + bx.y * ca, T = (this.pair && this.pair.T) || null;
    const P = (along, cross) => { // along: mm längs des Drahts ab der Kreuzung, cross: quer
      const x = (rad + along) * sa + cross * ca - bx.x, y = (rad + along) * ca - cross * sa - bx.y;
      return { x: X.x + (d * x - b * y) / det2, y: X.y + (a * y - c * x) / det2 };
    };
    const m = wireChange({ cur, ref, k, T, P });
    if (m === null) return;
    const lim = o.wireFreeShare * this.whiteLevel(this.refImg);
    det.wire = { change: m, lim, mm: Math.hypot(bx.x - b0.x, bx.y - b0.y) };
    if (m >= lim) return;
    // Spitze auf die Pfeilseite des Drahts setzen
    const back = step * 4, np = { x: X.x + ux * back, y: X.y + uy * back }, nb = this.boardAt(np), hit = scoreAt(nb.x, nb.y);
    if (!Number.isFinite(nb.x) || hit.label === det.hit.label) return;
    det.wire.from = { label: det.hit.label, tipPx: det.tipPx, board: det.board };
    det.extraAlt = [det.hit.label, ...(det.extraAlt || []).filter((l) => l !== det.hit.label && l !== hit.label)];
    det.tipPx = np; det.tip = { x: (np.x + 0.5) / this.w, y: (np.y + 0.5) / this.h }; det.board = { x: nb.x, y: nb.y };
    det.hit = { seg: hit.seg, mult: hit.mult, score: hit.score, label: hit.label, wireDist: hit.wireDist, r: hit.r };
    det.conf = Math.min(det.conf, o.wireFreeCap);
    det.reasons.push('Draht vor der Spitze frei: Pfeil steckt davor');
  }

  /**
   * Hat sich jeder Draht zwischen zwei Punkten verändert (seit v87)? Geht vom Punkt des Spitzenmodells (a) zur erkannten Spitze (b),
   * misst an jeder Feldgrenze dazwischen den Draht (wireChange) und liefert den am wenigsten veränderten: share = Änderung als
   * Anteil vom Weiß der Scheibe, mm = Abstand von a, rest = Strecke hinter dem letzten Draht bis b. Gemessen wird auf dem Draht und gleich dahinter (tipWireFar), es zählt der
   * kleinere Wert: Der Pfeil muss über den Draht hinausreichen und darf ihn nicht nur berühren. Grenzen unter steckenden
   * Pfeilen zählen nicht; null: nichts zu messen.
   */
  wireBetween(a, b) {
    const cur = this.curFine, ref = this.refFine, L = Math.hypot(b.x - a.x, b.y - a.y), step = 0.1 * this.pxPerMm;
    if (!cur || !ref || cur === ref || !this.refImg || !(L > step)) return null;
    const T = (this.pair && this.pair.T) || null, k = cur.w / this.w, n = Math.min(1000, Math.ceil(L / step)), field = (q) => { const s = scoreAt(q.x, q.y); return { seg: s.seg, mult: s.mult, label: s.label }; };
    const b0 = this.boardAt(a); if (!Number.isFinite(b0.x)) return null;
    let last = field(b0), out = null, rest = 0;
    for (let i = 1; i <= n; i++) {
      const X = { x: a.x + ((b.x - a.x) * i) / n, y: a.y + ((b.y - a.y) * i) / n }, B = this.boardAt(X); if (!Number.isFinite(B.x)) return null;
      const f = field(B), before = last; last = f;
      if (f.label !== before.label) rest = L - (L * i) / n;
      if (f.label === before.label || this.isOcc(X)) continue;
      const px = this.boardAt({ x: X.x + 1, y: X.y }), py = this.boardAt({ x: X.x, y: X.y + 1 }), m = [px.x - B.x, py.x - B.x, px.y - B.y, py.y - B.y], d = m[0] * m[3] - m[1] * m[2];
      if (!(Math.abs(d) > 1e-6)) continue;
      const rad = Math.hypot(B.x, B.y), ring = f.mult !== before.mult || f.seg === 0 || before.seg === 0 || f.seg === 25 || before.seg === 25;
      // Punkt auf der Scheibe → Bild (örtlich linear); längs heißt am Ring entlang bzw. auf dem Draht zwischen zwei Feldern nach außen
      const at = (x, y) => ({ x: X.x + (m[3] * (x - B.x) - m[1] * (y - B.y)) / d, y: X.y + (m[0] * (y - B.y) - m[2] * (x - B.x)) / d });
      const ang = Math.atan2(B.x, B.y), wire = ring ? [R.DBULL, R.SBULL, R.TRIPLE_IN, R.TRIPLE_OUT, R.DOUBLE_IN, R.DOUBLE_OUT].reduce((p, q) => (Math.abs(q - rad) < Math.abs(p - rad) ? q : p)) : ((Math.round(((ang * 180) / Math.PI - 9) / 18) * 18 + 9) * Math.PI) / 180;
      const P = ring ? (along, cross) => at((wire + cross) * Math.sin(ang + along / wire), (wire + cross) * Math.cos(ang + along / wire)) : (along, cross) => at((rad + along) * Math.sin(wire) + cross * Math.cos(wire), (rad + along) * Math.cos(wire) - cross * Math.sin(wire));
      const cr = (q) => (ring ? Math.hypot(q.x, q.y) : q.x * Math.cos(wire) - q.y * Math.sin(wire)), to = cr(this.boardAt({ x: X.x + (b.x - a.x) / L, y: X.y + (b.y - a.y) / L })) < cr(B) ? -1 : 1;
      const c = wireChange({ cur, ref, k, T, P }), far = wireChange({ cur, ref, k, T, P: (along, cross) => P(along, cross + to * this.opts.tipWireFar) });
      if (c === null || far === null) continue;
      const share = Math.min(c, far) / this.whiteLevel(this.refImg);
      if (!out || share < out.share) out = { share, mm: (L * i) / n / this.pxPerMm };
    }
    return out && { ...out, rest: rest / this.pxPerMm };
  }

  /**
   * Eigenes Spitzenmodell (js/vision/tipnet.js, seit v39): Streifen aus dem feinen Bild jetzt und davor um die gefundene
   * Spitze (js/vision/tipcrop.js), Abgleich mit der Erkennung. Nur mit feinem Bild und geladenem Modell (opts.tipNet);
   * sonst bleibt alles wie bisher. Gleiches Feld oder Modell unsicher: keine Änderung. Modell sicher, anderes Feld,
   * deutlich woanders: Vorschlag des Modells, aber höchstens tipCap (Rückfrage bzw. offen), Feld der Erkennung als
   * Knopf. „Spitze nicht im Streifen“: höchstens tipCap, Feld am Ort des Modells als Knopf.
   */
  tipNetCheck(det, { newDart = false, memo = null } = {}) {
    const net = this.opts.tipNet, cur = this.curFine, ref = this.refFine;
    if (!net || !cur || !ref || cur === ref || ref.w !== cur.w || ref.h !== cur.h || !det.far || det.hit.bounce) return;
    const k = cur.w / this.w;
    if (!(k > 1.15)) return;
    const C = TIP_CROP, dir = { x: det.tipPx.x - det.far.x, y: det.tipPx.y - det.far.y };
    // gemerktes Ergebnis für denselben Pfeil an derselben Stelle (Nachwertung beim Ziehen)
    const key = memo != null ? `${memo}:${Math.round(det.tipPx.x)}:${Math.round(det.tipPx.y)}:${Math.round(det.far.x / 3)}:${Math.round(det.far.y / 3)}` : null;
    if (!this.tipNetMemo || this.tipNetMemo.size > 64) this.tipNetMemo = new Map();
    const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
    let r = key ? this.tipNetMemo.get(key) : null;
    const cached = !!r;
    if (!r) {
      const once = (O) => {
        const q = this.tipNetAt(O, dir);
        return q && { pOut: q.pOut, mass: q.mass, P: q.P, runs: 1, moved: null, width: [1, 2, 3, 4].map((b) => widthBehind(q.strip, q.i, q.j, b)), strip: q.strip, g: q.g };
      };
      r = once({ x: det.tipPx.x + 0.5, y: det.tipPx.y + 0.5 });
      if (!r) return;
      const s0 = r.strip, g0 = r.g;
      // Zweiter Durchlauf (seit v58), Streifen an der gefundenen Spitze: Die Antwort wandert an echten Bildern mit dem
      // Startpunkt mit (Exporte v48–v57, 590 Pfeile: im Median ein Drittel einer Verschiebung, bei jedem zehnten fast
      // ganz), am Draht entscheidet das über das Feld. Nur wenn das Feld davon abhängen kann (am Draht oder anders als
      // die Erkennung); weiter als tipRepeatMm weg gilt der zweite nicht (dann ist der erste schon unsicher).
      const D = DECISION, maxMv = (D.tipRepeatMm || 0) * this.pxPerMm;
      if (maxMv > 0 && r.pOut < 0.5) {
        const b1 = this.boardAt({ x: r.P.x - 0.5, y: r.P.y - 0.5 }), h1 = Number.isFinite(b1.x) ? scoreAt(b1.x, b1.y) : null;
        if (h1 && (h1.label !== det.hit.label || h1.wireDist < D.tipRepeatWireMm)) {
          const r2 = once(r.P), mv = r2 ? Math.hypot(r2.P.x - r.P.x, r2.P.y - r.P.y) : Infinity;
          if (r2 && r2.pOut < 0.5 && mv <= maxMv) r = { ...r2, runs: 2, moved: mv / this.pxPerMm };
          else r.runs = 2;
        }
      }
      // Wie weit liegt die Spitze des Modells hinter der erkannten (mm), und auf welchem Anteil der Strecke dazwischen steckt
      // noch etwas Neues (der Stift)? Im ersten Streifen, der an der erkannten Spitze ausgerichtet ist (seit v76)
      const i0 = C.behindMm / C.cellMm - 0.5, j0 = C.across / 2 - 0.5, M = toCell(g0, r.P), nMm = Math.floor(Math.hypot(i0 - M.i, j0 - M.j) * C.cellMm);
      let on = 0;
      for (let q = 0; q < nMm; q++) { const f = (q + 0.5) / nMm; if (widthBehind(s0, M.i + (i0 - M.i) * f, M.j + (j0 - M.j) * f, 0) > 0) on++; }
      r = { ...r, strip: null, g: null, behind: (i0 - M.i) * C.cellMm, front: nMm ? on / nMm : 0 };
      if (key) this.tipNetMemo.set(key, r);
    }
    const P = r.P, px = { x: P.x - 0.5, y: P.y - 0.5 }, b = this.boardAt(px);
    if (!Number.isFinite(b.x)) return;
    const hit = scoreAt(b.x, b.y), dMm = Math.hypot(b.x - det.board.x, b.y - det.board.y);
    det.model = { label: hit.label, board: { x: b.x, y: b.y }, tipPx: px, pOut: r.pOut, mass: r.mass, mm: dMm, ms: (typeof performance !== 'undefined' ? performance.now() : 0) - t0, cached, used: false, runs: r.runs, moved: r.moved, width: r.width, behind: r.behind, front: r.front };
    const D = DECISION;
    if (r.pOut >= 0.5) {
      det.conf = Math.min(det.conf, D.tipCap);
      det.reasons.push('Spitzenmodell: Spitze nicht an dieser Stelle');
      if (hit.label !== det.hit.label) det.extraAlt = [hit.label];
      return;
    }
    // Hat das feine Bild die Spitze weder übernommen noch bestätigt, genügt weniger Sicherheit (seit v64, tipMassLoose)
    const ax = det.axis || {}, loose = this.opts.tipMassLoose > 0 && !ax.fineUsed && !ax.fineConfirm;
    if (r.mass < (loose ? Math.min(D.tipMass, this.opts.tipMassLoose) : D.tipMass) || hit.label === det.hit.label || dMm < D.tipDisagreeMm) return;
    // Bei einem neuen Pfeil auf der Spitze eines schon steckenden: dann hat das Modell vermutlich den alten erwischt
    // (Reihe 2501, enge Gruppe: T6 als S6 neben einem steckenden S6)
    if (newDart && (this.segs || []).some((g) => { const q = this.boardAt(g.tip); return Math.hypot(q.x - b.x, q.y - b.y) < D.tipOldMm; })) { det.model.nearOld = true; return; }
    // Ende des Barrels statt der Spitze (seit v76) oder beim Wurf weit hinter der erkannten Spitze, obwohl der Pfeil davor
    // weitergeht (seit v84): Die Erkennung zählt, das Feld des Modells bleibt zum Korrigieren
    const o = this.opts, wide = r.width.slice().sort((x, y) => x - y)[1];
    det.model.barrel = o.barrelTipMm > 0 && r.behind >= o.barrelBackMm && (wide >= o.barrelTipMm || (wide >= o.barrelThinMm && r.front >= o.barrelFront));
    // … oder beim Wurf, wenn der Pfeil dort noch stiftbreit ist und davor deutlich weitergeht (seit v88)
    det.model.pin = newDart && !det.model.barrel && o.barrelPinMm > 0 && r.behind >= o.barrelBackMm && wide >= o.barrelPinMm && r.front >= o.barrelPinFront && det.conf >= o.barrelPinConf;
    det.model.back = newDart && o.tipBackMm > 0 && r.behind >= o.tipBackMm && r.front >= o.tipBackFront;
    // Verdeckt der Pfeil den Draht zwischen beiden Punkten (seit v87), reicht er darüber hinaus: auch dann zählt die Erkennung
    const wire = newDart && o.tipWireShare > 0 && !det.model.barrel && !det.model.back && r.behind > 0 && dMm >= o.tipWireMm ? this.wireBetween(px, det.tipPx) : null;
    if (wire) det.model.wire = { ...wire, hides: wire.share >= o.tipWireShare && wire.rest >= o.tipWireRest };
    if (det.model.barrel || det.model.pin || det.model.back || (wire && det.model.wire.hides)) { det.extraAlt = [hit.label, ...(det.extraAlt || []).filter((l) => l !== hit.label)]; return; }
    det.extraAlt = [det.hit.label];
    det.detector = { tipPx: det.tipPx, board: det.board, label: det.hit.label, conf: det.conf };
    det.tipPx = px; det.tip = { x: P.x / this.w, y: P.y / this.h }; det.board = { x: b.x, y: b.y };
    det.hit = { seg: hit.seg, mult: hit.mult, score: hit.score, label: hit.label, wireDist: hit.wireDist, r: hit.r };
    det.conf = Math.min(det.conf, D.tipCap);
    det.reasons.push(dMm < 3 ? `Spitzenmodell: Spitze am Draht, ${dMm.toFixed(1)} mm neben der erkannten, anderes Feld` : `Spitzenmodell: Spitze ${dMm.toFixed(0)} mm woanders als erkannt`);
    det.model.used = true;
    if (r.mass < D.tipMass) det.model.loose = true; // nur dank tipMassLoose übernommen (steht so im Export)
  }

  /**
   * Ein Durchlauf des Spitzenmodells: Streifen aus dem feinen Bild jetzt und davor ab O (Bildpunkt + 0,5) in Richtung dir.
   * P: gefundene Spitze (Bildpunkt + 0,5), i, j: ihre Zelle im Streifen. null: Streifen kaum im Bild.
   */
  tipNetAt(O, dir) {
    const C = TIP_CROP, cur = this.curFine, k = cur.w / this.w, g = cropFrame(this.Hpx, O, dir), strip = new Uint8Array(6 * C.along * C.across);
    // Bild davor: über die Ausrichtung der Erkennung (jetzt → davor, grobe Pixel)
    const T = this.pair && this.pair.T, toRef = T ? (p) => { const q = applyT(T, p.x - 0.5, p.y - 0.5); return { x: q.x + 0.5, y: q.y + 0.5 }; } : null;
    if (!sampleFromImage(cur, g, k, strip, 0) || !sampleFromImage(this.refFine, g, k, strip, 3, toRef)) return null;
    const q = tipFromLogits(this.opts.tipNet.run(strip), C.across, C.along);
    return { pOut: q.pOut, mass: q.mass, i: q.i, j: q.j, P: fromCell(g, q.i, q.j), strip, g };
  }

  /**
   * Spitze jenseits eines steckenden Pfeils (seit v83): Endet ein sehr unsicherer neuer Pfeil (bis alongMaxConf) an einem
   * anderen, schaut seine Spitze oft dahinter wieder hervor. Das Spitzenmodell rechnet dann an Stellen im Abstand
   * alongStepMm entlang der Achse, zuerst wo die Spitze nach der gelernten Pfeillänge läge. Gezählt wird nur ein Punkt,
   * den mindestens alongAgree Durchläufe zeigen, mit etwas Neuem dahinter (Stift) und kaum etwas davor, nicht auf der
   * Spitze eines anderen Pfeils (steckend oder im selben Bild gefunden, dets) und mit passender Pfeillänge. Die
   * Sicherheit bleibt niedrig, das Feld am sichtbaren Ende kommt als Knopf.
   */
  tipAlong(det, dets = []) {
    const o = this.opts, D = DECISION, cur = this.curFine, ref = this.refFine, L = this.lenPrior;
    if (!(o.alongMaxConf > 0) || det.conf > o.alongMaxConf || !o.tipNet || !cur || !ref || cur === ref || ref.w !== cur.w || ref.h !== cur.h || !(cur.w / this.w > 1.15)) return;
    if (!det.far || det.hit.bounce || (det.model && det.model.used) || !L || L.list.length < o.lenMinDarts || !AT_OTHER.test((det.reasons || []).join('|'))) return;
    const now = () => (typeof performance !== 'undefined' ? performance.now() : 0), t0 = now(), mm = this.pxPerMm, C = TIP_CROP;
    const dx = det.tipPx.x - det.far.x, dy = det.tipPx.y - det.far.y, l = Math.hypot(dx, dy);
    if (!(l > 1)) return;
    const u = { x: dx / l, y: dy / l };
    // Pfeillänge bis P gegenüber der gelernten
    const share = (P) => { const e = this.expectedDir(P.x, P.y); return e ? Math.hypot(P.x - det.far.x, P.y - det.far.y) / e.len / (L.v / 100) : NaN; };
    // so weit (mm) vor der gemeldeten Spitze hat der Pfeil den Anteil f der gelernten Länge
    const at = (f) => { let s = 0; while (s < 100 && share({ x: det.tipPx.x + u.x * s * mm, y: det.tipPx.y + u.y * s * mm }) < f) s++; return s; };
    const lo = at(o.alongLen[0]), hi = at(o.alongLen[1]) + 40, mid = Math.max(at(1), o.alongMinMm) + 12, places = [];
    for (let a = 0; a <= Math.min(hi, 88); a += o.alongStepMm) if (a >= lo) places.push(a);
    places.sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid));
    const old = [...(this.segs || []).map((g) => g.tip), ...dets.filter((d) => d !== det).map((d) => d.tipPx)].map((p) => this.boardAt(p)), good = [];
    let runs = 0, best = null;
    for (const a of places) {
      if (runs >= o.alongMax || (runs >= o.alongEmpty && !good.length)) break;
      const q = this.tipNetAt({ x: det.tipPx.x + 0.5 + u.x * a * mm, y: det.tipPx.y + 0.5 + u.y * a * mm }, u);
      if (!q) continue;
      runs++;
      const px = { x: q.P.x - 0.5, y: q.P.y - 0.5 }, b = this.boardAt(px), s = share(px);
      if (!Number.isFinite(b.x) || q.pOut >= 0.5 || q.mass < o.alongMass || !(s >= o.alongLen[0] && s <= o.alongLen[1])) continue;
      const fwd = ((px.x - det.tipPx.x) * u.x + (px.y - det.tipPx.y) * u.y) / mm;
      if (fwd < o.alongMinMm || old.some((p) => Math.hypot(p.x - b.x, p.y - b.y) < D.tipOldMm)) continue;
      let behind = 0, front = 0;
      for (let t = 1; t <= 9; t++) if (widthBehind(q.strip, q.i, q.j, t * C.cellMm) > 0) behind++;
      for (let t = 2; t <= 7; t++) if (widthBehind(q.strip, q.i, q.j, -t * C.cellMm) > 0) front++;
      if (behind / 9 < o.alongBehind || front / 6 > o.alongFront) continue;
      good.push({ px, P: q.P, b, mass: q.mass, fwd, share: s });
      const near = good.filter((g) => Math.hypot(g.b.x - b.x, g.b.y - b.y) <= o.alongNearMm).sort((x, y) => y.mass - x.mass);
      if (near.length >= o.alongAgree && near[0].mass >= D.tipMass) { best = near[0]; break; }
    }
    det.along = { found: !!best, runs, ms: now() - t0, label: null, mm: null, mass: null, share: null };
    if (!best) return;
    const hit = scoreAt(best.b.x, best.b.y);
    Object.assign(det.along, { label: hit.label, mm: best.fwd, mass: best.mass, share: best.share });
    if (hit.label === det.hit.label) return;
    det.extraAlt = [det.hit.label];
    det.detector = det.detector || { tipPx: det.tipPx, board: det.board, label: det.hit.label, conf: det.conf };
    det.tipPx = best.px; det.tip = { x: best.P.x / this.w, y: best.P.y / this.h }; det.board = { x: best.b.x, y: best.b.y };
    det.hit = { seg: hit.seg, mult: hit.mult, score: hit.score, label: hit.label, wireDist: hit.wireDist, r: hit.r };
    det.reasons.push(`Spitzenmodell: Spitze ${Math.round(best.fwd)} mm weiter vorn, jenseits des anderen Pfeils`);
  }

  /** Spitze im feinen Bild nachmessen */
  refineFine(det) {
    const a = det.axis;
    if (!this.curFine || !this.refFine || this.curFine === this.refFine || !a.fineOk) return;
    const r = fineTip({ cur: this.curFine, ref: this.refFine, w: this.w, T: this.pair.T, tip: det.tipPx, dir: a.dir, L: Math.hypot(det.tipPx.x - det.far.x, det.tipPx.y - det.far.y), pxPerMm: this.pxPerMm });
    if (!r) return;
    const mm = Math.hypot(r.tip.x - det.tipPx.x, r.tip.y - det.tipPx.y) / this.pxPerMm;
    r.board = this.boardAt(r.tip); r.move = mm;
    a.fine = r;
    // Nur eine klar sichtbare Spitze vor einem klar sichtbaren Barrel zählt; große Sprünge nur bei sehr klarem Signal
    const expMm = a.tm ? a.tm.mu / this.pxPerMm : ((this.tipRho && this.tipRho.v) || 0.08) * Math.hypot(det.tipPx.x - det.far.x, det.tipPx.y - det.far.y) / this.pxPerMm;
    r.expMm = expMm;
    if (r.strength < 8 || r.m < 2.5 || r.Wb < 4 || r.Wb > 10.5 || mm > (r.strength > 15 ? 9 : 5)) return;
    const b = r.board;
    if (!Number.isFinite(b.x)) return;
    const hit = scoreAt(b.x, b.y);
    // Eine längere Spitze als erwartet, die die grobe Spitze verschiebt, wird nicht übernommen (v24: S5 statt T20). Zeigt
    // sie bei klarem Signal dasselbe Feld, stützt sie aber die Sicherheit – die Spitze bleibt dann, wo sie war (v29: Miss)
    const confirmOnly = r.m > 1.5 * expMm + 2 && mm > 1.5;
    if (confirmOnly && !(r.strength > 25 && hit.label === det.hit.label)) return;
    const fp = (t, bb, h) => this.fieldProbability(t, bb, h, a.dir.x, a.dir.y, 1, { sure: true, sigma: (r.strength > 15 ? 0.6 : 1) * this.pxPerMm, tail: 0, tailWeight: 0, toBoard: (q) => this.boardAt(q) });
    const p = confirmOnly ? { p: Math.min(fp(r.tip, b, hit).p, fp(det.tipPx, det.board, det.hit).p) } : fp(r.tip, b, hit);
    const f0 = Math.max(1e-3, a.pField) ** FIELD_W, ringF = (h, s) => (h.r > 170 && !(s && h.r > 173.5) ? 0.55 : 1);
    det.conf = Math.max(0, Math.min(1, (det.conf / f0 / (a.lift || 1) ** (r.strength > 15 && r.m > 3.5 ? 1 : 0.5) / ringF(det.hit, a.tm && a.tm.clear)) * p.p ** FIELD_W * ringF(hit, r.strength > 15)));
    det.reasons = det.reasons.filter((t) => !/Draht|Spitze kaum|kontrastarmes|knapp außerhalb|außerhalb der Wertung|Form wenig|nicht unterscheidbar|nur teilweise|nur ein kurzes/.test(t));
    if (p.p < WIRE_NEAR) det.reasons.push(p.p < WIRE_DIRECT ? 'direkt am Draht' : 'nahe am Draht');
    if (hit.r > 170 && !(r.strength > 15 && hit.r > 173.5)) det.reasons.push(hit.r < 190 ? 'knapp außerhalb des Doppels' : 'außerhalb der Wertungsfläche');
    if (det.reasons.some((t) => /mehrere neue|zwei Pfeile/.test(t))) det.conf = Math.min(det.conf, 0.55);
    if (det.reasons.some((t) => /hinter einem anderen Pfeil|zu lang für einen Pfeil/.test(t))) det.conf = Math.min(det.conf, 0.5);
    if (confirmOnly) { a.fineConfirm = true; return; }
    det.tipPx = { x: r.tip.x, y: r.tip.y };
    det.tip = { x: (r.tip.x + 0.5) / this.w, y: (r.tip.y + 0.5) / this.h };
    det.board = { x: b.x, y: b.y };
    det.hit = { seg: hit.seg, mult: hit.mult, score: hit.score, label: hit.label, wireDist: hit.wireDist, r: hit.r };
    a.fineUsed = true;
  }

  /** War die Veränderung im Bild davor schon genauso da? (Referenz oder jetziges Bild – woran ist es näher?) */
  settled(px) {
    const { w, h, cur, refImg } = this, p = this.prevFrame, W = w * 4;
    // Versatz zum Bild davor (Stativ schwingt): ganze Pixel an der Scheibe
    const s = this.quickShift(rawOf.get(cur) || cur, p) || { dx: 0, dy: 0 }, off = (s.dy * w + s.dx) * 4;
    let old = 0, all = 0;
    for (let k = 0; k < px.length; k += 2) {
      const i = px[k] * 4, j = i + off, y = (px[k] / w) | 0;
      if (y < 5 || y >= h - 5 || j < W || j + W >= p.length) continue;
      let d = 0, dn = 0, dv = 0;
      for (let c = 0; c < 3; c++) {
        const v = (4 * p[j + c] + p[j + c - 4] + p[j + c + 4] + p[j + c - W] + p[j + c + W]) / 8;
        d += Math.abs(cur[i + c] - refImg[i + c]); dn += Math.abs(v - cur[i + c]); dv += Math.abs(v - refImg[i + c]);
      }
      if (d < 40) continue;
      all += d; if (dv < dn) old += d;
    }
    return all < 300 || old < 0.4 * all;
  }

  /**
   * Gleiche Schärfe für beide Bilder: War der Autofokus bei einem der beiden noch nicht fertig, wird das
   * schärfere weicher gezeichnet (sonst gibt es an allen Kanten Reste). Liefert { a, b, changed }.
   */
  matchSharpness(a, b) {
    const { boardIdx, w, h } = this, step = Math.max(1, Math.floor(boardIdx.length / 12000));
    const energy = (d) => {
      let s = 0;
      for (let k = 0; k < boardIdx.length; k += step) { const i = boardIdx[k] * 4 + 1; s += Math.abs(4 * d[i] - d[i - 4] - d[i + 4] - d[i - w * 4] - d[i + w * 4]); }
      return s;
    };
    let ea = energy(a), eb = energy(b), changed = 0;
    this.sharpRatio = eb > 0 ? ea / eb : 1;
    while (changed < 8 && (ea > 1.12 * eb || eb > 1.12 * ea)) {
      if (ea > eb) { const n = blurOnce(a, w, h), en = energy(n); if (en < eb && eb / en > ea / eb) break; a = n; ea = en; } else { const n = blurOnce(b, w, h), en = energy(n); if (en < ea && ea / en > eb / ea) break; b = n; eb = en; }
      changed++;
    }
    return { a, b, changed };
  }

  /** Zustand für „Erkennung speichern“: aktuelles Bild gegen die leere Scheibe */
  diagnose(img) {
    if (!this.emptyRef || !img || img.width !== this.w || img.height !== this.h) return null;
    const data = softImage(img.data.slice(), this.w, this.h), E = this.alignTo(data, this.emptyRef);
    this.allGone(data, E);
    const M = this.matchSharpness(data, E.img);
    this.buildMask(M.a, M.b, null);
    const comps = this.components();
    return { mask: this.mask.slice(), empty: this.emptyRef,
      text: `Pfeile laut Erkennung ${this.dartsOnBoard}, ${this.status}; Ausrichtung ${E.T.tx.toFixed(2)}/${E.T.ty.toFixed(2)} Maßstab ${(E.T.a || 0).toFixed(5)} Drehung ${(E.T.b || 0).toFixed(5)}${E.ok ? '' : ' (unsicher)'}; Schärfe ${this.sharpRatio.toFixed(2)}, Rauschen ${this.noise}; Flecken ${comps.slice(0, 5).map((c) => c.px.length).join(' ') || 'keine'} (Pfeil ab ${Math.round(this.opts.minDartFraction * this.roi.length)}); weg: ${this.dartMem.map((m) => (m.gone == null ? '?' : Math.round(m.gone * 100) + '%')).join(' ') || '–'}` };
  }

  /** Merkt sich für einen Pfeil, wie seine Pixel vorher und mit ihm aussahen */
  remember(px, conf, T) {
    const n = px.length, before = new Uint8Array(n * 3), after = new Uint8Array(n * 3);
    for (let k = 0; k < n; k++) for (let c = 0; c < 3; c++) { before[k * 3 + c] = this.refImg[px[k] * 4 + c]; after[k * 3 + c] = this.cur[px[k] * 4 + c]; }
    return { px, before, after, conf, T };
  }

  /** Anteil der veränderten Pixel auf schon steckenden Pfeilen, an denen wieder das Bild von vor diesem Pfeil zu sehen ist */
  revealedShare(pixels) {
    const set = new Uint8Array(this.w * this.h), cur = this.cur;
    for (const p of pixels) set[p] = 1;
    let back = 0, all = 0;
    for (const m of this.dartMem) for (let k = 0; k < m.px.length; k++) {
      const p = m.px[k];
      if (!set[p]) continue;
      let d = 0; for (let c = 0; c < 3; c++) d += Math.abs(m.after[k * 3 + c] - m.before[k * 3 + c]);
      if (d < 60) continue;
      let best = Infinity, da = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const i = (p + dy * this.w + dx) * 4;
        if (i < 0 || i + 2 >= cur.length) continue;
        let e = 0; for (let c = 0; c < 3; c++) e += Math.abs(cur[i + c] - m.before[k * 3 + c]);
        if (e < best) best = e;
      }
      for (let c = 0; c < 3; c++) da += Math.abs(cur[p * 4 + c] - m.after[k * 3 + c]);
      all++; if (best < 0.6 * da) back++;
    }
    return { share: all >= 15 ? back / all : 0, n: back };
  }

  /** Sind alle bekannten Pfeile verschwunden? Je Pixel: Ist das Bild jetzt näher an „vorher“ oder an „mit Pfeil“? */
  allGone(data, E, need = 0.75) {
    const T = E.T;
    if (!this.dartMem.length) return false;
    let total = 0, gone = 0, any = false;
    for (const m of this.dartMem) {
      // Verschiebung zwischen damals und jetzt an der Stelle des Pfeils
      const mid = m.px[m.px.length >> 1], cx = mid % this.w, cy = (mid / this.w) | 0, p0 = applyT(m.T, cx, cy), p1 = applyT(T, cx, cy);
      const off = (Math.round(p0.y - p1.y) * this.w + Math.round(p0.x - p1.x)) * 4;
      let back = 0, all = 0;
      for (let k = 0; k < m.px.length; k += 2) {
        const i = m.px[k] * 4 + off;
        if (i < 0 || i + 2 >= data.length) continue;
        let db = 0, da = 0, d = 0, de = 0;
        for (let c = 0; c < 3; c++) { const v = data[i + c], b = m.before[k * 3 + c], a = m.after[k * 3 + c]; db += Math.abs(v - b); da += Math.abs(v - a); d += Math.abs(a - b); de += Math.abs(v - E.img[i + c]); }
        if (d < 45) continue; // kaum Unterschied: sagt nichts aus
        // wieder wie davor – oder wie die leere Scheibe (davor steckte dort evtl. ein anderer Pfeil)
        all += d; if (Math.min(db, de) < 0.6 * da) back += d;
      }
      if (all < 400) continue;
      const isGone = back > need * all;
      m.gone = all ? back / all : 0;
      // jeder sichere Pfeil muss weg sein; unsichere Meldungen (evtl. gar kein Pfeil) blockieren nicht allein
      if (!isGone && (m.conf >= 0.5 || m.open)) return false;
      total += all; if (isGone) { gone += all; any = true; }
    }
    return any && gone >= 0.8 * total;
  }

  /** Anteil der Scheibe, der wie das ausgerichtete Leerbild aussieht (eine Hand verdeckt nur einen Teil) */
  matchShare(a, b) {
    const { boardIdx, w } = this, s = w * 4, tol = 1;
    let n = 0, same = 0;
    for (let k = 0; k < boardIdx.length; k += 4) {
      const i = boardIdx[k] * 4; n++;
      if (Math.max(tolDev(a, b, i, s, tol), tolDev(a, b, i + 1, s, tol), tolDev(a, b, i + 2, s, tol)) < 24) same++;
    }
    return n ? same / n : 0;
  }

  /** Grobe Vorprüfung ohne Ausrichten: Sehen die meisten Pfeilpixel jedes sicheren Pfeils aus wie ohne Pfeil (±3 px)? */
  vanishedNow(data) {
    for (const m of this.dartMem) {
      if (m.conf < 0.5 && !m.open && this.dartMem.length > 1) continue;
      let back = 0, all = 0;
      const step = Math.max(1, Math.floor(m.px.length / 250));
      for (let k = 0; k < m.px.length; k += step) {
        let d = 0, best = Infinity, da = 0;
        for (let c = 0; c < 3; c++) d += Math.abs(m.after[k * 3 + c] - m.before[k * 3 + c]);
        if (d < 60) continue;
        const i0 = m.px[k] * 4;
        for (let dy = -2; dy <= 2; dy += 2) for (let dx = -2; dx <= 2; dx += 2) {
          const i = i0 + (dy * this.w + dx) * 4;
          if (i < 0 || i + 2 >= data.length) continue;
          let e = 0; for (let c = 0; c < 3; c++) e += Math.abs(data[i + c] - m.before[k * 3 + c]);
          if (e < best) best = e;
        }
        for (let c = 0; c < 3; c++) da += Math.abs(data[i0 + c] - m.after[k * 3 + c]);
        all++; if (best < 0.6 * da) back++;
      }
      if (all >= 20 && back < 0.6 * all) return false;
    }
    return true;
  }

  /** Schnelle Vorprüfung: Sieht mindestens ein Drittel der bekannten Pfeilpixel wieder aus wie die leere Scheibe? */
  vanished(a, empty) {
    let n = 0, gone = 0;
    const s = this.w * 4, tol = this.opts.edgeTolerance;
    for (const px of this.dartPx) for (let k = 0; k < px.length; k += 3) {
      const i = px[k] * 4;
      const d = Math.max(tolDev(a, empty, i, s, tol), tolDev(a, empty, i + 1, s, tol), tolDev(a, empty, i + 2, s, tol));
      n++; if (d < 18) gone++;
    }
    return n < 20 || gone > n / 3;
  }

  /** Alle Pfeile eines Spielers zeigen im Bild meist in eine ähnliche Richtung – das lernt die Erkennung mit */
  learnDirection(det) {
    // Länge der Stahlspitze nur aus klar sichtbaren Spitzen lernen
    const tm = det.axis.tm;
    if (tm && tm.clear && det.conf >= 0.6 && tm.ratio > 0.04 && tm.ratio < 0.28) {
      const r = this.tipRho || (this.tipRho = { v: 0.08, n: 0 });
      const k = r.n < 3 ? 1 / (r.n + 1.5) : 0.2;
      // Median statt Mittel: Einzelne Messungen laufen an Fasern oder Drähten zu weit
      r.list = [...(r.list || []), tm.ratio].slice(-15);
      const l = [...r.list, 0.08, 0.08].sort((p, q) => p - q);
      r.v = l.length % 2 ? l[l.length >> 1] : (l[l.length / 2 - 1] + l[l.length / 2]) / 2;
      r.lum = r.lum == null ? tm.lum : r.lum + k * (tm.lum - r.lum);
      r.w = r.w == null ? tm.Wb : r.w + k * (tm.Wb - r.w);
      r.n++;
    }
    if (det.conf < 0.6 || det.axis.elong < 2.5) return;
    const vx = det.far.x - det.tipPx.x, vy = det.far.y - det.tipPx.y, l = Math.hypot(vx, vy);
    if (l < 10) return;
    const d = this.dirPrior || (this.dirPrior = { x: 0, y: 0, n: 0 });
    d.x = d.x * 0.8 + vx / l; d.y = d.y * 0.8 + vy / l; d.n++;
    // Länge der Pfeile (Spitze bis Flight-Ende) im Verhältnis zu einem senkrecht steckenden 100-mm-Pfeil an dieser Stelle,
    // nur aus sicheren, ganz sichtbaren Pfeilen (seit v41; für die Knöpfe bei verdeckter Spitze)
    if (det.conf >= 0.85 && !/anderen Pfeil|verdeckt|teilweise sichtbar|kurzes Stück|Pfeilgruppe|kaum vom Untergrund|Flight|Richtung/.test((det.reasons || []).join('|'))) {
      const e = this.expectedDir(det.tipPx.x, det.tipPx.y);
      if (e && e.len > 1) {
        const r = this.lenPrior || (this.lenPrior = { v: 0, list: [] });
        r.list = [...r.list, (100 * l) / e.len].slice(-15);
        const sl = [...r.list].sort((p, q) => p - q);
        r.v = sl.length % 2 ? sl[sl.length >> 1] : (sl[sl.length / 2 - 1] + sl[sl.length / 2]) / 2;
      }
    }
  }

  getModel() { return { dir: this.dirPrior ? { ...this.dirPrior } : null, rho: this.tipRho ? { ...this.tipRho } : null, len: this.lenPrior ? { v: this.lenPrior.v, list: [...this.lenPrior.list] } : null }; }
  setModel(m) {
    // bis v22 wurde die Spitzenlänge als Mittel gelernt (eher zu lang): nur das Aussehen des Barrels übernehmen
    if (m && m.rho && m.rho.v > 0.04 && m.rho.v < 0.28) this.tipRho = m.rho.list ? { ...m.rho, list: [...m.rho.list], n: Math.min(m.rho.n, 10) } : { v: 0.08, n: 2, lum: m.rho.lum, w: m.rho.w };
    if (m && m.dir && m.dir.n >= 2) this.dirPrior = { ...m.dir, n: Math.min(m.dir.n, 10) };
    if (m && m.len && Array.isArray(m.len.list) && m.len.list.length) this.lenPrior = { v: m.len.v, list: [...m.len.list] };
  }

  /**
   * Verdeckte Spitze aus der gelernten Pfeillänge schätzen: entlang der Achse über das sichtbare Ende hinaus, bis der
   * Abstand zum Flight-Ende der gelernten Länge entspricht (mindestens DETECTOR.lenMinDarts sichere Pfeile gelernt).
   * Streut je nach Neigung des Pfeils stark (gemessen ±20 %), daher nur für die Knöpfe. Liefert { px, mm } oder null.
   */
  hiddenTipEstimate(ev) {
    const r = this.lenPrior, need = this.opts.lenMinDarts;
    if (!r || r.list.length < need || !ev.far || !ev.tipPx || !ev.axis || !ev.axis.dir) return null;
    const fx = ev.axis.dir.x, fy = ev.axis.dir.y, maxS = 80 * this.pxPerMm;
    for (let s = 0; s <= maxS; s += 0.5) {
      const P = { x: ev.tipPx.x + fx * s, y: ev.tipPx.y + fy * s }, e = this.expectedDir(P.x, P.y);
      if (!e) return null;
      if (Math.hypot(ev.far.x - P.x, ev.far.y - P.y) >= (r.v / 100) * e.len) return s / this.pxPerMm > 3 ? { px: P, mm: s / this.pxPerMm } : null;
    }
    return null;
  }

  /** Gelernte Pfeilrichtung (Spitze → Flight) oder null */
  priorDir() {
    const d = this.dirPrior;
    if (!d || d.n < 2) return null;
    const l = Math.hypot(d.x, d.y), max = (1 - 0.8 ** Math.min(d.n, 30)) / 0.2;
    if (l < 0.6 * max) return null; // Richtungen streuen zu stark
    return { x: d.x / l, y: d.y / l };
  }

  /** a = aktuelles Bild, b = ausgerichtete Referenz; vac = ausgerichtetes Bild der leeren Scheibe */
  buildMask(a, b, vac = null) {
    this.cur = a; this.refImg = b; this.darkPx = null;
    const { diff, mask, roi, w } = this;
    const s = w * 4;
    diff.fill(0); mask.fill(0);
    if (!this.shade || this.shade.length !== diff.length) this.shade = new Uint8Array(diff.length); else this.shade.fill(0);
    const shade = this.shade;
    const tol = this.opts.edgeTolerance;
    const hist = new Uint32Array(256);
    let hn = 0;
    for (let k = 0; k < roi.length; k++) {
      const p = roi[k], i = p * 4;
      // Differenz: Mittel und stärkster Farbkanal (silber vor Creme unterscheidet sich fast nur im
      // Blauanteil, schwarz vor dunkelgrün fast nur im Grünanteil – das Mittel würde das verwässern)
      const inNoise = k % 7 === 0;
      if (!inNoise) {
        // Obergrenze ohne Kantentoleranz: fast alle Pixel sind unverändert und damit schon erledigt
        const r = Math.abs(a[i] - b[i]), g = Math.abs(a[i + 1] - b[i + 1]), l = Math.abs(a[i + 2] - b[i + 2]);
        const m = r > g ? (r > l ? r : l) : g > l ? g : l, up = ((r + g + l) / 3 + m) / 2;
        if (up < 4) { diff[p] = 0.6 * up; continue; }
      }
      const er = tolDev(a, b, i, s, tol), eg = tolDev(a, b, i + 1, s, tol), eb = tolDev(a, b, i + 2, s, tol);
      const d = ((er + eg + eb) / 3 + Math.max(er, eg, eb)) / 2;
      if (d < 4) { diff[p] = d; if (inNoise) { hist[diff[p]]++; hn++; } continue; }
      if (inNoise) { hist[d > 255 ? 255 : d | 0]++; hn++; }
      // Schatten: leicht abgedunkelt bei unveränderter Farbe → gehört nicht zum Pfeil
      // (Raumlicht-Schatten werden gemerkt: Dort wird die Spitze nicht im Original weiterverfolgt)
      const sh = d > 6 ? isShadowAt(a, b, i, s) : 0;
      if (sh) { diff[p] = 0; if (sh === 2) shade[p] = 1; continue; }
      // Freigewordene Stelle (ein angestoßener Pfeil hat sich bewegt): Hier sieht das Bild wieder
      // aus wie die leere Scheibe – das gehört nicht zum neuen Pfeil
      if (vac && d > 10) {
        const ve = (tolDev(a, vac, i, s, tol) + tolDev(a, vac, i + 1, s, tol) + tolDev(a, vac, i + 2, s, tol)) / 3;
        if (ve < 0.35 * d && ve < 14) { diff[p] = 0; continue; }
      }
      diff[p] = d > 255 ? 255 : d;
    }
    // Rauschpegel (Median der Differenz – fast alle Pixel sind unverändert): Schwelle daran
    // anpassen, damit kontrastarme Teile (silber vor Creme, schwarz vor dunklem Grün) sichtbar
    // bleiben, ohne dass Rauschen als Pfeil zählt
    let med = 0, below = 0;
    for (let acc = 0; med < 255; med++) { below = acc; acc += hist[med]; if (acc >= hn / 2) break; }
    this.noise = med;
    // auf Hundertstel (seit v65, nur für den Export): innerhalb der Stufe gleichmäßig verteilt angenommen
    this.noiseFine = hist[med] ? Math.round((med + (hn / 2 - below) / hist[med]) * 100) / 100 : med;
    const thrMean = Math.min(this.opts.diffThreshold, Math.max(this.opts.minDiffThreshold, 4 * med + 2));
    this.maskThr = thrMean;
    this.lowThr = Math.min(18, Math.max(10, 3.5 * med + 2));
    let count = 0, outer = 0;
    const inside = this.inside, quad = [0, 0, 0, 0], c0 = this.boardMid || { x: 0, y: 0 };
    for (let k = 0; k < roi.length; k++) {
      const p = roi[k];
      // die Bilder sind schon geglättet, hier nur noch einzelne Ausreißer unterdrücken
      if (2 * diff[p] + diff[p - w] + diff[p - 1] + diff[p + 1] + diff[p + w] > 6 * thrMean) {
        mask[p] = 1; count++;
        if (!inside[p]) { outer++; quad[(p % w > c0.x ? 1 : 0) + ((p / w | 0) > c0.y ? 2 : 0)]++; }
      }
    }
    // veränderte Bildpunkte neben der Scheibe (ab 222 mm), gesamt und je Viertel um die Scheibe, für rimMode (seit v69)
    this.maskOuter = outer; this.maskOuterQ = quad;
    return count;
  }

  /**
   * Anteil der Pixel, die sich nicht durch minimal verschobene oder anders scharfe Kanten erklären lassen:
   * Ihre Farbe kommt in der 5×5-Umgebung der Referenz nicht vor. Kantenreste ≈ 0, Pfeile deutlich mehr.
   */
  unexplained(px, inside = this.inside) {
    const { w, cur, refImg } = this, step = Math.max(1, Math.floor(px.length / 300)), M = 10;
    let n = 0, out = 0;
    for (let k = 0; k < px.length; k += step) {
      const i = px[k] * 4; n++;
      for (let c = 0; c < 3; c++) {
        const v = cur[i + c];
        let lo = 255, hi = 0;
        const r = inside[px[k]] ? 2 : 4; // LED-Arme liegen näher an der Kamera und verschieben sich stärker
        for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) { const q = refImg[i + c + (dy * w + dx) * 4]; if (q < lo) lo = q; if (q > hi) hi = q; }
        if (v < lo - M || v > hi + M) { out++; break; }
      }
    }
    return n ? out / n : 0;
  }

  /**
   * Verschobener Gegenstand neben der Scheibe (seit v51): Lässt sich der Fleck durch eine einzige Verschiebung der
   * Referenz um bis zu movedMaxMm erklären, ist nichts Neues hinzugekommen. Echter Fall (Export v50): Die Halterung des
   * LED-Rings verrutschte beim Ziehen um 7 px und zählte als Pfeil (Miss); sie hielt danach auch „Scheibe leer“ auf.
   * Ein neuer Pfeil, auch sein Flight neben der Scheibe, steht so nirgends in der Referenz. Stellen steckender Pfeile
   * zählen nicht als Erklärung (ein neuer Flight direkt neben einem gleichen alten bleibt neu), die Scheibe bis 230 mm
   * auch nicht: Sie bewegt sich nie gegen die Referenz, und ihr schwarzer Rand „erklärte“ sonst jeden gleichförmig
   * schwarzen Flight knapp neben ihr (Simulation, Reihe 3101; die echte Halterung lag ganz außerhalb, 229–383 mm).
   */
  movedObject(px) {
    const { w, h, cur, refImg, occ, onBoard } = this;
    if (!this.opts.movedMaxMm || !cur || !refImg || !this.pxPerMm) return false;
    const S = Math.max(6, Math.min(24, Math.round(this.opts.movedMaxMm * this.pxPerMm)));
    const step = Math.max(1, Math.floor(px.length / 150)), M = 14;
    const sx = [], sy = [];
    for (let k = 0; k < px.length; k += step) { sx.push(px[k] % w); sy.push((px[k] / w) | 0); }
    const n = sx.length, maxOut = this.opts.movedResidual * n;
    // Schritt 2: der Vergleich lässt ±1 px zu, so ist jede ganzzahlige Verschiebung abgedeckt
    for (let dy = -S; dy <= S; dy += 2) for (let dx = -S; dx <= S; dx += 2) {
      let out = 0;
      for (let k = 0; k < n && out <= maxOut; k++) {
        const x = sx[k] + dx, y = sy[k] + dy;
        if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) { out++; continue; }
        const q = y * w + x;
        if ((occ && occ[q]) || (onBoard && onBoard[q])) { out++; continue; }
        const i = (sy[k] * w + sx[k]) * 4;
        let hit = false;
        for (let e = -1; e <= 1 && !hit; e++) for (let f = -1; f <= 1 && !hit; f++) {
          const j = (q + e * w + f) * 4;
          if (Math.abs(cur[i] - refImg[j]) <= M && Math.abs(cur[i + 1] - refImg[j + 1]) <= M && Math.abs(cur[i + 2] - refImg[j + 2]) <= M) hit = true;
        }
        if (!hit) out++;
      }
      if (out <= maxOut) return true;
    }
    return false;
  }

  /**
   * Ring verdreht (seit v69, Export v68): Scheibe leer und neben ihr viel verändert. Dann gilt die Halterung am Rand
   * (bis 222 mm) nicht als Fleck auf der Scheibe, sondern wird wie die Arme daneben geprüft (insideNear statt inside).
   */
  rimMode() {
    if (!this.insideNear || this.dartsOnBoard || !this.maskOuterQ || !(this.maskOuter >= this.opts.rimOuterMin * this.roi.length)) return false;
    // rundum: in mindestens drei der vier Viertel um die Scheibe (ein einzelner Pfeil neben der Scheibe liegt in einem)
    const q = this.opts.rimQuadMin * this.roi.length;
    return this.maskOuterQ.filter((n) => n >= q).length >= 3;
  }

  /** Zusammenhängende Regionen der Maske, größte zuerst */
  components() {
    const { mask, w, h } = this;
    const near = this.rimMode() ? this.insideNear : this.inside;
    const seen = new Uint8Array(w * h);
    const comps = [];
    const stack = new Int32Array(w * h);
    for (let k = 0; k < this.roi.length; k++) {
      const start = this.roi[k];
      if (!mask[start] || seen[start]) continue;
      let sp = 0; stack[sp++] = start; seen[start] = 1;
      const px = [];
      let minX = w, minY = h, maxX = 0, maxY = 0;
      while (sp) {
        const p = stack[--sp];
        px.push(p);
        const x = p % w, y = (p / w) | 0;
        if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const q = p + dy * w + dx;
          if (q >= 0 && q < w * h && mask[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; }
        }
      }
      if (px.length < 12) continue;
      // Neben der Scheibe (LED-Arme, Wand) müssen Veränderungen eindeutig neu sein: Die Arme liegen näher an der
      // Kamera und verschieben sich beim Wackeln stärker. Herausragende Flights sind klar neu.
      let inside = 0;
      for (const p of px) inside += near[p];
      if (this.unexplained(px, near) >= (inside >= 12 ? this.opts.minUnexplained : this.opts.minUnexplainedOut) && !(inside < 12 && this.movedObject(px))) comps.push({ px, bbox: { minX, minY, maxX, maxY } });
    }
    return comps.sort((a, b) => b.px.length - a.px.length);
  }

  /** Besuch an der Scheibe vergessen (seit v53) */
  clearPull() { this.pullPre = null; this.pullT = null; this.pullAge = 0; this.pullFrames = 0; this.calmSeen = false; this.pullTook = false; }

  /**
   * Jetzt prüfen, ob ein Fleck ein gezogener alter Pfeil ist (seit v53)? Nur kurz nach einem Besuch an der Scheibe
   * (pulledWindow Bilder nach dem ersten ruhigen Bild danach; ein neuer Pfeil braucht länger: zurück zur Wurflinie, werfen)
   * und nur, solange kein Pfeil bekannt ist. Mit Entnahme reichen pulledMinTake Bilder mit großer Bewegung in diesem Besuch (seit der letzten Ruhe), ohne
   * (Pfeile steckten schon beim Kamerastart und werden vor dem ersten Wurf gezogen) braucht es pulledMinFree.
   */
  pullCheckDue() {
    const o = this.opts;
    return !!(o.absorbPulled && this.pullPre && this.pullT && this.emptyRef && !this.dartsOnBoard && !this.awaitingTakeout && this.pullAge <= o.pulledWindow &&
      this.pullFrames >= (this.pullTook ? o.pulledMinTake : o.pulledMinFree));
  }

  /**
   * Steckte ein Pfeil schon, bevor die Erkennung ihr erstes Bild hatte (Kamerastart, „Kamera stellt scharf“), ist er Teil
   * des Leerbilds. Wird er mitgezogen, fehlt er danach gegenüber dem Leerbild: Bis v52 wurde das als neuer Pfeil gezählt
   * (Phantom, Spieltest 06.12.2026). Ein solcher Fleck hat sich beim Besuch an der Scheibe verändert (anders als im Bild
   * davor, pullPre), bewegt sich nicht mehr und sah schon im ersten ruhigen Bild nach dem Besuch so aus (pullT, gemerkt in
   * process(), egal was die Auswertung findet; ein danach geworfener Pfeil ist darin nicht zu sehen). Dann wird er in
   * Referenz und Leerbild übernommen. Nicht das Bild der Entnahme: Die wird oft schon erkannt, während die Hand noch vor
   * den Pfeilen ist. Steckt ein nie erkannter Pfeil noch (nicht gezogen), war er schon vorher da und bleibt wie bisher.
   */
  absorbPulled(data, raw) {
    if (!this.pullT) return false; // noch kein ruhiges Bild nach dem Besuch
    const { w, h } = this, P = this.alignTo(data, this.pullPre), Q = this.alignTo(data, this.pullT);
    if (!P.ok || !Q.ok) return false;
    const sel = new Uint8Array(w * h);
    let any = false;
    for (const d of this.analyse(3)) {
      const px = d.pixelList;
      if (this.prevFrame && !this.settled(px)) continue; // bewegt sich noch (Hand)
      if (this.differShare(data, P.img, px) < this.opts.pulledChanged) continue; // schon vor dem Besuch so: steckt noch
      if (this.differShare(data, Q.img, px) > this.opts.pulledNewMax) continue; // erst nach dem ersten ruhigen Bild dazugekommen: neuer Pfeil
      any = true;
      for (const p of px) for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const q = p + dy * w + dx; if (q >= 0 && q < w * h) sel[q] = 1; }
    }
    if (!any) return false;
    this.patchRefs(sel, data, raw);
    return true;
  }

  /**
   * Ein alter Pfeil steckt nach der Entnahme noch (seit v63). Echter Fall (Export 07.12.2026, v54, rdf5j → ap5if → kvhzq):
   * Der dritte Pfeil wurde nicht erkannt und von Hand eingetragen. Beim Ziehen waren die zwei bekannten zuerst weg, also galt
   * die Entnahme; der dritte steckte noch, sah „neu“ aus und kam über absorbPulled ins Leerbild. Folgen: Der nächste erste Pfeil
   * (S1) zählte am alten Platz als S20, und die Entnahme danach wurde gar nicht mehr erkannt (71 s Pause).
   * Jetzt: Sieht ein Fleck nach der Entnahme genauso aus wie vor dem Ziehen (oldRefs), ist er ein alter Pfeil. Er kommt nur in
   * die Referenz, nicht ins Leerbild. Wird er gezogen, sieht die Stelle wieder wie das Leerbild aus und zählt nicht.
   * Gilt nur, bis die Scheibe einmal leer war. Liefert true, wenn etwas übernommen wurde.
   * Seit v68 (ghostGuard, Export v67): oldRefs enthält auch das Bild vor dem ersten Pfeil der Aufnahme (in 6pqs3 verdeckte ein
   * Pfeil die Stelle vor dem Ziehen, danach zählte der Geist eines gezogenen Pfeils als D1 92 %). Bleibt derselbe Fleck nach
   * der nächsten Entnahme wieder übrig (ghostRepeat), kommt er auch ins Leerbild: Dann ist das Leerbild dort falsch (im Export
   * v67 viermal hintereinander derselbe Geist), oder ein Pfeil steckt seit zwei Aufnahmen und gehört praktisch zur Scheibe.
   */
  leftOver(data, raw) {
    const old = this.oldRefs;
    if (!this.opts.leftOver || !old || !old.length || this.dartsOnBoard || this.awaitingTakeout) return false;
    const { w, h } = this, sel = new Uint8Array(w * h);
    const before = old.map((img) => this.alignTo(data, img)).filter((A) => A.ok);
    let any = false;
    for (const d of before.length ? this.analyse(3) : []) {
      const px = d.pixelList;
      if (this.prevFrame && !this.settled(px)) continue; // bewegt sich noch (Hand)
      if (!before.some((A) => this.differShare(data, A.img, px) <= this.opts.pulledNewMax)) continue; // vorher nicht da: neu
      any = true;
      for (const p of px) for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const q = p + dy * w + dx; if (q >= 0 && q < w * h) sel[q] = 1; }
    }
    if (!any) return false;
    if (this.opts.ghostGuard) {
      const prev = this.leftPrev;
      let n = 0, both = 0;
      if (prev) for (let p = 0; p < sel.length; p++) if (sel[p]) { n++; if (prev[p]) both++; }
      if (n && both >= this.opts.ghostRepeat * n) {
        this.patchRefs(sel, data, raw, true);
        this.leftPrev = null;
        this.note('übrig gebliebener Fleck wie nach der letzten Entnahme: ins Leerbild');
        return true;
      }
      const acc = sel.slice();
      if (this.leftSel) for (let p = 0; p < acc.length; p++) { if (this.leftSel[p]) acc[p] = 1; }
      this.leftSel = acc;
    }
    this.patchRefs(sel, data, raw, false);
    return true;
  }

  /** Anteil der Fleckpunkte px, an denen das aktuelle Bild deutlich vom (ausgerichteten) Bild img abweicht */
  differShare(data, img, px) {
    let n = 0, k = 0;
    for (let i = 0; i < px.length; i += 2) { const p = px[i] * 4; k++; if (Math.abs(data[p] - img[p]) + Math.abs(data[p + 1] - img[p + 1]) + Math.abs(data[p + 2] - img[p + 2]) >= 40) n++; }
    return k ? n / k : 0;
  }

  /**
   * Kleine Veränderung nur neben der Scheibe (seit v59). Echter Fall (Nutzer, 09.12.2026, gegen den Bot): Am Anfang jeder
   * eigenen Aufnahme stand schon ein Miss, bevor geworfen wurde; einmal blieb die Entnahme aus, bis „Pfeile entfernt“ zweimal
   * gedrückt wurde (neues Leerbild). Nachgestellt: Eine Halterung des LED-Rings dreht sich um wenige Grad (eine reine
   * Verschiebung erklärt movedObject seit v51). Der Fleck zählte als Miss, verdrängte den nächsten echten Pfeil und war beim
   * Ziehen nie „weg“: Die Erkennung wartete für immer, und nach jeder Entnahme fand sie ihn gegen das alte Leerbild wieder
   * (während der Bot wirft, als wartender Pfeil, dann Dart 1 des Spielers). Jetzt: Liegen alle Flecken ganz neben der
   * Scheibe (keiner mit 12 Bildpunkten bis 222 mm) und stehen still, werden sie lagerichtig in Referenz und Leerbild
   * übernommen. Ein neuer Pfeil auf der Scheibe hat immer einen Fleck auf ihr (Spitze, Barrel); ein echter Pfeil neben der
   * Scheibe ist ein Miss und zählt beim Ziehen als Abpraller (0), wie ein nicht erkannter. Liefert true, wenn übernommen.
   */
  absorbOutsideOnly(data, raw) {
    if (!this.opts.absorbOutsideOnly || !this.ref || !this.emptyRef) return false;
    const { w, h, inside, occ, mask, roi } = this;
    // schnelle Vorprüfung: ohne veränderte Stelle neben der Scheibe gibt es keinen Fleck mit weniger als 12 Bildpunkten auf
    // ihr (jeder hat mindestens 12); der Normalfall, spart das zweite Bilden der Flecken
    let out = false;
    for (let k = 0; k < roi.length && !out; k++) { const p = roi[k]; if (mask[p] && !inside[p]) out = true; }
    if (!out) return false;
    const comps = this.components();
    if (!comps.length) return false;
    const ins = comps.map((c) => { let n = 0; for (const p of c.px) n += inside[p]; return n; });
    // Fällt die Veränderung neben der Scheibe mit einem neuen Pfeil in dieselbe Auswertung (Einschlag erschüttert den
    // Ring), nur Flecken weit genug weg von ihm: Der Flight eines neuen Pfeils kann über den Rand ragen. Ebenso nicht in der
    // Nähe steckender Pfeile (ein neuer, dessen Barrel hinter ihnen verdeckt ist, zeigte nur noch seinen Flight).
    const gap = Math.round((this.opts.outsideGapMm || 60) * (this.pxPerMm || 1));
    const wide = (b) => ({ x0: Math.max(0, b.minX - gap), y0: Math.max(0, b.minY - gap), x1: Math.min(w - 1, b.maxX + gap), y1: Math.min(h - 1, b.maxY + gap) });
    const meets = (a, b) => a.x0 <= b.maxX && b.minX <= a.x1 && a.y0 <= b.maxY && b.minY <= a.y1;
    const nearOld = (a) => { if (!occ) return false; for (let y = a.y0; y <= a.y1; y++) for (let x = a.x0; x <= a.x1; x++) if (occ[y * w + x]) return true; return false; };
    const board = comps.filter((c, k) => ins[k] >= 12);
    const take = comps.filter((c, k) => { if (ins[k] >= 12) return false; const a = wide(c.bbox); return !board.some((o) => meets(a, o.bbox)) && !nearOld(a); });
    if (!take.length) return false;
    if (this.prevFrame && !take.every((c) => this.settled(c.px))) return false; // bewegt sich noch (Person, Hand)
    const sel = new Uint8Array(w * h);
    for (const c of take) for (const p of c.px) {
      sel[p] = 1;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const q = p + dy * w + dx; if (q >= 0 && q < w * h && !inside[q]) sel[q] = 1; }
    }
    this.patchRefs(sel, data, raw);
    return true;
  }

  /** Stellen sel (Bildpunkte des aktuellen Bilds) lagerichtig in Leerbild und Referenz übernehmen (seit v53); empty = false: nur in die Referenz */
  patchRefs(sel, data, raw, empty = true) {
    const { w, h } = this;
    const patch = (soft, rawImg) => {
      // aktuelles Bild in die Lage dieser Referenz bringen (Stativ wackelt); sel ist um 2 px erweitert
      const A = this.alignTo(soft, data), ws = A.img, wr = A.ok ? warpRef(soft, raw, A.T, w, h, this.roi) : raw;
      const s = soft.slice(), r = (rawImg || soft).slice();
      for (let p = 0; p < w * h; p++) if (sel[p]) { const i = p * 4; for (let c = 0; c < 3; c++) { s[i + c] = ws[i + c]; r[i + c] = wr[i + c]; } }
      rawOf.set(s, r);
      return { s, r };
    };
    if (!empty) { const f = patch(this.ref, this.refRaw); this.ref = f.s; this.refRaw = f.r; return; }
    const same = this.ref === this.emptyRef;
    const e = patch(this.emptyRef, rawOf.get(this.emptyRef));
    this.emptyRef = e.s;
    if (same) { this.ref = e.s; this.refRaw = e.r; } else { const f = patch(this.ref, this.refRaw); this.ref = f.s; this.refRaw = f.r; }
  }

  /**
   * Große Veränderung nur neben der Scheibe (seit v52). Echter Fall (Export v50, Aufnahme f7vq8): Der LED-Ring wurde stark
   * verschoben, neben der Scheibe änderten sich 11 % der Umgebung, auf der Scheibe ohne Pfeile nur 0,25 %; zusammen über
   * maxDartFraction. Bis v51 wurde das nach drei Bildern als „Lichtveränderung“ ganz zur neuen Referenz, samt zwei frisch
   * geworfenen Pfeilen (gingen verloren). Jetzt: Flecken der Maske, die höchstens zu outsideBoardShare auf der Scheibe
   * liegen, werden aus dem aktuellen Bild in Referenz und Leerbild übernommen (die Scheibe bleibt, wie sie war), wenn der
   * Rest höchstens so groß ist wie Pfeile sein können. Liefert true, wenn übernommen wurde (Maske dann neu bauen).
   */
  absorbSurroundings(data, raw) {
    if (!this.opts.absorbOutside || !this.ref || !this.emptyRef) return false;
    const { mask, w, h, inside, roi } = this;
    const seen = new Uint8Array(w * h), stack = new Int32Array(w * h), take = [];
    let rest = 0;
    for (let k = 0; k < roi.length; k++) {
      const start = roi[k];
      if (!mask[start] || seen[start]) continue;
      let sp = 0, ins = 0; stack[sp++] = start; seen[start] = 1;
      const px = [];
      while (sp) {
        const p = stack[--sp];
        px.push(p); ins += inside[p];
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const q = p + dy * w + dx;
          if (q >= 0 && q < w * h && mask[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; }
        }
      }
      if (ins <= this.opts.outsideBoardShare * px.length) take.push(px); else rest += px.length;
    }
    if (!take.length || rest > this.opts.maxDartFraction * roi.length) return false;
    // übernehmen: Fleck plus 2 px Rand daneben (Kantenreste), auf der Scheibe nur die Bildpunkte des Flecks selbst
    const sel = new Uint8Array(w * h);
    for (const px of take) for (const p of px) {
      sel[p] = 1;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const q = p + dy * w + dx; if (q >= 0 && q < w * h && !inside[q]) sel[q] = 1; }
    }
    const patch = (soft, rawImg) => {
      const s = soft.slice(), r = (rawImg || soft).slice();
      for (let p = 0; p < w * h; p++) if (sel[p]) { const i = p * 4; for (let c = 0; c < 3; c++) { s[i + c] = data[i + c]; r[i + c] = raw[i + c]; } }
      rawOf.set(s, r);
      return { s, r };
    };
    const same = this.ref === this.emptyRef;
    const e = patch(this.emptyRef, rawOf.get(this.emptyRef));
    this.emptyRef = e.s;
    if (same) { this.ref = e.s; this.refRaw = e.r; } else { const f = patch(this.ref, this.refRaw); this.ref = f.s; this.refRaw = f.r; }
    return true;
  }

  /** Veränderungen → Pfeile (meist einer; mehrere, wenn zwischendurch nicht ausgewertet werden konnte) */
  analyse(maxDarts = 1) {
    const minPx = this.opts.minDartFraction * this.roi.length;
    // Teilstücke, die nur Schatten sind (schwach und nur abgedunkelt), zählen weder als Pfeil noch als Veränderung
    // (gemerkt in darkPx: Dort wird auch die Spitze nicht weiterverfolgt)
    const comps = this.components();
    this.darkPx = null;
    for (const c of comps) {
      if (!(c.dark = this.darkOnlyPart(c.px))) continue;
      if (!this.darkPx) { if (!this.darkBuf || this.darkBuf.length !== this.diff.length) this.darkBuf = new Uint8Array(this.diff.length); else this.darkBuf.fill(0); this.darkPx = this.darkBuf; }
      for (const p of c.px) this.darkPx[p] = 1;
    }
    // pfeilgroßer Fleck, der nur eine Lichtänderung auf weißem Grund ist (seit v60): weder Pfeil noch Teil eines Pfeils
    let rest = comps.filter((c) => !c.dark && !(c.px.length >= 0.4 * minPx && this.lightOnlyPart(c.px)));
    const groups = [];
    while (rest.length && groups.length < maxDarts) {
      if (rest[0].px.length < (groups.length ? 1.2 : 0.4) * minPx) break;
      const g = this.mergeParts(rest);
      rest = rest.filter((c) => !g.merged.includes(c));
      if (g.pixels.length >= minPx) groups.push(g); else if (groups.length) break;
    }
    const dets = [];
    const first = groups[0];
    let firstDet = null;
    // seit v76: Ist der erste Fund nur der verdrehte Flight eines steckenden Pfeils, zählt er nicht, wenn im selben Bild ein echter
    // neuer Pfeil zu sehen ist; der zählt dann wie allein
    const kf = this.opts.knockFlightConf, knocked = (d) => kf > 0 && !this.revealing && this.dartsOnBoard > 0 && !!d && d.conf <= kf && d.reasons.includes('evtl. nur ein angestoßener Pfeil');
    for (const g of groups) {
      // weitere Gruppen nur, wenn sie wirklich wie ein eigener Pfeil aussehen
      // Ausnahme seit v63: langes, schmales Stück = Barrel mit Spitze, dessen Flight mit dem Flight des ersten Pfeils
      // zusammenhängt (echter Export v54, 41koa: S20 unter D1, 16 % der Bildpunkte, ging verloren)
      const barrelOnly = g !== first && g.pixels.length < 0.3 * first.pixels.length;
      if (barrelOnly && !(this.opts.secondBarrelElong > 0 && !this.revealing)) continue;
      const atOld = this.occ && this.dartsOnBoard > 0 ? g.pixels.filter((p) => this.occ[p]).length / g.pixels.length : 0;
      // eher ein angestoßener alter Pfeil. Ausnahme seit v55: Der erste Fund liegt neben der Scheibe (dort kostet ein
      // verlorener Pfeil nichts, er zählt beim Ziehen als 0), dann darf ein weiterer Pfeil auf der Scheibe einen alten
      // etwas berühren (echter Export v52: Miss im Rand und D20, dessen Flight am ersten Pfeil lag, Anteil 0,13; der D20
      // ging verloren)
      const firstOff = firstDet && Math.hypot(firstDet.board.x, firstDet.board.y) > 190;
      const maxOld = firstOff ? (this.opts.oldTouchOff ?? 0.08) : 0.08, lead = g !== first && dets.length === 1 && knocked(firstDet);
      if (g !== first && atOld > (lead ? Math.max(maxOld, this.opts.knockOldShare) : maxOld)) continue;
      const extra = rest.filter((c) => c.px.length > 0.04 * g.pixels.length).length;
      // wie viel Neues gibt es insgesamt (ohne angestoßene alte Pfeile)?
      const fresh = g.pixels.length + rest.reduce((n, c) => n + (this.occ && c.px.filter((p) => this.occ[p]).length > 0.08 * c.px.length ? 0 : c.px.length), 0);
      const det = this.groupToDart(g.pixels, g.bb, extra, g === first ? fresh : 0);
      if (!det || (barrelOnly && (det.axis.elong < this.opts.secondBarrelElong || dets.some((o) => this.tipWithin(det, o))))) continue;
      if (lead && atOld > maxOld && det.conf < this.opts.secondMinConf) continue;
      // (bei der Nachwertung stecken mehrere bekannte Pfeile: dort ist das kein Grund zur Vorsicht)
      if (dets.length && !this.revealing) {
        if (Math.hypot(det.board.x, det.board.y) > 190 || det.axis.elong < (det.conf >= this.opts.secondMinConf ? this.opts.secondMinElong : 3) || det.conf < 0.2 || det.axis.length < 0.35 * this.maxDartLen((g.bb.minX + g.bb.maxX) / 2, (g.bb.minY + g.bb.maxY) / 2)) continue;
        det.confAlone = det.conf; det.conf = Math.min(det.conf, 0.55); det.reasons.push('mehrere neue Pfeile auf einmal');
      }
      dets.push(det);
      if (g === first) firstDet = det;
      if (dets.length < maxDarts && atOld < 0.02) {
        const second = this.parallelDart(g.pixels, det);
        if (second) {
          det.conf = Math.min(det.conf, 0.55); det.reasons.push('zwei Pfeile dicht nebeneinander');
          second.conf = Math.min(second.conf, 0.5); second.reasons.push('zwei Pfeile dicht nebeneinander');
          dets.push(second);
        }
      }
    }
    if (dets.length > 1) {
      const i = dets.findIndex(knocked);
      if (i >= 0 && dets.some((d, j) => j !== i && d.conf >= this.opts.secondMinConf)) {
        dets.splice(i, 1);
        if (dets.length === 1 && dets[0].confAlone != null) { dets[0].conf = dets[0].confAlone; dets[0].reasons = dets[0].reasons.filter((r) => r !== 'mehrere neue Pfeile auf einmal'); }
        this.note('verdrehter Flight eines steckenden Pfeils, zählt nicht');
      }
    }
    for (const d of dets) delete d.confAlone;
    // ein großer, keinem Pfeil zugeordneter Rest (nicht an alten Pfeilen) → evtl. fehlt das Barrel mit der Spitze
    if (dets.length === 1 && rest.some((c) => c.px.length > 0.4 * first.pixels.length && !(this.occ && c.px.filter((p) => this.occ[p]).length > 0.08 * c.px.length))) {
      dets[0].conf *= 0.6; dets[0].reasons.push('weiterer Pfeilteil nicht zugeordnet');
    }
    return dets.slice(0, maxDarts);
  }

  /**
   * Liegt die Spitze von det im Umriss des Pfeils o (Barrel 5 mm, Flight 16 mm beiderseits der Achse)? Dann ist das
   * Stück eher ein Rest von o als ein zweiter Pfeil (echte Aufnahme v42, y2f0m: Flightkante und ein Splitter an der Spitze
   * der T10 ergaben zusammen eine zweite T10 an derselben Stelle)
   */
  tipWithin(det, o) {
    const fx = o.far.x - o.tipPx.x, fy = o.far.y - o.tipPx.y, L = Math.hypot(fx, fy), dx = det.tipPx.x - o.tipPx.x, dy = det.tipPx.y - o.tipPx.y;
    if (!(L > 1)) return true;
    const u = (dx * fx + dy * fy) / (L * L), pe = Math.abs(dx * fy - dy * fx) / L;
    return u > -0.06 && u < 1.1 && pe <= (u > 0.6 ? 16 : 5) * this.pxPerMm;
  }

  /**
   * Zwei neue Pfeile auf einmal, die sich berühren: Im vorderen Teil (Barrel) liegt neben der Achse des
   * gefundenen Pfeils ein zweiter schmaler, gleich gerichteter Streifen.
   * Findet die Suche wie bis v41 nichts, wird seit v42 noch entlang des vorderen Barrels und über einen längeren Teil
   * des Pfeils gesucht (findet auch einen zweiten Pfeil, der weiter hinten steckt und dessen Flight den ersten berührt).
   * In dieser Reihenfolge, weil die alte Suche das Feld des zweiten Pfeils öfter richtig trifft, wenn beide etwas finden.
   */
  parallelDart(pixels, det) {
    return this.parallelSearch(pixels, det, false) || this.parallelSearch(pixels, det, true);
  }

  parallelSearch(pixels, det, barrel) {
    const { w } = this, s = this.pxPerMm;
    const tx = det.tipPx.x, ty = det.tipPx.y, fx = det.far.x - tx, fy = det.far.y - ty, L = Math.hypot(fx, fy);
    if (L < 60 * s * 0.6 || det.axis.elong < 2.5) return null;
    let ux = fx / L, uy = fy / L;
    // nur deutlich veränderte Pixel: Die Glättung füllt sonst den schmalen Spalt zwischen zwei Barrels
    const strong = this.lowThr * 2.2;
    // Querprofil entlang des vorderen Barrels, nicht entlang Spitze → Flight-Ende: Hängen die Flights zweier Pfeile
    // zusammen, liegt das gemeinsame Ende schief, und im Profil verschwimmen beide Barrels (echter Fall im Export v41:
    // 6° Abweichung, Miss und S4 als ein Pfeil gezählt)
    if (barrel) {
      const near = [];
      for (const p of pixels) {
        if (this.diff[p] < strong) continue;
        const dx = (p % w) - tx, dy = ((p / w) | 0) - ty, al = dx * ux + dy * uy, pe = dx * uy - dy * ux;
        if (al > 0.02 * L && al < 0.25 * L && Math.abs(pe) < 6 * s) near.push(dx, dy);
      }
      const n = near.length / 2;
      if (n >= 30) {
        let mx = 0, my = 0, cxx = 0, cxy = 0, cyy = 0;
        for (let i = 0; i < near.length; i += 2) { mx += near[i]; my += near[i + 1]; }
        mx /= n; my /= n;
        for (let i = 0; i < near.length; i += 2) { const a = near[i] - mx, b = near[i + 1] - my; cxx += a * a; cxy += a * b; cyy += b * b; }
        const th = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
        let bx = Math.cos(th), by = Math.sin(th);
        if (bx * ux + by * uy < 0) { bx = -bx; by = -by; }
        if (bx * ux + by * uy > Math.cos((this.opts.parallelBarrelMaxDeg * Math.PI) / 180)) { ux = bx; uy = by; }
      }
    }
    // Querprofil im vorderen Teil: zwei klar getrennte Streifen (Tal dazwischen) = zwei Barrels
    // (das Profil reicht bis parallelWindow der Länge: Ein weiter hinten steckender zweiter Pfeil beginnt oft erst bei
    // einem Drittel; die Breitenprüfungen unten nutzen weiter nur die vorderen 45 %)
    const R0 = Math.ceil(30 * s), prof = new Float32Array(2 * R0 + 1), win = barrel ? this.opts.parallelWindow : 0.45;
    const front = [], front1 = [];
    for (const p of pixels) {
      if (this.diff[p] < strong) continue;
      const dx = (p % w) - tx, dy = ((p / w) | 0) - ty, al = dx * ux + dy * uy, pe = dx * uy - dy * ux;
      if (al < 0.05 * L || al > Math.max(0.45, win) * L || Math.abs(pe) > R0) continue;
      if (al <= win * L) { front1.push([p, al, pe]); prof[Math.round(pe) + R0]++; }
      if (al <= 0.45 * L) front.push([p, al, pe]);
    }
    const sm = prof.map((v, i) => (v + (prof[i - 1] || 0) + (prof[i + 1] || 0)) / 3);
    let m = 0; for (let i = 0; i < sm.length; i++) if (sm[i] > sm[m]) m = i;
    let m2 = -1;
    for (let i = 0; i < sm.length; i++) if (Math.abs(i - m) >= 6 * s && (m2 < 0 || sm[i] > sm[m2])) m2 = i;
    let best = null, twoStripes = false;
    if (m2 >= 0 && sm[m2] >= 0.35 * sm[m] && sm[m2] >= 14 * s) {
      let valley = Infinity, vi = m;
      for (let i = Math.min(m, m2); i <= Math.max(m, m2); i++) if (sm[i] < valley) { valley = sm[i]; vi = i; }
      const lo = vi - R0;
      if (valley <= 0.6 * sm[m2]) {
        best = front1.filter(([, , pe]) => (m2 > m ? pe > lo : pe < lo)).map(([p]) => p);
        twoStripes = barrel;
      }
    }
    if (!best) {
      // (entlang des Barrels nur die zwei Streifen; die Breitenprüfungen laufen danach wie bis v41)
      if (barrel) return null;
      // … oder der vordere Teil ist durchgehend viel breiter als ein Barrel (ca. 7 mm): zwei berühren sich
      const widths = [];
      const bins = new Map();
      for (const [, al, pe] of front) { const k = Math.round(al / 2); const b = bins.get(k) || [Infinity, -Infinity]; b[0] = Math.min(b[0], pe); b[1] = Math.max(b[1], pe); bins.set(k, b); }
      for (const b of bins.values()) widths.push(b[1] - b[0]);
      const sorted = widths.slice().sort((x, y) => x - y);
      if (sorted.length < 10 * s) return null;
      if (sorted[Math.floor(sorted.length * 0.5)] >= 12.5 * s) {
        const ps = front.map(([, , pe]) => pe).sort((x, y) => x - y), p5 = ps[Math.floor(ps.length * 0.05)], p95 = ps[Math.floor(ps.length * 0.95)];
        const cut = p95 > -p5 ? p95 / 2 : p5 / 2;
        best = front.filter(([, , pe]) => (p95 > -p5 ? pe > cut : pe < cut)).map(([p]) => p);
      } else {
        // … oder zwei Pfeile nebeneinander, der zweite steckt weiter hinten: vorn ein Barrel, dahinter ein durchgehend
        // doppelt so breiter Streifen, der zu einer Seite über das vordere Barrel hinausragt
        const keys = [...bins.keys()].sort((a, b) => a - b), nf = Math.max(3, Math.round(keys.length * 0.15));
        const fr = keys.slice(0, nf).map((k) => bins.get(k)), lo = Math.min(...fr.map((b) => b[0])), hi = Math.max(...fr.map((b) => b[1])), one = hi - lo;
        const rear = keys.slice(Math.round(keys.length * 0.4)).map((k) => bins.get(k));
        const wr = rear.map((b) => b[1] - b[0]).sort((x, y) => x - y)[Math.floor(rear.length * 0.75)];
        const out = rear.filter((b) => Math.max(b[1] - hi, lo - b[0]) > 0.6 * one);
        if (one > 10 * s || !(wr >= Math.max(1.6 * one, 13 * s)) || out.length < 0.35 * rear.length) return null;
        const right = out.reduce((n, b) => n + (b[1] - hi > lo - b[0] ? 1 : -1), 0) > 0, k0 = keys[nf];
        best = front.filter(([, al, pe]) => Math.round(al / 2) >= k0 && (right ? pe > hi + 1 : pe < lo - 1)).map(([p]) => p);
      }
    }
    if (best.length < 60 || elongation(best, w) < 2.5) return null;
    let x0 = w, y0 = this.h, x1 = 0, y1 = 0;
    for (const p of best) { const x = p % w, y = (p / w) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const d2 = this.locateTip(best, { minX: x0, minY: y0, maxX: x1, maxY: y1 }, 0, { x: ux, y: uy });
    // ein unsicherer zweiter Pfeil ist eher ein Glanzlicht oder Rand des ersten; zeigt das Querprofil zwei klar getrennte
    // Streifen, reicht weniger (steckt er weiter hinten, ist von ihm vorn nur ein kurzes Stück zu sehen; seit v42)
    // (… und er darf auch neben der Wertungsfläche im Zahlenring stecken: echter Fall im Export v41, 201 mm)
    const minConf = twoStripes ? this.opts.parallelMinConf : 0.3, maxR = twoStripes ? 225 : 190;
    return d2 && d2.conf >= minConf && Math.hypot(d2.board.x, d2.board.y) < maxR ? d2 : null;
  }

  /**
   * Teile desselben Pfeils zusammenführen. Ein dunkler Schaft vor dunklem Grund ist unsichtbar, Flight
   * und Barrel sind dann getrennt. Sie gehören zusammen, wenn der längliche Teil (Barrel) genau auf den
   * anderen zeigt und der Abstand zu einem Pfeil passt – unabhängig davon, wie schräg er steckt.
   */
  mergeParts(comps) {
    const { w } = this;
    const s = this.pxPerMm;
    const stat = (px) => {
      let mx = 0, my = 0;
      for (const p of px) { mx += p % w; my += (p / w) | 0; }
      mx /= px.length; my /= px.length;
      let cxx = 0, cxy = 0, cyy = 0;
      for (const p of px) { const dx = (p % w) - mx, dy = ((p / w) | 0) - my; cxx += dx * dx; cxy += dx * dy; cyy += dy * dy; }
      const n = px.length; cxx /= n; cxy /= n; cyy /= n;
      const tr = cxx + cyy, det = cxx * cyy - cxy * cxy, disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
      const l1 = tr / 2 + disc, l2 = Math.max(1e-6, tr / 2 - disc);
      const ax = Math.abs(cxy) > 1e-9 ? l1 - cyy : cxx >= cyy ? 1 : 0, ay = Math.abs(cxy) > 1e-9 ? cxy : cxx >= cyy ? 0 : 1;
      const an = Math.hypot(ax, ay) || 1;
      return { x: mx, y: my, ax: ax / an, ay: ay / an, el: Math.sqrt(l1 / l2), n };
    };
    const prior = this.priorDir();
    const main = comps[0];
    let pixels = main.px.slice();
    const bb = { ...main.bbox };
    const merged = [main];
    let gs = stat(pixels);
    const maxDist = 125 * s;
    for (let changed = true; changed;) {
      changed = false;
      for (const c of comps) {
        if (merged.includes(c)) continue;
        const cs = c.s || (c.s = stat(c.px));
        const dx = cs.x - gs.x, dy = cs.y - gs.y, dist = Math.hypot(dx, dy);
        if (dist > maxDist + 10) continue;
        const b = c.bbox;
        const gx = Math.max(0, Math.max(b.minX - bb.maxX, bb.minX - b.maxX)), gy = Math.max(0, Math.max(b.minY - bb.maxY, bb.minY - b.maxY));
        const gap = Math.hypot(gx, gy);
        const perpTo = (o, px, py) => Math.abs((px - o.x) * o.ay - (py - o.y) * o.ax);
        let ok = false;
        const lim = 5 + 4 * s + 0.07 * dist;
        if (gs.el >= 2.2) ok = perpTo(gs, cs.x, cs.y) <= lim;
        if (!ok && cs.el >= 2.2 && gs.el < 3.5) ok = perpTo(cs, gs.x, gs.y) <= lim;
        // teilweise verdeckter Flight wirkt selbst länglich: dann zählt die Achse des schmaleren Teils (Barrel)
        if (!ok && cs.el >= 3.5 && cs.el > 0.9 * gs.el) ok = perpTo(cs, gs.x, gs.y) <= 4 + 3 * s + 0.05 * dist && Math.abs(gs.ax * cs.ax + gs.ay * cs.ay) > 0.8;
        // zwei eigenständige schmale Teile (zwei Barrels) müssen auch in dieselbe Richtung zeigen;
        // ein teilweise sichtbarer Flight kann quer zur Achse länglich sein (bis ca. 4:1)
        if (ok && gs.el >= 5 && cs.el >= 5) ok = Math.abs(gs.ax * cs.ax + gs.ay * cs.ay) > 0.94;
        if (!ok && gs.el < 2.2 && cs.el < 2.2) {
          const dir = prior || this.expectedDir(gs.x, gs.y);
          if (dir && (prior || dir.len > 45)) ok = Math.abs(dx * dir.y - dy * dir.x) <= 5 + (prior ? 0.3 : 0.6) * dist;
        }
        // Liegt zwischen beiden Teilen ein Schatten (Raumlicht: der Schatten des Pfeils läuft in Pfeilrichtung weiter)?
        // Dann ist der entfernte Fleck das Ende des Schattens, nicht die abgesetzte Spitze
        // … außer das Teil dahinter hellt das Bild auf: Dann ist es ein Barrel und kein Schatten (seit v75)
        if (ok && gap > 3 && this.shadowBetween(cs, gs, c, merged) && !this.brightPart(c)) ok = false;
        // Das Teilstück selbst ist nur ein Schatten (schwach und nur abgedunkelt; echte Aufnahmen v34: Streifen hinter
        // der Spitze über dem grünen/roten Triple-Ring, Spitze dadurch 4–5 cm zu weit, 5 statt 20)
        if (c.dark === undefined) c.dark = this.darkOnlyPart(c.px);
        if (c.dark) continue;
        // kleine Splitter direkt daneben
        if (!ok && c.px.length < 0.15 * pixels.length && gap <= 4 + 2 * s) ok = true;
        if (!ok || c.px.length < Math.max(12, 0.01 * pixels.length)) continue;
        pixels = pixels.concat(c.px);
        bb.minX = Math.min(bb.minX, b.minX); bb.minY = Math.min(bb.minY, b.minY);
        bb.maxX = Math.max(bb.maxX, b.maxX); bb.maxY = Math.max(bb.maxY, b.maxY);
        merged.push(c); gs = stat(pixels); changed = true;
      }
    }
    return { pixels, bb, merged };
  }

  /**
   * Kann die Spitze hinter einem anderen Pfeil (Pixel in occ) weitergehen, und läge sie dann in einem anderen Feld?
   * Geprüft bis hinter den verdeckenden Pfeil plus eine Spitzenlänge (tipMm, sonst 12 mm). fx, fy: Richtung über die
   * Spitze hinaus. ahead: Strecke (px) durch den Umriss eines steckenden Pfeils laut occluderAlong (0 = keiner).
   */
  hiddenBehind(tip, fx, fy, L, label, occ, { ahead = 0, tipMm = 12 } = {}) {
    let touch = ahead > 0, last = ahead;
    if (occ) {
      const near = (x, y) => { for (let o = -2; o <= 2; o++) { const xx = Math.round(x - fy * o), yy = Math.round(y + fx * o); if (xx >= 0 && yy >= 0 && xx < this.w && yy < this.h && occ[yy * this.w + xx]) return true; } return false; };
      if (near(tip.x, tip.y) || near(tip.x + fx * 3, tip.y + fy * 3)) {
        touch = true;
        let l = 0;
        for (let s = 0; s <= 0.4 * L; s += 1) { if (near(tip.x + fx * s, tip.y + fy * s)) l = s; else if (l && s - l > 3) break; }
        last = Math.max(last, l);
      }
    }
    if (!touch) return false;
    const reach = last + tipMm * this.pxPerMm;
    for (let s = 1; s <= reach; s += 1) { const q = this.boardAt({ x: tip.x + fx * s, y: tip.y + fy * s }); if (Number.isFinite(q.x) && scoreAt(q.x, q.y).label !== label) return true; }
    return false;
  }

  /**
   * Endet der sichtbare Teil eines neuen Pfeils am Körper eines schon steckenden Pfeils? Geprüft über die gemerkten
   * Achsen (segs) mit Umriss – Barrel/Schaft ±4 mm, Flight ±16 mm, nach hinten wachsende Toleranz für angestoßene
   * Pfeile –, nicht nur über die Pixelmaske (der fehlen dünne Teile, und ein angestoßener Pfeil sitzt nicht mehr an der
   * alten Stelle). Nahe der Spitze eines sicher erkannten steckenden Pfeils zählt es nicht (dort stecken Pfeile oft dicht
   * nebeneinander), nahe der Spitze eines unsicher erkannten schon (occNearTipMm).
   * Liefert die Strecke (px) in Richtung fx, fy bis zum Austritt aus dem Umriss, oder 0.
   */
  occluderAlong(tip, fx, fy, segs = this.segs) {
    if (!segs || !segs.length || !(this.pxPerMm > 0)) return 0;
    const mm = this.pxPerMm;
    const at = (x, y) => {
      let best = -1;
      for (const g of segs) {
        const sx = g.far.x - g.tip.x, sy = g.far.y - g.tip.y, sl2 = sx * sx + sy * sy;
        if (!(sl2 > 1)) continue;
        const u = ((x - g.tip.x) * sx + (y - g.tip.y) * sy) / sl2;
        if (u < -0.03 || u > 1.08) continue;
        const pe = Math.abs((x - g.tip.x) * sy - (y - g.tip.y) * sx) / Math.sqrt(sl2);
        if (pe <= (u > 0.7 ? 16 : 4) * mm + 2 + 6 * mm * Math.max(0, u)) best = Math.max(best, u);
      }
      return best;
    };
    // dicht an der Spitze eines steckenden Pfeils, dessen eigene Spitze unsicher war (Reihe 2201: sichtbares Ende 4–9 mm
    // neben dessen erkannter Spitze, die eigene Spitze 11–29 mm dahinter): Dessen vorderer Teil kann länger sein als
    // erkannt und die neue Spitze verdecken. Bei sicher erkannten Nachbarn nicht (Pfeile stecken oft dicht beieinander).
    const nearTip = (this.opts.occNearTipMm || 0) * mm, unsure = (g) => (g.conf ?? 0) < 0.6;
    let start = -1;
    for (let t = 0; t <= 3 && start < 0; t++) {
      const x = tip.x + fx * t, y = tip.y + fy * t;
      if (at(x, y) > 0.12 || (nearTip && segs.some((g) => unsure(g) && Math.hypot(x - g.tip.x, y - g.tip.y) <= nearTip))) start = t;
    }
    if (start < 0) return 0;
    let last = start;
    for (let t = start; t <= 80 * mm; t++) { if (at(tip.x + fx * t, tip.y + fy * t) >= 0) last = t; else if (t - last > 3) break; }
    return Math.max(1, last);
  }

  /**
   * Teilstück nur abgedunkelt und schwach? Typisch für den Schatten eines Pfeils auf Rot und Grün, wo isShadowAt nicht
   * greift (echte Aufnahmen v34: 10–15 % dunkler, Farbe etwas blasser, Differenz knapp über der Schwelle). Die
   * Stahlspitze ist silbern (hellt auf Rot/Grün mindestens eine Farbe auf), ein schwarzer Pfeil vor schwarzem Feld
   * dunkelt stärker ab (60–67 %), ein farbiger Flight ändert die Farbe deutlich. Auf fast neutralem Grund (Weiß, Schwarz)
   * zählt es nicht: Dort sieht eine graue Spitze wie ein Schatten aus, und dort greift isShadowAt.
   */
  darkOnlyPart(px) {
    const a = this.cur, b = this.refImg, o = this.opts, share = o.darkPartShare;
    if (!a || !b || !px || !px.length || !(share > 0)) return false;
    const st = Math.max(1, Math.floor(px.length / 400));
    let n = 0, dark = 0, sd = 0;
    for (let k = 0; k < px.length; k += st) {
      const p = px[k];
      n++; sd += this.diff[p];
      if (this.darkOnlyAt(p)) dark++;
    }
    return dark >= share * n && sd / n < o.darkPartWeak * (this.maskThr || o.diffThreshold);
  }

  /**
   * Fleck nur eine Lichtänderung (seit v60)? Echter Fall (Exporte v52, v54, v59): Ein Pfeil trifft den LED-Ring, der Ring
   * verrutscht, das Licht fällt anders, und das weiße Feld der 9 wird etwas gelber. Viermal zählte das an derselben Stelle
   * als S9 (dazu dreimal nach einer Belichtungsänderung: v45 q2cl9, v58 qrh4r und 3sl9t). Ein echter Pfeil hat vor Weiß
   * immer irgendwo starken Kontrast (Barrel, Flight, Spitze): An 1107 Pfeilen der Exporte v34–v59 lagen diese sieben bei
   * höchstens 28 Stufen (98 % der Bildpunkte), der schwächste echte mit mindestens 30 % weißem Grund bei 115. Gemessen am
   * Weiß der Scheibe, damit es auch bei dunkleren Bildern gilt. Nur auf hellem Grund: Ein schwarzer Pfeil vor schwarzem
   * Feld hat selbst wenig Kontrast.
   */
  lightOnlyPart(px) {
    const a = this.cur, b = this.refImg, o = this.opts;
    if (!a || !b || !px || !px.length || !(o.lightMaxShare > 0)) return false;
    const white = this.whiteLevel(b), lim = o.lightMaxShare * white, bright = 3 * o.lightGround * white;
    const st = Math.max(1, Math.floor(px.length / 600));
    let n = 0, hell = 0, strong = 0;
    for (let k = 0; k < px.length; k += st) {
      const i = px[k] * 4; n++;
      if (b[i] + b[i + 1] + b[i + 2] >= bright) hell++;
      if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) > lim) strong++;
    }
    return strong <= 0.02 * n && hell >= o.lightGroundShare * n;
  }

  /** Helligkeit der weißen Felder in einem Bild (90. Perzentil auf der Scheibe, je Bild einmal gerechnet) */
  whiteLevel(img) {
    if (this.whiteOf === img) return this.whiteVal;
    const { roi, inside } = this, hist = new Uint32Array(256);
    let n = 0;
    for (let k = 0; k < roi.length; k += 7) { const p = roi[k]; if (!inside[p]) continue; const i = p * 4; hist[Math.min(255, Math.round((img[i] + img[i + 1] + img[i + 2]) / 3))]++; n++; }
    let v = 255, s = 0;
    for (; v > 0; v--) { s += hist[v]; if (s >= 0.1 * n) break; }
    this.whiteOf = img; this.whiteVal = v;
    return v;
  }

  /** Pixel nur abgedunkelt wie im Schatten auf farbigem Grund (Bedingungen siehe darkOnlyPart und config.js)? */
  darkOnlyAt(p) {
    const a = this.cur, b = this.refImg, o = this.opts, i = p * 4;
    const pa = a[i] + a[i + 1] + a[i + 2], pb = b[i] + b[i + 1] + b[i + 2];
    if (pb <= 60 || pa < (o.darkPartMin ?? 0.55) * pb || pa > (o.darkPartMax ?? 0.95) * pb) return false;
    if (Math.max(a[i] - b[i], a[i + 1] - b[i + 1], a[i + 2] - b[i + 2]) > 6) return false;
    // nur auf farbigem Grund (Rot, Grün): Auf fast neutralem Grund sieht eine graue Spitze genauso aus
    const cmin = o.darkPartChroma ?? 0;
    return !(cmin > 0) || Math.hypot(b[i] / pb - 1 / 3, b[i + 1] / pb - 1 / 3, b[i + 2] / pb - 1 / 3) >= cmin;
  }

  /**
   * Hellt dieses Teil das Bild deutlich auf (seit v75)? Ein Schatten macht nur dunkler. Echter Fall (Export v74, neue
   * schwarze Umrandung): Der dunkle Schaft vor schwarzem Grund sieht aus wie ein Schatten, deshalb wurde das silberne Barrel
   * nicht an den Flight gehängt. Der Flight zählte als eigener Pfeil („Miss“ mit 5–14 %) und das Barrel als zweiter.
   * Gemessen an allen Exporten (Teile ab 60 Bildpunkten hinter einem „Schatten“): Barrel mindestens 23 % der Bildpunkte
   * um mehr als 30 Stufen heller, dunkle Teile höchstens 0 %.
   */
  brightPart(c) {
    const share = this.opts.shadowBright, a = this.cur, b = this.refImg;
    if (!(share > 0) || !a || !b || c.px.length < 60) return false;
    if (c.bright === undefined) {
      let n = 0;
      for (const p of c.px) { const i = p * 4; if (Math.max(a[i] - b[i], a[i + 1] - b[i + 1], a[i + 2] - b[i + 2]) > 30) n++; }
      c.bright = n / c.px.length;
    }
    return c.bright >= share;
  }

  /** Besteht die Strecke zwischen einem Teil und der Gruppe (außerhalb beider) überwiegend aus erkanntem Schatten? */
  shadowBetween(cs, gs, c, merged) {
    if (!this.shade) return false;
    const { w, mask } = this;
    // nächstgelegener Punkt der Gruppe zum Schwerpunkt des Teils
    let best = null, bd = Infinity;
    for (const m of merged) { const st = Math.max(1, Math.floor(m.px.length / 400)); for (let k = 0; k < m.px.length; k += st) { const p = m.px[k], dx = (p % w) - cs.x, dy = ((p / w) | 0) - cs.y, d = dx * dx + dy * dy; if (d < bd) { bd = d; best = p; } } }
    if (best == null) return false;
    const x1 = best % w, y1 = (best / w) | 0, L = Math.hypot(cs.x - x1, cs.y - y1);
    // seit v71: Lücke hinter einem steckenden Pfeil (hid) ist kein Schatten
    const occ = this.opts.shadowOcc > 0 && this.dartsOnBoard > 0 ? this.occ : null;
    let out = 0, sh = 0, hid = 0;
    for (let t = 0; t <= L; t += 0.7) {
      const x = Math.round(x1 + ((cs.x - x1) * t) / L), y = Math.round(y1 + ((cs.y - y1) * t) / L), p = y * w + x;
      if (mask[p]) continue;
      out++; if (occ && occ[p]) hid++;
      let f = 0; for (let o = -1; o <= 1 && !f; o++) for (let q = -1; q <= 1 && !f; q++) if (this.shade[p + o * w + q]) f = 1;
      sh += f;
    }
    return out >= 4 && sh >= 0.5 * out && !(occ && hid >= this.opts.shadowOcc * out);
  }

  /** Gruppe von Bildpunkten → Pfeil (Spitze, Feld, Konfidenz) oder null */
  groupToDart(pixels, bb, extra, fresh = 0) {
    const { w } = this;
    const minPx = this.opts.minDartFraction * this.roi.length;
    // Enge Gruppe: Berührt die Veränderung steckende Pfeile und ist sie nicht klar länglich
    // (z. B. neuer Pfeil + angestoßener alter Pfeil = V-Form), nur die dominante Gerade auswerten
    let cluster = false;
    if (this.occ && this.dartsOnBoard > 0) {
      let touchOcc = 0;
      for (let k = 0; k < pixels.length; k += 3) if (this.occ[pixels[k]]) touchOcc++;
      if (touchOcc > 3 && elongation(pixels, w) < 2.5) {
        // mind. gut die Hälfte eines ganzen Pfeils (ca. 140 mm) muss auf der Geraden liegen
        const exp = this.expectedDir(pixels[0] % w, (pixels[0] / w) | 0);
        const minExt = exp && exp.len > 12 ? 0.55 * exp.len * 1.4 : 0, need = Math.max(minPx, 0.15 * pixels.length);
        const along = this.opts.lineDirDot > 0 ? this.priorDir() : null;
        let line = dominantLine(pixels, w, minExt);
        // seit v71: quer zur gelernten Pfeilrichtung (Flightkante) → Gerade in Pfeilrichtung, wenn genug Bildpunkte darauf liegen
        if (along && line && Math.abs(line.ny * along.x - line.nx * along.y) < this.opts.lineDirDot) {
          const l2 = dominantLine(pixels, w, minExt, along, this.opts.lineDirNew || 0.8);
          if (l2 && l2.inliers.length >= need) line = l2;
        }
        if (line && line.inliers.length >= need) {
          pixels = line.inliers; cluster = true;
          let x0 = w, y0 = this.h, x1 = 0, y1 = 0;
          for (const p of pixels) { const x = p % w, y = (p / w) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
          bb = { minX: x0, minY: y0, maxX: x1, maxY: y1 };
        }
      }
    }
    const det = this.locateTip(pixels, bb, extra);
    if (det && !cluster && det.axis.elong < 2 && det.reasons.includes('Veränderung länger als ein Pfeil')) return null;
    if (det && cluster) {
      det.conf *= det.axis.soft(0.6); det.reasons.push('aus einer Pfeilgruppe herausgelöst');
      // In der Gruppe ist der neue Pfeil oft nur teilweise sichtbar: kürzer als ein ganzer Pfeil
      // oder kontrastarmes Spitzenende → eher nachfragen
      if (det.axis.expLen > 12 && det.axis.length < 1.5 * det.axis.expLen) { det.conf *= det.axis.soft(0.6); det.reasons.push('in der Gruppe nur teilweise sichtbar'); }
      if (det.axis.endContrast < 45) { det.conf *= det.axis.soft(0.75); det.axis.lift *= det.axis.soft(0.75); }
    }
    // kleine Veränderung: nur als Pfeil werten, wenn sie deutlich länglich ist
    if (pixels.length < this.opts.smallDartFraction * this.roi.length) {
      if (det.axis.elong < 3) {
        // mehrere getrennte Stücke, zusammen so groß wie ein Pfeil: lieber nachfragen als verpassen
        if (fresh < this.opts.smallDartFraction * this.roi.length || !(Math.hypot(det.board.x, det.board.y) < 200)) return null;
        det.conf = Math.min(det.conf, 0.4);
      }
      det.conf *= 0.6; det.axis.lift *= 0.7; det.reasons.push('nur teilweise sichtbar');
    }
    return det;
  }

  /**
   * Mittellinie des vorderen Pfeilteils: je Scheibe quer zur Achse die Mitte, dann Ausgleichsgerade mit
   * Ausreißer-Verwerfung. Liefert Startpunkt nahe der Spitze und Richtung zur Spitze oder null.
   */
  frontLine(pixels, t, mx, my, ux, uy, tEnd, atMin, L) {
    const { w } = this, s = this.pxPerMm;
    const nx = -uy, ny = ux, bins = new Map();
    for (let k = 0; k < pixels.length; k++) {
      const q = atMin ? t[k] - tEnd : tEnd - t[k];
      if (q > 0.5 * L) continue;
      const pe = ((pixels[k] % w) - mx) * nx + (((pixels[k] / w) | 0) - my) * ny;
      const b = Math.floor(q / 2);
      let e = bins.get(b); if (!e) bins.set(b, (e = { n: 0, s: 0, lo: Infinity, hi: -Infinity }));
      e.n++; e.s += pe; if (pe < e.lo) e.lo = pe; if (pe > e.hi) e.hi = pe;
    }
    let pts = [];
    for (const [b, e] of bins) if (e.n >= 2 && e.hi - e.lo <= 12 * s + 3) pts.push({ q: b * 2 + 1, p: e.s / e.n });
    if (pts.length < 8) return null;
    let a = 0, c = 0;
    for (let it = 0; it < 4; it++) {
      let sw = 0, sq = 0, sp = 0, sqq = 0, sqp = 0;
      for (const v of pts) { sw++; sq += v.q; sp += v.p; sqq += v.q * v.q; sqp += v.q * v.p; }
      const den = sw * sqq - sq * sq; if (Math.abs(den) < 1e-6) return null;
      c = (sw * sqp - sq * sp) / den; a = (sp - c * sq) / sw;
      const res = pts.map((v) => Math.abs(v.p - a - c * v.q)), lim = Math.max(1.2, 2.2 * (res.reduce((x, y) => x + y, 0) / res.length));
      const keep = pts.filter((v, i) => res[i] <= lim);
      if (keep.length === pts.length || keep.length < 8) break;
      pts = keep;
    }
    if (Math.abs(c) > 0.2) return null;
    const sg = atMin ? 1 : -1, at = (q) => ({ x: mx + ux * (tEnd + sg * q) + nx * (a + c * q), y: my + uy * (tEnd + sg * q) + ny * (a + c * q) });
    const p0 = at(0), p1 = at(1), dx = p0.x - p1.x, dy = p0.y - p1.y, l = Math.hypot(dx, dy);
    return { start: at(0.03 * L), dx: dx / l, dy: dy / l };
  }

  /**
   * Einstichstelle aus Barrel und Stahlspitze. Das Barrel ist breit und gut zu sehen, davor ragt die dünne Spitze
   * ein Stück heraus, das bei allen Pfeilen eines Spielers ähnlich lang ist (rho, gelernt). Wo die Spitze zu sehen
   * ist, zählt die Messung, sonst die gelernte Länge; läuft die Messung über Drähte oder Fasern weiter, bremst
   * die gelernte Länge. (dx, dy) zeigt zur Spitze, far = Flight-Ende. Liefert { tip, sigma (px), … } oder null.
   */
  tipModel(end, dx, dy, far) {
    const { w, h } = this, R = this.rawImages(), s = this.pxPerMm;
    const L = Math.hypot(end.x - far.x, end.y - far.y);
    if (L < 45 * s) return null;
    const thr = Math.max(15, 3 * this.noise + 6);
    const dev = (x, y) => {
      const xi = Math.round(x), yi = Math.round(y);
      if (xi < 2 || yi < 2 || xi >= w - 2 || yi >= h - 2) return 0;
      const i = (yi * w + xi) * 4;
      return (Math.abs(R.cur[i] - R.ref[i]) + Math.abs(R.cur[i + 1] - R.ref[i + 1]) + Math.abs(R.cur[i + 2] - R.ref[i + 2])) / 3;
    };
    const C = this.cur, F = this.refImg;
    const sdev = (x, y) => {
      const xi = Math.round(x), yi = Math.round(y);
      if (xi < 2 || yi < 2 || xi >= w - 2 || yi >= h - 2) return 0;
      const i = (yi * w + xi) * 4;
      return (Math.abs(C[i] - F[i]) + Math.abs(C[i + 1] - F[i + 1]) + Math.abs(C[i + 2] - F[i + 2])) / 3;
    };
    // q: Abstand vom gefundenen Ende in Richtung Flight (negativ = davor)
    const P = (q, o) => ({ x: end.x - dx * q - dy * o, y: end.y - dy * q + dx * o });
    const half = Math.ceil(7 * s), q0 = -Math.round(0.06 * L), q1 = Math.round(0.45 * L);
    const width = [], mid = [], level = [];
    for (let q = q0; q <= q1; q++) {
      // zusammenhängende Breite um die Achse (geglättete Bilder: Fasern und Rauschen zählen nicht)
      let best = null, run = null;
      for (let o = -half; o <= half + 1; o++) {
        const p = P(q, o), on = o <= half && sdev(p.x, p.y) > thr;
        if (on) { if (!run) run = { a: o, b: o }; run.b = o; } else if (run) { if (run.a <= 3 && run.b >= -3 && (!best || run.b - run.a > best.b - best.a)) best = run; run = null; }
      }
      width.push(best ? best.b - best.a + 1 : 0); mid.push(best ? (best.a + best.b) / 2 : 0);
      let lv = 0; if (best) { for (let o = best.a; o <= best.b; o++) { const p = P(q, o); lv += sdev(p.x, p.y); } lv /= best.b - best.a + 1; }
      level.push(lv);
    }
    const at = (q) => width[q - q0];
    const body = [], lev = [];
    for (let q = Math.round(0.17 * L); q <= Math.round(0.36 * L); q++) { body.push(at(q)); lev.push(level[q - q0]); }
    body.sort((a, b) => a - b); lev.sort((a, b) => a - b);
    // Barrel: breit und kräftig verändert (Spitze samt Saum vor farbigem Grund ist zwar breit, aber schwach)
    const Wb = body[body.length >> 1], minLevel = 0.55 * lev[lev.length >> 1];
    if (!(Wb >= 3.5 * s) || Wb > 12 * s) return null; // kein Barrel zu sehen
    // Barrelende: ab hier durchgehend breit
    let qb = null;
    for (let q = q0; q <= Math.round(0.3 * L); q++) {
      let ok = 0;
      for (let k = 0; k < 6; k++) if (at(q + k) >= 0.72 * Wb && level[q + k - q0] >= minLevel) ok++;
      if (ok >= 5 && at(q) >= 0.6 * Wb && level[q - q0] >= 0.8 * minLevel) { qb = q; break; }
    }
    if (qb === null || qb > 0.28 * L) return null;
    // Stahlspitze vom Barrelende nach vorne verfolgen (dünn, darf leicht seitlich liegen)
    const off = mid[Math.min(width.length - 1, qb + 4 - q0)];
    let qt = qb, gap = 0, o = off; const strength = [];
    for (let q = qb - 1; q >= qb - 0.3 * L; q--) {
      let best = 0, bo = o;
      for (let k = -1; k <= 1; k++) { const p = P(q, o + k), v = dev(p.x, p.y) - 2 * Math.abs(k); if (v > best) { best = v; bo = o + k; } }
      if (best >= thr + 5) { qt = q; gap = 0; o = 0.7 * o + 0.3 * bo; strength.push(best); } else if (++gap > 2) break;
    }
    strength.sort((a, b) => a - b);
    const med = strength.length ? strength[strength.length >> 1] : 0;
    const Lb = L - qb; // Flight-Ende bis Barrelende
    const back = this.opts.tipBlurPx + this.opts.tipRadiusMm * s;
    // das bisher gefundene Ende (q = 0) ist schon um den Spitzenradius korrigiert
    const m = Math.max(0, qb - qt - back, qb);
    const rho = this.tipRho || { v: 0.08, n: 0 };
    const mu = rho.v * Lb, s0 = rho.n >= 3 ? Math.max(2, 0.28 * mu) : 0.4 * mu;
    // Aussehen des Barrels am vorderen Ende (Helligkeit jetzt, Untergrund davor)
    let bl = 0, gl = 0, bn = 0;
    for (let q = qb + 2; q <= qb + 12; q++) for (let o2 = -1; o2 <= 1; o2++) {
      const p = P(q, off + o2), i = (Math.round(p.y) * w + Math.round(p.x)) * 4;
      if (i < 0 || i + 2 >= R.ref.length) continue;
      bl += (R.cur[i] + 2 * R.cur[i + 1] + R.cur[i + 2]) / 4; gl += (R.ref[i] + 2 * R.ref[i + 1] + R.ref[i + 2]) / 4; bn++;
    }
    bl /= bn || 1; gl /= bn || 1;
    const known = rho.n >= 2 && rho.lum != null && Math.abs(bl - rho.lum) < 32 && Math.abs(Wb - rho.w) <= 0.25 * rho.w + 1;
    let sm;
    const seen = m >= 0.04 * Lb && med >= 34;
    if (seen) sm = 1.2;
    else if (!known) return null; // Schaft oder Barrel? Ohne sichtbare Spitze nur bei bekanntem Barrel
    else if (m >= 0.04 * Lb && med >= 22) sm = (med >= 28 ? 0.018 : 0.03) * Lb;
    else {
      // keine Spitze zu sehen: auf dunklem Grund normal, auf hellem müsste eine dunkle Spitze auffallen
      let lum = 0, n = 0;
      for (let q = qb - 2; q >= qb - 0.12 * Lb; q--) { const p = P(q, off), i = (Math.round(p.y) * w + Math.round(p.x)) * 4; if (i >= 0 && i + 2 < R.ref.length) { lum += (R.ref[i] + 2 * R.ref[i + 1] + R.ref[i + 2]) / 4; n++; } }
      if (!(n && lum / n < 80)) return null; // heller Grund: das gefundene Ende gilt
      if (gl > 110) return null; // Pfeil endet genau am Übergang hell → dunkel: dort kann er unsichtbar weitergehen
      sm = 0.2 * Lb;
    }
    let mm, sigma;
    if (m > mu + 2 * Math.hypot(sm, s0)) {
      // Viel länger als eine Spitze: Entweder ist das Barrel vorne kaum zu sehen (dann ist die Strecke nicht dünn,
      // das gefundene Ende gilt) oder die Messung ist über die Spitze hinaus an Drähten weitergelaufen.
      const thin = [];
      for (let q = 0; q < qb - 1; q++) thin.push(at(q));
      thin.sort((a, b) => a - b);
      if (!thin.length || m > 2.2 * mu) return null;
      if (thin[thin.length >> 1] <= 0.55 * Wb) { mm = (m + mu + s0) / 2; sigma = Math.max(2, (m - mu) / 2); } else { mm = m - 0.35 * (m - mu); sigma = Math.max(2.5, (m - mu) / 2); }
    }
    else { const wa = 1 / (sm * sm), wb = 1 / (s0 * s0); mm = (m * wa + mu * wb) / (wa + wb); sigma = 1 / Math.sqrt(wa + wb); }
    const t = P(qb - mm, off * 0.7);
    return { tip: t, sigma, m, mu, qb, Lb, med, Wb, lum: bl, clear: seen && m <= mu + 2 * Math.hypot(sm, s0), ratio: m / Lb };
  }

  /**
   * Wahrscheinlichkeit, dass das gemeldete Feld stimmt: Anteil der möglichen Spitzenlagen im selben Feld.
   * dir: Richtung zur Spitze entlang (ux, uy); tail: so weit (px) kann sie unsichtbar weitergehen.
   */
  fieldProbability(tip, b, hit, ux, uy, dir, { sure, sigma = 0, tail, tailWeight, toBoard }) {
    const tx = ux * dir, ty = uy * dir;
    const at = (al, ac) => { const q = toBoard({ x: tip.x + tx * al - ty * ac, y: tip.y + ty * al + tx * ac }); return Number.isFinite(q.x) ? scoreAt(q.x, q.y).label : ''; };
    const perPx = (q) => Math.hypot(q.x - b.x, q.y - b.y) || 1;
    const mmA = perPx(toBoard({ x: tip.x + tx, y: tip.y + ty })), mmC = perPx(toBoard({ x: tip.x - ty, y: tip.y + tx }));
    const sA = sigma > 0 ? Math.hypot(sigma, 0.15 / mmA) : sure ? 0.45 + 0.15 / mmA : 2 / mmA, sC = sure ? 0.35 + 0.15 / mmC : 1.2 / mmC; // Streuung in px
    const G = [[-2, 0.054], [-1, 0.242], [0, 0.399], [1, 0.242], [2, 0.054]];
    let same = 0, sum = 0;
    for (const [i, wi] of G) for (const [j, wj] of G) { const g = wi * wj; sum += g; if (at(i * sA, j * sC) === hit.label) same += g; }
    const p0 = same / sum;
    if (!(tailWeight > 0)) return { p: p0, byTail: false };
    let t = 0; const n = 6;
    for (let k = 1; k <= n; k++) for (const [j, wj] of G) if (at((k / n) * tail, j * sC) === hit.label) t += wj / 0.991;
    const pT = t / n, p = (1 - tailWeight) * p0 + tailWeight * pT;
    return { p, byTail: pT < p0 - 0.05 };
  }

  /** Größte Bildlänge (px) eines Pfeils an dieser Stelle (beliebig schräg, bis 45°) */
  maxDartLen(px, py) {
    const b = applyH(this.Hinv, px + 0.5, py + 0.5);
    if (!this.cam || !Number.isFinite(b.x)) return Infinity;
    const p0 = this.cam.point(b.x, b.y, 0);
    let m = 0;
    for (const [r, z] of [[0, 150], [75, 130], [106, 106]]) for (let k = 0; k < 8; k++) { const q = this.cam.point(b.x + r * Math.cos((k * Math.PI) / 4), b.y + r * Math.sin((k * Math.PI) / 4), z); m = Math.max(m, Math.hypot(q.x - p0.x, q.y - p0.y)); }
    return m;
  }

  /** Erwartete Bildrichtung Spitze → Flight am Bildpunkt (px); len = Länge (px) für 100 mm Pfeil */
  expectedDir(px, py) {
    if (!this.cam) return null;
    const b = applyH(this.Hinv, px + 0.5, py + 0.5);
    if (!Number.isFinite(b.x)) return null;
    const p0 = this.cam.point(b.x, b.y, 0), p1 = this.cam.point(b.x, b.y, 100);
    const dx = p1.x - p0.x, dy = p1.y - p0.y, len = Math.hypot(dx, dy);
    if (!(len > 1e-6)) return null;
    // Pfeile stecken selten exakt senkrecht: typische Neigungen (Flight höher/tiefer/seitlich)
    const variants = [[0, 45], [0, -15], [30, 10], [-30, 10]].map(([ox, oy]) => {
      const q = this.cam.point(b.x + ox, b.y + oy, 100);
      const vx = q.x - p0.x, vy = q.y - p0.y, vl = Math.hypot(vx, vy) || 1;
      return { x: vx / vl, y: vy / vl };
    });
    return { x: dx / len, y: dy / len, len, variants };
  }

  /** Ungeglättetes Bild und ausgerichtete ungeglättete Referenz (nur für die dünne Spitze) */
  rawImages() {
    const p = this.pair;
    if (!p) return { cur: this.cur, ref: this.refImg };
    if (!p.raw) { const cur = rawOf.get(p.cur) || p.cur, ref = rawOf.get(p.ref) || p.ref; p.raw = { cur, ref: warpRef(cur, ref, p.T, this.w, this.h, this.roi) }; }
    return p.raw;
  }

  /**
   * Verfolgt die dünne Spitze vom Ende der Pfeilregion weiter nach außen: Die Spitze ist nur
   * 1–3 px breit und fällt nach der Glättung oft unter die Schwelle. (dx, dy) zeigt zur Spitze.
   */
  extendTip(p, dx, dy, maxGap = 0) {
    const { diff, w, h } = this;
    const low = this.lowThr || this.opts.diffThreshold * 0.45;
    const R = this.rawImages(), st = w * 4, tol = this.opts.edgeTolerance;
    const rawThr = Math.max(18, 1.8 * low); // ungeglättet rauscht stärker
    const rawDev = (i) => { const r = tolDev(R.cur, R.ref, i, st, tol), g = tolDev(R.cur, R.ref, i + 1, st, tol), l = tolDev(R.cur, R.ref, i + 2, st, tol); return ((r + g + l) / 3 + Math.max(r, g, l)) / 2; };
    // aussortierter Schattenfleck (darkOnlyPart): gehört nicht zur Spitze
    const shadowPx = (p) => this.darkPx && this.darkPx[p];
    const at = (x, y) => {
      const xi = Math.round(x), yi = Math.round(y);
      if (xi < 2 || yi < 2 || xi >= w - 2 || yi >= h - 2) return 0;
      const p = yi * w + xi, v = diff[p];
      if (shadowPx(p)) return 0;
      if (v >= low) return v;
      // im geglätteten Bild als Schatten erkannt: nicht im (verrauschten) Original weiterverfolgen
      if (this.shade && this.shade[p]) return v;
      // die dünne Spitze wird durch die Glättung blasser: im Original nachsehen
      const d = rawDev(p * 4);
      return d < rawThr || isShadowAt(R.cur, R.ref, p * 4, st) ? v : d;
    };
    // quer zur Achse ±1 px (die Spitze ist dünn und nicht exakt auf der Achse), weiter weg ±2 px
    const sample = (s, r) => {
      const x = p.x + dx * s, y = p.y + dy * s;
      let v = 0;
      for (let o = -r; o <= r; o++) v = Math.max(v, at(x - dy * o, y + dx * o));
      return v;
    };
    let last = 0, gap = 0, s = 0.5;
    const trace = (from) => {
      gap = 0;
      for (s = from; s <= from + 40; s += 0.5) {
        if (sample(s, 1) >= low) { last = s; gap = 0; } else if (++gap > 2) break;
      }
    };
    trace(0.5);
    this.bridged = 0;
    // Lücke (bis ca. 14 mm), z. B. wo die Spitze genau auf einer Feldgrenze liegt: nur über ein
    // deutlich sichtbares Stück dahinter
    if (last) {
      const strong = Math.max(24, low * 2);
      for (let g = 0; g < 2; g++) {
        let run = 0, found = 0;
        for (let t = last + 1.5; t <= last + 14 * this.pxPerMm; t += 0.5) {
          if (sample(t, 1) >= strong) { if (++run >= 4) { found = t - 1.5; break; } } else run = 0;
        }
        if (!found || this.isOcc({ x: p.x + dx * found, y: p.y + dy * found })) break;
        last = found;
        trace(found);
      }
    }
    // Eine graue Spitze vor hellem Feld sieht wie ein Schatten aus und wurde ausgefiltert. Ein kurzes Stück
    // genau in Verlängerung gehört zur Spitze; geht es länger weiter, ist es wirklich ein Schatten.
    if (last && this.cur && this.refImg) {
      const thr = Math.max(16, low * 1.5);
      const raw = (x, y) => {
        const xi = Math.round(x), yi = Math.round(y);
        return xi < 2 || yi < 2 || xi >= w - 2 || yi >= h - 2 || (this.shade && this.shade[yi * w + xi]) || shadowPx(yi * w + xi) ? 0 : rawDev((yi * w + xi) * 4);
      };
      const maxLen = 6 * this.pxPerMm;
      let end = last, miss = 0;
      for (let t = last + 0.5; t <= last + 2 * maxLen; t += 0.5) {
        const x = p.x + dx * t, y = p.y + dy * t;
        if (Math.max(raw(x, y), raw(x - dy, y + dx), raw(x + dy, y - dx)) >= thr) { end = t; miss = 0; } else if (++miss > 2) break;
      }
      if (end - last <= maxLen && !this.isOcc({ x: p.x + dx * end, y: p.y + dy * end })) last = end;
    }
    // Unsichtbares Stück überbrücken (z. B. schwarzes Barrel vor schwarzem Feld, silber vor Creme):
    // weiter entlang der Achse nach einem zusammenhängenden Stück (≥ 3 px) suchen
    for (let bridges = 0; bridges < 2 && maxGap > 0; bridges++) {
      let run = 0, found = 0;
      for (let t = last + 2; t <= last + maxGap; t += 0.5) {
        if (sample(t, 2) >= low) { if (++run >= 6) { found = t - 2.5; break; } } else run = 0;
      }
      if (!found) break;
      this.bridged += found - last;
      last = found;
      trace(found);
    }
    if (!last) return { x: p.x + dx * this.opts.tipExtend, y: p.y + dy * this.opts.tipExtend };
    // Das sichtbare Ende reicht um den Spitzenradius (+ Unschärfe) über den Einstichpunkt hinaus
    const e = { x: p.x + dx * last, y: p.y + dy * last };
    const b = applyH(this.Hinv, e.x + 0.5, e.y + 0.5);
    let back = this.opts.tipBlurPx;
    if (Number.isFinite(b.x)) {
      const q0 = applyH(this.Hpx, b.x, b.y), qx = applyH(this.Hpx, b.x + 1, b.y), qy = applyH(this.Hpx, b.x, b.y + 1);
      const pxPerMm = Math.max(Math.hypot(qx.x - q0.x, qx.y - q0.y), Math.hypot(qy.x - q0.x, qy.y - q0.y));
      if (Number.isFinite(pxPerMm)) back += this.opts.tipRadiusMm * pxPerMm;
    }
    const sEnd = last - back;
    return { x: p.x + dx * sEnd, y: p.y + dy * sEnd };
  }

  /** dirHint: bekannte Richtung Spitze → Flight (z. B. vom Nachbarpfeil) */
  locateTip(pixels, bbox, otherBlobs, dirHint = null) {
    const w = this.w;
    const n = pixels.length;
    let mx = 0, my = 0;
    for (const p of pixels) { mx += p % w; my += (p / w) | 0; }
    mx /= n; my /= n;
    let cxx = 0, cxy = 0, cyy = 0;
    for (const p of pixels) {
      const dx = (p % w) - mx, dy = ((p / w) | 0) - my;
      cxx += dx * dx; cxy += dx * dy; cyy += dy * dy;
    }
    cxx /= n; cxy /= n; cyy /= n;
    const tr = cxx + cyy, det = cxx * cyy - cxy * cxy;
    const disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
    const l1 = tr / 2 + disc, l2 = Math.max(1e-6, tr / 2 - disc);
    let ux, uy;
    if (Math.abs(cxy) > 1e-9) { ux = l1 - cyy; uy = cxy; } else if (cxx >= cyy) { ux = 1; uy = 0; } else { ux = 0; uy = 1; }
    const un = Math.hypot(ux, uy); ux /= un; uy /= un;
    let elong = Math.sqrt(l1 / l2);

    // Erwartete Pfeilrichtung (Spitze → Flight) aus dem Kameramodell: Pfeile stecken ungefähr
    // senkrecht in der Scheibe. Stark bei seitlicher Kamera, schwach bei frontalem Blick.
    const exp = this.expectedDir(mx, my);
    let dot = exp ? ux * exp.x + uy * exp.y : 0;
    // gedrungene Form (Pfeil zeigt fast zur Kamera) → Achse aus der Geometrie übernehmen
    let axisFromModel = false;
    const spreadOk = exp && exp.variants.every((v) => v.x * exp.x + v.y * exp.y > 0.8);
    const prior = dirHint || this.priorDir();
    // Breiter Flight, kurzes Barrel (T-Form): Die Hauptachse verkippt. Die Mittellinie des Pfeils ist die längste
    // Gerade mit den meisten Pixeln.
    let lineAxis = false;
    if (elong < 2.4 && exp && exp.len > 12) {
      const along = this.opts.axisDirDot > 0 ? this.priorDir() : null;
      let line = dominantLine(pixels, w, 0.75 * exp.len);
      // seit v71 wie in groupToDart: nicht quer zur gelernten Pfeilrichtung
      if (along && line && Math.abs(line.ny * along.x - line.nx * along.y) < this.opts.axisDirDot) {
        const l2 = dominantLine(pixels, w, 0.75 * exp.len, along, this.opts.lineDirNew || 0.8);
        if (l2 && l2.inliers.length >= 0.2 * n) line = l2;
      }
      if (line && line.inliers.length >= 0.2 * n) {
        const lx = line.ny, ly = -line.nx;
        // Barrelstück auf einer Seite: schmaler Teil der Geraden, der nicht zum Flight gehört
        const al = line.inliers.map((p) => (p % w) * lx + ((p / w) | 0) * ly).sort((a, b) => a - b);
        if (al[Math.floor(0.98 * al.length)] - al[Math.floor(0.02 * al.length)] > 0.85 * exp.len) { ux = lx; uy = ly; dot = exp ? ux * exp.x + uy * exp.y : 0; elong = Math.max(elong, 2.4); lineAxis = true; }
      }
    }
    if (elong < 2 && (prior || (exp && exp.len > 12))) { const d = prior || exp; ux = d.x; uy = d.y; dot = prior && exp ? ux * exp.x + uy * exp.y : 1; axisFromModel = true; }

    // Projektionen entlang der Achse
    const t = new Float32Array(n);
    let tmin = Infinity, tmax = -Infinity;
    for (let k = 0; k < n; k++) {
      const p = pixels[k];
      const v = ((p % w) - mx) * ux + (((p / w) | 0) - my) * uy;
      t[k] = v; if (v < tmin) tmin = v; if (v > tmax) tmax = v;
    }
    const L = Math.max(1, tmax - tmin);
    const seg = 0.2 * L;
    let cntMin = 0, cntMax = 0;
    for (let k = 0; k < n; k++) { if (t[k] <= tmin + seg) cntMin++; if (t[k] >= tmax - seg) cntMax++; }
    const thinIsMin = cntMin <= cntMax;
    // Der Flight hat viel mehr Fläche als Barrel und Spitze: Der Schwerpunkt (t = 0) liegt auf seiner Seite
    const massSkew = -(tmin + tmax) / 2 / L; // > 0: Flight am max-Ende
    const widthRatio = Math.min(cntMin, cntMax) / Math.max(1, Math.max(cntMin, cntMax));
    // Geometrie eindeutig genug? (Pfeil ragt im Bild sichtbar heraus und Achse passt zur Erwartung)
    // … und die Richtung bleibt auch bei typisch schräg steckenden Pfeilen eindeutig
    const signOk = exp && exp.variants.every((v) => (ux * v.x + uy * v.y) * Math.sign(dot) > 0.2);
    const nearlyPerp = exp && exp.len > 12 && Math.abs(dot) > 0.45 && (signOk || axisFromModel) && (elong >= 2 || axisFromModel);
    // Jeder Pfeil steckt anders schräg. Deshalb für beide Zuordnungen (Spitze am einen oder am
    // anderen Ende) prüfen, wie schräg ein echter Steeldart (100–175 mm) dafür stecken müsste.
    // Nur die richtige Zuordnung ergibt eine plausible Neigung – unabhängig von der Neigung selbst.
    const rawEnd = (atMin) => {
      const lim = atMin ? tmin + 0.04 * L : tmax - 0.04 * L;
      let sx = 0, sy = 0, c = 0;
      for (let k = 0; k < n; k++) if (atMin ? t[k] <= lim : t[k] >= lim) { sx += pixels[k] % w; sy += (pixels[k] / w) | 0; c++; }
      return { x: sx / c + 0.5, y: sy / c + 0.5 };
    };
    let tiltMin = Infinity, tiltMax = Infinity;
    if (this.cam && (elong >= 2 || axisFromModel)) {
      const eMin = rawEnd(true), eMax = rawEnd(false);
      // ohne klar breites Ende ist kein Flight zu sehen → es kann auch nur ein Stück (Barrel) sein
      const Lmin = widthRatio > 0.6 ? 45 : 100;
      tiltMin = this.cam.impliedTilt(eMin, eMax, Lmin); // Spitze am min-Ende
      tiltMax = this.cam.impliedTilt(eMax, eMin, Lmin); // Spitze am max-Ende
    }
    const tBest = Math.min(tiltMin, tiltMax), tOther = Math.max(tiltMin, tiltMax);
    // Widerspricht die Form deutlich (schmales Ende = Spitze, breites = Flight), muss die Geometrie
    // eindeutiger sein – das Kameramodell kann z. B. bei fast frontaler Kamera ungenau sein.
    const geoTipMin = tiltMin < tiltMax;
    const shapeContradicts = widthRatio < 0.5 && thinIsMin !== geoTipMin;
    const geoDecided = tBest <= 60 && tOther - tBest >= (shapeContradicts ? 40 : widthRatio > 0.6 ? 25 : 15);
    const pd = prior ? ux * prior.x + uy * prior.y : 0;
    const priorDecided = Math.abs(pd) > 0.8;
    const geoStrong = geoDecided || nearlyPerp || priorDecided;
    const tipAtMin = dirHint && priorDecided ? pd > 0 : geoDecided ? tiltMin < tiltMax : priorDecided ? pd > 0 : nearlyPerp ? dot > 0 : Math.abs(massSkew) > 0.04 ? massSkew > 0 : thinIsMin;
    const dirConflict = (geoDecided && nearlyPerp && !priorDecided && (tiltMin < tiltMax) !== (dot > 0)) || (priorDecided && tipAtMin !== (pd > 0));
    const dartTilt = tipAtMin ? tiltMin : tiltMax;

    const endPoint = (atMin, maxGap = 0) => {
      const lim = atMin ? tmin + 0.04 * L : tmax - 0.04 * L;
      let sx = 0, sy = 0, c = 0;
      for (let k = 0; k < n; k++) {
        if (atMin ? t[k] <= lim : t[k] >= lim) { sx += pixels[k] % w; sy += (pixels[k] / w) | 0; c++; }
      }
      return this.extendTip({ x: sx / c, y: sy / c }, atMin ? -ux : ux, atMin ? -uy : uy, maxGap);
    };
    // Bei sicherer Richtung darf die Spitzensuche ein unsichtbares Stück (dunkles/silbernes
    // Barrel vor gleichfarbigem Grund) überbrücken – bis ca. 70 mm Pfeillänge
    const fullLen = (bx, by) => { const p0 = this.cam.point(bx, by, 0), p1 = this.cam.point(bx, by, 138); return Math.hypot(p1.x - p0.x, p1.y - p0.y); };
    const altPx = endPoint(!tipAtMin);
    // Der breite Flight zieht die Hauptachse zur Seite. Für die Spitze zählt die Mittellinie des
    // vorderen, schmalen Teils (Barrel und Spitze).
    const front = this.frontLine(pixels, t, mx, my, ux, uy, tipAtMin ? tmin : tmax, tipAtMin, L);
    const tipEnd = (maxGap = 0) => (front ? this.extendTip(front.start, front.dx, front.dy, maxGap) : endPoint(tipAtMin, maxGap));
    if (front) { const sg = tipAtMin ? -1 : 1; ux = front.dx * sg; uy = front.dy * sg; }
    let tipPx = tipEnd();
    let bridged = 0;
    let visRatio = 1;
    const ratioOf = (p) => { const bb = applyH(this.Hinv, p.x + 0.5, p.y + 0.5); return Number.isFinite(bb.x) ? Math.hypot(p.x - altPx.x, p.y - altPx.y) / fullLen(bb.x, bb.y) : 1; };
    if (geoStrong) {
      visRatio = ratioOf(tipPx);
      // sichtbarer Pfeil zu kurz → vorne fehlt evtl. ein kontrastloses Stück: überbrücken,
      // aber nicht länger als ein ganzer Pfeil und nicht auf einen anderen Pfeil
      // (gedrungene Form bei seitlicher Kamera = vorderer Teil fehlt sehr wahrscheinlich)
      if (visRatio < 0.95 || (axisFromModel && exp.len > 30)) {
        // höchstens eine Barrel-Länge (ca. 50 mm) überbrücken
        const cand = tipEnd(0.6 * exp.len);
        const r2 = ratioOf(cand);
        if (this.bridged > 0 && r2 <= 1.1 && !this.isOcc(cand)) { tipPx = cand; bridged = this.bridged; visRatio = r2; }
      }
    }
    // Einstichstelle aus Barrelende + Länge der Stahlspitze (gemessen, wo sie zu sehen ist, sonst gelernt)
    const tm = geoStrong && front && !axisFromModel ? this.tipModel(tipPx, front.dx, front.dy, altPx) : null;
    if (tm) tipPx = tm.tip;
    const toBoard = (p) => this.boardAt(p);
    let tipB = toBoard(tipPx), altB = toBoard(altPx);
    let usedAlt = false;
    const rTip = Math.hypot(tipB.x, tipB.y), rAlt = Math.hypot(altB.x, altB.y);
    // Spitze muss auf der Scheibe liegen; wenn nur das andere Ende plausibel ist, dieses nehmen
    if (!geoStrong && rTip > 200 && rAlt <= 175 && widthRatio > 0.5) { usedAlt = true; }
    let tip = usedAlt ? altPx : tipPx;
    let b = usedAlt ? altB : tipB;

    // Ein ganzer Steeldart (ca. 140 mm) hat an dieser Stelle eine ungefähr bekannte Bildlänge
    // (±25 % je nach Neigung). Deutlich kürzer → vorderes Stück nicht sichtbar → Rückfrage.
    // gedrungene Form, obwohl ein ganzer Pfeil hier lang erscheinen müsste → nur ein Teil sichtbar
    const stubby = axisFromModel && !bridged && exp.len > 30;
    const partial = geoStrong && !usedAlt && (visRatio < 0.7 || stubby);
    const hit = scoreAt(b.x, b.y);

    // Konfidenz aus nachvollziehbaren Faktoren
    const reasons = [];
    let conf = 1;
    let lift = 1; // Abzüge, die nur von der schlecht sichtbaren Spitze kommen (entfallen, wenn das feine Bild sie zeigt)
    if (geoStrong) {
      // Richtung aus Geometrie; Form nur als Zusatzkontrolle
      if (elong < 2.5 && !axisFromModel) conf *= 0.85;
      if (axisFromModel) { conf *= spreadOk ? 0.7 : 0.5; reasons.push('Pfeil zeigt fast zur Kamera'); }
      // die gelernte Richtung und die Lage des Flights stimmen überein: schräg ist dann nicht unsicher
      const agree = priorDecided && !dirConflict && (tipAtMin ? 1 : -1) * massSkew > -0.05;
      if (!geoDecided && Math.abs(dot) < 0.7 && !agree) { conf *= 0.92; reasons.push('Pfeil stark schräg'); }
      if (thinIsMin !== tipAtMin && widthRatio < 0.6) { conf *= 0.85; reasons.push('Form widerspricht Pfeilrichtung'); }
      if (dirConflict) { conf *= 0.6; reasons.push('Pfeilrichtung unklar'); }
      // beide Enden gleich breit und die Neigung nicht deutlich verschieden → evtl. nur Flight oder nur Barrel zu sehen
      if (widthRatio > 0.8 && !axisFromModel && tOther - tBest < 35 && !(tm && agree)) { conf *= 0.55; lift *= 0.55; reasons.push('Spitze/Flight nicht unterscheidbar'); }
      // kurzes Stück ohne klar breites Ende: Die Neigung allein entscheidet dann nicht sicher, wo die Spitze ist
      else if (widthRatio > 0.5 && visRatio < 0.9 && !axisFromModel && !priorDecided && tOther - tBest < 30) { conf *= 0.55; lift *= 0.7; reasons.push('Spitze/Flight nicht unterscheidbar'); }
      if (!geoDecided && !axisFromModel && !agree) conf *= 0.92; // nur über die Senkrecht-Annahme entschieden
    } else {
      // weder Geometrie noch gelernte Richtung entscheiden, welches Ende die Spitze ist
      conf *= 0.55; reasons.push('Pfeilrichtung nicht eindeutig');
      if (elong < 2.5) { conf *= 0.55; reasons.push('Form wenig länglich'); }
      else if (elong < 4) conf *= 0.85;
      if (widthRatio > 0.85) { conf *= 0.45; reasons.push('Spitze/Flight nicht unterscheidbar'); }
      else if (widthRatio > 0.6) { conf *= 0.75; reasons.push('Spitzenrichtung unsicher'); }
    }
    if (usedAlt) { conf *= 0.6; reasons.push('Spitze am breiteren Ende angenommen'); }
    if (partial) { conf *= 0.5; lift *= 0.6; reasons.push('Pfeil nur teilweise sichtbar'); }
    else if (bridged > 2) { conf *= 0.65; lift *= 0.65; reasons.push('Spitze über kontrastarmes Stück verfolgt'); }
    // Achse nur aus der längsten Geraden: ohne klares Barrel mit Spitze nicht ohne Rückfrage
    if (lineAxis && !(tm && tm.clear) && !((tipAtMin ? 1 : -1) * massSkew > 0.08 && (L > 1.6 * exp.len || (tm && visRatio > 1.02 && (tipAtMin ? 1 : -1) * massSkew > 0.12)))) { conf *= 0.55; lift *= 0.55; reasons.push('Form wenig länglich'); }
    else if (lineAxis && visRatio < 0.9) { conf *= 0.7; lift *= 0.7; reasons.push('Form wenig länglich'); }
    // Veränderung deutlich länger als ein ganzer Pfeil sein kann → Teile anderer Pfeile mit erfasst
    if (L > 1.15 * this.maxDartLen(mx, my)) { conf *= 0.5; reasons.push('Veränderung länger als ein Pfeil'); }
    // nur ein kurzes Stück sichtbar (weniger als gut die Hälfte eines Pfeils) → Richtung und Spitze unsicher
    if (exp && exp.len > 12 && L < 0.95 * exp.len) { conf *= 0.6; lift *= 0.7; reasons.push('nur ein kurzes Stück des Pfeils sichtbar'); }
    // (nicht in einer Gruppe: Dort kann das klare Stück auch zu einem angestoßenen Pfeil gehören)
    const outSure = tm && tm.clear && hit.r > 173.5 && !(this.occ && this.dartsOnBoard > 0 && pixels.some((p) => this.occ[p]));
    if (hit.r > 170 && hit.r < 190 && !outSure) { conf *= 0.55; reasons.push('knapp außerhalb des Doppels'); }
    // ein „Fehlwurf“ weit draußen ist selten; oft fehlt nur der vordere Pfeilteil → nachfragen
    else if (hit.r >= 190 && !outSure) { conf *= 0.55; reasons.push('außerhalb der Wertungsfläche'); }
    // Liegt die Spitze direkt auf/an einem schon steckenden Pfeil? (Nur Überschneidung der
    // Umrisse reicht nicht – in einer engen Gruppe überschneiden sich die Umrisse fast immer.)
    // Verdeckte oder schlecht sichtbare Spitze: Es zählt nur, ob das Feld auch dann stimmt, wenn sie deutlich weiter
    // vorne oder seitlich liegt. Mitten in einem großen Feld ist das unkritisch (soft dämpft dann die Abzüge).
    const tdir = tipAtMin !== usedAlt ? -1 : 1;
    let wideSame = 0, wideAll = 0;
    for (let al = -0.05; al <= (tm ? 0.1001 : 0.2001); al += 0.05) for (const ac of [-2.5, 0, 2.5]) { const q = toBoard({ x: tip.x + ux * tdir * al * L - uy * tdir * ac, y: tip.y + uy * tdir * al * L + ux * tdir * ac }); wideAll++; if (Number.isFinite(q.x) && scoreAt(q.x, q.y).label === hit.label) wideSame++; }
    const pWide = wideSame / wideAll, kWide = geoStrong && !axisFromModel && (visRatio > (tm ? 1.25 : 1.4) || (tm && tm.clear)) ? 0.75 * Math.max(0, Math.min(1, (pWide - 0.8) / 0.15)) : 0;
    const soft = (f) => 1 - (1 - f) * (1 - kWide);
    if (this.isOcc(tip)) { conf *= soft(0.75); reasons.push('Spitze liegt an einem anderen Pfeil'); }
    let fresh = 1;
    if (this.occ && this.dartsOnBoard > 0) { let f = 0; for (const p of pixels) if (!this.occ[p]) f++; fresh = f / n; }
    // Liegt die Spitze mitten am Körper eines steckenden Pfeils, kann es auch dieser Pfeil selbst sein,
    // der angestoßen wurde (nahe seiner Spitze bewegt er sich nicht, weiter hinten schon)
    for (const s of this.segs || []) {
      const sx = s.far.x - s.tip.x, sy = s.far.y - s.tip.y, sl = Math.hypot(sx, sy) || 1;
      const al = ((tip.x - s.tip.x) * sx + (tip.y - s.tip.y) * sy) / sl, pe = Math.abs((tip.x - s.tip.x) * sy - (tip.y - s.tip.y) * sx) / sl;
      if (al > 14 && al < sl && pe < 4 + 0.16 * al) {
        // ein angestoßener Pfeil verändert vor allem seine alte Stelle; liegt fast alles neu daneben, ist es ein neuer
        if (fresh > 0.75 && geoStrong && visRatio > 1.1) conf *= soft(0.8); else { conf *= 0.55; reasons.push('evtl. nur ein angestoßener Pfeil'); }
        break;
      }
    }
    // stecken schon Pfeile, deuten weitere Veränderungen auf angestoßene Pfeile hin → nachfragen
    if (otherBlobs > 2) { conf *= this.dartsOnBoard > 0 ? 0.55 : 0.8; reasons.push('weitere Bildveränderungen'); }
    // Kontrast am Spitzenende: Ist das Pfeilende (z. B. schwarze Spitze/Barrel) farblich kaum vom
    // Untergrund direkt dahinter zu unterscheiden (schwarz vor schwarzem Feld, silber vor Creme),
    // kann die Spitze unsichtbar weitergehen → Rückfrage statt Raten.
    let endContrast = 255;
    if (this.cur && this.refImg && !usedAlt) {
      const atMinEnd = tipAtMin;
      const tdx = atMinEnd ? -ux : ux, tdy = atMinEnd ? -uy : uy;
      const avg = (data, off, s0, s1, r) => {
        const c = [0, 0, 0]; let k = 0;
        for (let s = s0; s <= s1; s += 1) for (let o = -r; o <= r; o++) {
          const x = Math.round(tip.x + tdx * s - tdy * o), y = Math.round(tip.y + tdy * s + tdx * o);
          if (x < 0 || y < 0 || x >= this.w || y >= this.h) continue;
          const i = (y * this.w + x + off) * 4;
          c[0] += data[i]; c[1] += data[i + 1]; c[2] += data[i + 2]; k++;
        }
        return k ? c.map((v) => v / k) : null;
      };
      const R = this.rawImages();
      const end = avg(R.cur, 0, -6, -2, 0), beyond = avg(R.ref, 0, 2, 8, 1);
      if (end && beyond) {
        const e = end.map((v, i) => Math.abs(v - beyond[i]));
        endContrast = ((e[0] + e[1] + e[2]) / 3 + Math.max(...e)) / 2;
      }
    }
    // Wie wahrscheinlich stimmt das Feld? Messfehler der Spitze (wächst mit den mm pro Bildpunkt) und,
    // bei wenig Kontrast am Ende, eine Spitze, die unsichtbar bis zu 20 mm weitergeht.
    const pField = this.fieldProbability(tip, b, hit, ux, uy, tipAtMin !== usedAlt ? -1 : 1, {
      sure: geoStrong && !axisFromModel, sigma: tm && !usedAlt ? (tm.clear ? Math.max(0.8, 0.65 * tm.sigma) : tm.sigma) : 0, tail: 0.15 * L, tailWeight: !geoStrong || usedAlt || tm ? 0 : endContrast < 15 ? 0.45 : endContrast < 35 ? 0.25 : 0.05, toBoard });
    conf *= pField.p ** FIELD_W;
    if (pField.p < WIRE_NEAR) reasons.push(pField.byTail || (tm && tm.sigma > 4) ? 'Spitze kaum vom Untergrund zu unterscheiden' : pField.p < WIRE_DIRECT ? 'direkt am Draht' : 'nahe am Draht');
    // kein Kontrast am Ende und der Pfeil ist kürzer als üblich oder gedrungen: vorderer Teil vermutlich unsichtbar
    if (geoStrong && !usedAlt && !tm && endContrast < 35 && (visRatio < 0.9 || elong < 2.5)) { conf *= soft(0.6); lift *= soft(0.6); if (pField.p >= WIRE_NEAR || !pField.byTail) reasons.push('Spitze kaum vom Untergrund zu unterscheiden'); }
    // Spitze hinter einem bereits steckenden Pfeil? Dann ist der sichtbare Teil deutlich kürzer
    // als ein ganzer Pfeil und endet direkt an dessen Pixeln → Spitze liegt weiter vorne, unsicher.
    let occTouch = false;
    if (this.occ && exp && exp.len > 12) {
      const atMinEnd = usedAlt ? !tipAtMin : tipAtMin;
      const tdx = atMinEnd ? -ux : ux, tdy = atMinEnd ? -uy : uy;
      let touches = false;
      // ohne gefundenes Barrelende kann die Spitze ein ganzes Stück weiter vorne hinter anderen Pfeilen stecken
      const look = tm ? 6 : Math.min(30, 0.25 * L);
      for (let s = 0; s <= look && !touches; s += 1) {
        const x = Math.round(tip.x + tdx * s), y = Math.round(tip.y + tdy * s), ow = s <= 6 ? 2 : Math.round(2 + 0.2 * s);
        for (let o = -ow; o <= ow && !touches; o++) {
          const xx = x - Math.round(tdy * o), yy = y + Math.round(tdx * o);
          if (xx >= 0 && yy >= 0 && xx < this.w && yy < this.h && this.occ[yy * this.w + xx]) touches = true;
        }
      }
      occTouch = touches;
      // ein ganzer Pfeil ist im Bild ca. 1,5–1,8 × so lang wie 100 mm senkrecht zur Scheibe
      if (touches && L < 1.3 * exp.len) { conf *= tm ? soft(0.4) : 0.4; reasons.push('Spitze evtl. von anderem Pfeil verdeckt'); }
      else if (touches) { conf *= tm ? soft(0.65) : 0.65; reasons.push('Spitze grenzt an anderen Pfeil (evtl. verdeckt)'); }
    }
    // Endet der sichtbare Teil an einem anderen Pfeil, kann die Spitze dahinter weitergehen (echte Aufnahme v29: S20
    // als S1 mit 70 %). Ändert sich das Feld irgendwo zwischen hier und „hinter dem anderen Pfeil plus eine
    // Spitzenlänge“, wird nicht sicher gezählt – nach dem Ziehen des vorderen Pfeils wird nachgewertet.
    // Länger, als ein Pfeil mit der Spitze an dieser Stelle im Bild sein kann: Schatten oder zusammengewachsene Teile
    // (Reihe 2101, dunkel: T1 als T4 mit 92 %, 1,12 × die größte Pfeillänge; richtige Treffer höchstens 0,93 ×)
    if (geoStrong && L > 1.02 * this.maxDartLen(tip.x, tip.y)) { conf = Math.min(conf, 0.5); reasons.push('zu lang für einen Pfeil an dieser Stelle'); }
    // Seit v33 auch über die Achsen der steckenden Pfeile (Pixelmaske unvollständig, angestoßene Pfeile verschoben) und
    // mit längerer Spitze dahinter (Reihe 2201: sichtbares Ende am Schaft/Flight, Spitze 17–32 mm dahinter, 90–100 %).
    {
      const atMinEnd = usedAlt ? !tipAtMin : tipAtMin, fx = atMinEnd ? -ux : ux, fy = atMinEnd ? -uy : uy;
      const ahead = this.opts.occluderAxes && this.dartsOnBoard > 0 ? this.occluderAlong(tip, fx, fy) : 0;
      const viaOcc = this.occ && (occTouch || this.isOcc(tip));
      if ((viaOcc || ahead) && this.hiddenBehind(tip, fx, fy, L, hit.label, this.occ, { ahead, tipMm: this.opts.hiddenTipMm })) { conf = Math.min(conf, 0.5); reasons.push('Spitze evtl. hinter einem anderen Pfeil, dort anderes Feld'); }
    }

    // Abpraller: Ein Pfeil prallt ab und stößt dabei einen steckenden Pfeil an. Die Veränderung liegt dann fast ganz auf
    // diesem Pfeil, und an seiner alten Stelle ist wieder das Bild von vorher zu sehen → als Fehlwurf vorschlagen (nachfragen)
    const rv = this.dartMem && this.dartMem.length && fresh < 0.3 ? this.revealedShare(pixels) : { share: 0, n: 0 }, revealed = rv.share;
    const bounce = revealed > 0.25 && rv.n > 0.15 * n;
    if (bounce) { conf = Math.min(conf, 0.3); reasons.push('vermutlich Abpraller: nur ein steckender Pfeil hat sich bewegt'); }

    return {
      tip: { x: (tip.x + 0.5) / this.w, y: (tip.y + 0.5) / this.h },
      far: { x: altPx.x, y: altPx.y }, tipPx: { x: tip.x, y: tip.y },
      board: { x: b.x, y: b.y },
      hit: bounce ? { seg: 0, mult: 0, score: 0, label: 'Miss', wireDist: 99, r: hit.r, bounce: true } : { seg: hit.seg, mult: hit.mult, score: hit.score, label: hit.label, wireDist: hit.wireDist, r: hit.r },
      conf: Math.max(0, Math.min(1, conf)),
      reasons,
      bbox,
      axis: { elong, widthRatio, length: L, expLen: exp ? exp.len : 0, occTouch, visRatio, bridged, endContrast, tilt: dartTilt, tiltOther: tOther, tm: usedAlt ? null : tm, skew: (tipAtMin ? 1 : -1) * massSkew, dir: { x: ux * tdir, y: uy * tdir }, fineOk: geoStrong && !bounce && !usedAlt && !axisFromModel && Math.hypot(b.x, b.y) < 228, pWide, soft, fresh, revealed, revealedN: rv.n / n, lift, pField: pField.p },
      pixels: pixels.length,
      pixelList: pixels,
    };
  }
}

/**
 * Offener (unsicherer) Pfeil, jetzt nachgewertet. prev: erste Wertung { label, conf, reasons }.
 * - Steht er noch an einem anderen Pfeil oder kann seine Spitze noch verdeckt sein: nicht werten (erst beim nächsten Ziehen).
 * - War er offen, weil er verdeckt war, und steht jetzt frei: wie eine normale Erkennung (ab der Schwelle, 60 %).
 * - War er aus einem anderen Grund offen (Draht, kontrastarme Spitze): Die freie Sicht ist dann nur eine zweite Messung
 *   derselben Schwierigkeit – sie zählt ab der Schwelle, wenn sie die erste bestätigt, sonst erst ab DECISION.revealOther.
 */
const OCCLUDED = /anderen Pfeil|verdeckt|Pfeilgruppe|teilweise sichtbar|kurzes Stück/;
export function revealResolves(ev, thr = DECISION.confThreshold, prev = null) {
  if (!ev || (ev.reasons || []).some((t) => /steht noch an einem anderen Pfeil|hinter einem anderen Pfeil/.test(t))) return false;
  if (prev && ((prev.reasons || []).some((t) => OCCLUDED.test(t)) || prev.label === ev.hit?.label)) return ev.conf >= thr;
  return ev.conf >= Math.max(DECISION.revealOther, thr);
}
export function revealSuggests(prev, ev) { return !!ev && (prev?.conf ?? 0) < ev.conf; }
/** Knöpfe der Rückfrage: der Vorschlag zuerst, dann weitere Felder ohne Doppelte, höchstens n */
export function choiceLabels(label, alts = [], n = 3) { return [...new Set([label, ...alts.map((a) => a.label)])].slice(0, n); }

/**
 * Nachwertung eines schon gezählten Pfeils (freie Sicht, nachdem andere Pfeile gezogen sind): ersetzen, wenn die freie
 * Sicht sicher ist und ein anderes Feld zeigt, der Pfeil dabei nicht verrutscht ist und die erste Wertung nicht selbst
 * ganz klar war (sonst wurde er eher beim Ziehen bewegt). prev: { label, conf, reasons }, ev: „reveal“-Ereignis.
 */
export function shouldCorrect(prev, ev, thr = DECISION.confThreshold) {
  if (!prev || !ev || ev.moved || !ev.hit || ev.hit.label === prev.label) return false;
  if (ev.conf < Math.max(DECISION.correctMin, thr) || (ev.overlap ?? 1) < DECISION.correctOverlap) return false;
  // nur, wenn die erste Wertung selbst zweifelhaft war (Spitze an/hinter einem Pfeil, Gruppe, nur teilweise sichtbar)
  return (prev.conf ?? 1) < DECISION.correctDoubtful || (prev.reasons || []).some((t) => OCCLUDED.test(t));
}

/** Vollbild-Mitte und -Größe in Pixeln eines Ausschnitts (für setCalibration(..., view)) */
export function cropView(crop, w, h) {
  return { cx: ((0.5 - crop.x) / crop.w) * w, cy: ((0.5 - crop.y) / crop.h) * h, size: Math.max(w / crop.w, h / crop.h) };
}
