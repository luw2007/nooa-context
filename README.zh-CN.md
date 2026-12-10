# nooa-context（NOOA Context）

[![CI](https://github.com/luw2007/nooa-context/actions/workflows/ci.yml/badge.svg)](https://github.com/luw2007/nooa-context/actions/workflows/ci.yml) ![Node](https://img.shields.io/badge/node-%3E%3D22.13.0-339933?logo=node.js&logoColor=white) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE) ![Zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)

[English](./README.md) | 简体中文

面向 **Google Antigravity IDE / Antigravity 2.0** 的零外部依赖、缓存安全型模型自主上下文治理与量化遥测插件，致敬英伟达 **NOOA**（`NVIDIA-NeMo/labs-OO-Agents`）及论文 *"Letting Models Manage Their Own Context: Where We Stand"*（`arXiv:2611.34147`）。

<table>
  <tr>
    <td align="center"><img src="./assets/sidecar-session.png" alt="NOOA Context 会话遥测侧边栏" width="320" /><br /><sub>当前会话水位、缓存命中趋势与 100 格请求构成</sub></td>
    <td align="center"><img src="./assets/sidecar-global.png" alt="NOOA Context 全局缓存收益视图" width="320" /><br /><sub>全局缓存命中 ROI 与跨会话巡检</sub></td>
  </tr>
</table>

## 核心设计理念

- **模型自主治理优于外框强行截断**：不再依赖僵化的固定轮次摘要或盲目截断工具输出，而是通过轻量上下文工具集（`nooa_status`、`nooa_archive`、`nooa_retrieve`、`nooa_checkpoint`）配合客观、非阻塞的物理信号与完整的**语义否决权**，把何时归档、何时接力的决策权交还给模型。
- **适配云端前缀缓存经济学**：原版 NOOA 的历史中段编辑依赖本地推理引擎的后缀键值缓存复用（如 SGLang）；而云端大模型接口仅支持前缀缓存，篡改中段历史会直接击穿整段后缀缓存。`nooa-context` 将该范式转化为**严格只追加主轨迹**（稳态命中率 `>=95%`）、外置 SQLite 全文检索工作记忆，以及高收益净窗重置（`/compact` 或零推理交接包新开对话）。详见 [docs/CACHE_ANALYSIS.md](./docs/CACHE_ANALYSIS.md)。
- **清晰的生态职责边界（管会话生命周期，不抢单步工具拦截）**：
  - 上游检索精简（`agy-fast`、`argo`）、`PreToolUse` 入站守卫（`context-mode`、`agy-tune`）与命令输出压缩（`rtk`）负责约束*单步*输入输出体积。
  - `nooa-context` 严格不介入 `PreToolUse` 拦截，专注负责**会话级生命周期与缓存成本治理**：真实 `transcript.jsonl` 账单归因、阶段里程碑归档，以及何时继续、归档或干净切换窗口。

## 为什么选择 `nooa-context`？

- **无冲突自由组合**：与 `context-mode`、`agy-powertools`、`agy-fast`、`rtk` 完全正交，零钩子冲突。
- **零前缀缓存击穿**：主会话全程保持只追加（稳态缓存命中率 `>=95%`），在起效门槛以下与冷却退避期内完全静默（返回 `{}`）。

## 系统架构

```mermaid
flowchart LR
  IDE["Antigravity IDE"] -->|"PreInvocation"| Hook["hooks/pre-invocation.mjs"]
  IDE -->|"MCP stdio"| MCP["server.mjs"]
  IDE -->|"Aux pane"| Sidecar["sidecars/telemetry/server.mjs"]
  Hook --> Lib["lib/*.mjs engines"]
  MCP --> Lib
  Sidecar --> Lib
  Lib -->|"read-only"| Transcript[("transcript.jsonl")]
  Lib --> Store[("nooa-context.db + settings.json")]
  Hook -.->|"relay"| LS["Local Antigravity language server"]
  MCP -.->|"relay"| LS
  Sidecar -.->|"relay"| LS
```

1. **遥测、多轨识别与动态缓存有效期引擎（`lib/transcript.mjs`、`lib/breakdown.mjs`、`lib/ttl-estimator.mjs`）**：解析 `transcript.jsonl` / `transcript_full.jsonl`，精确还原 `activeContextTokens = input_tokens + cache_read_tokens`、双模型编排（规划轨 / 执行轨）与模型切换归因、基于历史样本加权保序回归（PAV）的分模型缓存有效期自动估算、带行号区间感知的重复文件读取检测，以及按模型窗口上限缩放的五分类与分工具占用拆解。
2. **右侧辅助栏量化遥测面板（`sidecars/telemetry/`）**：零依赖 Antigravity 侧边栏应用，仅挂载于右侧辅助栏（不占用左侧主导航栏），提供预算概览卡片、实时缓存倒计时胶囊、双轴交互趋势图、百格窗口点阵图、中英文独立界面切换（自动识别系统语言）、五套开源配色方案（自动跟随宿主深浅色主题）、全局与单会话独立策略配置，以及单次请求明细下钻检索。
3. **可配置非阻塞治理钩子（`hooks/pre-invocation.mjs`、`lib/config.mjs`）**：在起效门槛（`minActiveTokens`）以下与冷却期内保持静默；仅在跨过软提醒线（`envelope_notice`）或缓存自然过期且存在可回收冗余（`cold_window_piggyback`）时追加非阻塞提示，内置事务中途语义否决规则、重试上限与零推理离线交接包兜底。
4. **内置数据库归档与检查点存储（`lib/store.mjs`）**：基于 Node.js 内置 `node:sqlite`（WAL 模式），存储提醒响应状态、带标签与行号指针的里程碑摘要（优先使用 FTS5 全文检索，在未编译 FTS5 的 Node 发行版上自动回退为多词相关性匹配），以及自动合并全部历史归档的检查点。
5. **MCP 工具服务（`server.mjs`）**：暴露 `nooa_status`、`nooa_archive`、`nooa_retrieve` 与 `nooa_checkpoint` 四个工具。

## 零令牌斜杠指令

在聊天输入框中直接触发右侧面板的三项核心动作，由 `PreInvocation` 本地拦截执行，**消耗 0 模型令牌**（同时支持 `/nooa-context`、短别名 `/nc` 及斜杠胶囊格式；`compact` 与 `export` 在 macOS、Windows、Linux 下自动复制到系统剪贴板）。

| 完整指令 | 短别名 | 对应面板按钮 | 执行动作 |
| :--- | :--- | :--- | :--- |
| `/nooa-context new` | `/nc new` | `新开对话` | 本地生成合并历史归档的零推理交接包，并调用 `ConversationService/CreateConversation` 拉起干净新会话 |
| `/nooa-context compact` | `/nc compact` | `/compact` | 复制带交接保留要求和现有 NOOA 回查索引的宿主 `/compact` 指令 |
| `/nooa-context export` | `/nc export` | `导出` | 导出并自动复制完整的阶段交接文档 |

斜杠钩子与侧边栏复制按钮共用一套摘要指令；可选的「热窗压缩建议」仅在侧边栏缓存仍热时提示一键复制 `/compact` 或新开对话，不自动发送消息。压缩仍由 Antigravity 执行，NOOA 只指定优先保留什么。接力与导出在本地生成、不调用模型：近期用户原话和运行结果可回查会话日志，检查点和归档是历史证据，不是新增授权。

## 策略预设与配置项

支持通过右侧面板设置弹窗（全局默认或当前会话独立覆盖）、`settings.json` 或环境变量配置：

| 预设档位 | 起效门槛（`minActiveTokens`） | 软提醒线（`envelopeTokens`） | 归档步长（`deltaVarTokens`） | 工具增速 / 重复读取 / 冷却轮数 / 冷窗最低冗余 |
| :--- | :--- | :--- | :--- | :--- |
| `tight`（省流精控） | `120K` | `180K` | `30K` | `8K/轮` · `4K` · `5 轮` · `18K` |
| `balanced`（平衡推荐，默认） | `250K` | `350K` | `50K` | `12K/轮` · `8K` · `8 轮` · `30K` |
| `relaxed`（长程免扰） | `300K` | `460K` | `80K` | `20K/轮` · `15K` · `12 轮` · `50K` |

支持的环境变量：`NOOA_CTX_MIN_ACTIVE_TOKENS`、`NOOA_CTX_ENVELOPE_TOKENS`、`NOOA_CTX_MODEL_WINDOW`、`NOOA_CTX_DELTA_VAR_TOKENS`、`NOOA_CTX_TOOL_VELOCITY_TOKENS`、`NOOA_CTX_DUP_RECLAIM_TOKENS`、`NOOA_CTX_MIN_COLD_RECLAIM_TOKENS`、`NOOA_CTX_TTL_SECONDS`（`auto` 或秒数）、`NOOA_CTX_COOLDOWN_TURNS`、`NOOA_CTX_MAX_RETRIES`、`NOOA_CTX_CACHE_HIT_WATERMARK_PCT`、`NOOA_CTX_PAUSED`、`NOOA_CTX_LANG`、`NOOA_CTX_DB_PATH`、`NOOA_CTX_AUTO_ARCHIVE_ON_RELAY`、`NOOA_CTX_AUTO_COMPACT`、`NOOA_CTX_AUTO_COMPACT_MODE`、`NOOA_CTX_AUTO_COMPACT_PROFILE`、`NOOA_CTX_AUTO_COMPACT_MIN_TURNS`、`NOOA_CTX_AUTO_COMPACT_MAX_IDLE_SEC`。

环境变量会覆盖 Sidecar 或 `settings.json` 中的值（优先级：环境变量 > 单会话设置 > 全局 `settings.json` > 默认值）。

- `NOOA_CTX_AUTO_ARCHIVE_ON_RELAY`: 布尔值，默认 `false`；Sidecar 接力成功后归档源会话（仅限全局）。
- `NOOA_CTX_AUTO_COMPACT`: 布尔值，默认 `false`；启用热窗压缩建议，不会自动发送消息。
- `NOOA_CTX_AUTO_COMPACT_MODE`: `auto`（默认）或 `manual`。
- `NOOA_CTX_AUTO_COMPACT_PROFILE`: 仅用于 `auto` 模式，根据缓存 TTL 推算阈值。可选 `aggressive`、`balanced`（默认）或 `conservative`。
- `NOOA_CTX_AUTO_COMPACT_MIN_TURNS`: 仅用于 `manual` 模式：距上次压缩至少经过的轮数，范围 `1`–`100`，默认 `6`。
- `NOOA_CTX_AUTO_COMPACT_MAX_IDLE_SEC`: 仅用于 `manual` 模式：仍视为热窗的最长空闲时间，范围 `60`–`86400` 秒，默认 `1800`。

布尔值支持 `true/false/1/0/yes/no/on/off`。

`NOOA_CTX_DB_PATH` 指定 SQLite 数据库路径。未设置时，若 `PLUGIN_DATA` 的目录名匹配本插件 `plugin.json` 的 `name`（或 `nooa-context` / `agy-powertools-mods-nooa-context`），则使用 `$PLUGIN_DATA/nooa-context.db`。否则按 `antigravity`、`antigravity-ide`、`antigravity-cli` 顺序查找，使用第一个已存在的 `~/.gemini/<产品>/plugin_data/<插件目录名>/nooa-context.db`；均不存在时使用 `~/.nooa-context/nooa-context.db`。

## 致谢与开源鸣谢

- **NVIDIA NOOA 与论文（`arXiv:2611.34147`）**：[NVIDIA-NeMo/labs-OO-Agents](https://github.com/NVIDIA-NeMo/labs-OO-Agents) —— *"Letting Models Manage Their Own Context: Where We Stand"* 启发了本项目的模型自主水位感知、里程碑归档回溯与净窗检查点接力架构。
- **Antigravity-Context-Window-Monitor（MIT）**：[AGI-is-going-to-arrive/Antigravity-Context-Window-Monitor](https://github.com/AGI-is-going-to-arrive/Antigravity-Context-Window-Monitor) —— 量化遥测层（`lib/breakdown.mjs` 与 `sidecars/telemetry/`）改编并精简自其 MIT 授权的轮次缓存诊断、上下文构成拆解与侧边栏服务模式，同时主动裁除了配额轮询、CDP 注入、VSIX 打包、Swarm 追踪与全局规则编辑器，确保与 `agy-powertools` 等插件零冲突共存。详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

## 安装方式

环境要求：**Node.js `>= 22.13.0`**（使用内置免实验参数的 `node:sqlite`）。

### 方式一：通过 GitHub Release 固定归档包安装（推荐，含 SHA-256 校验）

从 [Releases](https://github.com/luw2007/nooa-context/releases) 下载 `nooa-context-<version>.tgz` 与 `SHA256SUMS`，校验摘要后解压到平级插件目录（切勿解压到 `agy-powertools/` 内）：

```bash
shasum -a 256 -c SHA256SUMS
mkdir -p ~/.gemini/config/plugins/agy-powertools-mods-nooa-context
tar -xzf nooa-context-<version>.tgz --strip-components=1 -C ~/.gemini/config/plugins/agy-powertools-mods-nooa-context
```

### 方式二：直接克隆至插件目录（macOS / Linux / Windows 通用，兼容 Agy Powertools 伴生识别）

```bash
git clone https://github.com/luw2007/nooa-context.git ~/.gemini/config/plugins/agy-powertools-mods-nooa-context
```

### 方式三：本地工作副本软链接（仅限 macOS / Linux 本地开发调试）

> 说明：Agy Powertools 伴生扫描器出于安全设计会跳过符号链接；若需在 Powertools 伴生目录中识别，请使用方式一或方式二（普通目录）。

```bash
git clone https://github.com/luw2007/nooa-context.git
ln -sfn "$(pwd)/nooa-context" ~/.gemini/config/plugins/agy-powertools-mods-nooa-context
```

### 运行自检测试（仅 `git clone` 安装）

Release 归档包为保持精简不含 `tests/`；如需运行完整自检测试，请使用 `git clone` 目录执行：

```bash
cd ~/.gemini/config/plugins/agy-powertools-mods-nooa-context
npm test
```

安装完成后，Antigravity 会自动加载 MCP 工具集（`agy-powertools-mods-nooa-context_nooa`）、`PreInvocation` 钩子、技能（`/nooa-context`）以及右侧辅助栏的 `NOOA Context` 遥测面板。

## 排障

- 如果 `node:sqlite` 不可用，请用 `node --version` 检查版本；需使用 Node 22.13.0 或更高版本。
- 在 Node 22 上，`ExperimentalWarning: SQLite is an experimental feature` 是正常提示。
- 缺少 FTS5 时，归档检索会自动使用 `LIKE`。
- 低于 `minActiveTokens`、处于冷却期或设置了 `NOOA_CTX_PAUSED=true` 时，钩子会保持静默。
- 如果 Sidecar 设置保存后未生效，请检查是否有环境变量覆盖了该设置。
- Linux 剪贴板需要 `wl-copy`、`xclip` 或 `xsel`。
- 在浏览器中调试界面：运行 `node sidecars/telemetry/server.mjs`，然后打开 http://127.0.0.1:8766 。可用 `PORT` 更改端口；只接受带该端口的 `127.0.0.1` 或 `localhost` Host 请求头。
- 要查找数据目录，请参照[配置项](#策略预设与配置项)中 `NOOA_CTX_DB_PATH` 的路径解析顺序；状态文件与数据库位于同一目录。

## 运行时范围、权限与网络披露

- **注册的扩展组件**：
  - **MCP 服务**：`agy-powertools-mods-nooa-context_nooa`（`server.mjs`，本地 stdio）。
  - **钩子（Hook）**：`PreInvocation`（`hooks/pre-invocation.mjs`）。
  - **侧边栏（Sidecar）**：右侧辅助栏（`AUX_PANE`）遥测面板（`sidecars/telemetry/server.mjs`），前端采用安全 DOM API 渲染（无 `innerHTML` / `eval`）。
  - **技能与规则**：`/nooa-context`（`skills/nooa-context/SKILL.md`）与 `rules/AGENTS.md`。
- **只读访问的本地目录**：
  - Antigravity 会话日志（`~/.gemini/<产品>/brain/<conversation-id>/.system_generated/logs/transcript*.jsonl`，支持 `AGY_HOME` 与 `ANTIGRAVITY_APP_DATA_DIR`）。显式 `nooa_status.transcript_path`、Hook `transcriptPath` 与 `conversationId` 解析均**严格沙箱限制**在 Antigravity `brain/` 目录内，仅允许读取 `transcript.jsonl` 或 `transcript_full.jsonl`，拒绝路径穿越与符号链接逃逸（同目录存在 `transcript_full.jsonl` 时优先读取）。
  - 全局与工作区规则（`~/AGENTS.md`、`~/.gemini/GEMINI.md`、工作区 `AGENTS.md` / `GEMINI.md`、已安装插件的 `rules/`），以及技能文件（`~/.agents/skills`、`~/.gemini/skills`、`~/.gemini/config/skills`、`~/.gemini/antigravity-cli/skills`、工作区 `.agents/skills`、已安装插件的 `skills/`）。读取技能文件以提取前置元数据，用于静态前缀令牌归因；`AGY_HOME` / `AGY_AGENTS_HOME` 可覆盖全局根目录。
  - 工作区 Git 状态：生成零推理交接包时，若会话记录涉及单一本地 Git 仓库，插件会执行只读命令 `git --no-optional-locks -c core.fsmonitor=false -C <repoRoot> status --short --branch`。
  - **绝不修改** `app.asar`、Antigravity 客户端安装文件、`agy-powertools/` 目录文件，也**绝不读取或导出**系统钥匙串与 OAuth 凭据。
- **写入的本地目录**：
  - 状态存放在数据库所在目录（`$PLUGIN_DATA`、`~/.gemini/<产品>/plugin_data/<插件ID>/` 或 `~/.nooa-context/`），包括 `nooa-context.db`（及 SQLite WAL/SHM 文件）、`settings.json`、`ttl-history-cache.json`、`slash-dedup.json`、`recovery/` 与 `relay-bridge/`。`NOOA_CTX_DB_PATH` 可指定默认目录之外的位置。
  - **外部写入（严格限制在 `brain/` 内）**：`nooa_checkpoint.artifact_dir` 写入 `<artifact_dir>/scratch/nooa-context-checkpoint.md`；宿主提供合法 `brain/` artifact 目录时，`/nc export` 与 `/nc new` 失败回退写入 `<artifactDirectoryPath>/scratch/nooa-context-export.md`，否则回退写入数据库旁的 `recovery/<conversation-id>.md`。超出 Antigravity `brain/` 目录或通过符号链接逃逸的路径会被拒绝（`nooa_checkpoint` 报错拒绝；Hook 导出/回退改写至插件数据目录 `recovery/`）。这些文件包含对话衍生内容，可能覆盖同名文件，卸载插件/数据目录时不会自动删除。
  - 斜杠命令可能通过 `pbcopy`、`clip`、`wl-copy`、`xclip` 或 `xsel` 将导出/恢复文本或压缩命令复制到系统剪贴板。
- **网络访问**：
  - **零外网请求**，不连接任何外部域名，不静默下载或执行远程代码。
  - 所有语言服务请求均通过 `node:http`（`agent: false`）直连回环字面地址（`127.x.x.x`、`[::1]` 或固定映射到 `127.0.0.1` 的 `localhost`），绕过 `HTTP_PROXY` / `NODE_USE_ENV_PROXY` 环境变量代理，仅放行 4 个 `ConversationService` RPC 方法，带有限超时且拒绝重定向。非法地址在发起请求或发送 CSRF 请求头前即被拒绝。对 `ANTIGRAVITY_LS_ADDRESS` 的请求用于会话列表/详情读取、接力新开会话及可选的源会话归档；宿主提供的 CSRF token 仅保留于内存。接力会将上下文交给宿主，其模型调用/网络行为不属于本插件「零外网请求」的承诺范围。
  - 独立运行的 Sidecar 仅监听 `127.0.0.1`，并校验本地 `Host` / `Origin` 请求头。

## 卸载

1. 移除 `~/.gemini/config/plugins/agy-powertools-mods-nooa-context`（若此前按旧目录安装，一并移除 `~/.gemini/config/plugins/nooa-context`）。
2. 如需同时清除数据，可按[配置项](#策略预设与配置项)中的路径解析顺序找到并删除 `nooa-context.db` 所在目录。该目录还包含 `settings.json`、`ttl-history-cache.json`、`slash-dedup.json`、`recovery/` 和 `relay-bridge/`。
3. 如需清除外部写入，请检查并备份曾使用的 artifact 目录，仅删除本插件生成的 `scratch/nooa-context-checkpoint.md` 与 `scratch/nooa-context-export.md`；删除插件/数据目录不会删除这些文件，不要删除其他 artifact。若剪贴板中有敏感导出文本，也请清空。
4. 重启 Antigravity。

[参与贡献](./CONTRIBUTING.md) / [安全政策](./SECURITY.md) / [更新日志](./CHANGELOG.md)

## 开源许可

[MIT](./LICENSE)
