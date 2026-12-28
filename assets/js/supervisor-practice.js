/* 督导者页：AP 学生的“每日练习”——设置本周 / 下周每天的练习时段和可用题库，看练习记录（每题评分）、AI 每日 / 每周总结。
   所有来自服务器的文字都用 textContent 显示。supervisor.js 选中学生时发出 sv:student 事件，这里据此加载。 */
(function () {
  "use strict";
  var DAY = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
  var state = { id: null, data: null };
  var $ = function (id) { return document.getElementById(id); };
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined && text !== null) n.textContent = text; return n; }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function msg(text, kind) { var m = $("p-msg"); m.textContent = text || ""; m.className = "msg" + (kind ? " " + kind : ""); m.hidden = !text; }
  function request(method, path, body) {
    var opts = { method: method, credentials: "same-origin", headers: { "X-Requested-With": "apdemo" } };
    if (body !== undefined) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.ok) return data;
        if (res.status === 401) window.location.href = "/login";
        throw new Error(data.message || "出错了，请稍后再试。");
      });
    }, function () { throw new Error("网络有问题，请稍后再试。"); });
  }
  function md(day) { return day.slice(5).replace("-", "/"); }
  var base = function () { return "/api/supervisor/practice/students/" + state.id; };

  function load() {
    var id = state.id; msg("");
    return request("GET", base()).then(function (d) { if (id === state.id) apply(d); }, function (e) { if (id === state.id) msg(e.message, "error"); });
  }
  function apply(d) { state.data = d; $("p-lead").textContent = String(d.lead); renderWeeks(); renderSessions(); renderWeekly(); renderSum(); }

  function renderSum() {
    var d = state.data, host = $("p-sum"); clear(host);
    var n = d.thisWeek.days.concat(d.nextWeek.days).filter(function (x) { return x.start && x.day >= d.today; })[0];
    host.appendChild(el("span", "", n ? "下一次：" + md(n.day) + " " + n.start + "–" + n.end : "还没有安排"));
    var next = d.nextWeek;
    if (!next.days.some(function (x) { return x.start; }) || !next.bankIds.length) host.appendChild(el("span", "low", "下周还没有设置"));
  }

  /* ---------- 每周安排 ---------- */
  function renderWeeks() {
    var d = state.data, host = $("p-weeks"); clear(host);
    [["本周", d.thisWeek], ["下周", d.nextWeek]].forEach(function (x) { host.appendChild(weekBlock(x[0], x[1])); });
  }
  function weekBlock(label, w) {
    var d = state.data;
    var box = el("fieldset", "p-week"); box.appendChild(el("legend", "", label + "（" + md(w.start) + " 起）"));
    var rows = [];
    var tb = el("div", "p-days");
    w.days.forEach(function (day, i) {
      var past = day.day < d.today, locked = !!day.session;
      var row = el("div", "p-day");
      row.appendChild(el("span", "p-dname", DAY[i] + " " + md(day.day) + (day.day === d.today ? "（今天）" : "")));
      var s = el("input"); s.type = "time"; s.value = day.start; s.disabled = past || locked; s.setAttribute("aria-label", DAY[i] + " 开始时间");
      var e = el("input"); e.type = "time"; e.value = day.end; e.disabled = past || locked; e.setAttribute("aria-label", DAY[i] + " 结束时间");
      row.appendChild(s); row.appendChild(el("span", "", "到")); row.appendChild(e);
      if (locked) row.appendChild(el("span", "p-note", day.session.status === "submitted" ? "已完成" + (day.session.extra ? "（含加练 " + day.session.extra + " 分钟）" : "") : (day.session.extra ? "加练进行中" : "已生成题目")));
      if (locked && day.session.status === "submitted" && day.day === d.today) {   // 当天做完了：可以再加练
        var xr = el("span", "p-extra"); xr.appendChild(el("span", "p-note", "加练："));
        [[30, "半小时"], [60, "1 小时"], [120, "2 小时"]].forEach(function (o) {
          var xb = el("button", "btn small", o[1]); xb.type = "button"; xb.setAttribute("aria-label", "加练" + o[1]);
          xb.addEventListener("click", function () {
            xr.querySelectorAll("button").forEach(function (b) { b.disabled = true; }); msg("正在为加练选题（AI 约需十几秒）…", "ok");
            request("POST", base() + "/extra", { minutes: o[0] }).then(function (r) { return load().then(function () { msg("已加练 " + o[1] + "：新增 " + r.added + " 道题，学生刷新练习页就能看到。", "ok"); }); },
              function (er) { msg(er.message, "error"); xr.querySelectorAll("button").forEach(function (b) { b.disabled = false; }); });
          });
          xr.appendChild(xb); xr.appendChild(document.createTextNode(" "));
        });
        row.appendChild(xr);
      }
      else if (past) row.appendChild(el("span", "p-note", "已过"));
      else { var clr = el("button", "btn", "不练"); clr.type = "button"; clr.setAttribute("aria-label", DAY[i] + " 这天不练"); clr.addEventListener("click", function () { s.value = ""; e.value = ""; }); row.appendChild(clr); }
      rows.push({ day: day.day, s: s, e: e, off: past || locked });
      tb.appendChild(row);
    });
    box.appendChild(tb);
    var bl = el("div", "p-banks"); bl.appendChild(el("p", "p-h2", "可用题库（可多选，学生做过的题不会再出）"));
    var checks = [];
    if (!d.banks.length) bl.appendChild(el("p", "muted", "题库里还没有题，请联系管理员先导入。"));
    d.banks.forEach(function (b) {
      var lab = el("label", "p-bank"); var c = el("input"); c.type = "checkbox"; c.value = String(b.id); c.checked = w.bankIds.indexOf(b.id) >= 0;
      lab.appendChild(c); lab.appendChild(document.createTextNode(" " + b.name + "（剩余 " + b.remaining + " / 共 " + b.total + " 题）"));
      if (b.remaining < 5) lab.appendChild(el("span", "low", " 快用完了"));
      bl.appendChild(lab); checks.push(c);
    });
    box.appendChild(bl);
    var save = el("button", "btn primary", "保存" + label + "安排"); save.type = "button";
    save.addEventListener("click", function () {
      var days = rows.filter(function (r) { return !r.off; }).map(function (r) { return { day: r.day, start: r.s.value, end: r.e.value }; });
      save.disabled = true; msg("");
      request("PUT", base() + "/weeks/" + w.start, { days: days, bankIds: checks.filter(function (c) { return c.checked; }).map(function (c) { return Number(c.value); }) })
        .then(function (r) { apply(r); msg("已保存" + label + "的安排。", "ok"); }, function (er) { msg(er.message, "error"); })
        .then(function () { save.disabled = false; });
    });
    box.appendChild(save);
    return box;
  }

  /* ---------- 练习记录 ---------- */
  var STATUS = { open: "未提交", submitted: "已提交" };
  function renderSessions() {
    var d = state.data, ul = $("p-sessions"); clear(ul);
    $("p-sessions-empty").hidden = d.sessions.length > 0;
    d.sessions.forEach(function (s) {
      var li = el("li", "p-sess"); var det = el("details");
      var sm = el("summary", "", md(s.day) + "　" + STATUS[s.status] + "　" + s.answered + "/" + s.questions + " 题已答" + (s.pending ? "　评分中…" : "") + (s.errors ? "　评分失败 " + s.errors : ""));
      det.appendChild(sm);
      var body = el("div", "p-sess-body"); det.appendChild(body);
      det.addEventListener("toggle", function () { if (det.open && !body.firstChild) loadSession(s.id, body); });
      li.appendChild(det); ul.appendChild(li);
    });
  }
  function loadSession(sid, body) {
    body.appendChild(el("p", "muted", "加载中…"));
    request("GET", base() + "/sessions/" + sid).then(function (r) {
      clear(body);
      body.appendChild(el("p", "hint", "时段 " + r.session.start + "–" + r.session.end + "（" + r.session.budgetMinutes + " 分钟）；选题：" + (r.session.pickedBy === "ai" ? "AI" : "程序") + (r.session.reason ? "——" + r.session.reason : "")));
      r.items.forEach(function (it) {
        var b = el("div", "p-item");
        b.appendChild(el("strong", "", "#" + it.questionId + " " + (it.year || "年度未知") + " " + (it.number ? "第 " + it.number + " 题" : "") + " " + (it.type === "mcq" ? "选择题" : "FRQ") + "　" + it.bank));
        b.appendChild(el("p", "hint", "用时 " + Math.round(it.seconds / 60) + " 分钟" + (it.estMinutes ? "（预计 " + it.estMinutes + "）" : "") + "；知识点：" + (it.tags.join("、") || "—")));
        var links = el("p", "p-links");
        (it.questionFileIds || []).forEach(function (fid, i) {
          var a = el("a", "btn", "看题目 PDF" + (it.questionFileIds.length > 1 ? " " + (i + 1) : "")); a.href = "/api/supervisor/bank/files/" + fid; a.target = "_blank"; a.rel = "noopener noreferrer";
          a.setAttribute("aria-label", "看题目 PDF：#" + it.questionId + (i ? "（第 " + (i + 1) + " 个）" : "")); links.appendChild(a);
        });
        b.appendChild(links);
        b.appendChild(el("p", "p-ans-label", "学生的答案"));
        b.appendChild(it.answer ? el("pre", "p-ans", it.answer) : el("p", "muted", "（没有作答）"));
        var res = it.result;
        if (res) {
          b.appendChild(el("p", "", "得分 " + res.score + (res.maxScore ? " / " + res.maxScore : "") + (res.noAnswer ? "（没有作答）" : "")));
          if (res.feedback) b.appendChild(el("p", "p-fb", res.feedback));
          if (res.weakPoints && res.weakPoints.length) b.appendChild(el("p", "hint", "薄弱点：" + res.weakPoints.map(function (p) { return p.tag + "（" + p.reason + "）"; }).join("；")));
        } else if (it.status === "error") {
          b.appendChild(el("p", "msg error", "评分失败：" + (it.error || "")));
          var rb = el("button", "btn", "重新评分"); rb.type = "button";
          rb.addEventListener("click", function () { request("POST", base() + "/items/" + it.id + "/retry").then(function () { load(); }, function (e) { msg(e.message, "error"); }); });
          b.appendChild(rb);
        } else if (it.status) b.appendChild(el("p", "muted", "评分中…"));
        body.appendChild(b);
      });
      if (r.summary) body.appendChild(summaryBlock("当天总结（AI）", { summary: r.summary.summary, strengths: r.summary.strengths, weaknesses: r.summary.weaknesses, plan: r.summary.nextSteps, planLabel: "接下来" }));
    }, function (e) { clear(body); body.appendChild(el("p", "msg error", e.message)); });
  }
  function summaryBlock(title, c) {
    var b = el("div", "p-summary"); b.appendChild(el("h4", "", title));
    if (c.summary) b.appendChild(el("p", "", c.summary));
    if (c.progress) b.appendChild(el("p", "", c.progress));
    var lists = [["亮点", c.highlights || c.strengths]];
    lists.forEach(function (l) { if (l[1] && l[1].length) { b.appendChild(el("p", "p-h2", l[0])); var ul = el("ul"); l[1].forEach(function (x) { ul.appendChild(el("li", "", x)); }); b.appendChild(ul); } });
    if (c.weaknesses && c.weaknesses.length) { b.appendChild(el("p", "p-h2", "薄弱知识点")); var u = el("ul"); c.weaknesses.forEach(function (w) { u.appendChild(el("li", "", w.tag + " — " + w.reason)); }); b.appendChild(u); }
    if (c.plan) { b.appendChild(el("p", "p-h2", c.planLabel || "下周计划")); b.appendChild(el("p", "", c.plan)); }
    return b;
  }

  /* ---------- 每周总结 ---------- */
  function renderWeekly() {
    var d = state.data, host = $("p-weekly"); clear(host);
    if (!d.weekly.length) host.appendChild(el("p", "muted", "还没有每周总结。周日 18:00 以后系统会自动生成，也可以点上面的按钮现在生成。"));
    d.weekly.forEach(function (w) {
      var c = w.content || {}; var st = c.stats || {};
      host.appendChild(summaryBlock("本周（" + md(w.week) + " 起）　完成 " + (st.completed || 0) + " / 计划 " + (st.planned || 0) + " 天", { summary: c.summary, progress: c.progress, highlights: c.highlights, weaknesses: c.weaknesses, plan: c.planNextWeek, planLabel: "下周计划" }));
    });
  }
  function genWeekly(which) {
    var d = state.data; var ws = which === "last" ? addDays(d.thisWeek.start, -7) : d.thisWeek.start;
    msg("AI 正在生成总结，请稍等…");
    request("POST", base() + "/weeks/" + ws + "/summary").then(function (r) { apply(r); msg("已生成。", "ok"); }, function (e) { msg(e.message, "error"); });
  }
  function addDays(day, n) { var x = new Date(day + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }

  /* ---------- 三个标签：每日练习 / 每周一测 / 学习分析（旧的“每日一题”面板暂时隐藏；网址加 ?legacy=1 可临时显示） ---------- */
  var TAB_KEY = "sv_ap_tab";
  function curTab() { try { var t = window.localStorage.getItem(TAB_KEY); return t === "practice" || t === "analysis" ? t : "weekly"; } catch (e) { return "weekly"; } }
  function setTab(t, focus) {
    var c = document.querySelector("main .content, .content"); if (!c) return;
    c.setAttribute("data-tab", t);
    Array.prototype.forEach.call(document.querySelectorAll(".ap-tab"), function (b) { var on = b.getAttribute("data-tab") === t; b.setAttribute("aria-selected", on ? "true" : "false"); b.tabIndex = on ? 0 : -1; if (on && focus) b.focus(); });
    try { window.localStorage.setItem(TAB_KEY, t); } catch (e) { /* 忽略 */ }
  }
  function initTabs() {
    var c = document.querySelector(".content"); if (!c) return;
    try { if (new URLSearchParams(window.location.search).get("legacy") === "1") c.setAttribute("data-legacy", "1"); } catch (e) { /* ignore */ }
    var order = ["practice", "weekly", "analysis"];
    Array.prototype.forEach.call(document.querySelectorAll(".ap-tab"), function (b) {
      b.addEventListener("click", function () { setTab(b.getAttribute("data-tab")); });
      b.addEventListener("keydown", function (e) {
        var i = order.indexOf(b.getAttribute("data-tab")), n = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : null;
        if (n === null) return; e.preventDefault(); setTab(order[(n + 3) % 3], true);
      });
    });
    document.addEventListener("sv:student", function (e) {
      var s = e.detail.student, ap = !!s && s.direction === "apdemo";
      if (ap) c.setAttribute("data-ap", "1"); else c.removeAttribute("data-ap");
      $("ap-tabs").hidden = !ap;
      setTab(curTab());
    });
  }

  function init() {
    initTabs();
    $("p-gen-this").addEventListener("click", function () { genWeekly("this"); });
    $("p-gen-last").addEventListener("click", function () { genWeekly("last"); });
    document.addEventListener("sv:student", function (e) {
      var s = e.detail.student; var ap = !!s && s.direction === "apdemo";
      if (ap) { state.id = s.id; state.data = null; load(); } else state.id = null;
    });
  }
  init();
})();
