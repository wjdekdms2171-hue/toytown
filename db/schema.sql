-- ============================================================
-- 토이타운(Toytown) 백엔드 데이터베이스 스키마 (PostgreSQL)
-- ============================================================
-- 원본(monihouse) Cloudflare D1(SQLite) 백엔드를 프론트엔드 API 호출로부터
-- 역설계하여 재구성한 신규 스키마입니다. 원본 데이터와 완전히 분리된 새 DB.
--
-- 적용:  psql "$DATABASE_URL" -f db/schema.sql
-- (Vercel Postgres / Neon / Supabase 등 Postgres 콘솔 Query 탭에 붙여넣어도 됨)
-- ============================================================

-- 재실행 안전을 위해 순서 역순으로 정리 (개발 초기에만 사용; 운영 데이터가 있으면 주석 처리)
DROP TABLE IF EXISTS stockin_log CASCADE;
DROP TABLE IF EXISTS sale_log CASCADE;
DROP TABLE IF EXISTS credit_ledger CASCADE;
DROP TABLE IF EXISTS prepay_requests CASCADE;
DROP TABLE IF EXISTS shipment_requests CASCADE;
DROP TABLE IF EXISTS order_items CASCADE;
DROP TABLE IF EXISTS orders CASCADE;
DROP TABLE IF EXISTS ip_blacklist CASCADE;
DROP TABLE IF EXISTS products CASCADE;
DROP TABLE IF EXISTS members CASCADE;
DROP TABLE IF EXISTS admin_config CASCADE;
DROP SEQUENCE IF EXISTS queue_no_seq;

-- 순번(순서표) 카운터: 입금확정 시 하나씩 증가하며 부여 --------------------
CREATE SEQUENCE queue_no_seq START 1;

