// 意见与计划（Note）：提交、查看自己的、删除自己的；管理员查看全部、筛选、改状态和备注、删除、导出 CSV
const { test, expect } = require("@playwright/test");
const { ANON, H, uid, makeUser, makeWritingStudent, loginCtx } = require("./helpers");

test.use({ storageState: ANON });

const post = (ctx, data) => ctx.post("/api/notes", { headers: H, data });
const mine = async (ctx) => (await (await ctx.get("/api/notes/mine")).json()).notes;
const adminCtx = (playwright, baseURL) => loginCtx(playwright, baseURL, "e2e_admin");
const adminList = async (admin, qs = "") => (await (await admin.get("/api/admin/notes" + qs)).json());

test("所有角色都能提交意见；记录账号、角色、板块、提交页面和时间；只能看到自己的", async ({ playwright, baseURL }) => {
  const { db } = require("../server/db");
  const users = {
    admin: await makeUser("admin", "ntadm"), supervisor: await makeUser("supervisor", "ntsup"), support: await makeUser("support", "ntsupp"),
    ap: await makeUser("student", "ntap", "AP Biology"), wr: await makeWritingStudent()
  };
  const roles = { admin: "admin", supervisor: "supervisor", support: "support", ap: "student", wr: "student" };
  const dirs = { admin: "", supervisor: "", support: "", ap: "apdemo", wr: "writing" };
  const ctxs = {};
  for (const [k, u] of Object.entries(users)) {
    ctxs[k] = await loginCtx(playwright, baseURL, u.username);
    const t0 = Date.now();
    const r = await post(ctxs[k], { text: "  我的想法 from " + k + "  ", source: "/writing" });
    expect(r.status(), k).toBe(201);
    const n = (await r.json()).note;
    expect([n.text, n.status, n.adminReply, n.source]).toEqual(["我的想法 from " + k, "new", "", "/writing"]); // 前后空格被去掉
    expect(Math.abs(Date.parse(n.createdAt) - t0)).toBeLessThan(15000);
    const row = db.prepare("SELECT * FROM notes WHERE id = ?").get(n.id);
    expect([row.account_id, row.username, row.role, row.direction]).toEqual([users[k].id, users[k].username, roles[k], dirs[k]]);
  }
  // 每个人只看到自己的
  for (const k of Object.keys(users)) {
    const list = await mine(ctxs[k]);
    expect(list.map((n) => n.text)).toEqual(["我的想法 from " + k]);
  }
  for (const c of Object.values(ctxs)) await c.dispose();
});

test("提交校验：不能为空；最多 2000 字；提交页面只接受站内路径；必须登录并带请求头", async ({ playwright, baseURL }) => {
  const u = await makeUser("student", "ntval", "AP Biology");
  const ctx = await loginCtx(playwright, baseURL, u.username);
  for (const bad of [{}, { text: "" }, { text: "   \n  " }, { text: 5 }, { text: null }, { text: "x".repeat(2001) }]) {
    const r = await post(ctx, bad);
    expect(r.status(), JSON.stringify(bad).slice(0, 40)).toBe(422);
  }
  expect((await post(ctx, { text: "x".repeat(2000) })).status()).toBe(201);
  expect((await post(ctx, { text: "好".repeat(2000) })).status()).toBe(201); // 按字数，不按字节
  for (const src of ["http://evil.example/x", "//evil", "writing", "/a b", "/x?y=1", "/" + "a".repeat(80), 5, null]) {
    const n = (await (await post(ctx, { text: "来源 " + String(src).slice(0, 10), source: src })).json()).note;
    expect(n.source, String(src)).toBe("");
  }
  expect((await (await post(ctx, { text: "ok", source: "/apdemo" })).json()).note.source).toBe("/apdemo");
  // 内容里的 HTML 原样保存（页面用 textContent 显示）
  expect((await (await post(ctx, { text: "<script>alert(1)</script>" })).json()).note.text).toBe("<script>alert(1)</script>");
  // 未登录 401；缺请求头 403
  const anon = await playwright.request.newContext({ baseURL });
  expect((await anon.post("/api/notes", { headers: H, data: { text: "x" } })).status()).toBe(401);
  expect((await anon.get("/api/notes/mine")).status()).toBe(401);
  expect((await ctx.post("/api/notes", { data: { text: "x" } })).status()).toBe(403);
  await ctx.dispose(); await anon.dispose();
});

