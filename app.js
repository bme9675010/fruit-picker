import {
  env,
  AutoProcessor,
  CLIPVisionModelWithProjection,
  RawImage,
} from './vendor/transformers-4.3.1.min.js';
import { FRUITS, VEGETABLES, PROTEINS, GROUPS, TIP_LABELS, QUALITY, PRICE_RULES } from './fruits.js';

// 程式庫與 ONNX Runtime 放在這個網站裡（vendor/，見 tools/vendor.mjs），不依賴 jsDelivr；
// wasm 的快取交給 sw.js，避免同一個檔案在瀏覽器裡存兩份。
// 模型仍從 Hugging Face 下載並由 Transformers.js 快取：MobileCLIP 的權重授權只限研究用途，
// 不在這個 repo 裡再散布（詳見 README「授權與資料來源」）。
env.allowLocalModels = false;
env.useWasmCache = false;
{
  // 與 Transformers.js 相同的判斷：Safari 26 以下又沒有 WebGPU 時，用一般版本的 wasm
  const ua = navigator.userAgent;
  const safari = (navigator.vendor || '').includes('Apple') && !/CriOS|FxiOS|EdgiOS|OPiOS|mercury|brave/i.test(ua)
    && !ua.includes('Chrome') && !ua.includes('Android');
  const oldSafari = safari && Number(ua.match(/Version\/(\d+)/)?.[1] ?? 26) < 26;
  const variant = oldSafari && !('gpu' in navigator) ? '' : '.asyncify';
  const dir = new URL(`vendor/ort-${env.backends.onnx.versions.web}/`, location.href).href;
  env.backends.onnx.wasm.wasmPaths = {
    mjs: `${dir}ort-wasm-simd-threaded${variant}.mjs`,
    wasm: `${dir}ort-wasm-simd-threaded${variant}.wasm`,
  };
}

const FAST_MS = 300;         // 還在找蔬果時，兩次辨識之間的間隔
const SLOW_MS = 1200;        // 結果穩定後放慢，減少手機發熱與耗電
const STABLE_TICKS = 4;      // 連續幾次都是同一種就算穩定
const MULTI_VIEW = true;     // 多角度辨識（見 classify 上方說明）
const INNER_VIEW = 0.7;      // 「中央畫面」佔整個框框的比例
// sessionStorage：網頁被手機瀏覽器關掉重開時，用來自動恢復相機
const LIVE_KEY = 'fp-live';
const CLEAN_KEY = 'fp-clean';
const CPU_KEY = 'fp-cpu';
const LITE_KEY = 'fp-lite';
// 預設用較準的 MobileCLIP-S1；網頁曾被強制關掉（多半是記憶體不足）就改用較小的 S0
const MODEL_FILE = { main: 'embeddings-s1.json', lite: 'embeddings.json' };
// 外觀判斷（新鮮／碰傷／腐爛、生／熟）的文字特徵，見 tools/build-quality.mjs
const QUALITY_FILE = { main: 'quality-s1.json', lite: 'quality.json' };
const Q_EMA = 0.35;
const ROT_UNKNOWN_MARGIN = 2;  // 認不出品項時，「爛了沒」門檻再加這麼多（見 warnIfRotten）          // 即時模式的外觀判斷平滑，比辨識更保守
const readyLabel = () => (session(LITE_KEY) ? '辨識中・輕量 ⇄' : '辨識中');
const EMA = 0.45;            // 新結果的權重，越小畫面越穩定
const SHOW_AT = 0.45;        // 機率超過這個值才顯示為辨識結果
const DROP_AT = 0.25;        // 目前顯示的水果低於這個值才換掉
const ASK_MARGIN = 0.3;      // 前兩名差距小於這個值、且第二名夠高時，請使用者二選一
const ASK_MIN2 = 0.1;
const SURE_AT = 0.6;         // 目前顯示的蔬果高於這個值就不再詢問
const LOGIT_SCALE = 100;
// 使用者教過的畫面（手動選水果時記下的影像特徵），用 Tip-Adapter 的方式加分。
// 不同模型的特徵不能混用，所以依模型分開存（key 後面接模型名稱）。
const PROTO_KEY = 'fruit-protos:';
const OLD_PROTO_KEY = 'fruit-protos-v1'; // 舊版不分模型的資料，已無法使用
const PROTO_MAX = 15;        // 每種水果最多記幾張
const PROTO_ALPHA = 10;
const PROTO_BETA = 5.5;

const $ = (id) => document.getElementById(id);
const els = {
  video: $('cam'), still: $('still'), reticle: $('reticle'), grab: $('grab'),
  status: $('status'), intro: $('intro'), startBtn: $('startBtn'), introMsg: $('introMsg'),
  loadBar: $('loadBar'), sheet: $('sheet'), handle: $('sheetHandle'),
  emoji: $('fruitEmoji'), name: $('fruitName'), meta: $('fruitMeta'),
  chips: $('candidates'), tips: $('tips'), pauseBtn: $('pauseBtn'), quality: $('quality'),
  listBtn: $('listBtn'), dialog: $('listDialog'), grid: $('fruitGrid'), speakBtn: $('speakBtn'), price: $('price'),
};
const fruitById = Object.fromEntries([...FRUITS, ...VEGETABLES, ...PROTEINS].map((f) => [f.id, f]));
const groupSize = (g) => PROTEINS.filter((f) => f.group === g).length;

// ---------- 產季：從「5–8 月」「全年（冬季最甜）」這類文字判斷某個月是不是盛產期 ----------
const SEASON_WORDS = { 春: [3, 4, 5], 夏: [6, 7, 8], 秋: [9, 10, 11], 冬: [12, 1, 2] };
function inSeason(season, month) {
  const ranges = [...season.matchAll(/(\d+)–(\d+) ?月/g)].map((m) => [+m[1], +m[2]]);
  for (const [a, b] of ranges) if (a <= b ? month >= a && month <= b : month >= a || month <= b) return true;
  if (ranges.length) return false;
  // 「全年（冬季最甜）」「全年（秋冬盛產）」：只有提到的季節算盛產
  const words = (season.match(/（(.*)）/)?.[1] ?? '').match(/[春夏秋冬](?=[春夏秋冬]*季?(最|盛|多))/g);
  return !!words?.some((w) => SEASON_WORDS[w].includes(month));
}
const thisMonth = new Date().getMonth() + 1;

// ---------- 除錯資訊（網址加上 ?debug=1）：手機實測時截圖或點一下複製回報 ----------
const DEBUG = new URLSearchParams(location.search).has('debug');
const dbg = { embed: [], classify: [], tick: [], lastTick: 0, error: '' };
const pushStat = (list, ms) => { list.push(ms); if (list.length > 20) list.shift(); };
const avgMs = (list) => (list.length ? Math.round(list.reduce((a, b) => a + b, 0) / list.length) : '-');
let debugEl = null;
function renderDebug() {
  if (!debugEl) {
    debugEl = document.createElement('pre');
    debugEl.id = 'debug';
    debugEl.title = '點一下複製';
    debugEl.onclick = () => navigator.clipboard?.writeText(debugEl.textContent).then(() => setStatus('除錯資訊已複製'));
    document.body.append(debugEl);
  }
  const heap = performance.memory ? `${Math.round(performance.memory.usedJSHeapSize / 1e6)}MB` : '-';
  const taught = Object.values(protos).reduce((n, list) => n + list.length, 0);
  debugEl.textContent = [
    `模型 ${modelId ?? '-'}（${device ?? '-'}${session(LITE_KEY) ? '・輕量' : ''}${session(CPU_KEY) ? '・CPU' : ''}）`,
    `辨識 ${avgMs(dbg.embed)}ms／分類 ${avgMs(dbg.classify)}ms／每輪 ${avgMs(dbg.tick)}ms`,
    `參考樣本 ${refVecs.length}／教過 ${taught} 張`,
    `相機 ${els.video.videoWidth}×${els.video.videoHeight}／螢幕 ${innerWidth}×${innerHeight}@${+devicePixelRatio.toFixed(2)}`,
    `裝置記憶體 ${navigator.deviceMemory ?? '-'}GB／JS ${heap}／離線快取 ${navigator.serviceWorker?.controller ? '啟用' : '未啟用'}`,
    `網頁版本 ${document.lastModified}`,
    navigator.userAgent.replace(/^Mozilla\/5\.0 /, ''),
    dbg.error && `最近錯誤：${dbg.error}`,
  ].filter(Boolean).join('\n');
}
if (DEBUG) {
  setInterval(renderDebug, 1000);
  addEventListener('error', (e) => { dbg.error = e.message; });
  addEventListener('unhandledrejection', (e) => { dbg.error = String(e.reason?.message ?? e.reason); });
}

