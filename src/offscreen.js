import { createTtsPlayer } from './tts-player.js';
import { deleteModel } from './settings.js';

// Audio capture, segmentation, ASR scheduling and translation. One instance per extension.
// Status texts are [message key, ...subs]; the background puts them into words (see i18n in settings.js).

const FRAME = 1600; // 100 ms at 16 kHz, matches worklet.js

// Latency tuning, all in 100 ms frames.
const MIN_FINAL = 8; // a segment needs at least 0.8 s before a pause can close it
const PAUSE = 3; // 0.3 s of quiet closes the segment
const MAX_SEG = 50; // hard cut at 5 s so continuous talk (streams) still finalizes
const CUT_SEARCH = 15; // on a hard cut, split at the quietest frame within the last 1.5 s
const PARTIAL_EVERY = 6; // re-run the open segment every 0.6 s of new audio, or twice the last ASR time on slow machines
// On the CPU every Whisper call costs the same whatever the length, so longer segments mean fewer
// calls and more context, which measured far fewer errors than 5 s pieces.
const PAUSE_CPU = 5;
const MAX_SEG_CPU = 80;
const MIN_SPEECH = 3; // segments with fewer loud frames are dropped (Whisper hallucinates on silence)
const MAX_BACKLOG = 2; // finals waiting beyond this are skipped, keeping their last partial text
const PREROLL = 3; // quiet frames kept before speech onset so the first syllable is not clipped

const HALLUCINATIONS = [
  /altyaz[ıi].*m\.?\s?k\.?/i,
  /amara\.org/i,
  /^(thanks|thank you) for watching[.!]?$/i,
  /^abone ol/i,
];

// Whisper's own "no speech" probability: real speech scores <0.01, fillers ~0.2,
// silence/noise/music >0.8 (where it would otherwise hallucinate "you").
const NO_SPEECH = 0.5;
const UNSURE = 0.12; // above this, one- or two-word results are treated as noise
// large-v3-turbo has no working no-speech score; its language confidence (top two languages)
// is ~1 on speech, 0.5-0.6 on noise and music, ~0.75 on "hmm".
const LANG_MIN = 0.7;
const LANG_UNSURE = 0.85;

// Hesitations dropped from the text, keeping any sentence-ending punctuation they carried.
const FILLERS = {
  en: /(^|\s)(?:u+m+|u+h+m*|e+r+m+|h+m+|hu+m+|m{2,}|mhm|mm-hmm|uh-huh|a+h+|e+h+|hu+h)([,.!?…]*)(?=\s|$)/gi,
  tr: /(^|\s)(?:ı{2,}|e{2,}|a{2,}|hı+m*|h+m+|m{2,})([,.!?…]*)(?=\s|$)/gi,
  other: /(^|\s)(?:h+m+|m{2,})([,.!?…]*)(?=\s|$)/gi,
};
// Whole utterances that are only an interjection are not worth a caption.
const INTERJECTIONS = {
  en: /^(oh|ah|yeah|yep|yup|okay|ok|right|so|well|huh|mhm)[.!?,…]*$/i,
  tr: /^(hı+|şey|yani)[.!?,…]*$/i,
};

