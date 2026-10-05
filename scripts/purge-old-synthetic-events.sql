-- SW-T3 local retention cleanup only.
-- This script is for the disposable development database and exact synthetic
-- fixture UUIDs. It is not a production retention scheduler.
-- access_events uses server receipt time so device clocks cannot extend retention.

BEGIN;

DELETE FROM access_events
WHERE received_at_server < now() - INTERVAL '30 days'
  AND (
      user_id IN (
          '00000000-0000-4000-8000-000000000001',
          '00000000-0000-4000-8000-000000000002'
      )
      OR device_id IN (
          '00000000-0000-4000-8000-000000000201',
          '00000000-0000-4000-8000-000000000202'
      )
  );

-- Treat administrative audit rows as event-level test logs for this prototype.
DELETE FROM admin_audit_events
WHERE occurred_at < now() - INTERVAL '30 days'
  AND actor_user_id IN (
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002'
  );

COMMIT;