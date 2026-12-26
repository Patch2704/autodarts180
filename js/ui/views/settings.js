import { h, icon, segControl, toast, modal, confirmDialog, download, fmt } from '../dom.js';
import { settings, calibration } from '../../state.js';
import { VERSION } from '../../version.js';
import { db } from '../../data/db.js';
import { checkBackup } from '../../data/backup.js';
import { trainingStats, exportTraining, clearTraining, MAX_ROUNDS } from '../../data/training.js';
import { speechAvailable, say, sfx } from '../../audio/sound.js';
import { loadTipModel, tipModelState } from '../../vision/tipmodel.js';

export async function render(root) {
  root.append(h('div', { class: 'page-head' }, h('h1', {}, 'Einstellungen')));

  const toggle = (key, title, desc, after) => {
    const box = h('input', { type: 'checkbox', checked: !!settings.get(key), onchange: async () => { await settings.set(key, box.checked); after?.(box.checked); } });
    return h('label', { class: 'switch-row' }, h('div', {}, h('div', { class: 't' }, title), desc ? h('div', { class: 'd' }, desc) : null), box);
  };

  // Darstellung
  root.append(h('div', { class: 'card' }, h('h3', {}, 'Design'),
    h('div', { class: 'stack' },
      h('label', { class: 'field' }, 'Hintergrund', segControl([{ value: 'dark', label: 'Anthrazit' }, { value: 'black', label: 'Schwarz (OLED)' }], settings.get('theme'), (v) => settings.set('theme', v))),
      h('label', { class: 'field' }, 'Akzentfarbe', segControl([{ value: 'green', label: 'Grün' }, { value: 'blue', label: 'Blau' }, { value: 'orange', label: 'Orange' }], settings.get('accent'), (v) => settings.set('accent', v))))));

  // Sound
  const vol = h('input', { type: 'range', min: 0, max: 100, value: settings.get('volume'), onchange: () => { settings.set('volume', Number(vol.value)); sfx('hit'); } });
  const ev = settings.get('soundEvents') || {};
  const EVENTS = [['hit', 'Treffer'], ['oneEighty', '180'], ['highFinish', 'High Finish'], ['checkout', 'Checkout'], ['leg', 'Leg gewonnen'], ['set', 'Set gewonnen'], ['match', 'Match gewonnen'], ['bust', 'Bust']];
  root.append(h('div', { class: 'card' }, h('h3', {}, 'Sound und Sprachausgabe'),
    toggle('sounds', 'Soundeffekte', 'Kurze Töne bei Treffern und Ereignissen'),
    h('div', { class: 'switch-row' }, h('div', { class: 't' }, 'Lautstärke'), h('div', { style: { width: '50%' } }, vol)),
    h('details', { style: { padding: '8px 0' } }, h('summary', { class: 'small', style: { cursor: 'pointer' } }, 'Einzelne Soundeffekte'),
      EVENTS.map(([k, l]) => {
        const b = h('input', { type: 'checkbox', checked: ev[k] !== false, onchange: () => { const cur = { ...(settings.get('soundEvents') || {}) }; cur[k] = b.checked; settings.set('soundEvents', cur); } });
        return h('label', { class: 'switch-row' }, h('span', {}, l), h('div', { class: 'row' }, h('button', { class: 'btn sm ghost', type: 'button', onclick: (e) => { e.preventDefault(); sfx(k); } }, 'Test'), b));
      })),
    speechAvailable()
      ? [toggle('speech', 'Sprachausgabe', 'Ansagen wie „180!“, Restpunkte und Checkout-Empfehlung (nutzt die Stimmen deines Geräts)'),
        toggle('announceScores', 'Aufnahme-Punkte ansagen', null),
        h('button', { class: 'btn sm', onclick: () => { if (!settings.get('speech')) toast('Sprachausgabe ist ausgeschaltet'); say('Noch 121 Punkte. Empfehlung: Triple 20, Triple 11, Bull.'); } }, 'Ansage testen')]
      : h('div', { class: 'notice' }, 'Dieser Browser bietet keine Sprachausgabe.')));

  // Spracheingabe
  root.append(h('div', { class: 'card soon' }, h('div', { class: 'row between' }, h('h3', { style: { margin: 0 } }, 'Sprachsteuerung'), h('span', { class: 'soon-tag' }, 'noch nicht verfügbar')),
    h('p', { class: 'small muted', style: { marginBottom: 0 } }, 'Sprachbefehle („Aufnahme rückgängig“, „Spiel pausieren“ …) sind noch nicht umgesetzt. Browser-Spracherkennung läuft oft über Online-Dienste des Herstellers; eine rein lokale Lösung ist geplant.')));

  // Spiel
  // Spitzenmodell: Name, Größe und ob es im Gerät geladen ist
  const modelInfo = h('div', { class: 'small muted', style: { padding: '0 0 8px' } });
  const showModel = () => {
    if (settings.get('tipModel') !== true) { modelInfo.textContent = `Modell ${tipModelState.name}: aus`; return; }
    modelInfo.textContent = `Modell ${tipModelState.name}: wird geladen …`;
    loadTipModel().then(() => {
      modelInfo.textContent = tipModelState.status === 'geladen'
        ? `Modell ${tipModelState.name}: geladen (${(tipModelState.bytes / 1048576).toFixed(1).replace('.', ',')} MB, im Gerät gespeichert)`
        : `Modell ${tipModelState.name}: noch nicht verfügbar${tipModelState.error ? ` (${tipModelState.error})` : ''}`;
    });
  };
  showModel();
  const conf = h('input', { type: 'range', min: 30, max: 95, step: 5, value: Math.round(settings.get('confThreshold') * 100) });
  const confLbl = h('b', { class: 'num' }, `${conf.value} %`);
  conf.oninput = () => { confLbl.textContent = `${conf.value} %`; };
  conf.onchange = () => settings.set('confThreshold', Number(conf.value) / 100);
  root.append(h('div', { class: 'card' }, h('h3', {}, 'Spiel und Erkennung'),
    h('div', { class: 'switch-row' }, h('div', {}, h('div', { class: 't' }, 'Unsichere Pfeile'),
      h('div', { class: 'd' }, '„Automatisch zählen“: Jeder erkannte Pfeil zählt sofort mit dem wahrscheinlichsten Feld, ohne Rückfrage. Unsichere sehen aus wie alle anderen; Antippen von Dart 1–3 korrigiert sie (darüber die wahrscheinlichsten anderen Felder); zieht man zuerst andere Pfeile, werden sie still nachgewertet. Gefragt wird nie, auch nicht bei Checkout oder Bust: Die Aufnahme bleibt stehen, bis die Pfeile gezogen sind, und lässt sich so lange korrigieren. „Nachfragen“: wie bis v42, ein unsicherer Pfeil zählt erst nach Bestätigung.')),
      segControl([{ value: 'auto', label: 'Automatisch zählen' }, { value: 'ask', label: 'Nachfragen' }], settings.get('uncertain') || 'auto', (v) => settings.set('uncertain', v))),
    toggle('cameraHigh', 'Hohe Kameraauflösung', 'Die Spitze der Pfeile wird im vollen Kamerabild nachgemessen. Ausschalten, wenn das Handy zu warm wird oder ruckelt (gilt ab dem nächsten Start der Kamera).'),
    toggle('tipModel', 'Spitzenmodell', 'Ein eigenes, kleines KI-Modell prüft im vollen Kamerabild, wo die Spitze wirklich steckt (z. B. hinter einem Schatten, als schwarze Spitze auf schwarzem Feld oder direkt am Draht). Trainiert mit simulierten Bildern und echten Aufnahmen; in Tests wurden damit deutlich weniger Pfeile falsch gezählt, einzelne Pfeile direkt am Draht aber auch schlechter. Braucht die hohe Kameraauflösung; läuft nur im Gerät; gilt ab dem nächsten Spiel.', () => showModel()),
    modelInfo,
    toggle('revealLater', 'Unsichere Pfeile beim Ziehen nachwerten', 'Gilt nur bei „Nachfragen“: Statt sofort zu fragen, bleibt der Pfeil offen. Zieh nach der Aufnahme zuerst die Pfeile, die ihn verdecken – dann wird er neu ausgewertet. Gefragt wird nur, wenn das nicht klappt.'),
    toggle('keepAwake', 'Display eingeschaltet lassen', 'Während eines Matches geht der Bildschirm nicht aus (wenn vom Browser unterstützt)'),
    h('div', { class: 'switch-row' }, h('div', {}, h('div', { class: 't' }, 'Sicherheitsschwelle der Erkennung ', confLbl), h('div', { class: 'd' }, 'Darunter gilt ein erkannter Pfeil als unsicher: Er zählt mit dem wahrscheinlichsten Feld (bzw. muss bei „Nachfragen“ bestätigt werden).')), h('div', { style: { width: '40%' } }, conf)),
    h('div', { class: 'switch-row' }, h('div', {}, h('div', { class: 't' }, 'Kamerakalibrierung'), h('div', { class: 'd' }, calibration.current ? `Gespeichert am ${fmt.dateTime(calibration.current.createdAt)}` : 'Nicht kalibriert')),
      h('div', { class: 'row' }, h('a', { class: 'btn sm', href: '#/camera' }, 'Öffnen'),
        calibration.current ? h('button', { class: 'btn sm danger', onclick: async () => {
          if (!(await confirmDialog('Kalibrierung löschen? Die Kamera erkennt dann keine Pfeile mehr, bis du neu kalibrierst.', { okLabel: 'Löschen', danger: true }))) return;
          await calibration.clear(); toast('Kalibrierung gelöscht'); location.reload();
        } }, 'Löschen') : null))));

  // Datenschutz & Daten
  const ts = await trainingStats(), samples = ts.rounds + ts.old;
  const shareFile = async (blob, name) => {
    const file = new File([blob], name, { type: blob.type || 'application/zip' });
    try { if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: 'Autodarts180 Aufnahmen' }); return; } } catch (e) { if (e?.name === 'AbortError') return; }
    const a = h('a', { href: URL.createObjectURL(file), download: name });
    document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  };
  const fileIn = h('input', { type: 'file', accept: 'application/json,.json', class: 'hidden', onchange: async () => {
    const f = fileIn.files[0];
    if (!f) return;
    try {
      const text = await f.text();
      fileIn.value = ''; // sonst meldet der Browser dieselbe Datei beim nächsten Mal nicht mehr
      let data;
      try { data = JSON.parse(text); } catch { throw new Error('Die Datei ist keine Autodarts180-Sicherung oder unvollständig'); }
      const how = await askImport(data, checkBackup(data));
      if (!how) return;
      await db.importAll(data, { replace: how === 'replace' });
      toast('Import abgeschlossen', 'ok');
      setTimeout(() => location.reload(), 600);
    } catch (e) { toast(`Import fehlgeschlagen: ${e.message}`, 'err'); }
  } });
  root.append(h('div', { class: 'card' }, h('h3', {}, 'Datenschutz und Daten'),
    h('p', { class: 'small muted' }, 'Autodarts180 speichert alles lokal in diesem Browser (IndexedDB). Es gibt kein Benutzerkonto und keine Übertragung an Server. Kamerabilder werden im Arbeitsspeicher ausgewertet; gespeichert werden sie nur, wenn „Aufnahmen sammeln“ an ist – dann nur in diesem Gerät, bis du sie exportierst.'),
    h('div', { class: 'switch-row' }, h('div', {}, h('div', { class: 't' }, 'Aufnahmen sammeln'),
      h('div', { class: 'd' }, `Speichert lokal die Bilder einer Aufnahme (vor dem ersten Pfeil, nach jedem Pfeil, beim Ziehen) mit Erkennung und dem Feld, das am Ende zählt – für den Abspieltest und späteres Training. „Problemfälle“: nur Aufnahmen mit unsicherem Pfeil, Rückfrage, Korrektur, Abpraller, von Hand eingetragenem Dart oder einer Veränderung ohne erkannten Pfeil. Höchstens ${MAX_ROUNDS} Aufnahmen, die ältesten werden gelöscht. Die Bilder verlassen das Gerät nur über „Aufnahmen exportieren“.`)),
      segControl([{ value: 'off', label: 'Aus' }, { value: 'problem', label: 'Problemfälle' }, { value: 'all', label: 'Alle' }], settings.get('collectRounds') || 'problem', (v) => settings.set('collectRounds', v))),
    h('div', { class: 'row btn-list', style: { marginTop: '10px' } },
      h('button', { class: 'btn', onclick: async () => download(`autodarts180-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(await db.exportAll())) }, icon('download'), 'Datensicherung exportieren'),
      h('button', { class: 'btn', onclick: () => fileIn.click() }, icon('upload'), 'Sicherung importieren'), fileIn,
      h('button', { class: 'btn', disabled: !samples, title: 'ZIP mit Bildern und info.json je Aufnahme', onclick: async (e) => {
        e.currentTarget.disabled = true;
        try { await shareFile(await exportTraining(), `autodarts180-aufnahmen-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.zip`); } catch (err) { toast(`Export fehlgeschlagen: ${err.message}`, 'err'); }
        e.currentTarget.disabled = false;
      } }, icon('download'), h('span', { class: 'two' }, 'Aufnahmen exportieren',
        h('small', {}, `${ts.rounds} Aufnahmen${ts.problems < ts.rounds ? `, ${ts.problems} Problemfälle` : ''}${ts.old ? ` + ${ts.old} ältere Einzelbilder` : ''} · ${ts.mb.toFixed(1).replace('.', ',')}\u00a0MB`))),
      samples ? h('button', { class: 'btn danger', onclick: async () => { if (await confirmDialog(`${samples} gespeicherte Aufnahmen und Bilder löschen? Das kann nicht rückgängig gemacht werden.`, { okLabel: 'Löschen', danger: true })) { await clearTraining(); location.reload(); } } }, 'Aufnahmen löschen') : null),
    h('div', { class: 'row btn-list', style: { marginTop: '10px' } },
      h('button', { class: 'btn danger', onclick: async () => {
        if (!(await confirmDialog('Alle Spieler, Matches, Einstellungen und die Kalibrierung endgültig löschen? Das kann nicht rückgängig gemacht werden.', { okLabel: 'Alles löschen', danger: true }))) return;
        await db.wipe();
        // nur eigene Einträge (seit v80): Unter derselben Adresse kann eine andere App liegen
        try { for (const k of Object.keys(localStorage)) if (/^(autodarts180|botcal:)/.test(k)) localStorage.removeItem(k); } catch { /* ignore */ }
        location.hash = '#/dashboard';
        location.reload();
      } }, icon('trash'), 'Alle Daten löschen'))));

  root.append(h('div', { class: 'card' }, h('h3', {}, 'Über'),
    h('p', { class: 'small muted', style: { margin: 0 } }, `Autodarts180 · Version ${VERSION} · Läuft offline als installierbare Web-App. `,
      h('a', { href: 'tests/index.html', target: '_blank' }, 'Regeltests ausführen')),
    h('p', { class: 'small muted', style: { margin: '6px 0 0' } }, 'Freie Software unter der MIT-Lizenz: Nutzen, Weitergeben und Ändern erlaubt, ohne Gewähr. ',
      h('a', { href: 'https://github.com/Patch2704/autodarts180/blob/main/LICENSE', target: '_blank', rel: 'noopener' }, 'Lizenz und Quelltext'))));
}

/**
 * Wie soll die Sicherung eingespielt werden? (seit v78; bis v77 hieß „Abbrechen“ zusammenführen)
 * @returns {Promise<'merge' | 'replace' | null>} null: abgebrochen, nichts ändern
 */
function askImport(data, count) {
  const when = Date.parse(data.exportedAt);
  return new Promise((resolve) => {
    modal({
      title: 'Sicherung importieren',
      body: h('div', { class: 'stack' },
        h('p', { style: { margin: 0 } }, `${Number.isFinite(when) ? `Sicherung vom ${fmt.dateTime(when)}` : 'Sicherung'}: ${count.players} Spieler, ${count.matches} ${count.matches === 1 ? 'Spiel' : 'Spiele'}.`),
        h('p', { class: 'small muted', style: { margin: 0 } }, '„Zusammenführen“: Spieler und Spiele kommen dazu, deine Einstellungen und die Kalibrierung bleiben.'),
        h('p', { class: 'small muted', style: { margin: 0 } }, '„Ersetzen“: Spieler, Spiele, Einstellungen und Kalibrierung hier werden gelöscht, es gilt nur noch die Sicherung.')),
      onClose: () => resolve(null), // auch beim Tippen daneben; nach einer Auswahl ohne Wirkung
      actions: [
        { label: 'Abbrechen', onClick: () => resolve(null) },
        { label: 'Ersetzen', kind: 'danger', onClick: () => resolve('replace') },
        { label: 'Zusammenführen', kind: 'primary', onClick: () => resolve('merge') },
      ],
    });
  });
}
