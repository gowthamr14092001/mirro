create table users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  name text not null,
  password_hash text,
  is_bot boolean not null default false,
  created_at timestamptz not null default now()
);
create table workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);
create type member_role as enum ('viewer', 'commenter', 'editor', 'owner');
create table workspace_members (
  workspace_id uuid not null references workspaces on delete cascade,
  user_id uuid not null references users on delete cascade,
  role member_role not null,
  primary key (workspace_id, user_id)
);
create index on workspace_members (user_id);
create table boards (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces on delete cascade,
  name text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index on boards (workspace_id);
create table board_members (
  board_id uuid not null references boards on delete cascade,
  user_id uuid not null references users on delete cascade,
  role member_role not null,
  primary key (board_id, user_id)
);
create index on board_members (user_id);
create table share_links (
  token text primary key,
  board_id uuid not null references boards on delete cascade,
  role member_role not null check (role <> 'owner'),
  created_at timestamptz not null default now()
);
create index on share_links (board_id);

-- A board is its snapshot plus every remaining row of board_updates, merged in any order.
create table board_snapshots (
  board_id uuid primary key references boards on delete cascade,
  state bytea not null,
  updated_at timestamptz not null default now()
);
create table board_updates (
  id bigserial primary key,
  board_id uuid not null references boards on delete cascade,
  data bytea not null,
  created_at timestamptz not null default now()
);
create index on board_updates (board_id, id);
create table board_versions (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references boards on delete cascade,
  kind text not null check (kind in ('auto', 'manual', 'before_restore')),
  label text not null,
  created_by uuid references users on delete set null,
  objects jsonb not null,
  object_count int not null,
  created_at timestamptz not null default now()
);
create index on board_versions (board_id, created_at desc);

create table comments (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references boards on delete cascade,
  object_id text,
  parent_id uuid references comments on delete cascade,
  author_id uuid not null references users on delete cascade,
  body text not null,
  mentions uuid[] not null default '{}',
  resolved_at timestamptz,
  created_at timestamptz not null default now()
);
create index on comments (board_id, created_at);
create table notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users on delete cascade,
  comment_id uuid not null references comments on delete cascade,
  kind text not null check (kind in ('mention', 'reply')),
  read_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, comment_id)
);
create index on notifications (user_id, created_at desc);

create table ai_jobs (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references boards on delete cascade,
  user_id uuid not null references users on delete cascade,
  kind text not null check (kind in ('cluster', 'diagram', 'summary', 'critique')),
  input jsonb not null,
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  stage text not null default 'Waiting to start',
  progress int not null default 0,
  error text,
  engine text,
  attempts int not null default 0,
  run_after timestamptz not null default now(),
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index on ai_jobs (run_after) where status in ('queued', 'running');
create index on ai_jobs (board_id, created_at desc);

insert into users (id, email, name, is_bot)
values ('00000000-0000-4000-8000-0000000000a1', 'ai@mirro.invalid', 'Mirro AI', true);
