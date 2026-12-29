-- ============================================================================
-- NR Industries — 0034_inventory_import_large.sql
--
-- "Import from document" for long lists, and for lists whose serials are in
-- the Archive.
--
-- ADDITIVE ONLY:
--   * one new function, inv_import_apply2;
--   * one new index on inv_products (how the import compares serials).
-- No existing function, table, column, trigger, policy or row is changed.
-- inv_import_apply (0033) stays and keeps working. The website uses
-- inv_import_apply2 when it exists and inv_import_apply when it doesn't, so
-- this migration can be applied before or after the website is deployed.
--
-- WHAT IS NEW against inv_import_apply
--   * p_restore: archived products the person chose to restore. They come
--     back with their whole history and their balance from the file is saved
--     as a stock count, all in the same transaction. A serial stays one
--     product for ever: it is never created a second time.
--   * up to 20,000 rows per import (was 5,000): the rows are checked and
--     written as sets, not one by one, so a long list stays inside the
--     statement time limit.
-- Everything else is the same: one transaction, everything checked again
-- against the data as it is now before anything is written, idempotent on
-- the batch key, 10 imports per 10 minutes, inventory account only.
-- ============================================================================

begin;

create index if not exists inv_products_serial_key on public.inv_products (public.inv_serial_key(serial_no));

--   p_counts  [{id, key, counted}]  matched (or restored) products: the file's balance -> a stock count
--   p_new     [{serial, description, specification, rate, balance}]
--   p_fills   [{id, specification, rate}]  empty specification / rate to fill (only if still empty)
--   p_archive [uuid]  active products not in the file, archived on request
--   p_restore [uuid]  archived products to restore
-- {status: ok | duplicate | stale | invalid | rate_limited, ...counts}
create or replace function public.inv_import_apply2(
  p_batch_key text,
  p_counts    jsonb,
  p_new       jsonb,
  p_fills     jsonb,
  p_archive   uuid[],
  p_restore   uuid[],
  p_rows      int
)
returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare
  c_max     constant int := 20000;
  c_qty     constant text := '^[0-9]{1,11}(\.[0-9]{1,3})?$';
  c_rate    constant text := '^[0-9]{1,12}(\.[0-9]{1,2})?$';
  c_uuid    constant text := '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$';
  v_today   date := public.inv_today();
  v_month   date := date_trunc('month', public.inv_today())::date;
  v_from    date := public.inv_counts_from();
  v_counts  jsonb := coalesce(p_counts, '[]'::jsonb);
  v_new     jsonb := coalesce(p_new, '[]'::jsonb);
  v_fills   jsonb := coalesce(p_fills, '[]'::jsonb);
  v_archive uuid[] := coalesce(p_archive, '{}'::uuid[]);
  v_restore uuid[] := coalesce(p_restore, '{}'::uuid[]);
  v_run     public.inv_import_runs;
  v_run_id  bigint;
  v_ids     uuid[];
  v_new_ids uuid[];
  v_before  jsonb;
  v_bad     text;
  v_adj     int := 0;
  v_fill    int := 0;
