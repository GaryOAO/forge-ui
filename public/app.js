const app = document.querySelector("#app");

const PHASE_ORDER = [
  "p1_ideation",
  "p2_litreview",
  "p3_expdesign",
  "p4_execution",
  "audit",
  "p5_writing",
  "p6_review",
  "retrain",
  "p5b_revision"
];

const REFRESH_INTERVAL_MS = 5000;
const FETCH_TIMEOUT_MS = 15000;

const state = {
  runs: [],
  modelBackends: [],
  activeRunId: localStorage.getItem("ai4s.activeRunId") || "",
  runState: null,
  activeTab: "overview",
  sidebarOpen: false,
  newRunOpen: false,
  loading: true,
  error: "",
  lastRefresh: 0,
  busyAction: "",
  // 实时活动 - 由 SSE 事件流维护
  liveActivity: null,         // 当前活动 {phase, verb, sub, ts, kind}
  liveEvents: [],             // 最近 80 条原始事件 (debug + history fallback)
  liveConnected: false,       // SSE 是否连上
  liveLastEventTs: 0,
  // Phase timeline — 按 phase 聚合
  phaseTimeline: new Map(),   // phaseId → {id, name, status, started_at, ended_at, attempts: [...]}
  phaseOrder: [],             // 出现顺序 (含 audit_*)
  expandedPhases: new Set(),  // 用户点 details 展开的 phase id
  livePeek: new Map(),        // phaseId → {kind, text, ts}  Block2/3 填
  spinnerFrame: 0,            // brail dot animation
  // P0-1 cost estimate inputs
  pricing: null,              // {provider: {input_per_mtoken, output_per_mtoken}}
  effortEstimates: null,      // {effort: {in_low, in_high, out_low, out_high}}
  // P2 connection state
  connectionLost: false,      // SSE 失联但已断点过 (区分 fresh load 与中途丢失)
  connectionLostSince: 0,
  pauseDialog: false,         // Pause 确认 dialog (Lemma 风格)
  pendingPauseRunId: "",      // 当前要 pause 的 run id
  // System metrics (sidebar 底部 status bar) - 由 pollSystem() 周期填充
  systemMetrics: null,
  sidebarQuery: "",           // sidebar 搜索关键词
  sidebarShowAll: false,      // 是否显示所有 runs (默认仅 8)
  // Detail drawer (点 tool call / phase files / worker log)
  // mode: 'tool' (call) | 'phase-files' (list phase artifacts) | 'log' (worker stdout)
  detailDrawer: null,
  detailArtifact: null,       // 加载的 artifact text (异步)
  detailArtifactPath: "",     // 当前 artifact 路径
  detailLlmCall: null,
  detailLlmCallLoading: false,
  detailPhaseFiles: null,     // 加载的 files list
  detailLog: null,            // worker log text
};

const api = {
  async _fetch(path, init = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(path, { ...init, cache: "no-store", signal: ctrl.signal });
      if (!res.ok) {
        let payload;
        try { payload = await res.json(); } catch { payload = {}; }
        throw new Error(payload.error || `${res.status} ${res.statusText}`);
      }
      const text = await res.text();
      if (!text) return {};
      try { return JSON.parse(text); } catch { return { raw: text }; }
    } catch (err) {
      if (err.name === "AbortError") throw new Error(`request timed out after ${FETCH_TIMEOUT_MS / 1000}s`);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  },
  get(path) { return this._fetch(path); },
  post(path, body) {
    return this._fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body || {})
    });
  },
  del(path) { return this._fetch(path, { method: "DELETE" }); }
};

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function clampText(value, n = 120) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > n ? `${text.slice(0, n - 1)}…` : text;
}

function fmtDuration(seconds) {
  const s = Math.max(0, Number(seconds || 0));
  if (s < 60) return `${Math.floor(s)}s`;
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  if (m < 60) return `${m}m ${String(r).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, "0")}m`;
}

function fmtMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

const DATE_FMT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false
});
function fmtDate(ts) {
  if (!ts) return "";
  return DATE_FMT.format(new Date(ts * 1000));
}

function statusText(status) {
  return {
    queued: "Queued",
    running: "Running",
    stalled: "No recent events",
    needs_attention: "Needs attention",
    failed: "Failed",
    completed: "Complete",
    completed_with_cautions: "Complete with cautions"
  }[status] || status || "Unknown";
}

function phaseTone(status) {
  if (status === "passed") return "passed";
  if (status === "running") return "running";
  if (status === "stalled") return "blocked";
  if (status === "warning") return "warning";
  if (status === "blocked") return "blocked";
  if (status === "failed") return "failed";
  if (status === "skipped") return "skipped";
  return "pending";
}

function scoreTone(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "";
  if (n >= 4) return "ok";
  if (n >= 3) return "warn";
  return "fail";
}

function humanLabel(value) {
  return String(value || "")
    .replace(/\.jsonl?$/i, "")
    .replace(/\.pdf$/i, "")
    .replace(/litreview/gi, "lit review")
    .replace(/expdesign/gi, "experiment design")
    .replace(/ideation/gi, "ideation")
    .replaceAll("_", " ")
    .replace(/\bp([1-6])\b/gi, "P$1")
    .replace(/\b\w/g, (m) => m.toUpperCase());
}

async function loadRuns() {
  const data = await api.get("/api/runs");
  state.runs = data.runs || [];
  if (!state.activeRunId || !state.runs.some((r) => r.run_id === state.activeRunId)) {
    state.activeRunId = state.runs[0]?.run_id || "";
  }
  if (state.activeRunId) localStorage.setItem("ai4s.activeRunId", state.activeRunId);
  else localStorage.removeItem("ai4s.activeRunId");
}

async function loadModelBackends() {
  const data = await api.get("/api/model-backends");
  state.modelBackends = data.backends || [];
  state.pricing = data.pricing || null;
  state.effortEstimates = data.effort_estimates || null;
}

async function loadSystemMetrics() {
  try {
    state.systemMetrics = await api.get("/api/system");
    // 更新 status bar inline (不触发整页 render)
    const bar = document.querySelector("[data-system-status]");
    if (bar) bar.innerHTML = renderStatusBarInner(state.systemMetrics);
  } catch {
    state.systemMetrics = null;
  }
}

let _sysPollTimer = null;
function startSystemPoll() {
  if (_sysPollTimer) return;
  loadSystemMetrics();
  // 5s 一次, 不太密集
  _sysPollTimer = setInterval(loadSystemMetrics, 5000);
}

function estimateRunCostRange(provider, effort) {
  if (!state.pricing || !state.effortEstimates) return null;
  const est = state.effortEstimates[effort] || state.effortEstimates.balanced;
  if (!est) return null;
  const key = String(provider || "ark").toLowerCase();
  const price = state.pricing[key] || state.pricing.ark;
  if (!price) return null;
  const low = (est.in_low * price.input_per_mtoken + est.out_low * price.output_per_mtoken) / 1e6;
  const high = (est.in_high * price.input_per_mtoken + est.out_high * price.output_per_mtoken) / 1e6;
  return { low, high };
}

