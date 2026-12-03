// 問 AI（選用）：使用者自己的 Google AI Studio 免費金鑰，只存在這支手機。由 app.js 呼叫 initAi。
// 金鑰只會送到 generativelanguage.googleapis.com；沒設定金鑰就不顯示按鈕。
export const AI_KEY = 'fp-ai-key';
const AI_MODEL_KEY = 'fp-ai-model';
const AI_API = 'https://generativelanguage.googleapis.com/v1beta';
const AI_FALLBACK_MODEL = 'gemini-2.5-flash';
const FOLLOW_UP_MAX = 6; // 每張圖最多追問幾次（免費額度有限）
const AI_USAGE_KEY = 'fp-ai-usage'; // { day, n: 今天問了幾次, limit: 上次在第幾次用完每日額度 }
const $ = (id) => document.getElementById(id);
export const getAiKey = () => { try { return localStorage.getItem(AI_KEY) || ''; } catch { return ''; } };

// 用量：Google 的每日額度在太平洋時間午夜（台灣下午 3、4 點）重置，所以「今天」用太平洋時間算。
// Google 沒有提供查剩餘額度的方式，只能自己計次；遇到每日額度用完時記下當時的次數，當作下次的參考上限。
export const usageDay = (now = new Date()) => now.toLocaleDateString('sv', { timeZone: 'America/Los_Angeles' });
export function bumpUsage(u, day, hitLimit = false) {
  const s = u?.day === day ? { ...u } : { day, n: 0, limit: u?.limit ?? null };
  if (hitLimit) s.limit = s.n;
  else s.n++;
  return s;
}
export function usageText(u, day) {
  const n = u?.day === day ? u.n : 0;
  if (!u?.limit) return `今天已問 AI ${n} 次`;
  return `今天已問 AI ${n} 次（上次在第 ${u.limit} 次用完每日免費額度${n >= u.limit * 0.8 ? '，快到了' : ''}）`;
}
const loadUsage = () => { try { return JSON.parse(localStorage.getItem(AI_USAGE_KEY)); } catch { return null; } };
function noteUsage(hitLimit = false) {
  try { localStorage.setItem(AI_USAGE_KEY, JSON.stringify(bumpUsage(loadUsage(), usageDay(), hitLimit))); } catch {}
  if (aiEls?.usage) aiEls.usage.textContent = usageText(loadUsage(), usageDay());
}

