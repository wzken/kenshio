#!/usr/bin/env node
/**
 * 零依赖微基准：给"逐个组件优化"提供**可比较的数字**，避免凭感觉改代码。
 *
 * 只测纯函数（无 IO、无网络、无 Cordis 上下文），因此可以在 CI/本地稳定运行；
 * 需要 .ts 源码，Node 22.18+ 直接 import 即可（type stripping）。
 *
 * 用法：
 *   node scripts/bench.mjs                 # 跑全部
 *   node scripts/bench.mjs parseSegments   # 只跑名字包含该子串的用例
 *   node scripts/bench.mjs --json          # 输出 JSON（便于前后对比）
 */
import { parseSegments } from '../src/plugins/adapter-onebot/normalize.ts';
import { buildFtsMatchQuery, rrfFuse, segmentText } from '../src/plugins/storage-sqlite/segmenter.ts';
import { formatContextSlots, mergeUsage } from '../src/plugins/pipeline/reply-format.ts';

// 注意用 slice(2)：argv[0] 是 node 自身路径，会被误当成过滤词导致静默不跑任何用例
const filter = process.argv.slice(2).find((a) => !a.startsWith('-'));
const asJson = process.argv.includes('--json');

/** 合成一批有代表性的 OneBot 消息段 */
function makeSegmentSets() {
  const text = { type: 'text', data: { text: '今天下午三点在公园东门集合，记得带伞。' } };
  const at = { type: 'at', data: { qq: '30003' } };
  const image = { type: 'image', data: { url: 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abc', file: 'abc.image' } };
  const face = { type: 'face', data: { id: '14', text: '微笑' } };
  const reply = { type: 'reply', data: { id: '123456789' } };
  return {
    plain: [text],
    mixed: [reply, at, text, image, face, text],
    heavy: [reply, at, ...Array.from({ length: 8 }, () => ({ ...image })), ...Array.from({ length: 6 }, () => ({ ...face })), text],
  };
}

const cases = [
  {
    name: 'parseSegments/plain',
    iterations: 200_000,
    run: () => parseSegments([{ type: 'text', data: { text: 'hello world，你好世界' } }]),
  },
  {
    name: 'parseSegments/mixed',
    iterations: 50_000,
    run: () => parseSegments(makeSegmentSets().mixed),
  },
  {
    name: 'parseSegments/heavy',
    iterations: 20_000,
    run: () => parseSegments(makeSegmentSets().heavy),
  },
  {
    name: 'segmentText/english+chinese',
    iterations: 50_000,
    run: () => segmentText('深度学习 framework v2 发布，支持 Node.js 22 的 Permission Model，注意 fs/promises 的差异'),
  },
  {
    name: 'buildFtsMatchQuery/5tokens',
    iterations: 100_000,
    run: () => buildFtsMatchQuery('今天 下午 公园 集合 带伞'),
  },
  {
    name: 'rrfFuse/3x20',
    iterations: 50_000,
    run: () =>
      rrfFuse([
        { weight: 1, items: Array.from({ length: 20 }, (_, i) => ({ id: i })) },
        { weight: 1, items: Array.from({ length: 20 }, (_, i) => ({ id: i + 10 })) },
        { weight: 1, items: Array.from({ length: 20 }, (_, i) => ({ id: i + 20 })) },
      ]),
  },
  {
    name: 'formatContextSlots/4slots',
    iterations: 100_000,
    run: () =>
      formatContextSlots({
        'memory-iris': '<iris><item>用户喜欢喝美式</item></iris>',
        'ext-media': '- img_0123abc456de (3 分钟前, 120KB)',
        'ext-meme': '- happy（12 张）',
        'heuristic': '当前时间 09:30，周三',
      }),
  },
  {
    name: 'mergeUsage/x5',
    iterations: 200_000,
    run: () => {
      let acc;
      for (let i = 0; i < 5; i++) acc = mergeUsage(acc, { promptTokens: 100, completionTokens: 20, totalTokens: 120 });
      return acc;
    },
  },
];

/** 预热 + 计时：取 3 轮中位数，减少 GC/JIT 抖动 */
function measure(run, iterations) {
  for (let i = 0; i < Math.min(2000, iterations); i++) run();
  const rounds = [];
  for (let r = 0; r < 3; r++) {
    const started = process.hrtime.bigint();
    for (let i = 0; i < iterations; i++) run();
    rounds.push(Number(process.hrtime.bigint() - started) / 1e6);
  }
  rounds.sort((a, b) => a - b);
  const medianMs = rounds[1];
  return { medianMs, perOpUs: (medianMs * 1000) / iterations };
}

const selected = cases.filter((c) => !filter || c.name.includes(filter));
const results = [];
for (const testCase of selected) {
  const { medianMs, perOpUs } = measure(testCase.run, testCase.iterations);
  results.push({ name: testCase.name, iterations: testCase.iterations, medianMs: Number(medianMs.toFixed(2)), perOpUs: Number(perOpUs.toFixed(3)) });
  if (!asJson) {
    console.log(`${testCase.name.padEnd(30)} ${String(testCase.iterations).padStart(8)} ops  ${medianMs.toFixed(2).padStart(8)} ms  ${perOpUs.toFixed(3).padStart(8)} µs/op`);
  }
}

if (asJson) console.log(JSON.stringify(results, null, 2));
