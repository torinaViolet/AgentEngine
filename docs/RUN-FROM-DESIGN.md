# AgentEngine runFrom 接续设计

设计稿 · 2026-11-16 · 基线 AgentEngine 3.0.3（`cb64c77`）

`Agent.runFrom()` 从新输入、指定回复或已保存的运行恢复点开始执行。业务可以选择接续位置、构造本次模型上下文，并决定把生成内容合并到现有回复还是创建新回复。需要跨应用重启的任务从首次执行起使用 `runFrom()` 和持久化存储。

`runFrom()` 可以直接调用，`continue()` 和 `resume()` 开启 `persistInstruction` 后也使用同一执行流程。`resume()` 接手这类运行时使用其已保存的恢复点。新入口复用 Message、Session、PromptBuilder、Generator 和 ToolExecutor，使用 Session v3 格式。 [3.0 API](./API.md)

## 公开接口

```ts
import type {
  AgentResult, Message, MessageContent, MessageData, PromptContext,
  PromptTransformResult, RunOptions, SessionData,
} from "@notic/agent-engine";

export type RunFromPosition =
  | { type: "tree"; nodeId: string }
  | {
      type: "list" | "agent";
      rowId: string;
      candidateId: string;
      messageIndex: number;
      messageId: string;
    };

export type RunFromSource =
  | { kind: "input"; input: MessageContent | Message }
  | { kind: "reply"; position: RunFromPosition; fork?: boolean }
  | { kind: "run"; runId: string; afterStepId?: string; fork?: boolean };

export interface RunFromResolvedSource {
  kind: RunFromSource["kind"];
  position: RunFromPosition;
  turnId?: string;
  fromRunId?: string;
  fromStepId?: string;
}

export interface RunFromThinkingPart {
  position: RunFromPosition;
  messageId: string;
  partId: string;
  text: string;
}

export interface RunFromContextInput {
  source: RunFromResolvedSource;
  history: readonly Message[];
  thinkingParts: readonly RunFromThinkingPart[];
  draft: PromptContext;
  stepIndex: number;
  signal: AbortSignal;
}

export interface RunFromContextOptions {
  instruction?: string;
  persistInstruction?: boolean;
  replayThinking?: false | { scope: "reply" | "turn"; role: "assistant" | "user" };
  build?: (input: RunFromContextInput) =>
    Message[] | PromptTransformResult | Promise<Message[] | PromptTransformResult>;
}

export type RunFromCommitDecision =
  | { mode: "append"; at?: RunFromPosition }
  | { mode: "create"; at?: RunFromPosition };

export interface RunFromCommitInput {
  source: RunFromResolvedSource;
  currentEnd: RunFromPosition;
  generated: Message;
  stepIndex: number;
  partial: boolean;
  signal?: AbortSignal;
}

export type RunFromCommit = RunFromCommitDecision | ((input: RunFromCommitInput) =>
  RunFromCommitDecision | Promise<RunFromCommitDecision>);

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type SettledToolStatus = "completed" | "failed" | "rejected";

export type RunFromToolResolution =
  | { executionId: string; action: "record"; status: SettledToolStatus; value: JsonValue }
  | { executionId: string; action: "retry" };

export interface RunFromOptions extends RunOptions {
  from: RunFromSource;
  context?: RunFromContextOptions;
  commit?: RunFromCommit;
  store?: RunFromStore;
  toolResolutions?: readonly RunFromToolResolution[];
}

export interface RunFromRecovery {
  id: string;
  rootRunId: string;
  runId: string;
  turnId?: string;
  stepId?: string;
  position: RunFromPosition;
  path: SavedRunFromPath;
  phase: "model" | "tools" | "closed";
}

export interface RunFromResult extends AgentResult {
  recovery: RunFromRecovery;
}

export type RunFromErrorCode =
  | "invalid_options" | "unsupported_session" | "session_busy" | "session_conflict"
  | "recovery_missing" | "recovery_closed" | "invalid_recovery" | "later_tool_activity"
  | "invalid_context" | "invalid_commit" | "invalid_tool_resolution" | "tool_outcome_unknown"
  | "storage_failed" | "abort" | "timeout" | "max_steps" | "generation_failed"
  | "tool_failed" | "hook_failed";

export declare class RunFromError extends Error {
  readonly code: RunFromErrorCode;
  readonly result?: RunFromResult;
  readonly recovery?: RunFromRecovery;
  readonly tools?: readonly SavedRunFromTool[];
  readonly cause?: unknown;
}
```

