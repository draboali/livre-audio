// Outils de texte : nettoyage et découpage en phrases à lire.

const MAX_CHUNK = 240; // les phrases trop longues sont coupées (certaines voix s'arrêtent sinon)

/** Recolle les lignes coupées (PDF, TXT) en gardant les paragraphes. */
export function unwrapLines(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/­/g, '') // césures invisibles
    .replace(/(\p{L})-\n[ \t]*(\p{Ll})/gu, '$1$2') // mot coupé en fin de ligne
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\u2029')
    .replace(/\n/g, ' ')
    .replace(/\u2029/g, '\n\n')
    .trim();
}

/** Nettoie un texte déjà structuré en paragraphes (EPUB, DOCX, HTML). */
export function tidy(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/­/g, '')
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const segmenters = new Map();
function getSegmenter(lang) {
  if (typeof Intl === 'undefined' || !Intl.Segmenter) return null;
  const key = lang || 'fr';
  if (!segmenters.has(key)) {
    try { segmenters.set(key, new Intl.Segmenter(key, { granularity: 'sentence' })); }
    catch { segmenters.set(key, new Intl.Segmenter('fr', { granularity: 'sentence' })); }
  }
  return segmenters.get(key);
}

function splitLong(s, out, para) {
  let first = true;
  while (s.length > MAX_CHUNK) {
    let cut = -1;
    for (const sep of ['; ', ': ', ', ', ' — ', ' – ']) {
      const i = s.lastIndexOf(sep, MAX_CHUNK);
      if (i > MAX_CHUNK / 3) { cut = i + sep.length - 1; break; }
    }
    if (cut < 0) cut = s.lastIndexOf(' ', MAX_CHUNK);
    if (cut < MAX_CHUNK / 3) cut = MAX_CHUNK;
    out.push({ t: s.slice(0, cut + 1).trim(), p: para && first });
    first = false;
    s = s.slice(cut + 1).trim();
  }
  if (s) out.push({ t: s, p: para && first });
}

/**
 * Découpe un texte en morceaux lisibles.
 * @returns {{t: string, p: boolean}[]} t = texte, p = début de paragraphe
 */
export function toChunks(text, lang) {
  const out = [];
  const seg = getSegmenter(lang);
  const paras = text.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  for (const para of paras) {
    const sentences = seg
      ? Array.from(seg.segment(para), (x) => x.segment)
      : (para.match(/[^.!?…]+(?:[.!?…]+["»”’)\]]*\s*|$)/g) || [para]);
    let first = true;
    for (let s of sentences) {
      s = s.trim();
      if (!s) continue;
      if (!/[\p{L}\p{N}]/u.test(s)) {
        // ponctuation seule : on la colle au morceau précédent
        if (out.length && !first) out[out.length - 1].t += ' ' + s;
        continue;
      }
      splitLong(s, out, first);
      first = false;
    }
  }
  return out;
}

const STOP = {
  fr: ['le', 'la', 'les', 'des', 'et', 'est', 'une', 'dans', 'que', 'qui', 'pour', 'pas', 'sur', 'avec', 'du', 'au', 'il', 'elle'],
  en: ['the', 'and', 'of', 'to', 'is', 'in', 'that', 'it', 'was', 'for', 'with', 'he', 'she', 'you', 'on', 'as', 'this'],
  es: ['el', 'los', 'las', 'y', 'que', 'en', 'por', 'con', 'una', 'del', 'para', 'es', 'se', 'no', 'lo'],
  de: ['der', 'die', 'das', 'und', 'ist', 'nicht', 'ein', 'eine', 'mit', 'auf', 'sich', 'den', 'dem', 'ich', 'zu'],
  it: ['il', 'di', 'che', 'e', 'la', 'per', 'non', 'una', 'sono', 'gli', 'della', 'con', 'del', 'si'],
  pt: ['o', 'os', 'de', 'que', 'e', 'do', 'da', 'em', 'um', 'para', 'com', 'não', 'uma', 'se'],
};

/** Devine la langue d'un extrait (simple comptage de mots courants). */
export function guessLang(sample) {
  if (/[؀-ۿ]/.test(sample.slice(0, 2000))) return 'ar';
  const words = sample.toLowerCase().match(/\p{L}+/gu) || [];
  if (words.length < 20) return null;
  let best = null; let bestScore = 0;
  for (const [lang, list] of Object.entries(STOP)) {
    const set = new Set(list);
    const score = words.reduce((n, w) => n + (set.has(w) ? 1 : 0), 0);
    if (score > bestScore) { best = lang; bestScore = score; }
  }
  return bestScore >= 3 ? best : null;
}
