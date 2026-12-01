import { db } from './db.js';
import { openBook, detectFormat, baseName } from './readers.js';
import { toChunks, guessLang } from './text.js';

const $ = (s) => document.querySelector(s);
const el = {
  backBtn: $('#backBtn'), topTitle: $('#topTitle'), installBtn: $('#installBtn'),
  libraryView: $('#libraryView'), playerView: $('#playerView'),
  dropzone: $('#dropzone'), fileInput: $('#fileInput'), bookList: $('#bookList'), emptyMsg: $('#emptyMsg'), storageInfo: $('#storageInfo'),
  bookTitle: $('#bookTitle'), bookAuthor: $('#bookAuthor'), sectionLabel: $('#sectionLabel'), percentLabel: $('#percentLabel'),
  seek: $('#seek'), totalFill: $('#totalFill'), textPanel: $('#textPanel'),
  playBtn: $('#playBtn'), prevSectionBtn: $('#prevSectionBtn'), nextSectionBtn: $('#nextSectionBtn'),
  prevSentenceBtn: $('#prevSentenceBtn'), nextSentenceBtn: $('#nextSentenceBtn'),
  tocBtn: $('#tocBtn'), jumpBtn: $('#jumpBtn'), settingsBtn: $('#settingsBtn'), sleepBtn: $('#sleepBtn'), sleepLabel: $('#sleepLabel'),
  settingsDialog: $('#settingsDialog'), voiceSelect: $('#voiceSelect'), rateInput: $('#rateInput'), rateOut: $('#rateOut'),
  pitchInput: $('#pitchInput'), pitchOut: $('#pitchOut'), autoscrollInput: $('#autoscrollInput'), ocrInput: $('#ocrInput'), ocrLangSelect: $('#ocrLangSelect'),
  sleepDialog: $('#sleepDialog'), sleepEndBtn: $('#sleepEndBtn'),
  tocDialog: $('#tocDialog'), tocList: $('#tocList'),
  jumpDialog: $('#jumpDialog'), jumpTitle: $('#jumpTitle'), jumpInput: $('#jumpInput'),
  overlay: $('#overlay'), overlayMsg: $('#overlayMsg'), toast: $('#toast'),
};

const synth = window.speechSynthesis;
const isAndroid = /android/i.test(navigator.userAgent);

const settings = { rate: 1, pitch: 1, voiceURI: null, autoscroll: true, ocr: true, ocrLang: 'fra+eng' };
const readerOpts = { ocr: true, ocrLang: 'fra+eng' }; // partagé avec le lecteur PDF

const state = {
  book: null, reader: null,
  section: 0, sentence: 0, chunks: [],
  playing: false, tok: 0,
  cache: new Map(), toc: null,
  voices: [], sleepTimer: null, sleepEnd: false, sleepUntil: 0,
  wakeLock: null, saveTimer: null,
};

/* ------------------------------------------------------------ utilitaires */

let toastTimer;
function toast(msg, ms = 3000) {
  el.toast.textContent = msg;
  el.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('show'), ms);
}
function busy(msg) {
  el.overlay.hidden = !msg;
  if (msg) el.overlayMsg.textContent = msg;
}
function fmtSize(bytes) {
  if (bytes < 1024 * 1024) return Math.max(1, Math.round(bytes / 1024)) + ' Ko';
  if (bytes < 1024 ** 3) return (bytes / 1024 / 1024).toFixed(1).replace('.', ',') + ' Mo';
  return (bytes / 1024 ** 3).toFixed(2).replace('.', ',') + ' Go';
}
const fmtNum = (n) => n.toLocaleString('fr-FR');
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const COVER_COLORS = ['#c8642c', '#2f6f8f', '#6a4c93', '#3c8d5a', '#b23a48', '#8a6d1f', '#2c5d8a', '#7b3f61'];
function coverColor(id) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COVER_COLORS[h % COVER_COLORS.length];
}

function progressOf(book) {
  const p = book.position || { section: 0, sentence: 0, total: 1 };
  const inSection = p.total ? p.sentence / p.total : 0;
  return clamp((p.section + inSection) / book.count, 0, 1);
}

/* ------------------------------------------------------------ bibliothèque */

