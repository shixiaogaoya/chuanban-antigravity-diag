# Chuanban Antigravity Quota & Request Diagnostics (`chuanban-diag`)

[![Version](https://img.shields.io/badge/version-1.0.0-3D6470.svg)](https://github.com/shixiaogaoya/chuanban-antigravity-diag)
[![Theme Patch](https://img.shields.io/badge/theme--patch-%3E%3D6.0.0-3F6E7A.svg)](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)
[![Node](https://img.shields.io/badge/node-%3E%3D22.13-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-4E9E60.svg)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

面向 [`chuanban-antigravity-theme-patch`](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)（`>= 6.0.0`）的只读额度预测与请求诊断伴生插件（零修改船板 `core/`，零外部 npm 依赖，自动适配全部主题配色与中英文切换）。

---

## 核心特性

- **主界面零常驻**：全部入口收进「系统设置 → Token 统计」顶栏（`[ 概览统计 | 额度与请求诊断 ]` + `[ $ USD | ¥ CNY ]` + 汇率胶囊）。每次打开默认进入概览页，支持在设置抽屉按需开启「记住上次打开的页面」。
- **实时模型池配额与耗尽预测**：只读读取宿主前端 React Fiber 中的 `cloudCodeService` / `authService`，展示各模型池 `5h / 周限额` 进度条、剩余时间参考线与直白耗尽提示，并在每张卡片拆解「本周已用 / 预计剩余 / 预计总额」；当周额度归零时，自动置空周进度条并停算同池 `5h` 预测（提示等待周重置）；点击任意周期行可联动筛选下方请求明细。
- **三端合并本地请求明细 + 压缩计价**：合并扫描桌面端（含 Insiders）、`agy` CLI 与运行态 WSL2 会话 SQLite（严格只读、绝不冷唤醒休眠 WSL 发行版）；补齐 `steps` 表中 `step_type = 23` 上下文压缩调用的真实 Token 与参考费用，支持分支重复调用折叠（按 `reqId` 去重）。默认展示 `1h` 窗口，支持 `[ 1h | 今天 | 7天 | 30天 | 全部 ]` 切换、会话/模型/来源/状态多维联动、以及 `20 / 50 / 100 / 200` 每页条数切换与页码跳转。
- **短间隔掉缓存精准标红**：仅在同会话同模型、间隔 ≤ `300s`、上下文 ≥ `16K` 且中间无压缩时，缓存命中率 < `50%` 或骤降 ≥ `30%` 才标红并估算额外费用损耗；全部阈值支持在设置抽屉保存重算，默认读取船板 `user/config.json` 中的 `tokenPricing` 自定义单价。
- **人民币实时汇率切换**：后台 Sidecar 每 `24h` 自动拉取一次免 Key 公开汇率（`open.er-api` → `frankfurter` → `currency-api` 三源回退 + 磁盘缓存 + 手动锁定/兜底），同步作用于本诊断视图与船板原生「概览统计」面板。

---

## 前置条件

1. 已部署 **[`chuanban-antigravity-theme-patch >= 6.0.0`](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)**，且 `~/.gemini/antigravity/theme-patch/user/config.json` 中 `enabled`、`modules.customCss`、`modules.customJs` 未被设为 `false`。
2. 已开启客户端调试端口（`DevToolsActivePort` 就绪；若刚安装船板补丁，请先在客户端空闲时执行 `relaunch` 或重启一次客户端）。
3. 本机已安装 **Node.js `>= 22.13.0`**（依赖内置 `node:sqlite` 与原生 WebSocket / `fetch`，零第三方 npm 依赖）。

---

## 安装、查看状态与卸载

### 方式一：交给 AI Agent 一键部署 / 更新

> 请帮我克隆 `https://github.com/shixiaogaoya/chuanban-antigravity-diag.git` 至临时目录，确认本机已安装 `chuanban-antigravity-theme-patch >= 6.0.0` 与 `Node.js >= 22.13.0` 后，执行 `node install.mjs install --json`（如在 WSL 中操作 Windows 宿主，请附加 `--target-dir "/mnt/c/Users/<Windows用户名>/.gemini/antigravity/theme-patch/user"`）。安装完成后运行 `node install.mjs status --json`；若客户端未触发热拉起或 `connectedTargets` 为 `0`，提示我空闲时重启一次 Antigravity 即可。

### 方式二：手动命令行操作

```powershell
git clone https://github.com/shixiaogaoya/chuanban-antigravity-diag.git
Set-Location chuanban-antigravity-diag

# 安装 / 更新（幂等更新 user/custom.{js,css} 标记块、~/.gemini/config/config.json 与原生 plugins/chuanban-diag/）
node install.mjs install --json

# 查看当前插件与 Sidecar 运行状态
node install.mjs status --json

# 无损卸载（仅剥离本插件标记块与插件注册，保留其余 user/* 自定义代码）
node install.mjs uninstall --json

# 彻底卸载（同时清除本地缓存索引、阈值配置与汇率缓存）
node install.mjs uninstall --purge --json
```

#### WSL 跨端指向 Windows 宿主

在 WSL2 终端执行时，可通过 `--target-dir`（或显式 `--home`）指向 Windows 宿主目录：

```bash
node install.mjs install --json --target-dir "/mnt/c/Users/<Windows用户名>/.gemini/antigravity/theme-patch/user"
```

---

## 与船板主补丁的协同边界 & 平台说明

- **完全隔离、互不覆盖**：安装器通过 `/* __AG_PLUGIN_DIAG_START__ */` 标记块写入船板 `user/custom.{js,css}`，并将原生插件与 Sidecar 安装至 `~/.gemini/config/plugins/chuanban-diag/`；不修改船板 `core/`，日常升级船板主补丁不会丢失本插件，卸载本插件也不会影响原有主题设置或其它社区扩展（如 `ghang-antigravity-local-ui`、`antigravity-sidebar-enhance`）。
- **macOS `node` 路径说明**：原生插件 `plugin/sidecars/diag_server/sidecar.json` 通过 `"command": "node"` 启动后台 Sidecar。若在 macOS 通过 Finder 图标启动 Antigravity 且 `node` 仅存在于 `nvm` / `fnm` / Homebrew 非默认 `PATH` 下，请确保系统 GUI `PATH` 可见 `node`（或做软链至 `/usr/local/bin/node`）。
- **Windows WSL2 零冷唤醒保证**：仅当本机存在 Antigravity `wsl_state.json` 或显式设置环境变量 `ANTIGRAVITY_WSL_DISTRO` 时，才探测**已在运行中**的 WSL2 发行版并读取其中的 `.gemini/antigravity` / `antigravity-cli` 会话库，绝不唤醒已停止的发行版。

---

## 本地开发与验证

```powershell
# 运行全部单元测试
npm test

# 离线实库只读冒烟扫描
node --disable-warning=ExperimentalWarning src/sidecar/server.mjs --smoke-scan

# CDP 桥接与本地扫描联合自检
node --disable-warning=ExperimentalWarning src/sidecar/server.mjs --self-test
```

目录结构：

```text
chuanban-antigravity-diag/
├── install.mjs                        # 幂等安装 / 状态检查 / 无损卸载 CLI
├── package.json
├── plugin/
│   ├── plugin.json                    # Antigravity 原生插件清单
│   └── sidecars/diag_server/
│       └── sidecar.json               # Sidecar 启动定义
├── src/
│   ├── lib/
│   │   ├── config.mjs                 # 默认配置与诊断阈值校验
│   │   ├── diagnostics.mjs            # 快照索引编译、掉缓存/压缩诊断与多维查询
│   │   ├── fx.mjs                     # 24h 免 Key 汇率缓存与三源回退
│   │   ├── parser.mjs                 # 增量 SQLite / Protobuf 解析与磁盘索引缓存
│   │   ├── pricing.mjs                # 模型池归类、单价映射与自定义 tokenPricing 支持
│   │   ├── proto.mjs                  # 无 Schema Protobuf Wire 解码器
│   │   └── sources.mjs                # 桌面端 / CLI / 运行态 WSL2 源发现与只读读取
│   ├── sidecar/
│   │   ├── cdp-bridge.mjs             # DevToolsActivePort 宿主识别与 RPC 桥接
│   │   └── server.mjs                 # 后台常驻 Sidecar 与并发请求合并锁
│   └── ui/
│       ├── diag-ui.css                # 全胶囊与诊断面板样式（继承 --ag-ta-*）
│       └── diag-ui.js                 # 前端挂载、React Fiber 配额读取与币种切换
└── tests/                             # Node 内置 test runner 单测集
```

---

## 合规边界与免责声明

- 本扩展严格保持**本地只读 + 纯诊断展示**：不修改客户端安装包与代码签名，不拦截、代理或篡改任何模型请求，不触发自动对话或绕过配额限制，不读取或导出 OAuth 凭据。
- 配额进度条通过只读遍历前端 React Fiber 读取宿主已加载的服务接口展示，若客户端大版本重构内部服务命名可能阶段性不可用（此时本地 SQLite 诊断与计价功能仍正常运行）。
- 费用估算基于公开或用户自定义的 API 参考单价与本地 Token 统计换算，仅作趋势与损耗对比参考。本项目按「现状（AS IS）」以 MIT 协议开源提供。
