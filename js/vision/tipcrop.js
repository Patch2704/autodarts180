// @ts-check
// Ausschnitt für das Spitzenmodell: Streifen entlang der Pfeilachse, maßstabsgerecht in Millimetern.
// Dieselbe Geometrie im Datensatz (training/datensatz.js, training/echt.js) und in der App (detector.js, tipModel).
//
// Koordinaten: stetige Bildkoordinaten des Auswertebilds (Pixel i reicht von i bis i+1, seine Mitte liegt bei i+0,5;
// tipPx der Erkennung + 0,5). Zelle (i, j) des Streifens: i entlang der Achse (0 = hinten, Richtung Flight;
// along-1 = vorne, über die Spitze hinaus), j quer dazu. Zellmitten liegen auf ganzen Zahlen.
import { applyH, invertH } from './homography.js';

/** Größe des Streifens: 128 × 32 Zellen à 0,66 mm = 84 × 21 mm; die vermutete Spitze liegt 56 mm vom hinteren Ende */
export const TIP_CROP = { along: 128, across: 32, cellMm: 0.66, behindMm: 56 };

/** @typedef {{ x: number, y: number }} P */
/** @typedef {{ O: P, a: P, n: P, s: number }} Frame  O vermutete Spitze, a Einheitsvektor zur Spitze hin (vorne), n quer, s px pro mm */

/** Maßstab (px pro mm) auf der Scheibe an einem Bildpunkt; Hpx: Scheibe (mm) → stetige Bildkoordinaten */
export function pxPerMm(/** @type {number[]} */ Hpx, /** @type {P} */ X, /** @type {number[]} */ Hinv = invertH(Hpx)) {
  const b = applyH(Hinv, X.x, X.y), q0 = applyH(Hpx, b.x, b.y), qx = applyH(Hpx, b.x + 1, b.y), qy = applyH(Hpx, b.x, b.y + 1);
  return Math.sqrt(Math.hypot(qx.x - q0.x, qx.y - q0.y) * Math.hypot(qy.x - q0.x, qy.y - q0.y));
}

/** Streifen um die vermutete Spitze O; dir zeigt vom Pfeil zur Spitze (z. B. tip − far) */
export function cropFrame(/** @type {number[]} */ Hpx, /** @type {P} */ O, /** @type {P} */ dir) {
  const l = Math.hypot(dir.x, dir.y) || 1, a = { x: dir.x / l, y: dir.y / l };
  return { O: { x: O.x, y: O.y }, a, n: { x: -a.y, y: a.x }, s: pxPerMm(Hpx, O) };
}

/** Zelle (stetig) → Bildpunkt */
export function fromCell(/** @type {Frame} */ f, /** @type {number} */ i, /** @type {number} */ j) {
  const c = TIP_CROP, u = (i + 0.5) * c.cellMm - c.behindMm, v = (j + 0.5 - c.across / 2) * c.cellMm;
  return { x: f.O.x + f.s * (u * f.a.x + v * f.n.x), y: f.O.y + f.s * (u * f.a.y + v * f.n.y) };
}

/** Bildpunkt → Zelle (stetig) */
export function toCell(/** @type {Frame} */ f, /** @type {P} */ X) {
  const c = TIP_CROP, dx = X.x - f.O.x, dy = X.y - f.O.y;
  const u = (dx * f.a.x + dy * f.a.y) / f.s, v = (dx * f.n.x + dy * f.n.y) / f.s;
  return { i: (u + c.behindMm) / c.cellMm - 0.5, j: v / c.cellMm + c.across / 2 - 0.5 };
}

/** Liegt die Zelle im Streifen? */
export const inCrop = (/** @type {{ i: number, j: number }} */ q) => q.i >= -0.5 && q.i <= TIP_CROP.along - 0.5 && q.j >= -0.5 && q.j <= TIP_CROP.across - 0.5;

/**
 * Streifen aus einem RGBA-Bild bilinear abtasten und in out schreiben: drei Ebenen (R, G, B) ab Ebene ch0,
 * je Ebene across × along Werte (Zeile j, Spalte i). Außerhalb des Bilds 0.
 * scale: Bild ist so viel größer als das Auswertebild (feines Bild: k, etwa 3,3); sub: je Zelle sub × sub Proben
 * gemittelt (beim feinen Bild nötig, sonst flimmern feine Kanten wie die dünne Spitze). ox, oy: rgba ist nur ein
 * Ausschnitt ab diesem Punkt (Pixel des Bilds); map: Punkt im Auswertebild vorher umrechnen (Ausrichtung des Bilds davor).
 * @param {{ scale?: number, sub?: number, ox?: number, oy?: number, map?: ((p: P) => P) | null }} [o]
 */
