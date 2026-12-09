# code-argus

AI 驱动的自动化代码审查 CLI，提供多 Agent 编排，并同时支持 Claude 与 OpenAI 两套运行时。

[English](./README.md) | 简体中文

## 项目概览

`code-argus` 面向 Git diff 做自动化审查，核心目标是把“发现问题、验证问题、去重、生成报告”这条链路做成可集成的 CLI。

当前版本的运行时设计重点：

- 支持双运行时：`claude-agent` 和 `openai-responses`
- 运行时切换仅通过全局环境变量 `ARGUS_RUNTIME` 控制
- OpenAI 路径基于官方 `openai` SDK 和 Responses API
- Claude 路径继续基于 `@anthropic-ai/claude-agent-sdk`
- 审查层不再直接依赖具体 Provider SDK，而是统一走运行时抽象

## 核心能力

- 多 Agent 并行审查：安全、逻辑、性能、风格等角色并发执行
- 智能 Agent 选择：根据变更文件特征自动挑选需要的 Agent
- 大 PR 分段审查：每个分段的 File Change Analysis 仅列出该分段 diff 中的文件
- 问题验证：通过多轮 challenge 模式降低误报
- 修复回归验证：加载历史审查结果，检查问题是否已被修复
- 实时去重：规则层快速去重 + LLM 语义去重
- 增量审查：支持按分支或按 commit 范围审查
- 项目约定感知：自动读取 ESLint / TypeScript / Prettier 等项目标准
- 自定义规则与 Agent：支持 `rules/`、`agents/`、`.argusignore`
- 服务集成：支持 JSON 事件流，便于接入 CI/CD 或外部平台

## 审核策略

默认 `ARGUS_REVIEW_STRATEGY=multi`，使用现有多 reviewer。设为 `single` 后，由一个配置定义的综合 reviewer 替代四个内置 reviewer，其他自定义 Agents 仍按原有触发规则运行，validator 和适用时的修复验证继续执行。

`ARGUS_PRIMARY_REVIEWER` 可指定 YAML 文件；留空使用包内综合定义。YAML 支持内联 `prompt` 或相对的 Markdown `prompt_file`，以及可选的 `max_turns`（24..500）。明确选中的主定义必跑且不重复作为补充 Agent 执行。该策略与 `normal` / `fast` 验证模式独立。

包内综合定义包含 severity 分级标准：确认的安全回归（尤其是 diff 移除或弱化既有校验、不可信输入仍可达）不低于 `error`，`suggestion` 仅用于非缺陷的可选改进。

验证成本可通过 `--validation-rounds`（1..5）、`--validation-max-turns`（1..300）和 `--validation-read-limit`（60..400，单次 Read 行数窗口，仅 openai-responses runtime 生效）调整，也可用对应的 `ARGUS_VALIDATION_*` 环境变量；不设置时维持 fast=2/normal=5 轮、30 轮预算、140 行窗口的现有行为。`single` 模式下验证阶段常是 token 大头，调整前建议先实测。

```bash
export ARGUS_REVIEW_STRATEGY=single
export ARGUS_PRIMARY_REVIEWER=/config/team-primary.yaml
argus review /path/to/repo feature-branch main
```

