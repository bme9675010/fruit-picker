// 把檔案交給使用者：手機支援「分享」就跳出分享選單（可以直接選 Google Drive、LINE…），不支援就照舊下載。
// 回傳 'shared' | 'downloaded' | 'cancelled'。必須在按鈕的點擊處理中直接呼叫（瀏覽器要求使用者手勢）。
export async function shareOrDownload(blob, filename, title) {
  const file = new File([blob], filename, { type: blob.type });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title });
      return 'shared';
    } catch (err) {
      if (err.name === 'AbortError') return 'cancelled';
      // 其他錯誤（例如不允許分享這種檔案）：改用下載
    }
  }
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return 'downloaded';
}
