// gemini-app-acp: Agent Client Protocol (JSON-RPC 2.0 over stdio) provider for Gemini.app (Ask mode) on macOS.
// Drives the native `gemini-app-cli` Accessibility helper in minimized background mode with persistent BB-session -> Gemini chatId mapping,
// cross-process serialization lock, model + reasoning effort selection, and automatic boilerplate-refusal regeneration.
// Verified on macOS only.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

export const VERSION = "0.1.0";

const HOME = os.homedir();
const STATE_DIR = process.env.GEMINI_APP_STATE_DIR || path.join(HOME, ".gemini-app-bridge");
const SESSIONS_FILE = process.env.GEMINI_APP_SESSIONS || path.join(STATE_DIR, "acp-sessions.json");
const LOCK_FILE = process.env.GEMINI_APP_LOCK_FILE || path.join(STATE_DIR, "window.lock");
const PROMPT_DIR = path.join(STATE_DIR, "acp-prompts");

function resolveCliPath() {
  if (process.env.GEMINI_APP_CLI) return process.env.GEMINI_APP_CLI;
  let scriptDir = ".";
  try {
    scriptDir = path.dirname(fs.realpathSync(process.argv[1] || "."));
  } catch {}
  const candidates = [
    path.join(scriptDir, "gemini-app-cli"),
    path.join(HOME, ".local", "share", "gemini-app-bridge", "gemini-app-cli"),
    path.join(HOME, ".local", "bin", "gemini-app-cli"),
    path.join(HOME, ".agents", "bin", "gemini-app-cli"),
    "/opt/homebrew/bin/gemini-app-cli",
    "/usr/local/bin/gemini-app-cli",
  ];
  return candidates.find((p) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }) || "gemini-app-cli";
}

export const MODELS = [
  { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen · Ask", cliArg: "hydrogen" },
  { value: "gemini-4-neon", name: "Gemini 4 Neon · Ask", cliArg: "neon" },
  { value: "gemini-4-carbon", name: "Gemini 4 Carbon · Ask", cliArg: "carbon" },
  { value: "gemini-auto", name: "Gemini Auto · Ask", cliArg: "auto" },
];

export const EFFORTS = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
];

const DEFAULT_MODEL_ENV = (process.env.GEMINI_APP_DEFAULT_MODEL || "gemini-4-hydrogen").trim();
const DEFAULT_EFFORT_ENV = (process.env.GEMINI_APP_DEFAULT_EFFORT || "medium").trim();
const DEFAULT_MODEL = MODELS.some((m) => m.value === DEFAULT_MODEL_ENV) ? DEFAULT_MODEL_ENV : MODELS[0].value;
const DEFAULT_EFFORT = EFFORTS.some((e) => e.value === DEFAULT_EFFORT_ENV) ? DEFAULT_EFFORT_ENV : "medium";
const FORWARD_INSTRUCTIONS = process.env.GEMINI_APP_FORWARD_INSTRUCTIONS === "1";
const KEEP_MINIMIZED = process.env.GEMINI_APP_KEEP_MINIMIZED !== "0";
const TURN_TIMEOUT_S = Math.max(30, Number(process.env.GEMINI_APP_TURN_TIMEOUT || 300));
const QUEUE_TIMEOUT_MS = Math.max(5, Number(process.env.GEMINI_APP_QUEUE_TIMEOUT || 900)) * 1000;
const REFUSAL_RETRIES = Math.max(0, Math.min(3, Number(process.env.GEMINI_APP_REFUSAL_RETRIES ?? 1)));

const sessions = new Map();

// ---------------------------------------------------------------- wire & logging

function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}

function log(...parts) {
  const line = `${new Date().toISOString()} ${parts.join(" ")}`;
  process.stderr.write(line + "\n");
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(path.join(STATE_DIR, "acp.log"), line + "\n");
  } catch {}
}

function update(sessionId, upd) {
  send({ method: "session/update", params: { sessionId, update: upd } });
}

class AcpError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------- prompt & title helpers

