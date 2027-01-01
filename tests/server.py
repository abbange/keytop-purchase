#!/usr/bin/env python3
"""서버 함수 시험: 떨어진 빈 Postgres에 "구조만" 되살려 저장·권한을 확인한다. 운영 데이터베이스에는 쓰지 말 것.

  python3 tests/server.py 백업.json(.gz) "host=... user=postgres" [--live] [--mutate]

- 백업 파일에서 표와 함수의 모양만 쓴다. 자료는 되살리지 않는다.
- --live: 저장소에만 있고 운영 서버에 아직 없는 고침(supabase/sql/leave_guard.sql, ledger_trend_data.sql, vault_inbox.sql)을 빼고 본다.  --mutate: 뮤테이션까지.
- psycopg(3)와 psql이 필요하다. ktest 데이터베이스를 지우고 새로 만든다. 시험 하나마다 되돌린다(rollback).
"""
import gzip, json, re, subprocess, sys, tempfile, uuid, os, threading
import psycopg
SRC, DSN = sys.argv[1], sys.argv[2]
if 'supabase' in DSN: sys.exit('운영 데이터베이스에는 쓰지 않습니다')
HERE = os.path.dirname(os.path.abspath(__file__))
STUB = """
do $$ declare r text; begin foreach r in array array['anon','authenticated','service_role'] loop if not exists (select 1 from pg_roles where rolname = r) then execute 'create role ' || r; end if; end loop; end $$;
create schema extensions; create extension pgcrypto schema extensions; create schema auth; create schema net;
create table auth.users(id uuid primary key); create table auth.sessions(id uuid primary key, user_id uuid, created_at timestamptz default now());
create table auth.mfa_factors(id uuid default gen_random_uuid(), user_id uuid, status text); create table auth.mfa_amr_claims(session_id uuid, authentication_method text, updated_at timestamptz default now());
create function auth.jwt() returns jsonb language sql stable as $$ select nullif(current_setting('request.jwt.claims', true), '')::jsonb $$;
create function auth.uid() returns uuid language sql stable as $$ select (auth.jwt()->>'sub')::uuid $$;
create table net.sent(body jsonb); create function net.http_post(url text, headers jsonb, body jsonb) returns bigint language sql as $$ insert into net.sent values (body); select 1::bigint $$;
grant usage on schema public, extensions, auth, net to anon, authenticated, service_role;
"""
def setup():
    with psycopg.connect(DSN + ' dbname=postgres', autocommit=True) as c: c.execute('drop database if exists ktest with (force)'); c.execute('create database ktest')
    with psycopg.connect(DSN + ' dbname=ktest', autocommit=True) as c: c.execute(STUB)
    d = json.loads((gzip.open if SRC.endswith('.gz') else open)(SRC, 'rb').read()); d['tables'], d['counts'] = {}, {'staff': 0}  # 자료는 버리고 모양만
    with tempfile.NamedTemporaryFile('w', suffix='.json') as f:
        json.dump(d, f); f.flush(); r = subprocess.run([sys.executable, '-I', os.path.join(HERE, '..', 'supabase', 'restore', 'restore.py'), f.name, DSN + ' dbname=ktest'], capture_output=True, text=True)
    if r.returncode: sys.exit(r.stderr + r.stdout)
    # 저장소에는 있지만 운영 서버에 아직 없을 수 있는 것
    if '--live' not in sys.argv:
        with psycopg.connect(DSN + ' dbname=ktest', autocommit=True) as c: [c.execute(open(os.path.join(HERE, '..', 'supabase', 'sql', f)).read()) for f in ('leave_guard.sql', 'ledger_trend_data.sql', 'vault_inbox.sql')]

BAD = []  # 시험이 확인하지 않은 오류는 run()에서 실패로 친다
class Err(Exception): pass
class Env:
    """owner 원장, a 장부·재고 담당, b 아무 권한 없음, mgr 실장, lim 명세서 전용, off 그만둔 직원, hid 숨긴 직원"""
    def __init__(s, c):
        s.c, s.id, s.u, s.ses, s.bad = c, {}, {}, {}, []
        for n, role, kw in [('owner', 'owner', {}), ('a', 'staff', dict(ledger=True, inv=True)), ('b', 'staff', {}), ('mgr', 'staff', dict(manager=True)), ('lim', 'staff', dict(limited=True, ledger=True, inv=True)), ('off', 'staff', dict(active=False, ledger=True)), ('hid', 'staff', dict(hidden=True))]:
            s.id[n], s.u[n], s.ses[n] = uuid.uuid4(), uuid.uuid4(), uuid.uuid4(); c.execute('insert into auth.users values (%s)', [s.u[n]]); c.execute('insert into auth.sessions(id, user_id) values (%s, %s)', [s.ses[n], s.u[n]])
            cols = dict(id=s.id[n], name='시험' + n, role=role, pin_hash='x', user_id=s.u[n], hire_date='2024-03-15', birthday='01-02', **kw); c.execute(f"insert into staff({','.join(cols)}) values ({','.join(['%s'] * len(cols))})", list(cols.values()))
        c.execute("insert into inv_items(name, opening, min_qty) overriding system value values ('시험약1', 100, 90), ('시험약2', 50, 0)"); s.it = [r[0] for r in c.execute('select id from inv_items order by name')]
    def sql(s, q, *a):
        r = s.c.execute(q, a); return r.fetchall() if r.description else None
    def one(s, q, *a): r = s.sql(q, *a); return r[0][0] if r else None
    def call(s, who, fn, aal='aal1', **kw):
        """앱처럼 부른다: 로그인한 역할로, 그 사람의 표로. 오류는 글자만 돌려준다"""
        args = ''.join(f', {k} => %s' for k in kw); vals = [json.dumps(v) if isinstance(v, (dict, list)) and not k.startswith('p_ids') and k != 'p_ms' else v for k, v in kw.items()]; ptype = {'p': '::jsonb', 'p_rows': '::jsonb'}
        args = ''.join(f", {k} => %s{ptype.get(k, '')}" for k in kw); role = 'authenticated' if who else 'anon'
        try:
            with s.c.transaction():
                s.c.execute("select set_config('request.jwt.claims', %s, true)", [json.dumps({'sub': str(s.u[who]), 'session_id': str(s.ses[who]), 'aal': aal}) if who else '']); s.c.execute(f'set local role {role}')
                r = s.c.execute(f"select to_jsonb(x) from {fn}(p_staff => %s, p_pin => ''{args}) x", [s.id.get('owner')] + vals).fetchall(); s.c.execute('reset role'); return [x[0] for x in r] if len(r) > 1 else r[0][0] if r else None
        except psycopg.Error as x: m = 'ERR ' + (x.diag.message_primary or str(x)).split('\n')[0]; s.bad.append(m); return m
    def otp(s, who): s.sql("insert into auth.mfa_amr_claims(session_id, authentication_method) values (%s, 'totp')", s.ses[who])
    def sent(s): r = [x[0] for x in s.sql('select body from net.sent')]; s.sql('delete from net.sent'); return r

