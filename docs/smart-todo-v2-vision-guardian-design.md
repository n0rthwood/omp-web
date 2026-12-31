# Smart TODO v2：Vision Guardian 设计（评审修订版 v3）

日期：2026-12-30
分支：`feature/omp209-smart-todo-v2`
评审对象：109 会话 `01a2c7d6-3016-7231-8e02-74b2f77ea0e3`
修订依据：独立 reviewer 两轮评审（v1 BLOCKED：B1–B6、S1–S6；v2 BLOCKED：P1-1–P1-7、P2 项）

---

## 0. 本版（v3）解决的问题

v2 保留的产品方向（Vision Guardian、每次业务事件 reconcile、owner 线程、完成协议、分阶段实施）不变。本版专门补协议：

1. **消除完成协议死锁**：区分 `readyToSummarize / summaryPending / completed / summaryFailed`；明确 completionVersion、t0 关闭、native Goal 完成时机。
2. **逐项验证记录**：不再只加 `failedTests`，为每条 requirement 冻结验证记录，定义不同需求类型的负面结果处理。
3. **异步判断补判协议**：按判断类型绑定依赖版本；过期只审计；仍存在的未验证义务必须重新入队；partial/final 同一 judgement ID；超时/失败释放 in-flight。
4. **有限预算状态机**：每个真实 owner 输入/目标变化开启一个自动推进周期，记录预算、无进展、重试、已发送动作；改写文字/同义 gap 不算进展；给出状态转换表。
5. **owner 权限全路径迁移**：列出所有写入/消费路径；混合 verdict 保留来源和全部义务；`explicit_authorization` 必须引用 owner 原文和动作范围；judge 不能成为授权来源。
6. **控制状态接入真实输入生命周期**：输入接收与目标执行解耦；新输入先使旧自动推进失效；暂停只能明确恢复/授权解除；区分取消/记录/停止派发/继续执行。
7. **先解决原始数据采集**：报告 preview 不等于全文；定义 raw/summary/full 可用性、身份、提交顺序、降级与 `unavailable`。
8. **修正 109 事实**：16:49 不是首次开始；d8/d9 同意在 v26/v27 之后；18:03 有第二次 VNC 重新加载；18:13–18:28 是 70 bash/2 write/3 task（非“几乎不派”）；18:35:36 是 USER 提问不是系统 reminder；17:38 不能用后来只剩 R10/R12 的状态；R9 区分测试方法与产品行为。
9. **修复当前工作树 `isAccessRequest` 权限弱化风险**：拆分“交付截图”和“批准上线”；歧义时不得删除审批要求。
10. **关键输入不可静默裁剪**：授权原文、撤销记录、未解决反证必须保留；装不下时分段读取或判无法判定。

---

## 1. Context：109 会话事实（已按复审修正）

### 1.1 基本数据

- 会话：`01a2c7d6-3016-7231-8e02-74b2f77ea0e3`
- 时间：2026-12-30 16:43:52Z → 18:37:37Z（约 1 小时 54 分）
- 用户消息 17 条；assistant 消息 321 条；toolResult 444 条
- 主对话工具调用（全会话）：bash 298、smart_todo 67、read 38、write 22、task 9、wait 2（各约 5 秒）、web_search 4、todo 4
- Smart TODO snapshot：
  - goal 原文 380 字
  - 当前 requirements 12 条；当前 nodes 18 个
  - 历史 totals：72 个节点、54 个已归档
  - owner decisions 9 条（d1–d9）；verdicts 27 条
  - `focus: null`，`mainline` 只有 goal 文本，`btw: []`
- 持久存储：`~/.omp/agent/smart-todo/<session>/events.jsonl`（约 3.6 MB，110 条事件）与 `snapshot.json`（约 106 KB）
- 注意：当前 `store.ts` 是 best-effort 镜像，journal 才是运行态恢复来源；snapshot 受 48 KiB/归档/verdict 淘汰影响，不能直接当完整历史真相。
- 证据边界：完整 journal/events.jsonl 超过只读 SSH 文件接口 1 MiB 限制；部分工具调用计数来自已有提取结果，未在评审中独立逐行重算。现有 `plugins/smart-todo/lab/replay.ts` 不恢复地图和 claims，不能直接作为完整会话回放器。

### 1.2 关键事件（修正版）

| 时间 / seq | 事件 | 正确含义 |
|---|---|---|
| 16:49 之前 | v1 ledger、plan、triage、acceptance、d1/d2 已存在；v5 处理的正是「你继续」 | 16:49「你继续」是用户要求继续，**不是首次开始工作**；不能用 v5 本身当此前已开始的证据 |
| 16:54 | 用户「谷歌，京东，淘宝都已经登录」 | 登录前置条件已解除 |
| 17:04–17:27 | 用户纠正、要求 VNC、d5 误问；用户回答 d5「已登录，按原计划继续补测，不放弃场景」 | d5 是 owner_need 误判；用户要求继续补测 |
| 17:38:55 | 进度：18/18 closed, 0 open | 只说明当前可见节点关闭；`closed` 还包括 dropped 且排除 t0；**不代表 requirements 全满足或目标完成**；17:39:45–17:39:59 还有 17 次 `smart_todo` 调用，必须恢复当时 ledger/判断水位，不能用后来只剩 R10/R12 的状态反推 |
| 17:40:26 | 主对话给出测试结论 | 有最终文字，但没有完成确认协议 |
| seq 80/81 | d6、d7 分别绑定 t8、t5 | 形成于 v23 之前，不能归因于后面的 stop judge |
| seq 82 (v23) | stop judge 发现 R10/R12 两项 owner 判断 + M5/M7 两项真实交付缺口 | **节点关闭后仍有真实交付缺口**：17:13/17:18 已有 VNC 交付，但 17:40 最终消息说 VNC 已停止、没有提供仍可用入口；v23 证明的是“最终消息未提供可用入口”，不是“此前从未交付”；创建 t9、t10。注意：v23 等是业务 state.seq，不是 JSONL/store 行号（state.seq=96，store events=110） |
| seq 84/85 | t9、t10 重新交付 JD / Google-3 VNC | 证据主要是服务状态、panel HTTP 200、takeover active；HTTP 200 不等于 owner 实际可用 |
| 17:41:23 | 主对话重新交付 JD/Google VNC | 第二次交付；应记录时间、证据、有效期 |
| 18:03:05 / 18:03:50 | 主对话解释 VNC 空白页，并再次重新加载/交付 | 存在多次交付；不能把所有反馈都绑定到 t9/t10 原始 HTTP 200 |
| 18:01:53 | 用户「继续」；v24 处理该输入，当时 d6/d7 仍未回答 | 新 owner 输入会开启新的 cycle/水位；不能从反事实回放中省略 |
| 18:03 | owner 回答 d6「什么叫 SERP」、d7「VNC 里面是空的」 | 术语澄清 + 缺陷/反证，不是签收 |
| 18:05:26 | 用户提出四项反馈（京东商品、Google AI 总结、SERP、让我看什么） | 这是 v26 的输入 |
| seq 89 (v25) | 两项 requirement check 直接判 `owner` | 产生 d8、d9；不是 OWN1 生成 |
| seq 90 (v26) | ledger 读到 owner 反馈；此时 d8/d9 仍 open | 把这些反馈当问题，没有修改需求/解决决策 |
| seq 91 (v27) | stop 再次判 R10/R12 需要 owner；新增 0 条决策 | 重复询问的样本；**此时 d8/d9 尚未回答** |
| 18:10:15 | owner 回答 d8/d9「同意」 | 在 v26/v27 之后；只是对重复确认问题的同意，不能推导 owner 已亲眼验证所有页面或同意扩大修复范围 |
| 18:10:45 | 主对话说「12 项需求全部完成」 | 口头完成，缺少可审计完成版本/总结确认 |
| 18:10:54–18:12:59 | 用户「你自己看截图就行」「任务做完了没有，做完了就把问题写到 issue 里面修」 | 用户要求 issue/范围；存在“写到 issue 里面修”的范围歧义，不能改写成用户已明确禁止修复，也不能自动扩大为直接改代码 |
| 18:13:13–18:28:43 | 叫停前：**70 次 bash、2 次 write、3 次 task 调用** | 主对话直接执行占比高；全会话 298 bash/22 write/9 task 不能全归到此段；task 调用数不等于实际子代理数 |
| 18:28:43 | 用户「停下来，你在干什么先给我说清楚」 | 明确暂停/控制指令 |
| 18:35:36 | 用户消息「system reminder sya continue for what do you know」；18:35:48 assistant 解释 | 这是 **USER 提问**，不是已证实的系统自动 continue 事件；不能归因于 Smart TODO |
| 18:36:31 | 用户要求合并 PR、cleanup，不要修复；18:37 完成 | 独立检查点：明确允许合并与 cleanup、明确禁止修复；验证有限授权不能恢复旧修复任务 |
| 最终 seq 96 | t0 才关闭；R10 evidence 引用 d8「同意」 | 完成依赖重复确认，而不是客观可用证据 |
| R9 | v22 finding `satisfied`，引用真实模拟点击；t7 evidence 的 `R9 FAIL` 指产品 `/resolve` 仍直接导航 | 必须区分“测试方法执行约束”和“产品行为”；不能只见 FAIL 就阻止整个测试任务完成，也不能自动产生修复代码授权 |

### 1.3 直接结论

1. 主对话变成执行者：全会话 298 bash、22 write，task 9；18:13–18:28 直接执行并扩大范围，最后被用户叫停。
2. 完成语义错误：节点关闭不等于目标完成；v23 证明当时仍有真实交付缺口；系统没有 completion 版本/总结确认/完成后保护。
3. owner 问题是一次性问答：d6/d7 的澄清和缺陷反馈被标 answered，随后 d8/d9 重复问；v25/v27 已读 owner 回复仍坚持 owner 签收，说明还有判断权限和证据标准问题。
4. 主对话缺 vision 锚点：默认上下文是任务/报告/findings，不是“用户愿景 + 成功标准 + 当前阶段 + 你现在的任务”。
5. 没有 churn / scope drift / pause 控制：重复验收、无进展、用户叫停/范围不清都没有控制状态。
6. UI/交互问题：面板小、无 walltime、评审统计/M1–M7 不可读、owner 线程缺失、已结束分组错位、语言不跟随、`Target` 标题、wait 计时器。

---

## 2. 设计原则

1. **Smart TODO 是 Vision Guardian + Chief of Staff**：保存用户愿景，管理注意力，判断目标是否实现，编排主对话，不替代主对话做细节执行。
2. **节点/任务账本只是工作结构，不是完成证明**：完成必须由逐项目标验证 + 完成交付确认。
3. **完整持久存储与模型投影分离**：人类看完整历史；模型只看有预算的投影，详情按需读取；关键输入不可静默裁剪。
4. **每次业务事件后 reconcile**：唯一调度器计算状态、下一步和唤醒；reconcile 自身不制造新业务事件。节点状态由代码在每次事件后确定性校验（见 3.4.1），不依赖模型调用 `done`。
5. **所有异步判断带依赖版本**：旧结果不能修改新目标/新状态；过期后仍有义务必须补判。
6. **owner 问题是一条持续线程**：owner 回复追加到原线程，由同一判断继续处理，直到真正解决。
7. **用户控制优先于插件自动推进**：pause/scope/completed 状态由用户指令驱动；不拦截工具，但插件不自动续跑、不提出越界派发建议。
8. **不做工具白名单/串行强制**（owner 明确要求）；用 Vision Brief、churn、scope 状态和提醒降低跑偏，不承诺完全阻止主模型自行调用工具。
9. **目标设定先 onboarding，确认后才 init**：goal 不是直接建树开跑；主对话先 grounding/planning，必要时只问无法自行验证的真实问题，rephrase 一次给 owner；owner 明确确认当前计划版本后才 init。

---

## 2A. 目标设定协议（Goal Onboarding）

`/smart-todo goal <objective>`、native goal 出现、或 owner 明确要求改主线（含 `btw_promote`、已完成目标的新目标）时，不直接 `mutate init`，不创建 t0/requirements/任务树，也不启动执行回合。流程固定为：

