// gemini-app-acp: Agent Client Protocol (JSON-RPC 2.0 over stdio) provider for Gemini.app (Ask mode) on macOS.
// Drives the native `gemini-app-cli` Accessibility helper in minimized background mode with:
//   - Persistent BB-session -> Gemini chatId / robinId / searchHint / skillsMap mapping
//   - Cross-process window serialization lock
//   - Model (Auto / 4 Hydrogen / 4 Neon / 4 Carbon) + Reasoning effort (Low / Medium / High)
//   - Automatic BB skill resolution (from BB <system_instructions> + local/Google Drive bb-skills fallback)
//   - JSON Tool Loop (read_file, list_dir, read_skill, write_files) inside session cwd with lossless Markdown
// Verified on macOS only.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

export const VERSION = "0.2.0";

const HOME = os.homedir();
const STATE_DIR = process.env.GEMINI_APP_STATE_DIR || path.join(HOME, ".gemini-app-bridge");
const SESSIONS_FILE = process.env.GEMINI_APP_SESSIONS || path.join(STATE_DIR, "acp-sessions.json");
const LOCK_FILE = process.env.GEMINI_APP_LOCK_FILE || path.join(STATE_DIR, "window.lock");
const PROMPT_DIR = path.join(STATE_DIR, "acp-prompts");
const GDRIVE_SKILLS_DIR =
  process.env.GEMINI_APP_GDRIVE_SKILLS_DIR ||
  path.join(HOME, "Library", "CloudStorage", "GoogleDrive-ki.vechkasov@gmail.com", "Мой диск", "bb-skills");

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
const ENABLE_TOOLS = process.env.GEMINI_APP_ENABLE_TOOLS !== "0";
const AUTO_INLINE_SKILLS = process.env.GEMINI_APP_AUTO_INLINE_SKILLS !== "0";
const MAX_TOOL_ROUNDS = Math.max(1, Math.min(12, Number(process.env.GEMINI_APP_MAX_TOOL_ROUNDS || 6)));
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

// ---------------------------------------------------------------- BB skills & prompt parsing

/**
 * Parses BB's `Available bb skills:` block from <system_instructions>:
 *   - skill-name: description (SKILL.md: /abs/path/to/skill-name/SKILL.md)
 */
export function parseBbSkillsFromInstructions(text) {
  const map = {};
  if (!text) return map;
  const re = /^-\s+([^\s:]+):\s+.*?\(SKILL\.md:\s*([^)\r\n]+)\)\s*$/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    const name = normalizeSkillName(m[1]);
    const filePath = m[2].trim();
    if (name && filePath) map[name] = filePath;
  }
  return map;
}

export function normalizeSkillName(raw) {
  return String(raw || "")
    .trim()
    .replace(/^[$\/]+/, "")
    .replace(/^bb-global-skills:/i, "")
    .trim();
}

