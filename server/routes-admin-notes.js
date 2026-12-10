'use strict';
// 管理员的“意见与计划”：查看全部意见、按状态/角色/账号/时间筛选、改状态和备注、删除、导出 CSV
const { db, audit } = require('./db');
const { httpError, readJson, sendJson } = require('./http');
const { dateToIso, isoToWall } = require('./timeutil');
const { STATUSES, cleanText } = require('./routes-notes');

const MAX_REPLY = 1000;
const EXPORT_MAX = 20000;
const ROLE_ZH = { admin: '管理员', supervisor: '督导者', student: '学生', support: '客服' };
const DIR_ZH = { apdemo: 'AP 自学', writing: '写作', '': '' };
const STATUS_ZH = { new: '新', planned: '计划中', doing: '进行中', done: '已完成', wontdo: '不做' };

function adminView(r) {
  return {
    id: r.id, username: r.username, role: r.role, direction: r.direction, text: r.body, source: r.source,
    status: r.status, adminReply: r.admin_reply, createdAt: r.created_at, updatedAt: r.updated_at, accountDeleted: r.account_id === null
  };
}

function addDays(day, n) { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

// 把查询参数变成 SQL 条件。日期按管理员账号的时区解释：from 当天 00:00 起，to 当天 24:00 止（含 to 当天）
function filters(url, tz) {
  const q = url.searchParams;
  const where = [], args = [];
  const status = q.get('status');
  if (status) {
    const list = status.split(',').filter(Boolean);
    if (!list.length || list.some((x) => !STATUSES.includes(x))) throw httpError(422, 'INVALID_STATUS', '状态不正确。');
    where.push(`status IN (${list.map(() => '?').join(',')})`); args.push(...list);
  }
  const from = q.get('from'), to = q.get('to');
  if (from) {
    const f = dateToIso(from, tz);
    if (!f) throw httpError(422, 'INVALID_DATE', '开始日期不正确。');
    where.push('created_at >= ?'); args.push(new Date(f.ms).toISOString());
  }
  if (to) {
    // 先确认日期本身有效（如 2031-02-31 无效），再算“第二天 00:00”
    const t = dateToIso(to, tz) ? dateToIso(addDays(to, 1), tz) : null;
    if (!t) throw httpError(422, 'INVALID_DATE', '结束日期不正确。');
    where.push('created_at < ?'); args.push(new Date(t.ms).toISOString());
  }
  if (from && to && from > to) throw httpError(422, 'INVALID_RANGE', '开始日期不能晚于结束日期。');
  const account = (q.get('account') || '').trim();
  if (account) {
    if (Array.from(account).length > 64) throw httpError(422, 'INVALID_ACCOUNT', '账号名太长。');
    where.push('username = ? COLLATE NOCASE'); args.push(account); // 下拉选单里选的账号名，精确匹配（不区分大小写）
  }
  const text = (q.get('q') || '').trim();
  if (text) {
    const like = '%' + text.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    where.push("(body LIKE ? ESCAPE '\\' OR username LIKE ? ESCAPE '\\' OR admin_reply LIKE ? ESCAPE '\\')"); args.push(like, like, like);
  }
  return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', args };
}

// 提过意见的账号（含已删除的账号），供“按账号筛选”下拉选单用
function accounts(res) {
  const rows = db.prepare('SELECT username, COUNT(*) AS n FROM notes GROUP BY username ORDER BY username COLLATE NOCASE').all();
  sendJson(res, 200, { accounts: rows.map((r) => ({ username: r.username, count: r.n })) });
}

function list(res, ctx, url) {
  const f = filters(url, ctx.account.timezone);
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 200);
  const offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);
  const rows = db.prepare(`SELECT * FROM notes ${f.sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(...f.args, limit, offset);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM notes ${f.sql}`).get(...f.args).n;
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  db.prepare('SELECT status, COUNT(*) AS n FROM notes GROUP BY status').all().forEach((r) => { counts[r.status] = r.n; });
  sendJson(res, 200, { notes: rows.map(adminView), total, counts, timezone: ctx.account.timezone });
}