export function stripSystemInstructions(text) {
  if (FORWARD_INSTRUCTIONS) return text;
  // BB prepends <system_instructions>...</system_instructions> for coding-agent harnesses.
  // In Gemini.app Ask mode (pure text/copywriting without local tools), stripping that harness block
  // prevents model confusion while keeping the full user/content-factory brief intact.
  const stripped = text.replace(/<system_instructions>[\s\S]*?<\/system_instructions>\s*/gi, "").trim();
  return stripped || text.trim();
}

export function renderPrompt(blocks) {
  if (!Array.isArray(blocks)) return "";
  const parts = [];
  for (const b of blocks) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && typeof b.text === "string") {
      parts.push(b.text);
    } else if (b.type === "resource" && b.resource && typeof b.resource.text === "string") {
      const header = b.resource.uri ? `[Context: ${b.resource.uri}]\n` : "";
      parts.push(`${header}${b.resource.text}`);
    }
  }
  return stripSystemInstructions(parts.join("\n\n").trim());
}

export function extractSearchHint(windowTitle, fallbackPrompt) {
  const cleaned = String(windowTitle || "")
    .replace(/^Gemini\s*[–—-]\s*/i, "")
    .trim();
  if (cleaned && !/^(новый чат|new chat|отказ языковой модели)$/i.test(cleaned)) {
    return cleaned.slice(0, 80);
  }
  const firstLine = String(fallbackPrompt || "")
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, "").trim())
    .find((l) => l.length >= 6);
  return firstLine ? firstLine.slice(0, 60) : "";
}

// ---------------------------------------------------------------- session persistence

function loadStore() {
  try {
    return JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveSession(s) {
  if (!s.chatId) return;
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const store = loadStore();
    store[s.id] = {
      chatId: s.chatId,
      robinId: s.robinId || null,
      searchHint: s.searchHint || null,
      windowTitle: s.windowTitle || null,
      model: s.model,
      effort: s.effort,
      turnCount: s.turnCount || 0,
      cwd: s.cwd,
      at: Date.now(),
    };
    const keep = Object.entries(store)
      .sort((a, b) => (b[1]?.at || 0) - (a[1]?.at || 0))
      .slice(0, 500);
    const tmp = `${SESSIONS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(keep), null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, SESSIONS_FILE);
  } catch (e) {
    log("failed to save session store:", String(e));
  }
}

function configOptions(s) {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: s.model,
      options: MODELS.map((m) => ({ value: m.value, name: m.name })),
    },
    {
      id: "effort",
      name: "Reasoning",
      category: "thought_level",
      type: "select",
      currentValue: s.effort,
      options: EFFORTS,
    },
  ];
}

function sessionState(s) {
  return {
    configOptions: configOptions(s),
    models: {
      currentModelId: s.model,
      availableModels: MODELS.map((m) => ({ modelId: m.value, name: m.name })),
    },
  };
}

function newSession(id, cwd) {
  const s = {
    id,
    cwd: cwd || HOME,
    chatId: null,
    robinId: null,
    searchHint: null,
    windowTitle: null,
    model: DEFAULT_MODEL,
    effort: DEFAULT_EFFORT,
    turnCount: 0,
    active: false,
    cancelled: false,
    child: null,
  };
  sessions.set(id, s);
  return s;
}

function getSession(id) {
  const s = sessions.get(id);
  if (!s) throw new AcpError(-32602, `unknown session ${id}`);
  return s;
}

function setOption(s, configId, value) {
  if (configId === "model") {
    if (!MODELS.some((m) => m.value === value)) throw new AcpError(-32602, `unknown model ${value}`);
    s.model = value;
  } else if (configId === "effort") {
    if (!EFFORTS.some((e) => e.value === value)) throw new AcpError(-32602, `unknown reasoning level ${value}`);
    s.effort = value;
  } else {
    throw new AcpError(-32602, `unknown config option ${configId}`);
  }
}

// ---------------------------------------------------------------- cross-process window mutex

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === "EPERM";
  }
}

async function acquireWindowLock(s) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const deadline = Date.now() + QUEUE_TIMEOUT_MS;
  let notifiedWait = false;

  while (Date.now() < deadline) {
    if (s.cancelled) return null;
    try {
      const fd = fs.openSync(LOCK_FILE, "wx");
      const token = `${process.pid}:${Date.now()}:${randomUUID()}`;
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, sessionId: s.id, token, at: Date.now() }));
      fs.closeSync(fd);
      return token;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      // Check if existing lock owner is dead or stale (> 15 min)
      try {
        const raw = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
        const stale = !pidAlive(raw.pid) || (Date.now() - (raw.at || 0) > 15 * 60 * 1000);
        if (stale) {
          fs.unlinkSync(LOCK_FILE);
          continue;
        }
      } catch {
        try { fs.unlinkSync(LOCK_FILE); } catch {}
        continue;
      }
      if (!notifiedWait) {
        notifiedWait = true;
        update(s.id, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Gemini App: waiting for the previous turn in the window queue...\n" },
        });
      }
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw new AcpError(-32000, `Timed out waiting in Gemini.app window queue (${Math.round(QUEUE_TIMEOUT_MS / 1000)}s).`);
}

function releaseWindowLock(token) {
  if (!token) return;
  try {
    const raw = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
    if (raw.token === token) fs.unlinkSync(LOCK_FILE);
  } catch {}
}

// ---------------------------------------------------------------- CLI runner

function runCli(s, args, timeoutMs) {
  const cli = resolveCliPath();
  return new Promise((resolve, reject) => {
    const child = spawn(cli, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PATH: [process.env.PATH, "/opt/homebrew/bin", "/usr/local/bin", path.join(HOME, ".local", "bin")].filter(Boolean).join(path.delimiter),
      },
    });
    if (s) s.child = child;

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
    }, timeoutMs);

    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => {
      clearTimeout(timer);
      if (s && s.child === child) s.child = null;
      reject(new AcpError(-32603, `Failed to start gemini-app-cli (${cli}): ${err.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (s && s.child === child) s.child = null;
      let parsed = null;
      try {
        parsed = JSON.parse(stdout.trim());
      } catch {}
      if (parsed && typeof parsed === "object") {
        resolve({ code, data: parsed, stderr: stderr.trim() });
      } else if (code === 0) {
        resolve({ code, data: { ok: true, text: stdout.trim() }, stderr: stderr.trim() });
      } else {
        reject(new AcpError(-32603, `gemini-app-cli exited with code ${code}: ${stderr.trim() || stdout.trim() || "no output"}`));
      }
    });
  });
}

