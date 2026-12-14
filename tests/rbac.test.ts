import crypto from 'node:crypto';
import * as OTPAuth from 'otpauth';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { AdminAccessMode, Prisma, PrismaClient, UserRole } from '@prisma/client';
import { createApp } from '../src/app';
import { resetEnvCacheForTests } from '../src/config/env';
import { EmailMessage, EmailSender } from '../src/services/email.service';
import { OtpSender } from '../src/services/otp.service';
import { performOneTimeSetup } from '../src/services/setup.service';
import { SmsSender } from '../src/services/sms.service';

interface InMemoryStore {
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

function createFakePrisma(): { prisma: PrismaClient; store: InMemoryStore } {
  const store: InMemoryStore = {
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
  };

  let txQueue = Promise.resolve();

  function cloneStore(): InMemoryStore {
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
    };
  }

  function restoreStore(snapshot: InMemoryStore): void {
    store.companies = snapshot.companies;
    store.users = snapshot.users;
    store.departments = snapshot.departments;
    store.employees = snapshot.employees;
    store.employeeDepartments = snapshot.employeeDepartments;
    store.modules = snapshot.modules;
    store.roles = snapshot.roles;
    store.rolePermissions = snapshot.rolePermissions;
    store.userDepartmentRoles = snapshot.userDepartmentRoles;
    store.userDepartmentPermissions = snapshot.userDepartmentPermissions;
    store.employeeSequences = snapshot.employeeSequences;
    store.otpCodes = snapshot.otpCodes;
    store.auditLogs = snapshot.auditLogs;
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
      const anyMatch = where.OR.some((clause: any) => matchUserWhere(u, clause));
      if (!anyMatch) return false;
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
    if (where.description && !matchesStringFilter(d.description, where.description)) return false;
    if (Array.isArray(where.OR)) {
      const anyMatch = where.OR.some((clause: any) => matchDepartmentWhere(d, clause));
      if (!anyMatch) return false;
    }
    return true;
  }

  function attachDepartmentIncludes(d: any, include: any): any {
    const out = { ...d };
    if (include?._count?.select) {
      out._count = {};
      if (include._count.select.employees) {
        out._count.employees = store.employees.filter((e) => e.departmentId === d.id).length;
      }
      if (include._count.select.employeeDepartments) {
        out._count.employeeDepartments = store.employeeDepartments.filter(
          (ed) => ed.departmentId === d.id,
        ).length;
      }
    }
    return out;
  }

