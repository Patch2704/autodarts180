// Abspieltest: in der App gesammelte Aufnahmen (Export „Aufnahmen exportieren“, ZIP) durch die Erkennung schicken und
// mit der Soll-Liste vergleichen. Beim Wurf wie folge.html (Bild gegen den Stand davor), beim Ziehen mit Nachwertung.
// Feines Kamerabild: nur die gespeicherten Ausschnitte um die Spitze (vorher/nachher), beim Ziehen gar nicht.
// Nicht nachgespielt: Bewegung und Wackeln zwischen den Bildern.
import { unzipFiles } from '../js/data/zip.js';

/** ZIP (ArrayBuffer) → Aufnahmen [{ dir, info, images: Map(name → ImageData) }] */
export async function loadRounds(buffer) {
  const files = unzipFiles(buffer), byDir = new Map();
  for (const f of files) {
    const m = /^aufnahmen\/([^/]+)\/(.+)$/.exec(f.name);
    if (!m) continue;
    if (!byDir.has(m[1])) byDir.set(m[1], { dir: m[1], files: new Map() });
    byDir.get(m[1]).files.set(m[2], f.data);
  }
  const rounds = [];
  for (const r of byDir.values()) {
    const raw = r.files.get('info.json');
    if (!raw) continue;
    const info = JSON.parse(new TextDecoder().decode(raw)), images = new Map(), fine = new Map();
    // seit v65 dazu: Bilder „Veränderung ohne Pfeil“ (unclear) und das letzte ruhige Bild vor dem Ziehen (pull)
    const names = [info.start, ...info.steps.map((s) => s.image), ...(info.unclear || []).map((u) => u.image), ...(info.pull ? [info.pull.image] : [])];
    for (const name of names) images.set(name, await decodeJpeg(r.files.get(name), info.calib.w, info.calib.h));
    // Spitzenausschnitte im feinen Bild (vorher/nachher), falls gespeichert
    for (const s of info.steps) {
      const b = s.fine && r.files.get(s.fine.before), a = s.fine && r.files.get(s.fine.after);
      if (b && a) fine.set(s.image, { before: await createImageBitmap(new Blob([b], { type: 'image/jpeg' })), after: await createImageBitmap(new Blob([a], { type: 'image/jpeg' })) });
    }
    rounds.push({ dir: r.dir, info, images, fine, raw: r.files });
  }
  rounds.sort((a, b) => a.dir.localeCompare(b.dir));
  return camNoiseFromExport(fixStart(rounds));
}

/**
 * Übliches Rauschen der Kamera je Aufnahme (für recolor, seit v67), wie die Erkennung es im Gerät aus den Auswertungen davor
 * kennt: Median der letzten 5 Rauschpegel der Pfeile in den Aufnahmen davor (Exporte ab v65), der erste Pfeil einer Aufnahme
 * (gegen das Leerbild) nur unter limit. Ohne solche Werte null (dann nur, was die Erkennung in dieser Aufnahme selbst sieht).
 */
export function camNoiseFromExport(rounds, limit = 1.8) {
  const h = [];
  for (const r of rounds) {
    const s = [...h].sort((a, b) => a - b);
    r.camNoise = s.length < 2 ? null : s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
    r.info.steps.filter((x) => x.type === 'dart' && !x.late).forEach((x, i) => {
      const n = x.det && x.det.noise;
      if (Number.isFinite(n) && (i > 0 || n < limit)) { h.push(n); if (h.length > 5) h.shift(); }
    });
  }
  return rounds;
}

/**
 * Veraltetes Startbild ersetzen (Exporte bis v62): Kam nach dem Ziehen bis zum nächsten Pfeil keine Auswertung mehr
 * dazwischen, wurde als Startbild das letzte Bild der Aufnahme davor gespeichert, Byte für Byte gleich (6 von rund 420 Aufnahmen).
 * Die App hatte richtig gegen ihr Leerbild verglichen, also gegen das Startbild der Aufnahme davor. r.startFixed merkt es.
 */
