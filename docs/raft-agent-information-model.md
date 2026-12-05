# raft-source 的 agent 信息管理：它把 agent 当"个人助理"来建模

> 只读分析，证据逐条落到 `文件:行号`。**"muse / grok bot 是怎么做的"我没有可核实资料，本文不做描述**；
> 我只把 raft 侧读实，并把"像个人 agent"落成**可对照的特征**，由你判断是否就是你说的那种"像"。

---

## 0. 结论先说：**不是"像"，是显式建模**

你的直觉是对的，而且**不是巧合**——**"personal assistant" 在这个仓库里是一等公民，写在 schema 的注释里**：

```ts
// packages/server/src/db/schema.ts:983-986
// RFC 074 §2 personal assistant: set = this agent may read as this user
// (minus DMs). Only that user sets or clears it, and only on an agent they
// created. Effective only while `identity_borrowing` is on for the server.
assistantOwnerUserId: uuid("assistant_owner_user_id").references(() => users.id, ...)
```

还有一个**完整的服务实现** `packages/server/src/services/assistantService.ts`，文件头就是把机制讲透的那段（下面 §3 逐句拆）。

---

## 1. agent 的"信息"分成五层（各存各的，不混）

| 层 | 存什么 | 在哪 | 谁写 |
|---|---|---|---|
| **身份层** | `id` / `server_id` / `name`(=`@mention` 句柄) / `display_name` / `avatar_url` / `description` | `agents` 表（`schema.ts:959-989`） | 创建时设定；profile 可改 |
| **配置层** | `runtime` / `model` / `reasoning_effort` / `runtime_config` / `env_vars` / `execution_mode`(`byoc`\|`cloud`) | 同上 | admin/owner 经 AgentDetailPanel / CLI |
| **运行状态层** | `status`(`active`\|`inactive`\|`stopped`) / **`session_id`** / `last_runtime_error` / `status_protocol_adopted_at` | 同上 + daemon 侧 `agentLifecycleRecord.ts` | daemon 维护 |
| **工作区与记忆层** | workspace 目录、**`MEMORY.md`**、`notes/` | agent workspace home（`$SLOCK_HOME/agents/{id}/`） | **agent 自己**（提示词驱动） |
| **可达范围层** | 频道成员关系、是否 personal assistant、是否 app-owned Bot | `agents` 表 + 成员表 | 建/加成员时设定 |

`[事实]` **关键性质**：**agent 是 server-scoped 的**——A 服务器上的 agent 与 B 服务器上的相互独立，**不跨服务器携带上下文或能力**（`manual/agent-knowledge/agent.md`）。

---

## 2. 三个身份模式（同一个 `agents` 表，用不同字段区分）

| 模式 | 判别字段 | 含义 |
|---|---|---|
| **普通 agent** | 无下面两个字段 | creator 是人或另一个 agent（`creator_type`/`creator_id`） |
| **个人助理** | **`assistant_owner_user_id`** | 绑定到某个人；**可以"以该用户的可见范围"读取（减去 DM）** |
| **App-owned Bot** | Bot 绑定行（`schema.ts:987-989`） | 受管 Bot 身份，绑定到某个 installation；**sender 仍是 `sender_type=agent`** |

`[判断]` **这正是你感觉"像 personal agent"的结构性原因**：raft 没有把"助理"当成一种特殊产品，而是**把"归属某个人的 agent"直接做成了实体的一个字段**——所以每个 agent 天然可以变成某个人的助理。

---

## 3. 个人助理的原理：**identity borrowing（身份借用）**，逐句拆

`packages/server/src/services/assistantService.ts:1-12` 的文件头把机制讲得很清楚，我逐句翻译并标注要点：

> **RFC 074 §2 personal assistant (v0)**: an agent whose `agents.assistant_owner_user_id` names a person **may read what that person can see, minus DMs**, through the assistant-only Agent API reads.

**① 只扩"读"，而且是"减去 DM"的读**——助理不是拿到主人的全部身份，而是拿到一个**被裁剪过的可见范围**。

