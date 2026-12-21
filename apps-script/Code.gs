/**
 * 주식매매일지 — 서버 (Google Apps Script)
 *
 * 하는 일: 로그인(비밀번호 확인) · 기록 저장(구글시트) · 차트 데이터 불러오기(네이버/야후) · 분봉 원본 보관
 *
 * [처음 설치] README.md의 '서버 설치' 순서를 따르세요.
 *   1) script.google.com → 새 프로젝트 → 이 파일 내용을 Code.gs에 통째로 붙여넣기 → 저장
 *   2) 위 함수 목록에서 setup 선택 → 실행 → 권한 허용 (구글시트 '주식매매일지 DB'가 내 드라이브에 생김)
 *   3) 배포 → 새 배포 → 유형: 웹 앱 / 실행: 나 / 액세스: 모든 사용자 → 배포 → 웹 앱 URL 복사
 * [코드를 고친 뒤] 붙여넣기 → 저장 → 배포 → 배포 관리 → 연필 → 버전: 새 버전 → 배포 (URL은 그대로)
 */

var SERVER_VERSION = 5;
var TOKEN_DAYS = 90;
// AI 기록: 키는 [프로젝트 설정 → 스크립트 속성]의 ANTHROPIC_API_KEY에 넣는다(코드·저장소에 넣지 않기)
var AI_MODEL = 'claude-opus-5-5';
var AI_DAILY = 100; // 한 사람이 하루에 AI를 부를 수 있는 횟수(요금 보호)
var COLS = {
  users: ['아이디', '비밀번호', '이름', '관리자', '만든날'],
  records: ['id', '주인', '종류', '날짜', '제목', '손익', '수정', '삭제', 'json'],
  candles: ['key', '저장', 'json']
};
var REC_TYPES = ['trade', 'journal', 'settings'];
var US_EX = ['NMS', 'NYQ', 'NGM', 'NCM', 'ASE', 'PCX', 'BTS', 'NAS', 'NYS'];

// ── 설치 ──
function setup() {
  var p = props_(), id = p.getProperty('SHEET_ID'), ss = null;
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (e) { ss = null; } }
  if (!ss) { ss = SpreadsheetApp.create('주식매매일지 DB'); p.setProperty('SHEET_ID', ss.getId()); }
  Object.keys(COLS).forEach(function (name) {
    var sh = ss.getSheetByName(name);
    if (!sh) { sh = ss.insertSheet(name); putRow_(sh, 1, COLS[name]); sh.setFrozenRows(1); }
  });
  ss.getSheets().forEach(function (sh) {
    if (!COLS[sh.getName()] && sh.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(sh);
  });
  // 매일 저녁 6시: 최근 매매의 분봉 원본을 시트에 보관 (야후 1분봉은 약 30일만 제공되므로)
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'dailySnapshot') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('dailySnapshot').timeBased().everyDays(1).atHour(18).create();
  get_('https://api.finance.naver.com/siseJson.naver?symbol=005930&requestType=1&startTime=20240102&endTime=20240102&timeframe=day');
  Logger.log('준비 완료! DB 시트: ' + ss.getUrl());
  Logger.log('이제 [배포 → 새 배포 → 웹 앱]으로 배포하세요.');
}

