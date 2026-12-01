// @ts-check
// Eigenes Spitzenmodell laden (einmal je Sitzung) und den Zustand für die Einstellungen bereithalten.
// Die Dateien kommen über den Service Worker aus einem eigenen, versionierten Cache (siehe sw.js); bis sie da sind,
// arbeitet die Erkennung wie bisher ohne Modell („noch nicht verfügbar“).
import { TIP_MODEL } from './config.js';
import { loadTipNet } from './tipnet.js';

/** @type {{ status: 'aus' | 'lädt' | 'geladen' | 'noch nicht verfügbar', name: string, bytes: number, error: string | null, net: any }} */
export const tipModelState = { status: 'aus', name: TIP_MODEL.name, bytes: 0, error: null, net: null };

/** @type {Promise<any> | null} */
let pending = null;

/** Lädt das Modell (base: Pfad zur App-Wurzel, z. B. '../' aus tests/). Liefert das Netz oder null. */
export function loadTipModel(base = '') {
  if (pending) return pending;
  tipModelState.status = 'lädt';
  pending = loadTipNet(base + TIP_MODEL.url)
    .then((net) => { tipModelState.net = net; tipModelState.bytes = net.W.byteLength; tipModelState.status = 'geladen'; return net; })
    .catch((e) => { tipModelState.status = 'noch nicht verfügbar'; tipModelState.error = e.message; pending = null; return null; });
  return pending;
}
