/*
 * core.js — ブラウザが無くても試せる部分（node --test test/core.test.mjs）。
 *   - RingBuffer: 直近 N 分の文を残す入れ物（古いものから捨てる）
 *   - Assembler: 音声認識の結果イベント → 確定した文（時刻つき）と途中の文
 *   - createSession: 音声認識を止めるまでつなぎ直す
 *   - toTxt / toSrt / toJson / fileName: 書き出し
 *   - errorText: エラーを日本語に
 * ブラウザに触る物（SpeechRecognition のクラス・時計・タイマー）はすべて外から渡す。
 * 参考: P:\project\chrome-extention\...\lib\live.js と lib\export.js（書き換えずに移して作り直した）
 */

export const LANGS = {
  ja: { code: "ja-JP", label: "日本語", other: "en" },
  en: { code: "en-US", label: "English", other: "ja" },
};

const clean = (t) => String(t == null ? "" : t).replace(/\s+/g, " ").trim();

/* ---------- 直近 N 分の入れ物 ---------- */

/**
 * entry: { id, start(ms epoch), end(ms epoch), lang:"ja"|"en", text, tr?, trError? }
 * windowMs より古い（end が now - windowMs より前の）ものは prune で捨てる。
 * maxEntries は保険（認識が暴走しても端末の保存領域を食い尽くさない）。
 */
export class RingBuffer {
  constructor({ windowMs = 60 * 60 * 1000, maxEntries = 5000, entries = [], now = () => Date.now() } = {}) {
    this.windowMs = windowMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = (entries || []).filter(validEntry).sort((a, b) => a.start - b.start);
    this.nextId = this.entries.reduce((m, e) => Math.max(m, e.id + 1), 1);
    this.prune();
  }
  add(e) {
    const entry = { id: this.nextId++, start: e.start, end: Math.max(e.end, e.start), lang: e.lang, text: clean(e.text) };
    if (!entry.text) return null;
    this.entries.push(entry);
    if (this.entries.length > 1 && this.entries[this.entries.length - 2].start > entry.start) this.entries.sort((a, b) => a.start - b.start);
    this.prune();
    return this.entries.includes(entry) ? entry : null;
  }
  get(id) { return this.entries.find((e) => e.id === id) || null; }
  update(id, patch) {
    const e = this.get(id);
    if (e) Object.assign(e, patch);
    return e;
  }
  /** 捨てた件数を返す */
  prune() {
    const before = this.entries.length;
    // windowMs が 0 なら時間では捨てない（v6 の既定。件数の上限だけで古いものから消す）
    if (this.windowMs) { const cut = this.now() - this.windowMs; this.entries = this.entries.filter((e) => e.end >= cut); }
    if (this.entries.length > this.maxEntries) this.entries = this.entries.slice(this.entries.length - this.maxEntries);
    return before - this.entries.length;
  }
  setWindow(ms) { this.windowMs = ms; return this.prune(); }
  /** 古いものから n 件捨てる（端末の保存容量が足りないとき用）。捨てた件数を返す */
  dropOldest(n) { const k = Math.min(Math.max(0, n | 0), this.entries.length); this.entries = this.entries.slice(k); return k; }
  clear() { this.entries = []; }
  toJSON() { return { v: 1, windowMs: this.windowMs, entries: this.entries }; }
  static fromJSON(obj, opts = {}) {
    const o = obj && typeof obj === "object" ? obj : {};
    const windowMs = opts.windowMs !== undefined ? opts.windowMs : (o.windowMs !== undefined ? o.windowMs : 60 * 60 * 1000);
    return new RingBuffer({ ...opts, windowMs, entries: Array.isArray(o.entries) ? o.entries : [] });
  }
}

function validEntry(e) {
  return e && Number.isFinite(e.id) && Number.isFinite(e.start) && Number.isFinite(e.end) && clean(e.text) && (e.lang === "ja" || e.lang === "en");
}

/* ---------- 認識結果 → 文 ---------- */

const LEAD_MS = 600; // 結果は話し始めより少し遅れて届く

/**
 * SpeechRecognition の result イベントを、確定した文（時刻つき）と途中の文に分ける。
 * clock() は今の時刻（ms）。同じ認識の中で同じ番号の結果を二度出さない。
 * iOS の Safari は、確定した結果をもう一度送ってくることがあると報告がある（推測・未確認）ので、
 * 直前に出した文と同じ文が少しの間に来たら捨てる（dedupeMs）。
 */
