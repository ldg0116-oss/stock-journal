# 주식 매매일지 — Claude Code 작업 가이드

운영자와 친구 2명이 쓰는 주식 매매일지 웹앱(PWA). 매매 기록·수익률·타점(일봉/분봉 차트)·복기·일지. 설치·사용법은 `README.md`.

## 구조
- `index.html` 한 파일에 화면 전부(HTML·CSS·JS, 빌드 도구 없음). 차트는 TradingView Lightweight Charts 4.2.0(CDN), 글꼴 Pretendard(CDN).
- `config.js`: 서버 주소 `API_URL`(구글 앱스스크립트 웹 앱 …/exec). localhost에서 열면 무시하고 `/api`(테스트 서버) 사용.
- `apps-script/Code.gs`: 서버. 구글 앱스스크립트 프로젝트 '주식매매일지 서버'(운영자 드라이브)에 배포. 2026-12-16 v4 배포됨(배포 버전 2). Claude가 배포할 때(운영자가 맡긴 경우): 내장 브라우저에서 운영자가 구글 로그인 → 편집기에서 GitHub의 Code.gs로 전체 바꾸기(붙여넣기 단축키는 안 먹음, Monaco `executeEdits`로 넣고 원본과 같은지 확인) → Ctrl+S → 배포 → 배포 관리 → 연필 → 버전 '새 버전' → 배포(새 배포를 만들면 주소가 바뀌니 하지 말 것) → 앱에서 `ping`으로 버전 확인. 데이터는 운영자 드라이브의 시트 '주식매매일지 DB'(`users`·`records`·`candles` 탭, 모든 칸 글자 형식).
- `dev/server.js`: 로컬 테스트 서버. Code.gs를 그대로 실행하고 구글 서비스(시트·캐시·속성·UrlFetch 등)는 흉내. 데이터는 `dev/data/db.json`(git 제외).
- `dev/ai_mock.js`: 로컬용 가짜 Claude(`db.json`의 `props.ANTHROPIC_API_KEY`가 `mock`일 때). 요청 모양·JSON 스키마 규칙(union ≤16, 선택 ≤24, additionalProperties:false 등)을 검사한 뒤 단순 규칙으로 답을 만듦.
- `dev/make_icons.py`: 아이콘 PNG 생성(라이브러리 없이).

## 데이터 모양 (records 탭의 json, AI 타점 분석의 재료)
- trade: `sym name mkt(KOSPI|KOSDAQ|KONEX|US) cat ref setup tags[] plan{stop,target,reason,conf,emo} review{follow,mistakes[],good,bad,next,score,done,at} star metrics{mfe,mae,after20} fills[]`
  - `cat`: 공부 분류(남의 매매를 공부용으로 넣은 것, 예: '주덕'). 비어 있으면 본인 실전 매매. `ref`: 공부 기록 출처(글 제목·링크).
  - `study`(공부 매매만): `{v:1, pattern, rows:[[이름, 값]], f:{숫자 특징}}` = 첫 매수 시점의 전일·당일 수급(외국인·기관·개인), 등락·갭, 당일 범위 내 위치, 5·20·60일선 대비, 거래량 배수, 연속 상승·하락, 20일 고점 대비, 결과. 화면은 매매 화면의 '📊 타점 당시 상황' 카드(`studyHTML`).
- fill: `id side(B|S) date time(현지) price qty fee feeManual grade(A|B|C) tf(D|60|15|5|3|1) kind note src('ai'=AI 채팅으로 등록)`
- journal: id `j_<아이디>_<날짜>`, `date market plan review lesson emo score`
  - 공부 분류 노트: id `jc_<아이디>_<분류>_<날짜>`, `cat date note`. 분류별 학습 정리는 id `jc_<아이디>_<분류>_learn`, `kind:'learn'`. 일반 일지·달력에는 안 나오고 분류 보기 맨 위(🧠 학습 정리, 📒 노트)에만 나옴(`catBoardHTML`).
- settings: id `s_<아이디>`, `feeKR taxKR feeUS setups signals mistakes emotions`
- candles: key `I|<야후심볼>|<날짜>` → `{base(분), off(초), bars:[[UTC초,o,h,l,c,v]]}`
- 손익 계산은 평균단가 방식(`calc()`), 원화·달러 따로 집계.
- 키 이름을 바꾸면 기존 시트 데이터와 내보내기(`exportJSON`의 guide)도 같이 맞출 것.

