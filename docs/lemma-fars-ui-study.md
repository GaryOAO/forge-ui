# Lemma FARS — UI 与显示逻辑学习笔记

> 实测时间: 2026-05-28 · 账号 garyoao@gmail.com · 实跑 task `7465753440874927360`
> "Propose a novel small-scale empirical study on temperature scaling..." · 302 credits 后手动 Pause
> 截图: tests/screenshots/lemma-1..24-*.png

## 1. 产品定位与 4 个模式

Lemma 把"自动科研"切分成 4 个模式，每个模式 = 不同时间预算 + 不同 deliverable：

| Mode | 描述 | 预算 (credits) | Deliverable |
|------|------|----------------|-------------|
| Explore | "concise report with selected key references in **1–3 min**" | 隐含很低 | report.md |
| Survey | "long-form academic survey with broad citation coverage in **hours**" | 30K–50K | survey.md |
| Code | "Implements methods and executes experiments automatically" | 取决于 machine | code + run |
| **FARS** | "Fully Automated Research System" | **5K–60K** | Proposal / Study / Paper |

**对我们的启示**：单一 ZAR pipeline 既能做 quick ideation 又能做完整 paper，但 UI 上没有区分。
Lemma 用 4 个 tab 把"时间/credits"的预期管理做得很到位 —— 用户进来就知道这一跑是 1 分钟还是几小时。

## 2. FARS 子选项（核心借鉴点）

进入 FARS 后只有 3 个旋钮 + 1 个 prompt：

1. **Deliverable** (3 个 chip)
   - Research Proposal — 只写 proposal.md（最便宜）
   - Experimental Study — proposal + 实验代码 + 结果
   - Research Paper — 全流程到 LaTeX
2. **Research proposals to generate** — 数字 1..10 chips（产几份候选）
3. **Prompt** 单 textarea + Send

**底部一个数字**: `Estimated credits 5K-60K` 实时跟随选项变化。

对比我们的 Ai4S "New run sheet": 我们一上来给用户 7 个字段（topic / provider / model / effort / reviewer-provider / reviewer-model / tags），信息量过载。
**学习点**：Effort=lite/balanced/.../max 应该转译成"deliverable + 数量"这种用户能直接感知**结果体量**的维度。Backend 还在 effort，但 UI 不暴露。

## 3. Task 运行时的 chat-style timeline（最关键一节）

提交 prompt 后整个 page 变成竖向 timeline，**没有 phase 栏，没有进度条**：

```
┌─ FARS - Research Proposal ──────── Used 302  [Pause task] ─┐
│                                                              │
│  Propose a novel small-scale empirical study on              │ ← 用户原 prompt
│  temperature scaling in contrastive learning (InfoNCE)...    │   作为 message bubble
│                                                              │
│  I'll start by reviewing the internal research/workflow      │ ← agent 第一句话
│  guidelines, then do a focused literature scan on InfoNCE    │   (chat bubble 风格)
│  temperature (τ) in contrastive learning so the final        │
│  study design is both novel and decisively testable...       │
│                                                       21:20  │ ← 时间戳右下
│                                                              │
│  ▼ Working for 1m26s                                         │ ← 折叠组 (实时计时!)
│      📄 View   SKIL..., existing-work-explorat..., +6        │
│      🔍 Glob   *finalized*proposals*                         │
│      📄 View   papers                                        │
│                                                              │
│  ⟳ FARS is working                                           │ ← 全局 footer 状态
└──────────────────────────────────────────────────────────────┘
```

### 3.1 关键设计选择

| 维度 | Lemma 的做法 | 我们当前 Ai4S |
|------|-------------|---------------|
| **结构** | chat 风格 timeline（agent 的话 + tool call 卡片）顺序流下 | phase ribbon + activity panel + hero peek 三块 |
| **agent 自言自语** | 一段完整自然语言（你看到的"I'll start by..."） | 没有，只显示 phase 名 |
| **tool call 卡片** | `icon + tool 名 + 参数 summary`，截断成 `SKIL..., existing-work-..., +6`，点击展开右抽屉看完整内容 | 我们的 live peek 是 last-sentence ticker，没有"工具名+参数"维度 |
| **时间** | 每个 attempt 一个 collapsible "**Working for** 1m26s" / 完成后变 "**Worked for** 28m15s"（动词时态切换！） | 我们显示 elapsed 但没区分 active/done |
| **状态** | bottom-fixed `⟳ FARS is working`，Pause 后 spinner 消失 | hero spinner，但完成态切换不那么干净 |
| **断连** | "Connection lost" 横幅 + 自动恢复 | 我们有 SSE retry 但没 UI 提示 |
| **timestamp** | 每个 chat 段落右下角 `21:20` | activity 行有时间但格式很 raw |

