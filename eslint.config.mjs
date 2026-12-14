import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import tseslint from 'typescript-eslint';

export default defineConfig([
  globalIgnores([
    'dist/**',
    'coverage/**',
    'node_modules/**',
    'legacy/**',
    '.ai/**',
    '_to_delete_before_publish/**',
    'tests/fixtures-local/**',
  ]),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      ...tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      // 项目有意在同文件内 colocate hooks / 纯函数与组件，关闭 fast-refresh 结构性告警。
      'react-refresh/only-export-components': 'off',
      // 服务端引擎输出解析需要匹配 ANSI 控制符与 \x00-\x1f 区间字符。
      'no-control-regex': 'off',
    },
  },
]);