export function extractMentionedSkills(text, knownSkillNames = []) {
  const found = new Set();
  const str = String(text || "");
  // Match $skill-name or /skill-name tokens (excluding paths like /Users/...)
  for (const m of str.matchAll(/(?:^|[\s(,])\$(?:bb-global-skills:)?([a-zA-Z0-9][a-zA-Z0-9._-]{1,80})/g)) {
    found.add(normalizeSkillName(m[1]));
  }
  // Also match slash commands at start of line or after space if they look like a known skill
  const knownSet = new Set(knownSkillNames.map(normalizeSkillName));
  for (const m of str.matchAll(/(?:^|[\s(,])\/(?:bb-global-skills:)?([a-zA-Z0-9][a-zA-Z0-9._-]{1,80})(?=[\s).,;:]|$)/g)) {
    const name = normalizeSkillName(m[1]);
    if (knownSet.has(name) || resolveSkillFilePath(name, {}, null)) {
      found.add(name);
    }
  }
  return [...found];
}

export function resolveSkillFilePath(skillName, skillsMap = {}, cwd = null) {
  const clean = normalizeSkillName(skillName);
  if (!clean || clean.includes("..") || clean.includes("/") || clean.includes("\\")) return null;

  const candidates = [];
  if (skillsMap && skillsMap[clean]) candidates.push(skillsMap[clean]);
  if (cwd) {
    candidates.push(path.join(cwd, ".agents", "skills", clean, "SKILL.md"));
    candidates.push(path.join(cwd, ".bb", "skills", clean, "SKILL.md"));
    candidates.push(path.join(cwd, "skills", clean, "SKILL.md"));
  }
  candidates.push(path.join(GDRIVE_SKILLS_DIR, clean, "SKILL.md"));
  candidates.push(path.join(HOME, ".bb", "skills", clean, "SKILL.md"));
  candidates.push(path.join(HOME, ".agents", "skills", clean, "SKILL.md"));
  candidates.push(path.join(HOME, ".gemini", "config", "skills", clean, "SKILL.md"));
  candidates.push(path.join(HOME, "workspace", "getbb-service", "bb-plugin-content-factory", "skills", clean, "SKILL.md"));

  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}

export function stripSystemInstructions(text) {
  if (FORWARD_INSTRUCTIONS) return text;
  const stripped = text.replace(/<system_instructions>[\s\S]*?<\/system_instructions>\s*/gi, "").trim();
  return stripped || text.trim();
}

export function renderPromptWithMeta(blocks) {
  if (!Array.isArray(blocks)) return { text: "", skillsFromSystem: {}, resourcePaths: [] };
  const parts = [];
  const skillsFromSystem = {};
  const resourcePaths = [];

  for (const b of blocks) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && typeof b.text === "string") {
      // Extract BB skill paths before optional <system_instructions> stripping
      Object.assign(skillsFromSystem, parseBbSkillsFromInstructions(b.text));
      parts.push(b.text);
    } else if (b.type === "resource" && b.resource && typeof b.resource.text === "string") {
      const header = b.resource.uri ? `[Context: ${b.resource.uri}]\n` : "";
      parts.push(`${header}${b.resource.text}`);
    } else if (b.type === "resource_link" && typeof b.uri === "string") {
      let localPath = b.uri;
      if (localPath.startsWith("file://")) {
        try { localPath = fileURLToPath(localPath); } catch {}
      }
      resourcePaths.push(localPath);
      parts.push(`[Attached file: ${localPath}]`);
    }
  }
  return {
    text: stripSystemInstructions(parts.join("\n\n").trim()),
    skillsFromSystem,
    resourcePaths,
  };
}

export function renderPrompt(blocks) {
  return renderPromptWithMeta(blocks).text;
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

// ---------------------------------------------------------------- JSON Tool Loop helpers

export function listSkillSiblingFiles(skillDir, maxFiles = 30) {
  const results = [];
  const allowedExt = new Set([".md", ".txt", ".json", ".yaml", ".yml"]);
  function walk(dir, relPrefix, depth) {
    if (depth > 3 || results.length >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (results.length >= maxFiles) break;
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        walk(path.join(dir, e.name), rel, depth + 1);
      } else if (e.isFile()) {
        if (rel === "SKILL.md") continue;
        const ext = path.extname(e.name).toLowerCase();
        if (allowedExt.has(ext)) results.push(rel);
      }
    }
  }
  walk(skillDir, "", 0);
  return results.sort();
}

export function buildToolsPreamble(cwd, availableSkillsCount) {
  return [
    "[BB AGENT BRIDGE — ЛОКАЛЬНЫЕ ИНСТРУМЕНТЫ]",
    `Рабочая папка проекта (cwd): ${cwd}`,
    "ВАЖНО: НЕ открывай редактор Canvas. Когда нужно прочитать локальные файлы/скиллы или сохранить файлы на диск, отвечай СТРОГО одним валидным блоком ```json ... ``` без текста снаружи.",
    "",
    "Формат 1 — если нужно сначала прочитать файлы, папки или скилл (у read_skill параметр file опционален, по умолчанию SKILL.md; используй file для ORIGINAL.md, HELP.md, references/*.md):",
    '```json',
    '{"tool_calls":[{"tool":"list_dir","path":"."},{"tool":"read_file","path":"relative/or/abs/path.md"},{"tool":"read_skill","name":"skill-name","file":"SKILL.md"}]}',
    '```',
    "",
    "Формат 2 — когда нужно записать/обновить один или несколько файлов на диск (Markdown-разметка #, ##, **, |---| внутри JSON сохраняется на 100%):",
    '```json',
    '{"files":[{"path":"04-drafts/article.md","content":"# Заголовок\\n\\nПолный текст..."}],"summary":"Краткий итог выполненной работы для чата BB"}',
    '```',
    "Если задание просит вернуть в чат конкретный блок итога (например ```yaml\\nready: true\\nfile: ...\\n```), вставь его прямо внутрь поля summary.",
    "Если задание — прайминг скиллов (просит открыть SKILL.md и ответить «ready»), сначала вызови read_skill через Формат 1 (если текст скилла ещё не приложен выше), а после получения ответь «ready».",
    availableSkillsCount > 0
      ? `Доступно скиллов BB в сессии: ${availableSkillsCount} (используй read_skill по имени скилла и при необходимости параметр file для ORIGINAL.md / references/*.md).`
      : "",
    "Если задача — обычный разговорный вопрос без работы с файлами, отвечай обычным текстом.",
    "[КОНЕЦ ИНСТРУКЦИИ ИНСТРУМЕНТОВ]",
  ]
    .filter(Boolean)
    .join("\n");
}

