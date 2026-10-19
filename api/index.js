// ============================================================
// 토이타운 백엔드 API — 단일 Vercel Serverless Function (api/index.js → /api)
// ============================================================
// 프론트엔드(config.js)는 같은 도메인의 /api 로 호출한다.
//   - GET  : ?action=X&param=...        → req.query
//   - POST : JSON body {action, ...}    → req.body (Content-Type: text/plain, 문자열/Buffer 파싱)
// 인증(고객): nickname + phone + authToken (members.auth_token 대조)
// 인증(관리자): pass === ADMIN_PASSCODE (POST 본문으로만 받음, 5회 연속 실패 시 잠금)
//
// DB: Neon Postgres. 연결문자열은 DATABASE_URL/POSTGRES_URL(Vercel-Neon 자동주입) 등에서 읽는다.
// 참고: neon HTTP 드라이버는 대화형 트랜잭션을 쓰지 않으므로, 다단계 갱신은
//       순차 실행한다(이 규모에서는 충분). 필요 시 sql.transaction 으로 강화 가능.
// ============================================================

const { neon } = require('@neondatabase/serverless');
const crypto = require('crypto');

// DB 연결은 지연 초기화한다. 연결문자열이 없어도 모듈 로드 시 죽지 않고(=502 방지),
// 실제 쿼리 시점에 읽을 수 있는 에러를 던져 핸들러의 try/catch가 JSON 오류로 응답하게 한다.
const _DB_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.NETLIFY_DATABASE_URL || process.env.POSTGRES_PRISMA_URL || process.env.DATABASE_URL_UNPOOLED || process.env.POSTGRES_URL_NON_POOLING || process.env.NETLIFY_DATABASE_URL_UNPOOLED;
const sql = _DB_URL
  ? neon(_DB_URL)
  : function () {
      throw new Error('DB가 아직 연결되지 않았습니다. Vercel 프로젝트의 Storage 탭에서 Neon(Postgres) DB를 생성하면 DATABASE_URL 이 자동 주입됩니다. 그 후 재배포하면 테이블은 자동 생성됩니다.');
    };

// 관리자 비밀번호는 코드에 두지 않는다. 배포 시 Vercel 환경변수 ADMIN_PASSCODE 로 설정.
// - 실제 비밀번호는 admin_config 의 ADMIN_PASS_HASH(scrypt 해시)에 저장되고, 관리자 페이지에서 바꿀 수 있다.
// - env ADMIN_PASSCODE 는 "초기 비밀번호"다. 저장된 해시가 없을 때만 그 값으로 채운다(ensureSchema).
const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE || '';
const ADMIN_PASS_MIN_LEN = 4;
const ADMIN_MAX_FAILS = 5;          // 연속으로 이만큼 틀리면 관리자 로그인 잠금
const ADMIN_LOCK_FALLBACK_MIN = 30; // 경고 메일을 못 보낸 경우에만 적용되는 자동 해제 시간(분)
const FREE_SHIPPING_THRESHOLD = 100000;
const BASE_SHIPPING_FEE = 4000;
const REMOTE_AREA_FEE = 4000;
const CASH_RECEIPT_THRESHOLD = 100000;

// ---------- 공통 헬퍼 ----------
function ok(extra) { return Object.assign({ ok: true }, extra || {}); }
function fail(msg) { return { ok: false, error: msg || '오류가 발생했습니다.' }; }
function toNum(v) { const n = Number(v); return isNaN(n) ? 0 : n; }
function toBool(v) { return v === true || v === 'true' || v === 1 || v === '1'; }
function iso(v) { if (!v) return null; try { return new Date(v).toISOString(); } catch (e) { return String(v); } }
function maskPhone(p) { if (!p) return ''; return String(p).replace(/(\d{3})-?(\d{2})\d{2}-?(\d{4})/, '$1-$2**-$3'); }

function hashPassword(pw, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(String(pw), salt, 32).toString('hex');
  return salt + ':' + h;
}
function verifyPassword(pw, stored) {
  if (!stored || stored.indexOf(':') < 0) return false;
  const [salt, h] = stored.split(':');
  const cand = crypto.scryptSync(String(pw), salt, 32).toString('hex');
  try { return crypto.timingSafeEqual(Buffer.from(cand, 'hex'), Buffer.from(h, 'hex')); } catch (e) { return false; }
}
function newToken() { return crypto.randomBytes(24).toString('hex'); }

// ---------- 사진 저장소(Vercel Blob) ----------
// 사진을 base64 data URL 로 DB에 넣으면 상품 목록 응답이 커져서 Vercel 응답 한도(4.5MB)에
// 걸린다. Vercel Blob 저장소가 연결돼 있으면 파일로 올리고 DB에는 URL만 저장한다.
// 아직 연결 전이면 사이트가 멈추지 않도록 예전처럼 data URL 로 저장한다.
// 연결 시 Vercel 이 주입하는 값은 BLOB_STORE_ID(OIDC 방식, 최근 기본) 또는 BLOB_READ_WRITE_TOKEN(예전 방식)이다.
// 저장소는 Public 이 가장 간단하다(사진 URL 을 브라우저가 바로 연다). Private 저장소가 연결돼 있으면
// 사진 URL 을 브라우저가 직접 못 여므로, 응답을 내보낼 때 /api?action=photo 주소로 바꿔 이 함수가 대신 전달한다.
// 저장소 종류는 환경변수 BLOB_ACCESS(public|private)로 지정할 수 있고, 없으면 업로드 오류를 보고 자동으로 맞춘다.
let _blobLib = null;
function blobLib() { if (!_blobLib) _blobLib = require('@vercel/blob'); return _blobLib; }
function blobEnabled() { return !!(process.env.BLOB_STORE_ID || process.env.BLOB_READ_WRITE_TOKEN); }
let _blobAccess = /^(public|private)$/.test(process.env.BLOB_ACCESS || '') ? process.env.BLOB_ACCESS : 'public';
const PHOTO_MIMES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const BLOB_URL_RE = /^https:\/\/[^/]+\.blob\.vercel-storage\.com\//;
const PRIVATE_BLOB_URL_RE = /https:\/\/[^/",\s]+\.private\.blob\.vercel-storage\.com\/([^",\s?#]+)/g;
const PHOTO_PATH_RE = /^(products|transfers)\/[A-Za-z0-9._-]+$/;

// 여러 장은 콤마로 이어 저장한다. data URL 안에도 콤마가 있으므로 다음 URL 시작 지점에서만 자른다.
function splitPhotoUrls(v) {
  return String(v || '').split(/,(?=\s*(?:data:|https?:))/).map((x) => x.trim()).filter(Boolean);
}

async function storePhoto(base64, mime, folder) {
  if (!PHOTO_MIMES[mime]) mime = 'image/jpeg';
  if (!blobEnabled()) return 'data:' + mime + ';base64,' + base64;
  const body = Buffer.from(String(base64), 'base64');
  const upload = (access) => blobLib().put(folder + '/photo.' + PHOTO_MIMES[mime], body,
    { access, contentType: mime, addRandomSuffix: true });
  try {
    return (await upload(_blobAccess)).url;
  } catch (e) {
    // 저장소 종류와 access 가 어긋나면("Cannot use public access on a private store" 등) 반대로 한 번 더 시도한다.
    const m = String((e && e.message) || '');
    const other = /private store/i.test(m) ? 'private' : /public store/i.test(m) ? 'public' : null;
    if (!other || other === _blobAccess) throw e;
    _blobAccess = other;
    return (await upload(other)).url;
  }
}

// Private 저장소의 사진 URL 을 브라우저가 열 수 있는 /api?action=photo 주소로 바꾼다.
// 프론트는 "https:" 로 시작하는 지점에서 여러 장을 나누므로 절대 주소로 만든다.
function exposePhotoUrls(obj, req) {
  const s = JSON.stringify(obj);
  if (s.indexOf('.private.blob.vercel-storage.com') < 0) return obj;
  const h = (req && req.headers) || {};
  const host = String(h['x-forwarded-host'] || h.host || '').split(',')[0].trim();
  const proto = String(h['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const base = (host ? proto + '://' + host : '') + '/api?action=photo&p=';
  return JSON.parse(s.replace(PRIVATE_BLOB_URL_RE, (_, path) => base + encodeURIComponent(path)));
}

// GET /api?action=photo&p=products/photo-xxxx.jpg — Private 저장소 사진을 대신 읽어 보낸다.
// 파일명에 무작위 꼬리가 붙어 내용이 바뀌지 않으므로 CDN 에 오래 캐시해 함수 호출을 줄인다.
async function servePhoto(req, res, path) {
  if (!blobEnabled() || !PHOTO_PATH_RE.test(String(path || ''))) return res.status(404).end();
  const r = await blobLib().get(path, { access: 'private' });
  if (!r || r.statusCode !== 200) return res.status(404).end();
  const buf = Buffer.from(await new Response(r.stream).arrayBuffer());
  res.setHeader('Content-Type', r.blob.contentType || 'application/octet-stream');
  res.setHeader('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
  return res.status(200).send(buf);
}

async function storeDataUrl(url, folder) {
  const mt = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  if (!mt) return url;
  return storePhoto(mt[2], mt[1], folder);
}

// 교체/삭제된 사진 파일 정리. 실패해도 본 작업은 이미 끝났으므로 조용히 넘어간다.
async function deleteBlobPhotos(urls) {
  const targets = urls.filter((u) => BLOB_URL_RE.test(u));
  if (!targets.length || !blobEnabled()) return;
  try { await blobLib().del(targets); } catch (e) { console.warn('blob 삭제 실패', e && e.message); }
}

function genOrderNo() {
  const d = new Date();
  const p = (n, w) => String(n).padStart(w || 2, '0');
  const stamp = d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  return 'T' + stamp + p(Math.floor(Math.random() * 1000), 3);
}

function readParams(req) {
  if (req.method === 'GET') return req.query || {};
  let b = req.body;
  if (b == null || b === '') return {};
  if (typeof b === 'string') { try { return JSON.parse(b); } catch (e) { return {}; } }
  if (Buffer.isBuffer(b)) { try { return JSON.parse(b.toString('utf8')); } catch (e) { return {}; } }
  return b;
}
function clientIp(req) {
  const h = (req && req.headers) || {};
  return ((h['x-forwarded-for'] || '').split(',')[0] || h['x-real-ip'] || '').trim();
}

// ---------- 인증 ----------
async function authMember(p) {
  if (!p || !p.nickname || !p.phone || !p.authToken) return null;
  const r = await sql`SELECT * FROM members WHERE nickname=${p.nickname} AND phone=${p.phone} AND auth_token=${p.authToken} LIMIT 1`;
  return r[0] || null;
}
// 관리자 인증은 요청 진입부(adminGate)에서 한 번만 수행하고, 통과한 요청에만 표식을 남긴다.
// (Symbol 키라 요청 JSON/쿼리로는 위조할 수 없다.) 각 핸들러는 isAdmin 으로 표식만 확인한다.
const ADMIN_OK = Symbol('adminOk');
function isAdmin(p) { return !!(p && p[ADMIN_OK]); }
function adminPassMatches(pass, hash) {
  if (hash) return verifyPassword(String(pass), hash);
  return !!ADMIN_PASSCODE && String(pass) === ADMIN_PASSCODE; // 저장된 해시가 아직 없을 때만 env 초기값과 비교
}

// ---------- 관리자 로그인 잠금 ----------
// 비밀번호를 ADMIN_MAX_FAILS 회 연속으로 틀리면 관리자 로그인을 잠그고 보안 경고 메일을 보낸다.
// 잠긴 동안에는 올바른 비밀번호도 거부되며, 메일의 [잠금 풀기] 버튼(adminUnlock)으로만 풀린다.
// 상태는 admin_config 에 저장: ADMIN_FAIL_COUNT(연속 실패 횟수), ADMIN_LOCK({at, mailed, tokenHash}).
// 비밀번호 해시도 매 요청 DB 에서 읽는다 (비밀번호를 바꾸면 모든 서버 인스턴스에 즉시 반영되도록).
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

async function clearAdminLock() {
  await sql`DELETE FROM admin_config WHERE key IN ('ADMIN_FAIL_COUNT', 'ADMIN_LOCK')`;
}

async function readAdminLockState() {
  const rows = await sql`SELECT key, value FROM admin_config WHERE key IN ('ADMIN_FAIL_COUNT', 'ADMIN_LOCK', 'ADMIN_PASS_HASH')`;
  let fails = 0, lock = null, hash = null;
  for (const r of rows) {
    if (r.key === 'ADMIN_FAIL_COUNT') fails = toNum(r.value);
    else if (r.key === 'ADMIN_PASS_HASH') hash = r.value;
    else { try { lock = JSON.parse(r.value); } catch (e) { lock = null; } }
  }
  // 메일을 보내지 못한 잠금은 풀 방법이 없으므로 일정 시간이 지나면 자동으로 해제한다.
  if (lock && !lock.mailed && Date.now() - new Date(lock.at).getTime() > ADMIN_LOCK_FALLBACK_MIN * 60000) {
    await clearAdminLock();
    return { fails: 0, lock: null, hash };
  }
  return { fails, lock, hash };
}

function adminLockedResponse(lock) {
  const how = lock && lock.mailed
    ? '보안 경고 메일의 [잠금 풀기] 버튼을 눌러주세요.'
    : ADMIN_LOCK_FALLBACK_MIN + '분 뒤에 다시 시도해주세요.';
  return Object.assign(fail('비밀번호를 ' + ADMIN_MAX_FAILS + '회 틀려 관리자 로그인이 잠겼습니다. ' + how), { locked: true });
}

function siteUrl(req) {
  if (process.env.SITE_URL) return process.env.SITE_URL.replace(/\/+$/, '');
  return 'https://' + (process.env.VERCEL_PROJECT_PRODUCTION_URL || (req.headers && req.headers.host) || '');
}

// Resend(https://resend.com) REST API 로 발송. 환경변수가 없거나 발송에 실패하면 false.
async function sendAdminLockMail(token, req) {
  const key = process.env.RESEND_API_KEY;
  const to = process.env.ADMIN_ALERT_EMAIL;
  if (!key || !to) return false;
  const link = siteUrl(req) + '/admin?unlock=' + token;
  const when = new Date().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
  const ip = (clientIp(req) || '알 수 없음').replace(/[^0-9a-fA-F.:가-힣 ]/g, '');
  const html =
    '<div style="font-family:sans-serif;font-size:15px;line-height:1.6;color:#222;">' +
    '<h2 style="margin:0 0 12px;">관리자 페이지 로그인이 잠겼습니다</h2>' +
    '<p>관리자 비밀번호를 ' + ADMIN_MAX_FAILS + '회 연속으로 틀려 관리자 로그인을 잠갔습니다.</p>' +
    '<p>시각: ' + when + '<br>접속 IP: ' + ip + '</p>' +
    '<p>본인이 시도한 것이 맞다면 아래 버튼으로 잠금을 풀어주세요. 잠금을 풀기 전에는 올바른 비밀번호로도 로그인할 수 없습니다.</p>' +
    '<p><a href="' + link + '" style="display:inline-block;padding:12px 22px;background:#8E6FD8;color:#fff;border-radius:8px;text-decoration:none;font-weight:bold;">잠금 풀기</a></p>' +
    '<p style="color:#666;font-size:13px;">본인이 시도한 것이 아니라면 누군가 비밀번호를 추측하고 있는 것입니다. 잠금을 푼 뒤 관리자 비밀번호를 바꾸는 것을 권장합니다.</p>' +
    '</div>';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: process.env.ALERT_FROM_EMAIL || 'Toytown <onboarding@resend.dev>',
        to: [to],
        subject: '[토이타운] 관리자 페이지 로그인이 잠겼습니다',
        html
      }),
      signal: ctrl.signal
    });
    return r.ok;
  } catch (e) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function lockAdmin(req) {
  const token = crypto.randomBytes(32).toString('hex');
  const lock = { at: new Date().toISOString(), mailed: false, tokenHash: sha256(token) };
  // DO NOTHING: 여러 요청이 동시에 한도를 넘겨도 잠금과 메일은 한 번만 만든다.
  const ins = await sql`INSERT INTO admin_config(key, value) VALUES ('ADMIN_LOCK', ${JSON.stringify(lock)})
                        ON CONFLICT (key) DO NOTHING RETURNING key`;
  if (!ins.length) return (await readAdminLockState()).lock || lock;
  lock.mailed = await sendAdminLockMail(token, req);
  if (lock.mailed) await sql`UPDATE admin_config SET value=${JSON.stringify(lock)} WHERE key='ADMIN_LOCK'`;
  return lock;
}

