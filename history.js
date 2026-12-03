// 購物紀錄：看過的品項、外觀判斷、批發價、讀到的日期、AI 回答，只存在這支手機。由 app.js 呼叫。
export const HISTORY_KEY = 'fp-history';
const MERGE_MS = 15 * 60 * 1000; // 15 分鐘內同一個品項併成一筆
const MAX = 300;

export function loadHistory() {
  try { return JSON.parse(localStorage.getItem(HISTORY_KEY)) ?? []; } catch { return []; }
}
function saveHistory(list) {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(list)); } catch {}
}

// 純函式：把 patch 併進最近一筆同品項的紀錄；沒有（或超過 15 分鐘）就新增一筆（create 為假時不新增）
export function mergeRecord(list, item, patch, now = Date.now(), create = true) {
  const key = item.id ?? item.name;
  const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v));
  const hit = list.find((r) => (r.id ?? r.name) === key && now - r.t < MERGE_MS);
  if (hit) {
    Object.assign(hit, clean, { t: now });
    list.splice(list.indexOf(hit), 1);
    list.unshift(hit);
  } else if (create) {
    list.unshift({ t: now, id: item.id ?? null, name: item.name, emoji: item.emoji, ...clean });
  }
  return list.slice(0, MAX);
}

export function record(item, patch = {}, create = true) {
  if (!item?.name) return;
  saveHistory(mergeRecord(loadHistory(), item, patch, Date.now(), create));
}

export function clearHistory() {
  try { localStorage.removeItem(HISTORY_KEY); } catch {}
}

// 純函式：匯出成 CSV（Excel、Google 試算表都能開），舊的在前。開頭加 BOM，Excel 才不會把中文變亂碼
export function historyCsv(list) {
  const cell = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@]/.test(s)) s = `'${s}`; // 避免被試算表當成公式
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = [['日期', '時間', '品項', '外觀判斷', '批發價', '包裝日期', 'AI 判斷']];
  for (const r of [...list].sort((a, b) => a.t - b.t)) {
    const d = new Date(r.t);
    rows.push([d.toLocaleDateString('sv'), d.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false }), r.name, r.quality, r.price, r.date, r.ai]);
  }
  return `\ufeff${rows.map((row) => row.map(cell).join(',')).join('\r\n')}`;
}

// 依日期分組顯示
export function renderHistory(container) {
  const list = loadHistory();
  container.replaceChildren();
  if (!list.length) {
    container.append(Object.assign(document.createElement('p'), { className: 'hint', textContent: '還沒有紀錄。辨識結果穩定、手動選擇、讀日期或問 AI 時會自動記下來。' }));
    return;
  }
  let day = '';
  for (const r of list) {
    const d = new Date(r.t);
    const label = d.toLocaleDateString('zh-TW', { month: 'numeric', day: 'numeric', weekday: 'short' });
    if (label !== day) {
      day = label;
      container.append(Object.assign(document.createElement('h4'), { textContent: label }));
    }
    const row = document.createElement('div');
    row.className = 'history-row';
    const time = d.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });
    row.append(Object.assign(document.createElement('b'), { textContent: `${r.emoji ?? ''} ${r.name}` }), Object.assign(document.createElement('small'), { textContent: `　${time}` }));
    for (const [k, icon] of [['quality', '👀'], ['price', '💰'], ['date', '📅'], ['ai', '🤖']]) {
      if (r[k]) row.append(Object.assign(document.createElement('p'), { textContent: `${icon} ${r[k]}` }));
    }
    container.append(row);
  }
}
