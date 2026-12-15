import {
  ApplicationStage,
  InterviewStatus,
  OfferStatus,
  Prisma,
  PrismaClient,
  VacancyStatus,
} from '@prisma/client';
import { AuthContext } from '../../middleware/auth.middleware';
import { ensureSystemModulesBootstrap, SYSTEM_MODULE_CODES } from '../../services/module-registry.service';
import { hasFullCompanyAuthority } from '../../services/permission.service';
import { ForbiddenError } from '../../utils/errors';
import { parseCalendarDate } from '../hr/hr.utils';
import {
  RECRUITMENT_FEATURES,
  resolveRecruitmentReadScope,
} from './recruitment.shared';

export async function getRecruitmentDashboard(
  prisma: PrismaClient,
  actor: AuthContext,
  query: {
    branchId?: string;
    departmentId?: string;
    designationId?: string;
    vacancyId?: string;
    status?: ApplicationStage;
    startDate?: string;
    endDate?: string;
  },
) {
  await ensureSystemModulesBootstrap(prisma, actor.companyId);

  const scope = await resolveRecruitmentReadScope(
    prisma,
    actor,
    RECRUITMENT_FEATURES.DASHBOARD,
    query.branchId,
    query.departmentId,
    'READ',
  );

  const vacancyWhere: Prisma.JobVacancyWhereInput = {
    companyId: actor.companyId,
    ...(scope.branchIds !== null ? { branchId: { in: scope.branchIds } } : {}),
    ...(scope.departmentIds !== null ? { departmentId: { in: scope.departmentIds } } : {}),
    ...(query.branchId ? { branchId: query.branchId } : {}),
    ...(query.departmentId ? { departmentId: query.departmentId } : {}),
    ...(query.designationId ? { designationId: query.designationId } : {}),
    ...(query.vacancyId ? { id: query.vacancyId } : {}),
  };

  const appWhere: Prisma.JobApplicationWhereInput = {
    companyId: actor.companyId,
    ...(scope.branchIds !== null ? { branchId: { in: scope.branchIds } } : {}),
    ...(scope.departmentIds !== null ? { departmentId: { in: scope.departmentIds } } : {}),
    ...(query.branchId ? { branchId: query.branchId } : {}),
    ...(query.departmentId ? { departmentId: query.departmentId } : {}),
    ...(query.vacancyId ? { vacancyId: query.vacancyId } : {}),
    ...(query.status ? { currentStage: query.status } : {}),
    ...(query.startDate || query.endDate
      ? {
          applicationDate: {
            ...(query.startDate ? { gte: parseCalendarDate(query.startDate) } : {}),
            ...(query.endDate ? { lte: parseCalendarDate(query.endDate) } : {}),
          },
        }
      : {}),
  };

  const [vacancies, applications, interviewsScheduled, offers, totalCandidates] = await Promise.all([
    prisma.jobVacancy.findMany({
      where: vacancyWhere,
      include: {
        branch: { select: { id: true, branchCode: true, name: true } },
        department: { select: { id: true, name: true, code: true } },
      },
    }),
    prisma.jobApplication.findMany({
      where: appWhere,
      include: {
        branch: { select: { id: true, branchCode: true, name: true } },
        department: { select: { id: true, name: true, code: true } },
      },
    }),
    prisma.interview.count({
      where: {
        companyId: actor.companyId,
        status: { in: [InterviewStatus.SCHEDULED, InterviewStatus.RESCHEDULED] },
        application: appWhere,
      },
    }),
    prisma.recruitmentOffer.findMany({
      where: {
        companyId: actor.companyId,
        application: appWhere,
      },
      select: { id: true, status: true },
    }),
    prisma.candidate.count({
      where: { companyId: actor.companyId, isArchived: false },
    }),
  ]);

  const branchMap = new Map<
    string,
    { branchId: string; branchCode: string; branchName: string; vacancies: number; openVacancies: number; applications: number; selected: number; joined: number }
  >();
  const deptMap = new Map<
    string,
    { departmentId: string; departmentName: string; vacancies: number; openVacancies: number; applications: number; selected: number; joined: number }
  >();

  for (const v of vacancies) {
    const b = branchMap.get(v.branch.id) ?? {
      branchId: v.branch.id,
      branchCode: v.branch.branchCode,
      branchName: v.branch.name,
      vacancies: 0,
      openVacancies: 0,
      applications: 0,
      selected: 0,
      joined: 0,
    };
    b.vacancies += 1;
    if (v.status === VacancyStatus.OPEN) b.openVacancies += 1;
    branchMap.set(v.branch.id, b);

    const d = deptMap.get(v.department.id) ?? {
      departmentId: v.department.id,
      departmentName: v.department.name,
      vacancies: 0,
      openVacancies: 0,
      applications: 0,
      selected: 0,
      joined: 0,
    };
    d.vacancies += 1;
    if (v.status === VacancyStatus.OPEN) d.openVacancies += 1;
    deptMap.set(v.department.id, d);
  }

  for (const a of applications) {
    const b = branchMap.get(a.branch.id);
    if (b) {
      b.applications += 1;
      if (a.currentStage === ApplicationStage.SELECTED) b.selected += 1;
      if (a.currentStage === ApplicationStage.JOINED) b.joined += 1;
    }
    const d = deptMap.get(a.department.id);
    if (d) {
      d.applications += 1;
      if (a.currentStage === ApplicationStage.SELECTED) d.selected += 1;
      if (a.currentStage === ApplicationStage.JOINED) d.joined += 1;
    }
  }

  return {
    totalJobVacancies: vacancies.length,
    openVacancies: vacancies.filter((v) => v.status === VacancyStatus.OPEN).length,
    closedVacancies: vacancies.filter(
      (v) => v.status === VacancyStatus.CLOSED || v.status === VacancyStatus.FILLED,
    ).length,
    pendingVacancyApprovals: vacancies.filter((v) => v.status === VacancyStatus.PENDING_APPROVAL).length,
    totalCandidates,
    newApplications: applications.filter((a) => a.currentStage === ApplicationStage.APPLIED).length,
    shortlistedCandidates: applications.filter((a) => a.currentStage === ApplicationStage.SHORTLISTED).length,
    scheduledInterviews: interviewsScheduled,
    selectedCandidates: applications.filter((a) => a.currentStage === ApplicationStage.SELECTED).length,
    rejectedCandidates: applications.filter((a) => a.currentStage === ApplicationStage.REJECTED).length,
    offersReleased: offers.filter((o) => o.status === OfferStatus.RELEASED).length,
    offersAccepted: offers.filter((o) => o.status === OfferStatus.ACCEPTED).length,
    offersDeclined: offers.filter((o) => o.status === OfferStatus.DECLINED).length,
    joinedCandidates: applications.filter((a) => a.currentStage === ApplicationStage.JOINED).length,
    branchWiseSummary: Array.from(branchMap.values()),
    departmentWiseSummary: Array.from(deptMap.values()),
  };
}

