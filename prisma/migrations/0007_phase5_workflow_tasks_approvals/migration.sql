-- Phase 5: Workflow, Tasks & Approval Management (Non-destructive additive migration)

-- CreateEnum
CREATE TYPE "WorkflowExecutionMode" AS ENUM ('SEQUENTIAL', 'PARALLEL');
CREATE TYPE "WorkflowApproverType" AS ENUM ('SPECIFIC_EMPLOYEE', 'ROLE', 'REPORTING_MANAGER', 'DEPARTMENT_HEAD', 'BRANCH_MANAGER', 'AUTHORIZED_ADMIN');
CREATE TYPE "WorkflowBranchScope" AS ENUM ('REQUEST_BRANCH', 'SPECIFIC_BRANCH', 'COMPANY_WIDE');
CREATE TYPE "ApprovalRequestStatus" AS ENUM ('DRAFT', 'PENDING', 'IN_PROGRESS', 'APPROVED', 'REJECTED', 'RETURNED_FOR_CORRECTION', 'CANCELLED');
CREATE TYPE "ApprovalStepStatus" AS ENUM ('WAITING', 'PENDING', 'APPROVED', 'REJECTED', 'RETURNED', 'SKIPPED', 'CANCELLED');
CREATE TYPE "ApprovalActionType" AS ENUM ('SUBMIT', 'APPROVE', 'REJECT', 'RETURN', 'RESUBMIT', 'CANCEL', 'ESCALATE');
CREATE TYPE "TaskPriority" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'URGENT');
CREATE TYPE "TaskStatus" AS ENUM ('PENDING', 'IN_PROGRESS', 'UNDER_REVIEW', 'COMPLETED', 'REOPENED', 'CANCELLED');
CREATE TYPE "ReminderTargetType" AS ENUM ('TASK_DEADLINE', 'TASK_OVERDUE', 'APPROVAL_PENDING', 'APPROVAL_DELAYED', 'RETURNED_REQUEST');
CREATE TYPE "EscalationTargetType" AS ENUM ('TASK_OVERDUE', 'APPROVAL_DELAYED');
CREATE TYPE "EscalationRecipientType" AS ENUM ('REPORTING_MANAGER', 'DEPARTMENT_HEAD', 'BRANCH_MANAGER', 'AUTHORIZED_ADMIN');
CREATE TYPE "NotificationChannel" AS ENUM ('IN_APP', 'EMAIL', 'SMS', 'EMAIL_AND_SMS');
CREATE TYPE "ScheduledJobStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'CANCELLED');
CREATE TYPE "NotificationDeliveryStatus" AS ENUM ('PENDING', 'SENT', 'FAILED', 'SKIPPED');

-- AlterTable: departments (nullable department head reference for workflow approver/escalation resolution)
ALTER TABLE "departments" ADD COLUMN "head_employee_id" UUID;

-- AlterTable: employees (nullable reporting manager reference for workflow approver/escalation resolution)
ALTER TABLE "employees" ADD COLUMN "reporting_manager_id" UUID;

-- CreateTable: workflows
CREATE TABLE "workflows" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "workflow_code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "applicable_module" TEXT NOT NULL,
    "applicable_feature" TEXT,
    "applicable_action" TEXT,
    "request_type" TEXT NOT NULL,
    "branch_id" UUID,
    "department_id" UUID,
    "current_version" INTEGER NOT NULL DEFAULT 1,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "workflows_pkey" PRIMARY KEY ("id")
);

-- CreateTable: workflow_versions
CREATE TABLE "workflow_versions" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "workflow_id" UUID NOT NULL,
    "version_number" INTEGER NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "snapshot_description" TEXT,
    "created_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workflow_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable: workflow_steps
CREATE TABLE "workflow_steps" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "workflow_version_id" UUID NOT NULL,
    "step_number" INTEGER NOT NULL,
    "execution_mode" "WorkflowExecutionMode" NOT NULL DEFAULT 'SEQUENTIAL',
    "step_name" TEXT NOT NULL,
    "approver_type" "WorkflowApproverType" NOT NULL,
    "assigned_role_id" UUID,
    "assigned_employee_id" UUID,
    "assigned_department_id" UUID,
    "branch_scope" "WorkflowBranchScope" NOT NULL DEFAULT 'REQUEST_BRANCH',
    "specific_branch_id" UUID,
    "approval_deadline_hours" INTEGER,
    "escalation_delay_hours" INTEGER,
    "escalation_target_type" "EscalationRecipientType",
    "max_escalation_attempts" INTEGER NOT NULL DEFAULT 1,
    "is_mandatory" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workflow_steps_pkey" PRIMARY KEY ("id")
);

