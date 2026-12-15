import {
  Prisma,
  PrismaClient,
  WorkflowApproverType,
  WorkflowBranchScope,
} from '@prisma/client';
import { AuthContext } from '../../middleware/auth.middleware';
import { recordAuditLog, RequestContext } from '../../services/audit.service';
import { ensureSystemModulesBootstrap, SYSTEM_MODULE_CODES } from '../../services/module-registry.service';
import { hasFullCompanyAuthority } from '../../services/permission.service';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors';
import {
  CreateWorkflowInput,
  ReplaceWorkflowStepsInput,
  UpdateWorkflowInput,
  WorkflowStepInput,
} from './workflow.validation';

async function allocateNextWorkflowCode(
  tx: Prisma.TransactionClient,
  companyId: string,
): Promise<string> {
  const existing = await tx.workflow.findMany({
    where: {
      companyId,
      workflowCode: { startsWith: 'WF-' },
    },
    select: { workflowCode: true },
  });
  let maxNum = 0;
  for (const row of existing) {
    const match = /^WF-(\d+)$/i.exec(row.workflowCode);
    if (match) {
      const n = Number(match[1]);
      if (n > maxNum) maxNum = n;
    }
  }
  return `WF-${String(maxNum + 1).padStart(4, '0')}`;
}

function assertWorkflowAdminAuthority(actor: AuthContext): void {
  if (!hasFullCompanyAuthority(actor)) {
    throw new ForbiddenError(
      'Only Super Admin or unrestricted Admin can configure approval workflows',
      'WORKFLOW_ADMIN_REQUIRED',
    );
  }
}

async function validateWorkflowScopeAndSteps(
  tx: Prisma.TransactionClient,
  companyId: string,
  params: {
    branchId?: string | null;
    departmentId?: string | null;
    steps: WorkflowStepInput[];
  },
): Promise<void> {
  if (params.branchId) {
    const branch = await tx.branch.findFirst({
      where: { id: params.branchId, companyId, isActive: true },
      select: { id: true },
    });
    if (!branch) {
      throw new NotFoundError('Applicable active branch not found', 'BRANCH_NOT_FOUND');
    }
  }

  if (params.departmentId) {
    const dept = await tx.department.findFirst({
      where: { id: params.departmentId, companyId, isActive: true },
      select: { id: true },
    });
    if (!dept) {
      throw new NotFoundError('Applicable active department not found', 'DEPARTMENT_NOT_FOUND');
    }
  }

  if (!params.steps || params.steps.length === 0) {
    throw new ValidationError('Workflow must have at least one approval step', 'WORKFLOW_STEPS_REQUIRED');
  }

  if (!params.steps.some((s) => s.isMandatory !== false)) {
    throw new ValidationError(
      'Workflow must contain at least one mandatory approval step',
      'MANDATORY_STEP_REQUIRED',
    );
  }

  // Prevent duplicate step configurations on the same stepNumber and validate sequential levels
  const seenKeys = new Set<string>();
  const stepNumbers = Array.from(new Set(params.steps.map((s) => s.stepNumber))).sort((a, b) => a - b);
  if (stepNumbers[0] !== 1) {
    throw new ValidationError('Workflow steps must start from stepNumber 1', 'INVALID_STEP_NUMBER');
  }
  for (let i = 1; i < stepNumbers.length; i += 1) {
    if (stepNumbers[i] !== stepNumbers[i - 1] + 1) {
      throw new ValidationError(
        `Workflow step numbers must be contiguous (missing step ${stepNumbers[i - 1] + 1})`,
        'NON_CONTIGUOUS_STEP_NUMBER',
      );
    }
  }

  for (const step of params.steps) {
    const dedupeKey = `${step.stepNumber}:${step.approverType}:${step.assignedEmployeeId ?? ''}:${step.assignedRoleId ?? ''}:${step.assignedDepartmentId ?? ''}:${step.specificBranchId ?? ''}`;
    if (seenKeys.has(dedupeKey)) {
      throw new ValidationError(
        `Duplicate approver rule detected in step ${step.stepNumber}`,
        'DUPLICATE_WORKFLOW_STEP_APPROVER',
      );
    }
    seenKeys.add(dedupeKey);

    if (step.approverType === WorkflowApproverType.SPECIFIC_EMPLOYEE) {
      if (!step.assignedEmployeeId) {
        throw new ValidationError(
          `Step "${step.stepName}" requires assignedEmployeeId for SPECIFIC_EMPLOYEE approver type`,
          'APPROVER_EMPLOYEE_REQUIRED',
        );
      }
      const emp = await tx.employee.findFirst({
        where: { id: step.assignedEmployeeId, companyId },
        include: { user: { select: { isActive: true } } },
      });
      if (!emp || !emp.user.isActive) {
        throw new NotFoundError(
          `Assigned active employee not found for step "${step.stepName}"`,
          'EMPLOYEE_NOT_FOUND',
        );
      }
    }

    if (step.approverType === WorkflowApproverType.ROLE) {
      if (!step.assignedRoleId) {
        throw new ValidationError(
          `Step "${step.stepName}" requires assignedRoleId for ROLE approver type`,
          'APPROVER_ROLE_REQUIRED',
        );
      }
      const role = await tx.role.findFirst({
        where: { id: step.assignedRoleId, companyId, isActive: true },
        select: { id: true },
      });
      if (!role) {
        throw new NotFoundError(
          `Assigned active role not found for step "${step.stepName}"`,
          'ROLE_NOT_FOUND',
        );
      }
    }

    if (step.assignedDepartmentId) {
      const dept = await tx.department.findFirst({
        where: { id: step.assignedDepartmentId, companyId, isActive: true },
        select: { id: true },
      });
      if (!dept) {
        throw new NotFoundError('Assigned department not found', 'DEPARTMENT_NOT_FOUND');
      }
    }

    if (step.branchScope === WorkflowBranchScope.SPECIFIC_BRANCH) {
      if (!step.specificBranchId) {
        throw new ValidationError(
          `Step "${step.stepName}" requires specificBranchId when branchScope is SPECIFIC_BRANCH`,
          'SPECIFIC_BRANCH_REQUIRED',
        );
      }
      const branch = await tx.branch.findFirst({
        where: { id: step.specificBranchId, companyId, isActive: true },
        select: { id: true },
      });
      if (!branch) {
        throw new NotFoundError('Specific branch not found', 'BRANCH_NOT_FOUND');
      }
    }
  }
}

