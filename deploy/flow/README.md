# 在 Linux 上为工作室部署 Google Flow

桥接服务在独立的 Chrome 配置里打开 Google Flow。它通过 [flow-mcp v2.22.0](https://github.com/ByteLandTechnology/flow-mcp/releases/tag/v2.22.0) 操作网页，没有使用 Gemini API 密钥。额度和可用模型以实际登录的 Google 账号在 Flow 中的显示为准。第三方网页自动化会受 Google 登录验证、页面更新、模型和地区限制影响。

## 访问范围

- 仅向同机的 Hakimipara 账号开放 Unix 套接字。能访问套接字的账号可以消耗该 Google 账号的生图额度。仅为可信会话开启聊天生图权限。
- 只接受一条描述、限定的模型和原生分辨率、画幅和最多 3 张 PNG/JPEG/WebP 参考图，单图最多 10 MiB，合计 20 MiB。每次只生成一张图片。聊天端无法提供网页地址、选择器或脚本，不能切换项目或调用视频工具。
- 描述和参考图会提交至实际调用的服务。Flow 专用项目会保存生成记录和上传的素材。请先取得素材使用许可。桥接服务会清理临时参考图和成功读取的本地下载副本。浏览器配置、登录状态、任务库和未取回的图片均保留在隔离账号内，不要上传到 Git 或共享。
- 桥接服务不会自动重试生成。仅当 Flow 明确不可用（`flow_unavailable`，如请求尚未提交或被明确限流）且本次允许兜底时，工作室才会把描述和参考图直接交给 Codex 一次。两次尝试共用约 135 秒和一次工作室限额。审核拒绝、异常活动、需要验证、结果不明时均停止。下载失败或超时时，在项目中查看原始结果，避免重复生成。

## QQ 单次选项

工作室选 Google Flow 时，`qq_codex_generate_image` 支持以下参数。它们只在本次调用生效。

| 参数 | 取值和行为 |
| --- | --- |
| `model` | `auto`、`nb2.1`（默认）、`nb2-lite`（快速草稿）、`nb3`（精细设计） |
| `resolution` | `auto`、`1K`（默认）、`2K`。原生 2K 只支持 NB3。单独请求 2K 会选 NB3 |
| `aspect` | `1:1`、`16:9`、`9:16`、`4:3`、`3:4`。兼容旧的 `shape` |
| `requestMessageId` | 当前指令的消息 ID。QQ 同条消息附图并明确要求改图时，`referenceMessageIds` 可包含该 ID。分开发时，指令和图片各用自己的 ID |
| `fallback` | 允许 Flow 不可用时转交 Codex。明确指定 Flow 模型或分辨率时默认关闭。用户可说「允许兜底」或「不要换模型」 |

例如「用 NB3 2K 画一只翠鸟，4:3」「用 2.1 画一张湖景」「做一张精细海报，模型和分辨率你来选」。机器人可根据任务选型。绑定到当前会话的原始请求优先于机器人填写的参数。指定 2.1 或 Lite 又要求 2K 时，在生成前提示冲突。没有指定时，日常图片默认使用 2.1 和 1K。

也可以直接说「用 Codex 画一张湖景」或用 GPT、GPT-Image 指名。单独指名时只调用 Codex。需要原生 2K 时请用 NB3。说「只用 Flow」或「不用 GPT」时，即使工作室发生故障也不会交给 Codex。

用户可以在同一句话里给出备用方案，例如「先用 NB3 画头像，失败再用 GPT」或「用 GPT 画只猫，不行再用 NB3」。QQ 工具只填首选参数，宿主从本轮消息核对备用顺序。只有确认首选未出图才会调用备用一次。收到明确的生成额度拒绝且没有任何产物时允许兜底。只有 HTTP 429、等待或下载失败、账号异常、审核拒绝、结果不明时一律停止。已经有唯一资源编号但原图缺失或截断时，在时间允许的情况下会按该编号尝试下载一次。

部署这项改动时，同时更新机器人和桥接服务的 `bridge.mjs`。旧桥接服务无法区分生成、等待和下载环节的部分错误。不要在测试时故意耗尽账号额度或重复提交同一图片。

带参数的请求走 `/image/v2`。部署时先升级桥接服务，再升级聊天端。此版本的 flow-mcp 仅对视频应用 resolution 参数，桥接服务会在专用 Chrome 的指定项目页检查图片模型、原生分辨率选项和单张设置。下载后核对文件头中的尺寸和宽高比，返回实际像素。不同画幅的像素数不同，4:3 实测 2K 为 2336 × 1752，1K 为 1152 × 864。不会调用放大功能或本地插值。尺寸不符时保留下载原图，停止重试。

## 安装

以下示例适用于 Debian、systemd、Google Chrome Stable 和 Node 20+（Hakimipara 主服务仍按仓库要求使用 Node 22.13+）。系统中需有 `xvfb xauth openbox x11vnc novnc websockify fonts-noto-cjk dbus-x11 python3 sudo webpack node-ws curl util-linux`。Chrome 位于 `/usr/bin/google-chrome`。选择与你的机器架构匹配的上游二进制，核对发布文件的 SHA-256 后安装。此仓库不分发该二进制或 Chrome。

在仓库根目录执行。示例中的 `hakimipara` 为 Hakimipara 运行账号的专用组，请按实际情况修改 `hakimi-flow.socket` 的 `SocketGroup`。显示器号 `:87` 需未被占用。

```bash
sudo useradd --system --user-group --create-home --home-dir /var/lib/hakimi-flow --shell /usr/sbin/nologin hakimiflow
sudo chmod 700 /var/lib/hakimi-flow
sudo install -d -m755 /opt/hakimi-flow
sudo install -m755 /path/to/verified/flow-mcp /opt/hakimi-flow/flow-mcp
sudo install -m755 deploy/flow/*.sh /opt/hakimi-flow/
sudo install -m644 deploy/flow/*.mjs deploy/flow/desktop* /opt/hakimi-flow/
sudo install -m644 deploy/flow/*.service deploy/flow/*.socket /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now hakimi-screen.service
```

## 首次登录与重新授权

在自己的电脑执行，将 `MY_VM` 换成 SSH 别名。端口只转发到本机。首次登录使用下面的命令。

```bash
ssh -t -o ExitOnForwardFailure=yes -L 127.0.0.1:16087:127.0.0.1:16087 MY_VM "sudo /opt/hakimi-flow/login.sh"
```

登录过期时改用以下命令。脚本先检查服务，正在出图、账号异常或结果待确认时会停止。验证期间工作室的自动请求可用 Codex 兜底。结束或断开 SSH 时脚本会尝试恢复桥接套接字，重新授权只复用原项目。

```bash
ssh -t -o ExitOnForwardFailure=yes -L 127.0.0.1:16087:127.0.0.1:16087 MY_VM "sudo /opt/hakimi-flow/login.sh --renew"
```

保持 SSH 窗口打开。打开终端显示的本机地址，用一次性桌面密码连接，在独立 Chrome 中登录 Google 并进入 Flow。只在 Google 的页面内输入 Google 密码和验证码。脚本会在登录结束后关闭临时桌面，首次创建 **Hakimipara Studio** 项目，在专用账号的 `~/.flow-mcp/hakimi-project` 中记录项目 ID，以后重用。若创建时中断，请先在 Flow 确认是否已存在该项目，再决定是否重新创建。启动时禁用旧网页快照和自动兼容更新。页面版本不受支持时，优先核对上游发布与页面版本，保留兜底，勿跳过检查。

## 登录失效后私聊主人

在 Hakimipara 主服务的环境变量中配置 `HAKIMI_FLOW_SSH_HOST`，填主人电脑上可以直接使用的 SSH 别名。别名只允许字母、数字、点、短横线和下划线，首字符须为字母或数字。该账号须能使用 `sudo -n /opt/hakimi-flow/login.sh --renew`。未配置别名时关闭此功能。别名、QQ 账号和密钥都不需要写进代码。

如使用 systemd 用户服务，可在 `systemctl --user edit agy-hakimipara` 中加入下列内容，替换 `MY_VM` 并重启主服务。移除变量并重启即可关闭提醒。

```ini
[Service]
Environment=HAKIMI_FLOW_SSH_HOST=MY_VM
```

- 仅在工作室选用 Flow、主人 QQ 号码有效且 OneBot 在线时运行。提醒直接私聊配置的 `ownerQQ`，不通过聊天模型，也不发往发起画图的群。只有登录过期才附带 SSH 重登命令。所有提醒都不含口令、验证码或请求内容。
- QQ 连上后及每 30 秒通过本机套接字读取 `POST /session/check`。桥接端复用最近的登录状态，通常每两小时才启动一次只读登录检查。正常生图确认在线会顺延检查。空闲检查不生成或上传图片。生图遇到登录页时尽快复核，即使其他引擎兜底成功也可以收到提醒。
- 连续两次确认登录页面或核实浏览器登录配置已缺失后才提醒。启动失败、网络异常、额度不足、审核拒绝和结果不明不会单独触发提醒。无法判断的检查稍后重试。桥接服务停用或账号处于人工检查状态时不做主动探测。
- 在 `state/flow-login-notice.json` 保存发送记录。相同失效期间只提醒一次，恢复后再次失效会重新提醒。QQ 断线后等重连，明确未发出则延迟重试，发送结果不明时停止重发。此文件只保留在本机。

## 异常活动与人工验证

启用上述私聊提醒并同步更新桥接服务与主程序后，新出现的账号异常或人工验证也会各提醒一次。两类提醒都请本人检查虚拟机原浏览器的官方网页，不会运行续期脚本、清除暂停标记或自动重试。普通审核拒绝、额度不足和结果不明不触发这两类提醒。

这项功能复用原有的 30 秒本地检查。桥接进程仅在新事件发生后的 120 秒内提供事件编号和发生时间，已有暂停和重启前的事件不补发。发送前会在本机 `state/flow-review-notice.json` 登记，QQ 回执未确认也不重复提醒。断线过久可能错过通知，暂停保护仍然有效。

1. `account_flagged` 表示 Flow 报告异常活动或账号限制，`verification_required` 表示网页需要本人检查。两者都会停止图片提交和后台登录探测。后续请求会收到 `review_pending`，本次没有重新提交。单纯的验证码脚本加载失败不会被断定为账号异常。
2. 暂停标记写在专用账号的 `~/.flow-mcp/hakimi-review-hold`。不保存提示词或凭证。重启及等待不会自动解除。升级旧版时旧进程的暂停状态无法从磁盘恢复，如之前出现警告，请保持服务和套接字停用直至人工核查完成。持久化失败时应停止服务并检查磁盘及目录权限。
3. 先暂停账号上的生成，按 [Google Flow 帮助](https://support.google.com/flow/answer/16353333?hl=en)检查 VPN、代理和页面提示。由本人通过官方网页处理验证。不要用登录续期脚本代替检查，不要自动重提未完成的任务。持续异常时可[向 Google 反馈](https://support.google.com/flow/answer/16353335?hl=en)。
4. 以下命令适用于已部署本版本的标准 systemd 单机安装。第一条只读本地标记。只有人工确认可以恢复，且桥和套接字均已停止时，才执行第二条。它只清除本地标记，不修改 Google 账号、不启动服务、不切换聊天引擎、不重放请求。确认成功也不能证明 Google 已允许生成。

```bash
sudo -Hu hakimiflow node /opt/hakimi-flow/review-hold.mjs --status
# 完成人工检查并停服后，管理员才可单独执行下一行
sudo -Hu hakimiflow node /opt/hakimi-flow/review-hold.mjs --acknowledge-reviewed
```

新版 Flow Agent 输入框只在原项目的空编辑器中选择内置 `/image`，并核实图片模式、模型、分辨率和单张选项。遇到其他命令、已有草稿或验证弹窗时停止。经典输入框仍按原有模型设置操作。界面检查通过只表示图片参数已经确认。

## 验收与回退

用 `Flow image trace` 日志中的任务编号串起排队、等待、成图和本地校验。日志只记录固定类别、耗时、规格和数量。任务暂缺或查询超时时，只复查原编号，最多两次。生成完成且只有一个明确资源时，缺失或不完整的下载可按原资源找回一次。审核、风控、结果不明或资源归属不一致时停止，不重新提交。

离线验收后仍需用自然发生的请求核对 Flow 和聊天端的送达记录。对未记录原始失败阶段的旧任务，应保留结果不明的判断。

在运行 Hakimipara 的账号下检查桥接进程。健康检查不会调用 Google，也不能证明登录有效。

```bash
curl --unix-socket /run/hakimi-flow/bridge.sock http://localhost/health
sudo journalctl -u hakimi-flow.service -n 20 --no-pager
sudo /opt/hakimi-flow/login.sh --check
node --test scripts/test-flow-*.mjs
```

桥接使用独立的有头 Chrome 和虚拟显示器。最后一次请求结束约 135 秒后，确认页面已休眠、没有活跃任务或占用后退出 Chrome，保留登录配置。状态无法确定时不强制退出。下次按需冷启动。健康检查的 `browser` 为 `cold` 是正常状态，`verification_needed` 表示结果或账号需检查。`loginRequired` 只反映之前的登录检测，进程刚启动时无法据此判断 Google 登录状态。`--check` 只检查本地依赖与桥接是否允许重登。

只有决定让聊天使用 Flow 时，才在工作室选 **Google Flow 优先，Codex 兜底**。以一次新请求核对实际引擎、下载结果和专用项目历史。桥接日志记录任务 ID、状态、模型、像素和耗时，不记录提示词和登录凭据。需要停用时，在工作室切回 **Codex CLI**，再停止并禁用 `hakimi-flow.socket` 和停止 `hakimi-flow.service`。如无其他依赖，也可停用 `hakimi-screen.service`。

默认路径可用 Hakimipara 服务的环境变量 `HAKIMI_FLOW_SOCKET` 覆盖，仅允许本机绝对路径。变更后需同步修改 systemd 的 `ListenStream`。
