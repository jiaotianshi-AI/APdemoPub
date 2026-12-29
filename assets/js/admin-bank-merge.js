/* 后台：合并题库。所有文字都用 textContent 显示。 */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined && text !== null) n.textContent = text; return n; }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function api(method, path, body) {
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
  var st = { merge: null };
  function msg(text, ok) { var n = $("m-msg"); n.textContent = text || ""; n.className = "status" + (text && !ok ? " error" : ""); }
  var KIND = { same_file: "PDF 文件完全相同", same_text: "文字几乎相同", ai: "AI 判断是同一道题", suspect: "疑似重复（没能确认，默认都保留）" };

  function drawBanks() {
    var box = $("m-banks"); clear(box);
    api("GET", "/api/admin/bank/banks").then(function (d) {
      d.banks.forEach(function (b) {
        var lab = el("label", "m-bank"); var cb = el("input"); cb.type = "checkbox"; cb.value = String(b.id);
        cb.addEventListener("change", update); lab.appendChild(cb); lab.appendChild(document.createTextNode(" " + b.name + "（" + b.counts.total + " 道题）")); box.appendChild(lab);
      });
      if (!d.banks.length) box.appendChild(el("p", "muted", "还没有题库。"));
    }).catch(function (e) { msg(e.message); });
  }
  function picked() { return Array.prototype.map.call($("m-banks").querySelectorAll("input:checked"), function (c) { return Number(c.value); }); }
  function update() { $("m-start").disabled = picked().length < 2 || !$("m-name").value.trim(); }
  $("m-name").addEventListener("input", update);

  function qline(q) { return (q.year || "?") + " 第 " + (q.number || "?") + " 题 · " + (q.type === "mcq" ? "选择题" : "FRQ") + " · " + q.bank; }
  function show(m) {
    st.merge = m; $("m-result").hidden = false;
    var s = $("m-summary"); clear(s);
    if (m.status === "done") {
      var r = m.result || {};
      s.appendChild(el("p", "", "已生成新题库“" + m.name + "”：共 " + r.copied + " 道题，合并掉 " + r.removed + " 道重复题，补全了 " + r.filled + " 处缺的信息。"));
      if (r.skipped) s.appendChild(el("p", "muted", r.skipped + " 道还没分析完或分析失败的题没有合并。"));
      if (r.needAnswer || r.needRubric) s.appendChild(el("p", "", "合并后仍缺答案的选择题 " + r.needAnswer + " 道、缺评分标准的 FRQ " + r.needRubric + " 道，请到新题库的题目列表里按“需要检查”补上。"));
      $("m-apply").disabled = true; $("m-discard").textContent = "关闭";
    } else {
      s.appendChild(el("p", "", "对比了 " + m.stats.questions + " 道题，找到 " + m.groups.filter(function (g) { return g.kind !== "suspect"; }).length + " 组重复、" + m.groups.filter(function (g) { return g.kind === "suspect"; }).length + " 组疑似重复。其余的题都会原样复制到新题库。"));
      if (m.stats.skipped) s.appendChild(el("p", "muted", m.stats.skipped + " 道还没分析完或分析失败的题不参与合并。"));
      if (!m.stats.aiConfigured) s.appendChild(el("p", "muted", "AI 还没配置，同年同题号的疑似重复题没有让 AI 判断，只能你来决定。"));
      $("m-apply").disabled = false; $("m-discard").textContent = "放弃这次合并";
    }
    var box = $("m-groups"); clear(box);
    if (!m.groups.length) box.appendChild(el("p", "muted", "没有发现重复题。"));
    m.groups.forEach(function (g) {
      var f = el("fieldset", "m-group"); f.appendChild(el("legend", "", KIND[g.kind] || g.kind));
      if (g.reason) f.appendChild(el("p", "muted", g.reason));
      var dis = m.status === "done";
      g.members.forEach(function (q) {
        var row = el("div", "m-member");
        var rd = el("input"); rd.type = "radio"; rd.name = "keep" + g.id; rd.checked = q.id === g.keeper; rd.disabled = dis || g.decision !== "merge"; rd.setAttribute("aria-label", "保留这一份：" + qline(q));
        rd.addEventListener("change", function () { patch(g.id, { keeper: q.id }); });
        row.appendChild(rd);
        var a = el("a", "", qline(q)); a.href = "/api/admin/bank/files/" + q.fileId; a.target = "_blank"; a.rel = "noopener noreferrer"; row.appendChild(a);
        row.appendChild(el("span", "muted", "　答案 " + (q.answer || "无") + " · 评分标准 " + (q.hasRubric ? "有" : "无") + " · 知识点 " + q.tags.length + " 个"));
        f.appendChild(row);
      });
      var sel = el("select"); sel.setAttribute("aria-label", "这一组怎么处理"); sel.disabled = dis;
      [["merge", "合并成一道（保留选中的那份，缺的信息从其他份补）"], ["keep_all", "都保留（不是重复）"]].forEach(function (o) { var op = el("option", "", o[1]); op.value = o[0]; op.selected = o[0] === g.decision; sel.appendChild(op); });
      sel.addEventListener("change", function () { patch(g.id, { decision: sel.value }); });
      f.appendChild(sel); box.appendChild(f);
    });
  }
  function patch(gid, body) { api("PATCH", "/api/admin/bank/merges/" + st.merge.id + "/groups/" + gid, body).then(function (d) { show(d.merge); msg(""); }, function (e) { msg(e.message); }); }

  $("m-start").addEventListener("click", function () {
    $("m-start").disabled = true; $("m-wait").textContent = "正在查重（有疑似重复时 AI 要逐对看 PDF，可能要一两分钟）…"; msg("");
    api("POST", "/api/admin/bank/merges", { bankIds: picked(), name: $("m-name").value.trim() }).then(function (d) { show(d.merge); },
      function (e) { msg(e.message); }).then(function () { $("m-wait").textContent = ""; update(); });
  });
  $("m-apply").addEventListener("click", function () {
    if (!st.merge || !window.confirm("按现在的设置生成新题库“" + st.merge.name + "”？原题库不会改动。")) return;
    $("m-apply").disabled = true;
    api("POST", "/api/admin/bank/merges/" + st.merge.id + "/apply").then(function () { return api("GET", "/api/admin/bank/merges/" + st.merge.id); }).then(function (d) { show(d.merge); msg("已生成新题库，在上方题库下拉里选它就能看到。", true); },
      function (e) { msg(e.message); $("m-apply").disabled = false; });
  });
  $("m-discard").addEventListener("click", function () {
    if (!st.merge) return;
    var done = st.merge.status === "done";
    if (!done && !window.confirm("放弃这次合并？不会生成新题库。")) return;
    api("DELETE", "/api/admin/bank/merges/" + st.merge.id).then(function () { st.merge = null; $("m-result").hidden = true; msg(""); }, function (e) { msg(e.message); });
  });
  document.getElementById("main-tabs").addEventListener("click", function (e) { var b = e.target.closest(".tab"); if (b && b.getAttribute("data-tab") === "merge") { drawBanks(); update(); } });
})();
