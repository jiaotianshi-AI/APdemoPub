'use strict';
// 实验账号：只能用“切分实验”页——改经验库、上传 zip 做切分实验、看结果和诊断报告。其他一切都不能访问。
const { db, audit } = require('./db');
const auth = require('./auth');
const { httpError, readJson, sendJson } = require('./http');

async function labApi(req, res, pathname, ctx) {
  const M = req.method;
  if (pathname === '/api/lab/banks' && M === 'GET') {   // 只给名字和科目，用来选知识点词表
    return sendJson(res, 200, { banks: db.prepare('SELECT id, name, subject FROM bq_banks WHERE experiment = 0 ORDER BY name COLLATE NOCASE').all() });
  }
  const m = /^\/api\/lab\/(experiences|experiments)(\/.*)?$/.exec(pathname);
  if (m) {
    const r = await require('./routes-admin-bank').expRoutes(req, res, ctx, M, '/api/admin/bank/' + m[1] + (m[2] || ''));
    if (r !== false) return;
  }
  throw httpError(404, 'NOT_FOUND', '接口不存在。');
}

// 管理员管理实验账号（最多一个）：设置 / 重置密码、停用、删除
function labRow() { return db.prepare('SELECT * FROM accounts WHERE lab = 1 ORDER BY id LIMIT 1').get(); }
const info = (a) => (a ? { username: a.username, disabled: !!a.disabled, lastLoginAt: a.last_login_at || null, createdAt: a.created_at } : null);

async function manage(req, res, ctx, M) {
  const cur = labRow();
  if (M === 'GET') return sendJson(res, 200, { account: info(cur) });
  if (M === 'DELETE') {
    if (cur) { db.prepare('DELETE FROM accounts WHERE id = ?').run(cur.id); audit(ctx.account.username, 'lab_account_delete', cur.username, ''); }
    return sendJson(res, 200, { ok: true });
  }
  if (M === 'PATCH') {                       // 停用 / 启用
    if (!cur) throw httpError(404, 'NOT_FOUND', '还没有实验账号。');
    const b = await readJson(req);
    db.prepare('UPDATE accounts SET disabled = ? WHERE id = ?').run(b.disabled ? 1 : 0, cur.id);
    if (b.disabled) auth.deleteAccountSessions(cur.id);
    audit(ctx.account.username, 'lab_account_disable', cur.username, String(!!b.disabled));
    return sendJson(res, 200, { account: info(labRow()) });
  }
  if (M === 'PUT') {                         // 创建，或重置密码（账号名不变）
    const b = await readJson(req);
    const pwErr = auth.validateNewPassword(b.password);
    if (pwErr) throw httpError(422, 'INVALID_PASSWORD', pwErr);
    const hash = await auth.hashPassword(b.password);
    if (cur) {
      db.prepare('UPDATE accounts SET password_hash = ?, must_change_password = 0, disabled = 0 WHERE id = ?').run(hash, cur.id);
      auth.deleteAccountSessions(cur.id);
      audit(ctx.account.username, 'lab_account_reset', cur.username, '');
    } else {
      const username = auth.normalizeUsername(b.username);
      if (!username) throw httpError(422, 'INVALID_USERNAME', '账号名为 2–32 个字符，只能包含字母、数字、下划线、点和短横线。');
      if (db.prepare('SELECT 1 FROM accounts WHERE username_key = ?').get(auth.usernameKey(username))) throw httpError(409, 'USERNAME_TAKEN', '这个账号名已经被使用。');
      db.prepare("INSERT INTO accounts (username, username_key, type, password_hash, must_change_password, lab, created_at) VALUES (?, ?, 'support', ?, 0, 1, ?)").run(username, auth.usernameKey(username), hash, new Date().toISOString());
      audit(ctx.account.username, 'lab_account_create', username, '');
    }
    return sendJson(res, 200, { account: info(labRow()) });
  }
  throw httpError(405, 'METHOD', '不支持这个操作。');
}

module.exports = labApi;
module.exports.manage = manage;
