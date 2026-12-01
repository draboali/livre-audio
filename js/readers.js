// Lecteurs de documents. Chaque lecteur donne accès au livre section par section
// (page, chapitre ou partie) sans jamais extraire tout le livre d'un coup :
// c'est ce qui permet d'ouvrir des livres de plusieurs dizaines de milliers de pages.
//
// Interface commune :
//   { format, unit, count, title, author, lang, getText(i), getToc(), close() }

import { unwrapLines, tidy } from './text.js';

const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/';
const JSZIP = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
const TESSERACT = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';

const scripts = new Map();
function loadScript(src) {
  if (!scripts.has(src)) {
    scripts.set(src, new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => { scripts.delete(src); reject(new Error('Impossible de charger ' + src + ' (connexion internet requise la première fois)')); };
      document.head.appendChild(s);
    }));
  }
  return scripts.get(src);
}

export function detectFormat(file) {
  const name = (file.name || '').toLowerCase();
  const ext = name.includes('.') ? name.split('.').pop() : '';
  if (ext === 'pdf' || file.type === 'application/pdf') return 'pdf';
  if (ext === 'epub' || file.type === 'application/epub+zip') return 'epub';
  if (ext === 'docx') return 'docx';
  if (ext === 'html' || ext === 'htm' || ext === 'xhtml' || file.type === 'text/html') return 'html';
  if (ext === 'md' || ext === 'markdown') return 'md';
  return 'txt';
}

export function baseName(name) {
  return (name || 'Sans titre').replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim();
}

/**
 * Ouvre un livre.
 * @param {Blob} blob    le fichier
 * @param {string} format pdf | epub | docx | html | md | txt
 * @param {object} opts  options modifiables à chaud : { ocr: bool, ocrLang: 'fra+eng' }
 */
export async function openBook(blob, format, opts = {}) {
  switch (format) {
    case 'pdf': return openPdf(blob, opts);
    case 'epub': return openEpub(blob);
    case 'docx': return openDocx(blob);
    case 'html': return openHtml(blob);
    case 'md': return openMarkdown(blob);
    default: return openTxt(blob);
  }
}

/* ------------------------------------------------------------------ PDF */

async function openPdf(blob, opts) {
  await loadScript(PDFJS + 'pdf.min.js');
  const pdfjsLib = window.pdfjsLib;
  pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.js';

  // Lecture par plages : pdf.js ne demande que les octets dont il a besoin.
  const initial = new Uint8Array(await blob.slice(0, Math.min(blob.size, 256 * 1024)).arrayBuffer());
  const transport = new pdfjsLib.PDFDataRangeTransport(blob.size, initial);
  transport.requestDataRange = (begin, end) => {
    blob.slice(begin, end).arrayBuffer().then((buf) => transport.onDataRange(begin, new Uint8Array(buf)));
  };
  const pdf = await pdfjsLib.getDocument({
    range: transport,
    length: blob.size,
    rangeChunkSize: 512 * 1024,
    disableAutoFetch: true,
    disableStream: true,
    isEvalSupported: false,
    cMapUrl: PDFJS + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: PDFJS + 'standard_fonts/',
  }).promise;

  let title = null; let author = null; let lang = null;
  try {
    const meta = await pdf.getMetadata();
    title = meta?.info?.Title?.trim() || null;
    author = meta?.info?.Author?.trim() || null;
    lang = meta?.info?.Language || null;
  } catch { /* métadonnées absentes */ }

  let ocrWorker = null;
  let ocrWorkerLang = null;
  let ocrQueue = Promise.resolve();

  async function ocrPage(page) {
    await loadScript(TESSERACT);
    const langCode = opts.ocrLang || 'fra+eng';
    if (!ocrWorker || ocrWorkerLang !== langCode) {
      if (ocrWorker) await ocrWorker.terminate();
      ocrWorker = await window.Tesseract.createWorker(langCode);
      ocrWorkerLang = langCode;
    }
    const viewport = page.getViewport({ scale: 2 });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const ctx = canvas.getContext('2d');
    await page.render({ canvasContext: ctx, viewport }).promise;
    const { data } = await ocrWorker.recognize(canvas);
    canvas.width = canvas.height = 0;
    return data.text || '';
  }

  return {
    format: 'pdf',
    unit: 'Page',
    count: pdf.numPages,
    title, author, lang,
    async getText(i) {
      const page = await pdf.getPage(i + 1);
      try {
        const content = await page.getTextContent();
        let raw = '';
        for (const item of content.items) {
          if (!('str' in item)) continue;
          raw += item.str;
          if (item.hasEOL) raw += '\n';
        }
        let text = unwrapLines(raw);
        if (text.replace(/\s/g, '').length < 10 && opts.ocr) {
          // Page scannée (image) : reconnaissance du texte, une page à la fois.
          const job = ocrQueue.then(() => ocrPage(page));
          ocrQueue = job.catch(() => {});
          text = unwrapLines(await job);
        }
        return text;
      } finally {
        page.cleanup();
      }
    },
    async getToc() {
      const outline = await pdf.getOutline().catch(() => null);
      if (!outline) return [];
      const out = [];
      async function walk(items, level) {
        for (const it of items) {
          if (out.length >= 3000) return;
          let index = null;
          try {
            const dest = typeof it.dest === 'string' ? await pdf.getDestination(it.dest) : it.dest;
            if (Array.isArray(dest)) {
              index = typeof dest[0] === 'object' ? await pdf.getPageIndex(dest[0]) : dest[0];
            }
          } catch { /* destination invalide */ }
          if (index != null) out.push({ label: (it.title || '').trim() || 'Sans titre', index, level });
          if (it.items?.length) await walk(it.items, level + 1);
        }
      }
      await walk(outline, 0);
      return out;
    },
    close() {
      pdf.destroy();
      if (ocrWorker) ocrWorker.terminate();
    },
  };
}