export function fixStart(rounds) {
  const same = (a, b) => { if (!a || !b || a.length !== b.length) return false; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; };
  rounds.forEach((r, i) => {
    const p = rounds[i - 1];
    if (!p || p.info.calib.w !== r.info.calib.w || p.info.calib.h !== r.info.calib.h || p.info.calib.calAt !== r.info.calib.calAt) return;
    const start = r.raw.get(r.info.start);
    if (!p.info.steps.some((s) => same(p.raw.get(s.image), start))) return;
    r.images.set(r.info.start, p.images.get(p.info.start)); r.startFixed = true;
  });
  for (const r of rounds) delete r.raw;
  return rounds;
}

/**
 * Feines Bild für die Erkennung ({ canvas, w, h }): das Auswertebild hochskaliert (seit v39, vorher schwarz), darüber der
 * gespeicherte feine Ausschnitt um die Spitze
 */
function virtualFine(bmp, f, W, H, coarse = null) {
  const mk = (w, h) => (typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h }));
  const canvas = mk(W, H);
  const g = canvas.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
  if (coarse) { const c = mk(coarse.width, coarse.height); c.getContext('2d').putImageData(coarse, 0, 0); g.imageSmoothingQuality = 'high'; g.drawImage(c, 0, 0, W, H); }
  g.drawImage(bmp, f.x, f.y, f.s, f.s);
  // area (seit v85): nur dieser Ausschnitt ist wirklich feines Bild; der Faserhof (fibre.js) braucht echte Fasern
  return { canvas, w: W, h: H, area: { x: f.x, y: f.y, w: f.s, h: f.s } };
}

async function decodeJpeg(bytes, w, h) {
  if (!bytes) throw new Error('Bild fehlt im ZIP');
  const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
  const c = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(bmp, 0, 0, w, h);
  return g.getImageData(0, 0, w, h);
}

const dist = (a, b) => (a && b ? Math.hypot(a.x - b.x, a.y - b.y) : Infinity);

/** Kategorie wie in CLAUDE.md: auto (ohne Rückfrage richtig), askOk/askWrong, wrong (falsch ohne Rückfrage), missed, … */
export function category(det, truth, thr) {
  if (!truth || truth.label == null) return 'ohne Soll';
  if (truth.label === 'Kein Pfeil') return !det ? 'kein Pfeil, richtig' : det.conf >= thr ? 'Phantom' : 'Rückfrage falsch';
  if (!det) return 'verpasst';
  const ok = det.label === truth.label;
  return det.conf >= thr ? (ok ? 'ohne Rückfrage richtig' : 'falsch ohne Rückfrage') : ok ? 'Rückfrage richtig' : 'Rückfrage falsch';
}

/**
 * Eine Aufnahme nachspielen. DartDetector: Klasse (aktueller oder veröffentlichter Stand). Liefert je gezähltem Pfeil
 * { truth, live, replay, liveCat, replayCat } und die zusätzlich gefundenen Pfeile.
 */
