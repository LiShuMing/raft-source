# muse / grok bot 调研 + 基于当前 raft-agent 设计的迭代路径

> **调研受限说明**：本机**无外网**（WebSearch 工具不可用、WebFetch 被策略拦、curl 到公网全 `000`）。
> 因此调研基于**本机已有的权威清单**：`~/xwork/agentsview/docs/internal/session-format-sources.md`
> （`agentsview` 是这台机器上的 agent 会话分析工具，它逐条记录了各 agent 产品的会话格式与**上游仓库固定提交**）。
> 下面的产品定位来自该清单，**不是我的印象**。

---

## 一、调研结论：这两个是**编码 agent CLI**，与 Claude Code / Codex 同类

### 1. Muse Code（`muse`）—— **Meta 的产品**

| 项 | 事实 | 来源 |
|---|---|---|
| 归属 | **Meta**（文档 `dev.meta.ai/docs/muse-code`；SDK `github.com/meta-models/muse-code-sdk`） | 清单 `## Muse Code` 节 |
| 分发 | **闭源二进制** | 同上（`no-public-source`） |
| 会话存储 | 每会话一个**append-only 事件日志**：`~/.local/share/muse/sessions/YYYY/MM/DD/<session-id>/session.jsonl` | 同上 |
| **子 agent** | `<session-dir>/subagent/<child-id>/session.jsonl`（**已观测到一层**） | 同上 |
| **审批流** | 会话目录里有 `approval-review/` 日志 | 同上 |
| 工具产物 | `tool-outputs/`、SQLite 边表、`session-index.db` | 同上 |
| 对话事件 | `started`（含 prompt）/ `model_response_created` / `reasoning_summary_committed` / `assistant_message_committed` / `assistant_tool_calls_committed` / `tool_result_batch_committed` / `model_completed` | 同上 |
| **模型配置** | 有 `run.model.configured` 记录 | 同上 |

### 2. Grok Build（`grok`）—— **xAI 的产品**

| 项 | 事实 |
|---|---|
| 上游 | `github.com/xai-org/grok-build`（Rust 实现：`crates/codegen/...`） |
| 会话 | JSONL 适配器 + storage reducer；有 `session` 用户指南 |
| **子 agent** | 三种原生 child kind，保留 `subagent`，`grok:<parent-id>` 形式 |
| **headless 模式** | 有专门文档；`PromptContext.is_non_interactive` 区分交互/非交互 |
| **通知/扩展** | `extensions/notification.rs`（notification schema） |
| 协议 | ACP session impl（`acp_session.rs`、`spawn.rs`） |

**⇒ 共同点（也就是你说的"特质"）**：**会话持久化 + 子 agent + 工具调用 + 审批/通知 + 模型可配**。
这两家和 Claude Code / Codex 是**同一类产品**：**装在机器上的编码 agent CLI**。

---

## 二、关键发现：**raft 现有设计已经是这类 app 的 ~80%**

这不是客套——逐条对上（都能在源码里核）：

| 这类 app 需要的能力 | raft 现在有没有 | 在哪 |
|---|---|---|
| **驱动多种 agent CLI** | ✅ **已有**，而且驱动清单里**就有 grok** | `packages/daemon/src/drivers/`（claude / codex / **grok** / gemini / kimi / opencode / pi …），注册表 `drivers/index.ts:50` |
| 会话/子会话 | ✅ 一个 agent 一个 live runtime session；消息面（thread/DM）持久 | `manual/agent-knowledge/agent-status.md:40-48` |
| 工具调用 + 审批 | ✅ MCP 工具 + **Action Card**（人工确认后才提交） | `manual/agent-knowledge/action-cards.md`、`managedMcpTools.ts` |
| **模型可配置** | ✅ **部分**：agent 有 `model` / `runtime` / `reasoning_effort` / `runtime_config`；且**运行时差异被数据化成契约** | `schema.ts:969-975`；`packages/runtime-form`（`contract:generate` + `released/*.json`） |
| 凭据管理 | ✅ **已有**：凭据走代理，不由 agent 直接持有 | `agentCredentialProxy.ts` |
| 个人助理归属 | ✅ **已有**：RFC 074 §2 `assistant_owner_user_id` + identity borrowing | `assistantService.ts` |
| 跨会话记忆 | ✅ `MEMORY.md`（平台管理） | `startupMemoryBlock.ts` |
| **独立打包成 app** | 🚧 **正在做** | `STANDALONE.md` + @Codex1 在做的 standalone 构建/发行包 |