async function renderLibrary() {
  const books = (await db.getBooks()).sort((a, b) => (b.lastOpened || b.addedAt) - (a.lastOpened || a.addedAt));
  el.bookList.innerHTML = '';
  el.emptyMsg.hidden = books.length > 0;
  for (const b of books) {
    const pct = progressOf(b);
    const pos = b.position || { section: 0 };
    const li = document.createElement('li');
    li.className = 'book';
    li.innerHTML = `
      <div class="cover" style="background:${coverColor(b.id)}">${b.format.toUpperCase()}</div>
      <div class="book-info" role="button" tabindex="0">
        <h3></h3>
        <p></p>
        <div class="bar"><div style="width:${(pct * 100).toFixed(1)}%"></div></div>
      </div>
      <div class="book-actions">
        <button class="play-mini" aria-label="Écouter"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" fill="currentColor"/></svg></button>
        <button class="del" aria-label="Supprimer"><svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg></button>
      </div>`;
    li.querySelector('h3').textContent = b.title;
    li.querySelector('p').textContent = [
      b.author,
      `${b.unit} ${fmtNum(pos.section + 1)} / ${fmtNum(b.count)}`,
      `${Math.floor(pct * 100)} %`,
      fmtSize(b.size),
    ].filter(Boolean).join(' · ');
    const open = () => openPlayer(b.id);
    li.querySelector('.book-info').addEventListener('click', open);
    li.querySelector('.book-info').addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
    li.querySelector('.play-mini').addEventListener('click', () => openPlayer(b.id, true));
    li.querySelector('.del').addEventListener('click', async () => {
      if (!confirm(`Supprimer « ${b.title} » de la bibliothèque ?\nLe fichier et la progression seront effacés de cet appareil.`)) return;
      await db.deleteBook(b.id);
      renderLibrary();
    });
    el.bookList.appendChild(li);
  }
  if (navigator.storage?.estimate) {
    const { usage, quota } = await navigator.storage.estimate();
    el.storageInfo.textContent = `Stockage utilisé : ${fmtSize(usage || 0)} sur ${fmtSize(quota || 0)} disponibles`;
  }
}

async function importFiles(files) {
  for (const file of files) {
    const format = detectFormat(file);
    const id = (crypto.randomUUID && crypto.randomUUID()) || String(Date.now()) + Math.random().toString(16).slice(2);
    busy(`Analyse de « ${file.name} » (${fmtSize(file.size)})…`);
    let reader;
    try {
      reader = await openBook(file, format, { ocr: false });
      if (!reader.count) throw new Error('Aucune page trouvée');
      let lang = reader.lang ? reader.lang.slice(0, 2).toLowerCase() : null;
      if (!lang) {
        let sample = '';
        for (let i = 0; i < Math.min(reader.count, 4) && sample.length < 3000; i++) sample += ' ' + await reader.getText(i).catch(() => '');
        lang = guessLang(sample);
      }
      busy(`Enregistrement de « ${file.name} »…`);
      await db.putFile(id, file);
      await db.putBook({
        id, format,
        name: file.name,
        title: reader.title || baseName(file.name),
        author: reader.author || '',
        lang: lang || 'fr',
        unit: reader.unit,
        count: reader.count,
        size: file.size,
        addedAt: Date.now(),
        lastOpened: 0,
        position: { section: 0, sentence: 0, total: 0 },
      });
      toast(`« ${reader.title || baseName(file.name)} » ajouté · ${fmtNum(reader.count)} ${reader.unit.toLowerCase()}s`);
    } catch (err) {
      console.error(err);
      await db.deleteBook(id).catch(() => {});
      alert(`Impossible d'ouvrir « ${file.name} » :\n${err.message || err}`);
    } finally {
      reader?.close();
      busy(null);
    }
  }
  renderLibrary();
}

/* ------------------------------------------------------------ voix */

function loadVoices() {
  state.voices = synth ? synth.getVoices() : [];
  renderVoiceSelect();
}

