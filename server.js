// 메이플 MVP작 시세 자동수집 백엔드 (Render 무료티어용)
// 게임비트(gamebit.co.kr) 공개 시세 JSON을 사용해 서버별 "1억 메소 → 현금(원)" 시세를 제공.
// 로아땡은 Cloudflare 봇차단으로 서버측 접근 불가 → 게임비트 JSON으로 대체.
// Node 18+ (내장 fetch 사용).

const express = require('express');
const app = express();
// 매물 목록은 한 건마다 잠재/추옵 줄까지 담겨 와서 기본 100kb로는 모자랄 수 있음
app.use(express.json({ limit: '2mb' }));

// CORS 허용 (정적 HTML 계산기 + 옥션 페이지의 유저스크립트에서 호출 가능하게)
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// 게임비트 서버ID(sid) 매핑 — 주요 일반 서버
const SERVERS = {
  '오로라': 2115, '유니온': 2118, '스카니아': 2119, '루나': 2120,
  '제니스': 2121, '크로아': 2122, '베라': 2123, '엘리시움': 2124
};
const STATUS_URL = 'https://gamebit.co.kr/jdata2/maple/total_status.json';

// ---- 캐시 (원본 status 5분) ----
let cache = { status: null, ts: 0 };
const CACHE_MS = 5 * 60 * 1000;

async function getStatus(force) {
  if (!force && cache.status && Date.now() - cache.ts < CACHE_MS) {
    return { status: cache.status, httpStatus: 200, cached: true };
  }
  const r = await fetch(STATUS_URL, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      'Accept': 'application/json,text/plain,*/*',
      'Referer': 'https://gamebit.co.kr/maple'
    }
  });
  let status = null;
  const text = await r.text();
  try { status = JSON.parse(text); } catch (e) { status = null; }
  if (status) cache = { status, ts: Date.now() };
  return { status, httpStatus: r.status, cached: false, len: text.length };
}

