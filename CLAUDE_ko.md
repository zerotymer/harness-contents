# CLAUDE_ko.md

> 이 파일은 `CLAUDE.md`의 한국어 번역본이며 사람이 읽기 위한 것이다. 내용이 다르면 `CLAUDE.md`가 기준이다. 관리 블록 밖을 고치면 두 파일을 함께 맞춘다.

## 현재 상태

구현은 `instructions/`의 지시서 순서(0001 → 0012)를 따르며, 각 지시서는 사용자가 요청할 때 시작한다.

- `references/DEPLOY.md`(`DEPLOY_ko.md`) — 배포·운영 안내. 쓰는 예시 파일은 `deploy/`에 있다(env, 백업 타이머를 포함한 systemd 유닛, nginx, Caddy, fail2ban, logrotate. `deploy/docker/`에는 Compose 파일과 백업 유닛이 있고 이미지는 루트의 `Dockerfile`로 빌드한다. `.dockerignore`는 허용 목록이므로 실행에 필요한 디렉터리를 새로 만들면 두 파일에 모두 추가한다).
- `.github/workflows/` — `ci.yml`(PR과 `main`: `npm run check`, 이미지 빌드, `deploy/docker/smoke.sh`)과 `release.yml`(`package.json`과 같은 `v<버전>` 태그 → `ghcr.io` 이미지와 GitHub Release).
- `references/SPEC.md` — 합의된 명세 v2(2026-11-24). 무엇을 만들지에 대한 기준 문서다. `references/SPEC_ko.md`는 그 한국어 번역본이며 두 파일을 함께 맞춘다. 구현이 명세와 달라져야 하면 어느 쪽도 바꾸기 전에 먼저 묻는다.
- `agent-harness-tui` — 짝을 이루는 클라이언트(별도 Rust 프로젝트). 이 저장소에는 **없다.** `harness.toml`, `harness.lock.json`, `instructions/agent-db.*`, 아래 관리 블록을 이 도구가 만들었다. 실행할 때는 프로젝트 루트에서 실행한다. 상위 디렉터리를 찾거나 Git 초기화·커밋·푸시를 하지 않는다.
- `CLAUDE_ko.md` — `CLAUDE.md`의 한국어 짝(이 파일). 지침 문서는 영어·한국어 쌍으로 둔다.

## 명령

Node 24.15 이상이 TypeScript 소스를 바로 실행한다(타입 제거 방식). 빌드 단계는 없다(`web/`의 웹 UI는 import map으로 불러오는 일반 JavaScript다). 지울 수 있는 TypeScript 문법만 쓰고(enum, namespace, 매개변수 속성 금지), 로컬 파일은 `.ts` 확장자로 import한다.

```sh
npm install
npm run dev          # node --watch src/main.ts
npm start            # node src/main.ts (HCS_BIND=host:port, 기본 127.0.0.1:7878; HCS_DB_PATH, 기본 data/hcs.db)
npm run typecheck    # tsc --noEmit
npm run lint         # biome check .   (포맷 적용은 npm run format)
npm test             # node --test 'src/**/*.test.ts'
npm run check        # typecheck + lint + test
npm run backup -- <file> [--force]   # HCS_DB_PATH 온라인 백업(서버 실행 중에도 안전)
node --test src/http/app.test.ts                          # 테스트 파일 하나
node --test --test-name-pattern='health' 'src/**/*.test.ts'   # 이름으로 고르기
```

테스트는 `node:test` + `node:assert`를 쓰고, HTTP 핸들러는 Hono의 `app.request()`로 프로세스 안에서 테스트한다.

## 코드 구조

