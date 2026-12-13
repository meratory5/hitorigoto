/*
 * sw.js — 一度開けばネットが無くても画面が出るようにする（オフラインで出せるのは画面だけ。
 * 音声認識はブラウザ次第でネットが要る）。
 * 自分のファイル: ネットを先に見て、だめなら控え。transformers.js と ONNX Runtime（jsDelivr）: 控えを先に。
 * 訳のモデル本体は transformers.js が自分で Cache Storage（"transformers-cache"）に残すので、ここでは触らない。
 * 中身を変えたら VERSION を上げ、index.html・app.js・ここの ?v= も同じ数にそろえる（README「置き直すとき」）。
 */
const VERSION = "v10";
const SHELL = "hitorigoto-shell-" + VERSION;
const LIB = "hitorigoto-lib-v1";
const FILES = ["./", "index.html", "app.css?v=10", "js/app.js?v=10", "js/core.js?v=10", "js/demo.js?v=10", "js/translate-worker.js?v=10", "js/mic.js?v=10", "js/mic-worklet.js?v=10", "manifest.webmanifest", "icons/icon-180.png", "icons/icon-192.png"];

self.addEventListener("install", (ev) => {
  ev.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (ev) => {
  ev.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith("hitorigoto-") && k !== SHELL && k !== LIB).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener("fetch", (ev) => {
  const req = ev.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin === location.origin) {
    ev.respondWith(fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(SHELL).then((c) => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: false }).then((r) => r || caches.match("index.html"))));
    return;
  }
  if (url.hostname === "cdn.jsdelivr.net") {
    ev.respondWith(caches.open(LIB).then((c) => c.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) c.put(req, res.clone());
      return res;
    }))));
  }
});