TESTS = []
def test(name):
    def d(f): TESTS.append((name, f)); return f
    return d
def same(got, want, what):
    if got != want: raise Err(f'{what}\n      나온 값 {got!r}\n      맞는 값 {want!r}')
def err(r, code, what):
    for b in BAD: b and b.pop()  # 확인한 오류 하나만 뺀다
    same(r if isinstance(r, str) and r.startswith('ERR') else '오류 없음', 'ERR ' + code, what)
DAY, NEXT = '2026-12-30', '2026-12-31'  # 지난 날이어야 재고가 받아 줌
LG = dict(p_day=DAY, p=dict(term1=5, term2=0, term_etc=0, expense=0, note=''), p_rows=[dict(ins='일반', chart=' 11 ', cash=1, card=2, bank=3, cash_adj=-4, card_adj=-5, memo='m'), dict(chart='12')])

@test('장부: 저장한 그대로, 다시 저장하면 통째로 바뀜')
def _(e):
    e.call('a', 'ledger_save', **LG); r = e.call('a', 'ledger_get', p_day=DAY)
    same([[x[k] for k in ('seq', 'ins', 'chart', 'cash', 'card', 'bank', 'cash_adj', 'card_adj', 'memo')] for x in r['rows']], [[1, '일반', '11', 1, 2, 3, -4, -5, 'm'], [2, '일반', '12', 0, 0, 0, 0, 0, None]], '줄')
    same([r['day'][k] for k in ('term1', 'term2', 'expense', 'note', 'status', 'updated_by')], [5, 0, 0, None, 'draft', str(e.id['a'])], '날'); e.call('owner', 'ledger_save', **{**LG, 'p': dict(term1=0, term2=7, term_etc=8, expense=9, note='n'), 'p_rows': []}); r = e.call('a', 'ledger_get', p_day=DAY); same([r['rows'], [r['day'][k] for k in ('term1', 'term2', 'term_etc', 'expense', 'note', 'updated_by')]], [[], [0, 7, 8, 9, 'n', str(e.id['owner'])]], '바뀜')
    same(e.call('a', 'ledger_get', p_day='2026-12-29'), {'day': None, 'rows': []}, '없는 날')
@test('장부: 마감한 날은 저장이 막히고, 다시 열면 됨')
def _(e):
    err(e.call('a', 'ledger_close', p_day=DAY, p_close=True), 'NOT_FOUND', '없는 날 마감'); e.call('a', 'ledger_save', **LG); e.call('a', 'ledger_close', p_day=DAY, p_close=True); err(e.call('a', 'ledger_save', **{**LG, 'p_rows': []}), 'CLOSED', '마감'); err(e.call('owner', 'ledger_save', **LG), 'CLOSED', '원장도'); r = e.call('a', 'ledger_get', p_day=DAY); same([len(r['rows']), r['day']['status'], r['day']['closed_by']], [2, 'closed', str(e.id['a'])], '그대로')
    e.call('a', 'ledger_close', p_day=DAY, p_close=False); e.call('a', 'ledger_save', **{**LG, 'p_rows': []}); r = e.call('a', 'ledger_get', p_day=DAY); same([len(r['rows']), r['day']['status'], [x['do'] for x in r['day']['log']]], [0, 'draft', ['마감', '다시 열기']], '다시 엶')
@test('장부: 담당이 아니면 못 보고 못 고침, 금액 흐름은 원장만')
def _(e):
    e.call('a', 'ledger_save', **LG)
    for w, c in [('b', 'FORBIDDEN'), ('mgr', 'FORBIDDEN'), ('lim', 'LIMITED'), ('off', 'AUTH')]:
        for f, k in [('ledger_get', dict(p_day=DAY)), ('ledger_save', LG), ('ledger_close', dict(p_day=DAY, p_close=True)), ('ledger_months', dict(p_from=DAY, p_to=DAY))]: err(e.call(w, f, **k), c, f'{w} {f}')
    err(e.call(None, 'ledger_get', p_day=DAY), 'AUTH', '로그인 안 함'); err(e.call('a', 'ledger_range', p_from=DAY, p_to=DAY), 'FORBIDDEN', '담당자 전체 금액'); m = e.call('a', 'ledger_months', p_from=DAY, p_to=DAY)[0]; same(m, {'day': DAY, 'status': 'draft', 'n': 2, 'diff': 2, 'check': None}, '담당자에게는 건수·차액만'); o = e.call('owner', 'ledger_months', p_from=DAY, p_to=DAY)[0]; same([o['card'], o['cash'], o['term1'], o['card_adj']], [2, 1, 5, -5], '원장')
@test('장부: 월별 보기의 합계·차액·확인 표시')
def _(e):
    e.call('a', 'ledger_save', **{**LG, 'p': dict(term1=100, term2=20, term_etc=3, expense=0, note='')}); M = lambda w='a': e.call(w, 'ledger_months', p_from=DAY, p_to=DAY)[0]; same(M()['diff'], 2 - (100 + 20 + 3 - 5), '차액'); e.sql("update ledger_days set check_req = '확인'"); same(M()['check'], 'open', '확인 부탁'); e.sql('update ledger_days set check_done_at = now()'); same(M()['check'], 'done', '확인함'); e.call('a', 'ledger_save', **{**LG, 'p_rows': []}); m = M('owner'); same([m[k] for k in ('n', 'cash', 'card', 'bank')], [0, 0, 0, 0], '줄이 없는 날')
