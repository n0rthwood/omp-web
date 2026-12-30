# Smart TODO v2 任务文档（#209）

最后更新：2026-12-30
分支：`feature/omp209-smart-todo-v2`（`/home/joysort/omp/ompweb-omp209`）
用途：把已经讨论确定的结论集中在这里，作为后续实现和验收的清单。

---

## 0. 已确定的产品原则

1. Smart TODO 的目标是**复杂长任务的工作结构**：防止主模型在细碎执行中偏离顶层目的，不是“把关顾问”。
2. 任务树的主要输入来自主模型；专家（judge）只对单一技术问题做判断，判断逻辑要能说服主模型。
3. 角色化模型配置：
   - 快档默认 `@smol,@default`，专家档默认 `@task,@default`；
   - 配置是逗号分隔的 fallback 链，可填角色或显式 `provider/model`；
   - 测试时显式指定模型，正式运行复用 omp 的 `modelRoles`；
   - 不要写死模型。
4. 主任务模型：正式运行用 omp 的 `default`；测试时可指定 DeepSeek 4。
5. 插件做法可以接受：Smart TODO 作为 omp-web 宿主内置扩展发布，不需要单独安装。
6. 人只处理真正需要人决策的事；agent 能做的事不要问人。
7. **只允许一个主线**。主人临时问的非主线问题进入 BTW 旁线，用快模型快速调研后带回；只有主人明确说“改主线”时才提升为主线。
8. 归档/截断只作用于“喂给模型的投影”，**不能删除人类可看的完整历史**。
9. 所有 UI/评审/任务输出跟随用户语言（中文提问 → 中文标题、理由、问题）。
10. 评审和快速判断要显示单次 walltime。

---

## 1. 存储架构：完整持久存储与模型投影分离

### 现状问题

- 当前 `state` 同时承担：
  - 持久状态（journal 的 `smart-todo-state`）；
  - 主对话上下文（`smart-todo:context` 的 recap）；
  - judge 输入（`renderFull(state)`）；
  - UI 数据（`/api/sessions/[id]/smart-todo`）。
- `MAX_STATE_BYTES = 48 KiB` 和 `MAX_VERDICTS = 12` 直接修改 state：
  - 已关闭叶子节点被 `archiveClosed()` 删除，只剩父节点 `archived` 计数；
  - 旧 verdict 被 `shift()` 删除，findings 也丢；
  - UI 只看最新 state，所以人类历史也一起消失。
- journal 里还有旧快照，但当前代码没有把完整历史作为正式数据提供给 UI。

### 目标

**第一层：Smart TODO 自己的持久存储（完整、按 session、只追加）**

- 每个 session 一个目录：`~/.omp/agent/smart-todo/<sessionId>/`
  - `events.jsonl`：追加式事件日志；
  - `snapshot.json`：物化状态，可从事件重建。
- 保存完整内容，不截断：
  - 所有节点（含已关闭、已废弃、归档），完整 title/purpose/acceptance/evidence；
  - 所有子代理报告全文、caveats、discoveries；
  - 所有 verdict 完整 reasoning/findings/耗时/模型/调用次数；
  - 所有 owner 问题与回答、owner 消息、progress 事件；
  - 派发记录（agent、工具、运行状态、起止时间）；
  - 语言、主线/旁线状态。
- fork/branch/reset 跟随 session 与分支；旧 journal 的 `smart-todo-state` 做一次迁移/回填。
- UI/API 只读这个存储，支持分页/搜索/展开历史。

**第二层：喂给模型的投影（按受众和预算生成，不持久化历史）**

- `buildProjection(store, audience, budget)`：
  - `main`：目标、开放需求、开放主线节点、开放 owner 决策、当前 focus、最近 1–2 条 verdict 摘要、最近报告摘要、归档/旧评审计数；
  - `stop` / `acceptance` / `requirement` / `audit` / `triage`：各自只拿需要的材料；
  - 超预算按优先级裁剪，并输出“还有 N 项历史，可用查询工具读取”；
  - 投影不写回存储。
