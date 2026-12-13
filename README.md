# Mental Poker + Keycloak SSO

멘탈 포커(A)에서 저장한 경기를 경기 검증 센터(B)에서 추가 로그인 없이 조회할 수 있습니다.
게임과 공개 검증은 로그인 없이 이용할 수 있으며, 개인 보관함 페이지에만 Keycloak 인증을 적용했습니다.

두 서비스는 Keycloak의 `poker-study` Realm을 공유하며, OIDC 클라이언트(`poker-a`, `poker-b`)와 서버 세션은 분리합니다. 로그인은 Authorization Code + PKCE, 통합 로그아웃은 Back-Channel Logout으로 처리됩니다.
B는 `records.read` 권한으로 A의 API에서 해당 사용자의 경기만 조회합니다.

## 실행

Docker Compose v2를 사용합니다.\
로컬 블록체인(Anvil)과 테스트 지갑을 사용하므로 MetaMask가 필요하지 않습니다.

**기본 설정에서는 시작할 때, 샘플 경기 한 판이 자동으로 진행되고 정산됩니다.**

샘플 경기 없이 SSO만 테스트 하기 위해선
실행 전, `compose.yaml`과 같은 디렉터리의 `.env` 파일에 `SAMPLE_GAME=0`을 추가해주세요.

```sh
docker compose up --build -d
docker compose logs -f demo
```

`READY`가 표시되면 로그를 닫고 아래 명령으로 테스트 계정과 비밀번호를 확인합니다.

```sh
docker compose exec demo node ../docker/accounts.mjs
```

## SSO 테스트

### 예시 경기가 있을 때 (기본값)

1. [멘탈 포커(A)](http://localhost:5173/)에서 `테스트 계정 1`로 입장합니다.
2. 내 게임 기록에서 예시 경기 옆의 내 경기 저장을 누르고 `player1`로 로그인합니다.
3. 지갑 연결 및 서명은 처음 한 번만 진행합니다. 내 보관함에 저장을 누릅니다.
4. 경기 검증 센터 열기를 누릅니다. 비밀번호를 다시 입력하지 않아도 B에서 방금 저장한 경기의 ID를 확인할 수 있습니다.

### 예시 경기가 없을 때 (`SAMPLE_GAME=0`)

1. [내 경기 보관함(A)](http://127.0.0.1:9191/)에 바로 접속해 `player1`로 로그인합니다.
2. 경기 검증 센터 열기를 누릅니다. (SSO가 정상 동작 시엔 추가 로그인 없이 B에도 `player1 · 저장한 경기 0건`이 표시됨.)

### 로그아웃 및 새 세션 확인 (공통)

- 전체 로그아웃 후 [내 경기 보관함(A)](http://127.0.0.1:9191/)과 [경기 검증 센터(B)](http://localhost:9192/)를 다시 열면 두 곳 모두 로그인을 요청합니다.
- 새 브라우저 프로필에서 B에 접속해도 로그인 화면이 열립니다. `observer`로 로그인하면 빈 보관함이 보입니다.

## 직접 플레이

서로 다른 브라우저 프로필 3개에서 테스트 계정 1·2·3을 하나씩 선택합니다. 모두 최대 베팅액을 `0.009 ETH`로 맞추고 한 핸드 담보 준비 → 대기 신청 → 매칭 승인을 진행합니다. 정산 후 경기 저장에 사용할 Keycloak 계정은 각각 `player1`, `player2`, `player3`입니다.

## 자동 테스트 및 종료

```sh
docker compose exec demo bash ../docker/verify.sh       # SSO 및 접근 권한 테스트 (예시 경기가 있으면 player1 보관함에 저장)
docker compose exec demo node ../docker/hand.mjs --play # 한 판 자동 진행 (대기 중이거나 진행 중인 경기가 없을 때)
```

`docker compose down`으로 종료한 뒤 다시 실행하면 경기 기록과 보관함이 초기화됩니다.
