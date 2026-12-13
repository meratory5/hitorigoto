/*
 * app.js — 画面。聞き取り（core.js の createSession）→ 最大 5000 文の入れ物（超えたら古いものから消す） → 訳（translate-worker.js か Chrome 内蔵）→ 見返す・書き出す。
 * 保存は端末の localStorage だけ（外には何も送らない。ただし音声認識そのものはブラウザが Apple / Google のサーバーに送ることがある）。
 */
import { LANGS, RingBuffer, createSession, toTxt, toSrt, toJson, fileName, clock, errorText, isIOS, prepareSource, tidyTranslation, googleUrl, parseGoogle, guessLang, explainPrompt, chatgptUrl, shortcutUrl, isJunkTranscript, downsample, collapseRepeats, asrMaxTokens } from "./core.js?v=10";
import { FakeSpeechRecognition } from "./demo.js?v=10";
import { openMic } from "./mic.js?v=10";

const KEY_BUF = "hitorigoto.buffer";
const KEY_SET = "hitorigoto.settings";
const MODEL_MB = 145;
const params = new URLSearchParams(location.search);
const DEMO = params.has("demo");

const $ = (sel) => document.querySelector(sel);
const ui = {
  status: $("#status"), toggle: $("#toggle"), langJa: $("#lang-ja"), langEn: $("#lang-en"),
  interim: $("#interim"), list: $("#list"), empty: $("#empty"), search: $("#search"),
  banner: $("#banner"), bannerText: $("#banner-text"), bannerBtn: $("#banner-btn"),
  count: $("#count"), jump: $("#jump"),
  menuBtn: $("#menu-btn"), menu: $("#menu"),
  tr: $("#set-translate"), listen: $("#set-listen"), gpu: $("#set-gpu"), engine: $("#set-engine"), engineRow: $("#engine-row"),
  modelInfo: $("#model-info"), dlModels: $("#dl-models"), clear: $("#clear"),
  exTxt: $("#ex-txt"), exSrt: $("#ex-srt"), exJson: $("#ex-json"), copyAll: $("#copy-all"),
  toast: $("#toast"),
};

/* ---------- 設定と保存 ---------- */

// listen（v8）: 聞き取り方。base / tiny = 端末の中の Whisper（既定 base）、safari = ブラウザの音声認識（v7 まで）
// v10: 既定は auto（iPhone は Whisper、Android・PC はブラウザの音声認識）。v9 までの設定（既定の base が残っている）も一度だけ auto に戻す
// v10（利用者の判断で iPhone も）: 既定はブラウザの音声認識（safari）。Whisper は ☰ で選べる
const defaults = { lang: "ja", translate: true, engine: "model", modelOk: {}, listen: "safari", gpu: true };
const settings = Object.assign({}, defaults, readJSON(KEY_SET));
const IOS = isIOS(navigator.userAgent, navigator.maxTouchPoints);
if (!settings.v10) { settings.listen = "safari"; settings.v10 = true; saveSettings(); }
function saveSettings() { try { localStorage.setItem(KEY_SET, JSON.stringify(settings)); } catch (e) { /* 容量・プライベート */ } }

function readJSON(k) { try { return JSON.parse(localStorage.getItem(k) || "null") || {}; } catch (e) { return {}; } }

// v6: 時間では消さない。最大 MAX_ENTRIES 文まで残し、超えたら古いものから消す（☰ の「全部消す」でも消せる）
const MAX_ENTRIES = 5000;
const buf = RingBuffer.fromJSON(readJSON(KEY_BUF), { windowMs: 0, maxEntries: MAX_ENTRIES });
let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 1500);
}
function saveNow() {
  clearTimeout(saveTimer);
  // 端末の保存容量（Safari はサイトごとに 5 MB ほど。推測）が足りなければ、古いものから 1 割ずつ消して入れ直す
  for (let i = 0; i < 6; i++) {
    try { localStorage.setItem(KEY_BUF, JSON.stringify(buf)); if (i) { toast("保存容量がいっぱいなので、古い文を消しました"); render(); } return; }
    catch (e) { if (!buf.entries.length || !buf.dropOldest(Math.max(1, Math.ceil(buf.entries.length / 10)))) break; }
  }
  toast("端末に保存できませんでした（容量が足りないかもしれません）");
}
document.addEventListener("visibilitychange", () => { if (document.hidden) saveNow(); });
window.addEventListener("pagehide", saveNow);

/* ---------- 訳 ---------- */

