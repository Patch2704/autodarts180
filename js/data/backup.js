// Prüft eine Datensicherung, bevor sie importiert wird (seit v78). Bis v77 fiel ein defekter Eintrag erst beim Schreiben auf,
// da war bei „Ersetzen“ schon alles gelöscht; ein Spiel ohne Legs legte danach Startseite und Historie lahm.
import { matchStats } from '../core/stats.js';

const text = (x) => typeof x === 'string' && x.length > 0;
const dart = (d) => !!d && Number.isFinite(d.score) && text(d.label);

const CHECKS = {
  players: ['Spieler', (p) => text(p.id) && text(p.name)],
  matches: ['Spiel', (m) => {
    const ok = text(m.id) && Number.isFinite(m.createdAt) && ['running', 'finished'].includes(m.status) && !!m.settings
      && Array.isArray(m.players) && m.players.length > 0 && m.players.every((p) => p && text(p.name))
      && Array.isArray(m.legs) && m.legs.length > 0
      && m.legs.every((l) => l && Array.isArray(l.visits) && l.visits.every((v) => v && m.players[v.p] && Array.isArray(v.darts) && v.darts.every(dart)))
      && (m.status === 'running' || !!m.players[m.winner]);
    if (ok) matchStats(m); // lässt sich auswerten wie auf der Startseite, sonst wirft es
    return ok;
  }],
  kv: ['Einstellung', (e) => text(e.key)],
  samples: ['Aufnahme', (s) => text(s.id)],
};

/**
 * Wirft mit verständlicher Meldung, wenn die Sicherung nicht vollständig brauchbar ist; ändert nichts.
 * @returns {{ players: number, matches: number }} Anzahl der Spieler und Spiele
 */
export function checkBackup(data) {
  if (!data || data.app !== 'Autodarts180') throw new Error('Keine gültige Autodarts180-Sicherung');
  const names = Object.keys(CHECKS).filter((s) => data[s] !== undefined);
  if (!names.length) throw new Error('Die Sicherung ist leer');
  for (const s of names) {
    const [name, check] = CHECKS[s], list = data[s];
    if (!Array.isArray(list)) throw new Error(`Die Sicherung ist beschädigt (${name}). Es wurde nichts geändert.`);
    list.forEach((e, k) => {
      let ok = false;
      try { ok = !!e && check(e); } catch { /* nicht auswertbar */ }
      if (!ok) throw new Error(`Die Sicherung ist beschädigt (${name} ${k + 1} von ${list.length}). Es wurde nichts geändert.`);
    });
  }
  return { players: data.players?.length || 0, matches: data.matches?.length || 0 };
}
