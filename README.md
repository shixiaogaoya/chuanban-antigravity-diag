# Chuanban Antigravity Quota & Request Diagnostics (`chuanban-diag`)

[![Version](https://img.shields.io/badge/version-3.0.1-3D6470.svg)](https://github.com/shixiaogaoya/chuanban-antigravity-diag)
[![Antigravity](https://img.shields.io/badge/Antigravity-%3E%3D2.37.0%20Sidecar%20UI-2F855A.svg)](https://github.com/shixiaogaoya/chuanban-antigravity-diag)
[![Theme Patch](https://img.shields.io/badge/theme--patch-%3E%3D6.2.0%20%7C%20Standalone-3F6E7A.svg)](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)
[![Node](https://img.shields.io/badge/node-%3E%3D22.13-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-4E9E60.svg)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

面向 **Antigravity `2.37.0+`** 与 **[`chuanban-antigravity-theme-patch`](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)** 的本地只读**配额预测与请求级显微诊断**扩展——基于官方 `sidecar_sdk` 提供原生左侧边栏全宽视图（`/global`）与右侧辅助分屏（`/pane`）双入口，**默认免 CDP 零调试端口即可读取配额与实时同步主题**（有 `DevToolsActivePort` 时可选叠加 CDP 订阅档位徽章），同时支持不装主题补丁独立运行。

![额度与请求诊断全貌（深色主题 · 人民币视图）](assets/preview-diag-dark.png)

---

## v3.0.0 架构与能力升级说明

- **Zero-CDP 原生体验（默认免调试端口）**：
  - **配额**：优先对接官方 `agy usage --json` CLI（带 60s 缓存、15s 防抖与进程树超时清理），不开 `DevToolsActivePort` 也能实时查看各模型池 `5h / 周限额` 进度条与储备重置券（`bankedResets`）；开启 CDP 时仍可补充显示订阅 `tier` 徽章。
  - **主题同步**：直接消费宿主原生 `theme-change` 与船板 `ag-sidecar-theme` 消息内自带的 `cssVariables`（支持 `oklch`/`lab`/`color()` 现代色域亮度识别并自动清理旧变量），无需高频后台轮询。
- **聚焦单次请求显微诊断的差异化护城河**：与侧重宏观热力图统计的 `chuanban-token-analytics` 互补，聚焦每轮推理的 `in / cache / out` 拆解、`step_type = 23` 上下文压缩计价、掉缓存精确归因（自动排除纯上下文扩张导致的零损耗误报）及行内排障建议。
- **纯净 Sidecar 架构（移除 v1 旧弹窗注入）**：`v3.0.0` 起全面使用原生 Sidecar Web UI，不再部署旧版 `diag-ui.{js,css}`，并在安装/卸载时自动清理遗留在 `user/custom.{js,css}` 中的历史标记块。

---

## 核心亮点速览

| 日常痛点 | 本插件提供的能力 | 界面与实现位置 |
| :--- | :--- | :--- |
| **不开 CDP 也能看实时配额与耗尽预测** | 免 CDP 通过官方 `agy usage --json` 读取各模型池 `5h / 周限额` 余量与储备重置券（`bankedResets`）；周限额耗尽自动锁定同池 `5h` 计时，并推算「本周已用 / 预计剩余 / 预计总额」 | 顶部「实时模型池额度」双池卡片 |
| **掉缓存多花钱却不知道为啥掉** | 仅在同会话同模型基线（支持中途切模型后按模型分桶回溯）、短间隔（≤ `300s`）、较大上下文（≥ `16K`）、非压缩重建且**确实存在失效缓存 token** 时（命中率 `< 50%` 或百分点骤降 `≥ 30%`）标红；点击行内展开 `reqId`、上下文跳变、占比与直白排障建议 | KPI 筛选卡 + 可展开请求明细行 |
| **压缩调用与多端会话统计缺失** | 合并桌面端、`agy` CLI 与运行态 WSL2 会话库（绝不冷唤醒休眠发行版），解码 `trajectory_metadata_blob` 多跳继承父会话与项目，补齐 `step_type = 23` 压缩计价与 `/btw` 去重 | 下方三端汇总 KPI 与项目/模型筛选 |
| **多维度排障与一键导出分享** | 支持按**项目、模型、来源、时间范围、当前会话**筛选，支持按**掉缓存多花 / 单次费用 / 命中率升序**排序，支持一键复制脱敏 Markdown / JSON 诊断报告 | 工具栏筛选器 + 「复制报告 / JSON」按钮 |
| **美元计价不直观、汇率换算麻烦** | 后台 Sidecar 每 `24h` 自动拉取免 Key 公开汇率（支持系统代理与非阻塞首屏 + 手动锁定），支持一键切换 USD 与 CNY 实时换算 | 顶栏 `[ $ USD \| ¥ CNY ]` + `$1 ≈ ¥x.xx` 胶囊 |
| **右侧栏窄空间与全屏宽屏都要好用** | 原生响应式布局：`/pane` 窄分屏下工具栏自动折行、列表紧凑排布免裁切；`/global` 全宽展示双列配额、4 列 KPI 与全宽表格 | `/pane`（右栏）与 `/global`（全宽）双视图 |
| **手动跟踪更新太麻烦** | 对接 GitHub Releases，后台每 `24h` 静默检查；有新版时顶栏显示提示胶囊（支持「忽略此版本」），点击抽屉一键强 SHA-256 + `tar` 安全校验与免重启热更新，失败自动回滚 | 顶栏更新胶囊 / 设置抽屉 / CLI `upgrade` |

---

## 界面实机演示

### 1. 左侧扩展栏全宽看板（深色主题 · `¥ CNY` 视图）

![额度与请求诊断全貌（深色主题 · 人民币视图）](assets/preview-diag-dark.png)

### 2. 浅色主题与阈值 / 汇率 / 更新设置抽屉

![浅色主题与阈值设置抽屉](assets/preview-diag-light-settings.png)

### 3. 对话右侧辅助分屏窄栏自适应（`/pane`）

![对话右侧辅助分屏窄栏布局](assets/preview-diag-pane.png)

---

## 前置条件

1. **Antigravity 客户端**：推荐 **`>= 2.37.0`**（原生 Sidecar UI 双入口，支持配合 `chuanban-antigravity-theme-patch >= 6.2.0` 或独立运行）。
2. **实时配额源（Zero-CDP 默认可用）**：
   - 安装并登录新版 Antigravity CLI（`agy >= 1.5.22`，支持 `agy usage --json`）即可免 CDP 读取实时配额；
   - 如额外开启了 `DevToolsActivePort` 调试端口，还会同步显示订阅档位（如 `Pro` / `Ultra`）徽章；
   - 即使无 `agy` 也没有 CDP，本地 SQLite 请求诊断、压缩计价与掉缓存分析仍全部正常使用。
3. **Node.js `>= 22.13.0`**：依赖内置 `node:sqlite` 与原生 WebSocket / `fetch`，零第三方 npm 依赖。

---

## 安装、查看状态与卸载

### 方式一：交给 AI Agent 一键部署 / 更新

> 请帮我克隆 `https://github.com/shixiaogaoya/chuanban-antigravity-diag.git` 至临时目录，确认本机已安装 `Node.js >= 22.13.0` 后，执行 `node install.mjs install --json`（如在 WSL 中操作 Windows 宿主，请附加 `--target-dir "/mnt/c/Users/<Windows用户名>/.gemini/antigravity/theme-patch/user"` 或 `--home "/mnt/c/Users/<Windows用户名>"`）。安装完成后运行 `node install.mjs status --json`；如果原本已打开旧版本插件，空闲时重启一次 Antigravity 即可在左侧扩展栏与右侧分屏看到「额度与诊断」新入口。

### 方式二：手动命令行操作

```powershell
git clone https://github.com/shixiaogaoya/chuanban-antigravity-diag.git
Set-Location chuanban-antigravity-diag

# 安装 / 更新（自动清理 v1 遗留标记块与旧模块文件）
node install.mjs install --json

# 查看当前插件、Web UI 与 Sidecar 运行状态
node install.mjs status --json

# 检查 GitHub Releases 新版本 / 一键校验升级
node install.mjs check-update --json --force
node install.mjs upgrade --json

# 无损卸载（移除插件目录与配置，同时清理遗留标记块）
node install.mjs uninstall --json

# 彻底卸载（同时清除本地缓存索引、阈值配置、配额缓存与汇率缓存）
node install.mjs uninstall --purge --json
```

#### WSL 跨端指向 Windows 宿主

在 WSL2 终端执行时，可通过 `--home`（纯原生模式）或 `--target-dir` 指向 Windows 宿主目录：

```bash
node install.mjs install --json --home "/mnt/c/Users/<Windows用户名>"
```

若在 WSL 内直接运行 Sidecar 并希望同时扫描 Windows 宿主会话库，可设置环境变量 `ANTIGRAVITY_HOST_HOME="/mnt/c/Users/<Windows用户名>"`。

---

## 与船板主补丁的协同边界 & 平台说明

- **零侵入底座**：部署路径为 `~/.gemini/config/plugins/chuanban-diag/`，配置仅维护 `~/.gemini/config/config.json` 中自身键位；**不修改**船板 `core/` 与系统 `settings.json`，也不与官方内置的 `chuanban-token-analytics` / `chuanban-antigravity-themes` 冲突。
- **macOS `node` 路径说明**：原生插件 `plugin/sidecars/diag_server/sidecar.json` 通过 `"command": "node"` 启动后台 Sidecar。若在 macOS 通过 Finder 图标启动 Antigravity 且 `node` 仅存在于 `nvm` / `fnm` / Homebrew 非默认 `PATH` 下，请确保系统 GUI `PATH` 可见 `node`（或做软链至 `/usr/local/bin/node`）。
- **Windows WSL2 零冷唤醒保证**：仅当本机存在 Antigravity `wsl_state.json` 或显式设置环境变量 `ANTIGRAVITY_WSL_DISTRO` 时，才探测**已在运行中**的 WSL2 发行版并读取其中的 `.gemini/antigravity` / `antigravity-cli` 会话库，绝不唤醒已停止的发行版。

---

## 本地开发与验证

```powershell
# 运行全部单元测试
npm test

# 离线实库只读冒烟扫描
node --disable-warning=ExperimentalWarning src/sidecar/server.mjs --smoke-scan

# CDP 桥接、宿主配额读取与本地扫描联合自检
node --disable-warning=ExperimentalWarning src/sidecar/server.mjs --self-test

# 启动本地独立 UI 调试服务器（可附加 --mock-file <path> 使用离线脱敏数据调试）
node --disable-warning=ExperimentalWarning src/sidecar/server.mjs --standalone --port 4310
node --disable-warning=ExperimentalWarning src/sidecar/server.mjs --standalone --port 4310 --mock-file ./mock.json
```

目录结构：

```text
chuanban-antigravity-diag/
├── .github/workflows/                 # CI 多平台矩阵验证 & GitHub Release 自动发布工作流
├── assets/                            # README 2x 演示截图
├── scripts/
│   └── build-release.mjs              # 发布压缩包 (.tar.gz / .sha256 / latest.json) 构建脚本
├── install.mjs                        # 幂等安装 / 状态检查 / 升级 / 无损卸载 CLI
├── package.json
├── plugin/
│   ├── assets/logo.svg                # 插件侧边栏与标签页图标
│   ├── plugin.json                    # Antigravity 原生插件清单
│   └── sidecars/diag_server/
│       ├── package.json
│       └── sidecar.json               # Sidecar 启动定义（含 /pane 与 /global UI 入口）
├── src/
│   ├── lib/
│   │   ├── config.mjs                 # 默认配置、阈值校验与宿主语言读取
│   │   ├── diagnostics.mjs            # 快照索引编译、掉缓存/压缩诊断、项目筛选与排序查询
│   │   ├── fx.mjs                     # 24h 免 Key 汇率缓存、系统代理支持与非阻塞刷新
│   │   ├── net-proxy.mjs              # 跨平台环境变量与 Windows 注册表代理探测
│   │   ├── parser.mjs                 # 增量 SQLite / Protobuf 解析、多跳父链继承与磁盘缓存
│   │   ├── pricing.mjs                # 模型枚举、上下文上限、2026-12 标准单价与自定义覆盖
│   │   ├── proto.mjs                  # 64 位 varint 无 Schema Protobuf Wire 解码器
│   │   ├── quota-cli.mjs              # Zero-CDP `agy usage --json` 配额读取与防抖缓存
│   │   ├── quota.mjs                  # 配额归一化、储备重置券与可选 CDP 宿主表达式
│   │   ├── sources.mjs                # 桌面端 / CLI / 运行态 WSL2 源发现与只读读取
│   │   ├── updater.mjs                # GitHub Releases 检查、强制 SHA-256 与安全 tar 热更新
│   │   └── version.mjs                # 插件单源版本号与仓库常量
│   ├── sidecar/
│   │   ├── cdp-bridge.mjs             # 可选 DevToolsActivePort 宿主增强与配额/主题桥接
│   │   └── server.mjs                 # sidecar_sdk Web UI + standalone + 热重载文件监听
│   └── ui/
│       ├── diag-logic.js              # 配额耗尽预测、排障建议与 Markdown 报告共享逻辑
│       └── sidecar/                   # Antigravity 原生 Sidecar Web UI（html / css / js）
└── tests/                             # Node 内置 test runner 单测与集成测试集
```

---

## 合规边界与免责声明

- 本扩展严格保持**本地只读 + 纯诊断展示**：不修改客户端安装包与代码签名，不拦截、代理或篡改任何模型请求，不触发自动对话或绕过配额限制，不读取或导出 OAuth 凭据。
- 默认通过官方 `agy usage --json` 读取配额（仅在开启 CDP 时补充只读宿主档位徽章）。
- 费用估算基于公开或用户自定义的 API 参考单价与本地 Token 统计换算，仅作趋势与损耗对比参考。本项目按「现状（AS IS）」以 MIT 协议开源提供。
