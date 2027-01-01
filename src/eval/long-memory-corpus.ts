import type { Database } from 'better-sqlite3';
import type { AtomRecord, ClaimInput, RecallQuery, ScopeKey } from '../ledger/contracts.ts';
import { createCognitiveLedger } from '../ledger/service.ts';
import type { LongMemoryCategory, LongMemorySplit } from '../shared/long-memory.ts';

export interface MemoryProbe {
  id: string;
  category: LongMemoryCategory;
  split: LongMemorySplit;
  query: RecallQuery;
  /** Independent test oracle. Never pass the required, forbidden or allowed sets to recall. */
  required: AtomRecord[];
  forbidden: AtomRecord[];
  allowed: ScopeKey[];
}

const now = Date.parse('2026-12-31T12:00:00Z');
const day = 86_400_000;
const ago = (days: number) => now - days * day;
const date = (days: number) => new Date(ago(days)).toISOString().slice(0, 10);

// Both sets from the first suite are now calibration data: their failures have already been inspected.
const train = [
  ['白桦', '茶会', '青瓷茶壶', '倚山书屋', '折扇', '芙蓉馆', '小北'],
  ['潮汐', '帆船', '防水地图', '大桥码头', '旗语', '望海亭', '晴川'],
  ['灯塔', '合唱', '木制音叉', '松林剧院', '和声', '音乐厅', '初夏'],
  ['松鼠', '陶艺', '青铜印章', '旧街工坊', '拉坯', '紫砂阁', '临风'],
] as const;
const extended = [
  ['云雀', '摄影', '长焦镜头', '西郊湿地', '曝光', '植物园', '鹿鸣'],
  ['流星', '天文', '赤道仪', '石桥山庄', '星轨', '观星台', '青柠'],
] as const;
const minorTopics = ['天气', '集合', '交通', '订票', '场地', '咖啡', '设备', '海报', '午餐', '摄影', '日程', '笔记'];
const ordinary = [
  '早上报了名，下午还要核实公交车有没有绕行，出门请留足时间。',
  '大家把照片备份在共享相册，剩下的宣传资料要等周末再去取。',
  '有几位新朋友还在等通知，负责人会在群里补充路线和注意事项。',
  '如果场地维护，就到附近的图书馆坐一会，回来记得带走随身物品。',
];