/* ------------------------------------------------------------------ EPUB */

function parseXml(str) {
  const doc = new DOMParser().parseFromString(str, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) {
    return new DOMParser().parseFromString(str, 'text/html');
  }
  return doc;
}
const byTag = (node, name) => Array.from(node.getElementsByTagNameNS('*', name));

function resolvePath(base, href) {
  const clean = href.split('#')[0];
  try {
    return decodeURIComponent(new URL(clean, 'http://x/' + base).pathname.slice(1));
  } catch {
    return base + clean;
  }
}

const BLOCKS = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'tr', 'section', 'article',
  'blockquote', 'pre', 'dt', 'dd', 'figcaption', 'header', 'footer', 'aside', 'table', 'ul', 'ol', 'hr', 'caption', 'title']);
const SKIP = new Set(['script', 'style', 'head', 'svg', 'math', 'noscript', 'rt']);

/** Extrait le texte lisible d'un élément HTML en respectant les paragraphes. */
export function extractText(root) {
  let out = '';
  (function walk(n) {
    if (n.nodeType === 3) { out += n.nodeValue; return; }
    if (n.nodeType !== 1) return;
    const tag = (n.localName || '').toLowerCase();
    if (SKIP.has(tag)) return;
    if (tag === 'br') { out += '\n'; return; }
    const block = BLOCKS.has(tag);
    if (block) out += '\n';
    for (let c = n.firstChild; c; c = c.nextSibling) walk(c);
    if (block) out += '\n';
  })(root);
  return tidy(out.replace(/\s*\n\s*/g, '\n'));
}

async function loadZip(blob) {
  await loadScript(JSZIP);
  return window.JSZip.loadAsync(blob);
}

