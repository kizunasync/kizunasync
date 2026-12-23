-- The one table the install test provisions.
create table public.todos (id uuid primary key, user_id uuid, title text);
alter table public.todos enable row level security;
create policy todos_owner on public.todos for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
grant select, insert, update, delete on public.todos to authenticated;