let processor, vision, classes, textMatrix, modelId;
// 內建參考樣本（真實照片的影像特徵，見 tools/train.mjs）
let refVecs = [], refLabels = [], refAlpha = 0, refBeta = 0;
let stream = null;
let paused = false;
let pinned = null;          // 使用者手動選的水果 id，有值時不再自動辨識
let shown = null;           // 目前卡片顯示的水果 id
let ema = null;
let loopTimer = null;
let busy = false;
let lastEmbedding = null;   // 最近一次辨識的影像特徵，手動選水果時用來「教」它
let protos = {};             // 模型載入後才讀取（見 loadModel）
let photoRequest = 0;       // 照片模式的請求編號，用來丟掉過期的結果
let stableTicks = 0;
let errorTicks = 0;
let frameNo = 0;
let device = null;          // 'webgpu' 或 'wasm'

function session(key, value) {
  try {
    if (value === undefined) return sessionStorage.getItem(key);
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {
    return null;
  }
}

// 教過的畫面以 int8 + 縮放係數存成 base64（"縮放係數:資料"），比存小數陣列小約 5 倍
function encodeVec(v) {
  let max = 0;
  for (const x of v) max = Math.max(max, Math.abs(x));
  const scale = max / 127 || 1;
  const bytes = new Uint8Array(Int8Array.from(v, (x) => Math.round(x / scale)).buffer);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return `${scale.toPrecision(6)}:${btoa(bin)}`;
}

function decodeVec(entry) {
  if (Array.isArray(entry)) return Float32Array.from(entry); // 舊格式（小數陣列）
  const [scale, b64] = entry.split(':');
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return Float32Array.from(new Int8Array(bytes.buffer), (x) => x * Number(scale));
}

function loadProtos() {
  try {
    localStorage.removeItem(OLD_PROTO_KEY);
    const stored = JSON.parse(localStorage.getItem(PROTO_KEY + modelId)) ?? {};
    return Object.fromEntries(Object.entries(stored).map(([id, list]) => [id, list.map(decodeVec)]));
  } catch {
    return {};
  }
}

function saveProtos() {
  try {
    const stored = Object.fromEntries(Object.entries(protos).map(([id, list]) => [id, list.map(encodeVec)]));
    localStorage.setItem(PROTO_KEY + modelId, JSON.stringify(stored));
  } catch (err) {
    console.warn('無法儲存教過的資料', err);
  }
}

function learn(id) {
  if (!lastEmbedding) return false;
  const list = (protos[id] ??= []);
  list.push(Float32Array.from(lastEmbedding));
  if (list.length > PROTO_MAX) list.shift();
  saveProtos();
  return true;
}

// ---------- 模型 ----------

let modelPromise = null;
function loadModel() {
  modelPromise ??= (async () => {
    setStatus('下載模型中…');
    els.loadBar.hidden = false;
    const data = await fetch(session(LITE_KEY) ? MODEL_FILE.lite : MODEL_FILE.main).then((r) => r.json());
    classes = data.classes.map((c) => c.id);
    textMatrix = data.classes.map((c) => Float32Array.from(c.embedding));
    if (data.refs) {
      const { file, dim, labels, scales, alpha, beta } = data.refs;
      const buf = new Int8Array(await fetch(file).then((r) => r.arrayBuffer()));
      refVecs = labels.map((_, i) => Float32Array.from(buf.subarray(i * dim, (i + 1) * dim), (x) => x * scales[i]));
      refLabels = labels;
      refAlpha = alpha;
      refBeta = beta;
    }
    // 外觀判斷的資料載入失敗不影響辨識
    qualityData = await fetch(session(LITE_KEY) ? QUALITY_FILE.lite : QUALITY_FILE.main)
      .then((r) => r.json())
      .then((q) => ({
        ...q,
        items: Object.fromEntries(Object.entries(q.items).map(([id, it]) => [id, { kind: it.kind, states: it.states.map((s) => ({ key: s.key, v: decodeVec(s.v) })) }])),
        rot: q.rot && { ...q.rot, w: decodeVec(q.rot.w) }, // 「爛了沒」影像分類器（見 tools/rot-detector.mjs）
      }))
      .catch((err) => { console.warn('外觀判斷資料載入失敗', err); return null; });

    const progress_callback = (p) => {
      if (p.status === 'progress' && p.file?.endsWith('.onnx')) {
        els.loadBar.firstElementChild.style.width = `${p.progress.toFixed(0)}%`;
        setStatus(`下載模型 ${p.progress.toFixed(0)}%`);
      }
    };
    modelId = data.model;
    protos = loadProtos();
    processor = await AutoProcessor.from_pretrained(modelId);
    vision = await loadVision(modelId, progress_callback);
    els.loadBar.hidden = true;
    setStatus(readyLabel());
    prefetchOcr();
  })().catch((err) => {
    // 下載失敗（多半是網路不穩）：清掉，讓下次可以重試
    modelPromise = null;
    els.loadBar.hidden = true;
    setStatus('模型下載失敗');
    throw Object.assign(new Error('辨識模型下載失敗，請確認網路連線後再試一次'), { cause: err, modelFailed: true });
  });
  return modelPromise;
}

// 有 WebGPU 先用 WebGPU，不行就退回 WASM（CPU）。
// 如果之前用 WebGPU 時網頁異常結束，這次直接用 WASM（較省記憶體）。
// 注意：這個模型的 q8 量化版本辨識結果是錯的，所以用 fp16。
async function loadVision(modelId, progress_callback) {
  const warmup = new RawImage(new Uint8ClampedArray(64 * 64 * 3).fill(128), 64, 64, 3);
  if ('gpu' in navigator && !session(CPU_KEY)) {
    try {
      const m = await CLIPVisionModelWithProjection.from_pretrained(modelId, { device: 'webgpu', dtype: 'fp16', progress_callback });
      await m(await processor(warmup));
      device = 'webgpu';
      return m;
    } catch (err) {
      console.warn('WebGPU 無法使用，改用 WASM', err);
    }
  }
  const m = await CLIPVisionModelWithProjection.from_pretrained(modelId, { device: 'wasm', dtype: 'fp16', progress_callback });
  await m(await processor(warmup));
  device = 'wasm';
  return m;
}

// WebGPU 連續出錯（例如 GPU 被系統回收）時，改用 WASM 重新載入
async function fallbackToCpu() {
  session(CPU_KEY, '1');
  setStatus('切換到 CPU 模式…');
  const old = vision;
  vision = null;
  await old?.dispose?.().catch(() => {});
  vision = await loadVision(modelId);
  setStatus(readyLabel());
}

async function embed(image) {
  const { image_embeds } = await vision(await processor(image));
  return image_embeds.normalize(2, -1).data;
}

// 多角度辨識：整個畫面與中央 70% 各算一次特徵再平均（照片模式用；即時模式改成輪流看兩種畫面）
function averageEmbeddings(a, b) {
  const v = new Float32Array(a.length);
  let norm = 0;
  for (let i = 0; i < a.length; i++) { v[i] = a[i] + b[i]; norm += v[i] * v[i]; }
  norm = Math.sqrt(norm);
  for (let i = 0; i < a.length; i++) v[i] /= norm;
  return v;
}

// 手機照片常有上千萬畫素，先縮小到長邊 PHOTO_MAX 再辨識，避免佔用大量記憶體
const PHOTO_MAX = 1024;
async function loadPhoto(url) {
  const img = new Image();
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = () => reject(new Error('無法讀取這張照片'));
    img.src = url;
  });
  const scale = Math.min(1, PHOTO_MAX / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.naturalWidth * scale);
  canvas.height = Math.round(img.naturalHeight * scale);
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  return RawImage.fromCanvas(canvas);
}

function centerCrop(image, ratio = INNER_VIEW) {
  const s = Math.round(Math.min(image.width, image.height) * ratio);
  const x = Math.round((image.width - s) / 2), y = Math.round((image.height - s) / 2);
  return image.crop([x, y, x + s - 1, y + s - 1]);
}

