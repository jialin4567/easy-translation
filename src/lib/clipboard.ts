/**
 * 跨环境剪贴板复制工具。
 *
 * 背景：局域网 HTTP 访问属于非安全上下文（insecure context），此时浏览器可能不暴露
 * `navigator.clipboard`，或暴露了但写入时 reject。这里优先使用异步 Clipboard API，
 * 不可用或失败时降级到隐藏 `<textarea>` + `document.execCommand('copy')`，
 * 并把最终是否成功如实返回给调用方，避免界面无条件提示“已复制”。
 */

function legacyCopyText(text: string): boolean {
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';

  const selection = typeof document.getSelection === 'function' ? document.getSelection() : null;
  const previousRange =
    selection && selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null;

  let succeeded = false;
  try {
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    succeeded = document.execCommand('copy');
  } catch {
    succeeded = false;
  } finally {
    if (textarea.parentNode) textarea.parentNode.removeChild(textarea);
    if (selection && previousRange) {
      selection.removeAllRanges();
      selection.addRange(previousRange);
    }
  }

  return succeeded;
}

/**
 * 复制文本到剪贴板，返回是否真正复制成功。
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  const clipboard =
    typeof navigator !== 'undefined' && navigator.clipboard ? navigator.clipboard : undefined;

  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // 非安全上下文或权限被拒时继续走 execCommand 兜底。
    }
  }

  return legacyCopyText(text);
}
