import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Candidate } from "./candidates.js";
import type { TelemetryPayloadMode } from "./config.js";
import { isValidSpanContext, type SpanAttributes, type ScoredSkill } from "./judge.js";

export interface LangfuseTarget {
  baseUrl: string;
  authHeader: string;
}

export interface LangfuseScoreInput {
  /** A stable id for the score; the caller sends each id once, because Langfuse replaces a score only when id, name and day all match. */
  id?: string;
  traceId: string;
  observationId?: string;
  name: "hint_followed" | "missed_hint";
  value: number;
  comment?: string;
}

function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const rawLine of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const stripped = line.startsWith("export ") ? line.slice(7).trimStart() : line;
    const eq = stripped.indexOf("=");
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    let value = stripped.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

/**
 * OMP intentionally isolates OTEL_* variables loaded from ~/.omp/agent/.env,
 * ~/.omp/.env, and ~/.env out of process.env. Merge process.env on top of those
 * files (process.env wins, then agentDir/.env, then ~/.omp/.env, then ~/.env).
 */
export function loadOtelEnv(
  agentDir?: string,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = os.homedir(),
): Record<string, string | undefined> {
  const files = [
    path.join(homeDir, ".env"),
    path.join(homeDir, ".omp", ".env"),
    ...(agentDir ? [path.join(agentDir, ".env")] : []),
  ];
  const merged: Record<string, string | undefined> = Object.create(null);
  for (const file of files) {
    try {
      const parsed = parseDotenv(fs.readFileSync(file, "utf8"));
      for (const [k, v] of Object.entries(parsed)) merged[k] = v;
    } catch { /* Missing or unreadable dotenv file is ignored. */ }
  }
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined) merged[k] = v;
  }
  return merged;
}

function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = Object.create(null);
  if (!raw) return headers;
  for (const part of raw.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    let value = part.slice(eq + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch { /* Use raw value when not percent-encoded. */ }
    if (key && value) headers[key] = value;
  }
  return headers;
}

export function resolveLangfuseTarget(env: Readonly<Record<string, string | undefined>> = process.env): LangfuseTarget | undefined {
  const otlpEndpoint = (env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? env.OTEL_EXPORTER_OTLP_ENDPOINT)?.trim();
  const explicitBase = (env.LANGFUSE_BASE_URL ?? env.LANGFUSE_HOST)?.trim();
  let baseUrl: string | undefined;
  if (otlpEndpoint) {
    const marker = "/api/public/otel";
    const idx = otlpEndpoint.toLowerCase().indexOf(marker);
    if (idx > 0) baseUrl = otlpEndpoint.slice(0, idx).replace(/\/+$/, "");
  }
  if (!baseUrl && explicitBase) baseUrl = explicitBase.replace(/\/+$/, "");
  if (!baseUrl) return undefined;

  const headers = parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_TRACES_HEADERS ?? env.OTEL_EXPORTER_OTLP_HEADERS);
  let authHeader = headers.authorization;
  if (!authHeader && env.LANGFUSE_PUBLIC_KEY && env.LANGFUSE_SECRET_KEY) {
    const token = Buffer.from(`${env.LANGFUSE_PUBLIC_KEY}:${env.LANGFUSE_SECRET_KEY}`).toString("base64");
    authHeader = `Basic ${token}`;
  }
  if (!authHeader) return undefined;
  return { baseUrl, authHeader };
}

export function shouldCapturePayload(mode: TelemetryPayloadMode, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  if (mode === "full") return true;
  if (mode === "none") return false;
  const flag = env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT?.trim().toLowerCase();
  return flag === "full" || flag === "true" || flag === "1";
}

export interface LangfuseSpanInput {
  host?: string | undefined;
  /** OMP's session id; sent as the Langfuse session only when it is US-ASCII and under 200 characters. */
  sessionId?: string | undefined;
  agentKind: string;
  agentName: string;
  parentId?: string | undefined;
  cwd: string;
  threshold: number;
  contextChars: number;
  requestText: string;
  contextText?: string | undefined;
  shortlist: readonly Candidate[];
  ranked: readonly ScoredSkill[];
  picked: readonly ScoredSkill[];
  noneP: number;
  confidence: number;
  capturePayload: boolean;
}

export function buildLangfuseAttributes(input: LangfuseSpanInput): SpanAttributes {
  const host = input.host ?? os.hostname();
  const agentTag = input.agentKind === "main" ? "agent:main" : "agent:sub";
  const hintedTag = input.picked.length > 0 ? "hinted" : "no-hint";
  const top = input.ranked[0];
  const project = path.basename(input.cwd) || input.cwd;
  const attrs: SpanAttributes = {
    "langfuse.trace.tags": ["skill-hints", agentTag, hintedTag, `host:${host}`],
    "langfuse.observation.metadata.host": host,
    "langfuse.observation.metadata.agentKind": input.agentKind,
    "langfuse.observation.metadata.agentName": input.agentName,
    "langfuse.observation.metadata.cwd": project,
    "langfuse.observation.metadata.threshold": input.threshold,
    "langfuse.observation.metadata.contextChars": input.contextChars,
    "langfuse.observation.metadata.hintedCount": input.picked.length,
    "langfuse.observation.metadata.noneP": Math.round(input.noneP * 1000) / 1000,
    "langfuse.observation.metadata.confidence": Math.round(input.confidence * 1000) / 1000,
  };
  // The folder name only, so the same project groups together across machines and no path leaves the machine.
  attrs["langfuse.trace.metadata.project"] = project;
  if (input.sessionId !== undefined && /^[ -~]{1,199}$/.test(input.sessionId)) attrs["langfuse.session.id"] = input.sessionId;
  if (input.parentId !== undefined) attrs["langfuse.observation.metadata.parentId"] = input.parentId;
  if (top) {
    attrs["langfuse.observation.metadata.topSkill"] = top.skill.name;
    attrs["langfuse.observation.metadata.topScore"] = Math.round(top.p * 1000) / 1000;
  }
  if (input.capturePayload) {
    attrs["langfuse.observation.input"] = JSON.stringify({
      request: input.requestText,
      ...(input.contextText === undefined ? {} : { context: input.contextText }),
      candidates: input.shortlist.map(({ name, description }) => ({ name, description })),
    });
    attrs["langfuse.observation.output"] = JSON.stringify({
      hinted: input.picked.map(({ skill, p }) => ({ name: skill.name, p: Math.round(p * 1000) / 1000 })),
      noneP: Math.round(input.noneP * 1000) / 1000,
      confidence: Math.round(input.confidence * 1000) / 1000,
      ranked: input.ranked.slice(0, 10).map(({ skill, p }) => ({ name: skill.name, p: Math.round(p * 1000) / 1000 })),
    });
  }
  return attrs;
}

export async function postLangfuseScore(
  score: LangfuseScoreInput,
  target: LangfuseTarget | undefined = resolveLangfuseTarget(),
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!target) return false;
  if (!isValidSpanContext({ traceId: score.traceId, spanId: score.observationId ?? "1" })) return false;
  try {
    const response = await fetchImpl(`${target.baseUrl}/api/public/scores`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: target.authHeader,
      },
      body: JSON.stringify({
        ...(score.id ? { id: score.id } : {}),
        traceId: score.traceId,
        ...(score.observationId ? { observationId: score.observationId } : {}),
        name: score.name,
        value: score.value,
        dataType: "NUMERIC",
        ...(score.comment ? { comment: score.comment } : {}),
      }),
      signal: AbortSignal.timeout(2000),
    });
    return response.ok;
  } catch {
    return false;
  }
}
