import { describe, expect, test } from 'bun:test'
import { compareDumps, stripDump } from './scenario'

describe('stripDump', () => {
  const cases: Array<{ name: string; dump: string; kept: string[] }> = [
    { name: 'drops comment lines, indented ones too', dump: '--\n-- Name: a; Type: TABLE\n--\nCREATE TABLE a (\n    -- why\n    id integer\n);', kept: ['CREATE TABLE a (', '    id integer', ');'] },
    { name: 'drops the session SET lines and keeps a SET clause of a function', dump: "SET statement_timeout = 0;\nCREATE FUNCTION f() RETURNS void\n    SET search_path TO ''", kept: ['CREATE FUNCTION f() RETURNS void', "    SET search_path TO ''"] },
    { name: 'drops the lines whose key changes on every run', dump: '\\restrict abc\nCREATE SCHEMA s;\n\\unrestrict abc', kept: ['CREATE SCHEMA s;'] },
    { name: 'drops blank lines and trailing spaces', dump: 'CREATE SCHEMA s;  \n\n\nCREATE SCHEMA t;\n', kept: ['CREATE SCHEMA s;', 'CREATE SCHEMA t;'] },
    { name: 'keeps a line that only holds two dashes after code', dump: "SELECT '--';", kept: ["SELECT '--';"] },
  ]

  for (const { name, dump, kept } of cases) {
    test(name, () => {
      expect(stripDump(dump)).toEqual(kept)
    })
  }
})

describe('compareDumps', () => {
  test('finds nothing in equal schemas', () => {
    expect(compareDumps(['a', 'b'], ['a', 'b'])).toEqual([])
  })

  test('names what only one schema holds', () => {
    expect(compareDumps(['a', 'old'], ['a', 'new'])).toEqual(['schema dump: the upgraded project differs from a fresh one from line 2 (old | new); only upgraded: ["old"]; only fresh: ["new"]'])
  })

  test('finds the same lines in another order', () => {
    expect(compareDumps(['a', 'b'], ['b', 'a'])).toHaveLength(1)
  })
})
