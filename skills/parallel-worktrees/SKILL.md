---
name: parallel-worktrees
description: >-
  Git 저장소의 구현·버그 수정·리팩터링·문서·설정·UI 변경을 작업별 브랜치와
  외부 worktree로 격리하고, 병렬 작업의 소유권·자원·통합 잠금을 관리한다.
  실제 병합 후보 커밋을 검증한 뒤 동일한 커밋을 기본 브랜치에 착지시킨다.
  Use whenever writing files in a Git repository, especially with parallel agents,
  worktrees, branches, merges, or concurrent changes. Read-only investigation is exempt.
---

# 병렬 작업을 격리하고 검증 후 통합하기

## 0. 불변 규칙

- 파일 수정은 작업마다 새 브랜치와 새 worktree를 만들어 수행하라. 한 줄 수정도 포함하라.
- 사용자가 현재 체크아웃에서 작업하라고 명시한 경우만 작업 위치 예외를 적용하라.
- 읽기 전용 조사·리뷰는 현재 체크아웃에서 수행해도 된다. Git 저장소가 아니면 상황을 보고하라.
- 사용자 변경에 `stash`, `reset`, `checkout --`, `clean`을 사용하지 마라.
- 공용 체크아웃에서 `switch`나 `pull`을 실행하지 마라. 다른 에이전트의 worktree를 수정하지 마라.
- **구현은 병렬로 진행하고, 통합과 착지는 저장소 공통 잠금 아래 직렬로 수행하라.**
- 기본 브랜치 점유를 `worktree add --force`나 직접 ref 갱신으로 우회하지 마라.
- 원격 push·배포·릴리즈 태그는 해당 작업의 기존 사용자 지시와 저장소 정책에 따르라.
  이미 승인된 범위는 다시 묻지 말고, 이 스킬 자체를 추가 권한으로 해석하지 마라.

## 1. 저장소의 사실 확인하기

먼저 저장소 안에서 다음을 읽어라.

```bash
repo_root="$(git rev-parse --show-toplevel)"
git status --short
git worktree list --porcelain
```

이 파일과 같은 스킬 디렉터리의 `scripts/worktree.sh`를 절대 경로로 찾아
`skill_cli`에 넣고, `sh "$skill_cli" inspect --repo "$repo_root"`를 실행하라.
실행 환경은 Linux·macOS·WSL의 Git, Node.js 18 이상, Bash를 사용하라.

| 확인 항목 | 확인 위치 |
|---|---|
| 로컬 기본 브랜치와 점유 worktree | `inspect`, 원격 HEAD 및 로컬 ref |
| 설치·검증 명령 | CI, 매니페스트, lockfile, 기존 프로젝트 문서 |
| 생성물 경로 | `.gitignore`, 빌드 출력 설정 |
| 공유 계약과 선행 작업 | API·스키마·공용 컴포넌트, 작업 상태 |
| 포트·DB·스토리지 | 설정과 기존 자원 예약 |
| 필요한 비밀·로컬 설정 | 파일의 존재와 용도; 내용은 출력하지 않기 |

기본 브랜치가 없거나 후보가 모호하면 기존 로컬 브랜치를 확인하여
`create --default <branch>`에 명시하라. 이름이나 스택을 추측하지 마라.
원격 동기화가 필요한 프로젝트에서는 fetch 결과와 로컬/원격 차이를 별도로 확인하라.
스크립트는 자동 fetch·push를 하지 않으며 **현재 로컬 기본 브랜치**에서 분기한다.

## 2. 작업과 자원 배정하기

작업 ID, 담당 에이전트, 변경 범위, 선행 작업을 정하라. 하나의 worktree는
한 작업·한 에이전트 전용으로 사용하라. 공유 계약의 변경은 소유자를 먼저 배정하라.
미확정 인터페이스에 의존하는 작업은 선행 작업을 기다리거나 계약을 먼저 확정하라.

```bash
sh "$skill_cli" create --repo "$repo_root" --task search-ui --owner agent-a \
  --branch feat/search-ui --scope src/search
sh "$skill_cli" reserve --repo "$repo_root" --task search-ui --owner agent-a \
  --resource port:4311 --resource db:search-ui
```

실제 저장소에서 확인한 경로와 자원으로 예시 값을 바꾸라. 선행 작업이 있으면
`create --depends <task-id>`를 추가하라. 반환된 worktree 경로만 사용하라.
`--base` 또는 `WORKTREE_BASE`로 외부 경로를 지정할 수 있으며 기본 위치는
사용자 홈의 `worktree` 아래다. 기존 디렉터리나 다른 프로젝트 내부는 재사용하지 마라.

예약과 상태는 공통 Git 디렉터리에 기록된다. `status` 결과로
`task | owner | branch | worktree | scope | port | DB/storage | state`를 확인하라.
예약은 같은 저장소의 협력 프로세스 간 조정이다. 실제 서버 bind 실패 시 다른 포트를 배정하라.

## 3. 구현과 커밋 수행하기

