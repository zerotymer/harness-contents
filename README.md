# harness-contents

하네스 콘텐츠 서비스. 프로젝트 에이전트가 쓰는 **스킬, 참조 문서, 지침 문서**를 Git 밖에서 권한과 버전 이력을 갖춰 저장하고 제공하는, 여러 팀이 함께 쓰는 서버다.

- 저장할 때마다 바뀌지 않는 **리비전**이 생기고, 버전 태그와 `latest`는 docker 태그처럼 리비전을 가리킨다.
- 콘텐츠 저장소 단위로 `private`/`public`을 정하고, 프로젝트마다 `read`/`write` 권한을 연결한다.
- 콘텐츠만 제공한다. 저장된 스크립트를 실행하지 않으며, 프로젝트 파일에 반영하는 일은 클라이언트(`agent-harness-tui`)가 맡는다.

## 빠른 시작

Node.js 24.15 이상이 필요하다. 빌드 단계는 없다.

```sh
npm install
HCS_ADMIN_PASSWORD='a-long-local-password' npm start
```

1. <http://127.0.0.1:7878/ui/>를 열고 관리자 비밀번호(8자 이상)로 로그인한다.
2. **프로젝트**에서 새 프로젝트를 만든다. 전용 기본 저장소가 함께 만들어진다.
3. 프로젝트 화면에서 토큰을 발급한다. 토큰 값은 **한 번만** 표시된다.

데이터는 기본적으로 `data/hcs.db`(SQLite)에 저장된다.

### Docker로 실행

Node를 설치하지 않고 실행할 수도 있다. 데이터는 `hcs-data` 볼륨에 저장된다.

```sh
docker build -t harness-contents .
docker run --rm -p 127.0.0.1:7878:7878 -e HCS_ADMIN_PASSWORD='a-long-local-password' \
  -v hcs-data:/var/lib/hcs harness-contents
```

운영에는 [`deploy/docker/compose.yaml`](deploy/docker/compose.yaml)을 쓴다([배포 문서 13절](references/DEPLOY_ko.md#13-docker)).

## 접점

| 접점 | 주소 | 용도 |
| --- | --- | --- |
| 웹 UI | `/ui/` | 편집, 리비전 비교·되돌리기, 복제, 관리 기능. 한국어·영어 지원 |
| REST API v1 | `/v1` | 항목 조회와 저장 |
| MCP | `POST /mcp` | 에이전트용 도구(Streamable HTTP, 세션 없음) |

REST와 MCP에는 프로젝트 토큰을 `Authorization: Bearer <token>`으로 보낸다. 토큰이 없으면 `public` 저장소만 읽을 수 있다. 관리자 토큰은 웹 UI에서만 쓸 수 있다.

```sh
# $PID: 프로젝트 화면에 표시되는 프로젝트 id
curl -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:7878/v1/projects/$PID/items"
```

항목 주소는 `<저장소 UUID>/<항목 UUID>[@<ref>]`이며, `@<ref>`가 없으면 `latest`다. 엔드포인트와 MCP 도구 목록은 [명세 §6](references/SPEC_ko.md)에 있다.

## 설정

환경 변수로 설정한다. 자주 쓰는 값은 다음과 같다.

| 변수 | 기본값 | 의미 |
| --- | --- | --- |
| `HCS_BIND` | `127.0.0.1:7878` | 들을 주소 |
| `HCS_DB_PATH` | `data/hcs.db` | SQLite 데이터베이스 |
| `HCS_ADMIN_PASSWORD` | 없음 | 관리자 비밀번호. 없거나 8자보다 짧으면 관리자 로그인이 꺼진다 |

서버는 HTTP로만 통신하므로 외부에 공개할 때는 앞에 TLS 리버스 프록시를 둔다. 전체 변수, systemd·Docker·프록시·fail2ban 설정, 백업과 복원은 [배포 문서](references/DEPLOY_ko.md)를 따른다.

## 개발

```sh
npm run dev      # 파일이 바뀌면 다시 시작
npm run check    # 타입 검사 + 린트 + 테스트
npm run backup -- <file>   # 온라인 백업(서버 실행 중에도 가능)
```

PR과 `main` 푸시마다 GitHub Actions가 같은 검사와 Docker 이미지 기동 시험을 실행한다. `v<버전>` 태그를 올리면 이미지를 `ghcr.io/zerotymer/harness-contents`에 게시하고 GitHub Release를 만든다([릴리스 절차](references/DEPLOY_ko.md#13-docker)).

Node가 TypeScript 소스를 바로 실행하고, 웹 UI(`web/`)는 일반 JavaScript 모듈이다. 코드 구조와 작업 규칙은 [CLAUDE_ko.md](CLAUDE_ko.md)에 있다.

## 문서

- 명세: [한국어](references/SPEC_ko.md) · [English](references/SPEC.md)
- 배포와 운영: [한국어](references/DEPLOY_ko.md) · [English](references/DEPLOY.md), 예시 설정은 [`deploy/`](deploy/)
- 작업 지시서: [`instructions/`](instructions/)
