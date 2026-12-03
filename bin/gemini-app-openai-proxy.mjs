#!/usr/bin/env node
// gemini-app-openai-proxy: Stateful OpenAI-compatible HTTP proxy (/v1/chat/completions, /v1/models)
// backed by /Applications/Gemini.app (Ask mode) via GeminiAppBridge on macOS.
// Designed for Pi (`provider-pi`), OpenCode, and any OpenAI-compatible coding harness:
//   - Stateful conversation prefix matching: sends ONLY the delta (new user/tool messages) into
//     the same persistent Gemini.app chat instead of re-sending full history every turn.
//   - Translates OpenAI `tools[]` into compact JSON tool-calling instructions and converts Gemini's
//     JSON `tool_calls` replies into native OpenAI SSE `delta.tool_calls` (finish_reason: "tool_calls").
//   - Shares ~/.gemini-app-bridge/window.lock with gemini-app-acp so BB, Content Factory, and Pi
//     never collide on the single Gemini.app window (lock released immediately after each Gemini turn).

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const VERSION = "0.1.0";

const HOME = os.homedir();
const HOST = process.env.GEMINI_APP_PROXY_HOST || "127.0.0.1";
const PORT = Math.max(1, Number(process.env.GEMINI_APP_PROXY_PORT || 7349));
const STATE_DIR = process.env.GEMINI_APP_STATE_DIR || path.join(HOME, ".gemini-app-bridge");
const SESSIONS_FILE = process.env.GEMINI_APP_OPENAI_SESSIONS || path.join(STATE_DIR, "openai-sessions.json");
const LOCK_FILE = process.env.GEMINI_APP_LOCK_FILE || path.join(STATE_DIR, "window.lock");
const PROMPT_DIR = path.join(STATE_DIR, "openai-prompts");
const TURN_TIMEOUT_S = Math.max(30, Number(process.env.GEMINI_APP_TURN_TIMEOUT || 300));
const QUEUE_TIMEOUT_MS = Math.max(5, Number(process.env.GEMINI_APP_QUEUE_TIMEOUT || 900)) * 1000;
const KEEP_MINIMIZED = process.env.GEMINI_APP_KEEP_MINIMIZED !== "0";
const REFUSAL_RETRIES = Math.max(0, Math.min(3, Number(process.env.GEMINI_APP_REFUSAL_RETRIES ?? 1)));

export const MODELS = [
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen · Ask", cliArg: "hydrogen" },
  { id: "gemini-4-neon", name: "Gemini 4 Neon · Ask", cliArg: "neon" },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon · Ask", cliArg: "carbon" },
  { id: "gemini-auto", name: "Gemini Auto · Ask", cliArg: "auto" },
];

