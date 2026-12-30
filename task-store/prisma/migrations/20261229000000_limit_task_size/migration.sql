-- Bring stored tasks under the write limits (task-store/src/task-size.ts):
-- description 50,000 characters, metadata 50,000 characters as compact JSON.
-- Oversized leak-scan tasks keep their 20 newest sessions and locations plus
-- the full counts; other oversized descriptions lose their middle. Metadata of
-- an unknown shape is never cut: the task id is logged. Status, assignee and
-- tasks within the limits are untouched, and running this twice is a no-op.

-- Whether a jsonb value is over max_chars as compact JSON. jsonb::text puts
-- one space after every ':' and ',' between members, so it is never more than
-- 1.5 times the compact length: past that no counting is needed. Below it,
-- those spaces are taken off per container (only on small values, because
-- walking a multi-megabyte one is slow).
CREATE OR REPLACE FUNCTION pg_temp.json_over_limit(doc jsonb, max_chars int)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $fn$
  SELECT CASE
    WHEN doc IS NULL OR char_length(doc::text) <= max_chars THEN false
    WHEN char_length(doc::text) > max_chars * 3 / 2 THEN true
    ELSE char_length(doc::text) - (
      SELECT COALESCE(SUM(
        CASE jsonb_typeof(v)
          WHEN 'object' THEN
            GREATEST(2 * (SELECT count(*) FROM jsonb_object_keys(v)) - 1, 0)
          WHEN 'array' THEN GREATEST(jsonb_array_length(v) - 1, 0)
          ELSE 0
        END), 0)
      FROM jsonb_path_query(doc, 'strict $.**') AS v) > max_chars
  END
$fn$;

DO $migration$
DECLARE
  max_chars CONSTANT int := 50000;
  kept CONSTANT int := 20;
  head_chars CONSTANT int := 30000;
  tail_chars CONSTANT int := 19000;
  candidate record;
  old_description text;
  new_description text;
  old_metadata jsonb;
  new_metadata jsonb;
  leak jsonb;
  sessions jsonb;
  locations jsonb;
  session_count numeric;
  location_count numeric;
  description_over boolean;
  metadata_over boolean;
