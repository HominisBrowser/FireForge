// SPDX-License-Identifier: EUPL-1.2
import eslint from '@eslint/js';
import eslintConfigPrettier from 'eslint-config-prettier';
import jsdoc from 'eslint-plugin-jsdoc';
import simpleImportSort from 'eslint-plugin-simple-import-sort';
import tseslint from 'typescript-eslint';

const jsToolingFiles = ['eslint.config.js', 'scripts/**/*.mjs'];

const sharedRules = {
  'no-throw-literal': 'error',
  // `Object.hasOwn` everywhere, not `Object.prototype.hasOwnProperty.call(...)`.
  'prefer-object-has-own': 'error',
  'prefer-const': 'error',
  'no-var': 'error',
  complexity: ['error', 25],
  // Past five positional parameters, take one options object.
  'max-params': ['error', 5],
  // A file is one cohesive unit and is never split to satisfy this number
  // (contributing/architecture.md). The ceiling only catches a module that
  // has stopped being one unit.
  'max-lines': ['error', { max: 1000, skipBlankLines: true, skipComments: true }],
  'max-lines-per-function': [
    'error',
    {
      max: 120,
      skipBlankLines: true,
      skipComments: true,
      IIFEs: true,
    },
  ],
  'simple-import-sort/imports': [
    'error',
    {
      groups: [['^\\u0000'], ['^node:'], ['^@?\\w'], ['^'], ['^\\.']],
    },
  ],
  'simple-import-sort/exports': 'error',
};

const testFiles = ['src/**/*.test.ts', 'src/testing/**/*.ts'];

// Patterns that are easy to write by hand and easy to get subtly wrong. Each
// message names the one helper that has them right.
const REGEX_ESCAPE =
  'Use `escapeRegExp` (src/kernel/text.ts): a class closed one bracket early escapes nothing.';
const EVERYWHERE = [
  {
    // `value.replace(/[metacharacters]/g, '\\$&')`; a shorter class serves another end.
    selector:
      'CallExpression[callee.property.name="replace"]' +
      String.raw`[arguments.0.regex.pattern=/^\[[.*+?^$\{}()|\\[\]]{6,}\]$/]` +
      String.raw`[arguments.1.value="\\$&"]`,
    message: REGEX_ESCAPE,
  },
  {
    selector: ':function[id.name=/^escapeReg(ex|exp|Exp)$/]',
    message: REGEX_ESCAPE,
  },
  {
    selector:
      'VariableDeclarator[id.name=/^escapeReg(ex|exp|Exp)$/][init.type=/FunctionExpression$/]',
    message: REGEX_ESCAPE,
  },
];
// Tests build and read malformed values on purpose, so these hold elsewhere only.
const PRODUCTION = [
  {
    // `X as unknown as Y` launders any type into any other.
    selector: 'TSAsExpression > TSAsExpression.expression',
    message:
      'No `as unknown as` chains: validate the value at its boundary with a schema ' +
      '(src/kernel/schema.ts) instead.',
  },
  ...[
    'ConditionalExpression[test.operator="instanceof"][test.right.name="Error"]' +
      '[consequent.property.name="message"]' +
      '[alternate.callee.name="String"][alternate.arguments.length=1]',
    'MemberExpression[property.name="message"][object.typeAnnotation.typeName.name="Error"]',
  ].map((selector) => ({
    selector,
    message:
      'Use `toError(error).message` (src/kernel/errors.ts): it keeps the `cause` chain and reads ' +
      'a thrown value that is no Error.',
  })),
  {
    selector:
      ':matches(TSAsExpression, TSAsExpression > TSUnionType) > ' +
      'TSTypeReference:matches([typeName.name="ErrnoException"], [typeName.right.name="ErrnoException"])',
    message:
      'Use `errnoCode(error)` (src/kernel/errors.ts): the cast does not check that there is a code.',
  },
  {
    // In the signature of an exported function; a generic bound and the body are free.
    selector:
      ':matches(ExportNamedDeclaration, ExportDefaultDeclaration,' +
      ' ExportNamedDeclaration > VariableDeclaration > VariableDeclarator)' +
      ' > :matches(:function, TSDeclareFunction) > :not(.body, .typeParameters)' +
      ' TSTypeReference[typeName.name="Record"]' +
      '[typeArguments.params.0.type="TSStringKeyword"][typeArguments.params.1.type="TSUnknownKeyword"]',
    message:
      '`Record<string, unknown>` tells callers nothing about the values: use `JsonObject` ' +
      '(src/kernel/json.ts), a type inferred from a schema, or a named type.',
  },
];

// The layering in contributing/architecture.md. Each module lists the modules
// it may import; everything else under src/ is refused.
const BASE = ['kernel', 'cli'];
const SHARED = [...BASE, 'config', 'git', 'diff', 'mozbuild', 'syntax'];
const FEATURE = [...SHARED, 'project'];
const MODULE_IMPORTS = {
  kernel: [],
  cli: ['kernel'],
  config: BASE,
  git: BASE,
  diff: BASE,
  mozbuild: BASE,
  syntax: ['kernel'],
  project: SHARED,
  engine: FEATURE,
  queue: [...FEATURE, 'engine'],
  source: [...FEATURE, 'engine'],
  lint: [...FEATURE, 'engine'],
  typecheck: [...FEATURE, 'engine', 'lint'],
  test: [...FEATURE, 'engine'],
  furnace: [...FEATURE, 'engine', 'tokens'],
  tokens: FEATURE,
  scenes: FEATURE,
  mode: [...FEATURE, 'engine', 'queue', 'source', 'lint', 'test', 'furnace'],
};
const ALL_MODULES = [...Object.keys(MODULE_IMPORTS), 'check', 'doctor', 'commands'];
MODULE_IMPORTS.check = ALL_MODULES.filter(
  (name) => !['check', 'doctor', 'commands'].includes(name)
);
MODULE_IMPORTS.doctor = ALL_MODULES.filter((name) => !['doctor', 'commands'].includes(name));
MODULE_IMPORTS.commands = ALL_MODULES.filter((name) => name !== 'commands');
// The fixtures may use every module; no production module may use them.
MODULE_IMPORTS.testing = ALL_MODULES;

