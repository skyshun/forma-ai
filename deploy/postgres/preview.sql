-- This instance holds only synthetic data in transaction-local temp tables.
\getenv preview_password PREVIEW_PASSWORD
CREATE ROLE forma_preview LOGIN PASSWORD :'preview_password';
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE forma_preview TO forma_preview;
