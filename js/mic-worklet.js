/*
 * mic-worklet.js — マイクの音を、そのまま本体（mic.js）へ渡すだけの AudioWorklet。
 * 128 サンプルずつ来るので、まとめて（約 4096 サンプル）送る。
 */
class MicTap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(4096); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) { this.port.postMessage(this.buf); this.buf = new Float32Array(4096); this.n = 0; }
      }
    }
    return true;
  }
}
registerProcessor("mic-tap", MicTap);
