import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { gzipSync } from 'node:zlib';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { extractTgzArchive } from './tar-extract';

interface TarEntrySpec {
  name: string;
  typeFlag?: string; // '0' file, '5' dir, '2' symlink, 'L' longlink, 'x' pax
  content?: Buffer | string;
}

function writeString(buf: Buffer, offset: number, maxLen: number, str: string): void {
  const bytes = Buffer.from(str, 'utf8');
  bytes.subarray(0, maxLen).copy(buf, offset);
}

function writeOctal(buf: Buffer, offset: number, fieldLen: number, val: number): void {
  const oct = val.toString(8).padStart(fieldLen - 1, '0') + '\0';
  Buffer.from(oct, 'ascii').copy(buf, offset);
}

function buildTgz(entries: TarEntrySpec[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const data = e.content
      ? Buffer.isBuffer(e.content)
        ? e.content
        : Buffer.from(e.content, 'utf8')
      : Buffer.alloc(0);
    const header = Buffer.alloc(512, 0);
    writeString(header, 0, 100, e.name);
    writeOctal(header, 100, 8, 0o644);
    writeOctal(header, 108, 8, 1000);
    writeOctal(header, 116, 8, 1000);
    writeOctal(header, 124, 12, data.length);
    writeOctal(header, 136, 12, Math.floor(Date.now() / 1000));
    header.fill(0x20, 148, 156); // spaces for checksum computation
    header[156] = (e.typeFlag ?? '0').charCodeAt(0);
    writeString(header, 257, 6, 'ustar\0');
    writeString(header, 263, 2, '00');

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    const chk = sum.toString(8).padStart(6, '0') + '\0 ';
    Buffer.from(chk, 'ascii').copy(header, 148);

    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0)); // EOF blocks
  return gzipSync(Buffer.concat(blocks));
}

let destDir: string;

beforeEach(() => {
  destDir = mkdtempSync(join(tmpdir(), 'tar-extract-test-'));
});

afterEach(() => {
  rmSync(destDir, { recursive: true, force: true });
});

describe('extractTgzArchive', () => {
  it('extracts files and directories cleanly', () => {
    const tgz = buildTgz([
      { name: 'package/', typeFlag: '5' },
      { name: 'package/plugin.json', content: '{"id":"demo"}' },
      { name: 'package/src/index.mjs', content: 'export const handler = () => {};' },
    ]);
    extractTgzArchive(tgz, destDir);
    expect(readFileSync(join(destDir, 'package', 'plugin.json'), 'utf8')).toBe('{"id":"demo"}');
    expect(readFileSync(join(destDir, 'package', 'src', 'index.mjs'), 'utf8')).toContain('handler');
  });

  it('extracts the real examples/mlusdt-price.tgz archive', () => {
    const samplePath = resolve(process.cwd(), '..', 'examples', 'mlusdt-price.tgz');
    if (!existsSync(samplePath)) return;
    const tgz = readFileSync(samplePath);
    extractTgzArchive(tgz, destDir);
    // Archive may be flat or nested under a single dir
    const flatManifest = join(destDir, 'plugin.json');
    const nestedManifest = join(destDir, 'mlusdt-price', 'plugin.json');
    expect(existsSync(flatManifest) || existsSync(nestedManifest)).toBe(true);
  });

  it('supports PAX extended path headers', () => {
    const paxLine = '30 path=deep/nested/file.txt\n';
    const tgz = buildTgz([
      { name: 'PaxHeader/ignored', typeFlag: 'x', content: paxLine },
      { name: 'truncated', typeFlag: '0', content: 'hello-pax' },
    ]);
    extractTgzArchive(tgz, destDir);
    expect(readFileSync(join(destDir, 'deep', 'nested', 'file.txt'), 'utf8')).toBe('hello-pax');
  });

  it('rejects ../ path traversal entries', () => {
    const tgz = buildTgz([{ name: '../escape.txt', content: 'pwn' }]);
    expect(() => extractTgzArchive(tgz, destDir)).toThrow('escaping extraction directory');
  });

  it('rejects Windows-style ..\\ path traversal entries', () => {
    const tgz = buildTgz([{ name: 'sub\\..\\..\\escape.txt', content: 'pwn' }]);
    expect(() => extractTgzArchive(tgz, destDir)).toThrow('escaping extraction directory');
  });

  it('rejects symlink entries before writing to disk', () => {
    const tgz = buildTgz([{ name: 'evil-link', typeFlag: '2' }]);
    expect(() => extractTgzArchive(tgz, destDir)).toThrow('escaping extraction directory');
  });

  it('rejects corrupt non-gzip data', () => {
    expect(() => extractTgzArchive(Buffer.from('not-a-tgz'), destDir)).toThrow('Failed to extract archive');
  });
});