function resolveCliPath() {
  if (process.env.GEMINI_APP_CLI) return process.env.GEMINI_APP_CLI;
  const candidates = [
    path.join(HOME, ".local", "share", "gemini-app-bridge", "gemini-app-cli"),
    path.join(HOME, ".local", "bin", "gemini-app-cli"),
    "/opt/homebrew/bin/gemini-app-cli",
  ];
  return (
    candidates.find((p) => {
      try {
        fs.accessSync(p, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    }) || "gemini-app-cli"
  );
}

function log(...parts) {
  const line = `${new Date().toISOString()} [openai-proxy] ${parts.join(" ")}`;
  process.stderr.write(line + "\n");
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(path.join(STATE_DIR, "openai-proxy.log"), line + "\n");
  } catch {}
}

// ---------------------------------------------------------------- model & effort normalization

export function resolveModelSpec(rawModel) {
  const clean = String(rawModel || "gemini-4-hydrogen")
    .trim()
    .replace(/^gemini-app\//i, "")
    .replace(/:(low|medium|high|minimal|xhigh|max)$/i, "");
  return MODELS.find((m) => m.id === clean || m.cliArg === clean) || MODELS[0];
}

export function resolveEffort(body) {
  const raw =
    body?.reasoning_effort ||
    body?.reasoning?.effort ||
    (String(body?.model || "").match(/:(low|medium|high|minimal|xhigh|max)$/i)?.[1] ?? "medium");
  const norm = String(raw || "medium").trim().toLowerCase();
  if (norm === "minimal" || norm === "low" || norm === "none") return "low";
  if (norm === "high" || norm === "xhigh" || norm === "max") return "high";
  return "medium";
}

// ---------------------------------------------------------------- OpenAI message & tool serialization

export function flattenContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part) return "";
        if (typeof part === "string") return part;
        if (part.type === "text" && typeof part.text === "string") return part.text;
        if (part.type === "image_url") return "[image attached]";
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function sha(text) {
  return createHash("sha256").update(String(text || "")).digest("hex").slice(0, 16);
}

/**
 * Fingerprints a single OpenAI message for prefix matching across Pi turns.
 * Assistant messages are normalized loosely so minor formatting diffs in Pi's history still match.
 */
export function fingerprintMessage(msg) {
  const role = String(msg?.role || "");
  if (role === "assistant") {
    const tcs = Array.isArray(msg.tool_calls)
      ? msg.tool_calls.map((t) => `${t?.function?.name || ""}:${t?.function?.arguments || ""}`).join("|")
      : "";
    return `assistant:${sha(tcs || flattenContent(msg.content).slice(0, 200))}`;
  }
  if (role === "tool") {
    return `tool:${msg.tool_call_id || ""}:${sha(flattenContent(msg.content))}`;
  }
  return `${role}:${sha(flattenContent(msg.content))}`;
}

export function formatCompactToolsContract(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return "";
  const lines = [
    "[OPENAI TOOL-CALLING CONTRACT]",
    "You are acting as the LLM backend inside a coding agent harness (such as Pi). NEVER open Canvas.",
    "When you need to call one or more tools from the list below, reply STRICTLY with ONE valid fenced JSON block and NO text outside it:",
    "```json",
    '{"tool_calls":[{"name":"tool_name","arguments":{"param":"value"}}]}',
    "```",
    "Rules:",
    "- Use ONLY tool names and parameter names listed below.",
    "- Pass valid JSON types (strings, numbers, booleans, arrays, objects) inside `arguments`.",
    "- You may call multiple tools in one `tool_calls` array to work efficiently.",
    "- You have an UNLIMITED tool-call budget (hundreds of turns). Keep calling tools until the task is completely finished and verified — NEVER stop early or claim a tool-call budget limit.",
    "- Only when the entire task is completely done and verified, respond with plain text / Markdown (NOT JSON).",
    "",
    "Available tools:",
  ];

  for (const t of tools) {
    const fn = t?.function || t;
    if (!fn?.name) continue;
    const desc = String(fn.description || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 180);
    const props = fn.parameters?.properties || {};
    const req = new Set(Array.isArray(fn.parameters?.required) ? fn.parameters.required : []);
    const params = Object.entries(props)
      .slice(0, 14)
      .map(([k, v]) => {
        const typeStr = v?.type || (Array.isArray(v?.anyOf) ? "any" : "string");
        return `${k}${req.has(k) ? "*" : ""}:${typeStr}`;
      })
      .join(", ");
    lines.push(`- ${fn.name}(${params})${desc ? ` — ${desc}` : ""}`);
  }
  lines.push("[END TOOL-CALLING CONTRACT]");
  return lines.join("\n");
}

function compactSystemPrompt(sysText, maxChars = 24000) {
  const s = String(sysText || "").trim();
  if (s.length <= maxChars) return s;
  const head = s.slice(0, Math.floor(maxChars * 0.65));
  const tail = s.slice(-Math.floor(maxChars * 0.3));
  return `${head}\n\n...[truncated ${s.length - head.length - tail.length} chars]...\n\n${tail}`;
}

export function renderMessagesSlice(messages, startIdx, tools, isFirstTurn) {
  const parts = [];
  if (isFirstTurn && Array.isArray(tools) && tools.length > 0) {
    parts.push(formatCompactToolsContract(tools));
  }

  for (let i = startIdx; i < messages.length; i++) {
    const m = messages[i];
    if (!m) continue;
    const role = String(m.role || "user");
    const text = flattenContent(m.content).trim();

    if (role === "system" || role === "developer") {
      if (text) {
        parts.push(`[SYSTEM INSTRUCTIONS]\n${compactSystemPrompt(text)}\n[/SYSTEM INSTRUCTIONS]`);
      }
    } else if (role === "user") {
      if (text) {
        parts.push(isFirstTurn && startIdx === 0 ? `[USER]\n${text}` : text);
      }
    } else if (role === "assistant") {
      // Only include assistant messages if we're replaying full history into a fresh chat
      if (startIdx === 0) {
        if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
          const calls = m.tool_calls.map((tc) => ({
            name: tc?.function?.name || "",
            arguments: tc?.function?.arguments || "{}",
          }));
          parts.push(`[ASSISTANT TOOL CALLS]\n${JSON.stringify(calls)}`);
        } else if (text) {
          parts.push(`[ASSISTANT]\n${text.slice(0, 6000)}`);
        }
      }
    } else if (role === "tool") {
      const name = m.name || "tool";
      const id = m.tool_call_id || "";
      const body = text.length > 32000 ? `${text.slice(0, 32000)}\n...[truncated ${text.length - 32000} chars]` : text;
      parts.push(`[TOOL RESULT: ${name}${id ? ` (${id})` : ""}]\n${body || "(empty output)"}\n[/TOOL RESULT]`);
    }
  }

  if (!isFirstTurn && Array.isArray(tools) && tools.length > 0) {
    const lastRole = messages[messages.length - 1]?.role;
    if (lastRole === "tool") {
      parts.push(
        "Tool call budget is unlimited. Continue executing the task now by calling the next needed tool(s) using strictly ```json\n{\"tool_calls\":[...]}\n```. Reply in plain text ONLY after the entire task is completely implemented and verified.",
      );
    }
  }

  return parts.join("\n\n").trim();
}

