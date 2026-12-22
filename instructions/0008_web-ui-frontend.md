# 0008 — 웹 UI 화면

> UUID: abc7e724-3c42-4078-a03c-47090db7574d
> Status: IN_PROGRESS

> 착수 조건: 사용자가 이 지시서의 구현을 명시적으로 요청할 때만 시작한다. 기준 문서는 `references/SPEC.md`(번역본 `references/SPEC_ko.md`)이며, 명세와 다르게 해야 할 일이 생기면 구현하지 말고 먼저 묻는다.

## 목적

브라우저에서 콘텐츠를 편집하고 관리하는 화면을 만든다.

## 근거

- 명세 §5 (Bearer 헤더, 쿠키 없음), §6-3 웹 UI, §11 기술 스택

## 선행

- 0007

## 할 일

- [x] 로그인 화면: admin 비밀번호 또는 프로젝트 토큰 입력, 토큰은 탭 메모리(또는 `sessionStorage`)에만 보관
- [x] 모든 요청에 `Authorization: Bearer` 헤더, 쿠키 사용 안 함
- [x] 항목 목록·검색(별칭·`tags`)
- [x] md 편집기(CodeMirror 6), 파일 추가, 스크립트 언어 지정
- [x] md 미리보기(markdown-it + DOMPurify), 정제 필수
- [x] 리비전 이력과 비교(jsdiff + diff2html), 되돌리기
- [x] 복제, 삭제
- [x] admin 화면: 프로젝트·저장소·연결·토큰 관리, 발급한 토큰 값은 한 번만 표시
- [x] XSS 테스트(악의적인 md·frontmatter)

## 완료 조건

- 사람이 웹에서 항목을 만들고 고치고 비교하고 되돌릴 수 있다.
- 미리보기에서 스크립트가 실행되지 않는다는 테스트가 있다.
