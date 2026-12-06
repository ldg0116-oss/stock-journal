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

var SERVER_VERSION = 1;
var TOKEN_DAYS = 90;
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
    case 'me': return { user: pub_(me), users: users_().map(pub_) };
    case 'logout': props_().deleteProperty('tok:' + req.token); return true;
    case 'passwd': return passwd_(me, req.old, req.pw);
    case 'addUser': return addUser_(me, req.id, req.pw, req.name);
    case 'resetPw': return resetPw_(me, req.id, req.pw);
    case 'list': return list_();
    case 'save': return save_(me, req.rec, req.meta, req.base);
    case 'del': return del_(me, req.id);
    case 'search': return search_(req.q);
    case 'daily': return daily_(req.sym, req.mkt, req.from, req.to);
    case 'intraday': return intraday_(req.sym, req.mkt, req.from, req.to);
    case 'export': return export_(req.candles);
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
function list_() {
  var out = [];
  rows_('records').forEach(function (r) {
    if (r[0] === '' || String(r[7]) === 'Y') return;
    try {
      var d = JSON.parse(r[8]);
      d.id = String(r[0]); d.owner = String(r[1]); d.type = String(r[2]); d.updated = Number(r[6]) || 0;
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

function export_(withCandles) {
  var out = { exportedAt: new Date().toISOString(), serverVersion: SERVER_VERSION, users: users_().map(pub_), records: list_() };
  if (withCandles) {
    out.candles = {};
    var sh = sheet_('candles'), n = sh.getLastRow();
    if (n > 1) sh.getRange(2, 1, n - 1, 3).getValues().forEach(function (r) {
      try { out.candles[String(r[0])] = JSON.parse(r[2]); } catch (e) { }
    });
  }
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
