// Aufnahmen für Training und Abspieltest sammeln (nur lokal im Gerät; das Gerät verlassen sie nur über den Export).
// Je Aufnahme: Bild vor dem ersten Pfeil, Bild nach jedem erkannten Pfeil und nach jeder Nachwertung (Auswerteauflösung),
// Spitzenausschnitte im feinen Bild, die Erkennung selbst und am Ende das, was im Spiel steht (Soll-Liste).
import { db } from './db.js';
import { zipFiles } from './zip.js';

export const MAX_ROUNDS = 40;
/** Höchstens so viele Bilder „Veränderung ohne Pfeil“ je Aufnahme (seit v65) */
export const MAX_UNCLEAR = 3;

/** Bilddaten (RGBA) → JPEG-Blob */
export async function jpegOf(data, w, h, quality = 0.92) {
  const img = new ImageData(new Uint8ClampedArray(data), w, h);
  if (typeof OffscreenCanvas !== 'undefined') {
    const c = new OffscreenCanvas(w, h); c.getContext('2d').putImageData(img, 0, 0);
    return c.convertToBlob({ type: 'image/jpeg', quality });
  }
  const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').putImageData(img, 0, 0);
  return new Promise((res) => c.toBlob(res, 'image/jpeg', quality));
}

const xy = (p) => (p ? { x: p.x, y: p.y } : null);
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

/**
 * Erkennung eines Pfeils für den Export. Seit v46 auch das Spitzenmodell: tipModel = Name des geladenen Modells (null:
 * aus oder noch nicht geladen); model = sein Ergebnis für diesen Pfeil (null: hat nicht gerechnet, z. B. ohne feines Bild,
 * Abpraller) mit Rechenzeit ms (cached: Ergebnis vom selben Pfeil an derselben Stelle wiederverwendet, ms dann ohne
 * Bedeutung); detector = Wertung der Erkennung, wenn das Modell oder die Längenschätzung sie ersetzt hat.
 * @param {any} ev Ereignis der Erkennung ('dart' oder 'reveal')
 * @param {string | null} [tipModel]
 */
export const detRecord = (ev, tipModel = null) => ({
  label: ev.hit.label, conf: ev.conf, reasons: [...(ev.reasons || [])],
  tip: xy(ev.tip), tipPx: xy(ev.tipPx), far: xy(ev.far), board: xy(ev.board),
  overlap: ev.overlap ?? null, moved: !!ev.moved,
  tipModel,
  model: ev.model ? {
    label: ev.model.label, board: xy(ev.model.board), tipPx: xy(ev.model.tipPx), pOut: r2(ev.model.pOut), mass: r2(ev.model.mass),
    mm: r2(ev.model.mm), ms: r2(ev.model.ms), cached: !!ev.model.cached, used: !!ev.model.used, nearOld: !!ev.model.nearOld,
    // seit v58: Durchläufe (1 oder 2) und wie weit der zweite die Spitze verschoben hat (mm; null = erster gilt)
    runs: ev.model.runs ?? 1, moved: ev.model.moved != null ? r2(ev.model.moved) : null,
    // seit v76: Breite des Pfeils 1–4 mm hinter dem Punkt des Modells, wie weit er hinter der erkannten Spitze liegt (mm), Anteil
    // der Strecke dazwischen mit etwas Neuem; barrel = nicht übernommen, weil dort das Barrel endet und nicht die Spitze
    width: ev.model.width ? ev.model.width.map(r2) : null, behind: r2(ev.model.behind), front: r2(ev.model.front), barrel: !!ev.model.barrel,
    pin: !!ev.model.pin, // seit v88: nicht übernommen, weil der Pfeil dort noch stiftbreit ist und davor deutlich weitergeht
    back: !!ev.model.back, // seit v84: nicht übernommen, weil der Punkt des Modells weit hinter der erkannten Spitze liegt und der Pfeil davor weitergeht
    // seit v87: Draht zwischen dem Punkt des Modells und der erkannten Spitze: Änderung (Anteil vom Weiß), Abstand vom Punkt (mm), rest = Strecke dahinter bis zur erkannten Spitze (mm), hides = verdeckt, nicht übernommen
    wire: ev.model.wire ? { share: r2(ev.model.wire.share), mm: r2(ev.model.wire.mm), rest: r2(ev.model.wire.rest), hides: ev.model.wire.hides } : null,
  } : null,
  detector: ev.detector ? { label: ev.detector.label, conf: ev.detector.conf, board: xy(ev.detector.board), tipPx: xy(ev.detector.tipPx) } : null,
  // Feld nach der gelernten Pfeillänge statt am sichtbaren Ende (seit v57): wie weit geschätzt, Anteil des Felds dort
  hiddenLen: ev.hiddenLen ? { mm: r2(ev.hiddenLen.mm), share: r2(ev.hiddenLen.share) } : null,
  // Suche des Spitzenmodells jenseits eines steckenden Pfeils (seit v83): gefunden, Feld, wie weit vor der gemeldeten Spitze,
  // Pfeillänge gegenüber der gelernten, Durchläufe und Rechenzeit (null: nicht gesucht)
  along: ev.along ? { found: ev.along.found, label: ev.along.label, mm: r2(ev.along.mm), mass: r2(ev.along.mass), share: r2(ev.along.share), runs: ev.along.runs, ms: r2(ev.along.ms) } : null,
  // seit v85: Feld nach den verschobenen Fasern rund um die verdeckte Spitze (used: hat das Feld bestimmt; kept, seit v88: hat das
  // Feld am sichtbaren Ende bestätigt, die gelernte Pfeillänge ändert es dann nicht mehr)
  fibre: ev.fibre ? { label: ev.fibre.label, p: r2(ev.fibre.p), mm: r2(ev.fibre.mm), at: r2(ev.fibre.at), end: r2(ev.fibre.end), gain: r2(ev.fibre.gain), seen: r2(ev.fibre.seen), open: r2(ev.fibre.open), tex: r2(ev.fibre.tex), noise: r2(ev.fibre.noise), used: ev.fibre.used, kept: !!ev.fibre.kept, ms: r2(ev.fibre.ms) } : null,
  // Rauschpegel der Auswertung (seit v65): Median der Differenz zum Bild davor in Helligkeitsstufen, auf Hundertstel
  noise: r2(ev.noise),
});

