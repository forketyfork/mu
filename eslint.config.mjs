import js from '@eslint/js';
import globals from 'globals';
import n from 'eslint-plugin-n';
import tseslint from 'typescript-eslint';

// Rules are chosen for the bugs they catch; formatting belongs to Prettier.
export default tseslint.config(
  { ignores: ['node_modules/', '.mu/', '.tmp/'] },
  {
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      parser: tseslint.parser,
      // Type information from tsconfig.json powers the promise rules below.
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
  },
  js.configs.recommended,
  {
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules: {
      // A rejected promise nobody awaits becomes an unhandled rejection, which ends a Node process.
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          allowForKnownSafeCalls: [
            { from: 'package', package: 'node:test', name: ['test', 'describe', 'it', 'suite'] },
          ],
        },
      ],
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      'array-callback-return': 'error',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-constructor-return': 'error',
      'no-new-wrappers': 'error',
      'no-self-compare': 'error',
      'no-sequences': 'error',
      'no-template-curly-in-string': 'error',
      'no-throw-literal': 'error',
      'no-unreachable-loop': 'error',
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
      'no-useless-concat': 'error',
      'no-var': 'error',
      'prefer-const': 'error',
      radix: 'error',
    },
  },
  {
    files: ['src/**', 'scripts/**', 'tests/**', '*.mjs'],
    ...n.configs['flat/recommended-module'],
    languageOptions: { ...n.configs['flat/recommended-module'].languageOptions, globals: globals.node },
    rules: {
      ...n.configs['flat/recommended-module'].rules,
      // eslint-plugin-n still marks node:sqlite experimental for the minimum supported Node version.
      'n/no-unsupported-features/node-builtins': ['error', { allowExperimental: true }],
      // The CLI, the service and the npm scripts end with an exit code on purpose; launchd reads the service's.
      'n/no-process-exit': 'off',
    },
  },
  {
    // A message of the user or an agent records the turn it was written in, which a direct send would leave out.
    files: ['src/**'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...['chat', 'this.chat'].map((object) => ({
          selector: `CallExpression[callee.property.name='send']${object === 'chat' ? "[callee.object.name='chat']" : "[callee.object.type='MemberExpression'][callee.object.property.name='chat']"}:not([arguments.0.value='system'])`,
          message:
            "Send a message of the user or an agent with sendAs in src/server.mjs, which records the turn it was written in; chat.send is for Mu's own notices, from 'system'.",
        })),
      ],
    },
  },
  {
    files: ['public/**'],
    languageOptions: { globals: globals.browser },
  },
  {
    // An async request handler in a test fake that throws fails the run as an unhandled rejection, which is the report wanted.
    files: ['tests/**'],
    rules: { '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { arguments: false } }] },
  },
  {
    // A wait that races a deadline fails when the machine is slow: what a test waits for takes as long as the machine needs.
    files: ['tests/*.test.mjs'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "VariableDeclarator[id.name=/^(end|deadline)$/] > BinaryExpression[operator='+'][left.callee.object.name='Date'][left.callee.property.name='now']",
          message:
            'Do not wait against a deadline: use until from tests/wait.mjs, which has none. The per-test timeout of the test scripts ends a wait that never finishes.',
        },
        {
          selector:
            "CallExpression[callee.object.name='t'][callee.property.name='after'] > ArrowFunctionExpression[body.type='CallExpression'][body.callee.name=/^rm(Sync)?$/]",
          message:
            'Do not remove a directory in a t.after hook: it runs before a hook registered later, so a server that still writes into the directory makes the removal fail with ENOTEMPTY. Register the directory with removeAtExit or shortTempDir from tests/isolation.mjs.',
        },
        {
          selector:
            "CallExpression[callee.property.name='split'][arguments.0.value='\n'] AwaitExpression CallExpression[callee.name='readFile']",
          message:
            'Read the lines that another process appends with readLines or readJsonLines from tests/lines.mjs: a plain read can end inside a line that is still being written.',
        },
        {
          selector: "CallExpression[callee.name='test'] > ObjectExpression > Property[key.name='timeout']",
          message:
            'Do not give a test a timeout of its own: the per-test timeout of the test scripts ends a test that hangs, and a shorter one fails it on a busy machine.',
        },
      ],
    },
  },
  {
    // The fixtures that tests share register their directories the same way.
    files: ['tests/*.mjs'],
    ignores: ['tests/*.test.mjs'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "CallExpression[callee.object.name='t'][callee.property.name='after'] > ArrowFunctionExpression[body.type='CallExpression'][body.callee.name=/^rm(Sync)?$/]",
          message:
            'Do not remove a directory in a t.after hook: it runs before a hook registered later, so a server that still writes into the directory makes the removal fail with ENOTEMPTY. Register the directory with removeAtExit or shortTempDir from tests/isolation.mjs.',
        },
      ],
    },
  },
  {
    // These tests feed shell syntax such as ${y//;/,} to the command parser.
    files: ['tests/tools.test.mjs'],
    rules: { 'no-template-curly-in-string': 'off' },
  },
);