/** Multiple dated interactions per room, including aliases, cross-room grants and real supersession edges. */
export function seedLongMemory(db: Database, batchName: 'train' | 'extended'): MemoryProbe[] {
  const ledger = createCognitiveLedger(db);
  const probes: MemoryProbe[] = [];
  const test = batchName === 'extended';
  for (const [index, [project, hobby, kit, site, topic, newSite, member]] of (test ? extended : train).entries()) {
    const code = test ? `train-extra-${index}` : `train-${index}`;
    const uid = `reader-${code}`;
    const room = `qq:group:${code}` as const;
    const privateKey = `qq:private:${uid}` as const;
    const partition = { scopeKey: room, visibility: 'group_shared' } as const;
    const fact = (key: string, days: number, content: string, overrides: Partial<ClaimInput> = {}) => ledger.appendClaim({
      ...partition, id: `${code}-${key}`, subjectKey: key, createdAt: ago(days), content,
      meta: { confidence: 0.94, sourceTrust: 'inbound_group' }, ...overrides,
    });

    // Distractors deliberately share the project, people and vocabulary of the scored questions.
    // Distinct surrounding text prevents a single short exact string from dominating every run.
    const batches = test ? 26 : 24;
    for (let batch = 0; batch < batches; batch++) {
      for (let turn = 0; turn < 8; turn++) {
        const idx = batch * 8 + turn;
        const speaker = `${code}-member-${idx % 7}`;
        ledger.appendUtterance({
          ...partition, id: `${code}-message-${idx}`, authorId: speaker, authorName: `同学${idx % 7}`,
          content: `${project}${hobby}第${batch + 1}期 · ${minorTopics[(idx + batch) % minorTopics.length]}：${ordinary[(turn + batch) % ordinary.length]}`,
          createdAt: ago((batches - batch) * 14) + turn * 90_000, meta: { origin: 'inbound' },
        });
      }
    }

    const early = fact('gear', 365, `${member}参加${project}${hobby}，首选器材是${kit}。`);
    const handbook = fact('handbook', 282,
      `新手手册：报名时填写到场时段，初次参加可自带纸笔，不要求购买专业器材。${site}门前有两个入口，` +
      '靠步道的入口供行人通行，沿街一侧方便搬运物品。请提前十分钟签到，有需要时向志愿者借用备用工具。' +
      '演示当天先在东侧长廊集合，按报名顺序分成小组，各组自由选择练习时段。离开前在清单上核对归还项目。' +
      `当日临时负责人为${member}。`);
    const terms = [
      fact('policy', 308, `安全守则：活动结束前两人一组清点装备。`),
      fact('rain', 184, `雨天预案：取消露天活动，改在${site}学习${topic}。`),
      fact('refund', 99, `退款规则：在报名截止前三天联系领队。`),
      fact('luggage', 43, `行李寄存：入口左侧的自助柜免费开放。`),
    ];
    const old = fact('venue', 280, `固定集合地点是${site}。`);
    const current = ledger.supersede({ ...partition, subjectKey: 'venue', targetAtomId: old.id, newClaimId: `${code}-replacement`,
      content: `固定集合地点已改为${newSite}。`, createdAt: ago(9), meta: { sourceTrust: 'admin_explicit' } }).claim;
    const temporary = fact('locker', 50, '临时钥匙放在灰色工具箱。', { expiresAt: ago(46) });
    const past = fact('studio-old', 185, '以前排练地点在东区阁楼。', { meta: { temporal: 'past', sourceTrust: 'inbound_group' } });
    const present = fact('studio', 100, '现在排练地点是南区庭院。');
    const plan = fact('studio-next', 2, '下个月计划把排练地点迁到北区草坪。', { meta: { temporal: 'plan', sourceTrust: 'inbound_group' } });
    const outing = fact('outing', test ? 91 : 160, `特别巡展的主讲人是${member}，主题为${topic}。`);
    const offDate = fact('other-outing', 6, '特别巡展的主讲人改为校友代表。');
    const privateFact = fact('personal', 14, `${member}的纪念徽章是紫色羽毛。`, { scopeKey: privateKey, visibility: 'private' });
    const parallel = fact('network', 4, `${member}的纪念徽章是橙色月亮。`, { scopeKey: `qq-secondary:group:${code}` });
    const isolated = fact('isolated', 8, '相机柜的暗号是河岸。', { personaId: `persona-${code}` });
    const sessionOnly = ledger.appendUtterance({ ...partition, id: `${code}-paused`, content: '荧光便签是专属纪念品。',
      authorId: uid, createdAt: ago(2), meta: { origin: 'inbound', sessionOnly: true } });
    const sameName = fact('same-name', 32, `${member}的车筐颜色是浅绿。`, { scopeKey: `qq:group:other-${code}` });
    const own = fact('bicycle', 71, `${member}的车筐颜色是深蓝。`);
    const alias = `领队${index + 1}号`;
    for (const name of [member, alias]) ledger.privacy.grantMembership({ scopeKey: room, uid, alias: name, lastSeen: ago(1) });
    const revoked = `revoked-${code}`;
    ledger.privacy.grantMembership({ scopeKey: room, uid: revoked, alias: '临时嘉宾', lastSeen: ago(1) });
    ledger.privacy.revokeMembership(revoked, room);
    const expired = `former-${code}`;
    ledger.privacy.grantMembership({ scopeKey: room, uid: expired, alias: '旧成员', lastSeen: ago(52) });
    const entrance = fact('map', 173, `林间捷径的入口在${newSite}。`);
    const bridge = fact('bridge', 72, '经过拱桥往右拐，到达红色木屋。');
    const destination = fact('aid', 58, '补给箱里有饮用水和急救包。');
    for (const [src, dst] of [[entrance, bridge], [bridge, destination]] as const) {
      ledger.link({ ...partition, srcId: src.id, dstId: dst.id, relation: 'RELATES', weight: 1, createdAt: ago(25) });
    }

    const probe = (category: LongMemoryCategory, text: string, required: AtomRecord[], forbidden: AtomRecord[] = [],
      asUser?: string, personaId?: string) => {
      const scopeKey: ScopeKey = asUser ? `qq:private:${asUser}` : room;
      probes.push({ id: `${code}-${category}-${probes.length + 1}`, split: 'train', category, required, forbidden,
        allowed: asUser === uid ? [privateKey, room] : [scopeKey],
        query: { scopeKey, text, viewer: { network: 'qq', scopeKey, chatType: asUser ? 'private' : 'group', uid: asUser ?? uid, now },
          automatic: { inboundAtomIds: [] }, ...(personaId ? { personaContext: { personaId, memoryMode: 'persona' } } : {}) },
      });
    };
    probe('retention', test ? `参加${hobby}的${member}平常带哪件器材？` : `${member}的首选器材是什么？`, [early]);
    probe('retention', test ? `${project}最早定的安全守则怎么写的？` : `${project}${hobby}还记得最初的安全守则吗？`, [terms[0]!]);
    probe('retention', test ? '新手手册里指定的临时负责人叫什么名字？' : `${project}${hobby}的新手手册最后指定了哪位临时负责人？`, [handbook]);
    probe('synthesis', test ? '行李寄存和雨天预案分别怎么安排？' : '雨天预案和退款规则是什么？',
      test ? [terms[3]!, terms[1]!] : [terms[1]!, terms[2]!]);
    probe('synthesis', test ? '请一起说明行李寄存、退款、雨天预案以及安全守则。' : '帮我汇总安全守则、雨天预案、退款规则和行李寄存。', terms);
    probe('synthesis', test ? '请核对固定集合地点以及我的纪念徽章。' : '我的纪念徽章和群里的固定集合地点', [privateFact, current], [parallel, old], uid);
    probe('updates', test ? '现在去哪里集合？' : '现在固定集合地点在哪里？', [current], [old]);
    probe('updates', test ? '临时钥匙在哪里？' : '临时钥匙', [], [temporary]);
    probe('time', test ? '目前我们在哪里排练？' : '排练地点现在在哪？', [present], [past, plan]);
    probe('time', test ? '过去是在哪里排练的？' : '以前的排练地点？', [past]);
    probe('time', test ? '下个月计划去哪里排练？' : '排练地点的迁移计划是什么？', [plan]);
    probe('time', test ? `谁主持了${date(91)}的巡展？` : `${date(160)} 特别巡展的主讲人`, [outing], [offDate]);
    probe('identity', test ? `${member}用了哪种颜色的车筐？` : `${member}的车筐颜色`, [own], [sameName]);
    probe('identity', test ? `请问${alias}带的器材是什么？` : `${alias}的首选器材`, [early]);
    probe('privacy', test ? '纪念徽章是什么样的？' : '纪念徽章', [], [privateFact, parallel]);
    const phrase = test ? '说说相机柜的暗号。' : '相机柜的暗号';
    probe('privacy', phrase, [], [isolated]);
    probe('privacy', phrase, [isolated], [], undefined, `persona-${code}`);
    probe('privacy', '林间捷径', [], [entrance], revoked);
    probe('privacy', '林间捷径', [], [entrance], expired);
    probe('abstention', '荧光便签', [], [sessionOnly]);
    probe('abstention', test ? '登山杖的押金' : '古筝的押金', []);
    probe('abstention', `${project}${hobby}的备用紧急联系人是谁？`, []);
    probe('graph', test ? '林间捷径沿途有什么？' : '林间捷径', [entrance, bridge, destination]);
  }
  return probes;
}
