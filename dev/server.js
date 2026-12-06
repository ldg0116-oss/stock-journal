// 로컬 테스트 서버: 앱 파일을 보여 주고, /api 요청은 apps-script/Code.gs를 그대로 실행한다.
// 구글 서비스(시트·캐시·속성 등)는 흉내만 내고, 데이터는 dev/data/db.json에만 저장된다(실제 구글시트와 무관).
// 실행: node dev/server.js  → http://localhost:8091
const http = require('http'), fs = require('fs'), path = require('path'), vm = require('vm'), crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(__dirname, 'data');
const DBF = path.join(DATA, 'db.json');
const PORT = Number(process.env.PORT || 8091);
fs.mkdirSync(DATA, { recursive: true });

let db = fs.existsSync(DBF) ? JSON.parse(fs.readFileSync(DBF, 'utf8')) : { props: {}, sheets: {} };
const persist = () => fs.writeFileSync(DBF, JSON.stringify(db));

// ── 구글 서비스 흉내 ──
class Range {
  constructor(sh, r, c, nr, nc) { Object.assign(this, { sh, r, c, nr, nc }); }
  getValues() {
    const rows = db.sheets[this.sh.name], out = [];
    for (let i = 0; i < this.nr; i++) {
      const row = rows[this.r - 1 + i] || [];
      const o = [];
      for (let j = 0; j < this.nc; j++) { const v = row[this.c - 1 + j]; o.push(v === undefined ? '' : v); }
      out.push(o);
    }
    return out;
  }
  setValues(vals) {
    const rows = db.sheets[this.sh.name];
    if (vals.length !== this.nr || vals.some(v => v.length !== this.nc)) throw new Error('setValues 크기 불일치');
    for (let i = 0; i < this.nr; i++) {
      while (rows.length < this.r + i) rows.push([]);
      const row = rows[this.r - 1 + i];
      for (let j = 0; j < this.nc; j++) row[this.c - 1 + j] = vals[i][j];
    }
    return this;
  }
  setNumberFormat() { return this; }
}
class Sheet {
  constructor(name) { this.name = name; }
  getName() { return this.name; }
  getLastRow() {
    const rows = db.sheets[this.name];
    for (let i = rows.length - 1; i >= 0; i--) if ((rows[i] || []).some(v => v !== '' && v != null)) return i + 1;
    return 0;
  }
  getMaxRows() { return (db.maxRows[this.name] = db.maxRows[this.name] || 1000); }
  insertRowsAfter(after, n) { db.maxRows[this.name] = this.getMaxRows() + n; }
  getRange(r, c, nr = 1, nc = 1) {
    if (r < 1 || c < 1 || nr < 1 || nc < 1) throw new Error(`getRange 범위 오류 ${r},${c},${nr},${nc}`);
    if (r + nr - 1 > this.getMaxRows()) throw new Error('getRange: 시트 행 수 초과');
    return new Range(this, r, c, nr, nc);
  }
  setFrozenRows() { }
}
class Spreadsheet {
  getId() { return 'dev-sheet'; }
  getUrl() { return 'file://' + DBF; }
  getSheetByName(n) { return db.sheets[n] ? new Sheet(n) : null; }
  insertSheet(n) { db.sheets[n] = []; return new Sheet(n); }
  getSheets() { return Object.keys(db.sheets).map(n => new Sheet(n)); }
  deleteSheet(sh) { delete db.sheets[sh.name]; }
}
db.maxRows = db.maxRows || {};
const cacheMem = new Map();
const mocks = {
  SpreadsheetApp: {
    create: () => { db.sheets = { Sheet1: [] }; return new Spreadsheet(); },
    openById: id => { if (id !== 'dev-sheet') throw new Error('없는 시트'); return new Spreadsheet(); }
  },
  PropertiesService: {
    getScriptProperties: () => ({
      getProperty: k => (k in db.props ? db.props[k] : null),
      setProperty: (k, v) => { db.props[k] = String(v); },
      deleteProperty: k => { delete db.props[k]; },
      getProperties: () => ({ ...db.props })
    })
  },
  CacheService: {
    getScriptCache: () => ({
      get: k => { const e = cacheMem.get(k); return e && e.exp > Date.now() ? e.v : null; },
      put: (k, v, sec = 600) => { if (String(v).length > 100000) throw new Error('캐시 값이 너무 큼'); cacheMem.set(k, { v: String(v), exp: Date.now() + sec * 1000 }); },
      remove: k => cacheMem.delete(k)
    })
  },
  LockService: { getScriptLock: () => ({ waitLock() { }, releaseLock() { } }) },
  ScriptApp: {
    getProjectTriggers: () => [],
    deleteTrigger() { },
    newTrigger: () => { const t = { timeBased: () => t, everyDays: () => t, atHour: () => t, create: () => t }; return t; }
  },
  Utilities: {
    DigestAlgorithm: { SHA_256: 'sha256' },
    Charset: { UTF_8: 'utf8' },
    computeDigest: (alg, s) => Array.from(crypto.createHash('sha256').update(String(s), 'utf8').digest()).map(b => (b > 127 ? b - 256 : b)),
    getUuid: () => crypto.randomUUID()
  },
  UrlFetchApp: {
    fetch(url, opts = {}) {
      mocks.__lastFetch = { url, opts };
      // AI: 스크립트 속성 키가 'mock'이면 실제 Claude 대신 흉내 답(요금 없음, dev/ai_mock.js)
      if (/api\.anthropic\.com/.test(url) && opts.headers && opts.headers['x-api-key'] === 'mock') {
        mocks.__fetchCount++;
        const r = require('./ai_mock.js')(JSON.parse(opts.payload));
        return { getResponseCode: () => r.code, getContentText: () => JSON.stringify(r.body) };
      }
      let buf;
      const args = ['-s', '-L', '-m', '90', '-A', 'Mozilla/5.0', '-w', '\n__HTTP__%{http_code}'];
      if (String(opts.method || '').toLowerCase() === 'post') {
        args.push('-X', 'POST', '-H', 'Content-Type: ' + (opts.contentType || 'application/json'), '--data-binary', '@-');
        Object.entries(opts.headers || {}).forEach(([k, v]) => args.push('-H', k + ': ' + v));
      }
      args.push(url);
      try { buf = execFileSync('curl', args, { maxBuffer: 64 << 20, input: opts.payload || undefined }); }
      catch (e) { buf = Buffer.from('\n__HTTP__0'); }
      const s = buf.toString('latin1'), i = s.lastIndexOf('\n__HTTP__');
      const code = Number(s.slice(i + 9)) || 0, body = buf.subarray(0, i);
      mocks.__fetchCount++;
      return { getResponseCode: () => code, getContentText: cs => new TextDecoder(cs || 'utf-8').decode(body) };
    }
  },
  ContentService: {
    MimeType: { JSON: 'json' },
    createTextOutput: s => ({ setMimeType() { return this; }, getContent: () => s })
  },
  Logger: { log: (...a) => console.log('[Logger]', ...a) },
  __fetchCount: 0
};

