import type { BbPluginApi, JsonValue, PluginSettingDescriptor } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { hostContract, rpcContract, type HostEntry } from "./contract.js";

export { rpcContract } from "./contract.js";

export const GEMINI_APP_PROVIDER_ID = "gemini-app";
export const GEMINI_APP_AGENT_COMMAND = "gemini-app-acp";

export const MODEL_OPTIONS = [
  "gemini-auto",
  "gemini-4-hydrogen",
  "gemini-4-carbon",
  "gemini-4-neon",
];

export const EFFORT_OPTIONS = ["medium", "high"];
export const POOL_STRATEGY_OPTIONS = ["round-robin", "least-used", "pinned"];

const SETTINGS = {
  defaultModel: {
    type: "select",
    label: "Default model / Модель по умолчанию",
    description:
      "Model selected in Gemini.app Ask mode when a chat starts. Auto has no reasoning selector; Hydrogen/Carbon/Neon support Medium and High.",
    options: MODEL_OPTIONS,
    experimental_optionLabels: {
      "gemini-auto": "Gemini Auto · Ask",
      "gemini-4-hydrogen": "Gemini 4 Hydrogen · Ask",
      "gemini-4-carbon": "Gemini 4 Carbon · Ask",
      "gemini-4-neon": "Gemini 4 Neon · Ask",
    },
    default: "gemini-4-hydrogen",
  },
  defaultEffort: {
    type: "select",
    label: "Default reasoning level / Уровень рассуждений по умолчанию",
    description: "Reasoning level applied for Hydrogen, Carbon, and Neon models (Medium, High). Ignored by Auto.",
    options: EFFORT_OPTIONS,
    experimental_optionLabels: {
      medium: "Medium / Средний",
      high: "High / Высокий",
    },
    default: "medium",
  },
  keepMinimized: {
    type: "boolean",
    label: "Keep Gemini.app minimized / Держать окно свёрнутым",
    description:
      "Runs prompts while Gemini.app stays minimized in the Dock without stealing focus. Briefly unminimizes in background only when switching models/effort or searching old chats, then minimizes back.",
    default: true,
  },
  refusalRetries: {
    type: "number",
    label: "Auto-retry boilerplate refusals / Повторов при ложном отказе",
    description:
      "Automatically presses Regenerate if consumer Gemini returns a short boilerplate refusal stub (0 = disabled, default 1).",
    experimental_schema: z.number().int().min(0).max(3),
    default: 1,
  },
  accountPoolStrategy: {
    type: "select",
    label: "Account pooler strategy / Пулер аккаунтов Google",
    description:
      "Distributes new BB threads across all Google accounts signed in inside Gemini.app to preserve limits/tokens. Each thread stays pinned to its chosen account so chat history is preserved.",
    options: POOL_STRATEGY_OPTIONS,
    experimental_optionLabels: {
      "round-robin": "Round-robin (равномерно по кругу)",
      "least-used": "Least-used (наименее загруженный)",
      pinned: "Pinned (один закреплённый аккаунт)",
    },
    default: "round-robin",
  },
  pinnedAccount: {
    type: "string",
    label: "Pinned Google account / Закреплённый аккаунт (для режима Pinned)",
    description:
      "Optional Google email to prefer when strategy is 'pinned'. Ignored in round-robin and least-used modes.",
    default: "",
  },
  accountCooldownMinutes: {
    type: "number",
    label: "Rate-limit cooldown (minutes) / Пауза аккаунта при лимите (мин)",
    description:
      "Minutes to keep a rate-limited account on cooldown before returning it to the pool (default 30).",
    experimental_schema: z.number().int().min(1).max(720),
    default: 30,
  },
  failoverOnLimit: {
    type: "boolean",
    label: "Auto-failover on quota limit / Автопереключение аккаунта при лимите",
    description:
      "Automatically switches to another healthy Google account in the pool when the active account hits a Gemini usage/rate limit.",
    default: true,
  },
  turnTimeout: {
    type: "number",
    label: "Turn timeout (seconds) / Таймаут ответа (сек)",
    description: "Maximum time to wait for Gemini.app to finish generating one response.",
    experimental_schema: z.number().int().min(30).max(900),
    default: 300,
  },
  queueTimeout: {
    type: "number",
    label: "Queue timeout (seconds) / Таймаут очереди (сек)",
    description: "Maximum time a concurrent BB thread waits for the single Gemini.app window lock.",
    experimental_schema: z.number().int().min(30).max(3600),
    default: 900,
  },
  enableTools: {
    type: "boolean",
    label: "Enable file & skill Tool Loop / Инструменты файлов и скиллов",
    description:
      "Lets Gemini.app Ask mode read project files/briefs, read BB skills (SKILL.md + references), and write lossless Markdown/JSON files into the session cwd via JSON tool calls.",
    default: true,
  },
  enableShell: {
    type: "boolean",
    label: "Enable BB Bridge & shell tools / BB-бридж (субтреды, git, CLI)",
    description:
      "Enables run_command, git_diff, and native BB subthread delegation (bb_spawn_agent, bb_wait_thread, bb_tell_thread, bb_list_threads) for AI Factory / AIF Helper and Antigravity/Codex/Claude delegation. Releases Gemini.app window lock during waits.",
    default: true,
  },
  nativeMcp: {
    type: "boolean",
    label: "Use Native MCP connector / Нативный MCP-коннектор (Bb Gemini Commander)",
    description:
      "Instructs Gemini.app Ask mode to call its configured remote MCP connector directly instead of JSON Tool Loop.",
    default: true,
  },
  mcpConnector: {
    type: "string",
    label: "Native MCP connector name / Имя MCP-коннектора",
    description:
      "Exact connector name configured in Gemini.app (Connectors -> Always Allow) when Native MCP mode is enabled.",
    default: "Bb Gemini Commander",
  },
  autoInlineSkills: {
    type: "boolean",
    label: "Auto-load mentioned $skills / Автоподгрузка $скиллов",
    description:
      "Automatically resolves $skill / /skill mentions from BB's skill catalog (and Google Drive bb-skills mirror) and attaches SKILL.md on the first mention.",
    default: true,
  },
  forwardInstructions: {
    type: "boolean",
    label: "Forward BB <system_instructions> / Передавать системные инструкции BB",
    description:
      "On by default: forwards BB custom/thread instructions and a compact 1-line index of Available bb skills (opening SKILL.md on demand via read_skill) so Gemini App stays lean and fast.",
    default: true,
  },
  loadAgentsMd: {
    type: "boolean",
    label: "Auto-load AGENTS.md / Автозагрузка AGENTS.md",
    description:
      "Automatically injects ~/AGENTS.md and <cwd>/AGENTS.md (or CLAUDE.md) on Turn 1, matching agy / codex / pi behavior.",
    default: true,
  },
  maxToolRounds: {
    type: "number",
    label: "Max tool rounds per turn / Макс. шагов инструментов за ход",
    description: "Maximum JSON Tool Loop rounds per user message (default 16, max 30).",
    experimental_schema: z.number().int().min(1).max(30),
    default: 16,
  },
  customPreamble: {
    type: "string",
    label: "Custom task-mode rules / Мини-правила режима задач (опционально)",
    description:
      "Optional extra instructions appended to Turn 1 preamble (e.g., preferred subagent provider for code tasks or review conventions).",
    default: "",
  },
  agentCommand: {
    type: "string",
    label: "Agent command / Команда ACP-агента",
    description:
      "Command that starts gemini-app-acp on the macOS host. Override with an absolute path if ~/.local/bin is not on the BB host daemon PATH.",
    default: GEMINI_APP_AGENT_COMMAND,
  },
} satisfies Record<string, PluginSettingDescriptor>;

