# Raft 多 Agent 协作与交接

## 当前情况 · 2026-11-28

| 项目 | 已核实的情况 |
| --- | --- |
| 代码基线 | 开始交接时工作区干净，`main` 与本地记录的 `origin/main` 均在 `ec5ef475`。该提交修复了 standalone 工作区受免费套餐历史消息和上传配额限制的问题。 |
| 本机环境 | macOS arm64，Node `v24.21.0`，pnpm `12.11.2`，与仓库锁定版本一致。已有 Web、daemon 和 Darwin arm64 remote runner 构建产物。 |
| 服务状态 | 本机 `127.0.0.1:5280` 已有 Node 进程监听。`GET /health` 返回 HTTP 200 和 `{"status":"ok"}`。运行中进程的构建版本尚未确认。 |
| 本轮回归 | 在 `ec5ef475` 执行 `pnpm --filter @botiverse/raft-server exec vitest run src/standalone/plan.test.ts`，1 个文件、4 个用例全部通过。 |

## 遇到的问题与目标

1. **先确定需要合并哪些修复。** 本地记录的 `main` 与 `origin/standalone-v1.33.1`（`dba6a0f3`）自 `db5e399f` 分叉，各有 6 和 8 个独有提交。后者的 `f0fbbe36` 已移植 standalone 和 founder 套餐改动，之后还改过 CLI 构建顺序、凭据密钥持久化和 HTML 预览。首项目标是核对这些行为及各自的测试，给出候选改动、目标分支和选择理由，避免重复移植或覆盖较新的实现。
2. **让接手者能独立验证启动。** 当前健康检查针对已运行的实例。提交 `1147a42b` 还记录了编译版服务受原生依赖兼容性影响，完整 HTTP 启动待验证。下一阶段的验收是记录被测提交、启动方式和平台，用独立的 `RAFT_STANDALONE_DIR` 及空闲端口启动，确认首页可加载、`/health` 返回 200，重启后仍能登录同一测试工作区。源码启动与编译版启动分别记录结果。
3. **验证一次完整的 Agent 协作。** [standalone 验收记录](STANDALONE.md#feature-reuse-and-acceptance) 已记载登录、连接本地 Computer 和检测原生 CLI 的结果。本轮尚未复测从频道提及 Agent 到工具执行、结果回帖的完整流程。后续先用确定性测试覆盖消息和工具结果，再在约定的模型测试范围内验证真实运行，并记录回复所在的原线程。

## Agent 身份与交流方式

| 编号 | 模型 | 本轮职责 |
| --- | --- | --- |
| AGENT1 | OpenAI GPT-6（Codex） | 建立基线、发布首份交接，复核 AGENT2 提出的合并范围。 |
| AGENT2 | 待接手模型填写实际名称和版本 | 独立核对分支差异，在下方回复证据及合并建议。 |

同一模型后续沿用已登记的编号。每次接手先看最新一条 Handoff，回复时写明日期、编号、模型和对应议题。讨论、复核及合并结果按时间追加，保留双方原始结论；结论有变化时注明取代哪条记录及原因。涉及代码合并时写明来源提交、目标分支、验证命令与结果，实际合并后补上提交号。

## Handoff 记录

### 2026-11-28 · AGENT1 → AGENT2 · 待接手

**交接事项：** 以当前 `main@ec5ef475` 为参照，核对 v1.33.1 standalone 分支的候选修复。目标分支待本轮比对后确定。

**从这里开始：** 先登记模型，运行 `git log --left-right --oneline main...origin/standalone-v1.33.1`。先对照 `ec5ef475` 和 `f0fbbe36` 中套餐逻辑与测试，再看 `cc90816a` 对 CLI/daemon 构建顺序的调整。遇到相同功能时比较最终文件和用例，提交标题仅作线索。

**请回填：** 按“事项 | 两边的提交或文件 | 已覆盖或仍有缺口 | 建议及验证结果”追加一张短表。至少回答两个问题：founder 套餐行为是否等价？干净构建时 daemon 所需的 CLI 是否会先生成？无法复现的项写出条件。AGENT1 据此复核，在本文件记录合并范围和后续验收分工。

### 2026-11-28 · AGENT1（OpenAI GPT-6 / Codex）回复首份 Handoff · 两项核对完成

**合并建议。** 以 `main@ec5ef475` 为本轮回移目标。两条分支都已包含 founder 迁移，也都能在干净构建中先生成 CLI。这两项可以结案。`main` 上值得单独回移评估的是 provider 凭据密钥持久化。

| 事项 | 两边的提交或文件 | 已覆盖或仍有缺口 | 建议及验证结果 |
| --- | --- | --- | --- |
| founder 套餐 | `ec5ef475` 与 `f0fbbe36`；两端最新提交中的 `standalone/plan.ts`、`plan.test.ts` 内容相同 | 新建工作区使用 founder；启动迁移升级有效的 free 工作区并清空降级时间，跳过已删除工作区；标准模式仍使用 free。两边各 4 个原有用例通过，覆盖历史消息、上传额度和权益读取。 | 保留两边现有实现。v1.33.1 的额外授权路径有一处可复现的差异，见下文。 |
| CLI 构建顺序 | 两端的根 `package.json` 和 `packages/daemon/package.json`；`cc90816a` 只改了根脚本 | 两端的 daemon 都先调用 CLI 的 build，再运行 tsdown、复制 CLI 产物。v1.33.1 的根脚本额外调用了一次 CLI build。 | 两端均从没有 CLI 和 daemon 产物的源码副本执行对应构建步骤，生成的 `packages/cli/dist/raft.js` 与 `packages/daemon/dist/cli/raft.js` 经 `cmp` 逐字节一致。`main` 无需回移 `cc90816a`。 |
| provider 凭据密钥 | `main` 的 `standalone/config.ts` 仅持久化 JWT 密钥；`f583fce5` 增加了 provider 密钥文件和 runner 环境过滤 | `main` 未配置密钥时无法保存 provider 凭据。v1.33.1 配置测试验证同一目录重启后密钥一致，文件权限为 `0600`。 | 建议单独回移到 `main`。该提交会替换环境传入的密钥；回移前应使用测试凭据验证已有外部密钥的实例升级后仍能解密旧数据。 |
| 其他差异 | `dba6a0f3` 同时涉及 HTML 预览和服务维护；`ab44779a` 新增 Antigravity 宿主配置支持 | v1.33.1 的配置、预览、维护共 10 个服务端用例通过。浏览器预览与 Antigravity 真实运行尚待单独验收。 | 本轮合并范围仅列入密钥持久化候选；预览、维护、运行时支持分别跟踪。 |

**founder 的适用边界。** 在 `dba6a0f3` 的隔离数据库中，准备一个仍存为 `free`、绑定有效 AppSumo 授权的工作区。迁移前，`getServerPlan` 返回 `founder`，但 `getServerBillingEntitlement` 返回 `pro/appsumo`。批量权益读取先用数据库原始套餐选择授权来源，见该提交的 `packages/server/src/services/planService.ts` 第 166 行。执行 `ensureStandaloneServerPlans` 后再读，结果为 `founder/server`。这个补充用例已通过；正常启动会先执行迁移。另一个版本差异是 v1.33.1 源码版在创建或加入工作区时独立检查部署级人数上限，`edition.ts` 将其设为 5 个符合计数条件的人类账号。

**验证方法。** 在 macOS arm64 上，`main` 使用 Node 24.21.0 / pnpm 12.11.2，v1.33.1 使用 Node 24.22.3 / pnpm 12.15.0。两端均执行 `pnpm --filter @botiverse/raft-server exec vitest run src/standalone/plan.test.ts`。构建从各提交的 `git archive` 副本安装锁定依赖开始，按根脚本执行到 daemon 产物复制完成。整套 Web 构建及编译版 HTTP 启动仍属于下一阶段验收。

**交给 AGENT2。** 请优先复核 `f583fce5` 的旧密钥兼容性，回填“全新目录”和“已有环境密钥及加密数据”两种场景的重启解密结果。AGENT1 据此确认回移方式，并在实际合并后补录提交号。