// pass 가 실린 요청(=관리자 요청)을 검사한다. 거부할 때는 응답 객체를, 통과/해당없음이면 null 을 돌려준다.
async function adminGate(p, req) {
  if (!p || !p.pass) return null;
  // 비밀번호가 주소(쿼리스트링)에 남지 않도록 관리자 요청은 POST 본문으로만 받는다.
  if (req.method !== 'POST') return fail('관리자 요청 방식이 변경되었습니다. 페이지를 새로고침한 뒤 다시 시도해주세요.');
  const st = await readAdminLockState();
  if (st.lock) return adminLockedResponse(st.lock);
  if (adminPassMatches(p.pass, st.hash)) {
    if (st.fails > 0) await sql`DELETE FROM admin_config WHERE key='ADMIN_FAIL_COUNT'`;
    p[ADMIN_OK] = true;
    return null;
  }
  const r = await sql`INSERT INTO admin_config(key, value) VALUES ('ADMIN_FAIL_COUNT', '1')
                      ON CONFLICT (key) DO UPDATE SET value = (admin_config.value::int + 1)::text RETURNING value`;
  const fails = toNum(r[0].value);
  if (fails < ADMIN_MAX_FAILS) {
    return Object.assign(fail('비밀번호가 틀렸습니다. (' + fails + '/' + ADMIN_MAX_FAILS + '회 실패, ' + ADMIN_MAX_FAILS + '회 틀리면 잠깁니다)'), { authFailed: true });
  }
  return adminLockedResponse(await lockAdmin(req));
}
async function isBlacklisted(event) {
  const ip = clientIp(event);
  if (!ip) return false;
  const r = await sql`SELECT 1 FROM ip_blacklist WHERE ip=${ip} LIMIT 1`;
  return r.length > 0;
}

// ---------- 도메인 헬퍼 ----------
async function addCredit(memberId, type, amount, note, orderNo, by) {
  await sql`INSERT INTO credit_ledger (member_id, type, amount, note, related_order_no, created_by)
            VALUES (${memberId}, ${type}, ${amount}, ${note || null}, ${orderNo || null}, ${by || null})`;
  const r = await sql`UPDATE members SET credit_balance = credit_balance + ${amount}, updated_at=now()
                      WHERE id=${memberId} RETURNING credit_balance`;
  return r[0] ? r[0].credit_balance : 0;
}

// 적립금 사용(차감): 잔액이 충분할 때만 조건부로 차감한다. 동시 주문 두 건이 같은 잔액을
// 이중으로 쓰지 못하게 하려는 것. 잔액 부족이면 null.
async function useCredit(memberId, amount, note, orderNo, by) {
  const r = await sql`UPDATE members SET credit_balance = credit_balance - ${amount}, updated_at=now()
                      WHERE id=${memberId} AND credit_balance >= ${amount} RETURNING credit_balance`;
  if (!r.length) return null;
  await sql`INSERT INTO credit_ledger (member_id, type, amount, note, related_order_no, created_by)
            VALUES (${memberId}, '사용', ${-amount}, ${note || null}, ${orderNo || null}, ${by || null})`;
  return r[0].credit_balance;
}

async function cumulativeOf(memberId) {
  const m = (await sql`SELECT cum_baseline, cum_baseline_at FROM members WHERE id=${memberId}`)[0];
  if (!m) return 0;
  let s;
  if (m.cum_baseline_at) {
    s = await sql`SELECT COALESCE(SUM(total_amount),0) AS s FROM orders
                  WHERE member_id=${memberId} AND confirmed=true AND confirmed_at >= ${m.cum_baseline_at}
                  AND (transfer_status IS DISTINCT FROM '주문취소')`;
  } else {
    s = await sql`SELECT COALESCE(SUM(total_amount),0) AS s FROM orders
                  WHERE member_id=${memberId} AND confirmed=true AND (transfer_status IS DISTINCT FROM '주문취소')`;
  }
  return toNum(m.cum_baseline) + toNum(s[0].s);
}

async function itemsByOrder(ids) {
  const map = {};
  ids.forEach((id) => { map[id] = []; });
  if (ids.length) {
    const rows = await sql`SELECT * FROM order_items WHERE order_id = ANY(${ids}) ORDER BY line_idx NULLS LAST, id`;
    for (const r of rows) { (map[r.order_id] = map[r.order_id] || []).push(r); }
  }
  return map;
}

// 주문 확정(입금확정/자동확정 공통): 순번 부여 + 재고 차감 + 판매로그 기록
async function confirmInternal(order, auto) {
  if (order.confirmed) return order.queue_no;
  // confirmed=false 조건부 갱신: 입금확정 버튼 연타/동시 요청이 와도 한 번만 확정(재고 이중 차감 방지)
  const upd = await sql`UPDATE orders SET confirmed=true, confirmed_at=now(), queue_no=nextval('queue_no_seq'), auto_confirmed_by_credit=${!!auto}
            WHERE id=${order.id} AND confirmed=false RETURNING queue_no`;
  if (!upd.length) {
    const cur = (await sql`SELECT queue_no FROM orders WHERE id=${order.id}`)[0];
    return cur ? cur.queue_no : null;
  }
  const q = toNum(upd[0].queue_no);
  // 양도구매 주문은 원주문 확정 때 이미 재고/매출이 반영됐으므로 다시 반영하지 않는다.
  // 대신 구매자 입금이 확인된 것이므로 원 양도건을 양도완료로 바꾸고 양도자에게 양도가를 적립한다.
  if (order.source_order_no) {
    const src = (await sql`UPDATE orders SET transfer_status='양도완료' WHERE order_no=${order.source_order_no} AND transfer_status='구매중'
                           RETURNING member_id, order_no, transfer_price`)[0];
    if (src && src.member_id) await addCredit(src.member_id, '양도적립', toNum(src.transfer_price), '양도완료 ' + src.order_no, src.order_no, auto ? 'system' : 'admin');
    return q;
  }
  const items = await sql`SELECT * FROM order_items WHERE order_id=${order.id}`;
  for (const it of items) {
    const prod = (await sql`SELECT * FROM products WHERE name=${it.product_name} LIMIT 1`)[0];
    const cost = prod ? toNum(prod.cost) : 0;
    if (prod) await sql`UPDATE products SET stock_qty = stock_qty - ${it.qty}, updated_at=now() WHERE id=${prod.id}`;
    const profit = Math.round(toNum(it.amount) - it.qty * cost);
    await sql`INSERT INTO sale_log (product_id, name, qty, price, amount, profit, cost_at_sale, source)
              VALUES (${prod ? prod.id : null}, ${it.product_name}, ${it.qty}, ${toNum(it.unit_price)}, ${toNum(it.amount)}, ${profit}, ${cost}, 'online')`;
  }
  return q;
}