const chromeTranslatorAvailable = typeof self.Translator === "function";
let worker = null;
const modelState = { "ja-en": "none", "en-ja": "none", "asr-base": "none", "asr-tiny": "none" }; // none | loading | ready | error
const progress = {};
const waiting = new Map(); // id -> true（訳を待っている）
const chromeTranslators = {};

function dirOf(entry) { return entry.lang === "ja" ? "ja-en" : "en-ja"; }

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL("./translate-worker.js?v=10", import.meta.url), { type: "module" });
  worker.onmessage = (ev) => {
    const m = ev.data;
    if (m.type === "progress") { modelState[m.dir] = "loading"; progress[m.dir] = m; updateBanner(); }
    else if (m.type === "ready") {
      modelState[m.dir] = "ready";
      if (m.device) { asrDevice = m.device; if (m.note && m.device === "cpu") toast(m.note); }
      updateBanner();
      if (mic) setStatus(whisperText(), true);
    }
    else if (m.type === "result") {
      waiting.delete(m.id);
      const e = buf.get(m.id);
      buf.update(m.id, { tr: tidyTranslation(m.text, e && e.lang === "ja" ? "en" : "ja"), trError: null });
      updateItem(m.id); saveSoon();
    } else if (m.type === "asr-result") {
      onAsrResult(m);
    } else if (m.type === "error" && m.asr) {
      asrJobs.delete(m.id); showWhisperInterim();
      toast("文字にできませんでした: " + m.message);
      if (m.dir && modelState[m.dir] !== "ready") { modelState[m.dir] = "error"; updateBanner("聞き取りのモデルを読み込めませんでした: " + m.message); }
    } else if (m.type === "error") {
      if (m.id != null) { waiting.delete(m.id); buf.update(m.id, { trError: m.message }); updateItem(m.id); }
      else if (m.dir) { modelState[m.dir] = "error"; updateBanner((m.dir.startsWith("asr-") ? "聞き取り" : "訳") + "のモデルを読み込めませんでした: " + m.message); }
    }
  };
  worker.onerror = (e) => { updateBanner("訳の仕組みを起動できませんでした: " + (e.message || "不明")); };
  return worker;
}

async function translateEntry(e) {
  if (!settings.translate || !e || e.tr || waiting.has(e.id)) return;
  const dir = dirOf(e);
  if (settings.engine === "google") {
    waiting.set(e.id, true);
    updateItem(e.id);
    googleChain = googleChain.then(() => translateWithGoogle(e, dir));
    return;
  }
  if (settings.engine === "chrome" && chromeTranslatorAvailable) {
    waiting.set(e.id, true);
    try {
      if (!chromeTranslators[dir]) {
        const [s, t] = dir.split("-");
        chromeTranslators[dir] = self.Translator.create({ sourceLanguage: s, targetLanguage: t });
      }
      const tr = tidyTranslation(await (await chromeTranslators[dir]).translate(prepareSource(e.text, e.lang)), dir.split("-")[1]);
      buf.update(e.id, { tr, trError: null });
    } catch (err) {
      delete chromeTranslators[dir];
      buf.update(e.id, { trError: String(err && err.message || err) });
    }
    waiting.delete(e.id); updateItem(e.id); saveSoon();
    return;
  }
  if (!settings.modelOk[dir]) { updateBanner(); return; } // 落としてよいと言われるまで待つ
  waiting.set(e.id, true);
  updateItem(e.id);
  getWorker().postMessage({ type: "translate", id: e.id, dir, text: prepareSource(e.text, e.lang) });
}

// Google には 1 文ずつ順に、0.3 秒以上あけて送る（立て続けに送って断られないように）
let googleChain = Promise.resolve();
async function translateWithGoogle(e, dir) {
  let tl = dir.split("-")[1];
  const ask = async (target) => {
    // 元の言語は Google に見分けさせる（sl=auto。Speech Translator 拡張と同じ）
    const res = await fetch(googleUrl(prepareSource(e.text, e.lang), "auto", target), { credentials: "omit", referrerPolicy: "no-referrer" });
    if (res.status === 429) throw new Error("Google に断られました（送りすぎ）。しばらく待つか、訳し方を「端末の中のモデル」に");
    if (!res.ok) throw new Error("Google の返事が " + res.status);
    return parseGoogle(await res.json());
  };
  try {
    let out = await ask(tl);
    const src = out.src && out.src.slice(0, 2);
    if (src === tl) { tl = tl === "en" ? "ja" : "en"; out = await ask(tl); } // 訳す先と同じ言語だった: 向きを逆にして聞き直す
    const patch = { tr: tidyTranslation(out.text, tl), trError: null };
    if (src === "ja" || src === "en") patch.lang = src;
    buf.update(e.id, patch);
  } catch (err) {
    buf.update(e.id, { trError: String((err && err.message) || err) });
  }
  waiting.delete(e.id); updateItem(e.id); saveSoon();
  await new Promise((r) => setTimeout(r, 300));
}

