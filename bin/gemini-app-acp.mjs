// gemini-app-acp: Agent Client Protocol (JSON-RPC 2.0 over stdio) provider for Gemini.app (Ask mode) on macOS.
// Drives the native `gemini-app-cli` Accessibility helper in minimized background mode with:
//   - Persistent BB-session -> Gemini chatId / robinId / searchHint / skillsMap mapping
//   - Per-turn cross-process window serialization lock (released during shell/subthread waits)
//   - Model (Auto / 4 Hydrogen / 4 Neon / 4 Carbon) + Reasoning effort (Low / Medium / High)
//   - Native BB <system_instructions> + BB skills + Project/Git snapshot on Turn 1
//   - Full JSON Tool Loop (list_dir, read_file, read_skill, write_files, git_diff, run_command,
//     and native BB Bridge subthread tools: bb_spawn_agent, bb_wait_thread, bb_tell_thread, bb_list_threads, bb_thread_output)
// Verified on macOS only.

import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

export const VERSION = "0.4.0";

const HOME = os.homedir();
const STATE_DIR = process.env.GEMINI_APP_STATE_DIR || path.join(HOME, ".gemini-app-bridge");
const SESSIONS_FILE = process.env.GEMINI_APP_SESSIONS || path.join(STATE_DIR, "acp-sessions.json");
const POOL_FILE = process.env.GEMINI_APP_POOL_FILE || path.join(STATE_DIR, "account-pool.json");
const LOCK_FILE = process.env.GEMINI_APP_LOCK_FILE || path.join(STATE_DIR, "window.lock");
const PROMPT_DIR = path.join(STATE_DIR, "acp-prompts");
const GDRIVE_ROOT = path.join(HOME, "Library", "CloudStorage", "GoogleDrive-ki.vechkasov@gmail.com", "Мой диск");
const GDRIVE_SKILLS_DIR = process.env.GEMINI_APP_GDRIVE_SKILLS_DIR || path.join(GDRIVE_ROOT, "bb-skills");
const EXTRA_PATH = ["/opt/homebrew/bin", "/usr/local/bin", path.join(HOME, ".local", "bin"), process.env.PATH]
  .filter(Boolean)
  .join(path.delimiter);

function resolveBbBin() {
  if (process.env.GEMINI_APP_BB_BIN) return process.env.GEMINI_APP_BB_BIN;
  for (const p of ["/opt/homebrew/bin/bb", "/usr/local/bin/bb", path.join(HOME, ".local", "bin", "bb")]) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {}
  }
  return "bb";
}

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
  { value: "gemini-auto", name: "Gemini Auto · Ask", cliArg: "auto", supportsEffort: false },
  { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen · Ask", cliArg: "hydrogen", supportsEffort: true },
  { value: "gemini-4-carbon", name: "Gemini 4 Carbon · Ask", cliArg: "carbon", supportsEffort: true },
  { value: "gemini-4-neon", name: "Gemini 4 Neon · Ask", cliArg: "neon", supportsEffort: true },
];

export const EFFORTS = [
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
];

export function effortsForModel(modelId) {
  const m = MODELS.find((x) => x.value === modelId);
  return m && m.supportsEffort === false ? [] : EFFORTS;
}

export function normalizeEffortForModel(modelId, rawEffort) {
  const allowed = effortsForModel(modelId);
  if (allowed.length === 0) return "";
  return allowed.some((e) => e.value === rawEffort) ? rawEffort : allowed[0].value;
}

const DEFAULT_MODEL_ENV = (process.env.GEMINI_APP_DEFAULT_MODEL || "gemini-4-hydrogen").trim();
const DEFAULT_EFFORT_ENV = (process.env.GEMINI_APP_DEFAULT_EFFORT || "medium").trim();
const DEFAULT_MODEL = MODELS.some((m) => m.value === DEFAULT_MODEL_ENV) ? DEFAULT_MODEL_ENV : "gemini-4-hydrogen";
const DEFAULT_EFFORT = EFFORTS.some((e) => e.value === DEFAULT_EFFORT_ENV) ? DEFAULT_EFFORT_ENV : "medium";
const FORWARD_INSTRUCTIONS = process.env.GEMINI_APP_FORWARD_INSTRUCTIONS !== "0";
const LOAD_AGENTS_MD = process.env.GEMINI_APP_LOAD_AGENTS_MD !== "0";
const ENABLE_TOOLS = process.env.GEMINI_APP_ENABLE_TOOLS !== "0";
const ENABLE_SHELL = process.env.GEMINI_APP_ENABLE_SHELL !== "0";
const NATIVE_MCP = process.env.GEMINI_APP_NATIVE_MCP === "1";
const MCP_CONNECTOR = (process.env.GEMINI_APP_MCP_CONNECTOR || "Bb Gemini Commander").trim();
const AUTO_INLINE_SKILLS = process.env.GEMINI_APP_AUTO_INLINE_SKILLS !== "0";
const CUSTOM_PREAMBLE = (process.env.GEMINI_APP_CUSTOM_PREAMBLE || "").trim();
const MAX_TOOL_ROUNDS = Math.max(1, Math.min(30, Number(process.env.GEMINI_APP_MAX_TOOL_ROUNDS || 16)));
const KEEP_MINIMIZED = process.env.GEMINI_APP_KEEP_MINIMIZED !== "0";
const TURN_TIMEOUT_S = Math.max(30, Number(process.env.GEMINI_APP_TURN_TIMEOUT || 300));
const QUEUE_TIMEOUT_MS = Math.max(5, Number(process.env.GEMINI_APP_QUEUE_TIMEOUT || 900)) * 1000;
const REFUSAL_RETRIES = Math.max(0, Math.min(3, Number(process.env.GEMINI_APP_REFUSAL_RETRIES ?? 1)));
const POOL_STRATEGY_RAW = (process.env.GEMINI_APP_POOL_STRATEGY || "round-robin").trim().toLowerCase();
const POOL_STRATEGY = ["round-robin", "least-used", "pinned"].includes(POOL_STRATEGY_RAW)
  ? POOL_STRATEGY_RAW
  : "round-robin";
const PINNED_ACCOUNT = (process.env.GEMINI_APP_PINNED_ACCOUNT || "").trim().toLowerCase();
const ACCOUNT_COOLDOWN_MINUTES = Math.max(1, Math.min(720, Number(process.env.GEMINI_APP_COOLDOWN_MINUTES || 30)));
const FAILOVER_ON_LIMIT = process.env.GEMINI_APP_FAILOVER_ON_LIMIT !== "0";
const POOL_DISCOVERY_TTL_MS = 10 * 60 * 1000;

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
    candidates.push(path.join(cwd, ".claude", "skills", clean, "SKILL.md"));
    candidates.push(path.join(cwd, ".agents", "skills", clean, "SKILL.md"));
    candidates.push(path.join(cwd, ".gemini", "skills", clean, "SKILL.md"));
    candidates.push(path.join(cwd, ".codex", "skills", clean, "SKILL.md"));
    candidates.push(path.join(cwd, ".bb", "skills", clean, "SKILL.md"));
    candidates.push(path.join(cwd, "skills", clean, "SKILL.md"));
  }
  candidates.push(path.join(GDRIVE_SKILLS_DIR, clean, "SKILL.md"));
  candidates.push(path.join(HOME, ".bb", "skills", clean, "SKILL.md"));
  candidates.push(path.join(HOME, ".agents", "skills", clean, "SKILL.md"));
  candidates.push(path.join(HOME, ".claude", "skills", clean, "SKILL.md"));
  candidates.push(path.join(HOME, ".codex", "skills", clean, "SKILL.md"));
  candidates.push(path.join(HOME, ".gemini", "config", "skills", clean, "SKILL.md"));
  candidates.push(path.join(HOME, "workspace", "getbb-service", "bb-plugin-content-factory", "skills", clean, "SKILL.md"));

  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}

