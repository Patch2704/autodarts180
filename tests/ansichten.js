// Prüft kleine Abläufe rund ums Spiel (seit v81): Neues Spiel, Revanche, Töne, Kalibrierung löschen und speichern, Fenster. Echte App im
// Rahmen mit eigener Beispiel-Datenbank (tests/handy.js). Jede Funktion liefert eine Liste von Fehlern (leer = gut).
import { oeffne, waehleDatei } from './handy.js';
import { mitApp } from './daten.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bis = async (fn, ms = 4000) => { for (const t = performance.now(); performance.now() - t < ms;) { if (await fn()) return true; await sleep(20); } return false; };
const knopf = (doc, t) => [...doc().querySelectorAll('button')].filter((b) => b.textContent.trim() === t).pop();
const tippe = (w, feld, wert) => { feld.value = wert; feld.dispatchEvent(new w.Event('input', { bubbles: true })); feld.dispatchEvent(new w.Event('change', { bubbles: true })); };
/** Knopf drücken und das Match liefern, das danach geöffnet wird */
const neuesMatch = async ({ w, doc, matches }, text) => {
  const vorher = w.location.hash; knopf(doc, text).click();
  await bis(() => w.location.hash !== vorher && w.location.hash.startsWith('#/game/'));
  return matches.get(w.location.hash.split('/')[2]);
};

/** Punkt 12: Der Startwert ist immer eine ganze Zahl, sonst ist das Leg nie zu beenden */
export function pruefeStartwert(url = '../index.html') {
  return mitApp(url, async (a) => {
    const { app, w, doc, matches, soll } = a, { settings } = await app.imp('js/state.js'), x01 = await app.imp('js/core/x01.js'), { parseLabel } = await app.imp('js/core/board.js');
    const S = { startScore: 501, inMode: 'straight', outMode: 'double', bullIsDouble: true, legsToWin: 1, setsToWin: 1, inputMode: 'manual', participants: [{ id: 'p2' }] };
    const feld = () => doc().querySelector('input[type=number]');
    for (const [ein, aus] of [['100.5', 100], ['1.9', 2], ['0.5', 2], ['', 501], ['20000', 9999], ['170', 170]]) {
      await settings.set('lastSetup', S); await oeffne(w, 'setup'); knopf(doc, 'Individuell').click(); tippe(w, feld(), ein);
      soll(`Eingabe „${ein}“: im Feld steht`, feld().value, String(aus));
      soll(`Eingabe „${ein}“: gespielt wird`, (await neuesMatch(a, 'Match starten')).settings.startScore, aus);
    }
    // aus einer früheren Version gespeichert
    await settings.set('lastSetup', { ...S, startScore: 100.5 }); await oeffne(w, 'setup');
    soll('gespeicherte 100,5: im Feld steht', feld().value, '100');
    const m = await neuesMatch(a, 'Match starten'); soll('gespeicherte 100,5: gespielt wird', m.settings.startScore, 100);
    for (const l of ['T20', 'D20']) x01.addDart(m, parseLabel(l)); soll('T20 D20 beendet das Match', m.status, 'finished');
    // Revanche zu einem alten Match mit 100,5
    const alt = x01.createMatch({ id: 'alt', settings: S, players: [{ id: 'p2', name: 'Test' }] }); alt.settings.startScore = 100.5; await matches.save(alt);
    await oeffne(w, 'match/alt'); soll('Revanche', (await neuesMatch(a, 'Revanche')).settings.startScore, 100);
  });
}

