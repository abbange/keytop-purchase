#!/usr/bin/env python3
"""키탑 워크스페이스 백업 파일을 "빈" Postgres에 복구한다.

  python3 -I restore.py keytop-backup-....json(.gz) "host=... dbname=... user=postgres"

- 운영 데이터베이스에는 쓰지 말 것. public에 표가 하나라도 있으면 아무것도 하지 않고 멈춘다.
- 전체를 한 번에 처리한다(트랜잭션). 중간에 틀리면 아무것도 남지 않는다.
- 예약 작업(cron)은 만들지 않고 이름만 알려 준다. 알림 주소를 새 서버로 바꾼 뒤에 직접 켠다.
- 형식 2(2026-12 이전) 파일에는 잠금 정보가 없으므로, 모든 표를 잠그고 함수 실행 권한을 모두 거둔 채로 복구한다.
psql이 필요하다. 비밀번호는 PGPASSWORD 환경 변수로 준다.
"""
import gzip, json, re, subprocess, sys

path, dsn = sys.argv[1], sys.argv[2]
raw = (gzip.open if path.endswith('.gz') else open)(path, 'rb').read().decode()
d = json.loads(raw); s, T, new = d['schema'], d['tables'], d['format'] >= 3
if d.get('app') != 'keytop-workspace': sys.exit('키탑 워크스페이스 백업이 아닙니다')
q = lambda n: '"' + n.replace('"', '""') + '"'
lit = lambda x: "'" + x.replace("'", "''") + "'"
sql = ["\\set ON_ERROR_STOP 1", 'begin;', "set local standard_conforming_strings = on; set local check_function_bodies = off; set local search_path = public, extensions;",
  "do $$ begin if exists (select 1 from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r') then raise exception '비어 있지 않은 데이터베이스입니다. 멈춥니다'; end if; end $$;"]
notes = []

def coltype(t, c):
    if c['type'] != 'ARRAY': return c['type']
    m = re.search(r'::(\w+)\[\]', c['default'] or '')          # 형식 2는 배열의 종류가 없어 추정한다
    if m: return m[1] + '[]'
    v = T.get(t, [])
    rows = [r[v['columns'].index(c['name'])] for r in v['rows']] if isinstance(v, dict) else [r.get(c['name']) for r in v]
    flat = [x for a in rows if a for x in a if x is not None]
    ty = 'text' if not flat else 'integer' if all(type(x) is int for x in flat) else 'uuid' if all(re.fullmatch(r'[0-9a-f-]{36}', str(x)) for x in flat) else 'text'
    notes.append(f'배열 종류 추정: {t}.{c["name"]} = {ty}[]'); return ty + '[]'

seqs = []
for t, cs in s['columns'].items():
    parts = []
    for c in cs:
        m, idn = re.search(r"nextval\('([^']+)'", c['default'] or ''), c.get('identity')
        if not new and c['name'] == 'id' and c['type'] in ('bigint', 'integer') and not c['default']: idn = 'a'; notes.append(f'자동 번호로 추정: {t}.id')
        if m: sql.append(f'create sequence {m[1]};')
        if m or idn: seqs.append((t, c['name'], m and m[1]))
        parts.append(f"{q(c['name'])} {coltype(t, c)}" + (f" generated {'always' if idn == 'a' else 'by default'} as identity" if idn else f" default {c['default']}" if c['default'] else '') + (' not null' if c['nullable'] == 'NO' else ''))
    sql.append(f'create table public.{q(t)} ({", ".join(parts)});')
    sql.append(f'alter table public.{q(t)} enable row level security;')   # 잠근 채로 시작
sql += [f + ';' for f in s['functions']]