-- CreateTable: approval_sequences
CREATE TABLE "approval_sequences" (
    "company_id" UUID NOT NULL,
    "last_value" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "approval_sequences_pkey" PRIMARY KEY ("company_id")
);

-- CreateTable: approval_requests
CREATE TABLE "approval_requests" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "request_code" TEXT NOT NULL,
    "workflow_id" UUID NOT NULL,
    "workflow_version_id" UUID NOT NULL,
    "workflow_version" INTEGER NOT NULL,
    "source_module" TEXT NOT NULL,
    "source_feature" TEXT,
    "request_type" TEXT NOT NULL,
    "source_record_id" UUID NOT NULL,
    "requested_by_user_id" UUID NOT NULL,
    "requested_by_employee_id" UUID,
    "branch_id" UUID,
    "department_id" UUID,
    "current_step_number" INTEGER,
    "description" TEXT,
    "request_payload" JSONB,
    "status" "ApprovalRequestStatus" NOT NULL DEFAULT 'PENDING',
    "submitted_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "approval_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable: approval_step_instances
CREATE TABLE "approval_step_instances" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "approval_request_id" UUID NOT NULL,
    "workflow_step_id" UUID NOT NULL,
    "step_number" INTEGER NOT NULL,
    "step_name" TEXT NOT NULL,
    "execution_mode" "WorkflowExecutionMode" NOT NULL DEFAULT 'SEQUENTIAL',
    "approver_type" "WorkflowApproverType" NOT NULL,
    "assigned_role_id" UUID,
    "assigned_employee_id" UUID,
    "branch_scope" "WorkflowBranchScope" NOT NULL DEFAULT 'REQUEST_BRANCH',
    "specific_branch_id" UUID,
    "is_mandatory" BOOLEAN NOT NULL DEFAULT true,
    "due_at" TIMESTAMP(3),
    "escalation_at" TIMESTAMP(3),
    "escalation_target_type" "EscalationRecipientType",
    "max_escalation_attempts" INTEGER NOT NULL DEFAULT 1,
    "escalation_count" INTEGER NOT NULL DEFAULT 0,
    "last_escalated_at" TIMESTAMP(3),
    "status" "ApprovalStepStatus" NOT NULL DEFAULT 'WAITING',
    "acted_by_user_id" UUID,
    "acted_at" TIMESTAMP(3),
    "remarks" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "approval_step_instances_pkey" PRIMARY KEY ("id")
);

-- CreateTable: approval_actions
CREATE TABLE "approval_actions" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "approval_request_id" UUID NOT NULL,
    "step_instance_id" UUID,
    "step_number" INTEGER,
    "action_type" "ApprovalActionType" NOT NULL,
    "actor_user_id" UUID NOT NULL,
    "actor_employee_id" UUID,
    "remarks" TEXT,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "approval_actions_pkey" PRIMARY KEY ("id")
);

-- CreateTable: task_sequences
CREATE TABLE "task_sequences" (
    "company_id" UUID NOT NULL,
    "last_value" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "task_sequences_pkey" PRIMARY KEY ("company_id")
);

-- CreateTable: tasks
CREATE TABLE "tasks" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "task_code" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "created_by_user_id" UUID NOT NULL,
    "assigned_by_employee_id" UUID,
    "branch_id" UUID,
    "department_id" UUID,
    "related_module" TEXT,
    "related_record_id" UUID,
    "priority" "TaskPriority" NOT NULL DEFAULT 'MEDIUM',
    "start_date" TIMESTAMP(3),
    "due_date" TIMESTAMP(3) NOT NULL,
    "completion_date" TIMESTAMP(3),
    "estimated_hours" DECIMAL(8,2),
    "progress_percentage" INTEGER NOT NULL DEFAULT 0,
    "status" "TaskStatus" NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable: task_assignments
CREATE TABLE "task_assignments" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "assigned_by_user_id" UUID,
    "assigned_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "unassigned_by_user_id" UUID,
    "unassigned_at" TIMESTAMP(3),
    "note" TEXT,

    CONSTRAINT "task_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable: task_comments
CREATE TABLE "task_comments" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "author_user_id" UUID NOT NULL,
    "author_employee_id" UUID,
    "comment" TEXT NOT NULL,
    "progress_percentage" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "task_comments_pkey" PRIMARY KEY ("id")
);

