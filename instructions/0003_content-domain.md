# 0003 — 콘텐츠 도메인 (항목·리비전·버전·복제)

> UUID: 0b9e3ad9-509f-482b-a32b-9128db358166
> Status: IN_PROGRESS

> 착수 조건: 사용자가 이 지시서의 구현을 명시적으로 요청할 때만 시작한다. 기준 문서는 `references/SPEC.md`(번역본 `references/SPEC_ko.md`)이며, 명세와 다르게 해야 할 일이 생기면 구현하지 말고 먼저 묻는다.

## 목적

항목 생성·수정·조회, 리비전, 버전 태그, 속성, 검색, 소프트 삭제, 복제 규칙을 접점과 무관한 도메인 계층으로 구현한다.

## 근거

- 명세 §2 용어, §4-1 이름과 속성, §4-2 버전, §4-3 공유와 재사용

## 선행

- 0002

## 할 일

- [x] 항목 생성: kind(`skill` / `reference` / `guidance`), UUID 발급, 첫 리비전 — `ContentService.createItem` (`reference`·`guidance`는 `.md` 파일 하나)
- [x] frontmatter 파싱: 고정 속성(`tags`, `version`)과 자유 속성 추출 — `src/domain/frontmatter.ts` (`yaml` 패키지, 리비전의 `version`은 마이그레이션 2로 열 추가)
- [x] `skill` 검증: `SKILL.md` 필수, frontmatter `name`·`description` 필수, `name`을 별칭으로 자동 등록
- [x] 저장 = 새 리비전, 이전 리비전 불변. `If-Match`(리비전) 불일치 시 거부 — 없으면 `precondition_required`, 불일치·`*`는 `precondition_failed`
- [x] 버전 태그: `latest` 자동 이동, `version` 변경 시 같은 이름 태그 자동 생성, 기존 태그 이름 충돌 시 저장 거부 — 2026-11-26 사용자 요청으로 docker 태그 방식으로 변경: `version: X`로 저장할 때마다 태그 `X`를 새 리비전으로 옮긴다(충돌 거부 없음, 고정 참조는 리비전 번호)
- [x] 주소 해석: `<저장소 UUID>/<항목 UUID>[@<ref>]` (ref = 버전 태그 또는 리비전 번호, 없으면 `latest`) — `src/domain/address.ts`
- [x] ETag 계산(리비전 기준) — `"<항목 UUID>@<리비전>"`, `src/domain/etag.ts`
- [x] 검색: 별칭·`tags`·종류·속성 필터, 결과는 UUID 목록 — 최신 리비전 기준, 결과에 `address` 포함
- [x] 되돌리기: 이전 리비전 내용으로 새 리비전 생성
- [x] 소프트 삭제·복구 (목록·검색에서 제외)
- [x] 복제: 새 UUID, `forked_from` 기록, 원본의 새 리비전 감지 정보 제공 — `fork`, `forkStatus`
- [x] 스크립트 파일: `script_lang`과 원본 파일명 `path` 저장 — 미지정 시 확장자로 추정
- [x] 도메인 단위 테스트 — `src/domain/*.test.ts`

## 완료 조건

- 명세 §4의 규칙(버전 태그 충돌, 주소 해석, 소프트 삭제, 복제)이 테스트로 고정되어 있다.
