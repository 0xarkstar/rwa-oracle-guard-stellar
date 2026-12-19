# Stellar 테스트넷 데모

저장소 루트에서 npm으로 실행한다. `@stellar/stellar-sdk` 17.5.0의 Node 요구 버전은 22.12.0 이상이다. Node 20은 이 SDK 버전의 지원 범위에서 벗어난다. 별도 빌드 없이 `tsx`가 TypeScript를 실행한다.

```sh
npm --prefix scripts ci
npm --prefix scripts run bootstrap
npm --prefix scripts run --silent snapshot
```

## 생성되는 데이터

- `bootstrap`은 Stellar 테스트넷에서만 동작한다. 처음 실행하면 역할별 키 7개를 로컬 `.keys/testnet.json`에 저장하고 Friendbot으로 없는 계정을 생성한다. 키 파일은 평문이며 Git에서 제외한다. 공유하거나 커밋하지 않는다.
- `deployments/testnet.json`에는 공개 주소, 자산과 SAC ID, 네트워크 및 외부 참조만 기록한다. **`status: prepared`는 주소만 계산한 상태**다. `npm --prefix scripts run bootstrap -- --prepare-only`로 서명과 네트워크 호출 없이 이 상태를 만들 수 있다. 이 모드는 기존 `deployed` 파일을 덮어쓰지 않는다.
- 일반 `bootstrap`은 테스트넷 트랜잭션을 서명·제출하고 해시를 출력한다. 두 SAC가 확인되면 `status: deployed`를 기록한다. 키가 없는 새 체크아웃에서 실행하면 고유한 발행자와 SAC ID를 가진 새 데모가 생성된다. 같은 데모를 재사용하려면 로컬 키 파일을 유지한다.
- `snapshot`은 공개 설정과 Horizon만 읽는다. 준비 단계에서 데모 거래 조회가 404이면 `unissued`를 표시한다. CETES/XLM은 Etherfuse 샌드박스의 실제 테스트넷 풀을 조회한다. 외부 오라클 주소는 참조용이며 이 명령은 오라클 가격을 조회하지 않는다.

## 모의 자산과 시장

`tUSTRY`는 미국 국채 펀드를 모사한 토큰이고 `tUSDC`는 모의 달러다. 둘 다 실물 담보나 상환 가치가 없다. 같은 발행자의 계정 데이터에 코드별로 Mock 설명을 기록하고 홈 도메인은 설정하지 않는다. 발행자가 AUTH_REVOCABLE과 AUTH_CLAWBACK_ENABLED를 켜고 AUTH_REQUIRED를 끈 후 신뢰선을 만든다. distributor는 각 자산 10,000개, 그 외 발행자를 제외한 역할은 각각 100개를 받는다.

marketMaker는 0.98과 0.99에 매수, 1.01과 1.02에 매도 호가를 각각 5 tUSTRY씩 낸다. trader가 두 번 교환하면 초기 거래량은 2 tUSDC다.

발행자 설정, 역할별 신뢰선, 자산 지급, 호가, 교환, 완료 표시 순으로 각각 별도 트랜잭션을 제출하고 확인한다. 재실행 시 기존 신뢰선과 SAC를 건너뛴다. 신뢰선이 없거나 잔액이 0인 자산만 초기 수량을 지급하므로 전액을 쓴 계정도 다시 지급받는다. 완료 표시가 없으면 Horizon에서 marketMaker와 trader가 제출한 성공 트랜잭션의 메모로 호가와 교환 여부를 확인한다. 완료 표시가 있으면 시장을 다시 만들지 않는다. 이후 소진된 호가나 24시간이 지난 거래도 자동 보충하지 않는다. 중간에 실패하면 오류 단계와 RPC 상태를 확인하고 같은 키로 재실행한다.

## 스냅샷 해석

`src/market.ts`의 `getMarketSnapshot(horizon, base, counter, windowSecs, nowSecs)`와 `getPoolSnapshot`은 같은 인자를 받는다. 앞 세 인자는 SDK의 `Horizon.Server`, `Asset`, `Asset`이고 시간은 초 단위다. CLI는 최근 86,400초를 사용한다.

- 두 시각 경계를 포함한다. 거래 건수는 체결 레코드 수이고 고유 거래자는 양쪽 계정의 합집합이다. 풀 ID는 제외한다. 풀 조회는 해당 풀에서 발생한 거래만 센다.
- `volume24hUsd`와 `depthUsd`는 소수점 7자리의 **상대 자산 수량**이다. CETES/XLM의 거래량 단위는 XLM이며 달러 환산을 하지 않는다.
- 호가창은 Horizon이 반환하는 매수·매도 각 최대 200개 가격대를 사용한다. 최우선 매수·매도 호가의 중간값에서 ±2% 이내인 매수 금액과 매도 수량 × 가격을 합산한다. 매도 금액은 가격대별로 소수점 7자리 아래를 버린다. 한쪽이 비면 그 호가는 `null`이고 중간값을 정할 수 없어 깊이는 0이다.
- 풀은 호가 대신 양쪽 준비금, 수수료(bp), 수수료 적용 전 준비금 비율인 `spotPrice`를 반환한다. 유동성이 없으면 가격은 `null`이다.

## 오프라인 검증

```sh
npm --prefix scripts test
npm --prefix scripts run typecheck
```

Vitest는 Horizon 요청을 가로채 저장한 CETES/XLM 준비금과 경계 조건용 거래·호가 데이터를 사용한다. 초기화 테스트는 서명 전 트랜잭션과 재실행 동작을 확인한다. 실제 Friendbot 입금, 거래 제출과 SAC 배포는 이 테스트 범위에 포함되지 않는다.