- `smart-todo:context` 只发送投影；`renderFull` 只用于诊断/显式查询。
- 模型需要旧信息时，通过显式工具/命令按 id 读取。

### 验收

- 连续跑 100+ 节点、50+ verdict 后，UI 仍能看到全部历史；
- 模型上下文有硬上限，超限只裁剪投影，不丢存储；
- 重启后能从事件重建完整状态；
- fork 后的新 session 不串旧历史，原 session 历史仍完整。

---

## 2. 人机交互（P0）

### 2.1 Owner 决策成为一等交互

现状：`DecisionCard` 只是预填 `/smart-todo answer d1 `；空答案/忙时提交无可见错误；回答不是 journal 的 `role:"user"` 消息；不触发主模型继续；面板刷新靠 15 秒轮询/信号，可能延迟很久。

要做：

- 面板内直接输入/选选项/提交，不再依赖斜杠命令预填；
- 提交走专用 API/宿主命令，成功后立即：
  - 聊天区出现用户确认条（optimistic）；
  - 大纲出现用户条目；
  - 面板把 d1 从 open 移到 answered；
  - SSE 事件 `smart-todo:state-changed` 立即刷新所有面板；
  - 触发主 agent 继续（把 answer 放进 resume context），而不是只改状态；
- 空答案、重复回答、忙时提交都有明确错误，不静默；
- 自由文本回复匹配 open decision 时，提供“这是对 d1 的回答？”确认，或明确提示用面板；
- `/smart-todo answer` 保留兼容，但不是主路径。

验收：点提交后 1 秒内面板、聊天区、大纲同步，agent 恢复。

### 2.2 自由文本 / steer 必须可见、可恢复

现状：

- `handleSteer()` 故意不创建乐观气泡；消息只在 queued 小条里，消费后消失；
- 正常靠 SSE `message_end` 插入气泡并刷新大纲；漏事件时页面不显示；
- `handleSteer` 没有 `promptId`/客户端 id 回执，失败/排队状态不明确。

要做：

- 发送时立即插入 optimistic 用户消息，带状态：`发送中 → 已排队 → 已送达`；
- 给 steer 增加客户端 id / promptId，宿主回执对应消息；
- 排队消息既在 queue 小条里，也在聊天区显示“排队中”；
- SSE 漏事件时从 journal/状态接口恢复；
- outline 在发送/送达/失败时都刷新；
- 未送达时明确显示失败并恢复文本，不静默消失。

验收：运行中发“做到哪里了”，1 秒内聊天区和大纲出现；断网/重连后消息仍在。

### 2.3 进度汇报与“对主人说话”的通道

现状：109 会话 journal 里 119 条 assistant 消息是 tool-only，只有 1 条有文本；outline 把 `smart-todo:context` 等也映射成 system；主模型没有定期向人汇报的要求。

要做：

- 插件生成确定性 `smart-todo:progress` 事件（不调模型）：
  - 触发：`agent_end`、节点 done/blocked、报告入库、focus 变化、运行中每 45 秒/每 5 轮有变化；
  - 内容：目标、本轮完成、进行中、需要你决定、下一步。
- `outlineRole()`：
  - `smart-todo:progress` → `progress` 行；
  - `smart-todo:owner` / `smart-todo:answer` → `owner`/`user` 行；
  - `smart-todo:context`（display:false）→ 不进大纲；
  - 工具行折叠显示数量与首尾工具名。
- 主 agent 提示词要求：停下/切换 focus 前用 3 行写“已完成/正在做/需要你决定或下一步”。
- 面板增加“进度/动态”时间线，与任务树并列。

验收：2 分钟没有最终文本的长跑，大纲至少有 progress 行；不再只有自言自语和工具。

### 2.4 单主线 + BTW 旁线

- 状态中明确唯一 `mainline`。
- 主人临时问的非主线问题进入 `btw`：
  - 不进入主线任务树；
  - 不阻塞 stop 闸门；
  - 用快档模型做快速调研，结果作为旁线结论卡片；
  - 面板“旁线（n）”折叠区可查看。
