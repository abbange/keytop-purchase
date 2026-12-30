-- 백업에 "잠금과 구조"까지 넣는다 (형식 3). 자료를 고치지 않고 백업 만드는 함수만 바꾼다.
-- 형식 2에는 표 잠금(RLS), 함수 실행 권한, 배열 열의 종류, 자동 번호, 색인, 예약 작업, 백업에서 뺀 표의 모양이 없었다.
create or replace function public._backup_payload() returns jsonb
language plpgsql security definer set search_path to 'public', 'extensions' as $function$
declare t record; r jsonb; n int; cols text[]; names text[] := '{}'; datas jsonb[] := '{}'; cnts int[] := '{}'; crons jsonb := '[]';
begin
  for t in select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'
      and table_name not in ('backup_log', 'payslips', 'payslip_views', 'staff_memos', 'pk_challenges', 'pk_grants', 'pk_vault_wraps', 'pk_login_reqs') order by table_name loop
    execute format('select count(*) from %I', t.table_name) into n;
    if n > 1000 then
      select array_agg(column_name::text order by ordinal_position) into cols from information_schema.columns where table_schema = 'public' and table_name = t.table_name;
      execute format('select jsonb_build_object(''columns'', to_jsonb($1), ''rows'', coalesce(jsonb_agg(jsonb_build_array(%s)), ''[]''::jsonb)) from %I x',
        (select string_agg(format('x.%I', c), ', ') from unnest(cols) c), t.table_name) using cols into r;
    else
      execute format('select coalesce(jsonb_agg(to_jsonb(x)), ''[]''::jsonb) from %I x', t.table_name) into r;
    end if;
    names := names || t.table_name::text; datas := datas || r; cnts := cnts || n;
  end loop;
  if to_regclass('cron.job') is not null then
    execute 'select coalesce(jsonb_agg(jsonb_build_object(''name'', jobname, ''schedule'', schedule, ''command'', command) order by jobname), ''[]'') from cron.job where active' into crons;
  end if;
  return jsonb_build_object(
    'app', 'keytop-workspace', 'format', 3, 'created_at', now(),
    'note', 'format 3: 1,000행이 넘는 표는 {"columns":[열 이름], "rows":[[값...]]} 형식, 나머지는 행 객체 배열. 구조(schema)는 자료를 뺀 표까지 모두 담는다. 복구는 supabase/restore/restore.py',
    'counts', (select jsonb_object_agg(a, b) from unnest(names, cnts) u(a, b)),
    'tables', (select jsonb_object_agg(a, b) from unnest(names, datas) u(a, b)),
    'schema', jsonb_build_object(
      'columns', (select jsonb_object_agg(tn, cs) from (select c.relname tn, jsonb_agg(jsonb_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod),
                     'nullable', case when a.attnotnull then 'NO' else 'YES' end, 'default', pg_get_expr(d.adbin, d.adrelid), 'identity', a.attidentity) order by a.attnum) cs
                   from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
                   where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' group by c.relname) q),
      'functions', (select jsonb_agg(pg_get_functiondef(p.oid) order by p.proname) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'),
      'triggers', (select coalesce(jsonb_agg(pg_get_triggerdef(tg.oid)), '[]') from pg_trigger tg join pg_class c on c.oid = tg.tgrelid where c.relnamespace = 'public'::regnamespace and not tg.tgisinternal),
      'constraints', (select jsonb_agg(jsonb_build_object('table', conrelid::regclass::text, 'name', conname, 'def', pg_get_constraintdef(oid))) from pg_constraint where connamespace = 'public'::regnamespace and contype in ('p', 'u', 'c', 'f')),
      'indexes', (select coalesce(jsonb_agg(pg_get_indexdef(i.indexrelid)), '[]') from pg_index i join pg_class c on c.oid = i.indrelid where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
                    and not exists (select 1 from pg_constraint k where k.conindid = i.indexrelid and k.contype in ('p', 'u'))),
      'rls', (select coalesce(jsonb_agg(relname order by relname), '[]') from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and relrowsecurity),
      'policies', (select coalesce(jsonb_agg(to_jsonb(p)), '[]') from pg_policies p where schemaname = 'public'),
      -- 실행할 수 있는 역할만 적는다. 복구할 때는 모두 거둔 뒤 여기 적힌 것만 준다
      'function_grants', (select jsonb_object_agg(p.oid::regprocedure::text, (select coalesce(jsonb_agg(o.rolname), '[]') from pg_roles o where o.rolname in ('anon', 'authenticated', 'service_role') and has_function_privilege(o.oid, p.oid, 'execute')))
                            from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f' and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')),
      'table_grants', (select jsonb_object_agg(c.relname, (select coalesce(jsonb_object_agg(g, ps), '{}') from (select o.rolname g, jsonb_agg(v) ps from pg_roles o, unnest(array['select', 'insert', 'update', 'delete']) v
                            where o.rolname in ('anon', 'authenticated', 'service_role') and has_table_privilege(o.oid, c.oid, v) group by o.rolname) z)) from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'),
      'cron', crons
    ));
end $function$;
