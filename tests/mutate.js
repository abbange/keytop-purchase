// 뮤테이션 테스트: 앱 코드를 한 군데씩 일부러 틀리게 바꿔, 시험이 알아채는지 본다. 저장소의 파일은 바꾸지 않는다.
// NODE_PATH=…/node_modules node tests/mutate.js [calc flow cal] [--fn=이름,이름] [--w=일꾼 수] [--list]   (acorn, acorn-walk 필요)
const { chromium } = require('playwright'), acorn = require('acorn'), walk = require('acorn-walk'), L = require('./lib.js'), { runGroup } = require('./run.js');
const words = s => s.trim().split(/\s+/);
const GROUPS = {
  calc: { file: 'index.html', fns: words('addDays addYears dayDiff gnOff gnDates gnSd gnCalc grxWk grxNum grxIncs grxCalc ghcIU ghcCalc periods svcTenure svcDate svcCalc svcList lgCalc lgFull lgSig lgParse lgBitSheet lgD invNum invGap invExpLv invCalc invLotCalc invRisk psParse psCheck fvSlots fvEnd fvPast fvIn fvOpen') },
  flow: { file: 'index.html', fns: words('netFetch netBad netGood rpc1 unsaved saveAll logout leave refresh refresh1 lgGoDay lgLoadDay lgSave lgSave1 lgConflict lgTouch invSetView invQueue invFlush invFlush1 invGo invLive') },
  cal: { file: 'cal/index.html', fns: words('addM lastDay bornFrom ageRow readDay') } };
