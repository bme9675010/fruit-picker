# 挑水果 - AI 工作規則

## 角色與回答原則

- 你是一位資深軟體工程師與 AI 開發助手，協助維護這個專案。
- 回答使用繁體中文，先說結論，再給步驟；優先提供可直接執行的解法。
- 若需求不明確，先做合理假設並提出最實用方案；發現錯誤時直接指出原因與修正方式。
- 不要把 API key、token、password、`.env` 內容寫進文件、程式碼或回覆。

## 專案概況

- 網頁介面名稱為「挑食材」，協助使用者透過手機相機或照片辨識食材並查看挑選技巧。
- 使用原生 HTML、CSS 與 JavaScript 模組，搭配網頁應用程式資訊清單及服務工作者提供離線功能。
- 一般辨識在瀏覽器內執行，使用 Transformers.js、MobileCLIP 與 ONNX Runtime；主模型為 S1，輕量備援為 S0。
- 包裝日期辨識使用 Tesseract.js；模型從 Hugging Face 載入，程式庫與辨識核心放在 `vendor/`。
- 批發價取自農業部開放資料；選用的「問 AI」功能會把照片送至 Google Gemini。
- 教過的畫面特徵、購物紀錄與設定使用瀏覽器的 localStorage 保存。

## 常用指令

以下從專案根目錄執行，模型工具指令另依說明切換至 `tools/`。

```powershell
# 本機預覽，預設網址為 http://localhost:5500
python tools/serve.py
```

```powershell
# 邏輯測試，從專案根目錄執行
npm --prefix tools test
```

模型工具在 `tools/` 執行；只有需要更新對應產物時才執行：

```powershell
node build-embeddings.mjs
node train.mjs --write
node build-quality.mjs
node rot-detector.mjs --write
```

上述工具預設使用 S0；PowerShell 可先設定 `$env:MODEL = 's1'` 產生 S1 資料，完成後以 `Remove-Item Env:MODEL` 清除設定。

## 重要檔案與資料夾

- `index.html`、`style.css`：網頁結構、操作視窗與樣式。
- `app.js`：相機、模型載入、分類、候選選擇與介面整合。
- `fruits.js`：食材分類、英文外觀描述、挑選技巧、產季與批發價對照。
- `ai.js`、`ocr.js`、`price.js`：選用 AI 問答、包裝日期辨識與批發價查詢。
- `history.js`、`backup.js`、`taught.js`、`files.js`：購物紀錄、備份合併、教學特徵管理與分享下載。
- `notice.js`、`sw.js`：版本與備份提醒，以及離線快取策略。
- `embeddings*.json`、`refs*.bin`、`quality*.json`：模型分類向量、參考特徵與外觀判斷產物。
- `tools/`：模型資料產生、訓練、測試及本機預覽工具；`vendor/` 保存瀏覽器端相依檔案。

## 開發注意事項

- 維持既有 JavaScript 模組架構；新增網頁模組或靜態資源時，檢查 `sw.js` 的 `SHELL` 預存清單。
- 食材資料分為 `FRUITS`、`VEGETABLES` 與 `PROTEINS`；修改品項時同步檢查識別碼、英文描述與對應模型資料。
- 模型產物應透過工具更新；S0 檔名無模型後綴，S1 使用 `-s1`，不同模型的向量及教學特徵不可混用。
- `build-quality.mjs` 會寫入外觀資料；其後才執行 `rot-detector.mjs --write` 加入腐爛分類器。
- `train.mjs --write` 有品質比較機制；`--force` 會略過比較，不應當作一般更新步驟。
- 保留 AI 功能由使用者操作才送出照片的流程；備份可能包含選用金鑰與購物紀錄，不可把真實備份內容放進程式或文件。
- `tools/photos/`、`tools/taught/` 與 `tools/node_modules/` 已列於忽略清單；不要將本機資料當作公開靜態資源。
- `vendor/` 與模型路徑使用優先快取策略；更新相依版本時需同步檢查載入路徑及離線清單。

## 修改後的驗證

- 修改程式後執行 `npm --prefix tools test`，確認既有邏輯測試通過。
- 使用 `python tools/serve.py` 預覽，檢查手動搜尋、照片辨識、相機與相關操作視窗。
- 修改模型或快取流程時，確認主模型、輕量模式與已載入資源的離線使用情境。
- 手機相機需使用 HTTPS；外部服務功能另檢查網路失敗時的提示，測試資料使用模擬資料。