  function matchEmployeeWhere(e: any, where: any = {}): boolean {
    if (where.id && !matchIdFilter(e.id, where.id)) return false;
    if (where.userId && e.userId !== where.userId) return false;
    if (where.companyId && e.companyId !== where.companyId) return false;
    if (where.departmentId && !matchIdFilter(e.departmentId, where.departmentId)) return false;
    if (where.employeeCode && !matchesStringFilter(e.employeeCode, where.employeeCode)) return false;
    if (where.designation && !matchesStringFilter(e.designation, where.designation)) return false;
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
      const allMatch = where.AND.every((clause: any) => matchEmployeeWhere(e, clause));
      if (!allMatch) return false;
    }
    if (Array.isArray(where.OR)) {
      const anyMatch = where.OR.some((clause: any) => matchEmployeeWhere(e, clause));
      if (!anyMatch) return false;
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
    if (where.description && !matchesStringFilter(m.description, where.description)) return false;
    if (Array.isArray(where.OR)) {
      const anyMatch = where.OR.some((clause: any) => matchModuleWhere(m, clause));
      if (!anyMatch) return false;
    }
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
    if (where.description && !matchesStringFilter(r.description, where.description)) return false;
    if (where.permissions?.some) {
      const someClause = where.permissions.some;
      const matched = store.rolePermissions.some(
        (rp) =>
          rp.roleId === r.id &&
          (!someClause.departmentId || matchIdFilter(rp.departmentId, someClause.departmentId)),
      );
      if (!matched) return false;
    }
    if (Array.isArray(where.AND)) {
      const allMatch = where.AND.every((clause: any) => matchRoleWhere(r, clause));
      if (!allMatch) return false;
    }
    if (Array.isArray(where.OR)) {
      const anyMatch = where.OR.some((clause: any) => matchRoleWhere(r, clause));
      if (!anyMatch) return false;
    }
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
          ...(include.permissions.include?.department
            ? {
                department: rp.departmentId
                  ? { ...store.departments.find((d) => d.id === rp.departmentId) }
                  : null,
              }
            : {}),
          ...(include.permissions.include?.module
            ? { module: { ...store.modules.find((m) => m.id === rp.moduleId) } }
            : {}),
        }));
    }
    if (include?._count?.select?.userDepartmentRoles) {
      out._count = {
        userDepartmentRoles: store.userDepartmentRoles.filter((udr) => udr.roleId === r.id).length,
      };
    }
    return out;
  }

  const client: any = {
    company: {
      create: async ({ data }: any) => {
        if (store.companies.some((c) => c.gstNumber === data.gstNumber)) {
          throw makePrismaUniqueError();
        }
        const record = {
          id: crypto.randomUUID(),
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.companies.push(record);
        return { ...record };
      },
      findUnique: async ({ where }: any) => {
        const company = store.companies.find((c) => c.id === where.id);
        return company ? { ...company } : null;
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
        const user = store.users.find((u) => matchUserWhere(u, where)) ?? null;
        if (!user) return null;
        if (include?.company) {
          const company = store.companies.find((c) => c.id === user.companyId) ?? null;
          return { ...user, company };
        }
        return { ...user };
      },
      count: async ({ where }: any) => store.users.filter((u) => matchUserWhere(u, where)).length,
      findMany: async ({ where, skip = 0, take }: any) => {
        const filtered = store.users
          .filter((u) => matchUserWhere(u, where))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        const sliced = take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
        return sliced.map((u) => ({ ...u }));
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
          adminAccessMode: AdminAccessMode.FULL,
          address: null,
          createdById: null,
          updatedById: null,
          mustChangePassword: true,
          mfaEnabled: false,
          mfaSecretEncrypted: null,
          mfaPendingSecretEncrypted: null,
          isActive: true,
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
        if (idx === -1) throw new Error('User not found');
        const nextUser = { ...store.users[idx], ...data, updatedAt: new Date() };
        if (
          store.users.some(
            (u, i) =>
              i !== idx &&
              (u.email === nextUser.email || u.mobileNumber === nextUser.mobileNumber),
          )
        ) {
          throw makePrismaUniqueError();
        }
        store.users[idx] = nextUser;
        return { ...nextUser };
      },
    },
    department: {
      findFirst: async ({ where, include }: any) => {
        const found = store.departments.find((d) => matchDepartmentWhere(d, where));
        return found ? attachDepartmentIncludes(found, include) : null;
      },
      count: async ({ where }: any) =>
        store.departments.filter((d) => matchDepartmentWhere(d, where)).length,
      findMany: async ({ where, include, skip = 0, take }: any) => {
        const filtered = store.departments
          .filter((d) => matchDepartmentWhere(d, where))
          .sort((a, b) => a.name.localeCompare(b.name));
        const sliced = take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
        return sliced.map((d) => attachDepartmentIncludes(d, include));
      },
      create: async ({ data, include }: any) => {
        if (
          store.departments.some(
            (d) =>
              d.companyId === data.companyId &&
              (d.name.toLowerCase() === data.name.toLowerCase() ||
                (data.code && d.code && d.code.toLowerCase() === data.code.toLowerCase())),
          )
        ) {
          throw makePrismaUniqueError();
        }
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
        return attachDepartmentIncludes(record, include);
      },
      update: async ({ where, data, include }: any) => {
        const idx = store.departments.findIndex((d) => d.id === where.id);
        if (idx === -1) throw new Error('Department not found');
        const nextDept = { ...store.departments[idx], ...data, updatedAt: new Date() };
        store.departments[idx] = nextDept;
        return attachDepartmentIncludes(nextDept, include);
      },
    },
    employee: {
      findFirst: async ({ where, include }: any) => {
        const found = store.employees.find((e) => matchEmployeeWhere(e, where));
        return found ? attachEmployeeIncludes(found, include) : null;
      },
      findUnique: async ({ where, include }: any) => {
        const found = store.employees.find((e) => matchEmployeeWhere(e, where));
        return found ? attachEmployeeIncludes(found, include) : null;
      },
      count: async ({ where }: any) =>
        store.employees.filter((e) => matchEmployeeWhere(e, where)).length,
      findMany: async ({ where, include, skip = 0, take }: any) => {
        const filtered = store.employees
          .filter((e) => matchEmployeeWhere(e, where))
          .sort((a, b) => a.employeeCode.localeCompare(b.employeeCode));
        const sliced = take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
        return sliced.map((e) => attachEmployeeIncludes(e, include));
      },
      create: async ({ data, include }: any) => {
        const record = {
          id: crypto.randomUUID(),
          photoUrl: null,
          createdById: null,
          updatedById: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.employees.push(record);
        return attachEmployeeIncludes(record, include);
      },
      update: async ({ where, data, include }: any) => {
        const idx = store.employees.findIndex((e) => e.id === where.id);
        if (idx === -1) throw new Error('Employee not found');
        const nextEmp = { ...store.employees[idx], ...data, updatedAt: new Date() };
        store.employees[idx] = nextEmp;
        return attachEmployeeIncludes(nextEmp, include);
      },
    },
    employeeDepartment: {
      findFirst: async ({ where }: any) => {
        const found = store.employeeDepartments.find((ed) => {
          if (where.employeeId && ed.employeeId !== where.employeeId) return false;
          if (where.departmentId && ed.departmentId !== where.departmentId) return false;
          return true;
        });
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
        if (idx === -1) throw new Error('EmployeeDepartment not found');
        store.employeeDepartments[idx] = {
          ...store.employeeDepartments[idx],
          ...data,
          updatedAt: new Date(),
        };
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
      count: async ({ where }: any) =>
        store.modules.filter((m) => matchModuleWhere(m, where)).length,
      findMany: async ({ where, skip = 0, take }: any) => {
        const filtered = store.modules
          .filter((m) => matchModuleWhere(m, where))
          .sort((a, b) => a.name.localeCompare(b.name));
        const sliced = take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
        return sliced.map((m) => ({ ...m }));
      },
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
      update: async ({ where, data }: any) => {
        const idx = store.modules.findIndex((m) => m.id === where.id);
        if (idx === -1) throw new Error('Module not found');
        store.modules[idx] = { ...store.modules[idx], ...data, updatedAt: new Date() };
        return { ...store.modules[idx] };
      },
    },
    role: {
      findFirst: async ({ where, include }: any) => {
        const found = store.roles.find((r) => matchRoleWhere(r, where));
        return found ? attachRoleIncludes(found, include) : null;
      },
      count: async ({ where }: any) => store.roles.filter((r) => matchRoleWhere(r, where)).length,
      findMany: async ({ where, include, skip = 0, take }: any) => {
        const filtered = store.roles
          .filter((r) => matchRoleWhere(r, where))
          .sort((a, b) => a.name.localeCompare(b.name));
        const sliced = take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
        return sliced.map((r) => attachRoleIncludes(r, include));
      },
      create: async ({ data, include }: any) => {
        const record = {
          id: crypto.randomUUID(),
          departmentId: null,
          code: null,
          description: null,
          isActive: true,
          createdById: null,
          updatedById: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.roles.push(record);
        return attachRoleIncludes(record, include);
      },
      update: async ({ where, data, include }: any) => {
        const idx = store.roles.findIndex((r) => r.id === where.id);
        if (idx === -1) throw new Error('Role not found');
        store.roles[idx] = { ...store.roles[idx], ...data, updatedAt: new Date() };
        return attachRoleIncludes(store.roles[idx], include);
      },
    },
    rolePermission: {
      findMany: async ({ where }: any) =>
        store.rolePermissions.filter((rp) => !where?.roleId || rp.roleId === where.roleId),
      create: async ({ data }: any) => {
        const record = {
          id: crypto.randomUUID(),
          departmentId: null,
          canRead: false,
          canWrite: false,
          canEdit: false,
          canDelete: false,
          createdById: null,
          updatedById: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.rolePermissions.push(record);
        return { ...record };
      },
      deleteMany: async ({ where }: any) => {
        const before = store.rolePermissions.length;
        store.rolePermissions = store.rolePermissions.filter((rp) => {
          if (where.roleId && rp.roleId !== where.roleId) return true;
          if (where.departmentId !== undefined && rp.departmentId !== where.departmentId) return true;
          return false;
        });
        return { count: before - store.rolePermissions.length };
      },
    },
    userDepartmentRole: {
      findFirst: async ({ where }: any) => {
        const found = store.userDepartmentRoles.find((udr) => {
          if (where.userId && udr.userId !== where.userId) return false;
          if (where.departmentId && udr.departmentId !== where.departmentId) return false;
          if (where.roleId && udr.roleId !== where.roleId) return false;
          if (where.companyId && udr.companyId !== where.companyId) return false;
          return true;
        });
        return found ? { ...found } : null;
      },
      findMany: async ({ where, include }: any) => {
        return store.userDepartmentRoles
          .filter((udr) => {
            if (where?.userId && udr.userId !== where.userId) return false;
            if (where?.departmentId && udr.departmentId !== where.departmentId) return false;
            if (where?.companyId && udr.companyId !== where.companyId) return false;
            return true;
          })
          .map((udr) => ({
            ...udr,
            ...(include?.department
              ? { department: { ...store.departments.find((d) => d.id === udr.departmentId) } }
              : {}),
            ...(include?.role
              ? {
                  role: attachRoleIncludes(
                    store.roles.find((r) => r.id === udr.roleId),
                    include.role.include,
                  ),
                }
              : {}),
          }));
      },
      create: async ({ data }: any) => {
        const record = {
          id: crypto.randomUUID(),
          assignedById: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.userDepartmentRoles.push(record);
        return { ...record };
      },
      delete: async ({ where }: any) => {
        const idx = store.userDepartmentRoles.findIndex((udr) => udr.id === where.id);
        if (idx === -1) throw new Error('UserDepartmentRole not found');
        const [removed] = store.userDepartmentRoles.splice(idx, 1);
        return removed;
      },
      deleteMany: async ({ where }: any) => {
        const before = store.userDepartmentRoles.length;
        store.userDepartmentRoles = store.userDepartmentRoles.filter((udr) => {
          if (where.userId && udr.userId !== where.userId) return true;
          if (where.companyId && udr.companyId !== where.companyId) return true;
          if (where.departmentId && !matchIdFilter(udr.departmentId, where.departmentId)) return true;
          return false;
        });
        return { count: before - store.userDepartmentRoles.length };
      },
    },
    userDepartmentPermission: {
      findMany: async ({ where, include }: any) => {
        return store.userDepartmentPermissions
          .filter((udp) => {
            if (where?.userId && udp.userId !== where.userId) return false;
            if (where?.departmentId && udp.departmentId !== where.departmentId) return false;
            if (where?.companyId && udp.companyId !== where.companyId) return false;
            return true;
          })
          .map((udp) => ({
            ...udp,
            ...(include?.department
              ? { department: { ...store.departments.find((d) => d.id === udp.departmentId) } }
              : {}),
            ...(include?.module
              ? { module: { ...store.modules.find((m) => m.id === udp.moduleId) } }
              : {}),
          }));
      },
      create: async ({ data }: any) => {
        const record = {
          id: crypto.randomUUID(),
          canRead: false,
          canWrite: false,
          canEdit: false,
          canDelete: false,
          assignedById: null,
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        store.userDepartmentPermissions.push(record);
        return { ...record };
      },
      deleteMany: async ({ where }: any) => {
        const before = store.userDepartmentPermissions.length;
        store.userDepartmentPermissions = store.userDepartmentPermissions.filter((udp) => {
          if (where.userId && udp.userId !== where.userId) return true;
          if (where.companyId && udp.companyId !== where.companyId) return true;
          if (where.departmentId && !matchIdFilter(udp.departmentId, where.departmentId)) return true;
          return false;
        });
        return { count: before - store.userDepartmentPermissions.length };
      },
    },
    otpCode: {
      create: async ({ data }: any) => {
        const record = {
          id: crypto.randomUUID(),
          consumedAt: null,
          attempts: 0,
          ...data,
          createdAt: new Date(),
        };
        store.otpCodes.push(record);
        return { ...record };
      },
      findFirst: async ({ where }: any) => {
        const matches = store.otpCodes
          .filter((o) => {
            if (where.userId && o.userId !== where.userId) return false;
            if (where.consumedAt === null && o.consumedAt !== null) return false;
            return true;
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        return matches[0] ? { ...matches[0] } : null;
      },
      update: async ({ where, data }: any) => {
        const idx = store.otpCodes.findIndex((o) => o.id === where.id);
        if (idx === -1) throw new Error('OTP not found');
        store.otpCodes[idx] = { ...store.otpCodes[idx], ...data };
        return { ...store.otpCodes[idx] };
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (let i = 0; i < store.otpCodes.length; i++) {
          const o = store.otpCodes[i];
          if (where.id && o.id !== where.id) continue;
          if (where.userId && o.userId !== where.userId) continue;
          if (where.consumedAt === null && o.consumedAt !== null) continue;
          store.otpCodes[i] = { ...o, ...data };
          count++;
        }
        return { count };
      },
    },
    auditLog: {
      create: async ({ data }: any) => {
        const record = {
          id: crypto.randomUUID(),
          ...data,
          createdAt: new Date(),
        };
        store.auditLogs.push(record);
        return record;
      },
      count: async ({ where }: any) =>
        store.auditLogs.filter((l) => {
          if (where?.action && l.action !== where.action) return false;
          if (where?.entityType && l.entityType !== where.entityType) return false;
          if (where?.entityId && l.entityId !== where.entityId) return false;
          if (where?.actorId && l.actorId !== where.actorId) return false;
          if (where?.actor?.companyId) {
            const actor = store.users.find((u) => u.id === l.actorId);
            if (!actor || actor.companyId !== where.actor.companyId) return false;
          }
          return true;
        }).length,
      findMany: async ({ where, skip = 0, take }: any) => {
        const filtered = store.auditLogs
          .filter((l) => {
            if (where?.action && l.action !== where.action) return false;
            if (where?.entityType && l.entityType !== where.entityType) return false;
            if (where?.entityId && l.entityId !== where.entityId) return false;
            if (where?.actorId && l.actorId !== where.actorId) return false;
            if (where?.actor?.companyId) {
              const actor = store.users.find((u) => u.id === l.actorId);
              if (!actor || actor.companyId !== where.actor.companyId) return false;
            }
            return true;
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        return take !== undefined ? filtered.slice(skip, skip + take) : filtered.slice(skip);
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

class MemoryEmailSender implements EmailSender {
  public sent: EmailMessage[] = [];

  async sendEmail(message: EmailMessage): Promise<void> {
    this.sent.push(message);
  }
}

class MemorySmsSender implements SmsSender {
  public sent: { mobileNumber: string; message: string }[] = [];

  async sendSms(mobileNumber: string, message: string): Promise<void> {
    this.sent.push({ mobileNumber, message });
  }
}

class MemoryOtpSender implements OtpSender {
  public sent: { mobileNumber: string; otp: string }[] = [];

  async sendOtp(mobileNumber: string, otp: string): Promise<void> {
    this.sent.push({ mobileNumber, otp });
  }
}

const VALID_SETUP_INPUT = {
  superAdmin: {
    name: 'Dr. Rajiv Sharma',
    email: 'superadmin@rajivhomoeo.com',
    mobileNumber: '9876543210',
    password: 'Super@Password1',
  },
  company: {
    name: 'Rajiv Homoeopathy Clinics & Pharmacy',
    address: 'MG Road, Pune, Maharashtra',
    gstNumber: '27AAPFU0939F1ZV',
    contactNumber: '9876500000',
    email: 'info@rajivhomoeo.com',
  },
};

function extractTempPasswordFromText(text: string): string {
  const match = text.match(/(?:Temporary Password|New Temporary Password):\s*(\S+)/);
  if (!match) {
    throw new Error(`Could not extract temporary password from email text:\n${text}`);
  }
  return match[1];
}

async function completeOnboardingAndLogin(
  app: ReturnType<typeof createApp>,
  email: string,
  initialPassword: string,
  newPassword: string,
): Promise<{ accessToken: string; totpSecret: string }> {
  const loginRes = await request(app)
    .post('/api/auth/login/email')
    .send({ email, password: initialPassword });
  expect(loginRes.status).toBe(200);
  const onboardingToken = loginRes.body.challengeToken as string;

  const changePwRes = await request(app)
    .post('/api/auth/change-password')
    .set('Authorization', `Bearer ${onboardingToken}`)
    .send({ newPassword });
  expect(changePwRes.status).toBe(200);

  const mfaSetupRes = await request(app)
    .post('/api/auth/mfa/setup')
    .set('Authorization', `Bearer ${onboardingToken}`);
  expect(mfaSetupRes.status).toBe(200);
  const totpSecret = mfaSetupRes.body.manualEntryKey as string;

  const totp = new OTPAuth.TOTP({
    issuer: 'Rajiv ERP',
    label: email,
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(totpSecret),
  });

  const confirmRes = await request(app)
    .post('/api/auth/mfa/confirm')
    .set('Authorization', `Bearer ${onboardingToken}`)
    .send({ code: totp.generate() });
  expect(confirmRes.status).toBe(200);

  return {
    accessToken: confirmRes.body.accessToken as string,
    totpSecret,
  };
}

describe('Dynamic Role, Department & Permission Management (RBAC)', () => {
  let prisma: PrismaClient;
  let store: InMemoryStore;
  let emailSender: MemoryEmailSender;
  let smsSender: MemorySmsSender;
  let otpSender: MemoryOtpSender;
  let app: ReturnType<typeof createApp>;
  let superAdminToken: string;

  beforeEach(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/rajiv_erp';
    process.env.JWT_SECRET = 'test-jwt-secret-minimum-32-characters-long';
    process.env.MFA_ENCRYPTION_KEY = 'test-mfa-secret-minimum-32-characters-long';
    process.env.OTP_HMAC_SECRET = 'test-otp-secret-minimum-32-characters-long';
    resetEnvCacheForTests();

    const fake = createFakePrisma();
    prisma = fake.prisma;
    store = fake.store;
    emailSender = new MemoryEmailSender();
    smsSender = new MemorySmsSender();
    otpSender = new MemoryOtpSender();
    app = createApp({ prisma, otpSender, emailSender, smsSender });

    await performOneTimeSetup(prisma, VALID_SETUP_INPUT);
    const auth = await completeOnboardingAndLogin(
      app,
      'superadmin@rajivhomoeo.com',
      'Super@Password1',
      'Super@Password2',
    );
    superAdminToken = auth.accessToken;
  }, 15000);

  it('supports dynamic modules, dynamic roles, multi-department assignment, combined permissions, and strict department isolation', async () => {
    // 1. Create dynamic departments: Accounts, Pharmacy, HR, Clinic
    const accountsDept = (
      await request(app)
        .post('/api/departments')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({ name: 'Accounts', code: 'ACC' })
    ).body.department;

    const pharmacyDept = (
      await request(app)
        .post('/api/departments')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({ name: 'Pharmacy', code: 'PHARM' })
    ).body.department;

    const hrDept = (
      await request(app)
        .post('/api/departments')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({ name: 'HR', code: 'HR' })
    ).body.department;

    const clinicDept = (
      await request(app)
        .post('/api/departments')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({ name: 'Clinic', code: 'CLINIC' })
    ).body.department;

    // 2. Create dynamic ERP modules (no hardcoded module enum)
    for (const mod of [
      { code: 'ACCOUNTS', name: 'Accounts Ledger' },
      { code: 'PHARMACY', name: 'Pharmacy Dispensary' },
      { code: 'HR', name: 'Human Resources' },
      { code: 'INVENTORY', name: 'Stock Inventory' },
    ]) {
      const res = await request(app)
        .post('/api/modules')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send(mod);
      expect(res.status).toBe(201);
    }

    // 3. Create dynamic roles with independent Read/Write/Edit/Delete controls
    const accountsReaderRole = (
      await request(app)
        .post('/api/roles')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({
          name: 'Accounts Viewer',
          code: 'ACC_VIEWER',
          permissions: [{ moduleCode: 'ACCOUNTS', canRead: true }],
        })
    ).body.role;
    expect(accountsReaderRole.permissions).toHaveLength(1);
    expect(accountsReaderRole.permissions[0]).toMatchObject({
      moduleCode: 'ACCOUNTS',
      canRead: true,
      canWrite: false,
      canEdit: false,
      canDelete: false,
    });

    const pharmacyStaffRole = (
      await request(app)
        .post('/api/roles')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({
          name: 'Pharmacy Dispenser',
          code: 'PHARM_STAFF',
          permissions: [{ moduleCode: 'PHARMACY', canRead: true, canWrite: true }],
        })
    ).body.role;

    const pharmacyEditorRole = (
      await request(app)
        .post('/api/roles')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({
          name: 'Pharmacy Editor',
          code: 'PHARM_EDITOR',
          permissions: [{ moduleCode: 'PHARMACY', canEdit: true }],
        })
    ).body.role;

    const hrFullRole = (
      await request(app)
        .post('/api/roles')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({
          name: 'HR Manager',
          code: 'HR_MGR',
          permissions: [
            { moduleCode: 'HR', canRead: true, canWrite: true, canEdit: true, canDelete: true },
          ],
        })
    ).body.role;

    // 4. Create an employee assigned to multiple departments (Accounts + Pharmacy)
    const empCreateRes = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Kiran Kulkarni',
        email: 'kiran.kulkarni@rajivhomoeo.com',
        phoneNumber: '9822099887',
        address: '15, Tilak Road, Pune',
        designation: 'Operations Coordinator',
        departmentId: accountsDept.id,
        departmentIds: [accountsDept.id, pharmacyDept.id],
        bloodGroup: 'A+',
      });
    expect(empCreateRes.status).toBe(201);
    expect(empCreateRes.body.employee.departments).toHaveLength(2);
    const employeeId = empCreateRes.body.employee.id as string;

    // Dynamically add HR department later
    const addHrDeptRes = await request(app)
      .post(`/api/employees/${employeeId}/departments`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ departmentIds: [hrDept.id] });
    expect(addHrDeptRes.status).toBe(200);
    expect(addHrDeptRes.body.access.departments).toHaveLength(3);

    // Department employee listing shows Kiran in Accounts, Pharmacy, and HR, but NOT Clinic
    for (const deptId of [accountsDept.id, pharmacyDept.id, hrDept.id]) {
      const deptEmpRes = await request(app)
        .get(`/api/departments/${deptId}/employees`)
        .set('Authorization', `Bearer ${superAdminToken}`);
      expect(deptEmpRes.status).toBe(200);
      expect(deptEmpRes.body.items.map((i: any) => i.id)).toContain(employeeId);
    }
    const clinicEmpRes = await request(app)
      .get(`/api/departments/${clinicDept.id}/employees`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(clinicEmpRes.body.items).toHaveLength(0);

    // 5. Assign separate roles per department (and multiple roles in Pharmacy)
    const assignAccRes = await request(app)
      .post(`/api/employees/${employeeId}/roles`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ departmentId: accountsDept.id, roleIds: [accountsReaderRole.id] });
    expect(assignAccRes.status).toBe(200);

    const assignPharmRes = await request(app)
      .post(`/api/employees/${employeeId}/roles`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        departmentId: pharmacyDept.id,
        roleIds: [pharmacyStaffRole.id, pharmacyEditorRole.id],
      });
    expect(assignPharmRes.status).toBe(200);

    const assignHrRes = await request(app)
      .post(`/api/employees/${employeeId}/roles`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ departmentId: hrDept.id, roleIds: [hrFullRole.id] });
    expect(assignHrRes.status).toBe(200);

    // Cannot assign role in unassigned Clinic department
    const unassignedDeptRoleRes = await request(app)
      .post(`/api/employees/${employeeId}/roles`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ departmentId: clinicDept.id, roleIds: [accountsReaderRole.id] });
    expect(unassignedDeptRoleRes.status).toBe(400);
    expect(unassignedDeptRoleRes.body.error.code).toBe('EMPLOYEE_NOT_IN_DEPARTMENT');

    // Onboard employee
    const empTempPw = extractTempPasswordFromText(emailSender.sent[0].text);
    const empAuth = await completeOnboardingAndLogin(
      app,
      'kiran.kulkarni@rajivhomoeo.com',
      empTempPw,
      'Kiran@Pass123',
    );

    // 6. Verify /api/permissions/me & backend middleware enforcement across departments
    const mePermsRes = await request(app)
      .get('/api/permissions/me')
      .set('Authorization', `Bearer ${empAuth.accessToken}`);
    expect(mePermsRes.status).toBe(200);
    expect(mePermsRes.body.access.departments).toHaveLength(3);

    // Accounts: READ allowed, WRITE/EDIT/DELETE forbidden
    expect(
      (
        await request(app)
          .get(`/api/modules/ACCOUNTS/departments/${accountsDept.id}/access`)
          .set('Authorization', `Bearer ${empAuth.accessToken}`)
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .post(`/api/modules/ACCOUNTS/departments/${accountsDept.id}/access`)
          .set('Authorization', `Bearer ${empAuth.accessToken}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .patch(`/api/modules/ACCOUNTS/departments/${accountsDept.id}/access`)
          .set('Authorization', `Bearer ${empAuth.accessToken}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .delete(`/api/modules/ACCOUNTS/departments/${accountsDept.id}/access`)
          .set('Authorization', `Bearer ${empAuth.accessToken}`)
      ).status,
    ).toBe(403);

    // Pharmacy: combined READ + WRITE + EDIT allowed from 2 roles, DELETE forbidden
    expect(
      (
        await request(app)
          .get(`/api/modules/PHARMACY/departments/${pharmacyDept.id}/access`)
          .set('Authorization', `Bearer ${empAuth.accessToken}`)
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .post(`/api/modules/PHARMACY/departments/${pharmacyDept.id}/access`)
          .set('Authorization', `Bearer ${empAuth.accessToken}`)
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .patch(`/api/modules/PHARMACY/departments/${pharmacyDept.id}/access`)
          .set('Authorization', `Bearer ${empAuth.accessToken}`)
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .delete(`/api/modules/PHARMACY/departments/${pharmacyDept.id}/access`)
          .set('Authorization', `Bearer ${empAuth.accessToken}`)
      ).status,
    ).toBe(403);

    // HR: Full CRUD allowed
    expect(
      (
        await request(app)
          .delete(`/api/modules/HR/departments/${hrDept.id}/access`)
          .set('Authorization', `Bearer ${empAuth.accessToken}`)
      ).status,
    ).toBe(200);

    // Cross-department isolation: HR permission does NOT grant HR module in Accounts or Clinic
    expect(
      (
        await request(app)
          .get(`/api/modules/HR/departments/${accountsDept.id}/access`)
          .set('Authorization', `Bearer ${empAuth.accessToken}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/modules/ACCOUNTS/departments/${pharmacyDept.id}/access`)
          .set('Authorization', `Bearer ${empAuth.accessToken}`)
      ).status,
    ).toBe(403);

    // Removing HR department revokes HR roles & permissions immediately
    const removeHrRes = await request(app)
      .delete(`/api/employees/${employeeId}/departments/${hrDept.id}`)
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(removeHrRes.status).toBe(200);
    expect(removeHrRes.body.access.departments).toHaveLength(2);

    expect(
      (
        await request(app)
          .get(`/api/modules/HR/departments/${hrDept.id}/access`)
          .set('Authorization', `Bearer ${empAuth.accessToken}`)
      ).status,
    ).toBe(403);
  }, 20000);

  it('enforces Scoped Admin authority, prevents privilege escalation, and records full RBAC audit logs', async () => {
    // 1. Setup departments & modules
    const accountsDept = (
      await request(app)
        .post('/api/departments')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({ name: 'Accounts', code: 'ACC' })
    ).body.department;

    const pharmacyDept = (
      await request(app)
        .post('/api/departments')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({ name: 'Pharmacy', code: 'PHARM' })
    ).body.department;

    await request(app)
      .post('/api/modules')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ code: 'PHARMACY', name: 'Pharmacy' });
    await request(app)
      .post('/api/modules')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ code: 'ACCOUNTS', name: 'Accounts' });
    await request(app)
      .post('/api/modules')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ code: 'EMPLOYEES', name: 'Employees' });

    // Super Admin creates two roles:
    // - Pharmacy Limited (READ + WRITE in Pharmacy)
    // - Pharmacy Super (READ + WRITE + EDIT + DELETE in Pharmacy)
    const pharmacyLimitedRole = (
      await request(app)
        .post('/api/roles')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({
          name: 'Pharmacy Counter Staff',
          departmentId: pharmacyDept.id,
          permissions: [{ moduleCode: 'PHARMACY', canRead: true, canWrite: true }],
        })
    ).body.role;

    const pharmacyFullRole = (
      await request(app)
        .post('/api/roles')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({
          name: 'Pharmacy Director',
          departmentId: pharmacyDept.id,
          permissions: [
            {
              moduleCode: 'PHARMACY',
              canRead: true,
              canWrite: true,
              canEdit: true,
              canDelete: true,
            },
          ],
        })
    ).body.role;

    const accountsRole = (
      await request(app)
        .post('/api/roles')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({
          name: 'Accounts Auditor',
          departmentId: accountsDept.id,
          permissions: [{ moduleCode: 'ACCOUNTS', canRead: true }],
        })
    ).body.role;

    // 2. Super Admin creates a SCOPED Admin with Pharmacy (READ+WRITE) + Employees in Pharmacy (READ+WRITE+EDIT)
    const scopedAdminCreate = await request(app)
      .post('/api/admins')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Rohan Mehta',
        email: 'rohan.scoped@rajivhomoeo.com',
        phoneNumber: '9822055555',
        address: 'Baner, Pune',
        accessMode: 'SCOPED',
        permissions: [
          {
            departmentId: pharmacyDept.id,
            moduleCode: 'PHARMACY',
            canRead: true,
            canWrite: true,
          },
          {
            departmentId: pharmacyDept.id,
            moduleCode: 'EMPLOYEES',
            canRead: true,
            canWrite: true,
            canEdit: true,
          },
        ],
      });
    expect(scopedAdminCreate.status).toBe(201);
    expect(scopedAdminCreate.body.admin.adminAccessMode).toBe('SCOPED');
    const scopedAdminId = scopedAdminCreate.body.admin.id as string;

    const scopedAdminTempPw = extractTempPasswordFromText(emailSender.sent[0].text);
    const scopedAdminAuth = await completeOnboardingAndLogin(
      app,
      'rohan.scoped@rajivhomoeo.com',
      scopedAdminTempPw,
      'Rohan@Pass123',
    );

    // 3. Create one employee in Pharmacy (by scoped admin) and one in Accounts (by super admin)
    emailSender.sent = [];
    const pharmEmpRes = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${scopedAdminAuth.accessToken}`)
      .send({
        name: 'Pharmacist Priya',
        email: 'priya@rajivhomoeo.com',
        phoneNumber: '9822066661',
        address: 'Aundh, Pune',
        designation: 'Junior Pharmacist',
        departmentId: pharmacyDept.id,
        bloodGroup: 'O+',
      });
    expect(pharmEmpRes.status).toBe(201);
    const pharmEmpId = pharmEmpRes.body.employee.id as string;

    // Scoped admin CANNOT create employee in Accounts
    const blockedCreateAccEmp = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${scopedAdminAuth.accessToken}`)
      .send({
        name: 'Accountant Ajay',
        email: 'ajay@rajivhomoeo.com',
        phoneNumber: '9822066662',
        address: 'Kothrud, Pune',
        designation: 'Accountant',
        departmentId: accountsDept.id,
        bloodGroup: 'B+',
      });
    expect(blockedCreateAccEmp.status).toBe(403);

    const accEmpRes = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        name: 'Accountant Ajay',
        email: 'ajay@rajivhomoeo.com',
        phoneNumber: '9822066662',
        address: 'Kothrud, Pune',
        designation: 'Accountant',
        departmentId: accountsDept.id,
        bloodGroup: 'B+',
      });
    const accEmpId = accEmpRes.body.employee.id as string;

    // 4. Scoped admin CAN create a role within their own Pharmacy permissions & assign it
    const customRoleRes = await request(app)
      .post('/api/roles')
      .set('Authorization', `Bearer ${scopedAdminAuth.accessToken}`)
      .send({
        name: 'Pharmacy Trainee',
        departmentId: pharmacyDept.id,
        permissions: [{ moduleCode: 'PHARMACY', canRead: true }],
      });
    expect(customRoleRes.status).toBe(201);

    const assignAllowedRes = await request(app)
      .post(`/api/employees/${pharmEmpId}/roles`)
      .set('Authorization', `Bearer ${scopedAdminAuth.accessToken}`)
      .send({ departmentId: pharmacyDept.id, roleIds: [pharmacyLimitedRole.id] });
    expect(assignAllowedRes.status).toBe(200);

    // 5. Anti-escalation checks:
    // 5a. Cannot create role with DELETE in Pharmacy (higher than own READ+WRITE)
    const escalateRoleCreate = await request(app)
      .post('/api/roles')
      .set('Authorization', `Bearer ${scopedAdminAuth.accessToken}`)
      .send({
        name: 'Escalated Role',
        departmentId: pharmacyDept.id,
        permissions: [{ moduleCode: 'PHARMACY', canRead: true, canDelete: true }],
      });
    expect(escalateRoleCreate.status).toBe(403);
    expect(escalateRoleCreate.body.error.code).toBe('PRIVILEGE_ESCALATION_DENIED');

    // 5b. Cannot assign Pharmacy Director role (has EDIT & DELETE) to Pharmacy employee
    const escalateAssign = await request(app)
      .post(`/api/employees/${pharmEmpId}/roles`)
      .set('Authorization', `Bearer ${scopedAdminAuth.accessToken}`)
      .send({ departmentId: pharmacyDept.id, roleIds: [pharmacyFullRole.id] });
    expect(escalateAssign.status).toBe(403);
    expect(escalateAssign.body.error.code).toBe('PRIVILEGE_ESCALATION_DENIED');

    // 5c. Cannot edit or deactivate Pharmacy Director role (higher authority)
    const escalateEditRole = await request(app)
      .patch(`/api/roles/${pharmacyFullRole.id}`)
      .set('Authorization', `Bearer ${scopedAdminAuth.accessToken}`)
      .send({ name: 'Tampered Director' });
    expect(escalateEditRole.status).toBe(403);

    // 5d. Cannot grant direct permissions higher than own authority
    const escalateDirectPerm = await request(app)
      .put(`/api/employees/${pharmEmpId}/departments/${pharmacyDept.id}/permissions`)
      .set('Authorization', `Bearer ${scopedAdminAuth.accessToken}`)
      .send({
        permissions: [{ moduleCode: 'PHARMACY', canRead: true, canEdit: true }],
      });
    expect(escalateDirectPerm.status).toBe(403);
    expect(escalateDirectPerm.body.error.code).toBe('PRIVILEGE_ESCALATION_DENIED');

    // 5e. Cannot assign role in Accounts or view Accounts employee
    const crossDeptAssign = await request(app)
      .post(`/api/employees/${accEmpId}/roles`)
      .set('Authorization', `Bearer ${scopedAdminAuth.accessToken}`)
      .send({ departmentId: accountsDept.id, roleIds: [accountsRole.id] });
    expect(crossDeptAssign.status).toBe(403);

    const viewAccEmp = await request(app)
      .get(`/api/employees/${accEmpId}`)
      .set('Authorization', `Bearer ${scopedAdminAuth.accessToken}`);
    expect(viewAccEmp.status).toBe(403);

    // Listing employees only shows Pharmacy employee, not Accounts employee
    const listEmpRes = await request(app)
      .get('/api/employees')
      .set('Authorization', `Bearer ${scopedAdminAuth.accessToken}`);
    expect(listEmpRes.status).toBe(200);
    expect(listEmpRes.body.items.map((e: any) => e.id)).toEqual([pharmEmpId]);

    // 5f. Scoped Admin cannot escalate their own Admin access
    const selfEscalateAdmin = await request(app)
      .put(`/api/admins/${scopedAdminId}/access`)
      .set('Authorization', `Bearer ${scopedAdminAuth.accessToken}`)
      .send({ accessMode: 'FULL' });
    expect(selfEscalateAdmin.status).toBe(403);

    // 6. Super Admin CAN update Scoped Admin's access & inspect audit logs
    const superUpdateAdminAccess = await request(app)
      .put(`/api/admins/${scopedAdminId}/access`)
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({
        accessMode: 'SCOPED',
        departmentRoles: [{ departmentId: pharmacyDept.id, roleIds: [pharmacyFullRole.id] }],
      });
    expect(superUpdateAdminAccess.status).toBe(200);

    // Now scoped admin CAN assign Pharmacy Director role!
    const nowAllowedAssign = await request(app)
      .post(`/api/employees/${pharmEmpId}/roles`)
      .set('Authorization', `Bearer ${scopedAdminAuth.accessToken}`)
      .send({ departmentId: pharmacyDept.id, roleIds: [pharmacyFullRole.id] });
    expect(nowAllowedAssign.status).toBe(200);

    // Verify audit logs via API
    const auditRes = await request(app)
      .get('/api/audit-logs?limit=50')
      .set('Authorization', `Bearer ${superAdminToken}`);
    expect(auditRes.status).toBe(200);
    const actions = store.auditLogs.map((l) => l.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'MODULE_CREATED',
        'ROLE_CREATED',
        'ADMIN_ACCESS_UPDATED',
        'EMPLOYEE_ROLES_ASSIGNED',
      ]),
    );
  }, 20000);
});
