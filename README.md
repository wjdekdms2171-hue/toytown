# 토이타운 (Toytown)

인형 주문 사이트. **정적 프론트엔드 + Netlify Functions(서버리스 백엔드) + Neon Postgres(Netlify DB)** 구성으로,
프론트와 API가 같은 도메인에서 돌아가 CORS가 없습니다.

- 프론트엔드: 루트의 `*.html`, `style.css`, `config.js` (정적)
- 백엔드: `netlify/functions/api.js` (단일 함수가 `?action=` 로 라우팅)
- DB: PostgreSQL — `db/schema.sql`(스키마) + `db/seed.sql`(초기 데이터)

> 원본은 프론트=Netlify(정적), 백엔드=Cloudflare Worker + D1(SQLite)로 **분리**돼 있었는데,
> 이 버전은 **Netlify 한 곳(Functions + Neon Postgres)** 으로 통합했습니다.

---

## 배포 순서 (Netlify)

### 1) 저장소 올리기
이 폴더를 GitHub 저장소로 push 합니다. (`node_modules` 등은 `.gitignore` 처리됨)

### 2) Netlify 사이트 생성
Netlify → **Add new site → Import an existing project** → 위 GitHub 저장소 선택.
빌드 설정은 `netlify.toml` 에 이미 들어있어 그대로 두면 됩니다
(publish = 루트, functions = `netlify/functions`).

### 3) 데이터베이스(Netlify DB / Neon) 연결
사이트 대시보드 → **Integrations(또는 Extensions) → Netlify DB** 추가 → 프로비저닝하면
`NETLIFY_DATABASE_URL` 환경변수가 자동으로 사이트에 주입됩니다.
(별도 Neon 프로젝트를 직접 만들어 `NETLIFY_DATABASE_URL` 로 넣어도 됩니다.)

> 무료 플랜: Netlify Functions(월 125k 호출) + Neon 무료 티어로 충분합니다.

### 4) 스키마/시드 적용
Neon(또는 Netlify DB) 콘솔의 **SQL Editor** 에 아래 두 파일 내용을 차례로 붙여넣어 실행:
1. `db/schema.sql`  ← 테이블/시퀀스 생성
2. `db/seed.sql`    ← 관리자 패스코드 + 샘플 상품

로컬에서 `psql` 로 넣어도 됩니다:
```bash
psql "$NETLIFY_DATABASE_URL" -f db/schema.sql
psql "$NETLIFY_DATABASE_URL" -f db/seed.sql
```

### 5) 환경변수 설정
사이트 → **Site configuration → Environment variables**:

| 변수 | 값 | 비고 |
|------|-----|------|
| `NETLIFY_DATABASE_URL` | (Netlify DB가 자동 설정) | Postgres 연결 문자열 |
| `ADMIN_PASSCODE` | 원하는 관리자 비밀번호 | 미설정 시 기본값 `toytown-admin` |

### 6) 배포
저장소에 push 하면 자동 배포됩니다(또는 대시보드에서 **Trigger deploy**).
완료 후 `https://<사이트>.netlify.app/` 접속.

---

## 로컬 개발
```bash
npm install
netlify dev      # 프론트 + /api 함수 + 환경변수 로컬 실행
```
로컬에서도 `NETLIFY_DATABASE_URL`(또는 `DATABASE_URL`)이 필요합니다.

---

## 사용법

- **첫 계정**: 로그인 페이지(`login.html`)의 **회원가입**으로 만드세요. (시드된 계정 없음 — 비밀번호는 서버에서 해시 저장)
- **관리자**: `관리자.html` 접속 → `ADMIN_PASSCODE` 입력. (계정별 로그인이 아니라 단일 공용 패스코드 방식)
- **입금 계좌 안내**: `config.js` 의 `BANK_INFO` 에서 수정.

---

## API 개요 (`/api`, `?action=…`)

프론트는 GET `?action=X&...` 또는 POST `{action, ...}` 로 호출. 고객 인증은 `nickname/phone/authToken`,
관리자 인증은 `pass`(= `ADMIN_PASSCODE`).

| 분류 | action | 메서드 | 설명 |
|------|--------|--------|------|
| 인증 | login, signup, resetPassword | POST | 로그인/가입/비번재설정 |
| 회원 | myProfile, updateProfile | GET/POST | 내 정보 조회/수정 |
| 상품 | products | GET | 공개 상품목록 |
| 주문 | submitOrder, myOrders, cancelMyOrder | POST | 주문/내역/취소 |
| 적립 | creditBalance, creditHistory, requestPrepay | GET/POST | 적립금 잔액/내역/충전신청 |
| 배송 | myCumulativePurchase, submitShipmentRequest, myShipmentRequests | POST | 누적/출고요청/내역 |
| 양도 | transferList, purchaseTransfer, updateMyTransferPrice, uploadTransferPhoto | GET/POST | 양도 목록/구매/가격/사진 |
| 순서표 | queue, checkFeeReminder | GET/POST | 순번표/배송비 알림 |
| 관리자·주문 | orders, confirmedOrders, confirmOrder, adminCancelOrder, adminCancelConfirmedOrder, setCashReceiptIssued, setOrderOpened, resetQueueBoard, resetTransferBoard | GET/POST | 주문 관리 |
| 관리자·양도 | startTransferLine, updateTransferPrice, completeTransferCredit, completeTransferRedraw, revertTransferComplete, adminUploadTransferPhoto | POST | 양도 라인 관리 |
| 관리자·선입금 | prepayRequests, approvePrepay, cancelPrepay | GET/POST | 선입금 승인 |
| 관리자·상품 | productsAdmin, registerProduct, deleteProduct, adminSetStock, setIncomingSoon, stockIn, saleInput | GET/POST | 상품/재고/입출고 |
| 관리자·출고 | shipmentRequestsAdmin, shipOutRequest, setFeeReminder, adminProxyShipOut | POST | 출고 처리 |
| 관리자·회원 | adminMembersList, adminMembersFull, adminMemberDetail, adminFindMember, adminResetPassword, setMemberAdminMemo, adminAdjustCredit, setCumulativeBaseline, adminProxyOrder | GET/POST | 회원/적립/대리주문 |
| 관리자·대시보드 | dashboardStats, saleStockLog | GET | 통계/로그 |
| 관리자·차단 | adminBlacklistList, adminBlacklistAdd, adminBlacklistRemove | GET/POST | IP 블랙리스트 |

---

## 참고 / 구현 메모

- 비밀번호는 `crypto.scryptSync` 로 `salt:hash` 저장(평문 미보관). 세션은 `auth_token`(로그인마다 재발급).
- 순번(`queue_no`)은 Postgres 시퀀스 `queue_no_seq` 로 부여. 입금확정 시 재고 차감 + 판매로그 기록.
- 적립금은 `credit_ledger`(원장) + `members.credit_balance`(캐시)를 함께 갱신.
- 이미지 업로드(양도 사진/상품 사진)는 외부 스토리지 없이 **base64 data URI** 로 DB에 저장합니다.
  트래픽/용량이 커지면 S3/Cloudinary 등 외부 호스팅으로 교체 권장.
- neon HTTP 드라이버 특성상 다단계 갱신은 순차 실행(비트랜잭션)입니다. 동시성이 중요해지면
  `sql.transaction()` 으로 강화하세요.
