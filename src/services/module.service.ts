import { Module, Prisma, PrismaClient } from '@prisma/client';
import { AuthContext } from '../middleware/auth.middleware';
import { ConflictError, ForbiddenError, NotFoundError } from '../utils/errors';
import { CreateModuleInput, UpdateModuleInput } from '../utils/validation';
import { recordAuditLog, RequestContext } from './audit.service';
import { ensureSystemModulesBootstrap } from './module-registry.service';
import { hasFullCompanyAuthority, hasPrismaModel } from './permission.service';

export interface ModuleFeatureSummary {
  id: string;
  code: string;
  name: string;
  description: string | null;
  isActive: boolean;
}

export interface ModuleSummary {
  id: string;
  companyId: string;
  code: string;
  name: string;
  description: string | null;
  isActive: boolean;
  features?: ModuleFeatureSummary[];
  createdById: string | null;
  updatedById: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ListModulesParams {
  page: number;
  limit: number;
  search?: string;
  isActive?: boolean;
}

export function toModuleSummary(
  mod: Module & { features?: ModuleFeatureSummary[] },
): ModuleSummary {
  return {
    id: mod.id,
    companyId: mod.companyId,
    code: mod.code,
    name: mod.name,
    description: mod.description,
    isActive: mod.isActive,
    ...(mod.features !== undefined ? { features: mod.features } : {}),
    createdById: mod.createdById,
    updatedById: mod.updatedById,
    createdAt: mod.createdAt,
    updatedAt: mod.updatedAt,
  };
}

function assertModuleManager(actor: AuthContext): void {
  if (!hasFullCompanyAuthority(actor)) {
    throw new ForbiddenError(
      'Only Super Admin or unrestricted Admin can manage ERP modules',
      'INSUFFICIENT_ROLE',
    );
  }
}

async function ensureModuleUnique(
  tx: Prisma.TransactionClient,
  companyId: string,
  code?: string,
  name?: string,
  excludeModuleId?: string,
): Promise<void> {
  if (code !== undefined) {
    const conflictByCode = await tx.module.findFirst({
      where: {
        companyId,
        code: { equals: code, mode: 'insensitive' },
        ...(excludeModuleId ? { id: { not: excludeModuleId } } : {}),
      },
      select: { id: true },
    });
    if (conflictByCode) {
      throw new ConflictError(`Module code "${code}" is already in use`, 'DUPLICATE_MODULE');
    }
  }

  if (name !== undefined) {
    const conflictByName = await tx.module.findFirst({
      where: {
        companyId,
        name: { equals: name, mode: 'insensitive' },
        ...(excludeModuleId ? { id: { not: excludeModuleId } } : {}),
      },
      select: { id: true },
    });
    if (conflictByName) {
      throw new ConflictError(`Module "${name}" already exists`, 'DUPLICATE_MODULE');
    }
  }
}

export async function createModule(
  prisma: PrismaClient,
  actor: AuthContext,
  input: CreateModuleInput,
  context?: RequestContext,
): Promise<ModuleSummary> {
  assertModuleManager(actor);

  try {
    const created = await prisma.$transaction(async (tx) => {
      await ensureModuleUnique(tx, actor.companyId, input.code, input.name);

      const mod = await tx.module.create({
        data: {
          companyId: actor.companyId,
          code: input.code,
          name: input.name,
          description: input.description ?? null,
          isActive: true,
          createdById: actor.userId,
          updatedById: actor.userId,
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'MODULE_CREATED',
        entityType: 'MODULE',
        entityId: mod.id,
        metadata: {
          code: mod.code,
          name: mod.name,
          description: mod.description,
          companyId: mod.companyId,
        },
        context,
      });

      return mod;
    });

    return toModuleSummary(created);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictError('Module with this code or name already exists', 'DUPLICATE_MODULE');
    }
    throw error;
  }
}

export async function listModules(
  prisma: PrismaClient,
  actor: AuthContext,
  params: ListModulesParams,
): Promise<{
  items: ModuleSummary[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}> {
  const where: Prisma.ModuleWhereInput = {
    companyId: actor.companyId,
    ...(params.isActive !== undefined ? { isActive: params.isActive } : {}),
    ...(params.search
      ? {
          OR: [
            { code: { contains: params.search, mode: 'insensitive' } },
            { name: { contains: params.search, mode: 'insensitive' } },
            { description: { contains: params.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  const hasFeatures = hasPrismaModel(prisma, 'moduleFeature');
  if (hasFeatures) {
    await ensureSystemModulesBootstrap(prisma, actor.companyId);
  }

  const skip = (params.page - 1) * params.limit;
  const [total, modules] = await Promise.all([
    prisma.module.count({ where }),
    prisma.module.findMany({
      where,
      ...(hasFeatures
        ? {
            include: {
              features: {
                where: { isActive: true },
                orderBy: { code: 'asc' },
                select: {
                  id: true,
                  code: true,
                  name: true,
                  description: true,
                  isActive: true,
                },
              },
            },
          }
        : {}),
      orderBy: { name: 'asc' },
      skip,
      take: params.limit,
    }),
  ]);

  return {
    items: modules.map(toModuleSummary),
    pagination: {
      page: params.page,
      limit: params.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / params.limit)),
    },
  };
}

export async function getModuleById(
  prisma: PrismaClient,
  actor: AuthContext,
  moduleId: string,
): Promise<ModuleSummary> {
  const hasFeatures = hasPrismaModel(prisma, 'moduleFeature');
  const mod = await prisma.module.findFirst({
    where: {
      id: moduleId,
      companyId: actor.companyId,
    },
    ...(hasFeatures
      ? {
          include: {
            features: {
              orderBy: { code: 'asc' },
              select: {
                id: true,
                code: true,
                name: true,
                description: true,
                isActive: true,
              },
            },
          },
        }
      : {}),
  });

  if (!mod) {
    throw new NotFoundError('Module not found', 'MODULE_NOT_FOUND');
  }

  return toModuleSummary(mod);
}

export async function updateModule(
  prisma: PrismaClient,
  actor: AuthContext,
  moduleId: string,
  input: UpdateModuleInput,
  context?: RequestContext,
): Promise<ModuleSummary> {
  assertModuleManager(actor);

  const existing = await prisma.module.findFirst({
    where: { id: moduleId, companyId: actor.companyId },
  });

  if (!existing) {
    throw new NotFoundError('Module not found', 'MODULE_NOT_FOUND');
  }

  try {
    const updated = await prisma.$transaction(async (tx) => {
      await ensureModuleUnique(tx, actor.companyId, input.code, input.name, existing.id);

      const mod = await tx.module.update({
        where: { id: existing.id },
        data: {
          ...(input.code !== undefined ? { code: input.code } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
          updatedById: actor.userId,
        },
      });

      await recordAuditLog(tx, {
        actorId: actor.userId,
        action: 'MODULE_UPDATED',
        entityType: 'MODULE',
        entityId: mod.id,
        metadata: {
          changes: Object.keys(input),
          previous: {
            code: existing.code,
            name: existing.name,
            description: existing.description,
            isActive: existing.isActive,
          },
          current: {
            code: mod.code,
            name: mod.name,
            description: mod.description,
            isActive: mod.isActive,
          },
        },
        context,
      });

      return mod;
    });

    return toModuleSummary(updated);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictError('Module with this code or name already exists', 'DUPLICATE_MODULE');
    }
    throw error;
  }
}

export async function setModuleActiveStatus(
  prisma: PrismaClient,
  actor: AuthContext,
  moduleId: string,
  isActive: boolean,
  context?: RequestContext,
): Promise<ModuleSummary> {
  assertModuleManager(actor);

  const existing = await prisma.module.findFirst({
    where: { id: moduleId, companyId: actor.companyId },
  });

  if (!existing) {
    throw new NotFoundError('Module not found', 'MODULE_NOT_FOUND');
  }

  const updated = await prisma.$transaction(async (tx) => {
    const mod = await tx.module.update({
      where: { id: existing.id },
      data: {
        isActive,
        updatedById: actor.userId,
      },
    });

    await recordAuditLog(tx, {
      actorId: actor.userId,
      action: isActive ? 'MODULE_ACTIVATED' : 'MODULE_DEACTIVATED',
      entityType: 'MODULE',
      entityId: mod.id,
      metadata: {
        code: mod.code,
        name: mod.name,
        previousIsActive: existing.isActive,
        isActive: mod.isActive,
      },
      context,
    });

    return mod;
  });

  return toModuleSummary(updated);
}