// 自動挑可用的 Flash 模型（Google 會推出新版本，寫死名稱容易失效），結果存起來，失效時再重新挑
export function pickAiModel(models) {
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
function aiImage({ still, video }) {
  const src = !still.hidden ? still : video;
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

// 呼叫 Gemini；schema 有值時要求 JSON。錯誤轉成看得懂的訊息
async function callGemini(key, contents, schema, retry = true) {
  const model = await aiModel(key);
  const generationConfig = schema ? { responseMimeType: 'application/json', responseSchema: schema, temperature: 0.2 } : { temperature: 0.4 };
  const res = await fetch(`${AI_API}/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    signal: AbortSignal.timeout(45000),
    body: JSON.stringify({ contents, generationConfig }),
  });
  if (res.status === 404 && retry) { await aiModel(key, true); return callGemini(key, contents, schema, false); } // 模型下架：重新挑
  if (!res.ok) {
    const detail = await res.json().catch(() => null);
    const msg = detail?.error?.message ?? '';
    if (res.status === 400 && /api key/i.test(msg)) throw new Error('金鑰無效，請到設定重新貼上');
    if (res.status === 403) throw new Error('這把金鑰沒有權限使用 Gemini API（請確認是在 AI Studio 建立的）');
    if (res.status === 429) {
      // 每日額度用完的錯誤訊息會提到 PerDay；其他多半是每分鐘次數上限
      if (/per\s*day/i.test(msg)) { noteUsage(true); throw new Error('今天的免費額度用完了（台灣時間下午 3、4 點重置）'); }
      throw new Error('問得太快了（每分鐘有次數上限），等一分鐘再試');
    }
    throw new Error(`AI 服務錯誤（${res.status}）${msg ? `：${msg.slice(0, 80)}` : ''}`);
  }
  noteUsage();
  return res.json();
}

function responseText(data) {
  const cand = data?.candidates?.[0];
  if (!cand) throw new Error(data?.promptFeedback?.blockReason ? 'AI 拒絕回答這張圖' : 'AI 沒有回應');
  return (cand.content?.parts ?? []).map((p) => p.text ?? '').join('');
}

export function parseAiResponse(data) {
  const text = responseText(data);
  let r;
  try { r = JSON.parse(text); } catch { throw new Error('AI 回應的格式看不懂，再試一次'); }
  return {
    item: String(r.item ?? '不確定'), confidence: String(r.confidence ?? '低'),
    verdict: ['good', 'warn', 'bad'].includes(r.verdict) ? r.verdict : 'unknown',
    condition: String(r.condition ?? ''), label: String(r.label ?? ''),
    tips: Array.isArray(r.tips) ? r.tips.map(String).slice(0, 5) : [],
    raw: text,
  };
}

// AI 說的品名對到清單裡的哪一項（「香蕉」→ banana；「台灣鯛」→ tilapia）
export function matchItem(name, fruitById) {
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

const el = (tag, props = {}) => Object.assign(document.createElement(tag), props);
const friendlyError = (err) => (err.name === 'TimeoutError' ? 'AI 太久沒回應，請再試一次' : err instanceof TypeError ? '連不上 AI（可能沒有網路）' : err.message);

let ctx = null;  // 由 initAi 傳入：fruitById、current()、pin(id)、media()、embedding()、learn(id, v)、record(item, patch)、closeList()
let aiEls = null;
let convo = null; // 目前這張圖的對話：{ contents, asked }

export function setAiHint(on) {
  if (!aiEls || aiEls.btn.hidden) return;
  aiEls.btn.classList.toggle('hint', on);
  aiEls.btn.textContent = on ? '🤖 認不出來？問 AI' : '🤖 問 AI（傳目前畫面給 Gemini 判斷）';
}

function refreshAiButton() { aiEls.btn.hidden = !getAiKey(); }

function renderAi(r, embedding) {
  const { out } = aiEls;
  out.replaceChildren();
  const icon = { good: '👍', warn: '⚠️', bad: '🚫', unknown: '🤖' }[r.verdict];
  const close = el('button', { type: 'button', className: 'ai-close', textContent: '✕', ariaLabel: '關閉 AI 回答' });
  close.onclick = () => { out.hidden = true; };
  const parts = [el('b', { textContent: `${icon} AI：${r.item}（信心${r.confidence}）` }), close];
  if (r.condition) parts.push(el('p', { textContent: r.condition }));
  if (r.label) parts.push(el('p', { className: 'ai-label', textContent: `🏷 ${r.label}` }));
  if (r.tips.length) {
    const ul = el('ul');
    for (const t of r.tips) ul.append(el('li', { textContent: t }));
    parts.push(ul);
  }
  const id = matchItem(r.item, ctx.fruitById);
  const actions = el('div', { className: 'ai-actions' });
  if (id && id !== ctx.current()) {
    const go = el('button', { type: 'button', className: 'chip', textContent: `看${ctx.fruitById[id].name}的挑法` });
    go.onclick = () => { ctx.pin(id); go.remove(); };
    actions.append(go);
  }
  // AI 認得出清單裡的品項時，可以把這個畫面教給手機上的模型：之後不用 AI、沒網路也認得
  if (id && embedding && r.confidence !== '低') {
    const teach = el('button', { type: 'button', className: 'chip', textContent: `📌 記住這個畫面是${ctx.fruitById[id].name}` });
    teach.onclick = () => {
      teach.disabled = true;
      teach.textContent = ctx.learn(id, embedding) ? '✅ 已記住，之後不用 AI 也會認得更準' : '無法記住（模型還沒載入）';
    };
    actions.append(teach);
  }
  if (actions.childElementCount) parts.push(actions);
  // 追問
  const thread = el('div', { className: 'ai-thread' });
  const form = el('form', { className: 'ai-ask' });
  const input = el('input', { type: 'text', placeholder: '追問，例如：這個怎麼煮？', enterKeyHint: 'send' });
  const send = el('button', { type: 'submit', className: 'btn small', textContent: '問' });
  form.append(input, send);
  form.onsubmit = (e) => { e.preventDefault(); followUp(input, send, thread); };
  aiEls.usage = el('small', { className: 'ai-usage', textContent: usageText(loadUsage(), usageDay()) });
  parts.push(thread, form, el('small', { textContent: 'AI 判斷，可能出錯，僅供參考；生鮮請以氣味、觸感與標示為準。' }), aiEls.usage);
  out.className = `ai-out ${r.verdict}`;
  out.append(...parts);
  out.hidden = false;
}

async function followUp(input, send, thread) {
  const q = input.value.trim();
  if (!q || !convo) return;
  if (convo.asked >= FOLLOW_UP_MAX) { thread.append(el('p', { className: 'ai-a', textContent: `這張圖已經問了 ${FOLLOW_UP_MAX} 次，請重新按「問 AI」。` })); return; }
  const key = getAiKey();
  input.value = '';
  send.disabled = true;
  thread.append(el('p', { className: 'ai-q', textContent: `🙋 ${q}` }));
  const answer = el('p', { className: 'ai-a', textContent: '🤖 想一下…' });
  thread.append(answer);
  const turn = { role: 'user', parts: [{ text: `${q}\n（用繁體中文簡短回答，3 到 5 句以內，不要用 JSON 或 Markdown。）` }] };
  try {
    const text = responseText(await callGemini(key, [...convo.contents, turn], null)).trim();
    convo.contents.push(turn, { role: 'model', parts: [{ text }] });
    convo.asked++;
    answer.textContent = `🤖 ${text.replace(/\*\*/g, '')}`;
  } catch (err) {
    answer.textContent = `🤖 ${friendlyError(err)}`;
  } finally {
    send.disabled = false;
  }
}

export function initAi(context) {
  ctx = context;
  aiEls = { btn: $('aiBtn'), out: $('aiOut'), dialog: $('aiDialog'), key: $('aiKeyInput'), msg: $('aiKeyMsg') };

  aiEls.btn.onclick = async () => {
    const key = getAiKey();
    const image = aiImage(ctx.media());
    if (!key || !image) return;
    const embedding = ctx.embedding(); // 按下當下的畫面特徵（給「記住這個畫面」用）
    const guess = ctx.fruitById[ctx.current()]?.name ?? '';
    aiEls.btn.disabled = true;
    aiEls.out.className = 'ai-out';
    aiEls.out.textContent = '🤖 AI 看圖中…（約 2–10 秒）';
    aiEls.out.hidden = false;
    try {
      const first = { role: 'user', parts: [{ text: aiPrompt(guess) }, { inline_data: { mime_type: 'image/jpeg', data: image } }] };
      const r = parseAiResponse(await callGemini(key, [first], AI_SCHEMA));
      convo = { contents: [first, { role: 'model', parts: [{ text: r.raw }] }], asked: 0 };
      renderAi(r, embedding);
      const id = matchItem(r.item, ctx.fruitById);
      const f = ctx.fruitById[id];
      ctx.record({ id, name: f?.name ?? r.item, emoji: f?.emoji ?? '🤖' }, { ai: `${{ good: '👍', warn: '⚠️', bad: '🚫' }[r.verdict] ?? ''}${r.condition}${r.label ? `（${r.label}）` : ''}` });
    } catch (err) {
      console.warn(err);
      aiEls.out.textContent = `🤖 ${friendlyError(err)}`;
    } finally {
      aiEls.btn.disabled = false;
    }
  };

  // 設定金鑰
  $('aiSetupBtn').onclick = () => {
    aiEls.key.value = '';
    aiEls.key.placeholder = getAiKey() ? `已設定（…${getAiKey().slice(-4)}），貼上新的會取代` : '貼上 API 金鑰';
    aiEls.msg.textContent = getAiKey() ? usageText(loadUsage(), usageDay()) : '';
    ctx.closeList();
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
}
