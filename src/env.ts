import { HOME } from "./storage";

/** Load .env from ~/.elsummariz00r/.env into process.env (won't override existing vars). */
export async function loadEnv(): Promise<void> {
  const envPath = `${HOME}/.env`;
  try {
    const envFile = Bun.file(envPath);
    if (await envFile.exists()) {
      const text = await envFile.text();
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq > 0) {
          const key = trimmed.slice(0, eq).trim();
          // Strip one layer of matching surrounding quotes. Quoting values is the
          // near-universal .env convention, and without this a line like
          // ELS_MODEL="claude-opus-5" yields a value with the quote characters
          // still in it, which then gets handed to the SDK as a model id.
          const value = trimmed
            .slice(eq + 1)
            .trim()
            .replace(/^(["'])(.*)\1$/, "$2");
          if (!process.env[key]) {
            process.env[key] = value;
          }
        }
      }
    }
  } catch {
    // .env not found, rely on shell environment
  }
}

/**
 * Return process.env for SDK sessions: without CLAUDECODE (avoids nested
 * session detection) and with the account's claude.ai connectors (Gmail,
 * Drive, Calendar, ...) turned off. settingSources: [] does not stop the CLI
 * from loading them (~105 tools), they are never needed here, and these
 * sessions run under bypassPermissions.
 */
export function cleanEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.CLAUDECODE;
  env.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
  return env;
}

/**
 * Reasoning settings shared by every SDK call. Effort is explicit rather than
 * the per-model default: Opus 5.5 defaults to "medium" where Opus 5 defaulted
 * to "high", so leaving it unset would silently think less than before.
 */
export const REASONING = { thinking: { type: "adaptive" as const }, effort: "high" as const };

/** Get the configured model (ELS_MODEL, then S0NDER_MODEL, else default). */
export function getModel(): string {
  return process.env.ELS_MODEL || process.env.S0NDER_MODEL || "claude-opus-5-6";
}
