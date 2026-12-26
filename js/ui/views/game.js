// Live-Spielansicht X01
import { h, icon, clear, toast, modal, closeModals, confirmDialog, fmt } from '../dom.js';
import { inputPad } from '../inputPad.js';
import { matches as M } from '../../data/repo.js';
import { replay, addDart, endVisit, undoDart, undoVisit, clearOpenVisit, replaceDart, deleteDart, canEdit, improveCut } from '../../core/x01.js';
import { matchStats } from '../../core/stats.js';
import { checkoutInfo } from '../../core/checkout.js';
import { makeDart, parseLabel } from '../../core/board.js';
import { Bot, BOT_SPEEDS } from '../../core/bot.js';
import { settings, calibration } from '../../state.js';
import { VERSION } from '../../version.js';
import { sfx, say } from '../../audio/sound.js';
import { camera, loopFps } from '../../vision/camera.js';
import { DartDetector, cropView, dartCrop, shouldCorrect, revealResolves, revealSuggests, choiceLabels } from '../../vision/detector.js';
import { DECISION, LOOP } from '../../vision/config.js';
import { healthCheck, boardCrop, cropH, uncropH, uncropPoint, refine, refineOrAuto, calibrationQuality, frameMetrics, pointsFromH, fitScore, boardShiftMm, edgeRefine } from '../../vision/calibration.js';
import { applyH } from '../../vision/homography.js';
import { zoomRect, placeVideo, sizeCanvas, drawBoard, drawMarker } from '../../vision/overlay.js';
import { uid } from '../../core/rng.js';
import { RoundRecorder } from '../../data/training.js';
import { loadTipModel, tipModelState } from '../../vision/tipmodel.js';

const spoken = (label) => {
  if (label === 'Bull') return 'Bull';
  if (label === 'Miss') return 'daneben';
  if (label === '25') return '25';
  const m = /^([SDT])(\d+)$/.exec(label);
  if (!m) return label;
  return (m[1] === 'T' ? 'Triple ' : m[1] === 'D' ? 'Doppel ' : '') + m[2];
};

// Bild der leeren Scheibe aus dem letzten Spiel (nur im Speicher, nur in dieser Sitzung): Wird beim Start schon
// geworfen, bevor die Erkennung bereit ist, lassen sich die steckenden Pfeile damit trotzdem werten
let emptyCache = null;

/** Für Export und Bilder: laufende Version und gespeicherte Spitzenmodelle, z. B. „autodarts180-v80 autodarts180-modell-…“ */
const versionText = async () => [`autodarts180-${VERSION}`, ...((await globalThis.caches?.keys?.().catch(() => [])) || []).filter((k) => k.startsWith('autodarts180-modell-'))].join(' ');

