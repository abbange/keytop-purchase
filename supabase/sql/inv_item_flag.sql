-- 재고표 "주문했어요"·"이 약은 표시 끄기" (원장 2027-01-01 선택). inv_all은 약품 줄을 통째로 주므로 고칠 것이 없다.
-- 주문 표시는 주문한 다음 날부터 입고가 적히면 화면에서 저절로 풀린다(여기서는 날짜만 남긴다).
alter table public.inv_items add column if not exists ordered_at date, add column if not exists ordered_by uuid, add column if not exists mute boolean not null default false;

create or replace function public.inv_item_flag(p_staff uuid, p_pin text, p_id bigint, p_kind text, p_on boolean)
 returns jsonb language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare s staff := _auth(p_staff, p_pin); it inv_items;
begin
  if not _inv_ok(s) then raise exception 'FORBIDDEN'; end if;
  if p_on is null or p_kind is null or p_kind not in ('order', 'mute') then raise exception 'BAD_KIND'; end if;
  if p_kind = 'order' then update inv_items set ordered_at = case when p_on then (now() at time zone 'Asia/Seoul')::date end, ordered_by = case when p_on then s.id end where id = p_id returning * into it;
  else update inv_items set mute = p_on where id = p_id returning * into it; end if;
  if it.id is null then raise exception 'NOT_FOUND'; end if;
  return jsonb_build_object('ordered_at', it.ordered_at, 'mute', it.mute);
end $function$;
revoke all on function public.inv_item_flag(uuid, text, bigint, text, boolean) from public;
grant execute on function public.inv_item_flag(uuid, text, bigint, text, boolean) to anon, authenticated, service_role;