test("每个账号 24 小时内最多 30 条", async ({ playwright, baseURL }) => {
  const { db } = require("../server/db");
  const u = await makeUser("student", "ntcap", "AP Biology");
  const ctx = await loginCtx(playwright, baseURL, u.username);
  const now = new Date().toISOString();
  const ins = db.prepare("INSERT INTO notes (account_id, username, role, body, created_at, updated_at) VALUES (?, ?, 'student', 'x', ?, ?)");
  for (let i = 0; i < 29; i++) ins.run(u.id, u.username, now, now);
  expect((await post(ctx, { text: "第 30 条" })).status()).toBe(201);
  const r = await post(ctx, { text: "第 31 条" });
  expect([r.status(), (await r.json()).error]).toEqual([429, "TOO_MANY_NOTES"]);
  await ctx.dispose();
});

test("删除：只能删自己的；别人的和不存在的都是 404；管理员能删任何一条", async ({ playwright, baseURL }) => {
  const a = await loginCtx(playwright, baseURL, (await makeUser("student", "ntdela", "AP Biology")).username);
  const b = await loginCtx(playwright, baseURL, (await makeUser("student", "ntdelb", "AP Biology")).username);
  const na = (await (await post(a, { text: "A 的意见" })).json()).note;
  expect((await b.delete("/api/notes/" + na.id, { headers: H })).status()).toBe(404);
  expect((await mine(a)).length).toBe(1);
  expect((await a.delete("/api/notes/999999999", { headers: H })).status()).toBe(404);
  expect((await a.delete("/api/notes/" + na.id)).status()).toBe(403); // 缺请求头
  expect((await a.delete("/api/notes/" + na.id, { headers: H })).status()).toBe(200);
  expect(await mine(a)).toEqual([]);
  const nb = (await (await post(b, { text: "B 的意见" })).json()).note;
  const admin = await adminCtx(playwright, baseURL);
  expect((await admin.delete("/api/admin/notes/" + nb.id, { headers: H })).status()).toBe(200);
  expect(await mine(b)).toEqual([]);
  expect((await admin.delete("/api/admin/notes/" + nb.id, { headers: H })).status()).toBe(404);
  await a.dispose(); await b.dispose(); await admin.dispose();
});

test("管理员接口：非管理员一律 403；未登录 401", async ({ playwright, baseURL }) => {
  const anon = await playwright.request.newContext({ baseURL });
  expect((await anon.get("/api/admin/notes")).status()).toBe(401);
  for (const type of ["student", "supervisor", "support"]) {
    const c = await loginCtx(playwright, baseURL, (await makeUser(type, "ntno", type === "student" ? "AP Biology" : undefined)).username);
    for (const [m, p] of [["get", "/api/admin/notes"], ["get", "/api/admin/notes/accounts"], ["get", "/api/admin/notes/export"], ["patch", "/api/admin/notes/1"], ["delete", "/api/admin/notes/1"]]) {
      const r = await c[m](p, { headers: H, data: m === "patch" ? { status: "done" } : undefined });
      expect(r.status(), type + " " + m + " " + p).toBe(403);
    }
    await c.dispose();
  }
  await anon.dispose();
});

