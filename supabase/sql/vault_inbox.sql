-- 금고 받은 편지함: 바깥(원장이 시킨 자동 작업)이 원장의 공개 열쇠로 잠근 자료를 넣어 두면, 원장이 금고를 열 때 앱이 풀어서 금고에 넣는다. 원장 2027-01-01
-- 서버에는 공개 열쇠와 암호문만 있다. 푸는 열쇠는 금고 안(vault_items, 금고 비밀번호로 암호화)에만 있어 서버·백업·직원은 풀 수 없다.
alter table public.vault_meta add column if not exists seal_pub text;
create table if not exists public.vault_inbox (
  id uuid primary key default gen_random_uuid(),
  wk text not null check (length(wk) between 300 and 1000),      -- 공개 열쇠(RSA-OAEP 3072)로 잠근 일회용 열쇠
  iv text not null check (length(iv) = 16),
  data text not null check (length(data) between 16 and 4000000),
  created_at timestamptz not null default now());
alter table public.vault_inbox enable row level security;          -- 정책 없음: 표는 아무도 직접 못 읽는다
revoke all on table public.vault_inbox from public, anon, authenticated;

create or replace function public.vault_get(p_staff uuid, p_pin text)
 returns jsonb language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare s staff := _owner(p_staff, p_pin);
begin
  return jsonb_build_object('meta', (select to_jsonb(m) from vault_meta m), 'items', (select coalesce(jsonb_agg(to_jsonb(i)), '[]') from vault_items i),
    'inbox', (select coalesce(jsonb_agg(to_jsonb(b) order by b.created_at), '[]') from vault_inbox b));
end $function$;

-- 공개 열쇠를 올린다(원장만)
create or replace function public.vault_seal_put(p_staff uuid, p_pin text, p_pub text)
 returns void language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare s staff := _owner(p_staff, p_pin);
begin
  if length(coalesce(p_pub, '')) not between 500 and 700 then raise exception 'BAD_KEY'; end if;
  update vault_meta set seal_pub = p_pub where id = 1;   -- 앱 연결은 where 없는 update를 막는다(safeupdate)
  if not found then raise exception 'NOT_FOUND'; end if;
end $function$;

-- 금고에 옮겨 담은 것을 편지함에서 지운다(원장만)
create or replace function public.vault_inbox_done(p_staff uuid, p_pin text, p_id uuid)
 returns void language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare s staff := _owner(p_staff, p_pin);
begin
  delete from vault_inbox where id = p_id;
end $function$;

revoke all on function public.vault_get(uuid, text) from public, anon;
revoke all on function public.vault_seal_put(uuid, text, text) from public, anon;
revoke all on function public.vault_inbox_done(uuid, text, uuid) from public, anon;
grant execute on function public.vault_get(uuid, text) to authenticated, service_role;
grant execute on function public.vault_seal_put(uuid, text, text) to authenticated, service_role;
grant execute on function public.vault_inbox_done(uuid, text, uuid) to authenticated, service_role;