function voiceFor(lang) {
  const vs = state.voices;
  if (!vs.length) return null;
  const bookVoice = state.book?.voiceURI && vs.find((v) => v.voiceURI === state.book.voiceURI);
  if (bookVoice) return bookVoice;
  const chosen = settings.voiceURI && vs.find((v) => v.voiceURI === settings.voiceURI);
  const l = (lang || 'fr').toLowerCase();
  if (chosen && chosen.lang.toLowerCase().startsWith(l)) return chosen;
  const same = vs.filter((v) => v.lang.toLowerCase().replace('_', '-').startsWith(l));
  const nice = same.find((v) => /natural|neural|premium|enhanced|google/i.test(v.name)) || same.find((v) => v.localService) || same[0];
  return nice || chosen || vs.find((v) => v.default) || vs[0];
}

function renderVoiceSelect() {
  const lang = (state.book?.lang || 'fr').toLowerCase();
  const sorted = [...state.voices].sort((a, b) => {
    const ra = a.lang.toLowerCase().startsWith(lang) ? 0 : a.lang.toLowerCase().startsWith('fr') ? 1 : 2;
    const rb = b.lang.toLowerCase().startsWith(lang) ? 0 : b.lang.toLowerCase().startsWith('fr') ? 1 : 2;
    return ra - rb || a.lang.localeCompare(b.lang) || a.name.localeCompare(b.name);
  });
  const current = voiceFor(lang);
  el.voiceSelect.innerHTML = '';
  if (!sorted.length) {
    el.voiceSelect.innerHTML = '<option>Aucune voix disponible sur cet appareil</option>';
    return;
  }
  for (const v of sorted) {
    const o = document.createElement('option');
    o.value = v.voiceURI;
    o.textContent = `${v.name} (${v.lang})${v.localService ? '' : ' · en ligne'}`;
    if (current && v.voiceURI === current.voiceURI) o.selected = true;
    el.voiceSelect.appendChild(o);
  }
}

/* ------------------------------------------------------------ lecteur */

function sectionText(i) {
  if (!state.cache.has(i)) {
    const p = state.reader.getText(i).catch((err) => { console.warn('Section', i, err); return ''; });
    state.cache.set(i, p);
    // on ne garde que quelques sections autour de la position actuelle
    for (const k of state.cache.keys()) if (k < i - 2 || k > i + 3) state.cache.delete(k);
  }
  return state.cache.get(i);
}
async function loadChunks(i) {
  return toChunks(await sectionText(i), state.book.lang);
}

async function openPlayer(id, autoplay = false) {
  const book = await db.getBook(id);
  if (!book) return;
  busy('Ouverture du livre…');
  try {
    closeReader();
    const blob = await db.getFile(id);
    if (!blob) throw new Error('Fichier introuvable sur cet appareil');
    state.reader = await openBook(blob, book.format, readerOpts);
    if (state.reader.count !== book.count) book.count = state.reader.count;
    state.book = book;
    state.toc = null;
    book.lastOpened = Date.now();
    db.putBook(book);

    el.libraryView.hidden = true;
    el.playerView.hidden = false;
    el.backBtn.hidden = false;
    el.topTitle.textContent = book.title;
    el.bookTitle.textContent = book.title;
    el.bookAuthor.textContent = book.author || '';
    el.bookAuthor.hidden = !book.author;
    el.seek.max = book.count;
    el.jumpTitle.textContent = `Aller à : ${book.unit.toLowerCase()} (1 – ${fmtNum(book.count)})`;
    el.sleepEndBtn.textContent = `À la fin ${book.unit === 'Page' ? 'de la page' : book.unit === 'Chapitre' ? 'du chapitre' : 'de la partie'}`;
    renderVoiceSelect();
    history.pushState({ player: id }, '', '#lecture');

    const pos = book.position || { section: 0, sentence: 0 };
    await goTo(pos.section, pos.sentence);
    if (autoplay) play();
  } catch (err) {
    console.error(err);
    alert('Impossible d\'ouvrir ce livre :\n' + (err.message || err));
    showLibrary();
  } finally {
    busy(null);
  }
}

function closeReader() {
  pause();
  state.reader?.close();
  state.reader = null;
  state.book = null;
  state.cache.clear();
  state.chunks = [];
}

function showLibrary() {
  if (state.book) saveNow();
  closeReader();
  el.playerView.hidden = true;
  el.libraryView.hidden = false;
  el.backBtn.hidden = true;
  el.topTitle.textContent = 'Livre Audio';
  renderLibrary();
}

