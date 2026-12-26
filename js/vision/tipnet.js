// @ts-check
// Eigener Rechenkern für das Spitzenmodell (training/trainiere.py, „Spitzennetz“): kleines U-Netz in reinem
// JavaScript, ohne Bibliothek. Gewichte aus training/exportiere.py (Float32, BatchNorm in die Faltungen eingerechnet).
// Eingang: Streifen 6 × 32 × 128 (Bild nachher RGB, vorher RGB, Bytes) wie training/tipcrop.js; Ausgang: je Zelle ein
// Wert (wo liegt die Spitze) und zuletzt „Spitze nicht im Streifen“, als Logits wie PyTorch.
// Im Spiel seit v39 (geladen von tipmodel.js, gerufen von detector.js); Tempotest: tests/ki/spitze.html.

/** @typedef {{ d: Float32Array, c: number, h: number, w: number }} T  Merkmale C × H × W */
/** @typedef {{ name: string, ci: number, co: number, schritt: number, w: number, b: number }} Schicht */

/** Modell laden: url ohne Endung (url.json und url.bin) */
export async function loadTipNet(/** @type {string} */ url) {
  const [meta, buf] = await Promise.all([
    fetch(`${url}.json`).then((r) => { if (!r.ok) throw new Error(`${url}.json: ${r.status}`); return r.json(); }),
    fetch(`${url}.bin`).then((r) => { if (!r.ok) throw new Error(`${url}.bin: ${r.status}`); return r.arrayBuffer(); }),
  ]);
  return new TipNet(meta, new Float32Array(buf));
}

export class TipNet {
  constructor(/** @type {any} */ meta, /** @type {Float32Array} */ weights) {
    this.meta = meta; this.W = weights;
    /** @type {Map<string, Schicht>} */ this.layers = new Map(meta.schichten.map((/** @type {Schicht} */ s) => [s.name, s]));
    if (weights.length !== meta.gewichte) throw new Error(`Gewichte: ${weights.length} statt ${meta.gewichte}`);
  }

  /** 3×3-Faltung (Rand 1) mit ReLU */
  conv(/** @type {T} */ t, /** @type {string} */ name) {
    const s = /** @type {Schicht} */ (this.layers.get(name)), st = s.schritt, ci = s.ci, co = s.co, Hi = t.h, Wi = t.w, Wt = this.W, d = t.d;
    if (ci !== t.c) throw new Error(`${name}: ${t.c} statt ${ci} Kanäle`);
    const Ho = Math.floor((Hi - 1) / st) + 1, Wo = Math.floor((Wi - 1) / st) + 1, plane = Ho * Wo, out = new Float32Array(co * plane);
    if (co % 4 === 0) {
      // schneller Weg: vier Ausgabekanäle zugleich, jeder Eingabewert wird nur einmal gelesen
      for (let o = 0; o < co; o += 4) {
        const b0 = o * plane, b1 = b0 + plane, b2 = b1 + plane, b3 = b2 + plane;
        out.fill(Wt[s.b + o], b0, b0 + plane); out.fill(Wt[s.b + o + 1], b1, b1 + plane);
        out.fill(Wt[s.b + o + 2], b2, b2 + plane); out.fill(Wt[s.b + o + 3], b3, b3 + plane);
        for (let c = 0; c < ci; c++) {
          const ib = c * Hi * Wi, w0 = s.w + (o * ci + c) * 9, w1 = w0 + ci * 9, w2 = w1 + ci * 9, w3 = w2 + ci * 9;
          for (let ky = 0; ky < 3; ky++) for (let kx = 0; kx < 3; kx++) {
            const q = ky * 3 + kx, a0 = Wt[w0 + q], a1 = Wt[w1 + q], a2 = Wt[w2 + q], a3 = Wt[w3 + q];
            const ox0 = Math.max(0, Math.ceil((1 - kx) / st)), ox1 = Math.min(Wo - 1, Math.floor((Wi - kx) / st));
            for (let oy = 0; oy < Ho; oy++) {
              const iy = oy * st + ky - 1;
              if (iy < 0 || iy >= Hi) continue;
              const r = oy * Wo, irow = ib + iy * Wi + kx - 1;
              for (let ox = ox0; ox <= ox1; ox++) {
                const v = d[irow + ox * st], k = r + ox;
                out[b0 + k] += a0 * v; out[b1 + k] += a1 * v; out[b2 + k] += a2 * v; out[b3 + k] += a3 * v;
              }
            }
          }
        }
      }
      for (let p = 0; p < out.length; p++) if (out[p] < 0) out[p] = 0;
      return { d: out, c: co, h: Ho, w: Wo };
    }
    for (let o = 0; o < co; o++) {
      const ob = o * plane;
      out.fill(Wt[s.b + o], ob, ob + plane);
      for (let c = 0; c < ci; c++) {
        const ib = c * Hi * Wi, wb = s.w + (o * ci + c) * 9;
        for (let ky = 0; ky < 3; ky++) for (let kx = 0; kx < 3; kx++) {
          const wv = Wt[wb + ky * 3 + kx];
          const ox0 = Math.max(0, Math.ceil((1 - kx) / st)), ox1 = Math.min(Wo - 1, Math.floor((Wi - kx) / st));
          for (let oy = 0; oy < Ho; oy++) {
            const iy = oy * st + ky - 1;
            if (iy < 0 || iy >= Hi) continue;
            const orow = ob + oy * Wo, irow = ib + iy * Wi + kx - 1;
            if (st === 1) for (let ox = ox0; ox <= ox1; ox++) out[orow + ox] += wv * d[irow + ox];
            else for (let ox = ox0; ox <= ox1; ox++) out[orow + ox] += wv * d[irow + ox * st];
          }
        }
      }
      for (let p = ob; p < ob + plane; p++) if (out[p] < 0) out[p] = 0;
    }
    return { d: out, c: co, h: Ho, w: Wo };
  }

