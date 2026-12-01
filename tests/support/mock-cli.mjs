#!/usr/bin/env node
// Mock gemini-app-cli for deterministic ACP protocol & session-persistence tests (runs on macOS/Linux/Windows).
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
  console.log(JSON.stringify({ ok: true, accessibility: true, running: true, minimized: true, selector: "Hydrogen, выбрать модель", chatsVisible: 10, chatsTotal: 10 }));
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
  const isNew = args.includes("--new-chat");

  const delayMs = Number(process.env.MOCK_CLI_DELAY_MS || 0);
  setTimeout(() => {
    const chatId = chat || "c_mock_001";
    const robinId = "c_robin_001";
    const turnIndex = chat ? 2 : 1;
    console.log(JSON.stringify({
      ok: true,
      chatId,
      robinId,
      switchMethod: isNew ? "new-chat" : `switched via search (gemini_search_row_${robinId})`,
      turnIndex,
      retriesUsed: 0,
      promptChars: prompt.length,
      inputAcceptedChars: prompt.length,
      responseChars: 42,
      readMethod: "copy-button",
      selector: `${model} ${effort}`,
      windowTitle: "Gemini – Черновик SEO статьи",
      minimized: true,
      appActive: false,
      durationMs: 120,
      text: `MOCK[${model}/${effort}/${isNew ? "new" : `cont:${chat}:${hint || ""}`}] ${prompt.slice(0, 80)}`,
    }));
  }, delayMs);
}