function classify(v) {
  lastEmbedding = v;
  const dot = (a) => {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * v[i];
    return s;
  };
  // 每一類取最像的一張參考樣本加分（內建樣本＋使用者教過的畫面）
  const builtin = new Float64Array(classes.length);
  for (let i = 0; i < refVecs.length; i++) {
    const b = Math.exp(-refBeta * (1 - dot(refVecs[i])));
    if (b > builtin[refLabels[i]]) builtin[refLabels[i]] = b;
  }
  const logits = textMatrix.map((t, c) => {
    let boost = refAlpha * builtin[c];
    for (const p of protos[classes[c]] ?? []) boost = Math.max(boost, PROTO_ALPHA * Math.exp(-PROTO_BETA * (1 - dot(p))));
    return dot(t) * LOGIT_SCALE + boost;
  });
  const max = Math.max(...logits);
  const exps = logits.map((l) => Math.exp(l - max));
  const sum = exps.reduce((a, b) => a + b, 0);
  return exps.map((e) => e / sum);
}

// ---------- 相機 ----------

async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error(window.isSecureContext ? '這個瀏覽器不支援相機' : '需要用 https 網址開啟才能使用相機');
  }
  stream?.getTracks().forEach((t) => t.stop());
  stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
  });
  els.video.srcObject = stream;
  await els.video.play();
  session(LIVE_KEY, '1');
}

// 切到別的 App 再回來時，相機可能已被系統停掉，自動重開
async function ensureCamera() {
  if (!stream || document.hidden) return;
  const track = stream.getVideoTracks()[0];
  if (track?.readyState === 'live' && !track.muted && (paused || !els.video.paused)) return;
  try {
    await startCamera();
    if (paused) els.video.pause();
  } catch (err) {
    console.error(err);
    setStatus('相機中斷，請重新整理');
  }
}

// 只裁切對準框裡的畫面送去辨識（影片是 object-fit: cover，要換算座標）
// zoom < 1 時只取框框中央的部分
function grabReticle(zoom = 1) {
  const v = els.video;
  const vw = v.videoWidth, vh = v.videoHeight;
  if (!vw || !vh) return null;
  const box = v.getBoundingClientRect();
  const r = els.reticle.getBoundingClientRect();
  const scale = Math.max(box.width / vw, box.height / vh);
  const offX = (box.width - vw * scale) / 2 + box.left;
  const offY = (box.height - vh * scale) / 2 + box.top;
  const full = r.width / scale;
  const size = full * zoom;
  const sx = (r.left - offX) / scale + (full - size) / 2, sy = (r.top - offY) / scale + (full - size) / 2;
  const ctx = els.grab.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(v, sx, sy, size, size, 0, 0, els.grab.width, els.grab.height);
  return RawImage.fromCanvas(els.grab);
}

function scheduleLoop(delay = FAST_MS) {
  clearTimeout(loopTimer);
  loopTimer = setTimeout(tick, delay);
}

async function tick() {
  if (paused || pinned || busy || document.hidden || !vision || els.still.hidden === false) return scheduleLoop();
  busy = true;
  try {
    // 多角度：輪流看整個框框與框框中央，靠下面的平滑（EMA）把兩種結果合起來，運算量不變
    const image = grabReticle(MULTI_VIEW && frameNo++ % 2 ? INNER_VIEW : 1);
    if (image) {
      const before = tipsFor;
      const t0 = performance.now();
      const v = await embed(image);
      const t1 = performance.now();
      const probs = classify(v);
      const t2 = performance.now();
      pushStat(dbg.embed, t1 - t0);
      pushStat(dbg.classify, t2 - t1);
      if (dbg.lastTick) pushStat(dbg.tick, t2 - dbg.lastTick);
      dbg.lastTick = t2;
      // 辨識進行中使用者已手動選擇、暫停或切到照片：丟掉這次結果，免得蓋掉畫面
      if (pinned || paused || !els.still.hidden) return;
      ema = ema ? ema.map((p, i) => p * (1 - EMA) + probs[i] * EMA) : probs;
      render(ema, true);
      if (shown && tipsFor === shown) updateQuality(shown, v, true); // 正在問二選一時不判斷
      stableTicks = tipsFor && tipsFor === before ? stableTicks + 1 : 0;
      if (errorTicks) setStatus(readyLabel()); // 從錯誤中恢復，狀態列改回來
      errorTicks = 0;
    }
  } catch (err) {
    console.error(err);
    dbg.error = err.message;
    setStatus('辨識發生錯誤');
    if (++errorTicks >= 3 && device === 'webgpu') {
      errorTicks = 0;
      await fallbackToCpu().catch((e) => console.error(e));
    }
  } finally {
    busy = false;
    scheduleLoop(stableTicks >= STABLE_TICKS ? SLOW_MS : FAST_MS);
  }
}

// ---------- 畫面 ----------

function setStatus(text) {
  const lite = !!session(LITE_KEY);
  els.status.textContent = text;
  document.body.classList.toggle('lite', lite);
  // 只有輕量模式時狀態列才是可以按的按鈕（改回完整模式）
  els.status.disabled = !lite;
  els.status.setAttribute('aria-label', lite ? `${text}，按一下改回完整模式` : text);
}

function rankFruits(probs) {
  return classes
    .map((id, i) => ({ id, p: probs[i] }))
    .filter((c) => fruitById[c.id])
    .sort((a, b) => b.p - a.p);
}

function render(probs, live) {
  const ranked = rankFruits(probs);
  const view = decideView(ranked, shown);
  shown = view.shown;
  document.body.classList.toggle('found', view.kind === 'fruit' || view.kind === 'group');
  if (view.kind === 'group') showGroup(view.group, view.members);
  else if (view.kind === 'ask') showChoice(view.a, view.b);
  else if (view.kind === 'fruit') showFruit(shown, `${live ? '即時辨識' : '照片辨識'}・信心 <b>${Math.round(view.p * 100)}%</b>`);
  else showSearching(live);
  // 認不出品項（或還在二選一）時，「爛了沒」分類器不需要知道品項：畫面看起來爛了就直接提醒
  if (view.kind === 'search' || view.kind === 'ask') warnIfRotten(lastEmbedding, live);
  renderChips(ranked.filter((c) => c.p >= 0.05).slice(0, 4));
}

// 決定卡片要顯示什麼（純邏輯，tools/test.mjs 有測試）。ranked：依機率排序的 [{ id, p }]；current：目前顯示的品項
// 回傳 { kind: 'fruit' | 'group' | 'ask' | 'search', shown, ... }
function decideView(ranked, current) {
  const prob = Object.fromEntries(ranked.map((c) => [c.id, c.p]));
  const [top, second] = ranked;
  let shown;
  // 遲滯：目前顯示的品項還夠高就不換，避免畫面跳來跳去
  if (current && prob[current] >= DROP_AT && !(top.id !== current && top.p >= SHOW_AT && top.p > prob[current] + 0.15)) shown = current;
  else shown = top.p >= SHOW_AT ? top.id : null;
  const sure = shown && prob[shown] >= SURE_AT;

  // 生鮮（魚、肉…）種類多又像：最可能的那種不夠確定、但同一大類加起來夠高時，先顯示大類讓使用者點細項
  const group = fruitById[top.id].group;
  if (group && groupSize(group) > 1 && top.p < SURE_AT && !sure && !(shown && !fruitById[shown].group)) {
    const members = ranked.filter((c) => fruitById[c.id].group === group);
    if (members.reduce((sum, c) => sum + c.p, 0) >= SHOW_AT) return { kind: 'group', shown: null, group, members };
  }
  // 前兩名很接近：與其猜錯，不如讓使用者二選一
  if (second.p >= ASK_MIN2 && top.p - second.p < ASK_MARGIN && !sure) return { kind: 'ask', shown, a: top.id, b: second.id };
  if (shown) return { kind: 'fruit', shown, p: prob[shown] };
  return { kind: 'search', shown: null };
}

let tipsFor = null;
// ---------- 外觀判斷 ----------
let qualityData = null;      // { bias, threshold, items: { id: { kind, states: [{ key, v }] } } }
let qualitySmooth = null;    // 即時模式：{ id, probs }

// 回傳該品項各外觀狀態的機率；「碰傷」「腐爛」先減掉校準值，避免把新鮮的誤判成壞掉
function judgeQuality(id, v) {
  const item = qualityData?.items[id];
  if (!item || !v) return null;
  const z = item.states.map((s) => {
    let d = 0;
    for (let i = 0; i < v.length; i++) d += s.v[i] * v[i];
    return d * LOGIT_SCALE - (qualityData.bias[s.key] ?? 0);
  });
  const max = Math.max(...z);
  const e = z.map((x) => Math.exp(x - max));
  const sum = e.reduce((a, b) => a + b, 0);
  return e.map((x) => x / sum);
}

