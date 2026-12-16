/** Every OpenTelemetry attribute name Butler emits, in one place. The GenAI
 *  semantic conventions are still at "Development" stability (checked
 *  2026-12-15: they moved to their own repo and renamed attributes in v0.1.0),
 *  so a rename is a one-file change here. Butler-only facts live under
 *  `butler.*`. */

export const OTEL = {
  // resource
  SERVICE_NAME: 'service.name',
  // GenAI conventions
  GEN_AI_OPERATION_NAME: 'gen_ai.operation.name',
  GEN_AI_PROVIDER_NAME: 'gen_ai.provider.name',
  GEN_AI_REQUEST_MODEL: 'gen_ai.request.model',
  GEN_AI_RESPONSE_MODEL: 'gen_ai.response.model',
  GEN_AI_USAGE_INPUT_TOKENS: 'gen_ai.usage.input_tokens',
  GEN_AI_USAGE_OUTPUT_TOKENS: 'gen_ai.usage.output_tokens',
  GEN_AI_TOOL_NAME: 'gen_ai.tool.name',
  GEN_AI_TOOL_CALL_ID: 'gen_ai.tool.call.id',
  GEN_AI_AGENT_ID: 'gen_ai.agent.id',
  SESSION_ID: 'session.id',
  // Butler
  BUTLER_PROJECT_ID: 'butler.project.id',
  BUTLER_RUN_ID: 'butler.run.id',
  BUTLER_STATUS: 'butler.status',
  BUTLER_ERROR_CODE: 'butler.error.code',
  BUTLER_COST_USD: 'butler.cost.usd',
  BUTLER_COST_PRICED: 'butler.cost.priced',
  BUTLER_USAGE_UNCACHED_INPUT_TOKENS: 'butler.usage.uncached_input_tokens',
  BUTLER_USAGE_CACHE_READ_TOKENS: 'butler.usage.cache_read_tokens',
  BUTLER_USAGE_CACHE_WRITE_TOKENS: 'butler.usage.cache_write_tokens',
  BUTLER_MODEL_ID: 'butler.model.id',
  BUTLER_PROVIDER_ID: 'butler.provider.id',
  BUTLER_ATTEMPTS: 'butler.attempts',
  BUTLER_HOP: 'butler.hop',
  BUTLER_HOOK_DECISIONS: 'butler.hook.decisions',
  BUTLER_TOOL_ARG_BYTES: 'butler.tool.arg_bytes',
  BUTLER_TOOL_RESULT_BYTES: 'butler.tool.result_bytes',
  BUTLER_WORKFLOW_ID: 'butler.workflow.id',
  BUTLER_STOP_REASON: 'butler.stop_reason',
  BUTLER_HOPS: 'butler.hops',
} as const;

/** `gen_ai.operation.name` values */
export const OPERATION = { CHAT: 'chat', EXECUTE_TOOL: 'execute_tool', INVOKE_AGENT: 'invoke_agent' } as const;