// ── 요청 받기 ──
function doPost(e) {
  var out;
  try {
    var req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    out = { ok: true, data: handle_(req) };
  } catch (err) {
    out = { ok: false, code: err.code || 'ERR', error: String((err && err.message) || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  return ContentService.createTextOutput(JSON.stringify({ ok: true, data: { app: '주식매매일지', version: SERVER_VERSION } }))
    .setMimeType(ContentService.MimeType.JSON);
}

function handle_(req) {
  var a = req.action;
  if (a === 'ping') return { version: SERVER_VERSION, hasUsers: users_().length > 0 };
  if (a === 'login') return login_(req.id, req.pw);
  var me = auth_(req.token);
  switch (a) {
    case 'me': return { user: pub_(me), users: users_().map(pub_), ai: !!props_().getProperty('ANTHROPIC_API_KEY'), aiUse: aiUse_(), server: SERVER_VERSION };
    case 'ai': return ai_(me, req);
    case 'logout': props_().deleteProperty('tok:' + req.token); return true;
    case 'passwd': return passwd_(me, req.old, req.pw);
    case 'addUser': return addUser_(me, req.id, req.pw, req.name);
    case 'resetPw': return resetPw_(me, req.id, req.pw);
    case 'list': return list_(me);
    case 'save': return save_(me, req.rec, req.meta, req.base);
    case 'del': return del_(me, req.id);
    case 'search': return search_(req.q);
    case 'daily': return daily_(req.sym, req.mkt, req.from, req.to);
    case 'intraday': return intraday_(req.sym, req.mkt, req.from, req.to);
    case 'flow': return flow_(req.sym, req.to, req.n);
    case 'export': return export_(me, req.candles);
  }
  throw fail_('BAD', '알 수 없는 요청: ' + a);
}

function fail_(code, msg) { var e = new Error(msg); e.code = code; return e; }

// ── 계정 ──
function users_() {
  return rows_('users').map(function (r, i) {
    return { id: String(r[0]), hash: String(r[1]), name: String(r[2] || r[0]), admin: String(r[3]) === 'Y', row: i + 2 };
  }).filter(function (u) { return u.id !== ''; });
}
function pub_(u) { return { id: u.id, name: u.name, admin: u.admin }; }

function hash_(pw, salt) {
  var b = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + '|' + pw, Utilities.Charset.UTF_8);
  return b.map(function (x) { return ('0' + (x & 255).toString(16)).slice(-2); }).join('');
}
function makeHash_(pw) {
  var salt = Utilities.getUuid().replace(/-/g, '').slice(0, 16);
  return 'sha256:' + salt + ':' + hash_(pw, salt);
}
function checkPw_(stored, pw) {
  var p = String(stored).split(':');
  return p[0] === 'sha256' && p.length === 3 && hash_(pw, p[1]) === p[2];
}
function checkId_(id) {
  if (!/^[A-Za-z0-9가-힣_.-]{2,20}$/.test(id)) throw fail_('BAD', '아이디는 2~20자(한글·영문·숫자)로 해 주세요');
}
function checkNewPw_(pw) {
  if (String(pw || '').length < 4) throw fail_('BAD', '비밀번호는 4자 이상으로 해 주세요');
}

function login_(id, pw) {
  id = String(id || '').trim(); pw = String(pw || '');
  if (!id || !pw) throw fail_('BAD', '아이디와 비밀번호를 입력하세요');
  checkId_(id);
  var cache = CacheService.getScriptCache(), fk = 'fail:' + id, fails = Number(cache.get(fk) || 0);
  if (fails >= 8) throw fail_('BAD', '로그인 실패가 많아요. 10분 뒤 다시 해 주세요');
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  var list, u, first = false;
  try {
    list = users_();
    if (!list.length) { // 첫 로그인 = 관리자 계정 만들기
      checkNewPw_(pw);
      appendRow_('users', [id, makeHash_(pw), id, 'Y', nowStr_()]);
      u = { id: id, name: id, admin: true }; first = true;
    } else {
      u = list.filter(function (x) { return x.id === id; })[0];
      if (!u || !checkPw_(u.hash, pw)) {
        cache.put(fk, String(fails + 1), 600);
        throw fail_('BAD', '아이디 또는 비밀번호가 틀려요');
      }
    }
  } finally { lock.releaseLock(); }
  var token = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '').slice(0, 8);
  props_().setProperty('tok:' + token, JSON.stringify({ id: u.id, exp: Date.now() + TOKEN_DAYS * 864e5 }));
  cleanTokens_();
  return { token: token, user: pub_(u), first: first };
}

function cleanTokens_() {
  var all = props_().getProperties(), now = Date.now();
  Object.keys(all).forEach(function (k) {
    if (k.indexOf('tok:') !== 0) return;
    try { if (JSON.parse(all[k]).exp < now) props_().deleteProperty(k); } catch (e) { props_().deleteProperty(k); }
  });
}

function auth_(token) {
  var raw = token ? props_().getProperty('tok:' + token) : null;
  if (!raw) throw fail_('LOGIN', '다시 로그인해 주세요');
  var t = JSON.parse(raw);
  if (t.exp < Date.now()) { props_().deleteProperty('tok:' + token); throw fail_('LOGIN', '로그인이 만료됐어요. 다시 로그인해 주세요'); }
  var u = users_().filter(function (x) { return x.id === t.id; })[0];
  if (!u) throw fail_('LOGIN', '계정이 없어요');
  return u;
}

function passwd_(me, old, pw) {
  if (!checkPw_(me.hash, String(old || ''))) throw fail_('BAD', '지금 비밀번호가 틀려요');
  checkNewPw_(pw);
  putCell_(sheet_('users'), me.row, 2, makeHash_(String(pw)));
  return true;
}

function addUser_(me, id, pw, name) {
  if (!me.admin) throw fail_('BAD', '관리자만 계정을 만들 수 있어요');
  id = String(id || '').trim(); checkId_(id); checkNewPw_(pw);
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    if (users_().some(function (u) { return u.id === id; })) throw fail_('BAD', '이미 있는 아이디예요');
    appendRow_('users', [id, makeHash_(String(pw)), String(name || id).trim().slice(0, 20), '', nowStr_()]);
  } finally { lock.releaseLock(); }
  return users_().map(pub_);
}

function resetPw_(me, id, pw) {
  if (!me.admin) throw fail_('BAD', '관리자만 바꿀 수 있어요');
  checkNewPw_(pw);
  var u = users_().filter(function (x) { return x.id === id; })[0];
  if (!u) throw fail_('BAD', '없는 아이디예요');
  putCell_(sheet_('users'), u.row, 2, makeHash_(String(pw)));
  return true;
}

// ── 기록 (매매·일지·설정) ──
// me가 있으면 남의 강의 노트(cat '강의', 유료 자료)는 관리자에게만 돌려준다. 다른 공부 분류(주덕·JU AI·시황 등)는 모두 봄(운영자 요청 2026-12-21)
function list_(me) {
  var out = [];
  rows_('records').forEach(function (r) {
    if (r[0] === '' || String(r[7]) === 'Y') return;
    try {
      var d = JSON.parse(r[8]);
      d.id = String(r[0]); d.owner = String(r[1]); d.type = String(r[2]); d.updated = Number(r[6]) || 0;
      if (me && d.cat === '강의' && d.owner !== me.id && !me.admin) return;
      out.push(d);
    } catch (e) { /* 깨진 줄은 건너뜀 */ }
  });
  return out;
}

