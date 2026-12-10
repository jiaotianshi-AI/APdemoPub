'use strict';
// 意见与计划（Note 页面）：所有登录的账号都能提交意见、看自己提过的；管理员另有 /api/admin/notes（见 routes-admin-notes.js）。
// 内容只存在本服务器的数据库里，不会发给任何 AI。
const { db } = require('./db');
const { httpError, readJson, sendJson } = require('./http');
const subjects = require('./subjects');

const MAX_TEXT = 2000;
const MAX_PER_DAY = 30; // 每个账号 24 小时内最多提交的条数（防刷）
const STATUSES = ['new', 'planned', 'doing', 'done', 'wontdo'];

function cleanText(v) {
  if (typeof v !== 'string') throw httpError(422, 'INVALID_TEXT', '请输入文字。');
  const t = v.replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim();
  if (!t) throw httpError(422, 'EMPTY', '请先写点什么。');
  if (Array.from(t).length > MAX_TEXT) throw httpError(422, 'TOO_LONG', `最多 ${MAX_TEXT} 个字。`);
  return t;
}
// 提交时所在页面：只接受站内路径（字母、数字、下划线、连字符，用单个斜杠分隔；不接受 //），其他一律记为空
function cleanSource(v) { return typeof v === 'string' && v.length <= 60 && /^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/.test(v) ? v : ''; }

function view(r) {
  return { id: r.id, text: r.body, createdAt: r.created_at, status: r.status, adminReply: r.admin_reply, source: r.source };
}

async function create(req, res, ctx) {
  const body = await readJson(req);
  const text = cleanText(body.text);
  const a = ctx.account;
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  if (db.prepare('SELECT COUNT(*) AS n FROM notes WHERE account_id = ? AND created_at >= ?').get(a.id, since).n >= MAX_PER_DAY) {
    throw httpError(429, 'TOO_MANY_NOTES', '今天提交得有点多了，请明天再来。');
  }
  const now = new Date().toISOString();
  const direction = a.type === 'student' ? subjects.directionOf(a) : '';
  const id = Number(db.prepare('INSERT INTO notes (account_id, username, role, direction, body, source, status, admin_reply, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(a.id, a.username, a.type, direction, text, cleanSource(body.source), 'new', '', now, now).lastInsertRowid);
  sendJson(res, 201, { note: view(db.prepare('SELECT * FROM notes WHERE id = ?').get(id)) });
}

function mine(res, ctx) {
  const rows = db.prepare('SELECT * FROM notes WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT 200').all(ctx.account.id);
  sendJson(res, 200, { notes: rows.map(view), maxLength: MAX_TEXT });
}

function remove(res, ctx, id) {
  const r = db.prepare('SELECT * FROM notes WHERE id = ?').get(id);
  // 只能删自己的；别人的和不存在的一律当作不存在
  if (!r || r.account_id !== ctx.account.id) throw httpError(404, 'NOT_FOUND', '没有这条记录。');
  db.prepare('DELETE FROM notes WHERE id = ?').run(id);
  sendJson(res, 200, { ok: true });
}

// 管理员页面悬浮按钮上的红点：还没处理的新意见条数（非管理员恒为 0）
function summary(res, ctx) {
  const n = ctx.account.type === 'admin' ? db.prepare("SELECT COUNT(*) AS n FROM notes WHERE status = 'new'").get().n : 0;
  sendJson(res, 200, { newCount: n });
}

module.exports = async function notesApi(req, res, pathname, ctx) {
  if (pathname === '/api/notes' && req.method === 'POST') return create(req, res, ctx);
  if (pathname === '/api/notes/mine' && req.method === 'GET') return mine(res, ctx);
  if (pathname === '/api/notes/summary' && req.method === 'GET') return summary(res, ctx);
  const m = /^\/api\/notes\/(\d+)$/.exec(pathname);
  if (m && req.method === 'DELETE') return remove(res, ctx, Number(m[1]));
  throw httpError(404, 'NOT_FOUND', '接口不存在。');
};
module.exports.STATUSES = STATUSES;
module.exports.cleanText = cleanText;
module.exports.MAX_TEXT = MAX_TEXT;
