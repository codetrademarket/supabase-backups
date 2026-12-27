/**
 * Copies a Supabase project: every table, the accounts, and the files in your
 * buckets. The copy is locked with BACKUP_PASSWORD before it leaves the machine
 * and lands in a draft release of this repository.
 *
 *   data-2026-12-25_14MB.tar.gz.gpg   the database. Every day for two weeks, then
 *                                     one a week, eight weeks at most
 *   files-2026-12-25.tar.gpg          the files, the newest three
 *
 * Copying is traffic, and the free plan counts it. So a big database is copied
 * less often than every day, and a file is only fetched once: the old copy comes
 * back from GitHub, and only what is new is added to it.
 */
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ask, database, lock, main, need, Problem, run, Shelf, unlock } from "./shelf.mjs";

const DAY = 864e5,
  today = (process.env.BACKUP_DAY ? new Date(process.env.BACKUP_DAY) : new Date()).toISOString().slice(0, 10),
  days = (name) => Math.round((Date.parse(today) - Date.parse(/\d{4}-\d\d-\d\d/.exec(name)?.[0] ?? today)) / DAY),
  mb = (n) => `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`;
/** What copies of the database may draw in a month, and what new files may draw in one go. */
const MONTH = Number(process.env.MONTH_MB || 1000) * 1e6,
  NIGHT = Number(process.env.FILES_MB || 150) * 1e6;

const said = [];
const say = (s) => (said.push(s), console.log(s));

/** Which copies go: all but two weeks of days and eight weeks of one a week. */
export function old(names) {
  const keep = new Set(),
    weeks = new Set();
  for (const n of [...names].sort().reverse()) {
    const d = days(n);
    if (d < 14) keep.add(n);
    else if (d < 56) {
      const week = Math.floor(d / 7);
      if (!weeks.has(week)) keep.add(n);
      weeks.add(week);
    }
  }
  return names.filter((n) => !keep.has(n));
}
/** Days from one copy to the next, so that a month of them stays small. At least one a week. */
export const pace = (bytes) => Math.min(7, Math.max(1, Math.ceil((bytes * 30) / MONTH)));

const COUNTS = `select coalesce(jsonb_object_agg(t, n), '{}') from (select c.relname t, (xpath('/row/n/text()', query_to_xml('select count(*) n from public.' || quote_ident(c.relname), false, true, '')))[1]::text::int n from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and not c.relispartition) x`;
/** Two things that belong to a project and aren't in the schema "public": the rules for files, and what happens when somebody signs up. */
const EXTRA = `select coalesce(jsonb_agg(line), '[]') from (
  select format('create policy %I on storage.objects as %s for %s to %s%s%s;', policyname, permissive, cmd, (select string_agg(quote_ident(r), ', ') from unnest(roles) r), ' using (' || qual || ')', ' with check (' || with_check || ')') line from pg_policies where schemaname = 'storage' and tablename = 'objects'
  union all select pg_get_triggerdef(oid) || ';' from pg_trigger where tgrelid = 'auth.users'::regclass and not tgisinternal) x`;

async function data(room, db, password, shelf) {
  const have = (await shelf.list()).filter((a) => a.name.startsWith("data-")),
    last = have[0],
    size = Number(/_(\d+)MB/.exec(last?.name ?? "")?.[1] ?? 0) * 1e6;
  if (last && days(last.name) < pace(size) && !process.env.BACKUP_NOW) return say(`The database: nothing to do. The last copy is ${days(last.name)} days old, and one every ${pace(size)} is enough at ${mb(size)}.`);
  const box = join(room, "data");
  await mkdir(box);
  await run("pg_dump", [db, "--data-only", "--no-owner", "--no-privileges", "-t", "public.*", "-t", "auth.users", "-t", "auth.identities", "-f", join(box, "data.sql")]);
  await run("pg_dump", [db, "--schema-only", "--no-owner", "-n", "public", "-f", join(box, "tables.sql")]);
  const text = await readFile(join(box, "data.sql"), "utf8");
  if (!/PostgreSQL database dump complete/.test(text.slice(-400))) throw new Error("The copy of the database stops in the middle");
  const counts = JSON.parse(await ask(db, COUNTS)),
    people = Number(await ask(db, "select count(*) from auth.users"));
  await writeFile(join(box, "extra.json"), await ask(db, EXTRA));
  const extensions = JSON.parse(await ask(db, "select coalesce(jsonb_agg(jsonb_build_object('name', extname, 'schema', nspname)), '[]') from pg_extension e join pg_namespace n on n.oid = extnamespace where extname <> 'plpgsql'"));
  await writeFile(join(box, "about.json"), JSON.stringify({ day: today, code: process.env.GITHUB_SHA ?? null, people, extensions, counts }, null, 2));
  const raw = Buffer.byteLength(text),
    name = `data-${today}_${Math.ceil(raw / 1e6)}MB.tar.gz.gpg`,
    pack = join(room, "data.tar.gz"),
    locked = join(room, name);
  await run("tar", ["-czf", pack, "-C", box, "."]);
  await lock(pack, locked, password);
  // opened again and compared, because a copy that can't be opened is none
  await unlock(locked, pack + ".again", password);
  if ((await sum(pack)) !== (await sum(pack + ".again"))) throw new Error("The locked copy doesn't open to the same thing");
  await shelf.put(name, locked);
  say(`The database: copied. ${Object.keys(counts).length} tables, ${people} accounts, ${mb(raw)}, locked ${mb((await stat(locked)).size)}.`);
  const gone = new Set(old([...have.map((a) => a.name), name]));
  for (const a of have) if (gone.has(a.name)) await shelf.drop(a);
}
const sum = async (f) => {
  const h = createHash("sha256");
  await pipeline(createReadStream(f), h);
  return h.digest("hex");
};

