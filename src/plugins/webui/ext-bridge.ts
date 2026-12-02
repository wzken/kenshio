export const EXT_BRIDGE_SCRIPT = `(() => {
  // 一次性 bridge nonce（F6）：由服务端在注入扩展页 HTML 时写入 <html data-bridge-nonce="...">。
  // 所有发往宿主（父控制台）的消息都携带它；宿主只转发携带同一 nonce 的消息。
  // iframe 自导航到外部页面后，外部页读不到上一个文档的 dataset，拿不到 nonce，
  // 于是无法继续伪造 bridge 请求（fail-closed）。
  const bridgeNonce = (document.documentElement && document.documentElement.dataset.bridgeNonce) || '';
  const pending = new Map();
  const sseHandlers = new Map();
  const ctxListeners = new Set();
  let reqSeq = 1;
  let currentContext = {
    theme: document.documentElement.dataset.theme || 'light',
    pluginName: document.documentElement.dataset.plugin || '',
  };
  let readyResolve;
  const readyPromise = new Promise((resolve) => { readyResolve = resolve; });

  function applyTheme(theme) {
    if (theme === 'dark' || theme === 'light') {
      document.documentElement.dataset.theme = theme;
      document.documentElement.classList.toggle('dark', theme === 'dark');
    }
  }

  function post(type, payload) {
    if (!bridgeNonce) return;
    window.parent.postMessage({ __kenshioBridge: true, type, ...payload, nonce: bridgeNonce }, '*');
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window.parent) return;
    const msg = ev.data;
    if (!msg || msg.__kenshioHost !== true) return;
    // 宿主回包也必须带同一个 nonce；缺失/不匹配一律丢弃（不打印、不回复）。
    if (!bridgeNonce || msg.nonce !== bridgeNonce) return;

    if (msg.type === 'context') {
      currentContext = { ...currentContext, ...(msg.context || {}) };
      applyTheme(currentContext.theme);
      if (readyResolve) {
        readyResolve(currentContext);
        readyResolve = null;
      }
      for (const fn of ctxListeners) {
        try { fn(currentContext); } catch (e) { console.error(e); }
      }
      return;
    }

    if (msg.type === 'response') {
      const slot = pending.get(msg.id);
      if (!slot) return;
      pending.delete(msg.id);
      if (msg.ok) slot.resolve(msg.data);
      else slot.reject(new Error(msg.error || 'Request failed'));
      return;
    }

    if (msg.type === 'sse') {
      const h = sseHandlers.get(msg.subId);
      if (!h) return;
      if (msg.event === 'open') h.onOpen && h.onOpen();
      else if (msg.event === 'error') h.onError && h.onError(new Error(msg.error || 'SSE error'));
      else if (msg.event === 'close') {
        h.onClose && h.onClose();
        sseHandlers.delete(msg.subId);
      } else {
        if (h.onEvent) h.onEvent(msg.event, msg.data);
        if (h.onMessage && msg.event === 'message') h.onMessage(msg.data);
      }
    }
  });

  function callHost(action, payload) {
    return new Promise((resolve, reject) => {
      const id = 'kb_' + Date.now() + '_' + (reqSeq++);
      pending.set(id, { resolve, reject });
      post(action, { id, ...payload });
    });
  }

  /**
   * 扩展页常把 Vue 响应式 Proxy（reactive/ref 数组）直接传给 bridge。
   * postMessage 的结构化克隆无法克隆 Proxy（DataCloneError，请求根本发不出去），
   * 因此统一在发送前做一次 JSON 往返，保证 payload 是纯数据（Date/undefined/函数
   * 按 JSON 语义处理；File 只走 uploadFile 的独立通道，不经过这里）。
   */
  function cloneJson(value) {
    if (value === undefined) return undefined;
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (e) {
      console.warn('[ext-bridge] payload 无法 JSON 序列化，将原样发送', e);
      return value;
    }
  }

  function buildQuery(params) {
    if (!params) return '';
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) qs.set(k, String(v));
    }
    const str = qs.toString();
    return str ? '?' + str : '';
  }

  /**
   * 页内异步弹窗（confirm / prompt 的替代实现）。
   *
   * 扩展页跑在严格 sandbox 的 iframe 里（allow-scripts allow-forms allow-downloads，
   * 不含 allow-modals），浏览器会静默忽略原生 window.confirm / window.prompt：
   * confirm 直接返回 false、prompt 直接返回 null，页面表现为"按钮点了没反应"。
   * 因此这里用 DOM 自建弹窗，形态与 plugins/ui/research.html 的页内弹窗一致。
   *
   * 硬约束：
   * - 所有文案一律 textContent 赋值，绝不拼 HTML 字符串（message 可能来自后端或用户输入）；
   * - 每次调用动态创建节点，关闭时移除监听、移除节点、恢复 body 滚动与触发元素焦点；
   * - 允许叠层：每个弹窗独立节点，Esc 只关闭最上层那一个。
   */
  function openBridgeDialog(spec) {
    return new Promise((resolve, reject) => {
      const body = document.body;
      if (!body) {
        // 极早期调用（document.body 尚未解析出来）时显式失败，避免返回假值被误当"用户取消"。
        reject(new Error('bridge dialog unavailable'));
        return;
      }
      const opts = spec || {};
      const isPrompt = opts.kind === 'prompt';
      const trigger = document.activeElement;
      const prevOverflow = body.style.overflow;
      let settled = false;

      const backdrop = document.createElement('div');
      backdrop.className = 'k-backdrop k-bridge-dialog';

      const modal = document.createElement('div');
      modal.className = 'k-modal';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      backdrop.appendChild(modal);

      const head = document.createElement('div');
      head.className = 'k-modal-head';
      const headText = document.createElement('div');
      const title = opts.title == null ? '' : String(opts.title);
      if (title) {
        const heading = document.createElement('h2');
        heading.className = 'k-card-title';
        heading.id = 'k-bridge-dialog-title-' + (reqSeq++);
        heading.textContent = title;
        headText.appendChild(heading);
        modal.setAttribute('aria-labelledby', heading.id);
      }
      head.appendChild(headText);

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'k-btn k-btn-ghost k-btn-icon';
      closeBtn.title = '关闭';
      closeBtn.setAttribute('aria-label', '关闭');
      closeBtn.textContent = '×';
      head.appendChild(closeBtn);
      modal.appendChild(head);

      const message = opts.message == null ? '' : String(opts.message);
      if (message) {
        const messageEl = document.createElement('p');
        messageEl.className = 'k-bridge-message';
        messageEl.textContent = message;
        modal.appendChild(messageEl);
      }
      // 无标题时用正文兜底做可访问名，保证 role=dialog 一定有名字。
      if (!title && message) modal.setAttribute('aria-label', message);

      let input = null;
      if (isPrompt) {
        input = document.createElement('input');
        input.type = 'text';
        input.className = 'k-bridge-input';
        input.value = opts.defaultValue == null ? '' : String(opts.defaultValue);
        if (opts.placeholder) input.placeholder = String(opts.placeholder);
        if (opts.title) input.setAttribute('aria-label', String(opts.title));
        modal.appendChild(input);
      }

      const footer = document.createElement('div');
      footer.className = 'k-row-between';
      const hintText = 'Esc 关闭';
      const requiredHint = '必填项，内容为空时无法提交';
      const hint = document.createElement('span');
      hint.className = 'k-bridge-hint';
      hint.textContent = isPrompt && opts.required === true ? requiredHint : hintText;
      const actions = document.createElement('div');
      actions.className = 'k-bridge-actions';

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'k-btn k-btn-outline';
      cancelBtn.textContent = opts.cancelText ? String(opts.cancelText) : '取消';

      const confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = opts.danger === true ? 'k-btn k-btn-danger' : 'k-btn k-btn-primary';
      confirmBtn.textContent = opts.confirmText ? String(opts.confirmText) : '确定';

      actions.appendChild(cancelBtn);
      actions.appendChild(confirmBtn);
      footer.appendChild(hint);
      footer.appendChild(actions);
      modal.appendChild(footer);

      function settle(value) {
        if (settled) return;
        settled = true;
        document.removeEventListener('keydown', onKeyDown, true);
        backdrop.removeEventListener('click', onClick);
        cancelBtn.removeEventListener('click', cancel);
        closeBtn.removeEventListener('click', cancel);
        confirmBtn.removeEventListener('click', submit);
        if (input) {
          input.removeEventListener('keydown', onInputKeyDown);
          input.removeEventListener('input', syncRequired);
        }
        if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
        body.style.overflow = prevOverflow;
        try {
          // 触发元素可能已随重渲染移除，焦点恢复失败不应影响结果。
          if (trigger && typeof trigger.focus === 'function') trigger.focus();
        } catch (e) { /* noop */ }
        resolve(value);
      }

      function cancel() {
        settle(isPrompt ? null : false);
      }

      function submit() {
        if (!isPrompt) {
          settle(true);
          return;
        }
        const value = input ? input.value : '';
        if (opts.required === true && value.trim() === '') {
          hint.textContent = requiredHint;
          if (input) input.focus();
          return;
        }
        settle(value);
      }

      function syncRequired() {
        if (!isPrompt || opts.required !== true || !input) return;
        const empty = input.value.trim() === '';
        confirmBtn.disabled = empty;
        hint.textContent = empty ? requiredHint : hintText;
      }

      function onInputKeyDown(ev) {
        // Enter = 确认；Shift+Enter 交给输入框默认行为（不处理）。
        if (ev.key !== 'Enter' || ev.shiftKey) return;
        ev.preventDefault();
        submit();
      }

      function onKeyDown(ev) {
        if (ev.key !== 'Escape') return;
        // 叠层时只关闭栈顶弹窗，避免一次 Esc 关掉所有。
        const layers = document.querySelectorAll('.k-backdrop.k-bridge-dialog');
        if (layers.length > 0 && layers[layers.length - 1] !== backdrop) return;
        ev.preventDefault();
        // 弹窗盖在页面上，Esc 不该继续触发页面自己的快捷键。
        ev.stopPropagation();
        cancel();
      }

      function onClick(ev) {
        if (ev.target !== backdrop) return;
        cancel();
      }

      cancelBtn.addEventListener('click', cancel);
      closeBtn.addEventListener('click', cancel);
      confirmBtn.addEventListener('click', submit);
      if (input) {
        input.addEventListener('keydown', onInputKeyDown);
        input.addEventListener('input', syncRequired);
      }
      backdrop.addEventListener('click', onClick);
      document.addEventListener('keydown', onKeyDown, true);

      body.appendChild(backdrop);
      body.style.overflow = 'hidden';
      syncRequired();
      if (input) {
        input.focus();
        if (typeof input.select === 'function') input.select();
      } else {
        confirmBtn.focus();
      }
    });
  }

  const bridge = {
    ready() { return readyPromise; },
    getContext() { return { ...currentContext }; },
    onContext(fn) {
      ctxListeners.add(fn);
      return () => ctxListeners.delete(fn);
    },
    /**
     * 页内异步确认框，替代在严格 sandbox iframe 里被静默拦截的 window.confirm。
     *
     * options: { title?, message, confirmText?, cancelText?, danger? }
     * - danger: true 时确认按钮用危险样式（删除 / 清空 / 拒绝类动作）；
     * - 返回 Promise<boolean>：确认 true；取消、Esc、点击遮罩、右上角关闭均为 false；
     * - 文案全部走 textContent，message 可以安全携带后端返回的任意字符；
     * - document.body 尚不存在时 reject(new Error('bridge dialog unavailable'))，
     *   不会用 false 冒充"用户取消"。
     */
    confirm(options) {
      const opts = options || {};
      return openBridgeDialog({
        kind: 'confirm',
        title: opts.title,
        message: opts.message,
        confirmText: opts.confirmText,
        cancelText: opts.cancelText,
        danger: opts.danger === true,
      });
    },
    /**
     * 页内异步输入框，替代 window.prompt。
     *
     * options: { title?, message?, placeholder?, defaultValue?, required? }
     * - required: true 时输入为空不关闭：确认按钮禁用并显示必填提示（Enter 也不放行）；
     * - 输入框内 Enter = 确认，Shift+Enter 不拦截；
     * - 返回 Promise<string|null>：确认返回输入框原始字符串（不 trim），
     *   取消、Esc、点击遮罩、右上角关闭均为 null。
     */
    prompt(options) {
      const opts = options || {};
      return openBridgeDialog({
        kind: 'prompt',
        title: opts.title,
        message: opts.message,
        placeholder: opts.placeholder,
        defaultValue: opts.defaultValue,
        required: opts.required === true,
      });
    },
    /**
     * 安全跨页导航：通知宿主切换到认知中心 / 媒体库。
     *
     * payload: { tab: 'cognitive' | 'media', lens?: 'space' | 'flow' | 'wm', scopeKey?, atomId? }
     * 宿主只接受同源 iframe + 同一 nonce + 白名单字段；非法字段在这里先过滤，绝不透传。
     * 返回 boolean 表示请求是否已发出（没拿到 nonce 时 fail-closed）。
     */
    navigate(target) {
      if (!bridgeNonce) return false;
      const input = target || {};
      if (input.tab !== 'cognitive' && input.tab !== 'media') return false;
      const payload = { tab: input.tab };
      if (input.lens === 'space' || input.lens === 'flow' || input.lens === 'wm') {
        payload.lens = input.lens;
      }
      if (typeof input.scopeKey === 'string' && /^[A-Za-z0-9_-]+:(?:group|private):[A-Za-z0-9_.:@-]+$/.test(input.scopeKey)) {
        payload.scopeKey = input.scopeKey;
      }
      if (typeof input.atomId === 'string' && /^[A-Za-z0-9_.:@-]{1,128}$/.test(input.atomId)) {
        payload.atomId = input.atomId;
      }
      window.parent.postMessage({ __kenshioBridge: true, type: 'kenshio:navigate', payload, nonce: bridgeNonce }, '*');
      return true;
    },
    apiRequest(method, subPath, body, params) {
      const cleanPath = String(subPath || '').replace(/^\\/+/, '') + buildQuery(params);
      return callHost('api', { method: method.toUpperCase(), subPath: cleanPath, body: cloneJson(body) });
    },
    apiGet(subPath, params) {
      return this.apiRequest('GET', subPath, undefined, params);
    },
    apiPost(subPath, body, params) {
      return this.apiRequest('POST', subPath, body, params);
    },
    apiDelete(subPath, params) {
      return this.apiRequest('DELETE', subPath, undefined, params);
    },
    /** 读取当前插件配置与可选模型（宿主代取主控制台 API）。 */
    /** 读取主控制台已授权的认知作用域（复用 GET /api/cognitive/scopes，不新增插件路由）。 */
    listScopes() { return callHost('scopes', {}); },
    getPluginConfig() {
      return callHost('plugin_config', {});
    },
    /** 保存当前插件配置的局部字段（宿主合并后写回，会触发热重载）。 */
    savePluginConfig(patch) {
      return callHost('plugin_config_save', { patch: cloneJson(patch) });
    },
    upload(subPath, payload) {
      const cleanPath = String(subPath || '').replace(/^\\/+/, '');
      return callHost('api', { method: 'POST', subPath: cleanPath, body: cloneJson(payload) });
    },
    uploadFile(subPath, file) {
      const cleanPath = String(subPath || '').replace(/^\\/+/, '');
      return callHost('upload', { subPath: cleanPath, file });
    },
    download(subPath, filename) {
      const cleanPath = String(subPath || '').replace(/^\\/+/, '');
      return callHost('download', { subPath: cleanPath, filename });
    },
    subscribeSSE(subPath, handlers, params) {
      const subId = 'sse_' + Date.now() + '_' + (reqSeq++);
      const cleanPath = String(subPath || '').replace(/^\\/+/, '') + buildQuery(params);
      sseHandlers.set(subId, handlers || {});
      post('sse_open', { subId, subPath: cleanPath });
      return subId;
    },
    unsubscribeSSE(subId) {
      sseHandlers.delete(subId);
      post('sse_close', { subId });
    },
  };

  window.KenshioBridge = bridge;
  applyTheme(currentContext.theme);
  post('ready', {});
})();
`;