function renderText() {
  const panel = el.textPanel;
  panel.innerHTML = '';
  panel.lang = state.book.lang || 'fr';
  if (!state.chunks.length) {
    panel.innerHTML = `<p class="msg">Aucun texte sur cette ${state.book.unit.toLowerCase()}${state.book.format === 'pdf' && !settings.ocr ? '. Activez l\'OCR dans « Voix » pour lire les pages scannées.' : '.'}</p>`;
    return;
  }
  const frag = document.createDocumentFragment();
  let p = null;
  state.chunks.forEach((c, i) => {
    if (!p || c.p) { p = document.createElement('p'); frag.appendChild(p); }
    const span = document.createElement('span');
    span.className = 's';
    span.dataset.i = i;
    span.textContent = c.t;
    p.appendChild(span);
    p.appendChild(document.createTextNode(' '));
  });
  panel.appendChild(frag);
  panel.scrollTop = 0;
}

function highlight() {
  el.textPanel.querySelector('.s.cur')?.classList.remove('cur');
  const span = el.textPanel.querySelector(`.s[data-i="${state.sentence}"]`);
  if (span) {
    span.classList.add('cur');
    if (settings.autoscroll) span.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}

function updateUI() {
  const b = state.book;
  if (!b) return;
  el.sectionLabel.textContent = `${b.unit} ${fmtNum(state.section + 1)} / ${fmtNum(b.count)}`;
  const pct = clamp((state.section + (state.chunks.length ? state.sentence / state.chunks.length : 0)) / b.count, 0, 1);
  el.percentLabel.textContent = (pct * 100).toFixed(pct < 0.1 ? 2 : 1).replace('.', ',') + ' %';
  el.totalFill.style.width = (pct * 100) + '%';
  if (document.activeElement !== el.seek) el.seek.value = state.section + 1;
  el.playBtn.classList.toggle('playing', state.playing);
  el.playBtn.setAttribute('aria-label', state.playing ? 'Pause' : 'Lecture');
  if ('mediaSession' in navigator) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({ title: b.title, artist: b.author || '', album: `${b.unit} ${state.section + 1}` });
      navigator.mediaSession.playbackState = state.playing ? 'playing' : 'paused';
    } catch { /* non pris en charge */ }
  }
}

/** Se place à la section i, phrase s (s < 0 : en partant de la fin). */
async function goTo(i, s = 0) {
  if (!state.reader) return;
  i = clamp(i, 0, state.book.count - 1);
  const tok = ++state.tok;
  synth?.cancel();
  el.sectionLabel.textContent = `${state.book.unit} ${fmtNum(i + 1)} / ${fmtNum(state.book.count)} · chargement…`;
  const chunks = await loadChunks(i);
  if (tok !== state.tok) return;
  state.section = i;
  state.chunks = chunks;
  state.sentence = s < 0 ? Math.max(0, chunks.length + s) : clamp(s, 0, Math.max(0, chunks.length - 1));
  renderText();
  highlight();
  updateUI();
  saveSoon();
  if (state.playing) speakCurrent();
}

async function speakCurrent() {
  const tok = ++state.tok;
  synth.cancel();

  // Passe aux sections suivantes si on a fini celle-ci (pages vides ignorées).
  while (state.sentence >= state.chunks.length) {
    if (state.section >= state.book.count - 1) {
      state.playing = false;
      updateUI();
      releaseWakeLock();
      state.book.position = { section: state.section, sentence: state.chunks.length, total: state.chunks.length };
      saveNow();
      toast('Fin du livre 🎉', 5000);
      return;
    }
    if (state.sleepEnd) {
      setSleep('0');
      pause();
      toast('Minuterie : lecture arrêtée');
      goTo(state.section + 1, 0);
      return;
    }
    const next = state.section + 1;
    el.sectionLabel.textContent = `${state.book.unit} ${fmtNum(next + 1)} / ${fmtNum(state.book.count)} · chargement…`;
    const chunks = await loadChunks(next);
    if (tok !== state.tok) return;
    state.section = next;
    state.chunks = chunks;
    state.sentence = 0;
    renderText();
    updateUI();
  }

  highlight();
  updateUI();
  saveSoon();
  sectionText(state.section + 1); // préchargement
  if (state.sentence > state.chunks.length - 5) sectionText(state.section + 2);

  const u = new SpeechSynthesisUtterance(state.chunks[state.sentence].t);
  const voice = voiceFor(state.book.lang);
  if (voice) { u.voice = voice; u.lang = voice.lang; } else { u.lang = state.book.lang || 'fr'; }
  u.rate = settings.rate;
  u.pitch = settings.pitch;
  u.onend = () => {
    if (tok !== state.tok || !state.playing) return;
    state.sentence++;
    speakCurrent();
  };
  u.onerror = (e) => {
    if (tok !== state.tok || !state.playing) return;
    if (e.error === 'interrupted' || e.error === 'canceled') return;
    console.warn('Erreur de synthèse', e.error);
    if (e.error === 'not-allowed') { pause(); toast('Appuyez sur Lecture pour démarrer la voix'); return; }
    state.sentence++;
    setTimeout(() => { if (tok === state.tok) speakCurrent(); }, 100);
  };
  synth.resume();
  synth.speak(u);
}

