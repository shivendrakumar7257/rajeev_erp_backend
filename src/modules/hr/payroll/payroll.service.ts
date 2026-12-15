import {
  AttendanceStatus,
  DeductionCalculationType,
  LeaveRequestStatus,
  PayrollStatus,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import { AuthContext } from '../../../middleware/auth.middleware';
import { recordAuditLog, RequestContext } from '../../../services/audit.service';
import {
  assertActorHasModulePermissionInAnyDepartment,
  assertDepartmentModulePermission,
  hasFullCompanyAuthority,
  hasPrismaModel,
  resolveActorBranchOrDepartmentScope,
} from '../../../services/permission.service';
import { storageService } from '../../../services/storage.service';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../../utils/errors';
import { ensureHrBootstrap } from '../hr.bootstrap';
import { HR_MODULE_CODES } from '../hr.constants';
import {
  enumerateCalendarDates,
  formatCalendarDate,
  getEmployeeDepartmentIds,
  getMonthDateRange,
  parseCalendarDate,
  requireEmployeeForActor,
} from '../hr.utils';
import {
  CreateDeductionRuleInput,
  ListPayrollRecordsQuery,
  ListPayrollRunsQuery,
  ListSalaryStructuresQuery,
  ProcessPayrollInput,
  UpdateDeductionRuleInput,
  UpdatePayrollRecordInput,
  UpsertSalaryStructureInput,
} from './payroll.validation';
import { generateSalarySlipPdfBuffer } from './salary-slip.service';
import { approveApprovalRequest, submitApprovalRequest } from '../../workflow/approval.service';
import { findMatchingActiveWorkflow } from '../../workflow/workflow.service';

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function toMoney(value: unknown): number {
  if (value === null || value === undefined) return 0;
  return roundMoney(Number(value));
}

function sanitizeFilename(name: string): string {
  return name.replace(/["\\\r\n]/g, '_').trim() || 'salary-slip.pdf';
}

interface AllowanceBreakdownItem {
  name: string;
  amount: number;
}

interface DeductionConfigItem {
  ruleId?: string;
  code?: string;
  name: string;
  calculationType: DeductionCalculationType;
  value: number;
}

interface EvaluatedDeductionItem {
  ruleId?: string;
  code?: string;
  name: string;
  calculationType: string;
  rateOrValue: number;
  amount: number;
}

function evaluateDeductionRule(params: {
  calculationType: DeductionCalculationType;
  value: number;
  basicSalary: number;
  grossSalary: number;
  unpaidEquivalentDays: number;
  lateDays: number;
}): number {
  switch (params.calculationType) {
    case DeductionCalculationType.FIXED:
      return roundMoney(params.value);
    case DeductionCalculationType.PERCENTAGE_OF_BASIC:
      return roundMoney((params.basicSalary * params.value) / 100);
    case DeductionCalculationType.PERCENTAGE_OF_GROSS:
      return roundMoney((params.grossSalary * params.value) / 100);
    case DeductionCalculationType.PER_UNPAID_DAY:
      return roundMoney(params.value * params.unpaidEquivalentDays);
    case DeductionCalculationType.PER_LATE_INSTANCE:
      return roundMoney(params.value * params.lateDays);
    default:
      return 0;
  }
}

const salaryStructureInclude = {
  employee: {
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          mobileNumber: true,
          isActive: true,
        },
      },
      department: {
        select: {
          id: true,
          name: true,
          code: true,
        },
      },
      employeeDepartments: {
        select: {
          departmentId: true,
        },
      },
    },
  },
} satisfies Prisma.SalaryStructureInclude;

type SalaryStructureWithRelations = Prisma.SalaryStructureGetPayload<{
  include: typeof salaryStructureInclude;
}>;

export function toSalaryStructureSummary(record: SalaryStructureWithRelations) {
  return {
    id: record.id,
    companyId: record.companyId,
    employeeId: record.employeeId,
    employeeCode: record.employee.employeeCode,
    employeeName: record.employee.user.name,
    employeeEmail: record.employee.user.email,
    designation: record.employee.designation,
    department: record.employee.department,
    basicSalary: toMoney(record.basicSalary),
    hra: toMoney(record.hra),
    allowances: toMoney(record.allowances),
    allowanceBreakdown: (record.allowanceBreakdown as AllowanceBreakdownItem[] | null) ?? [],
    incentives: toMoney(record.incentives),
    deductions: toMoney(record.deductions),
    deductionConfig: (record.deductionConfig as DeductionConfigItem[] | null) ?? [],
    unpaidLeaveDeductionEnabled: record.unpaidLeaveDeductionEnabled,
    grossSalary: toMoney(record.grossSalary),
    netSalary: toMoney(record.netSalary),
    currency: record.currency,
    effectiveFrom: formatCalendarDate(record.effectiveFrom),
    notes: record.notes,
    isActive: record.isActive,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

const payrollRecordInclude = {
  employee: {
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          mobileNumber: true,
          isActive: true,
        },
      },
      department: {
        select: {
          id: true,
          name: true,
          code: true,
        },
      },
      employeeDepartments: {
        select: {
          departmentId: true,
        },
      },
    },
  },
  department: {
    select: {
      id: true,
      name: true,
      code: true,
    },
  },
  salaryStructure: {
    select: {
      id: true,
      currency: true,
    },
  },
} satisfies Prisma.PayrollRecordInclude;

type PayrollRecordWithRelations = Prisma.PayrollRecordGetPayload<{
  include: typeof payrollRecordInclude;
}>;

function buildPayrollRecordInclude(db: PrismaClient | Prisma.TransactionClient) {
  return {
    ...payrollRecordInclude,
    ...(hasPrismaModel(db, 'branch')
      ? {
          branch: {
            select: { id: true, branchCode: true, name: true, city: true },
          },
        }
      : {}),
  };
}

