#!/bin/sh
# Runs once, when the database volume is created. The synthetic application
# gets its own database and login, so it can never touch OVXA's data.
set -eu
psql -v ON_ERROR_STOP=1 -v password="$TRAVEL_DB_PASSWORD" -U "$POSTGRES_USER" <<'SQL'
CREATE ROLE travel LOGIN PASSWORD :'password';
CREATE DATABASE ovxa_travel OWNER travel;
REVOKE CONNECT ON DATABASE ovxa_travel FROM PUBLIC;
REVOKE CONNECT ON DATABASE ovxa FROM PUBLIC;
SQL