-- CreateTable: task_attachments
CREATE TABLE "task_attachments" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "comment_id" UUID,
    "file_name" TEXT NOT NULL,
    "original_name" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "file_size" INTEGER NOT NULL,
    "storage_key" TEXT NOT NULL,
    "storage_driver" "StorageDriver" NOT NULL DEFAULT 'LOCAL',
    "uploaded_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "task_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable: task_history
CREATE TABLE "task_history" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "previous_value" JSONB,
    "new_value" JSONB,
    "remarks" TEXT,
    "actor_user_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "task_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable: reminder_rules
CREATE TABLE "reminder_rules" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "target_type" "ReminderTargetType" NOT NULL,
    "branch_id" UUID,
    "department_id" UUID,
    "trigger_offset_minutes" INTEGER NOT NULL DEFAULT -1440,
    "reminder_interval_minutes" INTEGER NOT NULL DEFAULT 1440,
    "max_reminders" INTEGER NOT NULL DEFAULT 3,
    "channel" "NotificationChannel" NOT NULL DEFAULT 'EMAIL_AND_SMS',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "reminder_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable: escalation_rules
CREATE TABLE "escalation_rules" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "target_type" "EscalationTargetType" NOT NULL,
    "branch_id" UUID,
    "department_id" UUID,
    "delay_minutes" INTEGER NOT NULL DEFAULT 1440,
    "escalation_recipient_type" "EscalationRecipientType" NOT NULL,
    "recipient_employee_id" UUID,
    "channel" "NotificationChannel" NOT NULL DEFAULT 'EMAIL_AND_SMS',
    "max_escalation_attempts" INTEGER NOT NULL DEFAULT 2,
    "repeat_interval_minutes" INTEGER NOT NULL DEFAULT 1440,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "escalation_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable: scheduled_jobs
CREATE TABLE "scheduled_jobs" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "job_type" TEXT NOT NULL,
    "reference_module" TEXT NOT NULL,
    "reference_id" UUID NOT NULL,
    "rule_id" UUID,
    "payload" JSONB NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'Asia/Kolkata',
    "run_at" TIMESTAMP(3) NOT NULL,
    "status" "ScheduledJobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 3,
    "next_retry_at" TIMESTAMP(3),
    "last_attempt_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "last_error" TEXT,
    "locked_by" TEXT,
    "locked_at" TIMESTAMP(3),
    "idempotency_key" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "scheduled_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable: notification_logs
CREATE TABLE "notification_logs" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "recipient_user_id" UUID,
    "recipient_employee_id" UUID,
    "recipient_email" TEXT,
    "recipient_mobile" TEXT,
    "channel" "NotificationChannel" NOT NULL,
    "event_type" TEXT NOT NULL,
    "reference_module" TEXT NOT NULL,
    "reference_id" UUID NOT NULL,
    "subject" TEXT,
    "body" TEXT NOT NULL,
    "status" "NotificationDeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "provider_response" TEXT,
    "error_message" TEXT,
    "sent_at" TIMESTAMP(3),
    "is_read" BOOLEAN NOT NULL DEFAULT false,
    "read_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "workflows_company_id_workflow_code_key" ON "workflows"("company_id", "workflow_code");
CREATE INDEX "workflows_company_id_applicable_module_request_type_is_active_idx" ON "workflows"("company_id", "applicable_module", "request_type", "is_active");
CREATE INDEX "workflows_company_id_branch_id_department_id_idx" ON "workflows"("company_id", "branch_id", "department_id");

CREATE UNIQUE INDEX "workflow_versions_workflow_id_version_number_key" ON "workflow_versions"("workflow_id", "version_number");
CREATE INDEX "workflow_versions_company_id_workflow_id_idx" ON "workflow_versions"("company_id", "workflow_id");

CREATE INDEX "workflow_steps_workflow_version_id_step_number_idx" ON "workflow_steps"("workflow_version_id", "step_number");

CREATE UNIQUE INDEX "approval_requests_company_id_request_code_key" ON "approval_requests"("company_id", "request_code");
CREATE INDEX "approval_requests_company_id_status_idx" ON "approval_requests"("company_id", "status");
CREATE INDEX "approval_requests_company_id_source_module_source_record_id_idx" ON "approval_requests"("company_id", "source_module", "source_record_id");
CREATE INDEX "approval_requests_company_id_branch_id_department_id_idx" ON "approval_requests"("company_id", "branch_id", "department_id");