BEGIN
  -- Only ids are held here; rows are read one at a time. Both filters are
  -- cheap supersets: bytes >= characters and jsonb::text >= compact JSON.
  FOR candidate IN
    SELECT "id" FROM "Task"
    WHERE octet_length("description") > max_chars
       OR char_length("metadata"::text) > max_chars
  LOOP
    SELECT "description", "metadata" INTO old_description, old_metadata
    FROM "Task" WHERE "id" = candidate."id" FOR UPDATE;

    description_over := COALESCE(char_length(old_description) > max_chars, false);
    metadata_over := pg_temp.json_over_limit(old_metadata, max_chars);
    CONTINUE WHEN NOT (description_over OR metadata_over);

    new_description := old_description;
    new_metadata := old_metadata;
    leak := old_metadata -> 'leakPatrol';

    -- The known leak-scan shape, current or older. CASE keeps the array
    -- functions away from non-arrays.
    IF (CASE
      WHEN jsonb_typeof(leak) = 'object'
        AND jsonb_typeof(leak -> 'agentId') = 'string'
        AND (jsonb_typeof(leak -> 'envVar') = 'string'
          OR jsonb_typeof(leak -> 'rule') = 'string')
        AND jsonb_typeof(leak -> 'sessions') = 'array'
        AND COALESCE(jsonb_typeof(leak -> 'locations'), 'array') = 'array'
        AND COALESCE(jsonb_typeof(leak -> 'sessionCount'), 'number') = 'number'
        AND COALESCE(jsonb_typeof(leak -> 'locationCount'), 'number') = 'number'
      THEN
        NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(leak -> 'sessions') AS s
          WHERE jsonb_typeof(s) <> 'string')
        AND NOT EXISTS (
          SELECT 1
          FROM jsonb_array_elements(COALESCE(leak -> 'locations', '[]')) AS l
          WHERE jsonb_typeof(l) <> 'object'
            OR jsonb_typeof(l -> 'file') IS DISTINCT FROM 'string'
            OR jsonb_typeof(l -> 'line') IS DISTINCT FROM 'number')
      ELSE false
    END) THEN
      -- A task with a recorded count lists newest first. One filed before the
      -- counts listed everything with no times, appended in order, so its last
      -- entries are taken, reversed.
      session_count := GREATEST(
        (leak ->> 'sessionCount')::numeric,
        jsonb_array_length(leak -> 'sessions'));
      SELECT COALESCE(jsonb_agg(value ORDER BY rank), '[]') INTO sessions
      FROM (
        SELECT value,
          CASE WHEN leak ? 'sessionCount' THEN n ELSE -n END AS rank
        FROM jsonb_array_elements(leak -> 'sessions')
          WITH ORDINALITY AS e(value, n)
        ORDER BY rank LIMIT kept
      ) AS newest;
      leak := leak || jsonb_build_object(
        'sessions', sessions, 'sessionCount', session_count);

      IF leak ? 'locations' THEN
        location_count := GREATEST(
          (leak ->> 'locationCount')::numeric,
          jsonb_array_length(leak -> 'locations'));
        SELECT COALESCE(jsonb_agg(value ORDER BY rank), '[]') INTO locations
        FROM (
          SELECT value,
            CASE WHEN leak ? 'locationCount' THEN n ELSE -n END AS rank
          FROM jsonb_array_elements(leak -> 'locations')
            WITH ORDINALITY AS e(value, n)
          ORDER BY rank LIMIT kept
        ) AS newest;
        leak := leak || jsonb_build_object(
          'locations', locations, 'locationCount', location_count);
      END IF;
      new_metadata := jsonb_set(old_metadata, '{leakPatrol}', leak);

      -- Rewrite only the two lists in the description; the opening text and
      -- the human steps stay as they are.
      IF new_description IS NOT NULL THEN
        SELECT string_agg(
          CASE
            WHEN line LIKE 'Sessions (%' THEN
              'Sessions (' || session_count || ', '
              || jsonb_array_length(sessions) || ' shown): '
              || COALESCE((
                SELECT string_agg(value, ', ' ORDER BY i)
                FROM jsonb_array_elements_text(sessions)
                  WITH ORDINALITY AS e(value, i)), '')
            WHEN line LIKE 'Locations (%' AND locations IS NOT NULL THEN
              'Locations (' || location_count || ' in total, '
              || jsonb_array_length(locations)
              || ' kept as examples as file:line):'
              || COALESCE((
                SELECT string_agg(
                  E'\n- ' || (value ->> 'file') || ':' || (value ->> 'line'),
                  '' ORDER BY i)
                FROM jsonb_array_elements(locations)
                  WITH ORDINALITY AS e(value, i)), '')
            ELSE line
          END, E'\n' ORDER BY n)
        INTO new_description
        FROM unnest(string_to_array(new_description, E'\n'))
          WITH ORDINALITY AS d(line, n)
        WHERE locations IS NULL OR line !~ '^- .+:[0-9]+$';
      END IF;
      locations := NULL;
    END IF;

    IF char_length(new_description) > max_chars THEN
      new_description := left(new_description, head_chars)
        || E'\n\n[... '
        || (char_length(new_description) - head_chars - tail_chars)
        || ' characters cut from the middle: this description was over the '
        || max_chars || E' character limit ...]\n\n'
        || right(new_description, tail_chars);
    END IF;

    IF pg_temp.json_over_limit(new_metadata, max_chars) THEN
      RAISE WARNING 'limit_task_size: task % metadata is over % characters and was not fully cut (unknown shape)',
        candidate."id", max_chars;
    END IF;

    IF new_description IS DISTINCT FROM old_description
      OR new_metadata IS DISTINCT FROM old_metadata THEN
      UPDATE "Task"
      SET "description" = new_description, "metadata" = new_metadata
      WHERE "id" = candidate."id";
    END IF;
  END LOOP;
END
$migration$;

DROP FUNCTION pg_temp.json_over_limit(jsonb, int);