- `src/main.ts` — 프로세스 진입점: 설정을 읽고(잘못된 값이나 쓸 수 없는 `HCS_LOG_FILE`이면 한 줄 오류로 종료), 설정 요약(`describeConfig`, 비밀번호는 set/unset으로만)과 경고를 로그에 남긴 뒤 `@hono/node-server`로 Hono 앱을 띄운다.
- `src/backup.ts` + `src/ops/backup.ts` — `npm run backup`: SQLite 온라인 백업 API로 파일 하나에 복사한 뒤 `integrity_check`. `src/ops/deploy.test.ts`는 `deploy/`(fail2ban 필터와 로그 형식·명세 §8-1, env 예시와 `loadConfig`, 프록시 본문 제한, Dockerfile·Compose 설정)를 코드와 맞춰 둔다.
- `src/config.ts` — `HCS_*` 환경변수에서 읽는 설정(`HCS_BIND`, `HCS_DB_PATH`, 크기 제한 `HCS_MAX_*`, `HCS_ADMIN_PASSWORD`, `HCS_TRUSTED_PROXIES`, `HCS_LOG_FILE`, `HCS_ALLOWED_ORIGINS`).
- `src/http/app.ts` — `createApp()`이 Hono 앱을 만든다. REST(`/v1`), MCP, 웹 UI API(`/ui/api`)는 추가될 때 여기에 붙인다.
- `src/storage/` — `node:sqlite` 기반 SQLite(`DatabaseSync`, Node 24.22에는 새 이름 `Database`가 없다). `schema.ts`는 추가만 하는 마이그레이션(적용된 것은 고치지 않는다), `db.ts`는 DB 열기(WAL, 외래 키)와 savepoint 기반 `transaction()`, `normalize.ts`는 명세 §4-1 이름 규칙(NFC, 대소문자 무시 `*_key` 열), `limits.ts`는 §7-1 크기 제한, `store.ts`는 데이터 접근 클래스다. 업무 규칙(frontmatter, 버전 태그 자동화, 권한)은 여기가 아니라 도메인 계층에 둔다.
- `src/domain/` — 접점·권한과 무관한 명세 §4 콘텐츠 규칙: `items.ts`(`ContentService`: `If-Match`를 쓰는 생성·저장·되돌리기, 버전 태그 자동화, 스킬 검증, 검색, 소프트 삭제, 복제), `frontmatter.ts`(`yaml` 패키지로 YAML frontmatter 파싱, `tags`/`version`과 자유 속성 분리), `address.ts`(`<저장소>/<항목>[@<ref>]`, `ADDRESS_PATTERN`), `etag.ts`(`"<항목>@<리비전>"`). 오류는 고정 `code`를 가진 `ValidationError`(`not_found`, `precondition_required`, `precondition_failed`, `invalid_*`, `limit_exceeded`)이며 상태 코드 매핑은 접점이 한다. 호출자가 토큰이 읽을 수 있는 저장소 목록을 넘기고 쓰기 권한은 직접 확인한다.
- `src/auth/` — 명세 §5, §8-1: `tokens.ts`(`TokenService`: 발급·폐기·인증, 값은 SHA-256 해시로 저장, `Principal` = 익명/프로젝트/admin), `admin.ts`(`AdminLogin`: 상수 시간 비밀번호 비교, 실패 지연, 8자 미만이면 비활성), `permissions.ts`(`AccessControl`: 권한 매트릭스, 거부는 없음과 같은 `not_found`), `guarded-content.ts`(`GuardedContent`: 권한 검사를 거친 `ContentService`, 쓰기마다 감사 기록 — 진입점은 `ContentService`가 아니라 이것을 호출한다), `management.ts`(`Management`: admin 전용 프로젝트(기본 저장소와 `write` 연결 포함)·저장소·연결 관리와 삭제 항목 목록, 변경마다 감사 기록), `log.ts`(`Logger`와 fail2ban용 고정 형식 줄), `client-ip.ts`(`HCS_TRUSTED_PROXIES`에서 온 요청만 `X-Forwarded-For` 신뢰). `test-fixture.ts`는 테스트 공용 준비 코드다.
- `src/http/auth.ts` — 영역(`rest`, `ui`, `mcp`)별 Bearer 미들웨어: `c.var.principal`을 정한다. 실패는 로그에 남기고 `404`(REST, 웹 UI API) 또는 `401` + `WWW-Authenticate`(MCP)로 응답한다. `problem.ts`는 `ValidationError` 코드를 `application/problem+json`으로 바꾸며, `not_found`의 본문은 언제나 같다. `app.ts`는 `POST /ui/api/admin/login`도 제공한다.
- `src/http/content-routes.ts` — REST와 웹 UI API가 함께 쓰는 항목 경로(명세 §6-3: 같은 핸들러)와 요청·조건부 읽기 도우미.
- `src/http/rest.ts` — REST API v1(명세 §6-1), `/v1`에 붙는다. 공용 항목 경로와 프로젝트 목록이며, `GuardedContent` 위의 얇은 경로들이다. JSON 본문은 snake_case(`script_lang`, `repository_id`)를 쓴다. 읽기는 `ETag`와 `Cache-Control: private, no-cache`를 보내고 `If-None-Match`에는 `304`로 답한다. 쓰기 본문은 `HCS_MAX_REQUEST_BYTES`로 제한한다(`413`). `/v1/projects/{pid}/items`는 그 프로젝트의 토큰만 쓸 수 있다. `repository_id` 없이 복제하면 프로젝트의 기본 저장소로 간다. 쓰기 경로는 `@<ref>`를 거부한다.
- `src/http/json.ts` — REST와 MCP가 함께 쓰는 JSON 형태. 두 진입점이 같은 데이터를 돌려주게 한다.
- `src/mcp/server.ts` — MCP(명세 §6-2). SDK v2의 `createMcpHandler`로 `POST /mcp`를 제공한다. 요청마다 새 `McpServer`를 만들고, 보이는 도구는 주체에 따라 다르다(읽기 도구는 모두, `put_item`/`fork_item`은 `write` 프로젝트 토큰만). 주체는 `authInfo.extra`로 넘기며 토큰 값은 넘기지 않는다. 도구 오류는 REST와 같은 코드를 쓰고, `not_found`는 언제나 같은 내용이다. 2025 시대 클라이언트는 SDK의 stateless 대체 경로가 처리한다. `app.ts`는 인증 전에 `Origin`을 `HCS_ALLOWED_ORIGINS`와 비교한다(`403`). 테스트는 2026-07-28에 고정한 실제 SDK 클라이언트(`@modelcontextprotocol/client`)를 쓴다.
- `src/http/ui.ts` — 웹 UI API(명세 §6-3), `/ui/api`에 붙고 버전이 없다. 공용 항목 경로(admin이면 읽기에서 `include_deleted=true`를 따른다), `/me`, `/repos`, `/items` 검색, 되돌리기, 별칭, 복제 상태. `/ui/api/admin/{projects,repos,grants,tokens,items/deleted}`와 항목 복구는 admin이 아니면 같은 `404`로 답하고 `Cache-Control: no-store`를 보낸다.
- `src/http/web.ts` — 빌드 단계 없이 웹 UI를 제공한다. `/ui/`의 페이지(`/`와 `/ui`는 여기로 넘긴다)에는 import map이 들어 있고, CSP는 같은 출처의 스크립트와 해시로 지정한 그 import map만 허용한다. `web/`은 `/ui/assets/*`로, 명세 §11 라이브러리(와 `package.json`으로 찾은 의존 패키지)의 ES 모듈은 `node_modules`에서 `/ui/vendor/*`로 내보낸다. diff2html은 ES 빌드를 브라우저가 불러올 수 없어서 UMD 브라우저 번들(`window.Diff2Html`)로 불러온다. 경로는 `web/`과 매핑된 패키지 밖으로 나갈 수 없다.
- `web/` — 브라우저 쪽 코드. 브라우저가 그대로 실행하므로 TypeScript가 아닌 일반 ES 모듈이다. `app.js`(해시 라우터, 로그인, 둘러보기·검색), `item.js`(항목 보기, CodeMirror 편집기, jsdiff + diff2html 이력 비교, 되돌리기, 복제, 삭제), `admin.js`(프로젝트·저장소·연결·토큰 — 새 토큰 값은 한 번만 표시 —, 삭제된 항목), `markdown.js`(markdown-it `html: false` + DOMPurify. Node 테스트에서도 jsdom으로 쓴다), `api.js`(`sessionStorage`의 토큰을 Bearer 헤더로, 쿠키 없음), `dom.js`(텍스트만 넣는 DOM 도우미, `trustedHtml`은 정제된 출력에만), `i18n.js` + `ko.js`(UI 언어, 명세 §6-3. 모든 UI 문구는 `t('영어 원문')`처럼 문자열 리터럴로 감싸고 한국어를 `ko.js`에 넣는다. 새 API 오류 코드는 `koErrors`에 넣는다. 둘 다 `src/http/i18n.test.ts`가 검사한다). 미리보기 XSS 테스트는 `src/http/preview.test.ts`다.

