import { makeDart, parseLabel, scoreAt, targetPoint, SEGMENTS } from '../js/core/board.js';
import { findCheckouts, checkoutInfo, isOneDartFinish, STANDARD_CHECKOUTS, standardCheckout, planVisit, wouldBust } from '../js/core/checkout.js';
import { createMatch, addDart, replay, endVisit, undoDart, undoVisit, replaceDart, deleteDart, clearOpenVisit, confirmDart, improveCut } from '../js/core/x01.js';
import { matchStats } from '../js/core/stats.js';
import { simulateAverage, calibrateSigma, PERSONALITIES, Bot } from '../js/core/bot.js';
import { mulberry32 } from '../js/core/rng.js';
import { solveHomography, applyH, invertH } from '../js/vision/homography.js';
import { createMatch as _cm } from '../js/core/x01.js';

const results = [];
// ?only=Text: nur Tests, deren Name den Text enthält (zum schnellen Prüfen einzelner Tests)
const ONLY = typeof location !== "undefined" ? new URLSearchParams(location.search).get("only") : null;
// ?teil=1/3: nur jeder dritte Test; die drei Teile zusammen, je in einem eigenen Tab, sind die ganze Suite (seit v74)
const TEIL = typeof location !== 'undefined' ? (new URLSearchParams(location.search).get('teil')?.split('/').map(Number) || null) : null;
let nr = 0; // laufende Nummer, zählt auch ausgelassene Tests
function test(name, fn) {
  const n = nr++;
  if (ONLY && !name.includes(ONLY)) return;
  if (TEIL && n % TEIL[1] !== TEIL[0] - 1) return;
  try { fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, err: e.message }); }
}
function eq(a, b, msg = '') {
  const A = JSON.stringify(a), B = JSON.stringify(b);
  if (A !== B) throw new Error(`${msg} erwartet ${B}, erhalten ${A}`);
}
function ok(c, msg) { if (!c) throw new Error(msg || 'Bedingung falsch'); }
const P2 = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
const P1 = [{ id: 'a', name: 'A' }];
const D = (l) => parseLabel(l);
function throwAll(m, labels) { let r; for (const l of labels) r = addDart(m, D(l)); return r; }

// ---------- Scheibe ----------
test('Board: Segmentreihenfolge und Feldmitten', () => {
  for (const seg of SEGMENTS) for (const mult of [1, 2, 3]) {
    const p = targetPoint(seg, mult);
    eq(scoreAt(p.x, p.y).label, makeDart(seg, mult).label, `${seg}x${mult}`);
  }
  eq(scoreAt(0, 0).label, 'Bull');
  eq(scoreAt(0, 10).label, '25');
  eq(scoreAt(0, 171).label, 'Miss');
  eq(scoreAt(0, 103).label, 'T20');
  eq(scoreAt(103, 0).label, 'T6');
  eq(scoreAt(0, -103).label, 'T3');
  eq(scoreAt(-103, 0).label, 'T11');
});
test('Board: Drahtabstand', () => {
  ok(scoreAt(0, 103).wireDist > 3, 'T20-Mitte weit vom Draht');
  ok(scoreAt(0, 99.2).wireDist < 0.5, 'nahe Triple-Innenring');
});

// ---------- Checkout ----------
test('Checkout: 170 = T20 T20 Bull', () => {
  eq(findCheckouts(170, 3)[0].darts.map((d) => d.label), ['T20', 'T20', 'Bull']);
});
test('Checkout: Bogey-Nummern ohne Weg', () => {
  for (const r of [169, 168, 166, 165, 163, 162, 159]) eq(findCheckouts(r, 3).length, 0, `Rest ${r}`);
});
test('Checkout: alle anderen 2..170 sind mit 3 Darts checkbar (Double-Out)', () => {
  const bogey = new Set([169, 168, 166, 165, 163, 162, 159]);
  for (let r = 2; r <= 170; r++) if (!bogey.has(r)) ok(findCheckouts(r, 3).length > 0, `Rest ${r}`);
});
test('Checkout: Double-Out Endwurf ist immer Doppel', () => {
  for (let r = 2; r <= 170; r++) for (const route of findCheckouts(r, 3, undefined, 10)) {
    const last = route.darts[route.darts.length - 1];
    ok(last.mult === 2, `Rest ${r}: ${last.label}`);
    eq(route.darts.reduce((a, d) => a + d.score, 0), r, `Summe ${r}`);
  }
});
test('Checkout: 1 Rest im Double-Out nicht möglich, Straight-Out schon', () => {
  eq(findCheckouts(1, 3).length, 0);
  eq(findCheckouts(1, 3, { outMode: 'straight' })[0].darts.map((d) => d.label), ['S1']);
});
test('Checkout: Master-Out erlaubt Triple-Finish', () => {
  eq(findCheckouts(3, 1, { outMode: 'master' })[0].darts.map((d) => d.label), ['T1']);
  eq(findCheckouts(3, 1, { outMode: 'double' }).length, 0);
});
test('Checkout: Dart-Begrenzung und dynamische Neuberechnung', () => {
  eq(findCheckouts(110, 1).length, 0);
  ok(findCheckouts(110, 2).length > 0, '110 mit 2 Darts');
  eq(findCheckouts(40, 1)[0].darts.map((d) => d.label), ['D20']);
  eq(findCheckouts(32, 1)[0].darts.map((d) => d.label), ['D16']);
  ok(findCheckouts(90, 2)[0].darts.length === 2, '90 in 2 Darts');
});
test('Checkout: Bull nicht als Doppel', () => {
  eq(findCheckouts(50, 1, { bullIsDouble: false }).length, 0);
  ok(findCheckouts(50, 1).length === 1, 'Bull als Finish');
});
test('Checkout: Setup-Vorschlag wenn kein Finish möglich', () => {
  const info = checkoutInfo(99, 1);
  ok(!info.possible && info.setup, 'Setup vorhanden');
  ok(info.setup.leave >= 2, 'kein Bust');
});
test('Checkout: Plan für alle restlichen Darts ohne Finish (seit v54)', () => {
  const lbl = (p) => p.darts.map((d) => d.label).join(' ');
  const plan = (r, n, o) => { const p = planVisit(r, n, o); return `${lbl(p)} lässt ${p.leave}`; };
  // Rückmeldung des Nutzers 06.12.2026: bei 159 mit 1 Dart kam S2 („lässt 157“), bei 120 S20
  const p159 = planVisit(159, 1);
  ok(['T20', 'T19'].includes(lbl(p159)), `159 mit 1 Dart: ${plan(159, 1)}`);
  eq(plan(120, 1), 'T20 lässt 60');
  eq(plan(120, 2), 'T20 S20 lässt 40');
  eq(plan(160, 1), 'T20 lässt 100');
  eq(plan(99, 2), 'T19 S10 lässt 32');
  eq(plan(41, 1), 'S9 lässt 32');
  // Bogey-Zahlen: immer zuerst ein hohes Triple (welches, entscheidet der Rest nach einem Fehlwurf)
  for (const r of [169, 168, 166, 165, 163, 162, 159]) for (const n of [1, 2, 3]) {
    ok(['T20', 'T19', 'T18'].includes(planVisit(r, n).darts[0].label), `${r} mit ${n} Darts: ${plan(r, n)}`);
  }
  // mit Finish: der Weg; nach jedem Dart neu (120 → S20 getroffen → 100 mit 2 Darts)
  ok(planVisit(120, 3).finish && lbl(planVisit(120, 3)) === 'T20 S20 D20', '120 mit 3 Darts');
  ok(planVisit(100, 2).finish && lbl(planVisit(100, 2)) === 'T20 D20', '100 mit 2 Darts');
  // andere Regeln: Vorausschau statt Tabelle
  eq(planVisit(100, 1, { outMode: 'master' }).darts[0].label, 'T20', 'Master-Out 100/1');
  eq(planVisit(100, 1, { outMode: 'straight' }).darts[0].label, 'T20', 'Straight-Out 100/1');
  // nie überwerfen, im Double-Out nie 1 lassen, jeder Dart verplant; mit Standardweg dessen erster Dart (danach neu)
  for (const o of [undefined, { outMode: 'master' }, { outMode: 'straight' }, { bullIsDouble: false }]) {
    const opts = { outMode: 'double', bullIsDouble: true, ...o };
    for (let r = 2; r <= 170; r++) for (let n = 1; n <= 3; n++) {
      if (findCheckouts(r, n, opts).length) continue;
      const p = planVisit(r, n, opts), tag = `${opts.outMode}/${opts.bullIsDouble ? 'Bull' : '50'} ${r}/${n}`;
      if (!p) { ok(false, `${tag}: kein Plan`); continue; }
      ok(!p.finish && p.darts.length === n, `${tag}: ${lbl(p)}`);
      let rem = r;
      for (const d of p.darts) { ok(!wouldBust(rem, d, opts) && rem - d.score > 0, `${tag}: ${lbl(p)} überwirft`); rem -= d.score; }
      eq(rem, p.leave, `${tag}: Rest`);
      if (opts.outMode !== 'straight') ok(p.leave >= 2, `${tag}: lässt ${p.leave}`);
      const std = !o && STANDARD_CHECKOUTS.get(r);
      if (std) eq(p.darts[0].label, std[0].label, `${tag}: erster Dart wie im Standardweg (${lbl(p)})`);
      // mit einem Dart: Rest mit Weg, wenn ein Wurf einen solchen lassen kann
      if (n === 1 && [...Array(61).keys()].some((s) => r - s > 1 && findCheckouts(r - s, 3, opts).length && [1, 2, 3].some((m) => s % m === 0 && s / m <= 20 && s / m >= 1 && m !== 2))) {
        ok(findCheckouts(p.leave, 3, opts).length > 0, `${tag}: ${lbl(p)} lässt ${p.leave} ohne Weg`);
      }
    }
  }
});
test('Checkout: Ein-Dart-Finish', () => {
  ok(isOneDartFinish(40) && isOneDartFinish(50) && !isOneDartFinish(41) && !isOneDartFinish(42), 'DO');
  ok(isOneDartFinish(57, { outMode: 'master' }), 'MO T19');
});
test('Checkout: Standardwege wie auf der Profi-Tabelle (seit v48)', () => {
  const bogey = new Set([169, 168, 166, 165, 163, 162, 159]);
  const lbl = (r) => r.map((d) => d.label).join(' ');
  for (let r = 2; r <= 170; r++) {
    const std = STANDARD_CHECKOUTS.get(r);
    if (bogey.has(r)) { ok(!std, `Bogey ${r} ohne Weg`); continue; }
    ok(std && std.length >= 1 && std.length <= 3, `Rest ${r}: Weg vorhanden`);
    eq(std.reduce((a, d) => a + d.score, 0), r, `Rest ${r}: Summe von ${lbl(std)}`);
    ok(std[std.length - 1].mult === 2, `Rest ${r}: endet auf Doppel (${lbl(std)})`);
    ok(std.slice(0, -1).every((d) => d.score > 0), `Rest ${r}: keine leeren Würfe`);
    // mit 3 Darts in der Hand ist der Standardweg die Empfehlung
    eq(lbl(findCheckouts(r, 3)[0].darts), lbl(std), `Rest ${r} mit 3 Darts`);
    // mit 2 Darts: der Standardweg, wenn er höchstens 2 Darts braucht; sonst gibt es auch keinen anderen 2-Dart-Weg
    const two = findCheckouts(r, 2);
    if (std.length <= 2) eq(lbl(two[0].darts), lbl(std), `Rest ${r} mit 2 Darts`);
    else eq(two.length, 0, `Rest ${r}: mit 2 Darts nicht zu beenden`);
    // mit 1 Dart: nur, was direkt geht (50 = Bull)
    const one = findCheckouts(r, 1);
    if (r <= 40 && r % 2 === 0) eq(lbl(one[0].darts), `D${r / 2}`, `Rest ${r} mit 1 Dart`);
    else if (r === 50) eq(lbl(one[0].darts), 'Bull', 'Rest 50 mit 1 Dart');
    else eq(one.length, 0, `Rest ${r}: mit 1 Dart nicht zu beenden`);
  }
  // bekannte Wege als Stichprobe
  for (const [r, w] of [[170, 'T20 T20 Bull'], [167, 'T20 T19 Bull'], [160, 'T20 T20 D20'], [141, 'T20 T19 D12'], [121, 'T20 T11 D14'],
    [110, 'T20 Bull'], [100, 'T20 D20'], [99, 'T19 S10 D16'], [81, 'T19 D12'], [60, 'S20 D20'], [41, 'S9 D16'], [36, 'D18'], [3, 'S1 D1']]) eq(lbl(findCheckouts(r, 3)[0].darts), w, `Rest ${r}`);
  // andere Regeln: kein Standardweg, die Berechnung bleibt
  ok(!standardCheckout(100, 3, { outMode: 'master' }) && !standardCheckout(170, 3, { bullIsDouble: false }), 'nur Double-Out mit Bull als Doppel');
  eq(findCheckouts(170, 3, { bullIsDouble: false }).length, 0, '170 ohne Bull als Doppel');
  // Nach einem Fehlwurf neu: 100 → S20 getroffen → 80 mit 2 Darts → T20 D10
  eq(lbl(checkoutInfo(80, 2).routes[0].darts), 'T20 D10', 'Neuberechnung');
});

// ---------- X01 ----------
test('X01: Punkte und Spielerwechsel', () => {
  const m = createMatch({ settings: { startScore: 501 }, players: P2 });
  throwAll(m, ['T20', 'T20', 'T20']);
  const st = replay(m);
  eq(st.current.rem, [321, 501]);
  eq(st.currentPlayer, 1);
});
test('X01: Bust bei Überwerfen, bei Rest 1 und ohne Doppel', () => {
  let m = createMatch({ settings: { startScore: 40 }, players: P1 });
  let r = throwAll(m, ['S20', 'S19']);
  ok(r.visit.bust, 'Rest 1 = Bust');
  eq(replay(m).current.rem, [40]);
  m = createMatch({ settings: { startScore: 40 }, players: P1 });
  r = throwAll(m, ['T20']);
  ok(r.visit.bust, 'Überworfen');
  m = createMatch({ settings: { startScore: 40 }, players: P1 });
  r = throwAll(m, ['S20', 'S20']);
  ok(r.visit.bust, 'Auf 0 ohne Doppel');
  eq(replay(m).current.rem, [40]);
});
test('X01: Double-Out Leggewinn', () => {
  const m = createMatch({ settings: { startScore: 40, legsToWin: 2 }, players: P2 });
  const r = throwAll(m, ['D20']);
  eq(r.legWon, 0);
  const st = replay(m);
  eq(st.legsInSet, [1, 0]);
  eq(st.currentPlayer, 1, 'Nächstes Leg beginnt Spieler 2');
  eq(m.legs.length, 2);
});
test('X01: Straight-Out und Master-Out', () => {
  let m = createMatch({ settings: { startScore: 21, outMode: 'straight', legsToWin: 1 }, players: P1 });
  let r = throwAll(m, ['S20', 'S1']);
  eq(r.matchWon, 0);
  m = createMatch({ settings: { startScore: 60, outMode: 'master', legsToWin: 1 }, players: P1 });
  r = throwAll(m, ['T20']);
  eq(r.matchWon, 0, 'Master-Out mit Triple');
  m = createMatch({ settings: { startScore: 21, outMode: 'master', legsToWin: 1 }, players: P1 });
  r = throwAll(m, ['S20']);
  ok(r.visit.bust, 'Master-Out Rest 1 = Bust');
});
test('X01: Double-In', () => {
  const m = createMatch({ settings: { startScore: 501, inMode: 'double' }, players: P1 });
  throwAll(m, ['T20', 'D10', 'T20']);
  eq(replay(m).current.rem, [501 - 20 - 60]);
});
test('X01: Sets und Matchgewinn', () => {
  const m = createMatch({ settings: { startScore: 40, legsToWin: 2, setsToWin: 2 }, players: P2 });
  // Leg 1: A beginnt
  throwAll(m, ['D20']); // A 1:0
  throwAll(m, ['S1', 'S1', 'S1']); // B beginnt Leg 2 – kein Finish
  throwAll(m, ['D20']); // A gewinnt Set 1
  let st = replay(m);
  eq(st.setsWon, [1, 0]);
  eq(m.legs[m.legs.length - 1].set, 2);
  // Set 2: Leg 3 beginnt A (Rotation)
  throwAll(m, ['D20']);
  throwAll(m, ['S1', 'S1', 'S1']);
  const r = throwAll(m, ['D20']);
  eq(r.matchWon, 0);
  eq(m.status, 'finished');
});
test('X01: Aufnahme manuell beenden', () => {
  const m = createMatch({ players: P2 });
  throwAll(m, ['T20']);
  ok(endVisit(m), 'beendet');
  eq(replay(m).currentPlayer, 1);
  eq(endVisit(m), null, 'leere Aufnahme nicht beendbar');
});
test('X01: Undo über Leg- und Matchgrenzen', () => {
  const m = createMatch({ settings: { startScore: 40, legsToWin: 1 }, players: P2 });
  throwAll(m, ['D20']);
  eq(m.status, 'finished');
  undoDart(m);
  eq(m.status, 'running');
  eq(replay(m).current.rem, [40, 40]);
  const m2 = createMatch({ settings: { startScore: 40, legsToWin: 2 }, players: P2 });
  throwAll(m2, ['D20']);
  eq(m2.legs.length, 2);
  undoDart(m2);
  eq(m2.legs.length, 1);
  eq(replay(m2).currentPlayer, 0);
});
test('X01: Aufnahme rückgängig / wiederholen', () => {
  const m = createMatch({ players: P2 });
  throwAll(m, ['T20', 'T20', 'T20', 'S1']);
  ok(clearOpenVisit(m), 'offene Aufnahme verworfen');
  eq(replay(m).current.rem, [321, 501]);
  undoVisit(m);
  eq(replay(m).current.rem, [501, 501]);
});
test('X01: Korrektur mit Protokoll und Bust-Neubewertung', () => {
  const m = createMatch({ settings: { startScore: 100 }, players: P2 });
  throwAll(m, ['T20']);
  replaceDart(m, 0, 0, 0, D('S20'));
  eq(replay(m).current.rem, [80, 501 - 401]);
  eq(m.legs[0].visits[0].darts[0].original.label, 'T20');
  eq(m.corrections.length, 1);
  throwAll(m, ['S20', 'S20']); // A: 80 -> 40 offen? (S20,S20 -> 40) dann Aufnahme geschlossen
  // Korrektur, die einen Bust erzeugt, kürzt nachfolgende Darts
  const m2 = createMatch({ settings: { startScore: 60 }, players: P2 });
  throwAll(m2, ['S20', 'S20']);
  replaceDart(m2, 0, 0, 0, D('T20'));
  ok(replay(m2).current.visits[0].bust, 'Bust nach Korrektur');
  eq(m2.legs[0].visits[0].darts.length, 1, 'Darts nach Bust entfernt');
});
test('X01: Dart des gerade beendeten Legs ändern, solange im neuen noch nichts geworfen ist (seit v75)', () => {
  const zwei = () => createMatch({ settings: { startScore: 40, legsToWin: 2 }, players: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] });
  const m = zwei(); addDart(m, parseLabel('D20'));
  eq([m.legs.length, replay(m).legsTotal], [2, [1, 0]], 'Leg gewonnen, neues Leg angelegt');
  replaceDart(m, 0, 0, 0, parseLabel('S20'));
  eq([m.legs.length, replay(m).legsTotal, replay(m).current.rem, replay(m).currentPlayer], [1, [0, 0], [20, 40], 0], 'korrigiert: Leg läuft weiter');
  addDart(m, parseLabel('D10'));
  eq([m.legs.length, replay(m).legsTotal, m.legs[1].starter], [2, [1, 0], 1], 'danach richtig beendet, der andere beginnt');
  deleteDart(m, 0, 0, 1);
  eq([m.legs.length, replay(m).current.rem[0]], [1, 20], 'letzter Dart gelöscht: Leg wieder offen');
  addDart(m, parseLabel('D10')); addDart(m, parseLabel('S1'));
  let err = ''; try { replaceDart(m, 0, 0, 0, parseLabel('S5')); } catch (e) { err = e.message; }
  ok(/aktuellen Legs/.test(err) && m.legs.length === 2 && m.legs[1].visits.length === 1, 'im neuen Leg schon geworfen: gesperrt, nichts verändert');
  const e = createMatch({ settings: { startScore: 40, legsToWin: 1 }, players: [{ id: 'a', name: 'A' }] }); addDart(e, parseLabel('D20'));
  eq(e.status, 'finished'); replaceDart(e, 0, 0, 0, parseLabel('S20')); eq([e.status, replay(e).current.rem[0]], ['running', 20], 'Match wieder offen');
});
test('X01: unsicher gezählter Dart: Markierung bleibt gespeichert, Bestätigen und Korrigieren nehmen sie weg (seit v43)', () => {
  const m = createMatch({ players: P2 });
  addDart(m, { ...D('S20'), source: 'camera', conf: 0.42, unsure: true, camId: 'k:1' });
  addDart(m, { ...D('T5'), source: 'camera', conf: 0.38, unsure: true, camId: 'k:2' });
  const v = m.legs[0].visits[0];
  ok(v.darts[0].unsure && v.darts[1].unsure, 'Markierung nicht gespeichert');
  ok(replay(m).current.visits[0].darts[0].unsure, 'Markierung fehlt in der Auswertung (Anzeige)');
  eq(replay(m).current.rem, [501 - 35, 501], 'unsicher gezählt zählt normal');
  confirmDart(m, 0, 0, 0);
  ok(v.darts[0].confirmed && !v.darts[0].unsure, 'Bestätigen');
  replaceDart(m, 0, 0, 1, { ...D('T1'), camId: 'k:2' });
  ok(!v.darts[1].unsure && v.darts[1].corrected && v.darts[1].original.label === 'T5', 'Korrigieren');
  eq(replay(m).current.rem, [501 - 23, 501]);
});
test('X01: Abpraller zählt als Dart mit 0 Punkten, Aufnahme danach normal beendet (seit v49)', () => {
  const m = createMatch({ players: P2 });
  addDart(m, { ...D('S20'), source: 'camera', camId: 'k:1' });
  addDart(m, { ...D('S13'), source: 'camera', camId: 'k:2' });
  // beim Ziehen fehlte der dritte Pfeil: die App trägt ihn als abgeprallt ein
  const res = addDart(m, { ...D('Miss'), source: 'auto', bounce: true });
  ok(res.visit.closed, 'Aufnahme beendet');
  ok(m.legs[0].visits[0].darts[2].bounce, 'Kennzeichen „abgeprallt“ gespeichert');
  eq(replay(m).currentPlayer, 1, 'der nächste Spieler ist dran');
  eq(replay(m).current.rem, [501 - 33, 501]);
  const ps = matchStats(m).players[0];
  eq(ps.darts, 3, 'zählt als geworfener Dart'); eq(ps.cameraDarts, 2, 'nicht als Kamera-Treffer');
  // Korrigieren (doch ein Treffer) nimmt das Kennzeichen weg
  replaceDart(m, 0, 0, 2, D('S1'));
  ok(!m.legs[0].visits[0].darts[2].bounce, 'Korrektur'); eq(replay(m).current.rem, [501 - 34, 501]);
});
test('X01: Korrektur in einer älteren Aufnahme löscht spätere Darts nicht endgültig (seit v79)', () => {
  // Rest 50 nach der ersten Aufnahme; vertippt überwirft die zweite, zurückkorrigiert muss alles wieder da sein
  const m = createMatch({ settings: { startScore: 110 }, players: P2 });
  throwAll(m, ['S20', 'S20', 'S20', 'S1', 'S1', 'S1', 'S20', 'S10', 'S10', 'S1', 'S1', 'S1']);
  eq(replay(m).current.rem, [10, 104]);
  replaceDart(m, 0, 0, 0, D('T20'));
  eq([replay(m).current.visits[2].bust, m.legs[0].visits[2].darts.length], [true, 1], 'vertippt: spätere Aufnahme überwirft');
  addDart(m, D('Miss')); // das Spiel geht weiter
  replaceDart(m, 0, 0, 0, D('S20'));
  eq(replay(m).current.rem, [10, 104], 'zurückkorrigiert');
  eq(m.legs[0].visits[2].darts.map((d) => d.label), ['S20', 'S10', 'S10']);
  ok(!JSON.stringify(m).includes('"cut"'), 'nichts bleibt übrig');
  // weggefallener Dart, dann „Dart löschen“: der gelöschte bleibt weg, die dahinter rücken nach
  const l = createMatch({ settings: { startScore: 60 }, players: P2 }); throwAll(l, ['S1', 'S5', 'S7']);
  replaceDart(l, 0, 0, 0, D('T20')); eq([l.status, l.legs[0].visits[0].darts.length], ['running', 1], 'überwirft');
  deleteDart(l, 0, 0, 0); eq(l.legs[0].visits[0].darts.map((d) => d.label), ['S5', 'S7']); eq(replay(l).currentPlayer, 0, 'dritter Dart fehlt noch');
  // Rückgängig gibt Weggefallenes auf
  const u = createMatch({ settings: { startScore: 60 }, players: P2 }); throwAll(u, ['S1', 'S5', 'S7']);
  replaceDart(u, 0, 0, 1, D('T20')); undoDart(u); addDart(u, D('S3')); replaceDart(u, 0, 0, 0, D('S2'));
  eq(u.legs[0].visits[0].darts.map((d) => d.label), ['S2', 'S3'], 'kein alter Dart taucht wieder auf');
  // beim Ziehen besser zu sehen: gilt auch für einen weggefallenen Kamera-Pfeil, aber nie gegen den Spieler
  const c = createMatch({ settings: { startScore: 60 }, players: P2 }), K = (l2, camId, conf) => ({ ...D(l2), source: 'camera', camId, conf });
  for (const d of [K('S1', 'k:1', 0.9), K('S5', 'k:2', 0.3), K('S7', 'k:3', 0.3)]) addDart(c, d);
  replaceDart(c, 0, 0, 2, { ...D('S19'), camId: 'k:3' }); replaceDart(c, 0, 0, 0, D('T20'));
  eq([improveCut(c, 'k:2', K('S12', 'k:2', 0.9)), improveCut(c, 'k:3', K('S7', 'k:3', 0.95)), improveCut(c, 'k:9', K('S7', 'k:9', 1))], [true, false, false]);
  replaceDart(c, 0, 0, 0, D('S1')); eq(c.legs[0].visits[0].darts.map((d) => d.label), ['S1', 'S12', 'S19']);
});
test('X01: 600 zufällige Spiele, bis zu vier Korrekturen und zurück: Stand und alle Darts wie vorher (seit v79)', () => {
  const rnd = mulberry32(7901); let bust = 0, finish = 0;
  const FELDER = ['Miss', 'S1', 'S20', 'T20', 'T19', 'D20', 'D10', 'D2', 'Bull', '25', 'S5', 'T5'], nimm = () => FELDER[Math.floor(rnd() * FELDER.length)];
  const bild = (m) => JSON.stringify([m.status, m.winner, m.legs.map((l) => [l.set, l.leg, l.starter, l.visits.map((v) => [v.p, v.darts.map((d) => d.label)])]), replay(m).current.rem, replay(m).currentPlayer]);
  for (let k = 0; k < 600; k++) {
    const n = 1 + (k % 3), m = createMatch({ settings: { startScore: [101, 170, 301][k % 3], legsToWin: 1 + (k % 2), outMode: ['double', 'straight', 'master'][k % 3], inMode: k % 5 ? 'straight' : 'double' }, players: [...P2, { id: 'c', name: 'C' }].slice(0, n) });
    for (let d = 3 + Math.floor(rnd() * 30); d > 0 && m.status === 'running'; d--) addDart(m, D(nimm()));
    const soll = bild(m), li = m.legs[m.legs.length - 1].visits.length || m.legs.length === 1 ? m.legs.length - 1 : m.legs.length - 2, stapel = [];
    for (let c = 1 + Math.floor(rnd() * 4); c > 0; c--) {
      const vs = m.legs[li].visits, vi = Math.floor(rnd() * vs.length), di = Math.floor(rnd() * vs[vi].darts.length);
      stapel.push([vi, di, vs[vi].darts[di].label]); replaceDart(m, li, vi, di, D(nimm()));
      if (m.legs[li].visits.some((v) => v.cut)) bust++; if (m.legs[li].cut) finish++;
    }
    while (stapel.length) { const [vi, di, label] = stapel.pop(); replaceDart(m, li, vi, di, D(label)); }
    eq(bild(m), soll, `Spiel ${k}`);
  }
  ok(bust > 50 && finish > 20, `zu selten geprüft: ${bust}-mal hinter einem Bust, ${finish}-mal hinter einem Leggewinn`);
});
test('X01: Dart löschen', () => {
  const m = createMatch({ players: P2 });
  throwAll(m, ['T20', 'T19']);
  deleteDart(m, 0, 0, 1);
  eq(replay(m).current.rem, [441, 501]);
  eq(replay(m).currentPlayer, 0);
});

// ---------- Statistik ----------
test('Statistik: Average, First 9, 180er, Checkout-Quote', () => {
  const m = createMatch({ settings: { startScore: 501, legsToWin: 1 }, players: P1 });
  throwAll(m, ['T20', 'T20', 'T20', 'T20', 'T20', 'T20', 'T20', 'T19', 'D12']);
  const ps = matchStats(m).players[0];
  eq(ps.darts, 9);
  eq(ps.average, 167);
  eq(ps.first9, 167);
  eq(ps.c180, 2);
  eq(ps.coAttempts, 1);
  eq(ps.coRate, 1);
  eq(ps.highestCo, 141);
  eq(ps.bestLeg, 9);
});
test('Statistik: Bust-Darts zählen mit 0 Punkten, vergebene Matchdarts', () => {
  const m = createMatch({ settings: { startScore: 40, legsToWin: 1 }, players: P1 });
  throwAll(m, ['S20', 'D5', 'D5']); // 40 -> 20 (S20), D5 -> 10, D5 -> 0 Finish
  let ps = matchStats(m).players[0];
  eq(ps.coAttempts, 3, 'Versuche bei 40, 20 und 10');
  eq(ps.missedMatchDarts, 2);
  const m2 = createMatch({ settings: { startScore: 40, legsToWin: 1 }, players: P1 });
  throwAll(m2, ['T20']);
  ps = matchStats(m2).players[0];
  eq(ps.darts, 1); eq(ps.points, 0); eq(ps.busts, 1);
});

test('Statistik: Spieldauer zählt Pausen über 10 Minuten nicht mit (seit v81)', () => {
  const MIN = 60e3, T = 1766500000000;
  /** Match mit einem Dart zu jeder dieser Minuten nach dem Anlegen; ende: Minute des Matchendes */
  const dauer = (minuten, ende = null, status = 'finished') => {
    const m = createMatch({ settings: { startScore: 501, legsToWin: 1 }, players: P1 });
    minuten.forEach((t) => addDart(m, { ...D('S1'), t: T + t * MIN }));
    m.createdAt = T; m.updatedAt = T + (ende ?? Math.max(0, ...minuten)) * MIN;
    if (status === 'finished') { m.status = 'finished'; m.winner = 0; m.finishedAt = m.updatedAt; }
    return matchStats(m).duration / MIN;
  };
  eq(dauer([1, 2, 3, 12, 13]), 13, 'ohne Pause: alles, auch 9 Minuten am Stück');
  eq(dauer([1, 2, 3, 3 + 26 * 60, 4 + 26 * 60]), 4, '26 Stunden Unterbrechung zählen nicht');
  eq(dauer([30, 31, 50, 52]), 3, 'Pause vor dem ersten Dart und mitten im Spiel');
  eq(dauer([1, 2], 2 + 600), 2, 'Pause vor dem Ende, z. B. am nächsten Tag korrigiert');
  eq(dauer([1, 2, 500], 501, 'running'), 3, 'laufendes Match');
  eq(dauer([]), 0, 'noch kein Dart');
  const alt = createMatch({ settings: { startScore: 501 }, players: P1 }); throwAll(alt, ['S1', 'S1']);
  for (const d of alt.legs[0].visits[0].darts) delete d.t; alt.createdAt = T; alt.updatedAt = T + 40 * MIN;
  eq(matchStats(alt).duration / MIN, 40, 'Darts ohne Zeit (fremde Sicherung): wie bisher von Anfang bis Ende');
});

// ---------- Homographie ----------
test('Homographie: Hin- und Rücktransformation', () => {
  const src = [{ x: -100, y: 100 }, { x: 100, y: 100 }, { x: 100, y: -100 }, { x: -100, y: -100 }];
  const dst = [{ x: 0.2, y: 0.1 }, { x: 0.75, y: 0.18 }, { x: 0.7, y: 0.9 }, { x: 0.25, y: 0.8 }];
  const H = solveHomography(src, dst);
  for (let i = 0; i < 4; i++) {
    const p = applyH(H, src[i].x, src[i].y);
    ok(Math.abs(p.x - dst[i].x) < 1e-9 && Math.abs(p.y - dst[i].y) < 1e-9, `Punkt ${i}`);
  }
  const Hi = invertH(H);
  const q = applyH(Hi, ...Object.values(applyH(H, 33, -12)));
  ok(Math.abs(q.x - 33) < 1e-6 && Math.abs(q.y + 12) < 1e-6, 'Inverse');
});

// ---------- Bot ----------
const botResults = [];
test('Bot: kalibrierter Average trifft Zielwert (±3, unabhängige Simulation)', () => {
  for (const [avg, pers] of [[30, 'beginner'], [60, 'constant'], [90, 'scorer'], [120, 'pro']]) {
    const t0 = performance.now();
    const sigma = calibrateSigma(avg, pers);
    const dt = performance.now() - t0;
    const real = simulateAverage(sigma, PERSONALITIES[pers], 400, 98765);
    botResults.push(`${avg} ${pers}: σ=${sigma.toFixed(1)} mm → ${real.toFixed(1)} (Kalibrierung ${dt.toFixed(0)} ms)`);
    ok(Math.abs(real - avg) <= 3, `Ziel ${avg} (${pers}) ergab ${real.toFixed(1)}`);
  }
});
test('Bot: spielt ein komplettes Match regelkonform', () => {
  const m = createMatch({ settings: { startScore: 501, legsToWin: 2 }, players: [{ id: 'x', name: 'Bot', isBot: true }] });
  const bot = new Bot({ average: 80, personality: 'pro', seed: 7 });
  let guard = 0;
  while (m.status === 'running' && guard++ < 2000) {
    const st = replay(m);
    if (!st.openVisit) bot.startVisit();
    const p = st.currentPlayer;
    const rem = st.current.rem[p];
    addDart(m, bot.throwDart(rem, 3 - st.dartsInVisit, st.current.isIn[p], m.settings));
  }
  eq(m.status, 'finished');
});

// ---------- Bildverarbeitung (synthetische Szene) ----------
// Zeichnet eine Scheibe affin verzerrt (seitlicher Blickwinkel) und einen Pfeil mit dünner Spitze
// und breitem Flight. Prüft Kalibrier-Qualität, Auto-Schätzung und die komplette Erkennungskette.
const W = 480, HH = 270;
const A = { a: 0.62, b: 0.05, c: -0.02, d: -0.6, e: 250, f: 135 }; // Board(mm, y oben) → Pixel
const Hnorm = [A.a / W, A.c / W, A.e / W, A.b / HH, A.d / HH, A.f / HH, 0, 0, 1];
function boardToPx(x, y) { return { x: A.a * x + A.c * y + A.e, y: A.b * x + A.d * y + A.f }; }
function drawScene(darts = []) {
  const c = document.createElement('canvas'); c.width = W; c.height = HH;
  const g = c.getContext('2d');
  g.fillStyle = '#6b6f75'; g.fillRect(0, 0, W, HH);
  g.save();
  g.setTransform(A.a, A.b, A.c, A.d, A.e, A.f);
  g.fillStyle = '#111'; g.beginPath(); g.arc(0, 0, 225, 0, Math.PI * 2); g.fill();
  SEGMENTS.forEach((seg, i) => {
    const a1 = ((90 - i * 18 - 9) * Math.PI) / 180, a2 = ((90 - i * 18 + 9) * Math.PI) / 180;
    const ring = i % 2 === 0 ? '#c8282d' : '#13924a', single = i % 2 === 0 ? '#151515' : '#efe3c4';
    for (const [r1, r2, col] of [[15.9, 99, single], [99, 107, ring], [107, 162, single], [162, 170, ring]]) {
      g.fillStyle = col; g.beginPath(); g.arc(0, 0, r2, a1, a2); g.arc(0, 0, r1, a2, a1, true); g.closePath(); g.fill();
    }
  });
  g.fillStyle = '#13924a'; g.beginPath(); g.arc(0, 0, 15.9, 0, Math.PI * 2); g.fill();
  g.fillStyle = '#c8282d'; g.beginPath(); g.arc(0, 0, 6.35, 0, Math.PI * 2); g.fill();
  g.restore();
  for (const d of darts) {
    const tip = boardToPx(d.x, d.y);
    const tail = { x: tip.x + 46, y: tip.y - 30 };
    g.strokeStyle = '#9aa0a8'; g.lineWidth = 2; g.beginPath(); g.moveTo(tip.x, tip.y); g.lineTo(tip.x + 14, tip.y - 9); g.stroke();
    g.strokeStyle = '#3a4a9a'; g.lineWidth = 5; g.beginPath(); g.moveTo(tip.x + 14, tip.y - 9); g.lineTo(tip.x + 32, tip.y - 21); g.stroke();
    g.fillStyle = '#f2c230'; g.beginPath(); g.moveTo(tip.x + 30, tip.y - 20); g.lineTo(tail.x + 4, tail.y - 9); g.lineTo(tail.x + 8, tail.y + 6); g.closePath(); g.fill();
  }
  return g.getImageData(0, 0, W, HH);
}
const { DartDetector, measureRings, measureRingEdges, ringAdjust, measureWires, wireAdjust } = await import('../js/vision/detector.js');
const cal = await import('../js/vision/calibration.js');
test('Vision: Kalibrierqualität auf korrekt kalibrierter Szene > 90 %', () => {
  const q = cal.calibrationQuality(drawScene(), Hnorm).score;
  ok(q > 0.9, `Qualität ${q}`);
  const wrong = cal.rotateH(Hnorm, 18);
  ok(cal.calibrationQuality(drawScene(), wrong).ringScore < 0.3, 'falsch gedrehte Kalibrierung wird erkannt');
});

