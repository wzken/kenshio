import * as React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';

/**
 * 重建后旧包失效的自愈：`emptyOutDir` 会清掉旧 hash 资源，
 * 若用户浏览器还持有旧 index.html / 旧 chunk，懒加载视图会 404 → 白屏。
 * Vite 在动态 import 失败时派发 `vite:preloadError`，这里直接整页 reload 拿新入口。
 * 只在"同一会话里首次"重载，避免极端情况下循环刷新。
 */
const RELOAD_FLAG = 'kenshio_chunk_reload_at';
window.addEventListener('vite:preloadError', () => {
  try {
    const last = Number(sessionStorage.getItem(RELOAD_FLAG) || '0');
    if (Date.now() - last < 15_000) return;
    sessionStorage.setItem(RELOAD_FLAG, String(Date.now()));
  } catch {
    // sessionStorage 不可用时仍然重载一次（可能是隐私模式）
  }
  window.location.reload();
});

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