## 이 서비스는 무엇인가

"하네스 콘텐츠 서비스": 프로젝트 에이전트가 쓰는 **스킬, 참조 문서, 지침**을 Git 밖에서 권한과 버전 이력을 갖춰 저장하고 제공하는, 여러 팀이 함께 쓰는 서비스다. 서비스는 콘텐츠만 제공한다. 프로젝트 파일에 반영하는 일(스텁, 지침 블록)은 클라이언트(`agent-harness-tui`)가 맡는다.

주요 용어: **콘텐츠 저장소**는 공유와 공개(`private`/`public`)의 단위다. **항목**은 `skill`(`SKILL.md` + 스크립트 같은 부속 파일), `reference`, `guidance` 중 하나다. 저장할 때마다 변경할 수 없는 **리비전**이 생긴다. **태그**는 리비전을 가리키며 `latest`는 항상 최신을 가리킨다(docker 방식). **프로젝트**는 대상 Git 저장소 하나와 대응하는 소비자 네임스페이스이고, 콘텐츠 저장소에 `read`/`write`로 연결된다.

## 계획된 설계 (명세 v2, 2026-11-24)

- 서버 프로그램 하나, admin 한 명(v1). 같은 핸들러와 권한 검사 위에 접점 셋: 웹 UI(사람의 기본 접점), REST API v1, MCP(읽기 도구, `write` 토큰이면 쓰기 도구도).
- 토큰은 서버가 발급하고 해시만 저장한다. 프로젝트 토큰(`read` 또는 `write`)과 admin 토큰이 있다. 토큰 없이는 `public` 저장소만 읽을 수 있다. 권한 없음과 없음은 REST와 웹 UI API에서 같은 `404`(MCP는 `401`, 아래 참고).
- 속성: md frontmatter의 자유 key-value + 고정 `tags`, `version`. 기본으로 `latest`를 읽고 `ref`로 태그나 리비전을 고른다. `ETag`는 리비전을 가리키고, 쓰기는 `If-Match`가 필요하다.
- 항목 주소는 `<저장소 UUID>/<항목 UUID>@<ref>`이며, `@`가 없으면 `latest`다. 별칭은 검색 전용(중복 허용)이고, 식별자·경로·별칭·태그는 대소문자를 구분하지 않는다. 버전 태그는 docker 태그처럼 동작한다: frontmatter `version: X`로 저장하면 태그 `X`가 새 리비전을 가리킨다(생성 또는 이동). 고정 참조는 리비전 번호다. 삭제는 소프트 삭제. 재사용은 주로 복제(fork)로 한다.
- 저장: SQLite(WAL) + sha256 내용 주소 텍스트 본문. admin은 환경변수 `HCS_ADMIN_PASSWORD`로 로그인해 서버가 자동 생성한, 만료가 있는 admin 토큰(Bearer 헤더)을 받는다. 비밀번호는 저장하지 않는다. admin 토큰은 웹 UI 전용(`/ui/api/*`, REST·MCP는 거부), 12시간, 로테이션 없음. 프로젝트 토큰은 로테이션하지 않으며 만료일(무기한 가능)은 생성 시 정하고, admin이 폐기할 수 있다. 관리 기능은 웹 UI에만 있다. 인증 실패는 fail2ban용 고정 형식 한 줄로 로그에 남긴다(명세 §8-1). 삭제는 소프트 삭제만. 구현은 Node + TypeScript(기술 스택은 명세 §11).
- MCP: `POST /mcp`의 Streamable HTTP, 세션 없음(MCP 명세 2026-07-28). 여기서의 인증 실패는 REST의 `404`와 달리 표준 `401` + `WWW-Authenticate: Bearer realm="hcs", error="invalid_token"`(RFC 6750)으로 응답한다. `Origin`은 `HCS_ALLOWED_ORIGINS`로 검사한다(403). MCP 명세가 개정되면 다시 확인한다.
- 카탈로그 JSON과 클라이언트 초기 구성(구 §8-1)은 폐기했다.