-- 회원(고객 계정) ----------------------------------------------------------
CREATE TABLE members (
  id              serial PRIMARY KEY,
  nickname        text NOT NULL UNIQUE,          -- 로그인 아이디(변경 불가)
  name            text,                           -- 이름(기본 입금자명)
  phone           text,
  address         text,
  password_hash   text NOT NULL,                  -- 서버에서 해시 저장(평문 미보관)
  auth_token      text,                           -- 세션 토큰(로그인 시 재발급)
  credit_balance  integer NOT NULL DEFAULT 0,     -- 적립금 잔액 = SUM(credit_ledger.amount)
  cum_baseline    integer NOT NULL DEFAULT 0,     -- 무료배송 누적기준 시드값
  cum_baseline_at timestamptz,                    -- 시드 설정 시각(이후 확정주문만 누적)
  admin_memo      text,                           -- 관리자 메모
  joined_at       timestamptz NOT NULL DEFAULT now(),
  last_login      timestamptz,
  last_login_ip   text,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- 상품(카탈로그 + 재고 마스터) --------------------------------------------
CREATE TABLE products (
  id                serial PRIMARY KEY,
  name              text NOT NULL UNIQUE,
  price             integer NOT NULL DEFAULT 0,
  stock_qty         integer NOT NULL DEFAULT 0,
  safety_stock      integer NOT NULL DEFAULT 0,   -- lowStock = stock_qty <= safety_stock (파생)
  cost              numeric(12,2) NOT NULL DEFAULT 0, -- 이동평균원가(KRW)
  full_box_units    integer NOT NULL DEFAULT 0,    -- 풀박스 단위 수량
  loose_box_units   integer NOT NULL DEFAULT 0,    -- 낱박스 단위 수량
  incoming_soon     boolean NOT NULL DEFAULT false,-- 입고예정(공개목록에서 숨김)
  is_event          boolean NOT NULL DEFAULT false,
  is_new            boolean NOT NULL DEFAULT false,
  is_not_sample     boolean NOT NULL DEFAULT false,-- isSample = (stock_qty=1 AND NOT is_not_sample) (파생)
  photo_url         text,                          -- 다중 이미지 URL을 콤마로 join
  sort_order        integer,
  last_stockin_date timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- 주문 헤더 ---------------------------------------------------------------
CREATE TABLE orders (
  id                       serial PRIMARY KEY,
  order_no                 text NOT NULL UNIQUE,   -- 외부 식별자(프론트가 주고받는 orderNo)
  member_id                integer REFERENCES members(id),
  nickname                 text NOT NULL,          -- 관리자 표시용 비정규화
  depositor                text,
  phone                    text,
  total_amount             integer NOT NULL DEFAULT 0,
  credit_used              integer NOT NULL DEFAULT 0,
  due_amount               integer NOT NULL DEFAULT 0,
  confirmed                boolean NOT NULL DEFAULT false, -- 입금확정 여부(권위 값)
  confirmed_at             timestamptz,
  queue_no                 integer,                -- 확정 시 queue_no_seq에서 부여
  auto_confirmed_by_credit boolean NOT NULL DEFAULT false, -- 적립금 전액결제 자동확정
  opened                   boolean NOT NULL DEFAULT false, -- 개봉완료(공개 순서표에서 제외)
  opened_time              timestamptz,
  needs_cash_receipt       boolean NOT NULL DEFAULT false, -- total>=100000 시 true
  cash_receipt_issued      boolean NOT NULL DEFAULT false,
  is_proxy                 boolean NOT NULL DEFAULT false, -- 관리자 대리주문
  -- 양도(재판매) 상태머신 ------------------------------------------------
  transfer_status          text,                   -- 양도중/구매중/양도완료/재뽑기완료/주문취소/NULL
  transfer_price           integer,
  original_price           integer,                -- 할인 취소선 표시용
  transfer_buyer_nickname  text,
  transfer_buyer_member_id integer REFERENCES members(id),
  transfer_registered_at   timestamptz,
  transfer_photo_url       text,
  source_order_no          text,                   -- 양도구매 주문이 판매자 주문을 참조
  -- 공개 보드 노출 토글(resetQueueBoard/resetTransferBoard) --------------
  on_public_queue          boolean NOT NULL DEFAULT true,
  on_public_transfer       boolean NOT NULL DEFAULT false,
  created_at               timestamptz NOT NULL DEFAULT now()
);

-- 주문 품목 ---------------------------------------------------------------
CREATE TABLE order_items (
  id                serial PRIMARY KEY,
  order_id          integer NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id        integer REFERENCES products(id),
  product_name      text NOT NULL,
  purchase_type     text NOT NULL DEFAULT '개당',  -- 개당/풀박스/낱박스
  purchase_unit_qty integer NOT NULL DEFAULT 1,     -- 박스당 단위 수
  qty               integer NOT NULL,               -- 총 수량(사용자 표시값)
  unit_price        integer,
  amount            integer NOT NULL,               -- 품목 합계
  line_idx          integer
);

-- 적립금 원장(append-only) ------------------------------------------------
CREATE TABLE credit_ledger (
  id               serial PRIMARY KEY,
  member_id        integer NOT NULL REFERENCES members(id),
  type             text NOT NULL,                  -- 지급/차감/선입금적립/양도적립/사용/환불
  amount           integer NOT NULL,               -- 부호 있는 값(잔액=SUM)
  note             text,
  related_order_no text,                            -- orders.order_no 참조(느슨)
  created_by       text,
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- 출고요청 ----------------------------------------------------------------
CREATE TABLE shipment_requests (
  id                    serial PRIMARY KEY,        -- 프론트의 rowIndex
  member_id             integer REFERENCES members(id),
  nickname              text NOT NULL,
  phone                 text,
  address               text NOT NULL,
  ship_type             text NOT NULL,             -- 일반출고/일괄출고
  remote_area           boolean NOT NULL DEFAULT false, -- 도서산간
  shipping_fee          integer NOT NULL DEFAULT 0,
  cum_amount_at_request integer,
  customer_note         text,
  status                text NOT NULL DEFAULT '접수', -- 접수/발송완료
  fee_reminder          boolean NOT NULL DEFAULT false, -- 배송비 입금요청 팝업
  tracking_no           text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  shipped_at            timestamptz
);

-- 선입금(적립 충전) 요청 --------------------------------------------------
CREATE TABLE prepay_requests (
  id          serial PRIMARY KEY,                  -- 프론트의 rowIndex
  member_id   integer REFERENCES members(id),
  nickname    text NOT NULL,
  depositor   text,
  phone       text,
  amount      integer NOT NULL,
  status      text NOT NULL DEFAULT 'pending',     -- pending/approved/canceled
  created_at  timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz
);

-- 판매 로그(온라인 확정 + 오프라인 saleInput) ----------------------------
CREATE TABLE sale_log (
  id           serial PRIMARY KEY,
  product_id   integer REFERENCES products(id),
  name         text NOT NULL,
  qty          integer NOT NULL,
  price        integer NOT NULL,
  amount       integer NOT NULL,
  profit       integer NOT NULL,                   -- amount - qty*cost_at_sale
  cost_at_sale numeric(12,2),
  source       text,                               -- online/offline
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- 입고 로그 ---------------------------------------------------------------
CREATE TABLE stockin_log (
  id         serial PRIMARY KEY,
  product_id integer REFERENCES products(id),
  name       text NOT NULL,
  qty        integer NOT NULL,
  cny_price  numeric(12,2) NOT NULL,               -- 위안화 단가
  rate       numeric(12,4) NOT NULL,               -- 환율
  price_krw  integer NOT NULL,                      -- round(cny_price*rate)
  amount     integer NOT NULL,                      -- qty*price_krw
  created_at timestamptz NOT NULL DEFAULT now()
);

-- IP 블랙리스트(고객 대상 엔드포인트에만 적용) ---------------------------
CREATE TABLE ip_blacklist (
  id         serial PRIMARY KEY,
  ip         text NOT NULL UNIQUE,
  reason     text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 앱 설정(관리자 패스코드 등 단일 키-값) ---------------------------------
-- 참고: 실제 운영에선 ADMIN_PASSCODE를 이 테이블 대신 배포 플랫폼 환경변수로 두는 걸 권장.
CREATE TABLE admin_config (
  key   text PRIMARY KEY,
  value text
);

-- 인덱스 ------------------------------------------------------------------
CREATE INDEX idx_orders_member     ON orders(member_id);
CREATE INDEX idx_orders_confirmed  ON orders(confirmed);
CREATE INDEX idx_orders_queue      ON orders(queue_no);
CREATE INDEX idx_orders_transfer   ON orders(transfer_status);
CREATE INDEX idx_order_items_order ON order_items(order_id);
CREATE INDEX idx_credit_member     ON credit_ledger(member_id);
CREATE INDEX idx_shipreq_member    ON shipment_requests(member_id);
CREATE INDEX idx_shipreq_status    ON shipment_requests(status);
CREATE INDEX idx_prepay_status     ON prepay_requests(status);
CREATE INDEX idx_sale_created      ON sale_log(created_at);
CREATE INDEX idx_stockin_created   ON stockin_log(created_at);
