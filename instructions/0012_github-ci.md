# 0012 — GitHub CI와 배포

> UUID: 0f96daaa-9011-44de-9637-5573592fc5e6
> Status: IN_PROGRESS

> 기준 문서는 `references/SPEC.md`(번역본 `references/SPEC_ko.md`)이다.

## 목적

변경을 자동으로 검사하고, 버전 태그를 올리면 GitHub에 Docker 이미지와 릴리스를 게시한다.

## 근거

- 명세 §3 배치, §10 (이 지시서로 이미지 게시 항목 변경)

## 선행

- 0011

## 할 일

- [x] CI: PR과 `main` 푸시마다 `npm run check`, 이미지 빌드와 기동 시험
- [x] 릴리스: `v*` 태그를 올리면 CI를 거쳐 `ghcr.io`에 이미지를 게시하고 GitHub Release 생성
- [x] 태그와 `package.json` 버전이 다르면 게시하지 않음
- [x] 이미지 기동 시험 스크립트(로컬에서도 실행 가능)
- [x] 워크플로 권한은 필요한 작업에만 부여, 별도 비밀값 없음
- [x] Compose에서 게시된 이미지를 쓸 수 있게 함
- [x] 명세, `DEPLOY.md`·`DEPLOY_ko.md`, `README.md`, `CLAUDE.md`·`CLAUDE_ko.md` 갱신

## 범위 밖

- 운영 서버에 자동으로 설치·재시작하는 일(서버에서 직접 업그레이드한다)
- amd64 이외의 이미지, npm 패키지 게시

## 완료 조건

- PR에서 CI가 통과한다.
- 버전 태그를 올리면 이미지와 GitHub Release가 만들어진다.
