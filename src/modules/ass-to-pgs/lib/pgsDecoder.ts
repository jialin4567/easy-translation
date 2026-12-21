/**
 * Blu-ray PGS（.sup）二进制解码与 Canvas 渲染（纯 TypeScript，零外部依赖）。
 * 解析 PCS / PDS / ODS / END 段，输出轻量 DisplaySet 供视频字幕预览使用。
 */

export interface PgsCropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PgsRenderedItem {
  objectId: number;
  windowId: number;
  x: number;
  y: number;
  width: number;
  height: number;
  crop?: PgsCropRect;
  indices: Uint8Array;
  palette: Uint8ClampedArray;
}

export interface PgsDisplaySet {
  ptsMs: number;
  endMs: number | null;
  videoWidth: number;
  videoHeight: number;
  items: PgsRenderedItem[];
}

export interface PgsTrack {
  videoWidth: number;
  videoHeight: number;
  displaySets: PgsDisplaySet[];
  visibleCueCount: number;
  durationMs: number;
  warnings: string[];
}

interface PcsCompositionObject {
  objectId: number;
  windowId: number;
  x: number;
  y: number;
  crop?: PgsCropRect;
}

interface PendingPcs {
  ptsMs: number;
  videoWidth: number;
  videoHeight: number;
  compositionState: number;
  paletteUpdateFlag: boolean;
  paletteId: number;
  objects: PcsCompositionObject[];
}

interface CachedObject {
  width: number;
  height: number;
  indices: Uint8Array;
}

interface PendingOds {
  version: number;
  width: number;
  height: number;
  expectedLength: number;
  chunks: Uint8Array[];
  received: number;
}

const SEGMENT_HEADER_SIZE = 13;
const PALETTE_SIZE = 256 * 4;