function translatePending() { for (const e of buf.entries) if (!e.tr && !e.trError) translateEntry(e); }

function acceptModel(dirs) {
  for (const d of dirs) { settings.modelOk[d] = true; modelState[d] = modelState[d] === "ready" ? "ready" : "loading"; getWorker().postMessage({ type: "load", dir: d }); }
  saveSettings();
  updateBanner();
  translatePending();
}

/* ---------- 帯（モデル・エラーの知らせ） ---------- */

let bannerAction = null;
function updateBanner(errorMsg) {
  const dir = settings.lang === "ja" ? "ja-en" : "en-ja";
  let text = "", btn = "";
  bannerAction = null;
  const ad = asrDir();
  if (errorMsg) text = errorMsg;
  else if (useWhisper() && !settings.modelOk[ad]) {
    text = "聞き取りには、端末の中で動く聞き取りのモデル（Whisper " + (ad === "asr-tiny" ? "tiny、約 42" : "base、約 76") + " MB" + (settings.gpu !== false && navigator.gpu ? "。GPU が使えれば、GPU 用に " + (ad === "asr-tiny" ? "約 16〜33" : "約 41〜83") + " MB を追加" : "") + "）を一度だけ落とします。Wi-Fi のときがおすすめです。";
    btn = "落とす";
    bannerAction = () => acceptAsr(ad);
  } else if (useWhisper() && modelState[ad] === "loading") {
    const p = progress[ad];
    text = "聞き取りのモデルを落としています" + (p && p.total ? "… " + Math.round(p.loaded / 1e6) + " / " + Math.round(p.total / 1e6) + " MB" : "…") + "（初回だけ）";
  } else if (settings.translate && settings.engine === "model" && !settings.modelOk[dir]) {
    text = (dir === "ja-en" ? "日本語 → 英語" : "英語 → 日本語") + " に訳すには、訳のモデル（約 " + MODEL_MB + " MB）を一度だけ落とします。Wi-Fi のときがおすすめです。";
    btn = "落とす";
    bannerAction = () => acceptModel([dir]);
  } else if (modelState[dir] === "loading") {
    const p = progress[dir];
    text = "訳のモデルを落としています" + (p && p.total ? "… " + Math.round(p.loaded / 1e6) + " / " + Math.round(p.total / 1e6) + " MB" : "…") + "（初回だけ）";
  }
  ui.bannerText.textContent = text;
  ui.bannerBtn.textContent = btn;
  ui.bannerBtn.hidden = !btn;
  ui.banner.hidden = !text;
  updateModelInfo();
}
ui.bannerBtn.onclick = () => bannerAction && bannerAction();

function updateModelInfo() {
  const name = { none: "まだ", loading: "落としている途中", ready: "使える", error: "失敗" };
  const ok = (d) => settings.modelOk[d] ? name[modelState[d]] === "まだ" ? "落とし済み（次に使うとき読み込む）" : name[modelState[d]] : "まだ";
  ui.modelInfo.textContent = (useWhisper() ? "聞き取り: " + ok(asrDir()) + " ／ " : "") + "日→英: " + ok("ja-en") + " ／ 英→日: " + ok("en-ja");
}

/* ---------- 聞き取り ---------- */

const SR = DEMO ? FakeSpeechRecognition : (self.SpeechRecognition || self.webkitSpeechRecognition || null);
let session = null;
let wakeLock = null;



/*
 * v5: iPhone では「止める」で聞き取りを打ち切らず、一時停止にする（SOFT_STOP）。
 * iOS 27 では聞き取りを一度 stop()/abort() で打ち切ると、以後 Safari を終わらせるまで聞こえなくなる
 * （WebKit bug 321436 の報告。利用者も 2026-12-13 に、押し直し・言語の切り替えの後に聞こえなくなったと報告）。
 * 一時停止中も聞き取りは動いたまま（マイクは開いたまま）で、届いた文は捨てる。もう一度押すとすぐ再開する（マイクの許可も聞かれない）。
 * ?softstop で PC でも試せる。
 */