## 지켜야 할 원칙

- 서버는 셸 명령이나 저장된 스크립트를 실행하지 않는다. 저장하고 전달만 한다.
- 토큰은 해시로만 저장한다. 로그에 토큰이나 본문을 남기지 않는다.
- 스텁에는 본문을 넣지 않고, 받아 온 본문은 Git 추적 경로에 저장하지 않는다(클라이언트 원칙).

## 열린 질문 (명세 §12)

현재 없음. 새로 생기면 혼자 결정하지 말고 묻는다.

<!-- agent-harness:begin agent-harness -->
## 에이전트 하네스

agent-harness-tui가 `harness.toml`에서 생성한 블록이다. 이 블록 밖의 내용은 자유롭게 편집한다. 블록 안을 수정하면 충돌로 보고된다.

### 경로

- `instructions/`: 진행 중인 작업 지시서.
- `instructions/.completed/<UUID>.md`: 완료된 지시서.
- `instructions/completed.log`: 완료 로그, 추가만 가능.
- `references/`: 참조 문서.
- `.skills/<id>/`: 스킬 원본 패키지. 관련 주제가 나오면 해당 위치의 `SKILL.md`를 읽는다. 여기에 경로를 적는다고 에이전트가 자동으로 찾는 것은 아니다.
- `.output/`: 생성 산출물. 단방향이며 다시 입력으로 읽지 않는다. Git으로 추적하지 않는다.
- `instructions/agent.db`: 백로그(`backlog` 테이블)와 지시서 상태(`instructions` 테이블). Git으로 추적하지 않는다. `bash instructions/agent-db.sh <command>` 또는 `pwsh -File instructions/agent-db.ps1 <command>`로 관리한다(인자 없이 실행하면 명령 목록이 나오며 `sqlite3` CLI가 필요하다). 완료된 지시서의 기준은 `instructions/completed.log`이다. 스크립트는 이 로그에 한 줄을 추가하기만 하고, 데이터베이스는 로그를 따라 맞춘다. 변경자를 기록하려면 `AGENT_DB_ACTOR`를 설정한다. 스키마는 바꾸지 않는다.