/**
 * Sammelt die Bilder einer Aufnahme, während gespielt wird. mode: 'off' | 'problem' (nur mit Rückfrage oder Korrektur)
 * | 'all'. Gespeichert wird erst, wenn die nächste Aufnahme beginnt oder das Spiel endet (dann stehen die Antworten fest).
 */
export class RoundRecorder {
  constructor({ mode = 'problem', version = '' } = {}) { this.mode = mode; this.version = version; this.cur = null; this.last = null; }

  /**
   * Ereignis 'dart' oder 'reveal' mit dem Bild, in dem es erkannt wurde. img: { data, width, height } (Auswerteausschnitt);
   * tipModel: Name des Spitzenmodells, mit dem die Erkennung gerade rechnet (null: keins)
   */
  step(ev, img, { round, before, fine, calib, camId, tipModel = null, trace = [] }) {
    if (this.mode === 'off' || !this.open(round, before, img, calib)) return;
    const s = { type: ev.type, camId, late: !!ev.late, at: Date.now(), det: detRecord(ev, tipModel), after: jpegOf(img.data, img.width, img.height) };
    if (fine) { s.fine = { k: fine.k, s: fine.s, x: fine.x, y: fine.y }; s.fineBefore = jpegOf(fine.before.data, fine.s, fine.s, 0.9); s.fineAfter = jpegOf(fine.after.data, fine.s, fine.s, 0.9); }
    this.cur.steps.push(s);
    this.cur.trace.push(...trace);
  }

