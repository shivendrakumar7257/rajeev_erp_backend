-- CreateEnum
CREATE TYPE "AdminAccessMode" AS ENUM ('FULL', 'SCOPED');

-- AlterTable
ALTER TABLE "users"
ADD COLUMN "admin_access_mode" "AdminAccessMode" NOT NULL DEFAULT 'FULL';

-- CreateTable
CREATE TABLE "modules" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "modules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "roles" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "department_id" UUID,
    "name" TEXT NOT NULL,
    "code" TEXT,
    "description" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "roles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "role_permissions" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "role_id" UUID NOT NULL,
    "department_id" UUID,
    "module_id" UUID NOT NULL,
    "can_read" BOOLEAN NOT NULL DEFAULT false,
    "can_write" BOOLEAN NOT NULL DEFAULT false,
    "can_edit" BOOLEAN NOT NULL DEFAULT false,
    "can_delete" BOOLEAN NOT NULL DEFAULT false,
    "created_by_id" UUID,
    "updated_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "role_permissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "employee_departments" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "is_primary" BOOLEAN NOT NULL DEFAULT false,
    "assigned_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "employee_departments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_department_roles" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "role_id" UUID NOT NULL,
    "assigned_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_department_roles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_department_permissions" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "department_id" UUID NOT NULL,
    "module_id" UUID NOT NULL,
    "can_read" BOOLEAN NOT NULL DEFAULT false,
    "can_write" BOOLEAN NOT NULL DEFAULT false,
    "can_edit" BOOLEAN NOT NULL DEFAULT false,
    "can_delete" BOOLEAN NOT NULL DEFAULT false,
    "assigned_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_department_permissions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "employee_departments_employee_id_department_id_key" ON "employee_departments"("employee_id", "department_id");
CREATE INDEX "employee_departments_company_id_department_id_idx" ON "employee_departments"("company_id", "department_id");

-- Backfill employee_departments from existing employees.department_id
INSERT INTO "employee_departments" (
    "id",
    "company_id",
    "employee_id",
    "department_id",
    "is_primary",
    "assigned_by_id",
    "created_at",
    "updated_at"
)
SELECT
    md5("id"::text || ':' || "department_id"::text)::uuid,
    "company_id",
    "id",
    "department_id",
    true,
    "created_by_id",
    "created_at",
    "updated_at"
FROM "employees"
ON CONFLICT ("employee_id", "department_id") DO NOTHING;

-- CreateIndex
CREATE UNIQUE INDEX "modules_company_id_code_key" ON "modules"("company_id", "code");
CREATE UNIQUE INDEX "modules_company_id_lower_name_key" ON "modules"("company_id", LOWER("name"));
CREATE UNIQUE INDEX "modules_company_id_lower_code_key" ON "modules"("company_id", LOWER("code"));
CREATE INDEX "modules_company_id_is_active_idx" ON "modules"("company_id", "is_active");

-- CreateIndex
CREATE INDEX "roles_company_id_is_active_idx" ON "roles"("company_id", "is_active");
CREATE INDEX "roles_company_id_department_id_idx" ON "roles"("company_id", "department_id");
CREATE UNIQUE INDEX "roles_company_id_global_lower_name_key" ON "roles"("company_id", LOWER("name")) WHERE "department_id" IS NULL;
CREATE UNIQUE INDEX "roles_company_id_dept_lower_name_key" ON "roles"("company_id", "department_id", LOWER("name")) WHERE "department_id" IS NOT NULL;
CREATE UNIQUE INDEX "roles_company_id_lower_code_key" ON "roles"("company_id", LOWER("code")) WHERE "code" IS NOT NULL;

-- CreateIndex
CREATE INDEX "role_permissions_company_id_role_id_idx" ON "role_permissions"("company_id", "role_id");
CREATE INDEX "role_permissions_role_id_department_id_module_id_idx" ON "role_permissions"("role_id", "department_id", "module_id");
CREATE UNIQUE INDEX "role_permissions_role_global_module_key" ON "role_permissions"("role_id", "module_id") WHERE "department_id" IS NULL;
CREATE UNIQUE INDEX "role_permissions_role_dept_module_key" ON "role_permissions"("role_id", "department_id", "module_id") WHERE "department_id" IS NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "user_department_roles_user_id_department_id_role_id_key" ON "user_department_roles"("user_id", "department_id", "role_id");
CREATE INDEX "user_department_roles_company_id_user_id_department_id_idx" ON "user_department_roles"("company_id", "user_id", "department_id");

-- CreateIndex
CREATE UNIQUE INDEX "user_department_permissions_user_id_department_id_module_id_key" ON "user_department_permissions"("user_id", "department_id", "module_id");
CREATE INDEX "user_department_permissions_company_id_user_id_department_id_idx" ON "user_department_permissions"("company_id", "user_id", "department_id");

-- AddForeignKey
ALTER TABLE "modules" ADD CONSTRAINT "modules_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "modules" ADD CONSTRAINT "modules_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "modules" ADD CONSTRAINT "modules_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "roles" ADD CONSTRAINT "roles_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "roles" ADD CONSTRAINT "roles_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "roles" ADD CONSTRAINT "roles_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "roles" ADD CONSTRAINT "roles_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_module_id_fkey" FOREIGN KEY ("module_id") REFERENCES "modules"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employee_departments" ADD CONSTRAINT "employee_departments_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "employee_departments" ADD CONSTRAINT "employee_departments_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "employee_departments" ADD CONSTRAINT "employee_departments_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "employee_departments" ADD CONSTRAINT "employee_departments_assigned_by_id_fkey" FOREIGN KEY ("assigned_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_department_roles" ADD CONSTRAINT "user_department_roles_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "user_department_roles" ADD CONSTRAINT "user_department_roles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "user_department_roles" ADD CONSTRAINT "user_department_roles_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "user_department_roles" ADD CONSTRAINT "user_department_roles_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "user_department_roles" ADD CONSTRAINT "user_department_roles_assigned_by_id_fkey" FOREIGN KEY ("assigned_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_department_permissions" ADD CONSTRAINT "user_department_permissions_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "user_department_permissions" ADD CONSTRAINT "user_department_permissions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "user_department_permissions" ADD CONSTRAINT "user_department_permissions_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "user_department_permissions" ADD CONSTRAINT "user_department_permissions_module_id_fkey" FOREIGN KEY ("module_id") REFERENCES "modules"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "user_department_permissions" ADD CONSTRAINT "user_department_permissions_assigned_by_id_fkey" FOREIGN KEY ("assigned_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
