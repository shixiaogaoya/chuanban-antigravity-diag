# Chuanban Antigravity Quota & Request Diagnostics (`chuanban-diag`)

[![Version](https://img.shields.io/badge/version-2.1.0-3D6470.svg)](https://github.com/shixiaogaoya/chuanban-antigravity-diag)
[![Antigravity](https://img.shields.io/badge/Antigravity-%3E%3D2.37.0%20Sidecar%20UI-2F855A.svg)](https://github.com/shixiaogaoya/chuanban-antigravity-diag)
[![Theme Patch](https://img.shields.io/badge/theme--patch-%3E%3D6.2.0%20%7C%206.0--6.1.x-3F6E7A.svg)](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)
[![Node](https://img.shields.io/badge/node-%3E%3D22.13-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-4E9E60.svg)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

面向 **Antigravity `2.37.0+`** 与 **[`chuanban-antigravity-theme-patch`](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)** 的本地只读**配额预测与请求诊断**扩展——基于官方 `sidecar_sdk` 提供原生左侧边栏全宽视图与右侧辅助分屏双入口，自动继承宿主全部主题配色与 `[ EN | 中文 ]` 双语切换（同时保留 `theme-patch 6.0–6.1.x` 旧弹窗自动回退，也支持不装主题补丁独立运行）。

![额度与请求诊断全貌（深色主题 · 人民币视图）](assets/preview-diag-dark.png)

---

## v2.0.0 架构适配说明

- **原生 UI Sidecar 双入口（适配 Antigravity `2.37.0` + `theme-patch >= v6.2.0`）**：升级为标准 `sidecar_sdk` 原生 Web UI 插件，提供左侧扩展栏全宽看板（`/global`）与对话右侧辅助分屏（`/pane`）双入口；界面直接映射宿主注入的 `--background` / `--card` / `--primary` 主题变量，不依赖易变的设置弹窗 DOM，并自动清理 `v1.0.0` 遗留在 `user/custom.{js,css}` 中的过时标记块。
- **独立与旧版自动兼容**：安装器会检测本机 `theme-patch/core/manifest.json` 版本——`>= 6.2.0` 或未安装 `theme-patch` 时启用原生 Sidecar UI；`< 6.2.0` 时自动保持旧版设置弹窗内嵌模式。
- **人民币汇率作用域边界**：在 `v6.2.0+` 上由于船板官方 `Token 统计` 已迁入独立跨源 `plugin://` 沙盒，顶栏 `[ $ USD | ¥ CNY ]` 仅对本诊断插件面板内的金额生效（不再跨源改写船板概览面板）。

---

## 核心亮点速览

| 日常痛点 | 本插件提供的能力 | 界面与实现位置 |
| :--- | :--- | :--- |
| **额度盲盒，不知道还够用多久** | Sidecar 通过本地 CDP 只读调用宿主 `cloudCodeService` 获取各模型池 `5h / 周限额` 余量，结合剩余时间参考线给出直白耗尽提示，并按本周消耗占比推算「本周已用 / 预计剩余 / 预计总额」 | 顶部「实时模型池额度」双池卡片 |
| **周额度归零后 5h 还在误导计时** | 周限额达 `0%` 时自动置空周进度条，并联动停算同池 `5h` 预测（提示等待周重置恢复） | 同池 `Claude & GPT` 卡片联动逻辑 |
| **上下文掉缓存多花钱却难定位** | 仅在同会话同模型、短间隔（≤ `300s`）、较大上下文（≥ `16K`）且非压缩场景下，命中率 `< 50%` 或骤降 `≥ 30%` 才标红并估算额外损耗 | KPI 筛选卡 + 请求明细红标行 |
| **压缩调用与多端会话统计缺失** | 合并桌面端、`agy` CLI 与运行态 WSL2 会话库（绝不冷唤醒休眠发行版），补齐 `step_type = 23` 上下文压缩计价，支持 `/btw`（`trajectory_type = 22`）去重与父会话归属折叠 | 下方三端汇总 KPI 与请求明细表 |
| **美元计价不直观、汇率换算麻烦** | 后台 Sidecar 每 `24h` 自动拉取免 Key 公开汇率（三源回退 + 磁盘缓存 + 手动锁定），支持一键切换美元与人民币实时换算 | 顶栏 `[ $ USD \| ¥ CNY ]` + `$1 ≈ ¥x.xx` 胶囊 |
| **右侧栏窄空间与全屏宽屏都要好用** | 原生响应式布局：右侧辅助分屏自动折叠为单列配额与 `2×2` KPI；左侧扩展栏全宽打开时展示双列配额、`4` 列 KPI 与全宽表格 | `/pane`（右栏）与 `/global`（全宽）双视图 |
| **手动跟踪更新太麻烦** | 对接 GitHub Releases，后台每 `24h` 静默检查；有新版时顶栏显示提示胶囊并在 Antigravity「外观界面」同步挂载插件更新行，支持一键 SHA-256 校验下载与免重启热更新（可选静默自动更新开关），失败自动回滚旧版 | 顶栏更新胶囊 / 汇率设置抽屉 / 外观界面 / CLI `upgrade` |

---

## 界面实机演示

### 1. 左侧扩展栏全宽看板（深色主题 · `¥ CNY` 视图）

![额度与请求诊断全貌（深色主题 · 人民币视图）](assets/preview-diag-dark.png)

- **模型池配额与预算拆解**：并排展示 `Gemini` 与 `Claude & GPT` 池，内置时间参考竖线与「额度充裕 / 近期消耗较快 / 暂不可用 / 已用完」清晰结论；周限额耗尽时进度条自动置空，`5h` 窗口同步标记暂不可用。
- **一键联动筛选**：KPI 卡片可按「全部调用 / 上下文压缩 / 掉缓存」直接点击筛选；时间分段默认聚焦近 `1h`，支持 `[ 1h | 今天 | 7天 | 30天 | 全部 ]` 秒切。
- **零截断请求明细**：清晰区分 `桌面 / CLI / WSL2` 来源标签与 `掉缓存 / 压缩 / 压缩重建` 状态徽章，异常掉缓存行直接给出前后命中率变化与多花金额，默认 `20` 条/页，支持 `20 / 50 / 100 / 200` 切换及页码直跳。

### 2. 浅色主题与阈值 / 汇率设置抽屉

![浅色主题与阈值设置抽屉](assets/preview-diag-light-settings.png)

- **完整继承宿主主题变量**：无论是船板 8 套预设还是 Antigravity 原版配色，打开面板即刻跟随 `--background` / `--card` / `--primary` 与深浅亮度自动切换。
- **可调阈值与汇率设置抽屉**：点击顶栏 `$1 ≈ ¥x.xx` 汇率胶囊展开设置，支持手动锁定汇率 / 立即更新汇率、微调掉缓存判定四项阈值、检查与热更新版本以及切换「折叠分支重复调用」。
- **配额周期行点击筛选**：点击任意 `5h` 或 `周限额` 进度条，即可将该周期起止时间固定为过滤条件（支持与上方 KPI 状态叠加筛选）。

### 3. 对话右侧辅助分屏窄栏自适应（`/pane`）

![对话右侧辅助分屏窄栏布局](assets/preview-diag-pane.png)

- **边聊边看零挤压**：在对话右侧栏开启「额度与诊断」时自动切换为单列配额卡与 `2×2` KPI，时间线与徽章均不换行错位，下方明细表支持横向平滑滚动查看全列。

---

## 前置条件

1. **Antigravity 客户端**：推荐 **`>= 2.37.0`**（若配合 **[`chuanban-antigravity-theme-patch`](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)** 使用，`>= 6.2.0` 自动启用原生 Sidecar 双入口，`< 6.2.0` 自动回退旧版弹窗模式）。
2. **调试端口（可选，用于实时配额）**：`DevToolsActivePort` 就绪时可读取实时模型池 `5h / 周限额` 进度条；即使未开启 CDP 端口，本地 SQLite 请求诊断、压缩计价与掉缓存分析仍全部正常使用。
3. **Node.js `>= 22.13.0`**：依赖内置 `node:sqlite` 与原生 WebSocket / `fetch`，零第三方 npm 依赖。

---

## 安装、查看状态与卸载

### 方式一：交给 AI Agent 一键部署 / 更新

> 请帮我克隆 `https://github.com/shixiaogaoya/chuanban-antigravity-diag.git` 至临时目录，确认本机已安装 `Node.js >= 22.13.0` 后，执行 `node install.mjs install --json`（如在 WSL 中操作 Windows 宿主，请附加 `--target-dir "/mnt/c/Users/<Windows用户名>/.gemini/antigravity/theme-patch/user"` 或 `--home "/mnt/c/Users/<Windows用户名>"`）。安装完成后运行 `node install.mjs status --json`；如果原本已打开旧版本插件，空闲时重启一次 Antigravity 即可在左侧扩展栏与右侧分屏看到「额度与诊断」新入口。

### 方式二：手动命令行操作

```powershell
git clone https://github.com/shixiaogaoya/chuanban-antigravity-diag.git
Set-Location chuanban-antigravity-diag

# 安装 / 更新（自动适配 theme-patch >=6.2.0 原生 Sidecar UI、独立安装或 <6.2.0 回退）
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
node install.mjs install --json --target-dir "/mnt/c/Users/<Windows用户名>/.gemini/antigravity/theme-patch/user"
```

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

# 启动本地独立 UI 调试服务器（默认监听随机本地端口）
node --disable-warning=ExperimentalWarning src/sidecar/server.mjs --standalone --port 4310
```

目录结构：

```text
chuanban-antigravity-diag/
├── assets/                            # README 2x 演示截图
├── install.mjs                        # 幂等安装 / 版本适配 / 状态检查 / 无损卸载 CLI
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
│   │   ├── diagnostics.mjs            # 快照索引编译、掉缓存/压缩诊断与多维查询
│   │   ├── fx.mjs                     # 24h 免 Key 汇率缓存与三源回退
│   │   ├── parser.mjs                 # 增量 SQLite / Protobuf 解析与磁盘索引缓存
│   │   ├── pricing.mjs                # 模型池归类、单价映射与自定义 tokenPricing 支持
│   │   ├── proto.mjs                  # 无 Schema Protobuf Wire 解码器
│   │   ├── quota.mjs                  # 宿主 Fiber 配额读取表达式、归一化与磁盘缓存
│   │   ├── sources.mjs                # 桌面端 / CLI / 运行态 WSL2 源发现与只读读取
│   │   ├── updater.mjs                # GitHub Releases 24h 检查、SHA-256 校验与原子热更新
│   │   └── version.mjs                # 插件单源版本号与仓库常量
│   ├── sidecar/
│   │   ├── cdp-bridge.mjs             # DevToolsActivePort 宿主识别、配额读取与 RPC 桥接
│   │   └── server.mjs                 # sidecar_sdk Web UI + standalone + 热重载文件监听
│   └── ui/
│       ├── diag-logic.js              # 配额耗尽预测与纯格式化共享逻辑
│       ├── sidecar/                   # Antigravity 原生 Sidecar Web UI（html / css / js）
│       ├── diag-ui.css                # 兼容旧版 (<6.2.0) 弹窗样式
│       └── diag-ui.js                 # 兼容旧版 (<6.2.0) 弹窗前端（v6.2.0+ 自动退出）
└── tests/                             # Node 内置 test runner 单测集
```

---

## 合规边界与免责声明

- 本扩展严格保持**本地只读 + 纯诊断展示**：不修改客户端安装包与代码签名，不拦截、代理或篡改任何模型请求，不触发自动对话或绕过配额限制，不读取或导出 OAuth 凭据。
- 配额进度条通过只读遍历前端 React Fiber 读取宿主已加载的服务接口展示，若客户端大版本重构内部服务命名可能阶段性不可用（此时本地 SQLite 诊断与计价功能仍正常运行）。
- 费用估算基于公开或用户自定义的 API 参考单价与本地 Token 统计换算，仅作趋势与损耗对比参考。本项目按「现状（AS IS）」以 MIT 协议开源提供。
