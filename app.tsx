import { useCallback, useEffect, useState } from "react";
import { definePluginApp, useRpc } from "@get-bb/plugin-sdk/app";
import type { HostEntry } from "./contract";
import type { rpcContract } from "./server";

type Refresh = "none" | "models" | "accounts" | "reset-cooldowns";

function Row({ label, value, bad }: { label: string; value: string; bad?: boolean }) {
  return (
    <div className="flex justify-between gap-4 py-0.5 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className={bad ? "text-destructive" : undefined}>{value}</span>
    </div>
  );
}

const yn = (v: boolean | null | undefined, yes = "yes", no = "no") =>
  v === null || v === undefined ? "unknown" : v ? yes : no;

function HostCard({
  h,
  busy,
  onRefresh,
}: {
  h: HostEntry;
  busy: boolean;
  onRefresh: (r: Refresh, hostId: string) => void;
}) {
  const st = h.status;
  if (!st) {
    return (
      <Row
        label={h.name}
        value={h.error ? `no answer: ${h.error}` : h.connected ? "no answer" : "offline"}
        bad={Boolean(h.error)}
      />
    );
  }
  return (
    <div className="rounded-md border p-3">
      <div className="mb-1 text-sm font-medium">
        {h.name} ({st.platform})
      </div>
      <Row label="Gemini.app" value={st.appFound ? (st.appPath ?? "found") : "not found"} bad={!st.appFound} />
      <Row label="CLI helper (gemini-app-cli)" value={st.cliFound ? "installed" : "not installed"} bad={!st.cliFound} />
      <Row label="ACP agent (gemini-app-acp)" value={st.agentFound ? "installed" : "not installed"} bad={!st.agentFound} />
      <Row label="Running" value={yn(st.running)} bad={st.running === false} />
      <Row label="Accessibility" value={yn(st.accessibility, "granted", "not granted")} bad={st.accessibility === false} />
      <Row label="Window minimized" value={yn(st.minimized)} />
      <Row label="Active selector" value={st.activeSelector ?? "unknown"} />
      <Row
        label="Active account"
        value={st.activeAccount ? `${st.activeAccount}${st.userSlot ? ` (${st.userSlot})` : ""}` : st.userSlot ?? "unknown"}
      />
      <Row
        label="Chats (visible / SQLite)"
        value={
          st.chatsVisible !== null || st.chatsTotal !== null
            ? `${st.chatsVisible ?? "?"} / ${st.chatsTotal ?? "?"}`
            : "unknown"
        }
      />
      {st.accounts.length > 0 ? (
        <div className="mt-2 rounded border p-2">
          <div className="mb-1 text-xs font-medium text-muted-foreground">
            Account pool ({st.accounts.length})
          </div>
          {st.accounts.map((acc) => {
            const cooling = acc.cooldownUntil > Date.now();
            const minsLeft = cooling ? Math.max(1, Math.ceil((acc.cooldownUntil - Date.now()) / 60000)) : 0;
            return (
              <Row
                key={acc.email}
                label={`${acc.email}${acc.slot ? ` (${acc.slot})` : ""}`}
                value={
                  cooling
                    ? `cooldown ${minsLeft}m · ${acc.turns} turns / ${acc.sessions} chats`
                    : `ready · ${acc.turns} turns / ${acc.sessions} chats`
                }
                bad={cooling}
              />
            );
          })}
        </div>
      ) : null}
      {st.models.length > 0 ? <Row label="Models" value={st.models.join(" · ")} /> : null}
      {st.efforts.length > 0 ? <Row label="Reasoning levels" value={st.efforts.join(" · ")} /> : null}
      {st.problems.map((p) => (
        <div key={p} className="mt-1 text-sm text-destructive">
          {p}
        </div>
      ))}
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          className="rounded border px-2 py-1 text-sm"
          disabled={busy || !st.supportedPlatform}
          onClick={() => onRefresh("accounts", h.hostId)}
        >
          Refresh accounts
        </button>
        <button
          type="button"
          className="rounded border px-2 py-1 text-sm"
          disabled={busy || !st.supportedPlatform}
          onClick={() => onRefresh("models", h.hostId)}
        >
          Refresh models &amp; levels
        </button>
        {st.accounts.some((a) => a.cooldownUntil > Date.now()) ? (
          <button
            type="button"
            className="rounded border px-2 py-1 text-sm"
            disabled={busy || !st.supportedPlatform}
            onClick={() => onRefresh("reset-cooldowns", h.hostId)}
          >
            Reset cooldowns
          </button>
        ) : null}
      </div>
    </div>
  );
}

