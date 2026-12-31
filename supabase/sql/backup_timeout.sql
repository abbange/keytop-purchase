-- 자동 백업(Apps Script)은 비로그인(anon)으로 불러 3초 제한에 걸린다. 2026-12-31 새벽에 2.67초가 걸려 곧 실패할 수 있다.
-- 이 함수만 제한을 60초로 늘린다. PostgREST가 함수에 붙은 statement_timeout을 요청에 적용한다. 내용과 권한은 그대로다.
-- 되돌리기: alter function public.backup_dump(text) reset statement_timeout;
alter function public.backup_dump(text) set statement_timeout to '60s';
notify pgrst, 'reload schema';
