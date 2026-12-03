// Dynamischer Checkout-Assistent: berechnet alle gültigen Finish-Wege und sortiert sie spielpraktisch.
import { ALL_DARTS, makeDart, parseLabel } from './board.js';

// Bevorzugte Doppel (beliebte, gut teilbare Doppel zuerst)
const DOUBLE_PREF = [20, 16, 8, 18, 12, 10, 4, 6, 2, 14, 5, 3, 9, 7, 11, 13, 15, 17, 19, 1];
const TRIPLE_PREF = [20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1];

export const DEFAULT_OUT = { outMode: 'double', bullIsDouble: true };

export function isDoubleDart(d, opts = DEFAULT_OUT) {
  return d.mult === 2 && (d.seg !== 25 || opts.bullIsDouble !== false);
}

export function isValidFinish(d, opts = DEFAULT_OUT) {
  if (d.score <= 0) return false;
  if (opts.outMode === 'straight') return true;
  if (opts.outMode === 'master') return isDoubleDart(d, opts) || d.mult === 3;
  return isDoubleDart(d, opts);
}

/** Kann der Rest mit genau einem Dart beendet werden? (Basis für Checkout-Versuche) */
export function isOneDartFinish(rem, opts = DEFAULT_OUT) {
  return ALL_DARTS.some((d) => d.score === rem && isValidFinish(d, opts));
}

function finishPenalty(d, opts) {
  if (opts.outMode === 'straight') {
    if (d.seg === 25) return d.mult === 2 ? 14 : 10;
    if (d.mult === 1) return 0;
    if (d.mult === 2) return 6 + DOUBLE_PREF.indexOf(d.seg) * 0.5;
    return 8 + TRIPLE_PREF.indexOf(d.seg) * 0.3;
  }
  if (d.seg === 25) return 30;
  if (d.mult === 2) return DOUBLE_PREF.indexOf(d.seg) * 2.5;
  return 12 + TRIPLE_PREF.indexOf(d.seg) * 0.8; // Triple-Finish (Master-Out)
}

function setupPenalty(d) {
  if (d.seg === 25) return d.mult === 2 ? 24 : 16;
  if (d.mult === 1) return 2;
  if (d.mult === 3) return 10 + TRIPLE_PREF.indexOf(d.seg) * 0.6;
  return 28 + DOUBLE_PREF.indexOf(d.seg) * 0.3;
}

function orderSetups(a, b) {
  return (b.mult === 3) - (a.mult === 3) || b.score - a.score;
}

