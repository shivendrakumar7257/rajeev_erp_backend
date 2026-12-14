import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as OTPAuth from 'otpauth';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Prisma, PrismaClient, UserRole } from '@prisma/client';
import { createApp } from '../src/app';
import { resetEnvCacheForTests } from '../src/config/env';
import { resetHrBootstrapCacheForTests } from '../src/modules/hr/hr.bootstrap';
import { EmailMessage, EmailSender } from '../src/services/email.service';
import { OtpSender } from '../src/services/otp.service';
import { performOneTimeSetup } from '../src/services/setup.service';
import { SmsSender } from '../src/services/sms.service';
import { storageService } from '../src/services/storage.service';

interface FullInMemoryStore {
  companies: any[];
  users: any[];
  departments: any[];
  employees: any[];
  employeeDepartments: any[];
  modules: any[];
  roles: any[];
  rolePermissions: any[];
  userDepartmentRoles: any[];
  userDepartmentPermissions: any[];
  employeeSequences: Map<string, number>;
  otpCodes: any[];
  auditLogs: any[];
  hrSettings: any[];
  attendanceRecords: any[];
  leaveTypes: any[];
  leaveBalances: any[];
  leaveRequests: any[];
  documentCategories: any[];
  employeeDocuments: any[];
  payrollDeductionRules: any[];
  salaryStructures: any[];
  payrollRuns: any[];
  payrollRecords: any[];
}

function makePrismaUniqueError(): Error {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: '6.19.0',
  });
}

function matchesStringFilter(value: string | null | undefined, filter: any): boolean {
  if (filter === undefined) return true;
  if (typeof filter === 'string') return value === filter;
  if (filter && typeof filter === 'object') {
    const val = value ?? '';
    if (filter.equals !== undefined) {
      return filter.mode === 'insensitive'
        ? val.toLowerCase() === String(filter.equals).toLowerCase()
        : val === filter.equals;
    }
    if (filter.contains !== undefined) {
      return filter.mode === 'insensitive'
        ? val.toLowerCase().includes(String(filter.contains).toLowerCase())
        : val.includes(String(filter.contains));
    }
  }
  return true;
}

function matchIdFilter(value: string, filter: any): boolean {
  if (filter === undefined) return true;
  if (typeof filter === 'string') return value === filter;
  if (filter && typeof filter === 'object') {
    if (filter.not !== undefined && value === filter.not) return false;
    if (Array.isArray(filter.in) && !filter.in.includes(value)) return false;
  }
  return true;
}

function matchDateFilter(value: Date | null | undefined, filter: any): boolean {
  if (filter === undefined) return true;
  if (filter instanceof Date) {
    return value instanceof Date && value.getTime() === filter.getTime();
  }
  if (filter && typeof filter === 'object') {
    if (filter.not === null) return value !== null && value !== undefined;
    if (!(value instanceof Date)) return false;
    const t = value.getTime();
    if (filter.equals instanceof Date && t !== filter.equals.getTime()) return false;
    if (filter.gte instanceof Date && t < filter.gte.getTime()) return false;
    if (filter.lte instanceof Date && t > filter.lte.getTime()) return false;
  }
  return true;
}

