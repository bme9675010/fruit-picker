// 讀包裝日期（Tesseract.js 文字辨識：繁體中文＋英數字，約 9MB）。由 app.js 呼叫 prefetchOcr、readDate。
// 模型載入後趁有網路時先請 sw.js 預存這些檔案，在市場沒網路時第一次按也能用（省流量模式不預存）
export function prefetchOcr() {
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
// 從辨識出的文字找日期：2026.11.30、2026/11/30、26-11-30、115.11.30（民國年）、20261130
export function findDates(text, today = new Date()) {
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
export function labelDates(text, today = new Date()) {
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

// 讀 img（canvas 或 img）上的日期，結果寫進 out；回傳一行摘要（給購物紀錄），讀不到回傳 null
export async function readDate(out, btn, img) {
  if (!img) return null;
  btn.disabled = true;
  out.textContent = '讀取中…';
  try {
    const { data } = await (await getOcr()).recognize(img);
    const found = labelDates(data.text);
    const dates = found.map((d) => d.date);
    if (!dates.length) {
      out.textContent = '沒讀到日期。把日期移到框框中間、靠近一點並對焦清楚，再試一次。';
      return null;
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
    return `${verdict}（${found.map((d) => `${label[d.kind] ?? ''}${fmt(d.date)}`).join('、')}）`;
  } catch (err) {
    console.error(err);
    out.textContent = `讀取失敗：${err.message}`;
    return null;
  } finally {
    btn.disabled = false;
  }
}
