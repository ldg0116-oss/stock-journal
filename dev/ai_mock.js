// 로컬 테스트용 '가짜 Claude'. 스크립트 속성 ANTHROPIC_API_KEY가 'mock'일 때만 쓰인다(요금 없음).
// 1) 서버가 보내는 요청 모양과 JSON 스키마가 Claude API 규칙에 맞는지 검사하고
// 2) 아주 단순한 규칙으로 말을 읽어 진짜와 같은 모양의 답을 만든다.
module.exports = function mockClaude(body) {
  const bad = msg => ({ code: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: '[mock] ' + msg } } });
  if (body.model !== 'claude-opus-5-5') return bad('model');
  if (!(body.max_tokens > 0)) return bad('max_tokens');
  if ('temperature' in body || 'top_p' in body || 'top_k' in body) return bad('sampling params not allowed');
  if (body.thinking && body.thinking.type !== 'adaptive') return bad('thinking must be adaptive or omitted');
  const oc = body.output_config || {};
  if (oc.effort && !['low', 'medium', 'high', 'xhigh', 'max'].includes(oc.effort)) return bad('effort');
  if (!oc.format || oc.format.type !== 'json_schema' || !oc.format.schema) return bad('output_config.format');
  const err = checkSchema(oc.format.schema);
  if (err) return bad('schema: ' + err);
  if (!Array.isArray(body.messages) || body.messages.length !== 1 || body.messages[0].role !== 'user') return bad('messages');
  const content = body.messages[0].content;
  for (const b of content) {
    if (b.type === 'image') { if (!b.source || b.source.type !== 'base64' || !/^image\//.test(b.source.media_type) || !b.source.data) return bad('image block'); }
    else if (b.type !== 'text') return bad('content type ' + b.type);
  }
  const text = content.filter(b => b.type === 'text').map(b => b.text).join('\n');
  const ctx = JSON.parse((/<context>\n([\s\S]*?)\n<\/context>/.exec(text) || [])[1] || '{}');
  const msg = ((/<message>\n([\s\S]*?)\n<\/message>/.exec(text) || [])[1] || '').trim();
  const hasImg = content.some(b => b.type === 'image');
  const out = parse(msg, ctx, hasImg);
  return {
    code: 200,
    body: {
      id: 'msg_mock', type: 'message', role: 'assistant', model: body.model,
      content: [{ type: 'thinking', thinking: '', signature: 'mock' }, { type: 'text', text: JSON.stringify(out) }],
      stop_reason: 'end_turn', usage: { input_tokens: 3100, output_tokens: 380, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    }
  };
};

// 구조화 출력 스키마 규칙(공식 문서 'JSON Schema limitations', 'Schema complexity limits')
function checkSchema(root) {
  let unions = 0, optional = 0, e = null;
  const FORBID = ['minimum', 'maximum', 'multipleOf', 'minLength', 'maxLength', 'oneOf', 'not', 'maxItems', 'exclusiveMinimum', 'exclusiveMaximum'];
  (function walk(s, path) {
    if (e || !s || typeof s !== 'object') return;
    FORBID.forEach(k => { if (k in s) e = path + ': ' + k + ' 지원 안 됨'; });
    if (Array.isArray(s.type)) unions++;
    if (s.anyOf) { unions++; if ('type' in s || 'properties' in s) e = path + ': anyOf와 type/properties 같이 씀'; s.anyOf.forEach((x, i) => walk(x, path + '.anyOf' + i)); }
    if (s.enum && s.enum.some(v => typeof v === 'object' && v !== null)) e = path + ': enum에 복합 값';
    if (s.type === 'object') {
      if (s.additionalProperties !== false) e = path + ': additionalProperties:false 필요';
      const keys = Object.keys(s.properties || {}), req = s.required || [];
      req.forEach(k => { if (!keys.includes(k)) e = path + ': required에 없는 속성 ' + k; });
      optional += keys.filter(k => !req.includes(k)).length;
      keys.forEach(k => walk(s.properties[k], path + '.' + k));
    }
    if (s.type === 'array') { if (s.minItems != null && s.minItems > 1) e = path + ': minItems'; walk(s.items, path + '[]'); }
  })(root, '$');
  if (!e && unions > 16) e = 'union 매개변수 ' + unions + '개 (최대 16)';
  if (!e && optional > 24) e = '선택 매개변수 ' + optional + '개 (최대 24)';
  return e;
}

function addDays(s, n) { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
const fillBase = { trade_id: '', stock: '', market: '', side: 'B', date: '', time: '', price: 0, qty: 0, fee: -1, grade: '', tf: '', kind: '', note: '' };

function parse(msg, ctx, hasImg) {
  const today = ctx.today || new Date().toISOString().slice(0, 10), open = ctx.open || [], recent = ctx.recent || [];
  if (hasImg) {
    return {
      reply: '(테스트용 흉내 답) 캡처에서 체결 2건을 찾았어요.',
      actions: [
        { type: 'fill', ...fillBase, stock: '삼성전자', market: 'KOSPI', side: 'B', date: today, time: '09:12', price: 196000, qty: 10, kind: '신규 진입' },
        { type: 'fill', ...fillBase, stock: '삼성전자', market: 'KOSPI', side: 'S', date: today, time: '10:40', price: 199500, qty: 10, kind: '익절' }
      ]
    };
  }
  if (/^일지/.test(msg)) {
    return { reply: '(테스트용 흉내 답) 오늘 일지로 정리했어요.', actions: [{ type: 'journal', date: today, market: msg.replace(/^일지\s*[:：]?\s*/, ''), plan: '', review: '', lesson: '', emo: '', score: 0 }] };
  }
  const all = [...open, ...recent];
  const hit = all.find(t => t.stock && msg.includes(t.stock)) || all.find(t => t.sym && msg.toUpperCase().includes(String(t.sym).toUpperCase()));
  if (/복기/.test(msg)) {
    if (!hit) return { reply: '(테스트용 흉내 답) 어떤 매매의 복기인지 알려 주세요.', actions: [] };
    return {
      reply: '(테스트용 흉내 답) 복기 내용을 정리했어요.',
      actions: [{ type: 'info', trade_id: hit.trade_id, stock: hit.stock, market: hit.mkt || '', setup: '', tags: [], stop: 0, target: 0, reason: '', conf: 0, emo: '', follow: /어겼|못 지/.test(msg) ? 'N' : /지켰/.test(msg) ? 'Y' : '', mistakes: /추격/.test(msg) ? ['추격 매수'] : [], good: '', bad: msg, next: '', score: 0, done: 'Y', star: '' }]
    };
  }
  const side = /팔|매도|익절|손절/.test(msg) ? 'S' : /샀|매수|들어갔|진입/.test(msg) ? 'B' : '';
  const qm = /([\d,]+)\s*주/.exec(msg);
  let qty = qm ? Number(qm[1].replace(/,/g, '')) : 0;
  if (!qty && side === 'S' && /전부|다 팔|전량/.test(msg) && hit && hit.position) qty = hit.position;
  const pm = /\$\s*([\d,.]+)|([\d,]+(?:\.\d+)?)\s*(?:원|달러|불)/.exec(msg);
  const price = pm ? Number((pm[1] || pm[2]).replace(/,/g, '')) : 0;
  const tm = /(\d{1,2}):(\d{2})/.exec(msg) || /(\d{1,2})\s*시\s*(?:(\d{1,2})\s*분)?/.exec(msg);
  const time = tm ? String(tm[1]).padStart(2, '0') + ':' + String(tm[2] || '0').padStart(2, '0') : '';
  const date = /어제/.test(msg) ? addDays(today, -1) : today;
  const stock = hit ? hit.stock : ((/^([A-Za-z가-힣0-9]+)/.exec(msg) || [])[1] || '');
  if (!side || !price || !qty || !stock) return { reply: '(테스트용 흉내 답) 종목·매수/매도·가격·수량을 알려 주세요.', actions: [] };
  const tf = (/(\d+)\s*분봉/.exec(msg) || [])[1] || (/일봉/.test(msg) ? 'D' : '');
  const isOpen = hit && open.includes(hit);
  return {
    reply: '(테스트용 흉내 답) 체결 1건으로 정리했어요.',
    actions: [{ type: 'fill', ...fillBase, trade_id: isOpen ? hit.trade_id : '', stock, market: hit ? hit.mkt || '' : '', side, date, time, price, qty, tf: ['D', '60', '15', '5', '3', '1'].includes(tf) ? tf : '', grade: /좋았|잘 잡/.test(msg) ? 'A' : /추격|잘못/.test(msg) ? 'C' : '', kind: side === 'B' ? (isOpen ? '추가 매수(불타기)' : '신규 진입') : (hit && hit.avg_cost && price < hit.avg_cost ? '손절' : '익절'), note: msg.split(/[,.]\s+/).slice(1).join(', ').trim() }]
  };
}