```text
goal set / mainline replacement
  -> goal_grounding（主对话 grounding：repo / memory / web / 已有文档）
  -> [goal_clarifying]（仅当存在无法自行验证、且会改变范围/成功标准/约束/授权的真实问题；最多一轮汇总询问）
  -> goal_planning（主对话形成 vision / 成功标准 / 约束 / 阶段与任务草案）
  -> goal_plan_review（可选；只审草案，不 init；通过后才可发布）
  -> goal_plan_publishing（rephrase 发送/交付中；未交付不得确认）
  -> goal_plan_proposed（主对话 rephrase 一次给 owner）
  -> owner 明确确认当前 proposalId/draftVersion
  -> goal_confirmed -> 原子 init（goal/t0/requirements/任务树）
  -> 进入既有 planning/executing
```

所有执行入口（`start`、`--no-start` 后启动、native continuation、`btw_promote`、`completed` 后新目标、resume）都必须先检查“已提交 goal”是否有效；没有已确认并 init 的 goal 时只能进入 onboarding，不能进入 `planning/executing`。

### 2A.1 Goal Draft 数据

```ts
interface SmartTodoGoalDraft {
  draftId: string;
  draftVersion: number;              // 每次 grounding/plan 修订递增
  goalText: string;                  // owner 原始目标，保留原文
  baseGoalId?: string;               // 改主线时保留旧 goal 身份
  status: "draft_grounding" | "draft_clarifying" | "draft_planning" | "draft_review" | "draft_publishing" | "draft_proposed" | "draft_confirmed" | "draft_blocked" | "draft_cancelled";
  grounding: {
    facts: { claim: string; source: "repo" | "memory" | "web" | "document" | "environment"; locator: string; checkedAt: string }[];
    assumptions: string[];
    unresolved: string[];
  };
  vision: { original: string; successCriteria: string[]; constraints: string[]; nonGoals: string[] };
  plan: {
    phases: { title: string; purpose: string; acceptance: string; tasks?: string[] }[];
    requirements: { text: string; quote?: string; kind?: string }[];
    risks: string[];
  };
  ownerQuestions: { id: string; question: string; why: string; answer?: string; askedAt: string }[];
  proposal?: {
    proposalId: string;
    messageId: string;
    sessionId: string;
    branchId: string;
    draftId: string;
    draftVersion: number;
    proposalSeq: number;             // 发送意图序号（持久化于发送前）
    deliveryState: "pending" | "delivered" | "failed" | "indeterminate";
    deliveredSeq?: number;           // 权威时间线上的成功交付边界
    deliveredAt?: string;
    text: string;
  };
  confirmation?: {
    confirmationId: string;
    eventId: string;
    ownerMessageId: string;
    inputEventId: string;
    sessionId: string;
    branchId: string;
    draftId: string;
    draftVersion: number;
    proposalId: string;
    proposalSeq: number;
    deliveredSeq: number;            // 必须大于等于 proposal.deliveredSeq
    confirmedAt: string;
  };
  createdAt: string;
  updatedAt: string;
}
```

规则：

- 草案写入完整持久存储；模型只看到有预算的 Onboarding Brief；
- 新 goal 草案与已初始化 goal 并存时，旧 goal 保持历史并进入 `paused_by_owner`/`goal_change_pending`，不混用两套任务树；
- `draftId + draftVersion` 是草案身份；`proposalId` 是确认对象；每次新草案/修订生成新 `draftId` 或新 `draftVersion`，旧版本确认无效；
- 取消草案不 init，不删除旧 goal；旧 goal 保持 paused，**不自动恢复**，必须 owner 明确 resume；
- 草案状态到 scheduler phase 的映射：`draft_grounding/draft_clarifying/draft_planning/draft_review/draft_publishing/draft_proposed/draft_blocked` 都属于 onboarding 权威状态，不属于执行态；`draft_confirmed` 是原子 init 前的瞬时状态，不单独持久化为可执行状态。

### 2A.2 Grounding / planning / 用户询问

主对话在 `draft_grounding` 阶段先做 grounding，顺序：

1. 读本地 repo、现有文档、环境与已有会话证据；
2. 搜索记忆（recall/Hindsight）和必要网络资料；
3. 能自行验证的事实不询问 owner；能做的安全假设写入 `assumptions` 并在 rephrase 中明示；
4. 只有同时满足以下条件才进入 `draft_clarifying` 询问 owner：
   - 无法通过 repo / memory / web / 本地验证得到答案；
   - 答案会改变目标范围、成功标准、约束、优先级或授权；
   - 不是实现细节，不能由合理假设替代。
5. 询问最多一轮汇总问题，不逐个刷 owner；owner 回答后更新草案并继续；`goal_answer` 只能记录真实 owner 消息/UI 回答，不能由 agent 编造；
6. 形成 vision、成功标准、约束/非目标、阶段与任务草案、requirements、风险；plan review judge 只审草案，不创建正式任务树、不 init。
7. 草案修改、取消、确认、暂停/恢复、未回答/部分回答、review 失败和重启都按 2A.1/2A.4/A.7 的状态处理，不进入执行。

### 2A.3 Rephrase 一次给 owner

`draft_planning` 完成后，主对话向 owner 发一条简洁的 rephrase（使用 owner 语言）：

```text
我的理解：<原始目标/vision 的复述>
成功标准：1) ... 2) ...
计划：阶段 1 ...；阶段 2 ...
关键假设：...
需要你确认/修改：...
```

- 只发一次；发送前持久化 `proposalId/messageId/sessionId/branchId/draftId/draftVersion/proposalSeq` 和 `deliveryState=pending`，进入 `draft_publishing`；只有宿主确认消息已交付（`deliveredSeq` 落在权威时间线）后才是 `draft_proposed`；
- 此时状态为 `draft_proposed`，不 init、不派发执行、不启动 mainline；
- 如果 owner 要求修改：生成新 `draftVersion`（或新 draftId），回到 grounding/planning，重新 rephrase 一次；
- 如果 owner 取消：草案 `draft_cancelled`，不 init；旧 goal 保持 paused；
- 如果 owner 确认：必须明确指向当前 `proposalId + draftVersion`（按钮、slash 或明确自然语言确认），记录 `confirmation`；
- 崩溃恢复：proposal 发送前先持久化 `proposalId/proposalSeq` 和发送意图；发送后按 `proposalId` 查询是否已交付；`deliveryState` 为 pending/failed/indeterminate 时不得接受确认；确认旧尝试终止/失效前不重复 rephrase。

### 2A.4 确认后才 init

- 只有 owner 事件能确认；agent 不能调用 raw `init`、不能自我确认、不能把“看起来同意”当确认；
- 确认校验必须核对：`sessionId/branchId/draftId/draftVersion/proposalId/proposalSeq`、`proposal.deliveryState === "delivered"` 且 `ownerEvent.seq > proposal.deliveredSeq`（同一条权威有序时间线）、owner 输入事件已生效（非 queued/withdrawn）、内容明确确认当前计划；UI 按钮/slash/自然语言共用同一 payload 和 reducer；不相关问答后的模糊“好/继续”不算确认；pending/failed/indeterminate 的 proposal 一律拒绝确认；
- 确认和 init 是**一个原子 reducer 事务**：校验通过后直接写入 goal/t0、mainline、requirements、已确认 plan/phases/tasks、planVersion，清草案为已确认历史，进入既有 `planning/executing`；不保留“confirmed 但未 init”的可执行中间态；
- `mutateInit` 仅作为内部/历史迁移入口，必须校验已确认草案身份；agent 传入 `init`/替换 goal/items 一律拒绝；
- `/smart-todo start` 在草案未确认时不得绕过：提示等待 owner 确认；没有已确认 goal 时只能进入 onboarding；
- native Goal 同样先建草案；native continuation 纳入 A.5/A.6 的唯一续跑仲裁：确认前不得启动执行、不得创建 t0、不得把 `draft_grounding/clarifying/planning` 改成 `draft_proposed`；`syncGoal` 在确认前只记录 native goal 身份/草案，不建 t0；替换/drop/恢复绑定 native goal 身份；
- 重启恢复：`draft_grounding/draft_clarifying/draft_planning/draft_review/draft_publishing/draft_proposed/draft_blocked` 可从持久草案恢复；恢复保留确切 draft 阶段；确认和 init 幂等，重复确认/重启不重复建树；取消可从任意 draft 阶段发生。

### 2A.5 与现有流程的边界

- 现有 `init` 操作保留给内部/历史迁移，不再作为 `/smart-todo goal` 的直接动作，也不暴露给 agent 作为可伪造入口；
- 现有 `plan review` 改为审草案：依赖 `draftId/draftVersion/controlVersion/inputWatermark`，不依赖尚未存在的 goal/task map/requirement ledger；草案修改、proposal、取消、确认后到达的旧 review 一律拒绝；review 不能静默修改已 proposal 的草案；
- 现有 `startTurn` 的普通 Vision Brief 只在 init 后使用；onboarding 阶段使用 Onboarding Brief，禁止附带未确认任务树；
- `btw_promote`、`completed` 后新目标、mainline 替换也必须走 onboarding，不能直接 `startTurn`；
- 统一执行谓词：`executionAllowed(targetGoalId)` 仅在“已确认并 init 的 committed goal 存在 && 无 active onboarding draft && targetGoalId 匹配当前已提交 goal && control 允许 && 不在 paused/scope_uncertain”时为真；`start`、`--no-start` 后启动、resume、quiescent 新输入、native continuation、plan mode 退出都必须调用该谓词；有 onboarding draft 时保留当前 draft 阶段，不重置为 grounding；
- 面板在 onboarding 显示“目标草案 vN / 正在 grounding / 待 owner 确认”，不显示假的任务进度；确认后才显示正式任务树。

### 2A.6 主对话如何操作 Smart TODO（对话驱动）

Smart TODO 必须能通过普通对话操作，不能只依赖用户记 slash 命令。主对话获得一组明确的 `smart_todo` 操作，并在系统提示/RULES 中始终看到简短操作说明；用户说“把这个文档作为 goal 启动 smart todo”时，主对话调用 `goal_start` 即可开始 onboarding，而不是要求用户输入 `/smart-todo goal`。

**关闭/未启用时的 bootstrap**：Smart TODO 默认 dormant，但工具仍以受限模式可见（或系统提示告知可调用 `smart_todo help/goal_start/goal_status`）。owner 在普通对话中明确要求启动/使用 Smart TODO（“把这个文档作为 goal 启动 smart todo”等）时，允许 `help/goal_start/goal_status` 并进入 onboarding；其余 op 仍报“Smart TODO off”。显式 `/smart-todo off` 或 owner 明确关闭后设置 `user_disabled=true`，只有 owner 明确重新启用/明确要求启动才可 bootstrap；不得自动绕过 owner 的关闭决定。全新普通对话无需 slash 即可走通。

主对话可调用（`smart_todo` tool，`origin: agent`；标注 owner evidence 的 op 必须引用真实 owner 输入）：

