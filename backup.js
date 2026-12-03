// 備份與還原：教過的畫面（所有模型）、購物紀錄，以及（勾選時）AI 金鑰。換手機時用；
// 同一個檔案也可以寄給開發者改進辨識（tools/train.mjs 讀得懂 format 2）。由 app.js 呼叫 initBackup。
import { HISTORY_KEY, loadHistory } from './history.js';
import { AI_KEY, getAiKey } from './ai.js';
import { shareOrDownload } from './files.js';

const PROTO_KEY = 'fruit-protos:';
export const PROTO_MAX = 15;
export const LAST_BACKUP_KEY = 'fp-last-backup'; // { t: 上次備份時間, frames: 當時教過的畫面數 }

// 教過的畫面總數（所有模型取最多的那個，因為同一個畫面兩個模型各存一份）
export function countFrames(models) {
  return Math.max(0, ...Object.values(models ?? {}).map((p) => Object.values(p ?? {}).reduce((n, l) => n + (l?.length ?? 0), 0)));
}

export function buildBackup(includeKey) {
  const models = {};
  try {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith(PROTO_KEY)) models[k.slice(PROTO_KEY.length)] = JSON.parse(localStorage.getItem(k));
    }
  } catch {}
  const data = { app: 'fruit-picker', format: 2, exportedAt: new Date().toISOString(), models, history: loadHistory() };
  if (includeKey && getAiKey()) data.aiKey = getAiKey();
  return data;
}

// 純函式：合併兩份教過的畫面（{ 品項: [編碼後的向量…] }），重複的去掉，每個品項保留最新的 max 個
export function mergeProtos(current = {}, incoming = {}, max = PROTO_MAX) {
  const out = { ...current };
  for (const [id, list] of Object.entries(incoming)) {
    if (!Array.isArray(list)) continue;
    const merged = [...(out[id] ?? [])];
    for (const v of list) if (!merged.some((x) => JSON.stringify(x) === JSON.stringify(v))) merged.push(v);
    out[id] = merged.slice(-max);
  }
  return out;
}

// 純函式：合併購物紀錄（同時間同品名視為同一筆），新的在前
export function mergeHistory(current = [], incoming = [], max = 300) {
  const seen = new Set(current.map((r) => `${r.t}|${r.name}`));
  return [...current, ...incoming.filter((r) => r?.t && r.name && !seen.has(`${r.t}|${r.name}`))]
    .sort((a, b) => b.t - a.t).slice(0, max);
}

export function applyBackup(data) {
  if (data?.app !== 'fruit-picker') throw new Error('這不是挑食材的備份檔');
  // format 1（舊版「匯出教過的畫面」）只有單一模型
  const models = data.format === 1 ? { [data.model]: data.protos } : data.models ?? {};
  let frames = 0;
  for (const [model, protos] of Object.entries(models)) {
    const key = PROTO_KEY + model;
    const current = JSON.parse(localStorage.getItem(key) || '{}');
    localStorage.setItem(key, JSON.stringify(mergeProtos(current, protos)));
    frames += Object.values(protos ?? {}).reduce((n, l) => n + (l?.length ?? 0), 0);
  }
  const history = Array.isArray(data.history) ? data.history : [];
  if (history.length) localStorage.setItem(HISTORY_KEY, JSON.stringify(mergeHistory(loadHistory(), history)));
  if (data.aiKey) localStorage.setItem(AI_KEY, data.aiKey);
  return { frames, history: history.length, aiKey: !!data.aiKey };
}

// ctx：closeList()、onRestored()、onBackedUp()；initBackup 會在 ctx 加上 openBackup() 給提醒用
export function initBackup(ctx) {
  const $ = (id) => document.getElementById(id);
  const dialog = $('backupDialog'), msg = $('backupMsg');
  $('backupOpenBtn').onclick = () => { msg.textContent = ''; ctx.closeList(); dialog.showModal(); };
  ctx.openBackup = () => { msg.textContent = ''; dialog.showModal(); };
  $('backupExportBtn').onclick = async () => {
    const data = buildBackup($('backupIncludeKey').checked);
    const frames = countFrames(data.models);
    const name = `fruit-picker-backup-${new Date().toISOString().slice(0, 10)}.json`;
    const how = await shareOrDownload(new Blob([JSON.stringify(data)], { type: 'application/json' }), name, '挑食材備份');
    if (how === 'cancelled') { msg.textContent = '已取消分享'; return; }
    try { localStorage.setItem(LAST_BACKUP_KEY, JSON.stringify({ t: Date.now(), frames })); } catch {}
    const what = `教過的畫面 ${frames} 個、購物紀錄 ${data.history.length} 筆${data.aiKey ? '、AI 金鑰' : ''}`;
    msg.textContent = how === 'shared'
      ? `✅ 已分享：${what}。要給每週自動訓練用，請存到 Google Drive 的「挑食材備份」資料夾。`
      : `✅ 已下載：${what}。要給每週自動訓練用，請上傳到 Google Drive 的「挑食材備份」資料夾。`;
    ctx.onBackedUp?.();
  };
  $('backupFile').onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const r = applyBackup(JSON.parse(await file.text()));
      msg.textContent = `✅ 已還原：教過的畫面 ${r.frames} 個、購物紀錄 ${r.history} 筆${r.aiKey ? '、AI 金鑰' : ''}`;
      ctx.onRestored();
    } catch (err) {
      msg.textContent = `還原失敗：${err instanceof SyntaxError ? '檔案格式不對' : err.message}`;
    }
  };
}
