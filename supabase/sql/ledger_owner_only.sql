-- 매출 장부: 기간 전체 자료와 날짜별 금액은 원장만 (2026-12-26 원장 결정)
create or replace function public.ledger_range(p_staff uuid, p_pin text, p_from date, p_to date)
returns jsonb language plpgsql security definer set search_path to 'public', 'extensions' as $function$
declare s staff := _auth(p_staff, p_pin);
begin
  if s.role is distinct from 'owner' then raise exception 'FORBIDDEN'; end if;
  return jsonb_build_object(
    'days', coalesce((select jsonb_agg(to_jsonb(d) order by d.day) from ledger_days d where d.day between p_from and p_to), '[]'::jsonb),
    'rows', coalesce((select jsonb_agg(to_jsonb(r) order by r.day, r.seq) from ledger_rows r where r.day between p_from and p_to), '[]'::jsonb));
end $function$;

create or replace function public.ledger_months(p_staff uuid, p_pin text, p_from date, p_to date)
returns jsonb language plpgsql security definer set search_path to 'public', 'extensions' as $function$
declare s staff := _auth(p_staff, p_pin); own boolean;
begin
  if not _ledger_ok(s) then raise exception 'FORBIDDEN'; end if;
  own := coalesce(s.role = 'owner', false);
  return coalesce((select jsonb_agg(
      jsonb_build_object('day', d.day, 'status', d.status, 'n', t.n,
        'diff', t.card - (d.term1 + d.term2 + d.term_etc + t.card_adj),
        'check', case when d.check_req is null then null when d.check_done_at is null then 'open' else 'done' end)
      || case when own then jsonb_build_object('term1', d.term1, 'term2', d.term2, 'term_etc', d.term_etc, 'expense', d.expense,
        'cash', t.cash, 'card', t.card, 'bank', t.bank, 'card_adj', t.card_adj, 'cash_adj', t.cash_adj) else '{}'::jsonb end
      order by d.day)
    from ledger_days d cross join lateral (
      select count(*) n, coalesce(sum(cash),0) cash, coalesce(sum(card),0) card, coalesce(sum(bank),0) bank,
        coalesce(sum(card_adj),0) card_adj, coalesce(sum(cash_adj),0) cash_adj from ledger_rows r where r.day = d.day) t
    where d.day between p_from and p_to), '[]'::jsonb);
end $function$;
