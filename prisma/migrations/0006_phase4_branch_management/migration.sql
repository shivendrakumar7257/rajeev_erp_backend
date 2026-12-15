-- CreateEnum
CREATE TYPE "BranchScheduleType" AS ENUM ('REGULAR', 'SPECIAL', 'TEMPORARY_CLOSURE');

-- CreateEnum
CREATE TYPE "BranchAssignmentStatus" AS ENUM ('ACTIVE', 'TRANSFERRED', 'ENDED');

-- AlterTable: employees (designation_id)
ALTER TABLE "employees"
ADD COLUMN "designation_id" UUID;

-- AlterTable: role_permissions (feature_id)
ALTER TABLE "role_permissions"
ADD COLUMN "feature_id" UUID;

-- AlterTable: attendance_records (branch_id)
ALTER TABLE "attendance_records"
ADD COLUMN "branch_id" UUID;

-- AlterTable: leave_requests (branch_id)
ALTER TABLE "leave_requests"
ADD COLUMN "branch_id" UUID;

-- AlterTable: payroll_runs (branch_id)
ALTER TABLE "payroll_runs"
ADD COLUMN "branch_id" UUID;

-- AlterTable: payroll_records (branch_id)
ALTER TABLE "payroll_records"
ADD COLUMN "branch_id" UUID;

-- CreateTable: module_features
CREATE TABLE "module_features" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "module_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "module_features_pkey" PRIMARY KEY ("id")
);

-- CreateTable: branch_sequences
CREATE TABLE "branch_sequences" (
    "company_id" UUID NOT NULL,
    "last_value" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "branch_sequences_pkey" PRIMARY KEY ("company_id")
);

-- CreateTable: branches
CREATE TABLE "branches" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "branch_code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "branch_type" TEXT NOT NULL,
    "logo_key" TEXT,
    "logo_driver" "StorageDriver",
    "address_line_1" TEXT NOT NULL,
    "address_line_2" TEXT,
    "city" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "pin_code" TEXT NOT NULL,
    "country" TEXT NOT NULL DEFAULT 'India',
    "contact_number" TEXT NOT NULL,
    "alternate_contact_number" TEXT,
    "email" TEXT NOT NULL,
    "central_helpline_number" TEXT,
    "gst_number" TEXT,
    "clinic_registration_number" TEXT,
    "clinic_licence_number" TEXT,
    "opening_date" DATE,
    "branch_manager_employee_id" UUID,
    "latitude" DECIMAL(10,7),
    "longitude" DECIMAL(10,7),
    "timezone" TEXT NOT NULL DEFAULT 'Asia/Kolkata',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "branches_pkey" PRIMARY KEY ("id")
);

-- CreateTable: branch_operating_hours
CREATE TABLE "branch_operating_hours" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "schedule_type" "BranchScheduleType" NOT NULL DEFAULT 'REGULAR',
    "day_of_week" INTEGER,
    "specific_date" DATE,
    "end_date" DATE,
    "period_number" INTEGER NOT NULL DEFAULT 1,
    "is_closed" BOOLEAN NOT NULL DEFAULT false,
    "open_time" TEXT,
    "close_time" TEXT,
    "break_start_time" TEXT,
    "break_end_time" TEXT,
    "timezone" TEXT NOT NULL DEFAULT 'Asia/Kolkata',
    "notes" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "branch_operating_hours_pkey" PRIMARY KEY ("id")
);

-- CreateTable: branch_holidays
CREATE TABLE "branch_holidays" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "branch_id" UUID,
    "name" TEXT NOT NULL,
    "holiday_date" DATE NOT NULL,
    "holiday_type" TEXT NOT NULL DEFAULT 'PUBLIC',
    "is_optional" BOOLEAN NOT NULL DEFAULT false,
    "description" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "branch_holidays_pkey" PRIMARY KEY ("id")
);