### 3.2 Tool call 卡片的截断风格（细节）

Lemma 用 `Tool 名 ` + ` summary` 两栏:
- `View` → `SKIL..., existing-work-explorat..., research-proposal-writ..., verification-scope-and... + 6`
- `Glob` → `*finalized*proposals*`
- `Web Search` → `sub-stochastic matrix consensus algorithm multi-agent systems, super-stochastic matrix consensus surplus consensus algorithm, push-sum consensus column-stochastic matrix directed graph, flocking control...`
- `Deep Research` → 完整的 research query 字符串
- `Scraper` → `7 sources, 2 sources` 或 `https://arxiv.org/abs/2004.01867`
- `Summarize Paper` → `6 calls`
- `Bash` → `mkdir`

**截断规则**：
- 数组 → `头部 4 项 + ` + `... + N`（N 表剩余）
- 单 URL → 完整显示
- query 字符串 → 完整显示（哪怕 200+ 字符）
- 计数操作 → `6 calls`

### 3.3 Tool call detail（右侧抽屉）

点 tool call card 后整个 main 被一个右抽屉覆盖：
- 顶部 `[Back]` 按钮
- Header: tool 名 + 完整 file path（如 `/mnt/fars_task/<root>/<task>/agents/ideation/internal_context/skills/literature-review/SKILL.md`）
- Body: 该 tool 的完整 input + output (markdown / code 渲染)

**这暴露了 Lemma 的服务端 layout**：
- 每个 task 有独立 sandbox: `/mnt/fars_task/<workspace_id>/<task_id>/`
- 里面是 `agents/<agent_role>/` 多 agent 设计
- 每个 agent 有 `internal_context/skills/<skill_name>/SKILL.md` —— **Claude Code 风格的 skill 文件系统**

## 4. Agent 内部架构（从 tool call 流推断出来的）

从昨天的 failed task `7445104891678165248`（"Aim transactions on..." 4 个 attempt）的 7-step Todo + 跑现在这个 task 的 tool 流，可以推断出 Lemma 的 agent 长这样：

### 4.1 多 agent / multi-attempt
- 一个 task 内可以有多个 `Worked for NmS` 块 —— 像 Claude Code 的 multiple attempts
- 失败 attempt 会保留可见
- 每个 attempt 都是独立的 todo + tool call 序列

### 4.2 Todo list driven (ReAct + Plan)
旧任务展开后有一个 7-step todo:
1. Interpret user scope; set up topic folder naming/keywords
2. Check shared proposal indexes and other agents' drafts for overlap
3. Run initial web + local KB searches for surveys and key papers
4. Scrape and summarize key survey + core technical papers into shared KB
5. Create/update topic survey + notes/wonder_log/claim_audit/synthesis
6. Generate 3–5 idea sketches; get peer critique; select 1 to promote
7. Draft proposal.md, evaluate (<=2x), revise, and finalize

**这跟我们的 phase pipeline 是不同范式**：我们是固定 6-phase 流水线，Lemma 是 agent 自己生成 todo + ReAct 推进。
todo 显示头部 `0 / 7` 进度计数 + 时间戳 `04-01 21:51`。

### 4.3 工具栈（看到的）
`View / Glob / Web Search / Deep Research / Scraper / Summarize Paper / Bash`
+ 推断: Edit / Write (proposal.md 落盘必要)

这就是 Claude Code 工具集 + research-specific 扩展 (`Deep Research`, `Scraper`, `Summarize Paper`)。

### 4.4 文件系统约定（从 skill markdown 抽到的）
Lemma 的 agent 写到磁盘的位置:
- `./research_topics/<topic>/<topic>.md` (7-section topic survey)
- `./research_topics/<topic>/notes.md` / `claim_audit.md` / `synthesis.md`
- `./research_topics/<topic>/rq-<question>.md`
- `./research_proposal_drafts/<proposal-slug>/notes.md`
- `./papers/paper_summaries/<paper>.md`
- `./finalized_proposals_paths.md` / `./refuted_proposals_paths.md`

**对我们的启示**：ZAR 的 P1-P6 phase artifacts 都是各自 `idea.json/design.json/...`。
Lemma 把状态散到一个**用户可读的 KB 结构**里，每个 topic 都是 markdown，agent 之间通过磁盘协作。
这种"agent 协作 = 共享 KB"的设计比我们"phase 之间传 JSON"更适合长期复用。

