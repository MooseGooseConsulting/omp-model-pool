import * as fs from "node:fs";
import * as path from "node:path";

const MAX_BYTES = 1024 * 1024;

export function createLog(agentDir: string): (sessionId: string, event: string, fields: Record<string, unknown>) => void {
  const dir = path.join(agentDir, "skill-selector");
  const logPath = path.join(dir, "selector.log");
  let size = 0;
  try {
    fs.mkdirSync(dir, { recursive: true });
    size = fs.statSync(logPath, { throwIfNoEntry: false })?.size ?? 0;
  } catch { /* Logging must not break extension loading. */ }

  return (sessionId, event, fields) => {
    try {
      const line = `${JSON.stringify({ t: new Date().toISOString(), session: sessionId, event, ...fields })}\n`;
      // Other OMP processes append to the same file, so the tracked size is a lower bound; that only delays rotation.
      if (size + line.length > MAX_BYTES) {
        fs.renameSync(logPath, `${logPath}.1`);
        size = 0;
      }
      fs.appendFileSync(logPath, line);
      size += line.length;
    } catch { /* Logging must not break a hook. */ }
  };
}
