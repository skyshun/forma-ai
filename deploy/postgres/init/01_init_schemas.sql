-- Executed once by the bootstrap identity on an empty volume.
\getenv core_password POSTGRES_CORE_PASSWORD
\getenv read_password POSTGRES_READONLY_PASSWORD
CREATE ROLE forma_core LOGIN PASSWORD :'core_password';
CREATE ROLE forma_readonly LOGIN PASSWORD :'read_password';
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA forma_sys;
CREATE SCHEMA app_data AUTHORIZATION forma_core;
GRANT USAGE ON SCHEMA forma_sys TO forma_core;
ALTER DEFAULT PRIVILEGES IN SCHEMA forma_sys
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO forma_core;
ALTER DEFAULT PRIVILEGES IN SCHEMA forma_sys
    GRANT USAGE, SELECT ON SEQUENCES TO forma_core;
GRANT USAGE ON SCHEMA app_data TO forma_readonly;
ALTER DEFAULT PRIVILEGES FOR ROLE forma_core IN SCHEMA app_data
    GRANT SELECT ON TABLES TO forma_readonly;
ALTER ROLE forma_readonly SET search_path = app_data;
ALTER ROLE forma_readonly SET default_transaction_read_only = on;
ALTER ROLE forma_readonly SET statement_timeout = '5s';