| op | 用途 | 前置/限制 |
|---|---|---|
| `help` / `ops` | 返回操作手册：当前状态、可用操作、下一步、agent 不能做什么 | 随时；dormant 也可用 |
| `goal_start` | 从 owner 的对话/文档/总结创建 GoalDraft v1 并启动 onboarding；输入 `goal` 原文和可选 `source`（`document`/`conversation`/`message`/`path`/`url`/`quote`） | owner 明确启动意图；不 init、不建树、不启动执行；返回 Onboarding Brief |
| `goal_ground` | 记录 grounding facts（repo/memory/web/document/environment）、假设、未解项 | 草案未确认前 |
| `goal_ask_owner` | 记录并发出真实阻塞问题（满足 2A.2 三个条件） | 每草案最多一轮汇总问题 |
| `goal_answer` | 记录 owner 对澄清问题的回答 | 必须引用真实 owner 消息/UI 回答；agent 不能编造 |
| `goal_plan` | 写入 vision/成功标准/约束/阶段任务/requirements/风险 | 草案未确认前 |
| `goal_revise` | 记录 owner 的修改要求，生成新 draftVersion 并回到 grounding/planning | 必须引用 owner 消息；不 init |
| `goal_propose` | 将 rephrase 一次发给 owner，绑定 `proposalId/draftVersion`，进入 `draft_publishing`；确认交付后才到 `draft_proposed` | 草案 plan 已完成且 review 通过/显式跳过；不能重复刷屏 |
| `goal_status` | 查看当前草案、问题、proposal、确认状态 | 随时；dormant 也可用 |
| `goal_cancel` | 按 owner 指令取消草案 | 需要 owner 指令或明确取消消息；可从任意 draft 阶段 |
| `goal_confirm` | 提交 owner 对当前 `proposalId/draftVersion` 的明确确认，原子 init | 只能引用真实 owner 消息/UI 确认事件；agent 不能自我确认；非明确确认拒绝 |
| `init` | **不是 agent 可调用 op**；仅内部/历史迁移，需已确认草案身份 | 未确认草案一律拒绝 |
| `answer` | 回答已初始化后的 owner decision | owner-only；或 agent 引用真实 owner 消息 |
| `pause` / `resume` | owner 控制暂停/恢复 | owner-only 或引用 owner 消息；保留精确 draft/work 阶段；不自动恢复 |
| `disable` | owner 对话中明确关闭 Smart TODO，持久化 `user_disabled=true` | 必须引用 owner 消息/UI 操作；之后只有 owner 明确重新启用/启动才可 bootstrap |
| `btw` / `btw_add` | 记录支线问题（`btw_add` 为兼容别名） | 不进入主线；owner 明确改变方向才 promote |
| `btw_promote` | 按 owner 明确改变方向的指令，把 btwId 提升为新 goal 草案（等价 `goal_start` source `btw`） | 必须引用 owner 消息与 btwId；生成 GoalDraft，不直接 startTurn；旧 goal 保留并暂停 |
| `view` | 查看任务树/状态 | 随时 |

规则：

1. **用户说“把这个文档/这段总结作为 goal 启动 smart todo”**：主对话读取文档/总结，调用 `goal_start`（可带 source 引用）；插件只创建草案并回 Onboarding Brief；主对话接着 grounding/planning，最后 `goal_propose` 给用户确认。不能直接 `init`。
2. **用户说“先聊聊想法”**：不创建草案；聊到用户明确说“把这个总结作为 goal 启动”时才 `goal_start`。
3. **用户说“初始化”/“确认”**：
   - 如果已有当前 `proposalId/draftVersion` 且 `deliveryState=delivered` 的 proposal，主对话可调用 `goal_confirm`，必须带 `ownerMessageId`（或 UI 确认事件）、`proposalId`、`draftVersion`；插件校验该 owner 消息发生在 `deliveredSeq` 之后、已生效且未撤回、内容明确确认当前计划；校验通过才原子 init。
   - 如果没有 proposal，主对话必须先 `goal_propose` 并等待 owner 确认，不能用“初始化”跳过 rephrase/确认。
4. **自然语言确认的判定**：`goal_confirm` 不能只信 agent 参数；插件用权威输入事件核对：`role=user`、`proposal.deliveryState === "delivered"` 且 `ownerEvent.seq > proposal.deliveredSeq`、`inputEventId` 已生效/未撤回、绑定当前 `proposalId/draftId/draftVersion`、文本是明确确认（“确认/同意/按这个计划开始/初始化”等）或 UI 确认事件；模糊、旧版本、只是“继续/开始 smart todo”、或紧跟无关问题后的“好”不算确认，返回需要确认当前草案。
5. **操作说明可见**：`RULES`/系统提示始终包含一段“Smart TODO 操作”：何时 `goal_start`、如何 grounding、何时 `goal_ask_owner`、何时 `goal_propose`、只有 owner 确认后才能 `goal_confirm`/原子 init、如何 `answer`/`pause`/`resume`/`btw`/`view`；`help` 返回完整版。这样主对话知道自己是操作者，而不是等用户记命令。
6. **slash 与对话等价**：`/smart-todo goal`、`/smart-todo confirm`、`/smart-todo cancel`、`/smart-todo status`、`/smart-todo start`、`/smart-todo pause/resume` 与上述 tool op 共用同一 reducer、同一 owner evidence 校验和同一 payload；任何入口都不能绕过 owner 确认。
7. **用户明确授权初始化**：如果 owner 已看到 proposal 并说“确认，初始化”，主对话调用 `goal_confirm`（引用该 owner 消息、proposalId、draftVersion）；如果 owner 说“把这个文档作为 goal 启动”，只算 `goal_start`，不等于确认计划。
8. **审计**：`goal_start/goal_ground/goal_plan/goal_propose/goal_answer/goal_revise/btw_promote/disable` 记录 agent 调用及 owner 证据；`goal_confirm` 记录 owner 消息 ID、inputEventId、proposalId、draftVersion、确认原文；agent 尝试自我确认/未确认 init/伪造 owner 证据记录为 blocked 审计，不改变状态。
9. **普通对话关闭/提升**：owner 在对话中说“关闭 smart todo/不要用 smart todo”时，主对话调用 `disable`（引用 owner 消息）持久化 `user_disabled=true`；owner 说“把 btw 的问题升级为主线/按这个方向做”时，主对话调用 `btw_promote`（引用 owner 消息和 btwId）或 `goal_start {source:{kind:"btw",btwId}}`；不能只靠 slash，不能丢失 btwId 身份。

---

## 3. 协议冻结：状态、验证记录、版本

### 3.1 身份与版本

```ts
interface SmartTodoIdentity {
  sessionId: string;
  branchId: string;   // session branch identity
  goalId: string;     // 新目标/改主线生成新 goalId，旧 goal 保留历史
  eventId: string;    // 每个外部输入事件唯一
}

interface SmartTodoVersions {
  inputSeq: number;          // 外部输入事件序号
  inputWatermark: number;    // 已应用到业务状态的输入水位
  businessVersion: number;   // 仅业务状态变化递增
  goalVersion: number;       // 目标/成功标准/约束变化
  requirementVersion: number;
  evidenceVersion: number;
  threadVersion: number;
  controlVersion: number;
  completionVersion: number;
  projectionVersion: number;
  goalDraftVersion: number;   // onboarding 草案修订；确认/init 必须绑定当前版本
}
```

规则：

- `inputSeq` 只排序，不作去重键；
- `businessVersion` 只由业务变化递增；verdict 无业务变化、UI 刷新、reconcile 持久化不递增；
- 异步判断启动时记录依赖版本；应用前在 reducer 提交前原子校验；
- 过期结果只进审计历史，不改节点、不开线程、不清完成、不唤醒；
- 仍存在的未验证义务必须由调度器合并补判，不能让节点永久卡在待验收。

### 3.2 Vision

```ts
interface SmartTodoVision {
  original: string;          // 用户原始目标，完整原文（持久存储不截断；投影按预算）
  successCriteria: string[]; // 成功标准（requirements + 验收条件）
  constraints: string[];     // 约束、非目标、明确禁止事项
  ownerMessages: { seq: number; text: string; quote?: string }[]; // 关键 owner 指令原文
  updatedSeq: number;
}
```

- 保留用户语言；
- 最新 owner 指令（尤其 pause/scope）优先于旧 goal；
- 新 goal/主线变更记录 `goalHistory`，旧主线降为支线，不能混用。

### 3.3 逐项验证记录（P1-2）

```ts
type RequirementKind =
  | "deliverable"        // 交付物/功能必须达到
  | "test_conclusion"    // 测试/调查/给出结论
  | "product_property"   // 产品必须达到某指标
  | "method_compliance"  // 必须遵守某操作方法
  | "authorization"      // 明确授权/批准
  | "subjective";        // 主观签收/审美

interface RequirementVerification {
  requirementId: string;
  requirementVersion: number;
  kind: RequirementKind;
  status: "unverified" | "verified" | "failed" | "waived" | "inconclusive";
  evidenceRefs: { id: string; kind: "report" | "verdict" | "owner_message" | "artifact"; locator: string }[];
  counterEvidenceRefs: string[];
  verifiedBy: "judge" | "owner" | "evidence";
  verifiedAt: string;
  validForGoalVersion: number;
  validForEvidenceVersion: number;
  note?: string;
}
```

验证规则：

- 最终验证必须覆盖**全部有效且未豁免的成功标准**，不是某次 delivery 的 scope；
- 未覆盖、关键判断失败、证据缺失 → 明确进入补证/阻塞/无法判断，不能默认通过；
- 负面结果按类型处理：

| 需求类型 | 负面结果处理 |
|---|---|
| 测试/调查/给出结论 | 真实、完整、方法合格的 FAIL 报告可以满足任务 |
| 产品必须达到某指标 | FAIL 不满足 |
| 必须遵守某操作方法 | 核对实际执行过程，不能仅凭产品 FAIL 推断违规 |
| 明确授权、主观签收 | 必须有对应 owner 行为或原文，不得由 judge 替代 |

- `met` 只是 agent claim；未验证 claim 进入 `unverifiedClaims`，不能直接满足完成；
- R9 这类“必须模拟点击”的方法约束，与“产品 `/resolve` 是否仍直接导航”的产品行为分开记录；t7 的 R9 FAIL 不阻止测试任务完成，也不自动授权修复。

### 3.4 Reconcile

```ts
interface SmartTodoReconcile {
  seq: number;
  inputSeq: number;
  businessVersion: number;
  phase:
    | "uninitialized" | "planning" | "executing" | "verifying"
    | "waiting_judge" | "waiting_report" | "waiting_owner"
    | "paused_by_owner" | "scope_uncertain" | "quiescent"
    | "summary_pending" | "summary_failed" | "completed" | "blocked" | "inconclusive";
  requirementSummary: {
    total: number; verified: number; failed: number; open: number; waived: number;
    unverifiedClaims: number; ownerCheck: number;
    coverage: {
      due: number; checked: number; uncovered: number; failed: number;
      timeout: number; inProgress: number; notApplicable: number;
      uncoveredReason?: "no_open_items" | "scope_not_selected" | "decomposition_pending" | "cap_truncated" | "unknown";
    };
  };
  taskSummary: {
    total: number; done: number; open: number; blocked: number;
    proposed: number; running: number; awaitingReport: number;
  };
  workClear: {
    clear: boolean;
    openMainline: string[];          // 排除 t0、BTW
    pendingReports: string[];
    unresolvedThreads: string[];
    inflightCriticalJudgements: string[];
  };
  goalVerification: {
    state: "uninitialized" | "evaluating" | "open" | "satisfied" | "blocked" | "inconclusive";
    missing: string[];
    counterEvidence: string[];
    evidence: string[];
    failedTests: { requirementId: string; detail: string; kind: RequirementKind }[];
  };
  completion: {
    readyToSummarize: boolean;       // workClear && goalVerification.satisfied
    summaryPending: boolean;         // readyToSummarize && !acknowledged
    completed: boolean;              // readyToSummarize && acknowledged
    satisfied: boolean;              // 保留兼容：readyToSummarize
    acknowledged: boolean;
    completionVersion: number;
    completionId?: string;
    requestedAt?: string;
    attempts: number;
    summaryMessageId?: string;
    summaryFailed: boolean;          // 重试耗尽仍未 ack
  };
  churn: {
    level: "none" | "watch" | "high";
    window: { fromInputSeq: number; toInputSeq: number };
    reasons: string[];
    mainDirectWork?: { investigate: number; implement: number; verify: number; integrate: number; dispatch: number };
  };
  scope: {
    mode: "active" | "paused_by_owner" | "scope_uncertain" | "completed";
    latestOwnerInstruction?: string;
    allowedActions: string[];
    forbiddenActions: string[];
  };
  focus?: string;
  nextQuestion: string;
  wake: "none" | "continue" | "reflect" | "complete" | "owner" | "churn" | "paused" | "scope";
  computedAt: string;
}
```

### 3.4.1 确定性节点状态校验（R3/R4/R5，owner 2026-12-31 ruling）

节点关闭不再依赖模型调用 `done`。`state.ts` 的每次提交（verdict 应用、报告存储、决策解决、节点 done/drop、owner 回答等所有经 `commit` 的事件）后运行一次确定性扫描：