// 「爛了沒」分數：分數 ≥ rot.threshold 就判為腐爛（門檻設在新鮮照片誤報約 3%）
function rotScore(v) {
  const r = qualityData?.rot;
  if (!r || !v) return null;
  let d = 0;
  for (let i = 0; i < v.length; i++) d += r.w[i] * v[i];
  return 20 * (d + r.b);
}

function updateQuality(id, v, live) {
  let probs = judgeQuality(id, v);
  if (!probs) return hideQuality();
  let rot = rotScore(v);
  const prev = live && qualitySmooth?.id === id ? qualitySmooth : null;
  if (prev) {
    probs = probs.map((p, i) => prev.probs[i] * (1 - Q_EMA) + p * Q_EMA);
    if (rot !== null) rot = prev.rot * (1 - Q_EMA) + rot * Q_EMA;
  }
  qualitySmooth = live ? { id, probs, rot } : null;
  const item = qualityData.items[id];
  const defs = item.kind === 'ripeness' ? QUALITY.ripeness[id] : QUALITY[item.kind];
  let state;
  if (rot !== null && rot >= qualityData.rot.threshold) {
    state = defs.find((s) => s.key === 'rotten');
  } else {
    const best = probs.indexOf(Math.max(...probs));
    // 不夠確定就不顯示，寧可不說也不要亂說
    if (probs[best] < qualityData.threshold) return hideQuality();
    state = defs.find((s) => s.key === item.states[best].key);
  }
  showQualityState(state);
}

function warnIfRotten(v, live) {
  let rot = rotScore(v);
  if (rot === null) return;
  if (live && qualitySmooth?.id === '*') rot = qualitySmooth.rot * (1 - Q_EMA) + rot * Q_EMA;
  qualitySmooth = live ? { id: '*', rot } : null;
  // 不知道品項時誤報的代價較高（可能對著桌子、牆壁），門檻提高：非蔬果照片誤報 2.8% → 1.0%，腐爛仍抓到約 37%
  if (rot >= qualityData.rot.threshold + ROT_UNKNOWN_MARGIN) showQualityState(QUALITY.general.find((s) => s.key === 'rotten'));
  else hideQuality();
}

function showQualityState(state) {
  const icon = { good: '👍', wait: '⏳', warn: '⚠️', bad: '🚫' }[state.verdict];
  els.quality.className = `quality ${state.verdict}`;
  els.quality.replaceChildren();
  const iconEl = Object.assign(document.createElement('span'), { className: 'q-icon', textContent: icon });
  const body = document.createElement('div');
  const title = Object.assign(document.createElement('b'), { textContent: `外觀判斷：${state.label}` });
  const advice = document.createTextNode(state.advice);
  const note = Object.assign(document.createElement('small'), { textContent: '　（只看外觀推測，僅供參考）' });
  body.append(title, advice, note);
  els.quality.append(iconEl, body);
  els.quality.hidden = false;
}

function hideQuality() {
  els.quality.hidden = true;
}

function showChoice(a, b) {
  hideQuality();
  els.price.hidden = true;
  els.speakBtn.hidden = true;
  const key = [a, b].sort().join('|');
  if (tipsFor === key) return;
  tipsFor = key;
  els.emoji.textContent = '🤔';
  els.name.textContent = '是哪一個？';
  els.meta.textContent = '這兩種很像，點選正確的那個（App 也會記住）';
  const wrap = document.createElement('div');
  wrap.className = 'choices';
  wrap.append(...[a, b].map(choiceButton));
  els.tips.replaceChildren(wrap);
}

function choiceButton(id) {
  const f = fruitById[id];
  const btn = document.createElement('button');
  btn.className = 'choice';
  const emoji = document.createElement('span');
  emoji.className = 'choice-emoji';
  emoji.textContent = f.emoji;
  const name = document.createElement('b');
  name.textContent = f.name;
  const cue = document.createElement('small');
  cue.textContent = f.cue;
  btn.append(emoji, name, cue);
  btn.onclick = () => pin(id);
  return btn;
}

// 生鮮大類（例如「魚」）：列出這類的所有品項，最可能的排前面
function showGroup(group, members) {
  hideQuality();
  els.price.hidden = true;
  els.speakBtn.hidden = true;
  const key = `group:${group}`;
  if (tipsFor === key) return;
  tipsFor = key;
  els.emoji.textContent = GROUPS[group].emoji;
  els.name.textContent = `看起來是${GROUPS[group].name}`;
  els.meta.textContent = '這類種類多、長得像，點選是哪一種（App 也會記住）';
  const wrap = document.createElement('div');
  wrap.className = 'choices';
  wrap.append(...members.map((c) => choiceButton(c.id)));
  els.tips.replaceChildren(wrap);
}

// ---------- 批發價（農業部開放資料，免費、不需金鑰；手機直接連線，沒網路就不顯示） ----------
const PRICE_API = {
  farm: 'https://data.moa.gov.tw/Service/OpenData/FromM/FarmTransData.aspx',
  fish: 'https://data.moa.gov.tw/Service/OpenData/FromM/AquaticTransData.aspx',
};
const PRICE_KEY = 'fp-price:';
const priceCache = new Map(); // 同一天內的查詢結果
const rocDate = (d, sep) => [d.getFullYear() - 1911, String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join(sep);
const daysAgo = (n) => new Date(Date.now() - n * 86400000);

// 把交易資料整理成「最近一個交易日的全台均價（依交易量加權）」與「之前幾天的均價」。rows：[{ date, name, price, volume }]
function summarizePrice(rows, rule) {
  const [, q, re] = rule;
  const rx = new RegExp(re ?? `^${q}(-|$)`);
  const byDate = new Map();
  for (const r of rows) {
    if (!r.name || !rx.test(r.name) || !(r.volume > 0) || !(r.price > 0)) continue;
    const d = byDate.get(r.date) ?? { sum: 0, vol: 0 };
    d.sum += r.price * r.volume;
    d.vol += r.volume;
    byDate.set(r.date, d);
  }
  const dates = [...byDate.keys()].sort();
  if (!dates.length) return null;
  const last = dates[dates.length - 1], cur = byDate.get(last);
  const before = dates.slice(0, -1).map((d) => byDate.get(d)).reduce((a, d) => ({ sum: a.sum + d.sum, vol: a.vol + d.vol }), { sum: 0, vol: 0 });
  return { date: last, price: cur.sum / cur.vol, prev: before.vol ? before.sum / before.vol : null };
}

async function fetchPriceRows(rule) {
  const [set, q] = rule;
  const today = rocDate(new Date(), '.');
  const key = `${set}:${q}`;
  if (priceCache.has(key)) return priceCache.get(key);
  try {
    const saved = JSON.parse(localStorage.getItem(PRICE_KEY + key));
    if (saved?.day === today) { priceCache.set(key, saved.rows); return saved.rows; }
  } catch {}
  let rows;
  if (set === 'farm') {
    // 依品名查詢（部分比對），近 10 天
    const url = `${PRICE_API.farm}?Crop=${encodeURIComponent(q)}&StartDate=${rocDate(daysAgo(10), '.')}&EndDate=${today}`;
    const data = await fetch(url, { signal: AbortSignal.timeout(10000) }).then((r) => r.json());
    rows = data.map((r) => ({ date: r['交易日期'], name: r['作物名稱'], price: r['平均價'], volume: r['交易量'] }));
  } else {
    // 漁產品不能依品名查詢，只抓近 4 天全部（約數百 KB），再自己篩選
    const url = `${PRICE_API.fish}?StartDate=${rocDate(daysAgo(4), '')}&EndDate=${rocDate(new Date(), '')}`;
    const data = await fetch(url, { signal: AbortSignal.timeout(15000) }).then((r) => r.json());
    rows = data.map((r) => ({ date: r['交易日期'], name: r['魚貨名稱'], price: +r['平均價'], volume: +r['交易量'] }));
  }
  priceCache.set(key, rows);
  // 漁產品整包太大，不存 localStorage
  if (set === 'farm') try { localStorage.setItem(PRICE_KEY + key, JSON.stringify({ day: today, rows })); } catch {}
  return rows;
}

async function showPrice(id) {
  els.price.hidden = true;
  const rule = PRICE_RULES[id];
  if (!rule) return;
  try {
    const s = summarizePrice(await fetchPriceRows(rule), rule);
    if (tipsFor !== id) return; // 查詢期間已換成別的品項
    els.price.replaceChildren();
    if (!s) {
      els.price.textContent = '💰 近期沒有批發交易（可能不是產季）';
    } else {
      const md = s.date.replace(/^(\d{3})\.?(\d{2})\.?(\d{2})$/, (_, y, m, d) => `${+m}/${+d}`);
      const change = s.prev ? Math.round((s.price / s.prev - 1) * 100) : 0;
      const trend = !s.prev || Math.abs(change) < 5 ? '' : `・比前幾天${change > 0 ? '貴' : '便宜'} ${Math.abs(change)}%`;
      const b = Object.assign(document.createElement('b'), { textContent: `NT$${Math.round(s.price)}／公斤` });
      const note = Object.assign(document.createElement('small'), { textContent: '　批發價，零售通常較高' });
      els.price.append(`💰 批發均價 `, b, `（${md}，全台市場）${trend}`, note);
    }
    els.price.hidden = false;
  } catch (err) {
    console.warn('批發價查詢失敗', err); // 沒網路或資料來源暫停：不顯示就好
  }
}

function showFruit(id, metaHtml) {
  const f = fruitById[id];
  els.emoji.textContent = f.emoji;
  els.name.textContent = f.name;
  els.meta.innerHTML = `${metaHtml}・產季 ${f.season}${inSeason(f.season, thisMonth) ? '（<b>現在當季</b>）' : ''}`;
  els.speakBtn.hidden = !('speechSynthesis' in window);
  if (tipsFor === id) return;
  tipsFor = id;
  stopSpeaking();
  showPrice(id);
  els.tips.replaceChildren(
    ...(f.checklist ? [checklist(f)] : []),
    ...Object.entries(TIP_LABELS)
      .filter(([key]) => f.tips[key]?.length)
      .map(([key, label]) => {
        const group = document.createElement('div');
        group.className = `tip-group ${key}`;
        const h = document.createElement('h4');
        h.textContent = label;
        const ul = document.createElement('ul');
        for (const t of f.tips[key]) {
          const li = document.createElement('li');
          li.textContent = t;
          ul.append(li);
        }
        group.append(h, ul);
        return group;
      }),
    disclaimer(f),
  );
}

// 生鮮的「買之前檢查」：App 不判斷好壞，讓使用者自己逐項對照
function checklist(f) {
  const group = document.createElement('div');
  group.className = 'tip-group checklist';
  const h = document.createElement('h4');
  h.textContent = '✅ 買之前自己檢查（App 不判斷生鮮的新鮮度）';
  const ul = document.createElement('ul');
  for (const t of f.checklist) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    const box = Object.assign(document.createElement('input'), { type: 'checkbox' });
    label.append(box, ` ${t}`);
    li.append(label);
    ul.append(li);
  }
  const dateBtn = Object.assign(document.createElement('button'), { className: 'btn small date-btn', type: 'button', textContent: '📅 用鏡頭讀包裝上的日期' });
  const dateOut = Object.assign(document.createElement('div'), { className: 'date-out' });
  dateOut.setAttribute('role', 'status');
  dateBtn.onclick = () => readDate(dateOut, dateBtn);
  group.append(h, ul, dateBtn, dateOut);
  return group;
}