  /** Aufnahme dieser Runde beginnen, falls noch keine läuft (braucht das Bild davor); false: keine */
  open(round, before, img, calib) {
    if (this.cur && this.cur.round !== round) this.close();
    if (!this.cur) {
      if (!before) return false;
      this.cur = { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`, at: Date.now(), round, calib, problem: false, steps: [], truths: new Map(), trace: [],
        unclear: [], start: jpegOf(before, img.width, img.height) };
    }
    return true;
  }

  /**
   * Veränderung ohne erkannten Pfeil (Ereignis 'unclear', seit v65): Bild, in dem die Erkennung nichts fand. Die Veränderung
   * geht danach ins Referenzbild über; steckte dort ein Pfeil, wird er nie mehr gefunden und zählt beim Ziehen still als
   * Abpraller (Export v63, n8aoz). Die Aufnahme gilt als Problemfall. Höchstens MAX_UNCLEAR je Aufnahme.
   */
  unclear(ev, img, { round, before, calib }) {
    if (this.mode === 'off' || !this.open(round, before, img, calib)) return;
    this.cur.problem = true;
    if (this.cur.unclear.length >= MAX_UNCLEAR) return;
    this.cur.unclear.push({ at: Date.now(), fraction: Number.isFinite(ev.fraction) ? Math.round(ev.fraction * 1e5) / 1e5 : null, noise: r2(ev.noise), after: jpegOf(img.data, img.width, img.height) });
  }

  /**
   * Die Pfeile der Runde round sind gezogen (seit v65): letztes ruhiges Bild davor merken (pull: { data, at } aus der
   * Erkennung, Bildgröße wie img). Ins Gerät kommt es nur, wenn beim Ziehen Darts fehlten (Abpraller), einer von Hand
   * eingetragen wurde oder es eine Veränderung ohne Pfeil gab; erst dann wird es auch als JPEG gespeichert.
   */
  pulled(round, pull, img) {
    if (this.mode === 'off' || !pull || !this.cur || this.cur.round !== round) return;
    this.cur.pull = { data: pull.data.slice(), w: img.width, h: img.height, at: pull.at };
  }

  /** Rückfrage oder offener Pfeil: Aufnahme gilt als Problemfall */
  problem(camId) { const r = this.find(camId); if (r) r.problem = true; return r; }
  /**
   * Der Spieler hat das Feld festgelegt (bestätigt, gewählt, korrigiert, „Kein Pfeil“). corrected: anders als vorgeschlagen.
   * Ist die Aufnahme schon gespeichert, wird sie angepasst (im Speicher oder im Gerät).
   */
  async note(camId, label, { corrected = false, original = null, finalOf = null } = {}) {
    if (!camId || this.mode === 'off') return;
    const t = { camId, label, checked: true, corrected, original };
    const r = this.find(camId);
    if (r) {
      r.truths.set(camId, t);
      if (corrected) r.problem = true;
      // schon abgeschlossen: gespeicherte Fassung anpassen bzw. jetzt (als Problemfall) speichern
      if (r !== this.cur && finalOf && (r.saved || this.mode === 'all' || r.problem)) { await saveRound(r, finalOf, this.version, this.mode); r.saved = true; }
      return;
    }
    for (const rec of await db.all('samples')) {
      if (rec.kind !== 'aufnahme' || !rec.steps.some((s) => s.camId === camId)) continue;
      rec.truth = [...rec.truth.filter((x) => x.camId !== camId), t];
      if (corrected) rec.problem = true;
      await db.put('samples', rec);
    }
  }
  find(camId) { return [this.cur, this.last].find((r) => r && r.steps.some((s) => s.camId === camId)) || null; }

  /** Aufnahme abschließen (sie wird gespeichert, sobald finish() mit den Spielwerten läuft) */
  close() { if (this.cur) { this.last = this.cur; this.pendingSave = this.last; } this.cur = null; }

  /**
   * Speichert abgeschlossene Aufnahmen. finalOf(camIds) → { darts: [{ camId, label, checked, corrected, original }], manual: [label] }
   * aus dem Spielstand (was am Ende zählt). Liefert die Zahl gespeicherter Aufnahmen.
   */
  async finish(finalOf, { all = false } = {}) {
    if (all) this.close();
    const r = this.pendingSave;
    this.pendingSave = null;
    if (!worthKeeping(r, finalOf, this.mode)) return 0;
    await saveRound(r, finalOf, this.version, this.mode);
    r.saved = true;
    return 1;
  }

}

/**
 * Wird eine abgeschlossene Aufnahme gespeichert? 'all': immer, 'off': nie, 'problem': bei Rückfrage oder Korrektur und seit v65
 * auch, wenn beim Ziehen Darts fehlten (Abpraller) oder einer von Hand eingetragen wurde: Dann hat die Erkennung womöglich
 * einen steckenden Pfeil übersehen
 */
export function worthKeeping(r, finalOf, mode) {
  if (!r || mode === 'off') return false;
  if (mode !== 'problem' || r.problem) return true;
  const f = finalOf([...new Set(r.steps.map((s) => s.camId))]);
  return (f.bounced ?? 0) > 0 || f.manual.length > 0;
}

async function saveRound(r, finalOf, version, mode) {
  await db.put('samples', await roundRecord(r, finalOf, version, mode));
  // älteste Aufnahmen über dem Limit löschen
  const all = (await db.all('samples')).filter((x) => x.kind === 'aufnahme').sort((a, b) => b.at - a.at);
  for (const old of all.slice(MAX_ROUNDS)) await db.del('samples', old.id);
}

/**
 * Datensatz einer abgeschlossenen Aufnahme fürs Gerät (Bilder als JPEG-Blobs). finalOf: siehe RoundRecorder.finish.
 * Seit v65 dazu: unclear (Bilder „Veränderung ohne Pfeil“) und pull (letztes ruhiges Bild vor dem Ziehen, nur mit Abprallern,
 * von Hand eingetragenen Darts oder Veränderung ohne Pfeil).
 */
export async function roundRecord(r, finalOf, version, mode) {
  const ids = [...new Set(r.steps.map((s) => s.camId))], f = finalOf(ids);
  // Soll-Liste: was der Spieler festgelegt hat, sonst was im Spiel steht (unbestätigt)
  const truth = ids.filter((id) => r.steps.some((s) => s.camId === id && s.type === 'dart')).map((id) => r.truths.get(id) || f.darts.find((d) => d.camId === id) || { camId: id, label: null, checked: false });
  const steps = [];
  for (const s of r.steps) {
    const o = { type: s.type, camId: s.camId, late: s.late, at: s.at, det: s.det, after: await s.after };
    if (s.fine) { o.fine = s.fine; o.fineBefore = await s.fineBefore; o.fineAfter = await s.fineAfter; }
    steps.push(o);
  }
  const unclear = [];
  for (const u of r.unclear || []) unclear.push({ at: u.at, fraction: u.fraction, noise: u.noise, after: await u.after });
  const keepPull = r.pull && ((f.bounced ?? 0) > 0 || f.manual.length > 0 || unclear.length > 0);
  return {
    id: `aufnahme-${r.id}`, kind: 'aufnahme', format: 2, at: r.at, version, mode, problem: r.problem, calib: r.calib,
    start: await r.start, steps, truth, missed: f.manual, bounced: f.bounced ?? 0, trace: r.trace || [],
    unclear, pull: keepPull ? { at: r.pull.at, image: await jpegOf(r.pull.data, r.pull.w, r.pull.h) } : null,
  };
}

/** Übersicht für die Einstellungen */
export async function trainingStats() {
  const all = await db.all('samples');
  const rounds = all.filter((x) => x.kind === 'aufnahme');
  let bytes = 0;
  for (const r of rounds) {
    bytes += (r.start?.size || 0) + (r.pull?.image?.size || 0);
    for (const s of r.steps) bytes += (s.after?.size || 0) + (s.fineBefore?.size || 0) + (s.fineAfter?.size || 0);
    for (const u of r.unclear || []) bytes += u.after?.size || 0;
  }
  return { rounds: rounds.length, problems: rounds.filter((r) => r.problem).length, old: all.length - rounds.length, mb: bytes / 1048576 };
}

const bytesOf = async (b) => new Uint8Array(await b.arrayBuffer());

/** Alle gesammelten Daten als ZIP: je Aufnahme ein Ordner mit Bildern und info.json; ältere Einzelbilder in alt/ */
export async function exportTraining() {
  const all = await db.all('samples');
  return zipFiles(await roundFiles(all.filter((x) => x.kind === 'aufnahme'), all.filter((x) => x.kind !== 'aufnahme')));
}

/** Dateien des Exports (auch für den Abspieltest mit selbst erzeugten Aufnahmen) */
export async function roundFiles(rounds, old = []) {
  const files = [];
  for (const r of rounds.slice().sort((a, b) => a.at - b.at)) {
    const dir = `${new Date(r.at).toISOString().slice(0, 19).replace(/[:T]/g, '-')}-${r.id.slice(-5)}`;
    const info = { format: 2, at: new Date(r.at).toISOString(), version: r.version, mode: r.mode, problem: r.problem, calib: r.calib, start: '0-start.jpg', steps: [], truth: r.truth, missed: r.missed };
    // Abpraller (seit v50): so viele Darts dieser Aufnahme fehlten beim Ziehen und zählten mit 0; fehlt bei älteren Aufnahmen
    if (r.bounced != null) info.bounced = r.bounced;
    // Ablauf seit dem letzten Pfeil der Aufnahme davor (seit v63): [ms ab dem ersten Pfeil dieser Aufnahme, Text, wie oft hintereinander, ms des letzten]
    if (r.trace) info.ablauf = r.trace.map(([t, x, n, t2]) => (n > 1 ? [t - r.at, x, n, t2 - r.at] : [t - r.at, x]));
    files.push({ name: `aufnahmen/${dir}/0-start.jpg`, data: await bytesOf(r.start) });
    let n = 0;
    for (const s of r.steps) {
      n++;
      const base = `${n}-${s.type === 'reveal' ? 'nachwertung' : 'pfeil'}`;
      const st = { type: s.type, camId: s.camId, late: s.late, ms: s.at != null ? s.at - r.at : null, det: s.det, image: `${base}.jpg` };
      files.push({ name: `aufnahmen/${dir}/${base}.jpg`, data: await bytesOf(s.after) });
      if (s.fine) {
        st.fine = { ...s.fine, before: `${base}-fein-vorher.jpg`, after: `${base}-fein-nachher.jpg` };
        files.push({ name: `aufnahmen/${dir}/${base}-fein-vorher.jpg`, data: await bytesOf(s.fineBefore) });
        files.push({ name: `aufnahmen/${dir}/${base}-fein-nachher.jpg`, data: await bytesOf(s.fineAfter) });
      }
      info.steps.push(st);
    }
    // Veränderung ohne Pfeil (seit v65): ms wie bei den Schritten, Anteil veränderter Bildpunkte, Rauschpegel
    if (r.unclear && r.unclear.length) {
      info.unclear = [];
      for (const [k, u] of r.unclear.entries()) {
        const name = `unklar-${k + 1}.jpg`;
        info.unclear.push({ ms: u.at - r.at, fraction: u.fraction, noise: u.noise, image: name });
        files.push({ name: `aufnahmen/${dir}/${name}`, data: await bytesOf(u.after) });
      }
    }
    // letztes ruhiges Bild vor dem Ziehen (seit v65), ms = Zeitpunkt der Entnahme
    if (r.pull) {
      info.pull = { ms: r.pull.at - r.at, image: 'vor-entnahme.jpg' };
      files.push({ name: `aufnahmen/${dir}/vor-entnahme.jpg`, data: await bytesOf(r.pull.image) });
    }
    files.push({ name: `aufnahmen/${dir}/info.json`, data: JSON.stringify(info, null, 1) });
  }
  if (old.length) files.push({ name: 'alt/einzelbilder.json', data: JSON.stringify(old) });
  files.push({ name: 'LIESMICH.txt', data: 'Autodarts180 – gesammelte Aufnahmen (nur lokal erzeugt).\nJe Ordner: 0-start.jpg = Scheibe vor dem ersten Pfeil, n-pfeil.jpg = nach dem n-ten erkannten Pfeil, n-nachwertung.jpg = nach teilweisem Ziehen, *-fein-* = Spitze in Kameraauflösung.\ninfo.json: Kalibrierung (H für den Auswerteausschnitt), Erkennung je Bild (Feld, Sicherheit, Gründe, Spitze normiert 0–1; tipModel/model: Spitzenmodell und sein Ergebnis mit Rechenzeit in ms) und truth = was am Ende im Spiel stand (checked = vom Spieler bestätigt oder korrigiert); missed = von Hand eingetragene Darts, bounced = so viele Darts fehlten beim Ziehen und zählten als Abpraller mit 0 (seit v50); ablauf = was die Erkennung seit dem letzten Pfeil der Aufnahme davor getan hat, Zeiten in ms ab dem ersten Pfeil (seit v63).\nSeit v65: unklar-n.jpg = Bild mit einer Veränderung, in der die Erkennung keinen Pfeil fand (unclear in info.json: Zeit, Anteil veränderter Bildpunkte, Rauschpegel); vor-entnahme.jpg = letztes ruhiges Bild vor dem Ziehen, nur bei Abprallern, von Hand eingetragenen Darts oder Veränderung ohne Pfeil (pull); noise je Pfeil = Rauschpegel der Auswertung; calib.pose.ringUse = Ringdrähte je Feld.\nAbspielen: tests/replay.html\n' });
  return files;
}

export async function clearTraining() { await db.clear('samples'); }
