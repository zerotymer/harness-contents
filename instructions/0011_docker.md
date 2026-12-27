# 0011 — Docker 배포 방식

> UUID: 5f15e4ac-47c8-4c5e-bf75-23efbb2aaf66
> Status: IN_PROGRESS

> 기준 문서는 `references/SPEC.md`(번역본 `references/SPEC_ko.md`)이다.

## 목적

Node를 직접 설치하지 않고 Docker로도 서비스를 운영할 수 있게 한다. 기존 systemd 방식은 그대로 둔다.

## 근거

- 명세 §3 배치 (이 지시서로 Docker 항목 추가), §7 저장, §8-1 인증 실패 로그

## 선행

- 0009

## 할 일

- [x] 명세 §3·§10에 Docker 배포 항목 추가(영·한)
- [x] `Dockerfile`, `.dockerignore`: 런타임 의존성만, root가 아닌 사용자, 상태 확인(`/health`), 비밀번호·DB는 이미지에 넣지 않음
- [x] `deploy/docker/compose.yaml`: 루프백에만 공개, 읽기 전용 파일 시스템, 권한 최소화, systemd 방식과 같은 설정 파일·데이터 경로
- [x] 프록시 뒤에서 클라이언트 주소가 바르게 기록되도록 네트워크 주소 고정
- [x] 매일 백업용 systemd 유닛의 Docker판
- [x] 예시 파일이 코드·설정과 맞는지 검사하는 테스트
- [x] 실제 이미지로 기동, 저장, 재시작 뒤 데이터 유지, 백업, 정상 종료, 클라이언트 주소 기록 확인
- [x] `DEPLOY.md`·`DEPLOY_ko.md`, `README.md`, `CLAUDE.md`·`CLAUDE_ko.md` 갱신

## 범위 밖

- 이미지 레지스트리 배포와 CI
- 리버스 프록시·fail2ban의 컨테이너화(호스트에서 운영)
- Kubernetes 등 여러 대 구성(명세 §9)

## 완료 조건

- 배포 문서대로 Docker로 서비스를 기동하고 백업·업그레이드할 수 있다.
- `npm run check`가 통과한다.
