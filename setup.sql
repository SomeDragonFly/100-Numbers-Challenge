-- 100 Numbers: database setup for Supabase
-- Paste all of this into SQL Editor and press Run. It is safe to run again.

-- ---------- Tables ----------
create table if not exists public.sessions (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  owner_id uuid not null,
  created_at timestamptz not null default now()
);

create table if not exists public.members (
  session_id uuid not null references public.sessions(id) on delete cascade,
  user_id uuid not null,
  username text not null check (char_length(username) between 1 and 20),
  joined_at timestamptz not null default now(),
  primary key (session_id, user_id)
);

-- One row per number per session, so the latest photo always replaces the old one.
create table if not exists public.squares (
  session_id uuid not null references public.sessions(id) on delete cascade,
  number int not null check (number between 1 and 100),
  photo_key text,
  user_id uuid not null,
  username text not null,
  updated_at timestamptz not null default now(),
  primary key (session_id, number)
);

create table if not exists public.join_attempts (
  user_id uuid not null,
  attempted_at timestamptz not null default now()
);
create index if not exists join_attempts_idx on public.join_attempts (user_id, attempted_at);

-- Names and colors (added in version 2)
alter table public.sessions add column if not exists name text not null default '100 Numbers'
  check (char_length(name) between 1 and 40);
alter table public.members add column if not exists color text check (color ~ '^#[0-9a-f]{6}$');
alter table public.members alter column username drop not null;

alter table public.members add column if not exists removed boolean not null default false;
-- One name per session, ignoring capitals. Older duplicates get a short suffix first.
update public.members m set username = left(m.username, 15) || ' ' || left(m.user_id::text, 4)
where not m.removed and exists (select 1 from public.members o where o.session_id = m.session_id and not o.removed
  and lower(o.username) = lower(m.username)
  and (o.joined_at, o.user_id) < (m.joined_at, m.user_id));

drop function if exists public.create_session(text);
drop function if exists public.join_session(text, text);

-- First-found log and board lock (added in version 3)
alter table public.sessions add column if not exists locked boolean not null default false;
alter table public.squares add column if not exists photo_at timestamptz;
alter table public.squares add column if not exists found_at timestamptz;
alter table public.squares add column if not exists found_by uuid;
alter table public.squares add column if not exists found_name text;
update public.squares set photo_at = updated_at, found_at = updated_at, found_by = user_id, found_name = username
  where photo_key is not null and found_at is null;
drop function if exists public.set_square(uuid, int, text);

drop function if exists public.set_square(uuid, int, text, int);

-- Where photos were taken (added in version 5). Nothing is stored unless the host turns it on.
alter table public.sessions add column if not exists show_location boolean not null default false;
alter table public.squares add column if not exists lat double precision check (lat between -90 and 90);
alter table public.squares add column if not exists lng double precision check (lng between -180 and 180);

-- People the host removed (added in version 6). Their row stays so their photos keep a name and color,
-- but they lose access, and their name and color are free for someone else.
alter table public.members add column if not exists removed boolean not null default false;
drop index if exists public.members_name_idx;
drop index if exists public.members_color_idx;

-- One color per person in a session (added in version 4).
-- Where two people already share one, the later person picks a new color the next time they open the site.
update public.members m set color = null
where not m.removed and exists (select 1 from public.members o where o.session_id = m.session_id and not o.removed and o.color = m.color
  and (o.joined_at, o.user_id) < (m.joined_at, m.user_id));
create unique index if not exists members_name_idx on public.members (session_id, lower(username)) where not removed;
create unique index if not exists members_color_idx on public.members (session_id, color) where not removed;

-- ---------- Lock everything, then open only what the site needs ----------
alter table public.sessions enable row level security;
alter table public.members enable row level security;
alter table public.squares enable row level security;
alter table public.join_attempts enable row level security;

revoke all on public.sessions, public.members, public.squares, public.join_attempts from anon, authenticated;
grant select on public.sessions, public.members, public.squares to authenticated;

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated;

