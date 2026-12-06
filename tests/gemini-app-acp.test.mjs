import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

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
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.stdin.end();
    await new Promise((r) => child.once("close", r));
  }

  return { child, call, updates, close };
}

test("ACP initialize, model/effort switching, multi-turn continuation, and session/load persistence", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-gemini-app-test-"));
  try { fs.chmodSync(MOCK_CLI, 0o755); } catch {}
  if (process.platform === "win32") {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return;
  }

  const mockLog = path.join(tmpDir, "mock-cli.jsonl");
  const env = {
    GEMINI_APP_STATE_DIR: tmpDir,
    GEMINI_APP_ENABLE_TOOLS: "0",
    GEMINI_APP_FORWARD_INSTRUCTIONS: "0",
    MOCK_CLI_MODE: "echo",
    MOCK_CLI_LOG: mockLog,
  };

  const acp1 = startAcp(env);
  try {
    const init = await acp1.call("initialize", { protocolVersion: 1 });
    assert.equal(init.agentInfo.name, "gemini-app-acp");
    assert.equal(init.agentCapabilities.loadSession, true);

    const created = await acp1.call("session/new", { cwd: tmpDir, mcpServers: [] });
    assert.ok(created.sessionId.startsWith("ga-"));
    assert.equal(created.models.availableModels.length, 4);
    assert.equal(created.models.availableModels[0].modelId, "gemini-auto");
    assert.equal(created.models.currentModelId, "gemini-4-hydrogen");
    assert.deepEqual(
      created.configOptions.find((o) => o.id === "effort").options.map((o) => o.value),
      ["medium", "high"],
    );

    // Switching to gemini-auto exposes no reasoning efforts and omits --effort on CLI
    const autoCfg = await acp1.call("session/set_config_option", {
      sessionId: created.sessionId,
      configId: "model",
      value: "gemini-auto",
    });
    assert.deepEqual(autoCfg.configOptions.find((o) => o.id === "effort").options, []);
    const rAuto = await acp1.call("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "Проверка авто" }],
    });
    assert.equal(rAuto.stopReason, "end_turn");
    const cliCalls = fs.readFileSync(mockLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const sendCall = cliCalls.find((c) => c.cmd === "send");
    assert.ok(sendCall, "expected a send CLI call");
    assert.ok(sendCall.args.includes("auto"));
    assert.equal(sendCall.args.includes("--effort"), false);

    // Switching to hydrogen exposes only medium/high and rejects low
    const hydCfg = await acp1.call("session/set_config_option", {
      sessionId: created.sessionId,
      configId: "model",
      value: "gemini-4-hydrogen",
    });
    assert.deepEqual(
      hydCfg.configOptions.find((o) => o.id === "effort").options.map((o) => o.value),
      ["medium", "high"],
    );
    await assert.rejects(
      acp1.call("session/set_config_option", { sessionId: created.sessionId, configId: "effort", value: "low" }),
      /unknown reasoning level low/,
    );

    await acp1.call("session/set_model", { sessionId: created.sessionId, modelId: "gemini-4-neon" });
    await acp1.call("session/set_config_option", { sessionId: created.sessionId, configId: "effort", value: "high" });

    const r1 = await acp1.call("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "<system_instructions>BB internal rules</system_instructions>\nНапиши черновик про кофе" }],
    });
    assert.equal(r1.stopReason, "end_turn");
    const chunksAfterR1 = acp1.updates
      .filter((u) => u.sessionId === created.sessionId && u.update.sessionUpdate === "agent_message_chunk")
      .map((u) => u.update.content.text);
    assert.match(chunksAfterR1[1], /MOCK\[neon\/high\/cont:c_mock_001:Черновик SEO статьи\] Напиши черновик про кофе/);
    assert.doesNotMatch(chunksAfterR1[1], /BB internal rules/);

    const r2 = await acp1.call("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "Сократи вступление" }],
    });
    assert.equal(r2.stopReason, "end_turn");
    const chunks = acp1.updates
      .filter((u) => u.sessionId === created.sessionId && u.update.sessionUpdate === "agent_message_chunk")
      .map((u) => u.update.content.text);
    assert.match(chunks[2], /MOCK\[neon\/high\/cont:c_mock_001:Черновик SEO статьи\] Сократи вступление/);

    await acp1.close();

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
    await acp1.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("JSON Tool Loop: parses BB skill path from <system_instructions>, reads brief, writes lossless Markdown file", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-gemini-toolloop-"));
  const cwd = path.join(tmpDir, "site");
  const skillDir = path.join(tmpDir, "bb-skills", "cf-test-writer");
  fs.mkdirSync(path.join(cwd, "03-briefs"), { recursive: true });
  fs.mkdirSync(skillDir, { recursive: true });

  const skillFile = path.join(skillDir, "SKILL.md");
  fs.writeFileSync(skillFile, "# CF Test Writer Skill\nВсегда пиши структурный Markdown.\n", "utf8");
  fs.writeFileSync(path.join(cwd, "03-briefs", "brief.md"), "# Бриф\nКлючевой маркер: MARKER-BRIEF-42\n", "utf8");

  if (process.platform === "win32") {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return;
  }

  const acp = startAcp({
    GEMINI_APP_STATE_DIR: path.join(tmpDir, "state"),
    GEMINI_APP_ENABLE_TOOLS: "1",
    GEMINI_APP_AUTO_INLINE_SKILLS: "1",
    MOCK_CLI_MODE: "tool-loop",
  });

  try {
    await acp.call("initialize", { protocolVersion: 1 });
    const created = await acp.call("session/new", { cwd, mcpServers: [] });

    const sysBlock = [
      "<system_instructions>",
      "Available bb skills:",
      `- cf-test-writer: Writer skill for tests (SKILL.md: ${skillFile})`,
      "</system_instructions>",
    ].join("\n");

    const res = await acp.call("session/prompt", {
      sessionId: created.sessionId,
      prompt: [
        { type: "text", text: sysBlock },
        { type: "text", text: "Используй $cf-test-writer, прочитай 03-briefs/brief.md и сохрани статью в 04-drafts/article.md" },
      ],
    });
    assert.equal(res.stopReason, "end_turn");

    const writtenPath = path.join(cwd, "04-drafts", "article.md");
    assert.equal(fs.existsSync(writtenPath), true);
    const writtenContent = fs.readFileSync(writtenPath, "utf8");
    assert.match(writtenContent, /^# Статья по брифу/m);
    assert.match(writtenContent, /## Раздел 1/);
    assert.match(writtenContent, /\*\*MARKER-BRIEF-42\*\*/);
    assert.match(writtenContent, /\| --- \| --- \|/);

    // Verify tool cards were emitted to BB
    const toolTitles = acp.updates
      .filter((u) => u.update.sessionUpdate === "tool_call")
      .map((u) => u.update.title);
    assert.ok(toolTitles.some((t) => t.includes("Read skill cf-test-writer")));
    assert.ok(toolTitles.some((t) => t.includes("read_file 03-briefs/brief.md")));
    assert.ok(toolTitles.some((t) => t.includes("Write 04-drafts/article.md")));
  } finally {
    await acp.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Pure helper exports work cross-platform (skills parsing, JSON parser, path sandbox)", async () => {
  const mod = await import(pathToFileURL(path.join(ROOT, "bin", "gemini-app-acp.mjs")).href);
  assert.deepEqual(
    mod.MODELS.map((m) => m.value),
    ["gemini-auto", "gemini-4-hydrogen", "gemini-4-carbon", "gemini-4-neon"],
  );
  assert.deepEqual(
    mod.EFFORTS.map((e) => e.value),
    ["medium", "high"],
  );
  assert.deepEqual(mod.effortsForModel("gemini-auto"), []);
  assert.deepEqual(
    mod.effortsForModel("gemini-4-hydrogen").map((e) => e.value),
    ["medium", "high"],
  );
  assert.equal(mod.normalizeEffortForModel("gemini-4-hydrogen", "low"), "medium");
  assert.equal(mod.normalizeEffortForModel("gemini-auto", "high"), "");
  const parsedMap = mod.parseBbSkillsFromInstructions(
    "Available bb skills:\n- seo-writer: Writes SEO articles (SKILL.md: /tmp/skills/seo-writer/SKILL.md)\n",
  );
  assert.equal(parsedMap["seo-writer"], "/tmp/skills/seo-writer/SKILL.md");

  assert.deepEqual(
    mod.extractMentionedSkills("Примени $bb-global-skills:seo-writer и $agency-artifacts", ["seo-writer", "agency-artifacts"]),
    ["seo-writer", "agency-artifacts"],
  );

  const parsedJson = mod.parseBridgeJsonPayload('```json\n{"files":[{"path":"a.md","content":"# Hi"}],"summary":"ok"}\n```');
  assert.equal(parsedJson.ok, true);
  assert.equal(parsedJson.payload.files[0].path, "a.md");

  // Path traversal guard + skill sibling files + attached resource_link read
  // The read sandbox whitelists /tmp (skill scratch dirs), so the "outside cwd" fixture must not
  // live there: on Linux the default os.tmpdir() is /tmp, so fall back to the repo dir instead.
  const realTmp = fs.realpathSync(os.tmpdir());
  const tmpIsWhitelisted = ["/tmp", "/private/tmp"].some((d) => realTmp === d || realTmp.startsWith(d + path.sep));
  const tmpDir = fs.mkdtempSync(path.join(tmpIsWhitelisted ? ROOT : os.tmpdir(), "bb-gemini-sandbox-"));
  try {
    const cwd = path.join(tmpDir, "work");
    const skillDir = path.join(tmpDir, "skills", "cf-demo");
    const outsideFile = path.join(tmpDir, "brandcore", "BRANDCORE.md");
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
    fs.mkdirSync(path.dirname(outsideFile), { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Router\n");
    fs.writeFileSync(path.join(skillDir, "ORIGINAL.md"), "# Full Method\nSECRET-ORIG-1\n");
    fs.writeFileSync(path.join(skillDir, "references", "guide.md"), "# Guide\n");
    fs.writeFileSync(outsideFile, "# BrandCore Fact\n");

    assert.throws(
      () => mod.executeWriteFiles({ cwd }, [{ path: "../escape.md", content: "bad" }]),
      /escapes workspace cwd/,
    );

    const siblings = mod.listSkillSiblingFiles(skillDir);
    assert.deepEqual(siblings, ["ORIGINAL.md", "references/guide.md"]);

    const sMock = {
      cwd,
      skillsMap: { "cf-demo": path.join(skillDir, "SKILL.md") },
      attachedPaths: new Set([outsideFile]),
    };
    const skillMdRes = mod.executeReadTool(sMock, { tool: "read_skill", name: "cf-demo" });
    assert.equal(skillMdRes.ok, true);
    assert.match(skillMdRes.output, /ORIGINAL\.md/);
    assert.match(skillMdRes.output, /references\/guide\.md/);

    const origRes = mod.executeReadTool(sMock, { tool: "read_skill", name: "cf-demo", file: "ORIGINAL.md" });
    assert.equal(origRes.ok, true);
    assert.match(origRes.output, /SECRET-ORIG-1/);

    const attachedRes = mod.executeReadTool(sMock, { tool: "read_file", path: outsideFile });
    assert.equal(attachedRes.ok, true);
    assert.match(attachedRes.output, /BrandCore Fact/);

    assert.throws(
      () => mod.executeReadTool({ cwd, skillsMap: {}, attachedPaths: new Set() }, { tool: "read_file", path: outsideFile }),
      /outside workspace cwd/,
    );

    // v0.3.0: project snapshot, destructive rm guard, run_command, and smart system_instructions
    fs.writeFileSync(path.join(cwd, ".ai-factory.json"), '{"version":1}\n');
    const snap = mod.buildProjectSnapshot(cwd);
    assert.match(snap, /AI Factory обнаружен/);
    assert.match(snap, /\.ai-factory\.json/);

    assert.equal(mod.isDestructiveCommand("rm -rf ./src"), true);
    assert.equal(mod.isDestructiveCommand("rm -f /Users/test/file.txt"), true);
    assert.equal(mod.isDestructiveCommand("rm -rf /tmp/scratch-123"), false);
    assert.equal(mod.isDestructiveCommand("/usr/bin/trash ./old.txt"), false);

    const sExec = { cwd, skillsMap: {}, attachedPaths: new Set(), child: null };
    const blocked = await mod.executeToolAsync(sExec, { tool: "run_command", command: "rm -rf ./src" });
    assert.equal(blocked.ok, false);
    assert.match(blocked.output, /trash/i);

    const winShell = mod.resolveShellInvocation("echo hi", "win32");
    assert.deepEqual(winShell.args, ["/d", "/s", "/c", '"echo hi"']);
    assert.equal(winShell.windowsVerbatimArguments, true);
    const posixShell = mod.resolveShellInvocation("echo hi", "linux");
    assert.match(posixShell.bin, /^\/(usr\/)?bin\/(zsh|sh)$/);
    assert.equal(posixShell.args.at(-1), "echo hi");
    const winEnv = mod.buildChildEnv({}, "win32");
    assert.deepEqual(Object.keys(winEnv).filter((k) => k.toUpperCase() === "PATH"), ["PATH"]);

    const ran = await mod.executeToolAsync(sExec, { tool: "run_command", command: "echo HELLO-BRIDGE-V030" });
    assert.equal(ran.ok, true);
    assert.match(ran.output, /HELLO-BRIDGE-V030/);

    // v0.3.1: compact skills catalog in <system_instructions> + loadAgentsMdBlock
    const verboseSys = [
      "Header rule",
      "Available bb skills:",
      "- alpha-skill: Very long verbose description about alpha (SKILL.md: /tmp/a/SKILL.md)",
      "- beta-skill: Another long description about beta (SKILL.md: /tmp/b/SKILL.md)",
      "",
      "Footer rule",
    ].join("\n");
    const compacted = mod.compactSkillsCatalogInInstructions(verboseSys);
    assert.match(compacted, /Available bb skills \(2, open via read_skill when needed\): alpha-skill, beta-skill/);
    assert.match(compacted, /Header rule/);
    assert.match(compacted, /Footer rule/);
    assert.doesNotMatch(compacted, /Very long verbose description/);

    fs.writeFileSync(path.join(cwd, "AGENTS.md"), "# Project Rules\nRULE-PROJ-99\n");
    const agentsBlock = mod.loadAgentsMdBlock(cwd);
    assert.match(agentsBlock, /RULE-PROJ-99/);

    // v0.3.2: .claude/skills/ discovery & read_skill resolution (AI Factory skills like aif-review)
    const aifReviewDir = path.join(cwd, ".claude", "skills", "aif-review");
    fs.mkdirSync(aifReviewDir, { recursive: true });
    fs.writeFileSync(path.join(aifReviewDir, "SKILL.md"), "# AIF Review Skill\nAIF-REV-OK\n");
    const snapWithSkills = mod.buildProjectSnapshot(cwd);
    assert.match(snapWithSkills, /Локальные скиллы проекта.*aif-review/);
    const aifSkillRes = mod.executeReadTool({ cwd, skillsMap: {}, attachedPaths: new Set() }, { tool: "read_skill", name: "aif-review" });
    assert.equal(aifSkillRes.ok, true);
    assert.match(aifSkillRes.output, /AIF-REV-OK/);

    // Native MCP mode preamble (opt-in via GEMINI_APP_NATIVE_MCP=1 / options.nativeMcp)
    const mcpPreamble = mod.buildToolsPreamble(cwd, 5, { nativeMcp: true, mcpConnector: "Bb Gemini Mcp" });
    assert.match(mcpPreamble, /BB NATIVE MCP MODE/);
    assert.match(mcpPreamble, /Bb Gemini Mcp/);
    assert.match(mcpPreamble, /metamcp_discover/);
    assert.match(mcpPreamble, /repowise_query/);

    // Native Rust Bb Gemini Commander preamble (default)
    const cmdPreamble = mod.buildToolsPreamble(cwd, 5, { nativeMcp: true, mcpConnector: "Bb Gemini Commander" });
    assert.match(cmdPreamble, /Bb Gemini Commander/);
    assert.match(cmdPreamble, /bb_get_instructions/);
    assert.match(cmdPreamble, /bb_skill_read/);
    assert.match(cmdPreamble, /mcphub_search/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("multi-account pooler rotates round-robin, least-used, detects rate limits, and fails over cleanly", async () => {
  const mod = await import("../bin/gemini-app-acp.mjs");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ga-pool-test-"));
  const poolFile = path.join(tmpDir, "account-pool.json");
  try {
    const pool = mod.createEmptyPool();
    const t0 = 1_700_000_000_000;
    mod.syncDiscoveredAccounts(pool, ["a@gmail.com", "b@gmail.com", "c@gmail.com"], {
      currentEmail: "a@gmail.com",
      userSlot: "user1",
      now: t0,
    });
    assert.equal(pool.slotToEmail.user1, "a@gmail.com");
    assert.deepEqual(Object.keys(pool.accounts), ["a@gmail.com", "b@gmail.com", "c@gmail.com"]);

    // Round-robin cycles evenly across all 3 accounts
    assert.equal(mod.selectPoolAccount(pool, { strategy: "round-robin", now: t0 }).email, "a@gmail.com");
    assert.equal(mod.selectPoolAccount(pool, { strategy: "round-robin", now: t0 }).email, "b@gmail.com");
    assert.equal(mod.selectPoolAccount(pool, { strategy: "round-robin", now: t0 }).email, "c@gmail.com");
    assert.equal(mod.selectPoolAccount(pool, { strategy: "round-robin", now: t0 }).email, "a@gmail.com");

    // Rate-limit detection (EN + RU short notices, no false positive on long articles)
    assert.equal(mod.detectRateLimitMessage("You've reached your limit for Gemini 4 Neon. Try again later."), true);
    assert.equal(mod.detectRateLimitMessage("Вы достигли лимита запросов. Попробуйте снова позже."), true);
    assert.equal(mod.detectRateLimitMessage("This is a long article about rate limit patterns. " + "word ".repeat(200)), false);

    // Rate-limiting account 'b' skips it during round-robin and failover
    mod.markAccountRateLimited(pool, "b@gmail.com", 30, "usage limit", t0);
    assert.equal(mod.selectPoolAccount(pool, { strategy: "round-robin", now: t0 + 1000 }).email, "c@gmail.com");
    assert.equal(mod.selectPoolAccount(pool, { strategy: "round-robin", now: t0 + 2000 }).email, "a@gmail.com");

    // Cooldown expires after 30 minutes and account 'b' returns to rotation
    assert.equal(mod.selectPoolAccount(pool, { strategy: "round-robin", now: t0 + 31 * 60_000 }).email, "b@gmail.com");

    // Least-used strategy picks the account with fewest turns
    mod.markAccountUsed(pool, "a@gmail.com", { isNewSession: true, userSlot: "user1", now: t0 + 10 });
    mod.markAccountUsed(pool, "a@gmail.com", { now: t0 + 20 });
    mod.markAccountUsed(pool, "b@gmail.com", { isNewSession: true, userSlot: "user2", now: t0 + 30 });
    assert.equal(mod.selectPoolAccount(pool, { strategy: "least-used", now: t0 + 31 * 60_000 }).email, "c@gmail.com");

    // Persistence round-trip preserves counts, slots, and cooldowns
    mod.saveAccountPool(pool, poolFile);
    const reloaded = mod.loadAccountPool(poolFile);
    assert.equal(reloaded.accounts["a@gmail.com"].turns, 2);
    assert.equal(reloaded.accounts["a@gmail.com"].sessions, 1);
    assert.equal(reloaded.slotToEmail.user2, "b@gmail.com");

    // All rate-limited returns allRateLimited=true + earliest nextAvailableAt
    mod.markAccountRateLimited(reloaded, "a@gmail.com", 20, "limit", t0);
    mod.markAccountRateLimited(reloaded, "b@gmail.com", 10, "limit", t0);
    mod.markAccountRateLimited(reloaded, "c@gmail.com", 30, "limit", t0);
    const exhausted = mod.selectPoolAccount(reloaded, { strategy: "round-robin", now: t0 + 1000 });
    assert.equal(exhausted.email, null);
    assert.equal(exhausted.allRateLimited, true);
    assert.equal(exhausted.nextAvailableAt, t0 + 10 * 60_000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ACP end-to-end multi-account rotation, session pinning, and automatic rate-limit failover", async () => {
  if (process.platform === "win32") return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ga-acp-pool-e2e-"));
  const mockLog = path.join(tmpDir, "mock-cli.jsonl");
  const acp = startAcp({
    GEMINI_APP_STATE_DIR: tmpDir,
    GEMINI_APP_ENABLE_TOOLS: "0",
    GEMINI_APP_FORWARD_INSTRUCTIONS: "0",
    GEMINI_APP_POOL_STRATEGY: "round-robin",
    MOCK_CLI_MODE: "echo",
    MOCK_CLI_LOG: mockLog,
    MOCK_CLI_ACCOUNTS: "acc1@gmail.com,acc2@gmail.com",
  });
  try {
    await acp.call("initialize", { protocolVersion: 1 });
    const s1 = await acp.call("session/new", { cwd: tmpDir, mcpServers: [] });
    const s2 = await acp.call("session/new", { cwd: tmpDir, mcpServers: [] });

    await acp.call("session/prompt", { sessionId: s1.sessionId, prompt: [{ type: "text", text: "Turn 1 on S1" }] });
    await acp.call("session/prompt", { sessionId: s2.sessionId, prompt: [{ type: "text", text: "Turn 1 on S2" }] });
    // Continuation on S1 must stay pinned to acc1@gmail.com
    await acp.call("session/prompt", { sessionId: s1.sessionId, prompt: [{ type: "text", text: "Turn 2 on S1" }] });

    const sends = fs
      .readFileSync(mockLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((c) => c.cmd === "send");
    assert.equal(sends.length, 3);
    const accOf = (c) => c.args[c.args.indexOf("--account") + 1];
    assert.equal(accOf(sends[0]), "acc1@gmail.com");
    assert.equal(accOf(sends[1]), "acc2@gmail.com");
    assert.equal(accOf(sends[2]), "acc1@gmail.com");
    assert.ok(sends[2].args.includes("--chat"));

    // Verify account-pool.json persisted both accounts and turn counts
    const pool = JSON.parse(fs.readFileSync(path.join(tmpDir, "account-pool.json"), "utf8"));
    assert.equal(pool.accounts["acc1@gmail.com"].turns, 2);
    assert.equal(pool.accounts["acc2@gmail.com"].turns, 1);
  } finally {
    await acp.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Test automatic failover when acc1 hits Gemini rate limit
  const tmpFail = fs.mkdtempSync(path.join(os.tmpdir(), "ga-acp-failover-"));
  const failLog = path.join(tmpFail, "mock-cli.jsonl");
  const acpFail = startAcp({
    GEMINI_APP_STATE_DIR: tmpFail,
    GEMINI_APP_ENABLE_TOOLS: "0",
    GEMINI_APP_FORWARD_INSTRUCTIONS: "0",
    GEMINI_APP_POOL_STRATEGY: "round-robin",
    MOCK_CLI_MODE: "echo",
    MOCK_CLI_LOG: failLog,
    MOCK_CLI_ACCOUNTS: "acc1@gmail.com,acc2@gmail.com",
    MOCK_CLI_RATE_LIMIT_ACCOUNT: "acc1@gmail.com",
  });
  try {
    await acpFail.call("initialize", { protocolVersion: 1 });
    const s = await acpFail.call("session/new", { cwd: tmpFail, mcpServers: [] });
    const r = await acpFail.call("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: "Need failover" }] });
    assert.equal(r.stopReason, "end_turn");

    const sends = fs
      .readFileSync(failLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((c) => c.cmd === "send");
    assert.equal(sends.length, 2);
    assert.equal(sends[0].args[sends[0].args.indexOf("--account") + 1], "acc1@gmail.com");
    assert.equal(sends[1].args[sends[1].args.indexOf("--account") + 1], "acc2@gmail.com");

    const pool = JSON.parse(fs.readFileSync(path.join(tmpFail, "account-pool.json"), "utf8"));
    assert.ok(pool.accounts["acc1@gmail.com"].cooldownUntil > Date.now());
    assert.equal(pool.accounts["acc2@gmail.com"].turns, 1);
  } finally {
    await acpFail.close().catch(() => {});
    fs.rmSync(tmpFail, { recursive: true, force: true });
  }
});
