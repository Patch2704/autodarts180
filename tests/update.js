// Prüft Start aus dem Speicher und Updates (seit v80). Der Service Worker läuft hier in einer nachgebauten Umgebung: eigener
// Speicher, eigener „Server“ mit umschaltbarer Version und Störungen. So lassen sich langsames Netz, Abbrüche und zwei Versionen
// genau nachstellen. Jede Funktion liefert eine Liste von Fehlern (leer = gut).
import { starten, oeffne, PRUEF } from './handy.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASIS = 'https://beispiel.test/autodarts180/';

/** Speicher wie im Browser (caches), nur im Arbeitsspeicher */
function speicher() {
  const alle = new Map(), adr = (r) => new URL(typeof r === 'string' ? r : r.url, BASIS).href, ohne = (u) => u.split(/[?#]/)[0];
  const fach = (m) => ({
    put: async (r, res) => { m.set(adr(r), { text: await res.text(), typ: res.headers.get('Content-Type') }); },
    match: async (r, o = {}) => { const u = adr(r), k = [...m.keys()].find((x) => (o.ignoreSearch ? ohne(x) === ohne(u) : x === u)); return k ? new Response(m.get(k).text, { headers: { 'Content-Type': m.get(k).typ || '' } }) : undefined; },
    keys: async () => [...m.keys()].map((url) => ({ url })),
    addAll: async function (l) { for (const f of l) { const res = await netz(adr(f)); if (!res.ok) throw new Error('addAll'); await this.put(f, res); } },
  });
  let netz = null;
  return { alle, verbinde: (f) => { netz = f; }, caches: {
    open: async (n) => { if (!alle.has(n)) alle.set(n, new Map()); return fach(alle.get(n)); },
    keys: async () => [...alle.keys()], delete: async (n) => alle.delete(n),
    match: async (r, o) => { for (const m of alle.values()) { const t = await fach(m).match(r, o); if (t) return t; } return undefined; },
  } };
}

/** Service Worker aus seinem Quelltext starten. nr: andere Versionsnummer */
function worker(quelle, sp, netz, { nr = null, host = 'beispiel.test' } = {}) {
  const src = nr ? quelle.replace(/(const CACHE = 'autodarts180-v)\d+/, `$1${nr}`) : quelle, hoert = {}, w = { sofort: false };
  const self = { registration: { scope: BASIS.replace('beispiel.test', host) }, clients: { claim: async () => {} }, skipWaiting: async () => { w.sofort = true; }, addEventListener: (t, f) => { hoert[t] = f; } };
  new Function('self', 'caches', 'fetch', 'location', src)(self, sp.caches, netz, new URL(self.registration.scope));
  const melde = async (typ, mehr = {}) => { let p = null; hoert[typ]?.({ ...mehr, waitUntil: (x) => { p = x; } }); await p; };
  /** Seite fragt eine Datei an; '…' = nach 1 s noch keine Antwort */
  w.hole = async (f, mode = 'cors') => {
    let a = null; hoert.fetch({ request: { url: new URL(f, self.registration.scope).href, method: 'GET', mode }, respondWith: (p) => { a = p; } });
    return Promise.race([Promise.resolve(a).then((r) => (r ? r.text() : 'nicht bedient'), () => 'Fehler'), sleep(1000).then(() => '…')]);
  };
  return Object.assign(w, { installiere: () => melde('install'), aktiviere: () => melde('activate'), nachricht: (data) => melde('message', { data }) });
}

/** Punkt 17 und 11: immer sofort aus dem Speicher, nie gemischte Versionen, fremde Caches bleiben */
export async function pruefeServiceWorker(url = '../index.html') {
  const fehler = [], quelle = await (await fetch(new URL('sw.js', new URL(url, location.href)), { cache: 'no-store' })).text();
  const soll = (was, ist, erwartet) => { const a = JSON.stringify(ist), b = JSON.stringify(erwartet); if (a !== b) fehler.push(`${was}: ${a} statt ${b}`); };
  const nr = Number(/const CACHE = 'autodarts180-v(\d+)/.exec(quelle)[1]), dateien = [...quelle.slice(quelle.indexOf('const CORE'), quelle.indexOf('];')).matchAll(/'(\.\/[^']*)'/g)].map((m) => m[1]);
  // „Server“: liefert die Version, die gerade veröffentlicht ist; ohne eigene Adresse je Version hätte der Browser noch die alte
  const S = { version: 'alt', art: 'ok', nur: null, abrufe: [] };
  const netz = async (r, o = {}) => {
    const u = typeof r === 'string' ? r : r.url; S.abrufe.push([u, o.cache || '']);
    if (!S.nur || u.includes(S.nur)) { if (S.art === 'haengt') await new Promise(() => {}); if (S.art === 'weg') throw new TypeError('offline'); if (S.art === '503') return new Response('Service Unavailable', { status: 503 }); }
    if (u.includes('/models/')) return new Response('', { status: 404 });
    return new Response(`${S.version}:${u.split(/[?#]/)[0].slice(BASIS.length)}`, { headers: { 'Content-Type': 'text/plain' } });
  };
  const sp = speicher(); sp.verbinde(netz);
  for (const n of ['andere-app-v1', 'bilder', 'autodarts180-v76', `autodarts180-v${nr + 5}`]) (await sp.caches.open(n)).put('x', new Response('x'));
  const alt = worker(quelle, sp, netz), fassung = async (w) => [...new Set(await Promise.all(dateien.map(async (f) => (await w.hole(f)).split(':')[0])))].sort();
  await alt.installiere(); await alt.aktiviere();
  soll('Caches: fremde bleiben, ältere eigene weg, neuere bleibt', (await sp.caches.keys()).filter((k) => !k.includes('modell')).sort(), ['andere-app-v1', `autodarts180-v${nr}`, `autodarts180-v${nr + 5}`, 'bilder'].sort());
  soll('alle Dateien frisch geladen, am Zwischenspeicher vorbei', S.abrufe.filter(([u, c]) => !u.includes('/models/') && !(c === 'reload' && u.includes(`?autodarts180-v${nr}`))).length, 0);
  for (const art of ['haengt', '503', 'weg']) {
    S.art = art; S.abrufe = [];
    soll(`Netz „${art}“: alle Dateien aus dem Speicher`, await fassung(alt), ['alt']);
    soll(`Netz „${art}“: Start mit Zusatz in der Adresse`, (await alt.hole('./?quelle=pwa', 'navigate')).split(':')[0], 'alt');
    soll(`Netz „${art}“: nicht gefragt`, S.abrufe.length, 0);
  }
  S.art = 'ok'; soll('andere Dateien kommen aus dem Netz', (await alt.hole('tests/index.html', 'navigate')).split(':')[0], 'alt');
  // Update: eine Datei fehlt noch → gar nichts davon gilt
  S.version = 'neu'; S.art = '503'; S.nur = 'dashboard.js';
  let err = ''; await worker(quelle, sp, netz, { nr: nr + 1 }).installiere().catch((e) => { err = e.message; });
  soll('unvollständiges Update scheitert', !!err, true); soll('danach weiter die alte Version', await fassung(alt), ['alt']);
  // Update vollständig: wartet, die laufende App behält ihre Dateien
  S.art = 'ok'; S.nur = null; const neu = worker(quelle, sp, netz, { nr: nr + 1 }); await neu.installiere();
  soll('neue Version wartet', neu.sofort, false); soll('laufende App: keine neue Datei', await fassung(alt), ['alt']); soll('Start: noch die alte', (await alt.hole('./', 'navigate')).split(':')[0], 'alt');
  await neu.nachricht('uebernehmen'); soll('nach „Neu laden“ übernimmt sie', neu.sofort, true); await neu.aktiviere();
  soll('danach nur neue Dateien', await fassung(neu), ['neu']); soll('alter Cache weg', (await sp.caches.keys()).includes(`autodarts180-v${nr}`), false);
  // beim Entwickeln zählt immer das Netz
  const sl = speicher(); sl.verbinde(netz); const lokal = worker(quelle, sl, netz, { host: 'localhost' }); S.version = 'neu'; await lokal.installiere(); S.version = 'geändert';
  soll('auf localhost zuerst das Netz', [lokal.sofort, await fassung(lokal)], [true, ['geändert']]);
  return fehler;
}

async function mitApp(url, fn) {
  const app = await starten(document.body, url), fehler = [];
  const soll = (was, ist, erwartet) => { const a = JSON.stringify(ist), b = JSON.stringify(erwartet); if (a !== b) fehler.push(`${was}: ${a} statt ${b}`); };
  try { await Promise.race([sleep(30000).then(() => { fehler.push('hängt'); }), fn({ app, w: app.w, doc: app.doc, soll })]); } catch (e) { fehler.push(`Abbruch: ${e.message}`); } finally {
    app.ende(); app.fr.remove(); await new Promise((r) => { const q = indexedDB.deleteDatabase(PRUEF); q.onsuccess = q.onerror = q.onblocked = r; });
  }
  return fehler;
}

/** Punkt 17: „Neu laden“ steht über jeder Ansicht, nie im Spiel und nicht beim Kalibrieren; die Versionsnummern passen zusammen */
export function pruefeUpdateHinweis(url = '../index.html') {
  return mitApp(url, async ({ app, w, doc, soll }) => {
    const { VERSION } = await app.imp('js/version.js'), sw = await (await fetch(new URL('sw.js', new URL(url, location.href)), { cache: 'no-store' })).text();
    soll('Version in js/version.js und sw.js', `autodarts180-${VERSION}`, /const CACHE = '([^']+)'/.exec(sw)[1]);
    await oeffne(w, 'settings'); soll('Einstellungen nennen sie', doc().getElementById('main').textContent.includes(`Version ${VERSION} `), true);
    const { offerUpdate } = await app.imp('js/ui/update.js'), da = () => [...doc().querySelectorAll('.notice.update')].map((e) => e.textContent.trim());
    soll('ohne Update kein Hinweis', da(), []);
    await oeffne(w, 'game/m4'); offerUpdate('v999'); soll('im Spiel nicht', da(), []);
    for (const [ansicht, zeigt] of [['dashboard', 1], ['stats', 1], ['camera', 0], ['history', 1], ['game/m4', 0], ['setup', 1]]) { await oeffne(w, ansicht); soll(ansicht, da(), zeigt ? ['Neue Version v999 ist bereit.Neu laden'] : []); }
    offerUpdate('v999'); soll('nur einmal', da().length, 1);
    const neu = new Promise((r) => { app.fr.addEventListener('load', () => r(true), { once: true }); });
    doc().querySelector('.notice.update button').click(); soll('Knopf lädt die App neu', await Promise.race([neu, sleep(4000).then(() => false)]), true);
  });
}

/** Punkt 11: „Alle Daten löschen“ lässt Einträge anderer Apps unter derselben Adresse stehen */
export function pruefeFremdeDaten(url = '../index.html') {
  return mitApp(url, async ({ app, w, doc, soll }) => {
    class Ablage { getItem(k) { return this[k] ?? null; } setItem(k, v) { this[k] = String(v); } removeItem(k) { delete this[k]; } clear() { for (const k of Object.keys(this)) delete this[k]; } }
    const ls = Object.assign(new Ablage(), { 'autodarts180-pfeile': '1', 'botcal:v2:60:constant': '1', 'andere-app': 'wichtig', autodarts: 'fremd' });
    Object.defineProperty(w, 'localStorage', { value: ls, configurable: true }); // die echte Ablage dieses Browsers bleibt unberührt
    const knopf = (t, wo = doc()) => [...wo.querySelectorAll('button')].find((b) => b.textContent.trim() === t);
    const neu = new Promise((r) => { app.fr.addEventListener('load', () => r(true), { once: true }); });
    await oeffne(w, 'settings'); knopf('Alle Daten löschen').click(); await sleep(60); knopf('Alles löschen', doc().querySelector('.modal')).click();
    soll('App lädt neu', await Promise.race([neu, sleep(5000).then(() => false)]), true);
    soll('nur eigene Einträge gelöscht', { ...ls }, { 'andere-app': 'wichtig', autodarts: 'fremd' });
  });
}
