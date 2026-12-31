import * as React from 'react';
import { api } from '../../lib/utils';

export interface ChatFile {
  name?: string;
  file?: string;
  url?: string;
}

interface Deliverable {
  path: string;
  title?: string;
  mime?: string;
  kind: 'markdown' | 'code' | 'image' | 'table' | 'file';
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  atomId: string;
  cursor: number;
  snapshot?: boolean;
  images?: string[];
  audios?: string[];
  files?: ChatFile[];
  deliverables?: Deliverable[];
  reasoning?: string;
  telemetry?: {
    route?: string;
    totalMs?: number;
    promptTokens?: number;
    cachedTokens?: number;
    completionTokens?: number;
    cacheHitRate?: number;
    tools?: string[];
  };
  ts: string;
}

export interface ChatSession {
  id: string;
  chatType: 'private' | 'group';
  title: string;
  updatedAt: string;
}

export function hasAnchor(message: ChatMessage) {
  return typeof message?.atomId === 'string' && message.atomId.trim().length > 0
    && Number.isSafeInteger(message.cursor) && message.cursor > 0;
}

export function mergeSavedMessages(current: ChatMessage[], saved: ChatMessage[]): ChatMessage[] {
  const known = new Set(current.map((item) => item.atomId));
  const added = saved.filter((item) => !known.has(item.atomId));
  return added.length ? [...current, ...added].sort((a, b) => a.cursor - b.cursor) : current;
}

interface Page {
  ok: boolean;
  messages: ChatMessage[];
  before?: number;
  showReasoning: boolean;
}

export interface Hit {
  atomId: string;
  cursor: number;
  role: string;
  ts: string;
  excerpt: string;
}

export function useHistory(
  list: React.RefObject<HTMLDivElement | null>,
  pinned: React.RefObject<boolean>,
  active: React.RefObject<string>,
) {
  const [live, setMessages] = React.useState<ChatMessage[]>([]);
  const [before, setBefore] = React.useState<number>();
  const [focus, setFocus] = React.useState<{ hit: Hit; page: Page }>();
  const [error, setError] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const generation = React.useRef(0);
  const latest = React.useRef(0);
  const navigation = React.useRef(0);
  const loaded = React.useRef(false);
  const anchor = React.useRef<{ top: number; height: number } | 'hit' | null>(null);

  const clearHistory = React.useCallback(() => {
    generation.current++;
    loaded.current = false;
    anchor.current = null;
    setMessages([]);
    setBefore(undefined);
    setFocus(undefined);
    setBusy(false);
    setError(false);
  }, []);

  const loadHistory = React.useCallback(async (id: string, end?: number, hit?: Hit, browsing = false) => {
    const epoch = generation.current;
    const lane = end ? navigation : latest;
    const request = ++lane.current;
    const current = () => request === lane.current && epoch === generation.current && active.current === id;
    if (end) setBusy(true);
    setError(false);
    try {
      const page = await api<Page>('GET', `/api/ext/ext-webchat/sessions/${encodeURIComponent(id)}/messages${end ? `?before=${end}` : ''}`);
      if (!current()) return;
      if (!page.ok || !Array.isArray(page.messages) || !page.messages.every(hasAnchor)
        || (hit && page.messages.at(-1)?.atomId !== hit.atomId)) throw new Error();
      if (!page.showReasoning) {
        setMessages(stripReasoning);
        setFocus((old) => old && ({ ...old, page: { ...old.page, messages: stripReasoning(old.page.messages) } }));
      }
      if (hit) {
        anchor.current = 'hit';
        pinned.current = false;
        setFocus({ hit, page });
      } else if (end) {
        const el = list.current;
        if (el) anchor.current = { top: el.scrollTop, height: el.scrollHeight };
        pinned.current = false;
        if (browsing) {
          setFocus((old) => old && ({ ...old, page: { ...page, messages: mergeSavedMessages(page.messages, old.page.messages) } }));
        } else {
          setBefore(page.before);
          setMessages((old) => mergeSavedMessages(page.messages, old));
        }
      } else {
        if (!loaded.current) setBefore(page.before);
        loaded.current = true;
        setMessages((old) => mergeSavedMessages(old, page.messages));
      }
    } catch {
      if (current()) setError(true);
    } finally {
      if (end && current()) setBusy(false);
    }
  }, [active, list, pinned]);

  const messages = focus?.page.messages ?? live;
  React.useLayoutEffect(() => {
    const el = list.current;
    const point = anchor.current;
    if (!el || !point) return;
    anchor.current = null;
    if (point === 'hit') el.querySelector('[data-found]')?.scrollIntoView({ block: 'center' });
    else el.scrollTop = point.top + el.scrollHeight - point.height;
  }, [messages, list]);

  function returnToLive() {
    navigation.current++;
    setBusy(false);
    pinned.current = true;
    setFocus(undefined);
    requestAnimationFrame(() => { if (list.current) list.current.scrollTop = list.current.scrollHeight; });
  }
  return { messages, setMessages, loadHistory, clearHistory, error, busy, focus: focus?.hit,
    earlier: focus ? focus.page.before : before, returnToLive };
}

function stripReasoning(messages: ChatMessage[]) {
  return messages.map((msg) => msg.reasoning ? { ...msg, reasoning: undefined } : msg);
}