export class Assembler {
  constructor(clock, { dedupeMs = 4000 } = {}) {
    this.clock = clock;
    this.dedupeMs = dedupeMs;
    this.last = null; // {text, at}  つなぎ直しをまたいで覚えておく
    this.reset();
  }
  reset() { this.firstSeen = new Map(); this.done = new Set(); this.pending = null; this.prevFinal = ""; }
  /** 確定した文を 1 つ出す（直前と同じ文がすぐ来たら null） */
  emit(text, firstSeen, end) {
    if (this.last && this.last.text === text && end - this.last.at < this.dedupeMs) return null;
    this.last = { text, at: end };
    const start = Math.min(firstSeen - LEAD_MS, end - 300);
    return { start, end: Math.max(end, start + 500), text };
  }
  handle(ev) {
    const finals = [], interim = [];
    const results = (ev && ev.results) || [];
    let pendingStart = null;
    for (let i = (ev && ev.resultIndex) || 0; i < results.length; i++) {
      const r = results[i];
      const text = clean(r && r[0] && r[0].transcript);
      if (!this.firstSeen.has(i)) this.firstSeen.set(i, this.clock());
      if (r && r.isFinal) {
        if (this.done.has(i) || !text) continue;
        this.done.add(i);
        // Android の Chrome は、続けて聞く（continuous）と、前の確定文を頭に含めた文をもう一度確定させることがある
        // という報告がある（未確認）。同じ聞き取りの中で、直前の確定文で始まる文は、増えた所だけを出す
        let out = text;
        if (this.prevFinal && text.startsWith(this.prevFinal)) out = clean(text.slice(this.prevFinal.length));
        this.prevFinal = text;
        if (!out) continue;
        const c = this.emit(out, this.firstSeen.get(i), this.clock());
        if (c) finals.push(c);
      } else if (text) {
        interim.push(text);
        if (pendingStart == null) pendingStart = this.firstSeen.get(i);
      }
    }
    const joined = interim.join(" ");
    this.pending = joined ? { text: joined, start: pendingStart } : null;
    return { finals, interim: joined };
  }
  /**
   * 確定しないまま終わった途中の文を、確定した文として出す。
   * iPhone の Safari は isFinal を付けないまま認識を終えることがあるという報告がある（未確認）ので、
   * 認識が終わるたびに呼ぶ。途中の文が長すぎて止めたときも、これで拾う。
   */
  flush() {
    const p = this.pending;
    this.pending = null;
    if (!p || !p.text) return null;
    return this.emit(p.text, p.start, this.clock());
  }
}

/* ---------- 止めるまでつなぎ直す ---------- */

// これが来たら、つなぎ直しても無駄なので止める
export const FATAL = ["not-allowed", "service-not-allowed", "language-not-supported", "audio-capture", "bad-grammar"];

// エラーのあと、つなぎ直すまで待つ時間（Speech Translator 拡張と同じ値。2026-12-13 にソースを読んだ）
export const ERROR_DELAY = { "no-speech": 500, aborted: 500, network: 2000 };

/**
 * 1 回の「聞き取り」。ブラウザは無音や時間で認識を勝手に終えるので、stop() まで新しい認識を始め直す。
 * o: { SR, lang("ja-JP"), continuous(true), clock, onFinal(cue), onInterim(text), onState(state, info),
 *      setTimer(fn, ms) → id, clearTimer(id), restartDelay(250), watchdogMs(15000), maxInterimChars(265) }
 * state: "listening" | "stopped" | "error"
 * - 立て続けに終わる（結果が無いまま 1.5 秒以内に終わるのが 5 回続く）ときは、間を空けていく（最大 5 秒）
 * - エラーのあとは ERROR_DELAY だけ待つ。"network" は 3 回まではつなぎ直し、4 回続くと止める
 * - 見張り: 始めてから（または最後の結果から）watchdogMs のあいだ結果も終わりも来なければ、固まったとみなして
 *   abort → 2 秒待つ → 作り直す（Speech Translator 拡張のやり方）
 * - 途中の文が maxInterimChars を超えたら stop() して確定させる（話し続けても訳が付かない、を防ぐ）
 * - 認識が終わったとき、確定しないまま残った途中の文は、確定した文として出す（Assembler.flush）
 */
