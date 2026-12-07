// 最小 lint 配置：只开"真能抓出 bug"的规则，避免一次性引入上千条风格告警。
// 依赖：eslint + typescript-eslint（均为 devDependencies，不进运行镜像）。
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'node_modules/**', 'public/**', 'dist/**', 'core/**', 'data/**', 'web/dist/**',
      'plugins/.copy-*/**', 'plugins/.cache/**',
      // 扩展页的构建产物（第三方 SPA 打包结果）与 node_modules 等价，不参与 lint。
      'plugins/ui/*.assets/**',
    ],
  },
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts', 'plugins/**/*.ts', 'tests/**/*.ts', 'web/src/**/*.{ts,tsx}', 'boot*.mjs', 'scripts/**/*.mjs'],
    rules: {
      // 类型逃逸：显式 any 视为错误（存量逐批清零）
      '@typescript-eslint/no-explicit-any': 'error',
      // 真正的缺陷类规则
      '@typescript-eslint/no-floating-promises': 'off', // 需要 type-aware，先关（见 HANDOFF 待办）
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-fallthrough': 'error',
      'no-self-assign': 'error',
      'no-constant-condition': ['error', { checkLoops: false }],
      'no-useless-catch': 'error',
      'no-unreachable-loop': 'error',
      'require-atomic-updates': 'off',
    },
  },
  {
    files: ['plugins/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        paths: ['node:child_process', 'child_process'].map((name) => ({
          name,
          message: '业务插件不得启动子进程，请使用内核提供的隔离执行服务。',
        })),
        patterns: [{
          group: ['@deepseek-ai/cordis', '**/src/**'],
          message: '业务插件的核心契约只能从 #kenshio/sdk 导入。',
        }],
      }],
    },
  },
  {
    files: ['tests/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
    },
  },
);
