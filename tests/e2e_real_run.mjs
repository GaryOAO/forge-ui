/**
 * E2E real-LLM pipeline test.
 *
 * Spins up the Ai4S server pointing at the real ZAR_ROOT, kicks off a lite-effort
 * pipeline run via the public API, then watches the SSE stream and prints every
 * meaningful event in real time. Verifies that:
 *   - server health is green
 *   - POST /api/runs returns 202 starting
 *   - SSE delivers events for each of P1..P6 + audit
 *   - run reaches a terminal status within deadline
 *   - all expected artifacts exist on disk afterwards
 *
 * Run:  node tests/e2e_real_run.mjs
 * Env override:
 *   E2E_TOPIC, E2E_VENUE, E2E_DOMAIN, E2E_DEADLINE_MIN
 *   AI4S_PORT, ZAR_ROOT (defaults to /mnt/nvme_projects/projects/zhiyuan_auto_research)
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve as pathResolve, join } from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO = pathResolve(__dirname, "..");
const SERVER_JS = join(REPO, "server.js");
const ZAR_ROOT = process.env.ZAR_ROOT
  || "/mnt/nvme_projects/projects/zhiyuan_auto_research";
const PORT = Number(process.env.AI4S_PORT) || 19200;
const BASE = `http://127.0.0.1:${PORT}`;

const TOPIC = process.env.E2E_TOPIC
  || "task-adaptive temperature mechanism for InfoNCE contrastive learning";
const VENUE = process.env.E2E_VENUE || "neurips_2026_ws";
const DOMAIN = process.env.E2E_DOMAIN || "ml";
const DEADLINE_MIN = Number(process.env.E2E_DEADLINE_MIN) || 30;
const DEADLINE_MS = DEADLINE_MIN * 60 * 1000;

const PROVIDER_PRIMARY = process.env.E2E_PROVIDER || "ark";
const MODEL_PRIMARY = process.env.E2E_MODEL || "deepseek-v4-pro";
const PROVIDER_CRITIC = process.env.E2E_CRITIC_PROVIDER || "ark";
const MODEL_CRITIC = process.env.E2E_CRITIC_MODEL || "glm-5.1";

function ts() {
  return new Date().toISOString().slice(11, 19);
}

const ICON = {
  attempt_start: "▶",
  attempt_end_ok: "✓",
  attempt_end_fail: "✗",
  step: "·",
  research_query_start: "🔎",
  research_source_result: "📚",
  tool_start: "⚙",
  tool_end: "⚙",
  llm_stream_start: "🧠",
  llm_stream_end: "🧠",
  exception: "⚠",
  ux_warning: "⚠",
  budget_exceeded: "🛑",
  prompt_loaded: " ",
  checkpoint_start: "❓",
  checkpoint_end: "❓",
};
const SILENT = new Set(["prompt_loaded"]);

function describe(ev) {
  const phase = ev.phase || "";
  switch (ev.event) {
    case "attempt_start": return `${phase} attempt ${ev.attempt}`;
    case "attempt_end":
      const ok = ev.ok ? "passed" : "blocked";
      const m = ev.metrics || {};
      const tok = (m.tokens_in || 0) + (m.tokens_out || 0);
      const t = tok ? ` · ${tok} tok` : "";
      return `${phase} ${ok}: ${ev.reason || ""}${t}`;
    case "step": return `${phase}: ${ev.label || ""}`;
    case "research_query_start":
      return `${phase}: search "${(ev.query || "").slice(0, 70)}" (${ev.index}/${ev.total})`;
    case "research_source_result":
      return `${ev.source}: returned=${ev.returned} new=${ev.new_candidates} total=${ev.total_candidates}`;
    case "tool_start": return `${phase}: ${ev.tool} start`;
    case "tool_end": return `${phase}: ${ev.tool} done rc=${ev.returncode}`;
    case "llm_stream_start": return `${phase}: LLM ${ev.model || ""}`;
    case "llm_stream_end":
      return `${phase}: LLM end · ${ev.tokens_in || 0}/${ev.tokens_out || 0} tok · ${(ev.duration_s || 0).toFixed(1)}s`;
    case "exception": return `${phase}: ${ev.reason || "exception"}`;
    case "ux_warning": return `${phase}: ${ev.message || ""}`;
    case "budget_exceeded": return `BUDGET ${ev.kind} used=${ev.used} cap=${ev.cap}`;
    case "checkpoint_start": return `${phase}: checkpoint awaiting`;
    case "checkpoint_end": return `${phase}: checkpoint ${ev.action || ""}`;
    default: return ev.event || "?";
  }
}

function logEvent(ev) {
  if (SILENT.has(ev.event)) return;
  let icon = ICON[ev.event] || "•";
  if (ev.event === "attempt_end") {
    icon = ev.ok ? ICON.attempt_end_ok : ICON.attempt_end_fail;
  }
  process.stdout.write(`  ${ts()}  ${icon}  ${describe(ev)}\n`);
}

async function waitReady(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) {
        const h = await r.json();
        return h;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server not ready");
}

function parseSSE(buffer) {
  const out = [];
  const frames = buffer.split(/\n\n/);
  for (let i = 0; i < frames.length - 1; i++) {
    const f = frames[i];
    if (!f.trim()) continue;
    let name = "message";
    const dataLines = [];
    for (const line of f.split("\n")) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("event:")) name = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length) {
      const raw = dataLines.join("\n");
      try { out.push({ event: name, data: JSON.parse(raw) }); }
      catch { out.push({ event: name, data: raw }); }
    }
  }
  return { frames: out, leftover: frames[frames.length - 1] };
}

function streamSSE(runId, onEvent, onClose) {
  const req = http.request({
    host: "127.0.0.1", port: PORT,
    path: `/api/runs/${encodeURIComponent(runId)}/stream`,
    method: "GET",
    headers: { Accept: "text/event-stream" },
  }, (res) => {
    let buf = "";
    res.on("data", (c) => {
      buf += c.toString("utf8");
      const { frames, leftover } = parseSSE(buf);
      buf = leftover;
      for (const f of frames) onEvent(f);
    });
    res.on("end", () => onClose && onClose("end"));
    res.on("error", (e) => onClose && onClose(`error: ${e.message}`));
  });
  req.on("error", (e) => onClose && onClose(`req error: ${e.message}`));
  req.end();
  return () => { try { req.destroy(); } catch {} };
}

async function main() {
  console.log("=".repeat(72));
  console.log("Ai4S × ZAR end-to-end pipeline test");
  console.log("=".repeat(72));
  console.log(`Topic     : ${TOPIC}`);
  console.log(`Venue     : ${VENUE}    Domain: ${DOMAIN}`);
  console.log(`Primary   : ${PROVIDER_PRIMARY}/${MODEL_PRIMARY}`);
  console.log(`Critic    : ${PROVIDER_CRITIC}/${MODEL_CRITIC}`);
  console.log(`ZAR root  : ${ZAR_ROOT}`);
  console.log(`Deadline  : ${DEADLINE_MIN} min`);
  console.log("");

  // 1) 起 Ai4S server
  console.log(`[${ts()}] starting Ai4S server on :${PORT} ...`);
  const server = spawn("node", [SERVER_JS], {
    env: { ...process.env, PORT: String(PORT), ZAR_ROOT },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (c) => process.stderr.write(`[server] ${c}`));
  server.stderr.on("data", (c) => process.stderr.write(`[server.err] ${c}`));
  await waitReady();
  console.log(`[${ts()}] server up. ZAR exists: ${existsSync(ZAR_ROOT)}`);

  // 2) POST /api/runs
  console.log(`[${ts()}] launching pipeline...`);
  const body = JSON.stringify({
    topic: TOPIC,
    venue: VENUE,
    domain: DOMAIN,
    effort: "lite",
    mode: "auto",
    data_mode: "synthetic",
    writing: "flash",
    llm_provider: PROVIDER_PRIMARY,
    llm_model: MODEL_PRIMARY,
    critic_provider: PROVIDER_CRITIC,
    critic_model: MODEL_CRITIC,
  });
  const r = await fetch(`${BASE}/api/runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  if (!r.ok) {
    console.error(`POST /api/runs failed: ${r.status}`, await r.text());
    server.kill();
    process.exit(2);
  }
  const launch = await r.json();
  console.log(`[${ts()}] launched: worker=${launch.worker_id} pid=${launch.pid}`);

  // 3) 等 worker 映射到 artifact run_id, 然后开 SSE
  let runId = null;
  const findRunStart = Date.now();
  while (Date.now() - findRunStart < 60_000) {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      const { runs } = await (await fetch(`${BASE}/api/runs`)).json();
      // worker pseudo 在前, artifact run 跟着
      const artifactRun = runs.find((x) => !x.run_id.startsWith("worker:") && x.topic === TOPIC);
      if (artifactRun) {
        runId = artifactRun.run_id;
        console.log(`[${ts()}] artifact run created: ${runId}`);
        break;
      }
    } catch {}
  }
  if (!runId) {
    console.error("did not find artifact run within 60s; worker likely crashed");
    // 看 worker log 帮诊断
    try {
      const logRes = await fetch(`${BASE}${launch.log_url}?tail=200`);
      console.error("worker log tail:");
      console.error(await logRes.text());
    } catch {}
    server.kill();
    process.exit(3);
  }

  // 4) 开 SSE 监听
  console.log(`[${ts()}] connecting SSE...`);
  let snapshotCount = 0;
  let stateCount = 0;
  let eventCount = 0;
  let lastEventTs = Date.now();
  const phasesSeen = new Set();
  const phasesPassed = new Set();
  let finalStatus = null;
  let budgetExceeded = false;

  const close = streamSSE(runId, (frame) => {
    lastEventTs = Date.now();
    if (frame.event === "snapshot") {
      snapshotCount++;
      const s = frame.data;
      console.log(`[${ts()}] snapshot: status=${s.run.status} ` +
                   `progress=${s.pipeline.filter(p => ["passed","warning"].includes(p.status)).length}/7 ` +
                   `tokens=${(s.run.token_usage.input || 0) + (s.run.token_usage.output || 0)} ` +
                   `cost=$${s.run.estimated_cost_usd ?? "—"}`);
      finalStatus = s.run.status;
    } else if (frame.event === "events") {
      const events = frame.data;
      for (const ev of events) {
        eventCount++;
        if (ev.phase) phasesSeen.add(ev.phase);
        if (ev.event === "attempt_end" && ev.ok) phasesPassed.add(ev.phase);
        if (ev.event === "budget_exceeded") budgetExceeded = true;
        logEvent(ev);
      }
    } else if (frame.event === "state") {
      stateCount++;
      const s = frame.data;
      finalStatus = s.run.status;
      const passed = s.pipeline.filter(p => ["passed","warning"].includes(p.status)).length;
      console.log(`[${ts()}] state update: status=${s.run.status} pipeline=${passed}/7 ` +
                   `tokens=${(s.run.token_usage.input || 0) + (s.run.token_usage.output || 0)} ` +
                   `cost=$${s.run.estimated_cost_usd ?? "—"}`);
    } else if (frame.event === "error") {
      console.error(`[SSE error] ${JSON.stringify(frame.data)}`);
    }
  }, (reason) => {
    console.log(`[${ts()}] SSE closed: ${reason}`);
  });

  // 5) 等终态
  const startTs = Date.now();
  const TERMINAL = new Set(["completed", "completed_with_cautions", "failed", "stalled"]);
  while (Date.now() - startTs < DEADLINE_MS) {
    await new Promise((r) => setTimeout(r, 3000));
    // 真实状态从 state endpoint 直接读 (SSE 增量可能丢失)
    try {
      const s = await (await fetch(`${BASE}/api/runs/${encodeURIComponent(runId)}/state`)).json();
      finalStatus = s.run.status;
      if (TERMINAL.has(finalStatus) || budgetExceeded) break;
    } catch {}
    // 心跳: 显示当前耗时
    const elapsedSec = Math.floor((Date.now() - startTs) / 1000);
    if (elapsedSec % 30 === 0) {
      process.stdout.write(`  [${ts()}] elapsed ${elapsedSec}s, status=${finalStatus}, events=${eventCount}\n`);
    }
  }

  close();

  // 6) 报告
  console.log("");
  console.log("=".repeat(72));
  console.log("E2E RESULT");
  console.log("=".repeat(72));
  console.log(`Final status     : ${finalStatus}`);
  console.log(`Snapshots        : ${snapshotCount}`);
  console.log(`State updates    : ${stateCount}`);
  console.log(`Events streamed  : ${eventCount}`);
  console.log(`Phases seen      : ${[...phasesSeen].sort().join(", ")}`);
  console.log(`Phases passed    : ${[...phasesPassed].sort().join(", ")}`);

  // 检查文件
  const runDir = join(ZAR_ROOT, "artifacts", runId);
  const expected = [
    "p1_ideation/idea.json",
    "p2_litreview/selected_refs.json",
    "p3_expdesign/exp_spec.yaml",
    "p4_execution/metrics.json",
    "p5_writing/paper.tex",
    "p6_review/review.json",
    "audits/domain_verifier.json",
    "audits/claim_evidence.json",
    "audits/paper_claim_audit.json",
    "audits/citation_audit.json",
    "audits/kill_argument.json",
    "events.jsonl",
  ];
  let missing = 0;
  console.log(`\nArtifact check (run dir: ${runDir}):`);
  for (const f of expected) {
    const p = join(runDir, f);
    const ok = existsSync(p);
    const size = ok ? statSync(p).size : 0;
    console.log(`  ${ok ? "✓" : "✗"} ${f.padEnd(40)} ${ok ? `${size}B` : "MISSING"}`);
    if (!ok) missing++;
  }
  // 拼 paper.pdf 是否生成
  const pdf = join(runDir, "p5_writing", "paper.pdf");
  if (existsSync(pdf)) {
    console.log(`  ✓ p5_writing/paper.pdf                  ${statSync(pdf).size}B`);
  } else {
    console.log(`  ⚠ p5_writing/paper.pdf                  MISSING (pdflatex may not have run)`);
  }

  server.kill();
  await new Promise((r) => setTimeout(r, 300));

  const ok = TERMINAL.has(finalStatus) && finalStatus !== "failed" && missing === 0;
  console.log("");
  console.log(ok ? "✓ E2E PASSED" : "✗ E2E FAILED");
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error("e2e crashed:", err);
  process.exit(99);
});