async function update(req, res, ctx, id) {
  const body = await readJson(req);
  const r = db.prepare('SELECT * FROM notes WHERE id = ?').get(id);
  if (!r) throw httpError(404, 'NOT_FOUND', '没有这条记录。');
  const keys = Object.keys(body);
  if (!keys.length || keys.some((k) => !['status', 'adminReply', 'text'].includes(k))) throw httpError(400, 'BAD_FIELDS', '只能修改内容、状态和备注。');
  let status = r.status, reply = r.admin_reply, text = r.body;
  if ('text' in body) text = cleanText(body.text);   // 与提交时同样的规则：不能为空，最多 2000 字
  if ('status' in body) {
    if (!STATUSES.includes(body.status)) throw httpError(422, 'INVALID_STATUS', '状态不正确。');
    status = body.status;
  }
  if ('adminReply' in body) {
    if (typeof body.adminReply !== 'string' || Array.from(body.adminReply).length > MAX_REPLY) throw httpError(422, 'INVALID_REPLY', `备注必须是文字，最多 ${MAX_REPLY} 个字。`);
    reply = body.adminReply.replace(/\u0000/g, '').trim();
  }
  db.prepare('UPDATE notes SET body = ?, status = ?, admin_reply = ?, updated_at = ? WHERE id = ?').run(text, status, reply, new Date().toISOString(), id);
  if (text !== r.body) audit(ctx.account.username, 'note_edit', r.username, `#${id}`); // 审计日志不记录内容
  if (status !== r.status) audit(ctx.account.username, 'note_status', r.username, `#${id} ${r.status} → ${status}`);
  sendJson(res, 200, { note: adminView(db.prepare('SELECT * FROM notes WHERE id = ?').get(id)) });
}

function remove(res, ctx, id) {
  const r = db.prepare('SELECT * FROM notes WHERE id = ?').get(id);
  if (!r) throw httpError(404, 'NOT_FOUND', '没有这条记录。');
  db.prepare('DELETE FROM notes WHERE id = ?').run(id);
  audit(ctx.account.username, 'delete_note', r.username, `#${id}`); // 审计日志不记录内容
  sendJson(res, 200, { ok: true });
}

// ---- CSV 导出 ----
// 防“公式注入”：用户写的文字如果以 = + - @ 或制表符/回车开头，Excel 可能把它当公式执行；前面补一个单引号让它只是文字
function cell(v) {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function wallText(iso, tz) { const w = isoToWall(iso, tz); return w ? w.replace('T', ' ') : ''; }

function exportCsv(res, ctx, url) {
  const tz = ctx.account.timezone;
  const f = filters(url, tz);
  const rows = db.prepare(`SELECT * FROM notes ${f.sql} ORDER BY created_at ASC, id ASC LIMIT ${EXPORT_MAX + 1}`).all(...f.args);
  if (rows.length > EXPORT_MAX) throw httpError(422, 'TOO_MANY_ROWS', `一次最多导出 ${EXPORT_MAX} 条，请缩小日期范围。`);
  const head = ['编号', '提交时间', '账号', '角色', '板块', '提交页面', '状态', '内容', '管理员备注', '最后更新'];
  const lines = [head.map(cell).join(',')];
  for (const r of rows) {
    lines.push([r.id, wallText(r.created_at, tz), r.username, ROLE_ZH[r.role] || r.role, DIR_ZH[r.direction] || '', r.source, STATUS_ZH[r.status] || r.status, r.body, r.admin_reply, wallText(r.updated_at, tz)].map(cell).join(','));
  }
  const from = url.searchParams.get('from') || '', to = url.searchParams.get('to') || '';
  const name = `focusgo-notes-${from ? from.replace(/-/g, '') : 'all'}-${to ? to.replace(/-/g, '') : 'all'}.csv`;
  audit(ctx.account.username, 'export_notes', null, `${from || '开头'} ~ ${to || '现在'}，${rows.length} 条`);
  const body = '﻿' + lines.join('\r\n') + '\r\n'; // 带 BOM，Excel 直接打开中文不乱码
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8', 'Content-Length': Buffer.byteLength(body),
    'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store'
  });
  res.end(body);
}

module.exports = async function adminNotesApi(req, res, pathname, ctx) {
  const url = new URL(req.url, 'http://localhost');
  if (pathname === '/api/admin/notes' && req.method === 'GET') return list(res, ctx, url);
  if (pathname === '/api/admin/notes/export' && req.method === 'GET') return exportCsv(res, ctx, url);
  if (pathname === '/api/admin/notes/accounts' && req.method === 'GET') return accounts(res);
  const m = /^\/api\/admin\/notes\/(\d+)$/.exec(pathname);
  if (m && req.method === 'PATCH') return update(req, res, ctx, Number(m[1]));
  if (m && req.method === 'DELETE') return remove(res, ctx, Number(m[1]));
  throw httpError(404, 'NOT_FOUND', '接口不存在。');
};