-- CreateTable: branch_manager_assignments
CREATE TABLE "branch_manager_assignments" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "assigned_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" TIMESTAMP(3),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "reason" TEXT,
    "assigned_by_id" UUID,
    "ended_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "branch_manager_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable: employee_branch_assignments
CREATE TABLE "employee_branch_assignments" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "is_primary" BOOLEAN NOT NULL DEFAULT false,
    "assignment_start_date" DATE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "assignment_end_date" DATE,
    "status" "BranchAssignmentStatus" NOT NULL DEFAULT 'ACTIVE',
    "assigned_by_id" UUID,
    "ended_by_id" UUID,
    "transfer_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "employee_branch_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable: branch_departments
CREATE TABLE "branch_departments" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "assigned_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "branch_departments_pkey" PRIMARY KEY ("id")
);

-- CreateTable: branch_role_assignments
CREATE TABLE "branch_role_assignments" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "role_id" UUID NOT NULL,
    "assigned_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "branch_role_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable: branch_permission_grants
CREATE TABLE "branch_permission_grants" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "module_id" UUID NOT NULL,
    "feature_id" UUID,
    "can_read" BOOLEAN NOT NULL DEFAULT false,
    "can_write" BOOLEAN NOT NULL DEFAULT false,
    "can_edit" BOOLEAN NOT NULL DEFAULT false,
    "can_delete" BOOLEAN NOT NULL DEFAULT false,
    "can_approve" BOOLEAN NOT NULL DEFAULT false,
    "can_export" BOOLEAN NOT NULL DEFAULT false,
    "assigned_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "branch_permission_grants_pkey" PRIMARY KEY ("id")
);

-- CreateTable: branch_documents
CREATE TABLE "branch_documents" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "document_name" TEXT NOT NULL,
    "document_category" TEXT NOT NULL,
    "document_number" TEXT,
    "issue_date" DATE,
    "expiry_date" DATE,
    "storage_key" TEXT NOT NULL,
    "storage_driver" "StorageDriver" NOT NULL DEFAULT 'LOCAL',
    "original_file_name" TEXT NOT NULL,
    "file_type" TEXT NOT NULL,
    "file_extension" TEXT NOT NULL,
    "file_size" INTEGER NOT NULL,
    "notes" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "uploaded_by_id" UUID,
    "updated_by_id" UUID,
    "uploaded_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "branch_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable: designations
CREATE TABLE "designations" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT,
    "description" TEXT,
    "department_id" UUID,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "designations_pkey" PRIMARY KEY ("id")
);

-- CreateTable: consultation_fees
CREATE TABLE "consultation_fees" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "branch_id" UUID,
    "fee_name" TEXT NOT NULL,
    "consultation_type" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "effective_from" DATE NOT NULL,
    "effective_to" DATE,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "notes" TEXT,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "consultation_fees_pkey" PRIMARY KEY ("id")
);

-- CreateTable: consultation_fee_history
CREATE TABLE "consultation_fee_history" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "consultation_fee_id" UUID NOT NULL,
    "previous_amount" DECIMAL(12,2),
    "new_amount" DECIMAL(12,2) NOT NULL,
    "previous_effective_from" DATE,
    "new_effective_from" DATE NOT NULL,
    "previous_effective_to" DATE,
    "new_effective_to" DATE,
    "change_reason" TEXT,
    "changed_by_id" UUID,
    "changed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consultation_fee_history_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "employees_company_id_designation_id_idx" ON "employees"("company_id", "designation_id");
CREATE INDEX "role_permissions_feature_id_idx" ON "role_permissions"("feature_id");
CREATE INDEX "attendance_records_company_id_branch_id_attendance_date_idx" ON "attendance_records"("company_id", "branch_id", "attendance_date");
CREATE INDEX "leave_requests_company_id_branch_id_status_idx" ON "leave_requests"("company_id", "branch_id", "status");
CREATE INDEX "payroll_runs_company_id_branch_id_year_month_idx" ON "payroll_runs"("company_id", "branch_id", "year", "month");
CREATE INDEX "payroll_records_company_id_branch_id_year_month_idx" ON "payroll_records"("company_id", "branch_id", "year", "month");