- 只有主人明确说“改主线/按这个方向做”时，才把 btw 提升为主线，原主线降为支线；写审计记录。
- 进度卡只报主线变化 + 旁线计数。
- 提示词明确：不要自行把旁线并入主线。

 验收：旁线问题不改变主线树和完成判定；主人说改主线后正确切换。

### 2.5 `/smart-todo goal` 后应显式开始

现状：

- `/smart-todo goal <objective>` 在 `runCommand` 里只做：打开开关、激活工具、`update(init)`、`seedLedger()`、显示卡片；
- 它不调用 `triggerTurn`，也不发送 prompt，所以不会启动模型回合；主模型要等用户再发一条普通消息（例如“开始”）才会拿到 `smart-todo:context` 并开始工作。
- 这与“goal 写完就激活并开始”的直觉不一致，用户会以为插件坏了。

要做：

- 增加显式 `/smart-todo start`（或在 UI 提供“开始”按钮），用于开始/继续当前主线；
- 建议 `/smart-todo goal` 默认直接触发一次开始（`triggerTurn`），并保留 `--no-start` 或先审阅地图的模式；
- 开始前如果还没有任务树，先让 ledger judge 产出要求/任务，再触发主模型；
- 开始动作写一条用户/系统可审计记录，避免用户不知道是否已开始。

验收：执行 `/smart-todo goal ...` 后无需再发“开始”即可进入第一轮；若选择不自动开始，面板明确显示“已设置目标，等待开始”和开始按钮。

---

## 3. 运行语义与工具权限（P0）

### 3.1 区分“进行中”和“子代理真的在运行”

现状：`status=in_progress`、`reportState=running`、宿主 job 三套语义被 OR 混在一起；`t4` 没有子代理在跑也显示运行中；底部“运行中 2”找不到人。

要做：

- 节点增加 dispatch 状态：`running | awaiting_report | done | lost`；
- `in_progress` 只表示“已认领/开始”，不等于运行中；
- 只有 `dispatch.state === "running"` 才显示脉冲、计入“运行中”、进入“只看运行中”过滤；
- `awaiting_report` 显示琥珀色“等待报告”；
- `in_progress` 但没有子代理时显示“已开始 · 无子代理”；
- 底部状态栏显示“运行中 N · 待报告 M”，点击可定位具体节点；
- 进度文案改成“已关闭 X/Y（另有 N 已归档）”；
- 明确顺序：主线单一 focus；子任务默认顺序/依赖，除非显式标 parallel；面板显示“当前焦点 / 下一步 / 为什么”；如果保留主模型自由选择，要标明“不是自动队列”。

验收：`t4` 这种父节点 in_progress、子节点全 pending 不再算运行中；运行中数量与真实子代理一致。

### 3.2 主对话不能被 `wait` 长时间阻塞（当前讨论的问题）

现状与代码机制：

- `wait` 是一个会阻塞的 tool：`execute()` 等待 `#blockUntilWake`，主 agent 在 tool 返回前不会开始下一轮模型调用。所以主对话（大脑/判断者）会停在 wait 里。
- `wait` 标记为 `interruptible = true`；agent loop 在工具执行期间监听 steering 队列，收到 steer 时会 abort 这个 wait（`TOOL_INTERRUPT_ABORT_REASON`），然后 wait 返回 `Wait interrupted by message.`，steer 在批次边界注入。
- 但只有 **steer** 会打断 wait；**follow-up** 不会，它要等当前 turn 结束。如果 UI 发送的是 follow-up（或 steer 路径/SSE 漏事件），用户会感觉被阻塞。
- 109 会话 `01a2c6a0-...` 的 journal 证据：
  - 12:55:15 assistant 调 `wait`；
  - 12:57:55 用户 steer “你总结一下…”；
  - 12:57:54.665 toolResult `Wait interrupted by message.`；
  - 12:58:46 assistant 文本回复。
  - 说明 wait 在 steer 到达时确实被打断，但 assistant 还要 51 秒做 `smart_todo view` + 思考 + 生成；UI 又没及时显示用户消息，造成“消息被阻塞很久”的体验。
