// 每週自動重新訓練（排程用）：把使用者的備份檔併進訓練，兩個模型都重新訓練，沒變差才寫入。
// 用法：
//   node auto-retrain.mjs --import <備份檔路徑> [--as <檔名>]   只保留教過的畫面（拿掉 AI 金鑰、購物紀錄），存進 tools/taught/
//   node auto-retrain.mjs [--dry]                      重新訓練兩個模型並跑測試；最後一行印出 SUMMARY: published / unchanged / failed（--dry 只判斷不寫入）
// 寫入條件見 train.mjs 的 --auto：有教過的畫面、使用者實拍沒變差、網路照片測試集最多降 0.5%。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';

const here = new URL('.', import.meta.url);
const taughtDir = new URL('./taught/', import.meta.url);
const args = process.argv.slice(2);

if (args[0] === '--import') {
  await mkdir(taughtDir, { recursive: true });
  const asIdx = args.indexOf('--as');
  const asName = asIdx > 0 ? args[asIdx + 1] : null;
  for (const path of args.slice(1).filter((a, i, all) => a !== '--as' && all[i - 1] !== '--as')) {
    const data = JSON.parse(await readFile(path, 'utf8'));
    if (data.app !== 'fruit-picker') { console.log(`略過（不是挑食材的備份）：${path}`); continue; }
    // 只留下教過的畫面：AI 金鑰、購物紀錄不進訓練資料夾
    const clean = data.format === 1
      ? { app: data.app, format: 1, model: data.model, exportedAt: data.exportedAt, protos: data.protos }
      : { app: data.app, format: 2, exportedAt: data.exportedAt, models: data.models ?? {} };
    const name = (asName ?? basename(path)).replace(/[^\w.-]/g, '_').replace(/(\.json)?$/, '.json');
    await writeFile(new URL(name, taughtDir), JSON.stringify(clean));
    const frames = Object.values(clean.models ?? { m: clean.protos }).reduce((n, p) => n + Object.values(p ?? {}).reduce((m, l) => m + l.length, 0), 0);
    console.log(`已匯入 ${name}：教過的畫面 ${frames} 個`);
  }
  process.exit(0);
}

const run = (cmd, cmdArgs, env = {}) => {
  const r = spawnSync(cmd, cmdArgs, { cwd: here, env: { ...process.env, ...env }, encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
};
const resultOf = (out) => out.split('\n').find((l) => l.startsWith('RESULT:')) ?? 'RESULT: failed（沒有輸出結果）';
const taughtLine = (out) => out.split('\n').find((l) => l.startsWith('使用者教過的畫面')) ?? '使用者教過的畫面：0 個';

const extra = args.includes('--dry') ? ['--dry'] : []; // 試跑：只判斷、不寫入
const s1 = run('node', ['train.mjs', '--quick', '--auto', ...extra], { MODEL: 's1' });
console.log(`[主模型 S1] ${taughtLine(s1.out)}\n  ${resultOf(s1.out)}`);
const s0 = run('node', ['train.mjs', '--quick', '--auto', ...extra], { MODEL: 's0' });
console.log(`[輕量模型 S0] ${taughtLine(s0.out)}\n  ${resultOf(s0.out)}`);
const written = [s1, s0].some((r) => resultOf(r.out).startsWith('RESULT: written'));
if (s1.code || s0.code) { console.log(`SUMMARY: failed 訓練程式出錯\n${s1.out.slice(-1500)}\n${s0.out.slice(-1500)}`); process.exit(1); }
if (!written) { console.log('SUMMARY: unchanged 兩個模型都沒有寫入'); process.exit(0); }
const test = run('npm', ['test']);
const testLine = test.out.trim().split('\n').pop();
console.log(`[測試] ${testLine}`);
if (test.code || !/0 項失敗/.test(testLine)) { console.log('SUMMARY: failed 測試沒通過，不要發布'); process.exit(1); }
console.log(extra.length ? 'SUMMARY: dry-run 試跑：會寫入，但這次沒有改檔案' : 'SUMMARY: published 模型已更新、測試通過，可以提交並推送');
