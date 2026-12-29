-- 공지 종료 (원장 2026-12-29): 때가 지난 공지를 지우지 않고 목록에서 내림. 다시 올리기도 된다.
-- 올린 사람 본인, 원장, 실장만. ended_at이 비어 있으면 지금 올라 있는 공지.
alter table public.notices add column if not exists ended_at timestamptz;

create or replace function public.notice_end(p_staff uuid, p_pin text, p_id uuid, p_on boolean)
 returns void language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare s staff := _auth(p_staff, p_pin); n notices;
begin
  select * into n from notices where id = p_id and deleted_at is null;
  if n.id is null then raise exception 'NOT_FOUND'; end if;
  if n.author <> s.id and not _welfare_editor(s) then raise exception 'FORBIDDEN'; end if;
  update notices set ended_at = case when p_on then coalesce(ended_at, now()) end where id = p_id;
end $function$;
revoke all on function public.notice_end(uuid, text, uuid, boolean) from public;
grant execute on function public.notice_end(uuid, text, uuid, boolean) to anon, authenticated, service_role;

-- 200개까지만 주므로 종료한 공지가 올라 있는 공지를 밀어내지 않게 뒤로 보냄
create or replace function public.notice_list(p_staff uuid, p_pin text)
 returns setof notices language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare s staff := _auth(p_staff, p_pin);
begin return query select * from notices where deleted_at is null order by (ended_at is not null), pinned desc, created_at desc limit 200; end $function$;