## 서버 API (POST, text/plain JSON `{action, token, ...}` → `{ok, data | code, error}`)
`ping login me logout passwd addUser resetPw list save(rec, meta, base) del search daily intraday flow(sym, to, n) export ai(text, images, ctx, history)`
- 로그인: 첫 로그인 = 관리자 생성. 관리자는 `users` 탭 '관리자' 칸이 `Y`(2026-12-14부터 운영자 동근·식장가 둘 다 관리자: 계정 만들기·비번 초기화·공부 분류 같이 보기). 비밀번호는 salt+SHA-256. 토큰은 Script Properties(90일). 각자 계정 유지(운영자 결정, 2026-12-06).
- 수급(v4, `flow_`): 국내 종목의 외국인·기관·개인 순매수 수량. 네이버 `m.stock.naver.com/api/stock/<코드>/trend?pageSize=n&bizdate=<to 다음 날>`(한 번에 최대 60거래일, bizdate '앞'까지를 돌려줌 → 과거 날짜도 조회 가능). 결과 `{rows:[[날짜, 외국인, 기관, 개인, 종가]]}` 최신 먼저.
- 차트: 국내 일봉 네이버 `siseJson`, 그 외 야후 v8 chart. 브라우저에서 직접 호출은 CORS로 막혀서 반드시 서버 경유.
- `me`는 `ai`(키 있음), `aiUse`(이번 달 사용 `{n, usd}`, Script Properties `aiuse:YYYY-MM`), `server`(SERVER_VERSION, 지금 4)도 돌려줌. 화면은 `server`가 2 미만이면 '서버 새 버전 필요' 안내.

## AI 기록 (화면 `#/ai`, 서버 `ai_`)
- 모델 `claude-opus-5-5`(운영자가 고름). 키는 Script Properties `ANTHROPIC_API_KEY`(운영자가 직접 넣음, 코드·저장소·대화에 쓰지 않기). 하루 한도 `AI_DAILY`(사람당 100).
- Apps Script라 SDK 없이 `UrlFetchApp`으로 `POST /v1/messages`(헤더 `anthropic-version: 2026-10-21`, `anthropic-beta: server-side-fallback-2026-07-01`, 본문 `fallbacks: "default"`).
- 매번 한 턴짜리 요청: 사용자 메시지 안에 `<context>`(화면이 만든 보유·최근 매매·선택 목록, `aiCtx()`), `<recent_chat>`(최근 6개, `[등록함]/[등록 안 함]` 표시), `<message>`, 사진(최대 4장, 화면에서 1568px JPEG로 줄임).
- 답 형식은 구조화 출력(`output_config.format` json_schema, `aiSchema_()`): `{reply, actions[]}`, action은 `fill | info | journal` 셋 중 하나(anyOf). 모르는 값은 `""`/`0`/`[]`, fee만 `-1`=자동. 시스템 프롬프트는 `AI_SYSTEM`(캐시).
- 새 종목은 서버가 `search_`로 `candidates`를 붙임. 화면은 미리보기 카드 → 사용자가 **등록**을 눌러야 `save`. 대상 매매: trade_id(내 것) → 같은 종목 보유 중 → (info만) 최근 매매 → 없으면 새 매매.
- 실제 API 호출은 운영자 키가 있어야 시험 가능. 로컬은 `mock` 키로 화면 흐름만 시험.
- **운영자는 유료라서 안 쓰기로 함(2026-12-06).** 키가 없으면 AI 탭·설정 카드는 숨김(`setNav`). 앱은 서버 v1에서도 정상이지만, 공부 분류를 친구 쪽 데이터에서까지 빼려면 v2 배포 필요(아래 화면 메모).
- 대신 운영자가 Claude Code 대화로 "○○ 샀어"라고 하면 Claude가 앱에 넣어 줌: 운영자가 로그인해 둔 브라우저 창(배포 앱)에서 화면 조작으로 매매·체결 입력. 비밀번호는 Claude가 입력하지 않음(로그아웃돼 있으면 운영자에게 로그인 부탁).