详见 [综合规则示例与预算、完整性说明](./README.md#审核策略与可配置主-reviewer)。审核未完成时保留部分 findings，并在 `metadata.review_complete=false` 和可读报告中说明原因；validator 崩溃重试耗尽或问题缺少有效 `file` 也会标记为不完整。零 findings 不能证明审核完成。

显式关闭覆盖警告忽略时，reviewer 正常结束并调用 `report_incomplete` 时，CLI 以 `0` 退出并输出带覆盖 warning 的不完整报告，即使 findings 为空也不会仅因此重试。鉴权、网络、取消或缺少终止结果等真正运行错误不会被这类声明掩盖，仍按原有策略处理。

默认整体忽略 reviewer 通过 `report_incomplete({ reason })` 显式报告的审核覆盖 warning；可用 `--ignore-coverage-warnings=false` 或 `ARGUS_IGNORE_COVERAGE_WARNINGS=false` 显式关闭忽略，恢复覆盖警告。不区分本地证据、视觉效果、调用链、外部库等原因。显式 CLI/API boolean 优先于环境变量；API 字段为 `ignoreCoverageWarnings`。环境变量去除首尾空白并忽略大小写，未设置或空值为 `true`，显式 `false` 为关闭，其他非布尔值报错。multi、single 与补充 custom reviewer 均适用。被忽略的声明不进入 progress warning 或 `incomplete_reasons`，也不单独使 `review_complete=false`；prompt 要求不能改用 summary warning 或普通 finding 绕过开关。真实 findings（含 warning 严重级别）、独立的工具／运行／鉴权／网络错误、取消、预算耗尽、validator／修复验证失败或不完整仍保持原有处理，不能因忽略覆盖警告就断言未审核代码安全。

## 安装

需要 Node.js 22 或更高版本（OpenAI Responses 运行时依赖 `openai` v7，该 SDK 要求 Node 22+）。

### 全局安装

```bash
npm install -g code-argus
```

### 使用 `npx`

```bash
npx code-argus review /path/to/repo feature-branch main
```

### 从源码安装

```bash
git clone https://github.com/Edric-Li/code-argus.git
cd code-argus/core
npm install
npm run build
npm link
```

## 快速开始

### 使用 Claude 运行时

```bash
export ARGUS_RUNTIME=claude-agent
export ANTHROPIC_API_KEY=your-api-key

argus review /path/to/repo feature-branch main
```

### 使用 OpenAI 运行时

```bash
export ARGUS_RUNTIME=openai-responses
export OPENAI_API_KEY=your-api-key
export ARGUS_MODEL=gpt-5

argus review /path/to/repo feature-branch main
```

## 运行时与鉴权

### 运行时切换

运行时只通过全局环境变量控制：

```bash
# 默认值
export ARGUS_RUNTIME=claude-agent

# 切换到 OpenAI Responses
export ARGUS_RUNTIME=openai-responses
```

注意：

- `ARGUS_RUNTIME` 不写入配置文件
- CLI 的 `config` 子命令不会保存当前运行时
- 同一台机器上切换 Provider 时，直接改环境变量即可

### Claude 鉴权

Claude 运行时支持以下来源，优先级从高到低：

1. `ARGUS_ANTHROPIC_API_KEY`
2. `ANTHROPIC_AUTH_TOKEN` + `ANTHROPIC_BASE_URL`
3. `ANTHROPIC_API_KEY`
4. `argus config set api-key ...` 保存到本地配置文件

常见写法：

```bash
# 方式 1：环境变量
export ANTHROPIC_API_KEY=your-api-key

# 方式 2：.env 文件
echo "ANTHROPIC_API_KEY=your-api-key" > .env

# 方式 3：保存到 Argus 配置（Claude 回退路径）
argus config set api-key sk-ant-xxx
```

可选的 Claude Base URL：

```bash
export ARGUS_ANTHROPIC_BASE_URL=https://your-proxy.example.com
```

如果使用 `ANTHROPIC_AUTH_TOKEN` 模式，则应配合：

```bash
export ANTHROPIC_BASE_URL=https://your-claude-compatible-endpoint
export ANTHROPIC_AUTH_TOKEN=your-token
```

### OpenAI 鉴权

OpenAI 运行时是 env-only，不落配置文件。支持以下来源，优先级从高到低：

1. `ARGUS_OPENAI_API_KEY`
2. `OPENAI_API_KEY`

常见写法：

```bash
# 方式 1：标准 OpenAI 环境变量
export OPENAI_API_KEY=your-api-key

# 方式 2：Argus 专用环境变量
export ARGUS_OPENAI_API_KEY=your-api-key
```

可选的 OpenAI Base URL：

```bash
export ARGUS_OPENAI_BASE_URL=https://your-openai-compatible-endpoint
```

或者：

```bash
export OPENAI_BASE_URL=https://your-openai-compatible-endpoint
```

### 模型配置

共享模型相关环境变量：

```bash
export ARGUS_OPENAI_MODEL=gpt-5
export ARGUS_MODEL=gpt-5
export ARGUS_LIGHT_MODEL=gpt-5-mini
export ARGUS_VALIDATOR_MODEL=gpt-5
export ARGUS_REASONING_EFFORT=medium
export ARGUS_VALIDATOR_REASONING_EFFORT=medium
```

也可以把主模型保存到配置文件：

```bash
argus config set model gpt-5
```

说明：

- `model` 是共享回退项，不区分 Claude / OpenAI
- `api-key` 和 `base-url` 目前仍是 Claude 兼容字段
- 使用 `openai-responses` 时，`ARGUS_OPENAI_MODEL` 优先于 `ARGUS_MODEL`，并作为
  main/light/validator 三个模型槽位的默认来源（个别槽位显式覆盖时以覆盖值为准）
- `ARGUS_REASONING_EFFORT` 是单一全局值，会传递给每一个 OpenAI Responses 请求
  （`minimal`、`low`、`medium`、`high` 等）；不设置则沿用 Provider 默认值
- `ARGUS_REASONING_EFFORT` 支持 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。
  runtime 会校验取值；无效值仅告警一次并回退到 Provider 默认值，避免 pi-ai 将未知值
  静默映射为 `off`（即 `reasoning.effort=none`）而关闭推理
- 验证阶段（含 fix-verifier 修复验证）缺省把推理强度压到 `medium`（仅在主流程高于 `medium` 时生效），
  验证模型本身仍取 `ARGUS_VALIDATOR_MODEL`；可用
  `ARGUS_VALIDATOR_REASONING_EFFORT` 显式覆盖；主流程未配置推理强度时，验证阶段沿用 Provider 默认值
- `ARGUS_OPENAI_RESPONSE_IMPL` 选择 `openai-responses` 的协议实现：`sdk` 为默认值，
  使用自行维护的 `openai` SDK 实现；设为 `pi-ai` 时使用精确锁定的 `@earendil-works/pi-ai@1.6.1`。
  两者使用相同的 `AgentRuntime` 接口约定和事件状态；未知值会告警并回退到 `sdk`
- `pi-ai` 实现每次请求均发送 `store: false` 和完整 transcript
- `pi-ai` 实现现在与 SDK 实现一样重放原生推理块：保留 `reasoning.summary` /
  `include: ["reasoning.encrypted_content"]`，并把历史思考块写回 transcript。
  无需配置重放模式；较早回合的思考块仍可能被下述 transcript 折叠移除
- `pi-ai` 默认把首条会话指令搬到顶层 `instructions`，与 SDK 的请求形态一致。
  可用 `ARGUS_OPENAI_AGENT_INSTRUCTIONS_IN_INPUT=true` 将多轮会话指令保留在 `input` 开头，
  用于比较前缀缓存效果。只有配置了受支持的推理档位且允许
  `developer` 时才使用该角色；未配置推理档位或设 `ARGUS_OPENAI_SUPPORTS_DEVELOPER_ROLE=false`
  时，沿用 pi-ai 的 `system` 角色。
  该开关不启用缓存键、不添加会话请求头，不影响独立文本请求或 SDK 实现。
- `pi-ai` 整条路径均不发送 `max_output_tokens`，包括 agent 轮次和
  selector / dedup / matcher 等轻量调用；显式 `maxOutputTokens` 预算在该路径上被忽略。
  SDK 的 agent 轮次同样不设置输出上限，SDK 轻量调用仍可显式设置预算
- `ARGUS_OPENAI_PROMPT_CACHE_KEY=true` 为 `pi-ai` 的多轮请求加上随机的
  `prompt_cache_key`。同一次执行的轮次和重试复用同一个键，不同主审分段和验证执行各用自己的键。
  不添加会话粘性请求头，也不影响独立文本调用或 SDK 实现。缺省关闭；网关拒绝此字段时保持关闭或设为 `false`。
  此键用于提示路由，不保证缓存命中。
- `ARGUS_OPENAI_COMPACT_REVIEW_GREP=true` 默认关闭，只在 `pi-ai` 流式主审中把同文件的 Grep 命中按文件分组。
  文本和 JSON 均更小时才使用，不改变匹配集合、行号、代码、截断提示、验证阶段或两个缓存开关。
- 选用 `pi-ai` 实现时：`ARGUS_TRANSCRIPT_BUDGET_TOKENS`（缺省 `160000`，
  `0` 表示禁用）用于控制长会话体积，属于 best-effort 约束：估算请求超过预算时，
  最旧的工具输出会被折叠成占位文本、较早回合的思考块会被整块移除（pi-ai 依
  `thinkingSignature` 重放推理项，是长会话体积的主要来源），向预算的 60% 收敛
  （保留最近 6 条工具输出、最近 4 条 assistant 回合与全部 user 消息，调用配对不变）。
  满足以下任一条件就会折叠：能够达到低水位，或低水位不可达但一次能省下至少
  `max(8k, 溢出量一半)` 估算 token。两者均不满足时保留历史原文；折叠检查后仍超预算时，
  每个会话只告警一次。已折叠的工具结果在后续折叠中保持原样，
  每次折叠都可能让首个新增改写点之后的缓存失效，
  两次折叠之间前缀稳定，不保证整个会话只失效一次。预算不是上下文硬上限；
  保留项持续超过低水位时可能一直无法折叠，直到请求触发 provider 上下文超限。
  达标时缺省 160k 为估算的 200k 窗口保留约 32k 输出空间，仍需用 cached/input
  计数评估实际净收益
- 两种 Responses 实现的 `result.usage` 都汇总当前 prompt 内全部工具调用轮次的
  已上报用量；后续 streamed prompt 单独计数，validator 可以累加而不重复计算。
  后续请求失败时保留前面已知消耗；缓存命中率为 cached input / input（input 已含缓存）。
  传输失败或 provider 内部重试未上报的用量无法恢复，不包含在此统计中
- `pi-ai` runtime 每次请求都发送 `systemPrompt`；存在 completion budget 时，
  会在其中追加 reviewer 的预算说明
- pi-ai 的响应若以 `stopReason=length` 截断，会被标记为 `incomplete`；该响应中的工具调用
  不会执行，因为工具参数可能不完整或已混乱
- [reasoning 重放与 transcript 预算](docs/reasoning-replay-probe-2026-10-14.md)：
  当前行为与兼容性边界；官方严格接口的 item 配对约束尚未现场验证
- [pi-ai 与 SDK 真实 PR 审核对比报告](docs/pi-ai-vs-sdk-review-ab-2026-10-16.md)：
  当前构建的 103 实测数据（4 个固定 PR 快照、40 分钟上限、两臂串行）

### 环境变量总表

| 目的                    | 环境变量                                        |
| ----------------------- | ----------------------------------------------- |
| 运行时切换              | `ARGUS_RUNTIME`                                 |
| OpenAI Responses 实现   | `ARGUS_OPENAI_RESPONSE_IMPL`                    |
| OpenAI 共享模型         | `ARGUS_OPENAI_MODEL`                            |
| 主模型                  | `ARGUS_MODEL`                                   |
| 轻量模型                | `ARGUS_LIGHT_MODEL`                             |
| 验证模型                | `ARGUS_VALIDATOR_MODEL`                         |
| 推理强度                | `ARGUS_REASONING_EFFORT`                        |
| 验证阶段推理强度        | `ARGUS_VALIDATOR_REASONING_EFFORT`              |
| pi-ai transcript 预算   | `ARGUS_TRANSCRIPT_BUDGET_TOKENS`                |
| pi-ai 执行级缓存键      | `ARGUS_OPENAI_PROMPT_CACHE_KEY`                 |
| pi-ai 多轮指令位置      | `ARGUS_OPENAI_AGENT_INSTRUCTIONS_IN_INPUT`      |
| pi-ai 主审 Grep 分组    | `ARGUS_OPENAI_COMPACT_REVIEW_GREP`              |
| Claude API Key          | `ARGUS_ANTHROPIC_API_KEY` / `ANTHROPIC_API_KEY` |
| Claude OAuth / 兼容代理 | `ANTHROPIC_AUTH_TOKEN` + `ANTHROPIC_BASE_URL`   |
| Claude Base URL         | `ARGUS_ANTHROPIC_BASE_URL`                      |
| OpenAI API Key          | `ARGUS_OPENAI_API_KEY` / `OPENAI_API_KEY`       |
| OpenAI Base URL         | `ARGUS_OPENAI_BASE_URL` / `OPENAI_BASE_URL`     |

## 配置管理

配置文件位于：

```bash
~/.argus/config.json
```

常用命令：

```bash
argus config set api-key sk-ant-xxx
argus config set base-url https://proxy.example.com
argus config set model claude-sonnet-4-5-20250929

argus config list
argus config get api-key
argus config path
argus config delete base-url
```

当前配置语义：

- `api-key`：Claude 运行时回退 API Key
- `base-url`：Claude 兼容 Base URL
- `model`：共享默认主模型回退值

环境变量优先级高于配置文件。

## 命令与基本用法

### 命令格式

```bash
argus <command> [options]
```

### 主要命令

| 命令      | 说明                   |
| --------- | ---------------------- |
| `review`  | 对仓库执行 AI 代码审查 |
| `config`  | 管理本地配置           |
| `upgrade` | 升级到最新版本         |

### `review` 命令格式

```bash
argus review <repoPath> <source> <target> [options]
```

参数说明：

| 参数       | 说明                    |
| ---------- | ----------------------- |
| `repoPath` | Git 仓库路径            |
| `source`   | 源分支名或 commit SHA   |
| `target`   | 目标分支名或 commit SHA |

自动识别规则：

- 当 `source` / `target` 是分支名时，使用 three-dot diff：`origin/target...origin/source`
- 当 `source` / `target` 是 commit SHA 时，使用 two-dot diff：`target..source`

## 常用选项

以下是最常用的一组选项。完整参数以 `argus --help` 输出为准。

| 选项                       | 说明                                                  |
| -------------------------- | ----------------------------------------------------- | ------------ |
| `--json-logs`              | 输出 JSON 事件流，适合服务集成                        |
| `--language=<zh            | en>`                                                  | 设置输出语言 |
| `--review-mode=<normal     | fast>`                                                | 控制验证深度 |
| `--skip-validation`        | 跳过问题验证，换取更快速度                            |
| `--verbose`                | 输出更详细的调试信息                                  |
| `--config-dir=<path>`      | 自动加载配置目录内的规则、Agent 与 `.argusignore`     |
| `--rules-dir=<path>`       | 单独指定规则目录，可重复传入                          |
| `--agents-dir=<path>`      | 单独指定自定义 Agent 目录，可重复传入                 |
| `--previous-review=<file>` | 加载历史审查结果并验证修复情况                        |
| `--no-verify-fixes`        | 关闭修复验证                                          |
| `--pr-context=<file>`      | 注入 PR 业务上下文，例如 Jira 信息                    |
| `--local`                  | 使用本地分支，不执行 `git fetch`                      |
| `--require-worktree`       | 强制要求创建 worktree，失败则终止                     |
| `--diff-file=<path>`       | 从 diff 文件读取变更，而不是实时计算 git diff         |
| `--diff-stdin`             | 从标准输入读取 diff                                   |
| `--pr-target=<sha>`        | 固定 PR 目标分支 commit；源参数须为完整的 PR head SHA |
| `--commits=<sha1,sha2>`    | 仅审查指定 commit 列表                                |
| `--no-smart-merge-filter`  | 关闭增量模式下的智能 merge 过滤                       |

### 审查模式

| 模式     | 说明                                 |
| -------- | ------------------------------------ |
| `normal` | 默认模式，5 轮渐进式 challenge 验证  |
| `fast`   | 快速模式，2 轮压缩验证，适合更快反馈 |

## 常见示例

### 按分支审查

```bash
argus review /path/to/repo feature-branch main
```

### 按 commit 范围做增量审查

```bash
argus review /path/to/repo abc1234 def5678
```

### OpenAI 运行时 + 英文输出

```bash
export ARGUS_RUNTIME=openai-responses
export OPENAI_API_KEY=your-api-key
export ARGUS_MODEL=gpt-5

argus review /path/to/repo feature-branch main --language=en
```

### 快速模式 + JSON 日志

```bash
argus review /repo feature main --review-mode=fast --json-logs
```

### 跳过验证，加快 CI 检查

```bash
argus review /repo feature main --skip-validation --json-logs
```

### 验证历史问题是否已修复

```bash
argus review /repo feature main --previous-review=./review-1.json
```

### 注入 PR 业务上下文

```bash
argus review /repo feature main --pr-context=./pr-context.json
```

### 使用外部 diff

传入完整的 PR head 与目标分支 tip SHA，以 PR 净变更验证新问题。未指定这些 commit 的外部 diff 可以发现候选问题，但不能确认归因。

```bash
argus review /repo "$PR_HEAD" --pr-target="$PR_TARGET" --diff-file=./pr.diff
```

```bash
argus review /repo "$PR_HEAD" --pr-target="$PR_TARGET" --diff-stdin < ./pr.diff
```

## 配置目录约定

当使用 `--config-dir` 时，Argus 会自动加载：

- `rules/`
- `agents/`
- `.argusignore`

示例目录：

```text
.ai-review/
├─ .argusignore
├─ rules/
│  ├─ global.md
│  ├─ security.md
│  ├─ logic.md
│  └─ checklist.yaml
└─ agents/
   └─ api-security.yaml
```

### `.argusignore`

`.argusignore` 采用接近 gitignore 的语法，用于在审查前先过滤文件。

示例：

```gitignore
# 测试文件
*.test.ts
*.spec.ts
**/__tests__/**

# 文档
docs/**
*.md

# 构建产物
dist/**
build/**

# 生成代码
**/*.generated.ts

# 但保留关键测试
!critical.test.ts
```

### 仅审核文本变更

XLS/XLSX/XLSM/XLSB 工作簿及其他二进制/非文本变更会从文件列表和发送给审核模型的 diff 中静默排除，不因排除本身产生问题、覆盖 warning 或未完成状态。SQL、CSV、Graphviz `.dot`、包含中文或日文的 UTF-8 文本仍正常审核；文本文件删除也继续作为逻辑审核上下文。既无可审核文本变更、也无文本文件删除时直接完成、不调用模型；仍有历史问题需要修复验证时继续执行验证。真实的模型提供商或工具执行错误仍按错误处理。

### 仓库上下文工具的输出上限

Agent 使用内置的 `Read`、`Grep`、`Glob` 工具浏览仓库。每次工具结果都会在后续轮次重复发送给模型，因此这些工具默认带有限额，避免单个超大文件直接撑爆模型上下文：

| 工具          | 默认限制                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------ |
| `Read`        | 单次约 64 KB；超长行会被截断，并在结果中给出继续读取的 `offset`                            |
| `Grep`        | 单次约 48 KB；单条匹配行截断到 400 字符                                                    |
| `Grep`/`Glob` | 跳过生成物（`*.min.js`、`iconfont.js`、`*.map`）、锁文件、二进制资源，以及大于 1 MB 的文件 |

显式指定路径时，`Read` 仍可打开被搜索排除的文本文件（如生成的代码），只是返回内容受限；二进制/非文本文件则会根据路径或内容检测被拒绝，不向模型返回原始字节。以库的方式内嵌审查引擎时，可以通过 `createRepoContextTools(repoPath, { readByteLimit, grepByteLimit, grepLineCharLimit, maxIndexedFileBytes, excludedFilePatterns })` 覆盖这些默认值。

## JSON 事件流

启用 `--json-logs` 后，Argus 会把进度和最终报告以 NDJSON 形式输出到 `stderr`，方便 CI/CD 或平台侧消费。

当运行时提供商报告了提示词缓存用量时，最终报告的 metadata 会包含单独的缓存 Token：

```json
{
  "metadata": {
    "input_tokens_used": 120000,
    "cached_input_tokens_used": 80000,
    "output_tokens_used": 6000,
    "tokens_used": 126000
  }
}
```

如果提供商没有报告正数的缓存 Token，runtime 事件会省略 `cachedInputTokens`；最终聚合报告
始终包含 `cached_input_tokens_used`，未报告缓存用量时该字段为 `0`。

```bash
argus review /repo feature main --json-logs
```

典型事件类型：

- `review:start`
- `phase:start`
- `agent:start`
- `agent:progress`
- `agent:complete`
- `validation:issue`
- `review:complete`
- `report`

输出示例：

```jsonl
{"type":"review:start","data":{"repoPath":"/repo","sourceBranch":"feature","targetBranch":"main","timestamp":"2025-01-15T10:00:00.000Z"}}
{"type":"agent:complete","data":{"agent":"security-reviewer","issuesFound":3,"timestamp":"..."}}
{"type":"report","data":{"report":{"issues":[...],"metrics":{...},"metadata":{...}},"timestamp":"..."}}
```

## PR Context 文件

`--pr-context` 用于给审查过程注入业务上下文，常见来源是 Jira、Bitbucket PR 元数据或内部平台聚合信息。

基本结构：

```json
{
  "prTitle": "PROJ-123: Fix login validation",
  "prDescription": "Fixes the login bug...",
  "jiraIssues": [
    {
      "key": "PROJ-123",
      "type": "Bug",
      "summary": "Login fails with special chars",
      "keyPoints": ["Handle special characters in password"],
      "reviewContext": "Check input validation"
    }
  ],
  "parseStatus": "found",
  "parseMessage": "Successfully processed 1 issue"
}
```

完整 schema 见：

```text
schemas/pr-context.schema.json
```

## 工作机制概览

一次标准审查通常包含以下阶段：

1. 获取 diff，解析文件，提取项目约定
2. 根据变更特征选择需要的 Agent
3. 多 Agent 并行执行审查
4. 对候选问题做多轮验证
5. 按需验证历史问题是否已修复
6. 聚合、去重并输出最终报告

## 项目结构

这里保留一个精简版目录视图，只展示稳定的主模块，减少 README 与实现细节的耦合。

```text
src/
├─ index.ts                 # CLI 入口
├─ runtime/                 # 运行时抽象与 Provider 实现
│  ├─ factory.ts
│  ├─ types.ts
│  ├─ claude-agent.ts
│  └─ openai-responses.ts
├─ review/                  # 审查编排、验证、去重、报告
├─ git/                     # git ref / diff / worktree 处理
├─ diff/                    # 外部 diff 与增量 diff 分析
├─ config/                  # 环境变量与本地配置
├─ cli/                     # CLI 输出与事件
├─ analyzer/                # 本地/语义分析辅助模块
├─ types/
└─ utils/

schemas/
└─ pr-context.schema.json
```

## 开发命令

```bash
# 开发
npm run dev -- <command> ...
npm run exec src/file.ts

# 构建
npm run build
npm run type-check

# 代码质量
npm run lint
npm run lint:fix
npm run format
npm run format:check

# 测试
npm run test
npm run test:run
npm run test:coverage
```

## Commit 规范

建议使用 Conventional Commits：

```bash
git commit -m "feat: add new feature"
git commit -m "fix: resolve bug"
git commit -m "docs: update documentation"
```

常见类型：`feat`、`fix`、`docs`、`style`、`refactor`、`perf`、`test`、`chore`

## License

MIT

## 审核收尾与重试预算

安全 reviewer 只追查具体安全回归，先用最多 8 次上下文工具调用判断是否可以完成；确实没有问题时可以正常输出零问题。仍有重要假设缺乏证据时，必须调用 `report_incomplete`：已上报的问题会保留，该 agent 被标记为未完成，审核不会被评为「干净/优秀」。

内置 reviewer 使用 `openai-responses` 时，每次请求都会收到剩余预算；最后 3 次请求仅保留 `report_issue`、`report_incomplete`，关闭 `Read`、`Grep`、`Glob` 以预留收尾空间。验证器和其他 runtime 调用方不启用此阶段。最后一轮正常结束不会再额外产生轮数耗尽错误。

重试会带上上次上下文调用的有限结果摘录和错误（JSON 编码前总计最多 12,000 字符），这些记录明确标为不完整证据，帮助避免从头重复探索。`Grep.path` 同时支持仓库相对目录和单文件路径，仍遵守 glob 过滤。
