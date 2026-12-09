-- Runs once, on first start of an empty Postgres volume
-- (mounted into /docker-entrypoint-initdb.d by both compose files).
-- Each microservice owns its own database.
CREATE DATABASE chess_auth_db;
CREATE DATABASE chess_game_db;