- 작업 worktree 안에서 기존 설치 명령으로 필요한 의존성을 준비하라. 공유 캐시는 사용해도 된다.
- 필요한 설정만 준비하고 커밋하지 마라. DB·스토리지·외부 서비스 연결을 작업별로 구분하라.
- 사용자 WIP가 필요하면 의존 관계를 보고하라. 공용 체크아웃의 변경을 임의로 복사하거나 커밋하지 마라.
- 생성물 대신 원본을 수정하라. 빌드 산출물과 의존성을 스테이징하지 마라.
- 논리 단위가 완료될 때 변경 파일을 확인하고 선택적으로 스테이징하여 Conventional Commit으로 커밋하라.
- `git add -A`로 무관한 변경을 섞지 마라. 작업별 설정에는 명령별 `git -c`를 우선하라.
- 구현 중 필요한 검증을 실행해도 된다. 제출은 마지막 수정·커밋 이후의 상태로 수행하라.

## 4. 제출하고 병합 후보 검증하기

CI와 매니페스트에서 확인한 check·build·관련 테스트를 각각 `--check`로 지정하라.
`true`나 성공 종료만 하는 명령으로 검증을 대체하지 마라. 해당 없는 검증은 이유를 기록하라.

```bash
sh "$skill_cli" submit --repo "$repo_root" --task search-ui --owner agent-a \
  --check '<정적 검사>' --check '<빌드>' --check '<관련 테스트>'
sh "$skill_cli" integrate --repo "$repo_root" --task search-ui --owner agent-a \
  --setup '<잠금 파일을 유지하는 설치 명령>'
```

위 꺾쇠 값은 실제 명령으로 바꾸라. 설치가 필요 없으면 `--setup`을 생략하라.
검사별 제한 시간은 `--timeout <초>`로 지정하라. 기본값은 900초다.

`submit`은 깨끗한 작업 커밋과 검증 기록을 고정한다. 이후 커밋을 추가하거나 소스를
수정했으면 다시 제출하라. `integrate`는 현재 기본 브랜치와 제출 SHA에서 새 후보를
만들고 실제 `--no-ff` 병합 커밋을 생성한 뒤, 저장된 검증을 모두 재실행한다.
필요한 추가 검사는 `integrate --check '<명령>'`으로 더하라.

검증 중 HEAD·index·추적 파일·미추적 파일이 달라지면 성공 종료 코드여도 통과로 보지 마라.
검증 실패·충돌·중단 시 후보와 로그를 보존하고 작업 worktree에서 수정한 뒤 다시 제출하라.
Git의 텍스트 병합 성공만으로 API·토큰·동작의 호환성을 판단하지 마라.

UI 변경은 실제 브라우저/TUI/CLI에서 시나리오를 확인하라. 웹 주소·콘솔·네트워크 확인과
프로세스 종료 절차는 [운영 절차](references/operations.md#웹-ui-확인)를 따르라.

## 5. 검증한 커밋을 착지시키기

```bash
sh "$skill_cli" land --repo "$repo_root" --task search-ui --owner agent-a
```

기본 브랜치가 미점유 상태면 관리 전용 landing worktree를 만들고, 이미 관리 중이면 재사용한다.
사용자 체크아웃이 기본 브랜치를 점유하면 `blocked` 상태로 후보를 보존한다.
해당 체크아웃 수정에 대한 명시적 사용자 허가가 이미 있을 때만
`--allow-checkout <그 체크아웃의 정확한 절대 경로>`를 사용하라. 더러운 체크아웃은 여전히 차단한다.

착지는 기본 브랜치가 검증 당시 SHA와 같을 때 검증된 후보 SHA로 `--ff-only` 병합한다.
새 병합 결과를 만들거나 ref를 직접 갱신하지 않는다. 기본 브랜치가 바뀌었으면
새 후보를 `integrate`로 만들고 다시 검증하라. 검증되지 않은 후보를 착지시키지 마라.
빌드 산출물이 필요한 후속 작업은 관리 worktree에서 프로젝트 절차에 따라 준비하라.

## 6. 정리·복구·보고하기

```bash
sh "$skill_cli" cleanup --repo "$repo_root" --task search-ui --owner agent-a
sh "$skill_cli" status --repo "$repo_root"
```

자기 작업의 서버·터널·백그라운드 프로세스를 먼저 종료하고 자원을 반환하라.
`cleanup`은 착지 여부, 제출 이후 추가 커밋, 소유권을 검사한다. 미커밋·미추적·ignored 파일이
남으면 삭제하지 않는다. 생성물만 확인하여 제거하고 다시 시도하라. `.env`·DB·사용자 파일을
일괄 삭제하지 마라. 실패한 후보와 중단된 작업은 재개할 수 있게 보존하라.

잠금 경합이면 상태를 확인하고 현재 작업이 끝난 뒤 재시도하라. 오래됐다는 이유로 잠금을
지우지 마라. 명시적 복구와 실패 상태 처리에는 [운영 절차](references/operations.md#복구)를 따르라.
`git worktree lock`은 통합 잠금이 아니다. 다른 clone·머신의 착지는 merge queue나 단일 통합자로 조정하라.

보고에는 작업 ID·브랜치·worktree 경로·후보/착지 SHA·실행한 검증과 결과·남은 자원을 포함하라.
착지가 막혔다면 완료로 표현하지 말고 후보 검증 완료와 차단 이유를 구체적으로 구분하라.
