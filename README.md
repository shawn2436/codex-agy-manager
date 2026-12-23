<div align="center">

<img src="assets/icon.png" alt="Account Manager Logo" width="84" height="84" />

# Account Manager

**在 Linux 与 Remote SSH 下轻量管理 Codex 与 Antigravity (AGY) 多账户、热切换与实时额度的 VS Code 扩展**

[![Release](https://img.shields.io/github/v/release/shawn2436/codex-agy-manager?style=flat-square&color=38bdf8&label=Release)](https://github.com/shawn2436/codex-agy-manager/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/shawn2436/codex-agy-manager/release.yml?branch=main&style=flat-square&label=CI)](https://github.com/shawn2436/codex-agy-manager/actions/workflows/release.yml)
[![Platform](https://img.shields.io/badge/Platform-Linux%20%7C%20Remote%20SSH-a78bfa?style=flat-square)](#环境要求)
[![VS Code](https://img.shields.io/badge/VS%20Code-%3E%3D%201.95.0-007acc?style=flat-square)](https://code.visualstudio.com/)
[![License](https://img.shields.io/github/license/shawn2436/codex-agy-manager?style=flat-square&color=4ec9b0)](./LICENSE)

<p>
  <a href="#核心特性">核心特性</a> ·
  <a href="#环境要求">环境要求</a> ·
  <a href="#快速安装">快速安装</a> ·
  <a href="#使用指南">使用指南</a> ·
  <a href="#配置项">配置项</a> ·
  <a href="#隐私与安全">隐私与安全</a> ·
  <a href="#界面预览">界面预览</a> ·
  <a href="#常见问题">常见问题</a>
</p>

</div>

---

## 核心特性

| 能力 | Codex | Antigravity (AGY) | 说明 |
| :--- | :---: | :---: | :--- |
| **OAuth 登录添加** | ✅ | ✅ | 本地临时回环端口完成官方 OAuth 授权并自动续期 |
| **导入当前账户** | ✅ | ✅ | 一键导入 `~/.codex/auth.json` 或本机已登录 AGY 账户 |
| **多账户切换** | ✅ | ✅ | Codex 原子写入 `auth.json`；AGY 同步状态库、凭据与本地 RPC 热切 |
| **分段弧形仪表盘** | ✅ | ✅ | 展示 `5h` / `7d` 剩余额度与重置倒计时，色阶随余量自动切换 |
| **状态栏 + 悬停明细** | ✅ | ✅ | 底部精简常驻 `Codex` 与 `Gemini` 额度，点击即可一键全量刷新 |
| **独立定时刷新** | ✅ | ✅ | 双平台独立配置手动 / `5m` / `10m` / `30m` / `60m` 自动轮询 |

- **常驻体验**：可直接拖至 VS Code 右侧**辅助侧边栏**常驻，多窗口与 Remote SSH 共享同一份本地账户存储。
- **极简轻量**：零运行时第三方依赖，单文件打包仅 ~63 KB，仓库不含任何硬编码密钥。

---

## 环境要求

> [!IMPORTANT]
> 目前仅支持 **Linux 桌面编辑器** 或 **VS Code Remote SSH（远端为 Linux）**，暂不支持 macOS / Windows 本机运行。

| 依赖 | 必需 | 用途 |
| :--- | :---: | :--- |
| **VS Code** `>= 1.95.0` | 是 | 扩展运行宿主 |
| **Python 3**（`python3` 在 `PATH` 中） | 是 | 安全读写 `state.vscdb` SQLite 状态库 |
| **本机 `agy` 或 Antigravity** | 推荐 | 自动读取 AGY 公开 OAuth 客户端配置（也可在设置中手动覆盖） |
| **libsecret-tools**（`secret-tool`） | 可选 | 同步 Linux 桌面密钥环中的 AGY 凭据 |

---

## 快速安装

### 方式一：下载 Release 预构建包（推荐）

从 [GitHub Releases](https://github.com/shawn2436/codex-agy-manager/releases) 下载最新的 `codex-agy-manager-*.vsix` 并安装：

```bash
code --install-extension codex-agy-manager-*.vsix --force
```

<details>
<summary><b>Remote SSH 远端终端直接安装到当前窗口</b></summary>

```bash
VSCODE_IPC_HOOK_CLI=$(ls -t /run/user/$(id -u)/vscode-ipc-*.sock | head -n 1) \
  code --install-extension ./codex-agy-manager-*.vsix --force
```

</details>

### 方式二：从源码构建

需要 Node.js `>= 20`：

```bash
git clone https://github.com/shawn2436/codex-agy-manager.git
cd codex-agy-manager
npm install
npm run typecheck
npm run build
npm run package
code --install-extension codex-agy-manager-*.vsix --force
```

---

## 使用指南

安装后点击左侧活动栏的 **Account Manager** 图标即可打开视图（建议将其拖至右侧辅助侧边栏常驻）。

### 面板快捷操作

| 按钮 | 说明 |
| :---: | :--- |
| `＋` | 打开浏览器完成官方 OAuth 登录并保存新账户 |
| `↓` | 直接导入本机当前已登录的 Codex / AGY 账户 |
| `↻` | 立即刷新该平台下全部账户（或单张卡片）的额度快照 |
| `⏱` | 独立设置该平台的自动刷新频率（手动 / 5m / 10m / 30m / 60m） |
| `⇄ 切换` | 切换至目标账户（AGY 会自动重启本地后端并校验生效邮箱） |

### 命令面板（`Ctrl+Shift+P`）

- `添加 Codex 账户` / `添加 AGY 账户`
- `导入当前 Codex 账户` / `保存当前 AGY 账户`
- `刷新全部账户额度`
- `设置自动刷新频率`

---

## 配置项

在 VS Code 设置中搜索 `accountManager`：

| 配置项 | 类型 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- |
| `accountManager.codexRefreshIntervalMinutes` | `integer` | `5` | Codex 自动刷新间隔（分钟），`0` 表示仅手动刷新 |
| `accountManager.agyRefreshIntervalMinutes` | `integer` | `5` | AGY 自动刷新间隔（分钟），`0` 表示仅手动刷新 |
| `accountManager.agyOAuthClientId` | `string` | `""` | 可选：覆盖 AGY OAuth Client ID（留空则自动从本机 `agy` 读取） |
| `accountManager.agyOAuthClientSecret` | `string` | `""` | 可选：覆盖 AGY OAuth Client Secret（留空则自动从本机 `agy` 读取） |

---

## 隐私与安全

- **纯本地存储**：账户与令牌仅保存在本机 `${XDG_CONFIG_HOME:-~/.config}/account-manager/store.json`，目录权限 `0700`、文件权限 `0600`，写入全程通过临时文件原子替换。
- **零中转、零遥测**：仅与 OpenAI / Google 官方认证及额度接口和本机回环地址（`127.0.0.1`）通信，不向任何第三方上传数据。
- **零硬编码密钥**：代码仓库不含任何 Google OAuth 密钥，运行时按需从本机已安装的 AGY 客户端二进制流式提取，或由用户通过设置项自行指定。

---

## 界面预览

<div align="center">
  <img src="assets/preview.png" alt="Account Manager 侧边栏仪表盘与状态栏预览" width="760" />
</div>

---

## 常见问题

<details>
<summary><b>1. AGY 切换后提示需要 Reload Window 怎么办？</b></summary>

扩展在写入 `state.vscdb` 与 Linux 凭据后会通过本地 RPC 重启后端，并在 4 秒内轮询核对邮箱。若当前编辑器或后端响应较慢未能及时完成热切，点击提示中的 **Reload Window** 即可生效。

</details>

<details>
<summary><b>2. 提示“未在本机找到 AGY OAuth 凭据”怎么办？</b></summary>

请满足以下任一条件：
1. 本机已安装 `agy` 且位于 `PATH` 中（或通过环境变量 `AGY_BIN` 指定可执行文件路径）；
2. 在 VS Code 设置中手动填写 `accountManager.agyOAuthClientId` 与 `accountManager.agyOAuthClientSecret`。

</details>

---

## 项目结构

```text
codex-agy-manager/
├── src/
│   ├── extension.ts            # 扩展入口、命令注册与生命周期管理
│   ├── views.ts                # 侧边栏 Webview 仪表盘与状态栏渲染
│   ├── scheduler.ts            # 平台并发队列与独立定时刷新调度
│   ├── store.ts                # 本地 0600 原子存储与数据迁移
│   ├── shared.ts               # 共享类型、HTTP/JWT 工具与 OAuth 回调
│   └── providers/
│       ├── codex.ts            # Codex OAuth、auth.json 读写与额度解析
│       ├── agy.ts              # AGY 账户管理、切换编排与额度汇总
│       ├── agyStorage.ts       # state.vscdb、Linux 凭据与 OAuth 客户端提取
│       └── agyHub.ts           # Linux /proc 后端探测与本地 RPC 热切
├── assets/                     # 扩展图标、活动栏图标与界面预览图
└── .github/workflows/          # CI 检查与 Tag 自动发布 VSIX 工作流
```

---

## 免责声明与许可

> [!NOTE]
> 本项目为独立开发的非官方工具，与 OpenAI 或 Google 无任何关联。部分本地状态读写与额度查询能力依赖上游客户端内部结构，可能随官方版本更新而变动，请自行评估使用风险。

基于 [MIT License](./LICENSE) 开源。
