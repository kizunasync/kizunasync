/** The one screen of the Expo app, wired as docs/getting-started/expo.md shows. */

import 'react-native-url-polyfill/auto'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { createClient } from '@supabase/supabase-js'
import { registerRootComponent } from 'expo'
import { byOwner, defineConfig } from 'kizunasync'
import { openExpoDriver } from 'kizunasync/expo'
import { openExpoFileStore } from 'kizunasync/expo/file-store'
import { KizunaSyncProvider, useQuery } from 'kizunasync/react'
import { createSupabaseKizunaSync } from 'kizunasync/supabase'
import { FlatList, Text, View } from 'react-native'

const supabase = createClient('http://127.0.0.1:54321', 'sb_publishable_placeholder', {
  auth: { storage: AsyncStorage, autoRefreshToken: true, persistSession: true, detectSessionInUrl: false },
})

const kizunasync = createSupabaseKizunaSync({
  supabase,
  driver: openExpoDriver('todos.db'),
  fileStore: openExpoFileStore(),
  config: defineConfig({ tables: { todos: { sync: 'read-write', bucket: byOwner('user_id') } } }),
})

function Todos() {
  const { data, error } = useQuery((client) => client.from('todos').select())

  return (
    <View>
      {error !== null && <Text>{error.message}</Text>}
      <FlatList data={data} keyExtractor={(todo) => todo.id} renderItem={({ item }) => <Text>{item.title}</Text>} />
    </View>
  )
}

function App() {
  return (
    <KizunaSyncProvider client={kizunasync}>
      <Todos />
    </KizunaSyncProvider>
  )
}

registerRootComponent(App)
