/* 给没有“退出登录”按钮的页面（每日一题、答题页、提建议）在顶栏右侧加一个；文字跟随页面语言 */
(function () {
  "use strict";
  var right = document.querySelector(".topbar-right");
  if (!right || document.getElementById("logout-btn")) return;
  var btn = document.createElement("button");
  btn.type = "button";
  btn.id = "logout-btn";
  btn.className = "logout-top";
  function label() { btn.textContent = /^zh/i.test(document.documentElement.lang || "") ? "退出登录" : "Log out"; }
  label();
  new MutationObserver(label).observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
  btn.addEventListener("click", function () {
    btn.disabled = true;
    fetch("/api/logout", { method: "POST", credentials: "same-origin", headers: { "X-Requested-With": "apdemo" } })
      .catch(function () { /* 忽略网络错误，仍然回到登录页 */ })
      .then(function () { window.location.href = "/login"; });
  });
  right.appendChild(btn);
})();
