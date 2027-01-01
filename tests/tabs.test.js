// 메뉴를 모두 열어 화면 오류가 나는지 본다
const L = require('./lib.js');
const walk = who => async ({ b, url }) => { const P = await L.person(b, url, L.newDB(), 'A', who); try { await P.login();
  const ts = await P.pg.evaluate(() => [...new Set([...document.querySelectorAll('#side [data-tab]')].filter(b => b.style.display !== 'none').map(b => b.dataset.tab))]);
  L.yes(ts.length > 20, '메뉴 수가 너무 적음: ' + ts.length); for (const t of ts) { await P.tab(t); await L.sleep(90); L.same(P.errs, [], t + ' 화면 오류'); const open = await P.pg.evaluate(() => [...document.querySelectorAll('[id^=tab-]')].filter(e => e.style.display !== 'none').map(e => e.id.slice(4))), want = t === 'buy' ? ['list'] : ['health', 'rad', 'equip'].includes(t) ? ['edu'] : t === 'receipt' && who.role ? ['vault'] : [t]; L.same(open, want, t + ' 를 눌렀을 때 열린 화면'); }
} finally { await P.ctx.close(); } };
module.exports = { run: (b, S, f) => f({ b, url: S.url }), tests: [['직원이 보는 메뉴 모두', walk({})], ['원장이 보는 메뉴 모두', walk({ role: 'owner', geo: true, gh: true, ovs: true })]] };
