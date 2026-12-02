import { describe, expect, it } from 'vitest';
import { decorateReply } from '../../src/engine/nodes/decorate-effects.ts';

describe('P3.1 decorate-effects 分段保真', () => {
  it('保留句末标点并按完整句子切分', () => {
    const decorated = decorateReply(
      '第一句。第二句！第三句？',
      { segmentThreshold: 20, splitMode: 'regex' },
    );

    expect(decorated.segments).toEqual(['第一句。', '第二句！', '第三句？']);
    expect(decorated.delaysMs).toHaveLength(3);
  });

  it('围栏代码块内的标点不触发切分', () => {
    const content = [
      '先说明。',
      '```ts',
      'const sentence = "代码里的句号。感叹号！不能切";',
      '```',
      '再说结论！',
    ].join('\n');
    const decorated = decorateReply(content, {
      segmentThreshold: 10,
      splitMode: 'regex',
    });

    expect(decorated.segments).toHaveLength(2);
    expect(decorated.segments[0]).toBe('先说明。');
    expect(decorated.segments[1]).toContain('```ts');
    expect(decorated.segments[1]).toContain('代码里的句号。感叹号！不能切');
    expect(decorated.segments[1]).toContain('再说结论！');
  });

  it('超长文本兜底切块时仍保持围栏代码块完整，非法正则安全回退', () => {
    const code = `\`\`\`ts\n${'代码。'.repeat(20)}\n\`\`\``;
    const content = `前缀${'甲'.repeat(40)}\n${code}\n后缀${'乙'.repeat(40)}`;
    const decorated = decorateReply(content, {
      segmentThreshold: 30,
      splitMode: 'regex',
      splitRegex: '[',
    });

    const fenced = decorated.segments.filter((segment) => segment.includes('```'));
    expect(fenced).toHaveLength(1);
    expect((fenced[0]!.match(/```/g) ?? [])).toHaveLength(2);
    expect(fenced[0]).toContain('代码。代码。');
  });
});
