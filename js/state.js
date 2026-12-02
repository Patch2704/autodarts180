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
  tipModel: false, // eigenes Spitzenmodell bei der Pfeilerkennung verwenden (seit v39; seit v43 Standard aus)
  settingsVersion: 43,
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
    // v43: Spitzenmodell standardmäßig aus (an echten Aufnahmen bisher kein messbarer Nutzen). Gespeichert werden immer
    // alle Werte, ein gespeichertes „an“ stammt bis dahin also meist nur vom alten Standard: einmal umstellen
    if ((stored.settingsVersion ?? 0) < 43) {
      this.values.tipModel = false;
      this.values.settingsVersion = 43;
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