function createFakeFullPrisma(): { prisma: PrismaClient; store: FullInMemoryStore } {
  const store: FullInMemoryStore = {
    companies: [],
    users: [],
    departments: [],
    employees: [],
    employeeDepartments: [],
    modules: [],
    roles: [],
    rolePermissions: [],
    userDepartmentRoles: [],
    userDepartmentPermissions: [],
    employeeSequences: new Map(),
    otpCodes: [],
    auditLogs: [],
    hrSettings: [],
    attendanceRecords: [],
    leaveTypes: [],
    leaveBalances: [],
    leaveRequests: [],
    documentCategories: [],
    employeeDocuments: [],
    payrollDeductionRules: [],
    salaryStructures: [],
    payrollRuns: [],
    payrollRecords: [],
  };

  let txQueue = Promise.resolve();

  function cloneStore(): FullInMemoryStore {
    return {
      companies: store.companies.map((c) => ({ ...c })),
      users: store.users.map((u) => ({ ...u })),
      departments: store.departments.map((d) => ({ ...d })),
      employees: store.employees.map((e) => ({ ...e })),
      employeeDepartments: store.employeeDepartments.map((ed) => ({ ...ed })),
      modules: store.modules.map((m) => ({ ...m })),
      roles: store.roles.map((r) => ({ ...r })),
      rolePermissions: store.rolePermissions.map((rp) => ({ ...rp })),
      userDepartmentRoles: store.userDepartmentRoles.map((udr) => ({ ...udr })),
      userDepartmentPermissions: store.userDepartmentPermissions.map((udp) => ({ ...udp })),
      employeeSequences: new Map(store.employeeSequences),
      otpCodes: store.otpCodes.map((o) => ({ ...o })),
      auditLogs: store.auditLogs.map((a) => ({ ...a })),
      hrSettings: store.hrSettings.map((s) => ({ ...s })),
      attendanceRecords: store.attendanceRecords.map((a) => ({ ...a })),
      leaveTypes: store.leaveTypes.map((lt) => ({ ...lt })),
      leaveBalances: store.leaveBalances.map((lb) => ({ ...lb })),
      leaveRequests: store.leaveRequests.map((lr) => ({ ...lr })),
      documentCategories: store.documentCategories.map((dc) => ({ ...dc })),
      employeeDocuments: store.employeeDocuments.map((ed) => ({ ...ed })),
      payrollDeductionRules: store.payrollDeductionRules.map((dr) => ({ ...dr })),
      salaryStructures: store.salaryStructures.map((ss) => ({ ...ss })),
      payrollRuns: store.payrollRuns.map((pr) => ({ ...pr })),
      payrollRecords: store.payrollRecords.map((pr) => ({ ...pr })),
    };
  }

  function restoreStore(snapshot: FullInMemoryStore): void {
    Object.assign(store, snapshot);
  }

  function matchUserWhere(u: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(u.id, where.id)) return false;
    if (where.companyId && u.companyId !== where.companyId) return false;
    if (where.role && u.role !== where.role) return false;
    if (where.isActive !== undefined && u.isActive !== where.isActive) return false;
    if (where.email && typeof where.email === 'string' && u.email !== where.email) return false;
    if (where.mobileNumber && typeof where.mobileNumber === 'string' && u.mobileNumber !== where.mobileNumber) {
      return false;
    }
    if (Array.isArray(where.OR)) {
      if (!where.OR.some((clause: any) => matchUserWhere(u, clause))) return false;
    }
    if (where.name && !matchesStringFilter(u.name, where.name)) return false;
    if (where.email && typeof where.email === 'object' && !matchesStringFilter(u.email, where.email)) {
      return false;
    }
    if (
      where.mobileNumber &&
      typeof where.mobileNumber === 'object' &&
      !matchesStringFilter(u.mobileNumber, where.mobileNumber)
    ) {
      return false;
    }
    return true;
  }

  function matchDepartmentWhere(d: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(d.id, where.id)) return false;
    if (where.companyId && d.companyId !== where.companyId) return false;
    if (where.isActive !== undefined && d.isActive !== where.isActive) return false;
    if (where.name && !matchesStringFilter(d.name, where.name)) return false;
    if (where.code && !matchesStringFilter(d.code, where.code)) return false;
    if (Array.isArray(where.OR)) {
      if (!where.OR.some((c: any) => matchDepartmentWhere(d, c))) return false;
    }
    return true;
  }

  function matchEmployeeWhere(e: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(e.id, where.id)) return false;
    if (where.userId && e.userId !== where.userId) return false;
    if (where.companyId && e.companyId !== where.companyId) return false;
    if (where.departmentId && !matchIdFilter(e.departmentId, where.departmentId)) return false;
    if (where.employeeCode && !matchesStringFilter(e.employeeCode, where.employeeCode)) return false;
    if (where.designation && !matchesStringFilter(e.designation, where.designation)) return false;
    if (where.user) {
      const user = store.users.find((u) => u.id === e.userId);
      if (!user || !matchUserWhere(user, where.user)) return false;
    }
    if (where.employeeDepartments?.some) {
      const eds = store.employeeDepartments.filter((ed) => ed.employeeId === e.id);
      const someClause = where.employeeDepartments.some;
      if (!eds.some((ed) => matchIdFilter(ed.departmentId, someClause.departmentId))) {
        return false;
      }
    }
    if (Array.isArray(where.AND)) {
      if (!where.AND.every((c: any) => matchEmployeeWhere(e, c))) return false;
    }
    if (Array.isArray(where.OR)) {
      if (!where.OR.some((c: any) => matchEmployeeWhere(e, c))) return false;
    }
    return true;
  }

  function attachEmployeeIncludes(e: any, include: any): any {
    const out: any = { ...e };
    if (include?.user) {
      const u = store.users.find((usr) => usr.id === e.userId);
      if (u) {
        const clonedUser: any = { ...u };
        if (include.user.include?.departmentRoles) {
          clonedUser.departmentRoles = store.userDepartmentRoles
            .filter((udr) => udr.userId === u.id)
            .map((udr) => ({
              ...udr,
              role: { ...store.roles.find((r) => r.id === udr.roleId) },
            }));
        }
        out.user = clonedUser;
      }
    }
    if (include?.department) {
      const d = store.departments.find((dep) => dep.id === e.departmentId);
      out.department = d ? { ...d } : null;
    }
    if (include?.company) {
      const c = store.companies.find((comp) => comp.id === e.companyId);
      out.company = c ? { ...c } : null;
    }
    if (include?.employeeDepartments) {
      out.employeeDepartments = store.employeeDepartments
        .filter((ed) => ed.employeeId === e.id)
        .map((ed) => ({
          ...ed,
          ...(include.employeeDepartments.include?.department
            ? { department: { ...store.departments.find((d) => d.id === ed.departmentId) } }
            : {}),
        }));
    }
    if (include?.salaryStructure) {
      const ss = store.salaryStructures.find((s) => s.employeeId === e.id);
      out.salaryStructure = ss ? { ...ss } : null;
    }
    return out;
  }

  function matchModuleWhere(m: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(m.id, where.id)) return false;
    if (where.companyId && m.companyId !== where.companyId) return false;
    if (where.isActive !== undefined && m.isActive !== where.isActive) return false;
    if (where.code && !matchesStringFilter(m.code, where.code)) return false;
    if (where.name && !matchesStringFilter(m.name, where.name)) return false;
    if (Array.isArray(where.OR)) {
      if (!where.OR.some((c: any) => matchModuleWhere(m, c))) return false;
    }
    return true;
  }

  function matchRoleWhere(r: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(r.id, where.id)) return false;
    if (where.companyId && r.companyId !== where.companyId) return false;
    if (where.isActive !== undefined && r.isActive !== where.isActive) return false;
    if (where.departmentId !== undefined && r.departmentId !== where.departmentId) return false;
    if (where.name && !matchesStringFilter(r.name, where.name)) return false;
    if (where.code && !matchesStringFilter(r.code, where.code)) return false;
    return true;
  }

  function attachRoleIncludes(r: any, include: any): any {
    const out: any = { ...r };
    if (include?.department) {
      out.department = r.departmentId
        ? { ...store.departments.find((d) => d.id === r.departmentId) }
        : null;
    }
    if (include?.permissions) {
      out.permissions = store.rolePermissions
        .filter((rp) => rp.roleId === r.id)
        .map((rp) => ({
          ...rp,
          ...(include.permissions.include?.module
            ? { module: { ...store.modules.find((m) => m.id === rp.moduleId) } }
            : {}),
        }));
    }
    return out;
  }

  function matchSimpleCodeNameWhere(item: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(item.id, where.id)) return false;
    if (where.companyId && item.companyId !== where.companyId) return false;
    if (where.isActive !== undefined && item.isActive !== where.isActive) return false;
    if (where.isMandatory !== undefined && item.isMandatory !== where.isMandatory) return false;
    if (where.code && !matchesStringFilter(item.code, where.code)) return false;
    if (where.name && !matchesStringFilter(item.name, where.name)) return false;
    if (Array.isArray(where.OR)) {
      if (!where.OR.some((c: any) => matchSimpleCodeNameWhere(item, c))) return false;
    }
    return true;
  }

  function matchDocWhere(doc: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(doc.id, where.id)) return false;
    if (where.companyId && doc.companyId !== where.companyId) return false;
    if (where.employeeId && doc.employeeId !== where.employeeId) return false;
    if (where.categoryId && doc.categoryId !== where.categoryId) return false;
    if (where.documentName && !matchesStringFilter(doc.documentName, where.documentName)) return false;
    if (where.originalFileName && !matchesStringFilter(doc.originalFileName, where.originalFileName)) return false;
    if (where.category) {
      const cat = store.documentCategories.find((c) => c.id === doc.categoryId);
      if (!cat || !matchSimpleCodeNameWhere(cat, where.category)) return false;
    }
    if (where.employee) {
      const emp = store.employees.find((e) => e.id === doc.employeeId);
      if (!emp || !matchEmployeeWhere(emp, where.employee)) return false;
    }
    if (Array.isArray(where.OR)) {
      if (!where.OR.some((c: any) => matchDocWhere(doc, c))) return false;
    }
    return true;
  }

  function attachDocIncludes(doc: any, include: any): any {
    const out: any = { ...doc };
    if (include?.category) {
      const c = store.documentCategories.find((cat) => cat.id === doc.categoryId);
      out.category = c ? { ...c } : null;
    }
    if (include?.employee) {
      const emp = store.employees.find((e) => e.id === doc.employeeId);
      out.employee = emp ? attachEmployeeIncludes(emp, include.employee.include) : null;
    }
    if (include?.uploadedBy) {
      const u = doc.uploadedById ? store.users.find((usr) => usr.id === doc.uploadedById) : null;
      out.uploadedBy = u ? { id: u.id, name: u.name, email: u.email } : null;
    }
    if (include?.updatedBy) {
      const u = doc.updatedById ? store.users.find((usr) => usr.id === doc.updatedById) : null;
      out.updatedBy = u ? { id: u.id, name: u.name, email: u.email } : null;
    }
    return out;
  }

  function matchSalaryStructureWhere(ss: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(ss.id, where.id)) return false;
    if (where.companyId && ss.companyId !== where.companyId) return false;
    if (where.employeeId && ss.employeeId !== where.employeeId) return false;
    if (where.isActive !== undefined && ss.isActive !== where.isActive) return false;
    if (where.employee) {
      const emp = store.employees.find((e) => e.id === ss.employeeId);
      if (!emp || !matchEmployeeWhere(emp, where.employee)) return false;
    }
    return true;
  }

  function attachSalaryStructureIncludes(ss: any, include: any): any {
    const out: any = { ...ss };
    if (include?.employee) {
      const emp = store.employees.find((e) => e.id === ss.employeeId);
      out.employee = emp ? attachEmployeeIncludes(emp, include.employee.include) : null;
    }
    return out;
  }

  function matchPayrollRunWhere(pr: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(pr.id, where.id)) return false;
    if (where.companyId && pr.companyId !== where.companyId) return false;
    if (where.year !== undefined && pr.year !== where.year) return false;
    if (where.month !== undefined && pr.month !== where.month) return false;
    if (where.status && pr.status !== where.status) return false;
    if (where.departmentId && !matchIdFilter(pr.departmentId, where.departmentId)) return false;
    return true;
  }

  function attachPayrollRunIncludes(pr: any, include: any): any {
    const out: any = { ...pr };
    if (include?.department) {
      out.department = pr.departmentId
        ? { ...store.departments.find((d) => d.id === pr.departmentId) }
        : null;
    }
    if (include?.records) {
      out.records = store.payrollRecords
        .filter((r) => r.payrollRunId === pr.id)
        .map((r) => attachPayrollRecordIncludes(r, include.records.include));
    }
    return out;
  }

  function matchPayrollRecordWhere(r: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(r.id, where.id)) return false;
    if (where.companyId && r.companyId !== where.companyId) return false;
    if (where.payrollRunId && r.payrollRunId !== where.payrollRunId) return false;
    if (where.employeeId && !matchIdFilter(r.employeeId, where.employeeId)) return false;
    if (where.departmentId && !matchIdFilter(r.departmentId, where.departmentId)) return false;
    if (where.year !== undefined && r.year !== where.year) return false;
    if (where.month !== undefined && r.month !== where.month) return false;
    if (where.status && r.status !== where.status) return false;
    if (where.employee) {
      const emp = store.employees.find((e) => e.id === r.employeeId);
      if (!emp || !matchEmployeeWhere(emp, where.employee)) return false;
    }
    return true;
  }

  function attachPayrollRecordIncludes(r: any, include: any): any {
    const out: any = { ...r };
    if (include?.employee) {
      const emp = store.employees.find((e) => e.id === r.employeeId);
      out.employee = emp ? attachEmployeeIncludes(emp, include.employee.include) : null;
    }
    if (include?.department) {
      const d = store.departments.find((dep) => dep.id === r.departmentId);
      out.department = d ? { ...d } : null;
    }
    if (include?.company) {
      const c = store.companies.find((comp) => comp.id === r.companyId);
      out.company = c ? { ...c } : null;
    }
    if (include?.salaryStructure) {
      const ss = r.salaryStructureId
        ? store.salaryStructures.find((s) => s.id === r.salaryStructureId)
        : null;
      out.salaryStructure = ss ? { ...ss } : null;
    }
    return out;
  }

  function matchAttendanceWhere(a: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(a.id, where.id)) return false;
    if (where.companyId && a.companyId !== where.companyId) return false;
    if (where.employeeId && !matchIdFilter(a.employeeId, where.employeeId)) return false;
    if (where.attendanceDate && !matchDateFilter(a.attendanceDate, where.attendanceDate)) return false;
    return true;
  }

  function matchLeaveRequestWhere(lr: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(lr.id, where.id)) return false;
    if (where.companyId && lr.companyId !== where.companyId) return false;
    if (where.employeeId && !matchIdFilter(lr.employeeId, where.employeeId)) return false;
    if (where.status && lr.status !== where.status) return false;
    if (where.startDate && !matchDateFilter(lr.startDate, where.startDate)) return false;
    if (where.endDate && !matchDateFilter(lr.endDate, where.endDate)) return false;
    return true;
  }

  const fakePrisma: any = {
    company: {
      findFirst: async ({ where }: any) => {
        const found = where?.id
          ? store.companies.find((c) => c.id === where.id)
          : store.companies[0];
        return found ? { ...found } : null;
      },
      findUnique: async ({ where }: any) => {
        const found = store.companies.find((c) => c.id === where.id);
        return found ? { ...found } : null;
      },
      create: async ({ data }: any) => {
        const record = { id: crypto.randomUUID(), ...data, createdAt: new Date(), updatedAt: new Date() };
        store.companies.push(record);
        return { ...record };
      },
    },
    user: {
      findFirst: async ({ where }: any) => {
        const found = store.users.find((u) => matchUserWhere(u, where));
        if (!found) return null;
        const emp = store.employees.find((e) => e.userId === found.id);
        return {
          ...found,
          employee: emp ? attachEmployeeIncludes(emp, { employeeDepartments: { include: { department: true } } }) : null,
        };
      },
      findUnique: async ({ where }: any) => {
        const found = store.users.find(
          (u) =>
            (where.id && u.id === where.id) ||
            (where.email && u.email === where.email) ||
            (where.mobileNumber && u.mobileNumber === where.mobileNumber),
        );
        return found ? { ...found } : null;
      },
      create: async ({ data }: any) => {
        if (store.users.some((u) => u.email === data.email || u.mobileNumber === data.mobileNumber)) {
          throw makePrismaUniqueError();
        }
        const record = {
          id: crypto.randomUUID(),
          adminAccessMode: 'FULL',
          mfaSecretEncrypted: null,
          mfaPendingSecretEncrypted: null,
          lastLoginAt: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.users.push(record);
        return { ...record };
      },
      update: async ({ where, data }: any) => {
        const idx = store.users.findIndex((u) => u.id === where.id);
        store.users[idx] = { ...store.users[idx], ...data, updatedAt: new Date() };
        return { ...store.users[idx] };
      },
      delete: async ({ where }: any) => {
        const idx = store.users.findIndex((u) => u.id === where.id);
        return store.users.splice(idx, 1)[0];
      },
    },
    department: {
      findFirst: async ({ where }: any) => {
        const found = store.departments.find((d) => matchDepartmentWhere(d, where));
        return found ? { ...found } : null;
      },
      findMany: async ({ where }: any) =>
        store.departments.filter((d) => matchDepartmentWhere(d, where)).map((d) => ({ ...d })),
      create: async ({ data }: any) => {
        const record = { id: crypto.randomUUID(), isActive: true, ...data, createdAt: new Date(), updatedAt: new Date() };
        store.departments.push(record);
        return { ...record };
      },
    },
    employee: {
      findFirst: async ({ where, include }: any) => {
        const found = store.employees.find((e) => matchEmployeeWhere(e, where));
        return found ? attachEmployeeIncludes(found, include) : null;
      },
      findUnique: async ({ where, include }: any) => {
        const found = store.employees.find(
          (e) => (where.id && e.id === where.id) || (where.userId && e.userId === where.userId),
        );
        return found ? attachEmployeeIncludes(found, include) : null;
      },
      findMany: async ({ where, include }: any) =>
        store.employees
          .filter((e) => matchEmployeeWhere(e, where))
          .sort((a, b) => a.employeeCode.localeCompare(b.employeeCode))
          .map((e) => attachEmployeeIncludes(e, include)),
      create: async ({ data, include }: any) => {
        const record = {
          id: crypto.randomUUID(),
          photoUrl: null,
          joiningDate: new Date(),
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.employees.push(record);
        return attachEmployeeIncludes(record, include);
      },
      update: async ({ where, data, include }: any) => {
        const idx = store.employees.findIndex((e) => e.id === where.id);
        store.employees[idx] = { ...store.employees[idx], ...data, updatedAt: new Date() };
        return attachEmployeeIncludes(store.employees[idx], include);
      },
      delete: async ({ where }: any) => {
        const idx = store.employees.findIndex((e) => e.id === where.id);
        return store.employees.splice(idx, 1)[0];
      },
    },
    employeeDepartment: {
      findFirst: async ({ where }: any) => {
        const found = store.employeeDepartments.find(
          (ed) =>
            (!where.employeeId || ed.employeeId === where.employeeId) &&
            (!where.departmentId || ed.departmentId === where.departmentId),
        );
        return found ? { ...found } : null;
      },
      create: async ({ data }: any) => {
        const record = { id: crypto.randomUUID(), ...data, createdAt: new Date(), updatedAt: new Date() };
        store.employeeDepartments.push(record);
        return { ...record };
      },
      update: async ({ where, data }: any) => {
        const idx = store.employeeDepartments.findIndex((ed) => ed.id === where.id);
        store.employeeDepartments[idx] = { ...store.employeeDepartments[idx], ...data, updatedAt: new Date() };
        return { ...store.employeeDepartments[idx] };
      },
      deleteMany: async ({ where }: any) => {
        const before = store.employeeDepartments.length;
        store.employeeDepartments = store.employeeDepartments.filter((ed) => {
          if (where.employeeId && ed.employeeId !== where.employeeId) return true;
          if (where.departmentId && !matchIdFilter(ed.departmentId, where.departmentId)) return true;
          return false;
        });
        return { count: before - store.employeeDepartments.length };
      },
    },
    module: {
      findFirst: async ({ where }: any) => {
        const found = store.modules.find((m) => matchModuleWhere(m, where));
        return found ? { ...found } : null;
      },
      findMany: async ({ where }: any) =>
        store.modules.filter((m) => matchModuleWhere(m, where)).map((m) => ({ ...m })),
      create: async ({ data }: any) => {
        if (store.modules.some((m) => m.companyId === data.companyId && m.code.toLowerCase() === data.code.toLowerCase())) {
          throw makePrismaUniqueError();
        }
        const record = { id: crypto.randomUUID(), isActive: true, ...data, createdAt: new Date(), updatedAt: new Date() };
        store.modules.push(record);
        return { ...record };
      },
    },
    role: {
      findFirst: async ({ where, include }: any) => {
        const found = store.roles.find((r) => matchRoleWhere(r, where));
        return found ? attachRoleIncludes(found, include) : null;
      },
      create: async ({ data, include }: any) => {
        const record = { id: crypto.randomUUID(), isActive: true, ...data, createdAt: new Date(), updatedAt: new Date() };
        store.roles.push(record);
        return attachRoleIncludes(record, include);
      },
    },
    rolePermission: {
      create: async ({ data }: any) => {
        const record = { id: crypto.randomUUID(), canApprove: false, canExport: false, ...data, createdAt: new Date(), updatedAt: new Date() };
        store.rolePermissions.push(record);
        return { ...record };
      },
    },
    userDepartmentRole: {
      findMany: async ({ where, include }: any) =>
        store.userDepartmentRoles
          .filter((u) => (!where?.userId || u.userId === where.userId) && (!where?.companyId || u.companyId === where.companyId))
          .map((u) => ({
            ...u,
            ...(include?.department ? { department: { ...store.departments.find((d) => d.id === u.departmentId) } } : {}),
            ...(include?.role ? { role: attachRoleIncludes(store.roles.find((r) => r.id === u.roleId), include.role.include) } : {}),
          })),
      create: async ({ data }: any) => {
        const record = { id: crypto.randomUUID(), ...data, createdAt: new Date(), updatedAt: new Date() };
        store.userDepartmentRoles.push(record);
        return { ...record };
      },
    },
    userDepartmentPermission: {
      findMany: async ({ where, include }: any) =>
        store.userDepartmentPermissions
          .filter((u) => (!where?.userId || u.userId === where.userId) && (!where?.companyId || u.companyId === where.companyId))
          .map((u) => ({
            ...u,
            ...(include?.department ? { department: { ...store.departments.find((d) => d.id === u.departmentId) } } : {}),
            ...(include?.module ? { module: { ...store.modules.find((m) => m.id === u.moduleId) } } : {}),
          })),
      create: async ({ data }: any) => {
        const record = { id: crypto.randomUUID(), canApprove: false, canExport: false, ...data, createdAt: new Date(), updatedAt: new Date() };
        store.userDepartmentPermissions.push(record);
        return { ...record };
      },
    },
    hrSettings: {
      findUnique: async ({ where }: any) => {
        const found = store.hrSettings.find((s) => s.companyId === where.companyId);
        return found ? { ...found } : null;
      },
      create: async ({ data }: any) => {
        const record = { ...data, createdAt: new Date(), updatedAt: new Date() };
        store.hrSettings.push(record);
        return { ...record };
      },
    },
    attendanceRecord: {
      findMany: async ({ where }: any) =>
        store.attendanceRecords.filter((a) => matchAttendanceWhere(a, where)).map((a) => ({ ...a })),
      create: async ({ data }: any) => {
        const record = { id: crypto.randomUUID(), isCorrected: false, ...data, createdAt: new Date(), updatedAt: new Date() };
        store.attendanceRecords.push(record);
        return { ...record };
      },
    },
    leaveType: {
      count: async ({ where }: any) =>
        store.leaveTypes.filter((lt) => matchSimpleCodeNameWhere(lt, where)).length,
      findFirst: async ({ where }: any) => {
        const found = store.leaveTypes.find((lt) => matchSimpleCodeNameWhere(lt, where));
        return found ? { ...found } : null;
      },
      findMany: async ({ where }: any) =>
        store.leaveTypes.filter((lt) => matchSimpleCodeNameWhere(lt, where)).map((lt) => ({ ...lt })),
      create: async ({ data }: any) => {
        const record = { id: crypto.randomUUID(), ...data, createdAt: new Date(), updatedAt: new Date() };
        store.leaveTypes.push(record);
        return { ...record };
      },
    },
    leaveBalance: {
      findUnique: async () => null,
      findMany: async () => [],
      create: async ({ data }: any) => {
        const record = { id: crypto.randomUUID(), ...data, createdAt: new Date(), updatedAt: new Date() };
        store.leaveBalances.push(record);
        return { ...record };
      },
    },
    leaveRequest: {
      findMany: async ({ where, include }: any) =>
        store.leaveRequests
          .filter((lr) => matchLeaveRequestWhere(lr, where))
          .map((lr) => ({
            ...lr,
            ...(include?.leaveType
              ? { leaveType: { ...store.leaveTypes.find((lt) => lt.id === lr.leaveTypeId) } }
              : {}),
          })),
      create: async ({ data }: any) => {
        const record = { id: crypto.randomUUID(), ...data, createdAt: new Date(), updatedAt: new Date() };
        store.leaveRequests.push(record);
        return { ...record };
      },
    },
    documentCategory: {
      count: async ({ where }: any) =>
        store.documentCategories.filter((c) => matchSimpleCodeNameWhere(c, where)).length,
      findFirst: async ({ where }: any) => {
        const found = store.documentCategories.find((c) => matchSimpleCodeNameWhere(c, where));
        return found ? { ...found } : null;
      },
      findMany: async ({ where }: any) =>
        store.documentCategories
          .filter((c) => matchSimpleCodeNameWhere(c, where))
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((c) => ({ ...c })),
      create: async ({ data }: any) => {
        const record = { id: crypto.randomUUID(), ...data, createdAt: new Date(), updatedAt: new Date() };
        store.documentCategories.push(record);
        return { ...record };
      },
      update: async ({ where, data }: any) => {
        const idx = store.documentCategories.findIndex((c) => c.id === where.id);
        store.documentCategories[idx] = { ...store.documentCategories[idx], ...data, updatedAt: new Date() };
        return { ...store.documentCategories[idx] };
      },
      delete: async ({ where }: any) => {
        const idx = store.documentCategories.findIndex((c) => c.id === where.id);
        return store.documentCategories.splice(idx, 1)[0];
      },
    },
    employeeDocument: {
      count: async ({ where }: any) =>
        store.employeeDocuments.filter((d) => matchDocWhere(d, where)).length,
      findFirst: async ({ where, include }: any) => {
        const found = store.employeeDocuments.find((d) => matchDocWhere(d, where));
        return found ? attachDocIncludes(found, include) : null;
      },
      findMany: async ({ where, include, skip = 0, take }: any) => {
        const filtered = store.employeeDocuments
          .filter((d) => matchDocWhere(d, where))
          .sort((a, b) => b.uploadDate.getTime() - a.uploadDate.getTime());
        const sliced = take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
        return sliced.map((d) => attachDocIncludes(d, include));
      },
      create: async ({ data, include }: any) => {
        const record = {
          id: crypto.randomUUID(),
          uploadDate: new Date(),
          ...data,
          updatedAt: new Date(),
        };
        store.employeeDocuments.push(record);
        return attachDocIncludes(record, include);
      },
      update: async ({ where, data, include }: any) => {
        const idx = store.employeeDocuments.findIndex((d) => d.id === where.id);
        store.employeeDocuments[idx] = {
          ...store.employeeDocuments[idx],
          ...data,
          updatedAt: new Date(),
        };
        return attachDocIncludes(store.employeeDocuments[idx], include);
      },
      delete: async ({ where }: any) => {
        const idx = store.employeeDocuments.findIndex((d) => d.id === where.id);
        return store.employeeDocuments.splice(idx, 1)[0];
      },
    },
    payrollDeductionRule: {
      findFirst: async ({ where }: any) => {
        const found = store.payrollDeductionRules.find((r) => matchSimpleCodeNameWhere(r, where));
        return found ? { ...found } : null;
      },
      findMany: async ({ where }: any) =>
        store.payrollDeductionRules
          .filter((r) => matchSimpleCodeNameWhere(r, where))
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((r) => ({ ...r })),
      create: async ({ data }: any) => {
        const record = { id: crypto.randomUUID(), ...data, createdAt: new Date(), updatedAt: new Date() };
        store.payrollDeductionRules.push(record);
        return { ...record };
      },
      update: async ({ where, data }: any) => {
        const idx = store.payrollDeductionRules.findIndex((r) => r.id === where.id);
        store.payrollDeductionRules[idx] = { ...store.payrollDeductionRules[idx], ...data, updatedAt: new Date() };
        return { ...store.payrollDeductionRules[idx] };
      },
      delete: async ({ where }: any) => {
        const idx = store.payrollDeductionRules.findIndex((r) => r.id === where.id);
        return store.payrollDeductionRules.splice(idx, 1)[0];
      },
    },
    salaryStructure: {
      count: async ({ where }: any) =>
        store.salaryStructures.filter((s) => matchSalaryStructureWhere(s, where)).length,
      findUnique: async ({ where, include }: any) => {
        const found = store.salaryStructures.find(
          (s) => (where.id && s.id === where.id) || (where.employeeId && s.employeeId === where.employeeId),
        );
        return found ? attachSalaryStructureIncludes(found, include) : null;
      },
      findFirst: async ({ where, include }: any) => {
        const found = store.salaryStructures.find((s) => matchSalaryStructureWhere(s, where));
        return found ? attachSalaryStructureIncludes(found, include) : null;
      },
      findMany: async ({ where, include, skip = 0, take }: any) => {
        const filtered = store.salaryStructures.filter((s) => matchSalaryStructureWhere(s, where));
        const sliced = take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
        return sliced.map((s) => attachSalaryStructureIncludes(s, include));
      },
      create: async ({ data, include }: any) => {
        if (store.salaryStructures.some((s) => s.employeeId === data.employeeId)) {
          throw makePrismaUniqueError();
        }
        const record = { id: crypto.randomUUID(), ...data, createdAt: new Date(), updatedAt: new Date() };
        store.salaryStructures.push(record);
        return attachSalaryStructureIncludes(record, include);
      },
      update: async ({ where, data, include }: any) => {
        const idx = store.salaryStructures.findIndex((s) => s.id === where.id);
        store.salaryStructures[idx] = { ...store.salaryStructures[idx], ...data, updatedAt: new Date() };
        return attachSalaryStructureIncludes(store.salaryStructures[idx], include);
      },
    },
    payrollRun: {
      count: async ({ where }: any) =>
        store.payrollRuns.filter((pr) => matchPayrollRunWhere(pr, where)).length,
      findFirst: async ({ where, include }: any) => {
        const found = store.payrollRuns.find((pr) => matchPayrollRunWhere(pr, where));
        return found ? attachPayrollRunIncludes(found, include) : null;
      },
      findMany: async ({ where, include, skip = 0, take }: any) => {
        const filtered = store.payrollRuns.filter((pr) => matchPayrollRunWhere(pr, where));
        const sliced = take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
        return sliced.map((pr) => attachPayrollRunIncludes(pr, include));
      },
      create: async ({ data, include }: any) => {
        const record = {
          id: crypto.randomUUID(),
          totalEmployees: 0,
          totalGrossSalary: 0,
          totalDeductions: 0,
          totalNetSalary: 0,
          processedById: null,
          processedAt: null,
          approvedById: null,
          approvedAt: null,
          paidById: null,
          paidAt: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.payrollRuns.push(record);
        return attachPayrollRunIncludes(record, include);
      },
      update: async ({ where, data, include }: any) => {
        const idx = store.payrollRuns.findIndex((pr) => pr.id === where.id);
        store.payrollRuns[idx] = { ...store.payrollRuns[idx], ...data, updatedAt: new Date() };
        return attachPayrollRunIncludes(store.payrollRuns[idx], include);
      },
    },
    payrollRecord: {
      count: async ({ where }: any) =>
        store.payrollRecords.filter((r) => matchPayrollRecordWhere(r, where)).length,
      findFirst: async ({ where, include }: any) => {
        const found = store.payrollRecords.find((r) => matchPayrollRecordWhere(r, where));
        return found ? attachPayrollRecordIncludes(found, include) : null;
      },
      findMany: async ({ where, include, skip = 0, take }: any) => {
        const filtered = store.payrollRecords.filter((r) => matchPayrollRecordWhere(r, where));
        const sliced = take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
        return sliced.map((r) => attachPayrollRecordIncludes(r, include));
      },
      create: async ({ data, include }: any) => {
        if (
          store.payrollRecords.some(
            (r) => r.employeeId === data.employeeId && r.year === data.year && r.month === data.month,
          )
        ) {
          throw makePrismaUniqueError();
        }
        const record = {
          id: crypto.randomUUID(),
          salarySlipKey: null,
          salarySlipDriver: null,
          salarySlipGeneratedAt: null,
          processedById: null,
          processedAt: null,
          approvedById: null,
          approvedAt: null,
          paidById: null,
          paidAt: null,
          paymentReference: null,
          remarks: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.payrollRecords.push(record);
        return attachPayrollRecordIncludes(record, include);
      },
      update: async ({ where, data, include }: any) => {
        const idx = store.payrollRecords.findIndex((r) => r.id === where.id);
        store.payrollRecords[idx] = { ...store.payrollRecords[idx], ...data, updatedAt: new Date() };
        return attachPayrollRecordIncludes(store.payrollRecords[idx], include);
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (let i = 0; i < store.payrollRecords.length; i++) {
          if (matchPayrollRecordWhere(store.payrollRecords[i], where)) {
            store.payrollRecords[i] = { ...store.payrollRecords[i], ...data, updatedAt: new Date() };
            count++;
          }
        }
        return { count };
      },
    },
    auditLog: {
      create: async ({ data }: any) => {
        const record = { id: crypto.randomUUID(), ...data, createdAt: new Date() };
        store.auditLogs.push(record);
        return record;
      },
    },
    $queryRaw: async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      const companyId = String(values[0]);
      const next = (store.employeeSequences.get(companyId) ?? 0) + 1;
      store.employeeSequences.set(companyId, next);
      return [{ last_value: next }];
    },
    $transaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
      const run = txQueue.then(async () => {
        const snapshot = cloneStore();
        try {
          return await fn(fakePrisma);
        } catch (err) {
          restoreStore(snapshot);
          throw err;
        }
      });
      txQueue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };

  return { prisma: fakePrisma as PrismaClient, store };
}

class MemoryEmailSender implements EmailSender {
  public sent: EmailMessage[] = [];
  async sendEmail(message: EmailMessage): Promise<void> {
    this.sent.push(message);
  }
}

class MemorySmsSender implements SmsSender {
  public sent: Array<{ mobileNumber: string; message: string }> = [];
  async sendSms(mobileNumber: string, message: string): Promise<void> {
    this.sent.push({ mobileNumber, message });
  }
}

class MemoryOtpSender implements OtpSender {
  public sent: Array<{ mobileNumber: string; otp: string }> = [];
  async sendOtp(mobileNumber: string, otp: string): Promise<void> {
    this.sent.push({ mobileNumber, otp });
  }
}

function extractTempPasswordFromText(text: string): string {
  const match = text.match(/Temporary Password:\s*(\S+)/);
  if (!match) {
    throw new Error(`Temporary password not found in text: ${text}`);
  }
  return match[1];
}

async function completeOnboardingAndLogin(
  app: ReturnType<typeof createApp>,
  email: string,
  tempPassword: string,
  newPassword: string,
): Promise<string> {
  const loginRes = await request(app)
    .post('/api/auth/login/email')
    .send({ email, password: tempPassword })
    .expect(200);

  const onboardingToken = (loginRes.body.challengeToken ?? loginRes.body.token) as string;

  await request(app)
    .post('/api/auth/change-password')
    .set('Authorization', `Bearer ${onboardingToken}`)
    .send({ currentPassword: tempPassword, newPassword })
    .expect(200);

  const mfaSetupRes = await request(app)
    .post('/api/auth/mfa/setup')
    .set('Authorization', `Bearer ${onboardingToken}`)
    .send({})
    .expect(200);

  const totp = new OTPAuth.TOTP({
    secret: OTPAuth.Secret.fromBase32(mfaSetupRes.body.manualEntryKey),
    digits: 6,
    period: 30,
  });

  const confirmRes = await request(app)
    .post('/api/auth/mfa/confirm')
    .set('Authorization', `Bearer ${onboardingToken}`)
    .send({ code: totp.generate() })
    .expect(200);

  return confirmRes.body.accessToken as string;
}

describe('Employee Documents, Payroll Management & Centralized Local/S3 Storage', () => {
  const testUploadRoot = path.resolve(process.cwd(), 'tmp-docs-payroll-uploads');
  let prisma: PrismaClient;
  let store: FullInMemoryStore;
  let emailSender: MemoryEmailSender;
  let smsSender: MemorySmsSender;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    await fs.promises.rm(testUploadRoot, { recursive: true, force: true });
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/rajiv_erp';
    process.env.JWT_SECRET = 'test-jwt-secret-key-must-be-at-least-32-chars';
    process.env.MFA_ENCRYPTION_KEY = 'test-mfa-encryption-key-32-chars-minimum!';
    process.env.OTP_HMAC_SECRET = 'test-otp-hmac-secret-must-be-32-chars!!';
    process.env.UPLOAD_DIR = 'tmp-docs-payroll-uploads';
    delete process.env.AWS_REGION;
    delete process.env.AWS_S3_BUCKET;
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    resetEnvCacheForTests();
    resetHrBootstrapCacheForTests();
    storageService.resetToDefault();

    const fake = createFakeFullPrisma();
    prisma = fake.prisma;
    store = fake.store;
    emailSender = new MemoryEmailSender();
    smsSender = new MemorySmsSender();
    app = createApp({
      prisma,
      otpSender: new MemoryOtpSender(),
      emailSender,
      smsSender,
    });
  });

  afterAll(async () => {
    process.env.NODE_ENV = 'test';
    delete process.env.AWS_REGION;
    delete process.env.AWS_S3_BUCKET;
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    resetEnvCacheForTests();
    storageService.resetToDefault();
    await fs.promises.rm(testUploadRoot, { recursive: true, force: true });
  });

  it('handles Employee Documents CRUD, categories, file validation, RBAC isolation, and audit logs (local dev mode)', async () => {
    await performOneTimeSetup(prisma, {
      superAdmin: {
        name: 'Dr. Rajiv Kumar',
        email: 'super@rajivclinic.in',
        mobileNumber: '9811111111',
        password: 'SuperPassword@123',
      },
      company: {
        name: 'Rajiv Homoeopathy Clinics',
        address: '101 Health Plaza, Ranchi',
        gstNumber: '20AAPFU0939F1ZV',
        contactNumber: '9811111110',
        email: 'contact@rajivclinic.in',
      },
    });

    const superToken = await completeOnboardingAndLogin(
      app,
      'super@rajivclinic.in',
      'SuperPassword@123',
      'SuperNewPass@123',
    );

    const deptA = (
      await request(app)
        .post('/api/departments')
        .set('Authorization', `Bearer ${superToken}`)
        .send({ name: 'Ranchi Clinic', code: 'RNC' })
        .expect(201)
    ).body.department;

    const deptB = (
      await request(app)
        .post('/api/departments')
        .set('Authorization', `Bearer ${superToken}`)
        .send({ name: 'Patna Pharmacy', code: 'PAT' })
        .expect(201)
    ).body.department;

    // Create 3 employees: HR Specialist (deptA), Doctor (deptA), Pharmacist (deptB)
    emailSender.sent = [];
    const hrEmp = (
      await request(app)
        .post('/api/hr/employees')
        .set('Authorization', `Bearer ${superToken}`)
        .send({
          name: 'Priya HR',
          email: 'priya.hr@rajivclinic.in',
          phoneNumber: '9822000001',
          address: 'Ranchi',
          designation: 'HR Executive',
          departmentId: deptA.id,
          bloodGroup: 'O+',
        })
        .expect(201)
    ).body.employee;
    const hrToken = await completeOnboardingAndLogin(
      app,
      'priya.hr@rajivclinic.in',
      extractTempPasswordFromText(emailSender.sent[0].text),
      'Priya@Pass1',
    );

    emailSender.sent = [];
    const docEmp = (
      await request(app)
        .post('/api/hr/employees')
        .set('Authorization', `Bearer ${superToken}`)
        .send({
          name: 'Dr. Aman',
          email: 'aman@rajivclinic.in',
          phoneNumber: '9822000002',
          address: 'Ranchi',
          designation: 'Physician',
          departmentId: deptA.id,
          bloodGroup: 'A+',
        })
        .expect(201)
    ).body.employee;
    const amanToken = await completeOnboardingAndLogin(
      app,
      'aman@rajivclinic.in',
      extractTempPasswordFromText(emailSender.sent[0].text),
      'Aman@Pass1',
    );

    emailSender.sent = [];
    const pharmEmp = (
      await request(app)
        .post('/api/hr/employees')
        .set('Authorization', `Bearer ${superToken}`)
        .send({
          name: 'Ravi Pharm',
          email: 'ravi@rajivclinic.in',
          phoneNumber: '9822000003',
          address: 'Patna',
          designation: 'Pharmacist',
          departmentId: deptB.id,
          bloodGroup: 'B+',
        })
        .expect(201)
    ).body.employee;
    const raviToken = await completeOnboardingAndLogin(
      app,
      'ravi@rajivclinic.in',
      extractTempPasswordFromText(emailSender.sent[0].text),
      'Ravi@Pass1',
    );

    // Bootstrap and verify all 10 default document categories exist
    await request(app)
      .post('/api/hr/bootstrap')
      .set('Authorization', `Bearer ${superToken}`)
      .expect(200);

    const catListRes = await request(app)
      .get('/api/hr/documents/categories')
      .set('Authorization', `Bearer ${amanToken}`)
      .expect(200);
    expect(catListRes.body.items.length).toBeGreaterThanOrEqual(10);
    const catCodes = catListRes.body.items.map((c: any) => c.code);
    expect(catCodes).toEqual(
      expect.arrayContaining([
        'AADHAAR_CARD',
        'PAN_CARD',
        'PASSPORT',
        'EDUCATIONAL_CERTIFICATES',
        'EXPERIENCE_LETTERS',
        'JOINING_LETTER',
        'APPOINTMENT_LETTER',
        'RESUME',
        'OFFER_LETTER',
        'OTHER_DOCUMENTS',
      ]),
    );

    // Grant Priya HR_DOCUMENTS permissions only in deptA
    const hrDocMod = store.modules.find((m) => m.code === 'HR_DOCUMENTS')!;
    const hrRole = (
      await request(app)
        .post('/api/roles')
        .set('Authorization', `Bearer ${superToken}`)
        .send({
          name: 'Document Manager',
          code: 'DOC_MGR',
          departmentId: deptA.id,
          permissions: [
            {
              moduleId: hrDocMod.id,
              canRead: true,
              canWrite: true,
              canEdit: true,
              canDelete: true,
            },
          ],
        })
        .expect(201)
    ).body.role;

    await request(app)
      .post(`/api/employees/${hrEmp.id}/roles`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({ departmentId: deptA.id, roleIds: [hrRole.id] })
      .expect(200);

    // Custom document category CRUD by HR
    const customCatRes = await request(app)
      .post('/api/hr/documents/categories')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({
        name: 'BHMS Registration Certificate',
        code: 'BHMS_REG',
        description: 'State Homoeopathic Council Registration',
      })
      .expect(201);
    const customCatId = customCatRes.body.category.id as string;

    // Reject spoofed file signature (exe/text claiming to be PDF)
    const fakePdf = Buffer.from('MZ_NOT_A_REAL_PDF_FILE');
    const badSigRes = await request(app)
      .post('/api/hr/documents')
      .set('Authorization', `Bearer ${amanToken}`)
      .field('categoryCode', 'AADHAAR_CARD')
      .field('documentName', 'Fake Aadhaar PDF')
      .attach('file', fakePdf, { filename: 'aadhaar.pdf', contentType: 'application/pdf' });
    expect(badSigRes.status).toBe(400);
    expect(badSigRes.body.error.code).toBe('INVALID_FILE_SIGNATURE');

    // Employee uploads own Aadhaar Card PDF
    const validPdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF');
    const ownUploadRes = await request(app)
      .post('/api/hr/documents')
      .set('Authorization', `Bearer ${amanToken}`)
      .field('categoryCode', 'AADHAAR_CARD')
      .field('documentName', 'Aman Aadhaar Card')
      .attach('file', validPdf, { filename: 'aman-aadhaar.pdf', contentType: 'application/pdf' })
      .expect(201);

    const ownDoc = ownUploadRes.body.document;
    expect(ownDoc.employeeId).toBe(docEmp.id);
    expect(ownDoc.storageDriver).toBe('LOCAL');
    expect(ownDoc.fileType).toBe('application/pdf');
    expect(ownDoc.fileSize).toBe(validPdf.length);
    expect(fs.existsSync(path.join(testUploadRoot, ownDoc.storageKey))).toBe(true);

    // HR (deptA) uploads Appointment Letter for Dr. Aman (deptA) via employee-wise route
    const pngStub = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const hrUploadRes = await request(app)
      .post(`/api/hr/employees/${docEmp.id}/documents`)
      .set('Authorization', `Bearer ${hrToken}`)
      .field('categoryId', customCatId)
      .field('documentName', 'BHMS Registration Scan')
      .attach('file', pngStub, { filename: 'bhms-reg.png', contentType: 'image/png' })
      .expect(201);
    const hrDocId = hrUploadRes.body.document.id as string;

    // HR (deptA) CANNOT upload or view documents for Ravi (deptB)
    await request(app)
      .post(`/api/hr/employees/${pharmEmp.id}/documents`)
      .set('Authorization', `Bearer ${hrToken}`)
      .field('categoryCode', 'PAN_CARD')
      .field('documentName', 'Ravi PAN')
      .attach('file', validPdf, { filename: 'pan.pdf', contentType: 'application/pdf' })
      .expect(403);

    // Ravi (regular employee in deptB) CANNOT view/download Aman's document
    await request(app)
      .get(`/api/hr/documents/${ownDoc.id}`)
      .set('Authorization', `Bearer ${raviToken}`)
      .expect(403);
    await request(app)
      .get(`/api/hr/documents/${ownDoc.id}/download`)
      .set('Authorization', `Bearer ${raviToken}`)
      .expect(403);

    // Aman can view and download both his own documents (self-uploaded + HR-uploaded)
    const myDocsRes = await request(app)
      .get('/api/hr/documents/me')
      .set('Authorization', `Bearer ${amanToken}`)
      .expect(200);
    expect(myDocsRes.body.items).toHaveLength(2);

    const downloadRes = await request(app)
      .get(`/api/hr/documents/${ownDoc.id}/download`)
      .set('Authorization', `Bearer ${amanToken}`)
      .expect(200);
    expect(downloadRes.headers['content-type']).toContain('application/pdf');
    expect(Buffer.compare(downloadRes.body, validPdf)).toBe(0);

    // Aman CANNOT delete HR-uploaded document (since he didn't upload it & lacks HR_DOCUMENTS:DELETE)
    await request(app)
      .delete(`/api/hr/documents/${hrDocId}`)
      .set('Authorization', `Bearer ${amanToken}`)
      .expect(403);

    // HR replaces the file on hrDocId and verifies old file is removed from local storage
    const oldHrStorageKey = hrUploadRes.body.document.storageKey as string;
    const replacementPdf = Buffer.from('%PDF-1.7\n%updated\n%%EOF');
    const replaceRes = await request(app)
      .put(`/api/hr/documents/${hrDocId}/replace`)
      .set('Authorization', `Bearer ${hrToken}`)
      .field('documentName', 'BHMS Registration Updated PDF')
      .attach('file', replacementPdf, { filename: 'bhms-v2.pdf', contentType: 'application/pdf' })
      .expect(200);
    expect(replaceRes.body.document.documentName).toBe('BHMS Registration Updated PDF');
    expect(replaceRes.body.document.fileType).toBe('application/pdf');
    expect(fs.existsSync(path.join(testUploadRoot, oldHrStorageKey))).toBe(false);
    expect(fs.existsSync(path.join(testUploadRoot, replaceRes.body.document.storageKey))).toBe(true);

    // HR deletes hrDocId -> DB record and file removed
    await request(app)
      .delete(`/api/hr/documents/${hrDocId}`)
      .set('Authorization', `Bearer ${hrToken}`)
      .expect(200);
    expect(fs.existsSync(path.join(testUploadRoot, replaceRes.body.document.storageKey))).toBe(false);

    // Verify audit logs for document actions
    const actions = store.auditLogs.map((l) => l.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'DOCUMENT_CATEGORY_CREATED',
        'EMPLOYEE_DOCUMENT_UPLOADED',
        'EMPLOYEE_DOCUMENT_DOWNLOADED',
        'EMPLOYEE_DOCUMENT_REPLACED',
        'EMPLOYEE_DOCUMENT_DELETED',
      ]),
    );
  }, 25000);

  it('handles Payroll structures, configurable deduction rules, attendance/leave calculations, duplicate prevention, PDF salary slips, and RBAC', async () => {
    await performOneTimeSetup(prisma, {
      superAdmin: {
        name: 'Dr. Rajiv Kumar',
        email: 'super@rajivclinic.in',
        mobileNumber: '9811111111',
        password: 'SuperPassword@123',
      },
      company: {
        name: 'Rajiv Homoeopathy Clinics',
        address: '101 Health Plaza, Ranchi',
        gstNumber: '20AAPFU0939F1ZV',
        contactNumber: '9811111110',
        email: 'contact@rajivclinic.in',
      },
    });

    const superToken = await completeOnboardingAndLogin(
      app,
      'super@rajivclinic.in',
      'SuperPassword@123',
      'SuperNewPass@123',
    );

    const deptA = (
      await request(app)
        .post('/api/departments')
        .set('Authorization', `Bearer ${superToken}`)
        .send({ name: 'Ranchi Clinic', code: 'RNC' })
        .expect(201)
    ).body.department;

    emailSender.sent = [];
    const payrollHr = (
      await request(app)
        .post('/api/hr/employees')
        .set('Authorization', `Bearer ${superToken}`)
        .send({
          name: 'Meena Payroll',
          email: 'meena.pay@rajivclinic.in',
          phoneNumber: '9822100001',
          address: 'Ranchi',
          designation: 'Payroll Officer',
          departmentId: deptA.id,
          bloodGroup: 'O+',
        })
        .expect(201)
    ).body.employee;
    const hrToken = await completeOnboardingAndLogin(
      app,
      'meena.pay@rajivclinic.in',
      extractTempPasswordFromText(emailSender.sent[0].text),
      'Meena@Pass1',
    );

    emailSender.sent = [];
    const doctorEmp = (
      await request(app)
        .post('/api/hr/employees')
        .set('Authorization', `Bearer ${superToken}`)
        .send({
          name: 'Dr. Kavita',
          email: 'kavita@rajivclinic.in',
          phoneNumber: '9822100002',
          address: 'Ranchi',
          designation: 'Consultant',
          departmentId: deptA.id,
          bloodGroup: 'AB+',
        })
        .expect(201)
    ).body.employee;
    const kavitaToken = await completeOnboardingAndLogin(
      app,
      'kavita@rajivclinic.in',
      extractTempPasswordFromText(emailSender.sent[0].text),
      'Kavita@Pass1',
    );

    await request(app)
      .post('/api/hr/bootstrap')
      .set('Authorization', `Bearer ${superToken}`)
      .expect(200);

    // Grant Meena HR_PAYROLL READ, WRITE, EDIT (intentionally NO APPROVE yet!)
    const payMod = store.modules.find((m) => m.code === 'HR_PAYROLL')!;
    const payOfficerRole = (
      await request(app)
        .post('/api/roles')
        .set('Authorization', `Bearer ${superToken}`)
        .send({
          name: 'Payroll Officer',
          code: 'PAY_EXEC',
          departmentId: deptA.id,
          permissions: [
            {
              moduleId: payMod.id,
              canRead: true,
              canWrite: true,
              canEdit: true,
              canApprove: false,
              canExport: true,
            },
          ],
        })
        .expect(201)
    ).body.role;

    await request(app)
      .post(`/api/employees/${payrollHr.id}/roles`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({ departmentId: deptA.id, roleIds: [payOfficerRole.id] })
      .expect(200);

    // Configure custom deduction rule (no statutory rates assumed)
    await request(app)
      .post('/api/hr/payroll/deduction-rules')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({
        name: 'Clinic Staff Welfare',
        code: 'WELFARE',
        calculationType: 'FIXED',
        value: 500,
        isMandatory: true,
      })
      .expect(201);

    // Configure Salary Structure for Dr. Kavita: Basic 40000 + HRA 12000 + Allowances 8000 + Incentives 2000 = Gross 62000
    const structRes = await request(app)
      .put(`/api/hr/payroll/salary-structures/employee/${doctorEmp.id}`)
      .set('Authorization', `Bearer ${hrToken}`)
      .send({
        basicSalary: 40000,
        hra: 12000,
        allowanceBreakdown: [
          { name: 'Conveyance Allowance', amount: 3000 },
          { name: 'Medical Allowance', amount: 5000 },
        ],
        incentives: 2000,
        deductions: 0,
        unpaidLeaveDeductionEnabled: true,
        currency: 'INR',
      })
      .expect(200);

    expect(structRes.body.salaryStructure.allowances).toBe(8000);
    expect(structRes.body.salaryStructure.grossSalary).toBe(62000);

    // Seed 2026-10 (31 days): 1 ABSENT day and 1 approved LWP (unpaid) day -> 2 unpaid equivalent days
    const lwpType = store.leaveTypes.find((lt) => lt.code === 'LWP')!;
    const clType = store.leaveTypes.find((lt) => lt.code === 'CL')!;
    store.attendanceRecords.push(
      {
        id: crypto.randomUUID(),
        companyId: doctorEmp.companyId,
        employeeId: doctorEmp.id,
        departmentId: deptA.id,
        attendanceDate: new Date(Date.UTC(2026, 9, 5)),
        status: 'PRESENT',
        isLate: false,
        lateMinutes: 0,
        workingMinutes: 480,
      },
      {
        id: crypto.randomUUID(),
        companyId: doctorEmp.companyId,
        employeeId: doctorEmp.id,
        departmentId: deptA.id,
        attendanceDate: new Date(Date.UTC(2026, 9, 6)),
        status: 'ABSENT',
        isLate: false,
        lateMinutes: 0,
        workingMinutes: 0,
      },
    );
    store.leaveRequests.push(
      {
        id: crypto.randomUUID(),
        companyId: doctorEmp.companyId,
        employeeId: doctorEmp.id,
        departmentId: deptA.id,
        leaveTypeId: lwpType.id,
        startDate: new Date(Date.UTC(2026, 9, 10)),
        endDate: new Date(Date.UTC(2026, 9, 10)),
        totalDays: 1,
        status: 'APPROVED',
      },
      {
        id: crypto.randomUUID(),
        companyId: doctorEmp.companyId,
        employeeId: doctorEmp.id,
        departmentId: deptA.id,
        leaveTypeId: clType.id,
        startDate: new Date(Date.UTC(2026, 9, 12)),
        endDate: new Date(Date.UTC(2026, 9, 12)),
        totalDays: 1,
        status: 'APPROVED',
      },
    );

    // Process payroll as DRAFT first
    const procRes = await request(app)
      .post('/api/hr/payroll/process')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({
        year: 2026,
        month: 10,
        departmentId: deptA.id,
        initialStatus: 'DRAFT',
      })
      .expect(201);

    expect(procRes.body.records).toHaveLength(1);
    const rec = procRes.body.records[0];
    expect(rec.status).toBe('DRAFT');
    expect(rec.attendance.daysInMonth).toBe(31);
    expect(rec.attendance.absentDays).toBe(1);
    expect(rec.attendance.unpaidLeaveDays).toBe(1);
    expect(rec.attendance.paidLeaveDays).toBe(1);
    expect(rec.attendance.payableDays).toBe(29);
    // 2 unpaid days out of 31 on 62000 gross = 4000.00 + 500.00 welfare = 4500.00 deductions -> 57500.00 net
    expect(rec.attendanceDeduction).toBe(4000);
    expect(rec.configuredDeductions).toBe(500);
    expect(rec.totalDeductions).toBe(4500);
    expect(rec.netSalary).toBe(57500);

    // Prevent duplicate payroll processing for same employee + month/year
    const dupProcRes = await request(app)
      .post('/api/hr/payroll/process')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({
        year: 2026,
        month: 10,
        departmentId: deptA.id,
      });
    expect(dupProcRes.status).toBe(409);
    expect(dupProcRes.body.error.code).toBe('DUPLICATE_PAYROLL_RECORD');

    // Transition DRAFT -> PROCESSED by HR Officer
    await request(app)
      .post(`/api/hr/payroll/records/${rec.id}/process`)
      .set('Authorization', `Bearer ${hrToken}`)
      .send({})
      .expect(200);

    // HR Officer lacks APPROVE permission -> 403
    await request(app)
      .post(`/api/hr/payroll/records/${rec.id}/approve`)
      .set('Authorization', `Bearer ${hrToken}`)
      .send({})
      .expect(403);

    // Super Admin approves and marks PAID
    await request(app)
      .post(`/api/hr/payroll/records/${rec.id}/approve`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({ remarks: 'Approved for Oct 2026' })
      .expect(200);

    const paidRes = await request(app)
      .post(`/api/hr/payroll/records/${rec.id}/pay`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({ paymentReference: 'NEFT-202610-001' })
      .expect(200);
    expect(paidRes.body.record.status).toBe('PAID');

    // Cannot edit PAID payroll record
    await request(app)
      .patch(`/api/hr/payroll/records/${rec.id}`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({ incentives: 9999 })
      .expect(400);

    // Employee can view own salary structure & payroll, and download real PDF salary slip
    await request(app)
      .get('/api/hr/payroll/me/salary-structure')
      .set('Authorization', `Bearer ${kavitaToken}`)
      .expect(200);

    // Regular employee cannot access another employee's salary structure or process payroll
    await request(app)
      .post('/api/hr/payroll/process')
      .set('Authorization', `Bearer ${kavitaToken}`)
      .send({ year: 2026, month: 11 })
      .expect(403);

    const slipRes = await request(app)
      .get(`/api/hr/payroll/records/${rec.id}/salary-slip`)
      .set('Authorization', `Bearer ${kavitaToken}`)
      .expect(200);
    expect(slipRes.headers['content-type']).toContain('application/pdf');
    expect(Buffer.from(slipRes.body).subarray(0, 5).toString('ascii')).toBe('%PDF-');

    const actions = store.auditLogs.map((l) => l.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'DEDUCTION_RULE_CREATED',
        'SALARY_STRUCTURE_CREATED',
        'PAYROLL_PROCESSED',
        'PAYROLL_APPROVED',
        'PAYROLL_PAID',
        'SALARY_SLIP_GENERATED',
        'SALARY_SLIP_DOWNLOADED',
      ]),
    );
  }, 25000);

  it('enforces mandatory AWS S3 storage in production (errors when unconfigured, uploads/signs/deletes with S3 when configured without local writes)', async () => {
    await performOneTimeSetup(prisma, {
      superAdmin: {
        name: 'Dr. Rajiv Kumar',
        email: 'super@rajivclinic.in',
        mobileNumber: '9811111111',
        password: 'SuperPassword@123',
      },
      company: {
        name: 'Rajiv Homoeopathy Clinics',
        address: '101 Health Plaza, Ranchi',
        gstNumber: '20AAPFU0939F1ZV',
        contactNumber: '9811111110',
        email: 'contact@rajivclinic.in',
      },
    });

    const superToken = await completeOnboardingAndLogin(
      app,
      'super@rajivclinic.in',
      'SuperPassword@123',
      'SuperNewPass@123',
    );

    const dept = (
      await request(app)
        .post('/api/departments')
        .set('Authorization', `Bearer ${superToken}`)
        .send({ name: 'Clinical', code: 'CLIN' })
        .expect(201)
    ).body.department;

    const emp = (
      await request(app)
        .post('/api/employees')
        .set('Authorization', `Bearer ${superToken}`)
        .send({
          name: 'S3 Test Employee',
          email: 's3emp@rajivclinic.in',
          phoneNumber: '9833000011',
          address: 'Mumbai',
          designation: 'Physician',
          departmentId: dept.id,
          bloodGroup: 'O+',
        })
        .expect(201)
    ).body.employee;

    // 1. Switch to production WITHOUT S3 env vars -> must fail explicitly (no silent local fallback)
    process.env.NODE_ENV = 'production';
    resetEnvCacheForTests();

    const validPdf = Buffer.from('%PDF-1.4\n%s3-test\n%%EOF');
    const missingConfigRes = await request(app)
      .post(`/api/hr/employees/${emp.id}/documents`)
      .set('Authorization', `Bearer ${superToken}`)
      .field('categoryCode', 'PAN_CARD')
      .field('documentName', 'PAN Card')
      .attach('file', validPdf, { filename: 'pan.pdf', contentType: 'application/pdf' });

    expect(missingConfigRes.status).toBe(500);
    expect(missingConfigRes.body.error.code).toBe('STORAGE_CONFIGURATION_ERROR');
    expect(missingConfigRes.body.error.message).toContain('AWS_S3_BUCKET');

    // 2. Configure S3 credentials + mock S3 client -> uploads go directly to S3, signed URLs generated, no local disk writes
    process.env.AWS_REGION = 'ap-south-1';
    process.env.AWS_S3_BUCKET = 'rajiv-erp-private-bucket';
    process.env.AWS_ACCESS_KEY_ID = 'AKIA_TEST_KEY_ID';
    process.env.AWS_SECRET_ACCESS_KEY = 'super-secret-aws-key-never-expose';
    resetEnvCacheForTests();

    const s3Objects = new Map<string, { body: Buffer; contentType: string }>();
    storageService.configureForTests({
      s3ClientFactory: () => ({
        send: async (command: any) => {
          const input = command?.input ?? {};
          const cmdName = command?.constructor?.name;
          if (cmdName === 'PutObjectCommand') {
            s3Objects.set(input.Key, {
              body: Buffer.from(input.Body),
              contentType: input.ContentType,
            });
            return { ETag: '"mock-etag"' };
          }
          if (cmdName === 'GetObjectCommand') {
            const obj = s3Objects.get(input.Key);
            if (!obj) {
              const err: any = new Error('NoSuchKey');
              err.name = 'NoSuchKey';
              throw err;
            }
            return {
              Body: {
                transformToByteArray: async () => new Uint8Array(obj.body),
              },
              ContentType: obj.contentType,
              ContentLength: obj.body.length,
            };
          }
          if (cmdName === 'DeleteObjectCommand') {
            s3Objects.delete(input.Key);
            return {};
          }
          return {};
        },
      }),
      s3UrlSigner: async (_client, command, opts) => {
        const key = command.input.Key;
        return `https://rajiv-erp-private-bucket.s3.ap-south-1.amazonaws.com/${key}?X-Amz-Expires=${opts.expiresIn}&X-Amz-Signature=mock`;
      },
    });

    // Upload employee photo in production -> stored in S3, NOT local disk
    const pngStub = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const photoUpdateRes = await request(app)
      .patch(`/api/employees/${emp.id}`)
      .set('Authorization', `Bearer ${superToken}`)
      .attach('photo', pngStub, { filename: 'avatar.png', contentType: 'image/png' })
      .expect(200);
    const s3PhotoKey = photoUpdateRes.body.employee.photoUrl as string;
    expect(s3PhotoKey).toMatch(/^employees\/.+\.png$/);
    expect(s3Objects.has(s3PhotoKey)).toBe(true);
    expect(fs.existsSync(path.join(testUploadRoot, s3PhotoKey))).toBe(false);

    // ID card embeds photo from S3
    const idCardDownload = await request(app)
      .get(`/api/hr/employees/${emp.id}/id-card/download?format=svg`)
      .set('Authorization', `Bearer ${superToken}`)
      .expect(200);
    const svgText =
      typeof idCardDownload.text === 'string'
        ? idCardDownload.text
        : Buffer.from(idCardDownload.body).toString('utf8');
    expect(svgText).toContain('data:image/png;base64,');

    // Upload document in production -> S3 driver, presigned URL generated, never exposes secret key
    const docRes = await request(app)
      .post(`/api/hr/employees/${emp.id}/documents`)
      .set('Authorization', `Bearer ${superToken}`)
      .field('categoryCode', 'PAN_CARD')
      .field('documentName', 'Production PAN')
      .attach('file', validPdf, { filename: 'pan.pdf', contentType: 'application/pdf' })
      .expect(201);
    const s3Doc = docRes.body.document;
    expect(s3Doc.storageDriver).toBe('S3');
    expect(s3Objects.has(s3Doc.storageKey)).toBe(true);
    expect(fs.existsSync(path.join(testUploadRoot, s3Doc.storageKey))).toBe(false);

    const signedDocRes = await request(app)
      .get(`/api/hr/documents/${s3Doc.id}/signed-url?expiresInSeconds=120`)
      .set('Authorization', `Bearer ${superToken}`)
      .expect(200);
    expect(signedDocRes.body.storageDriver).toBe('S3');
    expect(signedDocRes.body.expiresInSeconds).toBe(120);
    expect(signedDocRes.body.downloadUrl).toContain('X-Amz-Expires=120');
    expect(JSON.stringify(signedDocRes.body)).not.toContain('super-secret-aws-key-never-expose');

    // Delete document in production -> deleted from S3
    await request(app)
      .delete(`/api/hr/documents/${s3Doc.id}`)
      .set('Authorization', `Bearer ${superToken}`)
      .expect(200);
    expect(s3Objects.has(s3Doc.storageKey)).toBe(false);

    // Process payroll & generate salary slip PDF in production -> uploaded directly to S3, presigned URL generated
    await request(app)
      .put(`/api/hr/payroll/salary-structures/employee/${emp.id}`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({ basicSalary: 30000, hra: 10000, allowances: 5000 })
      .expect(200);

    const s3Payroll = (
      await request(app)
        .post('/api/hr/payroll/process')
        .set('Authorization', `Bearer ${superToken}`)
        .send({ year: 2026, month: 11, employeeIds: [emp.id] })
        .expect(201)
    ).body.records[0];

    const slipUrlRes = await request(app)
      .get(`/api/hr/payroll/records/${s3Payroll.id}/salary-slip/url?expiresInSeconds=180`)
      .set('Authorization', `Bearer ${superToken}`)
      .expect(200);
    expect(slipUrlRes.body.storageDriver).toBe('S3');
    expect(slipUrlRes.body.expiresInSeconds).toBe(180);
    expect(slipUrlRes.body.downloadUrl).toContain('X-Amz-Expires=180');
    expect(JSON.stringify(slipUrlRes.body)).not.toContain('super-secret-aws-key-never-expose');

    const storedRecord = store.payrollRecords.find((r) => r.id === s3Payroll.id)!;
    expect(s3Objects.has(storedRecord.salarySlipKey)).toBe(true);
    expect(s3Objects.get(storedRecord.salarySlipKey)!.body.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(fs.existsSync(path.join(testUploadRoot, storedRecord.salarySlipKey))).toBe(false);
  }, 25000);
});
