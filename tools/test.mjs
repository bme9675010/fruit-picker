// 從 app.js 與各模組、sw.js 取出實際程式碼，在模擬環境裡測試邏輯（不需要瀏覽器）。
// 用法：cd tools && npm test
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\\/g, '/');
// app.js 與拆出去的模組一起搜尋（grab 依函式名稱找）
const app = (await Promise.all(['app.js', 'price.js', 'ocr.js', 'ai.js', 'history.js', 'backup.js', 'files.js', 'taught.js', 'notice.js'].map((f) => readFile(root + f, 'utf8')))).join('\n');
const grab = (name) => {
  const start = app.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`找不到 ${name}`);
  let depth = 0, i = app.indexOf(') {', start) + 2; // 函式本體的大括號（跳過參數預設值的 {}）
  for (; i < app.length; i++) { if (app[i] === '{') depth++; if (app[i] === '}' && --depth === 0) break; }
  return app.slice(start, i + 1);
};
let ok = 0, fail = 0;
const check = (label, cond, extra = '') => { cond ? ok++ : fail++; console.log(`${cond ? '✓' : '✗'} ${label}${extra ? '：' + extra : ''}`); };

// ---- 1. 教過的畫面：壓縮與還原 ----
const codec = new Function(`${grab('encodeVec')}\n${grab('decodeVec')}\nreturn { encodeVec, decodeVec };`)();
const v = Float32Array.from({ length: 512 }, () => (Math.random() - 0.5) * 0.2);
const n = Math.hypot(...v); for (let i = 0; i < 512; i++) v[i] /= n;
const enc = codec.encodeVec(v), dec = codec.decodeVec(enc);
let cos = 0; for (let i = 0; i < 512; i++) cos += v[i] * dec[i];
check('壓縮後還原，與原向量的相似度 > 0.999', cos > 0.999, cos.toFixed(5));
const oldSize = JSON.stringify(Array.from(v, (x) => +x.toFixed(4))).length;
check('壓縮後體積明顯變小', enc.length < oldSize / 3, `${oldSize} → ${enc.length} 字元`);
check('舊格式（小數陣列）也能讀', codec.decodeVec([0.1, -0.2])[1] === Float32Array.from([-0.2])[0]);

// ---- 1b. 外觀判斷：校準值會讓「腐爛」更保守 ----
const judgeSrc = grab('judgeQuality');
const makeJudge = (bias) => new Function('qualityData', 'LOGIT_SCALE', `${judgeSrc}\nreturn judgeQuality;`)(
  { bias, items: { x: { kind: 'general', states: [{ key: 'fresh', v: [1, 0] }, { key: 'rotten', v: [0, 1] }] } } }, 100);
const img = [0.7, 0.714]; // 介於新鮮與腐爛之間、稍微偏腐爛的畫面
const raw = makeJudge({})('x', img), calibrated = makeJudge({ rotten: 3 })('x', img);
check('機率總和為 1', Math.abs(raw[0] + raw[1] - 1) < 1e-9);
check('沒校準時偏向腐爛、校準後改判新鮮', raw[1] > raw[0] && calibrated[0] > calibrated[1], `腐爛 ${raw[1].toFixed(2)} → ${calibrated[1].toFixed(2)}`);
check('不認識的品項不判斷', makeJudge({})('nope', img) === null);
const rotScore = new Function('qualityData', `${grab('rotScore')}\nreturn rotScore;`);
const rs = rotScore({ rot: { w: [1, 0], b: -0.5, threshold: 2 } });
check('「爛了沒」分數：越像腐爛方向分數越高', rs([0.9, 0.1]) > 2 && rs([0.2, 0.9]) < 2 && rotScore(null)([1, 0]) === null, `${rs([0.9, 0.1]).toFixed(1)} / ${rs([0.2, 0.9]).toFixed(1)}`);

