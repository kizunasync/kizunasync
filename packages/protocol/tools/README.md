<h1 align="center" style="display: flex; align-items: center; justify-content: center; gap: 12px;">
  <img src="../../../branding/mark-dark-rounded.png" width="40"/>
  <span style="margin: 0; font-size: 1.2em;">TLC model-checking tools</span>
</h1>

`tla2tools.jar` is the TLA+ tools bundle (TLC model checker, SANY parser).

## What this is

| | |
|---|---|
| Version | TLA+ Tools 1.8.0 (`tla2tools.jar`) |
| Download | `https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar` |
| SHA-256 | `660e7b331afbf57249801377f8352d12d953c838bf94e1dedd6b4c42bc6766c8` |
| License | MIT (TLA+ Tools) |

The jar is not committed (gitignored under `tools/.gitignore`). `run-tlc.sh` downloads it on first `check:tla` run and verifies the SHA-256 above. It is not a runtime dependency of `@kizunasync/protocol` and is never imported by published code. The `bun test` lane does not invoke it.

## Prerequisites

A Java runtime (JRE/JDK 17 or newer) on `PATH`. Check with `java -version`. CI installs Temurin JDK 17. TLC needs nothing else.

## Run

```sh
# single module
tools/run-tlc.sh prop_001_cursor_monotonic

# all modules, from packages/protocol/
bun run check:tla
```

Expected success line: `Model checking completed. No error has been found.`

## Jar management

`run-tlc.sh` checks the cached JAR before every run. If the file is missing or its checksum differs, the script downloads [TLA+ Tools 1.8.0](https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0) and verifies the new file before replacing the cache. A failed download or checksum mismatch stops the run and leaves the cache intact. To upgrade, update the URL, `EXPECTED_SHA`, and the SHA-256 in this README together.

## Related

- [`@kizunasync/protocol`](../README.md)
- [Protocol reference](../../../docs/reference/protocol.md)