CREATE UNIQUE INDEX "module_features_module_id_code_key" ON "module_features"("module_id", "code");
CREATE INDEX "module_features_company_id_module_id_is_active_idx" ON "module_features"("company_id", "module_id", "is_active");

CREATE UNIQUE INDEX "branches_company_id_branch_code_key" ON "branches"("company_id", "branch_code");
CREATE UNIQUE INDEX "branches_company_id_lower_name_key" ON "branches"("company_id", LOWER("name"));
CREATE INDEX "branches_company_id_is_active_idx" ON "branches"("company_id", "is_active");
CREATE INDEX "branches_company_id_city_state_idx" ON "branches"("company_id", "city", "state");
CREATE INDEX "branches_company_id_branch_type_idx" ON "branches"("company_id", "branch_type");

CREATE INDEX "branch_operating_hours_branch_id_schedule_type_is_active_idx" ON "branch_operating_hours"("branch_id", "schedule_type", "is_active");
CREATE INDEX "branch_operating_hours_branch_id_day_of_week_idx" ON "branch_operating_hours"("branch_id", "day_of_week");
CREATE INDEX "branch_operating_hours_branch_id_specific_date_idx" ON "branch_operating_hours"("branch_id", "specific_date");

CREATE INDEX "branch_holidays_company_id_holiday_date_idx" ON "branch_holidays"("company_id", "holiday_date");
CREATE INDEX "branch_holidays_branch_id_holiday_date_idx" ON "branch_holidays"("branch_id", "holiday_date");

CREATE INDEX "branch_manager_assignments_branch_id_is_active_idx" ON "branch_manager_assignments"("branch_id", "is_active");
CREATE INDEX "branch_manager_assignments_employee_id_is_active_idx" ON "branch_manager_assignments"("employee_id", "is_active");

CREATE INDEX "employee_branch_assignments_company_id_employee_id_status_idx" ON "employee_branch_assignments"("company_id", "employee_id", "status");
CREATE INDEX "employee_branch_assignments_company_id_branch_id_status_idx" ON "employee_branch_assignments"("company_id", "branch_id", "status");
CREATE UNIQUE INDEX "employee_branch_assignments_single_active_branch_idx" ON "employee_branch_assignments"("employee_id", "branch_id") WHERE "status" = 'ACTIVE';
CREATE UNIQUE INDEX "employee_branch_assignments_single_active_primary_idx" ON "employee_branch_assignments"("employee_id") WHERE "status" = 'ACTIVE' AND "is_primary" = true;

CREATE UNIQUE INDEX "branch_departments_branch_id_department_id_key" ON "branch_departments"("branch_id", "department_id");
CREATE INDEX "branch_departments_company_id_branch_id_is_active_idx" ON "branch_departments"("company_id", "branch_id", "is_active");
CREATE INDEX "branch_departments_company_id_department_id_is_active_idx" ON "branch_departments"("company_id", "department_id", "is_active");

CREATE UNIQUE INDEX "branch_role_assignments_user_id_branch_id_department_id_role_id_key" ON "branch_role_assignments"("user_id", "branch_id", "department_id", "role_id");
CREATE INDEX "branch_role_assignments_company_id_user_id_branch_id_idx" ON "branch_role_assignments"("company_id", "user_id", "branch_id");

CREATE INDEX "branch_permission_grants_company_id_user_id_branch_id_department_id_idx" ON "branch_permission_grants"("company_id", "user_id", "branch_id", "department_id");
CREATE INDEX "branch_permission_grants_user_branch_dept_mod_feat_idx" ON "branch_permission_grants"("user_id", "branch_id", "department_id", "module_id", "feature_id");
CREATE UNIQUE INDEX "branch_permission_grants_module_level_key" ON "branch_permission_grants"("user_id", "branch_id", "department_id", "module_id") WHERE "feature_id" IS NULL;
CREATE UNIQUE INDEX "branch_permission_grants_feature_level_key" ON "branch_permission_grants"("user_id", "branch_id", "department_id", "module_id", "feature_id") WHERE "feature_id" IS NOT NULL;

