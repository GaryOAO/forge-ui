import http from "node:http";
import os from "node:os";
import { spawn, execSync } from "node:child_process";
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  watch as fsWatch,
  writeFileSync
} from "node:fs";
import { extname, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = join(__dirname, "public");
const ZAR_ROOT = process.env.ZAR_ROOT || "/mnt/nvme_projects/projects/zhiyuan_auto_research";
const ARTIFACTS_ROOT = join(ZAR_ROOT, "artifacts");

const PORT_RAW = process.env.PORT || "8899";
const PORT = Number(PORT_RAW);
if (!Number.isFinite(PORT) || PORT <= 0 || PORT > 65535) {
  console.error(`Invalid PORT=${PORT_RAW}`);
  process.exit(1);
}

const STATE_DIR = join(__dirname, ".state");
const WORKERS_PATH = join(STATE_DIR, "workers.json");

const STALLED_THRESHOLD_S = Number(process.env.STALLED_THRESHOLD_S || 30 * 60);
const RECENT_YEAR_MIN = Number(process.env.RECENT_YEAR_MIN || new Date().getFullYear() - 2);
const MAX_BODY_BYTES = 256 * 1024;
const MAX_LOG_BYTES = 512 * 1024;
const RUN_RATE_WINDOW_MS = 60 * 1000;
const RUN_RATE_LIMIT = 5;
const WORKERS_RETAIN = 200;
const ARCHIVE_MARKER = ".ai4s_archived";

const PHASES = [
  ["p1_ideation", "Ideation", "Ideation", "Frame topic, hypothesis, risks"],
  ["p2_litreview", "Literature", "Literature", "Search, dedupe, select evidence"],
  ["p3_expdesign", "Design", "Design", "Define datasets, baselines, ablations"],
  ["p4_execution", "Execute", "Execute", "Run generated code and collect metrics"],
  ["audit", "Audit", "Audit", "Verify claims, citations, and evidence"],
  ["p5_writing", "Writing", "Writing", "Generate paper and compile PDF"],
  ["p6_review", "Review", "Review", "Cross-vendor adversarial review"],
  ["retrain", "Retrain", "Retrain", "Modify the experiment and re-train when audits find experimental flaws"],
  ["p5b_revision", "Revision", "Revision", "Patch paper.tex per audit + review feedback"]
];

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/json; charset=utf-8",
  ".yaml": "text/plain; charset=utf-8",
  ".yml": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".tex": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml"
};

const VALID_DOMAIN = new Set(["ml", "physics", "bio", "chem"]);
// 必须与 ZAR/src/orchestrator.py EFFORT_PROFILES key 同步
const VALID_EFFORT = new Set(["lite", "balanced", "standard", "deep", "beast", "max"]);
const VALID_MODE = new Set(["auto", "scope", "copilot", "review", "discuss"]);
const VALID_DATA_MODE = new Set(["synthetic", "real"]);
const VALID_WRITING = new Set(["pro", "flash"]);
const VALID_PROVIDER = new Set(["deepseek", "glm", "kimi", "ark", "auto", "openai"]);
const TOKEN_RE = /^[A-Za-z0-9_.\-]+$/;

const PROVIDER_PRICING = {
  deepseek: { input_per_mtoken: 0.27, output_per_mtoken: 1.10 },
  glm: { input_per_mtoken: 0.60, output_per_mtoken: 2.20 },
  kimi: { input_per_mtoken: 0.60, output_per_mtoken: 2.50 },
  ark: { input_per_mtoken: 0.30, output_per_mtoken: 1.20 },
  openai: { input_per_mtoken: 0.60, output_per_mtoken: 2.40 }
};

// Effort → 预估 token 用量区间 (来自历史 e2e 跑的中位数 ± 70%)
// lite 偏 P1-P3 主要, beast/max 走完整 P1-P6 含完整 audits + 多次 retry
const EFFORT_TOKEN_ESTIMATES = {
  lite: { in_low: 8_000, in_high: 25_000, out_low: 3_000, out_high: 12_000 },
  balanced: { in_low: 25_000, in_high: 80_000, out_low: 10_000, out_high: 35_000 },
  standard: { in_low: 50_000, in_high: 150_000, out_low: 18_000, out_high: 60_000 },
  deep: { in_low: 100_000, in_high: 300_000, out_low: 35_000, out_high: 120_000 },
  beast: { in_low: 200_000, in_high: 600_000, out_low: 70_000, out_high: 240_000 },
  max: { in_low: 400_000, in_high: 1_200_000, out_low: 140_000, out_high: 480_000 }
};

function estimateCostRange(effort, provider) {
  const est = EFFORT_TOKEN_ESTIMATES[effort] || EFFORT_TOKEN_ESTIMATES.balanced;
  const price = PROVIDER_PRICING[String(provider || "").toLowerCase()] || PROVIDER_PRICING.ark;
  const low = (est.in_low * price.input_per_mtoken + est.out_low * price.output_per_mtoken) / 1e6;
  const high = (est.in_high * price.input_per_mtoken + est.out_high * price.output_per_mtoken) / 1e6;
  return { low_usd: Number(low.toFixed(3)), high_usd: Number(high.toFixed(3)) };
}

function ensureStateDir() {
  if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
}

// ===== System metrics (CPU / GPU / memory) =====
// CPU 用 1s 差分; GPU 调 nvidia-smi (若 PATH 上有, 否则返回 null)
let _lastCpuTimes = null;
function _readCpuTimes() {
  const cpus = os.cpus();
  let user = 0, nice = 0, sys = 0, idle = 0, irq = 0;
  for (const c of cpus) {
    user += c.times.user; nice += c.times.nice; sys += c.times.sys;
    idle += c.times.idle; irq += c.times.irq;
  }
  return { user, nice, sys, idle, irq, total: user + nice + sys + idle + irq };
}
function cpuUsagePct() {
  const now = _readCpuTimes();
  if (!_lastCpuTimes) {
    _lastCpuTimes = now;
    // 第一次调用没差分, 用 loadavg 兜底
    return Math.min(100, Math.round((os.loadavg()[0] / os.cpus().length) * 100));
  }
  const dt = Math.max(1, now.total - _lastCpuTimes.total);
  const dIdle = now.idle - _lastCpuTimes.idle;
  _lastCpuTimes = now;
  return Math.max(0, Math.min(100, Math.round((1 - dIdle / dt) * 100)));
}

let _gpuAvailable = null; // null = 未探测; true/false = 探测过
function gpuMetrics() {
  if (_gpuAvailable === false) return null;
  try {
    const out = execSync(
      "nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits",
      { timeout: 800, encoding: "utf8" }
    ).trim();
    if (!out) {
      _gpuAvailable = false;
      return null;
    }
    _gpuAvailable = true;
    const gpus = out.split("\n").map((line, i) => {
      const [util, memUsed, memTotal] = line.split(",").map((s) => Number(s.trim()) || 0);
      return { idx: i, util_pct: util, mem_used_mb: memUsed, mem_total_mb: memTotal };
    });
    return gpus;
  } catch {
    _gpuAvailable = false;
    return null;
  }
}

function systemMetrics() {
  const memTotal = os.totalmem();
  const memFree = os.freemem();
  const memUsed = memTotal - memFree;
  const workers = refreshWorkers();
  const aliveWorkers = workers.filter((w) => w.alive).length;
  return {
    server: {
      port: PORT,
      uptime_s: Math.round(process.uptime()),
      pid: process.pid,
      node_version: process.version,
    },
    cpu: {
      usage_pct: cpuUsagePct(),
      cores: os.cpus().length,
      loadavg_1m: Number(os.loadavg()[0].toFixed(2)),
    },
    memory: {
      used_mb: Math.round(memUsed / 1024 / 1024),
      total_mb: Math.round(memTotal / 1024 / 1024),
      used_pct: Math.round((memUsed / memTotal) * 100),
    },
    gpu: gpuMetrics(),
    runs: {
      tracked: workers.length,
      alive: aliveWorkers,
    },
    zar: {
      root_exists: existsSync(ZAR_ROOT),
    },
  };
}

function safeText(path, fallback = "") {
  try {
    if (!existsSync(path)) return fallback;
    return readFileSync(path, "utf8");
  } catch {
    return fallback;
  }
}

function safeJson(path, fallback = null) {
  try {
    if (!existsSync(path)) return fallback;
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    console.warn(`safeJson failed for ${path}: ${err.message}`);
    return fallback;
  }
}