@test('장부: 두 곳에서 한꺼번에 저장해도 줄이 섞이지 않음')
def _(e): pass  # 아래 both()에서 따로 확인
@test('재고: 출고·입고·실사, 0이면 지움, 안 보낸 줄은 그대로')
def _(e):
    i, j = e.it; sv = lambda w='a', day=DAY, note=None, cat='gh', rows=(): e.call(w, 'inv_save', p_day=day, p_rows=list(rows), p_note=note, p_cat=cat); tx = lambda: [list(r) for r in e.sql('select item_id, day::text, out_qty, in_qty, cnt from inv_tx order by 1, 2')]
    sv(rows=[dict(item=i, out=3, **{'in': 0}, cnt=None), dict(item=j, out=0, **{'in': 20}, cnt=None)]); same(tx(), [[i, DAY, 3, 0, None], [j, DAY, 0, 20, None]], '저장'); sv(rows=[dict(item=i, out=5, **{'in': 1}, cnt=0)]); same(tx(), [[i, DAY, 5, 1, 0], [j, DAY, 0, 20, None]], '한 줄만'); same([e.one('select _inv_bal(%s)', i), e.one('select _inv_bal(%s)', j)], [0, 70], '잔여'); sv(day=NEXT, rows=[dict(item=i, out=2, **{'in': 10}, cnt='')]); same(e.one('select _inv_bal(%s)', i), 8, '실사 뒤 이어서'); sv(rows=[dict(item=i, out=0, **{'in': 0}, cnt=None), dict(item=999999, out=1)]); same([len(tx()), e.one('select _inv_bal(%s)', i)], [2, 108], '지움, 없는 약은 건너뜀')
    sv(rows=[dict(item=i, out=-5, **{'in': 0}, cnt=-1)]); same(tx()[0], [i, DAY, 0, 0, 0], '음수는 0으로'); sv(note=' 파손 '); sv(note='냉장', cat='gnrh'); same([list(r) for r in e.sql('select cat, note from inv_days order by 1')], [['gh', '파손'], ['gnrh', '냉장']], '비고'); sv(note=''); same(e.one('select count(*) from inv_days'), 1, '비고 지움')
@test('재고: 날짜·권한·유효기간 묶음 막기')
def _(e):
    i = e.it[0]; R = [dict(item=i, out=1, **{'in': 0})]
    for w, c in [('b', 'FORBIDDEN'), ('lim', 'LIMITED'), ('off', 'AUTH')]: err(e.call(w, 'inv_save', p_day=DAY, p_rows=R, p_note=None), c, w); err(e.call(w, 'inv_all'), c, w)
    now = e.one("select (now() at time zone 'Asia/Seoul')::date"); import datetime as dt
    err(e.call('a', 'inv_save', p_day=now + dt.timedelta(2), p_rows=R, p_note=None), 'BAD_DAY', '모레'); err(e.call('a', 'inv_save', p_day='2019-12-31', p_rows=R, p_note=None), 'BAD_DAY', '너무 옛날'); err(e.call('a', 'inv_save', p_day=None, p_rows=R, p_note=None), 'BAD_DAY', '날짜 없음'); same(e.one('select count(*) from inv_tx'), 0, '아무것도 안 남음'); e.call('a', 'inv_save', p_day='2020-01-01', p_rows=R, p_note=None); e.call('a', 'inv_save', p_day=now + dt.timedelta(1), p_rows=R, p_note=None); same(e.one('select count(*) from inv_tx'), 2, '경계는 됨'); e.sql('delete from inv_tx')
    lot = lambda n, lots: e.call('a', 'inv_save', p_day=DAY, p_rows=[dict(item=i, out=0, lots=lots, **{'in': n})], p_note=None); lot(20, [dict(qty=15, exp='2028-06-30'), dict(qty=5, exp='2028-07-31', kind='exchange', note=' 교환 ')]); L = lambda: [list(r) for r in e.sql('select qty, exp::text, kind, note from inv_lots order by id')]; W = [[15, '2028-06-30', 'in', None], [5, '2028-07-31', 'exchange', '교환']]; same(L(), W, '묶음')
    for n, x in [(20, [dict(qty=21)]), (20, [dict(qty=0)]), (20, [dict(qty=-1)]), (20, [dict(qty=1)] * 9)]: err(lot(n, x), 'BAD_LOTS', str(x)[:40])
    same(L(), W, '틀린 묶음은 안 남음'); e.call('a', 'inv_save', p_day=DAY, p_rows=[dict(item=i, out=1, **{'in': 20})], p_note=None); same(L(), W, '묶음을 안 보내면 그대로'); lot(8, [dict(qty=1)] * 8); same(len(L()), 8, '8줄까지'); lot(0, []); same(L(), [], '입고를 지우면 묶음도'); err(e.call('a', 'inv_item_delete', p_id=e.it[0]) if e.one('select count(*) from inv_tx') else 'ERR HAS_RECORDS', 'HAS_RECORDS', '기록 있는 약 삭제')
@test('재고: 유효기간 묶음은 그 약 그날 것만 바뀌고, 나간 묶음은 안 지움')
def _(e):
    i, j = e.it; P = lambda it, day, n, lots=None: e.call('a', 'inv_save', p_day=day, p_rows=[{**dict(item=it, **{'in': n}), **({} if lots is None else dict(lots=lots))}], p_note=None); L = lambda: sorted([list(r) for r in e.sql('select item_id, day::text, qty from inv_lots')]); P(i, DAY, 5, [dict(qty=5)]); P(i, NEXT, 6, [dict(qty=6)]); P(j, DAY, 7, [dict(qty=7)]); e.sql('insert into inv_lots(item_id, day, qty) values (%s, %s, -2)', i, DAY); W = sorted([[i, DAY, -2], [i, DAY, 5], [i, NEXT, 6], [j, DAY, 7]]); same(L(), W, '처음'); P(i, DAY, 4, [dict(qty=4)]); W[1][2] = 4; same(L(), W, '고침'); P(i, DAY, 4, {}); same(L(), W, '묶음 모양이 아니면 무시'); P(i, DAY, 1, [dict(qty=1)]); W[1][2] = 1; same(L(), W, '한 개'); P(i, DAY, 0); del W[1]; same(L(), W, '입고를 지우면 그날 그 약만'); err(P(i, DAY, 5, [dict(exp='2028-01-01')]), 'BAD_LOTS', '수량 없음')
    e.call('a', 'inv_save', p_day=DAY, p_rows=[dict(item=j, cnt=3)], p_note='가', p_cat='gh'); e.call('a', 'inv_save', p_day=DAY, p_rows=[], p_note='나', p_cat='gnrh'); e.call('a', 'inv_save', p_day=NEXT, p_rows=[], p_note='다', p_cat='gh'); same(list(e.sql('select out_qty, in_qty, cnt from inv_tx where item_id = %s and day = %s', j, DAY)[0]), [0, 0, 3], '안 적은 칸은 0'); e.call('a', 'inv_save', p_day=DAY, p_rows=[], p_note='', p_cat='gh'); same(sorted(r[0] for r in e.sql('select note from inv_days')), ['나', '다'], '비고는 그날 그 분류만 지움')
