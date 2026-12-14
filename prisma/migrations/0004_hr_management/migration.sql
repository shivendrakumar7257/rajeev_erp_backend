-- CreateEnum
CREATE TYPE "AttendanceStatus" AS ENUM ('PRESENT', 'ABSENT', 'HALF_DAY', 'ON_LEAVE');

-- CreateEnum
CREATE TYPE "LeaveRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

-- AlterTable: employees (joining_date)
ALTER TABLE "employees"
ADD COLUMN "joining_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

UPDATE "employees"
SET "joining_date" = "created_at";

-- AlterTable: role_permissions & user_department_permissions (Approve & Export granular permissions)
ALTER TABLE "role_permissions"
ADD COLUMN "can_approve" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "can_export" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "user_department_permissions"
ADD COLUMN "can_approve" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "can_export" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable: hr_settings
CREATE TABLE "hr_settings" (
    "company_id" UUID NOT NULL,
    "work_start_time" TEXT NOT NULL DEFAULT '09:30',
    "work_end_time" TEXT NOT NULL DEFAULT '18:00',
    "late_grace_minutes" INTEGER NOT NULL DEFAULT 15,
    "standard_work_minutes" INTEGER NOT NULL DEFAULT 480,
    "half_day_minutes" INTEGER NOT NULL DEFAULT 240,
    "timezone_offset_minutes" INTEGER NOT NULL DEFAULT 330,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "hr_settings_pkey" PRIMARY KEY ("company_id")
);

-- CreateTable: attendance_records
CREATE TABLE "attendance_records" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "attendance_date" DATE NOT NULL,
    "check_in_at" TIMESTAMP(3),
    "check_out_at" TIMESTAMP(3),
    "status" "AttendanceStatus" NOT NULL DEFAULT 'PRESENT',
    "is_late" BOOLEAN NOT NULL DEFAULT false,
    "late_minutes" INTEGER NOT NULL DEFAULT 0,
    "working_minutes" INTEGER NOT NULL DEFAULT 0,
    "notes" TEXT,
    "is_corrected" BOOLEAN NOT NULL DEFAULT false,
    "correction_reason" TEXT,
    "corrected_by_id" UUID,
    "corrected_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "attendance_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable: leave_types
CREATE TABLE "leave_types" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "description" TEXT,
    "annual_allowance" INTEGER NOT NULL DEFAULT 12,
    "is_paid" BOOLEAN NOT NULL DEFAULT true,
    "requires_balance" BOOLEAN NOT NULL DEFAULT true,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "leave_types_pkey" PRIMARY KEY ("id")
);

-- CreateTable: leave_balances
CREATE TABLE "leave_balances" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "leave_type_id" UUID NOT NULL,
    "year" INTEGER NOT NULL,
    "allocated_days" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "used_days" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "pending_days" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "leave_balances_pkey" PRIMARY KEY ("id")
);

-- CreateTable: leave_requests
CREATE TABLE "leave_requests" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "leave_type_id" UUID NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE NOT NULL,
    "total_days" DOUBLE PRECISION NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "LeaveRequestStatus" NOT NULL DEFAULT 'PENDING',
    "reviewed_by_id" UUID,
    "reviewed_at" TIMESTAMP(3),
    "review_comment" TEXT,
    "created_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "leave_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "attendance_records_employee_id_attendance_date_key" ON "attendance_records"("employee_id", "attendance_date");
CREATE INDEX "attendance_records_company_id_attendance_date_idx" ON "attendance_records"("company_id", "attendance_date");
CREATE INDEX "attendance_records_company_id_department_id_attendance_date_idx" ON "attendance_records"("company_id", "department_id", "attendance_date");
CREATE INDEX "attendance_records_employee_id_check_out_at_idx" ON "attendance_records"("employee_id", "check_out_at");