const MUSIC = /[♪♫]|[\[(]\s*(?:music|singing|song|applause)\s*[\])]/i;
const TERMINATOR = /[.!?…。！？]["'”’)\]]*$/;
const FLUSH_MS = 1500; // an unfinished sentence is shown anyway after this much silence
const MAX_CARRY = 30; // words; very long unpunctuated speech is shown in chunks
// Whisper often leaves a sentence unpunctuated when the talk runs on ("some guys And honestly"),
// and the next segment then got glued onto it, which translated as one garbled sentence. A pause
// this long (in frames) between two segments ends the sentence instead.
const GAP_SENTENCE = 7;
// A loading worker reports download progress; this long without a word means it is stuck. After the
// download, building the model (GPU shaders) reports nothing for a while, so it gets longer.
const LOAD_STALL_MS = 120000;
const PREPARE_STALL_MS = 300000;

// Chrome's translator sees one sentence without context, so English streaming slang gets literal
// translations ("stream" -> "akış", "corriente"). Rewrite it into words that translate right.
const EN_GLOSSARY = [
  [/\bstreamers\b/gi, 'broadcasters'],
  [/\bstreamer\b/gi, 'broadcaster'],
  [/\bstreaming\b/gi, 'broadcasting'],
  [/\bstreams\b/gi, 'broadcasts'],
  [/\bstream(ed)?\b/gi, 'broadcast'],
  [/\bsubs\b/gi, 'subscribers'],
  [/\bsubbed\b/gi, 'subscribed'],
  [/\bguys\b/gi, 'friends'],
  [/\bmerch\b/gi, 'merchandise'],
  [/\bvods\b/gi, 'recordings'],
  [/\bvod\b/gi, 'recording'],
  [/\bemotes\b/gi, 'emojis'],
  [/\bno cap\b/gi, 'no lie'],
  [/\bsus\b/gi, 'suspicious'],
  [/\bsons of bitches\b/gi, 'bastards'],
  [/\bson of a bitch\b/gi, 'bastard'],
  // Quotative "like" ("I'm like, hey") and filler "like" / "you know" set between commas make
  // run-on sentences the translator cannot parse; say it plainly or drop it.
  [/\b(I'm|I was|he's|he was|she's|she was|they're|they were|we're|we were|you're) like,/gi, '$1 saying,'],
  [/,\s*(?:like|you know|I mean),\s*/gi, ' '],
  [/^(?:like|you know|I mean),\s*/i, ''],
];

let stream, playCtx, playGain, asrCtx, worker, tts;
let device = 'wasm';
let settings = {};
let running = false;
let ready = false;
let frameMode = false;
let lagReported = 0;
let loadTimer;
let downloaded = false;
let asrMs = 0; // the last ASR call, so partials never ask for more than the computer can give
let translationSeq = 0;
const translations = new Map();

let seg = null; // { id, frames, rms, speech, quiet, sinceProbe, words, language, emitted, lastEmitted }
let preroll = []; // [frame, rms] while no segment is open
let gap = 0; // quiet frames since the last segment closed
let nextId = 1;
let noise = 0.005;
let langScore = {}; // language -> recent share of sentences, steers auto-detect
let lastSentence = { text: '', t: 0 };

const finals = []; // closed segments waiting for ASR
let busy = false;
const jobs = new Map(); // worker job id -> { segId, final, seg }
let jobSeq = 0;

// Captions are built per sentence, not per audio segment: a sentence is translated once,
// when it is complete, so the translated line never rewrites itself.
let carry = { words: [], language: null }; // finished audio whose sentence has not ended yet
let prevPartial = null; // { segId, words } for agreement between consecutive partials
let flushTimer = null;
let sentenceSeq = 0;
let liveVersion = 0;

function send(msg) {
  if (FIREFOX_BUILD) window.__babilHandleBgMessage(msg);
  else chrome.runtime.sendMessage({ target: 'bg', ...msg }).catch(() => {});
}

function status(state, text, extra = {}) {
  send({ type: 'status', state, text, ...extra });
}

function receiveEngineMessage(msg) {
  if (msg.target !== 'offscreen') return;
  if (msg.type === 'start') start(msg.streamId, msg.settings);
  else if (msg.type === 'start-frames') startFrames(msg.settings);
  else if (msg.type === 'frame' && frameMode && running) onFrame(new Float32Array(msg.audio));
  else if (msg.type === 'translation-enable') {
    settings.translationEnabled = true;
    worker?.postMessage({ type: 'translation-load' });
  }
  else if (msg.type === 'settings') reconfigure(msg.settings);
  else if (msg.type === 'duck') playGain?.gain.setTargetAtTime(msg.gain, playCtx.currentTime, msg.gain < 1 ? 0.05 : 0.3);
  else if (msg.type === 'stop') stop(['status_stopped']);
  else if (msg.type === 'model-download') downloadModel(msg.model);
  else if (msg.type === 'model-cancel') cancelDownload(msg.model);
  else if (msg.type.startsWith('tts-')) speech(msg);
}

// Downloads from the picker run here because the popup closes on the first click elsewhere.
const downloads = new Map(); // model -> its worker
function downloadModel(model) {
  if (downloads.has(model)) return;
  const w = new Worker('asr-worker.js', { type: 'module' });
  downloads.set(model, w);
  w.onerror = (e) => w.onmessage({ data: { type: 'download-done', error: e.message || 'asr-worker.js' } });
  w.onmessage = ({ data }) => {
    if (data.type === 'download-progress') return send({ type: 'model-progress', model, progress: data.progress });
    if (data.type !== 'download-done') return;
    w.terminate();
    downloads.delete(model);
    send({ type: 'model-done', model, error: data.error });
  };
  w.postMessage({ type: 'download', model });
}

async function cancelDownload(model) {
  downloads.get(model)?.terminate();
  downloads.delete(model);
  await deleteModel(model);
  send({ type: 'model-done', model });
}

// Read-aloud with downloaded voices. Plays on its own AudioContext, so ducking the tab leaves it alone.
function speech(msg) {
  // Whisper on the CPU needs the cores more.
  tts ??= createTtsPlayer({ threads: device === 'webgpu' ? 4 : 2 });
  if (msg.type === 'tts-speak') {
    tts.speak(msg.text, msg.voice, () => send({ type: 'tts-started', id: msg.id })).then(
      () => send({ type: 'tts-ended', id: msg.id, ok: true, fallback: tts.fallback }),
      () => send({ type: 'tts-ended', id: msg.id, ok: false, fallback: tts.fallback }),
    );
  } else if (msg.type === 'tts-prepare') tts.prepare(msg.text, msg.voice);
  else if (msg.type === 'tts-stop') tts.stop();
  else if (msg.type === 'tts-load') tts.load(msg.pack);
  else if (msg.type === 'tts-ensure') tts.download(msg.pack);
}

if (FIREFOX_BUILD) window.__babilEngineMessage = receiveEngineMessage;
else chrome.runtime.onMessage.addListener(receiveEngineMessage);

// Changes made while running apply right away; the tab capture keeps going.
function reconfigure(s) {
  if (!running) return;
  const prev = settings;
  settings = s;
  if (s.source !== prev.source) langScore = {};
  if (s.target !== prev.target || s.source !== prev.source) {
    translators.forEach((p) => p.then((t) => t?.destroy()).catch(() => {}));
    translators.clear();
    reported.clear();
    if (s.source !== 'auto' && s.source !== s.target) getTranslator(s.source);
  }
  // Automatic picks another model when English becomes, or stops being, the fixed language.
  if (s.model !== prev.model || (s.model === 'auto' && (s.source === 'en') !== (prev.source === 'en'))) {
    worker.terminate();
    jobs.clear();
    finals.length = 0;
    loadModel();
  }
}

function loadModel() {
  ready = false;
  busy = true; // released on 'ready'
  worker = new Worker('asr-worker.js', { type: 'module' });
  worker.onmessage = ({ data }) => onWorker(data);
  // A worker that fails to start or dies posts no 'error' of its own.
  worker.onerror = (e) => stop(['status_model_failed', e.message || 'asr-worker.js'], 'error');
  status('loading', ['status_model_loading'], { progress: 0 });
  downloaded = false;
  watchLoad();
  worker.postMessage({ type: 'load', model: settings.model, source: settings.source });
}

function watchLoad() {
  clearTimeout(loadTimer);
  loadTimer = setTimeout(
    () => stop([downloaded ? 'status_model_prepare_stalled' : 'status_model_stalled'], 'error'),
    downloaded ? PREPARE_STALL_MS : LOAD_STALL_MS,
  );
}

async function start(streamId, s) {
  settings = s;
  frameMode = false;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
      video: false,
    });
  } catch (e) {
    status('error', ['status_capture_failed', e.message]);
    return;
  }
  running = true;
  stream.getAudioTracks()[0].addEventListener('ended', () => stop(['status_tab_audio_ended']));

  // Capturing mutes the tab, so play it back at the native rate. The gain only ducks this
  // playback under spoken translations; the ASR path below never hears it.
  playCtx = new AudioContext();
  playGain = playCtx.createGain();
  playCtx.createMediaStreamSource(stream).connect(playGain).connect(playCtx.destination);

  // Separate 16 kHz context: the browser resamples for us.
  asrCtx = new AudioContext({ sampleRate: 16000 });
  await asrCtx.audioWorklet.addModule('worklet.js');
  const node = new AudioWorkletNode(asrCtx, 'capture-processor');
  const mute = asrCtx.createGain();
  mute.gain.value = 0;
  asrCtx.createMediaStreamSource(stream).connect(node).connect(mute).connect(asrCtx.destination);
  node.port.onmessage = ({ data }) => onFrame(data);

  loadModel();

  if (settings.source !== 'auto' && settings.source !== settings.target) getTranslator(settings.source);
}

