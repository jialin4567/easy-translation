/**
 * 统一的浏览器 Blob 下载入口。
 *
 * 全仓导出（SRT / ZIP / 错误列表 TXT / CSV 等）都复用此函数，
 * 避免每个工作区重复实现 <a download> 与 objectURL 回收逻辑。
 */
export function triggerBlobDownload(filename: string, blob: Blob): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}
