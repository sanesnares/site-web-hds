-- 92 Rush — classement saison 4 (pseudo ↔ device_id)
-- Coller dans Supabase → SQL Editor → Run

create table if not exists public.players (
  device_id text primary key check (char_length(device_id) between 8 and 64),
  name text not null,
  name_key text generated always as (lower(name)) stored,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists players_name_key_uidx on public.players (name_key);

create table if not exists public.scores (
  id bigserial primary key,
  season int not null default 4,
  name text not null,
  name_key text generated always as (lower(name)) stored,
  device_id text references public.players(device_id) on delete set null,
  time_ms int not null check (time_ms >= 0 and time_ms <= 32400000),
  meters int not null check (meters >= 0 and meters <= 5000),
  cams int not null check (cams >= 0 and cams <= 999),
  win boolean not null default false,
  at timestamptz not null default now(),
  rose_at timestamptz
);
create unique index if not exists scores_season_name_uidx on public.scores (season, name_key);
create index if not exists scores_season_rank_idx on public.scores (season, win desc, time_ms asc, meters desc);

-- Accès uniquement via service_role côté API Vercel (pas d’anon côté front)
alter table public.players enable row level security;
alter table public.scores enable row level security;

-- Saison 5 : code secret (4 chiffres, haché côté API) pour récupérer son pseudo
-- sur un autre navigateur / téléphone. À lancer une fois dans le SQL Editor.
alter table public.players add column if not exists pin_hash text;
alter table public.players add column if not exists pin_fails int not null default 0;
alter table public.players add column if not exists pin_lock_until timestamptz;

-- Clics vers Listenify (compteur, écriture seule via l'API /api/click).
-- Nouvelle table : ne touche ni à players ni à scores. Pas d'IP stockée.
create table if not exists public.link_clicks (
  id bigserial primary key,
  at timestamptz not null default now(),
  device_id text check (device_id is null or char_length(device_id) between 8 and 64),
  place text not null check (char_length(place) <= 24),
  target text not null check (char_length(target) <= 80)
);
create index if not exists link_clicks_at_idx on public.link_clicks (at);
alter table public.link_clicks enable row level security;

-- Journal des parties (une ligne par fin de partie, écriture seule via l'API /api/run).
-- Nouvelle table : ne touche ni à players ni à scores. Pas d'IP stockée.
create table if not exists public.runs (
  id bigserial primary key,
  at timestamptz not null default now(),
  device_id text check (device_id is null or char_length(device_id) between 8 and 64),
  season int not null,
  reason text not null check (char_length(reason) <= 16),
  win boolean not null default false,
  meters int not null check (meters between 0 and 5000),
  cams int not null check (cams between 0 and 999),
  time_ms int not null check (time_ms between 0 and 32400000),
  new_record boolean not null default false,
  jet boolean not null default false,
  shoe boolean not null default false,
  platform text check (platform is null or platform in ('mobile','desktop')),
  death_n int
);
create index if not exists runs_at_idx on public.runs (at);
alter table public.runs enable row level security;

-- Flèches du classement (montées / descentes sur 30 min).
-- Nouvelle table : ne touche ni à players ni à scores. Une « photo » du top (id de score → rang)
-- à chaque changement d'ordre ; l'API efface elle-même les photos devenues inutiles.
create table if not exists public.board_snapshots (
  id bigserial primary key,
  at timestamptz not null default now(),
  season int not null,
  ranks jsonb not null
);
create index if not exists board_snapshots_season_at_idx on public.board_snapshots (season, at);
alter table public.board_snapshots enable row level security;

-- Sauvegarde de progression (camemberts, charges, achats) liée au pseudo + code.
-- Nouvelle table : ne touche ni à players ni à scores. Écriture seule via l'API /api/save.
-- owner_key = empreinte du code du compte (un pseudo repris par quelqu'un d'autre n'hérite de rien).
create table if not exists public.player_saves (
  name_key text primary key check (char_length(name_key) between 1 and 40),
  owner_key text not null,
  rev int not null default 1,
  data jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.player_saves enable row level security;