// v7: 利用者の判断で一時停止はやめた（画面を離れて戻ると、結局聞こえなくなるため）。?softstop のときだけ残す
// v10: 利用者の判断で、iPhone ではまた一時停止にする（「録音をボタン押してもやめないという作り」）。
// 打ち切ると以後聞こえなくなる不具合（WebKit bug 321436）を避けるため。止めた直後 2 秒に届いた文は残す（押す前に言い終わっていた文）
const SOFT_STOP = IOS || new URLSearchParams(location.search).has("softstop");
const PAUSE_GRACE_MS = 2000;
let paused = false, pausedAt = 0;
const discarding = () => paused && Date.now() - pausedAt > PAUSE_GRACE_MS;
let note = ""; // 状態の行に添える注意

function listeningText(info) {
  return "聞いています（" + LANGS[settings.lang].label + "）" + (info && info.restarts ? " ・つなぎ直し " + info.restarts + " 回" : "") + (info && info.watchdogRestarts ? "（固まって作り直し " + info.watchdogRestarts + "）" : "") + (info && info.forcedStops ? "（長すぎて区切り " + info.forcedStops + "）" : "") + note;
}
const PAUSED_TEXT = "止めています（iPhone ではマイクは開いたまま。押すとすぐ再開）";

function startListening() {
  paused = false;
  let mine = null;
  mine = session = createSession({
    SR,
    lang: LANGS[settings.lang].code,
    // v4: iPhone でも流しっぱなし（continuous）にする。v3 までは 1 文ごとに終わらせてつなぎ直していたが、
    // 利用者は「録音は垂れ流し、文を言うたびに順々に解析」を望んだ。ボタンを押した 1 回の聞き取りをできるだけ長く続ける。
    // iPhone がそれでも終わらせたときだけ、つなぎ直す（そのとき 2 回目から聞こえなくなるおそれがある。README）。
    continuous: true,
    // iPhone では途中で打ち切らない（打ち切ると以後聞こえなくなるという報告）
    watchdogMs: IOS ? 0 : undefined,
    maxInterimChars: IOS ? 0 : undefined,
    clock: () => Date.now(),
    onFinal: (c) => {
      if (discarding()) return;
      // 文の文字で言語を見分ける（日本語の設定のまま英語を話し、英字で聞き取られたら英語の文として扱う）
      const e = buf.add({ start: c.start, end: c.end, lang: guessLang(c.text, settings.lang), text: c.text });
      if (e) { appendItem(e); translateEntry(e); saveSoon(); }
    },
    onInterim: (t) => { if (discarding()) t = ""; ui.interim.textContent = t; ui.interim.classList.toggle("on", !!t); },
    onState: (s, info) => {
      if (mine && session !== mine) return; // 作り直した後に、古い聞き取りの知らせが遅れて来ても無視する
      if (s === "listening") { if (paused) setStatus(PAUSED_TEXT, false, false, true); else setStatus(listeningText(info), true); }
      else if (s === "stopped") { setStatus("止めています", false); releaseWake(); }
      else if (s === "error") { setStatus(errorText(info), false, true); releaseWake(); }
    },
  });
  session.start();
  holdWake();
}

function stopListening() {
  if (SOFT_STOP && session && session.running) {
    paused = true; pausedAt = Date.now();
    ui.interim.textContent = ""; ui.interim.classList.remove("on");
    setStatus(PAUSED_TEXT, false, false, true);
    releaseWake();
    return;
  }
  if (session) session.stop(); session = null; setStatus("止めています", false); releaseWake();
}
function resumeListening() {
  paused = false;
  setStatus(listeningText(session && { restarts: session.restarts, watchdogRestarts: session.watchdogRestarts, forcedStops: session.forcedStops }), true);
  holdWake();
}

function setStatus(text, listening, isError, keepSession) {
  ui.status.textContent = text;
  ui.status.classList.toggle("error", !!isError);
  ui.toggle.classList.toggle("on", !!listening);
  ui.toggle.setAttribute("aria-pressed", listening ? "true" : "false");
  ui.toggle.querySelector(".label").textContent = listening ? "止める" : "聞き始める";
  if (!listening && !keepSession) session = null;
}

ui.toggle.onclick = () => {
  if (mic || micOpening) { stopWhisper(); return; }
  if (useWhisper() && !(session && session.running)) { startWhisper(); return; }
  if (session && session.running && !paused) stopListening();
  else if (session && session.running && paused) resumeListening();
  else {
    if (!SR) { setStatus(errorText("no-sr"), false, true); return; }
    note = "";
    startListening();
  }
};