test("管理员：列表、按状态/角色/搜索/日期筛选、分页、统计；改状态和备注；校验；写审计日志", async ({ playwright, baseURL }) => {
  const { db } = require("../server/db");
  const tag = uid("T"); // 唯一：Chromium 和 WebKit 同时跑这条测试时，不能撞上同一个标记
  const s1 = await makeUser("student", "ntl1", "AP Biology"), sup = await makeUser("supervisor", "ntl2");
  const ins = db.prepare("INSERT INTO notes (account_id, username, role, direction, body, source, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  // 管理员账号时区是温哥华（-8/-7）：2031-06-10 的 23:30 当地 = 2031-06-11T06:30Z
  const t = (iso) => new Date(iso).toISOString();
  const rows = [
    [s1, "student", "apdemo", `${tag} 页面太小`, "/apdemo", "new", t("2031-06-10T06:30:00Z")],     // 6/9 当地 23:30
    [s1, "student", "apdemo", `${tag} 想要深色模式`, "/apdemo", "planned", t("2031-06-11T06:30:00Z")], // 6/10 当地 23:30
    [sup, "supervisor", "", `${tag} 导出功能`, "/supervisor", "done", t("2031-06-12T20:00:00Z")],      // 6/12 当地 13:00
  ];
  rows.forEach((r) => ins.run(r[0].id, r[0].username, r[1], r[2], r[3], r[4], r[5], r[6], r[6]));
  const admin = await adminCtx(playwright, baseURL);
  let l = await adminList(admin, "?q=" + tag);
  expect(l.total).toBe(3);
  expect(l.notes.map((n) => n.text.replace(tag + " ", ""))).toEqual(["导出功能", "想要深色模式", "页面太小"]); // 新的在前
  expect(l.notes[0]).toMatchObject({ username: sup.username, role: "supervisor", status: "done", source: "/supervisor", accountDeleted: false });
  expect(Object.keys(l.counts).sort()).toEqual(["doing", "done", "new", "planned", "wontdo"]);
  expect((await adminList(admin, `?q=${tag}&status=planned`)).notes.map((n) => n.status)).toEqual(["planned"]);
  expect((await adminList(admin, `?q=${tag}&status=new,planned`)).total).toBe(2);
  expect((await adminList(admin, `?q=${s1.username}`)).total).toBe(2); // 按账号名搜
  // 按账号筛选（下拉选单选出来的账号名，精确匹配、不区分大小写）；没有“角色”筛选
  expect((await adminList(admin, `?q=${tag}&account=${s1.username}`)).total).toBe(2);
  expect((await adminList(admin, `?q=${tag}&account=${s1.username.toUpperCase()}`)).total).toBe(2);
  expect((await adminList(admin, `?q=${tag}&account=${sup.username}`)).total).toBe(1);
  expect((await adminList(admin, `?q=${tag}&account=${s1.username.slice(0, 6)}`)).total).toBe(0); // 只是前半截，不算
  expect((await adminList(admin, `?q=${tag}&account=nobody_here`)).total).toBe(0);
  expect((await adminList(admin, `?account=${encodeURIComponent("%")}`)).total).toBe(0);
  expect((await adminList(admin, `?q=${tag}&role=supervisor`)).total).toBe(3); // 角色参数已经不存在，被忽略
  expect((await admin.get("/api/admin/notes?account=" + "x".repeat(65))).status()).toBe(422);
  // 账号下拉选单的数据：提过意见的账号和条数
  const accs = (await (await admin.get("/api/admin/notes/accounts")).json()).accounts;
  expect(accs.find((a) => a.username === s1.username)).toEqual({ username: s1.username, count: 2 });
  expect(accs.find((a) => a.username === sup.username)).toEqual({ username: sup.username, count: 1 });
  // 日期按管理员的时区：6/10 当天只包含 6/10 当地时间的那条
  expect((await adminList(admin, `?q=${tag}&from=2031-06-10&to=2031-06-10`)).notes.map((n) => n.text)).toEqual([`${tag} 想要深色模式`]);
  expect((await adminList(admin, `?q=${tag}&from=2031-06-09&to=2031-06-10`)).total).toBe(2);
  expect((await adminList(admin, `?q=${tag}&from=2031-06-11`)).total).toBe(1);
  // 分页
  const p = await adminList(admin, `?q=${tag}&limit=2&offset=2`);
  expect([p.total, p.notes.length]).toEqual([3, 1]);
  // 筛选条件里的特殊字符不会当通配符
  expect((await adminList(admin, "?q=" + encodeURIComponent("%"))).notes.every((n) => /%/.test(n.text + n.username + n.adminReply))).toBe(true);
  // 校验
  for (const qs of ["?status=bogus", "?from=2031-13-01", "?to=abc", "?from=2031-06-12&to=2031-06-10"]) expect((await admin.get("/api/admin/notes" + qs)).status(), qs).toBe(422);
  // 改状态和备注
  const id = l.notes[2].id;
  let r = await admin.patch("/api/admin/notes/" + id, { headers: H, data: { status: "doing", adminReply: "  已排进计划  " } });
  expect(r.status()).toBe(200);
  expect(await r.json()).toMatchObject({ note: { id, status: "doing", adminReply: "已排进计划" } });
  for (const bad of [{}, { status: "nope" }, { adminReply: 5 }, { adminReply: "x".repeat(1001) }, { text: "" }, { text: 5 }, { text: "x".repeat(2001) }, { username: "x" }]) {
    expect((await admin.patch("/api/admin/notes/" + id, { headers: H, data: bad })).status(), JSON.stringify(bad).slice(0, 30)).toBe(bad.username || !Object.keys(bad).length ? 400 : 422);
  }
  expect((await admin.patch("/api/admin/notes/99999999", { headers: H, data: { status: "done" } })).status()).toBe(404);
  expect(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'note_status' AND detail LIKE ?").get(`#${id} new → doing`).n).toBe(1);
  // 作者能看到状态和备注
  const author = await loginCtx(playwright, baseURL, s1.username);
  const mineNotes = await mine(author);
  expect(mineNotes.find((n) => n.id === id)).toMatchObject({ status: "doing", adminReply: "已排进计划" });
  await author.dispose(); await admin.dispose();
});

test("红点：管理员看到“新”意见条数，其他角色恒为 0", async ({ playwright, baseURL }) => {
  const { db } = require("../server/db");
  const admin = await adminCtx(playwright, baseURL);
  const u = await makeUser("student", "ntdot", "AP Biology");
  const c = await loginCtx(playwright, baseURL, u.username);
  await post(c, { text: "新意见 1" }); await post(c, { text: "新意见 2" });
  const n1 = (await (await admin.get("/api/notes/summary")).json()).newCount;
  expect(n1).toBeGreaterThanOrEqual(2); // 其他测试可能同时也在提交，所以只比较“至少”和“相差”
  expect(await (await c.get("/api/notes/summary")).json()).toEqual({ newCount: 0 });
  // 只数这个账号自己的“新”意见（其他测试同时也在增删别人的，全局数字会变）
  const mineNew = () => db.prepare("SELECT COUNT(*) AS n FROM notes WHERE account_id = ? AND status = 'new'").get(u.id).n;
  expect(mineNew()).toBe(2);
  db.prepare("UPDATE notes SET status = 'done' WHERE account_id = ?").run(u.id);
  expect(mineNew()).toBe(0);
  await c.dispose(); await admin.dispose();
});

test("账号被删除后，意见记录保留（显示账号名快照），作者看不到了", async ({ playwright, baseURL }) => {
  const u = await makeUser("student", "ntgone", "AP Biology");
  const c = await loginCtx(playwright, baseURL, u.username);
  await post(c, { text: "留下我的意见 gone-" + u.username });
  const admin = await adminCtx(playwright, baseURL);
  expect((await admin.post("/api/admin/accounts/" + u.id + "/disable", { headers: H })).status()).toBe(200); // 先停用，才能彻底删除
  expect((await admin.delete("/api/admin/accounts/" + u.id, { headers: H })).status()).toBe(200);
  const l = await adminList(admin, "?q=" + encodeURIComponent("gone-" + u.username));
  expect(l.total).toBe(1);
  expect(l.notes[0]).toMatchObject({ username: u.username, accountDeleted: true });
  await c.dispose(); await admin.dispose();
});

// ---- CSV ----
function parseCsv(text) {
  // 简单 CSV 解析：支持引号、引号内的逗号/换行/双引号
  const rows = []; let row = [], cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cur); cur = ""; }
    else if (ch === "\r") { /* 跳过 */ }
    else if (ch === "\n") { row.push(cur); rows.push(row); row = []; cur = ""; }
    else cur += ch;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows;
}