// ---- 2. 清單搜尋 ----
const { FRUITS, VEGETABLES, PROTEINS, GROUPS } = await import(new URL('../fruits.js', import.meta.url));
const mk = (tagName, extra = {}) => ({ tagName, hidden: false, dataset: {}, textContent: '', ...extra });
const children = [['水果', FRUITS], ['蔬菜', VEGETABLES], ['魚、海鮮、肉、蛋、豆製品', PROTEINS]].flatMap(([t, items]) => [mk('H4', { textContent: t }), ...items.map((f) => mk('BUTTON', { value: f.id, dataset: { name: f.name } }))]);
const nodes = { searchEmpty: mk('DIV'), searchTerm: mk('B'), searchWeb: mk('A', { href: '' }) };
const filterList = new Function('els', '$', `${grab('filterList')}\nreturn filterList;`)({ grid: { children } }, (id) => nodes[id]);
const visible = () => children.filter((c) => c.tagName === 'BUTTON' && !c.hidden).map((c) => c.dataset.name);
const heads = () => children.filter((c) => c.tagName === 'H4' && !c.hidden).map((c) => c.textContent);
filterList('芭');
check('搜尋「芭」', visible().join() === '芭樂,香蕉／芭蕉' && heads().join() === '水果', `${visible().join('、')}｜${heads().join('、')}`);
filterList('菇');
check('搜尋「菇」只顯示蔬菜分類', heads().join() === '蔬菜' && visible().length >= 6, visible().join('、'));
filterList('蝦');
check('搜尋「蝦」只顯示生鮮分類', heads().join() === '魚、海鮮、肉、蛋、豆製品' && visible().join() === '白蝦,草蝦／明蝦', visible().join('、'));
filterList('羽衣甘藍');
check('找不到時顯示「上網查」', !nodes.searchEmpty.hidden && visible().length === 0 && heads().length === 0);
check('上網查的連結', nodes.searchWeb.href === 'https://www.google.com/search?q=' + encodeURIComponent('羽衣甘藍 怎麼挑'), decodeURIComponent(nodes.searchWeb.href));
filterList('');
check('清空搜尋恢復全部', visible().length === FRUITS.length + VEGETABLES.length + PROTEINS.length && nodes.searchEmpty.hidden, `${visible().length} 種`);

// ---- 2b. 生鮮資料完整 ----
const allIds = [...FRUITS, ...VEGETABLES, ...PROTEINS].map((f) => f.id);
check('品項 id 不重複', new Set(allIds).size === allIds.length);
check('每個生鮮品項都有大類、檢查清單與外觀重點', PROTEINS.every((f) => GROUPS[f.group] && f.checklist?.length && f.cue && f.kind));

// ---- 2c. 卡片要顯示什麼：一般品項、生鮮大類、二選一 ----
const consts = app.match(/^const (SHOW_AT|DROP_AT|SURE_AT|ASK_MARGIN|ASK_MIN2) = [\d.]+;/gm).join('\n');
const fruitById = Object.fromEntries([...FRUITS, ...VEGETABLES, ...PROTEINS].map((f) => [f.id, f]));
const groupSize = (g) => PROTEINS.filter((f) => f.group === g).length;
const decideView = new Function('fruitById', 'groupSize', `${consts}
${grab('decideView')}
return decideView;`)(fruitById, groupSize);
const R = (pairs) => pairs.map(([id, p]) => ({ id, p }));
let d = decideView(R([['whole_chicken', 0.45], ['chicken_thigh', 0.38], ['chicken_breast', 0.11], ['apple', 0.06]]), null);
check('雞肉不確定時顯示大類', d.kind === 'group' && d.group === 'chicken' && d.members[0].id === 'whole_chicken' && d.shown === null, d.kind);
d = decideView(R([['whole_chicken', 0.8], ['chicken_thigh', 0.1], ['apple', 0.1]]), null);
check('雞肉很確定時直接顯示品項', d.kind === 'fruit' && d.shown === 'whole_chicken');
d = decideView(R([['egg', 0.5], ['apple', 0.1], ['banana', 0.05]]), null);
check('只有一種的大類（雞蛋）不顯示大類', d.kind === 'fruit' && d.shown === 'egg', d.kind);
d = decideView(R([['tilapia', 0.3], ['apple', 0.3], ['milkfish', 0.1]]), null);
check('同類加起來不夠高時不顯示大類', d.kind !== 'group', d.kind);
d = decideView(R([['mango', 0.5], ['papaya', 0.4], ['apple', 0.1]]), null);
check('前兩名接近時二選一', d.kind === 'ask' && d.a === 'mango' && d.b === 'papaya');
d = decideView(R([['papaya', 0.4], ['mango', 0.35], ['apple', 0.25]]), 'mango');
check('目前顯示的還夠高就不換（遲滯）', d.shown === 'mango', d.shown);
d = decideView(R([['pork_belly', 0.4], ['pork_loin', 0.3], ['apple', 0.3]]), 'apple');
check('正在顯示蔬果時不切到生鮮大類', d.kind !== 'group' && d.shown === 'apple', `${d.kind} ${d.shown}`);
d = decideView(R([['apple', 0.2], ['banana', 0.05], ['mango', 0.03]]), null);
check('都不夠高時顯示「找不到」', d.kind === 'search');