/* ---------- v8: 端末の中の Whisper で聞き取る ---------- */
// Safari の音声認識をやめる理由: iOS 27 で押し直し・画面から戻るたびに聞こえなくなる（README「v7 を iPhone で試した結果…」）

function useWhisper() {
  if (params.has("wavtest")) return true;
  if (DEMO) return false;
  return settings.listen === "base" || settings.listen === "tiny";
}
function asrDir() { return settings.listen === "tiny" ? "asr-tiny" : "asr-base"; }
let mic = null, micOpening = false, micT0 = 0, micSpeaking = false, asrSeq = 0;
const asrJobs = new Map(); // id -> { start, end, lang }  文字にしてもらっている区間

function acceptAsr(dir) {
  settings.modelOk[dir] = true; saveSettings();
  modelState[dir] = modelState[dir] === "ready" ? "ready" : "loading";
  getWorker().postMessage({ type: "load", dir, gpu: settings.gpu !== false });
  updateBanner();
}

let asrDevice = "", lastAsrMs = 0;
function whisperText() {
  const dev = asrDevice === "gpu" ? "GPU" : asrDevice === "cpu" ? "CPU" : "";
  return "聞いています（" + LANGS[settings.lang].label + "・Whisper" + (dev ? "・" + dev : "") + "）" + (lastAsrMs ? " ・直近の文は " + (lastAsrMs / 1000).toFixed(1) + " 秒で文字に" : "");
}
function showWhisperInterim() {
  const n = asrJobs.size;
  const t = micSpeaking ? "（話しています…）" + (n ? " 文字にしています: 残り " + n : "") : n ? "文字にしています… 残り " + n : "";
  ui.interim.textContent = t; ui.interim.classList.toggle("on", !!t);
}

async function loadWav(url) {
  // ?wavtest=xxx.wav: マイクの代わりに WAV（16 bit）を流す（PC で試す用）
  const b = new DataView(await (await fetch(url)).arrayBuffer());
  let o = 12, rate = 16000, ch = 1;
  while (o < b.byteLength) {
    const id = String.fromCharCode(b.getUint8(o), b.getUint8(o + 1), b.getUint8(o + 2), b.getUint8(o + 3)), len = b.getUint32(o + 4, true);
    if (id === "fmt ") { ch = b.getUint16(o + 10, true); rate = b.getUint32(o + 12, true); }
    if (id === "data") {
      const n = Math.floor(len / 2 / ch), f = new Float32Array(n);
      for (let i = 0; i < n; i++) f[i] = b.getInt16(o + 8 + i * 2 * ch, true) / 32768;
      return downsample(f, rate, 16000);
    }
    o += 8 + len;
  }
  throw new Error("WAV を読めませんでした");
}

async function startWhisper() {
  const dir = asrDir();
  if (!settings.modelOk[dir]) { updateBanner(); setStatus("先に、上の帯の「落とす」で聞き取りのモデルを落としてください", false, true); return; }
  if (modelState[dir] === "none") acceptAsr(dir); // 落とし済み: 読み込みを始めておく
  micOpening = true;
  setStatus("マイクを開いています…", true);
  try {
    const source = params.has("wavtest") ? await loadWav(params.get("wavtest")) : null;
    micT0 = Date.now();
    const m = await openMic({
      source,
      onSegment: (seg) => {
        const id = ++asrSeq;
        const job = { start: micT0 + seg.startMs, end: micT0 + seg.endMs, lang: settings.lang, audio: seg.audio, retried: false };
        asrJobs.set(id, job);
        sendAsr(id, job);
        showWhisperInterim();
      },
      onSpeaking: (on) => { micSpeaking = on; showWhisperInterim(); },
      onEnded: (reason) => {
        mic = null; micSpeaking = false; releaseWake(); showWhisperInterim();
        if (reason === "track-ended") setStatus("マイクが止められました（ほかのアプリに切り替えたときなど）。押すと聞き始めます", false);
        else if (reason === "end") setStatus("試しの音を流し終えました", false);
        else setStatus("止めています", false);
      },
    });
    micOpening = false;
    mic = m;
    setStatus(whisperText(), true);
    holdWake();
  } catch (e) {
    micOpening = false; mic = null;
    const name = e && e.name;
    setStatus(name === "NotAllowedError" ? errorText("not-allowed") : name === "NotFoundError" ? "マイクが見つかりません" : "マイクを開けませんでした: " + ((e && e.message) || e), false, true);
  }
}