export function parseBridgeJsonPayload(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;

  // Prefer fenced ```json ... ``` block, else try whole text if it looks like a JSON object
  const candidates = [];
  for (const m of raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    candidates.push(m[1].trim());
  }
  if (raw.startsWith("{") && raw.endsWith("}")) {
    candidates.push(raw);
  } else {
    const firstBrace = raw.indexOf("{");
    const lastBrace = raw.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace && (raw.includes('"tool_calls"') || raw.includes('"files"'))) {
      candidates.push(raw.slice(firstBrace, lastBrace + 1));
    }
  }

  for (const c of candidates) {
    try {
      const obj = JSON.parse(c);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        if (Array.isArray(obj.tool_calls) || Array.isArray(obj.files)) {
          return { ok: true, payload: obj };
        }
      }
    } catch (e) {
      if (c.includes('"tool_calls"') || c.includes('"files"')) {
        return { ok: false, error: e.message, raw: c };
      }
    }
  }
  return null;
}

function resolveInsideCwd(cwd, targetPath) {
  const base = fs.realpathSync(cwd);
  const abs = path.isAbsolute(targetPath) ? path.resolve(targetPath) : path.resolve(base, targetPath);
  const normBase = base.endsWith(path.sep) ? base : base + path.sep;
  if (abs !== base && !abs.startsWith(normBase)) {
    throw new Error(`Path escapes workspace cwd (${cwd}): ${targetPath}`);
  }
  return abs;
}

function resolveReadablePath(cwd, targetPath, skillsMap, attachedPaths) {
  const p = String(targetPath || "").trim();
  if (!p) throw new Error("Empty path");
  // Allow reading inside cwd OR explicitly attached resource_link files OR registered skill directories / Google Drive bb-skills
  try {
    return resolveInsideCwd(cwd, p);
  } catch {
    const abs = path.resolve(p);
    if (attachedPaths && attachedPaths.size > 0) {
      for (const ap of attachedPaths) {
        const resolvedAttached = path.resolve(ap);
        if (abs === resolvedAttached) return abs;
        try {
          if (fs.existsSync(resolvedAttached) && fs.statSync(resolvedAttached).isDirectory() && abs.startsWith(resolvedAttached + path.sep)) {
            return abs;
          }
        } catch {}
      }
    }
    const allowedSkillDirs = [
      GDRIVE_SKILLS_DIR,
      path.join(HOME, ".bb", "skills"),
      path.join(HOME, ".agents", "skills"),
      ...Object.values(skillsMap || {}).map((sp) => path.dirname(sp)),
    ].filter(Boolean);
    if (allowedSkillDirs.some((d) => abs === d || abs.startsWith(d + path.sep))) {
      return abs;
    }
    throw new Error(`Read path outside workspace cwd and skill directories: ${targetPath}`);
  }
}