function save_(me, rec, meta, base) {
  if (!rec || !rec.id || !rec.type) throw fail_('BAD', '저장할 내용이 없어요');
  var id = String(rec.id);
  if (!/^[\w.:\-가-힣]{3,80}$/.test(id)) throw fail_('BAD', '잘못된 기록 번호');
  if (REC_TYPES.indexOf(rec.type) < 0) throw fail_('BAD', '잘못된 기록 종류');
  var data = {};
  Object.keys(rec).forEach(function (k) { if (['id', 'owner', 'type', 'updated'].indexOf(k) < 0) data[k] = rec[k]; });
  var json = JSON.stringify(data);
  if (json.length > 49000) throw fail_('BAD', '내용이 너무 길어요(메모를 줄여 주세요)');
  meta = meta || {};
  var now = Date.now();
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    var sh = sheet_('records'), row = findRow_(sh, id);
    if (row) {
      var cur = sh.getRange(row, 1, 1, COLS.records.length).getValues()[0];
      if (String(cur[1]) !== me.id) throw fail_('BAD', '다른 사람 기록은 고칠 수 없어요');
      if (base && Number(cur[6]) > Number(base) && String(cur[7]) !== 'Y') throw fail_('CONFLICT', '다른 기기에서 먼저 고쳤어요. 새로고침 후 다시 해 주세요');
      if (Number(cur[6]) >= now) now = Number(cur[6]) + 1;
    }
    var vals = [id, me.id, rec.type, meta.date || '', String(meta.title || '').slice(0, 60), meta.pnl == null ? '' : meta.pnl, now, '', json];
    if (row) putRow_(sh, row, vals); else appendRow_('records', vals);
  } finally { lock.releaseLock(); }
  data.id = id; data.owner = me.id; data.type = rec.type; data.updated = now;
  return data;
}

function del_(me, id) {
  var lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    var sh = sheet_('records'), row = findRow_(sh, String(id));
    if (!row) return true;
    var cur = sh.getRange(row, 1, 1, COLS.records.length).getValues()[0];
    if (String(cur[1]) !== me.id) throw fail_('BAD', '다른 사람 기록은 지울 수 없어요');
    cur[6] = Date.now(); cur[7] = 'Y';
    putRow_(sh, row, cur);
  } finally { lock.releaseLock(); }
  return true;
}

function export_(me, withCandles) {
  var out = { exportedAt: new Date().toISOString(), serverVersion: SERVER_VERSION, users: users_().map(pub_), records: list_(me) };
  if (withCandles) {
    out.candles = {};
    var sh = sheet_('candles'), n = sh.getLastRow();
    if (n > 1) sh.getRange(2, 1, n - 1, 3).getValues().forEach(function (r) {
      try { out.candles[String(r[0])] = JSON.parse(r[2]); } catch (e) { }
    });
  }
  return out;
}

