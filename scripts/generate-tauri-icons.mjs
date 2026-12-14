#!/usr/bin/env node
/**
 * 生成 Tauri 桌面图标集（深色系）。
 *
 * 设计：深海军蓝圆角底板 + 字幕卡片 + 三条字幕行（白 / 青 / 靛）。
 * 纯 Node 实现 PNG / ICO / ICNS 编码，不依赖任何第三方包；
 * PNG 使用 zlib + CRC32，ICO 内嵌 PNG（Vista+），ICNS 使用 PNG 元素（macOS 10.7+）。
 */

import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'src-tauri', 'icons');
mkdirSync(outDir, { recursive: true });

/* ------------------------------- PNG 编码 ------------------------------- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ------------------------------- 图形绘制 ------------------------------- */

const clamp01 = (value) => Math.min(1, Math.max(0, value));
const mix = (a, b, t) => a + (b - a) * t;

function inRoundedRect(u, v, x0, y0, x1, y1, radius) {
  const cx = Math.max(x0 + radius, Math.min(u, x1 - radius));
  const cy = Math.max(y0 + radius, Math.min(v, y1 - radius));
  const dx = u - cx;
  const dy = v - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function inTriangle(u, v, ax, ay, bx, by, cx, cy) {
  const d1 = (u - bx) * (ay - by) - (ax - bx) * (v - by);
  const d2 = (u - cx) * (by - cy) - (bx - cx) * (v - cy);
  const d3 = (u - ax) * (cy - ay) - (cx - ax) * (v - ay);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

function blend(base, color, alpha) {
  const a = clamp01(alpha);
  return [
    mix(base[0], color[0], a),
    mix(base[1], color[1], a),
    mix(base[2], color[2], a),
    mix(base[3], color[3] ?? 255, a),
  ];
}

/** 归一化坐标 (u, v) → RGBA（0–255）。 */
function sample(u, v) {
  // 圆角底板外透明。
  if (!inRoundedRect(u, v, 0.02, 0.02, 0.98, 0.98, 0.215)) {
    return [0, 0, 0, 0];
  }

  // 垂直渐变：深海蓝 → 石板蓝。
  const t = clamp01(v);
  let color = [
    mix(9, 24, t),
    mix(15, 37, t),
    mix(28, 62, t),
    255,
  ];

  // 左上角冷色辉光。
  const glow = Math.max(0, 1 - Math.hypot(u - 0.18, v - 0.12) / 0.85);
  color = blend(color, [30, 64, 175], 0.22 * glow * glow);

  // 底板内描边。
  const outer = inRoundedRect(u, v, 0.045, 0.045, 0.955, 0.955, 0.195);
  if (outer) color = blend(color, [71, 85, 105], 0.16);

  // 字幕卡片：外描边 + 内填充。
  if (inRoundedRect(u, v, 0.155, 0.205, 0.845, 0.715, 0.095)) {
    color = blend(color, [59, 76, 110], 0.9);
  }
  if (inRoundedRect(u, v, 0.168, 0.218, 0.832, 0.702, 0.085)) {
    const cardGradient = mix(0.0, 1.0, clamp01((v - 0.218) / 0.484));
    color = blend(color, [19 + cardGradient * 6, 30 + cardGradient * 8, 51 + cardGradient * 12], 1);
  }

  // 卡片左下角小尾巴（对话气泡）。
  if (inTriangle(u, v, 0.215, 0.69, 0.215, 0.855, 0.395, 0.69)) {
    color = blend(color, [25, 37, 61], 1);
  }

  // 三条字幕行：白 / 青 / 靛，宽度递减。
  const bars = [
    { y: 0.345, x0: 0.255, x1: 0.745, color: [248, 250, 252] },
    { y: 0.47, x0: 0.255, x1: 0.655, color: [34, 211, 238] },
    { y: 0.595, x0: 0.255, x1: 0.565, color: [129, 140, 248] },
  ];
  for (const bar of bars) {
    if (inRoundedRect(u, v, bar.x0, bar.y - 0.037, bar.x1, bar.y + 0.037, 0.037)) {
      // 轻微高光，让纯色条更有层次。
      const shade = 1 - 0.06 * clamp01((v - (bar.y - 0.037)) / 0.074);
      color = blend(color, bar.color.map((channel) => channel * shade), 1);
    }
  }

  return color;
}

function renderRgba(size) {
  // 边缘抗锯齿：小尺寸使用更高倍超采样。
  const supersample = size >= 512 ? 2 : size >= 128 ? 3 : 4;
  const samplesPerPixel = supersample * supersample;
  const buffer = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let premulR = 0;
      let premulG = 0;
      let premulB = 0;
      for (let sy = 0; sy < supersample; sy += 1) {
        for (let sx = 0; sx < supersample; sx += 1) {
          const u = (x + (sx + 0.5) / supersample) / size;
          const v = (y + (sy + 0.5) / supersample) / size;
          const [pr, pg, pb, pa] = sample(u, v);
          const alpha = pa / 255;
          r += pr;
          g += pg;
          b += pb;
          a += pa;
          premulR += pr * alpha;
          premulG += pg * alpha;
          premulB += pb * alpha;
        }
      }
      const alphaAvg = a / samplesPerPixel;
      const offset = (y * size + x) * 4;
      if (alphaAvg <= 0.5) {
        buffer[offset] = 0;
        buffer[offset + 1] = 0;
        buffer[offset + 2] = 0;
        buffer[offset + 3] = 0;
        continue;
      }
      const alphaSum = alphaAvg / 255;
      buffer[offset] = Math.round(clamp01(premulR / samplesPerPixel / alphaSum / 255) * 255);
      buffer[offset + 1] = Math.round(clamp01(premulG / samplesPerPixel / alphaSum / 255) * 255);
      buffer[offset + 2] = Math.round(clamp01(premulB / samplesPerPixel / alphaSum / 255) * 255);
      buffer[offset + 3] = Math.round(alphaAvg);
    }
  }
  return buffer;
}

