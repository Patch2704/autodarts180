// Prüft die Kamera im Spiel (seit v79): geht beim Verlassen immer aus, auch während sie noch startet, und startet nach einem
// Ausfall von selbst neu. Echte App im Rahmen mit eigener Beispiel-Datenbank und künstlicher Kamera (tests/handy.js).
import { starten, oeffne, layoutFehler, GROESSEN, PRUEF } from './handy.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bis = async (fn, ms = 3000) => { for (const t = performance.now(); performance.now() - t < ms;) { if (await fn()) return true; await sleep(20); } return false; };

/** App mit einer Kamera, die sich steuern lässt: verzögert öffnen, ablehnen, ohne Bild. spuren: alle je geöffneten */
async function mitKamera(url, fn) {
  const app = await starten(document.body, url), fehler = [], w = app.w, spuren = [];
  const K = { warte: 300, fehler: null, ohneBild: false, nurFrei: false, eigen: null, spuren, auf: 0 };
  try {
    const md = w.navigator.mediaDevices, echt = md.getUserMedia, leer = document.createElement('canvas'); leer.width = 1080; leer.height = 1920;
    md.getUserMedia = async (c) => {
      K.auf++; await sleep(K.warte);
      if (K.fehler) throw new w.DOMException('Kamera belegt', K.fehler);
      if (K.nurFrei && c.video.deviceId) throw new w.DOMException('nicht gefunden', 'OverconstrainedError');
      const s = K.eigen ? K.eigen() : K.ohneBild ? leer.captureStream(0) : await echt.call(md, c);
      spuren.push(...s.getVideoTracks()); return s;
    };
    const { camera } = await app.imp('js/vision/camera.js'), { matches } = await app.imp('js/data/repo.js'), { settings, calibration } = await app.imp('js/state.js');
    await settings.set('collectRounds', 'off'); await settings.set('speech', false);
    let bilder = 0; const grab = camera.grab; camera.grab = function (...a) { bilder++; return grab.apply(this, a); };
    const soll = (was, ist, erwartet) => { const a = JSON.stringify(ist), b = JSON.stringify(erwartet); if (a !== b) fehler.push(`${was}: ${a} statt ${b}`); };
    const zuLange = sleep(90000).then(() => { fehler.push('hängt'); });
    await Promise.race([zuLange, fn({ app, w, doc: app.doc, camera, calibration, matches, K, soll, bilder: () => bilder, an: () => spuren.filter((t) => t.readyState === 'live').length })]);
  } catch (e) { fehler.push(`Abbruch: ${e.message}`); } finally {
    app.ende(); spuren.forEach((t) => t.stop()); app.fr.remove();
    await new Promise((r) => { const q = indexedDB.deleteDatabase(PRUEF); q.onsuccess = q.onerror = q.onblocked = r; });
  }
  return fehler;
}

/** Punkt 7: Ansicht verlassen oder Kamera ausschalten, während sie noch startet */
export function pruefeKameraStart(url = '../index.html') {
  return mitKamera(url, async ({ w, doc, camera, calibration, K, soll, bilder, an }) => {
    const mehr = async (t) => { [...doc().querySelectorAll('.actions button')].pop().click(); await sleep(40); [...doc().querySelectorAll('.modal button')].find((b) => b.textContent === t).click(); await sleep(20); };
    const meldungen = () => [...doc().querySelectorAll('.toast')].map((t) => t.textContent);
    /** danach: Kamera aus, nichts läuft weiter, keine Meldung */
    const aus = async (was) => { await sleep(K.warte + 400); const n = bilder(); await sleep(400); soll(`${was}: laufende Kameras, Strom, Bilder danach, Meldungen`, [an(), !!camera.stream, bilder() - n, meldungen().length], [0, false, 0, 0]); };
    await oeffne(w, 'game/m5'); await sleep(60); soll('Spiel öffnet die Kamera', K.auf, 1);
    await oeffne(w, 'dashboard'); await aus('Spiel beim Start verlassen');
    await oeffne(w, 'game/m5'); await sleep(60); await mehr('Nur Tastenfeld (Kamera aus)'); await aus('„Nur Tastenfeld“ beim Start');
    await mehr('Kamera an'); await mehr('Nur Tastenfeld (Kamera aus)'); await mehr('Kamera an'); await sleep(K.warte + 600);
    const n = bilder(); await bis(() => bilder() > n, 4000); soll('an, aus, an: genau eine Kamera läuft und liefert Bilder', [an(), bilder() > n], [1, true]);
    await oeffne(w, 'dashboard'); soll('danach verlassen', an(), 0);
    // gespeicherte Kamera gibt es nicht mehr: Ausweichen auf eine andere, dabei verlassen (vor und nach dem ersten Versuch)
    const cal = { ...calibration.current }; await calibration.save({ ...cal, deviceId: 'weg', label: 'Andere Kamera' }); K.nurFrei = true;
    for (const ms of [60, K.warte + 60, 2 * K.warte + 60]) { await oeffne(w, 'game/m5'); await sleep(ms); await oeffne(w, 'dashboard'); await aus(`Ausweichkamera, nach ${ms} ms verlassen`); }
    await calibration.save(cal); K.nurFrei = false;
    K.fehler = 'NotReadableError'; await oeffne(w, 'game/m5'); await sleep(60); await oeffne(w, 'dashboard'); await aus('Fehler erst nach dem Verlassen'); K.fehler = null;
    K.ohneBild = true; await oeffne(w, 'game/m5'); await sleep(K.warte + 200); await oeffne(w, 'dashboard'); await aus('Kamera ohne erstes Bild verlassen'); K.ohneBild = false;
    await oeffne(w, 'camera'); [...doc().querySelectorAll('.cam-empty button')][0].click(); await sleep(60); await oeffne(w, 'dashboard'); await aus('Kalibrieransicht beim Start verlassen');
    await oeffne(w, 'camera'); [...doc().querySelectorAll('.cam-empty button')][0].click(); await sleep(K.warte + 900); soll('Kalibrieransicht: Kamera läuft', an(), 1);
    await oeffne(w, 'dashboard'); soll('Kalibrieransicht verlassen', an(), 0);
  });
}

