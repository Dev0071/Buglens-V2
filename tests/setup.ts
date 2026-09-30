/**
 * Vitest setup: environment defaults so config can load without a .env.
 * Nothing here connects to Postgres or Redis; unit tests don't need them.
 */
process.env.NODE_ENV = "test";
process.env.DATABASE_URL ??= "postgres://buglens:buglens@localhost:5432/buglens_test";
process.env.BUGLENS_ADMIN_TOKEN ??= "test-admin-token-0123456789";
process.env.LOG_LEVEL ??= "error";

export {};