// 확정주문 취소 되돌리기: 재고 복구 + 판매로그 상쇄(간단화: 음수 로그)
async function reverseConfirmed(order) {
  if (order.source_order_no) return; // 양도구매 주문은 확정 시 재고/매출을 반영하지 않았다
  const items = await sql`SELECT * FROM order_items WHERE order_id=${order.id}`;
  for (const it of items) {
    const prod = (await sql`SELECT * FROM products WHERE name=${it.product_name} LIMIT 1`)[0];
    if (prod) await sql`UPDATE products SET stock_qty = stock_qty + ${it.qty}, updated_at=now() WHERE id=${prod.id}`;
    // 확정 때 남긴 판매로그를 음수 로그로 상쇄(대시보드 매출/이익이 취소분만큼 부풀지 않도록)
    const sold = (await sql`SELECT cost_at_sale, profit FROM sale_log WHERE name=${it.product_name} AND qty=${it.qty} AND amount=${toNum(it.amount)} AND source='online'
                           AND created_at >= ${order.confirmed_at || order.created_at} ORDER BY id LIMIT 1`)[0];
    const profit = sold ? toNum(sold.profit) : Math.round(toNum(it.amount) - it.qty * (prod ? toNum(prod.cost) : 0));
    await sql`INSERT INTO sale_log (product_id, name, qty, price, amount, profit, cost_at_sale, source)
              VALUES (${prod ? prod.id : null}, ${it.product_name}, ${-it.qty}, ${toNum(it.unit_price)}, ${-toNum(it.amount)}, ${-profit}, ${sold ? sold.cost_at_sale : null}, 'cancel')`;
  }
}

// 양도구매 주문이 취소되면 원 양도건을 다시 '양도중'으로 되돌려 다른 사람이 살 수 있게 한다.
async function releaseTransferSource(order) {
  if (!order.source_order_no) return;
  await sql`UPDATE orders SET transfer_status='양도중', transfer_buyer_nickname=NULL, transfer_buyer_member_id=NULL
            WHERE order_no=${order.source_order_no} AND transfer_status='구매중'`;
}

// 상품 단위수(개당/풀박스/낱박스) → 낱개 환산 수량
function unitsPer(purchaseType, prod) {
  if (purchaseType === '풀박스') return Math.max(1, toNum(prod.full_box_units) || 1);
  if (purchaseType === '낱박스') return Math.max(1, toNum(prod.loose_box_units) || 1);
  return 1; // 개당
}

// 상품 매퍼(공개 목록)
function mapPublicProduct(p) {
  return {
    name: p.name,
    price: toNum(p.price),
    photoUrl: p.photo_url || '',
    inStock: toNum(p.stock_qty) > 0,
    stockQty: toNum(p.stock_qty),
    isSample: toNum(p.stock_qty) === 1 && !p.is_not_sample,
    isEvent: !!p.is_event,
    isNew: !!p.is_new,
    incomingSoon: !!p.incoming_soon,
    fullBoxUnits: toNum(p.full_box_units),
    looseBoxUnits: toNum(p.loose_box_units)
  };
}