function fmtUsdRange(range) {
  if (!range) return "—";
  const fmt = (n) => n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(3)}`;
  return `${fmt(range.low)}–${fmt(range.high)}`;
}

async function loadActiveState() {
  if (!state.activeRunId) {
    state.runState = null;
    return;
  }
  state.runState = await api.get(`/api/runs/${encodeURIComponent(state.activeRunId)}/state`);
}

// ============================================================
// SSE 实时事件流 — 替代 5s 轮询.
// 与 server `/api/runs/:id/stream` 配对.
// 失败时自动回退到 polling.
// ============================================================

let sse = null;            // EventSource 实例
let ssePolling = null;     // fallback polling timer id
let sseReconnectTimer = null;
let sseReconnectDelay = 1000;

function disconnectSSE() {
  if (sse) {
    try { sse.close(); } catch {}
    sse = null;
  }
  if (sseReconnectTimer) {
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  state.liveConnected = false;
}

function startFallbackPolling() {
  if (ssePolling) return;
  ssePolling = setInterval(() => {
    if (document.visibilityState === "visible") refresh({ soft: true });
  }, REFRESH_INTERVAL_MS);
}

function stopFallbackPolling() {
  if (ssePolling) {
    clearInterval(ssePolling);
    ssePolling = null;
  }
}

const ACTIVITY_BUFFER_MAX = 200;
// Events 不在 user-facing 上叙述 (audit / 噪音)
const SILENT_EVENTS = new Set(["prompt_loaded"]);
// Events 既不算 narrative 也不更新 hero (用于 stream peek 数据通道)
const PEEK_EVENTS = new Set(["live_peek"]);

function _phaseEnsure(phase) {
  let p = state.phaseTimeline.get(phase);
  if (!p) {
    p = {
      id: phase,
      name: humanPhaseLabel(phase),
      status: "pending",
      kind: phase.startsWith("audit_") ? "audit" : "phase",
      started_at: null,
      ended_at: null,
      attempts: [],
      events: [],
      tokens_in: 0,
      tokens_out: 0,
      last_reason: "",
    };
    state.phaseTimeline.set(phase, p);
    if (!state.phaseOrder.includes(phase)) state.phaseOrder.push(phase);
  }
  return p;
}

function _phaseCurrentAttempt(p) {
  if (!p.attempts.length) return null;
  return p.attempts[p.attempts.length - 1];
}

function pushLiveEvent(ev) {
  state.liveEvents.push(ev);
  if (state.liveEvents.length > ACTIVITY_BUFFER_MAX) {
    state.liveEvents.splice(0, state.liveEvents.length - ACTIVITY_BUFFER_MAX);
  }
  state.liveLastEventTs = Number(ev.ts || Date.now() / 1000);

  // live_peek 单独走 livePeek 通道
  if (ev.event === "live_peek") {
    state.livePeek.set(ev.phase || "_", {
      kind: ev.kind || "thinking",
      text: ev.text || "",
      ts: Number(ev.ts || Date.now() / 1000),
    });
    return;
  }
  if (SILENT_EVENTS.has(ev.event)) return;

  const phase = ev.phase || "";
  if (!phase) return;
  const p = _phaseEnsure(phase);
  p.events.push(ev);

  switch (ev.event) {
    case "attempt_start": {
      p.status = "running";
      if (!p.started_at) p.started_at = Number(ev.ts) || null;
      p.attempts.push({
        n: ev.attempt || (p.attempts.length + 1),
        started_at: Number(ev.ts) || Date.now() / 1000,
        ended_at: null,
        ok: null,
        reason: "",
        tokens_in: 0,
        tokens_out: 0,
        // 当前 sub-action（来自 step / tool_start / llm_stream_start / research_query_start）
        action_verb: "starting",
        action_sub: "",
        action_kind: "starting",
      });
      // 折叠之前完成的 phases，展开当前
      state.expandedPhases.add(phase);
      break;
    }
    case "step": {
      const a = _phaseCurrentAttempt(p);
      if (a) {
        a.action_verb = ev.label || "working";
        a.action_kind = "step";
      }
      break;
    }
    case "research_query_start": {
      const a = _phaseCurrentAttempt(p);
      if (a) {
        a.action_verb = `searching ${ev.source || ""}`.trim();
        a.action_sub = ev.query || "";
        a.action_kind = "search";
      }
      break;
    }
    case "research_source_result": {
      const a = _phaseCurrentAttempt(p);
      if (a) {
        a.action_verb = `${ev.source} · ${ev.returned} found`;
        a.action_sub = `total ${ev.total_candidates || 0} candidates`;
        a.action_kind = "search_result";
      }
      break;
    }
    case "tool_start": {
      const a = _phaseCurrentAttempt(p);
      if (a) {
        a.action_verb = `${ev.tool || "tool"} starting`;
        a.action_kind = "tool";
      }
      break;
    }
    case "tool_end": {
      const a = _phaseCurrentAttempt(p);
      if (a) {
        const ok = ev.returncode === 0;
        a.action_verb = `${ev.tool} ${ok ? "done" : "failed"}`;
        a.action_sub = `rc=${ev.returncode} · ${(ev.duration_s || 0).toFixed?.(1) || ev.duration_s}s`;
        a.action_kind = ok ? "tool_done" : "tool_fail";
      }
      break;
    }
    case "llm_stream_start": {
      const a = _phaseCurrentAttempt(p);
      if (a) {
        a.action_verb = "thinking";
        a.action_sub = ev.model || "";
        a.action_kind = "llm";
        a.llm_start_ts = Number(ev.ts) || Date.now() / 1000;
      }
      break;
    }
    case "llm_stream_end": {
      const a = _phaseCurrentAttempt(p);
      if (a) {
        a.tokens_in += Number(ev.tokens_in || 0);
        a.tokens_out += Number(ev.tokens_out || 0);
        a.action_verb = "thinking complete";
        const tok = (ev.tokens_in || 0) + (ev.tokens_out || 0);
        a.action_sub = `${tok.toLocaleString()} tokens · ${(ev.duration_s || 0).toFixed?.(1) || ev.duration_s}s`;
        a.action_kind = "llm_done";
        // 清掉该 phase 的 thinking peek (LLM 已结束)
        if (state.livePeek.has(phase)) {
          const peek = state.livePeek.get(phase);
          if (peek.kind === "thinking") state.livePeek.delete(phase);
        }
      }
      break;
    }
    case "attempt_end": {
      const a = _phaseCurrentAttempt(p);
      if (a) {
        a.ended_at = Number(ev.ts) || Date.now() / 1000;
        a.ok = !!ev.ok;
        a.reason = ev.reason || "";
        const m = ev.metrics || {};
        a.tokens_in += Number(m.tokens_in || 0);
        a.tokens_out += Number(m.tokens_out || 0);
        p.tokens_in += Number(m.tokens_in || 0);
        p.tokens_out += Number(m.tokens_out || 0);
      }
      if (ev.ok) {
        p.status = "passed";
        p.ended_at = Number(ev.ts) || Date.now() / 1000;
        // 完成后折叠
        state.expandedPhases.delete(phase);
        // 清 peek
        state.livePeek.delete(phase);
      } else if (a && p.attempts.length >= 1) {
        // 失败 — 让 phase 仍 running 等下一个 attempt; 但如果是异常 (kind=exception) 仍可能继续
        p.last_reason = ev.reason || "";
        // 不立刻标 failed; 等 GateFailed 或 last attempt
      }
      break;
    }
    case "exception": {
      const a = _phaseCurrentAttempt(p);
      if (a) a.action_kind = "exception";
      p.last_reason = ev.reason || "";
      break;
    }
    case "ux_warning": {
      const a = _phaseCurrentAttempt(p);
      if (a) {
        a.warnings = (a.warnings || []).concat([ev.message || ""]);
      }
      break;
    }
    case "budget_exceeded": {
      // 全局事件 — 放到 _meta 上
      state.budgetExceeded = { kind: ev.kind, used: ev.used, cap: ev.cap, ts: ev.ts };
      break;
    }
  }

  // 更新 hero liveActivity (最新 phase 的当前 action)
  const a = _phaseCurrentAttempt(p);
  if (a) {
    state.liveActivity = {
      phase, phase_name: p.name,
      verb: a.action_verb,
      sub: a.action_sub,
      kind: a.action_kind || "step",
      attempt: a.n,
      started_at: a.started_at,
      ts: Number(ev.ts) || Date.now() / 1000,
    };
  }
}

function humanPhaseLabel(phase) {
  if (!phase) return "Pipeline";
  // 产品化阶段名 —— 不带 P1/P2… 代号
  const map = {
    p1_ideation: "Ideation",
    p2_litreview: "Literature",
    p3_expdesign: "Design",
    p4_execution: "Execute",
    audit: "Audit",
    p5_writing: "Writing",
    p6_review: "Review",
    retrain: "Retrain",
    p5b_revision: "Revision",
  };
  if (map[phase]) return map[phase];
  if (phase.startsWith("audit_")) return `Audit · ${humanLabel(phase.slice(6))}`;
  return humanLabel(phase);
}

function connectSSE(runId) {
  disconnectSSE();
  if (!runId || runId.startsWith("worker:")) {
    // worker pseudo-run 还没 artifact, SSE 无意义, 走 polling
    startFallbackPolling();
    return;
  }
  if (typeof EventSource === "undefined") {
    startFallbackPolling();
    return;
  }
  const url = `/api/runs/${encodeURIComponent(runId)}/stream`;
  let es;
  try {
    es = new EventSource(url);
  } catch (err) {
    startFallbackPolling();
    return;
  }
  sse = es;

  es.addEventListener("snapshot", (msg) => {
    try {
      state.runState = JSON.parse(msg.data);
      // 用历史 events 重建 phaseTimeline (snapshot.activity 已含最近 50 个)
      state.phaseTimeline = new Map();
      state.phaseOrder = [];
      state.liveEvents = [];
      state.liveActivity = null;
      const history = (state.runState.activity || []).map((a) => a.raw || a).filter(Boolean);
      for (const ev of history) {
        if (ev && ev.event) pushLiveEvent(ev);
      }
      state.error = "";
      state.loading = false;
      state.liveConnected = true;
      state.connectionLost = false;  // 连上 = clear banner
      state.connectionLostSince = 0;
      sseReconnectDelay = 1000;
      render({ force: true, soft: true });
    } catch (err) {
      state.error = `snapshot parse: ${err.message}`;
    }
  });

  es.addEventListener("events", (msg) => {
    try {
      const events = JSON.parse(msg.data);
      for (const ev of events) pushLiveEvent(ev);
      render({ soft: true });
    } catch {}
  });

  es.addEventListener("state", (msg) => {
    try {
      const next = JSON.parse(msg.data);
      state.runState = next;
      render({ soft: true });
    } catch {}
  });

  es.addEventListener("live_peek", (msg) => {
    try {
      const d = JSON.parse(msg.data);
      if (!d.text || !d.text.trim()) {
        // 空文本 = peek 结束, 清掉
        if (state.livePeek.has(d.phase)) {
          state.livePeek.delete(d.phase);
          render({ soft: true });
        }
        return;
      }
      state.livePeek.set(d.phase, {
        kind: d.kind || "thinking",
        text: d.text,
        ts: Number(d.ts || Date.now() / 1000),
      });
      render({ soft: true });
    } catch {}
  });

  es.addEventListener("error", () => {
    state.liveConnected = false;
    // 第一次进入 error 状态时显示 banner (snapshot 接收后曾连上才算"丢失")
    if (!state.connectionLost && state.connectionLostSince === 0) {
      state.connectionLost = true;
      state.connectionLostSince = Date.now() / 1000;
    }
    // EventSource 自动重连, 但我们也准备 fallback 防卡住
    if (es.readyState === EventSource.CLOSED) {
      sse = null;
      sseReconnectTimer = setTimeout(() => connectSSE(runId), sseReconnectDelay);
      sseReconnectDelay = Math.min(sseReconnectDelay * 2, 30_000);
    }
    render({ soft: true });
  });

  // SSE 开始后用 polling 仅做 runs list 周期刷新 (sidebar 用)
  if (!ssePolling) {
    ssePolling = setInterval(() => {
      if (document.visibilityState === "visible") {
        loadRuns().then(() => render({ soft: true })).catch(() => {});
      }
    }, 15_000);
  }
}

let inflightRefresh = null;
async function refresh({ soft = false, switchedRun = false } = {}) {
  if (inflightRefresh) return inflightRefresh;
  const job = (async () => {
    try {
      if (!soft) state.loading = true;
      state.error = "";
      await Promise.all([loadRuns(), loadModelBackends()]);
      // 当通过 SSE 接管时,initial state 从 snapshot 来,不用再 fetch /state
      if (!state.liveConnected || switchedRun || !state.runState) {
        await loadActiveState();
      }
      state.lastRefresh = Date.now();
    } catch (err) {
      state.error = err.message || String(err);
    } finally {
      state.loading = false;
      render({ preserveScroll: soft, soft });
      // 重接 SSE
      if (state.activeRunId && !state.activeRunId.startsWith("worker:")) {
        connectSSE(state.activeRunId);
      }
    }
  })();
  inflightRefresh = job;
  try { await job; } finally { inflightRefresh = null; }
}

let lastRenderSig = "";
function renderSignature() {
  const r = state.runState;
  const runs = (state.runs || []).map((x) => `${x.run_id}:${x.status}`).join("|");
  return [
    state.activeRunId,
    state.activeTab,
    state.sidebarOpen,
    state.newRunOpen,
    state.error,
    state.loading,
    state.busyAction,
    state.liveConnected,
    state.liveActivity?.ts || 0,
    state.liveActivity?.verb || state.liveActivity?.label || "",
    state.liveActivity?.sub || "",
    state.liveLastEventTs,
    // peek text 影响 hero 显示
    [...state.livePeek.entries()].map(([k, v]) => `${k}:${v.text.length}:${v.ts|0}`).join("|"),
    // expanded phases
    [...state.expandedPhases].sort().join(","),
    runs,
    r?.run?.status,
    r?.run?.last_event_at,
    r?.controls?.can_stop,
    r?.controls?.can_archive,
    r?.intervention?.title,
    (r?.pipeline || []).map((p) => `${p.id}:${p.status}:${p.current_step || ""}`).join(",")
  ].join("|");
}

// morphdom 在 init() 时动态 import (避免顶部 await import 的 module 解析顺序问题)
let _morphdom = null;
async function _loadMorphdom() {
  if (_morphdom) return _morphdom;
  try {
    const mod = await import("./vendor/morphdom.mjs");
    _morphdom = mod.default || mod;
  } catch (err) {
    console.warn("morphdom load failed, falling back to innerHTML replace:", err);
    _morphdom = false;  // sentinel: tried & failed
  }
  return _morphdom;
}
// kick off the load immediately (non-blocking)
_loadMorphdom();

function render({ preserveScroll = false, soft = false, force = false } = {}) {
  const sig = renderSignature();
  if (soft && !force && sig === lastRenderSig) return;
  lastRenderSig = sig;
  const scrollY = window.scrollY;
  const newHTML = `
    <div id="app">
      <button class="mobile-open" data-action="toggle-sidebar" aria-label="Toggle run list">Runs</button>
      <div class="app-shell app">
        ${renderSidebar()}
        <main class="main">
          ${state.loading && !state.runState ? renderLoading() : state.runState ? renderRun() : renderEmpty()}
        </main>
      </div>
      ${state.newRunOpen ? renderNewRunSheet() : ""}
      ${state.pauseDialog ? renderPauseDialog() : ""}
      ${state.detailDrawer ? renderDetailDrawer() : ""}
      ${state.connectionLost ? renderConnectionLostBanner() : ""}
    </div>
  `;
  // 优先 morphdom diff (无闪烁); 不可用时 fallback 到 innerHTML
  if (_morphdom && typeof _morphdom === "function") {
    try {
      const tmp = document.createElement("template");
      tmp.innerHTML = newHTML.trim();
      const next = tmp.content.firstElementChild;
      _morphdom(app, next, {
        childrenOnly: false,
        onBeforeElUpdated(fromEl, toEl) {
          if (fromEl.isEqualNode(toEl)) return false;  // skip identical subtrees
          // 保留焦点 input/textarea/select 的用户输入状态
          if (document.activeElement === fromEl) {
            if (fromEl.tagName === "INPUT" || fromEl.tagName === "TEXTAREA" || fromEl.tagName === "SELECT") {
              return false;
            }
          }
          // 标 data-frozen 的元素不更新 (调试 / 用户固定查看)
          if (fromEl.dataset?.frozen === "1") return false;
          return true;
        },
        onBeforeNodeDiscarded(node) {
          // 允许丢 — 但 details[open] 状态由 toEl 决定
          return true;
        },
      });
    } catch (err) {
      console.warn("morphdom render failed, fallback:", err);
      app.innerHTML = newHTML.replace(/^\s*<div id="app">|<\/div>\s*$/g, "");
    }
  } else {
    // morphdom 还没 load 完, 或 load 失败 — 用 innerHTML 替换
    app.innerHTML = newHTML.replace(/^\s*<div id="app">|<\/div>\s*$/g, "");
  }
  bindEvents();
  if (preserveScroll) {
    requestAnimationFrame(() => window.scrollTo({ top: scrollY, left: 0, behavior: "instant" }));
  }
}

function renderSidebar() {
  return `
    <aside class="sidebar ${state.sidebarOpen ? "open" : ""}" aria-label="Run list">
      <div class="brand">
        <div class="mark">F</div>
        <div>
          <div class="brand-name">Forge</div>
          <div class="tiny">Autonomous research</div>
        </div>
      </div>
      <div class="side-controls">
        <button class="primary" data-action="open-new-run">New run</button>
      </div>
      ${renderRunList()}
      ${renderStatusBar()}
    </aside>
  `;
}

function renderRunList() {
  const q = (state.sidebarQuery || "").trim().toLowerCase();
  const all = state.runs || [];
  const filtered = q ? all.filter((r) => (r.topic || r.topic_short || r.run_id || "").toLowerCase().includes(q)) : all;
  const VISIBLE_DEFAULT = 8;
  const showAll = state.sidebarShowAll || q;
  const visible = showAll ? filtered : filtered.slice(0, VISIBLE_DEFAULT);
  const remaining = filtered.length - visible.length;
  return `
    <div class="side-list">
      <div class="side-list-head">
        <span class="side-title">Runs <span class="side-count tiny">${filtered.length}${q && filtered.length !== all.length ? `/${all.length}` : ""}</span></span>
      </div>
      <input class="side-search" type="search" placeholder="Filter runs..." value="${escapeHtml(state.sidebarQuery)}" data-sidebar-search aria-label="Search runs" />
      <div class="side-rows">
        ${visible.length
          ? visible.map(renderRunRow).join("")
          : `<div class="empty side-empty tiny">${q ? "No matching runs." : "No runs found."}</div>`}
      </div>
      ${remaining > 0 ? `<button class="side-show-more tiny" data-action="sidebar-show-all">Show ${remaining} more</button>` : ""}
      ${state.sidebarShowAll && filtered.length > VISIBLE_DEFAULT ? `<button class="side-show-more tiny" data-action="sidebar-show-less">Collapse</button>` : ""}
    </div>
  `;
}

function renderStatusBar() {
  return `
    <div class="status-bar" data-system-status>
      ${renderStatusBarInner(state.systemMetrics)}
    </div>
  `;
}

function _statusBarBar(label, pct, valueText) {
  const tone = pct >= 85 ? "critical" : pct >= 65 ? "warn" : "ok";
  const value = valueText ?? `${pct}%`;
  return `
    <div class="sb-row sb-${tone}">
      <span class="sb-label">${escapeHtml(label)}</span>
      <span class="sb-bar"><span class="sb-fill" style="width:${Math.min(100, Math.max(0, pct))}%"></span></span>
      <span class="sb-val mono">${escapeHtml(value)}</span>
    </div>
  `;
}

function fmtUptime(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) {
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return m ? `${h}h${m}m` : `${h}h`;
  }
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  return h ? `${d}d${h}h` : `${d}d`;
}

function renderStatusBarInner(m) {
  if (!m) {
    return `<div class="sb-head"><span class="sb-dot offline"></span> connecting…</div>`;
  }
  const head = `
    <div class="sb-head">
      <span class="sb-dot online"></span>
      <span class="sb-port mono">:${m.server.port}</span>
      <span class="sb-uptime tiny mono">${escapeHtml(fmtUptime(m.server.uptime_s))}</span>
      <span class="sb-runs tiny">${m.runs.alive}/${m.runs.tracked} runs</span>
    </div>
  `;
  const cpu = _statusBarBar("CPU", m.cpu.usage_pct, `${m.cpu.usage_pct}% · ${m.cpu.cores}c`);
  const mem = _statusBarBar("MEM", m.memory.used_pct, `${(m.memory.used_mb / 1024).toFixed(1)}/${(m.memory.total_mb / 1024).toFixed(0)}G`);
  let gpu = "";
  if (Array.isArray(m.gpu) && m.gpu.length) {
    const g0 = m.gpu[0];
    const memPct = g0.mem_total_mb ? Math.round((g0.mem_used_mb / g0.mem_total_mb) * 100) : 0;
    gpu = _statusBarBar(
      "GPU",
      Math.max(g0.util_pct, memPct),
      `${g0.util_pct}% · ${(g0.mem_used_mb / 1024).toFixed(1)}/${(g0.mem_total_mb / 1024).toFixed(0)}G`
    );
  }
  return head + cpu + mem + gpu;
}

function renderRunRow(run) {
  const active = run.run_id === state.activeRunId ? "active" : "";
  const progress = run.phase_progress ? `${run.phase_progress.done}/${run.phase_progress.total}` : "";
  const title = run.topic_short || run.topic || run.run_id;
  const fullTopic = run.topic && run.topic !== title ? run.topic : "";
  return `
    <button class="run-row ${active}" data-run-id="${escapeHtml(run.run_id)}" aria-current="${active ? "page" : "false"}" title="${escapeHtml(fullTopic)}">
      <span class="dot ${escapeHtml(run.status)}"></span>
      <span>
        <span class="run-title">${escapeHtml(title)}</span>
        <span class="run-meta">${escapeHtml(statusText(run.status))} · ${escapeHtml(progress)} · ${escapeHtml(fmtDate(run.created_at))}</span>
      </span>
    </button>
  `;
}

function renderLoading() {
  return `
    <section class="hero">
      <div class="topline">Loading workspace</div>
      <h1 class="topic">Reading research artifacts.</h1>
      <div class="skeleton wide"></div>
      <div class="skeleton"></div>
    </section>
  `;
}

function renderEmpty() {
  return `
    <section class="hero">
      <div class="topline">Forge</div>
      <h1 class="topic">No runs yet.</h1>
      <p class="body-copy max-text">Start a new run or point <code>ZAR_ROOT</code> at a workspace with existing artifacts. The interface will stay quiet until there is evidence to show.</p>
      <div class="summary-row">
        <button class="primary inline" data-action="open-new-run">Start a run</button>
        <button class="ghost" data-action="refresh">Refresh</button>
      </div>
      ${state.error ? `<div class="banner failure"><div class="banner-title">Connection issue</div><div class="banner-body">${escapeHtml(state.error)}</div></div>` : ""}
    </section>
  `;
}

function renderInlineError(message) {
  return `
    <div class="banner inline-error">
      <div class="banner-title">Background refresh failed</div>
      <div class="banner-body">${escapeHtml(message)}</div>
      <div class="banner-actions">
        <button class="ghost mini" data-action="refresh">Retry</button>
      </div>
    </div>
  `;
}

function renderRun() {
  const s = state.runState;
  const run = s.run;
  const cautionCount = (s.risks || []).filter((r) => r.severity !== "info").length;
  // Activity tab 是默认; Overview 移除 (替换为 chat-timeline 作为 Activity)
  const tabs = [
    ["activity", "Activity"],
    ["literature", "Literature"],
    ["evidence", "Evidence"],
    ["review", "Review"],
    ["artifacts", "Artifacts"]
  ];
  if (state.activeTab === "overview") state.activeTab = "activity";
  // 一行 status pill: 状态 + 关键数字
  const ongoing = run.status === "running" || run.status === "queued";
  const elapsed = run.elapsed_s ? fmtDuration(run.elapsed_s) : "—";
  const totalTokens = Number(run.token_usage?.input || 0) + Number(run.token_usage?.output || 0);
  const phasesPassed = (s.pipeline || []).filter(p => ["passed", "warning"].includes(p.status)).length;
  const phasesTotal = (s.pipeline || []).length;
  const statusPill = `<span class="status-pill status-${escapeHtml(phaseTone(run.status))}">${escapeHtml(statusText(run.status))}</span>`;
  return `
    <section class="hero hero-compact">
      ${state.error ? renderInlineError(state.error) : ""}
      <div class="hero-row-top">
        <div class="hero-tags mono">
          <span>${escapeHtml(run.domain)}</span><span class="sep">·</span>
          <span>${escapeHtml(run.venue)}</span><span class="sep">·</span>
          <span>${escapeHtml(run.effort)}</span>
          ${cautionCount ? `<span class="sep">·</span><span class="warn-chip">⚠ ${cautionCount} caution${cautionCount > 1 ? "s" : ""}</span>` : ""}
        </div>
        ${renderRunControls(s)}
      </div>
      <h1 class="topic">${escapeHtml(run.topic)}</h1>
      <div class="hero-stats">
        ${statusPill}
        ${renderRevisionPill(s.revision)}
        <span class="hero-stat"><span class="hero-stat-num mono">${escapeHtml(elapsed)}</span> elapsed</span>
        <span class="hero-stat"><span class="hero-stat-num mono">${totalTokens.toLocaleString()}</span> tokens</span>
        <span class="hero-stat"><span class="hero-stat-num mono">${phasesPassed}/${phasesTotal}</span> phases</span>
        ${run.estimated_cost_usd != null ? `<span class="hero-stat"><span class="hero-stat-num mono">${fmtMoney(run.estimated_cost_usd)}</span> spent</span>` : ""}
      </div>
    </section>
    ${s.intervention ? renderInterventionBanner(s.intervention) : ""}
    <div class="tabs" role="tablist">${tabs.map(([id, label]) => `<button class="tab ${state.activeTab === id ? "active" : ""}" role="tab" aria-selected="${state.activeTab === id ? "true" : "false"}" data-tab="${id}">${label}</button>`).join("")}</div>
    ${renderActiveTab()}
  `;
}

// Phase 开始时的 agent narrative (chat bubble) — 来自 Lemma 风格的"我接下来要做什么 + 为什么"
const PHASE_NARRATIVES = {
  p1_ideation: "I'll start by interpreting your topic and drafting a falsifiable research idea — with hypothesis, predictions, and a minimal decisive experiment.",
  p2_litreview: "Now searching arXiv and Semantic Scholar for the closest prior work, so we don't repeat what's already been done and the proposal stays grounded.",
  p3_expdesign: "Designing the experiment: choosing datasets, baselines, metrics, and seeds so the result is decisive within the compute budget.",
  p4_execution: "Generating the code and running the experiment in a sandbox. I'll iterate on failures (OOM, missing deps, wrong API) until it produces clean metrics.",
  p5_writing: "Drafting the paper (LaTeX): title, abstract, method, results, discussion. Pulling citations from the literature review.",
  p6_review: "Self-review pass: checking claims against evidence, citation integrity, and whether the kill argument holds. If something doesn't hold, I'll flag it.",
  audit: "Running the audit chain: domain plausibility, claim-evidence alignment, paper-claim audit, citations, kill argument. Any FAIL here halts release.",
  retrain: "Some problems live in the experiment, not the prose — the proposed mechanism never fired, or it doesn't beat the baseline. Softening the wording would be dishonest, so I'm modifying the experiment code and re-training on fresh numbers, then re-auditing. Bounded by a retrain budget.",
  p5b_revision: "Reading the audit verdicts and reviewer feedback, then patching the paper: narrowing scope where over-claimed, correcting numbers to match evidence, adding §Limitations for unresolved attacks. When the budget is exhausted I stop chasing perfection and honestly document the residual flaws — no paper is ever flawless.",
};

function renderChatTimeline(s) {
  const byId = Object.fromEntries((s.pipeline || []).map(p => [p.id, p]));
  const order = [...PHASE_ORDER];
  for (const k of state.phaseOrder) if (!order.includes(k)) order.push(k);

  // 用户 topic message bubble
  const topic = s.run?.topic || "";
  const userMsg = topic ? `
    <div class="chat-msg chat-msg-user">
      <div class="chat-msg-body">${escapeHtml(topic)}</div>
      <div class="chat-msg-ts mono tiny">${escapeHtml(fmtDate(s.run?.created_at || 0))}</div>
    </div>
  ` : "";

  // 每个 phase 一个 group: narrative + attempts
  const groups = order.map(id => {
    if (id.startsWith("audit_")) return ""; // child audit 卷到 audit 主项
    const p = byId[id];
    const tl = state.phaseTimeline.get(id);
    if (!p && !tl) return "";
    const status = p?.status || tl?.status || "pending";
    if (status === "pending") return ""; // 未开始 phase 不显示在 timeline
    if (status === "skipped" && id === "p5b_revision") return ""; // 没触发 revision 时不显示
    return renderChatPhaseGroup(id, p, tl);
  }).filter(Boolean).join("");

  return `
    <section class="chat-timeline" role="region" aria-label="Run timeline">
      ${userMsg}
      ${groups}
    </section>
  `;
}

function renderChatPhaseGroup(id, pipelineEntry, tl) {
  const status = pipelineEntry?.status || tl?.status || "pending";
  const name = humanPhaseLabel(id);
  const isRunning = status === "running";
  const isFailed = status === "failed" || status === "blocked";
  const tone = phaseTone(status);
  const a = tl?.attempts?.[tl.attempts.length - 1];
  const attemptCount = tl?.attempts?.length || pipelineEntry?.attempts || 0;
  const tokens = (tl?.tokens_in || 0) + (tl?.tokens_out || 0);
  const phaseStarted = tl?.started_at || a?.started_at;
  const phaseEnded = tl?.ended_at;
  const narrative = PHASE_NARRATIVES[id] || "";

  // 默认展开规则: 运行中 / 失败 / 用户显式展开 → 展开; 其余 collapse
  // 用户显式 collapse running phase 也尊重
  const userToggled = state.expandedPhases.has(`!${id}`); // "!id" = 用户显式 collapse
  const expanded = userToggled ? state.expandedPhases.has(id) : (isRunning || isFailed || state.expandedPhases.has(id));

  // Phase status icon (左侧)
  let icon;
  if (isRunning) icon = `<span class="chat-phase-icon spin mono">${_spinner()}</span>`;
  else if (status === "passed") icon = `<span class="chat-phase-icon ok">✓</span>`;
  else if (status === "warning") icon = `<span class="chat-phase-icon warn">⚠</span>`;
  else if (isFailed) icon = `<span class="chat-phase-icon fail">✗</span>`;
  else icon = `<span class="chat-phase-icon pending">○</span>`;

  // 单行 right-side metadata: duration · tokens
  const parts = [];
  if (isRunning && phaseStarted) {
    parts.push(`<span class="chat-phase-meta mono" data-running-since="${phaseStarted}" data-running-verb="Running">Running for ${fmtDuration(Math.max(0, Date.now() / 1000 - phaseStarted))}</span>`);
  } else if (phaseStarted && phaseEnded) {
    parts.push(`<span class="chat-phase-meta mono">${fmtDuration(phaseEnded - phaseStarted)}</span>`);
  } else if (isFailed) {
    parts.push(`<span class="chat-phase-meta mono fail">halted</span>`);
  }
  if (tokens > 0) parts.push(`<span class="chat-phase-meta mono">${tokens.toLocaleString()} tok</span>`);
  if (attemptCount > 1) parts.push(`<span class="chat-phase-meta mono">${attemptCount}× attempts</span>`);

  // Body 仅展开时渲染: narrative + audit children + tool stream
  let body = "";
  if (expanded) {
    const narrativeBubble = narrative ? `<div class="chat-narrative">${escapeHtml(narrative)}</div>` : "";
    let auditChildren = "";
    if (id === "audit" && pipelineEntry?.audits) {
      auditChildren = `<div class="chat-audit-children">` + pipelineEntry.audits.map(row => {
        const s = row.status === "available" ? "passed" : row.status; // available 视为 passed
        const icon = s === "passed" ? "✓" : s === "failed" ? "✗" : s === "warning" ? "⚠" : "○";
        return `
          <div class="audit-row-mini status-${escapeHtml(s)}">
            <span class="audit-row-icon">${icon}</span>
            <span class="audit-row-name">${escapeHtml(humanLabel(row.label))}</span>
            ${row.summary ? `<span class="audit-row-summary tiny">${escapeHtml(clampText(row.summary, 80))}</span>` : ""}
          </div>
        `;
      }).join("") + `</div>`;
    }
    // Audit phase 不显示 tool stream (用 children 代替); 其他显示 tool stream
    const toolStream = (id !== "audit" && tl) ? renderToolCallStream(id, tl) : "";
    body = `<div class="chat-phase-body">${narrativeBubble}${auditChildren}${toolStream}</div>`;
  }

  const ariaExpanded = expanded ? "true" : "false";
  // 只有跑过且有 artifacts 的 phase 显示 "files" 按钮 (passed / warning / failed)
  const showFilesBtn = !isRunning && status !== "pending" && !id.startsWith("audit_");
  return `
    <div class="chat-phase chat-phase-${tone} ${isRunning ? "chat-phase-running" : ""}" data-phase-id="${escapeHtml(id)}">
      <button type="button" class="chat-phase-head ${expanded ? "expanded" : "collapsed"}" data-action="toggle-phase" data-phase-id="${escapeHtml(id)}" aria-expanded="${ariaExpanded}">
        ${icon}
        <span class="chat-phase-name">${escapeHtml(name)}</span>
        <span class="chat-phase-meta-group">${parts.join('<span class="sep">·</span>')}</span>
        ${showFilesBtn ? `<span class="chat-phase-files-btn" data-action="open-phase-files" data-phase-id="${escapeHtml(id)}" title="View files in this phase directory">📂 files</span>` : ""}
        <span class="chat-phase-chevron" aria-hidden="true">${expanded ? "▾" : "▸"}</span>
      </button>
      ${body}
    </div>
  `;
}

// Tool call 卡片: icon + tool 名 + 参数 summary
const TOOL_ICONS = {
  // 内置 ZAR phases events
  research_query: "🔎",
  research_source: "📚",
  arxiv: "📄",
  semantic_scholar: "📄",
  semanticscholar: "📄",
  llm: "🧠",
  llm_stream: "🧠",
  tool: "⚙",
  exec: "▶",
  python: "🐍",
  bash: "⌨",
  view: "📄",
  glob: "🔍",
  edit: "✎",
  write: "✎",
  scrape: "🌐",
  scraper: "🌐",
  summarize: "📝",
};

function _toolIcon(kind, label = "") {
  const k = String(kind || "").toLowerCase();
  if (TOOL_ICONS[k]) return TOOL_ICONS[k];
  const l = String(label).toLowerCase();
  for (const key of Object.keys(TOOL_ICONS)) {
    if (l.includes(key)) return TOOL_ICONS[key];
  }
  return "•";
}

function renderToolCallStream(phaseId, tl) {
  // 每个 attempt 一个组, 内含一串 tool call cards
  if (!tl?.attempts?.length) return `<div class="tool-empty tiny">no attempts yet</div>`;
  const peek = state.livePeek.get(phaseId);
  const allAttempts = tl.attempts;
  // 策略:
  //   - 失败 attempt 全显示 (用户要看 why failed)
  //   - 运行中 attempt 显示
  //   - 成功 attempt: 只显示最后一个
  const lastIdx = allAttempts.length - 1;
  const visibleAttempts = allAttempts.filter((att, i) => {
    if (att.ok === false) return true;
    if (att.ended_at == null) return true;
    if (i === lastIdx) return true;
    return false;
  });
  const hiddenCount = allAttempts.length - visibleAttempts.length;
  const hiddenSummary = hiddenCount > 0 ? `
    <div class="attempt-collapsed tiny mono">✓ ${hiddenCount} earlier passed attempt${hiddenCount > 1 ? "s" : ""} collapsed</div>
  ` : "";
  return hiddenSummary + visibleAttempts.map((att) => {
    const running = att.ended_at == null;
    const tok = (att.tokens_in || 0) + (att.tokens_out || 0);
    let durTag;
    if (running && att.started_at) {
      durTag = `<span class="attempt-dur mono tiny" data-running-since="${att.started_at}" data-running-verb="Working">Working for ${fmtDuration(Math.max(0, Date.now() / 1000 - att.started_at))}</span>`;
    } else if (att.ended_at && att.started_at) {
      durTag = `<span class="attempt-dur mono tiny">Worked for ${fmtDuration(att.ended_at - att.started_at)}</span>`;
    } else {
      durTag = `<span class="attempt-dur mono tiny">—</span>`;
    }
    const statusIcon = running ? `<span class="att-icon-spin mono">${_spinner()}</span>`
      : att.ok ? `<span class="att-icon ok">✓</span>` : `<span class="att-icon fail">✗</span>`;
    // tool call cards (从 phase events 抽 tool_start/tool_end/research_query 等)
    const calls = _extractToolCalls(tl, att);
    // 缓存到 phase timeline state, drawer 通过 (phaseId, attemptN, callIdx) 索引
    if (!tl._cachedCalls) tl._cachedCalls = {};
    tl._cachedCalls[`a${att.n}`] = calls;
    const cardsHtml = calls.map((c, i) => `
      <button type="button" class="tool-call tool-call-${escapeHtml(c.kind)}"
              data-action="open-detail"
              data-phase-id="${escapeHtml(phaseId)}"
              data-attempt-n="${escapeHtml(String(att.n))}"
              data-call-idx="${escapeHtml(String(i))}"
              title="${escapeHtml(c.name)} — click to see full detail">
        <span class="tool-call-icon">${escapeHtml(c.icon)}</span>
        <span class="tool-call-name mono">${escapeHtml(c.name)}</span>
        <span class="tool-call-summary tiny">${escapeHtml(c.summary)}</span>
        ${c.duration ? `<span class="tool-call-dur tiny mono">${escapeHtml(c.duration)}</span>` : ""}
        <span class="tool-call-chevron tiny">›</span>
      </button>
    `).join("");
    // active peek (last sentence ticker, 仅运行中的最后 attempt 显示)
    const showPeek = running && peek && peek.text;
    const peekRow = showPeek ? `
      <div class="tool-call tool-call-peek tool-call-${escapeHtml(peek.kind || 'thinking')}">
        <span class="tool-call-icon">${escapeHtml(_toolIcon(peek.kind, "llm"))}</span>
        <span class="tool-call-name mono">${escapeHtml(peek.kind || "thinking")}</span>
        <span class="tool-call-summary tiny mono">${escapeHtml(_compressPeekText(peek))}<span class="caret"></span></span>
      </div>
    ` : "";
    const warnings = (att.warnings || []).map(w => `<div class="att-warn">⚠ ${escapeHtml(clampText(w, 200))}</div>`).join("");
    return `
      <div class="attempt-group attempt-${att.ok === false ? "fail" : att.ok ? "ok" : "running"}">
        <div class="attempt-head">
          ${statusIcon}
          <span class="attempt-n mono tiny">attempt ${att.n}</span>
          <span class="attempt-verb">${escapeHtml(running ? (att.action_verb || "working") : (att.reason || (att.ok ? "ok" : "blocked")))}</span>
          ${tok ? `<span class="attempt-tok mono tiny">${tok.toLocaleString()} tok</span>` : ""}
          ${durTag}
        </div>
        ${cardsHtml ? `<div class="tool-calls">${cardsHtml}${peekRow}</div>` : peekRow ? `<div class="tool-calls">${peekRow}</div>` : ""}
        ${warnings}
      </div>
    `;
  }).join("");
}

function _compressPeekText(peek) {
  let body = (peek.text || "").trim();
  if (peek.kind === "thinking" || !peek.kind) {
    const tail = body.length > 600 ? body.slice(-600) : body;
    const m = tail.match(/[^.!?\n]{20,240}[.!?。！？]?\s*$/);
    body = (m ? m[0] : tail).trim();
    if (body.length > 200) body = "…" + body.slice(-200);
    body = body.replace(/\s+/g, " ");
  } else {
    const lines = body.split(/\r?\n/).filter(Boolean);
    body = lines.slice(-3).join(" | ");
    if (body.length > 240) body = body.slice(0, 240) + "…";
  }
  return body;
}

function _extractToolCalls(tl, att) {
  // 从 phase events 中抽出 tool_start/tool_end/research_query_start/research_source_result/llm_stream_start/llm_stream_end
  // 时间戳 ≥ att.started_at, ≤ att.ended_at (或现在)
  const t0 = Number(att.started_at) || 0;
  const t1 = Number(att.ended_at) || Number.POSITIVE_INFINITY;
  const events = (tl.events || []).filter(e => {
    const ts = Number(e.ts || 0);
    return ts >= t0 && ts <= t1;
  });
  // 把 *_start / *_end 配对; 同时把所有原始 events 缓存到每个 call 上, 供 drawer 用
  const calls = [];
  const open = new Map(); // key → idx
  for (const e of events) {
    const ev = e.event || "";
    if (ev === "tool_start") {
      const key = `tool:${e.tool || ""}`;
      const idx = calls.push({
        kind: "tool",
        icon: _toolIcon(e.tool, e.label),
        name: e.tool || "tool",
        summary: e.label || e.target || "",
        started_at: Number(e.ts),
        duration: "",
        events: [e],
        tool: e.tool || "",
        label: e.label || "",
        target: e.target || "",
      }) - 1;
      open.set(key, idx);
    } else if (ev === "tool_end") {
      const key = `tool:${e.tool || ""}`;
      const idx = open.get(key);
      if (idx != null) {
        const c = calls[idx];
        const dur = Number(e.duration_s || 0);
        c.duration = dur ? `${dur.toFixed(1)}s` : "";
        c.returncode = e.returncode;
        c.error = e.error || "";
        c.summary = c.summary || (e.returncode === 0 ? "ok" : `rc=${e.returncode}`);
        if (e.returncode !== 0 && e.returncode !== undefined) c.kind = "tool_fail";
        c.events.push(e);
        c.ended_at = Number(e.ts);
        open.delete(key);
      }
    } else if (ev === "research_query_start") {
      calls.push({
        kind: "search",
        icon: _toolIcon("research_query"),
        name: `Search ${e.source || ""}`.trim(),
        summary: e.query || "",
        duration: "",
        started_at: Number(e.ts),
        events: [e],
        query: e.query || "",
        source: e.source || "",
      });
    } else if (ev === "research_source_result") {
      // 合并到最近的 search call
      const last = [...calls].reverse().find(c => c.kind === "search" && c.name.toLowerCase().includes(String(e.source || "").toLowerCase()));
      if (last) {
        last.summary = `${last.summary} → ${e.returned ?? 0} results (${e.total_candidates ?? 0} total)`;
        last.events.push(e);
        last.results = (last.results || []).concat(e.results || []);
        last.returned = (last.returned || 0) + Number(e.returned || 0);
        last.total_candidates = e.total_candidates;
      } else {
        calls.push({
          kind: "search_result",
          icon: _toolIcon(e.source),
          name: `${e.source || "source"} result`,
          summary: `${e.returned ?? 0} returned · ${e.total_candidates ?? 0} candidates`,
          duration: "",
          events: [e],
          source: e.source,
          results: e.results || [],
        });
      }
    } else if (ev === "llm_stream_start") {
      calls.push({
        kind: "llm",
        icon: _toolIcon("llm"),
        name: "LLM",
        summary: e.model || "",
        started_at: Number(e.ts),
        duration: "",
        events: [e],
        model: e.model || "",
      });
    } else if (ev === "llm_stream_end") {
      // 找最近的 LLM call 填 duration + tokens
      const last = [...calls].reverse().find(c => c.kind === "llm" && c.duration === "");
      if (last) {
        const dur = Number(e.duration_s || 0);
        last.duration = dur ? `${dur.toFixed(1)}s` : "";
        last.tokens_in = Number(e.tokens_in || 0);
        last.tokens_out = Number(e.tokens_out || 0);
        const tok = last.tokens_in + last.tokens_out;
        last.summary = `${last.summary || ""}${last.summary ? " · " : ""}${tok.toLocaleString()} tok`;
        last.events.push(e);
        last.ended_at = Number(e.ts);
      }
    }
    // step / attempt_start / attempt_end / exception 等都不算 tool call
  }
  return calls;
}

// Brail dot spinner 帧 (每 ~125ms 一帧)
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function _spinner() {
  return SPINNER_FRAMES[state.spinnerFrame % SPINNER_FRAMES.length];
}

function renderActivityRibbon(s) {
  // 顶部固定一条 thin ribbon — 极简, 只显示 live-dot + 最新 verb + ago
  const a = state.liveActivity;
  const run = s.run || {};
  const ongoing = run.status === "running" || run.status === "queued";
  const liveDot = state.liveConnected
    ? `<span class="live-dot connected" title="Real-time stream"></span>`
    : `<span class="live-dot" title="Polling fallback"></span>`;
  if (!a) {
    return `
      <div class="ribbon-thin" role="status" aria-live="polite">
        ${liveDot}
        <span class="ribbon-status mono">${escapeHtml(statusText(run.status))}</span>
        <span class="ribbon-spacer"></span>
        <span class="ribbon-ago mono tiny">—</span>
      </div>
    `;
  }
  const spin = ongoing ? `<span class="spinner mono">${_spinner()}</span>` : "";
  return `
    <div class="ribbon-thin ribbon-${escapeHtml(a.kind || "step")}" role="status" aria-live="polite">
      ${liveDot}
      ${spin}
      <span class="ribbon-phase mono">${escapeHtml(a.phase_name || "")}</span>
      <span class="ribbon-verb">${escapeHtml(a.verb || "")}</span>
      ${a.sub ? `<span class="ribbon-sub tiny">${escapeHtml(a.sub)}</span>` : ""}
      <span class="ribbon-spacer"></span>
      <span class="ribbon-ago mono tiny" data-since-ts="${a.ts || ""}">${escapeHtml(fmtAgo(a.ts))}</span>
    </div>
  `;
}

function renderHeroLive(s) {
  // 顶部 hero 面板: phase tag + 大字 verb + sub + live peek + stepper + meta
  const a = state.liveActivity;
  const run = s.run || {};
  const ongoing = run.status === "running" || run.status === "queued";
  // 当前 phase 的 peek (仅 ongoing 时显示)
  const phaseId = a?.phase || (s.current_work?.phase || "");
  const peek = ongoing && phaseId ? state.livePeek.get(phaseId) : null;
  const elapsed = run.elapsed_s ? fmtDuration(run.elapsed_s) : "—";
  const tokens = Number(run.token_usage?.input || 0) + Number(run.token_usage?.output || 0);
  const phasesPassed = (s.pipeline || []).filter(p => ["passed", "warning"].includes(p.status)).length;
  const phasesTotal = (s.pipeline || []).length;

  // 终态时显示总结而不是最新 mid-action verb
  // 终态 phase 的 stub 描述
  const terminalSummary = {
    completed: { icon: "✓", iconKind: "ok", phaseTag: "PIPELINE", verb: "Run complete", sub: `${phasesPassed}/${phasesTotal} phases passed`, kind: "done" },
    completed_with_cautions: { icon: "!", iconKind: "warn", phaseTag: "PIPELINE", verb: "Complete with cautions", sub: s.intervention?.body ? clampText(s.intervention.body, 120) : "Review evidence before using outputs.", kind: "done" },
    failed: { icon: "✗", iconKind: "fail", phaseTag: "PIPELINE", verb: "Run halted", sub: s.current_work?.plain_status || "A failure stopped the run.", kind: "failed" },
    stalled: { icon: "⏸", iconKind: "warn", phaseTag: "PIPELINE", verb: "No recent events", sub: "The worker stopped emitting events.", kind: "idle" },
    needs_attention: { icon: "!", iconKind: "warn", phaseTag: "PIPELINE", verb: "Needs attention", sub: s.intervention?.body ? clampText(s.intervention.body, 120) : "A gate or audit needs review.", kind: "warning" },
    queued: { icon: "●", iconKind: "idle", phaseTag: "PIPELINE", verb: "Queued", sub: "Waiting for the first phase.", kind: "idle" },
  };

  let icon, phaseTag, verb, sub, heroKind, showSpinner = false;
  if (ongoing && a) {
    showSpinner = true;
    icon = `<span class="hero-spinner mono">${_spinner()}</span>`;
    phaseTag = a.phase_name || "";
    verb = a.verb || "preparing";
    sub = a.sub || (a.attempt && a.attempt > 1 ? `attempt ${a.attempt}` : "");
    heroKind = a.kind || "running";
  } else {
    const t = terminalSummary[run.status] || terminalSummary.queued;
    icon = `<span class="hero-icon ${t.iconKind}">${t.icon}</span>`;
    phaseTag = t.phaseTag;
    verb = t.verb;
    sub = t.sub;
    heroKind = t.kind;
  }

  return `
    <section class="hero-live hero-${escapeHtml(heroKind)}" role="region" aria-label="Current activity">
      <div class="hero-top">
        <div class="hero-headline">
          ${icon}
          <div class="hero-text">
            ${phaseTag ? `<div class="hero-phase mono">${escapeHtml(phaseTag)}</div>` : ""}
            <div class="hero-verb">${escapeHtml(verb)}</div>
            ${sub ? `<div class="hero-sub mono tiny">${escapeHtml(sub)}</div>` : ""}
          </div>
        </div>
        <div class="hero-meta">
          <div class="hero-meta-row">
            <span class="hero-meta-num mono">${escapeHtml(elapsed)}</span>
            <span class="hero-meta-label">elapsed</span>
          </div>
          <div class="hero-meta-row">
            <span class="hero-meta-num mono">${tokens.toLocaleString()}</span>
            <span class="hero-meta-label">tokens</span>
          </div>
          <div class="hero-meta-row">
            <span class="hero-meta-num mono">${phasesPassed}/${phasesTotal}</span>
            <span class="hero-meta-label">phases</span>
          </div>
        </div>
      </div>
      ${peek ? renderLivePeek(peek) : ""}
      ${renderStepperLane(s.pipeline || [])}
    </section>
  `;
}

function renderLivePeek(peek) {
  if (!peek || !peek.text) return "";
  const label = {
    thinking: "thinking",
    stdout: "running",
    candidates: "candidates",
    search: "searching",
  }[peek.kind] || peek.kind;
  // 优雅化: thinking peek 是 raw LLM reasoning, 提取末段最后一句话作单行字幕,
  // 避免大段 paragraph 倾泻; stdout 类型 (P4 子进程输出) 保留多行
  let body = (peek.text || "").trim();
  if (peek.kind === "thinking" || !peek.kind) {
    // 抽末尾"最后一句": 找最近的 . ! ? \n 然后截到 240 chars
    const tail = body.length > 600 ? body.slice(-600) : body;
    const m = tail.match(/[^.!?\n]{20,240}[.!?。！？]?\s*$/);
    body = (m ? m[0] : tail).trim();
    if (body.length > 240) body = "…" + body.slice(-240);
    // 折叠所有连续空白
    body = body.replace(/\s+/g, " ");
  } else {
    // stdout / candidates: 保留 ≤ 8 行
    const lines = body.split(/\r?\n/).filter(Boolean);
    body = lines.slice(-8).join("\n");
  }
  const oneLine = peek.kind === "thinking" || !peek.kind;
  return `
    <div class="hero-peek hero-peek-${escapeHtml(peek.kind || "thinking")} ${oneLine ? "hero-peek-oneline" : ""}">
      <div class="hero-peek-label tiny mono">${escapeHtml(label)}</div>
      <div class="hero-peek-body mono">${escapeHtml(body)}<span class="caret"></span></div>
    </div>
  `;
}

function renderPhaseNarrative(s) {
  // 把 phaseTimeline + pipeline 合并: pipeline 提供 "完成 phase 的最终 status / metrics"
  // phaseTimeline 提供 "进行中的 attempt 内详情"
  const byId = Object.fromEntries((s.pipeline || []).map(p => [p.id, p]));
  // ordering: pipeline 顺序 + 任何额外 (audit_*)
  const order = [...PHASE_ORDER];
  for (const k of state.phaseOrder) if (!order.includes(k)) order.push(k);

  const cards = order.map(id => {
    const p = byId[id];
    const tl = state.phaseTimeline.get(id);
    return renderPhaseCard(id, p, tl);
  }).filter(Boolean).join("");

  return `
    <section class="phase-narrative">
      <div class="phase-narrative-head">
        <div class="section-title">Activity</div>
        ${state.liveConnected ? `<span class="live-tag">live</span>` : ""}
      </div>
      <div class="phase-cards">${cards}</div>
    </section>
  `;
}

function renderPhaseCard(id, pipelineEntry, tl) {
  const status = pipelineEntry?.status || tl?.status || "pending";
  // 优先用我们的 humanPhaseLabel (避免 "Audit Audit")
  const name = humanPhaseLabel(id);
  const tone = phaseTone(status);
  const isRunning = status === "running";
  const isPending = status === "pending";
  const expanded = state.expandedPhases.has(id) || isRunning;

  // 隐藏 audit child phases (audit_*) — 它们的细节已聚合到 audit 主 phase
  if (id.startsWith("audit_")) return "";

  // 当前 attempt
  const a = tl?.attempts?.[tl.attempts.length - 1];
  const attemptCount = tl?.attempts?.length || pipelineEntry?.attempts || 0;
  const tokens = (tl?.tokens_in || 0) + (tl?.tokens_out || 0);

  // 状态 icon
  let icon = "";
  if (isRunning) icon = `<span class="phase-icon-spin mono">${_spinner()}</span>`;
  else if (status === "passed") icon = `<span class="phase-icon ok">✓</span>`;
  else if (status === "warning") icon = `<span class="phase-icon warn">!</span>`;
  else if (status === "failed" || status === "blocked") icon = `<span class="phase-icon fail">✗</span>`;
  else icon = `<span class="phase-icon pending">○</span>`;

  // 1 行 summary
  let summary = "";
  // phase 持续时间 (passed: 总耗时, running: 实时计时)
  const phaseStarted = tl?.started_at || a?.started_at;
  const phaseEnded = tl?.ended_at;
  const phaseDur = phaseStarted && phaseEnded ? fmtDuration(phaseEnded - phaseStarted) : "";
  if (status === "passed" && a) {
    summary = [
      a.reason || "ok",
      tokens > 0 ? `${tokens.toLocaleString()} tokens` : null,
      phaseDur ? `ran for ${phaseDur}` : null,
      attemptCount > 1 ? `${attemptCount} attempts` : null,
    ].filter(Boolean).join(" · ");
  } else if (isRunning && a) {
    summary = [
      a.action_verb || "working",
      a.action_sub || null,
      attemptCount > 1 ? `attempt ${attemptCount}` : null,
    ].filter(Boolean).join(" · ");
  } else if (isPending) {
    summary = pipelineEntry?.goal || "waiting";
  } else if (status === "blocked" || status === "failed") {
    summary = clampText(tl?.last_reason || pipelineEntry?.reason || pipelineEntry?.summary || "blocked", 140);
  } else if (status === "warning") {
    summary = pipelineEntry?.summary || "warning";
  } else if (status === "passed" && id === "audit" && pipelineEntry?.audits) {
    const passed = pipelineEntry.audits.filter(r => r.status === "passed").length;
    summary = `${passed}/${pipelineEntry.audits.length} audits passed`;
  } else if (status === "passed" && !a) {
    summary = "completed";
  }

  // Audit phase: 当 id="audit" 时, 展开后聚合 audit_* 的 child cards
  let auditChildren = "";
  if (id === "audit" && pipelineEntry?.audits) {
    auditChildren = pipelineEntry.audits.map(row => `
      <div class="audit-row-mini status-${escapeHtml(row.status)}">
        <span class="audit-row-icon">${row.status === "passed" ? "✓" : row.status === "failed" ? "✗" : row.status === "warning" ? "!" : "○"}</span>
        <span class="audit-row-name">${escapeHtml(humanLabel(row.label))}</span>
        <span class="audit-row-status tiny mono">${escapeHtml(row.status)}</span>
      </div>
    `).join("");
  }

  // 详情 body
  const bodyHtml = expanded ? renderPhaseBody(id, tl, a, pipelineEntry, auditChildren) : "";

  // 动词时态: 进行中 "Running for X"，完成 "Ran for X"
  let runningTag = "";
  if (isRunning && phaseStarted) {
    runningTag = `<span class="phase-since mono tiny" data-running-since="${phaseStarted}" data-running-verb="Running">Running for ${fmtDuration(Math.max(0, Date.now() / 1000 - phaseStarted))}</span>`;
  }

  const ariaExpanded = expanded ? "true" : "false";
  return `
    <article class="phase-card phase-${tone} ${isRunning ? "phase-running" : ""} ${expanded ? "expanded" : "collapsed"}" data-phase-id="${escapeHtml(id)}">
      <header class="phase-card-head" role="button" tabindex="0" data-action="toggle-phase" data-phase-id="${escapeHtml(id)}" aria-expanded="${ariaExpanded}">
        ${icon}
        <span class="phase-name">${escapeHtml(name)}</span>
        <span class="phase-summary tiny">${escapeHtml(summary)}</span>
        ${runningTag}
        <span class="phase-chevron" aria-hidden="true">${expanded ? "▾" : "▸"}</span>
      </header>
      ${bodyHtml}
    </article>
  `;
}

function renderPhaseBody(id, tl, currentAttempt, pipelineEntry, auditChildren) {
  // body: attempts log + audit children
  // live peek 已由 Hero 渲染, phase article body 不重复
  // attempts: 每个 attempt 一段
  const attemptsHtml = (tl?.attempts || []).map((att) => {
    const tok = (att.tokens_in || 0) + (att.tokens_out || 0);
    const running = att.ended_at == null && att.started_at;
    // 动词时态: Working for X / Worked for X
    let durTag;
    if (running) {
      durTag = `<span class="att-dur tiny mono" data-running-since="${att.started_at}" data-running-verb="Working">Working for ${fmtDuration(Math.max(0, Date.now() / 1000 - att.started_at))}</span>`;
    } else if (att.ended_at && att.started_at) {
      durTag = `<span class="att-dur tiny mono">Worked for ${fmtDuration(att.ended_at - att.started_at)}</span>`;
    } else {
      durTag = `<span class="att-dur tiny mono">—</span>`;
    }
    const tokenTag = tok ? `<span class="att-tok tiny mono">${tok.toLocaleString()} tok</span>` : "";
    const statusIcon = att.ended_at == null ? `<span class="att-icon-spin mono">${_spinner()}</span>`
      : att.ok ? `<span class="att-icon ok">✓</span>` : `<span class="att-icon fail">✗</span>`;
    const warnings = (att.warnings || []).map(w => `<div class="att-warn">⚠ ${escapeHtml(clampText(w, 200))}</div>`).join("");
    return `
      <div class="att-row att-${att.ok === false ? "fail" : att.ok ? "ok" : "running"}">
        ${statusIcon}
        <span class="att-n mono tiny">attempt ${att.n}</span>
        <span class="att-verb">${escapeHtml(att.ended_at == null ? (att.action_verb || "running") : (att.reason || (att.ok ? "ok" : "blocked")))}</span>
        ${att.action_sub && att.ended_at == null ? `<span class="att-sub tiny mono">${escapeHtml(att.action_sub)}</span>` : ""}
        ${tokenTag}
        ${durTag}
        ${warnings}
      </div>
    `;
  }).join("");

  return `
    <div class="phase-card-body">
      ${attemptsHtml || `<div class="phase-empty tiny">no attempts yet</div>`}
      ${auditChildren ? `<div class="audit-children">${auditChildren}</div>` : ""}
    </div>
  `;
}

function renderStepperLane(pipeline) {
  const byId = Object.fromEntries((pipeline || []).map(p => [p.id, p]));
  return `
    <div class="stepper-lane" aria-label="Pipeline progress">
      ${PHASE_ORDER.map(id => {
        const p = byId[id] || { id, short: humanPhaseLabel(id), status: "pending" };
        const tone = phaseTone(p.status);
        const isCurrent = state.liveActivity?.phase === id ||
                          (state.liveActivity?.phase?.startsWith("audit_") && id === "audit");
        const ariaCurrent = isCurrent ? `aria-current="step"` : "";
        return `
          <button class="step-lane step-${tone} ${isCurrent ? "step-current" : ""}" data-phase="${escapeHtml(id)}" ${ariaCurrent} title="${escapeHtml(p.short)} · ${escapeHtml(p.status || "pending")}">
            <span class="step-dot"></span>
            <span class="step-label tiny mono">${escapeHtml(p.short || humanPhaseLabel(id))}</span>
          </button>
        `;
      }).join("")}
    </div>
  `;
}

// 1s tick: 更新所有 [data-since-ts] 的文本 ("3s ago" → "4s ago" 不触发整页 re-render)
// 同时更新 [data-running-since] (动词时态: "Running for 5s" 实时刷新)
setInterval(() => {
  document.querySelectorAll("[data-since-ts]").forEach((el) => {
    const ts = Number(el.dataset.sinceTs);
    if (!ts) return;
    const t = fmtAgo(ts);
    if (el.textContent !== t) el.textContent = t;
  });
  document.querySelectorAll("[data-running-since]").forEach((el) => {
    const ts = Number(el.dataset.runningSince);
    if (!ts) return;
    const verb = el.dataset.runningVerb || "Running";
    const dur = fmtDuration(Math.max(0, Date.now() / 1000 - ts));
    const t = `${verb} for ${dur}`;
    if (el.textContent !== t) el.textContent = t;
  });
}, 1000);

// Spinner 帧 ticker — 120ms 一帧, 直接更新 DOM 不触发整页 re-render
setInterval(() => {
  state.spinnerFrame = (state.spinnerFrame + 1) % SPINNER_FRAMES.length;
  const f = SPINNER_FRAMES[state.spinnerFrame];
  for (const el of document.querySelectorAll(".hero-spinner, .phase-icon-spin, .att-icon-spin, .spinner")) {
    if (el.textContent !== f) el.textContent = f;
  }
}, 120);

function fmtAgo(ts) {
  if (!ts) return "—";
  const seconds = Math.max(0, Date.now() / 1000 - Number(ts));
  if (seconds < 2) return "now";
  if (seconds < 60) return `${Math.floor(seconds)}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s ago`;
  return `${Math.floor(seconds / 3600)}h ago`;
}

function renderRunControls(s) {
  const controls = s.controls || {};
  const runId = s.run?.run_id || state.activeRunId;
  if (!controls.can_stop && !controls.can_archive && !s.runtime?.log_url) return "";
  const buttons = [];
  if (controls.can_stop) {
    buttons.push(`<button class="ghost compact" data-action="pause_run" data-run-id="${escapeHtml(runId)}" ${state.busyAction === "pause_run" ? "disabled" : ""}>${state.busyAction === "pause_run" ? "Pausing…" : "Pause"}</button>`);
  }
  if (controls.can_archive) {
    buttons.push(`<button class="ghost compact" data-action="archive_run" data-run-id="${escapeHtml(runId)}" ${state.busyAction === "archive_run" ? "disabled" : ""}>${state.busyAction === "archive_run" ? "Archiving…" : "Archive"}</button>`);
  }
  if (s.runtime?.log_url) {
    buttons.push(`<button class="ghost compact" type="button" data-action="open-worker-log">Worker log</button>`);
  }
  if (!buttons.length) return "";
  return `<div class="summary-row">${buttons.join("")}</div>`;
}

function renderRevisionPill(revision) {
  if (!revision || !revision.has_revision) return "";
  const used = revision.rounds_used || 0;
  const max = revision.max_rounds || 0;
  if (revision.accept_with_limitations) {
    return `<span class="status-pill status-warn" title="Audit/review couldn't be fully resolved after ${used}/${max} revision rounds; the paper was released with explicit §Limitations.">↻ ${used}/${max} · accept with limitations</span>`;
  }
  if (used > 0) {
    return `<span class="status-pill status-warn" title="${used}/${max} revision rounds applied. P5b read audit verdicts and patched paper.tex.">↻ revision ${used}/${max}</span>`;
  }
  return "";
}

function renderConnectionLostBanner() {
  const ago = state.connectionLostSince ? fmtAgo(state.connectionLostSince) : "—";
  return `
    <div class="connection-banner" role="alert">
      <span class="connection-banner-icon">⚠</span>
      <span class="connection-banner-text">Live updates lost — reconnecting...</span>
      <span class="connection-banner-meta tiny mono" data-since-ts="${state.connectionLostSince}">${escapeHtml(ago)}</span>
      <button class="ghost mini" data-action="dismiss-connection-lost">Dismiss</button>
    </div>
  `;
}

function renderDetailDrawer() {
  const d = state.detailDrawer;
  if (!d) return "";
  // mode = 'phase-files' | 'log' | 'tool'
  if (d.mode === "phase-files") return _renderPhaseFilesDrawer(d);
  if (d.mode === "log") return _renderLogDrawer(d);
  // default: tool call
  const tl = state.phaseTimeline.get(d.phaseId);
  if (!tl) {
    return _drawerShell(d.name || "Detail", `<div class="drawer-empty">No data for phase ${escapeHtml(d.phaseId)}</div>`);
  }
  const cached = tl._cachedCalls || {};
  const calls = cached[`a${d.attemptN}`] || [];
  const call = calls[d.callIdx];
  if (!call) {
    return _drawerShell(d.name || "Detail", `<div class="drawer-empty">Call no longer available (events may have been compacted).</div>`);
  }
  const phaseLabel = humanPhaseLabel(d.phaseId);
  const dur = call.duration || "—";
  const subtitle = `${phaseLabel} · attempt ${d.attemptN} · ${dur}`;
  let body = "";
  if (call.kind === "llm") body = _renderLlmDetail(call, d.phaseId);
  else if (call.kind === "search") body = _renderSearchDetail(call);
  else if (call.kind === "search_result") body = _renderSearchDetail(call);
  else if (call.kind === "tool" || call.kind === "tool_fail") body = _renderToolDetail(call);
  else body = _renderGenericDetail(call);
  return _drawerShell(`${call.icon} ${call.name}`, body, subtitle);
}

function _renderPhaseFilesDrawer(d) {
  const phaseLabel = humanPhaseLabel(d.phaseId);
  const files = state.detailPhaseFiles;
  const artifact = state.detailArtifact;
  const artifactPath = state.detailArtifactPath;
  // 若用户点了某个 file → 显示其内容
  if (artifact != null && artifactPath) {
    return _drawerShell(
      `📄 ${escapeHtml(artifactPath.split("/").pop())}`,
      `
        <section class="drawer-section">
          <div class="kv-grid">
            <div class="kv-label">Path</div><div class="kv-val mono">${escapeHtml(artifactPath)}</div>
            <div class="kv-label">Size</div><div class="kv-val mono">${artifact.length.toLocaleString()} bytes</div>
          </div>
        </section>
        <section class="drawer-section">
          <button class="drawer-back" data-action="back-to-phase-files" data-phase-id="${escapeHtml(d.phaseId)}">← Back to files</button>
        </section>
        <section class="drawer-section">
          <pre class="drawer-code">${escapeHtml(artifact)}</pre>
        </section>
      `,
      phaseLabel
    );
  }
  // 文件列表
  let body;
  if (!files) {
    body = `<section class="drawer-section drawer-empty tiny">Loading files...</section>`;
  } else if (!files.length) {
    body = `<section class="drawer-section drawer-empty tiny">No files in ${escapeHtml(d.phaseId)} directory yet.</section>`;
  } else {
    const rows = files.map((f) => `
      <button type="button" class="file-row"
              data-action="open-phase-file"
              data-file-path="${escapeHtml(f.path)}"
              data-phase-id="${escapeHtml(d.phaseId)}">
        <span class="file-row-name mono">${escapeHtml(f.rel_path)}</span>
        <span class="file-row-size tiny mono">${escapeHtml(formatBytes(f.size_bytes))}</span>
      </button>
    `).join("");
    body = `<section class="drawer-section"><div class="file-rows">${rows}</div></section>`;
  }
  return _drawerShell(`📂 ${phaseLabel} files`, body, `${files?.length || 0} file(s) in ${d.phaseId}/`);
}

function _renderLogDrawer(d) {
  const log = state.detailLog;
  let body;
  if (log == null) {
    body = `<section class="drawer-section drawer-empty tiny">Loading worker log...</section>`;
  } else if (!log) {
    body = `<section class="drawer-section drawer-empty tiny">Worker log is empty.</section>`;
  } else {
    body = `
      <section class="drawer-section">
        <pre class="drawer-code drawer-log">${escapeHtml(log)}</pre>
      </section>
    `;
  }
  return _drawerShell(`📋 Worker log`, body, d.subtitle || "");
}

function _drawerShell(titleHtml, bodyHtml, subtitle = "") {
  return `
    <div class="drawer-overlay" data-action="close-detail">
      <aside class="drawer" role="dialog" aria-modal="true" aria-label="Tool call detail">
        <header class="drawer-head">
          <button class="drawer-back" data-action="close-detail" aria-label="Close">← Back</button>
          <div class="drawer-title">${titleHtml}</div>
          ${subtitle ? `<div class="drawer-subtitle mono tiny">${escapeHtml(subtitle)}</div>` : ""}
        </header>
        <div class="drawer-body">${bodyHtml}</div>
      </aside>
    </div>
  `;
}

function _renderLlmDetail(call, phaseId) {
  const tokensIn = call.tokens_in || 0;
  const tokensOut = call.tokens_out || 0;
  const peek = state.livePeek?.get(phaseId);
  const reasoning = (peek && (peek.kind === "thinking" || !peek.kind)) ? peek.text : "";
  // 异步拉 _llm_calls/N.json (如果 ZAR_CAPTURE_LLM_IO=1 启用)
  // 我们用 detailLlmCall state + 异步加载
  const transcript = state.detailLlmCall;
  const isLoading = state.detailLlmCallLoading;
  return `
    <section class="drawer-section">
      <div class="kv-grid">
        <div class="kv-label">Model</div><div class="kv-val mono">${escapeHtml(call.model || transcript?.model || call.summary || "—")}</div>
        <div class="kv-label">Duration</div><div class="kv-val mono">${escapeHtml(call.duration || "—")}</div>
        <div class="kv-label">Input tokens</div><div class="kv-val mono">${tokensIn.toLocaleString()}</div>
        <div class="kv-label">Output tokens</div><div class="kv-val mono">${tokensOut.toLocaleString()}</div>
        <div class="kv-label">Total</div><div class="kv-val mono">${(tokensIn + tokensOut).toLocaleString()}</div>
        ${transcript?.temperature != null ? `<div class="kv-label">Temperature</div><div class="kv-val mono">${transcript.temperature}</div>` : ""}
        ${transcript?.json_mode ? `<div class="kv-label">JSON mode</div><div class="kv-val mono">${transcript.json_mode}</div>` : ""}
      </div>
    </section>
    ${transcript ? `
      <section class="drawer-section">
        <h3 class="drawer-section-h">System prompt (${(transcript.system || "").length.toLocaleString()} chars)</h3>
        <pre class="drawer-code">${escapeHtml(transcript.system || "")}</pre>
      </section>
      <section class="drawer-section">
        <h3 class="drawer-section-h">User prompt (${(transcript.user || "").length.toLocaleString()} chars)</h3>
        <pre class="drawer-code">${escapeHtml(transcript.user || "")}</pre>
      </section>
      <section class="drawer-section">
        <h3 class="drawer-section-h">Output (${(transcript.output || "").length.toLocaleString()} chars)</h3>
        <pre class="drawer-code">${escapeHtml(transcript.output || "")}</pre>
      </section>
    ` : isLoading ? `<section class="drawer-section drawer-empty tiny">Loading captured transcript...</section>`
    : reasoning ? `
      <section class="drawer-section">
        <h3 class="drawer-section-h">Reasoning peek (last ~2KB)</h3>
        <pre class="drawer-code">${escapeHtml(reasoning)}</pre>
      </section>
      <section class="drawer-section drawer-empty tiny">Full transcript not captured. Set <code>ZAR_CAPTURE_LLM_IO=1</code> on the worker to write full input/output to <code>&lt;phase&gt;/_llm_calls/&lt;idx&gt;.json</code>.</section>
    ` : `<section class="drawer-section drawer-empty tiny">Full LLM transcript is not captured in events (only token counts shown). Set <code>ZAR_CAPTURE_LLM_IO=1</code> on the worker to write full input/output to <code>&lt;phase&gt;/_llm_calls/&lt;idx&gt;.json</code>.</section>`}
  `;
}

function _renderSearchDetail(call) {
  const items = (call.results || []).slice(0, 50);
  const rows = items.map((r, i) => {
    const title = r.title || r.name || r.id || `result ${i+1}`;
    const id = r.arxiv_id || r.ssid || r.id || "";
    const score = r.score != null ? `score=${Number(r.score).toFixed(3)}` : "";
    const year = r.year || "";
    const url = r.url || (r.arxiv_id ? `https://arxiv.org/abs/${r.arxiv_id}` : "");
    return `
      <div class="search-row">
        <div class="search-row-title">${url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${escapeHtml(title)}</a>` : escapeHtml(title)}</div>
        <div class="search-row-meta tiny mono">${escapeHtml([id, year, score].filter(Boolean).join(" · "))}</div>
      </div>
    `;
  }).join("");
  return `
    <section class="drawer-section">
      <div class="kv-grid">
        <div class="kv-label">Source</div><div class="kv-val mono">${escapeHtml(call.source || "—")}</div>
        <div class="kv-label">Query</div><div class="kv-val">${escapeHtml(call.query || "—")}</div>
        ${call.returned != null ? `<div class="kv-label">Returned</div><div class="kv-val mono">${call.returned}</div>` : ""}
        ${call.total_candidates != null ? `<div class="kv-label">Candidates</div><div class="kv-val mono">${call.total_candidates}</div>` : ""}
      </div>
    </section>
    ${items.length ? `
      <section class="drawer-section">
        <h3 class="drawer-section-h">Results (${items.length})</h3>
        <div class="search-rows">${rows}</div>
      </section>
    ` : `<section class="drawer-section drawer-empty tiny">No results captured in events (search may have failed or returned empty).</section>`}
  `;
}

function _renderToolDetail(call) {
  const rc = call.returncode;
  const ok = rc === 0;
  return `
    <section class="drawer-section">
      <div class="kv-grid">
        <div class="kv-label">Tool</div><div class="kv-val mono">${escapeHtml(call.tool || call.name)}</div>
        ${call.label ? `<div class="kv-label">Label</div><div class="kv-val">${escapeHtml(call.label)}</div>` : ""}
        ${call.target ? `<div class="kv-label">Target</div><div class="kv-val mono">${escapeHtml(call.target)}</div>` : ""}
        <div class="kv-label">Duration</div><div class="kv-val mono">${escapeHtml(call.duration || "—")}</div>
        ${rc !== undefined ? `<div class="kv-label">Returncode</div><div class="kv-val mono ${ok ? 'ok' : 'fail'}">${rc}</div>` : ""}
        ${call.error ? `<div class="kv-label">Error</div><div class="kv-val">${escapeHtml(call.error)}</div>` : ""}
      </div>
    </section>
    <section class="drawer-section drawer-empty tiny">
      stdout / stderr stream is captured in <code>&lt;phase&gt;/_subprocess.txt</code> (live peek pushes the rolling tail to UI). For the full transcript, open the worker log from the run header.
    </section>
  `;
}

function _renderGenericDetail(call) {
  return `
    <section class="drawer-section">
      <div class="kv-grid">
        <div class="kv-label">Kind</div><div class="kv-val mono">${escapeHtml(call.kind || "—")}</div>
        <div class="kv-label">Name</div><div class="kv-val mono">${escapeHtml(call.name || "—")}</div>
        <div class="kv-label">Summary</div><div class="kv-val">${escapeHtml(call.summary || "—")}</div>
        ${call.duration ? `<div class="kv-label">Duration</div><div class="kv-val mono">${escapeHtml(call.duration)}</div>` : ""}
      </div>
    </section>
    ${call.events?.length ? `
      <section class="drawer-section">
        <h3 class="drawer-section-h">Raw events (${call.events.length})</h3>
        <pre class="drawer-code">${escapeHtml(JSON.stringify(call.events, null, 2))}</pre>
      </section>
    ` : ""}
  `;
}

function renderPauseDialog() {
  if (!state.pauseDialog) return "";
  return `
    <div class="overlay overlay-confirm" data-action="cancel-pause">
      <div class="confirm-dialog" role="dialog" aria-labelledby="pause-title">
        <div class="confirm-icon">⏸</div>
        <h2 class="confirm-title" id="pause-title">Pause this run?</h2>
        <p class="confirm-body">
          Pausing will send SIGTERM to the worker and interrupt all running processes.
          Some processes (e.g., long LLM streams or GPU jobs) cannot be resumed cleanly —
          resuming later may require a fresh run and could incur additional cost.
        </p>
        <div class="confirm-actions">
          <button class="ghost" data-action="cancel-pause">Keep running</button>
          <button class="primary danger" data-action="confirm-pause">Confirm pause</button>
        </div>
      </div>
    </div>
  `;
}

function renderHeaderMeta(s) {
  const run = s.run || {};
  const items = [statusText(run.status), runtimeText(s.runtime)];
  if (run.estimated_cost_usd != null) items.push(`${fmtMoney(run.estimated_cost_usd)} est.`);
  else if (run.cost_note) items.push("cost: unknown");
  const totalTokens = Number(run.token_usage?.input || 0) + Number(run.token_usage?.output || 0);
  if (totalTokens) items.push(`${totalTokens.toLocaleString()} tokens`);
  if (run.status !== "stalled") items.push(`Elapsed ${fmtDuration(run.elapsed_s)}`);
  return items;
}

function renderStatusCard(s, cautionCount) {
  const run = s.run || {};
  const work = s.current_work || {};
  return `
    <section class="status-card ${escapeHtml(run.status || "")}">
      <div class="status-main">
        <div class="section-title">Current state</div>
        <div class="status-title">${escapeHtml(work.plain_status || statusText(run.status))}</div>
        <p class="status-note">${escapeHtml(runtimeSentence(s.runtime, cautionCount))}</p>
      </div>
      <div class="status-side">
        ${renderStepper(s.pipeline || [])}
      </div>
    </section>
  `;
}

function renderInterventionBanner(intervention) {
  const runId = state.runState?.run?.run_id || state.activeRunId;
  return `
    <div class="banner ${escapeHtml(intervention.kind || "attention")}">
      <div class="banner-title">${escapeHtml(intervention.title)}</div>
      <div class="banner-body">${escapeHtml(intervention.body)}</div>
      <div class="banner-actions">
        ${(intervention.actions || []).slice(0, 4).map((a, i) => {
          if (a && typeof a === "object" && a.action) {
            const primary = i === 0;
            const cls = primary ? "primary mini" : "ghost mini";
            const busy = state.busyAction === a.action;
            const disabled = busy ? "disabled" : "";
            const label = busy ? "Working…" : a.label;
            return `<button class="${cls}" data-action="${escapeHtml(a.action)}" data-run-id="${escapeHtml(runId)}" ${disabled}>${escapeHtml(label)}</button>`;
          }
          return `<button class="ghost mini" data-action="refresh">${escapeHtml(typeof a === "string" ? a : "Refresh")}</button>`;
        }).join("")}
      </div>
    </div>
  `;
}

function runtimeText(runtime = {}) {
  if (runtime.tracked && runtime.worker_alive) return `Worker live · pid ${runtime.pid}`;
  if (runtime.tracked && !runtime.worker_alive) return "Worker exited";
  const age = Number(runtime.last_event_age_s || 0);
  if (age < 90) return "Recent event";
  if (age < 3600) return `Last event ${Math.floor(age / 60)}m ago`;
  return `Last event ${Math.floor(age / 3600)}h ago`;
}

function runtimeSentence(runtime = {}, cautionCount = 0) {
  if (runtime.tracked && runtime.worker_alive) {
    return "The backend worker is alive. This view is reading artifacts as they appear.";
  }
  if (runtime.tracked && !runtime.worker_alive) {
    return "The tracked worker has exited. Inspect the worker log before retrying.";
  }
  if (cautionCount) {
    return `${cautionCount} caution${cautionCount > 1 ? "s" : ""} found. Review evidence before using outputs.`;
  }
  return "No intervention is required right now.";
}

function renderStepper(pipeline) {
  const byId = Object.fromEntries((pipeline || []).map((p) => [p.id, p]));
  return `
    <div class="stepper" aria-label="Pipeline progress">
      ${PHASE_ORDER.map((id) => {
        const p = byId[id] || {};
        const cls = phaseTone(p.status);
        const sub = p.current_step || p.summary || p.goal || "";
        return `
          <button class="step ${cls}" data-phase="${escapeHtml(id)}" aria-current="${p.status === "running" ? "step" : "false"}" title="${escapeHtml(sub)}">
            <span class="step-marker"></span>
            <span class="step-label">${escapeHtml(p.short || humanPhaseLabel(id))}</span>
          </button>
        `;
      }).join("")}
    </div>
  `;
}

function renderActiveTab() {
  const s = state.runState;
  if (state.activeTab === "literature") return renderLiterature(s.literature);
  if (state.activeTab === "evidence") return renderEvidence(s.evidence, s.risks);
  if (state.activeTab === "review") return renderReview(s.review, s.risks);
  if (state.activeTab === "artifacts") return renderArtifacts(s.artifacts, s.activity, s);
  // 默认 / activity tab — chat timeline (Lemma 风格)
  return renderChatTimeline(s);
}

function renderOverview(s) {
  // Activity / Pipeline 已经在 hero + phase narrative 显示, overview 只放 evidence-first panels
  return `
    <section class="decision-grid">
      ${renderTrustSummary(s)}
      ${renderLiteratureSummary(s.literature)}
      ${renderEvidenceSummary(s.evidence)}
    </section>
  `;
}

function renderPipelineDetail(pipeline = []) {
  return `
    <section class="panel">
      <div class="section-title">Pipeline</div>
      <div class="phase-list">
        ${pipeline.map((p) => `
          <div class="phase-row ${phaseTone(p.status)}">
            <div>
              <div class="phase-name">${escapeHtml(p.label || p.short)}</div>
              <div class="paper-meta">${escapeHtml(p.current_step || p.summary || p.goal)}</div>
            </div>
            <div class="status-text ${phaseTone(p.status)}">${escapeHtml(p.status || "pending")}</div>
          </div>
        `).join("")}
      </div>
    </section>
  `;
}

function renderTrustSummary(s) {
  const risks = s.risks || [];
  const audits = s.evidence?.audits || [];
  return `
    <section class="panel">
      <div class="section-title">Trust summary</div>
      ${risks.length ? `
        <div class="risk-list">
          ${risks.slice(0, 5).map((risk) => `<div class="risk"><b>${escapeHtml(humanLabel(risk.kind || "risk"))}</b><br>${escapeHtml(risk.message)}<div class="tiny">${escapeHtml(risk.source || "")}</div></div>`).join("")}
        </div>
      ` : `<p class="body-copy">No cautions have been reported by the current audit chain.</p>`}
      <div class="audit-mini">
        ${audits.slice(0, 5).map((a) => `<span class="pill ${a.status === "passed" ? "ok" : a.status === "failed" ? "fail" : a.status === "warning" ? "warn" : ""}">${escapeHtml(humanLabel(a.label))} · ${escapeHtml(a.status)}</span>`).join("")}
      </div>
    </section>
  `;
}

function renderLiteratureSummary(lit = {}) {
  const recentLabel = lit.recent_min_year ? `${lit.recent_min_year}+` : "recent";
  return `
    <section class="panel">
      <div class="section-title">Literature signal</div>
      <div class="metric-grid">
        <div class="metric"><b>${Number(lit.candidate_count || 0)}</b><span>Candidates</span></div>
        <div class="metric"><b>${Number(lit.selected_count || 0)}</b><span>Selected</span></div>
        <div class="metric"><b>${Number(lit.recent_count ?? lit.recent_2024_plus ?? 0)}</b><span>${escapeHtml(recentLabel)}</span></div>
      </div>
      ${(lit.gate?.warnings || []).length ? `<div class="risk compact-risk">${lit.gate.warnings.map(escapeHtml).join("<br>")}</div>` : `<p class="body-copy">Coverage passes the current literature gate.</p>`}
    </section>
  `;
}

function renderEvidenceSummary(e = {}) {
  const metrics = (e.metrics || []).slice(0, 6);
  return `
    <section class="panel">
      <div class="section-title">Evidence</div>
      <p class="body-copy">${escapeHtml(clampText(e.hypothesis || e.idea?.title || "No hypothesis recorded.", 190))}</p>
      <div class="metric-grid">
        <div class="metric"><b>${e.synthetic_data ? "Yes" : "No"}</b><span>Synthetic data</span></div>
        <div class="metric"><b>${(e.seeds || []).length || "—"}</b><span>Seeds</span></div>
        <div class="metric"><b>${metrics.length}</b><span>Metrics shown</span></div>
      </div>
      ${metrics.length ? `<table class="table compact-table"><tbody>${metrics.map((m) => `<tr><td>${escapeHtml(m.name)}</td><td class="mono">${escapeHtml(formatMetricValue(m.value))}</td></tr>`).join("")}</tbody></table>` : ""}
    </section>
  `;
}

function renderLiterature(lit = {}) {
  const sourceRows = lit.source_results || [];
  const selected = lit.selected_refs || [];
  const candidates = lit.candidates || [];
  const recentLabel = lit.recent_min_year ? `${lit.recent_min_year}+` : "Recent";
  return `
    <section class="grid">
      <div class="column">
        <section class="panel">
          <div class="section-title">Literature board</div>
          <div class="metric-grid">
            <div class="metric"><b>${Number(lit.candidate_count || 0)}</b><span>Total candidates</span></div>
            <div class="metric"><b>${Number(lit.selected_count || 0)}</b><span>Selected refs</span></div>
            <div class="metric"><b>${Number(lit.recent_count ?? lit.recent_2024_plus ?? 0)}</b><span>${escapeHtml(recentLabel)} refs</span></div>
          </div>
          ${(lit.gate?.warnings || []).length ? `<div class="risk compact-risk">${lit.gate.warnings.map(escapeHtml).join("<br>")}</div>` : `<p class="body-copy">The source mix is sufficient for this run.</p>`}
        </section>
        <section class="panel">
          <div class="section-title">Selected references</div>
          ${selected.length ? selected.slice(0, 12).map(renderPaperItem).join("") : `<div class="empty">No selected references yet.</div>`}
        </section>
      </div>
      <div class="column">
        <section class="panel">
          <div class="section-title">Search activity</div>
          ${sourceRows.length ? `<table class="table"><thead><tr><th>Source</th><th>Returned</th><th>New</th><th>Query</th></tr></thead><tbody>${sourceRows.slice(-12).map((r) => `<tr><td>${escapeHtml(r.source)}</td><td>${escapeHtml(r.returned)}</td><td>${escapeHtml(r.new_candidates)}</td><td>${escapeHtml(clampText(r.query, 58))}</td></tr>`).join("")}</tbody></table>` : `<p class="body-copy">This run does not include structured source events. Candidate artifacts are still available below.</p>`}
        </section>
        <section class="panel">
          <div class="section-title">Candidate sample</div>
          ${candidates.length ? candidates.slice(0, 8).map(renderPaperItem).join("") : `<div class="empty">No candidates yet.</div>`}
        </section>
      </div>
    </section>
  `;
}

function renderPaperItem(paper) {
  const title = paper.title || paper.name || "Untitled";
  const venue = paper.venue || paper.journal || paper.source || "";
  const year = paper.year || "";
  const authors = Array.isArray(paper.authors)
    ? paper.authors.slice(0, 3).map((a) => typeof a === "string" ? a : a?.name).filter(Boolean).join(", ")
    : "";
  return `
    <article class="paper-item">
      <div class="paper-title">${escapeHtml(title)}</div>
      <div class="paper-meta">${escapeHtml([authors, venue, year].filter(Boolean).join(" · "))}</div>
    </article>
  `;
}

function renderEvidence(e = {}, risks = []) {
  const metrics = e.metrics || [];
  const audits = e.audits || [];
  return `
    <section class="grid">
      <div class="column">
        <section class="panel">
          <div class="section-title">Claim and hypothesis</div>
          <div class="work-title">${escapeHtml(e.idea?.title || "Research idea")}</div>
          <p class="body-copy">${escapeHtml(e.hypothesis || "No hypothesis recorded.")}</p>
          ${(e.falsifiable_predictions || []).length ? `<ul class="clean-list">${e.falsifiable_predictions.slice(0, 5).map((p) => `<li>${escapeHtml(typeof p === "string" ? p : JSON.stringify(p))}</li>`).join("")}</ul>` : ""}
        </section>
        <section class="panel">
          <div class="section-title">Metrics</div>
          ${metrics.length ? `<table class="table"><thead><tr><th>Metric</th><th>Value</th></tr></thead><tbody>${metrics.map((m) => `<tr><td>${escapeHtml(m.name)}</td><td class="mono">${escapeHtml(formatMetricValue(m.value))}</td></tr>`).join("")}</tbody></table>` : `<div class="empty">No metrics yet.</div>`}
        </section>
      </div>
      <div class="column">
        <section class="panel">
          <div class="section-title">Audit chain</div>
          ${audits.length ? audits.map((a) => `<div class="audit-row"><div class="status-text ${escapeHtml(a.status)}">${escapeHtml(a.status)}</div><div><b>${escapeHtml(humanLabel(a.label))}</b><div class="paper-meta">${escapeHtml(clampText(a.summary, 180))}</div></div></div>`).join("") : `<div class="empty">No audits yet.</div>`}
        </section>
        <section class="panel">
          <div class="section-title">Evidence cautions</div>
          ${risks.length ? `<div class="risk-list">${risks.map((r) => `<div class="risk">${escapeHtml(r.message)}<div class="tiny">${escapeHtml(r.source)}</div></div>`).join("")}</div>` : `<p class="body-copy">No evidence cautions reported.</p>`}
        </section>
      </div>
    </section>
  `;
}

function renderReview(review = {}, risks = []) {
  const scores = review.scores || {};
  const weaknesses = review.weaknesses || review.major_weaknesses || review.top_weaknesses || [];
  const strengths = review.strengths || review.major_strengths || [];
  return `
    <section class="grid">
      <div class="column">
        <section class="panel">
          <div class="section-title">Reviewer verdict</div>
          <div class="work-title">${escapeHtml(review.recommendation || scores.recommendation || "No review yet")}</div>
          <p class="body-copy">${escapeHtml(review.summary || review.rationale || "P6 review has not produced a summary yet.")}</p>
          ${Object.keys(scores).length ? `<div class="score-grid">${Object.entries(scores).filter(([, v]) => typeof v !== "object").map(([k, v]) => `<div class="metric ${scoreTone(v)}"><b>${escapeHtml(v)}</b><span>${escapeHtml(k.replaceAll("_", " "))}</span></div>`).join("")}</div>` : ""}
        </section>
        <section class="panel">
          <div class="section-title">Weaknesses</div>
          ${arrayList(weaknesses, "No weaknesses recorded.")}
        </section>
      </div>
      <div class="column">
        <section class="panel">
          <div class="section-title">Strengths</div>
          ${arrayList(strengths, "No strengths recorded.")}
        </section>
        <section class="panel">
          <div class="section-title">Use with care</div>
          ${risks.length ? `<div class="risk-list">${risks.map((r) => `<div class="risk">${escapeHtml(r.message)}</div>`).join("")}</div>` : `<p class="body-copy">No review-linked cautions reported.</p>`}
        </section>
      </div>
    </section>
  `;
}

function arrayList(items, empty) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return `<div class="empty">${escapeHtml(empty)}</div>`;
  return `<ul class="clean-list">${list.slice(0, 10).map((item) => `<li>${escapeHtml(typeof item === "string" ? item : item?.text || item?.summary || JSON.stringify(item))}</li>`).join("")}</ul>`;
}

function renderArtifacts(artifacts = [], activity = []) {
  return `
    <section class="grid">
      <div class="column">
        <section class="panel">
          <div class="section-title">Artifacts</div>
          ${artifacts.map((a) => `
            <div class="artifact-row ${a.exists ? "" : "disabled"}">
              <div>${a.exists ? `<a href="${escapeHtml(a.url)}" target="_blank" rel="noreferrer">${escapeHtml(a.label)}</a>` : `<span>${escapeHtml(a.label)}</span>`}<div class="tiny">${escapeHtml(a.path)}</div></div>
              <div class="status-text ${a.exists ? "passed" : "pending"}">${a.exists ? "ready" : "missing"}</div>
              <div class="tiny">${a.exists ? formatBytes(a.size_bytes) : ""}</div>
            </div>
          `).join("")}
        </section>
      </div>
      <div class="column">
        ${renderActivity(activity)}
        <section class="panel debug">
          <div class="section-title">Structured state</div>
          <details data-debug-details>
            <summary>Show normalized JSON</summary>
            <pre data-debug-json>(open to load)</pre>
          </details>
        </section>
      </div>
    </section>
  `;
}

function renderActivity(activity = []) {
  // 优先用 SSE liveEvents (实时), 否则回落 snapshot activity
  const useLive = state.liveEvents.length > 0;
  const items = useLive
    ? state.liveEvents.slice(-18).reverse().map((ev) => ({
        ts: Number(ev.ts || 0),
        title: humanLiveTitle(ev),
        detail: humanLiveDetail(ev),
        key: `${ev.event}-${ev.ts}-${ev.phase || ""}`,
      }))
    : activity.slice(-14).reverse().map((a, i) => ({
        ts: a.ts, title: a.title, detail: a.detail, key: `sn-${i}-${a.ts}`,
      }));
  return `
    <section class="panel">
      <div class="section-title">
        Activity
        ${useLive ? `<span class="tiny live-tag">live</span>` : ""}
      </div>
      ${items.length ? items.map((a) => `
        <div class="activity-row" data-key="${escapeHtml(a.key)}">
          <div class="tiny mono" data-since-ts="${a.ts || ""}">${escapeHtml(a.ts ? fmtAgo(a.ts) : "—")}</div>
          <div><b>${escapeHtml(a.title)}</b><div class="paper-meta">${escapeHtml(clampText(a.detail, 140))}</div></div>
        </div>
      `).join("") : `<div class="empty">No events yet.</div>`}
    </section>
  `;
}

function humanLiveTitle(ev) {
  switch (ev.event) {
    case "attempt_start": return `${humanPhaseLabel(ev.phase)} · attempt ${ev.attempt || 1}`;
    case "attempt_end": return ev.ok ? `${humanPhaseLabel(ev.phase)} · gate passed` : `${humanPhaseLabel(ev.phase)} · gate blocked`;
    case "step": return `${humanPhaseLabel(ev.phase)} · ${ev.label || "step"}`;
    case "research_query_start": return `Search start: ${humanPhaseLabel(ev.phase)}`;
    case "research_source_result": return `${ev.source} result`;
    case "research_summary": return `Research summary`;
    case "tool_start": return `${ev.tool || "tool"} starting`;
    case "tool_end": return `${ev.tool || "tool"} finished (rc=${ev.returncode ?? "?"})`;
    case "llm_stream_start": return `LLM stream${ev.model ? ` (${ev.model})` : ""}`;
    case "llm_stream_end": return `LLM stream end`;
    case "exception": return `${humanPhaseLabel(ev.phase)} exception`;
    case "ux_warning": return `⚠ ${humanPhaseLabel(ev.phase)}`;
    case "checkpoint_start": return `${humanPhaseLabel(ev.phase)} · awaiting checkpoint`;
    case "checkpoint_end": return `${humanPhaseLabel(ev.phase)} · checkpoint ${ev.action || "done"}`;
    case "budget_exceeded": return `Budget exceeded`;
    case "prompt_loaded": return `Loaded prompt`;
    case "llm_stream_reset": return `Stream fallback`;
    default: return humanLabel(ev.event || "event");
  }
}

function humanLiveDetail(ev) {
  switch (ev.event) {
    case "attempt_end":
      const m = ev.metrics || {};
      const bits = [];
      if (ev.reason) bits.push(ev.reason);
      if (m.tokens_in || m.tokens_out) bits.push(`${(m.tokens_in || 0) + (m.tokens_out || 0)} tokens`);
      return bits.join(" · ");
    case "step": return ev.label || "";
    case "research_query_start": return ev.query || "";
    case "research_source_result": return `${ev.source}: returned ${ev.returned}, new ${ev.new_candidates}`;
    case "tool_start": return `${ev.tool}${ev.model ? ` (${ev.model})` : ""}`;
    case "tool_end": return `rc=${ev.returncode} · ${(ev.duration_s || 0).toFixed?.(1) ?? ev.duration_s}s`;
    case "llm_stream_start": return ev.model || "";
    case "llm_stream_end": return `${(ev.tokens_in || 0) + (ev.tokens_out || 0)} tokens · ${(ev.duration_s || 0).toFixed?.(1) ?? ""}s`;
    case "exception": return ev.reason || "";
    case "ux_warning": return ev.message || "";
    case "checkpoint_start": return `backend=${ev.backend || "auto"}`;
    case "checkpoint_end": return ev.user_note || "";
    case "budget_exceeded": return `${ev.kind}: used ${ev.used} / cap ${ev.cap}`;
    case "prompt_loaded": return `${ev.name || ""} (${ev.sha256_prefix || ""})`;
    default: return "";
  }
}

function renderNewRunSheet() {
  const backendOptions = state.modelBackends.length
    ? state.modelBackends
    : [
        { id: "ark", label: "Ark · multi-model", model: "deepseek-v4-pro", configured: false,
          models: ["deepseek-v4-pro", "deepseek-v4-flash", "glm-5.1", "kimi-k2.6"], recommended: true },
        { id: "deepseek", label: "DeepSeek (native)", model: "deepseek-v4-pro", configured: false,
          models: ["deepseek-v4-pro", "deepseek-v4-flash"] },
      ];
  // recommended (ark) 排第一; configured 优先
  const sortedBackends = [...backendOptions].sort((a, b) => {
    if (a.recommended && !b.recommended) return -1;
    if (!a.recommended && b.recommended) return 1;
    if (a.configured && !b.configured) return -1;
    if (!a.configured && b.configured) return 1;
    return 0;
  });
  const defaultBackend = sortedBackends.find((b) => b.configured) || sortedBackends[0];
  const defaultProvider = defaultBackend?.id || "ark";
  const defaultModels = defaultBackend?.models || [];
  const defaultModel = defaultBackend?.default_model || defaultBackend?.model || (defaultModels[0] || "");

  // 把 backend models 序列化为 data-attr, 前端 onchange 可读
  const modelsByProvider = JSON.stringify(
    Object.fromEntries(sortedBackends.map((b) => [b.id, { models: b.models || [], default: b.default_model || b.model || (b.models?.[0] || "") }]))
  );

  const modelOptions = (models, current) => models.length
    ? models.map((m) => `<option value="${escapeHtml(m)}" ${m === current ? "selected" : ""}>${escapeHtml(m)}</option>`).join("")
    : "";

  return `
    <div class="overlay" data-action="close-new-run">
      <form class="sheet" id="new-run-form" data-models='${escapeHtml(modelsByProvider)}'>
        <div class="sheet-head">
          <div>
            <div class="section-title">New run</div>
            <h2>Start from a precise research question.</h2>
          </div>
          <button class="ghost compact" type="button" data-action="close-new-run">Close</button>
        </div>
        <label>Topic<textarea name="topic" rows="3" required placeholder="e.g. Task-adaptive temperature mechanisms for contrastive learning"></textarea></label>
        <div class="form-grid">
          <label>Domain<select name="domain"><option value="ml">Machine learning</option><option value="physics">Physics</option><option value="bio">Biology</option><option value="chem">Chemistry</option></select></label>
          <label>Venue<input name="venue" value="neurips_2026_ws" pattern="[A-Za-z0-9_\\-]{1,64}" /></label>
          <label>Primary backend<select name="llm_provider" data-llm-provider>${sortedBackends.map((b) => `<option value="${escapeHtml(b.id)}" ${b.id === defaultProvider ? "selected" : ""}>${escapeHtml(b.label)}${b.recommended ? " · recommended" : ""}${b.configured ? "" : " · needs key"}</option>`).join("")}</select></label>
          <label>Model<select name="llm_model" data-llm-model>${modelOptions(defaultModels, defaultModel)}</select></label>
          <label>Reviewer<select name="critic_provider" data-critic-provider>${sortedBackends.map((b) => `<option value="${escapeHtml(b.id)}" ${b.id === defaultProvider ? "selected" : ""}>${escapeHtml(b.label)}${b.configured ? "" : " · needs key"}</option>`).join("")}<option value="auto">Auto</option><option value="openai">OpenAI-compatible</option></select></label>
          <label>Reviewer model<select name="critic_model" data-critic-model>${modelOptions(defaultModels, defaultModel === "deepseek-v4-pro" && defaultModels.includes("glm-5.1") ? "glm-5.1" : defaultModel)}</select></label>
          <label>Effort<select name="effort"><option value="lite">lite</option><option value="balanced" selected>balanced</option><option value="deep">deep</option><option value="beast">beast</option></select></label>
          <label>Mode<select name="mode"><option value="auto">auto</option><option value="scope">scope</option><option value="copilot">copilot</option><option value="review">review</option><option value="discuss">discuss</option></select></label>
          <label>Data<select name="data_mode"><option value="synthetic">synthetic</option><option value="real">real</option></select></label>
          <label>Writing<select name="writing"><option value="pro" selected>pro</option><option value="flash">flash</option></select></label>
        </div>
        <div class="sheet-estimate" data-cost-estimate>
          <span class="sheet-estimate-label tiny mono">Estimated cost</span>
          <span class="sheet-estimate-value mono" data-cost-value>${fmtUsdRange(estimateRunCostRange(defaultProvider, "balanced"))}</span>
          <span class="sheet-estimate-hint tiny">based on observed effort + provider rates · actual usage may differ</span>
        </div>
        <div class="sheet-actions">
          <button class="primary inline" type="submit">Start run</button>
          <span class="tiny">${sortedBackends.map((b) => `${b.label}: ${b.configured ? "configured" : "needs key"}`).join(" · ")}</span>
        </div>
        <div class="sheet-error" data-sheet-error></div>
      </form>
    </div>
  `;
}

function formatMetricValue(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  if (Math.abs(n) >= 1000) return n.toLocaleString();
  if (Number.isInteger(n)) return String(n);
  return n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

async function dispatchAction(action, runId, sourceEl) {
  if (!action) return;

  if (action === "toggle-phase") {
    const id = sourceEl?.dataset?.phaseId;
    if (!id) return;
    // 标记用户已手动操作 (用 "!id" 哨兵) — 这样 running phase 用户 collapse 后不会被默认逻辑覆盖
    state.expandedPhases.add(`!${id}`);
    if (state.expandedPhases.has(id)) state.expandedPhases.delete(id);
    else state.expandedPhases.add(id);
    render({ force: true });
    return;
  }
  if (action.startsWith("open_tab:")) {
    state.activeTab = action.slice("open_tab:".length);
    render({ force: true });
    return;
  }
  if (action === "tab-evidence") { state.activeTab = "evidence"; render({ force: true }); return; }
  if (action === "tab-artifacts") { state.activeTab = "artifacts"; render({ force: true }); return; }
  if (action === "refresh") { refresh({ soft: true }); return; }
  if (action === "open-new-run" || action === "open_new_run") {
    state.newRunOpen = true;
    render({ force: true });
    return;
  }
  if (action === "close-new-run") {
    state.newRunOpen = false;
    render({ force: true });
    return;
  }
  if (action === "toggle-sidebar") {
    state.sidebarOpen = !state.sidebarOpen;
    render({ force: true });
    return;
  }
  if (action === "open_log") {
    const url = state.runState?.runtime?.log_url;
    if (url) window.open(url, "_blank", "noopener");
    return;
  }
  if (action === "stop_run" || action === "pause_run") {
    // Lemma 风格: 弹 confirm dialog 而不是用 native confirm()
    const id = runId || state.runState?.run?.run_id || state.activeRunId;
    if (!id) return;
    state.pauseDialog = true;
    state.pendingPauseRunId = id;
    render({ force: true });
    return;
  }
  if (action === "cancel-pause") {
    state.pauseDialog = false;
    state.pendingPauseRunId = "";
    render({ force: true });
    return;
  }
  if (action === "confirm-pause") {
    const id = state.pendingPauseRunId;
    state.pauseDialog = false;
    state.pendingPauseRunId = "";
    if (!id) { render({ force: true }); return; }
    state.busyAction = "pause_run";
    render({ force: true });
    try {
      await api.post(`/api/runs/${encodeURIComponent(id)}/stop`, {});
      await refresh({ soft: true });
    } catch (err) {
      state.error = err.message || String(err);
    } finally {
      state.busyAction = "";
      render({ force: true });
    }
    return;
  }
  if (action === "dismiss-connection-lost") {
    state.connectionLost = false;
    render({ force: true });
    return;
  }
  if (action === "sidebar-show-all") {
    state.sidebarShowAll = true;
    render({ force: true });
    return;
  }
  if (action === "sidebar-show-less") {
    state.sidebarShowAll = false;
    render({ force: true });
    return;
  }
  if (action === "open-detail") {
    const phaseId = sourceEl?.dataset?.phaseId;
    const attemptN = sourceEl?.dataset?.attemptN;
    const callIdx = sourceEl?.dataset?.callIdx;
    if (!phaseId || attemptN == null || callIdx == null) return;
    state.detailDrawer = {
      phaseId,
      attemptN: Number(attemptN),
      callIdx: Number(callIdx),
    };
    state.detailLlmCall = null;
    state.detailLlmCallLoading = false;
    // 若是 LLM call, 试着拉 _llm_calls/<phase 内累积 idx>.json
    const tl = state.phaseTimeline.get(phaseId);
    const calls = tl?._cachedCalls?.[`a${Number(attemptN)}`] || [];
    const call = calls[Number(callIdx)];
    if (call?.kind === "llm" && state.activeRunId && !state.activeRunId.startsWith("worker:")) {
      // 该 phase 内 LLM call 全局 idx = 该 phase 之前所有 attempt 里 LLM 调用累积数 + 本 attempt 里 LLM 调用 idx
      let llmGlobalIdx = 0;
      for (const att of tl?.attempts || []) {
        const aCalls = tl._cachedCalls?.[`a${att.n}`] || [];
        for (let i = 0; i < aCalls.length; i++) {
          if (att.n < Number(attemptN) || (att.n === Number(attemptN) && i < Number(callIdx))) {
            if (aCalls[i]?.kind === "llm") llmGlobalIdx++;
          }
        }
      }
      const padded = String(llmGlobalIdx).padStart(4, "0");
      const url = `/api/runs/${encodeURIComponent(state.activeRunId)}/artifacts/${encodeURIComponent(phaseId)}/_llm_calls/${padded}.json`;
      state.detailLlmCallLoading = true;
      render({ force: true });
      fetch(url, { cache: "no-store" })
        .then((r) => r.ok ? r.json() : null)
        .then((data) => {
          state.detailLlmCallLoading = false;
          state.detailLlmCall = data;
          // 仅当 drawer 仍是同一个 call 时才 re-render
          if (state.detailDrawer?.phaseId === phaseId
              && state.detailDrawer?.attemptN === Number(attemptN)
              && state.detailDrawer?.callIdx === Number(callIdx)) {
            render({ force: true });
          }
        })
        .catch(() => { state.detailLlmCallLoading = false; });
      return;
    }
    render({ force: true });
    return;
  }
  if (action === "open-phase-files") {
    const phaseId = sourceEl?.dataset?.phaseId;
    if (!phaseId || !state.activeRunId || state.activeRunId.startsWith("worker:")) return;
    state.detailDrawer = { mode: "phase-files", phaseId };
    state.detailArtifact = null;
    state.detailArtifactPath = "";
    state.detailPhaseFiles = null;
    render({ force: true });
    fetch(`/api/runs/${encodeURIComponent(state.activeRunId)}/phases/${encodeURIComponent(phaseId)}/files`, { cache: "no-store" })
      .then((r) => r.ok ? r.json() : { files: [] })
      .then((data) => {
        if (state.detailDrawer?.mode !== "phase-files" || state.detailDrawer?.phaseId !== phaseId) return;
        state.detailPhaseFiles = data.files || [];
        render({ force: true });
      })
      .catch(() => { state.detailPhaseFiles = []; render({ force: true }); });
    return;
  }
  if (action === "open-phase-file") {
    const filePath = sourceEl?.dataset?.filePath;
    if (!filePath || !state.activeRunId || state.activeRunId.startsWith("worker:")) return;
    state.detailArtifact = "";
    state.detailArtifactPath = filePath;
    render({ force: true });
    fetch(`/api/runs/${encodeURIComponent(state.activeRunId)}/artifacts/${filePath}`, { cache: "no-store" })
      .then((r) => r.ok ? r.text() : "")
      .then((text) => {
        if (state.detailArtifactPath !== filePath) return;
        // 截断 100KB 防止 UI 卡
        state.detailArtifact = text.length > 100_000 ? text.slice(0, 100_000) + "\n\n... [truncated, file too large] ..." : text;
        render({ force: true });
      })
      .catch(() => { state.detailArtifact = "(failed to load)"; render({ force: true }); });
    return;
  }
  if (action === "back-to-phase-files") {
    state.detailArtifact = null;
    state.detailArtifactPath = "";
    render({ force: true });
    return;
  }
  if (action === "open-worker-log") {
    if (!state.runState?.runtime?.log_url) return;
    state.detailDrawer = { mode: "log", subtitle: state.runState.runtime.log_url };
    state.detailLog = null;
    render({ force: true });
    fetch(state.runState.runtime.log_url + "?tail=500", { cache: "no-store" })
      .then((r) => r.ok ? r.text() : "")
      .then((text) => {
        if (state.detailDrawer?.mode !== "log") return;
        state.detailLog = text;
        render({ force: true });
      })
      .catch(() => { state.detailLog = "(failed to load)"; render({ force: true }); });
    return;
  }
  if (action === "close-detail") {
    // 关 drawer 但点 overlay 时检查点击的是 overlay 本身 (不是 drawer 内部)
    if (sourceEl?.classList?.contains("drawer") || sourceEl?.closest?.(".drawer")) {
      if (!sourceEl?.classList?.contains("drawer-back")
          && !sourceEl?.classList?.contains("drawer-overlay")) return;
    }
    state.detailDrawer = null;
    state.detailLlmCall = null;
    state.detailLlmCallLoading = false;
    state.detailArtifact = null;
    state.detailArtifactPath = "";
    state.detailPhaseFiles = null;
    state.detailLog = null;
    render({ force: true });
    return;
  }
  if (action === "archive_run") {
    const id = runId || state.runState?.run?.run_id || state.activeRunId;
    if (!id) return;
    if (!confirm("Archive this run? It will be hidden from the run list. Artifacts remain on disk.")) return;
    state.busyAction = "archive_run";
    render({ force: true });
    try {
      await api.del(`/api/runs/${encodeURIComponent(id)}`);
      if (state.activeRunId === id) {
        state.activeRunId = "";
        localStorage.removeItem("ai4s.activeRunId");
      }
      await refresh({ soft: false });
    } catch (err) {
      state.error = err.message || String(err);
    } finally {
      state.busyAction = "";
      render({ force: true });
    }
    return;
  }
  console.warn("Unknown action:", action);
}

function bindEvents() {
  // sidebar 搜索: 不触发整页 render, 只重渲 .side-rows
  const searchInput = document.querySelector("[data-sidebar-search]");
  if (searchInput) {
    searchInput.addEventListener("input", (e) => {
      state.sidebarQuery = e.target.value;
      // partial re-render sidebar list
      const list = document.querySelector(".side-list");
      if (list) {
        // 用 outerHTML 替换 (保留焦点在 input 上)
        const pos = e.target.selectionStart;
        const newHtml = renderRunList();
        list.outerHTML = newHtml;
        // 重新拿 input + 还原焦点 + 重新绑定
        const newInput = document.querySelector("[data-sidebar-search]");
        if (newInput) {
          newInput.focus();
          try { newInput.setSelectionRange(pos, pos); } catch {}
        }
        bindEvents();
      }
    });
  }
  document.querySelectorAll("[data-run-id]").forEach((button) => {
    if (button.dataset.action) return;
    button.addEventListener("click", () => {
      const nextId = button.dataset.runId || "";
      if (nextId === state.activeRunId) return;
      state.activeRunId = nextId;
      state.sidebarOpen = false;
      state.runState = null;
      state.liveEvents = [];
      state.liveActivity = null;
      state.phaseTimeline = new Map();
      state.phaseOrder = [];
      state.livePeek = new Map();
      state.expandedPhases = new Set();
      localStorage.setItem("ai4s.activeRunId", state.activeRunId);
      disconnectSSE();
      refresh({ soft: true, switchedRun: true });
    });
  });
  document.querySelectorAll("[data-tab]").forEach((button) => {
    button.addEventListener("click", () => {
      state.activeTab = button.dataset.tab;
      render({ force: true });
    });
  });
  document.querySelectorAll("[data-action]").forEach((el) => {
    el.addEventListener("click", (event) => {
      if (el.tagName === "A") return;
      const action = el.dataset.action;
      if (action === "close-new-run") {
        if (event.target !== el && el.classList.contains("overlay")) return;
      }
      event.preventDefault();
      event.stopPropagation();
      dispatchAction(action, el.dataset.runId, el);
    });
  });
  document.querySelectorAll("details[data-debug-details]").forEach((d) => {
    d.addEventListener("toggle", () => {
      if (!d.open) return;
      const pre = d.querySelector("[data-debug-json]");
      if (pre && !pre.dataset.filled) {
        try {
          pre.textContent = JSON.stringify(state.runState, null, 2);
          pre.dataset.filled = "1";
        } catch (err) {
          pre.textContent = `(failed to serialize: ${err.message})`;
        }
      }
    });
  });
  const form = document.querySelector("#new-run-form");
  if (form) {
    form.addEventListener("click", (event) => event.stopPropagation());
    // primary / critic provider 切换 → 联动 model select 选项
    let modelsByProvider = {};
    try { modelsByProvider = JSON.parse(form.dataset.models || "{}"); } catch {}
    const updateModelSelect = (providerSel, modelSel) => {
      const provider = providerSel.value;
      const cfg = modelsByProvider[provider];
      if (!cfg) return;
      const current = modelSel.value;
      const opts = (cfg.models || []).map((m) =>
        `<option value="${m}"${m === current || m === cfg.default ? " selected" : ""}>${m}</option>`
      ).join("");
      modelSel.innerHTML = opts || `<option value="">(default)</option>`;
    };
    const primaryProvSel = form.querySelector("[data-llm-provider]");
    const primaryModelSel = form.querySelector("[data-llm-model]");
    const criticProvSel = form.querySelector("[data-critic-provider]");
    const criticModelSel = form.querySelector("[data-critic-model]");
    const effortSel = form.querySelector("select[name='effort']");
    const costEl = form.querySelector("[data-cost-value]");
    const updateCostEstimate = () => {
      if (!costEl) return;
      const range = estimateRunCostRange(primaryProvSel?.value || "ark", effortSel?.value || "balanced");
      costEl.textContent = fmtUsdRange(range);
    };
    if (primaryProvSel && primaryModelSel) {
      primaryProvSel.addEventListener("change", () => {
        updateModelSelect(primaryProvSel, primaryModelSel);
        updateCostEstimate();
      });
    }
    if (criticProvSel && criticModelSel) {
      criticProvSel.addEventListener("change", () => updateModelSelect(criticProvSel, criticModelSel));
    }
    if (effortSel) effortSel.addEventListener("change", updateCostEstimate);
    updateCostEstimate();
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const data = Object.fromEntries(new FormData(form).entries());
      const selected = state.modelBackends.find((b) => b.id === data.llm_provider);
      const errEl = form.querySelector("[data-sheet-error]");
      if (errEl) errEl.textContent = "";
      if (selected && !selected.configured) {
        if (errEl) errEl.textContent = `${selected.label} is not configured. Add its key to the ZAR .env first.`;
        return;
      }
      const submit = form.querySelector("button[type='submit']");
      submit.disabled = true;
      submit.textContent = "Starting…";
      try {
        await api.post("/api/runs", data);
        state.newRunOpen = false;
        await refresh({ soft: false });
      } catch (err) {
        if (errEl) errEl.textContent = err.message || String(err);
        submit.disabled = false;
        submit.textContent = "Start run";
      }
    });
  }
}

refresh();
startSystemPoll();
// Esc 关闭 drawer / pause dialog / new run sheet
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (state.detailDrawer) { state.detailDrawer = null; render({ force: true }); return; }
  if (state.pauseDialog) { state.pauseDialog = false; render({ force: true }); return; }
  if (state.newRunOpen) { state.newRunOpen = false; render({ force: true }); return; }
});  // /api/system 每 5s, 更新 sidebar status bar (CPU/MEM/GPU)
// SSE 接管后我们只用 polling 周期刷新 runs list (在 connectSSE 内启动 15s 间隔)
// 旧的 5s 全量轮询已废弃 — 只在 SSE 失效时由 startFallbackPolling 启用
window.addEventListener("beforeunload", disconnectSSE);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !state.liveConnected && state.activeRunId
      && !state.activeRunId.startsWith("worker:")) {
    connectSSE(state.activeRunId);
  }
});
