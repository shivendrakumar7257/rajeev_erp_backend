-- CreateEnum
CREATE TYPE "StorageDriver" AS ENUM ('LOCAL', 'S3');

-- CreateEnum
CREATE TYPE "DeductionCalculationType" AS ENUM (
    'FIXED',
    'PERCENTAGE_OF_BASIC',
    'PERCENTAGE_OF_GROSS',
    'PER_UNPAID_DAY',
    'PER_LATE_INSTANCE'
);

-- CreateEnum
CREATE TYPE "PayrollStatus" AS ENUM ('DRAFT', 'PROCESSED', 'APPROVED', 'PAID');

-- CreateTable: document_categories
CREATE TABLE "document_categories" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "description" TEXT,
    "is_system" BOOLEAN NOT NULL DEFAULT false,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "document_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable: employee_documents
CREATE TABLE "employee_documents" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "category_id" UUID NOT NULL,
    "document_name" TEXT NOT NULL,
    "description" TEXT,
    "storage_key" TEXT NOT NULL,
    "storage_driver" "StorageDriver" NOT NULL DEFAULT 'LOCAL',
    "original_file_name" TEXT NOT NULL,
    "file_type" TEXT NOT NULL,
    "file_extension" TEXT NOT NULL,
    "file_size" INTEGER NOT NULL,
    "uploaded_by_id" UUID,
    "updated_by_id" UUID,
    "upload_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "employee_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable: payroll_deduction_rules
CREATE TABLE "payroll_deduction_rules" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "description" TEXT,
    "calculation_type" "DeductionCalculationType" NOT NULL,
    "value" DECIMAL(12,2) NOT NULL,
    "is_mandatory" BOOLEAN NOT NULL DEFAULT false,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payroll_deduction_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable: salary_structures
CREATE TABLE "salary_structures" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "basic_salary" DECIMAL(12,2) NOT NULL,
    "hra" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "allowances" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "allowance_breakdown" JSONB,
    "incentives" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "deductions" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "deduction_config" JSONB,
    "unpaid_leave_deduction_enabled" BOOLEAN NOT NULL DEFAULT true,
    "gross_salary" DECIMAL(12,2) NOT NULL,
    "net_salary" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "effective_from" DATE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notes" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "salary_structures_pkey" PRIMARY KEY ("id")
);

-- CreateTable: payroll_runs
CREATE TABLE "payroll_runs" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "department_id" UUID,
    "year" INTEGER NOT NULL,
    "month" INTEGER NOT NULL,
    "status" "PayrollStatus" NOT NULL DEFAULT 'PROCESSED',
    "total_employees" INTEGER NOT NULL DEFAULT 0,
    "total_gross_salary" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "total_deductions" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "total_net_salary" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "processed_by_id" UUID,
    "processed_at" TIMESTAMP(3),
    "approved_by_id" UUID,
    "approved_at" TIMESTAMP(3),
    "paid_by_id" UUID,
    "paid_at" TIMESTAMP(3),
    "notes" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payroll_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable: payroll_records
CREATE TABLE "payroll_records" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "payroll_run_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "salary_structure_id" UUID,
    "year" INTEGER NOT NULL,
    "month" INTEGER NOT NULL,
    "basic_salary" DECIMAL(12,2) NOT NULL,
    "hra" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "allowances" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "incentives" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "gross_salary" DECIMAL(12,2) NOT NULL,
    "days_in_month" INTEGER NOT NULL,
    "present_days" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "half_days" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "paid_leave_days" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "unpaid_leave_days" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "absent_days" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "late_days" INTEGER NOT NULL DEFAULT 0,
    "payable_days" DOUBLE PRECISION NOT NULL,
    "attendance_deduction" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "configured_deductions" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "other_deductions" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "total_deductions" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "earning_breakdown" JSONB,
    "deduction_breakdown" JSONB,
    "net_salary" DECIMAL(12,2) NOT NULL,
    "status" "PayrollStatus" NOT NULL DEFAULT 'PROCESSED',
    "salary_slip_key" TEXT,
    "salary_slip_driver" "StorageDriver",
    "salary_slip_generated_at" TIMESTAMP(3),
    "processed_by_id" UUID,
    "processed_at" TIMESTAMP(3),
    "approved_by_id" UUID,
    "approved_at" TIMESTAMP(3),
    "paid_by_id" UUID,
    "paid_at" TIMESTAMP(3),
    "payment_reference" TEXT,
    "remarks" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payroll_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "document_categories_company_id_code_key" ON "document_categories"("company_id", "code");
CREATE UNIQUE INDEX "document_categories_company_id_lower_code_key" ON "document_categories"("company_id", LOWER("code"));
CREATE UNIQUE INDEX "document_categories_company_id_lower_name_key" ON "document_categories"("company_id", LOWER("name"));
CREATE INDEX "document_categories_company_id_is_active_idx" ON "document_categories"("company_id", "is_active");

-- CreateIndex
CREATE INDEX "employee_documents_company_id_employee_id_idx" ON "employee_documents"("company_id", "employee_id");
CREATE INDEX "employee_documents_company_id_category_id_idx" ON "employee_documents"("company_id", "category_id");
CREATE INDEX "employee_documents_company_id_upload_date_idx" ON "employee_documents"("company_id", "upload_date");

-- CreateIndex
CREATE UNIQUE INDEX "payroll_deduction_rules_company_id_code_key" ON "payroll_deduction_rules"("company_id", "code");
CREATE UNIQUE INDEX "payroll_deduction_rules_company_id_lower_code_key" ON "payroll_deduction_rules"("company_id", LOWER("code"));
CREATE UNIQUE INDEX "payroll_deduction_rules_company_id_lower_name_key" ON "payroll_deduction_rules"("company_id", LOWER("name"));
CREATE INDEX "payroll_deduction_rules_company_id_is_active_idx" ON "payroll_deduction_rules"("company_id", "is_active");

