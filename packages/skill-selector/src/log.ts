import * as fs from "node:fs";
import * as path from "node:path";

export function createLog(agentDir: string): (sessionId: string, event: string, fields: Record<string, unknown>) => void {
  const dir = path.join(agentDir, "skill-selector");
  const logPath = path.join(dir, "selector.log");
  try {
    fs.mkdirSync(dir, { recursive: true });
    if ((fs.statSync(logPath, { throwIfNoEntry: false })?.size ?? 0) > 1024 * 1024) {
      fs.renameSync(logPath, `${logPath}.1`);
    }
  } catch { /* Logging must not break extension loading. */ }

  return (sessionId, event, fields) => {
    try {
      fs.appendFileSync(logPath, `${JSON.stringify({ t: new Date().toISOString(), session: sessionId, event, ...fields })}\n`);
    } catch { /* Logging must not break a hook. */ }
  };
}
