// ============================================================
// 인형 주문 사이트 공통 설정 파일
// ============================================================
// 2026-08 Cloudflare D1/Workers 전환: 기존 Apps Script(Google Sheets) 백엔드 대신
// Cloudflare Worker + D1(SQL) 백엔드(monihouse-api)를 사용합니다. 앱스크립트는
// 계정당 동시 실행 30개 제한이 있어 사람이 몰리면 느려지는 근본 원인이었는데,
// D1은 이 제한이 없어 구조적으로 해결됩니다. 문제가 생기면 아래 API_URL을 다시
// 예전 Apps Script "웹 앱" URL로 되돌리면 즉시 롤백됩니다(앱스크립트 배포는
// 그대로 유지 중).
// 토이타운 백엔드: 프론트와 같은 도메인의 Netlify Functions(/api)로 호출 → CORS 불필요.
// netlify.toml 이 /api 를 /.netlify/functions/api 로 리다이렉트한다.
var API_URL = "/api";

// ------------------------------------------------------------
// 공통 API 호출 함수
// - GET 요청: 일반 fetch
// - POST 요청: CORS 사전요청(preflight)을 피하기 위해
//   Content-Type을 반드시 text/plain으로 보냅니다.
//   (Apps Script 웹 앱은 CORS preflight 요청에 응답하지 않기 때문입니다.)
//   서버(doPost)에서는 JSON.parse(e.postData.contents)로 그대로 파싱합니다.
// ------------------------------------------------------------

// GET 전용 지연/오류 대응 헬퍼 ("하이엄지 요청" 방식)
// - 상품목록처럼 응답이 큰 조회는 Apps Script가 별도 임시 링크로 우회 전달하는데,
//   이 경로가 구글 쪽에서 가끔 순간적으로 느려지거나(10~20초 이상) 만료된
//   링크로 실패할 때가 있습니다("Unexpected token '<'..." 오류로 나타남).
// - 이 문제는 "느려서 답답한 것"과 "아예 실패하는 것"이 같은 원인이라, 단순히
//   실패했을 때만 재시도하면 느린 경우는 여전히 그대로 오래 걸립니다.
// - 그래서 첫 요청을 보낸 뒤 3초 안에 응답이 없으면, 첫 요청은 그대로 둔 채
//   두 번째 요청을 동시에 하나 더 보내고, 둘 중 먼저 성공하는 응답을 사용합니다.
//   (첫 요청이 정상적으로 빨리 끝나면 두 번째 요청은 아예 보내지지 않습니다.)
// - 각 요청은 12초가 지나도 응답이 없으면 그 요청만 포기합니다(전체가 멈추지 않도록).
// - 두 요청이 모두 실패해야만 최종적으로 오류를 던집니다.
// - GET(조회)에만 적용합니다. POST(주문/결제/입금확인 등)는 재시도 시 같은 요청이
//   두 번 처리될 위험이 있어 절대 자동 재시도/중복요청을 하지 않습니다.
function fetchJsonWithRetry_(urlStr) {
  function attempt() {
    var ctrl = (typeof AbortController !== "undefined") ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 12000) : null;
    var opts = { method: "GET" };
    if (ctrl) opts.signal = ctrl.signal;
    return fetch(urlStr, opts)
      .then(function (res) { return res.json(); })
      .then(function (json) {
        if (timer) clearTimeout(timer);
        return json;
      }, function (err) {
        if (timer) clearTimeout(timer);
        throw err;
      });
  }
  return new Promise(function (resolve, reject) {
    var settled = false;
    var failCount = 0;
    function onOk(v) {
      if (!settled) { settled = true; resolve(v); }
    }
    function onErr(e) {
      failCount++;
      if (failCount >= 2 && !settled) { settled = true; reject(e); }
    }
    attempt().then(onOk, onErr);
    setTimeout(function () {
      if (!settled) attempt().then(onOk, onErr);
    }, 3000);
  });
}

async function apiGet(action, params) {
  // API_URL이 상대경로("/api")면 현재 도메인을 base로 붙여 절대 URL로 만든다.
  // (base 없이 new URL("/api") 는 "Failed to construct 'URL': Invalid URL" 예외를 던짐)
  var url = new URL(API_URL, location.origin);
  url.searchParams.set("action", action);
  if (params) {
    Object.keys(params).forEach(function (k) {
      url.searchParams.set(k, params[k]);
    });
  }
  return await fetchJsonWithRetry_(url.toString());
}

async function apiPost(body) {
  var res = await fetch(API_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(body)
  });
  return res.json();
}

function isConfigured() {
  // API_URL은 절대주소(http...) 또는 같은 도메인 상대경로(/api) 둘 다 허용.
  return !!API_URL && (API_URL.indexOf("http") === 0 || API_URL.charAt(0) === "/");
}

