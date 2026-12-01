// Voix premium Deepgram (service en ligne, payant au caractère).
// La clé API de l'utilisateur reste sur son appareil ; les sons déjà générés
// sont gardés en cache pour ne jamais payer deux fois la même phrase.

const API = 'https://api.deepgram.com';
const CACHE = 'deepgram-audio';

/** Voix françaises. Flux = dernière génération de Deepgram. */
export const DG_VOICES = [
  { key: 'flux-camille-fr', label: 'Camille · femme', price: 0.045 },
  { key: 'flux-chloe-fr', label: 'Chloé · femme', price: 0.045 },
  { key: 'flux-veronique-fr', label: 'Véronique · femme', price: 0.045 },
  { key: 'flux-brigitte-fr', label: 'Brigitte · femme', price: 0.045 },
  { key: 'flux-yasmine-fr', label: 'Yasmine · femme', price: 0.045 },
  { key: 'aura-2-agathe-fr', label: 'Agathe · femme (Aura‑2, moins chère)', price: 0.030 },
  { key: 'flux-julien-fr', label: 'Julien · homme', price: 0.045 },
  { key: 'aura-2-hector-fr', label: 'Hector · homme (Aura‑2, moins chère)', price: 0.030 },
].map((v) => ({ ...v, lang: 'fr' }));

export class DeepgramError extends Error {
  constructor(message, { status, fatal } = {}) {
    super(message);
    this.status = status;
    this.fatal = fatal; // clé invalide, plus de crédit… : inutile de réessayer
  }
}

async function cacheKey(model, text) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(model + '\n' + text));
  const hex = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
  return `https://deepgram.cache/${model}/${hex}.mp3`;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Pas plus de 3 requêtes en même temps.
let active = 0;
const queue = [];
async function slot(fn) {
  if (active >= 3) await new Promise((r) => queue.push(r));
  active++;
  try { return await fn(); } finally { active--; queue.shift()?.(); }
}

/**
 * Synthétise une phrase. Renvoie { audio: ArrayBuffer (mp3), billed: nb de caractères facturés }.
 */
export async function dgSynth(model, text, apiKey) {
  let cache = null;
  let key = null;
  try {
    cache = await caches.open(CACHE);
    key = await cacheKey(model, text);
    const hit = await cache.match(key);
    if (hit) return { audio: await hit.arrayBuffer(), billed: 0 };
  } catch { /* cache indisponible : on continue sans */ }

  const version = model.startsWith('flux-') ? 'v2' : 'v1';
  const url = `${API}/${version}/speak?model=${encodeURIComponent(model)}&encoding=mp3&bit_rate=48000`;

  return slot(async () => {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { Authorization: `Token ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
        });
      } catch {
        if (attempt < 2) { await wait(1000 * (attempt + 1)); continue; }
        throw new DeepgramError('Pas de connexion internet (les voix Deepgram fonctionnent en ligne)');
      }
      if (res.ok) {
        const audio = await res.arrayBuffer();
        if (cache && key) cache.put(key, new Response(audio.slice(0), { headers: { 'Content-Type': 'audio/mpeg' } })).catch(() => {});
        return { audio, billed: text.length };
      }
      const detail = res.headers.get('dg-error') || (await res.text().catch(() => '')).slice(0, 200);
      if (res.status === 401) throw new DeepgramError('Clé API Deepgram invalide', { status: 401, fatal: true });
      if (res.status === 402) throw new DeepgramError('Crédit Deepgram épuisé', { status: 402, fatal: true });
      if (res.status === 403) throw new DeepgramError('Cette clé n\'a pas accès à la synthèse vocale', { status: 403, fatal: true });
      if ((res.status === 429 || res.status >= 500) && attempt < 3) { await wait(1500 * (attempt + 1)); continue; }
      throw new DeepgramError(`Erreur Deepgram ${res.status} : ${detail}`, { status: res.status, fatal: res.status === 400 && /model/i.test(detail) });
    }
  });
}

export async function dgCacheSize() {
  try {
    const keys = await (await caches.open(CACHE)).keys();
    return keys.length;
  } catch { return 0; }
}
export async function dgClearCache() {
  await caches.delete(CACHE);
}