// Realistische Szene: echte Perspektive, gedämpfte Farben, warmes Licht, Rauschen, kleine Scheibe
const scene = await import('./scene.js');
const SMALL = scene.SIDE_VIEW.map((p) => ({ x: 0.5 + (p.x - 0.5) * 0.45, y: 0.5 + (p.y - 0.5) * 0.45 }));
// kleinste unterstützte Größe: Scheibe ca. 150 px hoch (darunter warnt die App)
const TINY = scene.SIDE_VIEW.map((p) => ({ x: 0.3 + (p.x - 0.5) * 0.36, y: 0.55 + (p.y - 0.5) * 0.36 }));
const calLog = [];
test('Vision: Auto-Kalibrierung bei Perspektive, wenig Licht und kleiner Scheibe', () => {
  for (const [name, light, pts, seed] of [['groß, hell', 1, scene.SIDE_VIEW, 1], ['klein, dunkel', 0.55, SMALL, 1], ['winzig, dunkel', 0.5, TINY, 1], ['klein, Seed 2', 0.7, SMALL, 2], ['klein, Seed 5', 0.8, SMALL, 5]]) {
    const { img, H } = scene.renderScene({ w: 1280, h: 720, pts, light, noise: name.includes('Seed') ? 5 : 10, seed });
    const r = cal.autoCalibrate(img);
    ok(r, `${name}: Scheibe gefunden`);
    const err = Math.max(...r.points.map((p, i) => Math.hypot((p.x - pts[i].x) * 1280, (p.y - pts[i].y) * 720)));
    const q = cal.calibrationQuality(img, r.H).score;
    const qt = cal.calibrationQuality(img, H).score;
    calLog.push(`${name}: Abweichung ${err.toFixed(1)} px, Qualität ${Math.round(q * 100)} % (ideal ${Math.round(qt * 100)} %)`);
    ok(err < 8, `${name}: Abweichung ${err.toFixed(1)} px`);
    ok(q > 0.9, `${name}: Qualität ${q.toFixed(2)}`);
  }
});
test('Vision: Auto-Kalibrierung bei verdrehter Scheibe, Hochformat und lila Wand', () => {
  // Hochformat 1080x1920 wie iPhone, Scheibe frontal-ish, um 7° verdreht, magentafarbene Wand
  const base = [{ x: 0.52, y: 0.12 }, { x: 0.93, y: 0.36 }, { x: 0.5, y: 0.58 }, { x: 0.08, y: 0.35 }];
  const H0 = cal.homographyFromPoints(base);
  for (const deg of [7, -6]) {
    const pts = cal.pointsFromH(cal.rotateH(H0, deg));
    const { img } = scene.renderScene({ w: 540, h: 960, pts, light: 0.8, noise: 6, seed: 4, wall: [70, 12, 52] });
    const r = cal.autoCalibrate(img);
    ok(r, `gedreht ${deg}°: Scheibe gefunden`);
    const err = Math.max(...r.points.map((p, i) => Math.hypot((p.x - pts[i].x) * 540, (p.y - pts[i].y) * 960)));
    const q = cal.calibrationQuality(img, r.H);
    calLog.push(`Hochformat, ${deg}° verdreht, lila Wand: Abweichung ${err.toFixed(1)} px, Qualität ${Math.round(q.score * 100)} % (Ringe ${Math.round(q.ringScore * 100)} %)`);
    ok(err < 6, `gedreht ${deg}°: Abweichung ${err.toFixed(1)} px`);
  }
});
test('Vision: Feinjustierung korrigiert verdrehte und gestreckte Kontur', () => {
  const { img } = scene.renderScene({ w: 1280, h: 720, pts: SMALL, light: 0.8, noise: 6 });
  const Ht = cal.homographyFromPoints(SMALL);
  // 8° verdreht und horizontal 12 % zu breit (wie im Praxisfall)
  const bad = cal.pointsFromH(cal.rotateH(Ht, 8));
  const cx = bad.reduce((a, p) => a + p.x, 0) / 4;
  const start = bad.map((p) => ({ x: cx + (p.x - cx) * 1.12, y: p.y }));
  const r = cal.refine(img, start);
  const err = Math.max(...r.points.map((p, i) => Math.hypot((p.x - SMALL[i].x) * 1280, (p.y - SMALL[i].y) * 720)));
  calLog.push(`Feinjustierung aus 8° verdreht + 12 % zu breit: ${err.toFixed(1)} px`);
  ok(err < 5, `Abweichung ${err.toFixed(1)} px`);
});
test('Vision: Feinjustierung korrigiert grob gesetzte Punkte', () => {
  const { img } = scene.renderScene({ w: 1280, h: 720, pts: SMALL, light: 0.7, noise: 8 });
  const rough = SMALL.map((p, i) => ({ x: p.x + [12, -9, 7, -11][i] / 1280, y: p.y + [-8, 10, 9, -6][i] / 720 }));
  const r = cal.refine(img, rough);
  const err = Math.max(...r.points.map((p, i) => Math.hypot((p.x - SMALL[i].x) * 1280, (p.y - SMALL[i].y) * 720)));
  calLog.push(`Feinjustierung: von ~15 px auf ${err.toFixed(1)} px`);
  ok(err < 5, `Abweichung nach Feinjustierung ${err.toFixed(1)} px`);
});
test('Vision: Qualität unterscheidet gute und verschobene Kalibrierung', () => {
  const { img, H } = scene.renderScene({ w: 1280, h: 720, pts: SMALL, light: 0.6, noise: 10 });
  const good = cal.calibrationQuality(img, H).score;
  const off = cal.calibrationQuality(img, cal.homographyFromPoints(SMALL.map((p) => ({ x: p.x + 10 / 1280, y: p.y })))).score;
  ok(good > 0.9 && off < 0.8, `gut ${good.toFixed(2)}, verschoben ${off.toFixed(2)}`);
});
test('Vision: Erkennung im Bildausschnitt bei kleiner Scheibe', () => {
  const W2 = 1280, H2 = 720;
  const base = scene.renderScene({ w: W2, h: H2, pts: SMALL, light: 0.8, noise: 4, seed: 3 });
  const crop = cal.boardCrop(base.H);
  const toCrop = (img) => {
    const c = document.createElement('canvas'); c.width = W2; c.height = H2; c.getContext('2d').putImageData(img, 0, 0);
    const sw = crop.w * W2, sh = crop.h * H2, s = Math.min(1, 640 / sw);
    const o = document.createElement('canvas'); o.width = Math.round(sw * s); o.height = Math.round(sh * s);
    o.getContext('2d').drawImage(c, crop.x * W2, crop.y * H2, sw, sh, 0, 0, o.width, o.height);
    return o.getContext('2d').getImageData(0, 0, o.width, o.height);
  };
  const det = new DartDetector();
  const first = toCrop(base.img);
  det.setCalibration(cal.cropH(base.H, crop), first.width, first.height);
  det.process(first);
  const placed = [];
  for (const [seg, mult] of [[20, 3], [19, 1], [8, 2]]) {
    placed.push({ ...targetPoint(seg, mult), len: 0.05 });
    const img = toCrop(scene.renderScene({ w: W2, h: H2, pts: SMALL, light: 0.8, noise: 4, seed: 3, darts: placed }).img);
    let evs = [];
    for (let k = 0; k < 8; k++) evs = evs.concat(det.process(img));
    const d = evs.find((e) => e.type === 'dart');
    ok(d, `${makeDart(seg, mult).label} erkannt`);
    const t = targetPoint(seg, mult);
    calLog.push(`Ausschnitt ${first.width}×${first.height}: ${makeDart(seg, mult).label} → ${d.hit.label} (${Math.round(d.conf * 100)} %, ${Math.hypot(d.board.x - t.x, d.board.y - t.y).toFixed(1)} mm)`);
    eq(d.hit.label, makeDart(seg, mult).label);
  }
});
test('Vision: automatische Erstschätzung liegt nahe an der echten Lage', () => {
  const g = cal.autoGuess(drawScene());
  ok(g, 'Schätzung vorhanden');
  const truth = cal.pointsFromH(Hnorm);
  const err = Math.max(...g.map((p, i) => Math.hypot((p.x - truth[i].x) * W, (p.y - truth[i].y) * HH)));
  ok(err < 25, `max. Abweichung ${err.toFixed(1)} px`);
});
const visionLog = [];
// Halterung eines LED-Rings (seit v51; echter Fall im Export v50: beim Ziehen um 7 px verrutscht, als Miss gezählt, danach
// erkannte die Erkennung die leere Scheibe nicht mehr): dunkelgrauer Steg mit Rillen von der Scheibenkante nach außen
function drawArm(img, H, w, h, off, deg = 40) {
  const Hpx = [H[0] * w, H[1] * w, H[2] * w, H[3] * h, H[4] * h, H[5] * h, H[6], H[7], H[8]], Hi = invertH(Hpx), d = img.data;
  const a = (deg * Math.PI) / 180, ux = Math.cos(a), uy = Math.sin(a), nx = -uy, ny = ux;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const b = applyH(Hi, x + 0.5, y + 0.5), t = b.x * ux + b.y * uy, s = b.x * nx + b.y * ny - off;
    if (t < 228 || t > 300 || Math.abs(s) > 9) continue;
    const v = Math.abs(Math.abs(s) - 4.5) < 0.8 || Math.abs(s) < 0.6 ? 38 : 72, i = (y * w + x) * 4;
    d[i] = v; d[i + 1] = v + 2; d[i + 2] = v + 6;
  }
  return img;
}
test('Vision: beim Ziehen verrutschte Halterung neben der Scheibe ist kein Pfeil, Entnahme wird erkannt (seit v51)', () => {
  const W2 = 1280, H2 = 720, pts = scene.SIDE_VIEW;
  const base = scene.renderScene({ w: W2, h: H2, pts, light: 0.8, noise: 4, seed: 3 });
  const crop = cal.boardCrop(base.H);
  const toCrop = (img) => {
    const c = document.createElement('canvas'); c.width = W2; c.height = H2; c.getContext('2d').putImageData(img, 0, 0);
    const sw = crop.w * W2, sh = crop.h * H2, s = Math.min(1, 640 / sw);
    const o = document.createElement('canvas'); o.width = Math.round(sw * s); o.height = Math.round(sh * s);
    o.getContext('2d').drawImage(c, crop.x * W2, crop.y * H2, sw, sh, 0, 0, o.width, o.height);
    return o.getContext('2d').getImageData(0, 0, o.width, o.height);
  };
  const frame = (darts, off) => { const r = scene.renderScene({ w: W2, h: H2, pts, light: 0.8, noise: 4, seed: 3, darts }); return toCrop(drawArm(r.img, r.H, W2, H2, off)); };
  const det = new DartDetector();
  const first = frame([], 0);
  det.setCalibration(cal.cropH(base.H, crop), first.width, first.height);
  det.process(first);
  const run = (img, n) => { let evs = []; for (let k = 0; k < n; k++) evs = evs.concat(det.process(img)); return evs; };
  const d1 = run(frame([{ ...targetPoint(20, 1), len: 0.05 }], 0), 8).filter((e) => e.type === 'dart');
  ok(d1.length === 1 && d1[0].hit.label === 'S20', `Pfeil vorher: ${d1.map((e) => e.hit.label).join(', ') || 'keiner'}`);
  det.awaitTakeout();
  // Ziehen: Hand vor der Scheibe (großes Störbild), dann leere Scheibe, Halterung um 8 mm (≈ 10 px) verrutscht
  const hand = frame([], 0); for (let i = 0; i < hand.data.length; i += 4) hand.data[i] = 255 - hand.data[i];
  run(hand, 2);
  const after = run(frame([], 8), 12), later = run(frame([], 8), 12);
  visionLog.push(`Halterung verrutscht: beim Ziehen ${after.map((e) => e.type).join(',')}, danach ${later.map((e) => e.type).join(',') || '–'}`);
  ok(after.some((e) => e.type === 'takeout') && !det.awaitingTakeout, 'Entnahme trotz verrutschter Halterung erkannt');
  const ph = [...after, ...later].filter((e) => e.type === 'dart');
  ok(!ph.length, `kein Pfeil aus der Halterung (gefunden: ${ph.map((e) => `${e.hit.label} ${Math.round(e.conf * 100)} %`).join(', ')})`);
});
// LED-Ring um die Scheibe (seit v52; echter Fall im Export v50: Ring stark verschoben, die nächsten zwei Pfeile gingen in
// der neuen Referenz verloren): dunkler Ring 255–280 mm mit hellen LED-Punkten, um dx mm seitlich verschoben
function drawRing(img, H, w, h, dx) {
  const Hpx = [H[0] * w, H[1] * w, H[2] * w, H[3] * h, H[4] * h, H[5] * h, H[6], H[7], H[8]], Hi = invertH(Hpx), d = img.data;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const b = applyH(Hi, x + 0.5, y + 0.5), bx = b.x - dx, r = Math.hypot(bx, b.y);
    if (r < 255 || r > 280) continue;
    const led = Math.abs(r - 267) < 3 && (Math.atan2(b.y, bx) * 180 / Math.PI + 360) % 6 < 2.5, i = (y * w + x) * 4;
    const v = led ? 235 : 58; d[i] = v; d[i + 1] = v + 2; d[i + 2] = v + 8;
  }
  return img;
}
function sideScene(extra) {
  const W2 = 1280, H2 = 720, pts = scene.SIDE_VIEW;
  const base = scene.renderScene({ w: W2, h: H2, pts, light: 0.8, noise: 4, seed: 3 });
  const crop = cal.boardCrop(base.H);
  const toCrop = (img) => {
    const c = document.createElement('canvas'); c.width = W2; c.height = H2; c.getContext('2d').putImageData(img, 0, 0);
    const sw = crop.w * W2, sh = crop.h * H2, s = Math.min(1, 640 / sw);
    const o = document.createElement('canvas'); o.width = Math.round(sw * s); o.height = Math.round(sh * s);
    o.getContext('2d').drawImage(c, crop.x * W2, crop.y * H2, sw, sh, 0, 0, o.width, o.height);
    return o.getContext('2d').getImageData(0, 0, o.width, o.height);
  };
  const frame = (darts, arg) => { const r = scene.renderScene({ w: W2, h: H2, pts, light: 0.8, noise: 4, seed: 3, darts }); return toCrop(extra(r.img, r.H, W2, H2, arg)); };
  return { frame, Hc: cal.cropH(base.H, crop) };
}
test('Vision: stark verschobener Ring neben der Scheibe verschluckt keine Pfeile, Entnahme klappt (seit v52)', () => {
  const { frame, Hc } = sideScene(drawRing);
  const dartA = { ...targetPoint(20, 1), len: 0.05 }, dartB = { ...targetPoint(3, 1), len: 0.05 };
  const make = (opts) => { const det = new DartDetector(opts); const f = frame([], 0); det.setCalibration(Hc, f.width, f.height); det.process(f); return det; };
  const run = (det, img, n) => { let evs = []; for (let k = 0; k < n; k++) evs = evs.concat(det.process(img)); return evs; };
  const lbl = (evs) => evs.filter((e) => e.type === 'dart').map((e) => `${e.hit.label} ${Math.round(e.conf * 100)} %`).join(', ') || 'keiner';
  // Probe: wie bis v51 (ohne Übernahme der Umgebung) bleibt es bei „große Veränderung“, der Pfeil wird nicht erkannt (im
  // Spiel wird das Bild nach drei solchen Auswertungen samt Pfeil zur neuen Referenz; hier sind die Bilder ohne Rauschen
  // gleich, dann wertet die Erkennung nicht erneut aus)
  const old = make({ absorbOutside: false });
  const o1 = run(old, frame([dartA], 25), 20);
  ok(o1.some((e) => e.type === 'large-change') && !o1.some((e) => e.type === 'dart'), `Probe ohne Übernahme: ${o1.map((e) => e.type).join(',')}`);
  const det = make({});
  // Ring 25 mm verschoben und gleichzeitig ein Pfeil (wie im echten Fall: Ring verstellt, dann geworfen)
  const e1 = run(det, frame([dartA], 25), 12);
  const d1 = e1.filter((e) => e.type === 'dart');
  ok(e1.some((e) => e.type === 'surroundings') && !e1.some((e) => e.type === 'lighting'), `Umgebung übernommen, keine Lichtveränderung (${[...new Set(e1.map((e) => e.type))].join(',')})`);
  ok(d1.length === 1 && d1[0].hit.label === 'S20', `Pfeil trotz verschobenem Ring: ${lbl(e1)}`);
  const e2 = run(det, frame([dartA, dartB], 25), 10);
  ok(e2.filter((e) => e.type === 'dart').map((e) => e.hit.label).join() === 'S3', `zweiter Pfeil: ${lbl(e2)}`);
  det.awaitTakeout();
  const hand = frame([], 25); for (let i = 0; i < hand.data.length; i += 4) hand.data[i] = 255 - hand.data[i];
  run(det, hand, 2);
  const e3 = run(det, frame([], 25), 12);
  ok(e3.some((e) => e.type === 'takeout') && !det.awaitingTakeout, `Entnahme erkannt (${[...new Set(e3.map((e) => e.type))].join(',')})`);
  ok(!e3.some((e) => e.type === 'dart'), `kein Phantom nach dem Ziehen: ${lbl(e3)}`);
  // Vergleich: derselbe Pfeil ohne verschobenen Ring (gleiche Sicherheit erwartet)
  const still = make({}), s1 = run(still, frame([dartA], 0), 12);
  visionLog.push(`Ring 25 mm verschoben: ohne Übernahme ${[...new Set(o1.map((e) => e.type))].join(',')}; mit: ${lbl(e1)}, dann ${lbl(e2)}, Ziehen ${[...new Set(e3.map((e) => e.type))].join(',')}; derselbe Pfeil ohne Ringverschiebung: ${lbl(s1)}`);
});
// Halterung dreht sich (seit v59; Nutzer 09.12.2026 gegen den Bot: am Anfang jeder eigenen Aufnahme schon ein Miss, einmal
// blieb die Entnahme aus, bis „Pfeile entfernt“ zweimal gedrückt war). Eine Drehung erklärt movedObject nicht.
test('Vision: gedrehte Halterung neben der Scheibe – kein Miss, kein Phantom nach dem Ziehen, Entnahme klappt (seit v59)', () => {
  const { frame, Hc } = sideScene((img, H, w, h, deg) => drawArm(img, H, w, h, 0, deg ?? 225));
  const A = { ...targetPoint(20, 1), len: 0.05 }, B = { ...targetPoint(3, 1), len: 0.05 }, C = { ...targetPoint(6, 1), len: 0.05 };
  const make = (opts) => { const det = new DartDetector(opts); const f = frame([], 225); det.setCalibration(Hc, f.width, f.height); det.process(f); return det; };
  const run = (det, img, n) => { let evs = []; for (let k = 0; k < n; k++) evs = evs.concat(det.process(img)); return evs; };
  const lbl = (evs) => evs.filter((e) => e.type === 'dart').map((e) => e.hit.label).join(',') || 'keiner';
  const hand = (img) => { const f = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height); for (let i = 0; i < f.data.length; i += 4) f.data[i] = 255 - f.data[i]; return f; };
  // apart: die Drehung wird allein ausgewertet (Pfeil trifft die Halterung); sonst zusammen mit dem nächsten Pfeil
  const play = (opts, apart) => {
    const det = make(opts), out = {};
    out.a = lbl(run(det, frame([A], 225), 8));
    if (apart) { det.hadMotion = true; out.turn = lbl(run(det, frame([A], 231), 30)); }
    out.b = lbl(run(det, frame([A, B], 231), 8));
    det.awaitTakeout();
    const t = [...run(det, hand(frame([], 231)), 3), ...run(det, frame([], 231), 14)];
    out.took = t.some((e) => e.type === 'takeout') && !det.awaitingTakeout;
    out.bot = lbl(run(det, frame([], 231), 40)); // der Bot wirft: hier darf nichts gefunden werden
    out.c = lbl(run(det, frame([C], 231), 8));
    return out;
  };
  const s = (o) => `${o.a}${o.turn != null ? ` | Drehung ${o.turn}` : ''} | ${o.b} | Entnahme ${o.took ? 'ja' : 'nein'} | Bot ${o.bot} | ${o.c}`;
  // leftOver (seit v63) fängt das Phantom nach dem Ziehen auch allein ab, für die Probe „wie bis v58“ also mit ausschalten
  const alt = { absorbOutsideOnly: false, leftOver: false }, p1 = play(alt, true), r1 = play({}, true), p2 = play(alt, false), r2 = play({}, false);
  visionLog.push(`Halterung 6° gedreht: allein bis v58 ${s(p1)}; neu ${s(r1)} · mit dem nächsten Pfeil bis v58 ${s(p2)}; neu ${s(r2)}`);
  ok(p1.turn === 'Miss' && p1.bot === 'Miss', `Probe wie bis v58: Miss aus der Drehung und nach dem Ziehen wieder (${s(p1)})`);
  ok(p2.b !== 'S3' || !p2.took, `Probe wie bis v58: im selben Bild verdrängt die Halterung den Pfeil oder hält die Entnahme auf (${s(p2)})`);
  for (const [o, n] of [[r1, 'allein'], [r2, 'mit dem nächsten Pfeil']]) {
    ok(o.a === 'S20' && o.b === 'S3' && o.c === 'S6', `${n}: echte Pfeile S20, S3, S6 (${s(o)})`);
    ok((o.turn ?? 'keiner') === 'keiner' && o.bot === 'keiner', `${n}: kein Miss aus der Halterung (${s(o)})`);
    ok(o.took, `${n}: Entnahme erkannt (${s(o)})`);
  }
});
// LED-Ring mit vier Armen und Halterungen am Rand der Scheibe (seit v69; Export v68 ab dsbzw): Ring 255–280 mm (gleichmäßig,
// eine Drehung ändert ihn nicht), Arme 228–300 mm, Halterung (Fuß mit Schraube) 204–228 mm, alles um deg gedreht
function drawRim(img, H, w, h, deg) {
  const Hi = invertH([H[0] * w, H[1] * w, H[2] * w, H[3] * h, H[4] * h, H[5] * h, H[6], H[7], H[8]]), d = img.data;
  const dirs = [0, 1, 2, 3].map((k) => { const a = ((deg + 90 * k) * Math.PI) / 180; return [Math.cos(a), Math.sin(a)]; });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const b = applyH(Hi, x + 0.5, y + 0.5), r = Math.hypot(b.x, b.y), i = (y * w + x) * 4;
    if (!(r > 200 && r < 300)) continue;
    let v = -1;
    if (r > 255 && r < 280) v = 58;
    for (const [ux, uy] of dirs) {
      const t = b.x * ux + b.y * uy, s = -b.x * uy + b.y * ux;
      if (t >= 228 && t <= 300 && Math.abs(s) <= 9) v = Math.abs(Math.abs(s) - 4.5) < 0.8 || Math.abs(s) < 0.6 ? 38 : 72;
      else if (t >= 204 && t < 228 && Math.abs(s) <= 7) v = Math.hypot(t - 214, s) < 2.5 ? 160 : 64;
    }
    if (v >= 0) { d[i] = v; d[i + 1] = v + 2; d[i + 2] = v + 6; }
  }
  return img;
}
test('Vision: LED-Ring beim Ziehen verdreht, Halterung am Rand – Scheibe gilt als leer, neues Leerbild (seit v69)', () => {
  const { frame, Hc } = sideScene((img, H, w, h, deg) => drawRim(img, H, w, h, deg ?? 45));
  const A = { ...targetPoint(20, 1), len: 0.05 }, B = { ...targetPoint(6, 1), len: 0.05 }, C = { ...targetPoint(3, 1), len: 0.05 };
  const make = (opts) => { const det = new DartDetector(opts); const f = frame([], 45); det.setCalibration(Hc, f.width, f.height); det.process(f); return det; };
  const run = (det, img, n) => { let evs = []; for (let k = 0; k < n; k++) evs = evs.concat(det.process(img)); return evs; };
  const lbl = (evs) => evs.filter((e) => e.type === 'dart').map((e) => e.hit.label).join(',') || 'keiner';
  const hand = (img) => { const f = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height); for (let i = 0; i < f.data.length; i += 4) f.data[i] = 255 - f.data[i]; return f; };
  // zwei Aufnahmen; bei jedem Ziehen dreht sich der Ring um 1,5° weiter (wie im Export v68: Arme einige Millimeter verschoben)
  const play = (opts) => {
    const det = make(opts), out = { darts: [], after: [], fresh: [] };
    let deg = 45;
    for (const D of [A, B]) {
      out.darts.push(lbl(run(det, frame([D], deg), 8)));
      det.awaitTakeout();
      const before = det.emptyRef;
      deg += 1.5;
      const t = [...run(det, hand(frame([], deg)), 3), ...run(det, frame([], deg), 14)];
      out.took = (out.took ?? true) && t.some((e) => e.type === 'takeout') && !det.awaitingTakeout;
      out.after.push([...new Set(t.filter((e) => e.type !== 'waiting-takeout').map((e) => e.type))].join(','));
      out.fresh.push(det.emptyRef !== before);
    }
    out.c = lbl(run(det, frame([C], deg), 8));
    return out;
  };
  const s = (o) => `Pfeile ${o.darts.join(' ')} | nach dem Ziehen ${o.after.join(' / ')} | neues Leerbild ${o.fresh.map((f) => (f ? 'ja' : 'nein')).join(' ')} | Entnahmen ${o.took ? 'ja' : 'nein'} | danach ${o.c}`;
  const p = play({ rimEmptyMm: 0 }), r = play({});
  visionLog.push(`Ring beim Ziehen je 1,5° gedreht: wie bis v68 ${s(p)}; neu ${s(r)}`);
  // wie bis v68 stört die Halterung: nach dem Ziehen „unklar“ oder zurückgestellt („moving“), Phantom oder fehlende Entnahme
  ok(p.after.some((a) => /unclear|dart|moving/.test(a)) || p.darts.join() !== 'S20,S6' || !p.took, `Probe wie bis v68: Halterung stört (${s(p)})`);
  ok(r.darts.join() === 'S20,S6' && r.c === 'S3', `echte Pfeile S20, S6, S3 (${s(r)})`);
  ok(r.took && r.after.every((a) => !/unclear|dart/.test(a)), `nach dem Ziehen kein „unklar“, kein Phantom (${s(r)})`);
  ok(r.fresh.every(Boolean), `nach jedem Ziehen neues Leerbild (${s(r)})`);
});
test('Vision: Licht fällt anders, ein weißes Feld wird heller – kein Pfeil, echte Pfeile dort zählen (seit v60)', () => {
  // Exporte v45 und v58: ein weißes Feld wird rund 8 % heller (Belichtung), v52–v59: gelber (LED-Ring verrutscht), ohne Pfeil.
  // Hier heller: Das Weiß der Simulation ist schon gelblich, gelber erklärt sie dort als Schatten.
  const tint = (img, H, w, h, on) => {
    if (!on) return img;
    const Hi = invertH([H[0] * w, H[1] * w, H[2] * w, H[3] * h, H[4] * h, H[5] * h, H[6], H[7], H[8]]), d = img.data;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4; const b = applyH(Hi, x + 0.5, y + 0.5); if (scoreAt(b.x, b.y).label !== 'S9') continue;
      d[i] *= 1.12; d[i + 1] *= 1.12; d[i + 2] *= 1.12;
    }
    return img;
  };
  const { frame, Hc } = sideScene(tint);
  const A = { ...targetPoint(20, 1), len: 0.05 }, B = { ...targetPoint(3, 1), len: 0.05 }, C = { ...targetPoint(9, 1), len: 0.05 };
  const run = (det, img, n) => { let evs = []; for (let k = 0; k < n; k++) evs = evs.concat(det.process(img)); return evs; };
  const lbl = (evs) => evs.filter((e) => e.type === 'dart').map((e) => e.hit.label).join(',') || 'keiner';
  const hand = (img) => { const f = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height); for (let i = 0; i < f.data.length; i += 4) f.data[i] = 255 - f.data[i]; return f; };
  const play = (opts) => {
    const det = new DartDetector(opts), f = frame([], false), out = {}; det.setCalibration(Hc, f.width, f.height); det.process(f);
    out.a = lbl(run(det, frame([A], false), 8));
    det.hadMotion = true; out.licht = lbl(run(det, frame([A], true), 20)); // Pfeil trifft den Ring
    out.b = lbl(run(det, frame([A, B], true), 8));
    det.awaitTakeout();
    const t = [...run(det, hand(frame([], true)), 3), ...run(det, frame([], true), 14)];
    out.took = t.some((e) => e.type === 'takeout') && !det.awaitingTakeout;
    out.bot = lbl(run(det, frame([], true), 40));
    out.c = lbl(run(det, frame([C], true), 8)); // echter Pfeil im veränderten Feld
    return out;
  };
  const s = (o) => `${o.a} | Licht ${o.licht} | ${o.b} | Entnahme ${o.took ? 'ja' : 'nein'} | leer ${o.bot} | ${o.c}`;
  const p = play({ lightMaxShare: 0 }), r = play({});
  visionLog.push(`Licht auf dem Feld 9 verändert: bis v59 ${s(p)}; neu ${s(r)}`);
  ok(p.licht === 'S9', `Probe wie bis v59: S9 ohne Pfeil (${s(p)})`);
  ok(r.licht === 'keiner' && r.bot === 'keiner', `kein Pfeil aus der Lichtänderung (${s(r)})`);
  ok(r.a === 'S20' && r.b === 'S3' && r.c === 'S9', `echte Pfeile S20, S3, S9 (${s(r)})`);
  ok(r.took, `Entnahme erkannt (${s(r)})`);
});
test('Vision: große Veränderung auf der Scheibe selbst wird nicht als Umgebung übernommen (seit v52)', () => {
  // halbe Scheibe stark abgedunkelt (z. B. Lampe aus, Schatten): bleibt „große Veränderung“ wie bis v51
  const shade = (img, H, w, h, on) => { if (!on) return img; const d = img.data; for (let y = 0; y < h; y++) for (let x = 0; x < w / 2; x++) { const i = (y * w + x) * 4; d[i] *= 0.45; d[i + 1] *= 0.45; d[i + 2] *= 0.45; } return img; };
  const { frame, Hc } = sideScene(shade);
  const det = new DartDetector(); const f = frame([], false); det.setCalibration(Hc, f.width, f.height); det.process(f);
  let evs = []; for (let k = 0; k < 14; k++) evs = evs.concat(det.process(frame([], true)));
  ok(!evs.some((e) => e.type === 'surroundings'), `nicht als Umgebung übernommen (${[...new Set(evs.map((e) => e.type))].join(',')})`);
  ok(!evs.some((e) => e.type === 'dart'), 'kein Pfeil aus dem Schatten');
});
test('Vision: „Dart löschen“ – die Erkennung vergisst den Pfeil, ein gelöschtes Phantom hält die Entnahme nicht auf (seit v52)', () => {
  const { frame, Hc } = sideScene((img) => img);
  const dartA = { ...targetPoint(20, 1), len: 0.05 }, stuck = { ...targetPoint(11, 1), len: 0.05 };
  const make = () => { const det = new DartDetector(); const f = frame([]); det.setCalibration(Hc, f.width, f.height); det.process(f); return det; };
  const run = (det, img, n) => { let evs = []; for (let k = 0; k < n; k++) evs = evs.concat(det.process(img)); return evs; };
  const results = [];
  for (const del of [false, true]) {
    const det = make();
    // „Phantom“: etwas, das erkannt wurde und beim Ziehen stecken bleibt (hier ein Pfeil, der nicht gezogen wird)
    const p = run(det, frame([stuck]), 8).find((e) => e.type === 'dart');
    const a = run(det, frame([stuck, dartA]), 8).find((e) => e.type === 'dart');
    ok(p && a, `beide erkannt (${p?.hit.label}, ${a?.hit.label})`);
    if (del) {
      ok(!det.forgetId(9999) && det.dartMem.length === 2, 'unbekannte Kennung ändert nichts');
      ok(det.forgetId(p.id) && det.dartMem.length === 1 && det.dartMem[0].id === a.id && det.dartsOnBoard === 1, 'gelöschter Pfeil vergessen, der andere bleibt');
    }
    det.awaitTakeout();
    const hand = frame([stuck]); for (let i = 0; i < hand.data.length; i += 4) hand.data[i] = 255 - hand.data[i];
    run(det, hand, 2);
    const evs = run(det, frame([stuck]), 12);
    results.push(evs.some((e) => e.type === 'takeout'));
  }
  ok(!results[0], 'Probe: ohne Löschen wartet die Erkennung weiter auf das Phantom');
  ok(results[1], 'nach „Dart löschen“ gilt die Entnahme, sobald der echte Pfeil gezogen ist');
});
// Pfeil steckt schon, bevor die Erkennung ihr erstes Bild hat (beim Kamerastart oder während „Kamera stellt scharf“):
// Er ist Teil des Leerbilds. Bis v52 erschien er nach dem Ziehen als Phantom (Spieltest 06.12.2026).
function pullHand(frame, darts, n = 10) {
  const out = [];
  for (let k = 0; k < n; k++) { const f = frame(darts); for (let i = 0; i < f.data.length; i += 4) if ((i >> 2) % f.width < f.width * (0.3 + 0.06 * k)) f.data[i] = 255 - f.data[i]; out.push(f); }
  return out;
}
test('Vision: Pfeil aus dem Leerbild wird mitgezogen – kein Phantom danach, neue Pfeile zählen (seit v53)', () => {
  const { frame, Hc } = sideScene((img) => img);
  const old = { ...targetPoint(11, 1), len: 0.05 }, dartA = { ...targetPoint(20, 1), len: 0.05 }, dartB = { ...targetPoint(3, 1), len: 0.05 }, dartC = { ...targetPoint(6, 1), len: 0.05 };
  const make = (opts) => { const det = new DartDetector(opts); const f = frame([old]); det.setCalibration(Hc, f.width, f.height); det.process(f); return det; };
  const run = (det, img, n) => { let evs = []; for (let k = 0; k < n; k++) evs = evs.concat(det.process(img)); return evs; };
  const runAll = (det, imgs) => imgs.flatMap((f) => det.process(f));
  const lbl = (evs) => evs.filter((e) => e.type === 'dart').map((e) => `${e.hit.label} ${Math.round(e.conf * 100)} %`).join(', ') || 'keiner';
  const play = (det) => {
    const a = run(det, frame([old, dartA]), 8), b = run(det, frame([old, dartA, dartB]), 8);
    det.awaitTakeout(); const hnd = runAll(det, pullHand(frame, []));
    const t = [...hnd, ...run(det, frame([]), 12)], later = run(det, frame([]), 12);
    const c = run(det, frame([dartC]), 8), d = run(det, frame([dartC, old]), 8);
    return { a, b, t, later, c, d, waiting: det.awaitingTakeout };
  };
  const p = play(make({ absorbPulled: false }));
  const r = play(make({}));
  visionLog.push(`Pfeil im Leerbild mitgezogen: bis v52 nach dem Ziehen ${lbl([...p.t, ...p.later])}; neu ${lbl([...r.t, ...r.later])}, danach ${lbl(r.c)}, ${lbl(r.d)}`);
  ok([...p.t, ...p.later].some((e) => e.type === 'dart'), `Probe wie bis v52: Phantom nach dem Ziehen (${lbl([...p.t, ...p.later])})`);
  ok(lbl(r.a) === lbl(p.a) && r.a.filter((e) => e.type === 'dart').map((e) => e.hit.label).join() === 'S20', `erster Pfeil: ${lbl(r.a)}`);
  ok(r.b.filter((e) => e.type === 'dart').map((e) => e.hit.label).join() === 'S3', `zweiter Pfeil: ${lbl(r.b)}`);
  ok(r.t.some((e) => e.type === 'takeout') && !r.waiting, 'Entnahme erkannt');
  ok(![...r.t, ...r.later].some((e) => e.type === 'dart'), `kein Phantom nach dem Ziehen: ${lbl([...r.t, ...r.later])}`);
  ok(r.c.filter((e) => e.type === 'dart').map((e) => e.hit.label).join() === 'S6', `neuer Pfeil danach: ${lbl(r.c)}`);
  ok(r.d.filter((e) => e.type === 'dart').map((e) => e.hit.label).join() === 'S11', `neuer Pfeil an der Stelle des alten: ${lbl(r.d)}`);
});
test('Vision: Pfeile stecken beim Kamerastart und werden vor dem ersten Wurf gezogen – kein Phantom (seit v53)', () => {
  const { frame, Hc } = sideScene((img) => img);
  const old1 = { ...targetPoint(11, 1), len: 0.05 }, old2 = { ...targetPoint(14, 3), len: 0.05 }, dartA = { ...targetPoint(20, 1), len: 0.05 };
  const make = (opts) => { const det = new DartDetector(opts); const f = frame([old1, old2]); det.setCalibration(Hc, f.width, f.height); det.process(f); run(det, f, 30); return det; };
  const run = (det, img, n) => { let evs = []; for (let k = 0; k < n; k++) evs = evs.concat(det.process(img)); return evs; };
  const lbl = (evs) => evs.filter((e) => e.type === 'dart').map((e) => `${e.hit.label} ${Math.round(e.conf * 100)} %`).join(', ') || 'keiner';
  const play = (det) => {
    const hnd = pullHand(frame, []).flatMap((f) => det.process(f));
    const t = [...hnd, ...run(det, frame([]), 12)], later = run(det, frame([]), 12), a = run(det, frame([dartA]), 8);
    return { t, later, a };
  };
  const p = play(make({ absorbPulled: false })), r = play(make({}));
  visionLog.push(`Pfeile beim Start, vor dem ersten Wurf gezogen: bis v52 ${lbl([...p.t, ...p.later])}; neu ${lbl([...r.t, ...r.later])}, danach ${lbl(r.a)}`);
  ok(![...r.t, ...r.later].some((e) => e.type === 'dart'), `kein Phantom nach dem Ziehen: ${lbl([...r.t, ...r.later])}`);
  ok(r.a.filter((e) => e.type === 'dart').map((e) => e.hit.label).join() === 'S20', `erster echter Pfeil: ${lbl(r.a)}`);
});
test('Vision: normale Aufnahme ohne alten Pfeil – ein gleich nach dem Ziehen geworfener Pfeil zählt (seit v53)', () => {
  // Fehler der ersten Fassung (Reihe 3401): Das Vergleichsbild wurde erst gemerkt, wenn eine Auswertung etwas fand – nach
  // dem Ziehen also mit dem nächsten Pfeil, der dann als „gezogener alter Pfeil“ verschluckt wurde
  const { frame, Hc } = sideScene((img) => img);
  const dartA = { ...targetPoint(20, 1), len: 0.05 }, dartB = { ...targetPoint(3, 1), len: 0.05 }, dartC = { ...targetPoint(6, 1), len: 0.05 };
  const run = (det, img, n) => { let evs = []; for (let k = 0; k < n; k++) evs = evs.concat(det.process(img)); return evs; };
  const lbl = (evs) => evs.filter((e) => e.type === 'dart').map((e) => e.hit.label).join(',') || 'keiner';
  for (const hand of [1, 10]) {
    const det = new DartDetector(); const f = frame([]); det.setCalibration(Hc, f.width, f.height); det.process(f);
    run(det, frame([dartA]), 8); run(det, frame([dartA, dartB]), 8);
    det.awaitTakeout();
    const t = [...pullHand(frame, [], hand).flatMap((g) => det.process(g)), ...run(det, frame([]), 8)];
    const c = run(det, frame([dartC]), 8);
    ok(t.some((e) => e.type === 'takeout') && lbl(t) === 'keiner', `${hand} Handbild(er): Entnahme ohne Pfeil (${[...new Set(t.map((e) => e.type))].join(',')})`);
    ok(det.sinceBig <= det.opts.pulledWindow + 8 && lbl(c) === 'S6' && !c.some((e) => e.type === 'pulled-old'), `${hand} Handbild(er): neuer Pfeil kurz danach: ${lbl(c)} (${[...new Set(c.map((e) => e.type))].join(',')})`);
  }
});
test('Vision: alter Pfeil steckt nach der Entnahme noch – kein Pfeil der nächsten Aufnahme, nie Teil des Leerbilds (seit v63)', () => {
  // Echter Fall (Export 07.12.2026, v54): dritter Pfeil nicht erkannt, von Hand eingetragen, beim Ziehen als letzter heraus
  const { frame, Hc } = sideScene((img) => img);
  const A = { ...targetPoint(20, 1), len: 0.05 }, B = { ...targetPoint(3, 1), len: 0.05 }, old = { ...targetPoint(11, 1), len: 0.05 }, C = { ...targetPoint(6, 1), len: 0.05 };
  const run = (det, img, n) => { let evs = []; for (let k = 0; k < n; k++) evs = evs.concat(det.process(img)); return evs; };
  const lbl = (evs) => evs.filter((e) => e.type === 'dart').map((e) => e.hit.label).join(',') || 'keiner', typ = (evs) => [...new Set(evs.map((e) => e.type))].join(',');
  const play = (opts, hand, leer) => {
    const det = new DartDetector(opts), f = frame([]); det.setCalibration(Hc, f.width, f.height); det.process(f);
    run(det, frame([A]), 8); run(det, frame([A, B]), 8);
    det.noteManual(); det.awaitTakeout(); // dritter Dart von Hand eingetragen, der Pfeil landet (für die Erkennung) erst jetzt
    run(det, frame([A, B, old]), 8);
    const t = [...pullHand(frame, [old], hand).flatMap((g) => det.process(g)), ...run(det, frame([old]), 20)];
    const z = leer ? [...pullHand(frame, [], 2).flatMap((g) => det.process(g)), ...run(det, frame([]), 12)] : [];
    const c = run(det, frame([C]), 14);
    det.awaitTakeout();
    const u = [...pullHand(frame, [], 4).flatMap((g) => det.process(g)), ...run(det, frame([]), 14)];
    return { t, z, c, u, det };
  };
  for (const hand of [2, 10]) for (const leer of [true, false]) {
    const alt = play({ leftOver: false }, hand, leer), r = play({}, hand, leer), name = `${hand} Handbilder, ${leer ? 'dann leer' : 'alter Pfeil und neuer im selben Bild'}`;
    visionLog.push(`Alter Pfeil nach der Entnahme, ${name}: bis v62 ${lbl([...alt.t, ...alt.z])} / ${lbl(alt.c)} / Entnahme ${alt.u.some((e) => e.type === 'takeout') ? 'ja' : 'NEIN'}; neu ${lbl([...r.t, ...r.z])} / ${lbl(r.c)} / ${r.u.some((e) => e.type === 'takeout') ? 'ja' : 'NEIN'}`);
    ok(r.t.some((e) => e.type === 'takeout'), `${name}: Entnahme erkannt (${typ(r.t)})`);
    ok(lbl([...r.t, ...r.z]) === 'keiner', `${name}: alter Pfeil zählt nicht noch einmal (${lbl([...r.t, ...r.z])})`);
    ok(lbl(r.c) === 'S6', `${name}: nächster Pfeil ${lbl(r.c)} (${typ(r.c)})`);
    ok(r.u.some((e) => e.type === 'takeout') && !r.det.awaitingTakeout && r.det.dartsOnBoard === 0, `${name}: nächste Entnahme erkannt (${typ(r.u)})`);
  }
});
test('Vision: dritter Pfeil unbemerkt, die zwei vorderen werden gezogen – er zählt als dritter Dart, nie ins Leerbild (seit v68)', () => {
  // Echter Fall (Export v67, 95okd → nxnwn): T5 und S20 erkannt, der dritte (in der 1) kam ohne ruhiges Bild davor, der Nutzer
  // zog die zwei vorderen, damit er gesehen wird. Bis v67: Entnahme, der dritte Abpraller (0) und 0,6 s später im Leerbild
  const { frame, Hc } = sideScene((img) => img);
  const P = (n, r = 1) => ({ ...targetPoint(n, r), len: 0.05 });
  const A0 = P(9), A = P(20), B = P(3), C = P(1), D = P(6), E = P(13);
  const run = (det, img, n) => { let evs = []; for (let k = 0; k < n; k++) evs = evs.concat(det.process(img)); return evs; };
  const lbl = (evs) => evs.filter((e) => e.type === 'dart').map((e) => `${e.hit.label}${e.late ? '*' : ''}`).join(',') || 'keiner', has = (evs, t) => evs.some((e) => e.type === t);
  const play = (opts) => {
    const det = new DartDetector(opts), f = frame([]); det.setCalibration(Hc, f.width, f.height); det.process(f);
    run(det, frame([A0]), 8); det.awaitTakeout(); // eine Aufnahme davor (das Leerbild ist dann geprüft)
    const t0 = [...pullHand(frame, [], 3).flatMap((g) => det.process(g)), ...run(det, frame([]), 12)];
    const w = [...run(det, frame([A]), 8), ...run(det, frame([A, B]), 8)];
    // der dritte steckt, während schon die Hand kommt; gezogen werden nur die zwei vorderen
    const t = [...pullHand(frame, [A, B, C], 2).flatMap((g) => det.process(g)), ...pullHand(frame, [C], 3).flatMap((g) => det.process(g)), ...run(det, frame([C]), 20)];
    if (det.roundDarts >= 3) det.awaitTakeout(); // wie das Spiel nach dem dritten Dart
    const u = [...pullHand(frame, [], 3).flatMap((g) => det.process(g)), ...run(det, frame([]), 14)];
    const c = [...run(det, frame([D]), 10), ...run(det, frame([D, E]), 10)];
    det.awaitTakeout();
    const v = [...pullHand(frame, [], 3).flatMap((g) => det.process(g)), ...run(det, frame([]), 14)];
    return { t0, w, t, u, c, v, det };
  };
  const alt = play({ revealLeft: false, ghostGuard: false }), r = play({});
  visionLog.push(`Dritter Pfeil wird beim Ziehen frei: bis v67 ${lbl(alt.t)}${has(alt.t, 'takeout') ? ' + Entnahme' : ''} / danach ${lbl([...alt.u, ...alt.c])} / Entnahme ${has(alt.v, 'takeout') ? 'ja' : 'NEIN'}; neu ${lbl(r.t)}${has(r.t, 'takeout') ? ' + Entnahme' : ''} / ${lbl([...r.u, ...r.c])} / ${has(r.v, 'takeout') ? 'ja' : 'NEIN'}`);
  ok(has(r.t0, 'takeout'), 'erste Entnahme erkannt');
  eq(lbl(r.w), 'S20,S3');
  eq(lbl(r.t), 'S1*', 'der freie Pfeil zählt als dritter Dart');
  ok(!has(r.t, 'takeout'), 'keine Entnahme, solange er steckt');
  ok(has(r.u, 'takeout') && !has(r.u, 'dart'), `Entnahme danach erkannt, kein Phantom (${lbl(r.u)})`);
  eq(lbl(r.c), 'S6,S13', 'nächste Aufnahme richtig');
  ok(has(r.v, 'takeout') && r.det.dartsOnBoard === 0, 'nächste Entnahme erkannt');
  // Gegenprobe: Aufnahme mit 2 Darts, der dritte prallt ab – beim Ziehen bleibt nichts, also wie bisher Entnahme
  const det = new DartDetector({}), f = frame([]); det.setCalibration(Hc, f.width, f.height); det.process(f);
  run(det, frame([A0]), 8); det.awaitTakeout(); pullHand(frame, [], 3).forEach((g) => det.process(g)); run(det, frame([]), 12);
  run(det, frame([A]), 8); run(det, frame([A, B]), 8);
  const g = [...pullHand(frame, [], 3).flatMap((x) => det.process(x)), ...run(det, frame([]), 14)];
  ok(has(g, 'takeout') && !has(g, 'dart'), `zwei Darts, beide gezogen: Entnahme, kein Pfeil (${lbl(g)})`);
});

