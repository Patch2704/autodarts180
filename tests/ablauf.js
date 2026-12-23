// Prüft den Spielablauf im Kameramodus (seit v75): die echte Spielansicht, aber die Erkennung meldet vorgegebene Pfeile.
// Anlass (Nutzer 23.12.2026, Rest 60): D20 zählte als Miss und D20, der dritte Pfeil wurde nachgefragt. Die Korrektur überwarf,
// die Anzeige sprang zum Bot, obwohl die Pfeile noch steckten, und die Frage stand in der nächsten Aufnahme immer noch da.
// Läuft im selben Rahmen wie tests/handy.js mit eigener Beispiel-Datenbank.
import { starten, oeffne, layoutFehler, GROESSEN, PRUEF } from './handy.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** @returns {Promise<{ geprueft: number, fehler: string[], log: string[] }>} */
export async function pruefeAblauf({ host = document.body, url = '../index.html', halt = null } = {}) {
  const app = await starten(host, url), w = app.w, doc = app.doc, fehler = [], log = [];
  let geprueft = 0, nr = 0, fall = '';
  try {
    const { DartDetector } = await app.imp('js/vision/detector.js'), { camera } = await app.imp('js/vision/camera.js'), { matches } = await app.imp('js/data/repo.js');
    const { settings } = await app.imp('js/state.js'), x01 = await app.imp('js/core/x01.js'), { parseLabel } = await app.imp('js/core/board.js');
    (await app.imp('js/core/bot.js')).Bot.prototype.throwDart = () => ({ ...parseLabel('S1'), source: 'bot' }); // der Bot soll nicht zufällig ausmachen
    await settings.set('collectRounds', 'off'); await settings.set('speech', false);
    // Erkennung ersetzt: meldet, was in der Schlange steht; Runden, Warten aufs Ziehen und Merken bleiben die echten Funktionen
    let schlange = [], det = null, id = 0, bilder = 0;
    const P = DartDetector.prototype;
    P.process = function () {
      det = this; bilder++; this.stable = 0;
      const ev = schlange; schlange = [];
      for (const e of ev) {
        if (e.type === 'takeout') { this.round = (this.round || 0) + 1; e.round = this.round; this.awaitingTakeout = false; this.dartMem = []; } else this.dartMem.push({ id: e.id });
      }
      this.status = this.awaitingTakeout ? 'warte auf Entfernen' : 'bereit';
      return ev;
    };
    P.alternatives = () => []; P.learnDirection = () => {}; P.forget = () => {}; P.emptySnapshot = () => null;
    const start = camera.start.bind(camera);
    camera.start = async (...a) => { await start(...a); camera.startedAt = -1e6; }; // Aufwärmen und Scharfstellen überspringen

    let m = null;
    const spiel = async (name, { rest, legs = 1, bot = true, fragen = false }) => {
      fall = name; schlange = [];
      await settings.set('uncertain', fragen ? 'ask' : 'auto');
      m = x01.createMatch({ id: `ablauf${++nr}`, settings: { startScore: rest, legsToWin: legs, botSpeed: 'fast' }, players: [{ id: 'p1', name: 'Test' }, ...(bot ? [{ id: 'bot-1', name: 'Bot', isBot: true, bot: { avg: 40, personality: 'constant' } }] : [])] });
      m.inputMode = 'camera'; await matches.save(m);
      const n = bilder; await oeffne(w, `game/${m.id}`);
      for (let k = 0; k < 400 && bilder < n + 2; k++) await sleep(20);
      if (bilder < n + 2) throw new Error(`${name}: Kamera läuft nicht`);
    };
    const melde = async (...ev) => { schlange.push(...ev); for (let k = 0; k < 100 && schlange.length; k++) await sleep(20); await sleep(60); };
    const pfeil = (label, conf) => { const d = parseLabel(label); return { type: 'dart', id: ++id, conf, hit: d, board: { x: 10, y: 10 }, tip: { x: 0.5, y: 0.5 }, far: { x: 60, y: 60 }, reasons: [] }; };
    /** Pfeile im selben Bild, z. B. wirf('S20', 'D15 0.2') */
    const wirf = (...l) => melde(...l.map((t) => { const [a, c] = t.split(' '); return pfeil(a, c ? Number(c) : 0.95); }));
    const zieh = () => melde({ type: 'takeout' });
    const slots = () => [...doc().querySelectorAll('.visit .dslot')];
    const text = (e) => [...e.childNodes].find((n) => n.nodeType === 3)?.textContent.trim() || '';
    const oben = async (k, waehle) => {
      slots()[k].click(); await sleep(60);
      const box = [...doc().querySelectorAll('.modal')].pop(); if (!box) throw new Error(`${fall}: Dart ${k + 1} lässt sich nicht antippen`);
      waehle(box); await sleep(80);
    };
    const setze = (k, label) => oben(k, (box) => {
      const mult = { S: 1, D: 2, T: 3 }[/\d/.test(label) ? label[0] : ''];
      if (mult > 1) box.querySelector(`.pad .mods button[data-m="${mult}"]`).click();
      [...box.querySelectorAll('.pad .nums button')].find((b) => b.textContent === (mult ? label.slice(1) : label)).click();
    });
    const loesche = (k) => oben(k, (box) => [...box.querySelectorAll('button')].find((b) => b.textContent.includes('Dart löschen')).click());
    const stand = async () => {
      const mt = await matches.get(m.id), st = x01.replay(mt);
      return { aktiv: doc().querySelector('.pcard.active .name span')?.textContent || '–', darts: slots().filter((e) => !e.classList.contains('empty')).map(text).join(' ') || '–', rest: st.current.rem[0], legs: st.legsTotal[0],
        legsText: [...doc().querySelectorAll('.pcard *')].find((e) => /^Legs \d+$/.test(e.textContent))?.textContent.slice(5), fragen: doc().querySelectorAll('.pending-box, .dslot.pending').length, bot: mt.legs.flatMap((l) => l.visits).filter((v) => v.p === 1).length, wartet: !!det.awaitingTakeout, seite: w.location.hash.split('/')[1],
        bust: !!doc().querySelector('.visit .vsum')?.textContent.startsWith('Bust') };
    };
    /** Stand prüfen: nur die genannten Angaben */
    const soll = async (schritt, erwartet) => {
      const s = await stand(); geprueft++; log.push(`${fall}, ${schritt}: ${JSON.stringify(s)}`);
      for (const [k, v] of Object.entries(erwartet)) if (s[k] !== v) fehler.push(`${fall}, ${schritt}: ${k} ${JSON.stringify(s[k])} statt ${JSON.stringify(v)}`);
    };
    const botFertig = async () => { for (let k = 0; k < 300; k++) { const s = await stand(); if (s.bot && s.aktiv === 'Test') return; await sleep(40); } };

    // 1) der gemeldete Fall
    await spiel('Rest 60', { rest: 60 });
    await wirf('Miss 0.07', 'D20 0.55'); await soll('zwei Pfeile', { darts: 'Miss D20', rest: 20, fragen: 0 });
    await wirf('D15 0.18'); await soll('dritter überwirft, ohne Frage', { darts: 'Miss D20 D15', bust: true, fragen: 0, aktiv: 'Test', wartet: true, bot: 0 });
    await setze(0, 'D20'); await soll('Dart 1 → D20 überwirft', { darts: 'D20 D20', bust: true, fragen: 0, aktiv: 'Test', wartet: true, bot: 0 });
    await sleep(1500); await soll('Bot wartet auf das Ziehen', { darts: 'D20 D20', aktiv: 'Test', wartet: true, bot: 0 });
    await setze(1, 'Miss'); await soll('Dart 2 → Miss, der dritte Pfeil ist noch da', { darts: 'D20 Miss D15', bust: true, aktiv: 'Test', bot: 0, wartet: true });
    await setze(2, 'Miss'); await soll('Dart 3 → Miss', { darts: 'D20 Miss Miss', bust: false, rest: 20, aktiv: 'Test', bot: 0, wartet: true });
    await zieh(); await soll('gezogen: Bot ist dran', { aktiv: 'Bot', fragen: 0, wartet: false });
    await botFertig(); await soll('nächste Aufnahme leer', { aktiv: 'Test', darts: '–', rest: 20, fragen: 0 });
    await wirf('S4 0.2'); await soll('nächste Aufnahme, erster Pfeil', { darts: 'S4', rest: 16, fragen: 0 });

    // 2) ein Pfeil doppelt gezählt: löschen, der vierte Fund rückt nach
    await spiel('Doppelfund', { rest: 501 });
    await wirf('S20', 'Miss 0.07', 'Miss 0.55', 'S5'); await soll('vier Funde', { darts: 'S20 Miss Miss', rest: 481, wartet: true });
    await loesche(2); await soll('Dart 3 gelöscht', { darts: 'S20 Miss S5', rest: 476, aktiv: 'Test', bot: 0, wartet: true });
    await zieh(); await botFertig(); await soll('nächste Aufnahme leer', { darts: '–', rest: 476 });

    // 3) Bust durch einen unsicheren Pfeil, nach der Korrektur geht die Aufnahme weiter
    await spiel('Bust falsch', { rest: 22 });
    await wirf('S1'); await wirf('S20 0.2'); await soll('überwirft', { darts: 'S1 S20', bust: true, fragen: 0, wartet: true, aktiv: 'Test' });
    await setze(1, 'S5'); await soll('korrigiert, wieder offen', { darts: 'S1 S5', rest: 16, bust: false, wartet: false, aktiv: 'Test' });
    await wirf('S2 0.3'); await soll('dritter Pfeil zählt', { darts: 'S1 S5 S2', rest: 14, wartet: true });
    await zieh(); await botFertig(); await soll('nächste Aufnahme leer', { darts: '–', rest: 14, fragen: 0 });

    // 4) Leg durch einen unsicheren Pfeil beendet
    await spiel('Leg falsch beendet', { rest: 40, legs: 2 });
    await wirf('D20 0.2'); await soll('Leg gewonnen, Aufnahme bleibt stehen', { darts: 'D20', legs: 1, fragen: 0, aktiv: 'Test', wartet: true, bot: 0 });
    await setze(0, 'S20'); await soll('korrigiert, Leg läuft weiter', { darts: 'S20', legs: 0, rest: 20, aktiv: 'Test', wartet: false });
    await wirf('D10 0.3'); await soll('richtig beendet', { darts: 'S20 D10', legs: 1, wartet: true, bot: 0 });
    await zieh(); await soll('neues Leg', { legs: 1, rest: 40, wartet: false, fragen: 0 });

    // 5) Match durch einen unsicheren Pfeil beendet; auch vom Ergebnis gibt es einen Weg zurück
    await spiel('Match falsch beendet', { rest: 40 });
    await wirf('D20 0.2'); await sleep(2900); await soll('Pfeile stecken: noch im Spiel', { seite: 'game', darts: 'D20', wartet: true, fragen: 0, legsText: '1' });
    // „Match beendet“ mit dem Knopf „Ergebnis“ gibt es nur hier: passt es auf jedes Handy?
    for (const [b, hoch] of GROESSEN) {
      app.fr.style.width = `${b}px`; app.fr.style.height = `${hoch}px`; await sleep(120); geprueft++;
      if (![...doc().querySelectorAll('.checkout button')].some((e) => e.textContent === 'Ergebnis')) fehler.push(`${b}×${hoch}: Knopf „Ergebnis“ fehlt`);
      for (const f of layoutFehler(doc())) fehler.push(`Match beendet, ${b}×${hoch}: ${f}`);
      if (halt) await halt(`${b}x${hoch}`);
    }
    app.fr.style.width = '390px'; app.fr.style.height = '844px';
    await setze(0, 'S20'); await soll('korrigiert, Match läuft weiter', { seite: 'game', darts: 'S20', rest: 20, aktiv: 'Test', wartet: false });
    await wirf('D10 0.3'); await zieh(); await sleep(300); await soll('gezogen: Ergebnis', { seite: 'match', rest: 0 });
    [...doc().querySelectorAll('button')].find((b) => b.textContent.includes('Letzter Dart falsch'))?.click(); await sleep(600);
    await soll('letzter Dart zurückgenommen', { seite: 'game', darts: 'S20', rest: 20 });

    // 6) Einstellung „Nachfragen“: wartender Pfeil verfällt, wenn eine Korrektur die Aufnahme beendet
    await spiel('Nachfragen', { rest: 60, fragen: true });
    await wirf('Miss'); await wirf('D20'); await wirf('D15 0.18'); await soll('dritter wartet', { darts: 'Miss D20 D15', fragen: 1, rest: 20, bot: 0 });
    await setze(0, 'D20'); await soll('Korrektur überwirft', { darts: 'D20 D20', bust: true, fragen: 0, aktiv: 'Test', wartet: true, bot: 0 });
    await zieh(); await soll('gezogen: Bot, keine Frage', { aktiv: 'Bot', fragen: 0 });
    await botFertig(); await soll('nächste Aufnahme leer', { darts: '–', rest: 60, fragen: 0 });
    await wirf('S7 0.2'); await zieh(); await soll('Nachfragen fragt weiter', { fragen: 2, rest: 60 });
  } finally {
    app.ende(); app.fr.remove();
    await new Promise((r) => { const q = indexedDB.deleteDatabase(PRUEF); q.onsuccess = q.onerror = q.onblocked = r; });
  }
  return { geprueft, fehler, log };
}
