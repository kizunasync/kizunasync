import { ICONS } from '@kizunasync/ui'
import { INIT_PREVIEW_ARGS, kizunasyncCommand } from '@/lib/site'

export const FEATURES = [
  {
    icon: ICONS.databaseSync,
    title: 'Transactional offline writes',
    body: [
      'The local row and its outbox entry commit in one Turso transaction. Durability across abrupt termination still depends on the driver, journal mode, filesystem, and platform; the repository has no complete kill-test matrix.',
      'Mutation IDs make a committed remote effect replay-safe. Only explicitly permanent failures count toward the five-attempt dead-letter budget; retryable failures remain queued.',
    ],
    href: '/docs/offline-writes',
  },
  {
    icon: ICONS.imageMultiple,
    title: 'Rows and files in one engine',
    body: [
      'Attach a photo or drawing while offline. Kizuna Sync saves a local copy and uploads it after the row syncs. Files larger than 6 MiB resume where the last upload stopped.',
      'With Supabase Storage Versioning, JavaScript and Expo apps can list retained versions of a file. Pick a version and supply its SHA-256 digest to verify the bytes before saving a copy.',
    ],
    href: '/docs/media-and-attachments',
  },
  {
    icon: ICONS.shieldLock,
    title: 'Your RLS stays in charge',
    body: [
      'The six public RPCs use SECURITY DEFINER to reach private bookkeeping. User-row reads and writes are delegated through helpers owned by a non-BYPASSRLS role under the caller JWT.',
      'Buckets select candidate rows; grants and RLS authorize them. A denied mutation returns a typed rejection that the client journals and reconciles.',
    ],
    href: '/docs/consistency-model',
  },
  {
    icon: ICONS.graveStone,
    title: 'Retained delete protection',
    body: [
      'A hard delete leaves a tombstone for the configured retention period and rejects a later mutation with DELETE_WINS while that tombstone exists.',
      'When a client cursor predates retained history, the server returns CHECKPOINT_EXPIRED and the client rehydrates instead of replaying the expired cursor.',
    ],
    href: '/docs/how-kizuna-works',
  },
  {
    icon: ICONS.lightningBolt,
    title: 'Reactive local queries',
    body: ['Engine events invalidate matching in-process subscriptions, so React hooks and Vue composables can refresh reads from the local Turso database.'],
    href: '/docs/react',
  },
  {
    icon: ICONS.languageTypescript,
    title: 'Typed by your Database',
    body: [
      'defineConfig<Database> can reuse generated Supabase table and row types. The Kizuna config still declares which tables synchronize, their modes, buckets, and attachment columns.',
      'The local query builder deliberately implements a documented subset; unsupported PostgREST constructs throw LOCAL_UNSUPPORTED.',
    ],
    href: '/docs/reference/javascript/define-config',
  },
  {
    icon: ICONS.terminal,
    title: 'Workspace provisioning CLI',
    body: [
      `Run ${kizunasyncCommand('npm', INIT_PREVIEW_ARGS)} in your Supabase project to preview what the CLI will install. Review the plan before applying it.`,
      'deprovision removes understood ledgered objects and by default leaves the schema, bookkeeping tables, indexes, and sequence in place; --purge continues into the schema itself. Your application tables and their data are never dropped, on either path.',
    ],
    href: '/docs/cli',
  },
  {
    icon: ICONS.serverOff,
    title: 'No Kizuna-operated data plane',
    body: [
      'Its SQL runs in your Supabase project and clients call that project directly, so Kizuna adds no separate operated sync service.',
      'Availability still depends on Supabase, PostgREST, Storage, Realtime wake-ups, pg_cron retention, the network, and the local driver.',
    ],
    href: '/docs/architecture-overview',
  },
  {
    icon: ICONS.database,
    title: 'Explicit driver and engine boundary',
    body: [
      'IStoreLocator is exported and experimental. A driver names the database file the Rust kernel opens, or hands over an engine it already runs. The repository implements the browser worker driver and the Expo driver for Turso, plus an opt-in op-sqlite adapter.',
      'Browsers run Rust as WebAssembly in the driver\'s worker; Node/Bun and React Native select Rust when the matching binding and database path are available. No Capacitor driver or standalone published TCK exists.',
    ],
    href: '/docs/architecture-overview',
  },
  {
    icon: ICONS.speedometer,
    title: 'Repository Sync Inspector',
    body: [
      'apps/sync-inspector implements a read-only view over explicitly configured server-side credentials for a development stack.',
      'The code is present; hosting and an active deployment workflow remain open decisions. The repository does not ship a hosted management panel.',
    ],
    href: '/docs/status',
  },
] as const
