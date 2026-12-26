# 在 Linux 上为工作室部署 Google Flow

桥接服务在独立的 Chrome 配置里打开 Google Flow。它通过 [flow-mcp v2.22.0](https://github.com/ByteLandTechnology/flow-mcp/releases/tag/v2.22.0) 操作网页，没有使用 Gemini API 密钥。额度和可用模型以实际登录的 Google 账号在 Flow 中的显示为准。第三方网页自动化会受 Google 登录验证、页面更新、模型和地区限制影响。

## 访问范围

- 仅向同机的 Hakimipara 账号开放 Unix 套接字。能访问套接字的账号可以消耗该 Google 账号的生图额度。仅为可信会话开启聊天生图权限。
- 只接受一条描述、画幅和最多 3 张 PNG/JPEG/WebP 参考图，单图最多 10 MiB，合计 20 MiB。只生成图片，固定 Nano Banana 2.1、一次 1 张。不会根据提示词改变模型、批量、项目或调用视频工具。
- 描述和参考图会提交至实际调用的服务。Flow 专用项目会保存生成记录和上传的素材。请先取得素材使用许可。桥接服务会清理临时参考图和成功读取的本地下载副本。浏览器配置、登录状态、任务库和未取回的图片均保留在隔离账号内，不要上传到 Git 或共享。
- 桥接服务不会自动重试生成。只有未提交、明确限额拒绝等情况允许转交 AGY。安全审核拒绝、账号异常、结果不明均停止。出现账号异常时，先人工检查账号，再重启桥接服务。下载失败或超时时，在项目中查看原始结果，避免重复生成。

## 安装

以下示例适用于 Debian、systemd、Google Chrome Stable 和 Node 20+（Hakimipara 主服务仍按仓库要求使用 Node 22.13+）。系统中需有 `xvfb xauth openbox x11vnc novnc websockify fonts-noto-cjk dbus-x11 python3 sudo webpack`。Chrome 位于 `/usr/bin/google-chrome`。选择与你的机器架构匹配的上游二进制，核对发布文件的 SHA-256 后安装。此仓库不分发该二进制或 Chrome。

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

从自己的电脑建立 SSH 端口转发，把 `MY_VM` 换成 SSH 别名。登录期间请保持窗口打开。

```bash
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:16087:127.0.0.1:16087 MY_VM
```

在远端终端运行以下命令。重登前先用下方健康检查确认没有正在处理的任务。服务暂停期间，工作室会沿用 AGY CLI 和 Codex。

```bash
sudo systemctl stop hakimi-flow.socket hakimi-flow.service
sudo /opt/hakimi-flow/login.sh
```

打开终端显示的本机地址，用一次性桌面密码连接，在独立 Chrome 中登录 Google 并进入 Flow。只在 Google 的页面内输入 Google 密码和验证码。脚本会在登录结束后关闭临时桌面，首次创建 **Hakimipara Studio** 项目，在专用账号的 `~/.flow-mcp/hakimi-project` 中记录项目 ID，以后重用。若创建时中断，请先在 Flow 确认是否已存在该项目，再决定是否重新创建。启动时禁用旧网页快照和自动兼容更新。页面版本不受支持时，优先核对上游发布与页面版本，保留兜底，勿跳过检查。

## 验收与回退

在运行 Hakimipara 的账号下检查桥接进程。健康检查不会调用 Google，也不能证明登录有效。

```bash
curl --unix-socket /run/hakimi-flow/bridge.sock http://localhost/health
sudo journalctl -u hakimi-flow.service -n 20 --no-pager
node --test scripts/test-flow-imagegen.mjs scripts/test-flow-service.mjs
```

工作室选 **Google Flow → AGY CLI → Codex** 后保存。以普通风景描述试画一次，核对实际引擎、下载结果和专用项目历史。日志只记录桥接状态、任务 ID 和耗时。无需向 QQ 发图。需要停用时，在工作室切回 **AGY CLI 优先，Codex 兜底**，再停止并禁用 `hakimi-flow.socket` 和停止 `hakimi-flow.service`。如无其他依赖，也可停用 `hakimi-screen.service`。

默认路径可用 Hakimipara 服务的环境变量 `HAKIMI_FLOW_SOCKET` 覆盖，仅允许本机绝对路径。变更后需同步修改 systemd 的 `ListenStream`。
