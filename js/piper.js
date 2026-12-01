// Pilotage du moteur de voix naturelles (Piper) depuis la page.

const HF = 'https://huggingface.co/diffusionstudio/piper-voices/resolve/main/';
const PHON_DATA = 'https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize.data';
const CACHE = 'voix-piper';
const BASE_MB = 19; // moteur de prononciation, commun à toutes les voix

/** Voix naturelles proposées (taille en Mo, téléchargée une seule fois). */
export const PIPER_VOICES = [
  { key: 'fr_FR-siwis-medium', label: 'Siwis · femme', lang: 'fr', mb: 63 },
  { key: 'fr_FR-upmc-medium#0', label: 'Jessica · femme', lang: 'fr', mb: 77 },
  { key: 'fr_FR-upmc-medium#1', label: 'Pierre · homme', lang: 'fr', mb: 77 },
  { key: 'fr_FR-tom-medium', label: 'Tom · homme', lang: 'fr', mb: 64 },
  { key: 'fr_FR-gilles-low', label: 'Gilles · homme', lang: 'fr', mb: 63 },
  { key: 'fr_FR-siwis-low', label: 'Siwis rapide · femme (appareils lents)', lang: 'fr', mb: 28 },
  { key: 'en_US-lessac-medium', label: 'Lessac · femme', lang: 'en', mb: 63 },
  { key: 'en_US-ryan-medium', label: 'Ryan · homme', lang: 'en', mb: 63 },
  { key: 'en_GB-alba-medium', label: 'Alba · femme (UK)', lang: 'en', mb: 63 },
  { key: 'es_ES-davefx-medium', label: 'Davefx · homme', lang: 'es', mb: 63 },
  { key: 'de_DE-thorsten-medium', label: 'Thorsten · homme', lang: 'de', mb: 63 },
  { key: 'it_IT-paola-medium', label: 'Paola · femme', lang: 'it', mb: 64 },
  { key: 'pt_BR-faber-medium', label: 'Faber · homme (Brésil)', lang: 'pt', mb: 63 },
  { key: 'ar_JO-kareem-medium', label: 'Kareem · homme', lang: 'ar', mb: 63 },
];
export const LANG_NAMES = { fr: 'Français', en: 'Anglais', es: 'Espagnol', de: 'Allemand', it: 'Italien', pt: 'Portugais', ar: 'Arabe' };

export function parseKey(key) {
  const [model, speaker] = key.split('#');
  return { model, speaker: Number(speaker) || 0 };
}
function modelUrl(model) {
  const [code, name, quality] = model.split('-');
  return `${HF}${code.split('_')[0]}/${code}/${name}/${quality}/${model}.onnx`;
}
export const downloadSizeMb = (v, hasBase) => v.mb + (hasBase ? 0 : BASE_MB);

class PiperEngine {
  constructor() {
    this.worker = null;
    this.pending = new Map();
    this.nextId = 1;
    this.gen = 0;
    this.model = null;
    this.loading = null;
  }

  get supported() {
    return typeof Worker !== 'undefined' && typeof WebAssembly !== 'undefined' && 'caches' in self;
  }

  #call(msg, transfer) {
    if (!this.worker) {
      this.worker = new Worker(new URL('./piper-worker.js', import.meta.url));
      this.worker.onmessage = (e) => {
        const m = e.data;
        const p = this.pending.get(m.id);
        if (!p) return;
        if (m.type === 'progress') { p.onProgress?.(m.loaded); return; }
        this.pending.delete(m.id);
        if (m.type === 'done') p.resolve(m.result);
        else { const err = new Error(m.error); err.canceled = !!m.canceled; p.reject(err); }
      };
      this.worker.onerror = (e) => {
        for (const p of this.pending.values()) p.reject(new Error(e.message || 'Erreur du moteur de voix'));
        this.pending.clear();
        this.worker = null;
        this.model = null;
      };
    }
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject, onProgress: msg.onProgress });
      const { onProgress, ...data } = msg;
      this.worker.postMessage({ ...data, id }, transfer || []);
    });
  }

  /** Les fichiers de cette voix sont-ils déjà sur l'appareil ? */
  async isDownloaded(key) {
    try {
      const cache = await caches.open(CACHE);
      const { model } = parseKey(key);
      return !!(await cache.match(modelUrl(model))) && !!(await cache.match(PHON_DATA));
    } catch { return false; }
  }
  async hasBase() {
    try { return !!(await (await caches.open(CACHE)).match(PHON_DATA)); } catch { return false; }
  }
  async downloadedModels() {
    try {
      const keys = await (await caches.open(CACHE)).keys();
      return new Set(keys.map((r) => r.url.split('/').pop()).filter((n) => n.endsWith('.onnx')).map((n) => n.slice(0, -5)));
    } catch { return new Set(); }
  }
  async clearAll() {
    this.worker?.terminate();
    this.worker = null;
    this.model = null;
    this.loading = null;
    await caches.delete(CACHE);
  }

  /** Télécharge (si besoin) et prépare une voix. onProgress(octets reçus). */
  load(key, onProgress) {
    const { model } = parseKey(key);
    if (this.model === model && this.loading) return this.loading;
    this.model = model;
    this.loading = this.#call({ type: 'load', voiceId: model, onProgress }).catch((err) => {
      if (this.model === model) { this.model = null; this.loading = null; }
      throw err;
    });
    return this.loading;
  }

  /** Annule les synthèses en attente (après un saut dans le livre). */
  reset() {
    this.gen++;
    this.worker?.postMessage({ type: 'reset', gen: this.gen });
  }

  /** Synthétise une phrase. Renvoie un ArrayBuffer WAV. */
  async synth(key, text, pause) {
    const { model, speaker } = parseKey(key);
    await this.load(key);
    const r = await this.#call({ type: 'synth', voiceId: model, speaker, text, pause, gen: this.gen });
    return r.wav;
  }
}

export const piper = new PiperEngine();