// Übliche Wege für Double-Out (Bull zählt als Doppel), wie auf den verbreiteten Checkout-Tabellen, nach denen auch
// Profis spielen (seit v48, Wunsch des Nutzers 03.12.2026). Eine einzige verbindliche Tabelle gibt es nicht; wo es
// gleichwertige Varianten gibt, steht der gebräuchlichste Weg. Gerade Reste bis 40: direkt das Doppel (unten ergänzt).
// Bogey-Zahlen (169, 168, 166, 165, 163, 162, 159) haben keinen Weg.
const STANDARD_TEXT = `
170 T20 T20 Bull|167 T20 T19 Bull|164 T20 T18 Bull|161 T20 T17 Bull|160 T20 T20 D20|158 T20 T20 D19|157 T20 T19 D20
156 T20 T20 D18|155 T20 T19 D19|154 T20 T18 D20|153 T20 T19 D18|152 T20 T20 D16|151 T20 T17 D20|150 T20 T18 D18
149 T20 T19 D16|148 T20 T16 D20|147 T20 T17 D18|146 T20 T18 D16|145 T20 T15 D20|144 T20 T20 D12|143 T20 T17 D16
142 T20 T14 D20|141 T20 T19 D12|140 T20 T20 D10|139 T20 T13 D20|138 T20 T18 D12|137 T20 T19 D10|136 T20 T20 D8
135 T20 T17 D12|134 T20 T14 D16|133 T20 T19 D8|132 T20 T16 D12|131 T20 T13 D16|130 T20 T20 D5|129 T19 T16 D12
128 T18 T14 D16|127 T20 T17 D8|126 T19 T19 D6|125 25 T20 D20|124 T20 T16 D8|123 T19 T16 D9|122 T18 T20 D4
121 T20 T11 D14|120 T20 S20 D20|119 T19 T12 D13|118 T20 S18 D20|117 T20 S17 D20|116 T20 S16 D20|115 T20 S15 D20
114 T20 S14 D20|113 T20 S13 D20|112 T20 T12 D8|111 T20 S11 D20|110 T20 Bull|109 T20 S9 D20|108 T20 S16 D16
107 T19 Bull|106 T20 S10 D18|105 T20 S13 D16|104 T18 Bull|103 T19 S6 D20|102 T20 S10 D16|101 T17 Bull|100 T20 D20
99 T19 S10 D16|98 T20 D19|97 T19 D20|96 T20 D18|95 T19 D19|94 T18 D20|93 T19 D18|92 T20 D16|91 T17 D20|90 T20 D15
89 T19 D16|88 T20 D14|87 T17 D18|86 T18 D16|85 T15 D20|84 T20 D12|83 T17 D16|82 Bull D16|81 T19 D12|80 T20 D10
79 T19 D11|78 T18 D12|77 T19 D10|76 T20 D8|75 T17 D12|74 T14 D16|73 T19 D8|72 T16 D12|71 T13 D16|70 T10 D20
69 T19 D6|68 T20 D4|67 T17 D8|66 T10 D18|65 T19 D4|64 T16 D8|63 T13 D12|62 T10 D16|61 T15 D8|60 S20 D20|59 S19 D20
58 S18 D20|57 S17 D20|56 S16 D20|55 S15 D20|54 S14 D20|53 S13 D20|52 S20 D16|51 S19 D16|50 S18 D16|49 S17 D16
48 S16 D16|47 S15 D16|46 S6 D20|45 S13 D16|44 S12 D16|43 S11 D16|42 S10 D16|41 S9 D16|39 S7 D16|37 S5 D16|35 S3 D16
33 S1 D16|31 S15 D8|29 S13 D8|27 S19 D4|25 S9 D8|23 S7 D8|21 S5 D8|19 S3 D8|17 S1 D8|15 S7 D4|13 S5 D4|11 S3 D4
9 S1 D4|7 S3 D2|5 S1 D2|3 S1 D1`;

/** Standardweg (Double-Out) je Rest: Map(rem → [Dart…]) */
export const STANDARD_CHECKOUTS = (() => {
  const map = new Map();
  for (const entry of STANDARD_TEXT.split(/[|\n]/).map((s) => s.trim()).filter(Boolean)) {
    const [rem, ...labels] = entry.split(/\s+/);
    map.set(Number(rem), labels.map(parseLabel));
  }
  for (let r = 2; r <= 40; r += 2) map.set(r, [makeDart(r / 2, 2)]);
  return map;
})();

/** Standardweg für diesen Rest und so viele Darts, wenn er passt (nur Double-Out mit Bull als Doppel), sonst null */
export function standardCheckout(rem, dartsLeft = 3, opts = DEFAULT_OUT) {
  opts = { ...DEFAULT_OUT, ...opts };
  if (opts.outMode !== 'double' || opts.bullIsDouble === false) return null;
  const route = STANDARD_CHECKOUTS.get(rem);
  return route && route.length <= dartsLeft ? route : null;
}

const cache = new Map();
const optKey = (o) => `${o.outMode}|${o.bullIsDouble !== false ? 1 : 0}`;

/**
 * Liefert Checkout-Wege für `rem` Restpunkte mit maximal `dartsLeft` Darts: zuerst der Standardweg (Double-Out,
 * Tabelle oben), danach die übrigen nach Bewertung sortiert. Jeder Weg: { darts: [Dart...], cost }.
 * Leeres Array = kein Checkout möglich.
 */
export function findCheckouts(rem, dartsLeft = 3, opts = DEFAULT_OUT, limit = 4) {
  opts = { ...DEFAULT_OUT, ...opts };
  const key = `${rem}|${dartsLeft}|${optKey(opts)}`;
  let all = cache.get(key);
  if (!all) {
    all = computeCheckouts(rem, dartsLeft, opts);
    const std = standardCheckout(rem, dartsLeft, opts);
    if (std) {
      const id = std.map((d) => d.label).join(' ');
      all = [{ darts: std, cost: routeCost(std, opts), standard: true }, ...all.filter((r) => r.darts.map((d) => d.label).join(' ') !== id)];
    }
    cache.set(key, all);
  }
  return all.slice(0, limit);
}