function writeJsonAtomic(path, value) {
  ensureStateDir();
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
  renameSync(tmp, path);
}

function readDotEnv(root) {
  const env = {};
  const text = safeText(join(root, ".env"), "");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const eq = line.indexOf("=");
    const key = line.slice(0, eq).trim();
    if (!key) continue;
    let value = line.slice(eq + 1).trim();
    if (value.startsWith('"')) {
      const end = value.indexOf('"', 1);
      value = end > 0 ? value.slice(1, end) : value.slice(1);
    } else if (value.startsWith("'")) {
      const end = value.indexOf("'", 1);
      value = end > 0 ? value.slice(1, end) : value.slice(1);
    } else {
      const hash = value.indexOf(" #");
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    env[key] = value;
  }
  return env;
}

function effectiveEnv() {
  return { ...readDotEnv(ZAR_ROOT), ...process.env };
}

function modelBackends() {
  const env = effectiveEnv();
  const arkOn = Boolean(env.ARK_API_KEY);
  // ark 是默认 (推荐), 它 OpenAI 协议下一个 key 路由多模型, 也是当前余额最稳的
  return [
    {
      id: "ark",
      label: "Ark · multi-model",
      model: env.ARK_MODEL || "deepseek-v4-pro",
      configured: arkOn,
      models: [
        "deepseek-v4-pro", "deepseek-v4-flash", "deepseek-v3.2",
        "glm-5.1",
        "kimi-k2.6", "minimax-latest",
        "doubao-seed-2.0-pro", "doubao-seed-2.0-code",
        "doubao-seed-2.0-lite", "doubao-seed-code",
      ],
      default_model: "deepseek-v4-pro",
      recommended: true,
    },
    {
      id: "deepseek",
      label: "DeepSeek (native)",
      model: env.LLM_MODEL_PRO || "deepseek-v4-pro",
      configured: Boolean(env.DEEPSEEK_API_KEY || env.LLM_API_KEY),
      models: ["deepseek-v4-pro", "deepseek-v4-flash", "deepseek-reasoner", "deepseek-chat"],
    },
    {
      id: "glm",
      label: "GLM 5.1 · Anthropic-compat",
      model: env.ANTHROPIC_MODEL || "glm-5.1",
      configured: Boolean(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY),
      models: ["glm-5.1"],
    },
    {
      id: "kimi",
      label: "Kimi K2.6",
      model: env.KIMI_MODEL || "kimi-k2.6",
      configured: Boolean(env.KIMI_API_KEY || env.MOONSHOT_API_KEY),
      models: ["kimi-k2.6"],
    },
  ];
}

const eventsCache = new Map();

function readEvents(runDir) {
  const path = join(runDir, "events.jsonl");
  if (!existsSync(path)) return [];
  let st;
  try { st = statSync(path); } catch { return []; }
  const cached = eventsCache.get(path);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.events;
  }
  const text = safeText(path, "");
  const events = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      events.push({ event: "malformed_event", raw: line, ts: Date.now() / 1000 });
    }
  }
  eventsCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, events });
  if (eventsCache.size > 200) {
    const firstKey = eventsCache.keys().next().value;
    eventsCache.delete(firstKey);
  }
  return events;
}

const runDirsCache = { runs: [], at: 0, signature: "" };

function listRunDirs() {
  if (!existsSync(ARTIFACTS_ROOT)) return [];
  const now = Date.now();
  if (now - runDirsCache.at < 1500) return runDirsCache.runs;
  const entries = readdirSync(ARTIFACTS_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => join(ARTIFACTS_ROOT, d.name))
    .filter((p) => !existsSync(join(p, ARCHIVE_MARKER)));
  const withStat = entries.map((p) => {
    try { return [p, statSync(p).mtimeMs]; } catch { return [p, 0]; }
  });
  withStat.sort((a, b) => b[1] - a[1]);
  const runs = withStat.map((row) => row[0]);
  runDirsCache.runs = runs;
  runDirsCache.at = now;
  return runs;
}

