// Types for the host packages the extension imports. OMP serves them to
// extensions at runtime, so they are not dependencies; this declares only what
// the extension uses.
declare module "@oh-my-pi/pi-ai" {
  export const AssistantMessageEventStream: unknown;
  export const streamSimple: unknown;
}

declare module "@oh-my-pi/pi-tui" {
  export function signal<T>(value: T): { (): T; set(value: T): void };
}
declare module "@oh-my-pi/pi-tui/jsx-runtime" {
  export const jsx: unknown;
  export const jsxs: unknown;
  export namespace JSX {
    type Element = unknown;
    interface IntrinsicElements {
      col: Record<string, unknown>;
      text: Record<string, unknown>;
    }
  }
}
declare module "@oh-my-pi/pi-coding-agent/config/model-roles" {
  export function getKnownRoleIds(settings: unknown): string[];
  export function getRoleInfo(role: string, settings: unknown): { name: string; section?: string; hidden?: boolean };
}
declare module "@oh-my-pi/pi-coding-agent/config/registry" {
  export function lookup(id: string): { get(settings: unknown): unknown } | undefined;
}
declare module "@oh-my-pi/pi-coding-agent/task/discovery" {
  export function discoverAgents(cwd: string): Promise<{ agents: { name: string; model?: string[] }[] }>;
}
declare module "@oh-my-pi/pi-coding-agent/utils/fuzzy" {
  export function fuzzyFilter<T>(items: T[], query: string, getText: (item: T) => string): T[];
}
