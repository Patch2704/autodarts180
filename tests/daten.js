// Prüft Sicherung, Import, Verwerfen und die Datenbank (seit v78). Läuft wie tests/handy.js in Rahmen mit eigener
// Beispiel-Datenbank, echte Spieler und Spiele bleiben unberührt. Jede Funktion liefert eine Liste von Fehlern (leer = gut).
import { starten, oeffne, waehleDatei, PRUEF } from './handy.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STORES = ['players', 'matches', 'kv', 'samples'];
const loeschen = () => new Promise((r) => { const q = indexedDB.deleteDatabase(PRUEF); q.onsuccess = q.onerror = q.onblocked = r; });

/** App im Rahmen starten, fn ausführen, aufräumen (auch für tests/ansichten.js) */
export async function mitApp(url, fn) {
  const app = await starten(document.body, url), fehler = [];
  try {
    const { db } = await app.imp('js/data/db.js'), { matches } = await app.imp('js/data/repo.js');
    let letzter = 'Start';
    const soll = (was, ist, erwartet) => { letzter = was; const a = JSON.stringify(ist), b = JSON.stringify(erwartet); if (a !== b) fehler.push(`${was}: ${a} statt ${b}`); };
    // Lädt sich die App unerwartet neu, antwortet ihre alte Datenbank nie: nicht ewig warten
    const zuLange = sleep(30000).then(() => { fehler.push(`hängt nach „${letzter}“`); });
    await Promise.race([zuLange, fn({ app, w: app.w, doc: app.doc, db, matches, soll })]);
  } catch (e) { fehler.push(`Abbruch: ${e.message}`); } finally { app.ende(); app.fr.remove(); await loeschen(); }
  return fehler;
}
const zahl = async (db) => Object.fromEntries(await Promise.all(STORES.map(async (s) => [s, (await db.all(s)).length])));

/** Leerer Rahmen, in dem nur die Datenbank der App läuft (ohne Oberfläche) */
async function nurDaten(url) {
  const fr = document.createElement('iframe'); fr.name = PRUEF; fr.style.display = 'none'; document.body.append(fr);
  const { db } = await fr.contentWindow.eval(`import('${new URL('js/data/db.js', new URL(url, location.href)).href}')`);
  if (db.name !== PRUEF) throw new Error('Prüfung würde die echte Datenbank benutzen');
  return { fr, db };
}