function getAllArtifactRunIds() {
  if (!existsSync(ARTIFACTS_ROOT)) return new Set();
  return new Set(
    readdirSync(ARTIFACTS_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .filter((name) => !existsSync(join(ARTIFACTS_ROOT, name, ARCHIVE_MARKER)))
  );
}

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

function loadWorkers() {
  ensureStateDir();
  const workers = safeJson(WORKERS_PATH, []) || [];
  return Array.isArray(workers) ? workers : [];
}

let lastWorkersSnapshot = "";
function saveWorkers(workers) {
  const next = JSON.stringify(workers, null, 2);
  if (next === lastWorkersSnapshot) return;
  lastWorkersSnapshot = next;
  writeJsonAtomic(WORKERS_PATH, workers);
}

function runIdFromDir(runDir) {
  return runDir.split("/").filter(Boolean).at(-1);
}

function findArtifactForWorker(worker) {
  if (worker.artifact_run_id && getRunDir(worker.artifact_run_id)) return worker.artifact_run_id;
  const started = Number(worker.started_at || 0);
  let best = null;
  for (const runDir of listRunDirs()) {
    const meta = safeJson(join(runDir, "meta.json"), {});
    let created = Number(meta.created_at || 0);
    if (!created) {
      try { created = statSync(runDir).birthtimeMs / 1000; } catch { continue; }
    }
    if (created < started - 60) continue;
    if ((meta.topic || "").trim() !== (worker.topic || "").trim()) continue;
    if (worker.venue && meta.venue && worker.venue !== meta.venue) continue;
    const delta = Math.abs(created - started);
    if (!best || delta < best.delta) best = { run_id: runIdFromDir(runDir), delta };
  }
  return best?.run_id || "";
}

function refreshWorkers() {
  const now = Date.now() / 1000;
  const workers = loadWorkers().map((worker) => {
    const alive = isPidAlive(worker.pid);
    const artifactRunId = findArtifactForWorker(worker);
    let status = worker.status || "starting";
    if (alive) status = artifactRunId ? "running" : "starting";
    if (!alive && status !== "exited") status = "exited";
    return {
      ...worker,
      status,
      alive,
      artifact_run_id: artifactRunId || worker.artifact_run_id || "",
      last_checked_at: now,
      log_url: `/api/workers/${encodeURIComponent(worker.worker_id)}/log`
    };
  });
  saveWorkers(workers);
  return workers;
}

function workerForRun(runId) {
  return refreshWorkers()
    .filter((worker) => worker.artifact_run_id === runId)
    .sort((a, b) => Number(b.started_at || 0) - Number(a.started_at || 0))[0] || null;
}

function phaseState(events, phaseId) {
  const relevant = events.filter((e) => e.phase === phaseId);
  const attempts = relevant.filter((e) => e.event === "attempt_start").length;
  let status = "pending";
  let current_step = "";
  let elapsed_s = 0;
  let summary = "";
  let metrics = {};
  let reason = "";
  for (const ev of relevant) {
    if (ev.event === "attempt_start") {
      status = "running";
      current_step = "Starting";
    } else if (ev.event === "step") {
      current_step = ev.label || "";
      if (status === "pending") status = "running";
    } else if (ev.event === "attempt_end") {
      status = ev.ok ? "passed" : "blocked";
      elapsed_s = Number(ev.elapsed || 0);
      metrics = ev.metrics || {};
      reason = ev.reason || "";
      summary = summarizeMetrics(metrics, reason);
    } else if (ev.event === "exception") {
      status = "failed";
      reason = ev.reason || "Exception";
      summary = reason;
    }
  }
  return { status, attempts, current_step, elapsed_s, summary, metrics, reason };
}

function summarizeMetrics(metrics, reason = "") {
  if (!metrics || typeof metrics !== "object") return reason || "";
  const keys = Object.entries(metrics)
    .filter(([k]) => !["tokens_in", "tokens_out"].includes(k))
    .slice(0, 3)
    .map(([k, v]) => `${k}=${typeof v === "number" ? Number(v.toFixed(3)) : v}`);
  return keys.length ? keys.join(" · ") : reason || "";
}

function revisionState(runDir) {
  // P5b revision loop 状态: 从 p5b_revision/revision_log.json 读最新一轮 + audit/_final_state
  const log = safeJson(join(runDir, "p5b_revision", "revision_log.json"), null);
  // 兼容老 run: 没有 p5b_revision 目录则返回 pending state
  if (!log) return { rounds_used: 0, max_rounds: 0, mode: null, accept_with_limitations: false, hints: 0, blocking: 0, has_revision: false };
  return {
    rounds_used: Number(log.round || 0),
    max_rounds: Number(log.max_rounds || 0),
    mode: log.mode || null,
    accept_with_limitations: String(log.mode || "") === "accept_with_limitations",
    hints: Number(log.n_hints || 0),
    blocking: Number(log.blocking || 0),
    tokens_in: Number(log.tokens_in || 0),
    tokens_out: Number(log.tokens_out || 0),
    has_revision: true,
  };
}

function auditState(runDir) {
  const auditsDir = join(runDir, "audits");
  const files = [
    "domain_verifier.json",
    "claim_evidence.json",
    "paper_claim_audit.json",
    "citation_audit.json",
    "kill_argument.json"
  ];
  const rows = files.map((file) => {
    const obj = safeJson(join(auditsDir, file), null);
    const label = file.replace(".json", "").replaceAll("_", " ");
    if (!obj) return { id: file.replace(".json", ""), label, status: "pending", summary: "Not available yet", path: `audits/${file}` };
    const status = String(obj.status || obj.verdict || obj.result || "").toLowerCase();
    const pass = status.includes("pass") || obj.ok === true;
    const fail = status.includes("fail") || obj.ok === false;
    const warn = status.includes("warn");
    const summary = obj.summary || obj.reason || obj.message || obj.notes || "(no summary)";
    return { id: file.replace(".json", ""), label, status: pass ? "passed" : fail ? "failed" : warn ? "warning" : "available", summary: String(summary).slice(0, 240), path: `audits/${file}` };
  });
  let status = "pending";
  if (rows.some((r) => r.status === "failed")) status = "blocked";
  else if (rows.some((r) => r.status === "warning")) status = "warning";
  else if (rows.some((r) => r.status === "passed")) status = "passed";
  return { status, rows };
}

function derivePipeline(runDir, events) {
  const audit = auditState(runDir);
  return PHASES.map(([id, short, label, goal]) => {
    if (id === "audit") {
      return {
        id, short, label, goal,
        status: audit.status,
        attempts: audit.rows.filter((r) => r.status !== "pending").length,
        elapsed_s: 0,
        summary: audit.rows.map((r) => `${r.label}: ${r.status}`).join(" · "),
        audits: audit.rows
      };
    }
    const st = phaseState(events, id);
    // retrain / p5b_revision 是条件 phase: 只有 audit/review 失败时才会跑.
    // 如果 events 流里没有 attempt_start, 它应是 "skipped" (terminal), 不是 "pending" (会卡 status=running)
    if (id === "retrain" && st.status === "pending") {
      return { id, short, label, goal, ...st, status: "skipped", summary: "no experimental re-train needed" };
    }
    if (id === "p5b_revision" && st.status === "pending") {
      return { id, short, label, goal, ...st, status: "skipped", summary: "no revision needed" };
    }
    return { id, short, label, goal, ...st };
  });
}

function deriveGlobalStatus(pipeline, risks) {
  if (pipeline.some((p) => p.status === "failed")) return "failed";
  if (pipeline.some((p) => p.status === "running")) return "running";
  if (pipeline.some((p) => p.status === "blocked")) return "needs_attention";
  const terminal = (s) => ["passed", "warning", "skipped"].includes(s);
  if (pipeline.every((p) => terminal(p.status))) {
    return risks.some((r) => r.kind === "scientific_caution") ? "completed_with_cautions" : "completed";
  }
  if (pipeline.every((p) => p.status === "pending")) return "queued";
  return "running";
}

function deriveRisks(runDir, review, metrics, audits) {
  const risks = [];
  if (metrics?.synthetic_data) {
    risks.push({ severity: "warning", kind: "scientific_caution", message: "Execution used synthetic data; paper claims need calibration.", source: "p4_execution/metrics.json" });
  }
  const rec = review?.recommendation || review?.scores?.recommendation;
  if (rec && String(rec).toLowerCase().includes("reject")) {
    risks.push({ severity: "warning", kind: "scientific_caution", message: `Reviewer recommendation is ${rec}.`, source: "p6_review/review.json" });
  }
  if (Number(review?.scores?.evidence_relevance || 5) <= 2) {
    risks.push({ severity: "warning", kind: "scientific_caution", message: "Evidence relevance is low; claims may outrun experiments.", source: "p6_review/review.json" });
  }
  for (const row of audits.rows) {
    if (row.status === "failed") risks.push({ severity: "warning", kind: "scientific_caution", message: `${row.label} failed: ${row.summary}`, source: row.path });
  }
  const pdf = join(runDir, "p5_writing", "paper.pdf");
  if (!existsSync(pdf)) risks.push({ severity: "info", kind: "missing_artifact", message: "Paper PDF is not available yet.", source: "p5_writing/paper.pdf" });
  return risks;
}

function flattenMetrics(obj, prefix = "", rows = []) {
  if (!obj || typeof obj !== "object") return rows;
  for (const [key, value] of Object.entries(obj)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "number" && Number.isFinite(value)) rows.push({ name, value });
    else if (value && typeof value === "object" && !Array.isArray(value)) flattenMetrics(value, name, rows);
  }
  return rows;
}

function deriveLiterature(runDir, events) {
  const candidates = safeJson(join(runDir, "p2_litreview", "candidates.json"), []) || [];
  const selected = safeJson(join(runDir, "p2_litreview", "selected_refs.json"), []) || [];
  const sourceResults = events.filter((e) => e.phase === "p2_litreview" && e.event === "research_source_result");
  const queries = events.filter((e) => e.phase === "p2_litreview" && e.event === "research_query_start");
  const recent = selected.filter((r) => Number(String(r.year || "0").slice(0, 4)) >= RECENT_YEAR_MIN);
  const warnings = [];
  if (candidates.length < 15 && selected.length < 15) warnings.push("Candidate and selected-reference pools are thin.");
  if (recent.length < 4) warnings.push(`Coverage from ${RECENT_YEAR_MIN}+ is below target.`);
  if (!sourceResults.length && candidates.length) warnings.push("This run predates structured research events; showing artifact-derived coverage.");
  return {
    queries,
    source_results: sourceResults,
    candidate_count: candidates.length,
    selected_count: selected.length,
    recent_min_year: RECENT_YEAR_MIN,
    recent_count: recent.length,
    recent_2024_plus: recent.length,
    gate: { status: selected.length >= 12 && recent.length >= 4 && (candidates.length >= 15 || selected.length >= 15) ? "passed" : "warning", warnings },
    candidates: candidates.slice(0, 30),
    selected_refs: selected.slice(0, 30)
  };
}

function deriveArtifacts(runDir) {
  const defs = [
    ["meta", "Run metadata", "meta.json", "json"],
    ["events", "Events", "events.jsonl", "jsonl"],
    ["idea", "Idea", "p1_ideation/idea.json", "json"],
    ["candidates", "Candidate papers", "p2_litreview/candidates.json", "json"],
    ["selected_refs", "Selected references", "p2_litreview/selected_refs.json", "json"],
    ["litreview", "Literature review", "p2_litreview/litreview.md", "markdown"],
    ["spec", "Experiment spec", "p3_expdesign/exp_spec.yaml", "yaml"],
    ["metrics", "Metrics", "p4_execution/metrics.json", "json"],
    ["paper_tex", "Paper TeX", "p5_writing/paper.tex", "tex"],
    ["paper_pdf", "Paper PDF", "p5_writing/paper.pdf", "pdf"],
    ["review", "Review", "p6_review/review.json", "json"]
  ];
  return defs.map(([id, label, path, kind]) => {
    const abs = join(runDir, path);
    const exists = existsSync(abs);
    let size = 0;
    if (exists) { try { size = statSync(abs).size; } catch { size = 0; } }
    return { id, label, path, kind, exists, size_bytes: size, url: `/api/runs/${encodeURIComponent(runIdFromDir(runDir))}/artifacts/${path}` };
  });
}

