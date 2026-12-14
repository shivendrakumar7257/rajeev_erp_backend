# Rajiv ERP Backend

Node.js, TypeScript, Express, and PostgreSQL (Prisma) backend featuring a one-time Super Admin & Company setup CLI, Email+Password and Mobile+OTP login, mandatory first-login password change, TOTP MFA enforcement, and PostgreSQL audit logging.

## Prerequisites

- Node.js 20+
- PostgreSQL 14+

## Setup

1. Copy `.env.example` to `.env` and configure `DATABASE_URL`, `JWT_SECRET`, `MFA_ENCRYPTION_KEY`, and `OTP_HMAC_SECRET`.
2. Install dependencies and generate Prisma Client:
   ```bash
   npm install
   npm run prisma:generate
   ```
3. Run database migrations:
   ```bash
   npm run prisma:migrate
   ```
4. Run the **one-time** Super Admin & Company setup command:
   ```bash
   npm run setup
   ```
   This prompts for:
   - **Super Admin Details**: Name, Email ID, Mobile Number, Password
   - **Company Details**: Company Name, Company Address, GST Number, Company Contact Number, Company Email ID

   If a Super Admin already exists, `npm run setup` refuses to run again (enforced both by application logic and a PostgreSQL partial unique index `users_single_super_admin_idx`). Both company and Super Admin creation are recorded in `audit_logs`.

5. Start the server:
   ```bash
   npm run dev
   ```

## Authentication Flow

Public signup/registration is intentionally absent.

- `POST /api/auth/login/email` — Login with `{ email, password }`
- `POST /api/auth/login/otp/request` — Request 6-digit OTP for `{ mobileNumber }`
- `POST /api/auth/login/otp/verify` — Verify `{ mobileNumber, otp }`
- `POST /api/auth/change-password` — Required on first login (`Authorization: Bearer <challengeToken>`)
- `POST /api/auth/mfa/setup` — Generate TOTP secret & QR code (required on first login after password change)
- `POST /api/auth/mfa/confirm` — Confirm TOTP `{ code }` to activate MFA and receive full `accessToken`
- `POST /api/auth/mfa/verify` — Verify TOTP `{ code }` on subsequent logins to receive `accessToken`
- `GET /api/auth/me` — Protected endpoint requiring full `accessToken` (enforces `!mustChangePassword && mfaEnabled`)

## Admin Management (Super Admin Only)

- `POST /api/admins` — Create Admin (`name`, `email`, `phoneNumber`, `address`), generate temporary credentials, email credentials, and enforce first-login password change & MFA setup
- `GET /api/admins` — List/search Admins (`page`, `limit`, `search`, `isActive`)
- `GET /api/admins/:id` — Get Admin details
- `PATCH /api/admins/:id` — Edit Admin details
- `POST /api/admins/:id/deactivate` — Deactivate Admin account
- `POST /api/admins/:id/activate` — Reactivate Admin account
- `POST /api/admins/:id/reset-password` — Reset Admin password and send temporary credentials via email

## Department Management (Super Admin & Admin)

- `POST /api/departments` — Create a dynamic department (`name`, optional `code`, optional `description`)
- `GET /api/departments` — List/search departments (`page`, `limit`, `search`, `isActive`)
- `GET /api/departments/:id` — Get department details and employee count
- `PATCH /api/departments/:id` — Rename/edit department details
- `POST /api/departments/:id/deactivate` — Deactivate department
- `POST /api/departments/:id/activate` — Reactivate department
- `GET /api/departments/:id/employees` — List employees assigned to a department

## Employee Management (Super Admin & Admin)

- `POST /api/employees` — Create Employee (`name`, `email`, `phoneNumber`, `address`, `designation`/`position`, `departmentId`, `bloodGroup`, and optional `photoUrl` or multipart `photo` image upload); auto-generates sequential concurrency-safe Employee IDs (`EMP-0001`, `EMP-0002`, ...) and sends credentials via Email and SMS
- `GET /api/employees` — List/search employees (`page`, `limit`, `search`, `departmentId`, `isActive`)
- `GET /api/employees/:id` — Get employee details
- `PATCH /api/employees/:id` — Edit employee details / department / photo (JSON or multipart)
- `POST /api/employees/:id/deactivate` — Deactivate employee account
- `POST /api/employees/:id/activate` — Reactivate employee account
- `POST /api/employees/:id/reset-password` — Reset employee password and send new temporary credentials via Email and SMS
- `GET /api/employees/:id/access` / `GET /api/employees/:id/permissions` — Inspect employee effective combined permissions across all departments and modules
- `GET /api/employees/:id/roles` — List employee's assigned departments and per-department roles
- `PUT /api/employees/:id/departments` — Sync all assigned departments (with optional `primaryDepartmentId`)
- `POST /api/employees/:id/departments` — Assign one or more additional departments to an employee
- `DELETE /api/employees/:id/departments/:departmentId` — Unassign a department and revoke its department-scoped roles/permissions
- `POST /api/employees/:id/roles` — Assign one or more roles to an employee within a specific department
- `PUT /api/employees/:id/departments/:departmentId/roles` — Replace roles assigned to an employee within a specific department
- `DELETE /api/employees/:id/departments/:departmentId/roles/:roleId` — Revoke a specific role from an employee in a department
- `PUT /api/employees/:id/departments/:departmentId/permissions` — Set direct per-department module permissions (`canRead`, `canWrite`, `canEdit`, `canDelete`)