export function toPayrollRecordSummary(record: PayrollRecordWithRelations & { branch?: any }) {
  return {
    id: record.id,
    companyId: record.companyId,
    payrollRunId: record.payrollRunId,
    employeeId: record.employeeId,
    employeeCode: record.employee.employeeCode,
    employeeName: record.employee.user.name,
    employeeEmail: record.employee.user.email,
    designation: record.employee.designation,
    department: record.department,
    ...(record.branch !== undefined ? { branch: record.branch } : {}),
    year: record.year,
    month: record.month,
    currency: record.salaryStructure?.currency ?? 'INR',
    basicSalary: toMoney(record.basicSalary),
    hra: toMoney(record.hra),
    allowances: toMoney(record.allowances),
    incentives: toMoney(record.incentives),
    grossSalary: toMoney(record.grossSalary),
    attendance: {
      daysInMonth: record.daysInMonth,
      presentDays: record.presentDays,
      halfDays: record.halfDays,
      paidLeaveDays: record.paidLeaveDays,
      unpaidLeaveDays: record.unpaidLeaveDays,
      absentDays: record.absentDays,
      lateDays: record.lateDays,
      payableDays: record.payableDays,
    },
    attendanceDeduction: toMoney(record.attendanceDeduction),
    configuredDeductions: toMoney(record.configuredDeductions),
    otherDeductions: toMoney(record.otherDeductions),
    totalDeductions: toMoney(record.totalDeductions),
    earningBreakdown: (record.earningBreakdown as AllowanceBreakdownItem[] | null) ?? [],
    deductionBreakdown: (record.deductionBreakdown as EvaluatedDeductionItem[] | null) ?? [],
    netSalary: toMoney(record.netSalary),
    status: record.status,
    salarySlipAvailable: Boolean(record.salarySlipKey),
    salarySlipUrl: `/api/hr/payroll/records/${record.id}/salary-slip`,
    salarySlipGeneratedAt: record.salarySlipGeneratedAt,
    processedById: record.processedById,
    processedAt: record.processedAt,
    approvedById: record.approvedById,
    approvedAt: record.approvedAt,
    paidById: record.paidById,
    paidAt: record.paidAt,
    paymentReference: record.paymentReference,
    remarks: record.remarks,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function toPayrollRunSummary(run: any) {
  return {
    id: run.id,
    companyId: run.companyId,
    department: run.department ?? null,
    ...(run.branch !== undefined ? { branch: run.branch } : {}),
    year: run.year,
    month: run.month,
    status: run.status,
    totalEmployees: run.totalEmployees,
    totalGrossSalary: toMoney(run.totalGrossSalary),
    totalDeductions: toMoney(run.totalDeductions),
    totalNetSalary: toMoney(run.totalNetSalary),
    processedById: run.processedById,
    processedAt: run.processedAt,
    approvedById: run.approvedById,
    approvedAt: run.approvedAt,
    paidById: run.paidById,
    paidAt: run.paidAt,
    notes: run.notes,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Configurable Deduction Rules
// ---------------------------------------------------------------------------

export async function listDeductionRules(
  prisma: PrismaClient,
  actor: AuthContext,
  isActive?: boolean,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.PAYROLL,
      'READ',
    );
  }

  const items = await prisma.payrollDeductionRule.findMany({
    where: {
      companyId: actor.companyId,
      ...(isActive !== undefined ? { isActive } : {}),
    },
    orderBy: { name: 'asc' },
  });

  return {
    items: items.map((r) => ({
      ...r,
      value: toMoney(r.value),
    })),
  };
}

export async function createDeductionRule(
  prisma: PrismaClient,
  actor: AuthContext,
  input: CreateDeductionRuleInput,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.PAYROLL,
      'WRITE',
    );
  }

  if (
    (input.calculationType === DeductionCalculationType.PERCENTAGE_OF_BASIC ||
      input.calculationType === DeductionCalculationType.PERCENTAGE_OF_GROSS) &&
    input.value > 100
  ) {
    throw new ValidationError('Percentage deduction value cannot exceed 100', 'INVALID_PERCENTAGE');
  }

  const conflict = await prisma.payrollDeductionRule.findFirst({
    where: {
      companyId: actor.companyId,
      OR: [
        { code: { equals: input.code, mode: 'insensitive' } },
        { name: { equals: input.name, mode: 'insensitive' } },
      ],
    },
  });

  if (conflict) {
    throw new ConflictError(
      'A deduction rule with this name or code already exists',
      'DUPLICATE_DEDUCTION_RULE',
    );
  }

  const rule = await prisma.$transaction(async (tx) => {
    const created = await tx.payrollDeductionRule.create({
      data: {
        companyId: actor.companyId,
        name: input.name,
        code: input.code,
        description: input.description ?? null,
        calculationType: input.calculationType,
        value: input.value,
        isMandatory: input.isMandatory,
        isActive: true,
        createdById: actor.userId,
        updatedById: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'DEDUCTION_RULE_CREATED',
      entityType: 'PAYROLL_DEDUCTION_RULE',
      entityId: created.id,
      metadata: {
        name: created.name,
        code: created.code,
        calculationType: created.calculationType,
        value: toMoney(created.value),
        isMandatory: created.isMandatory,
      },
      context,
    });

    return created;
  });

  return {
    ...rule,
    value: toMoney(rule.value),
  };
}

export async function updateDeductionRule(
  prisma: PrismaClient,
  actor: AuthContext,
  ruleId: string,
  input: UpdateDeductionRuleInput,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.PAYROLL,
      'EDIT',
    );
  }

  const existing = await prisma.payrollDeductionRule.findFirst({
    where: { id: ruleId, companyId: actor.companyId },
  });

  if (!existing) {
    throw new NotFoundError('Deduction rule not found', 'DEDUCTION_RULE_NOT_FOUND');
  }

  const nextCalcType = input.calculationType ?? existing.calculationType;
  const nextValue = input.value ?? toMoney(existing.value);
  if (
    (nextCalcType === DeductionCalculationType.PERCENTAGE_OF_BASIC ||
      nextCalcType === DeductionCalculationType.PERCENTAGE_OF_GROSS) &&
    nextValue > 100
  ) {
    throw new ValidationError('Percentage deduction value cannot exceed 100', 'INVALID_PERCENTAGE');
  }

  if (input.name !== undefined || input.code !== undefined) {
    const conflict = await prisma.payrollDeductionRule.findFirst({
      where: {
        companyId: actor.companyId,
        id: { not: existing.id },
        OR: [
          ...(input.code ? [{ code: { equals: input.code, mode: 'insensitive' as const } }] : []),
          ...(input.name ? [{ name: { equals: input.name, mode: 'insensitive' as const } }] : []),
        ],
      },
    });
    if (conflict) {
      throw new ConflictError(
        'Another deduction rule with this name or code already exists',
        'DUPLICATE_DEDUCTION_RULE',
      );
    }
  }

  const updated = await prisma.$transaction(async (tx) => {
    const rule = await tx.payrollDeductionRule.update({
      where: { id: existing.id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.code !== undefined ? { code: input.code } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.calculationType !== undefined ? { calculationType: input.calculationType } : {}),
        ...(input.value !== undefined ? { value: input.value } : {}),
        ...(input.isMandatory !== undefined ? { isMandatory: input.isMandatory } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        updatedById: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'DEDUCTION_RULE_UPDATED',
      entityType: 'PAYROLL_DEDUCTION_RULE',
      entityId: rule.id,
      metadata: {
        changes: Object.keys(input),
        previous: {
          name: existing.name,
          code: existing.code,
          calculationType: existing.calculationType,
          value: toMoney(existing.value),
          isMandatory: existing.isMandatory,
          isActive: existing.isActive,
        },
        current: {
          name: rule.name,
          code: rule.code,
          calculationType: rule.calculationType,
          value: toMoney(rule.value),
          isMandatory: rule.isMandatory,
          isActive: rule.isActive,
        },
      },
      context,
    });

    return rule;
  });

  return {
    ...updated,
    value: toMoney(updated.value),
  };
}

export async function deleteDeductionRule(
  prisma: PrismaClient,
  actor: AuthContext,
  ruleId: string,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.PAYROLL,
      'DELETE',
    );
  }

  const existing = await prisma.payrollDeductionRule.findFirst({
    where: { id: ruleId, companyId: actor.companyId },
  });

  if (!existing) {
    throw new NotFoundError('Deduction rule not found', 'DEDUCTION_RULE_NOT_FOUND');
  }

  await prisma.$transaction(async (tx) => {
    await tx.payrollDeductionRule.delete({ where: { id: existing.id } });
    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'DEDUCTION_RULE_DELETED',
      entityType: 'PAYROLL_DEDUCTION_RULE',
      entityId: existing.id,
      metadata: { name: existing.name, code: existing.code },
      context,
    });
  });

  return { deleted: true, ruleId: existing.id };
}

// ---------------------------------------------------------------------------
// Employee Salary Structures
// ---------------------------------------------------------------------------

export async function upsertSalaryStructure(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  input: UpsertSalaryStructureInput,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  const employee = await prisma.employee.findFirst({
    where: { id: employeeId, companyId: actor.companyId },
    include: {
      user: true,
      department: true,
      employeeDepartments: { select: { departmentId: true } },
    },
  });

  if (!employee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  const existing = await prisma.salaryStructure.findUnique({
    where: { employeeId: employee.id },
  });

  if (!hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.PAYROLL,
      existing ? 'EDIT' : 'WRITE',
      getEmployeeDepartmentIds(employee),
    );
  }

  const allowanceBreakdown = input.allowanceBreakdown ?? [];
  const breakdownSum = roundMoney(allowanceBreakdown.reduce((sum, item) => sum + item.amount, 0));
  const allowances =
    input.allowances !== undefined ? roundMoney(input.allowances) : breakdownSum;

  if (
    input.allowances !== undefined &&
    allowanceBreakdown.length > 0 &&
    Math.abs(input.allowances - breakdownSum) > 0.01
  ) {
    throw new ValidationError(
      'allowances total must match the sum of allowanceBreakdown items',
      'ALLOWANCE_MISMATCH',
    );
  }

  const basicSalary = roundMoney(input.basicSalary);
  const hra = roundMoney(input.hra ?? 0);
  const incentives = roundMoney(input.incentives ?? 0);
  const grossSalary = roundMoney(basicSalary + hra + allowances + incentives);

  const deductionConfig = input.deductionConfig ?? [];
  let computedConfigDeductions = 0;
  for (const item of deductionConfig) {
    if (
      (item.calculationType === DeductionCalculationType.PERCENTAGE_OF_BASIC ||
        item.calculationType === DeductionCalculationType.PERCENTAGE_OF_GROSS) &&
      item.value > 100
    ) {
      throw new ValidationError(
        `Percentage deduction "${item.name}" cannot exceed 100%`,
        'INVALID_PERCENTAGE',
      );
    }
    computedConfigDeductions += evaluateDeductionRule({
      calculationType: item.calculationType,
      value: item.value,
      basicSalary,
      grossSalary,
      unpaidEquivalentDays: 0,
      lateDays: 0,
    });
  }
  computedConfigDeductions = roundMoney(computedConfigDeductions);

  const deductions =
    input.deductions !== undefined ? roundMoney(input.deductions) : computedConfigDeductions;

  if (deductions > grossSalary) {
    throw new ValidationError(
      'Fixed salary deductions cannot exceed gross salary',
      'DEDUCTIONS_EXCEED_GROSS',
    );
  }

  const netSalary = roundMoney(Math.max(0, grossSalary - deductions));
  const effectiveFrom = input.effectiveFrom
    ? parseCalendarDate(input.effectiveFrom)
    : existing?.effectiveFrom ?? new Date();

  const saved = await prisma.$transaction(async (tx) => {
    const structure = existing
      ? await tx.salaryStructure.update({
          where: { id: existing.id },
          data: {
            basicSalary,
            hra,
            allowances,
            allowanceBreakdown: allowanceBreakdown as unknown as Prisma.InputJsonValue,
            incentives,
            deductions,
            deductionConfig: deductionConfig as unknown as Prisma.InputJsonValue,
            unpaidLeaveDeductionEnabled: input.unpaidLeaveDeductionEnabled,
            grossSalary,
            netSalary,
            currency: input.currency,
            effectiveFrom,
            notes: input.notes !== undefined ? input.notes : existing.notes,
            isActive: input.isActive,
            updatedById: actor.userId,
          },
          include: salaryStructureInclude,
        })
      : await tx.salaryStructure.create({
          data: {
            companyId: actor.companyId,
            employeeId: employee.id,
            basicSalary,
            hra,
            allowances,
            allowanceBreakdown: allowanceBreakdown as unknown as Prisma.InputJsonValue,
            incentives,
            deductions,
            deductionConfig: deductionConfig as unknown as Prisma.InputJsonValue,
            unpaidLeaveDeductionEnabled: input.unpaidLeaveDeductionEnabled,
            grossSalary,
            netSalary,
            currency: input.currency,
            effectiveFrom,
            notes: input.notes ?? null,
            isActive: input.isActive,
            createdById: actor.userId,
            updatedById: actor.userId,
          },
          include: salaryStructureInclude,
        });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: existing ? 'SALARY_STRUCTURE_UPDATED' : 'SALARY_STRUCTURE_CREATED',
      entityType: 'SALARY_STRUCTURE',
      entityId: structure.id,
      metadata: {
        employeeId: employee.id,
        employeeCode: employee.employeeCode,
        ...(existing
          ? {
              previous: {
                basicSalary: toMoney(existing.basicSalary),
                hra: toMoney(existing.hra),
                allowances: toMoney(existing.allowances),
                incentives: toMoney(existing.incentives),
                deductions: toMoney(existing.deductions),
                grossSalary: toMoney(existing.grossSalary),
                netSalary: toMoney(existing.netSalary),
              },
            }
          : {}),
        current: {
          basicSalary,
          hra,
          allowances,
          incentives,
          deductions,
          grossSalary,
          netSalary,
        },
      },
      context,
    });

    return structure;
  });

  return toSalaryStructureSummary(saved);
}