function deriveActivity(events) {
  return events.slice(-50).map((e) => {
    const event = e.event || "event";
    let title = event.replaceAll("_", " ");
    let detail = e.phase || "";
    let tone = "neutral";
    if (event === "attempt_start") { title = "Phase started"; detail = `${e.phase} attempt ${e.attempt || 1}`; tone = "accent"; }
    if (event === "attempt_end") { title = e.ok ? "Gate passed" : "Gate blocked"; detail = `${e.phase}: ${e.reason || ""}`; tone = e.ok ? "success" : "warning"; }
    if (event === "research_source_result") { title = `${e.source} result`; detail = `returned ${e.returned}, new ${e.new_candidates}`; tone = "neutral"; }
    if (event === "ux_warning") { title = "Risk signal"; detail = e.message || ""; tone = "warning"; }
    return { ts: e.ts || 0, title, detail, tone, raw: e };
  });
}

function estimateCost(events, providerHint) {
  let tokenIn = 0;
  let tokenOut = 0;
  for (const e of events) {
    if (e.event !== "attempt_end") continue;
    tokenIn += Number(e.metrics?.tokens_in || 0);
    tokenOut += Number(e.metrics?.tokens_out || 0);
  }
  const provider = String(providerHint || "").toLowerCase();
  const price = PROVIDER_PRICING[provider];
  if (!price) {
    return { input: tokenIn, output: tokenOut, estimated_usd: null, provider: provider || null, note: "Unknown provider; cost not estimated." };
  }
  const usd = (tokenIn * price.input_per_mtoken + tokenOut * price.output_per_mtoken) / 1e6;
  return { input: tokenIn, output: tokenOut, estimated_usd: Number(usd.toFixed(4)), provider, note: null };
}

function deriveControls(runId, status, worker) {
  return {
    can_stop: Boolean(worker?.alive),
    can_archive: ["completed", "completed_with_cautions", "failed", "stalled"].includes(status),
    stop_url: worker?.alive ? `/api/runs/${encodeURIComponent(runId)}/stop` : null,
    archive_url: `/api/runs/${encodeURIComponent(runId)}`
  };
}

function buildState(runDir) {
  const meta = safeJson(join(runDir, "meta.json"), {});
  const events = readEvents(runDir);
  const pipeline = derivePipeline(runDir, events);
  const metrics = safeJson(join(runDir, "p4_execution", "metrics.json"), {});
  const review = safeJson(join(runDir, "p6_review", "review.json"), {});
  const idea = safeJson(join(runDir, "p1_ideation", "idea.json"), {});
  const audits = auditState(runDir);
  const revision = revisionState(runDir);
  const risks = deriveRisks(runDir, review, metrics, audits);
  let runBirthMs = 0;
  try { runBirthMs = statSync(runDir).birthtimeMs; } catch { runBirthMs = Date.now(); }
  const created = Number(meta.created_at || events[0]?.ts || runBirthMs / 1000);
  const lastEventAt = Number(events.at(-1)?.ts || created);
  const runId = runIdFromDir(runDir);
  const worker = workerForRun(runId);
  let status = deriveGlobalStatus(pipeline, risks);
  if (status === "running" && lastEventAt && Date.now() / 1000 - lastEventAt > STALLED_THRESHOLD_S && !worker?.alive) {
    status = "stalled";
  }
  const current = pipeline.find((p) => p.status === "running") || pipeline.find((p) => ["blocked", "failed"].includes(p.status)) || null;
  const providerHint = meta.llm_provider || worker?.llm_provider || "";
  const cost = estimateCost(events, providerHint);
  const artifacts = deriveArtifacts(runDir);
  const pdf = artifacts.find((a) => a.id === "paper_pdf");
  const controls = deriveControls(runId, status, worker);
  return {
    run: {
      run_id: runId,
      topic: meta.topic || runId,
      venue: meta.venue || "unknown",
      domain: meta.domain || "unknown",
      effort: meta.effort || "unknown",
      created_at: created,
      last_event_at: lastEventAt,
      status,
      elapsed_s: Math.max(0, Date.now() / 1000 - created),
      token_usage: { input: cost.input, output: cost.output },
      estimated_cost_usd: cost.estimated_usd,
      cost_note: cost.note,
      provider: cost.provider
    },
    runtime: {
      worker_alive: Boolean(worker?.alive),
      worker_status: worker?.status || "unknown",
      worker_id: worker?.worker_id || "",
      pid: worker?.pid || null,
      log_url: worker?.log_url || "",
      last_event_age_s: Math.max(0, Date.now() / 1000 - lastEventAt),
      tracked: Boolean(worker),
      stalled_threshold_s: STALLED_THRESHOLD_S
    },
    controls,
    current_work: deriveCurrentWork(status, current, pdf),
    intervention: deriveIntervention(status, current, risks, controls),
    pipeline,
    revision,
    risks,
    literature: deriveLiterature(runDir, events),
    evidence: {
      idea,
      hypothesis: idea?.hypothesis || "",
      falsifiable_predictions: idea?.falsifiable_predictions || [],
      synthetic_data: Boolean(metrics?.synthetic_data),
      seeds: metrics?.seeds || [],
      metrics: flattenMetrics(metrics).slice(0, 36),
      figures: safeJson(join(runDir, "p4_execution", "figures.json"), []) || [],
      audits: audits.rows
    },
    review: review || {},
    artifacts,
    activity: deriveActivity(events)
  };
}

function deriveCurrentWork(status, current, pdf) {
  if (status === "completed" || status === "completed_with_cautions") {
    return { phase: null, plain_status: pdf?.exists ? "Paper generated. Review trust summary before using it." : "Run complete; PDF is missing.", needs_user: status === "completed_with_cautions", primary_action: pdf?.exists ? "download_paper" : "inspect_artifacts" };
  }
  if (status === "failed") return { phase: current?.id || null, plain_status: "Run halted. Inspect the failed phase.", needs_user: true, primary_action: "inspect_failure" };
  if (status === "stalled") return { phase: current?.id || null, plain_status: "No recent events.", needs_user: true, primary_action: "inspect_activity" };
  if (status === "needs_attention") return { phase: current?.id || null, plain_status: current ? `${current.label} needs attention.` : "Run needs attention.", needs_user: true, primary_action: "review" };
  if (current) return { phase: current.id, plain_status: `${current.label} is running.`, needs_user: false, primary_action: null };
  return { phase: null, plain_status: "Queued. Waiting for the first phase.", needs_user: false, primary_action: null };
}

function deriveIntervention(status, current, risks, controls) {
  const stallMin = Math.round(STALLED_THRESHOLD_S / 60);
  const baseActions = (controls) => [
    { label: "Inspect evidence", action: "open_tab:evidence" },
    controls.can_stop ? { label: "Stop run", action: "stop_run" } : null,
    controls.can_archive ? { label: "Archive run", action: "archive_run" } : null,
    { label: "Refresh", action: "refresh" }
  ].filter(Boolean);

  if (status === "needs_attention") return {
    kind: "attention",
    title: "Attention needed",
    body: current?.reason || risks[0]?.message || "A gate or audit requires review.",
    actions: baseActions(controls)
  };
  if (status === "failed") return {
    kind: "failure",
    title: "Run halted",
    body: current?.reason || "A technical failure stopped the run.",
    actions: [
      { label: "Inspect activity", action: "open_tab:artifacts" },
      controls.can_archive ? { label: "Archive run", action: "archive_run" } : null,
      { label: "Start a new run", action: "open_new_run" }
    ].filter(Boolean)
  };
  if (status === "stalled") return {
    kind: "caution",
    title: "No recent events",
    body: `The artifact log has not changed for over ${stallMin} minutes. Inspect activity before assuming the run is still progressing.`,
    actions: [
      { label: "Inspect activity", action: "open_tab:artifacts" },
      { label: "Refresh", action: "refresh" }
    ]
  };
  if (status === "completed_with_cautions") return {
    kind: "caution",
    title: "Completed with cautions",
    body: risks[0]?.message || "Review limitations before using the paper.",
    actions: [
      { label: "Review evidence", action: "open_tab:evidence" },
      { label: "Open artifacts", action: "open_tab:artifacts" }
    ]
  };
  return null;
}

