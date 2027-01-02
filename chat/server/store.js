'use strict';
// 文件存储：背景/角色 md、旧版本、回收目录、对话记录、上次选择
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KINDS = { bg: '背景', role: '角色' };
const NAME_RE = /^[\p{L}\p{N}_\-·（）() ]{1,60}$/u;
const MAX_CHARS = 20000;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function createStore(dataDir, seedDir) {
  const dirOf = (kind) => {
    if (!Object.hasOwn(KINDS, kind)) throw new HttpError(422, '文件类型不对');
    return path.join(dataDir, KINDS[kind]);
  };
  const fileOf = (kind, name) => {
    if (typeof name !== 'string' || !NAME_RE.test(name) || name !== name.trim()) {
      throw new HttpError(422, '文件名只能用文字、数字、空格和 - _ · （），最长 60 字');
    }
    return path.join(dirOf(kind), `${name}.md`);
  };
  const stamp = () => `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(2).toString('hex')}`;
  const writeAtomic = (file, text) => {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  const keepCopy = (folder, kind, name, file) => {
    const dir = path.join(dataDir, folder, KINDS[kind]);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(file, path.join(dir, `${name}.${stamp()}.md`));
  };

  fs.mkdirSync(path.join(dataDir, 'sessions'), { recursive: true });
  // 示例文件只在第一次建目录时复制，之后删掉的示例不会再冒出来
  for (const [kind, folder] of Object.entries(KINDS)) {
    if (fs.existsSync(dirOf(kind))) continue;
    fs.mkdirSync(dirOf(kind), { recursive: true });
    const from = path.join(seedDir, folder);
    for (const f of fs.readdirSync(from)) fs.copyFileSync(path.join(from, f), path.join(dirOf(kind), f));
  }

  const sessionFile = (id) => {
    if (!/^[a-f0-9]{16}$/.test(id)) throw new HttpError(404, '没有这段对话');
    return path.join(dataDir, 'sessions', `${id}.json`);
  };
  const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

  return {
    list(kind) {
      return fs.readdirSync(dirOf(kind)).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3))
        .sort((a, b) => a.localeCompare(b, 'zh'));
    },
    read(kind, name) {
      const file = fileOf(kind, name);
      if (!fs.existsSync(file)) throw new HttpError(404, `找不到文件：${name}`);
      return fs.readFileSync(file, 'utf8');
    },
    write(kind, name, text, { create = false } = {}) {
      const file = fileOf(kind, name);
      if (typeof text !== 'string' || !text.trim()) throw new HttpError(422, '内容不能为空');
      if (text.length > MAX_CHARS) throw new HttpError(422, `内容太长（最多 ${MAX_CHARS} 字）`);
      const exists = fs.existsSync(file);
      if (create && exists) throw new HttpError(409, '已有同名文件');
      if (exists) keepCopy('history', kind, name, file);
      writeAtomic(file, text);
    },
    remove(kind, name) {
      const file = fileOf(kind, name);
      if (!fs.existsSync(file)) throw new HttpError(404, `找不到文件：${name}`);
      keepCopy('trash', kind, name, file);
      fs.unlinkSync(file);
    },
    lastSelection() {
      try { return readJson(path.join(dataDir, 'state.json')); } catch { return null; }
    },
    saveSelection(sel) { writeAtomic(path.join(dataDir, 'state.json'), JSON.stringify(sel)); },
    newId() { return crypto.randomBytes(8).toString('hex'); },
    saveSession(s) { writeAtomic(sessionFile(s.id), JSON.stringify(s)); },
    session(id) {
      const file = sessionFile(id);
      if (!fs.existsSync(file)) throw new HttpError(404, '没有这段对话');
      return readJson(file);
    },
    sessions() {
      return fs.readdirSync(path.join(dataDir, 'sessions')).filter((f) => f.endsWith('.json'))
        .map((f) => readJson(path.join(dataDir, 'sessions', f)))
        .sort((a, b) => b.updated - a.updated);
    },
    removeSession(id) {
      const file = sessionFile(id);
      if (!fs.existsSync(file)) throw new HttpError(404, '没有这段对话');
      fs.unlinkSync(file);
    }
  };
}

module.exports = { createStore, HttpError };
