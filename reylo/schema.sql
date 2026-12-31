create table installation (
    singleton boolean primary key default true check (singleton),
    id uuid not null unique default uuidv7(),
    format_version integer not null default 1 check (format_version > 0),
    pg_major integer not null default 19,
    generation integer not null default 1 check (generation > 0),
    safe_mode boolean not null default false
);
