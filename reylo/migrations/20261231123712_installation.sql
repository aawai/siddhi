create table installation (
  singleton boolean default true not null,
  id uuid default uuidv7() not null,
  format_version integer default 1 not null,
  pg_major integer default 19 not null,
  generation integer default 1 not null,
  safe_mode boolean default false not null,
  constraint installation_format_version_check check (format_version > 0),
  constraint installation_generation_check check (generation > 0),
  constraint installation_singleton_check check (singleton),
  constraint installation_pkey primary key (singleton),
  constraint installation_id_key unique (id)
);