-- CreateIndex
CREATE UNIQUE INDEX "salary_structures_employee_id_key" ON "salary_structures"("employee_id");
CREATE INDEX "salary_structures_company_id_is_active_idx" ON "salary_structures"("company_id", "is_active");

-- CreateIndex
CREATE INDEX "payroll_runs_company_id_year_month_idx" ON "payroll_runs"("company_id", "year", "month");
CREATE INDEX "payroll_runs_company_id_status_idx" ON "payroll_runs"("company_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "payroll_records_employee_id_year_month_key" ON "payroll_records"("employee_id", "year", "month");
CREATE INDEX "payroll_records_company_id_year_month_idx" ON "payroll_records"("company_id", "year", "month");
CREATE INDEX "payroll_records_company_id_department_id_year_month_idx" ON "payroll_records"("company_id", "department_id", "year", "month");
CREATE INDEX "payroll_records_company_id_status_idx" ON "payroll_records"("company_id", "status");

-- AddForeignKey
ALTER TABLE "document_categories" ADD CONSTRAINT "document_categories_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "document_categories" ADD CONSTRAINT "document_categories_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "document_categories" ADD CONSTRAINT "document_categories_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employee_documents" ADD CONSTRAINT "employee_documents_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "employee_documents" ADD CONSTRAINT "employee_documents_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "employee_documents" ADD CONSTRAINT "employee_documents_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "document_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "employee_documents" ADD CONSTRAINT "employee_documents_uploaded_by_id_fkey" FOREIGN KEY ("uploaded_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "employee_documents" ADD CONSTRAINT "employee_documents_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payroll_deduction_rules" ADD CONSTRAINT "payroll_deduction_rules_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payroll_deduction_rules" ADD CONSTRAINT "payroll_deduction_rules_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "payroll_deduction_rules" ADD CONSTRAINT "payroll_deduction_rules_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "salary_structures" ADD CONSTRAINT "salary_structures_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "salary_structures" ADD CONSTRAINT "salary_structures_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "salary_structures" ADD CONSTRAINT "salary_structures_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "salary_structures" ADD CONSTRAINT "salary_structures_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payroll_runs" ADD CONSTRAINT "payroll_runs_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payroll_runs" ADD CONSTRAINT "payroll_runs_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "payroll_runs" ADD CONSTRAINT "payroll_runs_processed_by_id_fkey" FOREIGN KEY ("processed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "payroll_runs" ADD CONSTRAINT "payroll_runs_approved_by_id_fkey" FOREIGN KEY ("approved_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "payroll_runs" ADD CONSTRAINT "payroll_runs_paid_by_id_fkey" FOREIGN KEY ("paid_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payroll_records" ADD CONSTRAINT "payroll_records_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payroll_records" ADD CONSTRAINT "payroll_records_payroll_run_id_fkey" FOREIGN KEY ("payroll_run_id") REFERENCES "payroll_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "payroll_records" ADD CONSTRAINT "payroll_records_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "payroll_records" ADD CONSTRAINT "payroll_records_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payroll_records" ADD CONSTRAINT "payroll_records_salary_structure_id_fkey" FOREIGN KEY ("salary_structure_id") REFERENCES "salary_structures"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "payroll_records" ADD CONSTRAINT "payroll_records_processed_by_id_fkey" FOREIGN KEY ("processed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "payroll_records" ADD CONSTRAINT "payroll_records_approved_by_id_fkey" FOREIGN KEY ("approved_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "payroll_records" ADD CONSTRAINT "payroll_records_paid_by_id_fkey" FOREIGN KEY ("paid_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Seed HR_DOCUMENTS and HR_PAYROLL RBAC modules for any existing companies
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
        ('HR_DOCUMENTS', 'Employee Documents Management', 'Upload, view, download, update, replace, and manage employee documents and categories'),
        ('HR_PAYROLL', 'Payroll Management', 'Salary structures, configurable deduction rules, monthly payroll processing, approvals, and salary slips')
) AS m("code", "name", "description")
ON CONFLICT ("company_id", "code") DO NOTHING;

-- Seed default employee document categories for any existing companies
INSERT INTO "document_categories" ("id", "company_id", "name", "code", "description", "is_system", "is_active", "created_at", "updated_at")
SELECT
    md5(c."id"::text || ':DOC_CAT:' || dc."code")::uuid,
    c."id",
    dc."name",
    dc."code",
    dc."description",
    true,
    true,
    NOW(),
    NOW()
FROM "companies" c
CROSS JOIN (
    VALUES
        ('Aadhaar Card', 'AADHAAR_CARD', 'Government-issued Aadhaar identity document'),
        ('PAN Card', 'PAN_CARD', 'Permanent Account Number tax identity card'),
        ('Passport', 'PASSPORT', 'Passport identity and travel document'),
        ('Educational Certificates', 'EDUCATIONAL_CERTIFICATES', 'Degrees, diplomas, and academic certificates'),
        ('Experience Letters', 'EXPERIENCE_LETTERS', 'Prior employment experience and relieving letters'),
        ('Joining Letter', 'JOINING_LETTER', 'Signed joining confirmation letter'),
        ('Appointment Letter', 'APPOINTMENT_LETTER', 'Official appointment letter'),
        ('Resume', 'RESUME', 'Curriculum vitae / resume'),
        ('Offer Letter', 'OFFER_LETTER', 'Employment offer letter'),
        ('Other Documents', 'OTHER_DOCUMENTS', 'Miscellaneous approved employee documents')
) AS dc("name", "code", "description")
ON CONFLICT ("company_id", "code") DO NOTHING;
