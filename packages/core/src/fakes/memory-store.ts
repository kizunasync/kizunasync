import type { IStoreLocator } from '../ports/store-locator'

/** A private store for each client opened on it. A test that reopens a store or reads its file takes `createTempDatabase`. */
export const MEMORY_STORE: IStoreLocator = { databasePath: ':memory:' }
