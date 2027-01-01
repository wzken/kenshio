/** Local intent signal shared by the scene predictor and addressed turns. Not
 * authority to run a tool, access the network, or start working unprompted. */
const request = /(?:帮我|帮忙|能帮|麻烦你|劳驾|请你|求助|求解|(?:请|给我|替我|能否|能不能|可以|来个|想让你)(?:先|再|帮我|帮忙)?(?:查|搜|看|分析|跑|画|写|执行|处理|解释|翻译|改|比较|对比|做|生成|整理|提取|推荐|总结|测试|评估|推导|计算|打开|读|发))|\b(?:can|could|would) you\b|\b(?:please|help me)\b/iu;
const action = /^(?:再|先|顺便|继续|帮我|请)?(?:查一下|查查|搜一下|搜搜|查询|检索|查证|核实|联网|搜索|分析|排查|评审|检查|修复|修一下|改成|改为|生成|导出|保存为|重构|写一|写个|翻译|解释|说明一下|总结|整理|提取|计算|推导|证明|对比|比较|执行|运行|部署|读取|打开|设置|定时|提醒我|列出|给出|推荐|画一|画个|把.{1,64}(?:改|发|做|翻译|转换|整理|保存|导出))|^(?:debug|explain|review|compare|research|search|look up|verify|fix|build|run|translate|summari[sz]e|write|generate|calculate|analy[sz]e|deploy|schedule|remind me)\b/iu;
const technical = /(?:```|https?:\/\/|\b(?:traceback|exception|panic|stack trace|[a-z]+error|failed|error|bug|sql|api|linux|python|typescript|docker|git|http|cpu|gpu)\b|报错|堆栈|日志|编译|源码|代码|部署|接口|内存|架构|性能|配置|故障|崩溃|死锁|算法|公式|解方程|方程|时区|数据库|服务器|脚本|权限|文件|表格|合同|报告|方案|差异|来源|出处)/iu;
const live = /(?:实时|最新|今[日天]|现在|目前|当前|本周|最近|刚刚|今年|\b(?:current|latest|today|now|live)\b).{0,32}(?:天气|气温|价格|股价|汇率|新闻|热搜|版本|赛果|比分|列车|航班|发售|上映|路况|消息来源|\b(?:price|weather|score|version|news|rate|release)\b)|(?:天气|气温|价格|汇率|新闻|比分|航班|发售|上映|版本).{0,20}(?:多少|如何|怎么样|什么时间|什么时候)/iu;
const question = /(?:[?？]|为什么|为啥|怎么|如何|什么原因|哪[些个里种]|解释|有何|能否|\b(?:why|what|how|when|where|which)\b)/iu;

export function isTaskText(text: string): boolean {
  const line = text.slice(0, 2048).normalize('NFKC').trim();
  if (!line) return false;
  return request.test(line) || action.test(line) || live.test(line)
    || /(?:```|\btraceback \(most recent|\b[a-z]+error:|\bpanic:|\bhttps?:\/\/\S+|(?:^|\s)\d+(?:\.\d+)?\s*[-+*/×÷]\s*\d+\s*(?:=|\?|多少|等于))/iu.test(line)
    || (question.test(line) && (technical.test(line) || /(?:怎么(?:做|办|用|写|算|修|配|部署|实现|处理)|如何|真(?:的)?吗|有依据|可信|靠谱吗|是真是假|查得到|解[决答]|\bhow (?:do|can|to)\b)/iu.test(line)));
}
