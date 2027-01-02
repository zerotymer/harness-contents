# 하네스 콘텐츠 서비스 — 배포와 운영

> 이 문서는 `DEPLOY.md`의 한국어 번역본이다. 내용이 다르면 `DEPLOY.md`가 기준이며, 두 문서는 함께 맞춘다.

리눅스 호스트 한 대에서 서비스를 운영하는 방법: 설치, 설정, TLS 리버스 프록시, 첫 프로젝트와 토큰 만들기, fail2ban 연동, 데이터베이스 백업. 아래에서 말하는 예시 파일은 [`deploy/`](../deploy/)에 있다. 2~4절은 systemd로 Node를 직접 실행하는 방법이고, Docker로 실행하려면 [13절](#13-docker)을 본다. 명세 참조(§)는 [SPEC_ko.md](SPEC_ko.md)를 가리킨다.

## 1. 개요

- Node 프로세스 하나가 웹 UI(`/ui/`), REST API(`/v1`), MCP(`/mcp`)와 `/health`를 제공한다.
- 기본으로 `127.0.0.1:7878`에서 평문 HTTP로 듣는다. TLS는 리버스 프록시가 맡는다(명세 §3).
- 모든 데이터는 SQLite 데이터베이스 하나(WAL 모드)에 있다. 메타데이터도 파일 본문도 마찬가지다(명세 §7). 이 데이터베이스만 백업하면 된다. 디스크의 다른 곳에는 상태가 없다.
- admin은 `HCS_ADMIN_PASSWORD`의 비밀번호로 로그인한다. 프로젝트 토큰은 웹 UI에서 발급한다(명세 §5).
- 인증 실패는 고정 형식의 한 줄로 로그에 남고, fail2ban이 이를 읽는다(명세 §8-1).

필요한 것:

| 항목 | 버전 / 참고 |
| --- | --- |
| systemd가 있는 리눅스 | 예시는 systemd 기준이다. 다른 프로세스 관리자도 된다 |
| Node.js | **24.15 이상** (TypeScript 소스를 바로 실행하고 `node:sqlite`를 제공한다. 빌드 단계 없음) |
| 리버스 프록시 | nginx 또는 Caddy(예시 포함). 서비스 호스트 이름의 인증서가 필요하다 |
| fail2ban | 선택. 신뢰할 수 없는 네트워크에서 접근할 수 있다면 권장 |
| `sqlite3` CLI | 선택(조회용. 백업에는 필요 없다) |

예시는 호스트 이름 `hcs.example.com`, 시스템 사용자 `hcs`, 코드 `/opt/hcs`, 데이터베이스 `/var/lib/hcs`, 로그 `/var/log/hcs`, 백업 `/var/backups/hcs`를 쓴다.

## 2. 설치

```sh
# 로그인 셸이 없는 시스템 사용자
sudo useradd --system --home-dir /var/lib/hcs --shell /usr/sbin/nologin hcs
sudo install -d -o hcs -g hcs -m 0750 /var/lib/hcs /var/log/hcs /var/backups/hcs
sudo install -d -o root -g hcs -m 0750 /etc/hcs

# 코드: 이 저장소의 릴리스 태그(또는 커밋)
sudo git clone <repository URL> /opt/hcs
cd /opt/hcs
sudo git checkout <tag>
# 실행에 필요한 의존 패키지만. 빌드 단계는 없다.
sudo npm ci --omit=dev
```

`node --version`이 24.15 이상이어야 한다. `node`가 `/usr/bin/node`가 아니면 아래 systemd 유닛에 그 경로(`command -v node`)를 쓴다.

## 3. 설정

[`deploy/hcs.env.example`](../deploy/hcs.env.example)을 `/etc/hcs/hcs.env`로 복사하고, 비밀번호를 정하고, 파일을 보호한다.

```sh
sudo install -o root -g hcs -m 0640 deploy/hcs.env.example /etc/hcs/hcs.env
sudo editor /etc/hcs/hcs.env
```

| 변수 | 기본값 | 의미 |
| --- | --- | --- |
| `HCS_BIND` | `127.0.0.1:7878` | 들을 주소 `host:port`(IPv6는 `[::1]:7878`). 프록시 뒤에서는 루프백으로 둔다. 루프백이 아니면 시작할 때 경고를 남긴다. |
| `HCS_DB_PATH` | `data/hcs.db`(작업 디렉터리 기준) | SQLite 데이터베이스. 디렉터리가 없으면 만든다. `hcs.db-wal`과 `hcs.db-shm`이 옆에 생긴다. |
| `HCS_ADMIN_PASSWORD` | 없음 | admin 비밀번호, **8자 이상**. 없거나 짧으면 서버는 뜨지만 admin 로그인은 꺼진다(로그에 경고). 저장하지 않는다. 서버를 재시작하면 admin 세션이 모두 폐기되므로 새 비밀번호가 바로 적용된다(명세 §5-1). |
| `HCS_LOG_FILE` | 없음 | 로그 줄을 이 파일에도 덧붙인다(fail2ban용). 쓸 수 없으면 서버가 시작하지 않는다. |
| `HCS_TRUSTED_PROXIES` | 없음 | 리버스 프록시의 IP 또는 CIDR 범위, 쉼표로 구분. 이 주소에서 온 요청만 `X-Forwarded-For`를 따른다. 그 밖에는 접속한 주소를 기록한다(명세 §8-1). |
| `HCS_ALLOWED_ORIGINS` | 없음 | 브라우저에서 `/mcp`를 부를 수 있는 출처(`https://hcs.example.com`), 쉼표로 구분. 다른 `Origin`을 보낸 요청은 `403`. 브라우저가 아닌 MCP 클라이언트는 `Origin`을 보내지 않으므로 영향이 없다(명세 §6-2). |
| `HCS_MAX_FILE_BYTES` | 1048576 | 파일 하나의 최대 크기(명세 §7-1). |
| `HCS_WARN_FILE_BYTES` | 262144 | 이보다 큰 파일은 경고와 함께 저장한다. |
| `HCS_MAX_ITEM_BYTES` | 5242880 | 항목 하나(파일 전체)의 최대 크기. |
| `HCS_MAX_FILES_PER_ITEM` | 100 | 항목당 파일 수. |
| `HCS_MAX_FRONTMATTER_BYTES` | 65536 | frontmatter 최대 크기. |
| `HCS_MAX_TAGS_PER_ITEM` | 32 | 항목당 `tags` 수. |
| `HCS_MAX_ALIASES` | 16 | 항목·저장소·프로젝트당 별칭 수. |
| `HCS_MAX_REQUEST_BYTES` | 6291456 | 요청 본문 최대 크기. 넘으면 `413`. `HCS_MAX_ITEM_BYTES`보다 크게 둔다(JSON으로 감싸면 조금 커진다). |

값이 잘못되면(잘못된 포트, 잘못된 CIDR, 숫자가 아닌 제한값) 서버는 시작할 때 한 줄 오류를 내고 멈춘다.

systemd 없이 로컬에서 바로 써 보려면:

```sh
HCS_ADMIN_PASSWORD='a-long-local-password' npm start
# → http://127.0.0.1:7878/ui/
```

## 4. systemd로 실행

```sh
sudo cp deploy/hcs.service /etc/systemd/system/hcs.service
sudo systemctl daemon-reload
sudo systemctl enable --now hcs
systemctl status hcs
journalctl -u hcs -n 20
```

첫 로그 줄에 실제 적용된 설정(비밀번호는 `set`/`unset`으로만)과 들을 주소가 나온다.

```
2026-12-22T12:00:00.000Z hcs info config bind=127.0.0.1:7878 db=/var/lib/hcs/hcs.db log_file=/var/log/hcs/hcs.log admin_password=set trusted_proxies=127.0.0.1,::1 allowed_origins=- limits=file:1048576,item:5242880,files:100,request:6291456
2026-12-22T12:00:00.010Z hcs info 0.1.0 listening on 127.0.0.1:7878 (db: /var/lib/hcs/hcs.db)
```

로컬에서 확인: `curl -s http://127.0.0.1:7878/health` → `{"status":"ok","version":"0.1.0"}`.

유닛은 `hcs` 사용자로, `/var/lib/hcs`와 `/var/log/hcs`를 뺀 시스템 전체를 읽기 전용(`ProtectSystem=strict`)으로 두고 실행한다. `HCS_DB_PATH`나 `HCS_LOG_FILE`을 바꾸면 `ReadWritePaths=`도 맞춘다.

## 5. 리버스 프록시(TLS)

예시 하나를 쓴다.

- **nginx:** [`deploy/nginx.conf`](../deploy/nginx.conf) → `/etc/nginx/sites-available/hcs`(`sites-enabled`에 링크), 그다음 `sudo nginx -t && sudo systemctl reload nginx`. 인증서를 먼저 받는다(예: certbot).
- **Caddy:** [`deploy/Caddyfile`](../deploy/Caddyfile) → `/etc/caddy/Caddyfile`, 그다음 `sudo systemctl reload caddy`. 인증서는 Caddy가 직접 받는다.

어느 쪽이든 중요한 점:

- **클라이언트 주소.** 프록시는 클라이언트 주소를 `X-Forwarded-For`로 넘기고, `HCS_TRUSTED_PROXIES`에는 프록시의 주소를 넣는다(같은 호스트라면 `127.0.0.1,::1`). 이 설정이 없으면 모든 클라이언트가 프록시 주소로 기록되어 fail2ban이 프록시 자신을 차단한다. 클라이언트는 주소를 위조할 수 없다. 신뢰하지 않는 상대가 보낸 `X-Forwarded-For`는 무시하고, 오른쪽부터 읽으며 신뢰하는 프록시는 건너뛴다.
- **본문 크기.** `HCS_MAX_REQUEST_BYTES`보다 큰 본문을 허용해서(예시는 8 MB) 너무 큰 요청에는 서비스가 직접 설명과 함께 `413`을 주게 한다.
- **MCP 스트리밍.** `/mcp`는 server-sent event 스트림으로 답할 수 있으므로 버퍼링을 끈다(두 예시 모두 그렇게 한다).
- **브라우저 MCP 클라이언트.** 브라우저 기반 클라이언트가 `/mcp`를 부른다면 그 출처를 `HCS_ALLOWED_ORIGINS`에 넣는다.

다시 읽어 들인 뒤: `curl -s https://hcs.example.com/health`.

## 6. 첫 로그인, 프로젝트, 토큰

1. `https://hcs.example.com/`을 연다(`/ui/`로 넘어간다). **관리자**에 `HCS_ADMIN_PASSWORD`로 로그인한다. 세션은 12시간이며 그 브라우저 탭에만 보관된다. 화면 언어는 브라우저 언어를 따르며 헤더에서 바꿀 수 있다. 아래 메뉴 이름은 한국어 화면 기준이다.
2. **프로젝트 → 새 프로젝트**: 설명(예: 대상 Git 저장소)과 별칭. 프로젝트 전용 비공개 기본 저장소가 만들어지고 `write`로 연결된다(명세 §4-3).
3. 프로젝트 화면에서 **프로젝트 토큰 발급**: 권한 `read` 또는 `write`, 이름, 선택적인 만료일(발급 후에는 바꿀 수 없다, 명세 §5-2). **값은 지금 복사한다. 한 번만 보이며** 서버에는 해시만 남는다.
4. 셸에서 토큰을 확인한다(`$PID`는 프로젝트 화면에 나오는 프로젝트 id).

   ```sh
   TOKEN='hcs_…'
   curl -s -H "Authorization: Bearer $TOKEN" "https://hcs.example.com/v1/projects/$PID/items"
   # → {"items":[]}
   ```

5. 토큰을 프로젝트의 에이전트 설정(예: `agent-harness-tui`)이나 MCP 클라이언트에 넘긴다. `POST https://hcs.example.com/mcp`, `Authorization: Bearer <token>`.

그 밖의 admin 작업도 같은 UI에서 한다. 저장소 추가(`private`/`public`), 프로젝트와 저장소 사이의 연결, 토큰 폐기(유출 시: 즉시 폐기하고 새로 발급), 삭제된 항목 복구.

## 7. fail2ban

인증 실패는 모두 한 줄로 남는다(명세 §8-1).

```
2026-11-24T07:30:00.123Z hcs auth_failed ip=203.0.113.5 kind=admin_login path=/ui/api/admin/login
```

`kind=admin_login`은 틀린 admin 비밀번호(1초 지연 후 응답), `kind=bearer`는 알 수 없거나 만료되거나 폐기된 토큰(또는 REST·MCP로 보낸 admin 토큰)이다. 비밀번호, 토큰 값, 본문은 절대 들어가지 않는다.

필터와 jail을 설치한다.

```sh
sudo cp deploy/fail2ban/filter.d/hcs.conf /etc/fail2ban/filter.d/hcs.conf
sudo cp deploy/fail2ban/jail.d/hcs.conf /etc/fail2ban/jail.d/hcs.conf
# 실제 로그로 필터를 확인한다. "Lines: N lines, M matched"가 지금까지의 실패 수다.
sudo fail2ban-regex /var/log/hcs/hcs.log /etc/fail2ban/filter.d/hcs.conf
sudo systemctl reload fail2ban
sudo fail2ban-client status hcs
```

jail은 10분 안에 5번 실패한 주소를 1시간 동안 HTTP·HTTPS 포트에서 차단한다. fail2ban은 파일 대신 systemd 저널을 읽을 수도 있다(`logpath` 대신 `backend = systemd`, `journalmatch = _SYSTEMD_UNIT=hcs.service`). 예시와 위의 확인 방법은 파일 기준이다.

**차단 시험**은 관리에 쓰는 기계가 아닌 다른 기계에서 한다.

```sh
for i in 1 2 3 4 5 6; do
  curl -s -o /dev/null -w '%{http_code}\n' -X POST https://hcs.example.com/ui/api/admin/login \
    -H 'content-type: application/json' -d '{"password":"wrong-password"}'
done
# 404가 다섯 번 나오고, 그 뒤에는 연결이 거부되거나 시간이 초과된다.
sudo fail2ban-client status hcs          # "Banned IP list"에 시험한 기계가 보인다
sudo fail2ban-client set hcs unbanip <IP>
```

차단된 주소가 `127.0.0.1`이나 프록시 주소라면 `HCS_TRUSTED_PROXIES`가 없거나 틀린 것이다(5절).

## 8. 로그

- 로그는 표준 출력(저널: `journalctl -u hcs`)으로, `HCS_LOG_FILE`이 있으면 그 파일로도 나간다.
- 형식: `<ISO8601 UTC> hcs <info|warn|auth_failed> …`. `auth_failed` 형식은 고정이다(명세 §8-1).
- 파일은 줄마다 새로 열기 때문에 로테이션에 재시작이 필요 없다. [`deploy/logrotate`](../deploy/logrotate)를 `/etc/logrotate.d/hcs`로 설치한다.

## 9. 백업과 복원

데이터베이스가 상태의 전부다(명세 §7). **실행 중인 `hcs.db`를 `cp`로 복사하지 않는다.** 최근 쓰기가 아직 `hcs.db-wal`에 있을 수 있고, 쓰는 도중에 뜬 복사본은 일관성이 없다.

**온라인 백업**(서버가 실행 중이어도 안전하다. SQLite 백업 API를 쓰고, 복사본을 `PRAGMA integrity_check`로 검사한다):

```sh
cd /opt/hcs
sudo -u hcs HCS_DB_PATH=/var/lib/hcs/hcs.db node src/backup.ts /var/backups/hcs/hcs-$(date +%Y%m%d).db
# → backed up /var/lib/hcs/hcs.db to /var/backups/hcs/hcs-20261222.db: 412 pages, schema 2, 37 items, integrity ok
```

`/opt/hcs`에서 `npm run backup -- <파일>`도 환경의 `HCS_DB_PATH`로 같은 일을 한다. 이미 있는 파일은 `--force` 없이는 덮어쓰지 않는다. 결과는 파일 하나로 완결된다.

포함된 타이머로 **매일 백업**(30일 보관):

```sh
sudo cp deploy/hcs-backup.service deploy/hcs-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now hcs-backup.timer
sudo systemctl start hcs-backup.service   # 지금 한 번, 확인용
ls -l /var/backups/hcs
```

백업은 호스트 밖에도 복사해 둔다(저장된 본문이 모두 들어 있으니 기밀로 다룬다). 데이터베이스에는 토큰 값이 아니라 해시만 있고, admin 비밀번호는 아예 없다.

`sqlite3` CLI를 쓰는 방법도 있다: `sqlite3 /var/lib/hcs/hcs.db ".backup '/var/backups/hcs/hcs.db'"`.

**복원:**

```sh
sudo systemctl stop hcs
# 지금 파일(hcs.db, hcs.db-wal, hcs.db-shm)을 옆으로 옮긴다. 디렉터리를 읽을 수 있는 hcs가 glob을 펼친다.
# 앞선 복원 때 옮겨 둔 파일을 덮어쓰지 않도록 매번 새 디렉터리를 쓴다. 필요 없어지면 지운다.
sudo -u hcs sh -c 'd=/var/lib/hcs/replaced-$(date +%Y%m%d-%H%M%S) && mkdir "$d" && mv /var/lib/hcs/hcs.db* "$d"/'
sudo install -o hcs -g hcs -m 0640 /var/backups/hcs/hcs-20261222.db /var/lib/hcs/hcs.db
sudo systemctl start hcs
```

백업 이후의 변경은 모두 사라진다. 그 사이에 발급한 토큰도 사라지고, 그 사이에 폐기한 토큰은 다시 유효해지므로 다시 폐기한다. admin 세션은 재시작으로 끝난다.

## 10. 업그레이드

```sh
cd /opt/hcs
sudo -u hcs HCS_DB_PATH=/var/lib/hcs/hcs.db node src/backup.ts /var/backups/hcs/pre-upgrade-$(date +%Y%m%d).db
sudo git fetch --tags && sudo git checkout <new tag>
sudo npm ci --omit=dev
sudo systemctl restart hcs
journalctl -u hcs -n 5
```

스키마 마이그레이션은 시작할 때 자동으로 실행되며 앞으로만 간다. 더 새 서버가 마이그레이션한 데이터베이스는 옛 서버가 거부한다("database schema version N is newer than this server"). 되돌리려면 업그레이드 전 백업을 복원한다.

## 11. 보안 점검 목록

- `HCS_ADMIN_PASSWORD`는 길고 무작위다. `/etc/hcs/hcs.env`는 `0640 root:hcs`다.
- 서비스는 루프백에서 듣고, 밖으로는 TLS 프록시만 열려 있다.
- `HCS_TRUSTED_PROXIES`에는 프록시만 들어 있다.
- fail2ban이 동작하고 `fail2ban-client status hcs`에 jail이 보인다.
- 프로젝트 토큰은 최소 권한(프로젝트가 써야 하지 않으면 `read`)으로, 가능하면 만료일을 두고 발급한다. 유출된 토큰은 **토큰**에서 즉시 폐기한다.
- 저장소는 토큰 없이 누구나 읽어도 되는 내용이 아니면 `private`이다.
- 백업을 뜨고, 호스트 밖에 복사하고, 가끔 복원을 시험한다.
- 서버는 저장된 스크립트를 실행하지 않는다(명세 §8). 검토는 스크립트를 실행하는 쪽이 한다.

## 12. 문제 해결

| 증상 | 원인 |
| --- | --- |
| admin 로그인이 늘 실패한다 | `HCS_ADMIN_PASSWORD`가 없거나 8자보다 짧다. 시작할 때의 경고를 본다. 실패한 로그인은 일부러 느리다(1초). |
| 시작할 때 `hcs: cannot write HCS_LOG_FILE …` | 디렉터리가 없거나 `hcs`가 쓸 수 없다(`ReadWritePaths=`도 확인). |
| `auth_failed` 줄이 모두 프록시 주소다 | `HCS_TRUSTED_PROXIES`에 프록시 주소가 없다. |
| 되던 토큰이 `404`(REST, 웹 UI) 또는 `401`(MCP)을 받는다 | 만료되었거나 폐기되었다. 새로 발급한다. |
| 저장할 때 `413` | 항목이 크기 제한(명세 §7-1)을 넘었거나, 프록시의 본문 제한이 `HCS_MAX_REQUEST_BYTES`보다 작다. |
| 브라우저 MCP 클라이언트가 `403`을 받는다 | 그 출처가 `HCS_ALLOWED_ORIGINS`에 없다. |
| `database schema version N is newer than this server` | 코드가 데이터베이스보다 오래되었다. 코드를 올리거나 맞는 백업을 복원한다. |

## 13. Docker

2~4절 대신 쓸 수 있는 방법이다. 같은 서비스를 이 저장소에서 빌드한 컨테이너로 실행한다([`Dockerfile`](../Dockerfile), [`deploy/docker/compose.yaml`](../deploy/docker/compose.yaml)). 호스트에 Node는 필요 없고 Docker Engine 25 이상과 Compose 2.30 이상이 필요하다. 설정 파일, 디렉터리, 리버스 프록시, fail2ban, logrotate는 systemd 방식과 같아서 서로 바꿔 쓸 수 있다. 단, **한 데이터베이스에 두 방식을 동시에 실행하지 않는다.**

**로컬에서 써 보기**(데이터는 이름 있는 볼륨에 둔다):

```sh
docker build -t harness-contents .
docker run --rm -p 127.0.0.1:7878:7878 -e HCS_ADMIN_PASSWORD='a-long-local-password' \
  -v hcs-data:/var/lib/hcs harness-contents
# → http://127.0.0.1:7878/ui/
```

**설치.** 사용자, 디렉터리, `/opt/hcs`는 2절대로 만들고(`npm ci`는 생략), `/etc/hcs/hcs.env`는 3절대로 만든다. 그다음:

```sh
cd /opt/hcs
# 컨테이너는 디렉터리 소유자로 실행된다.
printf 'HCS_UID=%s\nHCS_GID=%s\n' "$(id -u hcs)" "$(id -g hcs)" | sudo tee deploy/docker/.env
sudo docker compose -f deploy/docker/compose.yaml up -d --build --wait
curl -s http://127.0.0.1:7878/health
```

- **설정.** `hcs.env`의 값은 적힌 그대로 쓰이므로 따옴표로 감싸지 않는다. `HCS_BIND`, `HCS_DB_PATH`, `HCS_LOG_FILE`, `HCS_TRUSTED_PROXIES`는 Compose 파일이 정하며 `hcs.env`보다 우선한다. 값을 바꾼 뒤에는 `up -d --force-recreate`를 실행한다. `restart`는 파일을 다시 읽지 않는다. `deploy/docker/.env`에서 `HCS_PORT`(호스트 포트), `HCS_ENV_FILE`, `HCS_DATA_DIR`, `HCS_LOG_DIR`, `HCS_BACKUP_DIR`도 바꿀 수 있다.
- **공개 범위.** 포트는 호스트의 `127.0.0.1`에만 공개한다. Docker가 공개한 포트는 ufw 같은 호스트 방화벽을 우회하므로 그대로 둔다. 시작할 때 `0.0.0.0`이 루프백이 아니라는 경고가 나오는 것은 정상이다. 컨테이너 안의 주소다.
- **클라이언트 주소.** 호스트의 프록시는 네트워크 게이트웨이 `172.30.78.1`에서 온 것으로 보인다. Compose 파일이 이 주소를 고정하고 신뢰한다. 이 서브넷이 다른 네트워크와 겹치면 서브넷, 게이트웨이, `HCS_TRUSTED_PROXIES`를 함께 바꾼다. 프록시가 호스트에서 실행되는 한 fail2ban은 그대로 동작한다.
- **데이터.** 모두 마운트한 디렉터리에 있다. 컨테이너 자체는 읽기 전용이며 지우고 다시 만들어도 된다. 데이터베이스 디렉터리는 로컬 디스크에 둔다(SQLite의 WAL은 네트워크 파일 시스템에서 동작하지 않는다).
- **로그.** `sudo docker compose -f deploy/docker/compose.yaml logs`(최대 10 MB 파일 3개)와, 전과 같이 `/var/log/hcs/hcs.log`에 남는다.

**백업:**

```sh
sudo docker compose -f deploy/docker/compose.yaml exec -T hcs \
  node src/backup.ts /var/backups/hcs/hcs-$(date +%Y%m%d).db
```

매일 백업하려면 9절의 타이머를 Docker용 서비스 유닛과 함께 설치한다: `sudo cp deploy/docker/hcs-backup.service deploy/hcs-backup.timer /etc/systemd/system/`. 복원은 9절을 따르되 `systemctl stop`과 `start` 대신 `docker compose … stop`과 `up -d`를 쓴다.

**업그레이드**(새 태그가 없어도 기본 이미지의 보안 업데이트를 위해 가끔 실행한다):

```sh
cd /opt/hcs
sudo docker compose -f deploy/docker/compose.yaml exec -T hcs \
  node src/backup.ts /var/backups/hcs/pre-upgrade-$(date +%Y%m%d).db
sudo git fetch --tags && sudo git checkout <new tag>
sudo docker compose -f deploy/docker/compose.yaml build --pull
sudo docker compose -f deploy/docker/compose.yaml up -d --wait
```

업그레이드한 뒤 **이전 버전으로 되돌리기**: 더 새 서버가 마이그레이션한 데이터베이스는 옛 서버가 거부하므로(10절) 업그레이드 전 백업을 함께 복원한다. 다른 복원과 마찬가지로 업그레이드 이후에 저장한 내용은 모두 사라진다(9절).

```sh
cd /opt/hcs
sudo docker compose -f deploy/docker/compose.yaml stop
# 9절과 같이 지금 파일을 옆으로 옮긴다.
sudo -u hcs sh -c 'd=/var/lib/hcs/replaced-$(date +%Y%m%d-%H%M%S) && mkdir "$d" && mv /var/lib/hcs/hcs.db* "$d"/'
sudo install -o hcs -g hcs -m 0640 /var/backups/hcs/pre-upgrade-<날짜>.db /var/lib/hcs/hcs.db
sudo git checkout <이전 태그>
sudo docker compose -f deploy/docker/compose.yaml build
sudo docker compose -f deploy/docker/compose.yaml up -d --wait
```

직접 빌드하지 않고 **게시된 이미지 쓰기**: `deploy/docker/.env`에 `HCS_IMAGE=ghcr.io/zerotymer/harness-contents:<버전>`을 추가한다. 설치, 업그레이드, 되돌리기에서 `build`와 `up` 대신 다음 두 명령을 쓴다(그때마다 `<버전>`을 바꾸고, Compose 파일은 저장소에 있으므로 같은 버전의 태그도 체크아웃한다).

```sh
sudo docker compose -f deploy/docker/compose.yaml pull
sudo docker compose -f deploy/docker/compose.yaml up -d --no-build --wait
```

**릴리스 게시**(관리자): `npm version <버전> --no-git-tag-version`으로 버전을 올려 `main`에 병합하고, 병합된 커밋에 태그를 단다: `git tag v<버전> && git push origin v<버전>`. GitHub Actions가 검사를 실행하고 이미지를 게시한 뒤(`<버전>`, `<주>.<부>`, `latest`. `1.0.0-rc.1` 같은 사전 릴리스는 자기 태그만) GitHub Release를 만든다. 태그와 `package.json`의 버전이 다르면 멈춘다. 서버가 로그인 없이 이미지를 받으려면 첫 릴리스 뒤 저장소의 **Packages**에서 패키지가 공개인지 확인한다. 이미지는 linux/amd64용이다.

**systemd에서 옮기기:** `sudo systemctl disable --now hcs`를 실행하고, 위 설치 단계를 `deploy/docker/.env`부터 따른다. 되돌릴 때는 `docker compose … down` 다음에 `sudo systemctl enable --now hcs`를 실행한다.
