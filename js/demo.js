/*
 * demo.js — お試し用のにせの音声認識（?demo を付けて開くと使う）。マイクを使わずに画面・訳・保存・書き出しを試せる。
 * 日本語の中に英語の文が 1 つ混ぜてある（言語の見分けを試すため）。
 * 本物と同じく、途中の結果 → 確定 の順に出し、何文か出すと勝手に終わる（つなぎ直しを試すため）。
 */
const SAMPLES = {
  "ja-JP": ["今日は何を食べようかな", "あ、洗濯物を取り込むの忘れてた", "この関数なんで動かないんだろう", "明日の会議までにスライドを作らなきゃ", "眠いけどもう少しだけ頑張ろう", "Let me think about it", "えーと、どこに鍵置いたっけ"],
  "en-US": ["I should probably go to bed soon", "Where did I put my keys", "That meeting was way longer than it needed to be"],
};
let cursor = 0;

export class FakeSpeechRecognition {
  constructor() { this.lang = "ja-JP"; this.continuous = true; this.interimResults = true; this.timers = []; this.results = []; }
  start() {
    const list = SAMPLES[this.lang] || SAMPLES["ja-JP"];
    const n = this.continuous ? 3 : 1;
    let t = 300;
    for (let k = 0; k < n; k++) {
      const text = list[cursor++ % list.length];
      const idx = this.results.length + k;
      const half = text.slice(0, Math.ceil(text.length / 2));
      this.at(t, () => this.emit(idx, half, false)); t += 700;
      this.at(t, () => this.emit(idx, text, true)); t += 1200;
    }
    this.at(t, () => this.end());
  }
  at(ms, fn) { this.timers.push(setTimeout(fn, ms)); }
  emit(i, text, isFinal) {
    const r = [{ transcript: text, confidence: 0.9 }];
    r.isFinal = isFinal;
    this.results[i] = r;
    if (this.onresult) this.onresult({ resultIndex: i, results: this.results });
  }
  end() { this.timers.forEach(clearTimeout); this.timers = []; if (this.onend) this.onend(); }
  stop() { this.end(); }
  abort() { this.end(); }
}
