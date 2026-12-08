import { AuthError } from "../../auth/identity";
import { listActiveSpacesForUser, setDefaultSpaceForUser } from "../../auth/spaces";
import type { McpToolDefinition, McpToolRegistry } from "../types";

function assertNoExtraKeys(args: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(args)) {
    if (!allowedSet.has(key)) {
      throw new AuthError(400, "invalid_arguments");
    }
  }
}

export const listSpacesTool: McpToolDefinition = {
  name: "list_spaces",
  title: "List Spaces",
  description:
    "List every active Space where the authenticated User currently holds an active Membership, including Space Role, Base Currency, timezone, and whether it is the default Space.",
  requiredScope: "ledger:read",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  async execute(args, ctx) {
    assertNoExtraKeys(args, []);
    const { defaultSpaceId, spaces } = await listActiveSpacesForUser(ctx.db, ctx.principal.userId);
    return {
      default_space_id: defaultSpaceId,
      spaces,
    };
  },
};

export const setDefaultSpaceTool: McpToolDefinition = {
  name: "set_default_space",
  title: "Set Default Space",
  description:
    "Switch the authenticated User's default Space after verifying in real time that the target Space is active and the User holds an active Membership.",
  requiredScope: "ledger:write",
  inputSchema: {
    type: "object",
    properties: {
      space_id: {
        type: "string",
        minLength: 1,
        description: "Identifier of the active Space to set as the User's default Space.",
      },
    },
    required: ["space_id"],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  async execute(args, ctx) {
    assertNoExtraKeys(args, ["space_id"]);
    const rawSpaceId = args.space_id;
    if (typeof rawSpaceId !== "string" || !rawSpaceId.trim() || rawSpaceId.length > 128) {
      throw new AuthError(400, "invalid_space_id");
    }
    const space = await setDefaultSpaceForUser(
      ctx.db,
      ctx.clock,
      ctx.principal.userId,
      rawSpaceId.trim(),
      ctx.credentialGuard(),
    );
    return {
      default_space_id: space.space_id,
      space,
    };
  },
};

export function registerSpaceTools(registry: McpToolRegistry): void {
  registry.register(listSpacesTool);
  registry.register(setDefaultSpaceTool);
}
