# 新会话启动文件：在服务器上做测试页面 https://focus.locprof.com/chat

> 用法：新开一个 Claude Code 会话，把本文件的内容作为第一条消息（或放进新仓库/目录的 CLAUDE.md）。
> 本文件只描述服务器环境和边界，**页面要做什么功能，请在新会话里另外说明**（这里没有写，也没有猜）。

## 项目规则（沿用）
- 每完成一个步骤就 commit，提交信息用中文说明改了什么，并 push 当前分支；不要创建 PR。
- 不提交密钥、账号密码、`.env`；不引入外部依赖或 CDN，除非明确允许。
- 任务说明没覆盖的决定，选最保守的做法，写进最终报告。
- 部署命令由我（用户）在服务器上执行，你只负责写好文件并给出命令；**你没有服务器的 SSH**。

## 服务器现状（东京，腾讯云轻量，Ubuntu）
- 对外：Caddy 自动 HTTPS → `https://focus.locprof.com/`，全部请求反代到本机 Node 应用 `127.0.0.1:3000`（systemd 服务 `apdemo`，Node 22，`node:sqlite`，无框架）。
- Caddy 结构：`/etc/caddy/Caddyfile` 只有一行 `import /etc/caddy/conf.d/*.caddy`；focus 站点配置是 `/etc/caddy/conf.d/focus.caddy`（来自仓库 `jiaotianshi-AI/APdemoPub` 的 `deploy/focus.caddy`，用 `sudo bash deploy/install-caddy.sh` 安装，脚本会先备份、检查通过才重载）。同一台服务器还有 golf 站点（`golf.caddy`），**不要动**。
- 主应用：代码 `/opt/apdemo`（只读，由 `deploy/update.sh` 同步）；数据 `/var/lib/apdemo`（`apdemo.db`、`uploads/`、`master.key`）；备份 `/var/backups/apdemo`。仓库检出在 `~/APdemoPub`（只是 git 检出，不是运行目录）。
- 主应用已占用的路径：`/login /admin* /supervisor* /apdemo* /writing* /note /pending /change-password /assets/* /data/* /api/*`。**`/chat` 目前没有被占用**，会落到主应用的 404。

## 建议的做法（最保守）
1. `/chat` 做成**独立的小服务**：独立目录（如 `/opt/chat`）、独立 systemd 服务（如 `chat`，独立的低权限用户，只监听 `127.0.0.1:3100`），独立数据目录（如 `/var/lib/chat`）。**不要改主应用的代码、数据库、`master.key`、`apdemo.service`。**
2. 在 `focus.caddy` 的 `focus.locprof.com { ... }` 里、`reverse_proxy 127.0.0.1:3000` **之前**加一段：
   ```
   handle /chat* {
   	reverse_proxy 127.0.0.1:3100
   }
   handle {
   	reverse_proxy 127.0.0.1:3000
   }
   ```
   改这个文件要提交到 `APdemoPub` 的**单独分支**（不要直接改 `feat-question-bank`，那是主应用的开发分支），并告诉我分支名；我确认后在服务器上 `git checkout 该分支 && sudo bash deploy/install-caddy.sh`。
3. 测试页面先**不要接主应用的账号体系**（cookie/会话是主应用的）。需要访问控制时，先用最简单的办法（例如独立的访问口令，写进服务器环境变量文件，不进仓库），并在报告里说明。
4. 需要用 AI 时：服务器上 DeepSeek 等密钥在主应用的数据库里加密保存，**不要去读**；新服务需要密钥时，让我放进它自己的环境变量文件（`/etc/chat.env`，权限 600），你在文档里写清变量名。DeepSeek（deepseek-flash）能读图片 PDF，不要说它是纯文字模型。

## 交付物
- 服务代码 + `deploy/chat.service`（systemd 单元）+ 安装/更新脚本（仿照 `APdemoPub/deploy/update.sh`，幂等）+ 对 `focus.caddy` 的改动 + 回滚办法（停服务、删 Caddy 那段、`install-caddy.sh`）。
- 部署命令以代码块逐条给我；有数据库/数据目录变化时，先给备份命令。
- 测试：Playwright（Chromium）；页面必须能在 iPad 和手机窄屏使用，按钮至少 44px，无障碍检查无严重问题，无内联脚本/样式（CSP 是 `script-src 'self'`）。
- 最终报告（`REPORT.md`）：做了什么、保守决定、没验证的部分。

## 需要你在新会话里告诉我的
- 这个页面要做什么（功能、给谁用、是否要登录、是否要 AI）。
- 用哪个仓库/分支放代码（建议新建一个仓库 `chat`，或在 APdemoPub 的 `chat` 分支下放 `chat/` 目录）。