export function replayRound(r, DartDetector, { thr = 0.6, opts = {}, useFine = true, chain = null, pose = true } = {}) {
  const { info, images, fine = new Map() } = r, c = info.calib;
  // chain (seit v55): eine Erkennung über alle Aufnahmen derselben Kalibrierung wie in der App. Das Startbild jeder
  // Aufnahme wird wie nach dem Ziehen neues Leerbild; die Nachführung (Verschiebung gegenüber dem ersten Leerbild)
  // läuft dabei mit. Ohne chain beginnt jede Aufnahme mit frischer Erkennung, als läge das Bild genau auf der Kalibrierung.
  const key = `${c.calAt}:${c.H.join(',')}`;
  const reuse = chain && chain.det && chain.key === key;
  const det = reuse ? chain.det : new DartDetector(opts);
  if (!reuse) {
    det.setCalibration(c.H, c.w, c.h, c.view);
    // was die App damals über die Pfeile gelernt hatte (Richtung, Spitzenlänge; gespeichert seit v35)
    if (c.model && det.setModel) det.setModel(c.model);
    if (chain) { chain.det = det; chain.key = key; }
  }
  det.fineGrab = null; det.refFine = null;
  det.rebase(images.get(info.start));
  // pose (seit v56): Lage der Scheibe wie damals im Gerät (Verschiebung gegenüber der Kalibrierung, Drahtringe). Ältere
  // Exporte haben sie nicht, dann wie bisher, als läge das Startbild genau auf der Kalibrierung. Nicht mit chain (die
  // rechnet die Lage selbst). Gilt bis zum nächsten Leerbild, also für die ganze Aufnahme bis zum Ziehen.
  const usePose = !!(pose && !chain && c.pose && det.setPose);
  if (usePose) det.setPose(c.pose);
  // Lage je Feld: im Gerät gemessen (Exporte ab v65) gegen jetzt am Startbild gemessen
  const poseDiff = c.pose && c.pose.ringUse ? comparePose(c.pose, det) : null;
  const found = [], reveals = [], unclear = [], pending = [...(info.unclear || [])];
  // seit v67 (recolor): Wurde vor dieser Auswertung geworfen? Der Abspieltest spielt keine Bewegung nach; aus dem Ablauf im
  // Export (ab v63): Bewegung bis recolorThrowMax seit der Auswertung davor. Ohne Ablauf wie ein Wurf (dann wirkt recolor nur
  // mit einem ruhigen Bild davor, das es hier nicht gibt, also wie bis v66)
  const trace = Array.isArray(info.ablauf) ? info.ablauf : null, thrMax = det.opts.recolorThrowMax || 0.05;
  const throwBefore = (ms) => {
    if (!trace || !trace.length || ms == null) return true;
    let t0 = -Infinity;
    for (const [t, text, , tl] of trace) if ((t < ms - 30) && (/^→ /.test(text) || /^ausgewertet/.test(text))) t0 = Math.max(t0, tl != null && tl < ms - 30 ? tl : t);
    return trace.some(([t, text]) => t > t0 && t < ms && (/^Bewegung, \d+ Bilder, bis ([\d.]+) %/.exec(text)?.[1] ?? 1e9) / 100 <= thrMax);
  };
  let thrown = 0, prevImg = images.get(info.start);
  // Veränderung ohne Pfeil (Exporte ab v65): Bild wie im Gerät auswerten, in zeitlicher Reihenfolge vor dem nächsten Schritt.
  // Was jetzt dort gefunden wird, steht für sich (unclear[].now) und wird keinem gezählten Pfeil zugeordnet
  const runUnclear = (upTo) => {
    while (pending.length && !(pending[0].ms > upTo)) {
      const u = pending.shift(), img = images.get(u.image);
      det.fineGrab = null; det.refFine = null;
      det.evalCtx = { throwRun: throwBefore(u.ms), calm: null, camNoise: r.camNoise ?? null };
      const ev = det.evaluate(img.data), now = ev.filter((e) => e.type === 'dart');
      thrown += now.length;
      if (thrown >= 3 && !det.awaitingTakeout) det.awaitTakeout();
      unclear.push({ ms: u.ms, fraction: u.fraction, noise: u.noise, now: now.map((e) => ({ label: e.hit.label, conf: e.conf })), again: ev.some((e) => e.type === 'unclear') });
      prevImg = img;
    }
  };
  for (const st of info.steps) {
    runUnclear(st.ms ?? -Infinity);
    const img = images.get(st.image);
    if (st.type === 'dart' && !st.late) {
      // feines Bild wie damals: gespeicherte Ausschnitte vorher/nachher (sonst ohne feines Nachmessen)
      const fb = useFine && st.fine ? fine.get(st.image) : null;
      if (fb) {
        const W = Math.round(st.fine.k * c.w), H = Math.round(st.fine.k * c.h), va = virtualFine(fb.after, st.fine, W, H, img);
        det.refFine = virtualFine(fb.before, st.fine, W, H, prevImg); det.fineGrab = () => va;
      } else { det.fineGrab = null; det.refFine = null; }
      det.evalCtx = { throwRun: throwBefore(st.ms), calm: null, camNoise: r.camNoise ?? null };
      for (const e of det.evaluate(img.data)) if (e.type === 'dart') { e.step = st; found.push(e); thrown++; }
      if (thrown >= 3 && !det.awaitingTakeout) det.awaitTakeout();
    } else {
      // beim Ziehen: wie im Spiel (Aufnahme fertig, jemand an der Scheibe); ohne feines Bild (das leere fehlt)
      det.fineGrab = null; det.refFine = null;
      if (!det.awaitingTakeout) det.awaitTakeout();
      det.bigMotion = true; det.evalCtx = null;
      for (const e of det.evaluate(img.data)) if (e.type === 'reveal' || e.type === 'dart') reveals.push(e);
    }
    prevImg = img;
  }
  runUnclear(Infinity);
  // Bild vor dem Ziehen (Exporte ab v65): Ist seit dem letzten Bild noch ein Pfeil dazugekommen, den das Gerät nicht gezählt
  // hat (Abpraller, von Hand eingetragen)? Ausgewertet wie ein weiteres Bild nach dem letzten Schritt. Nicht, wenn schon drei
  // Pfeile gefunden sind oder beim Ziehen nachgewertet wurde (dann wartet die Erkennung auf die Entnahme): skipped
  let pull = null;
  const pi = info.pull && images.get(info.pull.image);
  if (pi && (det.awaitingTakeout || info.steps.some((st) => st.type !== 'dart'))) pull = { ms: info.pull.ms, now: [], skipped: true };
  else if (pi) {
    det.fineGrab = null; det.refFine = null; det.evalCtx = null;
    const ev = det.evaluate(pi.data);
    pull = { ms: info.pull.ms, now: ev.filter((e) => e.type === 'dart').map((e) => ({ label: e.hit.label, conf: e.conf })), again: ev.some((e) => e.type === 'unclear'), skipped: false };
  }
  // Zuordnung: zuerst der Pfeil, der im Bild dieses Schritts gefunden wurde (so zählt auch eine jetzt andere, richtige
  // Lage); übrige nach Lage auf der Scheibe (bis 15 mm)
  const recorded = info.steps.filter((s) => s.type === 'dart' && !s.late), pairs = [];
  const ri = new Map(), used = new Set();
  recorded.forEach((s, i) => { const j = found.findIndex((e, jj) => e.step === s && !used.has(jj)); if (j >= 0) { ri.set(i, j); used.add(j); } });
  recorded.forEach((s, i) => found.forEach((e, j) => { const d = dist(s.det.board, e.board); if (d < 15) pairs.push({ i, j, d }); }));
  pairs.sort((a, b) => a.d - b.d);
  for (const p of pairs) if (!ri.has(p.i) && !used.has(p.j)) { ri.set(p.i, p.j); used.add(p.j); }
  const rows = recorded.map((s, i) => {
    const truth = (info.truth || []).find((t) => t.camId === s.camId) || null, e = ri.has(i) ? found[ri.get(i)] : null;
    const replay = e ? { label: e.hit.label, conf: e.conf, reasons: e.reasons, board: e.board } : null, live = { label: s.det.label, conf: s.det.conf, reasons: s.det.reasons, tipModel: s.det.tipModel, model: s.det.model };
    // Nachwertung beim Ziehen (nachgespielt) zu diesem Pfeil
    const rv = e ? reveals.filter((x) => x.type === 'reveal' && x.id === e.id).pop() : null;
    const model = e && e.model ? { label: e.model.label, pOut: e.model.pOut, mass: e.model.mass, used: e.model.used, mm: e.model.mm, width: e.model.width, detector: e.detector ? { label: e.detector.label, conf: e.detector.conf } : null } : null;
    // Abstand der nachgespielten zur damals gewerteten Lage auf der Scheibe (mm): zeigt Unterschiede in Spitze oder Nachführung
    const shift = e && s.det.board && e.board ? dist(s.det.board, e.board) : null;
    // Rauschpegel der Auswertung damals (Exporte ab v65) und jetzt am JPEG
    const noise = { live: s.det.noise ?? null, replay: e && Number.isFinite(e.noise) ? e.noise : null };
    return { camId: s.camId, truth, live, replay, model, shift, noise, reveal: rv ? { label: rv.hit.label, conf: rv.conf } : null, liveCat: category(live, truth, thr), replayCat: category(replay, truth, thr) };
  });
  const extra = found.filter((_, j) => !used.has(j)).map((e) => ({ label: e.hit.label, conf: e.conf }));
  const late = reveals.filter((x) => x.type === 'dart').map((e) => ({ label: e.hit.label, conf: e.conf }));
  // bounced: als Abpraller mit 0 gezählte Darts (Exporte ab v50; null = nicht aufgezeichnet)
  // drift: wie weit das Startbild gegenüber dem ersten Leerbild verschoben ist (px am Scheibenrand, nur mit chain sinnvoll)
  return { dir: r.dir, startFixed: !!r.startFixed, rows, extra, late, missed: info.missed || [], bounced: info.bounced ?? null, camera: (info.calib && info.calib.camera) || null, drift: chain && det.drift ? det.drift() : null, pose: c.pose ? { drift: c.pose.drift, used: !!usePose } : null,
    unclear, pull, poseDiff };
}