/** Punkt 1: Beschädigte Sicherung oder Abbruch beim Einspielen – der alte Stand bleibt vollständig */
export async function pruefeImport(url = '../index.html') {
  const fehler = await mitApp(url, async ({ app, db, doc, w, soll }) => {
    const sich = await db.exportAll(), vorher = await zahl(db);
    const defekt = { 'Spiel ohne Kennung': (d) => delete d.matches[1].id, 'Spiel ohne Legs': (d) => delete d.matches[1].legs, 'Dart ohne Punkte': (d) => delete d.matches[0].legs[0].visits[0].darts[0].score, 'Spieler ohne Namen': (d) => delete d.players[0].name, 'Spiele fehlen als Liste': (d) => { d.matches = {}; }, 'fremde Datei': (d) => { d.app = 'x'; }, 'leere Sicherung': (d) => STORES.forEach((s) => delete d[s]) };
    for (const [name, mache] of Object.entries(defekt)) for (const replace of [true, false]) {
      const d = structuredClone(sich); mache(d); d.players?.push?.({ id: 'neu', name: 'Neu' });
      let err = ''; try { await db.importAll(d, { replace }); } catch (e) { err = e.message; }
      soll(`${name}, ${replace ? 'Ersetzen' : 'Zusammenführen'}: abgelehnt`, !!err, true);
      soll(`${name}, ${replace ? 'Ersetzen' : 'Zusammenführen'}: Daten danach`, await zahl(db), vorher);
      await db.importAll(sich, { replace: true }); await db.del('players', 'neu');
    }
    // die eigene, heile Sicherung geht, mit allen Beispielspielen (laufend, beendet, Bot, drei Spieler)
    await db.importAll({ ...sich, players: sich.players.slice(0, 1) }, { replace: true });
    soll('heile Sicherung ersetzt', await zahl(db), { ...vorher, players: 1 });
    soll('Spiele unverändert', (await db.exportAll()).matches, sich.matches);
    w.location.hash = '#/history'; await sleep(600);
    soll('Historie lädt', /Fehler beim Laden/.test(doc().getElementById('main').innerText), false);
  });
  // App wird beim Ersetzen geschlossen: 400 Spiele, danach alle alten oder alle neuen
  const spiel = (id) => ({ id, status: 'running', createdAt: 1, updatedAt: 1, winner: null, settings: { startScore: 501, legsToWin: 1, setsToWin: 1, outMode: 'double', inMode: 'straight', startPlayer: 0 }, players: [{ id: 'p1', name: 'Test' }], legs: [{ set: 1, leg: 1, starter: 0, visits: [] }], corrections: [] });
  const satz = (v) => ({ app: 'Autodarts180', format: 1, players: [], matches: Array.from({ length: 400 }, (_, k) => spiel(`${v}${k}`)) });
  const stand = [];
  for (const ms of [0, 2, 5, 10, 20, 40, 80, 160]) {
    await loeschen();
    const a = await nurDaten(url); await a.db.importAll(satz('alt'), { replace: true });
    a.fr.contentWindow.neu = satz('neu'); // Import läuft im Rahmen und endet mit ihm
    a.fr.contentWindow.eval(`import('${new URL('js/data/db.js', new URL(url, location.href)).href}').then(({ db }) => db.importAll(window.neu, { replace: true })).catch(() => {})`);
    await sleep(ms); a.fr.remove(); await sleep(150);
    const b = await nurDaten(url), ids = (await b.db.all('matches')).map((m) => m.id); b.fr.remove();
    const alt = ids.filter((i) => i.startsWith('alt')).length, neu = ids.length - alt;
    stand.push(`${ms} ms: ${alt} alt, ${neu} neu`);
    if (!((alt === 400 && !neu) || (neu === 400 && !alt))) fehler.push(`beim Ersetzen nach ${ms} ms geschlossen: ${alt} alte und ${neu} neue Spiele statt 400 alte oder 400 neue`);
  }
  await loeschen();
  return Object.assign(fehler, { stand });
}

/** Punkt 2: „Abbrechen“ ändert nichts, „Zusammenführen“ lässt Einstellungen und Kalibrierung, dieselbe Datei geht noch einmal */
export async function pruefeImportDialog(url = '../index.html') {
  const knoepfe = (doc) => [...doc().querySelectorAll('.modal .m-actions button')];
  const dialog = async (doc) => { for (let k = 0; k < 50 && !doc().querySelector('.modal'); k++) await sleep(20); return knoepfe(doc).map((b) => b.textContent).join(', '); };
  const sicherung = (sich) => ({ ...sich, players: [...sich.players, { id: 'neu', name: 'Aus der Sicherung', avatar: null, createdAt: 1 }],
    kv: [{ key: 'settings', value: { volume: 11, mainPlayer: 'neu' } }, { key: 'calibration', value: { H: 'alt', createdAt: 1 } }] });
  const kurz = async (db) => ({ neu: !!(await db.get('players', 'neu')), spiele: (await db.all('matches')).length, kal: (await db.getKV('calibration'))?.createdAt, laut: (await db.getKV('settings')).volume });
  const f1 = await mitApp(url, async ({ app, db, doc, w, soll }) => {
    const text = JSON.stringify(sicherung(await db.exportAll())), vorher = await kurz(db), inp = () => doc().querySelector('input[type=file][accept*=json]');
    await oeffne(w, 'settings');
    waehleDatei(doc(), text); soll('Knöpfe', await dialog(doc), 'Abbrechen, Ersetzen, Zusammenführen');
    soll('Dialog nennt den Inhalt', /4 Spieler, 5 Spiele/.test(doc().querySelector('.modal')?.innerText || ''), true);
    knoepfe(doc)[0].click(); await sleep(250); soll('nach „Abbrechen“', await kurz(db), vorher); soll('Dialog zu', !!doc().querySelector('.modal'), false);
    soll('dieselbe Datei ist wieder wählbar', inp()?.files.length, 0);
    if (inp()) { waehleDatei(doc(), text); await dialog(doc); doc().querySelector('.modal-back')?.click(); await sleep(250); }
    soll('nach dem Tippen neben den Dialog', await kurz(db), vorher);
    if (inp()) { waehleDatei(doc(), text.slice(0, 300)); await sleep(250); }
    soll('abgeschnittene Datei: Meldung', [...doc().querySelectorAll('.toast')].some((t) => /keine Autodarts180-Sicherung oder unvollständig/.test(t.textContent)), true);
    soll('abgeschnittene Datei: kein Dialog', !!doc().querySelector('.modal'), false);
    waehleDatei(doc(), text); await dialog(doc); knoepfe(doc).find((b) => b.textContent === 'Zusammenführen')?.click(); await sleep(300);
    soll('nach „Zusammenführen“', await kurz(db), { ...vorher, neu: true });
  });
  const f2 = await mitApp(url, async ({ db, doc, w, soll }) => {
    const sich = sicherung(await db.exportAll()), vorher = await kurz(db); sich.matches = sich.matches.slice(0, 2);
    // was hier fehlt, kommt auch beim Zusammenführen aus der Sicherung
    await db.setKV('calibration', null); await db.importAll(sich); soll('Kalibrierung fehlte hier', await kurz(db), { ...vorher, neu: true, kal: 1 });
    await oeffne(w, 'settings'); waehleDatei(doc(), JSON.stringify(sich)); await dialog(doc); knoepfe(doc).find((b) => b.textContent === 'Ersetzen')?.click(); await sleep(300);
    soll('nach „Ersetzen“', await kurz(db), { neu: true, spiele: 2, kal: 1, laut: 11 });
  });
  return [...f1, ...f2];
}

