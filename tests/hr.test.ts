import crypto from 'node:crypto';
import * as OTPAuth from 'otpauth';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { Prisma, PrismaClient, UserRole } from '@prisma/client';
import { createApp } from '../src/app';
import { resetEnvCacheForTests } from '../src/config/env';
import { resetHrBootstrapCacheForTests } from '../src/modules/hr/hr.bootstrap';
import { EmailMessage, EmailSender } from '../src/services/email.service';
import { OtpSender } from '../src/services/otp.service';
import { performOneTimeSetup } from '../src/services/setup.service';
import { SmsSender } from '../src/services/sms.service';

interface HrInMemoryStore {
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

function createFakeHrPrisma(): { prisma: PrismaClient; store: HrInMemoryStore } {
  const store: HrInMemoryStore = {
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
  };

  let txQueue = Promise.resolve();

  function cloneStore(): HrInMemoryStore {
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
    };
  }

  function restoreStore(snapshot: HrInMemoryStore): void {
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
      if (!where.OR.some((clause: any) => matchDepartmentWhere(d, clause))) return false;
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
    if (where.bloodGroup && e.bloodGroup !== where.bloodGroup) return false;
    if (where.joiningDate && !matchDateFilter(e.joiningDate, where.joiningDate)) return false;
    if (where.employeeDepartments?.some) {
      const someClause = where.employeeDepartments.some;
      const matched = store.employeeDepartments.some(
        (ed) =>
          ed.employeeId === e.id &&
          (!someClause.departmentId || matchIdFilter(ed.departmentId, someClause.departmentId)),
      );
      if (!matched) return false;
    }
    if (where.user) {
      const user = store.users.find((u) => u.id === e.userId);
      if (!user || !matchUserWhere(user, where.user)) return false;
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
    const out = { ...e };
    if (include?.user) {
      const user = { ...store.users.find((u) => u.id === e.userId) };
      if (typeof include.user === 'object' && include.user.include?.departmentRoles) {
        user.departmentRoles = store.userDepartmentRoles
          .filter((udr) => udr.userId === user.id)
          .map((udr) => ({
            ...udr,
            role: { ...store.roles.find((r) => r.id === udr.roleId) },
          }));
      }
      out.user = user;
    }
    if (include?.company) {
      out.company = { ...store.companies.find((c) => c.id === e.companyId) };
    }
    if (include?.department) {
      out.department = { ...store.departments.find((d) => d.id === e.departmentId) };
    }
    if (include?.employeeDepartments) {
      out.employeeDepartments = store.employeeDepartments
        .filter((ed) => ed.employeeId === e.id)
        .map((ed) => ({
          ...ed,
          department: { ...store.departments.find((d) => d.id === ed.departmentId) },
        }));
    }
    return out;
  }

  function matchModuleWhere(m: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(m.id, where.id)) return false;
    if (where.companyId && m.companyId !== where.companyId) return false;
    if (where.isActive !== undefined && m.isActive !== where.isActive) return false;
    if (where.code && !matchesStringFilter(m.code, where.code)) return false;
    if (where.name && !matchesStringFilter(m.name, where.name)) return false;
    return true;
  }