- 另外，模型会连续调用 wait（第一次 5 秒空闲窗口，然后再次 wait 最长 4 分钟/30 分钟），这会把主对话持续占住，不适合作为 Smart TODO 的默认行为。

要做：

- 主对话（brain/judge）默认不调用长 `wait`；子代理结果走异步自动送达（`async-result`）或短时间有界等待；
- Smart TODO 检测主对话进入长 wait 时提示/中断，或提供“异步等待子代理”机制让模型先做独立工作；
- 确保 UI 的“引导”一定走 steer（不是 follow-up），并在发送瞬间显示 optimistic 气泡 + 排队状态；
- 如果用户确实用 follow-up，UI 要明确标注“后续消息，等当前回合结束才送达”，不能让人误以为立即生效；
- 修复 steer 的 SSE/journal 恢复（见 2.2）；
- 验收：wait 运行中发 steer，消息 1 秒内可见；wait 在 1–2 秒内返回 interrupted；主对话不连续长时间停在 wait；follow-up 有明确语义提示。

### 3.3 派发工具权限与 owner 判定

- `taskItems()` 保留 `agent` 字段；
- 验证/编辑/构建/部署类节点必须用有 shell 的 `task` 子代理；`scout` 只能只读核查，不能声称已验证；
- scout 做验证时 block 或强警告，并在任务树标“未执行验证”；
- 提示词明确工具选择；
- owner_need 传入环境/权限上下文（是否测试机、agent 是否有 sudo、目标是否生产），要求 judge 判 owner 时必须说明“agent 为什么做不了”；
- 测试 LXC 部署若 agent 有权限应判 gap，不是 owner；
- 报告 `completed` 不等于 `verified`，验收要看实际命令结果。

 验收：scout 验证被拦住/标注；t65 这类测试 LXC 部署不再误问 owner。

### 3.4 主对话编排提示（不做工具拦截/串行强制）

现状：

- `RULES` / `CONTEXT_GUIDE` 已有“hold the goal、delegate detail work with task、weigh judge reasoning”的软提示；
- 但没有在 Smart TODO 返回结果时明确提醒主进程：优先派发子代理、把要求和上下文写清楚；
- 目前不打算做工具调用拦截、工具白名单或串行强制（按负责人 2026-12-30 决定）。

要做：

- 在任务返回 / Smart TODO 结果注入时增加一条清晰的编排提示：
  - 提醒主进程使用 `task` 派发子代理；
  - 写清楚要求、上下文、验收标准、目标节点 `node:<id>`；
  - 只有少数确实需要主进程直接判断/整合/汇报的情况才自己处理；
  - 不要自己接管子代理的执行工作。
- 保留现有 `RULES`、`DELEGATE_RULE`，但让“派发子代理”的提醒在每次任务返回时可见，而不是只在 continue context 出现；
- 不做 `bash/edit/write` 的 tool_call 拦截、工具白名单、也不强制一次只派一个任务；这些以后如需要再单独评估。

验收：主进程在收到子代理报告/任务结果时能看到“派发子代理、写清要求和上下文”的提示；不改变现有工具权限和并行能力。

### 3.5 任务树层级：根级任务的后继不应平铺在 t0 下

现状：

- `followUpParent()`（`plugins/smart-todo/src/state.ts`）对 `task` 类型的节点使用 `node.parentId`，对 `subgoal`/`goal` 使用节点自身；
- 所以根级 task（例如 t8 “提交 PR 并合并，汇报”，父节点 t0）的报告 caveats/discoveries、验收 gap 会生成在 **t0 下**，而不是 t8 下；
- stop 检查的 gap 默认也挂在 t0；未绑定派发默认挂 focus，再退回 t0；
- 结果就是 t62、t66、t67、t69… 这些后继任务全部平铺在顶层，看起来像“t8 以后都在顶层”。

目标：

- 后继任务应挂在有意义的子项目/子目标下面，而不是全部堆在 t0；
- 任务树要能表达“t8 的 PR/集成/验证后续”属于 t8 这个工作块；
- 不重编号已有 `tN`，只调整新节点的父节点/展示归属。