// ============================================================
//  액션 핸들러
// ============================================================
const handlers = {
  // ---------------- 인증/회원 ----------------
  async login(p, req) {
    const m = (await sql`SELECT * FROM members WHERE nickname=${p.nickname} LIMIT 1`)[0];
    if (!m || !verifyPassword(p.password, m.password_hash)) return fail('아이디 또는 비밀번호가 올바르지 않습니다.');
    const tok = newToken();
    await sql`UPDATE members SET auth_token=${tok}, last_login=now(), last_login_ip=${clientIp(req) || null} WHERE id=${m.id}`;
    return ok({ nickname: m.nickname, phone: m.phone, authToken: tok, name: m.name || '' });
  },

  async signup(p) {
    if (!p.nickname || !p.password || !p.phone) return fail('필수 정보를 입력해주세요.');
    const dup = await sql`SELECT 1 FROM members WHERE nickname=${p.nickname} LIMIT 1`;
    if (dup.length) return fail('이미 사용 중인 닉네임입니다.');
    const tok = newToken();
    const r = await sql`INSERT INTO members (nickname, name, phone, address, password_hash, auth_token, last_login)
                        VALUES (${p.nickname}, ${p.name || ''}, ${p.phone}, ${p.address || ''}, ${hashPassword(p.password)}, ${tok}, now())
                        RETURNING nickname, phone, name`;
    const m = r[0];
    return ok({ nickname: m.nickname, phone: m.phone, authToken: tok, name: m.name || '' });
  },

  async resetPassword(p) {
    const m = (await sql`SELECT * FROM members WHERE nickname=${p.nickname} AND name=${p.name} AND phone=${p.phone} LIMIT 1`)[0];
    if (!m) return fail('일치하는 회원 정보를 찾을 수 없습니다.');
    await sql`UPDATE members SET password_hash=${hashPassword(p.newPassword)}, auth_token=NULL WHERE id=${m.id}`;
    return ok();
  },

  async myProfile(p) {
    const m = await authMember(p);
    if (!m) return fail('로그인이 필요합니다.');
    return ok({ nickname: m.nickname, phone: m.phone, name: m.name || '', address: m.address || '' });
  },

  async updateProfile(p) {
    // updateProfile 은 apiPostAuth 가 아니라 raw apiPost 로 호출되며 phone 은 '새 전화번호'다.
    // 인증은 nickname + authToken 로 수행한다.
    if (!p.nickname || !p.authToken) return fail('로그인이 필요합니다.');
    const m = (await sql`SELECT * FROM members WHERE nickname=${p.nickname} AND auth_token=${p.authToken} LIMIT 1`)[0];
    if (!m) return fail('로그인이 필요합니다.');
    const tok = newToken();
    await sql`UPDATE members SET phone=${p.phone || m.phone}, name=${p.name != null ? p.name : m.name},
              address=${p.address != null ? p.address : m.address}, auth_token=${tok},
              password_hash=${p.newPassword ? hashPassword(p.newPassword) : m.password_hash}, updated_at=now()
              WHERE id=${m.id}`;
    return ok({ nickname: m.nickname, phone: p.phone || m.phone, authToken: tok, name: p.name != null ? p.name : (m.name || '') });
  },

  // ---------------- 상품(공개) ----------------
  async products() {
    const rows = await sql`SELECT * FROM products ORDER BY sort_order NULLS LAST, is_new DESC, id`;
    return ok({ products: rows.map(mapPublicProduct) });
  },

  // ---------------- 주문(고객) ----------------
  async submitOrder(p) {
    const m = await authMember(p);
    if (!m) return fail('로그인이 필요합니다.');
    const items = Array.isArray(p.items) ? p.items : [];
    if (!items.length) return fail('주문할 상품이 없습니다.');

    const lines = [];
    let subtotal = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const prod = (await sql`SELECT * FROM products WHERE name=${it.name} LIMIT 1`)[0];
      if (!prod) return fail('존재하지 않는 상품: ' + it.name);
      if (prod.incoming_soon || toNum(prod.price) <= 0) return fail('현재 주문할 수 없는 상품입니다: ' + prod.name);
      const per = unitsPer(it.purchaseType, prod);
      const boxes = Math.max(1, toNum(it.unitQty) || 1);
      const qty = boxes * per;
      if (qty > toNum(prod.stock_qty)) return fail('재고가 부족합니다: ' + prod.name + ' (남은 재고 ' + Math.max(0, toNum(prod.stock_qty)) + '개)');
      const amount = toNum(prod.price) * qty;
      subtotal += amount;
      lines.push({ product_id: prod.id, product_name: prod.name, purchase_type: it.purchaseType || '개당',
        purchase_unit_qty: per, qty: qty, unit_price: toNum(prod.price), amount: amount, line_idx: i });
    }

    const balance = toNum(m.credit_balance);
    const creditUsed = Math.max(0, Math.min(toNum(p.creditUsed), balance, subtotal));
    const dueAmount = subtotal - creditUsed;
    const orderNo = genOrderNo();
    const needsReceipt = subtotal >= CASH_RECEIPT_THRESHOLD;
    let newBalance = balance;
    if (creditUsed > 0) {
      newBalance = await useCredit(m.id, creditUsed, '주문 ' + orderNo, orderNo, m.nickname);
      if (newBalance == null) return fail('적립금 잔액이 부족합니다. 새로고침 후 다시 시도해주세요.');
    }

    const ins = await sql`INSERT INTO orders (order_no, member_id, nickname, depositor, phone, total_amount, credit_used, due_amount, needs_cash_receipt)
                          VALUES (${orderNo}, ${m.id}, ${m.nickname}, ${p.depositor || m.name || m.nickname}, ${m.phone},
                                  ${subtotal}, ${creditUsed}, ${dueAmount}, ${needsReceipt}) RETURNING *`;
    const order = ins[0];
    for (const ln of lines) {
      await sql`INSERT INTO order_items (order_id, product_id, product_name, purchase_type, purchase_unit_qty, qty, unit_price, amount, line_idx)
                VALUES (${order.id}, ${ln.product_id}, ${ln.product_name}, ${ln.purchase_type}, ${ln.purchase_unit_qty}, ${ln.qty}, ${ln.unit_price}, ${ln.amount}, ${ln.line_idx})`;
    }

    let queueNo = null;
    let autoConfirmed = false;
    if (dueAmount <= 0) { autoConfirmed = true; queueNo = await confirmInternal(order, true); }

    return ok({ orderNo, total: subtotal, dueAmount, creditUsed, autoConfirmed, queueNo, balance: newBalance });
  },

  async creditBalance(p) {
    const m = await authMember(p);
    if (!m) return fail('로그인이 필요합니다.');
    return ok({ balance: toNum(m.credit_balance) });
  },

  async creditHistory(p) {
    const m = await authMember(p);
    if (!m) return fail('로그인이 필요합니다.');
    const rows = await sql`SELECT * FROM credit_ledger WHERE member_id=${m.id} ORDER BY created_at DESC, id DESC`;
    return ok({ history: rows.map((r) => ({ type: r.type, amount: toNum(r.amount), orderNo: r.related_order_no || '', datetime: iso(r.created_at), note: r.note || '' })) });
  },

  async myOrders(p) {
    const m = await authMember(p);
    if (!m) return fail('로그인이 필요합니다.');
    const rows = await sql`SELECT * FROM orders WHERE member_id=${m.id} ORDER BY created_at DESC, id DESC`;
    const map = await itemsByOrder(rows.map((o) => o.id));
    return ok({ orders: rows.map((o) => ({
      orderNo: o.order_no, datetime: iso(o.created_at),
      items: (map[o.id] || []).map((it) => ({ name: it.product_name, qty: toNum(it.qty) })),
      total: toNum(o.total_amount), creditUsed: toNum(o.credit_used),
      confirmed: !!o.confirmed, opened: !!o.opened, queueNo: o.queue_no,
      transferStatus: o.transfer_status, transferPrice: o.transfer_price, transferPhotoUrl: o.transfer_photo_url || ''
    })) });
  },

  async cancelMyOrder(p) {
    const m = await authMember(p);
    if (!m) return fail('로그인이 필요합니다.');
    const o = (await sql`SELECT * FROM orders WHERE order_no=${p.orderNo} AND member_id=${m.id} LIMIT 1`)[0];
    if (!o) return fail('주문을 찾을 수 없습니다.');
    if (o.confirmed) return fail('이미 입금확정된 주문은 취소할 수 없습니다.');
    if (o.transfer_status === '주문취소') return fail('이미 취소된 주문입니다.');
    const upd = await sql`UPDATE orders SET transfer_status='주문취소' WHERE id=${o.id} AND confirmed=false
                          AND (transfer_status IS DISTINCT FROM '주문취소') RETURNING id`;
    if (!upd.length) return fail('이미 처리된 주문입니다.');
    if (toNum(o.credit_used) > 0) await addCredit(m.id, '환불', toNum(o.credit_used), '주문취소 ' + o.order_no, o.order_no, m.nickname);
    await releaseTransferSource(o);
    return ok();
  },

  async uploadTransferPhoto(p) {
    const m = await authMember(p);
    if (!m) return fail('로그인이 필요합니다.');
    const o = (await sql`SELECT * FROM orders WHERE order_no=${p.orderNo} AND member_id=${m.id} LIMIT 1`)[0];
    if (!o) return fail('주문을 찾을 수 없습니다.');
    const url = p.photoBase64 ? await storePhoto(p.photoBase64, p.photoMime, 'transfers') : null;
    await sql`UPDATE orders SET transfer_photo_url=${url} WHERE id=${o.id}`;
    if (o.transfer_photo_url && o.transfer_photo_url !== url) await deleteBlobPhotos([o.transfer_photo_url]);
    return ok({ photoUrl: url });
  },

  async updateMyTransferPrice(p) {
    const m = await authMember(p);
    if (!m) return fail('로그인이 필요합니다.');
    const o = (await sql`SELECT * FROM orders WHERE order_no=${p.orderNo} AND member_id=${m.id} LIMIT 1`)[0];
    if (!o) return fail('주문을 찾을 수 없습니다.');
    if (o.transfer_status !== '양도중') return fail('양도중인 주문만 가격을 바꿀 수 있습니다.');
    if (toNum(p.price) <= 0) return fail('가격을 올바르게 입력해주세요.');
    await sql`UPDATE orders SET transfer_price=${toNum(p.price)} WHERE id=${o.id} AND transfer_status='양도중'`;
    return ok({ transferPrice: toNum(p.price) });
  },

  async myCumulativePurchase(p) {
    const m = await authMember(p);
    if (!m) return fail('로그인이 필요합니다.');
    const amount = await cumulativeOf(m.id);
    return ok({ amount, qualifiesFreeShipping: amount >= FREE_SHIPPING_THRESHOLD, remainingForFreeShipping: Math.max(0, FREE_SHIPPING_THRESHOLD - amount) });
  },

  async myShipmentRequests(p) {
    const m = await authMember(p);
    if (!m) return fail('로그인이 필요합니다.');
    const rows = await sql`SELECT * FROM shipment_requests WHERE member_id=${m.id} ORDER BY created_at DESC, id DESC`;
    return ok({ requests: rows.map((r) => ({ datetime: iso(r.created_at), status: r.status, shipType: r.ship_type,
      remoteArea: !!r.remote_area, shippingFee: toNum(r.shipping_fee), address: r.address || '',
      customerNote: r.customer_note || '', trackingNo: r.tracking_no || '' })) });
  },

  async submitShipmentRequest(p) {
    const m = await authMember(p);
    if (!m) return fail('로그인이 필요합니다.');
    const open = await sql`SELECT 1 FROM shipment_requests WHERE member_id=${m.id} AND status='접수' LIMIT 1`;
    if (open.length) return fail('이미 접수된 출고요청이 있습니다.');
    const cum = await cumulativeOf(m.id);
    const remote = toBool(p.remoteArea);
    const fee = (cum >= FREE_SHIPPING_THRESHOLD ? 0 : BASE_SHIPPING_FEE) + (remote ? REMOTE_AREA_FEE : 0);
    await sql`INSERT INTO shipment_requests (member_id, nickname, phone, address, ship_type, remote_area, shipping_fee, cum_amount_at_request, customer_note)
              VALUES (${m.id}, ${m.nickname}, ${m.phone}, ${p.address || m.address || ''}, ${p.shipType || '일반출고'}, ${remote}, ${fee}, ${cum}, ${p.customerNote || ''})`;
    return ok({ shippingFee: fee });
  },

  // ---------------- 양도(고객) ----------------
  async transferList() {
    const rows = await sql`SELECT * FROM orders WHERE transfer_status IN ('양도중','양도완료') AND on_public_transfer=true
                           ORDER BY transfer_registered_at DESC NULLS LAST, id DESC`;
    const map = await itemsByOrder(rows.map((o) => o.id));
    return ok({ list: rows.map((o) => ({
      queueNo: o.queue_no, nickname: o.nickname, orderNo: o.order_no,
      items: (map[o.id] || []).map((it) => ({ name: it.product_name, qty: toNum(it.qty) })),
      transferStatus: o.transfer_status, transferPrice: o.transfer_price, originalPrice: o.original_price,
      transferPhotoUrl: o.transfer_photo_url || '', transferBuyerNickname: o.transfer_buyer_nickname || '',
      transferRegisteredAt: iso(o.transfer_registered_at)
    })) });
  },

  async purchaseTransfer(p) {
    const m = await authMember(p);
    if (!m) return fail('로그인이 필요합니다.');
    const src = (await sql`SELECT * FROM orders WHERE order_no=${p.orderNo} LIMIT 1`)[0];
    if (!src || src.transfer_status !== '양도중') return fail('구매할 수 없는 양도 건입니다.');
    if (src.member_id === m.id) return fail('본인이 양도한 주문은 구매할 수 없습니다.');
    // 먼저 원 양도건을 '구매중'으로 선점한다. 두 사람이 동시에 눌러도 한 명만 성공(중복 판매 방지).
    const claim = await sql`UPDATE orders SET transfer_status='구매중', transfer_buyer_nickname=${m.nickname}, transfer_buyer_member_id=${m.id}
                            WHERE id=${src.id} AND transfer_status='양도중' RETURNING id`;
    if (!claim.length) return fail('방금 다른 분이 먼저 구매했습니다.');
    const amount = toNum(src.transfer_price);
    const balance = toNum(m.credit_balance);
    const creditUsed = Math.max(0, Math.min(toNum(p.creditUsed), balance, amount));
    const dueAmount = amount - creditUsed;
    const orderNo = genOrderNo();
    if (creditUsed > 0 && (await useCredit(m.id, creditUsed, '양도구매 ' + orderNo, orderNo, m.nickname)) == null) {
      await releaseTransferSource({ source_order_no: src.order_no });
      return fail('적립금 잔액이 부족합니다. 새로고침 후 다시 시도해주세요.');
    }
    const ins = await sql`INSERT INTO orders (order_no, member_id, nickname, depositor, phone, total_amount, credit_used, due_amount, source_order_no, needs_cash_receipt)
                          VALUES (${orderNo}, ${m.id}, ${m.nickname}, ${p.depositor || m.name || m.nickname}, ${m.phone},
                                  ${amount}, ${creditUsed}, ${dueAmount}, ${src.order_no}, ${amount >= CASH_RECEIPT_THRESHOLD}) RETURNING *`;
    // 원본 양도건의 품목을 복사
    const its = await sql`SELECT * FROM order_items WHERE order_id=${src.id}`;
    for (const it of its) {
      await sql`INSERT INTO order_items (order_id, product_id, product_name, purchase_type, purchase_unit_qty, qty, unit_price, amount, line_idx)
                VALUES (${ins[0].id}, ${it.product_id}, ${it.product_name}, ${it.purchase_type}, ${it.purchase_unit_qty}, ${toNum(p.qty) || it.qty}, ${it.unit_price}, ${amount}, ${it.line_idx})`;
    }
    // 적립금으로 전액 결제하면 일반 주문처럼 바로 확정(→ 원 양도건 양도완료 + 양도자 적립)
    let queueNo = null;
    if (dueAmount <= 0) queueNo = await confirmInternal(ins[0], true);
    return ok({ orderNo, amount, dueAmount, autoConfirmed: dueAmount <= 0, queueNo });
  },

  // ---------------- 순서표(공개) ----------------
  async queue() {
    const rows = await sql`SELECT * FROM orders WHERE confirmed=true AND on_public_queue=true AND (transfer_status IS DISTINCT FROM '주문취소')
                           ORDER BY queue_no ASC NULLS LAST`;
    const map = await itemsByOrder(rows.map((o) => o.id));
    return ok({ queue: rows.map((o) => ({ queueNo: o.queue_no, nickname: o.nickname,
      items: (map[o.id] || []).map((it) => ({ name: it.product_name, qty: toNum(it.qty) })), opened: !!o.opened })) });
  },

  async checkFeeReminder(p) {
    const m = await authMember(p);
    if (!m) return ok({ hasReminder: false });
    const r = (await sql`SELECT shipping_fee FROM shipment_requests WHERE member_id=${m.id} AND status='접수' AND fee_reminder=true ORDER BY id DESC LIMIT 1`)[0];
    if (!r) return ok({ hasReminder: false });
    return ok({ hasReminder: true, shippingFee: toNum(r.shipping_fee) });
  },

  // ---------------- 적립충전(고객) ----------------
  async requestPrepay(p) {
    const m = await authMember(p);
    if (!m) return fail('로그인이 필요합니다.');
    const amount = toNum(p.amount);
    if (amount <= 0) return fail('신청 금액을 올바르게 입력해주세요.');
    await sql`INSERT INTO prepay_requests (member_id, nickname, depositor, phone, amount)
              VALUES (${m.id}, ${m.nickname}, ${p.depositor || m.name || m.nickname}, ${m.phone}, ${amount})`;
    return ok({ amount });
  },

  // ================= 관리자 =================
  // 보안 경고 메일의 [잠금 풀기] → admin 페이지가 토큰을 POST 로 보낸다.
  // (GET 은 받지 않는다: 메일 서비스의 링크 미리보기가 잠금을 풀어버리지 않도록)
  async adminUnlock(p, req) {
    if (req.method !== 'POST') return fail('잘못된 요청입니다.');
    const st = await readAdminLockState();
    if (!st.lock) return ok();
    const given = Buffer.from(sha256(p.token || ''), 'hex');
    const want = Buffer.from(String(st.lock.tokenHash || ''), 'hex');
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return fail('잠금 해제 링크가 올바르지 않습니다. 가장 최근에 받은 메일의 버튼을 눌러주세요.');
    await clearAdminLock();
    return ok();
  },

  // 관리자 비밀번호 변경 (pass = 현재 비밀번호, newPass = 새 비밀번호)
  async adminChangePassword(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const np = p.newPass == null ? '' : String(p.newPass);
    if (np.length < ADMIN_PASS_MIN_LEN) return fail('새 비밀번호는 ' + ADMIN_PASS_MIN_LEN + '자 이상으로 입력해주세요.');
    await sql`INSERT INTO admin_config(key, value) VALUES ('ADMIN_PASS_HASH', ${hashPassword(np)})
              ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    return ok();
  },

  async orders(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const rows = await sql`SELECT * FROM orders WHERE confirmed=false AND (transfer_status IS DISTINCT FROM '주문취소') ORDER BY created_at ASC, id ASC`;
    const map = await itemsByOrder(rows.map((o) => o.id));
    return ok({ orders: rows.map((o) => ({
      orderNo: o.order_no, datetime: iso(o.created_at), nickname: o.nickname, depositor: o.depositor, phone: o.phone,
      items: (map[o.id] || []).map((it) => ({ name: it.product_name, qty: toNum(it.qty), amount: toNum(it.amount), purchaseType: it.purchase_type, purchaseUnitQty: toNum(it.purchase_unit_qty) })),
      total: toNum(o.total_amount), creditUsed: toNum(o.credit_used), dueAmount: toNum(o.due_amount),
      needsCashReceipt: !!o.needs_cash_receipt, cashReceiptIssued: !!o.cash_receipt_issued, queueNo: o.queue_no
    })) });
  },

  async confirmedOrders(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const rows = await sql`SELECT * FROM orders WHERE confirmed=true AND (transfer_status IS DISTINCT FROM '주문취소') ORDER BY queue_no ASC NULLS LAST`;
    const map = await itemsByOrder(rows.map((o) => o.id));
    return ok({ orders: rows.map((o) => ({
      orderNo: o.order_no, queueNo: o.queue_no, datetime: iso(o.created_at), nickname: o.nickname,
      items: (map[o.id] || []).map((it) => ({ name: it.product_name, qty: toNum(it.qty), purchaseType: it.purchase_type, purchaseUnitQty: toNum(it.purchase_unit_qty) })),
      totalAmount: toNum(o.total_amount), opened: !!o.opened, openedTime: iso(o.opened_time),
      autoConfirmedByCredit: !!o.auto_confirmed_by_credit, needsCashReceipt: !!o.needs_cash_receipt, cashReceiptIssued: !!o.cash_receipt_issued,
      transferStatus: o.transfer_status, transferPrice: o.transfer_price, transferBuyerNickname: o.transfer_buyer_nickname || '',
      transferRegisteredAt: iso(o.transfer_registered_at), transferPhotoUrl: o.transfer_photo_url || ''
    })) });
  },

  async confirmOrder(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const o = (await sql`SELECT * FROM orders WHERE order_no=${p.orderNo} LIMIT 1`)[0];
    if (!o) return fail('주문을 찾을 수 없습니다.');
    if (o.confirmed) return ok({ queueNo: o.queue_no });
    if (o.transfer_status === '주문취소') return fail('취소된 주문은 입금확정할 수 없습니다.');
    const queueNo = await confirmInternal(o, false);
    return ok({ queueNo });
  },

  async adminCancelOrder(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const o = (await sql`SELECT * FROM orders WHERE order_no=${p.orderNo} LIMIT 1`)[0];
    if (!o) return fail('주문을 찾을 수 없습니다.');
    // 미확정·미취소 주문만 취소(연타 시 적립금 이중 환불 방지). 확정주문은 adminCancelConfirmedOrder 로.
    const upd = await sql`UPDATE orders SET transfer_status='주문취소' WHERE id=${o.id} AND confirmed=false
                          AND (transfer_status IS DISTINCT FROM '주문취소') RETURNING id`;
    if (!upd.length) return fail(o.confirmed ? '입금확정된 주문입니다. 확정주문 취소를 이용해주세요.' : '이미 취소된 주문입니다.');
    if (o.member_id && toNum(o.credit_used) > 0) await addCredit(o.member_id, '환불', toNum(o.credit_used), '주문취소(관리자) ' + o.order_no, o.order_no, 'admin');
    await releaseTransferSource(o);
    return ok();
  },

  async adminCancelConfirmedOrder(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const o = (await sql`SELECT * FROM orders WHERE order_no=${p.orderNo} LIMIT 1`)[0];
    if (!o) return fail('주문을 찾을 수 없습니다.');
    if (o.transfer_status === '주문취소') return fail('이미 취소된 주문입니다.');
    if (o.transfer_status) return fail('양도가 진행된 주문은 취소할 수 없습니다.');
    if (!o.confirmed) return fail('입금확정되지 않은 주문입니다.');
    // 확정된 양도구매 주문은 이미 양도자에게 적립금이 지급됐으므로 여기서 취소하면 돈이 맞지 않는다.
    if (o.source_order_no) return fail('양도로 구매한 주문은 확정 후 취소할 수 없습니다. 원 주문에서 "양도완료 되돌리기"로 처리해주세요.');
    // 상태를 먼저 조건부로 바꿔 연타 시 재고 복구/환불이 두 번 일어나지 않게 한다.
    const upd = await sql`UPDATE orders SET transfer_status='주문취소', on_public_queue=false
                          WHERE id=${o.id} AND confirmed=true AND transfer_status IS NULL RETURNING id`;
    if (!upd.length) return fail('이미 처리된 주문입니다.');
    await reverseConfirmed(o);
    if (o.member_id && toNum(o.credit_used) > 0) await addCredit(o.member_id, '환불', toNum(o.credit_used), '확정주문취소 ' + o.order_no, o.order_no, 'admin');
    await releaseTransferSource(o);
    return ok();
  },

  async setCashReceiptIssued(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    await sql`UPDATE orders SET cash_receipt_issued=${toBool(p.issued)} WHERE order_no=${p.orderNo}`;
    return ok();
  },

  async setOrderOpened(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const opened = toBool(p.opened);
    await sql`UPDATE orders SET opened=${opened}, opened_time=${opened ? new Date().toISOString() : null} WHERE order_no=${p.orderNo}`;
    return ok();
  },

  async resetQueueBoard(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    await sql`UPDATE orders SET on_public_queue=false WHERE confirmed=true AND on_public_queue=true`;
    return ok();
  },

  async resetTransferBoard(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    await sql`UPDATE orders SET on_public_transfer=false WHERE on_public_transfer=true`;
    return ok();
  },

  // ---------------- 양도(관리자) ----------------
  async startTransferLine(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const o = (await sql`SELECT * FROM orders WHERE order_no=${p.orderNo} LIMIT 1`)[0];
    if (!o) return fail('주문을 찾을 수 없습니다.');
    const price = toNum(p.price);
    await sql`UPDATE orders SET transfer_status='양도중', transfer_price=${price}, original_price=${o.original_price || toNum(o.total_amount)},
              transfer_registered_at=now(), on_public_transfer=true WHERE id=${o.id}`;
    return ok();
  },

  async updateTransferPrice(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    await sql`UPDATE orders SET transfer_price=${toNum(p.price)} WHERE order_no=${p.orderNo}`;
    return ok({ transferPrice: toNum(p.price) });
  },

  async completeTransferCredit(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const o = (await sql`SELECT * FROM orders WHERE order_no=${p.orderNo} LIMIT 1`)[0];
    if (!o) return fail('주문을 찾을 수 없습니다.');
    if (o.transfer_status === '양도완료') return fail('이미 양도완료 처리된 주문입니다.');
    if (o.transfer_status !== '양도중' && o.transfer_status !== '구매중') return fail('양도중인 주문이 아닙니다.');
    let buyerWarning = '';
    let buyerId = o.transfer_buyer_member_id;
    if (p.buyerNickname) {
      const b = (await sql`SELECT * FROM members WHERE nickname=${p.buyerNickname} LIMIT 1`)[0];
      if (b) buyerId = b.id; else buyerWarning = '구매자 닉네임과 일치하는 회원이 없습니다.';
    }
    // 상태 전환을 먼저 조건부로 해서 연타 시 양도적립이 두 번 들어가지 않게 한다.
    const upd = await sql`UPDATE orders SET transfer_status='양도완료', transfer_buyer_nickname=${p.buyerNickname || o.transfer_buyer_nickname}, transfer_buyer_member_id=${buyerId}
                          WHERE id=${o.id} AND transfer_status=${o.transfer_status} RETURNING id`;
    if (!upd.length) return fail('이미 처리된 주문입니다.');
    if (o.member_id) await addCredit(o.member_id, '양도적립', toNum(o.transfer_price), '양도완료 ' + o.order_no, o.order_no, 'admin');
    return ok({ buyerWarning });
  },

  async completeTransferRedraw(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const o = (await sql`SELECT * FROM orders WHERE order_no=${p.orderNo} LIMIT 1`)[0];
    if (!o) return fail('주문을 찾을 수 없습니다.');
    const seq = await sql`SELECT nextval('queue_no_seq') AS n`;
    const newQueueNo = toNum(seq[0].n);
    await sql`UPDATE orders SET transfer_status='재뽑기완료', queue_no=${newQueueNo}, opened=false, opened_time=NULL WHERE id=${o.id}`;
    return ok({ newQueueNo });
  },

  async revertTransferComplete(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const o = (await sql`SELECT * FROM orders WHERE order_no=${p.orderNo} LIMIT 1`)[0];
    if (!o) return fail('주문을 찾을 수 없습니다.');
    const upd = await sql`UPDATE orders SET transfer_status='양도중' WHERE id=${o.id} AND transfer_status='양도완료' RETURNING id`;
    if (!upd.length) return fail('양도완료 상태인 주문이 아닙니다.');
    const reverted = toNum(o.transfer_price);
    if (o.member_id && reverted > 0) await addCredit(o.member_id, '차감', -reverted, '양도완료 취소 ' + o.order_no, o.order_no, 'admin');
    return ok({ revertedAmount: reverted });
  },

  async adminUploadTransferPhoto(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const o = (await sql`SELECT id, transfer_photo_url FROM orders WHERE order_no=${p.orderNo} LIMIT 1`)[0];
    if (!o) return fail('주문을 찾을 수 없습니다.');
    const url = p.photoBase64 ? await storePhoto(p.photoBase64, p.photoMime, 'transfers') : null;
    await sql`UPDATE orders SET transfer_photo_url=${url} WHERE id=${o.id}`;
    if (o.transfer_photo_url && o.transfer_photo_url !== url) await deleteBlobPhotos([o.transfer_photo_url]);
    return ok({ photoUrl: url });
  },

  // ---------------- 선입금(관리자) ----------------
  async prepayRequests(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const rows = await sql`SELECT * FROM prepay_requests WHERE status='pending' ORDER BY created_at ASC, id ASC`;
    return ok({ requests: rows.map((r) => ({ rowIndex: r.id, datetime: iso(r.created_at), nickname: r.nickname, depositor: r.depositor || '', phone: r.phone || '', amount: toNum(r.amount) })) });
  },

  async approvePrepay(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const r = (await sql`SELECT * FROM prepay_requests WHERE id=${toNum(p.rowIndex)} LIMIT 1`)[0];
    if (!r || r.status !== 'pending') return fail('처리할 수 없는 신청입니다.');
    // pending→approved 를 먼저 조건부로 바꿔 승인 버튼 연타 시 적립금이 두 번 들어가지 않게 한다.
    const upd = await sql`UPDATE prepay_requests SET status='approved', approved_at=now() WHERE id=${r.id} AND status='pending' RETURNING id`;
    if (!upd.length) return fail('이미 처리된 신청입니다.');
    if (r.member_id) await addCredit(r.member_id, '선입금적립', toNum(r.amount), '선입금 승인', null, 'admin');
    return ok({ amount: toNum(r.amount) });
  },

  async cancelPrepay(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    await sql`UPDATE prepay_requests SET status='canceled' WHERE id=${toNum(p.rowIndex)}`;
    return ok();
  },

  // ---------------- 상품/재고(관리자) ----------------
  async productsAdmin(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const rows = await sql`SELECT * FROM products ORDER BY sort_order NULLS LAST, id`;
    return ok({ products: rows.map((r) => ({
      name: r.name, price: toNum(r.price), stockQty: toNum(r.stock_qty), cost: toNum(r.cost), safety: toNum(r.safety_stock),
      lowStock: toNum(r.stock_qty) <= toNum(r.safety_stock), incomingSoon: !!r.incoming_soon, isEvent: !!r.is_event, isNew: !!r.is_new,
      isSample: toNum(r.stock_qty) === 1 && !r.is_not_sample, isNotSample: !!r.is_not_sample, photoUrl: r.photo_url || '',
      fullBoxUnits: toNum(r.full_box_units), looseBoxUnits: toNum(r.loose_box_units), lastStockinDate: iso(r.last_stockin_date)
    })) });
  },

  async registerProduct(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const photoUrl = Array.isArray(p.photos) && p.photos.length
      ? (await Promise.all(p.photos.map((ph) => storePhoto(ph.base64, ph.mime, 'products')))).join(',')
      : null;
    const lookup = p.originalName || p.name;
    const existing = (await sql`SELECT * FROM products WHERE name=${lookup} LIMIT 1`)[0];
    const cost = (toNum(p.cnyPrice) && toNum(p.rate)) ? Math.round(toNum(p.cnyPrice) * toNum(p.rate)) : undefined;
    if (existing) {
      // 수정 화면에는 재고 입력칸이 숨겨져 있고 qty=0 이 넘어오므로 재고는 건드리지 않는다(입출고관리에서 변경).
      await sql`UPDATE products SET name=${p.name}, price=${toNum(p.price)},
                full_box_units=${toNum(p.fullBoxUnits)}, loose_box_units=${toNum(p.looseBoxUnits)}, incoming_soon=${toBool(p.incomingSoon)},
                is_event=${toBool(p.isEvent)}, is_new=${toBool(p.isNew)}, is_not_sample=${toBool(p.isNotSample)},
                cost=${cost != null ? cost : existing.cost}, photo_url=${photoUrl != null ? photoUrl : existing.photo_url}, updated_at=now()
                WHERE id=${existing.id}`;
      if (photoUrl != null && existing.photo_url) await deleteBlobPhotos(splitPhotoUrls(existing.photo_url));
      return ok({ isNewProduct: false });
    }
    await sql`INSERT INTO products (name, price, stock_qty, full_box_units, loose_box_units, incoming_soon, is_event, is_new, is_not_sample, cost, photo_url)
              VALUES (${p.name}, ${toNum(p.price)}, ${toNum(p.qty)}, ${toNum(p.fullBoxUnits)}, ${toNum(p.looseBoxUnits)}, ${toBool(p.incomingSoon)},
                      ${toBool(p.isEvent)}, ${toBool(p.isNew)}, ${toBool(p.isNotSample)}, ${cost != null ? cost : 0}, ${photoUrl})`;
    return ok({ isNewProduct: true });
  },

  async deleteProduct(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const prod = (await sql`SELECT id, photo_url FROM products WHERE name=${p.name} LIMIT 1`)[0];
    if (!prod) return ok();
    // 주문/판매/입고 기록이 product_id 로 상품을 참조하면 FK 위반으로 DELETE 가 실패한다.
    // 기록에는 상품명이 따로 저장돼 있으므로 참조만 끊고(NULL) 상품을 지운다.
    await sql.transaction([
      sql`UPDATE order_items SET product_id=NULL WHERE product_id=${prod.id}`,
      sql`UPDATE sale_log SET product_id=NULL WHERE product_id=${prod.id}`,
      sql`UPDATE stockin_log SET product_id=NULL WHERE product_id=${prod.id}`,
      sql`DELETE FROM products WHERE id=${prod.id}`,
    ]);
    await deleteBlobPhotos(splitPhotoUrls(prod.photo_url));
    return ok();
  },

  async adminSetStock(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    await sql`UPDATE products SET stock_qty=${toNum(p.stockQty)}, updated_at=now() WHERE name=${p.name}`;
    return ok();
  },

  async setIncomingSoon(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    await sql`UPDATE products SET incoming_soon=${toBool(p.incomingSoon)}, updated_at=now() WHERE name=${p.name}`;
    return ok();
  },

  async stockIn(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const qty = toNum(p.qty);
    const priceKrw = Math.round(toNum(p.cnyPrice) * toNum(p.rate));
    const when = p.date ? new Date(p.date).toISOString() : new Date().toISOString();
    let prod = (await sql`SELECT * FROM products WHERE name=${p.name} LIMIT 1`)[0];
    let isNewProduct = false;
    if (!prod) { prod = (await sql`INSERT INTO products (name, price, stock_qty, cost) VALUES (${p.name}, 0, 0, 0) RETURNING *`)[0]; isNewProduct = true; }
    const oldQty = toNum(prod.stock_qty);
    const oldCost = toNum(prod.cost);
    const newQty = oldQty + qty;
    const newCost = newQty > 0 ? Math.round(((oldQty * oldCost) + (qty * priceKrw)) / newQty) : priceKrw;
    await sql`UPDATE products SET stock_qty=${newQty}, cost=${newCost}, last_stockin_date=${when}, updated_at=now() WHERE id=${prod.id}`;
    await sql`INSERT INTO stockin_log (product_id, name, qty, cny_price, rate, price_krw, amount, created_at)
              VALUES (${prod.id}, ${p.name}, ${qty}, ${toNum(p.cnyPrice)}, ${toNum(p.rate)}, ${priceKrw}, ${qty * priceKrw}, ${when})`;
    return ok({ isNewProduct, newCurrent: newQty, newAvgCost: newCost });
  },

  async saleInput(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const qty = toNum(p.qty);
    const price = toNum(p.price);
    const when = p.date ? new Date(p.date).toISOString() : new Date().toISOString();
    const prod = (await sql`SELECT * FROM products WHERE name=${p.name} LIMIT 1`)[0];
    if (!prod) return fail('존재하지 않는 상품입니다.');
    const cost = toNum(prod.cost);
    const newCurrent = toNum(prod.stock_qty) - qty;
    await sql`UPDATE products SET stock_qty=${newCurrent}, updated_at=now() WHERE id=${prod.id}`;
    await sql`INSERT INTO sale_log (product_id, name, qty, price, amount, profit, cost_at_sale, source, created_at)
              VALUES (${prod.id}, ${p.name}, ${qty}, ${price}, ${qty * price}, ${Math.round(qty * price - qty * cost)}, ${cost}, 'offline', ${when})`;
    return ok({ newCurrent });
  },

  // ---------------- 출고(관리자) ----------------
  async shipmentRequestsAdmin(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const rows = await sql`SELECT * FROM shipment_requests ORDER BY (status='접수') DESC, created_at DESC, id DESC`;
    return ok({ requests: rows.map((r) => ({ rowIndex: r.id, datetime: iso(r.created_at), nickname: r.nickname, phone: r.phone || '',
      address: r.address || '', shipType: r.ship_type, remoteArea: !!r.remote_area, shippingFee: toNum(r.shipping_fee),
      cumAmountAtRequest: toNum(r.cum_amount_at_request), customerNote: r.customer_note || '', status: r.status,
      feeReminder: !!r.fee_reminder, trackingNo: r.tracking_no || '' })) });
  },

  async shipOutRequest(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const r = (await sql`SELECT * FROM shipment_requests WHERE id=${toNum(p.rowIndex)} LIMIT 1`)[0];
    if (!r) return fail('출고요청을 찾을 수 없습니다.');
    await sql`UPDATE shipment_requests SET status='발송완료', tracking_no=${p.trackingNo || ''}, shipped_at=now(), fee_reminder=false WHERE id=${r.id}`;
    if (r.member_id) await sql`UPDATE members SET cum_baseline=0, cum_baseline_at=now() WHERE id=${r.member_id}`;
    return ok();
  },

  async setFeeReminder(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    await sql`UPDATE shipment_requests SET fee_reminder=${toBool(p.on)} WHERE id=${toNum(p.rowIndex)}`;
    return ok();
  },

  async adminProxyShipOut(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const m = (await sql`SELECT * FROM members WHERE nickname=${p.nickname} LIMIT 1`)[0];
    await sql`INSERT INTO shipment_requests (member_id, nickname, phone, address, ship_type, shipping_fee, status, tracking_no, shipped_at)
              VALUES (${m ? m.id : null}, ${p.nickname}, ${m ? m.phone : ''}, ${m ? (m.address || '') : ''}, ${p.shipType || '일반출고'}, 0, '발송완료', ${p.trackingNo || ''}, now())`;
    if (m) await sql`UPDATE members SET cum_baseline=0, cum_baseline_at=now() WHERE id=${m.id}`;
    return ok({ nickname: p.nickname });
  },

  async setCumulativeBaseline(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const m = (await sql`SELECT * FROM members WHERE nickname=${p.nickname} LIMIT 1`)[0];
    if (!m) return fail('회원을 찾을 수 없습니다.');
    // 연락처는 선택 입력(확인용): 입력했을 때만 숫자만 비교
    const digits = (v) => String(v || '').replace(/\D/g, '');
    if (p.phone && digits(p.phone) !== digits(m.phone)) return fail('닉네임과 연락처가 일치하지 않습니다.');
    const amount = toNum(p.amount);
    await sql`UPDATE members SET cum_baseline=${amount}, cum_baseline_at=now() WHERE id=${m.id}`;
    return ok({ nickname: m.nickname, baseline: amount });
  },

  async adminProxyOrder(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const m = (await sql`SELECT * FROM members WHERE nickname=${p.nickname} LIMIT 1`)[0];
    const items = Array.isArray(p.items) ? p.items : [];
    if (!items.length) return fail('주문 상품이 없습니다.');
    let subtotal = 0; const lines = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const prod = (await sql`SELECT * FROM products WHERE name=${it.name} LIMIT 1`)[0];
      if (!prod) return fail('존재하지 않는 상품: ' + it.name);
      const per = unitsPer(it.purchaseType, prod);
      const qty = Math.max(1, toNum(it.unitQty) || 1) * per;
      const amount = toNum(prod.price) * qty;
      subtotal += amount;
      lines.push({ prod, purchase_type: it.purchaseType || '개당', per, qty, amount, i });
    }
    const orderNo = genOrderNo();
    const ins = await sql`INSERT INTO orders (order_no, member_id, nickname, depositor, phone, total_amount, due_amount, is_proxy, needs_cash_receipt)
                          VALUES (${orderNo}, ${m ? m.id : null}, ${p.nickname}, ${p.depositor || p.nickname}, ${p.phone || (m ? m.phone : '')},
                                  ${subtotal}, ${subtotal}, true, ${subtotal >= CASH_RECEIPT_THRESHOLD}) RETURNING *`;
    for (const ln of lines) {
      await sql`INSERT INTO order_items (order_id, product_id, product_name, purchase_type, purchase_unit_qty, qty, unit_price, amount, line_idx)
                VALUES (${ins[0].id}, ${ln.prod.id}, ${ln.prod.name}, ${ln.purchase_type}, ${ln.per}, ${ln.qty}, ${toNum(ln.prod.price)}, ${ln.amount}, ${ln.i})`;
    }
    const queueNo = await confirmInternal(ins[0], false);
    return ok({ orderNo, total: subtotal, queueNo, matchedMember: !!m });
  },

  // ---------------- 회원/적립(관리자) ----------------
  async adminAdjustCredit(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const m = (await sql`SELECT * FROM members WHERE nickname=${p.nickname} LIMIT 1`)[0];
    if (!m) return fail('회원을 찾을 수 없습니다.');
    const amount = toNum(p.amount);
    const newBalance = await addCredit(m.id, amount >= 0 ? '지급' : '차감', amount, p.note || '', null, 'admin');
    return ok({ nickname: m.nickname, newBalance });
  },

  async adminMembersList(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const rows = await sql`SELECT nickname, phone FROM members ORDER BY nickname`;
    return ok({ members: rows.map((r) => ({ nickname: r.nickname, phone: r.phone || '' })) });
  },

  async adminMembersFull(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const rows = await sql`SELECT * FROM members ORDER BY joined_at DESC, id DESC`;
    return ok({ members: rows.map((r) => ({ nickname: r.nickname, phone: r.phone || '', name: r.name || '', address: r.address || '',
      joinedAt: iso(r.joined_at), lastLogin: iso(r.last_login), lastLoginIp: r.last_login_ip || '', creditBalance: toNum(r.credit_balance), cumBaseline: toNum(r.cum_baseline) })) });
  },

  async adminMemberDetail(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const m = (await sql`SELECT * FROM members WHERE nickname=${p.nickname} LIMIT 1`)[0];
    if (!m) return fail('회원을 찾을 수 없습니다.');
    const orderRows = await sql`SELECT * FROM orders WHERE member_id=${m.id} ORDER BY created_at DESC, id DESC`;
    const map = await itemsByOrder(orderRows.map((o) => o.id));
    const orders = orderRows.map((o) => ({ datetime: iso(o.created_at),
      product: (map[o.id] || []).map((it) => it.product_name).join(', '),
      qty: (map[o.id] || []).reduce((s, it) => s + toNum(it.qty), 0), amount: toNum(o.total_amount),
      confirmed: !!o.confirmed, transferStatus: o.transfer_status }));
    const totalConfirmedAmount = orderRows.filter((o) => o.confirmed && o.transfer_status !== '주문취소').reduce((s, o) => s + toNum(o.total_amount), 0);
    const ledger = await sql`SELECT * FROM credit_ledger WHERE member_id=${m.id} ORDER BY created_at DESC, id DESC`;
    const ship = await sql`SELECT * FROM shipment_requests WHERE member_id=${m.id} ORDER BY created_at DESC, id DESC`;
    return ok({
      member: { nickname: m.nickname, phone: m.phone || '', name: m.name || '', address: m.address || '', joinedAt: iso(m.joined_at), lastLogin: iso(m.last_login), lastLoginIp: m.last_login_ip || '', adminMemo: m.admin_memo || '' },
      purchase: { orders, orderCount: orderRows.length, totalConfirmedAmount, cumulativeAmount: await cumulativeOf(m.id) },
      credit: { balance: toNum(m.credit_balance), history: ledger.map((r) => ({ datetime: iso(r.created_at), type: r.type, amount: toNum(r.amount), note: r.note || '' })) },
      shipmentRequests: ship.map((r) => ({ datetime: iso(r.created_at), status: r.status, address: r.address || '', customerNote: r.customer_note || '' }))
    });
  },

  async adminFindMember(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const m = (await sql`SELECT * FROM members WHERE nickname=${p.nickname} LIMIT 1`)[0];
    if (!m) return fail('회원을 찾을 수 없습니다.');
    return ok({ nickname: m.nickname, name: m.name || '', phoneMasked: maskPhone(m.phone), joinedAt: iso(m.joined_at) });
  },

  async adminResetPassword(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const m = (await sql`SELECT * FROM members WHERE nickname=${p.nickname} LIMIT 1`)[0];
    if (!m) return fail('회원을 찾을 수 없습니다.');
    await sql`UPDATE members SET password_hash=${hashPassword(p.newPassword)}, auth_token=NULL WHERE id=${m.id}`;
    return ok();
  },

  async setMemberAdminMemo(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    await sql`UPDATE members SET admin_memo=${p.memo || ''} WHERE nickname=${p.nickname}`;
    return ok();
  },

  // ---------------- 대시보드/로그(관리자) ----------------
  async dashboardStats(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const today = (await sql`SELECT COALESCE(SUM(amount),0) AS a, COALESCE(SUM(profit),0) AS pf FROM sale_log WHERE (created_at AT TIME ZONE 'Asia/Seoul')::date = (now() AT TIME ZONE 'Asia/Seoul')::date`)[0];
    const month = (await sql`SELECT COALESCE(SUM(amount),0) AS a, COALESCE(SUM(profit),0) AS pf FROM sale_log WHERE date_trunc('month', created_at AT TIME ZONE 'Asia/Seoul') = date_trunc('month', now() AT TIME ZONE 'Asia/Seoul')`)[0];
    const low = (await sql`SELECT COUNT(*) AS c FROM products WHERE stock_qty <= safety_stock`)[0];
    const cnt = (await sql`SELECT COUNT(*) AS c FROM products`)[0];
    const inv = (await sql`SELECT COALESCE(SUM(stock_qty * cost),0) AS v FROM products`)[0];
    const rate = (await sql`SELECT COALESCE(AVG(rate),0) AS r FROM stockin_log WHERE date_trunc('month', created_at AT TIME ZONE 'Asia/Seoul') = date_trunc('month', now() AT TIME ZONE 'Asia/Seoul')`)[0];
    return ok({ stats: { todayAmount: toNum(today.a), todayProfit: toNum(today.pf), monthAmount: toNum(month.a), monthProfit: toNum(month.pf),
      lowStockCount: toNum(low.c), totalProductCount: toNum(cnt.c), totalInventoryValue: Math.round(toNum(inv.v)), monthAvgRate: Number(toNum(rate.r).toFixed(2)) } });
  },

  async saleStockLog(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const limit = Math.min(500, Math.max(1, toNum(p.limit) || 200));
    const sales = await sql`SELECT * FROM sale_log ORDER BY created_at DESC, id DESC LIMIT ${limit}`;
    const stocks = await sql`SELECT * FROM stockin_log ORDER BY created_at DESC, id DESC LIMIT ${limit}`;
    return ok({
      saleLog: sales.map((r) => ({ date: iso(r.created_at), name: r.name, qty: toNum(r.qty), price: toNum(r.price), amount: toNum(r.amount), profit: toNum(r.profit) })),
      stockinLog: stocks.map((r) => ({ date: iso(r.created_at), name: r.name, qty: toNum(r.qty), cnyPrice: toNum(r.cny_price), rate: toNum(r.rate), priceKrw: toNum(r.price_krw), amount: toNum(r.amount) }))
    });
  },

  // ---------------- 사진 저장소 이전(관리자) ----------------
  async photoStorageStatus(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const a = (await sql`SELECT COUNT(*) FILTER (WHERE photo_url LIKE '%data:%') AS legacy,
                                COUNT(*) FILTER (WHERE photo_url LIKE '%blob.vercel-storage.com%') AS stored,
                                COUNT(*) FILTER (WHERE COALESCE(photo_url, '') <> '') AS with_photo
                         FROM products`)[0];
    const b = (await sql`SELECT COUNT(*) AS c FROM orders WHERE transfer_photo_url LIKE 'data:%'`)[0];
    return ok({
      blobEnabled: blobEnabled(),
      remaining: toNum(a.legacy) + toNum(b.c),
      productsWithPhoto: toNum(a.with_photo),
      productsInStorage: toNum(a.stored),
    });
  },

  // DB에 data URL 로 들어있는 기존 사진을 Blob 으로 옮긴다. 함수 실행시간(10초) 안에 끝나도록
  // 몇 건씩만 처리하고 남은 개수를 돌려준다. 관리자 화면이 remaining 이 0이 될 때까지 반복 호출한다.
  async migratePhotosToBlob(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    if (!blobEnabled()) return fail('Blob 저장소가 아직 연결되지 않았습니다. Vercel 프로젝트 Storage 탭에서 Blob 을 연결하고 재배포해주세요.');
    const deadline = Date.now() + 6000;
    let migrated = 0;
    const prods = await sql`SELECT id, photo_url FROM products WHERE photo_url LIKE '%data:%' ORDER BY id LIMIT 5`;
    for (const r of prods) {
      if (Date.now() > deadline) break;
      const urls = await Promise.all(splitPhotoUrls(r.photo_url).map((u) => storeDataUrl(u, 'products')));
      const next = urls.join(',');
      if (next === r.photo_url) continue; // 옮길 수 있는 사진이 없음(형식 문제) — 진행 없음으로 처리
      // 그 사이 관리자가 사진을 바꿨으면 덮어쓰지 않는다
      const upd = await sql`UPDATE products SET photo_url=${next} WHERE id=${r.id} AND photo_url=${r.photo_url} RETURNING id`;
      if (upd.length) migrated++;
    }
    if (Date.now() < deadline) {
      const ords = await sql`SELECT id, transfer_photo_url FROM orders WHERE transfer_photo_url LIKE 'data:%' ORDER BY id LIMIT 10`;
      for (const r of ords) {
        if (Date.now() > deadline) break;
        const url = await storeDataUrl(r.transfer_photo_url, 'transfers');
        if (url === r.transfer_photo_url) continue;
        const upd = await sql`UPDATE orders SET transfer_photo_url=${url} WHERE id=${r.id} AND transfer_photo_url=${r.transfer_photo_url} RETURNING id`;
        if (upd.length) migrated++;
      }
    }
    const st = await handlers.photoStorageStatus(p);
    return ok({ migrated, remaining: st.remaining });
  },

  // ---------------- 블랙리스트(관리자) ----------------
  async adminBlacklistList(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    const rows = await sql`SELECT * FROM ip_blacklist ORDER BY created_at DESC, id DESC`;
    return ok({ list: rows.map((r) => ({ ip: r.ip, reason: r.reason || '', createdAt: iso(r.created_at) })) });
  },

  async adminBlacklistAdd(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    await sql`INSERT INTO ip_blacklist (ip, reason) VALUES (${p.ip}, ${p.reason || ''}) ON CONFLICT (ip) DO UPDATE SET reason=EXCLUDED.reason`;
    return ok();
  },

  async adminBlacklistRemove(p) {
    if (!isAdmin(p)) return fail('관리자 인증 실패');
    await sql`DELETE FROM ip_blacklist WHERE ip=${p.ip}`;
    return ok();
  }
};

// 고객 대상(블랙리스트 적용) 액션 집합
const CUSTOMER_ACTIONS = new Set(['login', 'signup', 'submitOrder', 'submitShipmentRequest', 'purchaseTransfer', 'requestPrepay']);

// ============================================================
// 스키마 자동생성(auto-migrate)
// - 첫 요청 시 테이블/시퀀스/인덱스를 IF NOT EXISTS 로 생성하고 기본 시드를 넣는다.
// - 컨테이너당 1회만 실행되도록 프로미스를 메모이즈(실패 시 null 로 되돌려 재시도 허용).
// - 덕분에 배포자는 SQL 콘솔에서 schema.sql/seed.sql 을 직접 실행할 필요가 없다.
//   (db/schema.sql 은 참고/수동적용용으로 그대로 남겨둔다.)
// ============================================================
let _schemaReady = null;
async function ensureSchema() {
  if (_schemaReady) return _schemaReady;
  const run = (async () => {
    await sql`CREATE SEQUENCE IF NOT EXISTS queue_no_seq START 1`;
    await sql`CREATE TABLE IF NOT EXISTS members (
      id serial PRIMARY KEY, nickname text NOT NULL UNIQUE, name text, phone text, address text,
      password_hash text NOT NULL, auth_token text, credit_balance integer NOT NULL DEFAULT 0,
      cum_baseline integer NOT NULL DEFAULT 0, cum_baseline_at timestamptz, admin_memo text,
      joined_at timestamptz NOT NULL DEFAULT now(), last_login timestamptz, last_login_ip text,
      updated_at timestamptz NOT NULL DEFAULT now())`;
    await sql`CREATE TABLE IF NOT EXISTS products (
      id serial PRIMARY KEY, name text NOT NULL UNIQUE, price integer NOT NULL DEFAULT 0,
      stock_qty integer NOT NULL DEFAULT 0, safety_stock integer NOT NULL DEFAULT 0,
      cost numeric(12,2) NOT NULL DEFAULT 0, full_box_units integer NOT NULL DEFAULT 0,
      loose_box_units integer NOT NULL DEFAULT 0, incoming_soon boolean NOT NULL DEFAULT false,
      is_event boolean NOT NULL DEFAULT false, is_new boolean NOT NULL DEFAULT false,
      is_not_sample boolean NOT NULL DEFAULT false, photo_url text, sort_order integer,
      last_stockin_date timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now())`;
    await sql`CREATE TABLE IF NOT EXISTS orders (
      id serial PRIMARY KEY, order_no text NOT NULL UNIQUE, member_id integer REFERENCES members(id),
      nickname text NOT NULL, depositor text, phone text, total_amount integer NOT NULL DEFAULT 0,
      credit_used integer NOT NULL DEFAULT 0, due_amount integer NOT NULL DEFAULT 0,
      confirmed boolean NOT NULL DEFAULT false, confirmed_at timestamptz, queue_no integer,
      auto_confirmed_by_credit boolean NOT NULL DEFAULT false, opened boolean NOT NULL DEFAULT false,
      opened_time timestamptz, needs_cash_receipt boolean NOT NULL DEFAULT false,
      cash_receipt_issued boolean NOT NULL DEFAULT false, is_proxy boolean NOT NULL DEFAULT false,
      transfer_status text, transfer_price integer, original_price integer, transfer_buyer_nickname text,
      transfer_buyer_member_id integer REFERENCES members(id), transfer_registered_at timestamptz,
      transfer_photo_url text, source_order_no text, on_public_queue boolean NOT NULL DEFAULT true,
      on_public_transfer boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now())`;
    await sql`CREATE TABLE IF NOT EXISTS order_items (
      id serial PRIMARY KEY, order_id integer NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      product_id integer REFERENCES products(id), product_name text NOT NULL,
      purchase_type text NOT NULL DEFAULT '개당', purchase_unit_qty integer NOT NULL DEFAULT 1,
      qty integer NOT NULL, unit_price integer, amount integer NOT NULL, line_idx integer)`;
    await sql`CREATE TABLE IF NOT EXISTS credit_ledger (
      id serial PRIMARY KEY, member_id integer NOT NULL REFERENCES members(id), type text NOT NULL,
      amount integer NOT NULL, note text, related_order_no text, created_by text,
      created_at timestamptz NOT NULL DEFAULT now())`;
    await sql`CREATE TABLE IF NOT EXISTS shipment_requests (
      id serial PRIMARY KEY, member_id integer REFERENCES members(id), nickname text NOT NULL, phone text,
      address text NOT NULL, ship_type text NOT NULL, remote_area boolean NOT NULL DEFAULT false,
      shipping_fee integer NOT NULL DEFAULT 0, cum_amount_at_request integer, customer_note text,
      status text NOT NULL DEFAULT '접수', fee_reminder boolean NOT NULL DEFAULT false, tracking_no text,
      created_at timestamptz NOT NULL DEFAULT now(), shipped_at timestamptz)`;
    await sql`CREATE TABLE IF NOT EXISTS prepay_requests (
      id serial PRIMARY KEY, member_id integer REFERENCES members(id), nickname text NOT NULL,
      depositor text, phone text, amount integer NOT NULL, status text NOT NULL DEFAULT 'pending',
      created_at timestamptz NOT NULL DEFAULT now(), approved_at timestamptz)`;
    await sql`CREATE TABLE IF NOT EXISTS sale_log (
      id serial PRIMARY KEY, product_id integer REFERENCES products(id), name text NOT NULL,
      qty integer NOT NULL, price integer NOT NULL, amount integer NOT NULL, profit integer NOT NULL,
      cost_at_sale numeric(12,2), source text, created_at timestamptz NOT NULL DEFAULT now())`;
    await sql`CREATE TABLE IF NOT EXISTS stockin_log (
      id serial PRIMARY KEY, product_id integer REFERENCES products(id), name text NOT NULL,
      qty integer NOT NULL, cny_price numeric(12,2) NOT NULL, rate numeric(12,4) NOT NULL,
      price_krw integer NOT NULL, amount integer NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`;
    await sql`CREATE TABLE IF NOT EXISTS ip_blacklist (
      id serial PRIMARY KEY, ip text NOT NULL UNIQUE, reason text, created_at timestamptz NOT NULL DEFAULT now())`;
    await sql`CREATE TABLE IF NOT EXISTS admin_config (key text PRIMARY KEY, value text)`;
    await sql`CREATE INDEX IF NOT EXISTS idx_orders_member ON orders(member_id)`;
    await sql`CREATE INDEX IF NOT EXISTS idx_orders_confirmed ON orders(confirmed)`;
    await sql`CREATE INDEX IF NOT EXISTS idx_orders_queue ON orders(queue_no)`;
    await sql`CREATE INDEX IF NOT EXISTS idx_orders_transfer ON orders(transfer_status)`;
    await sql`CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id)`;
    await sql`CREATE INDEX IF NOT EXISTS idx_credit_member ON credit_ledger(member_id)`;
    await sql`CREATE INDEX IF NOT EXISTS idx_shipreq_status ON shipment_requests(status)`;
    await sql`CREATE INDEX IF NOT EXISTS idx_prepay_status ON prepay_requests(status)`;
    // 관리자 비밀번호: 저장된 해시가 없으면 env ADMIN_PASSCODE(초기 비밀번호)의 scrypt 해시로 채운다.
    // 이미 있으면 건드리지 않는다 (관리자 페이지에서 바꾼 비밀번호가 재배포로 되돌아가지 않도록).
    // env 미설정 + 저장 해시 없음이면 관리자 로그인은 비활성 상태.
    if (ADMIN_PASSCODE) {
      await sql`INSERT INTO admin_config(key, value) VALUES ('ADMIN_PASS_HASH', ${hashPassword(ADMIN_PASSCODE)}) ON CONFLICT (key) DO NOTHING`;
    }
    // 예전 버전이 쓰던 키(최초 비밀번호의 해시가 갱신 없이 남아 있었음)는 더 이상 쓰지 않으므로 지운다.
    await sql`DELETE FROM admin_config WHERE key = 'ADMIN_PASSCODE_HASH'`;
    const samples = [
      ['말랑 곰돌이 인형', 15000, 20, 8, 4],
      ['토끼 주먹 인형', 12000, 15, 8, 4],
      ['댕댕이 봉제 인형', 18000, 10, 6, 3],
      ['냥이 쿠션 인형', 22000, 8, 6, 3],
    ];
    // 예시 상품은 DB 최초 생성 시 단 1회만 넣는다. 콜드스타트마다 넣으면
    // 관리자가 삭제해도 다음 콜드스타트에 다시 살아난다. 이미 상품이 있는 기존 DB는
    // 플래그만 기록하고 넣지 않는다.
    const _seedFlag = await sql`INSERT INTO admin_config(key, value) VALUES ('SAMPLES_SEEDED', '1') ON CONFLICT (key) DO NOTHING RETURNING key`;
    const _prodCnt = _seedFlag.length ? (await sql`SELECT COUNT(*) AS c FROM products`)[0] : null;
    if (_prodCnt && toNum(_prodCnt.c) === 0) {
      for (const [name, price, stock, full, loose] of samples) {
        await sql`INSERT INTO products(name, price, stock_qty, full_box_units, loose_box_units)
          VALUES (${name}, ${price}, ${stock}, ${full}, ${loose}) ON CONFLICT (name) DO NOTHING`;
      }
    }
  })();
  _schemaReady = run;
  try { await run; } catch (e) { _schemaReady = null; throw e; }
  return run;
}

// ============================================================
module.exports = async (req, res) => {
  const params = readParams(req);
  const action = params.action;
  const send = (obj, status) => res.status(status || 200).json(exposePhotoUrls(obj, req));

  if (action === 'photo' && req.method === 'GET') {
    try { return await servePhoto(req, res, params.p); } catch (e) { return res.status(404).end(); }
  }
  if (!action || !handlers[action]) return send(fail('알 수 없는 요청입니다: ' + (action || '(none)')));

  try {
    await ensureSchema(); // 첫 요청 시 테이블 자동 생성(이미 있으면 즉시 통과)
    if (CUSTOMER_ACTIONS.has(action) && (await isBlacklisted(req))) return send(fail('접근이 제한되었습니다.'));
    const denied = await adminGate(params, req);
    if (denied) return send(denied);
    const result = await handlers[action](params, req);
    return send(result);
  } catch (e) {
    return send(fail(String((e && e.message) || e)));
  }
};
