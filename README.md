# 토이타운 (Toytown)

인형 주문 사이트. **정적 프론트엔드 + Vercel Serverless Function(백엔드) + Neon Postgres** 구성으로,
프론트와 API가 같은 도메인에서 돌아가 CORS가 없습니다.

- 프론트엔드: 루트의 `*.html`, `style.css`, `config.js` (정적)
- 백엔드: `api/index.js` (단일 함수가 `?action=` 로 라우팅 → `/api`)
- DB: PostgreSQL — 테이블은 첫 요청 시 **자동 생성**(`api/index.js` 의 `ensureSchema`). `db/schema.sql`·`db/seed.sql` 은 참고/수동적용용.

> 원본은 프론트=Netlify(정적), 백엔드=Cloudflare Worker + D1(SQLite)로 **분리**돼 있었는데,
> 이 버전은 **Vercel 한 곳(Serverless Function + Neon Postgres)** 으로 통합했습니다.

---

## 배포 순서 (Vercel)

### 1) 저장소 올리기
이 폴더를 GitHub 저장소로 push 합니다. (`node_modules` 등은 `.gitignore` 처리됨)

### 2) Vercel 프로젝트 생성
Vercel → **Add New… → Project → Import** → 위 GitHub 저장소 선택 → **Deploy**.
`npm install` 과 `api/` 함수 빌드는 Vercel이 자동으로 처리합니다. (`vercel.json` 이미 포함)

### 3) 데이터베이스(Neon) 연결
프로젝트 → **Storage → Create Database → Neon** 선택 → 생성하면
`DATABASE_URL` / `POSTGRES_URL` 등 **연결 환경변수가 프로젝트에 자동 주입**됩니다.
(별도 Neon 프로젝트를 직접 만들어 `DATABASE_URL` 로 넣어도 됩니다 — pooled 연결 문자열 권장.)

> 스키마는 **직접 실행할 필요 없음** — 첫 요청 때 앱이 테이블+샘플상품을 자동 생성합니다.
> (원하면 `db/schema.sql`·`db/seed.sql` 을 Neon SQL Editor에 수동 실행해도 됩니다.)

### 3-1) 사진 저장소(Vercel Blob) 연결
프로젝트 → **Storage → Create Database → Blob** 선택 → 접근 방식은 **Public** 으로 만들고 이 프로젝트에 연결하면
`BLOB_STORE_ID`(또는 예전 방식의 `BLOB_READ_WRITE_TOKEN`)가 **자동 주입**됩니다. 연결 후 **Redeploy** 해야 적용됩니다.
- 상품 사진은 손님 화면에 그대로 보여야 하므로 **Private 저장소는 쓸 수 없습니다.**
- 연결되면 상품/양도 사진은 Blob 에 파일로 올라가고 DB에는 URL만 저장됩니다(상품 목록 응답이 가벼워짐).
- 연결 전에는 예전처럼 DB에 base64 로 저장됩니다(사이트는 정상 동작). 사진이 많아지면
  상품 목록 응답이 Vercel 한도(4.5MB)를 넘어 안 뜰 수 있으니 꼭 연결하세요.
- 연결 전에 올린 사진은 관리자 → **상품 등록/수정** 탭 상단의 **"사진 옮기기"** 버튼으로 Blob 에 옮길 수 있습니다.

### 4) 환경변수 설정
프로젝트 → **Settings → Environment Variables**:

| 변수 | 값 | 비고 |
|------|-----|------|
| `DATABASE_URL` | (Neon 연결 시 자동 설정) | Postgres 연결 문자열(pooled) |
| `ADMIN_PASSCODE` | 관리자 **초기** 비밀번호 | **필수** — 첫 실행 때 한 번만 사용. 이후 변경은 관리자 페이지에서 |
| `BLOB_STORE_ID` / `BLOB_READ_WRITE_TOKEN` | (Blob 연결 시 자동 설정) | 사진 저장소(Public). 없으면 사진을 DB에 저장 |
| `RESEND_API_KEY` | [Resend](https://resend.com) API 키 | 관리자 로그인 잠금 경고 메일 발송용 |
| `ADMIN_ALERT_EMAIL` | 경고 메일을 받을 주소 | Resend 가입 메일과 같아야 함(도메인 인증 전에는 본인 주소로만 발송 가능) |
| `ALERT_FROM_EMAIL` | (선택) 발신 주소 | 기본 `onboarding@resend.dev`. 도메인 인증 후 변경 |
| `SITE_URL` | (선택) 사이트 주소 | 메일의 잠금 풀기 링크에 사용. 기본은 Vercel 운영 도메인 |

#### 관리자 비밀번호 변경
- 관리자 페이지 로그인 → 우측 상단 **비밀번호 변경**. 바로 적용되며 재배포가 필요 없습니다.
- 한 번 저장된 뒤에는 `ADMIN_PASSCODE` 환경변수를 바꿔도 비밀번호가 바뀌지 않습니다.
- 비밀번호를 잊었을 때: Neon SQL Editor 에서 `DELETE FROM admin_config WHERE key = 'ADMIN_PASS_HASH';` 실행 후 **Redeploy** → `ADMIN_PASSCODE` 값으로 초기화됩니다.

#### 관리자 로그인 잠금
- 관리자 비밀번호를 **5회 연속** 틀리면 관리자 로그인이 잠기고 `ADMIN_ALERT_EMAIL` 로 보안 경고 메일이 발송됩니다.
- 잠긴 동안에는 올바른 비밀번호로도 로그인할 수 없고, 메일의 **잠금 풀기** 버튼을 눌러야 풀립니다.
- `RESEND_API_KEY`/`ADMIN_ALERT_EMAIL` 이 없거나 메일 발송에 실패한 경우에는 30분 뒤 자동으로 풀립니다.
- 메일을 못 받아 풀 수 없을 때: Neon SQL Editor 에서 `DELETE FROM admin_config WHERE key IN ('ADMIN_FAIL_COUNT','ADMIN_LOCK');`

### 5) 배포
저장소에 push 하면 자동 재배포됩니다(또는 대시보드에서 **Redeploy**).
완료 후 `https://<프로젝트>.vercel.app/` 접속. 첫 접속 시 테이블 자동 생성 → 회원가입/로그인 동작.

---

## 로컬 개발
```bash
npm install
npx vercel dev   # 프론트 + /api 함수 + 환경변수 로컬 실행
```
로컬에서도 `DATABASE_URL`(Neon pooled 문자열)과 `ADMIN_PASSCODE` 가 필요합니다.

---

## 사용법

- **첫 계정**: 로그인 페이지(`login.html`)의 **회원가입**으로 만드세요. (시드된 계정 없음 — 비밀번호는 서버에서 해시 저장)
- **관리자**: `/admin` 접속 → `ADMIN_PASSCODE` 입력. (계정별 로그인이 아니라 단일 공용 패스코드 방식)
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