// 把长 topic 智能压缩成 ≤ 64 字符的 short title:
//   1. 取第一个 ".!?。！？" 句子
//   2. 删除"提案"前缀 (Propose / Outline / Generate / Suggest etc)
//   3. 截断 + 在 word boundary 收尾
function smartShortTitle(text, maxLen = 64) {
  if (!text) return "";
  let s = String(text).trim();
  // 第一句
  const sentEnd = s.search(/[.!?。！？\n]/);
  if (sentEnd > 0 && sentEnd < s.length - 1) s = s.slice(0, sentEnd);
  s = s.replace(/^(propose|outline|generate|suggest|design|draft|please|kindly|i\s+want|i\s+need|let'?s|ask)\s+(a\s+|the\s+|me\s+a\s+|me\s+the\s+|me\s+|us\s+a\s+|us\s+|to\s+)?/i, "");
  s = s.replace(/^(novel\s+|new\s+|small[\s-]scale\s+|empirical\s+)+/i, "");
  s = s.trim();
  if (s.length <= maxLen) return s;
  // word boundary truncate
  let cut = s.slice(0, maxLen);
  const lastSp = cut.lastIndexOf(" ");
  if (lastSp > maxLen * 0.6) cut = cut.slice(0, lastSp);
  return cut.replace(/[\s,;:.\-]+$/, "") + "…";
}

function summarizeRun(runDir) {
  const state = buildState(runDir);
  const topic = state.run.topic;
  return {
    run_id: state.run.run_id,
    topic,
    topic_short: smartShortTitle(topic),
    venue: state.run.venue,
    domain: state.run.domain,
    effort: state.run.effort,
    created_at: state.run.created_at,
    status: state.run.status,
    phase_progress: { done: state.pipeline.filter((p) => ["passed", "warning"].includes(p.status)).length, total: state.pipeline.filter((p) => p.status !== "skipped").length },
    artifact_root: runDir
  };
}

function summarizeWorker(worker) {
  return {
    run_id: `worker:${worker.worker_id}`,
    topic: worker.topic,
    topic_short: smartShortTitle(worker.topic),
    venue: worker.venue,
    domain: worker.domain,
    effort: worker.effort,
    created_at: worker.started_at,
    status: worker.alive ? "running" : "stalled",
    phase_progress: { done: 0, total: PHASES.length },
    artifact_root: "",
    worker_id: worker.worker_id
  };
}

// 从 worker stdout/stderr 抽 human-readable "活动行".
// 过滤掉 stack trace / URL / HTTP error / arxiv pagination 等噪音.
const _WORKER_LOG_NOISE = [
  /^Traceback /, /^\s+File "/, /^\s+~~~/, /^\s+raise /, /^\s+during /, /^\s+await /,
  /HTTPError: /, /ConnectionError:/, /RemoteDisconnected/, /Connection aborted/,
  /https?:\/\/[^\s]+\s*$/, /id_list=&sortBy/, /search_query=/,
  /^\s+self\./, /^\s+\^+\s*$/, /raise Self/, /^\s+result = /,
];
const _WORKER_LOG_HIGHLIGHT = [
  /Phase \d/,
  /^─+ Phase/,
  /Critic:/,
  /run_id=/,
  /\bWARNING\b.*\b(?:failed|exceeded|stalled)/i,
  /\bgiving up\b/i,
  /^\s*\d{2}:\d{2}.*INFO\b/,
];

function _humanizeWorkerLog(text) {
  if (!text) return [];
  const lines = text.split(/\r?\n/).filter(Boolean);
  const filtered = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (_WORKER_LOG_NOISE.some((re) => re.test(line))) continue;
    // 剥掉 logger 前缀: [05/27 22:30:01] INFO [001207] ... → ... only
    const stripped = line
      .replace(/^\[\d{1,2}\/\d{1,2}\/\d{1,2}\s+\d{1,2}:\d{1,2}:\d{1,2}\]\s*/, "")
      .replace(/^\s*INFO\s+\[[\w-]+\]\s*/, "")
      .replace(/^\s*WARNING\s+\[[\w-]+\]\s*/, "⚠ ")
      .replace(/^\s*ERROR\s+\[[\w-]+\]\s*/, "✗ ");
    if (!stripped) continue;
    if (stripped.length > 200) continue; // 长行多是 URL/堆栈
    filtered.push(stripped);
  }
  // 去重: 相邻重复合并
  const dedup = [];
  for (const l of filtered) {
    if (!dedup.length || dedup[dedup.length - 1] !== l) dedup.push(l);
  }
  // 优先保留 highlight 行
  const highlighted = dedup.filter((l) => _WORKER_LOG_HIGHLIGHT.some((re) => re.test(l)));
  const tail = (highlighted.length >= 4 ? highlighted : dedup).slice(-8);
  return tail;
}

function _humanizeCurrentStatus(worker, logTail) {
  // 从 log tail 推断"正在干什么" — 找 last "Phase N — Name" 或 banner
  if (!logTail) return null;
  const phaseRe = /Phase\s+(\d)\s+—\s+([A-Za-z][^()]+?)\s*(?:\(|$)/i;
  const lines = logTail.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = phaseRe.exec(lines[i]);
    if (m) return `Phase ${m[1]} — ${m[2].trim()} in progress`;
  }
  if (/run_id=/.test(logTail)) return "Loading pipeline configuration";
  if (/Critic:/.test(logTail)) return "Initializing critic LLM";
  return null;
}

function buildWorkerState(worker) {
  const now = Date.now() / 1000;
  const logTail = readLogTail(worker.log_path, 60);
  const humanLines = _humanizeWorkerLog(logTail);
  const inferredStatus = _humanizeCurrentStatus(worker, logTail);
  const status = worker.alive ? "running" : "stalled";
  const controls = {
    can_stop: Boolean(worker.alive),
    can_archive: !worker.alive,
    stop_url: worker.alive ? `/api/runs/${encodeURIComponent("worker:" + worker.worker_id)}/stop` : null,
    archive_url: `/api/runs/${encodeURIComponent("worker:" + worker.worker_id)}`
  };
  const run = {
    run_id: `worker:${worker.worker_id}`,
    topic: worker.topic,
    venue: worker.venue,
    domain: worker.domain,
    effort: worker.effort,
    created_at: worker.started_at,
    last_event_at: worker.started_at,
    status,
    elapsed_s: Math.max(0, now - Number(worker.started_at || now)),
    token_usage: { input: 0, output: 0 },
    estimated_cost_usd: null,
    cost_note: "Worker has not produced events yet.",
    provider: worker.llm_provider || null
  };
  return {
    run,
    runtime: {
      worker_alive: Boolean(worker.alive),
      worker_status: worker.status,
      worker_id: worker.worker_id,
      pid: worker.pid || null,
      log_url: worker.log_url,
      last_event_age_s: Math.max(0, now - Number(worker.started_at || now)),
      tracked: true,
      stalled_threshold_s: STALLED_THRESHOLD_S
    },
    controls,
    current_work: {
      phase: null,
      plain_status: worker.alive
        ? (inferredStatus || "Worker is starting. Waiting for the first artifact.")
        : "Worker is not alive and no artifact was created.",
      needs_user: !worker.alive,
      primary_action: worker.alive ? null : "inspect_logs"
    },
    intervention: worker.alive ? null : {
      kind: "failure",
      title: "No artifact was created",
      body: "The worker process is no longer alive. Inspect the worker log before retrying.",
      actions: [
        { label: "Open worker log", action: "open_log" },
        { label: "Archive worker", action: "archive_run" },
        { label: "Start a new run", action: "open_new_run" }
      ]
    },
    pipeline: PHASES.map(([id, short, label, goal]) => ({ id, short, label, goal, status: "pending", attempts: 0, current_step: "", elapsed_s: 0, summary: goal })),
    risks: worker.alive ? [] : [{ severity: "warning", kind: "worker", message: "Worker exited before a run artifact could be matched.", source: worker.log_url }],
    literature: { queries: [], source_results: [], candidate_count: 0, selected_count: 0, recent_min_year: RECENT_YEAR_MIN, recent_count: 0, recent_2024_plus: 0, gate: { status: "pending", warnings: [] }, candidates: [], selected_refs: [] },
    evidence: { idea: {}, hypothesis: "", falsifiable_predictions: [], synthetic_data: false, seeds: [], metrics: [], figures: [], audits: [] },
    review: {},
    artifacts: [],
    activity: logTail.split(/\r?\n/).filter(Boolean).map((line, idx) => ({ ts: Number(worker.started_at || now) + idx, title: "Worker log", detail: line, tone: "neutral", raw: { line } }))
  };
}

function readLogTail(path, maxLines = 200) {
  if (!path || !existsSync(path)) return "";
  let st;
  try { st = statSync(path); } catch { return ""; }
  const size = Math.min(st.size, MAX_LOG_BYTES);
  const offset = Math.max(0, st.size - size);
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(size);
    readSync(fd, buf, 0, size, offset);
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    return lines.slice(-maxLines).join("\n");
  } finally {
    try { closeSync(fd); } catch {}
  }
}

