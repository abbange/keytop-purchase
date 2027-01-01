-- 휴가: (1) 기다리는 신청만 승인·반려한다. 전에는 직원이 취소한 신청도 원장 화면이 옛것이면 승인돼 되살아났다.
--       (2) "지난 휴가"를 한국 날짜로 본다. 전에는 밤 12시~아침 9시에 어제 쓴 휴가가 취소됐다(서버 시계가 UTC).
create or replace function public.leave_decide(p_staff uuid, p_pin text, p_id uuid, p_status text, p_note text default null::text)
 returns void language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare s staff := _auth(p_staff, p_pin); r leaves;
begin
  if s.role <> 'owner' or p_status not in ('approved','rejected') then raise exception 'FORBIDDEN'; end if;
  update leaves set status = p_status, decided_by = s.id, decided_at = now(), decided_note = nullif(trim(p_note),'') where id = p_id and status = 'requested' returning * into r;
  if r.id is null then raise exception 'NOT_PENDING'; end if;
  perform _notify(jsonb_build_object('staff', jsonb_build_array(r.staff_id), 'except', s.id),
    case p_status when 'approved' then '✓ 휴가 승인' else '휴가 반려' end,
    to_char(r.leave_date, 'MM/DD') || ' ' || _leave_kind_label(r.kind) || coalesce(' — ' || r.decided_note, ''), 'welfare');
end $function$;

create or replace function public.leave_cancel(p_staff uuid, p_pin text, p_id uuid)
 returns void language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare s staff := _auth(p_staff, p_pin); r leaves; proxy boolean;
begin
  select * into r from leaves where id = p_id for update;
  if r.id is null then raise exception 'NOT_FOUND'; end if;
  proxy := _welfare_editor(s) and exists (select 1 from staff where id = r.staff_id and hidden);
  if s.role <> 'owner' and ((r.staff_id <> s.id and not proxy) or (r.status = 'approved' and r.leave_date < (now() at time zone 'Asia/Seoul')::date) or r.status not in ('requested','approved')) then raise exception 'FORBIDDEN'; end if;
  update leaves set status = 'cancelled', decided_by = s.id, decided_at = now() where id = p_id;
  if s.role <> 'owner' and r.status = 'approved' then perform _notify(jsonb_build_object('role','owner'), '휴가 취소 · ' || (select name from staff where id = r.staff_id), to_char(r.leave_date, 'MM/DD'), 'welfare'); end if;
end $function$;
