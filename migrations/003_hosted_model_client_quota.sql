create table if not exists hosted_model_client_quota (
  client_key text not null,
  window_start bigint not null,
  calls integer not null default 0,
  primary key (client_key, window_start)
);