/** Punkt 8: Kamera fällt im Spiel aus (weggenommen oder Bild steht) und kommt wieder, oder nicht */
export function pruefeKameraAusfall(url = '../index.html', { halt = null } = {}) {
  return mitKamera(url, async ({ app, w, doc, camera, matches, K, soll, bilder, an }) => {
    // Kamera, die rauscht wie eine echte und stehen bleiben kann
    const cv = document.createElement('canvas'), g = cv.getContext('2d'); cv.width = 1080; cv.height = 1920; let steht = false;
    const takt = setInterval(() => { if (steht) return; g.fillStyle = '#334'; g.fillRect(0, 0, 1080, 1920); for (let i = 0; i < 400; i++) { g.fillStyle = `hsl(0 0% ${40 + Math.random() * 20}%)`; g.fillRect(490 + (i % 20) * 5, 910 + Math.floor(i / 20) * 5, 5, 5); } }, 100);
    K.eigen = () => { steht = false; return cv.captureStream(10); }; K.warte = 200;
    const start = camera.start; camera.start = async function (...a) { const r = await start.apply(this, a); this.startedAt = -1e6; return r; }; // Aufwärmen überspringen
    const { DartDetector } = await app.imp('js/vision/detector.js'), P = DartDetector.prototype, rebase = P.rebase, note = P.note; let leer = 0, det = null; const ablauf = [];
    P.rebase = function (...a) { leer++; det = this; return rebase.apply(this, a); }; P.note = function (t) { ablauf.push(t); return note.call(this, t); };
    const status = () => doc().querySelector('.cam-status')?.textContent || '', ausgefallen = () => /ausgefallen/.test(status()), meldungen = () => doc().querySelectorAll('.toast').length;
    const laeuft = async (was, vorher) => { const n = bilder(); await bis(() => bilder() > n + 14 && !ausgefallen(), 12000); soll(`${was}: Kameras, Bilder kommen, Status, neue Leerbilder, Meldungen, Fenster`, [an(), bilder() > n + 14, ausgefallen(), leer - vorher, meldungen(), doc().querySelectorAll('.modal').length], [1, true, false, 0, 0, 0]); };
    try {
      await oeffne(w, 'game/m5'); await bis(() => leer > 0, 8000); soll('Spiel läuft', [an(), leer], [1, 1]);
      let v = leer; const fein = det.refFine?.canvas.width;
      await sleep(4500); soll('ohne Ausfall kein Neustart', [K.auf, ausgefallen()], [1, false]);
      camera.video.pause(); await bis(() => !camera.video.paused, 5000); await sleep(800); soll('Video nur angehalten: spielt weiter, ohne Neustart', [camera.video.paused, K.auf, ausgefallen()], [false, 1, false]);
      camera.track.stop(); soll('Status nach dem Wegnehmen', await bis(ausgefallen, 1500), true); await laeuft('Kamera weggenommen', v);
      soll('feines Bild der Scheibe bleibt', [fein > 0, det.refFine?.canvas.width === fein], [true, true]);
      steht = true; soll('Status, wenn das Bild steht', await bis(ausgefallen, 6000), true); await laeuft('Bild stand', v);
      soll('Ablauf im Export', [ablauf.filter((t) => t.startsWith('Kamera ausgefallen')), ablauf.filter((t) => t.startsWith('Kamera läuft wieder')).length], [['Kamera ausgefallen (beendet)', 'Kamera ausgefallen (steht)'], 2]);
      // eine Weile belegt: weiter versuchen, höchstens alle 5 s, ohne Meldung
      K.fehler = 'NotReadableError'; let auf = K.auf; camera.track.stop(); await sleep(400);
      // die längste Statuszeile: passt sie auf jedes Handy?
      for (const [b, hoch] of GROESSEN) {
        app.fr.style.width = `${b}px`; app.fr.style.height = `${hoch}px`; await sleep(120); soll(`Ausfall, ${b}×${hoch}`, [ausgefallen(), layoutFehler(doc())], [true, []]);
        if (halt) await halt(`${b}x${hoch}`);
      }
      app.fr.style.width = '390px'; app.fr.style.height = '844px';
      await sleep(6000); soll('belegt: Versuche, Status, Meldungen', [K.auf - auf, ausgefallen(), meldungen()], [2, true, 0]);
      K.fehler = null; await laeuft('wieder frei', v);
      // währenddessen verlassen: kein Versuch mehr
      K.fehler = 'NotReadableError'; camera.track.stop(); await bis(ausgefallen, 1500); await sleep(400); auf = K.auf; await oeffne(w, 'dashboard'); K.fehler = null; await sleep(5600);
      soll('verlassen: Versuche, Kameras', [K.auf - auf, an()], [0, 0]);
      // Zugriff entzogen: sagen, Tastenfeld statt stiller Leere
      await oeffne(w, 'game/m5'); v = leer; await bis(() => leer > v, 8000); K.fehler = 'NotAllowedError'; camera.track.stop(); await bis(() => meldungen() > 0, 3000);
      const feld = doc().querySelector('.pad'); soll('Zugriff entzogen: Meldung, Tastenfeld, Kameras', [meldungen(), !!feld && feld.getBoundingClientRect().height > 0, an()], [1, true, 0]);
    } finally { clearInterval(takt); P.rebase = rebase; P.note = note; }
  });
}
