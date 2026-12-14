import { describe, expect, it } from 'vitest';
import { decodeSubtitleBytes, subtitleEncodingLabel } from '@/lib/encoding';

const SRT_CONTENT = '1\n00:00:01,000 --> 00:00:03,000\n你好，world!\n';

function encodeUtf16LeWithBom(text: string): Uint8Array {
  const body = Buffer.from(text, 'utf16le');
  const out = new Uint8Array(body.length + 2);
  out[0] = 0xff;
  out[1] = 0xfe;
  out.set(body, 2);
  return out;
}

function encodeUtf16BeWithBom(text: string): Uint8Array {
  const body = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    body[i * 2] = code >> 8;
    body[i * 2 + 1] = code & 0xff;
  }
  const out = new Uint8Array(body.length + 2);
  out[0] = 0xfe;
  out[1] = 0xff;
  out.set(body, 2);
  return out;
}

describe('decodeSubtitleBytes UTF-16 BOM', () => {
  it('解码 UTF-16 LE BOM（中英混排 SRT）', () => {
    const decoded = decodeSubtitleBytes(encodeUtf16LeWithBom(SRT_CONTENT));

    expect(decoded.encoding).toBe('utf-16le-bom');
    expect(decoded.text).toBe(SRT_CONTENT);
    expect(decoded.text.startsWith('\uFEFF')).toBe(false);
  });

  it('解码 UTF-16 BE BOM（中英混排 SRT）', () => {
    const decoded = decodeSubtitleBytes(encodeUtf16BeWithBom(SRT_CONTENT));

    expect(decoded.encoding).toBe('utf-16be-bom');
    expect(decoded.text).toBe(SRT_CONTENT);
    expect(decoded.text.startsWith('\uFEFF')).toBe(false);
  });

  it('中文/英文纯文本同样可解码', () => {
    const text = '第一行字幕\nSecond line\n';
    expect(decodeSubtitleBytes(encodeUtf16LeWithBom(text)).text).toBe(text);
    expect(decodeSubtitleBytes(encodeUtf16BeWithBom(text)).text).toBe(text);
  });

  it('保留既有 UTF-8 BOM 检测行为', () => {
    const body = Buffer.from(SRT_CONTENT, 'utf-8');
    const bytes = new Uint8Array(body.length + 3);
    bytes.set([0xef, 0xbb, 0xbf], 0);
    bytes.set(body, 3);

    const decoded = decodeSubtitleBytes(bytes);
    expect(decoded.encoding).toBe('utf-8-bom');
    expect(decoded.text).toBe(SRT_CONTENT);
  });

  it('subtitleEncodingLabel 覆盖新增枚举', () => {
    expect(subtitleEncodingLabel('utf-16le-bom')).toBe('UTF-16 LE BOM');
    expect(subtitleEncodingLabel('utf-16be-bom')).toBe('UTF-16 BE BOM');
    expect(subtitleEncodingLabel('未知编码')).toBe('未知编码');
  });
});
