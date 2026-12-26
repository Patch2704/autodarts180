// Kameradienst: ein gemeinsamer Videostream für Kalibrierung und Spiel.
// Die Bilder bleiben auf dem Gerät – es gibt keine Übertragung an Server.
import { LOOP } from './config.js';

/**
 * Takt der Kameraschleife im Spiel (seit v47): pausiert → LOOP.pausedFps; nach LOOP.idleAfter ruhigen Bildern in Folge
 * (Erkennung bereit) → LOOP.idleFps, nach LOOP.sleepAfter → LOOP.sleepFps (seit v75); sonst LOOP.fps.
 * @param {{ paused?: boolean, ready?: boolean, stable?: number }} [s]
 */
export function loopFps({ paused = false, ready = true, stable = 0 } = {}) {
  if (paused) return LOOP.pausedFps;
  if (ready && stable >= LOOP.sleepAfter) return LOOP.sleepFps;
  return ready && stable >= LOOP.idleAfter ? LOOP.idleFps : LOOP.fps;
}

class CameraService {
  constructor() {
    this.stream = null;
    this.video = document.createElement('video');
    this.video.playsInline = true;
    this.video.muted = true;
    this.video.setAttribute('playsinline', '');
    this.video.className = 'cam-video';
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    this.loopTimer = null;
    this.deviceId = null;
  }

  get supported() {
    return !!navigator.mediaDevices?.getUserMedia;
  }

  get active() {
    return !!this.stream && this.video.readyState >= 2;
  }

  get track() {
    return this.stream?.getVideoTracks()[0] || null;
  }

  /**
   * Startet die Kamera. deviceId/label: gespeicherte Kamera. Manche Browser (v. a. iOS) vergeben
   * Geräte-IDs pro Sitzung neu – dann wird die Kamera über ihren Namen wiedergefunden.
   * this.fellBack = true, wenn die gewünschte Kamera nicht gefunden wurde.
   * Liefert false, wenn der Start überholt ist (seit v79): Wird die Kamera gestoppt oder neu gestartet, während der Browser
   * sie noch öffnet, geht sie gleich wieder aus. Bis v78 lief sie dann weiter, z. B. auf der Startseite.
   * again: nach einem Ausfall neu öffnen, auch wenn sie noch als laufend gilt. Die feinen Bilder bleiben: Die Erkennung
   * vergleicht weiter mit ihnen.
   */
  async start(deviceId, label, high = true, again = false) {
    if (!this.supported) throw new Error('Dieser Browser unterstützt keinen Kamerazugriff (HTTPS erforderlich).');
    if (!again && this.stream && this.track?.readyState === 'live' && (!deviceId || deviceId === this.deviceId) && this.high === high) return true;
    this.stop(again);
    const run = this.run, stale = () => run !== this.run, close = (s) => s?.getTracks().forEach((t) => t.stop());
    let stream = null;
    this.fellBack = false;
    // Hohe Auflösung: Die Erkennung rechnet weiter mit einem verkleinerten Bild, die Spitze wird im feinen nachgemessen
    this.high = high;
    // Bildrate (seit v75, Akku): Die Kamera muss nicht mehr Bilder liefern, als die Schleife auswertet
    const frameRate = { ideal: LOOP.cameraFps };
    const size = high ? { width: { ideal: 3840 }, height: { ideal: 2160 }, frameRate } : { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate };
    const open = (video) => navigator.mediaDevices.getUserMedia({ video: { ...video, ...size }, audio: false });
    if (!deviceId) {
      stream = await open({ facingMode: { ideal: 'environment' } });
    } else {
      try {
        stream = await open({ deviceId: { exact: deviceId } });
      } catch (e) {
        if (stale()) return false;
        let found = null;
        if (label) {
          // Berechtigung besteht bereits → Namen sind sichtbar
          const tmp = await open({ facingMode: { ideal: 'environment' } });
          const devs = (await this.devices()).filter((d) => d.label === label);
          if (stale()) { close(tmp); return false; }
          if (devs.length && devs[0].deviceId !== tmp.getVideoTracks()[0]?.getSettings?.().deviceId) {
            close(tmp);
            try { found = await open({ deviceId: { exact: devs[0].deviceId } }); } catch { found = null; }
          } else if (devs.length) found = tmp;
          else close(tmp);
        }
        if (!found && stale()) return false;
        if (!found) { found = await open({ facingMode: { ideal: 'environment' } }); if (!stale()) this.fellBack = true; }
        stream = found;
      }
    }
    if (stale()) { close(stream); return false; }
    this.stream = stream;
    this.deviceId = this.track?.getSettings?.().deviceId || deviceId || null;
    this.startedAt = performance.now();
    this.video.srcObject = this.stream;
    await this.video.play().catch(() => {});
    await new Promise((res) => {
      if (stale() || this.video.readyState >= 2) return res();
      this.video.onloadeddata = () => res();
      this.release = res; // stop() lässt den wartenden Start enden
      this.track?.addEventListener('ended', res, { once: true }); // schon vor dem ersten Bild wieder weg
    });
    return !stale();
  }

