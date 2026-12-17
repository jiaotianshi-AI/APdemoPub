/* 家长/老师端：题库测试（从题库挑题组卷，布置给学生）。 */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined && text !== null) n.textContent = text; return n; }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function setMsg(id, text, ok) { var n = $(id); n.textContent = text || ""; n.className = "status" + (text && !ok ? " error" : ""); }
  var PAGE = 30, MAX_ITEMS = 100;
  var state = { banks: [], questions: [], total: 0, selected: [], editing: null, students: [], saving: false };

  function api(method, url, body) {
    var opts = { method: method, credentials: "same-origin", headers: { "X-Requested-With": "apdemo" } };
    if (body) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
    return fetch(url, opts).then(function (r) {
      if (r.status === 401) { window.location.href = "/login"; return new Promise(function () {}); }
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (!r.ok) { var e = new Error(d.message || "出错了，请稍后再试。"); e.code = d.code; throw e; }
        return d;
      });
    });
  }
  function typeName(t) { return t === "mcq" ? "选择题" : "FRQ"; }
  function qTitle(q) { return "#" + q.id + "　" + (q.year || "年度未知") + " · " + (q.number ? "第 " + q.number + " 题" : "题号未知") + " · " + typeName(q.type); }
  function fileLink(id, text) { var a = el("a", "btn", text); a.href = "/api/supervisor/bank/files/" + id; a.target = "_blank"; a.rel = "noopener noreferrer"; return a; }
  function curBank() { var id = Number($("f-bank").value); return state.banks.filter(function (b) { return b.id === id; })[0]; }
  function isSelected(id) { return state.selected.some(function (q) { return q.id === id; }); }

  /* ---------- 测试列表 ---------- */
  function sumText(s) {
    var parts = [];
    if (s.mcqCount) parts.push("选择题 " + s.mcqCount + " 道（共 " + s.mcqParts + " 小问）");
    if (s.frqCount) parts.push("FRQ " + s.frqCount + " 道" + (s.frqMissingMax ? "" : "（满分合计 " + s.frqMaxScore + "）"));
    return parts.join("，") || "没有题目";
  }
  function loadList() {
    return api("GET", "/api/supervisor/bank/tests").then(function (d) {
      var ul = $("t-list"); clear(ul);
      setMsg("l-status", d.tests.length ? "" : "还没有题库测试，点“新建题库测试”开始。", true);
      d.tests.forEach(function (t) {
        var li = el("li", "gt-q");
        var head = el("div", "gt-q-head");
        head.appendChild(el("span", "gt-q-main", t.name));
        head.appendChild(el("span", "gt-chip", t.timeLimitMinutes ? "限时 " + t.timeLimitMinutes + " 分钟" : "不限时"));
        if (t.summary.unavailable) head.appendChild(el("span", "gt-chip warn", t.summary.unavailable + " 道题已停用"));
        li.appendChild(head);
        li.appendChild(el("div", "bt-meta", sumText(t.summary)));
        li.appendChild(el("div", "bt-meta", t.students.length ? "布置给：" + t.students.map(function (s) { return s.username; }).join("、") : "还没有布置给学生"));
        if (t.note) li.appendChild(el("div", "bt-meta", t.note));
        var act = el("div", "gt-actions");
        var ed = el("button", "btn", "编辑"); ed.type = "button"; ed.setAttribute("aria-label", "编辑 " + t.name);
        ed.addEventListener("click", function () { openEditor(t.id); });
        var del = el("button", "btn danger", "删除"); del.type = "button"; del.setAttribute("aria-label", "删除 " + t.name);
        del.addEventListener("click", function () {
          if (!window.confirm("确定删除“" + t.name + "”吗？删除后不能恢复。")) return;
          api("DELETE", "/api/supervisor/bank/tests/" + t.id).then(loadList).catch(function (e) { setMsg("l-status", e.message); });
        });
        act.appendChild(ed); act.appendChild(del); li.appendChild(act); ul.appendChild(li);
      });
    }).catch(function (e) { setMsg("l-status", e.message); });
  }

  /* ---------- 编辑器 ---------- */
  function drawStudents(checked) {
    var box = $("t-students"); clear(box);
    $("no-stu").hidden = state.students.length > 0;
    state.students.forEach(function (s) {
      var lab = el("label", "bt-check"); var cb = document.createElement("input"); cb.type = "checkbox"; cb.value = String(s.id); cb.checked = checked.indexOf(s.id) >= 0;
      lab.appendChild(cb); lab.appendChild(el("span", "", s.username)); box.appendChild(lab);
    });
  }
  function checkedStudents() { return Array.prototype.map.call($("t-students").querySelectorAll("input:checked"), function (c) { return Number(c.value); }); }

  function openEditor(id) {
    state.editing = id || null; state.selected = [];
    $("editor").hidden = false; setMsg("e-msg", "");
    $("e-title").textContent = id ? "编辑题库测试" : "新建题库测试";
    var ready = id ? api("GET", "/api/supervisor/bank/tests/" + id).then(function (d) { return d.test; }) : Promise.resolve(null);
    ready.then(function (t) {
      $("t-name").value = t ? t.name : ""; $("t-note").value = t ? t.note : ""; $("t-time").value = t && t.timeLimitMinutes ? String(t.timeLimitMinutes) : "";
      state.selected = t ? t.items : [];
      drawStudents(t ? t.students.map(function (s) { return s.id; }) : []);
      drawSelected(); drawQuestions();
      $("editor").scrollIntoView({ block: "start" }); $("t-name").focus();
    }).catch(function (e) { $("editor").hidden = true; setMsg("l-status", e.message); });
  }
  function closeEditor() { $("editor").hidden = true; state.editing = null; state.selected = []; }

  function move(i, d) { var j = i + d; if (j < 0 || j >= state.selected.length) return; var t = state.selected[i]; state.selected[i] = state.selected[j]; state.selected[j] = t; drawSelected(); }
  function drawSelected() {
    var ol = $("sel-list"); clear(ol);
    var n = state.selected.length;
    $("sel-count").textContent = "（" + n + " / " + MAX_ITEMS + "）";
    $("sel-empty").hidden = n > 0;
    var mcq = state.selected.filter(function (q) { return q.type === "mcq"; }), frq = state.selected.filter(function (q) { return q.type === "frq"; });
    $("sel-sum").textContent = n ? sumText({ mcqCount: mcq.length, mcqParts: mcq.reduce(function (s, q) { return s + q.partCount; }, 0), frqCount: frq.length, frqMissingMax: frq.filter(function (q) { return !q.maxScore; }).length, frqMaxScore: frq.reduce(function (s, q) { return s + (q.maxScore || 0); }, 0) }) : "";
    state.selected.forEach(function (q, i) {
      var li = el("li", "gt-q" + (q.available === false ? " is-unavailable" : ""));
      var head = el("div", "gt-q-head");
      head.appendChild(el("span", "gt-q-main", qTitle(q)));
      if (q.bankName) head.appendChild(el("span", "gt-chip", q.bankName));
      if (q.partCount > 1) head.appendChild(el("span", "gt-chip", q.partCount + " 个小问"));
      if (q.available === false) head.appendChild(el("span", "gt-chip warn", "已停用"));
      li.appendChild(head);
      var act = el("div", "gt-actions");
      var up = el("button", "btn", "上移"); up.type = "button"; up.disabled = i === 0; up.setAttribute("aria-label", "上移第 " + (i + 1) + " 题");
      up.addEventListener("click", function () { move(i, -1); });
      var dn = el("button", "btn", "下移"); dn.type = "button"; dn.disabled = i === n - 1; dn.setAttribute("aria-label", "下移第 " + (i + 1) + " 题");
      dn.addEventListener("click", function () { move(i, 1); });
      var rm = el("button", "btn danger", "移除"); rm.type = "button"; rm.setAttribute("aria-label", "移除 " + qTitle(q));
      rm.addEventListener("click", function () { state.selected.splice(i, 1); drawSelected(); drawQuestions(); });
      act.appendChild(up); act.appendChild(dn); act.appendChild(rm); li.appendChild(act); ol.appendChild(li);
    });
  }

  function addQuestion(q) {
    if (isSelected(q.id)) return true;
    if (state.selected.length >= MAX_ITEMS) { setMsg("e-msg", "一份测试最多 " + MAX_ITEMS + " 道题。"); return false; }
    var b = curBank();
    state.selected.push({ id: q.id, bankId: b ? b.id : null, bankName: b ? b.name : "", year: q.year, number: q.number, type: q.type, tags: q.tags, partCount: q.partCount, maxScore: q.maxScore, available: true });
    return true;
  }

  /* ---------- 题库选题 ---------- */
  function loadBanks() {
    return api("GET", "/api/supervisor/bank/banks").then(function (d) {
      state.banks = d.banks;
      var sel = $("f-bank"); clear(sel);
      d.banks.forEach(function (b) { var o = el("option", "", b.name + "（" + b.count + " 道题）"); o.value = String(b.id); sel.appendChild(o); });
      if (!d.banks.length) { setMsg("q-summary", "还没有题库，请联系管理员先导入题目。"); return; }
      drawTags(); return loadQuestions(true);
    }).catch(function (e) { setMsg("q-summary", e.message); });
  }
  function drawTags() {
    var b = curBank(), sel = $("f-tag"); clear(sel);
    var a = el("option", "", "全部"); a.value = ""; sel.appendChild(a);
    (b ? b.tags : []).forEach(function (t) { var o = el("option", "", t); o.value = t; sel.appendChild(o); });
  }
  function query() {
    var p = new URLSearchParams();
    [["year", "f-year"], ["type", "f-type"], ["tag", "f-tag"]].forEach(function (x) { var v = $(x[1]).value; if (v) p.set(x[0], v); });
    return p;
  }
  function loadQuestions(reset) {
    var b = curBank(); if (!b) return Promise.resolve();
    var p = query(); p.set("limit", String(PAGE)); p.set("offset", reset ? "0" : String(state.questions.length));
    return api("GET", "/api/supervisor/bank/banks/" + b.id + "/questions?" + p.toString()).then(function (d) {
      state.total = d.total; state.questions = reset ? d.questions : state.questions.concat(d.questions);
      var ys = $("f-year"), cur = ys.value; clear(ys); var a = el("option", "", "全部"); a.value = ""; ys.appendChild(a);
      d.years.forEach(function (y) { var o = el("option", "", String(y)); o.value = String(y); ys.appendChild(o); }); ys.value = cur;
      drawQuestions();
    }).catch(function (e) { setMsg("q-summary", e.message); });
  }
  function drawQuestions() {
    var ul = $("q-list"); clear(ul);
    state.questions.forEach(function (q) {
      var on = isSelected(q.id);
      var li = el("li", "gt-q" + (on ? " is-picked" : ""));
      var head = el("div", "gt-q-head");
      head.appendChild(el("span", "gt-q-main", qTitle(q)));
      if (q.partCount > 1) head.appendChild(el("span", "gt-chip", q.partCount + " 个小问"));
      if (q.type === "frq") {
        head.appendChild(el("span", "gt-chip " + (q.hasRubric ? "ok" : "warn"), q.hasRubric ? "有评分标准" : "无评分标准"));
        if (q.maxScore) head.appendChild(el("span", "gt-chip", "满分 " + q.maxScore));
      } else head.appendChild(el("span", "gt-chip " + (q.answersKnown ? "ok" : "warn"), q.answersKnown ? "有标准答案" : "答案不全"));
      li.appendChild(head);
      var tags = el("div", "gt-tags"); q.tags.forEach(function (t) { tags.appendChild(el("span", "gt-tag", t)); }); li.appendChild(tags);
      var act = el("div", "gt-actions");
      q.questionFileIds.forEach(function (id, i) { act.appendChild(fileLink(id, "看题目 PDF" + (i ? " " + (i + 1) : ""))); });
      var btn = el("button", on ? "btn" : "btn primary", on ? "已加入 #" + q.id + "（点击移除）" : "加入 #" + q.id); btn.type = "button";
      btn.addEventListener("click", function () {
        setMsg("e-msg", "");
        if (isSelected(q.id)) state.selected = state.selected.filter(function (x) { return x.id !== q.id; }); else addQuestion(q);
        drawSelected(); drawQuestions();
      });
      act.appendChild(btn); li.appendChild(act); ul.appendChild(li);
    });
    $("q-more").hidden = state.questions.length >= state.total;
    setMsg("q-summary", state.total ? "共 " + state.total + " 道题，已显示 " + state.questions.length + " 道。" : "没有符合条件的题目。", true);
  }

  $("f-bank").addEventListener("change", function () { $("f-year").value = ""; $("f-tag").value = ""; drawTags(); loadQuestions(true); });
  ["f-year", "f-type", "f-tag"].forEach(function (id) { $(id).addEventListener("change", function () { loadQuestions(true); }); });
  $("filters").addEventListener("submit", function (e) { e.preventDefault(); });
  $("q-more").addEventListener("click", function () { loadQuestions(false); });
  $("add-all").addEventListener("click", function () {
    setMsg("e-msg", "");
    var added = 0;
    for (var i = 0; i < state.questions.length; i++) { if (!isSelected(state.questions[i].id)) { if (!addQuestion(state.questions[i])) break; added++; } }
    drawSelected(); drawQuestions();
    if (state.total > state.questions.length) setMsg("e-msg", "已加入 " + added + " 道。列表里还有没加载的题，点“加载更多”后可以继续加入。", true);
  });

  /* ---------- 保存 ---------- */
  $("new-btn").addEventListener("click", function () { openEditor(null); });
  $("cancel-btn").addEventListener("click", closeEditor);
  $("t-form").addEventListener("submit", function (e) {
    e.preventDefault();
    if (state.saving) return;
    var name = $("t-name").value.trim();
    if (!name) { setMsg("e-msg", "请给这份测试起个名字。"); $("t-name").focus(); return; }
    var tv = $("t-time").value.trim(), time = null;
    if (tv) { time = Number(tv); if (!Number.isInteger(time) || time < 1 || time > 600) { setMsg("e-msg", "限时请填 1–600 分钟，不限时就留空。"); $("t-time").focus(); return; } }
    if (!state.selected.length) { setMsg("e-msg", "请至少选一道题。"); return; }
    var body = { name: name, note: $("t-note").value.trim(), timeLimitMinutes: time, studentIds: checkedStudents(), questionIds: state.selected.map(function (q) { return q.id; }) };
    state.saving = true; $("save-btn").disabled = true; setMsg("e-msg", "正在保存…", true);
    var req = state.editing ? api("PATCH", "/api/supervisor/bank/tests/" + state.editing, body) : api("POST", "/api/supervisor/bank/tests", body);
    req.then(function () { closeEditor(); setMsg("l-status", "已保存。", true); return loadList().then(function () { setMsg("l-status", "已保存。", true); $("list-block").scrollIntoView({ block: "start" }); }); })
      .catch(function (err) { setMsg("e-msg", err.message); })
      .then(function () { state.saving = false; $("save-btn").disabled = false; });
  });

  /* ---------- 启动 ---------- */
  api("GET", "/api/me").then(function (me) { $("whoami").textContent = "当前账号：" + me.username; }).catch(function () { /* 忽略 */ });
  api("GET", "/api/supervisor/students").then(function (d) { state.students = d.students.filter(function (s) { return s.direction === "apdemo" && !s.disabled; }); }).catch(function () {})
    .then(function () { return Promise.all([loadList(), loadBanks()]); });
})();