/** Bewertung eines Wegs (kleiner = besser): Zahl der Darts, Doppel am Ende, Vorbereitungswürfe */
function routeCost(darts, opts) {
  const setups = darts.slice(0, -1);
  return setups.length * 1000 + finishPenalty(darts[darts.length - 1], opts) + setups.reduce((a, d) => a + setupPenalty(d), 0);
}

function computeCheckouts(rem, dartsLeft, opts) {
  if (!Number.isInteger(rem) || rem < 1 || rem > 180 || dartsLeft < 1) return [];
  const byScore = new Map();
  for (const d of ALL_DARTS) {
    if (!isValidFinish(d, opts)) continue;
    if (!byScore.has(d.score)) byScore.set(d.score, []);
    byScore.get(d.score).push(d);
  }
  const routes = [];
  const seen = new Set();
  const add = (setups) => {
    const sum = setups.reduce((a, d) => a + d.score, 0);
    const fs = byScore.get(rem - sum);
    if (!fs) return;
    const sorted = [...setups].sort(orderSetups);
    for (const f of fs) {
      const darts = [...sorted, f];
      const id = darts.map((d) => d.label).join(' ');
      if (seen.has(id)) continue;
      seen.add(id);
      routes.push({ darts, cost: routeCost(darts, opts) });
    }
  };
  add([]);
  if (dartsLeft >= 2) for (const a of ALL_DARTS) if (a.score < rem) add([a]);
  if (dartsLeft >= 3) {
    for (let i = 0; i < ALL_DARTS.length; i++) {
      for (let j = i; j < ALL_DARTS.length; j++) {
        const a = ALL_DARTS[i], b = ALL_DARTS[j];
        if (a.score + b.score < rem) add([a, b]);
      }
    }
  }
  routes.sort((x, y) => x.cost - y.cost);
  return routes;
}

/** Wäre dieser Rest nach dem Dart ein Bust? */
export function wouldBust(rem, dart, opts = DEFAULT_OUT) {
  const nr = rem - dart.score;
  if (nr < 0) return true;
  if (nr === 1 && opts.outMode !== 'straight') return true;
  if (nr === 0 && !isValidFinish(dart, opts)) return true;
  return false;
}

const setupCache = new Map();
/**
 * Wenn mit den verbleibenden Darts kein Checkout möglich ist: Vorbereitungswurf,
 * der einen möglichst guten Rest stehen lässt. Liefert { dart, leave } oder null.
 */
export function setupShot(rem, dartsLeft, opts = DEFAULT_OUT) {
  opts = { ...DEFAULT_OUT, ...opts };
  const key = `${rem}|${dartsLeft}|${optKey(opts)}`;
  if (setupCache.has(key)) return setupCache.get(key);
  let best = null;
  for (const d of ALL_DARTS) {
    if (d.mult === 2) continue; // Doppel nicht als Vorbereitung
    if (wouldBust(rem, d, opts)) continue;
    const left = rem - d.score;
    if (left === 0) continue;
    let val;
    const now = dartsLeft > 1 ? findCheckouts(left, dartsLeft - 1, opts, 1)[0] : null;
    if (now) val = 2000 - now.cost;
    else {
      const next = findCheckouts(left, 3, opts, 1)[0];
      val = next ? 1000 - next.cost / 2 : -left;
    }
    val -= setupPenalty(d) * 2;
    if (!best || val > best.val) best = { dart: d, leave: left, val };
  }
  setupCache.set(key, best);
  return best;
}

/** Bekannte Rest-Situation für die Anzeige */
export function checkoutInfo(rem, dartsLeft, opts = DEFAULT_OUT) {
  const routes = findCheckouts(rem, dartsLeft, opts, 4);
  if (routes.length) return { possible: true, routes };
  const any = findCheckouts(rem, 3, opts, 1).length > 0;
  const setup = rem <= 180 ? setupShot(rem, dartsLeft, opts) : null;
  return { possible: false, routes: [], finishableNextVisit: any, setup };
}
