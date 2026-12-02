/* 督导者页：AP 学生的“每日一题”——设置（日程和范围）、题库、作答记录与评分。
   所有来自服务器的文字都用 textContent 显示。supervisor.js 选中学生时发出 sv:student 事件，这里据此加载。 */
(function () {
  "use strict";

  var DAY_NAMES = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
  var DIFF = ["", "基础", "中等", "较难"];
  var MAX_BYTES = 20 * 1024 * 1024;
  var state = { id: null, data: null, editing: null, dlg: null };
  var dayBoxes = [], unitBoxes = [];

  var $ = function (id) { return document.getElementById(id); };
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined && text !== null) n.textContent = text; return n; }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function msg(id, text, kind) { var m = $(id); m.textContent = text || ""; m.className = "msg" + (kind ? " " + kind : ""); m.hidden = !text; }

  function request(method, path, body, raw, headers) {
    var opts = { method: method, credentials: "same-origin", headers: Object.assign({ "X-Requested-With": "apdemo" }, headers || {}) };
    if (raw !== undefined) opts.body = raw;
    else if (body !== undefined) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.ok) return data;
        if (res.status === 401) window.location.href = "/login";
        var err = new Error(data.message || "出错了，请稍后再试。"); err.code = data.error; throw err;
      });
    }, function () { throw new Error("网络有问题，请稍后再试。"); });
  }
  function fmtDay(d) { return d ? d.slice(5).replace("-", "/") : ""; }
  function setSum(id, parts) {
    var host = $(id); clear(host);
    parts.forEach(function (p) { host.appendChild(typeof p === "string" ? el("span", "", p) : el("span", p.cls || "", p.text)); });
  }
  function daysText(mask) {
    if (mask === 127) return "每天";
    if (mask === 31) return "周一至周五";
    if (mask === 96) return "周末";
    return DAY_NAMES.filter(function (n, i) { return mask & (1 << i); }).join("、");
  }

  /* ---------- 加载 ---------- */
  function load(id) {
    state.id = id;
    return request("GET", "/api/supervisor/daily/students/" + id).then(function (data) {
      if (id !== state.id) return;
      apply(data);
    }, function (e) { if (id === state.id) { $("d-banner").hidden = false; $("d-banner").textContent = e.message; } });
  }
  function apply(data) {
    state.data = data;
    $("d-banner").hidden = true;
    renderSettings(); renderBank(); renderRecords();
    document.dispatchEvent(new CustomEvent("sv:daily-count", { detail: { id: data.student.id, count: data.toReview } }));
  }

  /* ---------- 设置：日程和范围 ---------- */
  function drawCheckboxes(host, names, selected, labelOf) {
    clear(host);
    return names.map(function (n, i) {
      var l = el("label", "day-opt"); var c = el("input"); c.type = "checkbox"; c.checked = selected(i);
      c.setAttribute("aria-label", labelOf(i)); l.appendChild(c); l.appendChild(el("span", "", n)); host.appendChild(l); return c;
    });
  }
  function renderSettings() {
    var s = state.data.settings;
    $("d-time").value = s.time || "16:00";
    dayBoxes = drawCheckboxes($("d-days"), DAY_NAMES, function (i) { return (s.days & (1 << i)) !== 0; }, function (i) { return DAY_NAMES[i]; });
    var units = [1, 2, 3, 4, 5, 6, 7, 8];
    unitBoxes = drawCheckboxes($("d-units"), units.map(function (u) { return "Unit " + u; }), function (i) { return s.units.indexOf(i + 1) >= 0; }, function (i) { return "Unit " + (i + 1); });
    $("d-paused").checked = s.paused;
    $("d-sched-title").textContent = "每日一题设置";
    if (!s.configured) setSum("d-sched-sum", [{ text: "还没设置", cls: "low" }]);
    else setSum("d-sched-sum", [daysText(s.days) + " " + s.time, s.units.length ? "Unit " + s.units.join("、") : "全部 Unit"].concat(s.paused ? [{ text: "已暂停", cls: "low" }] : []));
  }
  function saveSettings(ev) {
    ev.preventDefault(); msg("d-sched-msg", "");
    var mask = dayBoxes.reduce(function (m, c, i) { return c.checked ? m | (1 << i) : m; }, 0);
    var units = unitBoxes.reduce(function (a, c, i) { if (c.checked) a.push(i + 1); return a; }, []);
    if (!$("d-time").value) return msg("d-sched-msg", "请选择每天推题的时间。", "error");
    if (!mask) return msg("d-sched-msg", "请至少选择一周中的一天。", "error");
    $("d-sched-save").disabled = true;
    request("PUT", "/api/supervisor/daily/students/" + state.id + "/settings", { time: $("d-time").value, days: mask, paused: $("d-paused").checked, units: units })
      .then(function (data) { apply(data); msg("d-sched-msg", "已保存。", "ok"); }, function (e) { msg("d-sched-msg", e.message, "error"); })
      .then(function () { $("d-sched-save").disabled = false; });
  }

  /* ---------- 题库 ---------- */
  function renderBank() {
    var d = state.data;
    var total = d.questions.length;
    setSum("d-bank-sum", ["共 " + total + " 道，还没推过 " + d.remaining + " 道" + (d.low ? "，请补充" : "")].map(function (t) { return d.low ? { text: t, cls: "low" } : t; }));
    var rem = $("d-remaining"); rem.textContent = "范围内还没推过的题：" + d.remaining + " 道" + (d.low ? "（少于 3 道，请补充）" : ""); rem.className = "remaining" + (d.low ? " low" : "");
    var ul = $("d-questions"); clear(ul);
    if (!total) ul.appendChild(el("li", "muted", "题库里还没有题。"));
    d.questions.forEach(function (q) {
      var li = el("li", "prompt-item" + (q.used || !q.enabled ? " used" : ""));
      var text = el("span", "p-text");
      text.appendChild(el("strong", "", q.title));
      var meta = [];
      meta.push(q.unit ? "Unit " + q.unit : "未指定 Unit"); meta.push(DIFF[q.difficulty]);
      if (q.tags.length) meta.push(q.tags.join("、"));
      meta.push(!q.enabled ? "已停用" : q.used ? "已推出（" + fmtDay(q.usedDay) + "）" : "未推出");
      text.appendChild(el("span", "p-hint", meta.join(" · ")));
      li.appendChild(text);
      [["题目 PDF", q.question], ["判分标准", q.rubric]].forEach(function (x) {
        var a = el("a", "btn", x[0]); a.href = x[1].url; a.target = "_blank"; a.rel = "noopener noreferrer"; a.setAttribute("aria-label", x[0] + "：" + q.title); li.appendChild(a);
      });
      var edit = el("button", "btn", "编辑"); edit.type = "button"; edit.setAttribute("aria-label", "编辑：" + q.title);
      edit.addEventListener("click", function () { startEdit(q); }); li.appendChild(edit);
      var tog = el("button", "btn", q.enabled ? "停用" : "启用"); tog.type = "button"; tog.setAttribute("aria-label", (q.enabled ? "停用：" : "启用：") + q.title);
      tog.addEventListener("click", function () { request("PATCH", "/api/supervisor/daily/questions/" + q.id, { enabled: !q.enabled }).then(apply, function (e) { msg("d-q-msg", e.message, "error"); }); });
      li.appendChild(tog);
      if (!q.used) {
        var del = el("button", "btn danger", "删除"); del.type = "button"; del.setAttribute("aria-label", "删除：" + q.title);
        del.addEventListener("click", function () { if (window.confirm("删除“" + q.title + "”？")) request("DELETE", "/api/supervisor/daily/questions/" + q.id).then(apply, function (e) { msg("d-q-msg", e.message, "error"); }); });
        li.appendChild(del);
      }
      ul.appendChild(li);
    });
  }
  function unitSelect() {
    var sel = $("d-q-unit");
    if (sel.options.length > 1) return;
    for (var i = 1; i <= 8; i++) { var o = el("option", "", "Unit " + i); o.value = String(i); sel.appendChild(o); }
  }
  function resetQForm() {
    state.editing = null;
    $("d-q-title").value = ""; $("d-q-unit").value = ""; $("d-q-diff").value = "2"; $("d-q-tags").value = ""; $("d-q-qfile").value = ""; $("d-q-rfile").value = "";
    $("d-q-files").hidden = false; $("d-q-save").textContent = "添加题目"; $("d-q-form-title").textContent = "添加题目"; $("d-q-cancel").hidden = true;
  }
  function startEdit(q) {
    state.editing = q.id;
    $("d-bank-panel").open = true;
    $("d-q-title").value = q.title; $("d-q-unit").value = q.unit ? String(q.unit) : ""; $("d-q-diff").value = String(q.difficulty); $("d-q-tags").value = q.tags.join(", ");
    $("d-q-files").hidden = true; $("d-q-save").textContent = "保存修改"; $("d-q-form-title").textContent = "修改题目"; $("d-q-cancel").hidden = false;
    msg("d-q-msg", ""); $("d-q-title").focus();
  }
  function upload(file, what) {
    if (!file) return Promise.reject(new Error("请选择" + what + "。"));
    if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") return Promise.reject(new Error(what + "必须是 PDF 文件。"));
    if (file.size > MAX_BYTES) return Promise.reject(new Error(what + "超过 20MB。"));
    return request("POST", "/api/supervisor/files", undefined, file, { "Content-Type": "application/pdf", "X-File-Name": encodeURIComponent(file.name) }).then(function (d) { return d.file.id; });
  }
  function saveQuestion(ev) {
    ev.preventDefault(); msg("d-q-msg", "");
    var title = $("d-q-title").value.trim();
    if (!title) return msg("d-q-msg", "请填写题目名称。", "error");
    var fields = { title: title, unit: $("d-q-unit").value ? Number($("d-q-unit").value) : null, difficulty: Number($("d-q-diff").value),
      tags: $("d-q-tags").value.split(/[,，、]/).map(function (t) { return t.trim(); }).filter(Boolean) };
    var btn = $("d-q-save"); btn.disabled = true;
    var p;
    if (state.editing) p = request("PATCH", "/api/supervisor/daily/questions/" + state.editing, fields);
    else {
      msg("d-q-msg", "正在上传文件……");
      p = upload($("d-q-qfile").files[0], "题目 PDF").then(function (qid) {
        return upload($("d-q-rfile").files[0], "判分标准 PDF").then(function (rid) { return request("POST", "/api/supervisor/daily/students/" + state.id + "/questions", Object.assign({ questionFileId: qid, rubricFileId: rid }, fields)); });
      });
    }
    p.then(function (data) { var wasEdit = !!state.editing; resetQForm(); apply(data); msg("d-q-msg", wasEdit ? "已保存修改。" : "已添加。", "ok"); }, function (e) { msg("d-q-msg", e.message, "error"); })
      .then(function () { btn.disabled = false; });
  }

  /* ---------- 记录 ---------- */
  function renderRecords() {
    var d = state.data;
    var ul = $("d-records"); clear(ul);
    var graded = d.assignments.filter(function (a) { return a.status === "graded" && a.score; });
    var parts = ["共 " + d.assignments.length + " 次"];
    if (graded.length) parts.push("平均 " + (Math.round(graded.reduce(function (s, a) { return s + a.score; }, 0) / graded.length * 10) / 10) + " 分");
    if (d.toReview > 0) parts.push({ text: "待评分 " + d.toReview, cls: "low" });
    setSum("d-records-sum", parts);
    $("d-records-empty").hidden = d.assignments.length > 0;
    d.assignments.forEach(function (a) {
      var li = el("li", "record-item");
      var b = el("button", "btn record-btn"); b.type = "button";
      b.setAttribute("aria-label", "查看：" + a.title + "（" + a.day + "）");
      b.appendChild(el("span", "r-day", fmtDay(a.day)));
      b.appendChild(el("span", "r-title", a.title));
      b.appendChild(el("span", "badge " + (a.status === "graded" ? "graded" : a.status === "submitted" ? "submitted" : "tag"), a.status === "open" ? "未提交" : a.status === "submitted" ? "待评分" : a.score + " / 5"));
      b.addEventListener("click", function () { openDetail(a.id); });
      li.appendChild(b); ul.appendChild(li);
    });
  }

  function link(url, text) { var a = el("a", "", text); a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer"; return a; }
  function row(label, node) { var p = el("p", "d-row"); p.appendChild(el("strong", "", label + "：")); if (typeof node === "string") p.appendChild(document.createTextNode(node)); else p.appendChild(node); return p; }
  function openDetail(id) {
    msg("d-dlg-msg", "");
    request("GET", "/api/supervisor/daily/assignments/" + id).then(function (r) { state.dlg = r.assignment; renderDialog(); $("d-dialog").showModal(); }, function (e) { var b = $("d-banner"); b.hidden = false; b.textContent = e.message; });
  }
  function renderDialog() {
    var a = state.dlg; var host = $("d-dlg-body"); clear(host);
    $("d-dlg-title").textContent = a.title + "（" + a.day + "）";
    var meta = [(a.unit ? "Unit " + a.unit : "未指定 Unit"), DIFF[a.difficulty]].concat(a.tags);
    host.appendChild(row("题目", link(a.question.url, "打开题目 PDF")));
    host.appendChild(row("判分标准", link(a.rubric.url, "打开判分标准 PDF")));
    host.appendChild(row("类别", meta.join(" · ")));
    var open = a.status === "open";
    if (open) { host.appendChild(el("p", "muted", "孩子还没有提交。")); $("d-dlg-save").hidden = true; return; }
    $("d-dlg-save").hidden = false;
    host.appendChild(el("p", "d-label", "孩子的答案"));
    host.appendChild(el("p", "d-answer", a.answerText || "（没有文字答案）"));
    if (a.answerFile) host.appendChild(row("手写 PDF", link(a.answerFile.url, a.answerFile.name)));
    // AI 评分
    var ai = el("div", "d-ai");
    ai.appendChild(el("p", "d-label", "AI 评分"));
    if (a.aiScore) { ai.appendChild(el("p", "d-ai-score", a.aiScore + " / 5" + (a.aiModel ? "（" + a.aiModel + "）" : ""))); ai.appendChild(el("p", "d-answer", a.aiFeedback)); }
    else ai.appendChild(el("p", "muted", a.aiError ? "AI 评分没有成功：" + a.aiError : a.aiTries ? "还没有 AI 评分。" : "还没有 AI 评分（提交后会自动请求；没有配置 AI 时需要管理员先设置）。"));
    var again = el("button", "btn", a.aiScore ? "重新 AI 评分" : "请求 AI 评分"); again.type = "button"; again.id = "d-ai-btn";
    again.disabled = a.aiTries >= a.maxAiTries; again.addEventListener("click", function () { askAi(again); });
    ai.appendChild(again);
    host.appendChild(ai);
    // 督导者评分
    var f = el("div", "field");
    var l1 = el("label", "", "最终评分（你改过就以你的为准；孩子看到的是最终评分）"); l1.setAttribute("for", "d-score");
    var sel = el("select"); sel.id = "d-score";
    var o0 = el("option", "", a.scoreBy === "ai" ? "采用 AI 评分（" + a.score + "）" : "（未评分）"); o0.value = ""; sel.appendChild(o0);
    for (var i = 1; i <= 5; i++) { var o = el("option", "", i + " 分"); o.value = String(i); sel.appendChild(o); }
    sel.value = a.scoreBy === "supervisor" ? String(a.score) : "";
    f.appendChild(l1); f.appendChild(sel); host.appendChild(f);
    var f2 = el("div", "field"); var l2 = el("label", "", "评语（可选，孩子能看到）"); l2.setAttribute("for", "d-comment");
    var ta = el("textarea"); ta.id = "d-comment"; ta.rows = 3; ta.maxLength = 2000; ta.value = a.comment;
    f2.appendChild(l2); f2.appendChild(ta); host.appendChild(f2);
    var f3 = el("div", "field consent"); var l3 = el("label"); var cb = el("input"); cb.type = "checkbox"; cb.id = "d-release"; cb.checked = a.rubricReleased;
    l3.appendChild(cb); l3.appendChild(document.createTextNode(" 让孩子看判分标准（参考答案）")); f3.appendChild(l3); host.appendChild(f3);
  }
  function askAi(btn) {
    btn.disabled = true; msg("d-dlg-msg", "AI 评分中，可能要等一会儿……");
    request("POST", "/api/supervisor/daily/assignments/" + state.dlg.id + "/ai", {}).then(function (r) { state.dlg = r.assignment; renderDialog(); msg("d-dlg-msg", "AI 评分完成。", "ok"); refreshList(); },
      function (e) { btn.disabled = false; msg("d-dlg-msg", e.message, "error"); });
  }
  function saveGrade() {
    var a = state.dlg; var v = $("d-score").value;
    $("d-dlg-save").disabled = true;
    request("PUT", "/api/supervisor/daily/assignments/" + a.id + "/grade", { score: v ? Number(v) : null, comment: $("d-comment").value, rubricReleased: $("d-release").checked })
      .then(function (r) { state.dlg = r.assignment; renderDialog(); msg("d-dlg-msg", "已保存。", "ok"); refreshList(); }, function (e) { msg("d-dlg-msg", e.message, "error"); })
      .then(function () { $("d-dlg-save").disabled = false; });
  }
  function refreshList() { return request("GET", "/api/supervisor/daily/students/" + state.id).then(function (data) { if (data.student.id === state.id) apply(data); }); }

  /* ---------- 启动 ---------- */
  function init() {
    unitSelect();
    $("d-sched-form").addEventListener("submit", saveSettings);
    $("d-q-form").addEventListener("submit", saveQuestion);
    $("d-q-cancel").addEventListener("click", function () { resetQForm(); msg("d-q-msg", ""); });
    $("d-days-all").addEventListener("click", function () { dayBoxes.forEach(function (c) { c.checked = true; }); });
    $("d-days-weekdays").addEventListener("click", function () { dayBoxes.forEach(function (c, i) { c.checked = i < 5; }); });
    $("d-dlg-close").addEventListener("click", function () { $("d-dialog").close(); });
    $("d-dlg-save").addEventListener("click", saveGrade);
    document.addEventListener("sv:student", function (e) {
      var s = e.detail.student;
      var ap = !!s && s.direction === "apdemo";
      $("daily-area").hidden = !ap;
      resetQForm();
      if (ap) load(s.id); else state.id = null;
    });
  }
  init();
})();
