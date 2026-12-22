/** Puts the browser file store on the conformance page, for the specs that read the URLs it hands out. */

import { createWebFileStore, INERT_TYPES } from '../src/file-store'

Object.assign(globalThis, { attachmentStore: createWebFileStore(), inertTypes: [...INERT_TYPES] })
