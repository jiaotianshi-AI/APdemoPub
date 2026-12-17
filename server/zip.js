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

/* ---------- 写 zip（打包下载用）：逐个文件写出，内存里一次只放一个文件；PDF 本来就是压缩过的，用“存储”方式 ---------- */
function dosTime(d) {
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2), date: ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}
// entries: [{ name, read: () => Buffer }]；out 是可写流（如 HTTP 响应）
async function writeZip(out, entries) {
  const crc32 = require('zlib').crc32;
  const write = (buf) => new Promise((resolve, reject) => { out.once('error', reject); if (out.write(buf)) resolve(); else out.once('drain', resolve); });
  const { time, date } = dosTime(new Date());
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const data = e.read();
    const name = Buffer.from(e.name, 'utf8');
    const crc = crc32(data) >>> 0;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6); head.writeUInt16LE(0, 8);
    head.writeUInt16LE(time, 10); head.writeUInt16LE(date, 12); head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(data.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(name.length, 26); head.writeUInt16LE(0, 28);
    await write(head); await write(name); if (data.length) await write(data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(0, 10);
    c.writeUInt16LE(time, 12); c.writeUInt16LE(date, 14); c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([c, name]));
    offset += 30 + name.length + data.length;
    if (offset > 0xf0000000) throw new ZipError('TOO_BIG', '打包的文件太大（超过 3.7GB）。');
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  if (entries.length > 0xffff) throw new ZipError('TOO_MANY', '打包的文件太多。');
  await write(cd); await write(end);
}

module.exports = { listEntries, readEntry, writeZip, ZipError };