test('Vision: Geist im Leerbild – Fleck von vor der Aufnahme zählt nicht, nach zwei Entnahmen wird das Leerbild repariert (seit v68)', () => {
  // Echter Fall (Export v67, dvex7 … obiv6): Im Leerbild steckte ein schon gezogener Pfeil. Nach jeder Entnahme fing leftOver den
  // Fleck ab, nur in der Referenz. In 6pqs3 deckte ein Pfeil die Stelle vor dem Ziehen ab, danach zählte der Geist als D1 92 %
  const { frame, Hc } = sideScene((img) => img);
  const P = (n, r = 1) => ({ ...targetPoint(n, r), len: 0.05 });
  const G = P(11), A = P(20), B = P(3), C = P(6), D = P(13);
  const run = (det, img, n) => { let evs = []; for (let k = 0; k < n; k++) evs = evs.concat(det.process(img)); return evs; };
  const lbl = (evs) => evs.filter((e) => e.type === 'dart').map((e) => e.hit.label).join(',') || 'keiner', has = (evs, t) => evs.some((e) => e.type === t);
  const play = (opts) => {
    // Leerbild mit dem Geist G (Pfeil steckte beim Start, ist aber schon gezogen; absorbPulled hat ihn nicht übernommen)
    const det = new DartDetector({ absorbPulled: false, ...opts }), f = frame([G]); det.setCalibration(Hc, f.width, f.height); det.process(f);
    // der Geist zeigt sich als Phantom, der Nutzer wählt „Kein Pfeil“ (wie nxnwn/1): Referenz ohne G, Leerbild mit G
    for (const e of run(det, frame([]), 10)) if (e.type === 'dart') det.dropDart(det.dartMem.findIndex((m) => m.id === e.id));
    const out = [];
    // vier Aufnahmen; in der dritten steckt ein Pfeil genau dort, wo der Geist ist, und verdeckt die Stelle vor dem Ziehen (wie 6pqs3)
    for (const darts of [[A], [B], [C, G], [D]]) {
      const evs = [];
      for (let k = 1; k <= darts.length; k++) evs.push(...run(det, frame(darts.slice(0, k)), 10));
      det.awaitTakeout();
      evs.push(...pullHand(frame, [], 3).flatMap((g) => det.process(g)), ...run(det, frame([]), 16));
      out.push({ evs });
    }
    return { out, det };
  };
  const alt = play({ ghostGuard: false }), r = play({});
  const show = (p) => p.out.map((x) => `${lbl(x.evs)}${has(x.evs, 'takeout') ? '' : ' (keine Entnahme)'}`).join(' | ');
  visionLog.push(`Geist im Leerbild: bis v67 ${show(alt)}; neu ${show(r)}`);
  eq(show(r), 'S20 | S3 | S6,S11 | S13', 'alle Aufnahmen richtig, jede Entnahme erkannt');
});

test('Vision: „Pfeile entfernt“ nimmt das Leerbild erst aus einem ruhigen Bild (seit v68)', () => {
  // Echter Fall (Export v67, s5vbb): Das Bild beim Antippen war 3 px verschoben, danach Phantom „Miss 5 %“ im Bot-Zug
  const { frame, Hc } = sideScene((img) => img);
  const A = { ...targetPoint(20, 1), len: 0.05 }, B = { ...targetPoint(6, 1), len: 0.05 };
  const shift = (img, dx) => { const o = new ImageData(img.width, img.height); for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) { const sx = Math.min(img.width - 1, Math.max(0, x - dx)), i = (y * img.width + x) * 4, j = (y * img.width + sx) * 4; o.data[i] = img.data[j]; o.data[i + 1] = img.data[j + 1]; o.data[i + 2] = img.data[j + 2]; o.data[i + 3] = 255; } return o; };
  const run = (det, img, n) => { let evs = []; for (let k = 0; k < n; k++) evs = evs.concat(det.process(img)); return evs; };
  const lbl = (evs) => evs.filter((e) => e.type === 'dart').map((e) => e.hit.label).join(',') || 'keiner';
  const play = (opts) => {
    const det = new DartDetector(opts), f = frame([]); det.setCalibration(Hc, f.width, f.height); det.process(f);
    run(det, frame([A]), 8);
    // Pfeil gezogen, ohne dass die Erkennung es merkt (hier: Entnahme wird nicht ausgewertet), dann der Knopf mit wackelndem Bild
    const tap = shift(frame([]), 3);
    if (!det.rebaseSoon()) det.rebase(tap);
    const z = [...run(det, tap, 1), ...run(det, shift(frame([]), 2), 1), ...run(det, frame([]), 14)];
    const c = run(det, frame([B]), 12);
    return { z, c, det };
  };
  const alt = play({ rebaseCalm: 0 }), r = play({});
  visionLog.push(`„Pfeile entfernt“ beim Wackeln: bis v67 ${lbl(alt.z)} / ${lbl(alt.c)}; neu ${lbl(r.z)} / ${lbl(r.c)}`);
  eq(lbl(r.z), 'keiner', 'kein Phantom nach dem Knopf');
  eq(lbl(r.c), 'S6', 'nächster Pfeil richtig');
  ok((r.det.trace || []).some((e) => /^Knopf: neues Leerbild/.test(e[1])) && r.det.trace.some((e) => /^neues Leerbild \(Knopf, ruhiges Bild\)/.test(e[1])), 'Knopf und neues Leerbild im Ablauf');
});

test('Vision: Ablauf der Erkennung wird mitgeschrieben und beim Abholen geleert (seit v63)', () => {
  const { frame, Hc } = sideScene((img) => img);
  const A = { ...targetPoint(20, 1), len: 0.05 };
  const det = new DartDetector(), f = frame([]); det.setCalibration(Hc, f.width, f.height); det.process(f);
  const still = frame([]); for (let k = 0; k < 12; k++) det.process(still); // dasselbe Bild immer wieder: Standbild
  for (let k = 0; k < 8; k++) det.process(frame([A]));
  det.awaitTakeout(); pullHand(frame, [], 4).forEach((g) => det.process(g)); for (let k = 0; k < 8; k++) det.process(frame([]));
  const t = det.takeTrace(), txt = t.map((e) => e[1]).join(' | ');
  for (const want of ['Standbild', '→ dart S20', 'Aufnahme fertig', 'Bewegung, ', '→ takeout']) ok(txt.includes(want), `„${want}“ fehlt: ${txt}`);
  ok(t.every((e, i) => e.length === 4 && e[2] >= 1 && e[3] >= e[0] && (!i || e[0] >= t[i - 1][0])), 'Zeiten aufsteigend, Anzahl ab 1');
  ok(t.every((e, i) => !i || e[1] !== t[i - 1][1]), 'gleiche Einträge zusammengefasst');
  eq(det.takeTrace().length, 0, 'nach dem Abholen leer');
  for (let k = 0; k < 500; k++) det.note(`x${k}`);
  eq(det.takeTrace().length, 200, 'höchstens 200 Einträge');
});
test('Vision: Kamera wackelt dauernd – verteilte Veränderung gilt als ruhig, Pfeil und Hand bleiben Bewegung (seit v66)', () => {
  // Echter Fall (Export v65, 14.12.2026): Nach einem Kameraneustart wackelte das Bild minutenlang um Bruchteile eines Pixels.
  // Einzelne Bildpunkte änderten sich verteilt über die ganze Scheibe, die Erkennung wartete 9–15 s auf Ruhe und fand dann
  // mehrere Pfeile auf einmal. Hier: in jedem Bild 0,6 % zufällig verteilte Bildpunkte stark verändert (feste Folge)
  const { frame, Hc } = sideScene((img) => img);
  const A = { ...targetPoint(20, 1), len: 0.05 }, B = { ...targetPoint(3, 1), len: 0.05 };
  let seed = 5;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const shake = (img) => {
    const o = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height), d = o.data, n = Math.round(0.006 * img.width * img.height);
    for (let k = 0; k < n; k++) { const p = 4 * Math.floor(rnd() * img.width * img.height); for (let c = 0; c < 3; c++) d[p + c] = (d[p + c] + 128) % 256; }
    return o;
  };
  const lbl = (evs) => evs.filter((e) => e.type === 'dart').map((e) => e.hit.label).join(',') || 'keiner';
  const play = (opts) => {
    seed = 5;
    const det = new DartDetector(opts), f0 = frame([]); det.setCalibration(Hc, f0.width, f0.height); det.process(f0);
    const feed = (img, n) => { const evs = [], kind = []; for (let k = 0; k < n; k++) { evs.push(...det.process(shake(img))); kind.push(det.lastShake ? 'w' : det.lastMotion > det.opts.motionFraction ? 'b' : '-'); } return { evs, kind: kind.join('') }; };
    const leer = feed(f0, 10), a = feed(frame([A]), 10), b = feed(frame([A, B]), 10);
    det.awaitTakeout();
    const handEvs = [], hand = pullHand(frame, [], 4).map((g) => { handEvs.push(...det.process(g)); return det.lastShake ? 'w' : 'b'; }).join('');
    const rest = feed(f0, 14), weg = { evs: [...handEvs, ...rest.evs], kind: rest.kind };
    return { det, leer, a, b, hand, weg };
  };
  const alt = play({ shakeDense: 0 }), r = play({});
  visionLog.push(`Kamera wackelt dauernd: bis v65 ${lbl(alt.a.evs)} / ${lbl(alt.b.evs)} / Entnahme ${alt.weg.evs.some((e) => e.type === 'takeout') ? 'ja' : 'nein'}; neu ${lbl(r.a.evs)} / ${lbl(r.b.evs)} / Entnahme ${r.weg.evs.some((e) => e.type === 'takeout') ? 'ja' : 'nein'} (Bilder: ${r.a.kind} ${r.b.kind})`);
  ok(lbl(alt.a.evs) === 'keiner', `Probe: bis v65 bleibt die Erkennung beim Wackeln stehen (${lbl(alt.a.evs)}, ${alt.a.kind})`);
  ok(lbl(alt.weg.evs) === 'keiner' && lbl(r.weg.evs) === 'keiner', `kein Pfeil nach der Entnahme (${lbl(alt.weg.evs)}, ${lbl(r.weg.evs)})`);
  eq(lbl(r.leer.evs), 'keiner', 'Wackeln allein ist kein Pfeil');
  eq(lbl(r.a.evs), 'S20', `erster Pfeil beim Wackeln (${r.a.kind})`);
  eq(lbl(r.b.evs), 'S3', `zweiter Pfeil beim Wackeln (${r.b.kind})`);
  ok(r.a.kind[0] === 'b' && r.b.kind[0] === 'b', `Einschlag bleibt Bewegung (${r.a.kind[0]}, ${r.b.kind[0]})`);
  ok(!r.hand.includes('w'), `Hand bleibt Bewegung (${r.hand})`);
  ok(r.weg.evs.some((e) => e.type === 'takeout') && r.det.dartsOnBoard === 0, `Entnahme beim Wackeln erkannt (${r.weg.kind}; ${r.weg.evs.map((e) => e.type).join(',')})`);
  const txt = r.det.takeTrace().map((e) => e[1]).join(' | ');
  ok(txt.includes('Wackeln, ') && txt.includes('Bewegung, '), `Ablauf trennt Wackeln und Bewegung: ${txt}`);
});
test('Vision: Pfeil, der wie Wackeln aussieht, wird ausgewertet, sobald das Bild so bleibt (seit v72)', () => {
  // Echter Fall (Export v71 vom 21.12.2026, 15ute): Ein dünner, schräger S18 veränderte 0,21 % der Scheibe, aber keine Zelle
  // über 29 %. Er galt beim Einschlag und in jeder regelmäßigen Prüfung als Wackeln und kam erst 13 s später mit dem nächsten
  // Pfeil, in falscher Reihenfolge. Hier erzwungen: shakeCellShare über 1, dann ist keine Zelle dicht und jede kleine
  // Veränderung gilt als Wackeln (die Bilder sind ohne Rauschen gleich)
  const { frame, Hc } = sideScene((img) => img);
  const A = { ...targetPoint(20, 1), len: 0.05 }, B = { ...targetPoint(3, 1), len: 0.05 };
  const lbl = (evs) => evs.filter((e) => e.type === 'dart').map((e) => e.hit.label).join(',') || 'keiner';
  const play = (opts) => {
    const det = new DartDetector({ shakeCellShare: 1.01, ...opts }), f0 = frame([]); det.setCalibration(Hc, f0.width, f0.height); det.process(f0);
    const feed = (img, n) => {
      const evs = [], kind = []; let at = -1;
      for (let k = 0; k < n; k++) { const e = det.process(img); if (at < 0 && e.some((x) => x.type === 'dart')) at = k; evs.push(...e); kind.push(det.lastShake ? 'w' : det.lastMotion > det.opts.motionFraction ? 'b' : '-'); }
      return { evs, kind: kind.join(''), at };
    };
    const leer = feed(f0, 15), a = feed(frame([A]), 40), b = feed(frame([A, B]), 40);
    return { det, leer, a, b };
  };
  const alt = play({ shakeStay: 0 }), r = play({});
  visionLog.push(`Pfeil wie Wackeln: bis v71 ${lbl(alt.a.evs)} / ${lbl(alt.b.evs)}; neu ${lbl(r.a.evs)} nach ${r.a.at} Bildern / ${lbl(r.b.evs)} nach ${r.b.at} (Bilder: ${r.a.kind.slice(0, 3)} ${r.b.kind.slice(0, 3)})`);
  ok(alt.a.kind[0] === 'w' && alt.b.kind[0] === 'w', `Probe: Einschlag gilt als Wackeln (${alt.a.kind.slice(0, 3)}, ${alt.b.kind.slice(0, 3)})`);
  ok(lbl(alt.a.evs) === 'keiner' && lbl(alt.b.evs) === 'keiner', `Probe: bis v71 bleiben die Pfeile liegen (${lbl(alt.a.evs)}, ${lbl(alt.b.evs)})`);
  eq(lbl(r.leer.evs), 'keiner', 'leere Scheibe: kein Pfeil');
  eq(lbl(r.a.evs), 'S20', 'erster Pfeil gefunden');
  eq(lbl(r.b.evs), 'S3', 'zweiter Pfeil allein gefunden (richtige Reihenfolge)');
  const lim = 12 + r.det.opts.stableFrames;
  ok(r.a.at >= 0 && r.a.at <= lim && r.b.at >= 0 && r.b.at <= lim, `gefunden nach höchstens ${lim} Bildern (${r.a.at}, ${r.b.at})`);
  ok(r.det.takeTrace().some((e) => e[1] === 'Veränderung bleibt, kein Wackeln'), 'Ablauf nennt die zweite Prüfung');
});
test('Vision: Einschlag unter der Bewegungsschwelle (Pfeil am Rand) wird so schnell ausgewertet wie jeder andere (seit v73)', () => {
  // Echter Fall (Export v72 vom 23.12.2026, kx6ft): Zwei Miss dicht nebeneinander im Zahlenring veränderten je weniger als
  // 0,15 % der Scheibe. Erst die regelmäßige Prüfung alle 12 ruhigen Bilder sah nach, beide steckten schon, einer blieb
  // ungezählt. Hier erzwungen: Bewegungsschwelle 5 % (jeder Pfeil liegt darunter), Wackelregel aus
  const { frame, Hc } = sideScene((img) => img);
  const A = { ...targetPoint(20, 1), len: 0.05 }, B = { ...targetPoint(3, 1), len: 0.05 };
  const f0 = frame([]), fA = frame([A]), fAB = frame([A, B]);
  const mix = (a, b, q) => { const o = new ImageData(a.width, a.height); for (let i = 0; i < o.data.length; i++) o.data[i] = a.data[i] * (1 - q) + b.data[i] * q; return o; };
  const lbl = (evs) => evs.filter((e) => e.type === 'dart').map((e) => e.hit.label).join(',') || 'keiner';
  const make = (opts, lead) => {
    const det = new DartDetector({ motionFraction: 0.05, shakeDense: 0, ...opts }); det.setCalibration(Hc, f0.width, f0.height); det.process(f0);
    const seen = [], ev0 = det.evaluate.bind(det); det.evaluate = (d) => { seen.push(d); return ev0(d); };
    for (let k = 0; k < lead; k++) det.process(f0);
    return { det, seen };
  };
  const feed = (det, img, n) => { const evs = []; let at = -1, max = 0; for (let k = 0; k < n; k++) { const e = det.process(img); max = Math.max(max, det.lastMotion); if (at < 0 && e.some((x) => x.type === 'dart')) at = k; evs.push(...e); } return { evs, at, max }; };
  // 1) Zwei Pfeile nacheinander, der erste gleich nach einer regelmäßigen Prüfung, der zweite 7 Bilder später
  const zwei = (opts) => { const { det, seen } = make(opts, 12), n0 = seen.length, a = feed(det, fA, 7), b = feed(det, fAB, 20); return { det, a, b, evals: seen.length - n0 }; };
  const alt = zwei({ softHit: 0 }), r = zwei({});
  visionLog.push(`Einschlag unter der Schwelle: bis v72 ${lbl(alt.a.evs)} (nach ${alt.a.at}) / ${lbl(alt.b.evs)} (nach ${alt.b.at}); neu ${lbl(r.a.evs)} (nach ${r.a.at}) / ${lbl(r.b.evs)} (nach ${r.b.at}), Veränderung ${(100 * r.a.max).toFixed(2)} %`);
  ok(r.a.max > 0.0003 && r.a.max < 0.05 && r.b.max > 0.0003 && r.b.max < 0.05, `Probe: beide unter der Schwelle (${r.a.max}, ${r.b.max})`);
  eq(lbl(alt.a.evs), 'keiner', 'Probe: bis v72 kommt der erste nicht vor dem zweiten');
  eq(alt.b.evs.filter((e) => e.type === 'dart').length, 1, `Probe: bis v72 geht wie im echten Fall ein Pfeil verloren (${lbl(alt.b.evs)})`);
  eq(lbl(r.a.evs), 'S20', 'erster Pfeil sofort'); eq(lbl(r.b.evs), 'S3', 'zweiter Pfeil allein');
  const want = r.det.opts.stableFrames;
  ok(r.a.at === want && r.b.at === want, `je nach ${want} ruhigen Bildern (${r.a.at}, ${r.b.at})`);
  eq(r.evals, 2, 'nicht öfter ausgewertet als nötig');
  ok(r.det.takeTrace().some((e) => e[1] === 'leiser Einschlag'), 'steht im Ablauf');
  // 2) Der Einschlag fällt genau auf eine regelmäßige Prüfung, der Pfeil ist erst halb zu sehen: Das Bild wird nicht ausgewertet
  const half = mix(f0, fA, 0.5), quer = (opts) => { const { det, seen } = make(opts, 23); const evs = [...det.process(half), ...feed(det, fA, 8).evs]; return { evs, halb: seen.some((d) => d === half.data) }; };
  const qAlt = quer({ softHit: 0 }), q = quer({});
  ok(qAlt.halb, 'Probe: bis v72 wurde das halbe Bild ausgewertet');
  ok(!q.halb && lbl(q.evs) === 'S20', `halbes Bild nicht ausgewertet, danach ${lbl(q.evs)}`);
  // 3) Dauernde leichte Unruhe (in jedem Bild ein Fleck an anderer Stelle, erst nach 7 Bildern wieder an derselben, also nicht im
  // Abstand der zweiten Prüfung): nie lange ruhig, die regelmäßige Prüfung bleibt gleich oft
  const flicker = (img, k) => { const o = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height); const cx = Math.round(o.width * 0.5), cy = Math.round(o.height * 0.5); for (let y = -7; y < 7; y++) for (let x = -7; x < 7; x++) { const i = 4 * ((cy + y) * o.width + cx + x + 20 * (k % 7) - 60); o.data[i] = o.data[i + 1] = 255 - o.data[i]; } return o; };
  const wert = (opts) => { const { det, seen } = make(opts, 12), n0 = seen.length; let min = 1; for (let k = 0; k < 96; k++) { det.process(flicker(f0, k)); min = Math.min(min, det.lastMotion); } return { n: seen.length - n0, min }; };
  const wAlt = wert({ softHit: 0 }), w = wert({});
  ok(w.min >= 0.0003, `Probe: in jedem Bild unruhig (${w.min})`);
  ok(w.n <= wAlt.n && w.n >= wAlt.n - 1 && w.n >= 5, `gleich oft ausgewertet (bis v72 ${wAlt.n}, neu ${w.n})`);
  // 4) Sehr kleine Veränderung, auch unter der Schwelle für den leisen Einschlag (lar1o, hier softHit 4 %): öfter nachsehen, aber erst
  // auswerten, wenn das Bild 5 Bilder später noch genauso aussieht – auch wenn der halbe Pfeil genau auf ein Nachsehen fällt
  const winzig = (lead, opts) => { const { det, seen } = make({ softHit: 0.04, ...opts }, lead), e0 = det.process(half), r = feed(det, fA, 14); return { at: r.at + 1, l: lbl([...e0, ...r.evs]), halb: seen.some((d) => d === half.data), max: r.max }; };
  const W = [12, 13, 14, 15, 23].map((lead) => winzig(lead, {}));
  visionLog.push(`Winzige Veränderung: gezählt nach ${W.map((x) => x.at).join('/')} Bildern je nach Zeitpunkt`);
  ok(W.every((x) => x.l === 'S20' && !x.halb && x.max < 0.04), `gefunden, nie das halbe Bild (${W.map((x) => `${x.l} ${x.halb}`).join(', ')})`);
  ok(W.every((x) => x.at >= 5 && x.at <= 14), `Dauer (${W.map((x) => x.at).join()})`);
  // Veränderung, die wieder vergeht (Schatten für 4 Bilder): nie ausgewertet
  const { det: dv, seen: sv } = make({ softHit: 0.04 }, 12), nv = sv.length; feed(dv, fA, 4); feed(dv, f0, 20); eq(sv.length, nv, 'vergangene Veränderung nicht ausgewertet');
  // 5) Takt der Kameraschleife: nach einem leisen Einschlag voller Takt, danach wieder Ruhetakt
  const { det } = make({}, 40); eq(det.restFrames, det.stable, 'Ruhe'); ok(det.stable >= 40, 'lange ruhig');
  det.process(fA); eq(det.restFrames, 0, 'leiser Einschlag'); feed(det, fA, 6); eq(det.restFrames, det.stable, 'wieder Ruhe');
});
test('Vision: Startbild der Aufnahme zeigt nach dem Ziehen nie die alten Pfeile (seit v63)', () => {
  // Bis v62 blieb das ungeglättete Vergleichsbild stehen, wenn nach der Entnahme gleich der nächste Pfeil kam: Im Export
  // war das Startbild dann das letzte Bild der Aufnahme davor (6 von rund 420 echten Aufnahmen)
  const { frame, Hc } = sideScene((img) => img);
  const A = { ...targetPoint(20, 1), len: 0.05 }, C = { ...targetPoint(6, 1), len: 0.05 };
  const run = (det, img, n) => { let evs = []; for (let k = 0; k < n; k++) evs = evs.concat(det.process(img)); return evs; };
  const det = new DartDetector(), f = frame([]); det.setCalibration(Hc, f.width, f.height); det.process(f);
  run(det, frame([A]), 8); det.awaitTakeout(); run(det, frame([A]), 8);
  const evs = run(det, frame([C]), 16); // gezogen und der nächste steckt schon, ohne ein ruhiges leeres Bild dazwischen
  ok(evs.some((e) => e.type === 'takeout') && evs.filter((e) => e.type === 'dart').map((e) => e.hit.label).join() === 'S6', `Entnahme, dann S6: ${evs.map((e) => e.type + (e.hit ? ' ' + e.hit.label : '')).join(', ')}`);
  let diff = 0; for (let i = 0; i < f.data.length; i++) if (Math.abs(det.lastRawBefore[i] - f.data[i]) > 40) diff++;
  ok(diff < 50, `Startbild ist die leere Scheibe (${diff} Werte weichen ab)`);
});
test('Vision: verschobener Gegenstand gilt als erklärt, ein neuer Flight neben der Scheibe nicht (seit v51)', () => {
  const w = 120, h = 100, det = new DartDetector();
  Object.assign(det, { w, h, pxPerMm: 1.2, occ: new Uint8Array(w * h) });
  const paint = (img, x0, x1, y0, y1, c) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) img.set(c, (y * w + x) * 4); };
  const wall = () => { const a = new Uint8ClampedArray(w * h * 4); for (let i = 0; i < a.length; i += 4) a.set([90, 20, 40, 255], i); return a; };
  const bar = (img, x0) => { paint(img, x0, x0 + 14, 10, 90, [72, 74, 78, 255]); paint(img, x0 + 6, x0 + 8, 10, 90, [38, 40, 44, 255]); };
  const changed = (a, b) => { const px = []; for (let p = 0; p < w * h; p++) if (Math.abs(a[p * 4] - b[p * 4]) + Math.abs(a[p * 4 + 1] - b[p * 4 + 1]) + Math.abs(a[p * 4 + 2] - b[p * 4 + 2]) > 30) px.push(p); return px; };
  // Halterung 7 px verschoben (wie im echten Fall)
  let ref = wall(), cur = wall(); bar(ref, 30); bar(cur, 37);
  Object.assign(det, { refImg: ref, cur });
  ok(det.movedObject(changed(cur, ref)), 'verschobene Halterung erklärt');
  // neuer gelber Flight neben der Halterung
  cur = wall(); bar(cur, 30); paint(cur, 70, 82, 40, 62, [235, 200, 40, 255]);
  Object.assign(det, { refImg: ref, cur });
  ok(!det.movedObject(changed(cur, ref)), 'neuer Flight bleibt neu');
  // neuer Flight 14 px neben einem gleichen alten (steckender Pfeil): bleibt neu, weil Stellen steckender Pfeile nichts
  // erklären (ohne diese Markierung wäre er durch eine Verschiebung „erklärt“)
  ref = wall(); bar(ref, 30); paint(ref, 70, 82, 40, 62, [235, 200, 40, 255]);
  cur = wall(); bar(cur, 30); paint(cur, 70, 82, 40, 62, [235, 200, 40, 255]); paint(cur, 84, 96, 40, 62, [235, 200, 40, 255]);
  Object.assign(det, { refImg: ref, cur });
  det.occ.fill(0);
  ok(det.movedObject(changed(cur, ref)), 'Probe: ohne steckenden Pfeil gälte der Flight als verschoben');
  for (let y = 40; y < 62; y++) for (let x = 70; x < 82; x++) det.occ[y * w + x] = 1;
  ok(!det.movedObject(changed(cur, ref)), 'Flight neben gleichem steckendem bleibt neu');
  // neuer schwarzer Flight knapp neben dem schwarzen Rand der Scheibe (Simulation, Reihe 3101): Der Rand bewegt sich nie
  // gegen die Referenz und erklärt ihn nicht
  det.occ.fill(0);
  ref = wall(); paint(ref, 0, 40, 0, h, [30, 28, 34, 255]);
  cur = wall(); paint(cur, 0, 40, 0, h, [30, 28, 34, 255]); paint(cur, 44, 52, 40, 62, [30, 28, 34, 255]);
  det.onBoard = new Uint8Array(w * h);
  Object.assign(det, { refImg: ref, cur });
  ok(det.movedObject(changed(cur, ref)), 'Probe: ohne Scheibenmaske gälte der Flight als verschoben');
  for (let y = 0; y < h; y++) for (let x = 0; x < 40; x++) det.onBoard[y * w + x] = 1;
  ok(!det.movedObject(changed(cur, ref)), 'schwarzer Flight neben dem Scheibenrand bleibt neu');
});
test('Vision: Pfeile werden per Bildvergleich erkannt, gezählt und entfernt', () => {
  const det = new DartDetector();
  det.setCalibration(Hnorm, W, HH);
  const empty = drawScene();
  det.process(empty);
  const targets = [targetPoint(20, 3), targetPoint(16, 2), targetPoint(17, 1), { x: 0, y: 0 }];
  const expected = ['T20', 'D16', 'S17', 'Bull'];
  const placed = [];
  const run = (img) => { let evs = []; for (let k = 0; k < 8; k++) evs = evs.concat(det.process(img)); return evs; };
  targets.forEach((t, i) => {
    placed.push(t);
    const evs = run(drawScene(placed));
    const dart = evs.find((e) => e.type === 'dart');
    ok(dart, `Pfeil ${i + 1} erkannt`);
    visionLog.push(`${expected[i]} → ${dart.hit.label} (Konfidenz ${Math.round(dart.conf * 100)} %, Abweichung ${Math.hypot(dart.board.x - t.x, dart.board.y - t.y).toFixed(1)} mm${dart.reasons.length ? ', ' + dart.reasons.join(', ') : ''})`);
    eq(dart.hit.label, expected[i], `Pfeil ${i + 1}`);
  });
  det.awaitTakeout();
  const evs = run(empty);
  ok(evs.some((e) => e.type === 'takeout'), 'Entfernen erkannt');
  eq(det.dartsOnBoard, 0);
  ok(!run(empty).some((e) => e.type === 'dart'), 'keine Phantom-Pfeile');
});