/**
 * Lage je Feld aus dem Gerät (pose.ringUse, pose.wires) gegen die Messung der Erkennung jetzt: größte Abweichung eines
 * Ringdrahts über alle Felder (mm) und der Drähte zwischen den Feldern (Verschiebung bzw. Drehung je 100 mm, mm); null,
 * wenn eine Seite nicht gemessen ist
 */
export function comparePose(p, det) {
  const at = (q, k) => { const t = (18 * k * Math.PI) / 180; return q[0] + q[1] + q[2] * Math.sin(t) + q[3] * Math.cos(t) + (q[4] ? q[4][k] : 0); };
  const d = [];
  if (p.ringUse && det.ringUse) p.ringUse.forEach((q, i) => { const o = det.ringUse[i]; if (o) for (let k = 0; k < 20; k++) d.push(Math.abs(at(q, k) - at(o, k))); });
  const a = p.wires, b = det.wires;
  const wire = a && b ? Math.max(Math.hypot(a.dx - b.dx, a.dy - b.dy), Math.abs(a.rot - b.rot)) : null;
  // ring: größte Abweichung über alle Ringe und Felder, ringMean: Mittel
  return { ring: d.length ? Math.max(...d) : null, ringMean: d.length ? d.reduce((x, y) => x + y, 0) / d.length : null, wire };
}