function renderPng(size) {
  return encodePng(size, size, renderRgba(size));
}

/* ------------------------------- ICO / ICNS ------------------------------ */

function buildIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);

  const directory = Buffer.alloc(16 * images.length);
  let offset = 6 + directory.length;
  images.forEach(({ size, png }, index) => {
    const entry = index * 16;
    directory[entry] = size >= 256 ? 0 : size;
    directory[entry + 1] = size >= 256 ? 0 : size;
    directory[entry + 2] = 0;
    directory[entry + 3] = 0;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(png.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });

  return Buffer.concat([header, directory, ...images.map((image) => image.png)]);
}

function buildIcns(images) {
  const elements = images.map(({ type, png }) => {
    const header = Buffer.alloc(8);
    header.write(type, 0, 'ascii');
    header.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([header, png]);
  });
  const body = Buffer.concat(elements);
  const header = Buffer.alloc(8);
  header.write('icns', 0, 'ascii');
  header.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([header, body]);
}

/* --------------------------------- 输出 --------------------------------- */

const png32 = renderPng(32);
const png128 = renderPng(128);
const png256 = renderPng(256);
const png512 = renderPng(512);
const png1024 = renderPng(1024);

writeFileSync(join(outDir, '32x32.png'), png32);
writeFileSync(join(outDir, '128x128.png'), png128);
writeFileSync(join(outDir, '128x128@2x.png'), png256);
writeFileSync(join(outDir, 'icon.png'), png1024);
// 额外尺寸：方便 Windows 资源管理器与 Linux 包使用。
writeFileSync(join(outDir, 'icon-512.png'), png512);
writeFileSync(join(outDir, 'icon-256.png'), png256);

const ico = buildIco([
  { size: 16, png: renderPng(16) },
  { size: 24, png: renderPng(24) },
  { size: 32, png: png32 },
  { size: 48, png: renderPng(48) },
  { size: 64, png: renderPng(64) },
  { size: 128, png: png128 },
  { size: 256, png: png256 },
]);
writeFileSync(join(outDir, 'icon.ico'), ico);

const icns = buildIcns([
  { type: 'icp4', png: renderPng(16) },
  { type: 'icp5', png: renderPng(32) },
  { type: 'icp6', png: renderPng(64) },
  { type: 'ic07', png: png128 },
  { type: 'ic08', png: png256 },
  { type: 'ic09', png: png512 },
  { type: 'ic10', png: png1024 },
]);
writeFileSync(join(outDir, 'icon.icns'), icns);

console.log(`icons written to ${outDir}`);
console.log(`png32=${png32.length}B png128=${png128.length}B png256=${png256.length}B png512=${png512.length}B png1024=${png1024.length}B`);
console.log(`ico=${ico.length}B icns=${icns.length}B`);