test('Vision: Wackeln des Stativs erzeugt keine Phantom-Pfeile, Pfeile danach werden erkannt', () => {
  const W2 = 960, H2 = 540;
  const BIG = scene.SIDE_VIEW.map((p) => ({ x: 0.5 + (p.x - 0.5) * 0.8, y: 0.5 + (p.y - 0.5) * 0.8 }));
  const moved = (dx, dy) => BIG.map((p) => ({ x: p.x + dx / W2, y: p.y + dy / H2 }));
  const base = scene.renderScene({ w: W2, h: H2, pts: BIG, light: 0.85, noise: 3, seed: 9 });
  const crop = cal.boardCrop(base.H);
  const toCrop = (img) => {
    const c = document.createElement('canvas'); c.width = W2; c.height = H2; c.getContext('2d').putImageData(img, 0, 0);
    const sw = crop.w * W2, sh = crop.h * H2, s = Math.min(1, 640 / sw);
    const o = document.createElement('canvas'); o.width = Math.round(sw * s); o.height = Math.round(sh * s);
    o.getContext('2d').drawImage(c, crop.x * W2, crop.y * H2, sw, sh, 0, 0, o.width, o.height);
    return o.getContext('2d').getImageData(0, 0, o.width, o.height);
  };
  const det = new DartDetector();
  const first = toCrop(base.img);
  det.setCalibration(cal.cropH(base.H, crop), first.width, first.height);
  det.process(first);
  const run = (img) => { let evs = []; for (let k = 0; k < 8; k++) evs = evs.concat(det.process(img)); return evs; };
  // 1) Stativ wackelt und bleibt 2 px versetzt stehen
  const shifted = toCrop(scene.renderScene({ w: W2, h: H2, pts: moved(2, -1), light: 0.85, noise: 3, seed: 9 }).img);
  let evs = run(shifted).concat(run(shifted));
  ok(!evs.some((e) => e.type === 'dart'), 'kein Phantom-Pfeil nach Wackeln');
  ok(det.isClear(shifted), 'Scheibe gilt nach Wackeln als frei');
  // 2) Pfeil nach dem Wackeln
  const withDart = toCrop(scene.renderScene({ w: W2, h: H2, pts: moved(2, -1), light: 0.85, noise: 3, seed: 9, darts: [{ ...targetPoint(19, 3), len: 0.06 }] }).img);
  evs = run(withDart);
  const d = evs.find((e) => e.type === 'dart');
  ok(d, 'Pfeil nach Wackeln erkannt');
  calLog.push(`Nach 2 px Wackeln: T19 → ${d.hit.label} (${Math.round(d.conf * 100)} %)`);
  eq(d.hit.label, 'T19');
  ok(!det.isClear(withDart), 'mit Pfeil gilt die Scheibe nicht als frei');
  // 3) Person steht vor der Scheibe (große Fläche verdeckt)
  const person = new ImageData(new Uint8ClampedArray(withDart.data), withDart.width, withDart.height);
  for (let y = 0; y < person.height; y++) for (let x = Math.round(person.width * 0.3); x < Math.round(person.width * 0.75); x++) {
    const i = (y * person.width + x) * 4; person.data[i] = 40; person.data[i + 1] = 60; person.data[i + 2] = 110;
  }
  evs = run(person);
  ok(!evs.some((e) => e.type === 'dart'), 'Person wird nicht als Pfeil gezählt');
  ok(!det.isClear(person), 'mit Person gilt die Scheibe nicht als frei');
});

test('Vision: Stativ angestoßen (7–9 px), neues Leerbild wird ganz nachgeführt (seit v55), Lage für den Abspieltest im Export (seit v56)', () => {
  // echter Export v52 (g5cxi): nach einem Stoß von 7 px holte das nächste Leerbild nur 4 px auf, ein Pfeil 2 mm über
  // dem Triple zählte als T20 (100 %)
  const W2 = 960, H2 = 540;
  const BIG = scene.SIDE_VIEW.map((p) => ({ x: 0.5 + (p.x - 0.5) * 0.8, y: 0.5 + (p.y - 0.5) * 0.8 }));
  const moved = (dx, dy) => BIG.map((p) => ({ x: p.x + dx / W2, y: p.y + dy / H2 }));
  const base = scene.renderScene({ w: W2, h: H2, pts: BIG, light: 0.85, noise: 3, seed: 9 });
  const crop = cal.boardCrop(base.H);
  const toCrop = (img) => {
    const c = document.createElement('canvas'); c.width = W2; c.height = H2; c.getContext('2d').putImageData(img, 0, 0);
    const sw = crop.w * W2, sh = crop.h * H2, s = Math.min(1, 640 / sw);
    const o = document.createElement('canvas'); o.width = Math.round(sw * s); o.height = Math.round(sh * s);
    o.getContext('2d').drawImage(c, crop.x * W2, crop.y * H2, sw, sh, 0, 0, o.width, o.height);
    return o.getContext('2d').getImageData(0, 0, o.width, o.height);
  };
  const first = toCrop(base.img);
  /** größter Fehler (mm) an Scheibenpunkten im verschobenen Leerbild; opts.trackRepeat 0 = ein Durchlauf wie bis v54 */
  const worstAfter = (dx, dy, opts) => {
    const det = new DartDetector(opts);
    det.setCalibration(cal.cropH(base.H, crop), first.width, first.height);
    det.rebase(first);
    const sh = scene.renderScene({ w: W2, h: H2, pts: moved(dx, dy), light: 0.85, noise: 3, seed: 9 });
    const img = toCrop(sh.img), Hc = cal.cropH(sh.H, crop);
    det.rebase(img);
    let worst = 0;
    for (const [bx, by] of [[0, 0], [0, 103], [0, 166], [103, 0], [-103, 0], [0, -103], [120, 120], [-120, -120]]) {
      const q = applyH(Hc, bx, by), b = det.boardAt({ x: q.x * img.width - 0.5, y: q.y * img.height - 0.5 });
      worst = Math.max(worst, Math.hypot(b.x - bx, b.y - by));
    }
    return worst;
  };
  const rows = [];
  for (const [dx, dy] of [[0, -6], [0, -9], [3, -8], [-6, 5]]) {
    const now = worstAfter(dx, dy, {}), old = worstAfter(dx, dy, { trackRepeat: 0 });
    rows.push(`${dx}/${dy} px: ${now.toFixed(2)} mm (ein Durchlauf wie bis v54: ${old.toFixed(2)} mm)`);
    ok(now < 0.7, `Verschiebung ${dx}/${dy} px: größter Fehler ${now.toFixed(2)} mm`);
  }
  calLog.push(`Stativ angestoßen, Fehler nach neuem Leerbild: ${rows.join('; ')}`);
  // Lage für den Export (seit v56): Eine frische Erkennung mit dem verschobenen Bild als Startbild (wie im Abspieltest)
  // rechnet ohne gespeicherte Lage um die ganze Verschiebung daneben, mit ihr wie die App
  const live = new DartDetector();
  live.setCalibration(cal.cropH(base.H, crop), first.width, first.height);
  live.rebase(first);
  const sh = scene.renderScene({ w: W2, h: H2, pts: moved(-6, 5), light: 0.85, noise: 3, seed: 9 }), img = toCrop(sh.img), Hc = cal.cropH(sh.H, crop);
  live.rebase(img);
  const pose = JSON.parse(JSON.stringify(live.pose()));
  ok(pose.T0 && pose.rings && pose.drift > 3, `Lage nicht gespeichert: ${JSON.stringify(pose).slice(0, 120)}`);
  const worstFresh = (withPose) => {
    const det = new DartDetector();
    det.setCalibration(cal.cropH(base.H, crop), first.width, first.height);
    det.rebase(img);
    if (withPose) det.setPose(pose);
    let worst = 0;
    for (const [bx, by] of [[0, 0], [0, 103], [0, 166], [103, 0], [-103, 0], [120, 120], [-120, -120]]) {
      const q = applyH(Hc, bx, by), p = { x: q.x * img.width - 0.5, y: q.y * img.height - 0.5 }, b = det.boardAt(p), l = live.boardAt(p);
      worst = Math.max(worst, Math.hypot(b.x - l.x, b.y - l.y));
    }
    return worst;
  };
  const withPose = worstFresh(true), without = worstFresh(false);
  calLog.push(`Lage aus dem Export übernommen: Abstand zur App ${withPose.toFixed(2)} mm (ohne Lage ${without.toFixed(2)} mm)`);
  ok(withPose < 0.05, `mit gespeicherter Lage ${withPose.toFixed(2)} mm neben der App`);
  ok(without > 2, `ohne gespeicherte Lage nur ${without.toFixed(2)} mm neben der App (Test zeigt nichts)`);
});

// ---------- Robustheit der Kalibrierung unter vielen Bedingungen ----------
const stress = await import('./stress.js');
const stressLog = [];
{
  const PORTRAIT = [{ x: 0.52, y: 0.14 }, { x: 0.92, y: 0.36 }, { x: 0.5, y: 0.57 }, { x: 0.09, y: 0.35 }];
  const base = scene.renderScene({ w: 432, h: 768, pts: PORTRAIT, light: 0.95, noise: 3, seed: 11, wall: [70, 12, 52] });
  const conds = await stress.conditions(base.img, base.H);
  const results = [];
  for (const c of conds) {
    const r = cal.autoCalibrate(c.img);
    const e = r ? stress.errorMm(r.H, c.H) : null;
    results.push({ name: c.name, e });
    stressLog.push(`${e && e.max < 4 ? '✔' : '✘'} ${c.name}: ${e ? `max ${e.max.toFixed(1)} mm, Ø ${e.mean.toFixed(1)} mm` : 'nicht gefunden'}`);
  }
  test('Kalibrierung: robust unter Licht-, Schärfe-, Winkel- und Störbedingungen (max. Fehler < 4 mm)', () => {
    // Ausnahme: stark gekipptes Handy (25°) – Farben allein lassen eine 36°-Mehrdeutigkeit zu
    const bad = results.filter((r) => !r.name.includes('25°') && (!r.e || r.e.max >= 4));
    ok(!bad.length, bad.map((b) => `${b.name}: ${b.e ? b.e.max.toFixed(1) + ' mm' : 'nicht gefunden'}`).join('; '));
  });
}

// ---------- Seitliche Kameraposition (Handy neben der Scheibe auf Bull-Höhe) ----------
{
  const sideLog = [];
  const sideRes = [];
  for (const [deg, tilt, light] of [[0, 0, 0.9], [30, 0, 0.9], [-30, 0, 0.9], [45, 0, 0.9], [-45, 0, 0.9], [55, 0, 0.9], [-55, 0, 0.9], [45, 12, 0.9], [-45, -12, 0.9], [55, 0, 0.5], [-55, 12, 0.8],
    // steil seitlich UND Kamera deutlich höher/tiefer (schräg liegende Ellipse)
    [-45, 20, 0.9], [45, -20, 0.9], [55, 12, 0.9], [-55, -12, 0.85], [62, 12, 0.9], [-62, 0, 0.9]]) {
    const Hs = stress.sideViewH(deg, 432, 768, { tilt });
    const pts = cal.pointsFromH(Hs);
    const { img, H } = scene.renderScene({ w: 432, h: 768, pts, light, noise: 5, seed: 21, wall: [70, 12, 52] });
    const r = cal.autoCalibrate(img);
    const e = r ? stress.errorMm(r.H, H) : null;
    const name = `${deg === 0 ? 'frontal' : deg > 0 ? 'rechts' : 'links'} ${Math.abs(deg)}°${tilt ? (tilt > 0 ? ', höher' : ', tiefer') : ''}${light < 0.7 ? ', dunkel' : ''}`;
    sideRes.push({ name, e });
    sideLog.push(`${e && e.max < 4 ? '✔' : '✘'} ${name}: ${e ? `max ${e.max.toFixed(1)} mm, Ø ${e.mean.toFixed(1)} mm` : 'nicht gefunden'}`);
  }
  stressLog.push('— Seitenwinkel —', ...sideLog);
  test('Kalibrierung: Kamera seitlich bis 62° (auch höher/tiefer bis 20°, dunkel), max. Fehler < 4 mm', () => {
    const bad = sideRes.filter((r) => !r.e || r.e.max >= 4);
    ok(!bad.length, bad.map((b) => `${b.name}: ${b.e ? b.e.max.toFixed(1) + ' mm' : 'nicht gefunden'}`).join('; '));
  });
}

// ---------- Präzision der Auto-Kalibrierung (Kantenvermessung) ----------
{
  const precRes = [];
  for (const [deg, tilt, light, noise] of [[0, 0, 0.9, 4], [-45, 0, 0.9, 4], [45, 0, 0.5, 10], [30, -12, 0.85, 5]]) {
    const Hs = stress.sideViewH(deg, 432, 768, { tilt });
    const { img, H } = scene.renderScene({ w: 432, h: 768, pts: cal.pointsFromH(Hs), light, noise, seed: 77, wall: [70, 12, 52] });
    const r = cal.autoCalibrate(img);
    precRes.push({ name: `${deg}°${tilt ? ' ' + tilt : ''}${light < 0.7 ? ' dunkel' : ''}`, e: r ? stress.errorMm(r.H, H) : null });
  }
  stressLog.push('— Präzision —', ...precRes.map((p) => `${p.name}: ${p.e ? `Ø ${p.e.mean.toFixed(2)} mm, max ${p.e.max.toFixed(2)} mm` : 'nicht gefunden'}`));
  test('Kalibrierung präzise: Ø < 0,6 mm, kein Punkt > 1,5 mm', () => {
    for (const p of precRes) ok(p.e && p.e.mean < 0.6 && p.e.max < 1.5, `${p.name}: ${p.e ? `Ø ${p.e.mean.toFixed(2)}, max ${p.e.max.toFixed(2)} mm` : 'nicht gefunden'}`);
  });
}

// ---------- Freihand: Handy in der Hand (Zittern, Drehen, verwackelte Bilder) ----------
{
  const pts = cal.pointsFromH(stress.sideViewH(20, 432, 768));
  const { img, H } = scene.renderScene({ w: 432, h: 768, pts, light: 0.9, noise: 4, seed: 31, wall: [70, 12, 52] });
  const res = await stress.runHandheld(img, H, [1, 2], 18);
  stressLog.push('— Freihand —', ...res.map((r) => `Seed ${r.seed}: scharfe Bilder Ø ${r.mean.toFixed(1)} mm, schlechtestes ${r.worst.toFixed(1)} mm`));
  test('Kalibrierung freihändig: Kontur folgt der Bewegung (Ø < 3 mm, schlechtestes Bild < 8 mm)', () => {
    for (const r of res) ok(r.mean < 3 && r.worst < 8, `Seed ${r.seed}: Ø ${r.mean.toFixed(1)} mm, max ${r.worst.toFixed(1)} mm`);
  });
}

// ---------- Pfeilerkennung mit realistischen 3D-Pfeilen (seitliche Kamera, Schatten) ----------
{
  const d3 = await import('./darts3d.js');
  const runs = [[45, 0, null], [-55, 10, [0.2, 0.7, 1]], [30, -15, null], [-45, 0, null, 'mixed'], [55, 0, null, 'black'], [-30, 0, null, null, 40], [45, 10, null, 'mixed', 40], [-45, 0, null, null, 0, 8], [45, 0, null, 'mixed', 30, 8]].map(([deg, tilt, shadow, preset, maxTilt, cluster]) => ({ deg, tilt, shadow, preset, maxTilt, cluster, r: d3.simulate({ deg, tilt, shadow, visits: 2, seed: 3, pullAll: true, style: { ...(preset ? { preset } : {}), ...(maxTilt ? { maxTilt } : {}), ...(cluster ? { cluster, bump: true, sameSet: true } : {}) } }) }));
  stressLog.push('— Pfeile 3D (seitlich) —', ...runs.map(({ deg, tilt, shadow, preset, maxTilt, cluster, r }) => `${deg}° Höhe ${tilt}°${shadow ? ' Schatten' : ''}${preset ? ' Pfeile ' + preset : ''}${maxTilt ? ' Neigung bis ' + maxTilt + '°' : ''}${cluster ? ' enge Gruppe' : ''}: ${r.correct}/${r.n} richtig, ${r.lowConf} mit Rückfrage, Ø ${r.meanConf.toFixed(1)} mm (sichere Treffer)${r.wrong.length ? ' – ' + r.wrong.join('; ') : ''}`));
  test('Pfeilerkennung 3D: Kamera seitlich (auch höher/tiefer, Schatten, schwarze/silberne, schräg steckende und eng gruppierte Pfeile) – kein falscher Treffer ohne Rückfrage, Ø < 1,5 mm', () => {
    const n = runs.reduce((s, x) => s + x.r.n, 0), c = runs.reduce((s, x) => s + x.r.correct, 0);
    ok(c >= 0.75 * n, `${c}/${n} richtig`);
    for (const { deg, r } of runs) {
      ok(r.wrongConfident === 0, `${deg}°: ${r.wrongConfident} falsche Treffer ohne Rückfrage`);
      ok(!r.errsConf.length || r.meanConf < 1.5, `${deg}°: Ø ${r.meanConf.toFixed(1)} mm`);
    }
  });
}

// ---------- Bedingungen wie auf echten Aufnahmen: Wackeln, Verrutschen, neutral weiße Felder, fast frontal ----------
{
  const d3 = await import('./darts3d.js');
  const runs = [[-23, -8], [25, -5]].map(([deg, tilt]) => ({ deg, tilt, r: d3.simulate({ deg, tilt, visits: 2, seed: 303, pullAll: true, style: d3.REAL }) }));
  stressLog.push('— Pfeile wie auf echten Aufnahmen —', ...runs.map(({ deg, tilt, r }) => `${deg}° Höhe ${tilt}°: ohne Rückfrage richtig ${r.auto}/${r.n}, Rückfrage ${r.lowConf}, verpasst ${r.missed}, Phantom ${r.phantom}, Entnahme fehlt ${r.noTakeout || 0}`));
  test('Pfeilerkennung bei Wackeln und Verrutschen: nichts verpasst, jede Entnahme erkannt, keine groben Fehler ohne Rückfrage', () => {
    for (const { deg, r } of runs) {
      eq(r.missed, 0, `${deg}° verpasst`); eq(r.noTakeout || 0, 0, `${deg}° Entnahme fehlt`); ok(r.phantom <= 1, `${deg}° Phantom ${r.phantom}`);
      ok(!r.errsConf.length || Math.max(...r.errsConf) < 8, `${deg}° größter Fehler ${Math.max(...r.errsConf).toFixed(1)} mm`);
    }
  });
}