// 止める: マイクはすぐ閉じる。話している途中の区間・文字にしている途中・訳待ちは最後までこなす
function stopWhisper() {
  micOpening = false;
  if (mic) mic.stop();
  mic = null;
}

function sendAsr(id, job) {
  // 音は送ったらこちらには残さない（繰り返しのやり直し用に、1 回だけ写しを持つ）
  const audio = job.retried ? job.audio : job.audio.slice();
  getWorker().postMessage({ type: "asr", id, dir: asrDir(), audio, language: job.lang === "ja" ? "japanese" : "english", maxTokens: asrMaxTokens(audio.length / 16000) }, [audio.buffer]);
}

function onAsrResult(m) {
  const job = asrJobs.get(m.id);
  if (!job) return;
  const c = collapseRepeats(m.text);
  if (c.repeated && !job.retried) {
    // 同じ言い回しの繰り返し = 言語の設定と違う言葉だった見込み。もう片方の言語で聞き直す
    job.retried = true; job.lang = LANGS[job.lang].other;
    sendAsr(m.id, job);
    return;
  }
  asrJobs.delete(m.id);
  job.audio = null;
  lastAsrMs = m.ms || 0;
  if (mic) setStatus(whisperText(), true);
  showWhisperInterim();
  if (isJunkTranscript(c.text)) return;
  const text = c.text.trim();
  const e = buf.add({ start: job.start, end: job.end, lang: guessLang(text, job.lang), text });
  if (e) { appendItem(e); translateEntry(e); saveSoon(); }
}

function setLang(l) {
  if (settings.lang === l) return;
  settings.lang = l; saveSettings();
  ui.langJa.classList.toggle("sel", l === "ja"); ui.langEn.classList.toggle("sel", l === "en");
  ui.langJa.setAttribute("aria-pressed", l === "ja"); ui.langEn.setAttribute("aria-pressed", l === "en");
  updateBanner();
  if (mic) { setStatus(whisperText(), true); return; } // Whisper は次の区切りから新しい言語で聞く（作り直し不要）
  if (session && session.running) {
    // 聞き取りの言語は途中で変えられないので、作り直すしかない（= 打ち切り）。iPhone ではこの後聞こえなくなることがある
    const wasPaused = paused;
    if (SOFT_STOP) note = " ・言語を切り替えた。文字が出ないときは Safari を一度終わらせて開き直す";
    session.stop();
    setTimeout(() => { startListening(); if (wasPaused) stopListening(); }, 400);
  }
}
ui.langJa.onclick = () => setLang("ja");
ui.langEn.onclick = () => setLang("en");

// 画面が消えると聞き取りも止まるので、聞いている間は画面を点けたままにする（対応していれば）
async function holdWake() {
  try { if (navigator.wakeLock && !wakeLock) { wakeLock = await navigator.wakeLock.request("screen"); wakeLock.addEventListener("release", () => { wakeLock = null; }); } } catch (e) { /* 対応なし・拒否 */ }
}
function releaseWake() { try { wakeLock && wakeLock.release(); } catch (e) { /* ignore */ } wakeLock = null; }
// v7: iPhone は画面を離れると聞き取りを終わらせる。戻ったときに勝手につなぎ直しても聞こえないこと（iOS 27 の不具合）が多いので、
// 離れたら自分で止め（言いかけの文は残す）、戻ったら知らせる
let leftWhileListening = false;
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    // v10: iPhone でも自分では打ち切らない（iPhone が勝手に終わらせたら、聞き取りがつなぎ直す。その後聞こえないことはある）
    if (IOS && session && session.running && !paused) leftWhileListening = true;
    if (IOS && mic) { leftWhileListening = true; stopWhisper(); }
    return;
  }
  if (session && session.running) holdWake();
  if (leftWhileListening) {
    leftWhileListening = false;
    if (session && session.running) {
      note = " ・画面から戻った。文字が出ないときは Safari を一度終わらせて開き直すか、1〜2 分待つ";
      setStatus(listeningText({ restarts: session.restarts }), true);
      return;
    }
    setStatus("画面を離れたので止めました。押すと聞き始めます（文字が出ないときは Safari を一度終わらせて開き直すか、1〜2 分待ってから押す）", false);
  }
});

/* ---------- 一覧 ---------- */

