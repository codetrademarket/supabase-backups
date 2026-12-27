/**
 * Puts a backup back, into a new and empty Supabase project. It refuses a project
 * where people or lines already are, so it can't make anything worse.
 */
import { existsSync, openAsBlob } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask, database, main, need, Problem, run, Shelf, unlock } from "./shelf.mjs";

const room = await mkdtemp(join(tmpdir(), "restore-"));
const TABLES = "select count(*) from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p')";

await main(async () => {
  const db = database("RESTORE_DB_URL"),
    site = need("RESTORE_URL", "The address of the new project, https://….supabase.co").replace(/\/$/, ""),
    key = need("RESTORE_SECRET_KEY", "The secret key of the new project."),
    password = need("BACKUP_PASSWORD", "The one the backup was locked with. It is in your password manager."),
    day = (process.env.DAY ?? "").trim(),
    shelf = await new Shelf(need("GITHUB_REPOSITORY", ""), need("GITHUB_TOKEN", "")).open(),
    all = await shelf.list(),
    copies = all.filter((a) => a.name.startsWith("data-")),
    pick = day ? copies.find((a) => a.name.includes(day)) : copies[0];
  if (!copies.length) throw new Problem("There is no backup yet.");
  if (!pick) throw new Problem(`There is no backup of ${day}. There are: ${copies.map((a) => /\d{4}-\d\d-\d\d/.exec(a.name)[0]).join(", ")}`);

  // the last step of the database part leaves this note, so a second try can go on with the files
  const note = `put back from ${pick.name}`,
    there = (await ask(db, "select coalesce(obj_description('public'::regnamespace), '')")) === note;
  if (there) console.log("The database is back already. Going on with the files.");
  else await data(db, pick, note, shelf, password);

  const box = join(room, "files");
  await mkdir(box);
  let open = false;
  for (const pack of all.filter((a) => a.name.startsWith("files-"))) {
    console.log(`Opening ${pack.name}…`);
    await shelf.get(pack, join(room, "files.gpg"));
    try {
      await unlock(join(room, "files.gpg"), join(room, "files.tar"), password);
    } catch (e) {
      if (!(e instanceof Problem)) throw e;
      console.log("  It was locked with another password. Trying an older one.");
      continue;
    }
    await run("tar", ["-xf", join(room, "files.tar"), "-C", box]);
    open = true;
    break;
  }
  if (!open) return console.log("There is no copy of files that this password opens. The database is back.");
  const { buckets, files: line } = JSON.parse(await readFile(join(box, "list.json"), "utf8")),
    head = { apikey: key, authorization: `Bearer ${key}` };
  for (const b of buckets) {
    const r = await fetch(`${site}/storage/v1/bucket`, { method: "POST", headers: { ...head, "content-type": "application/json" }, body: JSON.stringify({ ...b, name: b.id }) }).catch(() => null);
    // a bucket that is there already is fine
    if (!r?.ok && !/exist|duplicate/i.test((await r?.text()) ?? "")) console.log(`  The bucket ${b.id} could not be made. Make it by hand and run this again.`);
  }
  let sent = 0,
    lost = 0;
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      for (let f; (f = line.shift()); ) {
        if (!existsSync(join(box, f.at))) {
          lost++;
          continue;
        }
        const r = await fetch(`${site}/storage/v1/object/${f.at.split("/").map(encodeURIComponent).join("/")}`, { method: "POST", headers: { ...head, "content-type": f.type ?? "application/octet-stream", "x-upsert": "true" }, body: await openAsBlob(join(box, f.at)) }).catch(() => null);
        if (r?.ok) sent++;
        else if (lost++ < 3) console.log(`  ${f.at}: ${r ? `${r.status} ${(await r.text()).slice(0, 200)}` : "no connection"}`);
      }
    }),
  );
  if (!sent && lost) throw new Error("None of the files could be put back. Is RESTORE_SECRET_KEY the one of the new project?");
  console.log(`${sent} files are back.${lost ? ` ${lost} are missing.` : ""}`);
}, room);

/** Every table, all or nothing. */
async function data(db, pick, note, shelf, password) {
  const people = Number(await ask(db, "select count(*) from auth.users"));
  if (people) throw new Problem(`There are ${people} accounts in that project already. A backup only goes into a new, empty one.`);
  console.log(`Opening ${pick.name}…`);
  const box = join(room, "data");
  await mkdir(box);
  await shelf.get(pick, join(room, "data.gpg"));
  await unlock(join(room, "data.gpg"), join(room, "data.tar.gz"), password);
  await run("tar", ["-xzf", join(room, "data.tar.gz"), "-C", box]);
  const about = JSON.parse(await readFile(join(box, "about.json"), "utf8")),
    names = Object.keys(about.counts),
    count = async (t) => Number(await ask(db, `select count(*) from public."${t.replace(/"/g, '""')}"`));
  if ((await ask(db, TABLES)) === "0") {
    console.log("Making the tables and rules…");
    const id = (s) => `"${s.replace(/"/g, '""')}"`;
    for (const x of about.extensions)
      await ask(db, `create schema if not exists ${id(x.schema)}; create extension if not exists ${id(x.name)} with schema ${id(x.schema)}`).catch(() => console.log(`  The extension ${x.name} could not be switched on. If the next step fails, do it under Database, Extensions.`));
    // the schema itself is there in every project
    const sql = (await readFile(join(box, "tables.sql"), "utf8")).replace(/^(CREATE SCHEMA public|COMMENT ON SCHEMA public[^;]*|ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin[^;]*);$/gm, "");
    await writeFile(join(box, "tables.sql"), sql);
    await run("psql", [db, "-X", "-q", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-f", join(box, "tables.sql")]);
  } else {
    for (const t of names) if ((await ask(db, `select to_regclass('public."${t}"') is not null`)) !== "t") throw new Problem(`The table ${t} isn't in that project. Use an empty project, or run your own migrations first.`);
  }
  // lines that a migration already put in are in the backup too
  // "replica" means: put the lines in as they are, and don't act on them. No mail goes out, nothing is made twice
  await run("psql", [db, "-X", "-q", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-c", "set session_replication_role = replica", ...(names.length ? ["-c", `truncate ${names.map((t) => `public."${t}"`).join(", ")}`] : []), "-f", join(box, "data.sql")]);
  let wrong = 0;
  for (const t of names) {
    const now = await count(t);
    if (now === about.counts[t]) continue;
    wrong++;
    console.log(`  ${t}: ${now} of ${about.counts[t]}`);
  }
  if (wrong) throw new Error(`${wrong} tables don't have what they should have`);
  const extra = existsSync(join(box, "extra.json")) ? JSON.parse(await readFile(join(box, "extra.json"), "utf8")) : [],
    left = [];
  for (const line of extra)
    await run("psql", [db, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", line]).catch((e) => {
      if (!/already exists/.test(e.message)) left.push(line);
    });
  if (left.length) console.log(`These lines have to be run by hand in the SQL Editor of the new project:\n${left.join("\n")}`);
  await ask(db, `comment on schema public is '${note.replace(/'/g, "''")}'`);
  console.log(`The database is back as it was on ${about.day}: ${names.length} tables, ${about.people} accounts.`);
}
