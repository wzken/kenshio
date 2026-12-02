/**
 * 模型提供商页入口：保留原导出名，内部实现已拆到 `views/models/`。
 * App 的懒加载 import 不变。
 */
export { ModelsPage as ModelsView } from './models/ModelsPage';
export type { ModelsPageProps as ModelsViewProps } from './models/ModelsPage';
