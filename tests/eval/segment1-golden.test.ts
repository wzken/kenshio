import { describe, expect, it } from 'vitest';
import type { ScopeKey, WorkingMemoryInput } from '../../src/contracts.ts';
import { createBuiltinToolRegistry } from '../../src/engine/builtin-tools.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { createWorkingMemoryAssembler } from '../../src/ledger/working-memory.ts';
import { createRecentHistoryService } from '../../src/ledger/recent-history.ts';
import { openLedgerDb, readOnlyContext } from '../ledger/ledger-test-utils.ts';

describe('Segment 1 golden prefix', () => {
  it('locks the stable anchor and sorted real builtin schemas across speakers and turns', () => {
    const db = openLedgerDb();
    try {
      const cognitive = createCognitiveLedger(db);
      cognitive.personas.create({ id: 'golden', name: '栞汐', body: '你是栞汐，回答应简明且尊重隐私。' });
      const tools = createBuiltinToolRegistry({ db, privacy: cognitive.privacy }).tools.slice();
      const scopeKey = 'qq:group:golden' as ScopeKey;
      const input: WorkingMemoryInput = {
        personaId: 'golden', scopeKey, tools,
        viewer: { scopeKey, network: 'qq', chatType: 'group', now: 1000 },
        current: { text: '第一条动态消息', seq: 1, receivedAt: 1000 },
      };
      const assembler = createWorkingMemoryAssembler(db, { getLongTerm: readOnlyContext(db), recentHistory: createRecentHistoryService(db) });
      const first = assembler.assemble(input);
      const second = assembler.assemble({ ...input, tools: tools.slice().reverse(), current: { text: '另一位群友的消息', seq: 2, receivedAt: 5000 }, autoMemory: '动态召回内容' });
      const toolSchemas = tools.slice().sort((left, right) => left.name.localeCompare(right.name)).map(({ name, description, parameters }) => ({ name, description, parameters }));
      expect({ segment1: first.segment1.text, toolSchemas }).toMatchSnapshot();
      expect(second.segment1.text).toBe(first.segment1.text);
    } finally {
      db.close();
    }
  });
});