export function parseModelToolCalls(text, tools) {
  const raw = String(text || "").trim();
  if (!raw) return { kind: "text", text: "" };

  const allowedNames = new Set(
    (Array.isArray(tools) ? tools : [])
      .map((t) => String(t?.function?.name || t?.name || "").trim())
      .filter(Boolean),
  );
  if (allowedNames.size === 0) return { kind: "text", text: raw };

  const candidates = [];
  for (const m of raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    candidates.push(m[1].trim());
  }
  if (raw.startsWith("{") && raw.endsWith("}")) {
    candidates.push(raw);
  } else {
    const fb = raw.indexOf("{");
    const lb = raw.lastIndexOf("}");
    if (fb >= 0 && lb > fb && raw.includes('"tool_calls"')) {
      candidates.push(raw.slice(fb, lb + 1));
    }
  }

  let parseErr = null;
  for (const c of candidates) {
    try {
      const obj = JSON.parse(c);
      if (obj && typeof obj === "object" && Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
        const normalized = [];
        for (const tc of obj.tool_calls) {
          const name = String(tc?.name || tc?.tool || tc?.function?.name || "").trim();
          if (!name || !allowedNames.has(name)) continue;
          let argsObj = tc?.arguments ?? tc?.args ?? tc?.function?.arguments ?? {};
          if (typeof argsObj === "string") {
            try {
              argsObj = JSON.parse(argsObj);
            } catch {}
          }
          if (argsObj === null || typeof argsObj !== "object") argsObj = {};
          normalized.push({
            id: `call_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
            type: "function",
            function: {
              name,
              arguments: JSON.stringify(argsObj),
            },
          });
        }
        if (normalized.length > 0) {
          return { kind: "tool_calls", toolCalls: normalized };
        }
      }
    } catch (e) {
      if (c.includes('"tool_calls"')) {
        parseErr = e.message;
      }
    }
  }

  if (parseErr) {
    return { kind: "malformed_json", error: parseErr, text: raw };
  }
  return { kind: "text", text: raw };
}

// ---------------------------------------------------------------- stateful session store

function loadSessions() {
  try {
    const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf8"));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function saveSessions(list) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const trimmed = list.sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 200);
    const tmp = `${SESSIONS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, SESSIONS_FILE);
  } catch (e) {
    log("saveSessions failed:", String(e));
  }
}

/**
 * Finds the best existing Gemini.app chat whose stored message fingerprints are a strict prefix
 * of the incoming OpenAI `messages[]` array.
 */
export function matchSessionByPrefix(sessions, messages, modelId) {
  const incoming = messages.map(fingerprintMessage);
  let best = null;
  let bestLen = 0;

  for (const s of sessions) {
    if (!s?.chatId || !Array.isArray(s.fingerprints) || s.fingerprints.length === 0) continue;
    if (s.modelId && s.modelId !== modelId) continue;
    const prev = s.fingerprints;
    if (prev.length >= incoming.length) continue;

    // Match every stored non-assistant message exactly; tolerate assistant formatting differences
    let matched = true;
    for (let i = 0; i < prev.length; i++) {
      const isAssistantSlot = prev[i].startsWith("assistant:") && incoming[i].startsWith("assistant:");
      if (!isAssistantSlot && prev[i] !== incoming[i]) {
        matched = false;
        break;
      }
    }
    if (matched && prev.length > bestLen) {
      best = s;
      bestLen = prev.length;
    }
  }
  return best ? { session: best, startIdx: bestLen } : null;
}

// ---------------------------------------------------------------- shared cross-process window mutex

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === "EPERM";
  }
}

async function acquireWindowLock() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const deadline = Date.now() + QUEUE_TIMEOUT_MS;
  const token = `${process.pid}-${randomUUID()}`;
  const body = JSON.stringify({ pid: process.pid, token, source: "openai-proxy", at: Date.now() });

  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(LOCK_FILE, "wx", 0o600);
      fs.writeSync(fd, body);
      fs.closeSync(fd);
      return token;
    } catch (e) {
      if (e && e.code !== "EEXIST") throw e;
      try {
        const st = fs.statSync(LOCK_FILE);
        let holder = null;
        try {
          holder = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
        } catch {}
        const ageMs = Date.now() - st.mtimeMs;
        if ((holder?.pid && !pidAlive(holder.pid)) || ageMs > (TURN_TIMEOUT_S + 120) * 1000) {
          fs.unlinkSync(LOCK_FILE);
          continue;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 350));
    }
  }
  throw new Error(`Timed out waiting for Gemini.app window lock (${QUEUE_TIMEOUT_MS / 1000}s)`);
}