/** Zählung über alle Aufnahmen: damals (live) und jetzt (nachgespielt) */
export function summarize(results) {
  const count = (key) => { const o = {}; for (const r of results) for (const row of r.rows) o[row[key]] = (o[row[key]] || 0) + 1; return o; };
  const n = results.reduce((s, r) => s + r.rows.length, 0), checked = results.reduce((s, r) => s + r.rows.filter((x) => x.truth?.checked).length, 0);
  return { aufnahmen: results.length, pfeile: n, bestaetigt: checked, damals: count('liveCat'), jetzt: count('replayCat'),
    zusaetzlich: results.reduce((s, r) => s + r.extra.length, 0), vonHand: results.reduce((s, r) => s + r.missed.length, 0),
    // Abpraller (seit v50 im Export): Darts gesamt, Aufnahmen mit Abpraller, Aufnahmen, in denen es aufgezeichnet ist
    abpraller: { darts: results.reduce((s, r) => s + (r.bounced || 0), 0), aufnahmen: results.filter((r) => r.bounced > 0).length, bekannt: results.filter((r) => r.bounced != null).length },
    modellDamals: liveModelStats(results.flatMap((r) => r.rows.map((x) => x.live))), kameraDamals: liveCameraStats(results.map((r) => r.camera)),
    ...exportExtras(results) };
}

