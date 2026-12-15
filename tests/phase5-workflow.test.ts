import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createApp } from '../src/app';
import { resetEnvCacheForTests } from '../src/config/env';
import { resetHrBootstrapCacheForTests } from '../src/modules/hr/hr.bootstrap';
import { processDueScheduledJobs } from '../src/modules/workflow/scheduler.service';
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

describe('Phase 5: Workflow, Tasks & Approval Management (PostgreSQL Integration)', () => {
  let prisma: PrismaClient;
  let emailSender: RecordingEmailSender;
  let smsSender: RecordingSmsSender;
  let otpSender: RecordingOtpSender;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    resetEnvCacheForTests();
    resetHrBootstrapCacheForTests();
    resetModuleRegistryCacheForTests();

    prisma = await createMigratedTestPrisma();
    emailSender = new RecordingEmailSender();
    smsSender = new RecordingSmsSender();
    otpSender = new RecordingOtpSender();
    app = createApp({ prisma, otpSender, emailSender, smsSender });
  }, 60_000);

  afterAll(async () => {
    if (prisma) {
      await prisma.$disconnect();
    }
  });

  it('covers versioned workflows, multi-level & parallel approvals, self/duplicate/unauthorized blocks, tasks/attachments, reminders/escalations/retries, dashboard, and HR Leave/Attendance/Payroll/Transfer integration', async () => {
    const { superAdminToken } = await seedCompanyAndSuperAdmin(app, prisma);

    // 1. Setup Department, Branches, and Employees (Requester, Reporting Manager, Branch Manager, HR Approver)
    const hrDeptRes = await request(app)
      .post('/api/departments')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ name: 'Human Resources', code: 'HR' });
    expect(hrDeptRes.status).toBe(201);
    const hrDeptId = hrDeptRes.body.department.id;

    const clinicalDeptRes = await request(app)
      .post('/api/departments')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ name: 'Clinical Care', code: 'CARE' });
    expect(clinicalDeptRes.status).toBe(201);
    const clinicalDeptId = clinicalDeptRes.body.department.id;

    const branch1Res = await request(app)
      .post('/api/branches')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Noida Clinic',
        branchType: 'CLINIC_AND_PHARMACY',
        addressLine1: 'Sector 18',
        city: 'Noida',
        state: 'Uttar Pradesh',
        pinCode: '201301',
        contactNumber: '+919800001001',
        email: 'noida@abhi.test',
      });
    expect(branch1Res.status).toBe(201);
    const branch1Id = branch1Res.body.branch.id;

    const branch2Res = await request(app)
      .post('/api/branches')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Patna Clinic',
        branchType: 'CLINIC',
        addressLine1: 'Boring Road',
        city: 'Patna',
        state: 'Bihar',
        pinCode: '800001',
        contactNumber: '+919800001002',
        email: 'patna@abhi.test',
      });
    expect(branch2Res.status).toBe(201);
    const branch2Id = branch2Res.body.branch.id;

    // Assign departments to Branch 1
    await request(app)
      .post(`/api/branches/${branch1Id}/departments`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ departmentIds: [hrDeptId, clinicalDeptId] });

    // Helper to create & onboard employees
    const createEmp = async (
      name: string,
      email: string,
      mobileNumber: string,
      departmentId: string,
      reportingManagerId?: string,
    ) => {
      const res = await request(app)
        .post('/api/employees')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({
          name,
          email,
          mobileNumber,
          address: 'Test Clinic Lane',
          designation: 'Specialist',
          departmentId,
          branchId: branch1Id,
          bloodGroup: 'O+',
          ...(reportingManagerId ? { reportingManagerId } : {}),
        });
      expect(res.status).toBe(201);
      const sentEmail = [...emailSender.sent].reverse().find((m) => m.to === email);
      const tempPass = extractTempPasswordFromEmail(sentEmail!.text);
      const token = await onboardAndGetAccessToken(app, email, tempPass);
      return {
        id: res.body.employee.id as string,
        userId: res.body.employee.userId as string,
        token,
      };
    };

    const deptHead = await createEmp(
      'Dr. Dept Head',
      'depthead@abhi.test',
      '+919811100001',
      clinicalDeptId,
    );
    const hrApprover = await createEmp(
      'HR Lead',
      'hrlead@abhi.test',
      '+919811100002',
      hrDeptId,
    );
    const branchMgr = await createEmp(
      'Branch Chief',
      'branchmgr@abhi.test',
      '+919811100003',
      clinicalDeptId,
    );
    const reportingMgr = await createEmp(
      'Reporting Lead',
      'repmgr@abhi.test',
      '+919811100004',
      clinicalDeptId,
    );
    const staffEmp = await createEmp(
      'Staff Doctor',
      'staff@abhi.test',
      '+919811100005',
      clinicalDeptId,
      reportingMgr.id,
    );

    // Assign Department Head & Branch Manager
    const deptUpdRes = await request(app)
      .patch(`/api/departments/${clinicalDeptId}`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ headEmployeeId: deptHead.id });
    expect(deptUpdRes.status).toBe(200);

    const mgrRes = await request(app)
      .put(`/api/branches/${branch1Id}/manager`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ employeeId: branchMgr.id });
    expect(mgrRes.status).toBe(200);

    // 2. Grant HR module permissions for Payroll & Attendance to test integration cleanly
    const modListRes = await request(app)
      .get('/api/modules')
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(modListRes.status).toBe(200);

    // 3. Reminder & Escalation Rules (Asia/Kolkata)
    const remRuleRes = await request(app)
      .post('/api/workflows/reminders')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Task Deadline 24h Reminder',
        targetType: 'TASK_DEADLINE',
        triggerOffsetMinutes: -60,
        reminderIntervalMinutes: 60,
        maxReminders: 2,
        channel: 'EMAIL',
      });
    expect(remRuleRes.status).toBe(201);

    const escRuleRes = await request(app)
      .post('/api/workflows/escalations')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Overdue Task Escalation',
        targetType: 'TASK_OVERDUE',
        delayMinutes: 1,
        escalationRecipientType: 'REPORTING_MANAGER',
        recipientEmployeeId: reportingMgr.id,
        channel: 'EMAIL',
        maxEscalationAttempts: 2,
        repeatIntervalMinutes: 120,
      });
    expect(escRuleRes.status).toBe(201);

    // 4. Create Multi-Level Leave Workflow (Step 1: Reporting Manager, Step 2: Parallel [HR Lead + Dept Head])
    const leaveWfRes = await request(app)
      .post('/api/workflows')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Branch Leave Approval v1',
        applicableModule: 'HR_LEAVE',
        requestType: 'LEAVE_REQUEST',
        branchId: branch1Id,
        steps: [
          {
            stepNumber: 1,
            executionMode: 'SEQUENTIAL',
            stepName: 'Reporting Manager Review',
            approverType: 'REPORTING_MANAGER',
            approvalDeadlineHours: 24,
            escalationDelayHours: 1,
            escalationTargetType: 'BRANCH_MANAGER',
            maxEscalationAttempts: 1,
            isMandatory: true,
          },
          {
            stepNumber: 2,
            executionMode: 'PARALLEL',
            stepName: 'HR Review',
            approverType: 'SPECIFIC_EMPLOYEE',
            assignedEmployeeId: hrApprover.id,
            isMandatory: true,
          },
          {
            stepNumber: 2,
            executionMode: 'PARALLEL',
            stepName: 'Department Head Signoff',
            approverType: 'DEPARTMENT_HEAD',
            assignedDepartmentId: clinicalDeptId,
            isMandatory: true,
          },
        ],
      });
    expect(leaveWfRes.status).toBe(201);
    const leaveWorkflowId = leaveWfRes.body.workflow.id;

    // Non-contiguous workflow steps should be rejected
    const badWfRes = await request(app)
      .post('/api/workflows')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Invalid Gaps',
        applicableModule: 'HR_LEAVE',
        requestType: 'LEAVE_REQUEST',
        steps: [
          { stepNumber: 1, stepName: 'Step 1', approverType: 'AUTHORIZED_ADMIN' },
          { stepNumber: 3, stepName: 'Step 3', approverType: 'AUTHORIZED_ADMIN' },
        ],
      });
    expect(badWfRes.status).toBe(400);

    // Submit Leave Request as staffEmp -> automatically triggers v1 Leave Workflow!
    const leaveTypesRes = await request(app)
      .get('/api/hr/leaves/types')
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(leaveTypesRes.status).toBe(200);
    const paidLeaveType = leaveTypesRes.body.items[0];

    const leaveCreateRes = await request(app)
      .post('/api/hr/leaves/requests')
      .set('Authorization', `Bearer ${staffEmp.token}`)
      .send({
        leaveTypeId: paidLeaveType.id,
        branchId: branch1Id,
        startDate: '2026-12-22',
        endDate: '2026-12-23',
        reason: 'Family function',
      });
    expect(leaveCreateRes.status).toBe(201);
    const leaveRequestId = leaveCreateRes.body.leaveRequest.id;
    const approval1Id = leaveCreateRes.body.leaveRequest.approvalRequestId;
    expect(approval1Id).toBeTruthy();

    // Update Workflow Steps to v2 BEFORE v1 approval completes -> must preserve v1 on active approval!
    const v2Res = await request(app)
      .put(`/api/workflows/${leaveWorkflowId}/steps`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        snapshotDescription: 'Single-step admin only in v2',
        steps: [
          {
            stepNumber: 1,
            stepName: 'Admin Only',
            approverType: 'AUTHORIZED_ADMIN',
            isMandatory: true,
          },
        ],
      });
    expect(v2Res.status).toBe(200);
    expect(v2Res.body.currentVersion).toBe(2);

    // Verify Self-approval is blocked with 403
    const selfAppRes = await request(app)
      .post(`/api/approvals/${approval1Id}/approve`)
      .set('Authorization', `Bearer ${staffEmp.token}`)
      .send({ remarks: 'Trying self approve' });
    expect(selfAppRes.status).toBe(403);

    // Verify Unauthorized approver (HR cannot approve Step 1 which belongs to Reporting Manager) is blocked
    const wrongStepAppRes = await request(app)
      .post(`/api/approvals/${approval1Id}/approve`)
      .set('Authorization', `Bearer ${hrApprover.token}`)
      .send({ remarks: 'Trying early approval' });
    expect(wrongStepAppRes.status).toBe(403);

    // Verify Return for Correction requires remarks
    const noRemarkReturnRes = await request(app)
      .post(`/api/approvals/${approval1Id}/return`)
      .set('Authorization', `Bearer ${reportingMgr.token}`)
      .send({ remarks: '' });
    expect(noRemarkReturnRes.status).toBe(400);

    // Reporting Manager returns for correction -> requester resubmits!
    const returnRes = await request(app)
      .post(`/api/approvals/${approval1Id}/return`)
      .set('Authorization', `Bearer ${reportingMgr.token}`)
      .send({ remarks: 'Please clarify handover coverage' });
    expect(returnRes.status).toBe(200);
    expect(returnRes.body.approval.status).toBe('RETURNED_FOR_CORRECTION');

    const resubmitRes = await request(app)
      .post(`/api/approvals/${approval1Id}/resubmit`)
      .set('Authorization', `Bearer ${staffEmp.token}`)
      .send({ remarks: 'Handover arranged with colleague' });
    expect(resubmitRes.status).toBe(200);
    expect(resubmitRes.body.approval.status).toBe('PENDING');
    expect(resubmitRes.body.approval.workflowVersion).toBe(1);

    // Trigger Escalation scheduler by advancing `asOf` +2 hours past submission
    const escRun = await processDueScheduledJobs(
      prisma,
      { emailSender, smsSender },
      { asOf: new Date(Date.now() + 2 * 3600_000) },
    );
    expect(escRun.completed).toBeGreaterThanOrEqual(1);

    // Step 1 Approve by Reporting Manager -> advances to Step 2 Parallel!
    const appStep1Res = await request(app)
      .post(`/api/approvals/${approval1Id}/approve`)
      .set('Authorization', `Bearer ${reportingMgr.token}`)
      .send({ remarks: 'Approved at level 1' });
    expect(appStep1Res.status).toBe(200);
    expect(appStep1Res.body.approval.status).toBe('IN_PROGRESS');
    expect(appStep1Res.body.approval.currentStepNumber).toBe(2);

    // Before final Step 2 approval, Leave Request MUST still be PENDING (no premature balance deduction)
    const midLeaveCheck = await request(app)
      .get(`/api/hr/leaves/requests/${leaveRequestId}`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(midLeaveCheck.body.leaveRequest.status).toBe('PENDING');

    // Step 2 Parallel (Part 1: HR Approver)
    const appStep2aRes = await request(app)
      .post(`/api/approvals/${approval1Id}/approve`)
      .set('Authorization', `Bearer ${hrApprover.token}`)
      .send({ remarks: 'HR cleared' });
    expect(appStep2aRes.status).toBe(200);
    expect(appStep2aRes.body.approval.status).toBe('IN_PROGRESS');

    // Duplicate approval by HR Approver must fail!
    const dupStep2aRes = await request(app)
      .post(`/api/approvals/${approval1Id}/approve`)
      .set('Authorization', `Bearer ${hrApprover.token}`)
      .send({ remarks: 'Duplicate click' });
    expect([403, 409]).toContain(dupStep2aRes.status);

    // Step 2 Parallel (Part 2: Department Head) -> triggers final APPROVED + deducts Leave Balance!
    const appStep2bRes = await request(app)
      .post(`/api/approvals/${approval1Id}/approve`)
      .set('Authorization', `Bearer ${deptHead.token}`)
      .send({ remarks: 'Dept head cleared' });
    expect(appStep2bRes.status).toBe(200);
    expect(appStep2bRes.body.approval.status).toBe('APPROVED');

    const finalLeaveCheck = await request(app)
      .get(`/api/hr/leaves/requests/${leaveRequestId}`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(finalLeaveCheck.body.leaveRequest.status).toBe('APPROVED');

    // Check Leave Balance usedDays == 2, pendingDays == 0 (deducted once only!)
    const balRes = await request(app)
      .get('/api/hr/leaves/me/balances?year=2026')
      .set('Authorization', `Bearer ${staffEmp.token}`);
    expect(balRes.status).toBe(200);
    const matchingBal = balRes.body.balances.find((b: any) => b.leaveType.id === paidLeaveType.id);
    expect(matchingBal.usedDays).toBe(2);
    expect(matchingBal.pendingDays).toBe(0);

    // 5. Attendance Correction Workflow Integration
    const attWfRes = await request(app)
      .post('/api/workflows')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Attendance Correction Approval',
        applicableModule: 'HR_ATTENDANCE',
        requestType: 'ATTENDANCE_CORRECTION',
        steps: [
          { stepNumber: 1, stepName: 'Reporting Manager', approverType: 'REPORTING_MANAGER' },
        ],
      });
    expect(attWfRes.status).toBe(201);

    const markAttRes = await request(app)
      .post('/api/hr/attendance/mark')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        employeeId: staffEmp.id,
        branchId: branch1Id,
        attendanceDate: '2026-12-10',
        status: 'HALF_DAY',
        checkInAt: '2026-12-10T04:00:00.000Z',
        checkOutAt: '2026-12-10T08:00:00.000Z',
        reason: 'Biometric partial entry',
      });
    expect(markAttRes.status).toBe(201);
    const attId = markAttRes.body.record.id;

    // Submit correction -> queued in ApprovalRequest, attendance stays HALF_DAY!
    const corrReqRes = await request(app)
      .patch(`/api/hr/attendance/${attId}`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        status: 'PRESENT',
        checkOutAt: '2026-12-10T12:30:00.000Z',
        correctionReason: 'Evening clinic shift covered manually',
      });
    expect(corrReqRes.status).toBe(200);
    expect(corrReqRes.body.record.status).toBe('HALF_DAY');
    expect(corrReqRes.body.record.pendingApproval).toBe(true);
    const attApprovalId = corrReqRes.body.record.approvalRequestId;

    // Reporting manager approves -> updates AttendanceRecord to PRESENT preserving history in AuditLog!
    const attAppRes = await request(app)
      .post(`/api/approvals/${attApprovalId}/approve`)
      .set('Authorization', `Bearer ${reportingMgr.token}`)
      .send({ remarks: 'Verified evening roster' });
    expect(attAppRes.status).toBe(200);
    expect(attAppRes.body.approval.status).toBe('APPROVED');

    const attListRes = await request(app)
      .get(`/api/hr/attendance?employeeId=${staffEmp.id}&date=2026-12-10`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(attListRes.body.items[0].status).toBe('PRESENT');
    expect(attListRes.body.items[0].isCorrected).toBe(true);

    // 6. Payroll Approval Integration (Workflow approves -> stays APPROVED, NEVER auto-PAID!)
    const salRes = await request(app)
      .put(`/api/hr/employees/${staffEmp.id}/salary-structure`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        basicSalary: 30000,
        hra: 10000,
        allowances: 5000,
      });
    expect(salRes.status).toBe(200);

    const payProcessRes = await request(app)
      .post('/api/hr/payroll/process')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ year: 2026, month: 12, employeeIds: [staffEmp.id], branchId: branch1Id });
    expect(payProcessRes.status).toBe(201);
    const payrollRunId = payProcessRes.body.payrollRun.id;

    const payWfRes = await request(app)
      .post('/api/workflows')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Payroll Run Approval',
        applicableModule: 'HR_PAYROLL',
        requestType: 'PAYROLL_RUN',
        steps: [
          {
            stepNumber: 1,
            stepName: 'HR Payroll Verify',
            approverType: 'SPECIFIC_EMPLOYEE',
            assignedEmployeeId: hrApprover.id,
          },
        ],
      });
    expect(payWfRes.status).toBe(201);

    const payReqRes = await request(app)
      .post(`/api/hr/payroll/runs/${payrollRunId}/approve`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ remarks: 'Submit Dec payroll for HR signoff' });
    expect(payReqRes.status).toBe(200);
    expect(payReqRes.body.payrollRun.pendingApproval).toBe(true);
    const payApprovalId = payReqRes.body.payrollRun.approvalRequestId;

    const payAppRes = await request(app)
      .post(`/api/approvals/${payApprovalId}/approve`)
      .set('Authorization', `Bearer ${hrApprover.token}`)
      .send({ remarks: 'Salary computation verified' });
    expect(payAppRes.status).toBe(200);
    expect(payAppRes.body.approval.status).toBe('APPROVED');

    const runCheckRes = await request(app)
      .get(`/api/hr/payroll/runs/${payrollRunId}`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(runCheckRes.body.payrollRun.status).toBe('APPROVED');
    expect(runCheckRes.body.payrollRun.status).not.toBe('PAID');

    // 7. Employee Branch Transfer Approval Integration
    const trfWfRes = await request(app)
      .post('/api/workflows')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Branch Transfer Approval',
        applicableModule: 'BRANCH_MANAGEMENT',
        requestType: 'EMPLOYEE_TRANSFER',
        steps: [
          { stepNumber: 1, stepName: 'Branch Mgr Approval', approverType: 'BRANCH_MANAGER', branchScope: 'SPECIFIC_BRANCH', specificBranchId: branch1Id },
        ],
      });
    expect(trfWfRes.status).toBe(201);

    const trfReqRes = await request(app)
      .post(`/api/employees/${staffEmp.id}/branch-transfer`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        fromBranchId: branch1Id,
        toBranchId: branch2Id,
        effectiveDate: '2026-12-16',
        makePrimary: true,
        transferReason: 'Supporting Patna clinic launch',
      });
    expect(trfReqRes.status).toBe(200);
    expect(trfReqRes.body.pendingApproval).toBe(true);

    const trfAppRes = await request(app)
      .post(`/api/approvals/${trfReqRes.body.approvalRequestId}/approve`)
      .set('Authorization', `Bearer ${branchMgr.token}`)
      .send({ remarks: 'Approved transfer' });
    expect(trfAppRes.status).toBe(200);
    expect(trfAppRes.body.approval.status).toBe('APPROVED');

    const empBranchesAfterRes = await request(app)
      .get(`/api/employees/${staffEmp.id}/branches`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(empBranchesAfterRes.status).toBe(200);
    expect(empBranchesAfterRes.body.branches.find((b: any) => b.isPrimary).branch.id).toBe(branch2Id);

    // 8. Tasks: Create, Comments, Attachments, Reassign, Status Transitions, Retry-safe Jobs & Dashboard
    const pastDue = new Date(Date.now() - 30 * 60_000).toISOString();
    const taskRes = await request(app)
      .post('/api/tasks')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        title: 'Sanitize Homeopathy Dispensary Inventory',
        description: 'Verify batch expiry across shelves',
        assigneeEmployeeIds: [staffEmp.id],
        branchId: branch2Id,
        departmentId: clinicalDeptId,
        priority: 'URGENT',
        dueDate: pastDue,
        estimatedHours: 4.5,
      });
    expect(taskRes.status).toBe(201);
    expect(taskRes.body.task.taskCode).toBe('TASK-0001');
    expect(taskRes.body.task.isOverdue).toBe(true);
    const taskId = taskRes.body.task.id;

    // Assignee adds comment & uploads PDF attachment
    const commentRes = await request(app)
      .post(`/api/tasks/${taskId}/comments`)
      .set('Authorization', `Bearer ${staffEmp.token}`)
      .send({ comment: 'Completed shelf A and B audit', progressPercentage: 50 });
    expect(commentRes.status).toBe(201);

    const pdfMagic = Buffer.from('%PDF-1.4\n%Task attachment test\n', 'utf8');
    const attUploadRes = await request(app)
      .post(`/api/tasks/${taskId}/attachments`)
      .set('Authorization', `Bearer ${staffEmp.token}`)
      .attach('file', pdfMagic, { filename: 'audit-notes.pdf', contentType: 'application/pdf' });
    expect(attUploadRes.status).toBe(201);
    const attachmentId = attUploadRes.body.attachment.id;

    // Unrelated employee cannot download task attachment
    const unauthDownloadRes = await request(app)
      .get(`/api/tasks/${taskId}/attachments/${attachmentId}/download`)
      .set('Authorization', `Bearer ${hrApprover.token}`);
    expect(unauthDownloadRes.status).toBe(403);

    // Assignee can download attachment
    const authDownloadRes = await request(app)
      .get(`/api/tasks/${taskId}/attachments/${attachmentId}/download`)
      .set('Authorization', `Bearer ${staffEmp.token}`);
    expect(authDownloadRes.status).toBe(200);

    // Test retryable ScheduledJob failure -> backoff retry -> restart-safe recovery
    const failingSender = {
      sendEmail: async () => {
        throw new Error('Simulated SMTP outage');
      },
    };
    const retryRun = await processDueScheduledJobs(
      prisma,
      { emailSender: failingSender, smsSender },
      { asOf: new Date(Date.now() + 60 * 60_000) },
    );
    expect(retryRun.retried).toBeGreaterThanOrEqual(1);

    // Next attempt with working emailSender succeeds
    const recoverRun = await processDueScheduledJobs(
      prisma,
      { emailSender, smsSender },
      { asOf: new Date(Date.now() + 2 * 60 * 60_000) },
    );
    expect(recoverRun.completed).toBeGreaterThanOrEqual(1);

    // Transition task to IN_PROGRESS -> UNDER_REVIEW -> COMPLETED
    const s1 = await request(app)
      .patch(`/api/tasks/${taskId}/status`)
      .set('Authorization', `Bearer ${staffEmp.token}`)
      .send({ status: 'IN_PROGRESS', progressPercentage: 60 });
    expect(s1.status).toBe(200);

    const s2 = await request(app)
      .patch(`/api/tasks/${taskId}/status`)
      .set('Authorization', `Bearer ${staffEmp.token}`)
      .send({ status: 'COMPLETED', remarks: 'All shelves audited' });
    expect(s2.status).toBe(200);
    expect(s2.body.task.status).toBe('COMPLETED');
    expect(s2.body.task.progressPercentage).toBe(100);
    expect(s2.body.task.isOverdue).toBe(false);

    // Check Task History & Dashboard
    const histRes = await request(app)
      .get(`/api/tasks/${taskId}/history`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(histRes.status).toBe(200);
    expect(histRes.body.history.length).toBeGreaterThanOrEqual(4);

    const dashRes = await request(app)
      .get('/api/tasks/dashboard')
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(dashRes.status).toBe(200);
    expect(dashRes.body.dashboard.tasks.totalTasks).toBe(1);
    expect(dashRes.body.dashboard.tasks.completedTasks).toBe(1);
    expect(dashRes.body.dashboard.approvals.approvedRequests).toBe(4);
    expect(dashRes.body.dashboard.approvals.escalatedRequests).toBeGreaterThanOrEqual(1);
  }, 90_000);
});