## 화면 메모
- **방향(운영자 결정 2026-12-16): 보유·잔고가 아니라 분석 중심.** 보유 현황은 증권사 앱에서 보면 되므로 여기서는 내가 들어간 타점, 앞으로 볼 자리(JAI), 복기, 전날 외국인·기관 수급 분석을 앞에 둠. 새 기능도 이 방향으로(보유 수량·평가금액을 앞세우지 않기).
- 아래 탭: **분석**(첫 화면 `#/home`, `renderHome`) · **타점**(`#/trades`, 매매 기록 목록) · 일지 · 수익률 · 설정(AI 기록 탭은 키 있을 때만).
- 분석 화면은 **예상 / 복기 두 칸**(운영자 요청 2026-12-16, `renderHome`, 고른 칸은 localStorage `sj_htab`).
  - 🔮 예상(다음 거래일): 🤖 JAI 볼 자리(`jaiHomeHTML`: 후보마다 매수·1차 매도·2차 매도·손절 4칸, 같은 조건의 과거 성적, 구간 막대, 기법·근거·주의 접기, 📈 차트에 매수·매도·손절 선 / 대기·관찰·보류 접기 / 의견) → 📊 수급 분석 → 📌 매매 계획 · 💡 투자 신념.
  - 🔁 복기(지난 것): 전 거래일에 준 타점 결과(`cmpHomeHTML`) → 🧪 JAI 타점대로 했다면(가상 매매 누적·건별, `vtHomeHTML`) → 🎯 최근 타점(나와 친구 실전 5건, 자동 타점 분석 꼬리표) → 🏁 기법별 성적(과거 검증·가상·두 분 실제·주덕 실제 표, `techHomeHTML`).
  - JAI 카드는 노트 글을 `jaiParse`로 읽어 그림(■ 제목과 '1. 종목 종가(등락) [기법 · 관심] 구간 A~B (돌파선 C)', '타점: 매수 … · 1차 매도 … · 2차 매도 … · 손절 …', '기법:', '성적:', '근거:', '주의:', 복기 '이름 [기법]: … 손익 +n%', 가상 매매 '이름 [기법] 진입 → 결과', 기법별 성적 '이름: 과거 … / 가상 … / 두 분 … / 주덕 …' 줄 형식에 의존). 차트용 숫자만 기록의 `d`(`{v:2, date, next, fd, p:[[이름,코드,시장,종가,등락,구간아래,구간위,돌파선,기법,관심,1차매도,2차매도,손절]], w:[…대기]}`)에서 가져옴. 글을 못 읽으면 글 그대로 보여 줌.
  - 자동 타점 분석(`entryAna`, `loadEntryAna`): 첫 매수가 일봉에서 어떤 자리였는지 화면이 직접 계산(어떤 기법의 자리였는지 추정 ①②③⑤, 돌파선 대비·몇 번째 눌림·전일까지의 5·20일선 대비·당일 범위 위치·갭·거래량 배수·매수 뒤 5거래일 최고/최저). 매매 상세에도 🎯 타점 분석 카드(`#eana`, `study`가 있는 공부 매매는 기존 📊 타점 당시 상황 카드). 서버가 v4 이상이면 전일·당일 외국인·기관 수급도 붙음(`getFlow`·`entryFlow`, 금액 = 순매수 수량×그날 종가 어림, 전일 동반 순매수/순매도는 꼬리표).
- 타점 목록: 보유/청산 묶음 없이 가장 최근에 들어간 타점 순. 줄마다 첫 매수 '날짜 시각 매수 가격' + 적어 둔 근거 + 결과는 수익률(%)을 크게(금액은 작게), 진행 중이면 이후 최고·최저(%). 거르기: 전체 / 복기 필요 / A급 타점 / ⭐ 모범 / 진행 중.
- 게시판(2026-12-07 운영자 요청. 2026-12-16부터 분석 화면 아래쪽, 그 전에는 매매 목록 맨 위): 📌 매매 계획 = 내 일지 `plan` 중 가장 가까운 미래 날짜 → 오늘 → 가장 최근(`boardPlan`), '■'로 시작하는 줄은 굵게. 💡 투자 신념 = 내 설정 기록의 `beliefs`(한 줄에 하나, 첫 화면에서 바로 고침). 접힘 상태는 localStorage `sj_bplan`·`sj_bbelief`. 일지 칸은 글 길이만큼 자동으로 늘어남.
- 기록 보기 기본값은 '모두'(`S.who='all'`, 운영자 요청 2026-12-06). 수익률은 모두 합친 값 + '사람별' 표.
- 공부 분류(2026-12-06): 위쪽 보기 선택의 '공부 (남의 매매)' 묶음에서 `S.who='cat:<이름>'`을 고르면 그 분류 매매만 보임(목록·수익률·일지 달력). '모두'·'내 기록'·사람별 보기에서는 `cat` 있는 매매가 빠짐(`visible()`). 분류 이름 목록은 설정 `cats`(기본 `[]`) + 내 기록에 있는 분류(`allCats()`).
- 공부 분류는 **본인 + 관리자가 봄**(운영자 결정 2026-12-14. 그 전 2026-12-07에는 본인만). 관리자가 아닌 사람은 불러올 때 남의 `cat` 매매·노트를 버림(`othersCat()`: `refresh`·캐시·JSON 내보내기). 관리자는 분류 보기에서 남의 공부 매매·노트·학습 정리를 **보기 전용**으로 봄(노트에 이름 표시, 고치기는 본인 것만 — 서버 `save_`·`del_`이 주인만 허용). 서버 v3은 `list_(me)`·`export_(me)`에서 관리자가 아니면 남의 `cat` 기록을 안 보냄(v2는 관리자에게도 안 보냄 → v2가 배포돼 있으면 v3으로 재배포해야 같이 보임, v1은 다 보내고 화면이 거름).
- 매매 화면 차트 기본(2026-12-06): 보유 중 = 일봉. 청산했고 체결 시각이 있으면 3분봉 타점 + 아래에 일봉(`#chart2`, `drawDaily2`). `CH.reset`.
- 차트: 야후 국내 분봉은 15:00~15:30이 비어 있음(야후 쪽 한계). 데이터 밖 시각의 체결(장 막판·시간외)은 같은 날 가장 가까운 봉에 `(시각)`을 붙여 표시(`markersFor`).