function play() {
  if (!state.reader) return;
  if (!synth) { alert('La synthèse vocale n\'est pas disponible dans ce navigateur. Essayez Chrome, Edge ou Safari.'); return; }
  if (!state.voices.length) loadVoices();
  state.playing = true;
  requestWakeLock();
  updateUI();
  speakCurrent();
}

function pause() {
  state.playing = false;
  state.tok++;
  synth?.cancel();
  releaseWakeLock();
  updateUI();
  if (state.book) saveNow();
}

function togglePlay() { state.playing ? pause() : play(); }

function nextSentence() {
  if (state.sentence < state.chunks.length - 1) { state.sentence++; afterMove(); }
  else nextSection();
}
function prevSentence() {
  if (state.sentence > 0) { state.sentence--; afterMove(); }
  else if (state.section > 0) goTo(state.section - 1, -1);
}
function nextSection() { if (state.section < state.book.count - 1) goTo(state.section + 1, 0); }
function prevSection() {
  // comme un lecteur audio : revient au début de la section, puis à la précédente
  if (state.sentence > 1 || state.section === 0) goTo(state.section, 0);
  else goTo(state.section - 1, 0);
}
function afterMove() {
  if (state.playing) speakCurrent();
  else { highlight(); updateUI(); saveSoon(); }
}

/* ------------------------------------------------------------ sauvegarde */

function saveNow() {
  clearTimeout(state.saveTimer);
  state.saveTimer = null;
  const b = state.book;
  if (!b) return;
  if (state.chunks.length || !b.position || b.position.section !== state.section) {
    b.position = { section: state.section, sentence: state.sentence, total: state.chunks.length };
  }
  b.lastOpened = Date.now();
  db.putBook({ ...b }).catch(console.error);
}
function saveSoon() {
  if (!state.saveTimer) state.saveTimer = setTimeout(saveNow, 2000);
}

/* ------------------------------------------------------------ écran allumé, minuterie */

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && !state.wakeLock) {
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => { state.wakeLock = null; });
    }
  } catch { /* refusé : pas grave */ }
}
function releaseWakeLock() {
  state.wakeLock?.release().catch(() => {});
  state.wakeLock = null;
}

function setSleep(value) {
  clearTimeout(state.sleepTimer);
  clearInterval(state.sleepTick);
  state.sleepTimer = null;
  state.sleepEnd = false;
  el.sleepBtn.classList.remove('active');
  el.sleepLabel.textContent = 'Minuterie';
  if (value === 'end') {
    state.sleepEnd = true;
    el.sleepBtn.classList.add('active');
    el.sleepLabel.textContent = 'Fin de section';
  } else if (Number(value) > 0) {
    state.sleepUntil = Date.now() + Number(value) * 60000;
    state.sleepTimer = setTimeout(() => { pause(); setSleep('0'); toast('Minuterie : lecture arrêtée'); }, Number(value) * 60000);
    el.sleepBtn.classList.add('active');
    const tick = () => { el.sleepLabel.textContent = Math.max(1, Math.ceil((state.sleepUntil - Date.now()) / 60000)) + ' min'; };
    tick();
    state.sleepTick = setInterval(tick, 20000);
  }
}

/* ------------------------------------------------------------ sommaire */

