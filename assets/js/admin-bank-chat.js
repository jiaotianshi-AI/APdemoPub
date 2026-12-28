/* 后台：题库“对话导入”。所有文字都用 textContent 显示。 */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined && text !== null) n.textContent = text; return n; }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function api(method, path, body, raw) {
    var opts = { method: method, credentials: "same-origin", headers: { "X-Requested-With": "apdemo" } };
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
  var st = { draft: null, timer: null, busy: false };
  var bankId = function () { return Number($("bank-select").value) || null; };
  function msg(id, text, ok) { var n = $(id); n.textContent = text || ""; n.className = "status" + (text && !ok ? " error" : ""); }
  var SRC = { ai: "AI", program: "按文件名", admin: "你改的", chat: "对话" };

  function loadOpen() {
    var box = $("c-open"); clear(box);
    if (!bankId()) return Promise.resolve();
    return api("GET", "/api/admin/bank/banks/" + bankId() + "/drafts").then(function (d) {
      if (!d.drafts.length) return;
      box.appendChild(el("p", "muted", "没处理完的草稿："));
      d.drafts.forEach(function (x) {
        var b = el("button", "btn small", x.source + "（" + (x.state === "review" ? "待检查" : "识别中") + "）"); b.type = "button";
        b.addEventListener("click", function () { openDraft(x.id); }); box.appendChild(b); box.appendChild(document.createTextNode(" "));
      });
    }).catch(function () { /* 忽略 */ });
  }
  function openDraft(id) {
    return api("GET", "/api/admin/bank/drafts/" + id).then(function (d) { show(d.draft); }, function (e) { msg("c-msg", e.message); });
  }
  function pollDraft() {
    clearTimeout(st.timer);
    if (!st.draft || st.draft.state !== "working") return;
    st.timer = setTimeout(function () { openDraft(st.draft.id); }, 2500);
  }

  function fileLink(name, fileId) {
    var a = el("a", "", name.split("/").pop()); a.href = "/api/admin/bank/files/" + fileId; a.target = "_blank"; a.rel = "noopener noreferrer"; a.title = name; return a;
  }
  function show(d) {
    st.draft = d; $("c-draft").hidden = false;
    var s = $("c-status"); clear(s);
    var stateText = { working: "正在解压并让 AI 识别…", review: "AI 初步识别完成，请检查。", merged: "已合并入库，AI 正在逐题分析（到“题目”标签里看进度）。", error: "处理失败：" + d.message }[d.state] || d.state;
    s.appendChild(el("p", "", d.source + "：" + stateText));
    if (d.message && d.state !== "error") s.appendChild(el("p", "muted", d.message));
    var editable = d.state === "review";
    ["c-merge", "c-discard", "c-send", "c-text"].forEach(function (i) { $(i).disabled = !editable && !(i === "c-discard" && d.state !== "merged"); });
    drawItems(d, editable); drawFree(d, editable); drawLog(d);
    pollDraft();
  }

  function selectOf(options, value, onChange, label) {
    var sel = el("select"); sel.setAttribute("aria-label", label);
    options.forEach(function (o) { var op = el("option", "", o[1]); op.value = o[0]; if (String(o[0]) === String(value)) op.selected = true; sel.appendChild(op); });
    sel.addEventListener("change", function () { onChange(sel.value); }); return sel;
  }
  function patch(itemId, body) {
    return api("PATCH", "/api/admin/bank/drafts/" + st.draft.id + "/items/" + itemId, body).then(function (d) { show(d.draft); msg("c-merge-msg", ""); }, function (e) { msg("c-merge-msg", e.message); openDraft(st.draft.id); });
  }
  function drawItems(d, editable) {
    var tb = $("c-items").querySelector("tbody"); clear(tb);
    if (!d.items.length) { var tr0 = el("tr"); var td0 = el("td", "muted", "还没有识别出题目。可以在下面“还没配上的文件”里手动加，或者在对话里告诉 AI。"); td0.colSpan = 8; tr0.appendChild(td0); tb.appendChild(tr0); }
    var rubricOpts = [["", "（无）"]].concat(d.files.filter(function (f) { return f.role !== "key"; }).map(function (f) { return [f.id, f.name.split("/").pop()]; }));
    d.items.forEach(function (it) {
      var tr = el("tr", it.skip ? "c-skipped" : "");
      var c0 = el("td"); c0.appendChild(fileLink(it.file, it.fileId)); c0.appendChild(el("span", "muted c-src", "　" + (SRC[it.src] || "")));
      tr.appendChild(c0);
      var year = el("input"); year.type = "number"; year.min = "1990"; year.max = "2100"; year.value = it.year || ""; year.disabled = !editable; year.setAttribute("aria-label", "年度 " + it.file);
      year.addEventListener("change", function () { patch(it.id, { year: year.value === "" ? null : Number(year.value) }); });
      var c1 = el("td"); c1.appendChild(year); tr.appendChild(c1);
      var num = el("input"); num.type = "text"; num.maxLength = 20; num.value = it.number || ""; num.disabled = !editable; num.size = 8; num.setAttribute("aria-label", "题号 " + it.file);
      num.addEventListener("change", function () { patch(it.id, { number: num.value }); });
      var c2 = el("td"); c2.appendChild(num); tr.appendChild(c2);
      var c3 = el("td"); var ts = selectOf([["mcq", "选择题"], ["frq", "FRQ"]], it.type, function (v) { patch(it.id, { type: v }); }, "类型 " + it.file); ts.disabled = !editable; c3.appendChild(ts); tr.appendChild(c3);
      tr.appendChild(el("td", "", it.type === "mcq" ? String(it.parts || 1) : "—"));
      var c5 = el("td");
      if (it.rubric) { c5.appendChild(fileLink(it.rubric, it.rubricFileId)); var rm = el("button", "btn small", "去掉"); rm.type = "button"; rm.disabled = !editable; rm.addEventListener("click", function () { patch(it.id, { rubricJobFileId: null }); }); c5.appendChild(document.createTextNode(" ")); c5.appendChild(rm); }
      else { var rs = selectOf(rubricOpts, "", function (v) { if (v) patch(it.id, { rubricJobFileId: Number(v) }); }, "选评分标准 " + it.file); rs.disabled = !editable; c5.appendChild(rs); }
      tr.appendChild(c5);
      var sk = el("input"); sk.type = "checkbox"; sk.checked = it.skip; sk.disabled = !editable; sk.setAttribute("aria-label", "跳过（不导入） " + it.file);
      sk.addEventListener("change", function () { patch(it.id, { skip: sk.checked }); });
      var c6 = el("td"); c6.appendChild(sk); tr.appendChild(c6);
      var c7 = el("td"); var del = el("button", "btn small", "移出"); del.type = "button"; del.disabled = !editable; del.setAttribute("aria-label", "把 " + it.file + " 移出题目清单");
      del.addEventListener("click", function () { api("DELETE", "/api/admin/bank/drafts/" + d.id + "/items/" + it.id).then(function (r) { show(r.draft); }, function (e) { msg("c-merge-msg", e.message); }); });
      c7.appendChild(del); tr.appendChild(c7);
      tb.appendChild(tr);
    });
  }
  function drawFree(d, editable) {
    var ul = $("c-free"); clear(ul);
    if (!d.files.length) { ul.appendChild(el("li", "muted", "没有了，所有文件都已配上。")); return; }
    d.files.forEach(function (f) {
      var li = el("li", "c-free-row");
      li.appendChild(fileLink(f.name, f.fileId)); if (f.role === "key") li.appendChild(el("span", "chip", "答案表"));
      if (f.role !== "key") {
        var y = el("input"); y.type = "number"; y.placeholder = "年度"; y.size = 6; y.disabled = !editable; y.setAttribute("aria-label", "年度 " + f.name);
        var n = el("input"); n.type = "text"; n.placeholder = "题号"; n.size = 8; n.maxLength = 20; n.disabled = !editable; n.setAttribute("aria-label", "题号 " + f.name);
        var t = selectOf([["mcq", "选择题"], ["frq", "FRQ"]], "mcq", function () {}, "类型 " + f.name); t.disabled = !editable;
        var b = el("button", "btn small", "加为题"); b.type = "button"; b.disabled = !editable;
        b.addEventListener("click", function () {
          api("POST", "/api/admin/bank/drafts/" + d.id + "/items", { jobFileId: f.id, year: y.value === "" ? null : Number(y.value), number: n.value, type: t.value }).then(function (r) { show(r.draft); msg("c-merge-msg", ""); }, function (e) { msg("c-merge-msg", e.message); });
        });
        [y, n, t, b].forEach(function (x) { li.appendChild(document.createTextNode(" ")); li.appendChild(x); });
      }
      ul.appendChild(li);
    });
  }
  function drawLog(d) {
    var log = $("c-log"); clear(log);
    if (!d.msgs.length) log.appendChild(el("p", "muted", "还没有对话。"));
    d.msgs.forEach(function (m) { var p = el("p", "c-msg c-" + m.who); p.appendChild(el("strong", "", m.who === "ai" ? "AI：" : "你：")); p.appendChild(document.createTextNode(m.text)); log.appendChild(p); });
    log.scrollTop = log.scrollHeight;
  }

  // 上传
  $("c-zip").addEventListener("change", function () { var f = $("c-zip").files[0]; $("c-zip-name").textContent = f ? f.name + "（" + Math.round(f.size / 1048576 * 10) / 10 + " MB）" : ""; $("c-start").disabled = !f; });
  $("c-start").addEventListener("click", function () {
    var f = $("c-zip").files[0]; if (!f || !bankId()) return;
    $("c-start").disabled = true; msg("c-msg", "上传中…", true);
    api("POST", "/api/admin/bank/banks/" + bankId() + "/drafts", undefined, f).then(function (d) {
      msg("c-msg", "已上传，AI 正在识别…", true); $("c-zip").value = ""; $("c-zip-name").textContent = ""; show(d.draft); loadOpen();
    }, function (e) { msg("c-msg", e.message); $("c-start").disabled = false; });
  });
  // 对话
  $("c-form").addEventListener("submit", function (e) {
    e.preventDefault(); var text = $("c-text").value.trim(); if (!text || !st.draft || st.busy) return;
    st.busy = true; $("c-send").disabled = true; $("c-send-msg").textContent = "AI 正在处理，请稍等…";
    api("POST", "/api/admin/bank/drafts/" + st.draft.id + "/chat", { text: text }).then(function (r) { $("c-text").value = ""; $("c-send-msg").textContent = ""; show(r.draft); },
      function (err) { $("c-send-msg").textContent = err.message; }).then(function () { st.busy = false; $("c-send").disabled = !(st.draft && st.draft.state === "review"); });
  });
  // 合并 / 丢弃
  $("c-merge").addEventListener("click", function () {
    if (!st.draft) return;
    var n = st.draft.items.filter(function (i) { return !i.skip; }).length;
    if (!window.confirm("把 " + n + " 道题合并导入题库？导入后 AI 会逐题分析知识点和答案。")) return;
    $("c-merge").disabled = true;
    api("POST", "/api/admin/bank/drafts/" + st.draft.id + "/merge").then(function (r) { msg("c-merge-msg", "已合并 " + r.merged + " 道题，AI 正在分析，请到“题目”标签查看。", true); openDraft(st.draft.id); loadOpen(); },
      function (e) { msg("c-merge-msg", e.message); $("c-merge").disabled = false; });
  });
  $("c-discard").addEventListener("click", function () {
    if (!st.draft || !window.confirm("丢弃这份草稿？上传的文件和你做的修改都会删除，题库不受影响。")) return;
    api("DELETE", "/api/admin/bank/drafts/" + st.draft.id).then(function () { st.draft = null; $("c-draft").hidden = true; msg("c-merge-msg", ""); loadOpen(); }, function (e) { msg("c-merge-msg", e.message); });
  });

  function enter() { loadOpen(); }
  document.getElementById("main-tabs").addEventListener("click", function (e) { var b = e.target.closest(".tab"); if (b && b.getAttribute("data-tab") === "chat") { st.draft = null; $("c-draft").hidden = true; clearTimeout(st.timer); enter(); } });
  $("bank-select").addEventListener("change", function () { st.draft = null; $("c-draft").hidden = true; clearTimeout(st.timer); if (!$("tab-chat").hidden) enter(); });
})();
