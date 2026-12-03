// 管理教過的畫面：看每個品項教了幾個，教錯的可以單獨刪掉（教錯的畫面每週會被拿去重新訓練，影響更大）。
// 由 app.js 呼叫 initTaught。資料在 localStorage 'fruit-protos:<模型>'，每個模型各存一份。
const PROTO_KEY = 'fruit-protos:';

function readAll() {
  const models = {};
  try {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith(PROTO_KEY)) models[k.slice(PROTO_KEY.length)] = JSON.parse(localStorage.getItem(k)) ?? {};
    }
  } catch {}
  return models;
}

// 純函式：每個品項教了幾個畫面（各模型取最多的），多的在前
export function summarizeTaught(models) {
  const count = {};
  for (const protos of Object.values(models ?? {})) {
    for (const [id, list] of Object.entries(protos ?? {})) count[id] = Math.max(count[id] ?? 0, list?.length ?? 0);
  }
  return Object.entries(count).filter(([, n]) => n > 0).map(([id, n]) => ({ id, n })).sort((a, b) => b.n - a.n || a.id.localeCompare(b.id));
}

// 純函式：所有模型都拿掉這個品項
export function removeTaught(models, id) {
  return Object.fromEntries(Object.entries(models).map(([m, protos]) => [m, Object.fromEntries(Object.entries(protos ?? {}).filter(([k]) => k !== id))]));
}

// ctx：fruitById、closeList()、onChanged()（重新讀取目前模型教過的畫面）
export function initTaught(ctx) {
  const $ = (id) => document.getElementById(id);
  const dialog = $('taughtDialog'), list = $('taughtList');
  const save = (models) => {
    try { for (const [m, protos] of Object.entries(models)) localStorage.setItem(PROTO_KEY + m, JSON.stringify(protos)); } catch {}
    ctx.onChanged();
  };
  const render = () => {
    const items = summarizeTaught(readAll());
    list.replaceChildren();
    $('taughtClearBtn').hidden = !items.length;
    if (!items.length) {
      list.append(Object.assign(document.createElement('p'), { className: 'hint', textContent: '還沒有教過任何畫面。選了品項後按「📌 記住這個畫面」就會出現在這裡。' }));
      return;
    }
    for (const { id, n } of items) {
      const f = ctx.fruitById[id];
      const row = document.createElement('div');
      row.className = 'taught-row';
      const label = Object.assign(document.createElement('span'), { textContent: `${f?.emoji ?? '❔'} ${f?.name ?? id}` });
      const count = Object.assign(document.createElement('small'), { textContent: `${n} 個畫面` });
      const del = Object.assign(document.createElement('button'), { type: 'button', className: 'chip', textContent: '刪除' });
      del.onclick = () => {
        if (!confirm(`要刪除教過的「${f?.name ?? id}」畫面（${n} 個）嗎？`)) return;
        save(removeTaught(readAll(), id));
        render();
      };
      row.append(label, count, del);
      list.append(row);
    }
  };
  $('taughtOpenBtn').onclick = () => { render(); ctx.closeList(); dialog.showModal(); };
  $('taughtClearBtn').onclick = () => {
    if (!confirm('要清除所有教過的畫面嗎？')) return;
    try { Object.keys(localStorage).filter((k) => k.startsWith(PROTO_KEY)).forEach((k) => localStorage.removeItem(k)); } catch {}
    ctx.onChanged();
    render();
  };
}