CREATE INDEX "approval_step_instances_approval_request_id_step_number_status_idx" ON "approval_step_instances"("approval_request_id", "step_number", "status");
CREATE INDEX "approval_step_instances_company_id_status_due_at_idx" ON "approval_step_instances"("company_id", "status", "due_at");

CREATE INDEX "approval_actions_approval_request_id_created_at_idx" ON "approval_actions"("approval_request_id", "created_at");

CREATE UNIQUE INDEX "tasks_company_id_task_code_key" ON "tasks"("company_id", "task_code");
CREATE INDEX "tasks_company_id_status_due_date_idx" ON "tasks"("company_id", "status", "due_date");
CREATE INDEX "tasks_company_id_branch_id_department_id_idx" ON "tasks"("company_id", "branch_id", "department_id");

CREATE INDEX "task_assignments_task_id_is_active_idx" ON "task_assignments"("task_id", "is_active");
CREATE INDEX "task_assignments_company_id_employee_id_is_active_idx" ON "task_assignments"("company_id", "employee_id", "is_active");

CREATE INDEX "task_comments_task_id_created_at_idx" ON "task_comments"("task_id", "created_at");
CREATE INDEX "task_attachments_task_id_created_at_idx" ON "task_attachments"("task_id", "created_at");
CREATE INDEX "task_history_task_id_created_at_idx" ON "task_history"("task_id", "created_at");

CREATE INDEX "reminder_rules_company_id_target_type_is_active_idx" ON "reminder_rules"("company_id", "target_type", "is_active");
CREATE INDEX "escalation_rules_company_id_target_type_is_active_idx" ON "escalation_rules"("company_id", "target_type", "is_active");

CREATE UNIQUE INDEX "scheduled_jobs_idempotency_key_key" ON "scheduled_jobs"("idempotency_key");
CREATE INDEX "scheduled_jobs_status_run_at_idx" ON "scheduled_jobs"("status", "run_at");
CREATE INDEX "scheduled_jobs_company_id_reference_module_reference_id_idx" ON "scheduled_jobs"("company_id", "reference_module", "reference_id");

CREATE INDEX "notification_logs_company_id_recipient_user_id_created_at_idx" ON "notification_logs"("company_id", "recipient_user_id", "created_at");
CREATE INDEX "notification_logs_company_id_reference_module_reference_id_idx" ON "notification_logs"("company_id", "reference_module", "reference_id");