/** Seit v82: Auch Legs und Sets sind ganze Zahlen; im Feld steht, was gespielt wird (2,5 hieß schon immer: bis 3) */
export function pruefeLegsSets(url = '../index.html') {
  return mitApp(url, async (a) => {
    const { app, w, doc, matches, soll } = a, { settings } = await app.imp('js/state.js'), x01 = await app.imp('js/core/x01.js'), { parseLabel } = await app.imp('js/core/board.js');
    const S = { startScore: 40, inMode: 'straight', outMode: 'double', bullIsDouble: true, legsToWin: 1, setsToWin: 1, inputMode: 'manual', participants: [{ id: 'p2' }] };
    const feld = (k) => doc().querySelectorAll('input[type=number]')[k], eigene = (k) => [...doc().querySelectorAll('button')].filter((b) => b.textContent.trim() === 'First to …')[k - 1];
    /** so viele Legs braucht der Sieg wirklich */
    const legs = (m) => { let n = 0; while (m.status !== 'finished' && n < 99) { x01.addDart(m, parseLabel('D20')); n++; } return n; };
    for (const [k, name, key] of [[1, 'Legs', 'legsToWin'], [2, 'Sets', 'setsToWin']]) {
      for (const [ein, aus] of [['2.5', 3], ['0.5', 1], ['', 1], ['-4', 1], ['4', 4], ['12', 12]]) {
        await settings.set('lastSetup', S); await oeffne(w, 'dashboard'); await oeffne(w, 'setup'); eigene(k).click(); tippe(w, feld(k), ein);
        soll(`${name} „${ein}“: im Feld steht`, feld(k).value, String(aus));
        const m = await neuesMatch(a, 'Match starten'); soll(`${name} „${ein}“: gespeichert`, m.settings[key], aus); soll(`${name} „${ein}“: gespielte Legs bis zum Sieg`, legs(m), aus);
      }
      // aus einer früheren Version: gespeicherte Auswahl und Revanche
      await settings.set('lastSetup', { ...S, [key]: 2.5 }); await oeffne(w, 'dashboard'); await oeffne(w, 'setup');
      soll(`${name}, gespeicherte 2,5: im Feld steht`, feld(k).value, '3');
      soll(`${name}, gespeicherte 2,5: gespielt wird`, (await neuesMatch(a, 'Match starten')).settings[key], 3);
      const alt = x01.createMatch({ id: 'alt' + k, settings: S, players: [{ id: 'p2', name: 'Test' }] }); alt.settings[key] = 2.5; await matches.save(alt);
      await oeffne(w, 'match/alt' + k); soll(`${name}, Revanche zu 2,5`, (await neuesMatch(a, 'Revanche')).settings[key], 3);
    }
  });
}