export async function render(root, params) {
  const match = await M.get(params[0]);
  if (!match) {
    root.append(h('div', { class: 'notice err' }, 'Match nicht gefunden.'), h('a', { class: 'btn', href: '#/setup', style: { marginTop: '12px' } }, 'Neues Spiel'));
    return;
  }

  let paused = false;
  let botTimer = null;
  let pending = []; // unsichere Kamera-Erkennungen
  const clearPending = () => { pending = []; for (const m of detector.dartMem || []) m.open = false; };
  let camWarnings = [];
  let wakeLock = null;
  let lastHealth = 0;
  let destroyed = false;
  const bots = new Map();
  const detector = new DartDetector();
  // Eigenes Spitzenmodell (Einstellung, seit v43 Standard aus): lädt im Hintergrund; bis dahin und ohne feines Kamerabild ohne Modell
  if (settings.get('tipModel') === true) loadTipModel().then((net) => { if (net && !destroyed) detector.opts.tipNet = net; });
  // Kennung der Kamera-Pfeile in diesem Spiel (für die Nachwertung schon gezählter Pfeile) und ihre erste Wertung
  const camSession = uid(), camKey = (id) => `${camSession}:${id}`, camInfo = new Map();
  let detStatus = '';
  let lastImg = null;
  const detLog = [];
  let crop = null, cropHm = null, viewCrop = null, detMaxW = 640;
  // Aufnahmen für Training und Abspieltest sammeln (Einstellung; die Bilder bleiben im Gerät, bis sie exportiert werden)
  const rounds = new RoundRecorder({ mode: settings.get('collectRounds') || 'problem' });
  versionText().then((v) => { rounds.version = v; });
  /** Was im Spiel zu diesen Kamera-Pfeilen steht (für die Soll-Liste einer gesammelten Aufnahme) */
  function finalOf(camIds) {
    const set = new Set(camIds), darts = [], manual = [];
    let bounced = 0;
    for (const leg of match.legs) for (const v of leg.visits) {
      if (!v.darts.some((d) => set.has(d.camId))) continue;
      for (const d of v.darts) {
        if (set.has(d.camId)) darts.push({ camId: d.camId, label: d.label, checked: !!(d.confirmed || d.corrected), corrected: !!d.corrected, original: d.original?.label ?? null });
        // beim Ziehen fehlte der Pfeil, als Abpraller mit 0 gezählt (seit v49; im Export eigenes Feld seit v50, vorher unter „von Hand“)
        else if (d.bounce) bounced++;
        else if (d.source !== 'camera') manual.push(d.label);
      }
    }
    return { darts, manual, bounced };
  }
  /** Der Spieler hat das Feld eines Kamera-Pfeils festgelegt */
  function noteTruth(dart, label) {
    if (dart?.camId) rounds.note(dart.camId, label, { corrected: label !== dart.label, original: dart.label, finalOf }).catch((e) => console.warn(e));
  }
  const hasHuman = match.players.some((p) => !p.isBot);
  let inputMode = match.inputMode === 'camera' && calibration.current ? 'camera' : 'manual';

  // ---------- Grundgerüst ----------
  const top = h('div', { class: 'game-top' });
  const playersEl = h('div', { class: 'players' });
  const visitEl = h('div', { class: 'visit' });
  const checkoutEl = h('div', {});
  const pendingEl = h('div', {});
  const warnEl = h('div', {});
  const camStage = h('div', { class: 'game-cam' });
  const camCanvas = h('canvas', {});
  const camStatus = h('div', { class: 'cam-status' }, 'Kamera startet …');
  camStage.append(camCanvas, camStatus);
  const pad = inputPad((d) => commit({ ...d, source: 'manual' }));
  const padWrap = h('div', {}, pad);
  const actionsEl = h('div', { class: 'actions' });
  const logEl = h('div', { class: 'card' });
  const left = h('div', { class: 'stack game-left' }, visitEl, checkoutEl, pendingEl, warnEl);
  const right = h('div', { class: 'stack game-right' }, camStage, padWrap, actionsEl);
  const game = h('div', { class: 'game has-side' }, top, playersEl, left, right);
  // Verlauf der Aufnahmen: auf großen Bildschirmen unter dem Spiel, auf dem Handy unter „Mehr“ (alles auf einer Seite)
  root.append(game, h('div', { class: 'game-log', style: { marginTop: '12px' } }, logEl));

  // ---------- Hilfen ----------
  let discarded = false; // verworfen: nie wieder speichern, auch nicht beim Verlassen der Ansicht (seit v78, vorher war das Match wieder da)
  const save = async () => { if (!discarded) await M.save(match).catch((e) => toast(`Speichern fehlgeschlagen: ${e.message}`, 'err')); };
  const isBot = (i) => match.players[i]?.isBot;
  const getBot = (i) => {
    if (!bots.has(i)) {
      const b = match.players[i].bot || { avg: 60, personality: 'constant' };
      bots.set(i, new Bot({ average: b.avg, personality: b.personality }));
    }
    return bots.get(i);
  };

  function celebrate(text, sub = '', red = false) {
    const el = h('div', { class: `celebrate ${red ? 'red' : ''}` }, h('div', { class: 'burst' }, text, sub ? h('small', {}, sub) : null));
    document.body.append(el);
    setTimeout(() => el.remove(), 1700);
  }

  // ---------- Wurf verbuchen ----------
  // Entnahme-Runde, in der die Pfeile der offenen Aufnahme stecken (detector.round zählt die Entnahmen)
  let visitRound = 0;
  // Runde der Erkennung, in der zuletzt die Aufnahme eines Menschen im Kameramodus endete (seit v54): Pfeile, die danach
  // noch aus dieser Runde kommen, gehören zu ihr und werden nicht der nächsten Aufnahme zugebucht
  let closedRound = null;
  // Herausgezogene Pfeile werden nicht mehr eingezeichnet: hidden = { key: Aufnahme, n: so viele Darts davon }
  let hidden = { key: '', n: 0 };
  /** Letzte Aufnahme des Matches: { li, vi, v, key }; hat das neue Leg noch keine, die letzte des beendeten (seit v75) */
  function lastVisit(st) {
    for (let li = st.legs.length - 1; li >= Math.max(0, st.legs.length - 2); li--) {
      const vi = st.legs[li].visits.length - 1;
      if (vi >= 0) return { li, vi, v: st.legs[li].visits[vi], key: `${li}/${vi}` };
    }
    return null;
  }
  function hideMarkers() {
    const last = lastVisit(replay(match));
    hidden = last ? { key: last.key, n: last.v.darts.length } : { key: '', n: 0 };
  }
  // Eine fertige Aufnahme bleibt in der Anzeige (Darts und aktiver Spieler), bis ihre Pfeile gezogen sind
  // bzw. beim Bot noch eine kurze Pause lang. Erst dann wird auf den nächsten Spieler umgeschaltet. Seit v75 auch, wenn
  // sie das Leg oder das Match beendet: So lange lässt sich ein falsch erkannter Pfeil antippen und korrigieren.
  let held = null, heldTimer = null;
  const botSpeed = () => BOT_SPEEDS[match.settings.botSpeed] || { ...BOT_SPEEDS.normal, dart: settings.get('botDelay') || BOT_SPEEDS.normal.dart };
  function heldVisit(st) {
    if (!held || st.openVisit) return null;
    const last = lastVisit(st);
    return last && last.key === held ? last : null;
  }
  function holdVisit(ms) {
    const st = replay(match), last = !st.openVisit && lastVisit(st);
    clearTimeout(heldTimer);
    held = last ? last.key : null;
    if (held && ms && match.status === 'running') heldTimer = setTimeout(releaseHold, ms);
  }
  function releaseHold() {
    clearTimeout(heldTimer);
    if (!held) return;
    held = null;
    draw(); scheduleBot();
  }
  // Kamera-Treffer, die erst gezählt werden, wenn wieder ein Mensch dran ist (der Bot wirft gerade)
  let deferred = [];
  function flushDeferred() {
    if (!deferred.length) return;
    const st = replay(match);
    if (st.currentPlayer == null || isBot(st.currentPlayer)) return;
    const d = deferred.shift();
    commitCamera(d.dart, d.round);
  }
  /**
   * Kamera-Treffer verbuchen. Stammt die offene Aufnahme aus einer früheren Runde (ihre Pfeile wurden schon gezogen),
   * ist sie vorbei: Sie wird beendet, bevor der neue Pfeil zählt. Ist dann der Bot dran, wartet der Pfeil.
   */
  function commitCamera(dart, round) {
    let st = replay(match);
    if (st.openVisit && !isBot(st.currentPlayer) && st.openVisit.dartCount > 0 && visitRound < round) {
      // bis v48 Fehlermeldung „Aufnahme mit n Darts beendet“; jetzt wie beim Ziehen: die fehlenden Darts sind Abpraller
      fillBounced();
      st = replay(match);
    }
    if (st.currentPlayer != null && isBot(st.currentPlayer)) { deferred.push({ dart, round }); draw(); scheduleBot(); return; }
    commit(dart, round);
  }

  /**
   * Abpraller (seit v49, Wunsch des Nutzers 04.12.2026): Ein abgeprallter Pfeil steckt nicht und wird nicht erkannt. Sind
   * die Pfeile einer Aufnahme mit weniger als 3 Darts gezogen, zählen die fehlenden Darts als 0 („Miss“, abgeprallt) und
   * die Aufnahme endet ganz normal, ohne Fehlermeldung (bis v48: Meldung „nur n Darts erkannt“, die Aufnahme blieb offen).
   * Wurde doch ein steckender Pfeil übersehen, korrigiert Antippen von Dart 1–3.
   */
  function closeBounced() {
    const st = replay(match), p = st.currentPlayer;
    if (inputMode !== 'camera' || paused || match.status !== 'running' || !st.openVisit || p == null || isBot(p)) return false;
    // nur, wenn die Pfeile dieser Aufnahme schon gezogen sind und kein Treffer mehr auf das Verbuchen wartet
    // (sonst nach dem Verbuchen erneut, aus flushPending)
    if (visitRound >= detector.round || pending.some((q) => !q.replaces)) return false;
    fillBounced();
    return true;
  }
  /** Fehlende Darts der offenen Aufnahme als abgeprallt (0 Punkte) verbuchen; die Pfeile sind schon gezogen */
  function fillBounced() {
    const ov = replay(match).openVisit;
    for (let k = ov ? ov.darts.length : 3; k < 3 && match.status === 'running' && replay(match).openVisit; k++) {
      commit({ ...makeDart(0), source: 'auto', bounce: true }, visitRound);
    }
  }

  /**
   * Die Aufnahme ist vorbei: wartende Pfeile ihrer Runde (offen, Rückfrage oder nur wegen der Reihenfolge) verwerfen.
   * Sie stecken noch und werden mit den anderen gezogen; gezählt werden sie nicht (nach Bust oder Finish zählt im Darts
   * kein weiterer Pfeil, nach 3 Darts ist es ein Doppelfund). Korrekturen gezählter Pfeile (`replaces`) bleiben.
   */
  function dropPendingOf(round) {
    const gone = pending.filter((q) => !q.replaces && q.round <= round);
    if (!gone.length) return;
    pending = pending.filter((q) => !gone.includes(q));
    for (const q of gone) if (q.ev?.id != null) detector.setOpen(q.ev.id, false);
    drawPending();
  }
  /** Rückgängig, Löschen, Wiederholen: die Aufnahme ist wieder offen, Pfeile dieser Runde zählen wieder */
  function reopenRound() { closedRound = null; detector.cancelWait(); }

  // Pfeile der laufenden Runde, die erst nach dem Ende der Aufnahme erkannt wurden (nach Bust, Finish oder drei Darts). Öffnet
  // eine Korrektur die Aufnahme wieder, zählen sie dort weiter; mit dem Ziehen der Pfeile sind sie weg (seit v75). Schon
  // gezählte Darts, die durch eine Korrektur dahinter geraten, merkt sich seit v79 das Match selbst (cut in x01.js)
  let beyond = [];

  /**
   * Die Aufnahme eines Menschen ist zu Ende (drei Darts, Bust, Finish). Im Kameramodus bleibt sie stehen, und der Bot wartet,
   * bis die Pfeile gezogen sind; Wartendes dieser Runde verfällt. Bis v74 galt das nur, wenn ein neuer Dart sie beendete,
   * nicht nach einer Korrektur (Nutzer 23.12.2026: Miss → D20 überwarf, die Anzeige sprang sofort zum Bot, und die Frage
   * nach dem dritten Pfeil stand noch da, als er wieder dran war).
   */
  function closeRound(corrected = false) {
    const cam = inputMode === 'camera';
    if (cam) {
      dropPendingOf(visitRound); closedRound = visitRound;
      // Nur warten, wenn die Pfeile dieser Aufnahme noch stecken (spät bestätigte Treffer)
      // (nach einer Korrektur nicht neu ansetzen, wenn die Erkennung schon aufs Ziehen wartet: vielleicht ist die Hand schon da)
      if (detector.round === visitRound && !(corrected && detector.awaitingTakeout)) detector.awaitTakeout();
    }
    holdVisit(cam && detector.awaitingTakeout ? 0 : 1500);
  }

  /**
   * Dart ändern oder löschen und den Stand der Aufnahme nachziehen (seit v75, für jede Art von Korrektur).
   * change: ändert das Match; pulling: Nachwertung, während die Pfeile gezogen werden.
   */
  function correct(li, vi, change, { pulling = false } = {}) {
    const last = lastVisit(replay(match)), newest = !!last && last.li === li && last.vi === vi;
    const p = match.legs[li].visits[vi].p;
    clearTimeout(resultTimer);
    change();
    if (newest && !isBot(p)) {
      const now = replay(match), still = lastVisit(now), same = still?.key === `${li}/${vi}` ? still : null;
      if (same?.v.closed) closeRound(true);
      else if (now.currentPlayer === p) {
        held = null; clearTimeout(heldTimer);
        if (pulling) closedRound = null; else reopenRound();
        refill();
      }
    }
    save(); draw();
    resume();
  }
  /** Nach einer Änderung weiterspielen: Match vorbei → Ergebnis, sonst Bot; die Kamera läuft wieder, falls sie schon aus war */
  function resume() {
    if (match.status === 'finished') { onFinished(); return; }
    if (camOff && inputMode === 'camera') { camOff = false; startCamera(); }
    scheduleBot();
  }
  /** Aufnahme wieder offen: die gemerkten Pfeile dahinter zählen wieder, in der Reihenfolge der Würfe */
  function refill() {
    while (beyond.length && match.status === 'running') {
      const st = replay(match), p = st.currentPlayer;
      if (closedRound != null || p == null || isBot(p) || beyond[0].round !== detector.round) break;
      const { dart, round } = beyond.shift();
      commit(dart, round);
    }
  }

  /** Würde dieser Pfeil das Leg beenden oder überwerfen? (nur noch für die Einstellung „Nachfragen“; Probelauf auf einer Kopie) */
  function decides(dart) {
    if (match.status !== 'running') return false;
    try {
      const res = addDart(structuredClone(match), dart);
      return res.legWon != null || !!res.visit?.bust;
    } catch { return false; }
  }

  function commit(dart, round = detector.round) {
    if (paused || match.status !== 'running') return;
    held = null; clearTimeout(heldTimer);
    const before = replay(match);
    const p = before.currentPlayer;
    let res;
    try { res = addDart(match, dart); } catch (e) { toast(e.message, 'err'); return; }
    save();
    // spät bestätigt: der Pfeil ist schon herausgezogen
    if (inputMode === 'camera' && round < detector.round) hideMarkers();
    feedback(res, dart, p);
    draw();
    visitRound = before.openVisit ? Math.max(visitRound, round) : round;
    // Aufnahme vorbei (Bust, Finish, 3 Darts): Pfeile dieser Runde, die noch warten, zählen nicht mehr und kommen nie in
    // die nächste Aufnahme (bis v53 buchte flushPending sie dort als Dart 1, Export 06.12.2026: D11 von Hand → Bust,
    // danach der noch wartende Doppelfund S11 in der nächsten Aufnahme)
    if (res.visit?.closed) { if (isBot(p)) holdVisit(botSpeed().hold); else closeRound(); draw(); }
    if (match.status === 'finished') { onFinished(); return; }
    scheduleBot();
    announceTurn(res, p);
  }

  function feedback(res, dart, p) {
    const v = res.visit;
    const name = match.players[p].name;
    if (res.matchWon != null) {
      sfx('match'); celebrate('Match', `${name} gewinnt`); say(`Spiel, Satz und Sieg, ${name}`);
      return;
    }
    if (res.legWon != null) {
      if (v.scored >= 100) { sfx('highFinish'); celebrate(String(v.scored), 'High Finish'); }
      else {
        // erst „Checkout“, dann „Leg“ bzw. „Set“ (seit v81; bis v80 war „Checkout“ einstellbar, kam im Spiel aber nie)
        const won = res.setWon ? 'set' : 'leg';
        if (sfx('checkout')) setTimeout(() => sfx(won), 450); else sfx(won);
        celebrate(res.setWon ? 'Set' : 'Leg', name);
      }
      say(`${res.setWon ? 'Satz' : 'Leg'} gewonnen, ${name}${v.scored >= 100 ? `, mit ${v.scored} Checkout` : ''}`);
      return;
    }
    if (v?.bust) { sfx('bust'); say('Bust'); return; }
    if (v?.closed) {
      if (v.scored === 180) { sfx('oneEighty'); celebrate('180', name); say('Einhundertachtzig!'); return; }
      sfx(dart.score ? 'hit' : 'miss');
      if (settings.get('announceScores')) say(String(v.scored));
      return;
    }
    sfx(dart.score ? 'hit' : 'miss');
  }

  function announceTurn(res, prevPlayer) {
    const st = replay(match);
    const p = st.currentPlayer;
    if (p == null || p === prevPlayer || isBot(p) || st.openVisit) return;
    const rem = st.current.rem[p];
    if (!st.current.isIn[p] || rem > 170) return;
    const info = checkoutInfo(rem, 3, match.settings);
    if (info.possible) setTimeout(() => say(`${match.players[p].name}, noch ${rem}. Empfehlung: ${info.routes[0].darts.map((d) => spoken(d.label)).join(', ')}`), 1200);
  }

  // Match vorbei: zum Ergebnis nach 2,6 s, im Kameramodus erst, wenn die Pfeile gezogen sind (seit v75, spätestens nach 60 s).
  // Bis dahin steht die letzte Aufnahme da und lässt sich korrigieren: Gefragt wird nicht mehr, also könnte auch ein falsch
  // erkannter Pfeil das Match beenden.
  let resultTimer = null, camOff = false;
  let editing = false; // Korrekturfenster offen: Das Ergebnis wartet so lange (seit v79), sonst ginge die Korrektur ins Leere
  const toResult = () => { clearTimeout(resultTimer); if (editing) { resultTimer = setTimeout(toResult, 400); return; } if (!destroyed && match.status === 'finished') location.hash = `#/match/${match.id}`; };
  async function onFinished() {
    clearTimeout(botTimer); clearTimeout(resultTimer);
    const wait = inputMode === 'camera' && camera.active && detector.awaitingTakeout;
    if (!wait) { stopCamera(); camOff = true; }
    resultTimer = setTimeout(toResult, wait ? 60000 : 2600);
    draw();
    await save();
  }

  // ---------- Bot ----------
  // Der Bot wirft erst, wenn die Pfeile der eigenen Aufnahme aus der Scheibe gezogen sind
  const botWaits = () => inputMode === 'camera' && detector.awaitingTakeout;
  function scheduleBot() {
    clearTimeout(botTimer);
    if (paused || match.status !== 'running' || destroyed) return;
    const st = replay(match);
    const p = st.currentPlayer;
    if (p == null || !isBot(p)) { flushDeferred(); return; }
    if (heldVisit(st) || botWaits()) { draw(); return; }
    const delay = botSpeed().dart;
    botTimer = setTimeout(() => {
      if (paused || destroyed) return;
      const s2 = replay(match);
      if (s2.currentPlayer !== p) return;
      const bot = getBot(p);
      if (!s2.openVisit) bot.startVisit();
      commit(bot.throwDart(s2.current.rem[p], 3 - s2.dartsInVisit, s2.current.isIn[p], match.settings));
    }, st.openVisit ? delay : delay * 1.6);
  }

  // ---------- Aktionen ----------
  function undo() {
    clearTimeout(botTimer);
    held = null; clearTimeout(heldTimer);
    clearPending(); clearTimeout(resultTimer);
    reopenRound();
    if (!hasHuman) undoDart(match);
    else {
      let any = false;
      while (undoDart(match)) {
        any = true;
        if (!isBot(replay(match).currentPlayer)) break;
      }
      if (!any) toast('Nichts zum Rückgängigmachen');
    }
    save(); draw(); resume();
  }

  function editDart(li, vi, di) {
    const raw = match.legs[li].visits[vi].darts[di];
    const info = raw.original ? h('p', { class: 'small muted' }, `Ursprünglich erkannt: ${raw.original.label}${raw.original.conf != null ? ` (Konfidenz ${Math.round(raw.original.conf * 100)} %)` : ''}`) : null;
    // steckt der Pfeil noch (Kamera-Pfeil dieses Spiels)? Dann kann ihn die Erkennung neu aufnehmen, z. B. nachdem der
    // Pfeil davor gezogen wurde – statt das Feld von Hand einzugeben
    const camNum = raw.camId && raw.camId.startsWith(`${camSession}:`) ? Number(raw.camId.slice(camSession.length + 1)) : null;
    const recap = inputMode === 'camera' && camNum != null && detector.dartMem.some((m) => m.id === camNum) ? h('button', {
      class: 'btn primary', onclick: () => {
        if (!possible()) return;
        const ev = lastImg && detector.recapture(lastImg, camNum);
        if (!ev) { toast('Der Pfeil ist nicht mehr zu sehen – bitte das Feld wählen.', 'err'); return; }
        const nd = makeDart(ev.hit.seg, ev.hit.mult);
        if (ev.conf < (settings.get('confThreshold') ?? DECISION.confThreshold)) { toast(`Neu erkannt: ${nd.label} (${Math.round(ev.conf * 100)} %) – zu unsicher, bitte das Feld wählen`); return; }
        close();
        if (nd.label === raw.label) { toast(`Neu erkannt: ${nd.label} bestätigt`, 'ok'); return; }
        camInfo.set(camNum, { conf: ev.conf, reasons: [] });
        correct(li, vi, () => replaceDart(match, li, vi, di, { ...nd, x: ev.board.x, y: ev.board.y, conf: ev.conf, source: 'camera', camId: raw.camId, revealed: true }));
        toast(`Neu erkannt: ${raw.label} → ${nd.label}`, 'ok');
      },
    }, icon('refresh'), 'Neu erkennen (Pfeil steckt noch)') : null;
    // war der Pfeil unsicher: die wahrscheinlichsten anderen Felder als Knöpfe (ein Tipp statt Tastenfeld)
    const alts = raw.unsure && camNum != null ? camInfo.get(camNum)?.alts : null;
    const pickField = (label) => {
      if (!possible()) return;
      close();
      noteTruth(raw, label);
      correct(li, vi, () => replaceDart(match, li, vi, di, { ...parseLabel(label), camId: raw.camId }));
      toast(`Korrigiert: ${raw.label} → ${label}`, 'ok');
    };
    const others = alts ? choiceLabels(raw.label, alts).filter((l) => l !== raw.label) : [];
    const quick = others.length ? h('div', { class: 'row', style: { flexWrap: 'wrap' } },
      h('span', { class: 'small muted' }, 'Oft gemeint:'), ...others.map((l) => h('button', { class: 'btn', onclick: () => pickField(l) }, l))) : null;
    // seit v79: Das Spiel läuft bei offenem Fenster weiter. Ist inzwischen im nächsten Leg geworfen, sagen statt still verlieren
    const possible = () => {
      const da = !!match.legs[li]?.visits[vi]?.darts[di];
      if (da && canEdit(match, li)) return true;
      close();
      toast(da ? 'Nicht mehr zu korrigieren: Das nächste Leg läuft schon.' : 'Diesen Dart gibt es nicht mehr.', 'err');
      return false;
    };
    editing = true;
    const close = modal({
      onClose: () => { editing = false; },
      title: `Dart ${di + 1} korrigieren: ${raw.label}`,
      body: h('div', { class: 'stack' }, quick, info, recap,
        inputPad((d) => {
          if (!possible()) return;
          close();
          if (raw.source === 'camera') noteTruth(raw, d.label);
          // camId behalten (seit v75): „Kein Pfeil“ danach muss den Pfeil in der Erkennung wiederfinden
          correct(li, vi, () => replaceDart(match, li, vi, di, raw.camId ? { ...d, camId: raw.camId } : d));
          toast(`Korrigiert: ${raw.label} → ${d.label}`, 'ok');
        }),
        h('button', { class: 'btn danger', onclick: () => {
          if (!possible()) return;
          close();
          if (raw.source === 'camera') noteTruth(raw, 'Kein Pfeil');
          // seit v52: Die Erkennung vergisst den Pfeil ebenfalls. Sonst hält z. B. ein gelöschtes Phantom (verschobene
          // Halterung) die Entnahme auf, weil es nie herausgezogen wird.
          if (inputMode === 'camera' && camNum != null) detector.forgetId(camNum);
          correct(li, vi, () => deleteDart(match, li, vi, di));
          toast('Dart gelöscht');
        } }, icon('trash'), 'Dart löschen')),
    });
  }

  function togglePause() {
    paused = !paused;
    clearTimeout(botTimer);
    if (!paused) scheduleBot();
    draw();
  }

  async function quit() {
    const choice = await new Promise((resolve) => {
      modal({
        title: 'Match beenden?',
        body: h('p', {}, 'Das Match ist gespeichert und kann später über das Dashboard fortgesetzt werden.'),
        onClose: () => resolve(null),
        actions: [
          { label: 'Verwerfen', kind: 'danger', onClick: () => resolve('discard') },
          { label: 'Später fortsetzen', kind: 'primary', onClick: () => resolve('later') },
        ],
      });
    });
    if (choice === 'discard') {
      if (!(await confirmDialog('Match endgültig löschen? Das kann nicht rückgängig gemacht werden.', { okLabel: 'Löschen', danger: true }))) return;
      discarded = true;
      try { await M.remove(match.id); } catch (e) { discarded = false; toast(`Löschen fehlgeschlagen: ${e.message}`, 'err'); return; }
      location.hash = '#/dashboard';
    } else if (choice === 'later') {
      await save();
      location.hash = '#/dashboard';
    }
  }

  // ---------- Kamera ----------
  let camRun = 0; // zählt Starts und Stopps: Ein überholter Start (Spiel verlassen, „Nur Tastenfeld“) hört sofort auf (seit v79)
  // Kameraausfall im Spiel (seit v79): von selbst neu starten, ohne Rückfrage, der Zustand steht in der Statuszeile. Erst sofort,
  // dann alle 5 s, nach einer halben Minute alle 15 s; im Hintergrund nicht (dort gibt es keine Kamera). Bis v78 blieb das letzte
  // Bild stehen und wurde weiter ausgewertet: Neue Pfeile fehlten ohne jeden Hinweis.
  let outage = null; // { at, tries }, bis wieder Bilder ausgewertet werden
  let retryTimer = null, camSize = '', camAspect = 16 / 9, keepRef = false;
  function onOutage(reason) {
    detector.note(`Kamera ausgefallen (${reason})`);
    if (outage) { retryCamera(); return; } // eben erst neu gestartet und schon wieder weg
    outage = { at: performance.now(), tries: 0 };
    startCamera(true);
  }
  function retryCamera(ms = outage.tries < 6 ? 5000 : 15000) {
    detStatus = 'Kamera ausgefallen – startet neu'; drawOverlay();
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { if (document.hidden) retryCamera(1000); else startCamera(true); }, ms);
  }
  const sizeNow = () => `${camera.resolution.w}x${camera.resolution.h}`;
  /** again: Neustart nach einem Ausfall. Bei derselben Kamera macht die Erkennung mit ihrem Bild der Scheibe weiter */
  async function startCamera(again = false) {
    const run = ++camRun, stale = () => destroyed || run !== camRun;
    clearTimeout(retryTimer); keepRef = false;
    if (again) {
      outage.tries++;
      retryCamera(20000); // falls der Browser gar nicht antwortet
    } else outage = null;
    focusReady = false; focusLog.length = 0; firstSnap = null;
    const cal = calibration.current;
    if (!cal) { inputMode = 'manual'; draw(); return; }
    try {
      const on = await camera.start(cal.deviceId || undefined, cal.label, settings.get('cameraHigh') !== false && !highOff, again);
      if (on === false || stale()) return;
      if (camera.fellBack) toast('Die gespeicherte Kamera wurde nicht gefunden – bitte unter „Kamera“ neu kalibrieren.', 'err');
      if (cal.zoom && camera.zoomInfo()) await camera.setZoom(cal.zoom);
      if (stale()) return;
      if (camera.track?.readyState !== 'live') throw new Error('Sie liefert kein Bild.');
      clearTimeout(retryTimer);
      camera.attach(camStage); overlayKey = '';
      if (again && detector.ref && !camera.fellBack && sizeNow() === camSize) {
        // dieselbe Kamera: gezählte Pfeile nicht noch einmal suchen, während des Ausfalls geworfene finden
        keepRef = true; settingsLocked = null;
        grabStats = { n: 0, ms: 0, t0: performance.now() };
        camera.startLoop(onFrame, LOOP.fps, onOutage);
        return;
      }
      // Anderes Bildformat als beim Kalibrieren (z. B. 4:3 statt 16:9) → Kalibrierung passt nicht mehr
      if (cal.aspect && Math.abs(camera.aspect - cal.aspect) > 0.02) {
        toast('Die Kamera liefert ein anderes Bildformat als beim Kalibrieren – es wird automatisch neu ausgerichtet.', 'err');
        needReadjust = true;
      } else if (cal.resolution?.w && camera.resolution.w && cal.resolution.w !== camera.resolution.w) {
        // andere Auflösung: Der Bildausschnitt der Kamera kann sich leicht verschieben
        needReadjust = true;
      }
      setupCrop(cal);
      grabStats = { n: 0, ms: 0, t0: performance.now() };
      camera.startLoop(onFrame, LOOP.fps, onOutage);
    } catch (e) {
      if (stale()) return;
      if (again && e.name !== 'NotAllowedError') { retryCamera(); return; }
      clearTimeout(retryTimer);
      toast(`Kamera nicht verfügbar: ${e.message}`, 'err');
      inputMode = 'manual';
      if (again) { held = null; clearTimeout(heldTimer); scheduleBot(); } // der Bot wartet sonst weiter auf das Ziehen
      draw();
    }
  }

  // Gelerntes über die Pfeile (Richtung im Bild, Länge der Spitze) je Kalibrierung merken: Es soll nicht bei
  // jedem Spiel neu gelernt werden müssen
  const MODEL_KEY = 'autodarts180-pfeile';
  function loadDartModel(cal) {
    try {
      const m = JSON.parse(localStorage.getItem(MODEL_KEY) || 'null');
      if (m && m.cal === cal.createdAt) detector.setModel(m.model);
    } catch { /* ohne Speicher wird neu gelernt */ }
  }
  function saveDartModel() {
    try { localStorage.setItem(MODEL_KEY, JSON.stringify({ cal: calibration.current?.createdAt, model: detector.getModel() })); } catch { /* egal */ }
  }

  // Nur der Bildausschnitt um die Scheibe wird ausgewertet → mehr Pixel pro Millimeter
  function setupCrop(cal) {
    // Ausschnitt inkl. des Bereichs, in den Pfeile herausragen; Auflösung so, dass die Scheibe
    // so viele Pixel pro Millimeter behält wie im reinen Scheibenausschnitt (max. 960 px breit)
    const res = camera.resolution;
    camSize = sizeNow();
    const bc = boardCrop(cal.H);
    crop = res.w && res.h ? dartCrop(cal.H, res.w, res.h) : bc;
    detMaxW = Math.min(960, Math.round((640 * crop.w) / bc.w));
    ({ crop, maxW: detMaxW } = camera.snapCrop(crop, detMaxW));
    // Spitze im feinen Kamerabild nachmessen, wenn die Kamera mehr Bildpunkte liefert als ausgewertet werden
    detector.fineGrab = res.w && crop.w * res.w > 1.15 * detMaxW ? (used) => camera.grabFine(crop, used) : null;
    cropHm = cropH(cal.H, crop);
    const img = camera.grab({ crop, maxW: detMaxW });
    detector.setCalibration(cropHm, img.width, img.height, cropView(crop, img.width, img.height));
    loadDartModel(cal);
    // Anzeige: quadratischer Ausschnitt um die Scheibe statt des ganzen Kamerabilds
    viewCrop = boardCrop(cal.H, 232);
    const { w, h: vh } = camera.resolution;
    camStage.style.aspectRatio = `${(viewCrop.w * w) / (viewCrop.h * vh)}`;
  }

  function stopCamera() {
    camRun++;
    clearTimeout(retryTimer); outage = null;
    camera.stop();
  }

  let pendingWarn = '';
  let settingsLocked = null;
  let focusReady = false; // Autofokus beim Start abwarten
  let firstSnap = null; // erstes Bild nach der Aufwärmphase: leere Scheibe, falls während des Scharfstellens schon geworfen wird
  const emptyKey = (img) => `${calibration.current?.createdAt}|${crop.x.toFixed(4)}|${crop.y.toFixed(4)}|${crop.w.toFixed(4)}|${img.width}x${img.height}`;
  const focusLog = [];
  let needReadjust = false;
  /** Bild der leeren Scheibe beim Start festhalten; img: erstes scharfes Bild */
  function startRef(img) {
    detector.rebase(img);
    // schon vor „bereit“ geworfen? Gegen ein Bild der leeren Scheibe prüfen (erstes Bild, falls gleich scharf, sonst
    // das aus dem letzten Spiel); die steckenden Pfeile werden dann gleich erkannt
    const sNow = frameMetrics(img).sharpness, key = emptyKey(img);
    const cands = [firstSnap && Math.abs(firstSnap.sharp - sNow) < 0.1 * sNow ? firstSnap : null, emptyCache && emptyCache.key === key && Date.now() - emptyCache.at < 30 * 60e3 ? emptyCache.snap : null];
    if (cands.some((c) => c && detector.adoptEmpty(c))) toast('Es stecken schon Pfeile – sie werden gewertet.');
    firstSnap = null;
  }
  function onFrame() {
    if (destroyed || !crop) return;
    const now = performance.now();
    // Aufwärmphase: Belichtung und Fokus stellen sich noch ein → nichts auswerten
    if (now - (camera.startedAt || 0) < 2500) { detStatus = 'Kamera stellt scharf …'; drawOverlay(); return; }
    // nach der Aufwärmphase Schärfe und Weißabgleich festhalten (wo der Browser das erlaubt)
    if (settingsLocked === null) { settingsLocked = false; camera.lockSettings().then((ok) => { settingsLocked = ok; }); }
    if (needReadjust) { needReadjust = false; readjust(); return; }
    const tGrab = performance.now();
    const img = camera.grab({ crop, maxW: detMaxW });
    lastImg = img;
    const msGrab = performance.now() - tGrab;
    grabStats.n++; grabStats.ms += msGrab;
    checkSpeed(msGrab);
    // Erst anfangen, wenn der Autofokus zur Ruhe gekommen ist: Ein unscharfes Leerbild als Referenz würde
    // später überall Kantenreste ergeben
    if (!focusReady) {
      const s = frameMetrics(img).sharpness;
      if (!firstSnap) firstSnap = { data: img.data.slice(), w: img.width, h: img.height, sharp: s };
      focusLog.push(s); if (focusLog.length > 12) focusLog.shift();
      // Trend statt Schwankung: Wackeln ändert die Schärfe von Bild zu Bild, der Autofokus in eine Richtung
      const avg = (l) => l.reduce((p, q) => p + q, 0) / l.length, m1 = avg(focusLog.slice(0, 6)), m2 = avg(focusLog.slice(6).length ? focusLog.slice(6) : [0]);
      if ((focusLog.length < 12 || Math.abs(m2 - m1) > 0.06 * m1) && now - (camera.startedAt || 0) < 7000) { detStatus = 'Kamera stellt scharf …'; drawOverlay(); return; }
      focusReady = true;
      if (outage) { detector.note(`Kamera läuft wieder nach ${((now - outage.at) / 1000).toFixed(1)} s`); outage = null; }
      if (keepRef) { keepRef = false; firstSnap = null; } else startRef(img);
    }
    // Pause (seit v47): Bild nur noch für Anzeige und „neu erkennen“ holen, nicht auswerten, langsamer Takt
    if (paused) { camera.setLoopFps(loopFps({ paused: true })); detStatus = 'pausiert'; drawOverlay(); return; }
    const events = detector.process(img);
    for (const ev of events) {
      // für „Erkennung speichern“: Bild vorher/nachher der letzten Pfeile (bleibt nur im Speicher)
      if ((ev.type === 'dart' || ev.type === 'reveal') && detector.lastRefBefore) {
        detLog.push({ fine: cutFine(ev, img), before: detector.lastRawBefore || detector.lastRefBefore, after: img, mask: detector.mask.slice(), state: `${ev.type === 'reveal' ? 'nachgewertet (gegen leere Scheibe), ' : ''}Pfeile davor ${Math.max(0, detector.dartsOnBoard - 1)}, ${ev.axis.fine ? `fein Stärke ${ev.axis.fine.strength.toFixed(1)} Spitze ${ev.axis.fine.m.toFixed(1)} mm verschoben ${ev.axis.fine.move.toFixed(1)} mm${ev.axis.fineUsed ? '' : ev.axis.fineConfirm ? ' (Feld bestätigt)' : ' (nicht übernommen)'}, ` : ''}Ausrichtung ${detector.lastShift ? detector.lastShift.tx.toFixed(2) + '/' + detector.lastShift.ty.toFixed(2) + ' Maßstab ' + (detector.lastShift.a || 0).toFixed(5) : '–'}, Schärfe ${(detector.sharpRatio || 1).toFixed(2)}, Rauschen ${detector.noise}`, tip: { ...ev.tip }, far: ev.far ? { ...ev.far } : null, round: detector.round, label: ev.hit.label, conf: ev.conf, reasons: ev.reasons, board: ev.board, at: Date.now() });
        if (detLog.length > 3) detLog.shift();
      }
      if ((ev.type === 'dart' || ev.type === 'reveal') && rounds.mode !== 'off') {
        rounds.step(ev, img, { round: detector.round, before: detector.lastRawBefore || detector.lastRefBefore, fine: detLog.length && detLog[detLog.length - 1].tip?.x === ev.tip?.x ? detLog[detLog.length - 1].fine : null, camId: camKey(ev.id),
          tipModel: detector.opts.tipNet ? tipModelState.name : null,
          trace: detector.takeTrace(), // Ablauf seit dem letzten Pfeil (seit v63)
          calib: calibInfo(img) });
        rounds.finish(finalOf).catch((e) => console.warn(e));
      }
      // Veränderung ohne erkannten Pfeil: Bild sammeln (seit v65)
      if (ev.type === 'unclear' && rounds.mode !== 'off') {
        rounds.unclear(ev, img, { round: detector.round, before: detector.lastRawBefore || detector.lastRefBefore, calib: calibInfo(img) });
        rounds.finish(finalOf).catch((e) => console.warn(e));
      }
      // letztes ruhiges Bild vor dem Ziehen (seit v65); gespeichert wird es nur bei Abprallern, Darts von Hand oder „unklar“
      if (ev.type === 'takeout' && rounds.mode !== 'off') rounds.pulled(ev.round - 1, detector.lastBeforePull, img);
      if (ev.type === 'takeout') saveDartModel();
      // gemerktes Leerbild für den nächsten Kamerastart; seit v77 auch das erneuerte, sobald sich die Kamera beruhigt hat
      if (ev.type === 'takeout' || ev.type === 'empty-fresh') { const snap = detector.emptySnapshot(); if (snap) emptyCache = { key: emptyKey(img), snap, at: Date.now() }; }
      if (ev.tip) ev.tip = uncropPoint(ev.tip, crop);
      handleDetection(ev);
    }
    detStatus = detector.status;
    // Kontrolle nur in ruhigen Momenten bei leerer, freier Scheibe – sie rechnet länger und darf das Spiel nicht
    // aufhalten (nicht direkt nach dem Herausziehen): beim Start einmal, danach höchstens alle 20 s
    const quiet = detector.stable > (trackedOnce ? 60 : 8);
    if (quiet && now - lastHealth > (trackedOnce ? 20000 : 1500)) {
      lastHealth = now;
      if (detector.isClear(img)) checkHealth(img);
    }
    drawOverlay();
    // Ruhetakt (seit v47): nach 2 s ohne Bewegung weniger Bilder holen, die erste Bewegung schaltet zurück (seit v73 auch ein leiser Einschlag)
    camera.setLoopFps(loopFps({ ready: focusReady, stable: detector.restFrames }));
  }

  // Kommt das Gerät mit der hohen Auflösung nicht mit, auf die normale umstellen. Die ersten Bilder nach dem Start sind oft langsam (Fokus, Speicher anlegen): erst danach messen, und zwar den
  // Median über viele Bilder, damit einzelne Ausreißer nicht umschalten. Umgestellt wird nur für diese Sitzung.
  let grabN = 0, grabMs = 0, highOff = false;
  // Bildholzeit und Bilder pro Sekunde seit dem Start der Kamera (für den Export, seit v47)
  let grabStats = { n: 0, ms: 0, t0: performance.now() };
  const grabList = [];
  function checkSpeed(ms) {
    grabN++; grabMs += (ms - grabMs) / Math.min(grabN, 20);
    if (grabN <= 60 || grabList.length >= 90) return;
    grabList.push(ms);
    if (grabList.length < 90 || !camera.high || camera.resolution.w * camera.resolution.h < 4e6) return;
    const med = [...grabList].sort((a, b) => a - b)[45];
    camera.grabMedian = med;
    if (med < 80) return;
    highOff = true;
    toast(`Hohe Kameraauflösung für dieses Spiel ausgeschaltet: ein Bild zu holen dauerte ${Math.round(med)} ms. Die Erkennung läuft mit normaler Auflösung weiter.`);
    startCamera();
  }

  /** Ausschnitt um den Pfeil in Kameraauflösung (davor und danach) für „Erkennung speichern“ */
  const FINE = 672;
  function cutFine(ev, img, before = detector.lastFineBefore, after = detector.curFine) {
    if (!before || !after) return null;
    try {
      const k = after.w / img.width, cx = ev ? ((ev.tip.x * img.width + ev.far.x) / 2) * k : after.w / 2, cy = ev ? ((ev.tip.y * img.height + ev.far.y) / 2) * k : after.h / 2;
      const s = Math.min(FINE, after.w, after.h), x = Math.max(0, Math.min(after.w - s, Math.round(cx - s / 2))), y = Math.max(0, Math.min(after.h - s, Math.round(cy - s / 2)));
      const cut = (f) => f.canvas.getContext('2d').getImageData(x, y, s, s);
      return { k, s, x, y, before: cut(before), after: cut(after) };
    } catch { return null; }
  }

  const warnStreak = {};

  let trackFails = 0, trackedUntil = 0, trackedOnce = false;
  function checkHealth(img) {
    const cal = calibration.current;
    const refQ = cal.cropQuality ?? (cal.version >= 2 ? cal.quality : null);
    // Dauerhaft exakt: bei jeder freien Scheibe still um Bruchteile von Millimetern nachführen
    // Die Erkennung gleicht kleine Verschiebungen selbst aus; nachkalibriert wird beim Start und erst wieder,
    // wenn die Scheibe im Bild deutlich gewandert ist
    const tracked = !trackedOnce || detector.drift() > 3 ? autoTrack(img, refQ) : false;
    trackedOnce = true;
    const hc = healthCheck(img, cropHm, { quality: refQ, brightness: cal.version >= 2 ? cal.brightness : null });
    if (refQ != null && hc.quality < refQ - 0.03) {
      trackFails = tracked ? 0 : trackFails + 1;
      if (trackFails < 2) return; // erst nach mehreren erfolglosen Versuchen warnen
    } else trackFails = 0;
    // Warnung erst, wenn sie dreimal hintereinander (≈ 12 s) bei freier Scheibe auftritt
    const codes = new Set(hc.warnings.map((w) => w.code));
    for (const k of Object.keys(warnStreak)) if (!codes.has(k)) delete warnStreak[k];
    for (const c of codes) warnStreak[c] = (warnStreak[c] || 0) + 1;
    const show = hc.warnings.filter((w) => warnStreak[w.code] >= 3);
    const before = camWarnings.map((w) => w.text).join();
    camWarnings = show;
    if (before !== camWarnings.map((w) => w.text).join()) drawWarnings();
  }

  // Kleine Lageänderung automatisch ausgleichen (nur bei leerer Scheibe)
  function autoTrack(img, refQ) {
    // erst grob über die Farben, dann präzise über die gemessenen Ring- und Drahtkanten
    const before = fitScore(img, cropHm, 1);
    const r = refine(img, pointsFromH(cropHm), { maxEvals: 600, rotationScan: 0 });
    let Hn = r?.H && r.score >= before - 0.002 ? r.H : cropHm;
    const er = edgeRefine(img, Hn);
    if (er) Hn = er.H;
    const move = boardShiftMm(cropHm, Hn);
    if (move < 0.3 || move > 25) return false; // winzig: unnötig; sehr groß: nicht still übernehmen
    const q = calibrationQuality(img, Hn).score;
    if (refQ != null && q < refQ - 0.03) return false;
    const cal = calibration.current;
    const H = uncropH(Hn, crop);
    const updated = { ...cal, H, points: pointsFromH(H), trackedAt: Date.now() };
    calibration.save(updated);
    if (move < 8) {
      // gleicher Bildausschnitt: nur die Lage nachführen
      cropHm = Hn;
      detector.updateCalibration(cropHm, img, cropView(crop, img.width, img.height));
    } else {
      setupCrop(updated);
      detector.rebase(camera.grab({ crop, maxW: detMaxW }));
    }
    camWarnings = []; drawWarnings();
    if (move >= 1) trackedUntil = performance.now() + 4000; // Hinweis nur bei spürbarer Korrektur
    return true;
  }

  // Kalibrierung im laufenden Spiel nachjustieren (z. B. Handy minimal verrutscht)
  let adjusting = false;
  async function readjust() {
    if (adjusting || !camera.active) return;
    adjusting = true;
    toast('Justiere nach …');
    await new Promise((r) => setTimeout(r, 30));
    try {
      const cal = calibration.current;
      const full = camera.grab({ maxW: 1280 });
      const r = refineOrAuto(full, cal.points);
      const q = r?.H ? calibrationQuality(full, r.H).score : 0;
      if (q < 0.85) { toast(`Nachjustieren hat nicht gereicht (${Math.round(q * 100)} %) – bitte unter „Kamera“ neu kalibrieren.`, 'err'); return; }
      const c = boardCrop(r.H);
      const cropImg = camera.grab({ crop: c, maxW: 640 });
      const updated = { ...cal, H: r.H, points: r.points, aspect: camera.aspect, resolution: camera.resolution, quality: q, cropQuality: calibrationQuality(cropImg, cropH(r.H, c)).score, brightness: frameMetrics(cropImg).brightness, createdAt: Date.now(), version: 3 };
      await calibration.save(updated);
      setupCrop(updated);
      detector.rebase(camera.grab({ crop, maxW: detMaxW }));
      camWarnings = []; pendingWarn = ''; trackFails = 0;
      for (const k of Object.keys(warnStreak)) delete warnStreak[k];
      drawWarnings();
      toast(`Kalibrierung nachjustiert (${Math.round(q * 100)} %)`, 'ok');
    } finally { adjusting = false; }
  }

  /**
   * Kalibrierung und Lage zu einer gesammelten Aufnahme. pose (seit v56): Lage der Scheibe gegenüber der Kalibrierung, damit
   * der Abspieltest ein Verrutschen nachstellen kann
   */
  function calibInfo(img) {
    return { H: Array.from(cropHm), crop: { ...crop }, w: img.width, h: img.height, view: cropView(crop, img.width, img.height), calAt: calibration.current?.createdAt ?? null, model: detector.getModel(), pose: detector.pose(),
      camera: { w: camera.resolution.w, h: camera.resolution.h, grabMs: grabStats.n ? Math.round((grabStats.ms / grabStats.n) * 10) / 10 : null, perSec: Math.round((grabStats.n / Math.max(1, (performance.now() - grabStats.t0) / 1000)) * 10) / 10 } };
  }

  function handleDetection(ev) {
    const st = replay(match);
    const p = st.currentPlayer;
    if (ev.type === 'takeout') {
      hideMarkers();
      held = null; clearTimeout(heldTimer);
      beyond = []; // die Runde ist vorbei, nichts davon gehört in die nächste
      if (match.status === 'finished') { toResult(); return; }
      // kein „Pfeile entfernt – bereit“ mehr bei jedem Wechsel (seit v48): die Statuszeile im Kamerabild zeigt „bereit“,
      // offene Rückfragen stehen ohnehin darüber
      // offene Pfeile, die nicht freigelegt wurden: jetzt doch nachfragen (nur Einstellung „Nachfragen“)
      if (pending.some((pd) => pd.open)) { for (const pd of pending) pd.open = false; sfx('miss'); }
      // im Bot-Zug erkannt und schon wieder weg: kein Pfeil des Spielers (seit v68, Export v67: ein Phantom nach „Pfeile
      // entfernt“ wurde sonst Dart 1, und der erste echte Pfeil beendete die Aufnahme mit 0, 0)
      if (deferred.length && DECISION.dropGoneDeferred !== false) {
        const gone = deferred.filter((d) => d.round < ev.round);
        if (gone.length) { deferred = deferred.filter((d) => !gone.includes(d)); toast(`${gone.map((d) => d.dart.label).join(', ')} im Bot-Zug wieder weg – nicht gezählt`); }
      }
      // weniger als 3 Darts gezählt und alles gezogen: die übrigen sind abgeprallt (seit v49, keine Fehlermeldung mehr)
      closeBounced();
      draw();
      scheduleBot();
      return;
    }
    if (ev.type === 'lighting') { toast('Lichtveränderung erkannt – Referenzbild aktualisiert'); return; }
    if (ev.type === 'reveal') { onReveal(ev); return; }
    if (ev.type !== 'dart') return;
    if (match.status !== 'running' || p == null) return;
    const d = makeDart(ev.hit.seg, ev.hit.mult);
    // aus einer Runde, deren Aufnahme schon vorbei ist (z. B. spät gefunden, nachdem ein Pfeil von Hand eingetragen wurde
    // und die Aufnahme überworfen hat): nicht der nächsten Aufnahme oder dem nächsten Spieler zubuchen (bis v53 schon)
    const over = closedRound != null && closedRound === detector.round;
    const dart = { ...d, x: ev.board.x, y: ev.board.y, conf: ev.conf, source: 'camera', camId: camKey(ev.id) };
    const thr = settings.get('confThreshold') ?? DECISION.confThreshold;
    const sure = ev.conf >= thr;
    camInfo.set(ev.id, { conf: ev.conf, reasons: ev.reasons || [], alts: sure ? null : detector.alternatives(ev) });
    if (over) {
      // gemerkt, falls eine Korrektur die Aufnahme wieder öffnet (seit v75)
      if (!sure && settings.get('uncertain') !== 'ask') dart.unsure = true;
      beyond.push({ dart, round: detector.round });
      toast(`${d.label} gehört zur beendeten Aufnahme – nicht gezählt`);
      return;
    }
    if (ev.late) toast(`Verdeckter Pfeil nachträglich erkannt: ${d.label}`, 'ok');
    // Unsichere Pfeile automatisch zählen (seit v43, Standard): sofort mit dem wahrscheinlichsten Feld, per Antippen
    // korrigierbar, beim Ziehen still nachgewertet. Seit v75 ohne Ausnahme (Nutzer 23.12.2026: „es sollen allgemein keine
    // Abfragen kommen“): Auch ein unsicherer Pfeil, der das Leg beendet oder überwirft, zählt sofort. Die Aufnahme bleibt
    // dann stehen, bis die Pfeile gezogen sind, und lässt sich so lange korrigieren. DECISION.alwaysCount false: wie bis v74.
    const auto = !sure && settings.get('uncertain') !== 'ask' && (DECISION.alwaysCount !== false || !decides(dart));
    if (auto) dart.unsure = true;
    if (!sure) rounds.problem(dart.camId);
    if ((sure || auto) && !pending.length) {
      commitCamera(dart, detector.round);
    } else {
      // Unsicher: nicht nachfragen, solange die Pfeile stecken. Der Pfeil bleibt offen und wird nachgewertet, sobald
      // die Pfeile, die ihn verdecken, gezogen sind (feststehende Pfeile danach warten nur wegen der Reihenfolge)
      const counted = sure || auto, later = !counted && settings.get('revealLater') !== false;
      pending.push({ dart, ev, round: detector.round, sure: counted, open: later, first: { label: dart.label, conf: ev.conf, reasons: ev.reasons || [] }, alts: counted ? [] : camInfo.get(ev.id).alts });
      if (later) detector.setOpen(ev.id, true);
      else if (!counted) sfx('miss');
      // drei Pfeile geworfen (gezählt + offen): Die Aufnahme ist vorbei, es geht ans Ziehen
      if (!isBot(p) && (st.openVisit ? st.openVisit.dartCount : 0) + pending.length >= 3) detector.awaitTakeout();
      draw();
    }
  }

  /** Pfeile in der Warteschlange, die feststehen, der Reihe nach verbuchen */
  function flushPending() {
    while (pending.length && pending[0].sure) { const pd = pending.shift(); commitCamera(pd.dart, pd.round); }
    // nach dem Ziehen bestätigt und noch keine 3 Darts: der Rest ist abgeprallt
    if (!pending.length) closeBounced();
    draw();
  }

  /** Ein offener Pfeil ist freigelegt und neu ausgewertet */
  function onReveal(ev, forced = false) {
    const pd = pending.find((q) => q.ev.id === ev.id);
    if (!pd) { correctCounted(ev); return; }
    // „bestätigt“ heißt: gleiches Feld wie die erste, unabhängige Messung beim Wurf (nicht wie eine frühere Nachwertung)
    const d = makeDart(ev.hit.seg, ev.hit.mult), resolves = revealResolves(ev, settings.get('confThreshold') ?? DECISION.confThreshold, { label: pd.first?.label ?? pd.dart.label, conf: pd.ev.conf, reasons: pd.first?.reasons || pd.ev.reasons });
    // steht schon fest und wartet nur auf die Reihenfolge: wie ein gezählter Pfeil behandeln
    if (pd.sure) {
      if (!shouldCorrect({ label: pd.dart.label, conf: pd.ev.conf, reasons: pd.ev.reasons }, ev, settings.get('confThreshold') ?? DECISION.confThreshold)) return;
      toast(`Nachgewertet: ${pd.dart.label} → ${d.label}`, 'ok');
      pd.dart = { ...d, x: ev.board.x, y: ev.board.y, conf: ev.conf, source: 'camera', revealed: true, camId: camKey(ev.id) };
      pd.ev = { ...ev, reasons: [] };
      draw();
      return;
    }
    // ein unsicherer neuer Vorschlag ersetzt den bisherigen nur, wenn er sicherer ist
    if (!resolves && !forced && !revealSuggests({ conf: pd.ev.conf }, ev)) return;
    const before = pd.dart.label;
    pd.dart = { ...d, x: ev.board.x, y: ev.board.y, conf: ev.conf, source: 'camera', revealed: true, camId: camKey(ev.id) };
    pd.ev = { ...ev, reasons: ['nachgewertet', ...(ev.reasons || [])] };
    // der bisherige Vorschlag bleibt als zweiter Knopf (die Nachwertung kann auch danebenliegen)
    pd.alts = [...(before !== d.label ? [{ label: before }] : []), ...detector.alternatives(ev)];
    if (resolves) {
      pd.sure = true; pd.open = false; detector.setOpen(ev.id, false);
      toast(`Nachgewertet: ${d.label}`, 'ok');
      flushPending();
    } else {
      if (!forced) toast(`Nachgewertet, aber noch unsicher: ${d.label}`);
      draw();
    }
  }

  /** Schon gezählter Pfeil, jetzt frei zu sehen: korrigieren, wenn die freie Sicht sicher etwas anderes zeigt */
  function correctCounted(ev) {
    const key = camKey(ev.id), li = [match.legs.length - 1, match.legs.length - 2].find((l) => l >= 0 && canEdit(match, l) && match.legs[l].visits.some((v) => v.darts.some((x) => x.camId === key)));
    // hinter dem Ende der Aufnahme gemerkt: dort das bessere Feld übernehmen
    const q = beyond.find((x) => x.dart.camId === key);
    const besser = { ...makeDart(ev.hit.seg, ev.hit.mult), x: ev.board.x, y: ev.board.y, conf: ev.conf, source: 'camera', camId: key, revealed: true };
    if (q && ev.conf > (q.dart.conf ?? 0)) q.dart = besser;
    if (improveCut(match, key, besser)) save();
    if (li == null) return;
    const visits = match.legs[li].visits;
    for (let vi = visits.length - 1; vi >= 0; vi--) {
      const di = visits[vi].darts.findIndex((x) => x.camId === key);
      if (di < 0) continue;
      const old = visits[vi].darts[di], info = camInfo.get(ev.id) || { conf: old.conf, reasons: [] };
      // vom Spieler bestätigt oder gewählt: nie automatisch überschreiben
      if (old.confirmed || old.corrected) return;
      if (!shouldCorrect({ label: old.label, conf: info.conf, reasons: info.reasons }, ev, settings.get('confThreshold') ?? DECISION.confThreshold)) {
        // unsicher gezählt, die freie Sicht zeigt klar dasselbe Feld: Markierung „?“ entfällt
        if (old.unsure && ev.conf >= DECISION.correctMin && makeDart(ev.hit.seg, ev.hit.mult).label === old.label) { delete old.unsure; save(); draw(); }
        return;
      }
      const d = makeDart(ev.hit.seg, ev.hit.mult);
      camInfo.set(ev.id, { conf: ev.conf, reasons: [] });
      correct(li, vi, () => replaceDart(match, li, vi, di, { ...d, x: ev.board.x, y: ev.board.y, conf: ev.conf, source: 'camera', camId: key, revealed: true }), { pulling: true });
      toast(`Nachgewertet: ${old.label} → ${d.label}`, 'ok');
      return;
    }
  }

  let overlayKey = '';
  function drawOverlay() {
    const cal = calibration.current;
    if (!cal || inputMode !== 'camera') return;
    const st = replay(match);
    // ersetzt die früheren Hinweiszeilen unter dem Bild (seit v48): Pfeile ziehen, danach wirft ggf. der Bot
    const takeout = detStatus === 'warte auf Entfernen', botNext = takeout && match.status === 'running' && st.currentPlayer != null && isBot(st.currentPlayer);
    const text = `Erkennung: ${takeout ? 'Pfeile ziehen' : detStatus || '…'}${botNext ? ' · dann wirft der Bot' : ''}${performance.now() < trackedUntil ? ' · Kalibrierung nachgeführt' : ''}${settingsLocked ? ' · Fokus fixiert' : ''}`;
    if (camStatus.textContent !== text) camStatus.textContent = text;
    if (!outage || camera.active) camAspect = camera.aspect; // während eines Ausfalls kennt die Kamera ihr Bildformat nicht
    const last = lastVisit(st), v = last?.v;
    // Würfe des Bots stecken nicht in der Scheibe
    const skip = v && isBot(v.p) ? Infinity : last?.key === hidden.key ? hidden.n : 0;
    // Nur neu zeichnen, wenn sich etwas geändert hat (seit v75, Akku; bis v74 mit jedem Kamerabild, 10–15-mal pro Sekunde)
    const key = JSON.stringify([camStage.clientWidth, camStage.clientHeight, devicePixelRatio, camAspect, viewCrop, cal.H, skip, (v?.darts || []).map((d) => [d.label, d.x, d.y]),
      pending.map((pd) => [pd.round === undefined || pd.round === detector.round, pd.ev.tip, pd.dart.label])]);
    if (key === overlayKey && camera.video.parentNode === camStage) return;
    overlayKey = key;
    const rect = zoomRect(camStage, camAspect, viewCrop);
    placeVideo(camera.video, rect);
    const ctx = sizeCanvas(camCanvas, camStage);
    drawBoard(ctx, cal.H, rect, { color: 'rgba(61,220,132,0.35)', numbers: false });
    for (const [i, d] of (v?.darts || []).entries()) {
      if (i < skip || !Number.isFinite(d.x)) continue;
      const q = applyH(cal.H, d.x, d.y);
      drawMarker(ctx, rect, q.x, q.y, `${d.label} – ${d.score}`);
    }
    for (const pd of pending) if (pd.round === undefined || pd.round === detector.round) drawMarker(ctx, rect, pd.ev.tip.x, pd.ev.tip.y, `${pd.dart.label}?`, '#f5b83d');
  }

  // ---------- Darstellung ----------
  /** Was als Nächstes zu treffen ist (für die freien Dart-Felder): ab 170 Rest der beste Weg zum Finish */
  function targetPlan(st) {
    const p = st.currentPlayer;
    if (match.status !== 'running' || p == null || isBot(p)) return [];
    if (!st.current.isIn[p]) return [{ label: 'D', note: 'Einstieg' }];
    const rem = st.current.rem[p], left = 3 - st.dartsInVisit;
    if (rem > 180 || left < 1) return [];
    const info = checkoutInfo(rem, left, match.settings);
    if (info.possible) return info.routes[0].darts.map((d, i, l) => ({ label: d.label, note: i === l.length - 1 ? 'Finish' : null }));
    // mit den restlichen Darts nicht zu beenden: Plan für alle restlichen Darts, der einen guten Rest stehen lässt
    // (seit v54; bis v53 nur ein Feld, aus einer Bewertung, die z. B. bei 159 S2 vorschlug). Nach jedem Dart neu.
    if (rem > 170 || !info.plan) return [];
    return info.plan.darts.map((d, i, l) => ({ label: d.label, note: i === l.length - 1 ? `lässt ${info.plan.leave}` : null }));
  }

  function draw() {
    if (destroyed) return;
    const st = replay(match);
    const ms = matchStats(match);
    const s = match.settings;
    const p = st.currentPlayer;
    const hold = heldVisit(st), hv = hold?.v || null; // fertige Aufnahme, die noch angezeigt wird (auch die letzte eines Legs)
    const cur = hold ? st.legs[hold.li] : st.current;
    const shownP = hv ? hv.p : p;

    // Kopfzeile
    clear(top);
    const legInfo = s.setsToWin > 1 ? `Set ${cur.set} · Leg ${cur.leg}` : `Leg ${cur.leg}`;
    top.append(
      h('div', { class: 'info' }, `${s.startScore} · ${s.inMode === 'double' ? 'Double-In · ' : ''}${s.outMode === 'double' ? 'Double-Out' : s.outMode === 'master' ? 'Master-Out' : 'Straight-Out'} · ${legInfo}`),
      h('div', { class: 'row' },
        h('button', { class: 'btn sm', onclick: togglePause, title: 'Pause' }, icon(paused ? 'play' : 'pause'), paused ? 'Weiter' : 'Pause'),
        h('button', { class: 'btn sm ghost', onclick: quit }, icon('x'))));

    // Spielerkarten
    clear(playersEl);
    match.players.forEach((pl, i) => {
      const ps = ms.players[i];
      const lastV = [...cur.visits].reverse().find((v) => v.p === i && v.closed);
      // ohne Sets alle gewonnenen Legs (seit v75): legsInSet springt mit dem letzten Leg auf 0, der Sieger stand dann mit „Legs 0“ da
      const legsTxt = s.setsToWin > 1 ? `S ${st.setsWon[i]} · L ${st.legsInSet[i]}` : `Legs ${st.legsTotal[i]}`;
      playersEl.append(h('div', { class: `pcard ${i === shownP ? 'active' : ''}` },
        h('div', { class: 'phead' },
          h('div', { class: 'name' }, pl.isBot ? icon('bot') : null, h('span', {}, pl.name), cur.starter === i ? h('span', { class: 'badge', title: 'Hat das Leg begonnen' }, '●') : null),
          h('div', { class: 'legs' }, legsTxt)),
        h('div', { class: 'rem' }, cur.rem[i]),
        h('div', { class: 'meta' },
          h('span', {}, 'Ø ', h('b', {}, fmt.avg(ps.average))),
          h('span', {}, 'F9 ', h('b', {}, fmt.avg(ps.first9))),
          h('span', {}, 'Darts ', h('b', {}, ps.darts))),
        h('div', { class: 'last' }, lastV ? `Letzte: ${lastV.bust ? 'Bust' : lastV.scored} (${lastV.darts.map((d) => d.label).join(' ')})` : ' ')));
    });

    // Aktuelle Aufnahme
    clear(visitEl);
    const ov = st.openVisit, sv = ov || hv;
    const li = hold ? hold.li : match.legs.length - 1;
    const vi = sv ? match.legs[li].visits.length - 1 : -1;
    // geworfene Darts; in den freien Feldern steht der Weg zum Finish (nach jedem Wurf neu berechnet)
    const plan = hv ? [] : targetPlan(st);
    const thrown = sv?.darts.length || 0;
    // noch nicht verbuchte Kamera-Pfeile dieser Aufnahme (offen oder in der Reihe wartend)
    const pend = !hv && p != null && !isBot(p) && !pending.some((q) => q.replaces) ? pending : [];
    // freie Felder antippen: Dart von Hand nachtragen (im Kameramodus gibt es kein Tastenfeld darunter)
    const canAdd = inputMode === 'camera' && !hv && match.status === 'running' && p != null && !isBot(p) && !paused;
    for (let k = 0; k < 3; k++) {
      // solange Pfeile warten, steht der Rest nicht fest: dann keine Zielvorschläge (bis v53 der Plan, um sie verschoben)
      const d = sv?.darts[k], q = !d && pend[k - thrown], t = !pend.length && plan[k - thrown];
      const add = canAdd && !q ? () => addManual(thrown + pend.length + 1) : null;
      if (q) {
        // erkannt, aber noch nicht gezählt: sieht aus wie ein Pfeil (fester Rand, Warnfarbe), nicht wie ein Zielvorschlag
        // (bis v53 gestrichelt wie ein Vorschlag; Export 06.12.2026: D11 wartete, der Nutzer hielt sie für nicht erkannt)
        visitEl.append(h('div', { class: 'dslot pending', title: q.open ? 'Wird nachgewertet, sobald die verdeckenden Pfeile gezogen sind' : q.sure ? 'Wartet auf die Pfeile davor' : 'Antippen, um das Feld zu wählen', onclick: q.sure ? null : q.open ? () => pendingDialog(q) : () => resolvePending('correct', q) }, q.dart.label, h('small', {}, q.open ? 'prüfen' : q.sure ? 'wartet' : 'bestätigen')));
      } else if (d) {
        // unsicher gezählte Pfeile sehen aus wie alle anderen (Wunsch des Nutzers 02.12.2026); Antippen korrigiert
        visitEl.append(h('div', { class: `dslot pop ${d.bust ? 'bust' : ''}`, title: 'Antippen zum Korrigieren', onclick: () => editDart(li, vi, k) },
          d.source === 'camera' ? icon('camera', 'cam') : null, d.label, h('small', {}, d.bounce ? 'abgeprallt' : d.points)));
      } else if (t) {
        visitEl.append(h('div', { class: 'dslot empty target', title: add ? 'Vorgeschlagenes Feld – antippen, um einen Dart von Hand einzutragen' : 'Vorgeschlagenes Feld', onclick: add }, t.label, h('small', {}, t.note || `Dart ${k + 1} · Ziel`)));
      } else {
        visitEl.append(h('div', { class: `dslot empty ${add ? 'addable' : ''}`, title: add ? 'Antippen, um einen Dart von Hand einzutragen' : null, onclick: add }, '–', h('small', {}, `Dart ${k + 1}`)));
      }
    }
    visitEl.append(h('div', { class: 'vsum' }, sv ? (sv.bust ? 'Bust' : sv.scored) : 0, h('small', {}, hv ? `Aufnahme ${match.players[hv.p].name}` : 'Aufnahme')));

    // Match beendet
    clear(checkoutEl);
    if (match.status === 'finished') {
      checkoutEl.append(h('div', { class: 'checkout' }, h('span', { class: 'lbl' }, 'Match beendet'), h('span', { class: 'route' }, `${match.players[match.winner].name} gewinnt`),
        inputMode === 'camera' && detector.awaitingTakeout ? h('button', { class: 'btn sm', onclick: toResult }, 'Ergebnis') : null));
    }

    drawPending();
    drawWarnings();

    // Eingabe: im Kameramodus kein Tastenfeld (eingetragen und korrigiert wird über Dart 1–3)
    const botTurn = p != null && isBot(p);
    game.classList.toggle('cam-mode', inputMode === 'camera');
    camStage.classList.toggle('hidden', inputMode !== 'camera');
    padWrap.classList.toggle('hidden', inputMode === 'camera');
    pad.style.pointerEvents = botTurn || paused ? 'none' : '';
    pad.style.opacity = botTurn || paused ? '0.4' : '';

    // Knöpfe: die drei wichtigsten in einer Reihe, der Rest unter „Mehr“
    clear(actionsEl);
    const waitingTakeout = inputMode === 'camera' && detector.awaitingTakeout;
    actionsEl.append(
      h('button', { class: 'btn', onclick: undo, disabled: paused }, icon('undo'), 'Rückgängig'),
      waitingTakeout && !botTurn
        ? h('button', { class: 'btn primary', onclick: resetReference, title: 'Die Kamera erkennt das Herausziehen meist selbst' }, icon('hand'), 'Pfeile entfernt')
        : h('button', { class: 'btn', disabled: !ov || !ov.dartCount || botTurn || paused, onclick: () => { endVisit(match); if (inputMode === 'camera') { detector.awaitTakeout(); holdVisit(0); } save(); draw(); scheduleBot(); } }, icon('check'), 'Aufnahme beenden'),
      h('button', { class: 'btn', onclick: () => showMore(st) }, icon('more'), 'Mehr'));
    // Im Kameramodus keine Hinweiszeilen (Pfeile ziehen, Bot wartet, Pause): sie schoben das Kamerabild hin und her
    // (Wunsch des Nutzers 03.12.2026, seit v48); den Zustand zeigt die Statuszeile im Kamerabild
    if (paused && inputMode !== 'camera') actionsEl.append(h('div', { class: 'notice slim warn' }, 'Match pausiert.'));

    drawLog(st);
    drawOverlay();
  }

  /** Dart von Hand nachtragen (Tipp auf ein freies Feld der Aufnahme) */
  function addManual(n) {
    const close = modal({
      title: `Dart ${n} eintragen`,
      body: inputPad((d) => {
        close();
        // gehört zur Runde, deren Pfeile gerade stecken: der Erkennung melden, damit sie ihn nicht noch einmal sucht
        if (inputMode === 'camera' && (!replay(match).openVisit || visitRound === detector.round)) detector.noteManual();
        commit({ ...d, source: 'manual' });
      }),
    });
  }

  /** Weitere Aktionen und der Verlauf (auf dem Handy statt einer langen Seite) */
  function showMore(st) {
    const p = st.currentPlayer, botTurn = p != null && isBot(p), ov = st.openVisit;
    const act = (label, ic, fn, { disabled = false, kind = '' } = {}) => h('button', { class: `btn ${kind}`, disabled, onclick: () => { close(); fn(); } }, icon(ic), label);
    const list = h('div', { class: 'more-actions' },
      act('Aufnahme wiederholen', 'refresh', () => { clearOpenVisit(match); clearPending(); reopenRound(); save(); draw(); }, { disabled: !ov || botTurn || paused }),
      act('Aufnahme löschen', 'undo', async () => { if (!(await confirmDialog('Die komplette letzte Aufnahme entfernen?'))) return; clearTimeout(botTimer); undoVisit(match); clearPending(); reopenRound(); save(); draw(); scheduleBot(); }, { disabled: botTurn || paused }),
      inputMode === 'camera' ? act(detector.awaitingTakeout ? 'Pfeile entfernt' : 'Referenzbild neu', 'hand', resetReference) : null,
      inputMode === 'camera' ? act('Letzten Pfeil neu erkennen', 'refresh', redetect, { disabled: !lastImg || botTurn }) : null,
      inputMode === 'camera' ? act('Erkennung speichern', 'download', exportDetections) : null,
      calibration.current ? act(inputMode === 'camera' ? 'Nur Tastenfeld (Kamera aus)' : 'Kamera an', inputMode === 'camera' ? 'hand' : 'camera', () => { held = null; inputMode = inputMode === 'camera' ? 'manual' : 'camera'; match.inputMode = inputMode; save(); if (inputMode === 'camera') startCamera(); else stopCamera(); draw(); }) : null);
    const log = h('div', {});
    drawLog(st, log, () => close());
    const close = modal({ title: 'Mehr', body: h('div', { class: 'stack' }, list, log) });
  }

  // Diagnosebilder der letzten (bis zu 3) erkannten Pfeile und des aktuellen Zustands, je ein Bild (2048 px breit):
  // Ausschnitte in Kameraauflösung ohne eingezeichnete Linien, darunter die Übersicht. Bleibt lokal, bis du es selbst weitergibst.
  async function exportDetections() {
    const now = lastImg && detector.diagnose(lastImg);
    const rows = detLog.slice();
    if (now) rows.push({ before: now.empty, after: lastImg, mask: now.mask, state: now.text, now: true, fine: detector.fineGrab && detector.emptyFine ? cutFine(null, lastImg, detector.emptyFine, camera.grabFine(crop, [detector.refFine, detector.emptyFine])) : null });
    if (!rows.length) { toast('Noch kein Bild vorhanden'); return; }
    const version = await versionText();
    const toCanvas = (data, w, hh) => { const c = document.createElement('canvas'); c.width = w; c.height = hh; c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(data), w, hh), 0, 0); return c; };
    const files = [], stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    let nr = 0;
    for (const e of rows) {
      const old = !e.now && e.round !== detector.round && !(detector.awaitingTakeout && e.round === detector.round);
      const title = e.now ? '' : old ? 'aus voriger Aufnahme' : `${++nr}. erkannt`;
      const w = e.after.width, hh = e.after.height;
      const before = toCanvas(e.before, w, hh), after = toCanvas(e.after.data, w, hh);
      const m = new Uint8ClampedArray(e.after.data);
      for (let p = 0; p < e.mask.length; p++) if (e.mask[p]) { m[p * 4] = 255; m[p * 4 + 1] = 0; m[p * 4 + 2] = 255; }
      const mask = toCanvas(m, w, hh);
      // oben: Ausschnitte um den Pfeil (bzw. die Scheibenmitte) in Kameraauflösung, sonst in Auswerteauflösung
      const S = 672, head = 64, ov = 1016, oh = Math.round((ov * hh) / w), c = document.createElement('canvas');
      c.width = 2048; c.height = head + S + 16 + oh;
      const g = c.getContext('2d');
      g.fillStyle = '#111'; g.fillRect(0, 0, c.width, c.height);
      const cx = e.tip ? (e.tip.x * w + (e.far ? e.far.x : e.tip.x * w)) / 2 : w / 2, cy = e.tip ? (e.tip.y * hh + (e.far ? e.far.y : e.tip.y * hh)) / 2 : hh / 2;
      let x0, y0, s, k = 1; // Ausschnitt in Auswertepixeln
      g.imageSmoothingEnabled = false;
      if (e.fine) {
        k = e.fine.k; s = e.fine.s / k; x0 = e.fine.x / k; y0 = e.fine.y / k;
        const b = toCanvas(e.fine.before.data, e.fine.s, e.fine.s), f = toCanvas(e.fine.after.data, e.fine.s, e.fine.s);
        [b, f, f].forEach((img, n) => g.drawImage(img, 0, 0, e.fine.s, e.fine.s, n * (S + 16), head, S, S));
      } else {
        s = 336; x0 = Math.max(0, Math.min(w - s, Math.round(cx - s / 2))); y0 = Math.max(0, Math.min(hh - s, Math.round(cy - s / 2)));
        [before, after, after].forEach((img, n) => g.drawImage(img, x0, y0, s, s, n * (S + 16), head, S, S));
      }
      // rechts die erkannte Veränderung darübergelegt
      const only = new Uint8ClampedArray(w * hh * 4);
      for (let p = 0; p < e.mask.length; p++) if (e.mask[p]) { only[p * 4] = 255; only[p * 4 + 2] = 255; only[p * 4 + 3] = 150; }
      g.drawImage(toCanvas(only, w, hh), x0, y0, s, s, 2 * (S + 16), head, S, S);
      g.imageSmoothingEnabled = true;
      // unten: Übersicht, die Spitze nur hier eingezeichnet
      g.drawImage(after, 0, 0, w, hh, 0, head + S + 16, ov, oh);
      g.drawImage(mask, 0, 0, w, hh, ov + 16, head + S + 16, ov, oh);
      if (e.tip) { const tx = e.tip.x * ov, ty = head + S + 16 + e.tip.y * oh; g.strokeStyle = '#00e5ff'; g.lineWidth = 2; g.beginPath(); g.arc(tx, ty, 16, 0, 2 * Math.PI); g.stroke(); }
      g.fillStyle = '#fff'; g.font = 'bold 20px system-ui, sans-serif';
      g.fillText(e.now ? `Jetzt (links: leere Scheibe) · ${version}` : `${title}: ${e.label} (${Math.round(e.conf * 100)} %)  x ${e.board.x.toFixed(1)} / y ${e.board.y.toFixed(1)} mm · Spitze im Ausschnitt ${Math.round(((e.tip.x * w - x0) * S) / s)}, ${Math.round(((e.tip.y * hh - y0) * S) / s)} · ${version}`, 8, 20, 2032);
      g.font = '15px system-ui, sans-serif';
      if (!e.now) g.fillText(e.reasons.join(', ') || 'keine Auffälligkeiten', 8, 40, 2032);
      g.fillText(`${w}×${hh} · Kamera ${camera.resolution.w}×${camera.resolution.h}, Bild holen ${Math.round(grabMs)} ms · Ausschnitt ab ${x0.toFixed(1)}, ${y0.toFixed(1)}, ${(S / s).toFixed(2)}× · ${e.state || ''}`, 8, 59, 2032);
      const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.95));
      const name = e.now ? 'jetzt' : old ? `vorher-${files.length + 1}` : nr;
      if (blob) files.push(new File([blob], `autodarts180-${stamp}-${name}.jpg`, { type: 'image/jpeg' }));
      // dazu die Spitze in Kameraauflösung, so groß, dass beim Teilen nichts verkleinert wird (800 px breit)
      if (e.fine && e.tip) {
        const T = 384, d = document.createElement('canvas'); d.width = 800; d.height = 32 + T;
        const q = d.getContext('2d'); q.fillStyle = '#111'; q.fillRect(0, 0, d.width, d.height);
        const tx = e.tip.x * w * e.fine.k - e.fine.x, ty = e.tip.y * hh * e.fine.k - e.fine.y, sx = Math.max(0, Math.min(e.fine.s - T, Math.round(tx - T / 2))), sy = Math.max(0, Math.min(e.fine.s - T, Math.round(ty - T / 2)));
        const b = toCanvas(e.fine.before.data, e.fine.s, e.fine.s), f = toCanvas(e.fine.after.data, e.fine.s, e.fine.s);
        q.drawImage(b, sx, sy, T, T, 0, 32, T, T); q.drawImage(f, sx, sy, T, T, T + 32, 32, T, T);
        q.strokeStyle = '#00e5ff'; q.lineWidth = 1.5; q.beginPath(); q.arc(T + 32 + tx - sx, 32 + ty - sy, 10, 0, 2 * Math.PI); q.stroke();
        q.fillStyle = '#fff'; q.font = '14px system-ui, sans-serif';
        q.fillText(`${e.now ? 'Jetzt' : title}: ${e.label || ''} · Spitze vorher | nachher, 1:1 Kamerabild ab ${(e.fine.x + sx)}, ${(e.fine.y + sy)} (Faktor ${e.fine.k.toFixed(2)})`, 6, 21, 788);
        const bl = await new Promise((res) => d.toBlob(res, 'image/jpeg', 0.95));
        if (bl) files.push(new File([bl], `autodarts180-${stamp}-${name}-spitze.jpg`, { type: 'image/jpeg' }));
      }
    }
    try {
      if (navigator.canShare?.({ files })) { await navigator.share({ files, title: 'Autodarts180 Erkennung' }); return; }
    } catch (e) { if (e?.name === 'AbortError') return; }
    for (const f of files) {
      const a = h('a', { href: URL.createObjectURL(f), download: f.name });
      document.body.append(a); a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
    }
    toast('Erkennungsbilder gespeichert');
  }

  // „Pfeile entfernt“ bzw. „Referenz neu“. Stecken offenbar noch Pfeile, erst beim zweiten Druck übernehmen:
  // Ein Leerbild mit Pfeilen darin würde jede weitere Erkennung stören.
  let resetAsked = 0;
  function resetReference() {
    if (!lastImg) return;
    if (!detector.seemsEmpty(lastImg) && performance.now() - resetAsked > 6000) {
      resetAsked = performance.now();
      detector.note('Knopf: es scheinen noch Pfeile zu stecken');
      toast('Es scheinen noch Pfeile zu stecken – bitte zuerst herausziehen. Nochmal drücken übernimmt das Bild trotzdem.', 'err');
      return;
    }
    // seit v68: das neue Leerbild nimmt die Erkennung aus dem nächsten ruhigen Bild (Antippen wackelt das Handy)
    if (!detector.rebaseSoon()) detector.rebase(lastImg);
    pending = []; beyond = []; hideMarkers(); held = null; clearTimeout(heldTimer);
    if (match.status === 'finished') { toResult(); return; }
    toast('Referenzbild neu gesetzt'); draw(); scheduleBot();
  }

  function redetect() {
    const det = detector.redetectLast(lastImg);
    if (!det) { toast('Kein zuletzt erkannter Pfeil zum erneuten Auswerten'); return; }
    det.tip = uncropPoint(det.tip, crop);
    const st = replay(match);
    const ov = st.openVisit;
    const li = match.legs.length - 1;
    const v = match.legs[li].visits[match.legs[li].visits.length - 1];
    const lastD = v?.darts[v.darts.length - 1];
    const nd = { ...makeDart(det.hit.seg, det.hit.mult), x: det.board.x, y: det.board.y, conf: det.conf, source: 'camera' };
    if (ov && lastD && lastD.source === 'camera') {
      if (lastD.label === nd.label) { toast(`Erneute Erkennung bestätigt: ${nd.label}`); return; }
      pending.push({ dart: nd, ev: det, replaces: { li, vi: match.legs[li].visits.length - 1, di: v.darts.length - 1 } });
      drawPending();
      toast(`Neue Erkennung: ${nd.label} – bitte bestätigen`);
    } else toast('Der letzte Pfeil gehört nicht zur aktuellen Aufnahme');
  }

  // Auswahl statt Tastenfeld: der Vorschlag und die wahrscheinlichsten Nachbarfelder als Knöpfe
  function pickButtons(pd, cls, before = null) {
    return choiceLabels(pd.dart.label, pd.alts || []).map((l, i) =>
      h('button', { class: `btn sm ${i === 0 ? cls : ''}`, onclick: () => { if (before) before(); resolvePending('pick', pd, l); } }, l));
  }

  function drawPending() {
    clear(pendingEl);
    // Offene Pfeile (Spitze verdeckt) stehen nur im Feld der Aufnahme („offen“, antippen → pendingDialog); früher stand
    // hier zusätzlich ein Hinweis, der das Kamerabild verschob (seit v48 nicht mehr). Gefragt wird nur bei echter Rückfrage.
    const pd = pending.find((q) => !q.sure && !q.open);
    if (!pd) return;
    const reasons = pd.ev.reasons?.length ? pd.ev.reasons.join(', ') : 'geringe Sicherheit';
    pendingEl.append(h('div', { class: 'pending-box' },
      h('div', { style: { fontWeight: 750 } }, `Welches Feld? Vorschlag ${pd.dart.label} (${pd.dart.score} Punkte)`),
      h('div', { class: 'small muted' }, `Konfidenz ${Math.round(pd.ev.conf * 100)} % – ${reasons}${pending.length > 1 ? ` · ${pending.length - 1} weitere wartend` : ''}`),
      h('div', { class: 'row', style: { marginTop: '8px', flexWrap: 'wrap' } },
        ...pickButtons(pd, 'primary'),
        h('button', { class: 'btn sm', onclick: () => resolvePending('correct', pd) }, icon('edit'), 'Anderes Feld'),
        h('button', { class: 'btn sm ghost', onclick: () => resolvePending('discard', pd) }, icon('x'), 'Kein Pfeil'))));
  }

  /** Offener Pfeil angetippt: Feld schon jetzt wählen oder neu erkennen (sonst wird er beim Ziehen automatisch gewertet) */
  function pendingDialog(pd) {
    const close = modal({
      title: `Pfeil offen: Vorschlag ${pd.dart.label}`,
      body: h('div', { class: 'stack' },
        h('div', { class: 'small muted' }, `Sicherheit ${Math.round(pd.ev.conf * 100)} %. Die Spitze ist verdeckt – sobald die Pfeile davor gezogen sind, wird er automatisch neu erkannt und gezählt. Oder jetzt wählen:`),
        h('div', { class: 'row', style: { flexWrap: 'wrap' } },
          ...pickButtons(pd, 'primary', () => close()),
          h('button', { class: 'btn sm', onclick: () => { close(); recapturePending(pd); } }, icon('refresh'), 'Neu erkennen'),
          h('button', { class: 'btn sm ghost', onclick: () => { close(); resolvePending('correct', pd); } }, icon('edit'), 'Anderes Feld'))),
    });
  }

  /** „Neu erkennen“: den offenen Pfeil jetzt neu auswerten (z. B. nachdem der Pfeil davor gezogen wurde) */
  function recapturePending(pd) {
    const ev = lastImg && detector.recapture(lastImg, pd.ev.id);
    if (!ev) { toast('Der Pfeil ist nicht mehr zu sehen – bitte das Feld wählen.', 'err'); return; }
    if (ev.tip) ev.tip = uncropPoint(ev.tip, crop);
    const before = pd.dart.label;
    onReveal(ev, true);
    if (pending.includes(pd) && !pd.sure) toast(`Neu erkannt: ${pd.dart.label} (${Math.round(pd.ev.conf * 100)} %) – noch unsicher${pd.dart.label !== before ? `, vorher ${before}` : ''}`);
  }

  function resolvePending(action, which = null, label = null) {
    const pd = which || pending.find((q) => !q.sure) || pending[0];
    if (!pd || !pending.includes(pd)) return;
    if (pd.ev.id != null) detector.setOpen(pd.ev.id, false);
    const finish = (dart) => {
      if (pd.replaces) {
        pending.splice(pending.indexOf(pd), 1);
        const { li, vi, di } = pd.replaces;
        correct(li, vi, () => replaceDart(match, li, vi, di, dart));
      } else {
        // steht fest; verbucht wird in der Reihenfolge der Würfe
        pd.dart = dart; pd.sure = true; pd.open = false;
        flushPending();
      }
    };
    if (action === 'discard') pending.splice(pending.indexOf(pd), 1);
    // bestätigte Pfeile zeigen der Erkennung, in welche Richtung die Pfeile im Bild stecken
    if (action === 'confirm') detector.learnDirection({ ...pd.ev, conf: 1 });
    if (action === 'discard') { detector.forget(pd.ev); noteTruth(pd.dart, 'Kein Pfeil'); }
    if (action === 'pick') {
      noteTruth(pd.dart, label);
      if (label === pd.dart.label) { detector.learnDirection({ ...pd.ev, conf: 1 }); finish({ ...pd.dart, confirmed: true }); }
      else { const d = parseLabel(label); finish({ ...d, source: 'camera', camId: pd.dart.camId, corrected: true, original: { label: pd.dart.label, x: pd.dart.x, y: pd.dart.y, conf: pd.dart.conf, source: 'camera' } }); }
      drawPending();
      return;
    }
    if (action === 'confirm') { noteTruth(pd.dart, pd.dart.label); finish({ ...pd.dart, confirmed: true }); }
    else if (action === 'discard') { flushPending(); }
    else {
      const close = modal({
        title: `Erkannt: ${pd.dart.label} – richtiges Feld wählen`,
        body: inputPad((d) => {
          close();
          noteTruth(pd.dart, d.label);
          finish({ ...d, source: 'camera', camId: pd.dart.camId, corrected: true, original: { label: pd.dart.label, x: pd.dart.x, y: pd.dart.y, conf: pd.dart.conf, source: 'camera' } });
        }),
      });
    }
    drawPending();
  }

  function drawWarnings() {
    clear(warnEl);
    if (inputMode !== 'camera' || !camWarnings.length) return;
    warnEl.append(h('div', { class: 'notice warn' },
      camWarnings.map((w) => h('div', {}, w.text)),
      h('div', { class: 'row', style: { marginTop: '8px' } },
        camWarnings.some((w) => w.code === 'moved') ? h('button', { class: 'btn sm primary', onclick: readjust }, icon('target'), 'Jetzt nachjustieren') : null,
        h('a', { class: 'btn sm', href: '#/camera' }, icon('camera'), 'Neu kalibrieren'))));
  }

  function drawLog(st, el = logEl, before = null) {
    clear(el);
    const cur = st.current;
    el.append(h('h3', {}, `Aufnahmen ${match.settings.setsToWin > 1 ? `Set ${cur.set} · ` : ''}Leg ${cur.leg}`));
    if (!cur.visits.length) { el.append(h('div', { class: 'small muted' }, 'Noch keine Würfe in diesem Leg.')); return; }
    const li = match.legs.length - 1;
    const rows = cur.visits.map((v, vi) => h('tr', {},
      h('td', {}, match.players[v.p].name),
      h('td', {}, v.darts.map((d, di) => h('button', { class: 'btn sm ghost', style: { minHeight: '28px', padding: '0 6px' }, title: d.original ? `korrigiert (vorher ${d.original.label})` : 'Korrigieren', onclick: () => { before?.(); editDart(li, vi, di); } }, d.label, d.corrected ? '*' : ''))),
      h('td', { class: 'r num' }, v.bust ? h('span', { class: 'badge red' }, 'Bust') : v.scored),
      h('td', { class: 'r num muted' }, v.remAfter))).reverse();
    el.append(h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Spieler'), h('th', {}, 'Darts'), h('th', { class: 'r' }, 'Punkte'), h('th', { class: 'r' }, 'Rest'))),
      h('tbody', {}, rows))),
    h('div', { class: 'small muted', style: { marginTop: '6px' } }, '* = manuell korrigiert. Darts antippen zum Korrigieren.'));
  }

  // ---------- Wake Lock ----------
  async function lockScreen() {
    if (!settings.get('keepAwake') || !('wakeLock' in navigator)) return;
    try { wakeLock = await navigator.wakeLock.request('screen'); } catch { /* nicht erlaubt */ }
  }
  const onVis = () => { if (document.visibilityState === 'visible') lockScreen(); };
  document.addEventListener('visibilitychange', onVis);
  lockScreen();

  // ---------- Tastatur (Desktop) ----------
  const onKey = (e) => {
    if (e.target.matches('input, textarea, select') || document.querySelector('.modal-back')) return;
    if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); undo(); }
    else if (e.key === 'Enter') { const st = replay(match); if (st.openVisit?.dartCount) { endVisit(match); save(); draw(); scheduleBot(); } }
    else if (e.key === 'd' || e.key === 'D') pad.setMult(2);
    else if (e.key === 't' || e.key === 'T') pad.setMult(3);
    else if (e.key === 's' || e.key === 'S') pad.setMult(1);
  };
  document.addEventListener('keydown', onKey);
  const onResize = () => drawOverlay();
  window.addEventListener('resize', onResize);

  draw();
  if (inputMode === 'camera') startCamera();
  if (match.status === 'finished') onFinished();
  else scheduleBot();

  return () => {
    destroyed = true;
    closeModals(); // kein Fenster dieses Spiels bleibt über der nächsten Ansicht stehen (seit v79)
    clearTimeout(botTimer); clearTimeout(resultTimer);
    stopCamera();
    document.removeEventListener('visibilitychange', onVis);
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('resize', onResize);
    wakeLock?.release?.().catch(() => {});
    save();
    rounds.finish(finalOf, { all: true }).catch((e) => console.warn(e));
  };
}