## JAI (2026-12-14, 운영자 요청)
- 주덕 타점·관점 학습 정리(`jc_ldg0116_주덕_learn`의 ①~⑤, 체크리스트)를 기준으로, 장이 끝날 때마다 다음 거래일에 볼 종목·구간·근거를 적고 전날 후보를 그날 결과와 대조하는 기록. 매수 추천이 아니라 '배운 기준에 맞는 자리인지' 점검(투자 자문 아님 → 글에도 그렇게 적음).
- 저장: 공부 분류 `JAI`의 노트. 날짜별 `jc_ldg0116_JAI_<작성일>`(`cat:'JAI', date, note`), 기준·검증 기록 `jc_ldg0116_JAI_learn`(`kind:'learn'`). 주인은 운영자, 관리자끼리 같이 봄.
- 화면: 분석(첫 화면) 맨 위 🤖 JAI 카드와 📊 수급 분석 카드(위 '화면 메모' 참고) → '지난 JAI·기준 보기'는 타점 탭의 분류 보기 `cat:JAI`(🧠 기준·검증 기록, 📒 노트). 분류 이름 상수 `JAI`.
- 계산: `private/jai/`(저장소 밖·git 제외, 네이버·야후 공개 시세만 사용, 키 없음). 강의에서 온 기법 규칙은 **유료 자료라 이 공개 저장소(코드·안내서)에 적지 않음** → 규칙은 `tech.js`, 설명은 시트의 주덕 학습 정리(■ 0)에만.
  - `jai.js`: 매일 계산. `node jai.js [--watch "종목,종목"]` → 초안과 `out/jai_<날짜>.json`, `--rows [--date 날짜]` → 시트에 넣을 행(`out/opinion_<날짜>.txt`가 있으면 'JAI 의견'으로 붙임), `--trades`/`--trades-add` → 실제 매매 목록 보기/합치기(`state/trades.json`). 기준일은 스스로 고름(마지막으로 장이 끝난 거래일). 이미 만든 날짜는 저장된 초안을 다시 보여 줌(`--force`로 다시 계산).
  - `mkt.js`: 전 종목 일봉 보관소(`cache/`). `tech.js`: 기법 규칙(매일 계산과 과거 검증이 같이 씀). `bt.js`(+`bt_fetch.js`): 2025-01부터 전 종목 과거 검증 → `state/cells.json`(기법×지수×수급별 성적표). 검증을 다시 할 때: `node mkt.js && node bt.js events && node bt_fetch.js && node bt.js`.
  - 후보 선별(2026-12-16): 두 해(2025·2026) 모두 평균이 플러스였던 조합만 후보로 올리고 나머지 기법 자리는 '관찰'. 기계적으로 다 따라 사면 대부분 마이너스였음 → 운영자에게 성적을 말할 때 이 점과 표본 수를 같이 알리기.
- 매일 실행: Claude 앱 예약 작업 `jai-daily`(평일 16:10쯤). 앱이 켜져 있어야 돎. 시트에는 Google Sheets 커넥터로 씀(새 행은 append, 있던 행은 update). **2026-12-14·15 실행은 시트 도구 승인 창에서 멈춰 기록이 안 됐음** → 운영자가 예약 작업에서 '지금 실행' 뒤 승인(항상 허용)을 한 번 해 줘야 자동으로 돎. 그 이틀치는 2026-12-16에 Claude가 대화에서 직접 넣음(시트 50~52행).
- 기준을 고칠 때는 `jai.js`의 `classify`·`score`와 노트 안 '고르는 기준' 글을 같이 고침. 주덕 타점이 새로 오면 주덕 학습 정리를 먼저 고치고 JAI 기준에 반영.