## Dynamic Modules, Roles & Permissions (RBAC)

- `POST /api/modules` — Create a dynamic ERP module (`code`, `name`, `description`)
- `GET /api/modules` / `GET /api/modules/:id` / `PATCH /api/modules/:id` — List, view, edit, activate/deactivate modules
- `GET|POST|PATCH|DELETE /api/modules/:moduleCode/departments/:departmentId/access` — Middleware-protected module & department authorization endpoints (`READ`, `WRITE`, `EDIT`, `DELETE`)
- `POST /api/roles` — Create a dynamic role (optionally scoped to `departmentId`) with per-department & per-module CRUD permissions
- `GET /api/roles` / `GET /api/roles/:id` / `PATCH /api/roles/:id` — List, inspect, edit, activate/deactivate dynamic roles
- `PUT /api/roles/:id/permissions` — Replace a role's full permission matrix
- `PUT /api/roles/:id/departments/:departmentId/permissions` — Set a role's permissions for a specific department
- `GET /api/admins/:id/access` / `PUT /api/admins/:id/access` — Super Admin only: configure an Admin's `accessMode` (`FULL` or `SCOPED`) and allowed department roles/permissions
- `GET /api/permissions/me` — Get the authenticated user's effective combined permissions grouped by department and module
- `POST /api/permissions/check` — Evaluate whether a user has `READ`/`WRITE`/`EDIT`/`DELETE` access on `(departmentId, moduleCode|moduleId)`
- `GET /api/audit-logs` — Query audit logs for role assignments, permission changes, and access modifications

## Employee Documents Management

- `GET /api/hr/documents/categories` — List document categories (includes 10 seeded categories: Aadhaar Card, PAN Card, Passport, Educational Certificates, Experience Letters, Joining Letter, Appointment Letter, Resume, Offer Letter, Other Documents)
- `POST /api/hr/documents/categories` / `PATCH /api/hr/documents/categories/:id` / `DELETE /api/hr/documents/categories/:id` — Manage custom document categories
- `POST /api/hr/documents` & `POST /api/hr/employees/:id/documents` — Upload employee document (`multipart/form-data` field `file`)
- `GET /api/hr/documents/me` — List authenticated employee's own documents
- `GET /api/hr/documents` & `GET /api/hr/employees/:id/documents` — List/filter employee documents across authorized scope
- `GET /api/hr/documents/:id` — View document metadata
- `GET /api/hr/documents/:id/download` — Download document (`?delivery=stream` or `?delivery=url` for presigned S3 URL in production)
- `GET /api/hr/documents/:id/signed-url` — Generate time-limited presigned URL for authorized download
- `PATCH /api/hr/documents/:id` & `PUT /api/hr/documents/:id/replace` — Update metadata and/or replace stored file
- `DELETE /api/hr/documents/:id` — Delete document metadata and stored file

## Payroll Management

- `GET /api/hr/payroll/deduction-rules` / `POST /api/hr/payroll/deduction-rules` / `PATCH /api/hr/payroll/deduction-rules/:id` / `DELETE /api/hr/payroll/deduction-rules/:id` — Configurable deduction rules (`FIXED`, `PERCENTAGE_OF_BASIC`, `PERCENTAGE_OF_GROSS`, `PER_UNPAID_DAY`, `PER_LATE_INSTANCE`)
- `GET /api/hr/payroll/salary-structures` / `POST /api/hr/payroll/salary-structures` — List and create employee salary structures
- `GET|PUT /api/hr/payroll/salary-structures/employee/:employeeId` & `GET|PUT /api/hr/employees/:id/salary-structure` — View/upsert employee salary structure
- `GET /api/hr/payroll/me/salary-structure` & `GET /api/hr/payroll/me/records` — Self-service employee salary structure and payslips
- `POST /api/hr/payroll/process` — Process monthly payroll inside a DB transaction (fetches active employees, integrates attendance & approved leaves, prevents duplicate employee+month runs)
- `GET /api/hr/payroll/runs` / `GET /api/hr/payroll/runs/:id` / `POST /api/hr/payroll/runs/:id/{process,approve,pay}` — Batch payroll run history and status transitions
- `GET /api/hr/payroll/records` / `GET /api/hr/payroll/records/:id` / `PATCH /api/hr/payroll/records/:id` / `POST /api/hr/payroll/records/:id/{process,approve,pay}` — Individual payroll record management & status lifecycle (`DRAFT` → `PROCESSED` → `APPROVED` → `PAID`)
- `GET /api/hr/payroll/employees/:employeeId/history` & `GET /api/hr/employees/:id/payroll` — Employee salary history
- `GET /api/hr/payroll/records/:id/salary-slip` & `GET /api/hr/payroll/records/:id/salary-slip/url` — Generate and download PDF salary slip (or presigned S3 URL in production)

## File Storage (Local Development & Production AWS S3)

- When `NODE_ENV=development` (or `test`), files are stored locally under `UPLOAD_DIR` (default: `storage/uploads`).
- When `NODE_ENV=production`, `AWS_REGION`, `AWS_S3_BUCKET`, `AWS_ACCESS_KEY_ID`, and `AWS_SECRET_ACCESS_KEY` are mandatory; all uploads go directly to private Amazon S3 objects with time-limited presigned URLs (`S3_SIGNED_URL_EXPIRES_SECONDS`, default `300`).

## Tests

```bash
npm test
npm run build
```