### 지시서

- 지시서 하나당 파일 하나: `instructions/NNNN_short-name.md`. `NNNN`은 `0001`부터 시작하는 4자리 순번이다.
- 지시서는 한국어로만 작성하는 Markdown이며 번역하지 않는다. 영어·한국어 쌍은 참조 문서·스킬·지침 문서에만 적용한다.
- 머리말에는 고정된 UUID와 상태(`TODO`, `IN_PROGRESS`, `DONE`)를 적는다:

  ```markdown
  # 0001 — <title>

  > UUID: <uuid>
  > Status: TODO
  ```

- UUID는 독립된 작업 사본 사이에서도 고유해야 한다. `NNNN`과 로그의 줄 순서는 로컬 순서일 뿐이며, 브랜치 전체의 고유 번호나 전역 시간순이 아니다.
- 지시서는 사용자가 명시적으로 완료라고 할 때만 완료다. 에이전트의 응답이나 세션 종료는 완료가 아니다. 완료 시 상태를 `DONE`으로 바꾸고 파일을 `instructions/.completed/<UUID>.md`로 옮긴 뒤 `instructions/completed.log`에 한 줄을 추가한다.
- 로그 형식: `UUID | summary | datetime with offset`. 예: `2026-11-16 14:00:00 +0900`.
- 로그를 비우거나, 고쳐 쓰거나, 순서·번호를 바꾸지 않는다. 병합 충돌이 나면 이력을 몰래 버리지 말고 사용자에게 드러낸다.

### Git

- 추적: `instructions/`(`instructions/.completed/`와 `instructions/completed.log` 포함), `references/`, `.skills/`, `harness.toml`, `harness.lock.json`, 루트 지침 파일.
- 제외: `.output/`, `.harness/`, `instructions/agent.db`, `instructions/agent.db-wal`, `instructions/agent.db-shm`, `instructions/agent.db-journal`. 인증 정보는 추적 파일에 넣지 않는다.

### 스킬

- Claude Code: 각 스킬은 `.skills/<id>/`에서 `.claude/skills/<id>/`로 복사되며, Claude Code는 그 위치에서 스킬을 찾는다. 복사본이 아니라 `.skills/`를 편집한다. 복사본은 다시 생성되며 Git으로 추적하지 않는다.
- 아직 선택한 스킬이 없다.

이 지침은 정책을 표현할 뿐이며, 파일 시스템·명령 실행 권한을 그 자체로 강제하지 않는다.
<!-- agent-harness:end agent-harness -->
