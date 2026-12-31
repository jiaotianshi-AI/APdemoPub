/* 后台：题库“经验库”和“切分实验”。所有文字都用 textContent 显示。 */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var LAB = document.body.getAttribute("data-lab") === "1";                 // 实验账号的页面：接口走 /api/lab
  var BASE = LAB ? "/api/lab" : "/api/admin/bank";
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined && text !== null) n.textContent = text; return n; }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function api(method, path, body, raw, headers) {
    var opts = { method: method, credentials: "same-origin", headers: Object.assign({ "X-Requested-With": "apdemo" }, headers || {}) };
    if (raw) { opts.headers["Content-Type"] = "application/zip"; opts.headers["X-File-Name"] = encodeURIComponent(raw.name); opts.body = raw; }
    else if (body !== undefined) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.ok) return data;
        if (res.status === 401) window.location.href = "/login";
        throw new Error(data.message || "出错了，请稍后再试。");
      });
    }, function () { throw new Error("网络有问题，请稍后再试。"); });
  }
  var STAGE = { all: "全部", organize: "识别", analyze: "逐题分析", chat: "对话" };
  var KIND = { hint: "提示", rule: "文件名规则" };
  function msg(id, text, ok) { var n = $(id); n.textContent = text || ""; n.className = "status" + (text && !ok ? " error" : ""); }

  /* ---------- 经验库 ---------- */
  var xs = { list: [], editing: null };
  function loadExp() { return api("GET", BASE + "/experiences").then(function (d) { xs.list = d.experiences; drawExp(); }, function (e) { msg("x-msg", e.message); }); }
  function drawExp() {
    var tb = $("x-table").querySelector("tbody"); clear(tb);
    xs.list.forEach(function (x) {
      var tr = el("tr", x.enabled ? "" : "c-skipped");
      var c0 = el("td"); var cb = el("input"); cb.type = "checkbox"; cb.checked = x.enabled; cb.setAttribute("aria-label", "启用：" + x.title);
      cb.addEventListener("change", function () { api("PATCH", BASE + "/experiences/" + x.id, { enabled: cb.checked }).then(loadExp, function (e) { msg("x-msg", e.message); loadExp(); }); });
      c0.appendChild(cb); tr.appendChild(c0);
      var c1 = el("td"); c1.appendChild(el("strong", "", x.title)); c1.appendChild(el("div", "muted x-body", x.body)); if (x.note) c1.appendChild(el("div", "muted", "备注：" + x.note)); tr.appendChild(c1);
      tr.appendChild(el("td", "", KIND[x.kind])); tr.appendChild(el("td", "", STAGE[x.stage])); tr.appendChild(el("td", "", x.subject || "全部"));
      tr.appendChild(el("td", "", String(x.hits))); tr.appendChild(el("td", "", x.source));
      var c7 = el("td");
      var ed = el("button", "btn small", "编辑"); ed.type = "button"; ed.setAttribute("aria-label", "编辑：" + x.title); ed.addEventListener("click", function () { openForm(x); });
      var del = el("button", "btn danger small", "删除"); del.type = "button"; del.setAttribute("aria-label", "删除：" + x.title);
      del.addEventListener("click", function () { if (window.confirm("删除经验“" + x.title + "”？（只想暂时不用的话，取消“启用”就行。）")) api("DELETE", BASE + "/experiences/" + x.id).then(loadExp, function (e) { msg("x-msg", e.message); }); });
      c7.appendChild(ed); c7.appendChild(document.createTextNode(" ")); c7.appendChild(del); tr.appendChild(c7);
      tb.appendChild(tr);
    });
    if (!xs.list.length) { var t0 = el("tr"); var d0 = el("td", "muted", "还没有经验。"); d0.colSpan = 8; t0.appendChild(d0); tb.appendChild(t0); }
  }
  function openForm(x) {
    xs.editing = x ? x.id : null; $("x-form").hidden = false;
    $("x-title").value = x ? x.title : ""; $("x-kind").value = x ? x.kind : "hint"; $("x-stage").value = x ? x.stage : "all"; $("x-subject").value = x ? x.subject : ""; $("x-body").value = x ? x.body : ""; $("x-note").value = x ? x.note : "";
    syncKind(); $("x-title").focus();
  }
  function syncKind() { var r = $("x-kind").value === "rule"; if (r) $("x-stage").value = "organize"; $("x-stage").disabled = r; }
  $("x-kind").addEventListener("change", syncKind);
  $("x-new").addEventListener("click", function () { openForm(null); });
  $("x-cancel").addEventListener("click", function () { $("x-form").hidden = true; });
  $("x-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var b = { title: $("x-title").value, kind: $("x-kind").value, stage: $("x-stage").value, subject: $("x-subject").value, body: $("x-body").value, note: $("x-note").value };
    var p = xs.editing ? api("PATCH", BASE + "/experiences/" + xs.editing, b) : api("POST", BASE + "/experiences", b);
    p.then(function () { $("x-form").hidden = true; msg("x-msg", "已保存。", true); return loadExp(); }, function (er) { msg("x-msg", er.message); });
  });
  $("x-import").addEventListener("change", function () {
    var f = $("x-import").files[0]; if (!f) return;
    var rd = new FileReader();
    rd.onload = function () {
      var data; try { data = JSON.parse(String(rd.result)); } catch (e) { msg("x-msg", "这个文件不是有效的 JSON。"); return; }
      if ($("x-replace").checked && !window.confirm("会先清空现有的全部经验，再导入。确定吗？")) return;
      api("POST", BASE + "/experiences/import", { data: data, replace: $("x-replace").checked }).then(function (r) { msg("x-msg", "导入完成：新增 " + r.added + " 条，更新 " + r.updated + " 条，现在共 " + r.total + " 条。", true); $("x-import").value = ""; return loadExp(); }, function (er) { msg("x-msg", er.message); });
    };
    rd.readAsText(f);
  });

  /* ---------- 实验账号（管理员设置） ---------- */
  function loadAcct() {
    if (LAB || !$("la-box")) return;
    api("GET", "/api/admin/bank/lab-account").then(function (d) {
      var a = d.account;
      $("la-status").textContent = a ? "当前实验账号：" + a.username + (a.disabled ? "（已停用）" : "") + (a.lastLoginAt ? "，上次登录 " + a.lastLoginAt.slice(0, 16).replace("T", " ") : "，还没登录过") : "还没有实验账号。";
      $("la-user").disabled = !!a; if (a) $("la-user").value = a.username;
      $("la-save").textContent = a ? "重置密码" : "创建实验账号";
      $("la-toggle").hidden = !a; $("la-del").hidden = !a;
      $("la-toggle").textContent = a && a.disabled ? "启用" : "停用";
      $("la-toggle").onclick = function () { api("PATCH", "/api/admin/bank/lab-account", { disabled: !a.disabled }).then(loadAcct, function (e) { msg("la-msg", e.message); }); };
    }, function (e) { msg("la-msg", e.message); });
  }
  if ($("la-box")) {
    $("la-form").addEventListener("submit", function (e) {
      e.preventDefault();
      api("PUT", "/api/admin/bank/lab-account", { username: $("la-user").value, password: $("la-pass").value }).then(function () { $("la-pass").value = ""; msg("la-msg", "已保存。实验账号只能进“切分实验”页面（/admin/lab）。", true); loadAcct(); }, function (er) { msg("la-msg", er.message); });
    });
    $("la-del").addEventListener("click", function () { if (window.confirm("删除实验账号？")) api("DELETE", "/api/admin/bank/lab-account").then(function () { $("la-user").value = ""; msg("la-msg", "已删除。", true); loadAcct(); }, function (er) { msg("la-msg", er.message); }); });
  }

  /* ---------- 切分实验 ---------- */
  var ls = { timer: null, open: null };
  function loadVocab() {
    return api("GET", BASE + "/banks").then(function (d) {
      var sel = $("lab-vocab"); clear(sel);
      var none = el("option", "", "（不用词表）"); none.value = ""; sel.appendChild(none);
      d.banks.forEach(function (b) { var o = el("option", "", b.name + (b.subject ? "（" + b.subject + "）" : "")); o.value = String(b.id); sel.appendChild(o); });
      var cur = $("bank-select") ? $("bank-select").value : ""; if (cur) sel.value = cur;
    }).catch(function () { /* 忽略 */ });
  }
  var BUSY = ["queued", "extracting", "organizing", "analyzing"];
  var ST = { queued: "排队中", extracting: "解压中", organizing: "AI 识别文件中", analyzing: "逐题分析中", done: "完成", error: "出错", "": "" };
  function metricsLine(m) {
    return ST[m.status] + "　文件 " + m.files + "，识别出 " + m.questions + " 道题（选择题小问共 " + m.mcqParts + "），没配上 " + m.unmatched + "，需要检查 " + m.flagged + "，分析失败 " + m.failed + "　" + (m.useExp === null ? "" : m.useExp ? "用经验库" : "不用经验库");
  }
  function loadLab() {
    clearTimeout(ls.timer);
    return api("GET", BASE + "/experiments").then(function (d) {
      var ul = $("lab-list"); clear(ul);
      $("lab-empty").hidden = d.experiments.length > 0;
      var busy = false;
      d.experiments.forEach(function (x) {
        if (BUSY.indexOf(x.metrics.status) >= 0) busy = true;
        var li = el("li", "lab-item"); li.appendChild(el("strong", "", x.name)); li.appendChild(el("div", "muted", metricsLine(x.metrics)));
        var act = el("div", "actions-row");
        var v = el("button", "btn small", "看结果"); v.type = "button"; v.addEventListener("click", function () { openLab(x.id); });
        var a = el("a", "btn small", "下载诊断报告"); a.href = BASE + "/experiments/" + x.id + "/diagnostics"; a.setAttribute("download", "");
        var del = el("button", "btn danger small", "删除"); del.type = "button"; del.addEventListener("click", function () { if (window.confirm("删除这次实验的结果？")) api("DELETE", BASE + "/experiments/" + x.id).then(function () { if (ls.open === x.id) { ls.open = null; $("lab-detail").hidden = true; } loadLab(); }, function (e) { msg("lab-msg", e.message); }); });
        [v, a, del].forEach(function (b) { act.appendChild(b); act.appendChild(document.createTextNode(" ")); }); li.appendChild(act); ul.appendChild(li);
      });
      $("lab-start").disabled = busy || !$("lab-zip").files[0];
      if (busy) { ls.timer = setTimeout(function () { loadLab().then(function () { if (ls.open) openLab(ls.open, true); }); }, 3000); }
    }, function (e) { msg("lab-msg", e.message); });
  }
  function openLab(id, quiet) {
    ls.open = id;
    return api("GET", BASE + "/experiments/" + id).then(function (d) {
      var x = d.experiment, box = $("lab-detail"); clear(box); box.hidden = false;
      box.appendChild(el("h3", "sub", x.name));
      box.appendChild(el("p", "", metricsLine(x.metrics)));
      if (x.metrics.message) box.appendChild(el("p", "muted", x.metrics.message));
      var flags = Object.keys(x.metrics.byFlag || {}).map(function (k) { return k + " ×" + x.metrics.byFlag[k]; });
      if (flags.length) box.appendChild(el("p", "muted", "需要检查的类型：" + flags.join("，")));
      if (x.experience) box.appendChild(el("p", "muted", x.experience.used ? "用到的经验：提示 " + (x.experience.hints || []).length + " 条、文件名规则 " + (x.experience.rules || []).length + " 条（命中的规则编号：" + ((x.ruleHits || []).join("、") || "无") + "）" : "这次没有使用经验库"));
      if (x.unmatched.length) { box.appendChild(el("h4", "", "没配上的文件（" + x.unmatched.length + "）")); var ul = el("ul"); x.unmatched.forEach(function (n) { ul.appendChild(el("li", "", n)); }); box.appendChild(ul); }
      var wrap = el("div", "c-scroll"); var t = el("table", "c-table");
      var hr = el("tr"); ["文件", "年度", "题号", "类型", "小问", "答案", "评分标准", "状态 / 标记"].forEach(function (h) { var th = el("th", "", h); th.scope = "col"; hr.appendChild(th); });
      var th0 = el("thead"); th0.appendChild(hr); t.appendChild(th0);
      var tb = el("tbody");
      x.questions.forEach(function (q) {
        var tr = el("tr"); [q.file.split("/").pop(), q.year || "?", q.number || "?", q.type === "mcq" ? "选择题" : "FRQ", q.type === "mcq" ? q.parts : "—", q.type === "mcq" ? (q.answers || []).join(",") : "—", q.rubric ? "有" : "无", q.status + (q.flags.length ? "：" + q.flags.join("、") : "")].forEach(function (c) { tr.appendChild(el("td", "", String(c))); }); tb.appendChild(tr);
      });
      t.appendChild(tb); wrap.appendChild(t); box.appendChild(wrap);
      if (!quiet) box.scrollIntoView();
    }, function (e) { msg("lab-msg", e.message); });
  }
  $("lab-zip").addEventListener("change", function () { var f = $("lab-zip").files[0]; $("lab-zip-name").textContent = f ? f.name + "（" + Math.round(f.size / 1048576 * 10) / 10 + " MB）" : ""; $("lab-start").disabled = !f; });
  $("lab-start").addEventListener("click", function () {
    var f = $("lab-zip").files[0]; if (!f) return;
    $("lab-start").disabled = true; msg("lab-msg", "上传中…", true);
    api("POST", BASE + "/experiments", undefined, f, { "X-Use-Exp": $("lab-useexp").checked ? "1" : "0", "X-Vocab-Bank": $("lab-vocab").value || "0" }).then(function (r) {
      msg("lab-msg", "已开始。完成后可以看结果、下载诊断报告。", true); $("lab-zip").value = ""; $("lab-zip-name").textContent = ""; ls.open = r.experiment.id; return loadLab();
    }, function (e) { msg("lab-msg", e.message); $("lab-start").disabled = false; });
  });

  var mt = document.getElementById("main-tabs");
  if (mt) mt.addEventListener("click", function (e) {
    var b = e.target.closest(".tab"); if (!b) return;
    var t = b.getAttribute("data-tab");
    if (t === "exp") loadExp();
    if (t === "lab") { loadVocab(); loadLab(); loadAcct(); }
  });
  if (LAB) { loadExp(); loadVocab(); loadLab(); }
})();