create or replace function private.is_member(p_session text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.members m
    where m.session_id::text = p_session and m.user_id = (select auth.uid()) and not m.removed
  );
$$;

create or replace function private.photo_in_use(p_name text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.squares s
    where s.session_id::text = split_part(p_name, '/', 1)
      and s.photo_key is not null
      and p_name in (
        s.session_id || '/' || s.number || '-' || s.photo_key || '-full.jpg',
        s.session_id || '/' || s.number || '-' || s.photo_key || '-thumb.jpg')
  );
$$;

-- Stops one session from filling the free storage.
create or replace function private.has_room(p_session text)
returns boolean language sql stable security definer set search_path = '' as $$
  select count(*) < 400 from storage.objects o
  where o.bucket_id = 'photos' and o.name like p_session || '/%';
$$;

-- Length of a name as people count it. Thai vowels and tone marks above or below a letter are not counted.
create or replace function private.name_length(p_name text)
returns int language sql immutable set search_path = '' as $$
  select char_length(regexp_replace(p_name, '[\u0300-\u036f\u0e31\u0e33-\u0e3a\u0e47-\u0e4e\u200d\ufe0f]', '', 'g'));
$$;

revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated;

drop policy if exists "members read session" on public.sessions;
create policy "members read session" on public.sessions
  for select to authenticated using (private.is_member(id::text));

drop policy if exists "members read members" on public.members;
create policy "members read members" on public.members
  for select to authenticated using (private.is_member(session_id::text));

drop policy if exists "members read squares" on public.squares;
create policy "members read squares" on public.squares
  for select to authenticated using (private.is_member(session_id::text));

-- ---------- Actions the site can call ----------
create or replace function public.create_session(p_name text)
returns json language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := auth.uid();
  v_name text := coalesce(nullif(left(btrim(p_name), 40), ''), '100 Numbers');
  v_abc constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_bytes bytea;
  v_code text;
  v_id uuid;
begin
  if v_user is null then raise exception 'not signed in'; end if;
  if (select count(*) from public.sessions
      where owner_id = v_user and created_at > now() - interval '1 hour') >= 10 then
    return json_build_object('error', 'too_many');
  end if;
  loop
    v_bytes := uuid_send(gen_random_uuid());
    v_code := '';
    for i in 0..5 loop
      v_code := v_code || substr(v_abc, get_byte(v_bytes, i) % 32 + 1, 1);
    end loop;
    insert into public.sessions (code, owner_id, name) values (v_code, v_user, v_name)
      on conflict (code) do nothing returning id into v_id;
    exit when v_id is not null;
  end loop;
  insert into public.members (session_id, user_id) values (v_id, v_user);
  return json_build_object('id', v_id, 'code', v_code, 'name', v_name, 'owner', true);
end $$;

-- Joining needs only the code. A returning person gets their name and color back.
create or replace function public.join_session(p_code text)
returns json language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := auth.uid();
  v_s public.sessions;
  v_m public.members;
begin
  if v_user is null then raise exception 'not signed in'; end if;
  select * into v_s from public.sessions where code = upper(btrim(p_code));
  select * into v_m from public.members where session_id = v_s.id and user_id = v_user;
  if v_m.removed then return json_build_object('error', 'removed'); end if;
  if v_m.user_id is null then
    if (select count(*) from public.join_attempts
        where user_id = v_user and attempted_at > now() - interval '1 hour') >= 20 then
      return json_build_object('error', 'too_many');
    end if;
    if v_s.id is null then
      insert into public.join_attempts (user_id) values (v_user);
      return json_build_object('error', 'not_found');
    end if;
    insert into public.members (session_id, user_id) values (v_s.id, v_user)
      on conflict (session_id, user_id) do nothing;
  end if;
  return json_build_object('id', v_s.id, 'code', v_s.code, 'name', v_s.name,
    'owner', v_s.owner_id = v_user, 'locked', v_s.locked, 'show_location', v_s.show_location,
    'username', case when v_m.color is not null and private.name_length(v_m.username) <= 3 then v_m.username end);
end $$;

