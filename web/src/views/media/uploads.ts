import type { MediaUploadOptions, MediaUploadResult } from '../../lib/studio-api.ts';
import { friendlyError, isApiStatus } from '../../lib/ui-errors.ts';
import type { ApiError } from '../../lib/utils.ts';

export interface UploadItem {
  file: File;
  state: 'waiting' | 'uploading' | 'saved' | 'failed' | 'invalid';
  message?: string;
  sha?: string;
}

export interface UploadQueue {
  options: MediaUploadOptions;
  items: UploadItem[];
}

export function prepareUploads(files: File[], options: MediaUploadOptions): UploadQueue {
  if (!options.scopeKey.trim() || options.scopeKey === 'all') throw new Error('请先选择具体会话或公共表情库。');
  if (!files.length || files.length > 100) throw new Error('一次请选择 1 至 100 个文件。');
  return { options: { ...options }, items: files.map((file): UploadItem => {
    const mime = file.type.toLowerCase();
    const image = mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|avif|heic|heif)$/i.test(file.name);
    const audio = mime.startsWith('audio/') || /\.(mp3|wav|ogg|oga|m4a|aac|flac|opus|amr|silk)$/i.test(file.name);
    if (!image && !audio) return { file, state: 'invalid', message: '仅支持图片和音频' };
    if (!file.size) return { file, state: 'invalid', message: '文件为空' };
    const limit = image ? 10 : 15;
    if (file.size > limit * 1024 * 1024) return { file, state: 'invalid', message: `超过 ${limit} MB` };
    return { file, state: 'waiting' };
  }) };
}

/** 一次只发一个文件；重试仍使用最初的范围、角色和打标设置。 */
export async function processUploads(
  queue: UploadQueue,
  upload: (file: File, options: MediaUploadOptions) => Promise<MediaUploadResult>,
  publish: (queue: UploadQueue) => void,
  current: () => boolean,
): Promise<UploadItem[]> {
  const items = queue.items.map((item): UploadItem => item.state === 'failed' ? { file: item.file, state: 'waiting' } : item);
  const update = (index: number, item: UploadItem) => {
    items[index] = item;
    publish({ ...queue, items: items.slice() });
  };
  publish({ ...queue, items: items.slice() });
  for (const [index, { file, state }] of items.entries()) {
    if (!current()) break;
    if (state !== 'waiting') continue;
    update(index, { file, state: 'uploading' });
    try {
      const result = await upload(file, queue.options);
      if (!current()) break;
      update(index, { file, state: 'saved', sha: result.asset.sha256,
        message: result.tagError || (result.enrichError ? '已入库，AI 打标失败，可在详情重试' : result.enriched ? '已入库并打标' : '已入库') });
    } catch (error) {
      if (!current()) break;
      const denied = isApiStatus(error, 401) || isApiStatus(error, 403);
      const sharedCopy = isApiStatus(error, 409) && (error as ApiError).data?.code === 'MEDIA_SHARED_COPY';
      update(index, { file, state: 'failed', message: sharedCopy
        ? '公共库已有群共享副本。请先撤回共享，再作为独立公共素材上传。' : friendlyError(error) });
      if (denied) {
        publish({ ...queue, items: items.map(item => item.state === 'waiting'
          ? { ...item, state: 'failed', message: '上传权限不足，未发送' } : item) });
        break;
      }
    }
  }
  return items.filter(item => item.state === 'saved');
}