function releaseWindowLock(token) {
  if (!token) return;
  try {
    const holder = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
    if (holder?.token === token) fs.unlinkSync(LOCK_FILE);
  } catch {}
}

// ---------------------------------------------------------------- GeminiAppBridge runner

function extractSearchHint(windowTitle, fallbackPrompt) {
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

async function runGeminiTurn({ modelSpec, effort, chatId, searchHint, promptText }) {
  fs.mkdirSync(PROMPT_DIR, { recursive: true });
  const promptFile = path.join(PROMPT_DIR, `req-${process.pid}-${randomUUID().slice(0, 8)}.txt`);
  fs.writeFileSync(promptFile, promptText, { mode: 0o600 });

  const args = [
    "send",
    "--model",
    modelSpec.cliArg,
    "--effort",
    effort,
    "--timeout",
    String(TURN_TIMEOUT_S),
    "--refusal-retries",
    String(REFUSAL_RETRIES),
    "--json",
  ];
  if (!KEEP_MINIMIZED) args.push("--no-minimize");
  if (chatId) {
    args.push("--chat", chatId);
    if (searchHint) args.push("--search-hint", searchHint);
  } else {
    args.push("--new-chat");
  }
  args.push("--prompt-file", promptFile);

  const lockToken = await acquireWindowLock();
  try {
    const { stdout, stderr, code } = await new Promise((resolve) => {
      const cli = resolveCliPath();
      const child = spawn(cli, args, {
        env: {
          ...process.env,
          PATH: ["/opt/homebrew/bin", "/usr/local/bin", path.join(HOME, ".local", "bin"), process.env.PATH]
            .filter(Boolean)
            .join(path.delimiter),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d.toString("utf8")));
      child.stderr.on("data", (d) => (err += d.toString("utf8")));
      child.on("error", (e) => resolve({ stdout: "", stderr: String(e), code: -1 }));
      child.on("close", (c) => resolve({ stdout: out, stderr: err, code: c ?? -1 }));
    });

    let data = null;
    try {
      data = JSON.parse(stdout.trim());
    } catch {
      const m = stdout.match(/\{[\s\S]*\}$/);
      if (m) {
        try { data = JSON.parse(m[0]); } catch {}
      }
    }
    if (!data || !data.ok) {
      const errMsg = data?.error?.message || stderr.trim() || stdout.trim() || `gemini-app-cli exited with code ${code}`;
      throw new Error(`GeminiAppBridge error: ${errMsg}`);
    }
    return data;
  } finally {
    releaseWindowLock(lockToken);
    try { fs.unlinkSync(promptFile); } catch {}
  }
}

// ---------------------------------------------------------------- HTTP Server (OpenAI Chat Completions)

function estimateTokens(str) {
  return Math.max(1, Math.ceil(String(str || "").length / 4));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c.toString("utf8");
      if (raw.length > 20 * 1024 * 1024) reject(new Error("Request body too large"));
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error(`Invalid JSON body: ${e.message}`));
      }
    });
    req.on("error", reject);
  });
}

