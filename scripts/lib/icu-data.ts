/**
 * Assemble the ICU data the engine is compiled with.
 *
 * Turso links ICU4X for `COLLATE "<locale>"`. The store's SQL names no locale, so
 * this directory is the crates' own data with one change: the collation metadata
 * lookup answers "not found". Turso then reports `no such collation sequence` for
 * a locale name, and the linker drops every collation table behind that lookup.
 * BINARY, NOCASE and RTRIM do not use ICU.
 *
 * ICU4X reads the directory named by ICU4X_DATA_DIR at compile time. Every ICU
 * data crate includes the same `mod.rs`, so it lists the tables of all of them.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

// MARK: - Types

interface ICargoPackage {
  name: string
  manifest_path: string
}

// MARK: - Constants

const DATA_CRATES = ['icu_collator_data', 'icu_locale_data', 'icu_locale_fallback_data', 'icu_normalizer_data', 'icu_properties_data']

const PROVIDER_MACROS = `#[doc(hidden)]
#[macro_export]
macro_rules! __make_provider {
    ($ name : ty) => {
        impl $name {
            #[allow(dead_code)]
            pub(crate) const MUST_USE_MAKE_PROVIDER_MACRO: () = ();
        }
        icu_provider::marker::impl_data_provider_never_marker!($name);
    };
}
#[doc(inline)]
pub use __make_provider as make_provider;
#[doc(hidden)]
#[macro_export]
macro_rules! __impl_collation_metadata_v1 {
    ($ provider : ty) => {
        impl icu_provider::DataProvider<icu::collator::provider::CollationMetadataV1> for $provider {
            #[inline(always)]
            fn load(&self, req: icu_provider::DataRequest) -> Result<icu_provider::DataResponse<icu::collator::provider::CollationMetadataV1>, icu_provider::DataError> {
                Err(icu_provider::DataErrorKind::IdentifierNotFound.with_req(<icu::collator::provider::CollationMetadataV1 as icu_provider::DataMarker>::INFO, req))
            }
        }
    };
}
#[doc(inline)]
pub use __impl_collation_metadata_v1 as impl_collation_metadata_v1;
`

// MARK: - Public API

/** Write the directory `ICU4X_DATA_DIR` names and return its path. */
export function writeIcuData(root: string): string {
  const out = resolve(root, 'target/icu-data')
  const packages = readCargoPackages(root)
  const files = new Map<string, Buffer>()

  for (const name of DATA_CRATES) {
    const data = findDataDir(packages, name)

    for (const file of readdirSync(data)) {
      if (file.endsWith('.rs.data') && file !== 'collation_metadata_v1.rs.data') files.set(file, readFileSync(resolve(data, file)))
    }
  }
  const includes = [...files.keys()].map((file) => `include!("${file}");\n`)

  files.set('mod.rs', Buffer.from(includes.join('') + PROVIDER_MACROS))
  writeChanged(out, files)

  return out
}

// MARK: - Helpers

function readCargoPackages(root: string): ICargoPackage[] {
  const metadata = Bun.spawnSync(['cargo', 'metadata', '--format-version', '1', '--locked'], { cwd: root })

  if (!metadata.success) {
    throw new Error(`cargo metadata failed:\n${metadata.stderr.toString()}`)
  }
  return (JSON.parse(metadata.stdout.toString()) as { packages: ICargoPackage[] }).packages
}

function findDataDir(packages: ICargoPackage[], name: string): string {
  const [found, ...others] = packages.filter((entry) => entry.name === name)

  if (found === undefined || others.length > 0) {
    throw new Error(`expected one ${name} in Cargo.lock, found ${found === undefined ? 0 : others.length + 1}`)
  }
  return resolve(dirname(found.manifest_path), 'data')
}

/** Make `out` hold exactly `files`. An unchanged file keeps its time, or Cargo would compile the data crates again. */
function writeChanged(out: string, files: Map<string, Buffer>): void {
  mkdirSync(out, { recursive: true })

  for (const stale of readdirSync(out).filter((file) => !files.has(file))) {
    rmSync(resolve(out, stale), { recursive: true })
  }

  for (const [file, content] of files) {
    const path = resolve(out, file)

    if (!existsSync(path) || !readFileSync(path).equals(content)) writeFileSync(path, content)
  }
}