-- CreateIndex
CREATE UNIQUE INDEX "leave_types_company_id_code_key" ON "leave_types"("company_id", "code");
CREATE UNIQUE INDEX "leave_types_company_id_lower_code_key" ON "leave_types"("company_id", LOWER("code"));
CREATE UNIQUE INDEX "leave_types_company_id_lower_name_key" ON "leave_types"("company_id", LOWER("name"));
CREATE INDEX "leave_types_company_id_is_active_idx" ON "leave_types"("company_id", "is_active");

-- CreateIndex
CREATE UNIQUE INDEX "leave_balances_employee_id_leave_type_id_year_key" ON "leave_balances"("employee_id", "leave_type_id", "year");
CREATE INDEX "leave_balances_company_id_year_idx" ON "leave_balances"("company_id", "year");

-- CreateIndex
CREATE INDEX "leave_requests_company_id_status_idx" ON "leave_requests"("company_id", "status");
CREATE INDEX "leave_requests_company_id_employee_id_start_date_end_date_idx" ON "leave_requests"("company_id", "employee_id", "start_date", "end_date");
CREATE INDEX "leave_requests_company_id_department_id_status_idx" ON "leave_requests"("company_id", "department_id", "status");

-- AddForeignKey
ALTER TABLE "hr_settings" ADD CONSTRAINT "hr_settings_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "attendance_records" ADD CONSTRAINT "attendance_records_corrected_by_id_fkey" FOREIGN KEY ("corrected_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "leave_types" ADD CONSTRAINT "leave_types_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "leave_types" ADD CONSTRAINT "leave_types_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "leave_types" ADD CONSTRAINT "leave_types_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "leave_balances" ADD CONSTRAINT "leave_balances_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "leave_balances" ADD CONSTRAINT "leave_balances_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "leave_balances" ADD CONSTRAINT "leave_balances_leave_type_id_fkey" FOREIGN KEY ("leave_type_id") REFERENCES "leave_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_leave_type_id_fkey" FOREIGN KEY ("leave_type_id") REFERENCES "leave_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_reviewed_by_id_fkey" FOREIGN KEY ("reviewed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Seed default HR modules and leave types for any existing companies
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
        ('HR_DASHBOARD', 'HR Dashboard', 'HR overview, live attendance counts, recent activities, and pending approvals'),
        ('EMPLOYEES', 'Employee Management', 'Employee directory, onboarding, profiles, status, and digital ID cards'),
        ('HR_ATTENDANCE', 'Attendance Management', 'Daily check-in/check-out, attendance history, corrections, and reports'),
        ('HR_LEAVE', 'Leave Management', 'Leave types, leave requests, balances, approvals, and leave reports')
) AS m("code", "name", "description")
ON CONFLICT ("company_id", "code") DO NOTHING;

INSERT INTO "hr_settings" ("company_id", "created_at", "updated_at")
SELECT c."id", NOW(), NOW()
FROM "companies" c
ON CONFLICT ("company_id") DO NOTHING;

INSERT INTO "leave_types" ("id", "company_id", "name", "code", "description", "annual_allowance", "is_paid", "requires_balance", "is_active", "created_at", "updated_at")
SELECT
    md5(c."id"::text || ':LEAVE_TYPE:' || lt."code")::uuid,
    c."id",
    lt."name",
    lt."code",
    lt."description",
    lt."annual_allowance",
    lt."is_paid",
    lt."requires_balance",
    true,
    NOW(),
    NOW()
FROM "companies" c
CROSS JOIN (
    VALUES
        ('Casual Leave', 'CL', 'Short-term personal leave', 12, true, true),
        ('Sick Leave', 'SL', 'Medical and health recovery leave', 10, true, true),
        ('Earned Leave', 'EL', 'Planned annual privilege leave', 15, true, true),
        ('Leave Without Pay', 'LWP', 'Unpaid leave when paid balance is exhausted', 365, false, false)
) AS lt("name", "code", "description", "annual_allowance", "is_paid", "requires_balance")
ON CONFLICT ("company_id", "code") DO NOTHING;
