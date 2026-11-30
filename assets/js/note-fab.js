/* 右下角“提建议 / Feedback”悬浮按钮：各个首页引入这一个脚本即可。
   点击进入 /note（带上当前页面路径，记录“从哪个页面提的”）。管理员页面上的红点 = 还没处理的新意见条数。 */
(function () {
  "use strict";
  if (window.__noteFab) return;
  window.__noteFab = true;

  var link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "/assets/css/note-fab.css";
  document.head.appendChild(link);

  var a = document.createElement("a");
  a.className = "note-fab";
  a.id = "note-fab";

  var NS = "http://www.w3.org/2000/svg";
  var svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "22");
  svg.setAttribute("height", "22");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  var path = document.createElementNS(NS, "path");
  path.setAttribute("d", "M4 5h16v11H9l-5 4z");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "2");
  path.setAttribute("stroke-linejoin", "round");
  svg.appendChild(path);
  a.appendChild(svg);

  var label = document.createElement("span");
  label.className = "note-fab-label";
  a.appendChild(label);
  var dot = document.createElement("span");
  dot.className = "note-fab-dot";
  dot.hidden = true;
  var dotNum = document.createElement("span"); // 红点上的数字（屏幕上看得见）
  dotNum.className = "note-fab-num";
  dotNum.setAttribute("aria-hidden", "true");
  var dotSr = document.createElement("span"); // 读屏软件读的说明
  dotSr.className = "note-fab-sr";
  dot.appendChild(dotNum);
  dot.appendChild(dotSr);
  a.appendChild(dot);

  function isZh() { return /^zh/i.test(document.documentElement.lang || ""); }
  function render() {
    a.href = "/note?from=" + encodeURIComponent(location.pathname) + "&lang=" + (isZh() ? "zh" : "en"); // 带上当前页面的语言
    label.textContent = isZh() ? "提建议" : "Feedback";
    wrap.setAttribute("aria-label", isZh() ? "提建议" : "Feedback");
    dotSr.textContent = isZh() ? " 条新意见" : " new";
  }
  // 放进一个 aside（辅助区域），读屏软件和无障碍检查都把按钮当作页面的一部分
  var wrap = document.createElement("aside");
  wrap.className = "note-fab-wrap";
  wrap.appendChild(a);
  function mount() {
    document.body.appendChild(wrap);
    document.body.classList.add("has-note-fab");
    render();
    document.addEventListener("ap:langchange", render);
    new MutationObserver(render).observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
    fetch("/api/notes/summary", { credentials: "same-origin", headers: { "X-Requested-With": "apdemo" } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (d && d.newCount > 0) { dotNum.textContent = d.newCount > 99 ? "99+" : String(d.newCount); dot.hidden = false; }
      }).catch(function () { /* 红点失败不影响使用 */ });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();
})();