// ---------- 讀包裝日期（Tesseract.js 文字辨識：繁體中文＋英數字，約 9MB） ----------
// 模型載入後趁有網路時先請 sw.js 預存這些檔案，在市場沒網路時第一次按也能用（省流量模式不預存）
function prefetchOcr() {
  if (navigator.connection?.saveData) return;
  navigator.serviceWorker?.ready.then((reg) => reg.active?.postMessage('prefetch-ocr')).catch(() => {});
}
const TESS_DIR = new URL('vendor/tesseract-7.0.0/', location.href).href;
let ocrWorker = null;
function loadScript(src) {
  return new Promise((resolve, reject) => {
    const el = Object.assign(document.createElement('script'), { src, onload: resolve, onerror: () => reject(new Error('程式庫下載失敗')) });
    document.head.append(el);
  });
}
async function getOcr() {
  ocrWorker ??= (async () => {
    if (!window.Tesseract) await loadScript(`${TESS_DIR}tesseract.min.js`);
    // workerBlobURL: false：worker 直接從網址載入，它下載的檔案才會經過 sw.js（離線時從快取拿）
    const worker = await Tesseract.createWorker(['chi_tra', 'eng'], 1, {
      workerPath: `${TESS_DIR}worker.min.js`, corePath: `${TESS_DIR}tesseract-core-simd-lstm.wasm.js`,
      langPath: TESS_DIR.replace(/\/$/, ''), workerBlobURL: false,
    });
    // 不限定字元：實測限定字元集反而會把其他字讀成亂碼
    return worker;
  })().catch((err) => { ocrWorker = null; throw err; });
  return ocrWorker;
}
// 要辨識的畫面：照片模式用整張照片；相機模式用對準框裡的畫面（原始解析度，小字才讀得到）
function dateImage() {
  if (!els.still.hidden) return els.still;
  const v = els.video;
  if (!v.videoWidth) return null;
  const box = v.getBoundingClientRect(), r = els.reticle.getBoundingClientRect();
  const scale = Math.max(box.width / v.videoWidth, box.height / v.videoHeight);
  const offX = (box.width - v.videoWidth * scale) / 2 + box.left, offY = (box.height - v.videoHeight * scale) / 2 + box.top;
  const size = r.width / scale;
  const c = document.createElement('canvas');
  c.width = c.height = Math.round(Math.min(size * 2, 1600)); // 小字放大兩倍比較好認
  c.getContext('2d').drawImage(v, (r.left - offX) / scale, (r.top - offY) / scale, size, size, 0, 0, c.width, c.height);
  return c;
}
// 從辨識出的文字找日期：2026.11.30、2026/11/30、26-11-30、115.11.30（民國年）、20261130
function findDates(text, today = new Date()) {
  const found = new Map();
  const add = (y, m, d) => {
    y = +y; m = +m; d = +d;
    if (y < 100) y += 2000; else if (y < 200) y += 1911; // 兩位數西元年、三位數民國年
    const date = new Date(y, m - 1, d);
    if (y < today.getFullYear() - 3 || y > today.getFullYear() + 5 || date.getMonth() !== m - 1 || date.getDate() !== d) return;
    found.set(date.getTime(), date);
  };
  for (const m of text.matchAll(/(?<!\d)(\d{2,4})\s?[./-]\s?(\d{1,2})\s?[./-]\s?(\d{1,2})(?!\d)/g)) add(m[1], m[2], m[3]);
  for (const m of text.matchAll(/(?<!\d)(20\d{2})(\d{2})(\d{2})(?!\d)/g)) add(m[1], m[2], m[3]);
  return [...found.values()].sort((a, b) => a - b);
}
// 日期旁邊的字：分辨有效期限與製造日期
const EXP_RE = /有效|保存期限|到期|賞味|期限|EXP|BB/i;
const MFG_RE = /製造|生產|包裝|出廠|MFG|PKD/i;
function labelDates(text, today = new Date()) {
  const out = [];
  let pending = null; // 上一行只有「有效日期：」沒有日期時，套用到下一行
  for (const line of text.split(/\n+/)) {
    const flat = line.replace(/(\d+)\s*年\s*(\d+)\s*月\s*(\d+)\s*日?/g, '$1.$2.$3');
    const dates = findDates(flat, today);
    const plain = line.replace(/\s+/g, ''); // 中文辨識結果字和字之間常有空格（「有 效 日 期」）
    const kind = EXP_RE.test(plain) ? 'exp' : MFG_RE.test(plain) ? 'mfg' : null;
    if (!dates.length) { pending = kind; continue; }
    // 同一行有兩個日期、標籤卻只有一個時分不出來，就不標
    for (const date of dates) out.push({ date, kind: dates.length === 1 ? kind ?? pending : null });
    pending = null;
  }
  const seen = new Map();
  for (const d of out) if (!seen.has(+d.date) || d.kind) seen.set(+d.date, d);
  return [...seen.values()].sort((a, b) => a.date - b.date);
}