function startFrames(s) {
  settings = s;
  frameMode = true;
  running = true;
  loadModel();
}

function stop(text, state = 'stopped') {
  if (!running) return;
  running = false;
  ready = false;
  clearTimeout(flushTimer);
  clearTimeout(loadTimer);
  stream?.getTracks().forEach((t) => t.stop());
  playCtx?.close();
  asrCtx?.close();
  worker?.terminate();
  translators.forEach((p) => p.then((t) => t?.destroy()).catch(() => {}));
  translators.clear();
  translations.forEach((resolve) => resolve(null));
  translations.clear();
  // A download can keep this page alive past the session, so the next one must start clean.
  seg = null;
  carry = { words: [], language: null };
  finals.length = 0;
  jobs.clear();
  status(state, text);
}

function rmsOf(f) {
  let s = 0;
  for (let i = 0; i < f.length; i++) s += f[i] * f[i];
  return Math.sqrt(s / f.length);
}

function onFrame(f) {
  if (!running) return;
  const r = rmsOf(f);
  // Slow-rising, fast-falling noise floor so background music raises the bar but speech does not.
  noise = r < noise ? noise * 0.9 + r * 0.1 : noise * 1.002;
  const loud = r > Math.max(0.004, noise * 2.5);

  if (!seg) {
    if (!loud) {
      gap++;
      preroll.push([f, r]);
      if (preroll.length > PREROLL) preroll.shift();
      return;
    }
    seg = newSegment(
      preroll.map(([pf]) => pf),
      preroll.map(([, pr]) => pr),
      0,
    );
    seg.gap = gap;
    preroll = [];
  }
  seg.frames.push(f);
  seg.rms.push(r);
  seg.sinceProbe++;
  if (loud) {
    seg.speech++;
    seg.quiet = 0;
  } else {
    seg.quiet++;
  }

  const n = seg.frames.length;
  const pause = device === 'webgpu' ? PAUSE : PAUSE_CPU;
  if (seg.quiet >= pause && n >= MIN_FINAL) {
    closeSegment(n - seg.quiet + 1);
  } else if (seg.quiet >= pause * 4) {
    // never got long enough to matter; a short blip followed by silence
    closeSegment(n - seg.quiet + 1);
  } else if (n >= (device === 'webgpu' ? MAX_SEG : MAX_SEG_CPU)) {
    let cut = n - 1;
    for (let i = n - CUT_SEARCH; i < n; i++) if (seg.rms[i] < seg.rms[cut]) cut = i;
    closeSegment(cut + 1);
  }
  pump();
}