// ---------- Autofokus beim Start noch nicht fertig: früher Phantom → nie wieder eine Entnahme ----------
{
  const d3 = await import('./darts3d.js');
  const { DartDetector, choiceLabels } = await import('../js/vision/detector.js');
  const style = d3.REAL_SCENARIOS.find(([l]) => l.includes('Autofokus'))[1];
  const runs = [[-23, -8], [25, -5]].map(([deg, tilt]) => ({ deg, r: d3.simulate({ deg, tilt, visits: 2, seed: 303, pullAll: true, style }) }));
  stressLog.push('— Autofokus beim Start —', ...runs.map(({ deg, r }) => `${deg}°: ohne Rückfrage richtig ${r.auto}/${r.n}, verpasst ${r.missed}, Phantom ${r.phantom}, Entnahme fehlt ${r.noTakeout || 0}`));
  test('Pfeilerkennung: unscharfes Startbild erzeugt kein Phantom, alle Entnahmen werden erkannt', () => {
    for (const { deg, r } of runs) { eq(r.phantom, 0, `${deg}° Phantom`); eq(r.noTakeout || 0, 0, `${deg}° Entnahme fehlt`); ok(r.missed <= 1, `${deg}° verpasst ${r.missed}`); }
  });
  // Spielablauf: Warten auf das Herausziehen darf nie hängen bleiben
  const flow = (opts) => {
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h), det = new DartDetector(opts);
    let seed = 1;
    const frame = (darts, hand) => { const img = d3.addNoiseFast(darts.length ? d3.drawDarts(base, cam, darts) : base, 4, seed++); if (hand) for (let y = 400; y < 760; y++) for (let x = 120; x < 330; x++) { const i = (y * w + x) * 4; img.data[i] = 200; img.data[i + 1] = 150; img.data[i + 2] = 120; } return img; };
    det.setCalibration(cam.H, w, h);
    const run = (darts, n = 10) => { const ev = []; for (let k = 0; k < n; k++) ev.push(...det.process(frame(darts))); return ev.map((e) => e.type); };
    const hand = () => { const ev = []; for (let k = 0; k < 3; k++) ev.push(...det.process(frame([], k % 2 === 0))); return ev.map((e) => e.type); }; // die Entnahme kann schon hier erkannt werden
    const rng = (() => { let s = 7; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
    const dart = (x, y) => d3.randomDart(rng, x, y, { preset: 'user', up: 20 });
    run([]);
    return { det, run, hand, dart };
  };
  test('Spielablauf: spät bestätigter dritter Pfeil (Scheibe schon leer) blockiert die nächste Aufnahme nicht', () => {
    const { det, run, dart } = flow();
    det.awaitTakeout();
    ok(run([]).includes('takeout'), 'leere Scheibe nicht als Entnahme erkannt'); eq(det.awaitingTakeout, false);
    ok(run([dart(30, 60)]).includes('dart'), 'nächster Pfeil nicht erkannt');
  });
  test('Spielablauf: sich überdeckende Pfeile werden nach dem Ziehen als entfernt erkannt', () => {
    const { det, run, hand, dart } = flow(), a = dart(40, 40), b = dart(46, 44), c = dart(36, 48);
    run([a]); run([a, b]); run([a, b, c]); ok(det.dartsOnBoard >= 2, `nur ${det.dartsOnBoard} erkannt`);
    det.awaitTakeout(); ok(!run([a, b, c], 30).includes('takeout'), 'Entnahme gemeldet, obwohl Pfeile stecken');
    ok([...hand(), ...run([])].includes('takeout'), 'Entnahme nicht erkannt'); eq(det.dartsOnBoard, 0);
  });
  test('Spielablauf: verworfener Pfeil („Kein Pfeil“) erzeugt beim Ziehen keinen neuen Treffer', () => {
    const { det, run, hand, dart } = flow(), a = dart(-50, 30);
    run([a]); det.forget(null); eq(det.dartsOnBoard, 0);
    ok(![...hand(), ...run([])].includes('dart'), 'Herausziehen als Treffer gemeldet');
    ok(run([dart(60, -40)]).includes('dart'), 'nächster Pfeil nicht erkannt');
  });
  test('Spielablauf: Rückgängig hebt das Warten auf das Herausziehen auf', () => {
    const { det, run, dart } = flow(), a = dart(20, 90);
    run([a]); det.awaitTakeout(); det.cancelWait(); eq(det.awaitingTakeout, false);
    ok(run([a, dart(-60, -30)]).includes('dart'), 'Pfeil nach Rückgängig nicht erkannt');
  });
  {
    // Raumlicht ohne LED-Ring: schwache, lange, wärmer gefärbte Schatten (wie auf den echten Bildern v28)
    const sc = d3.REAL_SCENARIOS.find(([l]) => l === 'echt: Raumlicht mit Schatten')[1];
    const r = d3.simulate({ deg: -23, tilt: -8, w: 540, h: 960, visits: 4, seed: 31, style: sc });
    stressLog.push('— Raumlicht mit Schatten —', `${r.auto}/${r.n} ohne Rückfrage richtig, falsch ohne Rückfrage ${r.wrongConfident}, Phantome ${r.phantom}, verpasst ${r.missed}`);
    test('Raumlicht mit Schatten: Schatten werden nicht als Pfeil oder Spitze gewertet (kein Phantom, höchstens ein Fehler ohne Rückfrage)', () => {
      eq(r.phantom, 0, 'Phantome'); ok(r.wrongConfident <= 1, `${r.wrongConfident} falsch ohne Rückfrage`); ok(r.auto >= 0.6 * r.n, `nur ${r.auto}/${r.n} ohne Rückfrage richtig`);
    });
  }
  test('Verdeckte Spitze (hinter einem anderen Pfeil): nie falsch ohne Rückfrage; nach dem Ziehen des vorderen richtig nachgewertet', () => {
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
    const bad = [], cases = [];
    // vorderer Pfeil a zuerst, dann b knapp daneben: b's Spitze liegt im Bild oft hinter a
    const offs = []; for (const ox of [-12, -8, -4, 0, 4, 8, 12]) for (const oy of [-8, -4, 4, 8, 12, 16, 20]) offs.push([ox, oy]);
    for (const [ax, ay] of [[-8, 118], [30, 60], [-60, -40], [70, 20], [-5, 30], [100, -60]]) for (const [ox, oy] of offs) {
      if (cases.length >= 10) break;
      const { det, dart } = flow(), a = dart(ax, ay), b0 = dart(ax + ox, ay + oy), b = { ...b0 };
      // Spitze von b verdeckt? (an der Einstichstelle sieht das Bild mit a und b aus wie mit a allein)
      const q = cam.proj(b.x, b.y, 0), i = (Math.round(q.y) * w + Math.round(q.x)) * 4;
      const ia = d3.drawDarts(base, cam, [a]).data, iab = d3.drawDarts(base, cam, [a, b]).data, ib = d3.drawDarts(base, cam, [b]).data;
      const same = (x, y) => Math.abs(x[i] - y[i]) + Math.abs(x[i + 1] - y[i + 1]) + Math.abs(x[i + 2] - y[i + 2]) < 6;
      if (!same(ia, iab) || same(ib, base.data)) continue;
      let seed = 400;
      const go = (darts, n = 10, hand = false) => { const ev = []; for (let k = 0; k < n; k++) { const img = d3.addNoiseFast(darts.length ? d3.drawDarts(base, cam, darts) : base, 4, seed++); if (hand && k % 2 === 0) for (let y = 400; y < 760; y++) for (let x = 120; x < 330; x++) { const j = (y * w + x) * 4; img.data[j] = 200; img.data[j + 1] = 150; img.data[j + 2] = 120; } ev.push(...det.process(img)); } return ev; };
      go([a]);
      const eb = go([a, b]).filter((e) => e.type === 'dart'), want = scoreAt(b.x, b.y).label;
      cases.push(`${ax}/${ay}+${ox}/${oy}`);
      const sure = eb.filter((e) => e.conf >= 0.6 && e.hit.label !== want);
      if (sure.length) bad.push(`${ax}/${ay}+${ox}/${oy}: ${sure.map((e) => `${e.hit.label} ${Math.round(e.conf * 100)} %`).join(', ')} statt ${want} ohne Rückfrage`);
      if (!eb.length) continue;
      det.awaitTakeout();
      // vorderen Pfeil a ziehen: b frei nachwerten
      const rv = [...go([b], 3, true), ...go([b], 14)].filter((e) => e.type === 'reveal' && e.id === eb[0].id);
      if (rv.some((e) => e.conf >= 0.6 && e.hit.label !== want)) bad.push(`${ax}/${ay}+${ox}/${oy}: nachgewertet ${rv.map((e) => e.hit.label).join(',')} statt ${want}`);
    }
    ok(cases.length >= 3, `nur ${cases.length} Fälle mit verdeckter Spitze erzeugt`);
    ok(!bad.length, bad.join(' · '));
  });
  test('Spitze hinter Schaft oder Flight eines steckenden Pfeils: nie falsch ohne Rückfrage', () => {
    // Reihe 2201 (v32): Das sichtbare Ende des neuen Pfeils lag am Schaft eines steckenden Pfeils, die Spitze 17–32 mm
    // dahinter in einem anderen Feld – gezählt mit 90–100 %
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h), Hi = invertH(cam.H);
    const bad = [], cases = [];
    let asked = 0;
    for (const [ax, ay] of [[-8, 118], [30, 60], [-60, -40], [70, 20], [-5, 30], [100, -60], [10, -100], [-90, 40], [45, -20], [-30, 80]]) for (const s of [40, 60, 80, 100, 120]) for (const side of [-2, 0, 2]) {
      if (cases.length >= 12) break;
      const { det, dart } = flow(), a = dart(ax, ay);
      // Einstichstelle von b dort, wo im Bild der Schaft/Flight von a liegt
      const p = cam.proj(a.x + a.dir[0] * s, a.y + a.dir[1] * s, a.dir[2] * s), Q = applyH(Hi, p.x / w, p.y / h); // H: Scheibe (mm) → Bild (0–1)
      if (!Number.isFinite(Q.x) || Math.hypot(Q.x, Q.y) > 165) continue;
      const b = dart(Q.x + side, Q.y);
      const q = cam.proj(b.x, b.y, 0), i = (Math.round(q.y) * w + Math.round(q.x)) * 4;
      const ia = d3.drawDarts(base, cam, [a]).data, iab = d3.drawDarts(base, cam, [a, b]).data, ib = d3.drawDarts(base, cam, [b]).data;
      const same = (x, y) => Math.abs(x[i] - y[i]) + Math.abs(x[i + 1] - y[i + 1]) + Math.abs(x[i + 2] - y[i + 2]) < 6;
      if (!same(ia, iab) || same(ib, base.data)) continue;
      let seed = 700;
      const go = (darts) => { const ev = []; for (let k = 0; k < 10; k++) ev.push(...det.process(d3.addNoiseFast(d3.drawDarts(base, cam, darts), 4, seed++))); return ev; };
      go([a]);
      const eb = go([a, b]).filter((e) => e.type === 'dart'), want = scoreAt(b.x, b.y).label;
      if (!eb.length) continue;
      cases.push(`${ax}/${ay}+${s}`);
      if (eb.some((e) => e.conf < 0.6)) asked++;
      const sure = eb.filter((e) => e.conf >= 0.6 && e.hit.label !== want);
      if (sure.length) bad.push(`${ax}/${ay}+${s}/${side}: ${sure.map((e) => `${e.hit.label} ${Math.round(e.conf * 100)} %`).join(', ')} statt ${want}`);
    }
    stressLog.push('— Spitze hinter Schaft/Flight —', `${cases.length} Fälle, davon mit Rückfrage ${asked}, falsch ohne Rückfrage ${bad.length}${bad.length ? ': ' + bad.join(' · ') : ''}`);
    ok(cases.length >= 4, `nur ${cases.length} Fälle mit verdeckter Spitze erzeugt`);
    ok(!bad.length, bad.join(' · '));
  });
  test('Grobe Fehler aus Reihe 2101/2201 (v32): Spitze an unsicherem Nachbarn, am Flight, Schatten zu lang – nie ohne Rückfrage', () => {
    // v32: S2 als 25 (92 %, enge Gruppe), S18 als S4 (62 %, starkes Wackeln), T1 als T4 (92 %, dunkel mit Schatten)
    const bad = [];
    for (const [seed, si, deg, tilt, v0, k0] of [[2201, 2, -20, 0, 2, 2], [2201, 3, -30, 5, 3, 2], [2101, 7, 23, 8, 1, 1]]) {
      d3.simulate({ deg, tilt, visits: v0 + 1, seed, style: { ...d3.REAL_SCENARIOS[si][1], pull: 'sure' }, log: ({ v, k, t, ev, e }) => {
        if (v === v0 && k === k0 && ev.conf >= 0.6 && ev.hit.label !== scoreAt(t.x, t.y).label) bad.push(`${seed}/${si} ${deg}/${tilt}: ${scoreAt(t.x, t.y).label} als ${ev.hit.label} ${Math.round(ev.conf * 100)} % (${e.toFixed(0)} mm)`);
        if (e > 10 && ev.conf >= 0.6 && ev.hit.label !== scoreAt(t.x, t.y).label && !(v === v0 && k === k0)) bad.push(`${seed}/${si} ${deg}/${tilt} v${v} P${k + 1}: grober Fehler ${e.toFixed(0)} mm`);
      } });
    }
    ok(!bad.length, bad.join(' · '));
  });
  test('Vision: Kamera ändert mitten im Spiel die Farbe – neues Leerbild, kein Phantom, Pfeile richtig (seit v67)', () => {
    // Echter Fall (Export v66, 15.12.2026): Nach einem Aussetzer der Kamera blieben Grün dunkler, Rot kräftiger, Schwarz heller.
    // Das Leerbild von davor wurde nie erneuert, jedes Bild wich überall davon ab: Bilder „unklar“, zweimal D18 4 % am Ende
    // eines Drahts. Nachgebildet: vorher nachgeschärft, danach nicht mehr und mit der am Export gemessenen Farbmatrix
    // (Rauschpegel gegen das alte Leerbild 3,6, Bild gegen Bild 0,9; echt 2,2–2,8 gegen 0,55–0,72; Farbe oder Unschärfe allein
    // gleicht die Erkennung hier aus). Bildrauschen schwächer als sonst (2 statt 4), weil die Regel erst ab dem 2,5-fachen des
    // üblichen Rauschens greift. Der Wechsel kommt beim Ziehen (Hand im Bild) bzw. in der Ruhe vor dem Wurf; in der ersten
    // Aufnahme zwei Pfeile, damit die Erkennung das übliche Rauschen kennt
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
    const rng = (() => { let s = 11; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
    const A = d3.randomDart(rng, 30, 100, { preset: 'user', up: 20 }), B = d3.randomDart(rng, -70, -40, { preset: 'user', up: 20 }), C = d3.randomDart(rng, 80, -60, { preset: 'user', up: 20 }), A2 = d3.randomDart(rng, -100, 40, { preset: 'user', up: 20 });
    const [wa, wb, wc, wa2] = [A, B, C, A2].map((a) => scoreAt(a.x, a.y).label);
    const M = [[1.096, -0.081, -0.006], [0.097, 0.85, 0.063], [-0.009, -0.029, 1.049]];
    const tone = (img) => { const d = img.data; for (let i = 0; i < d.length; i += 4) { const r = d[i], g = d[i + 1], b = d[i + 2]; for (let c = 0; c < 3; c++) d[i + c] = M[c][0] * r + M[c][1] * g + M[c][2] * b; } return img; };
    const sharpen = (img) => {
      const a = document.createElement('canvas'); a.width = w; a.height = h; a.getContext('2d').putImageData(img, 0, 0);
      const b = document.createElement('canvas'); b.width = w; b.height = h; const g = b.getContext('2d'); g.filter = 'blur(1px)'; g.drawImage(a, 0, 0);
      const bl = g.getImageData(0, 0, w, h).data, d = img.data;
      for (let i = 0; i < d.length; i++) if ((i & 3) !== 3) d[i] = d[i] + 1.5 * (d[i] - bl[i]);
      return img;
    };
    const lbl = (evs) => evs.filter((e) => e.type === 'dart').map((e) => e.hit.label).join(',') || 'keiner';
    const types = (evs) => evs.map((e) => e.type + (e.hit ? ' ' + e.hit.label : '')).join(',');
    const play = (opts, when) => {
      const det = new DartDetector(opts); det.setCalibration(cam.H, w, h);
      let seed = 1;
      const fr = (darts, t, hand) => {
        let img = d3.addNoiseFast(darts.length ? d3.drawDarts(base, cam, darts) : base, 2, seed++);
        img = t ? tone(img) : sharpen(img);
        if (hand) for (let y = 400; y < 760; y++) for (let x = 120; x < 330; x++) { const i = (y * w + x) * 4; img.data[i] = 200; img.data[i + 1] = 150; img.data[i + 2] = 120; }
        return img;
      };
      const feed = (darts, n, t) => { const evs = []; for (let k = 0; k < n; k++) evs.push(...det.process(fr(darts, t, false))); return evs; };
      feed([], 10, false);
      const a = [...feed([A], 10, false), ...feed([A, A2], 10, false)];
      det.awaitTakeout();
      const z = when === 'zieh', weg = [];
      for (let k = 0; k < 4; k++) weg.push(...det.process(fr([], z, true)));
      weg.push(...feed([], 14, z));
      const ruhe = when === 'ruhe' ? feed([], 30, true) : [];
      const b = feed([B], 10, true), c = feed([B, C], 10, true);
      return { det, a, weg, ruhe, b, c, all: [...weg, ...ruhe, ...b, ...c] };
    };
    // seit v77 wird das Leerbild schon in der Ruhe erneuert: Die Regel aus v67 deshalb auch ohne das prüfen (emptyFresh 0)
    for (const when of ['zieh', 'ruhe']) {
      const alt = play({ recolorNoise: 0, emptyFresh: 0 }, when);
      // Probe: beim Ziehen scheitert v66 (Bild „unklar“, danach kein Pfeil); in der Ruhe findet v66 hier die Pfeile, v67 nimmt
      // dann das ruhige Bild vor dem Wurf als Leerbild
      const altBad = alt.all.some((e) => e.type === 'unclear') || lbl([...alt.weg, ...alt.ruhe]) !== 'keiner' || lbl(alt.b) !== wb || lbl(alt.c) !== wc;
      if (when === 'zieh') ok(altBad, `Probe ${when}: bis v66 stört die Farbänderung (${types(alt.all)})`);
      for (const [stand, opts] of [['v76', { emptyFresh: 0 }], ['v77', {}]]) {
        const r = play(opts, when), n = `${when}, ${stand}`, frisch = (evs) => evs.some((e) => e.type === 'recolor' || (stand === 'v77' && e.type === 'empty-fresh'));
        visionLog.push(`Farbe ändert sich (${n}, Soll ${wb} ${wc}): bis v66 ${types(alt.all)}; neu ${types(r.all)}`);
        eq(lbl(r.a), `${wa},${wa2}`, `${n}: Pfeile vor der Farbänderung`);
        ok(!r.a.some((e) => e.type === 'recolor'), `${n}: normaler Pfeil löst kein neues Leerbild aus`);
        ok(r.weg.some((e) => e.type === 'takeout') && lbl([...r.weg, ...r.ruhe]) === 'keiner', `${n}: Entnahme, kein Phantom (${types([...r.weg, ...r.ruhe])})`);
        ok(frisch(r.all), `${n}: neues Leerbild nach der Farbänderung (${types(r.all)})`);
        eq(lbl(r.b), wb, `${n}: Pfeil nach der Farbänderung (${types(r.b)})`);
        eq(lbl(r.c), wc, `${n}: zweiter Pfeil (${types(r.c)})`);
        ok(!r.all.some((e) => e.type === 'unclear'), `${n}: kein Bild „unklar“`);
        if (when === 'ruhe' && stand === 'v76') ok(r.b.some((e) => e.type === 'recolor'), `${n}: Leerbild aus dem ruhigen Bild vor dem Wurf (${types(r.b)})`);
        if (when === 'ruhe' && stand === 'v77') ok(frisch(r.ruhe), `${n}: Leerbild schon vor dem Wurf erneuert (${types(r.ruhe)})`);
      }
    }
  });
  test('Vision: leiser Einschlag zusammen mit einer Farbänderung der Kamera – der Pfeil geht nicht ins Leerbild (seit v76)', () => {
    // Echter Fall (Export v75, 25.12.2026, k5z0g): Der S10 am Doppel schlug unter der Bewegungsschwelle ein, kurz nachdem die
    // Kamera ihre Farbe geändert hatte. Bis v75 galt das als „nicht geworfen“: Das Bild samt Pfeil wurde neues Leerbild, der
    // Pfeil fehlte. Nachgebildet wie im Test zu v67 (vorher nachgeschärft, danach Farbmatrix); Bewegungsschwelle 5 %, damit der
    // Einschlag leise ist. „davor“: Farbe ändert sich 30 Bilder vor dem Wurf; „zugleich“: im selben Bild; „ohne“: ohne Wurf
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
    const rng = (() => { let s = 11; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
    const [A, A2, B, C] = [[30, 100], [-100, 40], [150, -20], [-70, -40]].map(([x, y]) => d3.randomDart(rng, x, y, { preset: 'user', up: 20 })), [wb, wc] = [B, C].map((a) => scoreAt(a.x, a.y).label);
    const M = [[1.096, -0.081, -0.006], [0.097, 0.85, 0.063], [-0.009, -0.029, 1.049]];
    const tone = (img) => { const d = img.data; for (let i = 0; i < d.length; i += 4) { const r = d[i], g = d[i + 1], b = d[i + 2]; for (let c = 0; c < 3; c++) d[i + c] = M[c][0] * r + M[c][1] * g + M[c][2] * b; } return img; };
    const sharpen = (img) => {
      const a = document.createElement('canvas'); a.width = w; a.height = h; a.getContext('2d').putImageData(img, 0, 0);
      const b = document.createElement('canvas'); b.width = w; b.height = h; const g = b.getContext('2d'); g.filter = 'blur(1px)'; g.drawImage(a, 0, 0);
      const bl = g.getImageData(0, 0, w, h).data, d = img.data;
      for (let i = 0; i < d.length; i++) if ((i & 3) !== 3) d[i] = d[i] + 1.5 * (d[i] - bl[i]);
      return img;
    };
    const lbl = (evs) => evs.filter((e) => e.type === 'dart').map((e) => e.hit.label).join(',') || 'keiner', types = (evs) => evs.map((e) => e.type + (e.hit ? ' ' + e.hit.label : '')).join(',');
    let seed = 1;
    const fr = (darts, neu) => { const img = d3.addNoiseFast(darts.length ? d3.drawDarts(base, cam, darts) : base, 2, seed++); return neu ? tone(img) : sharpen(img); };
    const play = (opts, fall) => {
      seed = 1;
      const det = new DartDetector(opts); det.setCalibration(cam.H, w, h);
      const feed = (darts, n, neu) => { const evs = []; for (let k = 0; k < n; k++) evs.push(...det.process(fr(darts, neu))); return evs; };
      feed([], 10, false); feed([A], 10, false); feed([A, A2], 10, false); // zwei Pfeile: die Erkennung kennt das übliche Rauschen
      det.awaitTakeout(); for (let k = 0; k < 3; k++) { const i = fr([], false); for (let y = 400; y < 760; y++) for (let x = 120; x < 330; x++) { const q = (y * w + x) * 4; i.data[q] = 200; i.data[q + 1] = 150; i.data[q + 2] = 120; } det.process(i); }
      const weg = feed([], 20, false), mf = det.opts.motionFraction;
      det.opts = { ...det.opts, motionFraction: 0.05, shakeDense: 0 }; // ab hier ist jeder Einschlag „leise“
      const ruhe = fall === 'davor' ? feed([], 30, true) : [];
      const b = feed(fall === 'ohne' ? [] : [B], 16, true);
      det.opts = { ...det.opts, motionFraction: mf };
      const c = feed(fall === 'ohne' ? [C] : [B, C], 12, true);
      return { weg, ruhe, b, c };
    };
    // seit v77 wird das Leerbild schon in der Ruhe erneuert: Die Regel aus v76 deshalb auch ohne das prüfen (emptyFresh 0)
    for (const fall of ['davor', 'zugleich', 'ohne']) {
      const alt = play({ recolorDartConf: 0, emptyFresh: 0 }, fall);
      if (fall !== 'ohne') eq(lbl([...alt.ruhe, ...alt.b]), 'keiner', `Probe ${fall}: bis v75 ging der Pfeil verloren (${types(alt.b)})`);
      for (const [stand, opts] of [['v76', { emptyFresh: 0 }], ['v77', {}]]) {
        const r = play(opts, fall), n = `${fall}, ${stand}`;
        visionLog.push(`leiser Einschlag und Farbänderung (${n}, Soll ${fall === 'ohne' ? wc : `${wb} ${wc}`}): bis v75 ${types([...alt.ruhe, ...alt.b, ...alt.c])}; neu ${types([...r.ruhe, ...r.b, ...r.c])}`);
        ok(r.weg.some((e) => e.type === 'takeout'), `${n}: Entnahme erkannt (${types(r.weg)})`);
        eq(lbl([...r.ruhe, ...r.b]), fall === 'ohne' ? 'keiner' : wb, `${n}: leiser Pfeil (${types([...r.ruhe, ...r.b])})`);
        eq(lbl(r.c), wc, `${n}: nächster Pfeil (${types(r.c)})`);
        if (fall === 'ohne') ok([...r.ruhe, ...r.b, ...r.c].some((e) => e.type === 'recolor' || (stand === 'v77' && e.type === 'empty-fresh')), `${n}, ohne leisen Wurf: weiter neues Leerbild (${types([...r.b, ...r.c])})`);
      }
    }
  });
  test('Vision: neuer Pfeil verdreht den Flight eines steckenden – der verdrehte Flight zählt nicht als Pfeil (seit v76)', () => {
    // Echte Fälle: 0txmo (Export v71, Miss 2 %) und 5w3d7 (Export v75, S20 1 %). Der verdrehte Flight des steckenden Pfeils
    // war der größte neue Fleck und zählte als Dart, der echte neue Pfeil kam erst danach („mehrere neue Pfeile auf einmal“)
    // oder gar nicht. Nachgebildet als dunkle Fläche am Flight des steckenden Pfeils.
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
    const rng = (() => { let s = 11; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
    const [A, B] = [[-30, 60], [95, -70]].map(([x, y]) => d3.randomDart(rng, x, y, { preset: 'user', up: 20 })), wb = scoreAt(B.x, B.y).label;
    const f0 = d3.addNoiseFast(base, 2, 1), f1 = d3.addNoiseFast(d3.drawDarts(base, cam, [A]), 2, 2);
    const twist = (img, F, l, b, dx, a) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d'); g.putImageData(img, 0, 0); g.translate(F.x, F.y); g.rotate(a); g.fillStyle = 'rgb(30,30,36)'; g.fillRect(-l / 2 + dx, -b / 2, l, b); return g.getImageData(0, 0, w, h); };
    const once = (opts, q, mitB = true) => {
      const det = new DartDetector(opts); det.setCalibration(cam.H, w, h); det.rebase(f0); det.evaluate(f1.data);
      const img = d3.drawDarts(base, cam, mitB ? [A, B] : [A]);
      return det.evaluate(d3.addNoiseFast(q ? twist(img, det.segs[0].far, ...q) : img, 2, 3).data).filter((e) => e.type === 'dart').map((e) => `${e.hit.label} ${Math.round(e.conf * 100)}`).join(', ');
    };
    const allein = once({}, null), F = [[40, 40, 12, 0.4], [50, 40, 12, 0.4], [60, 40, 0, 0.4], [60, 60, 12, 1.2]];
    const alt = F.map((q) => once({ knockFlightConf: 0 }, q)), neu = F.map((q) => once({}, q));
    const nur = [once({ knockFlightConf: 0 }, F[2], false), once({}, F[2], false)];
    visionLog.push(`verdrehter Flight (Soll ${wb}, ohne Verdrehen ${allein}): bis v75 ${alt.join(' | ')}; neu ${neu.join(' | ')}; nur der Flight: ${nur.join(' / ')}`);
    ok(allein.startsWith(wb + ' '), `Aufbau: ${allein}`);
    for (const [i, r] of neu.entries()) eq(r, allein, `Flight ${JSON.stringify(F[i])}`);
    ok(alt.every((r) => r.split(', ').length === 2), `Probe: bis v75 zählte der Flight mit (${alt.join(' | ')})`);
    eq(nur[1], nur[0], 'ohne echten neuen Pfeil im Bild bleibt alles wie bis v75');
  });
  test('Vision: Kamera beruhigt sich nach dem Ziehen – das Leerbild wird erneuert, ein Pfeil geht nie hinein (seit v77)', () => {
    // Echter Fall (Export v76, 25.12.2026): Das Leerbild entsteht 0,3 s nach der Hand. Da waren dunkle, rote und grüne Felder 2–5
    // Stufen dunkler als in allen Bildern danach. „ruhe“: Die Kamera beruhigt sich vor dem Wurf; „wurf“: erst mit dem Wurf;
    // „leise“: der Pfeil schlägt unter der Bewegungsschwelle ein, während sie sich beruhigt; „gleich“: die Farben ändern sich nicht
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
    const rng = (() => { let s = 11; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
    const [A, B, C] = [[30, 100], [150, -20], [-70, -40]].map(([x, y]) => d3.randomDart(rng, x, y, { preset: 'user', up: 20 })), [wb, wc] = [B, C].map((a) => scoreAt(a.x, a.y).label);
    const lbl = (evs) => evs.filter((e) => e.type === 'dart').map((e) => e.hit.label).join(',') || 'keiner', types = (evs) => evs.map((e) => e.type + (e.hit ? ' ' + e.hit.label : '')).join(',');
    let seed = 1;
    // k: Anteil des Farbversatzes (1 = direkt nach der Hand); Weiß bleibt, Schwarz −3, Rot und Grün −4 bis −5
    const fr = (darts, k) => {
      return d3.settleTone(d3.addNoiseFast(darts.length ? d3.drawDarts(base, cam, darts) : base, 2, seed++), k);
    };
    const play = (opts, fall) => {
      seed = 1;
      const det = new DartDetector(opts); det.setCalibration(cam.H, w, h);
      let cur = null; det.fineGrab = () => { const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').putImageData(cur, 0, 0); return { canvas: c, w, h }; };
      const feed = (darts, n, k = 0) => { const evs = []; for (let i = 0; i < n; i++) { cur = fr(darts, typeof k === 'function' ? k(i) : k); evs.push(...det.process(cur)); } return evs; };
      feed([], 8); feed([A], 10);
      const v = fall === 'gleich' ? 0 : 1;
      det.awaitTakeout(); for (let q = 0; q < 4; q++) { cur = fr([], v); for (let y = 400; y < 760; y++) for (let x = 120; x < 330; x++) { const i = (y * w + x) * 4; cur.data[i] = 200; cur.data[i + 1] = 150; cur.data[i + 2] = 120; } det.process(cur); }
      const weg = feed([], 10, v), vorher = det.emptyFine, mf = det.opts.motionFraction;
      if (fall === 'leise') det.opts = { ...det.opts, motionFraction: 0.05, shakeDense: 0 };
      const ruhe = feed([], fall === 'ruhe' || fall === 'gleich' ? 40 : 1, fall === 'wurf' ? v : (i) => Math.max(0, v * (1 - i / 10)));
      const neuFein = !!det.refFine && det.refFine !== vorher, versatz = det.emptyShift(fr([], 0).data);
      const b = feed([B], 30);
      det.opts = { ...det.opts, motionFraction: mf };
      return { weg, ruhe, b, c: feed([B, C], 12), versatz, neuFein };
    };
    for (const fall of ['ruhe', 'wurf', 'leise', 'gleich']) {
      const alt = play({ emptyFresh: 0 }, fall), r = play({}, fall), frisch = r.ruhe.filter((x) => x.type === 'empty-fresh').length;
      visionLog.push(`Kamera beruhigt sich (${fall}, Soll ${wb} ${wc}): Farbversatz des Leerbilds vor dem Wurf bis v76 ${alt.versatz.toFixed(1)}, neu ${r.versatz.toFixed(1)} · bis v76 ${types([...alt.ruhe, ...alt.b, ...alt.c])}; neu ${types([...r.ruhe, ...r.b, ...r.c])}`);
      ok(r.weg.some((x) => x.type === 'takeout'), `${fall}: Entnahme erkannt (${types(r.weg)})`);
      eq(lbl(r.ruhe), 'keiner', `${fall}: kein Phantom, während sich die Kamera beruhigt`);
      eq(lbl(r.b), wb, `${fall}: Pfeil danach (${types(r.b)})`);
      eq(lbl(r.c), wc, `${fall}: zweiter Pfeil (${types(r.c)})`);
      if (fall === 'ruhe') {
        ok(frisch >= 1 && r.versatz < 1 && r.neuFein, `ruhe: Leerbild erneuert, auch das feine (${frisch}-mal, Versatz ${r.versatz.toFixed(1)}, fein ${r.neuFein})`);
        ok(alt.versatz > 2, `Probe: bis v76 blieb das zu frühe Leerbild (Versatz ${alt.versatz.toFixed(1)})`);
      } else ok(!frisch, `${fall}: Leerbild vor dem Wurf nicht erneuert (${types(r.ruhe)})`);
    }
  });
  test('Schatten in Verlängerung der Spitze auf Rot/Grün (echte Aufnahmen v34: 5 statt 20): nie falsch ohne Rückfrage', () => {
    // LED-Ring: Schatten des Pfeils 12–15 % dunkler, Farbe etwas blasser (isShadowAt greift dort nicht), als Streifen
    // kurz hinter der Spitze. v34: je Stärke 4 von 16 Pfeilen falsch ohne Rückfrage (Spitze 11–47 mm zu weit)
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
    const shade = (img, a, { gap, k, lam, len = 50, half = 2.5 }) => {
      const q0 = cam.proj(a.x, a.y, 0), q1 = cam.proj(a.x + a.dir[0] * 30, a.y + a.dir[1] * 30, a.dir[2] * 30);
      const n = Math.hypot(q0.x - q1.x, q0.y - q1.y), fx = (q0.x - q1.x) / n, fy = (q0.y - q1.y) / n, d = img.data, seen = new Set();
      for (let t = gap; t < gap + len; t += 0.5) for (let s = -half; s <= half; s += 0.5) {
        const x = Math.round(q0.x + fx * t - fy * s), y = Math.round(q0.y + fy * t + fx * s), i = (y * w + x) * 4;
        if (x < 0 || y < 0 || x >= w || y >= h || seen.has(i)) continue;
        seen.add(i);
        const g = (d[i] + d[i + 1] + d[i + 2]) / 3;
        for (let c = 0; c < 3; c++) d[i + c] = k * (g + lam * (d[i + c] - g));
      }
    };
    const bad = [];
    let n = 0;
    for (const P of [{ gap: 6, k: 0.85, lam: 0.9 }, { gap: 3, k: 0.88, lam: 0.92 }]) {
      const rng = (() => { let s = 7; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
      for (const [x, y] of [[0, 112], [-20, 110], [15, 95], [-30, 60], [5, 75], [60, 80], [-60, 60], [90, -20], [-95, 10], [40, -90], [-50, -90], [0, -100], [30, 120], [-40, 115], [70, -60], [-80, -50]]) {
        const a = d3.randomDart(rng, x, y, { preset: 'user', up: 20 }), want = scoreAt(a.x, a.y).label;
        const det = new DartDetector(); det.setCalibration(cam.H, w, h);
        let seed = 1; const ev = [];
        for (let f = 0; f < 10; f++) det.process(d3.addNoiseFast(base, 4, seed++));
        for (let f = 0; f < 10; f++) { const img = new ImageData(new Uint8ClampedArray(d3.drawDarts(base, cam, [a]).data), w, h); shade(img, a, P); ev.push(...det.process(d3.addNoiseFast(img, 4, seed++))); }
        const e = ev.find((z) => z.type === 'dart');
        if (!e) continue;
        n++;
        if (e.conf >= 0.6 && e.hit.label !== want) bad.push(`${want} als ${e.hit.label} ${Math.round(e.conf * 100)} % (Schatten ${Math.round((1 - P.k) * 100)} %, ${P.gap} px hinter der Spitze)`);
      }
    }
    ok(n >= 28, `nur ${n} von 32 Pfeilen erkannt`);
    ok(!bad.length, bad.join(' · '));
  });
  test('Verdeckte Spitze: Knöpfe auch dort, wo die Spitze nach der gelernten Pfeillänge steckt (seit v41)', () => {
    // echte Aufnahmen v40: sichtbares Ende am Flight eines vorderen Pfeils, echte Spitze 10–32 mm dahinter
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
    const { det, dart, hand } = flow(), evs = [];
    let seed = 900;
    const go = (darts) => { for (let k = 0; k < 10; k++) evs.push(...det.process(d3.addNoiseFast(d3.drawDarts(base, cam, darts), 4, seed++))); };
    // zwei Aufnahmen wie im Spiel (gelernt wird nur aus sicheren, ganz sichtbaren Pfeilen)
    const ds = [dart(-40, 60), dart(55, -35), dart(-75, -85), dart(20, 110), dart(-100, 10), dart(80, 60)];
    go([ds[0]]); go(ds.slice(0, 2)); go(ds.slice(0, 3));
    det.awaitTakeout(); hand(); go([]);
    go([ds[3]]); go(ds.slice(3, 5)); go(ds.slice(3, 6));
    ok(det.lenPrior && det.lenPrior.list.length >= 3, `Länge nur aus ${det.lenPrior?.list.length ?? 0} Pfeilen gelernt`);
    const found = evs.filter((x) => x.type === 'dart' && x.conf >= 0.85);
    ok(found.length >= 3, `nur ${found.length} sichere Pfeile`);
    // dasselbe Ereignis, aber das sichtbare Ende mm vor der Spitze (wie verdeckt); Knöpfe mit und ohne Schätzung
    const look = (mm) => {
      const r = { err: [], anders: 0, mit: 0, ohne: 0, verloren: [] };
      for (const e of found) {
        const s = mm * det.pxPerMm, tip = { x: e.tipPx.x - e.axis.dir.x * s, y: e.tipPx.y - e.axis.dir.y * s }, b = det.boardAt(tip), hit = scoreAt(b.x, b.y);
        const fake = { ...e, tipPx: tip, board: b, hit, conf: 0.4, reasons: ['Spitze evtl. von anderem Pfeil verdeckt'] };
        const est = det.hiddenTipEstimate(fake);
        if (est) r.err.push(Math.abs(est.mm - mm));
        if (hit.label === e.hit.label) continue;
        const mit = choiceLabels(hit.label, det.alternatives(fake));
        const sh = det.opts.lenButtonShare; det.opts.lenButtonShare = 0; const ohne = choiceLabels(hit.label, det.alternatives(fake)); det.opts.lenButtonShare = sh;
        r.anders++; if (mit.includes(e.hit.label)) r.mit++; if (ohne.includes(e.hit.label)) r.ohne++;
        if (ohne.includes(e.hit.label) && !mit.includes(e.hit.label)) r.verloren.push(`${e.hit.label}: [${mit}] statt [${ohne}]`);
      }
      return r;
    };
    // Die Länge streut je Pfeil um etwa ±20 % (Schräglage, wie bei den echten Aufnahmen v34/v40): geprüft wird die mittlere
    // Abweichung der Schätzung, nicht jeder Pfeil einzeln
    const kurz = look(12), lang = look(32), med = (a) => [...a].sort((p, q) => p - q)[a.length >> 1];
    ok(lang.err.length >= found.length / 2, `nur für ${lang.err.length} von ${found.length} Pfeilen eine Schätzung`);
    ok(med(lang.err) < 12, `Schätzung im Mittel ${med(lang.err).toFixed(1)} mm daneben`);
    // 32 mm verdeckt: weiter, als die Suche direkt hinter dem sichtbaren Ende reicht → erst die Schätzung bringt das Feld
    ok(lang.anders >= 2, `nur ${lang.anders} Pfeile mit anderem Feld am verkürzten Ende`);
    ok(lang.mit > lang.ohne && lang.mit * 2 >= lang.anders, `richtiges Feld unter den Knöpfen: mit Schätzung ${lang.mit}, ohne ${lang.ohne} von ${lang.anders}`);
    // 12 mm verdeckt: das fand die Suche schon vorher; die Schätzung darf dort kein richtiges Feld verdrängen
    ok(!kurz.verloren.length, `richtiges Feld verdrängt: ${kurz.verloren.join('; ')}`);
    stressLog.push('— Verdeckte Spitze, Länge gelernt —', `${found.length} Pfeile; 32 mm verdeckt: richtiges Feld unter den Knöpfen ${lang.mit} von ${lang.anders} (ohne Schätzung ${lang.ohne}), Schätzung im Mittel ${med(lang.err).toFixed(1)} mm daneben; 12 mm: ${kurz.mit} von ${kurz.anders}`);
  });
  test('Verdeckte Spitze, sehr unsicher: es zählt das Feld nach der gelernten Pfeillänge (seit v57)', () => {
    // echte Exporte v52/v54: sichtbares Ende am Barrel oder Flight eines vorderen Pfeils, still gezählt S1 3 % statt T20,
    // S1 3 % statt S20, Miss 2 % statt S20
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
    const { det, dart, hand } = flow(), evs = [];
    let seed = 900;
    const go = (darts) => { for (let k = 0; k < 10; k++) evs.push(...det.process(d3.addNoiseFast(d3.drawDarts(base, cam, darts), 4, seed++))); };
    const ds = [dart(-40, 60), dart(55, -35), dart(-75, -85), dart(20, 110), dart(-100, 10), dart(80, 60)];
    go([ds[0]]); go(ds.slice(0, 2)); go(ds.slice(0, 3));
    det.awaitTakeout(); hand(); go([]);
    go([ds[3]]); go(ds.slice(3, 5)); go(ds.slice(3, 6));
    const found = evs.filter((x) => x.type === 'dart' && x.conf >= 0.85);
    ok(found.length >= 3 && det.lenPrior && det.lenPrior.list.length >= 3, `nur ${found.length} sichere Pfeile, Länge aus ${det.lenPrior?.list.length ?? 0}`);
    // dasselbe Ereignis, das sichtbare Ende mm vor der Spitze, mit Sicherheit conf und Grund
    const look = (mm, conf, reason = 'Spitze liegt an einem anderen Pfeil') => {
      const r = { anders: 0, richtig: 0, geaendert: 0, verschlechtert: [], fall: [] };
      for (const e of found) {
        const s = mm * det.pxPerMm, tip = { x: e.tipPx.x - e.axis.dir.x * s, y: e.tipPx.y - e.axis.dir.y * s }, b = det.boardAt(tip), hit = scoreAt(b.x, b.y);
        const fake = { ...e, tipPx: tip, board: b, hit, conf, reasons: [reason], model: null, detector: null, extraAlt: null };
        det.hiddenLenCount(fake);
        const est = det.hiddenTipEstimate({ ...e, tipPx: tip });
        r.fall.push(`${e.hit.label}: Ende ${hit.label} → ${fake.hit.label}${est ? ` (Schätzung ${est.mm.toFixed(0)} mm)` : ''}`);
        if (fake.hit.label !== hit.label) r.geaendert++;
        if (hit.label === e.hit.label) { if (fake.hit.label !== e.hit.label) r.verschlechtert.push(`${e.hit.label} → ${fake.hit.label}`); continue; }
        r.anders++; if (fake.hit.label === e.hit.label) r.richtig++;
        if (fake.hit.label !== hit.label && !fake.extraAlt?.includes(hit.label)) r.verschlechtert.push(`Knopf ${hit.label} fehlt`);
      }
      return r;
    };
    const lang = look(32, 0.05), sicher = look(32, 0.4), kurz = look(12, 0.05), offen = look(0, 0.05);
    const mx = det.opts.hiddenLenMaxConf; det.opts.hiddenLenMaxConf = 0; const aus = look(32, 0.05); det.opts.hiddenLenMaxConf = mx;
    stressLog.push('— Verdeckte Spitze, sehr unsicher —', `${found.length} Pfeile; 32 mm verdeckt: anderes Feld am Ende ${lang.anders}, nach der Länge richtig ${lang.richtig}; 12 mm: ${kurz.richtig} von ${kurz.anders}; Spitze frei: ${offen.geaendert} geändert; mit 40 %: ${sicher.geaendert} geändert; aus: ${aus.geaendert}`,
      `32 mm: ${lang.fall.join(' · ')}`, `12 mm: ${kurz.fall.join(' · ')}`, `frei: ${offen.fall.join(' · ')}`);
    ok(lang.anders >= 2, `nur ${lang.anders} Pfeile mit anderem Feld am verkürzten Ende`);
    // Nur wenn das Feld um die Schätzung eindeutig ist: in schmalen Ringen (Triple) bleibt es beim sichtbaren Ende. Geprüft
    // wird, dass mindestens einer richtig gestellt und keiner verschlechtert wird (Stand v57: 1 von 4, die anderen 3 unverändert)
    ok(lang.richtig >= 1, `nach der Länge keiner richtig gestellt (${lang.anders} mit anderem Feld am Ende)`);
    ok(!lang.verschlechtert.length && !kurz.verschlechtert.length, `verschlechtert: ${[...lang.verschlechtert, ...kurz.verschlechtert].join('; ')}`);
    // nicht bei mittlerer Sicherheit, nicht mit Schalter aus
    eq(sicher.geaendert, 0, 'bei 40 % geändert'); eq(aus.geaendert, 0, 'mit hiddenLenMaxConf 0 geändert');
    // freie Spitze mit demselben Grund: Schätzungen von wenigen mm sind Rauschen (Länge streut je Pfeil um ±20 %) und
    // ändern nichts (hiddenLenMinMm; mit 3 mm wie bei den Knöpfen wurde hier ein T4 zum S4)
    ok(!offen.verschlechtert.length, `freie Spitze verschlechtert: ${offen.verschlechtert.join('; ')}`);
  });
  // Gesammelte Aufnahme (wie „Aufnahmen exportieren“) → ZIP → Abspieltest: Format und Nachspielen passen zusammen
  const replayCheck = await (async () => {
    const { zipFiles, unzipFiles } = await import('../js/data/zip.js');
    const { roundFiles, jpegOf, detRecord } = await import('../js/data/training.js');
    const { loadRounds, replayRound, summarize } = await import('./replay.js');
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
    const { dart } = flow(), darts = [dart(20, 70), dart(-60, -40), dart(70, -95)]; // Feldmitten: am Draht kann JPEG die Spitze verschieben
    const det = new DartDetector(); det.setCalibration(cam.H, w, h);
    const img = (ds, seed) => d3.addNoiseFast(ds.length ? d3.drawDarts(base, cam, ds) : base, 4, seed);
    const start = img([], 900); det.rebase(start);
    const steps = [];
    for (let k = 0; k < 3; k++) {
      const a = img(darts.slice(0, k + 1), 901 + k), e = det.evaluate(a.data).find((x) => x.type === 'dart');
      if (!e) continue;
      // Spitzenmodell im Export (seit v46): beim zweiten Pfeil ein vorgegebenes Ergebnis, beim dritten kein Modell geladen
      if (k === 1) e.model = { label: e.hit.label, board: e.board, tipPx: e.tipPx, pOut: 0.01, mass: 0.93, mm: 0.4, ms: 123.456, cached: false, used: false };
      steps.push({ type: 'dart', camId: `t:${k}`, late: false, at: k, det: detRecord(e, k < 2 ? 'testmodell' : null), after: await jpegOf(a.data, w, h, 0.92) });
    }
    const truth = darts.map((d, k) => ({ camId: `t:${k}`, label: scoreAt(d.x, d.y).label, checked: true }));
    const rec = { id: 'aufnahme-test', kind: 'aufnahme', at: Date.now(), version: 'test', mode: 'all', problem: false, calib: { H: Array.from(cam.H), crop: null, w, h, view: null, camera: { w: 2160, h: 3840, grabMs: 42.5, perSec: 7.5 } }, start: await jpegOf(start.data, w, h, 0.92), steps, truth, missed: [], bounced: 1 };
    rec.trace = [[rec.at - 900, 'Bewegung, 3 Bilder, bis 4.2 %', 1, rec.at - 900], [rec.at - 500, 'ausgewertet: nichts Neues', 4, rec.at - 100]]; // Ablauf (seit v63)
    // zweite Aufnahme, deren Startbild wie im Export bis v62 das letzte Bild der ersten ist (seit v63 ersetzt)
    const stale = { ...rec, id: 'aufnahme-test2', at: rec.at + 60000, start: steps[steps.length - 1].after, trace: undefined };
    const files = await roundFiles([rec, stale]), zip = await zipFiles(files).arrayBuffer();
    const back = unzipFiles(zip), rounds = await loadRounds(zip);
    const res = rounds[0] ? replayRound(rounds[0], DartDetector) : null;
    return { steps, truth, names: back.map((f) => f.name), rounds, res, sum: res ? summarize([res]) : null };
  })().catch((e) => ({ err: e.message }));
  test('Abspieltest: gesammelte Aufnahme (ZIP wie aus der App) wird nachgespielt und mit der Soll-Liste verglichen', () => {
    ok(!replayCheck.err, replayCheck.err);
    const { steps, names, rounds, res } = replayCheck;
    eq(steps.length, 3, 'Pfeile beim Aufnehmen erkannt');
    ok(names.some((n) => n.endsWith('/info.json')) && names.some((n) => n.endsWith('/0-start.jpg')) && names.some((n) => n.endsWith('/3-pfeil.jpg')), `Dateien im ZIP: ${names.join(', ')}`);
    eq(rounds.length, 2, 'Aufnahmen gelesen');
    // veraltetes Startbild (Exporte bis v62) wird erkannt und durch das der Aufnahme davor ersetzt
    ok(!rounds[0].startFixed && rounds[1].startFixed && rounds[1].images.get('0-start.jpg') === rounds[0].images.get('0-start.jpg'), 'veraltetes Startbild ersetzt');
    // Ablauf (seit v63): Zeiten ab dem ersten Pfeil, gleiche Einträge gezählt; ältere Aufnahmen haben keinen
    eq(rounds[0].info.ablauf, [[-900, 'Bewegung, 3 Bilder, bis 4.2 %'], [-500, 'ausgewertet: nichts Neues', 4, -100]], 'Ablauf im Export');
    ok(!('ablauf' in rounds[1].info), 'ohne Ablauf kein Eintrag');
    eq(res.rows.length, 3, 'Zeilen');
    for (const row of res.rows) {
      ok(row.replay, `${row.truth.label}: beim Nachspielen nicht gefunden`);
      ok(row.replayCat !== 'falsch ohne Rückfrage', `${row.truth.label}: nachgespielt ${row.replay.label} ${Math.round(row.replay.conf * 100)} % (damals ${row.live.label})`);
      // gleiche Bilder (nur JPEG dazwischen): gleiches Feld wie beim Aufnehmen
      eq(row.replay.label, row.live.label, `${row.truth.label}: Feld nachgespielt gegen damals`);
    }
    eq(res.extra.length, 0, 'zusätzliche Pfeile');
    // Modellwerte aus dem Gerät kommen unverändert durch ZIP und Abspieltest (Rechenzeit auf 0,01 ms gerundet)
    const m = rounds[0].info.steps[1].det.model;
    ok(m && m.ms === 123.46 && m.mass === 0.93 && m.used === false && rounds[0].info.steps[1].det.tipModel === 'testmodell', `Modell im Export: ${JSON.stringify(rounds[0].info.steps[1].det)}`);
    eq(rounds[0].info.steps[2].det.tipModel, null, 'dritter Pfeil: kein Modell geladen');
    const s = replayCheck.sum.modellDamals;
    ok(s && s.geladen === 2 && s.von === 3 && s.gerechnet === 1 && s.uebernommen === 0 && Math.abs(s.msMittel - 123.46) < 1e-9, `Modell damals: ${JSON.stringify(s)}`);
    // Kamera im Gerät (seit v47): Auflösung, Zeit je geholtem Bild, Bilder pro Sekunde
    const k = replayCheck.sum.kameraDamals;
    ok(k && k.aufnahmen === 1 && k.aufloesung[0] === '2160×3840' && k.grabMs === 42.5 && k.proSek === 7.5, `Kamera damals: ${JSON.stringify(k)}`);
    // Abpraller (seit v50): eigenes Feld im Export, Abspieltest zählt sie
    eq(rounds[0].info.bounced, 1, 'Abpraller im Export'); eq(res.bounced, 1, 'Abpraller im Abspieltest');
    const a = replayCheck.sum.abpraller;
    ok(a.darts === 1 && a.aufnahmen === 1 && a.bekannt === 1, `Abpraller zusammen: ${JSON.stringify(a)}`);
  });
  // Export seit v65: Bild bei einer Veränderung ohne Pfeil, letztes ruhiges Bild vor dem Ziehen, Rauschpegel, Ringlage je Feld
  const extraCheck = await (async () => {
    const { zipFiles, unzipFiles } = await import('../js/data/zip.js');
    const { roundFiles, roundRecord, worthKeeping, RoundRecorder, MAX_UNCLEAR } = await import('../js/data/training.js');
    const { loadRounds, replayRound, summarize } = await import('./replay.js');
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
    const { dart } = flow(), darts = [dart(20, 70), dart(-60, -40), dart(70, -95)];
    const img = (ds, seed) => d3.addNoiseFast(ds.length ? d3.drawDarts(base, cam, ds) : base, 4, seed);
    const start = img([], 950), i1 = img(darts.slice(0, 1), 951), i2 = img(darts.slice(0, 2), 952), i3 = img(darts, 953);
    const det = new DartDetector(); det.setCalibration(cam.H, w, h); det.rebase(start);
    const e1 = det.evaluate(i1.data).find((x) => x.type === 'dart'), e2 = det.evaluate(i2.data).find((x) => x.type === 'dart');
    const det3 = new DartDetector(); det3.setCalibration(cam.H, w, h); det3.rebase(i2);
    const e3 = det3.evaluate(i3.data).find((x) => x.type === 'dart');
    const calib = { H: Array.from(cam.H), crop: null, w, h, view: null, pose: det.pose() };
    // „unklar“ vor dem ersten Pfeil beginnt die Aufnahme (mit Startbild) und macht sie zum Problemfall
    const early = new RoundRecorder({ mode: 'all' });
    early.unclear({ type: 'unclear', fraction: 0.01, noise: 1 }, i1, { round: 7, before: start.data, calib });
    for (let k = 0; k < MAX_UNCLEAR + 2; k++) early.unclear({ type: 'unclear' }, i1, { round: 7, before: start.data, calib });
    // Aufnahme A: Pfeil 1 erkannt, Pfeil 2 nur als „Veränderung ohne Pfeil“ (im Gerät ins Referenzbild übernommen), Pfeil 3 erkannt
    const rr = new RoundRecorder({ mode: 'all', version: 'test' });
    rr.step({ type: 'dart', ...e1 }, i1, { round: 0, before: start.data, calib, camId: 't:0' });
    rr.unclear({ type: 'unclear', fraction: 0.0043219, noise: 1.234 }, i2, { round: 0, before: i1.data, calib });
    rr.step({ type: 'dart', ...e3 }, i3, { round: 0, before: i2.data, calib, camId: 't:2' });
    rr.pulled(0, { data: i3.data, at: Date.now() }, i3);
    rr.pulled(5, { data: start.data, at: Date.now() }, start); // andere Runde: nichts
    // Aufnahme C: Pfeile 1 und 2 erkannt, Pfeil 3 nie gesehen, beim Ziehen als Abpraller gezählt; er steckt im Bild davor
    const rc = new RoundRecorder({ mode: 'all', version: 'test' });
    rc.step({ type: 'dart', ...e1 }, i1, { round: 1, before: start.data, calib, camId: 't:0' });
    rc.step({ type: 'dart', ...e2 }, i2, { round: 1, before: i1.data, calib, camId: 't:1' });
    rc.pulled(1, { data: i3.data, at: Date.now() }, i3);
    const labels = darts.map((d) => scoreAt(d.x, d.y).label);
    const fin = (bounced, manual = []) => (ids) => ({ darts: ids.map((id) => ({ camId: id, label: labels[+id.slice(2)], checked: true, corrected: false, original: null })), manual, bounced });
    const r = rr.cur;
    const rec = await roundRecord(r, fin(0), 'test', 'all');
    // B: ohne Veränderung ohne Pfeil, Abpraller oder Darts von Hand kommt das Bild vor dem Ziehen nicht ins Gerät
    const plain = { ...r, id: `${r.id}b`, at: r.at + 60000, unclear: [] }; // eigene Aufnahme (eigener Ordner im ZIP)
    const recPlain = await roundRecord(plain, fin(0), 'test', 'all'), recBounced = await roundRecord(plain, fin(1), 'test', 'all'), recManual = await roundRecord(plain, fin(0, ['S5']), 'test', 'all');
    const recC = await roundRecord({ ...rc.cur, at: r.at + 120000 }, fin(1), 'test', 'all');
    const keep = { prob: worthKeeping({ ...plain, problem: false }, fin(0), 'problem'), bounced: worthKeeping({ ...plain, problem: false }, fin(1), 'problem'), manual: worthKeeping({ ...plain, problem: false }, fin(0, ['S5']), 'problem'), all: worthKeeping({ ...plain, problem: false }, fin(0), 'all'), off: worthKeeping({ ...plain, problem: true }, fin(1), 'off') };
    const files = await roundFiles([rec, recPlain, recC]), zip = await zipFiles(files).arrayBuffer();
    const rounds = await loadRounds(zip), res = rounds.map((x) => replayRound(x, DartDetector));
    return { early: early.cur, r, rec, recPlain, recBounced, recManual, keep, names: unzipFiles(zip).map((f) => f.name), rounds, res, sum: summarize(res), labels };
  })().catch((e) => ({ err: `${e.message} ${e.stack}` }));
  test('Export seit v65: Veränderung ohne Pfeil, Bild vor dem Ziehen, Rauschpegel und Ringlage je Feld; Abspieltest liest sie', () => {
    ok(!extraCheck.err, extraCheck.err);
    const { early, r, rec, recPlain, recBounced, recManual, keep, names, rounds, res, sum, labels } = extraCheck;
    // Aufnahme beginnt mit „unklar“: Problemfall, Startbild da, höchstens MAX_UNCLEAR Bilder
    ok(early && early.round === 7 && early.problem && early.start && early.unclear.length === 3, `früh: ${early && JSON.stringify({ round: early.round, problem: early.problem, n: early.unclear.length })}`);
    ok(r.problem && r.unclear.length === 1 && r.pull && r.pull.w === 540, 'Recorder: unklar und Bild vor dem Ziehen gemerkt');
    // Gerät: Rauschpegel je Pfeil, Ringdrähte je Feld in der Lage
    ok(Number.isFinite(rec.steps[0].det.noise) && rec.steps[0].det.noise > 0, `Rauschpegel im Export: ${rec.steps[0].det.noise}`);
    const ru = rec.calib.pose.ringUse;
    ok(Array.isArray(ru) && ru.length === 6 && ru.filter((q) => Array.isArray(q[4]) && q[4].length === 20).length >= 2, `Ringlage je Feld: ${JSON.stringify(ru && ru.map((q) => q.length))}`);
    // Bild vor dem Ziehen nur mit unklar, Abprallern oder Darts von Hand
    ok(rec.pull && rec.pull.image.size > 1000, 'mit unklar: Bild vor dem Ziehen');
    ok(!recPlain.pull && recBounced.pull && recManual.pull, `Bild vor dem Ziehen: ohne ${!!recPlain.pull}, Abpraller ${!!recBounced.pull}, von Hand ${!!recManual.pull}`);
    // Problemfall-Sammlung (Standard) nimmt seit v65 auch Aufnahmen mit Abprallern oder Darts von Hand
    eq(keep, { prob: false, bounced: true, manual: true, all: true, off: false }, 'welche Aufnahmen gesammelt werden');
    // ZIP: Dateien und info.json
    ok(names.some((n) => n.endsWith('/unklar-1.jpg')) && names.filter((n) => n.endsWith('/vor-entnahme.jpg')).length === 2, `Dateien: ${names.join(', ')}`);
    eq(rounds.length, 3, 'Aufnahmen im ZIP');
    const u = rounds[0].info.unclear;
    ok(u && u.length === 1 && u[0].fraction === 0.00432 && u[0].noise === 1.23 && u[0].image === 'unklar-1.jpg' && u[0].ms >= 0, `unclear: ${JSON.stringify(u)}`);
    ok(rounds[0].info.pull && rounds[0].info.pull.image === 'vor-entnahme.jpg' && !('unclear' in rounds[1].info) && !('pull' in rounds[1].info), `pull: ${JSON.stringify(rounds[0].info.pull)}`);
    // Abspieltest A: Pfeil 2 im Bild „unklar“ jetzt gefunden, Pfeile 1 und 3 wie damals; drei gefunden, Bild vor dem Ziehen nicht ausgewertet
    eq(res[0].rows.length, 2, 'gezählte Pfeile');
    ok(res[0].unclear.length === 1 && res[0].unclear[0].now.length === 1 && res[0].unclear[0].now[0].label === labels[1], `unklar jetzt: ${JSON.stringify(res[0].unclear)}`);
    eq(res[0].rows.map((x) => x.replay && x.replay.label), [labels[0], labels[2]], 'Pfeile 1 und 3 nachgespielt');
    ok(res[0].pull && res[0].pull.skipped, `A vor dem Ziehen: ${JSON.stringify(res[0].pull)}`);
    ok(res.every((x) => x.rows.every((y) => Number.isFinite(y.noise.live) && Number.isFinite(y.noise.replay))), `Rauschen damals/jetzt: ${JSON.stringify(res.map((x) => x.rows.map((y) => y.noise)))}`);
    ok(!res[1].pull && !res[1].unclear.length, 'B ohne neue Teile');
    // C: der beim Ziehen fehlende dritte Pfeil steckt im Bild vor dem Ziehen
    ok(res[2].pull && !res[2].pull.skipped && res[2].pull.now.map((e) => e.label).join() === labels[2], `C vor dem Ziehen: ${JSON.stringify(res[2].pull)}`);
    // Lage je Feld: Gerät (Rohbild) und Nachmessen am JPEG fast gleich
    ok(res[0].poseDiff && res[0].poseDiff.ringMean < 0.1 && res[0].poseDiff.ring < 0.5 && res[0].poseDiff.wire < 0.1, `Ringlage Gerät/jetzt: ${JSON.stringify(res[0].poseDiff)}`);
    ok(sum.unklar.bilder === 1 && sum.unklar.jetztPfeil === 1 && sum.vorEntnahme.aufnahmen === 2 && sum.vorEntnahme.ausgewertet === 1 && sum.vorEntnahme.pfeile === 1 && sum.rauschen && sum.rauschen.pfeile === 6 && sum.lage && sum.lage.aufnahmen === 3, `zusammen: ${JSON.stringify({ u: sum.unklar, v: sum.vorEntnahme, r: sum.rauschen, l: sum.lage })}`);
  });
  const { loopFps } = await import('../js/vision/camera.js');
  const { LOOP } = await import('../js/vision/config.js');
  const { versionOf } = await import('../js/state.js');
  test('Update: neueste gespeicherte Version aus den Caches des Service Workers (seit v77)', () => {
    eq(versionOf(['autodarts180-v76', 'autodarts180-modell-bf9cb7255603', 'autodarts180-ort-1.31.1']), 'v76', 'eine Version');
    eq(versionOf(['autodarts180-v100', 'autodarts180-v99']), 'v100', 'wartet ein Update, ist es die höhere');
    eq(versionOf(['autodarts180-modell-bf9cb7255603']), '', 'noch nichts gespeichert');
  });
  test('Kameratakt (seit v47): nach 2 s ohne Bewegung weniger Bilder, erste Bewegung sofort zurück, Pause langsam', () => {
    eq(loopFps({ ready: true, stable: 0 }), LOOP.fps, 'Bewegung');
    eq(loopFps({ ready: true, stable: LOOP.idleAfter - 1 }), LOOP.fps, 'kurz ruhig');
    eq(loopFps({ ready: true, stable: LOOP.idleAfter }), LOOP.idleFps, 'lange ruhig');
    eq(loopFps({ ready: true, stable: LOOP.sleepAfter - 1 }), LOOP.idleFps, 'noch nicht 2 min ruhig');
    eq(loopFps({ ready: true, stable: LOOP.sleepAfter }), LOOP.sleepFps, '2 min ruhig, niemand spielt (seit v75)');
    ok((LOOP.sleepAfter - LOOP.idleAfter) / LOOP.idleFps >= 110 && LOOP.cameraFps >= LOOP.fps, `Schlaftakt erst nach rund 2 min, Kamera liefert genug Bilder: ${JSON.stringify(LOOP)}`);
    eq(loopFps({ ready: false, stable: 500 }), LOOP.fps, 'Autofokus noch nicht fertig');
    eq(loopFps({ paused: true, stable: 0 }), LOOP.pausedFps, 'Pause');
    ok(LOOP.idleFps < LOOP.fps && LOOP.pausedFps <= LOOP.idleFps, 'Ruhe- und Pausetakt langsamer als normal');
    // ein Pfeil darf im Ruhetakt höchstens etwa 0,2 s später erscheinen; Ruhe erst nach mindestens 1 s
    ok(1 / LOOP.idleFps <= 0.21 && LOOP.idleAfter / LOOP.fps >= 1, `Takt: ${JSON.stringify(LOOP)}`);
  });
  test('Rückfrage: Knöpfe ohne Doppelte, Vorschlag zuerst; bei verdeckter Spitze ist das richtige Feld meist ein Knopf', () => {
    eq(choiceLabels('S20', [{ label: 'S20' }, { label: 'S1' }, { label: 'S5' }, { label: 'T20' }]).join(','), 'S20,S1,S5', 'Knöpfe');
    eq(choiceLabels('S20', [{ label: 'T20' }], 3).join(','), 'S20,T20', 'Knöpfe kurz');
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
    const wrong = [], inButtons = [];
    const offs = []; for (const ox of [-12, -8, -4, 0, 4, 8, 12]) for (const oy of [-8, -4, 4, 8, 12, 16, 20]) offs.push([ox, oy]);
    let n = 0;
    for (const [ax, ay] of [[-8, 118], [30, 60], [-60, -40], [70, 20], [-5, 30], [100, -60]]) for (const [ox, oy] of offs) {
      if (n >= 16) break;
      const { det, dart } = flow(), a = dart(ax, ay), b = dart(ax + ox, ay + oy);
      const q = cam.proj(b.x, b.y, 0), i = (Math.round(q.y) * w + Math.round(q.x)) * 4;
      const ia = d3.drawDarts(base, cam, [a]).data, iab = d3.drawDarts(base, cam, [a, b]).data, ib = d3.drawDarts(base, cam, [b]).data;
      const same = (x, y) => Math.abs(x[i] - y[i]) + Math.abs(x[i + 1] - y[i + 1]) + Math.abs(x[i + 2] - y[i + 2]) < 6;
      if (!same(ia, iab) || same(ib, base.data)) continue;
      let seed = 500;
      const go = (darts) => { const ev = []; for (let k = 0; k < 10; k++) ev.push(...det.process(d3.addNoiseFast(d3.drawDarts(base, cam, darts), 4, seed++))); return ev; };
      go([a]);
      const e = go([a, b]).find((x) => x.type === 'dart'), want = scoreAt(b.x, b.y).label;
      if (!e) continue;
      n++;
      if (e.conf >= 0.6 || e.hit.label === want) continue;
      const btn = choiceLabels(e.hit.label, det.alternatives(e));
      eq(btn[0], e.hit.label, 'Vorschlag nicht zuerst');
      wrong.push(`${want}: ${btn.join('/')}`);
      if (btn.includes(want)) inButtons.push(want);
    }
    stressLog.push('— Knöpfe bei verdeckter Spitze —', `${n} Fälle, Vorschlag falsch ${wrong.length}, richtiges Feld als Knopf ${inButtons.length}: ${wrong.join(' · ')}`);
    ok(n >= 3, `nur ${n} Fälle mit verdeckter Spitze erzeugt`);
    ok(inButtons.length * 2 >= wrong.length, `richtiges Feld nur ${inButtons.length}× von ${wrong.length} unter den Knöpfen: ${wrong.join(' · ')}`);
  });
  test('Nachwertung: offener Pfeil wird nach dem Ziehen des vorderen frei ausgewertet, die Entnahme kommt erst danach', () => {
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
    const bad = [];
    for (const [bx, by, ax, ay] of [[-10, 110, -14, 92], [40, 60, 30, 48], [-60, -40, -70, -52]]) {
      const { det, dart } = flow(), b = dart(bx, by), a = dart(ax, ay);
      let seed = 300;
      const frame = (darts, hand) => { const img = d3.addNoiseFast(darts.length ? d3.drawDarts(base, cam, darts) : base, 4, seed++); if (hand) for (let y = 400; y < 760; y++) for (let x = 120; x < 330; x++) { const i = (y * w + x) * 4; img.data[i] = 200; img.data[i + 1] = 150; img.data[i + 2] = 120; } return img; };
      const go = (darts, n = 10, hand = false) => { const ev = []; for (let k = 0; k < n; k++) ev.push(...det.process(frame(darts, hand && k % 2 === 0))); return ev; };
      const e1 = go([b]).filter((e) => e.type === 'dart'), e2 = go([b, a]).filter((e) => e.type === 'dart');
      if (e1.length !== 1 || e2.length !== 1) { bad.push(`(${bx}, ${by}): Pfeile nicht einzeln erkannt`); continue; }
      det.setOpen(e1[0].id, true); det.awaitTakeout();
      // vorderer (zuletzt geworfener) Pfeil wird gezogen, der hintere steckt noch
      const ev = [...go([b], 3, true), ...go([b], 14)];
      const rv = ev.filter((e) => e.type === 'reveal'), want = scoreAt(b.x, b.y).label;
      if (ev.some((e) => e.type === 'takeout')) bad.push(`(${bx}, ${by}): Entnahme gemeldet, obwohl der offene Pfeil steckt`);
      else if (rv.length !== 1 || rv[0].id !== e1[0].id) bad.push(`(${bx}, ${by}): keine Nachwertung (${ev.map((e) => e.type).join(',')})`);
      else if (rv[0].hit.label !== want) bad.push(`(${bx}, ${by}): nachgewertet ${rv[0].hit.label} statt ${want}`);
      // danach alles gezogen: Entnahme
      if (!go([], 3, true).concat(go([], 12)).some((e) => e.type === 'takeout')) bad.push(`(${bx}, ${by}): Entnahme danach nicht erkannt`);
    }
    ok(!bad.length, bad.join(' · '));
  });
  test('Start mit schon steckenden Pfeilen: Mit einem Bild der leeren Scheibe werden sie gleich gewertet, ohne Pfeile kein Phantom', () => {
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
    const rng = (() => { let s = 11; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
    // (nicht in einer Linie: Liegen mehrere neue Pfeile im Bild hintereinander, werden sie bisher oft zu einem zusammengefasst)
    const a = d3.randomDart(rng, 80, 20, { preset: 'user', up: 20 }), b = d3.randomDart(rng, -60, 90, { preset: 'user', up: 20 });
    let seed = 500;
    const empty = d3.addNoiseFast(base, 4, seed++), snap = { data: empty.data.slice(), w, h };
    const start = (darts) => { const det = new DartDetector(); det.setCalibration(cam.H, w, h); const img = d3.addNoiseFast(darts.length ? d3.drawDarts(base, cam, darts) : base, 4, seed++); det.rebase(img); return det; };
    // zwei Pfeile stecken schon
    let det = start([a, b]);
    ok(det.adoptEmpty(snap), 'Leerbild nicht übernommen');
    const evs = []; for (let k = 0; k < 10; k++) evs.push(...det.process(d3.addNoiseFast(d3.drawDarts(base, cam, [a, b]), 4, seed++)).filter((e) => e.type === 'dart'));
    eq(evs.map((e) => e.hit.label).sort().join('+'), [scoreAt(a.x, a.y).label, scoreAt(b.x, b.y).label].sort().join('+'));
    // leere Scheibe: nichts übernehmen, kein Phantom
    det = start([]);
    ok(!det.adoptEmpty(snap), 'Leerbild bei leerer Scheibe übernommen');
    const e2 = []; for (let k = 0; k < 10; k++) e2.push(...det.process(d3.addNoiseFast(base, 4, seed++)).filter((e) => e.type === 'dart'));
    eq(e2.length, 0, 'Phantom');
  });
  // Nur seitlich versetzte Paare: Liegt der zweite Pfeil im Bild genau auf der Achse des ersten, wird er bisher oft
  // nicht erkannt (bekannte Lücke, siehe STATUS.md)
  test('Zwei Pfeile auf einmal, seitlich versetzt und gleich gerichtet: beide gemeldet, mit Rückfrage', () => {
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
    const bad = [];
    for (const [x, y, ox, oy] of [[-15, 124, -10, 15], [-15, 124, 14, 8], [40, 60, -10, 15], [40, 60, 14, 8]]) {
      const { det, dart } = flow(), a = dart(x, y), b = { ...a, x: x + ox, y: y + oy };
      const evs = []; for (let k = 0; k < 10; k++) evs.push(...det.process(d3.addNoiseFast(d3.drawDarts(base, cam, [a, b]), 4, 700 + k)).filter((e) => e.type === 'dart'));
      const want = [scoreAt(a.x, a.y).label, scoreAt(b.x, b.y).label].sort().join('+'), got = evs.map((e) => e.hit.label).sort().join('+');
      if (evs.length !== 2 || evs.some((e) => e.conf >= 0.6) || got !== want) bad.push(`(${x}, ${y}) +${ox}/${oy}: ${evs.map((e) => `${e.hit.label} ${Math.round(e.conf * 100)} %`).join(', ') || 'nichts'} statt ${want}`);
    }
    ok(!bad.length, bad.join(' · '));
  });
  // In 6 von rund 420 echten Aufnahmen (v42–v59) steckten im ersten ausgewerteten Bild schon zwei neue Pfeile. Bis v62 ging der
  // zweite oft verloren, obwohl er ein eigener Fleck war: zu gedrungen (mit Flight 2,4–3,0 : 1 statt 3 : 1, yzqr4) oder nur das
  // Barrel, weil der Flight mit dem des ersten zusammenhängt (41koa)
  test('Zwei Pfeile auf einmal als getrennte Flecken: auch ein gedrungener und ein Barrel ohne eigenen Flight zählen (seit v63)', () => {
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h), bad = [], log = [];
    const mk = (x, y, dir) => ({ ...d3.randomDart(() => 0.5, x, y, { preset: 'user', up: 20 }), dir, spin: 0.6 });
    const run = (opts, ds) => { const det = new DartDetector(opts); det.setCalibration(cam.H, w, h); det.rebase(d3.addNoiseFast(base, 4, 1)); return det.evaluate(d3.addNoiseFast(d3.drawDarts(base, cam, ds), 4, 51).data).filter((e) => e.type === 'dart'); };
    const txt = (evs) => evs.map((e) => `${e.hit.label} ${Math.round(e.conf * 100)} %`).join(' + ') || 'nichts';
    for (const [art, A, B] of [
      ['gedrungen', [99, -9, [0.23, 0.39, 0.89]], [96, -59, [-0.12, 0.11, 0.99]]],
      ['gedrungen', [21, -80, [-0.19, 0.33, 0.92]], [-8, -122, [-0.01, 0.14, 0.99]]],
      ['gedrungen', [59, -62, [-0.23, 0.17, 0.96]], [74, -106, [-0.08, 0.2, 0.98]]],
      ['Barrel', [-20, 165, [0.02, 0.3, 0.95]], [-34, 114, [0.18, 0.25, 0.95]]],
      ['Barrel', [46, 137, [0.09, 0.1, 0.99]], [23, 104, [0.29, 0.16, 0.94]]],
    ]) {
      const ds = [mk(...A), mk(...B)], want = ds.map((d) => scoreAt(d.x, d.y).label).sort().join('+');
      const alt = run({ secondMinElong: 3, secondBarrelElong: 0 }, ds), neu = run({}, ds), got = neu.map((e) => e.hit.label).sort().join('+');
      log.push(`${art} ${want}: bis v62 ${txt(alt)}; neu ${txt(neu)}`);
      if (alt.length !== 1) bad.push(`Probe ${want}: bis v62 ${txt(alt)}`);
      if (got !== want || Math.min(...neu.map((e) => e.conf)) >= 0.6) bad.push(`${want}: ${txt(neu)}`);
      for (const d of ds) { const e = run({}, [d]); if (e.length !== 1) bad.push(`einzelner Pfeil ${scoreAt(d.x, d.y).label}: ${txt(e)}`); }
    }
    stressLog.push('— Zwei Pfeile auf einmal, getrennte Flecken —', ...log);
    // Rest des ersten Pfeils ist kein zweiter (echte Aufnahme v42, y2f0m: Flightkante und Splitter an der Spitze der T10)
    const det = new DartDetector(); det.setCalibration(cam.H, w, h);
    const mm = det.pxPerMm, o = { tipPx: { x: 200, y: 400 }, far: { x: 200 + 100 * mm, y: 400 } }, at = (al, pe) => det.tipWithin({ tipPx: { x: 200 + al * mm, y: 400 + pe * mm } }, o);
    if (!at(1, 1) || !at(50, 3) || !at(90, 14)) bad.push('Rest des ersten Pfeils nicht erkannt');
    if (at(0, 12) || at(50, 9) || at(-15, 0) || at(130, 0)) bad.push('eigener Pfeil neben dem ersten gilt als Rest');
    ok(!bad.length, bad.join(' · '));
  });
  // Echter Fall im Export v41 (ozy08): zwei Pfeile auf einmal, der zweite steckt weiter hinten und daneben, die Flights
  // berühren sich; bis v41 als ein Pfeil gezählt (sicher, der zweite fehlte). Die Lücke ist nicht geschlossen: In der
  // Simulation (106 solcher Paare) zählt v42 noch 29 sicher falsch (v41: 34), meist liegt der zweite fast auf der Achse.
  test('Zwei Pfeile auf einmal, der zweite steckt weiter hinten und daneben: beide gemeldet, mit Rückfrage (seit v42)', () => {
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
    // je Startpunkt zwölf Paare: zweite Spitze im Bild 10/25/40 px weiter hinten und ±9/±14 px seitlich, nie ganz parallel
    const pairsAt = (x, y, rs) => {
      const rng = (() => { let s = rs; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
      const a = d3.randomDart(rng, x, y, { preset: 'user', up: 20 });
      const p0 = cam.proj(x, y, 0), p1 = cam.proj(x + a.dir[0] * 100, y + a.dir[1] * 100, a.dir[2] * 100), L = Math.hypot(p1.x - p0.x, p1.y - p0.y), ux = (p1.x - p0.x) / L, uy = (p1.y - p0.y) / L;
      const out = {};
      for (const back of [10, 25, 40]) for (const side of [9, 14, -9, -14]) {
        let o = null;
        for (let ox = -35; ox <= 35; ox++) for (let oy = -15; oy <= 55; oy++) { const q = cam.proj(x + ox, y + oy, 0), dx = q.x - p0.x, dy = q.y - p0.y, sc = Math.abs(dx * ux + dy * uy - back) + Math.abs(dx * uy - dy * ux - side); if (!o || sc < o.sc) o = { ox, oy, sc }; }
        if (o.sc <= 3) out[`${back}/${side}`] = [a, { ...a, x: x + o.ox, y: y + o.oy, dir: d3.randomDart(rng, 0, 0, { preset: 'user', up: 20 }).dir }];
      }
      return out;
    };
    const bad = [];
    // Paare, bei denen v41 nur einen Pfeil meldete (dreimal davon sicher falsch)
    for (const [x, y, rs, tag] of [[0, 120, 9, '40/-9'], [40, 60, 10, '40/9'], [70, -80, 13, '10/-14'], [-30, 30, 15, '25/9'], [130, -20, 16, '25/14'], [130, -20, 16, '40/9']]) {
      const [a, b] = pairsAt(x, y, rs)[tag] || [];
      if (!a) { bad.push(`(${x}, ${y}) ${tag}: Paar nicht erzeugt`); continue; }
      const det = new DartDetector(); det.setCalibration(cam.H, w, h);
      let seed = 1;
      for (let k = 0; k < 10; k++) det.process(d3.addNoiseFast(base, 4, seed++));
      const evs = []; for (let k = 0; k < 10; k++) evs.push(...det.process(d3.addNoiseFast(d3.drawDarts(base, cam, [a, b]), 4, seed++)).filter((e) => e.type === 'dart'));
      const want = [scoreAt(a.x, a.y).label, scoreAt(b.x, b.y).label].sort().join('+'), got = evs.map((e) => e.hit.label).sort().join('+');
      if (evs.length !== 2 || evs.some((e) => e.conf >= 0.6) || got !== want) bad.push(`(${x}, ${y}) ${tag} px: ${evs.map((e) => `${e.hit.label} ${Math.round(e.conf * 100)} %`).join(', ') || 'nichts'} statt ${want}`);
    }
    ok(!bad.length, bad.join(' · '));
  });
  test('Abpraller: ein angestoßener steckender Pfeil zählt nie ohne Rückfrage, ein neuer Pfeil daneben gilt nicht als Abpraller', () => {
    for (const [ax, ay] of [[40, 60], [-60, -90]]) {
      const { det, run, dart } = flow(), a = dart(ax, ay);
      run([a]); eq(det.dartsOnBoard, 1);
      // angestoßen: Spitze bleibt stecken, der Pfeil kippt etwas zur Seite und nach oben
      const t = 0.05, d = a.dir, b = { ...a, dir: [d[0] * Math.cos(t) + d[2] * Math.sin(t), d[1] + 0.04, d[2] * Math.cos(t) - d[0] * Math.sin(t)] };
      const evs = []; const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
      for (let k = 0; k < 10; k++) evs.push(...det.process(d3.addNoiseFast(d3.drawDarts(base, cam, [b]), 4, 900 + k)).filter((e) => e.type === 'dart'));
      for (const e of evs) ok(e.conf < 0.6, `angestoßener Pfeil als ${e.hit.label} ${Math.round(e.conf * 100)} % fr ${e.axis.fresh?.toFixed(2)} rv ${e.axis.revealed?.toFixed(2)}/${e.axis.revealedN?.toFixed(2)} (${e.reasons})`);
    }
    const { det, run, dart } = flow(), a = dart(40, 60), c = dart(52, 66);
    run([a]);
    const evs = []; const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
    for (let k = 0; k < 10; k++) evs.push(...det.process(d3.addNoiseFast(d3.drawDarts(base, cam, [a, c]), 4, 950 + k)).filter((e) => e.type === 'dart'));
    eq(evs.length, 1, 'neuer Pfeil'); ok(!evs[0].hit.bounce, `neuer Pfeil als Abpraller (${evs[0].reasons})`);
  });
  // Export v69 (x4sl2): Ein Abpraller stößt den T20 an, die Spitze bleibt, der Flight steht danach flacher. Seine alte Stelle
  // sieht wieder leer aus („alle weg“), und hiddenLeft (v68) zählte ihn als neuen Dart. Seit v70: derselbe Pfeil, keine Entnahme
  test('Abpraller stößt den einzigen steckenden Pfeil an: kein zweiter Dart, keine Entnahme, der nächste Pfeil zählt (seit v70)', () => {
    const lbl = (evs) => evs.filter((e) => e.type === 'dart').map((e) => `${e.hit.label}${e.late ? ' spät' : ''}`).join(',') || 'keiner';
    const play = (opts, tilt, handFirst) => {
      const { det, run, hand, dart } = flow(opts), out = {};
      // erste Aufnahme mit Entnahme: danach ist das Leerbild geprüft (hiddenLeft greift erst dann)
      run([dart(-60, 20)]); det.awaitTakeout(); hand(); run([]);
      out.first = det.emptyVisits;
      const a = dart(8, 100), c = dart(20, 143), d = a.dir;
      // angestoßen: Spitze bleibt, der Pfeil kippt um tilt (rad) zur Seite und flacher
      const b = { ...a, dir: [d[0] * Math.cos(tilt) + d[2] * Math.sin(tilt), d[1] - 0.6 * tilt, d[2] * Math.cos(tilt) - d[0] * Math.sin(tilt)] };
      const cam = d3.sideCamera(-23, 540, 960, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, 540, 960);
      const ev = (darts) => { const e = []; for (let k = 0; k < 10; k++) e.push(...det.process(d3.addNoiseFast(d3.drawDarts(base, cam, darts), 4, 700 + k + darts.length * 20))); return e; };
      out.a = lbl(ev([a]));
      // Gegenprobe: Hand vor der Scheibe (Pfeil steckt noch) – dann kein Anstoß, sondern wie bis v69
      if (handFirst) for (let k = 0; k < 3; k++) { const img = d3.addNoiseFast(d3.drawDarts(base, cam, [a]), 4, 660 + k); for (let y = 600; y < 900; y++) for (let x = 40; x < 260; x++) { const i = (y * 540 + x) * 4; img.data[i] = 200; img.data[i + 1] = 150; img.data[i + 2] = 120; } det.process(img); }
      const kn = ev([b]);
      out.knock = lbl(kn); out.took = kn.some((e) => e.type === 'takeout');
      out.c = lbl(ev([b, c]));
      det.awaitTakeout(); hand();
      out.end = run([]).includes('takeout') || !det.awaitingTakeout;
      return out;
    };
    const s = (o) => `${o.a} | angestoßen: ${o.knock}${o.took ? ', Entnahme' : ''} | danach ${o.c} | Entnahme am Ende ${o.end ? 'ja' : 'nein'}`;
    const rows = [];
    for (const tilt of [0.25, 0.4]) {
      const p = play({ knockTipMm: 0 }, tilt), r = play({}, tilt);
      rows.push(`${tilt} rad: wie bis v69 ${s(p)}; neu ${s(r)}`);
      ok(p.first >= 1 && r.first >= 1, `erste Entnahme nicht erkannt (${p.first}/${r.first})`);
      ok(p.knock !== 'keiner' || p.took, `Probe wie bis v69 (${tilt} rad): angestoßener Pfeil zählt oder beendet die Aufnahme (${s(p)})`);
      ok(r.a === 'T20' && r.knock === 'keiner' && !r.took && r.c === 'S20' && r.end, `${tilt} rad: T20, nichts, S20, Entnahme am Ende (${s(r)})`);
    }
    const h0 = play({ knockTipMm: 0 }, 0.25, true), h1 = play({}, 0.25, true);
    rows.push(`mit Hand davor: wie bis v69 ${s(h0)}; neu ${s(h1)}`);
    ok(s(h0) === s(h1), `mit Hand vor der Scheibe wie bis v69 (${s(h0)} / ${s(h1)})`);
    visionLog.push(`Pfeil angestoßen (Spitze bleibt): ${rows.join(' · ')}`);
  });
  // Export v70 (uu8nm/3, im Abspieltest T8 statt Miss): Ein steckender Pfeil verdeckt die Mitte des neuen, Flight und Barrel
  // sind zwei Flecken. Die Lücke galt als Schatten, das Barrel blieb liegen, die Achse lag quer über dem Flight
  test('Barrel hinter einem steckenden Pfeil gehört zum Flight davor, ein Teil hinter einem Schatten nicht (seit v71)', () => {
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 });
    // Flight 24 × 22 px, 28 px Lücke (ganz „Schatten“), Barrel 4 × 40 px genau in Pfeilrichtung darunter
    const teil = (x0, y0, bw, bh) => { const px = []; for (let y = y0; y < y0 + bh; y++) for (let x = x0; x < x0 + bw; x++) px.push(y * w + x); return { px, bbox: { minX: x0, minY: y0, maxX: x0 + bw - 1, maxY: y0 + bh - 1 }, dark: false }; };
    const merged = (opts, hidden) => {
      const det = new DartDetector(opts); det.setCalibration(cam.H, w, h);
      const fl = teil(258, 400, 24, 22), ba = teil(268, 450, 4, 40);
      det.mask.fill(0); for (const c of [fl, ba]) for (const p of c.px) det.mask[p] = 1;
      det.shade = new Uint8Array(w * h); det.occ = new Uint8Array(w * h);
      // steckender Pfeil: Streifen quer durch die Lücke, `hidden` ihrer Höhe
      for (let y = 422; y < 450; y++) for (let x = 230; x < 310; x++) { const p = y * w + x; det.shade[p] = 1; if (y < 422 + 28 * hidden) det.occ[p] = 1; }
      det.dartsOnBoard = hidden ? 1 : 0;
      return det.mergeParts([fl, ba]).merged.length === 2;
    };
    ok(merged({}, 1), 'Barrel hinter dem steckenden Pfeil nicht angehängt');
    ok(!merged({ shadowOcc: 0 }, 1), 'Probe wie bis v70: Lücke gilt als Schatten');
    ok(!merged({}, 0), 'Schatten ohne steckenden Pfeil davor bleibt ein Schatten');
    ok(!merged({}, 0.15), 'Schatten, der einen steckenden Pfeil nur streift, bleibt ein Schatten');
  });
  // Export v74 (m9m8a, 7rrvg, a0d4v): Der dunkle Schaft vor der schwarzen Umrandung sah aus wie ein Schatten. Der Flight zählte als
  // eigener Pfeil („Miss“), das Barrel als zweiter
  test('Helles Barrel hinter einem dunklen Schaft gehört zum Flight, ein nur dunklerer Fleck nicht (seit v75)', () => {
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 });
    const teil = (x0, y0, bw, bh) => { const px = []; for (let y = y0; y < y0 + bh; y++) for (let x = x0; x < x0 + bw; x++) px.push(y * w + x); return { px, bbox: { minX: x0, minY: y0, maxX: x0 + bw - 1, maxY: y0 + bh - 1 }, dark: false }; };
    // Barrel: Anteil `share` der Bildpunkte um `up` Stufen heller als vorher, der Rest dunkler
    const merged = (opts, share, up) => {
      const det = new DartDetector(opts); det.setCalibration(cam.H, w, h);
      const fl = teil(258, 400, 24, 22), ba = teil(268, 450, 4, 40);
      det.mask.fill(0); for (const c of [fl, ba]) for (const p of c.px) det.mask[p] = 1;
      det.shade = new Uint8Array(w * h); det.occ = null; det.dartsOnBoard = 0;
      for (let y = 422; y < 450; y++) for (let x = 230; x < 310; x++) det.shade[y * w + x] = 1;
      det.refImg = new Uint8ClampedArray(w * h * 4).fill(70); det.cur = det.refImg.slice();
      ba.px.forEach((p, i) => { for (let k = 0; k < 3; k++) det.cur[p * 4 + k] = i < share * ba.px.length ? 70 + up : 40; });
      return det.mergeParts([fl, ba]).merged.length === 2;
    };
    ok(merged({}, 0.8, 90), 'silbernes Barrel gehört zum Flight');
    ok(merged({}, 0.25, 60), 'auch wenn nur ein Viertel aufhellt (gestreiftes Barrel)');
    ok(!merged({ shadowBright: 0 }, 0.8, 90), 'Probe wie bis v74: Lücke gilt als Schatten');
    ok(!merged({}, 0, 0), 'nur dunklerer Fleck: Ende des Schattens');
    ok(!merged({}, 1, 20), 'kaum hellerer Fleck (Rauschen, Licht): Ende des Schattens');
  });
  test('Pfeil in der Gruppe: Achse nicht quer zur gelernten Pfeilrichtung über den Flight (Reihe 5301, seit v71)', () => {
    const play = (opts) => { const m = new Map(); d3.simulate({ deg: -20, tilt: 0, visits: 3, seed: 5301, style: { ...d3.REAL_SCENARIOS[2][1], pull: 'sure' }, detectorOpts: opts, log: ({ v, k, t, ev }) => m.set(`${v}/${k}`, { want: scoreAt(t.x, t.y).label, got: ev.hit.label, conf: ev.conf }) }); return m; };
    const now = play({}), old = play({ shadowOcc: 0, lineDirDot: 0, axisDirDot: 0 }), txt = (e) => (e ? `${e.got} ${Math.round(e.conf * 100)} %` : 'nichts'), rows = [];
    for (const key of ['1/1', '1/2']) {
      const a = old.get(key), b = now.get(key); rows.push(`${(b || a).want}: wie bis v70 ${txt(a)}, jetzt ${txt(b)}`);
      ok(a && a.got !== a.want, `Probe wie bis v70 ${key}: falsches Feld (${txt(a)})`);
      ok(b && b.got === b.want, `${key}: ${txt(b)} statt ${(b || a).want}`);
    }
    const sure = [...now.values()].filter((e) => e.conf >= 0.6 && e.got !== e.want);
    ok(!sure.length, `falsch ohne Rückfrage: ${sure.map((e) => `${e.want} als ${txt(e)}`).join(', ')}`);
    visionLog.push(`Achse quer zum Pfeil (Gruppe): ${rows.join(' · ')}`);
  });
  // Echter Fall im Export v52 (q1xo4): Miss im Rand und D20 auf einmal, der D20 berührte mit dem Flight den ersten Pfeil
  // (Anteil an steckenden Pfeilen 0,13) und galt bis v54 als angestoßener alter Pfeil: verloren
  test('Zwei Pfeile auf einmal, einer im Rand neben der Scheibe, der andere berührt einen steckenden: der auf der Scheibe zählt (seit v55)', () => {
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
    const visit = (opts) => {
      const det = new DartDetector(opts); det.setCalibration(cam.H, w, h);
      const rng = (() => { let s = 7; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
      const dart = (x, y) => d3.randomDart(rng, x, y, { preset: 'user', up: 20 });
      const a = dart(0, 140), b = dart(-12, 130), m = dart(-60, 235);
      let seed = 1;
      const fr = (ds) => d3.addNoiseFast(ds.length ? d3.drawDarts(base, cam, ds) : base, 4, seed++);
      for (let k = 0; k < 10; k++) det.process(fr([]));
      for (let k = 0; k < 10; k++) det.process(fr([a]));
      const evs = []; for (let k = 0; k < 10; k++) evs.push(...det.process(fr([a, b, m])).filter((e) => e.type === 'dart'));
      return { evs, want: scoreAt(b.x, b.y).label, txt: evs.map((e) => `${e.hit.label} ${Math.round(e.conf * 100)} %`).join(', ') || 'nichts' };
    };
    const now = visit(), old = visit({ oldTouchOff: 0.08 });
    calLog.push(`Rand und Pfeil am steckenden: jetzt ${now.txt}, wie bis v54 ${old.txt} (Soll ${now.want} und Miss)`);
    const hit = now.evs.filter((e) => e.hit.label === now.want);
    ok(hit.length === 1 && hit[0].conf < 0.6, `${now.want} nicht (oder ohne Rückfrage) gefunden: ${now.txt}`);
    ok(now.evs.every((e) => e.hit.label === now.want || e.hit.label === 'Miss'), `Phantom: ${now.txt}`);
  });
  test('Spielablauf: Pfeil im Flug neben der Scheibe ist kein Treffer, der gesteckte danach schon', () => {
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h), det = new DartDetector();
    let seed = 1; det.setCalibration(cam.H, w, h);
    const frame = (darts, streak) => {
      const img = d3.addNoiseFast(darts.length ? d3.drawDarts(base, cam, darts) : base, 4, seed++);
      // verwischter Pfeil vor der Wand (rechts oben neben der Scheibe)
      const p = applyH(cam.H, 130, 190), x0 = p.x * w, y0 = p.y * h;
      if (streak) for (let t = 0; t < 90; t += 0.5) for (let o = -5; o <= 5; o += 0.5) { const x = Math.round(x0 + t * 0.7 - o * 0.7), y = Math.round(y0 - t * 0.7 - o * 0.7); if (x > 0 && y > 0 && x < w && y < h) { const i = (y * w + x) * 4; img.data[i] = 130; img.data[i + 1] = 110; img.data[i + 2] = 130; } }
      return img;
    };
    const rng = (() => { let s = 7; return () => (s = (s * 16807) % 2147483647) / 2147483647; })(), a = d3.randomDart(rng, 30, 60, { preset: 'user', up: 20 });
    for (let k = 0; k < 8; k++) det.process(frame([]));
    det.checkNow = true; // das Flugbild trifft genau auf eine Auswertung
    let evs = det.process(frame([], true)).map((e) => e.type);
    ok(!evs.includes('dart'), 'Pfeil im Flug gezählt');
    evs = []; for (let k = 0; k < 10; k++) evs.push(...det.process(frame([a])).map((e) => e.type));
    eq(evs.filter((e) => e === 'dart').length, 1, 'gesteckter Pfeil');
  });
  test('Spielablauf: Hand vor der Scheibe bei steckenden Pfeilen ist keine Entnahme, nach dem Ziehen sofort', () => {
    const { det, dart } = flow(), a = dart(40, 40), b = dart(-70, 60);
    const w = 540, h = 960, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h);
    let seed = 50;
    const frame = (darts, hx) => { const img = d3.addNoiseFast(darts.length ? d3.drawDarts(base, cam, darts) : base, 4, seed++); if (hx != null) for (let y = 380; y < 760; y++) for (let x = Math.max(0, hx); x < Math.min(w, hx + 170); x++) { const i = (y * w + x) * 4; img.data[i] = 200; img.data[i + 1] = 150; img.data[i + 2] = 120; } return img; };
    const go = (darts, hx) => det.process(frame(darts, hx)).map((e) => e.type);
    for (let k = 0; k < 10; k++) go([a]); for (let k = 0; k < 10; k++) go([a, b]);
    eq(det.dartsOnBoard, 2); det.awaitTakeout();
    for (let k = 0; k < 14; k++) ok(!go([a, b], 40 + k * 30).includes('takeout'), 'Entnahme gemeldet, obwohl Pfeile stecken');
    for (let k = 0; k < 6; k++) ok(!go([a], 150 + (k % 2) * 40).includes('takeout'), 'Entnahme gemeldet, obwohl ein Pfeil steckt');
    let n = 0, done = false; for (; n < 12 && !done; n++) done = go([], 260 + n * 30).includes('takeout');
    ok(done, 'Entnahme nicht erkannt, während die Hand zurückgeht'); eq(det.dartsOnBoard, 0);
    const evs = []; for (let k = 0; k < 12; k++) evs.push(...go([]));
    ok(!evs.includes('dart'), 'Phantom nach der Entnahme');
  });
  {
    const opt = { deg: -23, tilt: -8, w: 1440, h: 2560, visits: 2, seed: 3 };
    const on = d3.simulate({ ...opt, pullAll: true, style: { ...d3.REAL, fine: true } }), off = d3.simulate({ ...opt, pullAll: true, style: { ...d3.REAL, fine: true, fineOff: true } });
    const mid = (l) => l.slice().sort((a, b) => a - b)[l.length >> 1];
    stressLog.push('— Spitze im feinen Kamerabild —', `fein: ${on.auto}/${on.n} ohne Rückfrage richtig, Median ${mid(on.errs).toFixed(2)} mm · ohne feines Bild: ${off.auto}/${off.n}, Median ${mid(off.errs).toFixed(2)} mm`);
    test('Feines Kamerabild: Spitze mindestens so genau wie ohne, kein falscher Treffer ohne Rückfrage', () => {
      eq(on.wrongConfident, 0); eq(on.missed, off.missed); ok(mid(on.errs) <= mid(off.errs) + 0.05 && mid(on.errs) < 0.9, `Median ${mid(on.errs)} / ${mid(off.errs)}`);
    });
  }
  test('Drahtringe: verschobene Ringe werden im Leerbild gefunden und auf die Nennmaße umgerechnet', () => {
    const w = 700, h = 900, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), img = d3.realScene(cam, w, h);
    const Hp = (k) => { const M = cam.H; return [M[0] * w * k, M[1] * w * k, M[2] * w, M[3] * h * k, M[4] * h * k, M[5] * h, M[6] * k, M[7] * k, M[8]]; };
    for (const r of measureRings(img.data, w, h, Hp(1))) ok(Math.abs(r[1]) < 0.35, `Ring ${r[0]} ohne Verschiebung: ${r[1]}`);
    // Maßstab 1 % größer angenommen: Ringe erscheinen weiter innen
    const R = measureRings(img.data, w, h, Hp(1.01)), q = ringAdjust(R, 106.6, 0);
    ok(R.find((r) => r[0] === 107)[1] < -0.4 && R.find((r) => r[0] === 162)[1] < -0.8, R.map((r) => r.join('/')).join(' '));
    ok(q.x > 106.9, `umgerechnet ${q.x}`);
    ok(Math.abs(ringAdjust(null, 30, 40).x - 30) < 1e-9);
  });
  const LOOK = { spin: 0.6, tip: [92, 92, 97], barrel: [138, 141, 148], shaft: [30, 30, 34], flight: [28, 28, 34] };
  // Drähte zwischen den Feldern (seit v61): An den echten Exporten lagen sie je Kalibrierung bis 1,6 mm verschoben. Hier ist
  // die Kalibrierung absichtlich falsch: Scheibe 1,4 mm nach rechts, 0,5 mm nach oben, 0,6 mm je 100 mm verdreht.
  test('Drähte zwischen den Feldern: verschobene und verdrehte Kalibrierung wird am Leerbild gemessen, Pfeile am Draht zählen richtig (seit v61)', () => {
    const w = 700, h = 900, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h), rad = (d) => (d * Math.PI) / 180;
    const off = { dx: 1.4, dy: 0.5, rot: 0.6 }, g = -off.rot / 100; // mm je 100 mm im Uhrzeigersinn → Drehwinkel (gegen den Uhrzeigersinn)
    // H der falschen Kalibrierung: bildet den Nennpunkt dorthin ab, wo in Wahrheit p − Versatz liegt
    const M = cam.H, mul = (A, B) => [0, 1, 2].flatMap((i) => [0, 1, 2].map((j) => A[i * 3] * B[j] + A[i * 3 + 1] * B[3 + j] + A[i * 3 + 2] * B[6 + j]));
    const wrong = mul(M, [1, g, -off.dx, -g, 1, -off.dy, 0, 0, 1]);
    const px = (H) => (x, y) => { const p = applyH([H[0] * w, H[1] * w, H[2] * w, H[3] * h, H[4] * h, H[5] * h, H[6], H[7], H[8]], x, y); return { x: p.x - 0.5, y: p.y - 0.5 }; };
    const a = measureWires(base.data, w, h, px(M)), b = measureWires(base.data, w, h, px(wrong));
    const txt = (q) => (q ? `${q.dx.toFixed(2)} rechts, ${q.dy.toFixed(2)} hoch, ${q.rot.toFixed(2)} gedreht, Rest ${q.rms.toFixed(2)}, ${q.n} Stellen` : 'nichts');
    // Pfeile 1,2 mm neben dem Draht 20/1 auf der Seite der 1, 1,2 mm neben 5/20 auf der Seite der 20
    const near = (r, deg, mm) => { const t = rad(deg) + mm / r; return { ...LOOK, x: r * Math.sin(t), y: r * Math.cos(t), dir: [0.12, 0.25, 0.96] }; };
    const play = (opts) => [near(130, 9, 1.2), near(130, -9, 1.2), near(75, 9, -1.2)].map((q) => {
      const det = new DartDetector(opts); det.setCalibration(wrong, w, h); let seed = 40, out = 'keiner';
      for (let k = 0; k < 4; k++) det.process(d3.addNoiseFast(base, 4, seed++));
      for (let k = 0; k < 10; k++) for (const e of det.process(d3.addNoiseFast(d3.drawDarts(base, cam, [q]), 4, seed++))) if (e.type === 'dart') out = e.hit.label;
      return out;
    }).join(' ');
    const alt = play({ wireFit: 0 }), neu = play({});
    stressLog.push('— Drähte zwischen den Feldern —', `richtige Kalibrierung: ${txt(a)}; falsche: ${txt(b)}; Soll S1 S20 S20: bis v60 ${alt}, neu ${neu}`);
    ok(a && Math.hypot(a.dx, a.dy) < 0.25 && Math.abs(a.rot) < 0.2, `richtige Kalibrierung: ${txt(a)}`);
    ok(b && Math.abs(b.dx - off.dx) < 0.3 && Math.abs(b.dy - off.dy) < 0.3 && Math.abs(b.rot - off.rot) < 0.25, `falsche Kalibrierung: ${txt(b)}`);
    ok(alt !== 'S1 S20 S20', `Probe wie bis v60: ${alt}`);
    eq(neu, 'S1 S20 S20');
    // ohne klares Bild keine Messung, ohne Messung keine Verschiebung; im Bull läuft sie aus
    eq(measureWires(new Uint8ClampedArray(w * h * 4).fill(90), w, h, px(M)), null);
    ok(wireAdjust(null, 30, 40).x === 30 && Math.hypot(wireAdjust(b, 1, 1).x - 1, wireAdjust(b, 1, 1).y - 1) < 0.2);
  });
  // Ringdrähte je Feld (seit v62): gleiche falsche Kalibrierung; nach rechts und links liegen die Ringe damit 1,4 mm daneben
  test('Ringdrähte von Triple und Doppel: Lage je Feld an der Farbkante gemessen, Pfeile am Ring zählen richtig (seit v62)', () => {
    const w = 700, h = 900, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), base = d3.realScene(cam, w, h), rad = (d) => (d * Math.PI) / 180, off = { dx: 1.4, dy: 0.5 };
    const M = cam.H, mul = (A, B) => [0, 1, 2].flatMap((i) => [0, 1, 2].map((j) => A[i * 3] * B[j] + A[i * 3 + 1] * B[3 + j] + A[i * 3 + 2] * B[6 + j]));
    const wrong = mul(M, [1, 0, -off.dx, 0, 1, -off.dy, 0, 0, 1]);
    const px = (H) => (x, y) => { const p = applyH([H[0] * w, H[1] * w, H[2] * w, H[3] * h, H[4] * h, H[5] * h, H[6], H[7], H[8]], x, y); return { x: p.x - 0.5, y: p.y - 0.5 }; };
    // Ein Feld für sich verschoben: Im Feld der 20 liegt der innere Doppeldraht 0,8 mm weiter innen
    const bent = (x, y) => { const r = Math.hypot(x, y), q = r > 150 && r < 168 && Math.abs(Math.atan2(x, y)) < rad(9) ? (r + 0.8) / r : 1; return px(M)(x * q, y * q); };
    const a = measureRingEdges(base.data, w, h, px(M)), b = measureRingEdges(base.data, w, h, px(wrong)), c = measureRingEdges(base.data, w, h, bent);
    const txt = (l) => l.map((q) => (q ? `${q[0]}: ${q[1].toFixed(2)} ${q[2].toFixed(2)} ${q[3].toFixed(2)} (je Feld bis ${Math.max(...q[4].map(Math.abs)).toFixed(2)})` : 'nichts')).join(', ');
    // Pfeile: T6 1,1 mm innerhalb des äußeren Drahts, D11 1,1 mm außerhalb des inneren, S6 1,1 mm vor dem Doppel
    const at = (r, deg) => ({ ...LOOK, x: r * Math.sin(rad(deg)), y: r * Math.cos(rad(deg)), dir: [0.12, 0.25, 0.96] });
    const play = (opts) => [at(105.9, 90), at(163.1, 270), at(160.9, 93)].map((q) => {
      const det = new DartDetector(opts); det.setCalibration(wrong, w, h); let seed = 60, out = 'keiner';
      for (let k = 0; k < 4; k++) det.process(d3.addNoiseFast(base, 4, seed++));
      for (let k = 0; k < 10; k++) for (const e of det.process(d3.addNoiseFast(d3.drawDarts(base, cam, [q]), 4, seed++))) if (e.type === 'dart') out = e.hit.label;
      return out;
    }).join(' ');
    const alt = play({ ringFit: 0 }), neu = play({});
    stressLog.push('— Ringdrähte je Feld —', `richtige Kalibrierung: ${txt(a)}`, `falsche (1,4 rechts, 0,5 hoch): ${txt(b)}`, `innerer Doppeldraht der 20 um 0,8 mm nach innen: ${c[2] ? c[2][4][0].toFixed(2) : 'nichts'}; Soll T6 D11 S6: bis v61 ${alt}, neu ${neu}`);
    for (const q of a) ok(q && Math.abs(q[1]) < 0.4 && Math.hypot(q[2], q[3]) < 0.25 && Math.max(...q[4].map(Math.abs)) < 0.45, `richtige Kalibrierung: ${txt(a)}`);
    for (const q of b) ok(q && Math.abs(q[2] - off.dx) < 0.3 && Math.abs(q[3] - off.dy) < 0.3, `falsche Kalibrierung: ${txt(b)}`);
    ok(c[2] && Math.abs(c[2][4][0] - a[2][4][0] + 0.76) < 0.25, `ein Feld verschoben: ${c[2] && c[2][4][0]}`);
    ok(alt !== 'T6 D11 S6', `Probe wie bis v61: ${alt}`);
    eq(neu, 'T6 D11 S6');
    // ohne Farbe keine Messung; die Abweichung gilt nur im eigenen Feld
    eq(measureRingEdges(new Uint8ClampedArray(w * h * 4).fill(90), w, h, px(M)).join(), ',,,');
    const R20 = [[6.35, 0, 0, 0], [15.9, 0, 0, 0], [99, 0, 0, 0], [107, 0, 0, 0], [162, 0, 0, 0, [-1, ...new Array(19).fill(0)]], [170, 0, 0, 0]];
    ok(scoreAt(0, 161.5).label === 'S20' && Math.abs(ringAdjust(R20, 0, 161.5).y - 162.44) < 0.1 && Math.abs(ringAdjust(R20, 161.5, 0).x - 161.5) < 1e-9);
  });
  test('Draht zwischen Pfeil und gemeldeter Spitze: frei → Pfeil steckt davor, verdeckt → dahinter (seit v61)', () => {
    const w = 540, h = 960, k = 2, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), cf = d3.sideCamera(-23, w * k, h * k, { fill: 0.8, tilt: -8 }), base = d3.realScene(cf, w * k, h * k), rad = (d) => (d * Math.PI) / 180;
    const fine = (img) => { const c = new OffscreenCanvas(w * k, h * k); c.getContext('2d').putImageData(img, 0, 0); return { canvas: c, w: w * k, h: h * k }; };
    const coarse = (img) => { const c = new OffscreenCanvas(w, h), x = c.getContext('2d'); x.drawImage(fine(img).canvas, 0, 0, w, h); return x.getImageData(0, 0, w, h); };
    const near = (r, deg, mm) => { const t = rad(deg) + mm / r; return { x: r * Math.sin(t), y: r * Math.cos(t) }; };
    const look = (tipMm, saidMm, opts = {}, shift = 0) => { // echte Spitze und gemeldete Spitze, mm neben dem Draht 20/1 (+ = Seite der 1)
      const d = { ...near(130, 9, tipMm), dir: [0.45, 0.2, 0.87], ...LOOK };
      const before = d3.addNoiseFast(base, 4, 11), after = d3.addNoiseFast(d3.drawDarts(base, cf, [d]), 4, 12);
      const det = new DartDetector(opts); det.setCalibration(cam.H, w, h); det.process(coarse(before));
      det.refImg = coarse(before).data; det.refFine = fine(before); det.curFine = fine(after); det.pair = null;
      const p = applyH(det.Hpx, d.x, d.y), L = 40, f = applyH(det.Hpx, d.x + 0.45 * L, d.y + 0.2 * L), un = Math.hypot(f.x - p.x, f.y - p.y);
      // gemeldete Spitze: auf der Pfeilachse weiter, bis sie saidMm neben dem Draht liegt
      let tipPx = { x: p.x - 0.5, y: p.y - 0.5 }; const side = (b) => (Math.atan2(b.x, b.y) - rad(9)) * Math.hypot(b.x, b.y);
      for (let i = 0; i < 400 && side(det.boardAt(tipPx)) > saidMm; i++) tipPx = { x: tipPx.x - ((f.x - p.x) / un) * 0.1, y: tipPx.y - ((f.y - p.y) / un) * 0.1 };
      const b = det.boardAt(tipPx), ev = { tipPx, far: { x: tipPx.x + ((f.x - p.x) / un) * 90, y: tipPx.y + ((f.y - p.y) / un) * 90 }, board: b, hit: scoreAt(b.x, b.y), conf: 0.7, reasons: [] };
      const said = ev.hit.label; det.wireFree(ev);
      return { said, now: ev.hit.label, change: ev.wire ? Math.round(ev.wire.change) : null, lim: ev.wire ? Math.round(ev.wire.lim) : null };
    };
    // 1,8 mm: Der Stift ist hier rund 2 mm dick; ab 1,2 mm berührt er den Draht im Bild, dann greift die Regel bewusst nicht
    const davor = look(1.8, -1), dahinter = look(-1.6, -1.6), aus = look(1.8, -1, { wireFreeShare: 0 }), selbe = look(1.8, 1);
    const t = (o) => `${o.said} → ${o.now}${o.change !== null ? ` (Draht ${o.change} Stufen, Grenze ${o.lim})` : ''}`;
    stressLog.push('— Draht vor der Spitze frei —', `Pfeil davor: ${t(davor)}; dahinter: ${t(dahinter)}; aus: ${t(aus)}; gemeldete Spitze auf derselben Seite: ${t(selbe)}`);
    eq([davor.said, davor.now], ['S20', 'S1'], 'Pfeil steckt vor dem Draht'); eq([dahinter.said, dahinter.now], ['S20', 'S20'], 'Pfeil steckt hinter dem Draht');
    ok(davor.change < 0.6 * davor.lim && dahinter.change > 1.5 * dahinter.lim, `Abstand zur Grenze: ${t(davor)}; ${t(dahinter)}`);
    eq(aus.now, 'S20', 'ausgeschaltet'); eq([selbe.said, selbe.now, selbe.change], ['S1', 'S1', null], 'kein Draht dazwischen');
  });
  test('Pfeilerkennung: „Kein Pfeil“ vergisst die Meldung vollständig', () => {
    const det = new DartDetector();
    const { img, H } = scene.renderScene({ w: 320, h: 400, pts: cal.pointsFromH(stress.sideViewH(20, 320, 400)), light: 0.9, noise: 0, seed: 5 });
    det.setCalibration(H, img.width, img.height); det.process(img);
    det.dartsOnBoard = 1; det.segs.push({ tip: { x: 10, y: 10 }, far: { x: 30, y: 30 } }); det.dartPx.push([5000, 5001]); det.dartMem.push({ px: [5000, 5001], conf: 0.1 }); det.regions.push({}); det.markOcc([5000, 5001]);
    det.forget({ tipPx: { x: 10, y: 10 } });
    eq(det.dartsOnBoard, 0); eq(det.segs.length + det.dartPx.length + det.dartMem.length + det.regions.length, 0); eq(det.occ[5000], 0);
  });
}

// ---------- Eigenes Spitzenmodell (seit v39) ----------
{
  const { loadTipNet, tipFromLogits } = await import('../js/vision/tipnet.js');
  const { TIP_MODEL } = await import('../js/vision/config.js');
  const d3 = await import('./darts3d.js');
  const exact = await (async () => {
    const net = await loadTipNet(`../${TIP_MODEL.url}`);
    const buf = new Uint8Array(await (await fetch(`ki/${TIP_MODEL.name}.test.bin`)).arrayBuffer());
    const [, H, W] = net.meta.eingang, len = H * W + 1, size = 6 * H * W, n = net.meta.test.anzahl;
    const want = new Float32Array(buf.slice(net.meta.test.eingabeBytes).buffer);
    let maxDiff = 0, same = 0;
    for (let k = 0; k < n; k++) {
      const o = net.run(buf, k * size);
      for (let p = 0; p < len; p++) maxDiff = Math.max(maxDiff, Math.abs(o[p] - want[k * len + p]));
      const a = tipFromLogits(o, H, W), b = tipFromLogits(want.subarray(k * len, (k + 1) * len), H, W);
      if (Math.hypot(a.i - b.i, a.j - b.j) < 0.05) same++;
    }
    return { net, maxDiff, same, n };
  })().catch((e) => ({ err: e.message }));
  test('Spitzenmodell: eigener JS-Rechenkern rechnet wie PyTorch (simulierte Testvektoren)', () => {
    ok(!exact.err, exact.err);
    ok(exact.maxDiff < 1e-3, `größte Abweichung ${exact.maxDiff}`);
    eq(exact.same, exact.n, 'gleiche Spitze');
  });
  // Im Spiel: mit feinem Kamerabild rechnet das Modell für jeden neuen Pfeil mit, ohne grobe Fehler zu erzeugen
  const runs = exact.net ? [[-23, -8], [25, -5]].map(([deg, tilt]) => {
    const seen = { n: 0, model: 0, wrong: [] };
    d3.simulate({ deg, tilt, w: 1440, h: 2560, visits: 1, seed: 77, style: { ...d3.REAL, fine: true }, detectorOpts: { tipNet: exact.net }, log: ({ t, ev, e }) => {
      seen.n++; if (ev.model) seen.model++;
      if (ev.conf >= 0.6 && ev.hit.label !== scoreAt(t.x, t.y).label && e > 5) seen.wrong.push(`${scoreAt(t.x, t.y).label} als ${ev.hit.label} (${e.toFixed(0)} mm)`);
    } });
    return seen;
  }) : [];
  stressLog.push('— Spitzenmodell im Spiel —', ...runs.map((s, k) => `Kamera ${k + 1}: ${s.n} Pfeile, Modell gerechnet ${s.model}, grobe Fehler ${s.wrong.length}`));
  test('Spitzenmodell im Spiel (feines Bild): rechnet bei den neuen Pfeilen mit, kein grober Fehler ohne Rückfrage', () => {
    ok(runs.length, 'Modell nicht geladen');
    for (const s of runs) { ok(s.model >= s.n - 1, `Modell nur bei ${s.model} von ${s.n} Pfeilen`); ok(!s.wrong.length, s.wrong.join(', ')); }
  });
  // Zweiter Durchlauf (seit v58): An echten Bildern wandert die Antwort des Modells mit dem Startpunkt mit (Exporte v48–v57:
  // im Median ein Drittel der Verschiebung). Ersatzmodell mit diesem Verhalten (Anteil g = 0,4): findet eine helle Marke im
  // Streifen, antwortet aber zu g beim Startpunkt. Echte Spitze 1 mm im S20 neben dem Draht 20/1, Erkennung 2,5 mm im S1.
  const { DECISION } = await import('../js/vision/config.js');
  const { TIP_CROP } = await import('../js/vision/tipcrop.js');
  test('Spitzenmodell: zweiter Durchlauf an der gefundenen Spitze, Antwort hängt weniger vom Startpunkt ab (seit v58)', () => {
    const w = 540, h = 960, k = 2, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), C = TIP_CROP, g = 0.4;
    const i0 = C.behindMm / C.cellMm - 0.5, j0 = C.across / 2 - 0.5, rad = (d) => (d * Math.PI) / 180;
    const at = (r, deg) => ({ x: r * Math.cos(rad(deg)), y: r * Math.sin(rad(deg)) });
    const T = at(130, 81 + (Math.asin(1 / 130) * 180) / Math.PI), I = at(130, 81 - (Math.asin(2.5 / 130) * 180) / Math.PI);
    let calls = 0, jump = 0;
    const stub = { run(strip) {
      calls++;
      const L = C.along, A = C.across;
      let mx = 0; for (let q = 0; q < L * A; q++) mx = Math.max(mx, strip[q]);
      let s = 0, si = 0, sj = 0;
      if (mx > 100) for (let j = 0; j < A; j++) for (let i = 0; i < L; i++) { const v = strip[j * L + i] - 0.5 * mx; if (v > 0) { s += v; si += v * i; sj += v * j; } }
      let x = s ? si / s + g * (i0 - si / s) : i0;
      const y = s ? sj / s + g * (j0 - sj / s) : j0;
      if (calls === 2) x += jump;
      const out = new Float32Array(L * A + 1).fill(-60), xi = Math.floor(x), yj = Math.floor(y), fx = x - xi, fy = y - yj;
      for (const [di, dj, wt] of [[0, 0, (1 - fx) * (1 - fy)], [1, 0, fx * (1 - fy)], [0, 1, (1 - fx) * fy], [1, 1, fx * fy]]) if (wt > 1e-6) out[(yj + dj) * L + xi + di] = Math.log(wt);
      return out;
    } };
    const once = (repeatMm, jumpMm = 0) => {
      const det = new DartDetector({ tipNet: stub });
      det.setCalibration(cam.H, w, h);
      const fine = (mark) => {
        const c = new OffscreenCanvas(w * k, h * k), x = c.getContext('2d');
        x.fillStyle = 'rgb(60,60,60)'; x.fillRect(0, 0, w * k, h * k);
        if (mark) { const p = applyH(det.Hpx, mark.x, mark.y); x.fillStyle = '#fff'; x.beginPath(); x.arc(p.x * k, p.y * k, 2, 0, 7); x.fill(); }
        return { canvas: c, w: w * k, h: h * k };
      };
      det.curFine = fine(T); det.refFine = fine(null); det.pair = null;
      const ip = applyH(det.Hpx, I.x, I.y), tipPx = { x: ip.x - 0.5, y: ip.y - 0.5 };
      const ev = { tipPx, far: { x: tipPx.x - 40, y: tipPx.y - 90 }, board: det.boardAt(tipPx), hit: scoreAt(I.x, I.y), conf: 0.9, reasons: [] };
      const keep = DECISION.tipRepeatMm;
      DECISION.tipRepeatMm = repeatMm; calls = 0; jump = jumpMm / C.cellMm;
      try { det.tipNetCheck(ev); } finally { DECISION.tipRepeatMm = keep; }
      const b = ev.model && ev.model.board;
      return { label: ev.hit.label, model: ev.model && ev.model.label, err: b ? Math.hypot(b.x - T.x, b.y - T.y) : null, calls, runs: ev.model && ev.model.runs };
    };
    const eins = once(0), zwei = once(DECISION.tipRepeatMm), weit = once(DECISION.tipRepeatMm, 10);
    stressLog.push('— Spitzenmodell, zweiter Durchlauf —', `ein Durchlauf: Modell ${eins.model}, ${eins.err?.toFixed(2)} mm neben der Spitze, gezählt ${eins.label}; zwei: ${zwei.model}, ${zwei.err?.toFixed(2)} mm, gezählt ${zwei.label}; zweiter 10 mm weit: ${weit.model}, gezählt ${weit.label}`);
    eq(scoreAt(T.x, T.y).label, 'S20', 'Aufbau: Spitze'); eq(scoreAt(I.x, I.y).label, 'S1', 'Aufbau: Erkennung');
    eq([eins.calls, eins.label], [1, 'S1'], 'ein Durchlauf (wie bis v57)');
    ok(eins.err > 1 && eins.err < 1.8, `ein Durchlauf ${eins.err} mm neben der Spitze`);
    eq([zwei.calls, zwei.runs, zwei.label], [2, 2, 'S20'], 'zwei Durchläufe');
    ok(zwei.err < 0.6 * eins.err, `zwei Durchläufe ${zwei.err} mm neben der Spitze (einer ${eins.err})`);
    // springt der zweite weit weg, gilt der erste
    eq([weit.calls, weit.model, weit.label], [2, 'S1', 'S1'], 'zweiter Durchlauf 10 mm weit');
  });
  // Spitzenmodell ohne feine Spitze (seit v64): Hat das feine Bild die Spitze weder übernommen noch bestätigt, genügt dem
  // Modell tipMassLoose (0,5) statt 0,8. Echter Fall 985ch/3 (Export v63): Die schwache Spitze riss im Bildrauschen ab,
  // grobe Spitze im T20, feines Bild verworfen, Modell S20 mit 0,67 → gezählt T20. Ersatzmodell: antwortet an einer hellen
  // Marke (echte Spitze 12 mm weiter im S20) mit Sicherheit m, den Rest verteilt es weit daneben.
  test('Spitzenmodell: ohne feine Spitze genügt ihm weniger Sicherheit (seit v64)', () => {
    const w = 540, h = 960, k = 2, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), C = TIP_CROP;
    const T = { x: 0, y: 115 }, I = { x: 0, y: 103 };
    let m = 0.6;
    const stub = { run(strip) {
      const L = C.along, A = C.across, out = new Float32Array(L * A + 1).fill(-60);
      let best = 0;
      for (let q = 1; q < L * A; q++) if (strip[q] > strip[best]) best = q;
      out[best] = Math.log(m);
      for (let d = 0; d < 10; d++) out[2 * L + 4 + 12 * d] = Math.log((1 - m) / 10);
      return out;
    } };
    const once = (mass, opts, axis) => {
      m = mass;
      const det = new DartDetector({ tipNet: stub, ...opts });
      det.setCalibration(cam.H, w, h);
      const fine = (mark) => {
        const c = new OffscreenCanvas(w * k, h * k), x = c.getContext('2d');
        x.fillStyle = 'rgb(60,60,60)'; x.fillRect(0, 0, w * k, h * k);
        if (mark) { const p = applyH(det.Hpx, mark.x, mark.y); x.fillStyle = '#fff'; x.beginPath(); x.arc(p.x * k, p.y * k, 2, 0, 7); x.fill(); }
        return { canvas: c, w: w * k, h: h * k };
      };
      det.curFine = fine(T); det.refFine = fine(null); det.pair = null;
      const ip = applyH(det.Hpx, I.x, I.y), tp = applyH(det.Hpx, T.x, T.y), n = Math.hypot(tp.x - ip.x, tp.y - ip.y);
      const tipPx = { x: ip.x - 0.5, y: ip.y - 0.5 }, far = { x: tipPx.x - (60 * (tp.x - ip.x)) / n, y: tipPx.y - (60 * (tp.y - ip.y)) / n };
      const ev = { tipPx, far, board: det.boardAt(tipPx), hit: scoreAt(I.x, I.y), conf: 0.9, reasons: [], axis };
      det.tipNetCheck(ev);
      return `${ev.hit.label}${ev.model && ev.model.loose ? ' lose' : ''}${ev.conf > 0.5 ? ' sicher' : ''}`;
    };
    const r = { neu: once(0.6, {}, {}), alt: once(0.6, { tipMassLoose: 0 }, {}), fein: once(0.6, {}, { fineUsed: true }), bestaetigt: once(0.6, {}, { fineConfirm: true }), schwach: once(0.45, {}, {}), stark: once(0.9, {}, { fineUsed: true }) };
    stressLog.push('— Spitzenmodell ohne feine Spitze —', Object.entries(r).map(([a, b]) => `${a}: ${b}`).join(', '));
    eq([scoreAt(T.x, T.y).label, scoreAt(I.x, I.y).label], ['S20', 'T20'], 'Aufbau: Spitze im S20, Erkennung im T20');
    eq(r.neu, 'S20 lose', 'Modell mit 0,6, feines Bild ohne Ergebnis: zählt das Feld des Modells, unsicher');
    eq(r.alt, 'T20 sicher', 'wie bis v63 (tipMassLoose 0): erst ab 0,8');
    eq([r.fein, r.bestaetigt], ['T20 sicher', 'T20 sicher'], 'feines Bild hat die Spitze übernommen oder bestätigt: weiter erst ab 0,8');
    eq(r.schwach, 'T20 sicher', 'Modell mit 0,45: zählt nicht');
    eq(r.stark, 'S20', 'Modell mit 0,9 zählt wie bisher immer');
  });
  // Ende des Barrels statt der Spitze (seit v76): Echte Fälle gts1b/3 (Export v68), 0nv9m/3 und ed64d/2 (v75): Die Erkennung
  // hatte mit 85–100 % recht, das Modell meldete das Ende des Barrels. Ersatzmodell: antwortet immer d mm hinter der erkannten
  // Spitze. Pfeil im feinen Bild: Barrel (Breite b) bis dorthin, davor ein Stift (Breite s; 0 = nicht zu sehen).
  const modellDahinter = ({ b, s, d = 12, y = 115, newDart = false, conf = 0.95 }, opts = {}) => {
    const w = 540, h = 960, k = 2, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), C = TIP_CROP, L = C.along, i0 = C.behindMm / C.cellMm - 0.5, j0 = C.across / 2 - 0.5;
    let calls = 0;
    const stub = { run() { const out = new Float32Array(L * C.across + 1).fill(-60); out[Math.round(j0) * L + Math.round(calls++ ? i0 : i0 - d / C.cellMm)] = Math.log(0.99); return out; } };
    const det = new DartDetector({ tipNet: stub, ...opts });
    det.setCalibration(cam.H, w, h);
    const fine = (mit) => {
      const c = new OffscreenCanvas(w * k, h * k), x = c.getContext('2d');
      x.fillStyle = 'rgb(200,200,195)'; x.fillRect(0, 0, w * k, h * k);
      const rect = (y0, y1, br) => { x.fillStyle = 'rgb(60,60,64)'; x.beginPath(); for (const [px, py] of [[-br / 2, y0], [br / 2, y0], [br / 2, y1], [-br / 2, y1]]) { const p = applyH(det.Hpx, px, py); x.lineTo(p.x * k, p.y * k); } x.fill(); };
      if (mit) { rect(y - d - 50, y - d, b); if (s) rect(y - d, y, s); }
      return { canvas: c, w: w * k, h: h * k };
    };
    det.curFine = fine(true); det.refFine = fine(false); det.pair = null;
    const a = applyH(det.Hpx, 0, y), z = applyH(det.Hpx, 0, y - 60), tipPx = { x: a.x - 0.5, y: a.y - 0.5 };
    const ev = { tipPx, far: { x: z.x - 0.5, y: z.y - 0.5 }, board: det.boardAt(tipPx), hit: scoreAt(0, y), conf, reasons: [], axis: { fineConfirm: true } };
    det.tipNetCheck(ev, { newDart });
    return `${ev.hit.label} ${Math.round(ev.conf * 100)}${ev.model.barrel ? ' barrel' : ''}${ev.model.pin ? ' stift' : ''}${ev.model.back ? ' weit' : ''}${(ev.extraAlt || []).length ? ' Knopf ' + ev.extraAlt[0] : ''}`;
  };
  test('Spitzenmodell: meldet es das Ende des Barrels, zählt die Erkennung (seit v76)', () => {
    const F = { 'Barrel und Stift': { b: 7, s: 2.2 }, 'Barrel, Stift nicht zu sehen': { b: 7, s: 0 }, 'schmales Ende, davor der Stift': { b: 4, s: 2 }, 'Spitze liegt wirklich dort': { b: 2.4, s: 0 }, 'Stift geht dort nur weiter': { b: 2.2, s: 2.2 }, 'nur 4 mm dahinter': { b: 7, s: 0, d: 4, y: 110 } };
    const neu = Object.values(F).map((f) => modellDahinter(f)), alt = Object.values(F).map((f) => modellDahinter(f, { barrelTipMm: 0 }));
    stressLog.push('— Spitzenmodell am Ende des Barrels —', Object.keys(F).map((n, i) => `${n}: bis v75 ${alt[i]}, neu ${neu[i]}`).join('; '));
    eq([scoreAt(0, 115).label, scoreAt(0, 103).label, scoreAt(0, 110).label, scoreAt(0, 106).label], ['S20', 'T20', 'S20', 'T20'], 'Aufbau');
    ok(alt.every((r) => r.startsWith('T20 ')), `Probe: bis v75 zählte immer das Modell (${alt.join(' | ')})`);
    eq(neu.slice(0, 3), Array(3).fill('S20 95 barrel Knopf T20'), 'Ende des Barrels: die Erkennung zählt, das Feld des Modells ist ein Knopf');
    eq(neu.slice(3), alt.slice(3), 'Spitze liegt wirklich dort bzw. nah an der erkannten: das Modell zählt wie bisher');
  });
  // Punkt weit hinter der erkannten Spitze (seit v84): Echter Fall 383r9/3 (Export v83), D18 statt S1. Der Pfeil lag unter den
  // Flights steckender Pfeile, zu sehen war beim Punkt des Modells nur ein schmaler Rest (hier 2,6 mm), 37 mm hinter der Spitze.
  // Ist zwischen beiden Punkten nichts Neues, hat das Modell recht (Reihe 6001: S9, die Erkennung lag am Ende des Schattens).
  test('Spitzenmodell: liegt sein Punkt weit hinter der erkannten Spitze, zählt die Erkennung, wenn der Pfeil davor weitergeht (seit v84)', () => {
    const F = { '37 mm dahinter, Pfeil geht weiter': { b: 2.6, s: 2.2, d: 37, y: 103 }, '24 mm dahinter, Pfeil geht weiter': { b: 2.6, s: 2.2, d: 24, y: 103 }, '37 mm dahinter, dazwischen nichts': { b: 2.6, s: 0, d: 37, y: 103 }, '16 mm dahinter': { b: 2.6, s: 2.2, d: 16, y: 103 } }, nachher = { b: 2.6, s: 2.2, d: 37, y: 103 };
    const ohneDraht = { tipWireShare: 0, barrelPinMm: 0 }, neu = Object.values(F).map((f) => modellDahinter({ ...f, newDart: true }, ohneDraht)), alt = Object.values(F).map((f) => modellDahinter({ ...f, newDart: true }, { ...ohneDraht, tipBackMm: 0 }));
    stressLog.push('— Spitzenmodell weit hinter der Spitze —', Object.keys(F).map((n, i) => `${n}: bis v83 ${alt[i]}, neu ${neu[i]}`).join('; '));
    eq([103, 66, 79, 87].map((y) => scoreAt(0, y).label), ['T20', 'S20', 'S20', 'S20'], 'Aufbau');
    ok(alt.every((r) => r.startsWith('S20 ')), `Probe: bis v83 zählte immer das Modell (${alt.join(' | ')})`);
    eq(neu.slice(0, 2), Array(2).fill('T20 95 weit Knopf S20'), 'ab 20 mm: die Erkennung zählt, das Feld des Modells ist ein Knopf');
    eq(neu.slice(2), alt.slice(2), 'dazwischen nichts Neues bzw. 16 mm dahinter: das Modell zählt wie bisher');
    eq(modellDahinter(nachher), alt[0], 'Nachwerten nach dem Ziehen: das Modell zählt wie bisher');
  });
  // Draht zwischen beiden Punkten verdeckt (seit v87): Echte Fälle em7bl/3 (Export v86: 25 mit 100 %, das Modell machte Bull daraus)
  // und pu8w7/3 (v77: D4 als Miss). Ersatzmodell: antwortet vorn an der Stelle a. Der Pfeil endet entweder an der erkannten Spitze b
  // (er verdeckt den Draht dazwischen) oder schon bei a (der Draht ist frei, das Modell hat recht). Pfeil 3,3 mm breit, also schmaler
  // als die Regel fürs Barrelende verlangt.
  const modellVorDraht = ({ a, b, bis, newDart = true, steckt = false }, opts = {}) => {
    const w = 540, h = 960, k = 2, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), C = TIP_CROP, L = C.along, i0 = C.behindMm / C.cellMm - 0.5, j0 = C.across / 2 - 0.5;
    const n = Math.hypot(b.x - a.x, b.y - a.y), u = { x: (b.x - a.x) / n, y: (b.y - a.y) / n }; let calls = 0;
    const stub = { run() { const out = new Float32Array(L * C.across + 1).fill(-60); out[Math.round(j0) * L + Math.round(calls++ ? i0 : i0 - n / C.cellMm)] = Math.log(0.99); return out; } };
    const det = new DartDetector({ tipNet: stub, barrelPinMm: 0, ...opts }); // die Regel aus v88 bleibt hier aus
    det.setCalibration(cam.H, w, h);
    const fine = (mit) => {
      const c = new OffscreenCanvas(w * k, h * k), x = c.getContext('2d'), P = (r, g) => { const p = applyH(det.Hpx, r * Math.sin(g), r * Math.cos(g)); return [p.x * k, p.y * k]; };
      x.fillStyle = 'rgb(60,60,60)'; x.fillRect(0, 0, w * k, h * k); x.strokeStyle = 'rgb(200,200,200)'; x.lineWidth = 2.6;
      for (const r of [6.35, 15.9, 99, 107, 162, 170]) { x.beginPath(); for (let q = 0; q <= 240; q++) x.lineTo(...P(r, (q * Math.PI) / 120)); x.stroke(); }
      for (let q = 0; q < 20; q++) { x.beginPath(); x.moveTo(...P(15.9, ((q * 18 + 9) * Math.PI) / 180)); x.lineTo(...P(170, ((q * 18 + 9) * Math.PI) / 180)); x.stroke(); }
      if (mit) { x.fillStyle = 'rgb(140,142,146)'; x.beginPath(); for (const [m, q] of [[-60, -1.65], [-60, 1.65], [bis, 1.65], [bis, -1.65]]) { const p = applyH(det.Hpx, a.x + u.x * m - u.y * q, a.y + u.y * m + u.x * q); x.lineTo(p.x * k, p.y * k); } x.fill(); }
      return { canvas: c, w: w * k, h: h * k };
    };
    const px = (q) => { const p = applyH(det.Hpx, q.x, q.y); return { x: p.x - 0.5, y: p.y - 0.5 }; }, tipPx = px(b);
    det.curFine = fine(true); det.refFine = fine(false); det.pair = null; det.refImg = new Uint8ClampedArray(w * h * 4).fill(200);
    if (steckt) { det.occ = new Uint8Array(w * h).fill(1); }
    const ev = { tipPx, far: px({ x: a.x - u.x * 60, y: a.y - u.y * 60 }), board: det.boardAt(tipPx), hit: scoreAt(b.x, b.y), conf: 1, reasons: [], axis: { fineConfirm: true } };
    det.tipNetCheck(ev, { newDart });
    const m = ev.model;
    return { txt: `${ev.hit.label} ${Math.round(ev.conf * 100)}${m.wire && m.wire.hides ? ' Draht' : ''}${m.pin ? ' stift' : ''}${m.barrel || m.back ? ' andere Regel' : ''}${(ev.extraAlt || []).length ? ' Knopf ' + ev.extraAlt[0] : ''}`, share: m.wire ? m.wire.share : null };
  };
  test('Spitzenmodell: verdeckt der Pfeil den Draht vor seinem Punkt, zählt die Erkennung (seit v87)', () => {
    const wie = (x0, y0, x1, y1) => ({ a: { x: x0, y: y0 }, b: { x: x1, y: y1 }, bis: Math.hypot(x1 - x0, y1 - y0) }), frei = (f) => ({ ...f, bis: 0 });
    // Wie 37zfk/2 (Export v84, S19 stimmt): Der Stift endet mitten auf dem Draht, verdeckt also nur dessen Rand
    const rand = (f) => { const n = f.bis, at = (m) => scoreAt(f.a.x + ((f.b.x - f.a.x) * m) / n, f.a.y + ((f.b.y - f.a.y) * m) / n).label; let m = 0; while (at(m) === at(0)) m += 0.05; return { ...f, bis: m + 0.3 }; };
    const F = { 'Bull/25 (em7bl)': wie(-4.4, -1.5, -10.8, -4.2), 'Miss/D20 (wie pu8w7)': wie(2, 172.5, 0.5, 167.5), 'S1/S20 am Draht der Felder': wie(24, 136, 18, 134) };
    const Z = Object.entries(F).map(([n, f]) => [n, modellVorDraht(f), modellVorDraht(frei(f)), modellVorDraht(f, { tipWireShare: 0 })]);
    stressLog.push('— Draht vor dem Punkt des Spitzenmodells —', Z.map(([n, m, f, v]) => `${n}: verdeckt ${m.txt} (${(100 * m.share).toFixed(0)} %), frei ${f.txt} (${(100 * f.share).toFixed(0)} %), bis v86 ${v.txt}`).join('; '));
    eq(Object.values(F).map((f) => `${scoreAt(f.a.x, f.a.y).label} ${scoreAt(f.b.x, f.b.y).label}`), ['Bull 25', 'Miss D20', 'S1 S20'], 'Aufbau: Feld des Modells, Feld der Erkennung');
    eq(Z.map((z) => z[3].txt), ['Bull 50 Knopf 25', 'Miss 50 Knopf D20', 'S1 50 Knopf S20'], 'Probe: bis v86 zählte immer das Modell');
    eq(Z.map((z) => z[1].txt), ['25 100 Draht Knopf Bull', 'D20 100 Draht Knopf Miss', 'S20 100 Draht Knopf S1'], 'Draht verdeckt: die Erkennung zählt, das Feld des Modells ist ein Knopf');
    eq(Z.map((z) => z[2].txt), ['Bull 50 Knopf 25', 'Miss 50 Knopf D20', 'S1 50 Knopf S20'], 'Draht frei: der Pfeil steckt davor, das Modell zählt wie bisher');
    const nurRand = Object.values(F).map((f) => modellVorDraht(rand(f)));
    stressLog.push(`Stift endet auf dem Draht: ${nurRand.map((r) => `${r.txt} (${(100 * r.share).toFixed(0)} %)`).join('; ')}`);
    eq(nurRand.map((r) => r.txt), ['Bull 50 Knopf 25', 'Miss 50 Knopf D20', 'S1 50 Knopf S20'], 'Stift berührt den Draht nur: das Modell zählt wie bisher');
    eq(Object.values(F).map((f) => modellVorDraht(rand(f), { tipWireFar: 0 }).txt.includes('Draht')), [true, true, true], 'Probe: ohne die Messung hinter dem Draht zählte die Erkennung');
    const f = F['Bull/25 (em7bl)'];
    eq(modellVorDraht({ ...f, newDart: false }).txt, 'Bull 50 Knopf 25', 'beim Nachwerten nach dem Ziehen gilt die Regel nicht');
    eq(modellVorDraht({ ...f, steckt: true }).txt, 'Bull 50 Knopf 25', 'Draht unter einem steckenden Pfeil sagt nichts');
    // Wie rod3r/3 (Export v52, T5 stimmt): Die erkannte Spitze liegt nur knapp hinter dem Draht
    const knapp = wie(24.4, 136.2, 20.4, 134.8), kn = modellVorDraht(knapp), k0 = modellVorDraht(knapp, { tipWireRest: 0 });
    stressLog.push(`knapp hinter dem Draht: ${kn.txt}, ohne die Grenze ${k0.txt}`);
    eq([scoreAt(knapp.a.x, knapp.a.y).label, scoreAt(knapp.b.x, knapp.b.y).label, kn.txt, k0.txt], ['S1', 'S20', 'S1 50 Knopf S20', 'S20 100 Draht Knopf S1'], 'erkannte Spitze weniger als 1,5 mm hinter dem Draht: das Modell zählt wie bisher');
    const nah = wie(-5.6, -1.9, -6.9, -2.4); // 1,4 mm auseinander, der Draht liegt direkt an der Spitze
    eq([scoreAt(nah.a.x, nah.a.y).label, scoreAt(nah.b.x, nah.b.y).label, modellVorDraht(nah).share], ['Bull', '25', null], 'unter 2,5 mm Abstand wird nicht gemessen');
  });
  // Stift geht davor weiter (seit v88): Echte Fälle af136/1 (Export v87: T5 mit 100 %, das Modell machte T20 daraus) und wk5j0/3
  // (S19 mit 36 % als S3): Der Punkt des Modells lag 8 bzw. 5 mm dahinter, der Pfeil war dort 2,6 mm breit, zu schmal für die Regel
  // fürs Barrelende. Der Draht dazwischen half nicht: grüner Stift auf grünem Grund bzw. Draht unter einem steckenden Pfeil.
  test('Spitzenmodell: geht der Pfeil vor seinem Punkt deutlich weiter, zählt die Erkennung auch bei einem schmalen Pfeil (seit v88)', () => {
    const F = { '8 mm dahinter, Stift geht weiter': { b: 3.2, s: 2.6, d: 8, y: 113 }, '12 mm dahinter, mit 36 %': { b: 3.2, s: 2.6, conf: 0.36 }, 'davor nichts Neues': { b: 3.2, s: 0 }, 'nur ein dünner Rest': { b: 1.5, s: 1.5 }, 'nur 4 mm dahinter': { b: 3.2, s: 2.6, d: 4, y: 110 }, 'Erkennung nur 20 % sicher': { b: 3.2, s: 2.6, conf: 0.2 } };
    const ohne = { tipWireShare: 0 }, lauf = (f, o = {}) => modellDahinter({ ...f, newDart: true }, { ...ohne, ...o }), neu = Object.values(F).map((f) => lauf(f)), alt = Object.values(F).map((f) => lauf(f, { barrelPinMm: 0 }));
    stressLog.push('— Stift geht vor dem Punkt des Spitzenmodells weiter —', Object.keys(F).map((n, i) => `${n}: bis v87 ${alt[i]}, neu ${neu[i]}`).join('; '));
    eq([113, 105, 115, 103, 110, 106].map((y) => scoreAt(0, y).label), ['S20', 'T20', 'S20', 'T20', 'S20', 'T20'], 'Aufbau');
    ok(alt.every((r) => r.startsWith('T20 ')), `Probe: bis v87 zählte immer das Modell (${alt.join(' | ')})`);
    eq(neu.slice(0, 2), ['S20 95 stift Knopf T20', 'S20 36 stift Knopf T20'], 'Stift geht weiter: die Erkennung zählt, das Feld des Modells ist ein Knopf');
    eq(neu.slice(2), alt.slice(2), 'davor nichts, zu dünn, zu nah oder Erkennung zu unsicher: das Modell zählt wie bisher');
    eq(modellDahinter(F['12 mm dahinter, mit 36 %'], ohne), alt[1], 'Nachwerten nach dem Ziehen: das Modell zählt wie bisher');
    // Wie wk5j0/3: Der Draht liegt unter einem steckenden Pfeil und ist nicht zu messen
    const f = { a: { x: -4.4, y: -1.5 }, b: { x: -10.8, y: -4.2 }, bis: 7, steckt: true };
    eq([modellVorDraht(f).txt, modellVorDraht(f, { barrelPinMm: 2.3 }).txt], ['Bull 50 Knopf 25', '25 100 stift Knopf Bull'], 'Draht unter einem steckenden Pfeil: bis v87 das Modell, neu die Erkennung');
  });
  // Spitze jenseits eines steckenden Pfeils (seit v83): Echte Fälle wx1di/3 (S20 als S1) und 876az/3 (T20 als S1, Export v82),
  // s2lh4/2, sguyf/2: Der neue Pfeil liegt fast in einer Linie mit einem steckenden, die Erkennung hört an ihm auf, die Spitze
  // schaut dahinter hervor. Ersatzmodell: antwortet an einer hellen Marke im Streifen, sonst „nicht hier“. Im feinen Bild
  // steckt vor der Marke ein Stift; sichtbares Ende der Erkennung im S1, echte Spitze 49 mm weiter im S20.
  test('Spitzenmodell: findet die Spitze jenseits eines steckenden Pfeils, nur wenn sich drei Durchläufe einig sind (seit v83)', () => {
    const w = 540, h = 960, k = 2, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 }), C = TIP_CROP, L = C.along, n = L * C.across;
    const I = { x: 43, y: 133 }, T = { x: 0, y: 110 }, len = Math.hypot(I.x - T.x, I.y - T.y), u = { x: (T.x - I.x) / len, y: (T.y - I.y) / len };
    const am = (s) => ({ x: T.x + u.x * s, y: T.y + u.y * s }); // s mm vor der echten Spitze
    const once = ({ conf = 0.05, reasons = ['Spitze liegt an einem anderen Pfeil'], von = -14, bis = 0, alt = null, zweiter = null, gelernt = 1, nur = 99, marke = true } = {}, opts = {}) => {
      let calls = 0;
      const stub = { run(strip) {
        const out = new Float32Array(n + 1).fill(-60);
        let best = 0; for (let q = 1; q < n; q++) if (strip[q] > strip[best]) best = q;
        out[++calls <= nur && strip[best] > 190 ? best : n] = Math.log(0.99);
        return out;
      } };
      const det = new DartDetector({ tipNet: stub, ...opts });
      det.setCalibration(cam.H, w, h);
      const px = (b) => { const p = applyH(det.Hpx, b.x, b.y); return { x: p.x - 0.5, y: p.y - 0.5 }; };
      const fine = (mit) => {
        const c = new OffscreenCanvas(w * k, h * k), x = c.getContext('2d');
        x.fillStyle = 'rgb(150,150,146)'; x.fillRect(0, 0, w * k, h * k);
        if (mit && bis > von) {
          x.fillStyle = 'rgb(50,50,54)'; x.beginPath();
          for (const [s, q] of [[von, -1.1], [von, 1.1], [bis, 1.1], [bis, -1.1]]) { const b = am(s), p = applyH(det.Hpx, b.x - u.y * q, b.y + u.x * q); x.lineTo(p.x * k, p.y * k); }
          x.fill();
        }
        if (mit && marke) { const p = applyH(det.Hpx, T.x, T.y); x.fillStyle = '#fff'; x.beginPath(); x.arc(p.x * k, p.y * k, 2, 0, 7); x.fill(); }
        return { canvas: c, w: w * k, h: h * k };
      };
      det.curFine = fine(true); det.refFine = fine(false); det.pair = null;
      const far = px(am(-len - 60)), tp = px(T), e = det.expectedDir(tp.x, tp.y), v = (100 * Math.hypot(tp.x - far.x, tp.y - far.y)) / e.len / gelernt;
      det.lenPrior = { v, list: [v, v, v] };
      det.segs = [{ tip: px(alt || { x: -60, y: 60 }), far }];
      const tipPx = px(I), ev = { tipPx, far, board: det.boardAt(tipPx), hit: scoreAt(I.x, I.y), conf, reasons: [...reasons], axis: { dir: { x: 0, y: 1 } } };
      det.tipAlong(ev, zweiter ? [ev, { tipPx: px(zweiter) }] : [ev]);
      const err = Math.hypot(ev.board.x - T.x, ev.board.y - T.y);
      return { r: `${ev.hit.label} ${Math.round(ev.conf * 100)}${(ev.extraAlt || []).length ? ' Knopf ' + ev.extraAlt[0] : ''}`, calls, err, along: ev.along };
    };
    const neu = once(), nichts = once({ marke: false });
    const bleibt = {
      'wie bis v82': once({}, { alongMaxConf: 0 }), 'mit 40 %': once({ conf: 0.4 }), 'kein anderer Pfeil im Weg': once({ reasons: ['nahe am Draht'] }),
      'nur zwei Durchläufe einig': once({ nur: 2 }), 'Spitze des steckenden Pfeils': once({ alt: am(2) }), 'Spitze eines zweiten neuen Pfeils': once({ zweiter: am(2) }),
      'Pfeil geht dort weiter': once({ bis: 9 }), 'dahinter nichts Neues': once({ von: -1 }), 'Pfeil wäre 1,5-mal so lang wie gelernt': once({ gelernt: 1.5 }),
    };
    stressLog.push('— Spitze jenseits eines steckenden Pfeils —', `neu: ${neu.r}, ${neu.err.toFixed(1)} mm neben der Spitze, ${neu.calls} Durchläufe; ohne Spitze im Bild: ${nichts.calls} Durchläufe`, Object.entries(bleibt).map(([a, b]) => `${a}: ${b.r} (${b.calls})`).join('; '));
    eq([scoreAt(I.x, I.y).label, scoreAt(T.x, T.y).label], ['S1', 'S20'], 'Aufbau');
    eq(neu.r, 'S20 5 Knopf S1', 'gefunden: Feld an der Spitze, Sicherheit bleibt niedrig, bisheriges Feld als Knopf');
    ok(neu.err < 1.5, `Spitze ${neu.err.toFixed(1)} mm daneben`);
    eq([neu.calls, neu.along.found, neu.along.runs], [3, true, 3], 'hört auf, sobald drei Durchläufe einig sind');
    for (const [name, b] of Object.entries(bleibt)) eq(b.r, `S1 ${name === 'mit 40 %' ? 40 : 5}`, `${name}: bleibt wie bisher`);
    eq([nichts.r, nichts.calls], ['S1 5', 5], 'nichts zu sehen: hört nach fünf Durchläufen auf');
    ok(Object.values(bleibt).every((b) => b.calls <= 8), 'nie mehr als acht Durchläufe');
    eq([bleibt['wie bis v82'].calls, bleibt['mit 40 %'].calls, bleibt['kein anderer Pfeil im Weg'].calls], [0, 0, 0], 'rechnet gar nicht erst');
  });
  // Faserhof (seit v85): Rund um den Einschlag sind die Fasern der Scheibe verschoben, auch wenn die Spitze hinter einem steckenden
  // Pfeil liegt. Echte Fälle rviqv/3 (Export v70), 41hrl/3 und 4o70w/3 (v84): S20 hinter einem steckenden Pfeil, gezählt am
  // sichtbaren Ende als S1 bzw. D20. Hier: Scheibe mit zufälligen Fasern, sichtbares Ende I, echte Spitze T, dazwischen und
  // darüber ein 9 mm breiter steckender Pfeil. Der Hof (8 mm) schaut links und rechts von ihm hervor.
  test('Faserhof: verdeckte Spitze nach den verschobenen Fasern der Scheibe, nie auf Miss, nur hinter einem Pfeil (seit v85)', () => {
    const w = 540, h = 960, k = 3, cam = d3.sideCamera(-23, w, h, { fill: 0.8, tilt: -8 });
    const once = ({ I = { x: 30, y: 146 }, T = { x: 0, y: 126 }, hof = 0.12, conf = 0.05, reasons = ['Spitze liegt an einem anderen Pfeil'], vorn = 'steckt', gelernt = 1, fasern = 24, breit = 4.5, modell = null, laenge = false } = {}, opts = {}) => {
      const det = new DartDetector({ tipNet: null, ...opts }); det.setCalibration(cam.H, w, h);
      const px = (b) => { const p = applyH(det.Hpx, b.x, b.y); return { x: p.x - 0.5, y: p.y - 0.5 }; }, i = px(I), t = px(T), mm = det.pxPerMm, D = Math.hypot(t.x - i.x, t.y - i.y), u = { x: (t.x - i.x) / D, y: (t.y - i.y) / D };
      const am = (x, y) => [((x - i.x) * u.x + (y - i.y) * u.y) / mm, ((y - i.y) * u.x - (x - i.x) * u.y) / mm]; // mm längs und quer ab dem sichtbaren Ende
      const front = (a, q) => a > 1 && a < D / mm + 14 && Math.abs(q) < breit, neu = (a, q) => a <= 0 && a > -60 && Math.abs(q) < 3;
      // Fasern: feste Zufallszahlen je Bildpunkt; rund um die Spitze ist nachher ein Teil davon anders. Dazu Bildrauschen
      const n = 460, X0 = Math.round((i.x + t.x) * 0.5 * k - n / 2), Y0 = Math.round((i.y + t.y) * 0.5 * k - n / 2);
      const fine = (nachher) => {
        const c = new OffscreenCanvas(w * k, h * k), x = c.getContext('2d', { willReadFrequently: true }), img = x.createImageData(n, n), fest = mulberry32(5), anders = mulberry32(6), rausch = mulberry32(nachher ? 7 : 8);
        x.fillStyle = 'rgb(200,196,186)'; x.fillRect(0, 0, w * k, h * k);
        for (let yy = 0; yy < n; yy++) for (let xx = 0; xx < n; xx++) {
          const X = (xx + X0 + 0.5) / k - 0.5, Y = (yy + Y0 + 0.5) / k - 0.5, [a, q] = am(X, Y), r = Math.hypot(X - t.x, Y - t.y) / mm, f0 = fest(), f1 = anders(), wann = anders(), o = (yy * n + xx) * 4;
          let v = 196 + fasern * ((nachher && wann < hof * Math.exp(-((r / 5) ** 2)) ? f1 : f0) - 0.5) + 2 * (rausch() - 0.5);
          if (front(a, q) && !(vorn === 'fehlt' || (vorn === 'weg' && nachher))) v = 70; else if (nachher && neu(a, q)) v = 50;
          img.data[o] = img.data[o + 1] = img.data[o + 2] = v; img.data[o + 3] = 255;
        }
        x.putImageData(img, X0, Y0); return { canvas: c, w: w * k, h: h * k };
      };
      det.curFine = fine(true); det.refFine = fine(false);
      const grob = (mitVorn, mitNeu) => { const d = new Uint8ClampedArray(w * h * 4).fill(196); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const [a, q] = am(x, y), v = mitVorn && front(a, q) ? 70 : mitNeu && neu(a, q) ? 50 : 196; d.fill(v, (y * w + x) * 4, (y * w + x) * 4 + 3); } return d; };
      det.occ = new Uint8Array(w * h); const pixelList = [];
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const [a, q] = am(x, y); if (vorn !== 'fehlt' && front(a, q)) det.occ[y * w + x] = 1; else if (neu(a, q)) pixelList.push(y * w + x); }
      det.dartsOnBoard = 1; det.visitStart = grob(false, false); det.refRaw = grob(vorn !== 'fehlt', false); det.pair = { cur: grob(vorn === 'steckt', true), T: { cx: w / 2, cy: h / 2, a: 0, b: 0, tx: 0, ty: 0 } };
      const far = { x: i.x - u.x * 60 * mm, y: i.y - u.y * 60 * mm }, e = det.expectedDir(t.x, t.y), v = (100 * Math.hypot(t.x - far.x, t.y - far.y)) / e.len / gelernt;
      det.lenPrior = { v, list: Array(6).fill(v) }; det.segs = [{ tip: { x: i.x + 90 * mm, y: i.y + 60 * mm }, far }];
      const ev = { tipPx: i, far, board: det.boardAt(i), hit: scoreAt(I.x, I.y), conf, reasons: [...reasons], axis: { dir: u }, pixelList };
      // Spitzenmodell: Punkt „weiter“ mm über die echte Spitze hinaus, erkanntes Ende „ende“ mm vor diesem Punkt (null: nicht vom Modell)
      if (modell) { const m = { x: t.x + u.x * modell.weiter * mm, y: t.y + u.y * modell.weiter * mm }, b = det.boardAt(m);
        if (modell.ende != null) ev.detector = { tipPx: { x: m.x - u.x * modell.ende * mm, y: m.y - u.y * modell.ende * mm }, label: ev.hit.label, conf };
        Object.assign(ev, { tipPx: m, board: b, hit: scoreAt(b.x, b.y) }); }
      if (!det.fibreCount(ev, [ev]) && laenge) det.hiddenLenCount(ev); // wie in evaluate
      const f = ev.fibre; return { kept: !!(f && f.kept), len: ev.hiddenLen ? `${Math.round(ev.hiddenLen.mm)} mm` : '-', r: `${ev.hit.label} ${Math.round(ev.conf * 100)}${(ev.extraAlt || []).length ? ' Knopf ' + ev.extraAlt[0] : ''}`, err: Math.hypot(ev.tipPx.x - t.x, ev.tipPx.y - t.y) / mm, f: f ? `${f.label} ${Math.round(f.p * 100)} %, ${f.mm} mm, Stärke ${f.gain.toFixed(1)}, Fasern ${f.tex.toFixed(1)} zu Rauschen ${f.noise.toFixed(1)}, ${Math.round(f.ms)} ms` : 'nicht gerechnet', D: D / mm };
    };
    const neu = once(), rand = { I: { x: 30, y: 150 }, T: { x: 0, y: 184 } };
    const bleibt = {
      'wie bis v84': once({}, { fibreMaxConf: 0 }), 'mit 50 %': once({ conf: 0.5 }), 'kein anderer Pfeil im Weg': once({ reasons: ['nahe am Draht'] }),
      'Fasern unverändert': once({ hof: 0, gelernt: 1.6 }), 'Weg zur Stelle frei zu sehen': once({ vorn: 'fehlt' }), 'steckender Pfeil ist im selben Bild weg': once({ vorn: 'weg' }), 'keine Fasern zu sehen': once({ fasern: 0 }),
    }, miss = once(rand);
    stressLog.push('— Faserhof —', `neu: ${neu.r}, ${neu.err.toFixed(1)} mm neben der Spitze (${neu.D.toFixed(0)} mm hinter dem sichtbaren Ende); ${neu.f}`, Object.entries(bleibt).map(([a, b]) => `${a}: ${b.r} (${b.f})`).join('; '), `neben der Scheibe: ${miss.r} (${miss.f})`);
    eq([scoreAt(30, 146).label, scoreAt(0, 126).label, scoreAt(rand.I.x, rand.I.y).label, scoreAt(rand.T.x, rand.T.y).label], ['S1', 'S20', 'S1', 'Miss'], 'Aufbau');
    eq(neu.r, 'S20 5 Knopf S1', 'Feld an der verdeckten Spitze, Sicherheit bleibt niedrig, bisheriges Feld als Knopf');
    ok(neu.err < 4, `Spitze ${neu.err.toFixed(1)} mm daneben`);
    for (const [name, b] of Object.entries(bleibt)) eq(b.r, `S1 ${name === 'mit 50 %' ? 50 : 5}`, `${name}: bleibt wie bisher`);
    ok(['wie bis v84', 'mit 50 %', 'kein anderer Pfeil im Weg'].every((n) => bleibt[n].f === 'nicht gerechnet'), 'rechnet gar nicht erst');
    ok(once({ vorn: 'fehlt' }, { fibreOpenMm: 99 }).r.startsWith('S20 '), 'Probe: ein starker Hof am offen sichtbaren Weg würde ohne die Grenze zählen');
    const glatt = once({ fasern: 0 }, { fibreTex: 0 }); stressLog.push(`ohne Fasern und ohne die Grenze dafür: ${glatt.r} (${glatt.f})`);
    ok(glatt.r.startsWith('S20 '), `Probe: ohne sichtbare Fasern entschiede allein die Pfeillänge (${glatt.r})`);
    ok(miss.f.startsWith('Miss '), `Probe: ohne die Regel wäre es ein Miss (${miss.f})`); eq(miss.r, 'S1 5', 'nie auf Miss');
    // seit v86: Das Spitzenmodell hat die Spitze zu weit gesetzt, über den Draht ins S20 (echter Export v85, spfij/2). Die
    // Fasern zeigen zwischen dem erkannten Ende und dem Punkt des Modells S1. Mehr als 3 mm hinter dem erkannten Ende gilt die Stelle nicht.
    const T1 = { x: 26.8, y: 143.9 }, weit = { T: T1, conf: 0.39, hof: 1.6, breit: 3.3, modell: { weiter: 7, ende: 10.8 } }, m = once(weit), m85 = once(weit, { fibreFromEnd: false }), nah = once({ ...weit, modell: { weiter: 7, ende: 0.5 } }), ohne = once({ ...weit, modell: { weiter: 7 } });
    stressLog.push(`Modell 7 mm zu weit: neu ${m.r}, ${m.err.toFixed(1)} mm neben der Spitze (${m.f}); wie v85 ${m85.r}; erkanntes Ende nur 0,5 mm davor ${nah.r}; Punkt nicht vom Modell ${ohne.r}`);
    eq([scoreAt(T1.x, T1.y).label, m.r, m85.r, nah.r, ohne.r], ['S1', 'S1 39 Knopf S20', 'S20 39', 'S20 39', 'S20 39'], 'Modell zu weit: Grenze ab dem erkannten Ende');
    ok(m.err < 4, `Spitze ${m.err.toFixed(1)} mm daneben`);
    // seit v88: Fasern und sichtbares Ende zeigen dasselbe Feld, die gelernte Pfeillänge ein anderes (echter Export v87, sk25k/2:
    // D7, gezählt Miss). Der Hof liegt vor dem Ende und ist deutlich, also bleibt das Feld.
    const gleich = { I: { x: 45, y: 150 }, T: { x: 37, y: 143 }, gelernt: 0.7, laenge: true, hof: 0.5 }, g = once(gleich), g87 = once(gleich, { fibreKeepGain: 0 }), schwach = once({ ...gleich, T: { x: 34, y: 141 } }), glattG = once({ ...gleich, fasern: 0 });
    stressLog.push(`Fasern bestätigen das sichtbare Ende: neu ${g.r} (${g.f}), bis v87 ${g87.r} (Länge ${g87.len}); schwacher Hof ${schwach.r} (${schwach.f}); keine Fasern ${glattG.r}`);
    eq([scoreAt(45, 150).label, scoreAt(37, 143).label, scoreAt(34, 141).label, g.r, g.kept, g.len], ['S1', 'S1', 'S1', 'S1 5', true, '-'], 'deutlicher Hof vor dem sichtbaren Ende: das Feld bleibt');
    eq([g87, schwach, glattG].map((x) => [x.r, x.kept]), Array(3).fill(['S20 5 Knopf S1', false]), `bis v87, bei schwachem Hof (${schwach.f}) und ohne Fasern entscheidet die Pfeillänge`);
  });
}

