create table if not exists hosted_model_quota (
  day text primary key,
  calls integer not null default 0,
  neurons double precision not null default 0
);
