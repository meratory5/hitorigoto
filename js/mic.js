/*
 * mic.js — v8 の自前の聞き取り。マイクの音を受け取り続け（getUserMedia + AudioWorklet）、16 kHz に間引き、
 * Segmenter（core.js）で「話している区間」を切り出して onSegment に渡す。文字にするのは app.js が Worker の Whisper に頼む。
 * Safari の音声認識（Web Speech API）は使わない。iOS 27 の「押し直すと聞こえなくなる」不具合を避けるため（README）。
 * 音は文字にしたら捨てる。どこにも残さない。
 *
 * openMic({ onSegment(seg), onSpeaking(bool), onEnded(reason) }) → Promise<{ stop() }>
 *   stop() はマイクを閉じ、話している途中の区間があれば onSegment に渡してから終わる。
 *   source に Float32Array（16 kHz）を渡すと、マイクの代わりにその音を流す（PC で試す用。?wavtest）。
 */
import { Segmenter, downsample } from "./core.js?v=10";

export async function openMic({ onSegment, onSpeaking, onEnded, source = null }) {
  // v9: 0.7 → 0.5 秒黙ったら区切る（文字が出るまでを縮める。息継ぎで切れやすくなる）
  const sg = new Segmenter({ endSilenceMs: 500 });
  let speaking = false, closed = false;
  const feed = (x16) => {
    for (const seg of sg.push(x16)) onSegment(seg);
    if (sg.speaking !== speaking) { speaking = sg.speaking; onSpeaking && onSpeaking(speaking); }
  };
  const finish = (reason) => {
    if (closed) return;
    closed = true;
    const last = sg.flush();
    if (last) onSegment(last);
    if (speaking) { speaking = false; onSpeaking && onSpeaking(false); }
    onEnded && onEnded(reason);
  };

  if (source) {
    // 試す用: 実時間で少しずつ流す
    let i = 0;
    const step = 1600; // 0.1 秒
    const timer = setInterval(() => {
      if (closed) return clearInterval(timer);
      if (i >= source.length) { clearInterval(timer); finish("end"); return; }
      feed(source.subarray(i, i + step)); i += step;
    }, 100);
    return { stop() { clearInterval(timer); finish("stop"); } };
  }

  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
  const Ctx = self.AudioContext || self.webkitAudioContext;
  const ctx = new Ctx();
  await ctx.audioWorklet.addModule(new URL("./mic-worklet.js?v=10", import.meta.url));
  const src = ctx.createMediaStreamSource(stream);
  const tap = new AudioWorkletNode(ctx, "mic-tap");
  const rate = ctx.sampleRate;
  tap.port.onmessage = (ev) => { if (!closed) feed(downsample(ev.data, rate, 16000)); };
  src.connect(tap);
  // 出力に繋がないと止まるブラウザがあるので、音の出ない形で繋いでおく
  const mute = ctx.createGain(); mute.gain.value = 0; tap.connect(mute); mute.connect(ctx.destination);
  if (ctx.state === "suspended") await ctx.resume();
  const close = (reason) => {
    finish(reason);
    try { stream.getTracks().forEach((t) => t.stop()); } catch (e) { /* ignore */ }
    try { ctx.close(); } catch (e) { /* ignore */ }
  };
  // iPhone はほかのアプリに切り替えるとマイクを止める
  stream.getAudioTracks().forEach((t) => { t.onended = () => close("track-ended"); });
  return { stop() { close("stop"); }, rate };
}