/** Punkt 13: Der adaptive Bot richtet sich vor jedem Match neu nach den letzten 5 Matches, auch bei der Revanche */
export function pruefeAdaptiv(url = '../index.html') {
  return mitApp(url, async (a) => {
    const { app, w, doc, matches, soll } = a, { settings } = await app.imp('js/state.js'), x01 = await app.imp('js/core/x01.js'), { parseLabel } = await app.imp('js/core/board.js');
    let nr = 0; const jetzt = Date.now();
    /** beendetes Match von p1 mit genau diesem Average: ein Leg in drei Darts */
    const mitAverage = async (avg) => {
      const m = x01.createMatch({ id: `av${++nr}`, settings: { startScore: avg, outMode: 'straight', legsToWin: 1 }, players: [{ id: 'p1', name: 'Mensch' }] });
      const drittel = { 30: 'S10', 45: 'S15', 90: 'T10', 180: 'T20' }[avg]; for (let k = 0; k < 3; k++) x01.addDart(m, parseLabel(drittel));
      m.createdAt = jetzt + nr; await matches.save(m);
    };
    const bot = (adaptive) => ({ isBot: true, name: 'Bot 60', bot: { avg: 60, personality: 'constant', adaptive } });
    const S = { startScore: 501, inMode: 'straight', outMode: 'double', bullIsDouble: true, legsToWin: 1, setsToWin: 1, inputMode: 'manual' };
    const werte = (m) => m.players.filter((p) => p.isBot).map((p) => `${p.name} ${p.bot.avg}`).join(', ');
    const setup = async (participants) => { if (participants) await settings.set('lastSetup', { ...S, participants }); await oeffne(w, 'dashboard'); await oeffne(w, 'setup'); };
    const zeile = () => [...doc().querySelectorAll('.list-item')].filter((e) => /Ziel-Average/.test(e.textContent)).map((e) => `${e.querySelector('.title').textContent} · ${/Ziel-Average (.*)$/.exec(e.querySelector('.sub').textContent)[1]}`).join(', ');

    for (let k = 0; k < 5; k++) await mitAverage(45);
    await setup([{ id: 'p1' }, bot(true), bot(false)]);
    soll('Neues Spiel zeigt den angepassten Wert', zeile(), 'Bot 45 · 45 (adaptiv), Bot 60 · 60');
    const erstes = await neuesMatch(a, 'Match starten'); soll('Match startet damit', werte(erstes), 'Bot 45 45, Bot 60 60');
    for (let k = 0; k < 5; k++) await mitAverage(90);
    await setup(); soll('nach 5 besseren Matches, ohne neu auszuwählen', zeile(), 'Bot 90 · 90 (adaptiv), Bot 60 · 60');
    soll('Match startet damit', werte(await neuesMatch(a, 'Match starten')), 'Bot 90 90, Bot 60 60');
    await oeffne(w, `match/${erstes.id}`); soll('Revanche zum Match mit 45', werte(await neuesMatch(a, 'Revanche')), 'Bot 90 90, Bot 60 60');
    for (let k = 0; k < 5; k++) await mitAverage(180);
    await setup(); soll('höchstens 120', zeile(), 'Bot 120 · 120 (adaptiv), Bot 60 · 60');
    // Spieler erst nach dem Bot ausgewählt, dann einer ohne beendete Matches
    await setup([bot(true)]); soll('ohne Menschen bleibt der Wert', zeile(), 'Bot 60 · 60 (adaptiv)');
    await app.imp('js/data/repo.js').then(({ players }) => players.save({ id: 'neu', name: 'Neuling', avatar: null, createdAt: jetzt }));
    await setup([{ id: 'neu' }, bot(true)]); soll('Spieler ohne Matches: Wert bleibt', zeile(), 'Bot 60 · 60 (adaptiv)');
    await setup([bot(true)]); knopf(doc, 'Neuling').click(); await sleep(30); soll('Neuling dazu', zeile(), 'Bot 60 · 60 (adaptiv)');
    await setup([bot(true)]); [...doc().querySelectorAll('button')].find((b) => /^Maximilian/.test(b.textContent.trim())).click(); await sleep(30); soll('Spieler nach dem Bot ausgewählt', zeile(), 'Bot 120 · 120 (adaptiv)');
    // neu hinzugefügt: Meldung nennt denselben Wert
    await setup([{ id: 'p1' }]); [...doc().querySelectorAll('label')].find((l) => /^Adaptiv/.test(l.textContent)).querySelector('input').click(); knopf(doc, 'Bot hinzufügen').click(); await sleep(50);
    soll('hinzugefügt', zeile(), 'Bot 120 · 120 (adaptiv)');
    soll('Meldung', [...doc().querySelectorAll('.toast')].pop()?.textContent, 'Adaptiver Bot: Average 120 (angepasst an Maximilian-Alexander von Hohenstein)');
  });
}