export function sampleCrop(/** @type {Uint8ClampedArray} */ rgba, /** @type {number} */ w, /** @type {number} */ h, /** @type {Frame} */ f,
  /** @type {Uint8Array} */ out, /** @type {number} */ offset, /** @type {number} */ ch0, { scale = 1, sub = 1, ox = 0, oy = 0, map = null } = {}) {
  const c = TIP_CROP, plane = c.along * c.across, acc = [0, 0, 0];
  for (let j = 0; j < c.across; j++) for (let i = 0; i < c.along; i++) {
    const k = offset + j * c.along + i;
    acc[0] = acc[1] = acc[2] = 0;
    let n = 0;
    for (let b = 0; b < sub; b++) for (let a = 0; a < sub; a++) {
      let p = fromCell(f, i + (a + 0.5) / sub - 0.5, j + (b + 0.5) / sub - 0.5);
      if (map) p = map(p);
      const fx = p.x * scale - ox - 0.5, fy = p.y * scale - oy - 0.5, x0 = Math.floor(fx), y0 = Math.floor(fy), wx = fx - x0, wy = fy - y0;
      if (x0 < 0 || y0 < 0 || x0 + 1 >= w || y0 + 1 >= h) continue;
      const i00 = (y0 * w + x0) * 4, i10 = i00 + 4, i01 = i00 + w * 4, i11 = i01 + 4;
      for (let ch = 0; ch < 3; ch++) acc[ch] += (rgba[i00 + ch] * (1 - wx) + rgba[i10 + ch] * wx) * (1 - wy) + (rgba[i01 + ch] * (1 - wx) + rgba[i11 + ch] * wx) * wy;
      n++;
    }
    for (let ch = 0; ch < 3; ch++) out[k + (ch0 + ch) * plane] = n ? Math.round(acc[ch] / n) : 0;
  }
}

/**
 * Breite des Pfeils quer zur Achse (mm), back mm hinter der Spitze in Zelle (i, j) (seit v76): zusammenhängende Zellen, in denen
 * sich das Bild jetzt (Ebenen 0–2) vom Bild davor (3–5) um mindestens minDiff Stufen unterscheidet, höchstens 2 Zellen neben
 * der Achse beginnend. Ein Stift ist gut 2 mm dick, ein Barrel 6–8 mm. 0 = dort nichts Neues.
 */
export function widthBehind(/** @type {Uint8Array} */ strip, /** @type {number} */ i, /** @type {number} */ j, /** @type {number} */ back, minDiff = 30) {
  const c = TIP_CROP, plane = c.along * c.across, col = Math.round(i - back / c.cellMm);
  if (col < 0 || col >= c.along) return 0;
  const neu = (/** @type {number} */ r) => {
    if (r < 0 || r >= c.across) return false;
    const k = r * c.along + col;
    for (let ch = 0; ch < 3; ch++) if (Math.abs(strip[k + ch * plane] - strip[k + (3 + ch) * plane]) >= minDiff) return true;
    return false;
  };
  const m = Math.round(j), start = [0, 1, -1, 2, -2].map((d) => m + d).find(neu);
  if (start === undefined) return 0;
  let a = start, b = start;
  while (neu(a - 1)) a--;
  while (neu(b + 1)) b++;
  return (b - a + 1) * c.cellMm;
}

/**
 * Streifen aus einem Bild der App ({ canvas, w, h }, feines Kamerabild) lesen: nur den nötigen Ausschnitt holen.
 * scale: feines Bild / Auswertebild; map wie bei sampleCrop. Liefert false, wenn der Streifen kaum im Bild liegt.
 * @param {{ canvas: any, w: number, h: number }} img
 * @param {Frame} f @param {number} scale @param {Uint8Array} out @param {number} ch0 @param {((p: P) => P) | null} [map]
 */
export function sampleFromImage(img, f, scale, out, ch0, map = null) {
  const c = TIP_CROP;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [i, j] of [[-0.5, -0.5], [c.along - 0.5, -0.5], [-0.5, c.across - 0.5], [c.along - 0.5, c.across - 0.5]]) {
    let p = fromCell(f, i, j);
    if (map) p = map(p);
    x0 = Math.min(x0, p.x * scale); y0 = Math.min(y0, p.y * scale); x1 = Math.max(x1, p.x * scale); y1 = Math.max(y1, p.y * scale);
  }
  x0 = Math.max(0, Math.floor(x0) - 2); y0 = Math.max(0, Math.floor(y0) - 2);
  x1 = Math.min(img.w, Math.ceil(x1) + 2); y1 = Math.min(img.h, Math.ceil(y1) + 2);
  if (x1 - x0 < 16 || y1 - y0 < 16) return false;
  const d = img.canvas.getContext('2d', { willReadFrequently: true }).getImageData(x0, y0, x1 - x0, y1 - y0);
  sampleCrop(d.data, d.width, d.height, f, out, 0, ch0, { scale, sub: 3, ox: x0, oy: y0, map });
  return true;
}
