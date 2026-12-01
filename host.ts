import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract, type HostStatus } from "./contract.js";

// Stock BB ACP bridge: launches `gemini-app-acp` on the macOS host.
export { experimental_acpProviderBridge as experimental_providerBridge } from "@get-bb/plugin-sdk/provider-bridge/acp";

const run = promisify(execFile);
const HOME = os.homedir();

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

async function readStatus(opts: { refreshModels?: boolean } = {}): Promise<HostStatus> {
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

async function status(opts: { refreshModels?: boolean } = {}): Promise<HostStatus> {
  if (opts.refreshModels) {
    cachedStatus = null;
    return readStatus({ refreshModels: true });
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
  },
});