async function openToc() {
  el.tocList.innerHTML = '<li class="empty">Chargement…</li>';
  el.tocDialog.showModal();
  if (!state.toc) state.toc = await state.reader.getToc().catch(() => []);
  el.tocList.innerHTML = '';
  if (!state.toc.length) {
    el.tocList.innerHTML = `<li class="empty">Ce livre n'a pas de sommaire. Utilisez « Aller à » pour choisir une ${state.book.unit.toLowerCase()}.</li>`;
    return;
  }
  let here = null;
  for (const entry of state.toc) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.style.paddingLeft = (10 + Math.min(entry.level, 5) * 16) + 'px';
    btn.innerHTML = '<span></span><small></small>';
    btn.firstChild.textContent = entry.label;
    btn.lastChild.textContent = state.book.unit === 'Page' ? 'p. ' + (entry.index + 1) : '';
    if (entry.index <= state.section) here = btn;
    btn.addEventListener('click', () => { el.tocDialog.close(); goTo(entry.index, 0); });
    li.appendChild(btn);
    el.tocList.appendChild(li);
  }
  if (here) { here.classList.add('here'); here.scrollIntoView({ block: 'center' }); }
}

/* ------------------------------------------------------------ réglages */

async function loadSettings() {
  const saved = await db.getSetting('prefs').catch(() => null);
  Object.assign(settings, saved || {});
  readerOpts.ocr = settings.ocr;
  readerOpts.ocrLang = settings.ocrLang;
  el.rateInput.value = settings.rate;
  el.rateOut.textContent = Number(settings.rate).toFixed(1).replace('.', ',') + '×';
  el.pitchInput.value = settings.pitch;
  el.pitchOut.textContent = Number(settings.pitch).toFixed(1).replace('.', ',');
  el.autoscrollInput.checked = settings.autoscroll;
  el.ocrInput.checked = settings.ocr;
  el.ocrLangSelect.value = settings.ocrLang;
}
function saveSettings() { db.setSetting('prefs', { ...settings }); }

function restartSpeech() { if (state.playing) speakCurrent(); }

/* ------------------------------------------------------------ événements */

el.fileInput.addEventListener('change', () => {
  const files = [...el.fileInput.files];
  el.fileInput.value = '';
  if (files.length) importFiles(files);
});
['dragenter', 'dragover'].forEach((t) => el.dropzone.addEventListener(t, (e) => { e.preventDefault(); el.dropzone.classList.add('drag'); }));
['dragleave', 'drop'].forEach((t) => el.dropzone.addEventListener(t, () => el.dropzone.classList.remove('drag')));
el.dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  const files = [...(e.dataTransfer?.files || [])];
  if (files.length) importFiles(files);
});
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => e.preventDefault());

el.backBtn.addEventListener('click', () => history.back());
window.addEventListener('popstate', () => { if (!el.playerView.hidden) showLibrary(); });

el.playBtn.addEventListener('click', togglePlay);
el.nextSentenceBtn.addEventListener('click', nextSentence);
el.prevSentenceBtn.addEventListener('click', prevSentence);
el.nextSectionBtn.addEventListener('click', nextSection);
el.prevSectionBtn.addEventListener('click', prevSection);
el.seek.addEventListener('input', () => {
  el.sectionLabel.textContent = `${state.book.unit} ${fmtNum(Number(el.seek.value))} / ${fmtNum(state.book.count)}`;
});
el.seek.addEventListener('change', () => goTo(Number(el.seek.value) - 1, 0));

el.textPanel.addEventListener('click', (e) => {
  const span = e.target.closest('.s');
  if (!span) return;
  state.sentence = Number(span.dataset.i);
  if (state.playing) speakCurrent(); else { highlight(); updateUI(); saveSoon(); }
});