export default function plugin(bb: BbPluginApi): void {
  const settings = bb.settings.define(SETTINGS);
  const host = bb.hosts.experimental_client({ contract: hostContract });

  const agentEnv = (v: Record<string, string | number | boolean | undefined>) => {
    const rawEffort = String(v.defaultEffort ?? "medium");
    const safeEffort = EFFORT_OPTIONS.includes(rawEffort) ? rawEffort : "medium";
    return {
      GEMINI_APP_DEFAULT_MODEL: String(v.defaultModel ?? "gemini-4-hydrogen"),
      GEMINI_APP_DEFAULT_EFFORT: safeEffort,
      GEMINI_APP_KEEP_MINIMIZED: v.keepMinimized === false ? "0" : "1",
      GEMINI_APP_REFUSAL_RETRIES: String(Math.max(0, Math.min(3, Math.floor(Number(v.refusalRetries ?? 1))))),
      GEMINI_APP_TURN_TIMEOUT: String(Math.max(30, Math.floor(Number(v.turnTimeout ?? 300)))),
      GEMINI_APP_QUEUE_TIMEOUT: String(Math.max(30, Math.floor(Number(v.queueTimeout ?? 900)))),
      GEMINI_APP_ENABLE_TOOLS: v.enableTools === false ? "0" : "1",
      GEMINI_APP_ENABLE_SHELL: v.enableShell === false ? "0" : "1",
      GEMINI_APP_NATIVE_MCP: v.nativeMcp === true ? "1" : "0",
      GEMINI_APP_MCP_CONNECTOR: String(v.mcpConnector ?? "Bb Gemini Commander").trim(),
      GEMINI_APP_AUTO_INLINE_SKILLS: v.autoInlineSkills === false ? "0" : "1",
      GEMINI_APP_FORWARD_INSTRUCTIONS: v.forwardInstructions === false ? "0" : "1",
      GEMINI_APP_LOAD_AGENTS_MD: v.loadAgentsMd === false ? "0" : "1",
      GEMINI_APP_MAX_TOOL_ROUNDS: String(Math.max(1, Math.min(30, Math.floor(Number(v.maxToolRounds ?? 16))))),
      GEMINI_APP_CUSTOM_PREAMBLE: String(v.customPreamble ?? "").trim(),
      GEMINI_APP_POOL_STRATEGY: POOL_STRATEGY_OPTIONS.includes(String(v.accountPoolStrategy ?? "round-robin"))
        ? String(v.accountPoolStrategy ?? "round-robin")
        : "round-robin",
      GEMINI_APP_PINNED_ACCOUNT: String(v.pinnedAccount ?? "").trim(),
      GEMINI_APP_COOLDOWN_MINUTES: String(Math.max(1, Math.min(720, Math.floor(Number(v.accountCooldownMinutes ?? 30))))),
      GEMINI_APP_FAILOVER_ON_LIMIT: v.failoverOnLimit === false ? "0" : "1",
    };
  };

  bb.providers.register({
    id: GEMINI_APP_PROVIDER_ID,
    displayName: "Gemini App",
    icon: "./icons/gemini-app.svg",
    family: "acp",
    strings: {
      signInHint:
        "macOS only (verified on macOS only): install /Applications/Gemini.app, sign in inside the app, run scripts/install.sh, and add /Applications/GeminiAppBridge.app in System Settings -> Privacy & Security -> Accessibility.",
      expiredHint: "Sign in again inside /Applications/Gemini.app on this Mac, then retry.",
      installUrl: "https://gemini.google.com",
    },
    experimental_visibility: "installed",
    experimental_bridgeOptions: {
      acpLaunchSpec: { displayName: "Gemini App", command: GEMINI_APP_AGENT_COMMAND, args: [], env: {} },
    },
    deriveProviderOptions(ctx) {
      const command = String(ctx.settings.agentCommand ?? "").trim() || GEMINI_APP_AGENT_COMMAND;
      const env = Object.fromEntries(
        Object.entries(agentEnv(ctx.settings as Record<string, string | number | boolean | undefined>)).filter(
          ([, value]) => value !== "",
        ),
      );
      return {
        acpLaunchSpec: {
          displayName: "Gemini App",
          command,
          args: [],
          env,
        } as JsonValue,
      };
    },
    models: { scope: "host" },
    maintenance: { health: true, usage: false, installation: false },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      fork: "none",
      permissionModes: ["accept-edits", "full"],
      reasoningLevels: ["medium", "high"],
    },
    reasoningLevels: [
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
    ],
    composerActions: [],
  });

  bb.providers.experimental_contributeEnv(GEMINI_APP_PROVIDER_ID, async () => {
    const env = agentEnv(await settings.get());
    return Object.entries(env)
      .filter(([, value]) => value !== "")
      .map(([name, value]) => ({ name, value, reason: "Gemini App provider setting" }));
  });

  bb.rpc.register(rpcContract, {
    async hosts({ refresh, hostId }) {
      const listed = await bb.sdk.hosts.list();
      const rows = listed.filter((h) => !hostId || h.id === hostId);
      const hosts: HostEntry[] = await Promise.all(
        rows.map(async (h): Promise<HostEntry> => {
          const connected = h.status === "connected";
          if (!connected) {
            return { hostId: h.id, name: h.name || h.id, connected, status: null, error: null };
          }
          try {
            const method =
              refresh === "models"
                ? "refreshModels"
                : refresh === "accounts"
                  ? "refreshAccounts"
                  : refresh === "reset-cooldowns"
                    ? "resetCooldowns"
                    : "status";
            const status = await host.call(method, {}, { hostId: h.id });
            return { hostId: h.id, name: h.name || h.id, connected, status, error: null };
          } catch (e) {
            return {
              hostId: h.id,
              name: h.name || h.id,
              connected,
              status: null,
              error: e instanceof Error ? e.message : String(e),
            };
          }
        }),
      );
      hosts.sort((a, b) => Number(b.status?.appFound ?? false) - Number(a.status?.appFound ?? false));
      return { hosts };
    },
  });
}
