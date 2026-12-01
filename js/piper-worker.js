// Moteur de voix naturelles (Piper, réseau neuronal) exécuté dans un Web Worker :
// la synthèse ne bloque jamais l'interface. Les voix sont téléchargées une seule
// fois puis gardées sur l'appareil (fonctionne ensuite hors ligne).

const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.18.0/dist/';
const PHON = 'https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/';
const HF = 'https://huggingface.co/diffusionstudio/piper-voices/resolve/main/';
const CACHE = 'voix-piper';

importScripts(ORT + 'ort.wasm.min.js', PHON + 'piper_phonemize.js');
ort.env.wasm.wasmPaths = ORT;
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;

let session = null;
let config = null;
let voiceId = null;
let phonData = null;
let phonWasm = null;
let currentGen = 0;
let chain = Promise.resolve();

const modelUrl = (id) => {
  const [code, name, quality] = id.split('-');
  return `${HF}${code.split('_')[0]}/${code}/${name}/${quality}/${id}.onnx`;
};

async function fetchCached(url, onProgress) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(url);
  if (hit) return hit.arrayBuffer();
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Téléchargement impossible (${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  const reader = res.body.getReader();
  const parts = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    loaded += value.length;
    onProgress?.(loaded, total);
  }
  const blob = new Blob(parts);
  await cache.put(url, new Response(blob));
  return blob.arrayBuffer();
}

async function load(id, reqId) {
  const files = [
    [PHON + 'piper_phonemize.wasm', 0.6],
    [PHON + 'piper_phonemize.data', 18],
    [modelUrl(id) + '.json', 0.01],
    [modelUrl(id), 0], // taille réelle connue au téléchargement
  ];
  const progress = new Map();
  const report = (url, loaded, total) => {
    progress.set(url, { loaded, total });
    let l = 0; let t = 0;
    for (const p of progress.values()) { l += p.loaded; t += p.total || p.loaded; }
    postMessage({ type: 'progress', id: reqId, loaded: l, total: t });
  };
  if (!phonWasm) phonWasm = await fetchCached(files[0][0], (l, t) => report(files[0][0], l, t));
  if (!phonData) phonData = await fetchCached(files[1][0], (l, t) => report(files[1][0], l, t));
  if (voiceId !== id) {
    session?.release?.();
    session = null;
    config = JSON.parse(new TextDecoder().decode(await fetchCached(files[2][0])));
    const model = await fetchCached(files[3][0], (l, t) => report(files[3][0], l, t));
    session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'] });
    voiceId = id;
  }
  return { sampleRate: config.audio.sample_rate, speakers: Object.keys(config.speaker_id_map || {}) };
}

function phonemize(text) {
  return new Promise((resolve, reject) => {
    let done = false;
    createPiperPhonemize({
      print: (data) => {
        if (done) return;
        done = true;
        try { resolve(JSON.parse(data).phoneme_ids); } catch (e) { reject(e); }
      },
      printErr: () => {},
      wasmBinary: phonWasm,
      getPreloadedPackage: () => phonData,
      locateFile: (u) => PHON + u,
    }).then((m) => {
      m.callMain(['-l', config.espeak.voice, '--input', JSON.stringify([{ text }]), '--espeak_data', '/espeak-ng-data']);
      if (!done) setTimeout(() => { if (!done) reject(new Error('Phonémisation impossible')); }, 5000);
    }, reject);
  });
}

function toWav(pcm, sampleRate, silenceMs) {
  const pad = Math.round(sampleRate * silenceMs / 1000);
  const n = pcm.length + pad;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true);
  // normalisation douce du volume
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) { const a = Math.abs(pcm[i]); if (a > peak) peak = a; }
  const gain = peak > 0 ? Math.min(4, 0.9 / peak) : 1;
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i] * gain));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buf;
}

async function synth({ text, speaker = 0, pause = 250 }) {
  const ids = await phonemize(text);
  const inf = config.inference || {};
  const feeds = {
    input: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]),
    input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
    scales: new ort.Tensor('float32', Float32Array.from([inf.noise_scale ?? 0.667, inf.length_scale ?? 1, inf.noise_w ?? 0.8]), [3]),
  };
  if (config.num_speakers > 1) feeds.sid = new ort.Tensor('int64', BigInt64Array.from([BigInt(speaker)]), [1]);
  const out = await session.run(feeds);
  return toWav(out.output.data, config.audio.sample_rate, pause);
}

self.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'reset') { currentGen = msg.gen; return; }
  chain = chain.then(async () => {
    try {
      if (msg.type === 'load') {
        postMessage({ type: 'done', id: msg.id, result: await load(msg.voiceId, msg.id) });
      } else if (msg.type === 'synth') {
        if (msg.gen < currentGen || msg.voiceId !== voiceId) { postMessage({ type: 'error', id: msg.id, canceled: true, error: 'annulé' }); return; }
        const t0 = performance.now();
        const wav = await synth(msg);
        postMessage({ type: 'done', id: msg.id, result: { wav, ms: performance.now() - t0 } }, [wav]);
      }
    } catch (err) {
      postMessage({ type: 'error', id: msg.id, error: String(err?.message || err) });
    }
  });
};
