import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { rejectReason } from '../app/lib/local_guard.mjs';

test('GUARD 앱 화면·주소창·node/curl 요청은 받는다', () => {
  // 앱 화면의 fetch(같은 출처)
  assert.equal(rejectReason({ host: '127.0.0.1:4310', origin: 'http://127.0.0.1:4310', 'sec-fetch-site': 'same-origin' }, 'POST', '/api/export'), null);
  assert.equal(rejectReason({ host: 'localhost:4342', origin: 'http://localhost:4342' }, 'POST', '/api/settings'), null);
  assert.equal(rejectReason({ host: '[::1]:4310', origin: 'http://[::1]:4310' }, 'POST', '/api/settings'), null);
  // 같은 출처의 GET(img·video·fetch는 Origin 없이 오기도 함)
  assert.equal(rejectReason({ host: '127.0.0.1:4310', 'sec-fetch-site': 'same-origin' }, 'GET', '/api/restore/thumb/3'), null);
  // 주소창·바로 가기로 연 첫 화면
  assert.equal(rejectReason({ host: '127.0.0.1:4310', 'sec-fetch-site': 'none' }, 'GET', '/'), null);
  // node 시험·curl(Origin·Sec-Fetch 없음)
  assert.equal(rejectReason({ host: '127.0.0.1:4310' }, 'POST', '/api/state'), null);
});

test('GUARD 다른 웹사이트의 위조 요청·DNS 재바인딩은 거부한다', () => {
  // 다른 사이트에서 보낸 POST(text/plain 단순 요청 — 브라우저가 미리 묻지 않음)
  assert.match(rejectReason({ host: '127.0.0.1:4310', origin: 'https://evil.example' }, 'POST', '/api/export'), /다른 웹사이트/);
  assert.match(rejectReason({ host: '127.0.0.1:4310', origin: 'null' }, 'POST', '/api/restore/exit'), /다른 웹사이트/);
  // 같은 컴퓨터의 다른 포트(다른 로컬 서버)도 다른 출처
  assert.match(rejectReason({ host: '127.0.0.1:4310', origin: 'http://127.0.0.1:8080' }, 'POST', '/api/settings'), /다른 웹사이트/);
  // Origin 없이 오는 다른 사이트의 GET(img 태그 등)
  assert.match(rejectReason({ host: '127.0.0.1:4310', 'sec-fetch-site': 'cross-site' }, 'GET', '/api/folders/roots'), /다른 웹사이트/);
  // DNS 재바인딩: Host가 공격자 도메인 — 화면 파일까지 거부
  assert.match(rejectReason({ host: 'evil.example:4310' }, 'GET', '/api/settings'), /이 컴퓨터 주소/);
  assert.match(rejectReason({ host: 'evil.example:4310' }, 'GET', '/'), /이 컴퓨터 주소/);
  assert.match(rejectReason({}, 'GET', '/api/state'), /이 컴퓨터 주소/);
  // 화면 파일 예외는 GET만
  assert.match(rejectReason({ host: '127.0.0.1:4310', origin: 'https://evil.example' }, 'POST', '/'), /다른 웹사이트/);
});

test('GUARD 실제 HTTP 요청 헤더로 판정(node fetch는 Origin을 보내지 않음)', async () => {
  const seen = [];
  const server = http.createServer((req, res) => { seen.push(rejectReason(req.headers, req.method, new URL(req.url, 'http://x').pathname)); res.end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    await fetch(`http://127.0.0.1:${port}/api/state`);
    await fetch(`http://127.0.0.1:${port}/api/export`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'text/plain' }, body: '{}' });
  } finally { server.close(); }
  assert.equal(seen[0], null);
  assert.match(seen[1], /다른 웹사이트/);
});
