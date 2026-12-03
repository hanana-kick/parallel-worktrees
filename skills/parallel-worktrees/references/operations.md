# 운영 절차

## 목차

- [명령 인터페이스](#명령-인터페이스)
- [통합 규약](#통합-규약)
- [자원과 소유권](#자원과-소유권)
- [복구](#복구)
- [정리](#정리)
- [웹 UI 확인](#웹-ui-확인)
- [Git 근거](#git-근거)

## 명령 인터페이스

`scripts/worktree.sh`의 절대 경로를 `skill_cli`에 넣고 `sh "$skill_cli"`로 실행하라.
패키지에서 실행 권한 비트가 보존되지 않아도 동작하도록 셸을 명시하라. `--repo`는 연결된 어떤 worktree를
가리켜도 되며 상태는 canonical Git common directory를 기준으로 공유한다.
출력 JSON에서 반환한 경로와 SHA를 다음 단계에 사용하라. 브랜치명만으로 검증 대상을 대신하지 마라.

| 명령 | 인수 | 동작 |
|---|---|---|
| `inspect` | `--repo PATH` | 저장소·기본 브랜치·worktree 조사. 읽기 전용 |
| `status` | `--repo PATH` | 작업·자원·잠금 상태 조회. 읽기 전용 |
| `create` | `--owner NAME`, 선택 `--task ID`, `--branch NAME`, `--default NAME`, `--base PATH`, 반복 `--depends ID`, `--scope PATH` | 현재 로컬 기본 브랜치에서 새 작업 생성 |
| `reserve` | `--task ID --owner NAME`, 반복 `--resource TYPE:VALUE` | 자원 충돌을 확인하고 예약 |
| `release` | `--task ID --owner NAME`, 반복 `--resource TYPE:VALUE` | 자신이 보유한 자원 반환 |
| `submit` | `--task ID --owner NAME`, 반복 `--check COMMAND`, 선택 `--timeout SECONDS` | 커밋을 고정하고 작업 검사 수행 |
| `integrate` | `--task ID --owner NAME`, 반복 `--setup COMMAND`, `--check COMMAND`, 선택 `--timeout SECONDS` | 새 병합 후보 생성 및 저장된 검사와 추가 검사 실행 |
| `land` | `--task ID --owner NAME`, 선택 `--allow-checkout PATH` | 기본 브랜치의 SHA를 확인하고 검증한 후보로 fast-forward |
| `cleanup` | `--task ID --owner NAME` | 착지된 작업의 안전한 worktree·브랜치 정리 |
| `recover` | `--token LOCK_NONCE` | 확인된 중단 프로세스의 잠금만 회수 |

`--check`와 `--setup`에는 사용자가 승인한 저장소 작업에 필요한 셸 명령만 넣으라.
검사 환경은 Bash의 `pipefail`을 사용하므로 파이프라인 중간 실패도 처리한다.
명령 문자열에 외부 입력을 그대로 끼워 넣지 마라. 제한 시간은 검사마다 적용된다.
검사 로그는 저장소의 공통 Git 디렉터리 아래 상태 영역에 보존된다.
표준 출력은 성공·실패를 나타내는 JSON이고 검사 출력은 표준 오류로 전달된다.
검사 중 생성한 백그라운드 프로세스는 종료 대상이다. dev 서버는 별도 실행하고 소유 PID를 기록하라.

검증 명령은 실제 프로젝트에 맞춰 결정하라. Node 기반 관리 스크립트를 사용한다는 이유로
대상 프로젝트에 Node 패키지나 새 테스트 도구를 설치하지 마라.

## 통합 규약

검증 대상을 다음 튜플로 취급하라.

```text
기본 브랜치 SHA + 제출 SHA + 후보 커밋 SHA + 후보 tree SHA + 검증 명령/결과
```

1. 공통 Git 디렉터리의 배타적 잠금을 획득하라.
2. 현재 기본 브랜치 SHA와 제출 SHA를 고정하고 새 후보 branch/worktree를 만들라.
3. 후보에서 실제 병합 커밋을 생성하라. 사용자 기본 브랜치는 바꾸지 마라.
4. 후보의 설정·의존성을 준비하고 제출된 검사를 모두 실행하라.
5. 검증 전후 커밋·index·파일 상태가 동일한지 확인하고 후보를 보존하라.
6. 착지할 때 잠금 아래 기본 브랜치 SHA, 후보 SHA, 소유권, 청결 상태를 다시 확인하라.
7. 기본 브랜치가 그대로일 때만 후보 SHA로 `merge --ff-only`하라.

후보 커밋을 먼저 만든 뒤 검사하므로 Git 이력이나 HEAD를 읽는 빌드도 검사 대상과 착지 대상이 같다.
`integrate`와 `land` 사이에 다른 작업이 착지하면 기존 후보는 최신 기본 브랜치 기준으로 재생성하라.
같은 후보를 새 기본 브랜치에 다시 merge하여 검증되지 않은 결과를 만들지 마라.

착지에는 `--no-overwrite-ignore`를 적용한다. 후보가 새 추적 파일로 추가한 경로와
사용자 checkout의 ignored 파일이 겹치면 로컬 파일을 덮어쓰지 않고 멈춘다.
`assume-unchanged`·`skip-worktree` 표시는 변경을 숨길 수 있으므로 제출과 착지 전에 거부한다.
이 실행기는 sparse checkout을 지원하지 않는다. 사용자 checkout의 설정을 임의로 해제하지 마라.

잠금은 이 스크립트를 사용하는 동일 저장소의 프로세스를 조정한다. 외부 Git 명령이나
다른 clone까지 잠그지 않는다. 기본 브랜치 갱신 담당을 하나로 정하고, 다른 머신이 참여하면
서버의 merge queue 또는 합의된 단일 통합자를 사용하라. 수동 갱신과 동시에 착지하지 마라.
이 구현은 작업 등록·예약·제출 검증도 같은 잠금으로 직렬화한다. 각 worktree의 구현과
개발 중 검사는 병렬 실행할 수 있다. 명령이 `BUSY`이면 기존 작업이 종료된 뒤 재시도하라.

기본 브랜치 점유가 해소되지 않아도 후보 준비와 검증까지 수행할 수 있다.
`blocked`를 검증 실패로 혼동하지 마라. 사용자 체크아웃의 브랜치를 임의로 바꾸거나
후보를 직접 push하는 것으로 차단을 우회하지 마라.

## 자원과 소유권

| 자원 | 표기 | 확인 사항 |
|---|---|---|
| 코드 범위 | `scope:src/shared` | 상위·하위 범위 중첩도 충돌로 취급 |
| 포트 | `port:4311` | 예약 충돌 및 현재 listen 여부 확인 |
| DB | `db:search-ui` | 작업별 schema/DB 이름과 실제 접속 설정 일치 |
| 스토리지 | `storage:search-ui-data` | 작업별 경로·버킷 prefix와 실제 설정 일치 |

예약은 프로세스 인증이나 OS 수준의 강제 격리가 아니다. 다른 에이전트 이름을 빌려 쓰지 마라.
포트 점유 확인용 소켓은 확인 후 닫힌다. 서버가 실제로 listen하기 전 외부 프로세스가 사용할 수 있으므로
bind 실패를 무시하지 말고 새 포트를 예약하라. 다른 저장소에서 쓰는 자원도 별도로 확인하라.

작업별로 설정 파일의 필요한 항목만 준비하라. 공유 DB의 데이터 변경이나 외부 서비스 호출은
worktree 생성으로 격리되지 않는다. 테스트 DB·schema·스토리지를 실제 명령 환경에도 적용하라.
Git 설정은 기본적으로 worktree 사이에서 공유되므로 작업 전용 변경에는 명령별 `git -c`를 우선하라.

## 복구

잠금 실패를 재시도 루프로 덮지 말고 `status`로 소유자와 실행 상태를 확인하라.
정상 실행 중이면 작업을 기다리라. 잠금 디렉터리의 생성 시각만으로 stale 여부를 판단하지 마라.

```bash
sh "$skill_cli" status --repo "$repo_root"
sh "$skill_cli" recover --repo "$repo_root" --token '<status에서 확인한 잠금 토큰>'
```

복구는 동일 호스트에서 잠금 소유자와 기록된 자식 프로세스 그룹이 종료된 경우만 허용한다.
소유자 기록이 없거나 호스트가 다르거나 생존 여부를 확인할 수 없으면 보존하라.
PID가 살아 있다는 이유만으로 강제 종료하지 마라. 재사용된 PID일 수 있다.
프로세스 중단 시 자식이 끝나기 전에 잠금을 제거하지 마라.

| 상태 | 다음 조치 |
|---|---|
| 제출 검사 실패 | 로그를 읽고 자기 작업 worktree에서 수정·커밋 후 다시 `submit` |
| 병합 충돌 | 충돌 내용을 읽고 자기 작업 브랜치에서 해결한 뒤 다시 제출; 다른 후보를 재사용하지 않기 |
| 후보 검사 실패 | 실패 후보와 로그 보존; 작업 수정 후 새 후보 생성 |
| 검사 중 소스·index·HEAD 변경 | 변경을 조사하고 명령을 수정; 기존 검사 성공을 재사용하지 않기 |
| 기본 브랜치 변경 | 새 기본 브랜치 기준으로 `integrate` 재실행 |
| 기본 브랜치 사용자 점유 | 검증 후보 보존; 허가된 checkout 또는 미점유 상태에서 `land` |
| 잠금 회수 완료 | 실제 Git 상태와 기록을 대조하고 재제출/재통합 여부 결정 |

`recover`는 Git 이력·파일·병합 상태를 자동으로 되돌리지 않는다. 복구 뒤 `status`, 해당
worktree의 `git status`, HEAD와 병합 진행 상태를 읽어라. 수동 `merge --abort`가 필요하면
해당 후보가 이 작업 소유이고 병합 이후 보존할 변경이 없는지 먼저 확인하라.
다른 작업의 진행 상태나 사용자 파일을 발견하면 해당 worktree를 보존하라.

복구 프로세스 자체가 강제 종료되면 `recovery.lock`이 남을 수 있다. `status.recovery`에서
호스트·PID namespace·PID·토큰을 확인하라. 자동으로 회수하지 마라. 저장소의 모든 에이전트와
변경 명령을 중지하여 신규 실행이 없음을 확인한 상태에서만 관리자가 동일 호스트의 종료된
복구 프로세스임을 확인하고 해당 guard를 별도 진단 경로로 옮겨 보존하라.
소유자 정보가 없는 guard나 다른 호스트의 guard는 확인 없이 옮기지 마라.

## 정리

착지된 커밋에 작업 브랜치가 포함되었는지, 제출 이후 커밋이 추가되지 않았는지 확인하라.
일반 status뿐 아니라 ignored 파일도 검사하라. `.env`, 로컬 DB, 업로드, 생성물은 status에 나타나지 않을 수 있다.

```bash
git -C "$task_worktree" status --short
git -C "$task_worktree" ls-files --others --ignored --exclude-standard -z
```

파일이 남으면 worktree를 유지하라. 재생성 가능한 산출물의 정확한 경로를 확인한 경우만
해당 작업의 산출물을 제거하라. `clean -fdx`, `worktree remove --force`, `branch -D`로 우회하지 마라.
실패 후보의 기록과 수정 사항은 보존하라. 공유 landing worktree는 이후 직렬 착지에 사용할 수 있다.
저장소 전체 `worktree prune`을 개별 작업 cleanup에 끼워 넣지 마라.

## 웹 UI 확인

작업별 포트를 예약하고 dev 서버의 실행 PID·worktree·접속 URL을 기록하라.

| 브라우저 위치 | 서버 바인딩 | 접속 URL |
|---|---|---|
| 같은 머신·네임스페이스 | 보통 `127.0.0.1` | `http://localhost:<port>` |
| 다른 머신·컨테이너·VM | 접근 가능한 인터페이스 또는 `0.0.0.0` | host IP·이름과 공개된 포트 |
| 터널·프록시 사용 | 터널 구성에 맞게 설정 | 발급된 터널 URL |

`0.0.0.0`은 listen 주소이므로 접속 URL로 사용하지 마라. 다른 네임스페이스의 localhost를
dev 서버의 주소로 간주하지 마라. Linux에서는 `ss -ltnp`, macOS에서는 `lsof -nP -iTCP -sTCP:LISTEN`
등 사용 가능한 도구로 실제 바인딩을 확인하라.

페이지 로드·동작 시나리오·콘솔 오류·실패한 요청·스크린샷을 확인하라.
원격 hostname이 차단되면 필요한 host만 allowlist에 추가하고 CSRF/host 검사를 끄지 마라.
HMR WebSocket 오류도 확인하라. 사용자 기존 탭은 허가 없이 navigate하지 말고 관리용 새 탭을 사용하라.
검증이 끝나면 자기 dev 서버·터널을 종료하고 포트를 반환하라.

## Git 근거

- [git-worktree](https://git-scm.com/docs/git-worktree): 동일 브랜치의 중복 checkout 방지, 공유 저장소와 worktree 관리.
- [git-merge](https://git-scm.com/docs/git-merge): 실제 병합, `--no-ff`, `--ff-only`, 충돌과 abort 동작.
- [git-merge-base](https://git-scm.com/docs/git-merge-base): `--is-ancestor`로 포함 관계 확인.
- [git-ls-files](https://git-scm.com/docs/git-ls-files): ignored·untracked 파일 확인.
- [git-config](https://git-scm.com/docs/git-config): 공통 설정과 worktree별 설정 범위.