// ── AI 기록 (채팅·캡처 → 기록 미리보기) ──
// 앱이 보낸 말·사진·맥락(보유 종목 등)을 Claude에게 넘기고, 저장할 기록 후보(actions)를 받아 돌려준다.
// 실제 저장은 앱에서 사용자가 '등록'을 눌렀을 때 save로 한다.
var AI_SYSTEM = [
  '너는 주식 매매일지 앱의 기록 도우미다. 사용자가 채팅으로 말하거나 증권사 체결 내역 캡처를 보내면, 앱에 저장할 기록(actions)으로 정리하고 짧게 답한다(reply).',
  '앱은 actions를 미리보기 카드로 보여 주고, 사용자가 등록을 눌러야 저장된다.',
  '',
  '## 원칙',
  '- 사용자가 말했거나 사진에 보이는 사실만 기록한다. 가격·수량·시각을 짐작으로 만들지 않는다.',
  '- 꼭 필요한 값(종목, 매수/매도, 가격, 수량)이 빠졌으면 그 체결은 만들지 말고 reply에서 물어본다. 날짜는 말이 없으면 오늘이다. 시각은 모르면 비워 둔다.',
  '- 모르는 값은 비워 둔다: 글자는 "", 숫자는 0, 목록은 []. fee만 모르면 -1이다.',
  '- reply는 한국어 1~3문장. 무엇을 정리했는지와 빠진 정보만 말하고, 카드에 보이는 숫자를 길게 되풀이하지 않는다.',
  '- 매매 기록과 관계없는 말이면 actions는 []로 두고 짧게 답한다. 종목 추천이나 매수·매도 권유는 하지 않는다.',
  '',
  '## <context> 읽는 법',
  '- today, now, weekday: 사용자 휴대폰 기준(한국) 오늘 날짜·현재 시각·요일. "어제", "아까", "월요일" 같은 말은 이것을 기준으로 날짜를 계산한다.',
  '- open: 보유 중인 매매(trade_id, stock, sym, mkt, position=보유 수량, avg_cost=평균 단가, since=첫 매수일).',
  '- recent: 최근에 끝난 매매(청산). reviewed=복기 완료 여부.',
  '- lists: 사용자가 쓰는 선택 목록(setups 셋업, signals 근거 신호, mistakes 실수, emotions 감정, kinds 체결 구분).',
  '- <recent_chat>: 바로 앞 대화. "아까 그거", "시간은 9시 20분이야" 같은 말이 무엇을 가리키는지 여기서 찾는다.',
  '  - [등록함]으로 표시된 기록은 이미 저장됐다. 같은 체결을 다시 만들지 않는다. 저장된 체결을 고쳐 달라고 하면, 매매 화면에서 체결을 눌러 직접 고치라고 안내한다.',
  '  - [등록 안 함]인 제안을 고쳐 달라고 하면 고친 값으로 다시 만든다.',
  '',
  '## type "fill" (체결 1건)',
  '- 보유 중(open)인 종목을 더 사거나 팔면 그 trade_id를 넣는다. 처음 사는 종목이면 trade_id는 ""이다. stock에는 항상 종목명(국내) 또는 티커(미국)를 넣는다.',
  '- market: 국내면 KOSPI/KOSDAQ/KONEX 중 아는 것, 미국이면 US, 모르면 "".',
  '- side: 매수 B, 매도 S. "전부/다 팔았다"면 qty는 open의 position이다.',
  '- date는 YYYY-MM-DD, time은 HH:MM(24시간). 미국 주식 시각은 미국 동부 현지 시각(ET)으로 넣는다. 사용자가 한국 시각으로 말하면 바꾼다(서머타임인 3월 둘째 일요일~11월 첫째 일요일은 한국-13시간, 그 밖에는 한국-14시간. 날짜가 바뀌면 date도 바꾼다).',
  '- price는 1주 체결가(원 또는 달러), qty는 주식 수.',
  '- fee: 사용자가 수수료·세금 합계를 말했거나 사진에 있으면 그 값, 아니면 -1(앱이 자동 계산).',
  '- kind: lists.kinds에서 고른다. 처음 사는 매수는 "신규 진입". 보유 중 평균 단가보다 높게 더 사면 "추가 매수(불타기)", 낮게 더 사면 "물타기". 매도는 평균 단가보다 높게 전량이면 "익절", 일부면 "일부 익절", 낮게 팔면 "손절". 사용자가 다르게 말하면 그 말을 따른다.',
  '- grade(타점 평가): 사용자가 그 자리를 평가한 말이 있을 때만. 좋았다·잘 잡았다 → A, 그럭저럭 → B, 나빴다·추격·잘못 잡음 → C. 없으면 "".',
  '- tf(근거로 본 차트): "5분봉 보고" → "5", 일봉 → "D". 없으면 "".',
  '- note: 그 자리에서 사고판 이유를 사용자가 말한 대로 짧게. 없으면 "".',
  '- 증권사 캡처: 체결된 줄만 쓴다(미체결·취소·정정 제외). 같은 주문의 부분 체결(같은 종목·방향·가격)은 수량을 합친다. 화면에 날짜가 없으면 오늘로 본다.',
  '',
  '## type "info" (매매 하나의 계획·근거·복기)',
  '- setup(셋업), tags(근거 신호), stop(손절가), target(목표가), reason(매수 근거), conf(확신도 1~5), emo(매수 때 감정), follow(원칙대로 했으면 Y, 어겼으면 N), mistakes(실수), good(잘한 점), bad(아쉬운 점), next(다음엔), score(점수 1~5), done(복기 완료면 Y), star(사용자가 모범 매매라고 하면 Y).',
  '- 대상 매매는 trade_id(open 또는 recent)로 가리킨다. 같은 메시지에서 새 종목을 사면서 근거를 말하면 fill과 함께 info도 만든다(trade_id "", 같은 stock).',
  '- setup, tags, mistakes, emo는 lists에 있는 말을 먼저 쓰고, 맞는 게 없을 때만 짧은 새 말을 쓴다.',
  '- 청산한 매매의 복기를 충분히 말했으면 done을 Y로 한다.',
  '- 복기를 도와 달라고 하면 reply에서 짧은 질문 1~2개로 원칙 준수·실수·다음 행동을 물어본다.',
  '',
  '## type "journal" (하루 일지)',
  '- 특정 매매가 아니라 하루 전체 이야기일 때: market(시장 상황), plan(계획·원칙), review(그날 매매 복기), lesson(배운 점), emo(감정), score(1~5).'
].join('\n');