function GeminiAppStatus() {
  const rpc = useRpc<typeof rpcContract>();
  const [hosts, setHosts] = useState<HostEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    (refresh: Refresh, hostId?: string) => {
      setBusy(true);
      rpc.call("hosts", { refresh, ...(hostId ? { hostId } : {}) }).then(
        (r) => {
          setHosts((prev) =>
            hostId && prev ? prev.map((h) => r.hosts.find((n) => n.hostId === h.hostId) ?? h) : r.hosts,
          );
          setError(null);
          setBusy(false);
        },
        (e) => {
          setError(e instanceof Error ? e.message : String(e));
          setBusy(false);
        },
      );
    },
    [rpc],
  );

  useEffect(() => load("none"), [load]);

  return (
    <div className="flex flex-col gap-2">
      <div className="rounded-md border p-2 text-xs text-muted-foreground">
        <strong>macOS only (проверялся только на macOS):</strong> провайдер управляет десктопным приложением{" "}
        <code>/Applications/Gemini.app</code> в обычном режиме «Спроси» через macOS Accessibility API (включая
        свёрнутое окно в Dock). Windows и Linux не поддерживаются и не проверялись.
      </div>
      {error ? <div className="text-sm text-destructive">{error}</div> : null}
      {hosts === null ? <div className="text-sm text-muted-foreground">Checking Gemini.app on connected machines...</div> : null}
      {hosts
        ?.filter((h) => h.connected && (h.status?.supportedPlatform || h.error))
        .map((h) => (
          <HostCard key={h.hostId} h={h} busy={busy} onRefresh={(r, id) => load(r, id)} />
        ))}
      {hosts && !hosts.some((h) => h.status?.appFound) ? (
        <div className="text-sm text-muted-foreground">
          No connected macOS machine has /Applications/Gemini.app. Install Gemini.app on a Mac, sign in, and run
          scripts/install.sh.
        </div>
      ) : null}
      <div>
        <button type="button" className="rounded border px-2 py-1 text-sm" disabled={busy} onClick={() => load("none")}>
          Check again
        </button>
      </div>
    </div>
  );
}

function GeminiSparkIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <defs>
        <linearGradient id="gemini-app-spark-inline" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1BA1E3" />
          <stop offset="35%" stopColor="#5489D6" />
          <stop offset="70%" stopColor="#9B72CB" />
          <stop offset="100%" stopColor="#D96570" />
        </linearGradient>
      </defs>
      <path
        d="M12 1.5C12 7.3 7.3 12 1.5 12C7.3 12 12 16.7 12 22.5C12 16.7 16.7 12 22.5 12C16.7 12 12 7.3 12 1.5Z"
        fill="url(#gemini-app-spark-inline)"
      />
    </svg>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_providerIcon({
    providerKind: "agent",
    providerId: "gemini-app",
    icon: GeminiSparkIcon,
  });
  app.slots.settingsSection({
    id: "gemini-app-status",
    title: "Gemini App status (macOS only)",
    description:
      "Состояние Gemini.app, Accessibility и ACP-моста на macOS-хостах. Плагин проверялся только на macOS.",
    component: GeminiAppStatus,
  });
});