function readU16(bytes: Uint8Array, offset: number): number {
  if (offset + 2 > bytes.length) return 0;
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readU24(bytes: Uint8Array, offset: number): number {
  if (offset + 3 > bytes.length) return 0;
  return (
    (((bytes[offset] ?? 0) << 16) | ((bytes[offset + 1] ?? 0) << 8) | (bytes[offset + 2] ?? 0)) >>> 0
  );
}

function readU32(bytes: Uint8Array, offset: number): number {
  if (offset + 4 > bytes.length) return 0;
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function clampByte(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 255) return 255;
  return Math.round(value);
}

/** 将 PGS limited-range YCbCr 转为 RGBA，写入目标调色板。 */
function convertYcbcrToRgba(
  target: Uint8ClampedArray,
  entryId: number,
  y: number,
  cr: number,
  cb: number,
  alpha: number,
  useBt709: boolean,
): void {
  const yScaled = (y - 16) * 1.164383;
  const cbScaled = cb - 128;
  const crScaled = cr - 128;
  let r: number;
  let g: number;
  let b: number;
  if (useBt709) {
    r = yScaled + 1.792741 * crScaled;
    g = yScaled - 0.213249 * cbScaled - 0.532909 * crScaled;
    b = yScaled + 2.112402 * cbScaled;
  } else {
    r = yScaled + 1.596027 * crScaled;
    g = yScaled - 0.391762 * cbScaled - 0.812968 * crScaled;
    b = yScaled + 2.017232 * cbScaled;
  }
  const base = (entryId & 0xff) * 4;
  target[base] = clampByte(r);
  target[base + 1] = clampByte(g);
  target[base + 2] = clampByte(b);
  target[base + 3] = clampByte(alpha);
}

/** 解码 PGS RLE 数据为调色板索引位图，严格限制在 width*height 范围内。 */
export function decodePgsRle(
  data: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const maxWidth = Math.max(0, width);
  const maxHeight = Math.max(0, height);
  const total = maxWidth * maxHeight;
  const output = new Uint8Array(total);
  if (total === 0) return output;
  let x = 0;
  let y = 0;
  let cursor = 0;

  const writeRun = (length: number, color: number): void => {
    let remaining = length;
    while (remaining > 0 && y < maxHeight && x < maxWidth) {
      output[y * maxWidth + x] = color;
      x += 1;
      remaining -= 1;
    }
  };

  while (cursor < data.length && y < maxHeight) {
    const b = data[cursor] ?? 0;
    cursor += 1;
    if (b !== 0) {
      if (x < maxWidth) {
        output[y * maxWidth + x] = b;
        x += 1;
      }
      continue;
    }
    if (cursor >= data.length) break;
    const b2 = data[cursor] ?? 0;
    cursor += 1;
    if (b2 === 0) {
      // End of line：进入下一扫描行开头。
      x = 0;
      y += 1;
      continue;
    }
    const op = b2 & 0xc0;
    if (op === 0x00) {
      writeRun(b2, 0);
      continue;
    }
    if (op === 0x40) {
      if (cursor >= data.length) break;
      const b3 = data[cursor] ?? 0;
      cursor += 1;
      writeRun(((b2 & 0x3f) << 8) | b3, 0);
      continue;
    }
    if (op === 0x80) {
      if (cursor >= data.length) break;
      const color = data[cursor] ?? 0;
      cursor += 1;
      writeRun(b2 & 0x3f, color);
      continue;
    }
    // op === 0xc0：14-bit 长色段，需要 b3 与 color。
    if (cursor + 1 >= data.length) break;
    const b3 = data[cursor] ?? 0;
    const color = data[cursor + 1] ?? 0;
    cursor += 2;
    writeRun(((b2 & 0x3f) << 8) | b3, color);
  }
  return output;
}

function parsePcsPayload(payload: Uint8Array): PendingPcs | null {
  if (payload.length < 11) return null;
  const videoWidth = readU16(payload, 0);
  const videoHeight = readU16(payload, 2);
  const compositionState = payload[7] ?? 0;
  const paletteUpdateFlag = (payload[8] ?? 0) !== 0;
  const paletteId = payload[9] ?? 0;
  const objectCount = payload[10] ?? 0;
  const objects: PcsCompositionObject[] = [];
  let offset = 11;
  for (let index = 0; index < objectCount; index += 1) {
    if (offset + 8 > payload.length) return null;
    const objectId = readU16(payload, offset);
    const windowId = payload[offset + 2] ?? 0;
    const croppedFlag = payload[offset + 3] ?? 0;
    const x = readU16(payload, offset + 4);
    const y = readU16(payload, offset + 6);
    offset += 8;
    const entry: PcsCompositionObject = { objectId, windowId, x, y };
    if ((croppedFlag & 0x40) !== 0) {
      if (offset + 8 > payload.length) return null;
      const crop: PgsCropRect = {
        x: readU16(payload, offset),
        y: readU16(payload, offset + 2),
        w: readU16(payload, offset + 4),
        h: readU16(payload, offset + 6),
      };
      offset += 8;
      entry.crop = crop;
    }
    objects.push(entry);
  }
  return {
    ptsMs: 0,
    videoWidth,
    videoHeight,
    compositionState,
    paletteUpdateFlag,
    paletteId,
    objects,
  };
}

/** 解码完整 `.sup` 字节流；遇到截断或非法数据时记录 warnings 而不抛异常。 */
export function decodePgsSup(bytes: Uint8Array): PgsTrack {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(0);
  const warnings: string[] = [];
  const displaySets: PgsDisplaySet[] = [];
  const palettes = new Map<number, Uint8ClampedArray>();
  const objects = new Map<number, CachedObject>();
  const pendingOds = new Map<number, PendingOds>();
  let activeCompositionObjects: PcsCompositionObject[] = [];
  let pendingPcs: PendingPcs | null = null;
  let videoWidth = 0;
  let videoHeight = 0;

  const warn = (message: string): void => {
    if (warnings.length < 64) warnings.push(message);
  };

  const parsePds = (payload: Uint8Array): void => {
    if (payload.length < 2) {
      warn('PDS payload too short');
      return;
    }
    const paletteId = payload[0] ?? 0;
    const existing = palettes.get(paletteId);
    const palette = existing ?? new Uint8ClampedArray(PALETTE_SIZE);
    const useBt709 = videoHeight >= 720;
    let offset = 2;
    while (offset + 5 <= payload.length) {
      const entryId = payload[offset] ?? 0;
      const y = payload[offset + 1] ?? 0;
      const cr = payload[offset + 2] ?? 0;
      const cb = payload[offset + 3] ?? 0;
      const alpha = payload[offset + 4] ?? 0;
      convertYcbcrToRgba(palette, entryId, y, cr, cb, alpha, useBt709);
      offset += 5;
    }
    palettes.set(paletteId, palette);
  };

  const parseOds = (payload: Uint8Array): void => {
    if (payload.length < 4) {
      warn('ODS payload too short');
      return;
    }
    const objectId = readU16(payload, 0);
    const objectVersion = payload[2] ?? 0;
    const sequenceFlag = payload[3] ?? 0;
    const isFirst = (sequenceFlag & 0x80) !== 0;
    const isLast = (sequenceFlag & 0x40) !== 0;

    if (isFirst) {
      if (payload.length < 11) {
        warn(`ODS first packet too short for object ${objectId}`);
        return;
      }
      const expectedLength = readU24(payload, 4);
      const width = readU16(payload, 7);
      const height = readU16(payload, 9);
      const data = payload.slice(11);
      const pending: PendingOds = {
        version: objectVersion,
        width,
        height,
        expectedLength,
        chunks: [data],
        received: data.length,
      };
      pendingOds.set(objectId, pending);
    } else {
      const pending = pendingOds.get(objectId);
      if (!pending) {
        warn(`ODS continuation without first packet for object ${objectId}`);
        return;
      }
      if (pending.version !== objectVersion) {
        warn(`ODS version mismatch for object ${objectId}`);
        pendingOds.delete(objectId);
        return;
      }
      const data = payload.slice(4);
      pending.chunks.push(data);
      pending.received += data.length;
    }

    if (!isLast) return;
    const pending = pendingOds.get(objectId);
    if (!pending) {
      warn(`ODS last packet missing pending object ${objectId}`);
      return;
    }
    pendingOds.delete(objectId);
    const joinedLength = pending.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const joined = new Uint8Array(joinedLength);
    let writeOffset = 0;
    for (const chunk of pending.chunks) {
      joined.set(chunk, writeOffset);
      writeOffset += chunk.length;
    }
    const usableLength =
      pending.expectedLength > 0 && pending.expectedLength <= joined.length
        ? pending.expectedLength
        : joined.length;
    if (pending.expectedLength > 0 && joined.length < pending.expectedLength) {
      warn(`ODS data truncated for object ${objectId}`);
    }
    const rleData = joined.subarray(0, usableLength);
    const indices = decodePgsRle(rleData, pending.width, pending.height);
    objects.set(objectId, {
      width: pending.width,
      height: pending.height,
      indices,
    });
  };

  const commitDisplaySet = (): void => {
    if (!pendingPcs) {
      warn('END segment without preceding PCS');
      return;
    }
    const pcs = pendingPcs;
    pendingPcs = null;

    const commitWidth = pcs.videoWidth > 0 ? pcs.videoWidth : videoWidth;
    const commitHeight = pcs.videoHeight > 0 ? pcs.videoHeight : videoHeight;
    const palette = palettes.get(pcs.paletteId) ?? new Uint8ClampedArray(PALETTE_SIZE);
    const items: PgsRenderedItem[] = [];
    for (const compositionObject of pcs.objects) {
      const object = objects.get(compositionObject.objectId);
      if (!object) {
        warn(`PCS references missing object ${compositionObject.objectId}`);
        continue;
      }
      items.push({
        objectId: compositionObject.objectId,
        windowId: compositionObject.windowId,
        x: compositionObject.x,
        y: compositionObject.y,
        width: object.width,
        height: object.height,
        ...(compositionObject.crop ? { crop: { ...compositionObject.crop } } : {}),
        indices: object.indices,
        palette: palette.slice(),
      });
    }
    const displaySet: PgsDisplaySet = {
      ptsMs: pcs.ptsMs,
      endMs: null,
      videoWidth: commitWidth,
      videoHeight: commitHeight,
      items,
    };
    const previous = displaySets[displaySets.length - 1];
    if (previous && previous.endMs === null) {
      previous.endMs = pcs.ptsMs;
    }
    displaySets.push(displaySet);
  };

  let offset = 0;
  while (offset + 2 <= input.length) {
    const magic = (input[offset] ?? 0) === 0x50 && (input[offset + 1] ?? 0) === 0x47;
    if (!magic) {
      warn(`Invalid segment magic at offset ${offset}`);
      let next = -1;
      for (let scan = offset + 1; scan + 1 < input.length; scan += 1) {
        if (input[scan] === 0x50 && input[scan + 1] === 0x47) {
          next = scan;
          break;
        }
      }
      if (next < 0) break;
      offset = next;
      continue;
    }
    if (offset + SEGMENT_HEADER_SIZE > input.length) {
      warn('Truncated segment header');
      break;
    }
    const pts = readU32(input, offset + 2);
    const ptsMs = Math.round(pts / 90);
    const type = input[offset + 10] ?? 0;
    const size = readU16(input, offset + 11);
    const payloadStart = offset + SEGMENT_HEADER_SIZE;
    if (payloadStart + size > input.length) {
      warn(`Truncated segment payload (type 0x${type.toString(16)})`);
      break;
    }
    const payload = input.subarray(payloadStart, payloadStart + size);
    offset = payloadStart + size;

    if (type === 0x16) {
      const parsed = parsePcsPayload(payload);
      if (!parsed) {
        warn('Malformed PCS payload');
        continue;
      }
      parsed.ptsMs = ptsMs;
      if (parsed.videoWidth > 0) videoWidth = parsed.videoWidth;
      if (parsed.videoHeight > 0) videoHeight = parsed.videoHeight;
      if ((parsed.compositionState & 0xc0) !== 0) {
        palettes.clear();
        objects.clear();
        pendingOds.clear();
        activeCompositionObjects = [];
      }
      if (parsed.objects.length > 0) {
        activeCompositionObjects = parsed.objects;
      } else if (parsed.paletteUpdateFlag) {
        parsed.objects = activeCompositionObjects;
      }
      pendingPcs = parsed;
      continue;
    }
    if (type === 0x14) {
      parsePds(payload);
      continue;
    }
    if (type === 0x15) {
      parseOds(payload);
      continue;
    }
    if (type === 0x80) {
      commitDisplaySet();
      continue;
    }
    warn(`Unknown segment type 0x${type.toString(16)}`);
  }

  const visibleCueCount = displaySets.reduce(
    (count, set) => count + (set.items.length > 0 ? 1 : 0),
    0,
  );
  const durationMs = displaySets.length > 0 ? displaySets[displaySets.length - 1]!.ptsMs : 0;
  const lastSet = displaySets[displaySets.length - 1];
  const finalWidth = videoWidth || lastSet?.videoWidth || 0;
  const finalHeight = videoHeight || lastSet?.videoHeight || 0;

  return {
    videoWidth: finalWidth,
    videoHeight: finalHeight,
    displaySets,
    visibleCueCount,
    durationMs,
    warnings,
  };
}

/** 二分查找给定时间点正在显示的 DisplaySet；命中清屏帧或空档返回 null。 */
export function findActivePgsDisplaySet(
  track: PgsTrack,
  timeMs: number,
): PgsDisplaySet | null {
  const sets = track.displaySets;
  if (sets.length === 0) return null;
  let low = 0;
  let high = sets.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const pts = sets[mid]?.ptsMs ?? 0;
    if (pts <= timeMs) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (found < 0) return null;
  const candidate = sets[found]!;
  if (candidate.items.length === 0) return null;
  if (candidate.endMs !== null && timeMs >= candidate.endMs) return null;
  return candidate;
}

/** 将单个 PGS 对象（考虑 crop）渲染为 RGBA 像素缓冲。 */
export function renderPgsItemToRgba(item: PgsRenderedItem): Uint8ClampedArray {
  const srcWidth = Math.max(0, item.width);
  const srcHeight = Math.max(0, item.height);
  let offsetX = 0;
  let offsetY = 0;
  let outWidth = srcWidth;
  let outHeight = srcHeight;
  if (item.crop) {
    offsetX = clamp(item.crop.x, 0, srcWidth);
    offsetY = clamp(item.crop.y, 0, srcHeight);
    const rawW = Math.max(0, item.crop.w);
    const rawH = Math.max(0, item.crop.h);
    outWidth = Math.min(rawW, srcWidth - offsetX);
    outHeight = Math.min(rawH, srcHeight - offsetY);
  }
  const output = new Uint8ClampedArray(Math.max(0, outWidth * outHeight * 4));
  if (srcWidth <= 0 || srcHeight <= 0 || outWidth <= 0 || outHeight <= 0) return output;
  const indices = item.indices;
  const palette = item.palette;
  for (let y = 0; y < outHeight; y += 1) {
    const srcRow = (y + offsetY) * srcWidth + offsetX;
    const dstRow = y * outWidth * 4;
    for (let x = 0; x < outWidth; x += 1) {
      const colorIndex = indices[srcRow + x] ?? 0;
      const paletteBase = colorIndex * 4;
      const dst = dstRow + x * 4;
      output[dst] = palette[paletteBase] ?? 0;
      output[dst + 1] = palette[paletteBase + 1] ?? 0;
      output[dst + 2] = palette[paletteBase + 2] ?? 0;
      output[dst + 3] = palette[paletteBase + 3] ?? 0;
    }
  }
  return output;
}

function getItemRenderSize(item: PgsRenderedItem): { width: number; height: number; offsetX: number; offsetY: number } {
  const srcWidth = Math.max(0, item.width);
  const srcHeight = Math.max(0, item.height);
  if (!item.crop) return { width: srcWidth, height: srcHeight, offsetX: 0, offsetY: 0 };
  const offsetX = clamp(item.crop.x, 0, srcWidth);
  const offsetY = clamp(item.crop.y, 0, srcHeight);
  return {
    width: Math.min(Math.max(0, item.crop.w), srcWidth - offsetX),
    height: Math.min(Math.max(0, item.crop.h), srcHeight - offsetY),
    offsetX,
    offsetY,
  };
}

/** 将 DisplaySet 绘制到 Canvas；传入 null 时仅清屏。 */
export function renderPgsDisplaySetToCanvas(
  canvas: HTMLCanvasElement,
  ds: PgsDisplaySet | null,
  fallbackWidth = 1920,
  fallbackHeight = 1080,
): void {
  const width =
    ds && ds.videoWidth > 0 ? ds.videoWidth : fallbackWidth > 0 ? fallbackWidth : canvas.width;
  const height =
    ds && ds.videoHeight > 0 ? ds.videoHeight : fallbackHeight > 0 ? fallbackHeight : canvas.height;
  const targetWidth = width > 0 ? Math.round(width) : 1920;
  const targetHeight = height > 0 ? Math.round(height) : 1080;
  if (canvas.width !== targetWidth) canvas.width = targetWidth;
  if (canvas.height !== targetHeight) canvas.height = targetHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!ds) return;
  ctx.imageSmoothingEnabled = false;

  for (const item of ds.items) {
    const size = getItemRenderSize(item);
    if (size.width <= 0 || size.height <= 0) continue;
    const rgba = renderPgsItemToRgba(item);
    if (rgba.length === 0) continue;
    const drawX = item.x + size.offsetX;
    const drawY = item.y + size.offsetY;
    let imageData: ImageData | null = null;
    if (typeof ImageData !== 'undefined') {
      try {
        imageData = new ImageData(new Uint8ClampedArray(rgba), size.width, size.height);
      } catch {
        imageData = null;
      }
    }
    if (!imageData && typeof ctx.createImageData === 'function') {
      imageData = ctx.createImageData(size.width, size.height);
      imageData.data.set(rgba);
    }
    if (!imageData) continue;

    if (typeof document !== 'undefined') {
      const tempCanvas = document.createElement('canvas');
      tempCanvas.width = size.width;
      tempCanvas.height = size.height;
      const tempCtx = tempCanvas.getContext('2d');
      if (!tempCtx) continue;
      tempCtx.putImageData(imageData, 0, 0);
      if (typeof ctx.drawImage === 'function') {
        ctx.drawImage(tempCanvas, drawX, drawY);
      } else if (typeof ctx.putImageData === 'function') {
        ctx.putImageData(imageData, drawX, drawY);
      }
    } else if (typeof ctx.putImageData === 'function') {
      ctx.putImageData(imageData, drawX, drawY);
    }
  }
}