  function matchRoleWhere(r: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(r.id, where.id)) return false;
    if (where.companyId && r.companyId !== where.companyId) return false;
    if (where.isActive !== undefined && r.isActive !== where.isActive) return false;
    if (where.departmentId !== undefined) {
      if (where.departmentId === null) {
        if (r.departmentId !== null) return false;
      } else if (!matchIdFilter(r.departmentId, where.departmentId)) {
        return false;
      }
    }
    if (where.name && !matchesStringFilter(r.name, where.name)) return false;
    if (where.code && !matchesStringFilter(r.code, where.code)) return false;
    return true;
  }

  function attachRoleIncludes(r: any, include: any): any {
    const out = { ...r };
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
          department: rp.departmentId
            ? { ...store.departments.find((d) => d.id === rp.departmentId) }
            : null,
          module: { ...store.modules.find((m) => m.id === rp.moduleId) },
        }));
    }
    if (include?._count?.select?.userDepartmentRoles) {
      out._count = {
        userDepartmentRoles: store.userDepartmentRoles.filter((u) => u.roleId === r.id).length,
      };
    }
    return out;
  }

  function matchAttendanceWhere(a: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(a.id, where.id)) return false;
    if (where.companyId && a.companyId !== where.companyId) return false;
    if (where.employeeId && !matchIdFilter(a.employeeId, where.employeeId)) return false;
    if (where.departmentId && !matchIdFilter(a.departmentId, where.departmentId)) return false;
    if (where.status && a.status !== where.status) return false;
    if (where.isLate !== undefined && a.isLate !== where.isLate) return false;
    if (where.attendanceDate && !matchDateFilter(a.attendanceDate, where.attendanceDate)) return false;
    if (where.checkInAt !== undefined && !matchDateFilter(a.checkInAt, where.checkInAt)) return false;
    if (where.checkOutAt !== undefined) {
      if (where.checkOutAt === null && a.checkOutAt !== null) return false;
      if (where.checkOutAt !== null && !matchDateFilter(a.checkOutAt, where.checkOutAt)) return false;
    }
    if (where.employee) {
      const emp = store.employees.find((e) => e.id === a.employeeId);
      if (!emp || !matchEmployeeWhere(emp, where.employee)) return false;
    }
    if (Array.isArray(where.OR)) {
      if (!where.OR.some((c: any) => matchAttendanceWhere(a, c))) return false;
    }
    return true;
  }

  function attachAttendanceIncludes(a: any, include: any): any {
    const out = { ...a };
    if (include?.employee) {
      const emp = store.employees.find((e) => e.id === a.employeeId);
      out.employee = emp ? attachEmployeeIncludes(emp, include.employee.include) : null;
    }
    if (include?.department) {
      out.department = { ...store.departments.find((d) => d.id === a.departmentId) };
    }
    if (include?.correctedBy) {
      const u = a.correctedById ? store.users.find((usr) => usr.id === a.correctedById) : null;
      out.correctedBy = u ? { id: u.id, name: u.name, email: u.email } : null;
    }
    return out;
  }

  function matchLeaveTypeWhere(lt: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(lt.id, where.id)) return false;
    if (where.companyId && lt.companyId !== where.companyId) return false;
    if (where.isActive !== undefined && lt.isActive !== where.isActive) return false;
    if (where.code && !matchesStringFilter(lt.code, where.code)) return false;
    if (where.name && !matchesStringFilter(lt.name, where.name)) return false;
    if (Array.isArray(where.OR)) {
      if (!where.OR.some((c: any) => matchLeaveTypeWhere(lt, c))) return false;
    }
    return true;
  }

  function matchLeaveRequestWhere(lr: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(lr.id, where.id)) return false;
    if (where.companyId && lr.companyId !== where.companyId) return false;
    if (where.employeeId && !matchIdFilter(lr.employeeId, where.employeeId)) return false;
    if (where.departmentId && !matchIdFilter(lr.departmentId, where.departmentId)) return false;
    if (where.leaveTypeId && !matchIdFilter(lr.leaveTypeId, where.leaveTypeId)) return false;
    if (where.status) {
      if (typeof where.status === 'string' && lr.status !== where.status) return false;
      if (typeof where.status === 'object' && Array.isArray(where.status.in)) {
        if (!where.status.in.includes(lr.status)) return false;
      }
    }
    if (where.startDate && !matchDateFilter(lr.startDate, where.startDate)) return false;
    if (where.endDate && !matchDateFilter(lr.endDate, where.endDate)) return false;
    if (where.employee) {
      const emp = store.employees.find((e) => e.id === lr.employeeId);
      if (!emp || !matchEmployeeWhere(emp, where.employee)) return false;
    }
    if (Array.isArray(where.OR)) {
      if (!where.OR.some((c: any) => matchLeaveRequestWhere(lr, c))) return false;
    }
    return true;
  }

  function attachLeaveRequestIncludes(lr: any, include: any): any {
    const out = { ...lr };
    if (include?.employee) {
      const emp = store.employees.find((e) => e.id === lr.employeeId);
      out.employee = emp ? attachEmployeeIncludes(emp, include.employee.include) : null;
    }
    if (include?.department) {
      out.department = { ...store.departments.find((d) => d.id === lr.departmentId) };
    }
    if (include?.leaveType) {
      out.leaveType = { ...store.leaveTypes.find((lt) => lt.id === lr.leaveTypeId) };
    }
    if (include?.reviewedBy) {
      const u = lr.reviewedById ? store.users.find((usr) => usr.id === lr.reviewedById) : null;
      out.reviewedBy = u ? { id: u.id, name: u.name, email: u.email } : null;
    }
    return out;
  }

  const client: any = {
    company: {
      create: async ({ data }: any) => {
        if (store.companies.some((c) => c.gstNumber === data.gstNumber)) throw makePrismaUniqueError();
        const record = { id: crypto.randomUUID(), ...data, createdAt: new Date(), updatedAt: new Date() };
        store.companies.push(record);
        return { ...record };
      },
      findUnique: async ({ where }: any) => {
        const found = store.companies.find((c) => c.id === where.id);
        return found ? { ...found } : null;
      },
    },
    user: {
      findFirst: async ({ where, select }: any) => {
        const found = store.users.find((u) => matchUserWhere(u, where));
        if (!found) return null;
        if (select?.employee) {
          const emp = store.employees.find((e) => e.userId === found.id) ?? null;
          return {
            ...found,
            employee: emp ? attachEmployeeIncludes(emp, { employeeDepartments: true }) : null,
          };
        }
        return { ...found };
      },
      findUnique: async ({ where, include }: any) => {
        const user = store.users.find((u) => {
          if (where.id && u.id !== where.id) return false;
          if (where.email && u.email !== where.email) return false;
          if (where.mobileNumber && u.mobileNumber !== where.mobileNumber) return false;
          return true;
        });
        if (!user) return null;
        const out = { ...user };
        if (include?.company) out.company = { ...store.companies.find((c) => c.id === user.companyId) };
        return out;
      },
      create: async ({ data }: any) => {
        if (
          store.users.some(
            (u) =>
              u.email === data.email ||
              u.mobileNumber === data.mobileNumber ||
              (data.role === UserRole.SUPER_ADMIN && u.role === UserRole.SUPER_ADMIN),
          )
        ) {
          throw makePrismaUniqueError();
        }
        const record = {
          id: crypto.randomUUID(),
          adminAccessMode: 'FULL',
          address: null,
          mustChangePassword: true,
          mfaEnabled: false,
          mfaSecretEncrypted: null,
          mfaPendingSecretEncrypted: null,
          isActive: true,
          lastLoginAt: null,
          createdById: null,
          updatedById: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.users.push(record);
        return { ...record };
      },
      update: async ({ where, data }: any) => {
        const idx = store.users.findIndex((u) => u.id === where.id);
        if (idx === -1) throw new Error('User not found');
        store.users[idx] = { ...store.users[idx], ...data, updatedAt: new Date() };
        return { ...store.users[idx] };
      },
      delete: async ({ where }: any) => {
        const idx = store.users.findIndex((u) => u.id === where.id);
        if (idx === -1) throw new Error('User not found');
        return store.users.splice(idx, 1)[0];
      },
    },
    department: {
      findFirst: async ({ where }: any) => {
        const found = store.departments.find((d) => matchDepartmentWhere(d, where));
        return found ? { ...found } : null;
      },
      findMany: async ({ where = {}, skip = 0, take }: any) => {
        const filtered = store.departments
          .filter((d) => matchDepartmentWhere(d, where))
          .sort((a, b) => a.name.localeCompare(b.name));
        const sliced = take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
        return sliced.map((d) => ({
          ...d,
          _count: {
            employeeDepartments: store.employeeDepartments.filter((ed) => ed.departmentId === d.id).length,
          },
        }));
      },
      count: async ({ where }: any) => store.departments.filter((d) => matchDepartmentWhere(d, where)).length,
      create: async ({ data }: any) => {
        const record = {
          id: crypto.randomUUID(),
          code: null,
          description: null,
          isActive: true,
          createdById: null,
          updatedById: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.departments.push(record);
        return { ...record, _count: { employeeDepartments: 0 } };
      },
    },
    employee: {
      findFirst: async ({ where, include }: any) => {
        const found = store.employees.find((e) => matchEmployeeWhere(e, where));
        return found ? attachEmployeeIncludes(found, include) : null;
      },
      count: async ({ where }: any) => store.employees.filter((e) => matchEmployeeWhere(e, where)).length,
      findMany: async ({ where, include, skip = 0, take, orderBy }: any) => {
        let filtered = store.employees.filter((e) => matchEmployeeWhere(e, where));
        if (Array.isArray(orderBy)) {
          filtered = filtered.sort((a, b) => {
            const jd = (b.joiningDate?.getTime?.() ?? 0) - (a.joiningDate?.getTime?.() ?? 0);
            return jd !== 0 ? jd : b.createdAt.getTime() - a.createdAt.getTime();
          });
        } else {
          filtered = filtered.sort((a, b) => a.employeeCode.localeCompare(b.employeeCode));
        }
        const sliced = take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
        return sliced.map((e) => attachEmployeeIncludes(e, include));
      },
      create: async ({ data }: any) => {
        const record = {
          id: crypto.randomUUID(),
          photoUrl: null,
          joiningDate: new Date(),
          createdById: null,
          updatedById: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.employees.push(record);
        return { ...record };
      },
      update: async ({ where, data }: any) => {
        const idx = store.employees.findIndex((e) => e.id === where.id);
        if (idx === -1) throw new Error('Employee not found');
        store.employees[idx] = { ...store.employees[idx], ...data, updatedAt: new Date() };
        return { ...store.employees[idx] };
      },
      delete: async ({ where }: any) => {
        const idx = store.employees.findIndex((e) => e.id === where.id);
        if (idx === -1) throw new Error('Employee not found');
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
        const record = {
          id: crypto.randomUUID(),
          isPrimary: false,
          assignedById: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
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
        store.modules.filter((m) => matchModuleWhere(m, where)).sort((a, b) => a.name.localeCompare(b.name)),
      create: async ({ data }: any) => {
        const record = {
          id: crypto.randomUUID(),
          description: null,
          isActive: true,
          createdById: null,
          updatedById: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.modules.push(record);
        return { ...record };
      },
    },
    role: {
      findFirst: async ({ where, include }: any) => {
        const found = store.roles.find((r) => matchRoleWhere(r, where));
        return found ? attachRoleIncludes(found, include) : null;
      },
      create: async ({ data }: any) => {
        const record = {
          id: crypto.randomUUID(),
          departmentId: null,
          code: null,
          description: null,
          isActive: true,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.roles.push(record);
        return { ...record };
      },
      update: async ({ where, data, include }: any) => {
        const idx = store.roles.findIndex((r) => r.id === where.id);
        store.roles[idx] = { ...store.roles[idx], ...data, updatedAt: new Date() };
        return attachRoleIncludes(store.roles[idx], include);
      },
    },
    rolePermission: {
      create: async ({ data }: any) => {
        const record = {
          id: crypto.randomUUID(),
          departmentId: null,
          canRead: false,
          canWrite: false,
          canEdit: false,
          canDelete: false,
          canApprove: false,
          canExport: false,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.rolePermissions.push(record);
        return { ...record };
      },
      deleteMany: async ({ where }: any) => {
        const before = store.rolePermissions.length;
        store.rolePermissions = store.rolePermissions.filter((rp) => rp.roleId !== where.roleId);
        return { count: before - store.rolePermissions.length };
      },
    },
    userDepartmentRole: {
      findFirst: async ({ where }: any) => {
        const found = store.userDepartmentRoles.find(
          (u) =>
            (!where.userId || u.userId === where.userId) &&
            (!where.departmentId || u.departmentId === where.departmentId) &&
            (!where.roleId || u.roleId === where.roleId),
        );
        return found ? { ...found } : null;
      },
      findMany: async ({ where, include }: any) =>
        store.userDepartmentRoles
          .filter(
            (u) =>
              (!where?.userId || u.userId === where.userId) &&
              (!where?.companyId || u.companyId === where.companyId) &&
              (!where?.departmentId || u.departmentId === where.departmentId),
          )
          .map((u) => ({
            ...u,
            ...(include?.department ? { department: { ...store.departments.find((d) => d.id === u.departmentId) } } : {}),
            ...(include?.role
              ? { role: attachRoleIncludes(store.roles.find((r) => r.id === u.roleId), include.role.include) }
              : {}),
          })),
      create: async ({ data }: any) => {
        const record = { id: crypto.randomUUID(), ...data, createdAt: new Date(), updatedAt: new Date() };
        store.userDepartmentRoles.push(record);
        return { ...record };
      },
      deleteMany: async ({ where }: any) => {
        const before = store.userDepartmentRoles.length;
        store.userDepartmentRoles = store.userDepartmentRoles.filter((u) => {
          if (where.userId && u.userId !== where.userId) return true;
          if (where.departmentId && !matchIdFilter(u.departmentId, where.departmentId)) return true;
          return false;
        });
        return { count: before - store.userDepartmentRoles.length };
      },
    },
    userDepartmentPermission: {
      findMany: async ({ where, include }: any) =>
        store.userDepartmentPermissions
          .filter(
            (u) =>
              (!where?.userId || u.userId === where.userId) &&
              (!where?.companyId || u.companyId === where.companyId) &&
              (!where?.departmentId || u.departmentId === where.departmentId),
          )
          .map((u) => ({
            ...u,
            ...(include?.department ? { department: { ...store.departments.find((d) => d.id === u.departmentId) } } : {}),
            ...(include?.module ? { module: { ...store.modules.find((m) => m.id === u.moduleId) } } : {}),
          })),
      create: async ({ data }: any) => {
        const record = {
          id: crypto.randomUUID(),
          canRead: false,
          canWrite: false,
          canEdit: false,
          canDelete: false,
          canApprove: false,
          canExport: false,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.userDepartmentPermissions.push(record);
        return { ...record };
      },
      deleteMany: async ({ where }: any) => {
        const before = store.userDepartmentPermissions.length;
        store.userDepartmentPermissions = store.userDepartmentPermissions.filter((u) => {
          if (where.userId && u.userId !== where.userId) return true;
          if (where.departmentId && !matchIdFilter(u.departmentId, where.departmentId)) return true;
          return false;
        });
        return { count: before - store.userDepartmentPermissions.length };
      },
    },
    hrSettings: {
      findUnique: async ({ where }: any) => {
        const found = store.hrSettings.find((s) => s.companyId === where.companyId);
        return found ? { ...found } : null;
      },
      create: async ({ data }: any) => {
        if (store.hrSettings.some((s) => s.companyId === data.companyId)) throw makePrismaUniqueError();
        const record = { ...data, createdAt: new Date(), updatedAt: new Date() };
        store.hrSettings.push(record);
        return { ...record };
      },
      update: async ({ where, data }: any) => {
        const idx = store.hrSettings.findIndex((s) => s.companyId === where.companyId);
        store.hrSettings[idx] = { ...store.hrSettings[idx], ...data, updatedAt: new Date() };
        return { ...store.hrSettings[idx] };
      },
    },
    attendanceRecord: {
      findFirst: async ({ where, include, orderBy }: any) => {
        let matches = store.attendanceRecords.filter((a) => matchAttendanceWhere(a, where));
        if (orderBy?.checkInAt === 'desc') {
          matches = matches.sort((a, b) => (b.checkInAt?.getTime() ?? 0) - (a.checkInAt?.getTime() ?? 0));
        }
        return matches[0] ? attachAttendanceIncludes(matches[0], include) : null;
      },
      findUnique: async ({ where, include }: any) => {
        const key = where.employeeId_attendanceDate;
        const found = store.attendanceRecords.find(
          (a) =>
            a.employeeId === key.employeeId &&
            a.attendanceDate.getTime() === key.attendanceDate.getTime(),
        );
        return found ? attachAttendanceIncludes(found, include) : null;
      },
      count: async ({ where }: any) =>
        store.attendanceRecords.filter((a) => matchAttendanceWhere(a, where)).length,
      findMany: async ({ where, include, skip = 0, take }: any) => {
        const filtered = store.attendanceRecords
          .filter((a) => matchAttendanceWhere(a, where))
          .sort((a, b) => b.attendanceDate.getTime() - a.attendanceDate.getTime());
        const sliced = take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
        return sliced.map((a) => attachAttendanceIncludes(a, include));
      },
      create: async ({ data, include }: any) => {
        if (
          store.attendanceRecords.some(
            (a) =>
              a.employeeId === data.employeeId &&
              a.attendanceDate.getTime() === data.attendanceDate.getTime(),
          )
        ) {
          throw makePrismaUniqueError();
        }
        const record = {
          id: crypto.randomUUID(),
          isCorrected: false,
          correctionReason: null,
          correctedById: null,
          correctedAt: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.attendanceRecords.push(record);
        return attachAttendanceIncludes(record, include);
      },
      update: async ({ where, data, include }: any) => {
        const idx = store.attendanceRecords.findIndex((a) => a.id === where.id);
        store.attendanceRecords[idx] = { ...store.attendanceRecords[idx], ...data, updatedAt: new Date() };
        return attachAttendanceIncludes(store.attendanceRecords[idx], include);
      },
      delete: async ({ where }: any) => {
        const idx = store.attendanceRecords.findIndex((a) => a.id === where.id);
        return store.attendanceRecords.splice(idx, 1)[0];
      },
    },
    leaveType: {
      count: async ({ where }: any) =>
        store.leaveTypes.filter((lt) => matchLeaveTypeWhere(lt, where)).length,
      findFirst: async ({ where }: any) => {
        const found = store.leaveTypes.find((lt) => matchLeaveTypeWhere(lt, where));
        return found ? { ...found } : null;
      },
      findMany: async ({ where }: any) =>
        store.leaveTypes
          .filter((lt) => matchLeaveTypeWhere(lt, where))
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((lt) => ({ ...lt })),
      create: async ({ data }: any) => {
        const record = { id: crypto.randomUUID(), ...data, createdAt: new Date(), updatedAt: new Date() };
        store.leaveTypes.push(record);
        return { ...record };
      },
      update: async ({ where, data }: any) => {
        const idx = store.leaveTypes.findIndex((lt) => lt.id === where.id);
        store.leaveTypes[idx] = { ...store.leaveTypes[idx], ...data, updatedAt: new Date() };
        return { ...store.leaveTypes[idx] };
      },
      delete: async ({ where }: any) => {
        const idx = store.leaveTypes.findIndex((lt) => lt.id === where.id);
        return store.leaveTypes.splice(idx, 1)[0];
      },
    },
    leaveBalance: {
      findUnique: async ({ where }: any) => {
        const k = where.employeeId_leaveTypeId_year;
        const found = store.leaveBalances.find(
          (lb) => lb.employeeId === k.employeeId && lb.leaveTypeId === k.leaveTypeId && lb.year === k.year,
        );
        return found ? { ...found } : null;
      },
      findMany: async ({ where, include }: any) =>
        store.leaveBalances
          .filter(
            (lb) =>
              (!where?.companyId || lb.companyId === where.companyId) &&
              (!where?.employeeId || lb.employeeId === where.employeeId) &&
              (!where?.year || lb.year === where.year),
          )
          .map((lb) => ({
            ...lb,
            ...(include?.leaveType
              ? { leaveType: { ...store.leaveTypes.find((lt) => lt.id === lb.leaveTypeId) } }
              : {}),
          })),
      create: async ({ data, include }: any) => {
        const record = { id: crypto.randomUUID(), ...data, createdAt: new Date(), updatedAt: new Date() };
        store.leaveBalances.push(record);
        return {
          ...record,
          ...(include?.leaveType
            ? { leaveType: { ...store.leaveTypes.find((lt) => lt.id === record.leaveTypeId) } }
            : {}),
        };
      },
      update: async ({ where, data, include }: any) => {
        const idx = store.leaveBalances.findIndex((lb) => lb.id === where.id);
        store.leaveBalances[idx] = { ...store.leaveBalances[idx], ...data, updatedAt: new Date() };
        const rec = store.leaveBalances[idx];
        return {
          ...rec,
          ...(include?.leaveType
            ? { leaveType: { ...store.leaveTypes.find((lt) => lt.id === rec.leaveTypeId) } }
            : {}),
        };
      },
      deleteMany: async ({ where }: any) => {
        const before = store.leaveBalances.length;
        store.leaveBalances = store.leaveBalances.filter((lb) => lb.leaveTypeId !== where.leaveTypeId);
        return { count: before - store.leaveBalances.length };
      },
    },
    leaveRequest: {
      count: async ({ where }: any) =>
        store.leaveRequests.filter((lr) => matchLeaveRequestWhere(lr, where)).length,
      findFirst: async ({ where, include }: any) => {
        const found = store.leaveRequests.find((lr) => matchLeaveRequestWhere(lr, where));
        return found ? attachLeaveRequestIncludes(found, include) : null;
      },
      findMany: async ({ where, include, skip = 0, take }: any) => {
        const filtered = store.leaveRequests
          .filter((lr) => matchLeaveRequestWhere(lr, where))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        const sliced = take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
        return sliced.map((lr) => attachLeaveRequestIncludes(lr, include));
      },
      create: async ({ data, include }: any) => {
        const record = {
          id: crypto.randomUUID(),
          reviewedById: null,
          reviewedAt: null,
          reviewComment: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.leaveRequests.push(record);
        return attachLeaveRequestIncludes(record, include);
      },
      update: async ({ where, data, include }: any) => {
        const idx = store.leaveRequests.findIndex((lr) => lr.id === where.id);
        store.leaveRequests[idx] = { ...store.leaveRequests[idx], ...data, updatedAt: new Date() };
        return attachLeaveRequestIncludes(store.leaveRequests[idx], include);
      },
      delete: async ({ where }: any) => {
        const idx = store.leaveRequests.findIndex((lr) => lr.id === where.id);
        return store.leaveRequests.splice(idx, 1)[0];
      },
    },
    otpCode: {
      create: async ({ data }: any) => {
        const record = { id: crypto.randomUUID(), consumedAt: null, attempts: 0, ...data, createdAt: new Date() };
        store.otpCodes.push(record);
        return { ...record };
      },
      findFirst: async () => null,
      updateMany: async () => ({ count: 0 }),
    },
    auditLog: {
      create: async ({ data }: any) => {
        const record = { id: crypto.randomUUID(), ...data, createdAt: new Date() };
        store.auditLogs.push(record);
        return record;
      },
      count: async ({ where }: any) =>
        store.auditLogs.filter((l) => {
          if (where?.action && l.action !== where.action) return false;
          if (where?.entityType) {
            if (typeof where.entityType === 'string' && l.entityType !== where.entityType) return false;
            if (where.entityType.in && !where.entityType.in.includes(l.entityType)) return false;
          }
          if (where?.actor?.companyId) {
            const actor = store.users.find((u) => u.id === l.actorId);
            if (!actor || actor.companyId !== where.actor.companyId) return false;
          }
          return true;
        }).length,
      findMany: async ({ where, include, skip = 0, take }: any) => {
        const filtered = store.auditLogs
          .filter((l) => {
            if (where?.action && l.action !== where.action) return false;
            if (where?.entityType) {
              if (typeof where.entityType === 'string' && l.entityType !== where.entityType) return false;
              if (where.entityType.in && !where.entityType.in.includes(l.entityType)) return false;
            }
            if (where?.actor?.companyId) {
              const actor = store.users.find((u) => u.id === l.actorId);
              if (!actor || actor.companyId !== where.actor.companyId) return false;
            }
            return true;
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        const sliced = take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
        return sliced.map((l) => ({
          ...l,
          ...(include?.actor
            ? {
                actor: (() => {
                  const u = store.users.find((usr) => usr.id === l.actorId);
                  return u ? { id: u.id, name: u.name, email: u.email, role: u.role } : null;
                })(),
              }
            : {}),
        }));
      },
    },
    $queryRaw: async (_strings: TemplateStringsArray, companyId: string) => {
      const next = (store.employeeSequences.get(companyId) ?? 0) + 1;
      store.employeeSequences.set(companyId, next);
      return [{ last_value: next }];
    },
    $transaction: async (fn: (tx: any) => Promise<any>) => {
      const run = txQueue.then(async () => {
        const snapshot = cloneStore();
        try {
          return await fn(client);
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

  return { prisma: client as PrismaClient, store };
}

class FakeEmailSender implements EmailSender {
  public readonly sent: EmailMessage[] = [];
  async sendEmail(message: EmailMessage): Promise<void> {
    this.sent.push(message);
  }
}

class FakeSmsSender implements SmsSender {
  public readonly sent: Array<{ to: string; message: string }> = [];
  async sendSms(to: string, message: string): Promise<void> {
    this.sent.push({ to, message });
  }
}

class FakeOtpSender implements OtpSender {
  async sendOtp(): Promise<void> {}
}

function extractTemporaryPassword(text: string): string {
  const match = text.match(/Temporary Password\s*:\s*([^\s]+)/i);
  if (!match) throw new Error(`Temporary password not found in: ${text}`);
  return match[1];
}

async function onboardUserWithEmailPassword(
  app: ReturnType<typeof createApp>,
  email: string,
  initialPassword: string,
  newPassword: string,
): Promise<string> {
  const loginRes = await request(app)
    .post('/api/auth/login/email')
    .send({ email, password: initialPassword })
    .expect(200);

  const onboardingToken = (loginRes.body.challengeToken ?? loginRes.body.token) as string;
  if (loginRes.body.nextStep === 'CHANGE_PASSWORD' || loginRes.body.mustChangePassword) {
    await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${onboardingToken}`)
      .send({ newPassword })
      .expect(200);
  }

  const setupRes = await request(app)
    .post('/api/auth/mfa/setup')
    .set('Authorization', `Bearer ${onboardingToken}`)
    .expect(200);

  const totp = new OTPAuth.TOTP({
    secret: OTPAuth.Secret.fromBase32(setupRes.body.manualEntryKey),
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

describe('HR Management Module (Dashboard, Employees & ID Cards, Attendance, Leave, Granular RBAC)', () => {
  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/rajiv_erp';
    process.env.JWT_SECRET = 'test-jwt-secret-key-at-least-32-characters-long';
    process.env.MFA_ENCRYPTION_KEY = 'test-mfa-encryption-key-32-chars-minimum';
    process.env.OTP_HMAC_SECRET = 'test-otp-hmac-secret-key-32-chars-minimum';
    process.env.APP_LOGIN_URL = 'http://localhost:3000';
    resetEnvCacheForTests();
    resetHrBootstrapCacheForTests();
  });

  it('supports HR Dashboard, Digital ID Cards + QR scan, Attendance check-in/out + corrections, Leave workflows, and granular Read/Create/Update/Delete/Approve/Export RBAC', async () => {
    const { prisma, store } = createFakeHrPrisma();
    const emailSender = new FakeEmailSender();
    const smsSender = new FakeSmsSender();
    const app = createApp({
      prisma,
      emailSender,
      smsSender,
      otpSender: new FakeOtpSender(),
    });

    await performOneTimeSetup(prisma, {
      superAdmin: {
        name: 'Dr. Rajiv Kumar',
        email: 'super@rajivclinic.in',
        mobileNumber: '+919800000001',
        password: 'SuperPassword@123',
      },
      company: {
        name: 'Rajiv Homoeopathy Clinic & Pharmacy',
        address: '100 Clinic Road, Ranchi',
        gstNumber: '20AAPFU0939F1ZV',
        contactNumber: '+919800000000',
        email: 'care@rajivclinic.in',
      },
    });

    const superToken = await onboardUserWithEmailPassword(
      app,
      'super@rajivclinic.in',
      'SuperPassword@123',
      'SuperNewPass@123',
    );

    // Bootstrap HR modules & default leave types
    const bootRes = await request(app)
      .post('/api/hr/bootstrap')
      .set('Authorization', `Bearer ${superToken}`)
      .expect(200);

    expect(bootRes.body.initialized).toBe(true);
    expect(bootRes.body.modules).toEqual([
      'HR_DASHBOARD',
      'EMPLOYEES',
      'HR_ATTENDANCE',
      'HR_LEAVE',
      'HR_DOCUMENTS',
      'HR_PAYROLL',
    ]);

    // Create two clinic departments
    const deptClinicRes = await request(app)
      .post('/api/departments')
      .set('Authorization', `Bearer ${superToken}`)
      .send({ name: 'Ranchi Clinic', code: 'RNC_CLINIC' })
      .expect(201);
    const deptClinicId = deptClinicRes.body.department.id;

    const deptPharmacyRes = await request(app)
      .post('/api/departments')
      .set('Authorization', `Bearer ${superToken}`)
      .send({ name: 'Delhi Pharmacy', code: 'DEL_PHARM' })
      .expect(201);
    const deptPharmacyId = deptPharmacyRes.body.department.id;

    // Create 3 employees via HR endpoint (reusing existing sequential EMP-0001..0003)
    const hrExecRes = await request(app)
      .post('/api/hr/employees')
      .set('Authorization', `Bearer ${superToken}`)
      .send({
        name: 'Neha HR Executive',
        email: 'neha.hr@rajivclinic.in',
        mobileNumber: '9811111111',
        address: 'Ranchi Main Branch',
        designation: 'HR Executive',
        departmentId: deptClinicId,
        bloodGroup: 'O+',
        joiningDate: '2026-01-15',
      })
      .expect(201);
    expect(hrExecRes.body.employee.employeeId).toBe('EMP-0001');
    const hrExecId = hrExecRes.body.employee.id;
    const hrExecTempPass = extractTemporaryPassword(emailSender.sent.at(-1)!.text);

    const doctorRes = await request(app)
      .post('/api/hr/employees')
      .set('Authorization', `Bearer ${superToken}`)
      .send({
        name: 'Dr. Aarav Sharma',
        email: 'aarav.doc@rajivclinic.in',
        mobileNumber: '9822222222',
        address: 'Ranchi Clinic Sector 2',
        designation: 'Senior Homoeopath',
        departmentId: deptClinicId,
        bloodGroup: 'A+',
        joiningDate: '2026-02-01',
      })
      .expect(201);
    expect(doctorRes.body.employee.employeeId).toBe('EMP-0002');
    const doctorId = doctorRes.body.employee.id;
    const doctorTempPass = extractTemporaryPassword(emailSender.sent.at(-1)!.text);

    const pharmacistRes = await request(app)
      .post('/api/hr/employees')
      .set('Authorization', `Bearer ${superToken}`)
      .send({
        name: 'Rohan Pharmacist',
        email: 'rohan.pharm@rajivclinic.in',
        mobileNumber: '9833333333',
        address: 'Delhi Karol Bagh Pharmacy',
        designation: 'Chief Pharmacist',
        departmentId: deptPharmacyId,
        bloodGroup: 'B+',
        joiningDate: '2026-03-10',
      })
      .expect(201);
    expect(pharmacistRes.body.employee.employeeId).toBe('EMP-0003');
    const pharmacistId = pharmacistRes.body.employee.id;
    const pharmacistTempPass = extractTemporaryPassword(emailSender.sent.at(-1)!.text);

    // Create HR Executive Role (Employee read/create, Attendance read, Leave read/create — NO Dashboard, NO Approve, NO Export)
    const hrExecRoleRes = await request(app)
      .post('/api/roles')
      .set('Authorization', `Bearer ${superToken}`)
      .send({
        name: 'HR Executive Role',
        code: 'HR_EXEC',
        permissions: [
          { moduleCode: 'EMPLOYEES', canRead: true, canWrite: true },
          { moduleCode: 'HR_ATTENDANCE', canRead: true },
          { moduleCode: 'HR_LEAVE', canRead: true, canWrite: true },
        ],
      })
      .expect(201);

    await request(app)
      .post(`/api/employees/${hrExecId}/roles`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({ departmentId: deptClinicId, roleIds: [hrExecRoleRes.body.role.id] })
      .expect(200);

    // Create Scoped HR Manager Admin for Ranchi Clinic with full HR permissions including Approve & Export
    const hrManagerRes = await request(app)
      .post('/api/admins')
      .set('Authorization', `Bearer ${superToken}`)
      .send({
        name: 'Kavita HR Manager',
        email: 'kavita.mgr@rajivclinic.in',
        mobileNumber: '9844444444',
        address: 'Ranchi HQ',
        accessMode: 'SCOPED',
        permissions: [
          {
            departmentId: deptClinicId,
            moduleCode: 'HR_DASHBOARD',
            canRead: true,
          },
          {
            departmentId: deptClinicId,
            moduleCode: 'EMPLOYEES',
            canRead: true,
            canWrite: true,
            canEdit: true,
            canDelete: true,
            canExport: true,
          },
          {
            departmentId: deptClinicId,
            moduleCode: 'HR_ATTENDANCE',
            canRead: true,
            canWrite: true,
            canEdit: true,
            canExport: true,
          },
          {
            departmentId: deptClinicId,
            moduleCode: 'HR_LEAVE',
            canRead: true,
            canWrite: true,
            canEdit: true,
            canApprove: true,
            canExport: true,
          },
        ],
      })
      .expect(201);
    const hrMgrTempPass = extractTemporaryPassword(emailSender.sent.at(-1)!.text);

    const hrExecToken = await onboardUserWithEmailPassword(
      app,
      'neha.hr@rajivclinic.in',
      hrExecTempPass,
      'ExecPass@123',
    );
    const doctorToken = await onboardUserWithEmailPassword(
      app,
      'aarav.doc@rajivclinic.in',
      doctorTempPass,
      'DoctorPass@123',
    );
    const pharmacistToken = await onboardUserWithEmailPassword(
      app,
      'rohan.pharm@rajivclinic.in',
      pharmacistTempPass,
      'PharmPass@123',
    );
    const hrMgrToken = await onboardUserWithEmailPassword(
      app,
      'kavita.mgr@rajivclinic.in',
      hrMgrTempPass,
      'MgrPass@123',
    );

    // --- 1. Digital ID Card + QR/Barcode Scanning & Permission Checks ---
    const idCardRes = await request(app)
      .get(`/api/hr/employees/${doctorId}/id-card`)
      .set('Authorization', `Bearer ${hrExecToken}`)
      .expect(200);

    expect(idCardRes.body.idCard.employee.employeeId).toBe('EMP-0002');
    expect(idCardRes.body.idCard.qrCodeDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(idCardRes.body.idCard.barcodeSvg).toContain('<svg');
    expect(idCardRes.body.idCard.qrPayload).toContain('EMP-0002');

    // Download SVG ID Card
    const downloadSvgRes = await request(app)
      .get(`/api/hr/employees/${doctorId}/id-card/download?format=svg`)
      .set('Authorization', `Bearer ${hrExecToken}`)
      .expect(200);
    expect(downloadSvgRes.headers['content-type']).toContain('image/svg+xml');
    expect(downloadSvgRes.headers['content-disposition']).toContain('EMP-0002-id-card.svg');
    const svgBody = downloadSvgRes.text ?? Buffer.from(downloadSvgRes.body).toString('utf8');
    expect(svgBody).toContain('Dr. Aarav Sharma');

    // QR Scan with valid HR permission opens doctor profile
    const scanOkRes = await request(app)
      .get(`/api/hr/employees/scan?code=${encodeURIComponent(idCardRes.body.idCard.qrPayload)}`)
      .set('Authorization', `Bearer ${hrExecToken}`)
      .expect(200);
    expect(scanOkRes.body.employee.employeeId).toBe('EMP-0002');

    // Doctor cannot scan Pharmacist's ID card (no EMPLOYEES READ permission)
    await request(app)
      .get('/api/hr/employees/scan?code=EMP-0003')
      .set('Authorization', `Bearer ${doctorToken}`)
      .expect(403);

    // Doctor CAN scan their own ID card
    const selfScanRes = await request(app)
      .get('/api/hr/employees/scan?code=EMP-0002')
      .set('Authorization', `Bearer ${doctorToken}`)
      .expect(200);
    expect(selfScanRes.body.employee.id).toBe(doctorId);

    // HR Executive cannot view HR Dashboard (no HR_DASHBOARD permission)
    await request(app)
      .get('/api/hr/dashboard')
      .set('Authorization', `Bearer ${hrExecToken}`)
      .expect(403);

    // --- 2. Attendance Management ---
    // Doctor checks in
    const checkInRes = await request(app)
      .post('/api/hr/attendance/check-in')
      .set('Authorization', `Bearer ${doctorToken}`)
      .send({ notes: 'Morning OPD shift' })
      .expect(201);
    const doctorAttendanceId = checkInRes.body.record.id;
    expect(checkInRes.body.record.status).toBe('PRESENT');

    // Duplicate check-in without checkout must fail
    const dupCheckInRes = await request(app)
      .post('/api/hr/attendance/check-in')
      .set('Authorization', `Bearer ${doctorToken}`)
      .send({})
      .expect(409);
    expect(dupCheckInRes.body.error.code).toBe('ALREADY_CHECKED_IN');

    // Doctor checks out
    const checkOutRes = await request(app)
      .post('/api/hr/attendance/check-out')
      .set('Authorization', `Bearer ${doctorToken}`)
      .send({ notes: 'Completed OPD' })
      .expect(200);
    expect(checkOutRes.body.record.checkOutAt).toBeTruthy();

    // Doctor cannot check in again on same day
    await request(app)
      .post('/api/hr/attendance/check-in')
      .set('Authorization', `Bearer ${doctorToken}`)
      .send({})
      .expect(409);

    // HR Executive can read attendance, CANNOT correct attendance (no EDIT) and CANNOT export (no EXPORT)
    await request(app)
      .get('/api/hr/attendance/daily')
      .set('Authorization', `Bearer ${hrExecToken}`)
      .expect(200);

    await request(app)
      .patch(`/api/hr/attendance/${doctorAttendanceId}`)
      .set('Authorization', `Bearer ${hrExecToken}`)
      .send({
        checkInAt: '2026-11-27T04:00:00.000Z',
        checkOutAt: '2026-11-27T12:30:00.000Z',
        correctionReason: 'Shift correction attempt',
      })
      .expect(403);

    await request(app)
      .get('/api/hr/attendance/reports?format=csv')
      .set('Authorization', `Bearer ${hrExecToken}`)
      .expect(403);

    // Authorized HR Manager corrects attendance -> recalculates workingMinutes (8.5h = 510m) & logs audit
    const correctedRes = await request(app)
      .patch(`/api/hr/attendance/${doctorAttendanceId}`)
      .set('Authorization', `Bearer ${hrMgrToken}`)
      .send({
        checkInAt: '2026-11-27T04:00:00.000Z',
        checkOutAt: '2026-11-27T12:30:00.000Z',
        correctionReason: 'Biometric sync delay',
      })
      .expect(200);
    expect(correctedRes.body.record.workingMinutes).toBe(510);
    expect(correctedRes.body.record.workingHours).toBe(8.5);
    expect(correctedRes.body.record.isCorrected).toBe(true);

    // Authorized HR Manager exports attendance CSV
    const exportAttRes = await request(app)
      .get('/api/hr/attendance/reports?format=csv')
      .set('Authorization', `Bearer ${hrMgrToken}`)
      .expect(200);
    expect(exportAttRes.headers['content-type']).toContain('text/csv');
    expect(exportAttRes.text).toContain('EMP-0002');
    expect(exportAttRes.text).not.toContain('EMP-0003'); // Scoped to Ranchi Clinic only

    // Monthly attendance summary
    const todayDate = new Date();
    const monthlyRes = await request(app)
      .get(
        `/api/hr/attendance/monthly?year=${todayDate.getUTCFullYear()}&month=${todayDate.getUTCMonth() + 1}`,
      )
      .set('Authorization', `Bearer ${hrMgrToken}`)
      .expect(200);
    expect(monthlyRes.body.items.length).toBe(2); // HR Exec + Doctor in Ranchi Clinic

    // --- 3. Leave Management ---
    // Doctor views balances
    const myBalRes = await request(app)
      .get('/api/hr/leaves/me/balances?year=2026')
      .set('Authorization', `Bearer ${doctorToken}`)
      .expect(200);
    const casualLeave = myBalRes.body.balances.find((b: any) => b.leaveType.code === 'CL');
    expect(casualLeave.allocatedDays).toBe(12);
    expect(casualLeave.availableDays).toBe(12);

    // Doctor applies for 2 days leave (today & tomorrow or fixed future dates)
    const applyRes = await request(app)
      .post('/api/hr/leaves/requests')
      .set('Authorization', `Bearer ${doctorToken}`)
      .send({
        leaveTypeId: casualLeave.leaveType.id,
        startDate: '2026-12-10',
        endDate: '2026-12-11',
        reason: 'Family function out of station',
      })
      .expect(201);
    const leaveRequestId = applyRes.body.leaveRequest.id;
    expect(applyRes.body.leaveRequest.totalDays).toBe(2);
    expect(applyRes.body.leaveRequest.status).toBe('PENDING');

    // Overlapping leave request rejected with 409
    await request(app)
      .post('/api/hr/leaves/requests')
      .set('Authorization', `Bearer ${doctorToken}`)
      .send({
        leaveTypeId: casualLeave.leaveType.id,
        startDate: '2026-12-11',
        endDate: '2026-12-12',
        reason: 'Overlapping days',
      })
      .expect(409);

    // HR Executive lacks APPROVE permission -> 403
    await request(app)
      .post(`/api/hr/leaves/requests/${leaveRequestId}/approve`)
      .set('Authorization', `Bearer ${hrExecToken}`)
      .send({ comment: 'Trying without approve permission' })
      .expect(403);

    // Doctor cannot self-approve even if trying
    await request(app)
      .post(`/api/hr/leaves/requests/${leaveRequestId}/approve`)
      .set('Authorization', `Bearer ${doctorToken}`)
      .send({})
      .expect(403);

    // HR Manager approves Doctor's leave -> updates usedDays=2, pendingDays=0, availableDays=10
    const approveRes = await request(app)
      .post(`/api/hr/leaves/requests/${leaveRequestId}/approve`)
      .set('Authorization', `Bearer ${hrMgrToken}`)
      .send({ comment: 'Approved by HR Manager' })
      .expect(200);
    expect(approveRes.body.leaveRequest.status).toBe('APPROVED');

    const myBalAfterApprove = await request(app)
      .get('/api/hr/leaves/me/balances?year=2026')
      .set('Authorization', `Bearer ${doctorToken}`)
      .expect(200);
    const clAfter = myBalAfterApprove.body.balances.find((b: any) => b.leaveType.code === 'CL');
    expect(clAfter.usedDays).toBe(2);
    expect(clAfter.pendingDays).toBe(0);
    expect(clAfter.availableDays).toBe(10);

    // Pharmacist applies for leave for today so HR Dashboard shows Employees on Leave & Pending Leave Requests
    const todayIso = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const pharmBalRes = await request(app)
      .get('/api/hr/leaves/me/balances?year=2026')
      .set('Authorization', `Bearer ${pharmacistToken}`)
      .expect(200);
    const pharmCl = pharmBalRes.body.balances.find((b: any) => b.leaveType.code === 'CL');

    const pharmLeaveRes = await request(app)
      .post('/api/hr/leaves/requests')
      .set('Authorization', `Bearer ${pharmacistToken}`)
      .send({
        leaveTypeId: pharmCl.leaveType.id,
        startDate: todayIso,
        endDate: todayIso,
        reason: 'Urgent personal work',
      })
      .expect(201);

    // Scoped Ranchi HR Manager CANNOT approve Delhi Pharmacy employee's leave!
    await request(app)
      .post(`/api/hr/leaves/requests/${pharmLeaveRes.body.leaveRequest.id}/approve`)
      .set('Authorization', `Bearer ${hrMgrToken}`)
      .send({})
      .expect(403);

    // Super Admin approves Pharmacist's leave for today
    await request(app)
      .post(`/api/hr/leaves/requests/${pharmLeaveRes.body.leaveRequest.id}/approve`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({ comment: 'Approved by Super Admin' })
      .expect(200);

    // HR Executive submits a pending leave request
    const execLeaveRes = await request(app)
      .post('/api/hr/leaves/requests')
      .set('Authorization', `Bearer ${hrExecToken}`)
      .send({
        leaveTypeId: casualLeave.leaveType.id,
        startDate: '2026-12-20',
        endDate: '2026-12-20',
        reason: 'Personal errand',
      })
      .expect(201);

    // --- 4. HR Dashboard Verification (DB-backed counts + department scoping) ---
    const superDashRes = await request(app)
      .get('/api/hr/dashboard')
      .set('Authorization', `Bearer ${superToken}`)
      .expect(200);

    expect(superDashRes.body.dashboard.summary).toMatchObject({
      totalEmployees: 3,
      activeEmployees: 3,
      presentToday: 1, // Doctor
      employeesOnLeave: 1, // Pharmacist (approved leave today)
      absentToday: 1, // HR Exec (neither checked in nor on leave today)
      pendingLeaveRequests: 1, // HR Exec pending leave
    });
    expect(superDashRes.body.dashboard.recentJoining.length).toBe(3);
    expect(superDashRes.body.dashboard.pendingLeaveApprovals.length).toBe(1);
    expect(superDashRes.body.dashboard.recentEmployeeActivities.length).toBeGreaterThan(0);

    // Scoped HR Manager dashboard sees only Ranchi Clinic (2 employees)
    const mgrDashRes = await request(app)
      .get('/api/hr/dashboard')
      .set('Authorization', `Bearer ${hrMgrToken}`)
      .expect(200);
    expect(mgrDashRes.body.dashboard.summary).toMatchObject({
      totalEmployees: 2,
      activeEmployees: 2,
      presentToday: 1,
      employeesOnLeave: 0,
      absentToday: 1,
      pendingLeaveRequests: 1,
    });

    // Reject HR Exec leave request & verify balance restored + audit log recorded
    const rejectRes = await request(app)
      .post(`/api/hr/leaves/requests/${execLeaveRes.body.leaveRequest.id}/reject`)
      .set('Authorization', `Bearer ${hrMgrToken}`)
      .send({ reason: 'Month-end closing day' })
      .expect(200);
    expect(rejectRes.body.leaveRequest.status).toBe('REJECTED');

    // Export leaves CSV
    const exportLeavesRes = await request(app)
      .get('/api/hr/leaves/requests/export')
      .set('Authorization', `Bearer ${hrMgrToken}`)
      .expect(200);
    expect(exportLeavesRes.headers['content-type']).toContain('text/csv');
    expect(exportLeavesRes.text).toContain('APPROVED');
    expect(exportLeavesRes.text).toContain('REJECTED');

    // Audit log trail verification
    const auditActions = store.auditLogs.map((l) => l.action);
    expect(auditActions).toEqual(
      expect.arrayContaining([
        'EMPLOYEE_CREATED',
        'EMPLOYEE_ID_CARD_VIEWED',
        'EMPLOYEE_ID_CARD_DOWNLOADED',
        'EMPLOYEE_ID_CARD_SCANNED',
        'ATTENDANCE_CHECKED_IN',
        'ATTENDANCE_CHECKED_OUT',
        'ATTENDANCE_CORRECTED',
        'ATTENDANCE_REPORT_EXPORTED',
        'LEAVE_REQUEST_SUBMITTED',
        'LEAVE_REQUEST_APPROVED',
        'LEAVE_REQUEST_REJECTED',
        'LEAVE_REQUESTS_EXPORTED',
      ]),
    );
  }, 20000);
});
