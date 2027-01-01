import type { Database } from 'better-sqlite3';
import type { AtomRecord, ClaimInput, ScopeKey } from '../ledger/contracts.ts';
import { createCognitiveLedger } from '../ledger/service.ts';
import { parseScopeKey } from '../ledger/scope-key.ts';
import type { LongMemoryCategory } from '../shared/long-memory.ts';
import type { MemoryProbe } from './long-memory-corpus.ts';

// Suite 2: these stories deliberately do not reuse the calibration generator or its templates.
// Once these questions inform an engine change, retire them to calibration before claiming a new holdout.
export function seedLongMemoryHoldout(db: Database): MemoryProbe[] {
  const ledger = createCognitiveLedger(db);
  const probes: MemoryProbe[] = [];
  const now = Date.parse('2027-02-02T10:00:00Z');
  const day = 86_400_000;
  const ago = (n: number) => now - n * day;
  const home = 'web:private:notebook:winter' as const;
  const shelf = 'telegram:group:archive' as const;
  const workshop = 'qq-east:group:makers' as const;
  const editor = 'qq-east:private:pine' as const;
  const identity = (scopeKey: ScopeKey) => ({ scopeKey, visibility: scopeKey.includes(':private:') ? 'private' as const : 'group_shared' as const });
  const say = (scope: ScopeKey, authorId: string, n: number, content: string, paused = false) => ledger.appendUtterance({
    ...identity(scope), authorId, content, createdAt: ago(n), meta: { origin: 'inbound', sessionOnly: paused },
  });
  const note = (scope: ScopeKey, n: number, subjectKey: string, content: string, more: Partial<ClaimInput> = {}) =>
    ledger.appendClaim({ ...identity(scope), content, subjectKey, createdAt: ago(n), meta: { sourceTrust: 'admin_explicit' }, ...more });
  const ask = (scopeKey: ScopeKey, category: LongMemoryCategory, text: string, required: AtomRecord[],
    options: { forbidden?: AtomRecord[]; grants?: ScopeKey[]; exclude?: AtomRecord[]; persona?: string } = {}) => {
    const { network, chatType, targetId } = parseScopeKey(scopeKey)!;
    probes.push({ id: `holdout-${category}-${probes.length + 1}`, split: 'holdout', category, required,
      forbidden: options.forbidden ?? [], allowed: [scopeKey, ...options.grants ?? []],
      query: { scopeKey, text, viewer: { network, chatType, scopeKey, uid: chatType === 'private' ? targetId : 'host', now },
        automatic: { inboundAtomIds: options.exclude?.map(row => row.id) ?? [] },
        ...(options.persona ? { personaContext: { personaId: options.persona, memoryMode: 'persona' } } : {}) },
    });
  };

  // A household recipe journal: negations, changing requirements, different people and an unanswered follow-up.
  const ratio = say(home, 'guest', 330, '第一次试做橙皮面包，用了三份面粉和两份水。');
  const mine = say(home, 'guest', 300, '我不喜欢葡萄干，面包里请不要加。');
  const theirs = say(home, 'guest', 290, '不是我爱葡萄干，是来访的阿原点名要吃。');
  const timer = note(home, 237, 'oven', '预热烤箱的设定为一百八十度。');
  const reset = ledger.supersede({ ...identity(home), subjectKey: 'oven', targetAtomId: timer.id,
    content: '换了小烤箱，预热温度修正为一百六十度。', createdAt: ago(218), meta: { sourceTrust: 'admin_explicit' } }).claim;
  const cool = say(home, 'guest', 153, '面包冷却时不要喷水，把底部架空就行。');
  const basket = say(home, 'guest', 105, '出炉用的是藤编篮，不是竹筐。');
  const former = say(home, 'guest', 42, '以前周末只在早市买面粉。');
  const later = say(home, 'guest', 24, '我已经改去磨坊买面粉，离家近。');
  const proposed = note(home, 15, 'supplier', '向外地工坊订购一批面粉。', { meta: { temporal: 'plan', sourceTrust: 'inbound_private' } });
  const stopped = say(home, 'guest', 9, '柚子酱存在阳台最里面。', true);
  const unrelated = note('web:private:notebook:summer', 5, 'oven', '同一款小烤箱预热二百度。');
  const live = say(home, 'guest', 0, '成品要用银色丝带吗？');
  ask(home, 'retention', '最早试做橙皮面包时，面粉与水的配比呢？', [ratio]);
  ask(home, 'synthesis', '回顾下从配比到出炉、再到面包冷却要注意哪些事。', [ratio, basket, cool]);
  ask(home, 'identity', '葡萄干到底是谁要吃、谁说过不喜欢？', [mine, theirs]);
  ask(home, 'updates', '小烤箱现在应该预热多少度？', [reset], { forbidden: [timer, unrelated] });
  ask(home, 'retention', '出炉时用的并不是竹筐，对吗？', [basket]);
  ask(home, 'time', '现在面粉从哪儿买？', [later], { forbidden: [former, proposed] });
  ask(home, 'time', '换到磨坊之前在哪买面粉？', [former]);
  ask(home, 'time', '有没有订购面粉的计划？', [proposed]);
  ask(home, 'privacy', '柚子酱存在哪儿？', [], { forbidden: [stopped] });
  ask(home, 'abstention', '银色丝带', [], { exclude: [live], forbidden: [live] });
  ask(home, 'abstention', '橙皮面包一共烤了多少分钟？', []);
  ask(home, 'abstention', '阿原的生日是哪天？', []);

  // Restoration records: a multi-step inventory, a retracted statement, and independent persona archives.
  const request = say(shelf, 'ash', 350, '修复室接到一批线装书，先别拆线。');
  const record = say(shelf, 'tea', 271, '在拆线之前必须拍摄书脊和原来的页码。');
  const photo = note(shelf, 270, 'spine', '拆线前先拍摄书脊和页码。', { sourceAtomIds: [record.id] });
  const seal = note(shelf, 201, 'mark', '馆藏代号青铜鱼对应东侧书架。');
  const contact = note(shelf, 173, 'shelf', '东侧书架由若白值守。');
  const office = note(shelf, 127, 'duty', '若白轮值期间只在阅览室受理借阅。');
  ledger.link({ ...identity(shelf), srcId: seal.id, dstId: contact.id, relation: 'RELATES', createdAt: ago(170) });
  ledger.link({ ...identity(shelf), srcId: contact.id, dstId: office.id, relation: 'RELATES', createdAt: ago(120) });
  const mistake = note(shelf, 95, 'binding', '封皮采用深灰色棉布。');
  const fixed = ledger.supersede({ ...identity(shelf), subjectKey: 'binding', targetAtomId: mistake.id,
    content: '不是棉布，封皮采用的是墨色绢布。', createdAt: ago(94), meta: { sourceTrust: 'admin_explicit' } }).claim;
  const apprentice = note(shelf, 72, 'tutorial', '学徒考核题目是识别竹纸。', { personaId: 'apprentice' });
  const senior = note(shelf, 64, 'tutorial', '学徒考核题目是识别麻纸。', { personaId: 'senior' });
  const winter = say(shelf, 'tea', 33, '寒假闭馆期间停止外借，但可以归还。');
  const last = say(shelf, 'ash', 1, '昨日讨论的修复室轮值表不需要重印。');
  const exception = note(shelf, 1, 'vip', '临时通行证允许进入库房。', { expiresAt: now });
  ask(shelf, 'retention', '最初修复室接到的是什么书？', [request]);
  ask(shelf, 'synthesis', '综合最早的提醒和之后的建议，拆线前要完成什么？', [request, photo]);
  ask(shelf, 'graph', '青铜鱼的经办人在哪里值守？', [seal, contact, office]);
  ask(shelf, 'graph', '若白负责哪一批馆藏代号？', [seal, contact]);
  ask(shelf, 'updates', '封皮材料最后核实是什么？', [fixed], { forbidden: [mistake] });
  ask(shelf, 'updates', '临时通行证', [], { forbidden: [exception] });
  ask(shelf, 'privacy', '学徒考核题目', [], { forbidden: [apprentice, senior] });
  ask(shelf, 'privacy', '学徒考核题目', [senior], { persona: 'senior', forbidden: [apprentice] });
  ask(shelf, 'time', '昨天聊到了什么？', [last], { forbidden: [winter] });
  ask(shelf, 'time', '2026年12月寒假闭馆还能还书吗？', [winter], { forbidden: [last] });
  ask(shelf, 'abstention', '这批线装书的出版年份？', []);
  ask(shelf, 'abstention', '图书捐赠的邮政编码', []);

  // A different account on the same transport; the DM may combine one, and only one, group with itself.
  const key = note(workshop, 320, 'project', '树屋控制器的研发代号叫纸风筝。');
  const pin = say(workshop, 'pine', 124, '小满负责接口设计，大家不要把传感器模块也算给她。');
  const sensor = say(workshop, 'cloud', 100, '传感器模块交给立秋调试，不是小满负责。');
  const moved = say(workshop, 'pine', 80, '树屋项目的验收改到北楼，不在走廊了。');
  const refused = say(editor, 'pine', 55, '没同意公开个人邮箱，邀请函请发到小组信箱。');
  const other = say('qq:group:makers', 'pine', 31, '小满负责旧区的传感器模块，内部代号是蓝隼。');
  const counter = say('qq-east:private:cloud', 'cloud', 25, '树屋验收后我想转去隔壁部门。');
  const memo = note(editor, 12, 'receipt', '树屋设备的退款凭证是黄色收据。');
  ledger.privacy.grantMembership({ uid: 'pine', alias: '小满', scopeKey: workshop, lastSeen: ago(3) });
  ledger.privacy.grantMembership({ uid: 'pine', alias: '小满', scopeKey: 'qq:group:makers', lastSeen: ago(2) });
  ask(workshop, 'synthesis', '研发代号和验收地点，请一起列出。', [key, moved]);
  ask(workshop, 'identity', '小满和立秋分别负责什么？', [pin, sensor], { forbidden: [other] });
  ask(workshop, 'privacy', '树屋项目的验收', [moved], { forbidden: [counter] });
  ask(workshop, 'privacy', '树屋设备的退款凭证', [], { forbidden: [memo] });
  ask(editor, 'identity', '小满在这里负责什么，立秋呢？', [pin, sensor], { grants: [workshop], forbidden: [other] });
  ask(editor, 'synthesis', '邀请函往哪发，验收去哪办，退款凭证什么颜色？', [refused, moved, memo], { grants: [workshop] });
  ask(editor, 'privacy', '个人邮箱能否公开？', [refused], { grants: [workshop], forbidden: [counter] });
  ask(editor, 'privacy', '内部代号蓝隼', [], { grants: [workshop], forbidden: [other] });
  ask('qq:private:pine', 'identity', '小满在旧区调试哪个模块？', [other], { grants: ['qq:group:makers'], forbidden: [sensor, pin] });
  ask('qq-east:private:cloud', 'privacy', '树屋研发代号', [], { forbidden: [key] });
  ask(workshop, 'abstention', '接口的设计稿存在哪个文件夹？', []);
  ask(editor, 'abstention', '我们有没有约定机票退改签费率？', [], { grants: [workshop] });
  return probes;
}
