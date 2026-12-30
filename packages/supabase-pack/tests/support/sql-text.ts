/** For repository checks that read SQL files: removing comments and reading function bodies without a database. */

export interface IFunctionBody {
  name: string
  body: string
}

/** A quoted literal or identifier is matched first, so a comment marker inside one is kept. */
const LITERAL_OR_COMMENT = /('(?:[^']|'')*'|"(?:[^"]|"")*")|--[^\n]*|\/\*[\s\S]*?\*\//g

/** The text of `sql` without its comments, those inside dollar-quoted bodies included. */
export function stripSqlComments(sql: string): string {
  return sql.replace(LITERAL_OR_COMMENT, (_match, literal: string | undefined) => literal ?? ' ')
}

/** Every function `sql` creates, with the text between its dollar quotes. Pass SQL without comments. */
export function readFunctionBodies(sql: string): IFunctionBody[] {
  const headers = /create\s+(?:or\s+replace\s+)?function\s+([\w.]+)\s*\([\s\S]*?\bas\s+(\$\w*\$)([\s\S]*?)\2/gi

  return [...sql.matchAll(headers)].map((match) => ({ name: match[1] ?? '', body: match[3] ?? '' }))
}