-- AddForeignKey
ALTER TABLE "departments" ADD CONSTRAINT "departments_head_employee_id_fkey" FOREIGN KEY ("head_employee_id") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "employees" ADD CONSTRAINT "employees_reporting_manager_id_fkey" FOREIGN KEY ("reporting_manager_id") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "workflows" ADD CONSTRAINT "workflows_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "workflow_versions" ADD CONSTRAINT "workflow_versions_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "workflow_versions" ADD CONSTRAINT "workflow_versions_workflow_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "workflow_versions" ADD CONSTRAINT "workflow_versions_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_workflow_version_id_fkey" FOREIGN KEY ("workflow_version_id") REFERENCES "workflow_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_assigned_role_id_fkey" FOREIGN KEY ("assigned_role_id") REFERENCES "roles"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_assigned_employee_id_fkey" FOREIGN KEY ("assigned_employee_id") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_assigned_department_id_fkey" FOREIGN KEY ("assigned_department_id") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_specific_branch_id_fkey" FOREIGN KEY ("specific_branch_id") REFERENCES "branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "approval_sequences" ADD CONSTRAINT "approval_sequences_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_workflow_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_workflow_version_id_fkey" FOREIGN KEY ("workflow_version_id") REFERENCES "workflow_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_requested_by_user_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_requested_by_employee_id_fkey" FOREIGN KEY ("requested_by_employee_id") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "approval_step_instances" ADD CONSTRAINT "approval_step_instances_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "approval_step_instances" ADD CONSTRAINT "approval_step_instances_approval_request_id_fkey" FOREIGN KEY ("approval_request_id") REFERENCES "approval_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "approval_step_instances" ADD CONSTRAINT "approval_step_instances_workflow_step_id_fkey" FOREIGN KEY ("workflow_step_id") REFERENCES "workflow_steps"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "approval_step_instances" ADD CONSTRAINT "approval_step_instances_assigned_role_id_fkey" FOREIGN KEY ("assigned_role_id") REFERENCES "roles"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "approval_step_instances" ADD CONSTRAINT "approval_step_instances_assigned_employee_id_fkey" FOREIGN KEY ("assigned_employee_id") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "approval_step_instances" ADD CONSTRAINT "approval_step_instances_acted_by_user_id_fkey" FOREIGN KEY ("acted_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "approval_actions" ADD CONSTRAINT "approval_actions_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "approval_actions" ADD CONSTRAINT "approval_actions_approval_request_id_fkey" FOREIGN KEY ("approval_request_id") REFERENCES "approval_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "approval_actions" ADD CONSTRAINT "approval_actions_step_instance_id_fkey" FOREIGN KEY ("step_instance_id") REFERENCES "approval_step_instances"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "approval_actions" ADD CONSTRAINT "approval_actions_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "approval_actions" ADD CONSTRAINT "approval_actions_actor_employee_id_fkey" FOREIGN KEY ("actor_employee_id") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "task_sequences" ADD CONSTRAINT "task_sequences_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "tasks" ADD CONSTRAINT "tasks_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_assigned_by_employee_id_fkey" FOREIGN KEY ("assigned_by_employee_id") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "task_assignments" ADD CONSTRAINT "task_assignments_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "task_assignments" ADD CONSTRAINT "task_assignments_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "task_assignments" ADD CONSTRAINT "task_assignments_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "task_assignments" ADD CONSTRAINT "task_assignments_assigned_by_user_id_fkey" FOREIGN KEY ("assigned_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "task_assignments" ADD CONSTRAINT "task_assignments_unassigned_by_user_id_fkey" FOREIGN KEY ("unassigned_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "task_comments" ADD CONSTRAINT "task_comments_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "task_comments" ADD CONSTRAINT "task_comments_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "task_comments" ADD CONSTRAINT "task_comments_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "task_comments" ADD CONSTRAINT "task_comments_author_employee_id_fkey" FOREIGN KEY ("author_employee_id") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_comment_id_fkey" FOREIGN KEY ("comment_id") REFERENCES "task_comments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_uploaded_by_user_id_fkey" FOREIGN KEY ("uploaded_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "task_history" ADD CONSTRAINT "task_history_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "task_history" ADD CONSTRAINT "task_history_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "task_history" ADD CONSTRAINT "task_history_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "reminder_rules" ADD CONSTRAINT "reminder_rules_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "reminder_rules" ADD CONSTRAINT "reminder_rules_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "reminder_rules" ADD CONSTRAINT "reminder_rules_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "reminder_rules" ADD CONSTRAINT "reminder_rules_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "reminder_rules" ADD CONSTRAINT "reminder_rules_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "escalation_rules" ADD CONSTRAINT "escalation_rules_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "escalation_rules" ADD CONSTRAINT "escalation_rules_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "escalation_rules" ADD CONSTRAINT "escalation_rules_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "escalation_rules" ADD CONSTRAINT "escalation_rules_recipient_employee_id_fkey" FOREIGN KEY ("recipient_employee_id") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "escalation_rules" ADD CONSTRAINT "escalation_rules_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "escalation_rules" ADD CONSTRAINT "escalation_rules_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "scheduled_jobs" ADD CONSTRAINT "scheduled_jobs_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "notification_logs" ADD CONSTRAINT "notification_logs_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "notification_logs" ADD CONSTRAINT "notification_logs_recipient_user_id_fkey" FOREIGN KEY ("recipient_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "notification_logs" ADD CONSTRAINT "notification_logs_recipient_employee_id_fkey" FOREIGN KEY ("recipient_employee_id") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Seed Phase 5 Workflow and Tasks modules for existing companies
INSERT INTO "modules" ("id", "company_id", "code", "name", "description", "is_active", "created_at", "updated_at")
SELECT
    md5(c."id"::text || ':' || m."code")::uuid,
    c."id",
    m."code",
    m."name",
    m."description",
    true,
    NOW(),
    NOW()
FROM "companies" c
CROSS JOIN (
    VALUES
        ('WORKFLOW_CONFIGURATION', 'Workflow Configuration', 'Configure versioned multi-level approval workflows across modules, branches, and departments'),
        ('TASK_MANAGEMENT', 'Task Management', 'Assign, track, update, comment, and attach files to employee tasks'),
        ('APPROVAL_MANAGEMENT', 'Approval Management', 'Submit, review, approve, reject, return, and cancel approval requests'),
        ('REMINDERS_ESCALATION', 'Reminders and Escalation', 'Configure reminder rules, escalation policies, and scheduled notifications')
) AS m("code", "name", "description")
ON CONFLICT ("company_id", "code") DO NOTHING;