el.tocBtn.addEventListener('click', openToc);
el.jumpBtn.addEventListener('click', () => {
  el.jumpInput.max = state.book.count;
  el.jumpInput.value = state.section + 1;
  el.jumpDialog.showModal();
  el.jumpInput.select();
});
el.jumpDialog.addEventListener('close', () => {
  if (el.jumpDialog.returnValue !== 'go') return;
  const n = parseInt(el.jumpInput.value, 10);
  if (n >= 1) goTo(Math.min(n, state.book.count) - 1, 0);
});
el.settingsBtn.addEventListener('click', () => { renderVoiceSelect(); el.settingsDialog.showModal(); });
el.sleepBtn.addEventListener('click', () => el.sleepDialog.showModal());
el.sleepDialog.addEventListener('close', () => {
  const v = el.sleepDialog.returnValue;
  if (v) { setSleep(v); if (v !== '0') toast(v === 'end' ? 'La lecture s\'arrêtera à la fin de la section' : `La lecture s'arrêtera dans ${v} minutes`); }
  el.sleepDialog.returnValue = '';
});

el.voiceSelect.addEventListener('change', () => {
  settings.voiceURI = el.voiceSelect.value;
  if (state.book) { state.book.voiceURI = el.voiceSelect.value; saveNow(); }
  saveSettings();
  restartSpeech();
});
el.rateInput.addEventListener('input', () => {
  settings.rate = Number(el.rateInput.value);
  el.rateOut.textContent = settings.rate.toFixed(1).replace('.', ',') + '×';
});
el.rateInput.addEventListener('change', () => { saveSettings(); restartSpeech(); });
el.pitchInput.addEventListener('input', () => {
  settings.pitch = Number(el.pitchInput.value);
  el.pitchOut.textContent = settings.pitch.toFixed(1).replace('.', ',');
});
el.pitchInput.addEventListener('change', () => { saveSettings(); restartSpeech(); });
el.autoscrollInput.addEventListener('change', () => { settings.autoscroll = el.autoscrollInput.checked; saveSettings(); });
el.ocrInput.addEventListener('change', () => {
  settings.ocr = readerOpts.ocr = el.ocrInput.checked;
  state.cache.clear();
  saveSettings();
});
el.ocrLangSelect.addEventListener('change', () => {
  settings.ocrLang = readerOpts.ocrLang = el.ocrLangSelect.value;
  state.cache.clear();
  saveSettings();
});

// Raccourcis clavier
document.addEventListener('keydown', (e) => {
  if (el.playerView.hidden || e.target.closest('input, select, textarea, dialog')) return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.key === 'ArrowRight') nextSentence();
  else if (e.key === 'ArrowLeft') prevSentence();
  else if (e.key === 'PageDown') nextSection();
  else if (e.key === 'PageUp') prevSection();
});

// Commandes de l'écran verrouillé / casque (selon le navigateur)
if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  const set = (a, fn) => { try { ms.setActionHandler(a, fn); } catch { /* non pris en charge */ } };
  set('play', play);
  set('pause', pause);
  set('nexttrack', nextSection);
  set('previoustrack', prevSection);
  set('seekforward', nextSentence);
  set('seekbackward', prevSentence);
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && state.book) saveNow();
  if (document.visibilityState === 'visible' && state.playing) requestWakeLock();
});
window.addEventListener('pagehide', () => { if (state.book) saveNow(); });

// Chrome sur ordinateur coupe parfois les voix en ligne après ~15 s : petit réveil régulier.
setInterval(() => {
  if (!state.playing || isAndroid || !synth?.speaking) return;
  const v = voiceFor(state.book?.lang);
  if (v && !v.localService) { synth.pause(); synth.resume(); }
}, 10000);

// Installation
let installEvent = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvent = e;
  el.installBtn.hidden = false;
});
el.installBtn.addEventListener('click', async () => {
  if (!installEvent) return;
  installEvent.prompt();
  await installEvent.userChoice;
  installEvent = null;
  el.installBtn.hidden = true;
});

// Ouverture de fichiers depuis le système (PWA installée sur ordinateur)
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (params) => {
    if (!params.files?.length) return;
    const files = await Promise.all(params.files.map((h) => h.getFile()));
    importFiles(files);
  });
}

/* ------------------------------------------------------------ démarrage */

(async function init() {
  await loadSettings();
  if (synth) {
    loadVoices();
    synth.addEventListener?.('voiceschanged', loadVoices);
    if (!('addEventListener' in synth)) synth.onvoiceschanged = loadVoices;
  }
  navigator.storage?.persist?.().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('Service worker', e));
  }
  if (location.hash === '#lecture') history.replaceState(null, '', location.pathname);
  await renderLibrary();
})();