begin
  if not public.inv_can_manage() then
    raise exception 'not permitted' using errcode = '42501';
  end if;
  if p_batch_key is null or char_length(p_batch_key) not between 8 and 120 then
    return jsonb_build_object('status', 'invalid', 'message', 'Please read the file again.');
  end if;
  if jsonb_typeof(v_counts) <> 'array' or jsonb_typeof(v_new) <> 'array' or jsonb_typeof(v_fills) <> 'array' then
    return jsonb_build_object('status', 'invalid', 'message', 'The import is not in the right form.');
  end if;
  if jsonb_array_length(v_counts) + jsonb_array_length(v_new) > c_max or jsonb_array_length(v_fills) > c_max
     or cardinality(v_archive) > c_max or cardinality(v_restore) > c_max then
    return jsonb_build_object('status', 'invalid', 'message', 'At most 20,000 rows per import.');
  end if;
  if exists (select 1 from jsonb_array_elements(v_counts || v_fills) x where coalesce(x ->> 'id', '') !~ c_uuid) then
    return jsonb_build_object('status', 'invalid', 'message', 'The import is not in the right form.');
  end if;

  -- the same batch twice (double tap): wait for the first, then answer with its result
  perform pg_advisory_xact_lock(hashtextextended(p_batch_key, 7243033));
  select * into v_run from public.inv_import_runs where batch_key = p_batch_key;
  if found then
    return jsonb_build_object('status', 'duplicate', 'run_id', v_run.id, 'counted', v_run.counted, 'adjusted', v_run.adjusted,
                              'added', v_run.added, 'filled', v_run.filled, 'archived', v_run.archived);
  end if;
  if (select count(*) from public.inv_import_runs where created_by = auth.uid() and created_at > now() - interval '10 minutes') >= 10 then
    return jsonb_build_object('status', 'rate_limited', 'message', 'Too many imports in a short time. Wait a few minutes, then try again.');
  end if;
  if jsonb_array_length(v_counts) > 0 and v_month < v_from then
    return jsonb_build_object('status', 'invalid',
      'message', 'Balances from a document can be recorded from ' || to_char(v_from, 'FMDD FMMonth YYYY') || '.');
  end if;

  perform public.inv_rollover2();
  perform public.inv_ledger_lock(false);

  -- lock every product the import touches, in one order (no deadlock with another writer)
  select coalesce(array_agg(x order by x), '{}') into v_ids from (
    select (c ->> 'id')::uuid x from jsonb_array_elements(v_counts) c
    union select (f ->> 'id')::uuid from jsonb_array_elements(v_fills) f
    union select unnest(v_archive)
    union select unnest(v_restore)) z;
  perform 1 from public.inv_products where id = any(v_ids) order by id for update;

  -- ── check everything against the data as it is now ─────────────────────
  if (select count(*) <> count(distinct c ->> 'id') from jsonb_array_elements(v_counts) c)
     or (select count(*) <> count(distinct f ->> 'id') from jsonb_array_elements(v_fills) f) then
    return jsonb_build_object('status', 'invalid', 'message', 'A product appears twice in the import.');
  end if;
  if exists (select 1 from unnest(v_restore) r(id)
              where not exists (select 1 from public.inv_products p where p.id = r.id and not p.is_active)
                 or r.id = any(v_archive)) then
    return jsonb_build_object('status', 'stale', 'message', 'A product to restore changed since the preview. Read the file again.');
  end if;
  if exists (select 1 from jsonb_array_elements(v_counts) c
               left join public.inv_products p on p.id = (c ->> 'id')::uuid
              where p.id is null or public.inv_serial_key(p.serial_no) <> coalesce(c ->> 'key', '')
                 or not (p.is_active or p.id = any(v_restore))) then
    return jsonb_build_object('status', 'stale',
      'message', 'The Inventory changed since the preview (a product was renamed, archived or removed). Read the file again.');
  end if;
  select p.serial_no into v_bad from jsonb_array_elements(v_counts) c join public.inv_products p on p.id = (c ->> 'id')::uuid
   where coalesce(c ->> 'counted', '') !~ c_qty limit 1;
  if found then
    return jsonb_build_object('status', 'invalid', 'message', 'A balance in the import is not usable (' || v_bad || ').');
  end if;

  if exists (select 1 from jsonb_array_elements(v_new) n
              where char_length(btrim(coalesce(n ->> 'serial', ''))) not between 1 and 40
                 or char_length(btrim(coalesce(n ->> 'description', ''))) not between 1 and 300
                 or char_length(btrim(coalesce(n ->> 'specification', ''))) > 300) then
    return jsonb_build_object('status', 'invalid', 'message', 'A new product needs a serial (40 characters at most) and a description (300 at most).');
  end if;
  if (select count(*) <> count(distinct public.inv_serial_key(n ->> 'serial')) from jsonb_array_elements(v_new) n) then
    return jsonb_build_object('status', 'invalid', 'message', 'A new serial appears twice in the import.');
  end if;
  select btrim(n ->> 'serial') into v_bad from jsonb_array_elements(v_new) n
   where coalesce(n ->> 'balance', '') !~ c_qty or coalesce(nullif(n ->> 'rate', ''), '0') !~ c_rate limit 1;
  if found then
    return jsonb_build_object('status', 'invalid', 'message', 'A number in the import is not usable (' || v_bad || ').');
  end if;
  -- a serial is one product for ever, active or archived
  select btrim(n ->> 'serial') || case when p.is_active then ' exists now. Read the file again.'
                                       else ' is in the Archive: Restore it or use a new serial. Read the file again.' end
    into v_bad
    from jsonb_array_elements(v_new) n join public.inv_products p on public.inv_serial_key(p.serial_no) = public.inv_serial_key(n ->> 'serial')
   limit 1;
  if found then
    return jsonb_build_object('status', 'stale', 'message', 'Serial ' || v_bad);
  end if;

  if exists (select 1 from jsonb_array_elements(v_fills) f left join public.inv_products p on p.id = (f ->> 'id')::uuid
              where p.id is null or not (p.is_active or p.id = any(v_restore))) then
    return jsonb_build_object('status', 'stale', 'message', 'The Inventory changed since the preview. Read the file again.');
  end if;
  if exists (select 1 from jsonb_array_elements(v_fills) f
              where coalesce(nullif(f ->> 'rate', ''), '0') !~ c_rate or char_length(btrim(coalesce(f ->> 'specification', ''))) > 300) then
    return jsonb_build_object('status', 'invalid', 'message', 'A rate or specification in the import is not usable.');
  end if;

  if (select count(*) <> count(distinct a) from unnest(v_archive) a)
     or exists (select 1 from unnest(v_archive) a(id)
                 where not exists (select 1 from public.inv_products p where p.id = a.id and p.is_active)
                    or exists (select 1 from jsonb_array_elements(v_counts) c where (c ->> 'id')::uuid = a.id)) then
    return jsonb_build_object('status', 'stale', 'message', 'A product to archive changed since the preview. Read the file again.');
  end if;

  -- filled only where it is STILL empty (never overwrites)
  select count(*) into v_fill from jsonb_array_elements(v_fills) f join public.inv_products p on p.id = (f ->> 'id')::uuid
   where (btrim(p.specification) = '' and btrim(coalesce(f ->> 'specification', '')) <> '')
      or (p.rate is null and nullif(f ->> 'rate', '') is not null);

  -- ── write ───────────────────────────────────────────────────────────────
  -- (a) restore: the same change and log row as inv_set_product_active
  if cardinality(v_restore) > 0 then
    select jsonb_object_agg(p.id, public.inv_product_json(p)) into v_before from public.inv_products p where p.id = any(v_restore);
    update public.inv_products set is_active = true, archived_at = null, archived_by = null where id = any(v_restore);
    insert into public.inv_product_log (product_id, action, before, after, actor)
    select p.id, 'restore', v_before -> p.id::text, public.inv_product_json(p), auth.uid()
      from public.inv_products p where p.id = any(v_restore) order by p.serial_no;
  end if;

  -- (b) the balances, as stock counts: a pending product's first count is the month-start balance (dated the 1st)
  select count(*) into v_adj from jsonb_array_elements(v_counts) c
   where (c ->> 'counted')::numeric <> public.inv_balance_now((c ->> 'id')::uuid);
  insert into public.inv_import_runs (batch_key, rows_in_file, counted, adjusted, added, filled, archived, created_by)
  values (p_batch_key, greatest(0, coalesce(p_rows, 0)), jsonb_array_length(v_counts), v_adj, jsonb_array_length(v_new),
          v_fill, cardinality(v_archive), auth.uid())
  returning id into v_run_id;
  insert into public.inv_stock_counts (product_id, month, entry_date, counted, balance_before, source, note,
                                       idempotency_key, created_by, import_run_id)
  select p.id, v_month,
         case when p.opening_month < v_month and v_month >= v_from
                   and not exists (select 1 from public.inv_stock_counts k where k.product_id = p.id and k.month = v_month)
              then v_month else v_today end,
         (c.x ->> 'counted')::numeric, public.inv_balance_now(p.id), 'import', 'Imported from a document',
         p_batch_key || ':c' || c.i, auth.uid(), v_run_id
    from jsonb_array_elements(v_counts) with ordinality c(x, i)
    join public.inv_products p on p.id = (c.x ->> 'id')::uuid
   order by c.i;

  -- (c) new products: confirmed when they are added, as by hand
  if jsonb_array_length(v_new) > 0 then
    with ins as (
      insert into public.inv_products (serial_no, description, specification, rate, opening_qty, opening_month, created_by)
      select btrim(n.x ->> 'serial'), btrim(n.x ->> 'description'), btrim(coalesce(n.x ->> 'specification', '')),
             nullif(n.x ->> 'rate', '')::numeric, (n.x ->> 'balance')::numeric, v_month, auth.uid()
        from jsonb_array_elements(v_new) with ordinality n(x, i) order by n.i
      returning id)
    select array_agg(id) into v_new_ids from ins;
    insert into public.inv_product_log (product_id, action, after, actor)
    select p.id, 'import', public.inv_product_json(p), auth.uid()
      from public.inv_products p where p.id = any(v_new_ids) order by p.serial_no;
  end if;

  -- (d) blanks
  if v_fill > 0 then
    select jsonb_object_agg(p.id, public.inv_product_json(p)) into v_before
      from jsonb_array_elements(v_fills) f join public.inv_products p on p.id = (f ->> 'id')::uuid
     where (btrim(p.specification) = '' and btrim(coalesce(f ->> 'specification', '')) <> '')
        or (p.rate is null and nullif(f ->> 'rate', '') is not null);
    update public.inv_products p
       set specification = case when btrim(p.specification) = '' then btrim(coalesce(f.x ->> 'specification', '')) else p.specification end,
           rate = coalesce(p.rate, nullif(f.x ->> 'rate', '')::numeric)
      from jsonb_array_elements(v_fills) f(x)
     where p.id = (f.x ->> 'id')::uuid and v_before ? p.id::text;
    insert into public.inv_product_log (product_id, action, before, after, actor)
    select p.id, 'import', v_before -> p.id::text, public.inv_product_json(p), auth.uid()
      from public.inv_products p where v_before ? p.id::text order by p.serial_no;
  end if;

  -- (e) not in the file, archived on request: the same change and log row as inv_set_product_active
  if cardinality(v_archive) > 0 then
    select jsonb_object_agg(p.id, public.inv_product_json(p)) into v_before from public.inv_products p where p.id = any(v_archive);
    update public.inv_products set is_active = false, archived_at = now(), archived_by = auth.uid() where id = any(v_archive);
    insert into public.inv_product_log (product_id, action, before, after, actor)
    select p.id, 'archive', v_before -> p.id::text, public.inv_product_json(p), auth.uid()
      from public.inv_products p where p.id = any(v_archive) order by p.serial_no;
  end if;

  return jsonb_build_object('status', 'ok', 'run_id', v_run_id, 'counted', jsonb_array_length(v_counts), 'adjusted', v_adj,
                            'added', jsonb_array_length(v_new), 'filled', v_fill, 'archived', cardinality(v_archive),
                            'restored', cardinality(v_restore));
end $$;

do $$
begin
  revoke all on function public.inv_import_apply2(text, jsonb, jsonb, jsonb, uuid[], uuid[], int) from public, anon;
  grant execute on function public.inv_import_apply2(text, jsonb, jsonb, jsonb, uuid[], uuid[], int) to authenticated, service_role;
end $$;

commit;