create or replace function public.set_profile(p_session uuid, p_username text, p_color text)
returns json language plpgsql security definer set search_path = '' as $$
declare
  v_row public.members;
  v_rule text;
  v_name text := btrim(left(btrim(regexp_replace(normalize(p_username), '\s+', ' ', 'g')), 20));
begin
  if coalesce(v_name, '') = '' then raise exception 'name needed'; end if;
  if private.name_length(v_name) > 3 then return json_build_object('error', 'long'); end if;
  begin
    update public.members set username = v_name, color = lower(p_color)
      where session_id = p_session and user_id = auth.uid() and not removed and p_color is not null returning * into v_row;
  exception when unique_violation then
    get stacked diagnostics v_rule = constraint_name;
    return json_build_object('error', case when v_rule = 'members_color_idx' then 'color' else 'taken' end);
  end;
  if v_row.user_id is null then raise exception 'not a member'; end if;
  return row_to_json(v_row);
end $$;

create or replace function public.rename_session(p_session uuid, p_name text)
returns json language plpgsql security definer set search_path = '' as $$
declare v_row public.sessions;
begin
  if coalesce(btrim(p_name), '') = '' then raise exception 'name needed'; end if;
  update public.sessions set name = left(btrim(p_name), 40)
    where id = p_session and owner_id = auth.uid() returning * into v_row;
  if v_row.id is null then raise exception 'not allowed'; end if;
  return row_to_json(v_row);
end $$;

-- The latest photo wins, but the first finder and time are kept.
-- p_age is how many seconds ago the photo was saved on the phone, for photos sent late after losing signal.
create or replace function public.set_square(p_session uuid, p_number int, p_key text, p_age int default 0,
  p_lat double precision default null, p_lng double precision default null)
returns json language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := auth.uid();
  v_name text;
  v_ses public.sessions;
  v_old public.squares;
  v_row public.squares;
  v_now timestamptz;
  v_at timestamptz;
  v_lat double precision;
  v_lng double precision;
begin
  select username into v_name from public.members where session_id = p_session and user_id = v_user and not removed;
  if v_name is null then raise exception 'not a member'; end if;
  if p_key is null or p_key !~ '^[a-z0-9]{8,24}$' then raise exception 'bad key'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_session::text || ':' || p_number, 0));
  select * into v_ses from public.sessions where id = p_session;
  if v_ses.locked then return json_build_object('error', 'locked'); end if;
  select * into v_old from public.squares where session_id = p_session and number = p_number;
  -- The same photo sent twice, because the first answer got lost.
  if v_old.photo_key = p_key then return json_build_object('row', row_to_json(v_old)); end if;
  -- Five decimals is about one meter. Both values are needed, and only if the host turned locations on.
  if v_ses.show_location and p_lat between -90 and 90 and p_lng between -180 and 180 then
    v_lat := round(p_lat::numeric, 5); v_lng := round(p_lng::numeric, 5);
  end if;
  v_now := clock_timestamp();
  v_at := greatest(v_ses.created_at, v_now - make_interval(secs => greatest(0, coalesce(p_age, 0))));

  if v_old.photo_key is not null and v_old.photo_at > v_at then
    -- A newer photo is already there. Keep it, but credit an earlier find.
    if v_at < v_old.found_at then
      update public.squares set found_at = v_at, found_by = v_user, found_name = v_name, updated_at = v_now
        where session_id = p_session and number = p_number returning * into v_old;
    end if;
    return json_build_object('ignored', true, 'row', row_to_json(v_old));
  end if;

  insert into public.squares (session_id, number, photo_key, user_id, username, updated_at,
      photo_at, found_at, found_by, found_name, lat, lng)
    values (p_session, p_number, p_key, v_user, v_name, v_now, v_at, v_at, v_user, v_name, v_lat, v_lng)
    on conflict (session_id, number) do update
      set photo_key = excluded.photo_key, user_id = excluded.user_id, username = excluded.username,
          updated_at = excluded.updated_at, photo_at = excluded.photo_at,
          lat = excluded.lat, lng = excluded.lng,
          found_at = coalesce(public.squares.found_at, excluded.found_at),
          found_by = coalesce(public.squares.found_by, excluded.found_by),
          found_name = coalesce(public.squares.found_name, excluded.found_name)
    returning * into v_row;
  return json_build_object('old_key', v_old.photo_key, 'row', row_to_json(v_row));
