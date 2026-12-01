import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const ACP_SCRIPT = path.join(ROOT, "bin", "gemini-app-acp.mjs");
const MOCK_CLI = path.join(HERE, "support", "mock-cli.mjs");

function startAcp(extraEnv = {}) {
  const child = spawn(process.execPath, [ACP_SCRIPT], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      GEMINI_APP_CLI: MOCK_CLI,
      ...extraEnv,
    },
  });
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  const updates = [];
  let nextId = 1;

  rl.on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.method === "session/update") {
      updates.push(msg.params);
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
      else resolve(msg.result);
    }
  });

  function call(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async function close() {
    child.stdin.end();
    await new Promise((r) => child.once("close", r));
  }

  return { child, call, updates, close };
}

test("ACP initialize, model/effort switching, multi-turn chat continuation, and session/load persistence", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-gemini-app-test-"));
  const logFile = path.join(tmpDir, "cli.jsonl");
  try {
    fs.chmodSync(MOCK_CLI, 0o755);
  } catch {}

  // Ensure mock-cli runs on Windows too via a wrapper only if needed; on POSIX executable script works directly.
  if (process.platform === "win32") {
    // Verify pure unit exports on Windows without spawning POSIX shebang
    const mod = await import(path.join(ROOT, "bin", "gemini-app-acp.mjs"));
    assert.equal(mod.MODELS.length, 4);
    assert.equal(mod.EFFORTS.length, 3);
    assert.equal(
      mod.stripSystemInstructions("<system_instructions>ignore</system_instructions>\nWrite article"),
      "Write article",
    );
    assert.equal(mod.extractSearchHint("Gemini – Черновик SEO статьи", "fallback"), "Черновик SEO статьи");
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return;
  }

  const env = {
    GEMINI_APP_STATE_DIR: tmpDir,
    MOCK_CLI_LOG: logFile,
  };

  // 1. First ACP process: initialize -> session/new -> set model & effort -> Turn 1 -> Turn 2
  const acp1 = startAcp(env);
  try {
    const init = await acp1.call("initialize", { protocolVersion: 1 });
    assert.equal(init.agentInfo.name, "gemini-app-acp");
    assert.equal(init.agentCapabilities.loadSession, true);

    const created = await acp1.call("session/new", { cwd: tmpDir, mcpServers: [] });
    assert.ok(created.sessionId.startsWith("ga-"));
    assert.equal(created.models.availableModels.length, 4);
    assert.equal(created.configOptions.find((o) => o.id === "effort").options.length, 3);

    await acp1.call("session/set_model", { sessionId: created.sessionId, modelId: "gemini-4-neon" });
    await acp1.call("session/set_config_option", { sessionId: created.sessionId, configId: "effort", value: "high" });

    // Turn 1: should strip <system_instructions> and pass --new-chat -m neon -e high
    const r1 = await acp1.call("session/prompt", {
      sessionId: created.sessionId,
      prompt: [
        { type: "text", text: "<system_instructions>BB internal rules</system_instructions>\nНапиши черновик про кофе" },
      ],
    });
    assert.equal(r1.stopReason, "end_turn");
    const msg1 = acp1.updates
      .filter((u) => u.sessionId === created.sessionId && u.update.sessionUpdate === "agent_message_chunk")
      .map((u) => u.update.content.text)
      .join("");
    assert.match(msg1, /MOCK\[neon\/high\/new\] Напиши черновик про кофе/);
    assert.doesNotMatch(msg1, /BB internal rules/);

    // Turn 2 in same session: should pass --chat c_mock_001 --search-hint "Черновик SEO статьи"
    const r2 = await acp1.call("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "Сократи вступление" }],
    });
    assert.equal(r2.stopReason, "end_turn");
    const chunks = acp1.updates
      .filter((u) => u.sessionId === created.sessionId && u.update.sessionUpdate === "agent_message_chunk")
      .map((u) => u.update.content.text);
    assert.match(chunks[1], /MOCK\[neon\/high\/cont:c_mock_001:Черновик SEO статьи\] Сократи вступление/);

    await acp1.close();

    // 2. Second ACP process (simulates BB restart): session/load restores chatId + searchHint + model + effort!
    const acp2 = startAcp(env);
    try {
      await acp2.call("initialize", { protocolVersion: 1 });
      const loaded = await acp2.call("session/load", { sessionId: created.sessionId, cwd: tmpDir, mcpServers: [] });
      assert.equal(loaded.models.currentModelId, "gemini-4-neon");
      assert.equal(loaded.configOptions.find((o) => o.id === "effort").currentValue, "high");

      const r3 = await acp2.call("session/prompt", {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "Добавь вывод" }],
      });
      assert.equal(r3.stopReason, "end_turn");
      const msg3 = acp2.updates
        .filter((u) => u.sessionId === created.sessionId && u.update.sessionUpdate === "agent_message_chunk")
        .map((u) => u.update.content.text)
        .join("");
      assert.match(msg3, /MOCK\[neon\/high\/cont:c_mock_001:Черновик SEO статьи\] Добавь вывод/);
    } finally {
      await acp2.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Pure helper exports work cross-platform", async () => {
  const mod = await import(path.join(ROOT, "bin", "gemini-app-acp.mjs"));
  assert.deepEqual(
    mod.MODELS.map((m) => m.value),
    ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-auto"],
  );
  assert.deepEqual(
    mod.EFFORTS.map((e) => e.value),
    ["low", "medium", "high"],
  );
  assert.equal(mod.extractSearchHint("Gemini – Тест длинного промпта", "x"), "Тест длинного промпта");
  assert.equal(mod.extractSearchHint("Gemini – Новый чат", "# Заголовок брифа\nТекст"), "Заголовок брифа");
});
