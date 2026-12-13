import { describe, test } from 'bun:test'
import babelParser from '@babel/eslint-parser'
import { RuleTester } from 'eslint'

RuleTester.describe = describe
RuleTester.it = test

export const languageOptions = {
  parser: babelParser,
  ecmaVersion: 'latest',
  sourceType: 'module',
  parserOptions: {
    requireConfigFile: false,
    babelOptions: {
      presets: [['@babel/preset-typescript', { ignoreExtensions: true }]],
      plugins: [],
    },
  },
}