export async function createWorkflow(
  prisma: PrismaClient,
  actor: AuthContext,
  input: CreateWorkflowInput,
  context?: RequestContext,
) {
  assertWorkflowAdminAuthority(actor);
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  try {
    return await prisma.$transaction(async (tx) => {
      await validateWorkflowScopeAndSteps(tx, actor.companyId, {
        branchId: input.branchId,
        departmentId: input.departmentId,
        steps: input.steps,
      });

      const workflowCode =
        input.workflowCode ?? (await allocateNextWorkflowCode(tx, actor.companyId));

      const workflow = await tx.workflow.create({
        data: {
          companyId: actor.companyId,
          workflowCode,
          name: input.name,
          description: input.description ?? null,
          applicableModule: input.applicableModule,
          applicableFeature: input.applicableFeature ?? null,
          applicableAction: input.applicableAction ?? null,
          requestType: input.requestType,
          branchId: input.branchId ?? null,
          departmentId: input.departmentId ?? null,
          currentVersion: 1,
          isActive: input.isActive,
          createdById: actor.userId,
          updatedById: actor.userId,
        },
      });

      const version = await tx.workflowVersion.create({
        data: {
          companyId: actor.companyId,
          workflowId: workflow.id,
          versionNumber: 1,
          isActive: true,
          snapshotDescription: 'Initial workflow configuration',
          createdById: actor.userId,
        },
      });

      await tx.workflowStep.createMany({
        data: input.steps.map((s) => ({
          companyId: actor.companyId,
          workflowVersionId: version.id,
          stepNumber: s.stepNumber,
          executionMode: s.executionMode,
          stepName: s.stepName,
          approverType: s.approverType,
          assignedRoleId: s.assignedRoleId ?? null,
          assignedEmployeeId: s.assignedEmployeeId ?? null,
          assignedDepartmentId: s.assignedDepartmentId ?? null,
          branchScope: s.branchScope,
          specificBranchId: s.specificBranchId ?? null,
          approvalDeadlineHours: s.approvalDeadlineHours ?? null,
          escalationDelayHours: s.escalationDelayHours ?? null,
          escalationTargetType: s.escalationTargetType ?? null,
          maxEscalationAttempts: s.maxEscalationAttempts,
          isMandatory: s.isMandatory,
        })),
      });

      const hydrated = await tx.workflow.findUnique({
        where: { id: workflow.id },
        include: {
          branch: { select: { id: true, branchCode: true, name: true } },
          department: { select: { id: true, name: true, code: true } },
          versions: {
            orderBy: { versionNumber: 'desc' },
            include: {
              steps: { orderBy: [{ stepNumber: 'asc' }, { createdAt: 'asc' }] },
            },
          },
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'WORKFLOW_CREATED',
        entityType: SYSTEM_MODULE_CODES.WORKFLOW_CONFIGURATION,
        entityId: workflow.id,
        metadata: {
          workflowCode: workflow.workflowCode,
          applicableModule: workflow.applicableModule,
          requestType: workflow.requestType,
          branchId: workflow.branchId,
          departmentId: workflow.departmentId,
          stepCount: input.steps.length,
        },
        context,
      });

      return hydrated!;
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictError('Workflow code already exists in this company', 'DUPLICATE_WORKFLOW_CODE');
    }
    throw error;
  }
}

export async function listWorkflows(
  prisma: PrismaClient,
  actor: AuthContext,
  query: {
    page: number;
    limit: number;
    search?: string;
    applicableModule?: string;
    requestType?: string;
    branchId?: string;
    departmentId?: string;
    isActive?: boolean;
  },
) {
  const skip = (query.page - 1) * query.limit;
  const where: Prisma.WorkflowWhereInput = {
    companyId: actor.companyId,
    ...(query.applicableModule
      ? { applicableModule: { equals: query.applicableModule, mode: 'insensitive' } }
      : {}),
    ...(query.requestType
      ? { requestType: { equals: query.requestType, mode: 'insensitive' } }
      : {}),
    ...(query.branchId ? { branchId: query.branchId } : {}),
    ...(query.departmentId ? { departmentId: query.departmentId } : {}),
    ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
    ...(query.search
      ? {
          OR: [
            { name: { contains: query.search, mode: 'insensitive' } },
            { workflowCode: { contains: query.search, mode: 'insensitive' } },
            { requestType: { contains: query.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  const [total, items] = await prisma.$transaction([
    prisma.workflow.count({ where }),
    prisma.workflow.findMany({
      where,
      include: {
        branch: { select: { id: true, branchCode: true, name: true } },
        department: { select: { id: true, name: true, code: true } },
        versions: {
          where: { isActive: true },
          orderBy: { versionNumber: 'desc' },
          take: 1,
          include: {
            steps: { orderBy: [{ stepNumber: 'asc' }, { createdAt: 'asc' }] },
          },
        },
      },
      orderBy: [{ isActive: 'desc' }, { updatedAt: 'desc' }],
      skip,
      take: query.limit,
    }),
  ]);

  return {
    items,
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function getWorkflowById(
  prisma: PrismaClient,
  actor: AuthContext,
  workflowId: string,
) {
  const workflow = await prisma.workflow.findFirst({
    where: { id: workflowId, companyId: actor.companyId },
    include: {
      branch: { select: { id: true, branchCode: true, name: true } },
      department: { select: { id: true, name: true, code: true } },
      versions: {
        orderBy: { versionNumber: 'desc' },
        include: {
          steps: {
            orderBy: [{ stepNumber: 'asc' }, { createdAt: 'asc' }],
            include: {
              assignedRole: { select: { id: true, name: true, code: true } },
              assignedEmployee: {
                select: { id: true, employeeCode: true, user: { select: { name: true, email: true } } },
              },
              assignedDepartment: { select: { id: true, name: true, code: true } },
              specificBranch: { select: { id: true, branchCode: true, name: true } },
            },
          },
        },
      },
    },
  });

  if (!workflow) {
    throw new NotFoundError('Workflow not found', 'WORKFLOW_NOT_FOUND');
  }
  return workflow;
}

export async function updateWorkflow(
  prisma: PrismaClient,
  actor: AuthContext,
  workflowId: string,
  input: UpdateWorkflowInput,
  context?: RequestContext,
) {
  assertWorkflowAdminAuthority(actor);

  const existing = await prisma.workflow.findFirst({
    where: { id: workflowId, companyId: actor.companyId },
  });
  if (!existing) {
    throw new NotFoundError('Workflow not found', 'WORKFLOW_NOT_FOUND');
  }

  return prisma.$transaction(async (tx) => {
    if (input.branchId) {
      const b = await tx.branch.findFirst({
        where: { id: input.branchId, companyId: actor.companyId, isActive: true },
        select: { id: true },
      });
      if (!b) throw new NotFoundError('Branch not found', 'BRANCH_NOT_FOUND');
    }
    if (input.departmentId) {
      const d = await tx.department.findFirst({
        where: { id: input.departmentId, companyId: actor.companyId, isActive: true },
        select: { id: true },
      });
      if (!d) throw new NotFoundError('Department not found', 'DEPARTMENT_NOT_FOUND');
    }

    const updated = await tx.workflow.update({
      where: { id: existing.id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.applicableFeature !== undefined ? { applicableFeature: input.applicableFeature } : {}),
        ...(input.applicableAction !== undefined ? { applicableAction: input.applicableAction } : {}),
        ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
        ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        updatedById: actor.userId,
      },
      include: {
        branch: { select: { id: true, branchCode: true, name: true } },
        department: { select: { id: true, name: true, code: true } },
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'WORKFLOW_UPDATED',
      entityType: SYSTEM_MODULE_CODES.WORKFLOW_CONFIGURATION,
      entityId: updated.id,
      metadata: {
        workflowCode: updated.workflowCode,
        changes: Object.keys(input),
      },
      context,
    });

    return updated;
  });
}

export async function toggleWorkflowStatus(
  prisma: PrismaClient,
  actor: AuthContext,
  workflowId: string,
  isActive: boolean,
  context?: RequestContext,
) {
  return updateWorkflow(prisma, actor, workflowId, { isActive }, context);
}

export async function getWorkflowSteps(
  prisma: PrismaClient,
  actor: AuthContext,
  workflowId: string,
) {
  const workflow = await prisma.workflow.findFirst({
    where: { id: workflowId, companyId: actor.companyId },
    select: { id: true, workflowCode: true, name: true, currentVersion: true },
  });
  if (!workflow) {
    throw new NotFoundError('Workflow not found', 'WORKFLOW_NOT_FOUND');
  }

  const version = await prisma.workflowVersion.findFirst({
    where: { workflowId: workflow.id, versionNumber: workflow.currentVersion },
    include: {
      steps: {
        orderBy: [{ stepNumber: 'asc' }, { createdAt: 'asc' }],
        include: {
          assignedRole: { select: { id: true, name: true, code: true } },
          assignedEmployee: {
            select: { id: true, employeeCode: true, user: { select: { name: true, email: true } } },
          },
          assignedDepartment: { select: { id: true, name: true, code: true } },
          specificBranch: { select: { id: true, branchCode: true, name: true } },
        },
      },
    },
  });

  return {
    workflow,
    versionNumber: version?.versionNumber ?? workflow.currentVersion,
    steps: version?.steps ?? [],
  };
}

/**
 * Replaces workflow steps by minting a NEW immutable WorkflowVersion.
 * Existing in-progress ApprovalRequest records stay pinned to their original versionNumber.
 */
export async function replaceWorkflowSteps(
  prisma: PrismaClient,
  actor: AuthContext,
  workflowId: string,
  input: ReplaceWorkflowStepsInput,
  context?: RequestContext,
) {
  assertWorkflowAdminAuthority(actor);

  const existing = await prisma.workflow.findFirst({
    where: { id: workflowId, companyId: actor.companyId },
  });
  if (!existing) {
    throw new NotFoundError('Workflow not found', 'WORKFLOW_NOT_FOUND');
  }

  return prisma.$transaction(async (tx) => {
    await validateWorkflowScopeAndSteps(tx, actor.companyId, {
      steps: input.steps,
    });

    const nextVersionNumber = existing.currentVersion + 1;

    await tx.workflowVersion.updateMany({
      where: { workflowId: existing.id, isActive: true },
      data: { isActive: false },
    });

    const version = await tx.workflowVersion.create({
      data: {
        companyId: actor.companyId,
        workflowId: existing.id,
        versionNumber: nextVersionNumber,
        isActive: true,
        snapshotDescription: input.snapshotDescription ?? `Updated to version ${nextVersionNumber}`,
        createdById: actor.userId,
      },
    });

    await tx.workflowStep.createMany({
      data: input.steps.map((s) => ({
        companyId: actor.companyId,
        workflowVersionId: version.id,
        stepNumber: s.stepNumber,
        executionMode: s.executionMode,
        stepName: s.stepName,
        approverType: s.approverType,
        assignedRoleId: s.assignedRoleId ?? null,
        assignedEmployeeId: s.assignedEmployeeId ?? null,
        assignedDepartmentId: s.assignedDepartmentId ?? null,
        branchScope: s.branchScope,
        specificBranchId: s.specificBranchId ?? null,
        approvalDeadlineHours: s.approvalDeadlineHours ?? null,
        escalationDelayHours: s.escalationDelayHours ?? null,
        escalationTargetType: s.escalationTargetType ?? null,
        maxEscalationAttempts: s.maxEscalationAttempts,
        isMandatory: s.isMandatory,
      })),
    });

    await tx.workflow.update({
      where: { id: existing.id },
      data: {
        currentVersion: nextVersionNumber,
        updatedById: actor.userId,
      },
    });

    const hydratedVersion = await tx.workflowVersion.findUnique({
      where: { id: version.id },
      include: {
        steps: { orderBy: [{ stepNumber: 'asc' }, { createdAt: 'asc' }] },
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: 'WORKFLOW_VERSION_CREATED',
      entityType: SYSTEM_MODULE_CODES.WORKFLOW_CONFIGURATION,
      entityId: existing.id,
      metadata: {
        workflowCode: existing.workflowCode,
        previousVersion: existing.currentVersion,
        newVersion: nextVersionNumber,
        stepCount: input.steps.length,
      },
      context,
    });

    return {
      workflowId: existing.id,
      workflowCode: existing.workflowCode,
      currentVersion: nextVersionNumber,
      version: hydratedVersion!,
    };
  });
}

export async function findMatchingActiveWorkflow(
  db: PrismaClient | Prisma.TransactionClient,
  params: {
    companyId: string;
    applicableModule: string;
    requestType: string;
    branchId?: string | null;
    departmentId?: string | null;
  },
) {
  const candidates = await db.workflow.findMany({
    where: {
      companyId: params.companyId,
      applicableModule: { equals: params.applicableModule, mode: 'insensitive' },
      requestType: { equals: params.requestType, mode: 'insensitive' },
      isActive: true,
      OR: [
        ...(params.branchId ? [{ branchId: params.branchId }] : []),
        { branchId: null },
      ],
    },
    include: {
      versions: {
        where: { isActive: true },
        orderBy: { versionNumber: 'desc' },
        take: 1,
        include: {
          steps: { orderBy: [{ stepNumber: 'asc' }, { createdAt: 'asc' }] },
        },
      },
    },
    orderBy: { updatedAt: 'desc' },
  });

  const filtered = candidates.filter((w) => {
    const branchMatch = w.branchId === null || w.branchId === params.branchId;
    const deptMatch = w.departmentId === null || w.departmentId === params.departmentId;
    return branchMatch && deptMatch && w.versions.length > 0 && w.versions[0].steps.length > 0;
  });

  if (filtered.length === 0) return null;

  filtered.sort((a, b) => {
    const score = (w: (typeof filtered)[number]) =>
      (w.branchId && w.branchId === params.branchId ? 2 : 0) +
      (w.departmentId && w.departmentId === params.departmentId ? 1 : 0);
    return score(b) - score(a);
  });

  return filtered[0];
}