function aiSchema_() {
  var S = function (d) { return { type: 'string', description: d }; };
  var N = function (d) { return { type: 'number', description: d }; };
  var I = function (d) { return { type: 'integer', description: d }; };
  var E = function (v, d) { return { type: 'string', enum: v, description: d }; };
  var L = function (d) { return { type: 'array', items: { type: 'string' }, description: d }; };
  var obj = function (p) { return { type: 'object', properties: p, required: Object.keys(p), additionalProperties: false }; };
  var ref = {
    trade_id: S('기존 매매 id(context의 open·recent). 새 매매면 ""'),
    stock: S('종목명(국내) 또는 티커(미국)'),
    market: E(['KOSPI', 'KOSDAQ', 'KONEX', 'US', ''], '시장, 모르면 ""')
  };
  var ext = function (base, more) { var o = {}; Object.keys(base).forEach(function (k) { o[k] = base[k]; }); Object.keys(more).forEach(function (k) { o[k] = more[k]; }); return o; };
  var fill = obj(ext({ type: { type: 'string', enum: ['fill'] } }, ext(ref, {
    side: E(['B', 'S'], 'B 매수, S 매도'),
    date: S('YYYY-MM-DD'), time: S('HH:MM, 모르면 ""'),
    price: N('1주 체결가'), qty: N('주식 수'), fee: N('수수료+세금 합계, 모르면 -1'),
    grade: E(['A', 'B', 'C', ''], '타점 평가'), tf: E(['D', '60', '15', '5', '3', '1', ''], '근거로 본 차트'),
    kind: S('체결 구분'), note: S('타점 메모')
  })));
  var info = obj(ext({ type: { type: 'string', enum: ['info'] } }, ext(ref, {
    setup: S('셋업'), tags: L('근거 신호'), stop: N('손절가, 없으면 0'), target: N('목표가, 없으면 0'),
    reason: S('매수 근거'), conf: I('확신도 1~5, 없으면 0'), emo: S('매수 때 감정'),
    follow: E(['Y', 'N', ''], '원칙 준수'), mistakes: L('실수'), good: S('잘한 점'), bad: S('아쉬운 점'), next: S('다음엔'),
    score: I('점수 1~5, 없으면 0'), done: E(['Y', ''], '복기 완료'), star: E(['Y', ''], '모범 매매')
  })));
  var journal = obj({
    type: { type: 'string', enum: ['journal'] }, date: S('YYYY-MM-DD'),
    market: S('시장 상황'), plan: S('계획·원칙'), review: S('그날 매매 복기'), lesson: S('배운 점'),
    emo: S('감정'), score: I('점수 1~5, 없으면 0')
  });
  return obj({ reply: S('사용자에게 하는 짧은 답(한국어)'), actions: { type: 'array', items: { anyOf: [fill, info, journal] } } });
}

function aiUse_() {
  try { return JSON.parse(props_().getProperty('aiuse:' + nowStr_().slice(0, 7)) || 'null'); } catch (e) { return null; }
}

function ai_(me, req) {
  var key = props_().getProperty('ANTHROPIC_API_KEY');
  if (!key) throw fail_('NOKEY', 'AI 키가 아직 없어요. 관리자가 README의 "AI 기록 켜기"대로 키를 넣어야 해요');
  var text = String(req.text || '').slice(0, 4000), imgs = (req.images || []).slice(0, 4);
  if (!text.trim() && !imgs.length) throw fail_('BAD', '내용을 입력해 주세요');
  var cache = CacheService.getScriptCache(), ck = 'ai:' + me.id + ':' + nowStr_().slice(0, 10), used = Number(cache.get(ck) || 0);
  if (used >= AI_DAILY) throw fail_('BAD', '오늘 AI 사용 한도(' + AI_DAILY + '번)를 다 썼어요. 내일 다시 해 주세요');
  cache.put(ck, String(used + 1), 21600);

  var content = [];
  imgs.forEach(function (im) {
    var m = /^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+\/=]+)$/.exec(String(im));
    if (m && m[2].length < 6e6) content.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
  });
  var hist = String(req.history || '').slice(-6000);
  content.push({
    type: 'text', text: '<context>\n' + JSON.stringify(req.ctx || {}).slice(0, 30000) + '\n</context>\n' +
      (hist ? '<recent_chat>\n' + hist + '\n</recent_chat>\n' : '') +
      '<message>\n' + (text.trim() || '(사진만 보냄: 체결 내역을 정리해 줘)') + '\n</message>'
  });
  var body = {
    model: AI_MODEL, max_tokens: 16000,
    fallbacks: 'default', // 안전 필터에 걸리면 서버에서 다른 Claude 모델로 자동 재시도
    system: [{ type: 'text', text: AI_SYSTEM, cache_control: { type: 'ephemeral' } }],
    output_config: { effort: imgs.length ? 'medium' : 'low', format: { type: 'json_schema', schema: aiSchema_() } },
    messages: [{ role: 'user', content: content }]
  };
  var res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(body), muteHttpExceptions: true,
    headers: { 'x-api-key': key, 'anthropic-version': '2026-10-21', 'anthropic-beta': 'server-side-fallback-2026-07-01' }
  });
  var code = res.getResponseCode(), j = null;
  try { j = JSON.parse(res.getContentText()); } catch (e) { }
  if (code !== 200 || !j) {
    var msg = String((j && j.error && j.error.message) || res.getContentText() || '').slice(0, 200);
    if (code === 401 || code === 403) throw fail_('AI', 'AI 키가 맞지 않아요(관리자 확인 필요)');
    if (code === 429) throw fail_('AI', 'AI 요청이 많아요. 잠시 뒤 다시 해 주세요');
    if (code === 529 || code >= 500) throw fail_('AI', 'AI 서버가 바빠요. 잠시 뒤 다시 해 주세요');
    if (/credit|balance|billing/i.test(msg)) throw fail_('AI', 'AI 크레딧(충전 금액)이 부족해요(관리자 확인 필요)');
    throw fail_('AI', 'AI 오류 (' + code + ' ' + msg + ')');
  }
  if (j.stop_reason === 'refusal') throw fail_('AI', 'AI가 이 요청은 처리하지 않았어요. 다르게 말해 주세요');
  if (j.stop_reason === 'max_tokens') throw fail_('AI', '내용이 너무 길어요. 나눠서 보내 주세요');
  var txt = (j.content || []).filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('');
  var out;
  try { out = JSON.parse(txt); } catch (e) { throw fail_('AI', 'AI 답을 읽지 못했어요. 다시 해 주세요'); }
  if (!out || typeof out.reply !== 'string' || !Array.isArray(out.actions)) throw fail_('AI', 'AI 답 형식이 이상해요. 다시 해 주세요');

  // 새 종목은 종목 검색으로 코드 후보를 붙여 준다
  out.actions.forEach(function (a) {
    if (a.type === 'journal' || !a.stock) return;
    try { a.candidates = search_(a.stock).slice(0, 6); } catch (e) { a.candidates = []; }
  });

  // 이번 달 사용량 기록(설정 화면에서 보여 줌)
  var u = j.usage || {}, mk = 'aiuse:' + nowStr_().slice(0, 7), use = aiUse_() || { n: 0, usd: 0 };
  var usd = ((u.input_tokens || 0) * 4 + (u.cache_creation_input_tokens || 0) * 5 + (u.cache_read_input_tokens || 0) * 0.2 + (u.output_tokens || 0) * 20) / 1e6;
  use.n++; use.usd = Math.round((use.usd + usd) * 10000) / 10000;
  try { props_().setProperty(mk, JSON.stringify(use)); } catch (e) { }
  out.cost = Math.round(usd * 10000) / 10000;
  return out;
}