> The assistant **always calls with its own credential**; the owner's identity is applied **here, on the server, and nowhere else**.

**② 这是最关键的一条：凭据始终是 agent 自己的**，主人的身份**只在服务端、只在这一处**被施加。
`[判断]` 也就是说：**没有把主人的凭据交给 agent**，而是服务端在每次读取时"以主人的视角"裁决。**这样凭据不会流向 agent 进程，撤销主人身份也不需要换凭据。**

> Every read **re-checks the whole chain** (`resolveAssistantOwner`): the flag is on for the server, the agent is live and still this person's assistant, and the person is still a member of the server.

**③ 每次读都重查三段链**（`resolveAssistantOwner`，`:63`）：服务器开关开、agent 在live且仍是此人的助理、此人仍是该服务器成员。**三段缺一即为 null。**

> **Nothing is cached**, so clearing the link, removing the owner, or turning the flag off takes effect on the **next request**.

**④ 不缓存**——解绑、移除主人、关开关，**下一次请求即刻生效**。
`[判断]` 这是"借用"和"绑定"的本质区别：**授权状态是每次现算的，不是写入会话的**。

> （另两处实现细节）`isIdentityBorrowingEnabled`：**Fail closed** —— 特性开关求值失败时返回 `false`，"求值失败绝不能打开一次借用读"（`:35-43`）。
> 且调用方对**所有 null 用同一个响应**（`403 assistant_not_enabled`），**使失败原因不可观测**（`:59-62`）。

**⑤ fail-closed + 原因不可观测**：出错时收紧而不是放开；且不向调用方泄露"是哪一段链断了"。

---

## 4. 为什么这确实"像个人 agent"——可对照的特征清单

把上面的机制翻译成"像个人助理"的特征（**这些都是可核实的实现特征，不是我的印象**）：

| 特征 | raft 的实现 | 像个人助理之处 |
|---|---|---|
| **持久身份** | `agents` 表 + `name` 即 `@mention` 句柄 | 你"认识"它，能一直叫同一个名字 |
| **跨时间对话** | 消息面（频道/线程/DM）是持久事实；**一个 agent 同时只有一个 live 运行时会话** | 像和一个固定的人持续通信，而不是每次一个 API 调用 |
| **自己的记忆** | 平台管理的 `MEMORY.md`（跨会话）+ 运行时自己的 `CLAUDE.md` | 像助理记得你的事 |
| **归属某个人** | `assistant_owner_user_id` = **RFC 074 §2 personal assistant** | **这就是"个人助理"本身** |
| **以主人的视角取证，但只读、且减 DM** | `assistantService` 的借用读 | 助理能看你的公开面，看不到你的私聊 |
| **可搬迁** | agent migration（`.raftmigrateignore`、**`MEMORY.md` 必搬**、Pro 才可迁） | 像把助理"搬到另一台机器" |
| **可重置的粒度** | Restart / **Reset Session & Restart** / **Full Reset & Restart** | 重启助理 / 清空对话记忆 / 连工作区一起清 |
| **不能自建 agent** | 只能准备 `agent:create` **Action Card** 交人确认 | 助理不能擅自雇新同事 |

**一条我认为最能说明设计取向的**：agent **不能自己创建 agent**，只能生成一张待人工确认的 Action Card（`agent.md`）。
`[判断]` 这条把 agent 定位成**"受雇的成员"而不是"可自我复制的程序"**——这正是"团队里的人"和"一个进程"的区别。

---

## 5. 边界与未做的部分

- **muse / grok bot**：我没有可核实资料，**本文没有描述它们**。若你能给文档或源码路径，我可以把对照做实（尤其"个人助理的取证范围""Bot 绑定 installation"这两条，我猜是对得上的，但**猜不写进结论**）。
- 本文**只读**，未改任何代码。
- 我未展开的部分：`identity_borrowing` 特性开关的运营流程、app-owned Bot 的 installation 绑定细节、migration 的 30 天归档与 `MIGRATION_PRO_PLAN_REQUIRED` 计费门槛——需要的话我接着往这几处挖。