async function readDate(out, btn) {
  const img = dateImage();
  if (!img) return;
  btn.disabled = true;
  out.textContent = '讀取中…';
  try {
    const { data } = await (await getOcr()).recognize(img);
    const found = labelDates(data.text);
    const dates = found.map((d) => d.date);
    if (!dates.length) {
      out.textContent = '沒讀到日期。把日期移到框框中間、靠近一點並對焦清楚，再試一次。';
      return;
    }
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const fmt = (d) => `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
    const days = (d) => Math.round((d - today) / 86400000);
    const rel = (n) => (n > 0 ? `還有 ${n} 天` : n === 0 ? '就是今天' : `已過 ${-n} 天`);
    // 有標「有效日期」就用它；沒有的話，最晚的日期通常是有效期限
    const exps = found.filter((d) => d.kind === 'exp');
    const pool = exps.length ? exps : found;
    const n = days(pool[pool.length - 1].date);
    const verdict = n < 0 ? '🚫 已經過期，不要買' : n <= 1 ? '⚠️ 快到期了，要買就今天煮' : '👍 日期還沒到';
    const label = { exp: '有效期限 ', mfg: '製造日期 ' };
    out.textContent = [
      verdict,
      `讀到：${found.map((d) => `${label[d.kind] ?? ''}${fmt(d.date)}（${rel(days(d.date))}）`).join('、')}`,
      !exps.length && dates.length > 1 && '沒看到「有效日期」字樣，以最晚的日期當有效期限。',
      '數字可能讀錯，請再用眼睛確認一次。',
    ].filter(Boolean).join('\n');
  } catch (err) {
    console.error(err);
    out.textContent = `讀取失敗：${err.message}`;
  } finally {
    btn.disabled = false;
  }
}

function disclaimer(f) {
  const p = document.createElement('p');
  p.className = 'disclaimer';
  p.textContent = f?.group
    ? '挑選技巧依一般常識整理，僅供參考。生鮮請以聞、摸與包裝標示（日期、冷藏）為準，有異味或黏滑就不要買；除了標示可生食的產品，都要煮熟再吃。'
    : '挑選技巧依一般常識整理，僅供參考；辨識結果也可能出錯，請以實際觀察為準。';
  return p;
}

// ---------- 語音：唸出品項、外觀判斷與挑選重點（在市場兩手拿東西時用） ----------
function speechText(f) {
  const parts = [f.name];
  if (!els.quality.hidden) parts.push(els.quality.querySelector('b')?.textContent.replace('外觀判斷：', '外觀看起來') ?? '');
  if (f.checklist) parts.push(`買之前檢查：${f.checklist.join('；')}`);
  else if (f.tips.look?.length) parts.push(`挑選重點：${f.tips.look.slice(0, 2).join('；')}`);
  if (f.tips.avoid?.length) parts.push(`避開：${f.tips.avoid[0]}`);
  return parts.filter(Boolean).join('。');
}
function stopSpeaking() {
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  els.speakBtn.textContent = '🔊';
}
els.speakBtn.onclick = () => {
  const f = fruitById[tipsFor];
  if (!f) return;
  if (speechSynthesis.speaking) return stopSpeaking();
  const u = new SpeechSynthesisUtterance(speechText(f).replace(/[（）]/g, '，'));
  u.lang = 'zh-TW';
  const voices = speechSynthesis.getVoices();
  u.voice = voices.find((v) => v.lang === 'zh-TW') ?? voices.find((v) => /^zh/.test(v.lang)) ?? null;
  u.rate = 1.05;
  u.onend = u.onerror = () => { els.speakBtn.textContent = '🔊'; };
  els.speakBtn.textContent = '⏹';
  speechSynthesis.speak(u);
};

function showSearching(live) {
  tipsFor = null;
  els.price.hidden = true;
  els.speakBtn.hidden = true;
  stopSpeaking();
  hideQuality();
  els.emoji.textContent = '🔍';
  els.name.textContent = live ? '把食材放進框框裡' : '認不太出來';
  els.meta.textContent = live ? '對準一種食材、光線充足會更準' : '可以點下方候選，或手動選擇';
  const p = document.createElement('p');
  p.className = 'hint';
  p.textContent = '小提醒：一次對準一種食材，盡量讓它佔滿框框。認錯的話，點上面的候選或「手動選擇」。';
  els.tips.replaceChildren(p);
}

function renderChips(cands) {
  const chips = cands.map((c) => {
    const b = document.createElement('button');
    b.className = 'chip' + (c.id === shown ? ' active' : '');
    b.textContent = `${fruitById[c.id].emoji} ${fruitById[c.id].name} ${Math.round(c.p * 100)}%`;
    b.onclick = () => pin(c.id);
    return b;
  });
  els.chips.replaceChildren(...chips);
}

// 點候選或二選一：畫面就是這個蔬果，自動記住。
// 從清單選（fromList）：可能只是想查挑法、鏡頭沒對準，所以改成讓使用者自己按「記住」。
function pin(id, fromList = false) {
  pinned = id;
  shown = id;
  document.body.classList.add('found');
  const learnedMsg = '手動選擇・已記住這個畫面，下次會更準';
  showFruit(id, !fromList && learn(id) ? learnedMsg : '手動選擇');
  updateQuality(id, lastEmbedding, false);
  const back = document.createElement('button');
  back.className = 'chip';
  back.textContent = '↺ 重新辨識';
  back.onclick = unpin;
  const chips = [back];
  if (fromList && lastEmbedding) {
    const remember = document.createElement('button');
    remember.className = 'chip';
    remember.textContent = `📌 記住這個畫面是${fruitById[id].name}`;
    remember.onclick = () => {
      if (learn(id)) showFruit(id, learnedMsg);
      remember.remove();
    };
    chips.push(remember);
  }
  els.chips.replaceChildren(...chips);
  els.sheet.classList.remove('collapsed');
}

function unpin() {
  pinned = null;
  shown = null;
  ema = null;
  if (!els.still.hidden) return backToCamera();
  showSearching(true);
  els.chips.replaceChildren();
  scheduleLoop();
}

function setPaused(value) {
  paused = value;
  els.pauseBtn.textContent = paused ? '▶ 繼續' : '⏸ 暫停';
  if (paused) els.video.pause(); else els.video.play();
  setStatus(paused ? '已暫停' : readyLabel());
}

function backToCamera() {
  photoRequest++;
  els.still.hidden = true;
  URL.revokeObjectURL(els.still.src);
  pinned = null;
  shown = null;
  ema = null;
  document.body.classList.toggle('live', !!stream);
  if (!stream) {
    els.sheet.hidden = true;
    els.intro.hidden = false;
    return;
  }
  setPaused(false);
  showSearching(true);
  els.chips.replaceChildren();
  scheduleLoop();
}

async function analyzeFile(file) {
  if (!file) return;
  els.intro.hidden = true;
  els.sheet.hidden = false;
  document.body.classList.remove('live');
  // 連續選照片時，只採用最後一張的結果
  const req = ++photoRequest;
  const url = URL.createObjectURL(file);
  if (els.still.src) URL.revokeObjectURL(els.still.src);
  els.still.src = url;
  els.still.hidden = false;
  els.pauseBtn.textContent = stream ? '📷 回到相機' : '↩ 返回';
  pinned = null;
  shown = null;
  tipsFor = null;
  els.emoji.textContent = '⏳';
  els.name.textContent = '分析照片中…';
  els.meta.textContent = '';
  els.tips.replaceChildren();
  els.chips.replaceChildren();
  try {
    await loadModel();
    if (req !== photoRequest) return;
    const image = await loadPhoto(url);
    let v = await embed(image);
    if (MULTI_VIEW) v = averageEmbeddings(v, await embed(await centerCrop(image)));
    const probs = classify(v);
    if (req !== photoRequest) return;
    render(probs, false);
    if (shown && tipsFor === shown) updateQuality(shown, v, false);
    setStatus('照片模式');
  } catch (err) {
    if (req !== photoRequest) return;
    console.error(err);
    els.name.textContent = '照片分析失敗';
    els.meta.textContent = err.message;
  }
}

// ---------- 事件 ----------

// resumed：網頁被瀏覽器強制關掉後重開，自動恢復
async function startLive(resumed = false) {
  els.startBtn.disabled = true;
  els.introMsg.textContent = resumed ? '正在恢復相機…' : '';
  try {
    await startCamera();
    els.introMsg.textContent = '相機已開啟，正在準備辨識模型…';
    await loadModel();
    els.intro.hidden = true;
    els.sheet.hidden = false;
    document.body.classList.add('live');
    showSearching(true);
    if (resumed) els.meta.textContent = '剛剛被瀏覽器中斷，已自動恢復';
    scheduleLoop();
  } catch (err) {
    console.error(err);
    session(LIVE_KEY, null);
    // 模型下載失敗時先關掉相機省電，按鈕可以重試
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    els.startBtn.disabled = false;
    els.introMsg.textContent = err.modelFailed
      ? `${err.message}（按「開啟相機」重試）`
      : err.name === 'NotAllowedError'
        ? (resumed ? '請按「開啟相機」繼續。' : '相機權限被拒絕了，請到瀏覽器設定允許相機，或改用「從相簿選照片」。')
        : `無法開始：${err.message}`;
    if (!err.modelFailed) setStatus('未啟動');
  }
}

els.startBtn.onclick = () => startLive();

for (const input of [$('fileInput'), $('fileInput2')]) {
  input.onchange = () => { analyzeFile(input.files[0]); input.value = ''; };
}

els.pauseBtn.onclick = () => {
  if (!els.still.hidden) return backToCamera();
  setPaused(!paused);
};

els.handle.onclick = () => els.sheet.classList.toggle('collapsed');

// 輕量模式時，點狀態列可以改回完整模式（重新載入網頁，相機會自動恢復）
els.status.onclick = () => {
  if (!session(LITE_KEY)) return;
  if (!confirm('要改回完整模式嗎？辨識比較準，但比較耗手機資源。')) return;
  session(LITE_KEY, null);
  session(CPU_KEY, null);
  location.reload();
};

els.listBtn.onclick = () => {
  search.value = '';
  filterList('');
  els.dialog.showModal();
};
els.grid.replaceChildren(...[['水果', FRUITS], ['蔬菜', VEGETABLES], ['魚、海鮮、肉、蛋、豆製品', PROTEINS]].flatMap(([title, items]) => {
  const h = document.createElement('h4');
  h.textContent = title;
  return [h, ...items.map((f) => {
    const b = document.createElement('button');
    b.value = f.id;
    b.dataset.name = f.name;
    const peak = inSeason(f.season, thisMonth);
    if (peak) b.dataset.peak = '1';
    b.innerHTML = `<span>${f.emoji}</span>${f.name}${peak ? '<small class="peak">當季</small>' : ''}`;
    return b;
  })];
}));

// 清單搜尋：名稱包含輸入的字就顯示；都找不到時提供「上網查怎麼挑」。勾了「只看現在當季」就只顯示盛產期的品項
const search = $('fruitSearch');
function filterList(term) {
  const q = term.trim();
  const peakOnly = !!$('seasonOnly')?.checked;
  let shownCount = 0;
  let heading = null, headingHasItems = false;
  for (const el of els.grid.children) {
    if (el.tagName === 'H4') {
      if (heading) heading.hidden = !headingHasItems;
      heading = el;
      headingHasItems = false;
      continue;
    }
    const match = (!q || el.dataset.name.includes(q)) && (!peakOnly || !!el.dataset.peak);
    el.hidden = !match;
    if (match) { shownCount++; headingHasItems = true; }
  }
  if (heading) heading.hidden = !headingHasItems;
  $('searchEmpty').hidden = shownCount > 0 || !q;
  $('searchTerm').textContent = q;
  $('searchWeb').href = `https://www.google.com/search?q=${encodeURIComponent(`${q} 怎麼挑`)}`;
}
search.addEventListener('input', () => filterList(search.value));
$('seasonMonth').textContent = `${thisMonth} 月`;
$('seasonOnly').addEventListener('change', () => filterList(search.value));
// 在搜尋框按 Enter：只剩一個結果就直接選它，不要送出表單
search.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const visible = [...els.grid.querySelectorAll('button:not([hidden])')];
  if (visible.length === 1) els.dialog.close(visible[0].value);
});
els.dialog.addEventListener('close', () => {
  const value = els.dialog.returnValue;
  if (fruitById[value]) pin(value, true);
  if (value === 'reset' && confirm('要清除所有教過的畫面嗎？')) {
    protos = {};
    try {
      Object.keys(localStorage).filter((k) => k.startsWith(PROTO_KEY)).forEach((k) => localStorage.removeItem(k));
    } catch {}
  }
  els.dialog.returnValue = '';
});


