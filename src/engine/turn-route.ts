import { createHash } from 'node:crypto';
import type { ChatRequest, Decision, LlmService } from '../contracts.ts';

type PersonaSource = 'rule' | 'session' | 'bot' | 'default';
interface Attempt { modelUid: string; success: boolean; code?: string }
interface Projection {
  personaSource?: PersonaSource;
  modelSource: 'session' | 'rule' | 'persona' | 'schedule' | 'default';
  requested?: string;
  planned?: string;
  actual?: string;
  attempts: number;
  failures: { model: string; cause: string }[];
}

// Use the original request object as the correlation key. A session can have
// parallel vision, agent and maintenance requests; timestamps cannot join them.
const observers = new WeakMap<ChatRequest, { plan(uid: string): void; attempt(event: Attempt): void }>();
export const routeObserver = (request: ChatRequest) => observers.get(request);

function label(uid: string) {
  return uid.length <= 96 && /^[\w.-]{1,64}(?:\/[\w.:-]+)*$/u.test(uid)
    && !/(?:sk-|bearer|password|key-|token|secret|AIza|[a-z0-9]{32})/iu.test(uid)
    ? uid : `model#${createHash('sha256').update(uid).digest('hex').slice(0, 10)}`;
}

const causes = new Set(['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'MALFORMED_RESPONSE',
  'QUOTA', 'CONTENT_FILTER', 'AUTH', 'CONTEXT_OVERFLOW', 'INVALID_REQUEST', 'ABORTED']);

/** Bounded summary of the last interactive model request in this turn. No
 * raw errors, request content, arguments, alias credentials or plugin IDs. */
export function createTurnRoute() {
  let personaSource: PersonaSource | undefined;
  let latest: Projection | undefined;
  let requests = 0;
  return {
    persona(source: PersonaSource) { personaSource = source; },
    async chat(llm: LlmService, request: ChatRequest, decision: Decision, scheduled: boolean) {
      const uid = request.model?.uid;
      const from = decision.decidedBy.model;
      const row: Projection = {
        personaSource, modelSource: !uid ? 'default' : from === 'ext-session-rules' ? 'session'
          : from === 'persona' ? 'persona' : scheduled && !from ? 'schedule' : 'rule',
        ...(uid ? { requested: label(uid) } : {}), attempts: 0, failures: [],
      };
      latest = row;
      requests++;
      observers.set(request, {
        plan(model) { row.planned = label(model); },
        attempt({ modelUid, success, code }) {
          row.attempts++;
          if (success) row.actual = label(modelUid);
          else {
            if (row.failures.length === 3) row.failures.shift();
            row.failures.push({ model: label(modelUid), cause: code && causes.has(code) ? code : 'UNKNOWN' });
          }
        },
      });
      try {
        const result = await llm.chat(request);
        if (!row.actual && typeof result.usage?.modelUid === 'string' && result.usage.modelUid) row.actual = label(result.usage.modelUid);
        return result;
      } finally { observers.delete(request); }
    },
    snapshot() { return latest && { ...latest, requests, failures: [...latest.failures] }; },
  };
}