let stick = true; // 一番下を見ているあいだは、新しい文が来たら下へ送る
ui.list.addEventListener("scroll", () => {
  stick = ui.list.scrollHeight - ui.list.scrollTop - ui.list.clientHeight < 40;
  ui.jump.hidden = stick;
});
ui.jump.onclick = () => { ui.list.scrollTop = ui.list.scrollHeight; };

function itemHTML(e) {
  const tr = e.tr ? esc(e.tr)
    : e.trError ? '<span class="err">訳せませんでした（押して「もう一度訳す」）: ' + esc(e.trError) + '</span>'
    : waiting.has(e.id) ? '<span class="wait">訳しています…</span>'
    : settings.translate ? '<span class="wait">訳を待っています</span>' : "";
  return '<div class="meta"><time>' + clock(e.start) + '</time><span class="tag">' + (e.lang === "ja" ? "日" : "英") + '</span></div>' +
    '<div class="src" lang="' + e.lang + '">' + esc(e.text) + '</div>' +
    (tr ? '<div class="tr" lang="' + (e.lang === "ja" ? "en" : "ja") + '">' + tr + '</div>' : "");
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function matches(e) {
  const q = ui.search.value.trim().toLowerCase();
  return !q || e.text.toLowerCase().includes(q) || String(e.tr || "").toLowerCase().includes(q);
}

function makeItem(e) {
  const li = document.createElement("li");
  li.dataset.id = e.id;
  li.innerHTML = itemHTML(e);
  return li;
}

function appendItem(e) {
  buf.prune();
  if (!matches(e)) { updateCount(); return; }
  // 捨てられた古いものを一覧からも消す
  const keep = new Set(buf.entries.map((x) => x.id));
  for (const li of [...ui.list.children]) if (!keep.has(+li.dataset.id)) li.remove();
  ui.list.appendChild(makeItem(e));
  updateCount();
  if (stick) ui.list.scrollTop = ui.list.scrollHeight;
}

function updateItem(id) {
  const li = ui.list.querySelector('li[data-id="' + id + '"]');
  const e = buf.get(id);
  if (li && e) { const bar = li.querySelector(".acts"); li.innerHTML = itemHTML(e); if (bar) li.appendChild(bar); if (stick) ui.list.scrollTop = ui.list.scrollHeight; }
}

function render() {
  const frag = document.createDocumentFragment();
  for (const e of buf.entries) if (matches(e)) frag.appendChild(makeItem(e));
  ui.list.replaceChildren(frag);
  updateCount();
  if (stick) ui.list.scrollTop = ui.list.scrollHeight;
}

function updateCount() {
  const n = buf.entries.length;
  ui.empty.hidden = n > 0;
  const first = buf.entries[0];
  const since = first && (new Date(first.start).toDateString() === new Date().toDateString() ? clock(first.start).slice(0, 5) : (new Date(first.start).getMonth() + 1) + "/" + new Date(first.start).getDate() + " " + clock(first.start).slice(0, 5));
  ui.count.textContent = n ? n + " 文（" + since + " から）・最大 " + MAX_ENTRIES + " 文、超えたら古いものから消します" : "最大 " + MAX_ENTRIES + " 文まで残します";
}

ui.search.addEventListener("input", render);

// 文を押す: 訳せなかったものはもう一度、そうでなければ文と訳をコピー
ui.list.addEventListener("click", async (ev) => {
  const li = ev.target.closest("li");
  if (!li) return;
  const e = buf.get(+li.dataset.id);
  if (!e) return;
  const act = ev.target.closest("[data-act]");
  if (act) {
    ev.stopPropagation();
    const kind = act.dataset.act, prompt = explainPrompt(e);
    if (kind === "gpt") location.href = chatgptUrl(prompt);
    else if (kind === "sc") location.href = shortcutUrl(SHORTCUT_NAME, prompt);
    else if (kind === "copy") await copy(e.text + (e.tr ? "\n" + e.tr : ""));
    else if (kind === "retry") { buf.update(e.id, { trError: null }); translateEntry(e); updateItem(e.id); }
    return;
  }
  // 文を押すと、その下に「解説してもらう」などのボタンを出す（もう一度押すと閉じる）
  const open = li.querySelector(".acts");
  for (const x of ui.list.querySelectorAll(".acts")) x.remove();
  if (open) return;
  const bar = document.createElement("div");
  bar.className = "acts";
  bar.innerHTML = '<button data-act="gpt">ChatGPT で解説</button><button data-act="sc">端末の AI で解説</button><button data-act="copy">コピー</button>' +
    (e.trError ? '<button data-act="retry">もう一度訳す</button>' : "");
  li.appendChild(bar);
  if (li === ui.list.lastElementChild && stick) ui.list.scrollTop = ui.list.scrollHeight;
});

// 「端末の AI で解説」で動かすショートカットの名前。利用者が iPhone のショートカットアプリで同じ名前で作る（README）
const SHORTCUT_NAME = "ひとりごと解説";

/* ---------- 書き出し ---------- */

async function share(text, ext, mime) {
  const name = fileName(Date.now(), ext);
  const blob = new Blob([text], { type: mime + ";charset=utf-8" });
  // iPhone は共有シート（「ファイルに保存」など）が使いやすい。だめならふつうのダウンロード
  try {
    const file = new File([blob], name, { type: mime });
    if (isIOS(navigator.userAgent, navigator.maxTouchPoints) && navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: name });
      return;
    }
  } catch (e) { if (e && e.name === "AbortError") return; }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

