import { z } from "zod";
import { capacityScopes } from "./budget";
import { writingReportSchema } from "./scorer";
import { editorDiagnosticsSchema } from "./editor-diagnostics";

export const MAX_DRAFT_CHARS = 20_000;
export const MAX_REQUEST_BYTES = 128 * 1024;
export const hostedProviderDisclosure = "Cloudflare Workers AI handles hosted editing first. If it cannot return a usable edit, the service may send the draft and editing inputs through OpenRouter to a free model provider that may keep the draft and the edit or use them to train models.";

// The MCP tool, REST validator and OpenAPI document share these schemas.
const deslopInputObject = z.object({
  text: z.string().min(1).max(MAX_DRAFT_CHARS)
    .describe("The complete draft supplied as data for editing."),
  genre: z.enum(["general", "social", "email", "research", "professional"])
    .default("general")
    .describe("Publication context: social for LinkedIn or X; research and professional retain formal register."),
  audience: z.string().trim().max(200).optional()
    .describe("Optional intended reader or destination when that context is not clear from the draft."),
  operation: z.literal("clean_text").optional()
    .describe("Optional local character cleanup only. Does not call an editing model or verify statistical watermark removal."),
});

// Trimming is an editing convention, not safe preprocessing for character
// cleanup: indentation and boundary characters can carry structure or meaning.
export const deslopInputSchema = z.preprocess((value) => {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const input = value as Record<string, unknown>;
    if (input.operation !== "clean_text" && typeof input.text === "string") {
      return { ...input, text: input.text.trim() };
    }
  }
  return value;
}, deslopInputObject);

export const deslopOutputSchema = z.object({
  text: z.string(),
  status: z.enum([
    "rewritten", "rewritten_with_warnings", "already_clear",
    "unchanged_no_better_version", "unchanged_verification_failed", "unchanged_service_unavailable",
  ]),
  before: writingReportSchema,
  after: writingReportSchema,
  scoreChange: z.number().min(-100).max(100),
  factsPreserved: z.boolean(),
  passedFinalChecks: z.boolean(),
  independentModelChecks: z.number().int().nonnegative(),
  modelRequests: z.number().int().min(0).max(2),
  rolesCompleted: z.number().int().nonnegative(),
  finishingRounds: z.number().int().nonnegative(),
  scorerVersion: z.string(),
  durationMs: z.number().int().nonnegative(),
  note: z.string(),
  editorDiagnostics: editorDiagnosticsSchema.optional(),
});

export const problemSchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string(),
  code: z.string(),
  requestId: z.string().uuid(),
  capacityScope: z.enum(capacityScopes).optional(),
});

function jsonSchema(schema: z.ZodType, io: "input" | "output" = "output") {
  const { $schema: _dialect, ...value } = z.toJSONSchema(schema, { target: "draft-2020-12", io });
  return value;
}