app.get('/api/sise', async (req, res) => {
  try {
    const sid = parseInt(req.query.sid) || 2119; // 기본 스카니아
    const { status, httpStatus, cached, len } = await getStatus(!!req.query.debug);

    let price = null, updated = null;
    const servers = {};
    if (status) {
      for (const [name, id] of Object.entries(SERVERS)) {
        if (status[id]) servers[name] = Math.round(status[id].price);
      }
      if (status[sid]) { price = Math.round(status[sid].price); updated = status[sid].last_update; }
    }

    res.json({
      raoddaeng: price,          // 선택 서버의 1억 메소당 현금(원) — 프론트 호환 키
      price: price,
      sid: sid,
      servers: servers,          // 서버명 → 억당 원
      updated: updated,
      source: 'gamebit.co.kr',
      debug: req.query.debug ? { httpStatus, cached, len, keys: status ? Object.keys(status).length : 0 } : undefined
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---- 경매장 시세 릴레이 ----
// 옥션 웹은 넥슨 OTP 로그인 세션이 있어야 접근 가능해서 서버가 대신 조회할 수 없음.
// 대신 유저스크립트(userscript/auction-price-reporter.user.js)가 사용자 브라우저의
// 로그인 세션으로 옥션 페이지를 볼 때 화면에 보이는 가격을 읽어 여기로 보고하면,
// 계산기가 그 값을 폴링해서 가져다 씀. 메모리 저장이라 서버 재시작(무료티어 슬립 등) 시 초기화됨.
const auctionPrices = {}; // { [정규화된 아이템명]: { buy:{price,ts,url}, sise:{price,ts,url} } }
const normItem = (s) => (s || '').trim().replace(/\s+/g, ' ');
let lastUserscriptSeen = 0;

// 콜드스타트를 미리 깨우기 위한 가벼운 핑 (외부 요청 없음)
app.get('/api/ping', (req, res) => res.json({ ok: true, ts: Date.now() }));

// 유저스크립트가 살아있는지(설치/동작 여부) 진단용. 매 페이지 로드마다 유저스크립트가 호출.
// 옥션 헤더의 "검색 횟수 n/100". 유저스크립트가 옥션 페이지를 볼 때마다 같이 보고함.
let lastQuota = null; // { used, limit, ts }

app.post('/api/userscript-ping', (req, res) => {
  lastUserscriptSeen = Date.now();
  const q = req.body && req.body.quota;
  if (q && Number.isFinite(q.used) && Number.isFinite(q.limit)) {
    lastQuota = { used: q.used, limit: q.limit, ts: Date.now() };
  }
  res.json({ ok: true });
});
app.get('/api/userscript-ping', (req, res) => {
  const ageMs = lastUserscriptSeen ? Date.now() - lastUserscriptSeen : null;
  res.json({ seenRecently: ageMs !== null && ageMs < 5 * 60 * 1000, ageMs, quota: lastQuota });
});

app.post('/api/auction-price', (req, res) => {
  const { item, kind, price, url } = req.body || {};
  if (!item || !['buy', 'sise'].includes(kind) || !(price > 0)) {
    return res.status(400).json({ error: 'item, kind(buy|sise), price 필요' });
  }
  const key = normItem(item);
  if (!auctionPrices[key]) auctionPrices[key] = {};
  auctionPrices[key][kind] = { price: Math.round(price), ts: Date.now(), url: url || null };
  res.json({ ok: true, item: key, kind });
});

// ---- 매물 목록 릴레이 (매물 찾기 페이지용) ----
// 가격 하나가 아니라 "필터로 걸러진 매물 목록"을 통째로 주고받음.
// 필터 조합이 복잡해서 키로 매칭하는 대신, 가장 최근 보고 1건만 두고 프론트가
// "내가 검색을 띄운 시각 이후에 들어온 보고인지"(ts)로 판별함.
let lastListings = null; // { rows:[...], total, url, ts }

app.post('/api/auction-listings', (req, res) => {
  const { rows, total, url, sample, quota } = req.body || {};
  if (!Array.isArray(rows)) return res.status(400).json({ error: 'rows 배열 필요' });
  if (quota && Number.isFinite(quota.used) && Number.isFinite(quota.limit)) {
    lastQuota = { used: quota.used, limit: quota.limit, ts: Date.now() };
  }
  lastListings = {
    // 여러 페이지를 훑어온 표본이라 100건으로는 부족함
    rows: rows.slice(0, 1000),
    total: Number.isFinite(total) ? total : rows.length,
    url: url || null,
    sample: sample || null, // { pages:[1,23,45,…], limit, total, sortType }
    ts: Date.now()
  };
  res.json({ ok: true, count: lastListings.rows.length });
});

app.get('/api/auction-listings', (req, res) => {
  if (!lastListings) return res.json({ found: false });
  res.json({ found: true, ...lastListings });
});

app.get('/api/auction-price', (req, res) => {
  const key = normItem(req.query.item);
  const entry = auctionPrices[key];
  if (!entry) return res.json({ item: key, found: false });
  const candidates = [entry.buy, entry.sise].filter(Boolean);
  const best = candidates.length ? Math.min(...candidates.map(c => c.price)) : null;
  res.json({ item: key, found: true, buy: entry.buy || null, sise: entry.sise || null, best });
});

// 루트 접속 시 계산기 화면 제공 (API 안내는 /api/sise 참고)
app.get('/', (req, res) => res.sendFile(__dirname + '/mvp_calculator.html'));

// 매물 찾기 화면 (옥션 필터를 그대로 걸어서 조건에 맞는 매물을 목록으로 보여줌)
app.get('/listings', (req, res) => res.sendFile(__dirname + '/listings.html'));

// 유저스크립트 파일 (계산기 안내문의 다운로드 링크 대상)
app.use('/userscript', express.static(__dirname + '/userscript'));

// ---- 슬립 방지(자기 핑) ----
// Render 무료티어는 들어오는 요청이 15분쯤 없으면 잠들고, 다시 깨는 데 50초쯤 걸림.
// 그 50초 동안 유저스크립트 보고도 화면 폴링도 다 날아가서 "검색은 되는데 아무것도 안 들어오는"
// 상태가 됨. 그래서 깨어 있는 동안 스스로 주기적으로 한 번씩 찔러서 유휴로 안 빠지게 함.
//
// 주의: 이건 "이미 깨어 있을 때 잠들지 않게" 하는 것뿐임. 배포나 재시작 직후의 첫 콜드스타트는
// 여전히 생기고, 그건 화면 쪽 wakeBackend() 가 기다려서 처리함.
// 끄려면 Render 환경변수에 KEEPALIVE=off 를 넣으면 됨.
// 참고: 24시간 깨워두면 무료 인스턴스 시간(월 750시간)을 거의 다 씀 — 서비스를 하나만 둘 때 얘기.
const KEEPALIVE_MS = 10 * 60 * 1000;

function startKeepAlive() {
  if ((process.env.KEEPALIVE || '').toLowerCase() === 'off') {
    console.log('keepalive: off (KEEPALIVE=off)');
    return;
  }
  // Render 가 자동으로 넣어주는 공개 주소. 로컬에는 없으므로 로컬에선 동작하지 않음.
  const base = process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL;
  if (!base) {
    console.log('keepalive: 공개 주소를 몰라서 생략 (로컬 실행)');
    return;
  }
  const url = base.replace(/\/+$/, '') + '/api/ping';
  console.log('keepalive: ' + (KEEPALIVE_MS / 60000) + '분마다 ' + url);
  const timer = setInterval(() => {
    fetch(url).catch(e => console.log('keepalive 실패: ' + e.message));
  }, KEEPALIVE_MS);
  timer.unref?.(); // 종료를 막지 않도록
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log('listening on ' + PORT);
  startKeepAlive();
});
