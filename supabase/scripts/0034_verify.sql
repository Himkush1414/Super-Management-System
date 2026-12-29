-- ============================================================================
-- NR Industries — supabase/scripts/0034_verify.sql   (NOT a migration)
-- READ-ONLY. Run after 0034: every row must say ok = true.
-- ============================================================================
select 'inv_import_apply2 is security definer and checks the role' as check,
       coalesce((select p.prosecdef and p.prosrc like '%inv_can_manage()%' from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public' and p.proname = 'inv_import_apply2'), false) as ok
union all
select 'the index on the serial key is there and valid',
       exists (select 1 from pg_index i join pg_class c on c.oid = i.indexrelid where c.relname = 'inv_products_serial_key' and i.indisvalid)
union all
select 'the earlier import function is still there',
       exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'inv_import_apply')
union all
select 'anon may call no inv_ function',
       not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                    where n.nspname = 'public' and p.proname like 'inv\_%' and has_function_privilege('anon', p.oid, 'execute'));
