# /chat 角色扮演对话：第一版报告

## 做了什么
- 独立服务 `chat`（`127.0.0.1:3100`，用户 `chat`，代码 `/opt/chat`，数据 `/var/lib/chat`），无外部依赖；主应用代码、数据库、密钥、`apdemo.service` 未改。
- 页面：口令页、对话页（选背景/角色/扮演谁，默认上次选择；开场、接话、指定发言、对话记录）、提示语编辑页。
- 示例：背景 1 个（荆州归降，赤壁之战前夜），角色 3 个（曹操、蔡瑁、贾诩）。
- 每个角色单独调用 DeepSeek，只拿到背景、自己的设定、他人的“公开身份”和对话记录。
- `deploy/focus.caddy`：把 `/chat`、`/chat/*` 转给 3100，其余照旧。

## 部署（在服务器上执行）
记下当前分支（最后要切回去）：
```bash
cd ~/APdemoPub && git branch --show-current
```
确认 3100 端口空闲（应无输出）：
```bash
sudo ss -ltnp | grep ':3100 '
```
取代码：
```bash
git fetch origin && git checkout claude/relaxed-clarke-tlzp5r && git pull
```
安装（第一次只装文件并生成 `/etc/chat.env`）：
```bash
sudo bash deploy/install-chat.sh
```
填写 `CHAT_PASSWORD`（至少 8 个字符）和 `DEEPSEEK_API_KEY`：
```bash
sudo nano /etc/chat.env
```
启动：
```bash
sudo bash deploy/install-chat.sh
```
让 `/chat` 对外可访问：
```bash
sudo bash deploy/install-caddy.sh
```
切回原分支（把名字换成第一步记下的）：
```bash
git checkout 原分支名
```
不切回的话，之后运行 `update.sh` 会把本分支里的主应用代码部署上线。

## 备份（以后更新前）
```bash
sudo tar czf /root/chat-data-$(date +%F).tar.gz -C /var/lib chat
```

## 回滚
停服务：
```bash
sudo systemctl disable --now chat
```
切回原分支后重装原来的 Caddy 配置（原分支的 `focus.caddy` 没有 `/chat` 段）：
```bash
cd ~/APdemoPub && git checkout 原分支名 && sudo bash deploy/install-caddy.sh
```
数据留在 `/var/lib/chat`，不会被删除。

## 可选设置（`/etc/chat.env`）
`CHAT_MODEL`（默认 `deepseek-flash`）、`CHAT_MAX_PER_HOUR`（默认 120 次 AI 调用）、`DEEPSEEK_BASE`。改后 `sudo systemctl restart chat`。

## 保守决定
- 只有一个访问口令，全站共用一份“上次选择”和对话记录。登录 30 天，改口令即失效；10 次输错后暂停 15 分钟（全站计）。
- 关闭 DeepSeek 的“思考”模式；每次回复最多 800 tokens；只发送最近 60 条对话。
- 对话开始时保存一份提示语副本，之后改 md 只影响新对话。
- 编辑/删除提示语会在 `/var/lib/chat/history`、`trash` 留旧版本（页面上不能恢复，需到服务器上取）。删除对话记录则直接删除。
- Caddy 用精确匹配 `/chat`、`/chat/*`（启动文件写的 `/chat*` 会连 `/chatxxx` 一起匹配）。
- `/chat` 和主应用同一域名：浏览器会把主应用的登录 cookie 一起发给 chat 服务（它不读取、不记录）。要彻底隔离需改用子域名。
- 未做：旁白、对话导出、Markdown 渲染。

## 验证过
- `npx playwright test -c chat/playwright.config.js`：6 项通过（Chromium，假 DeepSeek；360px 和 820px 视口，axe 无 serious/critical，按钮 ≥ 44px）。
- 本地 Caddy 2.6.2：配置校验通过，分流正确，回复逐段到达。

## 没验证
- 真实 DeepSeek：没有密钥，也连不上其接口。模型名和参数沿用主应用的写法；角色扮演的效果要部署后看。
- 真实 systemd、服务器上的 Caddy 版本、HTTPS。安装脚本只在容器里用假的 `systemctl` 试过前半段。
- iPad / iPhone 真机和 Safari。
