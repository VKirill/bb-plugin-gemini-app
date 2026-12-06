import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const pooledAccount = z.object({
  email: z.string(),
  slot: z.string().nullable(),
  turns: z.number().int(),
  sessions: z.number().int(),
  lastUsedAt: z.number(),
  cooldownUntil: z.number(),
  rateLimitCount: z.number().int(),
  lastError: z.string().nullable(),
});
export type PooledAccount = z.infer<typeof pooledAccount>;

export const hostStatus = z.object({
  platform: z.string(),
  supportedPlatform: z.boolean(),
  appFound: z.boolean(),
  appPath: z.string().nullable(),
  cliFound: z.boolean(),
  agentFound: z.boolean(),
  running: z.boolean().nullable(),
  accessibility: z.boolean().nullable(),
  minimized: z.boolean().nullable(),
  activeSelector: z.string().nullable(),
  windowTitle: z.string().nullable(),
  chatsVisible: z.number().int().nullable(),
  chatsTotal: z.number().int().nullable(),
  activeAccount: z.string().nullable(),
  userSlot: z.string().nullable(),
  accounts: z.array(pooledAccount),
  models: z.array(z.string()),
  efforts: z.array(z.string()),
  problems: z.array(z.string()),
});
export type HostStatus = z.infer<typeof hostStatus>;

export const hostContract = defineRpcContract({
  status: { input: z.object({}).strict(), output: hostStatus, experimental_retryable: true },
  refreshModels: { input: z.object({}).strict(), output: hostStatus },
  refreshAccounts: { input: z.object({}).strict(), output: hostStatus },
  resetCooldowns: { input: z.object({}).strict(), output: hostStatus },
});

export const hostEntry = z.object({
  hostId: z.string(),
  name: z.string(),
  connected: z.boolean(),
  status: hostStatus.nullable(),
  error: z.string().nullable(),
});
export type HostEntry = z.infer<typeof hostEntry>;

export const rpcContract = defineRpcContract({
  hosts: {
    input: z
      .object({
        refresh: z.enum(["none", "models", "accounts", "reset-cooldowns"]).optional(),
        hostId: z.string().optional(),
      })
      .strict(),
    output: z.object({ hosts: z.array(hostEntry) }),
  },
});
