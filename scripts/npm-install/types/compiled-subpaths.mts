/** The subpaths that ship compiled JavaScript and declarations, as a Node-resolved project imports them. */

import { createClient } from '@supabase/supabase-js'
import { byOwner, createKizunaSync, defineConfig, type IKizunaSync, type IProtocolRemote, type IStoreLocator } from 'kizunasync'
import { byColumn } from 'kizunasync/config'
import { SCHEMA } from 'kizunasync/constants'
import { useQuery as useReactQuery } from 'kizunasync/react'
import { createSupabaseKizunaSync } from 'kizunasync/supabase'
import { createTempDatabase, type ITempDatabase } from 'kizunasync/testing'
import { useQuery as useVueQuery } from 'kizunasync/vue'

type TTodo = { id: string; title: string }

export const config = defineConfig({
  tables: {
    todos: { sync: 'read-write', bucket: byOwner('user_id') },
    lists: { sync: 'pull-only', bucket: byColumn('list_id') },
  },
})

export const buildClient = (driver: IStoreLocator, remote: IProtocolRemote): IKizunaSync => createKizunaSync(driver, remote, config, { pollIntervalMs: 0 })

export const buildSupabaseClient = (driver: IStoreLocator): IKizunaSync => createSupabaseKizunaSync({ supabase: createClient('http://127.0.0.1:54321', 'sb_publishable_placeholder'), driver, config })

export function useReactTitles(): string[] {
  const { data, error } = useReactQuery<TTodo>((kizunasync) => kizunasync.from('todos').select().order('title'))

  return error === null ? data.map((todo) => todo.title) : []
}

export function useVueTitles(): string[] {
  const { data } = useVueQuery<TTodo>((kizunasync) => kizunasync.from('todos').select().order('title'))

  return data.value.map((todo) => todo.title)
}

export const database: ITempDatabase = createTempDatabase()

export const schema: string = SCHEMA
