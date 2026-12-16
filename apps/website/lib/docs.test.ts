import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DOC_GROUPS, DOCS, absoluteDocLinks, docsForNav, resolveDocHref } from './docs-registry'
import { FIXED_REFERENCE_SLUGS, REFERENCE_LIBRARIES, REFERENCE_PAGE_KINDS, REFERENCE_SECTIONS, SHARED_REFERENCE_SLUGS, findReferenceLibrary, findReferencePage, referenceHref, referencePageFile } from './reference-registry'
import { adjacentDocs, getDocsNavEntries, parseDocSource, readLibraryVersion } from './docs'
import { readNativeArtifacts } from './native-artifacts'
import { SITE_URL } from './site'
import { collectMarkdownAnchors, listProseLines, listTextSources, listTrackedFiles, readRepoFile } from './repo-files'
import { createRouteResolver } from './site-routes'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

const toRepoPath = (path: string): string => relative(REPO_ROOT, path).split(sep).join('/')

function markdownFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)

    if (entry.isDirectory()) {
      return markdownFiles(path)
    }
    return entry.isFile() && entry.name.endsWith('.md') ? [path] : []
  })
}

interface IMarkdownLink {
  href: string
  line: number
}

function markdownLinks(source: string): IMarkdownLink[] {
  const links: IMarkdownLink[] = []
  let inFence = false

  for (const [index, line] of source.split('\n').entries()) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) {
      continue
    }

    const pattern = /!?\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g

    for (const match of line.matchAll(pattern)) {
      const href = match[1] ?? match[2]

      if (href !== undefined && href.length > 0) {
        links.push({ href, line: index + 1 })
      }
    }
  }
  return links
}

function localPathFromHref(href: string): string | null {
  if (href.startsWith('#') || href.startsWith('/') || /^[a-z][a-z\d+.-]*:/i.test(href)) {
    return null
  }
  const withoutFragment = href.split('#', 1)[0] ?? ''
  const withoutQuery = withoutFragment.split('?', 1)[0] ?? ''

  if (withoutQuery.length === 0) {
    return null
  }
  try {
    return decodeURIComponent(withoutQuery)
  } catch {
    return withoutQuery
  }
}

function decodedFragment(href: string): string | null {
  const marker = href.indexOf('#')

  if (marker < 0 || marker === href.length - 1) {
    return null
  }
  const fragment = href.slice(marker + 1)

  try {
    return decodeURIComponent(fragment)
  } catch {
    return fragment
  }
}

