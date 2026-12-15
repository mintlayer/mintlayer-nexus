#!/usr/bin/env node
/**
 * Generates Tauri v2 icon assets in desktop/icons/ from app/public/mintlayer-nexus-m-icon.svg
 * using sharp (installed in app/node_modules/sharp).
 *
 * Outputs:
 *  - 32x32.png, 128x128.png, 128x128@2x.png (256x256), icon.png (512x512)
 *  - icon.ico (Windows multi-resolution PNG-in-ICO: 32, 48, 64, 128, 256)
 *  - icon.icns (macOS ICNS container: icp5 32, icp6 64, ic07 128, ic08 256, ic09 512)
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');
const req = createRequire(join(repoRoot, 'app', 'package.json'));
const sharp = req('sharp');

const svgPath = join(repoRoot, 'app', 'public', 'mintlayer-nexus-m-icon.svg');
const outDir = join(repoRoot, 'desktop', 'icons');
mkdirSync(outDir, { recursive: true });

const svgBuffer = readFileSync(svgPath);

async function renderPng(size) {
  return sharp(svgBuffer, { density: 384 })
    .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();
}

function buildIco(entries) {
  // ICONDIR header (6 bytes) + N * ICONDIRENTRY (16 bytes each) + payloads
  const headerSize = 6 + entries.length * 16;
  let offset = headerSize;
  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(entries.length, 4);

  entries.forEach(({ size, png }, i) => {
    const base = 6 + i * 16;
    header.writeUInt8(size >= 256 ? 0 : size, base + 0); // width (0 means 256)
    header.writeUInt8(size >= 256 ? 0 : size, base + 1); // height
    header.writeUInt8(0, base + 2); // palette count
    header.writeUInt8(0, base + 3); // reserved
    header.writeUInt16LE(1, base + 4); // color planes
    header.writeUInt16LE(32, base + 6); // bits per pixel
    header.writeUInt32LE(png.length, base + 8);
    header.writeUInt32LE(offset, base + 12);
    offset += png.length;
  });

  return Buffer.concat([header, ...entries.map((e) => e.png)]);
}

function buildIcns(chunks) {
  const parts = chunks.map(({ type, png }) => {
    const hdr = Buffer.alloc(8);
    hdr.write(type, 0, 4, 'ascii');
    hdr.writeUInt32BE(8 + png.length, 4);
    return Buffer.concat([hdr, png]);
  });
  const totalLen = 8 + parts.reduce((acc, p) => acc + p.length, 0);
  const fileHdr = Buffer.alloc(8);
  fileHdr.write('icns', 0, 4, 'ascii');
  fileHdr.writeUInt32BE(totalLen, 4);
  return Buffer.concat([fileHdr, ...parts]);
}

async function main() {
  const sizes = [32, 48, 64, 128, 256, 512];
  const bySize = new Map();
  for (const s of sizes) {
    bySize.set(s, await renderPng(s));
  }

  writeFileSync(join(outDir, '32x32.png'), bySize.get(32));
  writeFileSync(join(outDir, '128x128.png'), bySize.get(128));
  writeFileSync(join(outDir, '128x128@2x.png'), bySize.get(256));
  writeFileSync(join(outDir, 'icon.png'), bySize.get(512));

  const ico = buildIco([32, 48, 64, 128, 256].map((size) => ({ size, png: bySize.get(size) })));
  writeFileSync(join(outDir, 'icon.ico'), ico);

  const icns = buildIcns([
    { type: 'icp5', png: bySize.get(32) },
    { type: 'icp6', png: bySize.get(64) },
    { type: 'ic07', png: bySize.get(128) },
    { type: 'ic08', png: bySize.get(256) },
    { type: 'ic09', png: bySize.get(512) },
  ]);
  writeFileSync(join(outDir, 'icon.icns'), icns);

  console.log('[icons] Generated Tauri icons in desktop/icons/');
}

main().catch((err) => {
  console.error('[icons] Failed:', err);
  process.exit(1);
});
