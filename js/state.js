// Globale Einstellungen und Kalibrierung (persistiert in IndexedDB)
import { db } from './data/db.js';
import { DECISION } from './vision/config.js';

const DEFAULTS = {
  sounds: true,
  soundEvents: {},
  speech: false,
  speechLang: 'de-DE',
  announceScores: true,
  volume: 70,
  theme: 'dark',
  accent: 'green',
  keepAwake: true,
  cameraHigh: true,
  confThreshold: DECISION.confThreshold,
  uncertain: 'auto', // unsichere Pfeile: 'auto' (sofort zählen, markiert; gefragt nur bei Checkout/Bust; seit v43) | 'ask'
  revealLater: true,
  collectRounds: 'problem', // Aufnahmen sammeln: 'off' | 'problem' (unsicher oder korrigiert) | 'all'
  tipModel: true, // eigenes Spitzenmodell bei der Pfeilerkennung verwenden (seit v39; v43–v44 Standard aus, seit v45 wieder an)
  settingsVersion: 45,
  mainPlayer: null,
  botDelay: 750,
  defaultBot: { avg: 60, personality: 'constant' },
  lastSetup: null,
};

const listeners = new Set();

export const settings = {
  values: { ...DEFAULTS },
  async load() {
    const stored = await db.getKV('settings', {});
    this.values = { ...DEFAULTS, ...stored };
    // Spitzenmodell: v43–v44 standardmäßig aus (damals an echten Aufnahmen ohne messbaren Nutzen), seit v45 wieder an
    // (mit echten Aufnahmen nachtrainiert, bestimmt auch am Draht das Feld; an echten Exporten 4 Pfeile mehr richtig,
    // keiner schlechter). Gespeichert werden immer alle Werte, ein gespeichertes „aus“ stammt bis dahin also meist nur vom
    // Standard seit v43: einmal umstellen
    if ((stored.settingsVersion ?? 0) < 45) {
      this.values.tipModel = true;
      this.values.settingsVersion = 45;
      if (Object.keys(stored).length) await db.setKV('settings', this.values);
    }
  },
  get(key) {
    return this.values[key];
  },
  async set(key, value) {
    this.values[key] = value;
    await db.setKV('settings', this.values);
    listeners.forEach((fn) => fn(key, value));
  },
  onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};

export const calibration = {
  current: null,
  async load() {
    this.current = await db.getKV('calibration', null);
    return this.current;
  },
  async save(c) {
    this.current = c;
    await db.setKV('calibration', c);
  },
  async clear() {
    this.current = null;
    await db.setKV('calibration', null);
  },
};

export function applyTheme() {
  document.documentElement.dataset.theme = settings.get('theme');
  document.documentElement.dataset.accent = settings.get('accent');
}
