// packages/functions/src/supabase/crud/bulkSql.ts

/**
 * @fileoverview Bulk CRUD SQL (Supabase)
 * @description The `crud_bulk` function of `createSupabaseBulk` (`bulk.ts`), alone in a module that imports nothing, so Node tooling loads it (`@donotdev/functions/supabase/sql`).
 *
 * @version 0.1.0
 * @since 0.6.0
 * @author AMBROISE PARK Consulting
 */

/**
 * SQL required by the bulk handler (`bulk.ts`): `crud_bulk`, SECURITY INVOKER, called with the
 * caller's minted token, so the table's row policies, column grants and the service-write claim
 * decide every insert, update and delete as for a single write. One table per call; the stored
 * status of each updated row is re-checked under lock (SQLSTATE `PT409` when it changed since the
 * handler read it); inserts name the row's keys only; any failure rolls the whole call back.
 * Granted to anon and authenticated, revoked from service_role. The first lines drop the
 * superseded 4-argument signature. Re-runnable; `dn deploy` applies it.
 *
 * @version 0.1.0
 * @since 0.6.0
 */
export const CRUD_BULK_SQL = `
DROP FUNCTION IF EXISTS crud_bulk(TEXT, JSONB, JSONB, JSONB);

CREATE OR REPLACE FUNCTION public.crud_bulk(
  p_collection        TEXT,
  p_inserts           JSONB,
  p_updates           JSONB,
  p_deletes           JSONB,
  p_expected_statuses JSONB
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  _inserted_ids TEXT[] := ARRAY[]::TEXT[];
  _updated_ids  TEXT[] := ARRAY[]::TEXT[];
  _deleted_ids  TEXT[] := ARRAY[]::TEXT[];

  _insert_count INTEGER;
  _update_count INTEGER;
  _delete_count INTEGER;

  _row           JSONB;
  _row_with_id   JSONB;
  _update_entry  JSONB;
  _patch         JSONB;
  _update_id     TEXT;
  _delete_id     TEXT;
  _inserted_id   TEXT;
  _updated_id    TEXT;
  _deleted_id    TEXT;

  _guard_id        TEXT;
  _expected_status TEXT;
  _found_status    TEXT;
  _found           BOOLEAN;

  _columns     TEXT;
  _set_sql     TEXT;
  _patch_key   TEXT;
  _patch_value JSONB;
  _first_key   BOOLEAN;
BEGIN
  -- 1. Collection name validation — length-bound and safe for quote_ident.
  IF p_collection IS NULL OR length(p_collection) = 0 THEN
    RAISE EXCEPTION 'crud_bulk: p_collection must be a non-empty text';
  END IF;
  IF length(p_collection) > 63 THEN
    RAISE EXCEPTION 'crud_bulk: p_collection exceeds 63-char Postgres identifier limit';
  END IF;

  -- 2. Reject empty batches — handler already short-circuits, but we enforce
  --    the same contract at the SQL boundary.
  _insert_count := COALESCE(jsonb_array_length(p_inserts), 0);
  _update_count := COALESCE(jsonb_array_length(p_updates), 0);
  _delete_count := COALESCE(jsonb_array_length(p_deletes), 0);

  IF _insert_count = 0 AND _update_count = 0 AND _delete_count = 0 THEN
    RAISE EXCEPTION 'crud_bulk: at least one of p_inserts, p_updates, p_deletes must be non-empty';
  END IF;

  -- 3. Status guard — the handler validated each patch against the status it
  --    read before this transaction. Lock every updated row and compare, before
  --    any write: all patches of one id are checked against the pre-bulk status.
  IF _update_count > 0 THEN
    IF p_expected_statuses IS NULL OR jsonb_typeof(p_expected_statuses) <> 'object' THEN
      RAISE EXCEPTION 'crud_bulk: p_expected_statuses must be an object (id -> status read by the handler)';
    END IF;
    FOR _guard_id IN
      SELECT DISTINCT value ->> 'id' FROM jsonb_array_elements(p_updates)
    LOOP
      IF _guard_id IS NULL THEN
        RAISE EXCEPTION 'crud_bulk: each update entry must carry a string "id"';
      END IF;
      IF NOT (p_expected_statuses ? _guard_id) THEN
        RAISE EXCEPTION 'crud_bulk: no expected status for % id=%', p_collection, _guard_id;
      END IF;
      _expected_status := p_expected_statuses ->> _guard_id;

      EXECUTE format(
        'SELECT true, status::text FROM public.%I WHERE id = %L FOR UPDATE',
        p_collection,
        _guard_id
      )
      INTO _found, _found_status;

      IF _found IS NULL THEN
        RAISE EXCEPTION 'crud_bulk: update on % with id=% matched no row', p_collection, _guard_id;
      END IF;
      IF _found_status IS DISTINCT FROM _expected_status THEN
        RAISE EXCEPTION USING
          ERRCODE = 'PT409',
          MESSAGE = format(
            'crud_bulk: status of %s id=%s changed since it was read (expected %s, found %s)',
            p_collection,
            _guard_id,
            COALESCE(_expected_status, 'null'),
            COALESCE(_found_status, 'null')
          );
      END IF;
    END LOOP;
  END IF;

  -- 4. Inserts — preserve input order. Client-generated ids win; otherwise
  --    allocate a uuid. Only the row's keys are written (the column list is
  --    built from them): the other columns keep their defaults, and a caller
  --    needs the INSERT privilege on those columns only. jsonb_populate_record
  --    casts each value to its column type; an unknown key fails loud.
  IF _insert_count > 0 THEN
    FOR _row IN SELECT value FROM jsonb_array_elements(p_inserts)
    LOOP
      IF _row ? 'id' AND jsonb_typeof(_row -> 'id') = 'string' THEN
        _row_with_id := _row;
      ELSE
        _row_with_id := _row || jsonb_build_object('id', gen_random_uuid()::text);
      END IF;

      SELECT string_agg(quote_ident(_key), ', ')
        INTO _columns
        FROM jsonb_object_keys(_row_with_id) AS _key;

      -- No RETURNING: a caller may create a row it may not read (a guest's contact form),
      -- and RETURNING would need the row to pass the select policies. The id is the row's.
      EXECUTE format(
        'INSERT INTO public.%1$I (%2$s) SELECT %2$s FROM jsonb_populate_record(NULL::public.%1$I, $1)',
        p_collection,
        _columns
      )
      USING _row_with_id;
      _inserted_id := _row_with_id ->> 'id';

      _inserted_ids := _inserted_ids || _inserted_id;
    END LOOP;
  END IF;

  -- 5. Updates — partial patches. We build a dynamic SET clause from the
  --    patch keys so unspecified columns are untouched (jsonb_populate_record
  --    would overwrite them with NULLs). Each patch key is quoted via
  --    quote_ident; values are applied as jsonb with -> lookups inside the
  --    generated SQL, binding the whole patch as a single $1 parameter. The id
  --    is a quoted literal (%L), coerced to the id column type.
  IF _update_count > 0 THEN
    FOR _update_entry IN SELECT value FROM jsonb_array_elements(p_updates)
    LOOP
      IF NOT (_update_entry ? 'id') OR jsonb_typeof(_update_entry -> 'id') <> 'string' THEN
        RAISE EXCEPTION 'crud_bulk: each update entry must carry a string "id"';
      END IF;
      IF NOT (_update_entry ? 'patch') OR jsonb_typeof(_update_entry -> 'patch') <> 'object' THEN
        RAISE EXCEPTION 'crud_bulk: each update entry must carry an object "patch"';
      END IF;

      _update_id := _update_entry ->> 'id';
      _patch     := _update_entry -> 'patch';

      -- Empty patch is a no-op at the app layer; refuse it here too so a
      -- caller mistake surfaces loudly instead of silently "succeeding".
      IF (SELECT count(*) FROM jsonb_object_keys(_patch)) = 0 THEN
        RAISE EXCEPTION 'crud_bulk: update patch for id=% is empty', _update_id;
      END IF;

      _set_sql   := '';
      _first_key := TRUE;
      FOR _patch_key, _patch_value IN SELECT * FROM jsonb_each(_patch)
      LOOP
        IF NOT _first_key THEN
          _set_sql := _set_sql || ', ';
        END IF;
        -- quote_ident keeps the column name safe; the value is bound via
        -- $1 so no user data is ever concatenated into SQL.
        _set_sql := _set_sql
          || quote_ident(_patch_key)
          || ' = (jsonb_populate_record(NULL::public.'
          || quote_ident(p_collection)
          || ', $1)).'
          || quote_ident(_patch_key);
        _first_key := FALSE;
      END LOOP;

      EXECUTE format(
        'UPDATE public.%I SET %s WHERE id = %L RETURNING id',
        p_collection,
        _set_sql,
        _update_id
      )
      USING _patch
      INTO _updated_id;

      IF _updated_id IS NULL THEN
        RAISE EXCEPTION 'crud_bulk: update on % with id=% matched no row', p_collection, _update_id;
      END IF;

      _updated_ids := _updated_ids || _updated_id;
    END LOOP;
  END IF;

  -- 6. Deletes — by id, preserve input order.
  IF _delete_count > 0 THEN
    FOR _delete_id IN SELECT value #>> '{}' FROM jsonb_array_elements(p_deletes)
    LOOP
      IF _delete_id IS NULL OR length(_delete_id) = 0 THEN
        RAISE EXCEPTION 'crud_bulk: delete id must be a non-empty string';
      END IF;

      EXECUTE format(
        'DELETE FROM public.%I WHERE id = %L RETURNING id',
        p_collection,
        _delete_id
      )
      INTO _deleted_id;

      IF _deleted_id IS NULL THEN
        RAISE EXCEPTION 'crud_bulk: delete on % with id=% matched no row', p_collection, _delete_id;
      END IF;

      _deleted_ids := _deleted_ids || _deleted_id;
    END LOOP;
  END IF;

  -- 7. Snake_case response — handler normalises both cases but SQL-side
  --    consumers see idiomatic keys.
  RETURN jsonb_build_object(
    'inserted_ids', to_jsonb(_inserted_ids),
    'updated_ids',  to_jsonb(_updated_ids),
    'deleted_ids',  to_jsonb(_deleted_ids)
  );
END;
$$;

-- The caller's rules apply inside (SECURITY INVOKER): anon and authenticated may call it.
REVOKE EXECUTE ON FUNCTION public.crud_bulk(TEXT, JSONB, JSONB, JSONB, JSONB) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.crud_bulk(TEXT, JSONB, JSONB, JSONB, JSONB) FROM service_role;
GRANT  EXECUTE ON FUNCTION public.crud_bulk(TEXT, JSONB, JSONB, JSONB, JSONB) TO anon, authenticated;

COMMENT ON FUNCTION public.crud_bulk(TEXT, JSONB, JSONB, JSONB, JSONB) IS 'Atomic bulk CRUD for one collection, as the caller (SECURITY INVOKER: row policies, column grants and the service-write claim decide); re-checks the stored status of updated rows under lock.';
`;