export function executeReadTool(s, call) {
  const tool = String(call?.tool || "").trim();
  if (tool === "list_dir") {
    const rel = String(call.path || ".");
    const abs = resolveInsideCwd(s.cwd, rel);
    const entries = fs.readdirSync(abs, { withFileTypes: true })
      .filter((e) => !["node_modules", ".git"].includes(e.name))
      .slice(0, 200)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    return { ok: true, title: `List ${rel}`, output: entries.join("\n") || "(empty directory)" };
  }
  if (tool === "read_file") {
    const rel = String(call.path || "");
    const abs = resolveReadablePath(s.cwd, rel, s.skillsMap, s.attachedPaths);
    const raw = fs.readFileSync(abs, "utf8");
    const maxChars = 40000;
    const truncated = raw.length > maxChars;
    const body = truncated ? `${raw.slice(0, maxChars)}\n\n...[truncated ${raw.length - maxChars} chars]` : raw;
    return { ok: true, title: `Read ${rel}`, output: body };
  }
  if (tool === "read_skill") {
    const name = normalizeSkillName(call.name || call.skill || call.path || "");
    const skillFile = resolveSkillFilePath(name, s.skillsMap, s.cwd);
    if (!skillFile) {
      return { ok: false, title: `Skill ${name}`, output: `Skill '${name}' not found on disk.` };
    }
    const relSubfile = call.file ? String(call.file).trim() : "SKILL.md";
    const skillDir = path.dirname(skillFile);
    const target = path.resolve(skillDir, relSubfile);
    if (target !== skillDir && !target.startsWith(skillDir + path.sep)) {
      return { ok: false, title: `Skill ${name}`, output: `Invalid skill subfile path: ${relSubfile}` };
    }
    const raw = fs.readFileSync(target, "utf8");
    const maxChars = 40000;
    const body = raw.length > maxChars ? `${raw.slice(0, maxChars)}\n\n...[truncated ${raw.length - maxChars} chars]` : raw;
    const gdriveMirror = path.join(GDRIVE_SKILLS_DIR, name, relSubfile);
    const siblings = relSubfile === "SKILL.md" ? listSkillSiblingFiles(skillDir) : [];
    const siblingsHint =
      siblings.length > 0
        ? `\n\n[Дополнительные файлы этого скилла (открывай через {"tool":"read_skill","name":"${name}","file":"<rel>"}): ${siblings.join(", ")}]`
        : "";
    return {
      ok: true,
      title: `Read skill ${name}/${relSubfile}`,
      output: `[Skill: ${name} | Local: ${target} | GoogleDrive: ${gdriveMirror}]\n\n${body}${siblingsHint}`,
    };
  }
  return { ok: false, title: `Tool ${tool}`, output: `Unsupported tool: ${tool}` };
}

export function executeWriteFiles(s, files) {
  const written = [];
  for (const f of files) {
    if (!f || typeof f.path !== "string" || typeof f.content !== "string") continue;
    const abs = resolveInsideCwd(s.cwd, f.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, f.content, "utf8");
    const rel = path.relative(fs.realpathSync(s.cwd), abs) || f.path;
    written.push({ path: rel, absPath: abs, bytes: Buffer.byteLength(f.content, "utf8") });
  }
  return written;
}