// ------------------------------------------------------------
// (구) Cloudflare 캐싱 프록시 - 더 이상 사용하지 않습니다.
// - 예전에는 Apps Script(Google Sheets) 백엔드가 느려서, 순서표/양도/상품목록처럼
//   "모두가 함께 보는" 조회성 데이터를 별도의 캐싱 프록시 Worker
//   (monihouse-cache-proxy, 계속 예전 Apps Script를 바라봄)를 거쳐 받았습니다.
// - D1 전환 이후에는 monihouse-api Worker 자체가 이미 충분히 빠르고, 주요 조회
//   액션(products/queue)에는 자체 엣지 캐싱(8~15초 TTL)도 내장되어 있어 별도
//   프록시가 필요 없습니다. 오히려 예전 프록시를 계속 쓰면 그 프록시가 여전히
//   옛 Apps Script/Google Sheets 데이터를 보여주게 되어(더 이상 갱신되지 않는
//   예전 데이터) 화면마다 서로 다른 소스를 보여주는 문제가 생기므로, 이제
//   apiGetViaProxy도 항상 새 D1 Worker(API_URL)를 직접 호출하도록 통일합니다.
// ------------------------------------------------------------
async function apiGetViaProxy(action, params) {
  return await apiGet(action, params);
}

// ------------------------------------------------------------
// 페이지 이동 시 체감 로딩을 줄이기 위한 짧은 클라이언트 캐시 (sessionStorage)
// - 서버(Code.gs)의 10초 캐시(TTL)와 맞춰서, 최근 10초 안에 다른 페이지에서
//   이미 받아온 데이터가 있으면 새 페이지에서 즉시 화면부터 그리고,
//   그 사이 백그라운드로 최신 데이터를 다시 받아와 갱신합니다.
// - 브라우저 탭을 닫으면 사라지고(sessionStorage), 저장 실패해도
//   조용히 무시되어 캐시 없이 원래대로 동작합니다.
// ------------------------------------------------------------
var CLIENT_CACHE_TTL_MS = 10000;

function getClientCache(key) {
  try {
    var raw = sessionStorage.getItem("mh_cache_" + key);
    if (!raw) return null;
    var obj = JSON.parse(raw);
    if (!obj || typeof obj.t !== "number" || !("v" in obj)) return null;
    if (Date.now() - obj.t > CLIENT_CACHE_TTL_MS) return null;
    return obj.v;
  } catch (e) {
    return null;
  }
}

function setClientCache(key, value) {
  try {
    sessionStorage.setItem("mh_cache_" + key, JSON.stringify({ t: Date.now(), v: value }));
  } catch (e) {
    // 사용 불가(프라이빗 모드 등) 시 조용히 무시
  }
}

function formatKRW(n) {
  return Number(n || 0).toLocaleString("ko-KR") + "원";
}

// ------------------------------------------------------------
// 로그인 세션 (localStorage) 공통 헬퍼
// - 로그인/회원가입 성공 시 login.html에서 저장.
// - 이후 모든 페이지는 이 값을 읽어 nickname/phone/authToken을 API 요청에 동봉합니다.
// ------------------------------------------------------------
var SESSION_KEY = "monihouse_session";

function getSession() {
  try {
    var raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    var s = JSON.parse(raw);
    if (!s || !s.nickname || !s.phone || !s.authToken) return null;
    return s;
  } catch (e) {
    return null;
  }
}

function setSession(nickname, phone, authToken, name) {
  localStorage.setItem(SESSION_KEY, JSON.stringify({ nickname: nickname, phone: phone, authToken: authToken, name: name || "" }));
}

// ------------------------------------------------------------
// 입금 계좌 안내 (주문/적립충전 페이지 공통 표시)
// ------------------------------------------------------------
var BANK_INFO = { bank: "카카오뱅크", account: "3333-21-1298838", holder: "정다은" };

// 주문하기 화면 오른쪽 아래 유튜브 채널 버튼 링크. 비워두면 버튼이 표시되지 않는다.
// (예: "https://www.youtube.com/@채널핸들")
var YOUTUBE_URL = "";

function renderBankInfo() {
  return '<div class="bank-info">' +
    '💳 입금 계좌: <b>' + BANK_INFO.bank + ' ' + BANK_INFO.account + '</b><br>' +
    '예금주: <b>' + BANK_INFO.holder + '</b>' +
    '</div>';
}

function clearSession() {
  localStorage.removeItem(SESSION_KEY);
}

/** 로그인이 안 되어 있으면 login.html로 이동시키고 true(리다이렉트함)를 반환. 로그인 되어 있으면 false. */
function requireLogin() {
  var s = getSession();
  if (!s) {
    location.href = "login.html?next=" + encodeURIComponent(location.pathname.split("/").pop());
    return true;
  }
  return false;
}