  stop(keepFine = false) {
    this.run = (this.run || 0) + 1; // ein noch laufender Start ist damit überholt
    this.release?.(); this.release = null;
    this.stopLoop();
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
    const free = [...(keepFine ? [] : this.finePool || []), ...(this.steps || []).map((s) => ({ canvas: s.cv }))];
    for (const f of free) { f.canvas.width = f.canvas.height = 0; } // Speicher freigeben
    if (!keepFine) this.finePool = [];
    this.steps = [];
  }

  async devices() {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'videoinput');
  }

  get aspect() {
    return this.video.videoWidth && this.video.videoHeight ? this.video.videoWidth / this.video.videoHeight : 16 / 9;
  }

  get label() {
    return this.track?.label || '';
  }

  get resolution() {
    return { w: this.video.videoWidth, h: this.video.videoHeight };
  }

  /**
   * Hält Schärfe und Weißabgleich auf dem aktuellen Stand fest, damit das Bild im Spiel
   * nicht „pumpt“. Nur wenn der Browser es unterstützt (v. a. Chrome/Android); sonst false.
   */
  async lockSettings() {
    const t = this.track;
    const caps = t?.getCapabilities?.() || {};
    const adv = {};
    if (caps.focusMode?.includes('manual')) adv.focusMode = 'manual';
    if (caps.whiteBalanceMode?.includes('manual')) adv.whiteBalanceMode = 'manual';
    if (!Object.keys(adv).length) return false;
    try { await t.applyConstraints({ advanced: [adv] }); return true; } catch { return false; }
  }

  /** Kamera-Zoom (falls das Gerät ihn anbietet, v. a. Android/Chrome) */
  zoomInfo() {
    const t = this.track;
    const caps = t?.getCapabilities?.();
    if (!caps?.zoom || caps.zoom.max <= caps.zoom.min) return null;
    return { min: caps.zoom.min, max: caps.zoom.max, step: caps.zoom.step || 0.1, value: t.getSettings().zoom ?? caps.zoom.min };
  }

  async setZoom(z) {
    const t = this.track;
    if (!t || !this.zoomInfo()) return false;
    try { await t.applyConstraints({ advanced: [{ zoom: z }] }); return true; } catch { return false; }
  }

  /**
   * Aktuelles Frame als ImageData.
   * crop: normierter Ausschnitt {x,y,w,h} (Standard: ganzes Bild); maxW: maximale Breite des Ergebnisses.
   */
  grab({ crop = null, maxW = 640 } = {}) {
    if (!this.active) return null;
    const vw = this.video.videoWidth, vh = this.video.videoHeight;
    // Erst das komplette Videobild zeichnen (5-Argument-Form ist auf allen Browsern
    // korrekt ausgerichtet; Quell-Rechtecke direkt aus dem Video werden auf iOS teils verzerrt),
    // dann aus dieser Kopie ausschneiden.
    const c = crop || { x: 0, y: 0, w: 1, h: 1 };
    const scale = Math.min(1, maxW / (c.w * vw));
    const fw = Math.max(1, Math.round(vw * scale)), fh = Math.max(1, Math.round(vh * scale));
    // Stark verkleinern nur in Halbierungen (mittelt genau, sonst flimmern Drähte und Fasern)
    let src = this.video, sw = vw, sh = vh, n = 0;
    this.steps = this.steps || [];
    const draw = (w, h, smooth) => {
      const s = this.steps[n] || (this.steps[n] = (() => { const cv = document.createElement('canvas'); return { cv, g: cv.getContext('2d', { willReadFrequently: false }) }; })());
      n++;
      if (s.cv.width !== w || s.cv.height !== h) { s.cv.width = w; s.cv.height = h; }
      s.g.imageSmoothingQuality = smooth;
      s.g.drawImage(src, 0, 0, w, h);
      src = s.cv; sw = w; sh = h;
    };
    while (sw > 1.9 * fw && sw % 2 === 0 && sh % 2 === 0) draw(sw / 2, sh / 2, 'medium');
    if (sw !== fw || sh !== fh || src === this.video) draw(fw, fh, 'high');
    const w = Math.max(1, Math.round(c.w * fw)), h = Math.max(1, Math.round(c.h * fh));
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    this.ctx.drawImage(src, c.x * fw, c.y * fh, c.w * fw, c.h * fh, 0, 0, w, h);
    return this.ctx.getImageData(0, 0, w, h);
  }

  /**
   * Ausschnitt so legen, dass er bei der Auswertebreite maxW genau auf Bildpunkten beginnt und endet (sonst würde beim
   * Ausschneiden um Bruchteile eines Pixels verschoben). Liefert { crop, maxW }.
   */
  snapCrop(crop, maxW) {
    const vw = this.video.videoWidth, vh = this.video.videoHeight;
    if (!vw || !vh) return { crop, maxW };
    const scale = Math.min(1, maxW / (crop.w * vw)), fw = Math.round(vw * scale), fh = Math.round(vh * scale);
    const x0 = Math.round(crop.x * fw), y0 = Math.round(crop.y * fh), x1 = Math.min(fw, Math.round((crop.x + crop.w) * fw)), y1 = Math.min(fh, Math.round((crop.y + crop.h) * fh));
    const c = { x: x0 / fw, y: y0 / fh, w: (x1 - x0) / fw, h: (y1 - y0) / fh };
    return { crop: c, maxW: (c.w * vw * fw) / vw };
  }

  /**
   * Der Ausschnitt in voller Kameraauflösung: nur gezeichnet (liegt als Leinwand bereit), gelesen werden später kleine
   * Stücke. used: noch gebrauchte Bilder. Liefert { canvas, w, h } oder null.
   */
  grabFine(crop, used = [], maxW = 2400) {
    if (!this.active) return null;
    const vw = this.video.videoWidth, vh = this.video.videoHeight;
    const s = Math.min(1, maxW / (crop.w * vw)), w = Math.round(crop.w * vw * s), h = Math.round(crop.h * vh * s);
    this.finePool = this.finePool || [];
    let f = this.finePool.find((q) => !used.includes(q));
    if (!f) { f = { canvas: document.createElement('canvas') }; this.finePool.push(f); }
    if (f.canvas.width !== w || f.canvas.height !== h) { f.canvas.width = w; f.canvas.height = h; }
    f.w = w; f.h = h;
    // ganzes Videobild mit Versatz zeichnen (5-Argument-Form, siehe grab)
    const g = f.canvas.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(this.video, (-crop.x * w) / crop.w, (-crop.y * h) / crop.h, w / crop.w, h / crop.h);
    return f;
  }

  /** Unbearbeitetes Vollbild als JPEG-Blob
 (für Diagnose-Export) */
  async rawFrameBlob(quality = 0.92) {
    if (!this.active) return null;
    const vw = this.video.videoWidth, vh = this.video.videoHeight;
    const c = document.createElement('canvas');
    c.width = vw; c.height = vh;
    c.getContext('2d').drawImage(this.video, 0, 0, vw, vh);
    return new Promise((res) => c.toBlob(res, 'image/jpeg', quality));
  }

  /** JPEG-Schnappschuss in voller Auflösung (nur lokal, z. B. für Trainingsdaten) */
  snapshot(quality = 0.85) {
    if (!this.active) return null;
    const c = document.createElement('canvas');
    c.width = this.video.videoWidth; c.height = this.video.videoHeight;
    c.getContext('2d').drawImage(this.video, 0, 0);
    return c.toDataURL('image/jpeg', quality);
  }

  /**
   * Zählt neue Videobilder (wo der Browser das meldet). Ohne das würde dasselbe Bild mehrfach ausgewertet, wenn die
   * Kamera stockt – ein Pfeil im Flug sähe dann aus, als stünde er still.
   */
  watchFrames() {
    const v = this.video;
    if (!v.requestVideoFrameCallback) return;
    const run = (this.watchRun = (this.watchRun || 0) + 1); // jeder Start zählt neu, alte Rückrufe laufen aus
    const cb = () => { if (run !== this.watchRun || !this.loopOn) return; this.frameNo = (this.frameNo || 0) + 1; this.frameAt = performance.now(); v.requestVideoFrameCallback(cb); };
    v.requestVideoFrameCallback(cb);
  }

  /** Neues Bild seit dem letzten Aufruf? (meldet der Browser keine Bilder: immer ja) */
  nextFrame() {
    const now = performance.now();
    if (!this.frameAt || now - this.frameAt > 700) return true;
    if (this.frameNo === this.usedNo) return false;
    this.usedNo = this.frameNo;
    return true;
  }

  /**
   * Ausfall der laufenden Kamera (seit v79): 'beendet' (der Browser oder eine andere App hat sie weggenommen), 'stumm' oder
   * 'steht' (seit LOOP.outageMs kein neues Bild), sonst ''. Bis v78 wertete das Spiel dann unbemerkt das letzte Bild weiter aus.
   */
  outage() {
    const t = this.track, now = performance.now(), gap = now - this.checkedAt;
    this.checkedAt = now;
    if (!t) return '';
    // im Hintergrund, gleich danach und während langer Rechnungen ruhen Kamera und Zeitgeber: danach neu zählen
    if (document.hidden || gap > 1500) { this.freshAt = now; this.still = null; return ''; }
    if (t.readyState === 'ended') return 'beendet';
    if (now - Math.max(this.freshAt, this.frameAt) < LOOP.outageMs) { this.still = null; return ''; }
    // Meldet nur der Browser keine neuen Bilder, oder steht das Bild wirklich? Echte Bilder rauschen, gleich sind sie nie:
    // zwei Stichproben (Bildmitte in Kameraauflösung) im Abstand einer halben Sekunde vergleichen
    if (this.still && now - this.still.at < 500) return '';
    const v = this.video, c = this.probe || (this.probe = document.createElement('canvas'));
    c.width = c.height = 96;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(v, (96 - v.videoWidth) / 2, (96 - v.videoHeight) / 2, v.videoWidth, v.videoHeight);
    const px = g.getImageData(0, 0, 96, 96).data, old = this.still;
    this.still = { px, at: now };
    if (!old) { if (v.paused) v.play().catch(() => {}); return ''; } // nur angehalten: Weiterspielen genügt vielleicht
    if (px.every((x, k) => x === old.px[k])) return t.muted ? 'stumm' : 'steht';
    this.freshAt = now; this.still = null;
    return '';
  }

  /**
   * Ruft fn() periodisch auf, solange die Kamera läuft; die Rechenzeit zählt zum Takt (änderbar mit setLoopFps).
   * onOutage(grund): Die Kamera ist ausgefallen, die Schleife steht (seit v79)
   */
  startLoop(fn, fps = 10, onOutage = null) {
    this.stopLoop();
    this.loopOn = true; this.frameAt = 0; this.loopFps = fps;
    this.checkedAt = this.freshAt = performance.now(); this.still = null;
    this.watchFrames();
    const tick = () => {
      const t0 = performance.now();
      let wait = 15;
      const out = onOutage ? this.outage() : '';
      if (out) { this.stopLoop(); onOutage(out); return; }
      if (this.active && this.nextFrame()) {
        try { fn(); } catch (e) { console.error(e); }
        wait = Math.max(10, 1000 / this.loopFps - (performance.now() - t0));
      }
      if (this.loopOn) this.loopTimer = setTimeout(tick, wait);
    };
    tick();
  }

  /** Takt der laufenden Schleife ändern (gilt ab dem nächsten Bild) */
  setLoopFps(fps) { if (fps > 0) this.loopFps = fps; }

  stopLoop() {
    this.loopOn = false;
    clearTimeout(this.loopTimer);
    this.loopTimer = null;
  }

  /** Video in einen Container einhängen (wird beim Ansichtswechsel umgehängt) */
  attach(container) {
    this.video.removeAttribute('style');
    container.prepend(this.video);
    if (this.stream && this.video.paused) this.video.play().catch(() => {});
  }
}

export const camera = new CameraService();
