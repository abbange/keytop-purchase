// 회귀 테스트: node tests/run.js [묶음 ...]   묶음 = calc cal flow tabs (안 적으면 모두)
const { chromium } = require('playwright'), L = require('./lib.js');
process.on('unhandledRejection', () => {}); // 화면을 닫을 때 기다리던 것이 끊기는 소리. 시험 결과는 따로 센다
const ALL = { calc: './calc.test.js', cal: './cal.test.js', flow: './flow.test.js', tabs: './tabs.test.js' };
async function runGroup(browser, g, { over, only, stop, first, limit = 90000 } = {}) { // 결과 [{ name, ok, err }]
  const S = await L.serve(over), out = [], M = require(ALL[g]);
  try { const env = M.open ? await M.open(browser, S) : null;
    for (const [name, f] of first ? [...M.tests].sort((a, b) => first(b[0]) - first(a[0])) : M.tests) { if (only && !only(name)) continue; const t = Date.now(); let err = null;
      let tm; try { await Promise.race([M.open ? f(env) : M.run(browser, S, f), new Promise((_, no) => tm = setTimeout(() => no(Object.assign(new Error('끝나지 않음'), { hang: true })), limit))]); } catch (e) { err = e; } clearTimeout(tm);
      out.push({ name, ok: !err, err, ms: Date.now() - t }); if (err && err.hang) return out; if (err && stop) break; }
    if (env && env.close) await env.close();
  } catch (e) { out.push({ name: '화면 열기', ok: false, err: e, ms: 0 }); } finally { S.close(); }
  return out;
}
module.exports = { runGroup, ALL };
if (require.main === module) (async () => {
  const gs = process.argv.slice(2).filter(a => ALL[a]), b = await chromium.launch(); let bad = 0, n = 0;
  for (const g of gs.length ? gs : Object.keys(ALL)) { console.log(`\n[${g}]`);
    for (const r of await runGroup(b, g)) { n++; if (!r.ok) bad++; console.log(`  ${r.ok ? '통과' : '실패'}  ${r.name}${r.ms > 3000 ? ` (${(r.ms / 1000).toFixed(1)}초)` : ''}${r.ok ? '' : '\n      ' + r.err.message}`); } }
  await b.close(); console.log(`\n${n}개 중 ${n - bad}개 통과${bad ? `, ${bad}개 실패` : ''}`); process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
