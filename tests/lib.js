// 시험 도구: 앱을 떨어진 크롬에서 열고, 서버는 흉내로 바꾼다. 운영 서버에는 닿지 않는다.
const http = require('http'), fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..'), HOOK = ';window.T=s=>eval(s);';
process.env.TZ = 'Asia/Seoul'; // 크롬이 물려받음. 안 그러면 바쁠 때 document.lastModified가 UTC로 나와 새 버전이 있는 줄 알고 새로 읽음
const NOW = '2027-01-13T10:00:00+09:00'; // 시험 시각: 2027-01-13 수요일 오전 10시(한국)
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.webmanifest': 'application/json' };
// 파일을 읽어 안쪽 함수까지 부를 수 있게 마지막에 창구(window.T)를 하나 단다. 저장소의 파일은 바꾸지 않는다
const hook = s => { const i = s.lastIndexOf('})();'); if (i < 0) throw new Error('끝 모양이 바뀌었어요: })();'); return s.slice(0, i) + HOOK + s.slice(i); };
const source = f => hook(fs.readFileSync(path.join(ROOT, f), 'utf8'));
const SRC = {};
function serve(over = {}) { // over: { 'index.html': 바꾼 내용 }
  const st = { lm: new Date(Date.parse(NOW) - 864e5).toUTCString() };
  const srv = http.createServer((q, r) => { let u = decodeURIComponent(q.url.split('?')[0]).slice(1); if (!u || u.endsWith('/')) u += 'index.html';
    const f = path.join(ROOT, u); let b; try { b = over[u] || (/(^|cal\/)index\.html$/.test(u) ? SRC[u] || (SRC[u] = source(u)) : fs.readFileSync(f)); } catch (e) { r.writeHead(404); return r.end(); }
    r.writeHead(200, { 'content-type': TYPES[path.extname(u)] || 'application/octet-stream', 'last-modified': st.lm }); r.end(b); });
  return new Promise(z => srv.listen(0, '127.0.0.1', () => z({ url: `http://localhost:${srv.address().port}/`, st, close: () => { srv.closeAllConnections(); srv.close(); } })));
}
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url'), sec = Math.floor(Date.parse(NOW) / 1000);
const TOKEN = b64({ alg: 'HS256' }) + '.' + b64({ sub: 'u1', exp: sec + 864000, aal: 'aal1' }) + '.x';
const sleep = ms => new Promise(z => setTimeout(z, ms));
const newDB = () => ({ led: {}, inv: { items: [1, 2, 3].map(i => ({ id: i, name: '시험약' + i, unit: '개', cat: 'gh', active: true, sort: i, opening: 100, min_qty: 0 })), tx: [], days: [], lots: [] } });
// 한 사람의 화면 하나. st 로 서버를 느리게·끊기게·거절하게 만든다
async function person(browser, url, DB, name, who = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, timezoneId: 'Asia/Seoul', locale: 'ko-KR' }), pg = await ctx.newPage();
  const P = { pg, ctx, name, calls: [], saves: [], errs: [], dialogs: [], st: { down: false, lag: {}, err: {}, lost: {}, http: 0, hang: {} } }, st = P.st;
  pg.setDefaultTimeout(10000); await pg.clock.install({ time: NOW });
  pg.on('pageerror', e => P.errs.push(e.message)); pg.on('dialog', d => { P.dialogs.push(d.type()); (P.accept ? d.accept() : d.dismiss()).catch(() => {}); });
  await ctx.route(u => u.hostname !== 'localhost' && !/supabase\.co$/.test(u.hostname), r => r.abort());
  await ctx.route(/supabase\.co/, async r => {
    const q = r.request(), H = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }, fn = new URL(q.url()).pathname.split('/').pop();
    if (q.method() === 'OPTIONS') return r.fulfill({ status: 204, headers: H }).catch(() => {});
    let a = {}; try { a = q.postDataJSON() || {}; } catch (e) {} P.calls.push(fn);
    if (st.down) return r.abort('internetdisconnected').catch(() => {});
    if (st.http) return r.fulfill({ status: st.http, headers: H, body: '{}' }).catch(() => {});
    const J = (o, s = 200) => r.fulfill({ status: s, headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(o ?? null) }).catch(() => {});
    if (fn === 'token') return J({ access_token: TOKEN, token_type: 'bearer', expires_in: 864000, expires_at: sec + 864000, refresh_token: 'r', user: { id: 'u1', email: 'x@y', factors: [] } });
    if (fn === 'user') return J({ id: 'u1', factors: [] }); if (fn === 'logout' || fn === 'health') return J({});
    if (st.hang[fn]) return; if (st.lag[fn]) await sleep(st.lag[fn]);
    const er = st.err[fn]; if (er) { if (typeof er === 'object') { if (er.n-- > 0) return er.net ? r.abort('failed').catch(() => {}) : J({ message: er.msg, code: 'P0001' }, 400); } else return J({ message: er, code: 'P0001' }, 400); }
    const done = (o, s) => st.lost[fn] ? r.abort('failed').catch(() => {}) : J(o, s); // lost: 서버는 처리했는데 답이 오지 않음
    if (fn === 'whoami') return J({ id: name, name, role: 'staff', ledger: true, inv: true, care: true, ...who });
    if (fn === 'staff_list') return J([{ id: 'A', name: '직원가' }, { id: 'B', name: '직원나' }]);
    if (fn === 'ledger_get') { const d = DB.led[a.p_day]; return J({ day: d ? d.day : null, rows: d ? d.rows : [] }); }
    if (fn === 'ledger_save') { P.saves.push({ fn, ...a }); const o = DB.led[a.p_day]; if (o && o.day.status === 'closed') return J({ message: 'CLOSED', code: 'P0001' }, 400);
      DB.led[a.p_day] = { day: { status: 'draft', day: a.p_day, ...a.p, note: a.p.note || null, updated_by: name, updated_at: NOW }, rows: a.p_rows.map(x => ({ ...x, chart: x.chart || null, memo: x.memo || null })) }; return done(null); }
    if (fn === 'ledger_close') { P.saves.push({ fn, ...a }); DB.led[a.p_day].day.status = a.p_close ? 'closed' : 'draft'; return done(null); }
    if (fn === 'inv_all') return J(DB.inv);
    if (fn === 'inv_item_flag') { P.saves.push({ fn, ...a }); const it = DB.inv.items.find(i => i.id === a.p_id); if (a.p_kind === 'order') it.ordered_at = a.p_on ? NOW.slice(0, 10) : null; else it.mute = a.p_on; return done({ ordered_at: it.ordered_at || null, mute: !!it.mute }); }
    if (fn === 'inv_save') { P.saves.push({ fn, ...a }); const I = DB.inv;
      for (const x of a.p_rows) { I.tx = I.tx.filter(t => !(t.item === x.item && t.day === a.p_day)); if (x.out || x.in || x.cnt != null) I.tx.push({ item: x.item, day: a.p_day, out: x.out, in: x.in, cnt: x.cnt }); }
      if (a.p_note != null) { I.days = I.days.filter(d => !(d.day === a.p_day && d.cat === a.p_cat)); if (a.p_note.trim()) I.days.push({ day: a.p_day, cat: a.p_cat, note: a.p_note.trim() }); } return done(null); }
    if (fn === 'comp_data' || fn === 'welfare_data') return J(null);
    return J([]); });
  P.T = s => pg.evaluate(s => window.T(s), s);
  P.tab = t => pg.evaluate(t => document.querySelector(`#side [data-tab=${t}]`).click(), t);
  P.skip = async ms => { await pg.clock.runFor(ms); await sleep(60); }; // 기다리는 대신 시계를 돌림
  P.until = async (f, what, ms = 9000) => { for (const t = Date.now(); Date.now() - t < ms; await sleep(25)) if (await f()) return; throw new Error('기다려도 안 됨: ' + what); };
  P.count = fn => P.calls.filter(x => x === fn).length;
  P.login = async () => { await pg.goto(url); await pg.fill('#li-id', 'a'); await pg.fill('#li-pw', 'b'); await pg.click('#li-btn'); await pg.waitForSelector('#app', { state: 'visible' }); await P.until(() => P.count('welfare_data') > 0, '첫 자료'); await P.until(() => P.T('!rfP'), '첫 자료 받기 끝'); };
  return P;
}
const show = x => { const s = JSON.stringify(x); return s && s.length > 300 ? s.slice(0, 300) + '…' : s; };
const same = (got, want, what) => { if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}\n      나온 값 ${show(got)}\n      맞는 값 ${show(want)}`); };
const yes = (c, what) => { if (!c) throw new Error(what); };
module.exports = { ROOT, NOW, source, serve, person, newDB, sleep, same, yes };
