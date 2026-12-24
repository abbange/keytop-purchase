-- 신환 지역 지도: 브이월드 인증키 저장(원장만)·읽기(신환 지역을 볼 수 있는 사람만). 아직 서버에 적용하지 않음(원장 확인 뒤 적용)
create or replace function public.geo_mapkey_get(p_staff uuid, p_pin text) returns text language plpgsql security definer set search_path = public, extensions as $$
declare s staff := _auth(p_staff, p_pin); begin if not _geo_ok(s) then raise exception 'FORBIDDEN'; end if; return (select value from settings where key = 'vworld_key'); end $$;
create or replace function public.geo_mapkey_set(p_staff uuid, p_pin text, p_key text) returns void language plpgsql security definer set search_path = public, extensions as $$
declare s staff := _auth(p_staff, p_pin); begin if s.role <> 'owner' then raise exception 'FORBIDDEN'; end if;
  if coalesce(p_key,'') = '' then delete from settings where key = 'vworld_key'; return; end if;
  if p_key !~ '^[A-Za-z0-9-]{20,60}$' then raise exception 'BAD'; end if;
  insert into settings(key, value) values ('vworld_key', p_key) on conflict (key) do update set value = excluded.value; end $$;
revoke all on function public.geo_mapkey_get(uuid,text), public.geo_mapkey_set(uuid,text,text) from public, anon;
grant execute on function public.geo_mapkey_get(uuid,text), public.geo_mapkey_set(uuid,text,text) to authenticated;