// ---- 2d. 產季判斷 ----
const seasonWords = app.match(/^const SEASON_WORDS = .*;$/m)[0];
const inSeason = new Function(`${seasonWords}\n${grab('inSeason')}\nreturn inSeason;`)();
const S = [['5–8 月', 6, true], ['5–8 月', 9, false], ['11–3 月', 1, true], ['11–3 月', 4, false], ['全年', 6, false],
  ['全年（冬季最甜）', 1, true], ['全年（冬季最甜）', 7, false], ['全年（秋冬盛產）', 10, true], ['全年（7–9 月盛產）', 8, true],
  ['6–8 月、11–1 月', 12, true], ['嫩薑 6–9 月、老薑全年', 3, false], ['全年（進口）', 5, false], ['9–12 月（秋蟹最肥）', 10, true]];
const badSeason = S.filter(([t, m, want]) => inSeason(t, m) !== want);
check('產季判斷', !badSeason.length, badSeason.map(([t, m]) => `${t}@${m}月`).join('、'));
const peakNow = [...FRUITS, ...VEGETABLES, ...PROTEINS].filter((f) => inSeason(f.season, 11)).length;
check('11 月有當季品項、但不是全部', peakNow > 10 && peakNow < 100, `${peakNow} 種`);

// ---- 2e. 從文字辨識結果找包裝日期 ----
const findDates = new Function(`${grab('findDates')}\nreturn findDates;`)();
const today = new Date(2026, 10, 28);
const ds = (t) => findDates(t, today).map((d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`).join(',');
check('西元年 2026.11.30', ds('EXP 2026.11.30') === '2026-11-30', ds('EXP 2026.11.30'));
check('民國年 115/12/02 與兩位數年 26-11-25', ds('115/12/02 26-11-25') === '2026-11-25,2026-12-2', ds('115/12/02 26-11-25'));
check('連寫 20261205、忽略不合理的日期與條碼', ds('20261205 4712345678901 2026.13.40 1234') === '2026-12-5', ds('20261205 4712345678901 2026.13.40 1234'));

// ---- 2f. 日期標籤：有效期限／製造日期 ----
const labelSrc = app.match(/^const (EXP_RE|MFG_RE) = .*;$/gm).join('\n');
const labelDates = new Function(`${labelSrc}\n${grab('findDates')}\n${grab('labelDates')}\nreturn labelDates;`)();
const ld = (t) => labelDates(t, today).map((d) => `${d.kind ?? '?'}:${d.date.getMonth() + 1}/${d.date.getDate()}`).join(',');
check('同一行的標籤', ld('製造日期 2026.11.26\n有效日期 2026.11.29') === 'mfg:11/26,exp:11/29', ld('製造日期 2026.11.26\n有效日期 2026.11.29'));
check('標籤在上一行、年月日寫法', ld('保存期限：\n2026年12月3日') === 'exp:12/3', ld('保存期限：\n2026年12月3日'));
check('辨識結果字間有空格也認得', ld('有 效 日 期 : 115.12.01') === 'exp:12/1', ld('有 效 日 期 : 115.12.01'));
check('沒有標籤時不亂標', ld('115.12.01 115.12.05') === '?:12/1,?:12/5', ld('115.12.01 115.12.05'));

// ---- 2g. 批發價：最近一個交易日的加權均價，以及與前幾天比較 ----
const summarizePrice = new Function(`${grab('summarizePrice')}\nreturn summarizePrice;`)();
const rows = [
  { date: '115.11.27', name: '香蕉', price: 40, volume: 100 }, { date: '115.11.28', name: '香蕉', price: 50, volume: 300 },
  { date: '115.11.28', name: '香蕉-芭蕉紅芭蕉', price: 30, volume: 100 }, { date: '115.11.28', name: '休市', price: 0, volume: 0 },
  { date: '115.11.28', name: '香蕉皮', price: 999, volume: 5 }, { date: '115.11.29', name: '香蕉', price: 0, volume: 0 },
];
const sp = summarizePrice(rows, ['farm', '香蕉']);
check('批發價：最近交易日加權平均、排除休市與別的品名', sp.date === '115.11.28' && sp.price === 45 && sp.prev === 40, JSON.stringify(sp));
check('批發價：沒有符合的資料', summarizePrice(rows, ['farm', '荔枝']) === null);
const { PRICE_RULES } = await import(new URL('../fruits.js', import.meta.url));
check('批發價對照表的品項都存在、規則可以編譯', Object.entries(PRICE_RULES).every(([id, [set, q, re]]) => fruitById[id] && ['farm', 'fish'].includes(set) && new RegExp(re ?? `^${q}`)));

// ---- 2h. 問 AI：挑模型、解析回應、品名對應 ----
const pickAiModel = new Function(`${grab('pickAiModel')}\nreturn pickAiModel;`)();
const gm = (n) => ({ name: `models/${n}`, supportedGenerationMethods: ['generateContent'] });
check('自動挑最新的 Flash 模型（不挑 lite、pro、預覽版）', pickAiModel([gm('gemini-2.0-flash'), gm('gemini-2.5-flash'), gm('gemini-2.5-flash-lite'), gm('gemini-2.5-pro'), gm('gemini-3.0-flash-preview-09'), { name: 'models/embedding-001', supportedGenerationMethods: ['embedContent'] }]) === 'gemini-2.5-flash');
check('沒有可用模型時回傳 null', pickAiModel([]) === null);
const parseAiResponse = new Function(`${grab('responseText')}
${grab('parseAiResponse')}\nreturn parseAiResponse;`)();
const pr = parseAiResponse({ candidates: [{ content: { parts: [{ text: JSON.stringify({ item: '香蕉', confidence: '高', verdict: 'good', condition: '黃色帶少許斑點', label: '', tips: ['挑果柄青綠的'] }) }] } }] });
check('解析 AI 回應', pr.item === '香蕉' && pr.verdict === 'good' && pr.tips.length === 1);
let threw = ''; try { parseAiResponse({ candidates: [{ content: { parts: [{ text: '不是 JSON' }] } }] }); } catch (e) { threw = e.message; }
check('AI 回應格式錯誤時給看得懂的訊息', /格式/.test(threw), threw);
const matchItem = new Function(`${grab('matchItem')}\nreturn matchItem;`)();
const mi = ['香蕉', '台灣鯛', '吳郭魚', '豬五花肉片', '不確定', '紅心芭樂', '草蝦'].map((n) => matchItem(n, fruitById)).join();
check('AI 品名對應到清單', mi === 'banana,tilapia,tilapia,pork_belly,,guava,grass_shrimp', mi);

// ---- 2i. 購物紀錄、備份合併 ----
const mr = new Function(`const MERGE_MS = 15 * 60 * 1000; const MAX = 300;\n${grab('mergeRecord')}\nreturn mergeRecord;`)();
let hist = mr([], { id: 'banana', name: '香蕉', emoji: '🍌' }, { quality: '熟度剛好' }, 1000);
hist = mr(hist, { id: 'banana', name: '香蕉' }, { price: 'NT$45' }, 1000 + 60000);
hist = mr(hist, { id: 'apple', name: '蘋果' }, { price: 'NT$90' }, 1000 + 120000, false);
check('紀錄：15 分鐘內同品項併成一筆、只更新不新增時不會多出一筆', hist.length === 1 && hist[0].quality === '熟度剛好' && hist[0].price === 'NT$45', JSON.stringify(hist));
hist = mr(hist, { id: 'banana', name: '香蕉' }, { quality: '熟過頭了' }, 1000 + 20 * 60000);
check('紀錄：超過 15 分鐘另起一筆，新的在前', hist.length === 2 && hist[0].quality === '熟過頭了');
const mergeProtos = new Function(`${grab('mergeProtos')}\nreturn mergeProtos;`)();
const mp = mergeProtos({ banana: ['a', 'b'] }, { banana: ['b', 'c'], apple: ['x'] }, 2);
check('備份：教過的畫面合併去重、每項最多保留最新的', JSON.stringify(mp) === JSON.stringify({ banana: ['b', 'c'], apple: ['x'] }), JSON.stringify(mp));
const mergeHistory = new Function(`${grab('mergeHistory')}\nreturn mergeHistory;`)();
const mh = mergeHistory([{ t: 2, name: 'A' }], [{ t: 2, name: 'A' }, { t: 5, name: 'B' }, { name: '壞資料' }]);
check('備份：購物紀錄合併去重、依時間排序', mh.map((r) => r.name).join() === 'B,A', JSON.stringify(mh));

// ---- 2j. 管理教過的畫面、備份提醒、新版本、AI 用量、CSV ----
const countFrames = new Function(`${grab('countFrames')}\nreturn countFrames;`)();
check('教過的畫面數：各模型取最多', countFrames({ s1: { a: [1, 2], b: [3] }, s0: { a: [1] } }) === 3 && countFrames({}) === 0);
const summarizeTaught = new Function(`${grab('summarizeTaught')}\nreturn summarizeTaught;`)();
const removeTaught = new Function(`${grab('removeTaught')}\nreturn removeTaught;`)();
const st = summarizeTaught({ s1: { banana: [1, 2, 3], apple: [1] }, s0: { apple: [1, 2], kiwi: [] } });
check('管理教過的畫面：每項取各模型最多、多的在前、0 個不列', JSON.stringify(st) === JSON.stringify([{ id: 'banana', n: 3 }, { id: 'apple', n: 2 }]), JSON.stringify(st));
const rt = removeTaught({ s1: { banana: [1], apple: [2] }, s0: { banana: [3] } }, 'banana');
check('刪除品項：所有模型都拿掉', JSON.stringify(rt) === JSON.stringify({ s1: { apple: [2] }, s0: {} }), JSON.stringify(rt));
const needsBackupReminder = new Function(`const DAY = 86400000;\n${grab('needsBackupReminder')}\nreturn needsBackupReminder;`)();
const D = 86400000, now0 = 100 * D;
check('備份提醒：沒資料不提醒', !needsBackupReminder({ frames: 0, history: 3, last: null, now: now0 }));
check('備份提醒：教過但從沒備份要提醒', needsBackupReminder({ frames: 2, history: 0, last: null, now: now0 }));
check('備份提醒：備份後沒教新的、未滿 30 天不提醒', !needsBackupReminder({ frames: 2, history: 50, last: { t: now0 - 20 * D, frames: 2 }, now: now0 }));
check('備份提醒：教了新的、超過 7 天要提醒', needsBackupReminder({ frames: 5, history: 0, last: { t: now0 - 8 * D, frames: 2 }, now: now0 }));
check('備份提醒：教了新的但才 3 天不提醒', !needsBackupReminder({ frames: 5, history: 0, last: { t: now0 - 3 * D, frames: 2 }, now: now0 }));
check('備份提醒：按掉後暫停期間不提醒', !needsBackupReminder({ frames: 5, history: 0, last: null, snoozedUntil: now0 + D, now: now0 }));
const changedFiles = new Function(`${grab('changedFiles')}\nreturn changedFiles;`)();
const cf = changedFiles([{ file: 'a', cached: 'W/"1"', latest: '"1"' }, { file: 'b', cached: '"1"', latest: '"2"' }, { file: 'c', cached: null, latest: '"3"' }]);
check('新版本：版本不同才算、W/ 前綴與缺資料不誤判', cf.join() === 'b', cf.join());
const bumpUsage = new Function(`${grab('bumpUsage')}\nreturn bumpUsage;`)();
const usageText = new Function(`${grab('usageText')}\nreturn usageText;`)();
let u = bumpUsage(null, 'd1'); u = bumpUsage(u, 'd1'); u = bumpUsage(u, 'd1', true);
check('AI 用量：同一天累加、用完時記下上限', u.n === 2 && u.limit === 2, JSON.stringify(u));
u = bumpUsage(u, 'd2');
check('AI 用量：換日歸零但保留上次上限', u.n === 1 && u.limit === 2 && /快到了/.test(usageText({ ...u, n: 2 }, 'd2')) && usageText(u, 'd3').startsWith('今天已問 AI 0 次'), usageText(u, 'd2'));
const historyCsv = new Function(`${grab('historyCsv')}\nreturn historyCsv;`)();
const csv = historyCsv([{ t: Date.UTC(2026, 0, 2, 4), name: '香蕉', price: '批發價 45 元, 漲 3%' }, { t: Date.UTC(2026, 0, 1, 4), name: '=蘋果', ai: '說"好"' }]);
const lines = csv.split('\r\n');
check('CSV：BOM、標題列、舊的在前、逗號與引號跳脫、防公式', csv.startsWith('\ufeff日期,') && lines.length === 3 && lines[1].includes("'=蘋果") && lines[1].includes('"說""好"""') && lines[2].includes('"批發價 45 元, 漲 3%"'), JSON.stringify(lines));

// ---- 2d. 產季判斷 ----
const seasonWords = app.match(/^const SEASON_WORDS = .*;$/m)[0];
const inSeason = new Function(`${seasonWords}
${grab('inSeason')}
return inSeason;`)();
const S = [['5–8 月', 6, true], ['5–8 月', 9, false], ['11–3 月', 1, true], ['11–3 月', 4, false], ['全年', 6, false],
  ['全年（冬季最甜）', 1, true], ['全年（冬季最甜）', 7, false], ['全年（秋冬盛產）', 10, true], ['全年（7–9 月盛產）', 8, true],
  ['6–8 月、11–1 月', 12, true], ['嫩薑 6–9 月、老薑全年', 3, false], ['全年（進口）', 5, false]];
const badSeason = S.filter(([t, m, want]) => inSeason(t, m) !== want);
check('產季判斷', !badSeason.length, badSeason.map(([t, m]) => `${t}@${m}月`).join('、'));
const { PROTEINS: P2 } = { PROTEINS };
check('所有產季文字都能解析（不會出錯）', [...FRUITS, ...VEGETABLES, ...P2].every((f) => typeof inSeason(f.season, 1) === 'boolean'));

// ---- 3. Service worker：路由與離線 ----
const sw = await readFile(root + 'sw.js', 'utf8');
const store = new Map(); // key: url（忽略 query）
let online = true, netCalls = [];
const keyOf = (req) => (typeof req === 'string' ? req : req.url).split('?')[0];
const res = (body) => ({ ok: true, body, clone() { return res(body); } });
const cache = {
  match: async (req) => store.get(keyOf(req)),
  put: async (req, r) => { store.set(keyOf(req), r); },
  add: async (u) => { store.set('https://x.test/app/' + u, res('pre:' + u)); },
  addAll: async (list) => list.forEach((u) => store.set('https://x.test/app/' + (u === './' ? '' : u), res('pre:' + u))),
};
const handlers = {};
const ctx = {
  self: { addEventListener: (t, f) => (handlers[t] = f), skipWaiting: () => {}, clients: { claim: () => {} } },
  caches: { open: async () => cache, keys: async () => [], delete: async () => {} },
  location: { origin: 'https://x.test' },
  fetch: async (req) => { netCalls.push(keyOf(req)); if (!online) throw new TypeError('offline'); return res('net:' + keyOf(req)); },
  URL, Promise, setTimeout, console,
};
ctx.self.addEventListener = (t, f) => (handlers[t] = f);
vm.runInNewContext(sw.replace(/self\.addEventListener/g, 'self.addEventListener'), { ...ctx, addEventListener: ctx.self.addEventListener });
await new Promise((r) => handlers.install({ waitUntil: (p) => p.then(r) }));
const get = async (path) => {
  let out; handlers.fetch({ request: { method: 'GET', url: 'https://x.test/app/' + path }, respondWith: (p) => (out = p) });
  return out ? (await out).body : '(未攔截)';
};
check('安裝時預存輕量模型資料', store.has('https://x.test/app/embeddings.json') && store.has('https://x.test/app/refs.bin'));
netCalls = [];
const m1 = await get('models/Xenova/mobileclip_s1/onnx/vision_model_fp16.onnx');
const m2 = await get('models/Xenova/mobileclip_s1/onnx/vision_model_fp16.onnx');
check('模型第一次從網路抓、之後用快取', m1.startsWith('net:') && m2 === m1 && netCalls.length === 1, `網路請求 ${netCalls.length} 次`);
online = false;
check('離線時模型仍可從快取取得', (await get('models/Xenova/mobileclip_s1/onnx/vision_model_fp16.onnx')).startsWith('net:'));
check('離線時網頁本體用預存的版本', (await get('index.html')) === 'pre:index.html');
check('離線時輕量模型資料可用', (await get('embeddings.json?x=1')) === 'pre:embeddings.json');
online = true;
check('有網路時網頁本體抓最新版', (await get('app.js')) === 'net:https://x.test/app/app.js');
await new Promise((r) => handlers.message({ data: 'prefetch-ocr', waitUntil: (p) => p.then(r) }));
check('收到 prefetch-ocr 後預存讀日期的檔案', ['chi_tra.traineddata.gz', 'tesseract-core-simd-lstm.wasm.js'].every((f) => store.has(`https://x.test/app/vendor/tesseract-7.0.0/${f}`)));
check('tools/ 不經過快取', (await get('tools/photos/a.jpg')) === '(未攔截)');

console.log(`\n${ok} 項通過，${fail} 項失敗`);
