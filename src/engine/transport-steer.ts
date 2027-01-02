import type { ActorJob, UnifiedMessageEvent } from '../contracts.ts';
import { actionIdentity } from './action-receipts.ts';
import type { SteerRequest } from './actor.ts';

// Only native adapters can establish this association. Neither an event field
// nor possession of the same signal (e.g. a scheduled job) is an admission.
interface NativeInput {
  account: AbortSignal;
  signal: AbortSignal;
  identity: string;
  claimed: boolean;
  window?: () => boolean;
}
const inputs = new WeakMap<UnifiedMessageEvent, NativeInput>();
const jobs = new WeakMap<ActorJob, NativeInput>();
const offers = new WeakMap<SteerRequest, NativeInput>();

export function markTransportInput(event: UnifiedMessageEvent, account: AbortSignal, signal = account): void {
  if (inputs.has(event) || signal.aborted || account.aborted || !event.messageId || !event.senderId
    || event.synthetic || event.humanInput || event.skipMemory || event.observeOnly || event.forwarded
    || event.callerId || event.onScheduledContext || event.senderId === event.botUid) return;
  inputs.set(event, { account, signal, identity: actionIdentity(event), claimed: false });
}

/** An inbox scheduling hint only. The runner and Actor recheck after ingress. */
export function transportCanSteer(event: UnifiedMessageEvent): boolean {
  const input = inputs.get(event);
  return !!input && !input.signal.aborted && !input.account.aborted && input.identity === actionIdentity(event)
    && input.window?.() === true;
}

export function bindTransportJob(event: UnifiedMessageEvent, job: ActorJob): boolean {
  const input = inputs.get(event);
  if (!input || input.claimed || input.signal !== job.signal || input.signal.aborted || input.account.aborted
    || input.identity !== actionIdentity(event)) return false;
  input.claimed = true;
  jobs.set(job, input);
  return true;
}

export function setTransportWindow(job: ActorJob, window?: () => boolean): void {
  const input = jobs.get(job);
  if (input) input.window = window;
}

export function bindTransportOffer(job: ActorJob, request: SteerRequest): void {
  const input = jobs.get(job);
  if (input) offers.set(request, input);
}

export function matchingTransport(lead: ActorJob, request: SteerRequest): boolean {
  const input = offers.get(request);
  if (!lead.signal && !input) return true;
  const active = jobs.get(lead);
  return !!active && !!input && active !== input && active.account === input.account && !active.account.aborted
    && active.signal === lead.signal && !active.signal.aborted && !input.signal.aborted
    && request.senderId === lead.actorUid && active.window?.() === true;
}
