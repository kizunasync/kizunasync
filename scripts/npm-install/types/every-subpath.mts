/** Every published subpath an app type-checks against, used with the signatures the docs give. */

import { createClient } from '@supabase/supabase-js'
import { byOwner, createKizunaSync, defineConfig, type IKizunaSync, type IProtocolRemote, type IStoreLocator } from 'kizunasync'
import { byColumn } from 'kizunasync/config'
import { SCHEMA } from 'kizunasync/constants'
import { openExpoDriver } from 'kizunasync/expo'
import { openExpoFileStore } from 'kizunasync/expo/file-store'
import { openOpSqliteDriver } from 'kizunasync/expo/op-sqlite'
import { createExpoSupabaseDownload } from 'kizunasync/expo/transfer'
import manifest from 'kizunasync/package.json' with { type: 'json' }
import { useQuery as useReactQuery } from 'kizunasync/react'
import { openReactNativeDriver } from 'kizunasync/react-native'
import { createSupabaseKizunaSync } from 'kizunasync/supabase'
import { createTempDatabase, type ITempDatabase } from 'kizunasync/testing'
import { useQuery as useVueQuery } from 'kizunasync/vue'
import { createWebWorkerDriver } from 'kizunasync/web'

type TTodo = { id: string; title: string; list_id: string }

export const config = defineConfig({
  tables: {
    todos: { sync: 'read-write', bucket: byOwner('user_id') },
    lists: { sync: 'pull-only', bucket: byColumn('list_id') },
  },
})

const supabase = createClient('http://127.0.0.1:54321', 'sb_publishable_placeholder')

export const buildClient = (driver: IStoreLocator, remote: IProtocolRemote): IKizunaSync => createKizunaSync(driver, remote, config, { pollIntervalMs: 0 })

export const buildSupabaseClient = (): IKizunaSync => createSupabaseKizunaSync({ supabase, driver: createWebWorkerDriver('todos.db'), config })

export function useReactTitles(): string[] {
  const { data, error } = useReactQuery<TTodo>((kizunasync) => kizunasync.from('todos').select().order('title'))

  return error === null ? data.map((todo) => todo.title) : []
}

export function useVueTitles(): string[] {
  const { data } = useVueQuery<TTodo>((kizunasync) => kizunasync.from('todos').select().order('title'))

  return data.value.map((todo) => todo.title)
}

export const drivers: IStoreLocator[] = [openExpoDriver('todos.db'), openOpSqliteDriver('todos.db'), openReactNativeDriver('todos.db')]

export const download = createExpoSupabaseDownload({ client: supabase, fileStore: openExpoFileStore() })

export const database: ITempDatabase = createTempDatabase()

export const names: string[] = [SCHEMA, manifest.version]
