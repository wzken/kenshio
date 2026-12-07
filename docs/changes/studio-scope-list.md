# Studio 作用域列表读取

Studio 页面和扩展 iframe 的 `scopes` 请求统一经 `web/src/lib/studio-api.ts` 中的 `fetchScopes()` 读取 `GET /api/cognitive/scopes`。

| 输入 | 改动前 | 改动后 |
| --- | --- | --- |
| 有效列表或空数组 | 各页面分别读取，iframe 转发响应对象 | 页面取得数组，iframe 收到 `{ scopes }`。有效条目的顺序与元数据均保留。 |
| 部分条目的 `scopeKey` 缺失、类型错误或全为空白 | 表单过滤部分异常条目，其他调用方可保留这些条目 | 所有调用方过滤这些条目。 |
| 响应缺少 `scopes` 数组 | 部分页面按空列表处理，iframe 可转发成功 | 读取函数抛出格式错误，各页面走各自的失败处理，iframe 返回错误响应。 |
| 网络错误或 HTTP 503 | 页面和 iframe 各自处理请求错误 | 读取函数传播错误，iframe 返回错误响应。 |

此变更只涉及客户端读路径。回归用例见 `tests/studio/scopes-api.test.ts`，后端 503 契约见 `tests/studio/memory-api.test.ts`。
