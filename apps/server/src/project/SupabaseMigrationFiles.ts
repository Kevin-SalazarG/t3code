import { SupabaseDatabaseError } from "@t3tools/contracts/supabaseDatabase";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const MAX_SQL_BYTES = 500_000;
const FILE = /^(\d{14})_([a-z][a-z0-9_]{0,79})\.sql$/;
const PREFIX = "supabase/migrations/";
const localError = (error: { readonly _tag: string }) =>
  error._tag === "SupabaseDatabaseError"
    ? (error as SupabaseDatabaseError)
    : new SupabaseDatabaseError({ code: "persistence" });

const directory = Effect.fn("SupabaseMigrationFiles.directory")(function* (
  root: string,
  create: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const canonicalRoot = yield* fs.realPath(root);
  const inside = (candidate: string) => {
    const relative = path.relative(canonicalRoot, candidate);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  for (const segment of ["supabase", path.join("supabase", "migrations")]) {
    const candidate = path.join(canonicalRoot, segment);
    if ((yield* fs.exists(candidate)) && !inside(yield* fs.realPath(candidate)))
      return yield* new SupabaseDatabaseError({ code: "invalid_migration" });
  }
  const destination = path.join(canonicalRoot, "supabase", "migrations");
  if (create) yield* fs.makeDirectory(destination, { recursive: true });
  return destination;
}, Effect.mapError(localError));

const checksum = Effect.fn("SupabaseMigrationFiles.checksum")(function* (sql: string) {
  const digest = yield* Digest.Digest;
  return Hex.encode(
    yield* digest.digest(Digest.sha256, new TextEncoder().encode(sql)).pipe(Effect.orDie),
  );
});

export const read = Effect.fn("SupabaseMigrationFiles.read")(function* (
  root: string,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const name = file.startsWith(PREFIX) ? file.slice(PREFIX.length) : file;
  const match = FILE.exec(name);
  if (!match) return yield* new SupabaseDatabaseError({ code: "invalid_migration" });
  const destination = path.join(yield* directory(root, false), name);
  const info = yield* fs.lstat(destination);
  if (info.type !== "File" || info.size > MAX_SQL_BYTES)
    return yield* new SupabaseDatabaseError({ code: "invalid_migration" });
  const sql = yield* fs.readFileString(destination);
  if (sql.includes("\0")) return yield* new SupabaseDatabaseError({ code: "invalid_migration" });
  return {
    file: `${PREFIX}${name}`,
    version: match[1]!,
    name: match[2]!,
    checksum: yield* checksum(sql),
    sql,
  };
}, Effect.mapError(localError));

export const list = Effect.fn("SupabaseMigrationFiles.list")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const destination = yield* directory(root, false);
  if (!(yield* fs.exists(destination))) return [];
  const names = (yield* fs.readDirectory(destination)).filter((name) => FILE.test(name)).sort();
  if (names.length > 2000) return yield* new SupabaseDatabaseError({ code: "result_too_large" });
  if (new Set(names.map((name) => name.slice(0, 14))).size !== names.length)
    return yield* new SupabaseDatabaseError({ code: "migration_conflict" });
  return yield* Effect.forEach(names, (name) => read(root, name), { concurrency: 4 });
}, Effect.mapError(localError));

export const create = Effect.fn("SupabaseMigrationFiles.create")(function* (
  root: string,
  name: string,
  query: string,
  afterVersion: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (
    !/^[a-z][a-z0-9_]{0,79}$/.test(name) ||
    !query.trim() ||
    query.includes("\0") ||
    new TextEncoder().encode(query).length > MAX_SQL_BYTES
  )
    return yield* new SupabaseDatabaseError({ code: "invalid_migration" });
  if (/^\s*--\s*pg-delta:\s*transaction\s*=\s*false\b/im.test(query))
    return yield* new SupabaseDatabaseError({ code: "unsupported_migration" });
  const destination = yield* directory(root, true);
  const localVersions = (yield* fs.readDirectory(destination)).flatMap((file) => {
    const match = FILE.exec(file);
    return match ? [match[1]!] : [];
  });
  const latest = [...localVersions, ...(afterVersion === undefined ? [] : [afterVersion])]
    .sort()
    .at(-1);
  let millis = yield* Clock.currentTimeMillis;
  if (latest?.match(/^\d{14}$/)) {
    const parsed = DateTime.make(
      `${latest.slice(0, 4)}-${latest.slice(4, 6)}-${latest.slice(6, 8)}T${latest.slice(8, 10)}:${latest.slice(10, 12)}:${latest.slice(12, 14)}Z`,
    );
    if (Option.isSome(parsed))
      millis = Math.max(millis, DateTime.toEpochMillis(parsed.value) + 1000);
  }
  const version = DateTime.formatIso(DateTime.makeUnsafe(millis))
    .replaceAll(/\D/g, "")
    .slice(0, 14);
  const file = `${version}_${name}.sql`;
  yield* fs.writeFileString(path.join(destination, file), `${query.trim()}\n`, { flag: "wx" });
  return yield* read(root, file);
}, Effect.mapError(localError));
