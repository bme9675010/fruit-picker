// 批發價（農業部開放資料）。由 app.js 呼叫 showPrice。
import { PRICE_RULES } from './fruits.js';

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
export function summarizePrice(rows, rule) {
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

// 在 el 顯示 id 的批發價；isCurrent(id) 為假表示畫面已換成別的品項。回傳一行摘要（給購物紀錄）或 null
export async function showPrice(el, id, isCurrent) {
  el.hidden = true;
  const rule = PRICE_RULES[id];
  if (!rule) return null;
  try {
    const s = summarizePrice(await fetchPriceRows(rule), rule);
    if (!isCurrent(id)) return null; // 查詢期間已換成別的品項
    el.replaceChildren();
    if (!s) {
      el.textContent = '💰 近期沒有批發交易（可能不是產季）';
      el.hidden = false;
      return null;
    }
    const md = s.date.replace(/^(\d{3})\.?(\d{2})\.?(\d{2})$/, (_, y, m, d) => `${+m}/${+d}`);
    const change = s.prev ? Math.round((s.price / s.prev - 1) * 100) : 0;
    const trend = !s.prev || Math.abs(change) < 5 ? '' : `・比前幾天${change > 0 ? '貴' : '便宜'} ${Math.abs(change)}%`;
    const b = Object.assign(document.createElement('b'), { textContent: `NT$${Math.round(s.price)}／公斤` });
    const note = Object.assign(document.createElement('small'), { textContent: '　批發價，零售通常較高' });
    el.append(`💰 批發均價 `, b, `（${md}，全台市場）${trend}`, note);
    el.hidden = false;
    return `批發均價 NT$${Math.round(s.price)}／公斤（${md}）`;
  } catch (err) {
    console.warn('批發價查詢失敗', err); // 沒網路或資料來源暫停：不顯示就好
    return null;
  }
}
