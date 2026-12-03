// 畫面上方的通知列：有新版本、太久沒備份、iPhone 要加到主畫面。另外向瀏覽器申請「永久保存」資料。
// 由 app.js 呼叫 initNotice。
import { countFrames, LAST_BACKUP_KEY } from './backup.js';
import { loadHistory } from './history.js';
import { getAiKey } from './ai.js';

const DAY = 24 * 60 * 60 * 1000;
const SNOOZE_KEY = 'fp-backup-snooze';   // 按 ✕ 之後幾天內不再提醒備份
const A2HS_KEY = 'fp-a2hs-dismissed';    // iPhone「加到主畫面」提示看過了
const CHECK_EVERY_MS = 30 * 60 * 1000;   // 回到 App 時，距離上次檢查超過 30 分鐘才再查新版本
const VERSION_FILES = ['./', 'app.js', 'embeddings-s1.json', 'embeddings.json'];
const $ = (id) => document.getElementById(id);
const read = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };
const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

// 純函式：該不該提醒備份。教了新畫面一週沒備份、或任何資料一個月沒備份才提醒；按掉後 3 天內不再提醒
export function needsBackupReminder({ frames, history, last, snoozedUntil = 0, now }) {
  if (now < snoozedUntil) return false;
  if (!frames && history < 10) return false;
  const days = last?.t ? (now - last.t) / DAY : Infinity;
  if (frames > (last?.frames ?? 0) && days >= 7) return true;
  return days >= 30;
}

// 純函式：檔案版本（ETag 或 Last-Modified）不一樣的就是有更新；任一邊沒有版本資訊就不算
export function changedFiles(pairs) {
  const norm = (v) => (v ? v.replace(/^W\//, '') : null);
  return pairs.filter((p) => norm(p.cached) && norm(p.latest) && norm(p.cached) !== norm(p.latest)).map((p) => p.file);
}

export const isIos = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isStandalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;

let current = null; // 目前顯示的通知種類；新版本優先
const PRIORITY = { update: 3, a2hs: 2, backup: 1 };

function show(kind, text, actLabel, onAct, onClose) {
  if (current && PRIORITY[current] > PRIORITY[kind]) return;
  current = kind;
  const box = $('notice');
  $('noticeText').textContent = text;
  const act = $('noticeAct');
  act.hidden = !actLabel;
  act.textContent = actLabel ?? '';
  act.disabled = false;
  act.onclick = () => onAct?.(act);
  $('noticeClose').onclick = () => { hide(); onClose?.(); };
  box.hidden = false;
}
function hide() { $('notice').hidden = true; current = null; }

const versionOf = (res) => res?.headers?.get('etag') || res?.headers?.get('last-modified') || null;

async function checkForUpdate() {
  if (!navigator.onLine || !('caches' in window)) return;
  try {
    const pairs = await Promise.all(VERSION_FILES.map(async (file) => {
      const cached = await caches.match(file, { ignoreSearch: true });
      if (!cached) return { file, cached: null, latest: null };
      const res = await fetch(file, { method: 'HEAD', cache: 'no-store' });
      return { file, cached: versionOf(cached), latest: res.ok ? versionOf(res) : null };
    }));
    if (changedFiles(pairs).length) showUpdate();
  } catch {}
}

function showUpdate() {
  show('update', '🆕 有新版本（辨識或功能更新了）', '立即更新', async (btn) => {
    btn.disabled = true;
    btn.textContent = '更新中…';
    // 把快取裡的網頁與辨識資料換成最新版再重新載入（模型、程式庫的檔名含版本，不用重抓）
    try {
      for (const name of await caches.keys()) {
        if (!name.startsWith('fruit-picker-')) continue;
        const cache = await caches.open(name);
        for (const req of await cache.keys()) {
          const path = new URL(req.url).pathname;
          if (path.includes('/vendor/') || path.includes('/models/')) continue;
          const res = await fetch(req.url, { cache: 'no-store' }).catch(() => null);
          if (res?.ok) await cache.put(req, res);
        }
      }
    } catch {}
    location.reload();
  });
}

async function storageText() {
  const parts = [];
  try {
    if (navigator.storage?.persisted) {
      parts.push(await navigator.storage.persisted() ? '🔒 瀏覽器已同意永久保存這個 App 的資料。' : '⚠️ 瀏覽器還沒同意永久保存，空間不足或太久沒開時資料可能被清掉，記得定期備份。');
    }
  } catch {}
  if (isIos() && !isStandalone()) parts.push('📱 iPhone 的 Safari 會清掉 7 天沒開的網站資料：按分享鈕 →「加入主畫面」，從主畫面開就不會被清。');
  const last = read(LAST_BACKUP_KEY);
  parts.push(last?.t ? `上次備份：${new Date(last.t).toLocaleDateString('zh-TW')}（${Math.floor((Date.now() - last.t) / DAY)} 天前）` : '還沒有備份過。');
  return parts.join('\n');
}

function stats() {
  const models = {};
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith('fruit-protos:')) models[k] = JSON.parse(localStorage.getItem(k));
  } catch {}
  return { frames: countFrames(models), history: loadHistory().length, hasKey: !!getAiKey() };
}