/**
 * 把主题、插件名与一次性 bridge nonce 注入扩展页 HTML，并补齐 `/theme.css`、`/ext-bridge.js`。
 *
 * `bridgeNonce` 只允许十六进制/URL 安全字符（服务端签发的是 randomBytes().toString('hex')）；
 * 为空时不写 data-bridge-nonce —— 此时 ext-bridge 脚本会 fail-closed（所有消息不带 nonce），
 * 宿主不会响应，属于异常路径而非兼容路径。
 */
export function injectBridgeIntoHtml(
  rawHtml: string,
  pluginName: string,
  theme: 'light' | 'dark',
  bridgeNonce?: string,
): string {
  const safeTheme = theme === 'dark' ? 'dark' : 'light';
  const safePlugin = pluginName.replace(/[^a-zA-Z0-9_-]/g, '');
  const safeNonce = String(bridgeNonce ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
  const nonceAttr = safeNonce ? ` data-bridge-nonce="${safeNonce}"` : '';
  const htmlAttrs = ` data-theme="${safeTheme}" data-plugin="${safePlugin}"${nonceAttr}`;
  let html = rawHtml;

  if (/<html\b[^>]*>/i.test(html)) {
    html = html.replace(/<html\b([^>]*)>/i, (full, attrs: string) => {
      if (!safeNonce) {
        if (/data-theme=/i.test(attrs)) return full;
        return `<html${attrs} data-theme="${safeTheme}" data-plugin="${safePlugin}">`;
      }
      // 页面自带同名属性时以服务端注入值覆盖（含单引号/无引号写法），避免页面侧伪造 nonce 绑定。
      const cleanAttrs = attrs.replace(
        /\sdata-bridge-nonce\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi,
        '',
      );
      const themeAttr = /data-theme=/i.test(cleanAttrs) ? '' : ` data-theme="${safeTheme}"`;
      const pluginAttr = /data-plugin=/i.test(cleanAttrs) ? '' : ` data-plugin="${safePlugin}"`;
      return `<html${cleanAttrs}${themeAttr}${pluginAttr}${nonceAttr}>`;
    });
  } else {
    html = `<!doctype html><html${htmlAttrs}><head><meta charset="utf-8"></head><body>${html}</body></html>`;
  }

  const tags: string[] = [];
  if (!html.includes('/theme.css')) {
    tags.push('<link rel="stylesheet" href="/theme.css">');
  }
  if (!html.includes('/ext-bridge.js')) {
    tags.push('<script src="/ext-bridge.js"></script>');
  }
  if (tags.length > 0) {
    if (/<\/head>/i.test(html)) {
      html = html.replace(/<\/head>/i, `  ${tags.join('\n  ')}\n</head>`);
    } else if (/<body\b[^>]*>/i.test(html)) {
      html = html.replace(/<body\b[^>]*>/i, (m) => `${m}\n${tags.join('\n')}`);
    } else {
      html = `${tags.join('\n')}\n${html}`;
    }
  }
  return html;
}

export const EXT_IFRAME_SECURITY_HEADERS: Record<string, string> = {
  'Content-Type': 'text/html; charset=utf-8',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy': "frame-ancestors 'self'; object-src 'none'; base-uri 'self'",
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};
