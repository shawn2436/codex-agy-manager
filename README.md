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
  <a href="#常见问题">常见问题</a> ·
  <a href="#模块职责">模块职责</a>
</p>

</div>

---

## 核心特性

| 能力 | Codex | Antigravity (AGY) | 说明 |
| :--- | :---: | :---: | :--- |
| **OAuth 登录添加** | ✅ | ✅ | 本地临时回环端口完成官方 OAuth 授权并自动续期 |
| **导入当前账户** | ✅ | ✅ | 一键导入 `~/.codex/auth.json` 或本机已登录 AGY 账户 |
| **多账户切换** | ✅ | ✅ | Codex 原子写入 `auth.json`，AGY 同步状态库与凭据并核对当前窗口的邮箱 |
| **分段弧形仪表盘** | ✅ | ✅ | 展示 `5h` / `7d` 剩余额度与重置倒计时，色阶随余量自动切换 |
| **状态栏 + 悬停明细** | ✅ | ✅ | 底部精简常驻 `Codex` 与 `Gemini` 额度，点击即可一键全量刷新 |
| **独立定时刷新** | ✅ | ✅ | 双平台独立配置手动 / `5m` / `10m` / `30m` / `60m` 自动轮询 |

- 可将面板拖到 VS Code 右侧的**辅助侧边栏**。同一主机、同一用户的窗口共享账户列表。Remote SSH 使用远端扩展宿主的存储。
- 扩展打包为单个 JavaScript 文件，无运行时 npm 依赖。

---

## 环境要求

> [!IMPORTANT]
> 目前仅支持 **Linux 桌面编辑器** 或 **VS Code Remote SSH（远端为 Linux）**，暂不支持 macOS / Windows 本机运行。

| 依赖 | 必需 | 用途 |
| :--- | :---: | :--- |
| **VS Code** `>= 1.95.0` | 是 | 扩展运行宿主 |
| **flock**（util-linux） | 是 | 协调多个窗口的账户和凭据写入 |
| **Python 3**（`python3` 在 `PATH` 中） | 是 | 安全读写 `state.vscdb` SQLite 状态库 |
| **本机 `agy` 或 Antigravity** | 推荐 | 自动读取 AGY 公开 OAuth 客户端配置（也可在设置中手动覆盖） |
| **libsecret-tools**（`secret-tool`） | 可选 | 同步 Linux 桌面密钥环中的 AGY 凭据 |

---

## 快速安装

### 方式一：下载 Release 预构建包（推荐）

