// Service Worker: Offline-Betrieb. App-Dateien: Netzwerk zuerst (immer aktuell), sonst Cache.
// Spitzenmodell: eigener Cache je Modell (Name enthält den Anfang der SHA-256-Prüfsumme). Die Gewichte werden nur
// übernommen, wenn die Prüfsumme stimmt; ein App-Update lädt sie nicht neu. Alte Modell-Caches werden erst gelöscht,
// wenn das aktuelle Modell vollständig im Gerät ist.
const CACHE = 'autodarts180-v78';
const MODELL = 'models/spitze-echt-2026-12-03-bf9cb7255603'; // wie TIP_MODEL.url in js/vision/config.js (build.ps1 prüft beides)
const MODEL_HASH = MODELL.split('-').pop();
const MODEL_CACHE = `autodarts180-modell-${MODEL_HASH}`;
const CORE = [
  './', './index.html', './css/app.css', './manifest.webmanifest', './icon.svg',
  './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png', './icons/apple-touch-icon.png',
  './js/app.js', './js/state.js', './js/data/db.js', './js/data/backup.js', './js/data/repo.js', './js/data/zip.js', './js/data/training.js', './js/audio/sound.js',
  './js/core/board.js', './js/core/checkout.js', './js/core/x01.js', './js/core/stats.js', './js/core/bot.js', './js/core/rng.js', './js/core/coach.js',
  './js/vision/homography.js', './js/vision/calibration.js', './js/vision/config.js', './js/vision/detector.js', './js/vision/finetip.js', './js/vision/tipnet.js', './js/vision/tipcrop.js', './js/vision/tipmodel.js', './js/vision/align.js', './js/vision/camera.js', './js/vision/overlay.js',
  './js/ui/dom.js', './js/ui/boardSvg.js', './js/ui/inputPad.js',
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

self.addEventListener('install', (e) => {
  // das Modell wird schon hier geholt (für offline); scheitert das, kommt es später beim ersten Spiel
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE)).then(() => loadModel().catch(() => {})).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const complete = await modelComplete();
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE && k !== MODEL_CACHE && (!k.startsWith('autodarts180-modell-') || complete)).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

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
  e.respondWith(
    // cache: 'no-cache' → beim Server nachfragen (ETag), damit Updates sofort ankommen
    fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' })
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('./index.html'))),
  );
});