  /** Block wie in PyTorch: zwei Faltungen */
  block(/** @type {T} */ t, /** @type {string} */ name) { return this.conv(this.conv(t, `${name}.0`), `${name}.1`); }

  /**
   * Streifen → Logits (Float32Array, H·W + 1). strip: Bytes 6 × H × W ab off (Datensatz-Format)
   * @param {Uint8Array} strip
   */
  run(strip, off = 0) {
    const [, H, W] = this.meta.eingang, n = H * W, x = new Float32Array(9 * n);
    for (let c = 0; c < 3; c++) for (let p = 0; p < n; p++) {
      const a = Math.fround(strip[off + c * n + p] / 255), b = Math.fround(strip[off + (c + 3) * n + p] / 255);
      x[c * n + p] = a; x[(c + 3) * n + p] = b; x[(c + 6) * n + p] = a - b; // Differenz ausdrücklich, wie im Training
    }
    const e0 = this.block({ d: x, c: 9, h: H, w: W }, 'e0'), e1 = this.block(e0, 'e1'), e2 = this.block(e1, 'e2'), e3 = this.block(e2, 'e3'), e4 = this.block(e3, 'e4');
    const d3 = this.block(cat(up(e4, e3), e3), 'd3'), d2 = this.block(cat(up(d3, e2), e2), 'd2'), d1 = this.block(cat(up(d2, e1), e1), 'd1'), d0 = this.block(cat(up(d1, e0), e0), 'd0');
    const out = new Float32Array(n + 1), k = this.meta.kopf, a = this.meta.aussen, Wt = this.W;
    for (let p = 0; p < n; p++) { let v = Wt[k.b]; for (let c = 0; c < k.ci; c++) v += Wt[k.w + c] * d0.d[c * n + p]; out[p] = v; }
    let v = Wt[a.b];
    const m = e4.h * e4.w;
    for (let c = 0; c < a.ci; c++) { let s = 0; for (let p = 0; p < m; p++) s += e4.d[c * m + p]; v += Wt[a.w + c] * (s / m); }
    out[n] = v;
    return out;
  }
}

/** Bilinear auf die Größe von ref (wie F.interpolate, align_corners=False) */
function up(/** @type {T} */ t, /** @type {T} */ ref) {
  const Ho = ref.h, Wo = ref.w, Hi = t.h, Wi = t.w, out = new Float32Array(t.c * Ho * Wo);
  const idx = (/** @type {number} */ dst, /** @type {number} */ nIn, /** @type {number} */ nOut) => {
    let src = (nIn / nOut) * (dst + 0.5) - 0.5;
    if (src < 0) src = 0;
    const i0 = Math.floor(src), i1 = Math.min(i0 + 1, nIn - 1);
    return [i0, i1, src - i0];
  };
  const xs = Array.from({ length: Wo }, (_, x) => idx(x, Wi, Wo)), ys = Array.from({ length: Ho }, (_, y) => idx(y, Hi, Ho));
  for (let c = 0; c < t.c; c++) {
    const ib = c * Hi * Wi, ob = c * Ho * Wo;
    for (let y = 0; y < Ho; y++) {
      const [y0, y1, ly] = ys[y], r0 = ib + y0 * Wi, r1 = ib + y1 * Wi;
      for (let x = 0; x < Wo; x++) {
        const [x0, x1, lx] = xs[x];
        out[ob + y * Wo + x] = (1 - ly) * ((1 - lx) * t.d[r0 + x0] + lx * t.d[r0 + x1]) + ly * ((1 - lx) * t.d[r1 + x0] + lx * t.d[r1 + x1]);
      }
    }
  }
  return { d: out, c: t.c, h: Ho, w: Wo };
}

/** Kanäle aneinanderhängen (gleiche Größe) */
function cat(/** @type {T} */ a, /** @type {T} */ b) {
  const out = new Float32Array(a.d.length + b.d.length);
  out.set(a.d, 0); out.set(b.d, a.d.length);
  return { d: out, c: a.c + b.c, h: a.h, w: a.w };
}

/**
 * Logits → Spitze: gewichteter Mittelpunkt im Fenster (±r Zellen) um das Maximum, Wahrscheinlichkeit „nicht im Streifen“
 * und Masse (Anteil der Wahrscheinlichkeit im Fenster; Maß für die eigene Sicherheit). Wie vorhersage() in trainiere.py.
 */
export function tipFromLogits(/** @type {Float32Array} */ logits, /** @type {number} */ H, /** @type {number} */ W, r = 3) {
  const n = H * W;
  let mx = -Infinity;
  for (let k = 0; k <= n; k++) if (logits[k] > mx) mx = logits[k];
  let sum = 0;
  const p = new Float64Array(n + 1);
  for (let k = 0; k <= n; k++) { p[k] = Math.exp(logits[k] - mx); sum += p[k]; }
  let best = 0;
  for (let k = 0; k < n; k++) { p[k] /= sum; if (p[k] > p[best]) best = k; }
  const pOut = p[n] / sum, jm = Math.floor(best / W), im = best % W;
  let s = 0, si = 0, sj = 0;
  for (let j = Math.max(0, jm - r); j <= Math.min(H - 1, jm + r); j++) for (let i = Math.max(0, im - r); i <= Math.min(W - 1, im + r); i++) {
    const q = p[j * W + i]; s += q; si += q * i; sj += q * j;
  }
  return { i: si / s, j: sj / s, pOut, mass: s / Math.max(1e-12, 1 - pOut) };
}
