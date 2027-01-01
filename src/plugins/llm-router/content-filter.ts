export type FilterStage = 'input' | 'output' | 'unknown';

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}

function token(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

const inputCodes = new Set(['input_content_filter', 'prompt_content_filter', 'input_content_violation',
  'input_data_inspection_failed', 'inputdatainspectionfailed', 'datainspectionfailed.input', 'responsibleaipolicyviolation', 'prompt_blocked']);
const outputCodes = new Set(['output_content_filter', 'output_content_violation', 'output_data_inspection_failed',
  'outputdatainspectionfailed', 'datainspectionfailed.output', 'response_blocked']);
const filterCodes = new Set(['content_filter', 'content_filtered', 'content_filter_error', 'content_policy_violation',
  'safety', 'safety_violation', 'safety_filter', 'moderation_blocked', 'prohibited_content', 'refusal',
  'datainspectionfailed', 'inappropriate_content']);
const blockedReasons = new Set(['safety', 'recitation', 'blocklist', 'prohibited_content', 'spii', 'image_safety',
  'image_prohibited_content', 'image_recitation', 'content_filter', 'refusal']);

function filtered(value: unknown): boolean {
  return Object.values(fields(value)).some(item => fields(item).filtered === true);
}

function blockedRating(value: unknown): boolean {
  return Array.isArray(value) && value.some(item => fields(item).blocked === true);
}

/** Only inspect protocol metadata. Never scan free-form text, tool arguments, or error messages. */
export function contentFilterStage(payload: unknown): FilterStage | undefined {
  const root = fields(payload);
  const feedback = fields(root.promptFeedback);
  const block = token(feedback.blockReason);
  if ((block && block !== 'block_reason_unspecified') || blockedRating(feedback.safetyRatings)) return 'input';
  if (Array.isArray(root.prompt_filter_results) && root.prompt_filter_results.some(item =>
    filtered(fields(item).content_filter_results))) return 'input';

  const error = fields(root.error);
  const metadata = fields(error.metadata);
  if (metadata.flagged_input === true || token(metadata.flagged_input)) return 'input';
  if (metadata.flagged_output === true || token(metadata.flagged_output)) return 'output';
  const inner = fields(error.innererror ?? error.inner_error);
  const details = Array.isArray(error.details) ? error.details.map(fields) : [];
  const markers = [root, error, inner, ...details].flatMap(item =>
    [item.code, item.type, item.reason, item.status].map(token));
  if (typeof root.error === 'string') markers.push(token(root.error));
  if (markers.some(code => inputCodes.has(code))) return 'input';
  if (markers.some(code => outputCodes.has(code))) return 'output';

  const choices = Array.isArray(root.choices) ? root.choices.map(fields) : [];
  const candidates = Array.isArray(root.candidates) ? root.candidates.map(fields) : [];
  const delta = fields(root.delta);
  const message = fields(root.message);
  if ([root.stop_reason, root.finish_reason, root.done_reason, delta.stop_reason, message.stop_reason,
    ...choices.map(item => item.finish_reason), ...candidates.map(item => item.finishReason)]
    .some(reason => blockedReasons.has(token(reason)))) return 'output';
  if (choices.some(choice => filtered(choice.content_filter_results))
    || candidates.some(item => blockedRating(item.safetyRatings))) return 'output';
  const messages = [root, message, delta, fields(root.content_block),
    ...choices.flatMap(item => [fields(item.message), fields(item.delta)])];
  if (messages.some(item => token(item.refusal) || item.type === 'refusal' || item.type === 'refusal_delta'
    || (Array.isArray(item.content) && item.content.some(part => fields(part).type === 'refusal')))) return 'output';

  if (markers.some(code => filterCodes.has(code)) || filtered(inner.content_filter_result)) {
    const param = token(error.param ?? error.filter_stage ?? root.param ?? root.filter_stage);
    if (['input', 'prompt', 'messages'].includes(param)) return 'input';
    if (['output', 'completion', 'response'].includes(param)) return 'output';
    return 'unknown';
  }
  return undefined;
}

export function httpFilterStage(body: string): FilterStage | undefined {
  try { return contentFilterStage(JSON.parse(body)); } catch { return undefined; }
}

/** A blocked final chunk may itself carry a text, thought, or tool frame. Count it without emitting it. */
export function hasFilteredContent(payload: unknown): boolean {
  const root = fields(payload);
  const first = Array.isArray(root.choices) ? fields(root.choices[0]) : {};
  const message = fields(first.delta ?? first.message ?? root.message);
  if ((typeof message.content === 'string' && message.content) || message.thinking || message.reasoning || message.reasoning_content
    || (Array.isArray(message.tool_calls) && message.tool_calls.length)) return true;
  const candidate = Array.isArray(root.candidates) ? fields(root.candidates[0]) : {};
  const parts = fields(candidate.content).parts ?? root.content;
  return Array.isArray(parts) && parts.some(item => {
    const part = fields(item);
    return part.text || part.thinking || part.functionCall || part.type === 'tool_use';
  });
}

/** Preserve a known Gemini reason, never provider text or a user-supplied value. */
export function filterReason(payload: unknown): string {
  const root = fields(payload);
  const first = Array.isArray(root.candidates) ? fields(root.candidates[0]) : {};
  const reason = token(fields(root.promptFeedback).blockReason ?? first.finishReason);
  return blockedReasons.has(reason) ? `: ${reason.toUpperCase()}` : '';
}