/** Punkt 14: Zum gewonnenen Leg gehört der Ton „Checkout“, danach „Leg“ bzw. „Set“; jeder lässt sich einzeln abschalten */
export function pruefeToene(url = '../index.html') {
  return mitApp(url, async ({ app, w, doc, matches, soll }) => {
    const { settings } = await app.imp('js/state.js'), x01 = await app.imp('js/core/x01.js'), { parseLabel } = await app.imp('js/core/board.js');
    // Töne an der ersten Tonhöhe erkennen, wie sie wirklich gestartet werden; stumm bleibt es trotzdem (Lautstärke 0)
    const ERSTER = { 659: 'checkout', 392: 'leg', 523: 'highFinish', 880: 'hit' }; let toene = [];
    const start = w.OscillatorNode.prototype.start || w.AudioScheduledSourceNode.prototype.start, basis = w.AudioScheduledSourceNode.prototype;
    basis.start = function (t) { toene.push([Math.round(this.frequency.value), performance.now()]); return start.call(this, t); };
    await settings.set('volume', 0); await settings.set('speech', false);
    /** Leg mit diesem Wurf beenden und hören, was der Reihe nach kommt: je Klang der erste Ton */
    const hoere = async (rest, wurf, { aus = [], sets = 1, legs = 2 } = {}) => {
      await settings.set('sounds', !aus.includes('alle')); await settings.set('soundEvents', Object.fromEntries(aus.map((k) => [k, false])));
      const m = x01.createMatch({ id: `ton${rest}${wurf.join('')}${aus.join('')}${sets}${legs}`, settings: { startScore: rest, outMode: 'double', legsToWin: legs, setsToWin: sets }, players: [{ id: 'p2', name: 'Test' }] });
      for (const l of wurf.slice(0, -1)) x01.addDart(m, parseLabel(l)); m.inputMode = 'manual'; await matches.save(m);
      await oeffne(w, `game/${m.id}`); toene = [];
      const letzter = wurf[wurf.length - 1], pad = doc().querySelector('.pad');
      pad.querySelector(`.mods button[data-m="${{ D: 2, T: 3 }[letzter[0]]}"]`).click(); [...pad.querySelectorAll('.nums button')].find((b) => b.textContent === letzter.slice(1)).click();
      await sleep(900);
      const folge = []; let zuletzt = -1e9; for (const [f, t] of toene) { if (t - zuletzt > 60 && ERSTER[f]) folge.push([ERSTER[f], t]); zuletzt = t; }
      return { folge: folge.map((x) => x[0]).join(' '), abstand: folge.length > 1 ? folge[1][1] - folge[0][1] : 0, anzahl: toene.length };
    };
    const leg = await hoere(40, ['D20']);
    soll('Leg mit 40: Töne der Reihe nach', leg.folge, 'checkout leg'); soll('nacheinander, nicht übereinander', leg.abstand >= 350 && leg.abstand < 800, true); soll('Leg mit 40: Anzahl Töne', leg.anzahl, 6);
    soll('Leg mit 98', (await hoere(98, ['T20', 'D19'])).folge, 'checkout leg');
    const set = await hoere(40, ['D20'], { sets: 2, legs: 1 }); soll('Set gewonnen', [set.folge, set.anzahl], ['checkout leg', 7]); // „Set“ beginnt wie „Leg“, hat aber vier Töne
    soll('ab 100 Punkten nur „High Finish“', (await hoere(100, ['T20', 'D20'])).folge, 'highFinish');
    const ohneC = await hoere(38, ['D19'], { aus: ['checkout'] }); soll('Checkout abgeschaltet', [ohneC.folge, ohneC.anzahl], ['leg', 3]);
    const ohneL = await hoere(36, ['D18'], { aus: ['leg'] }); soll('Leg abgeschaltet', [ohneL.folge, ohneL.anzahl], ['checkout', 3]);
    soll('alle Töne aus', (await hoere(34, ['D17'], { aus: ['alle'] })).anzahl, 0);
    await oeffne(w, 'dashboard');
  });
}

const modal = (doc) => doc().querySelector('.modal');
const drueckeImDialog = async (doc, text) => { const b = [...(modal(doc)?.querySelectorAll('button') || [])].find((x) => x.textContent.trim() === text); if (!b) return false; b.click(); await sleep(120); return true; };