/** Punkt 4: Ein verworfenes Match ist weg, auch wenn der Bot gerade wirft; „Später fortsetzen“ und Abbrechen behalten es */
export async function pruefeVerwerfen(url = '../index.html') {
  return mitApp(url, async ({ app, db, doc, w, matches, soll }) => {
    const x01 = await app.imp('js/core/x01.js'), { parseLabel } = await app.imp('js/core/board.js');
    const knopf = (t) => [...doc().querySelectorAll('.modal .m-actions button')].filter((b) => b.textContent === t).pop();
    const beenden = async (id) => { await oeffne(w, `game/${id}`); [...doc().querySelectorAll('.game-top button')].pop().click(); await sleep(120); soll(`${id}: Dialog`, /^Match beenden/.test(doc().querySelector('.modal')?.innerText || ''), true); };
    const da = async (id) => !!(await matches.get(id));
    await beenden('m3'); knopf('Verwerfen').click(); await sleep(150); knopf('Abbrechen').click(); await sleep(150);
    soll('Löschen abgebrochen: noch im Spiel', [w.location.hash, await da('m3')], ['#/game/m3', true]);
    await oeffne(w, 'dashboard'); await sleep(200); soll('danach verlassen: Match ist noch da', await da('m3'), true);
    await beenden('m3'); knopf('Später fortsetzen').click(); await sleep(500); soll('Später fortsetzen', [w.location.hash, await da('m3')], ['#/dashboard', true]);
    await beenden('m3'); knopf('Verwerfen').click(); await sleep(150); knopf('Löschen').click(); await sleep(700);
    soll('verworfen: Startseite, Match weg', [w.location.hash, await da('m3')], ['#/dashboard', false]);
    // gegen den Bot: Er ist am Zug und wirft schnell weiter, während gelöscht wird
    const m = x01.createMatch({ id: 'vb', settings: { startScore: 501, legsToWin: 3, botSpeed: 'fast' }, players: [{ id: 'p1', name: 'Test' }, { id: 'bot-1', name: 'Bot', isBot: true, bot: { avg: 40, personality: 'constant' } }] });
    m.inputMode = 'manual'; for (const l of ['S1', 'S1', 'S1']) x01.addDart(m, parseLabel(l)); await matches.save(m);
    await beenden('vb'); knopf('Verwerfen').click(); await sleep(150); knopf('Löschen').click(); await sleep(1500);
    soll('gegen den Bot verworfen: Match weg', [w.location.hash, await da('vb')], ['#/dashboard', false]);
    soll('übrige Spiele unberührt', (await db.all('matches')).map((x) => x.id).sort(), ['m1', 'm2', 'm4', 'm5']);
  });
}

