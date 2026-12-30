/* 后台：题库。所有文字都用 textContent 显示。 */
(function () {
  "use strict";
  var FLAGS = { no_tags: "没有知识点", no_year: "缺年度", no_number: "缺题号", no_answer: "缺答案", answer_by_ai: "答案是 AI 判断的", no_rubric: "没有评分标准", no_max_score: "缺满分", group_check: "题组：请核对小问数量" };
  var STATUS = { pending: "等待分析", analyzing: "分析中", done: "", error: "分析失败" };
  var JOB = { queued: "排队中", extracting: "正在解压", organizing: "AI 正在整理文件（配对题目和评分标准）", analyzing: "AI 正在逐题分析", done: "已完成", error: "失败" };
  var PAGE = 50;

  var $ = function (id) { return document.getElementById(id); };
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined && text !== null) n.textContent = text; return n; }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }

  function api(method, path, body, raw) {
    var opts = { method: method, credentials: "same-origin", headers: { "X-Requested-With": "apdemo" } };
    if (raw) { opts.headers["Content-Type"] = raw.type; opts.headers["X-File-Name"] = encodeURIComponent(raw.name); opts.body = raw.file; }
    else if (body !== undefined) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.ok) return data;
        if (res.status === 401) window.location.href = "/login";
        var err = new Error(data.message || "出错了，请稍后再试。");
        err.code = data.error;
        throw err;
      });
    }, function () { throw new Error("网络有问题，请稍后再试。"); });
  }

  var state = { banks: [], defaults: {}, bank: null, questions: [], total: 0, tab: "questions", tz: "", logs: [], logTotal: 0, timer: null, editing: null, confirmFn: null, sel: new Set(), answers: [] };

  function setMsg(id, text, ok) { var n = $(id); n.textContent = text || ""; n.className = "status" + (text && !ok ? " error" : ""); }
  function curBank() { return state.banks.filter(function (b) { return b.id === state.bank; })[0] || null; }

  /* ---------- 题库 ---------- */
  function loadBanks(select) {
    return api("GET", "/api/admin/bank/banks").then(function (d) {
      state.banks = d.banks; state.defaults = d.defaultTags || {};
      if (select) state.bank = select;
      else if (!state.bank) { try { state.bank = Number(localStorage.getItem("bankSel")) || null; } catch (e) { /* 忽略 */ } }
      if (!curBank()) state.bank = state.banks.length ? state.banks[0].id : null;
      try { if (state.bank) localStorage.setItem("bankSel", String(state.bank)); } catch (e) { /* 忽略 */ }
      var sel = $("bank-select");
      clear(sel);
      if (!state.banks.length) { var o = el("option", "", "还没有题库，请先新建"); o.value = ""; sel.appendChild(o); }
      state.banks.forEach(function (b) { var o = el("option", "", b.name + (b.subject ? "（" + b.subject + "）" : "")); o.value = String(b.id); sel.appendChild(o); });
      if (state.bank) sel.value = String(state.bank);
      sel.disabled = !state.banks.length;
      $("edit-bank-btn").disabled = $("del-bank-btn").disabled = !state.bank;
      drawSummary();
      fillTagFilter();
    });
  }
  function drawSummary() {
    var b = curBank();
    $("bank-summary").className = "status";
    if (!b) { $("bank-summary").textContent = "先新建一个题库（例如 ap-bio），再导入题目。"; return; }
    var c = b.counts;
    $("bank-summary").textContent = "共 " + c.total + " 道题（已分析 " + c.done + "，处理中 " + c.open + "，失败 " + c.error + "，启用 " + c.enabled + "）；知识点 " + b.tags.length + " 个；学生答题记录 " + b.attempts + " 条。";
  }
  function fillTagFilter() {
    var sel = $("f-tag"), cur = sel.value;
    clear(sel);
    var all = el("option", "", "全部"); all.value = ""; sel.appendChild(all);
    (curBank() ? curBank().tags : []).forEach(function (t) { var o = el("option", "", t); o.value = t; sel.appendChild(o); });
    sel.value = cur;
  }

  $("bank-select").addEventListener("change", function () { state.bank = Number($("bank-select").value) || null; $("edit-bank-btn").disabled = $("del-bank-btn").disabled = !state.bank; drawSummary(); fillTagFilter(); refreshAll(); });

  var bankMode = "new";
  function openBank(mode) {
    bankMode = mode;
    var b = mode === "edit" ? curBank() : null;
    $("bank-dialog-title").textContent = mode === "edit" ? "名称和知识点词表" : "新建题库";
    $("b-name").value = b ? b.name : "";
    $("b-subject").value = b ? b.subject : "";
    $("b-tags").value = b ? b.tags.join("\n") : "";
    setMsg("b-msg", "");
    $("bank-dialog").showModal();
    $("b-name").focus();
  }
  $("new-bank-btn").addEventListener("click", function () { openBank("new"); });
  $("edit-bank-btn").addEventListener("click", function () { openBank("edit"); });
  // 删除：先不带 force 试；有使用记录时服务器返回说明，你确认后再带 force 删除
  function deleteWithForce(path, what, done) {
    return api("DELETE", path).then(done, function (e) {
      if (e.code !== "HAS_USE") throw e;
      askConfirm(e.message, "仍然删除", function () { return api("DELETE", path + "?force=1").then(done); });
    });
  }
  $("del-bank-btn").addEventListener("click", function () {
    var b = curBank(); if (!b) return;
    askConfirm("删除题库“" + b.name + "”及其中全部 " + (b.counts ? b.counts.total : "") + " 道题？删除后不能恢复。", "删除", function () {
      return deleteWithForce("/api/admin/bank/banks/" + b.id, "题库", function () { state.bank = null; try { localStorage.removeItem("bankSel"); } catch (e) { /* 忽略 */ } return loadBanks().then(function () { refreshAll(); setMsg("q-summary", "已删除题库“" + b.name + "”。", true); }); });
    });
  });
  $("b-cancel").addEventListener("click", function () { $("bank-dialog").close(); });
  $("b-default").addEventListener("click", function () {
    var tags = state.defaults["AP Biology"] || [];
    $("b-tags").value = tags.join("\n");
    if (!$("b-subject").value.trim()) $("b-subject").value = "AP Biology";
  });
  $("bank-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var body = { name: $("b-name").value, subject: $("b-subject").value, tags: $("b-tags").value.split("\n") };
    $("b-save").disabled = true;
    var req = bankMode === "edit" ? api("PATCH", "/api/admin/bank/banks/" + state.bank, body) : api("POST", "/api/admin/bank/banks", body);
    req.then(function (d) { $("bank-dialog").close(); return loadBanks(d.bank.id).then(refreshAll); })
      .catch(function (err) { setMsg("b-msg", err.message); })
      .then(function () { $("b-save").disabled = false; });
  });

  /* ---------- 标签页 ---------- */
  function showTab(t) {
    state.tab = t;
    ["questions", "import", "chat", "merge", "exp", "lab", "analysis", "log"].forEach(function (k) { $("tab-" + k).hidden = k !== t; });
    Array.prototype.forEach.call($("main-tabs").querySelectorAll(".tab"), function (b) { b.setAttribute("aria-pressed", b.getAttribute("data-tab") === t ? "true" : "false"); });
    refreshAll();
  }
  $("main-tabs").addEventListener("click", function (e) { var b = e.target.closest(".tab"); if (b) showTab(b.getAttribute("data-tab")); });

  /* ---------- 导入 ---------- */
  $("zip-file").addEventListener("change", function () {
    var f = $("zip-file").files[0];
    $("zip-name").textContent = f ? f.name + "（" + Math.round(f.size / 1048576 * 10) / 10 + " MB）" : "";
    $("zip-btn").disabled = !f || !state.bank;
  });
  $("zip-btn").addEventListener("click", function () {
    var f = $("zip-file").files[0];
    if (!f || !state.bank) return;
    $("zip-btn").disabled = true;
    setMsg("zip-msg", "正在上传，请不要关闭页面…", true);
    api("POST", "/api/admin/bank/banks/" + state.bank + "/import", undefined, { file: f, type: "application/zip", name: f.name })
      .then(function () { setMsg("zip-msg", "上传完成，AI 开始处理。可以离开本页，处理会在服务器上继续。", true); $("zip-file").value = ""; $("zip-name").textContent = ""; pollJob(); })
      .catch(function (e) { setMsg("zip-msg", e.message); $("zip-btn").disabled = false; });
  });
  $("single-file").addEventListener("change", function () {
    var f = $("single-file").files[0];
    if (!f || !state.bank) return;
    setMsg("single-msg", "正在上传…", true);
    api("POST", "/api/admin/bank/banks/" + state.bank + "/questions", undefined, { file: f, type: "application/pdf", name: f.name })
      .then(function () { setMsg("single-msg", "已添加，AI 正在分析。", true); $("single-file").value = ""; refreshAll(); startPolling(); })
      .catch(function (e) { setMsg("single-msg", e.message); });
  });

  function drawJob(j) {
    var box = $("job-box");
    if (!j) { box.hidden = true; return; }
    box.hidden = false;
    clear(box);
    var c = j.counts;
    box.appendChild(el("p", "job-title", "最近一次导入：" + j.sourceName + " —— " + JOB[j.status]));
    var line = "文件 " + j.totalFiles + " 个";
    if (c.questions) line += "；识别出 " + c.questions + " 道题（已分析 " + c.done + "，等待 " + (c.pending + c.analyzing) + "，失败 " + c.error + "）";
    box.appendChild(el("p", "", line));
    if (j.message) box.appendChild(el("p", j.status === "error" ? "status error" : "", j.message));
    if (c.questions && j.status === "analyzing") {
      var bar = el("progress"); bar.max = c.questions; bar.value = c.done + c.error; bar.setAttribute("aria-label", "分析进度");
      box.appendChild(bar);
    }
    if (j.unmatched && j.unmatched.length) {
      var d = el("details", "unmatched");
      d.appendChild(el("summary", "", "有 " + j.unmatched.length + " 个文件没有被用上（不是单题或找不到对应的题）"));
      var ul = el("ul");
      j.unmatched.forEach(function (n) { ul.appendChild(el("li", "", n)); });
      d.appendChild(ul);
      box.appendChild(d);
    }
  }
  function pollJob() {
    $("diag-link").hidden = $("diag-note").hidden = $("pkg-link").hidden = $("pkg-list-link").hidden = !state.bank;
    if (state.bank) {
      $("diag-link").href = "/api/admin/bank/banks/" + state.bank + "/diagnostics";
      $("pkg-link").href = "/api/admin/bank/banks/" + state.bank + "/package";
      $("pkg-list-link").href = "/api/admin/bank/banks/" + state.bank + "/package?pdf=0";
    }
    if (!state.bank) { drawJob(null); return Promise.resolve(null); }
    return api("GET", "/api/admin/bank/banks/" + state.bank + "/job").then(function (d) {
      drawJob(d.job);
      var active = d.job && ["queued", "extracting", "organizing", "analyzing"].indexOf(d.job.status) >= 0;
      $("zip-btn").disabled = active || !$("zip-file").files[0];
      if (active) startPolling();
      return d.job;
    }).catch(function () { return null; });
  }
  function startPolling() {
    if (state.timer) return;
    state.timer = setInterval(function () {
      var b = state.bank;
      Promise.all([pollJob(), loadBanks(b)]).then(function (r) {
        var openQs = curBank() && curBank().counts.open > 0;
        var jobActive = r[0] && ["queued", "extracting", "organizing", "analyzing"].indexOf(r[0].status) >= 0;
        if (state.tab === "questions" || state.tab === "import") loadQuestions(true);
        if (!openQs && !jobActive) { clearInterval(state.timer); state.timer = null; }
      });
    }, 3000);
  }

  /* ---------- 题目列表 ---------- */
  function qquery() {
    var p = new URLSearchParams();
    [["year", "f-year"], ["type", "f-type"], ["tag", "f-tag"], ["status", "f-status"], ["q", "f-q"]].forEach(function (x) { var v = $(x[1]).value.trim(); if (v) p.set(x[0], v); });
    return p;
  }
  function loadQuestions(reset) {
    if (!state.bank) { state.questions = []; state.total = 0; drawQuestions(); return Promise.resolve(); }
    var p = qquery();
    p.set("limit", String(reset ? Math.max(PAGE, state.questions.length) : PAGE));
    p.set("offset", reset ? "0" : String(state.questions.length));
    return api("GET", "/api/admin/bank/banks/" + state.bank + "/questions?" + p.toString()).then(function (d) {
      state.total = d.total;
      state.questions = reset ? d.questions : state.questions.concat(d.questions);
      var ys = $("f-year"), cur = ys.value;
      clear(ys); var a = el("option", "", "全部"); a.value = ""; ys.appendChild(a);
      d.years.forEach(function (y) { var o = el("option", "", String(y)); o.value = String(y); ys.appendChild(o); });
      ys.value = cur;
      drawQuestions();
    }).catch(function (e) { setMsg("q-summary", e.message); });
  }
  function typeName(t) { return t === "mcq" ? "选择题" : "FRQ"; }
  function qcard(q) {
    var li = el("li", "q-card" + (q.enabled ? "" : " is-off"));
    li.setAttribute("data-id", String(q.id));
    var head = el("div", "q-head");
    var pick = el("input", "q-pick"); pick.type = "checkbox"; pick.checked = state.sel.has(q.id); pick.setAttribute("aria-label", "选择 #" + q.id + " 用于合并");
    pick.addEventListener("change", function () { if (pick.checked) state.sel.add(q.id); else state.sel.delete(q.id); syncMerge(); });
    head.appendChild(pick);
    head.appendChild(el("span", "q-id", "#" + q.id));
    head.appendChild(el("span", "q-main", (q.year || "年度未知") + " · " + (q.number ? "第 " + q.number + " 题" : "题号未知") + " · " + typeName(q.type)));
    if (q.partCount > 1) head.appendChild(el("span", "chip group", "题组 · " + q.partCount + " 个小问"));
    if (q.type === "mcq") head.appendChild(el("span", "q-ans", q.answers.some(function (a) { return a; }) ? "答案 " + q.answers.map(function (a) { return a || "?"; }).join(" ") : "答案未知"));
    if (q.type === "frq" && q.maxScore) head.appendChild(el("span", "q-ans", "满分 " + q.maxScore));
    if (q.estMinutes) head.appendChild(el("span", "q-ans", "约 " + q.estMinutes + " 分钟" + (q.estSource === "rule" ? "（规则估算）" : "")));
    if (!q.enabled) head.appendChild(el("span", "chip off", "已停用"));
    if (STATUS[q.status]) head.appendChild(el("span", "chip " + (q.status === "error" ? "bad" : "busy"), STATUS[q.status]));
    li.appendChild(head);
    var tags = el("div", "q-tags");
    if (q.tags.length) q.tags.forEach(function (t) { tags.appendChild(el("span", "tag", t)); });
    else if (q.status === "done") tags.appendChild(el("span", "muted", "（没有知识点）"));
    li.appendChild(tags);
    if (q.error) li.appendChild(el("p", "status error", q.error));
    var flags = q.flags.filter(function (f) { return FLAGS[f]; });
    if (flags.length) { var fl = el("div", "q-flags"); flags.forEach(function (f) { fl.appendChild(el("span", "chip warn", FLAGS[f])); }); li.appendChild(fl); }
    li.appendChild(el("p", "q-src", q.sourceName));
    var act = el("div", "q-actions");
    var a1 = el("a", "btn small", "看题目 PDF"); a1.href = "/api/admin/bank/files/" + q.questionFileId; a1.target = "_blank"; a1.rel = "noopener noreferrer"; act.appendChild(a1);
    q.extraQuestionFileIds.forEach(function (fid, i) { var a3 = el("a", "btn small", "看题目 PDF " + (i + 2)); a3.href = "/api/admin/bank/files/" + fid; a3.target = "_blank"; a3.rel = "noopener noreferrer"; act.appendChild(a3); });
    if (q.rubricFileId) { var a2 = el("a", "btn small", q.type === "mcq" ? "看答案 PDF" : "看评分标准"); a2.href = "/api/admin/bank/files/" + q.rubricFileId; a2.target = "_blank"; a2.rel = "noopener noreferrer"; act.appendChild(a2); }
    q.extraRubricFileIds.forEach(function (fid, i) { var a4 = el("a", "btn small", (q.type === "mcq" ? "看答案 PDF " : "看评分标准 ") + (i + (q.rubricFileId ? 2 : 1))); a4.href = "/api/admin/bank/files/" + fid; a4.target = "_blank"; a4.rel = "noopener noreferrer"; act.appendChild(a4); });
    var ed = el("button", "btn small", "编辑"); ed.type = "button"; ed.setAttribute("aria-label", "编辑 #" + q.id); ed.addEventListener("click", function () { openQuestion(q); }); act.appendChild(ed);
    if (q.status === "done" || q.status === "error") {
      var re = el("button", "btn small", "重新分析"); re.type = "button"; re.setAttribute("aria-label", "重新分析 #" + q.id);
      re.addEventListener("click", function () { askConfirm("重新分析 #" + q.id + "？AI 会重新识别年度、题号、类型、知识点和答案，你手工改过的内容会被覆盖。", "重新分析", function () { return api("POST", "/api/admin/bank/questions/" + q.id + "/reanalyze").then(function () { loadQuestions(true); startPolling(); }); }); });
      act.appendChild(re);
    }
    var del = el("button", "btn danger small", "删除"); del.type = "button"; del.setAttribute("aria-label", "删除 #" + q.id);
    del.addEventListener("click", function () { askConfirm("删除题目 #" + q.id + "？删除后不能恢复。", "删除", function () { return deleteWithForce("/api/admin/bank/questions/" + q.id, "题目", function () { loadBanks(state.bank).then(function () { loadQuestions(true); }); }); }); });
    act.appendChild(del);
    li.appendChild(act);
    return li;
  }
  function syncMerge() {
    var n = state.sel.size;
    $("q-merge").disabled = n < 2;
    $("q-merge").textContent = n >= 2 ? "合并选中的 " + n + " 道题为一题" : "合并选中的题为一题";
  }
  $("q-merge").addEventListener("click", function () {
    var ids = state.questions.map(function (q) { return q.id; }).filter(function (id) { return state.sel.has(id); });
    if (ids.length < 2) return;
    askConfirm("把 " + ids.map(function (i) { return "#" + i; }).join("、") + " 合并成一道题？排在最前面的 #" + ids[0] + " 会保留，其余的会并进去（PDF、小问和答案按顺序接起来），不能撤销。", "合并", function () {
      return api("POST", "/api/admin/bank/banks/" + state.bank + "/merge", { ids: ids }).then(function () { state.sel.clear(); syncMerge(); loadBanks(state.bank).then(function () { loadQuestions(true); }); });
    });
  });
  function drawQuestions() {
    var ul = $("q-list"); clear(ul);
    state.questions.forEach(function (q) { ul.appendChild(qcard(q)); });
    $("q-more").hidden = state.questions.length >= state.total;
    syncMerge();
    setMsg("q-summary", !state.bank ? "" : state.total ? "共 " + state.total + " 道题，已显示 " + state.questions.length + " 道。" : "没有符合条件的题目。去“导入”标签页上传 zip 吧。", true);
  }
  $("q-more").addEventListener("click", function () { loadQuestions(false); });
  var qt = null;
  function onQFilter() { clearTimeout(qt); qt = setTimeout(function () { loadQuestions(true); }, 250); }
  ["f-year", "f-type", "f-tag", "f-status"].forEach(function (id) { $(id).addEventListener("change", onQFilter); });
  $("redetect-btn").addEventListener("click", function () {
    if (!state.bank) return;
    var m = $("redetect-msg"); m.textContent = "检测中…"; $("redetect-btn").disabled = true;
    api("POST", "/api/admin/bank/banks/" + state.bank + "/redetect-parts").then(function (r) {
      m.textContent = "检查了 " + r.checked + " 道选择题，改了 " + r.changed.length + " 道" + (r.changed.length ? "：" + r.changed.map(function (c) { return "#" + c.id + "（" + (c.year || "?") + " 第 " + (c.number || "?") + " 题 → " + c.parts + " 个小问）"; }).join("、") + "。请到这些题里核对答案。" : "。");
      loadQuestions(true); loadBanks(state.bank);
    }).catch(function (e) { m.textContent = e.message; }).then(function () { $("redetect-btn").disabled = false; });
  });
  $("f-q").addEventListener("input", onQFilter);
  $("qfilters").addEventListener("submit", function (e) { e.preventDefault(); });

  /* ---------- 编辑题目 ---------- */
  function openQuestion(q) {
    state.editing = q;
    $("q-dialog-title").textContent = "编辑题目 #" + q.id;
    $("e-year").value = q.year || "";
    $("e-number").value = q.number;
    $("e-type").value = q.type;
    $("e-answer").value = q.partCount > 1 ? "" : (q.answerKey || "");
    $("e-parts").value = String(q.partCount || 1);
    state.answers = q.answers.slice();
    drawAnswers();
    $("e-max").value = q.maxScore || "";
    $("e-est").value = q.estMinutes || "";
    $("e-enabled").checked = q.enabled;
    $("e-files").textContent = "来源文件：" + q.sourceName + (q.answerSource === "ai" ? "。答案是 AI 判断的，请对照 PDF 确认。" : "");
    $("e-tag-filter").value = "";
    var vocab = curBank() ? curBank().tags : [];
    var box = $("e-tags"); clear(box);
    vocab.forEach(function (t, i) {
      var lab = el("label", "tag-opt");
      var cb = el("input"); cb.type = "checkbox"; cb.value = t; cb.checked = q.tags.indexOf(t) >= 0; cb.id = "e-tag-" + i;
      lab.appendChild(cb); lab.appendChild(document.createTextNode(" " + t));
      box.appendChild(lab);
    });
    syncType();
    setMsg("e-msg", "");
    $("q-dialog").showModal();
  }
  function curParts() { var v = $("e-parts").value.trim(); return /^\d{1,2}$/.test(v) && Number(v) >= 1 && Number(v) <= 30 ? Number(v) : 1; }
  function drawAnswers() {
    var n = curParts(), box = $("e-answers"); clear(box);
    var cur = (state.answers || []).slice(0, n); while (cur.length < n) cur.push("");
    state.answers = cur;
    cur.forEach(function (a, i) {
      var w = el("label", "part-ans"); w.appendChild(el("span", "", (i + 1) + "."));
      var s = el("select"); s.setAttribute("aria-label", "第 " + (i + 1) + " 小问的答案");
      ["", "A", "B", "C", "D", "E"].forEach(function (c) { var o = el("option", "", c || "?"); o.value = c; s.appendChild(o); });
      s.value = a; s.addEventListener("change", function () { state.answers[i] = s.value; });
      w.appendChild(s); box.appendChild(w);
    });
    syncType();
  }
  function syncType() {
    var m = $("e-type").value === "mcq", g = curParts() > 1;
    $("e-answer-box").hidden = !m || g; $("e-answers-box").hidden = !m || !g; $("e-max-box").hidden = m;
  }
  $("e-parts").addEventListener("input", drawAnswers);
  $("e-type").addEventListener("change", syncType);
  $("e-tag-filter").addEventListener("input", function () {
    var k = $("e-tag-filter").value.trim().toLowerCase();
    Array.prototype.forEach.call($("e-tags").children, function (lab) { lab.hidden = !!k && lab.textContent.toLowerCase().indexOf(k) < 0; });
  });
  $("e-cancel").addEventListener("click", function () { $("q-dialog").close(); });
  $("q-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var q = state.editing; if (!q) return;
    var year = $("e-year").value.trim(), max = $("e-max").value.trim();
    if (year && !/^\d{4}$/.test(year)) return setMsg("e-msg", "年度请填 4 位数字，或留空。");
    if (max && !/^\d{1,3}$/.test(max)) return setMsg("e-msg", "满分请填整数，或留空。");
    var est = $("e-est").value.trim();
    if (est && (!/^\d{1,2}$/.test(est) || Number(est) < 1 || Number(est) > 60)) return setMsg("e-msg", "预计用时请填 1–60 的整数（分钟），或留空。");
    var tags = Array.prototype.filter.call($("e-tags").querySelectorAll("input"), function (c) { return c.checked; }).map(function (c) { return c.value; });
    var type = $("e-type").value;
    var body = { year: year ? Number(year) : null, number: $("e-number").value, type: type, tags: tags, enabled: $("e-enabled").checked };
    if (est && Number(est) !== q.estMinutes) body.estMinutes = Number(est);
    var rawParts = $("e-parts").value.trim();
    if (rawParts && !/^\d{1,2}$/.test(rawParts)) return setMsg("e-msg", "小问数量请填 1–30 的整数。");
    var parts = curParts();
    if (parts !== q.partCount || parts > 1) body.partCount = parts;   // 保存时小问数量大于 1，视为管理员已核对
    if (type === "mcq") { if (parts > 1) body.answers = state.answers.slice(0, parts); else body.answerKey = $("e-answer").value; }
    else body.maxScore = max ? Number(max) : null;
    $("e-save").disabled = true;
    api("PATCH", "/api/admin/bank/questions/" + q.id, body).then(function () { $("q-dialog").close(); loadQuestions(true); loadBanks(state.bank); })
      .catch(function (err) { setMsg("e-msg", err.message); })
      .then(function () { $("e-save").disabled = false; });
  });
  $("e-rubric").addEventListener("change", function () {
    var f = $("e-rubric").files[0], q = state.editing; if (!f || !q) return;
    setMsg("e-msg", "正在上传…", true);
    api("POST", "/api/admin/bank/questions/" + q.id + "/rubric", undefined, { file: f, type: "application/pdf", name: f.name })
      .then(function () { setMsg("e-msg", "评分标准已更新。", true); $("e-rubric").value = ""; loadQuestions(true); })
      .catch(function (err) { setMsg("e-msg", err.message); });
  });

  /* ---------- 确认框 ---------- */
  function askConfirm(msg, okText, fn) {
    $("confirm-message").textContent = msg; $("confirm-ok").textContent = okText; state.confirmFn = fn;
    $("confirm-dialog").showModal();
  }
  $("confirm-cancel").addEventListener("click", function () { $("confirm-dialog").close(); });
  $("confirm-ok").addEventListener("click", function () {
    var fn = state.confirmFn; $("confirm-dialog").close();
    if (fn) fn().catch(function (e) { setMsg("q-summary", e.message); });
  });

  /* ---------- 使用记录 ---------- */
  function lquery() {
    var p = new URLSearchParams();
    if (state.bank) p.set("bank", String(state.bank));
    [["student", "l-student"], ["question", "l-question"], ["from", "l-from"], ["to", "l-to"]].forEach(function (x) { var v = $(x[1]).value.trim(); if (v) p.set(x[0], v); });
    return p;
  }
  function fmtTime(iso) { try { return new Intl.DateTimeFormat("zh-CN", { timeZone: state.tz || undefined, dateStyle: "medium", timeStyle: "short" }).format(new Date(iso)); } catch (e) { return iso; } }
  function fmtSec(s) { return s >= 60 ? Math.floor(s / 60) + " 分 " + (s % 60) + " 秒" : s + " 秒"; }
  function loadLog(reset) {
    var p = lquery();
    p.set("limit", String(PAGE)); p.set("offset", reset ? "0" : String(state.logs.length));
    return api("GET", "/api/admin/bank/log?" + p.toString()).then(function (d) {
      state.tz = d.timezone; state.logTotal = d.total;
      state.logs = reset ? d.log : state.logs.concat(d.log);
      var sel = $("l-student"), cur = sel.value; clear(sel);
      var a = el("option", "", "全部"); a.value = ""; sel.appendChild(a);
      d.students.forEach(function (s) { var o = el("option", "", s); o.value = s; sel.appendChild(o); });
      sel.value = cur;
      var body = $("l-body"); clear(body);
      state.logs.forEach(function (r) {
        var tr = el("tr");
        tr.appendChild(el("td", "", fmtTime(r.answeredAt)));
        tr.appendChild(el("td", "", r.student));
        tr.appendChild(el("td", "", r.questionId ? "#" + r.questionId : "（已删除）"));
        tr.appendChild(el("td", "", (r.year || "—") + " / " + (r.number || "—")));
        tr.appendChild(el("td", "", r.type ? typeName(r.type) : ""));
        tr.appendChild(el("td", "", r.source === "practice" ? "每日练习" : "测试"));
        tr.appendChild(el("td", "", r.score === null ? "—" : r.score + (r.maxScore ? " / " + r.maxScore : "")));
        tr.appendChild(el("td", "", fmtSec(r.seconds)));
        body.appendChild(tr);
      });
      $("l-more").hidden = state.logs.length >= state.logTotal;
      setMsg("l-summary", state.logTotal ? "共 " + state.logTotal + " 条，已显示 " + state.logs.length + " 条。" : "还没有答题记录。", true);
    }).catch(function (e) { setMsg("l-summary", e.message); });
  }
  var lt = null;
  function onLFilter() { clearTimeout(lt); lt = setTimeout(function () { loadLog(true); }, 250); }
  ["l-student", "l-from", "l-to"].forEach(function (id) { $(id).addEventListener("change", onLFilter); });
  $("l-question").addEventListener("input", onLFilter);
  $("lfilters").addEventListener("submit", function (e) { e.preventDefault(); });
  $("l-more").addEventListener("click", function () { loadLog(false); });
  $("l-export").addEventListener("click", function () {
    var from = $("l-from").value, to = $("l-to").value;
    if (from && to && from > to) { setMsg("l-summary", "开始日期不能晚于结束日期。"); return; }
    window.location.href = "/api/admin/bank/log/export?" + lquery().toString();
  });

  /* ---------- 知识点分析 ---------- */
  function table(cols, rows) {
    var t = el("table", "log-table"), th = el("thead"), tr = el("tr");
    cols.forEach(function (c) { var h = el("th", "", c); h.scope = "col"; tr.appendChild(h); });
    th.appendChild(tr); t.appendChild(th);
    var tb = el("tbody");
    rows.forEach(function (r) { var row = el("tr"); r.forEach(function (c) { if (c && c.nodeType) { var td = el("td"); td.appendChild(c); row.appendChild(td); } else row.appendChild(el("td", "", String(c))); }); tb.appendChild(row); });
    t.appendChild(tb);
    var w = el("div", "table-wrap"); w.appendChild(t); return w;
  }
  function tagLink(tag) {
    var b = el("button", "link-btn", tag); b.type = "button";
    b.addEventListener("click", function () { $("f-tag").value = tag; showTab("questions"); });
    return b;
  }
  function section(title, node) { var s = el("section", "an-sec"); s.appendChild(el("h3", "sub", title)); s.appendChild(node); return s; }
  function loadAnalysis() {
    var body = $("an-body"); clear(body);
    $("an-export").hidden = !state.bank;
    if (!state.bank) { setMsg("an-msg", "请先选择或新建一个题库。"); return Promise.resolve(); }
    $("an-export").href = "/api/admin/bank/banks/" + state.bank + "/analysis/export";
    setMsg("an-msg", "正在统计…", true);
    return api("GET", "/api/admin/bank/banks/" + state.bank + "/analysis").then(function (d) {
      var a = d.analysis, t = a.totals, c = a.check;
      setMsg("an-msg", "");
      var cards = el("ul", "an-cards");
      [["参与统计的题", t.counted + " / " + t.all], ["选择题 / FRQ", t.mcq + " / " + t.frq], ["题组（小问共）", t.groups + "（" + t.parts + "）"], ["平均每题知识点", String(t.avgTags)],
        ["词表覆盖", a.coveredTags + " / " + a.bank.vocab], ["没有题的知识点", String(a.uncovered.length)]].forEach(function (x) {
        var li = el("li", "an-card"); li.appendChild(el("span", "an-num", x[1])); li.appendChild(el("span", "an-lab", x[0])); cards.appendChild(li);
      });
      body.appendChild(cards);
      var warns = [["没有知识点", c.noTags], ["答案是 AI 判断的", c.answerByAi], ["缺答案", c.noAnswer], ["题组待核对", c.groupCheck], ["没有评分标准", c.noRubric], ["缺满分", c.noMax], ["分析失败", c.error], ["分析中", c.pending], ["已停用", c.disabled]].filter(function (x) { return x[1]; });
      if (warns.length) { var w = el("div", "q-flags"); warns.forEach(function (x) { w.appendChild(el("span", "chip warn", x[0] + " " + x[1])); }); body.appendChild(section("待核对", w)); }
      if (!t.counted) { body.appendChild(el("p", "muted", "还没有已分析完成的题，先去“导入”标签上传题目。")); return; }
      body.appendChild(section("按单元", table(["单元", "知识点数", "有题的知识点", "题数", "知识点出现次数", "占比"], a.units.map(function (u) { return [u.name, u.tags, u.covered, u.questions, u.uses, u.share + "%"]; }))));
      body.appendChild(section("出现最多的知识点（前 10）", table(["知识点", "次数", "占比"], a.top.map(function (x) { return [tagLink(x.tag), x.total, x.share + "%"]; }))));
      if (a.topPairs.length) body.appendChild(section("经常一起出现的知识点", table(["知识点组合", "题数"], a.topPairs.map(function (x) { return [x.tags.join("  +  "), x.count]; }))));
      body.appendChild(section("按年度", table(["年度", "题数", "选择题", "FRQ", "涉及知识点数"], a.years.map(function (y) { return [y.year || "年度未知", y.questions, y.mcq, y.frq, y.tags]; }))));
      var ul = el("ul", "an-list");
      a.uncovered.forEach(function (x) { ul.appendChild(el("li", "", x)); });
      body.appendChild(section("没有题的知识点（" + a.uncovered.length + " 个，需要追加题目）", a.uncovered.length ? ul : el("p", "muted", "没有，词表里的知识点都有题。")));
      var det = el("details", "an-det"); det.appendChild(el("summary", "", "每个知识点的题数（" + a.tags.length + " 个）"));
      det.appendChild(table(["知识点", "题数", "选择题", "FRQ", "年度"], a.tags.map(function (x) { return [x.total ? tagLink(x.tag) : x.tag, x.total, x.mcq, x.frq, x.years.join(", ") || "—"]; })));
      body.appendChild(det);
      if (a.suspicious.length) {
        var d2 = el("details", "an-det"); d2.appendChild(el("summary", "", "可能需要核对标签的题（" + a.suspicious.length + " 道）"));
        d2.appendChild(table(["编号", "年度 / 题号", "原因", "知识点"], a.suspicious.slice(0, 100).map(function (q) { return ["#" + q.id, (q.year || "?") + " / " + (q.number || "?"), q.why.join("、"), q.tags.join(" / ") || "—"]; })));
        body.appendChild(d2);
      }
    }).catch(function (e) { setMsg("an-msg", e.message); });
  }

  function refreshAll() {
    if (state.tab === "questions") loadQuestions(true);
    if (state.tab === "import") pollJob();
    if (state.tab === "analysis") loadAnalysis();
    if (state.tab === "log") loadLog(true);
    if (curBank() && curBank().counts.open > 0) startPolling();
  }

  api("GET", "/api/me").then(function (me) { $("whoami").textContent = "当前管理员：" + me.username; }).catch(function () { /* 忽略 */ });
  loadBanks().then(refreshAll).catch(function (e) { setMsg("bank-summary", e.message); });
})();