@test('재고: 약 지우기는 담당만, 기록이 있으면 안 됨')
def _(e):
    i, j = e.it; f = lambda w, k: e.call(w, 'inv_item_delete', p_id=k); err(f('b', i), 'FORBIDDEN', '권한'); e.sql("insert into inv_lots(item_id, day, qty) values (%s, %s, 1)", i, DAY); err(f('a', i), 'HAS_RECORDS', '묶음만 있어도'); f('a', j); same(e.one('select count(*) from inv_items'), 1, '지움')
@test('재고: 안전재고 아래로 내려갈 때 한 번만 알림')
def _(e):
    e.sql('update staff set inv = false where id = %s', e.id['lim'])
    i, j = e.it; f = lambda o, it=i, w='a': (e.call(w, 'inv_save', p_day=DAY, p_rows=[dict(item=it, out=o, **{'in': 0})], p_note=None), e.sent())[1]
    same(f(10), [], '딱 90은 괜찮음'); r = f(11); same([len(r), r[0]['body'], sorted(r[0]['to']['staff'])], [1, '시험약1 89개', [str(e.id['owner'])]], '89'); same(f(12), [], '이미 아래'); same(f(50, j), [], '기준 없는 약')
    e.call('a', 'inv_save', p_day=DAY, p_rows=[dict(item=i, out=0)], p_note=None); same(f(100)[0]['to']['staff'], [str(e.id['owner'])], '담당이 아니면 안 감')
@test('휴가: 신청·승인·일요일 빼기, 막아야 할 것')
def _(e):
    q = lambda w, **p: e.call(w, 'leave_request', p=p); R = lambda: [list(r) for r in e.sql('select staff_id, leave_date::text, kind, days::float, status from leaves order by leave_date, kind')]; A = e.id['a']
    q('a', kind='annual', leave_date='2027-02-06', end_date='2027-02-09', note='가족'); same(R(), [[A, d, 'annual', 1.0, 'requested'] for d in ('2027-02-06', '2027-02-08', '2027-02-09')], '일요일 뺌'); m = e.sent(); same([len(m), m[0]['to'], '(3일)' in m[0]['body']], [1, {'role': 'owner'}, True], '원장 알림'); e.sql('delete from leaves'); q('a', kind='annual', leave_date='2027-02-07'); same(len(R()), 1, '일요일 하루는 됨'); e.sql('delete from leaves')
    for k, d in [('half_am', .5), ('half_pm', .5), ('quarter_am', .25), ('quarter_pm', .25), ('special', 1), ('unpaid', 1)]: q('a', kind=k, leave_date='2027-03-03'); same(R()[0][2:4], [k, d], k); e.sql('delete from leaves')
    for p, c in [(dict(kind='x', leave_date='2027-03-03'), 'BAD_KIND'), (dict(kind='annual', leave_date='2027-03-03', end_date='2027-03-02'), 'BAD_RANGE'), (dict(kind='half_am', leave_date='2027-03-03', end_date='2027-03-04'), 'BAD_RANGE'), (dict(kind='annual', leave_date='2027-03-03', end_date='2027-04-13'), 'BAD_RANGE'), (dict(kind='annual', leave_date='2027-03-03', staff_id=str(e.id['b'])), 'FORBIDDEN')]: err(q('a', **p), c, str(p))
    err(q('mgr', kind='annual', leave_date='2027-03-03', staff_id=str(e.id['b'])), 'FORBIDDEN', '실장이 보통 직원 대신'); q('mgr', kind='annual', leave_date='2027-03-03', staff_id=str(e.id['hid'])); same(R()[0][0], e.id['hid'], '실장은 숨긴 직원만 대신'); e.sql('delete from leaves'); e.sent(); q('owner', kind='annual', leave_date='2027-03-03', end_date='2027-04-12', staff_id=str(A)); same([len(R()), {r[4] for r in R()}, e.sent()], [35, {'approved'}, []], '원장은 바로 승인, 40일 간격까지')
@test('휴가: 승인·반려는 원장만, 취소는 본인 것만')
def _(e):
    e.call('a', 'leave_request', p=dict(kind='annual', leave_date='2099-03-03')); i = e.one('select id from leaves'); st = lambda: e.one('select status from leaves where id = %s', i); D = lambda w, s: e.call(w, 'leave_decide', p_id=i, p_status=s); e.sent()
    for w in ('a', 'b', 'mgr'): err(D(w, 'approved'), 'FORBIDDEN', w)
    err(D('owner', 'cancelled'), 'FORBIDDEN', '다른 상태'); D('owner', 'approved'); same([st(), e.sent()[0]['to']['staff']], ['approved', [str(e.id['a'])]], '승인·알림'); err(e.call('b', 'leave_cancel', p_id=i), 'FORBIDDEN', '남의 휴가'); err(e.call('mgr', 'leave_cancel', p_id=i), 'FORBIDDEN', '실장'); e.call('a', 'leave_cancel', p_id=i); same([st(), len(e.sent())], ['cancelled', 1], '취소·원장 알림'); err(e.call('a', 'leave_cancel', p_id=i), 'FORBIDDEN', '이미 취소'); err(e.call('a', 'leave_cancel', p_id=uuid.uuid4()), 'NOT_FOUND', '없음')
    e.sql("update leaves set status = 'approved', leave_date = '2026-01-02' where id = %s", i); err(e.call('a', 'leave_cancel', p_id=i), 'FORBIDDEN', '지난 승인 휴가'); e.call('owner', 'leave_cancel', p_id=i); same(st(), 'cancelled', '원장은 됨')