/** Punkt 5: Reißt die Verbindung zur Datenbank ab oder klappt das Öffnen einmal nicht, geht es danach weiter, ohne etwas zu verlieren */
export async function pruefeVerbindung(url = '../index.html') {
  const versuch = async (fn) => { try { const r = await fn(); return r === undefined ? 'geht' : r; } catch (e) { return `Fehler ${e?.name || e}`; } };
  const speichern = (fn) => versuch(async () => { await fn(); });
  const fehler = await mitApp(url, async ({ db, doc, w, matches, soll }) => {
    // Verbindung der App mitlesen, um sie wie der Browser schließen zu können
    const P = w.IDBDatabase.prototype, echt = P.transaction; let verb = null, zahlT = 0, stoere = 0;
    P.transaction = function (...a) { verb = this; zahlT++; if (stoere) { stoere--; throw new w.DOMException('Verbindung verloren', 'UnknownError'); } return echt.apply(this, a); };
    const reisse = async () => { await db.all('players'); verb.close(); };
    const m = await matches.get('m3'); await reisse();
    soll('Speichern nach Abriss', await speichern(() => matches.save(m)), 'geht');
    await reisse(); soll('Lesen nach Abriss', (await versuch(() => db.all('matches')))?.length, 5);
    await reisse(); const sich = await versuch(() => db.exportAll()); soll('Sicherung nach Abriss', sich.matches?.length, 5);
    if (sich.matches) { await reisse(); soll('Einspielen nach Abriss', await speichern(() => db.importAll(sich, { replace: true })), 'geht'); }
    // zwei Speicherungen direkt hintereinander, beide auf der toten Verbindung: Die spätere gilt
    await reisse(); const zwei = [db.put('kv', { key: 'folge', value: 1 }), db.put('kv', { key: 'folge', value: 2 })];
    soll('zwei Speicherungen', await Promise.all(zwei.map((p) => versuch(() => p))).then((l) => l.every((x) => !/^Fehler/.test(x))), true);
    soll('die spätere gilt', await versuch(() => db.getKV('folge')), 2);
    stoere = 1; soll('ein einzelner Aussetzer', await speichern(() => matches.save(m)), 'geht');
    stoere = 2; soll('zweimal hintereinander: wird gemeldet', /^Fehler/.test(await versuch(() => matches.save(m))), true);
    stoere = 0; soll('danach geht es weiter', await speichern(() => matches.save(m)), 'geht');
    zahlT = 0; soll('Eingabefehler wird gemeldet', await versuch(() => db.put('matches', { ohne: 'id' })), 'Fehler DataError'); soll('und nicht wiederholt', zahlT, 1);
    // im Spiel: Dart nach dem Abriss wird gespeichert, ohne Fehlermeldung
    await oeffne(w, 'game/m4'); const vorher = JSON.stringify((await matches.get('m4')).legs); await reisse();
    [...doc().querySelectorAll('.pad .nums button')].find((b) => b.textContent === '7').click(); await sleep(400);
    soll('Dart im Spiel gespeichert', JSON.stringify((await matches.get('m4')).legs) !== vorher, true);
    soll('keine Fehlermeldung', [...doc().querySelectorAll('.toast')].filter((t) => /fehlgeschlagen/.test(t.textContent)).length, 0);
    P.transaction = echt;
  });
  // das Öffnen selbst klappt beim Start zweimal nicht: der nächste Zugriff versucht es neu
  const a = await nurDaten(url), F = a.fr.contentWindow.IDBFactory.prototype, auf = F.open; let nein = 2;
  F.open = function (...x) { if (!nein) return auf.apply(this, x); nein--; const q = { error: new DOMException('Verbindung verloren', 'UnknownError') }; setTimeout(() => q.onerror?.()); return q; };
  const erst = await versuch(() => a.db.all('players')), dann = await versuch(() => a.db.all('players')); a.fr.remove(); await loeschen();
  if (erst !== 'Fehler UnknownError') fehler.push(`Öffnen scheitert: ${JSON.stringify(erst)} statt einer Fehlermeldung`);
  if (!Array.isArray(dann)) fehler.push(`nächster Zugriff nach gescheitertem Öffnen: ${dann}`);
  return fehler;
}