从 [GitHub Releases](https://github.com/shawn2436/codex-agy-manager/releases) 下载 VSIX。在 VS Code 命令面板执行 `Extensions: Install from VSIX...`，选择刚下载的文件。也可以在下载目录执行以下命令，将文件名换成实际版本。

```bash
code --install-extension ./codex-agy-manager-0.1.1.vsix --force
```

Remote SSH 用户请在目标窗口的集成终端中指定远端 VSIX 路径。更新已启用的扩展后，保存工作并执行 `Developer: Reload Window`。

### 方式二：从源码构建

在已安装 Node.js `>= 20` 的 Linux 环境中执行以下命令。

```bash
git clone https://github.com/shawn2436/codex-agy-manager.git
cd codex-agy-manager
npm ci
npm run typecheck
npm test
npm run package
code --install-extension "dist/codex-agy-manager-$(node -p 'require("./package.json").version').vsix" --force
```

`npm run package` 会自动构建扩展。侧栏样式随 JavaScript 一起打包，生成的 VSIX 位于 `dist/`。只需编译时运行 `npm run build`。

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
| `⇄ 切换` | 切换至目标账户，AGY 只尝试热切当前窗口能确认归属的唯一后端 |
| `⋯` | 设置或清空卡片备注，或在同一平台内上移、下移账户 |

手动模式仅在点击刷新或执行刷新命令时查询额度。启动、展开面板、添加和切换账户时仍会读取本地登录状态。面板每分钟检查一次本地账户列表和 Codex 当前身份，在其他窗口切换 Codex 后可自动同步显示。倒计时在面板内更新，不会触发额度请求。

重复导入同一账户会保留备注、顺序和额度。Codex 同一邮箱下有不同工作区 ID 时分别保存。多个窗口同时续期同一账户会共用新凭据，其他账户可以独立续期。

刷新失败时，卡片会显示原因。如果有上次成功的额度，会同时显示更新时间，状态栏以“旧”标记。悬停卡片标题可查看原始账户名。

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

- 扩展将账户与令牌保存在 `${XDG_CONFIG_HOME:-~/.config}/account-manager/store.json`。新建目录权限为 `0700`，文件权限为 `0600`。文件包含明文凭据，请勿分享。
- 每次修改都在加锁后重新读取并原子替换文件。发现 JSON 损坏或结构异常时停止写入。修复文件后请重载窗口。
- 切换或续期还可能更新 Codex 的 `auth.json`、AGY 的 `state.vscdb`、本地凭据文件及 Linux 密钥环。扩展的写锁只协调使用该锁的窗口。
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

扩展写入状态库和 Linux 凭据后，仅对当前宿主唯一的直属后端请求刷新或重启，并核对邮箱。其他窗口的会话只用于查询额度。若无法确定归属，或未能确认切换，请保存工作后点击 **Reload Window**，再核对生效邮箱。

</details>

<details>
<summary><b>2. 提示“未在本机找到 AGY OAuth 凭据”怎么办？</b></summary>

请满足以下任一条件：
1. 本机已安装 `agy` 且位于 `PATH` 中（或通过环境变量 `AGY_BIN` 指定可执行文件路径）；
2. 在 VS Code 设置中手动填写 `accountManager.agyOAuthClientId` 与 `accountManager.agyOAuthClientSecret`。

</details>

---

## 模块职责

```text
codex-agy-manager/
├── src/
│   ├── extension.ts            # 扩展入口、命令与界面更新
│   ├── scheduler.ts            # 刷新调度、并发去重与批量保存
│   ├── store.ts                # 账户存储、跨窗口写锁与旧数据迁移
│   ├── shared.ts               # 公共类型、JSON、JWT 与时间解析
│   ├── http.ts                 # HTTP 请求、超时与错误处理
│   ├── oauth.ts                # 本地授权回调与取消登录
│   ├── providers/
│   │   ├── codex/
│   │   │   ├── provider.ts     # 登录、导入、切换与续期
│   │   │   ├── auth.ts         # 身份识别与 auth.json 读写
│   │   │   └── quota.ts        # 限额窗口与余额解析
│   │   └── agy/
│   │       ├── provider.ts     # 登录、导入、切换与续期
│   │       ├── environment.ts  # 编辑器、扩展与进程识别
│   │       ├── hub.ts          # 本机后端探测、RPC 与切换确认
│   │       ├── quota.ts        # 本地与上游额度合并
│   │       ├── state.ts        # state.vscdb 读写与状态编解码
│   │       ├── credentials.ts  # Linux 凭据文件与密钥环
│   │       └── oauthClient.ts  # OAuth 客户端配置
│   └── ui/
│       ├── sidebar.ts          # 侧栏卡片、倒计时与按钮交互
│       ├── sidebar.css         # 侧栏样式
│       ├── status.ts           # 状态栏与悬停明细
│       └── format.ts           # 额度与时间格式
├── tests/                      # 共享测试环境及按模块划分的回归测试
├── assets/                     # 图标与界面预览
├── dist/                       # 本地生成的扩展脚本和 VSIX
└── .github/workflows/          # CI 检查与标签发布
```

---

## 免责声明与许可

> [!NOTE]
> 本项目为独立开发的非官方工具，与 OpenAI 或 Google 无任何关联。部分本地状态读写与额度查询能力依赖上游客户端内部结构，可能随官方版本更新而变动，请自行评估使用风险。

基于 [MIT License](./LICENSE) 开源。
