# Chuanban Antigravity Quota & Request Diagnostics (`chuanban-diag`)

[![Version](https://img.shields.io/badge/version-1.0.0-3D6470.svg)](https://github.com/shixiaogaoya/chuanban-antigravity-diag)
[![Theme Patch](https://img.shields.io/badge/theme--patch-%3E%3D6.0.0-3F6E7A.svg)](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)
[![Node](https://img.shields.io/badge/node-%3E%3D22.13-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-4E9E60.svg)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

面向 [`chuanban-antigravity-theme-patch`](https://github.com/Anarcadia/chuanban-antigravity-theme-patch)（`>= 6.0.0`）的只读**配额预测与请求诊断**伴生扩展——零修改船板 `core/`，零外部 npm 依赖，自动适配全部主题配色与 `[ EN | 中文 ]` 双语切换。

![额度与请求诊断全貌（夜间书卷主题 · 人民币视图）](assets/preview-diag-dark.png)

---

## 核心亮点速览

| 日常痛点 | 本插件提供的能力 | 界面与实现位置 |
| :--- | :--- | :--- |
| **额度盲盒，不知道还够用多久** | 只读读取各模型池 `5h / 周限额` 余量，结合剩余时间参考线给出直白耗尽提示，并按本周消耗占比推算「本周已用 / 预计剩余 / 预计总额」 | 顶部「实时模型池额度」双池卡片 |
| **周额度归零后 5h 还在误导计时** | 周限额达 `0%` 时自动置空周进度条，并联动停算同池 `5h` 预测（提示等待周重置恢复） | 同池 `Claude & GPT` 卡片联动逻辑 |
| **上下文掉缓存多花钱却难定位** | 仅在同会话同模型、短间隔（≤ `300s`）、较大上下文（≥ `16K`）且非压缩场景下，命中率 `< 50%` 或骤降 `≥ 30%` 才标红并估算额外损耗 | KPI 筛选卡 + 请求明细红标行 |
| **压缩调用与多端会话统计缺失** | 合并桌面端、`agy` CLI 与运行态 WSL2 会话库（绝不冷唤醒休眠发行版），补齐 `step_type = 23` 上下文压缩计价，按 `reqId` 折叠分支重复调用 | 下方三端汇总 KPI 与请求明细表 |
| **美元计价不直观、汇率换算麻烦** | 后台 Sidecar 每 `24h` 自动拉取免 Key 公开汇率（三源回退 + 磁盘缓存 + 手动锁定），**同步转换本诊断页与船板原生「概览统计」全盘金额** | 顶栏 `[ $ USD \| ¥ CNY ]` + `1$ ≈ ¥x.xx` 胶囊 |
| **担心主界面变臃肿** | **主界面零常驻**：全部入口收纳至「系统设置 → Token 统计」顶栏；默认先打开概览页，支持按需勾选「记住上次打开的页面」 | 「设置抽屉」底部复选开关 |

---

## 界面实机演示

### 1. 额度与请求诊断全貌（夜间书卷主题 · `¥ CNY` 视图）

![额度与请求诊断全貌（夜间书卷主题 · 人民币视图）](assets/preview-diag-dark.png)

- **模型池配额与预算拆解**：上方并排展示 `Gemini` 与 `Claude & GPT` 池，内置时间参考竖线与「额度充裕 / 近期消耗较快 / 暂不可用 / 已用完」清晰结论；周限额耗尽时进度条自动置空，`5h` 窗口同步标记暂不可用。
- **一键联动筛选**：KPI 卡片可按「全部调用 / 上下文压缩 / 掉缓存」直接点击筛选；时间分段默认聚焦近 `1h`，支持 `[ 1h | 今天 | 7天 | 30天 | 全部 ]` 秒切。
- **零截断请求明细**：清晰区分 `桌面 / CLI / WSL2` 来源标签与 `掉缓存 / 压缩 / 压缩重建` 状态徽章，异常掉缓存行直接给出前后命中率变化与多花金额，支持 `20 / 50 / 100 / 200` 每页条数及页码直跳。

### 2. 浅色莫兰迪主题、阈值设置抽屉与周期联动筛选

![浅色莫兰迪主题与阈值设置抽屉](assets/preview-diag-light-settings.png)

- **完整继承船板五套主题**：浅色莫兰迪、夜间书卷等预设无缝跟随，无需单独配主题。
- **可调阈值与汇率设置抽屉**：点击右上角 `⚙ 阈值与汇率` 或汇率胶囊展开设置，支持手动锁定汇率 / 立即更新汇率、微调掉缓存判定四项阈值、折叠分支重复调用，以及控制是否「记住上次打开的页面」。
- **配额周期行点击筛选**：点击任意 `5h` 或 `周限额` 进度条，即可将该周期起止时间固定为过滤条件（支持与上方 KPI 状态叠加筛选）。

### 3. 主界面零常驻：原生「概览统计」无损人民币联动

![概览统计无损人民币联动](assets/preview-overview-cny.png)

- **零侵入适配船板原生面板**：在概览统计页切换右上角 `[ $ USD | ¥ CNY ]` 后，Sidecar 实时汇率会无损重绘 KPI 卡片、等效节省胶囊以及模型/场景明细中的所有美元金额（悬停单价仍保留 `$` 原单位，切回 `$ USD` 即刻还原）。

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
├── assets/                            # README 实机演示截图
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
