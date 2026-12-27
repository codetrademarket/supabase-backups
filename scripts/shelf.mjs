/**
 * What the backup and the way back both need: running a program, locking a file
 * with the password, and the place where the copies lie.
 *
 * That place is a release called "Backups" in the private repository. It is a
 * draft, so only people who may change the repository see it, and GitHub doesn't
 * count its size (every file under 2 GB).
 */
import { spawn } from "node:child_process";
import { createWriteStream, openAsBlob } from "node:fs";
import { rm } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** Something you can do something about. The line is all that is shown. */
export class Problem extends Error {}
export const need = (name, hint) => {
  const v = (process.env[name] ?? "").trim();
  if (!v) throw new Problem(`${name} is missing. ${hint}`);
  return v;
};

/** Runs a program and gives back what it wrote. `input` goes in, and never shows up in a list of running programs. */
export function run(cmd, args, { input, env } = {}) {
  return new Promise((ok, no) => {
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
    const out = [],
      err = [];
    p.stdout.on("data", (b) => out.push(b));
    p.stderr.on("data", (b) => err.push(b));
    p.on("error", (e) => no(new Problem(`${cmd} can't be started: ${e.message}`)));
    p.on("close", (code) => (code === 0 ? ok(Buffer.concat(out).toString()) : no(new Error(`${cmd} stopped with ${code}: ${Buffer.concat(err).toString().trim().slice(-1500)}`))));
    p.stdin.on("error", () => {});
    p.stdin.end(input ?? "");
  });
}

/** AES-256, with a tool that exists everywhere: whoever has the password can open the file, also without these scripts. */
const gpg = ["--batch", "--yes", "--quiet", "--pinentry-mode", "loopback", "--passphrase-fd", "0"];
export const lock = (from, to, password) => run("gpg", [...gpg, "--symmetric", "--cipher-algo", "AES256", "--s2k-digest-algo", "SHA512", "--s2k-count", "65011712", "--output", to, from], { input: password });
export const unlock = (from, to, password) =>
  run("gpg", [...gpg, "--decrypt", "--output", to, from], { input: password }).catch((e) => {
    throw /bad session key|bad key/i.test(e.message) ? new Problem("The password doesn't open this backup. It was locked with another BACKUP_PASSWORD.") : e;
  });

/**
 * The address of the database, with the mistakes that are easy to make explained.
 *
 * SUPABASE_DB_URL is the line that Supabase shows under "Connect", "Session pooler",
 * just as it stands there. It says [YOUR-DATABASE-PASSWORD], and that place is filled
 * from the secret SUPABASE_DB_PASSWORD, whatever signs are in it.
 */
export function database(name) {
  const line = need(name, 'Supabase, "Connect", "Direct", "Session pooler" shows it. Copy it as it is.'),
    secret = name.replace(/_URL$/, "_PASSWORD");
  if (!/^postgres(ql)?:\/\//.test(line)) throw new Problem(`${name} has to begin with postgresql://. Supabase, "Connect", "Direct", "Session pooler" shows the line.`);
  if (/@db\.[a-z0-9]+\.supabase\.co/.test(line)) throw new Problem(`${name} is the direct address, and GitHub can't reach that one. Take the address called "Session pooler".`);
  if (/pooler\.supabase\.com:6543/.test(line)) throw new Problem(`${name} is the address called "Transaction pooler". Take the one called "Session pooler", with 5432 in it.`);
  const parts = /^(postgres(?:ql)?:\/\/[^:@/]+):(\[YOUR-[A-Z-]+\]|)@(.+)$/.exec(line);
  if (!parts) return line;
  const password = need(secret, "It is the password of the database, from your password manager.");
  if (/^postgres(ql)?:\/\//.test(password)) throw new Problem(`${secret} holds a whole address. Only the password belongs there.`);
  return `${parts[1]}:${encodeURIComponent(password)}@${parts[3]}`;
}
/** One answer from the database, as text. */
export const ask = (db, sql) =>
  run("psql", [db, "-X", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", sql]).then(
    (s) => s.trim(),
    (e) => {
      throw /password authentication failed|wrong password|SASL/i.test(e.message) ? new Problem("The database says that the password is wrong. If you don't have it any more: Supabase, Settings, Database, Reset database password. Everything that connects with it needs the new one then.") : e;
    },
  );

const NAME = "Backups";
export class Shelf {
  constructor(repo, token, api = process.env.GITHUB_API_URL || "https://api.github.com") {
    Object.assign(this, { repo, token, api });
  }
  async call(method, url, body, headers = {}) {
    const at = url.startsWith("http") ? url : `${this.api}/repos/${this.repo}${url}`;
    for (let go = 1; ; go++) {
      const r = await fetch(at, { method, body, headers: { authorization: `Bearer ${this.token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...headers }, ...(body ? { duplex: "half" } : {}) }).catch((e) => ({ ok: false, status: 0, text: async () => String(e.cause ?? e) }));
      if (r.ok) return r;
      // GitHub has a bad minute now and then
      if (go < 4 && (r.status === 0 || r.status >= 500 || r.status === 429)) {
        await new Promise((ok) => setTimeout(ok, 3000 * go * go));
        continue;
      }
      throw new Error(`GitHub said ${r.status} to ${method} ${at.replace(/\?.*/, "")}: ${(await r.text()).slice(0, 300)}`);
    }
  }
  /** Finds the release, or makes it the first time. */
  async open() {
    for (let page = 1; page < 20 && !this.release; page++) {
      const l = await (await this.call("GET", `/releases?per_page=100&page=${page}`)).json();
      this.release = l.find((r) => r.draft && r.name === NAME);
      if (l.length < 100) break;
    }
    this.release ??= await (
      await this.call("POST", "/releases", JSON.stringify({ tag_name: "backups", name: NAME, draft: true, body: "Copies of the Supabase project, made every day and locked with BACKUP_PASSWORD. Leave this a draft, so only people who may change the repository see it." }))
    ).json();
    return this;
  }
  async list() {
    const all = [];
    for (let page = 1; page < 20; page++) {
      const l = await (await this.call("GET", `/releases/${this.release.id}/assets?per_page=100&page=${page}`)).json();
      all.push(...l);
      if (l.length < 100) break;
    }
    // an upload that broke off leaves an empty name behind
    for (const a of all.filter((a) => a.state !== "uploaded")) await this.drop(a);
    return all.filter((a) => a.state === "uploaded").sort((a, b) => (a.name < b.name ? 1 : -1));
  }
  async put(name, file) {
    for (const a of await this.list()) if (a.name === name) await this.drop(a);
    const blob = await openAsBlob(file),
      r = await this.call("POST", `${this.release.upload_url.replace(/\{.*\}$/, "")}?name=${encodeURIComponent(name)}`, blob, { "content-type": "application/octet-stream" }),
      a = await r.json();
    if (a.size !== blob.size) throw new Error(`${name} arrived with ${a.size} of ${blob.size} bytes`);
    return a;
  }
  async get(asset, to) {
    const r = await this.call("GET", asset.url, undefined, { accept: "application/octet-stream" });
    await pipeline(Readable.fromWeb(r.body), createWriteStream(to));
  }
  drop = (asset) => this.call("DELETE", asset.url);
}

/** Runs the whole thing. A Problem is shown as one sentence, everything else with its details. */
export async function main(work, room) {
  try {
    await work();
  } catch (e) {
    console.error(e instanceof Problem ? `\n::error::${e.message}` : e);
    process.exitCode = 1;
  } finally {
    // nothing readable stays on the machine that did this
    await rm(room, { recursive: true, force: true });
  }
}
