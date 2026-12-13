-- The Drawing Board schema (idempotent)
create table if not exists notes (
  id          text primary key,
  name        text not null,
  device      text not null,
  text_body   text not null default '',
  strokes     jsonb,
  cw          int,
  ch          int,
  color       text,                  -- hex note paper colour; null = default yellow
  x           real not null,
  y           real not null,
  w           real not null,
  h           real not null,
  pinned      boolean not null default false,
  media_id    text,
  media_kind  text,                  -- 'image' | 'video'
  created_at  timestamptz not null default now()
);
alter table notes add column if not exists parent_id text;
alter table notes add column if not exists etch_status text not null default 'pending';
alter table notes add column if not exists etch_tx text;
alter table notes add column if not exists npc boolean not null default false;
alter table notes add column if not exists media_url text;
alter table notes add column if not exists no bigserial;
alter table notes add column if not exists parent_no bigint;
alter table notes add column if not exists reports jsonb not null default '[]';
alter table notes add column if not exists etch_memo text;
alter table notes add column if not exists media_meta jsonb;
create table if not exists settings (
  k text primary key,
  v text not null
);
create index if not exists notes_x_idx on notes (x);
create index if not exists notes_y_idx on notes (y);
create index if not exists notes_created_idx on notes (created_at desc);

create table if not exists media (
  id         text primary key,
  device     text not null,
  mime       text not null,
  bytes      bytea not null,
  kind       text not null,          -- 'image' | 'video'
  approved   boolean not null default false,
  used       boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists usernames (
  key        text primary key,       -- lowercased
  display    text not null,
  device     text not null,
  created_at timestamptz not null default now()
);