end $$;

-- The sessions this person is in, latest first, for the Sessions tab on the home page.
create or replace function public.my_sessions()
returns json language sql stable security definer set search_path = '' as $$
  select coalesce(json_agg(x order by x.last_at desc), '[]'::json) from (
    select s.code, s.name, s.owner_id = m.user_id as owner,
      (select count(*) from public.squares q where q.session_id = s.id and q.photo_key is not null) as found,
      (select count(*) from public.members o where o.session_id = s.id and not o.removed and o.username is not null) as people,
      greatest(s.created_at, (select max(q.updated_at) from public.squares q where q.session_id = s.id)) as last_at
    from public.members m join public.sessions s on s.id = m.session_id
    where m.user_id = (select auth.uid()) and not m.removed and (m.username is not null or s.owner_id = m.user_id)
    order by last_at desc limit 100
  ) x;
$$;

-- The host removes someone, or lets them back in. Their photos stay either way.
create or replace function public.remove_member(p_session uuid, p_user uuid, p_removed boolean default true)
returns json language plpgsql security definer set search_path = '' as $$
declare v_row public.members;
begin
  if p_user = auth.uid() or not exists (
    select 1 from public.sessions where id = p_session and owner_id = auth.uid()) then
    raise exception 'not allowed';
  end if;
  begin
    update public.members set removed = coalesce(p_removed, true)
      where session_id = p_session and user_id = p_user returning * into v_row;
  exception when unique_violation then
    -- Someone took the name or color in the meantime, so the person picks new ones when they come back.
    update public.members set removed = false, username = null, color = null
      where session_id = p_session and user_id = p_user returning * into v_row;
  end;
  if v_row.user_id is null then raise exception 'not allowed'; end if;
  return row_to_json(v_row);
end $$;

-- Adds, moves or removes a photo's pin. The uploader can do all three. The host can only remove.
create or replace function public.set_location(p_session uuid, p_number int, p_key text,
  p_lat double precision, p_lng double precision)
returns json language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := auth.uid();
  v_ses public.sessions;
  v_row public.squares;
  v_clear boolean := p_lat is null or p_lng is null;
begin
  select * into v_ses from public.sessions where id = p_session;
  if v_ses.id is null or not private.is_member(p_session::text) then raise exception 'not allowed'; end if;
  if not v_clear and (v_ses.locked or not v_ses.show_location) then
    return json_build_object('error', case when v_ses.locked then 'locked' else 'off' end);
  end if;
  update public.squares set updated_at = clock_timestamp(),
      lat = case when v_clear then null else round(p_lat::numeric, 5) end,
      lng = case when v_clear then null else round(p_lng::numeric, 5) end
    where session_id = p_session and number = p_number and photo_key = p_key
      and (user_id = v_user or (v_clear and v_ses.owner_id = v_user))
    returning * into v_row;
  if v_row.number is null then return json_build_object('error', 'gone'); end if;
  return json_build_object('row', row_to_json(v_row));
end $$;

create or replace function public.use_locations(p_session uuid, p_on boolean)
returns json language plpgsql security definer set search_path = '' as $$
declare v_row public.sessions;
begin
  update public.sessions set show_location = coalesce(p_on, false)
    where id = p_session and owner_id = auth.uid() returning * into v_row;
  if v_row.id is null then raise exception 'not allowed'; end if;
  return row_to_json(v_row);
end $$;

-- The host can lock the board so nobody can add, replace or clear photos.
create or replace function public.lock_session(p_session uuid, p_locked boolean)
returns json language plpgsql security definer set search_path = '' as $$
declare v_row public.sessions;
begin
  update public.sessions set locked = coalesce(p_locked, false)
    where id = p_session and owner_id = auth.uid() returning * into v_row;
  if v_row.id is null then raise exception 'not allowed'; end if;
  return row_to_json(v_row);
