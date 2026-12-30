-- The application tables of the compatibility run: every column shape the scenario writes, a composite key and a soft delete, each row owned by one user.
create table public.notes (id uuid primary key, user_id uuid not null, body text, qty int not null default 0, tags text[] not null default '{}', meta jsonb, amount numeric, at timestamptz);
create table public.cards (id uuid primary key, user_id uuid not null, title text, points bigint not null default 0, done boolean not null default false);
create table public.items (order_id int not null, line text not null, user_id uuid not null, label text, primary key (order_id, line));
create table public.gone (id uuid primary key, user_id uuid not null, body text, deleted_at timestamptz);

do $$
declare
  name text;
begin
  foreach name in array array['notes', 'cards', 'items', 'gone'] loop
    execute format('alter table public.%I enable row level security', name);
    execute format('grant select, insert, update, delete on public.%I to authenticated', name);
    execute format('create policy own_rows on public.%I for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()))', name);
    execute format('create index on public.%I (user_id)', name);
  end loop;
end $$;