/** 공통 상단 로그인 상태 표시줄을 컨테이너 엘리먼트 안에 렌더링. 로그아웃 시 login.html로 이동. */
function renderSessionBar(containerEl) {
  var s = getSession();
  if (!s) return;
  containerEl.innerHTML =
    '<div class="session-bar">' +
      '<span>👤 ' + escapeHtmlCommon(s.nickname) + '님</span>' +
      '<span>' +
        '<a href="마이페이지.html" style="color:#8E6FD8; font-size:12px; text-decoration:underline; margin-right:10px;">마이페이지</a>' +
        '<button id="logoutBtnCommon" type="button">로그아웃</button>' +
      '</span>' +
    '</div>';
  var btn = containerEl.querySelector("#logoutBtnCommon");
  if (btn) {
    btn.onclick = function () {
      clearSession();
      location.href = "login.html";
    };
  }
  checkFeeReminderPopup();
}

// ------------------------------------------------------------
// 배송비 미입금 안내 팝업
// - 관리자가 출고관리 화면에서 "배송비입금요청"을 켜둔 접수 상태 출고요청이 있으면,
//   로그인 세션으로 사이트 아무 페이지(마이페이지/주문하기/양도/순서표/적립충전)를 열 때마다
//   매번 확인해서 계좌 안내 팝업을 띄운다. 자동로그인(세션 유지)이어도 "로그인 이벤트"가 아니라
//   "페이지 진입 시점"마다 서버에 물어보는 방식이라 정상적으로 뜬다.
// - 관리자가 발송완료 처리하거나 알림을 직접 꺼주기 전까지 페이지를 열 때마다 계속 뜬다.
// ------------------------------------------------------------
async function checkFeeReminderPopup() {
  var s = getSession();
  if (!s) return;
  try {
    var res = await apiPostAuth({ action: "checkFeeReminder" });
    if (!res || !res.ok || !res.hasReminder) return;
    showFeeReminderModal(res.shippingFee);
  } catch (e) {
    // 팝업 확인 실패가 페이지 이용 자체를 막으면 안 되므로 조용히 무시
  }
}

function showFeeReminderModal(shippingFee) {
  if (document.getElementById("feeReminderOverlay")) return; // 중복 표시 방지
  var feeText = shippingFee ? Number(shippingFee).toLocaleString() + "원" : "";
  var overlay = document.createElement("div");
  overlay.id = "feeReminderOverlay";
  overlay.className = "confirm-modal-overlay";
  overlay.innerHTML =
    '<div class="confirm-modal-box">' +
    "<h3>💳 배송비 입금 안내</h3>" +
    "<p>출고요청하신 건의 배송비" + (feeText ? " (" + feeText + ")" : "") + " 입금이 아직 확인되지 않았습니다.\n" +
    "아래 계좌로 배송비 입금 부탁드립니다.\n\n" +
    BANK_INFO.bank + " " + BANK_INFO.account + "\n예금주: " + BANK_INFO.holder +
    "</p>" +
    '<div class="confirm-modal-actions">' +
    '<button class="ok-btn" id="feeReminderCloseBtn" style="flex:1;">확인했어요</button>' +
    "</div></div>";
  document.body.appendChild(overlay);
  function close() { document.body.removeChild(overlay); }
  document.getElementById("feeReminderCloseBtn").onclick = close;
  overlay.onclick = function (e) { if (e.target === overlay) close(); };
}

/** 숫자만 남긴 뒤 010-0000-0000 형태로 자동으로 '-'를 넣어준다. */
function formatPhoneDashes(v) {
  var digits = String(v || "").replace(/\D/g, "").slice(0, 11);
  if (digits.length <= 3) return digits;
  if (digits.length <= 7) return digits.slice(0, 3) + "-" + digits.slice(3);
  return digits.slice(0, 3) + "-" + digits.slice(3, 7) + "-" + digits.slice(7);
}

/** 전화번호 입력창에 입력하는 동안 자동으로 '-'가 들어가도록 연결한다. */
function attachPhoneAutoFormat(inputEl) {
  if (!inputEl) return;
  inputEl.addEventListener("input", function () {
    inputEl.value = formatPhoneDashes(inputEl.value);
  });
}

function escapeHtmlCommon(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}

// 다른 기기에서 로그인/비밀번호 재설정하면 서버 토큰이 바뀌어 이 기기 세션은 무효가 된다.
// 그때 서버가 "로그인이 필요합니다." 를 돌려주면 저장된 세션을 지우고 로그인 화면으로 보낸다.
function handleAuthExpired_(res) {
  if (res && res.ok === false && res.error === "로그인이 필요합니다." && getSession()) {
    clearSession();
    location.href = "login.html?next=" + encodeURIComponent(location.pathname.split("/").pop());
  }
  return res;
}

/** 로그인 세션 정보를 포함한 apiGet/apiPost 편의 함수 (인증 필요한 액션용) */
async function apiGetAuth(action, params) {
  var s = getSession();
  var merged = Object.assign({}, params || {}, s ? { nickname: s.nickname, phone: s.phone, authToken: s.authToken } : {});
  return handleAuthExpired_(await apiGet(action, merged));
}

async function apiPostAuth(body) {
  var s = getSession();
  var merged = Object.assign({}, body || {}, s ? { nickname: s.nickname, phone: s.phone, authToken: s.authToken } : {});
  return handleAuthExpired_(await apiPost(merged));
}