async function openEpub(blob) {
  const zip = await loadZip(blob);
  const read = async (path) => {
    const f = zip.file(path) || zip.file(decodeURIComponent(path));
    if (!f) throw new Error('Fichier manquant dans l\'EPUB : ' + path);
    return f.async('string');
  };

  const container = parseXml(await read('META-INF/container.xml'));
  const opfPath = byTag(container, 'rootfile')[0]?.getAttribute('full-path');
  if (!opfPath) throw new Error('EPUB invalide (rootfile introuvable)');
  const opf = parseXml(await read(opfPath));
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';

  const manifest = new Map();
  for (const it of byTag(opf, 'item')) {
    manifest.set(it.getAttribute('id'), {
      href: resolvePath(base, it.getAttribute('href') || ''),
      type: it.getAttribute('media-type') || '',
      props: it.getAttribute('properties') || '',
    });
  }
  const spineEl = byTag(opf, 'spine')[0];
  const spine = byTag(opf, 'itemref')
    .map((r) => manifest.get(r.getAttribute('idref')))
    .filter((it) => it && /html|xml/.test(it.type));
  if (!spine.length) throw new Error('EPUB vide');

  const meta = (name) => byTag(opf, name)[0]?.textContent?.trim() || null;
  const spineIndex = new Map(spine.map((it, i) => [it.href, i]));

  return {
    format: 'epub',
    unit: 'Chapitre',
    count: spine.length,
    title: meta('title'),
    author: meta('creator'),
    lang: meta('language'),
    async getText(i) {
      const html = await read(spine[i].href);
      let doc = new DOMParser().parseFromString(html, 'application/xhtml+xml');
      if (doc.getElementsByTagName('parsererror').length) doc = new DOMParser().parseFromString(html, 'text/html');
      const body = doc.body || byTag(doc, 'body')[0] || doc.documentElement;
      return extractText(body);
    },
    async getToc() {
      const out = [];
      const push = (label, href, level) => {
        const idx = spineIndex.get(href);
        if (idx != null && label) out.push({ label: label.replace(/\s+/g, ' ').trim(), index: idx, level });
      };
      // EPUB 3 : document de navigation
      const navItem = [...manifest.values()].find((it) => /\bnav\b/.test(it.props));
      if (navItem) {
        try {
          const nav = parseXml(await read(navItem.href));
          const navBase = navItem.href.includes('/') ? navItem.href.slice(0, navItem.href.lastIndexOf('/') + 1) : '';
          const navs = byTag(nav, 'nav');
          const tocNav = navs.find((n) => (n.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || n.getAttribute('epub:type') || '').includes('toc')) || navs[0];
          if (tocNav) {
            for (const a of byTag(tocNav, 'a')) {
              let level = 0;
              for (let p = a.parentNode; p && p !== tocNav; p = p.parentNode) if (p.localName === 'ol') level++;
              const href = a.getAttribute('href');
              if (href) push(a.textContent, resolvePath(navBase, href), Math.max(0, level - 1));
            }
          }
        } catch { /* on essaie le NCX */ }
      }
      // EPUB 2 : toc.ncx
      if (!out.length) {
        const ncxItem = manifest.get(spineEl?.getAttribute('toc')) || [...manifest.values()].find((it) => it.type.includes('ncx'));
        if (ncxItem) {
          try {
            const ncx = parseXml(await read(ncxItem.href));
            const ncxBase = ncxItem.href.includes('/') ? ncxItem.href.slice(0, ncxItem.href.lastIndexOf('/') + 1) : '';
            for (const np of byTag(ncx, 'navPoint')) {
              let level = 0;
              for (let p = np.parentNode; p; p = p.parentNode) if (p.localName === 'navPoint') level++;
              const label = byTag(np, 'text')[0]?.textContent;
              const src = byTag(np, 'content')[0]?.getAttribute('src');
              if (src) push(label, resolvePath(ncxBase, src), level);
            }
          } catch { /* pas de sommaire */ }
        }
      }
      return out;
    },
    close() {},
  };
}

/* ---------------------------------------------- Textes chargés en entier */
// DOCX, HTML, Markdown et TXT en UTF‑16 : on garde la liste des paragraphes
// et on les regroupe en parties d'environ 6 000 caractères.

function paragraphsReader(format, paragraphs, meta) {
  const SECTION = 6000;
  const sections = [];
  const toc = [];
  let cur = [];
  let len = 0;
  for (const p of paragraphs) {
    if (p.heading && len > 1500) { sections.push(cur); cur = []; len = 0; }
    if (p.heading) toc.push({ label: p.text.slice(0, 120), index: sections.length, level: p.level || 0 });
    cur.push(p.text);
    len += p.text.length;
    if (len >= SECTION) { sections.push(cur); cur = []; len = 0; }
  }
  if (cur.length || !sections.length) sections.push(cur);
  return {
    format,
    unit: 'Partie',
    count: sections.length,
    title: meta.title || null,
    author: meta.author || null,
    lang: meta.lang || null,
    async getText(i) { return sections[i].join('\n'); },
    async getToc() { return toc; },
    close() {},
  };
}

async function openDocx(blob) {
  const zip = await loadZip(blob);
  const docFile = zip.file('word/document.xml');
  if (!docFile) throw new Error('Fichier DOCX invalide');
  const doc = parseXml(await docFile.async('string'));
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const paragraphs = [];
  for (const p of doc.getElementsByTagNameNS(W, 'p')) {
    let text = '';
    for (const el of p.getElementsByTagNameNS(W, '*')) {
      if (el.localName === 't') text += el.textContent;
      else if (el.localName === 'tab') text += ' ';
      else if (el.localName === 'br' || el.localName === 'cr') text += '\n';
    }
    text = tidy(text);
    if (!text) continue;
    const style = p.getElementsByTagNameNS(W, 'pStyle')[0];
    const val = (style?.getAttributeNS(W, 'val') || style?.getAttribute('w:val') || '').toLowerCase();
    const m = val.match(/(?:heading|titre|title)\s*(\d)?/);
    paragraphs.push({ text, heading: !!m, level: m?.[1] ? Number(m[1]) - 1 : 0 });
  }
  let title = null; let author = null;
  try {
    const core = parseXml(await zip.file('docProps/core.xml').async('string'));
    title = byTag(core, 'title')[0]?.textContent?.trim() || null;
    author = byTag(core, 'creator')[0]?.textContent?.trim() || null;
  } catch { /* pas de métadonnées */ }
  return paragraphsReader('docx', paragraphs, { title, author });
}