end $$;

-- The session creator can remove any photo. Others can remove their own.
create or replace function public.remove_square(p_session uuid, p_number int)
returns json language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := auth.uid();
  v_old public.squares;
  v_row public.squares;
begin
  if not private.is_member(p_session::text) then raise exception 'not allowed'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_session::text || ':' || p_number, 0));
  select * into v_old from public.squares where session_id = p_session and number = p_number;
  if v_old.photo_key is null then return json_build_object('error', 'empty'); end if;
  if (select locked from public.sessions where id = p_session) then
    return json_build_object('error', 'locked');
  end if;
  if v_old.user_id is distinct from v_user and not exists (
    select 1 from public.sessions where id = p_session and owner_id = v_user) then
    raise exception 'not allowed';
  end if;
  update public.squares set photo_key = null, photo_at = null, found_at = null, found_by = null, found_name = null, lat = null, lng = null,
      updated_at = clock_timestamp()
    where session_id = p_session and number = p_number returning * into v_row;
  return json_build_object('old_key', v_old.photo_key, 'row', row_to_json(v_row));
end $$;

-- Deleting a session takes two steps: clear the board (so its files can be deleted), then delete it.
create or replace function public.clear_session(p_session uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.sessions where id = p_session and owner_id = auth.uid()) then
    raise exception 'not allowed';
  end if;
  update public.squares set photo_key = null, photo_at = null, found_at = null, found_by = null, found_name = null, lat = null, lng = null,
    updated_at = clock_timestamp() where session_id = p_session;
end $$;

create or replace function public.delete_session(p_session uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  delete from public.sessions where id = p_session and owner_id = auth.uid();
  if not found then raise exception 'not allowed'; end if;
end $$;

revoke all on function
  public.create_session(text), public.join_session(text),
  public.set_profile(uuid, text, text), public.rename_session(uuid, text),
  public.set_square(uuid, int, text, int, double precision, double precision), public.lock_session(uuid, boolean),
  public.set_location(uuid, int, text, double precision, double precision), public.use_locations(uuid, boolean),
  public.my_sessions(), public.remove_member(uuid, uuid, boolean), public.remove_square(uuid, int),
  public.clear_session(uuid), public.delete_session(uuid)
  from public, anon;
grant execute on function
  public.create_session(text), public.join_session(text),
  public.set_profile(uuid, text, text), public.rename_session(uuid, text),
  public.set_square(uuid, int, text, int, double precision, double precision), public.lock_session(uuid, boolean),
  public.set_location(uuid, int, text, double precision, double precision), public.use_locations(uuid, boolean),
  public.my_sessions(), public.remove_member(uuid, uuid, boolean), public.remove_square(uuid, int),
  public.clear_session(uuid), public.delete_session(uuid)
  to authenticated;

-- ---------- Photo storage: JPEG only, 1 MB per file ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('photos', 'photos', true, 1048576, array['image/jpeg'])
on conflict (id) do update set public = true, file_size_limit = 1048576,
  allowed_mime_types = array['image/jpeg'];

drop policy if exists "members list photos" on storage.objects;
create policy "members list photos" on storage.objects for select to authenticated
  using (bucket_id = 'photos' and private.is_member(split_part(name, '/', 1)));

drop policy if exists "members add photos" on storage.objects;
create policy "members add photos" on storage.objects for insert to authenticated
  with check (bucket_id = 'photos' and private.is_member(split_part(name, '/', 1))
    and private.has_room(split_part(name, '/', 1)));

-- A photo on the board can't be deleted directly, only after it was replaced or removed.
drop policy if exists "members delete unused photos" on storage.objects;
create policy "members delete unused photos" on storage.objects for delete to authenticated
  using (bucket_id = 'photos' and private.is_member(split_part(name, '/', 1))
    and not private.photo_in_use(name));

-- ---------- Live updates ----------
do $$
declare t text;
begin
  foreach t in array array['squares', 'members', 'sessions'] loop
    if not exists (select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

select 'Setup finished' as result;