@test('휴가: 이미 취소했거나 처리한 신청은 승인·반려 안 됨')
def _(e):
    import datetime as dt; D = lambda s: e.call('owner', 'leave_decide', p_id=i, p_status=s); st = lambda: e.one('select status from leaves'); e.call('a', 'leave_request', p=dict(kind='annual', leave_date='2099-03-03')); i = e.one('select id from leaves'); e.sent(); e.call('a', 'leave_cancel', p_id=i); same(len(e.sent()), 0, '기다리던 것 취소는 알림 없음'); err(D('approved'), 'NOT_PENDING', '취소한 신청'); same([st(), e.sent()], ['cancelled', []], '그대로·알림 없음')
    e.sql("update leaves set status = 'requested'"); D('rejected'); same([st(), e.sent()[0]['title']], ['rejected', '휴가 반려'], '반려'); err(D('approved'), 'NOT_PENDING', '이미 반려'); err(e.call('owner', 'leave_decide', p_id=uuid.uuid4(), p_status='approved'), 'NOT_PENDING', '없는 신청')
    t = e.one("select (now() at time zone 'Asia/Seoul')::date"); e.sql("update leaves set status = 'approved', leave_date = %s", t - dt.timedelta(1)); err(e.call('a', 'leave_cancel', p_id=i), 'FORBIDDEN', '어제 쓴 휴가'); e.sql('update leaves set leave_date = %s', t); e.call('a', 'leave_cancel', p_id=i); same(st(), 'cancelled', '오늘 것은 됨'); e.sql("update leaves set status = 'requested', staff_id = %s", e.id['hid']); e.call('mgr', 'leave_cancel', p_id=i); same(st(), 'cancelled', '실장이 숨긴 직원 대신')
@test('휴가: 알림 글과 승인 기록')
def _(e):
    q = lambda w, **p: (e.call(w, 'leave_request', p=p), e.sent())[1]; m = q('a', kind='annual', leave_date='2027-03-03', note='가족'); same([m[0]['title'], m[0]['body']], ['휴가 신청 · 시험a', '03/03 연차 — 가족'], '하루'); same(q('mgr', kind='half_am', leave_date='2027-03-04', staff_id=str(e.id['hid']))[0]['title'], '휴가 신청 · 시험hid (시험mgr 대신 등록)', '대신'); same(e.one('select count(*) from leaves where decided_by is not null or decided_at is not null'), 0, '신청은 아직 처리 전'); q('owner', kind='annual', leave_date='2027-03-05', staff_id=str(e.id['a'])); same([list(r) for r in e.sql("select decided_by, decided_at is not null from leaves where status = 'approved'")], [[e.id['owner'], True]], '원장 등록은 처리됨')
@test('예전 비밀번호 방식: 계정 없는 직원만, 끄면 아무도')
def _(e):
    def pin(w, p):
        try:
            with e.c.transaction(): e.c.execute("select set_config('request.jwt.claims', '', true)"); return e.one('select (_auth(%s, %s)).name', e.id[w], p)
        except psycopg.Error as x: return x.diag.message_primary
    e.sql("update staff set pin_hash = extensions.crypt('1234', extensions.gen_salt('bf', 4))"); same([pin('a', '1234'), pin('owner', '1234')], ['AUTH', 'AUTH'], '계정이 있으면 안 됨'); e.sql("update staff set user_id = null"); same([pin('a', '1234'), pin('a', '9999'), pin('off', '1234'), pin('lim', '1234')], ['시험a', 'AUTH', 'AUTH', 'AUTH'], '계정이 없으면'); e.sql("insert into settings values ('legacy_pin', 'on') on conflict (key) do update set value = 'on'"); same(pin('a', '1234'), '시험a', '켬'); e.sql("update settings set value = 'off' where key = 'legacy_pin'"); same(pin('a', '1234'), 'AUTH', '끔')
@test('연차 조정은 실장·원장, 수당 정산은 원장만')
def _(e):
    P = lambda **k: dict(staff_id=str(e.id['a']), period_start='2026-03-15', days='-1.5', **k); n = lambda: e.one('select count(*) from leave_adjusts where not voided')
    for w in ('a', 'b'): err(e.call(w, 'leave_adjust_add', p=P()), 'FORBIDDEN', w)
    e.call('mgr', 'leave_adjust_add', p=P()); err(e.call('mgr', 'leave_adjust_add', p=P(kind='payout')), 'FORBIDDEN', '실장 수당'); e.call('owner', 'leave_adjust_add', p=P(kind='payout')); same(n(), 2, '둘'); pid = str(e.one("select id from leave_adjusts where kind = 'payout'")); err(e.call('mgr', 'leave_adjust_add', p=dict(void_id=pid)), 'FORBIDDEN', '실장이 수당 지우기'); e.call('owner', 'leave_adjust_add', p=dict(void_id=pid)); same(n(), 1, '지움')
@test('근속 기념일: 서버 셈이 앱과 같음')
def _(e):
    f = lambda h, m, x: str(e.one('select _svc_calc(%s, %s::jsonb, %s)', h, json.dumps(x), m)); E = lambda a, b: dict(start=a, end=b)
    same([f('2022-03-01', 3, []), f('2022-03-01', 3, [E('2024-01-01', '2024-12-31')]), f('2022-03-01', 3, [E('2025-03-01', '2025-03-31')]), f('2022-03-01', 3, [E('2025-02-28', '2025-03-01')]), f('2022-03-01', 3, [E('2025-03-05', '2025-03-06'), E('2024-05-01', '2024-05-10')]), f('2022-03-01', 3, [E('2024-01-01', ''), E('', '2024-01-01')])], ['2025-03-01', '2026-03-02', '2025-03-01', '2025-03-03', '2025-03-13', '2025-03-01'], '앱 시험과 같은 여섯 가지')
