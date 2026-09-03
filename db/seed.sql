-- ============================================================
-- 토이타운 초기 시드 데이터
-- 적용:  db/schema.sql 실행 후 이 파일을 실행
--   psql "$DATABASE_URL" -f db/seed.sql
-- ============================================================

-- 관리자 패스코드는 여기서 넣지 않습니다(평문 저장 금지).
-- → 배포 환경변수 ADMIN_PASSCODE 를 설정하면, 앱(api.js)이 첫 요청 시 그 값을
--   scrypt 해시로 admin_config('ADMIN_PASSCODE_HASH') 에 자동 저장하고 검증에 사용합니다.
--   (env 미설정 시 관리자 로그인은 비활성)

-- 샘플 상품 (price = 개당 단가 KRW) ---------------------------------------
INSERT INTO products (name, price, stock_qty, safety_stock, cost, full_box_units, loose_box_units, is_new, is_event, photo_url) VALUES
  ('토이타운 곰인형',   12000, 30, 5, 6000, 12, 6, true,  false, ''),
  ('토이타운 토끼인형', 13000, 20, 5, 6500, 12, 6, false, true,  ''),
  ('토이타운 강아지인형',11000, 8,  5, 5500, 12, 6, false, false, ''),
  ('토이타운 고양이인형',15000, 1,  5, 7500, 12, 6, true,  false, '')
ON CONFLICT (name) DO NOTHING;

-- 회원(로그인 계정)은 시드하지 않습니다.
-- → 로그인 페이지(login.html)의 회원가입으로 테스트 계정을 직접 만드세요.
--   (비밀번호는 서버에서 해시되어 저장되므로 SQL로 직접 넣지 않습니다.)
