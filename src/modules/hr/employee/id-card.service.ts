import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import QRCode from 'qrcode';
import { getEnv } from '../../../config/env';
import { AuthContext } from '../../../middleware/auth.middleware';
import { recordAuditLog, RequestContext } from '../../../services/audit.service';
import { EmployeeSummary, toEmployeeSummary } from '../../../services/employee.service';
import {
  assertActorHasModulePermissionInAnyDepartment,
  checkDepartmentModulePermission,
  hasFullCompanyAuthority,
  hasPrismaModel,
} from '../../../services/permission.service';
import { extractManagedStorageKey, storageService } from '../../../services/storage.service';
import { ForbiddenError, NotFoundError, ValidationError } from '../../../utils/errors';
import { HR_MODULE_CODES } from '../hr.constants';
import { formatCalendarDate, getEmployeeDepartmentIds } from '../hr.utils';

// Standard Code128-B bar/space patterns (values 0..106)
const CODE128_PATTERNS: string[] = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112',
];

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Generates a deterministic, scannable ISO/IEC 15417 Code128-B SVG barcode.
 */
export function generateCode128Svg(value: string, options?: { width?: number; height?: number }): string {
  const sanitized = value.replace(/[^\x20-\x7e]/g, '').trim() || 'EMP-0000';
  const startCodeB = 104;
  const stopCode = 106;

  const codes: number[] = [startCodeB];
  let checksum = startCodeB;

  for (let i = 0; i < sanitized.length; i++) {
    const code = sanitized.charCodeAt(i) - 32;
    codes.push(code);
    checksum += code * (i + 1);
  }
  codes.push(checksum % 103);
  codes.push(stopCode);

  const barWidths: number[] = [];
  for (const code of codes) {
    const pattern = CODE128_PATTERNS[code];
    for (const ch of pattern) {
      barWidths.push(Number(ch));
    }
  }

  const totalModules = barWidths.reduce((acc, w) => acc + w, 0);
  const quietZone = 10;
  const viewWidth = totalModules + quietZone * 2;
  const barHeight = 46;
  const viewHeight = 64;
  const renderWidth = options?.width ?? 280;
  const renderHeight = options?.height ?? 64;

  let x = quietZone;
  const rects: string[] = [];
  for (let i = 0; i < barWidths.length; i++) {
    const w = barWidths[i];
    if (i % 2 === 0) {
      rects.push(`<rect x="${x}" y="4" width="${w}" height="${barHeight}" fill="#0f172a" />`);
    }
    x += w;
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewWidth} ${viewHeight}" width="${renderWidth}" height="${renderHeight}" role="img" aria-label="Barcode ${escapeXml(sanitized)}">`,
    `<rect width="${viewWidth}" height="${viewHeight}" fill="#ffffff" />`,
    ...rects,
    `<text x="${viewWidth / 2}" y="${viewHeight - 3}" font-family="monospace" font-size="10" font-weight="600" text-anchor="middle" fill="#0f172a">${escapeXml(sanitized)}</text>`,
    `</svg>`,
  ].join('');
}

export interface EmployeeIdCardPayload {
  employee: {
    id: string;
    employeeId: string;
    name: string;
    email: string;
    phoneNumber: string;
    designation: string;
    bloodGroup: string;
    joiningDate: string;
    photoUrl: string | null;
    isActive: boolean;
    department: {
      id: string;
      name: string;
      code: string | null;
    };
    primaryBranch?: {
      id: string;
      branchCode: string;
      name: string;
      city: string;
      state: string;
    } | null;
  };
  company: {
    id: string;
    name: string;
    address: string;
    contactNumber: string;
    email: string;
  };
  qrPayload: string;
  qrCodeDataUrl: string;
  barcodeValue: string;
  barcodeSvg: string;
  downloadUrls: {
    svg: string;
    html: string;
  };
}