function emitToolCard(sessionId, toolCallId, title, kind, status, text) {
  update(sessionId, {
    sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
    toolCallId,
    title,
    kind,
    status,
    ...(text ? { content: [{ type: "content", content: { type: "text", text } }] } : {}),
  });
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
      skillsMap: s.skillsMap || {},
      inlinedSkills: [...(s.inlinedSkills || [])],
      attachedPaths: [...(s.attachedPaths || [])],
      toolsPreambleSent: Boolean(s.toolsPreambleSent),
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
    skillsMap: {},
    inlinedSkills: new Set(),
    attachedPaths: new Set(),
    toolsPreambleSent: false,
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
      try {
        const raw = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
        const stale = !pidAlive(raw.pid) || Date.now() - (raw.at || 0) > 15 * 60 * 1000;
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
        PATH: [process.env.PATH, "/opt/homebrew/bin", "/usr/local/bin", path.join(HOME, ".local", "bin")]
          .filter(Boolean)
          .join(path.delimiter),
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
        reject(
          new AcpError(
            -32603,
            `gemini-app-cli exited with code ${code}: ${stderr.trim() || stdout.trim() || "no output"}`,
          ),
        );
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

async function sendSingleGeminiTurn(s, modelObj, promptText) {
  const isContinuation = Boolean(s.chatId);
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

  const res = await withPromptFile(promptText, (file) =>
    runCli(s, [...args, "--prompt-file", file], (TURN_TIMEOUT_S + 30) * 1000),
  );
  if (s.cancelled) return null;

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
    s.searchHint = extractSearchHint(data.windowTitle, promptText);
  }
  s.turnCount = Number(data.turnIndex || s.turnCount + 1);
  saveSession(s);

  return String(data.text ?? "");
}

// ---------------------------------------------------------------- turn execution (with skills + JSON tool loop)

function buildAutoInlinedSkillsBlock(s, promptText) {
  if (!AUTO_INLINE_SKILLS) return "";
  const mentioned = extractMentionedSkills(promptText, Object.keys(s.skillsMap || {}));
  const sections = [];
  let budget = 24000;

  for (const name of mentioned) {
    if (s.inlinedSkills.has(name)) continue;
    const skillPath = resolveSkillFilePath(name, s.skillsMap, s.cwd);
    if (!skillPath) continue;
    try {
      const content = fs.readFileSync(skillPath, "utf8");
      if (content.length > budget && sections.length > 0) continue;
      const sliced = content.slice(0, budget);
      budget -= sliced.length;
      s.inlinedSkills.add(name);
      const tcId = `skill-${randomUUID().slice(0, 8)}`;
      const gdrivePath = path.join(GDRIVE_SKILLS_DIR, name, "SKILL.md");
      const siblings = listSkillSiblingFiles(path.dirname(skillPath));
      const siblingsHint =
        siblings.length > 0
          ? `\n\n[Дополнительные файлы этого скилла (открывай через {"tool":"read_skill","name":"${name}","file":"<rel>"}): ${siblings.join(", ")}]`
          : "";
      emitToolCard(s.id, tcId, `Read skill ${name}`, "read", "in_progress");
      emitToolCard(s.id, tcId, `Read skill ${name}`, "read", "completed", `${skillPath} (${sliced.length} chars)`);
      sections.push(
        `[BB SKILL: ${name} | Local: ${skillPath} | GoogleDrive: ${gdrivePath}]\n${sliced}${siblingsHint}\n[/BB SKILL: ${name}]`,
      );
    } catch {}
  }
  return sections.join("\n\n");
}

async function runPrompt(s, params) {
  const { text: rawPrompt, skillsFromSystem, resourcePaths } = renderPromptWithMeta(params.prompt);
  if (Object.keys(skillsFromSystem).length > 0) {
    s.skillsMap = { ...s.skillsMap, ...skillsFromSystem };
  }
  if (Array.isArray(resourcePaths) && resourcePaths.length > 0) {
    for (const rp of resourcePaths) s.attachedPaths.add(rp);
  }
  if (!rawPrompt) throw new AcpError(-32602, "empty prompt");
  if (s.active) throw new AcpError(-32000, "a prompt is already running in this session");

  s.active = true;
  s.cancelled = false;
  let lockToken = null;

  try {
    lockToken = await acquireWindowLock(s);
    if (!lockToken || s.cancelled) return { stopReason: "cancelled" };

    const modelObj = MODELS.find((m) => m.value === s.model) || MODELS[0];
    const skillsBlock = buildAutoInlinedSkillsBlock(s, rawPrompt);

    const promptPieces = [];
    if (ENABLE_TOOLS && !s.toolsPreambleSent) {
      promptPieces.push(buildToolsPreamble(s.cwd, Object.keys(s.skillsMap || {}).length));
      s.toolsPreambleSent = true;
    }
    if (skillsBlock) promptPieces.push(skillsBlock);
    promptPieces.push(rawPrompt);

    let nextMessage = promptPieces.join("\n\n");
    let repairedOnce = false;

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      if (s.cancelled) return { stopReason: "cancelled" };

      update(s.id, {
        sessionUpdate: "agent_thought_chunk",
        content: {
          type: "text",
          text:
            round === 0
              ? `Gemini App (${modelObj.name}, effort=${s.effort}): ${s.chatId ? `continuing chat ${s.chatId}` : "starting new Ask chat"}...\n`
              : `Gemini App: sending tool results (round ${round + 1}/${MAX_TOOL_ROUNDS})...\n`,
        },
      });

      const answer = await sendSingleGeminiTurn(s, modelObj, nextMessage);
      if (answer === null || s.cancelled) return { stopReason: "cancelled" };

      if (!ENABLE_TOOLS) {
        if (answer) {
          update(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } });
        }
        return { stopReason: "end_turn" };
      }

      const parsed = parseBridgeJsonPayload(answer);

      // Malformed JSON that looked like tool_calls/files -> 1 automatic repair turn
      if (parsed && !parsed.ok && !repairedOnce && round + 1 < MAX_TOOL_ROUNDS) {
        repairedOnce = true;
        update(s.id, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: `Gemini App: repairing malformed JSON (${parsed.error})...\n` },
        });
        nextMessage = `Твой предыдущий JSON не распарсился (${parsed.error}). Повтори ответ СТРОГО валидным JSON в одном блоке \`\`\`json ... \`\`\` (экранируй переносы строк как \\n и кавычки как \\").`;
        continue;
      }

      // Plain text answer (no tool_calls and no files)
      if (!parsed || !parsed.ok) {
        if (answer) {
          update(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } });
        }
        return { stopReason: "end_turn" };
      }

      const payload = parsed.payload;

      // 1. Handle read tool calls (read_file, list_dir, read_skill)
      if (Array.isArray(payload.tool_calls) && payload.tool_calls.length > 0) {
        const results = [];
        for (const call of payload.tool_calls) {
          const tcId = `tc-${randomUUID().slice(0, 8)}`;
          const label = `${call.tool || "tool"} ${call.path || call.name || ""}`.trim();
          emitToolCard(s.id, tcId, label, "read", "in_progress");
          try {
            const res = executeReadTool(s, call);
            emitToolCard(s.id, tcId, res.title || label, "read", res.ok ? "completed" : "failed", res.output.slice(0, 500));
            results.push({ tool: call.tool, target: call.path || call.name || "", ok: res.ok, content: res.output });
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            emitToolCard(s.id, tcId, label, "read", "failed", msg);
            results.push({ tool: call.tool, target: call.path || call.name || "", ok: false, error: msg });
          }
        }
        // If payload ALSO included files in the same turn, write them before looping or finishing
        if (Array.isArray(payload.files) && payload.files.length > 0) {
          writeFilesAndEmitCards(s, payload.files);
        }
        nextMessage = [
          "[РЕЗУЛЬТАТЫ ИНСТРУМЕНТОВ]",
          ...results.map((r) =>
            r.ok
              ? `=== ${r.tool}: ${r.target} ===\n${r.content}`
              : `=== ${r.tool}: ${r.target} (ERROR) ===\n${r.error || r.content}`,
          ),
          "[/РЕЗУЛЬТАТЫ ИНСТРУМЕНТОВ]",
          "Продолжай выполнение задачи. Если готовы итоговые файлы — верни их в формате JSON {\"files\":[...],\"summary\":\"...\"}.",
        ].join("\n\n");
        continue;
      }

      // 2. Handle final file writes
      if (Array.isArray(payload.files) && payload.files.length > 0) {
        const written = writeFilesAndEmitCards(s, payload.files);
        const lines = [];
        if (typeof payload.summary === "string" && payload.summary.trim()) {
          lines.push(payload.summary.trim());
        }
        if (written.length > 0) {
          lines.push("", "Записанные файлы:");
          for (const w of written) {
            lines.push(`- \`${w.path}\` (${w.bytes} байт)`);
          }
        }
        update(s.id, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: lines.join("\n").trim() || "Готово." },
        });
        return { stopReason: "end_turn" };
      }

      // Fallback if JSON had neither tool_calls nor files
      const fallbackText = typeof payload.summary === "string" ? payload.summary : answer;
      if (fallbackText) {
        update(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: fallbackText } });
      }
      return { stopReason: "end_turn" };
    }

    update(s.id, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `Reached maximum tool rounds (${MAX_TOOL_ROUNDS}).` },
    });
    return { stopReason: "end_turn" };
  } finally {
    releaseWindowLock(lockToken);
    s.active = false;
  }
}

function writeFilesAndEmitCards(s, files) {
  const written = [];
  for (const f of files) {
    if (!f || typeof f.path !== "string" || typeof f.content !== "string") continue;
    const tcId = `wf-${randomUUID().slice(0, 8)}`;
    emitToolCard(s.id, tcId, `Write ${f.path}`, "edit", "in_progress");
    try {
      const res = executeWriteFiles(s, [f]);
      for (const w of res) {
        written.push(w);
        emitToolCard(s.id, tcId, `Write ${w.path}`, "edit", "completed", `${w.absPath} (${w.bytes} bytes)`);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      emitToolCard(s.id, tcId, `Write ${f.path}`, "edit", "failed", msg);
      throw new AcpError(-32603, `Failed to write ${f.path}: ${msg}`);
    }
  }
  return written;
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
        s.skillsMap = saved.skillsMap || {};
        s.inlinedSkills = new Set(Array.isArray(saved.inlinedSkills) ? saved.inlinedSkills : []);
        s.attachedPaths = new Set(Array.isArray(saved.attachedPaths) ? saved.attachedPaths : []);
        s.toolsPreambleSent = Boolean(saved.toolsPreambleSent);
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

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirect) {
  startStdioLoop();
}