const NODE_IO = ['node:fs', 'node:fs/promises', 'node:child_process', 'node:crypto'];

function layeringFor(moduleName, production) {
  const allowed = new Set([...MODULE_IMPORTS[moduleName], moduleName]);
  if (!production) allowed.add('testing');
  const patterns = [];
  const refused = [...ALL_MODULES, 'testing'].filter((name) => !allowed.has(name));
  if (refused.length > 0) {
    patterns.push({
      regex: `^(?:\\.\\./)+(?:${refused.join('|')})/`,
      message: `src/${moduleName} may import only: ${[...allowed].join(', ')} (contributing/architecture.md).`,
    });
  }
  const paths =
    production && moduleName !== 'kernel'
      ? NODE_IO.map((name) => ({
          name,
          message: 'File, process and hashing primitives live in src/kernel; use them.',
        }))
      : [];
  return { 'no-restricted-imports': ['error', { paths, patterns }] };
}

const layeringConfigs = [
  { files: ['src/testing/**/*.ts'], rules: layeringFor('testing', false) },
  ...ALL_MODULES.flatMap((moduleName) => [
    {
      files: [`src/${moduleName}/**/*.ts`],
      ignores: testFiles,
      rules: layeringFor(moduleName, true),
    },
    {
      files: [`src/${moduleName}/**/*.test.ts`],
      rules: layeringFor(moduleName, false),
    },
  ]),
];

const jsdocSourceFiles = ['src/**/*.ts'];

export default tseslint.config(
  {
    ignores: [
      'coverage/',
      'dist/',
      'node_modules/',
      // Real-shape Firefox files copied verbatim for tests to read. They are
      // data, not part of the TypeScript graph.
      'src/**/__fixtures__/',
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts'],
    plugins: {
      'simple-import-sort': simpleImportSort,
      jsdoc,
    },
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      ...sharedRules,
      'no-restricted-syntax': ['error', ...EVERYWHERE, ...PRODUCTION],
      // An empty block satisfies `jsdoc/require-jsdoc` and documents nothing.
      'jsdoc/no-blank-blocks': 'error',
      // `${String(n)}` inside a template literal is noise:
      // `restrict-template-expressions` allows numbers.
      '@typescript-eslint/no-unnecessary-type-conversion': 'error',
      '@typescript-eslint/no-useless-constructor': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/explicit-function-return-type': [
        'error',
        {
          allowExpressions: true,
        },
      ],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/restrict-template-expressions': [
        'error',
        {
          allowNumber: true,
        },
      ],
      'no-console': ['error', { allow: ['error'] }],
      // `process.exit` is only legal in bin/: the bin/** override below grants
      // the one legitimate caller. Setting process.exitCode stays legal everywhere.
      'no-restricted-properties': [
        'error',
        {
          object: 'process',
          property: 'exit',
          message:
            'Only bin/fireforge.ts may call process.exit(); set process.exitCode or throw a FireForgeError instead.',
        },
      ],
    },
  },
  {
    files: ['bin/**/*.ts'],
    rules: {
      'no-restricted-properties': 'off',
    },
  },
  ...layeringConfigs,
  {
    files: jsToolingFiles,
    ...tseslint.configs.disableTypeChecked,
    plugins: {
      'simple-import-sort': simpleImportSort,
    },
    languageOptions: {
      ...tseslint.configs.disableTypeChecked.languageOptions,
      sourceType: 'module',
      globals: {
        URL: 'readonly',
        console: 'readonly',
        process: 'readonly',
      },
    },
    rules: {
      ...sharedRules,
      ...tseslint.configs.disableTypeChecked.rules,
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/restrict-template-expressions': 'off',
      'max-lines': 'off',
      'max-lines-per-function': 'off',
      'no-console': 'off',
    },
  },
  {
    files: testFiles,
    rules: {
      'jsdoc/require-jsdoc': 'off',
      'max-lines': 'off',
      'max-lines-per-function': 'off',
      'no-restricted-syntax': ['error', ...EVERYWHERE],
    },
  },
  {
    files: jsdocSourceFiles,
    ignores: testFiles,
    settings: {
      jsdoc: {
        mode: 'typescript',
      },
    },
    rules: {
      // `check-param-names` catches an @param list that has drifted from the
      // signature. Destructured-property checking is off on purpose: options
      // bags document their fields on the type, not as `@param options.x`.
      'jsdoc/check-param-names': ['error', { checkDestructured: false, checkRestProperty: false }],
      // Cheap and independent: flags a documented @returns on a function that
      // returns nothing.
      'jsdoc/require-returns-check': 'error',
      'jsdoc/require-jsdoc': [
        'error',
        {
          publicOnly: {
            ancestorsOnly: true,
            esm: true,
          },
          require: {
            ClassDeclaration: false,
            FunctionDeclaration: true,
            MethodDefinition: false,
            ArrowFunctionExpression: false,
            FunctionExpression: false,
          },
        },
      ],
    },
  },
  eslintConfigPrettier
);
