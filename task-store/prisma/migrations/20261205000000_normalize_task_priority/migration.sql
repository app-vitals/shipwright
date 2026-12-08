-- Normalize Task.priority to the canonical low|medium|high set. Data-only: the
-- column stays TEXT (no DB enum). Known live values: NULL, '3', critical, high,
-- low, medium, normal, urgent. Idempotent: re-running changes nothing.
--
-- Open test-* tasks (id LIKE 'test-%', status not merged/done/deployed/
-- released/cancelled) are forced to medium regardless of their old value, so
-- the first statement handles them and the second skips them.
UPDATE "Task"
SET "priority" = 'medium'
WHERE "id" LIKE 'test-%'
  AND "status" NOT IN ('merged', 'done', 'deployed', 'released', 'cancelled');

UPDATE "Task"
SET "priority" = CASE
  WHEN lower(btrim("priority")) IN ('urgent', 'high', 'critical') THEN 'high'
  WHEN lower(btrim("priority")) = 'low' THEN 'low'
  ELSE 'medium'
END
WHERE NOT ("id" LIKE 'test-%'
  AND "status" NOT IN ('merged', 'done', 'deployed', 'released', 'cancelled'))
  AND "priority" IS DISTINCT FROM CASE
    WHEN lower(btrim("priority")) IN ('urgent', 'high', 'critical') THEN 'high'
    WHEN lower(btrim("priority")) = 'low' THEN 'low'
    ELSE 'medium'
  END;