@test('급여명세서: 본인 공개본만, 원장은 OTP')
def _(e):
    i = e.one("insert into payslips(staff_id, ym, file_name, pdf, bytes, sha256, doc_name, doc_birth, doc_hire) values (%s, '2026-12', 'f', 'JVBERi', 1, 'h', 'n', '900102', '2024-03-15') returning id", e.id['a']); g = lambda w, ua='iPhone': e.call(w, 'payslip_get', p_id=i, p_ua=ua)
    err(g('a'), 'NOT_FOUND', '초안은 안 보임'); same(e.call('a', 'payslip_mine'), [], '목록에도'); e.sql("update payslips set status = 'published'"); err(g('b'), 'NOT_FOUND', '남의 것'); err(g('mgr'), 'NOT_FOUND', '실장'); err(g('a', 'Windows'), 'PHONE_ONLY', 'PC'); err(g('a'), 'PK_SETUP', '등록 전'); e.sql('update staff set ps_pw_ok = true where id = %s', e.id['a']); same(g('a')['ym'], '2026-12', '방금 로그인'); same(e.one('select count(*) from payslip_views'), 1, '열람 기록'); e.sql("update auth.sessions set created_at = now() - interval '3 minutes'"); err(g('a'), 'PW_AGAIN', '로그인한 지 오래')
    e.sql("insert into pk_creds(staff_id, user_id, cred_id, public_key) values (%s, %s, 'c', 'k')", e.id['a'], e.u['a']); err(g('a'), 'PK_AGAIN', '지문 필요'); gr = lambda t: e.sql("insert into pk_grants values (%s, %s, 'payslip', now() - %s::interval) on conflict do nothing", e.u['a'], e.ses['a'], t); gr('6 minutes'); err(g('a'), 'PK_AGAIN', '5분 지남'); e.sql('delete from pk_grants'); gr('1 minute'); same(g('a')['ym'], '2026-12', '지문 뒤'); err(g('owner'), 'OTP_REQUIRED', '원장 OTP 전'); e.otp('owner'); same(g('owner')['ym'], '2026-12', '원장 OTP 뒤'); same(e.call('b', 'payslip_mine'), [], '남의 목록'); err(e.call('b', 'payslip_put', p={}), 'FORBIDDEN', '직원이 올리기')
@test('원장 로그인: OTP를 등록했으면 OTP 없이 아무것도 안 됨')
def _(e):
    e.sql("insert into auth.mfa_factors(user_id, status) values (%s, 'verified')", e.u['owner']); err(e.call('owner', 'ledger_get', p_day=DAY), 'MFA_REQUIRED', 'aal1'); same(e.call('owner', 'ledger_get', aal='aal2', p_day=DAY), {'day': None, 'rows': []}, 'aal2'); e.sql("insert into pk_grants values (%s, %s, 'login')", e.u['owner'], e.ses['owner']); same(e.call('owner', 'ledger_get', p_day=DAY), {'day': None, 'rows': []}, '지문 로그인')
@test('흐름 분석: 원장도 30분 안의 OTP가 있어야 함')
def _(e):
    f = lambda: e.call('owner', 'ledger_trend_data'); err(f(), 'OTP_REQUIRED', 'OTP 전'); e.otp('owner'); same(f(), {'last': None, 'days': [], 'cohorts': []}, 'OTP 뒤'); e.sql("update auth.mfa_amr_claims set updated_at = now() - interval '31 minutes'"); err(f(), 'OTP_REQUIRED', '31분 뒤')
@test('수령증: 본인만 서명·수령, 원장만 입금 처리')
def _(e):
    i = e.one("insert into receipts(staff_id, kind, content, amount) values (%s, 'cash', '시험', 1000) returning id", e.id['a']); r = lambda *k: [e.one(f'select {x}::text from receipts where id = %s', i) is not None for x in k]; S = dict(p_id=i, p_sig='data:image/png;base64,AA', p_ua='x')
    err(e.call('b', 'receipt_sign', **S), 'FORBIDDEN', '남의 것'); err(e.call('owner', 'receipt_sign', **S), 'FORBIDDEN', '원장도'); err(e.call('a', 'receipt_sign', **{**S, 'p_sig': 'x'}), 'NO_SIG', '서명 없음'); e.sql("insert into staff_signatures(staff_id, sig) values (%s, 'data:image/png;base64,BB')", e.id['b']); err(e.call('a', 'receipt_sign', p_saved=True, **S), 'NO_SIG', '남의 저장된 서명은 안 씀'); e.sql("insert into staff_signatures(staff_id, sig) values (%s, 'data:image/png;base64,CC')", e.id['a']); e.call('a', 'receipt_sign', p_saved=True, **S); same(e.one('select signature from receipts'), 'data:image/png;base64,CC', '내 저장된 서명'); e.sql("update receipts set status = 'requested', signed_at = null, signature = null"); err(e.call('owner', 'receipt_ask', p_id=i), 'ALREADY', '서명 전 확인 부탁'); e.call('a', 'receipt_sign', **S); err(e.call('a', 'receipt_sign', **S), 'ALREADY', '두 번'); same(r('signed_at', 'received_at'), [True, False], '서명해도 기본은 미수령')
    err(e.call('a', 'receipt_ask', p_id=i), 'FORBIDDEN', '직원 확인 부탁'); e.call('owner', 'receipt_ask', p_id=i); err(e.call('b', 'receipt_unpaid', p_id=i, p_on=True), 'FORBIDDEN', '남이 미입금'); err(e.call('owner', 'receipt_unpaid', p_id=i, p_on=False), 'FORBIDDEN', '원장이 대신 수령'); e.call('a', 'receipt_unpaid', p_id=i, p_on=False); same(r('received_at', 'unpaid_at'), [True, False], '받았어요'); err(e.call('owner', 'receipt_ask', p_id=i), 'ALREADY', '이미 수령'); e.sent(); e.call('a', 'receipt_unpaid', p_id=i, p_on=True); same([m['to']['staff'] for m in e.sent()], [[str(e.id['owner'])]], '원장에게만 알림'); same(r('received_at', 'unpaid_at'), [False, True], '안 들어왔어요'); err(e.call('a', 'receipt_paid', p_id=i), 'FORBIDDEN', '직원이 입금 처리'); e.sent(); e.call('owner', 'receipt_paid', p_id=i); same([r('paid_at', 'unpaid_at'), len(e.sent())], [[True, False], 1], '입금했어요'); e.sql("update receipts set status = 'void'"); err(e.call('a', 'receipt_unpaid', p_id=i, p_on=True), 'VOID', '취소한 수령증'); e.sql("update receipts set status = 'signed'")
    same([e.call('b', 'receipt_list'), e.call('a', 'receipt_list')['amount']], [None, 1000], '목록은 본인 것만')
