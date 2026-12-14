import { PrismaClient } from '@prisma/client';
import { AuthContext } from '../../../middleware/auth.middleware';
import { recordAuditLog, RequestContext } from '../../../services/audit.service';
import { listEmployees, ListEmployeesParams } from '../../../services/employee.service';
import {
  assertActorHasModulePermissionInAnyDepartment,
  hasFullCompanyAuthority,
} from '../../../services/permission.service';
import { ConflictError, NotFoundError } from '../../../utils/errors';
import { removeStoredPhotoSafe } from '../../../utils/upload';
import { HR_MODULE_CODES } from '../hr.constants';
import { buildCsvDocument, formatCalendarDate, getEmployeeDepartmentIds } from '../hr.utils';

export async function deleteHrEmployee(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  context?: RequestContext,
): Promise<{ deleted: boolean; employeeId: string; employeeCode: string }> {
  const employee = await prisma.employee.findFirst({
    where: {
      id: employeeId,
      companyId: actor.companyId,
    },
    include: {
      user: true,
      employeeDepartments: true,
    },
  });

  if (!employee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.EMPLOYEES,
      'DELETE',
      getEmployeeDepartmentIds(employee),
    );
  }

  const [attendanceCount, leaveCount] = await Promise.all([
    prisma.attendanceRecord.count({ where: { employeeId: employee.id } }),
    prisma.leaveRequest.count({ where: { employeeId: employee.id } }),
  ]);

  if (attendanceCount > 0 || leaveCount > 0) {
    throw new ConflictError(
      'Cannot delete an employee with existing attendance or leave history; deactivate the employee instead',
      'EMPLOYEE_HAS_HR_RECORDS',
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.employee.delete({ where: { id: employee.id } });
    await tx.user.delete({ where: { id: employee.userId } });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'EMPLOYEE_DELETED',
      entityType: 'EMPLOYEE',
      entityId: employee.id,
      metadata: {
        employeeCode: employee.employeeCode,
        name: employee.user.name,
        email: employee.user.email,
      },
      context,
    });
  });

  await removeStoredPhotoSafe(employee.photoUrl);

  return {
    deleted: true,
    employeeId: employee.id,
    employeeCode: employee.employeeCode,
  };
}

export async function exportHrEmployees(
  prisma: PrismaClient,
  actor: AuthContext,
  params: Omit<ListEmployeesParams, 'page' | 'limit'>,
  format: 'json' | 'csv',
  context?: RequestContext,
) {
  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.EMPLOYEES,
      'EXPORT',
      params.departmentId ? [params.departmentId] : undefined,
    );
  }

  const result = await listEmployees(prisma, actor, {
    ...params,
    page: 1,
    limit: 1000,
  });

  await recordAuditLog(prisma, {
    actorId: actor.userId,
    action: 'EMPLOYEES_EXPORTED',
    entityType: 'EMPLOYEE',
    metadata: {
      format,
      count: result.items.length,
      departmentId: params.departmentId ?? null,
    },
    context,
  });

  if (format === 'csv') {
    const headers = [
      'Employee ID',
      'Name',
      'Email',
      'Mobile Number',
      'Designation',
      'Department',
      'Blood Group',
      'Joining Date',
      'Status',
      'Address',
    ];
    const rows = result.items.map((emp) => [
      emp.employeeId,
      emp.name,
      emp.email,
      emp.phoneNumber,
      emp.designation,
      emp.department.name,
      emp.bloodGroup,
      formatCalendarDate(new Date(emp.joiningDate)),
      emp.isActive ? 'ACTIVE' : 'INACTIVE',
      emp.address ?? '',
    ]);

    return {
      contentType: 'text/csv; charset=utf-8',
      filename: `employees-${formatCalendarDate(new Date())}.csv`,
      body: buildCsvDocument(headers, rows),
    };
  }

  return {
    items: result.items,
    total: result.items.length,
  };
}