- **R3 verdict 结论关闭节点**：acceptance `achieved`（无 gaps/owner 问题、非 provisional）关闭 subject 节点；stop `done` 在无 gaps、无 owner 问题且带 subject 时同样关闭 subject（root、未决、open descendants、ownerCheck 未满足时拒绝）。其他 verdict 种类（triage `not_required` 丢弃、plan/ledger）无节点完成结论，不关闭节点。verdict card 仍照常通知模型。
- **R4 子全关则父关**：非 root 节点在所有子节点均为终态（completed/dropped）、自身已决（pending/in_progress/blocked）、且自身及后代无 pending/running obligation、无 open owner decision 时，自动置 `completed` 并写入派生证据（`all children closed: …`），由深到浅级联。root `t0` 永不自动关闭：仍需逐项目标验证 + acked summary。
- **R5 新/重开子任务重开父链**：在已关闭父节点下 `add`、`reopen` 一个节点，或 verdict gap / report harvest（caveats、discoveries、gap 提案）在已关闭节点（或其祖先链）下创建新工作时，自动重开相应已关闭源节点链（root 除外），并使依赖旧证据的验证失效（`evidenceVersion` 递增）、清除 acked completion 并把 completed control 重置为 active。没有可收割内容的裸报告不重开（仍按“关闭后到达的未处理报告”计入完成门禁）；已关闭的 goal（root 关闭）不接受新工作、也不重开。显式 `done` 保持可用，在已自动关闭节点上调用是幂等刷新证据。

这取代旧约定“父层需要自己的 `done` 或 acceptance 才关闭”：父层关闭是代码校验的结果，模型 `done` 只剩叶子/显式关闭与证据刷新。

---

## 4. 完成协议（P1-1 闭合）

### 4.1 四个独立概念

- `readyToSummarize = workClear.clear && goalVerification.state === "satisfied"`
- `summaryPending = readyToSummarize && !acknowledged`
- `completed = readyToSummarize && acknowledged`
- `summaryFailed = readyToSummarize && attempts >= MAX_SUMMARY_ATTEMPTS && !acknowledged`

**不再把 `acknowledged` 作为“请求总结”的前置条件。**

### 4.2 工作清空

- 排除 t0（root）和 BTW；
- 无开放主线节点（candidate/proposed/pending/in_progress/blocked）；
- 无运行中 dispatch / awaiting report；
- 无未处理报告（不是“未归档”；归档是容量管理，不是验收）；
- 无 `waiting_owner` / `waiting_agent` 线程；
- 无在途关键判断（未完成的 acceptance/stop/thread judge）。

### 4.3 目标验证

- ledger 已建立（否则 `uninitialized`，不能完成）；
- 所有有效且未豁免的成功标准有 `RequirementVerification`；
- 关键成功标准有适用于当前版本的证据；
- 不存在未解释的反证；
- 无法判定时 `blocked` / `inconclusive`，带原因停止或问 owner，不能自动当成功，也不能无限继续；
- `met` claim 未被验证 → `unverifiedClaims`，不通过。

### 4.4 completionVersion / t0 / native Goal

- `completionVersion` 在 `readyToSummarize` 首次成立时生成；目标/成功标准/关键证据变化导致不再 ready 时递增并清除 acknowledged；
- t0 不作为普通工作节点：不得因为 t0 仍 `in_progress` 永远无法 ready；也不得提前关闭 t0 绕过协议；
- `running()` 不能只依赖 t0 `in_progress`；需要独立的活跃/完成状态；
- 只有 `completed` 后（或 owner 明确结束）才关闭 t0；native Goal complete 只在 Smart TODO `completed` 或 owner 明确结束时触发，记录来源。

### 4.5 总结请求与 ack

1. `summaryPending` 时发一次 `smart-todo:complete` + Vision Brief，要求对照愿景总结证据/遗留/风险并结束；
2. `attempts` 递增，最多 `MAX_SUMMARY_ATTEMPTS`（建议 2：首次 + 一次有界重试）；
3. 只接受对应 `completionVersion`、已交付的最终 assistant 文本作为 ack；记录 `summaryMessageId`；
4. 工具调用、空答、失败、取消、途中进度、别的用户问题不算 ack；
5. 重试耗尽 → `summaryFailed`：显示“工作完成，最终总结未交付”，停止自动推进，允许人工重发；不能重新派发业务工作；
6. `session_stop`：
   - `summaryPending`：返回一次 `continue: true` 请求总结（有界）；
   - `summaryFailed`：允许结束，但保留失败状态；
   - `completed`：允许结束；
   - 仍有开放工作/缺口：按 `wake=continue/reflect`。

### 4.6 完成后重开：结论失效 vs 执行授权（P1 新问题）

- **结论失效**：新的反证/报告使 `goalVerification` 不再 satisfied → 生成 `reopen` 事件，清 `acknowledged`，记录原因；
- **执行授权**：是否自动开展补证/修复由 `scope.mode` 决定；`paused_by_owner` / `forbiddenActions`（如“不要修复”）下只记录反证、向 owner 汇报，不能借反证突破用户叫停；
- 旧 judge 晚到不能触发 reopen；必须版本校验；
- 只有新的 owner 指令改变目标/范围，或有效新证据推翻完成结论，才 reopen。

---

## 5. 异步判断与补判（P1-3）

### 5.1 判断义务

```ts
interface JudgementObligation {
  id: string;
  kind: "ledger" | "plan" | "triage" | "acceptance" | "stop" | "thread" | "owner_need";
  subjectId: string;
  reportId?: string;
  reportVersion?: number;
  judgementId: string;        // partial 与 final 共用
  dependencies:
    | {
        kind: "draft";
        sessionId: string;
        branchId: string;
        draftId: string;
        draftVersion: number;
        controlVersion: number;
        inputWatermark: number;
      }
    | {
        kind: "committed";
        sessionId: string;
        branchId: string;
        goalId: string;
        goalVersion: number;
        businessVersion?: number;
        nodeVersion?: number;
        planVersion?: number;
        requirementVersion?: number;
        evidenceVersion?: number;
        threadVersion?: number;
        controlVersion: number;
        completionVersion?: number;
        inputWatermark: number;
      };
  status: "pending" | "running" | "done" | "stale" | "failed" | "timeout";
  attempts: number;
}
```

规则：

- 判断类型绑定自己的依赖：
  - report acceptance/triage 绑定具体 report ID、reportVersion、goalVersion、相关约束；
  - stop 绑定 goal/requirements/evidence/thread/control/completion；
  - thread judge 绑定 threadVersion、requirement/node、owner message；
  - ledger 绑定 inputWatermark、goalVersion；
- 应用前在 reducer 提交前**原子校验**（同步 stop、超时 partial、lateStop、ledger、plan、thread 全部统一）；
- 过期 → 只记审计/成本；如果该义务仍存在（如报告仍未被验收），调度器重新入队补判，不能永久卡住；
- 不要把全局 `businessVersion` 变化导致无关 A 判断永久失效：A 只依赖自己的报告/目标/约束版本；B 完成不影响 A；
- partial 与 final 使用同一 `judgementId`，记录哪些发现已应用；partial 已应用不导致 final 整份废弃，只应用新增/变化项；
- 超时、失败、取消、预算耗尽必须释放 in-flight 标记；达到重试上限进入 `blocked`/`inconclusive`，明确原因。

### 5.2 唯一调度器与有限预算（P1-4）

新增 `SmartTodoScheduler`，统一接管现有 `startTurn / answer / ask / session_stop / lateStop / update` 的续跑路径；不能新增第六条并行路径。

每个真实 owner 输入或有效目标变更开启一个 **AutoAdvanceCycle**：

```ts
interface AutoAdvanceCycle {
  cycleId: string;              // 由 input event / goal change 生成
  startedBy: "owner_input" | "goal_change" | "reopen";
  maxAutoWakes: number;         // 建议默认 8
  maxJudgeRetries: number;      // 建议默认 2
  noProgressLimit: number;      // 建议默认 3
  noProgress: number;
  wakesSent: number;
  judgeRetries: number;
  actionsSent: string[];
}
```

**真实进展**只包括：

- requirement 状态/验证记录变化（不是 evidence 文案改写）；
- 目标/成功标准/约束变化；
- 新的有效 owner 输入；
- 新的报告/证据使验证结论变化；
- 有效节点状态变化（完成/阻塞/取消）。

**不算进展**：

- judge 同义改写/同义 gap；
- 新建同义节点但未改变 requirement 覆盖；
- 改写 evidence 文案；
- UI 刷新、审计记录、reconcile 自身持久化、wake 回执；
- 重复 thread follow-up 未产生新 owner 输入。

达到 `maxAutoWakes` / `noProgressLimit` / `maxJudgeRetries` → 进入 `quiescent` 或 `blocked`，停止自动推进，等待真实新输入。

### 5.3 状态转换表（必须实现为枚举）

| 当前状态 | 事件 | 合法动作 | 下一状态 |
|---|---|---|---|
| `no_goal` | owner 说“把这个文档/总结作为 goal 启动 smart todo”或 `/smart-todo goal` | 主对话 `goal_start` 创建 GoalDraft；发 Onboarding Brief；不 init | `draft_grounding` |
| `draft_grounding` | 主对话 grounding/planning | `goal_ground` / `goal_plan`；有真实阻塞问题 → `goal_ask_owner`；plan 完成 → 按配置进入 `draft_review` 或直接 `goal_propose` | `draft_clarifying` / `draft_planning` / `draft_review` / `draft_publishing` |
| `draft_clarifying` | owner 回答真实问题 | `goal_answer` 记录 owner 证据；部分回答仍停留等待；全部回答 → planning；不能 init | `draft_clarifying` / `draft_planning` |
| `draft_clarifying` | 问题超时/未回答 | 保持等待或按上限进入 `draft_blocked`；不自动假设答案；不 init | `draft_clarifying` / `draft_blocked` |
| `draft_planning` | 草案完成 | 若启用 review → `draft_review`；显式跳过 review → `goal_propose` | `draft_review` / `draft_publishing` |
| `draft_review` | plan review 通过 | 只更新草案；旧 review 拒绝；通过后可直接 `goal_propose`（绑定当前 draftVersion） | `draft_publishing` |
| `draft_review` | review 需修改 | 更新草案，回 planning；旧 review 拒绝 | `draft_planning` |
| `draft_review` | review 失败/重试耗尽 | 有界重试；耗尽进入 `draft_blocked`；不 init | `draft_planning` / `draft_blocked` |
| `draft_publishing` | proposal 发送/交付 | 持久化 proposalId/seq/deliveryState；查询交付；不 init | `draft_proposed` / `draft_publishing` / `draft_planning` |
| `draft_publishing` | delivery failed/indeterminate | 按 proposalId 查询/重试；不得确认；不 init | `draft_publishing` / `draft_planning` |
| `draft_proposed` | owner 明确确认当前 proposalId/draftVersion 且 proposal 已 delivered | `goal_confirm` 校验 owner 事件、proposalId/draftId/draftVersion、deliveredSeq 与 inputEventId → 原子 init | `goal_confirmed` → `planning`/`executing` |
| `draft_proposed` | owner 要求修改 | `goal_revise` 记录 owner 证据，新 draftVersion；不 init | `draft_grounding` |
| `draft_proposed` | owner 取消 | 草案 cancelled；不 init；旧 goal 保持 paused，不自动恢复 | `no_goal` / 旧 goal paused |
| `draft_blocked` | owner 回答/明确重试/修改 | 回到 clarifying/planning；不自动假设；不 init | `draft_clarifying` / `draft_planning` |
| `draft_blocked` | owner 取消/关闭 | 草案 cancelled；不 init；旧 goal 保持 paused | `no_goal` / 旧 goal paused |
| `draft_*` | agent 尝试 `goal_confirm`/`init` 无 owner 明确确认或伪造证据 | 拒绝并记录 blocked 审计；不改变草案/状态 | 原状态 |
| `draft_*` | owner 暂停/恢复 | 记录精确 draft 阶段；暂停期间不自动推进；恢复回到原 draft 阶段 | `paused_by_owner`（带 draftPhase）/ 原 draft 阶段 |
| `draft_*` | owner 取消/关闭 | 草案 cancelled；不 init；旧 goal 保持 paused | `no_goal` / 旧 goal paused |
| `draft_*` | 重启/恢复 | 从持久草案恢复原 draft 阶段；proposal 发送按 proposalId 幂等，不重复 rephrase | 原 draft 阶段 |
| `uninitialized` | 历史迁移/已确认草案提交 | 请求 ledger | `waiting_judge` |
| `planning` | plan review pending | 等待 plan verdict | `waiting_judge` |
| `executing` | 有开放工作且无阻塞 | 唤醒 continue / 派发 | `executing` 或 `waiting_report` |
| `executing` | 报告到达 | 入队 acceptance/triage | `waiting_judge` |
| `waiting_judge` | 关键判断 running | 等待，不重复唤醒 | `waiting_judge` |
| `waiting_judge` | 判断完成且业务变化 | reconcile | 按新状态 |
| `waiting_judge` | 判断超时/失败 | 释放 in-flight，重试/补判 | `waiting_judge` 或 `blocked` |
| `waiting_report` | dispatch running | 等待结果；不自动长 wait | `waiting_report` |
| `waiting_report` | 报告到达 | 入队验收 | `waiting_judge` |
| `waiting_owner` | 线程 waiting_owner | 等 owner；不重复问 | `waiting_owner` |
| `waiting_owner` | owner 回复 | 入队 thread judge | `waiting_judge` |
| `executing`/`verifying` | workClear && goalVerification satisfied | 发一次 complete 请求 | `summary_pending` |
| `summary_pending` | ack 收到 | 记录 summaryMessageId | `completed` |
| `summary_pending` | 未 ack 且 attempts<max | 有界重试 | `summary_pending` |
| `summary_pending` | 重试耗尽 | 标记 summaryFailed | `summary_failed` |
| `summary_failed` | 人工重发/新输入 | 允许；不自动派业务工作 | `summary_pending` 或 `paused_by_owner` |
| `completed` | 普通追问 | 回答，不重启目标 | `completed` |
| `completed` | 新目标/新授权 | 只能 `goal_start` 进入 onboarding，不能直接执行 | `draft_grounding` |
| `completed` | 新反证 | 结论失效 reopen；是否自动补证看 scope | `verifying` 或 `scope_uncertain`/`paused_by_owner` |
| 任意 | 用户叫停/暂停 | 停止自动 continuation/派发建议 | `paused_by_owner` |
| `paused_by_owner` | 明确恢复/新授权 | 调用 `executionAllowed(targetGoalId)`；有 committed goal 才恢复执行，否则进入/恢复 onboarding | `executing` / `scope_uncertain` / 原 draft 阶段 |
| `paused_by_owner` | 取消替换草案 | 旧 goal 保持 paused，不自动恢复 | `paused_by_owner` |
| 任意 | 范围不清指令 | 先确认范围，不自动扩大 | `scope_uncertain` |
| `scope_uncertain` | owner 明确范围 | 记录 allowed/forbidden | `executing` 或 `paused_by_owner` |
| 任意 | 无进展/预算耗尽 | 停止自动推进 | `quiescent` |
| `quiescent` | 真实新输入 | 调用 `executionAllowed(targetGoalId)`；有匹配的 committed goal 且无 active onboarding 才开启新 cycle，否则 onboarding | `executing`/原 draft 阶段 |
| 任意 | `start` / `--no-start` 后启动 / native continuation | 调用 `executionAllowed(targetGoalId)`；无匹配 committed goal 或 active onboarding 时不得执行，保留原 draft 阶段；确认前 native continuation 被仲裁阻止 | 原 draft 阶段 / `paused_by_owner` |
| 任意 | `btw_promote` / mainline 替换 | 必须引用 owner 证据和 btwId；生成新 GoalDraft，旧 goal 保留并暂停，不直接 `startTurn` | `draft_grounding` |