/**
 * Angaben aus Exporten ab v65 (ältere: unklar.bilder 0, vorEntnahme.aufnahmen 0, rauschen und lage null): Veränderungen ohne
 * Pfeil und was jetzt dort gefunden wird, Bilder vor dem Ziehen, Rauschpegel damals/jetzt (Median über die Pfeile mit beiden
 * Werten), Lage je Feld Gerät gegen jetzt (größte Abweichung)
 */
export function exportExtras(results) {
  const u = results.flatMap((r) => r.unclear || []), med = (l) => { const s = [...l].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null; };
  const nz = results.flatMap((r) => r.rows).filter((x) => x.noise && Number.isFinite(x.noise.live) && Number.isFinite(x.noise.replay));
  const pd = results.map((r) => r.poseDiff).filter(Boolean), max = (k) => { const v = pd.map((x) => x[k]).filter(Number.isFinite); return v.length ? Math.max(...v) : null; };
  return {
    unklar: { bilder: u.length, aufnahmen: results.filter((r) => r.unclear && r.unclear.length).length, jetztPfeil: u.filter((x) => x.now.length).length },
    vorEntnahme: { aufnahmen: results.filter((r) => r.pull).length, ausgewertet: results.filter((r) => r.pull && !r.pull.skipped).length, pfeile: results.reduce((s, r) => s + (r.pull ? r.pull.now.length : 0), 0) },
    rauschen: nz.length ? { pfeile: nz.length, damals: med(nz.map((x) => x.noise.live)), jetzt: med(nz.map((x) => x.noise.replay)) } : null,
    lage: pd.length ? { aufnahmen: pd.length, ring: max('ring'), ringMittel: pd.map((x) => x.ringMean).filter(Number.isFinite).reduce((a, b, _, l) => a + b / l.length, 0), draht: max('wire') } : null,
  };
}

/** Kamera im Gerät (Exporte ab v47, je Aufnahme seit Kamerastart): Auflösung, Zeit je geholtem Bild, Bilder pro Sekunde */
export function liveCameraStats(cams) {
  const c = cams.filter((x) => x && Number.isFinite(x.grabMs));
  if (!c.length) return null;
  const avg = (k) => c.reduce((s, x) => s + x[k], 0) / c.length;
  return { aufnahmen: c.length, aufloesung: [...new Set(c.map((x) => `${x.w}×${x.h}`))], grabMs: avg('grabMs'), proSek: avg('perSec') };
}

/**
 * Spitzenmodell im Gerät (Exporte ab v46; ältere haben die Felder nicht → null): bei wie vielen Pfeilen geladen, wie oft
 * es rechnete, das Feld übernahm, „nicht hier“ meldete; Rechenzeit (ohne wiederverwendete Ergebnisse) Mittel und Maximum
 */
export function liveModelStats(lives) {
  const withField = lives.filter((l) => l && l.tipModel !== undefined);
  if (!withField.length) return null;
  const loaded = withField.filter((l) => l.tipModel), ran = loaded.filter((l) => l.model);
  const ms = ran.filter((l) => !l.model.cached && Number.isFinite(l.model.ms)).map((l) => l.model.ms);
  return { geladen: loaded.length, von: withField.length, gerechnet: ran.length, uebernommen: ran.filter((l) => l.model.used).length,
    nichtHier: ran.filter((l) => l.model.pOut >= 0.5).length, msMittel: ms.length ? ms.reduce((a, b) => a + b, 0) / ms.length : null,
    msMax: ms.length ? Math.max(...ms) : null, namen: [...new Set(loaded.map((l) => l.tipModel))] };
}
