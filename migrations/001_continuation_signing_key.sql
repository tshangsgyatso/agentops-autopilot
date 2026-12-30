create table if not exists continuation_signing_key (
  id text primary key,
  secret text not null,
  created_at timestamptz not null default now()
);