## 5. Machine 选择（Code mode 独有）

Code 模式上方多了 `[Select machine]` 按钮:
- **Lemma Cloud**: 1 vCPU · 2 GB @ $0.033/h（only 1 spec 可见）
- **My machine (BYOM)**: `curl -fsSL ...install.sh | bash` → terminal login → 机器入 list
  - 这是 Lemma 的商业模式核心：用户自带机器，**只付 LLM credits**
  - 对应我们 Ai4S 本身就 self-hosted 的定位

**对我们的启示**：如果 Ai4S 要做 SaaS 形态，BYOM 是绕开 cloud cost 的好路径。但当前只对本地用户没必要。

## 6. 计费 UX

- 头部右侧大字 `Credits 43,000`（余额）+ `Used 289`（本任务累计）
- 任务卡片右上角 `Used N` 实时跳动
- Estimated credits 在 New task 页面显示 range（如 `5K-60K`）
- Pause 弹窗清晰提醒：「**Some processes (e.g., GPU training jobs) cannot be resumed, so continuing the task later may incur additional costs**」

**学习点**：我们当前 UI 显示 `cost: $0.07` 但没有"预算 vs 已用"概念。
未来如果接 hosted backend，可以参考"Estimated 5K-60K" + 实时 used。

## 7. 细节微体验（值得抄）

- **Auto title generation**: 提交 prompt 后，几秒内 sidebar 自动把任务命名为人类可读的标题（"Temperature scaling in contrastive learning for image classification"），不是截断 prompt 头 40 字符 —— 大概率是一次额外 LLM 调用 (cheap model)
- **动词时态切换**: 进行中是 `Working for X`, 完成是 `Worked for X`（一字之差但语义明显）
- **chat-style 时间戳**: 21:20 在 message 右下角，IM 风格
- **Connection lost 横幅**: 横向 banner，自动恢复无需用户操作
- **Pause 确认**: 二次确认弹窗，文案提示 GPU job 不可恢复
- **No downloads yet**: empty state 双层 message: `No downloads yet` + `Downloaded files will appear here`
- **No machines available**: 同款 empty state
- **Skill 文档可点开看完整内容**: agent 用的 `SKILL.md` 是 markdown，detail panel 完整渲染（甚至 frontmatter 都显示）

## 8. 我们 Ai4S 该抄的 / 不该抄的

### 抄
1. **删 phase ribbon + activity panel 三栏**，改 chat-style 单 timeline
   - 每个 phase 开始时 agent 输出一段自然语言 narrative（`prompts/p1_ideation/intro.md` 之类）
   - 然后是 tool call 卡片流（搜索、读文件、写文件）
   - 完成后 phase 块自动 collapse 成 `Worked for X`
2. **Tool call 卡片化**：现在我们 live peek 是 text ticker，应该变成 `icon + tool 名 + 参数 summary` 卡片
   - 后端 `_live.txt` 需要从"text stream"升级到"structured event stream"（每个 tool call 一个 event）
3. **Auto title generation**：提交后用 cheap LLM 一次调用把 topic 总结成 < 60 字符的 title，覆盖到 sidebar
4. **动词时态切换**：`Running for 5m23s` (进行) vs `Ran for 5m23s` (完成) - 微妙但很关键
5. **Estimated cost range**：在 New run sheet 上根据 effort + provider 算一个 `Estimated $0.05-$0.50`
6. **Pause 确认 dialog**：当前没有 pause/cancel，应该加
7. **Empty state 双层 message**：tasks list 空时不要显示 raw "no tasks"

### 不抄
1. **Multi-agent + shared KB 文件结构** —— Lemma 是为多 agent 长期复用设计，我们是单 run，phase artifacts 已经够
2. **BYOM 安装脚本** —— 我们 100% self-hosted，不需要
3. **Credits 计量** —— 我们直接显示 $ 就行，credits 是 SaaS 专属
4. **左侧任务列表** —— 我们已经有 runs 列表，但应该 hover 显示 auto-generated title
5. **Skill 系统**（ZAR 已有 prompts/ 体系，不要再加一层 skills/）

## 9. 落地优先级

P0（最大 UX 提升 / 最低工程量）:
- Auto title gen
- 动词时态切换（"Running" ↔ "Ran"）
- Estimated cost range

P1（中等工程量，但显著差异化）:
- chat-style timeline 替换 phase ribbon
- tool call card 替换 text ticker（要后端 _live.txt 改 structured events）

P2（可以延后）:
- Pause/Resume 按钮 + 确认 dialog
- Connection lost banner（SSE retry 时显示）
