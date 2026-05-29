# Architecture

## 设计哲学

```
file-system-as-state  +  deterministic gates  +  cross-vendor critic
```

三个原则直接源自 2025-2026 的失败教训：

1. **Long-context agent loops degenerate.** Codex/Claude 都报告过 long-session 性能崩溃（summary-of-summaries 递归衰减）。对策：每个 phase 独立调用，状态写文件，不维护跨 phase 上下文。
2. **Agents declare success they didn't achieve.** ARIS 论文核心问题。对策：每个 phase 后 deterministic gate（不是 LLM 自己判），不通过即回炉。
3. **Self-refine loops collapse into sycophancy.** "Peacemaker or Troublemaker" 论文实证。对策：P6 用不同 vendor + fresh thread + 直接读 artifact（不读 executor 摘要）。

## 数据流

```
.env                  → src/config.py (LLMConfig, Paths)
configs/venues/*.yaml → src/config.py:load_venue
configs/domains/*.yaml → src/config.py:load_domain
prompts/p{N}/*.md     → src/phases/base.py:Phase.load_prompt

src/run.py (CLI)
  → src/orchestrator.py:run_pipeline
       → RunContext.new() → artifacts/<run-id>/meta.json + events.jsonl
       → for phase in [P1, P2, P3, P4, audit, P5, P6]:
            phase.execute():               ← 共享 retry + gate 逻辑
              run() → 写 phase artifact
              check_gate(result) → bool
              if fail: log "attempt_end ok=false reason=..." → retry
              if max_retries exceeded: raise GateFailed
       → deliverables/<run-id>/ ← 收件箱
```

## 模块职责

| 模块 | 职责 | 不做什么 |
|---|---|---|
| `config.py` | 加载 .env / YAML | 不调 LLM |
| `artifacts.py` | RunContext + JSON/YAML/MD io | 不知 phase 语义 |
| `adapters/` | LLM 抽象 + 各 vendor 实现 | 不解析 phase artifact |
| `phases/base.py` | retry + gate + prompt 渲染 | 不知具体 phase |
| `phases/p{1-6}*.py` | 单 phase 的 run + gate | 不调度别的 phase |
| `tools/` | arxiv / S2 / code_exec / LaTeX | 不持有 LLM client |
| `audit/` | 诚信审计（claim ↔ evidence） | 不写 paper |
| `orchestrator.py` | phase 之间的串联 + audit hook | 不实现 phase 逻辑 |
| `run.py` | CLI 入口 + 后端组装 | 不知 phase 内部 |
| `utils/report_render.py` | JSON → Markdown 美化 | 不修改 JSON |

## 性能数字（DeepSeek-V4，2026-05）

| Phase | 用模型 | 平均输入 tok | 平均输出 tok | 平均耗时 |
|---|---|---|---|---|
| P1 | v4-pro | 700 | 1.3k | ~40s |
| P2 | v4-flash | 8k | 6k | ~110s（含 retrieval） |
| P3 | v4-pro | 5k | 4k | ~150s |
| P4 | v4-flash + subprocess | 10k | 10k | 200-1000s |
| Audit | v4-pro (low temp) | 5k | 1k | ~30s |
| P5 | v4-flash | 15k | 12k | ~180s |
| P6 | v4-pro/reasoner | 12k | 6k | ~120s |
| **总** | — | ~55k | ~40k | **10-25 min** |

成本：约 \$0.4 / run（DeepSeek 价格表 2026-05）。

## 失败模式与对策

| 失败 | 触发 | 自动恢复 |
|---|---|---|
| LLM 返回截断 JSON | reasoning tokens 吃光 max_tokens | `as_json()` 调用 `_repair_truncated_json` 补齐 |
| arXiv 返回 < 15 候选 | gate 拒 | retry phase（可能换 query） |
| P4 代码 returncode ≠ 0 | gate 拒 | retry codegen（最多 2 次） |
| 诚信审计 support_ratio < 0.55 | audit hook | 强制 P5 重写一次 |
| LaTeX 含占位符 (TODO, XXX) | P5 gate | retry P5 codegen |
| LLM 调用超时 | httpx 600s | tenacity 4 次重试 |

## 工具链外部依赖

- DeepSeek API（必）
- arXiv API（强烈推荐）
- Semantic Scholar Graph API（可选，无 key 也用）
- pdflatex（可选，缺则不出 PDF 但 .tex 仍生成）
- claw-code Rust binary（可选，P4 用 agent harness 时启用）
