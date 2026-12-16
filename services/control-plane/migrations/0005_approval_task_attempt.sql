-- Retry counts restart at each approval stage. NULL means the clock moved the
-- request to its next role before the matching callback arrived (D-041).
ALTER TABLE approvals ADD COLUMN task_attempt integer DEFAULT 0 CHECK (task_attempt >= 0);