`Agent` 新增方法 `runFrom(options: RunFromOptions): Promise<RunFromResult>`。新类型从包根和 `./agent` 导出。`RunFromStore` 与 `SavedRunFromTool` 的数据契约见下文。

`messageIndex` 从 0 开始。列表位置同时核对行、候选、索引和预期的消息 ID。首版适配 `TreeSession`、`ListSession` 的两种候选单位和 `AgentSession`。其他 `SessionLike` 在新入口报告 `unsupported_session`。

### 输入、上下文和写回默认值

| `from.kind` | 读取的起点 | 第一次新模型请求 | 写回默认值 |
| --- | --- | --- | --- |
| `input` | 当前选中的可用历史，追加一条 User 并建立 Turn | 正常构建上下文 | 创建新回复 |
| `reply` | 指定位置的 Assistant 回复 | 把该回复已有的思考作为临时 Assistant 文本，再加续写指令 | 首段合并到原回复，后续步骤创建新回复。显式 `fork` 时首段也创建新回复 |
| `run` | 所指任务最近的恢复点。指定 `afterStepId` 时，从该步骤及其工具批次结算后的位置起步 | 把已保存的工具结果纳入历史，再加任务接续指令。额外思考文本由业务开启 | 创建新回复 |

`input` 接受用户消息或可转换为用户消息的内容。`reply` 要求目标回复可作为模型历史的结尾，且自身没有工具调用。`runId` 可以取自恢复链上的任一 Run，默认找到该链最新的恢复点。传入 `afterStepId` 后，目标步骤必须属于这条恢复链并形成完整的请求历史。若希望接续仍在执行的工具批次，使用当前恢复点。

