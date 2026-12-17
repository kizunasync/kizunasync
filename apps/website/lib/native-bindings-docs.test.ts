/**
 * The UDL is a mirror kept by hand and no build step reads it, and the binding READMEs describe artefacts the packaging
 * scripts decide; both are compared with what they mirror.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listRepositoryFiles, REPO_ROOT } from './doc-code-blocks'
import { NUMBER_WORDS } from './markdown-tables'
import { readBalanced, splitTopLevel, stripCommentsAndStrings } from './source-text'

const FFI = 'crates/kizunasync-ffi'

const READMES = [`${FFI}/bindings/README.md`, `${FFI}/bindings/swift/README.md`, `${FFI}/bindings/kotlin/README.md`]

const SLICE_COUNT = /\b(one|two|three|four|five|\d+) slices\b/

const PLATFORMS = ['iOS device', 'iOS Simulator', 'macOS']

const XCFRAMEWORK_CLAIM = /(?:cargo:xcframework|KizunaSyncFfi\.xcframework)`? (?:builds|produces|writes|contains) (.*)$/

const ANDROID_ABI = /\b(arm64-v8a|armeabi-v7a|armeabi|x86_64|x86)\b/g

const read = (file: string): string => readFileSync(join(REPO_ROOT, file), 'utf8')

interface IMethod {
  name: string
  parameters: string[]
  isAsync: boolean
}

const sortByName = (methods: IMethod[]): IMethod[] => [...methods].sort((left, right) => left.name.localeCompare(right.name))

/** The methods of the `#[uniffi::export]` block, which bindgen reads; `new` is the constructor. */
function listExported(): IMethod[] {
  const source = stripCommentsAndStrings(read(`${FFI}/src/lib.rs`))
  const block = /#\[uniffi::export\]\s*impl KizunaSyncEngine \{/.exec(source)
  const body = block === null ? '' : (readBalanced(source, block.index + block[0].length - 1) ?? '')

  return [...body.matchAll(/\bpub (async )?fn (\w+)\(/g)]
    .filter((match) => match[2] !== 'new')
    .map((match) => ({
      name: match[2] ?? '',
      parameters: splitTopLevel(readBalanced(body, match.index + match[0].length - 1) ?? '')
        .filter((parameter) => parameter !== '&self')
        .map((parameter) => parameter.split(':')[0] ?? ''),
      isAsync: match[1] !== undefined,
    }))
}

function listDeclared(): IMethod[] {
  const source = stripCommentsAndStrings(read(`${FFI}/src/kizunasync.udl`))
  const body = /\ninterface KizunaSyncEngine \{([\s\S]*?)\n\};/.exec(source)?.[1] ?? ''

  return [...body.matchAll(/^\s*(?:\[([^\]]*)\]\s*)?[\w?<>]+ (\w+)\(([^)]*)\);/gm)].map((match) => ({
    name: match[2] ?? '',
    parameters: splitTopLevel(match[3] ?? '').map((parameter) => parameter.split(/\s+/).at(-1) ?? ''),
    isAsync: /\bAsync\b/.test(match[1] ?? ''),
  }))
}

/** The type names a binding declares, generated ones included, and the names of its Swift package targets. */
function listTypes(binding: 'swift' | 'kotlin'): Set<string> {
  const files = listRepositoryFiles([`${FFI}/bindings/${binding}/*.swift`, `${FFI}/bindings/${binding}/*.kt`])
  const declaration = /^[ \t]*(?:(?:public|open|final|data|sealed|enum|abstract|fun|indirect)[ \t]+)*(?:class|struct|enum|protocol|actor|interface|object|typealias)[ \t]+(\w+)|\bname: "(\w+)"/gm

  return new Set(files.flatMap((file) => [...read(file).matchAll(declaration)].map((match) => match[1] ?? match[2] ?? '')))
}

/** A sentence that says what `cargo:xcframework` builds gives the script's slice count or names every platform. */
function findSliceFaults(line: string, slices: number): string[] {
  const claims = line.split(/(?<=\.) /).map((sentence) => XCFRAMEWORK_CLAIM.exec(sentence)?.[1])

  return claims
    .filter((claim) => claim !== undefined)
    .filter((claim) => /slice|iOS|macOS/.test(claim))
    .filter((claim) => {
      const count = SLICE_COUNT.exec(claim)?.[1]
      const isCounted = count === String(slices) || count === NUMBER_WORDS[slices]

      return !isCounted && !PLATFORMS.every((platform) => claim.includes(platform))
    })
    .map((claim) => `claims ${claim}`)
}

/** A line that names one Android ABI names every ABI of the script and no other. */
function findAbiFaults(line: string, abis: string[]): string[] {
  const isAndroid = /arm64-v8a|\barmeabi\b|\bx86\b/.test(line) || (/\bx86_64\b/.test(line) && /Android|AAR|\.so\b/.test(line))
  const named = [...new Set([...line.matchAll(ANDROID_ABI)].map((match) => match[1] ?? ''))].sort()

  return !isAndroid || named.join() === abis.join() ? [] : [`names ${named.join()} and the script builds ${abis.join()}`]
}

describe('native bindings docs', () => {
  test('the UDL and the binding READMEs match the exported surface and the built artefacts', () => {
    const exported = listExported()
    const slices = [...read('scripts/build-xcframework.sh').matchAll(/^\s*-library /gm)].length
    const abis = [...read('scripts/build-android-aar.sh').matchAll(/ -t (\S+)/g)].map((match) => match[1] ?? '').sort()
    const counts = [...read(`${FFI}/bindings/README.md`).matchAll(/\b(\d+) methods\b|\bthose (\d+)\b/g)].map((match) => Number(match[1] ?? match[2]))
    const lines = [...READMES, 'docs/resources/native-packaging.md'].flatMap((file) => read(file).split('\n').map((line, index) => ({ at: `${file}:${index + 1}`, line })))
    const artefactFaults = lines.flatMap(({ at, line }) => [...findSliceFaults(line, slices), ...findAbiFaults(line, abis)].map((fault) => `${at} ${fault}`))
    const types = { swift: listTypes('swift'), kotlin: listTypes('kotlin') }
    const shared = new Set([...types.swift, ...types.kotlin])
    const unknownTypes = READMES.flatMap((file) => {
      const known = file.includes('/swift/') ? types.swift : file.includes('/kotlin/') ? types.kotlin : shared

      return [...read(file).matchAll(/`(KizunaSync\w*)/g)].map((match) => match[1] ?? '').filter((name) => !known.has(name)).map((name) => `${file}: ${name} is no type of that binding`)
    })

    expect(exported.length).toBeGreaterThan(20)
    expect(sortByName(listDeclared())).toEqual(sortByName(exported))
    expect(counts.length).toBeGreaterThan(0)
    expect(counts).toEqual(counts.map(() => exported.length))
    expect(slices).toBeGreaterThan(0)
    expect(abis.length).toBeGreaterThan(0)
    expect(lines.filter(({ line }) => XCFRAMEWORK_CLAIM.test(line)).length).toBeGreaterThan(0)
    expect(artefactFaults).toEqual([])
    expect(unknownTypes).toEqual([])
  })
})
