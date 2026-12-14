export type DetectedSubtitleEncoding =
  | 'utf-8-bom'
  | 'utf-8'
  | 'utf-16le-bom'
  | 'utf-16be-bom'
  | 'gbk';

export interface DecodedSubtitleText {
  text: string;
  encoding: DetectedSubtitleEncoding;
}

/**
 * 自动识别并解码 SRT 字节流：优先检测 UTF-8/UTF-16 BOM，其次严格 UTF-8，
 * 失败则回退 GBK/GB18030。
 * 返回的文本已移除开头 BOM，保留原始换行符由具体解析器统一规范化。
 */
export function decodeSubtitleBytes(bytes: Uint8Array): DecodedSubtitleText {
  const hasUtf8Bom =
    bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const hasUtf16LeBom = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe;
  const hasUtf16BeBom = bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff;

  if (hasUtf8Bom) {
    const text = new TextDecoder('utf-8').decode(bytes.subarray(3));
    return { text, encoding: 'utf-8-bom' };
  }

  if (hasUtf16LeBom) {
    const text = new TextDecoder('utf-16le').decode(bytes.subarray(2));
    return { text: stripUtf8Bom(text), encoding: 'utf-16le-bom' };
  }

  if (hasUtf16BeBom) {
    const text = new TextDecoder('utf-16be').decode(bytes.subarray(2));
    return { text: stripUtf8Bom(text), encoding: 'utf-16be-bom' };
  }

  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { text, encoding: 'utf-8' };
  } catch {
    const text = new TextDecoder('gb18030').decode(bytes).replace(/^\uFEFF/, '');
    return { text, encoding: 'gbk' };
  }
}

export function stripUtf8Bom(text: string): string {
  return text.replace(/^\uFEFF/, '');
}

/** 将编码枚举映射为界面展示用文案，未知值原样返回。 */
export function subtitleEncodingLabel(encoding: DetectedSubtitleEncoding | string): string {
  switch (encoding) {
    case 'utf-8-bom':
      return 'UTF-8 BOM';
    case 'utf-8':
      return 'UTF-8';
    case 'utf-16le-bom':
      return 'UTF-16 LE BOM';
    case 'utf-16be-bom':
      return 'UTF-16 BE BOM';
    case 'gbk':
      return 'GBK';
    default:
      return encoding;
  }
}