`RunOptions` 中的信号、生成参数、流式选项、思考协议、超时和工具策略继续适用。默认流式生成、最多 10 个新模型步骤、顺序执行工具，确定的工具失败作为结果发给模型。总时限覆盖此次模型、工具和审批。单次请求时限按本次选项、Agent、Generator 的顺序取值，两项时限缺省或为 0 时不限时。`maxSteps: 0` 表示不限模型步骤。长度截断默认按 `lengthPolicy: "error"` 处理。显式 `"complete"` 允许无工具调用的截断回复结算，截断的工具调用始终走失败处理。 [运行配置](./API.md#agent自主运行与提交)

各入口共用 Agent 和 Session 的活动运行互斥，`abort()` 可以停止当前的 `runFrom()`。直接调用 `runFrom()` 时使用返回值、错误和存档跟踪运行。通过 `continue()` 或 `resume()` 调用时，`lastRunState` 也记录此次运行，供同一实例继续接手。

### 请求上下文

- `instruction` 省略时，回复接续使用「继续上一条回复，避免重复」，任务接续使用「根据已有结果继续任务，避免重复已完成的操作」。`input` 默认直接使用提交的用户输入。空字符串关闭额外指令。
- `persistInstruction` 默认使用临时指令。设为 `true` 时，首个新模型请求前将指令保存为当前路径的一条 User 消息，并计入已有 Turn 的输入。先接手工具时，指令紧跟已结算的工具结果。恢复点若停在该指令上，使用已有消息。持久化指令后的会话末尾是 User，`reply` 默认创建新回复，显式提交也使用 `create`。
- `replayThinking: false` 关闭额外的思考文本。`scope: "reply"` 读取选定的回复，适用于 `reply`。`scope: "turn"` 按当前接续路径从该 Turn 的用户输入收集到接续位置，包含独立工具调用消息中的已保存思考块。同一位置里的每个思考块按原顺序收录一次。当前历史缺少可核对的 Turn 时返回 `invalid_context`，业务可以通过 `build` 按自己的轮次归组。
- 回传内容作为普通文本合成指定角色的一条临时消息。当角色为 User 且同时有接续指令时，两者放在同一条临时 User 消息的不同段落。`RunOptions.thinking` 单独负责历史思考块的 Provider 协议编码。
- 默认回传和临时指令只加在此次调用的第一个新模型请求中。若先处理遗留的工具批次，等结果进入历史后再构造该请求。`build` 在每次模型请求时收到历史快照、所选范围内的思考块、默认草稿和从 0 开始的 `stepIndex`。返回值交给 `PromptBuilder` 的注入和转换，再经过 `beforeRequest`。引擎检查最后的工具调用与结果配对，临时消息只进入请求上下文。

### 提交与结果

`commit` 支持静态写法，以及按每步生成结果选择写法的回调。静态 `commit` 用于首个新模型步骤，后续步骤默认 `create`。回调会在每次提交前收到脱离会话的生成快照，也可对保留片段单独给出决定。

- `append` 要求 `at` 是已验证路径末尾的一条可续写 Assistant 回复。省略 `at` 时使用当前末尾。唯一出现的目标以原消息 ID 保存。首版对多处共享的 Message 返回 `invalid_commit`，业务可以选择在指定位置创建新回复，避免一次编辑同时改动多个候选。
- `create` 在本次执行路径的末尾创建回复。`at` 用来确认具体写入位置，省略时使用已解析的末尾。从较早位置继续时，由 `from.fork` 先建立执行分支，之后的提交沿该分支进行。
- 生成的正文和工具协议消息按实际提交方案处理。合并正文时，工具调用及其相关思考保存在独立的助手消息里。工具结果属于发出调用的模型步骤，始终沿本次执行的候选追加。原有 `beforeCommit` 和 `beforeAppend` 可编辑提交草稿，写入前再次校验目标和协议关系。
- 流中断、被取消或超时时，默认提交可用的文本、思考和媒体片段。残缺的工具调用从可提交片段中移除。片段沿统一的提交和持久化流程，取消后的收尾使用仍有效的存储租约，提交钩子的 `signal` 可以省略。Provider 已报告的部分用量计入对应 Step。若冲突或写入失败，错误结果通过 `unapplied` 或 `unappliedToolResults` 交回尚未提交的内容。
- 写入确认后发布 `messageCommitted` 并调用 `afterCommit`。需要和消息一起落盘的业务字段在提交前处理。存储适配器的确认是推进恢复点的依据。`afterCommit` 失败时保留已保存的进度。运行结算后触发 `runFinished` 和 `afterRun`，结算后的钩子错误也通过 `RunFromError` 带回已保存的结果。

完成时返回 `RunFromResult`。首份运行存档获得确认后，运行正式开始。失败时抛出带 `code` 的 `RunFromError`，如果运行已经开始，`result` 包含进度、停止原因及最近确认的恢复点。位置冲突携带原位置。工具结果未确认或从历史位置恢复遇到后续工具活动时，错误携带相关工具记录。

本次 Run 的 `usage` 统计本次新发出的模型请求。恢复后继续处理的旧工具调用保留原 `runId`、`stepId` 和内部执行 ID。普通 Run 记录使用现有 `kind`，分别为 `chat`、`continue` 或 `resume`。接手已有任务时，记录同一个 Turn，并用 `resumedFrom` 指向本次接手的 Run。

### 调用示例

```ts
// 首次运行即保存恢复点
await agent.runFrom({
  from: { kind: "input", input: "整理本轮任务的材料" },
  store,
});

// 以 User 身份回传本轮已保存的思考，在接续位置后创建回复
await agent.runFrom({
  from: { kind: "run", runId },
  store,
  context: {
    replayThinking: { scope: "turn", role: "user" },
    instruction: "参考本轮已有思考和已保存的工具结果，继续完成任务。",
  },
  commit: { mode: "create" },
});

// 补完一条已经保存在会话里的回复
await agent.runFrom({
  from: { kind: "reply", position: { type: "tree", nodeId: partialReplyNodeId } },
  commit: { mode: "append" },
});
```

## 恢复点存储与校验

### 数据和存储接口

恢复存档包含原样的 `SessionData` 和独立版本的恢复记录。应用可以分表保存，只要会话、执行记录和本次恢复状态能在同一个事务中提交。`Session.toJSON()` 继续产出现有格式。省略 `store` 时，`runFrom()` 使用本 Agent 实例内的存档。应用重启后恢复任务使用同一个持久化适配器。 [Session v3 格式](./API.md#公开存储结构)

```ts
export type SavedRunFromToolState =
  | { state: "pending" }
  | { state: "started"; leaseToken: string }
  | { state: "unknown" }
  | { state: "settled"; status: SettledToolStatus; result: MessageData };

export interface SavedRunFromTool {
  executionId: string;
  runId: string;
  stepId: string;
  ordinal: number;
  toolCallId: string;
  name: string;
  arguments: string;
  progress: SavedRunFromToolState;
}

export type SavedRunFromPath =
  | { type: "tree"; cursor: string }
  | {
      type: "list" | "agent";
      rows: readonly { rowId: string; candidateId: string }[];
      excludedRows?: readonly { rowId: string; candidateId: string }[];
    };

export interface SavedRunFromPoint extends RunFromRecovery {
  requestFingerprint: string;
  tools: readonly SavedRunFromTool[];
  instructionMessageId?: string;
}

export interface SavedRunFromTask {
  rootRunId: string;
  headPointId: string;
  points: readonly SavedRunFromPoint[];
}

export interface RunFromSaveData {
  format: "agent-engine-run-from";
  version: 1;
  session: SessionData;
  tasks: readonly SavedRunFromTask[];
}

export interface RunFromStoredSession {
  revision: number;
  lastWriteId: string;
  data: RunFromSaveData;
}

export interface RunFromLease {
  sessionId: string;
  token: string;
  expiresAt: number;
}

export interface RunFromStoreWrite {
  lease: RunFromLease;
  expectedRevision: number | null;
  writeId: string;
  data: RunFromSaveData;
}

export interface RunFromStore {
  read(sessionId: string): Promise<RunFromStoredSession | undefined>;
  acquire(sessionId: string, expectedRevision: number | null): Promise<RunFromLease>;
  renew(lease: RunFromLease): Promise<RunFromLease>;
  write(input: RunFromStoreWrite): Promise<RunFromStoredSession>;
  release(lease: RunFromLease): Promise<void>;
}
```

恢复点使用现有会话和执行记录中的 ID。`runId` 指推进该恢复点的运行，`stepId` 可以是同一恢复链上被接手的模型步骤。工具批次尚未写入会话时，结果保存在 `settled.result`。批次写入后，结果消息沿用这份数据的 ID，供原 Step 和工具执行记录引用。存储实现可对同一条已保存的消息按 ID 去重，读取时还原为 `MessageData`。 [执行记录](./API.md#查询与记录)

存储修订号从首次写入开始递增，`expectedRevision: null` 表示尚无记录。`acquire` 原子核对修订号并取得该会话的执行权。租约使用存储的时钟和有效期，每次重新取得执行权都分配新的令牌。`renew`、`write` 和 `release` 都校验令牌，`write` 还核对期望修订号。应用持久化会话编辑和位置选择时也用同一个修订号协调更新。并行工具的状态写入在同一租约内排队。相同 `writeId` 的最近一次提交可幂等确认，写入响应丢失时通过当前版本与 `lastWriteId` 核查。

### 保存顺序

1. 完成输入、位置和写入方案的前置校验，取得本地 Session 租约及存储执行权。新任务把初始用户输入、Turn、Run 和第一份 `model` 恢复点一起保存。已有回复接续在同一事务中记录起点和新 Run。
2. 每次模型输出提交时保存会话变更、Step 和用量。模型请求有效完成且工具调用内容完整时，保存调用消息、原始顺序、稳定的执行 ID 和 `pending` 状态，将恢复点推进到 `tools`。通过结束策略判定完成的最终回复与 Run 完成状态一起保存为 `closed`。保留的中断片段对应一个可再次发起模型请求的 `model` 恢复点。
3. 每项工具通过参数校验和当前审批后，实际启动前写入 `started`，拿到确认再复查取消、工具注册状态和会话所有权。取得确定结果后逐项写入 `settled`，并行执行也如此。若最后一次校验拦住了启动，仍在运行的执行者可以明确恢复该项的 `pending` 状态。
4. 全部工具有确定结果后，按原调用顺序把结果成对写入会话，更新原 Step 的执行记录，同时推进到 `model`。下一次模型请求以这个已确认的位置为起点。

写入采用提议快照，经存储确认后发布到 live Session。写入前后都校验本地请求上下文。若保存期间业务编辑了 live 会话，保留业务编辑并报告冲突，已确认存档保留在原位置。存储修订号变化时重新读取，能确认只是业务标签或普通元数据变动时，基于最新业务字段重新提交。位置、请求内容或租约冲突时停止推进。写入结果不明时先核查写入 ID，随后才能开始下一项工具。已启动的工具结果优先记入原批次的存档，应用重新进入原位置时再写入会话历史。

### 位置和版本校验

恢复前检查存档版本、会话 ID、包含该 Run 的恢复链、Turn 和 Step 引用、目标位置，以及工具出现序号、调用 ID 和结果归属。存档内部损坏报告 `invalid_recovery`。当前会话的位置发生变化报告 `session_conflict`。树路径从目标节点的父链恢复。列表路径按行和候选恢复，并核对最后一条消息在候选中的索引。较早行分出的候选记录被保留的后缀行及其候选，校验时通过这些结构 ID 识别原后缀，请求仅构造到接续位置。新增行或后缀候选切换按位置冲突处理。

`requestFingerprint` 使用固定顺序的 JSON 数据生成版本化摘要。输入包括系统消息的 ID 与 `requestRevision`，以及截至恢复位置的每个结构位置、消息 ID 与 `requestRevision`。恢复时同时核对活跃路径和末尾，避免在同一前缀后已经追加新输入时接错任务。普通 tags 和业务 metadata 可以变化，请求相关元数据与内容编辑通过 `requestRevision` 检出。列表现有 `context` 值用于历史有效性校验，恢复摘要单独生成。 [请求版本和列表指纹](./API.md#listsession-与-agentsession)

## 分支切换

| 场景 | 接续行为 |
| --- | --- |
| A 分支中断后选中 B | 返回 `session_conflict` 并附上 A 的位置和选中路径。应用可以引导用户重新选中 A |
| 切回 A | 路径、末尾和请求版本核对通过后，可从 A 的恢复点继续 |
| A 的消息被编辑、删除或移动，或尾部已有新输入 | 返回 `session_conflict`。业务可以用当前历史开始新的执行 |
| 工具启动后切换分支 | 停止启动后续工具。已取得的结果写回原批次的存档，等原位置核验后进入会话历史 |
| 业务明确选择当前路径的较早回复或 Step | 指定 `fork: true`。树会话从该节点创建新路径。列表和 Agent 会话在该行复制截至指定位置的消息引用，建立并选中新候选，后续行保留为失效历史 |

`fork` 创建独立的恢复链。`afterStepId` 选择较早位置时，检查同一路径后续是否有已启动、已有结果或执行无法确认的工具。遇到这类记录返回 `later_tool_activity`，附上执行事实，供业务选择最新恢复点或依据实际结果准备新任务。切点必须包含一段完整的工具协议历史。

## 工具只完成一部分

工具执行 ID 在模型提交调用清单时分配，以 `stepId` 和调用序号区分每次出现。厂商的 `toolCallId` 用于模型上下文里的调用与结果配对。同一厂商 ID 跨步骤重复时，工具执行 ID 仍各自独立。

| 存档状态 | 接续行为 |
| --- | --- |
| `settled` | 复用已确认的结果，包括明确失败或拒绝。以原工具执行 ID 归档 |
| `pending` | 在当前工具注册表和策略下校验参数与授权。需要审批时重新发起审批 |
| `started` 且原租约仍有效 | 本次接手返回 `session_busy`，由现有执行者继续推进 |
| `started` 且执行权已失效，或 `unknown` | 将结果视为待核对。默认返回 `tool_outcome_unknown`，等业务补齐这批未知项后再启动该批剩余的 `pending` 工具 |

`toolResolutions` 用于 `from.kind: "run"` 的遗留批次。`record` 把业务按执行 ID 查到的确定结果转换成对应的 Tool 消息。`retry` 表示业务已确认该工具可用原 `toolExecutionId` 幂等重试。重试仍经过当前的参数校验、授权和审批。每个决定先校验是否对应本批未知项。处理决定覆盖全部未知项后，随接手记录一起持久化。获准重试的调用进入 `pending` 并使用原 ID，在启动前再次保存为 `started`。

进程可能在工具生效后、结果落盘前退出。已启动的调用在取消、超时或传输失败后缺少明确结果时同样按未知处理。审批拒绝保存为明确结果，确定失败按 `toolErrorPolicy` 处理。`pause` 或 `throw` 中断批次时保存其余待执行项供下次接续。工具历史送入模型时沿用保存的结果，新模型步骤发出的调用按当前策略处理。

## 应用重启

1. 应用用 `store.read(sessionId)` 取回原子存档，从 `data.session` 恢复 Session 后创建新的 Agent，并装配 Provider、工具、审批和业务回调。
2. 使用 `runFrom({ from: { kind: "run", runId }, store })` 接手。同一次任务的旧 `runId` 定位到该恢复链最近的进度。按需要重新传入 `context` 和 `commit`，本次传入的配置决定新的请求与写回。函数和 Provider 由应用在新进程装配。
3. 从 `model` 恢复点开始时，用已确认的历史发起新模型请求。从 `tools` 恢复时，先结算遗留批次。若上一进程在新请求中退出且片段已经提交，该片段可以作为任务上下文，也可明确从回复位置接写。
4. 若两个实例同时尝试接手，存储只授权其中一个。原租约失效后，旧持有者的后续提交会被拒绝。若旧 Run 仍标记为 `running`，新 Run 开始时将它结算为中断。新 Run 关联 `resumedFrom`，恢复链的最新位置在同一次写入内推进。

旧 Session v3 可以直接导入，也可以用 `runFrom({ from: { kind: "reply", position } })` 补完已保存的回复。从 Run 恢复需有对应的恢复记录。应用只持有旧会话 JSON 时，`kind: "run"` 返回 `recovery_missing`，仍可选择已保存的回复或写入新输入。 [旧会话导入与恢复语义](./API.md#agent自主运行与提交)

## 实现顺序

1. **位置解析与写回。** 在三种内置会话上实现位置解析、活跃前缀校验、尾部写回和显式分支。先用固定消息验证选择、共享消息以及历史后缀的行为。
2. **恢复数据与存储。** 实现版本化存档、请求摘要、内存适配器、原子写入和租约契约。用持久化测试适配器验证 CAS、租约过期和重启往返。
3. **新入口和模型阶段。** 接入 `runFrom()`、默认选项、思考回传、构造回调与提交回调。先覆盖无工具、片段保留和统一持久化，再验证事件、运行预算与追踪记录。
4. **工具阶段与未知结果。** 让新路径使用已分配的执行 ID，在实际调用前确认保存，逐项记录结果。补齐审批重入、未决批次、结果补录和幂等重试。
5. **恢复流程验收。** 验证跨进程、分支切换和故障注入。补公开类型和 API 示例，并运行现有全量测试、浏览器构建和包导出检查。

## 测试用例

| 编号 | 场景 | 验收结果 |
| --- | --- | --- |
| RF-01 | `input`、`reply`、`run` 的默认值 | 入参、提示词和写回与默认表一致。从 Run 恢复沿用原 Turn 和已存的用户输入 |
| RF-02 | 无效输入、过期位置、共享 Message 上的 `append`、不支持的会话 | 报告对应错误。Provider 和工具调用次数均为 0，前置校验失败前的会话内容和执行记录保持原值 |
| RF-03 | 整轮 `thinking` 以 User 回传，包含多步和独立工具调用消息 | 只收集当前路径中截至接续点的思考块，顺序及角色正确。会话导出不含临时消息 |
| RF-04 | `build` 编辑快照，按生成步骤决定 `append` 或 `create` | 请求改写与会话编辑隔离，写回落在实际位置。普通提交和保留片段都触发提交钩子 |
| RF-05 | A 转 B、回到 A、同路径追加输入、编辑正文和普通业务字段 | 错分支或内容冲突在请求前被发现。选回原位置和仅业务字段变更时可恢复 |
| RF-06 | 同一消息 ID 出现在不同树节点，或两个列表候选共享回复 | 位置按实际节点或候选区分。显式 `create` 的工具轨迹和最终回复出现在所选路径 |
| RF-07 | 从较早 Step 显式分支，及该 Step 之后有工具执行 | 可用的切点建立新分支，旧后缀保留。发现后续工具活动时报告执行事实，模型及工具调用次数均为 0 |
| RF-08 | 工具 A 已结算、B 待启动、C 结果未知 | 未决时返回 C 的执行 ID。补录 C 后只执行 B，并按原顺序把 A、B、C 的结果发给模型 |
| RF-09 | 对未知工具显式 `retry`，注册表变化或审批再次被拒绝 | 复用原执行 ID，当前批准规则生效。跨步骤重复的平台调用 ID 不合并执行记录 |
| RF-10 | 工具启动前落盘失败，或保存 `started` 后进程退出 | 写入失败时工具调用次数为 0。进程退出后按未知状态恢复，应用能够补录确认结果 |
| RF-11 | 分支切换或超时发生在工具执行中 | 停止推进原会话。取得的明确结果留在原批次存档，缺结果的调用进入待核对状态 |
| RF-12 | 进程在首次模型请求、模型片段提交后、部分工具完成后和最终提交后退出 | 新实例读取各自阶段并接续。已关闭的恢复点抛出 `recovery_closed`，模型请求计数保持为 0 |
| RF-13 | 两个进程争抢同一存档，旧租约过期或写入确认丢失 | 只有一个有效执行者推进。拒绝旧令牌的写入，按写入 ID 核对已确认的提交 |
| RF-14 | 流式截断、取消、超时、已报告的部分用量 | 可用片段与用量一起保存。残缺调用的执行次数为 0，恢复后发起的新模型步骤可正确结算 |
| RF-15 | Session v3 与恢复存档分别往返，读取 3.0.3 旧快照 | 原会话格式正常导入。旧回复仍可补写，缺少任务恢复点时返回 `recovery_missing` |
| RF-16 | 既有 Agent、独立 ToolExecutor、legacy、浏览器和包导出 | 旧入口现有测试继续通过，新入口导出在 Node 和浏览器均可使用 |

恢复测试使用假 Provider、可计数工具和能在指定写入位置中断的存储适配器。跨进程用例在指定存档阶段向子进程发送 `SIGKILL`，由另一个进程从同一存储创建 Agent，再断言请求上下文、实际副作用次数、恢复点版本、结构位置和执行归属。租约边界由测试存储的时钟控制。 [跨进程验收测试](../test/v3/run-from-process.test.ts) [既有 Agent 测试](../test/v3/agent.test.ts) [续写恢复测试](../test/v3/continuation-recovery.test.ts)
