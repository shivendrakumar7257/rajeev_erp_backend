import { Prisma, PrismaClient } from '@prisma/client';
import { DbClient } from './audit.service';

export interface ModuleFeatureDefinition {
  code: string;
  name: string;
  description: string;
}

export interface RegisteredModuleDefinition {
  code: string;
  name: string;
  description: string;
  features: ModuleFeatureDefinition[];
}

export const SYSTEM_MODULE_CODES = {
  // Core & Phase 2 Administration
  DEPARTMENTS: 'DEPARTMENTS',
  ROLES: 'ROLES',

  // Phase 3 HR
  HR_DASHBOARD: 'HR_DASHBOARD',
  EMPLOYEES: 'EMPLOYEES',
  HR_ATTENDANCE: 'HR_ATTENDANCE',
  HR_LEAVE: 'HR_LEAVE',
  HR_DOCUMENTS: 'HR_DOCUMENTS',
  HR_PAYROLL: 'HR_PAYROLL',
  HR_RECRUITMENT: 'HR_RECRUITMENT',

  // Phase 4 Administration & Clinic Branches
  BRANCH_MANAGEMENT: 'BRANCH_MANAGEMENT',
  BRANCH_DOCUMENTS: 'BRANCH_DOCUMENTS',
  BRANCH_PERMISSIONS: 'BRANCH_PERMISSIONS',
  DESIGNATION_MANAGEMENT: 'DESIGNATION_MANAGEMENT',
  CONSULTATION_FEE_MASTER: 'CONSULTATION_FEE_MASTER',

  // Phase 5 Workflow, Tasks & Approvals
  WORKFLOW_CONFIGURATION: 'WORKFLOW_CONFIGURATION',
  TASK_MANAGEMENT: 'TASK_MANAGEMENT',
  APPROVAL_MANAGEMENT: 'APPROVAL_MANAGEMENT',
  REMINDERS_ESCALATION: 'REMINDERS_ESCALATION',
} as const;

