# Coding Lights

[English](README.md) · **简体中文**

> **AI 有上下文，人也有。** 彻底忘记这些 AI 的存在，直到他们真的需要你。

<p>
  <img src="apps/desktop/src-tauri/icons/128x128@2x.png" alt="Coding Lights 信号灯图标" width="88" align="left">
  AI 智能体可以同时推进十件事，但人依然应该专心做好眼前这一件。Coding Lights 安静停驻在桌面，把多智能体后台协作挡在视线之外；只有当某个工具需要你的输入、审批，或有新回复等待查看时才亮起黄灯，并带你直达对应会话。管好你的项目，也管好你。
</p>

<br clear="left">

**[▶ 看 60 秒宣传片](https://xiaoxiao-builds.github.io/coding-lights/?lang=zh)** · **[在线试玩真实组件](https://xiaoxiao-builds.github.io/coding-lights/demo/?lang=zh)** · **[下载 macOS 安装包](https://github.com/xiaoxiao-builds/coding-lights/releases/latest)**

[![Coding Lights 桌面交互界面预览](docs/assets/preview-desktop-zh.png)](https://xiaoxiao-builds.github.io/coding-lights/demo/?lang=zh)

*点击预览图即可在浏览器直接体验真实桌面组件，也可在本地运行 `./run demo`——无需 Xcode、Rust 或任何 AI 账号。*

## 信号灯何时变化？

| 发生什么 | 桌面信号 |
| --- | --- |
| AI 正在正常运行 | 🟢 保持专注，不被打扰。 |
| 某会话请求输入或审批 | 🟡 保持黄灯，直到你在原工具完成操作。 |
| 某会话产生新回复 | 🟡 保持黄灯，直到本地可靠证据确认你已阅读该回复。 |
| 监测链路降级或断开 | 🔴 诚实告警——绝不用过期绿灯掩盖监测盲区。 |

## 30 秒体验

无需安装环境，直接打开[在线交互演示](https://xiaoxiao-builds.github.io/coding-lights/demo/?lang=zh)即可体验；也可在本地用 Node 24（`.nvmrc`）和 pnpm（`package.json` 中的 `packageManager`）运行：

```sh
pnpm install
./run demo
```

- **浏览器交互演示（`./run demo`）**：直接运行真实的 `SignalTower` 与 `DashboardPanel` 组件，可现场体验 5 个典型场景：AI 正在工作、有 AI 在等你、又有新回复防误消灯、监测出现异常告警与额度已恢复提醒。
- **终端状态演示（`./run demo --cli`）**：在命令行运行确定性状态机模拟。
- **构建静态演示包（`pnpm demo:build`）**：输出可直接部署到 GitHub Pages 的静态目录 `apps/desktop/dist-demo/`。

## 支持的工具与能力边界（macOS）

| 工具 | 生命周期与告警 | 原生跳转与已读回执 |
| --- | --- | --- |
| Claude Code & Terminal / iTerm2 | 官方 Hook 与进程监测 | 前台终端标签页无歧义时确认已读 |
| Claude Desktop & Codex Desktop / CLI | 官方 Hook 与可选增强器 | 需应用级回执；仅唤起窗口或深链不会消黄 |
| Grok Build & Antigravity | Hook / Watcher 与可选增强器 | 需验证会话或已读回执；仅凭标题匹配不算已读 |
| 其他任意 AI Agent（[本地通用接入](docs/CONNECT.md)） | 可选生命周期与宿主主动上报的输入/审批事件（如 OpenCode、Windsurf、Cline、Aider） | 暂无原生跳转或自动已读回执 |

- **零内容本地隐私**：仅依赖结构化生命周期事件、项目路径与你授权的本机会话元数据（如会话标题、已读时间戳，以及 Codex 仅在内存中进行的本地账号哈希），外加默认关闭、按需开启的用量额度查询；绝不分析 prompt、回复正文或源码，也绝不将其写入监测事件、日志或任务历史；委托子智能体自动归并到主会话下；监测异常绝不阻塞原 AI 工具（[PRIVACY.md](PRIVACY.md)）。
- **双语与可选休息提醒**：自动跟随系统语言（中/英，点地球按钮可切换）。**休息**提供克制的护眼/起身提醒并主动礼让待处理任务（定时提醒默认关闭），也支持导入你自己的本地护眼视频；桌面小鸟与内置领操视频需要独立的离线素材包，当前源码仓暂未提供该素材包下载（[素材说明与许可](ASSET_LICENSES.md#offline-break-videos)）。
- **单向硬件输出**：通过 [HARDWARE.md](docs/HARDWARE.md) 将总灯色输出到虚拟或 DIY 硬件指示灯（尚未实测实体设备）。

## 平台支持

- **Apple Silicon macOS**：提供开箱即用的免费自签名 DMG 安装包（见 [GitHub Releases](https://github.com/xiaoxiao-builds/coding-lights/releases/latest)），也支持从源码开发与本机构建（[macOS 指南](packaging/macos/README.md)）。
- **Windows**：已具备共享核心、部分进程适配器与 CI fixture；Antigravity 采集、真机桌面验收与安装包尚待完善（[Windows 现状](docs/windows/README.md)）。
- **Linux**：暂未支持。CI 环境见 [托管检查](CONTRIBUTING.md#hosted-checks)。

## 在 macOS 安装使用（Apple Silicon）

1. 前往 [GitHub Releases](https://github.com/xiaoxiao-builds/coding-lights/releases/latest) 下载 `Coding-Lights-1.0.0-arm64.dmg`，双击后将 **Coding Lights.app** 拖入「应用程序」（`Applications`）文件夹即可打开。
2. **首次打开说明（免费自签名开源包）**：v1.0.0 使用免费 `ad-hoc` 本地签名（未购买苹果开发者公证），首次从网络下载打开时 macOS 可能会提示“无法验证开发者”。前往 **系统设置 → 隐私与安全性** 点一次**仍要打开**，或在终端执行一次：

```sh
xattr -dr com.apple.quarantine "/Applications/Coding Lights.app"
```

3. 打开后在应用内的**「连接设置」**里按需连接你用到的 AI 工具——每次写入前都会预览涉及的本机文件并保留你原有的其他 Hook，用量额度显示、开机自启与轻量版本更新提示（可随时关闭）均可在设置内一键管理；升级新版本 App 后下次启动会自动同步本品托管组件，无需手动点击修复。如果你还使用**其他支持 Hook 或事件回调的 AI Agent**（如 OpenCode、Windsurf、Cline、Aider 等），点右上角的 **`+ 其他 AI`** 即可一键复制提示词让你的 AI 自动接入，支持不依赖四个内置工具独立亮灯（[通用接入指南](docs/CONNECT.md)）。

## 在 macOS 从源码运行

需要 Apple Silicon macOS 与 Xcode 或 Command Line Tools（Clang 16+、macOS SDK 15+），以及 Node 24（`.nvmrc`）、pnpm（`package.json`）和 Rust（`rust-toolchain.toml`）。

```sh
./run bootstrap
./run dev
```

开发模式使用隔离的临时配置，不安装任何宿主 Hook。关闭面板不会中断监测；需要退出时从菜单栏退出。如需在本地构建并安装 `Coding Lights.app`，运行 `./run install-local`，随后在应用内的「连接设置」按需连接工具并开启开机自启（详见 [macOS 指南](packaging/macos/README.md)）。

### 离线验证本地接入与虚拟硬件灯

无需安装桌面端或登录任何账号，即可离线验证通用接入示例映射与虚拟硬件灯输出：

```sh
./run cargo run --locked -p coding-lights-connect -- check
./run cargo run --locked -p coding-lights-connect -- hardware demo
```

## 架构与参与贡献

Coding Lights 采用纯 Rust 核心与内嵌桌面引擎（打包应用零 Node.js 运行时），分为**采集与隔离读取层**（`crates/collector` + `crates/os-lite` + `crates/database-reader` + `packages/native-helper`）、**本地状态核心与引擎**（`crates/core` + `crates/engine` + `crates/connect`）和**桌面表现层**（`apps/desktop`）。提交 PR 前请运行 `./run test`、`./run lint`、`./run build`、`./run docs-check` 与 `./run smoke`（暂存改动后可运行 `./run public-audit` 检查公开边界，见[公开源码审计说明](CONTRIBUTING.md#public-source-integrity)）。

- [架构与核心铁律](ARCHITECTURE.md) · [平台能力对齐 Skill](skills/coding-lights-platform-parity/SKILL.md) · [隐私说明](PRIVACY.md) · [贡献指南](CONTRIBUTING.md) · [支持说明](SUPPORT.md) · [安全说明](SECURITY.md)

## 开源协议与素材许可

源码遵循 [Apache 2.0](LICENSE)。可选离线休息素材遵循 [CC BY 4.0](LICENSES/CC-BY-4.0.txt)（详见 [ASSET_LICENSES.md](ASSET_LICENSES.md)）。品牌素材与商标受 [品牌许可](LICENSES/CODING-LIGHTS-BRAND-ASSETS.md)、[TRADEMARKS.md](TRADEMARKS.md)、[NOTICE](NOTICE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 约束。
