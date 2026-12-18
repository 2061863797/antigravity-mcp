# Antigravity MCP

把本机的 Antigravity CLI（`agy`）包装成标准 MCP 服务，让任意支持 MCP 的 agent（Codex、Claude Code、Cursor 等）把分析、编码和复核任务委派给 agy。

- **MCP 负责**：启动 agy、汇报进度和结果、管理后台任务、停止进程。
- **调用方 agent 负责**：检查文件改动、运行测试、验收成果。

直接调用本机 agy，不调用 Gemini API，不保存账号凭据。

**版本 2.1.3 · 结果协议 schemaVersion 3 · 本地 stdio 传输**

升级到 2.1.3 前请先结束旧任务。只读委派现在拒绝全部终端命令，包括 `git status` 和 `rg`。Windows 上可能已启动的任务必须有匹配的 Job 退出凭据才能回收，详见下方迁移说明。

## 提供的工具

| 工具 | 用途 |
| --- | --- |
| `antigravity_ask` | 问答、分析、调研、代码审核 |
| `antigravity_code` | 在指定目录完成编码 |
| `antigravity_status` | 带 `task_id`：查询任务进度和结果；不带：查询 agy 原生额度 |
| `antigravity_cancel_task` | 停止任务及其所有子进程，保留已有文件改动。若执行已完成但收尾失败，则重试收尾并返回原执行结果 |

## 快速开始

### 1. 准备环境