const SWAP = { '+': '-', '-': '+', '*': '/', '/': '*', '%': '*', '<': '<=', '<=': '<', '>': '>=', '>=': '>', '===': '!==', '!==': '===', '==': '!=', '!=': '==', '&&': '||', '||': '&&', '??': '&&', '+=': '-=', '-=': '+=' };
const MATH = { floor: 'ceil', ceil: 'floor', round: 'floor', max: 'min', min: 'max' };
const SHOW = new Set(['el', 'toast', 'btn', 'openModal', 'confirm']); // 화면 글·모양은 빼고 셈과 흐름만
const str = n => n.type === 'TemplateLiteral' || (n.type === 'Literal' && typeof n.value === 'string') || (n.type === 'BinaryExpression' && n.operator === '+' && (str(n.left) || str(n.right)));
function mutants(src, fns) {
  const a = src.lastIndexOf('<script>', src.lastIndexOf('})();')) + 8, b = src.indexOf('</script>', a), js = src.slice(a, b), ast = acorn.parse(js, { ecmaVersion: 'latest' }), found = new Map(), out = [];
  walk.full(ast, n => { const nm = n.type === 'FunctionDeclaration' ? n.id.name : n.type === 'VariableDeclarator' && n.init && /Function/.test(n.init.type) && n.id.type === 'Identifier' ? n.id.name : null; if (nm && fns.includes(nm) && !found.has(nm)) found.set(nm, n.type === 'FunctionDeclaration' ? n : n.init); });
  const miss = fns.filter(f => !found.has(f)); if (miss.length) throw new Error('없는 함수: ' + miss.join(' '));
  for (const [fn, root] of found) { const add = (s, e, t, n) => out.push({ fn, s: a + s, e: a + e, t, n, was: js.slice(s, e), ctx: js.slice(Math.max(root.start, s - 45), Math.min(root.end, e + 45)).replace(/\s+/g, ' ') });
    const go = n => { if (!n || typeof n.type !== 'string') return;
      if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && SHOW.has(n.callee.name)) return;
      if (/^(Binary|Logical|Assignment)Expression$/.test(n.type) && SWAP[n.operator] && !(/^\+=?$/.test(n.operator) && (str(n.left) || str(n.right)))) { const i = js.indexOf(n.operator, n.left.end + (js.slice(n.left.end, n.right.start).match(/^\)*/)[0].length)); add(i, i + n.operator.length, SWAP[n.operator], '연산'); }
      if (n.type === 'Literal' && typeof n.value === 'number') add(n.start, n.end, String(n.value + 1), '숫자');
      if (n.type === 'Literal' && typeof n.value === 'boolean') add(n.start, n.end, String(!n.value), '참거짓');
      if (n.type === 'UnaryExpression' && n.operator === '!') add(n.start, n.start + 1, '!!', '부정');
      if (/^(If|While)Statement$|^ConditionalExpression$/.test(n.type) && n.test.type !== 'UnaryExpression') add(n.test.start, n.test.end, `!(${js.slice(n.test.start, n.test.end)})`, '조건');
      if (n.type === 'MemberExpression' && n.object.name === 'Math' && MATH[n.property.name]) add(n.property.start, n.property.end, MATH[n.property.name], '올림내림');
      if (n.type === 'ExpressionStatement') { const c = n.expression.type === 'AwaitExpression' ? n.expression.argument : n.expression; if (!(c.type === 'CallExpression' && SHOW.has(c.callee.name))) add(n.start, n.end, ';', '문장 없앰'); }
      for (const k in n) if (k !== 'type') { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else if (v && typeof v === 'object') go(v); } };
    go(root.body); (root.params || []).forEach(go); }
  return out;
}
(async () => {
  const A = process.argv.slice(2), opt = k => (A.find(x => x.startsWith(`--${k}=`)) || '').split('=')[1], gs = A.filter(x => GROUPS[x]), W = +opt('w') || 8, only = opt('fn') && opt('fn').split(','); let left = 0;
  for (const g of gs.length ? gs : Object.keys(GROUPS)) { const G = GROUPS[g], src = L.source(G.file), M = mutants(src, only ? G.fns.filter(f => only.includes(f)) : G.fns), t0 = Date.now();
    if (A.includes('--list')) { console.log(g, M.length); continue; }
    const Q = M.map(m => m); for (let i = 0; i < 2 * W; i++) Q.splice(Math.floor(i * Q.length / (2 * W)), 0, { ctl: true }); let k = 0; // ctl: 안 바꾼 것. 시험이 바빠서 괜히 실패하지 않는지 본다
    const tick = setInterval(() => process.stderr.write(`\r${g} ${k}/${Q.length}`), 20000);
    await Promise.all(Array.from({ length: W }, async () => { let sv, b; const open = async () => { sv = await chromium.launchServer(); b = await chromium.connect(sv.wsEndpoint()); }; await open();
      while (k < Q.length) { const m = Q[k++], text = m.ctl ? src : src.slice(0, m.s) + m.t + src.slice(m.e);
        // 장부 함수를 바꿨으면 재고 시험은 건너뛴다(반대도)
        const only = g !== 'flow' || m.ctl ? () => true : /^inv/.test(m.fn) ? n => !/^(보강 )?장부/.test(n) : /^lg/.test(m.fn) ? n => !/^(보강 )?재고:/.test(n) : () => true;
        const go = async o => { const a = await runGroup(b, g, { over: { [G.file]: text }, stop: true, only: o, limit: 45000, first: n => /^(lg|inv)/.test(m.fn) || m.ctl ? 0 : /^(보강 )?(끊김|나가기|새로고침|자동|다시|로그인)/.test(n) ? 1 : 0 }), x = a.find(y => !y.ok); if (x && x.err && x.err.hang) { await sv.kill(); await open(); } return [a, x]; };
        for (const skip = new Set(); ;) { const [a, x] = await go(n => only(n) && !skip.has(n)); if (!x) { m.by = null; break; } m.by = x.name; // 실패한 시험은 한 번 더 해서 두 번 다 실패해야 잡은 것으로 친다
          if (x.name === '화면 열기' || (x.err && x.err.hang) || (await go(n => n === x.name))[1]) break; m.shaky = true; a.forEach(y => skip.add(y.name)); } }
      await sv.kill(); }));
    clearInterval(tick);
    const miss = M.filter(m => !m.by), ctl = Q.filter(m => m.ctl && m.by); left += miss.length;
    console.log(`\n[${g}] ${M.length}군데 중 ${M.length - miss.length}개 잡음 (${((1 - miss.length / M.length) * 100).toFixed(1)}%), 안 바꾼 것 ${2 * W}번 중 실패 ${ctl.length}번, 한 번만 실패해 안 친 것 ${Q.filter(m => m.shaky).length}번, ${Math.round((Date.now() - t0) / 1000)}초`);
    ctl.forEach(m => console.log('  괜한 실패: ' + m.by)); const by = {}; M.forEach(m => m.by && (by[m.by] = (by[m.by] || 0) + 1)); if (A.includes('--by')) console.log(by);
    for (const m of miss) console.log(`  놓침 ${m.fn} [${m.n}] ${m.was.slice(0, 60)} → ${m.t.slice(0, 64)}\n       …${m.ctx}…`); }
  process.exit(0);
})();
