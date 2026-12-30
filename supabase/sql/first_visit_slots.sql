-- 초진 빈자리 (원장 2026-12-30): 비트 예약관리에 초진을 넣은 뒤 직원이 그 칸을 눌러 마감. 환자 이름·연락처·차트번호는 담지 않는다.
-- 줄이 없으면 빈자리. 다시 열면 closed = false로 남겨 누가 언제 바꿨는지 알 수 있게 한다.
create table if not exists public.fv_slots (
  day date not null,
  m smallint not null check (m between 0 and 1439),   -- 자정부터 센 분 (10:00 = 600)
  closed boolean not null default true,
  updated_by uuid references public.staff(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (day, m)
);
alter table public.fv_slots enable row level security;
revoke all on table public.fv_slots from public, anon, authenticated;
grant all on table public.fv_slots to service_role;

create or replace function public.fv_list(p_staff uuid, p_pin text)
 returns jsonb language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare s staff := _auth(p_staff, p_pin);
begin
  return jsonb_build_object(
    'closed', coalesce((select jsonb_agg(jsonb_build_object('d', f.day, 'm', f.m, 'by', t.name, 'at', f.updated_at) order by f.day, f.m)
      from fv_slots f left join staff t on t.id = f.updated_by where f.closed and f.day >= (now() at time zone 'Asia/Seoul')::date), '[]'::jsonb),
    'at', (select max(updated_at) from fv_slots));
end $function$;

-- 켜고 끄기를 정해서 보낸다(뒤집기가 아님): 두 사람이 같은 칸을 눌러도 다시 열리지 않는다. 실제로 바뀐 칸만 돌려준다.
create or replace function public.fv_set(p_staff uuid, p_pin text, p_day date, p_ms int[], p_on boolean)
 returns int[] language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare s staff := _auth(p_staff, p_pin); t0 date := (now() at time zone 'Asia/Seoul')::date; r int[];
begin
  if p_on is null or p_day is null or p_day < t0 or p_day > t0 + 60 or not _clinic_open(p_day) then raise exception 'BAD_DAY'; end if;
  if coalesce(cardinality(p_ms), 0) not between 1 and 48 or exists (select 1 from unnest(p_ms) m where m is null or m not between 0 and 1439 or m % 30 <> 0) then raise exception 'BAD_SLOT'; end if;
  with x as (
    insert into fv_slots as f (day, m, closed, updated_by, updated_at)
    select p_day, m, true, s.id, now() from (select distinct unnest(p_ms) m) q where p_on
    on conflict (day, m) do update set closed = true, updated_by = s.id, updated_at = now() where not f.closed
    returning f.m
  ), y as (
    update fv_slots f set closed = false, updated_by = s.id, updated_at = now()
    where not p_on and f.day = p_day and f.m = any(p_ms) and f.closed returning f.m
  )
  select coalesce(array_agg(m::int order by m), '{}') into r from (select m from x union all select m from y) z;
  return r;
end $function$;

revoke all on function public.fv_list(uuid, text) from public, anon;
revoke all on function public.fv_set(uuid, text, date, int[], boolean) from public, anon;
grant execute on function public.fv_list(uuid, text) to authenticated, service_role;
grant execute on function public.fv_set(uuid, text, date, int[], boolean) to authenticated, service_role;