export function createSession(o) {
  const setTimer = o.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = o.clearTimer || ((id) => clearTimeout(id));
  const watchdogMs = o.watchdogMs == null ? 15000 : o.watchdogMs;
  const maxInterim = o.maxInterimChars == null ? 265 : o.maxInterimChars;
  const asm = new Assembler(o.clock);
  let rec = null, running = false, restarts = 0, quickEnds = 0, networkErrors = 0, startedAt = 0, gotResult = false, lastError = null;
  let watchdog = null, forcedStops = 0, watchdogRestarts = 0;
  const state = (s, info) => { if (o.onState) o.onState(s, info); };
  const info = () => ({ restarts, watchdogRestarts, forcedStops });
  const emit = (c) => { if (c && o.onFinal) o.onFinal(c); };

  function delay() {
    const base = o.restartDelay == null ? 250 : o.restartDelay;
    const backoff = quickEnds < 5 ? base : Math.min(5000, base * Math.pow(2, quickEnds - 4));
    return Math.max(backoff, ERROR_DELAY[lastError] || 0);
  }

  function arm() {
    if (watchdog != null) clearTimer(watchdog);
    watchdog = null;
    if (!watchdogMs) return;
    const mine = rec;
    watchdog = setTimer(() => {
      watchdog = null;
      if (!running || rec !== mine) return;
      // 固まった: 古い認識の知らせを切ってから止め、少し待って作り直す
      mine.onresult = mine.onerror = mine.onend = null;
      try { mine.abort ? mine.abort() : mine.stop(); } catch (e) { /* ignore */ }
      emit(asm.flush());
      if (o.onInterim) o.onInterim("");
      watchdogRestarts++; restarts++;
      setTimer(() => { if (running) begin(); }, 2000);
    }, watchdogMs);
  }

  function begin() {
    rec = new o.SR();
    rec.lang = o.lang || "ja-JP";
    rec.continuous = o.continuous !== false;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    asm.reset();
    startedAt = o.clock();
    gotResult = false;
    lastError = null;
    const mine = rec;
    let stopping = false;
    rec.onresult = (ev) => {
      gotResult = true;
      networkErrors = 0;
      arm();
      const r = asm.handle(ev);
      for (const c of r.finals) emit(c);
      if (o.onInterim) o.onInterim(r.interim);
      if (maxInterim && r.interim.length > maxInterim && !stopping) {
        stopping = true;
        forcedStops++;
        try { mine.stop(); } catch (e) { /* ignore */ }
      }
    };
    rec.onerror = (ev) => {
      const err = (ev && ev.error) || "error";
      lastError = err;
      if (FATAL.includes(err)) { running = false; state("error", err); return; }
      if (err === "network" && ++networkErrors >= 4) { running = false; state("error", err); }
      // "no-speech" "aborted" などは onend でつなぎ直す
    };
    rec.onend = () => {
      mine.onend = null; // 片付いた印（stop() の待ちが二度出さないように）
      if (watchdog != null) { clearTimer(watchdog); watchdog = null; }
      emit(asm.flush());
      if (o.onInterim) o.onInterim("");
      if (!running) {
        if (!FATAL.includes(lastError) && !(lastError === "network" && networkErrors >= 4)) state("stopped");
        return;
      }
      const quick = !gotResult && o.clock() - startedAt < 1500;
      quickEnds = quick ? quickEnds + 1 : 0;
      restarts++;
      setTimer(() => {
        if (!running) return;
        // beforeRestart: iPhone では、つなぎ直す前に短く声を出して音の通り道を戻す（app.js の iosCue）
        if (o.beforeRestart) o.beforeRestart(() => { if (running) begin(); });
        else begin();
      }, delay());
    };
    try {
      rec.start();
      arm();
      state("listening", info());
    } catch (e) {
      running = false;
      state("error", (e && e.name) || String(e));
    }
  }

  return {
    start() {
      if (running) return;
      if (!o.SR) { state("error", "no-sr"); return; }
      running = true;
      restarts = 0; quickEnds = 0; networkErrors = 0; forcedStops = 0; watchdogRestarts = 0;
      begin();
    },
    stop() {
      if (!running) return;
      running = false;
      if (watchdog != null) { clearTimer(watchdog); watchdog = null; }
      // 止めた後も、言い終わっていた文（確定の知らせ）は受け取る。iPhone では終わりの知らせが来ないことがあるので、
      // 1.5 秒待っても来なければ、途中の文をそのまま文として出して終える（v7。押した直後の文が消えないように）
      const mine = rec;
      try { mine && mine.stop(); } catch (e) { /* ignore */ }
      if (!mine || !mine.onend) return; // その場で終わった
      setTimer(() => {
        if (!mine || rec !== mine || !mine.onend) return; // もう終わった（onend で片付いた）
        mine.onresult = mine.onerror = mine.onend = null;
        // v10: それでも終わらない聞き取りは abort() で確実に終わらせる（マイクを開いたままにしない）
        try { mine.abort && mine.abort(); } catch (e) { /* ignore */ }
        emit(asm.flush());
        if (o.onInterim) o.onInterim("");
        state("stopped");
      }, o.stopGraceMs == null ? 1500 : o.stopGraceMs);
    },
    get running() { return running; },
    get restarts() { return restarts; },
    get watchdogRestarts() { return watchdogRestarts; },
    get forcedStops() { return forcedStops; },
  };
}