function exportable() { buf.prune(); return buf.entries; }
function guardEmpty() { if (!buf.entries.length) { toast("書き出す文がありません"); return true; } return false; }
ui.exTxt.onclick = () => { if (!guardEmpty()) share(toTxt(exportable()), "txt", "text/plain"); };
ui.exSrt.onclick = () => { if (!guardEmpty()) share(toSrt(exportable()), "srt", "application/x-subrip"); };
ui.exJson.onclick = () => { if (!guardEmpty()) share(toJson(exportable()), "json", "application/json"); };
ui.copyAll.onclick = () => { if (!guardEmpty()) copy(toTxt(exportable())); };

async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast("コピーしました"); }
  catch (e) { toast("コピーできませんでした"); }
}

/* ---------- メニュー ---------- */

ui.menuBtn.onclick = () => { ui.menu.hidden = !ui.menu.hidden; ui.menuBtn.setAttribute("aria-expanded", String(!ui.menu.hidden)); };
ui.tr.checked = settings.translate;
ui.tr.onchange = () => { settings.translate = ui.tr.checked; saveSettings(); updateBanner(); render(); translatePending(); };
if (!chromeTranslatorAvailable) {
  ui.engine.querySelector('option[value="chrome"]').remove();
  if (settings.engine === "chrome") settings.engine = "model";
}
ui.gpu.checked = settings.gpu !== false;
ui.gpu.onchange = () => { settings.gpu = ui.gpu.checked; saveSettings(); toast("ページを開き直すと切り替わります"); };
ui.listen.value = settings.listen;
ui.listen.onchange = () => {
  if (mic) stopWhisper();
  if (session && session.running) stopListening();
  settings.listen = ui.listen.value; saveSettings(); updateBanner();
};
ui.engine.value = settings.engine;
ui.engine.onchange = () => { settings.engine = ui.engine.value; saveSettings(); updateBanner(); translatePending(); };
ui.dlModels.onclick = () => acceptModel(["ja-en", "en-ja"]);
ui.clear.onclick = () => {
  if (!buf.entries.length) return;
  if (!confirm("残っている " + buf.entries.length + " 文をすべて消します。元に戻せません。")) return;
  buf.clear(); saveNow(); render();
};

/* ---------- 小物 ---------- */

let toastTimer = null;
function toast(t) {
  ui.toast.textContent = t; ui.toast.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { ui.toast.hidden = true; }, 2200);
}

/* ---------- 起動 ---------- */

ui.langJa.classList.toggle("sel", settings.lang === "ja"); ui.langEn.classList.toggle("sel", settings.lang === "en");
ui.langJa.setAttribute("aria-pressed", settings.lang === "ja"); ui.langEn.setAttribute("aria-pressed", settings.lang === "en");
render();
updateBanner();
if (!SR) setStatus(errorText("no-sr"), false, true);
else setStatus(DEMO ? "お試し（?demo）: マイクを使わず、決まった文が流れます" : "止めています", false);
// 落とし済みのモデルは先に読み込んでおく（2 回目からは Cache Storage から読むので速い）
for (const d of ["ja-en", "en-ja"]) if (settings.translate && settings.engine === "model" && settings.modelOk[d] && d === (settings.lang === "ja" ? "ja-en" : "en-ja")) acceptModel([d]);
translatePending();

if ("serviceWorker" in navigator && !DEMO && !params.has("nosw") && (location.protocol === "https:" || location.hostname === "localhost")) navigator.serviceWorker.register("./sw.js").catch(() => {});

// テスト用の出入り口
self.__hitorigoto = { buf, settings };