describe('parseDocSource', () => {
  test('extracts and normalizes the frontmatter status', () => {
    assert.deepEqual(parseDocSource('---\nstatus: Beta\n---\n# Title\n'), {
      content: '# Title\n',
      status: 'beta',
    })
  })

  test('keeps documents without frontmatter unchanged', () => {
    assert.deepEqual(parseDocSource('# Title\n'), { content: '# Title\n' })
  })
})
describe('public documentation registry', () => {
  test('uses unique, valid entries whose files exist', () => {
    assert.equal(new Set(DOCS.map((doc) => doc.slug)).size, DOCS.length, 'duplicate documentation slug')
    assert.equal(new Set(DOCS.map((doc) => doc.file)).size, DOCS.length, 'duplicate documentation file')

    for (const doc of DOCS) {
      assert.match(doc.slug, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, `invalid slug: ${doc.slug}`)
      assert.ok(DOC_GROUPS.some((group) => group === doc.group), `unknown group for ${doc.file}: ${doc.group}`)
      assert.ok(doc.title.trim().length > 0, `missing title: ${doc.file}`)
      assert.ok(doc.description.trim().length > 0, `missing description: ${doc.file}`)
      assert.ok(existsSync(join(REPO_ROOT, doc.file)), `registered file does not exist: ${doc.file}`)
      assert.ok(
        doc.file === 'GOVERNANCE.md' || doc.file.startsWith('docs/'),
        `registered file is outside the public documentation boundary: ${doc.file}`,
      )
    }
  })

  test('registers every public Markdown file exactly once', () => {
    const publicMarkdown = markdownFiles(join(REPO_ROOT, 'docs')).map(toRepoPath)

    publicMarkdown.push('GOVERNANCE.md')

    const registered = [
      ...DOCS.map((doc) => doc.file),
      ...REFERENCE_LIBRARIES.flatMap((library) =>
        library.pages.map((page) => referencePageFile(library.id, page.slug)),
      ),
    ]

    assert.deepEqual(
      [...registered].sort(),
      publicMarkdown.sort(),
      'docs-registry plus reference trees must be a bijection with public Markdown under docs/ plus GOVERNANCE.md',
    )
  })

  test('reader-run kizunasync commands never use the cargo debug binary', () => {
    const banned = [/target\/debug\/kizunasync\b/, /cargo build -p kizunasync-cli/]
    const files = [...DOCS.map((doc) => doc.file), 'README.md']

    for (const file of files) {
      const source = readFileSync(join(REPO_ROOT, file), 'utf8')

      for (const pattern of banned) {
        assert.equal(
          pattern.test(source),
          false,
          `${file} must invoke kizunasync through npx / pnpm dlx / yarn dlx / bunx, not ${pattern}`,
        )
      }
    }
  })

  test('pages that tell the reader to run bun install also link the Bun install guide', () => {
    const files = [...DOCS.map((doc) => doc.file), 'README.md']

    for (const file of files) {
      const source = readFileSync(join(REPO_ROOT, file), 'utf8')

      if (!/\bbun install\b/.test(source)) {
        continue
      }
      assert.match(
        source,
        /https:\/\/bun\.sh\/docs\/installation/,
        `${file} tells the reader to run bun install but does not link https://bun.sh/docs/installation`,
      )
    }
  })

  test('shared how-to framework tabs include Swift and Kotlin', () => {
    const files = [
      'docs/sync/offline-writes.md',
      'docs/attachments/media-and-attachments.md',
      'docs/sync/validate-writes.md',
    ]

    for (const file of files) {
      const source = readFileSync(join(REPO_ROOT, file), 'utf8')

      assert.match(source, /tab=Swift\b/, `${file} must include a Swift framework tab`)
      assert.match(source, /tab=Kotlin\b/, `${file} must include a Kotlin framework tab`)
    }
  })

  test('uses the product-area documentation groups', () => {
    assert.deepEqual([...DOC_GROUPS], ['Getting started', 'Sync', 'Attachments', 'CLI & provisioning', 'Testing & operations', 'Reference', 'Resources'])
    assert.ok(DOCS.some((doc) => doc.slug === 'playground'))
    assert.ok(DOCS.some((doc) => doc.slug === 'contribute'))
  })

  test('agent-setup is registered but hidden from reader nav', () => {
    const agent = DOCS.find((doc) => doc.slug === 'agent-setup')

    assert.ok(agent !== undefined)
    assert.equal(agent?.navHidden, true)
    assert.ok(!docsForNav(DOCS).some((doc) => doc.slug === 'agent-setup'))
    assert.ok(!getDocsNavEntries().some((doc) => doc.slug === 'agent-setup'))
    assert.equal(adjacentDocs('how-kizuna-works').next?.slug, 'playground')
  })

  test('page title, H1, and registry title are the same string', () => {
    const allowedDocTypes = new Set(['tutorial', 'how-to', 'concept', 'reference'])

    for (const doc of DOCS) {
      const source = readFileSync(join(REPO_ROOT, doc.file), 'utf8')
      const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source)

      assert.ok(match !== null, `missing frontmatter: ${doc.file}`)
      const frontmatter = match[1] ?? ''
      const rawTitle = /^title:\s*(.+)$/m.exec(frontmatter)?.[1]?.trim()

      assert.ok(rawTitle !== undefined, `missing YAML title: ${doc.file}`)
      const yamlTitle = rawTitle.replace(/^["']|["']$/g, '')

      assert.equal(yamlTitle, doc.title, `YAML title must match registry title: ${doc.file}`)
      const body = source.slice(match[0].length)
      const heading = /^# (.+)$/m.exec(body)?.[1]

      assert.equal(heading, doc.title, `H1 must match registry title: ${doc.file}`)
      const docType = /^docType:\s*(.+)$/m.exec(frontmatter)?.[1]?.trim()

      assert.ok(
        docType !== undefined && allowedDocTypes.has(docType),
        `docType must be tutorial, how-to, concept, or reference: ${doc.file} (${docType})`,
      )
    }
  })

  test('closing headings follow the group and docType contract', () => {
    for (const doc of DOCS) {
      if (doc.file === 'GOVERNANCE.md') {
        continue
      }
      const source = readFileSync(join(REPO_ROOT, doc.file), 'utf8')
      const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source)
      const docType = /^docType:\s*(.+)$/m.exec(match?.[1] ?? '')?.[1]?.trim()
      const expected =
        doc.group === 'Getting started' || docType === 'how-to' || docType === 'tutorial'
          ? '## Next steps'
          : doc.group === 'Reference'
            ? '## Related reference'
            : '## Related pages'
      const closings = [...source.matchAll(/^## (Next steps|Related pages|Related reference)\s*$/gm)]

      assert.ok(closings.length > 0, `missing closing heading: ${doc.file}`)
      const last = closings[closings.length - 1]

      assert.equal(`## ${last?.[1]}`, expected, `wrong closing heading: ${doc.file}`)
    }
  })

  test('registry includes repository layout and native API pages', () => {
    const slugs = new Set(DOCS.map((doc) => doc.slug))

    assert.ok(slugs.has('repository-layout'), 'docs-registry must include repository-layout')
    assert.ok(REFERENCE_LIBRARIES.some((library) => library.id === 'swift'), 'reference registry must include swift')
  })

  test('hero frameworks include Swift, Kotlin, and Vanilla', () => {
    const source = readFileSync(join(REPO_ROOT, 'apps/website/lib/frameworks.ts'), 'utf8')

    assert.match(source, /label: 'Swift'/)
    assert.match(source, /label: 'Kotlin'/)
    assert.match(source, /label: 'Vanilla'/)
  })

  test('marketing copy never tells readers to build kizunasync-cli', () => {
    const files = [
      'apps/website/app/page.tsx',
      'apps/website/app/llms.txt/route.ts',
      'apps/website/app/llms-full.txt/route.ts',
    ]

    for (const file of files) {
      const source = readFileSync(join(REPO_ROOT, file), 'utf8')

      assert.equal(
        /Build kizunasync-cli|cargo build -p kizunasync-cli/.test(source),
        false,
        `${file} must invoke kizunasync through package-manager runners`,
      )
    }
  })

  test('the upgrade guide is available from the agent index and Expo guides use the current engine', () => {
    const index = readFileSync(join(REPO_ROOT, 'apps/website/app/llms.txt/route.ts'), 'utf8')

    assert.match(index, /\/docs\/turso-migration/)

    for (const file of [
      'docs/getting-started/how-kizuna-works.md',
      'docs/resources/faq.md',
      'docs/reference/javascript/create-web-worker-driver.md',
      'docs/reference/expo/rust-engine.md',
      'packages/web/README.md',
    ]) {
      const source = readFileSync(join(REPO_ROOT, file), 'utf8')

      assert.match(source, /Turso/, file)
      assert.doesNotMatch(source, /(?:over expo-sqlite|`expo-sqlite` driver)/i, file)
    }
  })

  test('expo guide documents UniFFI and Expo Modules API 2.0', () => {
    const source = readFileSync(join(REPO_ROOT, 'docs/getting-started/expo.md'), 'utf8')

    assert.match(source, /Expo Modules API 2.0 host inside `kizunasync`/)
    assert.match(source, /UniFFI/)
  })

  test('vite guide states the Rust-in-worker browser engine', () => {
    const source = readFileSync(join(REPO_ROOT, 'docs/getting-started/vite.md'), 'utf8')

    assert.match(source, /Rust engine/)
    assert.match(source, /worker/)
  })
})

describe('public documentation links', () => {
  test('resolve to repository targets and never expose maintainer plans', () => {
    const docsByFile = new Map(DOCS.map((doc) => [doc.file, doc]))
    const docsBySlug = new Map(DOCS.map((doc) => [doc.slug, doc]))
    const linkSources = [
      ...DOCS.map((doc) => ({ file: doc.file, renderedInSite: true })),
      ...REFERENCE_LIBRARIES.flatMap((library) =>
        library.pages.map((page) => ({
          file: referencePageFile(library.id, page.slug),
          renderedInSite: true,
        })),
      ),
      { file: 'README.md', renderedInSite: false },
      { file: 'packages/kizunasync/README.md', renderedInSite: false },
    ]

    for (const sourceDoc of linkSources) {
      const sourcePath = join(REPO_ROOT, sourceDoc.file)
      const source = readFileSync(sourcePath, 'utf8')

      for (const link of markdownLinks(source)) {
        const context = `${sourceDoc.file}:${link.line} -> ${link.href}`

        if (link.href.startsWith('/docs/images/')) {
          assert.ok(
            existsSync(join(REPO_ROOT, 'apps/website/public', link.href.slice(1))),
            `missing public documentation image: ${context}`,
          )
          continue
        }
        const publicPath = link.href.replace(/^https:\/\/kizunasync\.com\//, '/')

        if (publicPath.startsWith('/docs/')) {
          const route = publicPath.split(/[?#]/, 1)[0] ?? ''
          const slugPath = route.slice('/docs/'.length)
          const referenceMatch = /^reference\/([a-z]+)\/([a-z0-9-]+)$/.exec(slugPath)

          if (referenceMatch !== null) {
            const found = findReferencePage(referenceMatch[1] ?? '', referenceMatch[2] ?? '')

            assert.ok(found !== undefined, `unknown public documentation route: ${context}`)
            const fragment = decodedFragment(link.href)

            if (fragment !== null && found !== undefined) {
              const file = referencePageFile(found.library.id, found.page.slug)

              assert.ok(
                collectMarkdownAnchors(readFileSync(join(REPO_ROOT, file), 'utf8')).has(fragment),
                `missing public documentation route anchor: ${context}`,
              )
            }
            continue
          }
          const targetDoc = docsBySlug.get(slugPath)

          assert.ok(targetDoc !== undefined, `unknown public documentation route: ${context}`)
          const fragment = decodedFragment(link.href)

          if (fragment !== null && targetDoc !== undefined) {
            assert.ok(
              collectMarkdownAnchors(readFileSync(join(REPO_ROOT, targetDoc.file), 'utf8')).has(fragment),
              `missing public documentation route anchor: ${context}`,
            )
          }
          continue
        }

        const localPath = localPathFromHref(link.href)

        if (localPath === null) {
          continue
        }

        const targetPath = resolve(dirname(sourcePath), localPath)
        const targetFile = toRepoPath(targetPath)

        assert.ok(existsSync(targetPath), `broken local documentation link: ${context}`)

        const targetDoc = docsByFile.get(targetFile)
        const referenceRoute = /^docs\/reference\/([a-z]+)\/([a-z0-9-]+)\.md$/.exec(targetFile)

        if (sourceDoc.renderedInSite && (targetDoc !== undefined || referenceRoute !== null)) {
          const resolved = resolveDocHref(link.href, sourceDoc.file)
          const anchor = link.href.includes('#') ? `#${link.href.split('#').slice(1).join('#')}` : ''
          const expected =
            targetDoc !== undefined
              ? `/docs/${targetDoc.slug}${anchor}`
              : `/docs/reference/${referenceRoute?.[1]}/${referenceRoute?.[2]}${anchor}`

          assert.equal(
            resolved,
            expected,
            `registered documentation link does not resolve in-site: ${context}`,
          )
        }
      }
    }
  })
})


describe('client reference registry', () => {
  const METHOD_H2_ORDER = ['Examples', 'Parameters', 'Returns', 'Errors', 'Notes', 'Related reference']
  const INITIALIZING_H2_ORDER = [
    'Examples',
    'Parameters',
    'Returns',
    'Errors',
    'Notes',
    'Next steps',
    'Related reference',
  ]
  const INTRODUCTION_H2S = ['Version', 'What this reference covers', 'What Supabase covers', 'Related reference']

  function h2s(markdown: string): string[] {
    const out: string[] = []
    let inFence = false

    for (const line of markdown.split('\n')) {
      if (/^\s*(?:```|~~~)/.test(line)) {
        inFence = !inFence
        continue
      }
      const match = inFence ? null : /^## (.+?)\s*$/.exec(line)

      if (match?.[1] !== undefined) {
        out.push(match[1])
      }
    }
    return out
  }

  function frontmatterOf(source: string): { frontmatter: string; body: string } {
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source)

    assert.ok(match !== null, 'missing frontmatter')

    return { frontmatter: match[1] ?? '', body: source.slice(match[0].length) }
  }

  test('libraries are unique, start with the fixed trio, and use valid slugs, kinds, and sections', () => {
    assert.equal(new Set(REFERENCE_LIBRARIES.map((library) => library.id)).size, REFERENCE_LIBRARIES.length)

    for (const library of REFERENCE_LIBRARIES) {
      assert.match(library.id, /^[a-z]+$/)
      assert.deepEqual(library.pages.slice(0, 3).map((page) => page.slug), [...FIXED_REFERENCE_SLUGS], library.id)
      assert.equal(new Set(library.pages.map((page) => page.slug)).size, library.pages.length, `duplicate slug in ${library.id}`)

      for (const page of library.pages) {
        assert.match(page.slug, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, `${library.id}/${page.slug}`)
        assert.ok((REFERENCE_PAGE_KINDS as readonly string[]).includes(page.kind), `${library.id}/${page.slug} kind`)
        assert.ok(page.section === undefined || (REFERENCE_SECTIONS as readonly string[]).includes(page.section), `${library.id}/${page.slug} section`)
        assert.ok(!/[`()]/.test(page.title), `title is a task phrase, not a call: ${library.id}/${page.slug}`)
        assert.ok(existsSync(join(REPO_ROOT, referencePageFile(library.id, page.slug))), `missing ${referencePageFile(library.id, page.slug)}`)
      }
    }
  })

  test('swift and kotlin trees mirror each other and share the common slugs with javascript', () => {
    const byId = new Map(REFERENCE_LIBRARIES.map((library) => [library.id, library]))
    const swift = byId.get('swift')
    const kotlin = byId.get('kotlin')
    const javascript = byId.get('javascript')

    assert.ok(swift !== undefined && kotlin !== undefined && javascript !== undefined)
    assert.deepEqual(kotlin!.pages, swift!.pages)

    for (const library of [swift!, kotlin!, javascript!]) {
      const slugs = new Set(library.pages.map((page) => page.slug))

      for (const slug of SHARED_REFERENCE_SLUGS) {
        assert.ok(slugs.has(slug), `${library.id} is missing shared slug ${slug}`)
      }
    }
  })

  test('reference pages carry the reference frontmatter and the library-prefixed H1', () => {
    for (const library of REFERENCE_LIBRARIES) {
      for (const page of library.pages) {
        const file = referencePageFile(library.id, page.slug)
        const { frontmatter, body } = frontmatterOf(readFileSync(join(REPO_ROOT, file), 'utf8'))
        const yamlTitle = /^title:\s*(.+)$/m.exec(frontmatter)?.[1]?.trim().replace(/^["']|["']$/g, '')

        assert.equal(yamlTitle, page.title, file)
        assert.equal(/^# (.+)$/m.exec(body)?.[1], `${library.title}: ${page.title}`, `H1 must be "<Library>: <title>": ${file}`)
        assert.equal(/^docType:\s*(.+)$/m.exec(frontmatter)?.[1]?.trim(), 'reference', file)
        assert.equal(/^library:\s*(.+)$/m.exec(frontmatter)?.[1]?.trim(), library.id, file)
        assert.equal(/^pageKind:\s*(.+)$/m.exec(frontmatter)?.[1]?.trim(), page.kind, file)
        assert.ok(/^description:\s*\S/m.test(frontmatter), `missing description: ${file}`)
        const headings = h2s(body)

        assert.equal(headings.at(-1), 'Related reference', `last H2 must be Related reference: ${file}`)
        assert.ok(!headings.some((heading) => /^(Introduction|Overview)$/.test(heading)), file)
      }
    }
  })

  test('method pages open with Examples in the library language and use the fixed H2 order', () => {
    for (const library of REFERENCE_LIBRARIES) {
      for (const page of library.pages.filter((entry) => entry.kind === 'method' || entry.kind === 'initializing')) {
        const file = referencePageFile(library.id, page.slug)
        const { body } = frontmatterOf(readFileSync(join(REPO_ROOT, file), 'utf8'))
        const headings = h2s(body)

        assert.equal(headings[0], 'Examples', `first H2 must be Examples: ${file}`)
        const order = page.kind === 'initializing' ? INITIALIZING_H2_ORDER : METHOD_H2_ORDER
        const positions = headings.map((heading) => order.indexOf(heading))

        assert.ok(positions.every((index) => index >= 0), `unknown H2 on a method page: ${file} (${headings.join(', ')})`)
        assert.deepEqual(positions, [...positions].sort((a, b) => a - b), `H2 order: ${file}`)
        const fencePattern = new RegExp('^```(' + library.codeLangs.join('|') + ')\\b', 'm')

        assert.match(body, fencePattern, `needs a fenced example in ${library.codeLangs.join('/')}: ${file}`)
      }
    }
  })

  test('initializing pages carry Next steps immediately before Related reference', () => {
    for (const library of REFERENCE_LIBRARIES) {
      for (const page of library.pages.filter((entry) => entry.kind === 'initializing')) {
        const file = referencePageFile(library.id, page.slug)
        const headings = h2s(frontmatterOf(readFileSync(join(REPO_ROOT, file), 'utf8')).body)
        const related = headings.indexOf('Related reference')

        assert.ok(related > 0 && headings[related - 1] === 'Next steps', `Next steps must come right before Related reference: ${file} (${headings.join(', ')})`)
      }
    }
  })

  test('introduction pages state the version and defer to Supabase', () => {
    for (const library of REFERENCE_LIBRARIES) {
      const file = referencePageFile(library.id, 'introduction')
      const { body } = frontmatterOf(readFileSync(join(REPO_ROOT, file), 'utf8'))

      assert.deepEqual(h2s(body), INTRODUCTION_H2S, file)
      const version = readLibraryVersion(library.versionSource)

      assert.ok(body.includes(`\`${version}\``), `## Version must contain \`${version}\`: ${file}`)
      const deferral = body.split('## What Supabase covers')[1]?.split('## Related reference')[0] ?? ''
      const supabaseLinks = deferral.match(/https:\/\/supabase\.com\/docs\//g) ?? []

      assert.ok(supabaseLinks.length >= 3, `deferral table needs Supabase links: ${file}`)
    }
  })

  test('installing pages show public registry coordinates and no publication disclaimer', () => {
    const coordinate: Record<string, RegExp> = {
      swift: /github\.com\/kizunasync\/kizunasync-swift/,
      kotlin: /com\.kizunasync:kizunasync/,
    }

    for (const library of REFERENCE_LIBRARIES) {
      const file = referencePageFile(library.id, 'installing')
      const source = readFileSync(join(REPO_ROOT, file), 'utf8')

      assert.doesNotMatch(
        source,
        /workspace:\*|\.package\(path:|crates\/kizunasync-ffi\/bindings/,
        `${file} must not show a workspace or path install`,
      )
      assert.match(source, coordinate[library.id] ?? /npm install kizunasync/, `${file} shows the public registry coordinate`)
      assert.doesNotMatch(
        source,
        /unpublished|not published|nothing is published|is published nowhere|no (?:\w+ ){1,2}(?:is|are) published|do(es)? not resolve|first public tag|release pending/i,
        `${file} must not carry a publication disclaimer`,
      )

      if (library.id === 'swift' || library.id === 'kotlin') {
        const version = readLibraryVersion(library.versionSource)

        assert.ok(source.includes(version), `${file} must pin workspace version ${version}`)
      }
    }
  })

  test('sections follow the global order and twin pages link each other', () => {
    for (const library of REFERENCE_LIBRARIES) {
      let last = -1

      for (const page of library.pages) {
        if (page.section === undefined) {
          continue
        }
        const index = REFERENCE_SECTIONS.indexOf(page.section)

        assert.ok(index >= last, `sections out of global order at ${library.id}/${page.slug}`)
        last = index
      }
    }
    const twins = ['swift', 'kotlin', 'javascript']

    for (const libraryId of twins) {
      for (const slug of SHARED_REFERENCE_SLUGS) {
        const source = readFileSync(join(REPO_ROOT, referencePageFile(libraryId, slug)), 'utf8')
        const related = source.split('## Related reference')[1] ?? ''

        for (const twin of twins.filter((id) => id !== libraryId)) {
          assert.ok(related.includes(`../${twin}/${slug}.md`), `${libraryId}/${slug} must link its ${twin} twin`)
        }
      }
    }
  })

  test('reference prose keeps one example domain, one parameter table shape, and the lintable style rules', () => {
    const filler = /\b(just|simply|easy|easily|please|let['’]s|actually|obviously)\b/i
    const aiLexicon =
      /\b(delve|tapestry|leverag(?:e|es|ed|ing)|robust(?:ly|ness)?|seamless(?:ly)?|groundbreaking|cutting-edge|pivotal|multifaceted|foster(?:s|ed|ing)?|harness(?:es|ed|ing)? (?:the|its|your|our)|unlock(?:s|ed|ing)?|unleash(?:es|ed|ing)?|testament|furthermore|moreover|additionally|important to note|fast-paced|at the end of the day|not only\b.{0,60}\bbut|it['’]s not just|isn['’]t just|thrilled|game-changer|revolutioni[sz]e|best-in-class|to be honest)\b/i

    for (const library of REFERENCE_LIBRARIES) {
      for (const page of library.pages) {
        const file = referencePageFile(library.id, page.slug)
        const { body } = frontmatterOf(readFileSync(join(REPO_ROOT, file), 'utf8'))

        for (const [line, textLine] of listProseLines(body)) {
          const cells = /^\s*\|/.test(textLine)
            ? textLine.split('|').map((cell) => cell.trim()).filter((cell) => cell !== '—').join(' | ')
            : textLine

          assert.ok(!/—/.test(cells), `em dash in prose at ${file}:${line}`)
          assert.ok(!filler.test(textLine), `banned filler at ${file}:${line}`)
          assert.ok(!aiLexicon.test(textLine), `AI lexicon at ${file}:${line}`)
          assert.ok(!/\[here\]\(/i.test(textLine), `link text "here" at ${file}:${line}`)
        }
        if (body.includes('## Parameters')) {
          assert.ok(body.includes('| Name | Type | Required | Description |'), `parameter table header: ${file}`)
        }
        if (page.section === 'Database') {
          assert.ok(/\btodos\b/.test(body), `Database pages use the todos example domain: ${file}`)
        }
        if (page.kind === 'introduction') {
          const version = body.split('## Version')[1]?.split('## What this reference covers')[0] ?? ''

          assert.match(version, /\(Alpha\)/, `${file} version line names Alpha`)
          assert.ok(version.includes('[Installing](./installing.md)'), `${file} version line links Installing`)
        }
      }
    }
  })

  test('resolveDocHref resolves relative links from the source file', () => {
    assert.equal(resolveDocHref('./fetch-data.md', 'docs/reference/swift/insert-data.md'), '/docs/reference/swift/fetch-data')
    assert.equal(resolveDocHref('../kotlin/insert-data.md#examples', 'docs/reference/swift/insert-data.md'), '/docs/reference/kotlin/insert-data#examples')
    assert.equal(resolveDocHref('../../cli/configuration.md', 'docs/reference/swift/types.md'), '/docs/configuration')
    assert.equal(resolveDocHref('../reference/swift/introduction.md', 'docs/getting-started/native-clients.md'), '/docs/reference/swift/introduction')
  })

  test('absoluteDocLinks rewrites relative, anchored, root-relative, and external targets', () => {
    const rewritten = absoluteDocLinks(
      [
        'See [Fetch data](./fetch-data.md).',
        'See [Examples](../kotlin/insert-data.md#examples).',
        '![Flow](/docs/images/kizunasync-flow.svg)',
        'See [GitHub](https://github.com/kizunasync/kizunasync).',
      ].join('\n'),
      'docs/reference/swift/insert-data.md',
    )

    assert.equal(rewritten.includes(`](${SITE_URL}/docs/reference/swift/fetch-data)`), true)
    assert.equal(rewritten.includes(`](${SITE_URL}/docs/reference/kotlin/insert-data#examples)`), true)
    assert.equal(rewritten.includes(`](${SITE_URL}/docs/images/kizunasync-flow.svg)`), true)
    assert.equal(rewritten.includes('](https://github.com/kizunasync/kizunasync)'), true)
  })

  test('every library links from the global nav under Client libraries', () => {
    const nav = getDocsNavEntries()

    for (const library of REFERENCE_LIBRARIES) {
      assert.ok(
        nav.some((item) => item.href === referenceHref(library.id, 'introduction') && item.subgroup === 'Client libraries'),
        library.id,
      )
    }
  })

  // Shared Database CRUD + filter guides that mirror the matching Supabase client language.
  const SUPABASE_SHAPED_SLUGS = new Set([
    'fetch-data',
    'insert-data',
    'update-data',
    'delete-data',
    'using-filters',
    'apply-where',
  ])

  // Primary Supabase method slug expected on each Supabase-shaped CRUD page.
  const SUPABASE_SHAPED_PRIMARY_METHOD: Record<string, string> = {
    'fetch-data': 'select',
    'insert-data': 'insert',
    'update-data': 'update',
    'delete-data': 'delete',
    'using-filters': 'using-filters',
    'apply-where': 'using-filters',
  }

  // Library id → Supabase docs language path segment for deferral links.
  const SUPABASE_REFERENCE_LANG: Record<string, string> = {
    swift: 'swift',
    kotlin: 'kotlin',
    javascript: 'javascript',
    react: 'javascript',
    vue: 'javascript',
    expo: 'javascript',
  }

  // Dead short paths that 404 on supabase-js; use using-filters-* / using-modifiers-* / file-buckets-* instead.
  const DEAD_JAVASCRIPT_SUPABASE_PATHS =
    /supabase\.com\/docs\/reference\/javascript\/(?:eq|neq|gt|gte|lt|lte|like|ilike|is|in|contains|containedby|or|and|not|order|limit|single|maybesingle|filter|textsearch|overlaps|match|range|storage-from-upload)(?:\/|"|'|\s|\)|$)/i

  // Method / filter tokens that must be markdown-linked when written as `.name` or `.name()` in Database prose.
  const LINKABLE_API_TOKENS = [
    'select',
    'insert',
    'update',
    'delete',
    'upsert',
    'eq',
    'neq',
    'gt',
    'gte',
    'lt',
    'lte',
    'like',
    'ilike',
    'is',
    'in',
    'contains',
    'containedBy',
    'or',
    'and',
    'not',
    'filter',
    'match',
    'overlaps',
    'textSearch',
    'search',
    'order',
    'limit',
    'single',
    'maybeSingle',
    'range',
    'csv',
  ] as const

  test('method pages ban placeholder Parameters and enforce Supabase-shaped vs full content', () => {
    for (const library of REFERENCE_LIBRARIES) {
      for (const page of library.pages.filter((entry) => entry.kind === 'method' || entry.kind === 'guide')) {
        const file = referencePageFile(library.id, page.slug)
        const { body } = frontmatterOf(readFileSync(join(REPO_ROOT, file), 'utf8'))

        assert.doesNotMatch(body, /\|\s*see example\s*\|/i, `placeholder Parameters row: ${file}`)

        const isSupabaseShaped = SUPABASE_SHAPED_SLUGS.has(page.slug)

        if (isSupabaseShaped) {
          assert.match(body, /https:\/\/supabase\.com\/docs\/reference\//, `Supabase-shaped page needs a Supabase reference link: ${file}`)
          assert.match(
            body,
            /offline-writes\.md|how-kizuna-works\.md|outbox|local SQLite|local store/i,
            `Supabase-shaped Notes must cover local-first deltas: ${file}`,
          )
          const lang = SUPABASE_REFERENCE_LANG[library.id]

          if (lang !== undefined) {
            assert.match(
              body,
              new RegExp(`https://supabase\\.com/docs/reference/${lang}/`),
              `Supabase-shaped page must defer to matching language (${lang}): ${file}`,
            )
            assert.doesNotMatch(body, DEAD_JAVASCRIPT_SUPABASE_PATHS, `dead supabase-js short path: ${file}`)
          }
        }

        if (page.kind !== 'method') {
          continue
        }

        assert.ok(body.includes('## Parameters'), `method page needs ## Parameters: ${file}`)
        assert.ok(body.includes('## Notes'), `method page needs ## Notes: ${file}`)
        assert.ok(body.includes('| Name | Type | Required | Description |'), `parameter table header: ${file}`)

        const parameters = body.split('## Parameters')[1]?.split(/^## /m)[0] ?? ''
        const dataRows = parameters
          .split('\n')
          .filter((line) => /^\|/.test(line) && !/^\|\s*-/.test(line) && !/^\|\s*Name\s*\|/.test(line))

        assert.ok(dataRows.length >= 1, `Parameters needs a real row: ${file}`)
        assert.doesNotMatch(parameters, /\|\s*see example\s*\|/i, file)

        if (!isSupabaseShaped) {
          assert.ok(body.includes('## Returns'), `full Kizuna method needs ## Returns: ${file}`)
        }
      }
    }
  })

  test('native CRUD pages link the matching Supabase language primary method', () => {
    for (const libraryId of ['swift', 'kotlin'] as const) {
      const library = findReferenceLibrary(libraryId)

      assert.ok(library !== undefined, libraryId)

      for (const [slug, method] of Object.entries(SUPABASE_SHAPED_PRIMARY_METHOD)) {
        const page = library.pages.find((entry) => entry.slug === slug)

        if (page === undefined) {
          continue
        }
        const file = referencePageFile(libraryId, slug)
        const source = readFileSync(join(REPO_ROOT, file), 'utf8')

        assert.match(
          source,
          new RegExp(`https://supabase\\.com/docs/reference/${libraryId}/${method}(?:[)#/"'\\s]|$)`),
          `${file} must link supabase.com/docs/reference/${libraryId}/${method}`,
        )
      }
    }
  })

  test('native client pages never defer to Supabase JavaScript reference paths', () => {
    for (const libraryId of ['swift', 'kotlin'] as const) {
      const library = findReferenceLibrary(libraryId)

      assert.ok(library !== undefined, libraryId)

      for (const page of library.pages) {
        const file = referencePageFile(libraryId, page.slug)
        const source = readFileSync(join(REPO_ROOT, file), 'utf8')

        assert.doesNotMatch(
          source,
          /supabase\.com\/docs\/reference\/javascript\//,
          `${file} must not link supabase.com/docs/reference/javascript/`,
        )

      }
    }
  })

  test('JS-family pages never point at Swift or Kotlin Supabase reference URLs', () => {
    for (const libraryId of ['javascript', 'react', 'vue', 'expo'] as const) {
      const library = findReferenceLibrary(libraryId)

      assert.ok(library !== undefined, libraryId)

      for (const page of library.pages) {
        const file = referencePageFile(libraryId, page.slug)
        const source = readFileSync(join(REPO_ROOT, file), 'utf8')

        assert.doesNotMatch(
          source,
          /supabase\.com\/docs\/reference\/(?:swift|kotlin)\//,
          `${file} must not link Swift/Kotlin Supabase reference URLs`,
        )
        assert.doesNotMatch(source, DEAD_JAVASCRIPT_SUPABASE_PATHS, `dead supabase-js short path: ${file}`)

      }
    }
  })

  test('Database prose links mentioned Supabase-shaped method and filter names', () => {
    const tokenPattern = new RegExp(
      String.raw`(?:\`\.` +
        `(?:${LINKABLE_API_TOKENS.join('|')})` +
        String.raw`(?:\(\))?` +
        String.raw`\`|\.` +
        `(?:${LINKABLE_API_TOKENS.join('|')})` +
        String.raw`\(\))`,
      'g',
    )

    for (const library of REFERENCE_LIBRARIES) {
      for (const page of library.pages.filter((entry) => entry.section === 'Database' || SUPABASE_SHAPED_SLUGS.has(entry.slug))) {
        const file = referencePageFile(library.id, page.slug)
        const { body } = frontmatterOf(readFileSync(join(REPO_ROOT, file), 'utf8'))

        for (const [line, textLine] of listProseLines(body)) {
          const stripped = textLine.replace(/\[[^\]]*\]\([^)]+\)/g, '')
          const bare = stripped.match(tokenPattern)

          assert.equal(
            bare,
            null,
            `unlinked API token ${bare?.join(', ') ?? ''} at ${file}:${line} (link the Supabase or Kizuna counterpart on this line)`,
          )
        }
      }
    }
  })
})

/** Parses every tracked Markdown file: fast alone, but a CI runner also building crates needs more than the default five seconds. */
const MARKDOWN_LINKS_TIMEOUT_MS = 60_000

describe('repository Markdown links', () => {
  test('all tracked local targets and heading anchors resolve', { timeout: MARKDOWN_LINKS_TIMEOUT_MS }, () => {
    const tracked = execFileSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '*.md'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    )
      .trim()
      .split('\n')
      .filter((file) => file.length > 0 && existsSync(join(REPO_ROOT, file)))
      // Upstream docs link outside the published crate; our vendor/README stays checked.
      .filter((file) => !file.startsWith('vendor/turso-core/'))
    const anchorCache = new Map<string, Set<string>>()
    const anchorsFor = (path: string): Set<string> => {
      const cached = anchorCache.get(path)

      if (cached !== undefined) {
        return cached
      }
      const anchors = collectMarkdownAnchors(readFileSync(path, 'utf8'))

      anchorCache.set(path, anchors)

      return anchors
    }

    for (const file of tracked) {
      const sourcePath = join(REPO_ROOT, file)
      const source = readFileSync(sourcePath, 'utf8')

      for (const link of markdownLinks(source)) {
        const fragment = decodedFragment(link.href)
        const context = `${file}:${link.line} -> ${link.href}`

        if (link.href.startsWith('#')) {
          assert.ok(fragment !== null && anchorsFor(sourcePath).has(fragment), `missing Markdown anchor: ${context}`)
          continue
        }

        const localPath = localPathFromHref(link.href)

        if (localPath === null) {
          continue
        }
        const targetPath = resolve(dirname(sourcePath), localPath)

        assert.ok(existsSync(targetPath), `broken tracked Markdown link: ${context}`)

        if (fragment !== null && targetPath.endsWith('.md')) {
          assert.ok(anchorsFor(targetPath).has(fragment), `missing target Markdown anchor: ${context}`)
        }
      }
    }
  })
})

function interfaceMembers(source: string, name: string): string[] {
  const start = source.search(new RegExp(`export interface ${name}\\b`))

  assert.ok(start >= 0, name)
  const brace = source.indexOf('{', start)
  let depth = 0
  let end = brace

  for (let index = brace; index < source.length; index += 1) {
    const char = source[index]

    if (char === '{') {
      depth += 1
    } else if (char === '}') {
      depth -= 1

      if (depth === 0) {
        end = index
        break
      }
    }
  }
  return source
    .slice(brace + 1, end)
    .split('\n')
    .map((line) => line.match(/^\s+(?:readonly\s+)?([A-Za-z][A-Za-z0-9]*)\??\s*[:(]/)?.[1])
    .filter((name): name is string => name !== undefined)
}

function topLevelReturnNames(body: string): string[] {
  const section = body.split('## Returns')[1]?.split(/^## /m)[0] ?? ''

  return section
    .split('\n')
    .map((line) => line.match(/^\| `([^`.]+)` /)?.[1])
    .filter((name): name is string => name !== undefined)
}

function readmeHookMembers(readme: string, hook: string): string[] {
  const line = readme.split('\n').find((row) => row.includes(`\`${hook}`))
  const span = line?.match(/\{ ([^}]+) \}/)?.[1]

  return span === undefined ? [] : span.split(', ')
}

describe('hook and CLI surfaces stay pinned to their owners', () => {
  test('useSyncStatus and useAttachment Returns tables match the interfaces', () => {
    const pairs = [
      {
        file: 'docs/reference/react/use-sync-status.md',
        source: 'packages/react/src/use-sync-status.ts',
        name: 'ISyncStatusResult',
      },
      {
        file: 'docs/reference/vue/use-sync-status.md',
        source: 'packages/vue/src/use-sync-status.ts',
        name: 'IUseSyncStatusResult',
      },
      {
        file: 'docs/reference/react/use-attachment.md',
        source: 'packages/react/src/use-attachment.ts',
        name: 'IUseAttachmentResult',
      },
      {
        file: 'docs/reference/vue/use-attachment.md',
        source: 'packages/vue/src/use-attachment.ts',
        name: 'IUseAttachmentResult',
      },
    ]

    for (const pair of pairs) {
      const members = interfaceMembers(readFileSync(join(REPO_ROOT, pair.source), 'utf8'), pair.name)
      const body = readFileSync(join(REPO_ROOT, pair.file), 'utf8').replace(/^---[\s\S]*?---\n/, '')
      const rows = topLevelReturnNames(body)

      assert.deepEqual(rows, members, pair.file)
    }
  })

  test('the Sync health Returns table lists every ISyncHealth member', () => {
    const members = interfaceMembers(readFileSync(join(REPO_ROOT, 'packages/core/src/host/sync-health.ts'), 'utf8'), 'ISyncHealth')
    const body = readFileSync(join(REPO_ROOT, 'docs/reference/javascript/sync-health.md'), 'utf8').replace(/^---[\s\S]*?---\n/, '')
    const rows = topLevelReturnNames(body)

    assert.ok(members.length > 0)
    assert.deepEqual(members.filter((member) => !rows.includes(member)), [])
  })

  test('package README hook rows list every interface member', () => {
    const reactReadme = readFileSync(join(REPO_ROOT, 'packages/react/README.md'), 'utf8')
    const vueReadme = readFileSync(join(REPO_ROOT, 'packages/vue/README.md'), 'utf8')
    const sameMembers = (actual: string[], expected: string[]): void => {
      assert.deepEqual([...actual].sort(), [...expected].sort())
    }
    sameMembers(
      readmeHookMembers(reactReadme, 'useSyncStatus'),
      interfaceMembers(readFileSync(join(REPO_ROOT, 'packages/react/src/use-sync-status.ts'), 'utf8'), 'ISyncStatusResult'),
    )
    sameMembers(
      readmeHookMembers(vueReadme, 'useSyncStatus'),
      interfaceMembers(readFileSync(join(REPO_ROOT, 'packages/vue/src/use-sync-status.ts'), 'utf8'), 'IUseSyncStatusResult'),
    )
    sameMembers(
      readmeHookMembers(reactReadme, 'useAttachment'),
      interfaceMembers(readFileSync(join(REPO_ROOT, 'packages/react/src/use-attachment.ts'), 'utf8'), 'IUseAttachmentResult'),
    )
    sameMembers(
      readmeHookMembers(vueReadme, 'useAttachment'),
      interfaceMembers(readFileSync(join(REPO_ROOT, 'packages/vue/src/use-attachment.ts'), 'utf8'), 'IUseAttachmentResult'),
    )
  })

  test('kizunasync doctor pack checks in cli.md match the CLI id list', () => {
    const cli = readFileSync(join(REPO_ROOT, 'docs/cli/cli.md'), 'utf8')
    const pack = [
      'pg-cron',
      'jobs',
      'job-runs',
      'core-rpcs',
      'triggers',
      'table-primary-key',
      'sync-key',
      'rls-enabled',
      'trigger-search-path',
      'change-stamp',
      'realtime-policy',
      'role-and-grants',
      'column-privileges',
      'require-atomic',
      'ledger',
    ]
    const section = cli.split('## `kizunasync doctor`')[1]?.split('## ')[0] ?? ''

    assert.match(section, /fifteen checks that read what the pack installed/)
    assert.match(cli, /Runs twenty-one project checks/)

    for (const id of pack) {
      assert.match(section, new RegExp(`\\| \`${id}\` \\|`), id)
    }
  })

  test('ci clippy flags match the Cargo task adapter', () => {
    const adapter = JSON.parse(readFileSync(join(REPO_ROOT, 'tools/cargo/package.json'), 'utf8')) as {
      scripts: { lint: string }
    }
    const command = adapter.scripts.lint.split(' ').filter((token) =>
      token !== '--manifest-path' && token !== '../../Cargo.toml',
    )

    assert.ok(command.length > 0, 'the adapter must declare its Clippy command')
    const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8')
    const step = workflow.split('- name: cargo clippy')[1]?.split('- name:')[0] ?? ''

    for (const token of command) {
      assert.ok(step.includes(token), `clippy step missing ${token}`)
    }
  })

  test('every CI job that installs the workspace uses the setup action, and no workflow names a Bun version', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      packageManager: string
      engines: { bun: string; node: string }
    }
    const page = readFileSync(join(REPO_ROOT, 'docs/operations/ci-cd.md'), 'utf8')
    const setup = readFileSync(join(REPO_ROOT, '.github/actions/setup/action.yml'), 'utf8')

    assert.ok(page.includes(`\`${pkg.packageManager}\``), 'packageManager')
    assert.ok(page.includes(`\`${pkg.engines.bun}\``), 'engines.bun')
    assert.ok(setup.includes('bun-version-file: package.json'), 'setup reads packageManager')

    const skipSetup = new Set(['changes', 'darwin-x64', 'ok'])
    const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8')
    const jobs = workflow.split('\njobs:\n')[1] ?? ''
    const jobNames = [...jobs.matchAll(/^  ([a-z0-9-]+):/gm)].map((match) => match[1])

    for (const job of jobNames) {
      if (skipSetup.has(job) || job === undefined) {
        continue
      }
      const body = jobs.split(new RegExp(`^  ${job}:`, 'm'))[1]?.split(/^  [a-z0-9-]+:/m)[0] ?? ''

      assert.ok(body.includes('./.github/actions/setup'), `${job} uses setup`)
    }

    for (const file of readdirSync(join(REPO_ROOT, '.github/workflows')).filter((name) => name.endsWith('.yml'))) {
      const text = readFileSync(join(REPO_ROOT, '.github/workflows', file), 'utf8')

      assert.equal(text.includes('BUN_VERSION'), false, file)
      assert.equal(/bun-version:\s*['"]?\d/.test(text), false, file)
    }
    const cargo = readFileSync(join(REPO_ROOT, 'Cargo.toml'), 'utf8')
    const msrv = cargo.match(/rust-version\s*=\s*"([^"]+)"/)?.[1]

    assert.ok(msrv === '1.90')
    const contribute = readFileSync(join(REPO_ROOT, 'docs/resources/contribute.md'), 'utf8')

    assert.ok(contribute.includes(msrv ?? ''), 'contribute MSRV')
  })

  test('the toolchain table states the versions the repository pins', () => {
    const page = readFileSync(join(REPO_ROOT, 'docs/operations/ci-cd.md'), 'utf8')
    const pins: ReadonlyArray<[row: string, file: string, version: RegExp]> = [
      ['Turbo', 'package.json', /"turbo": "([^"]+)"/],
      ['Next.js', 'apps/website/package.json', /"next": "([^"]+)"/],
      ['Next.js', 'apps/sync-inspector/package.json', /"next": "([^"]+)"/],
      ['Supabase CLI', '.github/workflows/ci.yml', /supabase\/setup-cli@[\s\S]*?version: (\S+)/],
      ['Gradle', '.github/workflows/ci.yml', /gradle-version: "([^"]+)"/],
      ['Android Gradle Plugin', 'crates/kizunasync-ffi/bindings/kotlin/settings.gradle.kts', /"com\.android\.library"\) version "([^"]+)"/],
      ['Android NDK', '.github/workflows/ci.yml', /ndk-version: (\S+)/],
      ['cargo-ndk', '.github/workflows/ci.yml', /cargo-ndk@(\S+)/],
      ['JDK', '.github/workflows/ci.yml', /java-version: "([^"]+)"/],
      ['Kani', '.github/workflows/proofs.yml', /kani-verifier --version (\S+)/],
    ]

    for (const [row, file, version] of pins) {
      const pin = readFileSync(join(REPO_ROOT, file), 'utf8').match(version)?.[1]

      assert.ok(pin !== undefined, `${file} pins no version for ${row}`)
      assert.ok(page.includes(`| ${row} | \`${pin}\``), `the ${row} row states ${pin}, as ${file} does`)
    }
  })

  test('SECRET_NAMES matches secrets referenced by release.yml', () => {
    const script = readFileSync(join(REPO_ROOT, 'scripts/sync-release-secrets.ts'), 'utf8')
    const block = script.split('const SECRET_NAMES = [')[1]?.split(']')[0] ?? ''
    const names = [...block.matchAll(/'([A-Z0-9_]+)'/g)].map((match) => match[1]).sort()
    const text = readFileSync(join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8')
    const unique = [...new Set([...text.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((match) => match[1]))]
      .filter((name) => name !== 'GITHUB_TOKEN')
      .sort()

    assert.deepEqual(names, unique)
  })

  test('ci.yml triggers on develop, pull requests, a full workflow_call, and manual dispatch, matching ci-cd.md', () => {
    const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8')

    assert.match(workflow, /push: \{ branches: \[develop\] \}/)
    assert.match(workflow, /\n {2}pull_request:\n/)
    assert.match(workflow, /workflow_call: \{ inputs: \{ full:/)
    assert.match(workflow, /\n {2}workflow_dispatch: \{ inputs: \{ full:/)
    const page = readFileSync(join(REPO_ROOT, 'docs/operations/ci-cd.md'), 'utf8')

    assert.match(page, /`ci\.yml` \| Push to `develop`, pull request to any branch, reusable `workflow_call` from `release\.yml` with `full: true`, manual dispatch with a `full` boolean input/)
    const rustLead = page.split('## Rust workflow')[1]?.split('\n\n')[1] ?? ''

    assert.match(rustLead, /develop/)
    assert.match(rustLead, /pull request/)
  })

  test('ci.yml needs only jobs whose artifact or output it reads, ok needs every other job, and downloads match uploads', () => {
    const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8')
    const jobsBlock = workflow.split('\njobs:\n')[1] ?? ''
    const jobNames = [...jobsBlock.matchAll(/^  ([a-z0-9-]+):/gm)].map((match) => match[1] ?? '')
    const bodies = new Map<string, string>()

    for (const job of jobNames) {
      bodies.set(job, jobsBlock.split(new RegExp(`^  ${job}:`, 'm'))[1]?.split(/^  [a-z0-9-]+:/m)[0] ?? '')
    }

    const artifactNames = (body: string, action: 'upload-artifact' | 'download-artifact'): string[] => {
      const names: string[] = []

      for (const chunk of body.split(action).slice(1)) {
        const field = action === 'upload-artifact' ? /name:\s*([^,\n}]+)/ : /(?:name|pattern):\s*([^,\n}]+)/
        const match = chunk.slice(0, 400).match(field)

        if (match?.[1] !== undefined) {
          names.push(match[1].trim())
        }
      }
      return names
    }
    const artifactMatches = (downloaded: string, uploaded: string): boolean => {
      if (downloaded === uploaded) {
        return true
      }
      if (downloaded.endsWith('*') && uploaded.startsWith(downloaded.slice(0, -1))) {
        return true
      }
      if (uploaded.includes('${{')) {
        const prefix = uploaded.split('${{')[0] ?? ''

        return prefix !== '' && downloaded.startsWith(prefix)
      }
      return false
    }
    const artifactUploads = [...bodies.values()].flatMap((body) => artifactNames(body, 'upload-artifact'))
    const downloads = [...bodies.values()].flatMap((body) => artifactNames(body, 'download-artifact'))

    for (const downloaded of downloads) {
      assert.ok(artifactUploads.some((uploaded) => artifactMatches(downloaded, uploaded)), `download ${downloaded} has no upload`)
    }

    const okNeeds = [...(bodies.get('ok') ?? '').matchAll(/^\s+- ([a-z0-9-]+)$/gm)].map((match) => match[1] ?? '')
    const others = jobNames.filter((name) => name !== 'ok')

    assert.deepEqual([...okNeeds].sort(), [...others].sort())

    for (const job of jobNames) {
      if (job === 'ok') {
        continue
      }
      const body = bodies.get(job) ?? ''
      const needsLine = body.match(/needs: \[([^\]]+)\]/)?.[1] ?? body.match(/needs: ([a-z0-9-]+)/)?.[1] ?? ''
      const needed = needsLine.split(',').map((item) => item.trim()).filter((item) => item !== '')
      const jobDownloads = artifactNames(body, 'download-artifact')

      for (const need of needed) {
        const readsOutput = body.includes(`needs.${need}.outputs`)
        const needUploads = artifactNames(bodies.get(need) ?? '', 'upload-artifact')
        const downloadsNeed = jobDownloads.some((downloaded) => needUploads.some((uploaded) => artifactMatches(downloaded, uploaded)))

        assert.ok(readsOutput || downloadsNeed, `${job} needs ${need} without reading its output or artifact`)
      }
    }
  })

  test('ci-cd.md names every workflow file and states their count', () => {
    const files = readdirSync(join(REPO_ROOT, '.github/workflows')).filter((name) => name.endsWith('.yml')).sort()
    const page = readFileSync(join(REPO_ROOT, 'docs/operations/ci-cd.md'), 'utf8')
    const table = page.split('## Workflows\n')[1]?.split('\n## ')[0] ?? ''
    const listed = [...table.matchAll(/^\| `([a-z-]+\.yml)` \|/gm)].map((match) => match[1]).sort()
    const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']

    assert.deepEqual(listed, files)
    assert.match(page, new RegExp(`The repository has ${words[files.length]} GitHub Actions workflows\\.`))
  })
})

// MARK: - Site addresses

const SITE_ADDRESS = /https:\/\/kizunasync\.com(?![\w-])([^\s"'`<>()[\]{}\\|,;*$]*)/g

interface ISiteAddress {
  file: string
  address: string
}

function listSiteAddresses(): ISiteAddress[] {
  return listTextSources()
    .filter((file) => file !== 'CHANGELOG.md')
    .flatMap((file) => {
      const source = readRepoFile(file)
      const matches = [...source.matchAll(SITE_ADDRESS)].filter((match) => {
        const end = match.index + match[0].length

        return !/^(?:[{$]|<(?!\/))/.test(source.slice(end, end + 2))
      })

      return matches.map((match) => ({ file, address: (match[1] ?? '').replace(/[.:!?]+$/, '') }))
    })
}

describe('site addresses written in the repository', () => {
  test('every site link in the repository resolves to a route and an anchor', () => {
    const addresses = listSiteAddresses()
    const resolveRoute = createRouteResolver()
    const problems = addresses.flatMap(({ file, address }) => {
      const [path = '', fragment = ''] = address.split('#')
      const problem = resolveRoute(path.split('?')[0] ?? '', fragment)

      return problem === null ? [] : [`${file}: https://kizunasync.com${address}: ${problem}`]
    })
    const docsAddressesIn = (name: RegExp): number => addresses.filter(({ file, address }) => name.test(file) && address.startsWith('/docs')).length

    assert.ok(docsAddressesIn(/^crates\/kizunasync-cli\/src\/docs\.rs$/) >= 16, 'the scan misses the references of docs.rs')
    assert.ok(docsAddressesIn(/(?:^|\/)package\.json$/) > 0, 'the scan misses the package homepages')
    assert.deepEqual(problems, [])
  })
})

// MARK: - CLI pages

const CLI_CRATE = 'crates/kizunasync-cli'
const GLOBAL_FLAGS = new Set(['--help', '--no-color', '--version', '--workdir'])
const DOCUMENTED_VARIABLE = /"(KSYNC_[A-Z0-9_]+|SUPABASE_[A-Z0-9_]+|POSTGRES_URL[A-Z0-9_]*|DATABASE_URL|DIRECT_URL|PGPASSWORD|NO_COLOR)"/g

/** The flags of each command as its pinned help prints them, the subcommands of `jobs` folded into one. */
function readHelpFlags(): Map<string, Set<string>> {
  const flags = new Map<string, Set<string>>()

  for (const file of listTrackedFiles()) {
    const name = /\/tests\/golden\/help-([a-z-]+)\.txt$/.exec(file)?.[1]

    if (name === undefined || !file.startsWith(CLI_CRATE)) {
      continue
    }
    const command = name.startsWith('jobs') ? 'jobs' : name.replace('mock-', 'mock ')
    const listed = [...readRepoFile(file).matchAll(/^(?: {6}| {2}-[a-zA-Z], )(--[a-z0-9-]+)/gm)].map((match) => match[1] ?? '')

    flags.set(command, new Set([...(flags.get(command) ?? []), ...listed.filter((flag) => !GLOBAL_FLAGS.has(flag))]))
  }

  return flags
}

/** The flags in the first `Name` table under the command's heading in cli.md. */
function readTableFlags(page: string, command: string): string[] {
  const heading = new RegExp(`^##+ \`(?:kizunasync )?${command}\`.*$`, 'm').exec(page)

  if (heading === null) {
    return []
  }
  const section = page.slice(heading.index).split(/^##+ /m)[1] ?? ''
  const table = section.split('| Name | Type | Required | Description |\n')[1]?.split('\n\n')[0] ?? ''

  return table.split('\n').flatMap((row) => [...(row.split('|')[1] ?? '').matchAll(/`(--[a-z0-9-]+)`/g)].map((match) => match[1] ?? ''))
}

/** Prose and comments on one line, so a sentence that wraps still reads as one. */
function joinSentences(source: string): string {
  return source.replace(/^\s*\/\/[/!]?/gm, '').replace(/\s+/g, ' ')
}

describe('CLI pages', () => {
  test('the CLI README and cli.md agree with the pinned help and the variables the source reads', () => {
    const readme = readRepoFile(`${CLI_CRATE}/README.md`)
    const page = readRepoFile('docs/cli/cli.md')
    const help = readHelpFlags()

    assert.ok((help.get('init')?.size ?? 0) > 0 && (help.get('sync')?.size ?? 0) > 0, 'the help goldens were not read')

    for (const [command, flags] of help) {
      assert.deepEqual(readTableFlags(page, command).sort(), [...flags].sort(), `cli.md table of ${command}`)
    }
    const wizardFlags = [...(help.get('init') ?? []), ...(help.get('sync') ?? [])]

    assert.deepEqual([...new Set(wizardFlags.filter((flag) => !new RegExp(`${flag}(?![a-z0-9-])`).test(readme)))], [], 'init and sync flags missing from the README')

    const sentence = readme.split('\n').find((line) => line.includes('take `--project-ref`')) ?? ''
    const listed = [...(sentence.split('take `--project-ref`')[0] ?? '').matchAll(/`([a-z ]+)`/g)].map((match) => match[1])
    const hosted = [...help].filter(([, flags]) => flags.has('--project-ref')).map(([command]) => command)

    assert.deepEqual([...listed].sort(), hosted.sort(), 'commands the README lists as taking --project-ref')

    const sources = listTextSources().filter((file) => file.startsWith(`${CLI_CRATE}/src/`) && !file.endsWith('/fixtures.rs'))
    const variables = new Set(sources.flatMap((file) => [...readRepoFile(file).matchAll(DOCUMENTED_VARIABLE)].map((match) => match[1] ?? '')))
    const documentation = [readme, ...listTrackedFiles().filter((file) => /^docs\/.*\.md$/.test(file)).map(readRepoFile)].join('\n')

    assert.ok(variables.size > 0)
    assert.deepEqual([...variables].filter((variable) => !new RegExp(`\\b${variable}\\b`).test(documentation)), [], 'variables documented nowhere')

    const spoken = listTrackedFiles().filter((file) => (file.startsWith(`${CLI_CRATE}/src/`) && file.endsWith('.rs')) || file.startsWith(`${CLI_CRATE}/tests/golden/help`) || file === `${CLI_CRATE}/README.md` || /^docs\/cli\/.*\.md$/.test(file))
    const prompting = spoken.filter((file) => {
      const text = joinSentences(readRepoFile(file))
      const lists = [...text.matchAll(/((?:`[^`]+`(?:,? and |, | ))+)never prompts?\b/g)].map((match) => match[1] ?? '')

      return /\bthis (?:binary|CLI) never prompts?\b/i.test(text) || lists.some((list) => /`(?:kizunasync|(?:kizunasync )?(?:init|sync))`/.test(list))
    })

    assert.deepEqual(prompting, [], 'a command that opens a wizard is said never to prompt')
  })
})

// MARK: - Paths, files and accounts named in Markdown

const REPOSITORY_PATH = /^(?:apps|packages|crates|examples|scripts|branding|tools|\.github)\/[\w@.\/[\]()-]*$/

/** The nearest directory above the page that declares a workspace, or the root. */
function findWorkspace(file: string, tracked: Set<string>): string {
  for (let directory = dirname(file); directory !== '.'; directory = dirname(directory)) {
    if (tracked.has(`${directory}/package.json`) || tracked.has(`${directory}/Cargo.toml`)) {
      return directory
    }
  }
  return ''
}

function listIgnored(paths: string[]): Set<string> {
  const input = paths.flatMap((path) => [path, `${path}/`]).join('\n')

  try {
    return new Set(execFileSync('git', ['check-ignore', '--no-index', '--stdin'], { cwd: REPO_ROOT, encoding: 'utf8', input }).split('\n').map((path) => path.replace(/\/$/, '')))
  } catch (error) {
    // git exits 1 when it ignores none of the paths.
    if ((error as { status?: number }).status !== 1) {
      throw error
    }

    return new Set()
  }
}

describe('names written in Markdown', () => {
  test('every repository path, SQL file and demo account named in Markdown exists, and no page cites a source line', () => {
    const tracked = new Set(listTrackedFiles())
    const directories = new Set([...tracked].flatMap((file) => file.split('/').slice(0, -1).map((_segment, index, segments) => segments.slice(0, index + 1).join('/'))))
    const sqlFiles = new Set([...tracked].map((file) => file.split('/').at(-1)))
    const accounts = new Set([...readRepoFile('packages/utilities/src/demo-accounts.ts').matchAll(/email: '([^']+)'/g)].map((match) => match[1]))
    const pages = [...tracked].filter((file) => file.endsWith('.md') && file !== 'CHANGELOG.md')
    const spans = pages.flatMap((file) => listProseLines(readRepoFile(file)).flatMap(([line, text]) => [...text.matchAll(/`([^`]+)`/g)].flatMap((match) => (match[1] ?? '').split(/\s+/).map((token) => ({ file, at: `${file}:${line}`, token })))))
    const problems: string[] = []
    const absent: Array<{ at: string; token: string; candidates: string[] }> = []
    let pathCount = 0

    for (const { file, at, token } of spans) {
      const path = token.replace(/(?:[#:].*|[.,;]+)$/, '')
      const sql = /(?:^|\/)(\d{4}_\w+\.sql)\b/.exec(token)?.[1]

      if (/[\w-]\.(?:ts|tsx|js|mjs|cjs|rs|sql|swift|kt|kts|md|mdx|json|toml|yml|yaml|sh|vue|css|html|properties|gradle):\d+/.test(token)) {
        problems.push(`${at}: cites a source line: ${token}`)
      }
      if (sql !== undefined && !sqlFiles.has(sql)) {
        problems.push(`${at}: no tracked file is named ${sql}`)
      }
      for (const address of token.match(/[\w.+-]+@kizunasync\.local/g) ?? []) {
        if (!accounts.has(address)) {
          problems.push(`${at}: ${address} is not a demo account`)
        }
      }
      if (!REPOSITORY_PATH.test(path)) {
        continue
      }
      const workspace = findWorkspace(file, tracked)
      const target = path.replace(/\/$/, '')
      const candidates = workspace === '' ? [target] : [target, `${workspace}/${target}`]

      pathCount += 1

      if (!candidates.some((candidate) => tracked.has(candidate) || directories.has(candidate))) {
        absent.push({ at, token, candidates })
      }
    }
    const ignored = listIgnored(absent.flatMap(({ candidates }) => candidates))

    problems.push(...absent.filter(({ candidates }) => !candidates.some((candidate) => ignored.has(candidate))).map(({ at, token }) => `${at}: ${token} does not exist`))

    assert.ok(pathCount >= 200, `only ${pathCount} paths found`)
    assert.ok(accounts.size > 0)
    assert.deepEqual(problems, [])
  })
})

// MARK: - The pull-request gauntlet

interface IGate {
  script: string
  gloss: string
}

/** The `bun run X  # turbo: …` lines of the first shell block after `lead`. */
function readGauntlet(file: string, lead: string): IGate[] {
  const block = readRepoFile(file).split(lead)[1]?.split('```bash\n')[1]?.split('```')[0] ?? ''

  return [...block.matchAll(/^bun run ([\w:-]+)(?:\s+#\s*(.*))?$/gm)].map((match) => ({ script: match[1] ?? '', gloss: match[2] ?? '' }))
}

/** The words a gloss owes its script: one per step that is no turbo call, and Cargo where turbo reaches tools/cargo. */
function listGlossWords(script: string, command: string, cargo: Record<string, string>): string[] {
  const direct = command.split('&&').map((step) => step.trim()).filter((step) => !step.startsWith('turbo '))
  const words = direct.map((step) => /cargo-gate\.ts (\w+)/.exec(step)?.[1] ?? /tsconfig\.(\w+)\.json/.exec(step)?.[1] ?? step)

  if (cargo[script] === undefined) {
    return words
  }
  return [...words, script === 'test' ? 'cargo test' : 'cargo']
}

describe('the pull-request gauntlet', () => {
  test('the pull-request gauntlet is the same on every page and its glosses name what the root scripts run', () => {
    const root = (JSON.parse(readRepoFile('package.json')) as { scripts: Record<string, string> }).scripts
    const cargo = (JSON.parse(readRepoFile('tools/cargo/package.json')) as { scripts: Record<string, string> }).scripts
    const gates = readGauntlet('CONTRIBUTING.md', 'the full verification gauntlet in order')
    const scripts = gates.map((gate) => gate.script)
    const conventions = readRepoFile('CONVENTIONS.md').split('\n').find((line) => line.includes('Verification gauntlet before any')) ?? ''

    assert.ok(scripts.length > 0)
    assert.deepEqual(readGauntlet('docs/resources/contribute.md', 'three checks a pull request has to pass').map((gate) => gate.script), scripts, 'contribute.md')
    assert.deepEqual([...conventions.matchAll(/`bun run ([\w:-]+)`/g)].map((match) => match[1]), scripts, 'CONVENTIONS.md')

    for (const { script, gloss } of gates) {
      const command = root[script]

      assert.ok(command !== undefined, `no root script ${script}`)
      assert.deepEqual(listGlossWords(script, command, cargo).filter((word) => !gloss.toLowerCase().includes(word.toLowerCase())), [], `gloss of bun run ${script}`)
    }
  })
})

// MARK: - Roadmap

describe('roadmap', () => {
  test('every roadmap entry under Later work has the status planned', () => {
    const later = readRepoFile('docs/resources/roadmap.md').split('\n## Later work\n')[1]?.split('\n## Explicitly not promised')[0] ?? ''
    const entries = later.split(/^### /m).slice(1)

    assert.ok(entries.length > 0)

    for (const entry of entries) {
      assert.deepEqual(entry.match(/^Status:.*$/gm), ['Status: planned.'], entry.split('\n')[0])
    }
  })
})

// MARK: - Versions

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six']

interface IManifest {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

function readDependencies(file: string): Record<string, string> {
  const manifest = JSON.parse(readRepoFile(file)) as IManifest

  return { ...manifest.peerDependencies, ...manifest.devDependencies, ...manifest.dependencies }
}

/** Whether `stated` is a component-wise prefix of the version inside `declared`. */
function isStatedVersion(stated: string, declared: string): boolean {
  const version = /\d+(?:\.\d+)*/.exec(declared)?.[0] ?? ''

  return `${version}.`.startsWith(`${stated}.`)
}

function readBunVersion(): string {
  return (JSON.parse(readRepoFile('package.json')) as { packageManager: string }).packageManager.replace(/^bun@/, '')
}

function listMarkdownLines(): Array<{ file: string; at: string; text: string }> {
  return listTrackedFiles()
    .filter((file) => file.endsWith('.md') && file !== 'CHANGELOG.md')
    .flatMap((file) => readRepoFile(file).split('\n').map((text, index) => ({ file, at: `${file}:${index + 1}`, text })))
}

describe('versions, ABIs and slices', () => {
  test('versions, ABIs and slices written in Markdown match the manifests and build scripts', () => {
    const tracked = new Set(listTrackedFiles())
    const lines = listMarkdownLines()
    const bun = readBunVersion()
    const { abis, slices } = readNativeArtifacts()
    const found = { versions: 0, abis: 0, slices: 0 }
    const problems: string[] = []

    for (const { file, at, text } of lines) {
      const manifest = `${dirname(file)}/package.json`
      const dependencies = file.endsWith('README.md') && tracked.has(manifest) ? readDependencies(manifest) : {}

      for (const [, name = '', stated = ''] of text.matchAll(/\b(Expo SDK|Expo|React Native|React|Vue|Vite) (\d+(?:\.\d+)*)/g)) {
        const declared = dependencies[name.startsWith('Expo') ? 'expo' : name.toLowerCase().replace(' ', '-')]

        if (declared !== undefined) {
          found.versions += 1

          if (!isStatedVersion(stated, declared)) {
            problems.push(`${at}: ${name} ${stated}, declared ${declared}`)
          }
        }
      }
      for (const [, stated = ''] of text.matchAll(/\bBun `?(\d+\.\d+\.\d+)/g)) {
        if (stated !== bun) {
          problems.push(`${at}: Bun ${stated}, packageManager ${bun}`)
        }
      }
      if (/arm64-v8a|armeabi-v7a/.test(text)) {
        found.abis += 1

        if (String([...new Set(text.match(/\b(?:arm64-v8a|armeabi-v7a|x86_64|x86)\b/g))].sort()) !== String(abis)) {
          problems.push(`${at}: names other ABIs than ${abis.join(', ')}`)
        }
      }
      for (const [, word = ''] of text.matchAll(/\b(one|two|three|four|five|six) slices\b/gi)) {
        found.slices += 1

        if (NUMBER_WORDS.indexOf(word.toLowerCase()) !== slices) {
          problems.push(`${at}: ${word} slices, the script builds ${slices}`)
        }
      }
    }
    assert.ok(found.versions > 0 && found.abis > 0 && found.slices > 0, JSON.stringify(found))
    assert.deepEqual(problems, [])
  })
})

// MARK: - Examples and tokens

/** Where each version an example README states is declared. */
const EXAMPLE_VERSIONS: Array<{ name: string; stated: RegExp; declared: (example: string) => string | undefined }> = [
  { name: 'React', stated: /\bReact (\d+(?:\.\d+)*)/g, declared: (example) => readDependencies(`${example}/package.json`).react },
  { name: 'React Native', stated: /\bReact Native (\d+(?:\.\d+)*)/g, declared: (example) => readDependencies(`${example}/package.json`)['react-native'] },
  { name: 'Vue', stated: /\bVue (\d+(?:\.\d+)*)/g, declared: (example) => readDependencies(`${example}/package.json`).vue },
  { name: 'Vite', stated: /\bVite (\d+(?:\.\d+)*)/g, declared: (example) => readDependencies(`${example}/package.json`).vite },
  { name: 'Expo SDK', stated: /\bSDK (\d+(?:\.\d+)*)/g, declared: (example) => readDependencies(`${example}/package.json`).expo },
  { name: 'Bun', stated: /\bBun `?(\d+(?:\.\d+)*)/g, declared: () => readBunVersion() },
  { name: 'Gradle', stated: /\bGradle (\d+(?:\.\d+)*)/g, declared: (example) => /gradle-([\d.]+)-/.exec(readRepoFile(`${example}/gradle/wrapper/gradle-wrapper.properties`))?.[1] },
  { name: 'AGP', stated: /\bAGP (\d+(?:\.\d+)*)/g, declared: (example) => /id\("com\.android\.application"\) version "([^"]+)"/.exec(readRepoFile(`${example}/settings.gradle.kts`))?.[1] },
  { name: 'Kotlin', stated: /\bKotlin (\d+(?:\.\d+)*)/g, declared: (example) => /kotlin\("android"\) version "([^"]+)"/.exec(readRepoFile(`${example}/settings.gradle.kts`))?.[1] },
  { name: 'Java', stated: /\bJava (\d+(?:\.\d+)*)/g, declared: (example) => /JavaVersion\.VERSION_(\d+)/.exec(readRepoFile(`${example}/app/build.gradle.kts`))?.[1] },
  { name: 'target SDK', stated: /\btarget SDK (\d+)/g, declared: (example) => /targetSdk = (\d+)/.exec(readRepoFile(`${example}/app/build.gradle.kts`))?.[1] },
  { name: 'min SDK', stated: /\bmin SDK (\d+)/g, declared: (example) => /minSdk = (\d+)/.exec(readRepoFile(`${example}/app/build.gradle.kts`))?.[1] },
]

/** `SDK <n>` means the Expo SDK only in the Expo README. */
function appliesTo(name: string, example: string): boolean {
  return name !== 'Expo SDK' || example === 'examples/todo-expo'
}

describe('example READMEs and embedded tokens', () => {
  test('example READMEs state the declared versions and no source embeds a token', () => {
    const readmes = listTrackedFiles().filter((file) => /^examples\/[^/]+\/README\.md$/.test(file))
    const problems: string[] = []

    for (const { name, stated, declared } of EXAMPLE_VERSIONS) {
      const claims = readmes.flatMap((file) => (appliesTo(name, dirname(file)) ? [...readRepoFile(file).matchAll(stated)].map((match) => ({ file, version: match[1] ?? '' })) : []))

      assert.ok(claims.length > 0, `no example README states a ${name} version`)

      for (const { file, version } of claims) {
        const source = declared(dirname(file)) ?? ''

        if (!isStatedVersion(version, source)) {
          problems.push(`${file}: ${name} ${version}, declared ${source}`)
        }
      }
    }
    const embedding = listTextSources().filter((file) => /eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/.test(readRepoFile(file)))

    assert.deepEqual(problems, [])
    assert.deepEqual(embedding, [], 'a tracked file contains a JWT')
  })
})