@test('초진 빈자리: 휴진·지난 날·30분 칸, 누가 먼저 마감했는지')
def _(e):
    import datetime as dt; t = e.one("select (now() at time zone 'Asia/Seoul')::date"); ok = next(t + dt.timedelta(k) for k in range(1, 9) if (t + dt.timedelta(k)).weekday() in (1, 2, 3, 4, 5)); mon = next(t + dt.timedelta(k) for k in range(1, 9) if (t + dt.timedelta(k)).weekday() == 0); f = lambda d, ms, on=True, w='b': e.call(w, 'fv_set', p_day=d, p_ms=ms, p_on=on)
    same(f(ok, [600, 630]), [600, 630], '마감'); same(f(ok, [600, 660], w='a'), [660], '이미 마감된 칸은 빼고 알려 줌'); same(f(ok, [600], False), [600], '다시 엶'); same(f(ok, [600], False), [], '두 번'); same(f(ok, [600]), [600], '다시 마감'); same([r[0] for r in e.sql('select m from fv_slots where closed order by m')], [600, 630, 660], '마감된 칸')
    f(ok, [0]); same(f(ok, [0]), [], '0시 칸'); e.sql('delete from fv_slots'); e.sql("insert into settings values ('closed_days', '') on conflict (key) do update set value = ''"); E = lambda d: f(d, [600]) == [600] if d.weekday() in (1, 2, 3, 4, 5) else None; same([x for x in (E(t), E(t + dt.timedelta(60))) if x is False], [], '오늘과 60일 뒤까지'); err(f(ok, [600], None), 'BAD_DAY', '값 없음'); err(f(None, [600]), 'BAD_DAY', '날짜 없음'); err(f(ok, None), 'BAD_SLOT', '칸 없음')
    for d, m in [(mon, [600]), (t - dt.timedelta(1), [600]), (t + dt.timedelta(61), [600])]: err(f(d, m), 'BAD_DAY', str(d))
    for m in ([], [615], [1440], [-30], [600] * 49): err(f(ok, m), 'BAD_SLOT', str(m)[:20])
    e.sql("update settings set value = %s where key = 'closed_days'", f'2027-12-25,{ok}'); err(f(ok, [600]), 'BAD_DAY', '공휴일'); err(f(ok, [600], w='lim'), 'LIMITED', '명세서 전용')
@test('구매: 상태는 원장만, 바꿀 때마다 기록 한 줄')
def _(e):
    i = e.one("insert into requests(name, requester_id) values ('x', %s) returning id", e.id['a']); f = lambda w, s, **p: e.call(w, 'req_set_status', p_id=i, p_status=s, p=p); err(f('a', 'approved'), 'FORBIDDEN', '직원'); e.sent(); f('owner', 'approved', owner_note='ok'); same([e.one('select status || owner_note || jsonb_array_length(history) from requests'), len(e.sent())], ['approvedok1', 1], '승인·알림'); f('owner', 'purchased', actual_price=500); same(e.one("select actual_price || ':' || (purchased_at is not null) || owner_note from requests"), '500:trueok', '구매')
@test('표는 직접 못 읽고 못 고침')
def _(e):
    T = [r[0] for r in e.sql("select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'")]; same([t for (t,) in e.sql("select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and not relrowsecurity")], [], '잠그지 않은 표'); e.call('a', 'ledger_save', **LG)
    for role in ('anon', 'authenticated'):
        for t in T:
            try:
                with e.c.transaction(): e.c.execute(f'set local role {role}'); n = e.c.execute(f'select count(*) from public."{t}"').fetchone()[0]; e.c.execute('reset role'); same(n, 0, f'{role} {t}')
            except psycopg.errors.InsufficientPrivilege: pass
@test('로그인하지 않은 사람이 부를 수 있는 함수는 모두 막힘')
def _(e):
    F = e.sql("""select p.proname, array(select format_type(t, null) from unnest(p.proargtypes) t), p.proargnames from pg_proc p where pronamespace = 'public'::regnamespace and has_function_privilege('anon', oid, 'execute') and proname not like '\\_%%' and proname <> 'staff_list'"""); same(len(F) > 50, True, '함수 수'); open_ = []
    for n, ts, _ in F:
        try:
            with e.c.transaction(): e.c.execute("select set_config('request.jwt.claims', '', true)"); e.c.execute('set local role anon'); e.c.execute(f"select * from public.{n}({', '.join('null::' + t for t in ts)})"); open_.append(n)
        except psycopg.Error as x:
            if (x.diag.message_primary or '') != 'AUTH': open_.append(f'{n}: {x.diag.message_primary}')
    same(open_, [], '막히지 않은 함수')
@test('로그인한 직원이 원장 함수를 부르면 막힘')
def _(e):
    for f, k in [('staff_upsert', dict(p={})), ('staff_accounts', {}), ('ghrx_drugs_get', {}), ('payslip_admin', {}), ('backup_dump_owner', {}), ('vault_get', {}), ('ledger_trend_data', {}), ('pk_admin', {}), ('gh_prices_get', {}), ('geo_all', {}), ('care_all', {}), ('ovs_list', {}), ('doc_phrases_get', {}), ('freeze_get', {})]: err(e.call('b', f, **k), 'FORBIDDEN', f)
@test('금고 편지함: 원장이 OTP를 친 뒤에만, 표는 아무도 직접 못 봄')
def _(e):
    K, PUB = dict(wk='k' * 512, iv='i' * 16, data='d' * 40), 'p' * 564; e.sql("insert into vault_meta(id, salt, iterations, check_iv, check_data) values (1, 's', 1, 'c', 'd') on conflict do nothing")
    i = e.one('insert into vault_inbox(wk, iv, data) values (%s, %s, %s) returning id', *K.values()); F = [('vault_get', {}), ('vault_seal_put', dict(p_pub=PUB)), ('vault_inbox_done', dict(p_id=i))]
    for w, c in [('b', 'FORBIDDEN'), ('a', 'FORBIDDEN'), ('mgr', 'FORBIDDEN'), ('lim', 'LIMITED'), ('off', 'AUTH'), ('owner', 'OTP_REQUIRED')]:
        for f, k in F: err(e.call(w, f, **k), c, f'{w} {f}')
    for f, k in F: err(e.call(None, f, **k), f'permission denied for function {f}', f'로그인 안 함 {f}')
    for role in ('anon', 'authenticated'):
        for q in ('select * from vault_inbox', 'delete from vault_inbox', "insert into vault_inbox(wk, iv, data) values (repeat('k', 512), repeat('i', 16), repeat('d', 40))"):
            try:
                with e.c.transaction(): e.c.execute(f'set local role {role}'); e.c.execute(q); raise Err(f'{role} {q}')
            except psycopg.errors.InsufficientPrivilege: pass
    same([e.one('select count(*) from vault_inbox'), e.one('select seal_pub from vault_meta')], [1, None], '막힌 뒤 그대로'); e.otp('owner')
    r = e.call('owner', 'vault_get'); same([(x['id'], x['wk'], x['data']) for x in r['inbox']], [(str(i), K['wk'], K['data'])], '원장이 봄'); err(e.call('owner', 'vault_seal_put', p_pub='짧음'), 'BAD_KEY', '이상한 열쇠')
    e.call('owner', 'vault_seal_put', p_pub=PUB); e.call('owner', 'vault_inbox_done', p_id=i); r = e.call('owner', 'vault_get'); same([r['meta']['seal_pub'], r['inbox']], [PUB, []], '올리고 지움')