function buildQrScanPayload(employeeId: string, employeeCode: string): string {
  const baseUrl = (getEnv().APP_LOGIN_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
  return `${baseUrl}/hr/employees/scan?code=${encodeURIComponent(employeeCode)}&id=${encodeURIComponent(employeeId)}`;
}

async function loadEmployeeForIdCard(prisma: PrismaClient, companyId: string, employeeId: string) {
  const employee = await prisma.employee.findFirst({
    where: { id: employeeId, companyId },
    include: {
      user: {
        include: {
          departmentRoles: {
            include: { role: true },
          },
        },
      },
      company: true,
      department: true,
      employeeDepartments: {
        include: { department: true },
      },
      ...(hasPrismaModel(prisma, 'employeeBranchAssignment')
        ? {
            branchAssignments: {
              where: { status: 'ACTIVE' as const },
              include: {
                branch: {
                  select: { id: true, branchCode: true, name: true, city: true, state: true },
                },
              },
              orderBy: { isPrimary: 'desc' as const },
            },
          }
        : {}),
    },
  });

  if (!employee) {
    throw new NotFoundError('Employee not found', 'EMPLOYEE_NOT_FOUND');
  }

  return employee;
}

async function assertCanAccessIdCard(
  prisma: PrismaClient,
  actor: AuthContext,
  employee: { userId: string; departmentId: string; employeeDepartments?: Array<{ departmentId: string }> },
  allowExportFallback = false,
): Promise<void> {
  if (hasFullCompanyAuthority(actor) || employee.userId === actor.userId) {
    return;
  }

  const deptIds = getEmployeeDepartmentIds(employee);
  try {
    await assertActorHasModulePermissionInAnyDepartment(
      prisma,
      actor,
      HR_MODULE_CODES.EMPLOYEES,
      'READ',
      deptIds,
    );
  } catch (err) {
    if (allowExportFallback) {
      await assertActorHasModulePermissionInAnyDepartment(
        prisma,
        actor,
        HR_MODULE_CODES.EMPLOYEES,
        'EXPORT',
        deptIds,
      );
      return;
    }
    throw err;
  }
}

async function resolveEmbeddedPhotoDataUri(photoUrl: string | null): Promise<string | null> {
  const storageKey = extractManagedStorageKey(photoUrl);
  if (!storageKey) {
    return null;
  }
  try {
    const file = await storageService.getFile(storageKey);
    const ext = path.extname(storageKey).toLowerCase();
    const mime =
      file.contentType ??
      (ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg');
    return `data:${mime};base64,${file.buffer.toString('base64')}`;
  } catch {
    return null;
  }
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'EM';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export async function getEmployeeIdCard(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  context?: RequestContext,
  options?: { skipPermissionCheck?: boolean },
): Promise<EmployeeIdCardPayload> {
  const employee = await loadEmployeeForIdCard(prisma, actor.companyId, employeeId);
  if (!options?.skipPermissionCheck) {
    await assertCanAccessIdCard(prisma, actor, employee, true);
  }

  const qrPayload = buildQrScanPayload(employee.id, employee.employeeCode);
  const qrCodeDataUrl = await QRCode.toDataURL(qrPayload, {
    width: 220,
    margin: 1,
    errorCorrectionLevel: 'M',
  });
  const barcodeSvg = generateCode128Svg(employee.employeeCode);
  const joiningDate = formatCalendarDate(employee.joiningDate ?? employee.createdAt);

  await recordAuditLog(prisma, {
    actorId: actor.userId,
    action: 'EMPLOYEE_ID_CARD_VIEWED',
    entityType: 'EMPLOYEE',
    entityId: employee.id,
    metadata: {
      employeeCode: employee.employeeCode,
    },
    context,
  });

  const branchAssignments = (employee as any).branchAssignments as
    | Array<{
        isPrimary: boolean;
        branch: { id: string; branchCode: string; name: string; city: string; state: string };
      }>
    | undefined;
  const primaryBranch =
    branchAssignments && branchAssignments.length > 0
      ? (branchAssignments.find((b) => b.isPrimary) ?? branchAssignments[0]).branch
      : null;

  return {
    employee: {
      id: employee.id,
      employeeId: employee.employeeCode,
      name: employee.user.name,
      email: employee.user.email,
      phoneNumber: employee.user.mobileNumber,
      designation: employee.designation,
      bloodGroup: employee.bloodGroup,
      joiningDate,
      photoUrl: employee.photoUrl,
      isActive: employee.user.isActive,
      department: {
        id: employee.department.id,
        name: employee.department.name,
        code: employee.department.code,
      },
      ...(branchAssignments !== undefined ? { primaryBranch } : {}),
    },
    company: {
      id: employee.company.id,
      name: employee.company.name,
      address: employee.company.address,
      contactNumber: employee.company.contactNumber,
      email: employee.company.email,
    },
    qrPayload,
    qrCodeDataUrl,
    barcodeValue: employee.employeeCode,
    barcodeSvg,
    downloadUrls: {
      svg: `/api/hr/employees/${employee.id}/id-card/download?format=svg`,
      html: `/api/hr/employees/${employee.id}/id-card/download?format=html`,
    },
  };
}

export async function renderEmployeeIdCardDownload(
  prisma: PrismaClient,
  actor: AuthContext,
  employeeId: string,
  format: 'svg' | 'html',
  context?: RequestContext,
): Promise<{ contentType: string; filename: string; body: string }> {
  const employee = await loadEmployeeForIdCard(prisma, actor.companyId, employeeId);
  await assertCanAccessIdCard(prisma, actor, employee, true);

  const qrPayload = buildQrScanPayload(employee.id, employee.employeeCode);
  const qrSvgRaw = await QRCode.toString(qrPayload, {
    type: 'svg',
    margin: 1,
    width: 112,
    errorCorrectionLevel: 'M',
  });
  const qrInner = qrSvgRaw.replace(/^<\?xml[^>]*>\s*/i, '');
  const barcodeSvg = generateCode128Svg(employee.employeeCode, { width: 250, height: 54 });
  const embeddedPhoto = await resolveEmbeddedPhotoDataUri(employee.photoUrl);
  const joiningDate = formatCalendarDate(employee.joiningDate ?? employee.createdAt);
  const initials = getInitials(employee.user.name);
  const branchAssignments = (employee as any).branchAssignments as
    | Array<{
        isPrimary: boolean;
        branch: { id: string; branchCode: string; name: string; city: string; state: string };
      }>
    | undefined;
  const primaryBranch =
    branchAssignments && branchAssignments.length > 0
      ? (branchAssignments.find((b) => b.isPrimary) ?? branchAssignments[0]).branch
      : null;
  const branchLabel = primaryBranch ? `${primaryBranch.name} (${primaryBranch.branchCode})` : '';

  await recordAuditLog(prisma, {
    actorId: actor.userId,
    action: 'EMPLOYEE_ID_CARD_DOWNLOADED',
    entityType: 'EMPLOYEE',
    entityId: employee.id,
    metadata: {
      employeeCode: employee.employeeCode,
      format,
    },
    context,
  });

  if (format === 'html') {
    const qrDataUrl = await QRCode.toDataURL(qrPayload, { width: 160, margin: 1 });
    const photoHtml = embeddedPhoto
      ? `<img src="${embeddedPhoto}" alt="${escapeXml(employee.user.name)}" style="width:96px;height:96px;border-radius:16px;object-fit:cover;border:3px solid #0d9488;" />`
      : `<div style="width:96px;height:96px;border-radius:16px;background:#0f766e;color:#fff;display:flex;align-items:center;justify-content:center;font-size:32px;font-weight:700;border:3px solid #99f6e4;">${escapeXml(initials)}</div>`;

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Employee ID Card - ${escapeXml(employee.employeeCode)}</title>
  <style>
    body { font-family: 'Segoe UI', Arial, sans-serif; background: #f1f5f9; display: flex; justify-content: center; padding: 32px; }
    .card { width: 380px; background: #fff; border-radius: 18px; overflow: hidden; box-shadow: 0 12px 32px rgba(15,23,42,0.12); border: 1px solid #cbd5e1; }
    .header { background: linear-gradient(135deg, #0f766e, #115e59); color: #fff; padding: 18px 20px; text-align: center; }
    .company { font-size: 16px; font-weight: 700; letter-spacing: 0.4px; }
    .sub { font-size: 11px; opacity: 0.85; margin-top: 4px; }
    .body { padding: 20px; text-align: center; }
    .avatar-wrap { display: flex; justify-content: center; margin-bottom: 12px; }
    .name { font-size: 20px; font-weight: 700; color: #0f172a; margin: 0; }
    .desig { font-size: 13px; color: #0f766e; font-weight: 600; margin-top: 4px; }
    .dept { display: inline-block; margin-top: 8px; padding: 4px 12px; border-radius: 999px; background: #f0fdfa; color: #115e59; font-size: 12px; font-weight: 600; border: 1px solid #99f6e4; }
    .meta { margin-top: 16px; display: grid; grid-template-columns: 1fr 1fr; gap: 10px; text-align: left; background: #f8fafc; padding: 12px; border-radius: 12px; border: 1px solid #e2e8f0; font-size: 12px; }
    .meta label { display: block; color: #64748b; font-size: 10px; text-transform: uppercase; }
    .meta span { font-weight: 600; color: #0f172a; }
    .codes { margin-top: 16px; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-top: 14px; border-top: 1px dashed #cbd5e1; }
    @media print { body { background: #fff; padding: 0; } .card { box-shadow: none; } }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <div class="company">${escapeXml(employee.company.name)}</div>
      <div class="sub">OFFICIAL EMPLOYEE IDENTITY CARD</div>
    </div>
    <div class="body">
      <div class="avatar-wrap">${photoHtml}</div>
      <h1 class="name">${escapeXml(employee.user.name)}</h1>
      <div class="desig">${escapeXml(employee.designation)}</div>
      <div class="dept">${escapeXml(employee.department.name)}${branchLabel ? ` • ${escapeXml(branchLabel)}` : ''}</div>
      <div class="meta">
        <div><label>Employee ID</label><span>${escapeXml(employee.employeeCode)}</span></div>
        <div><label>Blood Group</label><span>${escapeXml(employee.bloodGroup)}</span></div>
        <div><label>Joined</label><span>${escapeXml(joiningDate)}</span></div>
        <div><label>Status</label><span>${employee.user.isActive ? 'ACTIVE' : 'INACTIVE'}</span></div>
      </div>
      <div class="codes">
        <img src="${qrDataUrl}" alt="QR Code" width="96" height="96" />
        <div>${barcodeSvg}</div>
      </div>
    </div>
  </div>
</body>
</html>`;

    return {
      contentType: 'text/html; charset=utf-8',
      filename: `${employee.employeeCode}-id-card.html`,
      body: html,
    };
  }

  const avatarSvg = embeddedPhoto
    ? `<defs><clipPath id="avatarClip"><rect x="160" y="102" width="100" height="100" rx="16" /></clipPath></defs>
       <image href="${embeddedPhoto}" x="160" y="102" width="100" height="100" clip-path="url(#avatarClip)" preserveAspectRatio="xMidYMid slice" />
       <rect x="160" y="102" width="100" height="100" rx="16" fill="none" stroke="#0d9488" stroke-width="3" />`
    : `<rect x="160" y="102" width="100" height="100" rx="16" fill="#0f766e" stroke="#99f6e4" stroke-width="3" />
       <text x="210" y="162" font-family="Segoe UI, Arial, sans-serif" font-size="34" font-weight="700" text-anchor="middle" fill="#ffffff">${escapeXml(initials)}</text>`;

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="620" viewBox="0 0 420 620">`,
    `<rect width="420" height="620" rx="20" fill="#ffffff" stroke="#cbd5e1" stroke-width="2" />`,
    `<path d="M0 20 Q0 0 20 0 H400 Q420 0 420 20 V86 H0 Z" fill="#0f766e" />`,
    `<text x="210" y="38" font-family="Segoe UI, Arial, sans-serif" font-size="18" font-weight="700" text-anchor="middle" fill="#ffffff">${escapeXml(employee.company.name)}</text>`,
    `<text x="210" y="62" font-family="Segoe UI, Arial, sans-serif" font-size="11" font-weight="600" letter-spacing="1.5" text-anchor="middle" fill="#ccfbf1">OFFICIAL EMPLOYEE IDENTITY CARD</text>`,
    avatarSvg,
    `<text x="210" y="232" font-family="Segoe UI, Arial, sans-serif" font-size="22" font-weight="700" text-anchor="middle" fill="#0f172a">${escapeXml(employee.user.name)}</text>`,
    `<text x="210" y="256" font-family="Segoe UI, Arial, sans-serif" font-size="14" font-weight="600" text-anchor="middle" fill="#0f766e">${escapeXml(employee.designation)}</text>`,
    `<rect x="90" y="270" width="240" height="28" rx="14" fill="#f0fdfa" stroke="#99f6e4" />`,
    `<text x="210" y="289" font-family="Segoe UI, Arial, sans-serif" font-size="12" font-weight="600" text-anchor="middle" fill="#115e59">${escapeXml(employee.department.name)}${branchLabel ? ` | ${escapeXml(branchLabel)}` : ''}</text>`,
    `<rect x="28" y="316" width="364" height="110" rx="12" fill="#f8fafc" stroke="#e2e8f0" />`,
    `<text x="48" y="340" font-family="Segoe UI, Arial, sans-serif" font-size="10" font-weight="600" fill="#64748b">EMPLOYEE ID</text>`,
    `<text x="48" y="360" font-family="monospace" font-size="15" font-weight="700" fill="#0f172a">${escapeXml(employee.employeeCode)}</text>`,
    `<text x="230" y="340" font-family="Segoe UI, Arial, sans-serif" font-size="10" font-weight="600" fill="#64748b">BLOOD GROUP</text>`,
    `<text x="230" y="360" font-family="Segoe UI, Arial, sans-serif" font-size="15" font-weight="700" fill="#dc2626">${escapeXml(employee.bloodGroup)}</text>`,
    `<text x="48" y="392" font-family="Segoe UI, Arial, sans-serif" font-size="10" font-weight="600" fill="#64748b">JOINING DATE</text>`,
    `<text x="48" y="412" font-family="Segoe UI, Arial, sans-serif" font-size="13" font-weight="600" fill="#0f172a">${escapeXml(joiningDate)}</text>`,
    `<text x="230" y="392" font-family="Segoe UI, Arial, sans-serif" font-size="10" font-weight="600" fill="#64748b">STATUS</text>`,
    `<text x="230" y="412" font-family="Segoe UI, Arial, sans-serif" font-size="13" font-weight="700" fill="${employee.user.isActive ? '#059669' : '#dc2626'}">${employee.user.isActive ? 'ACTIVE' : 'INACTIVE'}</text>`,
    `<line x1="28" y1="444" x2="392" y2="444" stroke="#cbd5e1" stroke-dasharray="4 4" />`,
    `<g transform="translate(28, 462)">${qrInner}</g>`,
    `<g transform="translate(148, 490)">${barcodeSvg}</g>`,
    `<text x="210" y="600" font-family="Segoe UI, Arial, sans-serif" font-size="10" text-anchor="middle" fill="#64748b">Scan QR or Barcode to verify authorized ERP employee profile</text>`,
    `</svg>`,
  ].join('\n');

  return {
    contentType: 'image/svg+xml; charset=utf-8',
    filename: `${employee.employeeCode}-id-card.svg`,
    body: svg,
  };
}

function parseScannedPayload(rawCode: string): { employeeId?: string; employeeCode?: string } {
  const trimmed = rawCode.trim();
  if (!trimmed) {
    throw new ValidationError('QR or barcode value is empty', 'INVALID_SCAN_PAYLOAD');
  }

  // Direct EMP-0001 barcode/code
  if (/^EMP-\d+$/i.test(trimmed)) {
    return { employeeCode: trimmed.toUpperCase() };
  }

  // Direct UUID
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
    return { employeeId: trimmed };
  }

  // URL or query string payload from QR code
  try {
    const parsedUrl = new URL(trimmed);
    const idParam = parsedUrl.searchParams.get('id') ?? undefined;
    const codeParam = parsedUrl.searchParams.get('code') ?? undefined;
    if (idParam || codeParam) {
      return {
        employeeId: idParam,
        employeeCode: codeParam?.toUpperCase(),
      };
    }
  } catch {
    // Not a full URL; check JSON
  }

  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as { id?: string; employeeId?: string; employeeCode?: string; code?: string };
      const id = obj.id ?? obj.employeeId;
      const code = obj.employeeCode ?? obj.code;
      if (id || code) {
        return {
          employeeId: id,
          employeeCode: code?.toUpperCase(),
        };
      }
    } catch {
      // fall through
    }
  }

  return { employeeCode: trimmed.toUpperCase() };
}

/**
 * Resolves a scanned QR/barcode payload to an Employee profile after authentication
 * and backend permission validation (`EMPLOYEES` READ or self profile).
 */
export async function resolveScannedEmployeeProfile(
  prisma: PrismaClient,
  actor: AuthContext,
  rawCode: string,
  context?: RequestContext,
): Promise<EmployeeSummary> {
  const parsed = parseScannedPayload(rawCode);

  const employee = await prisma.employee.findFirst({
    where: {
      companyId: actor.companyId,
      ...(parsed.employeeId ? { id: parsed.employeeId } : {}),
      ...(parsed.employeeCode ? { employeeCode: { equals: parsed.employeeCode, mode: 'insensitive' } } : {}),
    },
    include: {
      user: {
        include: {
          departmentRoles: {
            include: { role: true },
          },
        },
      },
      department: true,
      employeeDepartments: {
        include: { department: true },
      },
      ...(hasPrismaModel(prisma, 'employeeBranchAssignment')
        ? {
            branchAssignments: {
              where: { status: 'ACTIVE' as const },
              include: {
                branch: {
                  select: { id: true, branchCode: true, name: true, city: true, state: true },
                },
              },
              orderBy: { isPrimary: 'desc' as const },
            },
          }
        : {}),
    },
  });

  if (!employee) {
    throw new NotFoundError('Employee matching the scanned ID card was not found', 'EMPLOYEE_NOT_FOUND');
  }

  if (!hasFullCompanyAuthority(actor) && employee.userId !== actor.userId) {
    const deptIds = getEmployeeDepartmentIds(employee);
    let permitted = false;
    for (const deptId of deptIds) {
      const check = await checkDepartmentModulePermission(prisma, actor.companyId, actor.userId, {
        departmentId: deptId,
        moduleCode: HR_MODULE_CODES.EMPLOYEES,
        action: 'READ',
      });
      if (check.allowed) {
        permitted = true;
        break;
      }
    }
    if (!permitted) {
      throw new ForbiddenError(
        'Missing READ permission for EMPLOYEES in this employee department',
        'INSUFFICIENT_PERMISSION',
      );
    }
  }

  await recordAuditLog(prisma, {
    actorId: actor.userId,
    action: 'EMPLOYEE_ID_CARD_SCANNED',
    entityType: 'EMPLOYEE',
    entityId: employee.id,
    metadata: {
      employeeCode: employee.employeeCode,
      scannedPayload: rawCode,
    },
    context,
  });

  return toEmployeeSummary(employee as unknown as Parameters<typeof toEmployeeSummary>[0]);
}