CREATE INDEX "branch_documents_company_id_branch_id_is_active_idx" ON "branch_documents"("company_id", "branch_id", "is_active");
CREATE INDEX "branch_documents_company_id_document_category_idx" ON "branch_documents"("company_id", "document_category");
CREATE INDEX "branch_documents_company_id_expiry_date_idx" ON "branch_documents"("company_id", "expiry_date");

CREATE INDEX "designations_company_id_is_active_idx" ON "designations"("company_id", "is_active");
CREATE INDEX "designations_company_id_department_id_idx" ON "designations"("company_id", "department_id");
CREATE UNIQUE INDEX "designations_company_id_lower_name_key" ON "designations"("company_id", LOWER("name"));
CREATE UNIQUE INDEX "designations_company_id_lower_code_key" ON "designations"("company_id", LOWER("code")) WHERE "code" IS NOT NULL;

CREATE INDEX "consultation_fees_company_id_branch_id_is_active_idx" ON "consultation_fees"("company_id", "branch_id", "is_active");
CREATE INDEX "consultation_fees_company_id_consultation_type_idx" ON "consultation_fees"("company_id", "consultation_type");
CREATE INDEX "consultation_fee_history_consultation_fee_id_changed_at_idx" ON "consultation_fee_history"("consultation_fee_id", "changed_at");

