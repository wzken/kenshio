type Intent =
  | { kind: 'list' | 'why' | 'forget' | 'restrict' | 'resume' | 'confirm'; target: string }
  | { kind: 'correct'; target: string; content: string }
  | { kind: 'save'; content: string }
  | { kind: 'cancel' | 'topics' | 'quality-status' | 'quality-enable' | 'quality-withdraw' | 'help' };

/** Only whole, direct requests enter the local control path. No substring match
 * in a quote, forwarded prompt or ordinary conversation grants a capability. */
export function personalMemoryIntent(text: string): Intent | undefined {
  const line = text.trim().replace(/^(?:请你|麻烦你|请)\s*/u, '').replace(/[。.!！?？]+$/u, '').trim();
  if (/^(?:我的记忆帮助|如何管理我的记忆|个人记忆帮助)$/u.test(line)) return { kind: 'help' };
  if (/^(?:查看我的记忆限制|查看禁学话题|哪些话题不会记住)$/u.test(line)) return { kind: 'topics' };
  if (/^(?:取消记忆|取消记忆操作|放弃记忆操作|cancel memory)$/iu.test(line)) return { kind: 'cancel' };
  if (/^(?:开启|同意开启|启用)(?:本地)?(?:记忆)?质量评测$/u.test(line)) return { kind: 'quality-enable' };
  if (/^(?:撤回|关闭|停用|停止)(?:本地)?(?:记忆)?质量评测(?:授权|采样)?$/u.test(line)) return { kind: 'quality-withdraw' };
  if (/^(?:查看|查询)(?:本地)?(?:记忆)?质量评测(?:授权|状态)$/u.test(line)) return { kind: 'quality-status' };
  const confirm = /^(?:确认记忆|confirm memory)(?:\s+(.+))?$/iu.exec(line);
  if (confirm) return { kind: 'confirm', target: confirm[1]?.toUpperCase() ?? '' };
  if (/^(?:你(?:还)?记得我(?:的)?(?:什么|哪些事|哪些信息|哪些事情)|你对我(?:有|都有哪些|有哪些)记忆|查看我的记忆|我的记忆|what do you (?:remember|know) about me|my memories)$/iu.test(line)) {
    return { kind: 'list', target: '' };
  }
  const search = /^(?:查看我的记忆|查找我的记忆|我的记忆)[：:\s]+(.+)$/u.exec(line);
  if (search) return { kind: 'list', target: search[1]!.trim() };
  const why = /^(?:(?:你)?(?:是)?(?:为什么|怎么)知道|查看记忆依据|记忆来源|why do you know\b)[：:\s]*(.*)$/iu.exec(line);
  if (why) {
    const phrase = why[1]!.replace(/的$/u, '').trim();
    if (/^(?:这件事|这个|这些|这条记忆|that|this)?$/iu.test(phrase)) return { kind: 'why', target: '' };
    if (/^(?:[#＃]|我|记忆|关于|my\b)/iu.test(phrase)) return { kind: 'why', target: phrase.replace(/^(?:记忆|关于|我的?|my )/iu, '').trim() };
  }
  const deny = /^(?:以后|今后|从现在起)?(?:不要再|别再|不要|别|不再|停止)(?:记住|记下|记录|记忆|学习|记|提起|提及|提(?!醒)|引用)(?:关于)?(?:我的?|有关)?[：:\s]*(.+?)$/u.exec(line)
    ?? /^(?:do not|don['’]t|stop) (?:remember(?:ing)?|learn(?:ing)?|mention(?:ing)?|bring(?:ing)? up)(?: about)? (?:my )?(.+)$/iu.exec(line);
  if (deny) return { kind: 'restrict', target: deny[1]!.replace(/(?:的事情|这件事|这个话题|相关内容|了|吧)$/u, '').trim() };
  const resume = /^(?:恢复学习|恢复记忆|恢复引用|重新允许学习|重新允许记住|resume learning )(?:关于)?(?:我的?)?[：:\s]*(.+)$/iu.exec(line);
  if (resume) return { kind: 'resume', target: resume[1]!.trim() };
  const forget = /^(?:请帮我|帮我)?(?:忘掉|忘记(?!带|了|去|做|拿|吃|买|说|交|给|告诉|怎么|什么|要)|删除记忆|归档记忆|forget\s+)(?:我之前说的|我的|关于我的|关于|my )?[：:\s]*(.+)$/iu.exec(line);
  if (forget) return { kind: 'forget', target: forget[1]!.trim() };
  const correction = /^(?:(?:把|将)(?:我的)?(?:记忆)?\s*|(?:更正|修正)(?:记忆)?[：:\s]*)([#＃]\d+)\s*(?:改成|改为|修正为|更正为|[：:])\s*(.+)$/u.exec(line)
    ?? /^correct (#[0-9]+) to (.+)$/iu.exec(line);
  if (correction) return { kind: 'correct', target: correction[1]!, content: correction[2]!.trim() };
  // A narrow, unambiguous change of preference. Both the old and new statements
  // must refer to the same object. Corrections still require a second message.
  const changed = /^我(?:以前|之前|原来)(?:说过?|说我)?(?:我)?(?:很)?喜欢([^，,。\s]{1,24})[，,]\s*(?:但|不过)?(?:我)?现在(?:我)?(不再|不)(喜欢|喝|吃)(?:了)?$/u.exec(line);
  if (changed) return { kind: 'correct', target: `喜欢${changed[1]}`, content: `我现在${changed[2]}${changed[3]}${changed[1]}了` };
  const save = /^(?:请帮我|帮我)?(?:记住|记一下|记下来|记下|记一件事|remember(?: that)?\s+)[，,：:\s]*(.+)$/iu.exec(line);
  if (save) {
    const content = save[1]!.trim();
    // Non-personal instructions about a document, identifier or object remain
    // ordinary chat/tool requests. Keep private data and third-party statements local.
    if (/^(?:了|了吗|什么|吗|吧|得|我了吗)$/u.test(content)) return;
    if (/^(?:我|本人|叫我|以后叫我|他|她|朋友|同事|室友|同学|邻居|客户|i\b|my\b|call me\b|he\b|she\b|they\b|his\b|her\b|their\b)/iu.test(content)
      || /(?:密码|密钥|验证码|身份证|银行卡|私钥|令牌|助记词|手机号|电话号码|住址|password|api[ _-]?key|access[ _-]?token|secret)/iu.test(content)
      || /^(?:今天|最近|现在|忙了一天)(?:我|真是|累|[，,])/u.test(content)) return { kind: 'save', content };
  }
}

export function isPersonalMemoryRequest(text: string): boolean { return personalMemoryIntent(text) !== undefined; }
