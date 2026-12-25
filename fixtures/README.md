# 上游 ACP fixtures（协议采集说明）

本目录记录针对上游 `--profile acp` 的 ACP 线缆采集（原固定版本 `@deepseek-ai/dsh`，智序沿用同一 ACP 线缆形状），
用于归一化层回归，不依赖文档推测字段。

> 2026-12-23 起智灵只接智序（DECISIONS D29）：采集脚本 `fixtures/capture.mjs` 与 `fixtures/dsh-home/`（含真实私密会话日志副本）已删除；`fixtures/raw/` 的历史录像继续作为 `test/normalize.test.ts` 的回归基准，下文「环境与复现」仅作历史记录。需要新的录像时，用真实智序跑 `npm run smoke:paths` 并按需自行采集，私密日志不入库。

## 环境与复现（历史）

- Node: 使用 `node --version` 记录实际采集版本；运行要求见根 `package.json` 的 `engines`
- DSH: 使用当前固定版本安装目录下的 `@deepseek-ai/dsh/lib/bin.js`
- 隔离 `DSH_HOME`: `fixtures/dsh-home`（从 DSH 的 `profiles/acp` 拷贝 profile，无凭据落盘）
- 隔离 workspace: `fixtures/workspace`，同时作为子进程 cwd
- 凭据：采集脚本从本机环境变量或仓库根 `.env` 读入内存后仅注入子进程环境变量，不写入任何 fixture；`.env` 不得提交

重新采集：

```powershell
node fixtures/capture.mjs all
# 或指定场景：
node fixtures/capture.mjs 01-initialize 04-tool-approval
```

每个场景生成：
- `raw/<场景>.jsonl`：双向原始 JSON-RPC，每行 `{t(相对毫秒), dir('c2s'|'s2c'|'proc'), msg}`
- `raw/<场景>.stderr.log`：子进程 stderr，便于排查
- `raw/profile-acp.dump-config.yml`：`dsh --profile acp --dump-config` 结果
- `raw/sessions.json`：场景间共享的 sessionId 映射（07 依赖 04 的会话）

## 真实会话日志（已移除）

真实 `session.v4.jsonl.zstd` 日志及其回放测试（`test/dsh-session-log.test.ts`）已随 DSH 回退路径一并删除；智灵不再读写上游会话日志。

## 实测结论

### 1. 方法与能力（01-initialize）

`initialize`（protocolVersion=1）返回：

```json
{
  "protocolVersion": 1,
  "agentInfo": { "name": "deepseek-harness-acp", "version": "0.0.1" },
  "agentCapabilities": {
    "mcpCapabilities": { "http": true },
    "promptCapabilities": { "image": false, "audio": false, "embeddedContext": false },
    "sessionCapabilities": { "close": {}, "list": {}, "resume": {} }
  },
  "authMethods": []
}
```

- 没有 `session/load`；调用 `session/load` 返回 `-32601 Method not found`。
- 没有 `session/set_model`；模型切换走 `session/set_config_option`。
- `session/list` 不返回当前进程内活跃的会话；`session/close` 之后才会出现在列表里。
  实测列表元素为 `{ "sessionId", "cwd" }`（未见 `createdAt` 字段）。

### 2. session/new（02-new-session）

请求 `{ "cwd": "<绝对路径>", "mcpServers": [] }`，返回 `{ sessionId, configOptions }`。
相对 cwd 报错：`-32602 Invalid params: cwd must be an absolute path: relative/path`。

`configOptions` 两项（均为 select）：

- `id=model`，`category=model`，分组 `deepseek-official`（DeepSeek API）；
  `currentValue` 为 `JSON.stringify([provider, model])`，本机当前为 `["deepseek-official","deepseek-v4-flash"]`；
  选项：`deepseek-v4-flash`、`deepseek-flash`（显示名 DeepSeek-V4.1-Flash）、`deepseek-v4-pro`。
- `id=reasoning_effort`，`category=thought_level`，`currentValue=high`，选项 off/low/high/max。

**重要**：profile 里 `sandbox-policy.workspaceRoot = process.cwd()`（见 dump-config 第 150 行），
即沙箱工作区边界取的是 **dsh 进程启动时的 cwd**，不是 `session/new` 的 cwd。
因此网关必须按会话以 `cwd=会话工作区` 启动 dsh 进程（一进程一会话天然满足）。

### 3. 一次普通 prompt（03-prompt-text）

`session/prompt` 参数 `{ sessionId, prompt: [{ type: "text", text }] }`，响应仅 `{ stopReason: "end_turn" }`
（没有 `usage` 字段，也没有 tokens/cost/model）。通知 `session/update` 实测只收到两条：