- 가상 매매(2026-12-16 운영자 요청: "JAI가 준 타점대로 매매했다면 수익률이 어땠는지 계속 팔로우"): 12/15 종가 신호부터 새 장부 `state/ledger2.json`. 후보뿐 아니라 그날 나온 기법 신호를 전부 따라가 기법별 성적을 쌓음(`grade`: pick 후보 / more 후보였지만 순위 밖 / wait 대기 / obs 관찰). 규칙은 노트의 '규칙:' 줄에 적힘(절반 +5%·절반 +10%, -5% 손절, 비용 0.23% 뺌). 이전 규칙(12/14까지 후보, `state/ledger.json`)은 끝날 때까지만 따로 한 줄로. 규칙을 바꾸면 과거 성적과 섞이므로 운영자에게 알리고 새 장부로 나눌 것.
- 실제 매매의 기법별 수익률: `state/trades.json`(동근·식장가·주덕 체결)을 첫 매수 자리로 기법에 나눠 집계(`classifyTrade`, 추정). 운영자가 대화로 주는 매매·주덕 타점은 시트에 기록한 뒤 여기에도 넣기(매일 작업도 새 매매를 합침).

## 공부 기록 넣기 (주덕 등 남의 매매일지)
- 운영자가 글 요약·차트 캡처를 주면 Claude가 JSON을 만들어 배포 앱 설정 → '기록 한꺼번에 넣기'에 붙여넣고 '확인하기' → 'N건 저장'. 형식: `{"trades":[{sym,name,mkt,cat,ref,setup,tags,plan,review,star,fills:[{side,date,time,price,qty,fee,grade,tf,kind,note}]}]}` (`importParse`). 같은 종목·분류·체결이 이미 있으면 건너뜀.
- 브라우저 도구의 `form_input`은 JSON 글자를 거부함 → 칸을 누르고 `computer type`으로 입력.
- 수급(외국인·기관·개인 순매수 수량, 날짜별)은 네이버 `https://m.stock.naver.com/api/stock/<종목코드>/trend?pageSize=10`(JSON: `bizdate foreignerPureBuyQuant organPureBuyQuant individualPureBuyQuant`). 일봉·분봉은 로컬 테스트 서버의 `daily`·`intraday`로 받아 `study` 특징을 계산.
- 공부 데이터(남의 유료 글 내용, 강의 PDF)는 공개 저장소에 넣지 않음(`*.pdf`와 `private/`는 `.git/info/exclude`로 막아 둠. 폴더를 새로 받으면 다시 막을 것). 계산 스크립트·원본도 저장소 밖에 둠.
- 캡처의 B(빨강)=매수, S(파랑)=매도. 가격은 오른쪽 가격 눈금으로 읽고, 서버 `intraday`(로컬 테스트 서버로도 실제 시세 조회 가능)의 1분봉 범위 안에 들어가는 분으로 맞춤. 수량은 글에 없으면 표시 1개 = 1주, 추정한 값은 체결 메모에 '대략값'·'추정'이라고 적기. 포지션이 0이 되면 매매를 나눔(예: 돌파 매매 / 다음 날 꼬인 매매).

## 작업 방식
- 사용자는 개발자가 아님. 진행 메시지까지 모두 한국어로 쉽게. 짧고 실행 중심.
- 확인은 로컬 테스트 서버로: preview `stock-journal-local`(포트 8091, `node dev/server.js`). 실제 데이터에 안 닿음. 모바일 크기로 확인.
- `Code.gs`를 고치면 운영자가 앱스스크립트에 다시 붙여넣고 '새 버전'으로 재배포해야 함 → 꼭 알려 주기. 가능하면 서버는 덜 고치고 화면(`index.html`)에서 처리.
- 저장소는 공개: 매매 데이터·내보낸 파일·비밀번호·토큰을 커밋하지 않기(`.gitignore` 확인).
- 배포: 저장소 `ldg0116-oss/stock-journal`(공개, 브랜치 `main`), `main`에 push → GitHub Pages → https://ldg0116-oss.github.io/stock-journal/ (1~2분 뒤 반영). 커밋 메시지는 한국어로 짧게.

## 앞으로 (운영자 계획)
- 쌓인 '잘된 타점'(grade A, star, 근거 신호, 분봉 원본)을 분석해 AI가 타점을 제안하는 기능. 분석 재료는 설정 → 'AI 분석용 JSON' 내보내기 또는 서버 `export` 액션.