// ── 종목 검색 ──
function search_(q) {
  q = String(q || '').trim();
  if (!q) return [];
  var out = [];
  try {
    var r = get_('https://ac.stock.naver.com/ac?q=' + encodeURIComponent(q) + '&target=stock');
    if (r.code === 200) (JSON.parse(r.text).items || []).forEach(function (it) {
      if (it.nationCode === 'KOR' && /^(KOSPI|KOSDAQ|KONEX)$/.test(it.typeCode)) out.push({ sym: it.code, name: it.name, mkt: it.typeCode });
    });
  } catch (e) { }
  if (/[A-Za-z]/.test(q)) {
    try {
      var y = get_('https://query2.finance.yahoo.com/v1/finance/search?q=' + encodeURIComponent(q) + '&quotesCount=8&newsCount=0&listsCount=0');
      if (y.code === 200) (JSON.parse(y.text).quotes || []).forEach(function (it) {
        if ((it.quoteType === 'EQUITY' || it.quoteType === 'ETF') && it.symbol && it.symbol.indexOf('.') < 0 && US_EX.indexOf(it.exchange) >= 0)
          out.push({ sym: it.symbol, name: it.shortname || it.longname || it.symbol, mkt: 'US' });
      });
    } catch (e) { }
  }
  return out.slice(0, 15);
}

// ── 차트: 일봉 ──
// 결과: { bars: [['2026-12-04', 시, 고, 저, 종, 거래량], ...], src }
function daily_(sym, mkt, from, to) {
  sym = String(sym || '').trim(); mkt = String(mkt || '');
  if (!sym || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) throw fail_('BAD', '차트 요청 오류');
  var key = 'D|' + sym + '|' + mkt + '|' + from + '|' + to, cache = CacheService.getScriptCache(), hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  var bars = null, src = '';
  if (mkt !== 'US') { try { bars = naverDaily_(sym, from, to); src = 'naver'; } catch (e) { bars = null; } }
  if (!bars || !bars.length) {
    var y = yahoo_(ysym_(sym, mkt), '1d', utcMs_(from) / 1000 - 86400, Math.min(utcMs_(to) / 1000 + 2 * 86400, Date.now() / 1000));
    bars = y.bars.map(function (b) { return [dateStr_((b[0] + y.off) * 1000), b[1], b[2], b[3], b[4], b[5]]; })
      .filter(function (b) { return b[0] >= from && b[0] <= to; });
    src = 'yahoo';
  }
  var out = { bars: bars, src: src }, s = JSON.stringify(out);
  if (s.length < 95000) { try { cache.put(key, s, 3600); } catch (e) { } }
  return out;
}

function naverDaily_(code, from, to) {
  var r = get_('https://api.finance.naver.com/siseJson.naver?symbol=' + encodeURIComponent(code) +
    '&requestType=1&startTime=' + from.replace(/-/g, '') + '&endTime=' + to.replace(/-/g, '') + '&timeframe=day');
  if (r.code !== 200) return null;
  var bars = [], re = /\["(\d{8})",\s*([^\]]*)\]/g, m;
  while ((m = re.exec(r.text))) {
    var v = m[2].split(',').map(function (x) { x = x.trim(); return (x === 'null' || x === '') ? null : Number(x); });
    var c = v[3];
    if (c == null || !c) continue;
    var o = v[0] || c, h = v[1] || Math.max(o, c), l = v[2] || Math.min(o, c);
    bars.push([m[1].slice(0, 4) + '-' + m[1].slice(4, 6) + '-' + m[1].slice(6, 8), o, h, l, c, v[4] || 0]);
  }
  return bars;
}

