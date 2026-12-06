-- AlterTable: last run's outcome of exited and dead containers (agent 0.1.2+).
ALTER TABLE "containers" ADD COLUMN     "exit_code" INTEGER,
ADD COLUMN     "finished_at" TIMESTAMPTZ(3),
ADD COLUMN     "oom_killed" BOOLEAN NOT NULL DEFAULT false;