# 자료: 숫자가 바뀌지 않도록 원문을 그대로 넣고 Postgres가 읽게 한다
sql.append(f'create temp table _bk on commit drop as select {lit(raw)}::jsonb j;')
sql.append("create temp table _t on commit drop as select key t, value v from _bk, jsonb_each(j->'tables');")
for t, v in T.items():
    cols = ', '.join(q(c['name']) for c in s['columns'][t])
    src = (f"(select (select jsonb_object_agg(c, r->(i::int - 1)) from unnest(array[{', '.join(lit(c) for c in v['columns'])}]) with ordinality u(c, i)) o from _t, jsonb_array_elements(v->'rows') r where t = {lit(t)}) z"
           if isinstance(v, dict) else f"(select r o from _t, jsonb_array_elements(v) r where t = {lit(t)}) z")
    sql.append(f'insert into public.{q(t)} ({cols}) overriding system value select {", ".join("(p)." + q(c["name"]) for c in s["columns"][t])} from (select jsonb_populate_record(null::public.{q(t)}, o) p from {src} offset 0) y;')
for t, c, sq in seqs:
    sql.append(f"select setval({lit(sq) if sq else f'pg_get_serial_sequence({lit(q(t))}, {lit(c)})'}, coalesce((select max({q(c)}) from public.{q(t)}), 0) + 1, false);")
    if sq: sql.append(f'alter sequence {sq} owned by public.{q(t)}.{q(c)};')

have = set(s['columns'])
for fk in (False, True):
    for c in s['constraints']:
        if c['def'].startswith('FOREIGN KEY') != fk or not fk and c['def'].startswith('NOT NULL'): continue
        if c['table'].strip('"') not in have: notes.append(f"표가 백업에 없음: {c['table']}"); continue
        nv = ''
        if 'REFERENCES auth.' in c['def']:
            nv = ' not valid'; notes.append(f"{c['table']}: 로그인 계정(auth.users)은 백업에 없음. 계정을 다시 만들어 이어야 함")
        sql.append(f"alter table {c['table']} add " + (f"constraint {q(c['name'])} " if c.get('name') else '') + c['def'] + nv + ';')
sql += [i + ';' for i in s.get('indexes', [])] + [t + ';' for t in s['triggers']]

sql.append('revoke all on all functions in schema public from public, anon, authenticated; revoke all on all tables in schema public from anon, authenticated; revoke all on all sequences in schema public from anon, authenticated;')
if new:
    for f, rs in s['function_grants'].items():
        if rs: sql.append(f'grant execute on function {f} to {", ".join(rs)};')
    for t, g in s['table_grants'].items():
        for r, ps in g.items(): sql.append(f'grant {", ".join(ps)} on public.{q(t)} to {r};')
    for t in sorted(have - set(s['rls'])): notes.append(f'원본에서 잠겨 있지 않던 표(여기서는 잠가 둠): {t}')
    for p in s['policies']: notes.append(f"정책은 직접 확인: {p['tablename']}.{p['policyname']}")
    for j in s['cron']: notes.append(f"예약 작업(꺼 둠): {j['name']} [{j['schedule']}] {j['command']}")
else: notes.append('형식 2 파일: 함수 실행 권한 정보가 없어 모두 막아 둠. 앱을 쓰려면 권한을 따로 줘야 함')

want = ' union all '.join(f"select {lit(t)} t, {n} n, (select count(*) from public.{q(t)}) m" for t, n in d['counts'].items())
sql.append(f"do $$ declare b text; begin select string_agg(t, ', ') into b from ({want}) w where n <> m; if b is not null then raise exception '행 수가 다른 표: %', b; end if; end $$;")
sql.append('commit;')
r = subprocess.run(['psql', dsn, '-X', '-q', '-o', '/dev/null', '-f', '-'], input='\n'.join(sql), text=True, capture_output=True)
if r.returncode: sys.exit('복구 실패(되돌림): ' + r.stderr[:1500])
print(f"복구 완료: 백업 시각 {d['created_at']}, 표 {len(T)}개, {sum(d['counts'].values()):,}행")
print('\n'.join('- ' + n for n in dict.fromkeys(notes)))