function newSegment(frames, rms, speech) {
  return { id: nextId++, frames, rms, speech, quiet: 0, sinceProbe: frames.length, words: null, emitted: 0, gap: 0 };
}

// Close the open segment at frame `end`; frames after it start the next segment.
function closeSegment(end) {
  // Same object, not a copy: a partial still in flight must not emit into a stale copy and then
  // have the final emit the same sentence again.
  const closed = seg;
  const rest = seg.frames.slice(end);
  const restRms = seg.rms.slice(end);
  closed.frames = closed.frames.slice(0, end);
  closed.rms = closed.rms.slice(0, end);
  seg = null;
  gap = restRms.length;
  const threshold = Math.max(0.004, noise * 2.5);
  if (restRms.some((r) => r > threshold)) {
    seg = newSegment(rest, restRms, restRms.filter((r) => r > threshold).length);
  }

  if (closed.speech < MIN_SPEECH) {
    if (closed.words) finishSegment(closed, closed.words, closed.language);
    return;
  }
  finals.push(closed);
  while (finals.length > MAX_BACKLOG) {
    const dropped = finals.shift();
    if (dropped.words) finishSegment(dropped, dropped.words, dropped.language);
    if (ready && Date.now() - lagReported > 10000) {
      lagReported = Date.now();
      status('lagging', ['status_lagging']);
    }
  }
}

function concat(frames) {
  const out = new Float32Array(frames.length * FRAME);
  frames.forEach((f, i) => out.set(f, i * FRAME));
  return out;
}

function pump() {
  if (busy || !running) return;
  let job;
  if (finals.length) {
    const s = finals.shift();
    job = { segId: s.id, final: true, seg: s, audio: concat(s.frames) };
  } else if (seg && seg.speech >= MIN_SPEECH && seg.sinceProbe * 100 >= Math.max(PARTIAL_EVERY * 100, 2 * asrMs)) {
    seg.sinceProbe = 0;
    job = { segId: seg.id, final: false, seg, audio: concat(seg.frames) };
  } else {
    return;
  }
  busy = true;
  const id = ++jobSeq;
  jobs.set(id, job);
  const language = settings.source === 'auto' ? null : settings.source;
  worker.postMessage({ type: 'transcribe', id, audio: job.audio, language, prior: langScore }, [job.audio.buffer]);
}

