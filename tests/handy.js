// Prüft, ob jede Ansicht der App auf Handybreite passt (seit v74): nichts steht über den Rand, nichts ist abgeschnitten,
// keine Textspalte ist zu einem schmalen Streifen gequetscht. Anlass (Nutzer 23.12.2026): Der Knopf „Aufnahmen exportieren“
// war breiter als das Display, dadurch passte die ganze Seite nicht mehr.
// Läuft in einem iframe mit eigener Datenbank (Name des Fensters, siehe js/data/db.js), echte Spieler und Spiele bleiben unberührt.

export const PRUEF = 'autodarts180-pruefung';
export const GROESSEN = [[320, 568], [360, 740], [375, 667], [390, 844], [430, 932], [844, 390]];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Sucht Fehler im gerade gezeigten Zustand. @returns {string[]} */
export function layoutFehler(doc) {
  const win = doc.defaultView, W = doc.documentElement.clientWidth, out = new Set();
  const name = (e) => `${e.tagName.toLowerCase()}${typeof e.className === 'string' && e.className ? '.' + e.className.trim().split(/\s+/).join('.') : ''} „${(e.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40)}“`;
  if (doc.documentElement.scrollWidth > W) out.add(`Seite ${doc.documentElement.scrollWidth} px breit statt ${W}`);
  const scrolls = (e) => { for (let p = e.parentElement; p && p !== doc.body; p = p.parentElement) if (/auto|scroll/.test(win.getComputedStyle(p).overflowX) && !p.classList.contains('modal')) return true; return false; };
  for (const e of doc.body.querySelectorAll('*')) {
    if (e.ownerSVGElement || /^(SCRIPT|NOSCRIPT|OPTION|STYLE)$/.test(e.tagName)) continue;
    const r = e.getBoundingClientRect();
    if (!r.width || !r.height || scrolls(e)) continue;
    const cs = win.getComputedStyle(e);
    if (cs.visibility === 'hidden') continue;
    if (r.right > W + 0.5 || r.left < -0.5) out.add(`steht über den Rand (${Math.round(r.left)}–${Math.round(r.right)} von ${W}): ${name(e)}`);
    const card = e.parentElement?.closest('.card, .modal, .notice, .pcard');
    if (card) { const c = card.getBoundingClientRect(); if (r.right > c.right + 0.5 || r.left < c.left - 0.5) out.add(`steht über die Karte: ${name(e)}`); }
    // Tabelle passt nur mit seitlichem Schieben: Zahlen rechts wären nicht zu sehen
    if (e.matches('.tbl-wrap') && e.scrollWidth > e.clientWidth + 1) out.add(`Tabelle breiter als die Karte (${e.scrollWidth} statt ${e.clientWidth}): ${name(e)}`);
    // Text breiter als sein Kasten (gewolltes Kürzen mit … ausgenommen)
    if (e.matches('button, .btn, .badge, .soon-tag, h1, h2, h3, .dslot, .vsum, .rem, .stat, .stat .v, label, a') && cs.textOverflow !== 'ellipsis' && e.scrollWidth > e.clientWidth + 1 && e.clientWidth) out.add(`Inhalt breiter als der Kasten (${e.scrollWidth} statt ${e.clientWidth}): ${name(e)}`);
    // kurze Namen im Spiel müssen ganz zu lesen sein („Bot 120“)
    if (e.matches('.pcard .name > span') && e.textContent.length <= 8 && W >= 360 && e.scrollWidth > e.clientWidth + 1) out.add(`kurzer Name gekürzt (${e.scrollWidth} statt ${e.clientWidth}): ${name(e)}`);
    // Wort mitten durchgetrennt („Rückgäng-ig“)
    if (e.closest('button, .btn, th:not(.name), h1, h2, h3, .soon-tag')) for (const n of e.childNodes) {
      if (n.nodeType !== 3) continue;
      for (const m of n.textContent.matchAll(/[^\s\-–/]+/g)) {
        if (m[0].length > 18) continue; // überlange Namen dürfen brechen
        const g = doc.createRange(); g.setStart(n, m.index); g.setEnd(n, m.index + m[0].length);
        if (new Set([...g.getClientRects()].map((x) => Math.round(x.top))).size > 1) out.add(`Wort getrennt: „${m[0]}“`);
      }
    }
    // langer Text in einer schmalen Spalte
    const own = [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ');
    if (own.length > 60 && W >= 360 && W < 500) { const box = (e.closest('.card, .modal') || doc.body).getBoundingClientRect(); if (r.width < box.width * 0.6) out.add(`schmale Textspalte (${Math.round(r.width)} von ${Math.round(box.width)} px): ${name(e)}`); }
  }
  return [...out];
}

/** Startet die App im iframe mit eigener Datenbank und Beispieldaten. */
export async function starten(host, url) {
  const fr = document.createElement('iframe');
  fr.name = PRUEF; fr.style.cssText = 'width:390px;height:844px;border:1px solid #333;background:#000';
  await new Promise((r) => { const q = indexedDB.deleteDatabase(PRUEF); q.onsuccess = q.onerror = q.onblocked = r; });
  host.append(fr);
  await new Promise((r) => { fr.onload = r; fr.src = url; });
  const w = fr.contentWindow, base = new URL(url, location.href);
  const imp = (p) => w.eval(`import('${new URL(p, base).href}')`);
  // Rollbalken wie am Handy: über dem Inhalt, nicht daneben
  w.document.head.append(Object.assign(w.document.createElement('style'), { textContent: 'html{scrollbar-width:none}' }));
  // künstliche Kamera im Hochformat: Die Prüfung soll nicht nach der Freigabe fragen
  const cv = document.createElement('canvas'), g = cv.getContext('2d');
  cv.width = 1080; cv.height = 1920;
  const malen = () => { g.fillStyle = '#334'; g.fillRect(0, 0, 1080, 1920); g.fillStyle = '#ddd'; g.beginPath(); g.arc(540, 960, 420, 0, 7); g.fill(); };
  malen();
  const takt = setInterval(malen, 100), strom = cv.captureStream?.(10);
  try { w.navigator.mediaDevices.getUserMedia = async () => { if (!strom) throw new w.DOMException('Prüfung ohne Kamera', 'NotAllowedError'); return strom.clone(); }; } catch { /* kein mediaDevices */ }
  // ohne Gestaltung würde fast alles „passen“
  if (![...w.document.styleSheets].some((s) => s.href && s.cssRules.length > 100)) throw new Error('Stylesheet der App nicht geladen');
  const { db } = await imp('js/data/db.js'), { settings, calibration } = await imp('js/state.js'), x01 = await imp('js/core/x01.js'), { parseLabel } = await imp('js/core/board.js');
  if (db.name !== PRUEF) throw new Error('Prüfung würde die echte Datenbank benutzen');
  const T = 1766500000000, spieler = [['p1', 'Maximilian-Alexander von Hohenstein'], ['p2', 'Test'], ['p3', 'Donaudampfschifffahrtsgesellschaft']];
  for (const [id, name] of spieler) await db.put('players', { id, name, avatar: null, createdAt: T });
  const LOS = ['T20', 'S20', 'S5', 'T19', 'S1', 'T20', 'S20', 'Miss', 'S19', 'T5', 'S12', '25'];
  let n = 0;
  const wurf = (rem) => (rem <= 40 && rem % 2 === 0 ? `D${rem / 2}` : rem === 50 ? 'Bull' : rem <= 60 ? 'S1' : LOS[n++ * 7 % LOS.length]);
  const spiel = (id, set, players, wuerfe) => {
    const m = x01.createMatch({ id, settings: set, players });
    for (let k = 0; k < wuerfe && m.status === 'running'; k++) { const st = x01.replay(m); x01.addDart(m, parseLabel(wurf(st.current.rem[st.currentPlayer]))); }
    if (wuerfe >= 600 && m.status !== 'finished') throw new Error('Beispielspiel wurde nicht fertig');
    m.createdAt = m.updatedAt = T + Number(id.slice(1)) * 1e6; if (m.status === 'finished') m.finishedAt = id === 'm1' ? Date.now() : m.createdAt + 6e5; // m1 gerade beendet: „Letzter Dart falsch“ ist zu sehen
    return m;
  };
  const S = spieler.map(([id, name]) => ({ id, name })), bot = { id: 'bot-1', name: 'Bot 120', isBot: true, bot: { avg: 120, personality: 'constant' } };
  const alle = [spiel('m1', { legsToWin: 2 }, [S[0], S[1]], 600), spiel('m2', { startScore: 301, legsToWin: 1 }, [S[1], S[2]], 600), spiel('m3', { startScore: 1001, legsToWin: 5, setsToWin: 3 }, [S[0], S[1], S[2]], 11), spiel('m4', { legsToWin: 3 }, [S[0], bot], 2), spiel('m5', { legsToWin: 3, startPlayer: 1 }, [S[1], { ...bot }], 0)];
  alle[4].inputMode = 'camera';
  for (const m of alle) await db.put('matches', m);
  // 40 gesammelte Aufnahmen mit zusammen 86 MB (nur Größenangaben): der Fall aus der Rückmeldung
  for (let k = 0; k < 40; k++) await db.put('samples', { id: `s${k}`, kind: 'aufnahme', at: T + k, problem: k < 11, start: { size: 565000 }, steps: [1, 2, 3].map(() => ({ after: { size: 565000 }, det: {} })), unclear: [], truth: [] });
  await calibration.save({ H: [1, 0, 0, 0, 1, 0, 0, 0, 1], points: [], quality: 0.9, aspect: 9 / 16, createdAt: T, version: 3 });
  await settings.set('mainPlayer', 'p1'); await settings.set('collectRounds', 'all'); await settings.set('speech', true); await settings.set('sounds', false);
  return { fr, w, imp, doc: () => fr.contentDocument, ende: () => { clearInterval(takt); strom?.getTracks().forEach((t) => t.stop()); } };
}

/** Ansicht öffnen und warten, bis sie fertig aufgebaut ist. @param {Window} w @param {string} weg */
export async function oeffne(w, weg) {
  // die Ansicht selbst, nicht das erste Element: Darüber kann „Neue Version“ stehen (seit v80)
  const main = w.document.getElementById('main'), jetzt = () => main.querySelector(':scope > .view'), was = jetzt();
  w.location.hash = `#/${weg}`;
  for (let k = 0; k < 500; k++) {
    await sleep(10);
    if (jetzt() && jetzt() !== was && main.getAttribute('aria-busy') === 'false') return true;
  }
  return false;
}

const knopf = (doc, t) => [...doc.querySelectorAll('button, a')].find((b) => b.textContent.trim().startsWith(t));

/** Einstellungen: eine Datei bei „Sicherung importieren“ auswählen, wie es der Dateidialog tut */
export function waehleDatei(doc, text) {
  const w = doc.defaultView, inp = doc.querySelector('input[type=file][accept*=json]'), dt = new w.DataTransfer();
  dt.items.add(new w.File([text], 'sicherung.json', { type: 'application/json' }));
  inp.files = dt.files; inp.dispatchEvent(new w.Event('change'));
}

/**
 * Zustände der App: Weg (Adresse) und was dort zusätzlich geöffnet wird.
 * @type {[string, string, ((doc: Document) => void | Promise<void>)?][]}
 */
export const ZUSTAENDE = [
  ['Start', 'dashboard'],
  ['Menü „Mehr“', 'dashboard', (d) => knopf(d, 'Mehr').click()],
  ['Neues Spiel', 'setup'],
  ['Kamera', 'camera'],
  ['Kamera läuft', 'camera', async (d) => { knopf(d, 'Kamera starten')?.click(); for (let k = 0; k < 100 && !d.querySelector('.cam-stage video')?.videoWidth; k++) await sleep(20); await sleep(300); }],
  ['Kamera, Warnung vor schlechterer Kalibrierung', 'camera', async (d) => { const k = (t) => [...d.querySelectorAll('button')].find((b) => b.textContent.trim() === t); knopf(d, 'Kamera starten')?.click(); for (let n = 0; n < 150 && (k('Kalibrierung speichern')?.disabled ?? true); n++) await sleep(20); k('Zurücksetzen').click(); k('Kalibrierung speichern').click(); for (let n = 0; n < 100 && !d.querySelector('.modal'); n++) await sleep(20); if (!d.querySelector('.modal')) throw new Error('Warnung erscheint nicht'); }],
  ['Training', 'training'],
  ['Spieler', 'players'],
  ['Spielerprofil', 'player/p1'],
  ['Bot', 'bot'],
  ['Statistiken', 'stats'],
  ['Turniere', 'tournaments'],
  ['Match-Historie', 'history'],
  ['Match', 'match/m1'],
  ['Einstellungen', 'settings', (d) => d.querySelectorAll('details').forEach((x) => { x.open = true; })],
  ['Einstellungen, Rückfrage beim Löschen', 'settings', (d) => knopf(d, 'Alle Daten löschen').click()],
  ['Einstellungen, Kalibrierung löschen', 'settings', (d) => [...d.querySelectorAll('.switch-row')].find((e) => /^Kamerakalibrierung/.test(e.textContent)).querySelector('button.danger').click()],
  ['Einstellungen, Sicherung importieren', 'settings', async (d) => { waehleDatei(d, JSON.stringify({ app: 'Autodarts180', format: 1, exportedAt: '2026-12-23T16:51:00Z', players: [{ id: 'p1', name: 'Test' }], matches: [] })); for (let k = 0; k < 50 && !d.querySelector('.modal'); k++) await sleep(20); if (!d.querySelector('.modal')) throw new Error('Auswahl erscheint nicht'); }],
  ['Spiel, 3 Spieler', 'game/m3'],
  ['Spiel gegen den Bot', 'game/m4'],
  ['Spiel mit Kamera', 'game/m5', async (d) => { for (let k = 0; k < 100 && !d.querySelector('.game.cam-mode video')?.videoWidth; k++) await sleep(20); await sleep(300); }],
  ['Spiel, „Mehr“', 'game/m4', (d) => [...d.querySelectorAll('.actions button')].find((b) => b.textContent.includes('Mehr')).click()],
  ['Spiel, Dart korrigieren', 'game/m4', (d) => d.querySelector('.visit .dslot').click()],
  // zuletzt: Der Hinweis bleibt danach über jeder Ansicht stehen
  ['Start, neue Version bereit', 'dashboard', async (d) => { const w = d.defaultView; (await w.eval(`import('${new URL('js/ui/update.js', d.baseURI).href}')`)).offerUpdate('v999'); await sleep(50); }],
];

/**
 * Schnell weitertippen, während eine Ansicht noch lädt: Danach darf nur die zweite zu sehen sein.
 * Bis v73 hängte die erste ihren Inhalt noch an (zwei Ansichten untereinander) und überschrieb das Aufräumen der zweiten.
 * @returns {Promise<string[]>}
 */
export async function schnellWechseln({ host = document.body, url = '../index.html' } = {}) {
  const app = await starten(host, url), fehler = [], w = app.w;
  const gehe = async (weg, ms) => { w.location.hash = `#/${weg}`; await sleep(ms); };
  const zahl = () => app.doc().querySelectorAll('#main *').length;
  try {
    app.fr.style.width = '390px'; app.fr.style.height = '844px';
    for (const [a, b] of [['dashboard', 'game/m4'], ['settings', 'players'], ['stats', 'match/m1'], ['history', 'setup']]) {
      await gehe(a, 500); await gehe('bot', 300); await gehe(b, 500);
      const soll = zahl();
      for (const ms of [0, 1, 1, 2, 3, 5, 8, 12]) {
        await gehe('bot', 150); await gehe(a, ms); await gehe(b, 500);
        const ist = zahl();
        if (ist !== soll) fehler.push(`${a} → ${b} nach ${ms} ms: ${ist} statt ${soll} Elemente`);
      }
    }
  } finally {
    app.ende(); app.fr.remove();
    await new Promise((r) => { const q = indexedDB.deleteDatabase(PRUEF); q.onsuccess = q.onerror = q.onblocked = r; });
  }
  return fehler;
}

/**
 * Geht alle Ansichten auf allen Größen durch.
 * @param {{ host?: HTMLElement, url?: string, groessen?: number[][], melden?: (t: string) => void, bild?: (name: string, g: number[], fr: HTMLIFrameElement) => Promise<void> }} o
 * @returns {Promise<{ geprueft: number, fehler: string[] }>}
 */
export async function pruefeHandy({ host = document.body, url = '../index.html', groessen = GROESSEN, melden = () => {}, bild } = {}) {
  const app = await starten(host, url), fehler = [];
  let geprueft = 0;
  try {
    for (const [name, weg, mehr] of ZUSTAENDE) {
      for (const g of groessen) {
        app.fr.style.width = `${g[0]}px`; app.fr.style.height = `${g[1]}px`;
        const doc = app.doc();
        await oeffne(app.w, 'leer-' + geprueft); // immer neu aufbauen, auch bei gleicher Adresse
        doc.querySelectorAll('.modal-back').forEach((x) => x.remove());
        if (!await oeffne(app.w, weg)) fehler.push(`${name}, ${g.join('×')}: nicht aufgebaut`);
        await sleep(100);
        try { await mehr?.(doc); } catch (e) { fehler.push(`${name}, ${g.join('×')}: nicht zu öffnen (${e.message})`); }
        if (mehr) await sleep(120);
        const err = doc.querySelector('#main .notice.err');
        if (err && /Fehler beim Laden/.test(err.textContent)) fehler.push(`${name}: ${err.textContent}`);
        const f = layoutFehler(doc);
        // das Spiel zu zweit passt hochkant ohne Scrollen auf eine Seite
        const h = doc.documentElement.scrollHeight;
        if (/^Spiel (gegen den Bot|mit Kamera)$/.test(name) && g[1] >= 667 && h > g[1] + 1) f.push(`Spiel braucht ${h} px Höhe statt ${g[1]}`);
        geprueft++;
        for (const x of f) fehler.push(`${name}, ${g.join('×')}: ${x}`);
        melden(`${name}, ${g.join('×')}: ${f.length ? f.join(' | ') : 'passt'}`);
        if (bild) await bild(name, g, app.fr);
      }
    }
  } finally {
    app.ende(); app.fr.remove();
    await new Promise((r) => { const q = indexedDB.deleteDatabase(PRUEF); q.onsuccess = q.onerror = q.onblocked = r; });
  }
  return { geprueft, fehler };
}
