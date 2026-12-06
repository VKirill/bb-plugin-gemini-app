import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract, type HostStatus, type PooledAccount } from "./contract.js";

// Stock BB ACP bridge: launches `gemini-app-acp` on the macOS host.
export { experimental_acpProviderBridge as experimental_providerBridge } from "@get-bb/plugin-sdk/provider-bridge/acp";

const run = promisify(execFile);
const HOME = os.homedir();
const POOL_FILE = process.env.GEMINI_APP_POOL_FILE || path.join(HOME, ".gemini-app-bridge", "account-pool.json");

function loadPoolFile(): Record<string, any> | null {
  try {
    const raw = JSON.parse(fs.readFileSync(POOL_FILE, "utf8"));
    return raw && typeof raw === "object" ? raw : null;
  } catch {
    return null;
  }
}

function savePoolFile(pool: Record<string, any>): void {
  fs.mkdirSync(path.dirname(POOL_FILE), { recursive: true });
  const tmp = `${POOL_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(pool, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, POOL_FILE);
}

function accountsFromPool(pool: Record<string, any> | null): PooledAccount[] {
  if (!pool || !pool.accounts || typeof pool.accounts !== "object") return [];
  return Object.values(pool.accounts)
    .filter((a: any) => a && typeof a.email === "string")
    .map((a: any) => ({
      email: String(a.email),
      slot: typeof a.slot === "string" ? a.slot : null,
      turns: Math.max(0, Math.floor(Number(a.turns || 0))),
      sessions: Math.max(0, Math.floor(Number(a.sessions || 0))),
      lastUsedAt: Number(a.lastUsedAt || 0),
      cooldownUntil: Number(a.cooldownUntil || 0),
      rateLimitCount: Math.max(0, Math.floor(Number(a.rateLimitCount || 0))),
      lastError: typeof a.lastError === "string" ? a.lastError : null,
    }));
}

function findCommand(name: string): string | null {
  const dirs = [
    path.join(HOME, ".local", "bin"),
    path.join(HOME, ".local", "share", "gemini-app-bridge"),
    path.join(HOME, ".agents", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    ...(process.env.PATH ?? "").split(path.delimiter),
  ].filter(Boolean);
  for (const d of dirs) {
    const f = path.join(d, name);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      return f;
    } catch {}
  }
  return null;
}

async function runCliJson(bin: string, args: string[], timeout: number): Promise<Record<string, any> | null> {
  const envPath = [
    process.env.PATH,
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(HOME, ".local", "bin"),
  ]
    .filter(Boolean)
    .join(path.delimiter);
  try {
    const { stdout } = await run(bin, args, { timeout, env: { ...process.env, PATH: envPath } });
    return JSON.parse(stdout.trim());
  } catch (e: any) {
    const out = String(e?.stdout ?? "").trim();
    try {
      return out ? JSON.parse(out) : null;
    } catch {
      return null;
    }
  }
}

async function readStatus(opts: { refreshModels?: boolean; refreshAccounts?: boolean; resetCooldowns?: boolean } = {}): Promise<HostStatus> {
  const problems: string[] = [];
  const platform = process.platform;
  const supportedPlatform = platform === "darwin";
  const appPath = supportedPlatform
    ? ["/Applications/Gemini.app", path.join(HOME, "Applications", "Gemini.app")].find((p) => fs.existsSync(p)) ?? null
    : null;
  const cli = supportedPlatform ? findCommand("gemini-app-cli") : null;
  const agent = supportedPlatform ? findCommand("gemini-app-acp") : null;

  const out: HostStatus = {
    platform,
    supportedPlatform,
    appFound: appPath !== null,
    appPath,
    cliFound: cli !== null,
    agentFound: agent !== null,
    running: null,
    accessibility: null,
    minimized: null,
    activeSelector: null,
    windowTitle: null,
    chatsVisible: null,
    chatsTotal: null,
    activeAccount: null,
    userSlot: null,
    accounts: [],
    models: [],
    efforts: [],
    problems,
  };

  if (!supportedPlatform) {
    problems.push("Gemini App provider runs on macOS only (verified on macOS only; Windows/Linux are unsupported).");
    return out;
  }
  if (!appPath) {
    problems.push("Gemini.app was not found in /Applications or ~/Applications.");
  }
  if (!cli) {
    problems.push("gemini-app-cli is not installed (run scripts/install.sh on this Mac).");
    return out;
  }
  if (!agent) {
    problems.push("gemini-app-acp was not found on the BB host daemon PATH.");
  }

  const st = await runCliJson(cli, ["status", "--json"], 15000);
  if (st) {
    out.accessibility = typeof st.accessibility === "boolean" ? st.accessibility : null;
    out.running = typeof st.running === "boolean" ? st.running : null;
    out.minimized = typeof st.minimized === "boolean" ? st.minimized : null;
    out.activeSelector = typeof st.selector === "string" && st.selector ? st.selector : null;
    out.windowTitle = typeof st.windowTitle === "string" && st.windowTitle ? st.windowTitle : null;
    out.chatsVisible = typeof st.chatsVisible === "number" ? st.chatsVisible : null;
    out.chatsTotal = typeof st.chatsTotal === "number" ? st.chatsTotal : null;
    out.userSlot = typeof st.userSlot === "string" && st.userSlot ? st.userSlot : null;

    if (out.accessibility === false) {
      problems.push(
        "Accessibility permission is not granted to GeminiAppBridge.app (System Settings > Privacy & Security > Accessibility -> '+' -> Applications -> GeminiAppBridge.app).",
      );
    } else if (out.running === false) {
      problems.push("Gemini.app is not running. Launch it once and sign in (it may stay minimized in the Dock).");
    } else if (st.hasWindow === false) {
      problems.push("Gemini.app has no open window. Open its main window (it may be minimized in the Dock).");
    }
  } else {
    problems.push("Could not query gemini-app-cli status.");
  }

  let pool = loadPoolFile();
  if (opts.resetCooldowns && pool && pool.accounts && typeof pool.accounts === "object") {
    for (const acc of Object.values(pool.accounts) as any[]) {
      if (acc && typeof acc === "object") {
        acc.cooldownUntil = 0;
        acc.lastError = null;
      }
    }
    try {
      savePoolFile(pool);
    } catch {}
  }

  if (opts.refreshAccounts && out.running && out.accessibility) {
    const accRes = await runCliJson(cli, ["accounts", "--json"], 20000);
    if (accRes?.ok && Array.isArray(accRes.accounts)) {
      const base = pool ?? { version: 1, discoveredAt: 0, lastPickedIndex: -1, activeEmail: null, slotToEmail: {}, accounts: {} };
      const nextAccounts: Record<string, any> = {};
      for (const rawEmail of accRes.accounts) {
        const email = String(rawEmail || "").trim().toLowerCase();
        if (!email.includes("@")) continue;
        const prev = base.accounts?.[email] ?? {};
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
      base.accounts = nextAccounts;
      base.discoveredAt = Date.now();
      const cur = typeof accRes.current === "string" ? accRes.current.trim().toLowerCase() : null;
      const slot = typeof accRes.userSlot === "string" ? accRes.userSlot : out.userSlot;
      if (cur && nextAccounts[cur]) {
        base.activeEmail = cur;
        if (slot) {
          nextAccounts[cur].slot = slot;
          base.slotToEmail = { ...(base.slotToEmail ?? {}), [slot]: cur };
        }
      }
      try {
        savePoolFile(base);
      } catch {}
      pool = base;
    } else {
      problems.push("Failed to discover signed-in accounts from Gemini.app.");
    }
  }

  out.accounts = accountsFromPool(pool);
  out.activeAccount =
    (out.userSlot && typeof pool?.slotToEmail?.[out.userSlot] === "string" ? pool.slotToEmail[out.userSlot] : null) ??
    (typeof pool?.activeEmail === "string" ? pool.activeEmail : null);

  if (opts.refreshModels && out.running && out.accessibility) {
    const m = await runCliJson(cli, ["models", "--json"], 20000);
    if (m?.ok) {
      out.models = Array.isArray(m.models) ? m.models.map(String) : [];
      out.efforts = Array.isArray(m.efforts) ? m.efforts.map(String) : [];
      if (typeof m.current === "string" && m.current) out.activeSelector = m.current;
    } else {
      problems.push("Failed to read models/efforts popover from Gemini.app.");
    }
  }

  return out;
}

let cachedStatus: { at: number; promise: Promise<HostStatus> } | null = null;

async function status(opts: { refreshModels?: boolean; refreshAccounts?: boolean; resetCooldowns?: boolean } = {}): Promise<HostStatus> {
  if (opts.refreshModels || opts.refreshAccounts || opts.resetCooldowns) {
    cachedStatus = null;
    return readStatus(opts);
  }
  if (!cachedStatus || Date.now() - cachedStatus.at >= 5000) {
    cachedStatus = {
      at: Date.now(),
      promise: readStatus().catch((e) => {
        cachedStatus = null;
        throw e;
      }),
    };
  }
  return structuredClone(await cachedStatus.promise);
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    status: () => status(),
    refreshModels: () => status({ refreshModels: true }),
    refreshAccounts: () => status({ refreshAccounts: true }),
    resetCooldowns: () => status({ resetCooldowns: true }),
  },
});