export const REGISTERED_SYSTEM_MODULES: RegisteredModuleDefinition[] = [
  {
    code: SYSTEM_MODULE_CODES.BRANCH_MANAGEMENT,
    name: 'Branch Management',
    description:
      'Manage clinic branches, operating hours, holidays, managers, branch employees, and branch departments',
    features: [
      { code: 'BRANCH_CRUD', name: 'Branch CRUD', description: 'Create, view, update, and toggle clinic branches' },
      { code: 'BRANCH_OPERATING_HOURS', name: 'Branch Operating Hours', description: 'Configure regular, break, special hours, and closures' },
      { code: 'BRANCH_HOLIDAYS', name: 'Branch Holidays', description: 'Configure branch and company holiday calendars' },
      { code: 'BRANCH_MANAGERS', name: 'Branch Manager Assignment', description: 'Assign, replace, remove, and audit branch managers' },
      { code: 'BRANCH_EMPLOYEES', name: 'Employee Branch Assignment', description: 'Assign employees to branches and execute transfers' },
      { code: 'BRANCH_DEPARTMENTS', name: 'Branch Department Assignment', description: 'Assign and manage departments operating at a branch' },
      { code: 'BRANCH_DASHBOARD', name: 'Branch Dashboard', description: 'View branch-level and company-wide branch statistics' },
    ],
  },
  {
    code: SYSTEM_MODULE_CODES.BRANCH_DOCUMENTS,
    name: 'Branch Documents',
    description: 'Manage branch licences, clinic registrations, rental agreements, and expiry tracking',
    features: [
      { code: 'DOCUMENT_UPLOAD', name: 'Upload Branch Document', description: 'Upload new branch licences and compliance documents' },
      { code: 'DOCUMENT_VIEW', name: 'View Branch Document', description: 'View branch documents and expiry status' },
      { code: 'DOCUMENT_DOWNLOAD', name: 'Download Branch Document', description: 'Download or generate signed URLs for branch documents' },
      { code: 'DOCUMENT_UPDATE', name: 'Update / Replace Branch Document', description: 'Update metadata or replace branch document files' },
      { code: 'DOCUMENT_DELETE', name: 'Delete Branch Document', description: 'Delete or archive branch documents' },
    ],
  },
  {
    code: SYSTEM_MODULE_CODES.BRANCH_PERMISSIONS,
    name: 'Branch Permissions',
    description: 'Configure branch-wise department, role, and feature permissions',
    features: [
      { code: 'BRANCH_ACCESS_ASSIGN', name: 'Assign Branch Access', description: 'Configure branch access and roles for employees' },
      { code: 'BRANCH_PERMISSION_CONFIG', name: 'Configure Branch Permissions', description: 'Set granular branch, department, module, and feature permissions' },
      { code: 'BRANCH_ACCESS_VIEW', name: 'View Effective Branch Access', description: 'Inspect effective employee access across branches' },
    ],
  },
  {
    code: SYSTEM_MODULE_CODES.DESIGNATION_MANAGEMENT,
    name: 'Designation Management',
    description: 'Manage dynamic employee designations and posts',
    features: [
      { code: 'DESIGNATION_CRUD', name: 'Designation CRUD', description: 'Create, list, and update employee designations' },
      { code: 'DESIGNATION_STATUS', name: 'Designation Status', description: 'Activate or deactivate designations' },
    ],
  },
  {
    code: SYSTEM_MODULE_CODES.CONSULTATION_FEE_MASTER,
    name: 'Consultation Fee Master',
    description: 'Configure consultation fees and fee history across branches or company-wide',
    features: [
      { code: 'FEE_CRUD', name: 'Consultation Fee CRUD', description: 'Create, view, update, and toggle consultation fees' },
      { code: 'FEE_HISTORY', name: 'Consultation Fee History', description: 'View historical changes to consultation fees' },
    ],
  },
  {
    code: SYSTEM_MODULE_CODES.WORKFLOW_CONFIGURATION,
    name: 'Workflow Configuration',
    description: 'Configure versioned multi-level approval workflows across modules, branches, and departments',
    features: [
      { code: 'WORKFLOW_CRUD', name: 'Workflow CRUD', description: 'Create, view, update, and activate/deactivate approval workflows' },
      { code: 'WORKFLOW_STEPS', name: 'Workflow Steps Configuration', description: 'Configure multi-level sequential and parallel approval steps' },
    ],
  },
  {
    code: SYSTEM_MODULE_CODES.APPROVAL_MANAGEMENT,
    name: 'Approval Management',
    description: 'Submit, review, approve, reject, return, resubmit, and cancel approval requests',
    features: [
      { code: 'APPROVAL_VIEW', name: 'View Approvals', description: 'View approval requests and approval history' },
      { code: 'APPROVAL_SUBMIT', name: 'Submit Approvals', description: 'Submit business records for workflow approval' },
      { code: 'APPROVAL_ACTION', name: 'Approve / Reject / Return', description: 'Approve, reject, or return assigned approval steps' },
    ],
  },
  {
    code: SYSTEM_MODULE_CODES.TASK_MANAGEMENT,
    name: 'Task Management',
    description: 'Assign, track, update, comment, and attach files to employee tasks',
    features: [
      { code: 'TASK_CREATE', name: 'Create & Assign Tasks', description: 'Create tasks and assign employees across permitted scope' },
      { code: 'TASK_UPDATE', name: 'Update & Reassign Tasks', description: 'Update task details, status, progress, and assignments' },
      { code: 'TASK_DASHBOARD', name: 'Task Dashboard', description: 'View department-wise, branch-wise, and employee-wise task summaries' },
    ],
  },
  {
    code: SYSTEM_MODULE_CODES.REMINDERS_ESCALATION,
    name: 'Reminders and Escalation',
    description: 'Configure reminder rules, escalation policies, and scheduled notifications',
    features: [
      { code: 'REMINDER_CONFIG', name: 'Configure Reminder Rules', description: 'Create, update, and manage reminder rules' },
      { code: 'ESCALATION_CONFIG', name: 'Configure Escalation Rules', description: 'Create, update, and manage escalation rules' },
      { code: 'NOTIFICATION_VIEW', name: 'View Notification Logs', description: 'View scheduled jobs and notification delivery logs' },
    ],
  },
  {
    code: SYSTEM_MODULE_CODES.HR_RECRUITMENT,
    name: 'Recruitment Management',
    description: 'Vacancies, candidates, applications, screening, interviews, offers, and employee conversion',
    features: [
      { code: 'RECRUITMENT_DASHBOARD', name: 'Recruitment Dashboard', description: 'View recruitment pipeline and branch/department metrics' },
      { code: 'VACANCY_MANAGEMENT', name: 'Vacancy Management', description: 'Create, update, approve, open, hold, close, and cancel vacancies' },
      { code: 'CANDIDATE_MANAGEMENT', name: 'Candidate Management', description: 'Manage centralized candidate profiles and duplicate reviews' },
      { code: 'CANDIDATE_DOCUMENTS', name: 'Candidate Documents', description: 'Upload, view, and download candidate resumes and documents' },
      { code: 'APPLICATION_MANAGEMENT', name: 'Application Management', description: 'Track job applications and stage transitions' },
      { code: 'CANDIDATE_SCREENING', name: 'Candidate Screening', description: 'Screen and shortlist/reject applications' },
      { code: 'INTERVIEW_SCHEDULING', name: 'Interview Scheduling', description: 'Schedule, reschedule, cancel interviews and view calendars' },
      { code: 'INTERVIEW_FEEDBACK', name: 'Interview Feedback', description: 'Submit and review confidential interviewer feedback' },
      { code: 'CANDIDATE_SELECTION', name: 'Candidate Selection', description: 'Select/reject candidates and submit selection for approval' },
      { code: 'OFFER_LETTER_MANAGEMENT', name: 'Offer Letter Management', description: 'Create, approve, release, accept, decline, and download offer letters' },
      { code: 'CANDIDATE_CONVERSION', name: 'Candidate-to-Employee Conversion', description: 'Convert joined candidates into employee accounts' },
      { code: 'RECRUITMENT_REPORTS', name: 'Recruitment Reports', description: 'Access recruitment reports and salary/offer metrics' },
    ],
  },
];