// ---------- 問 AI（選用）：使用者自己的 Google AI Studio 免費金鑰，只存在這支手機 ----------
// 金鑰只會送到 generativelanguage.googleapis.com；沒設定金鑰就不顯示按鈕。
const AI_KEY = 'fp-ai-key';
const AI_MODEL_KEY = 'fp-ai-model';
const AI_API = 'https://generativelanguage.googleapis.com/v1beta';
const AI_FALLBACK_MODEL = 'gemini-2.5-flash';
const aiEls = { btn: $('aiBtn'), out: $('aiOut'), dialog: $('aiDialog'), key: $('aiKeyInput'), msg: $('aiKeyMsg') };
const getAiKey = () => { try { return localStorage.getItem(AI_KEY) || ''; } catch { return ''; } };
function refreshAiButton() { aiEls.btn.hidden = !getAiKey(); }

// 自動挑可用的 Flash 模型（Google 會推出新版本，寫死名稱容易失效），結果存起來，失效時再重新挑
function pickAiModel(models) {
  const ok = models.filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''))
    .filter((n) => /^gemini-[\d.]+-flash$/.test(n) || /^gemini-[\d.]+-flash-latest$/.test(n) || n === 'gemini-flash-latest');
  const ver = (n) => parseFloat(n.match(/gemini-([\d.]+)/)?.[1] ?? '0');
  ok.sort((a, b) => ver(b) - ver(a) || a.length - b.length);
  return ok[0] ?? null;
}
async function aiModel(key, refresh = false) {
  if (!refresh) try { const saved = localStorage.getItem(AI_MODEL_KEY); if (saved) return saved; } catch {}
  let model = AI_FALLBACK_MODEL;
  try {
    const res = await fetch(`${AI_API}/models?pageSize=200`, { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(10000) });
    if (res.ok) model = pickAiModel((await res.json()).models ?? []) ?? model;
  } catch {}
  try { localStorage.setItem(AI_MODEL_KEY, model); } catch {}
  return model;
}

const AI_SCHEMA = {
  type: 'OBJECT',
  properties: {
    item: { type: 'STRING', description: '畫面主體是什麼食材（繁體中文常用名稱）；看不出來就填「不確定」' },
    confidence: { type: 'STRING', enum: ['高', '中', '低'] },
    verdict: { type: 'STRING', enum: ['good', 'warn', 'bad', 'unknown'], description: '外觀看起來適不適合買' },
    condition: { type: 'STRING', description: '一兩句描述看到的外觀狀況（顏色、斑點、碰傷、新鮮度、熟度）' },
    label: { type: 'STRING', description: '畫面中包裝標籤上讀到的重點（品名、有效日期、製造日期、重量、價格、產地）；沒有標籤就空字串' },
    tips: { type: 'ARRAY', items: { type: 'STRING' }, description: '2 到 4 條針對這個食材、這個畫面的挑選建議' },
  },
  required: ['item', 'confidence', 'verdict', 'condition', 'label', 'tips'],
};

// AI 用的畫面：相機模式取整個畫面（比對準框多一點背景，方便看標籤），照片模式用整張照片；長邊縮到 1024
function aiImage() {
  const src = !els.still.hidden ? els.still : els.video;
  const w = src.naturalWidth || src.videoWidth, h = src.naturalHeight || src.videoHeight;
  if (!w || !h) return null;
  const k = Math.min(1, 1024 / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.85).split(',')[1];
}

function aiPrompt(guess) {
  const today = new Date().toLocaleDateString('zh-TW');
  return [
    '你是台灣傳統市場與超市的挑菜助手，使用者正拿手機對著要買的食材（蔬果、魚、海鮮、肉、蛋、豆製品或包裝食品）。',
    '請看照片判斷：這是什麼、外觀狀況、適不適合買，並給具體的挑選建議。只根據照片看得到的內容回答，看不清楚就說不確定，不要猜。',
    `今天是 ${today}；如果有包裝標籤，請讀出日期並說明離有效期限還有幾天。`,
    '生鮮肉品、海鮮只能從外觀提醒注意事項，要提醒使用者以氣味、觸感與標示為準。',
    guess ? `（手機上的小模型猜測是「${guess}」，可能是錯的，僅供參考。）` : '',
    '用繁體中文回答。',
  ].filter(Boolean).join('\n');
}