// 有資料才申請永久保存（Chrome 依使用情況自動決定、Safari 17 以上支援；不會跳出詢問）
export async function requestPersist() {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch {}
}

// ctx：openBackup()（打開備份視窗）
export function initNotice(ctx) {
  const s = stats();
  const hasData = s.frames || s.history || s.hasKey;
  if (hasData) requestPersist();

  if (isIos() && !isStandalone() && hasData && !read(A2HS_KEY)) {
    show('a2hs', '📱 iPhone 的 Safari 會清掉 7 天沒開的網站資料（教過的畫面、購物紀錄、AI 金鑰）。按分享鈕 →「加入主畫面」，從主畫面開就不會被清。', '知道了',
      () => { write(A2HS_KEY, true); hide(); }, () => write(A2HS_KEY, true));
  } else if (needsBackupReminder({ ...s, last: read(LAST_BACKUP_KEY), snoozedUntil: read(SNOOZE_KEY) ?? 0, now: Date.now() })) {
    show('backup', `💾 ${s.frames ? `教過的畫面有 ${s.frames} 個，` : ''}一陣子沒備份了。備份到 Google Drive，換手機或資料被清掉也救得回來，每週訓練也用得到。`, '現在備份',
      async () => { hide(); ctx.openBackup(); $('storageInfo').textContent = await storageText(); }, () => write(SNOOZE_KEY, Date.now() + 3 * DAY));
  }

  // 備份視窗裡顯示保存狀態
  $('backupOpenBtn').addEventListener('click', async () => { $('storageInfo').textContent = await storageText(); });

  // 新版本：sw.js 換版（controllerchange）、sw.js 先用快取回應後發現網路上有新檔（'updated' 訊息）、或定期比對檔案版本
  if ('serviceWorker' in navigator) {
    const hadController = !!navigator.serviceWorker.controller;
    // 剛開頁面時換版不算（頁面本身已經是網路上的新檔），開了一陣子才換版代表畫面上還是舊程式
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController && performance.now() > 15000) showUpdate(); });
    navigator.serviceWorker.addEventListener('message', (e) => { if (e.data === 'updated') showUpdate(); });
  }
  let lastCheck = 0;
  const maybeCheck = () => {
    if (Date.now() - lastCheck < CHECK_EVERY_MS) return;
    lastCheck = Date.now();
    navigator.serviceWorker?.getRegistration().then((r) => r?.update()).catch(() => {});
    checkForUpdate();
  };
  setTimeout(maybeCheck, 8000); // 等首頁載完再查，避免跟模型下載搶頻寬
  document.addEventListener('visibilitychange', () => { if (!document.hidden) maybeCheck(); });
}

// 給 backup.js 的 onBackedUp：備份完收掉提醒、更新保存狀態
export async function afterBackup() {
  if (current === 'backup') hide();
  requestPersist();
  $('storageInfo').textContent = await storageText();
}
