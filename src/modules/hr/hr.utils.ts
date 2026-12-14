import { PrismaClient } from '@prisma/client';
import { AuthContext } from '../../middleware/auth.middleware';
import { NotFoundError, ValidationError } from '../../utils/errors';

const CALENDAR_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Parses a YYYY-MM-DD calendar string into a UTC midnight Date suitable for `@db.Date` columns.
 */
export function parseCalendarDate(value: string): Date {
  const trimmed = value.trim();
  if (!CALENDAR_DATE_REGEX.test(trimmed)) {
    throw new ValidationError('Invalid date format (expected YYYY-MM-DD)', 'INVALID_DATE');
  }
  const [yearStr, monthStr, dayStr] = trimmed.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);

  const date = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new ValidationError(`Invalid calendar date "${value}"`, 'INVALID_DATE');
  }
  return date;
}

/**
 * Formats a Date (or UTC date) as `YYYY-MM-DD`.
 */
export function formatCalendarDate(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Computes the company-local calendar date (as UTC midnight Date) for a given timestamp.
 */
export function getCompanyCalendarDate(
  timestamp: Date,
  timezoneOffsetMinutes: number,
): Date {
  const shifted = new Date(timestamp.getTime() + timezoneOffsetMinutes * 60_000);
  return new Date(
    Date.UTC(
      shifted.getUTCFullYear(),
      shifted.getUTCMonth(),
      shifted.getUTCDate(),
      0,
      0,
      0,
      0,
    ),
  );
}

/**
 * Parses `HH:MM` (24-hour) into total minutes from midnight.
 */
export function parseTimeToMinutes(timeStr: string): number {
  const [hh, mm] = timeStr.split(':').map(Number);
  return hh * 60 + mm;
}

/**
 * Computes late arrival status and late minutes relative to the shift start time and grace window.
 */
export function computeLateArrival(params: {
  checkInAt: Date;
  attendanceDate: Date;
  workStartTime: string;
  lateGraceMinutes: number;
  timezoneOffsetMinutes: number;
}): { isLate: boolean; lateMinutes: number } {
  const startMinutesOfDay = parseTimeToMinutes(params.workStartTime);
  const utcShiftStartMs =
    params.attendanceDate.getTime() +
    startMinutesOfDay * 60_000 -
    params.timezoneOffsetMinutes * 60_000;

  const diffMinutes = Math.floor((params.checkInAt.getTime() - utcShiftStartMs) / 60_000);
  if (diffMinutes <= params.lateGraceMinutes) {
    return { isLate: false, lateMinutes: 0 };
  }
  return { isLate: true, lateMinutes: diffMinutes };
}

/**
 * Computes non-negative working minutes between check-in and check-out timestamps.
 */
export function computeWorkingMinutes(checkInAt: Date | null, checkOutAt: Date | null): number {
  if (!checkInAt || !checkOutAt) {
    return 0;
  }
  const diffMs = checkOutAt.getTime() - checkInAt.getTime();
  if (diffMs <= 0) {
    return 0;
  }
  return Math.floor(diffMs / 60_000);
}

export function formatWorkingHours(workingMinutes: number): {
  workingHours: number;
  formattedDuration: string;
} {
  const safeMinutes = Math.max(0, Math.floor(workingMinutes));
  const hours = Math.floor(safeMinutes / 60);
  const mins = safeMinutes % 60;
  return {
    workingHours: Number((safeMinutes / 60).toFixed(2)),
    formattedDuration: `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`,
  };
}

export function getMonthDateRange(year: number, month: number): {
  startDate: Date;
  endDate: Date;
  daysInMonth: number;
} {
  const startDate = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
  const endDate = new Date(Date.UTC(year, month, 0, 0, 0, 0, 0));
  return {
    startDate,
    endDate,
    daysInMonth: endDate.getUTCDate(),
  };
}

export function enumerateCalendarDates(startDate: Date, endDate: Date): string[] {
  const dates: string[] = [];
  const cursor = new Date(startDate.getTime());
  while (cursor.getTime() <= endDate.getTime()) {
    dates.push(formatCalendarDate(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

export function calculateInclusiveCalendarDays(startDate: Date, endDate: Date): number {
  const msPerDay = 86_400_000;
  const diff = Math.round((endDate.getTime() - startDate.getTime()) / msPerDay);
  if (diff < 0) {
    throw new ValidationError('endDate cannot be earlier than startDate', 'INVALID_DATE_RANGE');
  }
  return diff + 1;
}

export function getEmployeeDepartmentIds(record: {
  departmentId: string;
  employeeDepartments?: Array<{ departmentId: string }>;
}): string[] {
  if (record.employeeDepartments && record.employeeDepartments.length > 0) {
    return Array.from(new Set(record.employeeDepartments.map((ed) => ed.departmentId)));
  }
  return [record.departmentId];
}

export async function requireEmployeeForActor(prisma: PrismaClient, actor: AuthContext) {
  const employee = await prisma.employee.findFirst({
    where: {
      userId: actor.userId,
      companyId: actor.companyId,
    },
    include: {
      user: true,
      department: true,
      employeeDepartments: {
        include: {
          department: true,
        },
      },
    },
  });

  if (!employee) {
    throw new NotFoundError(
      'An active employee profile is required for this action',
      'EMPLOYEE_PROFILE_REQUIRED',
    );
  }

  return employee;
}

export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildCsvDocument(headers: string[], rows: Array<Array<unknown>>): string {
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(','));
  }
  return lines.join('\r\n');
}