export function compactSkillsCatalogInInstructions(body) {
  const marker = "Available bb skills:";
  const idx = body.indexOf(marker);
  if (idx < 0) return body;
  const before = body.slice(0, idx);
  const rest = body.slice(idx + marker.length);
  const lines = rest.split(/\r?\n/);
  const names = [];
  let endLine = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /^-\s+([^\s:]+):\s+.*?\(SKILL\.md:\s*[^)\r\n]+\)\s*$/.exec(line);
    if (m) {
      names.push(normalizeSkillName(m[1]));
      endLine = i + 1;
    } else if (line.trim() === "" && names.length === 0) {
      endLine = i + 1;
    } else if (names.length > 0) {
      break;
    }
  }
  if (names.length === 0) return body;
  const after = lines.slice(endLine).join("\n");
  const compact = `Available bb skills (${names.length}, open via read_skill when needed): ${names.join(", ")}`;
  return `${before}${compact}${after ? "\n" + after : ""}`;
}

export function stripSystemInstructions(text) {
  const raw = String(text || "");
  if (FORWARD_INSTRUCTIONS) {
    // Keep BB <system_instructions> intact (BB harness, custom-instructions, thread-instructions),
    // compacting the verbose `Available bb skills:` catalog into a 1-line index (full paths are already in s.skillsMap).
    const maxSysChars = 48000;
    return raw
      .replace(/<system_instructions>([\s\S]*?)<\/system_instructions>/gi, (_m, inner) => {
        const body = compactSkillsCatalogInInstructions(String(inner || "").trim());
        if (body.length <= maxSysChars) return `<system_instructions>\n${body}\n</system_instructions>`;
        const head = body.slice(0, 28000);
        const tail = body.slice(-19000);
        return `<system_instructions>\n${head}\n\n...[truncated ${body.length - 47000} chars]...\n\n${tail}\n</system_instructions>`;
      })
      .trim();
  }
  const stripped = raw.replace(/<system_instructions>[\s\S]*?<\/system_instructions>\s*/gi, "").trim();
  return stripped || raw.trim();
}

export function loadAgentsMdBlock(cwd) {
  if (!LOAD_AGENTS_MD) return "";
  const seen = new Set();
  const blocks = [];

  function tryLoad(filePath, tag, maxChars) {
    if (!filePath) return;
    let real;
    try {
      real = fs.realpathSync(filePath);
    } catch {
      return;
    }
    if (seen.has(real)) return;
    seen.add(real);
    try {
      const raw = fs.readFileSync(real, "utf8").trim();
      if (!raw) return;
      const body = raw.length <= maxChars ? raw : `${raw.slice(0, maxChars)}\n\n...[truncated ${raw.length - maxChars} chars]`;
      blocks.push(`<${tag} path="${real}">\n${body}\n</${tag}>`);
    } catch {}
  }

  // 1. Global user rules (~/AGENTS.md)
  tryLoad(path.join(HOME, "AGENTS.md"), "global_agents_md", 16000);

  // 2. Project / section rules (<cwd>/AGENTS.md or fallback <cwd>/CLAUDE.md)
  if (cwd) {
    const projAgents = path.join(cwd, "AGENTS.md");
    const projClaude = path.join(cwd, "CLAUDE.md");
    if (fs.existsSync(projAgents)) tryLoad(projAgents, "project_agents_md", 16000);
    else if (fs.existsSync(projClaude)) tryLoad(projClaude, "project_agents_md", 16000);
  }

  return blocks.join("\n\n");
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

export function buildProjectSnapshot(cwd) {
  const lines = [];
  const bbProjectId = process.env.BB_PROJECT_ID || "";
  const bbThreadId = process.env.BB_THREAD_ID || "";
  const bbEnvId = process.env.BB_ENVIRONMENT_ID || "";
  const bbServerUrl = process.env.BB_SERVER_URL || "";

  lines.push(`Рабочая папка проекта (cwd): ${cwd}`);
  if (bbProjectId || bbThreadId || bbEnvId) {
    const meta = [
      bbProjectId && `BB_PROJECT_ID=${bbProjectId}`,
      bbThreadId && `BB_THREAD_ID=${bbThreadId}`,
      bbEnvId && `BB_ENVIRONMENT_ID=${bbEnvId}`,
      bbServerUrl && `BB_SERVER_URL=${bbServerUrl}`,
    ].filter(Boolean);
    lines.push(`Контекст сессии BB: ${meta.join(" · ")}`);
  }

  const wsRoot = path.join(HOME, "workspace") + path.sep;
  if (cwd.startsWith(wsRoot)) {
    const relWs = cwd.slice(wsRoot.length);
    lines.push(`Зеркало на Google Диске: Мой диск/workspace/${relWs}`);
  }

  try {
    const entries = fs
      .readdirSync(cwd, { withFileTypes: true })
      .filter((e) => !["node_modules", ".git", "dist", ".next", ".nuxt", ".turbo", ".DS_Store"].includes(e.name))
      .slice(0, 40)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    if (entries.length > 0) {
      lines.push(`Файлы верхнего уровня: ${entries.join(", ")}`);
    }
    if (ENABLE_SHELL) {
      const hasAif =
        fs.existsSync(path.join(cwd, ".ai-factory.json")) || fs.existsSync(path.join(cwd, ".ai-factory"));
      if (hasAif) {
        lines.push(
          "AI Factory обнаружен (.ai-factory.json / .ai-factory/): читай .ai-factory/skill-context/ и используй run_command для команд `bb plugin run aif-chat ...` и `bb thread ...`.",
        );
      }
    }
    const localSkills = new Set();
    for (const relDir of [".claude/skills", ".agents/skills", ".gemini/skills", ".codex/skills", ".bb/skills", "skills"]) {
      const dir = path.join(cwd, relDir);
      try {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (e.name.startsWith(".")) continue;
          if ((e.isDirectory() || e.isSymbolicLink()) && fs.existsSync(path.join(dir, e.name, "SKILL.md"))) {
            localSkills.add(e.name);
          }
        }
      } catch {}
    }
    if (localSkills.size > 0) {
      const sorted = [...localSkills].sort();
      lines.push(`Локальные скиллы проекта (${sorted.length}, открывай через read_skill): ${sorted.join(", ")}`);
    }
  } catch {}

  if (!ENABLE_SHELL) {
    return lines.join("\n");
  }

  try {
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString("utf8")
      .trim();
    if (branch) {
      let remote = "";
      try {
        remote = execFileSync("git", ["remote", "get-url", "origin"], {
          cwd,
          timeout: 1500,
          stdio: ["ignore", "pipe", "ignore"],
        })
          .toString("utf8")
          .trim();
      } catch {}
      let dirty = "";
      try {
        const st = execFileSync("git", ["status", "--short"], {
          cwd,
          timeout: 2000,
          stdio: ["ignore", "pipe", "ignore"],
        })
          .toString("utf8")
          .trim();
        if (st) {
          const stLines = st.split("\n");
          dirty = ` · изменено файлов: ${stLines.length}`;
        }
      } catch {}
      lines.push(`Git: ветка \`${branch}\`${remote ? ` · origin: ${remote}` : ""}${dirty}`);
    }
  } catch {}

  return lines.join("\n");
}

