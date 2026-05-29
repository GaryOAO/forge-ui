/**
 * L5 Ai4S server.js contract test.
 *
 * 启 server.js 指向 fake_zar fixture, 断言:
 *  - Host 校验 (DNS rebinding 防御)
 *  - /api/runs schema
 *  - /api/runs/:id/state 完整 contract
 *  - intervention.actions 为 {label, action} 对象 (不是 string[])
 *  - 5 个 audit 全部出现
 *  - 路径穿越被拒
 *  - DELETE archive + 复跑能 hide archived run
 *
 * Run:  node --test tests/server.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve as pathResolve, join } from "node:path";
import { existsSync, unlinkSync, mkdtempSync, cpSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import http from "node:http";

// Node fetch 禁止设 Host header (forbidden name); 用 raw http.request 才能改 Host
function rawRequest({ host, path, method = "GET", port = PORT, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port, path, method,
      headers: { Host: host, "content-type": "application/json" },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO = pathResolve(__dirname, "..");
const FIXTURE_ZAR = join(__dirname, "fixtures", "fake_zar");
const SERVER_JS = join(REPO, "server.js");
const PORT = 18900 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;

let server;
let workZAR;

function startServer(zarRoot) {
  const proc = spawn("node", [SERVER_JS], {
    env: { ...process.env, PORT: String(PORT), ZAR_ROOT: zarRoot, NODE_ENV: "test" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (c) => process.stderr.write(`[server.stdout] ${c}`));
  proc.stderr.on("data", (c) => process.stderr.write(`[server.stderr] ${c}`));
  return proc;
}

async function waitReady(timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {
      // not yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not become ready");
}

async function getJSON(path, opts = {}) {
  const r = await fetch(`${BASE}${path}`, opts);
  if (!r.ok && !opts.allowFail) {
    throw new Error(`${path} → ${r.status} ${r.statusText}`);
  }
  return { status: r.status, json: r.status !== 204 ? await r.json().catch(() => ({})) : {} };
}

test("setup: start server with fixture ZAR_ROOT", async () => {
  // 拷一份 fixture 到临时目录 (因为我们会写 .ai4s_archived, 不污染原 fixture)
  workZAR = mkdtempSync(join(tmpdir(), "ai4s-test-zar-"));
  cpSync(FIXTURE_ZAR, workZAR, { recursive: true });
  server = startServer(workZAR);
  await waitReady();
});

test("Host header validation: non-local rejected", async () => {
  const r = await rawRequest({ host: "evil.example.com", path: "/api/health" });
  assert.strictEqual(r.status, 403);
});

test("Host header validation: localhost accepted", async () => {
  const r = await rawRequest({ host: `127.0.0.1:${PORT}`, path: "/api/health" });
  assert.strictEqual(r.status, 200);
  const d = JSON.parse(r.body);
  assert.strictEqual(d.ok, true);
  assert.ok("model_backends" in d);
  assert.ok("stalled_threshold_s" in d);
  assert.ok("recent_year_min" in d);
});

test("/api/runs lists the fixture run", async () => {
  const { json } = await getJSON("/api/runs");
  assert.ok(Array.isArray(json.runs));
  assert.ok(json.runs.length >= 1);
  const run = json.runs.find((r) => r.run_id === "run_a");
  assert.ok(run, "fixture run_a not in runs list");
  assert.strictEqual(run.topic, "task-adaptive temperature for InfoNCE");
  assert.strictEqual(run.domain, "ml");
  assert.strictEqual(run.venue, "neurips_2026_ws");
  assert.ok(run.phase_progress);
  assert.strictEqual(typeof run.phase_progress.done, "number");
  assert.strictEqual(typeof run.phase_progress.total, "number");
});

test("/api/runs/:id/state full contract", async () => {
  const { json: s } = await getJSON("/api/runs/run_a/state");
  // 顶级字段
  for (const k of ["run", "runtime", "controls", "current_work",
                    "intervention", "pipeline", "risks", "literature",
                    "evidence", "review", "artifacts", "activity"]) {
    assert.ok(k in s, `missing top-level: ${k}`);
  }

  // run
  assert.strictEqual(s.run.run_id, "run_a");
  assert.ok(typeof s.run.estimated_cost_usd === "number" || s.run.estimated_cost_usd === null);
  assert.ok(s.run.token_usage && typeof s.run.token_usage.input === "number");
  assert.ok(s.run.status, "run.status missing");

  // pipeline: 8 entries (P1-P6 + audit + p5b_revision)
  assert.strictEqual(s.pipeline.length, 8);
  const expectedIds = ["p1_ideation", "p2_litreview", "p3_expdesign",
                       "p4_execution", "audit", "p5_writing", "p6_review", "p5b_revision"];
  for (const id of expectedIds) {
    assert.ok(s.pipeline.find((p) => p.id === id), `pipeline missing ${id}`);
  }
  // revision state shape (Lemma-style closed-loop UI)
  assert.ok(s.revision, "revision object missing");
  assert.ok("rounds_used" in s.revision);
  assert.ok("max_rounds" in s.revision);
  assert.ok("accept_with_limitations" in s.revision);

  // controls
  assert.ok("can_stop" in s.controls);
  assert.ok("can_archive" in s.controls);

  // runtime
  assert.ok("worker_alive" in s.runtime);
  assert.ok("stalled_threshold_s" in s.runtime);

  // literature
  assert.ok(typeof s.literature.candidate_count === "number");
  assert.ok(typeof s.literature.selected_count === "number");
  assert.ok(typeof s.literature.recent_min_year === "number");

  // evidence
  assert.ok(Array.isArray(s.evidence.audits));
  assert.strictEqual(s.evidence.audits.length, 5,
    `audits should list 5 entries, got ${s.evidence.audits.length}`);

  // artifacts
  const meta = s.artifacts.find((a) => a.id === "meta");
  assert.ok(meta && meta.exists);
  const paperTex = s.artifacts.find((a) => a.id === "paper_tex");
  assert.ok(paperTex && paperTex.exists);
});

test("intervention.actions are {label, action} objects (contract fix)", async () => {
  // 把 fixture 改造成一个 stalled run 来逼出 intervention
  // run_a 没 worker, last_event ts=1714xxx 远在过去 → 会被判 stalled
  const { json: s } = await getJSON("/api/runs/run_a/state");
  if (s.intervention) {
    assert.ok(Array.isArray(s.intervention.actions));
    for (const a of s.intervention.actions) {
      assert.strictEqual(typeof a, "object");
      assert.ok("action" in a, `action missing in ${JSON.stringify(a)}`);
      assert.ok("label" in a, `label missing in ${JSON.stringify(a)}`);
    }
  }
});

test("/api/runs lists 5 audit rows in evidence.audits", async () => {
  const { json: s } = await getJSON("/api/runs/run_a/state");
  const auditIds = s.evidence.audits.map((a) => a.id).sort();
  assert.deepStrictEqual(auditIds, [
    "citation_audit", "claim_evidence", "domain_verifier", "kill_argument", "paper_claim_audit",
  ].sort());
});

test("path traversal blocked", async () => {
  const r1 = await fetch(`${BASE}/api/runs/..%2F..%2Fetc%2Fpasswd/state`);
  assert.strictEqual(r1.status, 404);
  const r2 = await fetch(`${BASE}/api/runs/run_a/artifacts/..%2F..%2Fmeta.json`);
  assert.ok([403, 404].includes(r2.status), `expected 403/404, got ${r2.status}`);
});

test("static file serving", async () => {
  const r = await fetch(`${BASE}/`);
  assert.strictEqual(r.status, 200);
  assert.ok((r.headers.get("content-type") || "").includes("text/html"));
});

test("invalid POST /api/runs is rejected", async () => {
  const r = await fetch(`${BASE}/api/runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ topic: "x", domain: "INVALID_DOMAIN" }),
  });
  assert.strictEqual(r.status, 400);
  const d = await r.json();
  assert.ok(d.error.includes("domain"));
});

test("missing topic returns 400", async () => {
  const r = await fetch(`${BASE}/api/runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ domain: "ml" }),
  });
  assert.strictEqual(r.status, 400);
});

test("oversize body rejected", async () => {
  // server 用 req.destroy() 中断, fetch 会抛 SocketError - 也算合法拒绝
  const huge = "a".repeat(300_000);
  try {
    const r = await fetch(`${BASE}/api/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topic: huge }),
    });
    // 如果没抛, status 必须是 400/413
    assert.ok([400, 413].includes(r.status), `expected 400/413/socket-close, got ${r.status}`);
  } catch (err) {
    // fetch failed (cause: SocketError) 是合法: server destroy 了 socket
    const causeStr = String(err.cause || err);
    assert.ok(
      err.message === "fetch failed" ||
      /closed|reset|broken|socket/i.test(causeStr),
      `expected socket close error, got message=${err.message} cause=${causeStr}`,
    );
  }
});

// ============ SSE 实时流契约测试 ============

function parseSSE(body) {
  const events = [];
  for (const block of body.split(/\n\n/)) {
    if (!block.trim()) continue;
    const lines = block.split("\n");
    let name = "message";
    const dataLines = [];
    for (const line of lines) {
      if (line.startsWith(":")) continue;  // comment / heartbeat
      if (line.startsWith("event:")) name = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length) {
      const raw = dataLines.join("\n");
      let data;
      try { data = JSON.parse(raw); } catch { data = raw; }
      events.push({ event: name, data });
    }
  }
  return events;
}

test("SSE: /api/runs/:id/stream sends snapshot on connect", async () => {
  // 用 raw http 因为 fetch 没法控制响应读到一半就关闭
  const events = await new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port: PORT,
      path: "/api/runs/run_a/stream",
      method: "GET",
      headers: { Accept: "text/event-stream" },
    }, (res) => {
      assert.strictEqual(res.statusCode, 200);
      const ct = res.headers["content-type"] || "";
      assert.ok(ct.includes("text/event-stream"), `bad content-type: ${ct}`);
      assert.strictEqual(res.headers["cache-control"], "no-cache, no-transform");
      let buf = "";
      let collected = [];
      res.on("data", (c) => {
        buf += c.toString("utf8");
        // 一旦读到第一个 snapshot 就够了
        if (buf.includes("event: snapshot") && buf.includes("\n\n")) {
          collected = parseSSE(buf);
          req.destroy();
          resolve(collected);
        }
      });
      res.on("error", reject);
    });
    req.on("error", (err) => {
      if (collected && collected.length) return;  // already done
      reject(err);
    });
    req.end();
    setTimeout(() => { req.destroy(); resolve([]); }, 3000);
    let collected;
  });

  assert.ok(events.length > 0, "no SSE events received");
  const snapshot = events.find((e) => e.event === "snapshot");
  assert.ok(snapshot, "no snapshot event in initial frames");
  assert.ok(snapshot.data.run, "snapshot missing .run");
  assert.strictEqual(snapshot.data.run.run_id, "run_a");
  assert.ok(Array.isArray(snapshot.data.pipeline));
});

test("SSE: events.jsonl append → 'events' SSE pushed", async () => {
  // 1) 建立 SSE 连接
  const collected = [];
  let closeReq;
  const sseDone = new Promise((resolve) => {
    const req = http.request({
      host: "127.0.0.1", port: PORT,
      path: "/api/runs/run_a/stream",
      method: "GET",
    }, (res) => {
      let buf = "";
      res.on("data", (c) => {
        buf += c.toString("utf8");
        // 每次有完整 frame 就解析
        const frames = buf.split(/\n\n/);
        buf = frames.pop() || "";  // 末尾不完整
        for (const f of frames) {
          if (!f.trim()) continue;
          const parsed = parseSSE(f + "\n\n");
          for (const p of parsed) collected.push(p);
        }
        // 收到至少 snapshot + events 后退出
        if (collected.some((e) => e.event === "events")) {
          req.destroy();
          resolve();
        }
      });
    });
    closeReq = () => req.destroy();
    req.on("error", () => resolve());
    req.end();
    setTimeout(() => { closeReq?.(); resolve(); }, 3500);
  });

  // 2) 等 server 写完 snapshot
  await new Promise((r) => setTimeout(r, 300));

  // 3) append 一条事件到 events.jsonl
  const { appendFileSync } = await import("node:fs");
  const ev = {
    phase: "p2_litreview",
    ts: Date.now() / 1000,
    event: "research_query_start",
    query: "real-time contrastive learning",
    index: 1,
    total: 3,
  };
  appendFileSync(
    join(workZAR, "artifacts", "run_a", "events.jsonl"),
    JSON.stringify(ev) + "\n",
  );

  // 4) 等 server tail 推送 (~ 250ms)
  await sseDone;

  const eventsFrame = collected.find((e) => e.event === "events");
  assert.ok(eventsFrame, `no events SSE frame, collected: ${collected.map(e => e.event).join(",")}`);
  assert.ok(Array.isArray(eventsFrame.data), "events.data not array");
  const pushed = eventsFrame.data.find((e) => e.event === "research_query_start");
  assert.ok(pushed, "appended event not delivered");
  assert.strictEqual(pushed.query, "real-time contrastive learning");
});

test("SSE: attempt_end appended → 'state' SSE rebuilt", async () => {
  const collected = [];
  const sseDone = new Promise((resolve) => {
    const req = http.request({
      host: "127.0.0.1", port: PORT,
      path: "/api/runs/run_a/stream",
      method: "GET",
    }, (res) => {
      let buf = "";
      res.on("data", (c) => {
        buf += c.toString("utf8");
        const frames = buf.split(/\n\n/);
        buf = frames.pop() || "";
        for (const f of frames) {
          if (!f.trim()) continue;
          for (const p of parseSSE(f + "\n\n")) collected.push(p);
        }
        if (collected.some((e) => e.event === "state")) {
          req.destroy();
          resolve();
        }
      });
    });
    req.on("error", () => resolve());
    req.end();
    setTimeout(() => { req.destroy(); resolve(); }, 3500);
  });

  await new Promise((r) => setTimeout(r, 300));

  const { appendFileSync } = await import("node:fs");
  appendFileSync(
    join(workZAR, "artifacts", "run_a", "events.jsonl"),
    JSON.stringify({
      phase: "p4_execution",
      ts: Date.now() / 1000,
      event: "attempt_end",
      attempt: 1,
      ok: true,
      reason: "ok",
      elapsed: 5.0,
      metrics: { tokens_in: 50, tokens_out: 30, returncode: 0, n_metric_keys: 4, n_figures: 1 },
    }) + "\n",
  );

  await sseDone;

  // 应当有 events + state
  const stateFrames = collected.filter((e) => e.event === "state");
  assert.ok(stateFrames.length >= 1, `expected state frame; got: ${collected.map(e=>e.event)}`);
  assert.ok(stateFrames[0].data.run, "state frame missing .run");
});

test("DELETE archives terminal run", async () => {
  // run_a 没 worker, 30 分钟未更新 → 应该是 stalled, 属于 terminal
  const r = await fetch(`${BASE}/api/runs/run_a`, { method: "DELETE" });
  const bodyText = await r.text();
  assert.strictEqual(r.status, 200, `archive failed: ${r.status} ${bodyText}`);
  const d = JSON.parse(bodyText);
  assert.strictEqual(d.archived, true);

  // archive marker 文件应已写
  const marker = join(workZAR, "artifacts", "run_a", ".ai4s_archived");
  assert.ok(existsSync(marker), "archive marker should exist");

  // 再 list 时 run_a 应消失
  const { json } = await getJSON("/api/runs");
  assert.ok(!json.runs.find((r) => r.run_id === "run_a"),
    "archived run should be hidden from /api/runs");

  // 直接 GET state 应 404
  const r2 = await fetch(`${BASE}/api/runs/run_a/state`);
  assert.strictEqual(r2.status, 404);
});

test("teardown: stop server + cleanup tmp", async () => {
  if (server) {
    server.kill();
    await new Promise((r) => setTimeout(r, 200));
  }
  if (workZAR && existsSync(workZAR)) {
    rmSync(workZAR, { recursive: true, force: true });
  }
});