export function openApiDocument(version: string) {
  const problem = { "application/problem+json": { schema: { $ref: "#/components/schemas/Problem" } } };
  const limits = { description: "The most model calls one client network can use per minute and per UTC day. One edit can use two; already-clear text and clean_text use none. Shared capacity can run out sooner.", schema: { type: "string" } };
  const health = { "application/json": { schema: { $ref: "#/components/schemas/Health" } } };
  const requestId = { description: "A new opaque ID for this HTTP request, not a user identifier.", schema: { type: "string", format: "uuid" } };
  return {
    openapi: "3.1.2",
    info: {
      title: "Zero Slop API",
      version,
      description: `Edit one draft through the same hosted pipeline as the Zero Slop MCP tool. ${hostedProviderDisclosure} Zero Slop processes drafts and rewrites in memory without storing them. Source checks are heuristic. Review the result before publishing.`,
      termsOfService: "https://zero-slop.ai/terms/",
      contact: { name: "Zero Slop", url: "https://github.com/manavmishra/ZeroSlop/issues" },
    },
    externalDocs: { description: "Privacy policy", url: "https://zero-slop.ai/privacy/" },
    servers: [{ url: "https://mcp.zero-slop.ai" }],
    tags: [{ name: "Writing", description: "One draft, the same checked result as MCP." }, { name: "Service", description: "Service status." }],
    paths: {
      "/v1/deslop": {
        post: {
          operationId: "deslop",
          tags: ["Writing"],
          summary: "Edit a draft",
          description: "Send UTF-8 JSON, at most 128 KiB. Text is limited to 20,000 Unicode code points after trimming for editing; clean_text preserves raw text and counts its full length. Unknown JSON properties are ignored. HTTP 200 means the pipeline returned a result, not that a rewrite passed its checks: inspect status, factsPreserved and passedFinalChecks. Already-clear text needs no model call. There are no automatic retries or stored idempotency results. Allow 75 seconds on the client; client cancellation does not guarantee upstream work has stopped. Access is free, without an API key, subject to shared capacity and a daily editing allowance across MCP, REST, CLI and the demo. Short-lived keyed daily client hashes coordinate abuse limits and are purged after the UTC day. This is best-effort capacity, not a reserved quota or SLA. Call from your application server; browser access is enabled only for https://zero-slop.ai and https://www.zero-slop.ai.",
          security: [],
          requestBody: {
            required: true,
            content: { "application/json": {
              schema: { $ref: "#/components/schemas/DeslopInput" },
              example: { text: "It is important to note that Maya owns the pricing review. The team will decide on Friday.", genre: "professional" },
            } },
          },
          responses: {
            "200": { description: "A checked pipeline outcome. Inspect status before using text.", headers: { "X-Request-Id": requestId, "RateLimit-Policy": limits }, content: { "application/json": { schema: { $ref: "#/components/schemas/DeslopResult" } } } },
            "400": { description: "Invalid UTF-8, JSON, declared length, or draft fields. Error details never echo the draft.", content: problem },
            "403": { description: "The browser origin or requested preflight is not allowed.", content: problem },
            "405": { description: "Only POST is supported.", content: problem },
            "408": { description: "The request body did not arrive within 10 seconds.", content: problem },
            "413": { description: "The request body exceeds 128 KiB.", content: problem },
            "415": { description: "Send uncompressed application/json.", content: problem },
            "429": { description: "Shared capacity or the free editing allowance is exhausted (capacity_limit or usage_limit). Wait before choosing to retry.", headers: { "RateLimit-Policy": limits, "Retry-After": { schema: { type: "integer", minimum: 1 }, description: "Minimum delay in seconds before retrying." } }, content: problem },
            "503": { description: "No safely scored result is available, or the editing allowance cannot be checked (budget_unavailable). No model call starts when the budget check fails.", content: problem },
          },
        },
      },
      "/health": {
        get: {
          operationId: "health",
          tags: ["Service"],
          summary: "Check the service",
          description: "Reports whether the gateway and its scorer run the same release and editing is configured. It sends no draft, calls no model and uses no allowance. It does not predict whether an edit will find free capacity.",
          security: [],
          responses: {
            "200": { description: "The service is ready.", content: health },
            "503": { description: "The scorer is unreachable, its release differs, or editing is not configured.", content: health },
          },
        },
      },
    },
    components: { schemas: {
      DeslopInput: jsonSchema(deslopInputSchema, "input"),
      DeslopResult: jsonSchema(deslopOutputSchema),
      Problem: jsonSchema(problemSchema),
      Health: {
        type: "object",
        required: ["ok", "service"],
        properties: {
          ok: { type: "boolean" },
          service: { type: "string" },
          version: { type: "string", description: "The release the gateway runs." },
          scorer: { type: "object", properties: { ok: { type: "boolean" }, scorerVersion: { type: "string" } } },
          editorConfigured: { type: "boolean" },
        },
      },
    } },
  };
}
