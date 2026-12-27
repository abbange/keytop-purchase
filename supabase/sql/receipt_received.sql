-- 수령증 기본값 "미수령" (원장 2026-12-27): 직원이 미수령 요청을 먼저 하지 않았어도 "수령"을 누를 수 있게 함
-- 바뀐 곳은 else 줄뿐: paid_at을 요청이 있었을 때만 채우던 것 → 비어 있으면 채움. 예전 앱 화면에서 불러도 결과가 같다.
create or replace function public.receipt_unpaid(p_staff uuid, p_pin text, p_id uuid, p_on boolean, p_note text default null::text)
 returns void language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare s staff := _auth(p_staff, p_pin); r receipts; o uuid;
begin
  select * into r from receipts where id = p_id;
  if r.id is null or r.staff_id is distinct from s.id then raise exception 'FORBIDDEN'; end if;  -- 본인 것만 (원장도 대신 못 누름)
  if r.status = 'void' then raise exception 'VOID'; end if;
  if p_on then
    update receipts set unpaid_at = now(), unpaid_note = nullif(btrim(coalesce(p_note,'')),''), paid_at = null where id = p_id;
    select id into o from staff where role = 'owner' and active is not false limit 1;
    if o is not null then
      perform _notify(jsonb_build_object('staff', jsonb_build_array(o)), '💸 입금 확인 요청 · ' || s.name,
        r.content || ' ' || to_char(r.amount, 'FM999,999,999') || '원 · 아직 입금되지 않았대요', 'receipt');
    end if;
  else
    update receipts set unpaid_at = null, unpaid_note = null, paid_at = coalesce(r.paid_at, now()) where id = p_id;
  end if;
end $function$;
