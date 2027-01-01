#!/usr/bin/env node
import { runSocialEval } from '../src/eval/social.ts';

const args = process.argv.slice(2);
if (args.length > 1 || args.some(arg => !['--help', '--json'].includes(arg))) {
  console.error('不支持此参数。只接受 --json 或 --help，不读取外部语料。');
  process.exitCode = 2;
} else if (args.includes('--help')) {
  console.log('node scripts/eval-social.mjs [--json]\n合成群聊末条的本地行为预测；不访问真实会话、模型、工具或平台。任一场景不符时退出码为 1。');
} else {
  const report = runSocialEval();
  if (args.includes('--json')) console.log(JSON.stringify(report));
  else {
    console.log(`${report.suite} · 合成群聊行为预测 · ${report.passed}/${report.cases} 个场景通过`);
    console.log('只检查本地人格、现场与最后一条消息的动作选择。不是实网回复质量、工具执行或送达率。');
    console.table(report.byCategory.map(({ label, errors, total }) => ({ 类别: label, 场景: total, 通过: total - errors, 不符: errors })));
    const labels = { interruptions: '不必要插话', wrongTarget: '抢答或错接', wrongThread: '话题串线', staleResponses: '过时参与',
      missedResponses: '遗漏应答', missedTasks: '正经任务误分流' };
    console.log('错误数 / 适用场景（各项有重叠）');
    for (const [metric, { errors, total }] of Object.entries(report.metrics)) console.log(`  ${labels[metric]}：${errors}/${total}`);
    console.log('同场人格对照（合成样例）');
    const names = { quiet: '安静', playful: '爱接梗', dry: '冷幽默', reserved: '不复读', gamer: '喜欢独立游戏', fan: '喜欢猫', called: '仅被叫到' };
    const actions = { silent: '沉默', wait: '等待', react: '贴表情', repeat: '复读', break: '破阵',
      banter: '接梗', ask: '追问', meme: '斗图', chat: '聊天', task: '办事' };
    console.table(report.trials.filter(row => row.category === 'persona').map(row => ({
      人格: names[row.persona], 末条: row.last, 预测: actions[row.action], 原因: row.reason,
    })));
    for (const row of report.failures) console.log(`未通过 ${row.id}：${row.errors.join('；')}（${row.reason}）`);
  }
  if (!report.cases || report.failures.length) process.exitCode = 1;
}
