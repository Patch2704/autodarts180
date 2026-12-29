// Service Worker: Die App startet immer aus dem Speicher (seit v80; bis v79 Netzwerk zuerst). Eine neue Version wird im
// Hintergrund vollständig geladen und wartet dann auf „Neu laden“ (js/ui/update.js). Auf localhost weiter Netzwerk zuerst.
// Spitzenmodell: eigener Cache je Modell (Name enthält den Anfang der SHA-256-Prüfsumme). Die Gewichte werden nur
// übernommen, wenn die Prüfsumme stimmt; ein App-Update lädt sie nicht neu. Alte Modell-Caches werden erst gelöscht,
// wenn das aktuelle Modell vollständig im Gerät ist.
const CACHE = 'autodarts180-v86'; // gleiche Nummer in js/version.js (build.ps1 prüft beides)
const NR = Number(CACHE.split('-v')[1]);
const LOKAL = location.hostname === 'localhost';
const MODELL = 'models/spitze-echt-2026-12-03-bf9cb7255603'; // wie TIP_MODEL.url in js/vision/config.js (build.ps1 prüft beides)
const MODEL_HASH = MODELL.split('-').pop();
const MODEL_CACHE = `autodarts180-modell-${MODEL_HASH}`;
const CORE = [
  './', './index.html', './css/app.css', './manifest.webmanifest', './icon.svg',
  './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png', './icons/apple-touch-icon.png',
  './js/app.js', './js/version.js', './js/state.js', './js/data/db.js', './js/data/backup.js', './js/data/repo.js', './js/data/zip.js', './js/data/training.js', './js/audio/sound.js',
  './js/core/board.js', './js/core/checkout.js', './js/core/x01.js', './js/core/stats.js', './js/core/bot.js', './js/core/rng.js', './js/core/coach.js',
  './js/vision/homography.js', './js/vision/calibration.js', './js/vision/config.js', './js/vision/detector.js', './js/vision/finetip.js', './js/vision/fibre.js', './js/vision/tipnet.js', './js/vision/tipcrop.js', './js/vision/tipmodel.js', './js/vision/align.js', './js/vision/camera.js', './js/vision/overlay.js',
  './js/ui/dom.js', './js/ui/update.js', './js/ui/boardSvg.js', './js/ui/inputPad.js',
  './js/ui/views/dashboard.js', './js/ui/views/setup.js', './js/ui/views/game.js', './js/ui/views/camera.js',
  './js/ui/views/training.js', './js/ui/views/players.js', './js/ui/views/bot.js', './js/ui/views/stats.js',
  './js/ui/views/tournaments.js', './js/ui/views/history.js', './js/ui/views/match.js', './js/ui/views/settings.js',
];

const modelUrl = (ext) => new URL(MODELL + ext, self.registration.scope).href;

/** Modell in seinen Cache laden (nur was fehlt); die Gewichte nur mit passender Prüfsumme */
async function loadModel() {
  const c = await caches.open(MODEL_CACHE);
  for (const ext of ['.json', '.bin']) {
    const url = modelUrl(ext);
    if (await c.match(url)) continue;
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`${MODELL}${ext}: ${res.status}`);
    const buf = await res.arrayBuffer();
    if (ext === '.bin') {
      const hex = [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map((b) => b.toString(16).padStart(2, '0')).join('');
      if (!hex.startsWith(MODEL_HASH)) throw new Error('Prüfsumme des Modells passt nicht');
    }
    await c.put(url, new Response(buf, { headers: { 'Content-Type': res.headers.get('Content-Type') || 'application/octet-stream' } }));
  }
  return c;
}

const modelComplete = async () => { const c = await caches.open(MODEL_CACHE); return !!(await c.match(modelUrl('.json'))) && !!(await c.match(modelUrl('.bin'))); };

/**
 * Alle Dateien der App laden, erst dann speichern: ganz oder gar nicht. Die Version hängt an jeder Adresse, damit weder der
 * Zwischenspeicher des Browsers noch der des Servers (GitHub Pages: 10 min) eine Datei der alten Version liefert.
 */
async function loadApp() {
  const files = await Promise.all(CORE.map(async (f) => {
    const url = new URL(f, self.registration.scope).href, res = await fetch(`${url}?${CACHE}`, { cache: 'reload', credentials: 'same-origin' });
    if (!res.ok) throw new Error(`${f}: ${res.status}`);
    return [url, new Response(await res.blob(), { headers: { 'Content-Type': res.headers.get('Content-Type') || 'application/octet-stream' } })];
  }));
  const c = await caches.open(CACHE);
  await Promise.all(files.map(([url, res]) => c.put(url, res)));
}

self.addEventListener('install', (e) => {
  // das Modell wird schon hier geholt (für offline); scheitert das, kommt es später beim ersten Spiel
  // Danach wartet eine neue Version, bis der Spieler „Neu laden“ tippt oder die App ganz geschlossen war (js/ui/update.js)
  e.waitUntil(loadApp().then(() => loadModel().catch(() => {})).then(() => (LOKAL ? self.skipWaiting() : undefined)));
});

self.addEventListener('message', (e) => { if (e.data === 'uebernehmen') e.waitUntil(self.skipWaiting()); });

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const complete = await modelComplete();
    // Nur eigene Caches (seit v80; unter derselben Adresse kann eine andere App liegen) und nur ältere: Eine noch neuere
    // Version lädt vielleicht gerade
    const old = (k) => {
      const v = /^autodarts180-v(\d+)$/.exec(k);
      if (v) return Number(v[1]) < NR;
      return k.startsWith('autodarts180-') && k !== MODEL_CACHE && (!k.startsWith('autodarts180-modell-') || complete);
    };
    await Promise.all((await caches.keys()).filter(old).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

/** Am PC beim Entwickeln: Netz zuerst, sonst käme jede Änderung erst nach „Neu laden“ an */
const netFirst = async (req) => {
  try { return await fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }); } catch { return (await cached(req)) || (await caches.open(CACHE)).match(new URL('./index.html', self.registration.scope).href); }
};
const cached = async (req) => (await caches.open(CACHE)).match(req, { ignoreSearch: true });

/** Dateien der App immer aus dem Speicher, ohne nach dem Netz zu fragen; alles andere (z. B. tests/) aus dem Netz */
const cacheFirst = async (req) => {
  const hit = await cached(req);
  if (hit) return hit;
  try { return await fetch(req); } catch (err) {
    const index = req.mode === 'navigate' && (await cached(new Request(new URL('./index.html', self.registration.scope).href)));
    if (index) return index;
    throw err;
  }
};

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  // Spitzenmodell: aus dem eigenen Cache, sonst einmal laden und prüfen
  if (url.href === modelUrl('.bin') || url.href === modelUrl('.json')) {
    e.respondWith((async () => {
      const c = await caches.open(MODEL_CACHE);
      const hit = await c.match(url.href);
      if (hit) return hit;
      try { await loadModel(); return (await c.match(url.href)) || new Response('Modell nicht verfügbar', { status: 503 }); }
      catch (err) { return new Response(`Modell nicht verfügbar: ${err.message}`, { status: 503 }); }
    })());
    return;
  }
  e.respondWith(LOKAL ? netFirst(req) : cacheFirst(req));
});
