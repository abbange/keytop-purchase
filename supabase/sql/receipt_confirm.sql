-- 수령증: 직원이 "받았어요"(received_at) → 원장이 "입금했어요"(paid_at)로 마무리, 원장이 보내는 "확인 부탁"(asked_at). 원장 2026-12-30
alter table public.receipts add column if not exists received_at timestamptz, add column if not exists asked_at timestamptz;
-- 전에 수령된 것은 이미 끝난 것으로 둔다(원장 확인 대기로 쌓이지 않게)
update public.receipts set received_at = paid_at where paid_at is not null and received_at is null;

create or replace function public.receipt_unpaid(p_staff uuid, p_pin text, p_id uuid, p_on boolean, p_note text default null::text)
 returns void language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare s staff := _auth(p_staff, p_pin); r receipts; o uuid;
begin
  select * into r from receipts where id = p_id;
  if r.id is null or r.staff_id is distinct from s.id then raise exception 'FORBIDDEN'; end if;  -- 본인 것만 (원장도 대신 못 누름)
  if r.status = 'void' then raise exception 'VOID'; end if;
  if p_on then
    update receipts set unpaid_at = now(), unpaid_note = nullif(btrim(coalesce(p_note,'')),''), received_at = null, paid_at = null where id = p_id;
    select id into o from staff where role = 'owner' and active is not false limit 1;
    if o is not null then
      perform _notify(jsonb_build_object('staff', jsonb_build_array(o)), '💸 입금 확인 요청 · ' || s.name,
        r.content || ' ' || to_char(r.amount, 'FM999,999,999') || '원 · 아직 입금되지 않았대요', 'receipt');
    end if;
  else
    update receipts set unpaid_at = null, unpaid_note = null, received_at = coalesce(r.received_at, now()) where id = p_id;
  end if;
end $function$;

create or replace function public.receipt_ask(p_staff uuid, p_pin text, p_id uuid)
 returns void language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare s staff := _auth(p_staff, p_pin); r receipts;
begin
  if s.role <> 'owner' then raise exception 'FORBIDDEN'; end if;
  select * into r from receipts where id = p_id;
  if r.id is null then raise exception 'NOT_FOUND'; end if;
  if r.status <> 'signed' or r.received_at is not null or r.paid_at is not null then raise exception 'ALREADY'; end if;
  update receipts set asked_at = now() where id = p_id;
  perform _notify(jsonb_build_object('staff', jsonb_build_array(r.staff_id)), '수령 확인을 부탁드려요',
    r.content || ' ' || to_char(r.amount, 'FM999,999,999') || '원 · 수령하셨다면 "받았어요"를 눌러 주세요', 'receipt');
end $function$;
revoke all on function public.receipt_ask(uuid, text, uuid) from public, anon;
grant execute on function public.receipt_ask(uuid, text, uuid) to authenticated, service_role;