export function isDestructiveCommand(cmd) {
  const s = String(cmd || "");
  // Block permanent rm -rf / rm -r on non-/tmp paths (enforces macOS Trash-only rule)
  const rmRe = /(?:^|[;&|]\s*)(?:sudo\s+)?(?:\/bin\/)?rm\s+([^\n;&|]+)/g;
  let m;
  while ((m = rmRe.exec(s)) !== null) {
    const args = m[1].trim().split(/\s+/).filter((a) => !a.startsWith("-"));
    if (args.length === 0) continue;
    const allTmp = args.every((a) => {
      const clean = a.replace(/^['"]|['"]$/g, "");
      return clean.startsWith("/tmp/") || clean.startsWith("/var/tmp/");
    });
    if (!allTmp) return true;
  }
  return false;
}

export function buildToolsPreamble(cwd, availableSkillsCount, options = {}) {
  const nativeMcp = options.nativeMcp ?? NATIVE_MCP;
  const mcpConnector = (options.mcpConnector ?? MCP_CONNECTOR).trim() || "Bb Gemini Commander";
  if (nativeMcp) {
    const isCommander = /commander/i.test(mcpConnector);
    if (isCommander) {
      return [
        `[BB NATIVE MCP MODE — КОННЕКТОР "${mcpConnector}"]`,
        buildProjectSnapshot(cwd),
        `У тебя подключён нативный Rust MCP-коннектор "${mcpConnector}" (27 инструментов). Для всех действий с файлами, кодом, терминалом, BB Hub, AI Factory (AIF) и MCPHub вызывай ЕГО ИНСТРУМЕНТЫ НАТИВНО (можно параллельно в одном ходе), НЕ пиши JSON-блоки вручную и НЕ открывай Canvas:`,
        "- BB Hub и скиллы: `bb_get_instructions` (загрузить ~/AGENTS.md и правила проекта), `bb_skills_list` (поиск по всем скиллам BB Hub, вкл. AIF), `bb_skill_read` (прочитать SKILL.md и reference-файлы скилла), `bb_projects_list`, `bb_threads` (`list`/`show`/`output`/`spawn`/`tell` для запуска и проверки дочерних тредов BB).",
        "- Файлы и поиск: `read_file`, `read_multiple_files`, `write_file`, `edit_block`, `create_directory`, `list_directory`, `move_file`, `trash_file` (используй trash, не rm), `get_file_info`, `search_files`, `search_code`.",
        cwd
          ? `- ВАЖНО про пути файлов: всегда передавай ПОЛНЫЕ АБСОЛЮТНЫЕ пути внутри \`${cwd}\` (например \`${cwd}/README.md\`), а не короткие относительные имена!`
          : "",
        "- Терминал и процессы: `start_process`, `read_process_output`, `interact_with_process`, `list_sessions`, `force_terminate`, `list_processes`, `kill_process`, `get_system_info`.",
        "- MCPHub (Telegram, SEO, GitHub, базы данных и внешние MCP-серверы): `mcphub_search`, `mcphub_call`.",
        availableSkillsCount > 0
          ? `Доступно скиллов BB в сессии: ${availableSkillsCount} (ищи через \`bb_skills_list\` и читай через \`bb_skill_read(skill="...")\`).`
          : "",
        CUSTOM_PREAMBLE ? `Дополнительные правила пользователя:\n${CUSTOM_PREAMBLE}` : "",
        "После выполнения инструментов отвечай обычным чистым Markdown-текстом.",
        "[КОНЕЦ ИНСТРУКЦИИ MCP]",
      ]
        .filter(Boolean)
        .join("\n");
    }
    return [
      `[BB NATIVE MCP MODE — КОННЕКТОР "${mcpConnector}"]`,
      buildProjectSnapshot(cwd),
      `У тебя подключён нативный MCP-коннектор "${mcpConnector}". Для всех действий с файлами, Git, BB, MetaMCP и поиском по коду вызывай ЕГО ИНСТРУМЕНТЫ НАТИВНО (можно параллельно в одном ходе), НЕ пиши JSON-блоки вручную и НЕ открывай Canvas:`,
      "- BB Hub: `bb_projects`, `bb_threads`, `bb_agent` (spawn/tell/wait/stop дочерних тредов `agy`/`codex`/`claude-code`/`pi`).",
      "- Файлы и команды Mac mini: `ws_list_dir`, `ws_read_file` (вкл. `skillName` и `listSkills=true`), `ws_write_file`, `ws_git`, `ws_run_command` (используй `/usr/bin/trash`, не `rm`).",
      cwd
        ? `- ВАЖНО про пути файлов: всегда передавай в \`ws_list_dir\`, \`ws_read_file\`, \`ws_write_file\` ПОЛНЫЕ АБСОЛЮТНЫЕ пути внутри \`${cwd}\` (например \`${cwd}/brief.md\`), а не короткие относительные имена!`
        : "",
      "- MetaMCP (все MCP-серверы Mac mini + Oracle Hub): `metamcp_discover`, `metamcp_call`.",
      "- Code Intelligence: `repowise_query`, `gitnexus_query` (используй до grep).",
      availableSkillsCount > 0
        ? `Доступно скиллов BB в сессии: ${availableSkillsCount} (читай через \`ws_read_file(skillName="...")\`).`
        : "",
      CUSTOM_PREAMBLE ? `Дополнительные правила пользователя:\n${CUSTOM_PREAMBLE}` : "",
      "После выполнения инструментов отвечай обычным чистым Markdown-текстом.",
      "[КОНЕЦ ИНСТРУКЦИИ MCP]",
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (!ENABLE_SHELL) {
    // Lean, non-triggering JSON-exchange preamble for Content Factory / writer workflows.
    // Explicitly frames Gemini as a text-only model whose JSON output is parsed externally,
    // avoiding consumer Gemini self-capability refusals (especially on Neon High).
    return [
      "Формат JSON-обмена с внешним редактором контента (ты работаешь только с текстом — внешняя программа пользователя сама читает и сохраняет файлы по твоему JSON; редактор Canvas не открывай):",
      buildProjectSnapshot(cwd),
      "",
      "1. Если нужно получить текст файла или инструкции скилла — ответь СТРОГО одним блоком ```json ... ``` без текста снаружи, и программа пришлёт содержимое в следующем сообщении:",
      "```json",
      '{"tool_calls":[{"tool":"list_dir","path":"."},{"tool":"read_file","path":"brief.md"},{"tool":"read_skill","name":"skill-name","file":"SKILL.md"}]}',
      "```",
      "",
      "2. Когда итоговый текст готов — верни его СТРОГО в одном блоке ```json ... ``` без текста снаружи (Markdown-разметка #, ##, **, таблицы внутри JSON сохраняется без потерь; если в задании просят итоговый блок вроде ```yaml\\nready: true\\nfile: ...\\n```, помести его внутрь поля summary):",
      "```json",
      '{"files":[{"path":"article.md","content":"# Заголовок\\n\\nПолный текст..."}],"summary":"Краткий итог"}',
      "```",
      availableSkillsCount > 0
        ? `Доступно скиллов: ${availableSkillsCount} (запрашивай через read_skill по имени и опц. file для references/*.md).`
        : "",
      CUSTOM_PREAMBLE ? `Дополнительные правила:\n${CUSTOM_PREAMBLE}` : "",
      "Если работа с файлами не нужна — отвечай обычным текстом.",
    ]
      .filter(Boolean)
      .join("\n");
  }

  const shellExamples = [
    '{"tool":"git_diff","ref":"HEAD"}',
    '{"tool":"run_command","command":"bb status"}',
    '{"tool":"bb_spawn_agent","provider":"agy","model":"","title":"Task worker","prompt":"..."}',
    '{"tool":"bb_wait_thread","threadId":"thr_..."}',
    '{"tool":"bb_tell_thread","threadId":"thr_...","message":"..."}',
    '{"tool":"bb_list_threads"}',
  ].join(",");

  return [
    "[BB AGENT BRIDGE — ЛОКАЛЬНЫЕ ИНСТРУМЕНТЫ И ОРКЕСТРАЦИЯ BB]",
    buildProjectSnapshot(cwd),
    "ВАЖНО: НЕ открывай редактор Canvas. Когда нужно прочитать локальные файлы/скиллы, выполнить команду, запустить субтред BB или сохранить файлы на диск, отвечай СТРОГО одним валидным блоком ```json ... ``` без текста снаружи.",
    "",
    "Формат 1 — вызов инструментов (можно комбинировать несколько вызовов и даже сразу писать файлы в одном JSON: сначала запишутся `files`, затем выполнятся `tool_calls`):",
    "```json",
    `{"tool_calls":[{"tool":"list_dir","path":"."},{"tool":"read_file","path":"relative/or/abs/path.md"},{"tool":"read_skill","name":"skill-name","file":"SKILL.md"},${shellExamples}]}`,
    "```",
    [
      "Инструменты BB Bridge и shell:",
      "- `run_command`: выполняет команду zsh в `cwd` (доступны `bb`, `git`, `ai-factory`, `npm`, переменные `$BB_PROJECT_ID`, `$BB_THREAD_ID`, `$BB_ENVIRONMENT_ID`, `$BB_SERVER_URL`). Для удаления файлов используй `/usr/bin/trash`, не `rm`.",
      "- `git_diff`: read-only `git status` + `git diff` (опционально `ref`, `path`).",
      "- `bb_spawn_agent`: создаёт нативный дочерний субтред BB (`--parent-self`) для любого провайдера (`agy`, `claude-code`, `codex`, `pi` и т.д. — используй Antigravity/Codex/Claude для кодинга и тестов, чтобы беречь их лимиты на планировании/ревью). Можно спавнить сразу несколько воркеров в одном `tool_calls`.",
      "- `bb_wait_thread`: ждёт завершения субтреда (`threadId`, опц. `timeoutSec`) и возвращает его финальный вывод.",
      "- `bb_tell_thread`: отправляет правки/сообщение в существующий субтред (`threadId`, `message`).",
      "- `bb_list_threads` / `bb_thread_output`: список тредов текущего проекта BB и чтение вывода треда.",
    ].join("\n"),
    "",
    "Формат 2 — итоговая запись/обновление одного или нескольких файлов на диск (Markdown-разметка #, ##, **, |---| внутри JSON сохраняется на 100%):",
    "```json",
    '{"files":[{"path":"04-drafts/article.md","content":"# Заголовок\\n\\nПолный текст..."}],"summary":"Краткий итог выполненной работы для чата BB"}',
    "```",
    "Если задание просит вернуть в чат конкретный блок итога (например ```yaml\\nready: true\\nfile: ...\\n```), вставь его прямо внутрь поля summary.",
    "Если задание — прайминг скиллов (просит открыть SKILL.md и ответить «ready»), сначала вызови read_skill через Формат 1 (если текст скилла ещё не приложен выше), а после получения ответь «ready».",
    availableSkillsCount > 0
      ? `Доступно скиллов BB в сессии: ${availableSkillsCount} (используй read_skill по имени скилла и при необходимости параметр file для ORIGINAL.md / references/*.md).`
      : "",
    CUSTOM_PREAMBLE ? `Дополнительные правила пользователя:\n${CUSTOM_PREAMBLE}` : "",
    "Если задача — обычный разговорный вопрос без работы с файлами и командами, отвечай обычным текстом.",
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
    if (abs === path.join(HOME, "AGENTS.md") || abs === path.join(HOME, "CLAUDE.md")) {
      return abs;
    }
    const allowedSkillDirs = [
      GDRIVE_SKILLS_DIR,
      path.join(HOME, ".bb", "skills"),
      path.join(HOME, ".agents", "skills"),
      path.join(HOME, ".claude", "skills"),
      path.join(HOME, ".codex", "skills"),
      "/tmp",
      "/private/tmp",
      ...Object.values(skillsMap || {}).map((sp) => path.dirname(sp)),
    ].filter(Boolean);
    if (allowedSkillDirs.some((d) => abs === d || abs.startsWith(d + path.sep))) {
      return abs;
    }
    throw new Error(`Read path outside workspace cwd and skill directories: ${targetPath}`);
  }
}

// Shell used by the `run_command` tool. macOS keeps the login zsh (user PATH, aliases);
// other POSIX hosts fall back to /bin/sh when zsh is absent; Windows goes through cmd.exe
// with the same verbatim quoting Node uses for `shell: true`.
export function resolveShellInvocation(cmd, platform = process.platform) {
  if (platform === "win32") {
    return {
      bin: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", `"${cmd}"`],
      windowsVerbatimArguments: true,
    };
  }
  for (const zsh of ["/bin/zsh", "/usr/bin/zsh"]) {
    try {
      fs.accessSync(zsh, fs.constants.X_OK);
      return { bin: zsh, args: ["-lc", cmd] };
    } catch {}
  }
  return { bin: "/bin/sh", args: ["-c", cmd] };
}

// Child env with the extended PATH. On Windows env keys are case-insensitive, so drop
// every existing PATH spelling (usually `Path`) to avoid duplicate keys in the child.
export function buildChildEnv(extra = {}, platform = process.platform) {
  const env = { ...process.env };
  if (platform === "win32") {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === "PATH") delete env[key];
    }
  }
  return { ...env, PATH: EXTRA_PATH, ...extra };
}

function runShellOrExec(s, bin, args, opts = {}) {
  return new Promise((resolve) => {
    const timeoutMs = Math.max(5000, Math.min(1800_000, Number(opts.timeoutSec || 180) * 1000));
    const child = spawn(bin, args, {
      cwd: opts.cwd || s.cwd,
      env: buildChildEnv(opts.env || {}),
      stdio: ["ignore", "pipe", "pipe"],
      windowsVerbatimArguments: Boolean(opts.windowsVerbatimArguments),
    });
    s.child = child;
    let out = "";
    let err = "";
    let timedOut = false;
    const cap = 48000;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch {}
    }, timeoutMs);

    child.stdout.on("data", (d) => {
      if (out.length < cap) out += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      if (err.length < cap) err += d.toString("utf8");
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      if (s.child === child) s.child = null;
      resolve({ ok: false, code: -1, stdout: out, stderr: String(e?.message || e) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (s.child === child) s.child = null;
      resolve({
        ok: !timedOut && code === 0,
        code: code ?? -1,
        timedOut,
        stdout: out,
        stderr: err,
      });
    });
  });
}

function truncateToolText(text, maxChars = 24000) {
  const str = String(text || "");
  if (str.length <= maxChars) return str;
  return `${str.slice(0, maxChars)}\n\n...[truncated ${str.length - maxChars} chars]`;
}

export async function executeToolAsync(s, call) {
  const tool = String(call?.tool || "").trim();
  if (tool === "list_dir" || tool === "read_file" || tool === "read_skill") {
    return { ...executeReadTool(s, call), kind: "read" };
  }

  if (!ENABLE_SHELL) {
    return { ok: false, kind: "execute", title: `Tool ${tool}`, output: "Shell and BB Bridge tools are disabled in plugin settings." };
  }

  if (tool === "git_diff") {
    const ref = call.ref ? String(call.ref).trim() : "";
    const targetPath = call.path ? String(call.path).trim() : "";
    const st = await runShellOrExec(s, "git", ["status", "--short"], { timeoutSec: 15 });
    const diffArgs = ["diff"];
    if (ref) diffArgs.push(ref);
    if (targetPath) diffArgs.push("--", targetPath);
    const df = await runShellOrExec(s, "git", diffArgs, { timeoutSec: 30 });
    const combined = [
      "--- git status --short ---",
      st.stdout.trim() || "(clean)",
      "--- git diff ---",
      df.stdout.trim() || "(no diff)",
      df.stderr.trim() ? `--- stderr ---\n${df.stderr.trim()}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    return {
      ok: df.ok || st.ok,
      kind: "read",
      title: `Git diff${ref ? ` ${ref}` : ""}${targetPath ? ` ${targetPath}` : ""}`,
      output: truncateToolText(combined),
    };
  }

  if (tool === "run_command") {
    const cmd = String(call.command || call.cmd || "").trim();
    if (!cmd) return { ok: false, kind: "execute", title: "Run command", output: "Empty command." };
    if (isDestructiveCommand(cmd)) {
      return {
        ok: false,
        kind: "execute",
        title: `Blocked: ${cmd.slice(0, 60)}`,
        output: "Blocked permanent deletion via `rm` on non-/tmp paths. Use `/usr/bin/trash <path>` instead.",
      };
    }
    const timeoutSec = Math.max(10, Math.min(1200, Number(call.timeoutSec || call.timeout || 180)));
    const shell = resolveShellInvocation(cmd);
    const res = await runShellOrExec(s, shell.bin, shell.args, {
      timeoutSec,
      windowsVerbatimArguments: shell.windowsVerbatimArguments,
    });
    const combined = [
      `exitCode: ${res.code}${res.timedOut ? " (TIMED OUT)" : ""}`,
      res.stdout.trim() ? `stdout:\n${res.stdout.trim()}` : "",
      res.stderr.trim() ? `stderr:\n${res.stderr.trim()}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    return {
      ok: res.ok,
      kind: "execute",
      title: `Run: ${cmd.slice(0, 72)}`,
      output: truncateToolText(combined),
    };
  }

  const bbBin = resolveBbBin();

  if (tool === "bb_spawn_agent") {
    const prompt = String(call.prompt || "").trim();
    if (!prompt) return { ok: false, kind: "execute", title: "Spawn BB agent", output: "Missing prompt for bb_spawn_agent." };
    const provider = String(call.provider || call.providerId || "").trim();
    const model = String(call.model || "").trim();
    const reasoning = String(call.reasoning || call.reasoningLevel || "").trim();
    const title = String(call.title || "").trim();
    const permissionMode = String(call.permissionMode || "full").trim();
    const projectId = String(call.projectId || process.env.BB_PROJECT_ID || "").trim();
    const envId = String(call.environmentId || process.env.BB_ENVIRONMENT_ID || "").trim();
    const parentThreadId = String(process.env.BB_THREAD_ID || "").trim();

    const tmpPrompt = path.join(os.tmpdir(), `ga-bb-prompt-${randomUUID().slice(0, 8)}.txt`);
    fs.writeFileSync(tmpPrompt, prompt, { mode: 0o600 });
    const args = ["thread", "spawn", "--prompt-file", tmpPrompt, "--permission-mode", permissionMode, "--json"];
    if (projectId) args.push("--project", projectId);
    if (envId) args.push("--environment", envId);
    if (parentThreadId) {
      args.push("--parent-thread", parentThreadId, "--lifecycle-owner-thread", parentThreadId, "--parent-notifications", "off");
    }
    if (provider) args.push("--provider", provider);
    if (model) args.push("--model", model);
    if (reasoning) args.push("--reasoning-level", reasoning);
    if (title) args.push("--title", title);

    try {
      const res = await runShellOrExec(s, bbBin, args, { timeoutSec: 60 });
      const text = (res.stdout || res.stderr || "").trim();
      return {
        ok: res.ok,
        kind: "execute",
        title: `Spawn ${provider || "agent"}${title ? `: ${title.slice(0, 48)}` : ""}`,
        output: truncateToolText(text || `exitCode=${res.code}`),
      };
    } finally {
      try { fs.unlinkSync(tmpPrompt); } catch {}
    }
  }

  if (tool === "bb_wait_thread") {
    const threadId = String(call.threadId || call.id || "").trim();
    if (!threadId) return { ok: false, kind: "execute", title: "Wait thread", output: "Missing threadId." };
    const timeoutSec = Math.max(15, Math.min(1800, Number(call.timeoutSec || call.timeout || 600)));
    const waitRes = await runShellOrExec(s, bbBin, ["thread", "wait", threadId, "--timeout", `${timeoutSec}s`, "--json"], {
      timeoutSec: timeoutSec + 15,
    });
    const outRes = await runShellOrExec(s, bbBin, ["thread", "output", threadId], { timeoutSec: 30 });
    const combined = [
      `wait: ${(waitRes.stdout || waitRes.stderr || "").trim()}`,
      `--- thread output (${threadId}) ---`,
      (outRes.stdout || outRes.stderr || "(empty output)").trim(),
    ].join("\n");
    return {
      ok: waitRes.ok,
      kind: "execute",
      title: `Wait ${threadId}`,
      output: truncateToolText(combined),
    };
  }

  if (tool === "bb_tell_thread") {
    const threadId = String(call.threadId || call.id || "").trim();
    const message = String(call.message || call.prompt || "").trim();
    if (!threadId || !message) {
      return { ok: false, kind: "execute", title: "Tell thread", output: "Missing threadId or message." };
    }
    const tmpMsg = path.join(os.tmpdir(), `ga-bb-tell-${randomUUID().slice(0, 8)}.txt`);
    fs.writeFileSync(tmpMsg, message, { mode: 0o600 });
    try {
      const res = await runShellOrExec(s, bbBin, ["thread", "tell", threadId, "--message-file", tmpMsg, "--json"], { timeoutSec: 60 });
      return {
        ok: res.ok,
        kind: "execute",
        title: `Tell ${threadId}`,
        output: truncateToolText((res.stdout || res.stderr || `exitCode=${res.code}`).trim()),
      };
    } finally {
      try { fs.unlinkSync(tmpMsg); } catch {}
    }
  }

  if (tool === "bb_thread_output") {
    const threadId = String(call.threadId || call.id || "").trim();
    if (!threadId) return { ok: false, kind: "read", title: "Thread output", output: "Missing threadId." };
    const res = await runShellOrExec(s, bbBin, ["thread", "output", threadId], { timeoutSec: 30 });
    return {
      ok: res.ok,
      kind: "read",
      title: `Output ${threadId}`,
      output: truncateToolText((res.stdout || res.stderr || "(empty)").trim()),
    };
  }

  if (tool === "bb_list_threads") {
    const projectId = String(call.projectId || process.env.BB_PROJECT_ID || "").trim();
    const args = ["thread", "list", "--json"];
    if (projectId) args.push("--project", projectId);
    const res = await runShellOrExec(s, bbBin, args, { timeoutSec: 30 });
    return {
      ok: res.ok,
      kind: "read",
      title: "List BB threads",
      output: truncateToolText((res.stdout || res.stderr || "[]").trim(), 12000),
    };
  }

  return { ok: false, kind: "execute", title: `Tool ${tool}`, output: `Unsupported tool: ${tool}` };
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
      account: s.account || null,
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
      lastUserPrompt: s.lastUserPrompt || null,
      lastAssistantSnippet: s.lastAssistantSnippet || null,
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
  const modelEfforts = effortsForModel(s.model);
  const currentEffort = modelEfforts.length > 0 ? normalizeEffortForModel(s.model, s.effort) : "";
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
      currentValue: currentEffort,
      options: modelEfforts,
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
    account: null,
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
    lastUserPrompt: null,
    lastAssistantSnippet: null,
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
    if (effortsForModel(s.model).length > 0) {
      s.effort = normalizeEffortForModel(s.model, s.effort);
    }
  } else if (configId === "effort") {
    const allowed = effortsForModel(s.model);
    if (allowed.length === 0) return;
    if (!allowed.some((e) => e.value === value)) throw new AcpError(-32602, `unknown reasoning level ${value}`);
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

// ---------------------------------------------------------------- multi-account pooler

const RATE_LIMIT_PATTERNS = [
  "you've reached your limit",
  "you have reached your limit",
  "reached the limit",
  "usage limit",
  "rate limit",
  "quota exceeded",
  "too many requests",
  "limit resets",
  "вы достигли лимита",
  "достигнут лимит",
  "превышен лимит",
  "исчерпан лимит",
  "лимит запросов",
  "лимит использования",
  "попробуйте снова позже",
  "try again later",
];

export function detectRateLimitMessage(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed || trimmed.length > 650) return false;
  const low = trimmed.toLowerCase();
  return RATE_LIMIT_PATTERNS.some((p) => low.includes(p));
}

export function createEmptyPool() {
  return {
    version: 1,
    discoveredAt: 0,
    lastPickedIndex: -1,
    activeEmail: null,
    slotToEmail: {},
    accounts: {},
  };
}

export function loadAccountPool(poolFile = POOL_FILE) {
  try {
    const raw = JSON.parse(fs.readFileSync(poolFile, "utf8"));
    if (raw && typeof raw === "object") {
      return {
        version: 1,
        discoveredAt: Number(raw.discoveredAt || 0),
        lastPickedIndex: Number.isInteger(raw.lastPickedIndex) ? raw.lastPickedIndex : -1,
        activeEmail: typeof raw.activeEmail === "string" ? raw.activeEmail : null,
        slotToEmail: raw.slotToEmail && typeof raw.slotToEmail === "object" ? { ...raw.slotToEmail } : {},
        accounts: raw.accounts && typeof raw.accounts === "object" ? { ...raw.accounts } : {},
      };
    }
  } catch {}
  return createEmptyPool();
}

export function saveAccountPool(pool, poolFile = POOL_FILE) {
  try {
    fs.mkdirSync(path.dirname(poolFile), { recursive: true });
    const tmp = `${poolFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(pool, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, poolFile);
  } catch (e) {
    log("failed to save account pool:", String(e));
  }
}

export function syncDiscoveredAccounts(pool, discoveredEmails, { currentEmail = null, userSlot = null, now = Date.now() } = {}) {
  const cleanList = [...new Set(
    (Array.isArray(discoveredEmails) ? discoveredEmails : [])
      .map((e) => String(e || "").trim().toLowerCase())
      .filter((e) => e.includes("@")),
  )];
  const nextAccounts = {};
  for (const email of cleanList) {
    const prev = pool.accounts[email] || {};
    nextAccounts[email] = {
      email,
      slot: typeof prev.slot === "string" ? prev.slot : null,
      turns: Number(prev.turns || 0),
      sessions: Number(prev.sessions || 0),
      lastUsedAt: Number(prev.lastUsedAt || 0),
      cooldownUntil: Number(prev.cooldownUntil || 0),
      lastError: typeof prev.lastError === "string" ? prev.lastError : null,
      rateLimitCount: Number(prev.rateLimitCount || 0),
    };
  }
  pool.accounts = nextAccounts;
  pool.discoveredAt = now;
  const cur = currentEmail ? String(currentEmail).trim().toLowerCase() : null;
  if (cur && nextAccounts[cur]) {
    pool.activeEmail = cur;
    if (userSlot) {
      nextAccounts[cur].slot = userSlot;
      pool.slotToEmail[userSlot] = cur;
    }
  }
  return pool;
}

export function selectPoolAccount(pool, options = {}) {
  const now = options.now ?? Date.now();
  const strategy = options.strategy || POOL_STRATEGY;
  const pinnedAccount = (options.pinnedAccount ?? PINNED_ACCOUNT).trim().toLowerCase();
  const exclude = new Set((options.exclude || []).map((e) => String(e || "").trim().toLowerCase()));

  const ordered = Object.keys(pool.accounts || {});
  if (ordered.length === 0) return { email: null, allRateLimited: false, nextAvailableAt: 0 };

  const candidates = ordered.filter((email) => !exclude.has(email));
  if (candidates.length === 0) {
    return { email: null, allRateLimited: true, nextAvailableAt: 0 };
  }

  const isHealthy = (email) => Number(pool.accounts[email]?.cooldownUntil || 0) <= now;
  const healthy = candidates.filter(isHealthy);

  if (healthy.length === 0) {
    const nextAvailableAt = Math.min(...candidates.map((e) => Number(pool.accounts[e]?.cooldownUntil || now)));
    return { email: null, allRateLimited: true, nextAvailableAt };
  }

  if (strategy === "pinned") {
    const preferred = pinnedAccount || (pool.activeEmail || "").toLowerCase();
    if (preferred && healthy.includes(preferred)) {
      return { email: preferred, allRateLimited: false, nextAvailableAt: 0 };
    }
    return { email: healthy[0], allRateLimited: false, nextAvailableAt: 0 };
  }

  if (strategy === "least-used") {
    const sorted = [...healthy].sort((a, b) => {
      const aa = pool.accounts[a];
      const bb = pool.accounts[b];
      if ((aa.turns || 0) !== (bb.turns || 0)) return (aa.turns || 0) - (bb.turns || 0);
      if ((aa.sessions || 0) !== (bb.sessions || 0)) return (aa.sessions || 0) - (bb.sessions || 0);
      return (aa.lastUsedAt || 0) - (bb.lastUsedAt || 0);
    });
    const picked = sorted[0];
    pool.lastPickedIndex = ordered.indexOf(picked);
    return { email: picked, allRateLimited: false, nextAvailableAt: 0 };
  }

  // Default: round-robin across all accounts (skipping cooling-down/excluded ones)
  const start = ((Number.isInteger(pool.lastPickedIndex) ? pool.lastPickedIndex : -1) + 1) % ordered.length;
  for (let offset = 0; offset < ordered.length; offset++) {
    const idx = (start + offset) % ordered.length;
    const email = ordered[idx];
    if (healthy.includes(email)) {
      pool.lastPickedIndex = idx;
      return { email, allRateLimited: false, nextAvailableAt: 0 };
    }
  }
  return { email: healthy[0], allRateLimited: false, nextAvailableAt: 0 };
}

export function markAccountUsed(pool, email, { isNewSession = false, userSlot = null, now = Date.now() } = {}) {
  const key = String(email || "").trim().toLowerCase();
  if (!key) return;
  if (!pool.accounts[key]) {
    pool.accounts[key] = {
      email: key,
      slot: userSlot || null,
      turns: 0,
      sessions: 0,
      lastUsedAt: 0,
      cooldownUntil: 0,
      lastError: null,
      rateLimitCount: 0,
    };
  }
  const entry = pool.accounts[key];
  entry.turns = Number(entry.turns || 0) + 1;
  if (isNewSession) entry.sessions = Number(entry.sessions || 0) + 1;
  entry.lastUsedAt = now;
  entry.lastError = null;
  if (Number(entry.cooldownUntil || 0) <= now) entry.cooldownUntil = 0;
  if (userSlot) {
    entry.slot = userSlot;
    pool.slotToEmail[userSlot] = key;
  }
  pool.activeEmail = key;
}

export function markAccountRateLimited(pool, email, cooldownMinutes = ACCOUNT_COOLDOWN_MINUTES, reason = "rate_limit", now = Date.now()) {
  const key = String(email || "").trim().toLowerCase();
  if (!key || !pool.accounts[key]) return;
  const entry = pool.accounts[key];
  entry.cooldownUntil = now + Math.max(1, cooldownMinutes) * 60 * 1000;
  entry.rateLimitCount = Number(entry.rateLimitCount || 0) + 1;
  entry.lastError = String(reason || "rate_limit").slice(0, 240);
}

async function ensurePoolDiscovered(pool, statusData = null) {
  const now = Date.now();
  const knownCount = Object.keys(pool.accounts || {}).length;
  const slotCount = Array.isArray(statusData?.userSlots) ? statusData.userSlots.length : 0;
  const stale = knownCount === 0 || now - (pool.discoveredAt || 0) > POOL_DISCOVERY_TTL_MS || (slotCount > 0 && slotCount !== knownCount);
  if (!stale) return pool;

  try {
    const res = await runCli(null, ["accounts", "--json", ...(KEEP_MINIMIZED ? [] : ["--no-minimize"])], 20000);
    if (res?.data?.ok && Array.isArray(res.data.accounts) && res.data.accounts.length > 0) {
      syncDiscoveredAccounts(pool, res.data.accounts, {
        currentEmail: res.data.current || null,
        userSlot: res.data.userSlot || null,
        now,
      });
      saveAccountPool(pool);
      log("account pool discovered:", res.data.accounts.join(", "), "active=", res.data.current, "slot=", res.data.userSlot);
    }
  } catch (e) {
    log("account discovery failed (continuing with existing state):", String(e?.message || e));
  }
  return pool;
}

function buildFailoverHandoffPrompt(s, promptText, fromAccount) {
  const parts = [
    `[ПЕРЕКЛЮЧЕНИЕ АККАУНТА GEMINI: предыдущий аккаунт ${fromAccount} упёрся в лимит, задача продолжается в новом чате]`,
    buildToolsPreamble(s.cwd, Object.keys(s.skillsMap || {}).length),
  ];
  if (s.lastUserPrompt) {
    parts.push(`[КРАТКИЙ КОНТЕКСТ ПРЕДЫДУЩЕГО ШАГА]\nПредыдущий запрос: ${String(s.lastUserPrompt).slice(0, 800)}`);
  }
  if (s.lastAssistantSnippet) {
    parts.push(`Предыдущий ответ: ${String(s.lastAssistantSnippet).slice(0, 1200)}\n[/КРАТКИЙ КОНТЕКСТ]`);
  }
  parts.push(promptText);
  return parts.join("\n\n");
}

async function sendSingleGeminiTurn(s, modelObj, promptText) {
  const pool = loadAccountPool();
  let statusData = null;
  try {
    const st = await runCli(null, ["status", "--json"], 10000);
    if (st?.data?.ok) statusData = st.data;
  } catch {}

  await ensurePoolDiscovered(pool, statusData);

  const triedAccounts = new Set();
  let currentPromptText = promptText;
  let isNewSessionAssignment = false;

  if (!s.account) {
    const picked = selectPoolAccount(pool, { strategy: POOL_STRATEGY, pinnedAccount: PINNED_ACCOUNT });
    if (picked.email) {
      s.account = picked.email;
      isNewSessionAssignment = true;
      saveAccountPool(pool);
      saveSession(s);
    } else if (picked.allRateLimited) {
      const resetAt = picked.nextAvailableAt ? new Date(picked.nextAvailableAt).toISOString() : "later";
      throw new AcpError(
        -32000,
        `Gemini App Pool: all ${Object.keys(pool.accounts).length} accounts are rate-limited (next available at ${resetAt}).`,
      );
    }
  } else if (
    FAILOVER_ON_LIMIT &&
    pool.accounts[s.account] &&
    Number(pool.accounts[s.account].cooldownUntil || 0) > Date.now()
  ) {
    const alt = selectPoolAccount(pool, { strategy: POOL_STRATEGY, exclude: [s.account] });
    if (alt.email) {
      const prevAcc = s.account;
      update(s.id, {
        sessionUpdate: "agent_thought_chunk",
        content: {
          type: "text",
          text: `Gemini App Pool: ${prevAcc} is in cooldown — continuing on ${alt.email}...\n`,
        },
      });
      if (s.chatId) currentPromptText = buildFailoverHandoffPrompt(s, promptText, prevAcc);
      s.account = alt.email;
      s.chatId = null;
      s.robinId = null;
      s.windowTitle = null;
      s.searchHint = null;
      isNewSessionAssignment = true;
      saveAccountPool(pool);
      saveSession(s);
    }
  }

  const maxAttempts = Math.max(1, Object.keys(pool.accounts || {}).length);

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const targetAccount = s.account || null;
    if (targetAccount) triedAccounts.add(targetAccount);

    const isContinuation = Boolean(s.chatId);
    const expectedSlot = targetAccount ? pool.accounts[targetAccount]?.slot || null : null;

    const baseArgs = [
      "send",
      "--model", modelObj.cliArg,
      ...(modelObj.supportsEffort === false ? [] : ["--effort", normalizeEffortForModel(modelObj.value, s.effort)]),
      "--timeout", String(TURN_TIMEOUT_S),
      "--refusal-retries", String(REFUSAL_RETRIES),
      "--json",
    ];
    if (!KEEP_MINIMIZED) baseArgs.push("--no-minimize");
    if (targetAccount) {
      baseArgs.push("--account", targetAccount);
      if (expectedSlot) baseArgs.push("--expected-slot", expectedSlot);
    }

    // Fast-path: ONLY when Gemini.app is already on BOTH the exact account slot AND windowTitle.
    let alreadyOpenOnChat = false;
    if (
      isContinuation &&
      s.windowTitle &&
      s.windowTitle.length > 8 &&
      !/^Gemini\s*$/i.test(s.windowTitle) &&
      statusData?.ok &&
      statusData.windowTitle === s.windowTitle
    ) {
      const currentSlot = statusData.userSlot || null;
      const currentMappedEmail = currentSlot ? pool.slotToEmail[currentSlot] : null;
      if (!targetAccount || (currentMappedEmail && currentMappedEmail === targetAccount)) {
        alreadyOpenOnChat = true;
      }
    }

    const buildArgs = (overrideChatId) => {
      const a = [...baseArgs];
      if (isContinuation) {
        if (!alreadyOpenOnChat) {
          a.push("--chat", overrideChatId || s.chatId);
          if (s.searchHint) a.push("--search-hint", s.searchHint);
        }
      } else {
        a.push("--new-chat");
      }
      return a;
    };

    if (targetAccount && attempt === 0) {
      update(s.id, {
        sessionUpdate: "agent_thought_chunk",
        content: {
          type: "text",
          text: `Gemini App Pool: using account ${targetAccount}${expectedSlot ? ` (${expectedSlot})` : ""}...\n`,
        },
      });
    }

    let res = await withPromptFile(currentPromptText, (file) =>
      runCli(s, [...buildArgs(s.chatId), "--prompt-file", file], (TURN_TIMEOUT_S + 30) * 1000),
    );
    if (s.cancelled) return null;

    // Retry once with robinId if chatId failed to match in sidebar/search
    if (!res.data?.ok && res.data?.error?.code === "chat_switch_failed" && s.robinId && s.robinId !== s.chatId) {
      alreadyOpenOnChat = false;
      res = await withPromptFile(currentPromptText, (file) =>
        runCli(s, [...buildArgs(s.robinId), "--prompt-file", file], (TURN_TIMEOUT_S + 30) * 1000),
      );
      if (s.cancelled) return null;
    }

    const data = res.data || {};
    const errCode = data.error?.code || "cli_error";
    const errMsg = data.error?.message || res.stderr || "Gemini App turn failed";
    const responseText = String(data.text ?? "");
    const hitRateLimit =
      Boolean(data.rateLimited) ||
      detectRateLimitMessage(responseText) ||
      (!data.ok && detectRateLimitMessage(errMsg));
    const hitFailedTurn = !data.ok && errCode === "failed_turn";

    if ((hitRateLimit || hitFailedTurn) && FAILOVER_ON_LIMIT && targetAccount) {
      const cdMins = hitRateLimit ? ACCOUNT_COOLDOWN_MINUTES : Math.min(5, ACCOUNT_COOLDOWN_MINUTES);
      markAccountRateLimited(pool, targetAccount, cdMins, responseText || errMsg);
      const alt = selectPoolAccount(pool, { strategy: POOL_STRATEGY, exclude: [...triedAccounts] });
      saveAccountPool(pool);

      if (alt.email) {
        update(s.id, {
          sessionUpdate: "agent_thought_chunk",
          content: {
            type: "text",
            text: `Gemini App Pool: ${targetAccount} ${hitRateLimit ? `reached limit (cooldown ${cdMins}m)` : `returned failed_turn (cooldown ${cdMins}m)`} — failing over to ${alt.email}...\n`,
          },
        });
        if (isContinuation) {
          currentPromptText = buildFailoverHandoffPrompt(s, promptText, targetAccount);
        }
        s.account = alt.email;
        s.chatId = null;
        s.robinId = null;
        s.windowTitle = null;
        s.searchHint = null;
        statusData = null;
        isNewSessionAssignment = true;
        saveSession(s);
        continue;
      }

      const resetAt = alt.nextAvailableAt ? new Date(alt.nextAvailableAt).toISOString() : "later";
      throw new AcpError(
        -32000,
        `Gemini App Pool: all ${Object.keys(pool.accounts).length} accounts reached rate limit (next reset at ${resetAt}). Last response: ${responseText || errMsg}`,
      );
    }

    if (!data.ok) {
      throw new AcpError(-32603, `Gemini App (${errCode}): ${errMsg}`);
    }

    const resolvedAccount = (typeof data.account === "string" && data.account.includes("@") ? data.account.toLowerCase() : null) || targetAccount;
    if (resolvedAccount) {
      s.account = resolvedAccount;
      markAccountUsed(pool, resolvedAccount, {
        isNewSession: isNewSessionAssignment,
        userSlot: typeof data.userSlot === "string" ? data.userSlot : null,
      });
      saveAccountPool(pool);
    }

    if (data.chatId) s.chatId = data.chatId;
    if (data.robinId) s.robinId = data.robinId;
    if (data.windowTitle) s.windowTitle = data.windowTitle;
    if (!s.searchHint) {
      s.searchHint = extractSearchHint(data.windowTitle, promptText);
    }
    s.turnCount = Number(data.turnIndex || s.turnCount + 1);
    s.lastUserPrompt = String(promptText || "").slice(0, 800);
    s.lastAssistantSnippet = responseText.slice(0, 1200);
    saveSession(s);

    return responseText;
  }

  throw new AcpError(-32000, "Gemini App Pool: failed to complete turn across available accounts.");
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

  try {
    const modelObj = MODELS.find((m) => m.value === s.model) || MODELS[0];
    const skillsBlock = buildAutoInlinedSkillsBlock(s, rawPrompt);

    const promptPieces = [];
    if ((ENABLE_TOOLS || NATIVE_MCP) && !s.toolsPreambleSent) {
      promptPieces.push(buildToolsPreamble(s.cwd, Object.keys(s.skillsMap || {}).length));
      const agentsBlock = loadAgentsMdBlock(s.cwd);
      if (agentsBlock) promptPieces.push(agentsBlock);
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
              ? `Gemini App (${modelObj.supportsEffort === false ? modelObj.name : `${modelObj.name}, effort=${normalizeEffortForModel(modelObj.value, s.effort)}`}): ${s.chatId ? `continuing chat ${s.chatId}` : "starting new Ask chat"}...\n`
              : `Gemini App: sending tool results (round ${round + 1}/${MAX_TOOL_ROUNDS})...\n`,
        },
      });

      // Hold the Gemini.app window lock ONLY while talking to Gemini.app;
      // release it immediately before executing shell/BB subthread waits so other threads are never blocked!
      let answer = null;
      const lockToken = await acquireWindowLock(s);
      if (!lockToken || s.cancelled) {
        releaseWindowLock(lockToken);
        return { stopReason: "cancelled" };
      }
      try {
        answer = await sendSingleGeminiTurn(s, modelObj, nextMessage);
      } finally {
        releaseWindowLock(lockToken);
      }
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

      // 1. Handle tool calls (and if `files` are also included in the same turn, write `files` FIRST
      //    so commands/workers spawned in `tool_calls` immediately see the newly written brief/plan!)
      if (Array.isArray(payload.tool_calls) && payload.tool_calls.length > 0) {
        const results = [];
        if (Array.isArray(payload.files) && payload.files.length > 0) {
          const preWritten = writeFilesAndEmitCards(s, payload.files);
          if (preWritten.length > 0) {
            results.push({
              tool: "write_files",
              target: preWritten.map((w) => w.path).join(", "),
              ok: true,
              content: preWritten.map((w) => `Wrote ${w.path} (${w.bytes} bytes)`).join("\n"),
            });
          }
        }
        for (const call of payload.tool_calls) {
          if (s.cancelled) return { stopReason: "cancelled" };
          const tcId = `tc-${randomUUID().slice(0, 8)}`;
          const tName = String(call?.tool || "tool");
          const label = `${tName} ${call.path || call.name || call.threadId || call.provider || (call.command ? String(call.command).slice(0, 48) : "")}`.trim();
          const cardKind = ["list_dir", "read_file", "read_skill", "git_diff", "bb_list_threads", "bb_thread_output"].includes(tName)
            ? "read"
            : "execute";
          emitToolCard(s.id, tcId, label, cardKind, "in_progress");
          try {
            const res = await executeToolAsync(s, call);
            emitToolCard(s.id, tcId, res.title || label, res.kind || cardKind, res.ok ? "completed" : "failed", String(res.output || "").slice(0, 600));
            results.push({ tool: tName, target: call.path || call.name || call.threadId || call.command || "", ok: res.ok, content: res.output });
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            emitToolCard(s.id, tcId, label, cardKind, "failed", msg);
            results.push({ tool: tName, target: call.path || call.name || call.threadId || call.command || "", ok: false, error: msg });
          }
        }
        nextMessage = ENABLE_SHELL
          ? [
              "[РЕЗУЛЬТАТЫ ИНСТРУМЕНТОВ]",
              ...results.map((r) =>
                r.ok
                  ? `=== ${r.tool}: ${r.target} ===\n${r.content}`
                  : `=== ${r.tool}: ${r.target} (ERROR) ===\n${r.error || r.content}`,
              ),
              "[/РЕЗУЛЬТАТЫ ИНСТРУМЕНТОВ]",
              "Продолжай выполнение задачи (лимит вызовов JSON-инструментов не исчерпан — это внешние вызовы, а не встроенные инструменты). Для следующих вызовов используй Формат 1 (`tool_calls`), для записи файлов — Формат 2 (`files` + `summary`), для финального текстового отчёта без записи файлов — ответь обычным текстом.",
            ].join("\n\n")
          : [
              "[ЗАПРОШЕННЫЕ ФАЙЛЫ]",
              ...results.map((r) =>
                r.ok
                  ? `=== ${r.target || r.tool} ===\n${r.content}`
                  : `=== ${r.target || r.tool} (ERROR) ===\n${r.error || r.content}`,
              ),
              "[/ЗАПРОШЕННЫЕ ФАЙЛЫ]",
              "Продолжай работу над текстом. Если нужны ещё файлы — верни JSON с `tool_calls`. Когда итоговый текст готов — верни JSON с `files` и `summary`.",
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
        s.account = saved.account || null;
        s.chatId = saved.chatId || null;
        s.robinId = saved.robinId || null;
        s.searchHint = saved.searchHint || null;
        s.windowTitle = saved.windowTitle || null;
        s.model = MODELS.some((m) => m.value === saved.model) ? saved.model : s.model;
        s.effort = effortsForModel(s.model).length > 0 ? normalizeEffortForModel(s.model, saved.effort || s.effort) : s.effort;
        s.turnCount = saved.turnCount || 0;
        s.skillsMap = saved.skillsMap || {};
        s.inlinedSkills = new Set(Array.isArray(saved.inlinedSkills) ? saved.inlinedSkills : []);
        s.attachedPaths = new Set(Array.isArray(saved.attachedPaths) ? saved.attachedPaths : []);
        s.toolsPreambleSent = Boolean(saved.toolsPreambleSent);
        s.lastUserPrompt = saved.lastUserPrompt || null;
        s.lastAssistantSnippet = saved.lastAssistantSnippet || null;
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
