/// <reference types="bun" />
import { describe, expect, test } from 'bun:test'
import { readTokenSubject } from './token-subject'

describe('readTokenSubject', () => {
  test.each([
    '',
    'opaque',
    'a.b',
    'a.b.c.d',
    'eyJhbGciOiJIUzI1NiJ9.!!.c2ln',
    // payload: [1]
    'eyJhbGciOiJIUzI1NiJ9.WzFd.c2ln',
    // payload: {"sub":1}
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOjF9.c2ln',
    // payload: {"sub":""}
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIifQ.c2ln',
    // payload: {"role":"anon"}
    'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.c2ln',
    // payload: {"sub":"zoë-用户?>"} in the standard base64 alphabet, not base64url
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ6b8OrLeeUqOaItz8+In0.c2ln',
    // payload: a sub of the single byte 0xFF, which is not UTF-8
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiL_In0.c2ln',
  ])('a token without a readable subject has none: "%s"', (token) => {
    expect(readTokenSubject(token)).toBeNull()
  })

  test('reads a non-ASCII subject as UTF-8', () => {
    // payload: {"sub":"zoë-用户?>"}
    expect(readTokenSubject('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ6b8OrLeeUqOaItz8-In0.c2ln')).toBe('zoë-用户?>')
  })
})