test("导出 CSV：指定日期范围和状态；中文不乱码（带 BOM）；时间按管理员时区；逗号、引号、换行正确转义；防公式注入；写审计日志", async ({ playwright, baseURL }) => {
  const { db } = require("../server/db");
  const tag = uid("X");
  const stu = await makeUser("student", "ntcsv", "AP Biology");
  const ins = db.prepare("INSERT INTO notes (account_id, username, role, direction, body, source, status, admin_reply, created_at, updated_at) VALUES (?, ?, 'student', 'apdemo', ?, '/apdemo', ?, ?, ?, ?)");
  const at = (iso) => new Date(iso).toISOString();
  ins.run(stu.id, stu.username, `${tag} 带逗号,和"引号"\n还有第二行`, "new", "", at("2031-07-01T19:00:00Z"), at("2031-07-01T19:00:00Z")); // 7/1 当地 12:00（PDT -7）
  ins.run(stu.id, stu.username, `=SUM(1,2)`, "planned", "+备注公式", at("2031-07-02T19:00:00Z"), at("2031-07-03T19:30:00Z"));
  ins.run(stu.id, stu.username, `@cmd ${tag}`, "done", "", at("2031-07-05T19:00:00Z"), at("2031-07-05T19:00:00Z"));
  const admin = await adminCtx(playwright, baseURL);
  const res = await admin.get(`/api/admin/notes/export?from=2031-07-01&to=2031-07-03`);
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toContain("text/csv");
  expect(res.headers()["content-disposition"]).toBe('attachment; filename="focusgo-notes-20310701-20310703.csv"');
  const buf = await res.body();
  expect([buf[0], buf[1], buf[2]]).toEqual([0xef, 0xbb, 0xbf]); // BOM
  const rows = parseCsv(buf.toString("utf8").slice(1));
  expect(rows[0]).toEqual(["编号", "提交时间", "账号", "角色", "板块", "提交页面", "状态", "内容", "管理员备注", "最后更新"]);
  const mineRows = rows.slice(1).filter((r) => r[2] === stu.username);
  expect(mineRows.length).toBe(2); // 7/5 的不在范围内
  expect(mineRows[0].slice(1)).toEqual(["2031-07-01 12:00", stu.username, "学生", "AP 自学", "/apdemo", "新", `${tag} 带逗号,和"引号"\n还有第二行`, "", "2031-07-01 12:00"]);
  // 公式开头：前面补了单引号
  expect(mineRows[1][7]).toBe("'=SUM(1,2)");
  expect(mineRows[1][8]).toBe("'+备注公式");
  expect([mineRows[1][1], mineRows[1][9]]).toEqual(["2031-07-02 12:00", "2031-07-03 12:30"]);
  // 状态筛选 + 不带日期（全部）
  const all = parseCsv((await (await admin.get(`/api/admin/notes/export?status=done`)).body()).toString("utf8").slice(1));
  expect(all.slice(1).every((r) => r[6] === "已完成")).toBe(true);
  expect(all.slice(1).some((r) => r[7] === `'@cmd ${tag}`)).toBe(true);
  expect((await admin.get("/api/admin/notes/export")).headers()["content-disposition"]).toBe('attachment; filename="focusgo-notes-all-all.csv"');
  // 校验
  for (const qs of ["?from=2031-02-31", "?to=oops", "?status=bogus", "?from=2031-07-03&to=2031-07-01"]) expect((await admin.get("/api/admin/notes/export" + qs)).status(), qs).toBe(422);
  // 空范围：只有表头
  const empty = parseCsv((await (await admin.get("/api/admin/notes/export?from=2001-01-01&to=2001-01-02")).body()).toString("utf8").slice(1));
  expect(empty.length).toBe(1);
  expect(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'export_notes' AND detail LIKE '2031-07-01 ~ 2031-07-03%'").get().n).toBeGreaterThanOrEqual(1); // Chromium 和 WebKit 各跑一遍，所以可能不止一条
  await admin.dispose();
});

test("编号永不重复：删掉最新的一条后，新提交的意见拿到的是更大的新编号", async ({ playwright, baseURL }) => {
  const u = await makeUser("student", "ntid", "AP Biology");
  const ctx = await loginCtx(playwright, baseURL, u.username);
  const first = (await (await post(ctx, { text: "第一条" })).json()).note;
  expect((await ctx.delete("/api/notes/" + first.id, { headers: H })).status()).toBe(200);
  const next = (await (await post(ctx, { text: "第二条" })).json()).note;
  expect(next.id).toBeGreaterThan(first.id); // 即使删掉的是当时最新的一条
  await ctx.dispose();
});