// ---------- Handyformat (seit v74) ----------
{
  const NAME = 'Handyformat: jede Ansicht passt auf 320 bis 430 px Breite und ins Querformat (seit v74)';
  const WECHSEL = 'Schnell weitertippen, während eine Ansicht lädt: nur die neue ist zu sehen (seit v74)';
  const ABLAUF = 'Spielablauf mit Kamera: nie eine Frage, Korrektur bis zum Ziehen, danach nichts mehr aus der Vorrunde (seit v75)';
  const { pruefeHandy, schnellWechseln } = await import('./handy.js'), { pruefeAblauf } = await import('./ablauf.js');
  const hier = !TEIL || nr % TEIL[1] === TEIL[0] - 1; // alle drei im selben Teil: Sie benutzen dieselbe Beispiel-Datenbank
  let r = null, err = null, w = null, errW = null, s = null, errS = null;
  if (hier && (!ONLY || WECHSEL.includes(ONLY))) try { w = await schnellWechseln(); } catch (e) { errW = e; }
  if (hier && (!ONLY || ABLAUF.includes(ONLY))) try { s = await pruefeAblauf(); } catch (e) { errS = e; }
  if (hier && (!ONLY || NAME.includes(ONLY))) try { r = await pruefeHandy(); } catch (e) { err = e; }
  test(WECHSEL, () => { if (errW) throw errW; eq(w, []); });
  if (TEIL) nr += TEIL[1] - 1;
  test(NAME, () => {
    if (err) throw err;
    ok(r.geprueft >= 100, `nur ${r.geprueft} Ansichten geprüft`);
    eq(r.fehler, [], 'steht über oder ist abgeschnitten');
  });
  if (TEIL) nr += TEIL[1] - 1;
  test(ABLAUF, () => { if (errS) throw errS; ok(s.geprueft >= 50, `nur ${s.geprueft} Schritte geprüft`); eq(s.fehler, []); });
  // Sicherung, Import und Datenbank (seit v78), nacheinander mit derselben Beispiel-Datenbank
  const daten = await import('./daten.js'), kamera = await import('./kamera.js'), update = await import('./update.js'), ansichten = await import('./ansichten.js'), DATEN = [
    ['Sicherung einspielen: beschädigte Datei oder Abbruch lässt den alten Stand vollständig (seit v78)', daten.pruefeImport],
    ['Sicherung einspielen: „Abbrechen“ ändert nichts, „Zusammenführen“ lässt Einstellungen und Kalibrierung (seit v78)', daten.pruefeImportDialog],
    ['Match verwerfen: Es ist danach wirklich gelöscht (seit v78)', daten.pruefeVerwerfen],
    ['Datenbank: Nach einem Abriss der Verbindung wird neu verbunden, nichts geht verloren (seit v78)', daten.pruefeVerbindung],
    ['Kamera: Ansicht verlassen oder „Nur Tastenfeld“, während sie noch startet – sie geht aus (seit v79)', kamera.pruefeKameraStart],
    ['Kamera: Ausfall im Spiel steht in der Statuszeile, sie startet von selbst neu, die Erkennung macht weiter (seit v79)', kamera.pruefeKameraAusfall],
    ['Start: immer sofort aus dem Speicher, auch ohne Netz; ein Update gilt ganz oder gar nicht; fremde Caches bleiben (seit v80)', update.pruefeServiceWorker],
    ['Update: „Neu laden“ über jeder Ansicht, nie im Spiel; Versionsnummern passen zusammen (seit v80)', update.pruefeUpdateHinweis],
    ['„Alle Daten löschen“ lässt Einträge anderer Apps stehen (seit v80)', update.pruefeFremdeDaten],
    ['Neues Spiel: Der Startwert ist immer eine ganze Zahl, auch bei der Revanche (seit v81)', ansichten.pruefeStartwert],
    ['Neues Spiel: Legs und Sets sind ganze Zahlen, auch bei der Revanche (seit v82)', ansichten.pruefeLegsSets],
    ['Adaptiver Bot stellt sich vor jedem Match neu ein, auch bei der Revanche (seit v81)', ansichten.pruefeAdaptiv],
    ['Ton „Checkout“ beim gewonnenen Leg, danach „Leg“ bzw. „Set“ (seit v81)', ansichten.pruefeToene],
    ['„Kalibrierung löschen“ fragt nach (seit v81)', ansichten.pruefeKalibrierungLoeschen],
    ['Viel schlechtere Kalibrierung: Warnung, bevor sie die gespeicherte ersetzt (seit v81)', ansichten.pruefeKalibrierungWarnung],
    ['Ansicht mit offenem Fenster verlassen: Das Fenster schließt sich und gilt als abgebrochen (seit v82)', ansichten.pruefeFensterVerlassen],
  ];
  for (const [name, pruefe] of DATEN) {
    let f = null, e = null;
    if (hier && (!ONLY || name.includes(ONLY))) try { f = await pruefe(); } catch (x) { e = x; }
    if (TEIL) nr += TEIL[1] - 1;
    test(name, () => { if (e) throw e; eq([...f], []); });
  }
  if (TEIL) nr -= (2 + DATEN.length) * (TEIL[1] - 1);
}