-- AddForeignKey
ALTER TABLE "employees" ADD CONSTRAINT "employees_designation_id_fkey" FOREIGN KEY ("designation_id") REFERENCES "designations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_feature_id_fkey" FOREIGN KEY ("feature_id") REFERENCES "module_features"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "payroll_runs" ADD CONSTRAINT "payroll_runs_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "payroll_records" ADD CONSTRAINT "payroll_records_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "module_features" ADD CONSTRAINT "module_features_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "module_features" ADD CONSTRAINT "module_features_module_id_fkey" FOREIGN KEY ("module_id") REFERENCES "modules"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "branch_sequences" ADD CONSTRAINT "branch_sequences_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "branches" ADD CONSTRAINT "branches_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "branches" ADD CONSTRAINT "branches_branch_manager_employee_id_fkey" FOREIGN KEY ("branch_manager_employee_id") REFERENCES "employees"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "branches" ADD CONSTRAINT "branches_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "branches" ADD CONSTRAINT "branches_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "branch_operating_hours" ADD CONSTRAINT "branch_operating_hours_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "branch_operating_hours" ADD CONSTRAINT "branch_operating_hours_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "branch_operating_hours" ADD CONSTRAINT "branch_operating_hours_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "branch_operating_hours" ADD CONSTRAINT "branch_operating_hours_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "branch_holidays" ADD CONSTRAINT "branch_holidays_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "branch_holidays" ADD CONSTRAINT "branch_holidays_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "branch_holidays" ADD CONSTRAINT "branch_holidays_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "branch_holidays" ADD CONSTRAINT "branch_holidays_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "branch_manager_assignments" ADD CONSTRAINT "branch_manager_assignments_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "branch_manager_assignments" ADD CONSTRAINT "branch_manager_assignments_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "branch_manager_assignments" ADD CONSTRAINT "branch_manager_assignments_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "branch_manager_assignments" ADD CONSTRAINT "branch_manager_assignments_assigned_by_id_fkey" FOREIGN KEY ("assigned_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "branch_manager_assignments" ADD CONSTRAINT "branch_manager_assignments_ended_by_id_fkey" FOREIGN KEY ("ended_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "employee_branch_assignments" ADD CONSTRAINT "employee_branch_assignments_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "employee_branch_assignments" ADD CONSTRAINT "employee_branch_assignments_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "employee_branch_assignments" ADD CONSTRAINT "employee_branch_assignments_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "employee_branch_assignments" ADD CONSTRAINT "employee_branch_assignments_assigned_by_id_fkey" FOREIGN KEY ("assigned_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "employee_branch_assignments" ADD CONSTRAINT "employee_branch_assignments_ended_by_id_fkey" FOREIGN KEY ("ended_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "branch_departments" ADD CONSTRAINT "branch_departments_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "branch_departments" ADD CONSTRAINT "branch_departments_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "branch_departments" ADD CONSTRAINT "branch_departments_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "branch_departments" ADD CONSTRAINT "branch_departments_assigned_by_id_fkey" FOREIGN KEY ("assigned_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "branch_role_assignments" ADD CONSTRAINT "branch_role_assignments_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "branch_role_assignments" ADD CONSTRAINT "branch_role_assignments_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "branch_role_assignments" ADD CONSTRAINT "branch_role_assignments_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "branch_role_assignments" ADD CONSTRAINT "branch_role_assignments_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "branch_role_assignments" ADD CONSTRAINT "branch_role_assignments_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "branch_role_assignments" ADD CONSTRAINT "branch_role_assignments_assigned_by_id_fkey" FOREIGN KEY ("assigned_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "branch_permission_grants" ADD CONSTRAINT "branch_permission_grants_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "branch_permission_grants" ADD CONSTRAINT "branch_permission_grants_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "branch_permission_grants" ADD CONSTRAINT "branch_permission_grants_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "branch_permission_grants" ADD CONSTRAINT "branch_permission_grants_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "branch_permission_grants" ADD CONSTRAINT "branch_permission_grants_module_id_fkey" FOREIGN KEY ("module_id") REFERENCES "modules"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "branch_permission_grants" ADD CONSTRAINT "branch_permission_grants_feature_id_fkey" FOREIGN KEY ("feature_id") REFERENCES "module_features"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "branch_permission_grants" ADD CONSTRAINT "branch_permission_grants_assigned_by_id_fkey" FOREIGN KEY ("assigned_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "branch_documents" ADD CONSTRAINT "branch_documents_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "branch_documents" ADD CONSTRAINT "branch_documents_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "branch_documents" ADD CONSTRAINT "branch_documents_uploaded_by_id_fkey" FOREIGN KEY ("uploaded_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "branch_documents" ADD CONSTRAINT "branch_documents_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "designations" ADD CONSTRAINT "designations_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "designations" ADD CONSTRAINT "designations_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "designations" ADD CONSTRAINT "designations_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "designations" ADD CONSTRAINT "designations_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "consultation_fees" ADD CONSTRAINT "consultation_fees_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "consultation_fees" ADD CONSTRAINT "consultation_fees_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "consultation_fees" ADD CONSTRAINT "consultation_fees_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "consultation_fees" ADD CONSTRAINT "consultation_fees_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "consultation_fee_history" ADD CONSTRAINT "consultation_fee_history_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "consultation_fee_history" ADD CONSTRAINT "consultation_fee_history_consultation_fee_id_fkey" FOREIGN KEY ("consultation_fee_id") REFERENCES "consultation_fees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "consultation_fee_history" ADD CONSTRAINT "consultation_fee_history_changed_by_id_fkey" FOREIGN KEY ("changed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Seed Phase 4 Administration modules for existing companies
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
        ('BRANCH_MANAGEMENT', 'Branch Management', 'Manage clinic branches, operating hours, holidays, managers, branch employees, and departments'),
        ('BRANCH_DOCUMENTS', 'Branch Documents', 'Manage branch licences, clinic registrations, rental agreements, and expiry tracking'),
        ('BRANCH_PERMISSIONS', 'Branch Permissions', 'Configure branch-wise department, role, and feature permissions'),
        ('DESIGNATION_MANAGEMENT', 'Designation Management', 'Manage dynamic employee designations and posts'),
        ('CONSULTATION_FEE_MASTER', 'Consultation Fee Master', 'Configure consultation fees and fee history across branches or company-wide')
) AS m("code", "name", "description")
ON CONFLICT ("company_id", "code") DO NOTHING;
