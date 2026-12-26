// Updates (seit v80): Die App startet immer sofort aus dem Speicher des Geräts. Eine neue Version lädt der Service Worker im
// Hintergrund vollständig; hier wird sie mit „Neu laden“ angeboten, nie im Spiel und nicht beim Kalibrieren. Ohne Tipp gilt sie,
// sobald die App ganz geschlossen und wieder geöffnet wird. Bis v79 kam jede Datei zuerst aus dem Netz: Bei langsamem WLAN
// dauerte der Start 7–21 s, und nach einem Update konnten sich alte und neue Dateien mischen.
import { h, icon } from './dom.js';
import { VERSION } from '../version.js';
import { versionOf } from '../state.js';

const CHECK_MS = 60 * 60e3; // höchstens so oft nachsehen, wenn die App offen bleibt
let reg = null, box = null, taken = false, checkedAt = 0;
let outdated = false; // eine andere offene Seite hat die neue Version schon übernommen
let isBusy = () => false;

const inUse = () => navigator.serviceWorker?.controller;

/** Neue Version anbieten; version: z. B. „v81“ */
export function offerUpdate(version = '') {
  if (box) return;
  const btn = h('button', { class: 'btn sm primary', onclick: () => { btn.disabled = true; take(); } }, icon('refresh'), 'Neu laden');
  box = h('div', { class: 'notice ok update', role: 'status' }, h('span', {}, `Neue Version${version && version !== VERSION ? ` ${version}` : ''} ist bereit.`), btn);
  placeUpdate();
}

/** Hinweis über die aktuelle Ansicht setzen (nach jedem Ansichtswechsel, der Inhalt von #main ist dann neu) */
export function placeUpdate() {
  if (!box) return;
  if (isBusy()) box.remove(); else document.getElementById('main').prepend(box);
}

/** Vor einem Ansichtswechsel: true, wenn die Seite stattdessen neu lädt, weil ihre Dateien nicht mehr zur neuen Version passen */
export function reloadIfOutdated() {
  if (outdated) location.reload();
  return outdated;
}

function take() {
  taken = true;
  if (!reg?.waiting) { location.reload(); return; }
  reg.waiting.postMessage('uebernehmen'); // → controllerchange → neu laden
  setTimeout(() => location.reload(), 5000); // falls der Browser den Wechsel nicht meldet
}

function check() {
  if (!reg || isBusy() || document.hidden || Date.now() - checkedAt < CHECK_MS) return;
  checkedAt = Date.now();
  reg.update().catch(() => {}); // kein Netz: beim nächsten Mal
}

async function waiting() {
  if (!reg.waiting || !inUse()) return; // beim allerersten Besuch gibt es nichts anzubieten
  offerUpdate(versionOf((await globalThis.caches?.keys?.().catch(() => [])) || []));
}

/** busy: gerade nicht stören (Spiel, Kameraansicht) */
export function startUpdates(busy) {
  isBusy = busy;
  if (!('serviceWorker' in navigator) || !(location.protocol === 'https:' || /^(localhost|127\.0\.0\.1)$/.test(location.hostname))) return;
  let controlled = !!inUse();
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!controlled) { controlled = true; return; } // erster Besuch
    if (taken) location.reload(); else outdated = true;
  });
  document.addEventListener('visibilitychange', check);
  window.addEventListener('hashchange', check);
  navigator.serviceWorker.register('./sw.js').then((r) => {
    reg = r; checkedAt = Date.now();
    const watch = (sw) => sw?.addEventListener('statechange', () => { if (sw.state === 'installed') waiting(); });
    watch(reg.installing);
    reg.addEventListener('updatefound', () => watch(reg.installing));
    return waiting();
  }).catch(() => {});
}
