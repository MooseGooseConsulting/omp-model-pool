export interface Skill {
  name: string;
  description: string;
  filePath: string;
  hide?: boolean;
}

interface CompactionEntry {
  type: "compaction";
  id: string;
  firstKeptEntryId: string;
}

export type SessionEntry = CompactionEntry
  | { type: "custom_message"; id: string; customType: string; details?: unknown }
  | { type: "message"; id: string; message: SessionMessage }
  | { type: string; id: string };

type TextBlock = { type: "text"; text: string };
type ToolCallBlock = { type: "toolCall"; id: string; name: string; arguments: unknown; intent?: string };

type SessionMessage =
  | { role: "user"; content: string | readonly (TextBlock | { type: string })[] }
  | { role: "assistant"; content: readonly (TextBlock | ToolCallBlock | { type: string })[] }
  | { role: "toolResult"; toolCallId: string; toolName: string; isError?: boolean }
  | { role: string };

export interface ExtensionContext {
  agent: { kind: string; name: string; id: string; parentId?: string };
  cwd: string;
  sessionManager: { getSessionId(): string; getBranch(): readonly SessionEntry[] };
  modelRegistry: unknown;
  model?: unknown;
  ui?: { notify(message: string, level: "info" | "warning" | "error"): void };
  isIdle(): boolean;
}

export interface CustomMessage {
  customType: "skill-hint" | "skill-compaction-note";
  display: true;
  attribution: "agent";
  content: string;
  details: { skills: { name: string; ref: string; p?: number; state?: "read" | "suggested" }[] };
}

export interface ExtensionAPI {
  pi: {
    settings: unknown;
    getActiveSkills(): readonly Skill[];
    loadSkillsFromDir(options: { dir: string; source: string }): Promise<{ skills: readonly Skill[] }>;
    getAgentDir(): string;
  };
  setLabel(label: string): void;
  sendMessage(message: CustomMessage, options: { deliverAs: "nextTurn" | "aside" }): void;
  on(event: "session_start", handler: (event: unknown, ctx: ExtensionContext) => Promise<void>): void;
  on(event: "before_agent_start", handler: (event: { reason: string; prompt: string }, ctx: ExtensionContext) => Promise<{ message: CustomMessage } | undefined>): void;
  on(event: "session_compact", handler: (event: { compactionEntry: CompactionEntry }, ctx: ExtensionContext) => Promise<void>): void;
  on(event: "tool_call", handler: (event: { toolName: string; input: Record<string, unknown> }, ctx: ExtensionContext) => Promise<{ input: Record<string, unknown> } | undefined>): void;
  on(event: "tool_result", handler: (event: { toolName: string; isError?: boolean; input: unknown }, ctx: ExtensionContext) => Promise<void>): void;
}

export interface Question {
  type: "noul";
  instructions: string;
  criteria: { true: string; false: string };
}

export interface JudgeRequest {
  state: { request: string; skills: Record<string, string>; context?: string };
  questions: Record<string, Question>;
}

export type JudgeAnswers = Record<string, { type: "noul"; noul: number } | undefined>;

export interface JudgeResult {
  provider: string;
  model: string;
  answers: JudgeAnswers;
}

type JudgeOptions = { signal: AbortSignal };

export interface JudgmentModule {
  journalJudgmentUsage(manager: ExtensionContext["sessionManager"]): ((usage: unknown) => void) | undefined;
  resolveJudge(deps: {
    settings: ExtensionAPI["pi"]["settings"];
    registry: ExtensionContext["modelRegistry"];
    sessionModel: ExtensionContext["model"];
    sessionId: string;
    purpose: string;
    leadModel?: string;
    onUsage: ReturnType<JudgmentModule["journalJudgmentUsage"]>;
    telemetry?: {
      agent?: { id: string; name: string };
      onChatUsage?: (event: { span: { setAttribute(key: string, value: string | number | string[]): unknown } }) => Promise<void>;
    };
  }): {
    withCandidate(
      run: (candidate: { judge(request: JudgeRequest, options: JudgeOptions): Promise<JudgeResult> }, kind: string) => Promise<JudgeResult>,
      options: JudgeOptions,
    ): Promise<JudgeResult>;
  };
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}
