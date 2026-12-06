#!/usr/bin/env node
// Mock gemini-app-cli for deterministic ACP protocol, skill-inlining, and JSON Tool Loop tests.
import fs from "node:fs";

const args = process.argv.slice(2);
const cmd = args[0] || "status";
const logFile = process.env.MOCK_CLI_LOG;
if (logFile) {
  fs.appendFileSync(logFile, JSON.stringify({ cmd, args }) + "\n");
}

function flag(name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

if (cmd === "status") {
  console.log(JSON.stringify({ ok: true, accessibility: true, running: true, minimized: true, selector: "Hydrogen, выбрать модель", chatsVisible: 10, chatsTotal: 10, userSlot: "user1", userSlots: ["user1", "user2"] }));
  process.exit(0);
}

if (cmd === "accounts") {
  const accounts = (process.env.MOCK_CLI_ACCOUNTS || "acc1@gmail.com,acc2@gmail.com")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  console.log(JSON.stringify({ ok: true, current: accounts[0] || "", accounts, userSlot: "user1", userSlots: accounts.map((_, i) => `user${i + 1}`) }));
  process.exit(0);
}

if (cmd === "cancel") {
  console.log(JSON.stringify({ ok: true, stopped: true }));
  process.exit(0);
}

if (cmd === "send") {
  const promptFile = flag("--prompt-file");
  const prompt = promptFile ? fs.readFileSync(promptFile, "utf8") : (flag("--prompt") || "");
  const model = flag("--model") || "hydrogen";
  const effort = flag("--effort") || "medium";
  const chat = flag("--chat");
  const hint = flag("--search-hint");
  const account = flag("--account") || "acc1@gmail.com";
  const isNew = args.includes("--new-chat");
  const mode = process.env.MOCK_CLI_MODE || "echo";

  const rateLimitAccount = (process.env.MOCK_CLI_RATE_LIMIT_ACCOUNT || "").trim().toLowerCase();
  if (rateLimitAccount && account.toLowerCase() === rateLimitAccount) {
    console.log(JSON.stringify({
      ok: true,
      account,
      userSlot: "user1",
      rateLimited: true,
      chatId: "",
      robinId: "",
      text: "You've reached your limit for Gemini 4 Neon. Try again later.",
    }));
    process.exit(0);
  }

  let text = `MOCK[${model}/${effort}/${isNew ? "new" : `cont:${chat}:${hint || ""}`}] ${prompt.slice(0, 140)}`;

  if (mode === "tool-loop") {
    if (!prompt.includes("[РЕЗУЛЬТАТЫ ИНСТРУМЕНТОВ]")) {
      // Round 1: request read_file on brief.md and verify inlined skill arrived
      const hasSkill = prompt.includes("[BB SKILL: cf-test-writer");
      text = "```json\n" + JSON.stringify({
        tool_calls: [
          { tool: "list_dir", path: "." },
          { tool: "read_file", path: "03-briefs/brief.md" },
        ],
        _seenSkill: hasSkill,
      }) + "\n```";
    } else {
      // Round 2: write final Markdown file using brief content
      const briefSeen = prompt.includes("MARKER-BRIEF-42");
      const md = `# Статья по брифу\n\n## Раздел 1\n\nПрочитан маркер: **${briefSeen ? "MARKER-BRIEF-42" : "MISSING"}**\n\n| Колонка A | Колонка B |\n| --- | --- |\n| 1 | 2 |\n`;
      text = "```json\n" + JSON.stringify({
        files: [{ path: "04-drafts/article.md", content: md }],
        summary: "Статья успешно написана и сохранена.",
      }) + "\n```";
    }
  }

  const chatId = chat || "c_mock_001";
  const robinId = "c_robin_001";
  const turnIndex = chat ? 2 : 1;
  const accounts = (process.env.MOCK_CLI_ACCOUNTS || "acc1@gmail.com,acc2@gmail.com").split(",").map((s) => s.trim());
  const slotIdx = Math.max(0, accounts.findIndex((a) => a.toLowerCase() === account.toLowerCase()));
  console.log(JSON.stringify({
    ok: true,
    account,
    userSlot: `user${slotIdx + 1}`,
    rateLimited: false,
    chatId,
    robinId,
    switchMethod: isNew ? "new-chat" : `switched via search (gemini_search_row_${robinId})`,
    turnIndex,
    retriesUsed: 0,
    promptChars: prompt.length,
    inputAcceptedChars: prompt.length,
    responseChars: text.length,
    readMethod: "copy-button",
    selector: `${model} ${effort}`,
    windowTitle: "Gemini – Черновик SEO статьи",
    minimized: true,
    appActive: false,
    durationMs: 120,
    text,
  }));
}
