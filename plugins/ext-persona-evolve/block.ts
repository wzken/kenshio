export const BLOCK_START = '<!-- IRIS_EVOLUTION_START -->';
export const BLOCK_END = '<!-- IRIS_EVOLUTION_END -->';

export function readBlock(body: string): string {
  const start = body.indexOf(BLOCK_START);
  const end = body.indexOf(BLOCK_END);
  if (start < 0 || end < 0 || end < start) return '';
  return body.slice(start + BLOCK_START.length, end).trim();
}

export function writeBlock(body: string, content: string): string {
  if (content.includes(BLOCK_START) || content.includes(BLOCK_END)) throw new Error('候选不得嵌套受控区块标记。');
  const block = `${BLOCK_START}\n${content.trim()}\n${BLOCK_END}`;
  const starts = body.split(BLOCK_START).length - 1;
  const ends = body.split(BLOCK_END).length - 1;
  if (starts === 0 && ends === 0) return `${body.trimEnd()}\n\n${block}\n`;
  const start = body.indexOf(BLOCK_START);
  const end = body.indexOf(BLOCK_END);
  // 畸形/重复 marker 不允许静默追加第二个区块：明确失败，交由调用方提示修复正文。
  if (starts !== 1 || ends !== 1 || end < start) {
    throw new Error('人格正文的 IRIS_EVOLUTION_START/END 标记畸形或重复，请先修复受控区块后再提交候选。');
  }
  return `${body.slice(0, start)}${block}${body.slice(end + BLOCK_END.length)}`;
}

export function lineDiff(before: string, after: string): string[] {
  if (before === after) return ['（内容无变化）'];
  const oldLines = before.split('\n');
  const newLines = after.split('\n');
  const out: string[] = [];
  const max = Math.max(oldLines.length, newLines.length);
  for (let i = 0; i < max; i += 1) {
    if (oldLines[i] === newLines[i]) continue;
    if (oldLines[i] !== undefined) out.push(`- ${oldLines[i]}`);
    if (newLines[i] !== undefined) out.push(`+ ${newLines[i]}`);
  }
  return out.length ? out : ['（内容无变化）'];
}