export async function getSalaryStructureByEmployeeId(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  const employee = await prisma.employee.findFirst({
    where: { id: employeeId, companyId: actor.companyId },
    include: { employeeDepartments: { select: { departmentId: true } } },
  });

  if (!employee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  const isSelf = employee.userId === actor.userId;
  if (!isSelf && !hasFullCompanyAuthority(actor)) {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.PAYROLL,
      'READ',
      getEmployeeDepartmentIds(employee),
    );
  }

  const structure = await prisma.salaryStructure.findFirst({
    where: { companyId: actor.companyId, employeeId: employee.id },
    include: salaryStructureInclude,
  });

  if (!structure) {
    throw new NotFoundError('Salary structure not configured for this employee', 'SALARY_STRUCTURE_NOT_FOUND');
  }

  return toSalaryStructureSummary(structure);
}

export async function getMySalaryStructure(prisma: PrismaClient, actor: AuthContext) {
  const employee = await requireEmployeeForActor(prisma, actor);
  return getSalaryStructureByEmployeeId(prisma, actor, employee.id);
}

export async function listSalaryStructures(
  prisma: PrismaClient,
  actor: AuthContext,
  query: ListSalaryStructuresQuery,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  let authorizedDeptIds: string[] | null = null;
  let authorizedBranchIds: string[] | null = null;
  if (query.departmentId) {
    const dept = await prisma.department.findFirst({
      where: { id: query.departmentId, companyId: actor.companyId },
      select: { id: true },
    });
    if (!dept) {
      throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
    }
  }
  const scope = await resolveActorBranchOrDepartmentScope(prisma, actor, {
    moduleCode: HR_MODULE_CODES.PAYROLL,
    action: 'READ',
    requestedBranchId: query.branchId,
    requestedDepartmentId: query.departmentId,
  });
  authorizedDeptIds = scope.departmentIds;
  authorizedBranchIds = scope.branchIds;

  const employeeFilter: Prisma.EmployeeWhereInput = {
    ...(authorizedDeptIds !== null
      ? {
          OR: [
            { departmentId: { in: authorizedDeptIds } },
            { employeeDepartments: { some: { departmentId: { in: authorizedDeptIds } } } },
          ],
        }
      : {}),
    ...(authorizedBranchIds !== null
      ? {
          branchAssignments: {
            some: { branchId: { in: authorizedBranchIds }, status: 'ACTIVE' },
          },
        }
      : {}),
    ...(query.search
      ? {
          AND: [
            {
              OR: [
                { employeeCode: { contains: query.search, mode: 'insensitive' } },
                { designation: { contains: query.search, mode: 'insensitive' } },
                { user: { name: { contains: query.search, mode: 'insensitive' } } },
              ],
            },
          ],
        }
      : {}),
  };

  const where: Prisma.SalaryStructureWhereInput = {
    companyId: actor.companyId,
    ...(query.employeeId ? { employeeId: query.employeeId } : {}),
    ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
    ...(Object.keys(employeeFilter).length > 0 ? { employee: employeeFilter } : {}),
  };

  const skip = (query.page - 1) * query.limit;
  const [total, items] = await Promise.all([
    prisma.salaryStructure.count({ where }),
    prisma.salaryStructure.findMany({
      where,
      include: salaryStructureInclude,
      orderBy: { updatedAt: 'desc' },
      skip,
      take: query.limit,
    }),
  ]);

  return {
    items: items.map(toSalaryStructureSummary),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

// ---------------------------------------------------------------------------
// Monthly Payroll Processing & Lifecycle
// ---------------------------------------------------------------------------

export async function processMonthlyPayroll(
  prisma: PrismaClient,
  actor: AuthContext,
  input: ProcessPayrollInput,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  let authorizedDeptIds: string[] | null = null;
  let authorizedBranchIds: string[] | null = null;
  if (input.departmentId) {
    const dept = await prisma.department.findFirst({
      where: { id: input.departmentId, companyId: actor.companyId },
      select: { id: true },
    });
    if (!dept) {
      throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
    }
  }
  if (input.branchId && hasPrismaModel(prisma, 'branch')) {
    const branch = await prisma.branch.findFirst({
      where: { id: input.branchId, companyId: actor.companyId },
      select: { id: true, isActive: true },
    });
    if (!branch) {
      throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
    }
    if (!branch.isActive) {
      throw new ValidationError('Cannot process payroll for an inactive branch', 'INACTIVE_BRANCH');
    }
  }

  const scope = await resolveActorBranchOrDepartmentScope(prisma, actor, {
    moduleCode: HR_MODULE_CODES.PAYROLL,
    action: 'WRITE',
    requestedBranchId: input.branchId,
    requestedDepartmentId: input.departmentId,
  });
  authorizedDeptIds = scope.departmentIds;
  authorizedBranchIds = scope.branchIds;

  const { startDate, endDate, daysInMonth } = getMonthDateRange(input.year, input.month);
  const allMonthDates = enumerateCalendarDates(startDate, endDate);

  const result = await prisma.$transaction(async (tx) => {
    const employees = await tx.employee.findMany({
      where: {
        companyId: actor.companyId,
        user: { isActive: true },
        ...(input.employeeIds ? { id: { in: input.employeeIds } } : {}),
        ...(authorizedDeptIds !== null
          ? {
              OR: [
                { departmentId: { in: authorizedDeptIds } },
                { employeeDepartments: { some: { departmentId: { in: authorizedDeptIds } } } },
              ],
            }
          : {}),
        ...(authorizedBranchIds !== null
          ? {
              branchAssignments: {
                some: { branchId: { in: authorizedBranchIds }, status: 'ACTIVE' },
              },
            }
          : {}),
      },
      include: {
        user: { select: { id: true, name: true, email: true, isActive: true } },
        department: { select: { id: true, name: true, code: true } },
        employeeDepartments: { select: { departmentId: true } },
        ...(hasPrismaModel(prisma, 'employeeBranchAssignment')
          ? {
              branchAssignments: {
                where: { status: 'ACTIVE' as const },
                orderBy: [{ isPrimary: 'desc' as const }, { assignmentStartDate: 'asc' as const }],
                select: { branchId: true, isPrimary: true },
              },
            }
          : {}),
        salaryStructure: true,
      },
      orderBy: { employeeCode: 'asc' },
    });

    if (input.employeeIds && employees.length !== new Set(input.employeeIds).size) {
      throw new NotFoundError(
        'One or more specified active employees were not found in your authorized scope',
        'EMPLOYEE_NOT_FOUND',
      );
    }

    if (employees.length === 0) {
      throw new ValidationError(
        'No active employees found for payroll processing in the selected scope',
        'NO_ELIGIBLE_EMPLOYEES',
      );
    }

    const skippedWithoutStructure: Array<{ employeeId: string; employeeCode: string; name: string }> = [];
    const eligibleEmployees: typeof employees = [];
    for (const emp of employees) {
      if (!emp.salaryStructure || !emp.salaryStructure.isActive) {
        if (input.employeeIds) {
          throw new ValidationError(
            `Employee ${emp.employeeCode} (${emp.user.name}) does not have an active salary structure`,
            'SALARY_STRUCTURE_MISSING',
          );
        }
        skippedWithoutStructure.push({
          employeeId: emp.id,
          employeeCode: emp.employeeCode,
          name: emp.user.name,
        });
      } else {
        eligibleEmployees.push(emp);
      }
    }

    if (eligibleEmployees.length === 0) {
      throw new ValidationError(
        'None of the active employees have an active salary structure configured',
        'SALARY_STRUCTURE_MISSING',
      );
    }

    const eligibleIds = eligibleEmployees.map((e) => e.id);

    // Prevent duplicate payroll processing for the same employee and month/year
    const existingPayroll = await tx.payrollRecord.findMany({
      where: {
        companyId: actor.companyId,
        employeeId: { in: eligibleIds },
        year: input.year,
        month: input.month,
      },
      include: {
        employee: { select: { employeeCode: true } },
      },
    });

    if (existingPayroll.length > 0) {
      const dupCodes = existingPayroll.map((p) => p.employee.employeeCode).join(', ');
      throw new ConflictError(
        `Payroll has already been processed for ${input.year}-${String(input.month).padStart(2, '0')} for employee(s): ${dupCodes}`,
        'DUPLICATE_PAYROLL_RECORD',
      );
    }

    // Load active configurable deduction rules
    const companyRules = await tx.payrollDeductionRule.findMany({
      where: {
        companyId: actor.companyId,
        isActive: true,
        OR: [
          ...(!input.excludeMandatoryRules ? [{ isMandatory: true }] : []),
          ...(input.includeDeductionRuleIds && input.includeDeductionRuleIds.length > 0
            ? [{ id: { in: input.includeDeductionRuleIds } }]
            : []),
        ],
      },
    });

    if (input.includeDeductionRuleIds && input.includeDeductionRuleIds.length > 0) {
      const loadedIds = new Set(companyRules.map((r) => r.id));
      for (const reqRuleId of input.includeDeductionRuleIds) {
        if (!loadedIds.has(reqRuleId)) {
          throw new NotFoundError(
            `Active deduction rule ${reqRuleId} not found`,
            'DEDUCTION_RULE_NOT_FOUND',
          );
        }
      }
    }

    const [attendanceRecords, approvedLeaves] = await Promise.all([
      tx.attendanceRecord.findMany({
        where: {
          companyId: actor.companyId,
          employeeId: { in: eligibleIds },
          attendanceDate: { gte: startDate, lte: endDate },
        },
      }),
      tx.leaveRequest.findMany({
        where: {
          companyId: actor.companyId,
          employeeId: { in: eligibleIds },
          status: LeaveRequestStatus.APPROVED,
          startDate: { lte: endDate },
          endDate: { gte: startDate },
        },
        include: {
          leaveType: { select: { id: true, name: true, code: true, isPaid: true } },
        },
      }),
    ]);

    const attByEmpDate = new Map<string, (typeof attendanceRecords)[number]>();
    for (const rec of attendanceRecords) {
      attByEmpDate.set(`${rec.employeeId}:${formatCalendarDate(rec.attendanceDate)}`, rec);
    }

    const leaveByEmpDate = new Map<string, { isPaid: boolean; code: string }>();
    for (const leave of approvedLeaves) {
      const overlapStart = leave.startDate > startDate ? leave.startDate : startDate;
      const overlapEnd = leave.endDate < endDate ? leave.endDate : endDate;
      for (const dateStr of enumerateCalendarDates(overlapStart, overlapEnd)) {
        leaveByEmpDate.set(`${leave.employeeId}:${dateStr}`, {
          isPaid: leave.leaveType.isPaid,
          code: leave.leaveType.code,
        });
      }
    }

    const now = new Date();
    const initialStatus =
      input.initialStatus === 'DRAFT' ? PayrollStatus.DRAFT : PayrollStatus.PROCESSED;

    const run = await tx.payrollRun.create({
      data: {
        companyId: actor.companyId,
        departmentId: input.departmentId ?? null,
        ...(hasPrismaModel(prisma, 'branch') ? { branchId: input.branchId ?? null } : {}),
        year: input.year,
        month: input.month,
        status: initialStatus,
        processedById: initialStatus === PayrollStatus.PROCESSED ? actor.userId : null,
        processedAt: initialStatus === PayrollStatus.PROCESSED ? now : null,
        notes: input.notes ?? null,
      },
      include: {
        department: { select: { id: true, name: true, code: true } },
        ...(hasPrismaModel(prisma, 'branch')
          ? { branch: { select: { id: true, branchCode: true, name: true, city: true } } }
          : {}),
      },
    });

    let totalGross = 0;
    let totalDed = 0;
    let totalNet = 0;
    const createdRecords: PayrollRecordWithRelations[] = [];

    for (const emp of eligibleEmployees) {
      const structure = emp.salaryStructure!;
      let presentDays = 0;
      let halfDays = 0;
      let paidLeaveDays = 0;
      let unpaidLeaveDays = 0;
      let absentDays = 0;
      let lateDays = 0;

      for (const dateStr of allMonthDates) {
        const att = attByEmpDate.get(`${emp.id}:${dateStr}`);
        const leave = leaveByEmpDate.get(`${emp.id}:${dateStr}`);

        if (att) {
          if (att.isLate) lateDays += 1;
          if (att.status === AttendanceStatus.PRESENT) {
            presentDays += 1;
          } else if (att.status === AttendanceStatus.HALF_DAY) {
            halfDays += 1;
          } else if (att.status === AttendanceStatus.ABSENT) {
            absentDays += 1;
          } else if (att.status === AttendanceStatus.ON_LEAVE) {
            if (leave && !leave.isPaid) {
              unpaidLeaveDays += 1;
            } else {
              paidLeaveDays += 1;
            }
          }
        } else if (leave) {
          if (leave.isPaid) {
            paidLeaveDays += 1;
          } else {
            unpaidLeaveDays += 1;
          }
        }
      }

      const unpaidEquivalentDays = roundMoney(absentDays + unpaidLeaveDays + halfDays * 0.5);
      const payableDays = Math.max(0, roundMoney(daysInMonth - unpaidEquivalentDays));

      const basicSalary = toMoney(structure.basicSalary);
      const hra = toMoney(structure.hra);
      const allowances = toMoney(structure.allowances);
      const incentives = toMoney(structure.incentives);
      const grossSalary = roundMoney(basicSalary + hra + allowances + incentives);

      const attendanceDeduction =
        structure.unpaidLeaveDeductionEnabled && unpaidEquivalentDays > 0
          ? roundMoney(Math.min(grossSalary, (grossSalary / daysInMonth) * unpaidEquivalentDays))
          : 0;

      // Evaluate employee structure deductions + company deduction rules (deduplicated by code/ruleId)
      const evaluatedDeductions: EvaluatedDeductionItem[] = [];
      const seenRuleKeys = new Set<string>();

      const structureConfigItems =
        (structure.deductionConfig as DeductionConfigItem[] | null) ?? [];
      if (structureConfigItems.length > 0) {
        for (const item of structureConfigItems) {
          const amount = evaluateDeductionRule({
            calculationType: item.calculationType,
            value: item.value,
            basicSalary,
            grossSalary,
            unpaidEquivalentDays,
            lateDays,
          });
          const key = item.ruleId ?? item.code ?? item.name.toUpperCase();
          seenRuleKeys.add(key);
          evaluatedDeductions.push({
            ruleId: item.ruleId,
            code: item.code,
            name: item.name,
            calculationType: item.calculationType,
            rateOrValue: item.value,
            amount,
          });
        }
      } else if (toMoney(structure.deductions) > 0) {
        evaluatedDeductions.push({
          code: 'STRUCTURE_DEDUCTION',
          name: 'Configured Salary Deductions',
          calculationType: DeductionCalculationType.FIXED,
          rateOrValue: toMoney(structure.deductions),
          amount: toMoney(structure.deductions),
        });
      }

      for (const rule of companyRules) {
        if (seenRuleKeys.has(rule.id) || seenRuleKeys.has(rule.code.toUpperCase())) {
          continue;
        }
        seenRuleKeys.add(rule.id);
        const val = toMoney(rule.value);
        const amount = evaluateDeductionRule({
          calculationType: rule.calculationType,
          value: val,
          basicSalary,
          grossSalary,
          unpaidEquivalentDays,
          lateDays,
        });
        evaluatedDeductions.push({
          ruleId: rule.id,
          code: rule.code,
          name: rule.name,
          calculationType: rule.calculationType,
          rateOrValue: val,
          amount,
        });
      }

      const configuredDeductions = roundMoney(
        evaluatedDeductions.reduce((sum, d) => sum + d.amount, 0),
      );
      const totalDeductions = roundMoney(attendanceDeduction + configuredDeductions);
      const netSalary = roundMoney(Math.max(0, grossSalary - totalDeductions));

      const empBranches = ((emp as any).branchAssignments ?? []) as Array<{
        branchId: string;
        isPrimary: boolean;
      }>;
      const resolvedBranchId =
        input.branchId ??
        empBranches.find((b) => b.isPrimary)?.branchId ??
        empBranches[0]?.branchId ??
        null;

      const createdRec = await tx.payrollRecord.create({
        data: {
          companyId: actor.companyId,
          payrollRunId: run.id,
          employeeId: emp.id,
          departmentId: emp.departmentId,
          ...(hasPrismaModel(prisma, 'branch') ? { branchId: resolvedBranchId } : {}),
          salaryStructureId: structure.id,
          year: input.year,
          month: input.month,
          basicSalary,
          hra,
          allowances,
          incentives,
          grossSalary,
          daysInMonth,
          presentDays,
          halfDays,
          paidLeaveDays,
          unpaidLeaveDays,
          absentDays,
          lateDays,
          payableDays,
          attendanceDeduction,
          configuredDeductions,
          otherDeductions: 0,
          totalDeductions,
          earningBreakdown:
            (structure.allowanceBreakdown as Prisma.InputJsonValue | null) ?? Prisma.JsonNull,
          deductionBreakdown: evaluatedDeductions as unknown as Prisma.InputJsonValue,
          netSalary,
          status: initialStatus,
          processedById: initialStatus === PayrollStatus.PROCESSED ? actor.userId : null,
          processedAt: initialStatus === PayrollStatus.PROCESSED ? now : null,
        },
        include: buildPayrollRecordInclude(prisma),
      });

      totalGross = roundMoney(totalGross + grossSalary);
      totalDed = roundMoney(totalDed + totalDeductions);
      totalNet = roundMoney(totalNet + netSalary);
      createdRecords.push(createdRec);
    }

    const updatedRun = await tx.payrollRun.update({
      where: { id: run.id },
      data: {
        totalEmployees: createdRecords.length,
        totalGrossSalary: totalGross,
        totalDeductions: totalDed,
        totalNetSalary: totalNet,
      },
      include: {
        department: { select: { id: true, name: true, code: true } },
        ...(hasPrismaModel(prisma, 'branch')
          ? { branch: { select: { id: true, branchCode: true, name: true, city: true } } }
          : {}),
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'PAYROLL_PROCESSED',
      entityType: 'PAYROLL_RUN',
      entityId: updatedRun.id,
      metadata: {
        year: input.year,
        month: input.month,
        departmentId: input.departmentId ?? null,
        status: updatedRun.status,
        totalEmployees: createdRecords.length,
        totalGrossSalary: totalGross,
        totalDeductions: totalDed,
        totalNetSalary: totalNet,
        skippedWithoutStructureCount: skippedWithoutStructure.length,
      },
      context,
    });

    return {
      payrollRun: toPayrollRunSummary(updatedRun),
      records: createdRecords.map(toPayrollRecordSummary),
      skippedWithoutStructure,
    };
  });

  return result;
}

export async function listPayrollRuns(
  prisma: PrismaClient,
  actor: AuthContext,
  query: ListPayrollRunsQuery,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  const scope = await resolveActorBranchOrDepartmentScope(prisma, actor, {
    moduleCode: HR_MODULE_CODES.PAYROLL,
    action: 'READ',
    requestedBranchId: query.branchId,
    requestedDepartmentId: query.departmentId,
  });
  const authorizedDeptIds = scope.departmentIds;
  const authorizedBranchIds = scope.branchIds;

  const where: Prisma.PayrollRunWhereInput = {
    companyId: actor.companyId,
    ...(query.year !== undefined ? { year: query.year } : {}),
    ...(query.month !== undefined ? { month: query.month } : {}),
    ...(query.status !== undefined ? { status: query.status } : {}),
    ...(authorizedDeptIds !== null ? { departmentId: { in: authorizedDeptIds } } : {}),
    ...(authorizedBranchIds !== null ? { branchId: { in: authorizedBranchIds } } : {}),
  };

  const skip = (query.page - 1) * query.limit;
  const [total, runs] = await Promise.all([
    prisma.payrollRun.count({ where }),
    prisma.payrollRun.findMany({
      where,
      include: {
        department: { select: { id: true, name: true, code: true } },
        ...(hasPrismaModel(prisma, 'branch')
          ? { branch: { select: { id: true, branchCode: true, name: true, city: true } } }
          : {}),
      },
      orderBy: [{ year: 'desc' }, { month: 'desc' }, { createdAt: 'desc' }],
      skip,
      take: query.limit,
    }),
  ]);

  return {
    items: runs.map(toPayrollRunSummary),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function getPayrollRunById(
  prisma: PrismaClient,
  actor: AuthContext,
  runId: string,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  const run = await prisma.payrollRun.findFirst({
    where: { id: runId, companyId: actor.companyId },
    include: {
      department: { select: { id: true, name: true, code: true } },
      records: {
        include: payrollRecordInclude,
        orderBy: { employee: { employeeCode: 'asc' } },
      },
    },
  });

  if (!run) {
    throw new NotFoundError('Payroll run not found', 'PAYROLL_RUN_NOT_FOUND');
  }

  if (!hasFullCompanyAuthority(actor)) {
    if (run.departmentId) {
      await assertDepartmentModulePermission(prisma, actor, {
        departmentId: run.departmentId,
        moduleCode: HR_MODULE_CODES.PAYROLL,
        action: 'READ',
      });
    } else {
      const authorizedDeptIds = await assertActorHasModulePermissionInAnyDepartment(
        prisma,
        actor,
        HR_MODULE_CODES.PAYROLL,
        'READ',
      );
      const allowedSet = new Set(authorizedDeptIds ?? []);
      const filteredRecords = run.records.filter((rec) =>
        getEmployeeDepartmentIds(rec.employee).some((d) => allowedSet.has(d)),
      );
      return {
        payrollRun: toPayrollRunSummary(run),
        records: filteredRecords.map(toPayrollRecordSummary),
      };
    }
  }

  return {
    payrollRun: toPayrollRunSummary(run),
    records: run.records.map(toPayrollRecordSummary),
  };
}

export async function listPayrollRecords(
  prisma: PrismaClient,
  actor: AuthContext,
  query: ListPayrollRecordsQuery,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  let selfEmployeeId: string | null = null;
  if (!hasFullCompanyAuthority(actor)) {
    const ownEmp = await prisma.employee.findFirst({
      where: { userId: actor.userId, companyId: actor.companyId },
      select: { id: true },
    });
    selfEmployeeId = ownEmp?.id ?? null;
  }

  const requestingOwnOnly = Boolean(
    query.employeeId && selfEmployeeId && query.employeeId === selfEmployeeId,
  );

  let authorizedDeptIds: string[] | null = null;
  let authorizedBranchIds: string[] | null = null;
  if (!hasFullCompanyAuthority(actor) && !requestingOwnOnly) {
    const scope = await resolveActorBranchOrDepartmentScope(prisma, actor, {
      moduleCode: HR_MODULE_CODES.PAYROLL,
      action: 'READ',
      requestedBranchId: query.branchId,
      requestedDepartmentId: query.departmentId,
    });
    authorizedDeptIds = scope.departmentIds;
    authorizedBranchIds = scope.branchIds;
  } else {
    authorizedDeptIds = query.departmentId ? [query.departmentId] : null;
    authorizedBranchIds = query.branchId ? [query.branchId] : null;
  }

  if (query.employeeId && !requestingOwnOnly && !hasFullCompanyAuthority(actor)) {
    const targetEmp = await prisma.employee.findFirst({
      where: { id: query.employeeId, companyId: actor.companyId },
      include: {
        employeeDepartments: { select: { departmentId: true } },
        ...(hasPrismaModel(prisma, 'employeeBranchAssignment')
          ? { branchAssignments: { where: { status: 'ACTIVE' as const }, select: { branchId: true } } }
          : {}),
      },
    });
    if (!targetEmp) {
      throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
    }
    const empDepts = getEmployeeDepartmentIds(targetEmp);
    const empBranches: string[] = ((targetEmp as any).branchAssignments ?? []).map(
      (b: any) => b.branchId,
    );
    if (authorizedBranchIds !== null) {
      if (!empBranches.some((b) => authorizedBranchIds!.includes(b))) {
        throw new ForbiddenError(
          'Missing READ permission for HR_PAYROLL in this employee branch',
          'INSUFFICIENT_PERMISSION',
        );
      }
    } else if (authorizedDeptIds && !empDepts.some((id) => authorizedDeptIds!.includes(id))) {
      throw new ForbiddenError(
        'Missing READ permission for HR_PAYROLL in this employee department',
        'INSUFFICIENT_PERMISSION',
      );
    }
  }

  const where: Prisma.PayrollRecordWhereInput = {
    companyId: actor.companyId,
    ...(query.year !== undefined ? { year: query.year } : {}),
    ...(query.month !== undefined ? { month: query.month } : {}),
    ...(query.employeeId ? { employeeId: query.employeeId } : {}),
    ...(query.payrollRunId ? { payrollRunId: query.payrollRunId } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(authorizedBranchIds !== null && !requestingOwnOnly
      ? {
          OR: [
            { branchId: { in: authorizedBranchIds } },
            {
              employee: {
                branchAssignments: {
                  some: { branchId: { in: authorizedBranchIds }, status: 'ACTIVE' },
                },
              },
            },
          ],
        }
      : {}),
    ...(authorizedDeptIds !== null && !requestingOwnOnly
      ? {
          employee: {
            OR: [
              { departmentId: { in: authorizedDeptIds } },
              { employeeDepartments: { some: { departmentId: { in: authorizedDeptIds } } } },
            ],
          },
        }
      : {}),
    ...(query.search
      ? {
          employee: {
            OR: [
              { employeeCode: { contains: query.search, mode: 'insensitive' } },
              { user: { name: { contains: query.search, mode: 'insensitive' } } },
              { user: { email: { contains: query.search, mode: 'insensitive' } } },
            ],
          },
        }
      : {}),
  };

  const skip = (query.page - 1) * query.limit;
  const [total, records] = await Promise.all([
    prisma.payrollRecord.count({ where }),
    prisma.payrollRecord.findMany({
      where,
      include: payrollRecordInclude,
      orderBy: [{ year: 'desc' }, { month: 'desc' }, { createdAt: 'desc' }],
      skip,
      take: query.limit,
    }),
  ]);

  return {
    items: records.map(toPayrollRecordSummary),
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function getMyPayrollRecords(
  prisma: PrismaClient,
  actor: AuthContext,
  query: ListPayrollRecordsQuery,
) {
  const employee = await requireEmployeeForActor(prisma, actor);
  return listPayrollRecords(prisma, actor, {
    ...query,
    employeeId: employee.id,
  });
}

async function loadAuthorizedPayrollRecord(
  prisma: PrismaClient,
  actor: AuthContext,
  recordId: string,
  action: 'READ' | 'EDIT' | 'APPROVE' | 'EXPORT',
) {
  const record = await prisma.payrollRecord.findFirst({
    where: { id: recordId, companyId: actor.companyId },
    include: {
      ...payrollRecordInclude,
      company: true,
    },
  });

  if (!record) {
    throw new NotFoundError('Payroll record not found', 'PAYROLL_RECORD_NOT_FOUND');
  }

  if (hasFullCompanyAuthority(actor)) {
    return record;
  }

  const isSelf = record.employee.userId === actor.userId;
  if ((action === 'READ' || action === 'EXPORT') && isSelf) {
    return record;
  }

  const deptIds = getEmployeeDepartmentIds(record.employee);
  const recBranchId = (record as { branchId?: string | null }).branchId;
  try {
    await resolveActorBranchOrDepartmentScope(prisma, actor, {
      moduleCode: HR_MODULE_CODES.PAYROLL,
      action,
      candidateBranchIds: recBranchId ? [recBranchId] : undefined,
      candidateDepartmentIds: deptIds,
    });
  } catch (err) {
    if (action === 'EXPORT') {
      await resolveActorBranchOrDepartmentScope(prisma, actor, {
        moduleCode: HR_MODULE_CODES.PAYROLL,
        action: 'READ',
        candidateBranchIds: recBranchId ? [recBranchId] : undefined,
        candidateDepartmentIds: deptIds,
      });
      return record;
    }
    throw err;
  }

  return record;
}

export async function getPayrollRecordById(
  prisma: PrismaClient,
  actor: AuthContext,
  recordId: string,
) {
  await ensureHrBootstrap(prisma, actor.companyId);
  const record = await loadAuthorizedPayrollRecord(prisma, actor, recordId, 'READ');
  return toPayrollRecordSummary(record);
}

async function recomputePayrollRunAggregate(tx: Prisma.TransactionClient, payrollRunId: string) {
  const records = await tx.payrollRecord.findMany({
    where: { payrollRunId },
    select: {
      grossSalary: true,
      totalDeductions: true,
      netSalary: true,
      status: true,
    },
  });

  const totalGrossSalary = roundMoney(records.reduce((s, r) => s + toMoney(r.grossSalary), 0));
  const totalDeductions = roundMoney(records.reduce((s, r) => s + toMoney(r.totalDeductions), 0));
  const totalNetSalary = roundMoney(records.reduce((s, r) => s + toMoney(r.netSalary), 0));

  const statuses = new Set(records.map((r) => r.status));
  let runStatus: PayrollStatus = PayrollStatus.PROCESSED;
  if (statuses.size === 1) {
    runStatus = records[0].status;
  } else if (statuses.has(PayrollStatus.DRAFT)) {
    runStatus = PayrollStatus.DRAFT;
  } else if (statuses.has(PayrollStatus.PROCESSED)) {
    runStatus = PayrollStatus.PROCESSED;
  } else if (statuses.has(PayrollStatus.APPROVED)) {
    runStatus = PayrollStatus.APPROVED;
  }

  await tx.payrollRun.update({
    where: { id: payrollRunId },
    data: {
      totalEmployees: records.length,
      totalGrossSalary,
      totalDeductions,
      totalNetSalary,
      status: runStatus,
    },
  });
}

export async function updatePayrollRecord(
  prisma: PrismaClient,
  actor: AuthContext,
  recordId: string,
  input: UpdatePayrollRecordInput,
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);
  const existing = await loadAuthorizedPayrollRecord(prisma, actor, recordId, 'EDIT');

  if (existing.status === PayrollStatus.APPROVED || existing.status === PayrollStatus.PAID) {
    throw new ValidationError(
      `Cannot modify payroll record once it is ${existing.status}`,
      'PAYROLL_LOCKED',
    );
  }

  const nextIncentives =
    input.incentives !== undefined ? roundMoney(input.incentives) : toMoney(existing.incentives);
  const nextOtherDeductions =
    input.otherDeductions !== undefined
      ? roundMoney(input.otherDeductions)
      : toMoney(existing.otherDeductions);

  const nextGross = roundMoney(
    toMoney(existing.basicSalary) +
      toMoney(existing.hra) +
      toMoney(existing.allowances) +
      nextIncentives,
  );
  const nextTotalDeductions = roundMoney(
    toMoney(existing.attendanceDeduction) +
      toMoney(existing.configuredDeductions) +
      nextOtherDeductions,
  );
  const nextNetSalary = roundMoney(Math.max(0, nextGross - nextTotalDeductions));

  const updated = await prisma.$transaction(async (tx) => {
    const rec = await tx.payrollRecord.update({
      where: { id: existing.id },
      data: {
        incentives: nextIncentives,
        grossSalary: nextGross,
        otherDeductions: nextOtherDeductions,
        totalDeductions: nextTotalDeductions,
        netSalary: nextNetSalary,
        ...(input.remarks !== undefined ? { remarks: input.remarks } : {}),
        salarySlipKey: null,
        salarySlipDriver: null,
        salarySlipGeneratedAt: null,
      },
      include: payrollRecordInclude,
    });

    await recomputePayrollRunAggregate(tx, existing.payrollRunId);

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'PAYROLL_RECORD_UPDATED',
      entityType: 'PAYROLL_RECORD',
      entityId: rec.id,
      metadata: {
        employeeId: rec.employeeId,
        employeeCode: rec.employee.employeeCode,
        year: rec.year,
        month: rec.month,
        previous: {
          incentives: toMoney(existing.incentives),
          otherDeductions: toMoney(existing.otherDeductions),
          netSalary: toMoney(existing.netSalary),
        },
        current: {
          incentives: nextIncentives,
          otherDeductions: nextOtherDeductions,
          netSalary: nextNetSalary,
        },
      },
      context,
    });

    return rec;
  });

  if (existing.salarySlipKey) {
    try {
      await storageService.deleteFile(existing.salarySlipKey, existing.salarySlipDriver ?? undefined);
    } catch {
      // Best-effort cleanup of invalidated slip
    }
  }

  return toPayrollRecordSummary(updated);
}

export async function finalizeApprovePayrollRecordTx(
  tx: Prisma.TransactionClient,
  params: {
    companyId: string;
    actorUserId: string;
    recordId: string;
    remarks?: string;
    context?: RequestContext;
  },
) {
  const existing = await tx.payrollRecord.findFirst({
    where: { id: params.recordId, companyId: params.companyId },
    include: payrollRecordInclude,
  });
  if (!existing) throw new NotFoundError('Payroll record not found', 'PAYROLL_RECORD_NOT_FOUND');
  if (existing.status !== PayrollStatus.PROCESSED && existing.status !== PayrollStatus.DRAFT) {
    throw new ValidationError(
      `Invalid payroll record status transition from ${existing.status} to APPROVED`,
      'INVALID_PAYROLL_STATUS_TRANSITION',
    );
  }
  const now = new Date();
  const rec = await tx.payrollRecord.update({
    where: { id: existing.id },
    data: {
      status: PayrollStatus.APPROVED,
      approvedById: params.actorUserId,
      approvedAt: now,
      ...(params.remarks ? { remarks: params.remarks } : {}),
    },
    include: payrollRecordInclude,
  });

  await recomputePayrollRunAggregate(tx, existing.payrollRunId);

  await recordAuditLog(tx, {
    actorId: params.actorUserId,
    action: 'PAYROLL_APPROVED',
    entityType: 'PAYROLL_RECORD',
    entityId: rec.id,
    metadata: {
      employeeId: rec.employeeId,
      employeeCode: rec.employee.employeeCode,
      year: rec.year,
      month: rec.month,
      previousStatus: existing.status,
      newStatus: PayrollStatus.APPROVED,
      netSalary: toMoney(rec.netSalary),
      paymentReference: rec.paymentReference,
    },
    context: params.context,
  });

  return rec;
}

export async function transitionPayrollRecordStatus(
  prisma: PrismaClient,
  actor: AuthContext,
  recordId: string,
  targetStatus: 'PROCESSED' | 'APPROVED' | 'PAID',
  options: { paymentReference?: string; remarks?: string } = {},
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  const requiredAction = targetStatus === 'APPROVED' ? 'APPROVE' : 'EDIT';
  const existing = await loadAuthorizedPayrollRecord(prisma, actor, recordId, requiredAction);

  const validTransitions: Record<PayrollStatus, PayrollStatus[]> = {
    [PayrollStatus.DRAFT]: [PayrollStatus.PROCESSED],
    [PayrollStatus.PROCESSED]: [PayrollStatus.APPROVED],
    [PayrollStatus.APPROVED]: [PayrollStatus.PAID],
    [PayrollStatus.PAID]: [],
  };

  if (!validTransitions[existing.status].includes(targetStatus)) {
    throw new ValidationError(
      `Invalid payroll status transition from ${existing.status} to ${targetStatus}`,
      'INVALID_PAYROLL_STATUS_TRANSITION',
    );
  }

  if (targetStatus === 'APPROVED' && hasPrismaModel(prisma, 'approvalRequest')) {
    const activeApproval = await prisma.approvalRequest.findFirst({
      where: {
        companyId: actor.companyId,
        sourceModule: HR_MODULE_CODES.PAYROLL,
        requestType: 'PAYROLL_RECORD',
        sourceRecordId: existing.id,
        status: { in: ['PENDING', 'IN_PROGRESS', 'RETURNED_FOR_CORRECTION'] },
      },
      select: { id: true },
    });
    if (activeApproval) {
      const approval = await approveApprovalRequest(
        prisma,
        {},
        actor,
        activeApproval.id,
        { remarks: options.remarks },
        context,
      );
      const refreshed = await prisma.payrollRecord.findFirst({
        where: { id: existing.id },
        include: payrollRecordInclude,
      });
      return {
        ...toPayrollRecordSummary(refreshed!),
        approvalRequestId: approval.id,
        approvalStatus: approval.status,
      };
    }

    if (hasPrismaModel(prisma, 'workflow')) {
      const recBranchId = (existing as { branchId?: string | null }).branchId ?? null;
      const matchedWorkflow = await findMatchingActiveWorkflow(prisma, {
        companyId: actor.companyId,
        applicableModule: HR_MODULE_CODES.PAYROLL,
        requestType: 'PAYROLL_RECORD',
        branchId: recBranchId,
        departmentId: existing.departmentId,
      });
      if (matchedWorkflow) {
        const approval = await submitApprovalRequest(
          prisma,
          {},
          actor,
          {
            workflowId: matchedWorkflow.id,
            sourceModule: HR_MODULE_CODES.PAYROLL,
            requestType: 'PAYROLL_RECORD',
            sourceRecordId: existing.id,
            branchId: recBranchId,
            departmentId: existing.departmentId,
            description: `Payroll approval for ${existing.employee.employeeCode} (${existing.month}/${existing.year})`,
            asDraft: false,
          },
          context,
        );
        return {
          ...toPayrollRecordSummary(existing),
          pendingApproval: true,
          approvalRequestId: approval.id,
          approvalRequestCode: approval.requestCode,
        };
      }
    }
  }

  const now = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    const rec = await tx.payrollRecord.update({
      where: { id: existing.id },
      data: {
        status: targetStatus,
        ...(targetStatus === PayrollStatus.PROCESSED
          ? { processedById: actor.userId, processedAt: now }
          : {}),
        ...(targetStatus === PayrollStatus.APPROVED
          ? { approvedById: actor.userId, approvedAt: now }
          : {}),
        ...(targetStatus === PayrollStatus.PAID
          ? {
              paidById: actor.userId,
              paidAt: now,
              ...(options.paymentReference ? { paymentReference: options.paymentReference } : {}),
            }
          : {}),
        ...(options.remarks ? { remarks: options.remarks } : {}),
      },
      include: payrollRecordInclude,
    });

    await recomputePayrollRunAggregate(tx, existing.payrollRunId);

    const actionName =
      targetStatus === PayrollStatus.PROCESSED
        ? 'PAYROLL_RECORD_PROCESSED'
        : targetStatus === PayrollStatus.APPROVED
          ? 'PAYROLL_APPROVED'
          : 'PAYROLL_PAID';

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: actionName,
      entityType: 'PAYROLL_RECORD',
      entityId: rec.id,
      metadata: {
        employeeId: rec.employeeId,
        employeeCode: rec.employee.employeeCode,
        year: rec.year,
        month: rec.month,
        previousStatus: existing.status,
        newStatus: targetStatus,
        netSalary: toMoney(rec.netSalary),
        paymentReference: rec.paymentReference,
      },
      context,
    });

    return rec;
  });

  return toPayrollRecordSummary(updated);
}

export async function finalizeApprovePayrollRunTx(
  tx: Prisma.TransactionClient,
  params: {
    companyId: string;
    actorUserId: string;
    runId: string;
    remarks?: string;
    context?: RequestContext;
  },
) {
  const run = await tx.payrollRun.findFirst({
    where: { id: params.runId, companyId: params.companyId },
    include: {
      department: { select: { id: true, name: true, code: true } },
    },
  });
  if (!run) throw new NotFoundError('Payroll run not found', 'PAYROLL_RUN_NOT_FOUND');
  if (run.status !== PayrollStatus.PROCESSED && run.status !== PayrollStatus.DRAFT) {
    throw new ValidationError(
      `Invalid payroll run transition from ${run.status} to APPROVED`,
      'INVALID_PAYROLL_STATUS_TRANSITION',
    );
  }
  const now = new Date();
  await tx.payrollRecord.updateMany({
    where: { payrollRunId: run.id, status: run.status },
    data: {
      status: PayrollStatus.APPROVED,
      approvedById: params.actorUserId,
      approvedAt: now,
    },
  });

  const nextRun = await tx.payrollRun.update({
    where: { id: run.id },
    data: {
      status: PayrollStatus.APPROVED,
      approvedById: params.actorUserId,
      approvedAt: now,
      ...(params.remarks ? { notes: params.remarks } : {}),
    },
    include: {
      department: { select: { id: true, name: true, code: true } },
      ...(hasPrismaModel(tx, 'branch')
        ? { branch: { select: { id: true, branchCode: true, name: true, city: true } } }
        : {}),
    },
  });

  await recordAuditLog(tx, {
    actorId: params.actorUserId,
    action: 'PAYROLL_RUN_APPROVED',
    entityType: 'PAYROLL_RUN',
    entityId: run.id,
    metadata: {
      year: run.year,
      month: run.month,
      previousStatus: run.status,
      newStatus: PayrollStatus.APPROVED,
      totalEmployees: run.totalEmployees,
      totalNetSalary: toMoney(run.totalNetSalary),
    },
    context: params.context,
  });

  return nextRun;
}

export async function transitionPayrollRunStatus(
  prisma: PrismaClient,
  actor: AuthContext,
  runId: string,
  targetStatus: 'PROCESSED' | 'APPROVED' | 'PAID',
  options: { paymentReference?: string; remarks?: string } = {},
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  const run = await prisma.payrollRun.findFirst({
    where: { id: runId, companyId: actor.companyId },
    include: {
      department: { select: { id: true, name: true, code: true } },
      records: {
        include: {
          employee: {
            include: { employeeDepartments: { select: { departmentId: true } } },
          },
        },
      },
    },
  });

  if (!run) {
    throw new NotFoundError('Payroll run not found', 'PAYROLL_RUN_NOT_FOUND');
  }

  const requiredAction = targetStatus === 'APPROVED' ? 'APPROVE' : 'EDIT';
  if (!hasFullCompanyAuthority(actor)) {
    if (run.departmentId) {
      await assertDepartmentModulePermission(prisma, actor, {
        departmentId: run.departmentId,
        moduleCode: HR_MODULE_CODES.PAYROLL,
        action: requiredAction,
      });
    } else {
      await assertActorHasModulePermissionInAnyDepartment(
        prisma,
        actor,
        HR_MODULE_CODES.PAYROLL,
        requiredAction,
      );
      for (const rec of run.records) {
        await assertActorHasModulePermissionInAnyDepartment(
          prisma,
          actor,
          HR_MODULE_CODES.PAYROLL,
          requiredAction,
          getEmployeeDepartmentIds(rec.employee),
        );
      }
    }
  }

  const validSourceStatus: Record<'PROCESSED' | 'APPROVED' | 'PAID', PayrollStatus> = {
    PROCESSED: PayrollStatus.DRAFT,
    APPROVED: PayrollStatus.PROCESSED,
    PAID: PayrollStatus.APPROVED,
  };

  if (run.status !== validSourceStatus[targetStatus]) {
    throw new ValidationError(
      `Invalid payroll run transition from ${run.status} to ${targetStatus}`,
      'INVALID_PAYROLL_STATUS_TRANSITION',
    );
  }

  if (targetStatus === 'APPROVED' && hasPrismaModel(prisma, 'approvalRequest')) {
    const activeApproval = await prisma.approvalRequest.findFirst({
      where: {
        companyId: actor.companyId,
        sourceModule: HR_MODULE_CODES.PAYROLL,
        requestType: 'PAYROLL_RUN',
        sourceRecordId: run.id,
        status: { in: ['PENDING', 'IN_PROGRESS', 'RETURNED_FOR_CORRECTION'] },
      },
      select: { id: true },
    });
    if (activeApproval) {
      const approval = await approveApprovalRequest(
        prisma,
        {},
        actor,
        activeApproval.id,
        { remarks: options.remarks },
        context,
      );
      const refreshedRun = await prisma.payrollRun.findFirst({
        where: { id: run.id },
        include: {
          department: { select: { id: true, name: true, code: true } },
          ...(hasPrismaModel(prisma, 'branch')
            ? { branch: { select: { id: true, branchCode: true, name: true, city: true } } }
            : {}),
        },
      });
      return {
        ...toPayrollRunSummary(refreshedRun!),
        approvalRequestId: approval.id,
        approvalStatus: approval.status,
      };
    }

    if (hasPrismaModel(prisma, 'workflow')) {
      const runBranchId = (run as { branchId?: string | null }).branchId ?? null;
      const matchedWorkflow = await findMatchingActiveWorkflow(prisma, {
        companyId: actor.companyId,
        applicableModule: HR_MODULE_CODES.PAYROLL,
        requestType: 'PAYROLL_RUN',
        branchId: runBranchId,
        departmentId: run.departmentId,
      });
      if (matchedWorkflow) {
        const approval = await submitApprovalRequest(
          prisma,
          {},
          actor,
          {
            workflowId: matchedWorkflow.id,
            sourceModule: HR_MODULE_CODES.PAYROLL,
            requestType: 'PAYROLL_RUN',
            sourceRecordId: run.id,
            branchId: runBranchId,
            departmentId: run.departmentId,
            description: `Payroll Run approval (${run.month}/${run.year}, ${run.totalEmployees} employees)`,
            asDraft: false,
          },
          context,
        );
        return {
          ...toPayrollRunSummary(run),
          pendingApproval: true,
          approvalRequestId: approval.id,
          approvalRequestCode: approval.requestCode,
        };
      }
    }
  }

  const now = new Date();
  const updatedRun = await prisma.$transaction(async (tx) => {
    await tx.payrollRecord.updateMany({
      where: {
        payrollRunId: run.id,
        status: validSourceStatus[targetStatus],
      },
      data: {
        status: targetStatus,
        ...(targetStatus === 'PROCESSED' ? { processedById: actor.userId, processedAt: now } : {}),
        ...(targetStatus === 'APPROVED' ? { approvedById: actor.userId, approvedAt: now } : {}),
        ...(targetStatus === 'PAID'
          ? {
              paidById: actor.userId,
              paidAt: now,
              ...(options.paymentReference ? { paymentReference: options.paymentReference } : {}),
            }
          : {}),
      },
    });

    const nextRun = await tx.payrollRun.update({
      where: { id: run.id },
      data: {
        status: targetStatus,
        ...(targetStatus === 'PROCESSED' ? { processedById: actor.userId, processedAt: now } : {}),
        ...(targetStatus === 'APPROVED' ? { approvedById: actor.userId, approvedAt: now } : {}),
        ...(targetStatus === 'PAID' ? { paidById: actor.userId, paidAt: now } : {}),
        ...(options.remarks ? { notes: options.remarks } : {}),
      },
      include: {
        department: { select: { id: true, name: true, code: true } },
        ...(hasPrismaModel(prisma, 'branch')
          ? { branch: { select: { id: true, branchCode: true, name: true, city: true } } }
          : {}),
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: `PAYROLL_RUN_${targetStatus}`,
      entityType: 'PAYROLL_RUN',
      entityId: run.id,
      metadata: {
        year: run.year,
        month: run.month,
        previousStatus: run.status,
        newStatus: targetStatus,
        totalEmployees: run.totalEmployees,
        totalNetSalary: toMoney(run.totalNetSalary),
      },
      context,
    });

    return nextRun;
  });

  return toPayrollRunSummary(updatedRun);
}

export async function getOrGenerateSalarySlip(
  prisma: PrismaClient,
  actor: AuthContext,
  recordId: string,
  options: { delivery: 'stream' | 'url'; regenerate?: boolean; expiresInSeconds?: number },
  context?: RequestContext,
) {
  await ensureHrBootstrap(prisma, actor.companyId);
  const record = await loadAuthorizedPayrollRecord(prisma, actor, recordId, 'EXPORT');

  const filename = sanitizeFilename(
    `salary-slip-${record.employee.employeeCode}-${record.year}-${String(record.month).padStart(2, '0')}.pdf`,
  );

  let slipKey = record.salarySlipKey;
  let slipDriver = record.salarySlipDriver;
  let pdfBuffer: Buffer | null = null;

  if (!slipKey || options.regenerate) {
    pdfBuffer = await generateSalarySlipPdfBuffer({
      company: {
        name: record.company.name,
        address: record.company.address,
        gstNumber: record.company.gstNumber,
        contactNumber: record.company.contactNumber,
        email: record.company.email,
      },
      employee: {
        employeeCode: record.employee.employeeCode,
        name: record.employee.user.name,
        email: record.employee.user.email,
        designation: record.employee.designation,
        departmentName: record.department.name,
        joiningDate: record.employee.joiningDate ?? record.employee.createdAt,
      },
      payroll: {
        id: record.id,
        year: record.year,
        month: record.month,
        status: record.status,
        currency: record.salaryStructure?.currency ?? 'INR',
        basicSalary: toMoney(record.basicSalary),
        hra: toMoney(record.hra),
        allowances: toMoney(record.allowances),
        incentives: toMoney(record.incentives),
        grossSalary: toMoney(record.grossSalary),
        daysInMonth: record.daysInMonth,
        presentDays: record.presentDays,
        halfDays: record.halfDays,
        paidLeaveDays: record.paidLeaveDays,
        unpaidLeaveDays: record.unpaidLeaveDays,
        absentDays: record.absentDays,
        lateDays: record.lateDays,
        payableDays: record.payableDays,
        attendanceDeduction: toMoney(record.attendanceDeduction),
        configuredDeductions: toMoney(record.configuredDeductions),
        otherDeductions: toMoney(record.otherDeductions),
        totalDeductions: toMoney(record.totalDeductions),
        netSalary: toMoney(record.netSalary),
        earningBreakdown: (record.earningBreakdown as AllowanceBreakdownItem[] | null) ?? [],
        deductionBreakdown: (record.deductionBreakdown as EvaluatedDeductionItem[] | null) ?? [],
        paymentReference: record.paymentReference,
        paidAt: record.paidAt,
        remarks: record.remarks,
      },
    });

    const folder = `salary-slips/${actor.companyId}/${record.year}-${String(record.month).padStart(2, '0')}`;
    const uploaded = slipKey
      ? await storageService.replaceFile(
          slipKey,
          {
            folder,
            buffer: pdfBuffer,
            mimeType: 'application/pdf',
            extension: '.pdf',
            originalName: filename,
          },
          slipDriver ?? undefined,
        )
      : await storageService.uploadFile({
          folder,
          buffer: pdfBuffer,
          mimeType: 'application/pdf',
          extension: '.pdf',
          originalName: filename,
        });

    slipKey = uploaded.key;
    slipDriver = uploaded.driver;

    await prisma.$transaction(async (tx) => {
      await tx.payrollRecord.update({
        where: { id: record.id },
        data: {
          salarySlipKey: slipKey,
          salarySlipDriver: slipDriver,
          salarySlipGeneratedAt: new Date(),
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'SALARY_SLIP_GENERATED',
        entityType: 'PAYROLL_RECORD',
        entityId: record.id,
        metadata: {
          employeeId: record.employeeId,
          employeeCode: record.employee.employeeCode,
          year: record.year,
          month: record.month,
          storageKey: slipKey,
          storageDriver: slipDriver,
        },
        context,
      });
    });
  }

  if (options.delivery === 'url') {
    const signed = await storageService.getSignedUrl(
      slipKey!,
      {
        expiresInSeconds: options.expiresInSeconds,
        downloadFilename: filename,
        contentType: 'application/pdf',
        disposition: 'attachment',
        localFallbackUrl: `/api/hr/payroll/records/${record.id}/salary-slip`,
      },
      slipDriver ?? undefined,
    );

    await recordAuditLog(prisma, {
      actorId: actor.userId,
      action: 'SALARY_SLIP_DOWNLOADED',
      entityType: 'PAYROLL_RECORD',
      entityId: record.id,
      metadata: {
        employeeId: record.employeeId,
        employeeCode: record.employee.employeeCode,
        year: record.year,
        month: record.month,
        delivery: 'url',
        driver: signed.driver,
        expiresInSeconds: signed.expiresInSeconds,
      },
      context,
    });

    return {
      mode: 'url' as const,
      payrollRecordId: record.id,
      fileName: filename,
      mimeType: 'application/pdf',
      downloadUrl: signed.url,
      expiresInSeconds: signed.expiresInSeconds,
      storageDriver: signed.driver,
    };
  }

  if (!pdfBuffer) {
    const stored = await storageService.getFile(slipKey!, slipDriver ?? undefined);
    pdfBuffer = stored.buffer;
  }

  await recordAuditLog(prisma, {
    actorId: actor.userId,
    action: 'SALARY_SLIP_DOWNLOADED',
    entityType: 'PAYROLL_RECORD',
    entityId: record.id,
    metadata: {
      employeeId: record.employeeId,
      employeeCode: record.employee.employeeCode,
      year: record.year,
      month: record.month,
      delivery: 'stream',
      driver: slipDriver,
    },
    context,
  });

  return {
    mode: 'stream' as const,
    buffer: pdfBuffer,
    contentType: 'application/pdf',
    filename,
  };
}

export async function getBranchWisePayrollReport(
  prisma: PrismaClient,
  actor: AuthContext,
  query: { year: number; month: number; branchId?: string },
) {
  await ensureHrBootstrap(prisma, actor.companyId);

  const scope = await resolveActorBranchOrDepartmentScope(prisma, actor, {
    moduleCode: HR_MODULE_CODES.PAYROLL,
    action: 'READ',
    requestedBranchId: query.branchId,
  });

  const records = await prisma.payrollRecord.findMany({
    where: {
      companyId: actor.companyId,
      year: query.year,
      month: query.month,
      ...(scope.branchIds !== null ? { branchId: { in: scope.branchIds } } : {}),
      ...(scope.departmentIds !== null ? { departmentId: { in: scope.departmentIds } } : {}),
    },
    include: {
      ...(hasPrismaModel(prisma, 'branch')
        ? { branch: { select: { id: true, branchCode: true, name: true, city: true, state: true } } }
        : {}),
    },
  });

  const grouped = new Map<
    string,
    {
      branchId: string | null;
      branchCode: string | null;
      branchName: string;
      employeeCount: number;
      totalGrossSalary: number;
      totalDeductions: number;
      totalNetSalary: number;
      statusBreakdown: Record<string, number>;
    }
  >();

  for (const rec of records as any[]) {
    const key = rec.branchId ?? 'UNASSIGNED';
    let entry = grouped.get(key);
    if (!entry) {
      entry = {
        branchId: rec.branchId ?? null,
        branchCode: rec.branch?.branchCode ?? null,
        branchName: rec.branch?.name ?? 'Unassigned / Company-level',
        employeeCount: 0,
        totalGrossSalary: 0,
        totalDeductions: 0,
        totalNetSalary: 0,
        statusBreakdown: {},
      };
      grouped.set(key, entry);
    }
    entry.employeeCount += 1;
    entry.totalGrossSalary = roundMoney(entry.totalGrossSalary + toMoney(rec.grossSalary));
    entry.totalDeductions = roundMoney(entry.totalDeductions + toMoney(rec.totalDeductions));
    entry.totalNetSalary = roundMoney(entry.totalNetSalary + toMoney(rec.netSalary));
    entry.statusBreakdown[rec.status] = (entry.statusBreakdown[rec.status] ?? 0) + 1;
  }

  return {
    year: query.year,
    month: query.month,
    items: Array.from(grouped.values()).sort((a, b) =>
      (a.branchCode ?? 'ZZZ').localeCompare(b.branchCode ?? 'ZZZ'),
    ),
  };
}