async function withPromptFile(text, fn) {
  fs.mkdirSync(PROMPT_DIR, { recursive: true });
  const file = path.join(PROMPT_DIR, `prompt-${process.pid}-${randomUUID()}.txt`);
  fs.writeFileSync(file, text, { encoding: "utf8", mode: 0o600 });
  try {
    return await fn(file);
  } finally {
    try { fs.unlinkSync(file); } catch {}
  }
}

// ---------------------------------------------------------------- turn execution

async function runPrompt(s, params) {
  const text = renderPrompt(params.prompt);
  if (!text) throw new AcpError(-32602, "empty prompt");
  if (s.active) throw new AcpError(-32000, "a prompt is already running in this session");

  s.active = true;
  s.cancelled = false;
  let lockToken = null;

  try {
    lockToken = await acquireWindowLock(s);
    if (!lockToken || s.cancelled) return { stopReason: "cancelled" };

    const modelObj = MODELS.find((m) => m.value === s.model) || MODELS[0];
    const isContinuation = Boolean(s.chatId);

    update(s.id, {
      sessionUpdate: "agent_thought_chunk",
      content: {
        type: "text",
        text: isContinuation
          ? `Gemini App (${modelObj.name}, effort=${s.effort}): continuing chat ${s.chatId}...\n`
          : `Gemini App (${modelObj.name}, effort=${s.effort}): starting new Ask chat...\n`,
      },
    });

    const args = [
      "send",
      "--model", modelObj.cliArg,
      "--effort", s.effort,
      "--timeout", String(TURN_TIMEOUT_S),
      "--refusal-retries", String(REFUSAL_RETRIES),
      "--json",
    ];
    if (!KEEP_MINIMIZED) args.push("--no-minimize");
    if (isContinuation) {
      args.push("--chat", s.chatId);
      if (s.searchHint) args.push("--search-hint", s.searchHint);
    } else {
      args.push("--new-chat");
    }

    const res = await withPromptFile(text, (file) =>
      runCli(s, [...args, "--prompt-file", file], (TURN_TIMEOUT_S + 30) * 1000),
    );

    if (s.cancelled) return { stopReason: "cancelled" };

    const data = res.data;
    if (!data.ok) {
      const errCode = data.error?.code || "cli_error";
      const errMsg = data.error?.message || res.stderr || "Gemini App turn failed";
      throw new AcpError(-32603, `Gemini App (${errCode}): ${errMsg}`);
    }

    if (data.chatId) s.chatId = data.chatId;
    if (data.robinId) s.robinId = data.robinId;
    if (data.windowTitle) s.windowTitle = data.windowTitle;
    if (!s.searchHint) {
      s.searchHint = extractSearchHint(data.windowTitle, text);
    }
    s.turnCount = Number(data.turnIndex || (s.turnCount + 1));
    saveSession(s);

    const answer = String(data.text ?? "");
    if (answer) {
      update(s.id, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: answer },
      });
    }

    return { stopReason: "end_turn" };
  } finally {
    releaseWindowLock(lockToken);
    s.active = false;
  }
}