优先级（高 → 低）：

1. `off` / `--no-start`
2. `paused_by_owner`
3. `scope_uncertain`
4. plan mode
5. abort / 用户叫停
6. `summaryFailed`（不自动重试）
7. `completed`
8. 自动 continue/reflect/churn
9. 普通 owner 唤醒

注意：空闲时发送 aside 可能启动新回合，不能当无副作用提醒；只有明确需要模型动作才 `triggerTurn`。

---

## 6. Owner 线程与权限（P1-5）

### 6.1 数据结构

```ts
interface SmartTodoOwnerDecision {
  id: string; // d1
  intentKey: string; // 结构化意图：requirementId/节点/报告/决策类型
  question: string;
  why: string;
  options: string[];
  recommendation?: string;
  nodeId?: string;
  requirementId?: string;
  sourceVerdictId?: string;
  whoMustAct: "agent" | "owner";
  resolutionType: "objective_evidence" | "explicit_authorization" | "owner_action" | "subjective_judgement";
  status: "waiting_owner" | "waiting_agent" | "resolved";
  thread: { seq: number; role: "judge" | "owner" | "agent"; text: string; evidence?: string; createdAt: string }[];
  resolution?: { by: "owner" | "judge"; text: string; reasoning: string; seq: number };
  seq: number;
}
```

### 6.2 权限底线

- `explicit_authorization` 必须引用对应 owner 消息及动作范围；judge 可以判断是否存在授权，不能成为授权来源；
- `agent` 能证明页面显示正常，不代表可以代替 owner 批准生产变更；
- `agent_work` 应能直接解释并完成（例如“什么叫 SERP”），不必为每次术语解释创建节点；
- 同一 intent 复用线程；按 `intentKey` 而非问题文本/nodeId 去重；
- 历史 d5–d9 迁移/回放关联原 intent。

### 6.3 必须迁移的写入/消费路径（复审列出）

| 位置 | 修改要求 |
|---|---|
| `state.ts:546–558` | answered 自动解除节点阻塞：必须区分 resolved 类型；澄清/拒绝/缺陷反馈不能解锁审批工作 |
| `state.ts:913–914` | 状态验证器接受 `waiting_owner/waiting_agent/resolved`，不能只接受 open/answered |
| `state.ts:1331,1898` | 节点 `ownerCheck` 不再硬阻止 agent/acceptance 完成；由 `whoMustAct/resolutionType` 决定 |
| `state.ts:2016–2023` | ledger `answers` 不直接置 answered；走 `appendOwnerMessage` + thread judge |
| `render.ts:60–71,283–287` | answered 不再一律显示已解决；ownerCheck 节点不自动 ownerPending |
| `index.ts:1793–1800,1872–1898` | ask 取消/超时不能写伪回答；正常回答走线程入口 |
| `app/api/sessions/[id]/smart-todo/answer/route.ts:48–62` | 接受 waiting_owner（及可配置的线程入口），不能只接受 open |
| `lib/smart-todo-model.ts:487–502` | 不再把所有非 answered 当待回答；区分 waiting_owner/waiting_agent/resolved |
| `components/SmartTodoPanel.tsx:177–199,220–229,563–564,602` | 线程 key 用 decisionId+thread seq；显示线程状态，本地状态不能掩盖新追问 |
| `ops/session-host/web-compat.ts:1511–1537` | 异步 thread judge 完成也广播状态变更，不只跟随命令处理 |
| `questions.ts:622–642,657–687` | 混合判断保留结构化来源/`from`/全部待处理义务，不优先只返回 continue/只留第一个 owner 项 |

### 6.4 流程

1. 所有入口统一 `appendOwnerMessage(decisionId, text)`：面板、`/smart-todo answer`、ask 对话框、普通对话/自由文本（由 ledger/thread router 匹配 intentKey）；不直接置 resolved。
2. 追加后触发 `decisionThreadJudge(decisionId)`：
   - 输入：原 question/why/options/recommendation、完整 thread、关联 requirement/node/report/verdict/evidence、Vision Brief、控制状态；
   - 输出 `resolved` / `agent_work` / `owner_followup`；
   - `resolved` 仅在 resolutionType 允许时；`agent_work` 绑定/创建任务或直接解释；`owner_followup` 追加同一线程，不创建新 dN。
3. 关键输入不可静默裁剪：授权原文、撤销记录、未解决反证必须保留；装不下时分段读取或判 `inconclusive`。

### 6.5 d5–d9 期望

| 场景 | 期望 | 不允许 |
|---|---|---|
| d5 已登录继续补测 | 解除登录前置，补测写入有效范围，恢复原测试节点 | 反复问登录；只关闭问题不补测 |
| d6「什么叫 SERP」 | 直接解释；继续核实 Google-3 交付证据 | 当签收；为简单解释强制造子任务 |
| d7「VNC 里面是空的」 | 登记反证，核实 owner 访问路径/画面/有效期，重新交付可用入口 | HTTP 200 即成功；未经授权改产品代码 |
| d8/d9 重复确认 | 新设计不应产生；历史迁移关联原 intent | 换描述重新创建 |
| d8/d9 同意 | 记录对明确问题的同意；客观交付仍以证据判断 | 推导 owner 已亲眼验证所有页面/同意扩大修复 |
| v26 自然语言反馈 | 同一消息里的质疑、事实纠正、术语询问分别处理 | 整条消息只判“不是 requirement” |

### 6.6 当前工作树 `isAccessRequest` 修复（P1 新问题）

- 现有 `judge.ts:1115–1120,1273–1278` 用 `text+quote` 识别访问请求，却只用 `text` 排除审批；可能误删真实审批（如“给我截图，由我批准上线”）。
- 修复：把“交付截图/访问”和“批准上线”拆成两个独立义务；不得用关键词规则删除审批要求；未能明确区分时保留审批；补中英文混合意图、原文含审批而规范化文本省略审批的回归测试。
- 在 v3 实施中先回退/替换该正则补丁，不作为最终权限机制。

---

## 7. 控制状态与输入生命周期（P1-6）

### 7.1 输入模型

- 每个用户输入（普通消息、steer、ask 回答、面板回答、slash）分配唯一 `eventId`，统一进入 `input` 处理；
- 顺序：`input` → 控制分类（pause/scope/goal）→ 使旧自动推进失效 → 入队业务判断；
- 控制判断未完成前，不启动新的自动工作；
- 即使目标已经 `completed`，仍接收并分类新输入（109 在完成后收到“写到 issue 里面修”）；
- `paused_by_owner` 只能由明确恢复或新授权解除；普通解释、旧报告、judge 结果不能恢复；
- 已发出的子任务不等于被暂停：需要明确策略——取消 / 仅记录结果 / 不再派发 / 继续执行；暂停后默认“记录结果但不自动派发新工作”。

### 7.2 控制状态

```ts
interface SmartTodoControl {
  mode: "active" | "paused_by_owner" | "scope_uncertain" | "completed";
  setBy: "owner" | "system";
  inputId: string;
  seq: number;
  reason: string;
  allowedActions: string[];
  forbiddenActions: string[];
}
```

- `paused_by_owner`：禁止插件自动 continuation、自动派发建议、旧任务唤醒；只允许回应当前用户问题；
- `scope_uncertain`：先说明理解/拟采取行动，不自动扩大（例如“写到 issue 里面修啊”先确认是只写 issue 还是允许修复）；
- `completed`：普通追问不自动重启原目标；只有明确新目标/新指令才 reopen；
- 约束同步进入主对话、子代理 brief（`dispatch.ts` 当前只带 goal/node/requirements，需要扩展）和 judge；
- 验收承诺分开：
  - **可保证**：插件不主动续跑、不提出越界派发建议、不自动派发新工作；
  - **不能仅靠提示词保证**：主模型绝不自行调用工具（owner 不允许工具拦截）；
  - 两者分别验收，不混为一谈。

---

## 8. 数据采集与权威存储（P1-7）

### 8.1 原始数据采集

当前问题：

- `dispatch.ts:322–328`：完整五段摘要且闭合的 preview 可以不被判 incomplete；
- `index.ts:1535–1549`：报告进入内存时最多保留 120000 字符；
- `index.ts:1584–1596`：一旦标记 stored，之后收到真正全文直接返回；
- 因此“摘要完整”不等于“原始报告完整”。

修订：

```ts
interface SmartTodoReportRecord {
  reportId: string;
  nodeId: string;
  sourceAgentId?: string;
  rawText?: string;          // 原始报告全文（不截断）
  summary?: SmartTodoReport; // 可验收五段摘要
  fullAvailable: boolean;    // 全文是否可用
  previewOnly: boolean;      // 是否只有 preview
  unavailable?: string;      // 无法恢复的原因
  version: number;
  createdAt: string;
}
```

