/*
 * translate-worker.js — 端末の中で訳す（Web Worker）。
 * transformers.js（ONNX Runtime の WebAssembly）で FuguMT（staka さんの日英・英日モデルを ONNX にしたもの）を動かす。
 * モデルは初回だけ Hugging Face から落とし（1 方向 約 145 MB）、ブラウザの Cache Storage（"transformers-cache"）に残る。
 * 以後は端末の中だけで訳す。料金・回数の制限は無い。
 *
 * やりとり:
 *   → { type:"load", dir:"ja-en" }                 先に落としておく
 *   → { type:"translate", id, dir:"ja-en", text }
 *   ← { type:"progress", dir, loaded, total, file } 落としている途中
 *   ← { type:"ready", dir, ms }
 *   ← { type:"result", id, text, ms } / { type:"error", id?, dir?, message }
 * v8: 聞き取り（Whisper）も同じ Worker で動かす（ONNX Runtime を 2 つ持たないように。メモリのため）
 *   → { type:"load", dir:"asr-base" }   （"asr-tiny" も）
 *   → { type:"asr", id, dir:"asr-base", audio: Float32Array(16 kHz), language:"japanese"|"english" }
 *   ← { type:"asr-result", id, text, ms } / { type:"error", id, dir, message, asr:true }
 *   聞き取りは訳より先に片付ける（言い終わってから文字が出るまでを短くするため）
 * v9: 聞き取りの重い所（encoder。音を毎回 30 秒ぶんに詰めて計算する）を GPU（WebGPU）で動かしてみる。
 *   decoder は今までどおり CPU（WASM、q8）。GPU が無い・失敗したら全部 CPU に戻す。
 *   GPU 用の encoder は別のファイル（fp16 なら約 41 MB、fp32 なら約 83 MB）を追加で落とす。
 *   → { type:"load", dir, gpu:true }   ← { type:"ready", dir, ms, device:"gpu"|"cpu", note? }
 */
import { pipeline, env } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js";

env.allowLocalModels = false;
env.useBrowserCache = true;

export const MODELS = {
  "ja-en": "Kadonox/fugumt-ja-en-onnx",
  "en-ja": "Kadonox/fugumt-en-ja-onnx",
  "asr-base": "onnx-community/whisper-base", // q8 で約 76 MB（2026-12-13 に PC で測った）
  "asr-tiny": "onnx-community/whisper-tiny", // q8 で約 42 MB
};
const isAsr = (dir) => dir.startsWith("asr-");

const loading = {}; // dir -> Promise<pipeline>

let wantGpu = true;

async function gpuPlan() {
  // GPU で動かせるか。fp16 が使えればファイルが半分で済む
  try {
    if (!wantGpu || !self.navigator || !navigator.gpu) return null;
    const ad = await navigator.gpu.requestAdapter();
    if (!ad) return null;
    return { f16: ad.features.has("shader-f16") };
  } catch (e) { return null; }
}

function progressOf(dir) {
  const files = {};
  return (p) => {
    if (p.status === "progress" && p.file) {
      files[p.file] = { loaded: p.loaded || 0, total: p.total || 0 };
      let loaded = 0, total = 0;
      for (const f of Object.values(files)) { loaded += f.loaded; total += f.total; }
      postMessage({ type: "progress", dir, loaded, total, file: p.file });
    }
  };
}