async function cancelSession(s) {
  s.cancelled = true;
  if (s.child) {
    try { s.child.kill("SIGTERM"); } catch {}
  }
  try {
    await runCli(null, ["cancel", "--json"], 10000);
  } catch (e) {
    log("cancel command failed:", String(e));
  }
}

// ---------------------------------------------------------------- JSON-RPC dispatch

export async function handleRequest(method, params) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: false, audio: false, embeddedContext: true },
          mcpCapabilities: { http: false, sse: false },
        },
        agentInfo: { name: "gemini-app-acp", title: "Gemini App", version: VERSION },
        authMethods: [],
      };
    case "session/new": {
      const s = newSession(`ga-${randomUUID()}`, params.cwd);
      return { sessionId: s.id, ...sessionState(s) };
    }
    case "session/load": {
      const saved = loadStore()[params.sessionId];
      const s = newSession(params.sessionId, params.cwd || saved?.cwd || HOME);
      if (saved) {
        s.chatId = saved.chatId || null;
        s.robinId = saved.robinId || null;
        s.searchHint = saved.searchHint || null;
        s.windowTitle = saved.windowTitle || null;
        s.model = MODELS.some((m) => m.value === saved.model) ? saved.model : s.model;
        s.effort = EFFORTS.some((e) => e.value === saved.effort) ? saved.effort : s.effort;
        s.turnCount = saved.turnCount || 0;
      }
      return sessionState(s);
    }
    case "session/close": {
      const s = sessions.get(params.sessionId);
      if (s) {
        if (s.active) await cancelSession(s);
        sessions.delete(s.id);
      }
      return {};
    }
    case "session/set_config_option": {
      const s = getSession(params.sessionId);
      setOption(s, params.configId, params.value);
      return { configOptions: configOptions(s) };
    }
    case "session/set_model": {
      setOption(getSession(params.sessionId), "model", params.modelId);
      return {};
    }
    case "session/prompt":
      return runPrompt(getSession(params.sessionId), params);
    default:
      throw new AcpError(-32601, `method not found: ${method}`);
  }
}

function startStdioLoop() {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.method === "session/cancel") {
      const s = sessions.get(msg.params?.sessionId);
      if (s) void cancelSession(s);
      return;
    }
    if (msg.id === undefined || msg.method === undefined) return;
    handleRequest(msg.method, msg.params || {}).then(
      (result) => send({ id: msg.id, result: result ?? {} }),
      (e) => {
        log("error in", msg.method, String(e?.message || e));
        send({
          id: msg.id,
          error: {
            code: e instanceof AcpError ? e.code : -32603,
            message: String(e?.message || e),
          },
        });
      },
    );
  });
  rl.on("close", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
}

// Run stdio server only when executed directly (not imported by tests)
const isDirect = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isDirect) {
  startStdioLoop();
}