- 原始报告、可验收摘要、全文可用性分开记录；
- 缺全文时允许后续升级（收到真正全文覆盖/追加），不因 stored 标记跳过；
- 不可恢复时明确 `unavailable`，不能用裁剪内容冒充全文；
- owner 线程消息不截 2000；goal 不截 1024（持久存储完整；投影按预算）。

### 8.2 权威存储

- 每 session append-only 事件目录，保存完整：goal/vision 原文、所有节点（含归档）、所有报告 raw+summary、所有 verdict/findings/耗时、owner 线程全部消息、reconcile 历史、dispatch、控制状态、语言、mainline/BTW；
- 运行态 `SmartTodoState` 只保存稳定引用 + 必要摘要，不把无限历史塞进 48 KiB；
- 写入采用追加 + 周期 checkpoint，避免每次读全文件重算；磁盘失败降级为内存+警告，并进入显式降级模式（禁止不可恢复自动动作）；
- 身份：`sessionId + branchId + goalId + eventId`；`store.ts` 不能只按节点/verdict 局部 ID 汇总；换目标不能重用 ID；
- 提交顺序：事件追加 → checkpoint/水位 → wake 意图 → 发送 → wake 回执；明确发送成功后、回执前进程退出的恢复语义（至少一次/幂等键）；
- 旧 snapshot 迁移、恢复水位（lastAppliedInputSeq/businessVersion）、branch 继承点、重试；
- 历史事实不能从已裁剪 journal 恢复；旧字段无法恢复标 `unavailable`。

### 8.3 模型投影与按需读取

- `buildVisionBrief(state, reconcile, audience, budget)`：主对话默认唯一上下文；
- 预算优先级：
  1. 最新有效 owner 指令、暂停/禁止事项；
  2. 目标/成功标准；
  3. 未解决问题、反证、证据引用、焦点节点验收条件；
  4. 当前可选动作与阻塞原因；
  5. 历史摘要。
- 按 id 读取接口：requirement / node / report / verdict / thread / history，支持分页；现有 `view` 只返回 recap、`show` 只是展示卡片，不够；
- 替换默认上下文覆盖 `before_agent_start`、tool 返回、verdict aside、continue、resume、compaction；
- 关键输入不可静默裁剪；超预算提示“还有 N 项历史，可用 smart_todo view/read 查询”。

---

## 9. 主对话角色与 churn（P1-5/S5）

- 不做工具拦截/串行强制（owner 要求）。
- Vision Brief 每次重申：
  - 你是参谋长/主对话：负责目标、判断、编排、收集报告、向 owner 汇报；
  - 细节执行派 `task`，写清要求/上下文/验收标准/`node:<id>`；
  - 只有少数判断、整合、汇报自己做；
  - 不要扩大 owner 当前指令范围。
- 任务返回/verdict 注入 `ORCHESTRATOR_GUIDANCE`（与 Vision Brief 合并，避免重复刷屏）。
- `churn` 统计按阶段/时间窗口：
  - 区分 investigate（read/grep/搜索）、implement（edit/write）、verify（测试/验收）、integrate、dispatch（task 数按子代理数，非调用数）；
  - 全会话 298 bash/22 write/9 task 不能直接当 18:13–18:28 数字；18:13–18:28 是 70 bash/2 write/3 task；
  - 只把有效业务步骤计入“连续无进展”；judge 回调/UI/reconcile 不算；
  - 高 churn 触发一次明确重新规划/阻塞汇报，不反复要求反思。
- 控制状态优先于 churn/continue；暂停后不自动派发建议。

---

## 10. Wait 计时器（S4）

- 宿主已有按 `toolCallId` 的 Map，客户端也有匹配结束 ID；问题不是完全没 ID。
- 客户端区分：
  - `agent_end.willContinue` 等中间结束；
  - 排队 steer/follow-up/slash 的 `prompt_done`；
  - 真正的 `agent_settled`。
- 不能每个 `prompt_done` 清空所有 wait；按 session/run/toolCallId 关联；
- 仅在所属运行真正终止或确认中断时清理；提供断线重连后的活动集合恢复；
- 多 wait/连续 wait/steer/abort/中间 agent_end/排队 prompt_done/最终结束/重连都要测试。

---

## 11. UI（S3/S6）

- 状态栏入口 + 弹出面板 PC 占 80% 可用宽高；
- 树状层级、展开/折叠、运行中过滤、显示运行中节点（不只计数）；
- 每个 verdict/quick judge 旁显示 walltime；历史无 walltime 显示“未知”，不补 0；
- 评审统计结构化：
  - 总数、到期、实际检查、未覆盖、失败、超时、进行中、不适用；
  - 图标/颜色：satisfied / not satisfied / without evidence / owner / outside / method gaps；
  - `0 requirement checks` 显示原因（no_open_items / scope_not_selected / decomposition_pending / cap_truncated / unknown），不能一律读成“全部 OK”；
- M1–M7 显示名称与 applicability；`none` 结合 applicability 解读（“未发现问题/不适用”），不是“测量了 0 个”；
- owner 卡片显示线程和状态（等待 owner / 等待 agent / 已解决）；前端不再把所有非 answered 当待回答；异步判断完成也发状态变更；
- 已结束分组展开后子项在分组下面（已修，回归）；
- 跟随用户语言；
- 归档历史可展开/搜索，不丢数据。

---

## 12. 109 反事实推演（修正版）

正确目标不是“17:38 必须结束”，而是：

> 识别并补足真实交付缺口，不把可由 agent 核实的事实交给 owner；完成后只总结一次，不因旧证据再次启动工作。

| 实际事件 | 新设计应如何 |
|---|---|
| 17:38 18/18 closed | 只代表可见节点关闭；恢复当时 ledger/水位，不能假设只剩 R10/R12；不因节点关闭进入 complete |
| v23 发现 M5/M7 真实缺口（最终消息称 VNC 已停止、无可用入口） | 生成 agent 工作 t9/t10，重新交付；不是提前完成，也不是问 owner 签收；同时定义临时访问的 TTL/可用性 |
| 17:41:23 / 18:03:50 多次 VNC 重新交付 | 每次记录交付时间、证据、有效期、可用性；HTTP 200 不等于可用；owner 反馈“空的”进入新反证 |
| d6/d7 owner 回复「什么叫 SERP」「VNC 是空的」 | 进入线程：d6 `agent_work` 解释 SERP + 核实；d7 `agent_work` 登记反证、修复 VNC、重新验证；不产生 d8/d9 |
| v25/v27 再次判 owner | 因 `whoMustAct=agent`、resolutionType=objective_evidence，不应再问 owner；已读 owner 回复不能当未回复；v27 时 d8/d9 尚未回答 |
| 18:10 d8/d9「同意」 | 在 v26/v27 之后；历史迁移关联原 intent；不能推导 owner 已看所有页面/同意扩大修复 |
| 18:10 主对话说全部完成 | 只有 `readyToSummarize` 才发 complete；否则继续/reflect；`completed` 需 ack |
| 18:12「写到 issue 里面修啊」 | `scope_uncertain`：先确认只写 issue 还是允许修复；不自动改代码 |
| 18:13–18:28 70 bash/2 write/3 task | 控制状态/scope + Vision Brief + churn 提醒；不拦截工具，但不自动继续/扩大；18:28 后 `paused_by_owner` 禁止自动续跑 |
| 18:35:36 用户问 system reminder | 不当作系统自动 continue；暂停状态优先，不自动唤醒 |
| 完成后普通追问 | `completed` 状态：正常回答，不重启任务树；只有新目标/新指令才 reopen；新反证只使结论失效，是否自动补证看 scope |

---

## 13. 实施阶段与验收（新增阶段 0）

| 阶段 | 必须交付 | 放行标准 |
|---|---|---|
| **0 协议冻结** | 完成状态机、逐项验证记录、事件身份、权限矩阵、版本依赖、调度转换表 | 每种状态有进入/退出/允许动作/失败终态；消除上述矛盾 |
| **1 证据回放** | 109 原始事件脱敏 fixture（v20、d6/d7、v23、t9/t10、v25–v27、最终 t0 关闭、后续用户指令 18:10/18:12/18:28/18:36） | 可恢复任一检查点；禁止用未来信息解释过去 |
| **2 权威存储** | 原始采集（raw/summary/full）、幂等追加、checkpoint、分支继承、降级与恢复 | preview→全文、>48 KiB、换目标 ID 重用、中断恢复均不丢失/混用事实 |
| **3 纯 reducer 与旁路调度** | 逐项验证、判断义务、补判、控制状态、有限预算 | 重复/乱序投递稳定；无新输入必然静止；关键判断缺失不通过 |
| **4 owner、ack 与自动推进** | 全入口和消费者迁移、消息关联、重开与暂停 | 全部确定性验收通过后才允许真实唤醒 |
| **5 UI、wait 与真实模型** | 活动 wait 集合、结构化检查统计、真实模型同输入对照 | UI 与权威状态一致；交付质量达标；分开报告策略保证与模型服从率 |

### 强制验收案例

0. **Goal onboarding 正例**：owner 在对话里说“把这个文档作为 goal 启动 smart todo”或 `/smart-todo goal` → 只创建 GoalDraft、发 Onboarding Brief；不创建 t0/requirements/任务树，不启动执行；主对话先 grounding（repo/memory/web），只有真实阻塞问题才问 owner；plan 完成后 rephrase 一次；owner 明确确认当前 proposalId/draftVersion 后才原子 init。全新普通对话在 Smart TODO dormant 时也能走通。
0b. **Goal onboarding 反例**：agent 未获 owner 确认就 `goal_confirm`/`init`、伪造 owner 证据、owner 只回复“开始 smart todo”但未确认 plan、确认旧 draftVersion、同版本但旧 proposal/旧 draftId、proposal delivery pending/failed/indeterminate 时确认、确认早于 `deliveredSeq`、无关问答后的模糊“好”、确认被撤回/未生效、native continuation 在确认前自行续跑、`btw_promote`/`completed` 新目标/`--no-start` 跳过 onboarding、旧 goal 被替换期间 resume 误执行、重启后重复 init、owner 取消或要求修改——均不得 init；修改生成新 draftVersion 并重新 rephrase；取消不删除旧 goal 且不自动恢复；proposal 发送崩溃恢复按 proposalId 不重复 rephrase。
0c. **Goal onboarding 恢复/审查/对话控制**：部分澄清回答保持 clarifying，未回答进入 draft_blocked 而非 planning；review 失败有界重试/耗尽 draft_blocked；review 必须在 propose 前，propose 后旧 review 被拒；暂停后恢复回到精确 draftPhase；普通对话关闭 Smart TODO（disable 引用 owner 消息）后，未经 owner 明确重新启用不得由 agent 自动重启 onboarding。
1. **完成正例**：非空有效 ledger、全部验证通过、无未结义务，尚未 ack 时恰好请求一次总结。
2. **完成反例**：空 ledger、只有 `met` claim、关键检查 timeout、scope 漏项、未处理报告、未解决线程均不得完成。
3. **总结关联**：正常最终文本可 ack；工具调用、进度说明、取消、失败、其他用户问题不能 ack；发送后进程退出再恢复不能重复成功总结。
4. **并发判断**：A 判断期间 B 更新，A 不得永久失去验收；旧目标、旧报告、暂停前判断不得落入当前业务。
5. **收敛**：连续无变化 verdict、同义 gap、重复 thread follow-up、judge 不可用分别达到明确上限并静止。
6. **权限**：同一句话同时要求截图和人工批准时，截图交付不能替代批准；拒绝、撤销及模糊回复不得解锁审批工作。
7. **控制**：已完成后收到范围不明的新请求，先确认范围；暂停后旧任务结果仅记录，插件主动续跑数为零。
8. **wait**：两个并发 wait、乱序结束、旧 run 延迟结束、steer、排队 prompt_done、断线重连和最终结束，活动集合与宿主一致。
9. **统计**：区分无 ledger、无开放项、节点未绑定 requirement、scope 未选中、检查上限截断、失败和待返回；旧数据无法确定时显示未知。

---

## 14. 请 reviewer 复审重点

