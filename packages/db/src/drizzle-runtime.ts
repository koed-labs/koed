import { createRequire } from "node:module";

// Drizzle's CommonJS exports avoid repeatedly parsing its large package map
// when starting a Worker. Keep schema and queries on the same runtime.
const load = createRequire(import.meta.url);
export const {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql
} = load("drizzle-orm") as typeof import("drizzle-orm");
export const { migrate } = load(
  "drizzle-orm/node-postgres/migrator"
) as typeof import("drizzle-orm/node-postgres/migrator");
export const { readMigrationFiles } = load(
  "drizzle-orm/migrator"
) as typeof import("drizzle-orm/migrator");
export const {
  alias,
  bigint,
  bigserial,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  halfvec,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  vector
} = load("drizzle-orm/pg-core") as typeof import("drizzle-orm/pg-core");
export { type AnyPgColumn } from "drizzle-orm/pg-core";
export const { drizzle } = load(
  "drizzle-orm/node-postgres"
) as typeof import("drizzle-orm/node-postgres");
export { type NodePgDatabase } from "drizzle-orm/node-postgres";