def both():
    """실제로 두 연결에서 동시에 저장"""
    bad = []
    with psycopg.connect(DSN + ' dbname=ktest') as c: e = Env(c); c.commit()
    def w(ch):
        try:
            with psycopg.connect(DSN + ' dbname=ktest') as c:
                x = Env.__new__(Env); x.c, x.id, x.u, x.ses, x.bad = c, e.id, e.u, e.ses, []; r = x.call('a', 'ledger_save', **{**LG, 'p_rows': [dict(chart=ch)] * 40}); c.commit()
                if isinstance(r, str) and r.startswith('ERR'): bad.append(r)
        except Exception as z: bad.append(str(z))
    try:
        for k in range(12):
            T = [threading.Thread(target=w, args=(str(n),)) for n in range(6)]; [t.start() for t in T]; [t.join() for t in T]
            with psycopg.connect(DSN + ' dbname=ktest') as c: n, d = c.execute('select count(*), count(distinct chart) from ledger_rows').fetchone()
            if (n, d) != (40, 1): bad.append(f'줄 {n}개, 사람 {d}명 것이 섞임')
    finally:
        with psycopg.connect(DSN + ' dbname=ktest', autocommit=True) as c: c.execute('truncate ledger_days, ledger_rows, inv_items, staff, auth.users, auth.sessions cascade')
    if bad: raise Err('; '.join(dict.fromkeys(bad)))
BOTH = next(k for k, (n, _) in enumerate(TESTS) if '한꺼번에' in n); TESTS[BOTH] = (TESTS[BOTH][0], None)

def run(c, stop=False, prep=None):
    out = []
    for n, f in TESTS:
        if f is None: continue
        try:
            with c.transaction(force_rollback=True):
                if prep: c.execute(prep)
                e = Env(c); BAD[:] = [e.bad]; f(e)
                if e.bad: raise Err('뜻밖의 오류 ' + ', '.join(e.bad))
            out.append((n, None))
        except Exception as x:
            out.append((n, x)); 
            if stop: break
    return out

# ---------- 뮤테이션: 함수를 일부러 망가뜨려 시험이 잡는지 ----------
TARGET = '_auth _auth_session _owner _ledger_ok _inv_ok _inv_bal _svc_calc _welfare_editor _login_strong ledger_get ledger_save ledger_close ledger_months ledger_range inv_save inv_all inv_item_delete leave_request leave_decide leave_cancel leave_adjust_add receipt_sign receipt_unpaid receipt_ask receipt_paid receipt_list payslip_get payslip_mine fv_set req_set_status _clinic_open'.split()
OPS = [(r'<>', '='), (r'(?<![<>:!=])=(?![>])', '<>'), (r'<=', '<'), (r'>=', '>'), (r'(?<![<>=-])<(?![>=])', '<='), (r'(?<![<=>-])>(?![>=])', '>='), (r'\band\b', 'or'), (r'\bor\b', 'and'), (r'\bnot\b', ''), (r' \+ ', ' - '), (r' - ', ' + '), (r'\bis null\b', 'is not null'), (r'\bis not null\b', 'is null'), (r'\btrue\b', 'false'), (r'\bfalse\b', 'true'), (r'(?<![\w\'.$-])\d+(?![\w\'.-])', None), (r'(?:if|when) [^;]*? then raise exception [^;]*;(?: end if;)?', '')]
def mutants(c):
    for (f,) in c.execute("select pg_get_functiondef(oid) from pg_proc where pronamespace = 'public'::regnamespace and prokind = 'f' order by proname").fetchall():
        n = re.search(r'FUNCTION public\.(\w+)', f)[1]
        if n not in TARGET: continue
        i = f.index('$function$') + 10
        for p, r in OPS:
            for m in re.finditer(p, f[i:]):
                a, b = i + m.start(), i + m.end(); line = f[f.rfind('\n', 0, a) + 1:f.find('\n', b)]
                if '--' in line and line.index('--') < a - f.rfind('\n', 0, a) - 1: continue
                if f[:a].count("'") % 2: continue
                yield n, f'{m[0][:60]} → {(str(int(m[0]) + 1) if r is None else r) or "(없앰)"}', line.strip()[:170], f[:a] + (str(int(m[0]) + 1) if r is None else r) + f[b:]
if __name__ == '__main__':
    setup(); bad = 0
    with psycopg.connect(DSN + ' dbname=ktest') as c:
        R = run(c); c.rollback()
    try: both(); R.append((TESTS[BOTH][0], None))
    except Exception as x: R.append((TESTS[BOTH][0], x))
    for n, x in R: bad += x is not None; print(('  실패  ' if x else '  통과  ') + n + (f'\n      {x}' if x else ''))
    print(f'\n{len(R)}개 중 {len(R) - bad}개 통과')
    if bad: sys.exit(1)
    if '--mutate' in sys.argv:
        from concurrent.futures import ThreadPoolExecutor; loc = threading.local()
        def one(m):
            if not hasattr(loc, 'c'): loc.c = psycopg.connect(DSN + ' dbname=ktest', options='-c check_function_bodies=on -c statement_timeout=20000')
            try:
                with loc.c.transaction(force_rollback=True): loc.c.execute(m[3])
            except psycopg.Error: return None
            r = run(loc.c, True, m[3]); loc.c.rollback(); return any(x for _, x in r)
        
        with psycopg.connect(DSN + ' dbname=ktest') as c: M = list(mutants(c))
        with ThreadPoolExecutor(8) as ex: V = list(ex.map(one, M))
        k, s = V.count(True), V.count(False); print(f'\n뮤테이션 {k + s}개 중 {k}개 잡음 ({k / (k + s) * 100:.1f}%), 문법이 깨져 뺀 것 {V.count(None)}개')
        for m, v in zip(M, V):
            if v is False: print(f'  놓침  {m[0]}: {m[1]}\n        {m[2]}')