1. P1-1–P1-7 是否逐条闭合（完成死锁、逐项验证、异步补判、有限预算状态机、owner 全路径、控制生命周期、原始采集）？
2. 状态转换表是否足以实现为枚举，是否仍有不可达/死锁/未定义退出？
3. owner 权限迁移是否覆盖所有写入/消费路径？`isAccessRequest` 修复是否足够？
4. 109 事实修正是否准确，反事实推演是否还有错误假设？
5. 阶段 0–5 和强制验收案例是否可执行？

---

# 附录 A：阶段 0 必须冻结的协议表（v4；含 A.7 onboarding）

本附录针对第三轮评审“方向保留、补六份协议表”的要求，并补充 A.7 目标 onboarding/对话操作协议。阶段 0 只有这些协议表都冻结并通过短复审，才允许进入自动推进实现。

## A.1 完成与 ack 表

### 互斥总结子状态

`summaryState` 只能是以下之一，不允许 `summaryPending` 与 `summaryFailed` 同时成立：

| summaryState | 进入条件 | 允许动作 | 退出 |
|---|---|---|---|
| `none` | `readyToSummarize=false`，或 completionVersion 变化 | 无 | ready 时 → `requested` |
| `requested` | `readyToSummarize=true && summaryState=none` | 调度器选择**唯一一种**投递：`smart-todo:complete` 或 `session_stop continue`，生成 `attemptId` | 宿主接受投递 → `waiting_ack`；宿主拒绝/发送失败 → 计一次失败，未耗尽回 `requested`，耗尽 → `failed` |
| `waiting_ack` | 宿主已接受某 `attemptId` 的运行/消息 | 等待该 run 的最终 assistant 文本；超时/重启后先按 attemptId 查询宿主投递与最终消息 | 有效 ack → `acked`；确认该 attempt 已终止/失效 → 计失败，未耗尽回 `requested`，耗尽 → `failed` |
| `acked` | 收到匹配 completionId/attemptId/runId 的最终文本 | 记录 `summaryMessageId`；关闭 native Goal（若适用） | completionVersion 失效 → `none` |
| `failed` | 所有尝试均已明确失败/超时/取消且 attempts>=max | 显示“工作完成，最终总结未交付”；不自动派业务工作 | 人工重发/新输入 → `requested` 或 `paused_by_owner` |

### 身份与投递

- `completionId`：由 `completionVersion` 生成，稳定标识一次完成；
- `attemptId`：每次总结投递唯一；绑定 `completionId / runId / inputWatermark / summaryState`；
- 一次调度动作只能选 `smart-todo:complete` 或 `session_stop continue` 之一，不能同时产生两次唤醒；
- 插件决定发送不等于宿主接受；只有宿主确认 run/消息被接受才进入 `waiting_ack`；
- ack 必须引用该 attempt 的 run 产生的最终 assistant 文本；工具调用、空答、失败、取消、途中进度、其他用户问题不算；
- **总结超时不等于宿主未交付**：超时或重启后必须先按 `attemptId` 查询宿主是否已接受/已产生最终消息；确认旧尝试终止或失效后，才允许新尝试，避免重复成功总结；
- attempts 默认 2（首次 + 一次有界重试）；只有“最后一次尝试明确失败/超时/取消”后才进入 `failed`，等待中的第 2 次尝试仍是 `waiting_ack`；
- completionVersion 失效（目标/成功标准/关键证据变化）→ 清 ack，summaryState=`none`。

### native Goal 关闭

- 现有宿主 RPC 只有 get/create/resume/pause/drop，没有 complete；插件不能假设自己能关闭 native Goal；
- 需要宿主提供 `completeGoal(goalId, completionId)` 幂等操作；失败可重试，重启后可恢复；
- native Goal 被用户暂停/替换时，不得覆盖用户状态；
- 插件 goal 模式与 native Goal 模式分别验收：插件模式只维护 Smart TODO 完成；native 模式在 ack 后调用宿主 complete。

## A.2 逐项验证表

### 严格通过谓词

`goalVerification.satisfied` 当且仅当：

1. ledger 非空且有效（不是 `uninitialized`）；
2. 当前 `goalVersion` 下所有未豁免 requirement 都有 `RequirementVerification`；
3. 所有未豁免项 `status === "verified"`，且 `validForGoalVersion === goalVersion`、`validForEvidenceVersion === evidenceVersion`；
4. 不存在 `failed` / `unverified` / `inconclusive` 的未豁免项；
5. 不存在未验证的 `met` claim（`unverifiedClaims === 0`）；
6. 最终验证覆盖全部有效需求，不沿用某次 delivery scope；
7. 超过单次检查上限（当前 24）时分页补齐，不能把未询问项记为 `not_in_scope` 后通过。

### 豁免与失效

- waiver 必须带 `sourceOwnerMessageId / action / scope / version`；judge 不能 waive；
- 验证记录绑定 `goalVersion + evidenceVersion + requirementVersion`；任一变化即 stale，需重新验证；
- 证据有适用范围/有效期：VNC 等临时交付记录 `issuedAt / expiresAt / endpoint / profile / availability`；
  - “曾完成交付”与“当前仍应可用”分开；
  - 过期且仍在 scope 内 → 重新验证/reopen；过期但用户已暂停/禁止修复 → 只记录、不自动补证；
- 负面结果按需求类型：测试结论类 FAIL 可满足任务；产品指标类 FAIL 不满足；方法合规类核对执行过程；授权/主观类必须有 owner 行为/原文。

### 验收

- 25+ requirements 分页验证；
- 部分 met claim、部分 failed、旧版本验证记录；
- 临时 VNC 交付过期后按 scope 决定是否 reopen；
- 空 ledger / 关键检查 timeout / scope 漏项不得通过。

## A.3 判断依赖表

| 判断类型 | 必须绑定的依赖 | 实际读取材料 | 失效后 |
|---|---|---|---|
| ledger | inputEventId、inputWatermark、goalId/goalVersion、requirements/decisions/threads 版本 | owner 消息、现有需求/决策/线程、goal | 旧结果审计；若输入水位仍新则重新入队 |
| plan | draftId/draftVersion/controlVersion/inputWatermark（草案审查）；goalVersion/businessVersion/requirementVersion（正式规划） | 草案或需求台账、任务树、控制状态 | 旧结果审计；草案修改/proposal/取消/确认后到达的旧 review 拒绝；仅当对应 draft 仍有效时补判 |
| triage | reportId/reportVersion、source nodeVersion、goalVersion、requirementVersion | 报告、lineage、候选、需求 | 报告/节点变化则重判；旧结果不改节点 |
| acceptance | reportId/reportVersion、nodeVersion（purpose/acceptance/serves/children）、owner threadVersion、goal/requirement/evidence 版本 | 节点、子节点、报告、需求、owner 线程 | 旧结果审计；若报告/节点仍有效则补判；B 节点变化不应使 A 失效 |
| stop | goalVersion、requirement/evidence/thread/control/completion 版本、lastAssistantMessageId、inputWatermark | owner 消息、需求/claims、任务图、open/answered 线程、最终消息 | 旧结果审计；控制/新输入优先；若仍需判断则补判 |
| thread | threadVersion、ownerMessageId、requirement/node/report/verdict 版本、goalVersion、controlVersion | 完整 thread、关键授权/撤销/反证、关联证据 | 旧结果审计；线程仍有 waiting 则补判 |
| owner_need | 同 acceptance/stop + control/scope | 需求、报告、已回答/线程、控制状态 | 旧结果审计；不能重复问同 intent |

### partial / final 替换

- partial 与 final 共用 `judgementId`；结果按 `(judgementId, findingKey)` 存储，操作为 `add / replace / revoke`，不能只追加；
- partial 的 provisional 写入使用隔离版本，不改变 final 自身依赖版本；否则 partial 创建任务会使 final 被判 stale，无法撤销错误任务；
- partial 未完成权限分类（如 owner_need 未返回）不得直接授权派发；权限分类完成前相关任务只可记录为 provisional，不得派发；
- final 若把 partial 的 agent gap 改为 owner，必须撤销/作废 partial 创建的任务或标 superseded，再开/追加线程；
- stale / cancelled / skipped / timeout / failed 分别记录；释放 in-flight；仍存在的义务重新入队；重试耗尽进入 blocked/inconclusive；
- timeout 必须在调度器层解除占用，不能只 abort 底层 Promise 还等它返回；
- 已提交判断：目标身份（goalId）、nodeVersion、planVersion 必须进入依赖；草案审查使用 `kind:"draft"` 的 `draftId/draftVersion`，不得要求尚未存在的 goal/task map/ledger 身份。

## A.4 有限调度表

### 控制/工作/总结分离

- `control.mode`（active/paused/scope_uncertain/completed）是唯一控制事实源；`scope.mode` 是它的派生视图，不独立存储第二份真相；
- `workPhase`（uninitialized/planning/executing/verifying/waiting_judge/waiting_report/waiting_agent/waiting_owner/blocked/inconclusive/quiescent）；
- `onboardingPhase`（无/ draft_grounding/draft_clarifying/draft_planning/draft_review/draft_publishing/draft_proposed/draft_blocked/draft_cancelled）；有 onboarding 草案时它是权威阶段，未确认前禁止进入执行态；取消可从任意 onboarding 阶段发生；`draft_blocked` 可由 owner 回答/明确重试/修改回到 clarifying/planning，或取消；
- `summaryState`（见 A.1）；
- 三者独立，不互相覆盖；onboarding 不与 workPhase 混用。

### 补充状态转换

| 当前 | 事件 | 动作 | 下一 |
|---|---|---|---|
| waiting_judge | 成功但无业务变化 | 记录无进展；不增 wake；检查义务 | 仍有义务 → waiting_judge；否则按 workPhase |
| waiting_judge | stale/cancelled/skipped | 释放占用；义务仍在则重新入队 | waiting_judge 或 blocked |
| waiting_judge | timeout/failed | 计重试；释放占用 | 未耗尽 → waiting_judge；耗尽 → blocked/inconclusive |
| waiting_report | 任务失败/取消/过期/宿主无记录 | 记录 lost/failed；按 scope 重派或阻塞 | waiting_report / blocked |
| waiting_agent | agent 解释/报告到达 | 入队 thread judge | waiting_judge |
| waiting_agent | 解释完成且无需任务 | 直接 resolved（不必建节点） | 按 workPhase |
| waiting_agent | 解释/任务失败、取消、超时、宿主丢失 | 有界重试；耗尽 | blocked/inconclusive（不得永久悬挂） |
| blocked/inconclusive | 新 owner 输入/新证据/reopen | 若 scope 允许则重新评估 | waiting_judge/executing；否则 paused/scope |
| 任意 | 用户撤回输入 | 按 eventId 移除对应输入屏障；不直接回滚到屏障前状态；依据剩余输入与最新有效控制事件重新计算；不撤销已消耗预算 | 按剩余输入重新计算 |
| 任意 | plan mode 退出 / --no-start 后 start | 调用 `executionAllowed(targetGoalId)`；无 committed goal 或存在 active onboarding 时不得执行，保留/恢复原 draft 阶段 | onboarding 原阶段 / `planning`/`executing` |
| executing + waiting_owner 并存 | 有可独立推进工作 | 推进独立工作，不重复问 owner；无独立工作才 waiting_owner | executing 或 waiting_owner |

### 预算不可内部重置

- `cycleId` 只由真实 owner 输入或有效 goal change 生成；`reopen`、补判、恢复、反证**不生成新 cycle**；
- 每 cycle 持久化单调消耗：`judgeCalls`、`rejudgeCalls`、`autoActions`、`noProgress`、`wakesSent`；
- 无进展递增时点：一次 judge/action 完成后没有产生定义的真实进展；接受最后一个在途动作可以，之后禁止新动作；
- 只有 A.4 定义的真实进展（requirement 验证变化、goal/constraint 变化、新 owner 输入、有效新证据/报告、有效节点状态变化）可重置 noProgress；
- 同义 gap、改写 evidence、新建同义节点、thread 同义追问、审计/UI/reconcile 不算进展；
- `maxAutoWakes` 不能限制纯 judge→reconcile→judge 循环，因此还要有 `maxJudgeCalls / maxRejudge / maxAutoActions` 上限；
- 达到上限 → quiescent/blocked；只有真实新 owner 输入/goal change 退出。

## A.5 权限与输入表

### 输入生命周期

