import { Prisma, PrismaClient } from '@prisma/client';
import { AuthContext } from '../../middleware/auth.middleware';
import { SYSTEM_MODULE_CODES } from '../../services/module-registry.service';
import {
  hasFullCompanyAuthority,
  PermissionAction,
  resolveActorBranchOrDepartmentScope,
} from '../../services/permission.service';

export const DEFAULT_CANDIDATE_SOURCES = [
  { code: 'EMPLOYEE_REFERRAL', name: 'Employee Referral', description: 'Referred by an existing employee' },
  { code: 'JOB_PORTAL', name: 'Job Portal', description: 'External recruitment job board' },
  { code: 'COMPANY_WEBSITE', name: 'Company Website', description: 'Careers portal submission' },
  { code: 'WALK_IN', name: 'Walk-in', description: 'In-person clinic walk-in application' },
  { code: 'LINKEDIN', name: 'LinkedIn', description: 'LinkedIn job posting or outreach' },
  { code: 'RECRUITMENT_AGENCY', name: 'Recruitment Agency', description: 'External staffing partner' },
  { code: 'DIRECT_APPLICATION', name: 'Direct Application', description: 'Direct email or manual entry' },
];

export const RECRUITMENT_FEATURES = {
  DASHBOARD: 'RECRUITMENT_DASHBOARD',
  VACANCY: 'VACANCY_MANAGEMENT',
  CANDIDATE: 'CANDIDATE_MANAGEMENT',
  CANDIDATE_DOCS: 'CANDIDATE_DOCUMENTS',
  APPLICATION: 'APPLICATION_MANAGEMENT',
  SCREENING: 'CANDIDATE_SCREENING',
  INTERVIEW_SCHEDULING: 'INTERVIEW_SCHEDULING',
  INTERVIEW_FEEDBACK: 'INTERVIEW_FEEDBACK',
  SELECTION: 'CANDIDATE_SELECTION',
  OFFER: 'OFFER_LETTER_MANAGEMENT',
  CONVERSION: 'CANDIDATE_CONVERSION',
  REPORTS: 'RECRUITMENT_REPORTS',
} as const;

export async function ensureDefaultCandidateSources(
  prisma: PrismaClient,
  companyId: string,
): Promise<void> {
  for (const src of DEFAULT_CANDIDATE_SOURCES) {
    await prisma.candidateSource.upsert({
      where: { companyId_code: { companyId, code: src.code } },
      update: {},
      create: {
        companyId,
        code: src.code,
        name: src.name,
        description: src.description,
        isActive: true,
      },
    });
  }
}

async function allocateSequence(
  tx: Prisma.TransactionClient,
  tableName: 'vacancy_sequences' | 'candidate_sequences' | 'application_sequences' | 'offer_sequences',
  companyId: string,
  prefix: string,
): Promise<string> {
  const rows = await tx.$queryRawUnsafe<Array<{ last_value: number | bigint }>>(
    `
    INSERT INTO "${tableName}" ("company_id", "last_value", "updated_at")
    VALUES ($1::uuid, 1, NOW())
    ON CONFLICT ("company_id")
    DO UPDATE SET
      "last_value" = "${tableName}"."last_value" + 1,
      "updated_at" = NOW()
    RETURNING "last_value"
    `,
    companyId,
  );
  const val = Number(rows[0]?.last_value ?? 1);
  return `${prefix}-${String(val).padStart(4, '0')}`;
}

export const allocateNextVacancyCode = (tx: Prisma.TransactionClient, companyId: string) =>
  allocateSequence(tx, 'vacancy_sequences', companyId, 'VAC');

export const allocateNextCandidateCode = (tx: Prisma.TransactionClient, companyId: string) =>
  allocateSequence(tx, 'candidate_sequences', companyId, 'CAN');

export const allocateNextApplicationCode = (tx: Prisma.TransactionClient, companyId: string) =>
  allocateSequence(tx, 'application_sequences', companyId, 'APP');

export const allocateNextOfferNumber = (tx: Prisma.TransactionClient, companyId: string) =>
  allocateSequence(tx, 'offer_sequences', companyId, 'OFR');

export function normalizeCandidateEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function normalizeCandidateMobile(mobile: string): string {
  const trimmed = mobile.trim();
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (hasPlus) {
    return `+${digits}`;
  }
  return digits;
}

export async function assertRecruitmentFeaturePermission(
  prisma: PrismaClient,
  actor: AuthContext,
  featureCode: string,
  action: PermissionAction,
  scope?: { branchId?: string | null; departmentId?: string | null },
): Promise<void> {
  if (hasFullCompanyAuthority(actor)) return;

  await resolveActorBranchOrDepartmentScope(prisma, actor, {
    moduleCode: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
    action,
    featureCode,
    candidateBranchIds: scope?.branchId ? [scope.branchId] : undefined,
    candidateDepartmentIds: scope?.departmentId ? [scope.departmentId] : undefined,
  });
}

export async function resolveRecruitmentReadScope(
  prisma: PrismaClient,
  actor: AuthContext,
  featureCode: string,
  requestedBranchId?: string,
  requestedDepartmentId?: string,
  action: PermissionAction = 'READ',
) {
  return resolveActorBranchOrDepartmentScope(prisma, actor, {
    moduleCode: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
    action,
    featureCode,
    requestedBranchId,
    requestedDepartmentId,
  });
}

export async function canViewRecruitmentSalary(
  prisma: PrismaClient,
  actor: AuthContext,
  branchId?: string | null,
  departmentId?: string | null,
): Promise<boolean> {
  if (hasFullCompanyAuthority(actor)) return true;
  try {
    await assertRecruitmentFeaturePermission(
      prisma,
      actor,
      RECRUITMENT_FEATURES.OFFER,
      'READ',
      { branchId, departmentId },
    );
    return true;
  } catch {
    try {
      await assertRecruitmentFeaturePermission(
        prisma,
        actor,
        RECRUITMENT_FEATURES.REPORTS,
        'READ',
        { branchId, departmentId },
      );
      return true;
    } catch {
      return false;
    }
  }
}

export function serializeVacancyForActor(
  v: any,
  includeSalary: boolean,
) {
  return {
    ...v,
    requiredExperience: v.requiredExperience !== null && v.requiredExperience !== undefined
      ? Number(v.requiredExperience)
      : 0,
    minSalary: includeSalary && v.minSalary !== null && v.minSalary !== undefined
      ? Number(v.minSalary)
      : null,
    maxSalary: includeSalary && v.maxSalary !== null && v.maxSalary !== undefined
      ? Number(v.maxSalary)
      : null,
  };
}
