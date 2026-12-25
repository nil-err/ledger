import type { LedgerScope, Principal } from "../auth/pat";
import type { ClockPort } from "../platform/clock";
import type { FileObjectStore } from "../platform/object-store";
import type { LedgerDb } from "../platform/sqlite";

export interface McpToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface McpToolDescriptor {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: McpToolAnnotations;
}

export interface McpToolContext {
  readonly db: LedgerDb;
  readonly objects?: FileObjectStore | undefined;
  readonly clock: ClockPort;
  readonly principal: Principal;
  readonly publicOrigin: string;
  assertCredential(): void;
}

export interface McpToolDefinition<TOutput extends Record<string, unknown> = Record<string, unknown>> {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly requiredScope: LedgerScope | ((args: Record<string, unknown>) => LedgerScope);
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: McpToolAnnotations;
  execute(args: Record<string, unknown>, ctx: McpToolContext): Promise<TOutput> | TOutput;
}

export class McpToolRegistry {
  private readonly tools = new Map<string, McpToolDefinition>();

  register<TOutput extends Record<string, unknown>>(tool: McpToolDefinition<TOutput>): this {
    if (this.tools.has(tool.name)) {
      throw new Error(`Duplicate MCP tool registration: "${tool.name}"`);
    }
    this.tools.set(tool.name, tool as unknown as McpToolDefinition);
    return this;
  }

  get(name: string): McpToolDefinition | undefined {
    return this.tools.get(name);
  }

  listDescriptors(): McpToolDescriptor[] {
    return Array.from(this.tools.values(), (tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
    }));
  }
}