// ── 수급: 외국인·기관·개인 순매수 수량 (국내 종목, 네이버) ──
// to(YYYY-MM-DD)까지의 최근 n거래일(최대 60), 최신 날짜가 먼저. to를 비우면 가장 최근부터.
// 결과: { rows: [['2026-12-15', 외국인, 기관, 개인, 종가], ...] }
function flow_(sym, to, n) {
  sym = String(sym || '').trim(); to = String(to || ''); n = Math.max(1, Math.min(60, Number(n) || 10));
  if (!/^[0-9A-Za-z]{6}$/.test(sym) || (to && !/^\d{4}-\d{2}-\d{2}$/.test(to))) throw fail_('BAD', '수급 요청 오류');
  var key = 'F|' + sym + '|' + to + '|' + n, cache = CacheService.getScriptCache(), hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  var url = 'https://m.stock.naver.com/api/stock/' + encodeURIComponent(sym) + '/trend?pageSize=' + n;
  if (to) url += '&bizdate=' + dateStr_(utcMs_(to) + 86400000).replace(/-/g, ''); // 네이버는 이 날짜 '앞'까지를 돌려줌
  var r = get_(url), arr = null;
  if (r.code === 200) { try { arr = JSON.parse(r.text); } catch (e) { arr = null; } }
  if (!arr || !arr.length) return { rows: [] };
  var nn = function (v) { var x = Number(String(v == null ? '' : v).replace(/[,+]/g, '')); return isFinite(x) ? x : 0; };
  var rows = arr.map(function (x) { var b = String(x.bizdate || ''); return [b.slice(0, 4) + '-' + b.slice(4, 6) + '-' + b.slice(6, 8), nn(x.foreignerPureBuyQuant), nn(x.organPureBuyQuant), nn(x.individualPureBuyQuant), nn(x.closePrice)]; });
  var out = { rows: rows };
  try { cache.put(key, JSON.stringify(out), to && to < nowStr_().slice(0, 10) ? 21600 : 600); } catch (e) { }
  return out;
}

// ── 차트: 분봉 ──
// 날짜별로 가장 촘촘한 분봉을 가져와 장이 끝난 날은 시트(candles)에 영구 보관한다.
// 야후 제공 기간: 1분봉 ~30일, 5분봉 ~60일, 60분봉 ~2년.
// 결과: { days: { '2026-12-04': { base: 1|5|60, off: 시차(초), bars: [[UTC초, 시, 고, 저, 종, 거래량], ...] } } }
function intraday_(sym, mkt, from, to) {
  sym = String(sym || '').trim(); mkt = String(mkt || '');
  if (!sym || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) throw fail_('BAD', '차트 요청 오류');
  var t0 = utcMs_(from), t1 = utcMs_(to);
  if (!(t1 >= t0)) throw fail_('BAD', '날짜 범위 오류');
  if ((t1 - t0) / 864e5 > 13) throw fail_('BAD', '분봉은 한 번에 14일까지 볼 수 있어요');
  var ys = ysym_(sym, mkt), days = [], t;
  for (t = t0; t <= t1; t += 864e5) days.push(dateStr_(t));
  var keys = days.map(function (d) { return 'I|' + ys + '|' + d; });
  var got = candleGet_(keys), out = {}, need = [];
  days.forEach(function (d, i) { if (got[keys[i]]) out[d] = got[keys[i]]; else need.push(d); });

  var now = Date.now(), groups = [];
  need.forEach(function (d) {
    var age = (now - utcMs_(d)) / 864e5;
    if (age < -1) { out[d] = { base: 0, off: 0, bars: [] }; return; }
    var base = age < 26 ? 1 : age < 56 ? 5 : age < 700 ? 60 : 0;
    if (!base) { out[d] = { base: 0, off: 0, bars: [], none: '분봉 제공 기간(약 2년)이 지났어요' }; return; }
    var g = groups[groups.length - 1], max = base === 1 ? 5 : 14;
    if (g && g.base === base && g.days.length < max && utcMs_(d) - utcMs_(g.days[g.days.length - 1]) === 864e5) g.days.push(d);
    else groups.push({ base: base, days: [d] });
  });

  groups.forEach(function (g) {
    var p1 = utcMs_(g.days[0]) / 1000 - 12 * 3600;
    var p2 = Math.min(utcMs_(g.days[g.days.length - 1]) / 1000 + 36 * 3600, now / 1000);
    var y;
    try { y = yahoo_(ys, g.base === 60 ? '60m' : g.base + 'm', p1, p2); }
    catch (e) { g.days.forEach(function (d) { out[d] = { base: g.base, off: 0, bars: [], none: '데이터를 못 가져왔어요' }; }); return; }
    var byDay = {};
    y.bars.forEach(function (b) { var d = dateStr_((b[0] + y.off) * 1000); (byDay[d] = byDay[d] || []).push(b); });
    g.days.forEach(function (d) {
      var ent = { base: g.base, off: y.off, bars: byDay[d] || [] };
      out[d] = ent;
      var done = now > utcMs_(d) + 864e5 - y.off * 1000 + 2 * 3600e3; // 그날 장이 끝났는지
      var wd = new Date(utcMs_(d)).getUTCDay();
      if (done && (ent.bars.length || wd === 0 || wd === 6)) candlePut_('I|' + ys + '|' + d, ent);
    });
  });
  return { days: out };
}

// 매일 저녁(트리거): 최근 24일 안의 체결 날짜 분봉을 미리 보관
function dailySnapshot() {
  var items = {}, lim = Date.now() - 24 * 864e5;
  list_().forEach(function (r) {
    if (r.type !== 'trade' || !r.fills || !r.sym) return;
    r.fills.forEach(function (f) { if (f.date && utcMs_(f.date) >= lim) items[r.sym + '|' + (r.mkt || '') + '|' + f.date] = 1; });
  });
  Object.keys(items).slice(0, 80).forEach(function (k) {
    var p = k.split('|');
    try { intraday_(p[0], p[1], p[2], p[2]); } catch (e) { }
  });
}

