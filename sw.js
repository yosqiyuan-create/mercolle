// メルコレ Service Worker（オフライン動作と、新しい版の検出）
// バージョンを上げる時は、この VERSION と version.js の両方を同じ値にする（tools/check.mjs で確認できます）。
const VERSION = '1.5.0';
const CACHE = 'mercolle-' + VERSION;

const ASSETS = [
  './',
  'index.html',
  'app.css',
  'version.js',
  'manifest.webmanifest',
  'js/app.js',
  'js/db.js',
  'js/parse.js',
  'js/vision.js',
  'js/ocr.js',
  'js/importer.js',
  'js/store.js',
  'js/shotlist.js',
  'js/platforms.js',
  'lists/2026-12-02.md',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
  'vendor/tesseract/tesseract.min.js',
  'vendor/tesseract/worker.min.js',
  'vendor/tesseract/tesseract-core-lstm.wasm.js',
  'vendor/tesseract/tesseract-core-simd-lstm.wasm.js',
  'vendor/lang/jpn.traineddata.gz',
];

self.addEventListener('install', event => {
  // 新しい版は「更新」ボタンが押されるまで待機する（skipWaiting はメッセージで行う）
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS.map(a => new Request(a, { cache: 'reload' })))));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('mercolle-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
  if (event.data && event.data.type === 'GET_VERSION' && event.source) event.source.postMessage({ type: 'VERSION', version: VERSION });
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // 外部へは関与しない
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then(hit => {
      if (hit) return hit;
      if (req.mode === 'navigate') return caches.match('index.html').then(r => r || fetch(req));
      return fetch(req);
    })
  );
});