要做：

- 候选节点创建时优先继承来源节点的语义父级：如果来源是根级 task，且有多个 caveat/discovery/验收 gap，自动把它提升为子目标（或创建一个子目标容器）并把后继挂进去；或者允许 `followUpParent` 直接挂到来源 task 下，并明确 task 可成为父节点；
- 主模型/判官创建 gap 时可以指定 `parentId`；`applyGap` 应尊重该字段，而不是只用默认父级；
- stop 检查的 gap 优先挂到当前 focus/相关子目标，不是无脑 t0；
- UI 对“根级 task 的后继”显示来源关系（from t8），并提供移动到子目标的操作；
- 已归档节点不重新挂载，只影响新节点。

验收：根级任务的 caveats/discoveries/验收 gap 不再全部出现在 t0 顶层；能在对应子项目/子目标下展开看到；已有 t 编号保持稳定。

### 3.6 规划本身需要审查：根节点必须有理由，后继要归位

术语约定：这里的 task/subtask 是**根据目标制定的工作任务**，不是 agent `task` 派发出来的子代理任务；一次派发可以对应一个计划任务，两者不要混。

现状：

- 初始计划由主模型调用 `smart_todo init/add` 建立；未写 `parentId` 默认挂 `t0`；
- 未绑定派发默认挂 focus，再退回 `t0`；
- 报告 caveats/discoveries、验收 gap、stop gap 由 judge/报告自动生成候选或 proposed 节点，也按 `followUpParent` 挂载；
- 没有独立的“规划审查”：没有要求说明“为什么这个任务在根节点下”，也没有检查根节点是否其实属于某个子项目/阶段；
- 结果：t1–t8 是主模型最初规划的阶段，关系清楚；t62+ 很多是根级任务（t86、t65、t64、t2 等）的后继，因为 `followUpParent` 把 task 的后继挂到其父级 t0，全部平铺在根下，看起来像新根任务，实际上不属于根级工作；
- 主模型创建根级任务时也没有 `rationale` 字段，无法判断它为什么在根下。

目标：

- 初始计划按阶段组织，根级节点必须是**阶段/子目标**，并给出为什么在根节点的理由；
- 普通任务应挂在对应阶段下；报告/验收/stop 产生的后继优先归到来源任务/阶段，不直接堆到 t0；
- 规划完成后先由独立 judge 审查任务树结构，再开始执行；执行中发现新问题时允许调整，但要记录原因和变更。

要做：

- 节点增加规划理由字段（如 `whyHere` / `planRationale`）和可选的 `dependsOn`；
- 主模型规划时每个根级节点必须写“为什么在根级、属于哪个阶段/需求、依赖什么”；
- 新增 `plan` 审查（快档/专家档均可）：
  - 检查根级节点是否都有明确阶段理由；
  - 检查是否把子任务/后续误挂到 t0；
  - 检查是否有重复、遗漏、顺序/依赖冲突；
  - 输出 `accept / revise` 和具体修改建议，主模型决定接受或说明拒绝理由；
- `followUpParent` 改为优先挂来源节点/最近阶段，不再把 task 后继一律上浮到 t0；已有节点不重编号；
- `applyGap` 尊重 judge 指定的 `parentId`；stop gap 优先挂当前 focus/相关阶段；
- 面板显示根节点“规划理由”，并在结构被调整时显示变更记录；
- 初始规划审查通过后，`/smart-todo goal` 可以直接开始（见 2.5）。

验收：根级节点都有可读的“为什么在根级”；根级任务的后继不再平铺到 t0；规划审查能发现并拦住“根下堆一堆无理由任务”的树。

---

## 4. 面板与评审渲染（P1）

### 4.1 PC 弹窗尺寸

- 当前 `.stodo-popover` 宽度 `min(760px, 100vw - 24px)`，高度 `min(76vh, 680px)`，内部滚动 `min(62vh, 540px)`；
- 改为约 80% 可用视口：`width: min(80vw, 1200px)`，`max-height: 80dvh`；内容区 flex 滚动；移动端保持 `100vw - 16px`。