export async function getRecruitmentAccessOverview(
  prisma: PrismaClient,
  actor: AuthContext,
) {
  if (!hasFullCompanyAuthority(actor)) {
    throw new ForbiddenError(
      'Only Super Admin or unrestricted Admin can inspect company-wide recruitment access',
      'ADMIN_REQUIRED',
    );
  }

  const recruitmentMod = await prisma.module.findFirst({
    where: { companyId: actor.companyId, code: SYSTEM_MODULE_CODES.HR_RECRUITMENT },
    select: { id: true, code: true, name: true },
  });
  if (!recruitmentMod) return { employees: [] };

  const [deptPerms, branchPerms] = await Promise.all([
    prisma.userDepartmentPermission.findMany({
      where: { companyId: actor.companyId, moduleId: recruitmentMod.id },
      include: {
        user: { select: { id: true, name: true, email: true, role: true, isActive: true } },
        department: { select: { id: true, name: true, code: true } },
      },
    }),
    prisma.branchPermissionGrant.findMany({
      where: { companyId: actor.companyId, moduleId: recruitmentMod.id },
      include: {
        user: { select: { id: true, name: true, email: true, role: true, isActive: true } },
        branch: { select: { id: true, branchCode: true, name: true } },
        department: { select: { id: true, name: true, code: true } },
        feature: { select: { id: true, code: true, name: true } },
      },
    }),
  ]);

  return {
    module: recruitmentMod,
    departmentGrants: deptPerms,
    branchFeatureGrants: branchPerms,
  };
}