/** Punkt 16: „Kalibrierung löschen“ fragt nach wie die anderen Löschknöpfe */
export function pruefeKalibrierungLoeschen(url = '../index.html') {
  return mitApp(url, async ({ app, w, doc, db, soll }) => {
    const da = async () => !!(await db.getKV('calibration', null));
    const loeschen = async () => { [...doc().querySelectorAll('.switch-row')].find((e) => /^Kamerakalibrierung/.test(e.textContent)).querySelector('button.danger').click(); await sleep(120); };
    let geladen = 0; const neu = new Promise((r) => { app.fr.addEventListener('load', () => { geladen++; r(true); }, { once: true }); });
    await oeffne(w, 'settings');
    await loeschen(); soll('es wird gefragt', !!modal(doc), true);
    await drueckeImDialog(doc, 'Abbrechen'); soll('abgebrochen: Kalibrierung da, nicht neu geladen, Dialog zu', [await da(), geladen, !!modal(doc)], [true, 0, false]);
    await loeschen(); doc().querySelector('.modal-back')?.click(); await sleep(120); soll('daneben getippt: Kalibrierung da', [await da(), geladen], [true, 0]);
    await loeschen(); soll('Knopf „Löschen“', await drueckeImDialog(doc, 'Löschen'), true);
    soll('danach lädt die App neu', await Promise.race([neu, sleep(5000).then(() => false)]), true);
    const { db: db2 } = await app.imp('js/data/db.js'); soll('Kalibrierung ist weg, Spieler sind noch da', [await db2.getKV('calibration', null), (await db2.all('players')).length], [null, 3]);
  });
}

/** Seit v82: Wer eine Ansicht mit offenem Fenster verlässt (zurückwischen), nimmt das Fenster nicht mit; es gilt als abgebrochen */
export function pruefeFensterVerlassen(url = '../index.html') {
  return mitApp(url, async ({ app, w, doc, db, matches, soll }) => {
    const m = (await matches.finished())[0], offen = () => [...doc().querySelectorAll('.modal')].map((e) => e.querySelector('h2')?.textContent);
    const stand = async () => [(await db.all('players')).length, (await db.all('matches')).length, !!(await db.getKV('calibration', null))], vorher = await stand();
    let geladen = 0; app.fr.addEventListener('load', () => { geladen++; });
    const druecke = (t) => () => { const b = [...doc().querySelectorAll('button')].find((x) => x.textContent.trim() === t || x.title === t); if (!b) throw new Error(`Knopf „${t}“ fehlt`); b.click(); };
    const faelle = [
      ['Einstellungen, alles löschen', 'settings', druecke('Alle Daten löschen'), 'Bestätigen'],
      ['Einstellungen, Kalibrierung löschen', 'settings', () => [...doc().querySelectorAll('.switch-row')].find((e) => /^Kamerakalibrierung/.test(e.textContent)).querySelector('button.danger').click(), 'Bestätigen'],
      ['Einstellungen, Sicherung importieren', 'settings', () => waehleDatei(doc(), JSON.stringify({ app: 'Autodarts180', format: 1, players: [{ id: 'fremd', name: 'Fremd' }], matches: [] })), 'Sicherung importieren'],
      ['Match löschen', `match/${m.id}`, () => doc().querySelector('#main button.danger').click(), 'Bestätigen'],
      ['Spieler löschen', 'player/p1', druecke('Löschen'), 'Bestätigen'],
      ['Spieler bearbeiten', 'player/p1', druecke('Bearbeiten'), 'Spieler bearbeiten'],
      ['Menü „Mehr“', 'stats', druecke('Mehr'), 'Menü'],
    ];
    if (w.location.hash !== '#/dashboard') await oeffne(w, 'dashboard');
    for (const [name, weg, auf, titel] of faelle) {
      await oeffne(w, weg);
      auf(); await bis(() => offen().length); soll(`${name}: Fenster ist offen`, offen(), [titel]);
      const zuletzt = doc().querySelector('#main > .view'); w.history.back(); await bis(() => doc().querySelector('#main > .view') !== zuletzt); await sleep(150);
      soll(`${name}, zurückgewischt: Ansicht und Fenster`, [w.location.hash, offen()], ['#/dashboard', []]);
    }
    soll('nichts gelöscht, nichts importiert, nicht neu geladen', [await stand(), geladen], [vorher, 0]);
    // ein Fenster der neuen Ansicht bleibt offen, und das Menü führt weiter ans Ziel
    druecke('Mehr')(); await sleep(50); const ziel = [...doc().querySelectorAll('.modal a')].find((x) => /Einstellungen/.test(x.textContent)); ziel.click(); await bis(() => /Einstellungen/.test(doc().querySelector('#main h1')?.textContent)); await sleep(100);
    soll('Menü → Einstellungen', [w.location.hash, offen()], ['#/settings', []]);
    druecke('Alle Daten löschen')(); await sleep(400); soll('Fenster der neuen Ansicht bleibt offen', offen(), ['Bestätigen']);
    await drueckeImDialog(doc, 'Abbrechen'); soll('und lässt sich schließen', offen(), []);
  });
}

