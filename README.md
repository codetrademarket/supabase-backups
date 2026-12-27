# Daily Backups for a Free Supabase Project

![A calendar with a lock on every day that has a backup](docs/picture.jpg)

The free plan of Supabase has no backups. These two GitHub workflows make them, for free
as well: every day a copy of all tables, the accounts and the files in your buckets. It is
locked with a password of yours before it leaves the machine, and lands in your own private
repository.

And they put one back, which is the part most people never try until they need it.

## Switch it on, about ten minutes

1. Press **Use this template** at the top of this page, then **Create a new repository**, and
   choose **Private**. Or copy `scripts` and `.github` into a private repository you have.
2. In the repository, **Settings, Secrets and variables, Actions**, make three **secrets**:

   | Name | Value |
   | --- | --- |
   | `SUPABASE_DB_PASSWORD` | the password of your database |
   | `SUPABASE_SECRET_KEY` | Supabase, Settings, API Keys, the secret key |
   | `BACKUP_PASSWORD` | a long random word. Keep it in your password manager too: without it nobody can open a backup, not even you |

3. On the tab **Variables** next to it, make three variables:

   | Name | Value |
   | --- | --- |
   | `SUPABASE_URL` | the address of the project |
   | `SUPABASE_DB_URL` | Supabase, **Connect**, **Session pooler**, the line as it stands there, without your password |
   | `BACKUPS` | `yes` |

4. **Actions, Backup, Run workflow.** After a minute or two there is a green tick, and under
   **Releases** a draft called "Backups" with two files in it.

Leave that release a draft. Then only people who may change the repository can see it.

## How it behaves

- Kept are the newest 14 days, and one a week before that, up to eight weeks.
- Every copy is opened again and compared before it counts.
- A file is fetched only once. A big database is copied less often than every day, so that a
  month of copies stays under 1 GB of traffic (`MONTH_MB` in `backup.mjs`).
- GitHub starts timers late and leaves some out. So there are four tries a day, and the later
  ones do nothing when today's copy is there.
- If something is wrong, GitHub writes you a mail.

With the variable `BUCKETS` you choose which buckets are copied (`avatars,docs`), or `none`.

## Putting one back

1. Make a new, empty Supabase project.
2. Add two secrets: `RESTORE_DB_PASSWORD` and `RESTORE_SECRET_KEY`, both of the new project.
3. **Actions, Restore, Run workflow**, with the address and the line from Connect.

It refuses a project that already has accounts, so it can't make anything worse.

## What is not in a backup

Your settings for log-ins and mails, Edge Functions, cron jobs and secrets in the Vault. Files
over 2 GB in all don't fit either. Rules for files and triggers on sign-up are in it.

## Tried with

A project with 32 tables, 182 functions, 45 rules and 65 files was copied, put into an empty
one and compared: the same. It also got wrong passwords, a day that doesn't exist and a
project that wasn't empty. Try the way back once with your own project before you rely on it.

MIT licence, see [LICENSE](LICENSE).

## Also on the market

[![Get it on codetrademarket](https://codetrademarket.com/badge.svg)](https://codetrademarket.com/listing/1883018c-63e1-4a42-a499-49719833075c)

The same thing as one download, and the place for a question that isn't a bug. Made by
[codetrademarket](https://codetrademarket.com), where people sell and [swap code](https://codetrademarket.com/swap).

An AI helped to make this. What was tried, and what wasn't, stands above.