### 4.2 每次评审/快判显示 walltime

- `SmartTodoVerdict` 增加 `wallMs`、`calls`、`parallel`、`partial`、`lagMs`；
- `Finding` 增加单次调用 `ms`；
- verdict 头显示 `⏱ 38.4s · 14 问 · 并行×4`，与 journal 时间戳区分；
- 聚合页显示 p50/p95 和 blocking 主代理时间。

### 4.3 评审统计结构化渲染

- `Finding` 增加 `type`（requirement/audit/owner_need/scope）；
- 三段式表格/芯片：
  - 要求核对：R1/R2…、状态、理由；
  - 方法审计：M1–M7、通过/不适用/缺口、理由；
  - 需要主人：问题、为什么、选项/建议；
- 颜色/图标：绿✓、红✗、琥珀?、accent👤、灰—；
- `0 requirement checks` 改成“本次未涉及要求核对”，不是一串英文 stats；
- `required/not required/for the owner` 也用统计块；
- 原始 reasoning 默认折叠。

### 4.4 M1–M7 语义

- audit 输出增加 `applicability: applies | not_applicable`：
  - 不适用 → `— 不适用：理由`；
  - 适用无问题 → `✓ 已核对，无问题`；
  - gap → `✗ 发现缺口`；
  - owner → `👤 需要主人`。
- M1–M7 中文名 + tooltip：
  - M1 实测对象、M2 成本核算、M3 双边对比/一致性、M4 负面结论复核、M5 范围覆盖、M6 自报未完成项、M7 可用交付物。
- `none` 不再单独裸露。

### 4.5 归档与评审历史 UI

- UI 显示：
  - “共 N 次评审 · 最近 12 条”，可加载更早；
  - “已归档 50 个（完成 3 / 废弃 47）”，可展开只读历史；
  - 同一节点多次验收默认只显示最新，历史折叠；
  - `t3/t5` 缺号标注“已归档”，不重编号。
- 所有历史来自第 1 节的完整存储，不依赖 state 的 12 条窗口。

### 4.6 跟随用户语言

- 记录 session 语言（最新 owner 消息检测：中文/英文/阿拉伯文）；
- 所有 judge prompt 明确“用该语言写自由文本”；
- 任务标题、需求、verdict 理由、owner 问题跟随用户语言；
- M1–M7 名称 UI i18n；
- 历史 verdict 不回译，新 verdict 带 language 字段。

### 4.7 `Target` 标题 bug

- `dispatchTitle()` 优先 `item.name`；
- 跳过 `Target/Context/Goal/Task/Objective/Scope...` 这类脚手架标题和以冒号结尾的标题行；
- 取第一条实质内容；
- fallback `Delegated task`；
- 补测试 `# Target\n核查 X` → `核查 X`；
- 要求派发写 `node:<id>` 绑定。

### 4.8 已结束分组渲染

已修复：展开“已结束 N 项”后，已结束子项应渲染在该分组行**下方**（作为其子组），不再按原子节点顺序出现在上方。修复在 `components/SmartTodoTree.tsx`，回归测试在 `components/SmartTodoPanel.test.mjs`。

---

## 5. 实施顺序

1. 存储拆分（完整持久存储 + 模型投影）；
2. Owner 决策 + steer 可见性 + wait/主对话阻塞修复；
3. 进度事件与大纲；
4. 主线/BTW；
5. 运行语义；
6. 工具权限/owner 判定；
7. 面板尺寸、walltime、评审渲染、历史、语言、标题 bug。

## 6. 当前未决/待验证

- 专家配置：快档 `@smol,@default`，专家档 `@task,@default`；测试显式指定，正式复用 omp 配置。
- 反例误判：先补 `i2` / `v` 数据，再按技术方案修 judge（audit gap 走 owner_need、scope supersession、不能静默截断、`cannot_tell` 不直接阻断）。
- 独立评审报告已在 `.scratchpad/review-209.md`；评审阻断项已修（`8859b96`），新一批改动仍需评审。
- 109 当前 `0.5.90+dev209.4`；任务 A/B 尚未重新开跑。