/** Punkt 24: Eine viel schlechtere Kalibrierung ersetzt die gespeicherte nicht ohne Warnung */
export function pruefeKalibrierungWarnung(url = '../index.html') {
  return mitApp(url, async ({ app, w, doc, db, soll }) => {
    const { calibration } = await app.imp('js/state.js');
    const kal = () => db.getKV('calibration', null), text = () => (modal(doc)?.innerText || '').replace(/\u00a0/g, ' ');
    await calibration.clear(); await oeffne(w, 'camera');
    [...doc().querySelectorAll('.cam-empty button')][0].click(); await bis(() => knopf(doc, 'Kontur folgt: an') && !knopf(doc, 'Kontur folgt: an').disabled && doc().querySelector('.cam-stage video')?.videoWidth); await sleep(200);
    knopf(doc, 'Kontur folgt: an').click(); // sonst wandert die Kontur zwischen zwei Messungen
    /** „Kalibrierung speichern“ drücken; liefert, ob gefragt wird */
    const speichern = async () => { const v = (await kal())?.createdAt; knopf(doc, 'Kalibrierung speichern').click(); await bis(async () => !!modal(doc) || (await kal())?.createdAt !== v); await sleep(60); return !!modal(doc); };
    soll('erste Kalibrierung: keine Frage', await speichern(), false);
    const erste = await kal(), q = erste?.quality; soll('Qualität ist gemessen', q >= 0 && q < 0.8, true);
    const alt = async (quality) => { await calibration.save({ ...erste, quality, label: 'die gute' }); return `${Math.round(quality * 100)} %`; };
    const prozent = `${Math.round(q * 100)} %`;
    await alt(q + 0.05); soll('5 Punkte schlechter: keine Frage', [await speichern(), (await kal()).label === 'die gute'], [false, false]);
    await alt(Math.max(0, q - 0.3)); soll('besser: keine Frage', await speichern(), false);
    const gut = await alt(q + 0.15); soll('15 Punkte schlechter: es wird gewarnt', await speichern(), true);
    soll('die Warnung nennt beide Werte', text().includes(prozent) && text().includes(gut), true);
    soll('noch nichts ersetzt', (await kal()).label, 'die gute');
    await drueckeImDialog(doc, 'Abbrechen'); soll('abgebrochen: die gute bleibt', [(await kal()).label, !!modal(doc)], ['die gute', false]);
    await speichern(); await oeffne(w, 'dashboard'); await sleep(150); soll('Ansicht bei offener Warnung verlassen: die gute bleibt', [(await kal()).label, !!modal(doc)], ['die gute', false]);
    await oeffne(w, 'camera'); [...doc().querySelectorAll('.cam-empty button')][0]?.click(); await bis(() => knopf(doc, 'Kalibrierung speichern') && !knopf(doc, 'Kalibrierung speichern').disabled); await sleep(200);
    soll('wieder: es wird gewarnt', await speichern(), true); await drueckeImDialog(doc, 'Trotzdem speichern'); await sleep(200);
    soll('„Trotzdem speichern“ ersetzt sie', (await kal()).label === 'die gute', false);
    await oeffne(w, 'dashboard');
  });
}
