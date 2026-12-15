import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createApp } from '../src/app';
import { resetEnvCacheForTests } from '../src/config/env';
import { resetHrBootstrapCacheForTests } from '../src/modules/hr/hr.bootstrap';
import { resetModuleRegistryCacheForTests } from '../src/services/module-registry.service';
import {
  createMigratedTestPrisma,
  extractTempPasswordFromEmail,
  onboardAndGetAccessToken,
  RecordingEmailSender,
  RecordingOtpSender,
  RecordingSmsSender,
  seedCompanyAndSuperAdmin,
} from './helpers/pg-test-helper';

describe('Phase 4: Branch & Clinic Management (PostgreSQL Integration)', () => {
  let prisma: PrismaClient;
  let emailSender: RecordingEmailSender;
  let smsSender: RecordingSmsSender;
  let otpSender: RecordingOtpSender;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    resetEnvCacheForTests();
    prisma = await createMigratedTestPrisma();
  }, 60_000);

  afterAll(async () => {
    if (prisma) {
      await prisma.$disconnect();
    }
  });

  beforeEach(async () => {
    resetHrBootstrapCacheForTests();
    resetModuleRegistryCacheForTests();
    emailSender = new RecordingEmailSender();
    smsSender = new RecordingSmsSender();
    otpSender = new RecordingOtpSender();

    // Clean schema tables before each test inside erp_test_runner
    await prisma.$executeRawUnsafe(`
      TRUNCATE TABLE
        "consultation_fee_history",
        "consultation_fees",
        "branch_documents",
        "branch_permission_grants",
        "branch_role_assignments",
        "branch_departments",
        "employee_branch_assignments",
        "branch_manager_assignments",
        "branch_holidays",
        "branch_operating_hours",
        "branches",
        "branch_sequences",
        "designations",
        "module_features",
        "payroll_records",
        "payroll_runs",
        "salary_structures",
        "payroll_deduction_rules",
        "employee_documents",
        "document_categories",
        "leave_requests",
        "leave_balances",
        "leave_types",
        "attendance_records",
        "hr_settings",
        "user_department_permissions",
        "user_department_roles",
        "employee_departments",
        "role_permissions",
        "roles",
        "modules",
        "employees",
        "employee_sequences",
        "departments",
        "audit_logs",
        "otp_codes",
        "users",
        "companies"
      RESTART IDENTITY CASCADE
    `);

    app = createApp({ prisma, otpSender, emailSender, smsSender });
  });

  it('covers branches, sequential BR codes, operating hours, holidays, managers, employee transfers, branch departments, branch permissions, cross-branch isolation, HR integration, branch docs, designations, and consultation fees', async () => {
    const { superAdminToken } = await seedCompanyAndSuperAdmin(app, prisma);

    // 1. Create dynamic departments (HR & Clinical)
    const hrDeptRes = await request(app)
      .post('/api/departments')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ name: 'Human Resources', code: 'HR' });
    expect(hrDeptRes.status).toBe(201);
    const hrDeptId = hrDeptRes.body.department.id;

    const clinicalDeptRes = await request(app)
      .post('/api/departments')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ name: 'Clinical Services', code: 'CLINIC' });
    expect(clinicalDeptRes.status).toBe(201);
    const clinicalDeptId = clinicalDeptRes.body.department.id;

    // 2. Designation Master
    const desigRes = await request(app)
      .post('/api/designations')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Senior HR Executive',
        code: 'SR_HR_EXEC',
        departmentId: hrDeptId,
        description: 'Handles branch HR operations',
      });
    expect(desigRes.status).toBe(201);
    const desigId = desigRes.body.designation.id;

    // 3. Create Branches & verify sequential concurrency-safe BR-0001, BR-0002, BR-0003
    const [b1Res, b2Res, b3Res] = await Promise.all([
      request(app)
        .post('/api/branches')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({
          name: 'Noida Flagship Clinic',
          branchType: 'Clinic & Pharmacy',
          addressLine1: 'Plot 12, Sector 18',
          city: 'Noida',
          state: 'Uttar Pradesh',
          pinCode: '201301',
          contactNumber: '9810010001',
          email: 'noida@rajeevclinic.in',
          openingDate: '2024-01-15',
        }),
      request(app)
        .post('/api/branches')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({
          name: 'Patna Main Clinic',
          branchType: 'Clinic',
          addressLine1: 'Boring Road',
          city: 'Patna',
          state: 'Bihar',
          pinCode: '800001',
          contactNumber: '9810010002',
          email: 'patna@rajeevclinic.in',
          openingDate: '2024-06-01',
        }),
      request(app)
        .post('/api/branches')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({
          name: 'Ranchi Clinic',
          branchType: 'Clinic',
          addressLine1: 'Main Road',
          city: 'Ranchi',
          state: 'Jharkhand',
          pinCode: '834001',
          contactNumber: '9810010003',
          email: 'ranchi@rajeevclinic.in',
        }),
    ]);

    expect(b1Res.status).toBe(201);
    expect(b2Res.status).toBe(201);
    expect(b3Res.status).toBe(201);

    const codes = [
      b1Res.body.branch.branchCode,
      b2Res.body.branch.branchCode,
      b3Res.body.branch.branchCode,
    ].sort();
    expect(codes).toEqual(['BR-0001', 'BR-0002', 'BR-0003']);

    const noidaBranchId = b1Res.body.branch.id;
    const patnaBranchId = b2Res.body.branch.id;

    // Filter & sort branches
    const listBiharRes = await request(app)
      .get('/api/branches?state=Bihar')
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(listBiharRes.status).toBe(200);
    expect(listBiharRes.body.items).toHaveLength(1);
    expect(listBiharRes.body.items[0].name).toBe('Patna Main Clinic');

    // 4. Operating Hours validation & configuration (Asia/Kolkata, multiple periods, break, weekly closed day)
    const badHoursRes = await request(app)
      .put(`/api/branches/${noidaBranchId}/operating-hours`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        entries: [
          { scheduleType: 'REGULAR', dayOfWeek: 1, periodNumber: 1, openTime: '09:00', closeTime: '14:00' },
          { scheduleType: 'REGULAR', dayOfWeek: 1, periodNumber: 2, openTime: '13:00', closeTime: '18:00' },
        ],
      });
    expect(badHoursRes.status).toBe(400);
    expect(badHoursRes.body.error.code).toBe('OVERLAPPING_OPERATING_HOURS');

    const goodHoursRes = await request(app)
      .put(`/api/branches/${noidaBranchId}/operating-hours`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        entries: [
          {
            scheduleType: 'REGULAR',
            dayOfWeek: 1,
            periodNumber: 1,
            openTime: '09:00',
            closeTime: '13:30',
            breakStartTime: '11:30',
            breakEndTime: '11:45',
          },
          {
            scheduleType: 'REGULAR',
            dayOfWeek: 1,
            periodNumber: 2,
            openTime: '16:00',
            closeTime: '20:30',
          },
          {
            scheduleType: 'REGULAR',
            dayOfWeek: 0,
            isClosed: true,
            notes: 'Sunday weekly off',
          },
          {
            scheduleType: 'SPECIAL',
            specificDate: '2026-12-25',
            periodNumber: 1,
            openTime: '10:00',
            closeTime: '14:00',
            notes: 'Christmas half day',
          },
        ],
      });
    expect(goodHoursRes.status).toBe(200);
    expect(goodHoursRes.body.items).toHaveLength(4);
    expect(goodHoursRes.body.items[0].timezone).toBe('Asia/Kolkata');

    // Holidays
    const holRes = await request(app)
      .post(`/api/branches/${noidaBranchId}/holidays`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Republic Day',
        holidayDate: '2026-01-26',
        holidayType: 'PUBLIC',
      });
    expect(holRes.status).toBe(201);

    // 5. Assign existing HR & Clinical departments to Noida & Patna branches (M:N without duplicating departments)
    const assignNoidaDepts = await request(app)
      .post(`/api/branches/${noidaBranchId}/departments`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ departmentIds: [hrDeptId, clinicalDeptId] });
    expect(assignNoidaDepts.status).toBe(201);
    expect(assignNoidaDepts.body.items).toHaveLength(2);

    const assignPatnaDepts = await request(app)
      .post(`/api/branches/${patnaBranchId}/departments`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ departmentIds: [hrDeptId] });
    expect(assignPatnaDepts.status).toBe(201);

    const deptBranchesRes = await request(app)
      .get(`/api/departments/${hrDeptId}/branches`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(deptBranchesRes.status).toBe(200);
    expect(deptBranchesRes.body.items).toHaveLength(2);

    // 6. Create Employees assigned to branches + designationId
    const emp1Res = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Aarti Sharma',
        email: 'aarti@rajeevclinic.in',
        phoneNumber: '9811110001',
        address: 'Noida Sector 15',
        designationId: desigId,
        departmentId: hrDeptId,
        primaryBranchId: noidaBranchId,
        branchIds: [noidaBranchId, patnaBranchId],
        bloodGroup: 'O+',
      });
    expect(emp1Res.status).toBe(201);
    const emp1Id = emp1Res.body.employee.id;
    const emp1Code = emp1Res.body.employee.employeeId;
    expect(emp1Res.body.employee.primaryBranch.id).toBe(noidaBranchId);
    expect(emp1Res.body.employee.branches).toHaveLength(2);

    const emp1TempPwd = extractTempPasswordFromEmail(
      emailSender.sent.find((m) => m.to === 'aarti@rajeevclinic.in')!.text,
    );
    const emp1Token = await onboardAndGetAccessToken(app, 'aarti@rajeevclinic.in', emp1TempPwd);

    const emp2Res = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Vikram Singh',
        email: 'vikram@rajeevclinic.in',
        phoneNumber: '9811110002',
        address: 'Patna Boring Road',
        designation: 'Clinic Coordinator',
        departmentId: hrDeptId,
        primaryBranchId: patnaBranchId,
        bloodGroup: 'A+',
      });
    expect(emp2Res.status).toBe(201);
    const emp2Id = emp2Res.body.employee.id;
    const emp2TempPwd = extractTempPasswordFromEmail(
      emailSender.sent.find((m) => m.to === 'vikram@rajeevclinic.in')!.text,
    );
    const emp2Token = await onboardAndGetAccessToken(app, 'vikram@rajeevclinic.in', emp2TempPwd);

    // 7. Branch Manager Assignment (only active employees assigned to branch; does NOT grant unrestricted permissions)
    const invalidMgrRes = await request(app)
      .put(`/api/branches/${noidaBranchId}/manager`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ employeeId: emp2Id });
    expect(invalidMgrRes.status).toBe(400);
    expect(invalidMgrRes.body.error.code).toBe('EMPLOYEE_NOT_ASSIGNED_TO_BRANCH');

    const assignMgrRes = await request(app)
      .put(`/api/branches/${noidaBranchId}/manager`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ employeeId: emp1Id, reason: 'Flagship branch lead' });
    expect(assignMgrRes.status).toBe(200);
    expect(assignMgrRes.body.branch.branchManager.id).toBe(emp1Id);

    // Confirm branch manager designation alone does NOT grant unrestricted permissions
    const unauthPayrollRes = await request(app)
      .get(`/api/hr/payroll/records?branchId=${noidaBranchId}`)
      .set('Authorization', `Bearer ${emp1Token}`);
    expect(unauthPayrollRes.status).toBe(403);

    // 8. Branch-wise permissions (Example from 4.6):
    // Noida: EMPLOYEES R/W, HR_ATTENDANCE R/W, HR_PAYROLL Read-only, HR_LEAVE R/W/Approve
    // Patna: EMPLOYEES Read-only, HR_ATTENDANCE Read-only, HR_PAYROLL No access
    const setNoidaPermsRes = await request(app)
      .put(`/api/employees/${emp1Id}/branch-permissions`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        branchId: noidaBranchId,
        permissions: [
          {
            departmentId: hrDeptId,
            moduleCode: 'EMPLOYEES',
            canRead: true,
            canWrite: true,
            canEdit: true,
          },
          {
            departmentId: hrDeptId,
            moduleCode: 'HR_ATTENDANCE',
            canRead: true,
            canWrite: true,
          },
          {
            departmentId: hrDeptId,
            moduleCode: 'HR_PAYROLL',
            canRead: true,
          },
          {
            departmentId: hrDeptId,
            moduleCode: 'HR_LEAVE',
            canRead: true,
            canWrite: true,
            canApprove: true,
          },
          {
            departmentId: hrDeptId,
            moduleCode: 'HR_DASHBOARD',
            canRead: true,
          },
        ],
      });
    expect(setNoidaPermsRes.status).toBe(200);

    const setPatnaPermsRes = await request(app)
      .put(`/api/employees/${emp1Id}/branch-permissions`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        branchId: patnaBranchId,
        permissions: [
          {
            departmentId: hrDeptId,
            moduleCode: 'EMPLOYEES',
            canRead: true,
          },
          {
            departmentId: hrDeptId,
            moduleCode: 'HR_ATTENDANCE',
            canRead: true,
          },
        ],
      });
    expect(setPatnaPermsRes.status).toBe(200);

    // Verify Noida HR_PAYROLL Read succeeds, Patna HR_PAYROLL Read fails (403)
    const noidaPayrollRead = await request(app)
      .get(`/api/hr/payroll/records?branchId=${noidaBranchId}`)
      .set('Authorization', `Bearer ${emp1Token}`);
    expect(noidaPayrollRead.status).toBe(200);

    const patnaPayrollRead = await request(app)
      .get(`/api/hr/payroll/records?branchId=${patnaBranchId}`)
      .set('Authorization', `Bearer ${emp1Token}`);
    expect(patnaPayrollRead.status).toBe(403);

    // Verify Noida EMPLOYEES write succeeds, Patna EMPLOYEES write fails (403)
    const patnaAttWrite = await request(app)
      .post('/api/hr/attendance/mark')
      .set('Authorization', `Bearer ${emp1Token}`)
      .send({
        employeeId: emp2Id,
        branchId: patnaBranchId,
        attendanceDate: '2026-12-10',
        status: 'PRESENT',
        reason: 'Trying cross-branch write',
      });
    expect(patnaAttWrite.status).toBe(403);

    // 9. Attendance, Leave, Salary Structure, Monthly Payroll (duplicate prevention + branch snapshot)
    const emp1CheckIn = await request(app)
      .post('/api/hr/attendance/check-in')
      .set('Authorization', `Bearer ${emp1Token}`)
      .send({ branchId: noidaBranchId, notes: 'Morning shift Noida' });
    expect(emp1CheckIn.status).toBe(201);
    expect(emp1CheckIn.body.record.branch.id).toBe(noidaBranchId);

    const emp2CheckIn = await request(app)
      .post('/api/hr/attendance/check-in')
      .set('Authorization', `Bearer ${emp2Token}`)
      .send({ branchId: patnaBranchId, notes: 'Morning shift Patna' });
    expect(emp2CheckIn.status).toBe(201);
    expect(emp2CheckIn.body.record.branch.id).toBe(patnaBranchId);

    // Leave request for emp1 (single employee-level balance across branches)
    const leaveTypesRes = await request(app)
      .get('/api/hr/leaves/types')
      .set('Authorization', `Bearer ${emp1Token}`);
    const clId = leaveTypesRes.body.items.find((lt: any) => lt.code === 'CL').id;

    const leaveReqRes = await request(app)
      .post('/api/hr/leaves/requests')
      .set('Authorization', `Bearer ${emp1Token}`)
      .send({
        branchId: noidaBranchId,
        leaveTypeId: clId,
        startDate: '2026-12-20',
        endDate: '2026-12-21',
        reason: 'Family function',
      });
    expect(leaveReqRes.status).toBe(201);
    expect(leaveReqRes.body.leaveRequest.branch.id).toBe(noidaBranchId);

    // Salary structure + Payroll run (multi-branch emp1 must not be paid twice in the same month)
    const salRes = await request(app)
      .put(`/api/hr/employees/${emp1Id}/salary-structure`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        basicSalary: 30000,
        hra: 10000,
        allowances: 5000,
      });
    expect(salRes.status).toBe(200);

    const payRunNoida = await request(app)
      .post('/api/hr/payroll/process')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ year: 2026, month: 12, branchId: noidaBranchId });
    expect(payRunNoida.status).toBe(201);
    expect(payRunNoida.body.records).toHaveLength(1);
    expect(payRunNoida.body.records[0].branch.id).toBe(noidaBranchId);

    // Processing Patna payroll for the same month must detect emp1 is already paid if explicitly targeted
    const dupPayRun = await request(app)
      .post('/api/hr/payroll/process')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ year: 2026, month: 12, branchId: patnaBranchId, employeeIds: [emp1Id] });
    expect(dupPayRun.status).toBe(409);
    expect(dupPayRun.body.error.code).toBe('DUPLICATE_PAYROLL_RECORD');

    // Branch-wise payroll report
    const branchPayReport = await request(app)
      .get('/api/hr/payroll/reports/branch-wise?year=2026&month=12')
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(branchPayReport.status).toBe(200);
    expect(branchPayReport.body.items).toHaveLength(1);
    expect(branchPayReport.body.items[0].branchCode).toBe('BR-0001');

    // 10. Branch Documents & Expiry Tracking
    const pdfBuf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
    const docUploadRes = await request(app)
      .post(`/api/branches/${noidaBranchId}/documents`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .field('documentName', 'Noida Clinic Licence')
      .field('documentCategory', 'CLINIC_LICENCE')
      .field('documentNumber', 'LIC-NOIDA-2026')
      .field('issueDate', '2025-01-01')
      .field('expiryDate', '2026-12-20')
      .attach('file', pdfBuf, { filename: 'clinic-licence.pdf', contentType: 'application/pdf' });
    expect(docUploadRes.status).toBe(201);
    expect(docUploadRes.body.document.expiryStatus).toBe('EXPIRING_SOON');

    // 11. Consultation Fee Master & History
    const feeRes = await request(app)
      .post('/api/consultation-fees')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        feeName: 'Noida First Consultation',
        branchId: noidaBranchId,
        consultationType: 'FIRST_CONSULTATION',
        amount: 500,
        effectiveFrom: '2026-01-01',
      });
    expect(feeRes.status).toBe(201);
    const feeId = feeRes.body.fee.id;

    const feeUpdateRes = await request(app)
      .patch(`/api/consultation-fees/${feeId}`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ amount: 600, changeReason: 'Annual revision' });
    expect(feeUpdateRes.status).toBe(200);
    expect(feeUpdateRes.body.fee.amount).toBe(600);

    const feeHistRes = await request(app)
      .get(`/api/consultation-fees/${feeId}/history`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(feeHistRes.status).toBe(200);
    expect(feeHistRes.body.items).toHaveLength(2);

    // 12. Branch Dashboard & HR Dashboard branch filter
    const branchDashRes = await request(app)
      .get(`/api/branches/${noidaBranchId}/dashboard?year=2026&month=12`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(branchDashRes.status).toBe(200);
    expect(branchDashRes.body.totalEmployees).toBe(1);
    expect(branchDashRes.body.presentToday).toBe(1);
    expect(branchDashRes.body.payrollSummary.recordCount).toBe(1);
    expect(branchDashRes.body.expiringBranchDocuments.expiringCount).toBe(1);

    const hrDashNoidaRes = await request(app)
      .get(`/api/hr/dashboard?branchId=${noidaBranchId}`)
      .set('Authorization', `Bearer ${emp1Token}`);
    expect(hrDashNoidaRes.status).toBe(200);
    expect(hrDashNoidaRes.body.dashboard.summary.totalEmployees).toBe(1);
    expect(hrDashNoidaRes.body.dashboard.monthlyPayrollSummary).not.toBeNull();

    // 13. Employee Transfer preserves employeeId, historical attendance/payroll, and updates primary branch
    const ranchiBranchId = b3Res.body.branch.id;
    const transferRes = await request(app)
      .post(`/api/employees/${emp1Id}/branch-transfer`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        fromBranchId: noidaBranchId,
        toBranchId: ranchiBranchId,
        effectiveDate: '2026-12-15',
        makePrimary: true,
        transferReason: 'Leading Ranchi branch expansion',
      });
    expect(transferRes.status).toBe(200);
    expect(transferRes.body.transfer.employeeCode).toBe(emp1Code);
    expect(transferRes.body.branches.some((b: any) => b.branch.id === ranchiBranchId && b.isPrimary)).toBe(true);

    const branchHistoryRes = await request(app)
      .get(`/api/employees/${emp1Id}/branch-history`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(branchHistoryRes.status).toBe(200);
    expect(branchHistoryRes.body.history.some((h: any) => h.status === 'TRANSFERRED')).toBe(true);

    // Historical attendance & payroll remain preserved with Noida branchId
    const emp1AttRes = await request(app)
      .get(`/api/hr/attendance?employeeId=${emp1Id}`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(emp1AttRes.status).toBe(200);
    expect(emp1AttRes.body.items[0].branch.id).toBe(noidaBranchId);

    // ID card regeneration reflects new primary branch (Ranchi) while keeping EMP-0001
    const idCardRegenRes = await request(app)
      .post(`/api/hr/employees/${emp1Id}/id-card/regenerate`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(idCardRegenRes.status).toBe(200);
    expect(idCardRegenRes.body.idCard.employee.employeeId).toBe(emp1Code);
    expect(idCardRegenRes.body.idCard.employee.primaryBranch.id).toBe(ranchiBranchId);
  }, 60_000);
});