const bootstrappedRegistryCompanies = new Set<string>();

export async function ensureModuleFeaturesForDefinition(
  db: PrismaClient | DbClient,
  companyId: string,
  def: RegisteredModuleDefinition,
): Promise<string> {
  let mod = await db.module.findFirst({
    where: {
      companyId,
      code: { equals: def.code, mode: 'insensitive' },
    },
    select: { id: true },
  });

  if (!mod) {
    try {
      mod = await db.module.create({
        data: {
          companyId,
          code: def.code,
          name: def.name,
          description: def.description,
          isActive: true,
        },
        select: { id: true },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        mod = await db.module.findFirst({
          where: { companyId, code: { equals: def.code, mode: 'insensitive' } },
          select: { id: true },
        });
      } else {
        throw err;
      }
    }
  }

  if (!mod) {
    throw new Error(`Failed to register module ${def.code}`);
  }

  const featureDelegate = (db as unknown as { moduleFeature?: PrismaClient['moduleFeature'] }).moduleFeature;
  if (featureDelegate && def.features.length > 0) {
    for (const feat of def.features) {
      const existingFeature = await featureDelegate.findFirst({
        where: {
          moduleId: mod.id,
          code: { equals: feat.code, mode: 'insensitive' },
        },
        select: { id: true },
      });

      if (!existingFeature) {
        try {
          await featureDelegate.create({
            data: {
              companyId,
              moduleId: mod.id,
              code: feat.code,
              name: feat.name,
              description: feat.description,
              isActive: true,
            },
          });
        } catch (err) {
          if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) {
            throw err;
          }
        }
      }
    }
  }

  return mod.id;
}

export async function ensureSystemModulesBootstrap(
  db: PrismaClient | DbClient,
  companyId: string,
  extraModules: RegisteredModuleDefinition[] = [],
): Promise<void> {
  const allDefs = [...REGISTERED_SYSTEM_MODULES, ...extraModules];
  if (bootstrappedRegistryCompanies.has(companyId) && extraModules.length === 0) {
    return;
  }

  for (const def of allDefs) {
    await ensureModuleFeaturesForDefinition(db, companyId, def);
  }

  if (extraModules.length === 0) {
    bootstrappedRegistryCompanies.add(companyId);
  }
}

export function resetModuleRegistryCacheForTests(): void {
  bootstrappedRegistryCompanies.clear();
}
