'use strict';
// 最小的 zip 读取器（只读，不依赖第三方库）：支持“存储”和“deflate”两种压缩，不支持加密和 zip64。
// 题库导入用它从管理员上传的 zip 里取出 PDF。文件名只用来显示和给 AI 做线索，从不拿来当磁盘路径。
const fs = require('fs');
const zlib = require('zlib');

class ZipError extends Error { constructor(code, message) { super(message); this.code = code; } }

function decodeName(buf, flags) {
  if (flags & 0x800) return buf.toString('utf8');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch (e) { /* 不是 UTF-8 */ }
  try { return new TextDecoder('gbk').decode(buf); } catch (e) { return buf.toString('latin1'); } // Windows 中文压缩软件常用 GBK
}

function readAt(fd, pos, len) {
  const b = Buffer.alloc(len);
  let got = 0;
  while (got < len) {
    const n = fs.readSync(fd, b, got, len - got, pos + got);
    if (n <= 0) break;
    got += n;
  }
  if (got < len) throw new ZipError('ZIP_TRUNCATED', '压缩包不完整。');
  return b;
}

// 返回条目列表：{ name, size, csize, method, flags, offset, isDir }
function listEntries(file, { maxEntries = 5000 } = {}) {
  const fd = fs.openSync(file, 'r');
  try {
    const total = fs.fstatSync(fd).size;
    if (total < 22) throw new ZipError('NOT_ZIP', '这不是有效的 zip 文件。');
    const tailLen = Math.min(total, 22 + 65535);
    const tail = readAt(fd, total - tailLen, tailLen);
    let e = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { e = i; break; }
    if (e < 0) throw new ZipError('NOT_ZIP', '这不是有效的 zip 文件。');
    const count = tail.readUInt16LE(e + 10), cdSize = tail.readUInt32LE(e + 12), cdOff = tail.readUInt32LE(e + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) throw new ZipError('ZIP64', '这个压缩包太大（zip64），请分成几个小包再传。');
    if (count > maxEntries) throw new ZipError('TOO_MANY', `压缩包里的文件太多（超过 ${maxEntries} 个），请分成几个小包再传。`);
    if (cdOff + cdSize > total) throw new ZipError('ZIP_TRUNCATED', '压缩包不完整。');
    const cd = readAt(fd, cdOff, cdSize);
    const out = [];
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) throw new ZipError('BAD_ZIP', '压缩包的目录损坏。');
      const flags = cd.readUInt16LE(p + 8), method = cd.readUInt16LE(p + 10), csize = cd.readUInt32LE(p + 20), size = cd.readUInt32LE(p + 24);
      const nl = cd.readUInt16LE(p + 28), el = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32), offset = cd.readUInt32LE(p + 42);
      if (p + 46 + nl > cd.length) throw new ZipError('BAD_ZIP', '压缩包的目录损坏。');
      const name = decodeName(cd.subarray(p + 46, p + 46 + nl), flags).replace(/\\/g, '/');
      out.push({ name, size, csize, method, flags, offset, isDir: name.endsWith('/') });
      p += 46 + nl + el + cl;
    }
    return out;
  } finally { fs.closeSync(fd); }
}

// 读出一个条目的内容；解压后超过 maxBytes 就报错（防“压缩炸弹”）
function readEntry(file, entry, { maxBytes }) {
  if (entry.flags & 1) throw new ZipError('ENCRYPTED', '压缩包里有加密的文件，不支持。');
  if (entry.size > maxBytes) throw new ZipError('ENTRY_TOO_LARGE', '文件太大。');
  const fd = fs.openSync(file, 'r');
  try {
    const lh = readAt(fd, entry.offset, 30);
    if (lh.readUInt32LE(0) !== 0x04034b50) throw new ZipError('BAD_ZIP', '压缩包损坏。');
    const start = entry.offset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
    const raw = readAt(fd, start, entry.csize);
    if (entry.method === 0) { if (raw.length > maxBytes) throw new ZipError('ENTRY_TOO_LARGE', '文件太大。'); return raw; }
    if (entry.method !== 8) throw new ZipError('UNSUPPORTED', '压缩方式不支持。');
    try { return zlib.inflateRawSync(raw, { maxOutputLength: maxBytes }); } catch (e) {
      throw new ZipError(/maxOutputLength|larger than/i.test(String(e.message)) ? 'ENTRY_TOO_LARGE' : 'BAD_ZIP', '文件解压失败。');
    }
  } finally { fs.closeSync(fd); }
}

module.exports = { listEntries, readEntry, ZipError };