/* ---------- 言語の見分け ---------- */

/**
 * 文の文字から、日本語か英語かを見分ける。かな・漢字が 1 字でもあれば日本語（「この function が」も日本語の文）。
 * かな・漢字が無く、ラテン文字が 2 字以上あれば英語。どちらでもなければ fallback（ボタンで選んだ言語）。
 * 日本語の設定のまま英語を話したとき、英字で聞き取られれば英語として 英→日 に訳せる。カタカナで聞き取られたら日本語のまま。
 */
export function guessLang(text, fallback) {
  const t = String(text || "");
  if (/[\u3040-\u30ff\u3400-\u9fff\uff66-\uff9f]/.test(t)) return "ja";
  if ((t.match(/[A-Za-z]/g) || []).length >= 2) return "en";
  return fallback;
}

/* ---------- 訳の前後の手入れ ---------- */

/**
 * 音声認識の文には句点が無いことが多い。FuguMT は句点が無いと英語を小文字で始め、"i" も小文字にする
 * （2026-12-13 に PC で確かめた: 「今日は何を食べようかな」→ "what shall i eat today?"、
 *   「今日は何を食べようかな。」→ "I wonder what to eat today."）。そこで訳す前に句点を足す。
 */
export function prepareSource(text, lang) {
  let t = clean(text);
  if (!t) return t;
  if (lang === "ja") { if (!/[。．.！!？?…」』）)]$/.test(t)) t += "。"; }
  else {
    t = t.charAt(0).toUpperCase() + t.slice(1);
    if (!/[.!?…"')]$/.test(t)) t += ".";
  }
  return t;
}

/** 訳の英語の頭を大文字に、ひとりの "i" を "I" に（それでも小文字で出たとき用） */
export function tidyTranslation(text, lang) {
  let t = clean(text);
  if (lang !== "en" || !t) return t;
  t = t.replace(/(^|[^A-Za-z'])i(?=$|[^A-Za-z]|'(?:m|ll|d|ve)\b)/g, "$1I");
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/* ---------- Google 翻訳の非公式の口 ---------- */

/**
 * translate.googleapis.com/translate_a/single?client=gtx（キー無し。公式の API ではない）。
 * 2026-12-13 に、キー無しで訳が返り、Access-Control-Allow-Origin: * でブラウザから呼べることを確かめた。
 * 呼ぶのは開いた人の端末なので、利用者のアカウントは関わらない。回数が多いと IP ごとに断られるという話がある（未確認）。
 */
export function googleUrl(text, sl, tl) {
  return "https://translate.googleapis.com/translate_a/single?client=gtx&dt=t&sl=" + encodeURIComponent(sl) + "&tl=" + encodeURIComponent(tl) + "&q=" + encodeURIComponent(text);
}

/** 返事 [[["訳1","元1",...],["訳2","元2",...]], null, "ja", ...] → {text:"訳1訳2", src:"ja"}。形が違えば例外 */
export function parseGoogle(json) {
  if (!Array.isArray(json) || !Array.isArray(json[0])) throw new Error("Google の返事の形が想定と違います");
  const out = json[0].map((seg) => (Array.isArray(seg) && typeof seg[0] === "string" ? seg[0] : "")).join("");
  if (!out.trim()) throw new Error("Google の返事に訳がありません");
  // json[2] は Google が見分けた元の言語（sl=auto のとき。"ja" "en" など）
  return { text: out, src: typeof json[2] === "string" ? json[2] : null };
}

/* ---------- 書き出し ---------- */

const pad = (n, w = 2) => String(n).padStart(w, "0");

/** 時刻（ms epoch）→ "14:05:09"（端末の時刻） */
export function clock(ms) {
  const d = new Date(ms);
  return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
}

/** 秒 → "01:02:03,400" */
export function srtTime(sec) {
  const ms = Math.max(0, Math.round((Number(sec) || 0) * 1000));
  return pad(Math.floor(ms / 3600000)) + ":" + pad(Math.floor(ms / 60000) % 60) + ":" + pad(Math.floor(ms / 1000) % 60) + "," + pad(ms % 1000, 3);
}

const usable = (list) => (list || []).filter((e) => e && Number.isFinite(e.start) && Number.isFinite(e.end) && clean(e.text));

/** [14:05:09] 元の文 \n     → 訳 */
export function toTxt(entries) {
  const list = usable(entries);
  if (!list.length) return "";
  const d = new Date(list[0].start);
  const day = (t) => { const x = new Date(t); return x.getFullYear() + "-" + pad(x.getMonth() + 1) + "-" + pad(x.getDate()); };
  let cur = day(list[0].start);
  const head = "# ひとりごと " + cur + "\n\n";
  // 時間で消さなくなったので（v6）、日をまたいだら日付の行を入れる
  return head + list.map((e) => {
    const dd = day(e.start), mark = dd !== cur ? "\n# " + dd + "\n\n" : "";
    cur = dd;
    return mark + "[" + clock(e.start) + "] " + clean(e.text) + (clean(e.tr) ? "\n    → " + clean(e.tr) : "");
  }).join("\n") + "\n";
}

/** srt。時刻は最初の文からの経過。1 つの字幕に 元の文 と 訳 の 2 行 */
export function toSrt(entries) {
  const list = usable(entries);
  if (!list.length) return "";
  const t0 = list[0].start;
  return list.map((e, i) => {
    const s = (e.start - t0) / 1000, en = Math.max((e.end - t0) / 1000, s + 0.2);
    return (i + 1) + "\n" + srtTime(s) + " --> " + srtTime(en) + "\n" + clean(e.text) + (clean(e.tr) ? "\n" + clean(e.tr) : "") + "\n";
  }).join("\n");
}

export function toJson(entries) {
  const list = usable(entries).map((e) => ({
    start: new Date(e.start).toISOString(),
    end: new Date(e.end).toISOString(),
    lang: e.lang,
    text: clean(e.text),
    translation: clean(e.tr) || null,
  }));
  return JSON.stringify({ app: "hitorigoto", version: 1, exportedAt: new Date().toISOString(), entries: list }, null, 2) + "\n";
}

/** hitorigoto_2026-12-13_1405.txt */
export function fileName(ms, ext) {
  const d = new Date(ms);
  return "hitorigoto_" + d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "_" + pad(d.getHours()) + pad(d.getMinutes()) + "." + ext;
}

/* ---------- その他 ---------- */

/** iPhone / iPad の Safari（ホーム画面のアプリも含む）か */
/** Android か（v10: Android ではブラウザの音声認識を既定にする） */
export function isAndroid(ua) { return /Android/i.test(String(ua || "")); }

export function isIOS(ua, maxTouchPoints = 0) {
  const s = String(ua || "");
  return /iPhone|iPad|iPod/.test(s) || (/Macintosh/.test(s) && maxTouchPoints > 1);
}

export function errorText(code) {
  switch (code) {
    case "no-sr": return "このブラウザでは音声認識（Web Speech API）が使えません。iPhone なら Safari、PC なら Chrome で開いてください";
    case "not-allowed":
    case "NotAllowedError": return "マイクか音声認識が許可されませんでした。設定 → Safari → マイク、と 設定 → Safari → 音声認識 を確かめてください";
    case "service-not-allowed": return "音声認識が使えません。iPhone なら 設定 → 一般 → キーボード →「音声入力」をオンにしてください。ホーム画面から開いたアプリで出る場合は、Safari のタブで開いてみてください";
    case "language-not-supported": return "この言語は認識できません";
    case "audio-capture": return "マイクの音を取り込めませんでした（ほかのアプリがマイクを使っていないか確かめてください）";
    case "network": return "音声認識のサービスにつながりません（ネットにつながっているか確かめてください）";
    case "InvalidStateError": return "音声認識を始められませんでした。もう一度押してください";
    default: return "聞き取りを続けられませんでした: " + code;
  }
}

/* ---------- 文を AI に解説してもらう（v7） ---------- */

/** 1 文（と訳）から、解説を頼む文を作る。日本語の文なら英訳の表現を、英語の文なら英文そのものを解説してもらう */
export function explainPrompt(e) {
  const text = clean(e && e.text), tr = clean(e && e.tr);
  if (!text) return "";
  if (e.lang === "en") {
    return "次の英文を、英語学習者向けに日本語で解説してください（意味、文法、ニュアンス、自然な言い換え）。\n\n英文: " + text + (tr ? "\n機械翻訳: " + tr : "");
  }
  return "次の日本語の独り言を、英語でどう言うかを日本語で解説してください（自然な英語の言い方を 2〜3 通り、使い分け、機械翻訳が不自然ならその理由）。\n\n日本語: " + text + (tr ? "\n機械翻訳: " + tr : "");
}

/** ChatGPT を、解説を頼む文を入れた状態で開く URL（非公式の ?q=。iPhone ではアプリが開くという報告あり・未確認） */
export function chatgptUrl(prompt) { return "https://chatgpt.com/?q=" + encodeURIComponent(prompt); }

/** iPhone のショートカットを、文を渡して動かす URL（Apple の公式の書き方: shortcuts://run-shortcut?name=…&input=text&text=…） */
export function shortcutUrl(name, text) {
  return "shortcuts://run-shortcut?name=" + encodeURIComponent(name) + "&input=text&text=" + encodeURIComponent(text);
}

/* ---------- 自前の聞き取り（v8: マイクの音 → 黙ったところで区切る → Whisper） ---------- */

/** 音を間引いて 16 kHz などにする（区間の平均を取る。単純だが声には足りる） */
export function downsample(input, inRate, outRate) {
  if (inRate === outRate) return Float32Array.from(input);
  const ratio = inRate / outRate, n = Math.floor(input.length / ratio), out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * ratio), b = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = a; j < b; j++) sum += input[j];
    out[i] = b > a ? sum / (b - a) : input[a] || 0;
  }
  return out;
}

