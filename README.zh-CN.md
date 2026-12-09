# nooa-context（NOOA Context）

[English](./README.md) | 简体中文

面向 **Google Antigravity IDE / Antigravity 2.0** 的零外部依赖、缓存安全型模型自主上下文治理与量化遥测插件，致敬英伟达 **NOOA**（`NVIDIA-NeMo/labs-OO-Agents`）及论文 *"Letting Models Manage Their Own Context: Where We Stand"*（`arXiv:2611.34147`）。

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

支持的环境变量：`NOOA_CTX_MIN_ACTIVE_TOKENS`、`NOOA_CTX_ENVELOPE_TOKENS`、`NOOA_CTX_MODEL_WINDOW`、`NOOA_CTX_DELTA_VAR_TOKENS`、`NOOA_CTX_TOOL_VELOCITY_TOKENS`、`NOOA_CTX_DUP_RECLAIM_TOKENS`、`NOOA_CTX_MIN_COLD_RECLAIM_TOKENS`、`NOOA_CTX_TTL_SECONDS`（`auto` 或秒数）、`NOOA_CTX_COOLDOWN_TURNS`、`NOOA_CTX_MAX_RETRIES`、`NOOA_CTX_CACHE_HIT_WATERMARK_PCT`、`NOOA_CTX_PAUSED`、`NOOA_CTX_LANG`、`NOOA_CTX_DB_PATH`。

## 致谢与开源鸣谢

- **NVIDIA NOOA 与论文（`arXiv:2611.34147`）**：[NVIDIA-NeMo/labs-OO-Agents](https://github.com/NVIDIA-NeMo/labs-OO-Agents) —— *"Letting Models Manage Their Own Context: Where We Stand"* 启发了本项目的模型自主水位感知、里程碑归档回溯与净窗检查点接力架构。
- **Antigravity-Context-Window-Monitor（MIT）**：[AGI-is-going-to-arrive/Antigravity-Context-Window-Monitor](https://github.com/AGI-is-going-to-arrive/Antigravity-Context-Window-Monitor) —— 量化遥测层（`lib/breakdown.mjs` 与 `sidecars/telemetry/`）改编并精简自其 MIT 授权的轮次缓存诊断、上下文构成拆解与侧边栏服务模式，同时主动裁除了配额轮询、CDP 注入、VSIX 打包、Swarm 追踪与全局规则编辑器，确保与 `agy-powertools` 等插件零冲突共存。详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

## 安装方式

环境要求：**Node.js `>= 22.13.0`**（使用内置免实验参数的 `node:sqlite`）。

### 方式一：直接克隆至插件目录（macOS / Linux / Windows 通用）

```bash
git clone https://github.com/luw2007/nooa-context.git ~/.gemini/config/plugins/nooa-context
```

### 方式二：本地工作副本软链接（macOS / Linux 开发调试）

```bash
git clone https://github.com/luw2007/nooa-context.git
ln -sfn "$(pwd)/nooa-context" ~/.gemini/config/plugins/nooa-context
```

### 运行自检测试

```bash
cd ~/.gemini/config/plugins/nooa-context
npm test
```

安装完成后，Antigravity 会自动加载 MCP 工具集（`nooa-context_nooa`）、`PreInvocation` 钩子、技能（`/nooa-context`）以及右侧辅助栏的 `NOOA Context` 遥测面板。

## 开源许可

[MIT](./LICENSE)