// 呼叫 Gemini，回傳解析好的 JSON；錯誤轉成看得懂的訊息
async function askGemini(key, image, guess, retry = true) {
  const model = await aiModel(key);
  const res = await fetch(`${AI_API}/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    signal: AbortSignal.timeout(45000),
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: aiPrompt(guess) }, { inline_data: { mime_type: 'image/jpeg', data: image } }] }],
      generationConfig: { responseMimeType: 'application/json', responseSchema: AI_SCHEMA, temperature: 0.2 },
    }),
  });
  if (res.status === 404 && retry) { await aiModel(key, true); return askGemini(key, image, guess, false); } // 模型下架：重新挑
  if (!res.ok) {
    const detail = await res.json().catch(() => null);
    const msg = detail?.error?.message ?? '';
    if (res.status === 400 && /api key/i.test(msg)) throw new Error('金鑰無效，請到設定重新貼上');
    if (res.status === 403) throw new Error('這把金鑰沒有權限使用 Gemini API（請確認是在 AI Studio 建立的）');
    if (res.status === 429) throw new Error('免費額度暫時用完了，等一下再試（每分鐘、每天都有次數上限）');
    throw new Error(`AI 服務錯誤（${res.status}）${msg ? `：${msg.slice(0, 80)}` : ''}`);
  }
  return parseAiResponse(await res.json());
}

function parseAiResponse(data) {
  const cand = data?.candidates?.[0];
  if (!cand) throw new Error(data?.promptFeedback?.blockReason ? 'AI 拒絕回答這張圖' : 'AI 沒有回應');
  const text = (cand.content?.parts ?? []).map((p) => p.text ?? '').join('');
  let r;
  try { r = JSON.parse(text); } catch { throw new Error('AI 回應的格式看不懂，再試一次'); }
  return {
    item: String(r.item ?? '不確定'), confidence: String(r.confidence ?? '低'),
    verdict: ['good', 'warn', 'bad'].includes(r.verdict) ? r.verdict : 'unknown',
    condition: String(r.condition ?? ''), label: String(r.label ?? ''),
    tips: Array.isArray(r.tips) ? r.tips.map(String).slice(0, 5) : [],
  };
}

// AI 說的品名對到清單裡的哪一項（「香蕉」→ banana；「台灣鯛」→ tilapia）
function matchItem(name) {
  const n = name.replace(/[\s（）()]/g, '');
  if (!n || n === '不確定') return null;
  let best = null;
  for (const f of Object.values(fruitById)) {
    for (const alias of f.name.split(/[／（）]/).map((s) => s.trim()).filter((s) => s.length >= 2)) {
      if ((n.includes(alias) || alias.includes(n)) && (!best || alias.length > best.len)) best = { id: f.id, len: alias.length };
    }
  }
  return best?.id ?? null;
}

function renderAi(r) {
  aiEls.out.replaceChildren();
  const icon = { good: '👍', warn: '⚠️', bad: '🚫', unknown: '🤖' }[r.verdict];
  const head = Object.assign(document.createElement('b'), { textContent: `${icon} AI：${r.item}（信心${r.confidence}）` });
  const close = Object.assign(document.createElement('button'), { type: 'button', className: 'ai-close', textContent: '✕', ariaLabel: '關閉 AI 回答' });
  close.onclick = () => { aiEls.out.hidden = true; };
  const parts = [head, close];
  if (r.condition) parts.push(Object.assign(document.createElement('p'), { textContent: r.condition }));
  if (r.label) parts.push(Object.assign(document.createElement('p'), { className: 'ai-label', textContent: `🏷 ${r.label}` }));
  if (r.tips.length) {
    const ul = document.createElement('ul');
    for (const t of r.tips) ul.append(Object.assign(document.createElement('li'), { textContent: t }));
    parts.push(ul);
  }
  const id = matchItem(r.item);
  if (id && id !== tipsFor) {
    const go = Object.assign(document.createElement('button'), { type: 'button', className: 'chip', textContent: `看${fruitById[id].name}的挑法` });
    go.onclick = () => { pin(id, true); go.remove(); };
    parts.push(go);
  }
  parts.push(Object.assign(document.createElement('small'), { textContent: 'AI 判斷，可能出錯，僅供參考；生鮮請以氣味、觸感與標示為準。' }));
  aiEls.out.className = `ai-out ${r.verdict}`;
  aiEls.out.append(...parts);
  aiEls.out.hidden = false;
}

aiEls.btn.onclick = async () => {
  const key = getAiKey();
  const image = aiImage();
  if (!key || !image) return;
  aiEls.btn.disabled = true;
  aiEls.out.className = 'ai-out';
  aiEls.out.textContent = '🤖 AI 看圖中…（約 2–10 秒）';
  aiEls.out.hidden = false;
  try {
    renderAi(await askGemini(key, image, fruitById[tipsFor]?.name ?? ''));
  } catch (err) {
    console.warn(err);
    aiEls.out.textContent = `🤖 ${err.name === 'TimeoutError' ? 'AI 太久沒回應，請再試一次' : err instanceof TypeError ? '連不上 AI（可能沒有網路）' : err.message}`;
  } finally {
    aiEls.btn.disabled = false;
  }
};

// 設定金鑰
$('aiSetupBtn').onclick = () => {
  aiEls.key.value = '';
  aiEls.key.placeholder = getAiKey() ? `已設定（…${getAiKey().slice(-4)}），貼上新的會取代` : '貼上 API 金鑰';
  aiEls.msg.textContent = '';
  els.dialog.close();
  aiEls.dialog.showModal();
};
$('aiSaveBtn').onclick = async () => {
  const key = aiEls.key.value.trim();
  if (!key) { aiEls.msg.textContent = '請先貼上金鑰'; return; }
  aiEls.msg.textContent = '確認金鑰中…';
  try {
    const res = await fetch(`${AI_API}/models?pageSize=200`, { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) { aiEls.msg.textContent = res.status === 400 || res.status === 403 ? '這把金鑰不能用，請確認有完整複製' : `確認失敗（${res.status}），稍後再試`; return; }
    const model = pickAiModel((await res.json()).models ?? []) ?? AI_FALLBACK_MODEL;
    localStorage.setItem(AI_KEY, key);
    localStorage.setItem(AI_MODEL_KEY, model);
    aiEls.msg.textContent = `✅ 已儲存（使用 ${model}）`;
    refreshAiButton();
    setTimeout(() => aiEls.dialog.close(), 900);
  } catch (err) {
    aiEls.msg.textContent = err instanceof TypeError || err.name === 'TimeoutError' ? '連不上 Google（可能沒有網路）' : `無法儲存：${err.message}`;
  }
};
$('aiClearBtn').onclick = () => {
  try { localStorage.removeItem(AI_KEY); localStorage.removeItem(AI_MODEL_KEY); } catch {}
  aiEls.msg.textContent = '已刪除這支手機上的金鑰';
  aiEls.out.hidden = true;
  refreshAiButton();
};
refreshAiButton();

// 匯出教過的畫面（只有影像特徵數值，不含照片），寄給開發者併入訓練、改進辨識（見 tools/train.mjs）
$('exportBtn').onclick = () => {
  const count = Object.values(protos).reduce((n, list) => n + list.length, 0);
  if (!modelId || !count) {
    alert('還沒有教過的畫面。辨識時點候選、二選一，或在清單選了之後按「記住這個畫面」，就會累積起來。');
    return;
  }
  const data = {
    app: 'fruit-picker', format: 1, model: modelId, exportedAt: new Date().toISOString(),
    protos: Object.fromEntries(Object.entries(protos).map(([id, list]) => [id, list.map(encodeVec)])),
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: `fruit-picker-taught-${new Date().toISOString().slice(0, 10)}.json` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  setStatus(`已匯出 ${count} 個畫面`);
};

// 「正常離開」的標記：重新整理、關閉分頁會觸發 pagehide；切到別的 App 會觸發 visibilitychange。
// 在背景被系統回收是正常現象，不算當機；只有使用中突然被關掉（多半是記憶體不足）才沒有這個標記。
document.addEventListener('visibilitychange', async () => {
  if (document.hidden) {
    session(CLEAN_KEY, '1');
    return;
  }
  session(CLEAN_KEY, null);
  await ensureCamera();
  scheduleLoop();
});
addEventListener('pagehide', () => session(CLEAN_KEY, '1'));
addEventListener('pageshow', () => session(CLEAN_KEY, null));

setStatus('準備中');

// 離線快取（見 sw.js；需要 https 或 localhost）
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch((err) => console.warn('離線快取無法啟用', err));
}

// 上次相機還開著就自動恢復；若是異常結束（多半是記憶體不足），改用較省資源的 CPU 模式
if (session(LIVE_KEY)) {
  const crashed = !session(CLEAN_KEY);
  if (crashed) {
    session(CPU_KEY, '1');
    session(LITE_KEY, '1');
  }
  session(CLEAN_KEY, null);
  startLive(crashed);
}
