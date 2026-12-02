import type { JudgeAnswer, JudgeQuestion, JudgeRequest } from '../../contracts.ts';

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

export function buildJudgePrompt(req: JudgeRequest): { systemPrompt: string; userPrompt: string } {
  const specs: Record<string, unknown> = {};
  for (const [key, q] of Object.entries(req.questions)) {
    if (q.kind === 'choice') {
      specs[key] = {
        kind: 'choice',
        instruction: q.instruction,
        criteria: q.criteria,
        format: '{ "choice": "<one of criteria keys>", "confidence": 0..1, "probabilities": { "<key>": 0..1 } }',
      };
    } else if (q.kind === 'boolean') {
      specs[key] = {
        kind: 'boolean',
        instruction: q.instruction,
        format: '{ "probability": 0..1 }',
      };
    } else {
      specs[key] = {
        kind: 'score',
        instruction: q.instruction,
        scale: `1..${q.criteria.length} (from low to high)`,
        criteria: q.criteria.map((desc, idx) => `${idx + 1}: ${desc}`),
        format: `{ "score": 1..${q.criteria.length}, "confidence": 0..1 }`,
      };
    }
  }

  const systemPrompt = [
    'You are a strict structured judge. Evaluate every question against the provided state.',
    'Return ONLY a single valid JSON object whose keys exactly match the question keys.',
    'Do not include markdown explanations outside the JSON object.',
  ].join('\n');

  const userPrompt = JSON.stringify(
    {
      state: req.state,
      questions: specs,
    },
    null,
    2,
  );

  return { systemPrompt, userPrompt };
}

function extractJsonObject(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;

  try {
    const direct = JSON.parse(candidate);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // Fallback to outermost braces
  }

  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const sliced = candidate.slice(firstBrace, lastBrace + 1);
    const parsed = JSON.parse(sliced);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  }

  throw new Error(`Judge response did not contain a valid JSON object: ${rawText.slice(0, 160)}`);
}

function parseSingleAnswer(
  qKey: string,
  question: JudgeQuestion,
  rawVal: unknown,
): JudgeAnswer {
  if (question.kind === 'boolean') {
    if (typeof rawVal === 'boolean') {
      return { kind: 'boolean', probability: rawVal ? 0.95 : 0.05 };
    }
    if (typeof rawVal === 'number') {
      return { kind: 'boolean', probability: clamp(rawVal, 0, 1) };
    }
    if (rawVal && typeof rawVal === 'object') {
      const obj = rawVal as Record<string, unknown>;
      if (typeof obj.probability === 'number') {
        return { kind: 'boolean', probability: clamp(obj.probability, 0, 1) };
      }
      if (typeof obj.value === 'boolean') {
        return { kind: 'boolean', probability: obj.value ? 0.95 : 0.05 };
      }
    }
    throw new Error(`Invalid boolean judge answer for "${qKey}"`);
  }

  if (question.kind === 'choice') {
    const allowedKeys = Object.keys(question.criteria);
    const matchKey = (candidate: string): string | undefined => {
      if (allowedKeys.includes(candidate)) return candidate;
      const lower = candidate.trim().toLowerCase();
      return allowedKeys.find((k) => k.toLowerCase() === lower);
    };

    if (typeof rawVal === 'string') {
      const matched = matchKey(rawVal);
      if (matched) {
        return { kind: 'choice', choice: matched, confidence: 0.8 };
      }
    }

    if (rawVal && typeof rawVal === 'object') {
      const obj = rawVal as Record<string, unknown>;
      let probs: Record<string, number> | undefined;
      if (obj.probabilities && typeof obj.probabilities === 'object') {
        probs = {};
        for (const [k, v] of Object.entries(obj.probabilities as Record<string, unknown>)) {
          const mk = matchKey(k);
          if (mk && typeof v === 'number' && Number.isFinite(v)) {
            probs[mk] = clamp(v, 0, 1);
          }
        }
        if (Object.keys(probs).length === 0) probs = undefined;
      }

      let chosen = typeof obj.choice === 'string' ? matchKey(obj.choice) : undefined;
      if (!chosen && probs) {
        chosen = Object.entries(probs).sort((a, b) => b[1] - a[1])[0]?.[0];
      }
      if (!chosen) {
        throw new Error(`Invalid choice judge answer for "${qKey}": not in [${allowedKeys.join(', ')}]`);
      }

      const rawConfidence =
        typeof obj.confidence === 'number'
          ? obj.confidence
          : probs?.[chosen] ?? 0.8;

      return {
        kind: 'choice',
        choice: chosen,
        confidence: clamp(rawConfidence, 0, 1),
        probabilities: probs,
      };
    }

    throw new Error(`Invalid choice judge answer for "${qKey}"`);
  }

  // kind === 'score'
  const maxScore = Math.max(2, question.criteria.length);
  if (typeof rawVal === 'number') {
    return {
      kind: 'score',
      score: clamp(rawVal, 1, maxScore),
      confidence: 0.8,
    };
  }
  if (rawVal && typeof rawVal === 'object') {
    const obj = rawVal as Record<string, unknown>;
    let score: number | undefined;
    if (Array.isArray(obj.probabilities) && obj.probabilities.length === maxScore) {
      const nums = obj.probabilities.map((n) => (typeof n === 'number' && Number.isFinite(n) ? Math.max(0, n) : 0));
      const sum = nums.reduce((a, b) => a + b, 0);
      if (sum > 0) {
        score = nums.reduce((acc, p, idx) => acc + (idx + 1) * (p / sum), 0);
      }
    }
    if (score === undefined && typeof obj.score === 'number') {
      score = obj.score;
    }
    if (score !== undefined) {
      const confidence = typeof obj.confidence === 'number' ? obj.confidence : 0.8;
      return {
        kind: 'score',
        score: clamp(score, 1, maxScore),
        confidence: clamp(confidence, 0, 1),
      };
    }
  }
  throw new Error(`Invalid score judge answer for "${qKey}"`);
}

export function parseJudgeResponse(
  rawText: string,
  questions: Record<string, JudgeQuestion>,
): Record<string, JudgeAnswer> {
  const parsed = extractJsonObject(rawText);
  const out: Record<string, JudgeAnswer> = {};
  for (const [key, question] of Object.entries(questions)) {
    if (!(key in parsed)) {
      throw new Error(`Judge response missing key "${key}"`);
    }
    out[key] = parseSingleAnswer(key, question, parsed[key]);
  }
  return out;
}