/**
 * 16 kHz の音を受け取り続け、「話している」区間を 1 つずつ切り出す。
 * 声の大きさ（30 ms ごとの RMS）が、周りの音の大きさ（ゆっくり追いかける）の数倍を超えたら話し始め、
 * endSilenceMs 黙ったら区切る。長すぎる区間は maxMs で切る。短すぎる区間（咳など）は捨てる。
 * 話し始めの少し前（preRollMs）も含める（頭の音が欠けないように）。
 * push(samples) は切り出せた区間 { audio, startMs, endMs }（startMs は聞き始めからの経過）の配列を返す。
 */
export class Segmenter {
  constructor({ rate = 16000, frameMs = 30, endSilenceMs = 700, maxMs = 15000, minSpeechMs = 350, preRollMs = 300, minLevel = 0.006, ratio = 3, startFrames = 2 } = {}) {
    Object.assign(this, { rate, endSilenceMs, maxMs, minSpeechMs, preRollMs, minLevel, ratio, startFrames });
    this.frame = Math.round(rate * frameMs / 1000);
    this.frameMs = frameMs;
    this.rest = new Float32Array(0);
    this.noise = minLevel; // 周りの音の大きさ
    this.pre = [];         // 話していないあいだの直近のフレーム（preRoll 用）
    this.cur = null;       // 話している区間 { frames:[], startMs, silentMs, voicedMs }
    this.loud = 0;         // 続けて大きかったフレームの数
    this.pos = 0;          // 受け取ったフレームの数
  }
  get speaking() { return !!this.cur; }
  level() { return this.noise; }
  push(samples) {
    const all = new Float32Array(this.rest.length + samples.length);
    all.set(this.rest); all.set(samples, this.rest.length);
    const out = [];
    let i = 0;
    for (; i + this.frame <= all.length; i += this.frame) {
      const f = all.subarray(i, i + this.frame);
      const seg = this._frame(Float32Array.from(f));
      if (seg) out.push(seg);
    }
    this.rest = all.slice(i);
    return out;
  }
  _frame(f) {
    let sum = 0;
    for (let k = 0; k < f.length; k++) sum += f[k] * f[k];
    const rms = Math.sqrt(sum / f.length);
    const tMs = this.pos * this.frameMs;
    this.pos++;
    const thr = Math.max(this.minLevel, this.noise * this.ratio);
    const voiced = rms > thr;
    if (!this.cur) {
      // 話していない: 周りの音をゆっくり追いかける
      this.noise = Math.max(this.minLevel * 0.5, this.noise * 0.95 + rms * 0.05);
      this.pre.push(f);
      const keep = Math.ceil(this.preRollMs / this.frameMs) + this.startFrames;
      if (this.pre.length > keep) this.pre.shift();
      this.loud = voiced ? this.loud + 1 : 0;
      if (this.loud >= this.startFrames) {
        const frames = this.pre.slice();
        this.cur = { frames, startMs: Math.max(0, tMs - (frames.length - 1) * this.frameMs), silentMs: 0, voicedMs: this.loud * this.frameMs };
        this.pre = []; this.loud = 0;
      }
      return null;
    }
    this.cur.frames.push(f);
    if (voiced) { this.cur.silentMs = 0; this.cur.voicedMs += this.frameMs; }
    else this.cur.silentMs += this.frameMs;
    const lenMs = this.cur.frames.length * this.frameMs;
    if (this.cur.silentMs >= this.endSilenceMs || lenMs >= this.maxMs) return this._cut(tMs + this.frameMs);
    return null;
  }
  _cut(endMs) {
    const c = this.cur;
    this.cur = null;
    if (c.voicedMs < this.minSpeechMs) return null;
    // 後ろの無音は少し残して切る
    const trim = Math.max(0, Math.floor((c.silentMs - 200) / this.frameMs));
    const frames = trim ? c.frames.slice(0, c.frames.length - trim) : c.frames;
    const audio = new Float32Array(frames.length * this.frame);
    frames.forEach((fr, k) => audio.set(fr, k * this.frame));
    return { audio, startMs: c.startMs, endMs: endMs - trim * this.frameMs };
  }
  /** 止めたとき: 話している途中の区間があれば、それを区間として返す */
  flush() {
    if (!this.cur) return null;
    return this._cut(this.pos * this.frameMs);
  }
}

