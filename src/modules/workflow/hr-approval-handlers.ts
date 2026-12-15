import { LeaveRequestStatus, PayrollStatus } from '@prisma/client';
import { getRequestContext } from '../../services/audit.service';
import { ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors';
import { parseWithSchema } from '../../utils/validation';
import { executeEmployeeBranchTransferTx } from '../branch/branch.service';
import { transferEmployeeBranchSchema } from '../branch/branch.validation';
import { finalizeAttendanceCorrectionTx } from '../hr/attendance/attendance.service';
import { HR_MODULE_CODES } from '../hr/hr.constants';
import { correctAttendanceSchema } from '../hr/hr.validation';
import {
  finalizeApproveLeaveRequestTx,
  finalizeRejectLeaveRequestTx,
} from '../hr/leave/leave.service';
import {
  finalizeApprovePayrollRecordTx,
  finalizeApprovePayrollRunTx,
} from '../hr/payroll/payroll.service';
import { SYSTEM_MODULE_CODES } from '../../services/module-registry.service';
import { hasFullCompanyAuthority } from '../../services/permission.service';
import { registerApprovalSourceHandler } from './approval.service';

let handlersRegistered = false;

export function registerBuiltinApprovalHandlers(): void {
  if (handlersRegistered) return;
  handlersRegistered = true;

  // 1. Leave Request Approval
  registerApprovalSourceHandler(HR_MODULE_CODES.LEAVE, 'LEAVE_REQUEST', {
    async validateAndNormalize(tx, { companyId, actor, sourceRecordId }) {
      const leaveReq = await tx.leaveRequest.findFirst({
        where: { id: sourceRecordId, companyId },
        include: { employee: { select: { userId: true, employeeCode: true } }, leaveType: { select: { code: true } } },
      });
      if (!leaveReq) {
        throw new NotFoundError('Leave request not found', 'LEAVE_REQUEST_NOT_FOUND');
      }
      if (leaveReq.status !== LeaveRequestStatus.PENDING) {
        throw new ValidationError(
          `Only PENDING leave requests can be submitted (current status: ${leaveReq.status})`,
          'INVALID_LEAVE_STATUS',
        );
      }
      if (!hasFullCompanyAuthority(actor) && leaveReq.employee.userId !== actor.userId) {
        throw new ForbiddenError('Cannot submit another employee leave request', 'FORBIDDEN_SOURCE_RECORD');
      }
      return {
        branchId: (leaveReq as { branchId?: string | null }).branchId ?? null,
        departmentId: leaveReq.departmentId,
        subjectEmployeeId: leaveReq.employeeId,
        description: `Leave request for ${leaveReq.employee.employeeCode} (${leaveReq.leaveType.code})`,
      };
    },
    async onApproved(tx, { companyId, actorUserId, sourceRecordId, context }) {
      await finalizeApproveLeaveRequestTx(tx, {
        companyId,
        actorUserId,
        requestId: sourceRecordId,
        comment: 'Approved via workflow engine',
        context,
      });
    },
    async onRejected(tx, { companyId, actorUserId, sourceRecordId, remarks, context }) {
      await finalizeRejectLeaveRequestTx(tx, {
        companyId,
        actorUserId,
        requestId: sourceRecordId,
        reason: remarks,
        context,
      });
    },
    async onCancelled(tx, { companyId, actorUserId, sourceRecordId, remarks, context }) {
      const existing = await tx.leaveRequest.findFirst({
        where: { id: sourceRecordId, companyId },
      });
      if (existing && existing.status === LeaveRequestStatus.PENDING) {
        await finalizeRejectLeaveRequestTx(tx, {
          companyId,
          actorUserId,
          requestId: sourceRecordId,
          reason: remarks ?? 'Approval request cancelled',
          context,
        });
      }
    },
  });

  // 2. Attendance Correction Approval
  registerApprovalSourceHandler(HR_MODULE_CODES.ATTENDANCE, 'ATTENDANCE_CORRECTION', {
    async validateAndNormalize(tx, { companyId, sourceRecordId, requestPayload }) {
      const record = await tx.attendanceRecord.findFirst({
        where: { id: sourceRecordId, companyId },
        include: { employee: { select: { employeeCode: true } } },
      });
      if (!record) {
        throw new NotFoundError('Attendance record not found', 'ATTENDANCE_NOT_FOUND');
      }
      if (!requestPayload) {
        throw new ValidationError(
          'requestPayload containing attendance correction fields is required',
          'ATTENDANCE_CORRECTION_PAYLOAD_REQUIRED',
        );
      }
      parseWithSchema(correctAttendanceSchema, requestPayload);
      return {
        branchId: (record as { branchId?: string | null }).branchId ?? null,
        departmentId: record.departmentId,
        subjectEmployeeId: record.employeeId,
        description: `Attendance correction for ${record.employee.employeeCode}`,
      };
    },
    async onApproved(tx, { companyId, actorUserId, sourceRecordId, requestPayload, context }) {
      const parsed = parseWithSchema(correctAttendanceSchema, requestPayload ?? {});
      await finalizeAttendanceCorrectionTx(tx, {
        companyId,
        actorUserId,
        attendanceId: sourceRecordId,
        input: parsed,
        context,
      });
    },
  });

  // 3. Payroll Run Approval (never automatically marks PAID!)
  registerApprovalSourceHandler(HR_MODULE_CODES.PAYROLL, 'PAYROLL_RUN', {
    async validateAndNormalize(tx, { companyId, sourceRecordId }) {
      const run = await tx.payrollRun.findFirst({
        where: { id: sourceRecordId, companyId },
      });
      if (!run) throw new NotFoundError('Payroll run not found', 'PAYROLL_RUN_NOT_FOUND');
      if (run.status !== PayrollStatus.PROCESSED && run.status !== PayrollStatus.DRAFT) {
        throw new ValidationError(
          `Payroll run in status ${run.status} cannot be submitted for approval`,
          'INVALID_PAYROLL_STATUS',
        );
      }
      return {
        branchId: (run as { branchId?: string | null }).branchId ?? null,
        departmentId: run.departmentId,
        description: `Payroll run approval (${run.month}/${run.year})`,
      };
    },
    async onApproved(tx, { companyId, actorUserId, sourceRecordId, context }) {
      await finalizeApprovePayrollRunTx(tx, {
        companyId,
        actorUserId,
        runId: sourceRecordId,
        remarks: 'Approved via workflow engine (awaiting manual payment settlement)',
        context,
      });
    },
  });

  // 4. Payroll Record Approval (never automatically marks PAID!)
  registerApprovalSourceHandler(HR_MODULE_CODES.PAYROLL, 'PAYROLL_RECORD', {
    async validateAndNormalize(tx, { companyId, sourceRecordId }) {
      const record = await tx.payrollRecord.findFirst({
        where: { id: sourceRecordId, companyId },
        include: { employee: { select: { employeeCode: true } } },
      });
      if (!record) throw new NotFoundError('Payroll record not found', 'PAYROLL_RECORD_NOT_FOUND');
      if (record.status !== PayrollStatus.PROCESSED && record.status !== PayrollStatus.DRAFT) {
        throw new ValidationError(
          `Payroll record in status ${record.status} cannot be submitted for approval`,
          'INVALID_PAYROLL_STATUS',
        );
      }
      return {
        branchId: (record as { branchId?: string | null }).branchId ?? null,
        departmentId: record.departmentId,
        description: `Payroll record approval for ${record.employee.employeeCode} (${record.month}/${record.year})`,
      };
    },
    async onApproved(tx, { companyId, actorUserId, sourceRecordId, context }) {
      await finalizeApprovePayrollRecordTx(tx, {
        companyId,
        actorUserId,
        recordId: sourceRecordId,
        remarks: 'Approved via workflow engine (awaiting manual payment settlement)',
        context,
      });
    },
  });

  // 5. Employee Branch Transfer Approval
  registerApprovalSourceHandler(SYSTEM_MODULE_CODES.BRANCH_MANAGEMENT, 'EMPLOYEE_TRANSFER', {
    async validateAndNormalize(tx, { companyId, sourceRecordId, requestPayload }) {
      const emp = await tx.employee.findFirst({
        where: { id: sourceRecordId, companyId },
        include: { user: { select: { isActive: true } } },
      });
      if (!emp || !emp.user.isActive) {
        throw new NotFoundError('Active employee not found', 'EMPLOYEE_NOT_FOUND');
      }
      if (!requestPayload) {
        throw new ValidationError(
          'requestPayload with branch transfer details is required',
          'TRANSFER_PAYLOAD_REQUIRED',
        );
      }
      const parsed = parseWithSchema(transferEmployeeBranchSchema, requestPayload);
      const targetBranch = await tx.branch.findFirst({
        where: { id: parsed.toBranchId, companyId, isActive: true },
        select: { id: true, branchCode: true },
      });
      if (!targetBranch) {
        throw new NotFoundError('Active target branch not found', 'BRANCH_NOT_FOUND');
      }
      return {
        branchId: targetBranch.id,
        departmentId: emp.departmentId,
        subjectEmployeeId: emp.id,
        description: `Branch transfer for ${emp.employeeCode} to ${targetBranch.branchCode}`,
      };
    },
    async onApproved(tx, { companyId, actorUserId, sourceRecordId, requestPayload, context }) {
      const parsed = parseWithSchema(transferEmployeeBranchSchema, requestPayload ?? {});
      await executeEmployeeBranchTransferTx(tx, {
        companyId,
        actorUserId,
        employeeId: sourceRecordId,
        input: parsed,
        context,
      });
    },
  });
}

// Keep unused import check happy if needed
export { getRequestContext };