async function files(room, db, password, shelf) {
  const want = (process.env.BUCKETS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (want[0] === "none") return say("The files: switched off (BUCKETS is none).");
  const buckets = JSON.parse(await ask(db, `select coalesce(jsonb_agg(jsonb_build_object('id', id, 'public', public, 'file_size_limit', file_size_limit, 'allowed_mime_types', allowed_mime_types)), '[]') from storage.buckets`)).filter((b) => !want.length || want.includes(b.id));
  if (!buckets.length) return say("The files: there are no buckets.");
  const list = JSON.parse(await ask(db, `select coalesce(jsonb_agg(jsonb_build_object('at', bucket_id || '/' || name, 'size', coalesce((metadata ->> 'size')::bigint, 0), 'type', metadata ->> 'mimetype') order by created_at), '[]') from storage.objects where bucket_id in (${buckets.map((b) => `'${b.id.replace(/'/g, "''")}'`).join(", ")})`));
  const total = list.reduce((n, f) => n + f.size, 0);
  // GitHub takes files up to 2 GB
  if (total > 1.8e9) return say(`The files: too big for this kind of copy (${mb(total)}). Choose fewer buckets with BUCKETS, or use another storage for them.`);
  const box = join(room, "files"),
    have = (await shelf.list()).filter((a) => a.name.startsWith("files-"));
  await mkdir(box);
  if (have[0]) {
    const locked = join(room, "old.gpg"),
      pack = join(room, "old.tar");
    await shelf.get(have[0], locked);
    try {
      await unlock(locked, pack, password);
      await run("tar", ["-xf", pack, "-C", box]);
    } catch (e) {
      if (!(e instanceof Problem)) throw e;
      say("The files: BACKUP_PASSWORD was changed. The older copies stay locked with the old one, and a new one starts from the beginning.");
    }
    await Promise.all([rm(locked, { force: true }), rm(pack, { force: true })]);
  }
  const wanted = new Map(list.map((f) => [f.at, f])),
    there = (await readdir(box, { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map((f) => relative(box, join(f.parentPath, f.name)));
  // what was deleted in the project goes here too
  let gone = 0;
  for (const f of there) {
    if (f === "list.json" || wanted.has(f)) continue;
    await rm(join(box, f));
    gone++;
  }
  const fresh = list.filter((f) => !existsSync(join(box, f.at)));
  const site = need("SUPABASE_URL", "Supabase, Settings, Data API: the address of the project.").replace(/\/$/, ""),
    key = need("SUPABASE_SECRET_KEY", "Supabase, Settings, API Keys: the secret key.");
  let drawn = 0,
    got = 0,
    missed = 0;
  const line = [...fresh];
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      for (let f; drawn < NIGHT && (f = line.shift()); ) {
        const r = await fetch(`${site}/storage/v1/object/${f.at.split("/").map(encodeURIComponent).join("/")}`, { headers: { apikey: key, authorization: `Bearer ${key}` } }).catch(() => null);
        if (!r?.ok) {
          // deleted a moment ago, or a bad connection: tomorrow is another day
          missed++;
          await r?.body?.cancel();
          continue;
        }
        const to = join(box, f.at);
        await mkdir(dirname(to), { recursive: true });
        await pipeline(Readable.fromWeb(r.body), createWriteStream(to + ".part"));
        await rename(to + ".part", to);
        drawn += f.size;
        got++;
      }
    }),
  );
  if (fresh.length && !got && missed > 3) throw new Error(`None of ${missed} files could be fetched. Is SUPABASE_SECRET_KEY still the right one?`);
  const rest = fresh.length - got - missed;
  if (!got && !gone && have.length) return say(`The files: nothing new. ${list.length} files, ${mb(total)}.`);
  if (!list.length) return say("The files: there are none yet.");
  await writeFile(join(box, "list.json"), JSON.stringify({ buckets, files: list }));
  const name = `files-${today}.tar.gpg`,
    pack = join(room, "files.tar"),
    locked = join(room, name);
  await run("tar", ["-cf", pack, "-C", box, "."]);
  await lock(pack, locked, password);
  await shelf.put(name, locked);
  for (const a of have.filter((a) => a.name !== name).slice(2)) await shelf.drop(a);
  say(`The files: ${got} new, ${gone} gone, ${list.length} in all, ${mb(total)}.${missed ? ` ${missed} couldn't be fetched and are tried again next time.` : ""}${rest ? ` ${rest} more follow next time, to go easy on the traffic.` : ""}`);
}

if (process.argv[1]?.endsWith("backup.mjs")) {
  const room = await mkdtemp(join(tmpdir(), "backup-"));
  await main(async () => {
    const db = database("SUPABASE_DB_URL"),
      password = need("BACKUP_PASSWORD", "Think of a long one, keep it in your password manager, and put it into the secrets of the repository."),
      shelf = await new Shelf(need("GITHUB_REPOSITORY", "GitHub sets this by itself."), need("GITHUB_TOKEN", "GitHub sets this by itself.")).open();
    if (password.length < 12) throw new Problem("BACKUP_PASSWORD is too short. Take at least 12 letters.");
    await data(room, db, password, shelf);
    await files(room, db, password, shelf);
    if (process.env.GITHUB_STEP_SUMMARY) await writeFile(process.env.GITHUB_STEP_SUMMARY, said.map((s) => `- ${s}`).join("\n") + "\n", { flag: "a" });
  }, room);
}
