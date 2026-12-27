const MODEL_PARAMETER_KEYS = new Set([
  'temperature',
  'top_p',
  'topP',
  'top_k',
  'topK',
  'max_tokens',
  'maxTokens',
  'max_output_tokens',
  'maxOutputTokens',
  'max_completion_tokens',
  'reasoning_effort',
  'reasoningEffort',
  'effort',
  'budget_tokens',
  'thinking_budget',
  'thinkingBudget',
  'thinkingLevel',
  'includeThoughts',
  'cache_ttl',
  'service_tier',
  'tool_choice',
  'frequency_penalty',
  'presence_penalty',
]);

export function modelParameters(
  payload: unknown,
  thinkingLevel?: string,
): Record<string, string | number | boolean> {
  const parameters: Record<string, string | number | boolean> = thinkingLevel
    ? { thinkingLevel }
    : {};
  function visit(value: unknown, depth: number): void {
    if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 2) return;
    for (const [key, item] of Object.entries(value)) {
      if (
        MODEL_PARAMETER_KEYS.has(key) &&
        ((typeof item === 'number' && Number.isFinite(item)) ||
          typeof item === 'boolean' ||
          (typeof item === 'string' && item.length <= 200))
      ) {
        parameters[key] = item;
      } else if (
        [
          'config',
          'generationConfig',
          'thinkingConfig',
          'reasoning',
          'thinking',
          'samplingParams',
        ].includes(key)
      ) {
        visit(item, depth + 1);
      }
    }
  }
  visit(payload, 0);
  return parameters;
}
