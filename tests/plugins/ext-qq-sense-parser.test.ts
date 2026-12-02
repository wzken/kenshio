import { describe, expect, it } from 'vitest';
import type { MessageSegment } from '../../src/contracts.ts';
import { hasWalletElement, parseComponents } from '../../plugins/ext-qq-sense/parser.ts';

const seg = (type: string, data: Record<string, unknown>): MessageSegment => ({ type, data });

describe('ext-qq-sense parser random components', () => {
  it('maps QQ rps and SnowLuma face resultId with the real 1=布/2=剪刀/3=石头 order', () => {
    expect(parseComponents([seg('rps', { result: 1 })]).items).toEqual(['[QQ猜拳:布]']);
    expect(parseComponents([seg('rps', { result: 2 })]).items).toEqual(['[QQ猜拳:剪刀]']);
    expect(parseComponents([seg('rps', { result: 3 })]).items).toEqual(['[QQ猜拳:石头]']);
    expect(parseComponents([seg('face', { id: 359, resultId: 1 })]).items).toEqual(['[QQ猜拳:布]']);
    expect(parseComponents([seg('face', { id: 359, resultId: 3 })]).items).toEqual(['[QQ猜拳:石头]']);
  });

  it('decodes face 358 dice and face 114 basketball resultId, while ordinary basketball stays a face', () => {
    const dice = parseComponents([seg('face', { id: 358, resultId: '6' })]);
    expect(dice.types).toEqual(['dice']);
    expect(dice.items).toEqual(['[QQ骰子:点数6]']);

    const basketball = parseComponents([seg('face', { id: 114, resultId: 3 })]);
    expect(basketball.types).toEqual(['basketball']);
    expect(basketball.items).toEqual(['[QQ篮球:未进球（卡篮筐）]']);

    const ordinary = parseComponents([seg('face', { id: 114, resultId: 1, raw: { faceType: 1 } })]);
    expect(ordinary.types).toEqual(['face']);
    expect(ordinary.items).toEqual(['[QQ表情:篮球(id=114)]']);
  });

  it('uses the system face table for ordinary faces and never guesses unknown ids', () => {
    expect(parseComponents([seg('face', { id: 178 })]).items).toEqual(['[QQ表情:斜眼笑(id=178)]']);
    expect(parseComponents([seg('face', { id: 999 })]).items).toEqual(['[QQ表情:#999(id=999)]']);
  });
});

describe('ext-qq-sense parser file/card components', () => {
  it('accepts both underscore and compact flash/online file spellings', () => {
    const parsed = parseComponents([
      seg('flashtransfer', { name: '照片.zip' }),
      seg('flash_transfer', { name: '备份.zip' }),
      seg('onlinefile', { fileName: '共享.docx' }),
      seg('online_file', { fileName: '资料', isDir: true }),
    ]);
    expect(parsed.types).toEqual(['flash_transfer', 'online_file']);
    expect(parsed.items).toEqual([
      '[QQ闪传:照片.zip]',
      '[QQ闪传:备份.zip]',
      '[QQ在线文件:共享.docx]',
      '[QQ在线文件夹:资料]',
    ]);
  });

  it('reads miniapp fields from the nested d.data JSON instead of the outer segment', () => {
    const parsed = parseComponents([
      seg('miniapp', {
        data: JSON.stringify({
          title: '周末徒步',
          desc: '去山里',
          url: 'https://example.com/hiking',
        }),
      }),
    ]);
    expect(parsed.types).toEqual(['miniapp']);
    expect(parsed.items).toEqual(['[QQ小程序:周末徒步 去山里 https://example.com/hiking]']);
  });

  it('extracts share-card title/desc/url and Bilibili BVID from JSON cards', () => {
    const parsed = parseComponents([
      seg('json', {
        data: JSON.stringify({
          app: 'com.tencent.structmsg',
          meta: {
            news: {
              title: '视频标题',
              desc: '视频简介',
              jumpUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?spm=1',
            },
          },
        }),
      }),
    ]);
    expect(parsed.types).toEqual(['json']);
    expect(parsed.items[0]).toContain('视频标题');
    expect(parsed.items[0]).toContain('视频简介');
    expect(parsed.items[0]).toContain('https://www.bilibili.com/video/BV1xx411c7mD');
    expect(parsed.items[0]).toContain('BVID=BV1xx411c7mD');
  });

  it('recognizes a QQ contact card as a verified contact component', () => {
    const parsed = parseComponents([
      seg('json', {
        data: JSON.stringify({
          app: 'com.tencent.contact.lua',
          view: 'contact',
          meta: {
            contact: {
              nickname: '小明',
              tag: 'QQ号',
              jumpUrl: 'mqqapi://card/show_pslcard?card_type=person&uin=30003',
            },
          },
        }),
      }),
    ]);
    expect(parsed.types).toEqual(['contact']);
    expect(parsed.items).toEqual(['[QQ联系人名片:小明 qq=30003]']);
  });

  it('annotates a NapCat walletElement raw message as a red packet even without a wallet segment', () => {
    const raw = {
      post_type: 'message',
      message: [{ type: 'text', data: { text: '恭喜发财' } }],
      raw: { elements: [{ elementType: 9, walletElement: {} }] },
    };
    expect(hasWalletElement(raw)).toBe(true);
    const parsed = parseComponents([], { raw });
    expect(parsed.types).toEqual(['red_packet']);
    expect(parsed.items).toEqual(['[QQ红包:检测到QQ红包消息]']);
  });
});