function getRunDir(runId) {
  const decoded = decodeURIComponent(runId);
  if (decoded.startsWith("worker:") || decoded.includes("..") || decoded.includes("/") || decoded.includes("\\")) return null;
  const dir = join(ARTIFACTS_ROOT, decoded);
  const rel = relative(ARTIFACTS_ROOT, dir);
  if (rel.startsWith("..") || normalize(rel).startsWith("..")) return null;
  if (!existsSync(dir)) return null;
  if (existsSync(join(dir, ARCHIVE_MARKER))) return null;
  return dir;
}

const runStartTimestamps = [];
function checkRunRateLimit() {
  const now = Date.now();
  while (runStartTimestamps.length && now - runStartTimestamps[0] > RUN_RATE_WINDOW_MS) {
    runStartTimestamps.shift();
  }
  if (runStartTimestamps.length >= RUN_RATE_LIMIT) return false;
  runStartTimestamps.push(now);
  return true;
}

function isLocalHost(host) {
  if (!host) return false;
  const h = String(host).toLowerCase();
  return /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|\[::\])(:\d+)?$/.test(h);
}

function validateRunBody(body) {
  const errors = [];
  if (!body || typeof body !== "object") { errors.push("body must be an object"); return errors; }
  if (typeof body.topic !== "string" || !body.topic.trim()) errors.push("topic is required");
  if (typeof body.topic === "string" && body.topic.length > 1024) errors.push("topic too long (max 1024 chars)");
  if (body.domain && !VALID_DOMAIN.has(body.domain)) errors.push(`invalid domain (allowed: ${[...VALID_DOMAIN].join(", ")})`);
  if (body.effort && !VALID_EFFORT.has(body.effort)) errors.push(`invalid effort (allowed: ${[...VALID_EFFORT].join(", ")})`);
  if (body.mode && !VALID_MODE.has(body.mode)) errors.push(`invalid mode`);
  if (body.data_mode && !VALID_DATA_MODE.has(body.data_mode)) errors.push(`invalid data_mode`);
  if (body.writing && !VALID_WRITING.has(body.writing)) errors.push(`invalid writing`);
  if (body.llm_provider && !VALID_PROVIDER.has(body.llm_provider)) errors.push(`invalid llm_provider`);
  if (body.critic_provider && !VALID_PROVIDER.has(body.critic_provider)) errors.push(`invalid critic_provider`);
  if (body.venue && !/^[A-Za-z0-9_\-]{1,64}$/.test(body.venue)) errors.push(`invalid venue`);
  for (const field of ["llm_model", "critic_model"]) {
    if (body[field] && !TOKEN_RE.test(body[field])) errors.push(`invalid ${field}`);
  }
  return errors;
}

function send(res, status, body, type = "application/json; charset=utf-8") {
  const payload = typeof body === "string" ? body : JSON.stringify(body, null, 2);
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(payload);
}

async function readBody(req) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      req.destroy();
      const err = new Error("request body too large");
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try { return JSON.parse(text || "{}"); } catch { return {}; }
}

function buildRunEnv(body) {
  // 合并 ZAR .env (拿 ARK_API_KEY / DEEPSEEK_API_KEY 等) + process.env (process.env 优先)
  const env = { ...readDotEnv(ZAR_ROOT), ...process.env };
  const provider = String(body.llm_provider || "ark").toLowerCase();
  const model = String(body.llm_model || "").trim();
  if (provider === "ark") {
    // Ark coding/v3 走 OpenAI 兼容协议 (ZAR config.py 的 LLM_PROVIDER=ark 分支)
    env.LLM_PROVIDER = "ark";
    const arkModel = model || "glm-5.1";
    env.LLM_MODEL_PRO = arkModel;
    env.LLM_MODEL_FLASH = arkModel;
    env.LLM_MODEL_REASONER = arkModel;
    if (!env.ARK_BASE_URL) env.ARK_BASE_URL = "https://ark.cn-beijing.volces.com/api/coding/v3";
  } else if (provider === "glm") {
    env.LLM_PROVIDER = "ark_anthropic";
    if (model) env.ANTHROPIC_MODEL = model;
    env.LLM_MODEL_PRO = model || env.ANTHROPIC_MODEL || "glm-5.1";
    env.LLM_MODEL_FLASH = model || env.ANTHROPIC_MODEL || "glm-5.1";
    env.LLM_MODEL_REASONER = model || env.ANTHROPIC_MODEL || "glm-5.1";
  } else if (provider === "kimi") {
    env.LLM_PROVIDER = "kimi";
    env.KIMI_MODEL = model || env.KIMI_MODEL || "kimi-k2.6";
    env.LLM_MODEL_PRO = env.KIMI_MODEL;
    env.LLM_MODEL_FLASH = env.KIMI_MODEL;
    env.LLM_MODEL_REASONER = env.KIMI_MODEL;
  } else {
    env.LLM_PROVIDER = "deepseek";
    if (model) {
      env.LLM_MODEL_PRO = model;
      env.LLM_MODEL_FLASH = model;
      env.LLM_MODEL_REASONER = model;
    }
  }
  const criticProvider = String(body.critic_provider || "auto").toLowerCase();
  const criticModel = String(body.critic_model || "").trim();
  env.CRITIC_PROVIDER = criticProvider;
  if (criticModel) env.CRITIC_MODEL = criticModel;
  if (criticProvider === "ark") {
    env.CRITIC_PROVIDER = "ark";
    if (criticModel) env.CRITIC_MODEL = criticModel;
  }
  if (criticProvider === "glm") {
    env.CRITIC_PROVIDER = "ark_anthropic";
    env.ANTHROPIC_MODEL = criticModel || env.ANTHROPIC_MODEL || "glm-5.1";
  }
  if (criticProvider === "kimi") {
    env.KIMI_MODEL = criticModel || env.KIMI_MODEL || "kimi-k2.6";
  }
  return env;
}

function startRun(body) {
  if (!existsSync(ZAR_ROOT)) {
    const err = new Error(`ZAR_ROOT does not exist: ${ZAR_ROOT}`);
    err.status = 500;
    throw err;
  }
  const python = process.env.PYTHON || "python3";
  const args = [
    "-m", "src.run", "go",
    "--topic", body.topic,
    "--venue", body.venue || "neurips_2026_ws",
    "--domain", body.domain || "ml",
    "--effort", body.effort || "lite",
    "--mode", body.mode || "auto",
    "--data-mode", body.data_mode || "synthetic",
    "--writing", body.writing || "pro"
  ];
  const env = buildRunEnv(body);
  const workerId = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  ensureStateDir();
  const logPath = join(STATE_DIR, `${workerId}.log`);
  const fdOut = openSync(logPath, "a");
  const fdErr = openSync(logPath, "a");

  let child;
  try {
    child = spawn(python, args, {
      cwd: ZAR_ROOT,
      detached: true,
      stdio: ["ignore", fdOut, fdErr],
      env
    });
  } catch (err) {
    try { closeSync(fdOut); } catch {}
    try { closeSync(fdErr); } catch {}
    const e = new Error(`spawn failed: ${err.message}`);
    e.status = 500;
    throw e;
  } finally {
    try { closeSync(fdOut); } catch {}
    try { closeSync(fdErr); } catch {}
  }

  const worker = {
    worker_id: workerId,
    pid: child.pid || null,
    topic: body.topic,
    venue: body.venue || "neurips_2026_ws",
    domain: body.domain || "ml",
    effort: body.effort || "lite",
    mode: body.mode || "auto",
    llm_provider: env.LLM_PROVIDER,
    critic_provider: env.CRITIC_PROVIDER || "auto",
    started_at: Date.now() / 1000,
    status: child.pid ? "starting" : "exited",
    alive: Boolean(child.pid),
    log_path: logPath,
    log_url: `/api/workers/${encodeURIComponent(workerId)}/log`,
    artifact_run_id: ""
  };
  const workers = loadWorkers();
  workers.unshift(worker);
  saveWorkers(workers.slice(0, WORKERS_RETAIN));

  child.on("error", (err) => {
    console.warn(`worker ${workerId} spawn error: ${err.message}`);
    const current = loadWorkers();
    const idx = current.findIndex((w) => w.worker_id === workerId);
    if (idx >= 0) {
      current[idx] = { ...current[idx], status: "exited", alive: false, spawn_error: String(err.message || err), exited_at: Date.now() / 1000 };
      saveWorkers(current);
    }
  });
  child.on("exit", (code, signal) => {
    const current = loadWorkers();
    const idx = current.findIndex((w) => w.worker_id === workerId);
    if (idx >= 0) {
      current[idx] = { ...current[idx], status: "exited", alive: false, exit_code: code, signal, exited_at: Date.now() / 1000 };
      saveWorkers(current);
    }
  });
  child.unref();

  return { worker, child };
}