async function openHtml(blob) {
  const html = await blob.text();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const paragraphs = [];
  // On garde les titres h1–h3 pour le sommaire.
  doc.body.querySelectorAll('h1,h2,h3').forEach((h) => { h.dataset.heading = h.tagName[1]; });
  const text = extractText(doc.body);
  const headings = new Map([...doc.body.querySelectorAll('[data-heading]')].map((h) => [tidy(h.textContent), Number(h.dataset.heading) - 1]));
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (t) paragraphs.push({ text: t, heading: headings.has(t), level: headings.get(t) || 0 });
  }
  return paragraphsReader('html', paragraphs, { title: doc.title || null, lang: doc.documentElement.lang || null });
}

async function openMarkdown(blob) {
  const raw = (await blob.text()).replace(/\r\n?/g, '\n');
  const paragraphs = [];
  for (const block of raw.split(/\n\s*\n/)) {
    const h = block.match(/^(#{1,6})\s+(.+)$/m);
    let text = block
      .replace(/```[\s\S]*?```/g, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/^\s*[-*+>]\s+/gm, '')
      .replace(/[*_`~]+/g, '');
    text = unwrapLines(text);
    if (text) paragraphs.push({ text, heading: !!h && block.trim().startsWith('#'), level: h ? h[1].length - 1 : 0 });
  }
  return paragraphsReader('md', paragraphs, {});
}

/* ------------------------------------------------------------------ TXT */
// Accès direct par blocs d'octets : un fichier texte de plusieurs Go s'ouvre instantanément.

async function openTxt(blob) {
  const head = new Uint8Array(await blob.slice(0, Math.min(blob.size, 65536)).arrayBuffer());

  // UTF‑16 : rare, on le charge en entier.
  if ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff)) {
    const text = new TextDecoder(head[0] === 0xff ? 'utf-16le' : 'utf-16be').decode(await blob.arrayBuffer());
    const paragraphs = text.split(/\n\s*\n/).map((p) => ({ text: unwrapLines(p) })).filter((p) => p.text);
    return paragraphsReader('txt', paragraphs, {});
  }

  // UTF‑8 ou ancien encodage Windows (fréquent pour les vieux textes français).
  let encoding = 'utf-8';
  try {
    // on retire les derniers octets au cas où un caractère est coupé
    new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, Math.max(0, head.length - 4)));
  } catch {
    encoding = 'windows-1252';
  }
  const decoder = new TextDecoder(encoding);
  const headText = decoder.decode(head.subarray(0, 8192));
  const title = headText.match(/^\s*Title:\s*(.+)$/m)?.[1]?.trim() || null;
  const author = headText.match(/^\s*Author:\s*(.+)$/m)?.[1]?.trim() || null;
  const lang = { French: 'fr', English: 'en', Spanish: 'es', German: 'de', Italian: 'it', Portuguese: 'pt' }[headText.match(/^\s*Language:\s*(\w+)/m)?.[1]] || null;

  const S = 48 * 1024; // taille d'une partie en octets
  const SEARCH = 2048; // on coupe sur un espace ou un saut de ligne
  const count = Math.max(1, Math.ceil(blob.size / S));
  const isSpace = (c) => c === 10 || c === 13 || c === 32 || c === 9;

  function boundary(buf, off) {
    if (off >= buf.length) return buf.length;
    const lim = Math.min(buf.length, off + SEARCH);
    for (let j = off; j < lim; j++) if (isSpace(buf[j])) return j;
    let j = off;
    if (encoding === 'utf-8') while (j < buf.length && (buf[j] & 0xc0) === 0x80) j++;
    return j;
  }

  return {
    format: 'txt',
    unit: 'Partie',
    count,
    title, author, lang,
    async getText(i) {
      const start = i * S;
      const end = Math.min(blob.size, (i + 1) * S + SEARCH);
      const buf = new Uint8Array(await blob.slice(start, end).arrayBuffer());
      const a = i === 0 ? 0 : boundary(buf, 0);
      const b = i === count - 1 ? buf.length : boundary(buf, S);
      let text = decoder.decode(buf.subarray(a, b));
      if (i === 0) text = text.replace(/^﻿/, '');
      return unwrapLines(text);
    },
    async getToc() { return []; },
    close() {},
  };
}