/**
 * Whisper は無音や雑音から、よく見る決まり文句を作ってしまう（よく知られた癖）。そういう文と、記号だけの文を捨てる。
 */
const JUNK = [/^ご視聴ありがとうございました[。！!]*$/, /^ご清聴ありがとうございました[。！!]*$/, /^チャンネル登録/, /^字幕/, /^thank you for watching[.!]*$/i, /^thanks for watching[.!]*$/i, /^\(?(音楽|拍手|笑)\)?$/, /^\[.*\]$/, /^\(.*\)$/, /^you$/i];
export function isJunkTranscript(text) {
  const t = clean(text);
  if (!t) return true;
  if (!/[\p{L}\p{N}]/u.test(t)) return true;
  return JUNK.some((re) => re.test(t));
}

/**
 * Whisper は、言語の設定と違う言葉が来たときなどに、同じ言い回しを延々と繰り返すことがある
 * （2026-12-13 に PC で: 日本語の設定で英語を聞かせたら「…ことができることができる…」が数百字）。
 * 2〜20 字のかたまりが 4 回以上続いたら 1 回にまとめ、repeated を true にする。
 */
export function collapseRepeats(text) {
  let t = String(text || ""), repeated = false;
  const re = /(.{2,20}?)\1{3,}/gsu;
  for (let k = 0; k < 3 && re.test(t); k++) { re.lastIndex = 0; t = t.replace(re, "$1"); repeated = true; }
  return { text: t, repeated };
}

/** 区間の長さ（秒）から、Whisper に作らせる文字（トークン）の上限を決める。繰り返しで止まらなくなるのを防ぐ */
export function asrMaxTokens(sec) { return Math.min(224, Math.ceil(sec * 12) + 12); }