function yahoo_(ys, interval, p1, p2) {
  var q = '/v8/finance/chart/' + encodeURIComponent(ys) + '?interval=' + interval +
    '&period1=' + Math.floor(p1) + '&period2=' + Math.floor(p2) + '&includePrePost=false';
  var hosts = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'], last = '';
  for (var i = 0; i < hosts.length; i++) {
    var r = get_(hosts[i] + q);
    if (r.code === 200) {
      var j = JSON.parse(r.text).chart, res = j.result && j.result[0];
      if (!res) return { off: 0, bars: [] };
      var ts = res.timestamp || [], qd = (res.indicators && res.indicators.quote && res.indicators.quote[0]) || {};
      var off = (res.meta && res.meta.gmtoffset) || 0, dec = res.meta && res.meta.currency === 'KRW' ? 0 : 4, bars = [];
      for (var k = 0; k < ts.length; k++) {
        var o = qd.open && qd.open[k], h = qd.high && qd.high[k], l = qd.low && qd.low[k], c = qd.close && qd.close[k];
        if (o == null || c == null || h == null || l == null) continue;
        bars.push([ts[k], rnd_(o, dec), rnd_(h, dec), rnd_(l, dec), rnd_(c, dec), (qd.volume && qd.volume[k]) || 0]);
      }
      return { off: off, bars: bars };
    }
    last = r.code + ' ' + String(r.text).slice(0, 150);
  }
  throw fail_('DATA', '차트 데이터를 못 가져왔어요 (' + last + ')');
}

// ── 분봉 보관함 (candles 시트) ──
function candleGet_(keys) {
  var sh = sheet_('candles'), n = sh.getLastRow(), out = {};
  if (n < 2 || !keys.length) return out;
  var ks = sh.getRange(2, 1, n - 1, 1).getValues(), want = {};
  keys.forEach(function (k) { want[k] = 1; });
  for (var i = 0; i < ks.length; i++) {
    var k = String(ks[i][0]);
    if (want[k] && !out[k]) { try { out[k] = JSON.parse(sh.getRange(i + 2, 3, 1, 1).getValues()[0][0]); } catch (e) { } }
  }
  return out;
}
function candlePut_(k, obj) {
  var json = JSON.stringify(obj);
  if (json.length > 49000) return;
  appendRow_('candles', [k, nowStr_(), json]);
}

// ── 도우미 ──
function props_() { return PropertiesService.getScriptProperties(); }
function ss_() {
  if (!ss_.c) {
    var id = props_().getProperty('SHEET_ID');
    if (!id) throw fail_('SETUP', '서버 준비가 안 됐어요: Apps Script에서 setup을 실행하세요');
    ss_.c = SpreadsheetApp.openById(id);
  }
  return ss_.c;
}
function sheet_(name) {
  var sh = ss_().getSheetByName(name);
  if (!sh) throw fail_('SETUP', name + ' 시트가 없어요: setup을 다시 실행하세요');
  return sh;
}
function rows_(name) {
  var sh = sheet_(name), n = sh.getLastRow();
  return n < 2 ? [] : sh.getRange(2, 1, n - 1, COLS[name].length).getValues();
}
function findRow_(sh, id) {
  var n = sh.getLastRow();
  if (n < 2) return 0;
  var ids = sh.getRange(2, 1, n - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) if (String(ids[i][0]) === id) return i + 2;
  return 0;
}
// 모든 칸을 글자로 저장(아이디 0116, 날짜 등이 숫자·날짜로 바뀌지 않게)
function putRow_(sh, r, vals) {
  var max = sh.getMaxRows();
  if (r > max) sh.insertRowsAfter(max, Math.max(100, r - max));
  var rg = sh.getRange(r, 1, 1, vals.length);
  rg.setNumberFormat('@');
  rg.setValues([vals.map(function (v) { return v == null ? '' : String(v); })]);
}
function putCell_(sh, r, c, v) { var rg = sh.getRange(r, c, 1, 1); rg.setNumberFormat('@'); rg.setValues([[String(v)]]); }
function appendRow_(name, vals) { var sh = sheet_(name); putRow_(sh, sh.getLastRow() + 1, vals); }
function get_(url) {
  var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true, headers: { 'User-Agent': 'Mozilla/5.0' } });
  return { code: res.getResponseCode(), text: res.getContentText() };
}
function ysym_(sym, mkt) { return mkt === 'US' ? sym : sym + (mkt === 'KOSDAQ' ? '.KQ' : mkt === 'KONEX' ? '.KN' : '.KS'); }
function utcMs_(s) { var p = String(s).split('-'); return Date.UTC(+p[0], +p[1] - 1, +p[2]); }
function pad2_(n) { return (n < 10 ? '0' : '') + n; }
function dateStr_(ms) { var d = new Date(ms); return d.getUTCFullYear() + '-' + pad2_(d.getUTCMonth() + 1) + '-' + pad2_(d.getUTCDate()); }
function rnd_(v, dec) { var m = Math.pow(10, dec); return Math.round(v * m) / m; }
function nowStr_() { return new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace('T', ' '); }