function stopWorker(worker) {
  if (!worker?.pid) return { stopped: false, reason: "no pid" };
  if (!worker.alive) return { stopped: false, reason: "worker not alive" };
  try {
    process.kill(Number(worker.pid), "SIGTERM");
    return { stopped: true, pid: worker.pid };
  } catch (err) {
    return { stopped: false, reason: err.message };
  }
}

function archiveArtifactRun(runDir) {
  writeFileSync(join(runDir, ARCHIVE_MARKER), String(Date.now() / 1000), "utf8");
  runDirsCache.at = 0;
}

function removeWorker(workerId) {
  const current = loadWorkers();
  const next = current.filter((w) => w.worker_id !== workerId);
  if (next.length === current.length) return false;
  const archived = current.find((w) => w.worker_id === workerId);
  if (archived?.log_path && existsSync(archived.log_path)) {
    try { unlinkSync(archived.log_path); } catch {}
  }
  saveWorkers(next);
  return true;
}

function workerFromPseudoRunId(runId) {
  if (!runId.startsWith("worker:")) return null;
  const wid = runId.slice("worker:".length);
  return refreshWorkers().find((w) => w.worker_id === wid) || null;
}

function serveArtifact(_req, res, runDir, relPath) {
  const abs = resolve(runDir, decodeURIComponent(relPath));
  const rel = relative(runDir, abs);
  if (rel.startsWith("..") || normalize(rel).startsWith("..") || !existsSync(abs)) return send(res, 404, { error: "artifact not found" });
  const type = MIME[extname(abs).toLowerCase()] || "application/octet-stream";
  res.writeHead(200, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  createReadStream(abs).pipe(res);
}

// 列出某 phase 目录下的所有文件 (浅扫一层 + _llm_calls/_subprocess.txt 等子目录扁平化)
function listPhaseFiles(runDir, phaseId) {
  const phaseDir = resolve(runDir, phaseId);
  const rel = relative(runDir, phaseDir);
  if (rel.startsWith("..") || normalize(rel).startsWith("..") || !existsSync(phaseDir)) {
    return null;
  }
  const out = [];
  function walk(dir, prefix) {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const abs = join(dir, ent.name);
      const relPath = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        // 只下钻 _llm_calls / figures / _live 等常见子目录
        if (["_llm_calls", "figures", "logs"].includes(ent.name) || ent.name.startsWith("_")) {
          walk(abs, relPath);
        }
        continue;
      }
      try {
        const st = statSync(abs);
        out.push({
          name: ent.name,
          path: `${phaseId}/${relPath}`,
          size_bytes: st.size,
          mtime: Math.round(st.mtimeMs / 1000),
          rel_path: relPath,
        });
      } catch {}
    }
  }
  walk(phaseDir, "");
  // 按重要性排序: 主输出文件 (idea.json/paper.tex/metrics.json/...) 优先, 然后 alpha
  const PRIORITY = ["idea.json", "litreview.md", "exp_spec.yaml", "metrics.json", "paper.tex", "paper.pdf", "review.json", "figures.json", "revision_log.json", "selected_refs.json"];
  out.sort((a, b) => {
    const ia = PRIORITY.indexOf(a.name);
    const ib = PRIORITY.indexOf(b.name);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    // 隐藏文件 (_subprocess / _live) 放后面
    const aHidden = a.name.startsWith("_");
    const bHidden = b.name.startsWith("_");
    if (aHidden !== bHidden) return aHidden ? 1 : -1;
    return a.rel_path.localeCompare(b.rel_path);
  });
  return out;
}

function serveSSE(req, res, runDir) {
  // SSE 头 — disable buffering + keepalive + nginx hint
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    "connection": "keep-alive",
    "x-accel-buffering": "no",
    "x-content-type-options": "nosniff",
  });
  res.flushHeaders?.();

  const eventsPath = join(runDir, "events.jsonl");
  let lastSize = 0;
  let leftover = "";

  function writeSSE(event, data) {
    try {
      res.write(`event: ${event}\n`);
      const payload = typeof data === "string" ? data : JSON.stringify(data);
      // 多行 data 必须每行都加 "data: "
      for (const line of payload.split("\n")) {
        res.write(`data: ${line}\n`);
      }
      res.write("\n");
    } catch (err) {
      // socket closed
      cleanup();
    }
  }

  // 初始 snapshot
  try {
    const snapshot = buildState(runDir);
    writeSSE("snapshot", snapshot);
  } catch (err) {
    writeSSE("error", { message: `snapshot failed: ${err.message}` });
  }

  // tail events.jsonl
  function checkForNew() {
    if (!existsSync(eventsPath)) return;
    let st;
    try { st = statSync(eventsPath); } catch { return; }
    if (st.size === lastSize) return;
    if (st.size < lastSize) {
      // 文件被截断（不太可能但稳一下）
      lastSize = 0;
      leftover = "";
    }
    const fd = openSync(eventsPath, "r");
    try {
      const len = st.size - lastSize;
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, lastSize);
      const chunk = leftover + buf.toString("utf8");
      const lines = chunk.split("\n");
      leftover = lines.pop() || "";  // 末尾未完整一行留到下次
      const newEvents = [];
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          newEvents.push(JSON.parse(line));
        } catch {
          newEvents.push({ event: "malformed_event", raw: line, ts: Date.now() / 1000 });
        }
      }
      if (newEvents.length) {
        writeSSE("events", newEvents);
        // 关键事件触发 state 重算 (attempt_end / exception / budget_exceeded)
        const triggers = newEvents.filter((e) =>
          e.event === "attempt_end" || e.event === "exception" || e.event === "budget_exceeded"
        );
        if (triggers.length) {
          try {
            writeSSE("state", buildState(runDir));
          } catch (err) {
            writeSSE("error", { message: `state rebuild failed: ${err.message}` });
          }
        }
      }
      lastSize = st.size;
    } finally {
      try { closeSync(fd); } catch {}
    }
  }

  // 触发初始 tail (把现有所有 events 也作为初始事件流) — 客户端可以重建活动条
  try {
    if (existsSync(eventsPath)) {
      const initial = statSync(eventsPath).size;
      // 不一次推全部，让客户端从 snapshot.activity 拿历史；后续只推增量
      lastSize = initial;
    }
  } catch {}

  // periodic tail (250ms 检查一次, 加上 fs.watch 进一步降延)
  const tailTimer = setInterval(checkForNew, 250);

  let watcher = null;
  try {
    watcher = fsWatch(runDir, { persistent: false }, () => {
      try { checkForNew(); } catch {}
    });
  } catch { /* watch 可能 ENOSPC, timer 已经兜底 */ }

  // Block 2: Live peek — 监视 <phase>/_live.txt (LLM thinking) + _subprocess.txt (P4 stdout)
  // 每 ~300ms 扫一次, 文件 mtime/size 变化时推 SSE 'live_peek'
  const PEEK_FILES = [
    { name: "_live.txt", kind: "thinking" },
    { name: "_subprocess.txt", kind: "stdout" },
  ];
  const PHASE_DIRS = [
    "p1_ideation", "p2_litreview", "p3_expdesign",
    "p4_execution", "p5_writing", "p6_review", "retrain",
  ];
  const peekState = new Map(); // path → { mtimeMs, size }

  function checkLivePeek() {
    for (const phase of PHASE_DIRS) {
      for (const f of PEEK_FILES) {
        const path = join(runDir, phase, f.name);
        if (!existsSync(path)) {
          // 文件不存在 = 该 peek 结束, 推空 (UI 清掉)
          if (peekState.has(path)) {
            peekState.delete(path);
            writeSSE("live_peek", { phase, kind: f.kind, text: "", ts: Date.now() / 1000 });
          }
          continue;
        }
        let st;
        try { st = statSync(path); } catch { continue; }
        const prev = peekState.get(path);
        if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) continue;
        let text = "";
        try { text = readFileSync(path, "utf8"); } catch { text = ""; }
        // 安全截断 (最多 4 KB)
        if (text.length > 4096) text = text.slice(-4096);
        peekState.set(path, { mtimeMs: st.mtimeMs, size: st.size });
        writeSSE("live_peek", {
          phase,
          kind: f.kind,
          text,
          ts: Date.now() / 1000,
        });
      }
    }
  }
  const peekTimer = setInterval(checkLivePeek, 300);

  // heartbeat — 防代理超时
  const heartbeatTimer = setInterval(() => {
    try {
      res.write(": heartbeat\n\n");
    } catch {
      cleanup();
    }
  }, 15000);

  let cleaned = false;
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    clearInterval(tailTimer);
    clearInterval(heartbeatTimer);
    clearInterval(peekTimer);
    try { watcher?.close(); } catch {}
    try { res.end(); } catch {}
  }

  req.on("close", cleanup);
  req.on("end", cleanup);
  req.on("error", cleanup);
}

