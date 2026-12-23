/**
 * SQL pack cursor codec against the TypeScript codec, a separate implementation
 * of the same grammar, on the tokens the two share: the pinned spellings, every
 * short string and generated cursors. SQL holds each number in a bigint, so it
 * refuses a token the TypeScript codec reads with a larger one.
 */

import { describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { encodeCursor, parseCursorToken, type TCursorToken } from '../../protocol/spec/cursor-token'
import { ACCEPTED_TOKENS, REFUSED_TOKENS, cursorTokenArbitrary, listStrings } from '../../protocol/spec/cursor-token-cases'
import { connectOrSkip } from './support/pg'
import { withSession } from './support/session'
import { closeAfterAll } from './support/transaction'

const BIGINT_MAX = 2n ** 63n - 1n
const TOKEN_SEED = 22071
const SHORT_ALPHABET = ['0', '1', '2', ':', '~', '.', '-']
const DECODERS = ['_cursor_start', '_cursor_high_water', '_cursor_holes']

/** What the three decoders answer for one token, and what the encoders spell from those answers. */
type TVerdict = { refused: string[]; start: string | null; highWater: string | null; holes: string[] | null; position: string | null; continuation: string | null }

const { db, reachable } = await connectOrSkip('cursor-token')

closeAfterAll(db)

const JUDGE = `
  create or replace function pg_temp.kz_judge(p_token text) returns jsonb language plpgsql as $$
  declare
    v_refused text[] := array[]::text[];
    v_start bigint;
    v_high_water bigint;
    v_holes bigint[];
    v_position text;
    v_continuation text;
  begin
    begin
      v_start := kizunasync._cursor_start(p_token);
    exception when others then
      v_refused := v_refused || '_cursor_start'::text;
    end;
    begin
      v_high_water := kizunasync._cursor_high_water(p_token);
    exception when others then
      v_refused := v_refused || '_cursor_high_water'::text;
    end;
    begin
      v_holes := kizunasync._cursor_holes(p_token);
    exception when others then
      v_refused := v_refused || '_cursor_holes'::text;
    end;
    if cardinality(v_refused) = 0 then
      v_position := kizunasync._encode_cursor(v_high_water, v_holes);
      if v_start is not null then
        v_continuation := kizunasync._encode_continuation(v_start, v_high_water);
      end if;
    end if;
    return jsonb_build_object('refused', to_jsonb(v_refused), 'start', v_start::text, 'highWater', v_high_water::text,
      'holes', to_jsonb(v_holes::text[]), 'position', v_position, 'continuation', v_continuation);
  end $$`

/** Every token's verdict, in one statement. */
async function judge(tokens: ReadonlyArray<string | null>): Promise<Array<{ token: string | null; verdict: TVerdict }>> {
  return withSession(async (conn) => {
    await conn.unsafe(JUDGE)

    return conn`
      select t.token, pg_temp.kz_judge(t.token) as verdict
      from jsonb_array_elements_text(${tokens}::jsonb) with ordinality as t(token, position)
      order by t.position`
  })
}

const fitsBigint = ({ start, highWater, holes }: TCursorToken): boolean => [start ?? 0n, highWater, ...holes].every((part) => part <= BIGINT_MAX)

/** True when SQL answers as the TypeScript codec does: the same refusal, or the same parts spelled back as the token. */
function agrees(token: string | null, verdict: TVerdict): boolean {
  const parsed = token === null ? null : parseCursorToken(token)

  if (parsed === null) {
    return verdict.refused.length === DECODERS.length
  }
  // The start decoder validates the whole token; the other two refuse only a number they convert.
  if (!fitsBigint(parsed)) {
    return verdict.refused.includes('_cursor_start')
  }
  const start = parsed.start?.toString() ?? null
  const reencoded = verdict.start === null ? verdict.position : `${verdict.start}:${verdict.position}`
  const continuation = parsed.start === null ? null : encodeCursor({ start: parsed.start, highWater: parsed.highWater, holes: [] })

  return (
    verdict.refused.length === 0 &&
    verdict.start === start &&
    verdict.highWater === parsed.highWater.toString() &&
    Bun.deepEquals(verdict.holes, parsed.holes.map(String)) &&
    reencoded === token &&
    verdict.continuation === continuation
  )
}

describe.skipIf(!reachable)('SQL cursor codec', () => {
  test('SQL and TypeScript judge every token alike within bigint, and SQL refuses the rest', async () => {
    const sampled = await fc.sample(cursorTokenArbitrary, { seed: TOKEN_SEED, numRuns: 1000 })
    const generated = sampled.map(parseCursorToken)
    const parsed = generated.filter((cursor) => cursor !== null)

    expect(ACCEPTED_TOKENS.filter((token) => parseCursorToken(token) === null)).toEqual([])
    expect(REFUSED_TOKENS.filter((token) => parseCursorToken(token) !== null)).toEqual([])
    expect(generated.length - parsed.length, 'refused tokens drawn').toBeGreaterThanOrEqual(10)
    expect(parsed.filter((cursor) => !fitsBigint(cursor)).length, 'numbers above bigint drawn').toBeGreaterThanOrEqual(10)
    expect(parsed.filter((cursor) => fitsBigint(cursor) && cursor.holes.length > 0).length, 'holes drawn').toBeGreaterThanOrEqual(10)
    expect(parsed.filter((cursor) => fitsBigint(cursor) && cursor.start !== null).length, 'starts drawn').toBeGreaterThanOrEqual(10)

    const tokens = [null, ...ACCEPTED_TOKENS, ...REFUSED_TOKENS, ...listStrings(SHORT_ALPHABET, 5), ...sampled]
    const verdicts = await judge(tokens)
    const wrong = verdicts.filter(({ token, verdict }) => !agrees(token, verdict))

    expect(verdicts.map(({ token }) => token)).toEqual(tokens)
    expect(wrong.slice(0, 5)).toEqual([])
  })
})