// ---------- Ausgabe ----------
const out = document.getElementById('out');
const failed = results.filter((r) => !r.ok);
document.getElementById('summary').innerHTML = failed.length
  ? `<span class="fail">${failed.length} von ${results.length} Tests fehlgeschlagen</span>`
  : `<span class="pass">Alle ${results.length} Tests bestanden${TEIL ? ` (Teil ${TEIL.join(' von ')}, ganze Suite: ${nr} Tests)` : ''}</span>`;
out.innerHTML = results.map((r) => `<div class="${r.ok ? 'pass' : 'fail'}">${r.ok ? '✔' : '✘'} ${r.name}${r.ok ? '' : `<pre>${r.err}</pre>`}</div>`).join('')
  + `<h2>Bot-Kalibrierung</h2><pre>${botResults.join('\n')}</pre>`
  + `<h2>Erkennung (synthetisch)</h2><pre>${visionLog.join('\n')}</pre>`
  + `<h2>Kalibrierung (realistische Szene)</h2><pre>${calLog.join('\n')}</pre>`
  + `<h2>Robustheit (${stressLog.length} Bedingungen)</h2><pre>${stressLog.join('\n')}</pre>`;
window.__testResults = { total: results.length, suite: nr, names: results.map((r) => r.name), failed: failed.map((f) => `${f.name}: ${f.err}`), bot: botResults, vision: visionLog, cal: calLog, stress: stressLog };
