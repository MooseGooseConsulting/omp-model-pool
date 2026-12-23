import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import * as path from "node:path";

const LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOG_MAX_PENDING = 16;

/** Log directories already created this process, mapped to bytes written (seeded from disk). */
const ensuredLogDirs = new Map<string, number>();
/**
 * Per-directory append chains: concurrent fire-and-forget appends must not
 * race on the tracked byte count or rotation, so each append runs only after
 * the previous one for the same directory settles. The chain is bounded: past
 * LOG_MAX_PENDING queued appends for a directory, new entries are dropped
 * (logging is best-effort) so a stalled filesystem write cannot retain an
 * unbounded number of pending line closures for the process lifetime.
 */
const logChains = new Map<string, Promise<void>>();
const logPending = new Map<string, number>();

/** Appends one decision to `<agentDir>/search-guard/decisions.jsonl`. Never throws and never blocks the tool call. */
export function appendDecision(agentDir: string, entry: Record<string, unknown>): Promise<void> {
  const line = `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`;
  const logDir = path.join(agentDir, "search-guard");
  const logFile = path.join(logDir, "decisions.jsonl");
  const pending = logPending.get(logDir) ?? 0;
  if (pending >= LOG_MAX_PENDING) return Promise.resolve();
  logPending.set(logDir, pending + 1);
  const previous = logChains.get(logDir) ?? Promise.resolve();
  const current = previous.then(async () => {
    try {
      if (!ensuredLogDirs.has(logDir)) {
        await mkdir(logDir, { recursive: true });
        let size = 0;
        try {
          size = (await stat(logFile)).size;
        } catch {
          size = 0;
        }
        ensuredLogDirs.set(logDir, size);
      }
      let written = ensuredLogDirs.get(logDir) ?? 0;
      if (written >= LOG_MAX_BYTES) {
        try {
          await rename(logFile, `${logFile}.1`);
        } catch (error) {
          // An externally removed log can be recreated by the append below.
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        written = 0;
        ensuredLogDirs.set(logDir, written);
      }
      await appendFile(logFile, line, "utf8");
      ensuredLogDirs.set(logDir, written + Buffer.byteLength(line, "utf8"));
    } catch {
      // Logging failures must never break tool execution.
      ensuredLogDirs.delete(logDir);
    } finally {
      const remaining = (logPending.get(logDir) ?? 1) - 1;
      if (remaining > 0) logPending.set(logDir, remaining);
      else logPending.delete(logDir);
    }
  });
  logChains.set(logDir, current);
  void current.then(() => {
    if (logChains.get(logDir) === current) logChains.delete(logDir);
  });
  return current;
}

/**
 * Resolves once every decision queued for `agentDir` has been written or dropped.
 * `appendDecision` is fire-and-forget on the tool-call path; a caller that is about to remove the directory
 * (a test, a host shutting down) waits here first, or a write lands in a directory that is being deleted.
 */
export async function settleDecisionLog(agentDir: string): Promise<void> {
  const logDir = path.join(agentDir, "search-guard");
  while (logChains.has(logDir)) await logChains.get(logDir);
}
