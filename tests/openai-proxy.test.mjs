import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MOCK_CLI = path.join(ROOT, "tests", "support", "mock-cli.mjs");

test("OpenAI proxy helpers: compact tools contract, tool_calls parsing, and stateful prefix matching", async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, "bin", "gemini-app-openai-proxy.mjs")).href);

  assert.equal(mod.resolveModelSpec("gemini-app/gemini-4-neon:high").cliArg, "neon");
  assert.equal(mod.resolveEffort({ model: "gemini-4-neon:high" }), "high");
  assert.equal(mod.resolveEffort({ reasoning_effort: "low" }), "low");

  const tools = [
    {
      type: "function",
      function: {
        name: "read",
        description: "Read a file from disk",
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, offset: { type: "number" } },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "edit",
        description: "Edit exact text in a file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, oldText: { type: "string" }, newText: { type: "string" } },
          required: ["path", "oldText", "newText"],
        },
      },
    },
  ];

  const contract = mod.formatCompactToolsContract(tools);
  assert.match(contract, /- read\(path\*:string, offset:number\)/);
  assert.match(contract, /- edit\(path\*:string, oldText\*:string, newText\*:string\)/);

  const parsedTc = mod.parseModelToolCalls('```json\n{"tool_calls":[{"name":"read","arguments":{"path":"README.md"}}]}\n```', tools);
  assert.equal(parsedTc.kind, "tool_calls");
  assert.equal(parsedTc.toolCalls.length, 1);
  assert.equal(parsedTc.toolCalls[0].function.name, "read");
  assert.deepEqual(JSON.parse(parsedTc.toolCalls[0].function.arguments), { path: "README.md" });

  // Unknown tool names are ignored
  const unknownTc = mod.parseModelToolCalls('```json\n{"tool_calls":[{"name":"not_registered","arguments":{}}]}\n```', tools);
  assert.equal(unknownTc.kind, "text");

  // Stateful prefix matching across multi-turn Pi conversation
  const m1 = [
    { role: "system", content: "You are Pi." },
    { role: "user", content: "Read README.md" },
  ];
  const assistant1 = {
    role: "assistant",
    content: null,
    tool_calls: parsedTc.toolCalls,
  };
  const stored = [
    {
      chatId: "c_pi_001",
      modelId: "gemini-4-hydrogen",
      searchHint: "Read README.md",
      fingerprints: [...m1.map(mod.fingerprintMessage), mod.fingerprintMessage(assistant1)],
      at: Date.now(),
    },
  ];
  const m2 = [
    ...m1,
    { role: "assistant", content: "", tool_calls: parsedTc.toolCalls },
    { role: "tool", tool_call_id: parsedTc.toolCalls[0].id, name: "read", content: "# Hello Pi" },
  ];
  const match = mod.matchSessionByPrefix(stored, m2, "gemini-4-hydrogen");
  assert.ok(match);
  assert.equal(match.session.chatId, "c_pi_001");
  assert.equal(match.startIdx, 3);

  const delta = mod.renderMessagesSlice(m2, match.startIdx, tools, false);
  assert.match(delta, /\[TOOL RESULT: read/);
  assert.match(delta, /# Hello Pi/);
  assert.doesNotMatch(delta, /You are Pi\./);
});

test("OpenAI proxy HTTP server serves /health, /v1/models, and streaming /v1/chat/completions", async () => {
  if (process.platform === "win32") return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-gemini-oai-test-"));
  try {
    process.env.GEMINI_APP_CLI = MOCK_CLI;
    process.env.GEMINI_APP_STATE_DIR = tmpDir;
    process.env.GEMINI_APP_OPENAI_SESSIONS = path.join(tmpDir, "openai-sessions.json");
    process.env.GEMINI_APP_LOCK_FILE = path.join(tmpDir, "window.lock");
    process.env.MOCK_CLI_MODE = "echo";

    const mod = await import(`${path.join(ROOT, "bin", "gemini-app-openai-proxy.mjs")}?t=${Date.now()}`);
    const server = mod.createProxyServer();
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;

    try {
      const h = await fetch(`${base}/health`).then((r) => r.json());
      assert.equal(h.ok, true);

      const ml = await fetch(`${base}/v1/models`).then((r) => r.json());
      assert.equal(ml.object, "list");
      assert.equal(ml.data.length, 4);

      const sseRes = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-4-hydrogen",
          stream: true,
          messages: [{ role: "user", content: "Ping Pi Proxy" }],
        }),
      });
      assert.equal(sseRes.status, 200);
      const sseText = await sseRes.text();
      assert.match(sseText, /Ping Pi Proxy/);
      assert.match(sseText, /data: \[DONE\]/);

      // Second independent session rotates to acc2@gmail.com via round-robin
      const r2 = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-4-hydrogen",
          stream: false,
          messages: [{ role: "user", content: "Second independent session" }],
        }),
      }).then((r) => r.json());
      assert.match(r2.choices[0].message.content, /Second independent session/);

      const hAfter = await fetch(`${base}/health`).then((r) => r.json());
      assert.equal(hAfter.pool.accounts.length, 2);
      assert.equal(hAfter.pool.accounts.find((a) => a.email === "acc1@gmail.com").turns, 1);
      assert.equal(hAfter.pool.accounts.find((a) => a.email === "acc2@gmail.com").turns, 1);

      // Rate-limit failover: when acc1 hits limit, proxy transparently fails over to acc2
      process.env.MOCK_CLI_RATE_LIMIT_ACCOUNT = "acc1@gmail.com";
      try {
        const r3 = await fetch(`${base}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "gemini-4-neon",
            stream: false,
            messages: [{ role: "user", content: "Failover test message" }],
          }),
        }).then((r) => r.json());
        assert.match(r3.choices[0].message.content, /Failover test message/);
        const hFailover = await fetch(`${base}/health`).then((r) => r.json());
        assert.equal(hFailover.pool.accounts.find((a) => a.email === "acc1@gmail.com").inCooldown, true);
        assert.equal(hFailover.pool.accounts.find((a) => a.email === "acc2@gmail.com").turns, 2);
      } finally {
        delete process.env.MOCK_CLI_RATE_LIMIT_ACCOUNT;
      }
    } finally {
      server.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