function loadGs() {
  const ctx = vm.createContext({ ...mocks, console });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'apps-script', 'Code.gs'), 'utf8'), ctx, { filename: 'Code.gs' });
  return ctx;
}
if (!db.props.SHEET_ID) { loadGs().setup(); persist(); }

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.css': 'text/css', '.ico': 'image/x-icon' };

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api' && req.method === 'POST') {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      const t0 = Date.now(); mocks.__fetchCount = 0;
      let out;
      try { out = loadGs().doPost({ postData: { contents: body } }).getContent(); }
      catch (e) { out = JSON.stringify({ ok: false, code: 'ERR', error: 'dev 서버 오류: ' + e.message }); }
      persist();
      let action = '';
      try { action = JSON.parse(body).action; } catch (e) { }
      console.log(`[api] ${action} ${Date.now() - t0}ms 외부요청 ${mocks.__fetchCount}회 ${out.slice(0, 120)}`);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(out);
    });
    return;
  }
  if (url.pathname.startsWith('/dev/')) { res.writeHead(404); return res.end(); }
  let p = decodeURIComponent(url.pathname);
  if (p.endsWith('/')) p += 'index.html';
  const file = path.normalize(path.join(ROOT, p));
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('없음'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, '127.0.0.1', () => console.log(`주식매매일지 테스트 서버: http://localhost:${PORT}`));