function serveStatic(_req, res, path) {
  const target = path === "/" ? "/index.html" : path;
  const abs = resolve(PUBLIC_DIR, "." + decodeURIComponent(target));
  const rel = relative(PUBLIC_DIR, abs);
  if (rel.startsWith("..") || normalize(rel).startsWith("..") || !existsSync(abs) || statSync(abs).isDirectory()) {
    send(res, 404, "Not found", "text/plain; charset=utf-8");
    return;
  }
  res.writeHead(200, {
    "content-type": MIME[extname(abs).toLowerCase()] || "application/octet-stream",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer"
  });
  createReadStream(abs).pipe(res);
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split("/").filter(Boolean);

  if (url.pathname === "/api/health") {
    const zarOk = existsSync(ZAR_ROOT);
    const artifactsOk = existsSync(ARTIFACTS_ROOT);
    return send(res, zarOk ? 200 : 503, {
      ok: zarOk,
      zar_root: ZAR_ROOT,
      zar_root_exists: zarOk,
      artifacts_root: ARTIFACTS_ROOT,
      artifacts_root_exists: artifactsOk,
      model_backends: modelBackends(),
      stalled_threshold_s: STALLED_THRESHOLD_S,
      recent_year_min: RECENT_YEAR_MIN
    });
  }
  if (url.pathname === "/api/model-backends") return send(res, 200, {
    backends: modelBackends(),
    pricing: PROVIDER_PRICING,
    effort_estimates: EFFORT_TOKEN_ESTIMATES
  });

  if (url.pathname === "/api/system") return send(res, 200, systemMetrics());

  if (url.pathname === "/api/workers") return send(res, 200, { workers: refreshWorkers() });

  if (parts[0] === "api" && parts[1] === "workers" && parts[2]) {
    const workerId = decodeURIComponent(parts[2]);
    const worker = refreshWorkers().find((w) => w.worker_id === workerId);
    if (!worker) return send(res, 404, { error: "worker not found" });
    if (parts[3] === "log") {
      const tailLines = Number(url.searchParams.get("tail")) || 400;
      const text = readLogTail(worker.log_path, Math.min(Math.max(1, tailLines), 5000));
      return send(res, 200, text, "text/plain; charset=utf-8");
    }
    if (parts[3] === "state" || parts.length === 3) {
      return send(res, 200, buildWorkerState(worker));
    }
  }

  if (url.pathname === "/api/runs" && req.method === "GET") {
    const allArtifactIds = getAllArtifactRunIds();
    const artifactRuns = listRunDirs().slice(0, 50).map(summarizeRun);
    const workerRuns = refreshWorkers()
      .filter((w) => !w.artifact_run_id || !allArtifactIds.has(w.artifact_run_id))
      .map(summarizeWorker);
    return send(res, 200, { runs: [...workerRuns, ...artifactRuns].slice(0, 60) });
  }

  if (url.pathname === "/api/runs" && req.method === "POST") {
    if (!checkRunRateLimit()) return send(res, 429, { error: `rate limit exceeded (max ${RUN_RATE_LIMIT} new runs per minute)` });
    const body = await readBody(req);
    const errors = validateRunBody(body);
    if (errors.length) return send(res, 400, { error: errors.join("; ") });
    let started;
    try {
      started = startRun(body);
    } catch (err) {
      return send(res, err.status || 500, { error: err.message });
    }
    const { worker, child } = started;
    return send(res, 202, {
      status: "starting",
      pid: child.pid || null,
      worker_id: worker.worker_id,
      log_url: worker.log_url,
      llm_provider: worker.llm_provider,
      critic_provider: worker.critic_provider
    });
  }

  if (parts[0] === "api" && parts[1] === "runs" && parts[2]) {
    const rawId = decodeURIComponent(parts[2]);

    if (parts[3] === "stop" && req.method === "POST") {
      let worker;
      if (rawId.startsWith("worker:")) worker = workerFromPseudoRunId(rawId);
      else worker = workerForRun(rawId);
      if (!worker) return send(res, 404, { error: "no worker tracked for this run" });
      const result = stopWorker(worker);
      const status = result.stopped ? 200 : 409;
      return send(res, status, result);
    }

    if (parts.length === 3 && req.method === "DELETE") {
      if (rawId.startsWith("worker:")) {
        const wid = rawId.slice("worker:".length);
        const worker = refreshWorkers().find((w) => w.worker_id === wid);
        if (!worker) return send(res, 404, { error: "worker not found" });
        if (worker.alive) return send(res, 409, { error: "worker is still alive; stop it first" });
        removeWorker(wid);
        return send(res, 200, { archived: true, worker_id: wid });
      }
      const runDir = getRunDir(rawId);
      if (!runDir) return send(res, 404, { error: "run not found" });
      const state = buildState(runDir);
      const term = ["completed", "completed_with_cautions", "failed", "stalled"].includes(state.run.status);
      if (!term) return send(res, 409, { error: `run is in status '${state.run.status}'; archive only allowed for terminal runs` });
      archiveArtifactRun(runDir);
      return send(res, 200, { archived: true, run_id: rawId });
    }

    if (rawId.startsWith("worker:")) {
      const worker = workerFromPseudoRunId(rawId);
      if (!worker) return send(res, 404, { error: "worker not found" });
      if (parts.length === 3) return send(res, 200, summarizeWorker(worker));
      if (parts[3] === "state") return send(res, 200, buildWorkerState(worker));
      return send(res, 404, { error: "not found" });
    }

    const runDir = getRunDir(rawId);
    if (!runDir) return send(res, 404, { error: "run not found" });
    if (parts.length === 3 && req.method === "GET") return send(res, 200, summarizeRun(runDir));
    if (parts[3] === "state") return send(res, 200, buildState(runDir));
    if (parts[3] === "events") return send(res, 200, { events: readEvents(runDir) });
    if (parts[3] === "stream") return serveSSE(req, res, runDir);
    if (parts[3] === "artifacts" && parts.length === 4) return send(res, 200, { artifacts: deriveArtifacts(runDir) });
    if (parts[3] === "artifacts" && parts.length > 4) return serveArtifact(req, res, runDir, parts.slice(4).join("/"));
    // D2: list files under a specific phase directory
    if (parts[3] === "phases" && parts[4] && parts[5] === "files") {
      const files = listPhaseFiles(runDir, parts[4]);
      if (files === null) return send(res, 404, { error: "phase dir not found" });
      return send(res, 200, { phase: parts[4], files });
    }
  }

  return send(res, 404, { error: "not found" });
}

const server = http.createServer((req, res) => {
  const host = req.headers.host || "";
  if (!isLocalHost(host)) {
    return send(res, 403, { error: "forbidden: non-local Host header rejected" });
  }
  const url = new URL(req.url, `http://${host}`);
  if (url.pathname.startsWith("/api/")) {
    handleApi(req, res, url).catch((err) => {
      const status = err.status || 500;
      send(res, status, { error: err.message || String(err) });
    });
  } else {
    serveStatic(req, res, url.pathname);
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Ai4S workspace: http://127.0.0.1:${PORT}`);
  console.log(`ZAR_ROOT=${ZAR_ROOT} (exists=${existsSync(ZAR_ROOT)})`);
});

function shutdown(signal) {
  console.log(`Received ${signal}, shutting down...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