| 阶段 | 事件 | 动作 |
|---|---|---|
| 到达 | SDK input / steer / queue | 分配稳定 inputEventId（宿主提供；不能只靠文本/时间）；立即建立控制屏障，暂停旧自动动作 |
| 入队 | 消息仍在 queue | 不提交授权/范围/预算；允许撤回/取消 |
| 生效 | 宿主确认消息被消费/run 接受 | 提交控制/授权/scope/新 cycle；记录 inputWatermark |
| 撤回 | remove_queued / abort_and_restore / 取消 | 按 eventId 移除对应输入屏障；撤销该输入未生效授权；依据剩余输入与最新有效控制事件重新计算；不回滚已消耗预算；幂等 |
| 自动动作发送前 | 任意 wake/complete/派发 | 再次检查 controlVersion 和当前 inputWatermark |

- SDK `InputEvent` 没有 promptId/eventId；需要宿主/包装层提供稳定 ID，重复文本用 ID 区分；
- 未处理输入、相关 ledger 判断仍在运行时阻止完成，不只检查 acceptance/stop/thread；
- **唯一续跑仲裁**：插件与 native Goal continuation 共用仲裁；在 paused_by_owner / scope_uncertain / 预算耗尽（quiescent/blocked）/ summaryFailed 状态下，宿主 continuation 同样不得自动启动；插件 quiescent 不等于宿主静止，必须显式协调；
- 多条排队输入撤回：按 eventId 移除对应屏障，不直接恢复屏障前状态；依据剩余输入和最新有效控制事件重新计算控制/授权；已消耗预算不回滚。

### 授权事实

```ts
interface OwnerAuthorization {
  id: string;
  ownerMessageId: string;
  inputEventId: string;
  action: string;          // 具体动作/范围，如“只写 issue，不修复”
  target: string;          // goal/node/requirement/resource
  scope: string[];
  grantedAtSeq: number;
  version: number;
  revokedBy?: string;      // 撤回/拒绝消息 id
  status: "active" | "revoked" | "expired";
}
```

- `explicit_authorization` 必须引用 OwnerAuthorization；judge 只能判断是否存在授权，不能成为授权来源；
- `waive` 必须引用 owner 消息；拒绝/撤销/模糊回复不得解锁审批；
- 所有 reducer 统一使用该判据，不能只凭 decisionId/resolved/judge 自然语言；
- `ownerCheck` 不再是硬门禁。

### 必须修改的 reducer/消费点

| 位置 | 要求 |
|---|---|
| `state.ts:1455–1478` | `req_met` 校验关联需求/授权范围，不是任意 answered decisionId |
| `state.ts:1920–1955` | `applyStop` 不丢弃非 owner verdict 中的 decisions/结构化义务 |
| `state.ts:1888–1919` | `applyAcceptance` 消费全部 owner 项，不只第一个 |
| `state.ts:1981–2015` | ledger modify 不无条件继承旧 ownerCheck；waive 需 owner 来源 |
| `state.ts:1122–1147,1524–1544` | owner/answer/去重走 intentKey + 线程协议 |
| `state.ts:546–558` | answered 不自动解锁；按 resolved 类型处理 |
| `state.ts:913–914` | 状态验证器接受新线程状态 |
| `render.ts:60–71,283–287,460,508,539` | 不再按 answered/open 简单判断；ownerCheck 不自动 ownerPending |
| `questions.ts:620–642,657–687` | 聚合保留全部结构化义务/来源/from，不只 continue 或首个 owner |
| `index.ts:1793–1800,1872–1898,2051` | ask 取消/超时不写伪回答；open 判断迁移到线程/控制 |
| `app/api/.../answer/route.ts:48–82` | 接受 waiting_owner；携带 expectedThreadSeq/inputEventId；冲突 409；幂等；返回已提交 thread message id/version |
| `lib/smart-todo-model.ts:487–502`、`SmartTodoPanel.tsx` | 区分 waiting_owner/waiting_agent/resolved；key 用 decisionId+thread seq；旧页面不能错答新问题 |
| `ops/session-host/web-compat.ts:1293–1318,1511–1537` | HTTP 成功仅代表命令接受；提交确认由权威 reducer 返回；异步 thread judge 完成也广播状态 |
| `dispatch.ts` | 子代理 brief 携带控制状态/禁止事项/授权范围 |

### 跨问题错答防护

- 回答请求必须携带 `branchId / goalId / decisionId / expectedThreadSeq / inputEventId`；
- 权威 reducer 原子比较 expectedThreadSeq：旧问题返回冲突；重复 inputEventId 幂等；
- 成功响应带已提交线程消息 ID 和新版本；
- 前端以权威返回为准，不只乐观更新本地状态。

## A.6 存储与恢复表

### 报告采集

| 字段 | 含义 |
|---|---|
| `reportId` | 报告唯一 ID |
| `dispatchId` / `attemptId` | 绑定派发与尝试 |
| `sourceAgentId` | 来源子代理 |
| `rawText` | 原始输入全文（先持久化，不截断） |
| `summary` | 可验收五段摘要 |
| `previewOnly` / `fullAvailable` / `unavailable` | 全文可用性 |
| `version` | 报告版本，旧全文不能覆盖新版本 |

规则：

- 先持久化原始输入，再生成摘要/验收；主模型手工 report 也先存原文再进 reducer；
- preview 不标 stored 全文；预览升级全文时递增 reportVersion；旧判断失效并补判；
- 谁取全文：报告到达/摘要生成时由调度器请求/读取完整输出；确认同一 dispatch/attempt/sourceAgent；失败终态记录；
- 同一节点多个子任务：按 dispatchId/attemptId 排序，迟到的旧全文不能覆盖新报告；
- 节点关闭/归档后迟到的反证仍进入验证，生成 reopen 候选（是否自动执行看 scope）；
- 无法获取的历史全文标 `unavailable`，不能冒充完整。

### 权威读写与提交顺序

- 唯一权威读模型：API/面板/模型投影都读权威存储；journal 只做运行态恢复缓存，不再作为面板主读；
- 缓存按 store businessVersion/事件水位失效，不只按 journal mtime/size；
- 提交顺序：input 事件 → 原始报告 → reducer 业务状态 → reconcile → wake 意图 → 宿主接受 → wake 回执；
- 发送成功但回执前崩溃：按幂等键重试，至少一次投递 + 去重；不能重复成功总结；超时/重启先按 attemptId 查询宿主投递与最终消息，确认旧尝试终止/失效后才允许新尝试；
- 多条排队输入撤回：按 eventId 移除对应屏障，按剩余输入与最新有效控制事件重新计算，不回滚已消耗预算；
- native Goal continuation 与插件自动推进必须共用唯一续跑仲裁；暂停、范围不明、预算耗尽、**onboarding 未确认**时宿主 continuation 不得自动启动；`syncGoal` 在确认前只记录 native goal 身份/草案，不建 t0，且 native 替换/drop/恢复绑定 native goal 身份；
- 身份：`sessionId + branchId + goalId + eventId`；分支继承点明确；换 goal 不重用节点/verdict/decision 局部 ID；
- 磁盘失败：进入显式降级模式（会话可继续，但禁止不可恢复的自动动作，提示审计不完整）；
- 旧历史缺失字段标 `unavailable`；不能从裁剪 journal 恢复。

## A.7 目标 onboarding 与对话操作表

| 项 | 冻结规则 |
|---|---|
| 入口与旁路 | `/smart-todo goal`、native goal、`btw_promote`、`completed` 后新目标、mainline 替换、`start/--no-start` 都必须经过 onboarding；没有已确认并 init 的 goal 时任何入口不得进入 `planning/executing` |
| 主对话操作面 | `smart_todo` tool 提供 `help/ops、goal_start、goal_ground、goal_ask_owner、goal_answer、goal_plan、goal_revise、goal_propose、goal_status、goal_cancel、goal_confirm、answer、pause、resume、disable、btw/btw_add、btw_promote、view`；`init` 不是 agent 可调用 op；`RULES`/系统提示始终带简短操作说明，`help` 返回完整版 |
| 关闭时 bootstrap | 默认 dormant 时工具以受限模式可用：owner 明确要求启动时允许 `help/goal_start/goal_status` 进入 onboarding；显式 off/user_disabled 后须 owner 明确重新启用；`disable` 可经普通对话调用但必须引用 owner 消息；全新普通对话无需 slash |
| Grounding | 主对话先查 repo/memory/web/文档/环境；能自行验证不询问；只有无法自行验证且改变范围/成功标准/约束/授权的问题才 `goal_ask_owner`，每草案最多一轮汇总询问；`goal_answer` 必须引用真实 owner 消息/UI 回答 |
| Rephrase | `goal_propose` 只在 review 通过/显式跳过后发一次；绑定 `proposalId/messageId/sessionId/branchId/draftId/draftVersion/proposalSeq` 与 `deliveryState`；内容含我的理解、成功标准、计划、假设、待确认项；使用 owner 语言；发送前持久化意图，按 proposalId 幂等恢复 |
| 确认 | `goal_confirm` 必须引用真实 owner 消息/UI 确认事件，`proposal.deliveryState === "delivered"` 且 `ownerEvent.seq > proposal.deliveredSeq`、inputEventId 已生效未撤回，绑定当前 proposalId/draftId/draftVersion；UI/slash/自然语言同 payload；agent 不能自我确认；pending/failed/indeterminate、模糊/旧版本/“开始 smart todo”/无关问答后的“好”不算确认 |
| Init | 确认与 init 是一个原子 reducer 事务；`goal_confirmed` 不持久化为可执行中间态；`init` 仅内部/历史迁移并校验确认身份；未确认草案拒绝；重启/重复确认幂等 |
| 修改/取消/恢复 | 修改生成新 draftId/version，重新 grounding/planning/rephrase；取消可从任意 draft 阶段发生，不 init、不删除旧 goal；旧 goal 保持 paused，**不自动恢复**，必须 owner 明确 resume；重启恢复原 draft 阶段；部分回答/未回答保持 clarifying 或 draft_blocked；review 失败有界重试/耗尽 draft_blocked；暂停保存精确 draftPhase |
| 旧 goal | 新 goal 草案创建时旧 goal 保留历史并进入 `paused_by_owner`/`goal_change_pending`；确认后切换，取消后保持 paused |
| Native Goal | native goal 同样先建草案；确认前不挂正式任务树、不建 t0、不改变 draft 阶段；native continuation 进入唯一续跑仲裁并被阻止；替换/drop/恢复绑定 native goal 身份 |
| 草案审查 | plan review 必须在 `goal_propose` 前完成：`draft_planning → draft_review → [通过] goal_propose → draft_publishing → draft_proposed`；`[需修改] → draft_planning`；`[失败]` 有界重试/耗尽 `draft_blocked`；显式跳过才可直达 propose；依赖 draftId/draftVersion/controlVersion/inputWatermark，不依赖尚未存在的 goal/task map/ledger；草案修改/proposal/取消/确认后旧 review 拒绝；review 不能静默修改已 proposal 草案 |
| 执行谓词 | `executionAllowed(targetGoalId)` 必须同时满足 committed goal 存在、无 active onboarding、targetGoalId 匹配、control 允许；`start/--no-start/resume/quiescent/native continuation/plan mode 退出` 全部调用；有 draft 时保留原阶段 |
| UI | onboarding 显示草案版本/阶段/问题/待确认计划；确认后才显示正式任务树；面板可确认/修改/取消 |

### 阶段 0 放行清单

- [ ] A.1 完成/ack 表互斥状态与 native Goal 路径
- [ ] A.2 逐项验证严格谓词/过期/分页
- [ ] A.3 判断依赖/partial 替换/补判
- [ ] A.4 状态转换/预算不可重置
- [ ] A.5 输入/授权/全部 reducer 消费点
- [ ] A.6 报告采集/权威读写/恢复幂等
- [ ] A.7 目标 onboarding：goal_start/grounding/planning/rephrase/owner 确认/原子 init、主对话对话操作面、关闭时 bootstrap、旧 goal/native Goal 边界、确认 proposal 身份与恢复幂等
- [ ] A.1/A.3–A.6 v5 补充：总结超时查询/重启恢复、partial 版本隔离、排队输入撤回重算、native Goal 续跑仲裁、waiting_agent 失败终态