function onWorker(m) {
  if (m.type === 'progress' && m.progress >= 100) downloaded = true;
  if (!ready && running) watchLoad();
  if (m.type === 'translated') {
    translations.get(m.id)?.(m.text);
    translations.delete(m.id);
  } else if (m.type === 'translation-progress') {
    status('loading', ['status_ff_translation_downloading', Math.round(m.progress)], { progress: m.progress });
  } else if (m.type === 'translation-ready') {
    status('running', ['status_ff_translation_ready']);
  } else if (m.type === 'translation-error') {
    status('warning', ['status_ff_translation_error', m.message]);
  } else if (m.type === 'progress') {
    const key = m.fromDisk ? 'status_model_loading_pct' : m.fromDisk === null ? 'status_model_downloading_unsaved_pct' : 'status_model_downloading_pct';
    status('loading', [key, Math.round(m.progress)], { progress: m.progress });
  } else if (m.type === 'ready') {
    clearTimeout(loadTimer);
    busy = false;
    ready = true;
    device = m.device;
    status('running', ['status_running', [`model_${m.model}`], [m.device === 'webgpu' ? 'device_gpu' : 'device_cpu']], { device: m.device });
    pump();
  } else if (m.type === 'error') {
    // Firefox: NetworkError, or "Error in input stream" when a download breaks off; Chrome: Failed to fetch, network error.
    stop([/network ?error|failed to fetch|input stream/i.test(m.message) ? 'status_model_offline' : 'status_model_failed', m.message], 'error');
  } else if (m.type === 'result') {
    busy = false;
    const job = jobs.get(m.id);
    jobs.delete(m.id);
    if (job && !m.error) handleResult(job, m);
    asrMs = m.ms ?? asrMs;
    send({ type: 'stats', asrMs: m.ms });
    pump();
  }
}

function clean(text, language, noSpeech, langConf) {
  if (noSpeech > NO_SPEECH || langConf < LANG_MIN) return '';
  // Whisper marks singing it hears under the stream; those are lyrics, not the talk.
  if (MUSIC.test(text)) return '';
  const t = text
    .replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|[♪♫]/g, ' ')
    .replace(/(\S+)(?:\s+\1){3,}/gi, '$1 $1 $1')
    .replace(FILLERS[language] ?? FILLERS.other, (_, pre, punct) => (/[.!?…]/.test(punct) ? punct.replace(/,/g, '') : ' '))
    .replace(/,+([.!?…])/g, '$1')
    .replace(/\s+([,.!?…])/g, '$1')
    .replace(/^[\s,.!?…]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!/\p{L}/u.test(t)) return '';
  if (HALLUCINATIONS.some((re) => re.test(t)) || INTERJECTIONS[language]?.test(t)) return '';
  if ((noSpeech > UNSURE || langConf < LANG_UNSURE) && t.split(' ').length <= 2) return '';
  return t;
}

function handleResult(job, m) {
  const text = clean(m.text, m.language, m.noSpeech, m.langConf);
  const words = text ? text.split(' ') : [];
  if (job.final) {
    if (words.length >= 3) {
      for (const l in langScore) langScore[l] *= 0.7;
      langScore[m.language] = (langScore[m.language] ?? 0) + 0.3;
    }
    finishSegment(job.seg, words, m.language);
  } else if (words.length && job.seg === seg) {
    // A partial that finishes after its segment closed may contain audio of the next segment.
    partial(job.seg, words, m.language);
  }
}

// A word cut in half at a segment boundary is heard by both segments ("input the" + "The whole").
function joinCarry(words) {
  const norm = (w) => w?.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
  const dup = carry.words.length && norm(carry.words.at(-1)) === norm(words[0]);
  return [...carry.words, ...words.slice(dup ? 1 : 0)];
}

// The pause before this segment was long enough to end the sentence left over from the last one.
function endCarryBefore(s) {
  if (s.gap < GAP_SENTENCE || !carry.words.length) return;
  emit(carry.words, carry.language);
  carry = { words: [], language: null };
}