- Node.js 20 或更高版本。
- agy CLI 1.1.15 或更高版本，已按 [官方文档](https://antigravity.google/docs/cli/headless/) 安装并登录。

```powershell
node --version
agy --version
```

本服务不负责安装 agy，也不代替登录。

### 2. 下载并构建

```powershell
git clone https://github.com/2061863797/antigravity-mcp.git
cd antigravity-mcp
npm ci
npm run build
```

构建产物是 `dist/index.js`，由 MCP 客户端按需启动。不需要全局安装，也不要用 `npm start` 常驻运行。

### 3. 自检

```powershell
node dist/index.js --doctor
```

输出 JSON；全部通过时退出码为 0，任一项失败时为 1。只运行一次 `agy --version`，不调用模型，也不创建任务。

| 检查项 | 内容 |
| --- | --- |
| `agy` | 能否找到 agy，版本是否满足最低要求 |
| `config` | 配置文件能否读取，打印默认模型、推理强度和自动审批设置 |
| `stateDir` | 状态目录能否写入 |
| `powershell` | 仅 Windows：语言模式是否为 `FullLanguage`（受限模式下无法启动任务） |

如果客户端配置里设置了环境变量（如 `AGY_PATH`），自检时也要带上同样的变量，结果才有参考价值。

### 4. 接入 MCP 客户端

任何支持 stdio 的客户端都按同一方式配置：命令为 `node`，参数为 `dist/index.js` 的**绝对路径**。把下面示例中的路径换成你的实际位置。

大多数客户端使用 JSON 格式（配置文件位置以各客户端文档为准）：

```json
{
  "mcpServers": {
    "antigravity": {
      "command": "node",
      "args": ["C:/Projects/antigravity-mcp/dist/index.js"],
      "env": { "AGY_PATH": "C:/Tools/agy/agy.exe" }
    }
  }
}
```

使用 TOML 的客户端（如 Codex 的 `config.toml`）：

```toml
[mcp_servers.antigravity]
command = "node"
args = ["C:/Projects/antigravity-mcp/dist/index.js"]

[mcp_servers.antigravity.env]
AGY_PATH = "C:/Tools/agy/agy.exe"
```

能从 PATH 或默认安装位置找到 agy 时，`env` 可以省略。配置后重新连接 MCP，确认能看到四个工具。同一个服务不要重复添加。

### 另一种方式：Codex / Claude Code 插件（Windows）

插件包自带运行时、依赖和协作 Skill，不需要保留源码仓库。在仓库目录生成插件包：

```powershell
npm run package:plugin
```

产物在 `release/` 下。把 ZIP 解压到长期保留的目录，然后在解压目录中运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

脚本会自动安装到本机已有的 Codex 和 Claude Code。参数、手动安装、升级和卸载方法见 [插件说明](plugin/README.md)。插件和上面的手动配置二选一，不要同时使用。

## 使用示例

下面是工具调用的参数，实际由 agent 提交。

### 分析或审核

```json
{
  "name": "antigravity_ask",
  "arguments": {
    "prompt": "审核保存流程，说明问题的触发条件、调用路径和复现方法。",
    "workspace_dir": "C:/Projects/example",
    "read_only": true,
    "timeout_minutes": 25
  }
}
```

`read_only: true` 只用 AGY 原生读取和搜索工具，不允许终端和编辑（见“只读模式”）。`timeout_minutes` 设得比客户端单次工具超时略短；到期返回 `RUNNING` 和 `taskId`，任务继续，再用下面的 `wait_for: "terminal"` 等到结束。

### 后台编码

```json
{
  "name": "antigravity_code",
  "arguments": {
    "prompt": "修复 src/sum.ts 的输入校验，只改相关文件，不安装依赖。完成后说明改动和未验证范围。",
    "workspace_dir": "C:/Projects/example",
    "async_mode": true
  }
}
```

返回结果里有 `taskId`，之后用它查询或取消。

### 完成唤醒（仅 Claude Code 插件）

MCP 协议本身没有“任务完成后唤醒 agent”的机制。以插件方式装进 Claude Code 时，插件自带一个后台钩子（Claude Code 的 `asyncRewake`）：

- `antigravity_ask` / `antigravity_code` 返回“仍在运行”（异步启动，或同步等待到期）后，钩子在后台等任务结束，再以一条系统提示唤醒 Claude，提示里有 `taskId` 和结束状态。会话空闲时也会立即唤醒。
- 结果已经由 `antigravity_ask` / `antigravity_code`（同步完成）、`antigravity_status` 或 `antigravity_cancel_task` 返回过的任务不会再唤醒。
- 最多等 60 分钟；到时任务仍在运行，也会唤醒一次并说明，之后需要自己用 `wait_for: "terminal"` 等待。
- 子 agent 启动的任务会唤醒主会话，提示里标明是哪个子 agent 启动的。
- 限制：Codex 等其他客户端没有这个机制；`claude -p` 非交互模式结束时会终止后台钩子；钩子按默认状态目录（用户主目录）查找任务，如果给 MCP 服务设置了 `ANTIGRAVITY_MCP_STATE_HOME`，需要在启动 Claude Code 的环境里设置同样的值。
- 不通过插件、手动注册 MCP 服务时，可以在 Claude Code 的 `settings.json` 里加同样的钩子：

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "mcp__.*__antigravity_(ask|code)",
        "hooks": [
          { "type": "command", "command": "node", "args": ["<本仓库>/dist/hook-wait.js", "--timeout", "60"], "asyncRewake": true, "timeout": 3700 }
        ]
      }
    ]
  }
}
```

钩子的 `timeout`（秒）必须比 `--timeout`（分钟）长，否则 Claude Code 会先结束钩子，唤醒就丢了。

### 等待结果

MCP 在任务完成时**不会**主动通知调用方（上面的 Claude Code 完成唤醒除外）。需要结果时：

```json
{
  "name": "antigravity_status",
  "arguments": { "task_id": "task_...", "wait_for": "terminal", "wait_ms": 60000, "view": "summary" }
}
```

`wait_for` 决定什么时候提前返回：

| 值 | 提前返回的时机 | 适合 |
| --- | --- | --- |
| `terminal` | 任务结束，或出现需要处理的错误 | 等结果；普通工具调用不会打断等待 |
| `progress` | 上面两种情况，或阶段变化、每多读 10 个文件、每多跑 5 条命令 | 想看粗粒度进度 |
| `revision`（默认，兼容旧用法） | 配合 `after_revision`，记录有任何变化 | 逐事件观察；agy 每读一个文件就会返回，不适合长时间等待 |

仍在运行时返回进度摘要（`progress`：已读文件数、已运行命令数、工具调用数、已用时间、阶段；以及粗粒度版本号 `progressRevision`），用同样参数再查一次即可；任务结束时直接返回完整结果。Codex 没有调大该 MCP 的 `tool_timeout_sec`（默认约 60 秒）时，`wait_ms` 用 50000 以内，避免撞上客户端超时。

### 取消

```json
{ "name": "antigravity_cancel_task", "arguments": { "task_id": "task_..." } }
```

### 续接会话

```json
{
  "name": "antigravity_code",
  "arguments": {
    "prompt": "基于现有成果完成剩余输入校验，不重复已完成的修改。",
    "workspace_dir": "C:/Projects/example",
    "conversation_id": "上次结果中的 conversationId"
  }
}
```

`taskId` 标识一次执行，用于查询和取消；`conversationId` 标识一次对话，用于续接。续接必须使用原来的工作目录，并先确认旧任务已经停止。

### 查询额度

```json
{ "name": "antigravity_status", "arguments": {} }
```

返回各模型组的剩余比例和重置时间。不启动模型，也不创建任务。查询失败表示额度未知，不代表额度为零。

## 参数

`antigravity_ask` 和 `antigravity_code` 必填 `prompt`（最多 24,000 字符），以及 `workspace_dir`（已存在目录的绝对路径）。

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `context` | 无 | 补充上下文，最多 20,000 字符 |
| `model` | 配置的默认模型 | 指定的模型不可用时直接失败，不自动替换 |
| `effort` | 配置的默认强度 | `low` / `medium` / `high` / `xhigh` / `max` |
| `cli_mode` | `accept-edits` | 需要规划流程时传 `plan` |
| `auto_approve` | `true` | 自动批准命令和文件写入；`false` 时遵循本机 agy 的权限配置 |
| `read_only` | `false` | 仅 `antigravity_ask`：只允许原生读取、搜索及进度工具；终端和编辑不可用 |
| `async_mode` | `false` | `true` 时立即返回 `taskId`；完成时没有通知 |
| `timeout_minutes` | 不限 | 只限制同步等待时长；到期返回 `taskId`，任务继续运行。建议设为略小于客户端工具超时 |
| `execution_timeout_minutes` | 不限 | 限制任务本身的执行时长；到期停止任务 |
| `conversation_id` | 无 | 续接已有会话 |
| `debug_log` | `false` | 保存最多 5 MiB 原始输出，用于排错 |

两个时长参数的范围都是大于 0 分钟、不超过 1440 分钟。Windows 上，转义后的整条命令行不能超过 30,000 字符。

**同步还是异步？** 完成时没有通知。在 agy 完成前没有别的事可做（例如只等审核结果）时，用同步并设 `timeout_minutes`，比客户端单次工具超时略短（Codex 看该 MCP 的 `tool_timeout_sec`，Claude Code 看其 MCP 工具超时）；到期返回 `RUNNING` 后用 `wait_for: "terminal"` 继续等。只有确实要并行推进其他工作时才用异步，之后同样用 `wait_for: "terminal"` 查询，不要按 `revision` 高频轮询。请求超时不等于任务停止，不要重复提交。

## 配置

### config.json

仓库自带的 [config.json](config.json) 只包含前两项，完整写法如下：

```json
{
  "defaultModel": "gemini-4-hydrogen",
  "defaultEffort": "high",
  "defaultAutoApprove": true
}
```

- `defaultModel`、`defaultEffort`：调用方不指定时使用。默认模型必须在你的 agy 账号中可用；使用基础模型名（如 `gemini-4-hydrogen`）配合 `defaultEffort`（如 `high` 对应 `Gemini 4 Hydrogen (High)`），可避免调用方仅覆盖 `effort` 时出现模型与强度冲突。
- `defaultAutoApprove`：可选，调用方省略 `auto_approve` 时使用，不写等同于 `true`。
- 优先级：调用时显式传入的值 → 续接会话保存的值（仅模型和强度） → 配置文件 → 内置默认值。

建议把自定义配置放在仓库之外，用 `ANTIGRAVITY_CONFIG_PATH` 指定，这样更新代码时不会冲突。

### 环境变量

| 变量 | 作用 |
| --- | --- |
| `AGY_PATH` | agy 可执行文件的路径；不设置时依次查找 PATH 和 Windows 默认安装目录 |
| `ANTIGRAVITY_CONFIG_PATH` | 配置文件的绝对路径 |
| `ANTIGRAVITY_MCP_STATE_HOME` | 状态目录的上级目录，默认为用户主目录 |
| `ANTIGRAVITY_SKIP_VERSION_CHECK` | 设为 `1` 时跳过 agy 版本预检（仅在确认兼容时使用） |
| `DEBUG` | 设为 `1` 时向 stderr 输出调试日志 |

## 结果与进度

- 任务状态共五种：`RUNNING`、`SUCCESS`、`ERROR`、`CANCELLED`、`TIMEOUT`。
- **`SUCCESS` 只表示 agy 调用成功，不代表成果正确。** 调用方仍需检查改动并运行测试。
- 失败时结果附带 `errorCode`、`failureStage`、`errorMessage` 和建议操作 `nextAction`，已取得的响应和会话都会保留。
- `exitReason` 用人话说明失败原因，例如 `0x40010004`（1073807364）表示 agy 被外部强制结束、`0xC000013A` 表示收到 Ctrl+C 或窗口被关闭、`TIMEOUT` 表示执行期限到期；`errorMessage` 同时保留原始退出码。
- 已启动并取得会话的失败任务带 `resumeExample`：一条可直接照抄的续接调用（原工作目录 + 原 `conversation_id`）。
- **中断后保留成果**：运行期间 agy 输出的全部文字会持续写入状态目录下的 `<taskId>.partial.md`。进程被结束、没有正式回答时，结果在 `partialResponse` 中给出最后约 8000 字（含已读文件和已运行命令清单），`partialOutputPath` 指向完整文件。agy 只读文件、还没写出文字时，部分结论可能很少，这时靠续接恢复。
- 运行中的结果显示当前阶段、正在使用的工具、文件和命令、最近 5 次工具操作、累计进度（`progress`）以及模型输出的最新片段（`latestText`）。完整回答在 `response` 中；任务结束后 `latestText` 不再重复返回。
- 同步调用时，如果客户端请求了进度通知，服务会在阶段变化时发送，并每 60 秒重复发送一次（消息含 `taskId` 和已用时间）。客户端中断等待时，可以用这个 `taskId` 继续查询。
- `antigravity_status` 返回 `{ "schemaVersion": 3, "kind": "task" | "quota", "data": ... }`，另外三个工具直接返回任务结果。

## 安全与运行边界

- **默认自动审批**：agy 执行命令和写文件不再逐项确认（相当于 agy 的 `--dangerously-skip-permissions`，同时启用 `--sandbox`）。需要逐项确认时传 `auto_approve: false`，或在配置中设置 `defaultAutoApprove: false`。
- **只读模式**：仅 `antigravity_ask` 支持 `read_only: true`。只使用 AGY 自带的读文件、搜索和进度工具；PreToolUse 钩子实际运行时会拒绝全部终端命令（包括 `git status`、`rg` 和 `Get-Content`），以及编辑、写入与未明确允许的工具。MCP 在 `~/.gemini/config/plugins/antigravity-mcp-readonly/` 准备守卫，直接使用 AGY 或普通委派时它不改变行为。**这不是系统级权限**：宿主可能不执行钩子或在钩子执行错误时继续；观察到执行成功的禁止工具，或禁止步骤只有普通错误、未结束、无法与同一会话和步骤的明确拒绝对应，或工具运行但审计缺失/损坏时，不报告只读成功（`READONLY_VIOLATION` / `READONLY_GUARD_UNAVAILABLE`），也不自动回滚。必须强制无写入时，应另用操作系统的只读挂载或写保护。
- **不传 `read_only` 的 `ask` 不是只读保护**：它只靠提示词要求 agent 不改文件。能完整取得 git 快照时，结果会附带 `workspaceChanged`；有变化时，`workspaceChangeSummary` 列出最多 20 个仓库根目录相对路径。检查包括 HEAD、暂存内容，以及已有脏文件和未跟踪文件的内容变化；Git 忽略的文件不在检查范围内。无法完整读取时省略这些字段，不能据此认为目录没有变化。这只说明运行期间工作区有变化，不能确定是 agent 改的（你或编辑器也可能同时在改）。这项检查不拦截也不回滚。
- **直接在真实目录执行**：同一目录及其父子目录同一时间只能跑一个任务，不同目录可以并行。父 Agent 和外部编辑器仍可写入。委派期间请避免同时修改相同的文件，任务结束后再核对差异和运行测试。
- **禁止作为工作目录**：磁盘根目录、用户主目录本身（子目录可以）、Windows 系统目录和 Program Files，以及 POSIX 的 `/etc`、`/usr`、`/bin`、`/sbin`、`/lib`、`/var`、`/System`、`/Library`、`/private` 及其子目录。临时目录位于这些目录下时同样禁止；例如 macOS 的 `/private/var`。判断基于真实路径，符号链接无法绕过。
- **失败也保留改动**：失败、取消和超时都不回滚文件。Windows 在启动前持久登记可能开始执行，独立见证确认该次 Job 的活动进程为零后才允许回收已启动的工作区租约。交接、启动登记和回收会核对同一租约的世代；过期观测不授权删除当前记录。PID 消失、任务终态和经过一段时间都不是退出凭据；若缺失或不匹配，保留占用并报告 `PROCESS_TERMINATION_UNCONFIRMED`。
- **任务独立于客户端**：任务由独立的 worker 进程执行，客户端断开或重启后，仍能用原 `taskId` 查询和取消。电脑重启后任务不会自动恢复。
- **进程清理**：
  - Windows：用 Job Object 清理整个进程树，并核对进程身份，避免误杀复用了同一 PID 的进程。
  - Linux/macOS：先发 SIGTERM，宽限 5 秒后再强制结束。
  - 只有 Linux 能找回已脱离进程树的后代进程；按完整环境变量条目匹配本任务的清理令牌，其他变量名或变量值中的相同文本不会被选中。取消重试、重连后的状态查询及目录占用检查继续核对这些后代；根 PID 退出不足以证明全部停止，无法扫描 `/proc` 时继续保留占用。
  - worker 本身崩溃后的自动清理只在 Windows 上支持。旧 Linux 任务记录如果没有清理令牌，执行已启动时需要人工核对遗留进程，不能自动确认停止或接管目录。
- **识别假成功**：agy 退出时如果终止了仍在运行的后台命令，结果标为 `CLI_BACKGROUND_ABORTED`，并把已有回答作为部分结果保留。

**不提供的功能**：HTTP/SSE 传输、工作区隔离或备份、自动回滚、自动重试、自动换模型、MCP 协议原生的异步任务完成通知（仅 Claude Code 插件提供完成唤醒钩子）、运行中回答 agy 的交互提问。

## 数据存放位置

所有状态都在用户主目录下的 `.gemini/` 中（可用 `ANTIGRAVITY_MCP_STATE_HOME` 修改），不会写进你的项目：

| 目录 | 内容 |
| --- | --- |
| `antigravity-mcp-jobs-v1/` | 任务记录和完整结果；运行中的任务全部保留，已完成的保留最近 100 个 |
| `antigravity-mcp-conversations-v3/` | 会话与工作目录的绑定关系 |
| `antigravity-mcp-leases/` | 工作区租约、短期协调记录与 Windows Job 退出凭据；`--doctor` 会在配置的本机状态目录实际验证原子硬链接并清理探测文件 |
| `antigravity-mcp-logs/` | 开启 `debug_log` 时的原始输出 |
| `antigravity-mcp-bin/` | Windows 任务启动脚本（自动生成，内容校验后才使用） |

## 常见问题

| 现象 / 错误码 | 处理 |
| --- | --- |
| `AGY_NOT_FOUND` | 安装 agy，或用 `AGY_PATH` 指向它的可执行文件 |
| `AGY_VERSION_UNSUPPORTED` | 把 agy 升级到 1.1.15 或更高版本 |
| `AGY_VERSION_UNREADABLE` | 检查 `agy --version` 能否正常输出；确认兼容后可设置 `ANTIGRAVITY_SKIP_VERSION_CHECK=1` |
| `LEASE_RECORD_INVALID` | 保留出错的租约记录并核查路径、权限和进程状态。无法确认所属目录时会阻止其他提交，可用 `--doctor` 复查记录 |
| `WORKSPACE_BUSY` | 该目录（或其父子目录）已有任务占用，等它结束或先取消 |
| `LEASE_COORDINATION_BUSY` / `WORKSPACE_LEASE_GENERATION_CHANGED` | 租约正在交接或状态已更新。先查询已有任务，再决定是否重试 |
| `STATE_HARDLINK_UNAVAILABLE` | 在与 MCP 相同的环境下运行 `--doctor`。状态目录必须在可写的本机卷上并支持原子硬链接（Windows 如 NTFS）；不要用别的状态目录绕过正在占用的工作区 |
| `PROCESS_TERMINATION_UNCONFIRMED` | 无法确认进程已停止，再次调用取消；确认停止前不要重新提交 |
| `CLI_QUOTA_EXHAUSTED` | 额度用完，等额度恢复后用原会话续接，或改由 agent 自己完成 |
| `CLI_CONTENT_FILTERED` | Gemini 内容过滤拒绝了本次请求，正文是拒绝通知，不能算任务完成。保留结果、文件和会话，由用户决定是否调整任务后重新提交，不自动重试或换模型 |
| `CLI_BACKGROUND_ABORTED` | 让 agent 在前台运行验证命令，不要用后台命令 |
| `TASK_NOT_FOUND` | 核对 `taskId`；已完成的记录只保留最近 100 个 |
| 请求超时但任务仍在运行 | 用 `taskId` 查询，不要重复提交 |
| 任务长时间停在等待后台命令（stderr 有 `waiting up to 30m0s for ... background task(s)`） | agy 把命令放到了后台，退出前最多等 30 分钟，最终会报 `CLI_BACKGROUND_ABORTED`。可以直接取消；委派时要求 agent 在前台运行验证命令，或用 `execution_timeout_minutes` 限制总时长 |
| Linux 上升级前创建的任务一直显示 `PROCESS_TERMINATION_UNCONFIRMED`，目录一直被占用 | 旧任务记录缺少清理令牌，无法自动确认已停止，见下方“Linux：手动清理升级前的任务” |
| `--doctor` 提示 PowerShell 不是 `FullLanguage` | 系统策略限制了 PowerShell，需要管理员调整 AppLocker/WDAC 策略 |

当整段 `response` 是已验证的 Gemini 固定过滤拒绝通知时，MCP 返回 `status: "ERROR"`、`errorCode: "CLI_CONTENT_FILTERED"`、`failureStage: "RESULT"` 和 `isError: true`；仍保留上游的 `cliStatus`、退出码和原始正文，所以它们可能继续显示 `SUCCESS` 和 `0`。识别只容忍空白和换行差异，报告中引用或讨论这段通知不会被误判。其他格式的拒绝和一般任务成果仍须由父 agent 验收，不能只看 `SUCCESS`。已有历史任务记录不改写，修复对加载新版本后执行的任务生效。

### Linux：手动清理升级前的任务

当前版本会给每个 Linux 任务分配一个清理令牌，用来找回已经脱离进程树的后代进程。升级前创建的任务没有这个令牌：如果它的 worker 意外退出，服务无法确认是否还有残留进程，就会一直保持“停止未确认”并占用目录。这是有意的保守设计，需要人工确认后清理。该清理令牌和下列步骤仅适用于 Linux；Windows 请看下节。

1. 确认没有正在运行的 agy 进程仍在使用该目录（把 `<工作目录>` 换成任务的实际执行目录）：

   ```bash
   for p in $(pgrep -f agy); do echo "$p $(readlink /proc/$p/cwd) $(tr '\0' ' ' < /proc/$p/cmdline)"; done
   ```

   如果有进程的工作目录位于 `<工作目录>` 内，先确认它属于这个旧任务，再执行 `kill <PID>`。几秒后仍未退出的，再用 `kill -9 <PID>`。

2. 删除该任务的目录占用记录和任务记录（把 `<taskId>` 换成实际的任务 ID；设置过 `ANTIGRAVITY_MCP_STATE_HOME` 时，把 `~` 换成该目录）：

   ```bash
   grep -l '"taskId":"<taskId>"' ~/.gemini/antigravity-mcp-leases/*.json | xargs -r rm --
   rm -f ~/.gemini/antigravity-mcp-jobs-v1/<taskId>.*.json
   ```

清理后，该目录可以重新提交任务，再查询这个旧 `taskId` 会返回 `TASK_NOT_FOUND`。已经产生的文件改动和会话记录都会保留；需要续接时，用原 `conversationId` 和原工作目录。

### Windows：缺少 Job 停止凭据与旧版迁移

若创建方明确收到启动器创建失败，且原租约世代未变，会直接报告启动错误并释放占用。已确认 worker 退出而证据仍不足时，取消会直接返回诊断。若 CLI 已完成但释放租约或写入终态失败，先用原任务 ID 查询，修复存储问题后重试取消。收尾成功时会恢复原执行状态、回答和用量，不重复执行模型。正式结果保存成功后才清理成功任务的部分结论。

- 升级前先在原客户端停止并确认所有任务结束，然后更换包、重连。同一状态目录不要混跑旧客户端与新版：旧版不会理解新退出凭据。旧双锁试验版留下的有效 Job 凭据可以识别；不会复用、安装或自动删除它的文件锁记录。如曾手动在 Codex 或 Claude 增加双锁写入钩子，请在旧任务退出后仅停用那组钩子，保留普通 MCP 与 Claude 完成唤醒设置。
- 达到准备阶段且确认未尝试启动时，租约可以正常释放。已经尝试启动但没有有效凭据、旧版没有记录这类凭据，或突然断电/见证进程一起终止都不会自动放行。可先查询、重试取消；重启不会凭空生成旧 Job 的凭据。若 Windows 在创建挂起进程和加入 Job 之间被强制中断，未执行的进程可能需要人工核对；没有充分证据仍不自动解锁。
- 如果原版本已无法给出凭据，只能由操作者确认这是同一台机器的旧任务、所有相关执行进程均已停止之后，备份并单独移出与该任务 ID 对应的工作区租约记录。保留任务、会话和项目文件。不要仅凭 PID 不存在、等待超时或状态页面显示失败清理占用。

## 更新

先等活动任务结束或将其取消，然后在仓库目录执行：

```powershell
git pull --ff-only
npm ci
npm run build
```

更新后重新连接 MCP。已经在运行的进程不会自动加载新版本；更新不会删除或重跑已有任务。

## 开发

```powershell
npm ci
npm run check
```

用 `npm test -- --test-name-pattern "关键词"` 跑定向测试。测试入口会为 worker 创建临时主目录，隔离 agy 插件和任务状态。直接用 `node --test` 调用测试文件会绕过这一层隔离。插件 ZIP 仅裁剪运行时内的 TypeScript 文件和源码映射，本地构建及 npm 包仍保留声明和映射。

`check` 依次执行构建、测试代码类型检查和全部回归测试。测试使用假的 agy，不调用真实模型。Windows 是主要验证平台，部分仅适用于 POSIX 的用例在 Windows 上会跳过。

工作区测试夹具遵守相同的目录规则；系统临时目录受到保护时，改用项目内已忽略的 `.verify-out/test-workspaces/`，不为测试放宽生产规则。

`scripts/` 下有三个需要真实 agy 的脚本，会消耗模型额度，只能在设置 `ANTIGRAVITY_LIVE_TESTS=1` 后手动运行：

- `live-cli-compat.mjs`：端到端兼容性验收。
- `live-print-timeout.mjs`：`--print-timeout` 取值实验。
- `live-usability.mjs`：终态等待、中断后部分结论/续接与只读守卫验收。

`live-print-timeout.mjs` 比较 `0` 与正数期限（默认 `60s`），要求模型启动一个 90 秒后写入 `background-done.txt` 的后台命令。报告保存到 `audit/print-timeout-*/report.json`，记录 CLI 版本、退出码、结果状态、耗时、终止诊断和完成文件快照。只有确认两组都实际启动了同一后台命令，才可以比较；模型回复 `STARTED` 或改成前台等待都不能单独证明实验有效。

报告中的 `backgroundFinished` 仅表示 CLI 退出瞬间是否存在完成文件。人工解读时，应核对工具启动记录，并在命令启动后的预期 90 秒结束时间之后再次检查两个工作区中的文件；提前退出时文件缺失，不能单独证明后台进程被终止。下表中的“正常完成”指完成文件已得到确认，“被终止”需要 CLI 明确终止诊断或后台进程确被提前终止的证据。

| 有效样本的观察结果 | 支持的结论 | 后续决策 |
| --- | --- | --- |
| `0` 被终止，正数正常完成 | 该版本的后台存活行为可能与期限有关，单组结果尚不能确定通用规律 | 由人工补充复现证据，另行评审参数调整；当前执行器仍保持 `0` |
| 两组均正常完成 | 该样本未复现后台终止，无法证明提高期限有收益 | 保持 `0` |
| 两组均被终止 | 单独修改期限不足以解决已观察到的终止 | 核查 CLI 后台命令及退出处理，保持 `0` |
| `0` 正常完成，正数被终止 | 该样本不支持提高期限 | 保持 `0`，人工核查正数组的终止原因 |
| 完成文件缺失，启动记录或终止证据不足 | 尚不能区分未启动、仍在运行或已终止 | 补充人工观察，不据此改参数 |
| 任一组启动失败、非零退出、结果缺失或触发 15 分钟实验硬期限 | 实验受其他失败影响，不能归因于 `--print-timeout` | 保留原始报告并核查失败原因，不自动重跑或切换模型 |

以上是结果解读规则，不代表已经完成真实实验。T6 仅提供实验脚本和决策依据；生产执行器的 `--print-timeout 0` 保持原值，后续调整须有人工验证结果及明确授权。

**已核实的结论（agy 1.3.3）：保持 `0`。**

- `agy --help` 说明 `--print-timeout` 是整个 print 模式运行的总时限（“0 waits until the turn completes”），不是只针对后台任务的等待时限。改成正数后，耗时较长的正常任务会被 agy 自己中途结束。
- 真实验收中，agy 把要求在前台运行的命令放到了后台，并在 stderr 输出 `root agent idle; waiting up to 30m0s for 1 background task(s)`。可见“最多等待后台任务 30 分钟”是 agy 内部的独立上限，与 `--print-timeout` 无关。
- 因此不修改这个参数。需要限制单个任务的总时长时，由调用方传 `execution_timeout_minutes`。

协作规范 Skill 位于 [`plugin/skills/antigravity-delegation/SKILL.md`](plugin/skills/antigravity-delegation/SKILL.md)。

## 许可证

[MIT](LICENSE)。本项目是独立工具，不隶属于 Google、OpenAI 或 Antigravity。

插件 ZIP 的根目录、插件目录和运行时目录均保留本项目的版权及 MIT 许可文本；运行时依赖的许可证也随包保留。