**⇒ 所以迭代的本质不是"造一个新 app"，而是把 raft 已经具备的能力**收成一个**面向单机/个人的发行形态**，
并补上两块现在最弱的：**用户自带 API 配置**与**对本机已有 agent 工具的自动发现**。

---

## 三、迭代路径（对着你说的两条要求）

### 要求①：**可配置的 API**

现在：模型来自**运行时上报**（`runtimeModels/oarListModels.ts` 从运行时拿模型列表），**密钥走代理**，
用户**不能直接配 endpoint/key**——这正是要补的。

建议按"**配置即契约**"的路子做（复用已有机制，不新造）：
1. **扩展 `runtime-form` 契约**，加一组 `provider` 配置项（base_url / api_key 引用 / model 名 / 额外 header）。
   *理由：运行时差异已经数据化在这套契约里，新增配置项是**加数据**而不是**加分支**——这正是它当初的设计目的。*
2. **密钥只存引用，不落明文**：沿用 `agentCredentialProxy` 的模式——配置文件里放**凭据引用**，
   真实值进安全存储（本机已有 `~/.agent-client-sdk/.../tokens_secure.db` 这类先例）。
3. **注入点的选择**（二选一，成本不同）：
   - **a. 走运行时环境变量**：把 `BASE_URL`/`API_KEY` 注入到 runtime 进程（改动最小，复用现有 `envVars` 字段 `schema.ts:975`）；
   - **b. 走驱动层**：在 driver 里按 provider 组装启动参数（更干净，但要按 runtime 各写一遍）。
   *我建议先 a 后 b：a 能最快验证"用户自带 API 能跑通"，b 是收敛形态。*

### 要求②：**机器上已有的 agent 工具**

现在：**已经是这个架构**——按 runtime 一个 driver，`CreateAgentDialog` 里**只显示该机器上探测到的 runtime**。
要补的是**发现与引导**：
1. **运行时探测**要能报告"装了哪些 CLI、版本、是否已登录"（现在只报存在的 runtime）；
2. **未登录时的引导**：类似已有的 `agentLogin` 流程，把"如何登录这个 CLI"做成可执行指引；
3. **能力差异要露出**：不同 runtime 支持的工具/审批/子 agent 不同，应**从 `runtime-form` 生成 UI**，而不是硬编码。

### 建议的最小迭代顺序（每步都能独立验证）
1. **先做"用户自带 API 跑通一条链路"**（要求①的 a 方案）——最小闭环，能立刻验证；
2. **再做运行时探测增强**（要求②的 1、2）——让 app 在陌生机器上可用；
3. **最后把 `runtime-form` 扩成 provider 契约**并让 UI 由契约生成——收敛形态，避免分支蔓延。

---

## 四、边界与待确认

- **调研基于本机清单**（无外网）。清单里 **Muse Code 是闭源二进制**，其磁盘格式是**第三方观测**拼出来的
  （清单自己标注 `no-public-source`），所以"Muse 的确切功能列表"我**只能说到"从会话记录能推断出的行为"**
  （子 agent、审批、模型配置），**不能声称读完过 Meta 的官方功能文档**。
- **需要你确认**：你说的 "muse / grok bot" 是否就是 **Muse Code（Meta）** 与 **Grok Build（xAI）**？
  若是，我可以继续按上面第三节往下细化到"改哪些文件"；若你指的是别的产品（同名很多），给我路径我重新调研。
- **我没有改任何代码。**