// Words both of the last two partials agree on are stable; complete sentences inside them
// are shown right away instead of waiting for the pause that closes the segment.
function partial(s, words, language) {
  const prev = prevPartial?.segId === s.id ? prevPartial.words : [];
  prevPartial = { segId: s.id, words };
  s.words = words;
  s.language = language;
  endCarryBefore(s);
  let stable = 0;
  while (stable < words.length && stable < prev.length && words[stable] === prev[stable]) stable++;
  // One caption per sentence, so a line Whisper repeats ("We can go. We can go.") is caught by emit.
  for (let i = s.emitted; i < stable; i++) {
    if (!TERMINATOR.test(words[i])) continue;
    emit(joinCarry(words.slice(s.emitted, i + 1)), language);
    carry.words = [];
    s.lastEmitted = words[i];
    s.emitted = i + 1;
  }
  clearTimeout(flushTimer);
  live(joinCarry(words.slice(s.emitted)), language);
}

function finishSegment(s, words, language) {
  if (prevPartial?.segId === s.id) prevPartial = null;
  endCarryBefore(s);
  // Skip what partials already emitted; the final may word it slightly differently, so look
  // for the last emitted word near where it should be.
  let skip = s.emitted;
  if (s.emitted) {
    for (let j = Math.max(0, s.emitted - 3); j < Math.min(words.length, s.emitted + 3); j++) {
      if (words[j] === s.lastEmitted) skip = j + 1;
    }
  }
  const all = joinCarry(words.slice(skip));
  let start = 0;
  all.forEach((w, i) => {
    if (TERMINATOR.test(w)) {
      emit(all.slice(start, i + 1), language);
      start = i + 1;
    }
  });
  carry = { words: all.slice(start), language: language ?? carry.language };
  if (carry.words.length > MAX_CARRY) return flush();
  live(carry.words, carry.language);
  clearTimeout(flushTimer);
  if (carry.words.length) flushTimer = setTimeout(flush, FLUSH_MS);
}

function flush() {
  clearTimeout(flushTimer);
  if (carry.words.length) emit(carry.words, carry.language);
  carry = { words: [], language: null };
  live([], null);
}

async function emit(words, language) {
  const original = words.join(' ').trim();
  if (!original) return;
  // "Please. Please." or a sentence the final repeats: one caption is enough.
  if (original.toLowerCase() === lastSentence.text && Date.now() - lastSentence.t < 5000) return;
  lastSentence = { text: original.toLowerCase(), t: Date.now() };
  const id = ++sentenceSeq;
  send({ type: 'caption', id, original, translated: null, language, final: true });
  const translated = await translate(original, language);
  if (translated) send({ type: 'caption', id, original, translated, language, final: true });
}

// The sentence still being spoken. Translated only in instant mode, since translating a half
// sentence reorders words on every update (worst for verb-final languages like Turkish).
async function live(words, language) {
  const original = words.join(' ').trim();
  const version = ++liveVersion;
  send({ type: 'caption', id: 'live', live: true, original, translated: null, language });
  if (!settings.instant || !original) return;
  const translated = await translate(original, language);
  if (translated && version === liveVersion) {
    send({ type: 'caption', id: 'live', live: true, original, translated, language });
  }
}

// --- Translation (Chrome built-in, on-device) ---

const translators = new Map();
const reported = new Set();

function getTranslator(src) {
  if (!translators.has(src)) {
    translators.set(
      src,
      (async () => {
        if (!('Translator' in self)) {
          if (!reported.has('none')) status('warning', ['status_no_translator']);
          reported.add('none');
          return null;
        }
        const pair = { sourceLanguage: src, targetLanguage: settings.target };
        const avail = await Translator.availability(pair);
        if (avail === 'unavailable') return null;
        if (avail === 'downloadable') {
          // Download needs a user click, which only the popup can provide.
          translators.delete(src);
          if (!reported.has(src)) send({ type: 'need-pair', source: src });
          reported.add(src);
          return null;
        }
        return Translator.create(pair);
      })().catch(() => {
        translators.delete(src);
        return null;
      }),
    );
  }
  return translators.get(src);
}

async function translate(text, src) {
  if (src === settings.target) return text;
  if (!('Translator' in self)) {
    if (!settings.translationEnabled || !worker) return null;
    const id = ++translationSeq;
    return new Promise((resolve) => {
      translations.set(id, resolve);
      worker.postMessage({
        type: 'translate',
        id,
        text,
        source: src === 'zh-Hant' ? 'zh' : src,
        target: settings.target === 'zh-Hant' ? 'zh' : settings.target,
      });
    });
  }
  const t = await getTranslator(src);
  if (!t) return null;
  if (src === 'en') {
    for (const [re, to] of EN_GLOSSARY) text = text.replace(re, to);
    text = text.trim();
  }
  try {
    return await t.translate(text);
  } catch {
    return null;
  }
}
