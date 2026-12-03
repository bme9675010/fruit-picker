// 離線快取：開過一次之後，市場裡訊號差或沒網路也能用。
// - 網頁本體與辨識資料：先試網路（拿到最新版），連不上或太慢就用快取
// - vendor/（程式庫、ONNX Runtime）與 models/（模型）：檔名或路徑含版本，內容不會變，一律優先用快取
// 主模型的資料先預存；輕量模型的資料也預存，離線時被降級成輕量模式才不會失敗。
// 模型與 wasm 很大（數十 MB），不預存，第一次用到時才存。
const CACHE = 'fruit-picker-v8';
const SHELL = [
  './', 'index.html', 'app.js', 'fruits.js', 'price.js', 'ocr.js', 'ai.js', 'history.js', 'backup.js', 'files.js', 'taught.js', 'notice.js', 'style.css', 'manifest.webmanifest',
  'icon.svg', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png',
  'vendor/transformers-4.3.1.min.js',
  'embeddings-s1.json', 'refs-s1.bin', 'embeddings.json', 'refs.bin',
  'quality-s1.json', 'quality.json',
];
// 讀包裝日期用的檔案（約 9MB）：App 載入模型後送 'prefetch-ocr' 訊息才預存，避免一開始就下載太多
const OCR_FILES = ['tesseract.min.js', 'worker.min.js', 'tesseract-core-simd-lstm.wasm.js', 'chi_tra.traineddata.gz', 'eng.traineddata.gz']
  .map((f) => `vendor/tesseract-7.0.0/${f}`);
const NETWORK_TIMEOUT_MS = 4000; // 有快取時，網路超過這個時間就先用快取

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('fruit-picker-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data !== 'prefetch-ocr') return;
  event.waitUntil(caches.open(CACHE).then(async (cache) => {
    for (const f of OCR_FILES) if (!(await cache.match(f))) await cache.add(f).catch(() => {});
  }));
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.includes('/tools/')) return; // 本機開發用的訓練資料，不快取
  if (url.pathname.includes('/vendor/') || url.pathname.includes('/models/')) event.respondWith(cacheFirst(req));
  else event.respondWith(networkFirst(req));
});

// 檔案版本（ETag 或 Last-Modified）
const versionOf = (res) => res?.headers?.get?.('etag') || res?.headers?.get?.('last-modified') || null;

async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(req, { ignoreSearch: true });
  let servedCache = false;
  const network = fetch(req).then((res) => {
    if (res.ok) {
      // 已經先用快取回應、網路上卻是新檔：通知 App 顯示「有新版本」
      if (servedCache && versionOf(cached) && versionOf(res) && versionOf(cached) !== versionOf(res)) {
        self.clients.matchAll?.().then((list) => list.forEach((c) => c.postMessage('updated')));
      }
      cache.put(req, res.clone());
    }
    return res;
  });
  if (!cached) return network;
  const fallback = () => { servedCache = true; return cached; };
  const timeout = new Promise((resolve) => setTimeout(() => resolve(fallback()), NETWORK_TIMEOUT_MS));
  return Promise.race([network.catch(fallback), timeout]);
}

async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone());
  return res;
}
