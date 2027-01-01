-- 매출 장부 흐름 분석: 원장만 (2026-12-26). 환자 차트번호는 내보내지 않고 날짜별·첫 방문 달별 합계만 준다
-- days: [날짜, 수납액(현금+카드+계좌), 내원(같은 날 같은 차트번호는 1건), 장부에 처음 나온 환자(초진), 직전 내원에서 90일 넘어 온 재진]
-- cohorts: 처음 온 달별 [달, 1년이 지난 환자, 그중 1년(365일) 안에 다시 온 환자]
create or replace function public.ledger_trend_data(p_staff uuid, p_pin text)
returns jsonb language plpgsql stable security definer set search_path to 'public', 'extensions' as $function$
declare s staff := _auth(p_staff, p_pin); v_today date := (now() at time zone 'Asia/Seoul')::date; v_last date;
begin
  if s.role is distinct from 'owner' then raise exception 'FORBIDDEN'; end if;
  perform _need_otp(); -- 금고와 같은 OTP(그 로그인에서 30분 안). 2027-01-01 원장 요청
  select max(day) into v_last from ledger_rows where day <= v_today;
  return (
    with v as materialized (
      select day, chart, sum(cash + card + bank) amt from ledger_rows where day <= v_today group by day, chart
    ), seq as (
      select day, chart, amt, lead(day) over (partition by chart order by day) next_day, row_number() over (partition by chart order by day) k,
        day - lag(day) over (partition by chart order by day) gap
      from v
    ), d as (
      select day, sum(amt) amt, count(chart) visits, count(*) filter (where k = 1 and chart is not null) fresh,
        count(*) filter (where chart is not null and gap > 90) g90 from seq group by day
    ), c as (
      select to_char(day, 'YYYY-MM') ym, count(*) n, count(*) filter (where next_day <= day + 365) back
      from seq where k = 1 and chart is not null and day + 365 <= v_last group by 1
    )
    select jsonb_build_object('last', v_last,
      'days', coalesce((select jsonb_agg(jsonb_build_array(day, amt, visits, fresh, g90) order by day) from d), '[]'::jsonb),
      'cohorts', coalesce((select jsonb_agg(jsonb_build_array(ym, n, back) order by ym) from c), '[]'::jsonb)));
end $function$;
revoke all on function public.ledger_trend_data(uuid, text) from public, anon;
grant execute on function public.ledger_trend_data(uuid, text) to authenticated;
