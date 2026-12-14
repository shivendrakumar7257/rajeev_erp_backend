export const HR_MODULE_CODES = {
  DASHBOARD: 'HR_DASHBOARD',
  EMPLOYEES: 'EMPLOYEES',
  ATTENDANCE: 'HR_ATTENDANCE',
  LEAVE: 'HR_LEAVE',
  DOCUMENTS: 'HR_DOCUMENTS',
  PAYROLL: 'HR_PAYROLL',
} as const;

export interface DefaultModuleDefinition {
  code: string;
  name: string;
  description: string;
}

export const DEFAULT_HR_MODULES: DefaultModuleDefinition[] = [
  {
    code: HR_MODULE_CODES.DASHBOARD,
    name: 'HR Dashboard',
    description: 'HR overview, live attendance counts, recent activities, and pending approvals',
  },
  {
    code: HR_MODULE_CODES.EMPLOYEES,
    name: 'Employee Management',
    description: 'Employee directory, onboarding, profiles, status, and digital ID cards',
  },
  {
    code: HR_MODULE_CODES.ATTENDANCE,
    name: 'Attendance Management',
    description: 'Daily check-in/check-out, attendance history, corrections, and reports',
  },
  {
    code: HR_MODULE_CODES.LEAVE,
    name: 'Leave Management',
    description: 'Leave types, leave requests, balances, approvals, and leave reports',
  },
  {
    code: HR_MODULE_CODES.DOCUMENTS,
    name: 'Employee Documents Management',
    description: 'Upload, view, download, update, replace, and manage employee documents and categories',
  },
  {
    code: HR_MODULE_CODES.PAYROLL,
    name: 'Payroll Management',
    description: 'Salary structures, configurable deduction rules, monthly payroll processing, approvals, and salary slips',
  },
];

export interface DefaultDocumentCategoryDefinition {
  name: string;
  code: string;
  description: string;
}

export const DEFAULT_DOCUMENT_CATEGORIES: DefaultDocumentCategoryDefinition[] = [
  {
    name: 'Aadhaar Card',
    code: 'AADHAAR_CARD',
    description: 'Government-issued Aadhaar identity document',
  },
  {
    name: 'PAN Card',
    code: 'PAN_CARD',
    description: 'Permanent Account Number tax identity card',
  },
  {
    name: 'Passport',
    code: 'PASSPORT',
    description: 'Passport identity and travel document',
  },
  {
    name: 'Educational Certificates',
    code: 'EDUCATIONAL_CERTIFICATES',
    description: 'Degrees, diplomas, and academic certificates',
  },
  {
    name: 'Experience Letters',
    code: 'EXPERIENCE_LETTERS',
    description: 'Prior employment experience and relieving letters',
  },
  {
    name: 'Joining Letter',
    code: 'JOINING_LETTER',
    description: 'Signed joining confirmation letter',
  },
  {
    name: 'Appointment Letter',
    code: 'APPOINTMENT_LETTER',
    description: 'Official appointment letter',
  },
  {
    name: 'Resume',
    code: 'RESUME',
    description: 'Curriculum vitae / resume',
  },
  {
    name: 'Offer Letter',
    code: 'OFFER_LETTER',
    description: 'Employment offer letter',
  },
  {
    name: 'Other Documents',
    code: 'OTHER_DOCUMENTS',
    description: 'Miscellaneous approved employee documents',
  },
];

export interface DefaultLeaveTypeDefinition {
  name: string;
  code: string;
  description: string;
  annualAllowance: number;
  isPaid: boolean;
  requiresBalance: boolean;
}

export const DEFAULT_LEAVE_TYPES: DefaultLeaveTypeDefinition[] = [
  {
    name: 'Casual Leave',
    code: 'CL',
    description: 'Short-term personal leave',
    annualAllowance: 12,
    isPaid: true,
    requiresBalance: true,
  },
  {
    name: 'Sick Leave',
    code: 'SL',
    description: 'Medical and health recovery leave',
    annualAllowance: 10,
    isPaid: true,
    requiresBalance: true,
  },
  {
    name: 'Earned Leave',
    code: 'EL',
    description: 'Planned annual privilege leave',
    annualAllowance: 15,
    isPaid: true,
    requiresBalance: true,
  },
  {
    name: 'Leave Without Pay',
    code: 'LWP',
    description: 'Unpaid leave when paid balance is exhausted',
    annualAllowance: 365,
    isPaid: false,
    requiresBalance: false,
  },
];

export const DEFAULT_HR_SETTINGS = {
  workStartTime: '09:30',
  workEndTime: '18:00',
  lateGraceMinutes: 15,
  standardWorkMinutes: 480,
  halfDayMinutes: 240,
  timezoneOffsetMinutes: 330, // IST (+05:30)
} as const;