async function loadAsr(dir) {
  const t0 = performance.now();
  const plan = await gpuPlan();
  let note = "";
  if (plan) {
    try {
      const pipe = await pipeline("automatic-speech-recognition", MODELS[dir], {
        device: { encoder_model: "webgpu", decoder_model_merged: "wasm" },
        dtype: { encoder_model: plan.f16 ? "fp16" : "fp32", decoder_model_merged: "q8" },
        progress_callback: progressOf(dir),
      });
      // 初回は GPU の準備（シェーダの組み立て）で遅いので、無音で 1 回動かしておく
      await pipe(new Float32Array(16000), { language: "japanese", task: "transcribe", max_new_tokens: 4 });
      postMessage({ type: "ready", dir, ms: Math.round(performance.now() - t0), device: "gpu", note: plan.f16 ? "fp16" : "fp32" });
      return pipe;
    } catch (e) {
      note = "GPU が使えなかったので CPU で動かします（" + String((e && e.message) || e).slice(0, 80) + "）";
    }
  }
  const pipe = await pipeline("automatic-speech-recognition", MODELS[dir], {
    device: "wasm",
    dtype: { encoder_model: "q8", decoder_model_merged: "q8" },
    progress_callback: progressOf(dir),
  });
  postMessage({ type: "ready", dir, ms: Math.round(performance.now() - t0), device: "cpu", note });
  return pipe;
}

function load(dir) {
  if (!MODELS[dir]) return Promise.reject(new Error("unknown direction " + dir));
  if (!loading[dir] && isAsr(dir)) {
    loading[dir] = loadAsr(dir).catch((e) => { delete loading[dir]; throw e; });
  }
  if (!loading[dir]) {
    const t0 = performance.now();
    const files = {};
    loading[dir] = pipeline(isAsr(dir) ? "automatic-speech-recognition" : "translation", MODELS[dir], {
      dtype: isAsr(dir) ? { encoder_model: "q8", decoder_model_merged: "q8" } : "q8",
      device: "wasm",
      progress_callback: (p) => {
        if (p.status === "progress" && p.file) {
          files[p.file] = { loaded: p.loaded || 0, total: p.total || 0 };
          let loaded = 0, total = 0;
          for (const f of Object.values(files)) { loaded += f.loaded; total += f.total; }
          postMessage({ type: "progress", dir, loaded, total, file: p.file });
        }
      },
    }).then((pipe) => {
      postMessage({ type: "ready", dir, ms: Math.round(performance.now() - t0) });
      return pipe;
    }).catch((e) => {
      delete loading[dir];
      throw e;
    });
  }
  return loading[dir];
}

// 1 つずつ順に片付ける（同時に走らせるとメモリを食う）。聞き取りを先に
const asrQ = [], trQ = [];
let busy = false;
async function pump() {
  if (busy) return;
  busy = true;
  while (asrQ.length || trQ.length) {
    const job = asrQ.length ? asrQ.shift() : trQ.shift();
    try { await job(); } catch (e) { /* job が自分で知らせる */ }
  }
  busy = false;
}

self.onmessage = (ev) => {
  const m = ev.data || {};
  if (m.type === "load") {
    if (m.gpu === false) wantGpu = false;
    load(m.dir).catch((e) => postMessage({ type: "error", dir: m.dir, message: String((e && e.message) || e) }));
    return;
  }
  if (m.type === "asr") {
    asrQ.push(async () => {
      try {
        const pipe = await load(m.dir);
        const t0 = performance.now();
        const out = await pipe(m.audio, { language: m.language || "japanese", task: "transcribe", max_new_tokens: m.maxTokens || 224 });
        postMessage({ type: "asr-result", id: m.id, text: (out && out.text) || "", ms: Math.round(performance.now() - t0) });
      } catch (e) {
        postMessage({ type: "error", id: m.id, dir: m.dir, asr: true, message: String((e && e.message) || e) });
      }
    });
    pump();
    return;
  }
  if (m.type === "translate") {
    trQ.push(async () => {
      try {
        const pipe = await load(m.dir);
        const t0 = performance.now();
        const out = await pipe(m.text, { max_new_tokens: 256 });
        postMessage({ type: "result", id: m.id, text: (out && out[0] && out[0].translation_text) || "", ms: Math.round(performance.now() - t0) });
      } catch (e) {
        postMessage({ type: "error", id: m.id, dir: m.dir, message: String((e && e.message) || e) });
      }
    });
    pump();
  }
};
