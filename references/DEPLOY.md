# Harness Contents Service — Deployment and Operations

How to run the service on one Linux host: install, configure, put a TLS reverse proxy in front, create the first project and token, wire up fail2ban, and back up the database. The example files referred to below are in [`deploy/`](../deploy/). Sections 2–4 run Node directly under systemd; to run in Docker instead, see [section 13](#13-docker). Korean translation: [DEPLOY_ko.md](DEPLOY_ko.md). Spec references (§) are to [SPEC.md](SPEC.md).

## 1. Overview

- One Node process serves the web UI (`/ui/`), the REST API (`/v1`) and MCP (`/mcp`), plus `/health`.
- It listens on `127.0.0.1:7878` by default and speaks plain HTTP. TLS is the reverse proxy's job (spec §3).
- All data is in one SQLite database (WAL mode): metadata and file bodies alike (spec §7). Back up that database; nothing else on disk holds state.
- The admin logs in with the password from `HCS_ADMIN_PASSWORD`. Project tokens are issued in the web UI (spec §5).
- Authentication failures are logged in a fixed one-line format, which fail2ban reads (spec §8-1).

Requirements:

| What | Version / note |
| --- | --- |
| Linux with systemd | The examples use systemd; any supervisor works |
| Node.js | **≥ 24.15** (runs the TypeScript sources directly and provides `node:sqlite`; no build step) |
| Reverse proxy | nginx or Caddy (examples included), with a certificate for the service's host name |
| fail2ban | Optional, recommended when the service is reachable from untrusted networks |
| `sqlite3` CLI | Optional (inspection; backups do not need it) |

Examples use the host name `hcs.example.com`, the system user `hcs`, the code in `/opt/hcs`, the database in `/var/lib/hcs`, logs in `/var/log/hcs` and backups in `/var/backups/hcs`.

## 2. Install

```sh
# A system user without a login shell
sudo useradd --system --home-dir /var/lib/hcs --shell /usr/sbin/nologin hcs
sudo install -d -o hcs -g hcs -m 0750 /var/lib/hcs /var/log/hcs /var/backups/hcs
sudo install -d -o root -g hcs -m 0750 /etc/hcs

# The code: a release tag (or a commit) of this repository
sudo git clone <repository URL> /opt/hcs
cd /opt/hcs
sudo git checkout <tag>
# Runtime dependencies only. There is no build step.
sudo npm ci --omit=dev
```

`node --version` must print 24.15 or later. If `node` is not `/usr/bin/node`, use its path (`command -v node`) in the systemd units below.

## 3. Configure

Copy [`deploy/hcs.env.example`](../deploy/hcs.env.example) to `/etc/hcs/hcs.env`, set a password, and protect the file:

```sh
sudo install -o root -g hcs -m 0640 deploy/hcs.env.example /etc/hcs/hcs.env
sudo editor /etc/hcs/hcs.env
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `HCS_BIND` | `127.0.0.1:7878` | Listen address `host:port` (`[::1]:7878` for IPv6). Keep it on loopback behind the proxy; a non-loopback address logs a warning at startup. |
| `HCS_DB_PATH` | `data/hcs.db` (relative to the working directory) | The SQLite database. Its directory is created if missing. `hcs.db-wal` and `hcs.db-shm` live next to it. |
| `HCS_ADMIN_PASSWORD` | unset | The admin password, **at least 8 characters**. Unset or shorter: the server runs, but admin login is disabled (warning in the log). Never stored. Restarting the server revokes all admin sessions, so a new password takes effect at once (spec §5-1). |
| `HCS_LOG_FILE` | unset | Also append log lines to this file (for fail2ban). The server refuses to start if it cannot write it. |
| `HCS_TRUSTED_PROXIES` | none | Comma-separated IPs or CIDR ranges of reverse proxies. Only requests from these addresses have their `X-Forwarded-For` honoured; otherwise the connecting address is logged (spec §8-1). |
| `HCS_ALLOWED_ORIGINS` | none | Comma-separated origins (`https://hcs.example.com`) allowed to call `/mcp` from a browser. Requests with any other `Origin` get `403`. Non-browser MCP clients send no `Origin` and are unaffected (spec §6-2). |
| `HCS_MAX_FILE_BYTES` | 1048576 | Largest file (spec §7-1). |
| `HCS_WARN_FILE_BYTES` | 262144 | Files above this save with a warning. |
| `HCS_MAX_ITEM_BYTES` | 5242880 | Largest item (all files). |
| `HCS_MAX_FILES_PER_ITEM` | 100 | Files per item. |
| `HCS_MAX_FRONTMATTER_BYTES` | 65536 | Largest frontmatter. |
| `HCS_MAX_TAGS_PER_ITEM` | 32 | `tags` per item. |
| `HCS_MAX_ALIASES` | 16 | Aliases per item, repository or project. |
| `HCS_MAX_REQUEST_BYTES` | 6291456 | Largest request body; larger requests get `413`. Keep it above `HCS_MAX_ITEM_BYTES` (JSON adds some overhead). |

A malformed value (a bad port, a bad CIDR, a non-numeric limit) stops the server at startup with a one-line error.

For a quick local trial without systemd:

```sh
HCS_ADMIN_PASSWORD='a-long-local-password' npm start
# → http://127.0.0.1:7878/ui/
```

## 4. Run with systemd

```sh
sudo cp deploy/hcs.service /etc/systemd/system/hcs.service
sudo systemctl daemon-reload
sudo systemctl enable --now hcs
systemctl status hcs
journalctl -u hcs -n 20
```

The first log lines show the effective configuration (the password only as `set`/`unset`) and the listen address:

```
2026-12-22T12:00:00.000Z hcs info config bind=127.0.0.1:7878 db=/var/lib/hcs/hcs.db log_file=/var/log/hcs/hcs.log admin_password=set trusted_proxies=127.0.0.1,::1 allowed_origins=- limits=file:1048576,item:5242880,files:100,request:6291456
2026-12-22T12:00:00.010Z hcs info 0.1.0 listening on 127.0.0.1:7878 (db: /var/lib/hcs/hcs.db)
```

Check it locally: `curl -s http://127.0.0.1:7878/health` → `{"status":"ok","version":"0.1.0"}`.

The unit runs as `hcs` with a read-only system (`ProtectSystem=strict`) except `/var/lib/hcs` and `/var/log/hcs`. If you change `HCS_DB_PATH` or `HCS_LOG_FILE`, change `ReadWritePaths=` to match.

## 5. Reverse proxy (TLS)

Use one of the examples:

- **nginx:** [`deploy/nginx.conf`](../deploy/nginx.conf) → `/etc/nginx/sites-available/hcs` (link it into `sites-enabled`), then `sudo nginx -t && sudo systemctl reload nginx`. Get a certificate first, e.g. with certbot.
- **Caddy:** [`deploy/Caddyfile`](../deploy/Caddyfile) → `/etc/caddy/Caddyfile`, then `sudo systemctl reload caddy`. Caddy obtains the certificate itself.

What matters in either:

- **Client address.** The proxy passes the client address in `X-Forwarded-For`, and `HCS_TRUSTED_PROXIES` lists the proxy's address (`127.0.0.1,::1` when it runs on the same host). Without that setting every client is logged as the proxy and fail2ban would ban the proxy itself. A client cannot forge its address: `X-Forwarded-For` is ignored from untrusted peers and read right to left, skipping trusted proxies.
- **Body size.** Allow bodies larger than `HCS_MAX_REQUEST_BYTES` (the examples allow 8 MB) so oversized requests get the service's own `413` with an explanation.
- **MCP streaming.** `/mcp` may answer with a server-sent event stream: disable buffering for it (both examples do).
- **Browser MCP clients.** If a browser-based client calls `/mcp`, add its origin to `HCS_ALLOWED_ORIGINS`.

After reloading: `curl -s https://hcs.example.com/health`.

## 6. First login, project and token

1. Open `https://hcs.example.com/` (it redirects to `/ui/`) and log in under **Admin** with `HCS_ADMIN_PASSWORD`. The session lasts 12 hours and is kept only in that browser tab. The UI language follows the browser and can be switched in the header; the menu names below are the English ones.
2. **Projects → New project**: a description (e.g. the target Git repository) and aliases. The project's private default repository is created and granted `write` automatically (spec §4-3).
3. On the project page, **Issue a project token**: access `read` or `write`, a label, an optional expiry date (fixed forever once issued; spec §5-2). **Copy the value now: it is shown once** and only its hash is stored.
4. Check the token from a shell (`$PID` is the project id shown on its page):

   ```sh
   TOKEN='hcs_…'
   curl -s -H "Authorization: Bearer $TOKEN" "https://hcs.example.com/v1/projects/$PID/items"
   # → {"items":[]}
   ```

5. Hand the token to the project's agent setup (e.g. `agent-harness-tui`) or MCP client: `POST https://hcs.example.com/mcp` with `Authorization: Bearer <token>`.

Other admin tasks are in the same UI: more repositories (`private`/`public`), grants between projects and repositories, revoking tokens (on a leak: revoke at once, then issue a new one), and restoring deleted items.

## 7. fail2ban

Every authentication failure is one log line (spec §8-1):

```
2026-11-24T07:30:00.123Z hcs auth_failed ip=203.0.113.5 kind=admin_login path=/ui/api/admin/login
```

`kind=admin_login` is a wrong admin password (answered after a 1-second delay); `kind=bearer` is an unknown, expired or revoked token (or an admin token sent to REST/MCP). Lines never contain passwords, token values or bodies.

Install the filter and jail:

```sh
sudo cp deploy/fail2ban/filter.d/hcs.conf /etc/fail2ban/filter.d/hcs.conf
sudo cp deploy/fail2ban/jail.d/hcs.conf /etc/fail2ban/jail.d/hcs.conf
# Check the filter against the real log; "Lines: N lines, M matched" counts the failures so far.
sudo fail2ban-regex /var/log/hcs/hcs.log /etc/fail2ban/filter.d/hcs.conf
sudo systemctl reload fail2ban
sudo fail2ban-client status hcs
```

The jail bans an address on the HTTP and HTTPS ports for one hour after 5 failures within 10 minutes. fail2ban can read the systemd journal instead of the file (`backend = systemd`, `journalmatch = _SYSTEMD_UNIT=hcs.service` in place of `logpath`); the file is what the examples and the check above use.

**Test a ban** from a second machine (not the one you administer from):

```sh
for i in 1 2 3 4 5 6; do
  curl -s -o /dev/null -w '%{http_code}\n' -X POST https://hcs.example.com/ui/api/admin/login \
    -H 'content-type: application/json' -d '{"password":"wrong-password"}'
done
# 404 five times; after that the connection is refused or times out.
sudo fail2ban-client status hcs          # "Banned IP list" shows the test machine
sudo fail2ban-client set hcs unbanip <IP>
```

If the banned address is `127.0.0.1` or the proxy's address, `HCS_TRUSTED_PROXIES` is missing or wrong (section 5).

## 8. Logs

- Lines go to standard output (the journal: `journalctl -u hcs`) and, with `HCS_LOG_FILE`, to that file.
- Format: `<ISO8601 UTC> hcs <info|warn|auth_failed> …`. The `auth_failed` format is fixed (spec §8-1).
- The file is opened for every line, so rotation needs no restart: install [`deploy/logrotate`](../deploy/logrotate) as `/etc/logrotate.d/hcs`.

## 9. Backup and restore

The database is the whole state (spec §7). **Never copy the live `hcs.db` with `cp`:** recent writes may still be in `hcs.db-wal`, and a copy taken mid-write is inconsistent.

**Online backup** (safe while the server runs; uses SQLite's backup API, then checks the copy with `PRAGMA integrity_check`):

```sh
cd /opt/hcs
sudo -u hcs HCS_DB_PATH=/var/lib/hcs/hcs.db node src/backup.ts /var/backups/hcs/hcs-$(date +%Y%m%d).db
# → backed up /var/lib/hcs/hcs.db to /var/backups/hcs/hcs-20261222.db: 412 pages, schema 2, 37 items, integrity ok
```

`npm run backup -- <file>` does the same from `/opt/hcs` with the environment's `HCS_DB_PATH`. The command refuses to overwrite an existing file unless given `--force`. The result is one self-contained file.

**Daily backups** with the included timer (keeps 30 days):

```sh
sudo cp deploy/hcs-backup.service deploy/hcs-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now hcs-backup.timer
sudo systemctl start hcs-backup.service   # one now, to check
ls -l /var/backups/hcs
```

Copy backups off the host as well (they contain every stored body; treat them as confidential). Token values are not in the database, only hashes; the admin password never is.

Alternative with the `sqlite3` CLI: `sqlite3 /var/lib/hcs/hcs.db ".backup '/var/backups/hcs/hcs.db'"`.

**Restore:**

```sh
sudo systemctl stop hcs
# Set the current files aside (hcs.db, hcs.db-wal, hcs.db-shm); the glob runs as hcs, who can read the directory.
# A new directory each time, so that an earlier restore's files are never overwritten. Delete them when no longer needed.
sudo -u hcs sh -c 'd=/var/lib/hcs/replaced-$(date +%Y%m%d-%H%M%S) && mkdir "$d" && mv /var/lib/hcs/hcs.db* "$d"/'
sudo install -o hcs -g hcs -m 0640 /var/backups/hcs/hcs-20261222.db /var/lib/hcs/hcs.db
sudo systemctl start hcs
```

Everything after the backup is lost, including tokens issued since; tokens revoked since become valid again, so revoke them again. Admin sessions end at the restart.

## 10. Upgrade

```sh
cd /opt/hcs
sudo -u hcs HCS_DB_PATH=/var/lib/hcs/hcs.db node src/backup.ts /var/backups/hcs/pre-upgrade-$(date +%Y%m%d).db
sudo git fetch --tags && sudo git checkout <new tag>
sudo npm ci --omit=dev
sudo systemctl restart hcs
journalctl -u hcs -n 5
```

Schema migrations run automatically at startup and only move forward. An older server refuses a database migrated by a newer one ("database schema version N is newer than this server"); to go back, restore the pre-upgrade backup.

## 11. Security checklist

- `HCS_ADMIN_PASSWORD` is long and random. `/etc/hcs/hcs.env` is `0640 root:hcs`.
- The service listens on loopback; only the TLS proxy is exposed.
- `HCS_TRUSTED_PROXIES` names the proxy and nothing else.
- fail2ban is active and `fail2ban-client status hcs` shows the jail.
- Project tokens get the least access (`read` unless the project must write) and, where possible, an expiry date. A leaked token is revoked at once in **Tokens**.
- Repositories are `private` unless their content may be read by anyone without a token.
- Backups are taken, copied off the host and test-restored now and then.
- The server never executes stored scripts (spec §8); review happens on the side that runs them.

## 12. Troubleshooting

| Symptom | Cause |
| --- | --- |
| Admin login always fails | `HCS_ADMIN_PASSWORD` unset or shorter than 8 characters: see the warning at startup. Failed logins are deliberately slow (1 s). |
| `hcs: cannot write HCS_LOG_FILE …` at startup | The directory is missing or not writable by `hcs` (also check `ReadWritePaths=`). |
| Every `auth_failed` line shows the proxy's address | `HCS_TRUSTED_PROXIES` is missing the proxy's address. |
| A token that worked now gets `404` (REST, web UI) or `401` (MCP) | Expired or revoked; issue a new one. |
| `413` on save | The item exceeds the size limits (spec §7-1), or the proxy's body limit is lower than `HCS_MAX_REQUEST_BYTES`. |
| A browser MCP client gets `403` | Its origin is not in `HCS_ALLOWED_ORIGINS`. |
| `database schema version N is newer than this server` | The code is older than the database; upgrade the code or restore a matching backup. |

## 13. Docker

An alternative to sections 2–4: the same service in a container, built from this repository ([`Dockerfile`](../Dockerfile), [`deploy/docker/compose.yaml`](../deploy/docker/compose.yaml)). Node is not needed on the host; Docker Engine 25 or later with Compose 2.30 or later is. The settings file, the directories, the reverse proxy, fail2ban and logrotate are the same as in the systemd setup, and the two can be swapped — but **never run both on one database at the same time**.

**Local trial** (data in a named volume):

```sh
docker build -t harness-contents .
docker run --rm -p 127.0.0.1:7878:7878 -e HCS_ADMIN_PASSWORD='a-long-local-password' \
  -v hcs-data:/var/lib/hcs harness-contents
# → http://127.0.0.1:7878/ui/
```

**Install.** Create the user, the directories and `/opt/hcs` as in section 2 (without `npm ci`) and `/etc/hcs/hcs.env` as in section 3. Then:

```sh
cd /opt/hcs
# The container runs as the owner of the directories.
printf 'HCS_UID=%s\nHCS_GID=%s\n' "$(id -u hcs)" "$(id -g hcs)" | sudo tee deploy/docker/.env
sudo docker compose -f deploy/docker/compose.yaml up -d --build --wait
curl -s http://127.0.0.1:7878/health
```

- **Settings.** Values in `hcs.env` are taken literally: do not quote them. `HCS_BIND`, `HCS_DB_PATH`, `HCS_LOG_FILE` and `HCS_TRUSTED_PROXIES` are set by the Compose file, which wins over `hcs.env`. After a change run `up -d --force-recreate`; `restart` does not reread the file. `deploy/docker/.env` may also set `HCS_PORT` (the host port), `HCS_ENV_FILE`, `HCS_DATA_DIR`, `HCS_LOG_DIR` and `HCS_BACKUP_DIR`.
- **Exposure.** The port is published on the host's `127.0.0.1` only. Keep it so: ports published by Docker bypass host firewalls such as ufw. The startup warning that `0.0.0.0` is not loopback is expected; it is the address inside the container.
- **Client address.** A proxy on the host reaches the container from the network's gateway, `172.30.78.1`, which the Compose file fixes and trusts. If that subnet collides with one of yours, change the subnet, the gateway and `HCS_TRUSTED_PROXIES` together. fail2ban keeps working unchanged as long as the proxy runs on the host.
- **Data.** Everything is in the mounted directories; the container itself is read-only and disposable. Keep the database directory on a local disk (SQLite's WAL does not work on network file systems).
- **Logs.** `sudo docker compose -f deploy/docker/compose.yaml logs` (three files of 10 MB at most), and `/var/log/hcs/hcs.log` as before.

**Backup:**

```sh
sudo docker compose -f deploy/docker/compose.yaml exec -T hcs \
  node src/backup.ts /var/backups/hcs/hcs-$(date +%Y%m%d).db
```

For daily backups install the timer of section 9 with the Docker variant of its service: `sudo cp deploy/docker/hcs-backup.service deploy/hcs-backup.timer /etc/systemd/system/`. To restore, follow section 9 with `docker compose … stop` and `up -d` in place of `systemctl stop` and `start`.

**Upgrade** (also run it now and then without a new tag, for security updates of the base image):

```sh
cd /opt/hcs
sudo docker compose -f deploy/docker/compose.yaml exec -T hcs \
  node src/backup.ts /var/backups/hcs/pre-upgrade-$(date +%Y%m%d).db
sudo git fetch --tags && sudo git checkout <new tag>
sudo docker compose -f deploy/docker/compose.yaml build --pull
sudo docker compose -f deploy/docker/compose.yaml up -d --wait
```

**Go back to the previous version** after an upgrade. The older server refuses a database migrated by a newer one (section 10), so the pre-upgrade backup is restored with it; everything saved since the upgrade is lost, as with any restore (section 9):

```sh
cd /opt/hcs
sudo docker compose -f deploy/docker/compose.yaml stop
# Set the current files aside, as in section 9.
sudo -u hcs sh -c 'd=/var/lib/hcs/replaced-$(date +%Y%m%d-%H%M%S) && mkdir "$d" && mv /var/lib/hcs/hcs.db* "$d"/'
sudo install -o hcs -g hcs -m 0640 /var/backups/hcs/pre-upgrade-<date>.db /var/lib/hcs/hcs.db
sudo git checkout <previous tag>
sudo docker compose -f deploy/docker/compose.yaml build
sudo docker compose -f deploy/docker/compose.yaml up -d --wait
```

**Use a published image** instead of building: add `HCS_IMAGE=ghcr.io/zerotymer/harness-contents:<version>` to `deploy/docker/.env`. Install, upgrade and going back then use these two commands in place of `build` and `up` (set `<version>` and check out the matching tag each time: the Compose file comes from there):

```sh
sudo docker compose -f deploy/docker/compose.yaml pull
sudo docker compose -f deploy/docker/compose.yaml up -d --no-build --wait
```

**Publish a release** (maintainers): `npm version <version> --no-git-tag-version`, merge that change into `main`, then tag the merged commit: `git tag v<version> && git push origin v<version>`. GitHub Actions runs the checks, pushes the image (`<version>`, `<major>.<minor>` and `latest`; a prerelease such as `1.0.0-rc.1` only its own tag) and creates the GitHub release. It stops if the tag and `package.json` differ. After the first release, check under the repository's **Packages** that the package is public if servers should pull it without logging in. Images are for linux/amd64.

**Switch from systemd:** `sudo systemctl disable --now hcs`, then the install steps from `deploy/docker/.env` on. Switching back: `docker compose … down`, then `sudo systemctl enable --now hcs`.