function writeSseChunk(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

export function createProxyServer() {
  return http.createServer(async (req, res) => {
    const url = (req.url || "/").split("?")[0];

    if (req.method === "GET" && (url === "/health" || url === "/")) {
      const sessions = loadSessions();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "gemini-app-openai-proxy", version: VERSION, models: MODELS.map((m) => m.id), activeSessions: sessions.length }));
      return;
    }

    if (req.method === "GET" && (url === "/v1/models" || url === "/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: MODELS.map((m) => ({
            id: m.id,
            object: "model",
            created: 1735689600,
            owned_by: "gemini-app",
          })),
        }),
      );
      return;
    }

    if (req.method === "POST" && (url === "/v1/chat/completions" || url === "/chat/completions")) {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: e.message, type: "invalid_request_error" } }));
        return;
      }

      const messages = Array.isArray(body.messages) ? body.messages : [];
      const tools = Array.isArray(body.tools) ? body.tools : [];
      const stream = Boolean(body.stream);
      const modelSpec = resolveModelSpec(body.model);
      const effort = resolveEffort(body);
      const completionId = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const created = Math.floor(Date.now() / 1000);

      let keepalive = null;
      if (stream) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        // Immediate SSE heartbeat so client knows connection is alive while Gemini.app thinks
        res.write(": gemini-app-proxy connected\n\n");
        keepalive = setInterval(() => {
          try { res.write(": keepalive\n\n"); } catch {}
        }, 5000);
      }

      try {
        const sessions = loadSessions();
        const matched = matchSessionByPrefix(sessions, messages, modelSpec.id);
        const isFirstTurn = !matched;
        const startIdx = matched ? matched.startIdx : 0;
        let chatId = matched ? matched.session.chatId : null;
        let searchHint = matched ? matched.session.searchHint : null;

        const promptText = renderMessagesSlice(messages, startIdx, tools, isFirstTurn);
        log(
          `POST /v1/chat/completions model=${modelSpec.id} effort=${effort} stream=${stream} tools=${tools.length} msgs=${messages.length} mode=${matched ? `continue(${chatId},delta=${messages.length - startIdx})` : "new"} promptChars=${promptText.length}`,
        );

        let turnData = await runGeminiTurn({ modelSpec, effort, chatId, searchHint, promptText });
        chatId = turnData.chatId || chatId;
        searchHint = searchHint || extractSearchHint(turnData.windowTitle, promptText);
        let parsed = parseModelToolCalls(turnData.text, tools);

        // One automatic repair turn if Gemini emitted malformed JSON tool_calls
        if (parsed.kind === "malformed_json" && chatId) {
          log(`malformed JSON tool_calls (${parsed.error}), running 1 repair turn on ${chatId}`);
          const repairPrompt = `Your previous JSON tool_calls block failed JSON.parse (${parsed.error}). Reply STRICTLY with one valid \`\`\`json ... \`\`\` block containing {"tool_calls":[...]} (escape newlines as \\n and quotes as \\").`;
          turnData = await runGeminiTurn({ modelSpec, effort, chatId, searchHint, promptText: repairPrompt });
          parsed = parseModelToolCalls(turnData.text, tools);
        }

        // Persist updated session prefix (including the assistant message we're about to return!)
        const assistantMsg =
          parsed.kind === "tool_calls"
            ? { role: "assistant", content: null, tool_calls: parsed.toolCalls }
            : { role: "assistant", content: parsed.text };
        const nextFingerprints = [...messages.map(fingerprintMessage), fingerprintMessage(assistantMsg)];
        const updatedSession = {
          chatId,
          robinId: turnData.robinId || matched?.session?.robinId || null,
          searchHint,
          windowTitle: turnData.windowTitle || matched?.session?.windowTitle || null,
          modelId: modelSpec.id,
          fingerprints: nextFingerprints,
          at: Date.now(),
        };
        const nextSessions = sessions.filter((s) => s.chatId !== chatId);
        if (chatId) nextSessions.unshift(updatedSession);
        saveSessions(nextSessions);

        const promptTokens = estimateTokens(promptText);
        const completionTokens = estimateTokens(
          parsed.kind === "tool_calls" ? JSON.stringify(parsed.toolCalls) : parsed.text,
        );
        const usage = {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        };

        if (keepalive) clearInterval(keepalive);

        if (stream) {
          // 1. Role chunk
          writeSseChunk(res, {
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model: modelSpec.id,
            choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
          });

          if (parsed.kind === "tool_calls") {
            for (let i = 0; i < parsed.toolCalls.length; i++) {
              const tc = parsed.toolCalls[i];
              writeSseChunk(res, {
                id: completionId,
                object: "chat.completion.chunk",
                created,
                model: modelSpec.id,
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: i,
                          id: tc.id,
                          type: "function",
                          function: { name: tc.function.name, arguments: tc.function.arguments },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              });
            }
            writeSseChunk(res, {
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model: modelSpec.id,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            });
          } else {
            // Stream text in clean chunks
            const txt = parsed.text || "";
            const step = 400;
            for (let off = 0; off < txt.length; off += step) {
              writeSseChunk(res, {
                id: completionId,
                object: "chat.completion.chunk",
                created,
                model: modelSpec.id,
                choices: [{ index: 0, delta: { content: txt.slice(off, off + step) }, finish_reason: null }],
              });
            }
            writeSseChunk(res, {
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model: modelSpec.id,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            });
          }

          if (body?.stream_options?.include_usage) {
            writeSseChunk(res, {
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model: modelSpec.id,
              choices: [],
              usage,
            });
          }
          res.write("data: [DONE]\n\n");
          res.end();
        } else {
          const finishReason = parsed.kind === "tool_calls" ? "tool_calls" : "stop";
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: completionId,
              object: "chat.completion",
              created,
              model: modelSpec.id,
              choices: [{ index: 0, message: assistantMsg, finish_reason: finishReason }],
              usage,
            }),
          );
        }
      } catch (e) {
        if (keepalive) clearInterval(keepalive);
        const msg = e instanceof Error ? e.message : String(e);
        log("ERROR:", msg);
        if (stream) {
          writeSseChunk(res, { error: { message: msg, type: "server_error" } });
          res.write("data: [DONE]\n\n");
          res.end();
        } else {
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: msg, type: "server_error" } }));
        }
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Not found: ${req.method} ${url}`, type: "invalid_request_error" } }));
  });
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirect) {
  const server = createProxyServer();
  server.listen(PORT, HOST, () => {
    log(`Listening on http://${HOST}:${PORT}/v1 (models: ${MODELS.map((m) => m.id).join(", ")})`);
  });
}