1. `agent_message_chunk`：`{ messageId, content: { type: "text", text: "pong" } }`
   —— 是**提交后的整块文本**，不是 token 级流式增量。
2. `usage_update`：`{ used: 7500, size: 1000000 }` —— 只有上下文占用，没有 token 类型拆分、缓存、费用。

### 4. 审批（04-tool-approval / 04a-inworkspace-write / 05-tool-reject）

- 工作区内普通写文件**不触发审批**（04a：`write` 直接 completed）。
- 审批 = 模型请求沙箱提权：模型在工具入参里带 `sandbox_permissions`（如 `danger-full-access`）与 `justification`。
- 线上顺序（04，已核对原始 jsonl 时序）：

```
agent_thought_chunk
usage_update
tool_call          toolCallId=call_..., title="write", kind="other", status="in_progress",
                   rawInput={ file_path, content, sandbox_permissions, justification }
session/request_permission  (4ms 后，仅含 sessionId / toolCall.toolCallId / options)
  options: [{optionId:"allow-once", name:"Allow once", kind:"allow_once"},
            {optionId:"reject-once", name:"Reject", kind:"reject_once"}]
tool_call_update   status="completed", content=[{type:"content", content:{type:"text", text:"..."}}]
agent_message_chunk / usage_update
```

- 审批请求本身**不含命令、路径、理由**；必须在收到 `session/request_permission` 时用 `toolCallId`
  回查之前已收到的 `tool_call`（实测 wire 顺序保证 `tool_call` 先到，有 4ms 间隔）。
- 响应格式：`{ "outcome": { "outcome": "selected", "optionId": "allow-once" } }`；
  其他任何 optionId 都被视为 `rejected`；`{ "outcome": { "outcome": "cancelled" } }` 视为取消。
- 拒绝后（05）：`tool_call_update` 的 `status="failed"`，`content` 文本为拒绝说明，文件未创建，
  但整轮仍以 `stopReason: "end_turn"` 正常结束。

### 5. 取消（06-cancel）

prompt 发出 400ms 后发送 `session/cancel { sessionId }`（通知，无 id），
prompt 响应 `{ stopReason: "cancelled" }`，**没有任何 `session/update`**（未提交的块全部丢弃）。

### 6. 会话恢复（07-resume）

新进程 `initialize` 后 `session/resume { sessionId, cwd, mcpServers: [] }`：
- 返回 `{ configOptions }`，**不重放历史事件**；
- 随后 prompt 能正确回答上一轮的内容（实测答出 `approval.txt`）——恢复的是持久 Agent 上下文，不是 UI 回放。
- 因此壳侧 transcript 必须自己落盘，UI 回放只能靠壳侧数据。

### 7. 错误形状（08-errors）

| 场景 | 结果 |
|---|---|
| resume 不存在的会话 | `-32602 Invalid params: session is not resumable: does-not-exist` |
| resume cwd 不匹配 | `-32602 Invalid params: session cwd does not match: <cwd>` |
| resume 已活跃会话 | `-32602 Invalid params: session is already active: <id>` |
| prompt 不存在的会话 | `-32602 Invalid params: unknown session: nope` |
| session/new 相对 cwd | `-32602 Invalid params: cwd must be an absolute path: relative/path` |
| 未知方法 session/load | `-32601 "Method not found": session/load`，`data:{method}` |
| 同会话并发第二个 prompt | `-32602 Invalid params: a prompt is already in flight for this session`；首轮仍正常结束 |

### 8. 畸形 JSON（09-malformed-json）

向 stdin 写入 `{not valid json` 后进程不退出，后续 `session/list` 仍正常响应（该行被静默忽略）。

### 9. 配置切换（10-config-option）

`session/set_config_option { sessionId, configId: "reasoning_effort", value: "low" }`
返回完整 `{ configOptions }`（currentValue 已变为 low）；无额外 `config_option_update` 通知。
`model` 的 value 必须是 `JSON.stringify([provider, model])` 字符串。

## 对网关实现的直接约束

1. 一进程一会话，子进程 `cwd` 必须等于会话 workspace（沙箱 workspaceRoot 取进程 cwd）。
2. 壳侧自存 transcript；上游 `resume` 不重放历史；resume 失败时必须冷启动 + 注入摘要。
3. `text`/`thought` 事件带 `delta: true`（每块追加语义），UI 按 `messageId` 累积。
4. 审批必须用 `toolCallId` 关联 `tool_call` 的 `title + rawInput`；关联失败/超时/断连一律拒绝。
5. 成本/缓存/token 拆分/模型名：ACP 不提供，首版不展示，延期到有 telemetry 的 adapter。
6. 所有 `session/update` 未知类型必须落原始日志并降级为通用 note，不能抛错。
